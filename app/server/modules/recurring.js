// server/modules/recurring.js — 周期性凭证
import { HttpError, round2, isValidDate } from '../util.js';
import { validateVoucher, insertLines, formatTempNo } from './voucher.js';
import { checkLocked } from '../services/lock.js';

const pad = (n) => String(n).padStart(2, '0');
function fmtDate(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }

// 计算某模板的下一次计划日期（严格在 afterDate 之后）
export function nextOccurrence(afterDate, tpl) {
  const [y, m, d] = afterDate.split('-').map(Number);
  const freq = tpl.frequency || 'monthly';
  const interval = Math.max(1, Number(tpl.interval_count) || 1);
  let ny = y, nm = m, nd = d;
  if (freq === 'daily') {
    const dt = new Date(y, m - 1, d + interval);
    ny = dt.getFullYear(); nm = dt.getMonth() + 1; nd = dt.getDate();
  } else if (freq === 'weekly') {
    const dt = new Date(y, m - 1, d + interval * 7);
    ny = dt.getFullYear(); nm = dt.getMonth() + 1; nd = dt.getDate();
  } else if (freq === 'monthly') {
    const total = y * 12 + (m - 1) + interval;
    ny = Math.floor(total / 12); nm = (total % 12) + 1;
    const dom = Number(tpl.day_of_month);
    if (dom === -1 || !dom) nd = new Date(ny, nm, 0).getDate(); // 月末
    else nd = Math.min(dom, new Date(ny, nm, 0).getDate());
  } else if (freq === 'yearly') {
    ny = y + interval;
    nd = Math.min(d, new Date(ny, m, 0).getDate());
  }
  return fmtDate(ny, nm, nd);
}

function nextDates(tpl, count) {
  // 完整序列：start_date 为第一次计划日期，按频率推进
  const seq = [];
  let cursor = tpl.start_date;
  let guard = 0;
  while (guard++ < 10000) {
    if (tpl.end_date && cursor > tpl.end_date) break;
    if (tpl.max_count && seq.length >= tpl.max_count) break;
    seq.push(cursor);
    cursor = nextOccurrence(cursor, tpl);
  }
  // 过滤掉已生成的（<= last_generated_date），取前 count
  return seq.filter((d) => !tpl.last_generated_date || d > tpl.last_generated_date).slice(0, count);
}

function templateLinesFromVoucher(db, companyId, voucherId) {
  const v = db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(voucherId, companyId);
  if (!v) throw new HttpError(404, '源凭证不存在');
  return db.prepare(
    `SELECT direction, account_id, amount, summary, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no,
       tax_rate_id, tax_rate_name, tax_rate, tax_base_amount, tax_amount
     FROM voucher_line WHERE voucher_id=? ORDER BY line_no`
  ).all(voucherId);
}

export function register(router) {
  // 模板列表
  router.get('/api/recurring', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare('SELECT * FROM voucher_template WHERE company_id=? ORDER BY id').all(company.id);
    return {
      templates: rows.map((t) => ({
        ...t, lines: JSON.parse(t.lines || '[]'),
        next_dates: t.status === 'active' ? nextDates(t, 3) : [],
        next_date: t.status === 'active' ? nextDates(t, 1)[0] : null,
      })),
    };
  });

  // 从已有凭证创建模板
  router.post('/api/recurring', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const b = ctx.body || {};
    if (!b.name) throw new HttpError(400, '请填写模板名称');
    if (!isValidDate(b.start_date)) throw new HttpError(400, '请填写开始日期');
    const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(b.frequency) ? b.frequency : 'monthly';
    let lines = b.lines;
    if (b.source_voucher_id) {
      lines = templateLinesFromVoucher(ctx.db, company.id, Number(b.source_voucher_id));
    }
    if (!Array.isArray(lines) || !lines.length) throw new HttpError(400, '模板没有分录');
    const info = ctx.db.prepare(
      `INSERT INTO voucher_template(company_id, name, summary, start_date, frequency, interval_count, day_of_month, day_of_week, end_date, max_count, status, lines, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, b.name, b.summary || null, b.start_date, frequency, Number(b.interval_count) || 1,
      b.day_of_month !== undefined ? Number(b.day_of_month) : null, b.day_of_week !== undefined ? Number(b.day_of_week) : null,
      b.end_date || null, b.max_count || null, 'active', JSON.stringify(lines), ctx.user.id);
    const id = Number(info.lastInsertRowid);
    ctx.audit('create_recurring_template', 'voucher_template', id, { name: b.name, source_voucher_id: b.source_voucher_id });
    return { id };
  });

  // 预览后续 N 次日期
  router.post('/api/recurring/:id/preview', (ctx) => {
    const company = ctx.loadCompany();
    const t = ctx.db.prepare('SELECT * FROM voucher_template WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!t) throw new HttpError(404, '模板不存在');
    const count = Number((ctx.body || {}).count) || 3;
    return { dates: nextDates(t, count) };
  });

  // 更新模板
  router.put('/api/recurring/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const t = ctx.db.prepare('SELECT * FROM voucher_template WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!t) throw new HttpError(404, '模板不存在');
    const b = ctx.body || {};
    const sets = [];
    const vals = [];
    const fields = ['name', 'summary', 'start_date', 'frequency', 'interval_count', 'day_of_month', 'day_of_week', 'end_date', 'max_count'];
    for (const f of fields) {
      if (b[f] !== undefined) { sets.push(`${f}=?`); vals.push(f === 'interval_count' || f === 'day_of_month' || f === 'day_of_week' || f === 'max_count' ? (b[f] === null ? null : Number(b[f])) : b[f]); }
    }
    if (b.lines !== undefined) { sets.push('lines=?'); vals.push(JSON.stringify(b.lines)); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    sets.push("updated_at=datetime('now','localtime')");
    vals.push(t.id);
    ctx.db.prepare(`UPDATE voucher_template SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_recurring_template', 'voucher_template', t.id, {});
    return { id: t.id };
  });

  // 暂停/恢复
  router.post('/api/recurring/:id/toggle', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const t = ctx.db.prepare('SELECT * FROM voucher_template WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!t) throw new HttpError(404, '模板不存在');
    const next = t.status === 'active' ? 'paused' : 'active';
    ctx.db.prepare("UPDATE voucher_template SET status=?, updated_at=datetime('now','localtime') WHERE id=?").run(next, t.id);
    ctx.audit(next === 'paused' ? 'pause_recurring_template' : 'resume_recurring_template', 'voucher_template', t.id, {});
    return { status: next };
  });

  // 删除模板
  router.delete('/api/recurring/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const t = ctx.db.prepare('SELECT * FROM voucher_template WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!t) throw new HttpError(404, '模板不存在');
    ctx.db.prepare('DELETE FROM voucher_template WHERE id=?').run(t.id);
    ctx.audit('delete_recurring_template', 'voucher_template', t.id, { name: t.name });
    return { deleted: true };
  });

  // 生成记录列表
  router.get('/api/recurring/:id/generations', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT g.*, v.voucher_no, v.status AS voucher_status, v.temp_no
       FROM recurring_generation g LEFT JOIN voucher v ON v.id=g.voucher_id
       WHERE g.company_id=? AND g.template_id=? ORDER BY g.scheduled_date DESC`
    ).all(company.id, ctx.params.id);
    return { generations: rows };
  });

  // 生成到期凭证（幂等、事务一致）
  router.post('/api/recurring/generate', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const body = ctx.body || {};
    const today = body.today || new Date().toISOString().slice(0, 10);
    const templates = body.template_id
      ? [ctx.db.prepare('SELECT * FROM voucher_template WHERE id=? AND company_id=?').get(body.template_id, company.id)]
      : ctx.db.prepare("SELECT * FROM voucher_template WHERE company_id=? AND status='active'").all(company.id);
    const results = [];
    const insV = ctx.db.prepare(`INSERT INTO voucher(company_id, period, voucher_type, voucher_date, summary, attach_count, status, is_red, created_by) VALUES(?,?,?,?,?,0,'draft',0,?)`);
    const insG = ctx.db.prepare(`INSERT INTO recurring_generation(company_id, template_id, scheduled_date, voucher_id, status, error) VALUES(?,?,?,?,?,?)`);
    const updT = ctx.db.prepare(`UPDATE voucher_template SET last_generated_date=?, generated_count=generated_count+1 WHERE id=?`);

    ctx.db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of templates) {
        if (!t) continue;
        if (t.status !== 'active') { results.push({ template_id: t.id, name: t.name, skipped: '模板已暂停' }); continue; }
        const due = nextDates(t, 1000).filter((d) => d <= today);
        for (const sd of due) {
          const key = { template_id: t.id, scheduled_date: sd };
          const existing = ctx.db.prepare('SELECT * FROM recurring_generation WHERE company_id=? AND template_id=? AND scheduled_date=?').get(company.id, t.id, sd);
          // 已成功生成的跳过（幂等）；skipped/failed 允许处理后重试
          if (existing && existing.status === 'generated') { results.push({ ...key, status: 'generated', voucher_id: existing.voucher_id, note: '已存在' }); continue; }
          // 锁定/已结账检查
          const blocked = checkLocked(ctx.db, company.id, sd);
          if (blocked) {
            if (existing) ctx.db.prepare('UPDATE recurring_generation SET status=\'skipped\', error=? WHERE id=?').run(blocked.message, existing.id);
            else insG.run(company.id, t.id, sd, null, 'skipped', blocked.message);
            results.push({ ...key, status: 'skipped', error: blocked.message });
            continue;
          }
          // 校验分录（科目/辅助是否仍有效）
          let lines;
          try { lines = JSON.parse(t.lines || '[]'); } catch { lines = []; }
          const check = validateVoucher(ctx.db, company.id, lines, { checkPeriodClosed: false });
          if (check.errors.length) {
            if (existing) ctx.db.prepare('UPDATE recurring_generation SET status=\'failed\', error=? WHERE id=?').run(check.errors.join('；'), existing.id);
            else insG.run(company.id, t.id, sd, null, 'failed', check.errors.join('；'));
            results.push({ ...key, status: 'failed', error: check.errors.join('；') });
            continue;
          }
          const period = sd.slice(0, 7);
          const vid = Number(insV.run(company.id, period, company.voucher_prefix, sd, `${t.name}（${sd}）`, ctx.user.id).lastInsertRowid);
          ctx.db.prepare('UPDATE voucher SET temp_no=? WHERE id=?').run(formatTempNo(vid), vid);
          insertLines(ctx.db, vid, check.lines);
          if (existing) ctx.db.prepare('UPDATE recurring_generation SET voucher_id=?, status=\'generated\', error=NULL WHERE id=?').run(vid, existing.id);
          else insG.run(company.id, t.id, sd, vid, 'generated', null);
          updT.run(sd, t.id);
          results.push({ ...key, status: 'generated', voucher_id: vid });
        }
      }
      ctx.db.exec('COMMIT');
    } catch (e) {
      ctx.db.exec('ROLLBACK');
      throw e;
    }
    return { results };
  });
}

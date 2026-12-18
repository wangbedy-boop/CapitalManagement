// server/modules/import.js — 导入（科目/凭证/期初，接受结构化行；前端解析 CSV/Excel 后提交）
import { HttpError, round2, periodOf, isValidDate } from '../util.js';
import { checkLocked } from '../services/lock.js';

function resolveAccount(db, companyId, codeOrName) {
  if (!codeOrName) return null;
  const s = String(codeOrName).trim();
  return db.prepare('SELECT * FROM account WHERE company_id=? AND (code=? OR name=?)').get(companyId, s, s) || null;
}
function resolveAux(db, companyId, table, codeOrName) {
  if (!codeOrName) return null;
  const s = String(codeOrName).trim();
  return db.prepare(`SELECT * FROM ${table} WHERE company_id=? AND (code=? OR name=?)`).get(companyId, s, s) || null;
}

export function register(router) {
  // 导入科目
  router.post('/api/import/accounts', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无导入权限');
    const b = ctx.body || {};
    const rows = b.rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, '无数据');
    const previewOnly = !!b.preview;
    const CATS = ['资产', '负债', '所有者权益', '成本', '损益'];
    const existingCodes = new Set(ctx.db.prepare('SELECT code FROM account WHERE company_id=?').all(company.id).map((x) => x.code));
    const ins = ctx.db.prepare(
      `INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order)
       VALUES(?,?,?,?,?,?,?,1,1,'[]',?)`
    );
    const results = [];
    let added = 0;
    for (const r of rows) {
      const code = String(r.code || '').trim();
      const name = String(r.name || '').trim();
      const errors = [];
      if (!code) errors.push('科目代码为空');
      if (!name) errors.push('科目名称为空');
      if (r.category && !CATS.includes(r.category)) errors.push(`类别 ${r.category} 不正确`);
      if (code && existingCodes.has(code)) errors.push(`代码 ${code} 已存在`);
      // 父子关系：父级代码 = 去掉最后2位的代码
      if (code && code.length > 4) {
        const parentCode = code.slice(0, -2);
        if (!existingCodes.has(parentCode) && !results.some((x) => x.code === parentCode && x.ok) && !rows.some((x) => String(x.code).trim() === parentCode)) {
          errors.push(`上级科目 ${parentCode} 不存在`);
        }
      }
      if (errors.length) {
        results.push({ code, name, ok: false, error: errors.join('；') });
        continue;
      }
      if (!previewOnly) {
        let parentId = null, level = 1;
        if (code.length > 4) {
          const p = ctx.db.prepare('SELECT id, level FROM account WHERE company_id=? AND code=?').get(company.id, code.slice(0, -2));
          if (p) { parentId = p.id; level = p.level + 1; }
        }
        ins.run(company.id, code, name, parentId, level, r.category || '资产', r.direction || 'debit', r.sort_order || 0);
        existingCodes.add(code);
        added++;
      }
      results.push({ code, name, ok: true });
    }
    if (!previewOnly) {
      ctx.db.prepare(`UPDATE account SET is_leaf=CASE WHEN EXISTS(SELECT 1 FROM account c WHERE c.parent_id=account.id) THEN 0 ELSE 1 END WHERE company_id=?`).run(company.id);
    }
    return { results, added, preview: previewOnly, ok: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length };
  });

  // 导入凭证（生成草稿）
  router.post('/api/import/vouchers', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const rows = (ctx.body || {}).rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, '无数据');
    const results = [];
    const insV = ctx.db.prepare(`INSERT INTO voucher(company_id, period, voucher_type, voucher_date, summary, attach_count, status, is_red, created_by) VALUES(?,?,?,?,?,0,'draft',0,?)`);
    const insL = ctx.db.prepare(`INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount, summary, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const errors = [];
      if (!isValidDate(r.voucher_date)) { results.push({ row: r, ok: false, error: '日期无效' }); continue; }
      const blocked = checkLocked(ctx.db, company.id, r.voucher_date);
      if (blocked) { results.push({ row: r, ok: false, error: blocked.message }); continue; }
      const lines = r.lines || [];
      let debit = 0, credit = 0;
      const resolved = [];
      for (const l of lines) {
        const acc = resolveAccount(ctx.db, company.id, l.account_code || l.account_name);
        if (!acc) { errors.push(`科目 ${l.account_code || l.account_name} 不存在`); continue; }
        const amount = round2(Number(l.amount));
        const party = resolveAux(ctx.db, company.id, 'party', l.party_code || l.party_name);
        const emp = resolveAux(ctx.db, company.id, 'employee', l.employee_code || l.employee_name);
        const dept = resolveAux(ctx.db, company.id, 'department', l.department_code || l.department_name);
        const proj = resolveAux(ctx.db, company.id, 'project', l.project_code || l.project_name);
        if (l.direction === 'debit') debit += amount; else credit += amount;
        resolved.push({ ...l, account_id: acc.id, amount, aux_party_id: party?.id, aux_employee_id: emp?.id, aux_department_id: dept?.id, aux_project_id: proj?.id });
      }
      if (errors.length || Math.abs(debit - credit) > 0.005) {
        results.push({ row: r, ok: false, error: errors.length ? errors.join('；') : `借贷不平衡（${debit} vs ${credit}）` });
        continue;
      }
      const period = periodOf(r.voucher_date);
      const info = insV.run(company.id, period, company.voucher_prefix, r.voucher_date, r.summary || '', ctx.user.id);
      const vid = Number(info.lastInsertRowid);
      resolved.forEach((l, i) => insL.run(vid, i + 1, l.direction, l.account_id, l.amount, l.summary || null, l.aux_party_id || null, l.aux_employee_id || null, l.aux_department_id || null, l.aux_project_id || null, l.item_no || null, l.occur_date || null, l.due_date || null));
      results.push({ row: r, ok: true, voucher_id: vid });
    }
    ctx.audit('import_vouchers', 'voucher', company.id, { count: rows.length, ok: results.filter((r) => r.ok).length });
    return { results, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
  });

  // 导入期初余额
  router.post('/api/import/opening', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('init_confirm')) throw new HttpError(403, '无期初导入权限');
    if (company.status !== 'draft') throw new HttpError(400, '账套已启用，期初已锁定');
    const rows = (ctx.body || {}).rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, '无数据');
    const results = [];
    const ins = ctx.db.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const acc = resolveAccount(ctx.db, company.id, r.account_code || r.account_name);
      if (!acc) { results.push({ row: r, ok: false, error: '科目不存在' }); continue; }
      const party = resolveAux(ctx.db, company.id, 'party', r.party_code || r.party_name);
      const emp = resolveAux(ctx.db, company.id, 'employee', r.employee_code || r.employee_name);
      const dept = resolveAux(ctx.db, company.id, 'department', r.department_code || r.department_name);
      const proj = resolveAux(ctx.db, company.id, 'project', r.project_code || r.project_name);
      const kind = (party || emp || r.item_no) ? 'detail' : (r.kind === 'detail' ? 'detail' : 'total');
      ins.run(company.id, acc.id, kind, round2(r.debit || 0), round2(r.credit || 0), party?.id || null, emp?.id || null, dept?.id || null, proj?.id || null, r.item_no || null, r.occur_date || null, r.due_date || null, r.note || null);
      results.push({ row: r, ok: true });
    }
    return { results, ok: results.filter((r) => r.ok).length };
  });
}

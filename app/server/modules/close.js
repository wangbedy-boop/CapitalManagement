// server/modules/close.js — 损益结转、月末结账、反结账、年结
import { HttpError, round2, periodOf, prevPeriod } from '../util.js';
import { postedMovement, postedMovementRange } from '../services/balance.js';
import { formatVoucherNo } from './voucher.js';

function findAccountByCode(db, companyId, code) {
  return db.prepare('SELECT * FROM account WHERE company_id=? AND code=?').get(companyId, code);
}

function getPLAccounts(db, companyId) {
  return db.prepare("SELECT * FROM account WHERE company_id=? AND category='损益'").all(companyId);
}

// 损益结转预览：各损益科目当前净余额
function plPreview(db, companyId, period) {
  const accounts = getPLAccounts(db, companyId);
  const mv = postedMovement(db, companyId, period);
  const rows = [];
  for (const a of accounts) {
    const m = mv.get(a.id) || { debit: 0, credit: 0 };
    const net = round2(m.debit - m.credit);
    if (Math.abs(net) > 0.005) rows.push({ account_id: a.id, code: a.code, name: a.name, direction: a.direction, net });
  }
  return rows;
}

export function register(router) {
  // 期间状态
  router.get('/api/close/status', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare('SELECT * FROM accounting_period WHERE company_id=? ORDER BY period').all(company.id);
    return { periods: rows };
  });

  // 损益结转预览
  router.get('/api/close/pl-preview', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.period) throw new HttpError(400, '请指定期间');
    const rows = plPreview(ctx.db, company.id, q.period);
    return { rows, total: rows.reduce((s, r) => s + (r.direction === 'credit' ? -r.net : r.net), 0) };
  });

  // 生成损益结转凭证（草稿）
  router.post('/api/close/transfer-pl', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create') && !caps.has('close')) throw new HttpError(403, '无权生成结转凭证');
    const b = ctx.body || {};
    const period = b.period;
    if (!period) throw new HttpError(400, '请指定期间');
    const rows = plPreview(ctx.db, company.id, period);
    if (!rows.length) return { lines: [], note: '损益科目已结平，无需再结转' };
    const profitAcct = findAccountByCode(ctx.db, company.id, '4103'); // 本年利润
    if (!profitAcct) throw new HttpError(400, '未找到"本年利润"科目');
    // 生成分录：收入类(贷方余额) 借损益/贷本年利润；费用类(借方余额) 借本年利润/贷损益
    const lines = [];
    for (const r of rows) {
      if (r.direction === 'credit') {
        lines.push({ direction: 'debit', account_id: r.account_id, amount: -r.net });
        lines.push({ direction: 'credit', account_id: profitAcct.id, amount: -r.net });
      } else {
        lines.push({ direction: 'debit', account_id: profitAcct.id, amount: r.net });
        lines.push({ direction: 'credit', account_id: r.account_id, amount: r.net });
      }
    }
    // 合并本年利润分录
    const merged = [];
    const profitDebit = round2(lines.filter((l) => l.account_id === profitAcct.id && l.direction === 'debit').reduce((s, l) => s + l.amount, 0));
    const profitCredit = round2(lines.filter((l) => l.account_id === profitAcct.id && l.direction === 'credit').reduce((s, l) => s + l.amount, 0));
    if (profitDebit > 0) merged.push({ direction: 'debit', account_id: profitAcct.id, amount: profitDebit });
    if (profitCredit > 0) merged.push({ direction: 'credit', account_id: profitAcct.id, amount: profitCredit });
    for (const l of lines) {
      if (l.account_id !== profitAcct.id) merged.push(l);
    }
    // 若只要预览
    if (b.preview) return { lines: merged };
    // 生成草稿凭证
    const date = b.date || `${period}-${new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate().toString().padStart(2, '0')}`;
    const info = ctx.db.prepare(
      `INSERT INTO voucher(company_id, period, voucher_type, voucher_date, summary, attach_count, status, is_red, created_by)
       VALUES(?,?,?,?,?,0,'draft',0,?)`
    ).run(company.id, period, company.voucher_prefix, date, `月末损益结转（${period}）`, ctx.user.id);
    const vid = Number(info.lastInsertRowid);
    const ins = ctx.db.prepare(
      `INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount) VALUES(?,?,?,?,?)`
    );
    merged.forEach((l, i) => ins.run(vid, i + 1, l.direction, l.account_id, round2(l.amount)));
    ctx.audit('create_pl_transfer', 'voucher', vid, { period });
    return { voucher_id: vid, lines: merged };
  });

  // 结账前检查
  router.get('/api/close/check', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const period = q.period;
    if (!period) throw new HttpError(400, '请指定期间');
    const checks = runCloseChecks(ctx.db, company.id, period);
    return { checks };
  });

  // 结账
  router.post('/api/close/close-period', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close')) throw new HttpError(403, '仅财务负责人可结账');
    const b = ctx.body || {};
    const period = b.period;
    if (!period) throw new HttpError(400, '请指定期间');
    // 依序结账：更早期间须已结
    const earlier = ctx.db.prepare('SELECT * FROM accounting_period WHERE company_id=? AND period<? AND status=\'open\'').all(company.id, period);
    if (earlier.length) throw new HttpError(400, `请先结账更早期间：${earlier.map((e) => e.period).join('、')}`);
    const checks = runCloseChecks(ctx.db, company.id, period);
    const fatal = checks.filter((c) => c.level === 'error');
    if (fatal.length) throw new HttpError(400, '结账检查未通过', { checks });
    const cur = ctx.db.prepare('SELECT * FROM accounting_period WHERE company_id=? AND period=?').get(company.id, period);
    if (cur && cur.status === 'closed') throw new HttpError(400, '该期间已结账');
    ctx.db.prepare(
      `INSERT INTO accounting_period(company_id, period, status, closed_by, closed_at) VALUES(?,?, 'closed', ?, datetime('now','localtime'))
       ON CONFLICT(company_id, period) DO UPDATE SET status='closed', closed_by=excluded.closed_by, closed_at=excluded.closed_at, close_note=?`
    ).run(company.id, period, ctx.user.id, b.note || null);
    ctx.audit('close_period', 'accounting_period', company.id, { period });
    return { closed: true, period, checks };
  });

  // 反结账（列出影响）
  router.post('/api/close/reopen', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close')) throw new HttpError(403, '仅财务负责人可反结账');
    const b = ctx.body || {};
    const period = b.period;
    if (!period) throw new HttpError(400, '请指定期间');
    const cur = ctx.db.prepare('SELECT * FROM accounting_period WHERE company_id=? AND period=?').get(company.id, period);
    if (!cur || cur.status !== 'closed') throw new HttpError(400, '该期间未结账');
    // 影响后续期间
    const later = ctx.db.prepare('SELECT period FROM accounting_period WHERE company_id=? AND period>? AND status=\'closed\' ORDER BY period').all(company.id, period);
    const laterVouchers = ctx.db.prepare('SELECT COUNT(*) c FROM voucher WHERE company_id=? AND period>? AND status=\'posted\'').get(company.id, period);
    if (!b.confirm) {
      return { preview: true, affected_later_periods: later.map((l) => l.period), later_voucher_count: laterVouchers.c };
    }
    ctx.db.prepare(
      `UPDATE accounting_period SET status='open', reopened_by=?, reopened_at=datetime('now','localtime') WHERE company_id=? AND period=?`
    ).run(ctx.user.id, company.id, period);
    ctx.audit('reopen_period', 'accounting_period', company.id, { period });
    return { reopened: true, period };
  });

  // 年结（本年利润 → 利润分配-未分配利润）
  router.post('/api/close/year-close', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close')) throw new HttpError(403, '仅财务负责人可年结');
    const b = ctx.body || {};
    const year = b.year;
    if (!year) throw new HttpError(400, '请指定年度');
    const profitAcct = findAccountByCode(ctx.db, company.id, '4103');
    const undistributed = ctx.db.prepare("SELECT * FROM account WHERE company_id=? AND code LIKE '4104%' AND name LIKE '%未分配利润%' LIMIT 1").get(company.id);
    if (!profitAcct || !undistributed) throw new HttpError(400, '未找到"本年利润"或"利润分配-未分配利润"科目');
    // 本年利润净额（全年）
    const mv = postedMovementRange(ctx.db, company.id, `${year}-01`, `${year}-12`);
    const net = round2((mv.get(profitAcct.id)?.debit || 0) - (mv.get(profitAcct.id)?.credit || 0));
    if (Math.abs(net) < 0.005) return { note: '本年利润余额为零，无需年结', net: 0 };
    const lines = [];
    if (net > 0) {
      lines.push({ direction: 'debit', account_id: profitAcct.id, amount: net });
      lines.push({ direction: 'credit', account_id: undistributed.id, amount: net });
    } else {
      lines.push({ direction: 'debit', account_id: undistributed.id, amount: -net });
      lines.push({ direction: 'credit', account_id: profitAcct.id, amount: -net });
    }
    if (b.preview) return { net, lines };
    const info = ctx.db.prepare(
      `INSERT INTO voucher(company_id, period, voucher_type, voucher_date, summary, attach_count, status, is_red, created_by)
       VALUES(?,?,?,?,?,0,'draft',0,?)`
    ).run(company.id, `${year}-12`, company.voucher_prefix, `${year}-12-31`, `${year}年度结转（本年利润转未分配利润）`, ctx.user.id);
    const vid = Number(info.lastInsertRowid);
    const ins = ctx.db.prepare(`INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount) VALUES(?,?,?,?,?)`);
    lines.forEach((l, i) => ins.run(vid, i + 1, l.direction, l.account_id, round2(l.amount)));
    ctx.audit('year_close', 'voucher', vid, { year, net });
    return { voucher_id: vid, net, lines };
  });
}

function runCloseChecks(db, companyId, period) {
  const checks = [];
  // 1. 凭证状态
  const unposted = db.prepare(
    `SELECT status, COUNT(*) c FROM voucher WHERE company_id=? AND period=? AND status IN ('draft','submitted','approved') GROUP BY status`
  ).all(companyId, period);
  const unpostedCount = unposted.reduce((s, r) => s + r.c, 0);
  checks.push({
    key: 'vouchers', name: '本期凭证已全部记账', level: unpostedCount === 0 ? 'ok' : 'error',
    message: unpostedCount === 0 ? '所有有效凭证已记账' : `还有 ${unpostedCount} 张凭证未记账（${unposted.map((u) => `${u.c}张${u.status === 'draft' ? '草稿' : u.status === 'submitted' ? '已提交' : '已审核'}`).join('、')}）`,
  });
  // 2. 试算平衡
  const mv = postedMovement(db, companyId, period);
  let d = 0, c = 0;
  for (const v of mv.values()) { d += v.debit; c += v.credit; }
  checks.push({
    key: 'balance', name: '本期借贷平衡', level: Math.abs(d - c) < 0.005 ? 'ok' : 'error',
    message: `借方 ${round2(d).toFixed(2)}，贷方 ${round2(c).toFixed(2)}${Math.abs(d - c) < 0.005 ? '' : '，相差 ' + (d - c).toFixed(2)}`,
  });
  // 3. 损益结转完成
  const pl = db.prepare("SELECT * FROM account WHERE company_id=? AND category='损益'").all(companyId);
  let plNet = 0;
  for (const a of pl) {
    const m = mv.get(a.id) || { debit: 0, credit: 0 };
    plNet += m.debit - m.credit;
  }
  checks.push({
    key: 'pl', name: '损益结转完成', level: Math.abs(plNet) < 0.005 ? 'ok' : 'error',
    message: Math.abs(plNet) < 0.005 ? '损益科目已结平' : `损益科目尚有余额 ${round2(plNet).toFixed(2)}，需结转`,
  });
  return checks;
}

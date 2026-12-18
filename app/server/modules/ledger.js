// server/modules/ledger.js — 账簿查询：序时簿、总账、明细账、余额表、试算平衡、日记账
import { HttpError } from '../util.js';
import { trialBalance, trialBalanceSummary, openingByAccount, postedMovementRange } from '../services/balance.js';
import { formatVoucherNo } from './voucher.js';

export function register(router) {
  // 凭证序时簿（已记账，含分录）
  router.get('/api/ledger/journal', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    let sql = `SELECT v.*, u.name AS posted_name FROM voucher v LEFT JOIN user u ON u.id=v.posted_by
               WHERE v.company_id=? AND v.status='posted'`;
    const args = [company.id];
    if (q.period) { sql += ' AND v.period=?'; args.push(q.period); }
    if (q.date_from) { sql += ' AND v.voucher_date>=?'; args.push(q.date_from); }
    if (q.date_to) { sql += ' AND v.voucher_date<=?'; args.push(q.date_to); }
    if (q.account_id) {
      sql += ' AND EXISTS(SELECT 1 FROM voucher_line vl WHERE vl.voucher_id=v.id AND vl.account_id=?)';
      args.push(Number(q.account_id));
    }
    if (q.keyword) { sql += ' AND v.summary LIKE ?'; args.push(`%${q.keyword}%`); }
    sql += ' ORDER BY v.voucher_date, v.voucher_no, v.id';
    let rows = ctx.db.prepare(sql).all(...args);
    // 附分录与合计
    const result = rows.map((v) => {
      const lines = ctx.db.prepare(
        `SELECT vl.*, a.code, a.name FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=? ORDER BY vl.line_no`
      ).all(v.id);
      const debit = lines.filter((l) => l.direction === 'debit').reduce((s, l) => s + l.amount, 0);
      const credit = lines.filter((l) => l.direction === 'credit').reduce((s, l) => s + l.amount, 0);
      return { ...v, lines, debit, credit, display_no: formatVoucherNo(v.voucher_type, v.voucher_no) };
    });
    return { vouchers: result };
  });

  // 科目余额表 / 试算平衡
  router.get('/api/ledger/trial-balance', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.period) throw new HttpError(400, '请指定期间');
    const tb = trialBalance(ctx.db, company.id, q.period);
    let rows = tb;
    if (q.leaf_only !== '0') rows = rows.filter((r) => r.is_leaf === 1);
    if (q.category) rows = rows.filter((r) => r.category === q.category);
    if (q.keyword) rows = rows.filter((r) => r.code.includes(q.keyword) || r.name.includes(q.keyword));
    const summary = trialBalanceSummary(ctx.db, company.id, q.period);
    return { rows, summary, period: q.period };
  });

  // 总账（某科目各期间发生额与余额）
  router.get('/api/ledger/general', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const accountId = Number(q.account_id);
    if (!accountId) throw new HttpError(400, '请指定科目');
    const account = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accountId, company.id);
    if (!account) throw new HttpError(404, '科目不存在');
    const periods = ctx.db.prepare(
      `SELECT DISTINCT period FROM voucher WHERE company_id=? AND status='posted' AND period<=? ORDER BY period`
    ).all(company.id, q.to_period || '9999-12');
    const opening = openingByAccount(ctx.db, company.id).get(accountId) || { debit: 0, credit: 0 };
    let carry = opening.debit - opening.credit;
    const rows = [];
    for (const p of periods) {
      const mv = postedMovementRange(ctx.db, company.id, p.period, p.period).get(accountId) || { debit: 0, credit: 0 };
      carry = carry + mv.debit - mv.credit;
      rows.push({ period: p.period, opening: carry - (mv.debit - mv.credit), debit: mv.debit, credit: mv.credit, closing: carry });
    }
    return { account, rows };
  });

  // 明细账（某科目在期间/日期范围内的逐笔记录与余额）
  router.get('/api/ledger/detail', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const accountId = Number(q.account_id);
    if (!accountId) throw new HttpError(400, '请指定科目');
    const account = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accountId, company.id);
    if (!account) throw new HttpError(404, '科目不存在');

    let sql = `SELECT vl.*, v.period, v.voucher_date, v.voucher_no, v.summary AS v_summary, v.voucher_type
               FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
               WHERE v.company_id=? AND v.status='posted' AND vl.account_id=?`;
    const args = [company.id, accountId];
    if (q.from_period) { sql += ' AND v.period>=?'; args.push(q.from_period); }
    if (q.to_period) { sql += ' AND v.period<=?'; args.push(q.to_period); }
    if (q.date_from) { sql += ' AND v.voucher_date>=?'; args.push(q.date_from); }
    if (q.date_to) { sql += ' AND v.voucher_date<=?'; args.push(q.date_to); }
    sql += ' ORDER BY v.voucher_date, v.voucher_no, vl.line_no';
    const lines = ctx.db.prepare(sql).all(...args);

    // 期初 = 启用期初 + 范围前发生额
    const fromPeriod = q.from_period || '0000-00';
    const before = ctx.db.prepare(
      `SELECT SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) d,
              SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) c
       FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND vl.account_id=? AND v.period < ?`
    ).get(company.id, accountId, fromPeriod);
    const opening = openingByAccount(ctx.db, company.id).get(accountId) || { debit: 0, credit: 0 };
    let balance = opening.debit - opening.credit + (before.d || 0) - (before.c || 0);
    const rows = lines.map((l) => {
      const d = l.direction === 'debit' ? l.amount : 0;
      const c = l.direction === 'credit' ? l.amount : 0;
      balance = balance + d - c;
      return {
        ...l,
        display_no: l.voucher_no ? formatVoucherNo(l.voucher_type, l.voucher_no) : null,
        debit: d, credit: c, balance,
      };
    });
    return {
      account,
      opening_balance: opening.debit - opening.credit + (before.d || 0) - (before.c || 0),
      rows,
      closing_balance: balance,
    };
  });

  // 现金/银行日记账
  router.get('/api/ledger/diary', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const accountId = Number(q.account_id);
    if (!accountId) throw new HttpError(400, '请指定现金或银行科目');
    const account = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accountId, company.id);
    if (!account) throw new HttpError(404, '科目不存在');
    const rows = ctx.db.prepare(
      `SELECT vl.*, v.period, v.voucher_date, v.voucher_no, v.summary AS v_summary
       FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND vl.account_id=?
       ORDER BY v.voucher_date, v.voucher_no`
    ).all(company.id, accountId);
    const opening = openingByAccount(ctx.db, company.id).get(accountId) || { debit: 0, credit: 0 };
    let balance = opening.debit - opening.credit;
    const result = rows.map((l) => {
      const d = l.direction === 'debit' ? l.amount : 0;
      const c = l.direction === 'credit' ? l.amount : 0;
      balance = balance + d - c;
      return { ...l, debit: d, credit: c, balance };
    });
    return { account, opening: opening.debit - opening.credit, rows: result, closing: balance };
  });
}

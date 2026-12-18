// server/modules/budget.js — 月度收入/费用预算与执行对比
import { HttpError, round2 } from '../util.js';

export function register(router) {
  // 预算版本列表
  router.get('/api/budget/versions', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT DISTINCT version FROM budget WHERE company_id=? ORDER BY version`
    ).all(company.id);
    return { versions: rows.map((r) => r.version) };
  });

  // 预算明细
  router.get('/api/budget', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    let sql = `SELECT b.*, a.code, a.name AS account_name, d.name AS dept_name, p.name AS project_name
               FROM budget b JOIN account a ON a.id=b.account_id
               LEFT JOIN department d ON d.id=b.department_id
               LEFT JOIN project p ON p.id=b.project_id
               WHERE b.company_id=?`;
    const args = [company.id];
    if (q.version) { sql += ' AND b.version=?'; args.push(q.version); }
    if (q.period) { sql += ' AND b.period=?'; args.push(q.period); }
    sql += ' ORDER BY a.code';
    return { rows: ctx.db.prepare(sql).all(...args) };
  });

  // 保存预算（按版本+期间覆盖）
  router.post('/api/budget', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无预算维护权限');
    const b = ctx.body || {};
    if (!b.version || !b.period) throw new HttpError(400, '请指定预算版本和期间');
    const rows = b.rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, '无预算数据');
    const tx = ctx.db;
    tx.exec('BEGIN');
    try {
      tx.prepare('DELETE FROM budget WHERE company_id=? AND version=? AND period=?').run(company.id, b.version, b.period);
      const ins = tx.prepare(
        `INSERT INTO budget(company_id, version, period, account_id, department_id, project_id, amount, created_by)
         VALUES(?,?,?,?,?,?,?,?)`
      );
      for (const r of rows) {
        ins.run(company.id, b.version, b.period, r.account_id, r.department_id || null, r.project_id || null, round2(Number(r.amount)), ctx.user.id);
      }
      tx.exec('COMMIT');
    } catch (e) { tx.exec('ROLLBACK'); throw e; }
    ctx.audit('save_budget', 'budget', company.id, { version: b.version, period: b.period, count: rows.length });
    return { saved: rows.length };
  });

  // 预算执行对比
  router.get('/api/budget/compare', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.version || !q.period) throw new HttpError(400, '请指定预算版本和期间');
    const budgets = ctx.db.prepare(
      `SELECT b.*, a.code, a.name AS account_name, a.direction, d.name AS dept_name, p.name AS project_name
       FROM budget b JOIN account a ON a.id=b.account_id
       LEFT JOIN department d ON d.id=b.department_id
       LEFT JOIN project p ON p.id=b.project_id
       WHERE b.company_id=? AND b.version=? AND b.period=? ORDER BY a.code`
    ).all(company.id, q.version, q.period);
    // 实际数 = 已记账损益发生额（本年累计：年初至本期），排除损益结转凭证
    const mvRows = ctx.db.prepare(
      `SELECT vl.account_id,
         SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit,
         SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
       FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND v.period>=? AND v.period<=?
         AND NOT EXISTS (
           SELECT 1 FROM voucher_line x JOIN account ax ON ax.id=x.account_id
           WHERE x.voucher_id=vl.voucher_id AND ax.code LIKE '4103%'
         )
       GROUP BY vl.account_id`
    ).all(company.id, `${q.period.slice(0, 4)}-01`, q.period);
    const mv = new Map(mvRows.map((r) => [r.account_id, { debit: r.debit, credit: r.credit }]));
    const rows = budgets.map((b) => {
      const m = mv.get(b.account_id) || { debit: 0, credit: 0 };
      // 收入类贷方为正，费用类借方为正
      const actual = b.direction === 'credit' ? round2(m.credit - m.debit) : round2(m.debit - m.credit);
      const diff = round2(actual - b.amount);
      return {
        ...b, actual, diff,
        completion_rate: b.amount === 0 ? null : round2((actual / b.amount) * 100),
      };
    });
    return { version: q.version, period: q.period, rows };
  });
}

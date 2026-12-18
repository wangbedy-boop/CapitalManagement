// server/modules/settlement.js — 往来核销、账龄、对账单
import { HttpError, round2 } from '../util.js';
import { extractDocs, withRemaining, settlements, aging } from '../services/receivable.js';

function getAccount(db, id, companyId) {
  const a = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(id, companyId);
  if (!a) throw new HttpError(404, '科目不存在');
  return a;
}

function partyLabel(db, d) {
  if (d.party_id) {
    const p = db.prepare('SELECT name FROM party WHERE id=?').get(d.party_id);
    return p ? p.name : `单位#${d.party_id}`;
  }
  if (d.employee_id) {
    const e = db.prepare('SELECT name FROM employee WHERE id=?').get(d.employee_id);
    return e ? e.name : `员工#${d.employee_id}`;
  }
  return '';
}

export function register(router) {
  // 往来科目列表（具有往来辅助核算的科目）
  router.get('/api/settlement/accounts', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT * FROM account WHERE company_id=? AND (aux_config LIKE '%party%' OR aux_config LIKE '%employee%') ORDER BY code`
    ).all(company.id);
    return { accounts: rows };
  });

  // 某往来科目 + 对象的明细（欠款项/结算项/剩余/核销记录）
  router.get('/api/settlement/detail', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.account_id) throw new HttpError(400, '请指定往来科目');
    const account = getAccount(ctx.db, q.account_id, company.id);
    const partyId = q.party_id ? Number(q.party_id) : null;
    const employeeId = q.employee_id ? Number(q.employee_id) : null;
    const { items, offsets } = extractDocs(ctx.db, company.id, account, { partyId, employeeId });
    const sets = settlements(ctx.db, company.id, account.id).filter((s) => {
      if (partyId && s.party_id !== partyId) return false;
      if (employeeId && s.employee_id !== employeeId) return false;
      return true;
    });
    const r = withRemaining(items, offsets, sets);
    // 附结算记录的可读信息
    const setsOut = sets.map((s) => ({
      ...s,
      src_label: s.src_type === 'opening' ? `期初${s.item_no || ''}` : `凭证行#${s.src_id}`,
      pay_label: s.pay_type === 'opening' ? `期初${s.item_no || ''}` : `凭证行#${s.pay_id}`,
    }));
    return {
      account,
      items: r.items.map((x) => ({ ...x, party_label: partyLabel(ctx.db, x) })),
      offsets: r.offsets.map((x) => ({ ...x, party_label: partyLabel(ctx.db, x) })),
      settlements: setsOut,
      outstanding: round2(r.items.reduce((s, x) => s + x.remaining, 0)),
    };
  });

  // 创建核销
  router.post('/api/settlement', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_post') && !caps.has('master_data')) throw new HttpError(403, '无核销权限');
    const b = ctx.body || {};
    const account = getAccount(ctx.db, b.account_id, company.id);
    const amount = round2(Number(b.amount));
    if (!(amount > 0)) throw new HttpError(400, '核销金额必须为正数');
    if (!b.settle_date) throw new HttpError(400, '请填写结算日期');

    // 取该科目的欠款项与结算项
    const { items, offsets } = extractDocs(ctx.db, company.id, account, {});
    const sets = settlements(ctx.db, company.id, account.id);
    const r = withRemaining(items, offsets, sets);

    const src = r.items.find((x) => x.src_type === b.src_type && x.src_id === Number(b.src_id));
    const pay = r.offsets.find((x) => x.src_type === b.pay_type && x.src_id === Number(b.pay_id));
    if (!src) throw new HttpError(404, '欠款项不存在');
    if (!pay) throw new HttpError(404, '结算项不存在');

    // 同一对象、同一科目校验
    if ((src.party_id || null) !== (pay.party_id || null)) throw new HttpError(400, '不同往来单位之间不能直接核销');
    if ((src.employee_id || null) !== (pay.employee_id || null)) throw new HttpError(400, '不同人员之间不能直接核销');
    if (src.remaining < amount - 0.005) throw new HttpError(400, `核销金额超过欠款剩余 ${src.remaining.toFixed(2)} 元`);
    if (pay.remaining < amount - 0.005) throw new HttpError(400, `核销金额超过结算项剩余 ${pay.remaining.toFixed(2)} 元`);

    const info = ctx.db.prepare(
      `INSERT INTO settlement(company_id, account_id, party_id, employee_id, project_id, item_no,
        src_type, src_id, pay_type, pay_id, amount, settle_date, note, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      company.id, account.id, src.party_id || null, src.employee_id || null,
      src.project_id || null, src.item_no || null,
      b.src_type, src.src_id, b.pay_type, pay.src_id, amount, b.settle_date, b.note || null, ctx.user.id
    );
    ctx.audit('create_settlement', 'settlement', Number(info.lastInsertRowid), { account_id: account.id, amount });
    return { id: Number(info.lastInsertRowid) };
  });

  // 撤销核销
  router.post('/api/settlement/:id/reverse', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无撤销权限');
    const s = ctx.db.prepare('SELECT * FROM settlement WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!s) throw new HttpError(404, '核销记录不存在');
    if (s.reversed) throw new HttpError(400, '该核销已撤销');
    ctx.db.prepare(
      `UPDATE settlement SET reversed=1, reversed_by=?, reversed_at=datetime('now','localtime') WHERE id=?`
    ).run(ctx.user.id, s.id);
    ctx.audit('reverse_settlement', 'settlement', s.id, {});
    return { reversed: true };
  });

  // 账龄分析
  router.get('/api/settlement/aging', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.account_id) throw new HttpError(400, '请指定往来科目');
    const asOf = q.as_of || new Date().toISOString().slice(0, 10);
    const result = aging(ctx.db, company.id, Number(q.account_id), asOf);
    result.rows = result.rows.map((x) => ({ ...x, party_label: partyLabel(ctx.db, x) }));
    return result;
  });

  // 对账单（按往来单位）
  router.get('/api/settlement/statement', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.account_id) throw new HttpError(400, '请指定往来科目');
    if (!q.party_id) throw new HttpError(400, '请指定往来单位');
    const account = getAccount(ctx.db, q.account_id, company.id);
    const party = ctx.db.prepare('SELECT * FROM party WHERE id=?').get(q.party_id);
    if (!party) throw new HttpError(404, '往来单位不存在');
    const { items, offsets } = extractDocs(ctx.db, company.id, account, { partyId: Number(q.party_id) });
    const sets = settlements(ctx.db, company.id, account.id).filter((s) => s.party_id === Number(q.party_id));
    const r = withRemaining(items, offsets, sets);
    return {
      account, party,
      items: r.items.map((x) => ({ ...x, party_label: party.name })),
      offsets: r.offsets.map((x) => ({ ...x, party_label: party.name })),
      settlements: sets,
      opening: round2(r.items.reduce((s, x) => s + x.amount, 0) - r.offsets.reduce((s, x) => s + x.amount, 0)),
      outstanding: round2(r.items.reduce((s, x) => s + x.remaining, 0)),
    };
  });
}

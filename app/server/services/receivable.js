// server/services/receivable.js — 往来款：欠款项、结算项、核销、账龄、对账单
import { round2 } from '../util.js';

// 提取某往来科目的"欠款项"（增加方向）与"结算项"（减少方向）
// account.direction: 'debit'=应收/预付/其他应收类；'credit'=应付/预收/其他应付款类
export function extractDocs(db, companyId, account, { partyId, employeeId, asOfDate } = {}) {
  const isDebit = account.direction === 'debit';
  const incDir = isDebit ? 'debit' : 'credit';
  const items = [];
  const offsets = [];

  // 期初往来明细
  const openings = db.prepare(
    `SELECT * FROM opening_balance WHERE company_id=? AND account_id=? AND kind='detail'`
  ).all(companyId, account.id);
  for (const o of openings) {
    const inc = isDebit ? o.debit_amount : o.credit_amount;
    const dec = isDebit ? o.credit_amount : o.debit_amount;
    const base = { party_id: o.aux_party_id, employee_id: o.aux_employee_id, project_id: o.aux_project_id, item_no: o.item_no, occur_date: o.occur_date, due_date: o.due_date, note: o.note };
    if (inc > 0) items.push({ src_type: 'opening', src_id: o.id, amount: round2(inc), date: o.occur_date, is_red: false, ...base });
    if (dec > 0) offsets.push({ src_type: 'opening', src_id: o.id, amount: round2(dec), date: o.occur_date, is_red: false, ...base });
  }

  // 已记账分录
  let sql = `SELECT vl.*, v.voucher_date, v.voucher_no, v.period, v.summary AS v_summary
             FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
             WHERE v.company_id=? AND v.status='posted' AND vl.account_id=?`;
  const args = [companyId, account.id];
  if (asOfDate) { sql += ' AND v.voucher_date<=?'; args.push(asOfDate); }
  sql += ' ORDER BY v.voucher_date, v.voucher_no, vl.line_no';
  const lines = db.prepare(sql).all(...args);

  for (const l of lines) {
    const isInc = l.direction === incDir;
    const signed = isInc ? l.amount : -l.amount;
    const base = {
      party_id: l.aux_party_id, employee_id: l.aux_employee_id, project_id: l.aux_project_id,
      item_no: l.item_no, occur_date: l.occur_date, due_date: l.due_date,
      date: l.voucher_date, voucher_no: l.voucher_no, period: l.period, summary: l.v_summary,
    };
    if (signed > 0) {
      items.push({ src_type: 'line', src_id: l.id, amount: round2(signed), is_red: false, ...base });
    } else if (signed < 0) {
      // 红字增加（同方向负数）也是结算/冲减项；正常减少方向是付款
      offsets.push({ src_type: 'line', src_id: l.id, amount: round2(-signed), is_red: (l.direction === incDir), ...base });
    }
  }

  const match = (d) => {
    if (partyId && d.party_id !== Number(partyId)) return false;
    if (employeeId && d.employee_id !== Number(employeeId)) return false;
    return true;
  };
  return { items: items.filter(match), offsets: offsets.filter(match) };
}

// 结算记录（未撤销）
export function settlements(db, companyId, accountId) {
  return db.prepare(
    `SELECT * FROM settlement WHERE company_id=? AND account_id=? AND reversed=0 ORDER BY settle_date, id`
  ).all(companyId, accountId);
}

// 计算各项的已结算/已分配金额与剩余
export function withRemaining(items, offsets, settlements) {
  const srcSettled = new Map();
  const payAllocated = new Map();
  for (const s of settlements) {
    const sk = `${s.src_type}:${s.src_id}`;
    const pk = `${s.pay_type}:${s.pay_id}`;
    srcSettled.set(sk, (srcSettled.get(sk) || 0) + s.amount);
    payAllocated.set(pk, (payAllocated.get(pk) || 0) + s.amount);
  }
  const itemsOut = items.map((it) => {
    const key = `${it.src_type}:${it.src_id}`;
    const settled = round2(srcSettled.get(key) || 0);
    return { ...it, key, settled, remaining: round2(it.amount - settled) };
  });
  const offsetsOut = offsets.map((o) => {
    const key = `${o.src_type}:${o.src_id}`;
    const allocated = round2(payAllocated.get(key) || 0);
    return { ...o, key, allocated, remaining: round2(o.amount - allocated) };
  });
  return { items: itemsOut, offsets: offsetsOut };
}

// 往来概览：按对象汇总余额
export function receivableSummary(db, companyId, accountId, { asOfDate } = {}) {
  const account = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accountId, companyId);
  if (!account) return [];
  const { items, offsets } = extractDocs(db, companyId, account, { asOfDate });
  const sets = settlements(db, companyId, accountId);
  const { items: it, offsets: of } = withRemaining(items, offsets, sets);
  // 按 party/employee 汇总
  const map = new Map();
  const keyOf = (d) => d.party_id ? `p:${d.party_id}` : (d.employee_id ? `e:${d.employee_id}` : 'none');
  for (const x of it) {
    const k = keyOf(x);
    const cur = map.get(k) || { party_id: x.party_id, employee_id: x.employee_id, project_id: x.project_id, increase: 0, decrease: 0, remaining: 0 };
    cur.increase = round2(cur.increase + x.amount);
    cur.remaining = round2(cur.remaining + x.remaining);
    map.set(k, cur);
  }
  // 增加方向余额（欠款）与减少（结算）分别
  return [...map.values()];
}

// 账龄分析
export function aging(db, companyId, accountId, asOfDate) {
  const account = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accountId, companyId);
  if (!account) return { rows: [], buckets: {} };
  const { items, offsets } = extractDocs(db, companyId, account, { asOfDate });
  const sets = settlements(db, companyId, accountId);
  const { items: it } = withRemaining(items, offsets, sets);
  const buckets = {
    not_due: { label: '未逾期', min: 0, max: Infinity, amount: 0, count: 0 },
    d1_30: { label: '1-30天', min: 1, max: 30, amount: 0, count: 0 },
    d31_90: { label: '31-90天', min: 31, max: 90, amount: 0, count: 0 },
    d91_180: { label: '91-180天', min: 91, max: 180, amount: 0, count: 0 },
    d181_365: { label: '181-365天', min: 181, max: 365, amount: 0, count: 0 },
    over_365: { label: '超过1年', min: 366, max: Infinity, amount: 0, count: 0 },
    no_due: { label: '未填到期日', min: null, max: null, amount: 0, count: 0 },
  };
  const asOf = new Date(asOfDate + 'T00:00:00');
  const rows = [];
  for (const x of it) {
    if (x.remaining <= 0.005) continue;
    let bucket = 'no_due';
    if (x.due_date) {
      const due = new Date(x.due_date + 'T00:00:00');
      const days = Math.round((asOf - due) / (24 * 3600 * 1000));
      if (days <= 0) bucket = 'not_due';
      else if (days <= 30) bucket = 'd1_30';
      else if (days <= 90) bucket = 'd31_90';
      else if (days <= 180) bucket = 'd91_180';
      else if (days <= 365) bucket = 'd181_365';
      else bucket = 'over_365';
    }
    buckets[bucket].amount = round2(buckets[bucket].amount + x.remaining);
    buckets[bucket].count += 1;
    rows.push({ ...x, bucket, bucket_label: buckets[bucket].label });
  }
  return { rows, buckets, asOfDate };
}

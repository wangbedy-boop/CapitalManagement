// server/services/balance.js — 科目余额与发生额计算（复式记账核心）
import { round2 } from '../util.js';

// 期初余额（启用期初）按科目汇总
export function openingByAccount(db, companyId) {
  const rows = db.prepare(
    `SELECT account_id, SUM(debit_amount) AS debit, SUM(credit_amount) AS credit
     FROM opening_balance WHERE company_id=? AND kind='total' GROUP BY account_id`
  ).all(companyId);
  const map = new Map();
  for (const r of rows) map.set(r.account_id, { debit: round2(r.debit), credit: round2(r.credit) });
  return map;
}

// 年初余额（年中启用时用；缺省回落为启用期初）
export function yearOpeningByAccount(db, companyId) {
  const rows = db.prepare(
    `SELECT account_id, SUM(debit_amount) AS debit, SUM(credit_amount) AS credit
     FROM year_opening_balance WHERE company_id=? GROUP BY account_id`
  ).all(companyId);
  if (rows.length) {
    const map = new Map();
    for (const r of rows) map.set(r.account_id, { debit: round2(r.debit), credit: round2(r.credit) });
    return map;
  }
  return openingByAccount(db, companyId);
}

// 启用前各期发生额（年中启用）
export function priorMovementByAccount(db, companyId, beforePeriod) {
  const rows = db.prepare(
    `SELECT account_id, SUM(debit_amount) AS debit, SUM(credit_amount) AS credit
     FROM prior_movement WHERE company_id=? AND period < ? GROUP BY account_id`
  ).all(companyId, beforePeriod);
  const map = new Map();
  for (const r of rows) map.set(r.account_id, { debit: round2(r.debit), credit: round2(r.credit) });
  return map;
}

// 已记账凭证在指定期间的发生额按科目汇总
export function postedMovement(db, companyId, period) {
  const rows = db.prepare(
    `SELECT vl.account_id,
       SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit,
       SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND v.period=?
     GROUP BY vl.account_id`
  ).all(companyId, period);
  const map = new Map();
  for (const r of rows) map.set(r.account_id, { debit: round2(r.debit), credit: round2(r.credit) });
  return map;
}

// 已记账凭证在期间区间（含端点）发生额，按科目汇总
export function postedMovementRange(db, companyId, fromPeriod, toPeriod) {
  const rows = db.prepare(
    `SELECT vl.account_id,
       SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit,
       SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND v.period>=? AND v.period<=?
     GROUP BY vl.account_id`
  ).all(companyId, fromPeriod, toPeriod);
  const map = new Map();
  for (const r of rows) map.set(r.account_id, { debit: round2(r.debit), credit: round2(r.credit) });
  return map;
}

function addTo(map, key, debit, credit) {
  const cur = map.get(key) || { debit: 0, credit: 0 };
  cur.debit = round2(cur.debit + debit);
  cur.credit = round2(cur.credit + credit);
  map.set(key, cur);
}

function sumMap(map) {
  let debit = 0, credit = 0;
  for (const v of map.values()) { debit += v.debit; credit += v.credit; }
  return { debit: round2(debit), credit: round2(credit) };
}

// 计算某科目在指定期间的期初、本期发生、期末（按借/贷两列）
// endPeriod: 目标期间（期末 = 期初 + 至该期间的已记账发生额）
export function accountBalance(db, companyId, accountId, endPeriod) {
  const opening = openingByAccount(db, companyId).get(accountId) || { debit: 0, credit: 0 };
  // 期初 = 启用期初 + 启用前各期（年中） + 目标期间之前的所有已记账发生额
  const before = db.prepare(
    `SELECT vl.account_id,
       SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit,
       SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND v.period < ?
     GROUP BY vl.account_id`
  ).all(companyId, endPeriod);
  let openingD = opening.debit, openingC = opening.credit;
  for (const r of before) {
    if (r.account_id === accountId) { openingD += r.debit; openingC += r.credit; }
  }
  // 年中启用：加启用前各期发生额
  const prior = priorMovementByAccount(db, companyId, endPeriod).get(accountId) || { debit: 0, credit: 0 };
  openingD += prior.debit; openingC += prior.credit;

  const cur = postedMovement(db, companyId, endPeriod).get(accountId) || { debit: 0, credit: 0 };
  const closingD = openingD + cur.debit;
  const closingC = openingC + cur.credit;
  return {
    opening_debit: round2(openingD),
    opening_credit: round2(openingC),
    debit: round2(cur.debit),
    credit: round2(cur.credit),
    closing_debit: round2(closingD),
    closing_credit: round2(closingC),
    net: round2(closingD - closingC),
  };
}

// 全部科目的余额表（用于试算平衡、余额表）
// 返回数组：[{account_id, opening_debit, opening_credit, debit, credit, closing_debit, closing_credit, net}]
export function trialBalance(db, companyId, period) {
  const accounts = db.prepare('SELECT * FROM account WHERE company_id=?').all(companyId);
  const opening = openingByAccount(db, companyId);
  const prior = priorMovementByAccount(db, companyId, period);
  const before = db.prepare(
    `SELECT vl.account_id,
       SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit,
       SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND v.period < ?
     GROUP BY vl.account_id`
  ).all(companyId, period);
  const cur = postedMovement(db, companyId, period);

  const beforeMap = new Map();
  for (const r of before) beforeMap.set(r.account_id, { debit: r.debit, credit: r.credit });

  const result = [];
  for (const a of accounts) {
    const op = opening.get(a.id) || { debit: 0, credit: 0 };
    const pr = prior.get(a.id) || { debit: 0, credit: 0 };
    const bf = beforeMap.get(a.id) || { debit: 0, credit: 0 };
    const cu = cur.get(a.id) || { debit: 0, credit: 0 };
    const openingD = round2(op.debit + pr.debit + bf.debit);
    const openingC = round2(op.credit + pr.credit + bf.credit);
    const closingD = round2(openingD + cu.debit);
    const closingC = round2(openingC + cu.credit);
    result.push({
      account_id: a.id, code: a.code, name: a.name, level: a.level,
      category: a.category, direction: a.direction, parent_id: a.parent_id,
      is_leaf: a.is_leaf, is_active: a.is_active,
      opening_debit: openingD, opening_credit: openingC,
      debit: round2(cu.debit), credit: round2(cu.credit),
      closing_debit: closingD, closing_credit: closingC,
      net: round2(closingD - closingC),
    });
  }
  return result;
}

// 试算平衡汇总（期初借/贷、本期发生借/贷、期末余额借/贷）
export function trialBalanceSummary(db, companyId, period) {
  const tb = trialBalance(db, companyId, period);
  const s = { opening_debit: 0, opening_credit: 0, debit: 0, credit: 0, closing_debit: 0, closing_credit: 0 };
  for (const r of tb) {
    s.opening_debit += r.opening_debit; s.opening_credit += r.opening_credit;
    s.debit += r.debit; s.credit += r.credit;
    // 期末余额：净额>0 计入借方余额，<0 计入贷方余额（绝对值）
    if (r.net > 0) s.closing_debit += r.net;
    else s.closing_credit += -r.net;
  }
  for (const k of Object.keys(s)) s[k] = round2(s[k]);
  s.balanced = Math.abs(s.debit - s.credit) < 0.005 && Math.abs(s.opening_debit - s.opening_credit) < 0.005 && Math.abs(s.closing_debit - s.closing_credit) < 0.005;
  return s;
}

// 期末余额（借正贷负，仅末级科目）Map
export function closingNetMap(db, companyId, period) {
  const tb = trialBalance(db, companyId, period);
  const map = new Map();
  for (const r of tb) map.set(r.account_id, r.net);
  return map;
}

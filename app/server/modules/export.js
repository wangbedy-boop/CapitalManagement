// server/modules/export.js — 模板与导出
import { HttpError, round2 } from '../util.js';
import { buildXlsx, buildCsv } from '../services/xlsx.js';
import { buildBalanceSheet, buildIncomeStatement, buildCashFlow, buildEquityChange } from './report.js';
import { trialBalance, trialBalanceSummary, postedMovement } from '../services/balance.js';
import { extractDocs, withRemaining, settlements, receivableSummary, aging } from '../services/receivable.js';

const REPORT_LABELS = {
  balance_sheet: '资产负债表', income: '利润表', cashflow: '现金流量表', equity: '所有者权益变动表',
  trial_balance: '科目余额表', journal: '凭证序时簿', ledger_detail: '明细账', voucher: '记账凭证',
  trial_balance_summary: '试算平衡', opening_balance: '期初余额', aging: '应收应付账龄', statement: '往来对账单',
  settlement_detail: '核销明细', bank_recon: '银行对账与未达明细', budget_compare: '预算执行对比', close_check: '结账检查', recurring_generations: '周期凭证生成记录', aux_balance: '辅助余额明细',
  sale_invoices: '销售结算单', sale_receipts: '销售收款明细', sale_reconcile: '业财对账表', sale_quotes: '销售报价',
  purchase_orders: '采购订单', purchase_receipts: '采购收货明细', purchase_invoices: '采购结算单',
  warehouse_stock: '库存结存', warehouse_movements: '库存流水',
};

const STATUS_LABEL = { draft: '草稿', submitted: '待审核', approved: '待记账', posted: '已记账', voided: '作废' };

function partyLabel(db, d) {
  const p = d.party_id ? db.prepare('SELECT name FROM party WHERE id=?').get(d.party_id)?.name : null;
  const e = d.employee_id ? db.prepare('SELECT name FROM employee WHERE id=?').get(d.employee_id)?.name : null;
  return p || e || '（未指定对象）';
}

// ---------- 数据提供器：返回 { title, columns:[{key,title,type}], rows:[{...}] } ----------
function bsProvider(db, companyId, f) {
  const d = buildBalanceSheet(db, companyId, f.period);
  const columns = [
    { key: 'name', title: '项目', type: 'text' },
    { key: 'year_open', title: '年初余额', type: 'amount' },
    { key: 'closing', title: '期末余额', type: 'amount' },
  ];
  const rows = [];
  const sec = (n) => rows.push({ name: n, year_open: null, closing: null });
  const push = (x) => rows.push({ name: x.name, year_open: x.year_open, closing: x.closing });
  sec('资产'); d.assets.forEach(push); rows.push({ name: d.total_assets.name, year_open: d.total_assets.year_open, closing: d.total_assets.closing });
  sec('负债'); d.liabilities.forEach(push); rows.push({ name: d.total_liabilities.name, year_open: d.total_liabilities.year_open, closing: d.total_liabilities.closing });
  sec('所有者权益'); d.equity.forEach(push); rows.push({ name: d.total_equity.name, year_open: d.total_equity.year_open, closing: d.total_equity.closing });
  rows.push({ name: d.total_le.name, year_open: d.total_le.year_open, closing: d.total_le.closing });
  return { title: `资产负债表 ${f.period}`, columns, rows };
}

function incomeProvider(db, companyId, f) {
  const from = f.from_period || `${f.period.slice(0, 4)}-01`;
  const cur = buildIncomeStatement(db, companyId, f.period, f.period);
  const cum = buildIncomeStatement(db, companyId, f.period, from);
  const columns = [
    { key: 'name', title: '项目', type: 'text' },
    { key: 'current', title: '本期金额', type: 'amount' },
    { key: 'cumulative', title: '本年累计', type: 'amount' },
  ];
  const rows = cur.lines.map((l, i) => ({ name: l.name, current: l.amount, cumulative: cum.lines[i]?.amount ?? null }));
  return { title: `利润表 ${f.period}`, columns, rows };
}

function cfProvider(db, companyId, f) {
  const d = buildCashFlow(db, companyId, f.period);
  const columns = [{ key: 'name', title: '项目', type: 'text' }, { key: 'amount', title: '本期金额', type: 'amount' }];
  const rows = d.lines.map((l) => ({ name: l.name, amount: l.amount }));
  return { title: `现金流量表 ${f.period}`, columns, rows };
}

function equityProvider(db, companyId, f) {
  const d = buildEquityChange(db, companyId, f.year);
  const columns = [
    { key: 'name', title: '项目', type: 'text' },
    { key: 'capital', title: '实收资本', type: 'amount' },
    { key: 'undistributed', title: '未分配利润', type: 'amount' },
    { key: 'total', title: '合计', type: 'amount' },
  ];
  const rows = [
    { name: '一、上年年末余额', capital: d.opening.capital, undistributed: d.opening.undistributed, total: d.opening.total },
    { name: '二、本年增减变动', capital: null, undistributed: null, total: null },
    { name: '（一）资本增加', capital: d.changes.capital_increase, undistributed: null, total: d.changes.capital_increase },
    { name: '（二）本年净利润', capital: null, undistributed: d.changes.net_profit, total: d.changes.net_profit },
    { name: '三、本年年末余额', capital: d.closing.capital, undistributed: d.closing.undistributed, total: d.closing.total },
  ];
  return { title: `所有者权益变动表 ${f.year}`, columns, rows };
}

function tbProvider(db, companyId, f) {
  const tb = trialBalance(db, companyId, f.period);
  const columns = [
    { key: 'code', title: '科目代码', type: 'code' },
    { key: 'name', title: '科目名称', type: 'text' },
    { key: 'opening_debit', title: '期初借方', type: 'amount' },
    { key: 'opening_credit', title: '期初贷方', type: 'amount' },
    { key: 'debit', title: '本期借方', type: 'amount' },
    { key: 'credit', title: '本期贷方', type: 'amount' },
    { key: 'closing_debit', title: '期末借方', type: 'amount' },
    { key: 'closing_credit', title: '期末贷方', type: 'amount' },
  ];
  const mk = (r) => ({ code: r.code, name: r.name, opening_debit: r.opening_debit, opening_credit: r.opening_credit, debit: r.debit, credit: r.credit, closing_debit: r.closing_debit, closing_credit: r.closing_credit });
  const rows = tb.map(mk);
  // 按类别分组小计（资产/负债/所有者权益/成本/损益）
  if (f.group_by === 'category') {
    const CATS = ['资产', '负债', '所有者权益', '成本', '损益'];
    const out = [];
    for (const cat of CATS) {
      const group = tb.filter((r) => r.category === cat);
      if (!group.length) continue;
      out.push({ code: '', name: `【${cat}】`, opening_debit: null, opening_credit: null, debit: null, credit: null, closing_debit: null, closing_credit: null });
      group.forEach((r) => out.push(mk(r)));
      const sum = group.reduce((s, r) => ({
        opening_debit: round2(s.opening_debit + r.opening_debit), opening_credit: round2(s.opening_credit + r.opening_credit),
        debit: round2(s.debit + r.debit), credit: round2(s.credit + r.credit),
        closing_debit: round2(s.closing_debit + r.closing_debit), closing_credit: round2(s.closing_credit + r.closing_credit),
      }), { opening_debit: 0, opening_credit: 0, debit: 0, credit: 0, closing_debit: 0, closing_credit: 0 });
      out.push({ code: '', name: `${cat}小计`, ...sum });
    }
    const total = trialBalanceSummary(db, companyId, f.period);
    out.push({ code: '', name: '合计', opening_debit: total.opening_debit, opening_credit: total.opening_credit, debit: total.debit, credit: total.credit, closing_debit: total.closing_debit, closing_credit: total.closing_credit });
    return { title: `科目余额表 ${f.period}`, columns, rows: out };
  }
  const total = trialBalanceSummary(db, companyId, f.period);
  rows.push({ code: '', name: '合计', opening_debit: total.opening_debit, opening_credit: total.opening_credit, debit: total.debit, credit: total.credit, closing_debit: total.closing_debit, closing_credit: total.closing_credit });
  return { title: `科目余额表 ${f.period}`, columns, rows };
}

function journalProvider(db, companyId, f) {
  let clause = '';
  const args = [companyId];
  if (f.period) { clause = 'AND period=?'; args.push(f.period); }
  else {
    if (f.period_from) { clause += ' AND period>=?'; args.push(f.period_from); }
    if (f.period_to) { clause += ' AND period<=?'; args.push(f.period_to); }
  }
  const vouchers = db.prepare(`SELECT * FROM voucher WHERE company_id=? ${clause} ORDER BY voucher_date, voucher_no, id`).all(...args);
  const columns = [
    { key: 'display_no', title: '凭证号', type: 'code' },
    { key: 'voucher_date', title: '日期', type: 'date' },
    { key: 'summary', title: '摘要', type: 'text' },
    { key: 'debit', title: '借方合计', type: 'amount' },
    { key: 'credit', title: '贷方合计', type: 'amount' },
    { key: 'status', title: '状态', type: 'text' },
    { key: 'created_name', title: '制单', type: 'text' },
    { key: 'approved_name', title: '审核', type: 'text' },
    { key: 'posted_name', title: '记账', type: 'text' },
  ];
  const sum = db.prepare(`SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE 0 END) d, SUM(CASE WHEN direction='credit' THEN amount ELSE 0 END) c FROM voucher_line WHERE voucher_id=?`);
  const rows = vouchers.map((v) => {
    const s = sum.get(v.id);
    const displayNo = v.voucher_no ? `${v.voucher_type || '记'}-${String(v.voucher_no).padStart(4, '0')}` : `临时-${String(v.id).padStart(4, '0')}`;
    return { display_no: displayNo, voucher_date: v.voucher_date, summary: v.summary, debit: round2(s.d || 0), credit: round2(s.c || 0), status: STATUS_LABEL[v.status] || v.status, created_name: v.created_name, approved_name: v.approved_name, posted_name: v.posted_name };
  });
  const rangeLabel = f.period || `${f.period_from || '最早'} 至 ${f.period_to || '最晚'}`;
  return { title: `凭证序时簿 ${rangeLabel}`, columns, rows };
}

function ledgerProvider(db, companyId, f) {
  const acc = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(Number(f.account_id), companyId);
  if (!acc) throw new HttpError(404, '科目不存在');
  const tb = trialBalance(db, companyId, f.period).find((r) => r.account_id === acc.id);
  const opening = tb ? round2(tb.opening_debit - tb.opening_credit) : 0;
  const lines = db.prepare(
    `SELECT vl.*, v.voucher_date, v.voucher_no, v.voucher_type, v.summary AS v_summary
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND vl.account_id=? AND v.period=?
     ORDER BY v.voucher_date, v.voucher_no, vl.line_no`
  ).all(companyId, acc.id, f.period);
  const columns = [
    { key: 'voucher_date', title: '日期', type: 'date' },
    { key: 'voucher_no', title: '凭证号', type: 'code' },
    { key: 'summary', title: '摘要', type: 'text' },
    { key: 'debit', title: '借方', type: 'amount' },
    { key: 'credit', title: '贷方', type: 'amount' },
    { key: 'balance', title: '余额', type: 'amount' },
  ];
  const rows = [];
  rows.push({ voucher_date: null, voucher_no: null, summary: '期初余额', debit: null, credit: null, balance: opening });
  let bal = opening;
  for (const l of lines) {
    const debit = l.direction === 'debit' ? l.amount : 0;
    const credit = l.direction === 'credit' ? l.amount : 0;
    bal = round2(bal + debit - credit);
    const displayNo = l.voucher_no ? `${l.voucher_type || '记'}-${String(l.voucher_no).padStart(4, '0')}` : '';
    rows.push({ voucher_date: l.voucher_date, voucher_no: displayNo, summary: l.v_summary, debit, credit, balance: bal });
  }
  return { title: `${acc.code} ${acc.name} 明细账 ${f.period}`, columns, rows };
}

function voucherProvider(db, companyId, f) {
  let ids = (f.voucher_ids || []).map(Number).filter(Boolean);
  if (!ids.length) {
    // 无勾选时按期间区间导出（单月 period 或 period_from/period_to）
    let clause = '';
    const args = [companyId];
    if (f.period) { clause = 'AND period=?'; args.push(f.period); }
    else {
      if (f.period_from) { clause += ' AND period>=?'; args.push(f.period_from); }
      if (f.period_to) { clause += ' AND period<=?'; args.push(f.period_to); }
    }
    ids = db.prepare(`SELECT id FROM voucher WHERE company_id=? ${clause} ORDER BY voucher_date, voucher_no, id`).all(...args).map((r) => r.id);
  }
  if (!ids.length) throw new HttpError(400, '请选择要导出的凭证');
  const columns = [
    { key: 'display_no', title: '凭证号', type: 'code' },
    { key: 'voucher_date', title: '日期', type: 'date' },
    { key: 'summary', title: '摘要', type: 'text' },
    { key: 'account', title: '科目', type: 'text' },
    { key: 'aux', title: '辅助项', type: 'text' },
    { key: 'debit', title: '借方', type: 'amount' },
    { key: 'credit', title: '贷方', type: 'amount' },
  ];
  const rows = [];
  const auxOf = (l) => {
    const p = l.aux_party_id ? db.prepare('SELECT name FROM party WHERE id=?').get(l.aux_party_id)?.name : null;
    const e = l.aux_employee_id ? db.prepare('SELECT name FROM employee WHERE id=?').get(l.aux_employee_id)?.name : null;
    return [p, e].filter(Boolean).join('/');
  };
  for (const vid of ids) {
    const v = db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(vid, companyId);
    if (!v) continue;
    const displayNo = v.voucher_no ? `${v.voucher_type || '记'}-${String(v.voucher_no).padStart(4, '0')}` : `临时-${String(v.id).padStart(4, '0')}`;
    const lines = db.prepare(`SELECT vl.*, a.code, a.name FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=? ORDER BY vl.line_no`).all(vid);
    if (!lines.length) continue;
    rows.push({ display_no: displayNo, voucher_date: v.voucher_date, summary: v.summary, account: null, aux: null, debit: null, credit: null });
    for (const l of lines) {
      rows.push({ display_no: '', voucher_date: '', summary: l.item_no || '', account: `${l.code} ${l.name}`, aux: auxOf(l), debit: l.direction === 'debit' ? l.amount : null, credit: l.direction === 'credit' ? l.amount : null });
    }
    const d = lines.reduce((s, l) => s + (l.direction === 'debit' ? l.amount : 0), 0);
    const c = lines.reduce((s, l) => s + (l.direction === 'credit' ? l.amount : 0), 0);
    rows.push({ display_no: '', voucher_date: '', summary: '合计', account: null, aux: null, debit: round2(d), credit: round2(c) });
  }
  return { title: `记账凭证`, columns, rows };
}

// ===== 第二批 =====
function tbsProvider(db, companyId, f) {
  const s = trialBalanceSummary(db, companyId, f.period);
  const columns = [
    { key: 'name', title: '项目', type: 'text' },
    { key: 'debit', title: '借方', type: 'amount' },
    { key: 'credit', title: '贷方', type: 'amount' },
  ];
  const rows = [
    { name: '期初余额', debit: s.opening_debit, credit: s.opening_credit },
    { name: '本期发生额', debit: s.debit, credit: s.credit },
    { name: '期末余额', debit: s.closing_debit, credit: s.closing_credit },
  ];
  return { title: `试算平衡 ${f.period}`, columns, rows };
}

function openingProvider(db, companyId, f) {
  const rows = db.prepare(
    `SELECT o.*, a.code, a.name FROM opening_balance o JOIN account a ON a.id=o.account_id
     WHERE o.company_id=? ORDER BY a.code`
  ).all(companyId);
  const columns = [
    { key: 'code', title: '科目代码', type: 'code' },
    { key: 'name', title: '科目名称', type: 'text' },
    { key: 'kind', title: '类型', type: 'text' },
    { key: 'item_no', title: '单号', type: 'code' },
    { key: 'party', title: '对象', type: 'text' },
    { key: 'debit', title: '借方', type: 'amount' },
    { key: 'credit', title: '贷方', type: 'amount' },
  ];
  const out = rows.map((r) => ({ code: r.code, name: r.name, kind: r.kind === 'detail' ? '明细' : '汇总', item_no: r.item_no, party: partyLabel(db, r), debit: r.debit_amount, credit: r.credit_amount }));
  return { title: '期初余额', columns, rows: out };
}

function agingProvider(db, companyId, f) {
  const accId = Number(f.account_id);
  if (!accId) throw new HttpError(400, '请指定往来科目');
  const acc = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accId, companyId);
  const asOf = f.as_of || f.period ? (f.as_of || `${f.period}-28`) : null;
  const r = aging(db, companyId, accId, asOf);
  const columns = [
    { key: 'party', title: '往来对象', type: 'text' },
    { key: 'item_no', title: '单号', type: 'code' },
    { key: 'due_date', title: '到期日', type: 'date' },
    { key: 'bucket', title: '账龄', type: 'text' },
    { key: 'remaining', title: '余额', type: 'amount' },
  ];
  const rows = r.rows.map((x) => ({ party: partyLabel(db, x), item_no: x.item_no, due_date: x.due_date, bucket: x.bucket_label, remaining: x.remaining }));
  return { title: `${acc.code} ${acc.name} 账龄分析 ${asOf || ''}`, columns, rows };
}

function statementProvider(db, companyId, f) {
  const accId = Number(f.account_id);
  if (!accId) throw new HttpError(400, '请指定往来科目');
  const acc = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accId, companyId);
  const pid = f.party_id ? Number(f.party_id) : null;
  const eid = f.employee_id ? Number(f.employee_id) : null;
  const list = receivableSummary(db, companyId, accId).filter((x) => (!pid || x.party_id === pid) && (!eid || x.employee_id === eid));
  const columns = [
    { key: 'party', title: '往来对象', type: 'text' },
    { key: 'increase', title: '本期增加', type: 'amount' },
    { key: 'remaining', title: '期末余额', type: 'amount' },
  ];
  const rows = list.map((x) => ({ party: partyLabel(db, x), increase: x.increase, remaining: x.remaining }));
  return { title: `${acc.code} ${acc.name} 往来对账单`, columns, rows };
}

function settlementDetailProvider(db, companyId, f) {
  const accId = Number(f.account_id);
  if (!accId) throw new HttpError(400, '请指定往来科目');
  const acc = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accId, companyId);
  const sets = settlements(db, companyId, accId);
  const { items, offsets } = extractDocs(db, companyId, acc, {});
  const itemById = new Map(items.map((x) => [`${x.src_type}:${x.src_id}`, x]));
  const offById = new Map(offsets.map((x) => [`${x.src_type}:${x.src_id}`, x]));
  const columns = [
    { key: 'party', title: '对象', type: 'text' },
    { key: 'item_no', title: '欠款单号', type: 'code' },
    { key: 'amount', title: '核销金额', type: 'amount' },
    { key: 'settle_date', title: '核销日期', type: 'date' },
    { key: 'reversed', title: '状态', type: 'text' },
  ];
  const rows = sets.map((s) => {
    const it = itemById.get(`${s.src_type}:${s.src_id}`);
    return { party: it ? partyLabel(db, it) : '', item_no: s.item_no, amount: s.amount, settle_date: s.settle_date, reversed: s.reversed ? '已撤销' : '生效' };
  });
  return { title: `${acc.code} ${acc.name} 核销明细`, columns, rows };
}

function bankReconProvider(db, companyId, f) {
  const baId = Number(f.bank_account_id);
  if (!baId) throw new HttpError(400, '请指定银行账户');
  const ba = db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(baId, companyId);
  if (!ba) throw new HttpError(404, '银行账户不存在');
  const mv = db.prepare(`SELECT SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE -vl.amount END) net FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE v.company_id=? AND v.status='posted' AND vl.account_id=?`).get(companyId, ba.account_id);
  const bookBalance = round2(ba.opening_book_balance + (mv.net || 0));
  const st = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM bank_statement WHERE company_id=? AND bank_account_id=?').get(companyId, baId);
  const statementBalance = round2(ba.opening_statement_balance + (st.s || 0));
  const columns = [
    { key: 'name', title: '项目', type: 'text' },
    { key: 'detail', title: '明细', type: 'text' },
    { key: 'amount', title: '金额', type: 'amount' },
  ];
  const rows = [
    { name: '公司账面余额', detail: '', amount: bookBalance },
    { name: '银行对账单余额', detail: '', amount: statementBalance },
    { name: '账收银未收', detail: '', amount: 0 },
    { name: '账付银未付', detail: '', amount: 0 },
    { name: '银收账未收', detail: '', amount: 0 },
    { name: '银付账未付', detail: '', amount: 0 },
  ];
  return { title: `${ba.name} 银行对账`, columns, rows };
}

function budgetCompareProvider(db, companyId, f) {
  const version = f.version;
  const period = f.period;
  if (!version || !period) throw new HttpError(400, '请指定预算版本和期间');
  const budgets = db.prepare(
    `SELECT b.*, a.code, a.name AS account_name, a.direction, d.name AS dept_name, p.name AS project_name
     FROM budget b JOIN account a ON a.id=b.account_id LEFT JOIN department d ON d.id=b.department_id LEFT JOIN project p ON p.id=b.project_id
     WHERE b.company_id=? AND b.version=? AND b.period=? ORDER BY a.code`
  ).all(companyId, version, period);
  const mvRows = db.prepare(
    `SELECT vl.account_id, SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE 0 END) AS debit, SUM(CASE WHEN vl.direction='credit' THEN vl.amount ELSE 0 END) AS credit
     FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
     WHERE v.company_id=? AND v.status='posted' AND v.period>=? AND v.period<=? AND NOT EXISTS (SELECT 1 FROM voucher_line x JOIN account ax ON ax.id=x.account_id WHERE x.voucher_id=vl.voucher_id AND ax.code LIKE '4103%')
     GROUP BY vl.account_id`
  ).all(companyId, `${period.slice(0, 4)}-01`, period);
  const mv = new Map(mvRows.map((r) => [r.account_id, { debit: r.debit, credit: r.credit }]));
  const columns = [
    { key: 'code', title: '科目', type: 'code' },
    { key: 'name', title: '科目名称', type: 'text' },
    { key: 'budget', title: '预算金额', type: 'amount' },
    { key: 'actual', title: '实际金额', type: 'amount' },
    { key: 'diff', title: '差异', type: 'amount' },
    { key: 'rate', title: '完成率%', type: 'amount' },
  ];
  const rows = budgets.map((b) => {
    const m = mv.get(b.account_id) || { debit: 0, credit: 0 };
    const actual = b.direction === 'credit' ? round2(m.credit - m.debit) : round2(m.debit - m.credit);
    const diff = round2(actual - b.amount);
    return { code: b.code, name: b.account_name, budget: b.amount, actual, diff, rate: b.amount === 0 ? null : round2((actual / b.amount) * 100) };
  });
  return { title: `预算执行对比 ${version} ${period}`, columns, rows };
}

function closeCheckProvider(db, companyId, f) {
  const period = f.period;
  const mv = postedMovement(db, companyId, period);
  let d = 0, c = 0; for (const v of mv.values()) { d += v.debit; c += v.credit; }
  const unposted = db.prepare(`SELECT status, COUNT(*) c FROM voucher WHERE company_id=? AND period=? AND status IN ('draft','submitted','approved') GROUP BY status`).all(companyId, period);
  const unpostedCount = unposted.reduce((s, r) => s + r.c, 0);
  const columns = [
    { key: 'name', title: '检查项', type: 'text' },
    { key: 'level', title: '结果', type: 'text' },
    { key: 'message', title: '说明', type: 'text' },
  ];
  const rows = [
    { name: '本期凭证已全部记账', level: unpostedCount === 0 ? '通过' : '未通过', message: unpostedCount === 0 ? '所有有效凭证已记账' : `还有 ${unpostedCount} 张未记账` },
    { name: '本期借贷平衡', level: Math.abs(d - c) < 0.005 ? '通过' : '未通过', message: `借方 ${round2(d).toFixed(2)}，贷方 ${round2(c).toFixed(2)}` },
  ];
  return { title: `结账检查 ${period}`, columns, rows };
}

function recurringGenProvider(db, companyId, f) {
  const rows = db.prepare(
    `SELECT g.*, t.name AS template_name FROM recurring_generation g JOIN voucher_template t ON t.id=g.template_id WHERE g.company_id=? ORDER BY g.scheduled_date DESC`
  ).all(companyId);
  const columns = [
    { key: 'template_name', title: '模板', type: 'text' },
    { key: 'scheduled_date', title: '计划日期', type: 'date' },
    { key: 'status', title: '状态', type: 'text' },
    { key: 'voucher_id', title: '生成凭证', type: 'text' },
    { key: 'error', title: '说明', type: 'text' },
  ];
  const statusLabel2 = { generated: '已生成', skipped: '已跳过', failed: '失败' };
  const out = rows.map((r) => ({ template_name: r.template_name, scheduled_date: r.scheduled_date, status: statusLabel2[r.status] || r.status, voucher_id: r.voucher_id ? String(r.voucher_id) : '', error: r.error }));
  return { title: '周期凭证生成记录', columns, rows: out };
}

function auxBalanceProvider(db, companyId, f) {
  const accId = Number(f.account_id);
  if (!accId) throw new HttpError(400, '请指定科目');
  const acc = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(accId, companyId);
  const list = receivableSummary(db, companyId, accId);
  const columns = [
    { key: 'party', title: '辅助对象', type: 'text' },
    { key: 'increase', title: '本期增加', type: 'amount' },
    { key: 'remaining', title: '期末余额', type: 'amount' },
  ];
  const rows = list.map((x) => ({ party: partyLabel(db, x), increase: x.increase, remaining: x.remaining }));
  return { title: `${acc.code} ${acc.name} 辅助余额明细`, columns, rows };
}

// ===== 销售模块导出 =====
const SALE_STATUS_LABEL = { draft: '草稿', confirmed: '已确认', partial_paid: '部分收款', paid: '已结清', voided: '已作废' };
const SALE_FIN_LABEL = { pending: '待审核', returned: '已退回', posted: '已记账', corrected: '已更正', voided: '已作废' };
const VOUCHER_STATUS_LABEL = { draft: '待审核', submitted: '待审核', approved: '待记账', posted: '已记账', void: '已作废' };
const QUOTE_STATUS_LABEL = { draft: '草稿', submitted: '已提交', sent: '已发出', accepted: '已接受', rejected: '已拒绝', expired: '已过期', closed: '已关闭' };

function saleQuotesProvider(db, companyId, f) {
  let sql = `SELECT q.*, p.name AS customer_name, pr.name AS project_name FROM sale_quote q
     LEFT JOIN party p ON p.id=q.customer_id LEFT JOIN project pr ON pr.id=q.project_id WHERE q.company_id=?`;
  const args = [companyId];
  if (f.status) { sql += ' AND q.status=?'; args.push(f.status); }
  if (f.customer_id) { sql += ' AND q.customer_id=?'; args.push(Number(f.customer_id)); }
  if (f.date_from) { sql += ' AND q.quote_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND q.quote_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (q.quote_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY q.id DESC';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'quote_no', title: '报价单号', type: 'code' },
    { key: 'quote_date', title: '报价日期', type: 'date' },
    { key: 'valid_until', title: '有效期', type: 'date' },
    { key: 'customer_name', title: '客户', type: 'text' },
    { key: 'project_name', title: '项目', type: 'text' },
    { key: 'untaxed_amount', title: '未税金额', type: 'amount' },
    { key: 'tax_amount', title: '税额', type: 'amount' },
    { key: 'total_amount', title: '价税合计', type: 'amount' },
    { key: 'status', title: '状态', type: 'text' },
    { key: 'remark', title: '备注', type: 'text' },
  ];
  const out = rows.map((r) => ({
    quote_no: r.quote_no, quote_date: r.quote_date, valid_until: r.valid_until, customer_name: r.customer_name, project_name: r.project_name,
    untaxed_amount: r.untaxed_amount, tax_amount: r.tax_amount, total_amount: r.total_amount,
    status: QUOTE_STATUS_LABEL[r.status] || r.status, remark: r.remark,
  }));
  return { title: '销售报价', columns, rows: out };
}

function saleInvoiceProvider(db, companyId, f) {
  let sql = `SELECT i.*, p.name AS customer_name, v.status AS voucher_status, v.voucher_no, v.voucher_type, bs.status AS fin_status
     FROM sale_invoice i LEFT JOIN party p ON p.id=i.customer_id LEFT JOIN voucher v ON v.id=i.voucher_id
     LEFT JOIN business_source bs ON bs.id=i.business_source_id WHERE i.company_id=?`;
  const args = [companyId];
  if (f.status) { sql += ' AND i.status=?'; args.push(f.status); }
  if (f.customer_id) { sql += ' AND i.customer_id=?'; args.push(Number(f.customer_id)); }
  if (f.date_from) { sql += ' AND i.invoice_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND i.invoice_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (i.invoice_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY i.id DESC';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'invoice_no', title: '结算单号', type: 'code' },
    { key: 'invoice_date', title: '业务日期', type: 'date' },
    { key: 'customer_name', title: '客户', type: 'text' },
    { key: 'untaxed_amount', title: '未税金额', type: 'amount' },
    { key: 'tax_amount', title: '税额', type: 'amount' },
    { key: 'total_amount', title: '价税合计', type: 'amount' },
    { key: 'status', title: '业务状态', type: 'text' },
    { key: 'fin_status', title: '财务状态', type: 'text' },
    { key: 'display_no', title: '凭证号', type: 'code' },
  ];
  const out = rows.map((r) => ({
    invoice_no: r.invoice_no, invoice_date: r.invoice_date, customer_name: r.customer_name,
    untaxed_amount: r.untaxed_amount, tax_amount: r.tax_amount, total_amount: r.total_amount,
    status: SALE_STATUS_LABEL[r.status] || r.status,
    fin_status: r.fin_status ? (SALE_FIN_LABEL[r.fin_status] || r.fin_status) : (r.voucher_status ? (VOUCHER_STATUS_LABEL[r.voucher_status] || r.voucher_status) : '未推送'),
    display_no: r.voucher_no ? `${r.voucher_type || '记'}-${String(r.voucher_no).padStart(4, '0')}` : '',
  }));
  return { title: '销售结算单', columns, rows: out };
}

function saleReceiptProvider(db, companyId, f) {
  let sql = `SELECT r.*, p.name AS customer_name, ba.name AS bank_name FROM sale_receipt r
     LEFT JOIN party p ON p.id=r.customer_id LEFT JOIN bank_account ba ON ba.id=r.bank_account_id WHERE r.company_id=?`;
  const args = [companyId];
  if (f.receipt_type) { sql += ' AND r.receipt_type=?'; args.push(f.receipt_type); }
  if (f.customer_id) { sql += ' AND r.customer_id=?'; args.push(Number(f.customer_id)); }
  if (f.date_from) { sql += ' AND r.receipt_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND r.receipt_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (r.receipt_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY r.id DESC';
  const rows = db.prepare(sql).all(...args);
  const TYPE = { receipt: '收款', advance: '预收', refund: '退款' };
  const S = { draft: '草稿', confirmed: '已确认', voided: '已作废' };
  const columns = [
    { key: 'receipt_no', title: '收款单号', type: 'code' },
    { key: 'receipt_date', title: '收款日期', type: 'date' },
    { key: 'customer_name', title: '客户', type: 'text' },
    { key: 'receipt_type', title: '类型', type: 'text' },
    { key: 'amount', title: '金额', type: 'amount' },
    { key: 'bank_name', title: '银行账户', type: 'text' },
    { key: 'status', title: '状态', type: 'text' },
  ];
  const out = rows.map((r) => ({ receipt_no: r.receipt_no, receipt_date: r.receipt_date, customer_name: r.customer_name, receipt_type: TYPE[r.receipt_type] || r.receipt_type, amount: r.amount, bank_name: r.bank_name, status: S[r.status] || r.status }));
  return { title: '销售收款明细', columns, rows: out };
}

function saleReconcileProvider(db, companyId, f) {
  const asOf = f.as_of || (f.period ? `${f.period}-28` : null);
  const safeJson = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  let arId = f.account_id ? Number(f.account_id) : null;
  if (!arId) {
    const m = db.prepare('SELECT ar_account_id FROM sale_account_mapping WHERE company_id=?').get(companyId);
    arId = m?.ar_account_id || null;
  }
  if (!arId) arId = db.prepare("SELECT id FROM account WHERE company_id=? AND code='1122'").get(companyId)?.id || null;
  const columns = [
    { key: 'party_name', title: '客户', type: 'text' },
    { key: 'sales_outstanding', title: '销售端未结', type: 'amount' },
    { key: 'financial_outstanding', title: '财务应收余额', type: 'amount' },
    { key: 'diff', title: '差额', type: 'amount' },
  ];
  if (!arId) return { title: `业财对账表 ${asOf || ''}`, columns, rows: [] };
  const ar = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(arId, companyId);
  const { items, offsets } = extractDocs(db, companyId, ar, { asOfDate: asOf });
  const r = withRemaining(items, offsets, settlements(db, companyId, ar.id));
  const fin = new Map();
  for (const x of r.items) { if (!x.party_id) continue; fin.set(x.party_id, round2((fin.get(x.party_id) || 0) + x.remaining)); }
  const sales = new Map();
  const allocByInvoice = new Map();
  for (const rc of db.prepare("SELECT * FROM sale_receipt WHERE company_id=? AND status!='voided' AND receipt_type='receipt'").all(companyId)) {
    for (const a of safeJson(rc.allocations)) allocByInvoice.set(Number(a.invoice_id), round2((allocByInvoice.get(Number(a.invoice_id)) || 0) + (a.amount || 0)));
  }
  for (const inv of db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND status!='voided'").all(companyId)) {
    const outstanding = round2(inv.total_amount - (allocByInvoice.get(inv.id) || 0));
    if (outstanding > 0.005) sales.set(inv.customer_id, round2((sales.get(inv.customer_id) || 0) + outstanding));
  }
  const ids = new Set([...fin.keys(), ...sales.keys()]);
  const rows = [...ids].map((pid) => {
    const p = db.prepare('SELECT name FROM party WHERE id=?').get(pid);
    const s = sales.get(pid) || 0, fl = fin.get(pid) || 0;
    return { party_name: p?.name || `客户#${pid}`, sales_outstanding: s, financial_outstanding: fl, diff: round2(s - fl) };
  }).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  return { title: `业财对账表 ${asOf || ''}`, columns, rows };
}

// ===== 采购与仓库导出 =====
const PO_STATUS = { draft: '草稿', submitted: '已提交', confirmed: '已确认', partial_received: '部分收货', received: '已收货', closed: '已关闭', voided: '已作废' };

function purchaseOrderProvider(db, companyId, f) {
  let sql = `SELECT o.*, p.name AS supplier_name FROM purchase_order o LEFT JOIN party p ON p.id=o.supplier_id WHERE o.company_id=?`;
  const args = [companyId];
  if (f.status) { sql += ' AND o.status=?'; args.push(f.status); }
  if (f.supplier_id) { sql += ' AND o.supplier_id=?'; args.push(Number(f.supplier_id)); }
  if (f.date_from) { sql += ' AND o.order_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND o.order_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (o.order_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY o.id DESC';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'order_no', title: '订单号', type: 'code' }, { key: 'order_date', title: '下单日期', type: 'date' },
    { key: 'supplier_name', title: '供应商', type: 'text' }, { key: 'untaxed', title: '未税金额', type: 'amount' },
    { key: 'tax', title: '税额', type: 'amount' }, { key: 'total', title: '价税合计', type: 'amount' }, { key: 'status', title: '状态', type: 'text' },
  ];
  return { title: '采购订单', columns, rows: rows.map((r) => ({ order_no: r.order_no, order_date: r.order_date, supplier_name: r.supplier_name, untaxed: r.untaxed, tax: r.tax, total: r.total, status: PO_STATUS[r.status] || r.status })) };
}

function purchaseReceiptProvider(db, companyId, f) {
  let sql = `SELECT r.*, p.name AS supplier_name, o.order_no, w.name AS warehouse_name FROM purchase_receipt r LEFT JOIN party p ON p.id=r.supplier_id LEFT JOIN purchase_order o ON o.id=r.order_id LEFT JOIN warehouse w ON w.id=r.warehouse_id WHERE r.company_id=?`;
  const args = [companyId];
  if (f.supplier_id) { sql += ' AND r.supplier_id=?'; args.push(Number(f.supplier_id)); }
  if (f.date_from) { sql += ' AND r.receive_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND r.receive_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (r.receipt_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY r.id DESC';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'receipt_no', title: '收货单号', type: 'code' }, { key: 'receive_date', title: '收货日期', type: 'date' },
    { key: 'supplier_name', title: '供应商', type: 'text' }, { key: 'warehouse_name', title: '仓库', type: 'text' },
    { key: 'quantity', title: '数量', type: 'amount' }, { key: 'amount', title: '金额', type: 'amount' }, { key: 'accepted', title: '验收', type: 'text' },
  ];
  return { title: '采购收货明细', columns, rows: rows.map((r) => ({ receipt_no: r.receipt_no, receive_date: r.receive_date, supplier_name: r.supplier_name, warehouse_name: r.warehouse_name, quantity: r.quantity, amount: r.amount, accepted: r.accepted ? '已验收' : '待验收' })) };
}

function purchaseInvoiceProvider(db, companyId, f) {
  let sql = `SELECT i.*, p.name AS supplier_name, v.status AS voucher_status, v.voucher_no, v.voucher_type FROM purchase_invoice i LEFT JOIN party p ON p.id=i.supplier_id LEFT JOIN voucher v ON v.id=i.voucher_id WHERE i.company_id=?`;
  const args = [companyId];
  if (f.status) { sql += ' AND i.status=?'; args.push(f.status); }
  if (f.supplier_id) { sql += ' AND i.supplier_id=?'; args.push(Number(f.supplier_id)); }
  if (f.date_from) { sql += ' AND i.invoice_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND i.invoice_date<=?'; args.push(f.date_to); }
  if (f.keyword) { sql += ' AND (i.invoice_no LIKE ? OR p.name LIKE ?)'; args.push(`%${f.keyword}%`, `%${f.keyword}%`); }
  sql += ' ORDER BY i.id DESC';
  const rows = db.prepare(sql).all(...args);
  const S = { draft: '草稿', submitted: '已提交', approved: '已审批', pushed: '已推送', partial_paid: '部分付款', paid: '已结清', voided: '已作废' };
  const columns = [
    { key: 'invoice_no', title: '结算单号', type: 'code' }, { key: 'invoice_date', title: '业务日期', type: 'date' },
    { key: 'supplier_name', title: '供应商', type: 'text' }, { key: 'untaxed', title: '未税金额', type: 'amount' },
    { key: 'tax', title: '税额', type: 'amount' }, { key: 'total', title: '价税合计', type: 'amount' },
    { key: 'status', title: '状态', type: 'text' }, { key: 'display_no', title: '凭证号', type: 'code' },
  ];
  return { title: '采购结算单', columns, rows: rows.map((r) => ({ invoice_no: r.invoice_no, invoice_date: r.invoice_date, supplier_name: r.supplier_name, untaxed: r.untaxed, tax: r.tax, total: r.total, status: S[r.status] || r.status, display_no: r.voucher_no ? `${r.voucher_type || '记'}-${String(r.voucher_no).padStart(4, '0')}` : '' })) };
}

function warehouseStockProvider(db, companyId, f) {
  let sql = `SELECT b.*, w.name AS warehouse_name, i.code AS item_code, i.name AS item_name, i.unit FROM stock_balance b JOIN warehouse w ON w.id=b.warehouse_id JOIN purchase_item i ON i.id=b.item_id WHERE b.company_id=?`;
  const args = [companyId];
  if (f.warehouse_id) { sql += ' AND b.warehouse_id=?'; args.push(Number(f.warehouse_id)); }
  sql += ' ORDER BY w.code, i.code';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'warehouse_name', title: '仓库', type: 'text' }, { key: 'item_code', title: '物料编码', type: 'code' },
    { key: 'item_name', title: '物料名称', type: 'text' }, { key: 'unit', title: '单位', type: 'text' },
    { key: 'quantity', title: '结存数量', type: 'amount' }, { key: 'total_cost', title: '结存金额', type: 'amount' },
  ];
  return { title: '库存结存', columns, rows: rows.map((r) => ({ warehouse_name: r.warehouse_name, item_code: r.item_code, item_name: r.item_name, unit: r.unit, quantity: r.quantity, total_cost: r.total_cost })) };
}

function warehouseMovementProvider(db, companyId, f) {
  let sql = `SELECT m.*, w.name AS warehouse_name, i.code AS item_code, i.name AS item_name, i.unit FROM stock_movement m JOIN warehouse w ON w.id=m.warehouse_id JOIN purchase_item i ON i.id=m.item_id WHERE m.company_id=?`;
  const args = [companyId];
  if (f.warehouse_id) { sql += ' AND m.warehouse_id=?'; args.push(Number(f.warehouse_id)); }
  if (f.date_from) { sql += ' AND m.occur_date>=?'; args.push(f.date_from); }
  if (f.date_to) { sql += ' AND m.occur_date<=?'; args.push(f.date_to); }
  sql += ' ORDER BY m.id DESC';
  const rows = db.prepare(sql).all(...args);
  const columns = [
    { key: 'occur_date', title: '日期', type: 'date' }, { key: 'warehouse_name', title: '仓库', type: 'text' },
    { key: 'item_code', title: '物料编码', type: 'code' }, { key: 'item_name', title: '物料名称', type: 'text' },
    { key: 'movement_type', title: '方向', type: 'text' }, { key: 'quantity', title: '数量', type: 'amount' },
    { key: 'unit_cost', title: '单价', type: 'amount' }, { key: 'amount', title: '金额', type: 'amount' },
    { key: 'qty_after', title: '变动后结存', type: 'amount' }, { key: 'ref_no', title: '来源单号', type: 'code' },
  ];
  return { title: '库存流水', columns, rows: rows.map((r) => ({ occur_date: r.occur_date, warehouse_name: r.warehouse_name, item_code: r.item_code, item_name: r.item_name, movement_type: r.movement_type === 'in' ? '入库' : '出库', quantity: r.quantity, unit_cost: r.unit_cost, amount: r.amount, qty_after: r.qty_after, ref_no: r.ref_no })) };
}

const PROVIDERS = { balance_sheet: bsProvider, income: incomeProvider, cashflow: cfProvider, equity: equityProvider, trial_balance: tbProvider, journal: journalProvider, ledger_detail: ledgerProvider, voucher: voucherProvider, trial_balance_summary: tbsProvider, opening_balance: openingProvider, aging: agingProvider, statement: statementProvider, settlement_detail: settlementDetailProvider, bank_recon: bankReconProvider, budget_compare: budgetCompareProvider, close_check: closeCheckProvider, recurring_generations: recurringGenProvider, aux_balance: auxBalanceProvider, sale_invoices: saleInvoiceProvider, sale_receipts: saleReceiptProvider, sale_reconcile: saleReconcileProvider, sale_quotes: saleQuotesProvider, purchase_orders: purchaseOrderProvider, purchase_receipts: purchaseReceiptProvider, purchase_invoices: purchaseInvoiceProvider, warehouse_stock: warehouseStockProvider, warehouse_movements: warehouseMovementProvider };

// ---------- 模板配置应用 ----------
function applyTemplate(data, config) {
  const conf = config && typeof config === 'object' ? config : {};
  const colConf = Array.isArray(conf.columns) && conf.columns.length ? conf.columns : data.columns.map((c) => ({ key: c.key, title: c.title, visible: true, width: 0 }));
  // 白名单：只允许出现在 data.columns 中的 key
  const valid = new Set(data.columns.map((c) => c.key));
  const cols = colConf.filter((c) => valid.has(c.key) && c.visible !== false).map((c) => {
    const def = data.columns.find((x) => x.key === c.key);
    return { key: c.key, title: c.title || def.title, type: def.type, width: c.width || 0 };
  });
  if (!cols.length) cols.push(...data.columns.map((c) => ({ key: c.key, title: c.title, type: c.type, width: 0 })));
  let rows = data.rows;
  // 隐藏零余额行：所有金额列均为 0/空 的行被过滤（用于余额表/明细等）
  if (conf.hide_zero) {
    rows = rows.filter((r) => cols.some((c) => c.type === 'amount' && Math.abs(Number(r[c.key]) || 0) > 0.005));
  }
  return { title: data.title, columns: cols, rows };
}

function cellFor(v, type) {
  if (v === null || v === undefined) return '';
  if (type === 'amount') return round2(Number(v));
  if (type === 'date') return { v: String(v).slice(0, 10), t: 'd' };
  return String(v); // text / code
}

function toMatrix(data) {
  const header = data.columns.map((c) => c.title);
  const body = data.rows.map((r) => data.columns.map((c) => cellFor(r[c.key], c.type)));
  return [header, ...body];
}

// ---------- 系统模板种子 ----------
export function ensureSystemTemplates(db) {
  for (const reportType of Object.keys(PROVIDERS)) {
    const exists = db.prepare('SELECT 1 FROM export_template WHERE report_type=? AND company_id IS NULL AND owner_id IS NULL').get(reportType);
    if (exists) continue;
    db.prepare('INSERT INTO export_template(company_id, owner_id, report_type, name, is_default, config) VALUES(NULL,NULL,?,?,1,?)')
      .run(reportType, `${REPORT_LABELS[reportType]} - 系统默认`, '{}');
  }
}

// 为某账套/用户解析默认模板
function resolveTemplates(db, companyId, userId, reportType) {
  const all = db.prepare(
    `SELECT * FROM export_template WHERE report_type=? AND (company_id IS NULL OR company_id=?)
     ORDER BY CASE WHEN company_id IS NULL THEN 0 ELSE 1 END, id`
  ).all(reportType, companyId);
  const visible = all.map((t) => ({
    id: t.id, scope: t.company_id === null ? 'system' : (t.owner_id === null ? 'company' : 'personal'),
    name: t.name, is_default: !!t.is_default, config: safeConfig(t.config), updated_at: t.updated_at,
  }));
  // 默认回退：个人默认 → 账套默认 → 系统默认
  const personal = all.find((t) => t.owner_id === userId && t.is_default);
  const company = all.find((t) => t.company_id === companyId && t.owner_id === null && t.is_default);
  const system = all.find((t) => t.company_id === null && t.is_default);
  const def = personal || company || system || all[0];
  return { templates: visible, default_id: def ? def.id : null, report_type: reportType, label: REPORT_LABELS[reportType] };
}

function safeConfig(s) {
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

export function register(router) {
  // 系统模板种子（首次启动）
  router.get('/api/export/templates', (ctx) => {
    const company = ctx.loadCompany();
    const reportType = (ctx.query || {}).report_type;
    if (!reportType || !PROVIDERS[reportType]) throw new HttpError(400, '未知报表类型');
    return resolveTemplates(ctx.db, company.id, ctx.user.id, reportType);
  });

  router.post('/api/export/templates', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('report_view')) throw new HttpError(403, '无模板管理权限');
    const b = ctx.body || {};
    const reportType = b.report_type;
    if (!reportType || !PROVIDERS[reportType]) throw new HttpError(400, '未知报表类型');
    const name = String(b.name || '').trim();
    if (!name) throw new HttpError(400, '模板名称必填');
    const scope = b.scope === 'personal' ? 'personal' : 'company';
    const ownerId = scope === 'personal' ? ctx.user.id : null;
    const info = ctx.db.prepare(
      `INSERT INTO export_template(company_id, owner_id, report_type, name, config, created_by)
       VALUES(?,?,?,?,?,?)`
    ).run(company.id, ownerId, reportType, name, JSON.stringify(b.config || {}), ctx.user.id);
    ctx.audit('create_export_template', 'export_template', Number(info.lastInsertRowid), { name, report_type: reportType });
    return { id: Number(info.lastInsertRowid) };
  });

  router.put('/api/export/templates/:id', (ctx) => {
    const company = ctx.loadCompany();
    const t = ctx.db.prepare('SELECT * FROM export_template WHERE id=?').get(ctx.params.id);
    if (!t) throw new HttpError(404, '模板不存在');
    if (t.company_id !== company.id && t.company_id !== null) throw new HttpError(403, '无该模板权限');
    if (t.owner_id !== null && t.owner_id !== ctx.user.id) throw new HttpError(403, '无该模板权限');
    const b = ctx.body || {};
    const set = [];
    const args = [];
    if (b.name !== undefined) { set.push('name=?'); args.push(String(b.name).trim()); }
    if (b.config !== undefined) { set.push('config=?, updated_at=datetime(\'now\',\'localtime\')'); args.push(JSON.stringify(b.config)); }
    if (!set.length) throw new HttpError(400, '无变更');
    args.push(t.id);
    ctx.db.prepare(`UPDATE export_template SET ${set.join(',')} WHERE id=?`).run(...args);
    ctx.audit('update_export_template', 'export_template', t.id, {});
    return { updated: true };
  });

  router.post('/api/export/templates/:id/default', (ctx) => {
    const company = ctx.loadCompany();
    const t = ctx.db.prepare('SELECT * FROM export_template WHERE id=?').get(ctx.params.id);
    if (!t) throw new HttpError(404, '模板不存在');
    if (t.company_id !== company.id && t.company_id !== null) throw new HttpError(403, '无该模板权限');
    // 清除同报表、同 scope 的默认
    ctx.db.prepare('UPDATE export_template SET is_default=0 WHERE report_type=? AND (owner_id IS ?) AND company_id IS ?').run(t.report_type, t.owner_id, t.company_id);
    ctx.db.prepare('UPDATE export_template SET is_default=1 WHERE id=?').run(t.id);
    return { ok: true };
  });

  router.delete('/api/export/templates/:id', (ctx) => {
    const company = ctx.loadCompany();
    const t = ctx.db.prepare('SELECT * FROM export_template WHERE id=?').get(ctx.params.id);
    if (!t) throw new HttpError(404, '模板不存在');
    if (t.company_id === null) throw new HttpError(403, '系统模板不可删除');
    if (t.company_id !== company.id) throw new HttpError(403, '无该模板权限');
    if (t.owner_id !== null && t.owner_id !== ctx.user.id) throw new HttpError(403, '无该模板权限');
    ctx.db.prepare('DELETE FROM export_template WHERE id=?').run(t.id);
    ctx.audit('delete_export_template', 'export_template', t.id, {});
    return { deleted: true };
  });

  // 预览
  router.post('/api/export/preview', (ctx) => {
    const company = ctx.loadCompany();
    const b = ctx.body || {};
    const provider = PROVIDERS[b.report_type];
    if (!provider) throw new HttpError(400, '未知报表类型');
    const data = provider(ctx.db, company.id, b);
    const applied = applyTemplate(data, b.config || {});
    return { title: applied.title, columns: applied.columns, all_columns: data.columns, rows: applied.rows, count: applied.rows.length, label: REPORT_LABELS[b.report_type] };
  });

  // 导出文件（XLSX/CSV）
  router.get('/api/export/file', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const format = q.format === 'csv' ? 'csv' : 'xlsx';
    const reportType = q.report_type;
    const provider = PROVIDERS[reportType];
    if (!provider) throw new HttpError(400, '未知报表类型');
    const filters = { period: q.period, period_from: q.period_from, period_to: q.period_to, from_period: q.from_period, year: q.year, account_id: q.account_id, as_of: q.as_of, status: q.status, receipt_type: q.receipt_type, customer_id: q.customer_id, supplier_id: q.supplier_id, warehouse_id: q.warehouse_id, date_from: q.date_from, date_to: q.date_to, keyword: q.keyword, voucher_ids: q.voucher_ids ? String(q.voucher_ids).split(',').map(Number) : [] };
    // 解析模板（按 id 或默认）
    let config = {};
    if (q.template_id) {
      const t = ctx.db.prepare('SELECT * FROM export_template WHERE id=?').get(q.template_id);
      if (t && (t.company_id === null || t.company_id === company.id)) config = safeConfig(t.config);
    }
    const data = provider(ctx.db, company.id, filters);
    const applied = applyTemplate(data, config);
    const matrix = toMatrix(applied);
    const safeName = `${company.book_name || company.name}_${REPORT_LABELS[reportType]}_${filters.period || filters.year || ''}`.replace(/[\\/:*?"<>|]/g, '_');
    let buf, mime, ext;
    if (format === 'csv') {
      buf = Buffer.from(buildCsv(matrix), 'utf8');
      mime = 'text/csv; charset=utf-8';
      ext = 'csv';
    } else {
      buf = buildXlsx([{ name: applied.title.slice(0, 30) || 'Sheet1', rows: matrix }]);
      mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      ext = 'xlsx';
    }
    ctx.audit('export_file', 'report', 0, { report_type: reportType, format, period: filters.period, company: company.book_name });
    ctx.res.writeHead(200, {
      'Content-Type': mime,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName + '.' + ext)}`,
    });
    ctx.res.end(buf);
    return undefined;
  });
}

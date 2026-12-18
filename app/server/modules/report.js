// server/modules/report.js — 资产负债表、利润表、现金流量表、所有者权益变动表
import { HttpError, round2 } from '../util.js';
import { trialBalance, postedMovementRange, yearOpeningByAccount } from '../services/balance.js';

// 是否现金/银行存款类科目（用于现金流量表）
function isCashAccount(a) {
  return a.code === '1001' || a.code.startsWith('1002');
}

function isCashLike(code) {
  return code === '1001' || code === '1002' || code.startsWith('1002');
}

// 顶层科目代码（取前4位）
function topCode(code) {
  return String(code).slice(0, 4);
}

// 从试算平衡表取末级科目净额（借正贷负），按代码前缀求和
function sumLeafNet(tb, codes) {
  let total = 0;
  for (const r of tb) {
    if (r.is_leaf !== 1) continue;
    for (const c of codes) {
      if (r.code.startsWith(c)) { total += r.net; break; }
    }
  }
  return round2(total);
}

// ============ 资产负债表 ============
// 资产行：净额=借正贷负（备抵科目如坏账准备/累计折旧本身为贷方负数，直接相加即可）
const BS_ASSETS = [
  { key: 'cash', name: '货币资金', codes: ['1001', '1002'] },
  { key: 'ar', name: '应收账款', codes: ['1122', '1231'] },
  { key: 'prepay', name: '预付款项', codes: ['1123'] },
  { key: 'other_recv', name: '其他应收款', codes: ['1221'] },
  { key: 'other_ca', name: '其他流动资产', codes: ['1901', '1902'] },
  { key: 'fixed', name: '固定资产', codes: ['1601', '1602', '1603'] },
  { key: 'dta', name: '递延所得税资产', codes: ['1811'] },
];

// 负债/权益行：净额为贷方负数，取负后展示为正数
const BS_LIAB_EQUITY = [
  { key: 'short_loan', name: '短期借款', codes: ['2001'] },
  { key: 'ap', name: '应付账款', codes: ['2202'] },
  { key: 'payroll', name: '应付职工薪酬', codes: ['2211'] },
  { key: 'tax', name: '应交税费', codes: ['2221'] },
  { key: 'other_pay', name: '其他应付款', codes: ['2241'] },
  { key: 'paid_capital', name: '实收资本', codes: ['4001'] },
  { key: 'undistributed', name: '未分配利润', codes: ['4103', '4104'] },
];

export function buildBalanceSheet(db, companyId, period) {
  const tb = trialBalance(db, companyId, period);
  const yb = yearOpeningByAccount(db, companyId);
  const tbYear = tb.map((r) => {
    const y = yb.get(r.account_id) || { debit: 0, credit: 0 };
    return { ...r, net: round2(y.debit - y.credit) };
  });
  const assets = BS_ASSETS.map((L) => ({
    key: L.key, name: L.name,
    year_open: sumLeafNet(tbYear, L.codes),
    closing: sumLeafNet(tb, L.codes),
  }));
  const totalAssets = { name: '资产合计', year_open: round2(assets.reduce((s, a) => s + a.year_open, 0)), closing: round2(assets.reduce((s, a) => s + a.closing, 0)) };

  const liab = BS_LIAB_EQUITY.map((L) => ({
    key: L.key, name: L.name,
    kind: L.key === 'paid_capital' || L.key === 'undistributed' ? 'equity' : 'liability',
    year_open: round2(-sumLeafNet(tbYear, L.codes)),
    closing: round2(-sumLeafNet(tb, L.codes)),
  }));
  const totalLiab = { name: '负债合计', year_open: round2(liab.filter((l) => l.kind === 'liability').reduce((s, a) => s + a.year_open, 0)), closing: round2(liab.filter((l) => l.kind === 'liability').reduce((s, a) => s + a.closing, 0)) };
  const totalEquity = { name: '所有者权益合计', year_open: round2(liab.filter((l) => l.kind === 'equity').reduce((s, a) => s + a.year_open, 0)), closing: round2(liab.filter((l) => l.kind === 'equity').reduce((s, a) => s + a.closing, 0)) };
  const totalLE = { name: '负债和所有者权益合计', year_open: round2(totalLiab.year_open + totalEquity.year_open), closing: round2(totalLiab.closing + totalEquity.closing) };
  return {
    period,
    assets, total_assets: totalAssets,
    liabilities: liab.filter((l) => l.kind === 'liability'),
    equity: liab.filter((l) => l.kind === 'equity'),
    total_liabilities: totalLiab, total_equity: totalEquity, total_le: totalLE,
    balanced: Math.abs(totalAssets.closing - totalLE.closing) < 0.005,
  };
}

// ============ 利润表 ============
export function buildIncomeStatement(db, companyId, period, fromPeriod) {
  const from = fromPeriod || `${period.slice(0, 4)}-01`;
  const accounts = db.prepare('SELECT * FROM account WHERE company_id=? AND category=\'损益\'').all(companyId);
  // 重新计算损益发生额，排除结转凭证（含"本年利润"4103 的凭证）
  const rows = db.prepare(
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
  ).all(companyId, from, period);
  const mvEx = new Map();
  for (const r of rows) mvEx.set(r.account_id, { debit: r.debit, credit: r.credit });
  const netOf = (codePrefix) => {
    let d = 0, c = 0;
    for (const a of accounts) {
      if (!a.code.startsWith(codePrefix)) continue;
      const m = mvEx.get(a.id) || { debit: 0, credit: 0 };
      d += m.debit; c += m.credit;
    }
    return round2(d - c);
  };
  const revenue = -netOf('6001') - netOf('6051'); // 收入贷方为正
  const cost = netOf('6401') + netOf('6402');      // 成本借方为正
  const taxSurcharge = netOf('6403');
  const selling = netOf('6601');
  const admin = netOf('6602');
  const finance = netOf('6603');
  const creditImpairment = netOf('6702') + netOf('6701');
  const assetImpairment = netOf('6703');
  const otherIncome = -netOf('6301') - netOf('6111');
  const investmentIncome = -netOf('6111');
  const operatingProfit = round2(revenue - cost - taxSurcharge - selling - admin - finance - creditImpairment - assetImpairment + otherIncome);
  const nonOperatingIncome = -netOf('6301');
  const nonOperatingExpense = netOf('6711');
  const profitBeforeTax = round2(operatingProfit + nonOperatingIncome - nonOperatingExpense);
  const incomeTax = netOf('6801');
  const netProfit = round2(profitBeforeTax - incomeTax);
  return {
    period, from_period: fromPeriod,
    lines: [
      { key: 'revenue', name: '营业收入', amount: revenue },
      { key: 'cost', name: '营业成本', amount: cost },
      { key: 'tax_surcharge', name: '税金及附加', amount: taxSurcharge },
      { key: 'selling', name: '销售费用', amount: selling },
      { key: 'admin', name: '管理费用', amount: admin },
      { key: 'finance', name: '财务费用', amount: finance },
      { key: 'credit_impairment', name: '信用减值损失', amount: -creditImpairment },
      { key: 'asset_impairment', name: '资产减值损失', amount: -assetImpairment },
      { key: 'operating_profit', name: '营业利润', amount: operatingProfit },
      { key: 'non_op_income', name: '营业外收入', amount: nonOperatingIncome },
      { key: 'non_op_expense', name: '营业外支出', amount: nonOperatingExpense },
      { key: 'profit_before_tax', name: '利润总额', amount: profitBeforeTax },
      { key: 'income_tax', name: '所得税费用', amount: incomeTax },
      { key: 'net_profit', name: '净利润', amount: netProfit },
    ],
    revenue, cost, admin, finance, credit_impairment: creditImpairment,
    profit_before_tax: profitBeforeTax, income_tax: incomeTax, net_profit: netProfit,
  };
}

// ============ 现金流量表 ============
export function buildCashFlow(db, companyId, period) {
  const cashAccounts = db.prepare(
    `SELECT * FROM account WHERE company_id=? AND (code='1001' OR code LIKE '1002%') AND is_leaf=1`
  ).all(companyId);
  const cashIds = new Set(cashAccounts.map((a) => a.id));

  // 取本期已记账凭证及分录
  const vouchers = db.prepare(
    `SELECT v.* FROM voucher v WHERE v.company_id=? AND v.status='posted' AND v.period=? ORDER BY v.voucher_date, v.voucher_no`
  ).all(companyId, period);

  const cf = {
    sale: 0, purchase: 0, payroll: 0, tax: 0,
    other_in: 0, other_out: 0,
    invest_fixed: 0, invest_in: 0, invest_out: 0,
    financing_absorb: 0, financing_loan_in: 0, financing_repay: 0, financing_interest: 0,
    dividend: 0,
  };
  const details = [];

  for (const v of vouchers) {
    const lines = db.prepare('SELECT vl.*, a.code FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=?').all(v.id);
    const cashLines = lines.filter((l) => cashIds.has(l.account_id));
    if (!cashLines.length) continue;
    const nonCash = lines.filter((l) => !cashIds.has(l.account_id));
    // 内部转账（全部为现金类）→ 抵销
    if (nonCash.length === 0) { details.push({ voucher_no: v.voucher_no, type: 'internal', amount: 0, summary: v.summary }); continue; }

    // 分类
    const classify = classifyCashVoucher(lines, cashLines, nonCash);
    for (const c of classify) {
      const amt = c.amount; // 收正付负
      switch (c.type) {
        case 'sale': cf.sale += amt; break;
        case 'purchase': cf.purchase += amt; break;
        case 'payroll': cf.payroll += amt; break;
        case 'tax': cf.tax += amt; break;
        case 'other_in': cf.other_in += amt; break;
        case 'other_out': cf.other_out += amt; break;
        case 'invest_fixed': cf.invest_fixed += amt; break;
        case 'invest_in': cf.invest_in += amt; break;
        case 'invest_out': cf.invest_out += amt; break;
        case 'financing_absorb': cf.financing_absorb += amt; break;
        case 'financing_loan_in': cf.financing_loan_in += amt; break;
        case 'financing_repay': cf.financing_repay += amt; break;
        case 'financing_interest': cf.financing_interest += amt; break;
        case 'dividend': cf.dividend += amt; break;
      }
      details.push({ voucher_no: v.voucher_no, type: c.type, amount: round2(amt), summary: v.summary });
    }
  }

  const operating = round2(cf.sale + cf.purchase + cf.payroll + cf.tax + cf.other_in + cf.other_out);
  const investing = round2(cf.invest_fixed + cf.invest_in + cf.invest_out);
  const financing = round2(cf.financing_absorb + cf.financing_loan_in + cf.financing_repay + cf.financing_interest + cf.dividend);
  const netIncrease = round2(operating + investing + financing);

  const yb = yearOpeningByAccount(db, companyId);
  let openingCash = 0, closingCash = 0;
  for (const a of cashAccounts) {
    openingCash += (yb.get(a.id)?.debit || 0) - (yb.get(a.id)?.credit || 0);
    const mv = postedMovementRange(db, companyId, `${period.slice(0, 4)}-01`, period).get(a.id) || { debit: 0, credit: 0 };
    closingCash += (yb.get(a.id)?.debit || 0) - (yb.get(a.id)?.credit || 0) + mv.debit - mv.credit;
  }

  return {
    period,
    lines: [
      { key: 'sale', name: '销售商品、提供劳务收到的现金', amount: round2(cf.sale) },
      { key: 'purchase', name: '购买商品、接受劳务支付的现金', amount: round2(cf.purchase) },
      { key: 'payroll', name: '支付给职工以及为职工支付的现金', amount: round2(cf.payroll) },
      { key: 'tax', name: '支付的各项税费', amount: round2(cf.tax) },
      { key: 'other_in', name: '收到其他与经营活动有关的现金', amount: round2(cf.other_in) },
      { key: 'other_out', name: '支付其他与经营活动有关的现金', amount: round2(cf.other_out) },
      { key: 'operating', name: '经营活动产生的现金流量净额', amount: operating },
      { key: 'invest_fixed', name: '购建固定资产、无形资产和其他长期资产支付的现金', amount: round2(cf.invest_fixed) },
      { key: 'investing', name: '投资活动产生的现金流量净额', amount: investing },
      { key: 'financing_absorb', name: '吸收投资收到的现金', amount: round2(cf.financing_absorb) },
      { key: 'financing_loan_in', name: '取得借款收到的现金', amount: round2(cf.financing_loan_in) },
      { key: 'financing_repay', name: '偿还债务支付的现金', amount: round2(cf.financing_repay) },
      { key: 'financing_interest', name: '分配股利、利润或偿付利息支付的现金', amount: round2(cf.financing_interest) },
      { key: 'financing', name: '筹资活动产生的现金流量净额', amount: financing },
      { key: 'net', name: '现金及现金等价物净增加额', amount: netIncrease },
      { key: 'opening', name: '期初现金及现金等价物余额', amount: round2(openingCash) },
      { key: 'closing', name: '期末现金及现金等价物余额', amount: round2(closingCash) },
    ],
    operating, investing, financing, net_increase: netIncrease,
    opening_cash: round2(openingCash), closing_cash: round2(closingCash),
    details,
  };
}

// 分类某张凭证的现金流向（返回 [{type, amount}]，amount 收正付负）
function classifyCashVoucher(lines, cashLines, nonCash) {
  const codes = nonCash.map((l) => topCode(l.code));
  const has = (c) => codes.includes(c) || nonCash.some((l) => l.code.startsWith(c));
  // 现金线金额（收正付负）
  const cashAmount = round2(cashLines.reduce((s, l) => s + (l.direction === 'debit' ? l.amount : -l.amount), 0));
  const out = [];

  // 手工指定分类（如设备尾款应付→投资）
  const manual = cashLines.find((l) => l.cash_flow_type);
  if (manual) { out.push({ type: manual.cash_flow_type, amount: cashAmount }); return out; }

  // 固定资产（投资）
  if (nonCash.some((l) => topCode(l.code) === '1601')) {
    out.push({ type: 'invest_fixed', amount: cashAmount });
    return out;
  }
  // 短期借款 + 利息拆分
  if (has('2001') && (has('2231') || nonCash.some((l) => l.code === '660303'))) {
    const loan = nonCash.find((l) => topCode(l.code) === '2001');
    const interest = nonCash.find((l) => topCode(l.code) === '2231' || l.code === '660303');
    const loanAmt = Math.abs(loan ? round2(loan.direction === 'debit' ? loan.amount : -loan.amount) : 0);
    const intAmt = Math.abs(interest ? round2(interest.direction === 'debit' ? interest.amount : -interest.amount) : 0);
    const sign = cashAmount >= 0 ? 1 : -1;
    out.push({ type: 'financing_repay', amount: round2(sign * loanAmt) });
    out.push({ type: 'financing_interest', amount: round2(sign * intAmt) });
    return out;
  }
  if (has('2001')) {
    out.push({ type: cashAmount > 0 ? 'financing_loan_in' : 'financing_repay', amount: cashAmount });
    return out;
  }
  if (has('4001')) {
    out.push({ type: 'financing_absorb', amount: cashAmount });
    return out;
  }
  // 应收账款 + 其他应付款拆分（销售收款 + 多收）
  if (has('1122') && has('2241')) {
    const ar = nonCash.find((l) => topCode(l.code) === '1122');
    const otherPay = nonCash.find((l) => topCode(l.code) === '2241');
    const arAmt = ar ? round2(ar.direction === 'credit' ? ar.amount : -ar.amount) : 0;
    const opAmt = otherPay ? round2(otherPay.direction === 'credit' ? otherPay.amount : -otherPay.amount) : 0;
    out.push({ type: 'sale', amount: arAmt });
    out.push({ type: 'other_in', amount: opAmt });
    return out;
  }
  if (has('1122')) { out.push({ type: 'sale', amount: cashAmount }); return out; }
  if (has('2202')) { out.push({ type: 'purchase', amount: cashAmount }); return out; }
  if (has('2211')) { out.push({ type: 'payroll', amount: cashAmount }); return out; }
  if (has('2221')) { out.push({ type: 'tax', amount: cashAmount }); return out; }
  if (has('1221')) { out.push({ type: cashAmount > 0 ? 'other_in' : 'other_out', amount: cashAmount }); return out; }
  if (has('2241')) { out.push({ type: cashAmount > 0 ? 'other_in' : 'other_out', amount: cashAmount }); return out; }
  if (has('2231')) { out.push({ type: 'financing_interest', amount: cashAmount }); return out; }
  // 财务费用细分（按科目代码）
  if (has('6603')) {
    if (nonCash.some((l) => l.code === '660302')) { out.push({ type: 'other_in', amount: cashAmount }); return out; } // 利息收入
    if (nonCash.some((l) => l.code === '660303')) { out.push({ type: 'financing_interest', amount: cashAmount }); return out; } // 利息支出
    out.push({ type: 'other_out', amount: cashAmount }); return out; // 手续费
  }
  if (has('1901')) { out.push({ type: 'other_out', amount: cashAmount }); return out; } // 现金盘亏
  if (has('6401') || has('6602') || has('6601')) { out.push({ type: 'other_out', amount: cashAmount }); return out; }
  if (has('6001')) { out.push({ type: 'sale', amount: cashAmount }); return out; }
  // 默认
  out.push({ type: cashAmount > 0 ? 'other_in' : 'other_out', amount: cashAmount });
  return out;
}

// ============ 所有者权益变动表 ============
export function buildEquityChange(db, companyId, year) {
  const yb = yearOpeningByAccount(db, companyId);
  const tb = trialBalance(db, companyId, `${year}-12`);
  const accounts = db.prepare('SELECT id, code, is_leaf FROM account WHERE company_id=?').all(companyId);
  const netOf = (code, useOpening) => {
    let t = 0;
    for (const a of accounts) {
      if (a.is_leaf !== 1) continue;
      if (!a.code.startsWith(code)) continue;
      if (useOpening) {
        const y = yb.get(a.id) || { debit: 0, credit: 0 };
        t += y.debit - y.credit;
      } else {
        const r = tb.find((x) => x.account_id === a.id);
        t += r ? r.net : 0;
      }
    }
    return round2(t);
  };
  const openingCapital = round2(-netOf('4001', true));
  const openingUndistributed = round2(-netOf('4103', true) - netOf('4104', true));
  // 本年净利润 = 全年损益结转净额（本年利润贷方发生 - 借方发生）
  const pl = postedMovementRange(db, companyId, `${year}-01`, `${year}-12`);
  let netProfit = 0;
  for (const [aid, m] of pl) {
    const a = db.prepare('SELECT code FROM account WHERE id=?').get(aid);
    if (a && a.code.startsWith('4103')) netProfit += m.credit - m.debit;
  }
  const closingCapital = round2(-netOf('4001', false));
  const closingUndistributed = round2(-netOf('4103', false) - netOf('4104', false));
  const capitalIncrease = round2(closingCapital - openingCapital);
  return {
    year,
    opening: { capital: openingCapital, undistributed: openingUndistributed, total: round2(openingCapital + openingUndistributed) },
    changes: { capital_increase: capitalIncrease, net_profit: round2(netProfit) },
    closing: { capital: closingCapital, undistributed: closingUndistributed, total: round2(closingCapital + closingUndistributed) },
  };
}

export function register(router) {
  router.get('/api/report/balance-sheet', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.period) throw new HttpError(400, '请指定期间');
    const report = buildBalanceSheet(ctx.db, company.id, q.period);
    saveReportVersion(ctx, company.id, 'balance_sheet', q.period, report);
    return { company_name: company.name, book_name: company.book_name, ...report };
  });

  router.get('/api/report/income', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.period) throw new HttpError(400, '请指定期间');
    const report = buildIncomeStatement(ctx.db, company.id, q.period, q.from_period);
    saveReportVersion(ctx, company.id, 'income', q.period, report);
    return { company_name: company.name, book_name: company.book_name, ...report };
  });

  router.get('/api/report/cashflow', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (!q.period) throw new HttpError(400, '请指定期间');
    const report = buildCashFlow(ctx.db, company.id, q.period);
    saveReportVersion(ctx, company.id, 'cashflow', q.period, report);
    return { company_name: company.name, book_name: company.book_name, ...report };
  });

  router.get('/api/report/equity', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const year = q.year || (q.period ? q.period.slice(0, 4) : new Date().getFullYear());
    const report = buildEquityChange(ctx.db, company.id, String(year));
    return { company_name: company.name, book_name: company.book_name, ...report };
  });

  // 报表版本
  router.get('/api/report/versions', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const rows = ctx.db.prepare(
      `SELECT id, report_type, period, version_no, generated_by, generated_at FROM report_version WHERE company_id=? ${q.report_type ? 'AND report_type=?' : ''} ORDER BY id DESC LIMIT 50`
    ).all(...(q.report_type ? [company.id, q.report_type] : [company.id]));
    return { versions: rows };
  });
}

function saveReportVersion(ctx, companyId, reportType, period, content) {
  const prev = ctx.db.prepare('SELECT MAX(version_no) m FROM report_version WHERE company_id=? AND report_type=? AND period=?').get(companyId, reportType, period);
  ctx.db.prepare(
    `INSERT INTO report_version(company_id, report_type, period, version_no, content, generated_by)
     VALUES(?,?,?,?,?,?)`
  ).run(companyId, reportType, period, (prev.m || 0) + 1, JSON.stringify(content), ctx.user?.id || null);
}

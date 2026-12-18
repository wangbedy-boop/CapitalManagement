// server/test/verify.js — 对照《配套测试账套》标准答案逐项验证（npm test）
import { getDb } from '../db.js';
import { seedTestAccount } from '../seed/testAccount.js';
import { trialBalance, trialBalanceSummary, postedMovementRange } from '../services/balance.js';
import { buildBalanceSheet, buildIncomeStatement, buildCashFlow, buildEquityChange } from '../modules/report.js';
import { extractDocs, withRemaining, settlements } from '../services/receivable.js';
import { round2 } from '../util.js';

const db = getDb();
// 使用独立公司验证，避免污染已有数据
let companyId;
const existing = db.prepare("SELECT id FROM company WHERE book_name=?").get('明理技术服务测试账套A');
if (existing) companyId = existing.id;
else companyId = seedTestAccount(db).companyId;

const PERIOD = '2026-01';
let pass = 0, fail = 0;
const results = [];
function check(name, actual, expected, tol = 0.005) {
  const ok = Math.abs(actual - expected) < tol;
  if (ok) pass++; else fail++;
  results.push({ name, actual: round2(actual), expected: round2(expected), ok });
}

// 1. 凭证数量
const voucherCount = db.prepare("SELECT COUNT(*) c FROM voucher WHERE company_id=? AND status='posted'").get(companyId).c;
check('凭证数量=40', voucherCount, 40);

// 2. 试算平衡
const summary = trialBalanceSummary(db, companyId, PERIOD);
check('本期借贷发生额平衡', summary.debit, summary.credit, 0.01);
check('期末借贷余额平衡', summary.closing_debit, summary.closing_credit, 0.01);
check('期末借方余额合计=591,330', summary.closing_debit, 591330, 0.01);
check('期末贷方余额合计=591,330', summary.closing_credit, 591330, 0.01);

// 3. 科目余额表（第5.1节关键科目）
const tb = trialBalance(db, companyId, PERIOD);
const netOf = (code) => {
  const r = tb.filter((x) => x.code === code || x.code.startsWith(code));
  return round2(r.reduce((s, x) => s + (x.is_leaf === 1 ? x.net : 0), 0));
};
const expectNet = {
  '1001': 7600, '100201': 204500, '100202': 167000, '1122': 44940, '1123': 0,
  '1221': 10000, '1601': 150000, '1602': -32500, '2001': -110000, '2202': -27000,
  '2211': -12000, '222101': -840, '4001': -350000, '410401': -20000, '190201': 1100,
  '1231': -1000, '1811': 250, '222105': -7450, '4103': -21600, '224101': -3000,
};
for (const [code, exp] of Object.entries(expectNet)) {
  check(`科目净额 ${code}`, netOf(code), exp, 0.01);
}

// 4. 利润表（5.2）
const income = buildIncomeStatement(db, companyId, PERIOD, '2026-01');
check('营业收入', income.revenue, 99000, 0.01);
check('营业成本', income.cost, 40000, 0.01);
check('管理费用', income.admin, 29000, 0.01);
check('财务费用', income.finance, 200, 0.01);
check('信用减值损失', income.credit_impairment, 1000, 0.01);
check('利润总额', income.profit_before_tax, 28800, 0.01);
check('所得税费用', income.income_tax, 7200, 0.01);
check('净利润', income.net_profit, 21600, 0.01);

// 5. 资产负债表（5.3）
const bs = buildBalanceSheet(db, companyId, PERIOD);
const bsLine = (key) => bs.assets.find((a) => a.key === key) || bs.liabilities.find((l) => l.key === key) || bs.equity.find((l) => l.key === key);
check('货币资金', bsLine('cash').closing, 379100, 0.01);
check('应收账款净额', bsLine('ar').closing, 43940, 0.01);
check('预付款项', bsLine('prepay').closing, 0, 0.01);
check('其他应收款', bsLine('other_recv').closing, 10000, 0.01);
check('其他流动资产', bsLine('other_ca').closing, 1100, 0.01);
check('固定资产净额', bsLine('fixed').closing, 117500, 0.01);
check('递延所得税资产', bsLine('dta').closing, 250, 0.01);
check('资产合计', bs.total_assets.closing, 551890, 0.01);
check('短期借款', bsLine('short_loan').closing, 110000, 0.01);
check('应付账款', bsLine('ap').closing, 27000, 0.01);
check('应付职工薪酬', bsLine('payroll').closing, 12000, 0.01);
check('应交税费', bsLine('tax').closing, 8290, 0.01);
check('其他应付款', bsLine('other_pay').closing, 3000, 0.01);
check('负债合计', bs.total_liabilities.closing, 160290, 0.01);
check('实收资本', bsLine('paid_capital').closing, 350000, 0.01);
check('未分配利润', bsLine('undistributed').closing, 41600, 0.01);
check('所有者权益合计', bs.total_equity.closing, 391600, 0.01);
check('负债和所有者权益合计', bs.total_le.closing, 551890, 0.01);

// 6. 现金流量表（5.4）
const cf = buildCashFlow(db, companyId, PERIOD);
const cfLine = (key) => cf.lines.find((l) => l.key === key);
check('销售商品提供劳务收到的现金', cfLine('sale').amount, 140000, 0.01);
check('购买商品接受劳务支付的现金', cfLine('purchase').amount, -51200, 0.01);
check('支付给职工的现金', cfLine('payroll').amount, -38000, 0.01);
check('支付的各项税费', cfLine('tax').amount, -5000, 0.01);
check('收到其他经营现金', cfLine('other_in').amount, 6200, 0.01);
check('支付其他经营现金', cfLine('other_out').amount, -20700, 0.01);
check('经营净额', cf.operating, 31300, 0.01);
check('购建固定资产支付现金', cfLine('invest_fixed').amount, -16900, 0.01);
check('投资净额', cf.investing, -16900, 0.01);
check('吸收投资收到现金', cfLine('financing_absorb').amount, 50000, 0.01);
check('取得借款收到现金', cfLine('financing_loan_in').amount, 20000, 0.01);
check('偿还债务支付现金', cfLine('financing_repay').amount, -10000, 0.01);
check('偿付利息支付现金', cfLine('financing_interest').amount, -300, 0.01);
check('筹资净额', cf.financing, 59700, 0.01);
check('现金净增加额', cf.net_increase, 74100, 0.01);
check('期末现金及现金等价物', cf.closing_cash, 379100, 0.01);

// 7. 所有者权益变动（5.5）
const eq = buildEquityChange(db, companyId, '2026');
check('期初权益', eq.opening.total, 320000, 0.01);
check('期末权益', eq.closing.total, 391600, 0.01);

// 8. 往来余额（4.1）
const arAcct = db.prepare("SELECT * FROM account WHERE company_id=? AND code='1122'").get(companyId);
const apAcct = db.prepare("SELECT * FROM account WHERE company_id=? AND code='2202'").get(companyId);
{
  const { items, offsets } = extractDocs(db, companyId, arAcct, {});
  const sets = settlements(db, companyId, arAcct.id);
  const r = withRemaining(items, offsets, sets);
  const c003 = r.items.find((x) => x.item_no === 'C-003');
  check('甲 C-003 应收剩余', c003?.remaining || 0, 44940, 0.01);
}
{
  const { items, offsets } = extractDocs(db, companyId, apAcct, {});
  const sets = settlements(db, companyId, apAcct.id);
  const r = withRemaining(items, offsets, sets);
  const apTotal = r.items.reduce((s, x) => s + x.remaining, 0);
  check('应付总额', apTotal, 27000, 0.01);
}

// 汇总
console.log('\n==========================================');
console.log('  测试账套验证结果');
console.log('==========================================');
for (const r of results) {
  if (!r.ok) console.log(`  ✗ ${r.name}: 实际 ${r.actual.toFixed(2)} ≠ 期望 ${r.expected.toFixed(2)}`);
}
console.log('------------------------------------------');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('==========================================\n');
db.close();
if (fail > 0) process.exit(1);

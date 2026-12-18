// server/test/verify-sale.js — 销售模块端到端自包含测试（独立临时库，不污染正式 data/finance.sqlite）
// 用法：node server/test/verify-sale.js（无需启动服务，直接驱动后端路由处理器）
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { initDb } from '../db.js';
import { ensureDefaultUsers, getCaps } from '../auth.js';
import { HttpError, round2 } from '../util.js';
import * as sale from '../modules/sale.js';
import * as voucher from '../modules/voucher.js';
import * as settlement from '../modules/settlement.js';

// ===== 独立临时库 =====
const tmpPath = join(tmpdir(), `verify-sale-${process.pid}-${Date.now()}.sqlite`);
const db = new DatabaseSync(tmpPath);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
initDb(db);

function cleanup() {
  try { db.close(); } catch {}
  for (const p of [tmpPath, tmpPath + '-wal', tmpPath + '-shm']) { try { rmSync(p, { force: true }); } catch {} }
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ->  ' + extra : '')); }
}
function expectBlocked(name, status, fn, msgRe) {
  try { fn(); check(name, false, '未拦截'); }
  catch (e) { check(name, e instanceof HttpError && e.status === status && (!msgRe || msgRe.test(e.message)), `status=${e.status} msg=${e.message}`); }
}

// ===== 最小基础数据 =====
function seed() {
  const c = db.prepare(`INSERT INTO company(name, book_name, status, voucher_prefix, voucher_scheme, enabled_date, currency) VALUES(?,?,?,?,?,?,?)`)
    .run('明理测试公司', '销售测试账套A', 'enabled', '记', 'general', '2026-01-01', 'CNY');
  const companyId = Number(c.lastInsertRowid);
  ensureDefaultUsers(db);
  const insAcc = db.prepare(`INSERT INTO account(company_id, code, name, level, category, direction, is_leaf, is_active, aux_config) VALUES(?,?,?,1,?,?,1,1,?)`);
  const acc = {};
  const A = (code, name, cat, dir, aux) => { acc[code] = Number(insAcc.run(companyId, code, name, cat, dir, JSON.stringify(aux)).lastInsertRowid); };
  A('1001', '库存现金', '资产', 'debit', []);
  A('100201', '银行存款-基本户', '资产', 'debit', []);
  A('1122', '应收账款', '资产', 'debit', [{ type: 'party', role: 'customer', required: true }]);
  A('2203', '预收账款', '负债', 'credit', []);
  A('222103', '应交税费-增值税销项税额', '负债', 'credit', []);
  A('222106', '应交税费-待转销项税额', '负债', 'credit', []);
  A('224101', '其他应付款-客户待退款', '负债', 'credit', []);
  A('6001', '主营业务收入', '损益', 'credit', [{ type: 'project', required: true }]);
  const taxId = Number(db.prepare('INSERT INTO tax_rate(company_id, name, rate) VALUES(?,?,?)').run(companyId, '6%现代服务', 0.06).lastInsertRowid);
  const bankId = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, currency, opening_book_balance, opening_statement_balance) VALUES(?,?,?,?,?,0,0)`).run(companyId, acc['100201'], '基本户', '6222020100000001', 'CNY').lastInsertRowid);
  const partyId = Number(db.prepare('INSERT INTO party(company_id, code, name, is_customer, is_supplier) VALUES(?,?,?,1,0)').run(companyId, '0001', '示例甲建设公司').lastInsertRowid);
  const projectId = Number(db.prepare('INSERT INTO project(company_id, code, name) VALUES(?,?,?)').run(companyId, '01', '园区咨询项目').lastInsertRowid);
  db.prepare(`INSERT INTO sale_account_mapping(company_id, ar_account_id, advance_account_id, income_account_id, vat_output_account_id, pending_vat_account_id, customer_refund_account_id) VALUES(?,?,?,?,?,?,?)`)
    .run(companyId, acc['1122'], acc['2203'], acc['6001'], acc['222103'], acc['222106'], acc['224101']);
  db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, '2026-01', 'closed');
  db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, '2026-02', 'open');
  return { companyId, acc, taxId, bankId, partyId, projectId };
}

const { companyId, acc, taxId, bankId, partyId, projectId } = seed();
const admin = db.prepare("SELECT * FROM user WHERE username='admin'").get();
const wangning = db.prepare("SELECT * FROM user WHERE username='wangning'").get();
const chenli = db.prepare("SELECT * FROM user WHERE username='chenli'").get();
const lintao = db.prepare("SELECT * FROM user WHERE username='lintao'").get();
const sunyue = db.prepare("SELECT * FROM user WHERE username='sunyue'").get();

// ===== 路由器与 ctx =====
class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); }
  get(p, h) { this.add('GET', p, h); } post(p, h) { this.add('POST', p, h); } put(p, h) { this.add('PUT', p, h); } delete(p, h) { this.add('DELETE', p, h); }
  match(method, path) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const pp = r.pattern.split('/').filter(Boolean), sp = path.split('/').filter(Boolean);
      if (pp.length !== sp.length) continue;
      const params = {}; let ok = true;
      for (let i = 0; i < pp.length; i++) { if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(sp[i]); else if (pp[i] !== sp[i]) { ok = false; break; } }
      if (ok) return { ...r, params };
    }
    return null;
  }
}
const router = new Router();
sale.register(router);
voucher.register(router);
settlement.register(router);

function makeCtx(user, cid, body, params, query) {
  return {
    db, user, body: body || {}, params: params || {}, query: query || {}, companyId: cid,
    loadCompany() { return db.prepare('SELECT * FROM company WHERE id=?').get(cid); },
    caps() { return getCaps(db, user, cid); },
    audit(action, entity, entityId, detail) {
      db.prepare('INSERT INTO audit_log(company_id, user_id, username, action, entity, entity_id, detail) VALUES(?,?,?,?,?,?,?)')
        .run(cid, user?.id, user?.name, action, entity, entityId, detail ? JSON.stringify(detail) : null);
    },
  };
}
function call(method, path, user, body, query) {
  const cid = user._cid != null ? user._cid : companyId;
  const m = router.match(method, path);
  if (!m) throw new Error(`no route ${method} ${path}`);
  return m.handler(makeCtx(user, cid, body, m.params, query));
}

let exitCode = 0;
try {
  const voucherCount = () => db.prepare('SELECT COUNT(*) c FROM voucher WHERE company_id=?').get(companyId).c;
  const lineId = (vid, accountId, direction) => db.prepare('SELECT id FROM voucher_line WHERE voucher_id=? AND account_id=? AND direction=? LIMIT 1').get(vid, accountId, direction)?.id;

  console.log('\n== 场景(1) 正循环：报价 → 订单 → 验收 → 结算 → 推送 → 记账 ==');
  const before0 = voucherCount();
  const quote = call('POST', '/api/sale/quotes', sunyue, { customer_id: partyId, project_id: projectId, quote_date: '2026-02-01', valid_until: '2027-12-31', tax_included: 0, submit: true, items: [{ quantity: 1, unit_price: 1000, tax_rate_id: taxId }] });
  call('POST', `/api/sale/quotes/${quote.id}/approve`, admin, {});
  const order = call('POST', `/api/sale/quotes/${quote.id}/convert`, sunyue, { to: 'order' });
  call('POST', `/api/sale/orders/${order.id}/submit`, sunyue, {});
  call('POST', `/api/sale/orders/${order.id}/approve`, admin, {});
  // 订单自审拦截：销售主管不能审批自己提交的订单
  const orderSelf = call('POST', '/api/sale/orders', lintao, { customer_id: partyId, project_id: projectId, order_date: '2026-02-02', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  call('POST', `/api/sale/orders/${orderSelf.id}/submit`, lintao, {});
  expectBlocked('订单自审拦截', 400, () => call('POST', `/api/sale/orders/${orderSelf.id}/approve`, lintao, {}), /自己/);
  // 撤回后换人提交：原创建人/原提交人可审批（按 submitted_by 校验，而非 created_by）
  const orderResub = call('POST', '/api/sale/orders', lintao, { customer_id: partyId, project_id: projectId, order_date: '2026-02-03', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  call('POST', `/api/sale/orders/${orderResub.id}/submit`, lintao, {});
  call('POST', `/api/sale/orders/${orderResub.id}/withdraw`, lintao, {});
  call('POST', `/api/sale/orders/${orderResub.id}/submit`, sunyue, {});
  call('POST', `/api/sale/orders/${orderResub.id}/approve`, lintao, {});
  check('撤回换人提交后原创建人可审批', db.prepare('SELECT status FROM sale_order WHERE id=?').get(orderResub.id).status === 'confirmed');
  const delivery = call('POST', '/api/sale/deliveries', admin, { order_id: order.id, delivery_date: '2026-02-10', delivery_type: 'service_accept', quantity: 1, accepted: 1 });
  const inv = call('POST', `/api/sale/deliveries/${delivery.id}/to-invoice`, admin, {});
  const invDup = call('POST', `/api/sale/deliveries/${delivery.id}/to-invoice`, admin, {});
  check('交付单重复下推幂等（不重复生成结算单）', invDup.duplicate === true && invDup.id === inv.id);
  check('报价/订单/验收三步不产生凭证', voucherCount() === before0);
  const invRow = db.prepare('SELECT * FROM sale_invoice WHERE id=?').get(inv.id);
  check('结算单金额 1000/60/1060', invRow.untaxed_amount === 1000 && invRow.tax_amount === 60 && invRow.total_amount === 1060, JSON.stringify({ u: invRow.untaxed_amount, t: invRow.tax_amount, s: invRow.total_amount }));

  const push = call('POST', `/api/sale/invoices/${inv.id}/push`, wangning, {});
  const v0 = db.prepare('SELECT * FROM voucher WHERE id=?').get(push.voucher_id);
  check('推送生成草稿凭证（带 temp_no）', v0.status === 'draft' && !!v0.temp_no && v0.temp_no.startsWith('临时-'));
  const l0 = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? ORDER BY line_no').all(v0.id);
  check('凭证 3 行（借应收/贷收入/贷销项税）', l0.length === 3);
  check('税率快照完整落库（应收金额 + 收入/税额税率）', l0[0].tax_base_amount === 1000 && l0[0].tax_amount === 60 && l0[1].tax_rate_id === taxId && l0[1].tax_rate === 0.06 && l0[2].tax_rate_id === taxId);

  call('POST', `/api/voucher/${v0.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${v0.id}/review`, admin, {});
  call('POST', `/api/voucher/${v0.id}/post`, wangning, {});
  const bs0 = db.prepare('SELECT * FROM business_source WHERE id=?').get(push.business_source_id);
  check('记账后 business_source.status=posted', bs0.status === 'posted');
  const trace = call('GET', '/api/sale/trace', admin, undefined, { invoice_no: invRow.invoice_no });
  check('trace 全链路可查（报价/订单/交付/凭证）', !!trace.quote && !!trace.order && trace.deliveries.length === 1 && trace.voucher?.id === v0.id);
  check('双向可追溯：business_source↔凭证↔结算单', trace.business_source?.voucher_id === v0.id && db.prepare('SELECT business_source_id FROM sale_invoice WHERE id=?').get(inv.id).business_source_id === bs0.id);

  console.log('\n== 场景(2) 幂等与风控拦截 ==');
  const inv2 = call('POST', '/api/sale/invoices', wangning, { customer_id: partyId, project_id: projectId, invoice_date: '2026-02-11', voucher_date: '2026-02-11', tax_included: 0, items: [{ quantity: 1, unit_price: 1000, tax_rate_id: taxId }] });
  const c0 = voucherCount();
  const p1 = call('POST', `/api/sale/invoices/${inv2.id}/push`, wangning, {});
  const p2 = call('POST', `/api/sale/invoices/${inv2.id}/push`, wangning, {});
  const p3 = call('POST', `/api/sale/invoices/${inv2.id}/push`, wangning, {});
  check('连续推送 3 次仅产生 1 张凭证', voucherCount() === c0 + 1 && p2.duplicate === true && p3.duplicate === true && p1.voucher_id === p2.voucher_id);

  const invNoProj = call('POST', '/api/sale/invoices', wangning, { customer_id: partyId, invoice_date: '2026-02-12', voucher_date: '2026-02-12', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  expectBlocked('缺必填项目辅助被拦截', 400, () => call('POST', `/api/sale/invoices/${invNoProj.id}/push`, wangning, {}), /项目/);

  const invClosed = call('POST', '/api/sale/invoices', wangning, { customer_id: partyId, project_id: projectId, invoice_date: '2026-01-10', voucher_date: '2026-01-10', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  expectBlocked('已结账期间被拦截', 400, () => call('POST', `/api/sale/invoices/${invClosed.id}/push`, wangning, {}), /结账/);

  const invPerm = call('POST', '/api/sale/invoices', admin, { customer_id: partyId, project_id: projectId, invoice_date: '2026-02-13', voucher_date: '2026-02-13', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  expectBlocked('无权限账号(chenli)被拦截', 403, () => call('POST', `/api/sale/invoices/${invPerm.id}/push`, chenli, {}));

  // 财务退回后重提
  call('POST', `/api/voucher/${p1.voucher_id}/submit`, wangning, {});
  call('POST', `/api/voucher/${p1.voucher_id}/reject`, admin, { reason: '项目信息有误' });
  const bsRet = db.prepare('SELECT status FROM business_source WHERE voucher_id=?').get(p1.voucher_id);
  check('退回后 business_source=returned', bsRet.status === 'returned');
  call('PUT', `/api/sale/invoices/${inv2.id}`, wangning, { items: [{ quantity: 2, unit_price: 500, tax_rate_id: taxId }], tax_included: 0 });
  const repush = call('POST', `/api/sale/invoices/${inv2.id}/push`, wangning, {});
  check('退回重提复用原凭证并恢复 pending', repush.voucher_id === p1.voucher_id && db.prepare('SELECT status FROM business_source WHERE voucher_id=?').get(p1.voucher_id).status === 'pending');
  call('POST', `/api/voucher/${p1.voucher_id}/submit`, wangning, {});
  call('POST', `/api/voucher/${p1.voucher_id}/review`, admin, {});
  call('POST', `/api/voucher/${p1.voucher_id}/post`, wangning, {});
  check('重提后成功记账', db.prepare('SELECT status FROM voucher WHERE id=?').get(p1.voucher_id).status === 'posted');

  console.log('\n== 场景(3) 红字折让 ==');
  expectBlocked('已记账结算单禁止修改', 400, () => call('PUT', `/api/sale/invoices/${inv.id}`, admin, { total_amount: 999 }), /记账/);
  expectBlocked('已记账结算单禁止删除', 400, () => call('DELETE', `/api/sale/invoices/${inv.id}`, admin, {}), /记账/);
  const cn = call('POST', '/api/sale/credit-notes', lintao, { orig_invoice_id: inv.id, customer_id: partyId, credit_type: 'allowance', handle_mode: 'offset_ar', credit_date: '2026-02-20', voucher_date: '2026-02-20', items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  expectBlocked('红字自审被拦截', 400, () => call('POST', `/api/sale/credit-notes/${cn.id}/approve`, lintao, {}), /自审|自己/);
  call('POST', `/api/sale/credit-notes/${cn.id}/approve`, admin, {});
  const cnpush = call('POST', `/api/sale/credit-notes/${cn.id}/push`, wangning, {});
  const cv = db.prepare('SELECT * FROM voucher WHERE id=?').get(cnpush.voucher_id);
  check('红字凭证 is_red=1 且绑定 correction_of/reverse_of', cv.is_red === 1 && cv.correction_of === v0.id && cv.reverse_of === v0.id);
  call('POST', `/api/voucher/${cv.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${cv.id}/review`, admin, {});
  call('POST', `/api/voucher/${cv.id}/post`, wangning, {});
  check('原 business_source 变为 corrected', db.prepare('SELECT status FROM business_source WHERE id=?').get(bs0.id).status === 'corrected');
  const netOf = (accountId, direction, vids) => {
    const ph = vids.map(() => '?').join(',');
    return round2(db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM voucher_line WHERE account_id=? AND direction=? AND voucher_id IN (${ph})`).get(accountId, direction, ...vids).s);
  };
  check('净应收 954', netOf(acc['1122'], 'debit', [v0.id, cv.id]) === 954, String(netOf(acc['1122'], 'debit', [v0.id, cv.id])));
  check('净收入 900', netOf(acc['6001'], 'credit', [v0.id, cv.id]) === 900, String(netOf(acc['6001'], 'credit', [v0.id, cv.id])));
  check('净销项 54', netOf(acc['222103'], 'credit', [v0.id, cv.id]) === 54, String(netOf(acc['222103'], 'credit', [v0.id, cv.id])));

  console.log('\n== 场景(4) 收款 / 多付款 / 预收 / 退款 / 关联凭证 ==');
  const rc = call('POST', '/api/sale/receipts', admin, { customer_id: partyId, bank_account_id: bankId, receipt_type: 'receipt', receipt_date: '2026-02-21', amount: 954, allocations: [{ invoice_id: inv.id, amount: 954 }] });
  const rcPush = call('POST', `/api/sale/receipts/${rc.id}/push`, wangning, {});
  const rcV = db.prepare('SELECT * FROM voucher WHERE id=?').get(rcPush.voucher_id);
  const rcBankLine = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? AND bank_account_id IS NOT NULL').get(rcV.id);
  check('收款凭证携带 bank_account_id', !!rcBankLine && rcBankLine.bank_account_id === bankId && rcBankLine.direction === 'debit');
  call('POST', `/api/voucher/${rcV.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${rcV.id}/review`, admin, {});
  call('POST', `/api/voucher/${rcV.id}/post`, wangning, {});
  // 核销：src=发票应收行，pay=收款应收行
  const srcId = lineId(v0.id, acc['1122'], 'debit');
  const payId = lineId(rcV.id, acc['1122'], 'credit');
  const settleRes = call('POST', '/api/settlement', wangning, { account_id: acc['1122'], src_type: 'line', src_id: srcId, pay_type: 'line', pay_id: payId, amount: 954, settle_date: '2026-02-21' });
  check('往来核销成功（src_type=line）', !!settleRes.id && db.prepare('SELECT * FROM settlement WHERE id=?').get(settleRes.id)?.src_type === 'line');

  // 多付款 → 拆待退款，再退款
  const rcOver = call('POST', '/api/sale/receipts', admin, { customer_id: partyId, bank_account_id: bankId, receipt_type: 'receipt', receipt_date: '2026-02-22', amount: 1000, allocations: [{ invoice_id: inv.id, amount: 0 }] });
  const overPush = call('POST', `/api/sale/receipts/${rcOver.id}/push`, wangning, {});
  const overLines = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? ORDER BY line_no').all(overPush.voucher_id);
  check('多付款拆分客户待退款', overLines.some((l) => l.account_id === acc['224101'] && l.direction === 'credit' && l.amount === 1000));
  const rf = call('POST', '/api/sale/receipts', admin, { customer_id: partyId, bank_account_id: bankId, receipt_type: 'refund', receipt_date: '2026-02-23', amount: 1000 });
  const rfPush = call('POST', `/api/sale/receipts/${rf.id}/push`, wangning, {});
  const rfLines = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? ORDER BY line_no').all(rfPush.voucher_id);
  check('退款（借待退款/贷银行）', rfLines.length === 2 && rfLines[0].direction === 'debit' && rfLines[0].account_id === acc['224101'] && rfLines[1].direction === 'credit' && rfLines[1].bank_account_id === bankId);

  // 预收拆待转销项税额
  const adv = call('POST', '/api/sale/receipts', admin, { customer_id: partyId, bank_account_id: bankId, receipt_type: 'advance', receipt_date: '2026-02-24', amount: 106 });
  const advPush = call('POST', `/api/sale/receipts/${adv.id}/push`, wangning, { vat_amount: 6 });
  const advLines = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? ORDER BY line_no').all(advPush.voucher_id);
  check('预收拆待转销项税额', advLines.some((l) => l.account_id === acc['222106'] && l.amount === 6) && advLines.some((l) => l.account_id === acc['2203'] && l.amount === 100));

  // 已关联财务收款凭证不重复推送
  const rc2 = call('POST', '/api/sale/receipts', admin, { customer_id: partyId, bank_account_id: bankId, receipt_type: 'receipt', receipt_date: '2026-02-25', amount: 100, allocations: [{ invoice_id: inv.id, amount: 100 }] });
  const linkV = db.prepare(`INSERT INTO voucher(company_id, period, voucher_no, voucher_type, voucher_date, summary, status, is_red, posted_by) VALUES(?,?,?,?,?,?,'posted',0,?)`).run(companyId, '2026-02', 99, '记', '2026-02-25', '财务先录收款', admin.id);
  const linkVid = Number(linkV.lastInsertRowid);
  db.prepare('INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount, bank_account_id) VALUES(?,1,?,?,?,?)').run(linkVid, 'debit', acc['100201'], 100, bankId);
  db.prepare('INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount) VALUES(?,2,?,?,?)').run(linkVid, 'credit', acc['1122'], 100);
  call('POST', `/api/sale/receipts/${rc2.id}/link-voucher`, admin, { voucher_id: linkVid });
  check('关联已记账收款凭证成功', db.prepare('SELECT voucher_id FROM sale_receipt WHERE id=?').get(rc2.id).voucher_id === linkVid);
  expectBlocked('已关联凭证不重复推送', 400, () => call('POST', `/api/sale/receipts/${rc2.id}/push`, wangning, {}), /记账|关联/);

  console.log('\n== 场景(5) 期初补录防重 ==');
  db.prepare("INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, item_no, occur_date, due_date) VALUES(?,?,'detail',?,0,?,?,?,?)").run(companyId, acc['1122'], 50000, partyId, 'C-OPEN', '2025-11-30', '2026-01-15');
  const ob = db.prepare('SELECT id FROM opening_balance WHERE item_no=?').get('C-OPEN');
  const cBefore = voucherCount();
  const openInv = call('POST', '/api/sale/invoices/opening', admin, { customer_id: partyId, opening_balance_id: ob.id, invoice_date: '2026-02-01', due_date: '2026-01-15', total_amount: 50000 });
  check('期初补录 is_opening=1', db.prepare('SELECT is_opening FROM sale_invoice WHERE id=?').get(openInv.id).is_opening === 1);
  expectBlocked('期初补录禁止推送凭证', 400, () => call('POST', `/api/sale/invoices/${openInv.id}/push`, wangning, {}), /期初/);
  check('期初补录未新增凭证', voucherCount() === cBefore);

  console.log('\n== 场景(6) 周期模板（月末 -1 → 2026-02-28，仅草稿，去重） ==');
  const tpl = call('POST', '/api/sale/recurring', admin, { name: '月度运维', customer_id: partyId, project_id: projectId, start_date: '2026-01-31', frequency: 'monthly', day_of_month: -1, items: [{ quantity: 1, unit_price: 1000, tax_rate_id: taxId }] });
  const run1 = call('POST', `/api/sale/recurring/${tpl.id}/run`, admin, { today: '2026-02-28' });
  const gen = db.prepare("SELECT * FROM sale_recurring_generation WHERE company_id=? AND template_id=? AND scheduled_date='2026-02-28'").get(companyId, tpl.id);
  const febInv = gen ? db.prepare('SELECT * FROM sale_invoice WHERE id=?').get(gen.invoice_id) : null;
  check('正确算出 2026-02-28（2 月月末）', !!gen && !!febInv && febInv.invoice_date === '2026-02-28', JSON.stringify(run1.results));
  check('仅生成草稿（不送财务）', !!febInv && febInv.status === 'draft' && !febInv.voucher_id);
  const genCount0 = db.prepare('SELECT COUNT(*) c FROM sale_recurring_generation WHERE template_id=?').get(tpl.id).c;
  call('POST', `/api/sale/recurring/${tpl.id}/run`, admin, { today: '2026-02-28' });
  check('重复运行去重（不产生重单）', db.prepare('SELECT COUNT(*) c FROM sale_recurring_generation WHERE template_id=?').get(tpl.id).c === genCount0);

  console.log('\n== 场景(7) 锁账 / 账套隔离 / 审计留痕 ==');
  db.prepare('INSERT INTO transaction_lock(company_id, lock_date, reason) VALUES(?,?,?)').run(companyId, '2026-02-28', '测试锁账');
  const invLock = call('POST', '/api/sale/invoices', admin, { customer_id: partyId, project_id: projectId, invoice_date: '2026-02-15', voucher_date: '2026-02-15', tax_included: 0, items: [{ quantity: 1, unit_price: 100, tax_rate_id: taxId }] });
  expectBlocked('锁账日期被拦截', 400, () => call('POST', `/api/sale/invoices/${invLock.id}/push`, wangning, {}), /锁定/);

  // 账套隔离
  const c2 = db.prepare(`INSERT INTO company(name, book_name, status, voucher_prefix, voucher_scheme, enabled_date) VALUES(?,?,?,?,?,?)`).run('隔离测试公司', '销售测试账套B', 'enabled', '记', 'general', '2026-01-01');
  const companyId2 = Number(c2.lastInsertRowid);
  db.prepare('INSERT INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)').run(admin.id, companyId2, '{}');
  const invList2 = call('GET', '/api/sale/invoices', { ...admin, _cid: companyId2 });
  const invList1 = call('GET', '/api/sale/invoices', admin);
  check('跨账套不可见', (invList2.invoices || []).length === 0 && (invList1.invoices || []).length > 0);
  const audits = db.prepare('SELECT action FROM audit_log WHERE company_id=?').all(companyId);
  const auditActions = new Set(audits.map((a) => a.action));
  check('审计留痕完整', auditActions.has('business_submit') && auditActions.has('push_sale_invoice') && auditActions.has('create_sale_invoice') && auditActions.has('create_settlement'));
} catch (e) {
  console.error('\n[测试异常]', e);
  exitCode = 1;
} finally {
  cleanup();
}

console.log('\n==========================================');
console.log('  销售模块端到端验证结果');
console.log('==========================================');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('==========================================\n');
if (fail > 0) exitCode = 1;
process.exit(exitCode);

// server/test/verify-purchase.js — 采购+仓库模块端到端自包含测试（独立临时库，不污染正式 data/finance.sqlite）
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { initDb } from '../db.js';
import { ensureDefaultUsers, getCaps } from '../auth.js';
import { HttpError, round2 } from '../util.js';
import * as purchase from '../modules/purchase.js';
import * as warehouse from '../modules/warehouse.js';
import * as voucher from '../modules/voucher.js';
import * as settlement from '../modules/settlement.js';

const tmpPath = join(tmpdir(), `verify-purchase-${process.pid}-${Date.now()}.sqlite`);
const db = new DatabaseSync(tmpPath);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
initDb(db);
function cleanup() { try { db.close(); } catch {} for (const p of [tmpPath, tmpPath + '-wal', tmpPath + '-shm']) { try { rmSync(p, { force: true }); } catch {} } }

let pass = 0, fail = 0;
function check(name, cond, extra = '') { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (extra ? '  ->  ' + extra : '')); } }
function expectBlocked(name, status, fn, msgRe) { try { fn(); check(name, false, '未拦截'); } catch (e) { check(name, e instanceof HttpError && e.status === status && (!msgRe || msgRe.test(e.message)), `status=${e.status} msg=${e.message}`); } }

function seed() {
  const c = db.prepare(`INSERT INTO company(name, book_name, status, voucher_prefix, voucher_scheme, enabled_date) VALUES(?,?,?,?,?,?)`).run('采购测试公司', '采购测试账套', 'enabled', '记', 'general', '2026-01-01');
  const companyId = Number(c.lastInsertRowid);
  ensureDefaultUsers(db);
  const insAcc = db.prepare(`INSERT INTO account(company_id, code, name, level, category, direction, is_leaf, is_active, aux_config) VALUES(?,?,?,1,?,?,1,1,?)`);
  const acc = {};
  const A = (code, name, cat, dir, aux) => { acc[code] = Number(insAcc.run(companyId, code, name, cat, dir, JSON.stringify(aux)).lastInsertRowid); };
  A('100201', '银行存款-基本户', '资产', 'debit', []);
  A('2202', '应付账款', '负债', 'credit', [{ type: 'party', role: 'supplier', required: true }]);
  A('222102', '应交税费-增值税进项税额', '负债', 'credit', []);
  A('1405', '库存商品', '资产', 'debit', []);
  A('1123', '预付账款', '资产', 'debit', [{ type: 'party', role: 'supplier', required: true }]);
  const taxId = Number(db.prepare('INSERT INTO tax_rate(company_id, name, rate) VALUES(?,?,?)').run(companyId, '货物采购 13%', 0.13).lastInsertRowid);
  const bankId = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, currency, opening_book_balance, opening_statement_balance) VALUES(?,?,?,?,?,0,0)`).run(companyId, acc['100201'], '基本户', '6222020100000001', 'CNY').lastInsertRowid);
  const supplierId = Number(db.prepare('INSERT INTO party(company_id, code, name, is_customer, is_supplier) VALUES(?,?,?,0,1)').run(companyId, '0003', '示例乙供应商').lastInsertRowid);
  const wh1 = Number(db.prepare('INSERT INTO warehouse(company_id, code, name) VALUES(?,?,?)').run(companyId, 'W01', '原材料仓').lastInsertRowid);
  const wh2 = Number(db.prepare('INSERT INTO warehouse(company_id, code, name) VALUES(?,?,?)').run(companyId, 'W02', '成品仓').lastInsertRowid);
  const itemId = Number(db.prepare(`INSERT INTO purchase_item(company_id, code, name, spec, unit, item_type, is_stock_item, default_warehouse_id, default_purchase_price, default_tax_rate_id, default_cost_account_id, status) VALUES(?,?,?,?,?,?,1,?,?,?,?,'active')`).run(companyId, 'MAT-001', '标准原材料', '', '个', 'material', wh1, 10, taxId, acc['1405']).lastInsertRowid);
  db.prepare(`INSERT INTO purchase_config(company_id, payable_account_id, prepaid_account_id, input_tax_account_id, default_cost_account_id) VALUES(?,?,?,?,?)`).run(companyId, acc['2202'], acc['1123'], acc['222102'], acc['1405']);
  db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, '2026-02', 'open');
  return { companyId, acc, taxId, bankId, supplierId, wh1, wh2, itemId };
}

const { companyId, acc, taxId, bankId, supplierId, wh1, wh2, itemId } = seed();
const admin = db.prepare("SELECT * FROM user WHERE username='admin'").get();
const wangning = db.prepare("SELECT * FROM user WHERE username='wangning'").get();
const zhouming = db.prepare("SELECT * FROM user WHERE username='zhouming'").get();
const liyue = db.prepare("SELECT * FROM user WHERE username='liyue'").get();
const chentao = db.prepare("SELECT * FROM user WHERE username='chentao'").get();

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
purchase.register(router);
warehouse.register(router);
voucher.register(router);
settlement.register(router);

function makeCtx(user, cid, body, params, query) {
  return { db, user, body: body || {}, params: params || {}, query: query || {}, companyId: cid,
    loadCompany() { return db.prepare('SELECT * FROM company WHERE id=?').get(cid); },
    caps() { return getCaps(db, user, cid); },
    audit(action, entity, entityId, detail) { db.prepare('INSERT INTO audit_log(company_id, user_id, username, action, entity, entity_id, detail) VALUES(?,?,?,?,?,?,?)').run(cid, user?.id, user?.name, action, entity, entityId, detail ? JSON.stringify(detail) : null); } };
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
  const bal = (wid, iid) => round2(db.prepare('SELECT quantity FROM stock_balance WHERE company_id=? AND warehouse_id=? AND item_id=?').get(companyId, wid, iid)?.quantity || 0);
  const line = (no, price, taxId2, qty) => [{ item_id: itemId, quantity: qty || 1, unit_price: price, tax_rate_id: taxId2 }];

  console.log('\n== 场景(1) 标准采购闭环：订单 → 收货 → 结算 → 付款 → 核销 ==');
  const before = voucherCount();
  const order = call('POST', '/api/purchase/orders', zhouming, { supplier_id: supplierId, order_date: '2026-02-01', tax_included: 0, items: line('', 10, taxId, 100) });
  call('POST', `/api/purchase/orders/${order.id}/submit`, zhouming, {});
  call('POST', `/api/purchase/orders/${order.id}/approve`, liyue, {});
  // 订单自审拦截：采购主管不能审批自己提交的订单
  const orderSelf = call('POST', '/api/purchase/orders', liyue, { supplier_id: supplierId, order_date: '2026-02-02', tax_included: 0, items: line('', 10, taxId, 1) });
  call('POST', `/api/purchase/orders/${orderSelf.id}/submit`, liyue, {});
  expectBlocked('订单自审拦截', 400, () => call('POST', `/api/purchase/orders/${orderSelf.id}/approve`, liyue, {}), /自己/);
  const receipt = call('POST', '/api/purchase/receipts', zhouming, { order_id: order.id, supplier_id: supplierId, warehouse_id: wh1, receive_date: '2026-02-05', quantity: 100, items: [{ item_id: itemId, quantity: 100, unit_cost: 10 }] });
  call('POST', `/api/purchase/receipts/${receipt.id}/accept`, zhouming, {});
  check('收货入库 100 件', bal(wh1, itemId) === 100, String(bal(wh1, itemId)));
  const inv = call('POST', '/api/purchase/invoices', zhouming, { order_id: order.id, receipt_id: receipt.id, supplier_id: supplierId, invoice_date: '2026-02-06', voucher_date: '2026-02-06', tax_included: 0, items: line('', 10, taxId, 100) });
  call('POST', `/api/purchase/invoices/${inv.id}/submit`, zhouming, {});
  // 自审拦截：采购主管（有审批权）不能批自己提交的结算单
  const invSelf = call('POST', '/api/purchase/invoices', liyue, { supplier_id: supplierId, invoice_date: '2026-02-07', voucher_date: '2026-02-07', tax_included: 0, items: line('', 10, taxId, 1) });
  call('POST', `/api/purchase/invoices/${invSelf.id}/submit`, liyue, {});
  expectBlocked('结算单自审拦截', 400, () => call('POST', `/api/purchase/invoices/${invSelf.id}/approve`, liyue, {}), /自己/);
  call('POST', `/api/purchase/invoices/${inv.id}/approve`, liyue, {});
  const push = call('POST', `/api/purchase/invoices/${inv.id}/push`, zhouming, {});
  const iv = db.prepare('SELECT * FROM voucher WHERE id=?').get(push.voucher_id);
  check('推送生成草稿凭证', iv.status === 'draft' && !!iv.temp_no);
  const il = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? ORDER BY line_no').all(iv.id);
  check('结算分录 3 行（借库存/借进项/贷应付）', il.length === 3 && il[0].account_id === acc['1405'] && il[1].account_id === acc['222102'] && il[2].account_id === acc['2202'] && il[2].direction === 'credit');
  const bs = db.prepare('SELECT * FROM business_source WHERE id=?').get(push.business_source_id);
  check('business_source=pending', bs.status === 'pending');
  const push2 = call('POST', `/api/purchase/invoices/${inv.id}/push`, zhouming, {});
  check('重复推送幂等 duplicate:true', push2.duplicate === true && voucherCount() === before + 1);
  call('POST', `/api/voucher/${iv.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${iv.id}/review`, admin, {});
  call('POST', `/api/voucher/${iv.id}/post`, wangning, {});
  check('记账后 business_source=posted', db.prepare('SELECT status FROM business_source WHERE id=?').get(bs.id).status === 'posted');

  // 付款 + 核销
  const pay = call('POST', '/api/purchase/payments', zhouming, { supplier_id: supplierId, bank_account_id: bankId, receipt_type: 'payment', payment_date: '2026-02-10', voucher_date: '2026-02-10', amount: 1130, allocations: [] });
  const payPush = call('POST', `/api/purchase/payments/${pay.id}/push`, zhouming, {});
  const pv = db.prepare('SELECT * FROM voucher WHERE id=?').get(payPush.voucher_id);
  const pBankLine = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=? AND bank_account_id IS NOT NULL').get(pv.id);
  check('付款凭证落 bank_account_id', !!pBankLine && pBankLine.bank_account_id === bankId && pBankLine.direction === 'credit');
  call('POST', `/api/voucher/${pv.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${pv.id}/review`, admin, {});
  call('POST', `/api/voucher/${pv.id}/post`, wangning, {});
  const settleRes = call('POST', '/api/settlement', wangning, { account_id: acc['2202'], src_type: 'line', src_id: lineId(iv.id, acc['2202'], 'credit'), pay_type: 'line', pay_id: lineId(pv.id, acc['2202'], 'debit'), amount: 1130, settle_date: '2026-02-10' });
  check('应付核销成功（src_type=line）', !!settleRes.id);

  console.log('\n== 场景(2) 先结算后收货 ==');
  const inv2 = call('POST', '/api/purchase/invoices', zhouming, { supplier_id: supplierId, invoice_date: '2026-02-15', voucher_date: '2026-02-15', tax_included: 0, items: line('', 10, taxId, 50) });
  check('先结算（无收货单）', inv2.invoice_no && !inv2.order_id);
  const receipt2 = call('POST', '/api/purchase/receipts', zhouming, { invoice_id: inv2.id, supplier_id: supplierId, warehouse_id: wh1, receive_date: '2026-02-20', quantity: 50, items: [{ item_id: itemId, quantity: 50, unit_cost: 10 }] });
  call('POST', `/api/purchase/receipts/${receipt2.id}/accept`, zhouming, {});
  check('后收货入库 50 件', bal(wh1, itemId) === 150, String(bal(wh1, itemId)));

  console.log('\n== 场景(3) 退货红字退库 ==');
  const cn = call('POST', '/api/purchase/credit-notes', zhouming, { invoice_id: inv.id, supplier_id: supplierId, credit_date: '2026-02-25', voucher_date: '2026-02-25', return_stock: 1, warehouse_id: wh1, items: [{ item_id: itemId, quantity: 10, unit_cost: 10, unit_price: 10, tax_rate_id: taxId }] });
  const cnSelf = call('POST', '/api/purchase/credit-notes', liyue, { invoice_id: inv.id, supplier_id: supplierId, credit_date: '2026-02-24', voucher_date: '2026-02-24', return_stock: 0, items: [{ item_id: itemId, quantity: 1, unit_cost: 10, unit_price: 10, tax_rate_id: taxId }] });
  expectBlocked('退货自审拦截', 400, () => call('POST', `/api/purchase/credit-notes/${cnSelf.id}/approve`, liyue, {}), /自己/);
  call('POST', `/api/purchase/credit-notes/${cn.id}/approve`, liyue, {});
  check('审批后退库 10 件（150→140）', bal(wh1, itemId) === 140, String(bal(wh1, itemId)));
  const cnPush = call('POST', `/api/purchase/credit-notes/${cn.id}/push`, zhouming, {});
  const cv = db.prepare('SELECT * FROM voucher WHERE id=?').get(cnPush.voucher_id);
  check('红字凭证 is_red=1 且绑定 correction_of/reverse_of', cv.is_red === 1 && cv.correction_of === iv.id && cv.reverse_of === iv.id);
  const cl = db.prepare('SELECT * FROM voucher_line WHERE voucher_id=?').all(cv.id);
  check('红字分录为负数', cl.every((x) => x.amount < 0));
  call('POST', `/api/voucher/${cv.id}/submit`, wangning, {});
  call('POST', `/api/voucher/${cv.id}/review`, admin, {});
  call('POST', `/api/voucher/${cv.id}/post`, wangning, {});
  check('原结算 business_source 变为 corrected', db.prepare('SELECT status FROM business_source WHERE id=?').get(bs.id).status === 'corrected');

  console.log('\n== 场景(4) 负库存拦截 / 调拨守恒 / 盘点调整 ==');
  const outEntry = call('POST', '/api/warehouse/stock-entries', chentao, { purpose: 'material_out', occur_date: '2026-02-26', s_warehouse_id: wh1, items: [{ item_id: itemId, quantity: 1000, unit_cost: 10 }] });
  expectBlocked('负库存拦截', 400, () => call('POST', `/api/warehouse/stock-entries/${outEntry.id}/confirm`, chentao, {}), /库存不足/);
  const trEntry = call('POST', '/api/warehouse/stock-entries', chentao, { purpose: 'transfer', occur_date: '2026-02-26', s_warehouse_id: wh1, t_warehouse_id: wh2, items: [{ item_id: itemId, quantity: 50, unit_cost: 10 }] });
  call('POST', `/api/warehouse/stock-entries/${trEntry.id}/confirm`, chentao, {});
  check('调拨守恒（总 140 不变）', bal(wh1, itemId) === 90 && bal(wh2, itemId) === 50, `W01=${bal(wh1, itemId)} W02=${bal(wh2, itemId)}`);
  const cntEntry = call('POST', '/api/warehouse/stock-entries', chentao, { purpose: 'stocktake', occur_date: '2026-02-27', s_warehouse_id: wh1, items: [{ item_id: itemId, quantity: 5, unit_cost: 10 }] });
  call('POST', `/api/warehouse/stock-entries/${cntEntry.id}/confirm`, chentao, {});
  check('盘点调整 +5（90→95）', bal(wh1, itemId) === 95, String(bal(wh1, itemId)));

  console.log('\n== 场景(5) 锁账拦截 ==');
  db.prepare('INSERT INTO transaction_lock(company_id, lock_date, reason) VALUES(?,?,?)').run(companyId, '2026-02-28', '测试锁账');
  const inv3 = call('POST', '/api/purchase/invoices', zhouming, { supplier_id: supplierId, invoice_date: '2026-02-28', voucher_date: '2026-02-28', tax_included: 0, items: line('', 10, taxId, 1) });
  call('POST', `/api/purchase/invoices/${inv3.id}/submit`, zhouming, {});
  call('POST', `/api/purchase/invoices/${inv3.id}/approve`, liyue, {});
  expectBlocked('锁账日期被拦截', 400, () => call('POST', `/api/purchase/invoices/${inv3.id}/push`, zhouming, {}), /锁定/);
} catch (e) {
  console.error('\n[测试异常]', e);
  exitCode = 1;
} finally {
  cleanup();
}

console.log('\n==========================================');
console.log('  采购与仓库模块端到端验证结果');
console.log('==========================================');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
console.log('==========================================\n');
if (fail > 0) exitCode = 1;
process.exit(exitCode);

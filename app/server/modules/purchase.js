// server/modules/purchase.js — 采购模块（订单 PO / 收货 PR / 结算 PI / 退货 PC / 付款 PP）
// 铁律：所有入账单据统一走 business.js 的 submitBusinessVoucher，严禁直接 INSERT INTO voucher；
//       结算单与退货单必须先审批（拦截自审）才允许推送；付款单银行分录必须落 bank_account_id。
import { HttpError, round2, isValidDate, today } from '../util.js';
import { submitBusinessVoucher } from './business.js';
import { applyStockMoves } from '../services/stock.js';

const pad4 = (n) => String(n).padStart(4, '0');
const safeJson = (s, def = []) => { try { const v = JSON.parse(s || ''); return Array.isArray(v) ? v : def; } catch { return def; } };
const ymOf = (date) => (date || today()).slice(0, 7).replace('-', '');

function seq(db, companyId, table, col, prefix, ym) {
  const rows = db.prepare(`SELECT ${col} AS no FROM ${table} WHERE company_id=? AND ${col} LIKE ?`).all(companyId, `${prefix}-${ym}-%`);
  let max = 0;
  for (const r of rows) { const n = parseInt(String(r.no).split('-').pop(), 10) || 0; if (n > max) max = n; }
  return `${prefix}-${ym}-${pad4(max + 1)}`;
}
function load(db, companyId, table, id, label) {
  if (!id) throw new HttpError(400, `请指定${label}`);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=? AND company_id=?`).get(id, companyId);
  if (!row) throw new HttpError(404, `${label}不存在`);
  return row;
}
function requireSupplier(db, companyId, id) {
  if (!id) throw new HttpError(400, '请选择供应商');
  const p = db.prepare('SELECT * FROM party WHERE id=? AND company_id=?').get(id, companyId);
  if (!p) throw new HttpError(404, '供应商不存在');
  if (!p.is_supplier) throw new HttpError(400, '该往来单位不是供应商');
  return p;
}
function getConfig(db, companyId) {
  return db.prepare('SELECT * FROM purchase_config WHERE company_id=?').get(companyId) || {};
}
function resolveAccount(db, companyId, id, code, label) {
  if (id) { const a = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(id, companyId); if (a && a.is_leaf) return a; }
  if (code) { const a = db.prepare('SELECT * FROM account WHERE company_id=? AND code=?').get(companyId, code); if (a && a.is_leaf) return a; }
  throw new HttpError(400, `请先在「采购科目映射」配置${label}科目`);
}
function requireBankAccount(db, companyId, id) {
  if (!id) throw new HttpError(400, '请选择付款银行账户');
  const ba = db.prepare(`SELECT ba.*, a.code, a.name AS account_name FROM bank_account ba JOIN account a ON a.id=ba.account_id WHERE ba.id=? AND ba.company_id=?`).get(id, companyId);
  if (!ba) throw new HttpError(404, '银行账户不存在');
  return ba;
}
function snapshotTax(db, companyId, line) {
  let id = line.tax_rate_id || null, name = line.tax_rate_name || null, rate = line.tax_rate != null ? Number(line.tax_rate) : 0;
  if (id) { const t = db.prepare('SELECT * FROM tax_rate WHERE id=? AND company_id=?').get(id, companyId); if (t) { name = t.name; rate = t.rate; } }
  return { tax_rate_id: id, tax_rate_name: name, tax_rate: round2(rate) };
}
function computeItems(db, companyId, items, taxIncluded) {
  const list = Array.isArray(items) ? items : [];
  let ut = 0, tx = 0, tt = 0;
  const out = list.map((raw) => {
    const qty = round2(Number(raw.quantity) || 0);
    const price = round2(Number(raw.unit_price) || 0);
    const discount = round2(Number(raw.discount_amount) || 0);
    const tax = snapshotTax(db, companyId, raw);
    let snap = raw;
    if (raw.item_id) { const it = db.prepare('SELECT * FROM purchase_item WHERE id=? AND company_id=?').get(raw.item_id, companyId); if (it) snap = { ...raw, item_code: it.code, item_name: it.name, spec: it.spec, unit: it.unit }; }
    const base = round2(Math.max(0, round2(qty * price) - discount));
    let untaxed, taxAmt, total;
    if (taxIncluded) { total = base; untaxed = round2(total / (1 + tax.tax_rate)); taxAmt = round2(total - untaxed); }
    else { untaxed = base; taxAmt = round2(untaxed * tax.tax_rate); total = round2(untaxed + taxAmt); }
    ut = round2(ut + untaxed); tx = round2(tx + taxAmt); tt = round2(tt + total);
    return { ...snap, quantity: qty, unit_price: price, discount_amount: discount, tax_rate_id: tax.tax_rate_id, tax_rate_name: tax.tax_rate_name, tax_rate: tax.tax_rate, untaxed_amount: untaxed, tax_amount: taxAmt, total_amount: total };
  });
  return { items: out, untaxed_amount: ut, tax_amount: tx, total_amount: tt };
}

export function register(router) {
  // ============ 采购物料与科目映射 ============
  router.get('/api/purchase/items', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare('SELECT i.*, t.name AS tax_name FROM purchase_item i LEFT JOIN tax_rate t ON t.id=i.default_tax_rate_id WHERE i.company_id=? ORDER BY i.code').all(company.id);
    return { items: rows };
  });
  router.post('/api/purchase/items', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_config')) throw new HttpError(403, '无物料维护权限');
    const b = ctx.body || {};
    if (!b.code || !b.name) throw new HttpError(400, '请填写物料编码和名称');
    const code = String(b.code).trim();
    const dup = ctx.db.prepare('SELECT 1 FROM purchase_item WHERE company_id=? AND code=?').get(company.id, code);
    if (dup) throw new HttpError(400, `物料编码 ${code} 已存在`);
    const info = ctx.db.prepare(`INSERT INTO purchase_item(company_id, code, name, spec, unit, item_type, item_group, is_stock_item, default_warehouse_id, default_purchase_price, default_tax_rate_id, default_cost_account_id, min_stock, status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(company.id, code, String(b.name).trim(), b.spec || '', b.unit || '个', b.item_type || 'inventory', b.item_group || '', b.is_stock_item ? 1 : 0, b.default_warehouse_id || null, round2(b.default_purchase_price || 0), b.default_tax_rate_id || null, b.default_cost_account_id || null, round2(b.min_stock || 0), b.status === 'disabled' ? 'disabled' : 'active');
    ctx.audit('create_purchase_item', 'purchase_item', Number(info.lastInsertRowid), { code, name: b.name });
    return { id: Number(info.lastInsertRowid), code };
  });
  router.put('/api/purchase/items/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_config')) throw new HttpError(403, '无物料维护权限');
    const it = load(ctx.db, company.id, 'purchase_item', ctx.params.id, '物料');
    const b = ctx.body || {};
    const sets = [], vals = [];
    for (const f of ['name', 'spec', 'unit', 'item_type', 'item_group']) if (b[f] !== undefined) { sets.push(`${f}=?`); vals.push(String(b[f] ?? '')); }
    if (b.is_stock_item !== undefined) { sets.push('is_stock_item=?'); vals.push(b.is_stock_item ? 1 : 0); }
    if (b.default_warehouse_id !== undefined) { sets.push('default_warehouse_id=?'); vals.push(b.default_warehouse_id || null); }
    if (b.default_purchase_price !== undefined) { sets.push('default_purchase_price=?'); vals.push(round2(b.default_purchase_price)); }
    if (b.default_tax_rate_id !== undefined) { sets.push('default_tax_rate_id=?'); vals.push(b.default_tax_rate_id || null); }
    if (b.default_cost_account_id !== undefined) { sets.push('default_cost_account_id=?'); vals.push(b.default_cost_account_id || null); }
    if (b.min_stock !== undefined) { sets.push('min_stock=?'); vals.push(round2(b.min_stock)); }
    if (b.status !== undefined && b.status !== it.status) { sets.push('status=?'); vals.push(b.status === 'disabled' ? 'disabled' : 'active'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(it.id);
    ctx.db.prepare(`UPDATE purchase_item SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_purchase_item', 'purchase_item', it.id, { code: it.code });
    return { id: it.id };
  });

  router.get('/api/purchase/config', (ctx) => {
    const company = ctx.loadCompany();
    const m = getConfig(ctx.db, company.id);
    const acct = (id) => (id ? ctx.db.prepare('SELECT id, code, name FROM account WHERE id=?').get(id) : null);
    return { config: m, accounts: { payable: acct(m.payable_account_id), prepaid: acct(m.prepaid_account_id), input_tax: acct(m.input_tax_account_id), cost: acct(m.default_cost_account_id) } };
  });
  router.put('/api/purchase/config', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_config')) throw new HttpError(403, '无配置维护权限');
    const b = ctx.body || {};
    const fields = ['payable_account_id', 'prepaid_account_id', 'input_tax_account_id', 'default_cost_account_id'];
    const vals = fields.map((f) => (b[f] !== undefined ? (b[f] || null) : null));
    const existing = getConfig(ctx.db, company.id);
    if (existing.company_id) {
      ctx.db.prepare(`UPDATE purchase_config SET payable_account_id=?, prepaid_account_id=?, input_tax_account_id=?, default_cost_account_id=?, updated_at=datetime('now','localtime') WHERE company_id=?`)
        .run(...vals, company.id);
    } else {
      ctx.db.prepare(`INSERT INTO purchase_config(company_id, payable_account_id, prepaid_account_id, input_tax_account_id, default_cost_account_id, updated_at) VALUES(?,?,?,?,?,datetime('now','localtime'))`)
        .run(company.id, ...vals);
    }
    ctx.audit('update_purchase_config', 'purchase_config', company.id, {});
    return { ok: true };
  });

  // ============ 采购订单 ============
  router.get('/api/purchase/orders', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(`SELECT o.*, p.name AS supplier_name FROM purchase_order o LEFT JOIN party p ON p.id=o.supplier_id WHERE o.company_id=? ORDER BY o.id DESC`).all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { orders: rows };
  });
  router.post('/api/purchase/orders', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_order')) throw new HttpError(403, '无采购下单权限');
    const b = ctx.body || {};
    requireSupplier(ctx.db, company.id, b.supplier_id);
    if (!isValidDate(b.order_date)) throw new HttpError(400, '请填写下单日期');
    const computed = computeItems(ctx.db, company.id, b.items, b.tax_included ? 1 : 0);
    const no = seq(ctx.db, company.id, 'purchase_order', 'order_no', 'PO', ymOf(b.order_date));
    const info = ctx.db.prepare(`INSERT INTO purchase_order(company_id, order_no, supplier_id, project_id, department_id, order_date, delivery_date, tax_included, untaxed, tax, total, status, items, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
      .run(company.id, no, b.supplier_id, b.project_id || null, b.department_id || null, b.order_date, b.delivery_date || null, b.tax_included ? 1 : 0, computed.untaxed_amount, computed.tax_amount, computed.total_amount, JSON.stringify(computed.items), b.remark || '', ctx.user.id);
    ctx.audit('create_purchase_order', 'purchase_order', Number(info.lastInsertRowid), { order_no: no });
    return { id: Number(info.lastInsertRowid), order_no: no };
  });
  router.get('/api/purchase/orders/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    return { order: { ...o, items: safeJson(o.items) } };
  });
  router.put('/api/purchase/orders/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_order')) throw new HttpError(403, '无采购下单权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    if (o.status !== 'draft') throw new HttpError(400, '订单已确认，不能修改');
    const b = ctx.body || {};
    const computed = computeItems(ctx.db, company.id, b.items !== undefined ? b.items : safeJson(o.items), (b.tax_included !== undefined ? b.tax_included : o.tax_included) ? 1 : 0);
    ctx.db.prepare(`UPDATE purchase_order SET supplier_id=?, project_id=?, department_id=?, delivery_date=?, tax_included=?, untaxed=?, tax=?, total=?, items=?, remark=? WHERE id=?`)
      .run(b.supplier_id !== undefined ? b.supplier_id : o.supplier_id, b.project_id !== undefined ? b.project_id : o.project_id, b.department_id !== undefined ? b.department_id : o.department_id, b.delivery_date !== undefined ? b.delivery_date : o.delivery_date, b.tax_included !== undefined ? (b.tax_included ? 1 : 0) : o.tax_included, computed.untaxed_amount, computed.tax_amount, computed.total_amount, JSON.stringify(computed.items), b.remark !== undefined ? b.remark : o.remark, o.id);
    ctx.audit('update_purchase_order', 'purchase_order', o.id, {});
    return { id: o.id };
  });
  router.post('/api/purchase/orders/:id/submit', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_order')) throw new HttpError(403, '无采购下单权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    if (o.status !== 'draft') throw new HttpError(400, '只有草稿可以提交');
    if (!o.supplier_id) throw new HttpError(400, '请先选择供应商');
    if (!safeJson(o.items).length) throw new HttpError(400, '订单没有明细');
    if (!(round2(o.total) > 0)) throw new HttpError(400, '价税合计必须大于 0');
    ctx.db.prepare("UPDATE purchase_order SET status='submitted', submitted_by=? WHERE id=?").run(ctx.user.id, o.id);
    ctx.audit('submit_purchase_order', 'purchase_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'submitted' };
  });
  router.post('/api/purchase/orders/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_approve')) throw new HttpError(403, '无采购审批权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    if (o.status !== 'submitted') throw new HttpError(400, '只有已提交的订单可以审批');
    if (o.submitted_by === ctx.user.id) throw new HttpError(400, '不能审批自己提交的订单');
    ctx.db.prepare("UPDATE purchase_order SET status='confirmed', confirmed_by=?, confirmed_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, o.id);
    ctx.audit('approve_purchase_order', 'purchase_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'confirmed' };
  });
  router.post('/api/purchase/orders/:id/withdraw', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_order')) throw new HttpError(403, '无采购下单权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    if (o.status !== 'submitted') throw new HttpError(400, '只有已提交的订单可以撤回');
    if (o.submitted_by !== ctx.user.id && !ctx.caps().has('purchase_approve')) throw new HttpError(403, '只能撤回本人提交的订单');
    ctx.db.prepare("UPDATE purchase_order SET status='draft', submitted_by=NULL WHERE id=?").run(o.id);
    ctx.audit('withdraw_purchase_order', 'purchase_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'draft' };
  });
  router.post('/api/purchase/orders/:id/void', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_order')) throw new HttpError(403, '无采购下单权限');
    const o = load(ctx.db, company.id, 'purchase_order', ctx.params.id, '采购订单');
    if (o.status !== 'draft') throw new HttpError(400, '只有草稿订单可以作废');
    ctx.db.prepare("UPDATE purchase_order SET status='voided' WHERE id=?").run(o.id);
    ctx.audit('void_purchase_order', 'purchase_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'voided' };
  });

  // ============ 收货与验收 ============
  router.get('/api/purchase/receipts', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(`SELECT r.*, p.name AS supplier_name, o.order_no FROM purchase_receipt r LEFT JOIN party p ON p.id=r.supplier_id LEFT JOIN purchase_order o ON o.id=r.order_id WHERE r.company_id=? ORDER BY r.id DESC`).all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { receipts: rows };
  });
  router.post('/api/purchase/receipts', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_receive')) throw new HttpError(403, '无收货权限');
    const b = ctx.body || {};
    requireSupplier(ctx.db, company.id, b.supplier_id);
    if (!isValidDate(b.receive_date)) throw new HttpError(400, '请填写收货日期');
    if (b.receive_date > today()) throw new HttpError(400, '收货日期不能晚于今天');
    const no = seq(ctx.db, company.id, 'purchase_receipt', 'receipt_no', 'PR', ymOf(b.receive_date));
    const info = ctx.db.prepare(`INSERT INTO purchase_receipt(company_id, receipt_no, order_id, invoice_id, supplier_id, warehouse_id, receive_date, delivery_type, quantity, amount, accepted, items, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(company.id, no, b.order_id || null, b.invoice_id || null, b.supplier_id, b.warehouse_id || null, b.receive_date, b.delivery_type || 'standard', round2(b.quantity || 0), round2(b.amount || 0), 0, JSON.stringify(b.items || []), b.remark || '', ctx.user.id);
    ctx.audit('create_purchase_receipt', 'purchase_receipt', Number(info.lastInsertRowid), { receipt_no: no });
    return { id: Number(info.lastInsertRowid), receipt_no: no };
  });
  // 验收：标记验收 + 采购入库（库存事务）
  router.post('/api/purchase/receipts/:id/accept', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_receive')) throw new HttpError(403, '无收货权限');
    const r = load(ctx.db, company.id, 'purchase_receipt', ctx.params.id, '收货单');
    if (r.accepted) throw new HttpError(400, '该收货单已验收');
    const items = safeJson(r.items);
    const moves = [];
    if (r.warehouse_id) {
      for (const l of items) {
        if (!l.item_id) continue;
        const qty = round2(Number(l.quantity) || 0);
        if (qty < 0.0005) continue;
        moves.push({ warehouse_id: r.warehouse_id, item_id: Number(l.item_id), movement_type: 'in', quantity: qty, unit_cost: round2(Number(l.unit_cost) || Number(l.unit_price) || 0), ref_type: 'purchase_receipt', ref_id: r.id, ref_no: r.receipt_no, occur_date: r.receive_date });
      }
    }
    ctx.db.exec('BEGIN');
    try {
      if (moves.length) applyStockMoves(ctx.db, company.id, moves);
      ctx.db.prepare("UPDATE purchase_receipt SET accepted=1, accepted_by=?, accepted_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, r.id);
      if (r.order_id) ctx.db.prepare("UPDATE purchase_order SET status='received' WHERE id=? AND status='confirmed'").run(r.order_id);
      ctx.db.exec('COMMIT');
    } catch (e) { ctx.db.exec('ROLLBACK'); throw e; }
    ctx.audit('accept_purchase_receipt', 'purchase_receipt', r.id, { receipt_no: r.receipt_no });
    return { id: r.id, accepted: true };
  });

  // ============ 采购结算单（应付） ============
  router.get('/api/purchase/invoices', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(`SELECT i.*, p.name AS supplier_name, v.status AS voucher_status, v.voucher_no, v.voucher_type, bs.status AS fin_status FROM purchase_invoice i LEFT JOIN party p ON p.id=i.supplier_id LEFT JOIN voucher v ON v.id=i.voucher_id LEFT JOIN business_source bs ON bs.id=i.business_source_id WHERE i.company_id=? ORDER BY i.id DESC`).all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { invoices: rows };
  });
  router.post('/api/purchase/invoices', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_invoice')) throw new HttpError(403, '无采购结算权限');
    const b = ctx.body || {};
    requireSupplier(ctx.db, company.id, b.supplier_id);
    if (!isValidDate(b.invoice_date) || !isValidDate(b.voucher_date)) throw new HttpError(400, '请填写业务日期与会计日期');
    const computed = computeItems(ctx.db, company.id, b.items, b.tax_included ? 1 : 0);
    const no = seq(ctx.db, company.id, 'purchase_invoice', 'invoice_no', 'PI', ymOf(b.invoice_date));
    const info = ctx.db.prepare(`INSERT INTO purchase_invoice(company_id, invoice_no, order_id, receipt_id, supplier_id, project_id, department_id, invoice_date, voucher_date, due_date, tax_included, untaxed, tax, total, item_no, status, items, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
      .run(company.id, no, b.order_id || null, b.receipt_id || null, b.supplier_id, b.project_id || null, b.department_id || null, b.invoice_date, b.voucher_date, b.due_date || null, b.tax_included ? 1 : 0, computed.untaxed_amount, computed.tax_amount, computed.total_amount, no, JSON.stringify(computed.items), b.remark || '', ctx.user.id);
    ctx.audit('create_purchase_invoice', 'purchase_invoice', Number(info.lastInsertRowid), { invoice_no: no });
    return { id: Number(info.lastInsertRowid), invoice_no: no };
  });
  router.post('/api/purchase/invoices/:id/submit', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_invoice')) throw new HttpError(403, '无采购结算权限');
    const i = load(ctx.db, company.id, 'purchase_invoice', ctx.params.id, '采购结算单');
    if (i.status !== 'draft') throw new HttpError(400, '只有草稿可以提交');
    if (!i.supplier_id) throw new HttpError(400, '请先选择供应商');
    if (!safeJson(i.items).length) throw new HttpError(400, '结算单没有明细');
    if (!(round2(i.total) > 0)) throw new HttpError(400, '价税合计必须大于 0');
    ctx.db.prepare("UPDATE purchase_invoice SET status='submitted', submitted_by=? WHERE id=?").run(ctx.user.id, i.id);
    ctx.audit('submit_purchase_invoice', 'purchase_invoice', i.id, { invoice_no: i.invoice_no });
    return { id: i.id, status: 'submitted' };
  });
  router.post('/api/purchase/invoices/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_approve')) throw new HttpError(403, '无采购审批权限');
    const i = load(ctx.db, company.id, 'purchase_invoice', ctx.params.id, '采购结算单');
    if (i.status !== 'submitted') throw new HttpError(400, '只有已提交的结算单可以审批');
    if (i.submitted_by === ctx.user.id) throw new HttpError(400, '不能审批自己提交的结算单');
    ctx.db.prepare("UPDATE purchase_invoice SET status='approved', approved_by=?, approved_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, i.id);
    ctx.audit('approve_purchase_invoice', 'purchase_invoice', i.id, { invoice_no: i.invoice_no });
    return { id: i.id, status: 'approved' };
  });
  router.post('/api/purchase/invoices/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_invoice')) throw new HttpError(403, '无采购推送权限');
    const i = load(ctx.db, company.id, 'purchase_invoice', ctx.params.id, '采购结算单');
    if (!['approved', 'pushed'].includes(i.status)) throw new HttpError(400, '结算单需先审批');
    const cfg = getConfig(ctx.db, company.id);
    const cost = resolveAccount(ctx.db, company.id, cfg.default_cost_account_id, '1405', '库存商品/原材料');
    const payable = resolveAccount(ctx.db, company.id, cfg.payable_account_id, '2202', '应付账款');
    const taxTotal = round2(i.tax || 0);
    const inputTax = taxTotal > 0.005 ? resolveAccount(ctx.db, company.id, cfg.input_tax_account_id, '222102', '进项税额') : null;
    const lines = [
      { direction: 'debit', account_id: cost.id, amount: i.untaxed, aux_project_id: i.project_id, item_no: i.invoice_no, tax_base_amount: i.untaxed, tax_amount: i.tax },
    ];
    if (inputTax) lines.push({ direction: 'debit', account_id: inputTax.id, amount: taxTotal, tax_base_amount: i.untaxed, tax_amount: i.tax });
    lines.push({ direction: 'credit', account_id: payable.id, amount: i.total, aux_party_id: i.supplier_id, item_no: i.invoice_no, occur_date: i.invoice_date, due_date: i.due_date });
    const res = submitBusinessVoucher(ctx, { module: 'purchase', biz_no: i.invoice_no, voucher_date: i.voucher_date, business_date: i.invoice_date, summary: `采购结算单 ${i.invoice_no}`, biz_detail: i.remark || i.invoice_no, lines }, { capability: 'purchase_invoice' });
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='purchase' AND biz_no=?").get(company.id, i.invoice_no);
    if (bs) ctx.db.prepare('UPDATE purchase_invoice SET voucher_id=?, business_source_id=?, status=? WHERE id=?').run(bs.voucher_id, bs.id, 'pushed', i.id);
    ctx.audit('push_purchase_invoice', 'purchase_invoice', i.id, { invoice_no: i.invoice_no, voucher_id: bs?.voucher_id });
    return { ...res, invoice_id: i.id, invoice_no: i.invoice_no };
  });

  // ============ 采购退货/折让（红字） ============
  router.get('/api/purchase/credit-notes', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(`SELECT c.*, p.name AS supplier_name, i.invoice_no AS orig_invoice_no FROM purchase_credit_note c LEFT JOIN party p ON p.id=c.supplier_id LEFT JOIN purchase_invoice i ON i.id=c.invoice_id WHERE c.company_id=? ORDER BY c.id DESC`).all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { credit_notes: rows };
  });
  router.post('/api/purchase/credit-notes', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_credit')) throw new HttpError(403, '无采购退货折让权限');
    const b = ctx.body || {};
    const orig = load(ctx.db, company.id, 'purchase_invoice', b.invoice_id, '原结算单');
    requireSupplier(ctx.db, company.id, b.supplier_id || orig.supplier_id);
    if (!isValidDate(b.credit_date) || !isValidDate(b.voucher_date)) throw new HttpError(400, '请填写业务日期与会计日期');
    const computed = computeItems(ctx.db, company.id, b.items, orig.tax_included ? 1 : 0);
    const no = seq(ctx.db, company.id, 'purchase_credit_note', 'credit_no', 'PC', ymOf(b.credit_date));
    const info = ctx.db.prepare(`INSERT INTO purchase_credit_note(company_id, credit_no, invoice_id, supplier_id, credit_date, voucher_date, return_stock, warehouse_id, untaxed, tax, total, status, items, reason, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
      .run(company.id, no, orig.id, b.supplier_id || orig.supplier_id, b.credit_date, b.voucher_date, b.return_stock ? 1 : 0, b.warehouse_id || null, computed.untaxed_amount, computed.tax_amount, computed.total_amount, JSON.stringify(computed.items), b.reason || '', ctx.user.id);
    ctx.audit('create_purchase_credit_note', 'purchase_credit_note', Number(info.lastInsertRowid), { credit_no: no });
    return { id: Number(info.lastInsertRowid), credit_no: no };
  });
  router.post('/api/purchase/credit-notes/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_approve')) throw new HttpError(403, '无采购审批权限');
    const c = load(ctx.db, company.id, 'purchase_credit_note', ctx.params.id, '采购退货单');
    if (c.status !== 'draft') throw new HttpError(400, '当前状态不能审批');
    if (c.created_by === ctx.user.id) throw new HttpError(400, '不能审批自己提交的退货单');
    // 实物退库：先出库（拦截负库存）
    const moves = [];
    if (c.return_stock && c.warehouse_id) {
      for (const l of safeJson(c.items)) {
        if (!l.item_id) continue;
        const qty = round2(Number(l.quantity) || 0);
        if (qty < 0.0005) continue;
        moves.push({ warehouse_id: c.warehouse_id, item_id: Number(l.item_id), movement_type: 'out', quantity: qty, unit_cost: round2(Number(l.unit_cost) || Number(l.unit_price) || 0), ref_type: 'purchase_credit_note', ref_id: c.id, ref_no: c.credit_no, occur_date: c.credit_date });
      }
    }
    ctx.db.exec('BEGIN');
    try {
      if (moves.length) applyStockMoves(ctx.db, company.id, moves);
      ctx.db.prepare("UPDATE purchase_credit_note SET status='approved', approved_by=?, approved_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, c.id);
      ctx.db.exec('COMMIT');
    } catch (e) { ctx.db.exec('ROLLBACK'); throw e; }
    ctx.audit('approve_purchase_credit_note', 'purchase_credit_note', c.id, { credit_no: c.credit_no });
    return { id: c.id, status: 'approved' };
  });
  router.post('/api/purchase/credit-notes/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_credit')) throw new HttpError(403, '无采购推送权限');
    const c = load(ctx.db, company.id, 'purchase_credit_note', ctx.params.id, '采购退货单');
    if (!['approved', 'pushed'].includes(c.status)) throw new HttpError(400, '退货单需先审批');
    const orig = load(ctx.db, company.id, 'purchase_invoice', c.invoice_id, '原结算单');
    if (!orig.voucher_id) throw new HttpError(400, '原结算单尚未推送财务');
    const ov = ctx.db.prepare("SELECT * FROM voucher WHERE id=? AND company_id=? AND status='posted'").get(orig.voucher_id, company.id);
    if (!ov) throw new HttpError(400, '原结算单财务尚未记账，不能开红字退货');
    const cfg = getConfig(ctx.db, company.id);
    const cost = resolveAccount(ctx.db, company.id, cfg.default_cost_account_id, '1405', '库存商品/原材料');
    const payable = resolveAccount(ctx.db, company.id, cfg.payable_account_id, '2202', '应付账款');
    const taxTotal = round2(c.tax || 0);
    const inputTax = taxTotal > 0.005 ? resolveAccount(ctx.db, company.id, cfg.input_tax_account_id, '222102', '进项税额') : null;
    const lines = [
      { direction: 'debit', account_id: cost.id, amount: -c.untaxed, aux_project_id: c.invoice_id ? orig.project_id : null, item_no: c.credit_no, tax_base_amount: -c.untaxed, tax_amount: -c.tax },
    ];
    if (inputTax) lines.push({ direction: 'debit', account_id: inputTax.id, amount: -taxTotal, tax_base_amount: -c.untaxed, tax_amount: -c.tax });
    lines.push({ direction: 'credit', account_id: payable.id, amount: -c.total, aux_party_id: c.supplier_id, item_no: c.credit_no, occur_date: c.credit_date });
    const res = submitBusinessVoucher(ctx, { module: 'purchase', biz_no: c.credit_no, voucher_date: c.voucher_date, business_date: c.credit_date, is_red: 1, correction_of: ov.id, reverse_of: ov.id, summary: `采购退货折让 ${c.credit_no}（冲 ${orig.invoice_no}）`, biz_detail: c.reason || c.credit_no, lines }, { capability: 'purchase_credit' });
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='purchase' AND biz_no=?").get(company.id, c.credit_no);
    if (bs) ctx.db.prepare('UPDATE purchase_credit_note SET voucher_id=?, business_source_id=?, status=? WHERE id=?').run(bs.voucher_id, bs.id, 'pushed', c.id);
    ctx.audit('push_purchase_credit_note', 'purchase_credit_note', c.id, { credit_no: c.credit_no, voucher_id: bs?.voucher_id });
    return { ...res, credit_note_id: c.id, credit_no: c.credit_no };
  });

  // ============ 采购付款/预付/退款 ============
  router.get('/api/purchase/payments', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(`SELECT p.*, s.name AS supplier_name, ba.name AS bank_name, v.status AS voucher_status, v.voucher_no FROM purchase_payment p LEFT JOIN party s ON s.id=p.supplier_id LEFT JOIN bank_account ba ON ba.id=p.bank_account_id LEFT JOIN voucher v ON v.id=p.voucher_id WHERE p.company_id=? ORDER BY p.id DESC`).all(company.id).map((r) => ({ ...r, allocations: safeJson(r.allocations) }));
    return { payments: rows };
  });
  router.post('/api/purchase/payments', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_payment')) throw new HttpError(403, '无付款权限');
    const b = ctx.body || {};
    requireSupplier(ctx.db, company.id, b.supplier_id);
    requireBankAccount(ctx.db, company.id, b.bank_account_id);
    if (!isValidDate(b.payment_date) || !isValidDate(b.voucher_date)) throw new HttpError(400, '请填写付款日期与会计日期');
    const receiptType = ['payment', 'advance', 'refund'].includes(b.receipt_type) ? b.receipt_type : 'payment';
    const amount = round2(b.amount || 0);
    if (!(amount > 0)) throw new HttpError(400, '付款金额必须为正数');
    const allocations = Array.isArray(b.allocations) ? b.allocations : [];
    const no = seq(ctx.db, company.id, 'purchase_payment', 'payment_no', 'PP', ymOf(b.payment_date));
    const info = ctx.db.prepare(`INSERT INTO purchase_payment(company_id, payment_no, supplier_id, receipt_type, payment_date, voucher_date, bank_account_id, amount, allocations, status, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?)`)
      .run(company.id, no, b.supplier_id, receiptType, b.payment_date, b.voucher_date, b.bank_account_id, amount, JSON.stringify(allocations), b.remark || '', ctx.user.id);
    ctx.audit('create_purchase_payment', 'purchase_payment', Number(info.lastInsertRowid), { payment_no: no });
    return { id: Number(info.lastInsertRowid), payment_no: no };
  });
  router.post('/api/purchase/payments/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('purchase_payment')) throw new HttpError(403, '无付款推送权限');
    const p = load(ctx.db, company.id, 'purchase_payment', ctx.params.id, '付款单');
    if (p.voucher_id) { const v = ctx.db.prepare('SELECT status FROM voucher WHERE id=?').get(p.voucher_id); if (v && v.status === 'posted') throw new HttpError(400, '该付款单财务已记账，不能重复推送'); }
    const bank = requireBankAccount(ctx.db, company.id, p.bank_account_id);
    const cfg = getConfig(ctx.db, company.id);
    const payable = resolveAccount(ctx.db, company.id, cfg.payable_account_id, '2202', '应付账款');
    const lines = [];
    if (p.receipt_type === 'refund') {
      lines.push({ direction: 'debit', account_id: bank.account_id, amount: p.amount, bank_account_id: bank.id });
      lines.push({ direction: 'credit', account_id: payable.id, amount: p.amount, aux_party_id: p.supplier_id });
    } else if (p.receipt_type === 'advance') {
      const prepaid = resolveAccount(ctx.db, company.id, cfg.prepaid_account_id, '1123', '预付账款');
      lines.push({ direction: 'debit', account_id: prepaid.id, amount: p.amount, aux_party_id: p.supplier_id });
      lines.push({ direction: 'credit', account_id: bank.account_id, amount: p.amount, bank_account_id: bank.id });
    } else {
      lines.push({ direction: 'debit', account_id: payable.id, amount: p.amount, aux_party_id: p.supplier_id });
      lines.push({ direction: 'credit', account_id: bank.account_id, amount: p.amount, bank_account_id: bank.id });
    }
    const res = submitBusinessVoucher(ctx, { module: 'purchase', biz_no: p.payment_no, voucher_date: p.voucher_date, business_date: p.payment_date, summary: `采购${p.receipt_type === 'advance' ? '预付' : p.receipt_type === 'refund' ? '退款' : '付款'} ${p.payment_no}`, biz_detail: p.remark || p.payment_no, lines }, { capability: 'purchase_payment' });
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='purchase' AND biz_no=?").get(company.id, p.payment_no);
    if (bs) ctx.db.prepare('UPDATE purchase_payment SET voucher_id=?, business_source_id=?, status=? WHERE id=?').run(bs.voucher_id, bs.id, 'pushed', p.id);
    ctx.audit('push_purchase_payment', 'purchase_payment', p.id, { payment_no: p.payment_no, voucher_id: bs?.voucher_id });
    return { ...res, payment_id: p.id, payment_no: p.payment_no };
  });
}

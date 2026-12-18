// server/modules/sale.js — 销售管理模块（报价/订单/交付/结算/收款/红字/周期/追溯/对账）
// 铁律：所有入账动作统一走 business.js 的 submitBusinessVoucher，严禁直接 INSERT INTO voucher。
import { HttpError, round2, periodOf, isValidDate, isValidPeriod, monthEnd, today } from '../util.js';
import { submitBusinessVoucher } from './business.js';
import { extractDocs, withRemaining, settlements } from '../services/receivable.js';

const pad4 = (n) => String(n).padStart(4, '0');
const safeJson = (s, def = []) => { try { const v = JSON.parse(s || ''); return Array.isArray(v) ? v : def; } catch { return def; } };
const ymOf = (date) => (date || today()).slice(0, 7).replace('-', '');

// 账套 + 类型 + 年月连续编号（QT-/SO-/DN-/SI-/SR-/RF-/CN-YYYYMM-0001）
function seq(db, companyId, table, col, prefix, ym) {
  const rows = db.prepare(`SELECT ${col} AS no FROM ${table} WHERE company_id=? AND ${col} LIKE ?`).all(companyId, `${prefix}-${ym}-%`);
  let max = 0;
  for (const r of rows) {
    const n = parseInt(String(r.no).split('-').pop(), 10) || 0;
    if (n > max) max = n;
  }
  return `${prefix}-${ym}-${pad4(max + 1)}`;
}

// 无年月分段的前缀连续编号（期初补录 SI-OPEN-0001 等）
function seqPlain(db, companyId, table, col, prefix) {
  const rows = db.prepare(`SELECT ${col} AS no FROM ${table} WHERE company_id=? AND ${col} LIKE ?`).all(companyId, `${prefix}-%`);
  let max = 0;
  for (const r of rows) {
    const n = parseInt(String(r.no).split('-').pop(), 10) || 0;
    if (n > max) max = n;
  }
  return `${prefix}-${pad4(max + 1)}`;
}

function load(db, companyId, table, id, label) {
  if (!id) throw new HttpError(400, `请指定${label}`);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=? AND company_id=?`).get(id, companyId);
  if (!row) throw new HttpError(404, `${label}不存在`);
  return row;
}

function requireCustomer(db, companyId, id) {
  if (!id) throw new HttpError(400, '请选择客户');
  const p = db.prepare('SELECT * FROM party WHERE id=? AND company_id=?').get(id, companyId);
  if (!p) throw new HttpError(404, '客户不存在');
  if (!p.is_customer) throw new HttpError(400, '该往来单位不是客户');
  return p;
}

function requireAccount(db, companyId, id, code, label) {
  if (id) {
    const a = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(id, companyId);
    if (a && a.is_leaf) return a;
  }
  if (code) {
    const a = db.prepare('SELECT * FROM account WHERE company_id=? AND code=?').get(companyId, code);
    if (a && a.is_leaf) return a;
  }
  throw new HttpError(400, `请先在「销售科目映射」配置${label}科目`);
}

function getMapping(db, companyId) {
  return db.prepare('SELECT * FROM sale_account_mapping WHERE company_id=?').get(companyId) || {};
}

// 按客户付款账期（天）自动计算到期日
function autoDueDate(db, companyId, customerId, dateStr) {
  if (!customerId || !dateStr) return null;
  const p = db.prepare('SELECT payment_term_days FROM party WHERE id=? AND company_id=?').get(customerId, companyId);
  const days = p ? Number(p.payment_term_days) : 0;
  if (!days) return null;
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + days);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// 客户当前应收未结余额（复用 receivable.js，含期初与已记账分录）
function customerArOutstanding(db, companyId, customerId) {
  const m = getMapping(db, companyId);
  let arId = m.ar_account_id;
  if (!arId) arId = db.prepare("SELECT id FROM account WHERE company_id=? AND code='1122'").get(companyId)?.id;
  if (!arId) return 0;
  const ar = db.prepare('SELECT * FROM account WHERE id=?').get(arId);
  if (!ar) return 0;
  const { items, offsets } = extractDocs(db, companyId, ar, { partyId: customerId });
  const r = withRemaining(items, offsets, settlements(db, companyId, ar.id));
  return round2(r.items.reduce((s, x) => s + x.remaining, 0));
}

// 信用额度预警：本次新增金额后超客户信用额度返回说明，否则 null
function creditWarning(db, companyId, customerId, newAmount) {
  const p = db.prepare('SELECT * FROM party WHERE id=? AND company_id=?').get(customerId, companyId);
  if (!p || !p.credit_limit) return null;
  const outstanding = customerArOutstanding(db, companyId, customerId);
  const after = round2(outstanding + (Number(newAmount) || 0));
  if (after > round2(p.credit_limit) + 0.005) {
    return { credit_limit: round2(p.credit_limit), outstanding, after, message: `客户「${p.name}」信用额度 ${round2(p.credit_limit).toFixed(2)}，本次后将达 ${after.toFixed(2)}，超出额度` };
  }
  return null;
}

// 已记账收款对该结算单的累计分配金额
function postedAllocated(db, companyId, invoiceId) {
  let total = 0;
  const rows = db.prepare(`SELECT r.allocations FROM sale_receipt r JOIN voucher v ON v.id=r.voucher_id WHERE r.company_id=? AND r.receipt_type='receipt' AND v.status='posted'`).all(companyId);
  for (const r of rows) {
    for (const a of safeJson(r.allocations)) {
      if (Number(a.invoice_id) === Number(invoiceId)) total = round2(total + (a.amount || 0));
    }
  }
  return round2(total);
}

// 结算单收款进度回写：部分收款 / 已结清（仅对非期初、非作废、已推送单据）
function refreshInvoiceStatus(db, companyId, inv) {
  if (inv.is_opening || inv.status === 'voided') return { ...inv, allocated_amount: postedAllocated(db, companyId, inv.id) };
  if (inv.status === 'draft' && !inv.voucher_id) return { ...inv, allocated_amount: 0 };
  const allocated = postedAllocated(db, companyId, inv.id);
  let next = 'confirmed';
  if (inv.total_amount > 0 && allocated >= round2(inv.total_amount) - 0.005) next = 'paid';
  else if (allocated > 0.005) next = 'partial_paid';
  const out = { ...inv, allocated_amount: allocated };
  if (next !== inv.status) {
    db.prepare('UPDATE sale_invoice SET status=? WHERE id=?').run(next, inv.id);
    out.status = next;
  }
  return out;
}

function requireBankAccount(db, companyId, id) {
  if (!id) throw new HttpError(400, '请选择收款银行账户');
  const ba = db.prepare(
    `SELECT ba.*, a.code, a.name AS account_name FROM bank_account ba JOIN account a ON a.id=ba.account_id WHERE ba.id=? AND ba.company_id=?`
  ).get(id, companyId);
  if (!ba) throw new HttpError(404, '银行账户不存在');
  return ba;
}

// 税率快照：优先取 tax_rate 档案，其次取调用方快照，兜底 0
function snapshotTax(db, companyId, line) {
  let id = line.tax_rate_id || null;
  let name = line.tax_rate_name || null;
  let rate = line.tax_rate != null ? Number(line.tax_rate) : 0;
  if (id) {
    const t = db.prepare('SELECT * FROM tax_rate WHERE id=? AND company_id=?').get(id, companyId);
    if (t) { name = t.name; rate = t.rate; }
  }
  return { tax_rate_id: id, tax_rate_name: name, tax_rate: round2(rate) };
}

// 明细标准化：税率/商品快照 + 含税/未税按分拆分，确保 untaxed + tax === total
function computeItems(db, companyId, items, taxIncluded) {
  const list = Array.isArray(items) ? items : [];
  let untaxedTotal = 0, taxTotal = 0, totalTotal = 0, discountTotal = 0;
  const out = list.map((raw) => {
    const qty = round2(Number(raw.quantity) || 0);
    const price = round2(Number(raw.unit_price) || 0);
    const discount = round2(Number(raw.discount_amount) || 0);
    const tax = snapshotTax(db, companyId, raw);
    let snap = raw;
    if (raw.item_id) {
      const it = db.prepare('SELECT * FROM sale_item WHERE id=? AND company_id=?').get(raw.item_id, companyId);
      if (it) snap = { ...raw, item_code: it.code, item_name: it.name, item_type: it.item_type, spec: it.spec, unit: it.unit };
    }
    const gross = round2(qty * price);
    const base = round2(Math.max(0, gross - discount));
    let untaxed, taxAmt, total;
    if (taxIncluded) {
      total = base;
      untaxed = round2(total / (1 + tax.tax_rate));
      taxAmt = round2(total - untaxed);
    } else {
      untaxed = base;
      taxAmt = round2(untaxed * tax.tax_rate);
      total = round2(untaxed + taxAmt);
    }
    discountTotal = round2(discountTotal + discount);
    untaxedTotal = round2(untaxedTotal + untaxed);
    taxTotal = round2(taxTotal + taxAmt);
    totalTotal = round2(totalTotal + total);
    return {
      ...snap, quantity: qty, unit_price: price, discount_amount: discount,
      tax_rate_id: tax.tax_rate_id, tax_rate_name: tax.tax_rate_name, tax_rate: tax.tax_rate,
      untaxed_amount: untaxed, tax_amount: taxAmt, total_amount: total,
    };
  });
  return { items: out, untaxed_amount: untaxedTotal, tax_amount: taxTotal, total_amount: totalTotal, discount_amount: discountTotal };
}

function sumQtyByItem(items) {
  const m = new Map();
  for (const it of items || []) {
    const k = it.item_id != null ? String(it.item_id) : (it.item_code ? String(it.item_code) : null);
    if (k == null) continue;
    m.set(k, round2((m.get(k) || 0) + (Number(it.quantity) || 0)));
  }
  return m;
}

// 已记账结算单锁定：voucher 已 posted 时严禁修改/删除
function assertNotPosted(db, invoice) {
  if (invoice.voucher_id) {
    const v = db.prepare('SELECT status FROM voucher WHERE id=?').get(invoice.voucher_id);
    if (v && v.status === 'posted') throw new HttpError(400, '该结算单财务已记账，严禁修改或删除，只能走红字更正');
  }
  return true;
}

export function register(router) {
  // ============ 商品与服务目录 ============
  router.get('/api/sale/items', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_view') && !caps.has('sale_config')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    const rows = ctx.db.prepare(
      `SELECT i.*, t.name AS tax_name, t.rate AS tax_rate FROM sale_item i LEFT JOIN tax_rate t ON t.id=i.default_tax_rate_id WHERE i.company_id=? ORDER BY i.code`
    ).all(company.id);
    const out = rows.filter((r) => !q.active || r.status === 'active');
    return { items: out };
  });

  router.post('/api/sale/items', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_config')) throw new HttpError(403, '无商品维护权限');
    const b = ctx.body || {};
    if (!b.code) throw new HttpError(400, '请填写商品编码');
    if (!b.name) throw new HttpError(400, '请填写商品名称');
    const code = String(b.code).trim();
    const dup = ctx.db.prepare('SELECT 1 FROM sale_item WHERE company_id=? AND code=?').get(company.id, code);
    if (dup) throw new HttpError(400, `商品编码 ${code} 已存在`);
    const itemType = ['service', 'goods', 'fee'].includes(b.item_type) ? b.item_type : 'service';
    const info = ctx.db.prepare(
      `INSERT INTO sale_item(company_id, code, name, item_type, item_group, spec, unit, default_price, price_tax_included, default_tax_rate_id, default_income_account_id, status, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, code, String(b.name).trim(), itemType, b.item_group || null, b.spec || null, b.unit || null,
      round2(b.default_price || 0), b.price_tax_included ? 1 : 0, b.default_tax_rate_id || null,
      b.default_income_account_id || null, b.status === 'disabled' ? 'disabled' : 'active', b.remark || null, ctx.user.id);
    ctx.audit('create_sale_item', 'sale_item', Number(info.lastInsertRowid), { code, name: b.name });
    return { id: Number(info.lastInsertRowid), code };
  });

  router.put('/api/sale/items/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_config')) throw new HttpError(403, '无商品维护权限');
    const item = load(ctx.db, company.id, 'sale_item', ctx.params.id, '商品');
    const b = ctx.body || {};
    const sets = [], vals = [];
    const str = ['name', 'spec', 'unit', 'remark', 'item_group'];
    for (const f of str) if (b[f] !== undefined) { sets.push(`${f}=?`); vals.push(b[f] === null || b[f] === '' ? null : String(b[f])); }
    if (b.item_type !== undefined) { sets.push('item_type=?'); vals.push(['service', 'goods', 'fee'].includes(b.item_type) ? b.item_type : 'service'); }
    if (b.default_price !== undefined) { sets.push('default_price=?'); vals.push(round2(b.default_price)); }
    if (b.price_tax_included !== undefined) { sets.push('price_tax_included=?'); vals.push(b.price_tax_included ? 1 : 0); }
    if (b.default_tax_rate_id !== undefined) { sets.push('default_tax_rate_id=?'); vals.push(b.default_tax_rate_id || null); }
    if (b.default_income_account_id !== undefined) { sets.push('default_income_account_id=?'); vals.push(b.default_income_account_id || null); }
    if (b.status !== undefined && b.status !== item.status) { sets.push('status=?'); vals.push(b.status === 'disabled' ? 'disabled' : 'active'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(item.id);
    ctx.db.prepare(`UPDATE sale_item SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_sale_item', 'sale_item', item.id, { changes: Object.keys(b) });
    return { id: item.id };
  });

  router.delete('/api/sale/items/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_config')) throw new HttpError(403, '无商品维护权限');
    const item = load(ctx.db, company.id, 'sale_item', ctx.params.id, '商品');
    // 被引用禁删，可停用
    const used = (table) => ctx.db.prepare(`SELECT items FROM ${table} WHERE company_id=?`).all(company.id)
      .some((r) => safeJson(r.items).some((it) => Number(it.item_id) === Number(item.id)));
    if (used('sale_quote') || used('sale_order') || used('sale_invoice') || used('sale_credit_note')) {
      throw new HttpError(400, '该商品已被单据引用，不能删除；可停用');
    }
    ctx.db.prepare('DELETE FROM sale_item WHERE id=?').run(item.id);
    ctx.audit('delete_sale_item', 'sale_item', item.id, { code: item.code, name: item.name });
    return { deleted: true };
  });

  // ============ 账套级销售默认科目映射 ============
  router.get('/api/sale/mapping', (ctx) => {
    const company = ctx.loadCompany();
    const m = getMapping(ctx.db, company.id);
    const acct = (id) => (id ? ctx.db.prepare('SELECT id, code, name FROM account WHERE id=?').get(id) : null);
    return { mapping: m, accounts: { ar: acct(m.ar_account_id), advance: acct(m.advance_account_id), income: acct(m.income_account_id), vat_output: acct(m.vat_output_account_id), pending_vat: acct(m.pending_vat_account_id), customer_refund: acct(m.customer_refund_account_id) } };
  });

  router.put('/api/sale/mapping', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_config')) throw new HttpError(403, '无科目映射维护权限');
    const b = ctx.body || {};
    const fields = ['ar_account_id', 'advance_account_id', 'income_account_id', 'vat_output_account_id', 'pending_vat_account_id', 'customer_refund_account_id'];
    const existing = getMapping(ctx.db, company.id);
    const cur = existing.id ? existing : {};
    const vals = fields.map((f) => (b[f] !== undefined ? (b[f] || null) : (cur[f] ?? null)));
    if (existing.id) {
      ctx.db.prepare(
        `UPDATE sale_account_mapping SET ar_account_id=?, advance_account_id=?, income_account_id=?, vat_output_account_id=?, pending_vat_account_id=?, customer_refund_account_id=?, updated_by=?, updated_at=datetime('now','localtime') WHERE id=?`
      ).run(...vals, ctx.user.id, existing.id);
    } else {
      ctx.db.prepare(
        `INSERT INTO sale_account_mapping(company_id, ar_account_id, advance_account_id, income_account_id, vat_output_account_id, pending_vat_account_id, customer_refund_account_id, updated_by, updated_at) VALUES(?,?,?,?,?,?,?,?,datetime('now','localtime'))`
      ).run(company.id, ...vals, ctx.user.id);
    }
    ctx.audit('update_sale_mapping', 'sale_account_mapping', company.id, {});
    return { ok: true };
  });

  // ============ 客户业务信息维护 ============
  router.get('/api/sale/customers', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare(
      `SELECT p.*, e.name AS salesperson_name FROM party p LEFT JOIN employee e ON e.id=p.salesperson_id WHERE p.company_id=? AND p.is_customer=1 ORDER BY p.code`
    ).all(company.id);
    return { customers: rows };
  });

  router.put('/api/sale/customers/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_config') && !caps.has('sale_quote')) throw new HttpError(403, '无客户信息维护权限');
    const p = ctx.db.prepare('SELECT * FROM party WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!p || !p.is_customer) throw new HttpError(404, '客户不存在');
    const b = ctx.body || {};
    const sets = [], vals = [];
    for (const f of ['contact', 'tax_no', 'address']) if (b[f] !== undefined) { sets.push(`${f}=?`); vals.push(b[f] === '' ? null : b[f]); }
    if (b.credit_limit !== undefined) { sets.push('credit_limit=?'); vals.push(b.credit_limit === '' || b.credit_limit === null ? null : round2(Number(b.credit_limit))); }
    if (b.payment_term_days !== undefined) { sets.push('payment_term_days=?'); vals.push(b.payment_term_days === '' || b.payment_term_days === null ? null : Number(b.payment_term_days)); }
    if (b.salesperson_id !== undefined) { sets.push('salesperson_id=?'); vals.push(b.salesperson_id || null); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(p.id);
    ctx.db.prepare(`UPDATE party SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_sale_customer', 'party', p.id, { code: p.code, name: p.name });
    return { id: p.id };
  });

  // ============ 销售报价单 ============
  router.get('/api/sale/quotes', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT q.*, p.name AS customer_name, pr.name AS project_name, d.name AS department_name FROM sale_quote q
       LEFT JOIN party p ON p.id=q.customer_id LEFT JOIN project pr ON pr.id=q.project_id LEFT JOIN department d ON d.id=q.department_id WHERE q.company_id=?`;
    const args = [company.id];
    if (q.status) { sql += ' AND q.status=?'; args.push(q.status); }
    if (q.customer_id) { sql += ' AND q.customer_id=?'; args.push(Number(q.customer_id)); }
    sql += ' ORDER BY q.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => {
      const q = { ...r, items: safeJson(r.items) };
      if (q.valid_until) {
        q.expired = q.valid_until < today();
        const days = Math.floor((new Date(q.valid_until + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 86400000);
        q.expiring = !q.expired && days >= 0 && days <= 7;
      } else { q.expired = false; q.expiring = false; }
      return q;
    });
    return { quotes: rows };
  });

  router.post('/api/sale/quotes', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_quote')) throw new HttpError(403, '无报价权限');
    const b = ctx.body || {};
    requireCustomer(ctx.db, company.id, b.customer_id);
    if (!isValidDate(b.quote_date)) throw new HttpError(400, '请填写报价日期');
    if (!b.valid_until) throw new HttpError(400, '请填写有效期');
    const computed = computeItems(ctx.db, company.id, b.items, b.tax_included ? 1 : 0);
    const quoteNo = seq(ctx.db, company.id, 'sale_quote', 'quote_no', 'QT', ymOf(b.quote_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_quote(company_id, quote_no, customer_id, project_id, department_id, salesperson_id, quote_date, valid_until, tax_included, untaxed_amount, tax_amount, discount_amount, total_amount, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, quoteNo, b.customer_id, b.project_id || null, b.department_id || null, b.salesperson_id || ctx.user.id,
      b.quote_date, b.valid_until, b.tax_included ? 1 : 0, computed.untaxed_amount, computed.tax_amount, computed.discount_amount, computed.total_amount,
      b.submit ? 'submitted' : 'draft', JSON.stringify(computed.items), b.remark || null, ctx.user.id);
    ctx.audit('create_sale_quote', 'sale_quote', Number(info.lastInsertRowid), { quote_no: quoteNo });
    const cw = creditWarning(ctx.db, company.id, b.customer_id, computed.total_amount);
    return { id: Number(info.lastInsertRowid), quote_no: quoteNo, credit_warning: cw };
  });

  router.get('/api/sale/quotes/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    return { quote: { ...q, items: safeJson(q.items) } };
  });

  router.put('/api/sale/quotes/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_quote')) throw new HttpError(403, '无报价权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (q.status !== 'draft') throw new HttpError(400, '已提交/已审批的报价单不能直接修改，请先撤回至草稿');
    const b = ctx.body || {};
    const computed = computeItems(ctx.db, company.id, b.items !== undefined ? b.items : safeJson(q.items), (b.tax_included !== undefined ? b.tax_included : q.tax_included) ? 1 : 0);
    ctx.db.prepare(
      `UPDATE sale_quote SET customer_id=?, project_id=?, department_id=?, quote_date=?, valid_until=?, tax_included=?, untaxed_amount=?, tax_amount=?, discount_amount=?, total_amount=?, items=?, remark=? WHERE id=?`
    ).run(b.customer_id !== undefined ? b.customer_id : q.customer_id, b.project_id !== undefined ? b.project_id : q.project_id,
      b.department_id !== undefined ? b.department_id : q.department_id, b.quote_date !== undefined ? b.quote_date : q.quote_date,
      b.valid_until !== undefined ? b.valid_until : q.valid_until, b.tax_included !== undefined ? (b.tax_included ? 1 : 0) : q.tax_included,
      computed.untaxed_amount, computed.tax_amount, computed.discount_amount, computed.total_amount, JSON.stringify(computed.items), b.remark !== undefined ? b.remark : q.remark, q.id);
    ctx.audit('update_sale_quote', 'sale_quote', q.id, {});
    return { id: q.id };
  });

  // 报价审批（超底线折扣由销售主管审批，审批后发客户）
  router.post('/api/sale/quotes/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_approve')) throw new HttpError(403, '无销售审批权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (q.status !== 'submitted') throw new HttpError(400, '只有已提交的报价单可以审批，已审批的报价单不能重复审批');
    if (q.submitted_by === ctx.user.id) throw new HttpError(400, '不能审批自己提交的报价单');
    ctx.db.prepare("UPDATE sale_quote SET status='sent', approved_by=?, approved_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, q.id);
    ctx.audit('approve_sale_quote', 'sale_quote', q.id, { quote_no: q.quote_no });
    return { id: q.id, status: 'sent' };
  });

  // 提交审批（草稿 → 已提交）
  router.post('/api/sale/quotes/:id/submit', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_quote')) throw new HttpError(403, '无报价权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (q.status !== 'draft') throw new HttpError(400, '只有草稿可以提交');
    if (!q.customer_id) throw new HttpError(400, '请先选择客户');
    if (!safeJson(q.items).length) throw new HttpError(400, '报价单没有明细');
    if (!(round2(q.total_amount) > 0)) throw new HttpError(400, '价税合计必须大于 0');
    ctx.db.prepare("UPDATE sale_quote SET status='submitted', submitted_by=? WHERE id=?").run(ctx.user.id, q.id);
    ctx.audit('submit_sale_quote', 'sale_quote', q.id, { quote_no: q.quote_no });
    return { id: q.id, status: 'submitted' };
  });

  // 撤回至草稿（已提交 → 草稿，供修改）
  router.post('/api/sale/quotes/:id/withdraw', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_quote')) throw new HttpError(403, '无报价权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (q.status !== 'submitted') throw new HttpError(400, '只有已提交的报价单可以撤回');
    if (q.submitted_by !== ctx.user.id && !ctx.caps().has('sale_approve')) throw new HttpError(403, '只能撤回本人提交的报价单');
    ctx.db.prepare("UPDATE sale_quote SET status='draft', submitted_by=NULL WHERE id=?").run(q.id);
    ctx.audit('withdraw_sale_quote', 'sale_quote', q.id, { quote_no: q.quote_no });
    return { id: q.id, status: 'draft' };
  });

  // 作废草稿报价（置为已关闭）
  router.post('/api/sale/quotes/:id/void', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_quote')) throw new HttpError(403, '无报价权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (q.status !== 'draft') throw new HttpError(400, '只有草稿报价可以作废');
    ctx.db.prepare("UPDATE sale_quote SET status='closed' WHERE id=?").run(q.id);
    ctx.audit('void_sale_quote', 'sale_quote', q.id, { quote_no: q.quote_no });
    return { id: q.id, status: 'closed' };
  });

  // 报价续期（更新有效期）
  router.post('/api/sale/quotes/:id/renew', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_quote')) throw new HttpError(403, '无报价权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    const b = ctx.body || {};
    if (!isValidDate(b.valid_until)) throw new HttpError(400, '请填写新有效期');
    ctx.db.prepare('UPDATE sale_quote SET valid_until=? WHERE id=?').run(b.valid_until, q.id);
    ctx.audit('renew_sale_quote', 'sale_quote', q.id, { quote_no: q.quote_no, valid_until: b.valid_until });
    return { id: q.id, valid_until: b.valid_until };
  });

  // 一键转订单或结算单（报价单任何情况都不送财务）
  router.post('/api/sale/quotes/:id/convert', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_quote') && !caps.has('sale_order') && !caps.has('sale_invoice')) throw new HttpError(403, '无转单权限');
    const q = load(ctx.db, company.id, 'sale_quote', ctx.params.id, '报价单');
    if (!['sent', 'accepted'].includes(q.status)) throw new HttpError(400, '报价单需审批通过（sent）或客户接受（accepted）后才能转单');
    if (q.valid_until && q.valid_until < today()) throw new HttpError(400, '报价单已过期，请续期或重新报价');
    const b = ctx.body || {};
    const to = b.to === 'invoice' ? 'invoice' : 'order';
    const items = safeJson(q.items);
    if (!items.length) throw new HttpError(400, '报价单没有明细');
    if (to === 'invoice') {
      const no = seq(ctx.db, company.id, 'sale_invoice', 'invoice_no', 'SI', ymOf(today()));
      const info = ctx.db.prepare(
        `INSERT INTO sale_invoice(company_id, invoice_no, customer_id, project_id, department_id, salesperson_id, invoice_date, voucher_date, due_date, tax_included, untaxed_amount, tax_amount, total_amount, item_no, status, items, remark, created_by)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(company.id, no, q.customer_id, q.project_id, q.department_id, q.salesperson_id, today(), today(), null,
        q.tax_included, q.untaxed_amount, q.tax_amount, q.total_amount, no, 'draft', JSON.stringify(items), `由报价单 ${q.quote_no} 转单`, ctx.user.id);
      ctx.db.prepare("UPDATE sale_quote SET status='closed' WHERE id=?").run(q.id);
      ctx.audit('convert_sale_quote', 'sale_invoice', Number(info.lastInsertRowid), { from: q.quote_no });
      return { id: Number(info.lastInsertRowid), invoice_no: no };
    }
    const no = seq(ctx.db, company.id, 'sale_order', 'order_no', 'SO', ymOf(today()));
    const info = ctx.db.prepare(
      `INSERT INTO sale_order(company_id, order_no, quote_id, customer_id, project_id, department_id, salesperson_id, order_date, delivery_date, tax_included, untaxed_amount, tax_amount, total_amount, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, no, q.id, q.customer_id, q.project_id, q.department_id, q.salesperson_id, today(), b.delivery_date || null,
      q.tax_included, q.untaxed_amount, q.tax_amount, q.total_amount, 'draft', JSON.stringify(items), b.remark || `由报价单 ${q.quote_no} 转单`, ctx.user.id);
    ctx.db.prepare("UPDATE sale_quote SET status='closed' WHERE id=?").run(q.id);
    ctx.audit('convert_sale_quote', 'sale_order', Number(info.lastInsertRowid), { from: q.quote_no });
    return { id: Number(info.lastInsertRowid), order_no: no };
  });

  // ============ 销售订单 ============
  router.get('/api/sale/orders', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT o.*, p.name AS customer_name FROM sale_order o LEFT JOIN party p ON p.id=o.customer_id WHERE o.company_id=?`;
    const args = [company.id];
    if (q.status) { sql += ' AND o.status=?'; args.push(q.status); }
    if (q.customer_id) { sql += ' AND o.customer_id=?'; args.push(Number(q.customer_id)); }
    sql += ' ORDER BY o.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { orders: rows };
  });

  router.post('/api/sale/orders', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_order')) throw new HttpError(403, '无订单权限');
    const b = ctx.body || {};
    requireCustomer(ctx.db, company.id, b.customer_id);
    if (!isValidDate(b.order_date)) throw new HttpError(400, '请填写下单日期');
    const computed = computeItems(ctx.db, company.id, b.items, b.tax_included ? 1 : 0);
    const orderNo = seq(ctx.db, company.id, 'sale_order', 'order_no', 'SO', ymOf(b.order_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_order(company_id, order_no, quote_id, customer_id, project_id, department_id, salesperson_id, contract_no, payment_terms, order_date, delivery_date, tax_included, untaxed_amount, tax_amount, total_amount, payment_schedule, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, orderNo, b.quote_id || null, b.customer_id, b.project_id || null, b.department_id || null, b.salesperson_id || ctx.user.id,
      b.contract_no || null, b.payment_terms || null, b.order_date, b.delivery_date || null, b.tax_included ? 1 : 0,
      computed.untaxed_amount, computed.tax_amount, computed.total_amount, JSON.stringify(b.payment_schedule || []), 'draft', JSON.stringify(computed.items), b.remark || null, ctx.user.id);
    ctx.audit('create_sale_order', 'sale_order', Number(info.lastInsertRowid), { order_no: orderNo });
    const cw = creditWarning(ctx.db, company.id, b.customer_id, computed.total_amount);
    return { id: Number(info.lastInsertRowid), order_no: orderNo, credit_warning: cw };
  });

  router.get('/api/sale/orders/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const o = load(ctx.db, company.id, 'sale_order', ctx.params.id, '销售订单');
    return { order: { ...o, items: safeJson(o.items) } };
  });

  router.put('/api/sale/orders/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_order')) throw new HttpError(403, '无订单权限');
    const o = load(ctx.db, company.id, 'sale_order', ctx.params.id, '销售订单');
    if (o.status !== 'draft') throw new HttpError(400, '订单已确认锁定，不能修改');
    const b = ctx.body || {};
    const computed = computeItems(ctx.db, company.id, b.items !== undefined ? b.items : safeJson(o.items), (b.tax_included !== undefined ? b.tax_included : o.tax_included) ? 1 : 0);
    ctx.db.prepare(
      `UPDATE sale_order SET customer_id=?, project_id=?, department_id=?, contract_no=?, payment_terms=?, delivery_date=?, tax_included=?, untaxed_amount=?, tax_amount=?, total_amount=?, items=?, remark=? WHERE id=?`
    ).run(b.customer_id !== undefined ? b.customer_id : o.customer_id, b.project_id !== undefined ? b.project_id : o.project_id,
      b.department_id !== undefined ? b.department_id : o.department_id, b.contract_no !== undefined ? b.contract_no : o.contract_no,
      b.payment_terms !== undefined ? b.payment_terms : o.payment_terms, b.delivery_date !== undefined ? b.delivery_date : o.delivery_date,
      b.tax_included !== undefined ? (b.tax_included ? 1 : 0) : o.tax_included, computed.untaxed_amount, computed.tax_amount, computed.total_amount,
      JSON.stringify(computed.items), b.remark !== undefined ? b.remark : o.remark, o.id);
    ctx.audit('update_sale_order', 'sale_order', o.id, {});
    return { id: o.id };
  });

  // 提交审批（草稿 → 已提交）
  router.post('/api/sale/orders/:id/submit', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_order')) throw new HttpError(403, '无订单权限');
    const o = load(ctx.db, company.id, 'sale_order', ctx.params.id, '销售订单');
    if (o.status !== 'draft') throw new HttpError(400, '只有草稿可以提交');
    if (!o.customer_id) throw new HttpError(400, '请先选择客户');
    if (!safeJson(o.items).length) throw new HttpError(400, '订单没有明细');
    if (!(round2(o.total_amount) > 0)) throw new HttpError(400, '价税合计必须大于 0');
    ctx.db.prepare("UPDATE sale_order SET status='submitted', submitted_by=? WHERE id=?").run(ctx.user.id, o.id);
    ctx.audit('submit_sale_order', 'sale_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'submitted' };
  });
  // 审批确认（已提交 → 已确认，拦截自审）
  router.post('/api/sale/orders/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_approve')) throw new HttpError(403, '无销售审批权限');
    const o = load(ctx.db, company.id, 'sale_order', ctx.params.id, '销售订单');
    if (o.status !== 'submitted') throw new HttpError(400, '只有已提交的订单可以审批');
    if (o.submitted_by === ctx.user.id) throw new HttpError(400, '不能审批自己提交的订单');
    ctx.db.prepare("UPDATE sale_order SET status='confirmed', confirmed_by=?, confirmed_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, o.id);
    ctx.audit('approve_sale_order', 'sale_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'confirmed' };
  });
  // 撤回至草稿（已提交 → 草稿，供修改）
  router.post('/api/sale/orders/:id/withdraw', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_order')) throw new HttpError(403, '无订单权限');
    const o = load(ctx.db, company.id, 'sale_order', ctx.params.id, '销售订单');
    if (o.status !== 'submitted') throw new HttpError(400, '只有已提交的订单可以撤回');
    if (o.submitted_by !== ctx.user.id && !ctx.caps().has('sale_approve')) throw new HttpError(403, '只能撤回本人提交的订单');
    ctx.db.prepare("UPDATE sale_order SET status='draft', submitted_by=NULL WHERE id=?").run(o.id);
    ctx.audit('withdraw_sale_order', 'sale_order', o.id, { order_no: o.order_no });
    return { id: o.id, status: 'draft' };
  });

  // ============ 交付/验收单 ============
  router.get('/api/sale/deliveries', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT d.*, o.order_no,
      (SELECT i.id FROM sale_invoice i WHERE i.delivery_id=d.id AND i.company_id=d.company_id LIMIT 1) AS invoice_id,
      (SELECT i.invoice_no FROM sale_invoice i WHERE i.delivery_id=d.id AND i.company_id=d.company_id LIMIT 1) AS invoice_no
      FROM sale_delivery d LEFT JOIN sale_order o ON o.id=d.order_id WHERE d.company_id=?`;
    const args = [company.id];
    if (q.order_id) { sql += ' AND d.order_id=?'; args.push(Number(q.order_id)); }
    sql += ' ORDER BY d.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { deliveries: rows };
  });

  router.post('/api/sale/deliveries', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_order')) throw new HttpError(403, '无交付登记权限');
    const b = ctx.body || {};
    if (!b.order_id) throw new HttpError(400, '请选择关联销售订单');
    const order = load(ctx.db, company.id, 'sale_order', b.order_id, '销售订单');
    if (!isValidDate(b.delivery_date)) throw new HttpError(400, '请填写交付日期');
    const deliveryNo = seq(ctx.db, company.id, 'sale_delivery', 'delivery_no', 'DN', ymOf(b.delivery_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_delivery(company_id, order_id, delivery_no, delivery_date, delivery_type, quantity, amount, accepted, tracking_no, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, order.id, deliveryNo, b.delivery_date, b.delivery_type || 'service_accept', round2(b.quantity || 0),
      round2(b.amount || 0), b.accepted ? 1 : 0, b.tracking_no || null, JSON.stringify(b.items || []), b.remark || null, ctx.user.id);
    if (b.accepted && ['draft', 'confirmed'].includes(order.status)) {
      ctx.db.prepare("UPDATE sale_order SET status='delivered' WHERE id=?").run(order.id);
    }
    ctx.audit('create_sale_delivery', 'sale_delivery', Number(info.lastInsertRowid), { delivery_no: deliveryNo });
    return { id: Number(info.lastInsertRowid), delivery_no: deliveryNo };
  });

  // 验收下推结算单
  router.post('/api/sale/deliveries/:id/to-invoice', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无结算单权限');
    const d = load(ctx.db, company.id, 'sale_delivery', ctx.params.id, '交付单');
    // 幂等：同一交付单只允许生成一张结算单，重复下推直接返回已生成的结算单
    const existing = ctx.db.prepare('SELECT * FROM sale_invoice WHERE company_id=? AND delivery_id=? LIMIT 1').get(company.id, d.id);
    if (existing) return { id: existing.id, invoice_no: existing.invoice_no, duplicate: true };
    const order = load(ctx.db, company.id, 'sale_order', d.order_id, '销售订单');
    const items = safeJson(d.items);
    const src = items.length ? items : safeJson(order.items);
    const computed = computeItems(ctx.db, company.id, src, order.tax_included ? 1 : 0);
    const no = seq(ctx.db, company.id, 'sale_invoice', 'invoice_no', 'SI', ymOf(d.delivery_date || today()));
    const info = ctx.db.prepare(
      `INSERT INTO sale_invoice(company_id, invoice_no, order_id, delivery_id, customer_id, project_id, department_id, salesperson_id, invoice_date, voucher_date, due_date, tax_included, untaxed_amount, tax_amount, total_amount, item_no, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, no, order.id, d.id, order.customer_id, order.project_id, order.department_id, order.salesperson_id,
      d.delivery_date || today(), d.delivery_date || today(), null, order.tax_included, computed.untaxed_amount, computed.tax_amount,
      computed.total_amount, no, 'draft', JSON.stringify(computed.items), `由交付单 ${d.delivery_no} 下推`, ctx.user.id);
    ctx.audit('delivery_to_invoice', 'sale_invoice', Number(info.lastInsertRowid), { from: d.delivery_no });
    return { id: Number(info.lastInsertRowid), invoice_no: no };
  });

  // ============ 销售结算单 ============
  router.get('/api/sale/invoices', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT i.*, p.name AS customer_name, v.status AS voucher_status, v.voucher_no, v.temp_no, bs.status AS fin_status
       FROM sale_invoice i LEFT JOIN party p ON p.id=i.customer_id LEFT JOIN voucher v ON v.id=i.voucher_id
       LEFT JOIN business_source bs ON bs.id=i.business_source_id WHERE i.company_id=?`;
    const args = [company.id];
    if (q.status) { sql += ' AND i.status=?'; args.push(q.status); }
    if (q.customer_id) { sql += ' AND i.customer_id=?'; args.push(Number(q.customer_id)); }
    sql += ' ORDER BY i.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => {
      const inv = refreshInvoiceStatus(ctx.db, company.id, r);
      inv.items = safeJson(inv.items);
      inv.overdue = !!(inv.due_date && inv.status !== 'paid' && inv.status !== 'voided' && inv.due_date < today());
      return inv;
    });
    return { invoices: rows };
  });

  router.post('/api/sale/invoices', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无结算单权限');
    const b = ctx.body || {};
    requireCustomer(ctx.db, company.id, b.customer_id);
    if (!isValidDate(b.invoice_date)) throw new HttpError(400, '请填写业务日期');
    if (!b.voucher_date) throw new HttpError(400, '请填写建议会计日期');
    if (!isValidDate(b.voucher_date)) throw new HttpError(400, '会计日期格式错误');
    if (b.order_id) load(ctx.db, company.id, 'sale_order', b.order_id, '销售订单');
    if (b.delivery_id) load(ctx.db, company.id, 'sale_delivery', b.delivery_id, '交付单');
    const computed = computeItems(ctx.db, company.id, b.items, b.tax_included ? 1 : 0);
    const dueDate = b.due_date || autoDueDate(ctx.db, company.id, b.customer_id, b.invoice_date);
    const no = seq(ctx.db, company.id, 'sale_invoice', 'invoice_no', 'SI', ymOf(b.invoice_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_invoice(company_id, invoice_no, order_id, delivery_id, customer_id, project_id, department_id, salesperson_id, invoice_date, voucher_date, due_date, tax_included, untaxed_amount, tax_amount, total_amount, discount_amount, shipping_address, item_no, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, no, b.order_id || null, b.delivery_id || null, b.customer_id, b.project_id || null, b.department_id || null,
      b.salesperson_id || ctx.user.id, b.invoice_date, b.voucher_date, dueDate, b.tax_included ? 1 : 0,
      computed.untaxed_amount, computed.tax_amount, computed.total_amount, computed.discount_amount, b.shipping_address || null, no, 'draft', JSON.stringify(computed.items), b.remark || null, ctx.user.id);
    ctx.audit('create_sale_invoice', 'sale_invoice', Number(info.lastInsertRowid), { invoice_no: no });
    const cw = creditWarning(ctx.db, company.id, b.customer_id, computed.total_amount);
    return { id: Number(info.lastInsertRowid), invoice_no: no, due_date: dueDate, credit_warning: cw };
  });

  router.get('/api/sale/invoices/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const i = load(ctx.db, company.id, 'sale_invoice', ctx.params.id, '结算单');
    const inv = refreshInvoiceStatus(ctx.db, company.id, i);
    inv.items = safeJson(inv.items);
    inv.overdue = !!(inv.due_date && inv.status !== 'paid' && inv.status !== 'voided' && inv.due_date < today());
    return { invoice: inv };
  });

  router.put('/api/sale/invoices/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无结算单权限');
    const i = load(ctx.db, company.id, 'sale_invoice', ctx.params.id, '结算单');
    assertNotPosted(ctx.db, i);
    if (i.is_opening) throw new HttpError(400, '期初补录单不能修改');
    if (i.status === 'voided') throw new HttpError(400, '已作废结算单不能修改');
    const b = ctx.body || {};
    const computed = computeItems(ctx.db, company.id, b.items !== undefined ? b.items : safeJson(i.items), (b.tax_included !== undefined ? b.tax_included : i.tax_included) ? 1 : 0);
    ctx.db.prepare(
      `UPDATE sale_invoice SET customer_id=?, project_id=?, department_id=?, invoice_date=?, voucher_date=?, due_date=?, tax_included=?, untaxed_amount=?, tax_amount=?, total_amount=?, discount_amount=?, shipping_address=?, items=?, remark=? WHERE id=?`
    ).run(b.customer_id !== undefined ? b.customer_id : i.customer_id, b.project_id !== undefined ? b.project_id : i.project_id,
      b.department_id !== undefined ? b.department_id : i.department_id, b.invoice_date !== undefined ? b.invoice_date : i.invoice_date,
      b.voucher_date !== undefined ? b.voucher_date : i.voucher_date, b.due_date !== undefined ? b.due_date : i.due_date,
      b.tax_included !== undefined ? (b.tax_included ? 1 : 0) : i.tax_included, computed.untaxed_amount, computed.tax_amount, computed.total_amount,
      computed.discount_amount, b.shipping_address !== undefined ? b.shipping_address : i.shipping_address,
      JSON.stringify(computed.items), b.remark !== undefined ? b.remark : i.remark, i.id);
    ctx.audit('update_sale_invoice', 'sale_invoice', i.id, {});
    return { id: i.id };
  });

  router.delete('/api/sale/invoices/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无结算单权限');
    const i = load(ctx.db, company.id, 'sale_invoice', ctx.params.id, '结算单');
    assertNotPosted(ctx.db, i);
    if (i.is_opening) throw new HttpError(400, '期初补录单不能删除');
    if (i.status !== 'draft') throw new HttpError(400, '结算单已确认，不能删除；可作废');
    ctx.db.prepare('DELETE FROM sale_invoice WHERE id=?').run(i.id);
    ctx.audit('delete_sale_invoice', 'sale_invoice', i.id, { invoice_no: i.invoice_no });
    return { deleted: true };
  });

  // 期初未结应收补录（is_opening=1，后端硬性禁止推送凭证）
  router.post('/api/sale/invoices/opening', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无结算单权限');
    const b = ctx.body || {};
    requireCustomer(ctx.db, company.id, b.customer_id);
    if (!b.opening_balance_id) throw new HttpError(400, '请关联财务期初明细');
    const ob = ctx.db.prepare('SELECT * FROM opening_balance WHERE id=? AND company_id=? AND kind=?').get(b.opening_balance_id, company.id, 'detail');
    if (!ob) throw new HttpError(404, '期初明细不存在');
    const bound = ctx.db.prepare('SELECT 1 FROM sale_invoice WHERE company_id=? AND opening_balance_id=? AND is_opening=1').get(company.id, ob.id);
    if (bound) throw new HttpError(400, '该期初明细已绑定期初补录单');
    const amount = round2(b.total_amount || b.amount || 0);
    if (!(amount > 0)) throw new HttpError(400, '期初未结金额必须为正数');
    const no = seqPlain(ctx.db, company.id, 'sale_invoice', 'invoice_no', 'SI-OPEN');
    const info = ctx.db.prepare(
      `INSERT INTO sale_invoice(company_id, invoice_no, customer_id, project_id, invoice_date, voucher_date, due_date, untaxed_amount, tax_amount, total_amount, item_no, is_opening, opening_balance_id, status, items, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,'confirmed','[]',?,?)`
    ).run(company.id, no, b.customer_id, b.project_id || null, b.invoice_date || today(), b.invoice_date || today(), b.due_date || null,
      amount, 0, amount, no, ob.id, b.remark || '期初未结应收补录', ctx.user.id);
    ctx.audit('create_sale_opening_invoice', 'sale_invoice', Number(info.lastInsertRowid), { invoice_no: no });
    return { id: Number(info.lastInsertRowid), invoice_no: no };
  });

  // 确认并送财务（生成草稿凭证 + business_source）
  router.post('/api/sale/invoices/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_invoice')) throw new HttpError(403, '无推财务权限');
    const inv = load(ctx.db, company.id, 'sale_invoice', ctx.params.id, '结算单');
    if (inv.is_opening) throw new HttpError(400, '期初补录单禁止推送凭证（仅用于后续回款核销）');
    assertNotPosted(ctx.db, inv);
    if (inv.status === 'voided') throw new HttpError(400, '已作废结算单不能推送');
    const items = safeJson(inv.items);
    if (!items.length) throw new HttpError(400, '结算单没有明细');
    const mapping = getMapping(ctx.db, company.id);
    const ar = requireAccount(ctx.db, company.id, mapping.ar_account_id, '1122', '应收账款');
    const income = requireAccount(ctx.db, company.id, mapping.income_account_id, '6001', '主营业务收入');
    const vatTotal = round2(items.reduce((s, l) => s + (l.tax_amount || 0), 0));
    const vat = vatTotal > 0.005 ? requireAccount(ctx.db, company.id, mapping.vat_output_account_id, '222103', '销项税额') : null;

    const lines = [];
    lines.push({
      direction: 'debit', account_id: ar.id, amount: inv.total_amount,
      aux_party_id: inv.customer_id, aux_project_id: inv.project_id, aux_department_id: inv.department_id,
      item_no: inv.invoice_no, occur_date: inv.invoice_date, due_date: inv.due_date,
      tax_base_amount: inv.untaxed_amount, tax_amount: inv.tax_amount,
    });
    // 按税率分组生成收入/税额行（0 税率不生成空税行）
    const groups = new Map();
    for (const l of items) {
      const k = l.tax_rate_id != null ? `id:${l.tax_rate_id}` : `r:${l.tax_rate || 0}`;
      const g = groups.get(k) || { tax_rate_id: l.tax_rate_id || null, tax_rate_name: l.tax_rate_name || null, tax_rate: l.tax_rate || 0, untaxed: 0, tax: 0 };
      g.untaxed = round2(g.untaxed + (l.untaxed_amount || 0));
      g.tax = round2(g.tax + (l.tax_amount || 0));
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      lines.push({
        direction: 'credit', account_id: income.id, amount: g.untaxed,
        aux_party_id: inv.customer_id, aux_project_id: inv.project_id,
        tax_rate_id: g.tax_rate_id, tax_rate_name: g.tax_rate_name, tax_rate: g.tax_rate,
        tax_base_amount: g.untaxed, tax_amount: g.tax,
      });
      if (g.tax > 0.005 && vat) {
        lines.push({
          direction: 'credit', account_id: vat.id, amount: g.tax,
          tax_rate_id: g.tax_rate_id, tax_rate_name: g.tax_rate_name, tax_rate: g.tax_rate,
          tax_base_amount: g.untaxed, tax_amount: g.tax,
        });
      }
    }

    const res = submitBusinessVoucher(ctx, {
      module: 'sale', biz_no: inv.invoice_no, voucher_date: inv.voucher_date, business_date: inv.invoice_date,
      summary: `销售结算单 ${inv.invoice_no}`, biz_detail: inv.remark || `销售结算单 ${inv.invoice_no}`, lines,
    }, { capability: 'sale_invoice' });
    // 首次推送落库关联；幂等命中（duplicate）时按 business_source 回填关联
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='sale' AND biz_no=?").get(company.id, inv.invoice_no);
    if (bs) {
      ctx.db.prepare('UPDATE sale_invoice SET voucher_id=?, business_source_id=?, status=? WHERE id=?')
        .run(bs.voucher_id, bs.id, inv.status === 'draft' ? 'confirmed' : inv.status, inv.id);
    }
    ctx.audit('push_sale_invoice', 'sale_invoice', inv.id, { invoice_no: inv.invoice_no, voucher_id: bs?.voucher_id || res.voucher_id });
    return { ...res, invoice_id: inv.id, invoice_no: inv.invoice_no };
  });

  // ============ 销售收款/预收/退款 ============
  router.get('/api/sale/receipts', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT r.*, p.name AS customer_name, ba.name AS bank_name, v.status AS voucher_status, v.voucher_no
       FROM sale_receipt r LEFT JOIN party p ON p.id=r.customer_id LEFT JOIN bank_account ba ON ba.id=r.bank_account_id
       LEFT JOIN voucher v ON v.id=r.voucher_id WHERE r.company_id=?`;
    const args = [company.id];
    if (q.receipt_type) { sql += ' AND r.receipt_type=?'; args.push(q.receipt_type); }
    if (q.customer_id) { sql += ' AND r.customer_id=?'; args.push(Number(q.customer_id)); }
    sql += ' ORDER BY r.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => ({ ...r, allocations: safeJson(r.allocations) }));
    return { receipts: rows };
  });

  router.post('/api/sale/receipts', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_receipt')) throw new HttpError(403, '无收款登记权限');
    const b = ctx.body || {};
    requireCustomer(ctx.db, company.id, b.customer_id);
    requireBankAccount(ctx.db, company.id, b.bank_account_id);
    if (!isValidDate(b.receipt_date)) throw new HttpError(400, '请填写收款日期');
    const receiptType = ['receipt', 'advance', 'refund'].includes(b.receipt_type) ? b.receipt_type : 'receipt';
    const amount = round2(b.amount || 0);
    if (!(amount > 0)) throw new HttpError(400, '收款金额必须为正数');
    const allocations = Array.isArray(b.allocations) ? b.allocations : [];
    const allocSum = round2(allocations.reduce((s, a) => s + (a.amount || 0), 0));
    if (receiptType === 'receipt' && allocSum > amount + 0.005) throw new HttpError(400, '分配金额超过实收金额');
    if (receiptType === 'receipt' && !allocations.length) throw new HttpError(400, '收款单需勾选结清的结算单');
    const prefix = receiptType === 'refund' ? 'RF' : 'SR';
    const no = seq(ctx.db, company.id, 'sale_receipt', 'receipt_no', prefix, ymOf(b.receipt_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_receipt(company_id, receipt_no, customer_id, order_id, bank_account_id, receipt_type, receipt_date, amount, unallocated_amount, bank_ref_no, allocations, status, remark, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, no, b.customer_id, b.order_id || null, b.bank_account_id, receiptType, b.receipt_date, amount,
      round2(amount - allocSum), b.bank_ref_no || null, JSON.stringify(allocations), 'draft', b.remark || null, ctx.user.id);
    ctx.audit('create_sale_receipt', 'sale_receipt', Number(info.lastInsertRowid), { receipt_no: no });
    return { id: Number(info.lastInsertRowid), receipt_no: no };
  });

  // 收款/预收/退款推送凭证
  router.post('/api/sale/receipts/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_receipt')) throw new HttpError(403, '无收款推送权限');
    const r = load(ctx.db, company.id, 'sale_receipt', ctx.params.id, '收款单');
    if (r.status === 'voided') throw new HttpError(400, '已作废收款单不能推送');
    if (r.voucher_id) {
      const v = ctx.db.prepare('SELECT status FROM voucher WHERE id=?').get(r.voucher_id);
      if (v && v.status === 'posted') throw new HttpError(400, '该收款单财务已记账，不能重复推送');
    }
    const bank = requireBankAccount(ctx.db, company.id, r.bank_account_id);
    const mapping = getMapping(ctx.db, company.id);
    const lines = [];
    const bankLine = { direction: 'debit', account_id: bank.account_id, amount: r.amount, bank_account_id: bank.id, summary: `收款 ${r.receipt_no}` };
    if (r.receipt_type === 'refund') {
      // 退款：借待退款 / 贷银行
      const refund = requireAccount(ctx.db, company.id, mapping.customer_refund_account_id, '224101', '客户待退款');
      lines.push({ direction: 'debit', account_id: refund.id, amount: r.amount, aux_party_id: r.customer_id });
      lines.push({ direction: 'credit', account_id: bank.account_id, amount: r.amount, bank_account_id: bank.id });
    } else if (r.receipt_type === 'advance') {
      // 预收：借银行 / 贷合同负债（预收），可拆分待转销项税额
      const advance = requireAccount(ctx.db, company.id, mapping.advance_account_id, null, '合同负债/预收账款');
      const vatAmt = round2((ctx.body || {}).vat_amount || 0);
      if (vatAmt > 0.005) {
        const pendingVat = requireAccount(ctx.db, company.id, mapping.pending_vat_account_id, null, '待转销项税额');
        lines.push(bankLine);
        lines.push({ direction: 'credit', account_id: advance.id, amount: round2(r.amount - vatAmt), aux_party_id: r.customer_id });
        lines.push({ direction: 'credit', account_id: pendingVat.id, amount: vatAmt, aux_party_id: r.customer_id });
      } else {
        lines.push(bankLine);
        lines.push({ direction: 'credit', account_id: advance.id, amount: r.amount, aux_party_id: r.customer_id });
      }
    } else {
      // 收款：借银行 / 贷应收（按分配逐笔），超额拆客户待退款
      const ar = requireAccount(ctx.db, company.id, mapping.ar_account_id, '1122', '应收账款');
      const allocs = safeJson(r.allocations);
      lines.push(bankLine);
      for (const a of allocs) {
        const inv = ctx.db.prepare('SELECT * FROM sale_invoice WHERE id=? AND company_id=?').get(a.invoice_id, company.id);
        if (!inv) throw new HttpError(404, `结算单 ${a.invoice_id} 不存在`);
        const amt = round2(a.amount || 0);
        if (amt <= 0) continue;
        lines.push({ direction: 'credit', account_id: ar.id, amount: amt, aux_party_id: r.customer_id, item_no: inv.invoice_no, occur_date: r.receipt_date, due_date: inv.due_date });
      }
      if (r.unallocated_amount > 0.005) {
        const refundAcct = requireAccount(ctx.db, company.id, mapping.customer_refund_account_id, '224101', '客户待退款');
        lines.push({ direction: 'credit', account_id: refundAcct.id, amount: r.unallocated_amount, aux_party_id: r.customer_id });
      }
    }
    const res = submitBusinessVoucher(ctx, {
      module: 'sale', biz_no: r.receipt_no, voucher_date: r.receipt_date, business_date: r.receipt_date,
      summary: `销售${r.receipt_type === 'advance' ? '预收' : r.receipt_type === 'refund' ? '退款' : '收款'} ${r.receipt_no}`,
      biz_detail: r.remark || r.receipt_no, lines,
    }, { capability: 'sale_receipt' });
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='sale' AND biz_no=?").get(company.id, r.receipt_no);
    if (bs) {
      ctx.db.prepare('UPDATE sale_receipt SET voucher_id=?, business_source_id=?, status=? WHERE id=?')
        .run(bs.voucher_id, bs.id, 'confirmed', r.id);
    }
    ctx.audit('push_sale_receipt', 'sale_receipt', r.id, { receipt_no: r.receipt_no, voucher_id: bs?.voucher_id || res.voucher_id });
    return { ...res, receipt_id: r.id, receipt_no: r.receipt_no };
  });

  // 关联已有已记账收款凭证（防重复入账）
  router.post('/api/sale/receipts/:id/link-voucher', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_receipt')) throw new HttpError(403, '无收款权限');
    const r = load(ctx.db, company.id, 'sale_receipt', ctx.params.id, '收款单');
    if (r.voucher_id) throw new HttpError(400, '该收款单已关联凭证');
    const vid = Number((ctx.body || {}).voucher_id);
    if (!vid) throw new HttpError(400, '请指定凭证');
    const v = ctx.db.prepare("SELECT * FROM voucher WHERE id=? AND company_id=? AND status='posted'").get(vid, company.id);
    if (!v) throw new HttpError(400, '凭证不存在或尚未记账');
    const bankLine = ctx.db.prepare("SELECT 1 FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=? AND a.code LIKE '1002%' AND vl.direction='debit' LIMIT 1").get(vid);
    if (!bankLine) throw new HttpError(400, '该凭证不是银行存款收款凭证');
    ctx.db.prepare("UPDATE sale_receipt SET voucher_id=?, status='confirmed' WHERE id=?").run(vid, r.id);
    ctx.audit('link_receipt_voucher', 'sale_receipt', r.id, { receipt_no: r.receipt_no, voucher_id: vid });
    return { linked: true, voucher_id: vid };
  });

  // ============ 红字退货/折让单 ============
  router.get('/api/sale/credit-notes', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT c.*, p.name AS customer_name, i.invoice_no AS orig_invoice_no FROM sale_credit_note c
       LEFT JOIN party p ON p.id=c.customer_id LEFT JOIN sale_invoice i ON i.id=c.orig_invoice_id WHERE c.company_id=?`;
    const args = [company.id];
    if (q.status) { sql += ' AND c.status=?'; args.push(q.status); }
    sql += ' ORDER BY c.id DESC';
    const rows = ctx.db.prepare(sql).all(...args).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { credit_notes: rows };
  });

  router.post('/api/sale/credit-notes', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_credit')) throw new HttpError(403, '无退货折让权限');
    const b = ctx.body || {};
    const orig = load(ctx.db, company.id, 'sale_invoice', b.orig_invoice_id, '原结算单');
    requireCustomer(ctx.db, company.id, b.customer_id || orig.customer_id);
    if (!['return', 'allowance'].includes(b.credit_type)) throw new HttpError(400, '请选择退货或折让');
    if (!isValidDate(b.credit_date)) throw new HttpError(400, '请填写业务日期');
    if (!b.voucher_date) throw new HttpError(400, '请填写建议会计日期');
    const computed = computeItems(ctx.db, company.id, b.items, orig.tax_included ? 1 : 0);
    const no = seq(ctx.db, company.id, 'sale_credit_note', 'credit_no', 'CN', ymOf(b.credit_date));
    const info = ctx.db.prepare(
      `INSERT INTO sale_credit_note(company_id, credit_no, orig_invoice_id, orig_voucher_id, customer_id, project_id, department_id, credit_type, handle_mode, credit_date, voucher_date, untaxed_amount, tax_amount, total_amount, status, items, reason, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, no, orig.id, orig.voucher_id || null, b.customer_id || orig.customer_id, b.project_id || orig.project_id,
      b.department_id || orig.department_id, b.credit_type, b.handle_mode || 'offset_ar', b.credit_date, b.voucher_date,
      computed.untaxed_amount, computed.tax_amount, computed.total_amount, 'draft', JSON.stringify(computed.items), b.reason || null, ctx.user.id);
    ctx.audit('create_sale_credit_note', 'sale_credit_note', Number(info.lastInsertRowid), { credit_no: no });
    return { id: Number(info.lastInsertRowid), credit_no: no };
  });

  // 审批（拦截自己审批自己）
  router.post('/api/sale/credit-notes/:id/approve', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_approve')) throw new HttpError(403, '无销售审批权限');
    const c = load(ctx.db, company.id, 'sale_credit_note', ctx.params.id, '红字单');
    if (c.status !== 'draft') throw new HttpError(400, '当前状态不能审批');
    if (c.created_by === ctx.user.id) throw new HttpError(400, '不能审批自己申请的退货折让单');
    ctx.db.prepare("UPDATE sale_credit_note SET status='approved', approved_by=?, approved_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, c.id);
    ctx.audit('approve_sale_credit_note', 'sale_credit_note', c.id, { credit_no: c.credit_no });
    return { id: c.id, status: 'approved' };
  });

  // 推送红字凭证（is_red=1，绑定 correction_of/reverse_of）
  router.post('/api/sale/credit-notes/:id/push', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('sale_credit')) throw new HttpError(403, '无退货折让推送权限');
    const c = load(ctx.db, company.id, 'sale_credit_note', ctx.params.id, '红字单');
    if (c.status !== 'approved') throw new HttpError(400, '红字单需先审批');
    if (c.voucher_id) throw new HttpError(400, '该红字单已推送');
    const orig = load(ctx.db, company.id, 'sale_invoice', c.orig_invoice_id, '原结算单');
    if (!orig.voucher_id) throw new HttpError(400, '原结算单尚未推送财务');
    const ov = ctx.db.prepare("SELECT * FROM voucher WHERE id=? AND company_id=? AND status='posted'").get(orig.voucher_id, company.id);
    if (!ov) throw new HttpError(400, '原结算单财务尚未记账，不能开红字更正（请退回或作废原单修改）');
    // 累计冲销不超原单金额/数量
    const cum = ctx.db.prepare("SELECT COALESCE(SUM(total_amount),0) a FROM sale_credit_note WHERE company_id=? AND orig_invoice_id=? AND status!='voided'").get(company.id, orig.id);
    if (round2(cum.a) > round2(orig.total_amount) + 0.005) throw new HttpError(400, '累计冲销金额超过原单总金额');
    const origItems = safeJson(orig.items);
    const origQty = sumQtyByItem(origItems);
    const cnRows = ctx.db.prepare("SELECT items FROM sale_credit_note WHERE company_id=? AND orig_invoice_id=? AND status!='voided'").all(company.id, orig.id);
    const cumQty = new Map();
    for (const r of cnRows) {
      const q = sumQtyByItem(safeJson(r.items));
      for (const [k, v] of q) cumQty.set(k, round2((cumQty.get(k) || 0) + v));
    }
    for (const [k, v] of cumQty) {
      const origV = origQty.get(k);
      if (origV == null || v > origV + 0.005) throw new HttpError(400, '累计退货数量超过原单数量');
    }

    const mapping = getMapping(ctx.db, company.id);
    const ar = requireAccount(ctx.db, company.id, mapping.ar_account_id, '1122', '应收账款');
    const income = requireAccount(ctx.db, company.id, mapping.income_account_id, '6001', '主营业务收入');
    const vatTotal = round2(c.tax_amount || 0);
    const vat = vatTotal > 0.005 ? requireAccount(ctx.db, company.id, mapping.vat_output_account_id, '222103', '销项税额') : null;

    const lines = [
      { direction: 'debit', account_id: ar.id, amount: -c.total_amount, aux_party_id: c.customer_id, aux_project_id: c.project_id, item_no: c.credit_no, occur_date: c.credit_date, tax_base_amount: -c.untaxed_amount, tax_amount: -c.tax_amount },
      { direction: 'credit', account_id: income.id, amount: -c.untaxed_amount, aux_party_id: c.customer_id, aux_project_id: c.project_id, tax_base_amount: -c.untaxed_amount, tax_amount: -c.tax_amount },
    ];
    if (vat) lines.push({ direction: 'credit', account_id: vat.id, amount: -c.tax_amount, tax_base_amount: -c.untaxed_amount, tax_amount: -c.tax_amount });

    const res = submitBusinessVoucher(ctx, {
      module: 'sale', biz_no: c.credit_no, voucher_date: c.voucher_date, business_date: c.credit_date,
      is_red: 1, correction_of: ov.id, reverse_of: ov.id,
      summary: `销售退货折让 ${c.credit_no}（冲 ${orig.invoice_no}）`, biz_detail: c.reason || c.credit_no, lines,
    }, { capability: 'sale_credit' });
    const bs = ctx.db.prepare("SELECT * FROM business_source WHERE company_id=? AND module='sale' AND biz_no=?").get(company.id, c.credit_no);
    if (bs) {
      ctx.db.prepare('UPDATE sale_credit_note SET voucher_id=?, business_source_id=?, status=? WHERE id=?')
        .run(bs.voucher_id, bs.id, 'pushed', c.id);
    }
    ctx.audit('push_sale_credit_note', 'sale_credit_note', c.id, { credit_no: c.credit_no, voucher_id: bs?.voucher_id || res.voucher_id });
    return { ...res, credit_note_id: c.id, credit_no: c.credit_no };
  });

  // ============ 周期性销售单 ============
  router.get('/api/sale/recurring', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare('SELECT * FROM sale_recurring_template WHERE company_id=? ORDER BY id').all(company.id).map((t) => ({ ...t, items: safeJson(t.items) }));
    return { templates: rows };
  });

  router.post('/api/sale/recurring', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无权限');
    const b = ctx.body || {};
    if (!b.name) throw new HttpError(400, '请填写模板名称');
    if (!isValidDate(b.start_date)) throw new HttpError(400, '请填写开始日期');
    requireCustomer(ctx.db, company.id, b.customer_id);
    const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(b.frequency) ? b.frequency : 'monthly';
    const info = ctx.db.prepare(
      `INSERT INTO sale_recurring_template(company_id, name, customer_id, project_id, summary, start_date, frequency, interval_count, day_of_month, day_of_week, end_date, max_count, status, items, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, b.name, b.customer_id, b.project_id || null, b.summary || null, b.start_date, frequency,
      Number(b.interval_count) || 1, b.day_of_month !== undefined ? Number(b.day_of_month) : null, b.day_of_week !== undefined ? Number(b.day_of_week) : null,
      b.end_date || null, b.max_count || null, 'active', JSON.stringify(b.items || []), ctx.user.id);
    ctx.audit('create_sale_recurring', 'sale_recurring_template', Number(info.lastInsertRowid), { name: b.name });
    return { id: Number(info.lastInsertRowid) };
  });

  // 计算下次计划日期（支持月末 -1 正确识别二月/大小月）
  function nextOccurrence(afterDate, tpl) {
    const [y, m, d] = afterDate.split('-').map(Number);
    const freq = tpl.frequency || 'monthly';
    const interval = Math.max(1, Number(tpl.interval_count) || 1);
    let ny = y, nm = m, nd = d;
    if (freq === 'daily') { const dt = new Date(y, m - 1, d + interval); ny = dt.getFullYear(); nm = dt.getMonth() + 1; nd = dt.getDate(); }
    else if (freq === 'weekly') { const dt = new Date(y, m - 1, d + interval * 7); ny = dt.getFullYear(); nm = dt.getMonth() + 1; nd = dt.getDate(); }
    else if (freq === 'monthly') {
      const total = y * 12 + (m - 1) + interval; ny = Math.floor(total / 12); nm = (total % 12) + 1;
      const dom = Number(tpl.day_of_month);
      nd = (dom === -1 || !dom) ? new Date(ny, nm, 0).getDate() : Math.min(dom, new Date(ny, nm, 0).getDate());
    } else if (freq === 'yearly') { ny = y + interval; nd = Math.min(d, new Date(ny, m, 0).getDate()); }
    const p = (n) => String(n).padStart(2, '0');
    return `${ny}-${p(nm)}-${p(nd)}`;
  }

  // 运行生成（仅生成 sale_invoice 草稿，按账套+模板+计划日期去重）
  router.post('/api/sale/recurring/:id/run', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_invoice')) throw new HttpError(403, '无权限');
    const tpl = load(ctx.db, company.id, 'sale_recurring_template', ctx.params.id, '周期模板');
    if (tpl.status !== 'active') throw new HttpError(400, '模板已暂停');
    const b = ctx.body || {};
    const todayStr = b.today || today();
    const items = safeJson(tpl.items);
    if (!items.length) throw new HttpError(400, '模板没有明细');
    // 生成到期草稿
    let cursor = tpl.start_date;
    const results = [];
    let guard = 0;
    while (guard++ < 10000 && cursor <= todayStr) {
      if (!(tpl.end_date && cursor > tpl.end_date) && !(tpl.max_count && (tpl.generated_count + results.length) >= tpl.max_count)) {
        const existing = ctx.db.prepare('SELECT * FROM sale_recurring_generation WHERE company_id=? AND template_id=? AND scheduled_date=?').get(company.id, tpl.id, cursor);
        if (existing && existing.status === 'generated') { results.push({ scheduled_date: cursor, status: 'generated', note: '已存在' }); }
        else {
          const computed = computeItems(ctx.db, company.id, items, 0);
          const no = seq(ctx.db, company.id, 'sale_invoice', 'invoice_no', 'SI', ymOf(cursor));
          const info = ctx.db.prepare(
            `INSERT INTO sale_invoice(company_id, invoice_no, customer_id, project_id, invoice_date, voucher_date, due_date, untaxed_amount, tax_amount, total_amount, item_no, status, items, remark, created_by)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
          ).run(company.id, no, tpl.customer_id, tpl.project_id, cursor, cursor, null, computed.untaxed_amount, computed.tax_amount, computed.total_amount,
            no, 'draft', JSON.stringify(computed.items), `${tpl.name}（${cursor}）`, ctx.user.id);
          if (existing) ctx.db.prepare("UPDATE sale_recurring_generation SET invoice_id=?, status='generated', error=NULL WHERE id=?").run(Number(info.lastInsertRowid), existing.id);
          else ctx.db.prepare(`INSERT INTO sale_recurring_generation(company_id, template_id, scheduled_date, invoice_id, status) VALUES(?,?,?,?,?)`).run(company.id, tpl.id, cursor, Number(info.lastInsertRowid), 'generated');
          results.push({ scheduled_date: cursor, status: 'generated', invoice_id: Number(info.lastInsertRowid), invoice_no: no });
        }
      }
      cursor = nextOccurrence(cursor, tpl);
    }
    const gen = ctx.db.prepare('SELECT COUNT(*) c FROM sale_recurring_generation WHERE company_id=? AND template_id=?').get(company.id, tpl.id);
    ctx.db.prepare("UPDATE sale_recurring_template SET last_generated_date=?, generated_count=?, updated_at=datetime('now','localtime') WHERE id=?").run(todayStr, gen.c, tpl.id);
    ctx.audit('run_sale_recurring', 'sale_recurring_template', tpl.id, { results: results.length });
    return { results };
  });

  // ============ 全链路追溯 ============
  router.get('/api/sale/trace', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const invoiceNo = (ctx.query || {}).invoice_no;
    if (!invoiceNo) throw new HttpError(400, '请指定结算单号');
    const inv = ctx.db.prepare('SELECT * FROM sale_invoice WHERE company_id=? AND invoice_no=?').get(company.id, invoiceNo);
    if (!inv) throw new HttpError(404, '结算单不存在');
    const order = inv.order_id ? ctx.db.prepare('SELECT * FROM sale_order WHERE id=?').get(inv.order_id) : null;
    const quote = order && order.quote_id ? ctx.db.prepare('SELECT * FROM sale_quote WHERE id=?').get(order.quote_id) : null;
    const deliveries = ctx.db.prepare('SELECT * FROM sale_delivery WHERE company_id=? AND order_id=? ORDER BY id').all(company.id, inv.order_id || -1);
    const bs = inv.business_source_id ? ctx.db.prepare('SELECT * FROM business_source WHERE id=?').get(inv.business_source_id)
      : (inv.voucher_id ? ctx.db.prepare('SELECT * FROM business_source WHERE voucher_id=?').get(inv.voucher_id) : null);
    let voucher = null, lines = [], settles = [], bankMatches = [];
    if (bs && bs.voucher_id) {
      voucher = ctx.db.prepare('SELECT * FROM voucher WHERE id=?').get(bs.voucher_id);
      lines = ctx.db.prepare('SELECT vl.*, a.code, a.name FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=? ORDER BY vl.line_no').all(bs.voucher_id);
      const lineIds = lines.map((l) => l.id);
      if (lineIds.length) {
        const ph = lineIds.map(() => '?').join(',');
        settles = ctx.db.prepare(
          `SELECT * FROM settlement WHERE company_id=? AND ((src_type='line' AND src_id IN (${ph})) OR (pay_type='line' AND pay_id IN (${ph}))) ORDER BY id`
        ).all(company.id, ...lineIds, ...lineIds);
        bankMatches = ctx.db.prepare(`SELECT * FROM bank_match WHERE company_id=? AND voucher_line_id IN (${ph}) ORDER BY id`).all(company.id, ...lineIds);
      }
    }
    return { invoice: { ...inv, items: safeJson(inv.items) }, order: order ? { ...order, items: safeJson(order.items) } : null, quote: quote ? { ...quote, items: safeJson(quote.items) } : null, deliveries: deliveries.map((d) => ({ ...d, items: safeJson(d.items) })), business_source: bs, voucher, lines, settlements: settles, bank_matches: bankMatches };
  });

  // ============ 业财对账 ============
  router.get('/api/sale/reconcile', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view') && !ctx.caps().has('sale_invoice')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    const asOf = q.as_of || today();
    const mapping = getMapping(ctx.db, company.id);
    const ar = requireAccount(ctx.db, company.id, mapping.ar_account_id, '1122', '应收账款');
    // 财务侧：复用 receivable.js（src_type 为 'line'，期初为 'opening'）
    const { items, offsets } = extractDocs(ctx.db, company.id, ar, { asOfDate: asOf });
    const sets = settlements(ctx.db, company.id, ar.id);
    const r = withRemaining(items, offsets, sets);
    const fin = new Map();
    for (const x of r.items) {
      if (!x.party_id) continue;
      fin.set(x.party_id, round2((fin.get(x.party_id) || 0) + x.remaining));
    }
    // 销售侧：期初补录 + 已推送结算单未收部分（含已关联收款）
    const sales = new Map();
    const allocByInvoice = new Map();
    for (const rc of ctx.db.prepare("SELECT * FROM sale_receipt WHERE company_id=? AND status!='voided' AND receipt_type='receipt'").all(company.id)) {
      for (const a of safeJson(rc.allocations)) {
        allocByInvoice.set(Number(a.invoice_id), round2((allocByInvoice.get(Number(a.invoice_id)) || 0) + (a.amount || 0)));
      }
    }
    for (const inv of ctx.db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND status!='voided'").all(company.id)) {
      const allocated = allocByInvoice.get(inv.id) || 0;
      const outstanding = round2(inv.total_amount - allocated);
      if (outstanding > 0.005) sales.set(inv.customer_id, round2((sales.get(inv.customer_id) || 0) + outstanding));
    }
    // 在途单（已推送未记账）
    const inTransit = [];
    for (const inv of ctx.db.prepare("SELECT i.*, bs.status AS fin_status FROM sale_invoice i LEFT JOIN business_source bs ON bs.id=i.business_source_id WHERE i.company_id=? AND i.is_opening=0 AND i.voucher_id IS NOT NULL").all(company.id)) {
      const v = inv.voucher_id ? ctx.db.prepare('SELECT status FROM voucher WHERE id=?').get(inv.voucher_id) : null;
      if (!v || v.status !== 'posted') inTransit.push({ invoice_id: inv.id, invoice_no: inv.invoice_no, customer_id: inv.customer_id, total_amount: inv.total_amount, fin_status: inv.fin_status || v?.status });
    }
    const partyIds = new Set([...fin.keys(), ...sales.keys()]);
    const rows = [];
    for (const pid of partyIds) {
      const p = ctx.db.prepare('SELECT id, code, name FROM party WHERE id=?').get(pid);
      const f = fin.get(pid) || 0, s = sales.get(pid) || 0;
      rows.push({ party_id: pid, party_code: p?.code, party_name: p?.name, sales_outstanding: s, financial_outstanding: f, diff: round2(s - f) });
    }
    rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
    return { as_of: asOf, account: { id: ar.id, code: ar.code, name: ar.name }, rows, in_transit: inTransit };
  });

  // ============ 销售汇总报表 / 仪表盘 / 交接 ============
  router.get('/api/sale/reports', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const spId = (ctx.query || {}).salesperson_id ? Number(ctx.query.salesperson_id) : null;
    const pName = (id) => (id ? (ctx.db.prepare('SELECT name FROM party WHERE id=?').get(id)?.name || '') : '');

    const orders = ctx.db.prepare(`SELECT * FROM sale_order WHERE company_id=? ${spId ? 'AND salesperson_id=?' : ''} ORDER BY id DESC`).all(...(spId ? [company.id, spId] : [company.id]));
    const orderProgress = orders.map((o) => {
      const delivered = round2(ctx.db.prepare('SELECT COALESCE(SUM(amount),0) a FROM sale_delivery WHERE order_id=?').get(o.id).a);
      const invs = ctx.db.prepare('SELECT * FROM sale_invoice WHERE order_id=? AND company_id=?').all(o.id, company.id);
      const invoiced = round2(invs.reduce((s, x) => s + x.total_amount, 0));
      const received = round2(invs.reduce((s, x) => s + postedAllocated(ctx.db, company.id, x.id), 0));
      return { order_no: o.order_no, customer_name: pName(o.customer_id), ordered: o.total_amount, delivered, invoiced, received, status: o.status };
    });

    const byCustomerMap = new Map();
    const addC = (id, key, val) => { const c = byCustomerMap.get(id) || { customer_id: id }; c[key] = round2((c[key] || 0) + val); byCustomerMap.set(id, c); };
    for (const r of ctx.db.prepare('SELECT * FROM sale_quote WHERE company_id=?').all(company.id)) addC(r.customer_id, 'quoted', r.total_amount);
    for (const o of orders) addC(o.customer_id, 'ordered', o.total_amount);
    for (const r of ctx.db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND status!='voided'").all(company.id)) { addC(r.customer_id, 'invoiced', r.total_amount); addC(r.customer_id, 'received', postedAllocated(ctx.db, company.id, r.id)); }
    const byCustomer = [...byCustomerMap.values()].map((c) => ({ ...c, customer_name: pName(c.customer_id), outstanding: round2((c.invoiced || 0) - (c.received || 0)) })).sort((a, b) => (b.outstanding || 0) - (a.outstanding || 0));

    const itemMap = new Map();
    for (const r of ctx.db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND status!='voided'").all(company.id)) {
      for (const l of safeJson(r.items)) {
        const k = l.item_code || l.item_name || '未命名';
        const c = itemMap.get(k) || { item: k, qty: 0, amount: 0 };
        c.qty = round2(c.qty + (l.quantity || 0)); c.amount = round2(c.amount + (l.total_amount || 0)); itemMap.set(k, c);
      }
    }

    const spMap = new Map();
    for (const r of ctx.db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND status!='voided'").all(company.id)) {
      const sp = r.salesperson_id || 0;
      const c = spMap.get(sp) || { salesperson_id: sp, invoiced: 0, received: 0 };
      c.invoiced = round2(c.invoiced + r.total_amount); c.received = round2(c.received + postedAllocated(ctx.db, company.id, r.id)); spMap.set(sp, c);
    }
    const eName = (id) => (id ? (ctx.db.prepare('SELECT name FROM employee WHERE id=?').get(id)?.name || '') : '未指定');
    const bySalesperson = [...spMap.values()].map((c) => ({ ...c, salesperson_name: eName(c.salesperson_id) }));

    const quotes = ctx.db.prepare('SELECT * FROM sale_quote WHERE company_id=? ORDER BY id DESC').all(company.id).map((r) => ({ ...r, items: safeJson(r.items), expired: r.valid_until ? r.valid_until < today() : false }));
    const creditNotes = ctx.db.prepare('SELECT * FROM sale_credit_note WHERE company_id=? ORDER BY id DESC').all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));

    const handover = [];
    if (spId) {
      for (const x of quotes.filter((r) => r.salesperson_id === spId && ['draft', 'submitted', 'sent'].includes(r.status))) handover.push({ type: '未成交报价', no: x.quote_no, amount: x.total_amount });
      for (const x of orders.filter((r) => r.salesperson_id === spId && ['draft', 'confirmed', 'partial_delivered'].includes(r.status))) handover.push({ type: '未交付订单', no: x.order_no, amount: x.total_amount });
      for (const r of ctx.db.prepare("SELECT * FROM sale_invoice WHERE company_id=? AND salesperson_id=? AND status IN ('confirmed','partial_paid')").all(company.id, spId)) handover.push({ type: '未收应收', no: r.invoice_no, amount: round2(r.total_amount - postedAllocated(ctx.db, company.id, r.id)) });
    }

    return { order_progress: orderProgress, by_customer: byCustomer, by_item: [...itemMap.values()], by_salesperson: bySalesperson, quotes, credit_notes: creditNotes, handover };
  });

  router.get('/api/sale/dashboard', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('sale_view')) throw new HttpError(403, '无查看权限');
    const toPush = ctx.db.prepare("SELECT COUNT(*) c, COALESCE(SUM(total_amount),0) a FROM sale_invoice WHERE company_id=? AND is_opening=0 AND voucher_id IS NULL AND status='draft'").get(company.id);
    const pendingQuotes = ctx.db.prepare("SELECT COUNT(*) c FROM sale_quote WHERE company_id=? AND status IN ('submitted','sent')").get(company.id);
    const overdue = ctx.db.prepare("SELECT COUNT(*) c, COALESCE(SUM(total_amount),0) a FROM sale_invoice WHERE company_id=? AND status IN ('confirmed','partial_paid') AND due_date IS NOT NULL AND due_date < ?").get(company.id, today());
    const m = getMapping(ctx.db, company.id);
    const arId = m.ar_account_id || ctx.db.prepare("SELECT id FROM account WHERE company_id=? AND code='1122'").get(company.id)?.id;
    let arOutstanding = 0;
    if (arId) {
      const ar = ctx.db.prepare('SELECT * FROM account WHERE id=?').get(arId);
      const { items, offsets } = extractDocs(ctx.db, company.id, ar, {});
      const r = withRemaining(items, offsets, settlements(ctx.db, company.id, ar.id));
      arOutstanding = round2(r.items.reduce((s, x) => s + x.remaining, 0));
    }
    return { to_push: { count: toPush.c, amount: round2(toPush.a || 0) }, pending_quotes: pendingQuotes.c, overdue: { count: overdue.c, amount: round2(overdue.a || 0) }, ar_outstanding: arOutstanding };
  });

  // 销售单据附件列表（复用 attachment 表，sale_doc_type/sale_doc_id）
  router.get('/api/sale/documents/:type/:id/attachments', (ctx) => {
    const company = ctx.loadCompany();
    const type = ctx.params.type;
    if (!['quote', 'order', 'invoice', 'credit_note', 'receipt'].includes(type)) throw new HttpError(400, '未知单据类型');
    const rows = ctx.db.prepare('SELECT * FROM attachment WHERE company_id=? AND sale_doc_type=? AND sale_doc_id=? ORDER BY id').all(company.id, type, Number(ctx.params.id));
    return { attachments: rows };
  });
}

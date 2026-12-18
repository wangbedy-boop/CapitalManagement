// server/modules/warehouse.js — 仓库档案、库存单据、结存/流水、业财对账
// 铁律：库存变动统一在事务内先写 stock_movement 再更新 stock_balance，严格拦截负库存；不自动结转成本。
import { HttpError, round2, isValidDate, today } from '../util.js';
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

export function register(router) {
  // ============ 仓库档案 ============
  router.get('/api/warehouse', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare('SELECT * FROM warehouse WHERE company_id=? ORDER BY code').all(company.id);
    return { warehouses: rows };
  });

  router.post('/api/warehouse', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_config')) throw new HttpError(403, '无仓库维护权限');
    const b = ctx.body || {};
    if (!b.code || !b.name) throw new HttpError(400, '请填写仓库编码和名称');
    const code = String(b.code).trim();
    const dup = ctx.db.prepare('SELECT 1 FROM warehouse WHERE company_id=? AND code=?').get(company.id, code);
    if (dup) throw new HttpError(400, `仓库编码 ${code} 已存在`);
    const info = ctx.db.prepare('INSERT INTO warehouse(company_id, code, name, address, manager_id, status) VALUES(?,?,?,?,?,?)')
      .run(company.id, code, String(b.name).trim(), b.address || '', b.manager_id || null, b.status === 'disabled' ? 'disabled' : 'active');
    ctx.audit('create_warehouse', 'warehouse', Number(info.lastInsertRowid), { code, name: b.name });
    return { id: Number(info.lastInsertRowid), code };
  });

  router.put('/api/warehouse/:id', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_config')) throw new HttpError(403, '无仓库维护权限');
    const w = load(ctx.db, company.id, 'warehouse', ctx.params.id, '仓库');
    const b = ctx.body || {};
    const sets = [], vals = [];
    if (b.name !== undefined) { sets.push('name=?'); vals.push(String(b.name)); }
    if (b.address !== undefined) { sets.push('address=?'); vals.push(b.address || ''); }
    if (b.manager_id !== undefined) { sets.push('manager_id=?'); vals.push(b.manager_id || null); }
    if (b.status !== undefined && b.status !== w.status) { sets.push('status=?'); vals.push(b.status === 'disabled' ? 'disabled' : 'active'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(w.id);
    ctx.db.prepare(`UPDATE warehouse SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_warehouse', 'warehouse', w.id, { code: w.code });
    return { id: w.id };
  });

  // ============ 库存单据（其他入库/领用出库/调拨/盘点） ============
  router.get('/api/warehouse/stock-entries', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_view')) throw new HttpError(403, '无查看权限');
    const rows = ctx.db.prepare('SELECT * FROM stock_entry WHERE company_id=? ORDER BY id DESC').all(company.id).map((r) => ({ ...r, items: safeJson(r.items) }));
    return { entries: rows };
  });

  router.post('/api/warehouse/stock-entries', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('warehouse_in') && !caps.has('warehouse_out')) throw new HttpError(403, '无仓库操作权限');
    const b = ctx.body || {};
    if (!['material_in', 'material_out', 'transfer', 'stocktake'].includes(b.purpose)) throw new HttpError(400, '请选择库存业务类型');
    if (!isValidDate(b.occur_date)) throw new HttpError(400, '请填写发生日期');
    if (b.purpose === 'transfer') { if (!b.s_warehouse_id || !b.t_warehouse_id) throw new HttpError(400, '调拨需指定出库仓库与入库仓库'); if (Number(b.s_warehouse_id) === Number(b.t_warehouse_id)) throw new HttpError(400, '调拨出库与入库仓库不能相同'); }
    else if (!b.s_warehouse_id) throw new HttpError(400, '请选择仓库');
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) throw new HttpError(400, '库存单据没有明细');
    const no = seq(ctx.db, company.id, 'stock_entry', 'entry_no', 'SE', ymOf(b.occur_date));
    const info = ctx.db.prepare(`INSERT INTO stock_entry(company_id, entry_no, purpose, occur_date, s_warehouse_id, t_warehouse_id, department_id, project_id, ref_no, status, items, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
      .run(company.id, no, b.purpose, b.occur_date, b.s_warehouse_id || null, b.t_warehouse_id || null, b.department_id || null, b.project_id || null, b.ref_no || '', JSON.stringify(items), b.remark || '', ctx.user.id);
    ctx.audit('create_stock_entry', 'stock_entry', Number(info.lastInsertRowid), { entry_no: no, purpose: b.purpose });
    return { id: Number(info.lastInsertRowid), entry_no: no };
  });

  router.post('/api/warehouse/stock-entries/:id/confirm', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('warehouse_in') && !caps.has('warehouse_out')) throw new HttpError(403, '无仓库操作权限');
    const e = load(ctx.db, company.id, 'stock_entry', ctx.params.id, '库存单据');
    if (e.status !== 'draft') throw new HttpError(400, '当前状态不能确认');
    const items = safeJson(e.items);
    const moves = [];
    for (const l of items) {
      const itemId = Number(l.item_id);
      if (!itemId) throw new HttpError(400, '明细缺少物料');
      const qty = round2(Math.abs(Number(l.quantity) || 0));
      if (qty < 0.0005) continue;
      const cost = round2(Number(l.unit_cost) || 0);
      if (e.purpose === 'transfer') {
        moves.push({ warehouse_id: e.s_warehouse_id, item_id: itemId, movement_type: 'out', quantity: qty, unit_cost: cost, ref_type: 'stock_entry', ref_id: e.id, ref_no: e.entry_no, occur_date: e.occur_date });
        moves.push({ warehouse_id: e.t_warehouse_id, item_id: itemId, movement_type: 'in', quantity: qty, unit_cost: cost, ref_type: 'stock_entry', ref_id: e.id, ref_no: e.entry_no, occur_date: e.occur_date });
      } else if (e.purpose === 'material_out') {
        moves.push({ warehouse_id: e.s_warehouse_id, item_id: itemId, movement_type: 'out', quantity: qty, unit_cost: cost, ref_type: 'stock_entry', ref_id: e.id, ref_no: e.entry_no, occur_date: e.occur_date });
      } else if (e.purpose === 'material_in') {
        moves.push({ warehouse_id: e.s_warehouse_id, item_id: itemId, movement_type: 'in', quantity: qty, unit_cost: cost, ref_type: 'stock_entry', ref_id: e.id, ref_no: e.entry_no, occur_date: e.occur_date });
      } else if (e.purpose === 'stocktake') {
        const adj = round2(Number(l.quantity) || 0);
        if (Math.abs(adj) < 0.0005) continue;
        moves.push({ warehouse_id: e.s_warehouse_id, item_id: itemId, movement_type: adj > 0 ? 'in' : 'out', quantity: Math.abs(adj), unit_cost: cost, ref_type: 'stock_entry', ref_id: e.id, ref_no: e.entry_no, occur_date: e.occur_date, remark: '盘点调整' });
      }
    }
    if (!moves.length) throw new HttpError(400, '没有可入账的库存变动');
    ctx.db.exec('BEGIN');
    try {
      applyStockMoves(ctx.db, company.id, moves);
      ctx.db.prepare("UPDATE stock_entry SET status='confirmed', confirmed_by=?, confirmed_at=datetime('now','localtime') WHERE id=?").run(ctx.user.id, e.id);
      ctx.db.exec('COMMIT');
    } catch (err) { ctx.db.exec('ROLLBACK'); throw err; }
    ctx.audit('confirm_stock_entry', 'stock_entry', e.id, { entry_no: e.entry_no, purpose: e.purpose });
    return { id: e.id, status: 'confirmed' };
  });

  // ============ 库存报表 ============
  router.get('/api/warehouse/stock', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT b.*, w.name AS warehouse_name, i.code AS item_code, i.name AS item_name, i.unit
       FROM stock_balance b JOIN warehouse w ON w.id=b.warehouse_id JOIN purchase_item i ON i.id=b.item_id WHERE b.company_id=?`;
    const args = [company.id];
    if (q.warehouse_id) { sql += ' AND b.warehouse_id=?'; args.push(Number(q.warehouse_id)); }
    sql += ' ORDER BY w.code, i.code';
    return { stock: ctx.db.prepare(sql).all(...args) };
  });

  router.get('/api/warehouse/movements', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_view')) throw new HttpError(403, '无查看权限');
    const q = ctx.query || {};
    let sql = `SELECT m.*, w.name AS warehouse_name, i.code AS item_code, i.name AS item_name, i.unit
       FROM stock_movement m JOIN warehouse w ON w.id=m.warehouse_id JOIN purchase_item i ON i.id=m.item_id WHERE m.company_id=?`;
    const args = [company.id];
    if (q.warehouse_id) { sql += ' AND m.warehouse_id=?'; args.push(Number(q.warehouse_id)); }
    if (q.item_id) { sql += ' AND m.item_id=?'; args.push(Number(q.item_id)); }
    sql += ' ORDER BY m.id DESC LIMIT 500';
    return { movements: ctx.db.prepare(sql).all(...args) };
  });

  // 业财对账：库存结存金额 vs 财务存货科目余额
  router.get('/api/warehouse/reconcile', (ctx) => {
    const company = ctx.loadCompany();
    if (!ctx.caps().has('warehouse_view')) throw new HttpError(403, '无查看权限');
    const cfg = ctx.db.prepare('SELECT default_cost_account_id FROM purchase_config WHERE company_id=?').get(company.id) || {};
    const accId = cfg.default_cost_account_id || ctx.db.prepare("SELECT id FROM account WHERE company_id=? AND code='1405'").get(company.id)?.id || null;
    const rows = ctx.db.prepare(`SELECT w.id AS warehouse_id, w.name AS warehouse_name, COALESCE(SUM(b.total_cost),0) AS stock_value
       FROM warehouse w LEFT JOIN stock_balance b ON b.warehouse_id=w.id AND b.company_id=? WHERE w.company_id=? GROUP BY w.id ORDER BY w.code`).all(company.id, company.id);
    const totalStock = round2(rows.reduce((s, r) => s + r.stock_value, 0));
    let accountBalance = null, account = null;
    if (accId) {
      account = ctx.db.prepare('SELECT id, code, name, direction FROM account WHERE id=?').get(accId);
      const lines = ctx.db.prepare(`SELECT COALESCE(SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE -vl.amount END),0) s FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE v.company_id=? AND v.status='posted' AND vl.account_id=?`).get(company.id, accId);
      accountBalance = round2(lines.s);
    }
    return {
      rows: rows.map((r) => ({ ...r, stock_value: round2(r.stock_value) })),
      total_stock_value: totalStock,
      account, account_balance: accountBalance,
      diff: accountBalance == null ? null : round2(totalStock - accountBalance),
      hint: '说明：仓库首版不自动结转成本，库存结存金额与财务存货科目余额存在差异属正常；如需一致，请由财务手工编制存货成本结转凭证。',
    };
  });
}

// server/services/stock.js — 库存流水与结存（先写流水，再更新结存；拦截负库存）
import { HttpError, round2 } from '../util.js';

// 应用库存变动（在调用方事务内执行）
// moves: [{ warehouse_id, item_id, movement_type('in'|'out'), quantity(正数), unit_cost, ref_type, ref_id, ref_no, occur_date, remark }]
export function applyStockMoves(db, companyId, moves) {
  const getBal = db.prepare('SELECT quantity, total_cost FROM stock_balance WHERE company_id=? AND warehouse_id=? AND item_id=?');
  const updBal = db.prepare("UPDATE stock_balance SET quantity=?, total_cost=?, updated_at=datetime('now','localtime') WHERE company_id=? AND warehouse_id=? AND item_id=?");
  const insBal = db.prepare("INSERT INTO stock_balance(company_id, warehouse_id, item_id, quantity, total_cost, updated_at) VALUES(?,?,?,?,?,datetime('now','localtime'))");
  const insMove = db.prepare(`INSERT INTO stock_movement(company_id, warehouse_id, item_id, movement_type, quantity, unit_cost, amount, qty_after, value_after, ref_type, ref_id, ref_no, occur_date, remark) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  for (const m of moves) {
    const qty = round2(Math.abs(Number(m.quantity) || 0));
    if (qty < 0.0005) continue;
    const type = m.movement_type === 'out' ? 'out' : 'in';
    const delta = type === 'out' ? -qty : qty;
    const unitCost = round2(Number(m.unit_cost) || 0);
    const row = getBal.get(companyId, m.warehouse_id, m.item_id);
    const curQty = round2(row?.quantity || 0);
    const curVal = round2(row?.total_cost || 0);
    if (delta < 0 && curQty + delta < -0.0005) {
      throw new HttpError(400, `库存不足：当前结存 ${curQty}，本次出库 ${qty}`);
    }
    const afterQty = round2(curQty + delta);
    const afterVal = round2(curVal + delta * unitCost);
    // 先写流水（含变动后快照）
    insMove.run(companyId, m.warehouse_id, m.item_id, type, qty, unitCost, round2(qty * unitCost), afterQty, afterVal, m.ref_type, m.ref_id, m.ref_no || null, m.occur_date, m.remark || null);
    // 再更新结存
    if (row) updBal.run(afterQty, afterVal, companyId, m.warehouse_id, m.item_id);
    else insBal.run(companyId, m.warehouse_id, m.item_id, afterQty, afterVal);
  }
}

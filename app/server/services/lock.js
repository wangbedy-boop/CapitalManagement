// server/services/lock.js — 交易锁定（按日期锁账）共享校验
import { HttpError } from '../util.js';

// 检查某账套某日期是否可写账。返回 null 表示可操作；
// 否则返回 { rule, message, detail }，说明是哪条规则阻止。
export function checkLocked(db, companyId, dateStr) {
  if (!dateStr) return null;
  // 1. 已结账期间：不可绕过（局部解锁也不能放行）
  const period = dateStr.slice(0, 7);
  const ap = db.prepare('SELECT status FROM accounting_period WHERE company_id=? AND period=?').get(companyId, period);
  if (ap && ap.status === 'closed') {
    return { rule: 'period_closed', message: `期间 ${period} 已结账，不能新增或修改账务` };
  }
  // 2. 交易锁定截止日期（含当天）
  const lock = db.prepare('SELECT * FROM transaction_lock WHERE company_id=?').get(companyId);
  if (lock && dateStr <= lock.lock_date) {
    const unlocks = db.prepare('SELECT * FROM transaction_unlock WHERE company_id=? AND revoked=0').all(companyId);
    const covered = unlocks.some((u) => dateStr >= u.unlock_from && dateStr <= u.unlock_to);
    if (!covered) {
      return { rule: 'locked', message: `账套已锁定至 ${lock.lock_date}（含当天），该日期不能办理账务`, detail: lock };
    }
  }
  return null;
}

// 断言日期可写，否则抛 HttpError
export function assertNotLocked(db, companyId, dateStr) {
  const blocked = checkLocked(db, companyId, dateStr);
  if (blocked) throw new HttpError(400, blocked.message, { rule: blocked.rule });
}

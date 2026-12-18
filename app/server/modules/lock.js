// server/modules/lock.js — 交易锁定（按日期锁账）管理与查询
import { HttpError, isValidDate } from '../util.js';
import { checkLocked } from '../services/lock.js';

export function register(router) {
  // 当前账套的锁定状态与例外
  router.get('/api/lock', (ctx) => {
    const company = ctx.loadCompany();
    const lock = ctx.db.prepare('SELECT * FROM transaction_lock WHERE company_id=?').get(company.id) || null;
    const unlocks = ctx.db.prepare('SELECT * FROM transaction_unlock WHERE company_id=? ORDER BY id').all(company.id);
    return { lock, unlocks };
  });

  // 设置/更新锁定截止日期
  router.post('/api/lock', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close') && !caps.has('manage_users')) throw new HttpError(403, '仅财务负责人可设置锁定');
    const b = ctx.body || {};
    if (!isValidDate(b.lock_date)) throw new HttpError(400, '请填写有效的锁定截止日期');
    const reason = b.reason || '';
    ctx.db.prepare(
      `INSERT INTO transaction_lock(company_id, lock_date, reason, created_by) VALUES(?,?,?,?)
       ON CONFLICT(company_id) DO UPDATE SET lock_date=excluded.lock_date, reason=excluded.reason, created_by=excluded.created_by, created_at=datetime('now','localtime')`
    ).run(company.id, b.lock_date, reason, ctx.user.id);
    ctx.audit('set_transaction_lock', 'transaction_lock', company.id, { lock_date: b.lock_date, reason });
    return { lock_date: b.lock_date };
  });

  // 移除锁定
  router.delete('/api/lock', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close') && !caps.has('manage_users')) throw new HttpError(403, '仅财务负责人可移除锁定');
    ctx.db.prepare('DELETE FROM transaction_lock WHERE company_id=?').run(company.id);
    ctx.audit('remove_transaction_lock', 'transaction_lock', company.id, {});
    return { removed: true };
  });

  // 新增受控解锁（局部例外）
  router.post('/api/lock/unlock', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close') && !caps.has('manage_users')) throw new HttpError(403, '仅财务负责人可开放例外');
    const b = ctx.body || {};
    if (!isValidDate(b.unlock_from) || !isValidDate(b.unlock_to)) throw new HttpError(400, '请填写有效的开放起止日期');
    if (b.unlock_from > b.unlock_to) throw new HttpError(400, '开放起始日期不能晚于结束日期');
    if (!b.reason) throw new HttpError(400, '请填写开放原因');
    const info = ctx.db.prepare(
      `INSERT INTO transaction_unlock(company_id, unlock_from, unlock_to, reason, created_by) VALUES(?,?,?,?,?)`
    ).run(company.id, b.unlock_from, b.unlock_to, b.reason, ctx.user.id);
    ctx.audit('create_transaction_unlock', 'transaction_unlock', Number(info.lastInsertRowid), { from: b.unlock_from, to: b.unlock_to });
    return { id: Number(info.lastInsertRowid) };
  });

  // 撤销受控解锁
  router.post('/api/lock/unlock/:id/revoke', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('close') && !caps.has('manage_users')) throw new HttpError(403, '仅财务负责人可撤销例外');
    const u = ctx.db.prepare('SELECT * FROM transaction_unlock WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!u) throw new HttpError(404, '例外记录不存在');
    if (u.revoked) throw new HttpError(400, '该例外已撤销');
    ctx.db.prepare('UPDATE transaction_unlock SET revoked=1, revoked_by=?, revoked_at=datetime(\'now\',\'localtime\') WHERE id=?').run(ctx.user.id, u.id);
    ctx.audit('revoke_transaction_unlock', 'transaction_unlock', u.id, {});
    return { revoked: true };
  });

  // 查询某日期是否被锁定（供前端提示）
  router.get('/api/lock/check', (ctx) => {
    const company = ctx.loadCompany();
    const date = ctx.query.date;
    if (!date) throw new HttpError(400, '请指定日期');
    const blocked = checkLocked(ctx.db, company.id, date);
    return { date, blocked: blocked ? { rule: blocked.rule, message: blocked.message } : null };
  });
}

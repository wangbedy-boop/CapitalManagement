// server/modules/users.js — 用户与权限管理
import { HttpError } from '../util.js';
import { hashPassword } from '../util.js';
import { getCaps, ROLE_CAPS, ROLE_LABELS, CAPABILITIES, ALL_ROLES, grantCompanyAccess } from '../auth.js';

export function register(router) {
  // 能力清单与角色（供权限界面）
  router.get('/api/capabilities', (ctx) => {
    return {
      capabilities: CAPABILITIES,
      roles: ALL_ROLES.map((r) => ({ key: r, label: ROLE_LABELS[r] || r, default_caps: ROLE_CAPS[r] || [] })),
    };
  });

  // 用户列表（含当前账套的实际能力）
  router.get('/api/user', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('manage_users')) throw new HttpError(403, '无用户管理权限');
    const users = ctx.db.prepare('SELECT * FROM user ORDER BY id').all();
    return {
      users: users.map((u) => {
        const effective = [...getCaps(ctx.db, u, ctx.companyId)];
        return {
          id: u.id, username: u.username, name: u.name, role: u.role,
          role_label: ROLE_LABELS[u.role] || u.role, status: u.status,
          role_caps: ROLE_CAPS[u.role] || [], caps: effective,
        };
      }),
    };
  });

  // 新增用户
  router.post('/api/user', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('manage_users')) throw new HttpError(403, '无用户管理权限');
    const b = ctx.body || {};
    if (!b.username) throw new HttpError(400, '请填写账号');
    if (!b.name) throw new HttpError(400, '请填写姓名');
    if (!b.password) throw new HttpError(400, '请填写初始密码');
    if (!ALL_ROLES.includes(b.role)) throw new HttpError(400, '角色不正确');
    const exists = ctx.db.prepare('SELECT 1 FROM user WHERE username=?').get(String(b.username).trim());
    if (exists) throw new HttpError(400, '账号已存在');
    const info = ctx.db.prepare('INSERT INTO user(username, password_hash, name, role) VALUES(?,?,?,?)')
      .run(String(b.username).trim(), hashPassword(String(b.password)), b.name, b.role);
    const id = Number(info.lastInsertRowid);
    // 授予所有账套访问（权限按角色默认）
    const companies = ctx.db.prepare('SELECT id FROM company').all();
    for (const c of companies) grantCompanyAccess(ctx.db, id, c.id, {});
    ctx.audit('create_user', 'user', id, { username: b.username, name: b.name, role: b.role });
    return { id };
  });

  // 更新用户（姓名/角色/状态）
  router.put('/api/user/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('manage_users')) throw new HttpError(403, '无用户管理权限');
    const u = ctx.db.prepare('SELECT * FROM user WHERE id=?').get(ctx.params.id);
    if (!u) throw new HttpError(404, '用户不存在');
    const b = ctx.body || {};
    if (b.role !== undefined && !ALL_ROLES.includes(b.role)) throw new HttpError(400, '角色不正确');
    // 不能停用自己
    if (b.status === 'disabled' && Number(u.id) === Number(ctx.user.id)) throw new HttpError(400, '不能停用自己的账号');
    const sets = [];
    const vals = [];
    if (b.name !== undefined) { sets.push('name=?'); vals.push(b.name); }
    if (b.role !== undefined && b.role !== u.role) { sets.push('role=?'); vals.push(b.role); }
    if (b.status !== undefined && b.status !== u.status) { sets.push('status=?'); vals.push(b.status === 'active' ? 'active' : 'disabled'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    sets.push("updated_at=datetime('now','localtime')");
    vals.push(u.id);
    ctx.db.prepare(`UPDATE user SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_user', 'user', u.id, { name: b.name, role: b.role, status: b.status });
    return { id: u.id };
  });

  // 重置密码
  router.post('/api/user/:id/password', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('manage_users')) throw new HttpError(403, '无用户管理权限');
    const u = ctx.db.prepare('SELECT * FROM user WHERE id=?').get(ctx.params.id);
    if (!u) throw new HttpError(404, '用户不存在');
    const password = (ctx.body || {}).password;
    if (!password) throw new HttpError(400, '请填写新密码');
    ctx.db.prepare('UPDATE user SET password_hash=? WHERE id=?').run(hashPassword(String(password)), u.id);
    ctx.audit('reset_user_password', 'user', u.id, {});
    return { id: u.id };
  });

  // 设置某用户在当前账套的能力（按"期望实际能力"换算 grant/deny）
  router.put('/api/user/:id/caps', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('manage_users')) throw new HttpError(403, '无用户管理权限');
    const companyId = ctx.companyId;
    if (!companyId) throw new HttpError(400, '请先选择账套');
    const target = ctx.db.prepare('SELECT * FROM user WHERE id=?').get(ctx.params.id);
    if (!target) throw new HttpError(404, '用户不存在');
    const desiredCaps = (ctx.body || {}).caps;
    if (!Array.isArray(desiredCaps)) throw new HttpError(400, '能力参数格式错误');
    const roleDefaults = new Set(ROLE_CAPS[target.role] || []);
    const desired = new Set(desiredCaps);
    // 自我保护：不能移除自己的"用户管理"权限，避免锁死
    if (Number(target.id) === Number(ctx.user.id)) desired.add('manage_users');
    const grant = [...desired].filter((c) => !roleDefaults.has(c));
    const deny = [...roleDefaults].filter((c) => !desired.has(c));
    grantCompanyAccess(ctx.db, target.id, companyId, { grant, deny });
    ctx.audit('set_user_caps', 'user', target.id, { company_id: companyId, grant, deny });
    return { grant, deny };
  });
}

// server/modules/tax.js — 税率档案管理
import { HttpError, round2 } from '../util.js';

export function register(router) {
  // 税率列表
  router.get('/api/tax', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare('SELECT * FROM tax_rate WHERE company_id=? ORDER BY id').all(company.id);
    return { rates: rows };
  });

  // 新增税率
  router.post('/api/tax', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无税率维护权限');
    const b = ctx.body || {};
    if (!b.name) throw new HttpError(400, '请填写税率名称');
    const rate = Number(b.rate);
    if (isNaN(rate) || rate < 0) throw new HttpError(400, '税率格式不正确（如 10% 填 0.10）');
    const exists = ctx.db.prepare('SELECT 1 FROM tax_rate WHERE company_id=? AND name=?').get(company.id, b.name);
    if (exists) throw new HttpError(400, '税率名称已存在');
    const info = ctx.db.prepare(
      `INSERT INTO tax_rate(company_id, name, rate, status, effective_date, created_by) VALUES(?,?,?,?,?,?)`
    ).run(company.id, b.name, round2(rate), b.status === 'disabled' ? 'disabled' : 'active', b.effective_date || null, ctx.user.id);
    ctx.audit('create_tax_rate', 'tax_rate', Number(info.lastInsertRowid), { name: b.name, rate });
    return { id: Number(info.lastInsertRowid) };
  });

  // 更新/启停税率
  router.put('/api/tax/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无税率维护权限');
    const t = ctx.db.prepare('SELECT * FROM tax_rate WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!t) throw new HttpError(404, '税率不存在');
    const b = ctx.body || {};
    const sets = [];
    const vals = [];
    if (b.name !== undefined && b.name !== t.name) { sets.push('name=?'); vals.push(b.name); }
    if (b.rate !== undefined) { sets.push('rate=?'); vals.push(round2(Number(b.rate))); }
    if (b.effective_date !== undefined) { sets.push('effective_date=?'); vals.push(b.effective_date || null); }
    if (b.status !== undefined && b.status !== t.status) { sets.push('status=?'); vals.push(b.status === 'active' ? 'active' : 'disabled'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(t.id);
    ctx.db.prepare(`UPDATE tax_rate SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_tax_rate', 'tax_rate', t.id, { name: b.name, rate: b.rate, status: b.status });
    return { id: t.id };
  });
}

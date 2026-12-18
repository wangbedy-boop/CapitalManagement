// server/modules/auxiliary.js — 辅助资料（往来单位/部门/员工/项目）
import { HttpError } from '../util.js';

const TYPES = {
  party: { table: 'party', label: '往来单位', fields: ['code', 'name', 'is_customer', 'is_supplier', 'contact'] },
  department: { table: 'department', label: '部门', fields: ['code', 'name'] },
  employee: { table: 'employee', label: '员工', fields: ['code', 'name', 'department_id'] },
  project: { table: 'project', label: '项目', fields: ['code', 'name'] },
};

export function register(router) {
  router.get('/api/aux/:type', (ctx) => {
    const company = ctx.loadCompany();
    const def = TYPES[ctx.params.type];
    if (!def) throw new HttpError(404, '未知辅助资料类型');
    let sql = `SELECT * FROM ${def.table} WHERE company_id=? ORDER BY code`;
    const rows = ctx.db.prepare(sql).all(company.id);
    return { items: rows };
  });

  router.post('/api/aux/:type', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无资料维护权限');
    const company = ctx.loadCompany();
    const def = TYPES[ctx.params.type];
    if (!def) throw new HttpError(404, '未知辅助资料类型');
    const b = ctx.body || {};
    // 员工编码自动生成：纯定长流水号 E00001（与组织架构解耦、全生命周期不变）
    let code = b.code;
    if (ctx.params.type === 'employee' && !code) {
      const max = ctx.db.prepare("SELECT MAX(CAST(substr(code, 2) AS INTEGER)) m FROM employee WHERE company_id=? AND code LIKE 'E%'").get(company.id);
      code = 'E' + String((max.m || 0) + 1).padStart(5, '0');
    }
    if (!code) throw new HttpError(400, `请填写${def.label}编码`);
    if (!b.name) throw new HttpError(400, `请填写${def.label}名称`);
    const codeStr = String(code).trim();
    const exists = ctx.db.prepare(`SELECT 1 FROM ${def.table} WHERE company_id=? AND code=?`).get(company.id, codeStr);
    if (exists) throw new HttpError(400, `编码 ${codeStr} 已存在`);
    const fields = def.fields.filter((f) => f !== 'code' && b[f] !== undefined);
    const cols = ['code', ...fields].join(',');
    const placeholders = ['?', ...fields.map(() => '?')].join(',');
    const vals = [codeStr, ...fields.map((f) => (f === 'is_customer' || f === 'is_supplier' ? (b[f] ? 1 : 0) : b[f]))];
    const info = ctx.db.prepare(`INSERT INTO ${def.table}(company_id, ${cols}) VALUES(?,${placeholders})`)
      .run(company.id, ...vals);
    ctx.audit('create_aux', def.table, Number(info.lastInsertRowid), { type: ctx.params.type, code: codeStr, name: b.name });
    return { id: Number(info.lastInsertRowid), code: codeStr };
  });

  router.put('/api/aux/:type/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无资料维护权限');
    const company = ctx.loadCompany();
    const def = TYPES[ctx.params.type];
    if (!def) throw new HttpError(404, '未知辅助资料类型');
    const item = ctx.db.prepare(`SELECT * FROM ${def.table} WHERE id=? AND company_id=?`).get(ctx.params.id, company.id);
    if (!item) throw new HttpError(404, '资料不存在');
    const b = ctx.body || {};
    const sets = [];
    const vals = [];
    for (const f of def.fields) {
      if (b[f] !== undefined && b[f] !== item[f]) {
        sets.push(`${f}=?`);
        vals.push(f === 'is_customer' || f === 'is_supplier' ? (b[f] ? 1 : 0) : b[f]);
      }
    }
    if (b.status !== undefined && b.status !== item.status) { sets.push('status=?'); vals.push(b.status === 'active' ? 'active' : 'disabled'); }
    if (!sets.length) throw new HttpError(400, '无可更新字段');
    vals.push(item.id);
    ctx.db.prepare(`UPDATE ${def.table} SET ${sets.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_aux', def.table, item.id, { type: ctx.params.type, changes: b });
    return { id: item.id };
  });

  router.delete('/api/aux/:type/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无资料维护权限');
    const company = ctx.loadCompany();
    const def = TYPES[ctx.params.type];
    if (!def) throw new HttpError(404, '未知辅助资料类型');
    const item = ctx.db.prepare(`SELECT * FROM ${def.table} WHERE id=? AND company_id=?`).get(ctx.params.id, company.id);
    if (!item) throw new HttpError(404, '资料不存在');
    // 检查是否被引用
    const refs = {
      party: ['opening_balance.aux_party_id', 'voucher_line.aux_party_id'],
      employee: ['opening_balance.aux_employee_id', 'voucher_line.aux_employee_id'],
      department: ['opening_balance.aux_department_id', 'voucher_line.aux_department_id'],
      project: ['opening_balance.aux_project_id', 'voucher_line.aux_project_id'],
    };
    for (const ref of refs[ctx.params.type] || []) {
      const [t, c] = ref.split('.');
      const used = ctx.db.prepare(`SELECT 1 FROM ${t} WHERE ${c}=? LIMIT 1`).get(item.id);
      if (used) throw new HttpError(400, '该资料已被账务引用，不能删除；可停用');
    }
    ctx.db.prepare(`DELETE FROM ${def.table} WHERE id=?`).run(item.id);
    ctx.audit('delete_aux', def.table, item.id, { type: ctx.params.type, code: item.code, name: item.name });
    return { deleted: true };
  });
}

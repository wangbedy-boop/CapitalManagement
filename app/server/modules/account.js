// server/modules/account.js — 会计科目管理
import { HttpError } from '../util.js';

const CATEGORIES = ['资产', '负债', '所有者权益', '成本', '损益'];

export function register(router) {
  // 科目列表（扁平，附树结构信息）
  router.get('/api/account', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT a.*, (SELECT COUNT(*) FROM account c WHERE c.parent_id=a.id) AS child_count
       FROM account a WHERE a.company_id=? ORDER BY a.code`
    ).all(company.id);
    return { accounts: rows };
  });

  // 新增科目
  router.post('/api/account', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无科目维护权限');
    const company = ctx.loadCompany();
    const b = ctx.body || {};
    if (!b.code) throw new HttpError(400, '请填写科目代码');
    if (!b.name) throw new HttpError(400, '请填写科目名称');
    if (!CATEGORIES.includes(b.category)) throw new HttpError(400, '科目类别不正确');
    const direction = b.direction === 'credit' ? 'credit' : 'debit';
    const code = String(b.code).trim();
    const name = String(b.name).trim();

    const exists = ctx.db.prepare('SELECT 1 FROM account WHERE company_id=? AND code=?').get(company.id, code);
    if (exists) throw new HttpError(400, `科目代码 ${code} 已存在`);

    let parentId = null;
    let level = 1;
    if (b.parent_id) {
      const parent = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(b.parent_id, company.id);
      if (!parent) throw new HttpError(400, '上级科目不存在');
      // 防止成为自己的下级
      if (Number(parent.id) === Number(b.id)) throw new HttpError(400, '科目不能成为自己的下级');
      parentId = parent.id;
      level = parent.level + 1;
      // 上级不再作为末级
      ctx.db.prepare('UPDATE account SET is_leaf=0 WHERE id=?').run(parent.id);
    }

    const auxConfig = Array.isArray(b.aux_config) ? b.aux_config : [];
    const info = ctx.db.prepare(
      `INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order)
       VALUES(?,?,?,?,?,?,?,1,1,?,?)`
    ).run(company.id, code, name, parentId, level, b.category, direction, JSON.stringify(auxConfig), b.sort_order || 0);
    ctx.audit('create_account', 'account', Number(info.lastInsertRowid), { code, name });
    return { id: Number(info.lastInsertRowid), account: ctx.db.prepare('SELECT * FROM account WHERE id=?').get(Number(info.lastInsertRowid)) };
  });

  // 更新科目（名称、方向、辅助配置、排序；代码/类别变更需谨慎）
  router.put('/api/account/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无科目维护权限');
    const company = ctx.loadCompany();
    const acc = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!acc) throw new HttpError(404, '科目不存在');
    const b = ctx.body || {};

    if (b.name !== undefined && b.name !== acc.name) {
      // 改名后历史仍可查（历史凭证保存原科目名，见 voucher 冗余）
      ctx.db.prepare('UPDATE account SET name=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?').run(String(b.name).trim(), acc.id);
      ctx.audit('rename_account', 'account', acc.id, { from: acc.name, to: b.name });
    }
    if (b.aux_config !== undefined) {
      // 已有账务或期初的科目，调整辅助核算需谨慎；未使用科目可自由调整
      const used = ctx.db.prepare(
        `SELECT 1 FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE vl.account_id=? AND v.company_id=? LIMIT 1`
      ).get(acc.id, company.id);
      const hasOpening = ctx.db.prepare('SELECT 1 FROM opening_balance WHERE account_id=? LIMIT 1').get(acc.id);
      if (used || hasOpening) throw new HttpError(400, '该科目已有账务或期初余额，调整辅助核算需先说明影响并经负责人确认');
      ctx.db.prepare('UPDATE account SET aux_config=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?').run(JSON.stringify(b.aux_config), acc.id);
      ctx.audit('update_account_aux', 'account', acc.id, { aux_config: b.aux_config });
    }
    if (b.sort_order !== undefined) {
      ctx.db.prepare('UPDATE account SET sort_order=? WHERE id=?').run(Number(b.sort_order), acc.id);
    }
    if (b.is_active !== undefined) {
      const active = b.is_active ? 1 : 0;
      if (active === 0) {
        ctx.db.prepare('UPDATE account SET is_active=0 WHERE id=?').run(acc.id);
        ctx.audit('disable_account', 'account', acc.id, { name: acc.name });
      } else {
        ctx.db.prepare('UPDATE account SET is_active=1 WHERE id=?').run(acc.id);
      }
    }
    return { account: ctx.db.prepare('SELECT * FROM account WHERE id=?').get(acc.id) };
  });

  // 删除科目（仅未使用且无下级时允许）
  router.delete('/api/account/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无科目维护权限');
    const company = ctx.loadCompany();
    const acc = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!acc) throw new HttpError(404, '科目不存在');
    const used = ctx.db.prepare(
      `SELECT 1 FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE vl.account_id=? AND v.company_id=? LIMIT 1`
    ).get(acc.id, company.id);
    if (used) throw new HttpError(400, '该科目已有账务，不能删除；可停用');
    const hasOpening = ctx.db.prepare('SELECT 1 FROM opening_balance WHERE account_id=? LIMIT 1').get(acc.id);
    if (hasOpening) throw new HttpError(400, '该科目有期初余额，不能删除');
    const children = ctx.db.prepare('SELECT 1 FROM account WHERE parent_id=? LIMIT 1').get(acc.id);
    if (children) throw new HttpError(400, '该科目有下级科目，不能删除');
    ctx.db.prepare('DELETE FROM account WHERE id=?').run(acc.id);
    if (acc.parent_id) {
      const siblings = ctx.db.prepare('SELECT COUNT(*) c FROM account WHERE parent_id=?').get(acc.parent_id);
      if (siblings.c === 0) ctx.db.prepare('UPDATE account SET is_leaf=1 WHERE id=?').run(acc.parent_id);
    }
    ctx.audit('delete_account', 'account', acc.id, { code: acc.code, name: acc.name });
    return { deleted: true };
  });

  // 批量启停科目（复用单项启停校验：已有账务的科目停用仅影响新凭证，历史保留）
  router.post('/api/account/batch-status', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无科目维护权限');
    const company = ctx.loadCompany();
    const b = ctx.body || {};
    const ids = b.ids;
    const active = b.is_active ? 1 : 0;
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, '请选择科目');
    const results = [];
    for (const id of ids) {
      const acc = ctx.db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(id, company.id);
      if (!acc) { results.push({ id, ok: false, error: '科目不存在' }); continue; }
      ctx.db.prepare('UPDATE account SET is_active=? WHERE id=?').run(active, acc.id);
      ctx.audit(active ? 'enable_account' : 'disable_account', 'account', acc.id, { code: acc.code, name: acc.name });
      results.push({ id, ok: true });
    }
    return { results };
  });

  // 导入标准科目表
  router.post('/api/account/import-standard', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data')) throw new HttpError(403, '无科目维护权限');
    const company = ctx.loadCompany();
    if (company.status === 'enabled') throw new HttpError(400, '账套已启用，不能整体覆盖科目表');
    const chart = (ctx.body || {}).chart;
    if (!Array.isArray(chart) || !chart.length) throw new HttpError(400, '科目表为空');
    const tx = ctx.db;
    tx.exec('BEGIN');
    try {
      tx.prepare('DELETE FROM account WHERE company_id=?').run(company.id);
      const ins = tx.prepare(
        `INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order)
         VALUES(?,?,?,?,?,?,?,1,1,'[]',?)`
      );
      // 按代码长度升序插入，保证父级先于子级；父级 = 最长严格前缀
      const sorted = [...chart].sort((a, b) => String(a.code).length - String(b.code).length || String(a.code).localeCompare(String(b.code)));
      const byCode = new Map();
      for (const item of sorted) {
        const code = String(item.code);
        let parentId = null;
        let level = 1;
        let bestLen = 0;
        for (const [pc, pid] of byCode) {
          if (code.startsWith(pc) && pc.length > bestLen) { bestLen = pc.length; parentId = pid; }
        }
        if (parentId) {
          const parent = tx.prepare('SELECT level FROM account WHERE id=?').get(parentId);
          level = parent.level + 1;
        }
        const info = ins.run(company.id, code, item.name, parentId, level, item.category, item.direction || 'debit', item.sort_order || 0);
        byCode.set(code, Number(info.lastInsertRowid));
      }
      // 设置 is_leaf
      tx.prepare(
        `UPDATE account SET is_leaf = CASE WHEN EXISTS(SELECT 1 FROM account c WHERE c.parent_id=account.id) THEN 0 ELSE 1 END WHERE company_id=?`
      ).run(company.id);
      tx.exec('COMMIT');
    } catch (e) {
      tx.exec('ROLLBACK');
      throw e;
    }
    ctx.audit('import_standard_chart', 'account', company.id, { count: chart.length });
    return { imported: chart.length };
  });
}

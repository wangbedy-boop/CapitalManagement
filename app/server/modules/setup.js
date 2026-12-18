// server/modules/setup.js — 从文件创建新账套（整账套迁移：公司+科目+辅助资料+期初余额）
import { HttpError, round2, isValidDate } from '../util.js';
import { grantCompanyAccess } from '../auth.js';

const CATS = ['资产', '负债', '所有者权益', '成本', '损益'];
const DIRS = ['debit', 'credit'];

// 校验整个导入 payload，返回逐项结果 + 试算平衡
function validateSetup(payload) {
  const errors = [];
  const results = { accounts: [], aux: {}, opening: [], checks: [] };
  for (const k of ['party', 'department', 'employee', 'project']) results.aux[k] = [];

  // 1. 公司
  const company = payload.company || {};
  if (!company.name) errors.push('公司全称必填');
  if (!company.book_name) errors.push('账套名称必填');

  // 2. 科目
  const accounts = payload.accounts || [];
  const accByCode = new Map();
  const accCodes = new Set();
  for (const a of accounts) {
    const code = String(a.code || '').trim();
    const name = String(a.name || '').trim();
    const errs = [];
    if (!code) errs.push('代码为空');
    if (!name) errs.push('名称为空');
    if (a.category && !CATS.includes(a.category)) errs.push(`类别 ${a.category} 不正确`);
    if (a.direction && !DIRS.includes(a.direction)) errs.push('方向不正确');
    if (code && accCodes.has(code)) errs.push(`代码 ${code} 重复`);
    if (code && code.length > 4) {
      const pc = code.slice(0, -2);
      if (!accCodes.has(pc)) errs.push(`上级科目 ${pc} 不存在`);
    }
    if (errs.length) { results.accounts.push({ code, name, ok: false, error: errs.join('；') }); continue; }
    accCodes.add(code);
    accByCode.set(code, { ...a, code, name });
    results.accounts.push({ code, name, ok: true });
  }

  // 3. 辅助资料
  const auxDefs = { party: 'party', department: 'department', employee: 'employee', project: 'project' };
  const auxByCode = { party: new Map(), department: new Map(), employee: new Map(), project: new Map() };
  for (const [type, table] of Object.entries(auxDefs)) {
    const items = (payload.aux || {})[type] || [];
    const codes = new Set();
    for (const it of items) {
      const code = String(it.code || '').trim();
      const name = String(it.name || '').trim();
      const errs = [];
      if (!code) errs.push('编码为空');
      if (!name) errs.push('名称为空');
      if (code && codes.has(code)) errs.push(`编码 ${code} 重复`);
      if (errs.length) { results.aux[type].push({ code, name, ok: false, error: errs.join('；') }); continue; }
      codes.add(code);
      auxByCode[type].set(code, { ...it, code, name });
      results.aux[type].push({ code, name, ok: true });
    }
  }

  // 4. 期初余额 + 试算平衡
  const opening = payload.opening || [];
  let totalD = 0, totalC = 0;
  for (const o of opening) {
    const code = String(o.account_code || o.account_name || '').trim();
    const debit = round2(Number(o.debit) || 0);
    const credit = round2(Number(o.credit) || 0);
    const errs = [];
    if (!code) errs.push('科目为空');
    else if (!accByCode.has(code)) errs.push(`科目 ${code} 不在本次导入的科目中`);
    if (debit < 0 || credit < 0) errs.push('金额不能为负');
    if (errs.length) { results.opening.push({ code, ok: false, error: errs.join('；') }); continue; }
    totalD += debit; totalC += credit;
    results.opening.push({ code, ok: true });
  }
  const balanced = Math.abs(totalD - totalC) < 0.005;
  results.checks.push({
    key: 'balance', name: '期初借贷平衡', level: balanced ? 'ok' : 'error',
    message: `借方合计 ${totalD.toFixed(2)}，贷方合计 ${totalC.toFixed(2)}${balanced ? '' : `，相差 ${(totalD - totalC).toFixed(2)} 元`}`,
    detail: { debit: round2(totalD), credit: round2(totalC), diff: round2(totalD - totalC) },
  });

  const hasError = errors.length > 0 || results.accounts.some((x) => !x.ok) || Object.values(results.aux).flat().some((x) => !x.ok) || results.opening.some((x) => !x.ok) || !balanced;
  return { errors, results, checks: results.checks, balanced, totalD: round2(totalD), totalC: round2(totalC), hasError, accByCode, auxByCode, company, accounts, opening };
}

export function register(router) {
  router.post('/api/setup/import', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('init_confirm') && !caps.has('manage_users')) throw new HttpError(403, '无建账权限');
    const payload = ctx.body || {};
    const v = validateSetup(payload);
    if (payload.preview) {
      return { preview: true, company: v.company, checks: v.checks, results: v.results, balanced: v.balanced, hasError: v.hasError };
    }
    if (v.hasError) throw new HttpError(400, '导入校验未通过，请先预览修正', { validation: { checks: v.checks, results: v.results } });

    const db = ctx.db;
    db.exec('BEGIN');
    try {
      // 1. 公司
      const c = v.company;
      const cinfo = db.prepare(
        `INSERT INTO company(name, short_name, credit_code, book_name, main_business, company_type, standard, vat_status, currency, enabled_date, original_cutoff_date, voucher_prefix, voucher_scheme, status)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'draft')`
      ).run(c.name, c.short_name || null, c.credit_code || null, c.book_name, c.main_business || null, c.company_type || null,
        c.standard || '企业会计准则', c.vat_status || null, c.currency || 'CNY', c.enabled_date || null, c.original_cutoff_date || null,
        c.voucher_prefix || '记', c.voucher_scheme || 'general');
      const companyId = Number(cinfo.lastInsertRowid);

      // 2. 科目
      const accId = {};
      const insAcc = db.prepare(`INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order) VALUES(?,?,?,?,?,?,?,1,1,'[]',?)`);
      const sorted = [...v.accounts].sort((a, b) => String(a.code).length - String(b.code).length);
      for (const a of sorted) {
        const code = String(a.code);
        let parentId = null, level = 1;
        if (code.length > 4 && accId[code.slice(0, -2)]) { parentId = accId[code.slice(0, -2)]; level = 2; }
        accId[code] = Number(insAcc.run(companyId, code, a.name, parentId, level, a.category || '资产', a.direction || 'debit', a.sort_order || 0).lastInsertRowid);
      }
      db.prepare(`UPDATE account SET is_leaf=CASE WHEN EXISTS(SELECT 1 FROM account c WHERE c.parent_id=account.id AND c.company_id=?) THEN 0 ELSE 1 END WHERE company_id=?`).run(companyId, companyId);

      // 3. 辅助资料
      const auxId = { party: {}, department: {}, employee: {}, project: {} };
      const auxTables = { party: 'party', department: 'department', employee: 'employee', project: 'project' };
      for (const [type, table] of Object.entries(auxTables)) {
        const cols = type === 'party' ? 'code,name,is_customer,is_supplier' : (type === 'employee' ? 'code,name,department_id' : 'code,name');
        const ins = db.prepare(`INSERT INTO ${table}(company_id, ${cols}) VALUES(?,${cols.split(',').map(() => '?').join(',')})`);
        for (const [code, it] of v.auxByCode[type]) {
          const vals = [companyId, it.code, it.name];
          if (type === 'party') vals.push(it.is_customer ? 1 : 0, it.is_supplier ? 1 : 0);
          else if (type === 'employee') vals.push(null);
          auxId[type][code] = Number(ins.run(...vals).lastInsertRowid);
        }
      }

      // 4. 期初余额（total + detail）
      const insOpen = db.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const insYear = db.prepare(`INSERT INTO year_opening_balance(company_id, account_id, debit_amount, credit_amount) VALUES(?,?,?,?)`);
      for (const o of v.opening) {
        const code = String(o.account_code || o.account_name || '').trim();
        const accountId = accId[code];
        const debit = round2(Number(o.debit) || 0);
        const credit = round2(Number(o.credit) || 0);
        const hasDetail = o.item_no || o.party_code || o.employee_code || o.department_code || o.project_code;
        const kind = hasDetail ? 'detail' : 'total';
        insOpen.run(companyId, accountId, kind, debit, credit,
          o.party_code ? auxId.party[o.party_code] : null,
          o.employee_code ? auxId.employee[o.employee_code] : null,
          o.department_code ? auxId.department[o.department_code] : null,
          o.project_code ? auxId.project[o.project_code] : null,
          o.item_no || null, o.occur_date || null, o.due_date || null, o.note || null);
        if (kind === 'total') {
          insYear.run(companyId, accountId, debit, credit);
        }
      }

      // 5. 授权当前用户（后续可再授权他人）
      grantCompanyAccess(db, ctx.user.id, companyId, {});
      ctx.audit('import_full_setup', 'company', companyId, { name: c.name, accounts: v.accounts.length, opening: v.opening.length });
      db.exec('COMMIT');
      return { company_id: companyId, name: c.book_name, accounts: v.accounts.length, opening: v.opening.length };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  });
}

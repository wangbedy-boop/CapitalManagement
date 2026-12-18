// server/modules/company.js — 账套管理与建账
import { HttpError, round2, isValidDate } from '../util.js';
import { openingByAccount } from '../services/balance.js';
import { grantCompanyAccess } from '../auth.js';
import { voucherTypes } from './voucher.js';

export function register(router) {
  // 当前用户可访问的账套列表
  router.get('/api/company', (ctx) => {
    const companies = ctx.db.prepare(
      `SELECT c.* FROM company c JOIN user_company uc ON uc.company_id=c.id WHERE uc.user_id=? ORDER BY c.id`
    ).all(ctx.user.id);
    return {
      companies: companies.map((c) => ({
        id: c.id, name: c.name, short_name: c.short_name, book_name: c.book_name,
        standard: c.standard, enabled_date: c.enabled_date, status: c.status,
        voucher_prefix: c.voucher_prefix, voucher_scheme: c.voucher_scheme,
        voucher_types: voucherTypes(c.voucher_scheme), currency: c.currency,
      })),
    };
  });

  // 新建账套（财务负责人或记账会计）
  router.post('/api/company', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('init_confirm')) throw new HttpError(403, '无建账权限');
    const b = ctx.body || {};
    if (!b.name) throw new HttpError(400, '请填写公司全称');
    if (!b.book_name) throw new HttpError(400, '请填写账套名称');
    const info = ctx.db.prepare(
      `INSERT INTO company(name, short_name, credit_code, book_name, main_business, company_type,
        standard, vat_status, currency, enabled_date, original_cutoff_date, voucher_prefix, voucher_scheme, status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'draft')`
    ).run(
      b.name, b.short_name || null, b.credit_code || null, b.book_name,
      b.main_business || null, b.company_type || null, b.standard || '企业会计准则',
      b.vat_status || null, b.currency || 'CNY', b.enabled_date || null,
      b.original_cutoff_date || null, b.voucher_prefix || '记', b.voucher_scheme || 'general'
    );
    const id = Number(info.lastInsertRowid);
    // 授予所有用户访问（权限按角色默认）
    const users = ctx.db.prepare('SELECT id FROM user').all();
    for (const u of users) grantCompanyAccess(ctx.db, u.id, id, {});
    ctx.audit('create_company', 'company', id, { name: b.name });
    return { id, company: ctx.db.prepare('SELECT * FROM company WHERE id=?').get(id) };
  });

  // 账套详情
  router.get('/api/company/:id', (ctx) => {
    const company = ctx.loadCompany();
    const cid = company.id;
    const periodRows = ctx.db.prepare('SELECT period, status FROM accounting_period WHERE company_id=? ORDER BY period').all(cid);
    return { company, voucher_types: voucherTypes(company.voucher_scheme), periods: periodRows };
  });

  // 更新账套资料（启用后仅可改非关键字段）
  router.put('/api/company/:id', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('init_confirm')) throw new HttpError(403, '无修改权限');
    const company = ctx.loadCompany();
    const b = ctx.body || {};
    const fields = [];
    const vals = [];
    const allow = ['name', 'short_name', 'credit_code', 'main_business', 'company_type', 'standard', 'vat_status'];
    for (const f of allow) {
      if (b[f] !== undefined) { fields.push(`${f}=?`); vals.push(b[f]); }
    }
    if (company.status !== 'draft') {
      // 启用后关键字段（名称/标准）变更需留痕
    } else {
      if (b.book_name !== undefined) { fields.push('book_name=?'); vals.push(b.book_name); }
      if (b.enabled_date !== undefined) { fields.push('enabled_date=?'); vals.push(b.enabled_date); }
      if (b.original_cutoff_date !== undefined) { fields.push('original_cutoff_date=?'); vals.push(b.original_cutoff_date); }
      if (b.voucher_prefix !== undefined) { fields.push('voucher_prefix=?'); vals.push(b.voucher_prefix); }
      if (b.voucher_scheme !== undefined) { fields.push('voucher_scheme=?'); vals.push(b.voucher_scheme); }
    }
    if (!fields.length) throw new HttpError(400, '无可更新字段');
    fields.push("updated_at=datetime('now','localtime')");
    vals.push(company.id);
    ctx.db.prepare(`UPDATE company SET ${fields.join(',')} WHERE id=?`).run(...vals);
    ctx.audit('update_company', 'company', company.id, { fields });
    return { company: ctx.db.prepare('SELECT * FROM company WHERE id=?').get(company.id) };
  });

  // ===== 期初余额 =====
  router.get('/api/company/:id/opening', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT ob.*, a.code, a.name, a.category, a.direction,
         p.name AS party_name, e.name AS employee_name, d.name AS department_name, pr.name AS project_name
       FROM opening_balance ob JOIN account a ON a.id=ob.account_id
       LEFT JOIN party p ON p.id=ob.aux_party_id
       LEFT JOIN employee e ON e.id=ob.aux_employee_id
       LEFT JOIN department d ON d.id=ob.aux_department_id
       LEFT JOIN project pr ON pr.id=ob.aux_project_id
       WHERE ob.company_id=? ORDER BY a.code, ob.kind DESC, ob.id`
    ).all(company.id);
    return { rows };
  });

  // 保存期初（建账前可反复覆盖；启用后锁定）
  router.post('/api/company/:id/opening', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('init_confirm')) throw new HttpError(403, '无期初录入权限');
    const company = ctx.loadCompany();
    if (company.status !== 'draft') throw new HttpError(400, '账套已启用，期初资料已锁定；如需调整请按更正程序办理');
    const lines = (ctx.body || {}).lines;
    if (!Array.isArray(lines)) throw new HttpError(400, '期初数据格式错误');
    const tx = ctx.db;
    tx.exec('BEGIN');
    try {
      tx.prepare('DELETE FROM opening_balance WHERE company_id=?').run(company.id);
      tx.prepare('DELETE FROM year_opening_balance WHERE company_id=?').run(company.id);
      const ins = tx.prepare(
        `INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount,
          aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, note)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
      );
      for (const L of lines) {
        const account = tx.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(L.account_id, company.id);
        if (!account) throw new HttpError(400, `科目 ${L.account_id} 不存在`);
        const debit = round2(Number(L.debit) || 0);
        const credit = round2(Number(L.credit) || 0);
        if (debit < 0 || credit < 0) throw new HttpError(400, '期初金额不能为负数');
        const kind = L.kind === 'detail' ? 'detail' : 'total';
        ins.run(
          company.id, L.account_id, kind, debit, credit,
          L.aux_party_id || null, L.aux_employee_id || null, L.aux_department_id || null,
          L.aux_project_id || null, L.item_no || null, L.occur_date || null, L.due_date || null, L.note || null
        );
        // 年初余额同步（年初启用时与期初相同）
        tx.prepare(
          `INSERT INTO year_opening_balance(company_id, account_id, debit_amount, credit_amount)
           VALUES(?,?,?,?) ON CONFLICT(company_id, account_id) DO UPDATE SET
             debit_amount=debit_amount+excluded.debit_amount, credit_amount=credit_amount+excluded.credit_amount`
        ).run(company.id, L.account_id, kind === 'total' ? debit : 0, kind === 'total' ? credit : 0);
      }
      tx.exec('COMMIT');
    } catch (e) {
      tx.exec('ROLLBACK');
      throw e;
    }
    ctx.audit('save_opening', 'company', company.id, { count: lines.length });
    return { saved: lines.length };
  });

  // 建账检查
  router.get('/api/company/:id/check', (ctx) => {
    const company = ctx.loadCompany();
    return { checks: runOpeningChecks(ctx.db, company.id) };
  });

  // 建账确认（财务负责人）
  router.post('/api/company/:id/enable', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('init_confirm')) throw new HttpError(403, '仅财务负责人可确认建账');
    const company = ctx.loadCompany();
    if (company.status === 'enabled') throw new HttpError(400, '账套已启用');
    const checks = runOpeningChecks(ctx.db, company.id);
    const fatal = checks.filter((c) => c.level === 'error');
    if (fatal.length) throw new HttpError(400, '建账检查未通过，请先修正', { checks });
    if (!isValidDate(company.enabled_date)) throw new HttpError(400, '请先设置启用日期');
    ctx.db.prepare(
      `UPDATE company SET status='enabled', enabled_by=?, enabled_at=datetime('now','localtime') WHERE id=?`
    ).run(ctx.user.id, company.id);
    ctx.audit('enable_company', 'company', company.id, { enabled_date: company.enabled_date });
    return { enabled: true, checks };
  });
}

function runOpeningChecks(db, companyId) {
  const checks = [];
  const accounts = db.prepare('SELECT * FROM account WHERE company_id=?').all(companyId);
  const opening = openingByAccount(db, companyId);

  // 1. 借贷平衡
  let totalD = 0, totalC = 0;
  for (const [, v] of opening) { totalD += v.debit; totalC += v.credit; }
  totalD = round2(totalD); totalC = round2(totalC);
  checks.push({
    key: 'balance', name: '期初借贷平衡',
    level: Math.abs(totalD - totalC) < 0.005 ? 'ok' : 'error',
    message: `借方合计 ${totalD.toFixed(2)}，贷方合计 ${totalC.toFixed(2)}` +
      (Math.abs(totalD - totalC) < 0.005 ? '' : `，相差 ${(totalD - totalC).toFixed(2)} 元`),
    detail: { debit: totalD, credit: totalC, diff: round2(totalD - totalC) },
  });

  // 2. 资产负债关系
  const cat = { asset: 0, liability: 0, equity: 0, pl: 0 };
  for (const a of accounts) {
    const v = opening.get(a.id) || { debit: 0, credit: 0 };
    const net = v.debit - v.credit;
    if (a.category === '资产' || a.category === '成本') cat.asset += net;
    else if (a.category === '负债') cat.liability += -net;
    else if (a.category === '所有者权益') cat.equity += -net;
    else if (a.category === '损益') cat.pl += net;
  }
  const assetNet = round2(cat.asset);
  const leNet = round2(cat.liability + cat.equity);
  checks.push({
    key: 'ale', name: '资产负债关系（资产=负债+所有者权益）',
    level: Math.abs(assetNet - leNet) < 0.005 ? 'ok' : 'error',
    message: `资产净额 ${assetNet.toFixed(2)}，负债+权益 ${leNet.toFixed(2)}` +
      (Math.abs(assetNet - leNet) < 0.005 ? '' : `，相差 ${(assetNet - leNet).toFixed(2)} 元`),
    detail: { asset: assetNet, liability: round2(cat.liability), equity: round2(cat.equity), pl: round2(cat.pl) },
  });

  // 3. 辅助明细与总账一致
  for (const a of accounts) {
    let aux = [];
    try { aux = JSON.parse(a.aux_config || '[]'); } catch { aux = []; }
    if (!aux.length) continue;
    const total = opening.get(a.id) || { debit: 0, credit: 0 };
    const detail = db.prepare(
      `SELECT SUM(debit_amount) d, SUM(credit_amount) c FROM opening_balance
       WHERE company_id=? AND account_id=? AND kind='detail'`
    ).get(companyId, a.id);
    const dD = round2(detail.d || 0), dC = round2(detail.c || 0);
    const okD = Math.abs(dD - total.debit) < 0.005;
    const okC = Math.abs(dC - total.credit) < 0.005;
    if (!okD || !okC) {
      checks.push({
        key: `aux_${a.id}`, name: `辅助明细与总账一致（${a.code} ${a.name}）`,
        level: 'error',
        message: `总账借方 ${total.debit.toFixed(2)}／贷方 ${total.credit.toFixed(2)}，明细合计借方 ${dD.toFixed(2)}／贷方 ${dC.toFixed(2)}，相差借方 ${(dD - total.debit).toFixed(2)} 元、贷方 ${(dC - total.credit).toFixed(2)} 元`,
      });
    }
  }

  return checks;
}

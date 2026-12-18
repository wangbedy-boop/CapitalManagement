// server/seed/saleFixture.js — 导入《销售模块配套测试账套.json》到当前仓库（finance.sqlite）
// 用法：node server/seed/saleFixture.js [json路径]
// 默认读取 销售模块/销售模块配套测试账套.json，创建独立公司（不触碰 verify.js 的测试账套A）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { getDb } from '../db.js';
import { ensureDefaultUsers } from '../auth.js';
import { round2 } from '../util.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_JSON = join(__dirname, '..', '..', '..', '销售模块', '销售模块配套测试账套.json');

export function importSaleFixture(db, jsonPath = DEFAULT_JSON) {
  ensureDefaultUsers(db);
  const payload = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const bookName = payload.company?.book_name;
  if (!bookName) throw new Error('JSON 缺少 company.book_name');
  const existing = db.prepare('SELECT id FROM company WHERE book_name=?').get(bookName);
  if (existing) {
    return { skipped: true, company_id: existing.id, name: bookName, reason: `账套「${bookName}」已存在，跳过重复导入` };
  }

  db.exec('BEGIN');
  try {
    const c = payload.company;
    const adminId = db.prepare("SELECT id FROM user WHERE username='admin'").get()?.id || 1;
    const cinfo = db.prepare(
      `INSERT INTO company(name, short_name, credit_code, book_name, main_business, company_type, standard, vat_status, currency, enabled_date, original_cutoff_date, voucher_prefix, voucher_scheme, status, enabled_by, enabled_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'enabled',?,datetime('now','localtime'))`
    ).run(c.name, c.short_name || null, c.credit_code || null, c.book_name, c.main_business || null, c.company_type || null,
      c.standard || '企业会计准则', c.vat_status || null, c.currency || 'CNY', c.enabled_date || null, c.original_cutoff_date || null,
      c.voucher_prefix || '记', c.voucher_scheme || 'general', adminId);
    const companyId = Number(cinfo.lastInsertRowid);

    // 科目
    const accId = {};
    const insAcc = db.prepare(`INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order) VALUES(?,?,?,?,?,?,?,1,1,?,?)`);
    const sorted = [...(payload.accounts || [])].sort((a, b) => String(a.code).length - String(b.code).length);
    for (const a of sorted) {
      const code = String(a.code);
      let parentId = null, level = 1;
      if (code.length > 4 && accId[code.slice(0, -2)]) { parentId = accId[code.slice(0, -2)]; level = 2; }
      accId[code] = Number(insAcc.run(companyId, code, a.name, parentId, level, a.category || '资产', a.direction || 'debit', JSON.stringify(a.aux_config || []), a.sort_order || 0).lastInsertRowid);
    }
    db.prepare(`UPDATE account SET is_leaf=CASE WHEN EXISTS(SELECT 1 FROM account c WHERE c.parent_id=account.id AND c.company_id=?) THEN 0 ELSE 1 END WHERE company_id=?`).run(companyId, companyId);

    // 辅助资料（部门/项目/员工/往来单位，含信用额度/账期/归属销售员/联系方式）
    const aux = payload.aux || {};
    const deptId = {}, projId = {}, empId = {}, partyId = {};
    for (const d of aux.department || []) deptId[d.code] = Number(db.prepare('INSERT INTO department(company_id, code, name) VALUES(?,?,?)').run(companyId, d.code, d.name).lastInsertRowid);
    for (const p of aux.project || []) projId[p.code] = Number(db.prepare('INSERT INTO project(company_id, code, name) VALUES(?,?,?)').run(companyId, p.code, p.name).lastInsertRowid);
    for (const e of aux.employee || []) empId[e.code] = Number(db.prepare('INSERT INTO employee(company_id, code, name, department_id) VALUES(?,?,?,?)').run(companyId, e.code, e.name, e.department_code ? deptId[e.department_code] : null).lastInsertRowid);
    for (const p of aux.party || []) partyId[p.code] = Number(db.prepare('INSERT INTO party(company_id, code, name, is_customer, is_supplier, contact, credit_limit, payment_term_days, salesperson_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(companyId, p.code, p.name, p.is_customer ? 1 : 0, p.is_supplier ? 1 : 0, p.contact || null, p.credit_limit ?? null, p.payment_term_days ?? null, p.salesperson_code ? empId[p.salesperson_code] : null).lastInsertRowid);

    // 税率档案
    const taxIdByName = {};
    for (const t of payload.tax_rates || []) taxIdByName[t.name] = Number(db.prepare('INSERT INTO tax_rate(company_id, name, rate, status, effective_date) VALUES(?,?,?,?,?)').run(companyId, t.name, t.rate, t.status || 'active', t.effective_date || null).lastInsertRowid);

    // 期初余额（总账 + 往来明细）
    const insOpen = db.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insYear = db.prepare(`INSERT INTO year_opening_balance(company_id, account_id, debit_amount, credit_amount) VALUES(?,?,?,?)`);
    for (const o of payload.opening || []) {
      const accountId = accId[o.account_code];
      insOpen.run(companyId, accountId, 'total', round2(o.debit || 0), round2(o.credit || 0), null, null, null, null, null, null, null, null);
      insYear.run(companyId, accountId, round2(o.debit || 0), round2(o.credit || 0));
    }
    for (const o of payload.opening_details || []) {
      const accountId = accId[o.account_code];
      insOpen.run(companyId, accountId, 'detail', round2(o.debit || 0), round2(o.credit || 0),
        o.party_code ? partyId[o.party_code] : null, o.employee_code ? empId[o.employee_code] : null,
        o.department_code ? deptId[o.department_code] : null, o.project_code ? projId[o.project_code] : null,
        o.item_no || null, o.occur_date || null, o.due_date || null, o.note || null);
    }

    // 银行账户
    const bankIdByNo = {};
    for (const b of payload.bank_accounts || []) {
      bankIdByNo[b.account_no] = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, account_holder, bank_name, branch_name, currency, opening_book_balance, opening_statement_balance, status) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(companyId, accId[b.account_code], b.name, b.account_no, b.account_holder || null, b.bank_name || null, b.branch_name || null, b.currency || 'CNY', round2(b.opening_book_balance || 0), round2(b.opening_statement_balance || 0), b.status || 'active').lastInsertRowid);
    }

    // 销售默认科目映射
    const m = payload.sale_account_mapping || {};
    db.prepare(`INSERT INTO sale_account_mapping(company_id, ar_account_id, advance_account_id, income_account_id, vat_output_account_id, pending_vat_account_id, customer_refund_account_id) VALUES(?,?,?,?,?,?,?)`)
      .run(companyId, m.ar_account_code ? accId[m.ar_account_code] : null, m.advance_account_code ? accId[m.advance_account_code] : null, m.income_account_code ? accId[m.income_account_code] : null, m.vat_output_account_code ? accId[m.vat_output_account_code] : null, m.pending_vat_account_code ? accId[m.pending_vat_account_code] : null, m.customer_refund_account_code ? accId[m.customer_refund_account_code] : null);

    // 商品与服务目录
    for (const it of payload.sale_items || []) {
      db.prepare(`INSERT INTO sale_item(company_id, code, name, item_type, spec, unit, default_price, price_tax_included, default_tax_rate_id, default_income_account_id, status) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(companyId, it.code, it.name, it.item_type || 'service', it.spec || null, it.unit || null, round2(it.default_price || 0), it.price_tax_included ? 1 : 0, it.default_tax_rate_name ? taxIdByName[it.default_tax_rate_name] : null, it.default_income_account_code ? accId[it.default_income_account_code] : null, it.status || 'active');
    }

    // 期初未结销售单补录（is_opening=1，绑定期初明细）
    const openingDetailId = (itemNo) => db.prepare("SELECT id FROM opening_balance WHERE company_id=? AND kind='detail' AND item_no=?").get(companyId, itemNo)?.id;
    for (const oi of payload.sale_opening_invoices || []) {
      db.prepare(`INSERT INTO sale_invoice(company_id, invoice_no, customer_id, project_id, department_id, salesperson_id, invoice_date, voucher_date, due_date, item_no, tax_included, untaxed_amount, tax_amount, total_amount, is_opening, opening_balance_id, status, items, remark, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,'confirmed','[]',?,?)`)
        .run(companyId, oi.invoice_no, oi.customer_code ? partyId[oi.customer_code] : null, oi.project_code ? projId[oi.project_code] : null, oi.department_code ? deptId[oi.department_code] : null, oi.salesperson_code ? empId[oi.salesperson_code] : null, oi.invoice_date, oi.voucher_date, oi.due_date || null, oi.item_no || oi.invoice_no, oi.tax_included ? 1 : 0, round2(oi.untaxed_amount || 0), round2(oi.tax_amount || 0), round2(oi.total_amount || 0), oi.opening_item_no ? openingDetailId(oi.opening_item_no) : null, '期初未结应收补录', adminId);
    }

    // 会计期间（2026-01 / 2026-02 均开放，供手工与扩展场景测试）
    db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, '2026-01', 'open');
    db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, '2026-02', 'open');

    // 授权所有用户访问
    for (const u of db.prepare('SELECT id FROM user').all()) {
      db.prepare('INSERT OR IGNORE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)').run(u.id, companyId, '{}');
    }

    db.exec('COMMIT');
    return {
      company_id: companyId, name: bookName,
      accounts: (payload.accounts || []).length, parties: (aux.party || []).length,
      employees: (aux.employee || []).length, projects: (aux.project || []).length,
      tax_rates: (payload.tax_rates || []).length, bank_accounts: (payload.bank_accounts || []).length,
      sale_items: (payload.sale_items || []).length, opening_invoices: (payload.sale_opening_invoices || []).length,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

if (process.argv[1] && pathResolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = getDb();
  try {
    const r = importSaleFixture(db, process.argv[2] || DEFAULT_JSON);
    console.log('导入结果：');
    console.log(JSON.stringify(r, null, 2));
  } catch (e) {
    console.error('导入失败：', e.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

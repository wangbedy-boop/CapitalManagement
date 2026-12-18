// server/tools/export-setup-json.mjs
// 把当前数据库中的测试账套（明理技术服务测试账套A）导出为「从文件创建新账套」可导入的 JSON
// 用法：node server/tools/export-setup-json.mjs
import { openDb } from '../db.js';

const db = openDb();
const company = db.prepare("SELECT * FROM company WHERE book_name='明理技术服务测试账套A' ORDER BY id LIMIT 1").get();
if (!company) { console.error('未找到测试账套'); process.exit(1); }

const accounts = db.prepare('SELECT code, name, category, direction FROM account WHERE company_id=? ORDER BY code').all(company.id);
const party = db.prepare('SELECT code, name, is_customer, is_supplier FROM party WHERE company_id=? ORDER BY code').all(company.id);
const department = db.prepare('SELECT code, name FROM department WHERE company_id=? ORDER BY code').all(company.id);
const employee = db.prepare('SELECT code, name FROM employee WHERE company_id=? ORDER BY code').all(company.id);
const project = db.prepare('SELECT code, name FROM project WHERE company_id=? ORDER BY code').all(company.id);

const partyName = new Map(party.map((p) => [p.id || null, p.code]));
const empName = new Map(employee.map((e) => [e.id || null, e.code]));
// 用 code 反查 id（上面 Map 里 id 未取，改从 DB 直接查）
const partyCodeById = new Map(db.prepare('SELECT id, code FROM party WHERE company_id=?').all(company.id).map((r) => [r.id, r.code]));
const empCodeById = new Map(db.prepare('SELECT id, code FROM employee WHERE company_id=?').all(company.id).map((r) => [r.id, r.code]));

// 期初余额：往来科目只导出明细（明细合计等于总账），非往来科目导出汇总
const obRows = db.prepare(
  `SELECT o.*, a.code AS account_code FROM opening_balance o JOIN account a ON a.id=o.account_id WHERE o.company_id=? ORDER BY a.code, o.id`
).all(company.id);
const detailAccountIds = new Set(obRows.filter((o) => o.kind === 'detail').map((o) => o.account_id));
const opening = obRows
  .filter((o) => (detailAccountIds.has(o.account_id) ? o.kind === 'detail' : o.kind === 'total'))
  .map((o) => ({
    account_code: o.account_code,
    debit: o.debit_amount,
    credit: o.credit_amount,
    party_code: o.aux_party_id ? partyCodeById.get(o.aux_party_id) : null,
    employee_code: o.aux_employee_id ? empCodeById.get(o.aux_employee_id) : null,
    item_no: o.item_no,
    occur_date: o.occur_date,
    due_date: o.due_date,
  }));

const out = {
  company: {
    name: company.name,
    book_name: company.book_name,
    standard: company.standard,
    vat_status: company.vat_status,
    currency: company.currency,
    enabled_date: company.enabled_date,
    voucher_prefix: company.voucher_prefix,
    voucher_scheme: company.voucher_scheme,
  },
  accounts,
  aux: { party, department, employee, project },
  opening,
};

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const file = resolve(process.cwd(), '测试账套A-建账导入.json');
writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
console.log('已导出到', file);
console.log('科目', accounts.length, '个；往来单位', party.length, '；部门', department.length, '；员工', employee.length, '；项目', project.length, '；期初', opening.length, '条');
db.close();

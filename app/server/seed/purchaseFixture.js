// server/seed/purchaseFixture.js — 采购+仓库演示账套灌库（幂等）
// 用法：node server/seed/purchaseFixture.js
// 创建独立公司「明理技术服务采购测试账套」，含：银行存款/应付/预付/进项税/库存商品科目、
// 税率、银行账户、供应商、仓库、采购物料、采购科目映射、会计期间，并授权所有用户。
import { fileURLToPath } from 'node:url';
import { resolve as pathResolve } from 'node:path';
import { getDb } from '../db.js';
import { ensureDefaultUsers } from '../auth.js';
import { round2 } from '../util.js';

const BOOK_NAME = '明理技术服务采购测试账套';

export function importPurchaseFixture(db) {
  ensureDefaultUsers(db);
  const existing = db.prepare('SELECT id FROM company WHERE book_name=?').get(BOOK_NAME);
  if (existing) return { skipped: true, company_id: existing.id, name: BOOK_NAME, reason: `账套「${BOOK_NAME}」已存在，跳过重复导入` };

  db.exec('BEGIN');
  try {
    const adminId = db.prepare("SELECT id FROM user WHERE username='admin'").get()?.id || 1;
    const cinfo = db.prepare(
      `INSERT INTO company(name, book_name, main_business, company_type, standard, vat_status, currency, enabled_date, voucher_prefix, voucher_scheme, status, enabled_by, enabled_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'enabled',?,datetime('now','localtime'))`
    ).run('明理技术服务采购测试公司', BOOK_NAME, '原材料采购与库存管理', '有限责任公司', '企业会计准则', '一般纳税人', 'CNY', '2026-01-01', '记', 'general', adminId);
    const companyId = Number(cinfo.lastInsertRowid);

    // 科目（叶科目，含应付/预付的供应商辅助核算）
    const insAcc = db.prepare(`INSERT INTO account(company_id, code, name, level, category, direction, is_leaf, is_active, aux_config) VALUES(?,?,?,1,?,?,1,1,?)`);
    const acc = {};
    const A = (code, name, cat, dir, aux) => { acc[code] = Number(insAcc.run(companyId, code, name, cat, dir, JSON.stringify(aux)).lastInsertRowid); };
    A('100201', '银行存款-基本户', '资产', 'debit', []);
    A('1123', '预付账款', '资产', 'debit', [{ type: 'party', role: 'supplier', required: true }]);
    A('2202', '应付账款', '负债', 'credit', [{ type: 'party', role: 'supplier', required: true }]);
    A('222102', '应交税费-进项税额', '负债', 'credit', []);
    A('1405', '库存商品', '资产', 'debit', []);

    // 税率
    const tax = {};
    for (const [n, r] of [['货物采购 13%', 0.13], ['现代服务 6%', 0.06], ['免税 0%', 0]]) {
      tax[n] = Number(db.prepare('INSERT INTO tax_rate(company_id, name, rate, status) VALUES(?,?,?,?)').run(companyId, n, r, 'active').lastInsertRowid);
    }

    // 银行账户
    const bankId = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, account_holder, bank_name, branch_name, currency, opening_book_balance, opening_statement_balance, status) VALUES(?,?,?,?,?,?,?,?,0,0,'active')`)
      .run(companyId, acc['100201'], '基本户', '6222020100000001', '明理技术服务有限公司', '工商银行', '北京中关村支行', 'CNY').lastInsertRowid);

    // 供应商（party）
    const partyId = {};
    for (const [code, name, contact] of [['0003', '示例乙供应商', '李经理 13800000001'], ['0004', '华东材料供应', '王经理 13800000002'], ['0005', '北方设备贸易', '赵经理 13800000003']]) {
      partyId[code] = Number(db.prepare('INSERT INTO party(company_id, code, name, is_customer, is_supplier, contact) VALUES(?,?,?,0,1,?)').run(companyId, code, name, contact).lastInsertRowid);
    }

    // 部门 / 项目
    const deptId = Number(db.prepare('INSERT INTO department(company_id, code, name) VALUES(?,?,?)').run(companyId, 'D001', '采购部').lastInsertRowid);
    const projId = Number(db.prepare('INSERT INTO project(company_id, code, name) VALUES(?,?,?)').run(companyId, 'P001', '示例采购项目').lastInsertRowid);

    // 仓库
    const wh = {};
    for (const [code, name, addr] of [['W01', '原材料仓', '一号库房'], ['W02', '成品仓', '二号库房']]) {
      wh[code] = Number(db.prepare('INSERT INTO warehouse(company_id, code, name, address, status) VALUES(?,?,?,?,\'active\')').run(companyId, code, name, addr).lastInsertRowid);
    }

    // 采购物料
    for (const it of [
      { code: 'MAT-001', name: '标准原材料', spec: '25kg/袋', unit: '袋', type: 'material', price: 10, tax: '货物采购 13%', wh: 'W01' },
      { code: 'MAT-002', name: '包装材料', spec: '纸箱', unit: '个', type: 'material', price: 5, tax: '货物采购 13%', wh: 'W01' },
      { code: 'SRV-001', name: '物流服务', spec: '', unit: '次', type: 'service', price: 100, tax: '现代服务 6%', wh: 'W01' },
    ]) {
      db.prepare(`INSERT INTO purchase_item(company_id, code, name, spec, unit, item_type, is_stock_item, default_warehouse_id, default_purchase_price, default_tax_rate_id, default_cost_account_id, status) VALUES(?,?,?,?,?,?,1,?,?,?,?,'active')`)
        .run(companyId, it.code, it.name, it.spec, it.unit, it.type, wh[it.wh], round2(it.price), tax[it.tax], acc['1405']);
    }

    // 采购科目映射
    db.prepare(`INSERT INTO purchase_config(company_id, payable_account_id, prepaid_account_id, input_tax_account_id, default_cost_account_id) VALUES(?,?,?,?,?)`)
      .run(companyId, acc['2202'], acc['1123'], acc['222102'], acc['1405']);

    // 会计期间
    for (const p of ['2026-01', '2026-02']) db.prepare('INSERT INTO accounting_period(company_id, period, status) VALUES(?,?,?)').run(companyId, p, 'open');

    // 授权所有用户
    for (const u of db.prepare('SELECT id FROM user').all()) {
      db.prepare('INSERT OR IGNORE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)').run(u.id, companyId, '{}');
    }

    db.exec('COMMIT');
    return {
      company_id: companyId, name: BOOK_NAME,
      accounts: 5, tax_rates: 3, bank_accounts: 1, suppliers: 3,
      departments: 1, projects: 1, warehouses: 2, purchase_items: 3,
      bank_account_id: bankId, supplier_id: partyId['0003'], warehouse_id: wh['W01'], department_id: deptId, project_id: projId,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

if (process.argv[1] && pathResolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = getDb();
  try {
    const r = importPurchaseFixture(db);
    console.log('导入结果：');
    console.log(JSON.stringify(r, null, 2));
  } catch (e) {
    console.error('导入失败：', e.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

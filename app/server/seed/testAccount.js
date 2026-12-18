// server/seed/testAccount.js — 内置"明理技术服务测试账套A"（40张凭证及标准答案）
import { round2 } from '../util.js';
import { ensureDefaultUsers } from '../auth.js';

function uid(db, username) {
  const u = db.prepare('SELECT id FROM user WHERE username=?').get(username);
  return u ? u.id : null;
}

// 科目表（code, name, category, direction, aux_config）
const ACCOUNTS = [
  ['1001', '库存现金', '资产', 'debit', []],
  ['1002', '银行存款', '资产', 'debit', []],
  ['100201', '银行存款-基本户', '资产', 'debit', []],
  ['100202', '银行存款-一般户', '资产', 'debit', []],
  ['1122', '应收账款', '资产', 'debit', [{ type: 'party', role: 'customer', required: true }, { type: 'project', required: false }]],
  ['1123', '预付账款', '资产', 'debit', [{ type: 'party', role: 'supplier', required: true }]],
  ['1221', '其他应收款', '资产', 'debit', [{ type: 'party', required: false }, { type: 'employee', required: false }]],
  ['1231', '坏账准备', '资产', 'credit', []],
  ['1601', '固定资产', '资产', 'debit', []],
  ['1602', '累计折旧', '资产', 'credit', []],
  ['1811', '递延所得税资产', '资产', 'debit', []],
  ['1901', '待处理财产损溢', '资产', 'debit', []],
  ['1902', '其他流动资产', '资产', 'debit', []],
  ['190201', '其他流动资产-待摊保险费', '资产', 'debit', []],
  ['2001', '短期借款', '负债', 'credit', []],
  ['2202', '应付账款', '负债', 'credit', [{ type: 'party', role: 'supplier', required: true }]],
  ['2211', '应付职工薪酬', '负债', 'credit', []],
  ['2221', '应交税费', '负债', 'credit', []],
  ['222101', '应交税费-未交增值税', '负债', 'credit', []],
  ['222102', '应交税费-增值税进项税额', '负债', 'debit', []],
  ['222103', '应交税费-增值税销项税额', '负债', 'credit', []],
  ['222104', '应交税费-增值税转出未交增值税', '负债', 'debit', []],
  ['222105', '应交税费-应交所得税', '负债', 'credit', []],
  ['2231', '应付利息', '负债', 'credit', []],
  ['2241', '其他应付款', '负债', 'credit', []],
  ['224101', '其他应付款-客户待退款', '负债', 'credit', []],
  ['4001', '实收资本', '所有者权益', 'credit', []],
  ['4103', '本年利润', '所有者权益', 'credit', []],
  ['4104', '利润分配', '所有者权益', 'credit', []],
  ['410401', '利润分配-未分配利润', '所有者权益', 'credit', []],
  ['6001', '主营业务收入', '损益', 'credit', [{ type: 'project', required: false }, { type: 'party', role: 'customer', required: false }]],
  ['6401', '主营业务成本', '损益', 'debit', [{ type: 'project', required: false }]],
  ['6602', '管理费用', '损益', 'debit', []],
  ['660201', '管理费用-差旅费', '损益', 'debit', []],
  ['660202', '管理费用-办公费', '损益', 'debit', []],
  ['660203', '管理费用-租赁费', '损益', 'debit', []],
  ['660204', '管理费用-工资', '损益', 'debit', []],
  ['660205', '管理费用-现金盘亏', '损益', 'debit', []],
  ['660206', '管理费用-保险费', '损益', 'debit', []],
  ['660207', '管理费用-折旧费', '损益', 'debit', []],
  ['6603', '财务费用', '损益', 'debit', []],
  ['660301', '财务费用-手续费', '损益', 'debit', []],
  ['660302', '财务费用-利息收入', '损益', 'credit', []],
  ['660303', '财务费用-利息支出', '损益', 'debit', []],
  ['6702', '信用减值损失', '损益', 'debit', []],
  ['6801', '所得税费用', '损益', 'debit', []],
];

// 期初总账余额 [code, 借, 贷]
const OPENING_TOTAL = [
  ['1001', 5000, 0],
  ['100201', 200000, 0],
  ['100202', 100000, 0],
  ['1122', 80000, 0],
  ['1123', 20000, 0],
  ['1221', 10000, 0],
  ['1601', 120000, 0],
  ['1602', 0, 30000],
  ['2001', 0, 100000],
  ['2202', 0, 60000],
  ['2211', 0, 20000],
  ['222101', 0, 5000],
  ['4001', 0, 300000],
  ['410401', 0, 20000],
];

// 期初往来明细 [account_code, party|employee, item_no, 借, 贷, 发生日, 到期日]
const OPENING_DETAIL = [
  ['1122', 'party:0001', 'C-001', 50000, 0, '2025-11-30', '2026-01-15'],
  ['1122', 'party:0002', 'C-002', 30000, 0, '2025-12-20', '2026-02-20'],
  ['1123', 'party:0004', 'A-001', 20000, 0, '2025-12-25', '2026-01-20'],
  ['1221', 'employee:E00001', 'E-001', 6000, 0, '2025-12-26', '2026-01-10'],
  ['1221', 'employee:E00002', 'E-002', 4000, 0, '2025-12-29', '2026-01-08'],
  ['2202', 'party:0003', 'V-001', 0, 40000, '2025-12-15', '2026-01-15'],
  ['2202', 'party:0004', 'V-002', 0, 20000, '2025-12-10', '2026-01-10'],
];

// 辅助资料
const PARTIES = [
  ['0001', '示例甲建设公司', 1, 0],
  ['0002', '示例丁实业公司', 1, 0],
  ['0003', '示例乙技术公司', 0, 1],
  ['0004', '示例丙设备公司', 0, 1],
];
const DEPARTMENTS = [['01', '综合管理部'], ['02', '工程服务部']];
const PROJECTS = [['01', '园区咨询项目'], ['02', '厂房技术服务项目']];
const EMPLOYEES = [['E00001', '王宁'], ['E00002', '李欣'], ['E00003', '赵敏'], ['E00004', '陈立']];

// 40 张凭证 [日期, 摘要, is_red, [lines...]]，line = [方向, 科目code, 金额, aux]
// aux = {p:partyCode, e:employeeCode, d:deptCode, pr:projectCode, item}
const VOUCHERS = [
  ['2026-01-03', '收回甲公司部分旧欠款', 0, [
    ['debit', '100201', 40000, {}],
    ['credit', '1122', 40000, { p: '0001', item: 'C-001' }],
  ]],
  ['2026-01-04', '支付乙公司部分旧服务款', 0, [
    ['debit', '2202', 25000, { p: '0003', item: 'V-001' }],
    ['credit', '100201', 25000, {}],
  ]],
  ['2026-01-05', '发放上年十二月工资', 0, [
    ['debit', '2211', 20000, {}],
    ['credit', '100201', 20000, {}],
  ]],
  ['2026-01-05', '缴清期初未交增值税', 0, [
    ['debit', '222101', 5000, {}],
    ['credit', '100201', 5000, {}],
  ]],
  ['2026-01-06', '基本户转入一般户', 0, [
    ['debit', '100202', 30000, {}],
    ['credit', '100201', 30000, {}],
  ]],
  ['2026-01-06', '从基本户提取现金', 0, [
    ['debit', '1001', 3000, {}],
    ['credit', '100201', 3000, {}],
  ]],
  ['2026-01-08', '王宁报销并退回备用金', 0, [
    ['debit', '660201', 5000, {}],
    ['debit', '1001', 1000, {}],
    ['credit', '1221', 6000, { e: 'E00001', item: 'E-001' }],
  ]],
  ['2026-01-08', '李欣报销并补付现金', 0, [
    ['debit', '660201', 4500, {}],
    ['credit', '1221', 4000, { e: 'E00002', item: 'E-002' }],
    ['credit', '1001', 500, {}],
  ]],
  ['2026-01-09', '现金购买办公用品', 0, [
    ['debit', '660202', 800, {}],
    ['credit', '1001', 800, {}],
  ]],
  ['2026-01-10', '支付当月办公室租金', 0, [
    ['debit', '660203', 6000, {}],
    ['credit', '100201', 6000, {}],
  ]],
  ['2026-01-12', '确认乙公司外协服务成本', 0, [
    ['debit', '6401', 20000, { pr: '01' }],
    ['debit', '222102', 1200, {}],
    ['credit', '2202', 21200, { p: '0003', item: 'V-003' }],
  ]],
  ['2026-01-15', '确认甲公司本月咨询收入', 0, [
    ['debit', '1122', 106000, { p: '0001', pr: '01', item: 'C-003' }],
    ['credit', '6001', 100000, { p: '0001', pr: '01' }],
    ['credit', '222103', 6000, {}],
  ]],
  ['2026-01-16', '甲公司一次付款结清两项欠款', 0, [
    ['debit', '100201', 70000, {}],
    ['credit', '1122', 70000, { p: '0001', item: 'C-001/C-003' }],
  ]],
  ['2026-01-17', '丁公司付款并发生多付款', 0, [
    ['debit', '100201', 35000, {}],
    ['credit', '1122', 30000, { p: '0002', item: 'C-002' }],
    ['credit', '224101', 5000, {}],
  ]],
  ['2026-01-18', '退回丁公司部分多付款', 0, [
    ['debit', '224101', 2000, {}],
    ['credit', '100201', 2000, {}],
  ]],
  ['2026-01-20', '预付款购买的设备交付', 0, [
    ['debit', '1601', 30000, {}],
    ['debit', '222102', 3900, {}],
    ['credit', '1123', 20000, { p: '0004', item: 'A-001' }],
    ['credit', '100201', 13900, {}],
  ]],
  ['2026-01-21', '支付项目履约保证金', 0, [
    ['debit', '1221', 10000, { p: '0001', item: 'G-001' }],
    ['credit', '100202', 10000, {}],
  ]],
  ['2026-01-22', '收到股东现金增资', 0, [
    ['debit', '100202', 50000, {}],
    ['credit', '4001', 50000, {}],
  ]],
  ['2026-01-22', '新增短期借款', 0, [
    ['debit', '100201', 20000, {}],
    ['credit', '2001', 20000, {}],
  ]],
  ['2026-01-23', '演示已记账差错原凭证（错记办公费）', 0, [
    ['debit', '660202', 1200, {}],
    ['credit', '100201', 1200, {}],
  ]],
  ['2026-01-24', '红字全额冲回错记凭证', 1, [
    ['debit', '660202', -1200, {}],
    ['credit', '100201', -1200, {}],
  ]],
  ['2026-01-24', '按正确科目补记全年保险', 0, [
    ['debit', '190201', 1200, {}],
    ['credit', '100201', 1200, {}],
  ]],
  ['2026-01-25', '银行手续费补记', 0, [
    ['debit', '660301', 100, {}],
    ['credit', '100201', 100, {}],
  ]],
  ['2026-01-25', '银行存款利息补记', 0, [
    ['debit', '100201', 200, {}],
    ['credit', '660302', 200, {}],
  ]],
  ['2026-01-27', '确认已验收服务的价款折让（红字）', 1, [
    ['debit', '1122', -1060, { p: '0001', item: 'C-003' }],
    ['credit', '6001', -1000, { p: '0001', pr: '01' }],
    ['credit', '222103', -60, {}],
  ]],
  ['2026-01-28', '支付乙公司新旧两笔款项', 0, [
    ['debit', '2202', 26200, { p: '0003', item: 'V-001/V-003' }],
    ['credit', '100201', 26200, {}],
  ]],
  ['2026-01-31', '计提本月工资', 0, [
    ['debit', '6401', 20000, { pr: '01', d: '02' }],
    ['debit', '660204', 10000, { d: '01' }],
    ['credit', '2211', 30000, {}],
  ]],
  ['2026-01-31', '发放本月部分工资', 0, [
    ['debit', '2211', 18000, {}],
    ['credit', '100201', 18000, {}],
  ]],
  ['2026-01-31', '月末发现现金盘亏', 0, [
    ['debit', '1901', 100, {}],
    ['credit', '1001', 100, {}],
  ]],
  ['2026-01-31', '批准现金盘亏处理', 0, [
    ['debit', '660205', 100, {}],
    ['credit', '1901', 100, {}],
  ]],
  ['2026-01-31', '摊销本月保险', 0, [
    ['debit', '660206', 100, {}],
    ['credit', '190201', 100, {}],
  ]],
  ['2026-01-31', '计提旧设备折旧', 0, [
    ['debit', '660207', 2500, {}],
    ['credit', '1602', 2500, {}],
  ]],
  ['2026-01-31', '计提应收账款坏账准备', 0, [
    ['debit', '6702', 1000, {}],
    ['credit', '1231', 1000, {}],
  ]],
  ['2026-01-31', '计提旧银行借款利息', 0, [
    ['debit', '660303', 300, {}],
    ['credit', '2231', 300, {}],
  ]],
  ['2026-01-31', '归还部分银行借款并付息', 0, [
    ['debit', '2001', 10000, {}],
    ['debit', '2231', 300, {}],
    ['credit', '100201', 10300, {}],
  ]],
  ['2026-01-31', '支付丙公司旧设备尾款', 0, [
    ['debit', '2202', 3000, { p: '0004', item: 'V-002' }],
    ['credit', '100202', 3000, {}],
  ]],
  ['2026-01-31', '结转本月应交增值税', 0, [
    ['debit', '222104', 840, {}],
    ['credit', '222101', 840, {}],
  ]],
  ['2026-01-31', '确认本月所得税', 0, [
    ['debit', '6801', 7200, {}],
    ['debit', '1811', 250, {}],
    ['credit', '222105', 7450, {}],
  ]],
  ['2026-01-31', '月末结转收入及收益', 0, [
    ['debit', '6001', 99000, {}],
    ['debit', '660302', 200, {}],
    ['credit', '4103', 99200, {}],
  ]],
  ['2026-01-31', '月末结转成本费用', 0, [
    ['debit', '4103', 77600, {}],
    ['credit', '660201', 9500, {}],
    ['credit', '660202', 800, {}],
    ['credit', '660203', 6000, {}],
    ['credit', '6401', 40000, {}],
    ['credit', '660301', 100, {}],
    ['credit', '660204', 10000, {}],
    ['credit', '660205', 100, {}],
    ['credit', '660206', 100, {}],
    ['credit', '660207', 2500, {}],
    ['credit', '6702', 1000, {}],
    ['credit', '660303', 300, {}],
    ['credit', '6801', 7200, {}],
  ]],
];

// 银行流水 [账户类型, 流水号, 日期, 金额, 摘要]
const BANK_STATEMENTS = [
  ['basic', 'B001', '2026-01-02', 5000, '期初账收银未收清算'],
  ['basic', 'B002', '2026-01-02', -3000, '期初账付银未付清算'],
  ['basic', 'B003', '2026-01-03', 40000, 'J01'],
  ['basic', 'B004', '2026-01-04', -25000, 'J02'],
  ['basic', 'B005', '2026-01-05', -20000, 'J03'],
  ['basic', 'B006', '2026-01-05', -5000, 'J04'],
  ['general', 'G001', '2026-01-06', 30000, 'J05'],
  ['basic', 'B007', '2026-01-06', -30000, 'J05'],
  ['basic', 'B008', '2026-01-06', -3000, 'J06'],
  ['basic', 'B009', '2026-01-10', -6000, 'J10'],
  ['basic', 'B010', '2026-01-16', 70000, 'J13'],
  ['basic', 'B011', '2026-01-17', 35000, 'J14'],
  ['basic', 'B012', '2026-01-18', -2000, 'J15'],
  ['basic', 'B013', '2026-01-20', -13900, 'J16'],
  ['general', 'G002', '2026-01-21', -10000, 'J17'],
  ['general', 'G003', '2026-01-22', 50000, 'J18'],
  ['basic', 'B014', '2026-01-22', 20000, 'J19'],
  ['basic', 'B015', '2026-01-23', -1200, 'J20'],
  ['basic', 'B016', '2026-01-25', -100, 'J23'],
  ['basic', 'B017', '2026-01-25', 200, 'J24'],
  ['basic', 'B018', '2026-01-28', -26200, 'J26'],
  ['basic', 'B019', '2026-01-31', -18000, 'J28'],
  ['basic', 'B020', '2026-01-31', -10300, 'J35'],
];

// 预算
const BUDGET = [
  ['2026年年初预算示例', '2026-01', '6001', null, null, 100000],
  ['2026年年初预算示例', '2026-01', '660203', null, null, 6000],
  ['2026年年初预算示例', '2026-01', '660202', null, null, 1000],
  ['2026年年初预算示例', '2026-01', '660207', null, null, 2500],
];

export function seedTestAccount(db) {
  ensureDefaultUsers(db);
  const wangning = uid(db, 'wangning');
  const zhaomin = uid(db, 'admin');

  // 1. 公司
  const info = db.prepare(
    `INSERT INTO company(name, short_name, credit_code, book_name, main_business, company_type, standard, vat_status, currency, enabled_date, original_cutoff_date, voucher_prefix, status, enabled_by, enabled_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'enabled',?,datetime('now','localtime'))`
  ).run('明理工程技术服务有限公司（虚构）', '明理技术', null, '明理技术服务测试账套A', '工程技术咨询、现场技术服务；按项目归集服务成本', '境内非上市一般企业', '企业会计准则', '一般纳税人', 'CNY', '2026-01-01', '2025-12-31', '记', zhaomin);
  const companyId = Number(info.lastInsertRowid);

  // 2. 科目
  const accId = {};
  {
    const ins = db.prepare(
      `INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order) VALUES(?,?,?,?,?,?,?,1,1,?,0)`
    );
    for (const [code, name, category, direction, aux] of ACCOUNTS) {
      let parentId = null, level = 1;
      if (code.length > 4) {
        const pc = code.slice(0, -2);
        if (accId[pc]) { parentId = accId[pc]; level = 2; }
      }
      const r = ins.run(companyId, code, name, parentId, level, category, direction, JSON.stringify(aux));
      accId[code] = Number(r.lastInsertRowid);
    }
    db.prepare(`UPDATE account SET is_leaf=CASE WHEN EXISTS(SELECT 1 FROM account c WHERE c.parent_id=account.id AND c.company_id=?) THEN 0 ELSE 1 END WHERE company_id=?`).run(companyId, companyId);
  }

  // 3. 辅助资料
  const partyId = {}, deptId = {}, projId = {}, empId = {};
  for (const [code, name, isC, isS] of PARTIES) {
    partyId[code] = Number(db.prepare('INSERT INTO party(company_id, code, name, is_customer, is_supplier) VALUES(?,?,?,?,?)').run(companyId, code, name, isC, isS).lastInsertRowid);
  }
  for (const [code, name] of DEPARTMENTS) deptId[code] = Number(db.prepare('INSERT INTO department(company_id, code, name) VALUES(?,?,?)').run(companyId, code, name).lastInsertRowid);
  for (const [code, name] of PROJECTS) projId[code] = Number(db.prepare('INSERT INTO project(company_id, code, name) VALUES(?,?,?)').run(companyId, code, name).lastInsertRowid);
  for (const [code, name] of EMPLOYEES) empId[code] = Number(db.prepare('INSERT INTO employee(company_id, code, name) VALUES(?,?,?)').run(companyId, code, name).lastInsertRowid);

  // 4. 期初余额
  {
    const insT = db.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount) VALUES(?,?, 'total', ?,?)`);
    for (const [code, d, c] of OPENING_TOTAL) insT.run(companyId, accId[code], round2(d), round2(c));
    const insD = db.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, aux_employee_id, item_no, occur_date, due_date) VALUES(?,?, 'detail', ?,?,?,?,?,?,?)`);
    for (const [code, ref, item, d, c, occ, due] of OPENING_DETAIL) {
      let party = null, emp = null;
      if (ref.startsWith('party:')) party = partyId[ref.slice(6)];
      else if (ref.startsWith('employee:')) emp = empId[ref.slice(9)];
      insD.run(companyId, accId[code], round2(d), round2(c), party, emp, item, occ, due);
    }
    // 年初余额同步
    const insY = db.prepare(`INSERT INTO year_opening_balance(company_id, account_id, debit_amount, credit_amount) VALUES(?,?,?,?)`);
    for (const [code, d, c] of OPENING_TOTAL) insY.run(companyId, accId[code], round2(d), round2(c));
  }

  // 5. 银行账户
  const bankBasic = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, account_holder, bank_name, branch_name, currency, opening_book_balance, opening_statement_balance) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(companyId, accId['100201'], '基本户', '6222020100000001', '明理技术服务有限公司', '工商银行', '北京中关村支行', 'CNY', 200000, 198000).lastInsertRowid);
  const bankGeneral = Number(db.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, account_holder, bank_name, branch_name, currency, opening_book_balance, opening_statement_balance) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(companyId, accId['100202'], '一般户', '6222020200000002', '明理技术服务有限公司', '工商银行', '北京中关村支行', 'CNY', 100000, 100000).lastInsertRowid);

  // 6. 40 张凭证（已记账）
  const insV = db.prepare(`INSERT INTO voucher(company_id, period, voucher_no, voucher_type, voucher_date, summary, attach_count, status, is_red, created_by, submitted_by, approved_by, posted_by, submitted_at, approved_at, posted_at) VALUES(?,?,?,?,?,?,0,'posted',?,?,?,?,?,datetime('now','localtime'),datetime('now','localtime'),datetime('now','localtime'))`);
  const insL = db.prepare(`INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, due_date) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const voucherIdByNo = {};
  VOUCHERS.forEach((v, idx) => {
    const [date, summary, isRed, lines] = v;
    const no = idx + 1;
    const period = date.slice(0, 7);
    const vid = Number(insV.run(companyId, period, no, '记', date, summary, isRed ? 1 : 0, wangning, wangning, zhaomin, wangning).lastInsertRowid);
    voucherIdByNo[no] = vid;
    lines.forEach((L, i) => {
      const [dir, code, amount, aux] = L;
      insL.run(vid, i + 1, dir, accId[code], round2(amount), aux.p ? partyId[aux.p] : null, aux.e ? empId[aux.e] : null, aux.d ? deptId[aux.d] : null, aux.pr ? projId[aux.pr] : null, aux.item || null, null);
    });
  });

  // J36 设备尾款付款 → 投资活动（购建固定资产支付的现金）
  db.prepare(`UPDATE voucher_line SET cash_flow_type='invest_fixed' WHERE voucher_id=? AND account_id=?`).run(voucherIdByNo[36], accId['100202']);

  // 冲销/更正关联关系（需求书 3.6(3)）
  // J21 红字全额冲回 J20（错记办公费）
  db.prepare(`UPDATE voucher SET correction_of=?, reverse_of=? WHERE id=?`).run(voucherIdByNo[20], voucherIdByNo[20], voucherIdByNo[21]);
  // J25 价款折让更正 J12（咨询收入）
  db.prepare(`UPDATE voucher SET correction_of=? WHERE id=?`).run(voucherIdByNo[12], voucherIdByNo[25]);

  // 为预置凭证补一条导入留痕（演示操作明细非空）
  {
    const insAudit = db.prepare(`INSERT INTO audit_log(company_id, user_id, username, action, entity, entity_id, detail) VALUES(?,?,?,?,?,?,?)`);
    for (let no = 1; no <= 40; no++) {
      insAudit.run(companyId, zhaomin, '赵敏', 'seed_import', 'voucher', voucherIdByNo[no], '测试账套预置（批量导入已记账凭证）');
    }
  }

  // 7. 往来核销（第4.1节）
  const insS = db.prepare(`INSERT INTO settlement(company_id, account_id, party_id, employee_id, item_no, src_type, src_id, pay_type, pay_id, amount, settle_date, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  // 找期初明细 src 与分录行 pay
  const openId = (code, item) => db.prepare('SELECT id FROM opening_balance WHERE company_id=? AND account_id=? AND item_no=? AND kind=\'detail\'').get(companyId, accId[code], item)?.id;
  const lineIdOf = (voucherNo, code) => db.prepare('SELECT vl.id FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE v.voucher_no=? AND v.company_id=? AND vl.account_id=? LIMIT 1').get(voucherNo, companyId, accId[code])?.id;

  function settle(account, partyOrEmp, item, srcRef, payRef, amount, date) {
    const srcType = srcRef.type, srcId = srcRef.id;
    const payType = payRef.type, payId = payRef.id;
    const isParty = partyOrEmp.startsWith('p:');
    const pv = isParty ? partyId[partyOrEmp.slice(2)] : null;
    const ev = isParty ? null : empId[partyOrEmp.slice(2)];
    insS.run(companyId, accId[account], pv, ev, item, srcType, srcId, payType, payId, amount, date, zhaomin);
  }

  // J01 核销甲 C-001 40000；J13 甲旧款10000+新款60000；J14 丁30000；J25 甲新款减少1060
  settle('1122', 'p:0001', 'C-001', { type: 'opening', id: openId('1122', 'C-001') }, { type: 'line', id: lineIdOf(1, '1122') }, 40000, '2026-01-03');
  settle('1122', 'p:0001', 'C-001', { type: 'opening', id: openId('1122', 'C-001') }, { type: 'line', id: lineIdOf(13, '1122') }, 10000, '2026-01-16');
  settle('1122', 'p:0001', 'C-003', { type: 'line', id: lineIdOf(12, '1122') }, { type: 'line', id: lineIdOf(13, '1122') }, 60000, '2026-01-16');
  settle('1122', 'p:0002', 'C-002', { type: 'opening', id: openId('1122', 'C-002') }, { type: 'line', id: lineIdOf(14, '1122') }, 30000, '2026-01-17');
  // J25 红字减少 C-003（作为结算项）
  settle('1122', 'p:0001', 'C-003', { type: 'line', id: lineIdOf(12, '1122') }, { type: 'line', id: lineIdOf(25, '1122') }, 1060, '2026-01-27');
  // J02/J26 乙 V-001, V-003；J36 丙 V-002
  settle('2202', 'p:0003', 'V-001', { type: 'opening', id: openId('2202', 'V-001') }, { type: 'line', id: lineIdOf(2, '2202') }, 25000, '2026-01-04');
  settle('2202', 'p:0003', 'V-001', { type: 'opening', id: openId('2202', 'V-001') }, { type: 'line', id: lineIdOf(26, '2202') }, 15000, '2026-01-28');
  settle('2202', 'p:0003', 'V-003', { type: 'line', id: lineIdOf(11, '2202') }, { type: 'line', id: lineIdOf(26, '2202') }, 11200, '2026-01-28');
  settle('2202', 'p:0004', 'V-002', { type: 'opening', id: openId('2202', 'V-002') }, { type: 'line', id: lineIdOf(36, '2202') }, 3000, '2026-01-31');
  // 预付 A-001 使用
  settle('1123', 'p:0004', 'A-001', { type: 'opening', id: openId('1123', 'A-001') }, { type: 'line', id: lineIdOf(16, '1123') }, 20000, '2026-01-20');
  // 备用金清算
  settle('1221', 'e:E00001', 'E-001', { type: 'opening', id: openId('1221', 'E-001') }, { type: 'line', id: lineIdOf(7, '1221') }, 6000, '2026-01-08');
  settle('1221', 'e:E00002', 'E-002', { type: 'opening', id: openId('1221', 'E-002') }, { type: 'line', id: lineIdOf(8, '1221') }, 4000, '2026-01-08');

  // 8. 银行流水
  const insBS = db.prepare(`INSERT INTO bank_statement(company_id, bank_account_id, statement_no, statement_date, amount, summary, matched_status) VALUES(?,?,?,?,?,?,?)`);
  for (const [type, no, date, amount, summary] of BANK_STATEMENTS) {
    const bankId = type === 'basic' ? bankBasic : bankGeneral;
    const status = (no === 'B001' || no === 'B002') ? 'opening' : 'unmatched';
    insBS.run(companyId, bankId, no, date, amount, summary, status);
  }

  // 9. 银行勾对（流水 ↔ 分录，除期初未达、J36 未达、J20/J21/J22 特殊组）
  const insM = db.prepare(`INSERT INTO bank_match(company_id, bank_statement_id, voucher_line_id, amount, matched_by) VALUES(?,?,?,?,?)`);
  function matchBank(statementNo, voucherNo, accountCode) {
    const st = db.prepare('SELECT * FROM bank_statement WHERE company_id=? AND statement_no=?').get(companyId, statementNo);
    const vl = db.prepare('SELECT vl.id, vl.direction, vl.amount FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE v.company_id=? AND v.voucher_no=? AND vl.account_id=? LIMIT 1').get(companyId, voucherNo, accId[accountCode]);
    if (st && vl) insM.run(companyId, st.id, vl.id, Math.abs(round2(vl.amount)), zhaomin);
  }
  const bankMatches = [
    ['B003', 1, '100201'], ['B004', 2, '100201'], ['B005', 3, '100201'], ['B006', 4, '100201'],
    ['G001', 5, '100202'], ['B007', 5, '100201'], ['B008', 6, '100201'], ['B009', 10, '100201'],
    ['B010', 13, '100201'], ['B011', 14, '100201'], ['B012', 15, '100201'], ['B013', 16, '100201'],
    ['G002', 17, '100202'], ['G003', 18, '100202'], ['B014', 19, '100201'],
    ['B016', 23, '100201'], ['B017', 24, '100201'], ['B018', 26, '100201'], ['B019', 28, '100201'], ['B020', 35, '100201'],
  ];
  for (const [sn, vn, code] of bankMatches) matchBank(sn, vn, code);
  // B015 保险：匹配 J22（正确补记）
  matchBank('B015', 22, '100201');

  // 10. 预算
  const insB = db.prepare(`INSERT INTO budget(company_id, version, period, account_id, department_id, project_id, amount, created_by) VALUES(?,?,?,?,?,?,?,?)`);
  for (const [version, period, code, d, p, amount] of BUDGET) insB.run(companyId, version, period, accId[code], d ? deptId[d] : null, p ? projId[p] : null, amount, zhaomin);

  // 11. 结账
  db.prepare(`INSERT INTO accounting_period(company_id, period, status, closed_by, closed_at) VALUES(?,?, 'closed', ?, datetime('now','localtime'))`).run(companyId, '2026-01', zhaomin);

  // 12. 授权所有用户
  const allUsers = db.prepare('SELECT id FROM user').all();
  for (const u of allUsers) {
    db.prepare('INSERT OR IGNORE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)').run(u.id, companyId, '{}');
  }

  return { companyId, name: '明理技术服务测试账套A' };
}

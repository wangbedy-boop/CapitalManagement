// server/auth.js — 认证、会话与权限
import { hashPassword, verifyPassword } from './util.js';
import { randomBytes } from 'node:crypto';

// 角色 → 能力集合
export const ROLE_CAPS = {
  // 财务负责人兼审核（赵敏）
  admin: [
    'master_data', 'voucher_create', 'voucher_submit', 'voucher_review',
    'voucher_post', 'voucher_void', 'correction_approve', 'close',
    'backup', 'backup_restore', 'backup_view', 'export', 'export_sensitive',
    'bank_import', 'bank_match', 'cash_count', 'view', 'view_salary', 'view_report',
    'manage_users', 'init_confirm',
    'sale_view', 'sale_quote', 'sale_order', 'sale_invoice', 'sale_receipt',
    'sale_credit', 'sale_approve', 'sale_config',
    'purchase_view', 'warehouse_view',
  ],
  // 记账会计（王宁）
  accountant: [
    'master_data', 'voucher_create', 'voucher_submit', 'voucher_post',
    'voucher_void', 'export', 'backup_view', 'view', 'view_report',
    'sale_view', 'sale_invoice', 'sale_receipt', 'sale_credit', 'sale_config',
    'purchase_view', 'warehouse_view',
  ],
  // 出纳（李欣）
  cashier: [
    'bank_import', 'bank_match', 'cash_count', 'view',
    'sale_view', 'sale_receipt',
    'purchase_view', 'warehouse_view',
  ],
  // 公司负责人（陈立）
  viewer: [
    'view_report', 'view',
    'sale_view',
    'purchase_view', 'warehouse_view',
  ],
  // 软件维护（周工）
  maintainer: [],
  // 销售员（孙悦）
  salesperson: [
    'sale_view', 'sale_quote', 'sale_order', 'sale_credit',
  ],
  // 销售主管（林涛）
  sales_manager: [
    'sale_view', 'sale_quote', 'sale_order', 'sale_invoice',
    'sale_credit', 'sale_approve',
  ],
  // 采购员（周明）
  purchaser: [
    'purchase_view', 'purchase_order', 'purchase_receive', 'purchase_invoice',
    'purchase_payment', 'purchase_credit',
  ],
  // 采购主管（李悦）
  purchase_manager: [
    'purchase_view', 'purchase_order', 'purchase_receive', 'purchase_invoice',
    'purchase_payment', 'purchase_credit', 'purchase_approve', 'purchase_config',
  ],
  // 仓库管理员（陈涛）
  warehouse_keeper: [
    'warehouse_view', 'warehouse_in', 'warehouse_out', 'warehouse_config',
  ],
};

export const ALL_ROLES = Object.keys(ROLE_CAPS);

export const ROLE_LABELS = {
  admin: '财务负责人',
  accountant: '记账会计',
  cashier: '出纳',
  viewer: '公司负责人',
  maintainer: '软件维护',
  salesperson: '销售员',
  sales_manager: '销售主管',
  purchaser: '采购员',
  purchase_manager: '采购主管',
  warehouse_keeper: '仓管员',
};

// 能力清单（供用户权限界面勾选）
export const CAPABILITIES = [
  { key: 'master_data', label: '维护基础资料', group: '基础资料' },
  { key: 'voucher_create', label: '制单', group: '凭证' },
  { key: 'voucher_submit', label: '提交审核', group: '凭证' },
  { key: 'voucher_review', label: '审核', group: '凭证' },
  { key: 'voucher_post', label: '记账', group: '凭证' },
  { key: 'voucher_void', label: '作废未记账凭证', group: '凭证' },
  { key: 'correction_approve', label: '批准更正', group: '凭证' },
  { key: 'close', label: '结账/反结账', group: '期末' },
  { key: 'init_confirm', label: '建账确认', group: '建账' },
  { key: 'bank_import', label: '银行流水导入', group: '银行' },
  { key: 'bank_match', label: '银行勾对', group: '银行' },
  { key: 'cash_count', label: '现金盘点', group: '银行' },
  { key: 'view', label: '查看账务', group: '查询' },
  { key: 'view_salary', label: '查看工资个人明细', group: '查询' },
  { key: 'view_report', label: '查看汇总报表', group: '查询' },
  { key: 'export', label: '导出资料', group: '系统' },
  { key: 'export_sensitive', label: '批量导出敏感资料', group: '系统' },
  { key: 'backup', label: '备份', group: '系统' },
  { key: 'backup_restore', label: '恢复备份', group: '系统' },
  { key: 'backup_view', label: '查看备份结果', group: '系统' },
  { key: 'manage_users', label: '用户与权限管理', group: '系统' },
  { key: 'sale_view', label: '查看销售单据', group: '销售' },
  { key: 'sale_quote', label: '销售报价', group: '销售' },
  { key: 'sale_order', label: '销售订单与交付', group: '销售' },
  { key: 'sale_invoice', label: '销售结算与推财务', group: '销售' },
  { key: 'sale_receipt', label: '销售收款登记', group: '销售' },
  { key: 'sale_credit', label: '退货折让申请', group: '销售' },
  { key: 'sale_approve', label: '销售审批', group: '销售' },
  { key: 'sale_config', label: '商品与科目映射维护', group: '销售' },
  { key: 'purchase_view', label: '查看采购单据', group: '采购' },
  { key: 'purchase_order', label: '采购订单与收货', group: '采购' },
  { key: 'purchase_receive', label: '采购收货验收', group: '采购' },
  { key: 'purchase_invoice', label: '采购结算与推财务', group: '采购' },
  { key: 'purchase_payment', label: '采购付款登记', group: '采购' },
  { key: 'purchase_credit', label: '采购退货折让申请', group: '采购' },
  { key: 'purchase_approve', label: '采购审批', group: '采购' },
  { key: 'purchase_config', label: '采购物料与科目映射维护', group: '采购' },
  { key: 'warehouse_view', label: '查看仓库单据', group: '仓库' },
  { key: 'warehouse_in', label: '仓库入库', group: '仓库' },
  { key: 'warehouse_out', label: '仓库出库', group: '仓库' },
  { key: 'warehouse_config', label: '仓库档案维护', group: '仓库' },
];

// 会话：token -> { userId, expiresAt }
const sessions = new Map();
const SESSION_TTL = 30 * 60 * 1000; // 30 分钟

function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (v.expiresAt < now) sessions.delete(k);
  }
}

export function createSession(userId) {
  pruneSessions();
  const token = randomBytes(32).toString('hex');
  sessions.set(token, { userId, expiresAt: Date.now() + SESSION_TTL });
  return token;
}

export function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  // 滑动续期
  s.expiresAt = Date.now() + SESSION_TTL;
  return s;
}

export function destroySession(token) {
  if (token) sessions.delete(token);
}

// 合并用户在某账套的能力
export function getCaps(db, user, companyId) {
  if (!user || user.status !== 'active') return new Set();
  const base = new Set(ROLE_CAPS[user.role] || []);
  if (companyId) {
    const uc = db.prepare('SELECT permissions FROM user_company WHERE user_id=? AND company_id=?').get(user.id, companyId);
    if (uc) {
      try {
        const extra = JSON.parse(uc.permissions || '{}');
        // permissions: { grant: [caps], deny: [caps], view_salary: true }
        for (const c of extra.grant || []) base.add(c);
        for (const c of extra.deny || []) base.delete(c);
      } catch { /* ignore */ }
    }
  }
  return base;
}

export function can(user, caps, capability) {
  return caps.has(capability);
}

// 初始化默认账号（若不存在）
export function ensureDefaultUsers(db) {
  const users = [
    { username: 'admin',  password: 'admin123', name: '赵敏', role: 'admin' },
    { username: 'wangning', password: 'wang123', name: '王宁', role: 'accountant' },
    { username: 'lixin',  password: 'li123', name: '李欣', role: 'cashier' },
    { username: 'chenli', password: 'chen123', name: '陈立', role: 'viewer' },
    { username: 'zhougong', password: 'zhou123', name: '周工', role: 'maintainer' },
    { username: 'lintao', password: 'lin123', name: '林涛', role: 'sales_manager' },
    { username: 'sunyue', password: 'sun123', name: '孙悦', role: 'salesperson' },
    // 采购/仓库演示账号（周明-采购员、李悦-采购主管、陈涛-仓管员）
    { username: 'zhouming', password: 'zhou123', name: '周明', role: 'purchaser' },
    { username: 'chentao',  password: 'chen123', name: '陈涛', role: 'warehouse_keeper' },
    { username: 'liyue',    password: 'li123',   name: '李悦', role: 'purchase_manager' },
  ];
  const ins = db.prepare('INSERT OR IGNORE INTO user(username, password_hash, name, role) VALUES(?,?,?,?)');
  for (const u of users) {
    ins.run(u.username, hashPassword(u.password), u.name, u.role);
  }
  // 建立默认账套权限（对所有 company 开放，权限用 JSON 留空表示按角色）
  const companies = db.prepare('SELECT id FROM company').all();
  const insUc = db.prepare('INSERT OR IGNORE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)');
  for (const c of companies) {
    for (const u of db.prepare('SELECT id FROM user').all()) {
      insUc.run(u.id, c.id, '{}');
    }
  }
}

export function grantCompanyAccess(db, userId, companyId, permissions = {}) {
  db.prepare('INSERT OR REPLACE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)')
    .run(userId, companyId, JSON.stringify(permissions));
}

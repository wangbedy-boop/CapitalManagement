// js/app.js — 认证、布局、路由、首页
import { api, get, post, setToken, setCompanyId, getCompanyId, toast, fmt, esc, statusLabel } from './api.js';
import * as V from './views.js';
import * as SV from './sale-views.js';
import * as PV from './purchase-views.js';
import * as WV from './warehouse-views.js';
import { initAssistant, setAssistantVisible, loadAssistantHistory, resetAssistant } from './assistant.js';

let currentUser = null;

const NAV = [
  { group: '工作台', items: [['dashboard', '首页 / 待办', '#/dashboard']] },
  { group: '基础资料', items: [
    ['company', '账套与建账', '#/company'],
    ['accounts', '会计科目', '#/accounts'],
    ['bank_accounts', '银行账户', '#/bank-accounts'],
    ['tax', '税率管理', '#/tax'],
    ['aux', '组织与项目（部门/员工/项目）', '#/aux'],
  ]},
  { group: '凭证', items: [
    ['vouchers', '凭证管理', '#/vouchers'],
    ['voucher_new', '录入凭证', '#/voucher/new'],
    ['recurring', '周期性凭证', '#/recurring'],
  ]},
  { group: '账簿与报表', items: [
    ['ledger', '账簿查询', '#/ledger'],
    ['settlement', '往来核销', '#/settlement'],
    ['bank', '银行对账', '#/bank'],
    ['reports', '财务报表', '#/reports'],
  ]},
  { group: '销售管理', items: [
    ['customers', '客户', '#/customers'],
    ['sale_items', '商品目录', '#/sale-items'],
    ['sale_config', '销售科目映射', '#/sale-config'],
    ['sale_quotes', '销售报价', '#/sale-quotes'],
    ['sale_orders', '销售订单与交付', '#/sale-orders'],
    ['sale_invoices', '销售结算单', '#/sale-invoices'],
    ['sale_receipts', '销售收款', '#/sale-receipts'],
    ['sale_credits', '退货与折让', '#/sale-credits'],
    ['sale_reconcile', '业财对账', '#/sale-reconcile'],
    ['sale_reports', '销售报表', '#/sale-reports'],
  ]},
  { group: '采购管理', items: [
    ['vendors', '供应商', '#/vendors'],
    ['purchase_items', '物料目录', '#/purchase-items'],
    ['purchase_config', '采购科目映射', '#/purchase-config'],
    ['purchase_orders', '采购订单', '#/purchase-orders'],
    ['purchase_receipts', '采购收货', '#/purchase-receipts'],
    ['purchase_invoices', '采购结算单', '#/purchase-invoices'],
    ['purchase_credits', '采购退货', '#/purchase-credits'],
    ['purchase_payments', '采购付款', '#/purchase-payments'],
  ]},
  { group: '仓库管理', items: [
    ['warehouses', '仓库档案', '#/warehouses'],
    ['stock_entries', '库存单据', '#/stock-entries'],
    ['stock', '库存报表与业财对账', '#/stock'],
  ]},
  { group: '期末处理', items: [
    ['close', '期末处理', '#/close'],
    ['budget', '预算管理', '#/budget'],
  ]},
  { group: '系统', items: [
    ['users', '用户与权限', '#/users'],
    ['import', '导入导出', '#/import'],
    ['backup', '备份恢复', '#/backup'],
  ]},
];

const CAP_NAV = {
  dashboard: null,
  company: 'master_data',
  accounts: 'master_data',
  aux: 'master_data',
  bank_accounts: 'master_data',
  vouchers: 'voucher_create',
  voucher_new: 'voucher_create',
  ledger: 'view',
  settlement: 'view',
  bank: 'view',
  close: 'view',
  reports: 'view_report',
  budget: 'master_data',
  import: 'master_data',
  backup: 'backup_view',
  users: 'manage_users',
  tax: 'master_data',
  recurring: 'voucher_create',
  sale_items: 'sale_view',
  sale_quotes: 'sale_view',
  sale_orders: 'sale_view',
  sale_invoices: 'sale_view',
  sale_receipts: 'sale_view',
  sale_credits: 'sale_view',
  sale_reconcile: 'sale_view',
  sale_reports: 'sale_view',
  customers: 'sale_view',
  sale_config: 'sale_view',
  purchase_items: 'purchase_view',
  purchase_orders: 'purchase_view',
  purchase_receipts: 'purchase_view',
  purchase_invoices: 'purchase_view',
  purchase_credits: 'purchase_view',
  purchase_payments: 'purchase_view',
  vendors: 'purchase_view',
  purchase_config: 'purchase_view',
  warehouses: 'warehouse_view',
  stock_entries: 'warehouse_view',
  stock: 'warehouse_view',
};

function can(cap) {
  if (!cap) return true;
  const caps = currentUser?.caps || [];
  return caps.includes(cap);
}

function renderSidebar() {
  const el = document.getElementById('sidebar');
  const hash = location.hash || '#/dashboard';
  let html = '';
  for (const g of NAV) {
    html += `<div class="group-title">${g.group}</div>`;
    for (const [key, label, route] of g.items) {
      if (!can(CAP_NAV[key])) continue;
      html += `<button class="nav-item ${hash === route ? 'active' : ''}" data-route="${route}">${label}</button>`;
    }
  }
  el.innerHTML = html;
  el.querySelectorAll('.nav-item').forEach((b) => {
    b.onclick = () => { location.hash = b.dataset.route; };
  });
}

async function renderRoute() {
  const hash = location.hash || '#/dashboard';
  renderSidebar();
  const content = document.getElementById('content');
  const routes = {
    '#/dashboard': V.renderDashboard,
    '#/company': V.renderCompany,
    '#/accounts': V.renderAccounts,
    '#/aux': V.renderAux,
    '#/bank-accounts': V.renderBankAccounts,
    '#/vouchers': V.renderVoucherList,
    '#/ledger': V.renderLedger,
    '#/settlement': V.renderSettlement,
    '#/bank': V.renderBank,
    '#/close': V.renderClose,
    '#/reports': V.renderReports,
    '#/budget': V.renderBudget,
    '#/import': V.renderImport,
    '#/backup': V.renderBackup,
    '#/users': V.renderUsers,
    '#/tax': V.renderTax,
    '#/recurring': V.renderRecurring,
    '#/sale-items': SV.renderSaleItems,
    '#/sale-config': SV.renderSaleConfig,
    '#/customers': SV.renderCustomers,
    '#/sale-quotes': SV.renderSaleQuotes,
    '#/sale-orders': SV.renderSaleOrders,
    '#/sale-invoices': SV.renderSaleInvoices,
    '#/sale-receipts': SV.renderSaleReceipts,
    '#/sale-credits': SV.renderSaleCredits,
    '#/sale-reconcile': SV.renderSaleReconcile,
    '#/sale-reports': SV.renderSaleReports,
    '#/purchase-items': PV.renderPurchaseItems,
    '#/purchase-config': PV.renderPurchaseConfig,
    '#/vendors': PV.renderVendors,
    '#/purchase-orders': PV.renderPurchaseOrders,
    '#/purchase-receipts': PV.renderPurchaseReceipts,
    '#/purchase-invoices': PV.renderPurchaseInvoices,
    '#/purchase-credits': PV.renderPurchaseCreditNotes,
    '#/purchase-payments': PV.renderPurchasePayments,
    '#/warehouses': WV.renderWarehouses,
    '#/stock-entries': WV.renderStockEntries,
    '#/stock': WV.renderStock,
  };
  let fn = routes[hash];
  if (hash.startsWith('#/voucher/new')) fn = V.renderVoucherEdit;
  if (hash.startsWith('#/voucher/')) fn = V.renderVoucherEdit;
  content.innerHTML = '<div class="muted">加载中…</div>';
  try {
    if (fn) await fn(content, currentUser);
    else content.innerHTML = '<div class="card">页面不存在</div>';
  } catch (e) {
    content.innerHTML = `<div class="card"><h2>出错了</h2><div class="error-text">${esc(e.message)}</div></div>`;
  }
}

async function loadCompanies() {
  const data = await get('/api/company');
  const sel = document.getElementById('company-select');
  const cur = getCompanyId();
  sel.innerHTML = '';
  for (const c of data.companies) {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = `${c.book_name}（${c.name}）`;
    if (String(c.id) === cur) opt.selected = true;
    sel.appendChild(opt);
  }
  if (!getCompanyId() && data.companies.length) {
    setCompanyId(data.companies[0].id);
    sel.value = String(data.companies[0].id);
  }
  const statusEl = document.getElementById('company-status');
  const curComp = data.companies.find((c) => String(c.id) === getCompanyId());
  statusEl.textContent = curComp ? (curComp.status === 'enabled' ? '已启用' : '建账中') : '';
  sel.onchange = async () => {
    setCompanyId(sel.value);
    await loadCaps();
    renderRoute();
  };
  await loadCaps();
}

async function loadCaps() {
  try {
    const d = await get('/api/auth/caps');
    currentUser.caps = d.caps || [];
    currentUser.role = d.role;
    document.getElementById('user-role').textContent = roleLabel(d.role);
  } catch {}
}

async function doLogin(e) {
  e.preventDefault();
  const msg = document.getElementById('login-msg');
  msg.textContent = '';
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  try {
    const data = await post('/api/auth/login', { username, password }, { skipAuth: true, noCompany: true });
    setToken(data.token);
    currentUser = data.user;
    currentUser.caps = data.caps || [];
    // 登录后获取当前账套能力
    document.getElementById('login-view').hidden = true;
    document.getElementById('app-view').hidden = false;
    document.getElementById('user-name').textContent = data.user.name;
    document.getElementById('user-role').textContent = roleLabel(data.user.role);
    setAssistantVisible(true);
    await loadCompanies();
    loadAssistantHistory();
    location.hash = '#/dashboard';
    await renderRoute();
  } catch (err) {
    msg.textContent = err.message;
  }
}

function roleLabel(r) {
  return { admin: '财务负责人', accountant: '记账会计', cashier: '出纳', viewer: '公司负责人', maintainer: '软件维护', salesperson: '销售员', sales_manager: '销售主管', purchaser: '采购员', purchase_manager: '采购主管', warehouse_keeper: '仓管员' }[r] || r;
}

async function logout() {
  try { await post('/api/auth/logout', {}, { noCompany: true }); } catch {}
  setToken('');
  currentUser = null;
  setAssistantVisible(false);
  resetAssistant();
  document.getElementById('app-view').hidden = true;
  document.getElementById('login-view').hidden = false;
  location.hash = '#/';
}

export async function refreshCaps() {
  try {
    const me = await get('/api/auth/me', { noCompany: true });
    if (me.user) {
      currentUser = { ...currentUser, name: me.user.name, role: me.user.role };
    }
  } catch {}
}

// 暴露给 views 使用
export function getUser() { return currentUser; }
export function hasCap(cap) { return can(cap); }

// 模态框
export function openModal(title, bodyHtml, opts = {}) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  const modal = document.getElementById('modal');
  modal.classList.toggle('modal-wide', !!opts.wide);
  document.getElementById('modal-mask').hidden = false;
  modal.hidden = false;
}
export function closeModal() {
  document.getElementById('modal-mask').hidden = true;
  const modal = document.getElementById('modal');
  modal.hidden = true;
  modal.classList.remove('modal-wide');
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('login-form').addEventListener('submit', doLogin);
  document.getElementById('logout-btn').addEventListener('click', logout);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-mask').addEventListener('click', closeModal);
  window.addEventListener('hashchange', renderRoute);
  initAssistant();

  const savedToken = localStorage.getItem('token');
  if (savedToken) {
    setToken(savedToken);
    // 尝试恢复会话
    api('GET', '/api/auth/me', undefined, { noCompany: true })
      .then(async (me) => {
        currentUser = me.user;
        currentUser.caps = [];
        document.getElementById('login-view').hidden = true;
        document.getElementById('app-view').hidden = false;
        document.getElementById('user-name').textContent = me.user.name;
        document.getElementById('user-role').textContent = roleLabel(me.user.role);
        setAssistantVisible(true);
        await loadCompanies();
        loadAssistantHistory();
        await renderRoute();
      })
      .catch(() => {
        setToken('');
        document.getElementById('login-view').hidden = false;
      });
  } else {
    document.getElementById('login-view').hidden = false;
  }
});

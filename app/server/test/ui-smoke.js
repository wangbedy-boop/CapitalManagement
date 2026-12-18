// server/test/ui-smoke.js — 前端渲染冒烟测试：逐个渲染函数真实执行，捕获运行时异常
// 用法：node server/test/ui-smoke.js（需先启动 node server/index.js）

const BASE = 'http://127.0.0.1:8787';

// 从 innerHTML 解析 input 的 value 与 select 的第一个 option value
const valueRegistry = {};
function registerValuesFromHtml(html) {
  if (typeof html !== 'string') return;
  const inputRe = /id="([^"]+)"[^>]*\bvalue="([^"]*)"/g;
  let m;
  while ((m = inputRe.exec(html))) valueRegistry[m[1]] = m[2];
  const selectRe = /id="([^"]+)"[\s\S]*?<option value="([^"]*)"/g;
  while ((m = selectRe.exec(html))) {
    if (!(m[1] in valueRegistry)) valueRegistry[m[1]] = m[2];
  }
}

function makeEl(id = 'el') {
  const el = {
    id, _tag: 'div', _innerHTML: '', _value: '',
    textContent: '', hidden: false,
    onclick: null, onchange: null, oninput: null, onsubmit: null,
    dataset: {}, className: '', style: {},
    children: [], lastElementChild: null,
    appendChild(c) { this.children.push(c); return c; },
    remove() {},
    querySelector(sel) { return makeEl(sel); },
    querySelectorAll(sel) { return []; },
    addEventListener() {},
    setAttribute() {},
    getAttribute() { return null; },
    focus() {},
  };
  Object.defineProperty(el, 'value', {
    get() { return valueRegistry[el.id] !== undefined ? valueRegistry[el.id] : el._value; },
    set(v) { el._value = v; },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = v; registerValuesFromHtml(v); },
  });
  return el;
}

const elements = {};
globalThis.document = {
  getElementById(id) { return elements[id] || (elements[id] = makeEl(id)); },
  querySelector(sel) { return makeEl(sel); },
  querySelectorAll(sel) { return []; },
  createElement(tag) { return makeEl(tag); },
  addEventListener() {},
  body: makeEl('body'),
};
globalThis.localStorage = {
  _d: {},
  getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
  setItem(k, v) { this._d[k] = String(v); },
  removeItem(k) { delete this._d[k]; },
};
globalThis.location = { hash: '#/dashboard' };
globalThis.window = globalThis;
globalThis.alert = () => {};
globalThis.confirm = () => true;
globalThis.prompt = () => null;

// 让 fetch 走真实后端
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => realFetch(String(url).startsWith('/') ? BASE + url : url, opts);

async function main() {
  // 登录拿 token
  const login = await realFetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const { token, companies } = await login.json();
  globalThis.localStorage.setItem('token', token);
  globalThis.localStorage.setItem('companyId', String(companies[0].id));

  const V = await import('../../public/js/views.js');
  const SV = await import('../../public/js/sale-views.js');
  const PV = await import('../../public/js/purchase-views.js');
  const WV = await import('../../public/js/warehouse-views.js');

  const cases = [
    ['renderDashboard', () => V.renderDashboard(makeEl())],
    ['renderCompany', () => V.renderCompany(makeEl())],
    ['renderAccounts', () => V.renderAccounts(makeEl())],
    ['renderAux', () => V.renderAux(makeEl())],
    ['renderBankAccounts', () => V.renderBankAccounts(makeEl())],
    ['renderVoucherList', () => V.renderVoucherList(makeEl())],
    ['renderVoucherEdit(new)', () => { location.hash = '#/voucher/new'; return V.renderVoucherEdit(makeEl()); }],
    ['renderVoucherEdit(41)', () => { location.hash = '#/voucher/1'; return V.renderVoucherEdit(makeEl()); }],
    ['renderLedger', () => V.renderLedger(makeEl())],
    ['renderSettlement', () => V.renderSettlement(makeEl())],
    ['renderBank', () => V.renderBank(makeEl())],
    ['renderClose', () => V.renderClose(makeEl())],
    ['renderReports', () => V.renderReports(makeEl())],
    ['renderBudget', () => V.renderBudget(makeEl())],
    ['renderImport', () => V.renderImport(makeEl())],
    ['renderBackup', () => V.renderBackup(makeEl())],
    ['renderUsers', () => V.renderUsers(makeEl())],
    ['renderTax', () => V.renderTax(makeEl())],
    ['renderRecurring', () => V.renderRecurring(makeEl())],
    ['renderSaleItems', () => SV.renderSaleItems(makeEl())],
    ['renderSaleQuotes', () => SV.renderSaleQuotes(makeEl())],
    ['renderSaleOrders', () => SV.renderSaleOrders(makeEl())],
    ['renderSaleInvoices', () => SV.renderSaleInvoices(makeEl())],
    ['renderSaleReceipts', () => SV.renderSaleReceipts(makeEl())],
    ['renderSaleCredits', () => SV.renderSaleCredits(makeEl())],
    ['renderSaleReconcile', () => SV.renderSaleReconcile(makeEl())],
    ['renderSaleReports', () => SV.renderSaleReports(makeEl())],
    ['renderSaleConfig', () => SV.renderSaleConfig(makeEl())],
    ['renderCustomers', () => SV.renderCustomers(makeEl())],
    ['renderPurchaseItems', () => PV.renderPurchaseItems(makeEl())],
    ['renderPurchaseConfig', () => PV.renderPurchaseConfig(makeEl())],
    ['renderVendors', () => PV.renderVendors(makeEl())],
    ['renderPurchaseOrders', () => PV.renderPurchaseOrders(makeEl())],
    ['renderPurchaseReceipts', () => PV.renderPurchaseReceipts(makeEl())],
    ['renderPurchaseInvoices', () => PV.renderPurchaseInvoices(makeEl())],
    ['renderPurchaseCreditNotes', () => PV.renderPurchaseCreditNotes(makeEl())],
    ['renderPurchasePayments', () => PV.renderPurchasePayments(makeEl())],
    ['renderWarehouses', () => WV.renderWarehouses(makeEl())],
    ['renderStockEntries', () => WV.renderStockEntries(makeEl())],
    ['renderStock', () => WV.renderStock(makeEl())],
  ];

  let pass = 0, fail = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      pass++;
      console.log(`  ✓ ${name}`);
    } catch (e) {
      fail++;
      console.log(`  ✗ ${name}  ->  ${e.message}`);
    }
  }
  console.log(`\n前端渲染冒烟测试：通过 ${pass}，失败 ${fail}`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error('测试脚本失败', e); process.exit(1); });

// js/sale-views.js — 销售模块页面（商品/报价/订单/结算/收款/红字/对账）
import { get, post, put, del, toast, fmt, esc } from './api.js';
import { getUser, hasCap, openModal, closeModal } from './app.js';
import { openExportDialog } from './views.js';

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
function companyId() { return localStorage.getItem('companyId') || ''; }
function val(id) { return document.getElementById(id).value; }
const todayStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

// 离开未保存页面提醒
let _dirty = false;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', (e) => { if (_dirty) { e.preventDefault(); e.returnValue = ''; } });
}
function markDirty() { _dirty = true; }
function markClean() { _dirty = false; }

async function loadAux() {
  const [p, dept, emp, proj] = await Promise.all([
    get('/api/aux/party'), get('/api/aux/department'), get('/api/aux/employee'), get('/api/aux/project'),
  ]);
  return { party: p.items || [], department: dept.items || [], employee: emp.items || [], project: proj.items || [] };
}
async function loadTaxRates() { return ((await get('/api/tax')).rates || []).filter((r) => r.status === 'active'); }
async function loadBankAccounts() { return ((await get('/api/bank/accounts')).accounts || []).filter((a) => a.status === 'active'); }
async function loadSaleItems() { return (await get('/api/sale/items')).items || []; }
async function loadAccounts() { return (await get('/api/account')).accounts || []; }

const SALE_STATUS = { draft: '草稿', submitted: '已提交', sent: '已发出', accepted: '已接受', rejected: '已拒绝', expired: '已过期', closed: '已关闭', confirmed: '已确认', partial_delivered: '部分交付', delivered: '已交付', partial_paid: '部分收款', paid: '已结清', voided: '已作废', approved: '已审批', pushed: '已推送' };
const FIN_STATUS = { received: '已接收', pending: '待审核', returned: '已退回', posted: '已记账', corrected: '已更正', voided: '已作废' };
const V_STATUS = { draft: '待审核', submitted: '待审核', approved: '待记账', posted: '已记账', void: '已作废' };
const saleStatus = (s) => SALE_STATUS[s] || s;
const finStatus = (s) => FIN_STATUS[s] || s;
const vStatus = (s) => V_STATUS[s] || s;

function customerOptions(aux, selected) {
  const list = (aux.party || []).filter((p) => p.is_customer);
  return '<option value="">（选客户）</option>' + list.map((p) => `<option value="${p.id}" ${Number(p.id) === Number(selected) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function projectOptions(aux, selected) {
  return '<option value="">（选项目）</option>' + (aux.project || []).map((p) => `<option value="${p.id}" ${Number(p.id) === Number(selected) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function departmentOptions(aux, selected) {
  return '<option value="">（选部门）</option>' + (aux.department || []).map((d) => `<option value="${d.id}" ${Number(d.id) === Number(selected) ? 'selected' : ''}>${esc(d.name)}</option>`).join('');
}

// 行级金额计算（与后端 computeItems 同口径）
function computeLine(line, taxIncluded) {
  const qty = r2(Number(line.quantity) || 0);
  const price = r2(Number(line.unit_price) || 0);
  const discount = r2(Number(line.discount_amount) || 0);
  const rate = Number(line.tax_rate) || 0;
  const base = r2(Math.max(0, r2(qty * price) - discount));
  let untaxed, tax, total;
  if (taxIncluded) { total = base; untaxed = r2(total / (1 + rate)); tax = r2(total - untaxed); }
  else { untaxed = base; tax = r2(untaxed * rate); total = r2(untaxed + tax); }
  return { ...line, quantity: qty, unit_price: price, discount_amount: discount, tax_rate: rate, untaxed_amount: untaxed, tax_amount: tax, total_amount: total };
}

function saleLineEditorHtml() {
  return `<div class="tbl-wrap"><table class="sl-lines-table">
      <colgroup>
        <col style="width:22%"><col style="width:7%"><col style="width:11%"><col style="width:7%"><col style="width:14%"><col style="width:11%"><col style="width:11%"><col style="width:12%"><col style="width:5%">
      </colgroup>
      <thead><tr><th>商品/服务</th><th>数量</th><th>单价</th><th>折扣</th><th>税率</th><th class="num">未税</th><th class="num">税额</th><th class="num">价税合计</th><th></th></tr></thead>
      <tbody id="sl-tbody"></tbody></table></div>
    <div class="v-totals" id="sl-totals"></div>
    <div class="toolbar"><button class="btn" id="sl-addline">+ 加一行</button><span class="muted">金额按分四舍五入；含税/未税切换实时联动。</span></div>`;
}

// 绑定行明细编辑器，返回 collect() 读取各行
function setupLineEditor(taxRates, saleItems, initialItems) {
  const tbody = document.getElementById('sl-tbody');
  const taxById = new Map(taxRates.map((t) => [t.id, t]));
  const itemById = new Map(saleItems.map((s) => [s.id, s]));
  const taxIncluded = () => { const el = document.getElementById('sl-inclusive'); return el && el.checked ? 1 : 0; };

  const itemOpts = '<option value="">（选商品/服务）</option>' + saleItems.filter((s) => s.status === 'active').map((s) => `<option value="${s.id}">${esc(s.code)} ${esc(s.name)}</option>`).join('');
  const taxOpts = '<option value="">（0%）</option>' + taxRates.map((t) => `<option value="${t.id}" data-rate="${t.rate}">${esc(t.name)}</option>`).join('');

  function rowCells(line) {
    return `<td><select class="sl-item">${itemOpts}</select></td>
      <td><input class="sl-qty num" value="${line.quantity ?? 1}" inputmode="decimal"></td>
      <td><input class="sl-price num" value="${line.unit_price ?? ''}" inputmode="decimal"></td>
      <td><input class="sl-discount num" value="${line.discount_amount ?? 0}" inputmode="decimal"></td>
      <td><select class="sl-tax">${taxOpts}</select></td>
      <td class="sl-untaxed num"></td><td class="sl-taxamt num"></td><td class="sl-total num"></td>
      <td><button class="btn small danger sl-del" type="button">删</button></td>`;
  }

  function bindRow(tr) {
    tr.querySelector('.sl-item').addEventListener('change', () => {
      const it = itemById.get(Number(tr.querySelector('.sl-item').value));
      if (it) { tr.querySelector('.sl-price').value = it.default_price ?? ''; if (it.default_tax_rate_id) tr.querySelector('.sl-tax').value = it.default_tax_rate_id; }
      recalc();
    });
    tr.querySelector('.sl-qty').addEventListener('input', recalc);
    tr.querySelector('.sl-price').addEventListener('input', recalc);
    tr.querySelector('.sl-discount').addEventListener('input', recalc);
    tr.querySelector('.sl-tax').addEventListener('change', recalc);
    tr.querySelector('.sl-del').addEventListener('click', () => { tr.remove(); recalc(); });
  }

  function recalc() {
    let ut = 0, tx = 0, tt = 0;
    tbody.querySelectorAll('.sl-row').forEach((tr) => {
      const taxSel = tr.querySelector('.sl-tax');
      const taxOpt = taxSel.options[taxSel.selectedIndex];
      const rate = taxOpt && taxOpt.value ? Number(taxOpt.dataset.rate) : 0;
      const c = computeLine({ quantity: tr.querySelector('.sl-qty').value, unit_price: tr.querySelector('.sl-price').value, discount_amount: tr.querySelector('.sl-discount').value, tax_rate: rate }, taxIncluded());
      tr.querySelector('.sl-untaxed').textContent = fmt(c.untaxed_amount);
      tr.querySelector('.sl-taxamt').textContent = fmt(c.tax_amount);
      tr.querySelector('.sl-total').textContent = fmt(c.total_amount);
      ut = r2(ut + c.untaxed_amount); tx = r2(tx + c.tax_amount); tt = r2(tt + c.total_amount);
    });
    const totals = document.getElementById('sl-totals');
    if (totals) {
      totals.innerHTML = `未税合计 <b>${fmt(ut)}</b> · 税额合计 <b>${fmt(tx)}</b> · 价税合计 <b>${fmt(tt)}</b>`;
      totals.className = 'v-totals' + (Math.abs(ut + tx - tt) < 0.005 ? ' bal-ok' : ' bal-bad');
    }
  }

  function addRow(line = {}) {
    const tr = document.createElement('tr');
    tr.className = 'sl-row';
    tr.innerHTML = rowCells(line);
    if (line.item_id) tr.querySelector('.sl-item').value = line.item_id;
    if (line.tax_rate_id) tr.querySelector('.sl-tax').value = line.tax_rate_id;
    tbody.appendChild(tr);
    bindRow(tr);
    recalc();
    return tr;
  }

  function collect() {
    const lines = [];
    tbody.querySelectorAll('.sl-row').forEach((tr) => {
      const itemSel = tr.querySelector('.sl-item');
      const it = itemById.get(Number(itemSel.value));
      const taxSel = tr.querySelector('.sl-tax');
      const taxOpt = taxSel.options[taxSel.selectedIndex];
      const rate = taxOpt && taxOpt.value ? Number(taxOpt.dataset.rate) : 0;
      const price = r2(Number(tr.querySelector('.sl-price').value) || 0);
      if (!itemSel.value && !price) return;
      const taxRateId = taxOpt && taxOpt.value ? Number(taxOpt.value) : null;
      const t = taxById.get(taxRateId);
      lines.push({
        item_id: itemSel.value ? Number(itemSel.value) : null,
        item_code: it?.code || null, item_name: it?.name || null, item_type: it?.item_type || null, spec: it?.spec || null, unit: it?.unit || null,
        quantity: r2(Number(tr.querySelector('.sl-qty').value) || 0), unit_price: price,
        discount_amount: r2(Number(tr.querySelector('.sl-discount').value) || 0),
        tax_rate_id: taxRateId, tax_rate_name: t?.name || null, tax_rate: rate,
        income_account_id: it?.default_income_account_id || null,
      });
    });
    return lines;
  }

  (initialItems && initialItems.length ? initialItems : [{}]).forEach(addRow);
  const addBtn = document.getElementById('sl-addline');
  if (addBtn) addBtn.addEventListener('click', () => addRow());
  const incEl = document.getElementById('sl-inclusive');
  if (incEl) incEl.addEventListener('change', recalc);
  return { collect };
}

// ============ 销售结算单打印（专业版式） ============
async function printSaleInvoice(inv) {
  const comp = await get(`/api/company/${companyId()}`).catch(() => null);
  const bookName = comp?.company?.book_name || comp?.company?.name || '';
  const items = inv.items || [];
  const w = window.open('', '_blank');
  if (!w) { alert('浏览器拦截了弹窗，请允许后重试'); return; }
  w.document.write(`<html><head><meta charset="utf-8"><title>销售结算单 ${esc(inv.invoice_no)}</title><style>
    body{font-family:SimSun,'宋体',serif;font-size:13px;margin:24px;color:#000}
    .head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #333;padding-bottom:10px}
    .co{font-size:20px;font-weight:bold}.doc{font-size:16px;font-weight:bold}
    .meta{display:flex;gap:28px;margin:12px 0;font-size:12px;flex-wrap:wrap}
    table{width:100%;border-collapse:collapse;margin-top:8px}
    th,td{border:1px solid #333;padding:6px 8px;text-align:left}
    th{background:#f0f0f0;text-align:center}
    .num{text-align:right;font-variant-numeric:tabular-nums}
    .totals{margin-left:auto;width:300px}
    .foot{margin-top:24px;font-size:11px;color:#555;border-top:1px solid #999;padding-top:8px}
    .badge{position:absolute;top:44px;right:40px;font-size:20px;border:2px solid;padding:2px 14px;transform:rotate(-14deg);font-weight:bold;color:red;border-color:red}
  </style></head><body>
  ${inv.status === 'voided' ? '<div class="badge">作废</div>' : ''}
  <div class="head"><div class="co">${esc(bookName)}</div><div class="doc">销 售 结 算 单</div></div>
  <div class="meta">
    <div><b>客户：</b>${esc(inv.customer_name || '')}</div>
    <div><b>单号：</b>${esc(inv.invoice_no)}</div>
    <div><b>业务日期：</b>${esc(inv.invoice_date || '')}</div>
    <div><b>到期日：</b>${esc(inv.due_date || '')}</div>
    <div><b>状态：</b>${saleStatus(inv.status)}</div>
  </div>
  <table><thead><tr><th>商品/服务</th><th>规格</th><th>单位</th><th>数量</th><th class="num">单价</th><th>税率</th><th class="num">未税金额</th><th class="num">税额</th><th class="num">价税合计</th></tr></thead>
  <tbody>${items.map((l) => `<tr><td>${esc(l.item_name || l.item_code || '')}</td><td>${esc(l.spec || '')}</td><td>${esc(l.unit || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.untaxed_amount)}</td><td class="num">${fmt(l.tax_amount)}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</tbody></table>
  <table class="totals">
    <tr><td>未税金额合计</td><td class="num">${fmt(inv.untaxed_amount)}</td></tr>
    <tr><td>税额合计</td><td class="num">${fmt(inv.tax_amount)}</td></tr>
    <tr><td><b>价税合计</b></td><td class="num"><b>${fmt(inv.total_amount)}</b></td></tr>
    <tr><td>已收</td><td class="num">${fmt(inv.allocated_amount || 0)}</td></tr>
    <tr><td>未收</td><td class="num">${fmt(inv.total_amount - (inv.allocated_amount || 0))}</td></tr>
  </table>
  <div class="foot">制单：销售部　|　本单经财务审核记账后正式确认收入。${inv.tax_invoice_no ? `<br>发票号码：${esc(inv.tax_invoice_no)}　开票日期：${esc(inv.tax_invoice_date || '')}　验真：${inv.tax_invoice_verified ? '已验真' : '未验真'}` : ''}</div>
  <script>window.onload=function(){window.print()}<\/script></body></html>`);
  w.document.close();
}

// ============ 商品与服务 + 科目映射 ============
export async function renderSaleItems(el) {
  const [items, accounts] = await Promise.all([loadSaleItems(), loadAccounts()]);
  const accLeaf = accounts.filter((a) => a.is_leaf === 1);
  const accOpts = '<option value="">（未配置）</option>' + accLeaf.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  el.innerHTML = `
    <div class="card"><h2>商品与服务目录</h2>
      <div class="toolbar"><button class="btn primary" id="si-add">新增商品</button><span class="muted">已开单的商品不能删除，只能停用。</span></div>
      <div class="tbl-wrap"><table>
        <tr><th>编码</th><th>名称</th><th>分类</th><th>类型</th><th>单位</th><th>参考价</th><th>默认税率</th><th>状态</th><th>操作</th></tr>
        ${items.map((i) => `<tr>
          <td>${esc(i.code)}</td><td>${esc(i.name)}</td><td>${esc(i.item_group || '')}</td><td>${i.item_type === 'goods' ? '商品' : i.item_type === 'fee' ? '费用' : '服务'}</td>
          <td>${esc(i.unit || '')}</td><td class="num">${fmt(i.default_price)}</td><td>${esc(i.tax_name || '')}</td>
          <td>${i.status === 'active' ? '' : '<span class="red">停用</span>'}</td>
          <td><button class="btn small" data-edit="${i.id}">编辑</button> <button class="btn small ${i.status === 'active' ? 'danger' : 'primary'}" data-toggle="${i.id}" data-status="${i.status}">${i.status === 'active' ? '停用' : '启用'}</button> <button class="btn small danger" data-del="${i.id}">删除</button></td>
        </tr>`).join('') || '<tr><td colspan="9" class="muted">暂无商品，请先新增</td></tr>'}
      </table></div>
    </div>`;

  const itemForm = (i) => {
    const taxOpts = '<option value="">（无）</option>' + ((items._taxList) || []).map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
    return `<div class="form-grid">
      <label>编码 *</label><input id="m-code" value="${esc(i?.code || '')}">
      <label>名称 *</label><input id="m-name" value="${esc(i?.name || '')}">
      <label>分类</label><input id="m-group" value="${esc(i?.item_group || '')}" placeholder="如：服务类/设备类">
      <label>类型</label><select id="m-type"><option value="service" ${i?.item_type === 'service' ? 'selected' : ''}>服务类</option><option value="goods" ${i?.item_type === 'goods' ? 'selected' : ''}>商品类</option><option value="fee" ${i?.item_type === 'fee' ? 'selected' : ''}>费用类</option></select>
      <label>规格</label><input id="m-spec" value="${esc(i?.spec || '')}">
      <label>计量单位</label><input id="m-unit" value="${esc(i?.unit || '')}">
      <label>参考单价</label><input id="m-price" value="${i?.default_price ?? ''}" inputmode="decimal">
      <label>默认含税</label><select id="m-inclusive"><option value="0" ${!i?.price_tax_included ? 'selected' : ''}>未税价</option><option value="1" ${i?.price_tax_included ? 'selected' : ''}>含税价</option></select>
      <label>默认税率</label><select id="m-tax">${taxOpts}</select>
      <label>默认收入科目</label><select id="m-income">${accOpts}</select>
      <label>备注</label><input id="m-remark" value="${esc(i?.remark || '')}">
    </div>
    <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`;
  };

  document.getElementById('si-add').onclick = async () => {
    const taxRates = await loadTaxRates();
    items._taxList = taxRates;
    openModal('新增商品', itemForm(null));
    document.getElementById('m-ok').onclick = async () => {
      try {
        await post('/api/sale/items', { code: val('m-code'), name: val('m-name'), item_type: val('m-type'), item_group: val('m-group'), spec: val('m-spec'), unit: val('m-unit'), default_price: Number(val('m-price')) || 0, price_tax_included: val('m-inclusive') === '1', default_tax_rate_id: val('m-tax') || null, default_income_account_id: val('m-income') || null, remark: val('m-remark') });
        closeModal(); toast('已新增'); renderSaleItems(el);
      } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const i = items.find((x) => x.id === Number(b.dataset.edit));
    const taxRates = await loadTaxRates();
    items._taxList = taxRates;
    openModal('编辑商品', itemForm(i));
    if (i.default_tax_rate_id) document.getElementById('m-tax').value = i.default_tax_rate_id;
    if (i.default_income_account_id) document.getElementById('m-income').value = i.default_income_account_id;
    document.getElementById('m-ok').onclick = async () => {
      try {
        await put(`/api/sale/items/${i.id}`, { name: val('m-name'), item_type: val('m-type'), item_group: val('m-group'), spec: val('m-spec'), unit: val('m-unit'), default_price: Number(val('m-price')) || 0, price_tax_included: val('m-inclusive') === '1', default_tax_rate_id: val('m-tax') || null, default_income_account_id: val('m-income') || null, remark: val('m-remark') });
        closeModal(); toast('已保存'); renderSaleItems(el);
      } catch (e) { alert(e.message); }
    };
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    const next = b.dataset.status === 'active' ? 'disabled' : 'active';
    if (!confirm(next === 'disabled' ? '确认停用该商品？停用后不能开新单，历史单据不受影响。' : '确认启用该商品？')) return;
    try { await put(`/api/sale/items/${b.dataset.toggle}`, { status: next }); toast(next === 'active' ? '已启用' : '已停用'); renderSaleItems(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认删除该商品？仅能删除从未被单据引用的商品。')) return;
    try { await del(`/api/sale/items/${b.dataset.del}`); toast('已删除'); renderSaleItems(el); } catch (e) { alert(e.message); }
  });
}

// ============ 销售科目映射 ============
export async function renderSaleConfig(el) {
  const [mapping, accounts] = await Promise.all([get('/api/sale/mapping'), loadAccounts()]);
  const accLeaf = accounts.filter((a) => a.is_leaf === 1);
  const accOpts = '<option value="">（未配置）</option>' + accLeaf.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  const m = mapping.mapping || {};
  el.innerHTML = `
    <div class="card"><h2>销售科目映射</h2>
      <p class="muted">推送财务时按此映射自动组装分录；未配置的科目将提示财务负责人补全。</p>
      <div class="form-grid">
        <label>应收账款科目</label><select id="sm-ar">${accOpts}</select>
        <label>合同负债/预收账款</label><select id="sm-advance">${accOpts}</select>
        <label>主营业务收入</label><select id="sm-income">${accOpts}</select>
        <label>销项税额</label><select id="sm-vat">${accOpts}</select>
        <label>待转销项税额（可选）</label><select id="sm-pending">${accOpts}</select>
        <label>客户待退款</label><select id="sm-refund">${accOpts}</select>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="sm-save">保存映射</button></div>
    </div>`;
  document.getElementById('sm-ar').value = m.ar_account_id || '';
  document.getElementById('sm-advance').value = m.advance_account_id || '';
  document.getElementById('sm-income').value = m.income_account_id || '';
  document.getElementById('sm-vat').value = m.vat_output_account_id || '';
  document.getElementById('sm-pending').value = m.pending_vat_account_id || '';
  document.getElementById('sm-refund').value = m.customer_refund_account_id || '';
  document.getElementById('sm-save').onclick = async () => {
    try {
      await put('/api/sale/mapping', { ar_account_id: val('sm-ar') || null, advance_account_id: val('sm-advance') || null, income_account_id: val('sm-income') || null, vat_output_account_id: val('sm-vat') || null, pending_vat_account_id: val('sm-pending') || null, customer_refund_account_id: val('sm-refund') || null });
      toast('科目映射已保存');
    } catch (e) { alert(e.message); }
  };
}

// ============ 客户档案（主数据） ============
export async function renderCustomers(el) {
  const [customers, aux] = await Promise.all([get('/api/sale/customers'), loadAux()]);
  const list = customers.customers || [];
  el.innerHTML = `
    <div class="card"><h2>客户档案</h2>
      <div class="toolbar"><button class="btn primary" id="cu-add">新增客户</button><span class="muted">超信用额度下单时预警。</span></div>
      <div class="tbl-wrap"><table>
        <tr><th>编码</th><th>名称</th><th>联系人</th><th>信用额度</th><th>账期(天)</th><th>归属销售员</th><th>税号</th><th>操作</th></tr>
        ${list.map((c) => `<tr>
          <td>${esc(c.code)}</td><td>${esc(c.name)}</td><td>${esc(c.contact || '')}</td>
          <td class="num">${c.credit_limit ? fmt(c.credit_limit) : '—'}</td><td>${c.payment_term_days ?? '—'}</td>
          <td>${esc(c.salesperson_name || '')}</td><td>${esc(c.tax_no || '')}</td>
          <td><button class="btn small" data-cust="${c.id}">编辑</button></td>
        </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无客户</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('cu-add').onclick = () => {
    openModal('新增客户', `<div class="form-grid">
      <label>编码 *</label><input id="m-code">
      <label>名称 *</label><input id="m-name">
      <label>联系人/电话</label><input id="m-contact">
    </div><div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/aux/party', { code: val('m-code'), name: val('m-name'), is_customer: true, is_supplier: false, contact: val('m-contact') }); closeModal(); toast('已新增'); renderCustomers(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-cust]').forEach((b) => b.onclick = () => {
    const c = list.find((x) => x.id === Number(b.dataset.cust));
    if (!c) return;
    const empOpts = '<option value="">（无）</option>' + (aux.employee || []).map((e) => `<option value="${e.id}" ${Number(e.id) === Number(c.salesperson_id) ? 'selected' : ''}>${esc(e.name)}</option>`).join('');
    openModal('客户业务信息 - ' + c.name, `<div class="form-grid">
      <label>联系人/电话</label><input id="m-contact" value="${esc(c.contact || '')}">
      <label>信用额度</label><input id="m-limit" value="${c.credit_limit ?? ''}" inputmode="decimal">
      <label>付款账期(天)</label><input id="m-days" value="${c.payment_term_days ?? ''}" inputmode="numeric">
      <label>税号</label><input id="m-taxno" value="${esc(c.tax_no || '')}">
      <label>地址</label><input id="m-addr" value="${esc(c.address || '')}">
      <label>归属销售员</label><select id="m-sales">${empOpts}</select>
    </div>
    <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        await put(`/api/sale/customers/${c.id}`, { contact: val('m-contact'), credit_limit: val('m-limit') || null, payment_term_days: val('m-days') || null, tax_no: val('m-taxno'), address: val('m-addr'), salesperson_id: val('m-sales') || null });
        closeModal(); toast('已保存'); renderCustomers(el);
      } catch (e) { alert(e.message); }
    };
  });
}

// ============ 销售报价 ============
export async function renderSaleQuotes(el) {
  const [d, aux] = await Promise.all([get('/api/sale/quotes'), loadAux()]);
  const F = {
    status: localStorage.getItem('sale-qf-status') || '',
    customer_id: localStorage.getItem('sale-qf-customer') || '',
    date_from: localStorage.getItem('sale-qf-from') || '',
    date_to: localStorage.getItem('sale-qf-to') || '',
    keyword: localStorage.getItem('sale-qf-keyword') || '',
  };
  const filtered = d.quotes.filter((q) => {
    if (F.status && q.status !== F.status) return false;
    if (F.customer_id && Number(q.customer_id) !== Number(F.customer_id)) return false;
    if (F.date_from && q.quote_date && q.quote_date < F.date_from) return false;
    if (F.date_to && q.quote_date && q.quote_date > F.date_to) return false;
    if (F.keyword) {
      const kw = String(F.keyword).toLowerCase();
      if (!String(q.quote_no || '').toLowerCase().includes(kw) && !String(q.customer_name || '').toLowerCase().includes(kw)) return false;
    }
    return true;
  });
  const expFilters = () => {
    const f = {};
    if (F.status) f.status = F.status;
    if (F.customer_id) f.customer_id = Number(F.customer_id);
    if (F.date_from) f.date_from = F.date_from;
    if (F.date_to) f.date_to = F.date_to;
    if (F.keyword) f.keyword = F.keyword;
    return f;
  };
  el.innerHTML = `
    <div class="card"><h2>销售报价</h2>
      <div class="toolbar">
        <button class="btn primary" id="sq-add">新增报价</button>
        <button class="btn" id="sq-export">导出</button>
        <select id="qf-status"><option value="">全部状态</option><option value="draft" ${F.status === 'draft' ? 'selected' : ''}>草稿</option><option value="submitted" ${F.status === 'submitted' ? 'selected' : ''}>已提交</option><option value="sent" ${F.status === 'sent' ? 'selected' : ''}>已发出</option><option value="accepted" ${F.status === 'accepted' ? 'selected' : ''}>已接受</option><option value="closed" ${F.status === 'closed' ? 'selected' : ''}>已关闭</option></select>
        <select id="qf-customer">${customerOptions(aux, F.customer_id)}</select>
        <input type="date" id="qf-from" value="${F.date_from}" title="报价日期起">
        <input type="date" id="qf-to" value="${F.date_to}" title="报价日期止">
        <input id="qf-keyword" value="${esc(F.keyword)}" placeholder="单号/客户关键词">
        <button class="btn" id="qf-query">查询</button>
        <span class="spacer"></span>
        <span class="muted">共 ${filtered.length} 条</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>报价单号</th><th>客户</th><th>报价日期</th><th>有效期</th><th>价税合计</th><th>状态</th><th>操作</th></tr>
        ${filtered.map((q) => {
          const approved = ['sent', 'accepted', 'closed'].includes(q.status);
          return `<tr>
          <td>${esc(q.quote_no)}</td><td>${esc(q.customer_name || '')}</td><td>${esc(q.quote_date || '')}</td><td>${esc(q.valid_until || '')}${q.expired ? ' <span class="red">[已过期]</span>' : q.expiring ? ' <span class="muted">[临期]</span>' : ''}</td>
          <td class="num">${fmt(q.total_amount)}</td><td>${saleStatus(q.status)}</td>
          <td>
            <button class="btn small" data-view="${q.id}">查看</button>
            ${q.status === 'draft' && hasCap('sale_quote') ? `<button class="btn small" data-edit="${q.id}">编辑</button>` : ''}
            ${q.status === 'draft' && hasCap('sale_quote') ? `<button class="btn small primary" data-submit="${q.id}">提交</button>` : ''}
            ${q.status === 'submitted' && hasCap('sale_quote') ? `<button class="btn small" data-withdraw="${q.id}">撤回</button>` : ''}
            ${q.status === 'submitted' && hasCap('sale_approve') ? `<button class="btn small primary" data-approve="${q.id}">审批</button>` : ''}
            ${approved ? `<button class="btn small approved" disabled>已审核</button>` : ''}
            ${['sent', 'accepted'].includes(q.status) ? `<button class="btn small primary" data-convert="${q.id}">转单</button>` : ''}
            ${q.expired && ['draft', 'submitted', 'sent'].includes(q.status) && hasCap('sale_quote') ? `<button class="btn small" data-renew="${q.id}">续期</button>` : ''}
          </td>
        </tr>`;
        }).join('') || '<tr><td colspan="7" class="muted">暂无报价</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('sq-export').onclick = () => openExportDialog('sale_quotes', expFilters());
  document.getElementById('qf-query').onclick = () => {
    localStorage.setItem('sale-qf-status', val('qf-status'));
    localStorage.setItem('sale-qf-customer', val('qf-customer'));
    localStorage.setItem('sale-qf-from', val('qf-from'));
    localStorage.setItem('sale-qf-to', val('qf-to'));
    localStorage.setItem('sale-qf-keyword', val('qf-keyword'));
    renderSaleQuotes(el);
  };

  const openForm = async (q) => {
    const [aux2, taxRates, saleItems] = await Promise.all([loadAux(), loadTaxRates(), loadSaleItems()]);
    openModal(q ? '编辑报价' : '新增报价', `
      <div class="form-row">
        <div><label class="muted">客户 <span class="req">*</span></label><select id="sl-customer">${customerOptions(aux2, q?.customer_id)}</select></div>
        <div><label class="muted">项目</label><select id="sl-project">${projectOptions(aux2, q?.project_id)}</select></div>
        <div><label class="muted">部门</label><select id="sl-department">${departmentOptions(aux2, q?.department_id)}</select></div>
      </div>
      <div class="form-row">
        <div><label class="muted">报价日期</label><input type="date" id="sl-date" value="${q?.quote_date || todayStr()}"></div>
        <div><label class="muted">有效期至</label><input type="date" id="sl-valid" value="${q?.valid_until || ''}"></div>
        <div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="sl-inclusive" ${q?.tax_included ? 'checked' : ''}> 含税价</label></div>
      </div>
      ${saleLineEditorHtml()}
      <div class="form-row"><div><label class="muted">备注</label><input id="sl-remark" value="${esc(q?.remark || '')}"></div></div>
      <div class="toolbar mt"><button class="btn" id="sl-cancel">取消</button><span class="spacer"></span><button class="btn" id="sl-save">保存草稿</button><button class="btn primary" id="sl-save-submit">保存并提交</button></div>`, { wide: true });
    const editor = setupLineEditor(taxRates, saleItems, q ? q.items : null);
    document.getElementById('sl-cancel').onclick = () => closeModal();
    const saveQuote = async (submitAfter) => {
      const body = { customer_id: Number(val('sl-customer')), project_id: val('sl-project') || null, department_id: val('sl-department') || null, quote_date: val('sl-date'), valid_until: val('sl-valid'), tax_included: document.getElementById('sl-inclusive').checked ? 1 : 0, items: editor.collect(), remark: val('sl-remark') };
      if (!body.customer_id) { alert('请选择客户'); return null; }
      let r;
      if (q) { r = await put(`/api/sale/quotes/${q.id}`, body); } else { r = await post('/api/sale/quotes', body); }
      if (r?.credit_warning && !confirm(r.credit_warning.message + '\n仍要保存吗？')) return null;
      const qid = q ? q.id : r.id;
      if (submitAfter) await post(`/api/sale/quotes/${qid}/submit`);
      return qid;
    };
    const clearQuoteFilters = () => {
      ['sale-qf-status', 'sale-qf-customer', 'sale-qf-from', 'sale-qf-to', 'sale-qf-keyword'].forEach((k) => localStorage.removeItem(k));
    };
    document.getElementById('sl-save').onclick = async () => {
      try { const id = await saveQuote(false); if (id) { closeModal(); toast('已保存草稿'); clearQuoteFilters(); renderSaleQuotes(el); } } catch (e) { alert(e.message); }
    };
    document.getElementById('sl-save-submit').onclick = async () => {
      try { const id = await saveQuote(true); if (id) { closeModal(); toast('已保存并提交'); clearQuoteFilters(); renderSaleQuotes(el); } } catch (e) { alert(e.message); }
    };
  };

  document.getElementById('sq-add').onclick = () => openForm(null);
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const q = (await get(`/api/sale/quotes/${b.dataset.view}`)).quote;
    openModal('报价单 ' + q.quote_no, `<div class="tbl-wrap"><table><tr><th>商品</th><th>数量</th><th>单价</th><th>税率</th><th class="num">未税</th><th class="num">税额</th><th class="num">价税合计</th></tr>
      ${q.items.map((l) => `<tr><td>${esc(l.item_code || '')} ${esc(l.item_name || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.untaxed_amount)}</td><td class="num">${fmt(l.tax_amount)}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</table></div>
      <div class="v-totals bal-ok">未税合计 ${fmt(q.untaxed_amount)} · 税额合计 ${fmt(q.tax_amount)} · 价税合计 ${fmt(q.total_amount)}</div>`);
  });
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const q = (await get(`/api/sale/quotes/${b.dataset.edit}`)).quote;
    openForm(q);
  });
  el.querySelectorAll('[data-submit]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认提交该报价供主管审批？提交后不能直接编辑，可撤回。')) return;
    try { await post(`/api/sale/quotes/${b.dataset.submit}/submit`); toast('已提交'); renderSaleQuotes(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-withdraw]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认撤回该报价至草稿以便修改？')) return;
    try { await post(`/api/sale/quotes/${b.dataset.withdraw}/withdraw`); toast('已撤回'); renderSaleQuotes(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认审批通过该报价？审批后将发送给客户。')) return;
    try { await post(`/api/sale/quotes/${b.dataset.approve}/approve`); toast('已审批'); renderSaleQuotes(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-renew]').forEach((b) => b.onclick = async () => {
    const q = (await get(`/api/sale/quotes/${b.dataset.renew}`)).quote;
    openModal('报价续期', `<div class="form-grid"><label>新有效期</label><input type="date" id="m-valid" value="${q.valid_until || todayStr()}"></div><div class="toolbar mt"><button class="btn primary" id="m-ok">续期</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post(`/api/sale/quotes/${q.id}/renew`, { valid_until: val('m-valid') }); closeModal(); toast('已续期'); renderSaleQuotes(el); } catch (e) { alert(e.message); }
    };
  });
  el.querySelectorAll('[data-convert]').forEach((b) => b.onclick = () => {
    openModal('报价转单', `<p class="muted">将报价单一键转为销售订单或销售结算单（草稿）。</p>
      <div class="form-row"><div><label class="muted">转为</label><select id="m-to"><option value="order">销售订单</option><option value="invoice">销售结算单</option></select></div></div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">确认转单</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { const r = await post(`/api/sale/quotes/${b.dataset.convert}/convert`, { to: val('m-to') }); closeModal(); toast('已转单：' + (r.order_no || r.invoice_no)); renderSaleQuotes(el); } catch (e) { alert(e.message); }
    };
  });
}

// ============ 销售订单与交付验收 ============
export async function renderSaleOrders(el) {
  const [orders, deliveries] = await Promise.all([get('/api/sale/orders'), get('/api/sale/deliveries')]);
  el.innerHTML = `
    <div class="card"><h2>销售订单</h2>
      <div class="toolbar"><button class="btn primary" id="so-add">新增订单</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>订单号</th><th>客户</th><th>下单日期</th><th>约定交付</th><th>价税合计</th><th>状态</th><th>操作</th></tr>
        ${orders.orders.map((o) => `<tr>
          <td>${esc(o.order_no)}</td><td>${esc(o.customer_name || '')}</td><td>${esc(o.order_date || '')}</td><td>${esc(o.delivery_date || '')}</td>
          <td class="num">${fmt(o.total_amount)}</td><td>${saleStatus(o.status)}</td>
          <td>
            <button class="btn small" data-view="${o.id}">查看</button>
            ${o.status === 'draft' && hasCap('sale_order') ? `<button class="btn small" data-edit="${o.id}">编辑</button>` : ''}
            ${o.status === 'draft' && hasCap('sale_order') ? `<button class="btn small primary" data-submit="${o.id}">提交</button>` : ''}
            ${o.status === 'submitted' && hasCap('sale_order') ? `<button class="btn small" data-withdraw="${o.id}">撤回</button>` : ''}
            ${o.status === 'submitted' && hasCap('sale_approve') ? `<button class="btn small primary" data-approve="${o.id}">审批</button>` : ''}
            ${['confirmed', 'partial_delivered', 'delivered', 'closed'].includes(o.status) ? `<button class="btn small approved" disabled>已确认</button>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="7" class="muted">暂无订单</td></tr>'}
      </table></div>
    </div>
    <div class="card"><h2>交付/验收单</h2>
      <div class="toolbar"><button class="btn primary" id="sd-add">登记交付/验收</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>交付单号</th><th>订单</th><th>交付日期</th><th>类型</th><th>数量</th><th>金额</th><th>验收</th><th>操作</th></tr>
        ${deliveries.deliveries.map((d) => `<tr>
          <td>${esc(d.delivery_no)}</td><td>${esc(d.order_no || '')}</td><td>${esc(d.delivery_date || '')}</td>
          <td>${d.delivery_type === 'goods_ship' ? '发货' : '服务验收'}</td><td>${d.quantity}</td><td class="num">${fmt(d.amount)}</td>
          <td>${d.accepted ? '<span class="green">已验收</span>' : ''}</td>
          <td>
            ${hasCap('sale_invoice') && d.invoice_id ? `<button class="btn small approved" disabled>已生成结算单</button>` : ''}
            ${hasCap('sale_invoice') && !d.invoice_id ? `<button class="btn small primary" data-toinvoice="${d.id}">下推结算单</button>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无交付记录</td></tr>'}
      </table></div>
    </div>`;

  const openOrderForm = async (o) => {
    const [aux, taxRates, saleItems] = await Promise.all([loadAux(), loadTaxRates(), loadSaleItems()]);
    openModal(o ? '编辑订单' : '新增订单', `
      <div class="form-row">
        <div><label class="muted">客户 <span class="req">*</span></label><select id="sl-customer">${customerOptions(aux, o?.customer_id)}</select></div>
        <div><label class="muted">项目</label><select id="sl-project">${projectOptions(aux, o?.project_id)}</select></div>
        <div><label class="muted">部门</label><select id="sl-department">${departmentOptions(aux, o?.department_id)}</select></div>
      </div>
      <div class="form-row">
        <div><label class="muted">下单日期</label><input type="date" id="sl-date" value="${o?.order_date || todayStr()}"></div>
        <div><label class="muted">约定交付日</label><input type="date" id="sl-delivery" value="${o?.delivery_date || ''}"></div>
        <div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="sl-inclusive" ${o?.tax_included ? 'checked' : ''}> 含税价</label></div>
      </div>
      <div class="form-row"><div><label class="muted">合同号</label><input id="sl-contract" value="${esc(o?.contract_no || '')}"></div><div><label class="muted">收款计划说明</label><input id="sl-payterms" value="${esc(o?.payment_terms || '')}"></div></div>
      <div class="form-row"><div><label class="muted">分期收款计划(JSON，可选)</label><textarea id="sl-schedule" rows="3" placeholder='[{"label":"签约款","ratio":30},{"label":"验收款","ratio":70}]'>${esc(JSON.stringify(o?.payment_schedule || []))}</textarea></div></div>
      ${saleLineEditorHtml()}
      <div class="form-row"><div><label class="muted">备注</label><input id="sl-remark" value="${esc(o?.remark || '')}"></div></div>
      <div class="toolbar mt"><button class="btn" id="sl-cancel">取消</button><span class="spacer"></span><button class="btn primary" id="sl-save">保存</button></div>`, { wide: true });
    const editor = setupLineEditor(taxRates, saleItems, o ? o.items : null);
    document.getElementById('sl-cancel').onclick = () => closeModal();
    document.getElementById('sl-save').onclick = async () => {
      try {
        const body = { customer_id: Number(val('sl-customer')), project_id: val('sl-project') || null, department_id: val('sl-department') || null, order_date: val('sl-date'), delivery_date: val('sl-delivery') || null, contract_no: val('sl-contract'), payment_terms: val('sl-payterms'), payment_schedule: (() => { try { return JSON.parse(val('sl-schedule') || '[]'); } catch { return []; } })(), tax_included: document.getElementById('sl-inclusive').checked ? 1 : 0, items: editor.collect(), remark: val('sl-remark') };
        if (!body.customer_id) { alert('请选择客户'); return; }
        let r;
        if (o) { r = await put(`/api/sale/orders/${o.id}`, body); } else { r = await post('/api/sale/orders', body); }
        if (r?.credit_warning) { if (!confirm(r.credit_warning.message + '\n仍要保存吗？')) return; }
        closeModal(); toast('已保存'); renderSaleOrders(el);
      } catch (e) { alert(e.message); }
    };
  };

  document.getElementById('so-add').onclick = () => openOrderForm(null);
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const o = (await get(`/api/sale/orders/${b.dataset.view}`)).order;
    openModal('订单 ' + o.order_no, `<div class="tbl-wrap"><table><tr><th>商品</th><th>数量</th><th>单价</th><th>税率</th><th class="num">价税合计</th></tr>
      ${o.items.map((l) => `<tr><td>${esc(l.item_code || '')} ${esc(l.item_name || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</table></div>
      <div class="v-totals bal-ok">未税 ${fmt(o.untaxed_amount)} · 税额 ${fmt(o.tax_amount)} · 价税合计 ${fmt(o.total_amount)}</div>`);
  });
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const o = (await get(`/api/sale/orders/${b.dataset.edit}`)).order;
    openOrderForm(o);
  });
  el.querySelectorAll('[data-submit]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认提交审批？')) return;
    try { await post(`/api/sale/orders/${b.dataset.submit}/submit`); toast('已提交'); renderSaleOrders(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认审批通过？')) return;
    try { await post(`/api/sale/orders/${b.dataset.approve}/approve`); toast('已审批'); renderSaleOrders(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-withdraw]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认撤回至草稿？')) return;
    try { await post(`/api/sale/orders/${b.dataset.withdraw}/withdraw`); toast('已撤回'); renderSaleOrders(el); } catch (e) { alert(e.message); }
  });

  document.getElementById('sd-add').onclick = async () => {
    const orders2 = (await get('/api/sale/orders')).orders.filter((o) => ['draft', 'confirmed'].includes(o.status));
    openModal('登记交付/验收', `
      <div class="form-grid">
        <label>关联订单 *</label><select id="sl-order">${orders2.map((o) => `<option value="${o.id}">${esc(o.order_no)} ${esc(o.customer_name || '')}</option>`).join('')}</select>
        <label>交付日期</label><input type="date" id="sl-date" value="${todayStr()}">
        <label>类型</label><select id="sl-type"><option value="service_accept">服务验收</option><option value="goods_ship">商品发货</option></select>
        <label>数量</label><input id="sl-qty" value="1" inputmode="decimal">
        <label>验收确认金额</label><input id="sl-amount" inputmode="decimal">
        <label>物流单号</label><input id="sl-tracking">
        <label>验收通过</label><select id="sl-accepted"><option value="1">是</option><option value="0">否</option></select>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        await post('/api/sale/deliveries', { order_id: Number(val('sl-order')), delivery_date: val('sl-date'), delivery_type: val('sl-type'), quantity: Number(val('sl-qty')) || 0, amount: Number(val('sl-amount')) || 0, tracking_no: val('sl-tracking'), accepted: val('sl-accepted') === '1' });
        closeModal(); toast('已登记'); renderSaleOrders(el);
      } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-toinvoice]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认由该交付单下推生成销售结算单（草稿）？')) return;
    try { const r = await post(`/api/sale/deliveries/${b.dataset.toinvoice}/to-invoice`); toast('已生成结算单 ' + r.invoice_no); renderSaleOrders(el); } catch (e) { alert(e.message); }
  });
}

// ============ 销售结算单 + 期初补录 ============
export async function renderSaleInvoices(el) {
  const [d, aux] = await Promise.all([get('/api/sale/invoices'), loadAux()]);
  const F = {
    status: localStorage.getItem('sale-if-status') || '',
    customer_id: localStorage.getItem('sale-if-customer') || '',
    date_from: localStorage.getItem('sale-if-from') || '',
    date_to: localStorage.getItem('sale-if-to') || '',
    keyword: localStorage.getItem('sale-if-keyword') || '',
  };
  const filtered = d.invoices.filter((i) => {
    if (F.status && i.status !== F.status) return false;
    if (F.customer_id && Number(i.customer_id) !== Number(F.customer_id)) return false;
    if (F.date_from && i.invoice_date && i.invoice_date < F.date_from) return false;
    if (F.date_to && i.invoice_date && i.invoice_date > F.date_to) return false;
    if (F.keyword) {
      const kw = String(F.keyword).toLowerCase();
      if (!String(i.invoice_no || '').toLowerCase().includes(kw) && !String(i.customer_name || '').toLowerCase().includes(kw)) return false;
    }
    return true;
  });
  const expFilters = () => {
    const f = {};
    if (F.status) f.status = F.status;
    if (F.customer_id) f.customer_id = Number(F.customer_id);
    if (F.date_from) f.date_from = F.date_from;
    if (F.date_to) f.date_to = F.date_to;
    if (F.keyword) f.keyword = F.keyword;
    return f;
  };
  const finOf = (i) => {
    if (i.is_opening) return '<span class="muted">期初补录</span>';
    if (i.fin_status) return `<span class="status-${i.fin_status === 'returned' ? 'void' : i.fin_status === 'posted' ? 'posted' : 'submitted'}">${finStatus(i.fin_status)}</span>`;
    if (i.voucher_status) return `<span class="status-${i.voucher_status === 'posted' ? 'posted' : 'submitted'}">${vStatus(i.voucher_status)}</span>`;
    return '<span class="muted">未推送</span>';
  };
  el.innerHTML = `
    <div class="card"><h2>销售结算单</h2>
      <div class="toolbar">
        <button class="btn primary" id="si-add">新增结算单</button>
        <button class="btn" id="si-opening">期初未结补录</button>
        <button class="btn" id="si-export">导出</button>
        <select id="if-status"><option value="">全部状态</option>${[['draft','草稿'],['confirmed','已确认'],['partial_paid','部分收款'],['paid','已结清'],['voided','已作废']].map(([v,l]) => `<option value="${v}" ${F.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <select id="if-customer">${customerOptions(aux, F.customer_id)}</select>
        <input type="date" id="if-from" value="${F.date_from}" title="业务日期起">
        <input type="date" id="if-to" value="${F.date_to}" title="业务日期止">
        <input id="if-keyword" value="${esc(F.keyword)}" placeholder="单号/客户关键词">
        <button class="btn" id="if-query">查询</button>
        <span class="spacer"></span>
        <span class="muted">共 ${filtered.length} 条</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>结算单号</th><th>客户</th><th>业务日期</th><th>到期日</th><th>价税合计</th><th>收款进度</th><th>业务状态</th><th>财务状态</th><th>凭证号</th><th>操作</th></tr>
        ${filtered.map((i) => `<tr>
          <td>${esc(i.invoice_no)}</td><td>${esc(i.customer_name || '')}</td><td>${esc(i.invoice_date || '')}</td><td>${esc(i.due_date || '')}</td>
          <td class="num">${fmt(i.total_amount)}</td>
          <td class="num muted">${i.is_opening ? '期初' : (i.allocated_amount ? `已收 ${fmt(i.allocated_amount)} / 余 ${fmt(i.total_amount - i.allocated_amount)}` : '未收 ' + fmt(i.total_amount))}</td>
          <td>${saleStatus(i.status)}${i.overdue ? ' <span class="red">[逾期]</span>' : ''}</td><td>${finOf(i)}</td>
          <td>${i.voucher_no ? esc(`${i.voucher_type || '记'}-${String(i.voucher_no).padStart(4, '0')}`) : ''}${i.voucher_id ? ` <a href="#/voucher/${i.voucher_id}">查看</a>` : ''}</td>
          <td>
            <button class="btn small" data-view="${i.id}">查看</button>
            <button class="btn small" data-print="${i.id}">打印</button>
            ${!i.is_opening && i.status === 'draft' && hasCap('sale_invoice') ? `<button class="btn small" data-edit="${i.id}">编辑</button>` : ''}
            ${!i.is_opening && !i.voucher_id && hasCap('sale_invoice') ? `<button class="btn small primary" data-push="${i.id}">送财务</button>` : ''}
            ${i.voucher_id || i.business_source_id ? `<button class="btn small" data-trace="${i.id}">追溯</button>` : ''}
            ${!i.is_opening && i.status === 'draft' && hasCap('sale_invoice') ? `<button class="btn small danger" data-del="${i.id}">删除</button>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="10" class="muted">暂无结算单</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('si-export').onclick = () => openExportDialog('sale_invoices', expFilters());
  document.getElementById('if-query').onclick = () => {
    localStorage.setItem('sale-if-status', val('if-status'));
    localStorage.setItem('sale-if-customer', val('if-customer'));
    localStorage.setItem('sale-if-from', val('if-from'));
    localStorage.setItem('sale-if-to', val('if-to'));
    localStorage.setItem('sale-if-keyword', val('if-keyword'));
    renderSaleInvoices(el);
  };

  const openForm = async (i) => {
    const [aux, taxRates, saleItems] = await Promise.all([loadAux(), loadTaxRates(), loadSaleItems()]);
    openModal(i ? '编辑结算单' : '新增结算单', `
      <div class="form-row">
        <div><label class="muted">客户 <span class="req">*</span></label><select id="sl-customer">${customerOptions(aux, i?.customer_id)}</select></div>
        <div><label class="muted">项目</label><select id="sl-project">${projectOptions(aux, i?.project_id)}</select></div>
        <div><label class="muted">部门</label><select id="sl-department">${departmentOptions(aux, i?.department_id)}</select></div>
      </div>
      <div class="form-row">
        <div><label class="muted">业务日期</label><input type="date" id="sl-date" value="${i?.invoice_date || todayStr()}"></div>
        <div><label class="muted">建议会计日期</label><input type="date" id="sl-vdate" value="${i?.voucher_date || todayStr()}"></div>
        <div><label class="muted">到期日</label><input type="date" id="sl-due" value="${i?.due_date || ''}"></div>
        <div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="sl-inclusive" ${i?.tax_included ? 'checked' : ''}> 含税价</label></div>
      </div>
      ${saleLineEditorHtml()}
      <div class="form-row"><div><label class="muted">备注</label><input id="sl-remark" value="${esc(i?.remark || '')}"></div><div><label class="muted">送货地址</label><input id="sl-ship" value="${esc(i?.shipping_address || '')}"></div></div>
      <div class="toolbar mt"><button class="btn" id="sl-cancel">取消</button><span class="spacer"></span><button class="btn primary" id="sl-save">保存</button></div>`, { wide: true });
    const editor = setupLineEditor(taxRates, saleItems, i ? i.items : null);
    document.getElementById('sl-cancel').onclick = () => closeModal();
    document.getElementById('sl-save').onclick = async () => {
      try {
        const body = { customer_id: Number(val('sl-customer')), project_id: val('sl-project') || null, department_id: val('sl-department') || null, invoice_date: val('sl-date'), voucher_date: val('sl-vdate'), due_date: val('sl-due') || null, tax_included: document.getElementById('sl-inclusive').checked ? 1 : 0, items: editor.collect(), remark: val('sl-remark'), shipping_address: val('sl-ship') };
        if (!body.customer_id) { alert('请选择客户'); return; }
        let r;
        if (i) { r = await put(`/api/sale/invoices/${i.id}`, body); } else { r = await post('/api/sale/invoices', body); }
        if (r?.credit_warning) { if (!confirm(r.credit_warning.message + '\n仍要保存吗？')) return; }
        closeModal(); toast('已保存'); renderSaleInvoices(el);
      } catch (e) { alert(e.message); }
    };
  };

  document.getElementById('si-add').onclick = () => openForm(null);
  document.getElementById('si-opening').onclick = async () => {
    const [aux, opening] = await Promise.all([loadAux(), get(`/api/company/${companyId()}/opening`)]);
    openModal('期初未结销售单补录', `
      <p class="muted">补录期初已挂在财务账上的客户未结应收，仅用于后续登记回款与核销，<b>绝对不送财务生成凭证</b>。</p>
      <div class="form-grid">
        <label>客户 *</label><select id="sl-customer">${customerOptions(aux)}</select>
        <label>项目</label><select id="sl-project">${projectOptions(aux)}</select>
        <label>财务期初明细 *</label><select id="sl-ob">${(opening.rows || []).filter((r) => r.kind === 'detail' && r.aux_party_id).map((r) => `<option value="${r.id}">${esc(r.item_no || '')}（${fmt(r.debit_amount)}）</option>`).join('')}</select>
        <label>原发生日</label><input type="date" id="sl-date" value="${todayStr()}">
        <label>约定到期日</label><input type="date" id="sl-due">
        <label>期初未结金额 *</label><input id="sl-amount" inputmode="decimal">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">补录</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        await post('/api/sale/invoices/opening', { customer_id: Number(val('sl-customer')), project_id: val('sl-project') || null, opening_balance_id: Number(val('sl-ob')), invoice_date: val('sl-date'), due_date: val('sl-due') || null, total_amount: Number(val('sl-amount')) || 0 });
        closeModal(); toast('期初补录完成'); renderSaleInvoices(el);
      } catch (e) { alert(e.message); }
    };
  };

  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const i = (await get(`/api/sale/invoices/${b.dataset.view}`)).invoice;
    const att = await get(`/api/sale/documents/invoice/${i.id}/attachments`).catch(() => ({ attachments: [] }));
    openModal('结算单 ' + i.invoice_no, `<div class="tbl-wrap"><table><tr><th>商品</th><th>数量</th><th>单价</th><th>税率</th><th class="num">未税</th><th class="num">税额</th><th class="num">价税合计</th></tr>
      ${i.items.map((l) => `<tr><td>${esc(l.item_code || '')} ${esc(l.item_name || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.untaxed_amount)}</td><td class="num">${fmt(l.tax_amount)}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</table></div>
      <div class="v-totals bal-ok">未税 ${fmt(i.untaxed_amount)} · 税额 ${fmt(i.tax_amount)} · 价税合计 ${fmt(i.total_amount)}${i.shipping_address ? ' · 送货地址 ' + esc(i.shipping_address) : ''}</div>
      <div class="card mt"><h3>附件</h3>
        <div class="toolbar"><input type="file" id="m-file"><button class="btn" id="m-upload">上传附件</button><span class="muted">合同/验收报告/发票扫描件</span></div>
        <div id="m-attlist">${(att.attachments || []).map((a) => `<div><a href="/api/attachment/${a.id}" target="_blank">${esc(a.file_name)}</a></div>`).join('') || '<span class="muted">暂无附件</span>'}</div>
      </div>`);
    document.getElementById('m-upload').onclick = async () => {
      const f = document.getElementById('m-file').files[0];
      if (!f) { alert('请选择文件'); return; }
      const data = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = () => reject(new Error('读取失败')); r.readAsDataURL(f); });
      try { await post('/api/attachment/upload', { data, file_name: f.name, sale_doc_type: 'invoice', sale_doc_id: i.id }); toast('已上传'); closeModal(); } catch (e) { alert(e.message); }
    };
  });
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const i = (await get(`/api/sale/invoices/${b.dataset.edit}`)).invoice;
    openForm(i);
  });
  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认送财务？将生成待审核草稿凭证，财务审核记账后正式确认收入。')) return;
    try { const r = await post(`/api/sale/invoices/${b.dataset.push}/push`); toast('已送财务，凭证 ' + (r.voucher_id ? '#' + r.voucher_id : '已存在')); renderSaleInvoices(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-trace]').forEach((b) => b.onclick = async () => {
    const i = (await get(`/api/sale/invoices/${b.dataset.trace}`)).invoice;
    const t = await get(`/api/sale/trace?invoice_no=${encodeURIComponent(i.invoice_no)}`);
    openModal('全链路追溯 · ' + i.invoice_no, `<div class="tbl-wrap"><table>
      <tr><th>环节</th><th>单号/凭证号</th><th>状态</th></tr>
      <tr><td>报价</td><td>${esc(t.quote?.quote_no || '—')}</td><td>${t.quote ? saleStatus(t.quote.status) : ''}</td></tr>
      <tr><td>订单</td><td>${esc(t.order?.order_no || '—')}</td><td>${t.order ? saleStatus(t.order.status) : ''}</td></tr>
      <tr><td>交付</td><td>${t.deliveries.map((d) => esc(d.delivery_no)).join('、') || '—'}</td><td></td></tr>
      <tr><td>业务来源</td><td>#${t.business_source?.id || '—'}</td><td>${t.business_source ? finStatus(t.business_source.status) : ''}</td></tr>
      <tr><td>凭证</td><td>${t.voucher ? esc(t.voucher.display_no || t.voucher.temp_no || ('#' + t.voucher.id)) : '—'}</td><td>${t.voucher ? vStatus(t.voucher.status) : ''}</td></tr>
      <tr><td>核销记录</td><td>${t.settlements.length} 条</td><td></td></tr>
      <tr><td>银行勾对</td><td>${t.bank_matches.length} 条</td><td></td></tr>
    </table></div>`);
  });
  el.querySelectorAll('[data-print]').forEach((b) => b.onclick = async () => {
    const i = (await get(`/api/sale/invoices/${b.dataset.print}`)).invoice;
    printSaleInvoice(i);
  });
  el.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认删除该结算单草稿？')) return;
    try { await del(`/api/sale/invoices/${b.dataset.del}`); toast('已删除'); renderSaleInvoices(el); } catch (e) { alert(e.message); }
  });
}

// ============ 销售收款 / 预收 / 退款 ============
export async function renderSaleReceipts(el) {
  const [d, aux] = await Promise.all([get('/api/sale/receipts'), loadAux()]);
  const TYPE = { receipt: '收款', advance: '预收', refund: '退款' };
  const F = {
    type: localStorage.getItem('sale-rf-type') || '',
    customer_id: localStorage.getItem('sale-rf-customer') || '',
    date_from: localStorage.getItem('sale-rf-from') || '',
    date_to: localStorage.getItem('sale-rf-to') || '',
    keyword: localStorage.getItem('sale-rf-keyword') || '',
  };
  const filtered = d.receipts.filter((r) => {
    if (F.type && r.receipt_type !== F.type) return false;
    if (F.customer_id && Number(r.customer_id) !== Number(F.customer_id)) return false;
    if (F.date_from && r.receipt_date && r.receipt_date < F.date_from) return false;
    if (F.date_to && r.receipt_date && r.receipt_date > F.date_to) return false;
    if (F.keyword) {
      const kw = String(F.keyword).toLowerCase();
      if (!String(r.receipt_no || '').toLowerCase().includes(kw) && !String(r.customer_name || '').toLowerCase().includes(kw)) return false;
    }
    return true;
  });
  const expFilters = () => {
    const f = {};
    if (F.type) f.receipt_type = F.type;
    if (F.customer_id) f.customer_id = Number(F.customer_id);
    if (F.date_from) f.date_from = F.date_from;
    if (F.date_to) f.date_to = F.date_to;
    if (F.keyword) f.keyword = F.keyword;
    return f;
  };
  el.innerHTML = `
    <div class="card"><h2>销售收款 / 预收 / 退款</h2>
      <div class="toolbar">
        <button class="btn primary" id="sr-add">登记收款</button>
        <button class="btn" id="sr-export">导出</button>
        <select id="rf-type"><option value="">全部类型</option>${[['receipt','收款'],['advance','预收'],['refund','退款']].map(([v,l]) => `<option value="${v}" ${F.type === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <select id="rf-customer">${customerOptions(aux, F.customer_id)}</select>
        <input type="date" id="rf-from" value="${F.date_from}" title="收款日期起">
        <input type="date" id="rf-to" value="${F.date_to}" title="收款日期止">
        <input id="rf-keyword" value="${esc(F.keyword)}" placeholder="单号/客户关键词">
        <button class="btn" id="rf-query">查询</button>
        <span class="spacer"></span>
        <span class="muted">共 ${filtered.length} 条</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>单号</th><th>日期</th><th>客户</th><th>类型</th><th>金额</th><th>银行账户</th><th>状态</th><th>操作</th></tr>
        ${filtered.map((r) => `<tr>
          <td>${esc(r.receipt_no)}</td><td>${esc(r.receipt_date || '')}</td><td>${esc(r.customer_name || '')}</td>
          <td>${TYPE[r.receipt_type] || r.receipt_type}</td><td class="num">${fmt(r.amount)}</td><td>${esc(r.bank_name || '')}</td>
          <td>${saleStatus(r.status)}</td>
          <td>
            ${!r.voucher_id && hasCap('sale_receipt') ? `<button class="btn small primary" data-push="${r.id}">送财务</button>` : ''}
            ${!r.voucher_id && hasCap('sale_receipt') ? `<button class="btn small" data-link="${r.id}">关联凭证</button>` : ''}
            ${r.voucher_id ? `<a class="btn small" href="#/voucher/${r.voucher_id}">凭证</a>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无收款记录</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('sr-export').onclick = () => openExportDialog('sale_receipts', expFilters());
  document.getElementById('rf-query').onclick = () => {
    localStorage.setItem('sale-rf-type', val('rf-type'));
    localStorage.setItem('sale-rf-customer', val('rf-customer'));
    localStorage.setItem('sale-rf-from', val('rf-from'));
    localStorage.setItem('sale-rf-to', val('rf-to'));
    localStorage.setItem('sale-rf-keyword', val('rf-keyword'));
    renderSaleReceipts(el);
  };

  document.getElementById('sr-add').onclick = async () => {
    const [aux, banks, invoices] = await Promise.all([loadAux(), loadBankAccounts(), get('/api/sale/invoices')]);
    const openInvoices = invoices.invoices.filter((i) => !i.is_opening && i.status !== 'voided' && i.voucher_id);
    openModal('登记收款 / 预收 / 退款', `
      <div class="form-grid">
        <label>类型 *</label><select id="sl-type"><option value="receipt">收款（结清结算单）</option><option value="advance">预收款</option><option value="refund">退款</option></select>
        <label>客户 *</label><select id="sl-customer">${customerOptions(aux)}</select>
        <label>银行账户 *</label><select id="sl-bank">${banks.map((b) => `<option value="${b.id}">${esc(b.name)}（尾号${esc((b.account_no_masked || '').slice(-4))}）</option>`).join('')}</select>
        <label>收款日期</label><input type="date" id="sl-date" value="${todayStr()}">
        <label>实收金额 *</label><input id="sl-amount" inputmode="decimal">
        <label>银行回单号</label><input id="sl-refno">
        <label>待转销项税额（预收时）</label><input id="sl-vat" inputmode="decimal" placeholder="0">
        <label>关联订单（预收）</label><input id="sl-order" placeholder="订单 ID，可空">
      </div>
      <div class="card mt"><h3>分配结清的结算单（仅收款）</h3><div id="sl-alloc"></div></div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    const renderAlloc = () => {
      document.getElementById('sl-alloc').innerHTML = openInvoices.map((i) => `<label style="display:flex;gap:8px;align-items:center;margin-bottom:4px"><input type="checkbox" class="sl-alloc-chk" value="${i.id}"> ${esc(i.invoice_no)} ${esc(i.customer_name || '')}（未结 ${fmt(i.total_amount)}）<input class="sl-alloc-amt num" placeholder="金额" inputmode="decimal" style="width:120px"></label>`).join('') || '<span class="muted">暂无已推送结算单</span>';
    };
    renderAlloc();
    document.getElementById('m-ok').onclick = async () => {
      try {
        const type = val('sl-type');
        const allocations = [];
        if (type === 'receipt') {
          document.querySelectorAll('.sl-alloc-chk:checked').forEach((c) => {
            const amt = c.closest('label').querySelector('.sl-alloc-amt').value;
            allocations.push({ invoice_id: Number(c.value), amount: Number(amt) || 0 });
          });
        }
        await post('/api/sale/receipts', { customer_id: Number(val('sl-customer')), bank_account_id: Number(val('sl-bank')), receipt_type: type, receipt_date: val('sl-date'), amount: Number(val('sl-amount')) || 0, bank_ref_no: val('sl-refno'), order_id: val('sl-order') || null, allocations });
        closeModal(); toast('已登记'); renderSaleReceipts(el);
      } catch (e) { alert(e.message); }
    };
  };

  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认送财务？将生成收款/预收/退款待审核凭证。')) return;
    try { const r = await post(`/api/sale/receipts/${b.dataset.push}/push`); toast('已送财务'); renderSaleReceipts(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-link]').forEach((b) => b.onclick = () => {
    openModal('关联已有已记账收款凭证', `<p class="muted">财务已先按银行流水录好收款凭证时，直接关联即可，避免重复入账。</p>
      <div class="form-grid"><label>凭证 ID *</label><input id="m-vid" inputmode="numeric"></div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">关联</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post(`/api/sale/receipts/${b.dataset.link}/link-voucher`, { voucher_id: Number(val('m-vid')) }); closeModal(); toast('已关联'); renderSaleReceipts(el); } catch (e) { alert(e.message); }
    };
  });
}

// ============ 退货与折让红字单 ============
export async function renderSaleCredits(el) {
  const d = await get('/api/sale/credit-notes');
  el.innerHTML = `
    <div class="card"><h2>退货 / 折让红字单</h2>
      <div class="toolbar">
        <button class="btn primary" id="sc-add">新增红字单</button>
        <span class="muted">仅原结算单财务已记账后才能开红字；累计冲销不超原单金额/数量。</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>红字单号</th><th>原结算单</th><th>客户</th><th>类型</th><th>价税合计</th><th>状态</th><th>操作</th></tr>
        ${d.credit_notes.map((c) => `<tr>
          <td>${esc(c.credit_no)}</td><td>${esc(c.orig_invoice_no || '')}</td><td>${esc(c.customer_name || '')}</td>
          <td>${c.credit_type === 'allowance' ? '折让' : '退货'}</td><td class="num">${fmt(c.total_amount)}</td><td>${saleStatus(c.status)}</td>
          <td>
            ${c.status === 'draft' && hasCap('sale_approve') ? `<button class="btn small primary" data-approve="${c.id}">审批</button>` : ''}
            ${['approved', 'pushed'].includes(c.status) ? `<button class="btn small approved" disabled>已审核</button>` : ''}
            ${c.status === 'approved' && hasCap('sale_credit') ? `<button class="btn small primary" data-push="${c.id}">推红字凭证</button>` : ''}
            ${c.voucher_id ? `<a class="btn small" href="#/voucher/${c.voucher_id}">凭证</a>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="7" class="muted">暂无红字单</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('sc-add').onclick = async () => {
    const [aux, taxRates, saleItems, invoices] = await Promise.all([loadAux(), loadTaxRates(), loadSaleItems(), get('/api/sale/invoices')]);
    const posted = invoices.invoices.filter((i) => !i.is_opening && i.voucher_status === 'posted');
    openModal('新增退货/折让单', `
      <div class="form-row">
        <div><label class="muted">原结算单 *</label><select id="sl-orig">${posted.map((i) => `<option value="${i.id}">${esc(i.invoice_no)}（${fmt(i.total_amount)}）</option>`).join('') || '<option value="">（无已记账结算单）</option>'}</select></div>
        <div><label class="muted">类型</label><select id="sl-type"><option value="allowance">折让</option><option value="return">退货</option></select></div>
        <div><label class="muted">处理方式</label><select id="sl-mode"><option value="offset_ar">冲减应收</option><option value="refund">转退款</option></select></div>
      </div>
      <div class="form-row">
        <div><label class="muted">业务日期</label><input type="date" id="sl-date" value="${todayStr()}"></div>
        <div><label class="muted">建议会计日期</label><input type="date" id="sl-vdate" value="${todayStr()}"></div>
        <div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="sl-inclusive"> 含税价</label></div>
      </div>
      ${saleLineEditorHtml()}
      <div class="form-row"><div><label class="muted">原因</label><input id="sl-reason" placeholder="退货/折让原因"></div></div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`, { wide: true });
    const editor = setupLineEditor(taxRates, saleItems, null);
    document.getElementById('m-ok').onclick = async () => {
      try {
        const body = { orig_invoice_id: Number(val('sl-orig')), credit_type: val('sl-type'), handle_mode: val('sl-mode'), credit_date: val('sl-date'), voucher_date: val('sl-vdate'), tax_included: document.getElementById('sl-inclusive').checked ? 1 : 0, items: editor.collect(), reason: val('sl-reason') };
        if (!body.orig_invoice_id) { alert('请选择已记账的原结算单'); return; }
        await post('/api/sale/credit-notes', body);
        closeModal(); toast('已保存'); renderSaleCredits(el);
      } catch (e) { alert(e.message); }
    };
  };

  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认审批通过该退货/折让单？')) return;
    try { await post(`/api/sale/credit-notes/${b.dataset.approve}/approve`); toast('已审批'); renderSaleCredits(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认推送红字凭证？将以 is_red 生成冲销原结算单的红字待审核凭证。')) return;
    try { const r = await post(`/api/sale/credit-notes/${b.dataset.push}/push`); toast('已推送红字凭证'); renderSaleCredits(el); } catch (e) { alert(e.message); }
  });
}

// ============ 业财对账与销售台账 ============
export async function renderSaleReconcile(el) {
  const asOf = localStorage.getItem('sale-asof') || todayStr();
  localStorage.setItem('sale-asof', asOf);
  const d = await get(`/api/sale/reconcile?as_of=${asOf}`);
  el.innerHTML = `
    <div class="card"><h2>业财对账表</h2>
      <div class="toolbar">
        <label>截止日期</label><input type="date" id="sr-date" value="${asOf}">
        <button class="btn" id="sr-filter">查询</button>
        <button class="btn" id="sr-export">导出</button>
        <span class="muted">销售端未结 vs 财务 ${esc(d.account?.code || '1122')} 应收余额，差额逐客户展示。</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>客户</th><th class="num">销售端未结</th><th class="num">财务应收余额</th><th class="num">差额</th></tr>
        ${d.rows.map((r) => `<tr>
          <td>${esc(r.party_name)}</td><td class="num">${fmt(r.sales_outstanding)}</td><td class="num">${fmt(r.financial_outstanding)}</td>
          <td class="num ${Math.abs(r.diff) < 0.005 ? 'green' : 'red'}">${fmt(r.diff)}</td>
        </tr>`).join('') || '<tr><td colspan="4" class="muted">暂无数据</td></tr>'}
      </table></div>
    </div>
    <div class="card"><h2>在途单（已推送未记账）</h2>
      <div class="tbl-wrap"><table>
        <tr><th>结算单号</th><th>金额</th><th>财务状态</th></tr>
        ${(d.in_transit || []).map((t) => `<tr><td>${esc(t.invoice_no)}</td><td class="num">${fmt(t.total_amount)}</td><td>${finStatus(t.fin_status)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">无在途单</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('sr-filter').onclick = () => { localStorage.setItem('sale-asof', val('sr-date')); renderSaleReconcile(el); };
  document.getElementById('sr-export').onclick = () => openExportDialog('sale_reconcile', { as_of: asOf });
}

// ============ 销售汇总报表 / 仪表盘 / 交接 ============
export async function renderSaleReports(el) {
  const [dash, rep, aux] = await Promise.all([get('/api/sale/dashboard'), get('/api/sale/reports'), loadAux()]);
  const spId = localStorage.getItem('sale-sp') || '';
  el.innerHTML = `
    <div class="kpis">
      <div class="kpi"><div class="v">${dash.to_push.count}</div><div class="k">待推财务结算单</div></div>
      <div class="kpi"><div class="v">${fmt(dash.to_push.amount)}</div><div class="k">待推金额</div></div>
      <div class="kpi"><div class="v">${dash.pending_quotes}</div><div class="k">待审批报价</div></div>
      <div class="kpi"><div class="v">${dash.overdue.count}</div><div class="k">逾期结算单</div></div>
      <div class="kpi"><div class="v">${fmt(dash.ar_outstanding)}</div><div class="k">应收未结余额</div></div>
    </div>
    <div class="card"><h2>订单执行进度</h2><div class="tbl-wrap"><table>
      <tr><th>订单号</th><th>客户</th><th class="num">订单金额</th><th class="num">已交付</th><th class="num">已结算</th><th class="num">已收款</th><th>状态</th></tr>
      ${rep.order_progress.map((o) => `<tr><td>${esc(o.order_no)}</td><td>${esc(o.customer_name)}</td><td class="num">${fmt(o.ordered)}</td><td class="num">${fmt(o.delivered)}</td><td class="num">${fmt(o.invoiced)}</td><td class="num">${fmt(o.received)}</td><td>${saleStatus(o.status)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">暂无订单</td></tr>'}
    </table></div></div>
    <div class="card"><h2>按客户汇总</h2><div class="tbl-wrap"><table>
      <tr><th>客户</th><th class="num">报价</th><th class="num">订单</th><th class="num">结算</th><th class="num">已收</th><th class="num">未结</th></tr>
      ${rep.by_customer.map((c) => `<tr><td>${esc(c.customer_name)}</td><td class="num">${fmt(c.quoted || 0)}</td><td class="num">${fmt(c.ordered || 0)}</td><td class="num">${fmt(c.invoiced || 0)}</td><td class="num">${fmt(c.received || 0)}</td><td class="num">${fmt(c.outstanding || 0)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无客户</td></tr>'}
    </table></div></div>
    <div class="card"><h2>按商品汇总</h2><div class="tbl-wrap"><table>
      <tr><th>商品</th><th class="num">数量</th><th class="num">金额</th></tr>
      ${rep.by_item.map((x) => `<tr><td>${esc(x.item)}</td><td class="num">${x.qty}</td><td class="num">${fmt(x.amount)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">暂无商品</td></tr>'}
    </table></div></div>
    <div class="card"><h2>按销售员汇总</h2><div class="tbl-wrap"><table>
      <tr><th>销售员</th><th class="num">结算金额</th><th class="num">已收款</th></tr>
      ${rep.by_salesperson.map((x) => `<tr><td>${esc(x.salesperson_name)}</td><td class="num">${fmt(x.invoiced)}</td><td class="num">${fmt(x.received)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">暂无销售员</td></tr>'}
    </table></div></div>
    <div class="card"><h2>退货 / 折让台账</h2><div class="tbl-wrap"><table>
      <tr><th>红字单号</th><th>类型</th><th class="num">金额</th><th>状态</th></tr>
      ${rep.credit_notes.map((c) => `<tr><td>${esc(c.credit_no)}</td><td>${c.credit_type === 'allowance' ? '折让' : '退货'}</td><td class="num">${fmt(c.total_amount)}</td><td>${saleStatus(c.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">暂无红字单</td></tr>'}
    </table></div></div>
    <div class="card"><h2>销售员交接清单</h2>
      <div class="toolbar"><label>选择销售员</label><select id="sr-sp">${'<option value="">（全部）</option>' + (aux.employee || []).map((e) => `<option value="${e.id}" ${String(e.id) === spId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></div>
      <div class="tbl-wrap"><table><tr><th>类型</th><th>单号</th><th class="num">金额</th></tr>
      ${rep.handover.map((h) => `<tr><td>${esc(h.type)}</td><td>${esc(h.no)}</td><td class="num">${fmt(h.amount)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">未选择销售员</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('sr-sp').onchange = () => { localStorage.setItem('sale-sp', val('sr-sp')); renderSaleReports(el); };
}

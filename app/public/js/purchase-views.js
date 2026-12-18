// js/purchase-views.js — 采购模块页面（物料/订单/收货/结算/退货/付款）
import { get, post, put, del, toast, fmt, esc } from './api.js';
import { getUser, hasCap, openModal, closeModal } from './app.js';
import { openExportDialog } from './views.js';

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
function companyId() { return localStorage.getItem('companyId') || ''; }
function val(id) { return document.getElementById(id).value; }
const todayStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

async function loadAux() {
  const [p, dept, emp, proj] = await Promise.all([get('/api/aux/party'), get('/api/aux/department'), get('/api/aux/employee'), get('/api/aux/project')]);
  return { party: p.items || [], department: dept.items || [], employee: emp.items || [], project: proj.items || [] };
}
async function loadTaxRates() { return ((await get('/api/tax')).rates || []).filter((r) => r.status === 'active'); }
async function loadBankAccounts() { return ((await get('/api/bank/accounts')).accounts || []).filter((a) => a.status === 'active'); }
async function loadPurchaseItems() { return (await get('/api/purchase/items')).items || []; }
async function loadWarehouses() { return ((await get('/api/warehouse')).warehouses || []).filter((w) => w.status === 'active'); }

const P_STATUS = { draft: '草稿', submitted: '已提交', confirmed: '已确认', partial_received: '部分收货', received: '已收货', closed: '已关闭', voided: '已作废', approved: '已审批', pushed: '已推送', partial_paid: '部分付款', paid: '已结清' };
const FIN_STATUS = { pending: '待审核', returned: '已退回', posted: '已记账', corrected: '已更正', voided: '已作废' };
const V_STATUS = { draft: '待审核', submitted: '待审核', approved: '待记账', posted: '已记账', void: '已作废' };
const pStatus = (s) => P_STATUS[s] || s;

function supplierOptions(aux, selected) {
  const list = (aux.party || []).filter((p) => p.is_supplier);
  return '<option value="">（选供应商）</option>' + list.map((p) => `<option value="${p.id}" ${Number(p.id) === Number(selected) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function projectOptions(aux, selected) {
  return '<option value="">（选项目）</option>' + (aux.project || []).map((p) => `<option value="${p.id}" ${Number(p.id) === Number(selected) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function warehouseOptions(list, selected) {
  return '<option value="">（选仓库）</option>' + list.map((w) => `<option value="${w.id}" ${Number(w.id) === Number(selected) ? 'selected' : ''}>${esc(w.name)}</option>`).join('');
}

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

function lineEditorHtml() {
  return `<div class="tbl-wrap"><table class="sl-lines-table">
      <colgroup><col style="width:24%"><col style="width:8%"><col style="width:12%"><col style="width:8%"><col style="width:14%"><col style="width:11%"><col style="width:11%"><col style="width:12%"></colgroup>
      <thead><tr><th>物料</th><th>数量</th><th>单价</th><th>折扣</th><th>税率</th><th class="num">未税</th><th class="num">税额</th><th class="num">价税合计</th><th></th></tr></thead>
      <tbody id="pl-tbody"></tbody></table></div>
    <div class="v-totals" id="pl-totals"></div>
    <div class="toolbar"><button class="btn" id="pl-addline">+ 加一行</button></div>`;
}

function setupPurchaseLineEditor(taxRates, items, initialItems) {
  const tbody = document.getElementById('pl-tbody');
  const taxById = new Map(taxRates.map((t) => [t.id, t]));
  const itemById = new Map(items.map((s) => [s.id, s]));
  const taxIncluded = () => { const el = document.getElementById('pl-inclusive'); return el && el.checked ? 1 : 0; };
  const itemOpts = '<option value="">（选物料）</option>' + items.filter((s) => s.status === 'active').map((s) => `<option value="${s.id}">${esc(s.code)} ${esc(s.name)}</option>`).join('');
  const taxOpts = '<option value="">（0%）</option>' + taxRates.map((t) => `<option value="${t.id}" data-rate="${t.rate}">${esc(t.name)}</option>`).join('');

  function rowCells(line) {
    return `<td><select class="pl-item">${itemOpts}</select></td>
      <td><input class="pl-qty num" value="${line.quantity ?? 1}" inputmode="decimal"></td>
      <td><input class="pl-price num" value="${line.unit_price ?? ''}" inputmode="decimal"></td>
      <td><input class="pl-discount num" value="${line.discount_amount ?? 0}" inputmode="decimal"></td>
      <td><select class="pl-tax">${taxOpts}</select></td>
      <td class="pl-untaxed num"></td><td class="pl-taxamt num"></td><td class="pl-total num"></td>
      <td><button class="btn small danger pl-del" type="button">删</button></td>`;
  }
  function bindRow(tr) {
    tr.querySelector('.pl-item').addEventListener('change', () => {
      const it = itemById.get(Number(tr.querySelector('.pl-item').value));
      if (it) { tr.querySelector('.pl-price').value = it.default_purchase_price ?? ''; if (it.default_tax_rate_id) tr.querySelector('.pl-tax').value = it.default_tax_rate_id; }
      recalc();
    });
    tr.querySelector('.pl-qty').addEventListener('input', recalc);
    tr.querySelector('.pl-price').addEventListener('input', recalc);
    tr.querySelector('.pl-discount').addEventListener('input', recalc);
    tr.querySelector('.pl-tax').addEventListener('change', recalc);
    tr.querySelector('.pl-del').addEventListener('click', () => { tr.remove(); recalc(); });
  }
  function recalc() {
    let ut = 0, tx = 0, tt = 0;
    tbody.querySelectorAll('.pl-row').forEach((tr) => {
      const taxSel = tr.querySelector('.pl-tax');
      const taxOpt = taxSel.options[taxSel.selectedIndex];
      const rate = taxOpt && taxOpt.value ? Number(taxOpt.dataset.rate) : 0;
      const c = computeLine({ quantity: tr.querySelector('.pl-qty').value, unit_price: tr.querySelector('.pl-price').value, discount_amount: tr.querySelector('.pl-discount').value, tax_rate: rate }, taxIncluded());
      tr.querySelector('.pl-untaxed').textContent = fmt(c.untaxed_amount);
      tr.querySelector('.pl-taxamt').textContent = fmt(c.tax_amount);
      tr.querySelector('.pl-total').textContent = fmt(c.total_amount);
      ut = r2(ut + c.untaxed_amount); tx = r2(tx + c.tax_amount); tt = r2(tt + c.total_amount);
    });
    const totals = document.getElementById('pl-totals');
    if (totals) { totals.innerHTML = `未税合计 <b>${fmt(ut)}</b> · 税额合计 <b>${fmt(tx)}</b> · 价税合计 <b>${fmt(tt)}</b>`; totals.className = 'v-totals' + (Math.abs(ut + tx - tt) < 0.005 ? ' bal-ok' : ' bal-bad'); }
  }
  function addRow(line = {}) {
    const tr = document.createElement('tr');
    tr.className = 'pl-row';
    tr.innerHTML = rowCells(line);
    if (line.item_id) tr.querySelector('.pl-item').value = line.item_id;
    if (line.tax_rate_id) tr.querySelector('.pl-tax').value = line.tax_rate_id;
    tbody.appendChild(tr);
    bindRow(tr);
    recalc();
    return tr;
  }
  function collect() {
    const lines = [];
    tbody.querySelectorAll('.pl-row').forEach((tr) => {
      const itemSel = tr.querySelector('.pl-item');
      const it = itemById.get(Number(itemSel.value));
      const taxSel = tr.querySelector('.pl-tax');
      const taxOpt = taxSel.options[taxSel.selectedIndex];
      const rate = taxOpt && taxOpt.value ? Number(taxOpt.dataset.rate) : 0;
      const price = r2(Number(tr.querySelector('.pl-price').value) || 0);
      if (!itemSel.value && !price) return;
      const taxRateId = taxOpt && taxOpt.value ? Number(taxOpt.value) : null;
      const t = taxById.get(taxRateId);
      lines.push({ item_id: itemSel.value ? Number(itemSel.value) : null, item_code: it?.code || null, item_name: it?.name || null, spec: it?.spec || '', unit: it?.unit || '', quantity: r2(Number(tr.querySelector('.pl-qty').value) || 0), unit_price: price, discount_amount: r2(Number(tr.querySelector('.pl-discount').value) || 0), tax_rate_id: taxRateId, tax_rate_name: t?.name || null, tax_rate: rate });
    });
    return lines;
  }
  (initialItems && initialItems.length ? initialItems : [{}]).forEach(addRow);
  const addBtn = document.getElementById('pl-addline');
  if (addBtn) addBtn.addEventListener('click', () => addRow());
  const incEl = document.getElementById('pl-inclusive');
  if (incEl) incEl.addEventListener('change', recalc);
  return { collect };
}

// ============ 采购物料 + 科目映射 ============
export async function renderPurchaseItems(el) {
  const items = await loadPurchaseItems();
  el.innerHTML = `
    <div class="card"><h2>采购物料目录</h2>
      <div class="toolbar"><button class="btn primary" id="pi-add">新增物料</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>编码</th><th>名称</th><th>类型</th><th>单位</th><th>参考进价</th><th>默认税率</th><th>状态</th><th>操作</th></tr>
        ${items.map((i) => `<tr><td>${esc(i.code)}</td><td>${esc(i.name)}</td><td>${i.item_type === 'service' ? '服务' : i.item_type === 'material' ? '原材料' : '商品'}</td><td>${esc(i.unit)}</td><td class="num">${fmt(i.default_purchase_price)}</td><td>${esc(i.tax_name || '')}</td><td>${i.status === 'active' ? '' : '<span class="red">停用</span>'}</td><td><button class="btn small" data-edit="${i.id}">编辑</button> <button class="btn small ${i.status === 'active' ? 'danger' : 'primary'}" data-toggle="${i.id}" data-status="${i.status}">${i.status === 'active' ? '停用' : '启用'}</button></td></tr>`).join('') || '<tr><td colspan="8" class="muted">暂无物料</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('pi-add').onclick = async () => {
    const taxRates = await loadTaxRates();
    openModal('新增物料', `<div class="form-grid">
      <label>编码 *</label><input id="m-code"><label>名称 *</label><input id="m-name">
      <label>类型</label><select id="m-type"><option value="inventory">商品</option><option value="material">原材料</option><option value="service">服务</option><option value="consumable">耗材</option></select>
      <label>规格</label><input id="m-spec"><label>单位</label><input id="m-unit" value="个">
      <label>参考进价</label><input id="m-price" inputmode="decimal"><label>默认税率</label><select id="m-tax"><option value="">（无）</option>${taxRates.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>
    </div><div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/purchase/items', { code: val('m-code'), name: val('m-name'), item_type: val('m-type'), spec: val('m-spec'), unit: val('m-unit'), default_purchase_price: Number(val('m-price')) || 0, default_tax_rate_id: val('m-tax') || null, is_stock_item: 1 }); closeModal(); toast('已新增'); renderPurchaseItems(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const i = items.find((x) => x.id === Number(b.dataset.edit));
    const taxRates = await loadTaxRates();
    openModal('编辑物料', `<div class="form-grid">
      <label>名称</label><input id="m-name" value="${esc(i.name)}"><label>类型</label><select id="m-type"><option value="inventory" ${i.item_type === 'inventory' ? 'selected' : ''}>商品</option><option value="material" ${i.item_type === 'material' ? 'selected' : ''}>原材料</option><option value="service" ${i.item_type === 'service' ? 'selected' : ''}>服务</option></select>
      <label>规格</label><input id="m-spec" value="${esc(i.spec || '')}"><label>单位</label><input id="m-unit" value="${esc(i.unit)}">
      <label>参考进价</label><input id="m-price" value="${i.default_purchase_price ?? ''}" inputmode="decimal"><label>默认税率</label><select id="m-tax"><option value="">（无）</option>${taxRates.map((t) => `<option value="${t.id}" ${t.id === i.default_tax_rate_id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
    </div><div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await put(`/api/purchase/items/${i.id}`, { name: val('m-name'), item_type: val('m-type'), spec: val('m-spec'), unit: val('m-unit'), default_purchase_price: Number(val('m-price')) || 0, default_tax_rate_id: val('m-tax') || null }); closeModal(); toast('已保存'); renderPurchaseItems(el); } catch (e) { alert(e.message); }
    };
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    const next = b.dataset.status === 'active' ? 'disabled' : 'active';
    try { await put(`/api/purchase/items/${b.dataset.toggle}`, { status: next }); toast(next === 'active' ? '已启用' : '已停用'); renderPurchaseItems(el); } catch (e) { alert(e.message); }
  });
}

// ============ 采购科目映射 ============
export async function renderPurchaseConfig(el) {
  const [cfg, accounts] = await Promise.all([get('/api/purchase/config'), get('/api/account')]);
  const accLeaf = accounts.accounts.filter((a) => a.is_leaf === 1);
  const accOpts = '<option value="">（未配置）</option>' + accLeaf.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  const c = cfg.config || {};
  el.innerHTML = `
    <div class="card"><h2>采购科目映射</h2>
      <p class="muted">推送财务时按此映射自动组装应付/预付/进项税/库存分录。</p>
      <div class="form-grid">
        <label>应付账款科目</label><select id="pc-payable">${accOpts}</select>
        <label>预付账款科目</label><select id="pc-prepaid">${accOpts}</select>
        <label>进项税额科目</label><select id="pc-input">${accOpts}</select>
        <label>库存商品/原材料科目</label><select id="pc-cost">${accOpts}</select>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="pc-save">保存映射</button></div>
    </div>`;
  document.getElementById('pc-payable').value = c.payable_account_id || '';
  document.getElementById('pc-prepaid').value = c.prepaid_account_id || '';
  document.getElementById('pc-input').value = c.input_tax_account_id || '';
  document.getElementById('pc-cost').value = c.default_cost_account_id || '';
  document.getElementById('pc-save').onclick = async () => {
    try { await put('/api/purchase/config', { payable_account_id: val('pc-payable') || null, prepaid_account_id: val('pc-prepaid') || null, input_tax_account_id: val('pc-input') || null, default_cost_account_id: val('pc-cost') || null }); toast('已保存'); } catch (e) { alert(e.message); }
  };
}

// ============ 供应商档案（主数据） ============
export async function renderVendors(el) {
  const aux = await loadAux();
  const list = (aux.party || []).filter((p) => p.is_supplier);
  el.innerHTML = `
    <div class="card"><h2>供应商档案</h2>
      <div class="toolbar"><button class="btn primary" id="ve-add">新增供应商</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>编码</th><th>名称</th><th>联系人/电话</th><th>操作</th></tr>
        ${list.map((p) => `<tr><td>${esc(p.code)}</td><td>${esc(p.name)}</td><td>${esc(p.contact || '')}</td><td><button class="btn small" data-edit="${p.id}">编辑</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">暂无供应商</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('ve-add').onclick = () => {
    openModal('新增供应商', `<div class="form-grid">
      <label>编码 *</label><input id="m-code">
      <label>名称 *</label><input id="m-name">
      <label>联系人/电话</label><input id="m-contact">
    </div><div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/aux/party', { code: val('m-code'), name: val('m-name'), is_customer: false, is_supplier: true, contact: val('m-contact') }); closeModal(); toast('已新增'); renderVendors(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => {
    const p = list.find((x) => x.id === Number(b.dataset.edit));
    if (!p) return;
    openModal('编辑供应商 - ' + p.name, `<div class="form-grid">
      <label>名称</label><input id="m-name" value="${esc(p.name)}">
      <label>联系人/电话</label><input id="m-contact" value="${esc(p.contact || '')}">
    </div><div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await put(`/api/aux/party/${p.id}`, { name: val('m-name'), contact: val('m-contact') }); closeModal(); toast('已保存'); renderVendors(el); } catch (e) { alert(e.message); }
    };
  });
}

// ============ 采购订单 ============
export async function renderPurchaseOrders(el) {
  const [d, aux] = await Promise.all([get('/api/purchase/orders'), loadAux()]);
  el.innerHTML = `
    <div class="card"><h2>采购订单</h2>
      <div class="toolbar"><button class="btn primary" id="po-add">新增订单</button><button class="btn" id="po-export">导出</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>订单号</th><th>供应商</th><th>下单日期</th><th>价税合计</th><th>状态</th><th>操作</th></tr>
        ${d.orders.map((o) => `<tr><td>${esc(o.order_no)}</td><td>${esc(o.supplier_name || '')}</td><td>${esc(o.order_date)}</td><td class="num">${fmt(o.total)}</td><td>${pStatus(o.status)}</td><td>
          <button class="btn small" data-view="${o.id}">查看</button>
          ${o.status === 'draft' && hasCap('purchase_order') ? `<button class="btn small" data-edit="${o.id}">编辑</button>` : ''}
          ${o.status === 'draft' && hasCap('purchase_order') ? `<button class="btn small primary" data-submit="${o.id}">提交</button>` : ''}
          ${o.status === 'submitted' && hasCap('purchase_order') ? `<button class="btn small" data-withdraw="${o.id}">撤回</button>` : ''}
          ${o.status === 'submitted' && hasCap('purchase_approve') ? `<button class="btn small primary" data-approve="${o.id}">审批</button>` : ''}
          ${['confirmed', 'partial_received', 'received', 'closed'].includes(o.status) ? `<button class="btn small approved" disabled>已确认</button>` : ''}
        </td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无订单</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('po-export').onclick = () => openExportDialog('purchase_orders', {});
  document.getElementById('po-add').onclick = async () => {
    const [aux2, taxRates, items] = await Promise.all([loadAux(), loadTaxRates(), loadPurchaseItems()]);
    openModal('新增采购订单', `
      <div class="form-row"><div><label class="muted">供应商 *</label><select id="pl-supplier">${supplierOptions(aux2)}</select></div><div><label class="muted">项目</label><select id="pl-project">${projectOptions(aux2)}</select></div><div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="pl-inclusive"> 含税价</label></div></div>
      <div class="form-row"><div><label class="muted">下单日期</label><input type="date" id="pl-date" value="${todayStr()}"></div><div><label class="muted">约定交付日</label><input type="date" id="pl-delivery"></div></div>
      ${lineEditorHtml()}
      <div class="toolbar mt"><button class="btn" id="pl-cancel">取消</button><span class="spacer"></span><button class="btn primary" id="pl-save">保存草稿</button></div>`, { wide: true });
    const editor = setupPurchaseLineEditor(taxRates, items, null);
    document.getElementById('pl-cancel').onclick = () => closeModal();
    document.getElementById('pl-save').onclick = async () => {
      try { const body = { supplier_id: Number(val('pl-supplier')), project_id: val('pl-project') || null, order_date: val('pl-date'), delivery_date: val('pl-delivery') || null, tax_included: document.getElementById('pl-inclusive').checked ? 1 : 0, items: editor.collect() }; if (!body.supplier_id) { alert('请选择供应商'); return; } await post('/api/purchase/orders', body); closeModal(); toast('已保存'); renderPurchaseOrders(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const o = (await get(`/api/purchase/orders/${b.dataset.view}`)).order;
    openModal('订单 ' + o.order_no, `<div class="tbl-wrap"><table><tr><th>物料</th><th>数量</th><th>单价</th><th>税率</th><th class="num">价税合计</th></tr>${o.items.map((l) => `<tr><td>${esc(l.item_code || '')} ${esc(l.item_name || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</table></div><div class="v-totals bal-ok">未税 ${fmt(o.untaxed)} · 税额 ${fmt(o.tax)} · 价税合计 ${fmt(o.total)}</div>`);
  });
  el.querySelectorAll('[data-submit]').forEach((b) => b.onclick = async () => { if (!confirm('确认提交审批？')) return; try { await post(`/api/purchase/orders/${b.dataset.submit}/submit`); toast('已提交'); renderPurchaseOrders(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => { if (!confirm('确认审批通过？')) return; try { await post(`/api/purchase/orders/${b.dataset.approve}/approve`); toast('已审批'); renderPurchaseOrders(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-withdraw]').forEach((b) => b.onclick = async () => { if (!confirm('确认撤回至草稿？')) return; try { await post(`/api/purchase/orders/${b.dataset.withdraw}/withdraw`); toast('已撤回'); renderPurchaseOrders(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const [aux2, taxRates, items, res] = await Promise.all([loadAux(), loadTaxRates(), loadPurchaseItems(), get(`/api/purchase/orders/${b.dataset.edit}`)]);
    const o = res.order;
    openModal('编辑订单 ' + o.order_no, `
      <div class="form-row"><div><label class="muted">供应商 *</label><select id="pl-supplier">${supplierOptions(aux2, o.supplier_id)}</select></div><div><label class="muted">项目</label><select id="pl-project">${projectOptions(aux2, o.project_id)}</select></div><div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="pl-inclusive" ${o.tax_included ? 'checked' : ''}> 含税价</label></div></div>
      <div class="form-row"><div><label class="muted">下单日期</label><input type="date" id="pl-date" value="${o.order_date}" disabled></div><div><label class="muted">约定交付日</label><input type="date" id="pl-delivery" value="${o.delivery_date || ''}"></div></div>
      ${lineEditorHtml()}
      <div class="toolbar mt"><button class="btn" id="pl-cancel">取消</button><span class="spacer"></span><button class="btn primary" id="pl-save">保存修改</button></div>`, { wide: true });
    const editor = setupPurchaseLineEditor(taxRates, items, o.items);
    document.getElementById('pl-cancel').onclick = () => closeModal();
    document.getElementById('pl-save').onclick = async () => {
      try {
        const body = { supplier_id: Number(val('pl-supplier')), project_id: val('pl-project') || null, delivery_date: val('pl-delivery') || null, tax_included: document.getElementById('pl-inclusive').checked ? 1 : 0, items: editor.collect() };
        if (!body.supplier_id) { alert('请选择供应商'); return; }
        await put(`/api/purchase/orders/${o.id}`, body);
        closeModal(); toast('已保存'); renderPurchaseOrders(el);
      } catch (e) { alert(e.message); }
    };
  });
}

// ============ 采购收货 ============
export async function renderPurchaseReceipts(el) {
  const [d, aux, whs] = await Promise.all([get('/api/purchase/receipts'), loadAux(), loadWarehouses()]);
  el.innerHTML = `
    <div class="card"><h2>采购收货与验收</h2>
      <div class="toolbar"><button class="btn primary" id="pr-add">登记收货</button><button class="btn" id="pr-export">导出</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>收货单号</th><th>供应商</th><th>收货日期</th><th>数量</th><th>验收</th><th>操作</th></tr>
        ${d.receipts.map((r) => `<tr><td>${esc(r.receipt_no)}</td><td>${esc(r.supplier_name || '')}</td><td>${esc(r.receive_date)}</td><td>${r.quantity}</td><td>${r.accepted ? '<span class="green">已验收</span>' : ''}</td><td>${!r.accepted && hasCap('purchase_receive') ? `<button class="btn small primary" data-accept="${r.id}">验收</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无收货单</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('pr-export').onclick = () => openExportDialog('purchase_receipts', {});
  document.getElementById('pr-add').onclick = async () => {
    const orders = (await get('/api/purchase/orders')).orders.filter((o) => ['confirmed', 'partial_received'].includes(o.status));
    const items = await loadPurchaseItems();
    openModal('登记收货', `<div class="form-grid">
      <label>供应商 *</label><select id="pl-supplier">${supplierOptions(aux)}</select>
      <label>关联订单</label><select id="pl-order"><option value="">（无）</option>${orders.map((o) => `<option value="${o.id}">${esc(o.order_no)}</option>`).join('')}</select>
      <label>入库仓库</label><select id="pl-warehouse">${warehouseOptions(whs)}</select>
      <label>收货日期</label><input type="date" id="pl-date" value="${todayStr()}">
      <label>数量</label><input id="pl-qty" inputmode="decimal">
      <label>物料</label><select id="pl-item">${items.filter((i) => i.status === 'active').map((i) => `<option value="${i.id}">${esc(i.code)} ${esc(i.name)}</option>`).join('')}</select>
      <label>单价(成本)</label><input id="pl-cost" inputmode="decimal">
    </div><div class="toolbar mt"><button class="btn primary" id="pl-ok">保存</button></div>`);
    document.getElementById('pl-ok').onclick = async () => {
      try { const body = { supplier_id: Number(val('pl-supplier')), order_id: val('pl-order') || null, warehouse_id: val('pl-warehouse') || null, receive_date: val('pl-date'), quantity: Number(val('pl-qty')) || 0, items: [{ item_id: Number(val('pl-item')), quantity: Number(val('pl-qty')) || 0, unit_cost: Number(val('pl-cost')) || 0 }] }; if (!body.supplier_id) { alert('请选择供应商'); return; } await post('/api/purchase/receipts', body); closeModal(); toast('已登记'); renderPurchaseReceipts(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-accept]').forEach((b) => b.onclick = async () => { if (!confirm('确认验收并入库？')) return; try { await post(`/api/purchase/receipts/${b.dataset.accept}/accept`); toast('已验收入库'); renderPurchaseReceipts(el); } catch (e) { alert(e.message); } });
}

// ============ 采购结算单 ============
export async function renderPurchaseInvoices(el) {
  const [d, aux] = await Promise.all([get('/api/purchase/invoices'), loadAux()]);
  const finOf = (i) => {
    if (i.fin_status) return `<span class="status-${i.fin_status === 'posted' ? 'posted' : 'submitted'}">${FIN_STATUS[i.fin_status] || i.fin_status}</span>`;
    if (i.voucher_status) return `<span class="status-${i.voucher_status === 'posted' ? 'posted' : 'submitted'}">${V_STATUS[i.voucher_status]}</span>`;
    return '<span class="muted">未推送</span>';
  };
  el.innerHTML = `
    <div class="card"><h2>采购结算单</h2>
      <div class="toolbar"><button class="btn primary" id="pi-add">新增结算单</button><button class="btn" id="pi-export">导出</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>结算单号</th><th>供应商</th><th>业务日期</th><th>价税合计</th><th>状态</th><th>财务状态</th><th>操作</th></tr>
        ${d.invoices.map((i) => `<tr><td>${esc(i.invoice_no)}</td><td>${esc(i.supplier_name || '')}</td><td>${esc(i.invoice_date)}</td><td class="num">${fmt(i.total)}</td><td>${pStatus(i.status)}</td><td>${finOf(i)}</td><td>
          <button class="btn small" data-view="${i.id}">查看</button>
          ${i.status === 'draft' && hasCap('purchase_invoice') ? `<button class="btn small primary" data-submit="${i.id}">提交</button>` : ''}
          ${i.status === 'submitted' && hasCap('purchase_approve') ? `<button class="btn small primary" data-approve="${i.id}">审批</button>` : ''}
          ${['approved', 'pushed'].includes(i.status) ? `<button class="btn small approved" disabled>已审核</button>` : ''}
          ${i.status === 'approved' && hasCap('purchase_invoice') ? `<button class="btn small primary" data-push="${i.id}">推财务</button>` : ''}
          ${i.voucher_id ? `<a class="btn small" href="#/voucher/${i.voucher_id}">凭证</a>` : ''}
        </td></tr>`).join('') || '<tr><td colspan="7" class="muted">暂无结算单</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('pi-export').onclick = () => openExportDialog('purchase_invoices', {});
  document.getElementById('pi-add').onclick = async () => {
    const [aux2, taxRates, items] = await Promise.all([loadAux(), loadTaxRates(), loadPurchaseItems()]);
    openModal('新增采购结算单', `
      <div class="form-row"><div><label class="muted">供应商 *</label><select id="pl-supplier">${supplierOptions(aux2)}</select></div><div><label class="muted">项目</label><select id="pl-project">${projectOptions(aux2)}</select></div><div><label class="muted">价格口径</label><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="pl-inclusive"> 含税价</label></div></div>
      <div class="form-row"><div><label class="muted">业务日期</label><input type="date" id="pl-date" value="${todayStr()}"></div><div><label class="muted">会计日期</label><input type="date" id="pl-vdate" value="${todayStr()}"></div><div><label class="muted">到期日</label><input type="date" id="pl-due"></div></div>
      ${lineEditorHtml()}
      <div class="toolbar mt"><button class="btn" id="pl-cancel">取消</button><span class="spacer"></span><button class="btn primary" id="pl-save">保存草稿</button></div>`, { wide: true });
    const editor = setupPurchaseLineEditor(taxRates, items, null);
    document.getElementById('pl-cancel').onclick = () => closeModal();
    document.getElementById('pl-save').onclick = async () => {
      try { const body = { supplier_id: Number(val('pl-supplier')), project_id: val('pl-project') || null, invoice_date: val('pl-date'), voucher_date: val('pl-vdate'), due_date: val('pl-due') || null, tax_included: document.getElementById('pl-inclusive').checked ? 1 : 0, items: editor.collect() }; if (!body.supplier_id) { alert('请选择供应商'); return; } await post('/api/purchase/invoices', body); closeModal(); toast('已保存'); renderPurchaseInvoices(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const i = (await get(`/api/purchase/invoices/${b.dataset.view}`)).invoice;
    openModal('结算单 ' + i.invoice_no, `<div class="tbl-wrap"><table><tr><th>物料</th><th>数量</th><th>单价</th><th>税率</th><th class="num">未税</th><th class="num">税额</th><th class="num">价税合计</th></tr>${i.items.map((l) => `<tr><td>${esc(l.item_code || '')} ${esc(l.item_name || '')}</td><td>${l.quantity}</td><td class="num">${fmt(l.unit_price)}</td><td>${esc(l.tax_rate_name || '')}</td><td class="num">${fmt(l.untaxed_amount)}</td><td class="num">${fmt(l.tax_amount)}</td><td class="num">${fmt(l.total_amount)}</td></tr>`).join('')}</table></div><div class="v-totals bal-ok">未税 ${fmt(i.untaxed)} · 税额 ${fmt(i.tax)} · 价税合计 ${fmt(i.total)}</div>`);
  });
  el.querySelectorAll('[data-submit]').forEach((b) => b.onclick = async () => { if (!confirm('确认提交审批？')) return; try { await post(`/api/purchase/invoices/${b.dataset.submit}/submit`); toast('已提交'); renderPurchaseInvoices(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => { if (!confirm('确认审批通过？')) return; try { await post(`/api/purchase/invoices/${b.dataset.approve}/approve`); toast('已审批'); renderPurchaseInvoices(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => { if (!confirm('确认推送财务生成应付凭证？')) return; try { await post(`/api/purchase/invoices/${b.dataset.push}/push`); toast('已推送'); renderPurchaseInvoices(el); } catch (e) { alert(e.message); } });
}

// ============ 采购退货/折让 ============
export async function renderPurchaseCreditNotes(el) {
  const [d, aux, whs] = await Promise.all([get('/api/purchase/credit-notes'), loadAux(), loadWarehouses()]);
  el.innerHTML = `
    <div class="card"><h2>采购退货 / 折让</h2>
      <div class="toolbar"><button class="btn primary" id="pc-add">新增退货单</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>退货单号</th><th>原结算单</th><th>供应商</th><th>价税合计</th><th>状态</th><th>操作</th></tr>
        ${d.credit_notes.map((c) => `<tr><td>${esc(c.credit_no)}</td><td>${esc(c.orig_invoice_no || '')}</td><td>${esc(c.supplier_name || '')}</td><td class="num">${fmt(c.total)}</td><td>${pStatus(c.status)}</td><td>
          ${c.status === 'draft' && hasCap('purchase_approve') ? `<button class="btn small primary" data-approve="${c.id}">审批</button>` : ''}
          ${['approved', 'pushed'].includes(c.status) ? `<button class="btn small approved" disabled>已审核</button>` : ''}
          ${c.status === 'approved' && hasCap('purchase_credit') ? `<button class="btn small primary" data-push="${c.id}">推红字</button>` : ''}
          ${c.voucher_id ? `<a class="btn small" href="#/voucher/${c.voucher_id}">凭证</a>` : ''}
        </td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无退货单</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('pc-add').onclick = async () => {
    const [aux2, taxRates, items, invoices] = await Promise.all([loadAux(), loadTaxRates(), loadPurchaseItems(), get('/api/purchase/invoices')]);
    const posted = invoices.invoices.filter((i) => i.voucher_status === 'posted');
    openModal('新增采购退货/折让', `
      <div class="form-row"><div><label class="muted">原结算单 *</label><select id="pl-orig">${posted.map((i) => `<option value="${i.id}">${esc(i.invoice_no)}（${fmt(i.total)}）</option>`).join('') || '<option value="">（无已记账结算单）</option>'}</select></div><div><label class="muted">是否退库</label><select id="pl-return"><option value="1">实物退库</option><option value="0">仅折让</option></select></div><div><label class="muted">退货仓库</label><select id="pl-warehouse">${warehouseOptions(whs)}</select></div></div>
      <div class="form-row"><div><label class="muted">业务日期</label><input type="date" id="pl-date" value="${todayStr()}"></div><div><label class="muted">会计日期</label><input type="date" id="pl-vdate" value="${todayStr()}"></div></div>
      ${lineEditorHtml()}
      <div class="form-row"><div><label class="muted">原因</label><input id="pl-reason"></div></div>
      <div class="toolbar mt"><button class="btn primary" id="pl-ok">保存</button></div>`, { wide: true });
    const editor = setupPurchaseLineEditor(taxRates, items, null);
    document.getElementById('pl-ok').onclick = async () => {
      try { const body = { invoice_id: Number(val('pl-orig')), supplier_id: posted.find((i) => i.id === Number(val('pl-orig')))?.supplier_id, credit_date: val('pl-date'), voucher_date: val('pl-vdate'), return_stock: val('pl-return') === '1', warehouse_id: val('pl-warehouse') || null, items: editor.collect(), reason: val('pl-reason') }; if (!body.invoice_id) { alert('请选择已记账的原结算单'); return; } await post('/api/purchase/credit-notes', body); closeModal(); toast('已保存'); renderPurchaseCreditNotes(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => { if (!confirm('确认审批（实物退货将退库）？')) return; try { await post(`/api/purchase/credit-notes/${b.dataset.approve}/approve`); toast('已审批'); renderPurchaseCreditNotes(el); } catch (e) { alert(e.message); } });
  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => { if (!confirm('确认推送红字凭证？')) return; try { await post(`/api/purchase/credit-notes/${b.dataset.push}/push`); toast('已推送红字'); renderPurchaseCreditNotes(el); } catch (e) { alert(e.message); } });
}

// ============ 采购付款 ============
export async function renderPurchasePayments(el) {
  const [d, aux, banks] = await Promise.all([get('/api/purchase/payments'), loadAux(), loadBankAccounts()]);
  const TYPE = { payment: '付款', advance: '预付', refund: '退款' };
  el.innerHTML = `
    <div class="card"><h2>采购付款 / 预付 / 退款</h2>
      <div class="toolbar"><button class="btn primary" id="pp-add">登记付款</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>单号</th><th>日期</th><th>供应商</th><th>类型</th><th>金额</th><th>银行</th><th>状态</th><th>操作</th></tr>
        ${d.payments.map((p) => `<tr><td>${esc(p.payment_no)}</td><td>${esc(p.payment_date)}</td><td>${esc(p.supplier_name || '')}</td><td>${TYPE[p.receipt_type] || p.receipt_type}</td><td class="num">${fmt(p.amount)}</td><td>${esc(p.bank_name || '')}</td><td>${pStatus(p.status)}</td><td>${!p.voucher_id && hasCap('purchase_payment') ? `<button class="btn small primary" data-push="${p.id}">推财务</button>` : ''}${p.voucher_id ? `<a class="btn small" href="#/voucher/${p.voucher_id}">凭证</a>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">暂无付款单</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('pp-add').onclick = () => {
    openModal('登记付款 / 预付 / 退款', `<div class="form-grid">
      <label>类型 *</label><select id="pl-type"><option value="payment">付款（结清应付）</option><option value="advance">预付款</option><option value="refund">退款</option></select>
      <label>供应商 *</label><select id="pl-supplier">${supplierOptions(aux)}</select>
      <label>银行账户 *</label><select id="pl-bank">${banks.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}</select>
      <label>付款日期</label><input type="date" id="pl-date" value="${todayStr()}">
      <label>会计日期</label><input type="date" id="pl-vdate" value="${todayStr()}">
      <label>金额 *</label><input id="pl-amount" inputmode="decimal">
    </div><div class="toolbar mt"><button class="btn primary" id="pl-ok">保存</button></div>`);
    document.getElementById('pl-ok').onclick = async () => {
      try { const body = { supplier_id: Number(val('pl-supplier')), bank_account_id: Number(val('pl-bank')), receipt_type: val('pl-type'), payment_date: val('pl-date'), voucher_date: val('pl-vdate'), amount: Number(val('pl-amount')) || 0, allocations: [] }; if (!body.supplier_id || !body.bank_account_id) { alert('请选择供应商和银行账户'); return; } await post('/api/purchase/payments', body); closeModal(); toast('已登记'); renderPurchasePayments(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-push]').forEach((b) => b.onclick = async () => { if (!confirm('确认推送财务生成付款凭证？')) return; try { await post(`/api/purchase/payments/${b.dataset.push}/push`); toast('已推送'); renderPurchasePayments(el); } catch (e) { alert(e.message); } });
}

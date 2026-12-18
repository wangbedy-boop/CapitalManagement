// js/warehouse-views.js — 仓库模块页面（仓库档案、库存单据、库存结存/流水/业财对账）
import { get, post, put, toast, fmt, esc } from './api.js';
import { hasCap, openModal, closeModal } from './app.js';
import { openExportDialog } from './views.js';

const todayStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
function val(id) { return document.getElementById(id).value; }
async function loadItems() { return ((await get('/api/purchase/items')).items || []).filter((i) => i.status === 'active'); }
const PURPOSE = { material_in: '入库', material_out: '出库', transfer: '调拨', stocktake: '盘点' };

function itemOpts(items, sel) { return '<option value="">（选物料）</option>' + items.map((i) => `<option value="${i.id}" ${Number(i.id) === Number(sel) ? 'selected' : ''}>${esc(i.code)} ${esc(i.name)}</option>`).join(''); }

// ============ 仓库档案 ============
export async function renderWarehouses(el) {
  const d = await get('/api/warehouse');
  el.innerHTML = `
    <div class="card"><h2>仓库档案</h2>
      <div class="toolbar"><button class="btn primary" id="wh-add">新增仓库</button></div>
      <div class="tbl-wrap"><table>
        <tr><th>编码</th><th>名称</th><th>地址</th><th>状态</th><th>操作</th></tr>
        ${d.warehouses.map((w) => `<tr><td>${esc(w.code)}</td><td>${esc(w.name)}</td><td>${esc(w.address || '')}</td><td>${w.status === 'active' ? '' : '<span class="red">停用</span>'}</td><td><button class="btn small" data-edit="${w.id}">编辑</button> <button class="btn small ${w.status === 'active' ? 'danger' : 'primary'}" data-toggle="${w.id}" data-status="${w.status}">${w.status === 'active' ? '停用' : '启用'}</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">暂无仓库</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('wh-add').onclick = () => {
    openModal('新增仓库', `<div class="form-grid"><label>编码 *</label><input id="w-code"><label>名称 *</label><input id="w-name"><label>地址</label><input id="w-addr"></div><div class="toolbar mt"><button class="btn primary" id="w-ok">保存</button></div>`);
    document.getElementById('w-ok').onclick = async () => { try { await post('/api/warehouse', { code: val('w-code'), name: val('w-name'), address: val('w-addr') }); closeModal(); toast('已新增'); renderWarehouses(el); } catch (e) { alert(e.message); } };
  };
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => {
    const w = d.warehouses.find((x) => x.id === Number(b.dataset.edit));
    openModal('编辑仓库', `<div class="form-grid"><label>名称</label><input id="w-name" value="${esc(w.name)}"><label>地址</label><input id="w-addr" value="${esc(w.address || '')}"></div><div class="toolbar mt"><button class="btn primary" id="w-ok">保存</button></div>`);
    document.getElementById('w-ok').onclick = async () => { try { await put(`/api/warehouse/${w.id}`, { name: val('w-name'), address: val('w-addr') }); closeModal(); toast('已保存'); renderWarehouses(el); } catch (e) { alert(e.message); } };
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    const next = b.dataset.status === 'active' ? 'disabled' : 'active';
    try { await put(`/api/warehouse/${b.dataset.toggle}`, { status: next }); toast(next === 'active' ? '已启用' : '已停用'); renderWarehouses(el); } catch (e) { alert(e.message); }
  });
}

// ============ 库存单据 ============
function stockLineEditor(items, initialLines) {
  const tbody = document.getElementById('se-tbody');
  const itemById = new Map(items.map((i) => [i.id, i]));
  function cells(l = {}) {
    return `<td><select class="se-item">${itemOpts(items)}</select></td>
      <td><input class="se-qty num" value="${l.quantity ?? ''}" inputmode="decimal"></td>
      <td><input class="se-cost num" value="${l.unit_cost ?? ''}" inputmode="decimal"></td>
      <td><button class="btn small danger se-del" type="button">删</button></td>`;
  }
  function bind(tr) {
    tr.querySelector('.se-item').addEventListener('change', () => { const it = itemById.get(Number(tr.querySelector('.se-item').value)); if (it) tr.querySelector('.se-cost').value = it.default_purchase_price ?? ''; });
    tr.querySelector('.se-del').addEventListener('click', () => tr.remove());
  }
  function add(l = {}) { const tr = document.createElement('tr'); tr.className = 'se-row'; tr.innerHTML = cells(l); if (l.item_id) tr.querySelector('.se-item').value = l.item_id; tbody.appendChild(tr); bind(tr); }
  (initialLines && initialLines.length ? initialLines : [{}]).forEach(add);
  document.getElementById('se-addline').onclick = () => add();
  return {
    collect() {
      return [...tbody.querySelectorAll('.se-row')].map((tr) => ({ item_id: Number(tr.querySelector('.se-item').value) || null, quantity: Number(tr.querySelector('.se-qty').value) || 0, unit_cost: Number(tr.querySelector('.se-cost').value) || 0 })).filter((l) => l.item_id && l.quantity);
    },
  };
}

export async function renderStockEntries(el) {
  const [d, whs, items] = await Promise.all([get('/api/warehouse/stock-entries'), get('/api/warehouse'), loadItems()]);
  el.innerHTML = `
    <div class="card"><h2>库存单据（入库 / 出库 / 调拨 / 盘点）</h2>
      <div class="toolbar"><button class="btn primary" id="se-add">新增单据</button><span class="muted">确认后先写流水再更新结存，出库不足将拦截。</span></div>
      <div class="tbl-wrap"><table>
        <tr><th>单号</th><th>类型</th><th>日期</th><th>状态</th><th>操作</th></tr>
        ${d.entries.map((e) => `<tr><td>${esc(e.entry_no)}</td><td>${PURPOSE[e.purpose] || e.purpose}</td><td>${esc(e.occur_date)}</td><td>${e.status === 'confirmed' ? '<span class="green">已确认</span>' : '草稿'}</td><td>${e.status === 'draft' ? `<button class="btn small primary" data-confirm="${e.id}">确认</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">暂无单据</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('se-add').onclick = () => {
    openModal('新增库存单据', `<div class="form-grid">
      <label>类型 *</label><select id="se-purpose"><option value="material_in">入库</option><option value="material_out">出库</option><option value="transfer">调拨</option><option value="stocktake">盘点</option></select>
      <label>发生日期 *</label><input type="date" id="se-date" value="${todayStr()}">
      <label id="se-s-label">仓库 *</label><select id="se-swh">${whs.warehouses.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select>
      <label id="se-t-label" hidden>调入仓库</label><select id="se-twh" hidden>${whs.warehouses.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select>
    </div>
    <div class="tbl-wrap"><table class="sl-lines-table">
      <thead><tr><th>物料</th><th>数量</th><th>单价</th><th></th></tr></thead>
      <tbody id="se-tbody"></tbody></table></div>
    <div class="toolbar"><button class="btn" id="se-addline">+ 加一行</button></div>
    <div class="toolbar mt"><button class="btn primary" id="se-ok">保存</button></div>`, { wide: true });
    const editor = stockLineEditor(items, null);
    const syncPurpose = () => {
      const p = val('se-purpose');
      document.getElementById('se-t-label').hidden = p !== 'transfer';
      document.getElementById('se-twh').hidden = p !== 'transfer';
    };
    document.getElementById('se-purpose').onchange = syncPurpose;
    document.getElementById('se-ok').onclick = async () => {
      try {
        const body = { purpose: val('se-purpose'), occur_date: val('se-date'), s_warehouse_id: Number(val('se-swh')) || null, t_warehouse_id: val('se-purpose') === 'transfer' ? (Number(val('se-twh')) || null) : null, items: editor.collect() };
        if (!body.s_warehouse_id) { alert('请选择仓库'); return; }
        await post('/api/warehouse/stock-entries', body); closeModal(); toast('已保存'); renderStockEntries(el);
      } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-confirm]').forEach((b) => b.onclick = async () => { if (!confirm('确认入账（写流水并更新结存）？')) return; try { await post(`/api/warehouse/stock-entries/${b.dataset.confirm}/confirm`); toast('已确认'); renderStockEntries(el); } catch (e) { alert(e.message); } });
}

// ============ 库存结存 / 流水 / 业财对账 ============
export async function renderStock(el) {
  const [stock, moves, recon] = await Promise.all([get('/api/warehouse/stock'), get('/api/warehouse/movements'), get('/api/warehouse/reconcile')]);
  el.innerHTML = `
    <div class="card"><h2>库存结存</h2>
      <div class="toolbar"><button class="btn" id="st-export">导出结存</button><button class="btn" id="mv-export">导出流水</button><span class="muted">管理口径库存金额（首版不自动结转成本）</span></div>
      <div class="tbl-wrap"><table>
        <tr><th>仓库</th><th>物料编码</th><th>物料</th><th>单位</th><th>结存数量</th><th>结存金额</th></tr>
        ${stock.stock.map((s) => `<tr><td>${esc(s.warehouse_name)}</td><td>${esc(s.item_code)}</td><td>${esc(s.item_name)}</td><td>${esc(s.unit)}</td><td class="num">${s.quantity}</td><td class="num">${fmt(s.total_cost)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无结存</td></tr>'}
      </table></div>
    </div>
    <div class="card"><h2>库存流水（最近 500 条）</h2>
      <div class="tbl-wrap"><table>
        <tr><th>日期</th><th>仓库</th><th>物料</th><th>方向</th><th>数量</th><th>单价</th><th>变动后结存</th><th>来源单号</th></tr>
        ${moves.movements.map((m) => `<tr><td>${esc(m.occur_date)}</td><td>${esc(m.warehouse_name)}</td><td>${esc(m.item_name)}</td><td>${m.movement_type === 'in' ? '<span class="green">入库</span>' : '<span class="red">出库</span>'}</td><td class="num">${m.quantity}</td><td class="num">${fmt(m.unit_cost)}</td><td class="num">${m.qty_after}</td><td>${esc(m.ref_no || '')}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">暂无流水</td></tr>'}
      </table></div>
    </div>
    <div class="card"><h2>业财对账（库存 vs 财务存货科目）</h2>
      <div class="tbl-wrap"><table>
        <tr><th>仓库</th><th>库存金额</th></tr>
        ${recon.rows.map((r) => `<tr><td>${esc(r.warehouse_name)}</td><td class="num">${fmt(r.stock_value)}</td></tr>`).join('')}
      </table></div>
      <div class="v-totals">库存金额合计 <b>${fmt(recon.total_stock_value)}</b> · 财务存货余额（${esc(recon.account?.code || '未配置')}） <b>${recon.account_balance == null ? '—' : fmt(recon.account_balance)}</b> · 差额 <b class="${Math.abs(recon.diff || 0) < 0.005 ? 'green' : 'red'}">${recon.diff == null ? '—' : fmt(recon.diff)}</b></div>
      ${recon.hint ? `<p class="muted" style="font-size:12px;margin-top:6px">${esc(recon.hint)}</p>` : ''}
    </div>`;
  document.getElementById('st-export').onclick = () => openExportDialog('warehouse_stock', {});
  document.getElementById('mv-export').onclick = () => openExportDialog('warehouse_movements', {});
}

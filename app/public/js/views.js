// js/views.js — 各功能页面
import { api, get, post, put, del, toast, fmt, esc, statusLabel, getToken, getCompanyId } from './api.js';
import { getUser, hasCap, openModal, closeModal } from './app.js';

let _accountsCache = null;
let _auxCache = null;
let _voucherDirty = false;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', (e) => { if (_voucherDirty) { e.preventDefault(); e.returnValue = ''; } });
}

async function loadAccounts(force = false) {
  if (_accountsCache && !force) return _accountsCache;
  const d = await get('/api/account');
  _accountsCache = d.accounts;
  return _accountsCache;
}
async function loadAux(force = false) {
  if (_auxCache && !force) return _auxCache;
  const [p, dept, emp, proj] = await Promise.all([
    get('/api/aux/party'), get('/api/aux/department'), get('/api/aux/employee'), get('/api/aux/project'),
  ]);
  _auxCache = { party: p.items, department: dept.items, employee: emp.items, project: proj.items };
  return _auxCache;
}
function leafAccounts(list) { return list.filter((a) => a.is_leaf === 1 && a.is_active === 1); }

// ============ 首页 / 待办 ============
export async function renderDashboard(el) {
  const user = getUser();
  const todo = await get('/api/voucher/todo');
  const tb = await get('/api/ledger/trial-balance?period=' + currentPeriod());
  const kpis = `
    <div class="kpis">
      <div class="kpi"><div class="v">${todo.draft}</div><div class="k">草稿</div></div>
      <div class="kpi"><div class="v">${todo.submitted}</div><div class="k">待审核</div></div>
      <div class="kpi"><div class="v">${todo.approved}</div><div class="k">待记账</div></div>
      <div class="kpi"><div class="v">${todo.posted}</div><div class="k">已记账</div></div>
      <div class="kpi"><div class="v">${tb.summary.closing_debit ? fmt(tb.summary.closing_debit) : '—'}</div><div class="k">期末借方余额合计</div></div>
      <div class="kpi"><div class="v">${tb.summary.balanced ? '平衡 ✓' : '不平衡 ✗'}</div><div class="k">试算平衡</div></div>
    </div>`;
  el.innerHTML = `
    <div class="card"><h2>您好，${esc(user?.name || '')}</h2>
      <p class="muted">当前账套为下拉框所示。制单 → 提交审核 → 审核通过 → 记账，是日常凭证处理顺序。</p>
    </div>
    ${kpis}
    <div class="card"><h2>快速入口</h2>
      <div class="toolbar">
        <button class="btn primary" onclick="location.hash='#/voucher/new'">录入凭证</button>
        <button class="btn" onclick="location.hash='#/vouchers'">凭证管理</button>
        <button class="btn" onclick="location.hash='#/ledger'">账簿查询</button>
        <button class="btn" onclick="location.hash='#/reports'">财务报表</button>
      </div>
    </div>`;
}

function currentPeriod() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

// 当前自然季度区间（1-3月=YYYY-01~03，4-6月=04~06，7-9月=07~09，10-12月=10~12）
function currentQuarterRange() {
  const now = new Date();
  const y = now.getFullYear();
  const q = Math.floor(now.getMonth() / 3) + 1;
  const p = (n) => String(n).padStart(2, '0');
  return { from: `${y}-${p((q - 1) * 3 + 1)}`, to: `${y}-${p(q * 3)}` };
}

// ============ 账套与建账 ============
export async function renderCompany(el) {
  const d = await get(`/api/company/${companyId()}`);
  const c = d.company;
  const checks = await get(`/api/company/${companyId()}/check`);
  el.innerHTML = `
    <div class="card"><h2>从文件创建新账套</h2>
      <div class="toolbar">
        <button class="btn primary" id="c-import-setup">从文件创建新账套</button>
        <span class="muted">上传 JSON 文件（含公司、科目、辅助资料、期初余额），先预览校验+试算平衡，确认后创建；失败自动回滚。</span>
      </div>
    </div>
    <div class="card"><h2>账套资料</h2>
      <div class="form-grid">
        <label>公司全称</label><input id="c-name" value="${esc(c.name)}">
        <label>账套名称</label><input id="c-book" value="${esc(c.book_name)}">
        <label>主营业务</label><input id="c-biz" value="${esc(c.main_business || '')}">
        <label>执行制度</label><input id="c-std" value="${esc(c.standard || '企业会计准则')}">
        <label>增值税身份</label><input id="c-vat" value="${esc(c.vat_status || '')}">
        <label>凭证字方案</label><select id="c-scheme" ${c.status !== 'draft' ? 'disabled' : ''}>
          <option value="general" ${(c.voucher_scheme || 'general') === 'general' ? 'selected' : ''}>通用（记）</option>
          <option value="triple" ${c.voucher_scheme === 'triple' ? 'selected' : ''}>三分类（收/付/转）</option>
          <option value="five" ${c.voucher_scheme === 'five' ? 'selected' : ''}>五分类（现收/现付/银收/银付/转）</option>
        </select>
        <label>启用日期</label><input id="c-date" value="${esc(c.enabled_date || '')}" ${c.status !== 'draft' ? 'disabled' : ''}>
        <label>状态</label><span class="badge">${c.status === 'enabled' ? '已启用' : '建账中'}</span>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="c-save">保存资料</button><button class="btn" id="c-export-opening">导出期初余额</button></div>
    </div>
    <div class="card"><h2>建账检查</h2>
      <table><tr><th>检查项</th><th>结果</th><th>说明</th></tr>
      ${checks.checks.map((x) => `<tr><td>${esc(x.name)}</td><td class="${x.level === 'ok' ? 'green' : 'red'}">${x.level === 'ok' ? '通过' : '未通过'}</td><td>${esc(x.message)}</td></tr>`).join('')}
      </table>
      ${c.status !== 'enabled' ? `<div class="toolbar mt"><button class="btn primary" id="c-enable">确认启用账套</button></div>` : ''}
    </div>
    <div class="card"><h2>期初余额</h2>
      <div class="toolbar">
        <button class="btn" id="op-load">载入/刷新期初</button>
        <button class="btn primary" id="op-save">保存期初</button>
        <span class="muted">建账前可反复修改；启用后锁定。</span>
      </div>
      <div id="op-area"></div>
    </div>`;

  document.getElementById('c-save').onclick = async () => {
    await put(`/api/company/${companyId()}`, {
      name: val('c-name'), book_name: val('c-book'), main_business: val('c-biz'),
      standard: val('c-std'), vat_status: val('c-vat'), enabled_date: val('c-date'),
      voucher_scheme: val('c-scheme'),
    });
    toast('已保存'); renderCompany(el);
  };
  document.getElementById('c-export-opening').onclick = () => openExportDialog('opening_balance', {});
  // 从文件创建新账套
  document.getElementById('c-import-setup').onclick = () => {
    let payload = null;
    openModal('从文件创建新账套', `
      <p class="muted">选择 JSON 文件（结构：company / accounts / aux / opening）。</p>
      <input type="file" id="m-file" accept=".json,application/json">
      <div class="toolbar mt">
        <button class="btn" id="m-preview">预览校验</button>
        <button class="btn primary" id="m-import" disabled>确认创建账套</button>
      </div>
      <div id="m-result"></div>`);
    const readFile = () => new Promise((resolve, reject) => {
      const f = document.getElementById('m-file').files[0];
      if (!f) { reject(new Error('请先选择文件')); return; }
      const reader = new FileReader();
      reader.onload = () => { try { resolve(JSON.parse(reader.result)); } catch (e) { reject(new Error('JSON 解析失败')); } };
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsText(f);
    });
    const renderPreview = (r) => {
      const countOk = (arr) => arr.filter((x) => x.ok).length;
      const accOk = countOk(r.results.accounts), accFail = r.results.accounts.length - accOk;
      const auxOk = Object.values(r.results.aux).flat().filter((x) => x.ok).length;
      const auxFail = Object.values(r.results.aux).flat().length - auxOk;
      const opOk = countOk(r.results.opening), opFail = r.results.opening.length - opOk;
      const errors = [
        ...r.results.accounts.filter((x) => !x.ok).map((x) => `${x.code} ${x.error}`),
        ...Object.values(r.results.aux).flat().filter((x) => !x.ok).map((x) => `${x.code} ${x.error}`),
        ...r.results.opening.filter((x) => !x.ok).map((x) => `${x.code} ${x.error}`),
      ];
      document.getElementById('m-result').innerHTML = `
        <p>公司：${esc(r.company.name || '（未填）')} / 账套：${esc(r.company.book_name || '（未填）')}</p>
        <p>科目 ${accOk} 成功 / ${accFail} 失败；辅助资料 ${auxOk} 成功 / ${auxFail} 失败；期初 ${opOk} 成功 / ${opFail} 失败</p>
        ${r.checks.map((x) => `<div class="${x.level === 'ok' ? 'green' : 'red'}">${esc(x.name)}：${esc(x.message)}</div>`).join('')}
        ${errors.length ? `<div class="red">错误明细：<br>${errors.map((e) => esc(e)).join('<br>')}</div>` : ''}`;
      document.getElementById('m-import').disabled = r.hasError;
    };
    document.getElementById('m-preview').onclick = async () => {
      try { payload = await readFile(); const r = await post('/api/setup/import', { ...payload, preview: true }); renderPreview(r); toast('预览完成'); } catch (e) { alert(e.message); }
    };
    document.getElementById('m-import').onclick = async () => {
      if (!payload) { alert('请先预览'); return; }
      if (!confirm('确认创建新账套？')) return;
      try { const r = await post('/api/setup/import', { ...payload, preview: false }); closeModal(); toast('账套已创建：' + r.name); location.reload(); } catch (e) { alert(e.message); }
    };
  };
  const enableBtn = document.getElementById('c-enable');
  if (enableBtn) enableBtn.onclick = async () => {
    if (!confirm('确认启用账套？启用后期初资料将被锁定。')) return;
    try { await post(`/api/company/${companyId()}/enable`); toast('已启用'); } catch (e) { alert(e.message); }
    renderCompany(el);
  };
  document.getElementById('op-load').onclick = () => renderOpening();
  document.getElementById('op-save').onclick = async () => {
    const lines = [];
    document.querySelectorAll('#op-area .op-row').forEach((row) => {
      const d = Number(row.querySelector('.op-d').value) || 0;
      const c = Number(row.querySelector('.op-c').value) || 0;
      if (d || c) {
        lines.push({
          account_id: Number(row.dataset.accountId), kind: row.dataset.kind,
          debit: d, credit: c, item_no: row.querySelector('.op-item')?.value || null,
          aux_party_id: row.querySelector('.op-party')?.value || null,
          aux_employee_id: row.querySelector('.op-emp')?.value || null,
          occur_date: row.querySelector('.op-occ')?.value || null,
          due_date: row.querySelector('.op-due')?.value || null,
        });
      }
    });
    await post(`/api/company/${companyId()}/opening`, { lines });
    toast('期初已保存'); renderOpening();
  };
  renderOpening();

  async function renderOpening() {
    const [accounts, aux, opening] = await Promise.all([
      loadAccounts(), loadAux(), get(`/api/company/${companyId()}/opening`),
    ]);
    // 按科目分组：total 一行 + 多条 detail
    const byAccount = {};
    for (const r of opening.rows) {
      (byAccount[r.account_id] = byAccount[r.account_id] || []).push(r);
    }
    const partyOpts = `<option value="">—</option>` + aux.party.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    const empOpts = `<option value="">—</option>` + aux.employee.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    const rows = accounts.filter((a) => a.is_leaf === 1);
    let html = `<table class="vline-table"><tr><th>科目代码</th><th>科目名称</th><th>借方</th><th>贷方</th><th>事项</th><th>往来单位</th><th>员工</th><th>发生日</th><th>到期日</th></tr>`;
    for (const a of rows) {
      const list = byAccount[a.id] || [];
      const total = list.find((r) => r.kind === 'total');
      const details = list.filter((r) => r.kind === 'detail');
      const hasAux = (a.aux_config || '').includes('party') || (a.aux_config || '').includes('employee');
      html += `<tr class="op-row" data-account-id="${a.id}" data-kind="total">
        <td>${esc(a.code)}</td><td>${esc(a.name)}</td>
        <td><input class="op-d" value="${total?.debit_amount ?? ''}"></td>
        <td><input class="op-c" value="${total?.credit_amount ?? ''}"></td>
        <td></td><td></td><td></td><td></td><td></td></tr>`;
      for (const d of details) {
        html += `<tr class="op-row" data-account-id="${a.id}" data-kind="detail">
          <td></td><td class="muted">└ ${esc(d.item_no || '往来明细')}</td>
          <td><input class="op-d" value="${d.debit_amount ?? ''}"></td>
          <td><input class="op-c" value="${d.credit_amount ?? ''}"></td>
          <td><input class="op-item" value="${esc(d.item_no || '')}"></td>
          <td><select class="op-party"><option value="">—</option>${aux.party.map((p) => `<option value="${p.id}" ${p.id === d.aux_party_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
          <td><select class="op-emp"><option value="">—</option>${aux.employee.map((p) => `<option value="${p.id}" ${p.id === d.aux_employee_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
          <td><input class="op-occ" value="${esc(d.occur_date || '')}"></td>
          <td><input class="op-due" value="${esc(d.due_date || '')}"></td></tr>`;
      }
      // 往来科目允许追加一条空明细（建账前）
      if (hasAux) {
        html += `<tr class="op-row" data-account-id="${a.id}" data-kind="detail">
          <td></td><td class="muted">└ 新增明细</td>
          <td><input class="op-d"></td><td><input class="op-c"></td>
          <td><input class="op-item"></td>
          <td><select class="op-party">${partyOpts}</select></td>
          <td><select class="op-emp">${empOpts}</select></td>
          <td><input class="op-occ"></td><td><input class="op-due"></td></tr>`;
      }
    }
    html += '</table>';
    document.getElementById('op-area').innerHTML = html;
  }
}

// ============ 科目 ============
export async function renderAccounts(el) {
  const accounts = await loadAccounts(true);
  el.innerHTML = `
    <div class="card"><h2>会计科目</h2>
      <div class="toolbar">
        <button class="btn primary" id="acc-add">新增科目</button>
        <button class="btn" id="acc-import">CSV 导入</button>
        <button class="btn" id="acc-batch-disable">批量停用所选</button>
        <button class="btn" id="acc-batch-enable">批量启用所选</button>
        <span class="muted">凭证只能记到末级科目；已使用科目不能删除，可停用。</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th><input type="checkbox" id="acc-check-all"></th><th>代码</th><th>名称</th><th>类别</th><th>方向</th><th>级次</th><th>状态</th><th>辅助核算</th><th>操作</th></tr>
        ${accounts.map((a) => `<tr>
          <td><input type="checkbox" class="acc-check" value="${a.id}"></td>
          <td>${esc(a.code)}</td><td style="padding-left:${(a.level - 1) * 16}px">${esc(a.name)}</td>
          <td>${esc(a.category)}</td><td>${a.direction === 'debit' ? '借' : '贷'}</td>
          <td>${a.level}</td><td>${a.is_active ? '' : '<span class="red">停用</span>'}</td>
          <td>${esc(auxConfigLabel(a.aux_config))}</td>
          <td><button class="btn small ${a.is_active ? '' : 'primary'}" data-id="${a.id}" data-active="${a.is_active}">${a.is_active ? '停用' : '启用'}</button> <button class="btn small" data-aux="${a.id}" data-code="${esc(a.code)}" data-name="${esc(a.name)}" data-auxcfg="${esc(a.aux_config || '[]')}">辅助核算</button></td>
        </tr>`).join('')}
      </table></div>
    </div>`;
  document.getElementById('acc-add').onclick = () => {
    openModal('新增科目', `
      <div class="form-grid">
        <label>科目代码</label><input id="m-code">
        <label>科目名称</label><input id="m-name">
        <label>类别</label><select id="m-cat">${['资产', '负债', '所有者权益', '成本', '损益'].map((x) => `<option>${x}</option>`).join('')}</select>
        <label>余额方向</label><select id="m-dir"><option value="debit">借方</option><option value="credit">贷方</option></select>
        <label>上级科目</label><select id="m-parent"><option value="">（一级）</option>${accounts.filter((a) => a.level < 2).map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('')}</select>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      await post('/api/account', { code: val('m-code'), name: val('m-name'), category: val('m-cat'), direction: val('m-dir'), parent_id: val('m-parent') || null });
      closeModal(); toast('已新增'); renderAccounts(el);
    };
  };
  el.querySelectorAll('[data-id]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.id;
    const nextActive = b.dataset.active === '1' ? false : true;
    await put(`/api/account/${id}`, { is_active: nextActive });
    toast('已' + (nextActive ? '启用' : '停用')); renderAccounts(el);
  });
  // 编辑辅助核算
  el.querySelectorAll('[data-aux]').forEach((b) => b.onclick = () => {
    const id = Number(b.dataset.aux);
    let cfg = [];
    try { cfg = JSON.parse(b.dataset.auxcfg || '[]'); } catch { cfg = []; }
    const has = (type) => cfg.find((x) => x.type === type);
    const cur = { party: has('party'), employee: has('employee'), department: has('department'), project: has('project') };
    openModal('编辑辅助核算 - ' + b.dataset.code + ' ' + b.dataset.name, `
      <p class="muted">勾选后该科目凭证需填写对应辅助项；「必填」表示漏填时提交被拦截。</p>
      <div class="form-grid">
        <label>往来单位</label><div><input type="checkbox" id="m-p-party" ${cur.party ? 'checked' : ''}> 启用
          <select id="m-p-role"><option value="" ${cur.party && !cur.party.role ? 'selected' : ''}>任意</option><option value="customer" ${cur.party?.role === 'customer' ? 'selected' : ''}>客户</option><option value="supplier" ${cur.party?.role === 'supplier' ? 'selected' : ''}>供应商</option></select>
          <label><input type="checkbox" id="m-p-req" ${cur.party?.required ? 'checked' : ''}> 必填</label></div>
        <label>员工</label><div><input type="checkbox" id="m-e-party" ${cur.employee ? 'checked' : ''}> 启用 <label><input type="checkbox" id="m-e-req" ${cur.employee?.required ? 'checked' : ''}> 必填</label></div>
        <label>部门</label><div><input type="checkbox" id="m-d-party" ${cur.department ? 'checked' : ''}> 启用 <label><input type="checkbox" id="m-d-req" ${cur.department?.required ? 'checked' : ''}> 必填</label></div>
        <label>项目</label><div><input type="checkbox" id="m-pr-party" ${cur.project ? 'checked' : ''}> 启用 <label><input type="checkbox" id="m-pr-req" ${cur.project?.required ? 'checked' : ''}> 必填</label></div>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      const build = [];
      if (document.getElementById('m-p-party').checked) build.push({ type: 'party', role: document.getElementById('m-p-role').value || undefined, required: document.getElementById('m-p-req').checked });
      if (document.getElementById('m-e-party').checked) build.push({ type: 'employee', required: document.getElementById('m-e-req').checked });
      if (document.getElementById('m-d-party').checked) build.push({ type: 'department', required: document.getElementById('m-d-req').checked });
      if (document.getElementById('m-pr-party').checked) build.push({ type: 'project', required: document.getElementById('m-pr-req').checked });
      try { await put(`/api/account/${id}`, { aux_config: build }); closeModal(); toast('辅助核算已更新'); renderAccounts(el); } catch (e) { alert(e.message); }
    };
  });
  // 批量启停 + CSV 导入
  const collectChecked = () => [...el.querySelectorAll('.acc-check:checked')].map((x) => Number(x.value));
  document.getElementById('acc-check-all').onchange = (e) => {
    el.querySelectorAll('.acc-check').forEach((x) => { x.checked = e.target.checked; });
  };
  document.getElementById('acc-batch-disable').onclick = async () => {
    const ids = collectChecked();
    if (!ids.length) { alert('请先勾选科目'); return; }
    try { await post('/api/account/batch-status', { ids, is_active: false }); toast('已批量停用 ' + ids.length + ' 个科目'); renderAccounts(el); } catch (e) { alert(e.message); }
  };
  document.getElementById('acc-batch-enable').onclick = async () => {
    const ids = collectChecked();
    if (!ids.length) { alert('请先勾选科目'); return; }
    try { await post('/api/account/batch-status', { ids, is_active: true }); toast('已批量启用 ' + ids.length + ' 个科目'); renderAccounts(el); } catch (e) { alert(e.message); }
  };
  document.getElementById('acc-import').onclick = () => {
    openModal('CSV 导入科目', `
      <p class="muted">每行：代码,名称,类别,方向。类别：资产/负债/所有者权益/成本/损益；方向：借/贷。</p>
      <textarea id="m-csv" rows="10" style="width:100%;font-family:monospace" placeholder="100301,银行存款-定期户,资产,借"></textarea>
      <div id="m-result"></div>
      <div class="toolbar mt"><button class="btn" id="m-preview">预览</button><button class="btn primary" id="m-import">导入</button></div>`);
    const parseRows = () => val('m-csv').split('\n').map((s) => s.trim()).filter(Boolean).map((s) => {
      const [code, name, category, direction] = s.split(/[,，\t]/);
      return { code: (code || '').trim(), name: (name || '').trim(), category: (category || '').trim(), direction: (direction || '').trim() === '贷' ? 'credit' : 'debit' };
    });
    document.getElementById('m-preview').onclick = async () => {
      const r = await post('/api/import/accounts', { rows: parseRows(), preview: true });
      document.getElementById('m-result').innerHTML = r.results.map((x) => `<div class="${x.ok ? 'green' : 'red'}">${esc(x.code)} ${esc(x.name)} ${x.ok ? '✓' : '✗ ' + esc(x.error)}</div>`).join('');
    };
    document.getElementById('m-import').onclick = async () => {
      const r = await post('/api/import/accounts', { rows: parseRows(), preview: false });
      document.getElementById('m-result').innerHTML = `<p>成功 ${r.ok} 行，失败 ${r.failed} 行。</p>` + r.results.filter((x) => !x.ok).map((x) => `<div class="red">${esc(x.code)} ${esc(x.error)}</div>`).join('');
      closeModal(); toast('导入完成'); renderAccounts(el);
    };
  };
}

// ============ 辅助资料 ============
export async function renderAux(el) {
  const aux = await loadAux(true);
  const types = [
    ['department', '部门', aux.department, ['code', 'name']],
    ['employee', '员工', aux.employee, ['code', 'name']],
    ['project', '项目', aux.project, ['code', 'name']],
  ];
  el.innerHTML = types.map(([type, title, items]) => `
    <div class="card"><h2>${title}</h2>
      <div class="toolbar"><button class="btn primary" data-add="${type}">新增</button></div>
      <div class="tbl-wrap"><table><tr><th>编码</th><th>名称</th></tr>
        ${items.map((i) => `<tr><td>${esc(i.code)}</td><td>${esc(i.name)}</td></tr>`).join('')}
      </table></div>
    </div>`).join('');
  el.querySelectorAll('[data-add]').forEach((b) => b.onclick = () => {
    const type = b.dataset.add;
    openModal('新增' + { department: '部门', employee: '员工', project: '项目' }[type], `
      <div class="form-grid">
        <label>编码</label><input id="m-code">
        <label>名称</label><input id="m-name">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      await post(`/api/aux/${type}`, { code: val('m-code'), name: val('m-name') });
      closeModal(); toast('已新增'); renderAux(el);
    };
  });
}

// ============ 银行账户管理 ============
export async function renderBankAccounts(el) {
  const d = await get('/api/bank/accounts');
  const accounts = await loadAccounts();
  const bankSubjects = accounts.filter((a) => a.is_leaf === 1 && (a.code === '1001' || a.code.startsWith('1002')));
  const accLabel = (id) => { const a = accounts.find((x) => x.id === id); return a ? `${a.code} ${a.name}` : ''; };
  el.innerHTML = `
    <div class="card"><h2>银行账户</h2>
      <div class="toolbar"><button class="btn primary" id="ba-add">新增账户</button><span class="muted">账号列表中段脱敏；详情查看完整账号。</span></div>
      <div class="tbl-wrap"><table>
        <tr><th>简称</th><th>户名</th><th>开户行/支行</th><th>账号</th><th>币种</th><th>关联科目</th><th>状态</th><th>备注</th><th>操作</th></tr>
        ${d.accounts.map((a) => `<tr>
          <td>${esc(a.name)}</td><td>${esc(a.account_holder || '')}</td><td>${esc(a.bank_name || '')}${a.branch_name ? ' / ' + esc(a.branch_name) : ''}</td>
          <td>${esc(a.account_no_masked || '')}</td><td>${esc(a.currency || 'CNY')}</td><td>${esc(accLabel(a.account_id))}</td>
          <td>${a.status === 'active' ? '' : '<span class="red">停用</span>'}</td><td>${esc(a.remark || '')}</td>
          <td>
            <button class="btn small" data-view="${a.id}">详情</button>
            <button class="btn small" data-edit="${a.id}">修改</button>
            <button class="btn small ${a.status === 'active' ? 'danger' : 'primary'}" data-toggle="${a.id}" data-status="${a.status}">${a.status === 'active' ? '停用' : '启用'}</button>
            <button class="btn small danger" data-del="${a.id}">删除</button>
          </td>
        </tr>`).join('') || '<tr><td colspan="9" class="muted">暂无银行账户</td></tr>'}
      </table></div>
    </div>`;
  const subjectOptions = bankSubjects.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  const form = (a) => `
    <div class="form-grid">
      <label>账户简称 *</label><input id="m-name" value="${esc(a?.name || '')}">
      <label>户名</label><input id="m-holder" value="${esc(a?.account_holder || '')}">
      <label>开户银行</label><input id="m-bank" value="${esc(a?.bank_name || '')}">
      <label>支行</label><input id="m-branch" value="${esc(a?.branch_name || '')}">
      <label>银行账号</label><input id="m-no" value="${esc(a?.account_no || '')}" placeholder="文本保存，保留前导零">
      <label>币种</label><input id="m-cur" value="${esc(a?.currency || 'CNY')}">
      <label>关联银行存款科目 *</label><select id="m-acc">${subjectOptions}</select>
      <label>备注</label><input id="m-remark" value="${esc(a?.remark || '')}">
    </div>
    <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`;

  document.getElementById('ba-add').onclick = () => {
    openModal('新增银行账户', form(null));
    document.getElementById('m-ok').onclick = async () => {
      try {
        await post('/api/bank/accounts', { name: val('m-name'), account_holder: val('m-holder'), bank_name: val('m-bank'), branch_name: val('m-branch'), account_no: val('m-no'), currency: val('m-cur'), account_id: Number(val('m-acc')), remark: val('m-remark') });
        closeModal(); toast('已新增'); renderBankAccounts(el);
      } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = async () => {
    const a = (await get(`/api/bank/accounts/${b.dataset.view}`)).account;
    openModal('银行账户详情', `<table>
      <tr><th>简称</th><td>${esc(a.name)}</td></tr>
      <tr><th>户名</th><td>${esc(a.account_holder || '')}</td></tr>
      <tr><th>开户银行</th><td>${esc(a.bank_name || '')}</td></tr>
      <tr><th>支行</th><td>${esc(a.branch_name || '')}</td></tr>
      <tr><th>银行账号</th><td>${esc(a.account_no || '')}</td></tr>
      <tr><th>币种</th><td>${esc(a.currency || 'CNY')}</td></tr>
      <tr><th>关联科目</th><td>${esc(accLabel(a.account_id))}</td></tr>
      <tr><th>状态</th><td>${a.status === 'active' ? '启用' : '停用'}</td></tr>
      <tr><th>业务情况</th><td>${a.biz ? esc(a.biz) : '无业务（可删除）'}</td></tr>
      <tr><th>备注</th><td>${esc(a.remark || '')}</td></tr>
    </table>`);
  });
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = async () => {
    const a = (await get(`/api/bank/accounts/${b.dataset.edit}`)).account;
    openModal('修改银行账户', form(a));
    document.getElementById('m-acc').value = a.account_id;
    document.getElementById('m-ok').onclick = async () => {
      try {
        await put(`/api/bank/accounts/${a.id}`, { name: val('m-name'), account_holder: val('m-holder'), bank_name: val('m-bank'), branch_name: val('m-branch'), account_no: val('m-no'), currency: val('m-cur'), account_id: Number(val('m-acc')), remark: val('m-remark') });
        closeModal(); toast('已保存'); renderBankAccounts(el);
      } catch (e) { alert(e.message); }
    };
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    const next = b.dataset.status === 'active' ? 'inactive' : 'active';
    if (!confirm(next === 'inactive' ? '确认停用该账户？停用后新业务默认不显示，历史数据仍可查询。' : '确认重新启用该账户？')) return;
    try { await put(`/api/bank/accounts/${b.dataset.toggle}`, { status: next }); toast(next === 'active' ? '已启用' : '已停用'); renderBankAccounts(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认删除该账户？仅能删除从未被引用的误建账户。')) return;
    try { await del(`/api/bank/accounts/${b.dataset.del}`); toast('已删除'); renderBankAccounts(el); } catch (e) { alert(e.message); }
  });
}

// ============ 凭证列表 ============
export async function renderVoucherList(el) {
  let periodFrom = localStorage.getItem('voucher-period-from');
  let periodTo = localStorage.getItem('voucher-period-to');
  if (periodFrom === null && periodTo === null) {
    const q0 = currentQuarterRange();
    periodFrom = q0.from;
    periodTo = q0.to;
  } else {
    periodFrom = periodFrom || '';
    periodTo = periodTo || '';
  }
  const rangeQuery = () => {
    const p = new URLSearchParams();
    if (periodFrom) p.set('period_from', periodFrom);
    if (periodTo) p.set('period_to', periodTo);
    const s = p.toString();
    return s ? '?' + s : '';
  };
  const d = await get(`/api/voucher${rangeQuery()}`);
  const todos = await get(`/api/voucher/todo${rangeQuery()}`);
  el.innerHTML = `
    <div class="card"><h2>凭证管理</h2>
      <div class="toolbar">
        <label>期间</label><input type="month" id="v-period-from" value="${periodFrom}"><span class="muted">至</span><input type="month" id="v-period-to" value="${periodTo}">
        <button class="btn" id="v-filter">查询</button>
        <button class="btn" id="v-q">本季</button>
        <button class="btn" id="v-y">本年</button>
        <button class="btn" id="v-all">全部</button>
        <button class="btn primary" onclick="location.hash='#/voucher/new'">录入凭证</button>
        <button class="btn" id="v-print-sel">批量打印</button>
        <button class="btn" id="v-export-sel">批量导出</button>
        <span class="spacer"></span>
        <span class="muted">草稿 ${todos.draft} · 待审核 ${todos.submitted} · 待记账 ${todos.approved} · 已记账 ${todos.posted}</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th><input type="checkbox" id="v-check-all"></th><th>凭证号</th><th>期间</th><th>日期</th><th>摘要</th><th>状态</th><th>制单</th><th>审核</th><th>记账</th><th>操作</th></tr>
        ${d.vouchers.map((v) => `<tr>
          <td><input type="checkbox" class="v-check" value="${v.id}"></td>
          <td>${esc(v.display_no || '')}${v.link_display_no ? ` <span class="muted" title="关联原凭证">←${esc(v.link_display_no)}</span>` : ''}</td>
          <td>${esc(v.period || '')}</td>
          <td>${esc(v.voucher_date)}</td><td>${esc(v.summary || '')}${v.is_red ? ' <span class="red">[红字]</span>' : ''}</td>
          <td class="status-${v.status}">${statusLabel(v.status)}</td>
          <td>${esc(v.created_name || '')}</td>
          <td>${esc(v.approved_name || '')}</td>
          <td>${esc(v.posted_name || '')}</td>
          <td>
            <button class="btn small" data-view="${v.id}">查看</button>
            <button class="btn small" data-print="${v.id}">打印</button>
            ${v.status === 'submitted' && hasCap('voucher_review') ? `<button class="btn small" data-review="${v.id}">审核</button>` : ''}
            ${v.status === 'submitted' && hasCap('voucher_review') ? `<button class="btn small danger" data-reject="${v.id}">退回</button>` : ''}
            ${v.status === 'approved' && hasCap('voucher_post') ? `<button class="btn small primary" data-post="${v.id}">记账</button>` : ''}
            ${v.status === 'draft' ? `<button class="btn small" data-submit="${v.id}">提交</button>` : ''}
          </td>
        </tr>`).join('')}
      </table></div>
    </div>`;
  const applyRange = (from, to) => {
    localStorage.setItem('voucher-period-from', from);
    localStorage.setItem('voucher-period-to', to);
    renderVoucherList(el);
  };
  document.getElementById('v-filter').onclick = () => applyRange(val('v-period-from'), val('v-period-to'));
  document.getElementById('v-q').onclick = () => { const q0 = currentQuarterRange(); applyRange(q0.from, q0.to); };
  document.getElementById('v-y').onclick = () => { const y = new Date().getFullYear(); applyRange(`${y}-01`, `${y}-12`); };
  document.getElementById('v-all').onclick = () => applyRange('', '');
  const checkedIds = () => [...document.querySelectorAll('.v-check:checked')].map((c) => Number(c.value));
  document.getElementById('v-check-all').onchange = () => {
    document.querySelectorAll('.v-check').forEach((c) => { c.checked = document.getElementById('v-check-all').checked; });
  };
  document.getElementById('v-print-sel').onclick = () => printVouchers(checkedIds(), 'single');
  document.getElementById('v-export-sel').onclick = () => {
    const ids = checkedIds();
    const f = {};
    if (periodFrom) f.period_from = periodFrom;
    if (periodTo) f.period_to = periodTo;
    if (ids.length) f.voucher_ids = ids;
    openExportDialog('voucher', f);
  };
  el.querySelectorAll('[data-print]').forEach((b) => b.onclick = () => printVouchers([Number(b.dataset.print)], 'single'));
  el.querySelectorAll('[data-view]').forEach((b) => b.onclick = () => { location.hash = '#/voucher/' + b.dataset.view; });
  el.querySelectorAll('[data-review]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认审核通过该凭证？')) return;
    try { await post(`/api/voucher/${b.dataset.review}/review`); toast('已审核'); } catch (e) { alert(e.message); }
    renderVoucherList(el);
  });
  el.querySelectorAll('[data-reject]').forEach((b) => b.onclick = async () => {
    const reason = prompt('退回原因：');
    if (reason === null) return;
    if (!confirm('确认退回该凭证？')) return;
    await post(`/api/voucher/${b.dataset.reject}/reject`, { reason });
    toast('已退回'); renderVoucherList(el);
  });
  el.querySelectorAll('[data-post]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认记账？记账后不可直接修改，只能红字冲销更正。')) return;
    try { const r = await post(`/api/voucher/${b.dataset.post}/post`); toast('已记账 ' + (r.display || '')); } catch (e) { alert(e.message); }
    renderVoucherList(el);
  });
  el.querySelectorAll('[data-submit]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认提交审核？提交后将不能直接编辑，需审核人审核或退回。')) return;
    try { await post(`/api/voucher/${b.dataset.submit}/submit`); toast('已提交'); } catch (e) { alert(e.message); }
    renderVoucherList(el);
  });
}

// ============ 凭证录入/编辑 ============
export async function renderVoucherEdit(el) {
  const accounts = await loadAccounts();
  const aux = await loadAux();
  let voucherTypesList = ['记'];
  try {
    const comp = await get(`/api/company/${companyId()}`);
    voucherTypesList = comp.voucher_types || ['记'];
  } catch {}
  const id = location.hash.match(/\/voucher\/(\d+)/)?.[1];
  let v = null, lines = [];
  if (id && id !== 'new') {
    const d = await get(`/api/voucher/${id}`);
    v = d.voucher;
    lines = d.lines.map((l) => ({ direction: l.direction, account_id: l.account_id, amount: l.amount, summary: l.summary, aux_party_id: l.aux_party_id, aux_employee_id: l.aux_employee_id, aux_department_id: l.aux_department_id, aux_project_id: l.aux_project_id, item_no: l.item_no, occur_date: l.occur_date, due_date: l.due_date, bank_account_id: l.bank_account_id }));
  }
  // 该凭证是否有银行存款分录（决定是否显示"导入银行流水"按钮）
  const accById = new Map(accounts.map((a) => [a.id, a]));
  const hasBankLine = lines.some((l) => { const a = accById.get(l.account_id); return a && a.code.startsWith('1002'); });
  const leafs = leafAccounts(accounts);
  const accOptions = leafs.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  const _d0 = new Date();
  const todayStr = `${_d0.getFullYear()}-${String(_d0.getMonth() + 1).padStart(2, '0')}-${String(_d0.getDate()).padStart(2, '0')}`;
  // 关联原凭证（冲销/更正）：仅编辑/新建时加载已记账凭证供选择
  let linkOptions = '';
  if (!v || v.status !== 'posted') {
    try {
      const pl = await get('/api/voucher?status=posted&limit=300');
      linkOptions = `<option value="">（无）</option>` + (pl.vouchers || []).map((x) => `<option value="${x.id}" ${(v?.correction_of || v?.reverse_of) === x.id ? 'selected' : ''}>${esc(x.display_no || '')} ${esc((x.summary || '').slice(0, 24))}</option>`).join('');
    } catch (e) { linkOptions = '<option value="">（无）</option>'; }
  }
  // 税率档案（含税/未税拆分计算用）
  let taxRates = [];
  try { taxRates = (await get('/api/tax')).rates.filter((r) => r.status === 'active'); } catch {}
  // 银行账户档案（银行存款分录识别具体账户）
  let bankAccounts = [];
  try { bankAccounts = (await get('/api/bank/accounts')).accounts.filter((a) => a.status === 'active'); } catch {}

  const isPosted = v?.status === 'posted';
  const periodOfDate = (s) => s && s.length >= 7 ? s.slice(0, 7) : '';
  const periodDisplay = isPosted ? (v.period || '') : periodOfDate(v?.voucher_date || todayStr);

  el.innerHTML = `
    <div class="card"><h2>${isPosted ? '查看凭证' : (id && id !== 'new' ? '编辑凭证' : '录入凭证')}</h2>
      <div class="form-row">
        <div><label class="muted">会计日期 <span class="req">*</span></label><input type="date" id="v-date" value="${v?.voucher_date || todayStr}" ${isPosted ? 'disabled' : ''}></div>
        <div><label class="muted">会计期间</label><span>${esc(periodDisplay)}</span></div>
        <div><label class="muted">凭证字</label>${isPosted ? `<span>${esc(v.voucher_type || '')}</span>` : `<select id="v-type">${voucherTypesList.map((t) => `<option value="${t}" ${(v?.voucher_type || voucherTypesList[0]) === t ? 'selected' : ''}>${t}</option>`).join('')}</select>`}</div>
        <div><label class="muted">凭证号</label><span>${isPosted ? esc(v.display_no || '') : '<span class="muted">尚未分配（记账后生成）</span>'}</span></div>
        <div><label class="muted">状态</label><span class="status-${v?.status || 'draft'}">${v ? statusLabel(v.status) : '草稿'}</span></div>
      </div>
      <div class="form-row">
        <div style="flex:2"><label class="muted">凭证摘要</label><input id="v-summary" value="${esc(v?.summary || '')}" style="width:100%" ${isPosted ? 'disabled' : ''}></div>
        <div><label class="muted">原始业务日期（选填）</label><input type="date" id="v-bizdate" value="${v?.business_date || ''}" ${isPosted ? 'disabled' : ''}></div>
        <div><label class="muted">原始单据张数</label><input type="number" id="v-attach" value="${v?.attach_count || 0}" ${isPosted ? 'disabled' : ''}></div>
      </div>
      ${!isPosted ? `<div class="form-row"><details id="v-link-details"><summary>冲销 / 更正（可选）</summary><div><label class="muted">关联原凭证</label><select id="v-link">${linkOptions}</select></div></details></div>` : (v.link_display_no ? `<div class="form-row"><div><label class="muted">关联原凭证</label><span>${esc(v.link_display_no)} ${esc(v.link_summary || '')}</span></div></div>` : '')}
      ${id && id !== 'new' ? `<div class="toolbar"><button class="btn" id="v-print">打印凭证</button>${hasBankLine ? `<button class="btn" id="v-import-bank">导入银行流水</button><span class="muted">把本凭证的银行存款分录自动生成银行流水</span>` : ''}</div>` : ''}
      ${isPosted ? `<div class="amount-balance bal-ok">该凭证已记账（${esc(v.display_no || '')}），不可修改。</div>` : ''}
      <div class="tbl-wrap"><table class="vline-table" id="v-lines">
        <thead><tr><th style="width:40px">行号</th><th style="width:18%">分录摘要</th><th>会计科目</th><th style="width:130px" class="num">借方金额</th><th style="width:130px" class="num">贷方金额</th><th style="width:96px">操作</th></tr></thead>
        <tbody></tbody>
      </table></div>
      <div class="v-totals" id="v-balance">待录入分录</div>
      <div class="toolbar mt">
        ${isPosted ? `<button class="btn" onclick="location.hash='#/vouchers'">返回列表</button>` : `
        <button class="btn" id="v-addline">+ 加一行</button>
        <span class="spacer"></span>
        <button class="btn" id="v-save">保存草稿</button>
        <button class="btn" id="v-save-upload">保存草稿并上传</button>
        <button class="btn primary" id="v-submit">提交审核</button>`}
      </div>
      <div class="card mt" id="v-attach-card">
        <h3>原始单据附件</h3>
        ${id && id !== 'new' ? `
        <div class="toolbar">
          <input type="file" id="v-file" multiple>
          <button class="btn" id="v-upload">上传附件</button>
          <span class="muted">已上传 <span id="v-attach-count">0</span> 个文件；支持 PDF / 图片 / 表格；一份 PDF 可对应多张单据。</span>
        </div>
        <div id="v-attach-list"><span class="muted">加载中…</span></div>` : `
        <p class="muted">保存草稿后即可在此上传发票、回单、合同等原始单据附件；「原始单据张数」可手工核实填写。</p>`}
      </div>
      <div class="card mt" id="v-trace-card" ${id && id !== 'new' ? '' : 'hidden'}>
        <h3>操作留痕</h3>
        <div id="v-trace"><span class="muted">${id && id !== 'new' ? '加载中…' : '保存后显示制单、审核、记账等经办记录'}</span></div>
      </div>
    </div>`;
  _voucherDirty = false;
  if (!isPosted) {
    el.addEventListener('input', () => { _voucherDirty = true; });
    el.addEventListener('change', () => { _voucherDirty = true; });
  }

  const tbody = document.querySelector('#v-lines tbody');
  const editedSummaries = new Set(); // 已单独编辑过的行摘要（行序号）

  function updateRowNos() { [...tbody.children].forEach((tr, i) => { tr.querySelector('.l-no').textContent = i + 1; }); }
  function focusNextRow(tr) { const next = tr.nextElementSibling; if (next) next.querySelector('.l-summary')?.focus(); }

  function auxOptionsFor(type, l) {
    const list = type === 'party' ? aux.party : type === 'employee' ? aux.employee : type === 'department' ? aux.department : type === 'project' ? aux.project : [];
    const field = type === 'party' ? 'aux_party_id' : type === 'employee' ? 'aux_employee_id' : type === 'department' ? 'aux_department_id' : 'aux_project_id';
    return list.map((p) => `<option value="${p.id}" ${p.id === l[field] ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  }

  function renderAuxArea(tr, l) {
    const accId = Number(tr.querySelector('.l-acc').value);
    const acc = accById.get(accId);
    const area = tr.querySelector('.l-auxarea');
    if (!acc) { area.innerHTML = ''; return; }
    let cfg = [];
    try { cfg = JSON.parse(acc.aux_config || '[]'); } catch {}
    const auxLabel = { party: '客户/供应商', employee: '员工', department: '部门', project: '项目' };
    const auxClass = { party: 'l-party', employee: 'l-emp', department: 'l-dept', project: 'l-proj' };
    let html = '';
    const oneAux = (a) => `<div class="aux-item"><label>${auxLabel[a.type] || a.type}${a.required ? ' <span class="req">*</span>' : ''}</label><select class="${auxClass[a.type]}"><option value="">—</option>${auxOptionsFor(a.type, l)}</select></div>`;
    for (const a of cfg.filter((x) => x.required)) html += oneAux(a);
    const optional = cfg.filter((x) => !x.required);
    if (optional.length) html += `<details class="aux-optional"><summary>选填辅助</summary>${optional.map(oneAux).join('')}</details>`;
    // 银行账户
    const isBank = acc.code.startsWith('1002');
    const matches = isBank ? bankAccounts.filter((b) => Number(b.account_id) === accId) : [];
    if (matches.length) html += `<div class="aux-item"><label>银行账户</label><select class="l-bank"><option value="">—</option>${matches.map((b) => `<option value="${b.id}" ${b.id === l.bank_account_id ? 'selected' : ''}>${esc(b.name)} · 尾号${esc((b.account_no_masked || '').slice(-4))}</option>`).join('')}</select></div>`;
    // 税务区（折叠）
    html += `<details class="aux-optional"><summary>税务（选填）</summary><div class="aux-item"><select class="l-tax"><option value="">—</option>${taxRates.map((r) => `<option value="${r.id}" ${l.tax_rate_id === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select><label class="muted"><input type="checkbox" class="l-inclusive" ${l.amount !== undefined && l.tax_base_amount !== undefined && l.amount !== l.tax_base_amount ? 'checked' : ''}> 含税</label><div class="l-taxhint muted" style="font-size:11px"></div></div></details>`;
    // 关联业务单据（折叠）
    html += `<details class="aux-optional"><summary>关联业务单据</summary><div class="aux-item"><select class="l-item-sel"><option value="">（选择单号）</option><option value="__new__">（新建单号…）</option></select><input class="l-item-new" placeholder="输入新单号" style="display:none;width:100%;margin-top:2px"></div></details>`;
    area.innerHTML = html;
    if (matches.length === 1) { const sb = tr.querySelector('.l-bank'); if (sb) sb.value = matches[0].id; }
    else if (l.bank_account_id) { const sb = tr.querySelector('.l-bank'); if (sb) sb.value = l.bank_account_id; }
    const si = tr.querySelector('.l-item-sel'), ii = tr.querySelector('.l-item-new');
    if (l.item_no) { if (si) si.value = '__new__'; if (ii) { ii.value = l.item_no; ii.style.display = 'block'; } }
    if (si) si.addEventListener('change', () => { if (ii) ii.style.display = si.value === '__new__' ? 'block' : 'none'; updateBalance(); });
    // 往来对象变化时列出未结单号
    const loadSuggestions = async () => {
      const pid = tr.querySelector('.l-party')?.value; const eid = tr.querySelector('.l-emp')?.value;
      if (!si) return;
      const base = '<option value="">（选择单号）</option><option value="__new__">（新建单号…）</option>';
      if (!acc || (!(acc.aux_config || '').includes('party') && !(acc.aux_config || '').includes('employee')) || (!pid && !eid)) { si.innerHTML = base; return; }
      try {
        const qs = `account_id=${accId}` + (pid ? `&party_id=${pid}` : '') + (eid ? `&employee_id=${eid}` : '');
        const d = await get(`/api/settlement/detail?${qs}`);
        const items = (d.items || []).filter((x) => x.remaining > 0.005);
        si.innerHTML = '<option value="">（选择单号）</option>' + items.map((x) => `<option value="${esc(x.item_no || '')}">${esc(x.item_no || '')}（剩余 ${fmt(x.remaining)}）</option>`).join('') + '<option value="__new__">（新建单号…）</option>';
      } catch { si.innerHTML = base; }
      if (ii) ii.style.display = si.value === '__new__' ? 'block' : 'none';
    };
    const pe = tr.querySelector('.l-party'); if (pe) pe.addEventListener('change', loadSuggestions);
    const ee = tr.querySelector('.l-emp'); if (ee) ee.addEventListener('change', loadSuggestions);
    tr.querySelectorAll('.l-auxarea select,.l-auxarea input').forEach((x) => x.addEventListener('input', updateBalance));
  }

  function addLine(l = {}) {
    const tr = document.createElement('tr');
    const ro = isPosted;
    const debitVal = l.direction === 'debit' ? (l.amount ?? '') : '';
    const creditVal = l.direction === 'credit' ? (l.amount ?? '') : '';
    tr.innerHTML = `
      <td class="l-no muted"></td>
      <td><input class="l-summary" value="${esc(l.summary ?? '')}" placeholder="分录摘要" ${ro ? 'disabled' : ''}></td>
      <td class="l-acc-cell"><select class="l-acc" ${ro ? 'disabled' : ''}>${accOptions}</select><div class="l-auxarea"></div></td>
      <td><input class="l-debit num" value="${debitVal}" placeholder="借" inputmode="decimal" ${ro ? 'disabled' : ''}></td>
      <td><input class="l-credit num" value="${creditVal}" placeholder="贷" inputmode="decimal" ${ro ? 'disabled' : ''}></td>
      <td class="l-ops">${ro ? '' : `<button class="btn small l-copy" title="复制本行">复制</button><button class="btn small danger l-del" title="删除本行">删</button>`}</td>`;
    tr.querySelector('.l-acc').value = l.account_id || '';
    tbody.appendChild(tr);
    updateRowNos();
    const sumInput = tr.querySelector('.l-summary');
    const idx = () => [...tbody.children].indexOf(tr);
    if (!sumInput.value) sumInput.value = val('v-summary') || '';
    sumInput.addEventListener('input', () => { editedSummaries.add(idx()); });
    if (!ro) {
      sumInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusNextRow(tr); } });
      tr.querySelector('.l-debit').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusNextRow(tr); } });
      tr.querySelector('.l-credit').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusNextRow(tr); } });
      tr.querySelector('.l-debit').addEventListener('input', updateBalance);
      tr.querySelector('.l-credit').addEventListener('input', updateBalance);
      tr.querySelector('.l-acc').addEventListener('change', () => { renderAuxArea(tr, l); updateBalance(); });
      tr.querySelector('.l-copy').onclick = () => { const cp = collectRow(tr).line; addLine({ ...cp, summary: cp.summary }); };
      tr.querySelector('.l-del').onclick = () => { const no = [...tbody.children].indexOf(tr) + 1; const has = tr.querySelector('.l-acc').value || tr.querySelector('.l-debit').value || tr.querySelector('.l-credit').value; if (has && !confirm(`确认删除第 ${no} 行？`)) return; tr.remove(); updateRowNos(); updateBalance(); };
    }
    renderAuxArea(tr, l);
    updateBalance();
    return tr;
  }

  const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  function computeTax(row, rawAmount) {
    const taxId = row.querySelector('.l-tax')?.value;
    const inclusive = row.querySelector('.l-inclusive')?.checked;
    const hint = row.querySelector('.l-taxhint');
    const rateInfo = taxId ? taxRates.find((x) => x.id === Number(taxId)) : null;
    if (!rateInfo || !rawAmount) { if (hint) hint.textContent = ''; return null; }
    const r = rateInfo.rate;
    const base = inclusive ? r2(rawAmount / (1 + r)) : r2(rawAmount);
    const tax = inclusive ? r2(rawAmount - base) : r2(rawAmount * r);
    const total = r2(base + tax);
    if (hint) hint.textContent = `未税 ${fmt(base)}，税额 ${fmt(tax)}，合计 ${fmt(total)}`;
    return { rateInfo, base, tax };
  }
  function collectRow(tr) {
    const rowNo = [...tbody.children].indexOf(tr) + 1;
    const debitRaw = tr.querySelector('.l-debit').value.trim();
    const creditRaw = tr.querySelector('.l-credit').value.trim();
    const debit = debitRaw === '' ? null : Number(debitRaw);
    const credit = creditRaw === '' ? null : Number(creditRaw);
    const debitFilled = debit !== null && debit !== 0;
    const creditFilled = credit !== null && credit !== 0;
    const error = debitFilled && creditFilled ? `第 ${rowNo} 行借贷两侧都有金额，请只保留一侧` : null;
    const direction = debitFilled ? 'debit' : 'credit';
    const rawAmount = debitFilled ? debit : (credit ?? 0);
    const tax = computeTax(tr, rawAmount);
    const line = {
      direction, account_id: Number(tr.querySelector('.l-acc').value),
      amount: tax ? tax.base : rawAmount,
      summary: tr.querySelector('.l-summary').value || null,
      item_no: (() => { const s = tr.querySelector('.l-item-sel'); const i = tr.querySelector('.l-item-new'); return s && s.value === '__new__' ? (i?.value || null) : (s ? (s.value || null) : null); })(),
      aux_party_id: tr.querySelector('.l-party')?.value || null,
      aux_employee_id: tr.querySelector('.l-emp')?.value || null,
      aux_department_id: tr.querySelector('.l-dept')?.value || null,
      aux_project_id: tr.querySelector('.l-proj')?.value || null,
      bank_account_id: tr.querySelector('.l-bank')?.value || null,
    };
    if (tax) { line.tax_rate_id = tax.rateInfo.id; line.tax_rate_name = tax.rateInfo.name; line.tax_rate = tax.rateInfo.rate; line.tax_base_amount = tax.base; line.tax_amount = tax.tax; }
    return { line, error };
  }
  function frontendSelfOffset(lines) {
    const valid = lines.filter((L) => L.account_id && Number(L.amount) !== 0);
    if (valid.length < 2) return null;
    const keyOf = (L) => [L.account_id, L.bank_account_id || '', L.aux_party_id || '', L.aux_employee_id || '', L.aux_department_id || '', L.aux_project_id || ''].join('|');
    const keys = new Set(valid.map(keyOf));
    if (keys.size !== 1) return null;
    const acc = accById.get(Number(valid[0].account_id));
    return `所有分录均使用「${acc ? acc.code + ' ' + acc.name : '同一科目'}」，借贷相抵后该科目没有变化。请核对贷方科目；如为银行提现，请选择实际付款的银行存款科目及账户。`;
  }
  function collect() {
    const lines = [], errors = [];
    [...tbody.children].forEach((tr) => {
      const { line, error } = collectRow(tr);
      if (error) errors.push(error);
      if (line.account_id || line.amount) lines.push(line);
    });
    const offsetError = errors.length ? null : frontendSelfOffset(lines);
    return { lines, errors, offsetError };
  }
  function updateBalance() {
    const { lines, errors, offsetError } = collect();
    let d = 0, c = 0;
    for (const l of lines) { if (l.direction === 'debit') d += Number(l.amount) || 0; else c += Number(l.amount) || 0; }
    const diff = Math.round((d - c) * 100) / 100;
    const bal = document.getElementById('v-balance');
    if (!lines.length) { bal.textContent = '待录入分录'; bal.className = 'v-totals'; return; }
    const diffText = diff === 0 ? '借贷平衡 ✓' : (diff > 0 ? `借方比贷方多 ${fmt(diff)} 元` : `贷方比借方多 ${fmt(-diff)} 元`);
    const biz = errors.length ? `　⚠ ${errors[0]}` : (offsetError ? `　⚠ ${offsetError}` : '');
    bal.textContent = `借方合计 ${fmt(d)}，贷方合计 ${fmt(c)}，${diffText}` + biz;
    bal.className = 'v-totals ' + (diff === 0 && !errors.length && !offsetError ? 'bal-ok' : 'bal-bad');
  }
  // 表头摘要变化：未单独编辑过的行摘要跟随
  document.getElementById('v-summary').addEventListener('input', () => {
    const hv = val('v-summary');
    [...tbody.children].forEach((tr, i) => { if (!editedSummaries.has(i)) tr.querySelector('.l-summary').value = hv; });
  });
  (lines.length ? lines : [{}]).forEach(addLine);
  const addBtn = document.getElementById('v-addline');
  if (addBtn) addBtn.onclick = () => { const tr = addLine(); tr.querySelector('.l-acc')?.focus(); };
  const saveBtn = document.getElementById('v-save');
  const getLinkId = () => {
    const el = document.getElementById('v-link');
    if (el) return el.value ? Number(el.value) : null;
    return (v?.correction_of || v?.reverse_of || null);
  };
  const getVoucherType = () => {
    const el = document.getElementById('v-type');
    if (el) return el.value;
    return v?.voucher_type || '记';
  };
  const buildBody = () => {
    const { lines, errors, offsetError } = collect();
    return { voucher_date: val('v-date'), business_date: val('v-bizdate') || null, summary: val('v-summary'), attach_count: Number(val('v-attach')) || 0, lines, errors, offsetError, voucher_type: getVoucherType(), link_voucher_id: getLinkId() };
  };
  if (saveBtn) saveBtn.onclick = async () => {
    const body = buildBody();
    if (!body.voucher_date) { alert('请先填写会计日期'); return; }
    if (body.errors.length) { alert(body.errors[0]); return; }
    try {
      if (!id || id === 'new') {
        const r = await post('/api/voucher', body);
        toast('草稿已保存，可继续上传附件');
        location.hash = '#/voucher/' + r.id;
      } else {
        await put(`/api/voucher/${id}`, body);
        toast('已保存');
      }
    } catch (e) { alert(e.message); }
  };
  const saveUploadBtn = document.getElementById('v-save-upload');
  if (saveUploadBtn) saveUploadBtn.onclick = async () => {
    const body = buildBody();
    if (!body.voucher_date) { alert('请先填写会计日期'); return; }
    if (body.errors.length) { alert(body.errors[0]); return; }
    try {
      let vid = id && id !== 'new' ? Number(id) : null;
      if (!vid) { const r = await post('/api/voucher', body); vid = r.id; location.hash = '#/voucher/' + vid; }
      else await put(`/api/voucher/${vid}`, body);
      toast('已保存，请在下方上传附件');
      setTimeout(() => { const c = document.getElementById('v-attach-card'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 300);
    } catch (e) { alert(e.message); }
  };
  const submitBtn = document.getElementById('v-submit');
  if (submitBtn) submitBtn.onclick = async () => {
    const voucher_date = val('v-date');
    if (!voucher_date) { alert('请先填写会计日期'); return; }
    const { lines, errors, offsetError } = collect();
    if (errors.length || offsetError) { alert(errors[0] || offsetError); return; }
    if (!confirm('确认提交审核？提交后将不能直接编辑，需审核人审核或退回。')) return;
    const body = { voucher_date, business_date: val('v-bizdate') || null, summary: val('v-summary'), lines, submit: true, voucher_type: getVoucherType(), link_voucher_id: getLinkId() };
    try {
      if (!id || id === 'new') { await post('/api/voucher', body); }
      else {
        await put(`/api/voucher/${id}`, { voucher_date, summary: body.summary, lines: body.lines, voucher_type: body.voucher_type, link_voucher_id: body.link_voucher_id });
        await post(`/api/voucher/${id}/submit`);
      }
      toast('已提交审核'); location.hash = '#/vouchers';
    } catch (e) { alert(e.message); }
  };

  // 打印凭证
  const printBtn = document.getElementById('v-print');
  if (printBtn) printBtn.onclick = () => printVouchers([Number(id)], 'single');

  // 导入银行流水（从凭证生成，成功后跳转到银行对账页）
  const importBankBtn = document.getElementById('v-import-bank');
  if (importBankBtn) importBankBtn.onclick = async () => {
    try {
      const r = await post('/api/bank/from-voucher', { voucher_id: Number(id) });
      const created = r.results.filter((x) => x.status === 'created');
      const skip = r.results.filter((x) => x.status === 'skip');
      let msg = `已导入 ${r.created} 条流水`;
      if (r.results.some((x) => x.status === 'exists')) msg += '，其余已存在';
      if (skip.length) msg += `，${skip.length} 条无对应银行账户`;
      toast(msg);
      if (r.created > 0) setTimeout(() => { location.hash = '#/bank'; }, 600);
    } catch (e) { alert(e.message); }
  };

  // ===== 附件上传/列表/下载 =====
  const attachList = document.getElementById('v-attach-list');
  async function loadAttachments() {
    if (!id || id === 'new' || !attachList) return;
    try {
      const d = await get(`/api/voucher/${id}/attachments`);
      if (!d.attachments.length) {
        attachList.innerHTML = '<span class="muted">暂无附件</span>';
      } else {
        attachList.innerHTML = `<div class="tbl-wrap"><table><tr><th>文件名</th><th>大小</th><th>上传时间</th><th>类型</th><th>操作</th></tr>
          ${d.attachments.map((a) => `<tr><td>${esc(a.file_name)}</td><td class="num">${fmt((a.file_size || 0) / 1024)} KB</td><td>${esc(a.uploaded_at || '')}</td><td>${a.is_supplement ? '<span class="amber">补充</span>' : '原始'}</td><td><button class="btn small" data-dl="${a.id}" data-name="${esc(a.file_name)}">查看/下载</button></td></tr>`).join('')}
        </table></div>`;
        attachList.querySelectorAll('[data-dl]').forEach((b) => b.onclick = () => downloadAttachment(b.dataset.dl, b.dataset.name));
      }
      const cntInput = document.getElementById('v-attach');
      if (cntInput && !cntInput.disabled) cntInput.value = d.attachments.length;
    } catch (e) { attachList.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
  }
  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }
  async function downloadAttachment(attId, fileName) {
    try {
      const res = await fetch(`/api/attachment/${attId}`, { headers: { Authorization: 'Bearer ' + getToken(), 'X-Company-Id': getCompanyId() } });
      if (!res.ok) { alert('下载失败'); return; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fileName; document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (e) { alert(e.message); }
  }
  const uploadBtn = document.getElementById('v-upload');
  if (uploadBtn) uploadBtn.onclick = async () => {
    const fileInput = document.getElementById('v-file');
    const files = [...(fileInput.files || [])];
    if (!files.length) { alert('请先选择文件'); return; }
    try {
      for (const f of files) {
        const data = await readAsBase64(f);
        await post('/api/attachment/upload', { voucher_id: Number(id), file_name: f.name, data });
      }
      toast('已上传 ' + files.length + ' 个附件');
      fileInput.value = '';
      loadAttachments();
    } catch (e) { alert(e.message); }
  };
  if (id && id !== 'new') loadAttachments();

  // ===== 操作留痕 =====
  const ACTION_LABELS = {
    create_voucher: '制单', update_voucher: '修改', submit_voucher: '提交审核',
    review_voucher: '审核通过', reject_voucher: '退回', unreview_voucher: '撤销审核',
    post_voucher: '记账', void_voucher: '作废', copy_voucher: '复制凭证',
    upload_attachment: '上传附件', delete_attachment: '删除附件', seed_import: '系统导入',
  };
  async function loadTrace() {
    const box = document.getElementById('v-trace');
    if (!id || id === 'new' || !box) return;
    try {
      const d = await get(`/api/voucher/${id}/trace`);
      const vv = d.voucher;
      // 环节汇总
      const steps = [
        ['制单', vv.created_name, vv.created_at],
        ['提交审核', vv.submitted_name, vv.submitted_at],
        ['审核', vv.approved_name, vv.approved_at],
        ['记账', vv.posted_name, vv.posted_at, vv.voucher_no ? `（编号 ${esc(vv.display_no || '')}）` : ''],
        ['作废', vv.voided_name, vv.voided_at],
      ].filter(([, name]) => name);
      const summaryHtml = steps.map(([label, name, time, extra]) => `<tr><td>${label}</td><td>${esc(name || '')}</td><td>${esc(time || '')}</td><td>${extra || ''}</td></tr>`).join('');
      const logHtml = (d.trace || []).map((t) => `<tr><td>${esc(t.created_at || '')}</td><td>${esc(t.username || '')}</td><td>${esc(ACTION_LABELS[t.action] || t.action)}</td><td>${esc(formatDetail(t.detail))}</td></tr>`).join('');
      box.innerHTML = `
        <table><tr><th>环节</th><th>经办人</th><th>时间</th><th>说明</th></tr>${summaryHtml}</table>
        ${logHtml ? `<h3 class="mt">操作明细</h3><div class="tbl-wrap"><table><tr><th>时间</th><th>操作人</th><th>操作</th><th>详情</th></tr>${logHtml}</table></div>` : ''}`;
    } catch (e) { box.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
  }
  if (id && id !== 'new') loadTrace();
}

// ============ 账簿查询 ============
export async function renderLedger(el) {
  const period = localStorage.getItem('ledger-period') || currentPeriod();
  el.innerHTML = `
    <div class="card"><h2>账簿查询</h2>
      <div class="toolbar">
        <label>期间</label><input type="month" id="l-period" value="${period}">
        <button class="btn primary" id="l-go">查询</button>
        <div class="spacer"></div>
        <button class="btn" id="l-tb">科目余额表/试算平衡</button>
        <button class="btn" id="l-journal">凭证序时簿</button>
        <select id="l-account"><option value="">— 选科目查明细账/总账 —</option></select>
        <button class="btn primary" id="l-export">导出</button>
      </div>
      <div id="l-result"></div>
    </div>`;
  const accounts = await loadAccounts();
  let curType = 'trial_balance';
  const exportFilters = () => {
    if (curType === 'journal') return { period: val('l-period') };
    if (curType === 'ledger_detail') return { period: val('l-period'), account_id: Number(document.getElementById('l-account').value) };
    return { period: val('l-period') };
  };
  document.getElementById('l-account').innerHTML = '<option value="">— 选科目查明细账 —</option>' + accounts.filter((a) => a.is_leaf === 1).map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('');
  document.getElementById('l-go').onclick = () => { localStorage.setItem('ledger-period', val('l-period')); renderLedger(el); };
  document.getElementById('l-tb').onclick = () => { curType = 'trial_balance'; renderTrial(); };
  document.getElementById('l-journal').onclick = () => { curType = 'journal'; renderJournal(); };
  document.getElementById('l-export').onclick = () => { if (curType === 'ledger_detail' && !document.getElementById('l-account').value) { alert('请先选择科目'); return; } openExportDialog(curType, exportFilters()); };
  document.getElementById('l-account').onchange = async () => {
    const id = document.getElementById('l-account').value;
    if (!id) return;
    curType = 'ledger_detail';
    const d = await get(`/api/ledger/detail?account_id=${id}&from_period=${val('l-period')}&to_period=${val('l-period')}`);
    const rows = d.rows.map((r) => `<tr><td>${esc(r.voucher_date)}</td><td>${esc(r.display_no || '')}</td><td>${esc(r.v_summary || '')}</td><td class="num">${r.direction === 'debit' ? fmt(r.debit) : ''}</td><td class="num">${r.direction === 'credit' ? fmt(r.credit) : ''}</td><td class="num">${fmt(r.balance)}</td></tr>`).join('');
    document.getElementById('l-result').innerHTML = `<div class="tbl-wrap"><table><tr><th>日期</th><th>凭证号</th><th>摘要</th><th>借方</th><th>贷方</th><th>余额</th></tr>
      <tr><td></td><td></td><td class="muted">期初余额</td><td></td><td></td><td class="num">${fmt(d.opening_balance)}</td></tr>${rows}</table></div>`;
  };
  async function renderTrial() {
    const d = await get(`/api/ledger/trial-balance?period=${val('l-period')}`);
    document.getElementById('l-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>科目</th><th>名称</th><th>期初借</th><th>期初贷</th><th>本期借</th><th>本期贷</th><th>期末借</th><th>期末贷</th></tr>
      ${d.rows.map((r) => `<tr><td>${esc(r.code)}</td><td style="padding-left:${(r.level - 1) * 14}px">${esc(r.name)}</td>
        <td class="num">${r.opening_debit ? fmt(r.opening_debit) : ''}</td><td class="num">${r.opening_credit ? fmt(r.opening_credit) : ''}</td>
        <td class="num">${r.debit ? fmt(r.debit) : ''}</td><td class="num">${r.credit ? fmt(r.credit) : ''}</td>
        <td class="num">${r.net > 0 ? fmt(r.net) : ''}</td><td class="num">${r.net < 0 ? fmt(-r.net) : ''}</td></tr>`).join('')}
      <tr><th colspan="2">合计</th><th class="num">${fmt(d.summary.opening_debit)}</th><th class="num">${fmt(d.summary.opening_credit)}</th><th class="num">${fmt(d.summary.debit)}</th><th class="num">${fmt(d.summary.credit)}</th><th class="num">${fmt(d.summary.closing_debit)}</th><th class="num">${fmt(d.summary.closing_credit)}</th></tr>
    </table></div>`;
  }
  async function renderJournal() {
    const d = await get(`/api/ledger/journal?period=${val('l-period')}`);
    document.getElementById('l-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>凭证号</th><th>日期</th><th>摘要</th><th>科目</th><th>方向</th><th>金额</th></tr>
      ${d.vouchers.map((v) => v.lines.map((l) => `<tr><td>${esc(v.display_no)}</td><td>${esc(v.voucher_date)}</td><td>${esc(v.summary)}</td><td>${esc(l.code)} ${esc(l.name)}</td><td>${l.direction === 'debit' ? '借' : '贷'}</td><td class="num ${l.amount < 0 ? 'red' : ''}">${fmt(l.amount)}</td></tr>`).join('')).join('')}
    </table></div>`;
  }
  renderTrial();
}

// ============ 往来核销 ============
export async function renderSettlement(el) {
  const d = await get('/api/settlement/accounts');
  el.innerHTML = `
    <div class="card"><h2>往来核销</h2>
      <div class="toolbar">
        <label>往来科目</label>
        <select id="s-account">${d.accounts.map((a) => `<option value="${a.id}">${esc(a.code)} ${esc(a.name)}</option>`).join('')}</select>
        <label>往来单位/人员</label>
        <select id="s-party"><option value="">全部</option></select>
        <button class="btn primary" id="s-go">查询</button>
        <button class="btn" id="s-aging">账龄分析</button>
        <button class="btn" id="s-export">导出对账单</button>
        <button class="btn" id="s-export-aging">导出账龄</button>
        <button class="btn" id="s-export-set">导出核销</button>
      </div>
      <div id="s-result"></div>
    </div>`;
  const aux = await loadAux();
  document.getElementById('s-export').onclick = () => {
    const accId = Number(document.getElementById('s-account').value);
    const pv = document.getElementById('s-party').value;
    const filters = { account_id: accId };
    if (pv) { if (pv.startsWith('p:')) filters.party_id = Number(pv.slice(2)); else if (pv.startsWith('e:')) filters.employee_id = Number(pv.slice(2)); }
    openExportDialog('statement', filters);
  };
  document.getElementById('s-export-aging').onclick = () => openExportDialog('aging', { account_id: Number(document.getElementById('s-account').value) });
  document.getElementById('s-export-set').onclick = () => openExportDialog('settlement_detail', { account_id: Number(document.getElementById('s-account').value) });
  document.getElementById('s-party').innerHTML = '<option value="">全部</option>' +
    aux.party.map((p) => `<option value="p:${p.id}">${esc(p.name)}</option>`).join('') +
    aux.employee.map((p) => `<option value="e:${p.id}">${esc(p.name)}</option>`).join('');
  document.getElementById('s-go').onclick = renderDetail;
  document.getElementById('s-account').onchange = renderDetail;
  document.getElementById('s-aging').onclick = renderAging;
  renderDetail();

  async function renderDetail() {
    const acc = document.getElementById('s-account').value;
    const pv = document.getElementById('s-party').value;
    const qs = `account_id=${acc}${pv.startsWith('p:') ? '&party_id=' + pv.slice(2) : ''}${pv.startsWith('e:') ? '&employee_id=' + pv.slice(2) : ''}`;
    const d = await get(`/api/settlement/detail?${qs}`);
    document.getElementById('s-result').innerHTML = `
      <h3>欠款项（未结 ${fmt(d.outstanding)}）</h3>
      <div class="tbl-wrap"><table><tr><th>对象</th><th>事项</th><th>发生日</th><th>到期日</th><th>原额</th><th>已结</th><th>剩余</th><th>操作</th></tr>
        ${d.items.filter((x) => x.remaining > 0.005).map((x) => `<tr><td>${esc(x.party_label)}</td><td>${esc(x.item_no || '')}</td><td>${esc(x.date || '')}</td><td>${esc(x.due_date || '')}</td><td class="num">${fmt(x.amount)}</td><td class="num">${fmt(x.settled)}</td><td class="num">${fmt(x.remaining)}</td><td><button class="btn small" data-src-type="${x.src_type}" data-src-id="${x.src_id}" data-item="${esc(x.item_no || '')}">核销</button></td></tr>`).join('')}
      </table></div>
      <h3>结算项（可用于核销）</h3>
      <div class="tbl-wrap"><table><tr><th>对象</th><th>来源</th><th>日期</th><th>金额</th><th>已分配</th><th>剩余</th></tr>
        ${d.offsets.filter((x) => x.remaining > 0.005).map((x) => `<tr><td>${esc(x.party_label)}</td><td>${x.is_red ? '<span class="red">红字</span>' : '收付款'}</td><td>${esc(x.date || '')}</td><td class="num">${fmt(x.amount)}</td><td class="num">${fmt(x.allocated)}</td><td class="num">${fmt(x.remaining)}</td></tr>`).join('')}
      </table></div>
      <h3>核销记录</h3>
      <div class="tbl-wrap"><table><tr><th>对象</th><th>事项</th><th>金额</th><th>结算日期</th><th></th></tr>
        ${d.settlements.map((s) => `<tr><td>${esc(d.items.find((x) => x.src_type === s.src_type && x.src_id === s.src_id)?.party_label || '')}</td><td>${esc(s.item_no || '')}</td><td class="num">${fmt(s.amount)}</td><td>${esc(s.settle_date)}</td><td><button class="btn small danger" data-rev="${s.id}">撤销</button></td></tr>`).join('')}
      </table></div>`;
    el.querySelectorAll('[data-src-type]').forEach((b) => b.onclick = async () => {
      const srcType = b.dataset.srcType, srcId = b.dataset.srcId, item = b.dataset.item;
      const offsets = d.offsets.filter((x) => x.remaining > 0.005);
      if (!offsets.length) { alert('没有可用的结算项'); return; }
      openModal('核销 ' + item, `
        <div class="form-grid">
          <label>结算项</label><select id="m-pay">${offsets.map((x) => `<option value="${x.src_type}:${x.src_id}">${esc(x.party_label)} ${x.is_red ? '红字' : '收付款'} ${fmt(x.remaining)}</option>`).join('')}</select>
          <label>核销金额</label><input id="m-amount" type="number" step="0.01">
          <label>结算日期</label><input id="m-date" type="date" value="${new Date().toISOString().slice(0, 10)}">
        </div>
        <div class="toolbar mt"><button class="btn primary" id="m-ok">确认核销</button></div>`);
      document.getElementById('m-ok').onclick = async () => {
        const [pt, pid] = val('m-pay').split(':');
        try {
          await post('/api/settlement', { account_id: Number(document.getElementById('s-account').value), src_type: srcType, src_id: Number(srcId), pay_type: pt, pay_id: Number(pid), amount: Number(val('m-amount')), settle_date: val('m-date') });
          closeModal(); toast('已核销'); renderDetail();
        } catch (e) { alert(e.message); }
      };
    });
    el.querySelectorAll('[data-rev]').forEach((b) => b.onclick = async () => {
      if (!confirm('确认撤销该核销记录？')) return;
      await post(`/api/settlement/${b.dataset.rev}/reverse`);
      toast('已撤销'); renderDetail();
    });
  }
  async function renderAging() {
    const acc = document.getElementById('s-account').value;
    const d = await get(`/api/settlement/aging?account_id=${acc}&as_of=${new Date().toISOString().slice(0, 10)}`);
    document.getElementById('s-result').innerHTML = `
      <h3>账龄分析（${esc(d.asOfDate)}）</h3>
      <div class="kpis">${Object.values(d.buckets).map((b) => `<div class="kpi"><div class="v">${fmt(b.amount)}</div><div class="k">${b.label}（${b.count}笔）</div></div>`).join('')}</div>
      <div class="tbl-wrap"><table><tr><th>对象</th><th>事项</th><th>到期日</th><th>剩余</th><th>分组</th></tr>
        ${d.rows.map((x) => `<tr><td>${esc(x.party_label)}</td><td>${esc(x.item_no || '')}</td><td>${esc(x.due_date || '未填')}</td><td class="num">${fmt(x.remaining)}</td><td>${esc(x.bucket_label)}</td></tr>`).join('')}
      </table></div>`;
  }
}

// ============ 银行对账 ============
export async function renderBank(el) {
  const d = await get('/api/bank/accounts');
  el.innerHTML = `
    <div class="card"><h2>银行对账</h2>
      <div class="toolbar">
        <label>银行账户</label>
        <select id="b-account">${d.accounts.map((a) => `<option value="${a.id}" ${a.status !== 'active' ? 'data-inactive="1"' : ''}>${esc(a.name)} · ${esc(a.bank_name || '')} · 尾号${esc((a.account_no_masked || '').slice(-4))}${a.status !== 'active' ? '（停用）' : ''}</option>`).join('')}</select>
        <button class="btn primary" id="b-go">对账</button>
        <button class="btn" id="b-import">导入流水</button>
        <button class="btn" id="b-voucher-entry">凭证录入</button>
        <button class="btn" id="b-export">导出对账</button>
      </div>
      <div id="b-result"></div>
    </div>`;
  document.getElementById('b-go').onclick = renderRecon;
  document.getElementById('b-import').onclick = renderImport;
  document.getElementById('b-voucher-entry').onclick = () => { location.hash = '#/voucher/new'; };
  document.getElementById('b-export').onclick = () => { const id = Number(document.getElementById('b-account').value); openExportDialog('bank_recon', { bank_account_id: id }); };
  renderRecon();

  async function renderRecon() {
    const id = document.getElementById('b-account').value;
    const r = await get(`/api/bank/reconciliation?bank_account_id=${id}`);
    const u = await get(`/api/bank/unmatched?bank_account_id=${id}`);
    document.getElementById('b-result').innerHTML = `
      <div class="kpis">
        <div class="kpi"><div class="v">${fmt(r.book_balance)}</div><div class="k">账面余额</div></div>
        <div class="kpi"><div class="v">${fmt(r.statement_balance)}</div><div class="k">对账单余额</div></div>
        <div class="kpi"><div class="v">${r.balanced ? '对平 ✓' : '未对平 ✗'}</div><div class="k">调节结果</div></div>
      </div>
      <div class="tbl-wrap"><table><tr><th>项目</th><th>金额</th></tr>
        <tr><td>银行对账单余额</td><td class="num">${fmt(r.statement_balance)}</td></tr>
        <tr><td>加：账收银未收</td><td class="num">${fmt(r.book_not_bank.receipt.reduce((s, x) => s + x.amount, 0))}</td></tr>
        <tr><td>减：账付银未付</td><td class="num">${fmt(r.book_not_bank.payment.reduce((s, x) => s + x.amount, 0))}</td></tr>
        <tr><th>调整后对账单</th><th class="num">${fmt(r.adjusted_statement)}</th></tr>
        <tr><th>公司账面余额</th><th class="num">${fmt(r.book_balance)}</th></tr>
        <tr><th>调整后账面</th><th class="num">${fmt(r.adjusted_book)}</th></tr>
      </table></div>
      <h3>未匹配流水与分录（可勾对）</h3>
      <div class="tbl-wrap"><table>
        <tr><th>类型</th><th>流水号/凭证</th><th>日期</th><th>金额</th><th>摘要</th><th>操作</th></tr>
        ${u.statements.filter((s) => s.remaining > 0.005 && s.matched_status !== 'opening').map((s) => `<tr><td>银行流水</td><td>${esc(s.statement_no)}</td><td>${esc(s.statement_date)}</td><td class="num">${fmt(s.amount)}</td><td>${esc(s.summary)}</td><td><button class="btn small" data-stmt="${s.id}" data-stmt-amt="${Math.abs(s.amount)}" data-stmt-sign="${s.amount >= 0 ? 1 : -1}">勾对</button></td></tr>`).join('')}
        ${u.voucher_lines.filter((l) => l.remaining > 0.005).map((l) => `<tr><td>账务分录</td><td>${esc(l.voucher_no || '')}</td><td>${esc(l.voucher_date)}</td><td class="num">${fmt(l.signed_amount)}</td><td>${esc(l.v_summary || '')}</td><td><button class="btn small" data-line="${l.id}" data-line-amt="${Math.abs(l.signed_amount)}" data-line-sign="${l.signed_amount >= 0 ? 1 : -1}">勾对</button></td></tr>`).join('')}
      </table></div>`;
    el.querySelectorAll('[data-stmt]').forEach((b) => b.onclick = async () => {
      const sign = Number(b.dataset.stmtSign);
      const candidates = u.voucher_lines.filter((l) => l.remaining > 0.005 && l.signed_amount * sign > 0);
      if (!candidates.length) {
        const anyLines = u.voucher_lines.filter((l) => l.remaining > 0.005);
        alert(anyLines.length
          ? '无法勾对：该流水的收/付方向与现有未匹配分录方向不一致。'
          : '无法勾对：该流水没有可匹配的账务分录（对应凭证可能尚未记账，或已全部勾对）。');
        return;
      }
      const lineOpts = candidates.map((l) => `<option value="${l.id}">凭证#${esc(l.voucher_no || l.id)} ${fmt(l.signed_amount)}</option>`).join('');
      openModal('勾对流水', `<div class="form-grid">
        <label>账务分录</label><select id="m-line">${lineOpts}</select>
        <label>金额</label><input id="m-amt" type="number" step="0.01" value="${b.dataset.stmtAmt}">
      </div><div class="toolbar mt"><button class="btn primary" id="m-ok">确认勾对</button></div>`);
      document.getElementById('m-ok').onclick = async () => {
        const lid = val('m-line');
        if (!lid) { alert('请选择分录'); return; }
        await post('/api/bank/match', { bank_statement_id: Number(b.dataset.stmt), voucher_line_id: Number(lid), amount: Number(val('m-amt')) });
        closeModal(); toast('已勾对'); renderRecon();
      };
    });
    el.querySelectorAll('[data-line]').forEach((b) => b.onclick = async () => {
      const sign = Number(b.dataset.lineSign);
      const candidates = u.statements.filter((s) => s.remaining > 0.005 && s.matched_status !== 'opening' && s.amount * sign > 0);
      if (!candidates.length) {
        const anyStmts = u.statements.filter((s) => s.remaining > 0.005 && s.matched_status !== 'opening');
        alert(anyStmts.length
          ? '无法勾对：该分录的收/付方向与现有未匹配流水方向不一致。'
          : '无法勾对：该分录没有可匹配的银行流水（可能是未达账项，或银行流水尚未导入/已全部勾对）。');
        return;
      }
      const stmtOpts = candidates.map((s) => `<option value="${s.id}">${esc(s.statement_no)} ${fmt(s.amount)}</option>`).join('');
      openModal('勾对分录', `<div class="form-grid">
        <label>银行流水</label><select id="m-stmt">${stmtOpts}</select>
        <label>金额</label><input id="m-amt" type="number" step="0.01" value="${b.dataset.lineAmt}">
      </div><div class="toolbar mt"><button class="btn primary" id="m-ok">确认勾对</button></div>`);
      document.getElementById('m-ok').onclick = async () => {
        const sid = val('m-stmt');
        if (!sid) { alert('请选择流水'); return; }
        await post('/api/bank/match', { bank_statement_id: Number(sid), voucher_line_id: Number(b.dataset.line), amount: Number(val('m-amt')) });
        closeModal(); toast('已勾对'); renderRecon();
      };
    });
  }
  function renderImport() {
    const id = document.getElementById('b-account').value;
    const ba = d.accounts.find((a) => a.id === Number(id));
    openModal('导入银行流水', `
      <p class="muted">目标账户：${esc(ba?.name || '')}（${esc(ba?.bank_name || '')}，账号尾号 ${esc((ba?.account_no_masked || '').slice(-4))}）</p>
      <p class="muted">每行一条：流水号,日期(YYYY-MM-DD),金额(收正付负),摘要</p>
      <textarea id="m-csv" rows="10" style="width:100%;font-family:monospace"></textarea>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">导入</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      const lines = val('m-csv').split('\n').map((s) => s.trim()).filter(Boolean);
      const rows = lines.map((s) => {
        const [no, date, amt, ...rest] = s.split(/[,，\t]/);
        return { statement_no: no.trim(), statement_date: date.trim(), amount: Number(amt), summary: rest.join(' ') };
      });
      const r = await post('/api/bank/statement/import', { bank_account_id: Number(id), rows });
      closeModal(); toast(`导入 ${r.added} 条，重复 ${r.duplicate} 条`); renderRecon();
    };
  }
}

// ============ 期末处理 ============
export async function renderClose(el) {
  const period = currentPeriod();
  const [status, checks, pl, lock] = await Promise.all([
    get('/api/close/status'), get(`/api/close/check?period=${period}`),
    get(`/api/close/pl-preview?period=${period}`), get('/api/lock'),
  ]);
  el.innerHTML = `
    <div class="card"><h2>期末处理（${period}）</h2>
      <div class="kpis">
        <div class="kpi"><div class="v">${status.periods.find((p) => p.period === period)?.status === 'closed' ? '已结账' : '未结账'}</div><div class="k">本期状态</div></div>
        <div class="kpi"><div class="v">${checks.checks.filter((c) => c.level === 'ok').length}/${checks.checks.length}</div><div class="k">结账检查通过</div></div>
      </div>
      <h3>结账检查</h3>
      <table><tr><th>检查项</th><th>结果</th><th>说明</th></tr>
        ${checks.checks.map((c) => `<tr><td>${esc(c.name)}</td><td class="${c.level === 'ok' ? 'green' : 'red'}">${c.level === 'ok' ? '通过' : '未通过'}</td><td>${esc(c.message)}</td></tr>`).join('')}
      </table>
      <h3>损益结转预览</h3>
      ${pl.rows.length ? `<div class="tbl-wrap"><table><tr><th>科目</th><th>净额</th></tr>${pl.rows.map((r) => `<tr><td>${esc(r.code)} ${esc(r.name)}</td><td class="num">${fmt(r.net)}</td></tr>`).join('')}</table></div>` : '<p class="muted">损益科目已结平，无需再结转。</p>'}
      <div class="toolbar mt">
        <button class="btn" id="cl-pl">生成损益结转凭证（草稿）</button>
        <button class="btn" id="cl-export">导出结账检查</button>
        <button class="btn primary" id="cl-close">结账</button>
      </div>
    </div>
    <div class="card"><h2>交易锁定（按日期锁账）</h2>
      <div class="toolbar">
        <label>当前锁定截止日期</label>
        <span id="lk-cur">${lock.lock ? esc(lock.lock.lock_date) : '未锁定'}</span>
        <button class="btn" id="lk-set">${lock.lock ? '修改锁定' : '设置锁定'}</button>
        ${lock.lock ? `<button class="btn danger" id="lk-remove">移除锁定</button>` : ''}
        <button class="btn" id="lk-unlock">开放例外日期范围</button>
        <span class="muted">锁定截止日当天（含）之前不能新增/修改/作废/记账/导入/周期生成；已结账期间不可被例外绕过。</span>
      </div>
      <h3>例外解锁记录</h3>
      <div class="tbl-wrap"><table><tr><th>起</th><th>止</th><th>原因</th><th>操作人</th><th>状态</th><th></th></tr>
        ${lock.unlocks.map((u) => `<tr><td>${esc(u.unlock_from)}</td><td>${esc(u.unlock_to)}</td><td>${esc(u.reason)}</td><td>${esc(u.created_by || '')}</td><td>${u.revoked ? '<span class="red">已撤销</span>' : '生效'}</td><td>${u.revoked ? '' : `<button class="btn small danger" data-revoke="${u.id}">撤销</button>`}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">暂无例外</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('cl-pl').onclick = async () => {
    try { const r = await post('/api/close/transfer-pl', { period }); toast(r.note || '已生成结转凭证草稿'); location.hash = '#/vouchers'; } catch (e) { alert(e.message); }
  };
  document.getElementById('cl-export').onclick = () => openExportDialog('close_check', { period });
  document.getElementById('cl-close').onclick = async () => {
    if (!confirm('确认结账？结账后本期账务将被锁定。')) return;
    try { await post('/api/close/close-period', { period }); toast('已结账'); } catch (e) { alert(e.message); }
    renderClose(el);
  };
  document.getElementById('lk-set').onclick = () => {
    openModal('设置交易锁定', `
      <div class="form-grid">
        <label>锁定截止日期（含当天）</label><input type="date" id="m-date" value="${lock.lock ? esc(lock.lock.lock_date) : ''}">
        <label>原因</label><input id="m-reason" value="${lock.lock ? esc(lock.lock.reason || '') : ''}">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/lock', { lock_date: val('m-date'), reason: val('m-reason') }); closeModal(); toast('已设置锁定'); renderClose(el); } catch (e) { alert(e.message); }
    };
  };
  const removeBtn = document.getElementById('lk-remove');
  if (removeBtn) removeBtn.onclick = async () => {
    if (!confirm('确认移除锁定？')) return;
    try { await del('/api/lock'); toast('已移除锁定'); renderClose(el); } catch (e) { alert(e.message); }
  };
  document.getElementById('lk-unlock').onclick = () => {
    openModal('开放例外日期范围', `
      <div class="form-grid">
        <label>开放起始日期</label><input type="date" id="m-from">
        <label>开放截止日期</label><input type="date" id="m-to">
        <label>原因</label><input id="m-reason">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/lock/unlock', { unlock_from: val('m-from'), unlock_to: val('m-to'), reason: val('m-reason') }); closeModal(); toast('已开放例外'); renderClose(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-revoke]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认撤销该例外解锁？撤销后对应日期将重新受限。')) return;
    try { await post(`/api/lock/unlock/${b.dataset.revoke}/revoke`); toast('已撤销例外'); renderClose(el); } catch (e) { alert(e.message); }
  });
}

// ============ 财务报表 ============
export async function renderReports(el) {
  const period = localStorage.getItem('report-period') || currentPeriod();
  let curType = 'balance_sheet';
  const typeFilters = () => ({ balance_sheet: { period: val('r-period') }, income: { period: val('r-period') }, cashflow: { period: val('r-period') }, equity: { year: val('r-period').slice(0, 4) } }[curType]);
  el.innerHTML = `
    <div class="card"><h2>财务报表</h2>
      <div class="toolbar">
        <label>期间</label><input type="month" id="r-period" value="${period}">
        <button class="btn" id="r-go">查询</button>
        <span class="spacer"></span>
        <button class="btn" id="r-bs">资产负债表</button>
        <button class="btn" id="r-pl">利润表</button>
        <button class="btn" id="r-cf">现金流量表</button>
        <button class="btn" id="r-eq">所有者权益变动表</button>
        <button class="btn primary" id="r-export">导出</button>
        <button class="btn" onclick="window.print()">打印 / 导出PDF</button>
      </div>
      <div id="r-result"></div>
    </div>`;
  document.getElementById('r-go').onclick = () => { localStorage.setItem('report-period', val('r-period')); renderReports(el); };
  document.getElementById('r-bs').onclick = () => { curType = 'balance_sheet'; renderBS(); };
  document.getElementById('r-pl').onclick = () => { curType = 'income'; renderPL(); };
  document.getElementById('r-cf').onclick = () => { curType = 'cashflow'; renderCF(); };
  document.getElementById('r-eq').onclick = () => { curType = 'equity'; renderEQ(); };
  document.getElementById('r-export').onclick = () => openExportDialog(curType, typeFilters());
  renderBS();

  async function renderBS() {
    const d = await get(`/api/report/balance-sheet?period=${val('r-period')}`);
    const rows = (items) => items.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${fmt(l.year_open)}</td><td class="num">${fmt(l.closing)}</td></tr>`).join('');
    document.getElementById('r-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>资产</th><th>年初余额</th><th>期末余额</th></tr>${rows(d.assets)}
      <tr><th>${esc(d.total_assets.name)}</th><th class="num">${fmt(d.total_assets.year_open)}</th><th class="num">${fmt(d.total_assets.closing)}</th></tr>
      <tr><th>负债</th><th></th><th></th></tr>${rows(d.liabilities)}
      <tr><th>${esc(d.total_liabilities.name)}</th><th class="num">${fmt(d.total_liabilities.year_open)}</th><th class="num">${fmt(d.total_liabilities.closing)}</th></tr>
      <tr><th>所有者权益</th><th></th><th></th></tr>${rows(d.equity)}
      <tr><th>${esc(d.total_equity.name)}</th><th class="num">${fmt(d.total_equity.year_open)}</th><th class="num">${fmt(d.total_equity.closing)}</th></tr>
      <tr><th>${esc(d.total_le.name)}</th><th class="num">${fmt(d.total_le.year_open)}</th><th class="num">${fmt(d.total_le.closing)}</th></tr>
    </table></div>`;
  }
  async function renderPL() {
    const d = await get(`/api/report/income?period=${val('r-period')}`);
    document.getElementById('r-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>项目</th><th>金额</th></tr>
      ${d.lines.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${fmt(l.amount)}</td></tr>`).join('')}
    </table></div>`;
  }
  async function renderCF() {
    const d = await get(`/api/report/cashflow?period=${val('r-period')}`);
    document.getElementById('r-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>项目</th><th>金额</th></tr>
      ${d.lines.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${fmt(l.amount)}</td></tr>`).join('')}
    </table></div>`;
  }
  async function renderEQ() {
    const d = await get(`/api/report/equity?year=${val('r-period').slice(0, 4)}`);
    document.getElementById('r-result').innerHTML = `<div class="tbl-wrap"><table>
      <tr><th>项目</th><th>实收资本</th><th>未分配利润</th><th>合计</th></tr>
      <tr><td>年初</td><td class="num">${fmt(d.opening.capital)}</td><td class="num">${fmt(d.opening.undistributed)}</td><td class="num">${fmt(d.opening.total)}</td></tr>
      <tr><td>本年变动（增资/净利）</td><td class="num">${fmt(d.changes.capital_increase)}</td><td class="num">${fmt(d.changes.net_profit)}</td><td class="num">${fmt(d.changes.capital_increase + d.changes.net_profit)}</td></tr>
      <tr><td>年末</td><td class="num">${fmt(d.closing.capital)}</td><td class="num">${fmt(d.closing.undistributed)}</td><td class="num">${fmt(d.closing.total)}</td></tr>
    </table></div>`;
  }
}

// ============ 预算 ============
export async function renderBudget(el) {
  const accounts = await loadAccounts();
  const versions = await get('/api/budget/versions');
  const version = localStorage.getItem('budget-version') || '2026年年初预算示例';
  const period = currentPeriod();
  const d = await get(`/api/budget/compare?version=${encodeURIComponent(version)}&period=${period}`);
  el.innerHTML = `
    <div class="card"><h2>预算管理</h2>
      <div class="toolbar">
        <label>版本</label><input id="b-ver" value="${esc(version)}">
        <label>期间</label><input type="month" id="b-period" value="${period}">
        <button class="btn primary" id="b-go">对比</button>
        <button class="btn" id="b-export">导出</button>
        <span class="muted">实际数取自已记账损益（本年累计），预算与实际分开保存。</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>科目</th><th>预算</th><th>实际</th><th>差额</th><th>完成率</th></tr>
        ${d.rows.map((r) => `<tr><td>${esc(r.code)} ${esc(r.account_name)}</td><td class="num">${fmt(r.amount)}</td><td class="num">${fmt(r.actual)}</td><td class="num ${r.diff < 0 ? 'red' : ''}">${fmt(r.diff)}</td><td class="num">${r.completion_rate === null ? '不适用' : fmt(r.completion_rate) + '%'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">该版本暂无预算数据</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('b-go').onclick = () => { localStorage.setItem('budget-version', val('b-ver')); renderBudget(el); };
  document.getElementById('b-export').onclick = () => openExportDialog('budget_compare', { version: val('b-ver'), period: val('b-period') });
}

// ============ 导入导出 ============
export async function renderImport(el) {
  el.innerHTML = `
    <div class="card"><h2>导入导出</h2>
      <h3>导入凭证（草稿）</h3>
      <p class="muted">每行：日期,摘要,方向,科目代码,金额。同一凭证的多行用相同日期+摘要分组。</p>
      <textarea id="imp-csv" rows="8" style="width:100%;font-family:monospace" placeholder="2026-02-01,收到货款,借,100201,1000&#10;2026-02-01,收到货款,贷,1122,1000"></textarea>
      <div class="toolbar mt"><button class="btn primary" id="imp-go">解析并导入</button></div>
      <div id="imp-result"></div>
      <h3 class="mt">导出账簿/报表</h3>
      <p class="muted">在各查询页面点击右上"打印/导出PDF"即可打印或另存为 PDF；表格可复制到 Excel。</p>
    </div>`;
  document.getElementById('imp-go').onclick = async () => {
    const lines = val('imp-csv').split('\n').map((s) => s.trim()).filter(Boolean);
    const groups = {};
    for (const s of lines) {
      const [date, summary, dir, code, amt] = s.split(/[,，\t]/);
      const key = date + '|' + summary;
      if (!groups[key]) groups[key] = { voucher_date: date.trim(), summary: summary.trim(), lines: [] };
      groups[key].lines.push({ direction: dir.trim() === '借' ? 'debit' : 'credit', account_code: code.trim(), amount: Number(amt) });
    }
    const r = await post('/api/import/vouchers', { rows: Object.values(groups) });
    document.getElementById('imp-result').innerHTML = `<p>成功 ${r.ok} 张，失败 ${r.failed} 张。${r.results.filter((x) => !x.ok).map((x) => `<span class="red">${esc(x.error)}</span>`).join('；')}</p>`;
  };
}

// ============ 备份恢复 ============
export async function renderBackup(el) {
  const d = await get('/api/backup', { noCompany: true });
  el.innerHTML = `
    <div class="card"><h2>备份与恢复</h2>
      <div class="toolbar">
        <button class="btn primary" id="bk-create">立即备份</button>
        <span class="muted">恢复为独立副本供核对，不覆盖现有账套。</span>
      </div>
      <div class="tbl-wrap"><table><tr><th>备份文件</th><th>类型</th><th>时间</th><th>操作</th></tr>
        ${d.backups.map((b) => `<tr><td>${esc(b.file_name)}</td><td>${esc(b.kind)}</td><td>${esc(b.created_at)}</td><td><button class="btn small" data-restore="${esc(b.file_name)}">恢复为副本</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">暂无备份</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('bk-create').onclick = async () => {
    await post('/api/backup', { kind: 'manual' });
    toast('已备份'); renderBackup(el);
  };
  el.querySelectorAll('[data-restore]').forEach((b) => b.onclick = async () => {
    if (!confirm('恢复到独立副本？当前账套不受影响。')) return;
    try { const r = await post('/api/backup/restore', { file_name: b.dataset.restore }); toast('已恢复为副本，请在上方切换账套查看'); } catch (e) { alert(e.message); }
  });
}

// ============ 用户与权限 ============
export async function renderUsers(el) {
  const [ud, cd] = await Promise.all([get('/api/user'), get('/api/capabilities', { noCompany: true })]);
  const users = ud.users || [];
  const capsList = cd.capabilities || [];
  const roles = cd.roles || [];
  el.innerHTML = `
    <div class="card"><h2>用户与权限</h2>
      <div class="toolbar">
        <button class="btn primary" id="u-add">新增用户</button>
        <span class="muted">角色决定默认权限；可在「权限设置」中按账套额外授予或收回。制单与审核须由不同人员完成。</span>
      </div>
      <div class="tbl-wrap"><table>
        <tr><th>账号</th><th>姓名</th><th>角色</th><th>状态</th><th>操作</th></tr>
        ${users.map((u) => `<tr>
          <td>${esc(u.username)}</td><td>${esc(u.name)}</td>
          <td>${esc(u.role_label)}</td>
          <td>${u.status === 'active' ? '启用' : '<span class="red">停用</span>'}</td>
          <td>
            <button class="btn small primary" data-caps="${u.id}" data-name="${esc(u.name)}">权限设置</button>
            <button class="btn small" data-edit="${u.id}" data-name="${esc(u.name)}" data-role="${u.role}">编辑</button>
            <button class="btn small" data-pwd="${u.id}" data-name="${esc(u.name)}">重置密码</button>
            ${u.status === 'active' ? `<button class="btn small danger" data-disable="${u.id}" data-name="${esc(u.name)}">停用</button>` : `<button class="btn small" data-enable="${u.id}" data-name="${esc(u.name)}">启用</button>`}
          </td>
        </tr>`).join('')}
      </table></div>
    </div>`;

  document.getElementById('u-add').onclick = () => {
    openModal('新增用户', `
      <div class="form-grid">
        <label>账号</label><input id="m-username">
        <label>姓名</label><input id="m-name">
        <label>角色</label><select id="m-role">${roles.map((r) => `<option value="${r.key}">${esc(r.label)}</option>`).join('')}</select>
        <label>初始密码</label><input id="m-password" type="text">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        await post('/api/user', { username: val('m-username'), name: val('m-name'), role: val('m-role'), password: val('m-password') });
        closeModal(); toast('已新增用户'); renderUsers(el);
      } catch (e) { alert(e.message); }
    };
  };

  el.querySelectorAll('[data-caps]').forEach((b) => b.onclick = async () => {
    const uid = Number(b.dataset.caps);
    const u = users.find((x) => x.id === uid);
    const groups = {};
    for (const c of capsList) (groups[c.group] = groups[c.group] || []).push(c);
    const checkboxes = Object.entries(groups).map(([g, items]) => `
      <h4>${esc(g)}</h4>
      ${items.map((c) => `<label style="display:inline-block;margin:4px 14px 4px 0;font-size:13px"><input type="checkbox" class="cap-cb" value="${c.key}" ${u.caps.includes(c.key) ? 'checked' : ''}> ${esc(c.label)}</label>`).join('')}
    `).join('');
    openModal('权限设置 - ' + b.dataset.name, `
      <p class="muted">勾选 = 该用户在当前账套拥有的能力。与角色默认不同处会自动换算为「额外授予」或「收回」。</p>
      ${checkboxes}
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存权限</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      const caps = [...document.querySelectorAll('.cap-cb:checked')].map((x) => x.value);
      try {
        await put(`/api/user/${uid}/caps`, { caps });
        closeModal(); toast('权限已保存'); renderUsers(el);
      } catch (e) { alert(e.message); }
    };
  });

  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => {
    const uid = Number(b.dataset.edit);
    openModal('编辑用户 - ' + b.dataset.name, `
      <div class="form-grid">
        <label>姓名</label><input id="m-name" value="${esc(b.dataset.name)}">
        <label>角色</label><select id="m-role">${roles.map((r) => `<option value="${r.key}" ${r.key === b.dataset.role ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}</select>
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        await put(`/api/user/${uid}`, { name: val('m-name'), role: val('m-role') });
        closeModal(); toast('已更新'); renderUsers(el);
      } catch (e) { alert(e.message); }
    };
  });

  el.querySelectorAll('[data-pwd]').forEach((b) => b.onclick = async () => {
    const pwd = prompt('为 ' + b.dataset.name + ' 设置新密码：');
    if (pwd === null || pwd === '') return;
    try { await post(`/api/user/${b.dataset.pwd}/password`, { password: pwd }); toast('密码已重置'); } catch (e) { alert(e.message); }
  });

  el.querySelectorAll('[data-disable]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认停用 ' + b.dataset.name + ' 的账号？停用后无法登录，历史经办记录保留。')) return;
    try { await put(`/api/user/${b.dataset.disable}`, { status: 'disabled' }); toast('已停用'); renderUsers(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-enable]').forEach((b) => b.onclick = async () => {
    try { await put(`/api/user/${b.dataset.enable}`, { status: 'active' }); toast('已启用'); renderUsers(el); } catch (e) { alert(e.message); }
  });
}

// ============ 税率管理 ============
export async function renderTax(el) {
  const d = await get('/api/tax');
  el.innerHTML = `
    <div class="card"><h2>税率管理</h2>
      <div class="toolbar">
        <button class="btn primary" id="t-add">新增税率</button>
        <span class="muted">税率如 10% 填 0.10；历史业务保存当时税率快照，修改档案不影响既有凭证。</span>
      </div>
      <div class="tbl-wrap"><table><tr><th>名称</th><th>税率</th><th>状态</th><th>生效日期</th><th>操作</th></tr>
        ${d.rates.map((r) => `<tr>
          <td>${esc(r.name)}</td><td class="num">${fmt(r.rate * 100)}%</td>
          <td>${r.status === 'active' ? '启用' : '<span class="red">停用</span>'}</td>
          <td>${esc(r.effective_date || '')}</td>
          <td><button class="btn small" data-edit="${r.id}" data-name="${esc(r.name)}" data-rate="${r.rate}" data-status="${r.status}" data-date="${esc(r.effective_date || '')}">编辑</button></td>
        </tr>`).join('') || '<tr><td colspan="5" class="muted">暂无税率档案</td></tr>'}
      </table></div>
    </div>`;
  document.getElementById('t-add').onclick = () => {
    openModal('新增税率', `
      <div class="form-grid">
        <label>名称</label><input id="m-name" placeholder="如 增值税13%">
        <label>税率（小数）</label><input id="m-rate" placeholder="如 0.10">
        <label>生效日期</label><input type="date" id="m-date">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await post('/api/tax', { name: val('m-name'), rate: Number(val('m-rate')), effective_date: val('m-date') || null }); closeModal(); toast('已新增'); renderTax(el); } catch (e) { alert(e.message); }
    };
  };
  el.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => {
    const id = Number(b.dataset.edit);
    openModal('编辑税率 - ' + b.dataset.name, `
      <div class="form-grid">
        <label>名称</label><input id="m-name" value="${esc(b.dataset.name)}">
        <label>税率（小数）</label><input id="m-rate" value="${b.dataset.rate}">
        <label>状态</label><select id="m-status"><option value="active" ${b.dataset.status === 'active' ? 'selected' : ''}>启用</option><option value="disabled" ${b.dataset.status === 'disabled' ? 'selected' : ''}>停用</option></select>
        <label>生效日期</label><input type="date" id="m-date" value="${b.dataset.date}">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">保存</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try { await put(`/api/tax/${id}`, { name: val('m-name'), rate: Number(val('m-rate')), status: val('m-status'), effective_date: val('m-date') || null }); closeModal(); toast('已更新'); renderTax(el); } catch (e) { alert(e.message); }
    };
  });
}

// ============ 周期性凭证 ============
export async function renderRecurring(el) {
  const d = await get('/api/recurring');
  const freqLabel = { daily: '每日', weekly: '每周', monthly: '每月', yearly: '每年' };
  el.innerHTML = `
    <div class="card"><h2>周期性凭证</h2>
      <div class="toolbar">
        <button class="btn primary" id="r-add">新建模板</button>
        <button class="btn" id="r-gen">立即生成到期凭证</button>
        <button class="btn" id="r-export">导出生成记录</button>
        <span class="muted">到期后生成普通凭证草稿，进入审核记账流程；同一计划日期只生成一次。</span>
      </div>
      <div class="tbl-wrap"><table><tr><th>名称</th><th>频率</th><th>开始</th><th>结束</th><th>状态</th><th>下次计划</th><th>已生成</th><th>操作</th></tr>
        ${d.templates.map((t) => `<tr>
          <td>${esc(t.name)}</td>
          <td>${esc(freqLabel[t.frequency] || t.frequency)}${t.interval_count > 1 ? '×' + t.interval_count : ''}${t.frequency === 'monthly' && t.day_of_month === -1 ? '（月末）' : ''}</td>
          <td>${esc(t.start_date)}</td><td>${esc(t.end_date || '')}</td>
          <td>${t.status === 'active' ? '启用' : '<span class="amber">暂停</span>'}</td>
          <td>${esc(t.next_date || '—')}</td>
          <td class="num">${t.generated_count}</td>
          <td>
            <button class="btn small" data-preview="${t.id}">预览日期</button>
            <button class="btn small" data-gen="${t.id}">生成</button>
            <button class="btn small" data-toggle="${t.id}" data-status="${t.status}">${t.status === 'active' ? '暂停' : '恢复'}</button>
            <button class="btn small" data-records="${t.id}">生成记录</button>
          </td>
        </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无模板</td></tr>'}
      </table></div>
    </div>`;

  document.getElementById('r-add').onclick = async () => {
    const pl = await get('/api/voucher?status=posted&limit=100');
    openModal('新建周期性凭证模板', `
      <div class="form-grid">
        <label>模板名称</label><input id="m-name">
        <label>从已有凭证复制分录（可选）</label><select id="m-src"><option value="">（手工分录请在保存后编辑）</option>${pl.vouchers.map((v) => `<option value="${v.id}">${esc(v.display_no || '')} ${esc(v.summary || '')}</option>`).join('')}</select>
        <label>开始日期</label><input type="date" id="m-start">
        <label>频率</label><select id="m-freq"><option value="monthly">每月</option><option value="daily">每日</option><option value="weekly">每周</option><option value="yearly">每年</option></select>
        <label>重复间隔</label><input type="number" id="m-interval" value="1" min="1">
        <label>每月几号（-1=月末）</label><input type="number" id="m-dom" value="-1">
        <label>结束日期（可选）</label><input type="date" id="m-end">
        <label>次数上限（可选）</label><input type="number" id="m-max">
      </div>
      <div class="toolbar mt"><button class="btn primary" id="m-ok">创建</button></div>`);
    document.getElementById('m-ok').onclick = async () => {
      try {
        const body = { name: val('m-name'), start_date: val('m-start'), frequency: val('m-freq'), interval_count: Number(val('m-interval')) || 1, day_of_month: Number(val('m-dom')) === -1 ? -1 : Number(val('m-dom')), end_date: val('m-end') || null, max_count: val('m-max') ? Number(val('m-max')) : null, source_voucher_id: val('m-src') ? Number(val('m-src')) : null };
        await post('/api/recurring', body);
        closeModal(); toast('模板已创建'); renderRecurring(el);
      } catch (e) { alert(e.message); }
    };
  };
  document.getElementById('r-gen').onclick = async () => {
    try { const r = await post('/api/recurring/generate', {}); toast('生成完成：' + (r.results || []).filter((x) => x.status === 'generated').length + ' 张'); renderRecurring(el); } catch (e) { alert(e.message); }
  };
  document.getElementById('r-export').onclick = () => openExportDialog('recurring_generations', {});
  el.querySelectorAll('[data-preview]').forEach((b) => b.onclick = async () => {
    const r = await post(`/api/recurring/${b.dataset.preview}/preview`, { count: 3 });
    alert('后续 3 次计划日期：\n' + (r.dates || []).join('\n'));
  });
  el.querySelectorAll('[data-gen]').forEach((b) => b.onclick = async () => {
    try { await post('/api/recurring/generate', { template_id: Number(b.dataset.gen) }); toast('生成完成'); renderRecurring(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    try { await post(`/api/recurring/${b.dataset.toggle}/toggle`); toast('已' + (b.dataset.status === 'active' ? '暂停' : '恢复')); renderRecurring(el); } catch (e) { alert(e.message); }
  });
  el.querySelectorAll('[data-records]').forEach((b) => b.onclick = async () => {
    const g = await get(`/api/recurring/${b.dataset.records}/generations`);
    openModal('生成记录', `<div class="tbl-wrap"><table><tr><th>计划日期</th><th>状态</th><th>凭证</th><th>说明</th></tr>
      ${g.generations.map((x) => `<tr><td>${esc(x.scheduled_date)}</td><td>${esc(x.status)}</td><td>${x.voucher_id ? `#${x.voucher_id}` : ''}</td><td>${esc(x.error || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">暂无记录</td></tr>'}
    </table></div>`);
  });
}

function auxConfigLabel(auxConfig) {
  let list = [];
  try { list = JSON.parse(auxConfig || '[]'); } catch { list = []; }
  if (!Array.isArray(list) || !list.length) return '';
  const typeLabel = { party: '往来单位', employee: '员工', department: '部门', project: '项目' };
  return list.map((x) => {
    let label = typeLabel[x.type] || x.type;
    if (x.type === 'party' && x.role === 'customer') label = '客户';
    if (x.type === 'party' && x.role === 'supplier') label = '供应商';
    if (x.required) label += '（必填）';
    return label;
  }).join('、');
}

// 把操作明细的 JSON 详情格式化为可读文本
function formatDetail(detail) {
  if (!detail) return '';
  let obj = null;
  try { obj = JSON.parse(detail); } catch { obj = null; }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const labels = { period: '期间', date: '日期', voucher_date: '会计日期', lines: '分录数', status: '状态', voucher_no: '凭证号', reason: '原因', count: '数量', from: '来源', name: '名称', lock_date: '锁定日', file_name: '文件名', created: '生成数' };
    return Object.entries(obj).map(([k, v]) => {
      if (v === null || v === undefined || v === '') return null;
      const label = labels[k] || k;
      const val = typeof v === 'object' ? JSON.stringify(v) : v;
      return `${label}=${val}`;
    }).filter(Boolean).join('；');
  }
  return String(detail);
}

function companyId() {
  return localStorage.getItem('companyId') || '';
}
function val(id) { return document.getElementById(id).value; }

// ============ 通用导出弹窗 ============
async function downloadExport(reportType, filters, format, templateId) {
  const params = new URLSearchParams();
  params.set('report_type', reportType);
  params.set('format', format);
  for (const [k, v] of Object.entries(filters || {})) {
    if (v === undefined || v === null || v === '') continue;
    params.set(k, Array.isArray(v) ? v.join(',') : v);
  }
  if (templateId) params.set('template_id', templateId);
  const res = await fetch('/api/export/file?' + params.toString(), {
    headers: { Authorization: 'Bearer ' + getToken(), 'X-Company-Id': getCompanyId() },
  });
  if (!res.ok) { const t = await res.text(); alert('导出失败：' + t); return; }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const m = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const filename = m ? decodeURIComponent(m[1]) : ('export.' + format);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(a.href);
}

const EXPORT_FILTER_LABELS = { status: '状态', customer_id: '客户', date_from: '起始日期', date_to: '截止日期', keyword: '关键词', receipt_type: '类型', as_of: '截止日期', period: '期间', account_id: '科目', bank_account_id: '银行账户', version: '版本', from_period: '起始期间', year: '年度' };
const EXPORT_STATUS_LABELS = { draft: '草稿', submitted: '已提交', sent: '已发出', accepted: '已接受', rejected: '已拒绝', closed: '已关闭', confirmed: '已确认', partial_paid: '部分收款', paid: '已结清', voided: '已作废' };
const EXPORT_RECEIPT_LABELS = { receipt: '收款', advance: '预收', refund: '退款' };

function friendlyFilters(filters) {
  const parts = [];
  for (const [k, v] of Object.entries(filters || {})) {
    if (v === undefined || v === null || v === '') continue;
    const label = EXPORT_FILTER_LABELS[k] || k;
    let val = Array.isArray(v) ? v.join(',') : String(v);
    if (k === 'status') val = EXPORT_STATUS_LABELS[v] || v;
    if (k === 'receipt_type') val = EXPORT_RECEIPT_LABELS[v] || v;
    parts.push(`${label}：${val}`);
  }
  return parts.join(' · ') || '全部';
}

export async function openExportDialog(reportType, filters) {
  const tpl = await get(`/api/export/templates?report_type=${reportType}`);
  const templates = tpl.templates || [];
  let currentTemplateId = tpl.default_id || null;
  let currentConfig = null;
  let allColumns = [];
  const defTpl = templates.find((t) => t.id === currentTemplateId);
  if (defTpl) currentConfig = defTpl.config;
  const scopeLabel = (s) => s === 'system' ? '系统' : (s === 'company' ? '账套' : '个人');
  const filterText = friendlyFilters(filters);

  openModal('导出 · ' + (tpl.label || ''), `
    <div class="form-row">
      <div style="flex:2"><label class="muted">模板</label>
        <select id="m-tpl">${templates.map((t) => `<option value="${t.id}" ${t.id === currentTemplateId ? 'selected' : ''}>${esc(t.name)}${t.is_default ? '（默认）' : ''} · ${scopeLabel(t.scope)}</option>`).join('')}</select>
      </div>
      <div style="flex:1"><label class="muted">数据范围</label><span class="muted" id="m-filter-range">${esc(filterText)}</span></div>
    </div>
    <div class="tbl-wrap mt" id="m-preview" style="max-height:50vh;overflow:auto"><span class="muted">加载中…</span></div>
    <div class="toolbar mt">
      <button class="btn" id="m-cols">列设置</button>
      <label style="margin-left:8px"><input type="checkbox" id="m-hidezero" ${currentConfig?.hide_zero ? 'checked' : ''}> 隐藏零余额行</label>
      <span class="spacer"></span>
      <button class="btn primary" id="m-xlsx">导出 XLSX</button>
      <button class="btn" id="m-csv">导出 CSV</button>
      <button class="btn" id="m-print">打印 / PDF</button>
      <button class="btn" id="m-saveas">另存为模板</button>
      <button class="btn" id="m-rename">重命名</button>
      <button class="btn" id="m-default">设为默认</button>
      <button class="btn" id="m-del">删除模板</button>
    </div>`);

  const previewBox = document.getElementById('m-preview');
  async function renderPreview() {
    try {
      const p = await post('/api/export/preview', { report_type: reportType, ...(filters || {}), config: currentConfig });
      allColumns = p.all_columns || p.columns || [];
      const cell = (c, v) => {
        if (v === null || v === undefined || v === '') return '<td></td>';
        return `<td class="${c.type === 'amount' ? 'num' : ''}">${c.type === 'amount' ? fmt(v) : esc(v)}</td>`;
      };
      previewBox.innerHTML = `<table><tr>${p.columns.map((c) => `<th>${esc(c.title)}</th>`).join('')}</tr>
        ${p.rows.map((r) => `<tr>${p.columns.map((c) => cell(c, r[c.key])).join('')}</tr>`).join('')}</table>
        <p class="muted">共 ${p.rows.length} 行</p>`;
      const rangeEl = document.getElementById('m-filter-range');
      if (rangeEl) rangeEl.textContent = `${filterText} · 共 ${p.rows.length} 行`;
    } catch (e) { previewBox.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
  }
  await renderPreview();
  document.getElementById('m-tpl').onchange = () => {
    currentTemplateId = Number(document.getElementById('m-tpl').value);
    const t = templates.find((x) => x.id === currentTemplateId);
    currentConfig = t ? t.config : null;
    renderPreview();
  };
  document.getElementById('m-xlsx').onclick = () => downloadExport(reportType, filters, 'xlsx', currentTemplateId);
  document.getElementById('m-csv').onclick = () => downloadExport(reportType, filters, 'csv', currentTemplateId);
  document.getElementById('m-print').onclick = () => {
    const w = window.open('', '_blank');
    if (!w) { alert('浏览器拦截了弹窗，请允许后重试'); return; }
    w.document.write(`<html><head><meta charset="utf-8"><title>${esc(tpl.label || '导出')}</title><style>body{font-family:SimSun,serif;font-size:12px;margin:20px}h2{text-align:center}table{border-collapse:collapse;width:100%;margin-top:8px}th,td{border:1px solid #333;padding:4px 6px}th{background:#f0f0f0}.num{text-align:right}</style></head><body><h2>${esc(tpl.label || '')}</h2>${previewBox.innerHTML}<script>window.onload=function(){window.print()}<\/script></body></html>`);
    w.document.close();
  };
  // 列设置（显隐/顺序/标题/宽度）
  document.getElementById('m-hidezero').onchange = () => {
    currentConfig = { ...(currentConfig || {}), hide_zero: document.getElementById('m-hidezero').checked };
    renderPreview();
  };
  document.getElementById('m-cols').onclick = () => {
    const curCols = (currentConfig && Array.isArray(currentConfig.columns) && currentConfig.columns.length)
      ? currentConfig.columns.map((c) => ({ ...c }))
      : allColumns.map((c) => ({ key: c.key, title: c.title, visible: true, width: c.width || 0 }));
    for (const c of allColumns) if (!curCols.some((x) => x.key === c.key)) curCols.push({ key: c.key, title: c.title, visible: true, width: 0 });
    const render = () => {
      document.getElementById('m-collist').innerHTML = curCols.map((c, i) => `<div class="col-row" data-i="${i}" style="display:flex;gap:6px;align-items:center;margin-bottom:4px">
        <input type="checkbox" class="cc-vis" title="显示" ${c.visible !== false ? 'checked' : ''}>
        <input class="cc-title" value="${esc(c.title)}" style="flex:2">
        <input class="cc-width" type="number" min="0" step="1" value="${c.width || 0}" style="width:64px" title="列宽(0=自动)">
        <button class="btn small cc-up" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="btn small cc-down" ${i === curCols.length - 1 ? 'disabled' : ''}>↓</button>
      </div>`).join('');
      document.querySelectorAll('#m-collist .col-row').forEach((row) => {
        const i = Number(row.dataset.i);
        row.querySelector('.cc-vis').onchange = () => { curCols[i].visible = row.querySelector('.cc-vis').checked; };
        row.querySelector('.cc-title').oninput = () => { curCols[i].title = row.querySelector('.cc-title').value; };
        row.querySelector('.cc-width').oninput = () => { curCols[i].width = Number(row.querySelector('.cc-width').value) || 0; };
        row.querySelector('.cc-up').onclick = () => { if (i > 0) { [curCols[i - 1], curCols[i]] = [curCols[i], curCols[i - 1]]; render(); } };
        row.querySelector('.cc-down').onclick = () => { if (i < curCols.length - 1) { [curCols[i], curCols[i + 1]] = [curCols[i + 1], curCols[i]]; render(); } };
      });
    };
    openModal('列设置 · ' + (tpl.label || ''), `<div class="toolbar"><button class="btn primary" id="m-cols-apply">应用并预览</button><span class="muted">勾选显示、改标题/列宽、↑↓调顺序；需「另存为模板」才持久化。</span></div><div id="m-collist" style="margin-top:8px;max-height:50vh;overflow:auto"></div>`);
    render();
    document.getElementById('m-cols-apply').onclick = () => {
      currentConfig = { ...(currentConfig || {}), columns: curCols };
      closeModal(); renderPreview();
    };
  };
  // 另存为模板
  document.getElementById('m-saveas').onclick = async () => {
    const name = prompt('模板名称：');
    if (!name || !name.trim()) return;
    try {
      await post('/api/export/templates', { report_type: reportType, name: name.trim(), scope: 'personal', config: currentConfig });
      closeModal(); toast('已另存为模板：' + name.trim());
      openExportDialog(reportType, filters);
    } catch (e) { alert(e.message); }
  };
  // 重命名
  document.getElementById('m-rename').onclick = async () => {
    const t = templates.find((x) => x.id === currentTemplateId);
    if (!t || t.scope === 'system') { alert('系统模板不可重命名'); return; }
    const name = prompt('新名称：', t.name);
    if (!name || !name.trim() || name.trim() === t.name) return;
    try { await put(`/api/export/templates/${currentTemplateId}`, { name: name.trim() }); toast('已重命名'); closeModal(); openExportDialog(reportType, filters); } catch (e) { alert(e.message); }
  };
  // 设为默认
  document.getElementById('m-default').onclick = async () => {
    try { await post(`/api/export/templates/${currentTemplateId}/default`); toast('已设为默认'); closeModal(); openExportDialog(reportType, filters); } catch (e) { alert(e.message); }
  };
  // 删除模板
  document.getElementById('m-del').onclick = async () => {
    const t = templates.find((x) => x.id === currentTemplateId);
    if (!t || t.scope === 'system') { alert('系统模板不可删除'); return; }
    if (!confirm(`确认删除模板「${t.name}」？`)) return;
    try { await del(`/api/export/templates/${currentTemplateId}`); toast('已删除'); closeModal(); openExportDialog(reportType, filters); } catch (e) { alert(e.message); }
  };
}

// ============ 记账凭证打印（A4 单张 / A4 上下两张） ============
function voucherAuxLabel(l) {
  return [l.party_name, l.employee_name, l.department_name, l.project_name].filter(Boolean).join('/');
}

async function printVouchers(ids, layout = 'single') {
  if (!ids || !ids.length) { alert('请选择凭证'); return; }
  const comp = await get(`/api/company/${companyId()}`).catch(() => null);
  const bookName = comp?.company?.book_name || comp?.company?.name || '';
  const data = await Promise.all(ids.map((id) => get(`/api/voucher/${id}`).catch(() => null)));
  const items = data.filter(Boolean);
  if (!items.length) { alert('无凭证数据'); return; }

  const MAX_LINES = 12; // 每页最多分录行数（超出分续页）
  const sheet = (d) => {
    const v = d.voucher, lines = d.lines;
    const totalDebit = lines.reduce((s, l) => s + (l.direction === 'debit' ? l.amount : 0), 0);
    const totalCredit = lines.reduce((s, l) => s + (l.direction === 'credit' ? l.amount : 0), 0);
    const badge = v.status === 'voided' ? '<div class="v-badge red">作废</div>' : (v.status === 'draft' ? '<div class="v-badge amber">草稿</div>' : '');
    const chunks = [];
    for (let i = 0; i < lines.length; i += MAX_LINES) chunks.push(lines.slice(i, i + MAX_LINES));
    if (!chunks.length) chunks.push([]);
    return chunks.map((chunk, ci) => {
      const total = chunks.length;
      const isLast = ci === total - 1;
      const pageMark = total > 1 ? `<span class="v-sub">（${ci === 0 ? `1/${total}` : `续页 ${ci + 1}/${total}`}）</span>` : '';
      return `<div class="v-sheet">${badge}
        <div class="v-title">记 账 凭 证${pageMark}</div>
        <div class="v-company">${esc(bookName)}</div>
        <div class="v-meta"><span>日期：${esc(v.voucher_date || '')}</span><span>凭证字号：${esc(v.display_no || '')}</span><span>附件：${v.attach_count || 0} 张</span></div>
        <table class="v-table"><thead><tr><th style="width:26%">摘要</th><th style="width:30%">科目</th><th style="width:20%">辅助项</th><th class="num" style="width:12%">借方金额</th><th class="num" style="width:12%">贷方金额</th></tr></thead>
        <tbody>${chunk.map((l) => `<tr><td>${esc(l.item_no || l.summary || '')}</td><td>${esc(l.account_code || '')} ${esc(l.account_name || '')}</td><td>${esc(voucherAuxLabel(l))}</td><td class="num">${l.direction === 'debit' ? fmt(l.amount) : ''}</td><td class="num">${l.direction === 'credit' ? fmt(l.amount) : ''}</td></tr>`).join('')}</tbody>
        ${isLast ? `<tfoot><tr><th>合计</th><th></th><th></th><th class="num">${fmt(totalDebit)}</th><th class="num">${fmt(totalCredit)}</th></tr></tfoot>` : ''}</table>
        ${isLast ? `<div class="v-sign"><span>制单：${esc(v.created_name || '')}</span><span>审核：${esc(v.approved_name || '')}</span><span>记账：${esc(v.posted_name || '')}</span></div>` : ''}
        ${isLast && v.link_display_no ? `<div class="v-link">关联原凭证：${esc(v.link_display_no)} ${esc(v.link_summary || '')}</div>` : ''}
      </div>`;
    }).join('');
  };

  const body = layout === 'two'
    ? (() => { let h = ''; for (let i = 0; i < items.length; i += 2) { h += `<div class="v-page-two">${sheet(items[i])}${items[i + 1] ? sheet(items[i + 1]) : '<div class="v-sheet v-empty"></div>'}</div>`; } return h; })()
    : items.map((d) => `<div class="v-page-one">${sheet(d)}</div>`).join('');

  const w = window.open('', '_blank');
  if (!w) { alert('浏览器拦截了弹窗，请允许后重试'); return; }
  w.document.write(`<html><head><meta charset="utf-8"><title>记账凭证打印</title><style>
    body{font-family:SimSun,'宋体',serif;font-size:13px;margin:10px;color:#000}
    .v-sheet{border:1px solid #000;padding:10px 12px;position:relative}
    .v-title{text-align:center;font-size:16px;font-weight:bold;letter-spacing:4px}
    .v-sub{font-size:11px;font-weight:normal;letter-spacing:0}
    .v-company{text-align:center;font-size:13px;margin:2px 0 8px}
    .v-meta{display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px}
    .v-table{width:100%;border-collapse:collapse}
    thead{display:table-header-group}
    .v-table th,.v-table td{border:1px solid #000;padding:4px 6px;text-align:left;font-size:12px}
    .v-table th{text-align:center;background:#f0f0f0}
    .v-table .num{text-align:right;font-variant-numeric:tabular-nums}
    .v-sign{display:flex;justify-content:space-between;margin-top:10px;font-size:12px}
    .v-link{margin-top:4px;font-size:11px}
    .v-badge{position:absolute;top:4px;right:6px;font-size:12px;padding:2px 10px;border:2px solid;transform:rotate(-12deg);font-weight:bold}
    .v-badge.red{color:red;border-color:red}.v-badge.amber{color:#b8860b;border-color:#b8860b}
    .v-page-one{page-break-after:always}.v-page-one:last-child{page-break-after:auto}
    .v-page-two{display:flex;flex-direction:column;gap:10px;page-break-after:always;height:270mm}
    .v-page-two:last-child{page-break-after:auto}
    .v-page-two .v-sheet{flex:1}.v-empty{border-style:dashed;border-color:#999}
  </style></head><body>${body}<script>window.onload=function(){window.print()}<\/script></body></html>`);
  w.document.close();
}

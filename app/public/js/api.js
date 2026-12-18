// js/api.js — API 客户端
let token = localStorage.getItem('token') || '';
let companyId = localStorage.getItem('companyId') || '';

export function setToken(t) { token = t; if (t) localStorage.setItem('token', t); else localStorage.removeItem('token'); }
export function setCompanyId(id) { companyId = String(id); localStorage.setItem('companyId', companyId); }
export function getCompanyId() { return companyId; }
export function getToken() { return token; }

export async function api(method, path, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  if (companyId && !opts.noCompany) headers['X-Company-Id'] = companyId;
  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) data = await res.json();
  else data = await res.text();
  if (res.status === 401 && !opts.skipAuth) {
    setToken('');
    location.hash = '#/login';
    throw new Error('未登录或会话已过期');
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || ('请求失败 ' + res.status);
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const get = (p, o) => api('GET', p, undefined, o);
export const post = (p, b, o) => api('POST', p, b, o);
export const put = (p, b, o) => api('PUT', p, b, o);
export const del = (p, b, o) => api('DELETE', p, b, o);

export function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, 2600);
}

export function fmt(n) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  const v = Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function statusLabel(s) {
  return { draft: '草稿', submitted: '已提交', approved: '已审核', posted: '已记账', void: '已作废' }[s] || s;
}

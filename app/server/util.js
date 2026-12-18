// server/util.js — 通用工具
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function ok(res, data = {}) {
  json(res, 200, { ok: true, ...data });
}

export function fail(res, status, message, extra = {}) {
  json(res, status, { ok: false, error: message, ...extra });
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 50 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

export function parseQuery(url) {
  const q = {};
  const idx = url.indexOf('?');
  if (idx < 0) return q;
  const qs = url.slice(idx + 1);
  for (const part of qs.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const k = eq < 0 ? part : part.slice(0, eq);
    const v = eq < 0 ? '' : part.slice(eq + 1);
    q[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
  }
  return q;
}

// ============ 日期与期间 ============
export function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 会计期间 YYYY-MM 从日期取
export function periodOf(dateStr) {
  if (!dateStr) return '';
  return dateStr.slice(0, 7);
}

// 判断日期是否属于某期间
export function inPeriod(dateStr, period) {
  return periodOf(dateStr) === period;
}

// 期间加减月
export function addMonths(period, delta) {
  const [y, m] = period.split('-').map(Number);
  const total = y * 12 + (m - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

export function prevPeriod(period) { return addMonths(period, -1); }
export function nextPeriod(period) { return addMonths(period, 1); }

// 月末日期
export function monthEnd(period) {
  const [y, m] = period.split('-').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
}

// 判断月末日期
export function isMonthEnd(dateStr) {
  return dateStr === monthEnd(periodOf(dateStr));
}

// 金额按分四舍五入
export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function fmtMoney(n) {
  const v = round2(n);
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ============ 密码 ============
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const test = scryptSync(String(password), salt, 64);
  const target = Buffer.from(hash, 'hex');
  if (test.length !== target.length) return false;
  return timingSafeEqual(test, target);
}

export function sha256(data) {
  return createHash('sha256').update(String(data)).digest('hex');
}

// 深拷贝
export function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// 校验是否为合法期间字符串 YYYY-MM
export function isValidPeriod(p) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(p || '');
}

// 校验日期 YYYY-MM-DD
export function isValidDate(d) {
  return /^\d{4}-\d{2}-\d{2}$/.test(d || '');
}

// server/index.js — HTTP 服务器、路由、静态文件
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb } from './db.js';
import { getSession, createSession, destroySession, getCaps, ensureDefaultUsers } from './auth.js';
import { json, fail, readBody, parseQuery, HttpError } from './util.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = join(__dirname, '..');
const PUBLIC_DIR = join(APP_ROOT, 'public');

export { HttpError };

// ============ 路由 ============
function matchPath(pattern, path) {
  const pp = pattern.split('/').filter(Boolean);
  const sp = path.split('/').filter(Boolean);
  if (pp.length !== sp.length) return null;
  const params = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(sp[i]);
    else if (pp[i] !== sp[i]) return null;
  }
  return params;
}

class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler) {
    this.routes.push({ method, pattern, handler });
  }
  get(p, h) { this.add('GET', p, h); }
  post(p, h) { this.add('POST', p, h); }
  put(p, h) { this.add('PUT', p, h); }
  delete(p, h) { this.add('DELETE', p, h); }
  match(method, path) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const params = matchPath(r.pattern, path);
      if (params) return { ...r, params };
    }
    return null;
  }
}

// ============ 静态文件 ============
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  let p = normalize(pathname).replace(/^([/\\])+/, '');
  if (p === '' || p === '/') p = 'index.html';
  const full = join(PUBLIC_DIR, p);
  if (!full.startsWith(PUBLIC_DIR)) return fail(res, 403, '禁止访问');
  if (!existsSync(full)) return fail(res, 404, '未找到');
  try {
    const st = await stat(full);
    if (st.isDirectory()) return fail(res, 403, '禁止访问目录');
    const data = await readFile(full);
    const ext = extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch (e) {
    fail(res, 500, '读取文件失败');
  }
}

// ============ 构建应用 ============
export async function buildApp() {
  const db = getDb();
  ensureDefaultUsers(db);

  const router = new Router();

  // 认证相关（无需登录）
  router.post('/api/auth/login', async (ctx) => {
    const { username, password } = ctx.body || {};
    if (!username || !password) throw new HttpError(400, '请输入用户名和密码');
    const user = db.prepare('SELECT * FROM user WHERE username=?').get(String(username));
    if (!user) throw new HttpError(401, '用户名或密码错误');
    const { verifyPassword } = await import('./util.js');
    if (!verifyPassword(password, user.password_hash)) throw new HttpError(401, '用户名或密码错误');
    if (user.status !== 'active') throw new HttpError(403, '账号已停用');
    const token = createSession(user.id);
    const companies = db.prepare(
      `SELECT c.* FROM company c JOIN user_company uc ON uc.company_id=c.id WHERE uc.user_id=? ORDER BY c.id`
    ).all(user.id);
    return {
      token,
      user: { id: user.id, username: user.username, name: user.name, role: user.role },
      companies: companies.map((c) => ({ id: c.id, name: c.name, book_name: c.book_name, status: c.status })),
    };
  });

  router.post('/api/auth/logout', async (ctx) => {
    destroySession(ctx.token);
    return {};
  });

  router.get('/api/auth/me', async (ctx) => {
    const user = db.prepare('SELECT id, username, name, role, status FROM user WHERE id=?').get(ctx.user.id);
    return { user };
  });

  // 当前账套下的能力
  router.get('/api/auth/caps', async (ctx) => {
    const caps = getCaps(db, ctx.user, ctx.companyId);
    return { caps: [...caps], role: ctx.user.role };
  });

  // 注册各业务模块
  const modules = [
    './modules/company.js',
    './modules/account.js',
    './modules/auxiliary.js',
    './modules/voucher.js',
    './modules/ledger.js',
    './modules/settlement.js',
    './modules/bank.js',
    './modules/close.js',
    './modules/report.js',
    './modules/budget.js',
    './modules/import.js',
    './modules/backup.js',
    './modules/attachment.js',
    './modules/business.js',
    './modules/users.js',
    './modules/lock.js',
    './modules/tax.js',
    './modules/recurring.js',
    './modules/setup.js',
    './modules/export.js',
    './modules/sale.js',
    './modules/purchase.js',
    './modules/warehouse.js',
    './modules/assistant.js',
  ];
  for (const m of modules) {
    const mod = await import(m);
    if (mod.register) mod.register(router);
  }
  // 导出模板系统种子
  const { ensureSystemTemplates } = await import('./modules/export.js');
  ensureSystemTemplates(db);

  return { db, router };
}

async function handleRequest(db, router, req, res) {
  const method = req.method || 'GET';
  const url = req.url || '/';
  const pathname = url.split('?')[0];

  // 静态文件
  if (method === 'GET' && !pathname.startsWith('/api/')) {
    return serveStatic(req, res, pathname);
  }

  const route = router.match(method, pathname);
  if (!route) return fail(res, 404, `未找到接口 ${method} ${pathname}`);

  const query = parseQuery(url);
  let body = {};
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    try {
      body = await readBody(req);
    } catch (e) {
      return fail(res, 400, e.message);
    }
  }

  // 认证（除 login 外）
  let user = null;
  if (pathname !== '/api/auth/login') {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '') || '';
    const session = getSession(token);
    if (!session) return fail(res, 401, '未登录或会话已过期');
    user = db.prepare('SELECT * FROM user WHERE id=?').get(session.userId);
    if (!user || user.status !== 'active') return fail(res, 403, '账号不可用');
  }

  const ctx = {
    req, res, db, user, query, body, params: route.params,
    token: req.headers['authorization']?.replace(/^Bearer\s+/i, '') || '',
    // 当前账套（由请求头 X-Company-Id 指定）
    get companyId() {
      const raw = req.headers['x-company-id'] || body.companyId || query.companyId;
      return raw ? Number(raw) : null;
    },
    // 加载并校验账套访问权限
    loadCompany() {
      const cid = this.companyId;
      if (!cid) throw new HttpError(400, '请先选择账套');
      const company = db.prepare('SELECT * FROM company WHERE id=?').get(cid);
      if (!company) throw new HttpError(404, '账套不存在');
      const hasAccess = db.prepare('SELECT 1 FROM user_company WHERE user_id=? AND company_id=?').get(user.id, cid);
      if (!hasAccess) throw new HttpError(403, '无该账套访问权限');
      return company;
    },
    caps() {
      return getCaps(db, user, this.companyId);
    },
    audit(action, entity, entityId, detail) {
      db.prepare('INSERT INTO audit_log(company_id, user_id, username, action, entity, entity_id, detail) VALUES(?,?,?,?,?,?,?)')
        .run(this.companyId, user?.id, user?.name, action, entity, entityId, detail ? JSON.stringify(detail) : null);
    },
  };

  try {
    const result = await route.handler(ctx);
    if (result !== undefined && !res.writableEnded) {
      json(res, 200, { ok: true, ...result });
    }
  } catch (e) {
    if (res.writableEnded) return;
    if (e instanceof HttpError) {
      fail(res, e.status, e.message, e.extra);
    } else {
      console.error('[ERROR]', pathname, e);
      fail(res, 500, '服务器内部错误：' + (e.message || ''));
    }
  }
}

export async function startServer(port = 8787) {
  const { db, router } = await buildApp();
  const server = createServer((req, res) => {
    handleRequest(db, router, req, res).catch((e) => {
      console.error('[FATAL]', e);
      if (!res.writableEnded) fail(res, 500, '服务器错误');
    });
  });
  server.listen(port, () => {
    console.log('');
    console.log('======================================================');
    console.log('  智慧财管系统 V1.0 已启动');
    console.log(`  请在浏览器打开:  http://127.0.0.1:${port}`);
    console.log('  默认账号（首次登录后请修改密码）:');
    console.log('    财务负责人  赵敏  admin / admin123');
    console.log('    记账会计    王宁  wangning / wang123');
    console.log('    出纳        李欣  lixin / li123');
    console.log('    公司负责人  陈立  chenli / chen123');
    console.log('    软件维护    周工  zhougong / zhou123');
    console.log('======================================================');
    console.log('');
  });
  return server;
}

// 直接运行时启动
import { fileURLToPath as _ftu } from 'node:url';
import { resolve as _resolve } from 'node:path';
if (process.argv[1] && _resolve(process.argv[1]) === _ftu(import.meta.url)) {
  const port = Number(process.env.PORT || 8787);
  startServer(port);
}

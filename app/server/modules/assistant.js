// server/modules/assistant.js — 内嵌智能助手（DeepSeek function calling，读 + 写草稿）
// 铁律：助手以当前登录用户身份、复用现有 /api 接口执行操作，绝不直接写库、绝不绕过权限与审计。
import { HttpError } from '../util.js';
import { ROLE_LABELS } from '../auth.js';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dirname, '..', 'llm.config.json');

// 配置优先级：环境变量 > 配置文件 > 默认值
function loadConfig() {
  let cfg = {};
  if (existsSync(CONFIG_PATH)) {
    try { cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) || {}; } catch { /* 忽略配置损坏 */ }
  }
  return {
    apiKey: process.env.DEEPSEEK_API_KEY || cfg.apiKey || '',
    baseUrl: process.env.DEEPSEEK_BASE_URL || cfg.baseUrl || 'https://api.deepseek.com',
    model: process.env.DEEPSEEK_MODEL || cfg.model || 'deepseek-chat',
  };
}

function buildSystemPrompt(user) {
  const role = ROLE_LABELS[user?.role] || user?.role || '未知';
  return `你是「财务记账系统」的内置智能助手，通过调用工具查询或操作系统数据。下方是你**可用**的工具清单（已按当前用户权限过滤）。

【当前登录用户】姓名：${user?.name || '未知'}；角色：${role}

【最重要规则】如果用户让你执行某个操作（例如：新建/录入/制单凭证、作废/修改凭证、新建/作废采购订单、新建/作废销售报价等），但下方工具清单里没有对应工具，说明你无该权限，你必须只输出「抱歉，您无该权限」这八个字，不得输出任何其它文字。

其它规则：
1. 涉及具体对象（供应商、客户、物料、科目、往来单位、税率）时，先用查询工具拿到 id 或编码。
2. 只能操作「草稿」状态单据；不得修改/删除/记账已审核或已记账数据；凭证作废仅限未记账凭证。
3. 新建凭证借贷必须平衡；金额保留两位小数。
4. 回答简洁中文，直接给结论；涉及编号/金额要准确。
5. 当前账套已由系统带出。
6. 用户询问“我是谁”“当前用户是谁”时，依据【当前登录用户】回答姓名与角色。`;
}

// 工具清单（OpenAI function calling 格式）
const TOOLS = [
  { type: 'function', function: { name: 'query_accounts', description: '查询当前账套的会计科目列表（含科目编码、名称、类别、方向）。', parameters: { type: 'object', properties: {}, required: [] } } },
  { type: 'function', function: { name: 'query_trial_balance', description: '查询某会计期间的科目余额表/试算平衡（期初、本期发生、期末余额）。', parameters: { type: 'object', properties: { period: { type: 'string', description: '会计期间，格式 YYYY-MM，例如 2026-01' } }, required: ['period'] } } },
  { type: 'function', function: { name: 'query_vouchers', description: '查询凭证列表（含凭证 id、状态、日期、摘要），可按状态/期间/关键词筛选。用于获取凭证 id 以便修改或作废。', parameters: { type: 'object', properties: { status: { type: 'string', description: '凭证状态：draft(草稿)/submitted(已提交)/approved(已审核)/posted(已记账)/void(作废)，可选' }, period_from: { type: 'string', description: '起始期间 YYYY-MM，可选' }, period_to: { type: 'string', description: '结束期间 YYYY-MM，可选' }, keyword: { type: 'string', description: '摘要或凭证号关键词，可选' }, limit: { type: 'integer', description: '最多返回条数，可选' } }, required: [] } } },
  { type: 'function', function: { name: 'query_parties', description: '查询往来单位（客户与供应商）列表，含名称、编码、客户/供应商标识。用于获取 supplier_id/customer_id/party_code。', parameters: { type: 'object', properties: {}, required: [] } } },
  { type: 'function', function: { name: 'query_receivable_aging', description: '查询往来账龄（应收/应付余额及账龄分布）。', parameters: { type: 'object', properties: { account_code: { type: 'string', description: '往来科目编码：1122=应收账款，2202=应付账款' }, as_of: { type: 'string', description: '截止日期 YYYY-MM-DD，可选，默认今天' } }, required: ['account_code'] } } },
  { type: 'function', function: { name: 'query_sale_orders', description: '查询销售订单列表，可按状态筛选。', parameters: { type: 'object', properties: { status: { type: 'string', description: '订单状态，可选' } }, required: [] } } },
  { type: 'function', function: { name: 'query_purchase_orders', description: '查询采购订单列表，可按状态筛选。', parameters: { type: 'object', properties: { status: { type: 'string', description: '订单状态，可选' } }, required: [] } } },
  { type: 'function', function: { name: 'query_stock', description: '查询仓库实时库存结存（含仓库名、物料编码/名称/单位、结存数量）。', parameters: { type: 'object', properties: { warehouse_id: { type: 'integer', description: '仓库 id，可选；不传则查全部' } }, required: [] } } },
  { type: 'function', function: { name: 'query_bank_accounts', description: '查询银行账户列表（含账户名、账号、期初余额）。', parameters: { type: 'object', properties: {}, required: [] } } },
  { type: 'function', function: { name: 'create_purchase_order', description: '新建一张采购订单【草稿】（不入账、不产生凭证）。需先查询供应商和物料拿到 supplier_id / item_id。', parameters: { type: 'object', properties: { supplier_id: { type: 'integer', description: '供应商 id' }, order_date: { type: 'string', description: '下单日期 YYYY-MM-DD' }, delivery_date: { type: 'string', description: '约定交付日 YYYY-MM-DD，可选' }, tax_included: { type: 'boolean', description: '是否含税价，默认 false' }, project_id: { type: 'integer', description: '项目 id，可选' }, items: { type: 'array', description: '明细行', items: { type: 'object', properties: { item_id: { type: 'integer', description: '物料 id' }, quantity: { type: 'number', description: '数量' }, unit_price: { type: 'number', description: '单价（含税/未税取决于 tax_included）' }, tax_rate_id: { type: 'integer', description: '税率 id，可选' } }, required: ['item_id', 'quantity', 'unit_price'] } } }, required: ['supplier_id', 'order_date', 'items'] } } },
  { type: 'function', function: { name: 'create_sale_quote', description: '新建一张销售报价单【草稿】（不送财务）。需先查询客户和商品拿到 customer_id / item_id。', parameters: { type: 'object', properties: { customer_id: { type: 'integer', description: '客户 id' }, quote_date: { type: 'string', description: '报价日期 YYYY-MM-DD' }, valid_until: { type: 'string', description: '有效期至 YYYY-MM-DD' }, tax_included: { type: 'boolean', description: '是否含税价，默认 false' }, project_id: { type: 'integer', description: '项目 id，可选' }, items: { type: 'array', description: '明细行', items: { type: 'object', properties: { item_id: { type: 'integer', description: '商品 id' }, quantity: { type: 'number', description: '数量' }, unit_price: { type: 'number', description: '单价' }, tax_rate_id: { type: 'integer', description: '税率 id，可选' } }, required: ['item_id', 'quantity', 'unit_price'] } } }, required: ['customer_id', 'quote_date', 'valid_until', 'items'] } } },
  { type: 'function', function: { name: 'create_draft_voucher', description: '新增一张【草稿】记账凭证（不入账）。借贷金额必须平衡；需先查询科目/往来单位拿到 account_code。', parameters: { type: 'object', properties: { voucher_date: { type: 'string', description: '会计日期 YYYY-MM-DD' }, summary: { type: 'string', description: '凭证摘要' }, lines: { type: 'array', description: '分录行', items: { type: 'object', properties: { account_code: { type: 'string', description: '科目编码，如 100201' }, direction: { type: 'string', description: 'debit=借方 / credit=贷方' }, amount: { type: 'number', description: '金额（正数）' }, summary: { type: 'string', description: '分录摘要，可选' }, party_code: { type: 'string', description: '往来单位编码，可选' }, project_code: { type: 'string', description: '项目编码，可选' } }, required: ['account_code', 'direction', 'amount'] } } }, required: ['voucher_date', 'lines'] } } },
  { type: 'function', function: { name: 'modify_voucher_draft', description: '修改一张草稿/已退回的记账凭证（摘要、日期、分录）。需先通过 query_vouchers 拿到 voucher_id。', parameters: { type: 'object', properties: { voucher_id: { type: 'integer', description: '凭证 id' }, summary: { type: 'string', description: '新摘要，可选' }, voucher_date: { type: 'string', description: '新会计日期 YYYY-MM-DD，可选' }, lines: { type: 'array', description: '新分录行（覆盖原分录），可选', items: { type: 'object', properties: { account_code: { type: 'string', description: '科目编码' }, direction: { type: 'string', description: 'debit/credit' }, amount: { type: 'number', description: '金额' }, summary: { type: 'string', description: '分录摘要，可选' } }, required: ['account_code', 'direction', 'amount'] } } }, required: ['voucher_id'] } } },
  { type: 'function', function: { name: 'void_voucher_draft', description: '作废一张未记账的凭证（草稿/已提交/已审核）。需先通过 query_vouchers 拿到 voucher_id。', parameters: { type: 'object', properties: { voucher_id: { type: 'integer', description: '凭证 id' }, reason: { type: 'string', description: '作废原因，可选' } }, required: ['voucher_id'] } } },
  { type: 'function', function: { name: 'modify_purchase_order', description: '修改一张草稿采购订单（供应商、交付日、明细等；下单日期不可改）。需先通过 query_purchase_orders 拿到订单 id。', parameters: { type: 'object', properties: { order_id: { type: 'integer', description: '采购订单 id' }, supplier_id: { type: 'integer', description: '新供应商 id，可选' }, delivery_date: { type: 'string', description: '新约定交付日 YYYY-MM-DD，可选' }, tax_included: { type: 'boolean', description: '是否含税价，可选' }, items: { type: 'array', description: '新明细行（覆盖原明细），可选', items: { type: 'object', properties: { item_id: { type: 'integer', description: '物料 id' }, quantity: { type: 'number', description: '数量' }, unit_price: { type: 'number', description: '单价' }, tax_rate_id: { type: 'integer', description: '税率 id，可选' } }, required: ['item_id', 'quantity', 'unit_price'] } } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'void_purchase_order', description: '作废一张草稿采购订单。需先通过 query_purchase_orders 拿到订单 id。', parameters: { type: 'object', properties: { order_id: { type: 'integer', description: '采购订单 id' } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'modify_sale_quote', description: '修改一张草稿销售报价（客户、有效期、明细等）。需先查询报价拿到 quote_id。', parameters: { type: 'object', properties: { quote_id: { type: 'integer', description: '报价单 id' }, customer_id: { type: 'integer', description: '新客户 id，可选' }, quote_date: { type: 'string', description: '报价日期，可选' }, valid_until: { type: 'string', description: '有效期至，可选' }, tax_included: { type: 'boolean', description: '是否含税价，可选' }, items: { type: 'array', description: '新明细行，可选', items: { type: 'object', properties: { item_id: { type: 'integer', description: '商品 id' }, quantity: { type: 'number', description: '数量' }, unit_price: { type: 'number', description: '单价' }, tax_rate_id: { type: 'integer', description: '税率 id，可选' } }, required: ['item_id', 'quantity', 'unit_price'] } } }, required: ['quote_id'] } } },
  { type: 'function', function: { name: 'void_sale_quote', description: '作废一张草稿销售报价（置为已关闭）。需先查询报价拿到 quote_id。', parameters: { type: 'object', properties: { quote_id: { type: 'integer', description: '报价单 id' } }, required: ['quote_id'] } } },
  { type: 'function', function: { name: 'query_bank_reconciliation', description: '查询银行余额调节表（账面余额 vs 对账单余额及未达项）。需先通过 query_bank_accounts 拿到 bank_account_id。', parameters: { type: 'object', properties: { bank_account_id: { type: 'integer', description: '银行账户 id' } }, required: ['bank_account_id'] } } },
  { type: 'function', function: { name: 'query_cashflow', description: '查询某期间现金流量表（经营/投资/筹资净额及期末现金）。', parameters: { type: 'object', properties: { period: { type: 'string', description: '会计期间 YYYY-MM' } }, required: ['period'] } } },
];

// 工具名 -> 现有 HTTP 接口映射（复用权限/校验/审计）
// 工具名 -> 现有 HTTP 接口映射（复用权限/校验/审计）
// cap：该工具所需能力；null 表示仅需账套访问权限
const HANDLERS = {
  query_accounts: { method: 'GET', path: '/api/account', cap: null },
  query_trial_balance: { method: 'GET', path: '/api/ledger/trial-balance', cap: 'view' },
  query_vouchers: { method: 'GET', path: '/api/voucher', cap: 'view' },
  query_parties: { method: 'GET', path: '/api/aux/party', cap: null },
  query_receivable_aging: { method: 'GET', path: '/api/settlement/aging', cap: 'view' },
  query_sale_orders: { method: 'GET', path: '/api/sale/orders', cap: 'sale_view' },
  query_purchase_orders: { method: 'GET', path: '/api/purchase/orders', cap: 'purchase_view' },
  query_stock: { method: 'GET', path: '/api/warehouse/stock', cap: 'warehouse_view' },
  query_bank_accounts: { method: 'GET', path: '/api/bank/accounts', cap: 'view' },
  query_bank_reconciliation: { method: 'GET', path: '/api/bank/reconciliation', cap: 'view' },
  query_cashflow: { method: 'GET', path: '/api/report/cashflow', cap: 'view_report' },
  create_purchase_order: { method: 'POST', path: '/api/purchase/orders', cap: 'purchase_order', write: true },
  create_sale_quote: { method: 'POST', path: '/api/sale/quotes', cap: 'sale_quote', write: true },
  create_draft_voucher: { method: 'POST', path: '/api/voucher', cap: 'voucher_create', write: true },
  modify_voucher_draft: { method: 'PUT', path: (a) => '/api/voucher/' + a.voucher_id, cap: 'voucher_create', write: true },
  void_voucher_draft: { method: 'POST', path: (a) => '/api/voucher/' + a.voucher_id + '/void', cap: 'voucher_void', write: true },
  modify_purchase_order: { method: 'PUT', path: (a) => '/api/purchase/orders/' + a.order_id, cap: 'purchase_order', write: true },
  void_purchase_order: { method: 'POST', path: (a) => '/api/purchase/orders/' + a.order_id + '/void', cap: 'purchase_order', write: true },
  modify_sale_quote: { method: 'PUT', path: (a) => '/api/sale/quotes/' + a.quote_id, cap: 'sale_quote', write: true },
  void_sale_quote: { method: 'POST', path: (a) => '/api/sale/quotes/' + a.quote_id + '/void', cap: 'sale_quote', write: true },
};

// 编码 -> id 解析（让助手可用科目编码/往来编码，而非内部 id）
function accountIdByCode(db, companyId, code) {
  if (code === undefined || code === null || code === '') return null;
  return db.prepare('SELECT id FROM account WHERE company_id=? AND code=?').get(companyId, String(code).trim())?.id ?? null;
}
function auxIdByCode(db, companyId, table, code) {
  if (code === undefined || code === null || code === '') return null;
  return db.prepare(`SELECT id FROM ${table} WHERE company_id=? AND code=?`).get(companyId, String(code).trim())?.id ?? null;
}

// 工具参数预处理：编码 -> id；路径工具的参数提取
function prepareArgs(ctx, name, args) {
  if (name === 'query_receivable_aging') {
    if (!args.account_id && args.account_code) args.account_id = accountIdByCode(ctx.db, ctx.companyId, args.account_code);
    if (!args.account_id) throw new HttpError(400, '未找到往来科目，请使用 1122（应收）或 2202（应付）');
    delete args.account_code;
  }
  if (name === 'create_draft_voucher' || name === 'modify_voucher_draft') {
    for (const line of args.lines || []) {
      if (line.account_code && !line.account_id) line.account_id = accountIdByCode(ctx.db, ctx.companyId, line.account_code);
      if (!line.account_id) throw new HttpError(400, '分录科目编码无效：' + line.account_code);
      if (line.party_code && !line.aux_party_id) line.aux_party_id = auxIdByCode(ctx.db, ctx.companyId, 'party', line.party_code);
      if (line.project_code && !line.aux_project_id) line.aux_project_id = auxIdByCode(ctx.db, ctx.companyId, 'project', line.project_code);
      delete line.account_code; delete line.party_code; delete line.project_code;
    }
  }
  return args;
}

async function callDeepseek(messages, tools) {
  const cfg = loadConfig();
  if (!cfg.apiKey) throw new HttpError(500, '未配置大模型 API Key（请设置环境变量 DEEPSEEK_API_KEY 或填写 server/llm.config.json）');
  const res = await fetch(cfg.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
    body: JSON.stringify({ model: cfg.model, messages, tools, tool_choice: 'auto', temperature: 0 }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new HttpError(502, '模型调用失败（' + res.status + '）：' + text.slice(0, 200));
  }
  return res.json();
}

function baseUrl(ctx) {
  const host = ctx.req?.headers?.host || ('127.0.0.1:' + (process.env.PORT || 8787));
  return 'http://' + host;
}

// 执行一次工具调用：转发到现有 HTTP 接口（携带当前用户 token + 账套）
async function executeTool(ctx, name, args) {
  const h = HANDLERS[name];
  if (!h) throw new HttpError(400, '未知工具 ' + name);
  args = prepareArgs(ctx, name, args || {});
  const path = typeof h.path === 'function' ? h.path(args) : h.path;
  const qs = h.method === 'GET' ? new URLSearchParams(Object.entries(args).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, String(v)])).toString() : '';
  const url = baseUrl(ctx) + path + (qs ? '?' + qs : '');
  const res = await fetch(url, {
    method: h.method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + (ctx.token || ''),
      'X-Company-Id': String(ctx.companyId ?? ''),
    },
    body: h.method === 'GET' ? undefined : JSON.stringify(args),
  });
  const data = await res.json().catch(() => ({ error: '响应不是 JSON' }));
  if (!res.ok) {
    if (res.status === 403) throw new HttpError(403, '抱歉，您无该权限');
    throw new HttpError(400, '工具 ' + name + ' 执行失败：' + (data.error || data.message || res.status));
  }
  return data;
}

// 会话历史：存数据库，按「账套 + 用户」隔离，保留最近 2 周
const RETENTION_DAYS = 14;
function loadHistory(db, companyId, userId) {
  return db.prepare(
    `SELECT role, content FROM assistant_conversation WHERE company_id=? AND user_id=? AND created_at >= datetime('now','-14 days','localtime') ORDER BY id LIMIT 40`
  ).all(companyId, userId);
}
function appendHistory(db, companyId, userId, userContent, assistantContent) {
  const ins = db.prepare('INSERT INTO assistant_conversation(company_id, user_id, role, content) VALUES(?,?,?,?)');
  ins.run(companyId, userId, 'user', userContent);
  ins.run(companyId, userId, 'assistant', assistantContent);
  // 顺带清理超过保留期（2 周）的旧记录
  db.prepare(`DELETE FROM assistant_conversation WHERE company_id=? AND user_id=? AND created_at < datetime('now','-14 days','localtime')`).run(companyId, userId);
}
function clearHistory(db, companyId, userId) {
  db.prepare('DELETE FROM assistant_conversation WHERE company_id=? AND user_id=?').run(companyId, userId);
}

async function chat(ctx) {
  const b = ctx.body || {};
  const userMsg = String(b.message || '').trim();
  if (!userMsg) throw new HttpError(400, '请输入要询问的内容');

  // 该用户在当前账套的历史（数据库按用户隔离，保留最近 2 周）
  const history = loadHistory(ctx.db, ctx.companyId, ctx.user.id);
  // 按当前用户能力过滤工具（角色权限分配：只下发有权使用的工具）
  const caps = ctx.caps();
  const tools = TOOLS.filter((t) => {
    const h = HANDLERS[t.function.name];
    return !h || !h.cap || caps.has(h.cap);
  });
  const messages = [
    { role: 'system', content: buildSystemPrompt(ctx.user) },
    ...history,
    { role: 'user', content: userMsg },
  ];
  const steps = [];

  for (let i = 0; i < 8; i++) {
    const resp = await callDeepseek(messages, tools);
    const msg = resp.choices?.[0]?.message;
    if (!msg) throw new HttpError(502, '模型未返回内容');
    if (!msg.tool_calls || !msg.tool_calls.length) {
      const answer = msg.content || '（无回答）';
      appendHistory(ctx.db, ctx.companyId, ctx.user.id, userMsg, answer);
      return { answer, steps };
    }
    // 写操作确认拦截：本批含写工具且未确认时，返回待确认，不执行
    const writeOps = [];
    for (const tc of msg.tool_calls) {
      const h = HANDLERS[tc.function?.name];
      if (h && h.write) {
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
        writeOps.push({ tool: tc.function.name, args });
      }
    }
    if (writeOps.length && b.confirm !== true) {
      return { needs_confirm: true, write_ops: writeOps, steps };
    }
    messages.push(msg);
    for (const tc of msg.tool_calls) {
      const name = tc.function?.name;
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* 忽略参数解析失败 */ }
      steps.push({ tool: name, args });
      let result;
      try {
        result = await executeTool(ctx, name, args);
      } catch (e) {
        result = { error: e.message || String(e) };
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
    }
  }
  const answer = '助手未能完成本次请求，请换一种问法。';
  appendHistory(key, userMsg, answer);
  return { answer, steps };
}

export function register(router) {
  router.post('/api/assistant/chat', async (ctx) => {
    ctx.loadCompany(); // 校验登录与账套访问权限
    return chat(ctx);
  });
  // 清空当前用户当前账套的对话
  router.post('/api/assistant/clear', (ctx) => {
    ctx.loadCompany();
    clearHistory(ctx.db, ctx.companyId, ctx.user.id);
    return { cleared: true };
  });
  // 读取当前用户当前账套的历史（登录后恢复自己的对话）
  router.get('/api/assistant/history', (ctx) => {
    ctx.loadCompany();
    return { history: loadHistory(ctx.db, ctx.companyId, ctx.user.id) };
  });
}

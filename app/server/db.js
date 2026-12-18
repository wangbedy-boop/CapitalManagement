// server/db.js — SQLite 连接与 schema
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = join(__dirname, '..');
export const DATA_DIR = join(APP_ROOT, 'data');
export const ATTACH_DIR = join(DATA_DIR, 'attachments');
export const BACKUP_DIR = join(DATA_DIR, 'backups');
export const DB_PATH = join(DATA_DIR, 'finance.sqlite');

export function ensureDirs() {
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(ATTACH_DIR, { recursive: true });
  mkdirSync(BACKUP_DIR, { recursive: true });
}

export function openDb(path = DB_PATH) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

const SCHEMA = `
-- ============ 账套 / 公司 ============
CREATE TABLE IF NOT EXISTS company (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                -- 公司全称
  short_name TEXT,                   -- 简称
  credit_code TEXT,                  -- 统一社会信用代码
  book_name TEXT NOT NULL,           -- 账套名称
  main_business TEXT,                -- 主营业务
  company_type TEXT,                 -- 公司类型
  standard TEXT DEFAULT '企业会计准则',
  vat_status TEXT,                   -- 一般纳税人 / 小规模纳税人
  currency TEXT DEFAULT 'CNY',
  enabled_date TEXT,                 -- 启用日期 YYYY-MM-DD
  original_cutoff_date TEXT,         -- 原账截止日期
  voucher_prefix TEXT DEFAULT '记',  -- 默认凭证字
  voucher_scheme TEXT DEFAULT 'general',  -- general(记) / triple(收付转) / five(现收现付银收银付转)
  status TEXT DEFAULT 'draft',       -- draft / enabled / disabled
  enabled_by INTEGER,
  enabled_at TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);

-- ============ 用户 ============
CREATE TABLE IF NOT EXISTS user (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,                -- admin / accountant / cashier / viewer / maintainer
  status TEXT DEFAULT 'active',      -- active / disabled
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);

-- 用户-账套权限
CREATE TABLE IF NOT EXISTS user_company (
  user_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL,
  permissions TEXT NOT NULL DEFAULT '{}',   -- JSON
  PRIMARY KEY (user_id, company_id)
);

-- ============ 科目 ============
CREATE TABLE IF NOT EXISTS account (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id INTEGER,
  level INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL,            -- 资产/负债/所有者权益/成本/损益
  direction TEXT NOT NULL,           -- debit/credit（默认余额方向）
  is_leaf INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  aux_config TEXT DEFAULT '[]',      -- JSON [{type,role,required}]
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT,
  UNIQUE(company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_account_company ON account(company_id);

-- ============ 辅助资料 ============
CREATE TABLE IF NOT EXISTS party (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_customer INTEGER NOT NULL DEFAULT 0,
  is_supplier INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'active',
  contact TEXT,
  credit_limit REAL,                 -- 信用额度
  payment_term_days INTEGER,         -- 默认付款账期（天）
  salesperson_id INTEGER,            -- 归属销售员（employee.id）
  tax_no TEXT,                       -- 纳税人识别号
  address TEXT,                      -- 地址
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, code)
);

CREATE TABLE IF NOT EXISTS department (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, code)
);

CREATE TABLE IF NOT EXISTS employee (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  department_id INTEGER,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, code)
);

CREATE TABLE IF NOT EXISTS project (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, code)
);

-- ============ 期初余额 ============
CREATE TABLE IF NOT EXISTS opening_balance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'total',  -- total(科目总账余额) / detail(辅助明细)
  debit_amount REAL NOT NULL DEFAULT 0,
  credit_amount REAL NOT NULL DEFAULT 0,
  aux_party_id INTEGER,
  aux_employee_id INTEGER,
  aux_department_id INTEGER,
  aux_project_id INTEGER,
  item_no TEXT,                      -- 事项/单号
  occur_date TEXT,
  due_date TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_opening_company ON opening_balance(company_id);

-- 年初余额（年中启用时单独记录；年初启用时与启用期初相同）
CREATE TABLE IF NOT EXISTS year_opening_balance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  debit_amount REAL NOT NULL DEFAULT 0,
  credit_amount REAL NOT NULL DEFAULT 0,
  UNIQUE(company_id, account_id)
);

-- 启用前各期发生额（年中启用，用于计算本年累计）
CREATE TABLE IF NOT EXISTS prior_movement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  debit_amount REAL NOT NULL DEFAULT 0,
  credit_amount REAL NOT NULL DEFAULT 0,
  UNIQUE(company_id, account_id, period)
);

-- ============ 凭证 ============
CREATE TABLE IF NOT EXISTS voucher (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  period TEXT NOT NULL,              -- YYYY-MM
  voucher_no INTEGER,                -- 记字连续编号（记账时确定）
  voucher_type TEXT DEFAULT '记',
  voucher_date TEXT NOT NULL,        -- 会计日期 YYYY-MM-DD
  business_date TEXT,                -- 原始业务发生日
  summary TEXT,
  attach_count INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',  -- draft/submitted/approved/posted/void
  is_red INTEGER DEFAULT 0,
  correction_of INTEGER,             -- 更正关联原凭证
  reverse_of INTEGER,                -- 冲销关联原凭证
  temp_no TEXT,                      -- 草稿临时标识（记账前使用）
  created_by INTEGER,
  submitted_by INTEGER,
  approved_by INTEGER,
  posted_by INTEGER,
  voided_by INTEGER,
  submitted_at TEXT,
  approved_at TEXT,
  posted_at TEXT,
  voided_at TEXT,
  reject_reason TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_voucher_company ON voucher(company_id, status);
CREATE INDEX IF NOT EXISTS idx_voucher_period ON voucher(company_id, period);
-- 已记账凭证的正式编号唯一（账套+期间+类别+序号），防重号
CREATE UNIQUE INDEX IF NOT EXISTS idx_voucher_no_unique ON voucher(company_id, period, voucher_type, voucher_no) WHERE status='posted';

CREATE TABLE IF NOT EXISTS voucher_line (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  direction TEXT NOT NULL,           -- debit/credit
  account_id INTEGER NOT NULL,
  amount REAL NOT NULL,              -- 正数；红字用负数
  summary TEXT,
  aux_party_id INTEGER,
  aux_employee_id INTEGER,
  aux_department_id INTEGER,
  aux_project_id INTEGER,
  item_no TEXT,
  occur_date TEXT,
  due_date TEXT,
  cash_flow_type TEXT,               -- 现金流分类（manual 分配）
  settlement_note TEXT,
  tax_rate_id INTEGER,               -- 税率档案 id（快照来源）
  tax_rate_name TEXT,                -- 税率名称快照
  tax_rate REAL,                     -- 税率快照（如 0.10）
  tax_base_amount REAL,              -- 未税金额
  tax_amount REAL,                   -- 税额
  bank_account_id INTEGER,           -- 银行账户档案 id（银行存款分录识别具体账户）
  UNIQUE(voucher_id, line_no)
);
CREATE INDEX IF NOT EXISTS idx_vl_voucher ON voucher_line(voucher_id);
CREATE INDEX IF NOT EXISTS idx_vl_account ON voucher_line(account_id);

-- ============ 附件 ============
CREATE TABLE IF NOT EXISTS attachment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  voucher_id INTEGER,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER,
  file_type TEXT,
  is_supplement INTEGER DEFAULT 0,
  supplement_by INTEGER,
  supplement_at TEXT,
  note TEXT,
  uploaded_by INTEGER,
  uploaded_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============ 会计期间 ============
CREATE TABLE IF NOT EXISTS accounting_period (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  period TEXT NOT NULL,              -- YYYY-MM
  status TEXT DEFAULT 'open',        -- open / closed
  closed_by INTEGER,
  closed_at TEXT,
  reopened_by INTEGER,
  reopened_at TEXT,
  close_note TEXT,
  UNIQUE(company_id, period)
);

-- ============ 往来核销 ============
CREATE TABLE IF NOT EXISTS settlement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  party_id INTEGER,
  employee_id INTEGER,
  project_id INTEGER,
  item_no TEXT,
  src_type TEXT NOT NULL,            -- opening / voucher_line
  src_id INTEGER NOT NULL,
  pay_type TEXT NOT NULL,            -- opening / voucher_line
  pay_id INTEGER NOT NULL,
  amount REAL NOT NULL,              -- 核销金额（正数）
  settle_date TEXT NOT NULL,
  note TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  reversed INTEGER DEFAULT 0,
  reversed_by INTEGER,
  reversed_at TEXT,
  reversal_of INTEGER
);
CREATE INDEX IF NOT EXISTS idx_settle_company ON settlement(company_id, account_id);

-- ============ 银行账户与对账 ============
CREATE TABLE IF NOT EXISTS bank_account (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,        -- 对应会计科目（银行存款-基本户等）
  name TEXT NOT NULL,                 -- 账户简称
  account_no TEXT,                    -- 银行账号（文本，保留前导零）
  account_holder TEXT,                -- 户名
  bank_name TEXT,                     -- 开户银行
  branch_name TEXT,                   -- 支行
  currency TEXT DEFAULT 'CNY',        -- 币种
  remark TEXT,                        -- 备注
  opening_book_balance REAL DEFAULT 0,
  opening_statement_balance REAL DEFAULT 0,
  last_reconcile_date TEXT,
  status TEXT DEFAULT 'active',
  created_by INTEGER,
  updated_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS bank_statement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  bank_account_id INTEGER NOT NULL,
  statement_no TEXT NOT NULL,
  statement_date TEXT NOT NULL,
  amount REAL NOT NULL,              -- 收正付负
  summary TEXT,
  matched_status TEXT DEFAULT 'unmatched',
  source_voucher_line_id INTEGER,    -- 来源凭证行（从凭证生成流水时用于幂等/追溯）
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, bank_account_id, statement_no)
);

CREATE TABLE IF NOT EXISTS bank_match (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  bank_statement_id INTEGER NOT NULL,
  voucher_line_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  matched_by INTEGER,
  matched_at TEXT DEFAULT (datetime('now','localtime')),
  note TEXT
);

-- ============ 预算 ============
CREATE TABLE IF NOT EXISTS budget (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  version TEXT NOT NULL,
  period TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  department_id INTEGER,
  project_id INTEGER,
  amount REAL NOT NULL,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, version, period, account_id, department_id, project_id)
);

-- ============ 周期性凭证模板 ============
CREATE TABLE IF NOT EXISTS voucher_template (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  summary TEXT,
  start_date TEXT NOT NULL,          -- 开始日期 YYYY-MM-DD
  frequency TEXT NOT NULL DEFAULT 'monthly',  -- daily / weekly / monthly / yearly
  interval_count INTEGER NOT NULL DEFAULT 1,  -- 重复间隔（每 N 个周期一次）
  day_of_month INTEGER,              -- 月频率：几号（-1 表示月末）
  day_of_week INTEGER,               -- 周频率：星期几（0=周日）
  end_date TEXT,                     -- 可选结束日期
  max_count INTEGER,                 -- 可选次数上限
  status TEXT NOT NULL DEFAULT 'active',  -- active / paused
  lines TEXT NOT NULL DEFAULT '[]',  -- JSON 分录（含科目/辅助/金额/税率快照）
  last_generated_date TEXT,          -- 上次生成的计划日期
  generated_count INTEGER DEFAULT 0,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_template_company ON voucher_template(company_id, status);

-- 周期性凭证生成记录（幂等：账套+模板+计划日期唯一）
CREATE TABLE IF NOT EXISTS recurring_generation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  template_id INTEGER NOT NULL,
  scheduled_date TEXT NOT NULL,      -- 计划日期
  voucher_id INTEGER,                -- 生成的凭证
  status TEXT NOT NULL DEFAULT 'pending',  -- pending / generated / failed / skipped
  error TEXT,                        -- 失败原因
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, template_id, scheduled_date)
);

-- ============ 交易锁定（按日期锁账） ============
CREATE TABLE IF NOT EXISTS transaction_lock (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  lock_date TEXT NOT NULL,           -- 锁定截止日期（含当天）
  reason TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id)
);

-- 受控解锁（局部例外，可撤销）
CREATE TABLE IF NOT EXISTS transaction_unlock (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  unlock_from TEXT NOT NULL,
  unlock_to TEXT NOT NULL,
  reason TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  revoked INTEGER DEFAULT 0,
  revoked_by INTEGER,
  revoked_at TEXT
);

-- ============ 税率档案 ============
CREATE TABLE IF NOT EXISTS tax_rate (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  rate REAL NOT NULL,                -- 税率（0.10 = 10%）
  status TEXT DEFAULT 'active',
  effective_date TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, name)
);

-- ============ 业务来源（后续模块接入入口，第一版） ============
CREATE TABLE IF NOT EXISTS business_source (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  module TEXT,
  biz_no TEXT,
  biz_detail TEXT,
  voucher_id INTEGER,
  status TEXT DEFAULT 'received',    -- received/pending/returned/posted/corrected/voided
  payload TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============ 报表版本 ============
CREATE TABLE IF NOT EXISTS report_version (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  report_type TEXT NOT NULL,
  period TEXT,
  version_no INTEGER DEFAULT 1,
  content TEXT,
  generated_by INTEGER,
  generated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============ 导出模板 ============
-- scope: 'system' 系统模板(company_id=NULL, owner_id=NULL) | 'company' 账套共享(company_id!=NULL, owner_id=NULL) | 'personal' 个人(company_id!=NULL, owner_id!=NULL)
CREATE TABLE IF NOT EXISTS export_template (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER,                 -- NULL=系统级
  owner_id INTEGER,                   -- NULL=共享；非空=个人
  report_type TEXT NOT NULL,
  name TEXT NOT NULL,
  is_default INTEGER DEFAULT 0,
  config TEXT NOT NULL DEFAULT '{}',  -- 列显隐/顺序/标题/宽度/金额格式/分组/小计/排序/打印布局
  created_by INTEGER,
  updated_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_export_template_rt ON export_template(report_type);

-- ============ 审计日志 ============
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER,
  user_id INTEGER,
  username TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  detail TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_log(company_id, created_at);

-- ============ 现金盘点 ============
CREATE TABLE IF NOT EXISTS cash_count (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  count_date TEXT NOT NULL,
  account_id INTEGER NOT NULL,       -- 库存现金科目
  book_amount REAL,
  actual_amount REAL,
  difference REAL,
  counted_by TEXT,
  reviewed_by TEXT,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============ 备份记录 ============
CREATE TABLE IF NOT EXISTS backup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  kind TEXT DEFAULT 'manual',        -- manual / daily / pre_close / pre_upgrade
  result TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- ============ 销售模块（商品/报价/订单/交付/结算/红字/收款/周期） ============
-- 账套级销售默认科目映射
CREATE TABLE IF NOT EXISTS sale_account_mapping (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  ar_account_id INTEGER,              -- 默认应收账款科目（如 1122）
  advance_account_id INTEGER,         -- 默认合同负债/预收账款科目
  income_account_id INTEGER,          -- 默认主营业务收入科目（如 6001）
  vat_output_account_id INTEGER,      -- 增值税销项税额科目
  pending_vat_account_id INTEGER,     -- 待转销项税额科目（可选）
  customer_refund_account_id INTEGER, -- 客户待退款科目（如 2241）
  updated_by INTEGER,
  updated_at TEXT,
  UNIQUE(company_id)
);

-- 商品与服务目录
CREATE TABLE IF NOT EXISTS sale_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  item_type TEXT NOT NULL DEFAULT 'service',  -- service / goods / fee
  spec TEXT,
  unit TEXT,
  default_price REAL DEFAULT 0,
  price_tax_included INTEGER DEFAULT 0,       -- 0/1
  default_tax_rate_id INTEGER,
  default_income_account_id INTEGER,
  status TEXT DEFAULT 'active',               -- active / disabled
  remark TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_sale_item_company ON sale_item(company_id, status);

-- 销售报价单（仅业务过程记录，不送财务）
CREATE TABLE IF NOT EXISTS sale_quote (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  quote_no TEXT NOT NULL,
  customer_id INTEGER,
  project_id INTEGER,
  department_id INTEGER,
  salesperson_id INTEGER,
  quote_date TEXT,
  valid_until TEXT,
  tax_included INTEGER DEFAULT 0,
  untaxed_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  discount_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'draft',                -- draft/submitted/sent/accepted/rejected/expired/closed
  items TEXT DEFAULT '[]',
  remark TEXT,
  submitted_by INTEGER,
  approved_by INTEGER,
  approved_at TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, quote_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_quote_company ON sale_quote(company_id, status);

-- 销售订单
CREATE TABLE IF NOT EXISTS sale_order (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  order_no TEXT NOT NULL,
  quote_id INTEGER,
  customer_id INTEGER,
  project_id INTEGER,
  department_id INTEGER,
  salesperson_id INTEGER,
  contract_no TEXT,
  payment_terms TEXT,
  order_date TEXT,
  delivery_date TEXT,
  tax_included INTEGER DEFAULT 0,
  untaxed_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'draft',                -- draft/confirmed/partial_delivered/delivered/closed/voided
  items TEXT DEFAULT '[]',
  remark TEXT,
  submitted_by INTEGER,
  confirmed_by INTEGER,
  confirmed_at TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, order_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_order_company ON sale_order(company_id, status);

-- 交付/验收单
CREATE TABLE IF NOT EXISTS sale_delivery (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  order_id INTEGER,
  delivery_no TEXT NOT NULL,
  delivery_date TEXT,
  delivery_type TEXT,                         -- service_accept / goods_ship
  quantity REAL DEFAULT 0,
  amount REAL DEFAULT 0,
  accepted INTEGER DEFAULT 0,
  tracking_no TEXT,
  items TEXT DEFAULT '[]',
  remark TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, delivery_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_delivery_company ON sale_delivery(company_id, order_id);

-- 销售结算单（核心入账单据）
CREATE TABLE IF NOT EXISTS sale_invoice (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  invoice_no TEXT NOT NULL,
  order_id INTEGER,
  delivery_id INTEGER,
  customer_id INTEGER,
  project_id INTEGER,
  department_id INTEGER,
  salesperson_id INTEGER,
  invoice_date TEXT,
  voucher_date TEXT,
  due_date TEXT,
  item_no TEXT,
  tax_included INTEGER DEFAULT 0,
  untaxed_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  is_opening INTEGER DEFAULT 0,               -- 1=期初补录，禁推财务
  opening_balance_id INTEGER,
  tax_invoice_no TEXT,
  tax_invoice_date TEXT,
  tax_invoice_verified INTEGER DEFAULT 0,
  status TEXT DEFAULT 'draft',                -- draft/confirmed/partial_paid/paid/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  items TEXT DEFAULT '[]',
  remark TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, invoice_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_invoice_company ON sale_invoice(company_id, status);
CREATE INDEX IF NOT EXISTS idx_sale_invoice_voucher ON sale_invoice(voucher_id);

-- 销售退货/折让单（红字）
CREATE TABLE IF NOT EXISTS sale_credit_note (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  credit_no TEXT NOT NULL,
  orig_invoice_id INTEGER,
  orig_voucher_id INTEGER,
  customer_id INTEGER,
  project_id INTEGER,
  department_id INTEGER,
  credit_type TEXT,                           -- return / allowance
  handle_mode TEXT,                           -- offset_ar / refund
  credit_date TEXT,
  voucher_date TEXT,
  untaxed_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'draft',                -- draft/approved/pushed/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  items TEXT DEFAULT '[]',
  reason TEXT,
  approved_by INTEGER,
  approved_at TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, credit_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_credit_company ON sale_credit_note(company_id, status);

-- 销售收款/预收/退款单
CREATE TABLE IF NOT EXISTS sale_receipt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  receipt_no TEXT NOT NULL,
  customer_id INTEGER,
  order_id INTEGER,
  bank_account_id INTEGER,                    -- 必填，区分具体账户
  receipt_type TEXT DEFAULT 'receipt',        -- receipt / advance / refund
  receipt_date TEXT,
  amount REAL DEFAULT 0,
  unallocated_amount REAL DEFAULT 0,
  bank_ref_no TEXT,
  allocations TEXT DEFAULT '[]',
  status TEXT DEFAULT 'draft',                -- draft/confirmed/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  remark TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, receipt_no)
);
CREATE INDEX IF NOT EXISTS idx_sale_receipt_company ON sale_receipt(company_id, status);

-- 周期性销售模板（对齐 voucher_template）
CREATE TABLE IF NOT EXISTS sale_recurring_template (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  customer_id INTEGER,
  project_id INTEGER,
  summary TEXT,
  start_date TEXT NOT NULL,
  frequency TEXT NOT NULL DEFAULT 'monthly',  -- daily / weekly / monthly / yearly
  interval_count INTEGER NOT NULL DEFAULT 1,
  day_of_month INTEGER,                       -- 月频率：几号（-1 月末）
  day_of_week INTEGER,
  end_date TEXT,
  max_count INTEGER,
  status TEXT NOT NULL DEFAULT 'active',      -- active / paused
  items TEXT NOT NULL DEFAULT '[]',           -- JSON 明细（含商品/单价/税率快照）
  last_generated_date TEXT,
  generated_count INTEGER DEFAULT 0,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sale_template_company ON sale_recurring_template(company_id, status);

-- 周期性销售生成记录（幂等：账套+模板+计划日期唯一）
CREATE TABLE IF NOT EXISTS sale_recurring_generation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  template_id INTEGER NOT NULL,
  scheduled_date TEXT NOT NULL,
  invoice_id INTEGER,                         -- 生成的销售结算单
  status TEXT NOT NULL DEFAULT 'pending',     -- pending / generated / failed / skipped
  error TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(company_id, template_id, scheduled_date)
);

-- 智能助手对话历史（按账套+用户隔离；保留最近 2 周）
CREATE TABLE IF NOT EXISTS assistant_conversation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,              -- user / assistant
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_assistant_conv ON assistant_conversation(company_id, user_id, id);
`;

// ============ 采购与仓库模块建表（追加至 SCHEMA 之后统一建表；migrate() 内复用做幂等平滑迁移） ============
const PURCHASE_WAREHOUSE_SCHEMA = `
-- ============ 采购与仓库模块 ============
-- 1. 仓库档案
CREATE TABLE IF NOT EXISTS warehouse (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT DEFAULT '',
  manager_id INTEGER,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, code)
);

-- 2. 采购物料档案（首版独立，预留后续合并主数据）
CREATE TABLE IF NOT EXISTS purchase_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  spec TEXT DEFAULT '',
  unit TEXT DEFAULT '个',
  item_type TEXT DEFAULT 'inventory', -- inventory/material/consumable/service
  item_group TEXT DEFAULT '',
  is_stock_item INTEGER DEFAULT 1,
  default_warehouse_id INTEGER,
  default_purchase_price REAL DEFAULT 0,
  default_tax_rate_id INTEGER,
  default_cost_account_id INTEGER,
  min_stock REAL DEFAULT 0,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, code)
);

-- 3. 采购科目映射配置（每账套一条）
CREATE TABLE IF NOT EXISTS purchase_config (
  company_id INTEGER PRIMARY KEY,
  payable_account_id INTEGER,
  prepaid_account_id INTEGER,
  input_tax_account_id INTEGER,
  default_cost_account_id INTEGER,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 4. 采购订单
CREATE TABLE IF NOT EXISTS purchase_order (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  order_no TEXT NOT NULL,
  supplier_id INTEGER NOT NULL,
  project_id INTEGER,
  department_id INTEGER,
  order_date TEXT NOT NULL,
  delivery_date TEXT,
  tax_included INTEGER DEFAULT 0,
  untaxed REAL DEFAULT 0,
  tax REAL DEFAULT 0,
  total REAL DEFAULT 0,
  status TEXT DEFAULT 'draft', -- draft/submitted/confirmed/partial_received/received/closed/voided
  items TEXT NOT NULL DEFAULT '[]',
  remark TEXT DEFAULT '',
  created_by INTEGER,
  submitted_by INTEGER,
  confirmed_by INTEGER,
  confirmed_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, order_no)
);

-- 5. 收货与验收单
CREATE TABLE IF NOT EXISTS purchase_receipt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  receipt_no TEXT NOT NULL,
  order_id INTEGER,
  invoice_id INTEGER,
  supplier_id INTEGER NOT NULL,
  warehouse_id INTEGER,
  receive_date TEXT NOT NULL,
  delivery_type TEXT DEFAULT 'standard',
  quantity REAL DEFAULT 0,
  amount REAL DEFAULT 0,
  accepted INTEGER DEFAULT 0, -- 0=待验收, 1=已验收
  per_billed REAL DEFAULT 0,
  per_returned REAL DEFAULT 0,
  items TEXT NOT NULL DEFAULT '[]',
  remark TEXT DEFAULT '',
  created_by INTEGER,
  accepted_by INTEGER,
  accepted_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, receipt_no)
);

-- 6. 采购结算单（核心应付入账单）
CREATE TABLE IF NOT EXISTS purchase_invoice (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  invoice_no TEXT NOT NULL,
  order_id INTEGER,
  receipt_id INTEGER,
  supplier_id INTEGER NOT NULL,
  project_id INTEGER,
  department_id INTEGER,
  invoice_date TEXT NOT NULL,
  voucher_date TEXT NOT NULL,
  due_date TEXT,
  tax_included INTEGER DEFAULT 0,
  untaxed REAL DEFAULT 0,
  tax REAL DEFAULT 0,
  total REAL DEFAULT 0,
  paid_amount REAL DEFAULT 0,
  item_no TEXT DEFAULT '',
  per_received REAL DEFAULT 0,
  status TEXT DEFAULT 'draft', -- draft/submitted/approved/pushed/partial_paid/paid/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  items TEXT NOT NULL DEFAULT '[]',
  tax_invoice_no TEXT DEFAULT '',
  tax_invoice_date TEXT DEFAULT '',
  verified INTEGER DEFAULT 0,
  remark TEXT DEFAULT '',
  created_by INTEGER,
  submitted_by INTEGER,
  approved_by INTEGER,
  approved_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, invoice_no)
);

-- 7. 采购退货与折让单（红字）
CREATE TABLE IF NOT EXISTS purchase_credit_note (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  credit_no TEXT NOT NULL,
  invoice_id INTEGER NOT NULL,
  supplier_id INTEGER NOT NULL,
  credit_date TEXT NOT NULL,
  voucher_date TEXT NOT NULL,
  return_stock INTEGER DEFAULT 0, -- 1=实物退库, 0=仅折让
  warehouse_id INTEGER,
  untaxed REAL DEFAULT 0,
  tax REAL DEFAULT 0,
  total REAL DEFAULT 0,
  status TEXT DEFAULT 'draft', -- draft/submitted/approved/pushed/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  items TEXT NOT NULL DEFAULT '[]',
  reason TEXT DEFAULT '',
  created_by INTEGER,
  submitted_by INTEGER,
  approved_by INTEGER,
  approved_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, credit_no)
);

-- 8. 采购付款单
CREATE TABLE IF NOT EXISTS purchase_payment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  payment_no TEXT NOT NULL,
  supplier_id INTEGER NOT NULL,
  receipt_type TEXT DEFAULT 'payment', -- payment/advance/refund
  payment_date TEXT NOT NULL,
  voucher_date TEXT NOT NULL,
  bank_account_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  allocations TEXT NOT NULL DEFAULT '[]', -- [{ invoice_id, amount }]
  status TEXT DEFAULT 'draft', -- draft/submitted/approved/pushed/voided
  voucher_id INTEGER,
  business_source_id INTEGER,
  remark TEXT DEFAULT '',
  created_by INTEGER,
  submitted_by INTEGER,
  approved_by INTEGER,
  approved_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, payment_no)
);

-- 9. 统一库存业务单据（其他入库/领用出库/调拨/盘点）
CREATE TABLE IF NOT EXISTS stock_entry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  entry_no TEXT NOT NULL,
  purpose TEXT NOT NULL, -- material_in/material_out/transfer/stocktake
  occur_date TEXT NOT NULL,
  s_warehouse_id INTEGER,
  t_warehouse_id INTEGER,
  department_id INTEGER,
  project_id INTEGER,
  ref_no TEXT DEFAULT '',
  status TEXT DEFAULT 'draft', -- draft/confirmed/voided
  items TEXT NOT NULL DEFAULT '[]',
  remark TEXT DEFAULT '',
  created_by INTEGER,
  confirmed_by INTEGER,
  confirmed_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, entry_no)
);

-- 10. 库存出入库流水（不可篡改，保留变动后快照）
CREATE TABLE IF NOT EXISTS stock_movement (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  warehouse_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  movement_type TEXT NOT NULL, -- in/out
  quantity REAL NOT NULL,
  unit_cost REAL DEFAULT 0,
  amount REAL DEFAULT 0,
  qty_after REAL DEFAULT 0,
  value_after REAL DEFAULT 0,
  ref_type TEXT NOT NULL, -- purchase_receipt/purchase_credit_note/stock_entry
  ref_id INTEGER NOT NULL,
  ref_no TEXT DEFAULT '',
  occur_date TEXT NOT NULL,
  remark TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 11. 库存实时结存
CREATE TABLE IF NOT EXISTS stock_balance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  warehouse_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  total_cost REAL NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, warehouse_id, item_id)
);
`;

export function initDb(db) {
  db.exec(SCHEMA);
  db.exec(PURCHASE_WAREHOUSE_SCHEMA);
  migrate(db);
  return db;
}

// 轻量迁移：为旧库补充新增列 / 重建设计变更的表
function migrate(db) {
  const voucherCols = db.prepare('PRAGMA table_info(voucher)').all();
  if (!voucherCols.some((c) => c.name === 'temp_no')) {
    db.exec('ALTER TABLE voucher ADD COLUMN temp_no TEXT');
  }
  const companyCols = db.prepare('PRAGMA table_info(company)').all();
  if (!companyCols.some((c) => c.name === 'voucher_scheme')) {
    db.exec("ALTER TABLE company ADD COLUMN voucher_scheme TEXT DEFAULT 'general'");
  }
  // voucher_line 税率快照列
  const vlCols = db.prepare('PRAGMA table_info(voucher_line)').all();
  const vlAdd = { tax_rate_id: 'INTEGER', tax_rate_name: 'TEXT', tax_rate: 'REAL', tax_base_amount: 'REAL', tax_amount: 'REAL', bank_account_id: 'INTEGER' };
  for (const [col, type] of Object.entries(vlAdd)) {
    if (!vlCols.some((c) => c.name === col)) db.exec(`ALTER TABLE voucher_line ADD COLUMN ${col} ${type}`);
  }
  // bank_statement 来源凭证行列
  const bsCols = db.prepare('PRAGMA table_info(bank_statement)').all();
  if (!bsCols.some((c) => c.name === 'source_voucher_line_id')) {
    db.exec('ALTER TABLE bank_statement ADD COLUMN source_voucher_line_id INTEGER');
  }
  // bank_account 银行账户档案扩展列
  const baCols = db.prepare('PRAGMA table_info(bank_account)').all();
  const baAdd = {
    account_holder: 'TEXT',     // 户名
    bank_name: 'TEXT',          // 开户银行
    branch_name: 'TEXT',        // 支行
    currency: "TEXT DEFAULT 'CNY'", // 币种
    remark: 'TEXT',             // 备注
    created_by: 'INTEGER',
    updated_by: 'INTEGER',
    updated_at: 'TEXT',
  };
  for (const [col, type] of Object.entries(baAdd)) {
    if (!baCols.some((c) => c.name === col)) db.exec(`ALTER TABLE bank_account ADD COLUMN ${col} ${type}`);
  }
  // 同账套银行账号去重（账号非空时）
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_account_no ON bank_account(company_id, account_no) WHERE account_no IS NOT NULL AND account_no != ''`);
  // 回填存量银行账户的户名/开户行/支行/币种（历史数据）
  db.exec(`UPDATE bank_account SET
    account_holder = COALESCE(account_holder, '明理技术服务有限公司'),
    bank_name = COALESCE(bank_name, '工商银行'),
    branch_name = COALESCE(branch_name, '北京中关村支行'),
    currency = COALESCE(NULLIF(currency,''), 'CNY')
    WHERE account_holder IS NULL OR bank_name IS NULL OR branch_name IS NULL`);
  // 旧版 voucher_template（有 start_period 无 start_date）需重建
  const tplCols = db.prepare('PRAGMA table_info(voucher_template)').all();
  if (tplCols.length && !tplCols.some((c) => c.name === 'start_date')) {
    db.exec('DROP TABLE voucher_template');
    db.exec(`CREATE TABLE voucher_template (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      summary TEXT,
      start_date TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'monthly',
      interval_count INTEGER NOT NULL DEFAULT 1,
      day_of_month INTEGER,
      day_of_week INTEGER,
      end_date TEXT,
      max_count INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      lines TEXT NOT NULL DEFAULT '[]',
      last_generated_date TEXT,
      generated_count INTEGER DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_template_company ON voucher_template(company_id, status)');
  }
  // ============ 销售模块：party 增量补列（信用额度/账期/销售员/税号/地址） ============
  const partyCols = db.prepare('PRAGMA table_info(party)').all();
  const partyAdd = {
    credit_limit: 'REAL',            // 信用额度
    payment_term_days: 'INTEGER',    // 默认付款账期（天）
    salesperson_id: 'INTEGER',       // 归属销售员（employee.id）
    tax_no: 'TEXT',                  // 纳税人识别号
    address: 'TEXT',                 // 地址
  };
  for (const [col, type] of Object.entries(partyAdd)) {
    if (!partyCols.some((c) => c.name === col)) db.exec(`ALTER TABLE party ADD COLUMN ${col} ${type}`);
  }
  // business_source 幂等索引兜底（同账套 + 模块 + 单据号唯一）
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_business_source_uniq ON business_source(company_id, module, biz_no)`);
  // ============ 销售模块增量补列（P1/P2） ============
  const saleItemCols = db.prepare('PRAGMA table_info(sale_item)').all();
  if (!saleItemCols.some((c) => c.name === 'item_group')) db.exec('ALTER TABLE sale_item ADD COLUMN item_group TEXT');
  const saleInvCols = db.prepare('PRAGMA table_info(sale_invoice)').all();
  const saleInvAdd = { shipping_address: 'TEXT', discount_amount: "REAL DEFAULT 0" };
  for (const [col, type] of Object.entries(saleInvAdd)) {
    if (!saleInvCols.some((c) => c.name === col)) db.exec(`ALTER TABLE sale_invoice ADD COLUMN ${col} ${type}`);
  }
  const saleOrderCols = db.prepare('PRAGMA table_info(sale_order)').all();
  if (!saleOrderCols.some((c) => c.name === 'payment_schedule')) db.exec("ALTER TABLE sale_order ADD COLUMN payment_schedule TEXT DEFAULT '[]'");
  if (!saleOrderCols.some((c) => c.name === 'submitted_by')) db.exec('ALTER TABLE sale_order ADD COLUMN submitted_by INTEGER');
  const saleQuoteCols = db.prepare('PRAGMA table_info(sale_quote)').all();
  if (!saleQuoteCols.some((c) => c.name === 'submitted_by')) db.exec('ALTER TABLE sale_quote ADD COLUMN submitted_by INTEGER');
  const attCols = db.prepare('PRAGMA table_info(attachment)').all();
  if (!attCols.some((c) => c.name === 'sale_doc_type')) db.exec('ALTER TABLE attachment ADD COLUMN sale_doc_type TEXT');
  if (!attCols.some((c) => c.name === 'sale_doc_id')) db.exec('ALTER TABLE attachment ADD COLUMN sale_doc_id INTEGER');
  // ============ 采购与仓库模块：平滑迁移 ============
  // 阶段 1 曾按"分(INTEGER)"建金额列，后统一为"元(REAL)"；模块尚未上线、表为空，
  // CREATE TABLE IF NOT EXISTS 不会改写已存在的旧表结构，故检测到旧 INTEGER 金额列时重建。
  const pwCols = db.prepare('PRAGMA table_info(purchase_order)').all();
  const pwUntaxed = pwCols.find((c) => c.name === 'untaxed');
  if (pwUntaxed && String(pwUntaxed.type).toUpperCase() === 'INTEGER') {
    for (const t of ['warehouse', 'purchase_item', 'purchase_config', 'purchase_order', 'purchase_receipt', 'purchase_invoice', 'purchase_credit_note', 'purchase_payment', 'stock_entry', 'stock_movement', 'stock_balance']) {
      db.exec(`DROP TABLE IF EXISTS ${t}`);
    }
  }
  db.exec(PURCHASE_WAREHOUSE_SCHEMA);
}

export function getDb() {
  ensureDirs();
  const db = openDb();
  initDb(db);
  return db;
}

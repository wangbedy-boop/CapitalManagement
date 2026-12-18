# 采购与仓库模块接入开发方案（面向 AI 编程）

配套文档：《采购与仓库管理软件需求书.md》《仓库与采购模块接入指引.md》　目标系统：`http://127.0.0.1:8787`（Node.js ≥ 24 + SQLite + 原生前端零依赖）

---

## 1. 文件变更清单（严格参照既有销售模块）

| 文件路径 | 操作 | 核心职责 |
|---|---|---|
| `server/db.js` | 修改 | 追加采购/仓库建表语句至 `SCHEMA`，并在 `migrate()` 中补充平滑迁移 |
| `server/auth.js` | 修改 | 新增 `purchase_*`、`warehouse_*` 能力，新增 `purchaser`、`purchase_manager`、`warehouse_keeper` 角色及演示账号 |
| `server/modules/purchase.js` | 新建 | 采购配置/映射、物料、订单、收货、结算单、退货折让单、付款单、采购报表 API（参照 `server/modules/sale.js`） |
| `server/modules/warehouse.js` | 新建 | 仓库档案、库存业务单据（入库/出库/调拨/盘点）、库存流水、实时结存、收发存汇总与核对 API |
| `server/index.js` | 修改 | 在 `modules` 数组中注册 `purchase.js` 与 `warehouse.js` |
| `server/modules/export.js` | 修改 | 新增 7 个独立导出 provider（支持筛选透传、XLSX/CSV/打印） |
| `server/seed/purchaseFixture.js` | 新建 | 采购/仓库演示数据导入（衔接“明理工程技术服务有限公司”2026-01 账套） |
| `public/js/purchase-views.js` | 新建 | 采购 7 个视图页（参照 `public/js/sale-views.js`，复用宽弹窗九列布局） |
| `public/js/warehouse-views.js` | 新建 | 仓库 4 个视图页（仓库档案、库存业务单、流水与结存、仓库报表） |
| `public/js/app.js` | 修改 | 在 `NAV`、`CAP_NAV`、`routes` 中挂载采购与仓库菜单路由 |
| `server/test/verify-purchase.js` | 新建 | 独立临时库自包含端到端验收脚本 |

**严禁修改的核心底座文件**：`server/modules/business.js`、`server/modules/voucher.js`、`server/services/receivable.js`、`server/services/lock.js`、`server/modules/settlement.js`、`server/modules/bank.js`（直接复用）。

---

## 2. 数据库表结构设计（追加至 `server/db.js`）

所有金额字段沿用现有系统单位（分，INTEGER）或与 `sale.js` 保持完全一致的数据类型；所有表均带 `company_id INTEGER NOT NULL` 实现账套隔离。

```sql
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
  default_purchase_price INTEGER DEFAULT 0,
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
  untaxed INTEGER DEFAULT 0,
  tax INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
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
  amount INTEGER DEFAULT 0,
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
  untaxed INTEGER DEFAULT 0,
  tax INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  paid_amount INTEGER DEFAULT 0,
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
  untaxed INTEGER DEFAULT 0,
  tax INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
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
  amount INTEGER NOT NULL,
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
  unit_cost INTEGER DEFAULT 0,
  amount INTEGER DEFAULT 0,
  qty_after REAL DEFAULT 0,
  value_after INTEGER DEFAULT 0,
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
  total_cost INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, warehouse_id, item_id)
);
```

---

## 3. 核心业务规则与接口约定

### 3.1 财务入账唯一通道（`server/modules/purchase.js`）
- **采购结算单推送** `POST /api/purchase/invoices/:id/push`：
  - 校验 `status === 'approved'`，否则 400。
  - 组装借贷分录：借存货/成本科目（按行未税汇总）、借进项税额（税额 > 0 时生成，带 `tax_rate_id` 快照）、贷应付账款（带 `party_id = supplier_id`、`item_no`、`due_date`）。
  - 调用 `submitBusinessVoucher(ctx, { module: 'purchase', biz_no: inv.invoice_no, ... }, { capability: 'purchase_invoice' })`。
- **退货折让单推送** `POST /api/purchase/credits/:id/push`：
  - 校验 `status === 'approved'`，组装原借贷方向的**负数金额**分录，传入 `is_red: 1, correction_of: origInvoice.voucher_id`。
- **采购付款单推送** `POST /api/purchase/payments/:id/push`：
  - 校验 `bank_account_id` 必填，银行存款分录必须带 `bank_account_id`。
  - 若付款单已关联已记账凭证，拦截重复推送。

### 3.2 库存原子事务（`server/modules/warehouse.js`）
封装共享函数 `applyStockMovement(db, ctx, { warehouse_id, item_id, movement_type, quantity, unit_cost, amount, ref_type, ref_id, ref_no, occur_date, remark })`：
1. 读取当前 `stock_balance`（无则视为 0）。
2. 若 `movement_type === 'out'` 且 `currentQty < quantity`，直接抛出 400 错误（拦截负库存）。
3. 计算 `qty_after` 与 `value_after`。
4. 写入 `stock_movement`，并 `UPSERT` 更新 `stock_balance`。
5. `purchase.js` 在收货验收确认（`PR`）和实物退库审批（`PC`）时直接调用此函数，保证所有库存入口口径唯一。

### 3.3 审批隔离与前端交互铁律
- 采购订单、结算单、退货单、付款单审批接口均在后端校验 `submitted_by !== ctx.user.id`，拦截自审；已审批/已确认状态前端显示不可点击的绿色标记。
- 明细录入弹窗复用宽弹窗（1260px / 96vw）固定九列布局，严格 `<tr>` 包 `<td>`，无横向滚动条。
- 列表筛选条件（状态/供应商/仓库/日期/关键词）与导出接口参数完全对齐，实现所见即所得导出。

---

## 4. AI Agent 执行提示词（直接复制使用）

```text
请根据项目根目录下的《采购与仓库管理软件需求书.md》《采购与仓库模块接入开发方案.md》和《仓库与采购模块接入指引.md》，在现有财务+销售系统（Node.js ≥ 24 + SQLite + 原生前端零依赖）中完整实现采购与仓库模块。

执行铁律：
1. 先通读 `server/modules/sale.js`、`public/js/sale-views.js`、`server/db.js`、`server/auth.js`、`server/modules/export.js`、`server/test/verify-sale.js`，严格保持代码风格、错误返回格式、金额精度（分）和账套隔离完全一致。
2. 严禁直接 INSERT INTO voucher；所有采购入账（结算单、红字退货单、付款单）必须通过 `server/modules/business.js` 的 `submitBusinessVoucher` 提交，严禁修改 `business.js`、`voucher.js`、`receivable.js`、`lock.js`、`settlement.js`、`bank.js`。
3. 仓库首版不自动结转成本，只记 `stock_movement`（含 `qty_after`/`value_after`）和 `stock_balance`，所有出库必须拦截负库存，仓间调拨保证同事务一出一入总量守恒。
4. 采购物料独立建 `purchase_item` 表；单据编号严格按 `PO-/PR-/PI-/PC-/PP-/SE-YYYYMM-0001` 生成；所有审批接口后端拦截自审，已审批按钮置灰为绿色标记。
5. 前端多列表单明细严格使用 `<tr><td>...</td></tr>`（禁止 `<tr>` 嵌套），采用 1260px 宽弹窗九列布局，无横向滚动条；列表筛选与 `export.js` 导出严格口径一致。

请按以下顺序分步实现并自测：
Step 1: 修改 `server/db.js` 建表与 `migrate()`，修改 `server/auth.js` 加权限/角色/演示账号。
Step 2: 新建 `server/modules/warehouse.js`（含共享 `applyStockMovement`）与 `server/modules/purchase.js`，在 `server/index.js` 注册。
Step 3: 修改 `server/modules/export.js` 增加 7 个采购/库存导出 provider，新建 `server/seed/purchaseFixture.js`。
Step 4: 新建 `public/js/purchase-views.js` 与 `public/js/warehouse-views.js`，在 `public/js/app.js` 挂载菜单与路由。
Step 5: 新建 `server/test/verify-purchase.js` 覆盖需求书第 9 章全部 5 大验收场景，并运行 `verify-purchase.js` 及原有 `verify.js`、`ui-smoke.js`、`verify-sale.js` 全量回归，确保全部通过。
```
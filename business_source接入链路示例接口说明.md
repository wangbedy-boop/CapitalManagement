# business_source 接入链路 · 示例接口说明

本文用具体请求/响应示例说明「业务接收入口」的完整链路。接口实现见 `app/server/modules/business.js`，表结构见 `app/server/db.js` 的 `business_source` 表。

---

## 1. 表结构

```sql
CREATE TABLE business_source (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  module TEXT,                 -- 业务模块标识，如 'purchase' / 'sale' / 'hr'
  biz_no TEXT,                 -- 业务单据号（幂等键：module + biz_no）
  biz_detail TEXT,             -- 业务说明
  voucher_id INTEGER,          -- 关联生成的凭证
  status TEXT DEFAULT 'received',  -- received/pending/returned/posted/corrected
  payload TEXT,                -- 原始提交 JSON（完整保存，用于追溯）
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
```

状态流转：`received`（接收）→ `pending`（待审核，已生成草稿凭证）→ `posted`（已记账）→ `corrected`（已更正）。

---

## 2. 接口列表

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/business/submit` | 提交业务单据，生成草稿凭证（幂等） |
| GET | `/api/business` | 业务来源列表 |
| GET | `/api/business/:id` | 业务来源详情（含凭证与分录） |

认证头：`Authorization: Bearer <token>`、`X-Company-Id: <账套id>`（与其它接口一致）。

---

## 3. 提交业务单据

### 请求

```http
POST /api/business/submit
Content-Type: application/json
Authorization: Bearer <token>
X-Company-Id: 1

{
  "module": "purchase",
  "biz_no": "PO-001",
  "voucher_date": "2026-01-12",
  "summary": "乙公司外协服务成本（采购收货）",
  "biz_detail": "采购订单 PO-001 收货形成应付",
  "lines": [
    { "direction": "debit",  "account_id": 32, "amount": 20000, "aux_project_id": 1, "item_no": "V-003" },
    { "direction": "debit",  "account_id": 45, "amount": 1200 },
    { "direction": "credit", "account_id": 10, "amount": 21200, "aux_party_id": 2, "item_no": "V-003", "due_date": "2026-02-12" }
  ]
}
```

> 字段说明：`account_id` 用科目 id；`aux_party_id`/`aux_project_id`/`aux_employee_id`/`aux_department_id` 用辅助资料 id；`item_no` 为业务单号/事项；`due_date` 为到期日。借贷金额合计必须相等。

### 响应（首次成功）

```json
{ "ok": true, "duplicate": false, "voucher_id": 62, "status": "pending" }
```

### 响应（重复提交，幂等）

```json
{ "ok": true, "duplicate": true, "id": 8, "voucher_id": 62, "status": "pending" }
```

> 同一 `module + biz_no` 重复提交，不再生成新凭证，只返回已有关联。

### 响应（校验失败）

```json
{ "ok": false, "error": "借贷不平衡：22400 vs 21200" }
```

---

## 4. 查询列表与详情

```http
GET /api/business?company_id=1
```

```json
{
  "ok": true,
  "sources": [
    {
      "id": 8, "module": "purchase", "biz_no": "PO-001", "biz_detail": "采购订单 PO-001 收货形成应付",
      "voucher_id": 62, "status": "pending",
      "voucher_no": null, "voucher_status": "draft", "period": "2026-01"
    }
  ]
}
```

```http
GET /api/business/8
```

```json
{
  "ok": true,
  "source": { "id": 8, "module": "purchase", "biz_no": "PO-001", "voucher_id": 62, "status": "pending", "payload": "{...原提交内容...}" },
  "voucher": { "id": 62, "status": "draft", "voucher_date": "2026-01-12", "summary": "乙公司外协服务成本（采购收货）" },
  "lines": [
    { "direction": "debit", "code": "6401", "name": "主营业务成本", "amount": 20000 },
    { "direction": "debit", "code": "222101", "name": "应交税费 增值税进项税额", "amount": 1200 },
    { "direction": "credit", "code": "2202", "name": "应付账款", "amount": 21200 }
  ]
}
```

---

## 5. 完整链路（采购收货 → 记账 → 付款 → 核销）

```
① 提交收货            POST /api/business/submit      → business_source(pending) + 凭证(draft)
② 提交审核            POST /api/voucher/62/submit    → 凭证(submitted)
③ 审核通过            POST /api/voucher/62/review    → 凭证(approved)
④ 记账                POST /api/voucher/62/post      → 凭证(posted)；business_source.status → posted
⑤ 付款（会计正常录入）  借 应付账款 / 贷 银行存款        → 凭证(posted)
⑥ 往来核销            POST /api/settlement           → 结清该供应商应付
⑦ 银行勾对            POST /api/bank/match           → 付款流水 ↔ 付款凭证
```

追溯关系：**采购订单 → business_source → 凭证 → 核销记录 → 银行勾对**，任一环节都能双向查询；`business_source.payload` 保留原始提交。

---

## 6. 幂等与异常处理

（1）幂等：`business_source` 按 `(company_id, module, biz_no)` 唯一；重复提交返回已有记录，不重复入账。

（2）失败保持原状态：提交校验失败不写任何数据；凭证在 `draft` 阶段不参与报表；审核/记账失败保持原状态。

（3）更正：记账后需调整，走红字冲销/更正凭证，并更新 `business_source.status='corrected'`，保留原凭证与更正凭证的关联，不直接改原单。

（4）权限与账套：每次提交/查询都经过 `loadCompany()` 校验账套与访问权限，跨账套不串单。

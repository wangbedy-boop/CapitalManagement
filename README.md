# 智慧财管系统 V1.0

一体化本地财务管理系统：**财务记账 + 销售 + 采购 + 仓库 + 智能助手**。
技术栈：Node.js + SQLite，前端原生零依赖（仅使用 Node 内置 `node:sqlite`、`fetch`，无任何第三方 npm 依赖）。

## 功能概览

| 模块 | 主要功能 |
|---|---|
| 财务 | 科目、凭证（草稿/提交/审核/记账/作废/红字）、账簿、往来核销与账龄、银行对账、报表、期末结账、预算、导入导出、备份、权限 |
| 销售 | 报价、订单、交付验收、结算单、收款、退货折让、业财对账 |
| 采购 | 订单、收货、结算单（应付）、退货折让、付款、科目映射 |
| 仓库 | 仓库档案、入库/出库/调拨/盘点、库存结存、出入库流水、业财对账 |
| 智能助手 | 自然语言查询与建草稿（DeepSeek function calling，按角色权限、写操作二次确认、对话按用户隔离） |

## 目录结构

```
app/                       # 系统源码
  server/                  # 后端（入口 index.js；modules/ 各业务模块；services/ 服务）
  public/                  # 前端（原生 HTML / JS / CSS）
  package.json
开发资料/                   # 开发文档
采购模块/                   # 采购模块需求书与接入方案
销售模块/                   # 销售模块需求书与接入方案
Frappe-Books数据库图谱/      # 参考数据库结构图谱
```

## 运行要求

- Node.js **≥ 22.5**（需内置 `node:sqlite` 模块；建议使用 Node 22+ 或 24+）

## 快速开始

```bash
cd app
npm run dev
# 或：node server/index.js
```

浏览器打开 <http://127.0.0.1:8787>。

首次运行会自动创建 `app/data/`（数据库、附件、备份目录），无需手动建库。

## 默认账号

系统首次启动会自动创建以下账号（密码仅用于本地演示，正式使用请修改）：

| 角色 | 用户名 | 密码 |
|---|---|---|
| 财务负责人 | `admin` | `admin123` |
| 记账会计 | `wangning` | `wang123` |
| 出纳 | `lixin` | `li123` |
| 公司负责人 | `chenli` | `chen123` |
| 软件维护 | `zhougong` | `zhou123` |
| 销售员 | `sunyue` | `sun123` |
| 销售主管 | `lintao` | `lin123` |
| 采购员 | `zhouming` | `zhou123` |
| 采购主管 | `liyue` | `li123` |
| 仓管员 | `chentao` | `chen123` |

## 配置智能助手（可选）

智能助手使用 DeepSeek API（OpenAI 兼容）。**不配置也不影响其它任何功能**，仅智能助手不可用。

1. 复制 `app/server/llm.config.example.json` 为 `app/server/llm.config.json`；
2. 填入你的 DeepSeek API Key（也可改用环境变量 `DEEPSEEK_API_KEY` 覆盖）；
3. 重启服务。

```json
{
  "apiKey": "sk-你的Key",
  "baseUrl": "https://api.deepseek.com",
  "model": "deepseek-chat"
}
```

## 测试

```bash
cd app
node server/test/verify.js           # 财务核心回归
node server/test/verify-sale.js      # 销售端到端（独立临时库）
node server/test/verify-purchase.js  # 采购+仓库端到端（独立临时库）
```

## 说明

- 所有入账单据统一走 `submitBusinessVoucher`（业务接收入口），不直接写 `voucher` 表，复用权限/期间/锁账/借贷校验与审计。
- 仓库首版不自动结转成本，库存结存金额与财务存货科目余额的差异由财务手工做成本结转凭证。

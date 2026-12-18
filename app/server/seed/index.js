// server/seed/index.js — 种子运行器（npm run seed）
import { getDb } from '../db.js';
import { seedTestAccount } from './testAccount.js';

const db = getDb();
const existing = db.prepare("SELECT id FROM company WHERE book_name=?").get('明理技术服务测试账套A');
if (existing) {
  console.log('测试账套A已存在，跳过（company_id=' + existing.id + '）。如需重建请删除 data/finance.sqlite 后重试。');
} else {
  const r = seedTestAccount(db);
  console.log('已内置测试账套：' + r.name + '（company_id=' + r.companyId + '）');
  console.log('含 40 张已记账凭证、期初、往来明细、银行流水、预算，2026-01 已结账。');
}
db.close();

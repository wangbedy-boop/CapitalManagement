// server/modules/backup.js — 备份、列出、恢复（副本）
import { HttpError, nowStamp } from '../util.js';
import { BACKUP_DIR, DB_PATH } from '../db.js';
import { existsSync, copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function register(router) {
  // 备份列表
  router.get('/api/backup', (ctx) => {
    const rows = ctx.db.prepare('SELECT * FROM backup_log ORDER BY id DESC LIMIT 100').all();
    return { backups: rows };
  });

  // 创建备份
  router.post('/api/backup', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('backup') && !caps.has('backup_view')) throw new HttpError(403, '无备份权限');
    const company = ctx.loadCompany();
    const kind = (ctx.body || {}).kind || 'manual';
    const stamp = nowStamp().replace(/[: ]/g, '-');
    const fileName = `backup_${kind}_${company.id}_${stamp}.sqlite`;
    const filePath = join(BACKUP_DIR, fileName);
    mkdirSync(BACKUP_DIR, { recursive: true });
    // 使用 VACUUM INTO 生成一致性快照
    ctx.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`);
    ctx.db.prepare(
      `INSERT INTO backup_log(company_id, file_name, file_path, kind, result, created_by) VALUES(?,?,?,?,?,?)`
    ).run(company.id, fileName, filePath, kind, 'ok', ctx.user.id);
    ctx.audit('create_backup', 'backup', company.id, { file_name: fileName });
    return { file_name: fileName, size: statSync(filePath).size };
  });

  // 恢复为副本
  router.post('/api/backup/restore', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('backup_restore')) throw new HttpError(403, '仅财务负责人可恢复备份');
    const b = ctx.body || {};
    const fileName = b.file_name;
    if (!fileName) throw new HttpError(400, '请选择备份文件');
    const srcPath = join(BACKUP_DIR, basename(fileName));
    if (!existsSync(srcPath)) throw new HttpError(404, '备份文件不存在');
    let src;
    try {
      src = new DatabaseSync(srcPath, { readOnly: true });
    } catch (e) {
      throw new HttpError(400, '备份文件损坏或版本不兼容，已停止恢复');
    }
    let company;
    try {
      company = src.prepare('SELECT * FROM company ORDER BY id LIMIT 1').get();
    } catch (e) {
      src.close();
      throw new HttpError(400, '备份文件缺少账套数据');
    }
    if (!company) { src.close(); throw new HttpError(400, '备份文件没有账套数据'); }
    const newName = `${company.name}（恢复副本 ${nowStamp()}）`;
    const bookName = `${company.book_name}（副本）`;
    const info = ctx.db.prepare(
      `INSERT INTO company(name, short_name, credit_code, book_name, main_business, company_type, standard, vat_status, currency, enabled_date, original_cutoff_date, voucher_prefix, status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(newName, company.short_name, company.credit_code, bookName, company.main_business, company.company_type, company.standard, company.vat_status, company.currency, company.enabled_date, company.original_cutoff_date, company.voucher_prefix, company.status);
    const newId = Number(info.lastInsertRowid);
    try {
      cloneCompany(src, ctx.db, company.id, newId);
    } catch (e) {
      ctx.db.prepare('DELETE FROM company WHERE id=?').run(newId);
      src.close();
      throw new HttpError(500, '恢复失败：' + e.message);
    }
    src.close();
    // 授予当前用户访问
    ctx.db.prepare('INSERT OR IGNORE INTO user_company(user_id, company_id, permissions) VALUES(?,?,?)').run(ctx.user.id, newId, '{}');
    ctx.audit('restore_backup', 'company', newId, { from: fileName });
    return { company_id: newId, name: newName };
  });

  // 下载备份
  router.get('/api/backup/:file/download', (ctx) => {
    const fileName = basename(ctx.params.file);
    const filePath = join(BACKUP_DIR, fileName);
    if (!existsSync(filePath)) throw new HttpError(404, '备份文件不存在');
    return { path: filePath, fileName };
  });
}

// 把源库某账套完整克隆到目标库（新账套 id），做 ID 重映射
function cloneCompany(src, dst, oldId, newId) {
  const maps = {}; // table -> {oldId: newId}

  function cloneSimple(table, cols, extraMap = {}) {
    const rows = src.prepare(`SELECT * FROM ${table} WHERE company_id=?`).all(oldId);
    for (const r of rows) {
      const vals = {};
      for (const c of cols) vals[c] = r[c];
      vals.company_id = newId;
      for (const [fk, targetTable] of Object.entries(extraMap)) {
        if (r[fk] != null) vals[fk] = maps[targetTable]?.[r[fk]] ?? r[fk];
      }
      const keys = Object.keys(vals);
      const info = dst.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map((k) => vals[k]));
      maps[table][r.id] = Number(info.lastInsertRowid);
    }
  }

  // 1. 无外键依赖（除自引用）
  maps.account = {};
  {
    const rows = src.prepare('SELECT * FROM account WHERE company_id=? ORDER BY level, code').all(oldId);
    const ins = dst.prepare(`INSERT INTO account(company_id, code, name, parent_id, level, category, direction, is_leaf, is_active, aux_config, sort_order) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, r.code, r.name, r.parent_id ? maps.account[r.parent_id] : null, r.level, r.category, r.direction, r.is_leaf, r.is_active, r.aux_config, r.sort_order);
      maps.account[r.id] = Number(info.lastInsertRowid);
    }
  }
  for (const t of ['party', 'department', 'employee', 'project']) {
    maps[t] = {};
    const rows = src.prepare(`SELECT * FROM ${t} WHERE company_id=?`).all(oldId);
    const cols = Object.keys(rows[0] || {}).filter((c) => c !== 'id' && c !== 'company_id');
    const ins = dst.prepare(`INSERT INTO ${t}(company_id, ${cols.join(',')}) VALUES(?,${cols.map(() => '?').join(',')})`);
    for (const r of rows) {
      const info = ins.run(newId, ...cols.map((c) => r[c]));
      maps[t][r.id] = Number(info.lastInsertRowid);
    }
  }

  // 期初余额
  maps.opening_balance = {};
  {
    const rows = src.prepare('SELECT * FROM opening_balance WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO opening_balance(company_id, account_id, kind, debit_amount, credit_amount, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, maps.account[r.account_id], r.kind, r.debit_amount, r.credit_amount, r.aux_party_id ? maps.party[r.aux_party_id] : null, r.aux_employee_id ? maps.employee[r.aux_employee_id] : null, r.aux_department_id ? maps.department[r.aux_department_id] : null, r.aux_project_id ? maps.project[r.aux_project_id] : null, r.item_no, r.occur_date, r.due_date, r.note);
      maps.opening_balance[r.id] = Number(info.lastInsertRowid);
    }
  }
  for (const t of ['year_opening_balance', 'prior_movement']) {
    maps[t] = {};
    const rows = src.prepare(`SELECT * FROM ${t} WHERE company_id=?`).all(oldId);
    const cols = Object.keys(rows[0] || {}).filter((c) => c !== 'id' && c !== 'company_id');
    const ins = dst.prepare(`INSERT INTO ${t}(company_id, ${cols.join(',')}) VALUES(?,${cols.map(() => '?').join(',')})`);
    for (const r of rows) {
      const vals = cols.map((c) => (c === 'account_id' ? maps.account[r.account_id] : r[c]));
      const info = ins.run(newId, ...vals);
      maps[t][r.id] = Number(info.lastInsertRowid);
    }
  }

  // 凭证与分录
  maps.voucher = {};
  {
    const rows = src.prepare('SELECT * FROM voucher WHERE company_id=? ORDER BY id').all(oldId);
    const ins = dst.prepare(`INSERT INTO voucher(company_id, period, voucher_no, voucher_type, voucher_date, business_date, summary, attach_count, status, is_red, correction_of, reverse_of, temp_no, created_by, submitted_by, approved_by, posted_by, voided_by, submitted_at, approved_at, posted_at, voided_at, reject_reason, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, r.period, r.voucher_no, r.voucher_type, r.voucher_date, r.business_date, r.summary, r.attach_count, r.status, r.is_red, r.correction_of, r.reverse_of, r.temp_no, r.created_by, r.submitted_by, r.approved_by, r.posted_by, r.voided_by, r.submitted_at, r.approved_at, r.posted_at, r.voided_at, r.reject_reason, r.created_at, r.updated_at);
      maps.voucher[r.id] = Number(info.lastInsertRowid);
    }
  }
  maps.voucher_line = {};
  {
    const rows = src.prepare(`SELECT vl.* FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id WHERE v.company_id=? ORDER BY vl.id`).all(oldId);
    const ins = dst.prepare(`INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount, summary, aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, cash_flow_type, settlement_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(maps.voucher[r.voucher_id], r.line_no, r.direction, maps.account[r.account_id], r.amount, r.summary, r.aux_party_id ? maps.party[r.aux_party_id] : null, r.aux_employee_id ? maps.employee[r.aux_employee_id] : null, r.aux_department_id ? maps.department[r.aux_department_id] : null, r.aux_project_id ? maps.project[r.aux_project_id] : null, r.item_no, r.occur_date, r.due_date, r.cash_flow_type, r.settlement_note);
      maps.voucher_line[r.id] = Number(info.lastInsertRowid);
    }
  }

  // 会计期间
  maps.accounting_period = {};
  {
    const rows = src.prepare('SELECT * FROM accounting_period WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO accounting_period(company_id, period, status, closed_by, closed_at, reopened_by, reopened_at, close_note) VALUES(?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, r.period, r.status, r.closed_by, r.closed_at, r.reopened_by, r.reopened_at, r.close_note);
      maps.accounting_period[r.id] = Number(info.lastInsertRowid);
    }
  }

  // 往来核销
  maps.settlement = {};
  {
    const rows = src.prepare('SELECT * FROM settlement WHERE company_id=? ORDER BY id').all(oldId);
    const ins = dst.prepare(`INSERT INTO settlement(company_id, account_id, party_id, employee_id, project_id, item_no, src_type, src_id, pay_type, pay_id, amount, settle_date, note, created_by, created_at, reversed, reversed_by, reversed_at, reversal_of) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const srcId = r.src_type === 'opening' ? (maps.opening_balance[r.src_id] ?? r.src_id) : (maps.voucher_line[r.src_id] ?? r.src_id);
      const payId = r.pay_type === 'opening' ? (maps.opening_balance[r.pay_id] ?? r.pay_id) : (maps.voucher_line[r.pay_id] ?? r.pay_id);
      const info = ins.run(newId, maps.account[r.account_id], r.party_id ? maps.party[r.party_id] : null, r.employee_id ? maps.employee[r.employee_id] : null, r.project_id ? maps.project[r.project_id] : null, r.item_no, r.src_type, srcId, r.pay_type, payId, r.amount, r.settle_date, r.note, r.created_by, r.created_at, r.reversed, r.reversed_by, r.reversed_at, r.reversal_of);
      maps.settlement[r.id] = Number(info.lastInsertRowid);
    }
  }

  // 银行
  maps.bank_account = {};
  {
    const rows = src.prepare('SELECT * FROM bank_account WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO bank_account(company_id, account_id, name, account_no, opening_book_balance, opening_statement_balance, last_reconcile_date, status) VALUES(?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, maps.account[r.account_id], r.name, r.account_no, r.opening_book_balance, r.opening_statement_balance, r.last_reconcile_date, r.status);
      maps.bank_account[r.id] = Number(info.lastInsertRowid);
    }
  }
  maps.bank_statement = {};
  {
    const rows = src.prepare('SELECT * FROM bank_statement WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO bank_statement(company_id, bank_account_id, statement_no, statement_date, amount, summary, matched_status, created_at) VALUES(?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, maps.bank_account[r.bank_account_id], r.statement_no, r.statement_date, r.amount, r.summary, r.matched_status, r.created_at);
      maps.bank_statement[r.id] = Number(info.lastInsertRowid);
    }
  }
  maps.bank_match = {};
  {
    const rows = src.prepare('SELECT * FROM bank_match WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO bank_match(company_id, bank_statement_id, voucher_line_id, amount, matched_by, matched_at, note) VALUES(?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, maps.bank_statement[r.bank_statement_id], maps.voucher_line[r.voucher_line_id], r.amount, r.matched_by, r.matched_at, r.note);
      maps.bank_match[r.id] = Number(info.lastInsertRowid);
    }
  }

  // 预算
  maps.budget = {};
  {
    const rows = src.prepare('SELECT * FROM budget WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO budget(company_id, version, period, account_id, department_id, project_id, amount, created_by, created_at) VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      const info = ins.run(newId, r.version, r.period, maps.account[r.account_id], r.department_id ? maps.department[r.department_id] : null, r.project_id ? maps.project[r.project_id] : null, r.amount, r.created_by, r.created_at);
      maps.budget[r.id] = Number(info.lastInsertRowid);
    }
  }

  // 附件（文件共用，仅重映射凭证）
  {
    const rows = src.prepare(`SELECT a.* FROM attachment a LEFT JOIN voucher v ON v.id=a.voucher_id WHERE a.company_id=?`).all(oldId);
    const ins = dst.prepare(`INSERT INTO attachment(company_id, voucher_id, file_name, file_path, file_size, file_type, is_supplement, supplement_by, supplement_at, note, uploaded_by, uploaded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) {
      ins.run(newId, r.voucher_id ? (maps.voucher[r.voucher_id] ?? r.voucher_id) : null, r.file_name, r.file_path, r.file_size, r.file_type, r.is_supplement, r.supplement_by, r.supplement_at, r.note, r.uploaded_by, r.uploaded_at);
    }
  }

  // 现金盘点
  {
    const rows = src.prepare('SELECT * FROM cash_count WHERE company_id=?').all(oldId);
    const ins = dst.prepare(`INSERT INTO cash_count(company_id, count_date, account_id, book_amount, actual_amount, difference, counted_by, reviewed_by, note, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (const r of rows) ins.run(newId, r.count_date, maps.account[r.account_id], r.book_amount, r.actual_amount, r.difference, r.counted_by, r.reviewed_by, r.note, r.created_at);
  }
}

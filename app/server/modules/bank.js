// server/modules/bank.js — 银行账户、流水导入、勾对、余额调节表
import { HttpError, round2 } from '../util.js';

export function register(router) {
  const maskNo = (no) => (no && no.length > 8 ? `${no.slice(0, 4)}****${no.slice(-4)}` : (no || ''));
  const hasBiz = (db, ba) => {
    if (Math.abs(ba.opening_book_balance || 0) > 0.005 || Math.abs(ba.opening_statement_balance || 0) > 0.005) return '已有期初余额';
    if (db.prepare('SELECT 1 FROM bank_statement WHERE bank_account_id=? LIMIT 1').get(ba.id)) return '已有银行流水';
    if (db.prepare('SELECT 1 FROM bank_match WHERE bank_statement_id IN (SELECT id FROM bank_statement WHERE bank_account_id=?) LIMIT 1').get(ba.id)) return '已有对账记录';
    if (db.prepare('SELECT 1 FROM voucher_line WHERE bank_account_id=? LIMIT 1').get(ba.id)) return '已有记账凭证';
    return null;
  };

  // 银行账户列表（列表账号脱敏）
  router.get('/api/bank/accounts', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const rows = ctx.db.prepare(
      `SELECT ba.*, a.code AS account_code, a.name AS account_name
       FROM bank_account ba JOIN account a ON a.id=ba.account_id WHERE ba.company_id=? ORDER BY ba.status DESC, ba.id`
    ).all(company.id);
    const onlyActive = q.active === '1';
    const out = rows.filter((r) => !onlyActive || r.status === 'active').map((r) => ({
      ...r, account_no_masked: maskNo(r.account_no), account_no: maskNo(r.account_no), status_label: r.status === 'active' ? '启用' : '停用',
    }));
    return { accounts: out };
  });

  // 银行账户详情（完整账号，遵循权限）
  router.get('/api/bank/accounts/:id', (ctx) => {
    const company = ctx.loadCompany();
    const ba = ctx.db.prepare(
      `SELECT ba.*, a.code AS account_code, a.name AS account_name FROM bank_account ba JOIN account a ON a.id=ba.account_id WHERE ba.id=? AND ba.company_id=?`
    ).get(ctx.params.id, company.id);
    if (!ba) throw new HttpError(404, '账户不存在');
    return { account: { ...ba, biz: hasBiz(ctx.db, ba) } };
  });

  // 新建银行账户
  router.post('/api/bank/accounts', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('bank_import')) throw new HttpError(403, '无权限');
    const b = ctx.body || {};
    if (!b.account_id) throw new HttpError(400, '请选择对应会计科目');
    if (!b.name) throw new HttpError(400, '请填写账户简称');
    if (b.account_no) {
      const dup = ctx.db.prepare('SELECT id FROM bank_account WHERE company_id=? AND account_no=?').get(company.id, String(b.account_no));
      if (dup) throw new HttpError(400, '该银行账号已存在（同一账套内不能重复建档）');
    }
    const info = ctx.db.prepare(
      `INSERT INTO bank_account(company_id, account_id, name, account_no, account_holder, bank_name, branch_name, currency, remark, opening_book_balance, opening_statement_balance, created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, b.account_id, String(b.name).trim(), b.account_no ? String(b.account_no) : null, b.account_holder || null, b.bank_name || null, b.branch_name || null, b.currency || 'CNY', b.remark || null, round2(b.opening_book_balance || 0), round2(b.opening_statement_balance || 0), ctx.user.id);
    ctx.audit('create_bank_account', 'bank_account', Number(info.lastInsertRowid), { name: b.name, bank_name: b.bank_name, account_no: b.account_no });
    return { id: Number(info.lastInsertRowid) };
  });

  // 更新银行账户（简称/支行/备注等；停用/启用；已有业务时账号/币种变更需新建）
  router.put('/api/bank/accounts/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('bank_import')) throw new HttpError(403, '无权限');
    const b = ctx.body || {};
    const ba = ctx.db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!ba) throw new HttpError(404, '账户不存在');
    const keyChanged = (b.account_no !== undefined && String(b.account_no) !== ba.account_no) || (b.currency !== undefined && b.currency !== (ba.currency || 'CNY'));
    if (keyChanged) {
      const biz = hasBiz(ctx.db, ba);
      if (biz) throw new HttpError(400, `该账户${biz}，更换账号或币种请新建账户`);
      if (b.account_no !== undefined && String(b.account_no) !== ba.account_no) {
        const dup = ctx.db.prepare('SELECT id FROM bank_account WHERE company_id=? AND account_no=? AND id!=?').get(company.id, String(b.account_no), ba.id);
        if (dup) throw new HttpError(400, '该银行账号已存在（同一账套内不能重复建档）');
      }
    }
    const f = (k, cur) => (b[k] !== undefined ? b[k] : cur);
    ctx.db.prepare(
      `UPDATE bank_account SET name=?, account_no=?, account_holder=?, bank_name=?, branch_name=?, currency=?, remark=?, account_id=?, status=?, updated_by=?, updated_at=datetime('now','localtime') WHERE id=?`
    ).run(String(f('name', ba.name)).trim(), b.account_no !== undefined ? (b.account_no ? String(b.account_no) : null) : ba.account_no,
      f('account_holder', ba.account_holder) || null, f('bank_name', ba.bank_name) || null, f('branch_name', ba.branch_name) || null,
      f('currency', ba.currency) || 'CNY', f('remark', ba.remark) || null, f('account_id', ba.account_id), f('status', ba.status), ctx.user.id, ba.id);
    if (b.status !== undefined && b.status !== ba.status) ctx.audit(b.status === 'active' ? 'enable_bank_account' : 'disable_bank_account', 'bank_account', ba.id, { name: ba.name });
    else ctx.audit('update_bank_account', 'bank_account', ba.id, { name: ba.name, fields: Object.keys(b).filter((k) => k !== 'status') });
    return { id: ba.id };
  });

  // 受控删除（仅未被期初/流水/凭证/对账引用的误建账户）
  router.delete('/api/bank/accounts/:id', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('master_data') && !caps.has('bank_import')) throw new HttpError(403, '无权限');
    const ba = ctx.db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!ba) throw new HttpError(404, '账户不存在');
    const biz = hasBiz(ctx.db, ba);
    if (biz) throw new HttpError(400, `该账户${biz}，不能删除，可改为停用`);
    ctx.db.prepare('DELETE FROM bank_account WHERE id=?').run(ba.id);
    ctx.audit('delete_bank_account', 'bank_account', ba.id, { name: ba.name, account_no: ba.account_no });
    return { deleted: true };
  });

  // 银行流水列表
  router.get('/api/bank/statement', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    let sql = 'SELECT bs.* FROM bank_statement bs WHERE bs.company_id=?';
    const args = [company.id];
    if (q.bank_account_id) { sql += ' AND bs.bank_account_id=?'; args.push(Number(q.bank_account_id)); }
    if (q.date_from) { sql += ' AND bs.statement_date>=?'; args.push(q.date_from); }
    if (q.date_to) { sql += ' AND bs.statement_date<=?'; args.push(q.date_to); }
    sql += ' ORDER BY bs.statement_date, bs.id';
    const rows = ctx.db.prepare(sql).all(...args);
    return { statements: rows };
  });

  // 导入银行流水（批量，按流水号去重）
  router.post('/api/bank/statement/import', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('bank_import')) throw new HttpError(403, '无流水导入权限');
    const b = ctx.body || {};
    const bankAccountId = Number(b.bank_account_id);
    if (!bankAccountId) throw new HttpError(400, '请指定银行账户');
    const ba = ctx.db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(bankAccountId, company.id);
    if (!ba) throw new HttpError(404, '银行账户不存在');
    const rows = b.rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, '没有可导入的流水');
    const ins = ctx.db.prepare(
      `INSERT OR IGNORE INTO bank_statement(company_id, bank_account_id, statement_no, statement_date, amount, summary)
       VALUES(?,?,?,?,?,?)`
    );
    let added = 0, dup = 0;
    for (const r of rows) {
      if (!r.statement_no || !r.statement_date) continue;
      const amount = round2(Number(r.amount));
      const info = ins.run(company.id, bankAccountId, String(r.statement_no), r.statement_date, amount, r.summary || null);
      if (info.changes > 0) added++; else dup++;
    }
    ctx.audit('import_bank_statement', 'bank_account', bankAccountId, { added, dup });
    return { added, duplicate: dup };
  });

  // 从凭证生成银行流水（金额/日期/摘要自动带出，幂等）
  router.post('/api/bank/from-voucher', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('bank_import')) throw new HttpError(403, '无流水导入权限');
    const voucherId = Number((ctx.body || {}).voucher_id);
    if (!voucherId) throw new HttpError(400, '请指定凭证');
    const v = ctx.db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(voucherId, company.id);
    if (!v) throw new HttpError(404, '凭证不存在');
    const bankAccts = ctx.db.prepare('SELECT * FROM bank_account WHERE company_id=?').all(company.id);
    const baByAccountId = new Map(bankAccts.map((ba) => [ba.account_id, ba]));
    const lines = ctx.db.prepare(
      `SELECT vl.*, a.code FROM voucher_line vl JOIN account a ON a.id=vl.account_id
       WHERE vl.voucher_id=? AND a.code LIKE '1002%' ORDER BY vl.line_no`
    ).all(voucherId);
    if (!lines.length) throw new HttpError(400, '该凭证没有银行存款科目分录，无需导入流水');
    const results = [];
    const ins = ctx.db.prepare(
      `INSERT INTO bank_statement(company_id, bank_account_id, statement_no, statement_date, amount, summary, matched_status, source_voucher_line_id)
       VALUES(?,?,?,?,?,?,'unmatched',?)`
    );
    for (const l of lines) {
      const ba = l.bank_account_id ? bankAccts.find((x) => x.id === Number(l.bank_account_id)) : baByAccountId.get(l.account_id);
      if (!ba) { results.push({ line_no: l.line_no, status: 'skip', note: '无对应银行账户' }); continue; }
      const existing = ctx.db.prepare('SELECT id FROM bank_statement WHERE company_id=? AND source_voucher_line_id=?').get(company.id, l.id);
      if (existing) { results.push({ line_no: l.line_no, status: 'exists', note: '已导入' }); continue; }
      const amount = l.direction === 'debit' ? l.amount : -l.amount;
      const statementNo = `V${v.voucher_no || v.id}-${l.line_no}`;
      const info = ins.run(company.id, ba.id, statementNo, v.voucher_date, round2(amount), v.summary || `凭证#${v.voucher_no || v.id}`, l.id);
      results.push({ line_no: l.line_no, status: 'created', statement_no: statementNo, bank: ba.name });
    }
    const created = results.filter((r) => r.status === 'created').length;
    ctx.audit('import_bank_from_voucher', 'voucher', voucherId, { created });
    return { results, created };
  });

  // 未匹配项：流水 + 银行科目分录
  router.get('/api/bank/unmatched', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const bankAccountId = Number(q.bank_account_id);
    if (!bankAccountId) throw new HttpError(400, '请指定银行账户');
    const ba = ctx.db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(bankAccountId, company.id);
    if (!ba) throw new HttpError(404, '银行账户不存在');

    // 流水及已匹配金额
    const stmts = ctx.db.prepare('SELECT * FROM bank_statement WHERE company_id=? AND bank_account_id=? ORDER BY statement_date, id').all(company.id, bankAccountId);
    const matches = ctx.db.prepare(
      `SELECT bank_statement_id, SUM(amount) amt FROM bank_match WHERE company_id=? GROUP BY bank_statement_id`
    ).all(company.id);
    const matchedStmt = new Map(matches.map((m) => [m.bank_statement_id, m.amt]));
    const stmtRows = stmts.map((s) => ({
      ...s, matched: round2(matchedStmt.get(s.id) || 0), remaining: round2(Math.abs(s.amount) - (matchedStmt.get(s.id) || 0)),
    }));

    // 银行科目已记账分录及已匹配金额（按银行账户区分；存量未关联的分录按科目兜底）
    const vlines = ctx.db.prepare(
      `SELECT vl.*, v.voucher_date, v.voucher_no, v.summary AS v_summary, v.period
       FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND (vl.bank_account_id=? OR (vl.bank_account_id IS NULL AND vl.account_id=?))
       ORDER BY v.voucher_date, v.voucher_no, vl.line_no`
    ).all(company.id, ba.id, ba.account_id);
    const lineMatches = ctx.db.prepare(
      `SELECT voucher_line_id, SUM(amount) amt FROM bank_match WHERE company_id=? GROUP BY voucher_line_id`
    ).all(company.id);
    const matchedLine = new Map(lineMatches.map((m) => [m.voucher_line_id, m.amt]));
    const lineRows = vlines.map((l) => {
      const amount = l.direction === 'debit' ? l.amount : -l.amount;
      return { ...l, signed_amount: round2(amount), matched: round2(matchedLine.get(l.id) || 0), remaining: round2(Math.abs(amount) - (matchedLine.get(l.id) || 0)) };
    });
    return { bank_account: ba, statements: stmtRows, voucher_lines: lineRows };
  });

  // 勾对（一条流水 ↔ 一条或多条分录）
  router.post('/api/bank/match', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('bank_match')) throw new HttpError(403, '无勾对权限');
    const b = ctx.body || {};
    const amount = round2(Number(b.amount));
    if (!(amount > 0)) throw new HttpError(400, '匹配金额必须为正数');
    const stmt = ctx.db.prepare('SELECT * FROM bank_statement WHERE id=? AND company_id=?').get(b.bank_statement_id, company.id);
    if (!stmt) throw new HttpError(404, '流水不存在');
    const line = ctx.db.prepare('SELECT * FROM voucher_line WHERE id=?').get(b.voucher_line_id);
    if (!line) throw new HttpError(404, '分录不存在');
    // 校验账户一致：分录与流水必须属于同一银行账户
    if (line.bank_account_id != null) {
      if (Number(line.bank_account_id) !== Number(stmt.bank_account_id)) throw new HttpError(400, '分录与流水不属于同一银行账户，不能勾对');
    } else {
      const ba = ctx.db.prepare('SELECT account_id FROM bank_account WHERE id=?').get(stmt.bank_account_id);
      if (!ba || Number(line.account_id) !== Number(ba.account_id)) throw new HttpError(400, '分录与流水不属于同一银行账户，不能勾对');
    }
    // 校验剩余可匹配金额
    const usedStmt = ctx.db.prepare('SELECT COALESCE(SUM(amount),0) a FROM bank_match WHERE bank_statement_id=?').get(stmt.id);
    if (Math.abs(stmt.amount) < usedStmt.a + amount - 0.005) throw new HttpError(400, '流水可匹配金额不足');
    const usedLine = ctx.db.prepare('SELECT COALESCE(SUM(amount),0) a FROM bank_match WHERE voucher_line_id=?').get(line.id);
    const lineAmount = line.direction === 'debit' ? line.amount : -line.amount;
    if (Math.abs(lineAmount) < usedLine.a + amount - 0.005) throw new HttpError(400, '分录可匹配金额不足');
    // 方向一致校验：流水收支方向应与分录方向一致（收=借，付=贷）
    const stmtSign = stmt.amount >= 0 ? 'debit' : 'credit';
    if (stmtSign !== line.direction) throw new HttpError(400, '流水方向与分录方向不一致，不能匹配');
    ctx.db.prepare(
      `INSERT INTO bank_match(company_id, bank_statement_id, voucher_line_id, amount, matched_by, note)
       VALUES(?,?,?,?,?,?)`
    ).run(company.id, stmt.id, line.id, amount, ctx.user.id, b.note || null);
    ctx.audit('bank_match', 'bank_statement', stmt.id, { voucher_line_id: line.id, amount });
    return { ok: true };
  });

  // 撤销勾对
  router.post('/api/bank/match/:id/reverse', (ctx) => {
    const company = ctx.loadCompany();
    const m = ctx.db.prepare('SELECT * FROM bank_match WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!m) throw new HttpError(404, '勾对记录不存在');
    ctx.db.prepare('DELETE FROM bank_match WHERE id=?').run(m.id);
    ctx.audit('bank_match_reverse', 'bank_match', m.id, {});
    return { ok: true };
  });

  // 余额调节表
  router.get('/api/bank/reconciliation', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    const bankAccountId = Number(q.bank_account_id);
    if (!bankAccountId) throw new HttpError(400, '请指定银行账户');
    const ba = ctx.db.prepare('SELECT * FROM bank_account WHERE id=? AND company_id=?').get(bankAccountId, company.id);
    if (!ba) throw new HttpError(404, '银行账户不存在');

    // 账面余额 = 期初账面 + 已记账分录净额（按银行账户区分）
    const mv = ctx.db.prepare(
      `SELECT SUM(CASE WHEN vl.direction='debit' THEN vl.amount ELSE -vl.amount END) net
       FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND (vl.bank_account_id=? OR (vl.bank_account_id IS NULL AND vl.account_id=?))`
    ).get(company.id, bankAccountId, ba.account_id);
    const bookBalance = round2(ba.opening_book_balance + (mv.net || 0));

    // 对账单余额 = 期初对账单 + 流水合计
    const st = ctx.db.prepare('SELECT COALESCE(SUM(amount),0) s FROM bank_statement WHERE company_id=? AND bank_account_id=?').get(company.id, bankAccountId);
    const statementBalance = round2(ba.opening_statement_balance + (st.s || 0));

    // 未达项（按带符号金额正确区分红字；按银行账户区分）
    const vlines = ctx.db.prepare(
      `SELECT vl.*, v.voucher_date, v.voucher_no FROM voucher_line vl JOIN voucher v ON v.id=vl.voucher_id
       WHERE v.company_id=? AND v.status='posted' AND (vl.bank_account_id=? OR (vl.bank_account_id IS NULL AND vl.account_id=?))`
    ).all(company.id, bankAccountId, ba.account_id);
    const lineMatched = new Map();
    for (const m of ctx.db.prepare('SELECT voucher_line_id, SUM(amount) a FROM bank_match WHERE company_id=? GROUP BY voucher_line_id').all(company.id)) {
      lineMatched.set(m.voucher_line_id, m.a);
    }
    const bookNotBank = { receipt: [], payment: [] }; // 账收银未收 / 账付银未付
    for (const l of vlines) {
      const signed = l.direction === 'debit' ? l.amount : -l.amount; // 收正付负（红字反向）
      const matched = round2(lineMatched.get(l.id) || 0);
      const matchedSigned = l.direction === 'debit' ? matched : -matched;
      const remaining = round2(signed - matchedSigned);
      if (remaining > 0.005) {
        bookNotBank.receipt.push({ voucher_line_id: l.id, date: l.voucher_date, amount: remaining, voucher_no: l.voucher_no });
      } else if (remaining < -0.005) {
        bookNotBank.payment.push({ voucher_line_id: l.id, date: l.voucher_date, amount: -remaining, voucher_no: l.voucher_no });
      }
    }
    const stmtMatched = new Map();
    for (const m of ctx.db.prepare('SELECT bank_statement_id, SUM(amount) a FROM bank_match WHERE company_id=? GROUP BY bank_statement_id').all(company.id)) {
      stmtMatched.set(m.bank_statement_id, m.a);
    }
    const bankNotBook = { receipt: [], payment: [] }; // 银收账未收 / 银付账未付
    for (const s of ctx.db.prepare(`SELECT * FROM bank_statement WHERE company_id=? AND bank_account_id=? AND matched_status!='opening'`).all(company.id, bankAccountId)) {
      const matched = round2(stmtMatched.get(s.id) || 0);
      const remaining = round2(s.amount - (s.amount >= 0 ? matched : -matched));
      if (remaining > 0.005) {
        bankNotBook.receipt.push({ statement_no: s.statement_no, date: s.statement_date, amount: remaining, summary: s.summary });
      } else if (remaining < -0.005) {
        bankNotBook.payment.push({ statement_no: s.statement_no, date: s.statement_date, amount: -remaining, summary: s.summary });
      }
    }

    const adjBook = round2(bookBalance + bankNotBook.receipt.reduce((s, x) => s + x.amount, 0) - bankNotBook.payment.reduce((s, x) => s + x.amount, 0));
    const adjStatement = round2(statementBalance + bookNotBank.receipt.reduce((s, x) => s + x.amount, 0) - bookNotBank.payment.reduce((s, x) => s + x.amount, 0));
    return {
      bank_account: ba, book_balance: bookBalance, statement_balance: statementBalance,
      book_not_bank: bookNotBank, bank_not_book: bankNotBook,
      adjusted_book: adjBook, adjusted_statement: adjStatement,
      balanced: Math.abs(adjBook - adjStatement) < 0.005,
    };
  });
}

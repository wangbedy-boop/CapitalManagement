// server/modules/voucher.js — 凭证录入、审核、记账、红字、作废
import { HttpError, round2, periodOf, isValidDate } from '../util.js';
import { assertNotLocked, checkLocked } from '../services/lock.js';

// 凭证状态机
const FLOW = {
  draft: { label: '草稿', next: ['submitted', 'void'] },
  submitted: { label: '已提交', next: ['approved', 'draft', 'void'] },
  approved: { label: '已审核', next: ['posted', 'draft'] },
  posted: { label: '已记账', next: [] },
  void: { label: '已作废', next: [] },
};

export function formatVoucherNo(prefix, no) {
  return `${prefix}-${String(no).padStart(4, '0')}`;
}

export function formatTempNo(id) {
  return `临时-${String(id).padStart(4, '0')}`;
}

// 凭证字方案 → 允许的凭证字列表
export function voucherTypes(scheme) {
  switch (scheme) {
    case 'triple': return ['收', '付', '转'];
    case 'five': return ['现收', '现付', '银收', '银付', '转'];
    default: return ['记'];
  }
}

// 凭证显示编号：已记账用正式号，其余用临时标识
export function voucherDisplayNo(v, prefix) {
  if (v.status === 'posted' && v.voucher_no != null) return formatVoucherNo(v.voucher_type || prefix, v.voucher_no);
  return v.temp_no || formatTempNo(v.id);
}

function loadVoucher(db, id, companyId) {
  const v = db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(id, companyId);
  if (!v) throw new HttpError(404, '凭证不存在');
  return v;
}

function loadLines(db, voucherId) {
  return db.prepare(
    `SELECT vl.*, a.code AS account_code, a.name AS account_name, a.category, a.direction AS account_direction,
       p.name AS party_name, e.name AS employee_name, d.name AS department_name, pr.name AS project_name
     FROM voucher_line vl JOIN account a ON a.id=vl.account_id
     LEFT JOIN party p ON p.id=vl.aux_party_id
     LEFT JOIN employee e ON e.id=vl.aux_employee_id
     LEFT JOIN department d ON d.id=vl.aux_department_id
     LEFT JOIN project pr ON pr.id=vl.aux_project_id
     WHERE vl.voucher_id=? ORDER BY vl.line_no`
  ).all(voucherId);
}

// 附加显示编号、经办人姓名与冲销/更正关联信息
function withLinkInfo(db, v, company) {
  const out = { ...v, display_no: voucherDisplayNo(v, company.voucher_prefix) };
  // 各环节经办人姓名（制单/提交/审核/记账/作废）
  const actorFields = [
    ['created_by', 'created_name'], ['submitted_by', 'submitted_name'],
    ['approved_by', 'approved_name'], ['posted_by', 'posted_name'],
    ['voided_by', 'voided_name'],
  ];
  for (const [idField, nameField] of actorFields) {
    if (out[idField]) {
      const u = db.prepare('SELECT name FROM user WHERE id=?').get(out[idField]);
      if (u) out[nameField] = u.name;
    }
  }
  const linkId = v.correction_of || v.reverse_of;
  if (linkId) {
    const link = db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(linkId, company.id);
    if (link) {
      out.link_display_no = voucherDisplayNo(link, company.voucher_prefix);
      out.link_summary = link.summary;
    }
  }
  return out;
}

// 校验并解析"关联原凭证"
export function resolveLinkId(db, companyId, linkVoucherId) {
  if (!linkVoucherId) return null;
  const link = db.prepare("SELECT id FROM voucher WHERE id=? AND company_id=? AND status='posted'").get(Number(linkVoucherId), companyId);
  if (!link) throw new HttpError(400, '关联原凭证不存在或尚未记账');
  return Number(linkVoucherId);
}

// 按账套+期间+凭证类别取下一正式编号
function nextVoucherNo(db, companyId, period, voucherType) {
  const max = db.prepare(
    "SELECT MAX(voucher_no) m FROM voucher WHERE company_id=? AND period=? AND voucher_type=? AND status='posted'"
  ).get(companyId, period, voucherType);
  return (max.m || 0) + 1;
}

// 校验一张凭证的分录
export function validateVoucher(db, companyId, lines, { checkPeriodClosed = true } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, '凭证没有分录');
  const errors = [];
  let debitTotal = 0, creditTotal = 0;
  const usedLines = [];
  lines.forEach((L, i) => {
    const amount = round2(Number(L.amount));
    if (isNaN(amount) || amount === 0) { errors.push(`第 ${i + 1} 行金额为空或为零`); return; }
    if (L.direction !== 'debit' && L.direction !== 'credit') { errors.push(`第 ${i + 1} 行借贷方向错误`); return; }
    if (L.direction === 'debit' && L.direction === 'credit') return;
    const account = db.prepare('SELECT * FROM account WHERE id=? AND company_id=?').get(L.account_id, companyId);
    if (!account) { errors.push(`第 ${i + 1} 行科目不存在`); return; }
    if (!account.is_leaf) { errors.push(`第 ${i + 1} 行科目 ${account.code} 不是末级科目，不能记账`); }
    if (!account.is_active) { errors.push(`第 ${i + 1} 行科目 ${account.code} 已停用`); }
    // 辅助核算必填检查
    let aux;
    try { aux = JSON.parse(account.aux_config || '[]'); } catch { aux = []; }
    for (const a of aux) {
      if (!a.required) continue;
      const filled = a.type === 'party' ? !!L.aux_party_id
        : a.type === 'employee' ? !!L.aux_employee_id
        : a.type === 'department' ? !!L.aux_department_id
        : a.type === 'project' ? !!L.aux_project_id : false;
      if (!filled) errors.push(`第 ${i + 1} 行科目 ${account.code} 需要填写${auxTypeName(a)}`);
    }
    if (L.direction === 'debit') debitTotal += amount; else creditTotal += amount;
    usedLines.push({ ...L, amount });
  });
  if (usedLines.length === 0) errors.push('凭证没有有效金额');
  if (Math.abs(debitTotal - creditTotal) > 0.005) {
    errors.push(`借贷不平衡：借方 ${debitTotal.toFixed(2)}，贷方 ${creditTotal.toFixed(2)}，相差 ${(debitTotal - creditTotal).toFixed(2)} 元`);
  }
  return { errors, debitTotal: round2(debitTotal), creditTotal: round2(creditTotal), lines: usedLines };
}

// 核算对象分组键：科目 + 银行账户 + 已启用辅助核算维度（摘要/备注/行号不参与区分）
function bizKeyOf(L) {
  return [L.account_id, L.bank_account_id || '', L.aux_party_id || '', L.aux_employee_id || '', L.aux_department_id || '', L.aux_project_id || ''].join('|');
}

// 检查整张凭证是否所有有效分录落在同一核算对象且借贷完全抵消
function checkSelfOffset(db, companyId, lines) {
  const indexed = [];
  lines.forEach((L, i) => { if (L.account_id && Number(L.amount) !== 0) indexed.push({ L, no: i + 1 }); });
  if (indexed.length < 2) return null;
  const keys = new Set(indexed.map((x) => bizKeyOf(x.L)));
  if (keys.size !== 1) return null;
  const acc = db.prepare('SELECT code, name FROM account WHERE id=? AND company_id=?').get(indexed[0].L.account_id, companyId);
  const nos = indexed.map((x) => x.no);
  const range = nos.length <= 1 ? `第 ${nos[0]} 行` : `第 ${nos[0]}～${nos[nos.length - 1]} 行`;
  return `${range}均使用「${acc ? acc.code + ' ' + acc.name : '同一科目'}」，借贷相抵后该科目没有变化。请核对贷方科目；如为银行提现，请选择实际付款的银行存款科目及账户。`;
}

// 提交/审核/记账用严格校验：借贷平衡 + 同一核算对象完全抵消
export function validateForSubmit(db, companyId, lines, opts = {}) {
  const check = validateVoucher(db, companyId, lines, opts);
  if (!check.errors.length) {
    const offsetErr = checkSelfOffset(db, companyId, check.lines);
    if (offsetErr) check.errors.push(offsetErr);
  }
  return check;
}

function auxTypeName(a) {
  const map = { party: '往来单位', employee: '员工', department: '部门', project: '项目' };
  return map[a.type] || '辅助资料';
}

function isPeriodOpen(db, companyId, period) {
  const p = db.prepare('SELECT * FROM accounting_period WHERE company_id=? AND period=?').get(companyId, period);
  if (p && p.status === 'closed') return false;
  return true;
}

// 记账成功后同步 business_source 状态：本凭证 → posted；若为更正/冲销凭证，原凭证 → corrected
function markBusinessSourcePosted(db, v) {
  db.prepare(`UPDATE business_source SET status='posted' WHERE voucher_id=?`).run(v.id);
  const linkId = v.correction_of || v.reverse_of;
  if (linkId) {
    db.prepare(`UPDATE business_source SET status='corrected' WHERE voucher_id=?`).run(linkId);
  }
}

// 期间过滤：优先单月 period（向后兼容），否则按 period_from / period_to 区间
function voucherPeriodFilter(q) {
  if (q.period) return { clause: 'period = ?', args: [q.period] };
  const clauses = [];
  const args = [];
  if (q.period_from) { clauses.push('period >= ?'); args.push(q.period_from); }
  if (q.period_to) { clauses.push('period <= ?'); args.push(q.period_to); }
  return { clause: clauses.join(' AND '), args };
}

export function register(router) {
  // 凭证列表（过滤）
  router.get('/api/voucher', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (q.period_from && q.period_to && q.period_from > q.period_to) throw new HttpError(400, '起始期间不能大于结束期间');
    const pf = voucherPeriodFilter(q);
    let sql = 'SELECT v.* FROM voucher v WHERE v.company_id=?';
    const args = [company.id];
    if (pf.clause) { sql += ' AND ' + pf.clause; args.push(...pf.args); }
    if (q.status) { sql += ' AND v.status=?'; args.push(q.status); }
    if (q.keyword) {
      sql += ' AND (v.summary LIKE ? OR CAST(v.voucher_no AS TEXT)=? OR v.temp_no LIKE ?)';
      const kw = `%${q.keyword}%`;
      args.push(kw, q.keyword, kw);
    }
    sql += ' ORDER BY v.period DESC, v.voucher_date DESC, v.voucher_no DESC, v.id DESC';
    let rows = ctx.db.prepare(sql).all(...args);
    if (q.limit) rows = rows.slice(0, Number(q.limit));
    return { vouchers: rows.map((v) => withLinkInfo(ctx.db, v, company)) };
  });

  // 待办：各状态凭证数量
  router.get('/api/voucher/todo', (ctx) => {
    const company = ctx.loadCompany();
    const q = ctx.query || {};
    if (q.period_from && q.period_to && q.period_from > q.period_to) throw new HttpError(400, '起始期间不能大于结束期间');
    const pf = voucherPeriodFilter(q);
    const rows = ctx.db.prepare(
      `SELECT status, COUNT(*) c FROM voucher WHERE company_id=? ${pf.clause ? 'AND ' + pf.clause : ''} GROUP BY status`
    ).all(company.id, ...pf.args);
    const map = { draft: 0, submitted: 0, approved: 0, posted: 0, void: 0 };
    for (const r of rows) map[r.status] = r.c;
    return map;
  });

  // 下一凭证号（预览）
  router.get('/api/voucher/next-no', (ctx) => {
    const company = ctx.loadCompany();
    const period = ctx.query.period || periodOf(ctx.query.date);
    if (!period) throw new HttpError(400, '请指定期间');
    return { next_no: nextVoucherNo(ctx.db, company.id, period, company.voucher_prefix), prefix: company.voucher_prefix, period };
  });

  // 凭证详情
  router.get('/api/voucher/:id', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    const lines = loadLines(ctx.db, v.id);
    return { voucher: withLinkInfo(ctx.db, v, company), lines };
  });

  // 凭证操作留痕（谁在何时做了什么）
  router.get('/api/voucher/:id/trace', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    const trace = ctx.db.prepare(
      "SELECT id, username, action, detail, created_at FROM audit_log WHERE company_id=? AND entity='voucher' AND entity_id=? ORDER BY id"
    ).all(company.id, v.id);
    return { voucher: withLinkInfo(ctx.db, v, company), trace };
  });

  // 新建/保存草稿
  router.post('/api/voucher', (ctx) => {
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const company = ctx.loadCompany();
    const b = ctx.body || {};
    if (!b.voucher_date) throw new HttpError(400, '请填写会计日期');
    if (!isValidDate(b.voucher_date)) throw new HttpError(400, '会计日期格式错误');
    const period = periodOf(b.voucher_date);
    if (!isPeriodOpen(ctx.db, company.id, period)) throw new HttpError(400, `期间 ${period} 已结账，不能录入凭证`);
    assertNotLocked(ctx.db, company.id, b.voucher_date);

    const lines = b.lines || [];
    const check = validateVoucher(ctx.db, company.id, lines, { checkPeriodClosed: false });
    // 草稿保存允许借贷不平衡，但需标记；这里先校验科目等硬错误
    const hardErrors = check.errors.filter((e) => !e.startsWith('借贷不平衡'));
    if (hardErrors.length && b.status !== 'draft') {
      // 提交时才强制借贷平衡
    }

    const status = b.submit ? 'submitted' : 'draft';
    const isRed = check.lines.some((l) => l.amount < 0) ? 1 : 0;
    const voucherType = b.voucher_type || company.voucher_prefix;
    if (!voucherTypes(company.voucher_scheme).includes(voucherType)) throw new HttpError(400, `凭证字 ${voucherType} 不在允许范围内`);
    const linkId = resolveLinkId(ctx.db, company.id, b.link_voucher_id);
    const info = ctx.db.prepare(
      `INSERT INTO voucher(company_id, period, voucher_type, voucher_date, business_date, summary, attach_count, status, is_red, correction_of, reverse_of, created_by)
       VALUES(?,?,?,?,?,?,0,?,?,?,?,?)`
    ).run(company.id, period, voucherType, b.voucher_date, b.business_date || null, b.summary || '', status, isRed, linkId, (isRed && linkId) ? linkId : null, ctx.user.id);
    const vid = Number(info.lastInsertRowid);
    ctx.db.prepare('UPDATE voucher SET temp_no=? WHERE id=?').run(formatTempNo(vid), vid);
    insertLines(ctx.db, vid, check.lines);
    ctx.audit('create_voucher', 'voucher', vid, { period, date: b.voucher_date, lines: check.lines.length, status });

    if (status === 'submitted') {
      // 提交时严格校验（含完全抵消检查）
      const strict = validateForSubmit(ctx.db, company.id, lines);
      if (strict.errors.length) {
        ctx.db.prepare(`UPDATE voucher SET status='draft', reject_reason=? WHERE id=?`).run(strict.errors.join('；'), vid);
        throw new HttpError(400, '凭证校验未通过：' + strict.errors.join('；'), { voucherId: vid });
      }
      ctx.db.prepare(`UPDATE voucher SET submitted_by=?, submitted_at=datetime('now','localtime'), reject_reason=NULL WHERE id=?`).run(ctx.user.id, vid);
    }
    return { id: vid, voucher: ctx.db.prepare('SELECT * FROM voucher WHERE id=?').get(vid) };
  });

  // 更新草稿
  router.put('/api/voucher/:id', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status !== 'draft') throw new HttpError(400, '只有草稿或已退回的凭证可以修改');
    const caps = ctx.caps();
    if (v.created_by !== ctx.user.id && !caps.has('master_data')) throw new HttpError(403, '只能修改本人草稿');
    const b = ctx.body || {};
    if (b.voucher_date) {
      const period = periodOf(b.voucher_date);
      if (!isPeriodOpen(ctx.db, company.id, period)) throw new HttpError(400, `期间 ${period} 已结账`);
    }
    // 修改业务日期时，同时校验原日期与目标日期是否被锁定
    assertNotLocked(ctx.db, company.id, v.voucher_date);
    if (b.voucher_date && b.voucher_date !== v.voucher_date) assertNotLocked(ctx.db, company.id, b.voucher_date);
    const period = periodOf(b.voucher_date || v.voucher_date);
    const lines = b.lines !== undefined ? b.lines : loadLines(ctx.db, v.id).map(toLineInput);
    const check = validateVoucher(ctx.db, company.id, lines, { checkPeriodClosed: false });
    const isRed = check.lines.some((l) => l.amount < 0) ? 1 : 0;
    const voucherType = b.voucher_type || v.voucher_type || company.voucher_prefix;
    if (!voucherTypes(company.voucher_scheme).includes(voucherType)) throw new HttpError(400, `凭证字 ${voucherType} 不在允许范围内`);
    let correctionOf = v.correction_of, reverseOf = v.reverse_of;
    if (b.link_voucher_id !== undefined) {
      const linkId = resolveLinkId(ctx.db, company.id, b.link_voucher_id);
      correctionOf = linkId;
      reverseOf = (isRed && linkId) ? linkId : null;
    }
    ctx.db.prepare(
      `UPDATE voucher SET voucher_date=?, business_date=?, summary=?, period=?, is_red=?, voucher_type=?, correction_of=?, reverse_of=?, updated_at=datetime('now','localtime') WHERE id=?`
    ).run(b.voucher_date || v.voucher_date, b.business_date !== undefined ? b.business_date : v.business_date, b.summary !== undefined ? b.summary : v.summary, period, isRed, voucherType, correctionOf, reverseOf, v.id);
    if (b.lines !== undefined) {
      ctx.db.prepare('DELETE FROM voucher_line WHERE voucher_id=?').run(v.id);
      insertLines(ctx.db, v.id, check.lines);
    }
    ctx.audit('update_voucher', 'voucher', v.id, { period });
    return { voucher: ctx.db.prepare('SELECT * FROM voucher WHERE id=?').get(v.id) };
  });

  // 提交审核
  router.post('/api/voucher/:id/submit', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status !== 'draft') throw new HttpError(400, '只有草稿可以提交');
    const caps = ctx.caps();
    if (!caps.has('voucher_submit')) throw new HttpError(403, '无提交权限');
    const lines = loadLines(ctx.db, v.id).map(toLineInput);
    const check = validateForSubmit(ctx.db, company.id, lines);
    if (check.errors.length) throw new HttpError(400, '凭证校验未通过：' + check.errors.join('；'));
    if (!isPeriodOpen(ctx.db, company.id, v.period)) throw new HttpError(400, `期间 ${v.period} 已结账`);
    ctx.db.prepare(`UPDATE voucher SET status='submitted', submitted_by=?, submitted_at=datetime('now','localtime'), reject_reason=NULL WHERE id=?`).run(ctx.user.id, v.id);
    ctx.audit('submit_voucher', 'voucher', v.id, {});
    return { status: 'submitted' };
  });

  // 审核通过
  router.post('/api/voucher/:id/review', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status !== 'submitted') throw new HttpError(400, '只有已提交的凭证可以审核');
    const caps = ctx.caps();
    if (!caps.has('voucher_review')) throw new HttpError(403, '无审核权限');
    if (v.created_by === ctx.user.id) throw new HttpError(400, '不能审核自己填制的凭证');
    // 审核前重新校验（含完全抵消）
    const lines = loadLines(ctx.db, v.id).map(toLineInput);
    const check = validateForSubmit(ctx.db, company.id, lines);
    if (check.errors.length) throw new HttpError(400, '凭证校验未通过：' + check.errors.join('；'));
    ctx.db.prepare(`UPDATE voucher SET status='approved', approved_by=?, approved_at=datetime('now','localtime'), reject_reason=NULL WHERE id=?`).run(ctx.user.id, v.id);
    ctx.audit('review_voucher', 'voucher', v.id, {});
    return { status: 'approved' };
  });

  // 退回（注明原因）
  router.post('/api/voucher/:id/reject', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status !== 'submitted' && v.status !== 'approved') throw new HttpError(400, '当前状态不能退回');
    const caps = ctx.caps();
    if (!caps.has('voucher_review')) throw new HttpError(403, '无审核权限');
    const reason = (ctx.body || {}).reason || '未说明原因';
    ctx.db.prepare(`UPDATE voucher SET status='draft', reject_reason=?, approved_by=NULL, approved_at=NULL WHERE id=?`).run(reason, v.id);
    ctx.db.prepare(`UPDATE business_source SET status='returned' WHERE voucher_id=?`).run(v.id);
    ctx.audit('reject_voucher', 'voucher', v.id, { reason });
    return { status: 'draft' };
  });

  // 撤销审核（未记账时修改前先撤销审核）
  router.post('/api/voucher/:id/unreview', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status !== 'approved') throw new HttpError(400, '只有已审核未记账的凭证可以撤销审核');
    const caps = ctx.caps();
    if (!caps.has('voucher_review')) throw new HttpError(403, '无审核权限');
    ctx.db.prepare(`UPDATE voucher SET status='draft', approved_by=NULL, approved_at=NULL, reject_reason='已撤销审核' WHERE id=?`).run(v.id);
    ctx.audit('unreview_voucher', 'voucher', v.id, {});
    return { status: 'draft' };
  });

  // 记账
  router.post('/api/voucher/:id/post', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status === 'posted') return { status: 'posted', voucher_no: v.voucher_no, duplicate: true, display: formatVoucherNo(v.voucher_type, v.voucher_no) };
    if (v.status !== 'approved') throw new HttpError(400, '只有已审核的凭证可以记账');
    const caps = ctx.caps();
    if (!caps.has('voucher_post')) throw new HttpError(403, '无记账权限');
    if (!isPeriodOpen(ctx.db, company.id, v.period)) throw new HttpError(400, `期间 ${v.period} 已结账，不能记账`);
    assertNotLocked(ctx.db, company.id, v.voucher_date);
    // 记账前重新校验（含完全抵消）
    const lines = loadLines(ctx.db, v.id).map(toLineInput);
    const check = validateForSubmit(ctx.db, company.id, lines);
    if (check.errors.length) throw new HttpError(400, '凭证校验未通过：' + check.errors.join('；'));
    // 记账时确定连续编号（账套+期间+类别，事务内防重号）
    let voucherNo;
    ctx.db.exec('BEGIN IMMEDIATE');
    try {
      voucherNo = nextVoucherNo(ctx.db, company.id, v.period, v.voucher_type);
      ctx.db.prepare(`UPDATE voucher SET status='posted', voucher_no=?, posted_by=?, posted_at=datetime('now','localtime') WHERE id=?`).run(voucherNo, ctx.user.id, v.id);
      markBusinessSourcePosted(ctx.db, v);
      ctx.db.exec('COMMIT');
    } catch (e) {
      ctx.db.exec('ROLLBACK');
      throw e;
    }
    ctx.audit('post_voucher', 'voucher', v.id, { voucher_no: voucherNo });
    return { status: 'posted', voucher_no: voucherNo, display: formatVoucherNo(v.voucher_type, voucherNo) };
  });

  // 作废未记账凭证
  router.post('/api/voucher/:id/void', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    if (v.status === 'posted') throw new HttpError(400, '已记账凭证不能作废，只能按规定办理更正');
    const caps = ctx.caps();
    if (!caps.has('voucher_void')) throw new HttpError(403, '无作废权限');
    assertNotLocked(ctx.db, company.id, v.voucher_date);
    const reason = (ctx.body || {}).reason || '';
    ctx.db.prepare(`UPDATE voucher SET status='void', voided_by=?, voided_at=datetime('now','localtime'), reject_reason=? WHERE id=?`).run(ctx.user.id, reason, v.id);
    ctx.db.prepare(`UPDATE business_source SET status='voided' WHERE voucher_id=?`).run(v.id);
    ctx.audit('void_voucher', 'voucher', v.id, { reason });
    return { status: 'void' };
  });

  // 复制凭证（不带审核结果/核销/对账标记）
  router.post('/api/voucher/:id/copy', (ctx) => {
    const company = ctx.loadCompany();
    const v = loadVoucher(ctx.db, ctx.params.id, company.id);
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无制单权限');
    const lines = loadLines(ctx.db, v.id).map((l) => ({
      direction: l.direction, account_id: l.account_id, amount: l.amount,
      summary: l.summary, aux_party_id: l.aux_party_id, aux_employee_id: l.aux_employee_id,
      aux_department_id: l.aux_department_id, aux_project_id: l.aux_project_id,
      item_no: null, occur_date: null, due_date: null, cash_flow_type: null,
    }));
    const info = ctx.db.prepare(
      `INSERT INTO voucher(company_id, period, voucher_type, voucher_date, business_date, summary, attach_count, status, is_red, created_by)
       VALUES(?,?,?,?,?,?,0,'draft',?,?)`
    ).run(company.id, v.period, company.voucher_prefix, v.voucher_date, v.business_date, v.summary, v.is_red, ctx.user.id);
    const vid = Number(info.lastInsertRowid);
    ctx.db.prepare('UPDATE voucher SET temp_no=? WHERE id=?').run(formatTempNo(vid), vid);
    insertLines(ctx.db, vid, lines);
    ctx.audit('copy_voucher', 'voucher', vid, { from: v.id });
    return { id: vid, voucher: ctx.db.prepare('SELECT * FROM voucher WHERE id=?').get(vid) };
  });

  // 批量记账（先列出待处理，返回成功/待处理）
  router.post('/api/voucher/batch-post', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_post')) throw new HttpError(403, '无记账权限');
    const ids = (ctx.body || {}).ids;
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, '请选择凭证');
    const results = [];
    ctx.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        const v = loadVoucher(ctx.db, id, company.id);
        if (v.status === 'posted') { results.push({ id, status: 'posted', note: '已记账' }); continue; }
        if (v.status !== 'approved') { results.push({ id, status: v.status, note: '未审核' }); continue; }
        if (!isPeriodOpen(ctx.db, company.id, v.period)) { results.push({ id, status: v.status, note: '期间已结账' }); continue; }
        const blocked = checkLocked(ctx.db, company.id, v.voucher_date);
        if (blocked) { results.push({ id, status: v.status, note: blocked.message }); continue; }
        const voucherNo = nextVoucherNo(ctx.db, company.id, v.period, v.voucher_type);
        ctx.db.prepare(`UPDATE voucher SET status='posted', voucher_no=?, posted_by=?, posted_at=datetime('now','localtime') WHERE id=?`).run(voucherNo, ctx.user.id, v.id);
        markBusinessSourcePosted(ctx.db, v);
        results.push({ id, status: 'posted', voucher_no: voucherNo, display: formatVoucherNo(v.voucher_type, voucherNo) });
      }
      ctx.db.exec('COMMIT');
    } catch (e) {
      ctx.db.exec('ROLLBACK');
      throw e;
    }
    return { results };
  });
}

function toLineInput(l) {
  return {
    direction: l.direction, account_id: l.account_id, amount: l.amount, summary: l.summary,
    aux_party_id: l.aux_party_id, aux_employee_id: l.aux_employee_id, aux_department_id: l.aux_department_id,
    aux_project_id: l.aux_project_id, item_no: l.item_no, occur_date: l.occur_date, due_date: l.due_date,
    cash_flow_type: l.cash_flow_type,
    tax_rate_id: l.tax_rate_id, tax_rate_name: l.tax_rate_name, tax_rate: l.tax_rate,
    tax_base_amount: l.tax_base_amount, tax_amount: l.tax_amount,
    bank_account_id: l.bank_account_id,
  };
}

export function insertLines(db, voucherId, lines) {
  const ins = db.prepare(
    `INSERT INTO voucher_line(voucher_id, line_no, direction, account_id, amount, summary,
      aux_party_id, aux_employee_id, aux_department_id, aux_project_id, item_no, occur_date, due_date, cash_flow_type,
      tax_rate_id, tax_rate_name, tax_rate, tax_base_amount, tax_amount, bank_account_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  lines.forEach((L, i) => {
    ins.run(
      voucherId, i + 1, L.direction, L.account_id, round2(Number(L.amount)), L.summary || null,
      L.aux_party_id || null, L.aux_employee_id || null, L.aux_department_id || null, L.aux_project_id || null,
      L.item_no || null, L.occur_date || null, L.due_date || null, L.cash_flow_type || null,
      L.tax_rate_id || null, L.tax_rate_name || null, L.tax_rate ?? null, L.tax_base_amount ?? null, L.tax_amount ?? null,
      L.bank_account_id || null
    );
  });
}

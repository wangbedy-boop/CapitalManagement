// server/modules/business.js — 业务来源入口（后续模块接入，第一版提供接收/追溯/幂等）
import { HttpError, periodOf, isValidDate } from '../util.js';
import { validateForSubmit, insertLines, formatTempNo, resolveLinkId } from './voucher.js';
import { assertNotLocked } from '../services/lock.js';

// 提交业务单据（幂等）：生成草稿凭证 + business_source，供 POST /api/business/submit 与
// 后续各业务模块（sale.js 等）共用。任何业务模块都不得直接 INSERT INTO voucher。
// opts.capability：调用方要求的能力，缺省为 voucher_create（制单）；销售模块可传 sale_invoice 等，
// 使销售主管等无需制单权也能「推财务」生成待审核草稿凭证。
export function submitBusinessVoucher(ctx, payload, opts = {}) {
  const company = ctx.loadCompany();
  const b = payload || {};

  // 权限校验：生成草稿凭证即视为制单（可由调用方指定更具体的能力）
  const caps = ctx.caps();
  const requiredCap = opts.capability || 'voucher_create';
  if (!caps.has(requiredCap)) throw new HttpError(403, '无权限提交业务单据');

  if (!b.module || !b.biz_no) throw new HttpError(400, '请提供业务来源模块和单据号');
  if (!isValidDate(b.voucher_date)) throw new HttpError(400, '日期无效');

  const period = periodOf(b.voucher_date);
  // 期间开放校验
  const ap = ctx.db.prepare('SELECT status FROM accounting_period WHERE company_id=? AND period=?').get(company.id, period);
  if (ap && ap.status === 'closed') throw new HttpError(400, `期间 ${period} 已结账，不能提交业务单据`);
  // 日期锁账校验（含交易锁定截止日）
  assertNotLocked(ctx.db, company.id, b.voucher_date);

  const lines = b.lines || [];
  if (!lines.length) throw new HttpError(400, '业务没有分录');
  // 复用凭证模块严格校验（借贷平衡 + 同一核算对象完全抵消 + 科目/辅助必填）
  const check = validateForSubmit(ctx.db, company.id, lines);
  if (check.errors.length) throw new HttpError(400, '业务校验未通过：' + check.errors.join('；'));

  // 红字/更正/冲销关联：仅允许关联已记账原凭证
  const isRed = b.is_red ? 1 : (check.lines.some((l) => Number(l.amount) < 0) ? 1 : 0);
  const correctionOf = b.correction_of ? resolveLinkId(ctx.db, company.id, b.correction_of) : null;
  const reverseOf = b.reverse_of ? resolveLinkId(ctx.db, company.id, b.reverse_of) : null;

  const summary = b.summary || `业务来源：${b.module} ${b.biz_no}`;
  const bizNo = String(b.biz_no);

  const existing = ctx.db.prepare(
    `SELECT * FROM business_source WHERE company_id=? AND module=? AND biz_no=?`
  ).get(company.id, b.module, bizNo);

  if (existing) {
    // 财务退回后重提：business_source=returned 且凭证=draft（已退回），或凭证=void（已作废）时，
    // 允许更新原待审凭证分录并将 business_source 重置为 pending；其余状态（pending/submitted/approved/posted）严格幂等。
    const v = existing.voucher_id
      ? ctx.db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(existing.voucher_id, company.id)
      : null;
    const resubmittable = v && (v.status === 'void' || (v.status === 'draft' && existing.status === 'returned'));
    if (resubmittable) {
      ctx.db.prepare(
        `UPDATE voucher SET voucher_date=?, period=?, summary=?, is_red=?, correction_of=?, reverse_of=?,
           status='draft', reject_reason=NULL, voided_by=NULL, voided_at=NULL, updated_at=datetime('now','localtime')
         WHERE id=?`
      ).run(b.voucher_date, period, summary, isRed, correctionOf, reverseOf, v.id);
      ctx.db.prepare('DELETE FROM voucher_line WHERE voucher_id=?').run(v.id);
      insertLines(ctx.db, v.id, check.lines);
      ctx.db.prepare(
        `UPDATE business_source SET status='pending', biz_detail=?, payload=?, voucher_id=? WHERE id=?`
      ).run(b.biz_detail || null, JSON.stringify(b), v.id, existing.id);
      ctx.audit('business_resubmit', 'business_source', existing.id, { module: b.module, biz_no: bizNo, voucher_id: v.id });
      return { duplicate: false, voucher_id: v.id, status: 'pending', business_source_id: existing.id, resubmitted: true };
    }
    // submitted / approved / posted 及尚未退回的 pending 等其余状态严格幂等，不重复生成凭证
    return { duplicate: true, id: existing.id, voucher_id: existing.voucher_id, status: existing.status };
  }

  // 生成草稿凭证（待审核，完整落库税率快照与银行账户）
  const info = ctx.db.prepare(
    `INSERT INTO voucher(company_id, period, voucher_type, voucher_date, business_date, summary, attach_count, status, is_red, correction_of, reverse_of, created_by)
     VALUES(?,?,?,?,?,?,0,'draft',?,?,?,?)`
  ).run(company.id, period, company.voucher_prefix, b.voucher_date, b.business_date || null, summary, isRed, correctionOf, reverseOf, ctx.user.id);
  const vid = Number(info.lastInsertRowid);
  ctx.db.prepare('UPDATE voucher SET temp_no=? WHERE id=?').run(formatTempNo(vid), vid);
  insertLines(ctx.db, vid, check.lines);
  const bsInfo = ctx.db.prepare(
    `INSERT INTO business_source(company_id, module, biz_no, biz_detail, voucher_id, status, payload) VALUES(?,?,?,?,?,'pending',?)`
  ).run(company.id, b.module, bizNo, b.biz_detail || null, vid, JSON.stringify(b));
  ctx.audit('business_submit', 'business_source', vid, { module: b.module, biz_no: bizNo });
  return { duplicate: false, voucher_id: vid, status: 'pending', business_source_id: Number(bsInfo.lastInsertRowid) };
}

export function register(router) {
  // 提交业务单据（幂等：同一 module+biz_no 只产生一次）
  router.post('/api/business/submit', (ctx) => submitBusinessVoucher(ctx, ctx.body || {}));

  // 业务来源列表
  router.get('/api/business', (ctx) => {
    const company = ctx.loadCompany();
    const rows = ctx.db.prepare(
      `SELECT bs.*, v.voucher_no, v.status AS voucher_status, v.period FROM business_source bs LEFT JOIN voucher v ON v.id=bs.voucher_id WHERE bs.company_id=? ORDER BY bs.id DESC`
    ).all(company.id);
    return { sources: rows };
  });

  // 业务来源详情（含凭证信息）
  router.get('/api/business/:id', (ctx) => {
    const company = ctx.loadCompany();
    const bs = ctx.db.prepare('SELECT * FROM business_source WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!bs) throw new HttpError(404, '业务来源不存在');
    let voucher = null, lines = [];
    if (bs.voucher_id) {
      voucher = ctx.db.prepare('SELECT * FROM voucher WHERE id=?').get(bs.voucher_id);
      lines = ctx.db.prepare(
        `SELECT vl.*, a.code, a.name FROM voucher_line vl JOIN account a ON a.id=vl.account_id WHERE vl.voucher_id=? ORDER BY vl.line_no`
      ).all(bs.voucher_id);
    }
    return { source: bs, voucher, lines };
  });
}

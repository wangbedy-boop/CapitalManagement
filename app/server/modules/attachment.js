// server/modules/attachment.js — 凭证附件（原始单据）
import { HttpError, nowStamp } from '../util.js';
import { ATTACH_DIR } from '../db.js';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.pdf': 'application/pdf', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.csv': 'text/csv', '.txt': 'text/plain', '.zip': 'application/zip',
};

export function register(router) {
  // 某凭证的附件列表
  router.get('/api/voucher/:id/attachments', (ctx) => {
    const company = ctx.loadCompany();
    const v = ctx.db.prepare('SELECT * FROM voucher WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!v) throw new HttpError(404, '凭证不存在');
    const rows = ctx.db.prepare('SELECT * FROM attachment WHERE voucher_id=? ORDER BY id').all(v.id);
    return { attachments: rows };
  });

  // 上传附件（base64）
  router.post('/api/attachment/upload', (ctx) => {
    const company = ctx.loadCompany();
    const caps = ctx.caps();
    if (!caps.has('voucher_create')) throw new HttpError(403, '无上传权限');
    const b = ctx.body || {};
    if (!b.data) throw new HttpError(400, '缺少文件内容');
    const fileName = String(b.file_name || 'attachment').replace(/[\\/:*?"<>|]/g, '_');
    const buf = Buffer.from(b.data, 'base64');
    if (buf.length === 0) throw new HttpError(400, '文件为空');
    mkdirSync(ATTACH_DIR, { recursive: true });
    const unique = `${company.id}_${Date.now()}_${randomBytes(4).toString('hex')}${extname(fileName) || '.bin'}`;
    const filePath = join(ATTACH_DIR, unique);
    writeFileSync(filePath, buf);
    const info = ctx.db.prepare(
      `INSERT INTO attachment(company_id, voucher_id, sale_doc_type, sale_doc_id, file_name, file_path, file_size, file_type, is_supplement, supplement_by, supplement_at, note, uploaded_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(company.id, b.voucher_id || null, b.sale_doc_type || null, b.sale_doc_id || null, fileName, filePath, buf.length, extname(fileName) || null, b.is_supplement ? 1 : 0, b.is_supplement ? ctx.user.id : null, b.is_supplement ? nowStamp() : null, b.note || null, ctx.user.id);
    ctx.audit('upload_attachment', 'attachment', Number(info.lastInsertRowid), { file_name: fileName, voucher_id: b.voucher_id });
    return { id: Number(info.lastInsertRowid), file_name: fileName };
  });

  // 下载/查看附件
  router.get('/api/attachment/:id', (ctx) => {
    const company = ctx.loadCompany();
    const att = ctx.db.prepare('SELECT * FROM attachment WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!att) throw new HttpError(404, '附件不存在');
    if (!existsSync(att.file_path)) throw new HttpError(404, '附件文件已失效');
    const data = readFileSync(att.file_path);
    const ext = extname(att.file_name).toLowerCase();
    ctx.res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(att.file_name)}`,
    });
    ctx.res.end(data);
    return undefined;
  });

  // 删除附件（仅未记账凭证或补充）
  router.delete('/api/attachment/:id', (ctx) => {
    const company = ctx.loadCompany();
    const att = ctx.db.prepare('SELECT * FROM attachment WHERE id=? AND company_id=?').get(ctx.params.id, company.id);
    if (!att) throw new HttpError(404, '附件不存在');
    ctx.db.prepare('DELETE FROM attachment WHERE id=?').run(att.id);
    ctx.audit('delete_attachment', 'attachment', att.id, { file_name: att.file_name });
    return { deleted: true };
  });
}

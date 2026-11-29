import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { ApiError, asRecord, parseId, sendFailure, sendSuccess } from './api-response.js';
import { AttachmentNameError, buildRenamedFileName } from '../files/attachment-name.js';

// scope 白名单：只允许改这些表的显示名列，列名不来自用户输入。
const ATTACHMENT_SCOPES = {
  product_image: { table: 'product_images', column: 'original_name' },
  product_packaging_image: { table: 'product_packaging_images', column: 'original_name' },
  product_video: { table: 'product_videos', column: 'original_name' },
  product_attachment: { table: 'product_attachments', column: 'original_name' },
  customer_product_attachment: { table: 'customer_product_attachments', column: 'original_name' },
  order_contract: { table: 'order_contracts', column: 'original_name' },
  order_detail_image: { table: 'order_detail_images', column: 'original_name' },
  payment_proof: { table: 'payment_proofs', column: 'original_name' },
  invoice_file: { table: 'finance_invoice_files', column: 'original_name' },
  sales_receipt_file: { table: 'sales_receipt_files', column: 'original_name' },
  company_attachment: { table: 'company_attachments', column: 'original_name' },
  supplier_catalog_file: { table: 'supplier_catalog_files', column: 'original_name' },
} as const;

export type AttachmentFileScope = keyof typeof ATTACHMENT_SCOPES;

export function isAttachmentFileScope(value: string): value is AttachmentFileScope {
  return Object.hasOwn(ATTACHMENT_SCOPES, value);
}

interface AttachmentRouteOptions {
  database: DatabaseSync;
}

export async function registerAttachmentRoutes(app: FastifyInstance, options: AttachmentRouteOptions): Promise<void> {
  app.patch('/api/attachment-files/:scope/:id', async (request, reply) => {
    try {
      const params = request.params as { scope?: string; id?: string };
      const scope = String(params.scope ?? '');
      if (!isAttachmentFileScope(scope)) {
        throw new ApiError(404, 'UNKNOWN_SCOPE', '不支持的附件类型');
      }
      const target = ATTACHMENT_SCOPES[scope];
      const id = parseId(params.id);
      const body = asRecord(request.body);
      const input = typeof body.name === 'string' ? body.name : '';
      const row = options.database
        .prepare(`SELECT ${target.column} AS name FROM ${target.table} WHERE id = ?`)
        .get(id) as { name?: unknown } | undefined;
      if (!row) throw new ApiError(404, 'NOT_FOUND', '附件不存在或已被删除');
      let nextName: string;
      try {
        nextName = buildRenamedFileName(String(row.name ?? ''), input);
      } catch (error) {
        if (error instanceof AttachmentNameError) throw new ApiError(400, 'INVALID_NAME', error.message, 'name');
        throw error;
      }
      options.database.prepare(`UPDATE ${target.table} SET ${target.column} = ? WHERE id = ?`).run(nextName, id);
      return sendSuccess(reply, { id, name: nextName });
    } catch (error) {
      return sendFailure(reply, error);
    }
  });
}
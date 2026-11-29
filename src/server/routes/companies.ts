import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CompanyRepository } from '../db/company-repository.js';
import { CompanyRepositoryError } from '../db/company-repository.js';
import { normalizeInvoiceCategories } from '../../shared/companies.js';
import { FileStore, FileStoreError } from '../files/file-store.js';
import { contractFileOptions } from './multipart-limits.js';
import { ApiError, asRecord, parseId, sendFailure, sendSuccess } from './api-response.js';

interface IdParams { id: string }
interface AttachmentParams extends IdParams { attachmentId: string }

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function companyInput(body: Record<string, unknown>) {
  const rawActive = body.isActive ?? body.is_active;
  return {
    shortName: text(body.shortName ?? body.short_name) || text(body.fullName ?? body.full_name),
    fullName: text(body.fullName ?? body.full_name),
    taxNo: text(body.taxNo ?? body.tax_no),
    bankName: text(body.bankName ?? body.bank_name),
    bankAccount: text(body.bankAccount ?? body.bank_account),
    address: text(body.address),
    phone: text(body.phone),
    contactName: text(body.contactName ?? body.contact_name),
    remark: text(body.remark),
    invoiceCategories: normalizeInvoiceCategories(body.invoiceCategories ?? body.invoice_categories),
    isActive: rawActive == null ? undefined : !(rawActive === false || rawActive === 'false' || rawActive === 0 || rawActive === '0'),
  };
}

function companyError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof FileStoreError) {
    const status = error.code === 'CONTRACT_TOO_LARGE' || error.code === 'PRODUCT_ATTACHMENT_TOO_LARGE'
      ? 413
      : error.code === 'UNSUPPORTED_CONTRACT_TYPE' || error.code === 'UNSUPPORTED_PRODUCT_ATTACHMENT_TYPE'
        ? 415
        : 400;
    return new ApiError(status, error.code, error.message, 'file');
  }
  if (error instanceof CompanyRepositoryError) {
    const status = error.code === 'COMPANY_NOT_FOUND' ? 404 : error.code === 'COMPANY_IN_USE' || error.code === 'COMPANY_NAME_EXISTS' ? 409 : 400;
    return new ApiError(status, error.code, error.message);
  }
  return new ApiError(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : '公司档案处理失败');
}

async function safeRoute<T>(handler: () => T | Promise<T>, reply: Parameters<typeof sendFailure>[0], statusCode?: number): Promise<unknown> {
  try {
    return sendSuccess(reply, await handler(), statusCode);
  } catch (error) {
    return sendFailure(reply, companyError(error));
  }
}

export interface CompanyRouteOptions {
  repository: CompanyRepository;
  fileStore?: FileStore;
}

export async function registerCompanyRoutes(app: FastifyInstance, options: CompanyRouteOptions): Promise<void> {
  app.get('/api/finance/companies', async (request, reply) => safeRoute(() => {
    const query = request.query as Record<string, string | undefined>;
    return { items: options.repository.list(query.includeInactive === '1' || query.includeInactive === 'true') };
  }, reply));

  app.post('/api/finance/companies', async (request, reply) => safeRoute(() => {
    return options.repository.create(companyInput(asRecord(request.body)));
  }, reply));

  app.put('/api/finance/companies/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) => safeRoute(() => {
    return options.repository.update(parseId(request.params.id), companyInput(asRecord(request.body)));
  }, reply));

  app.delete('/api/finance/companies/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) => safeRoute(async () => {
    const id = parseId(request.params.id);
    const attachmentPaths = options.repository.remove(id);
    if (options.fileStore) {
      await Promise.all(attachmentPaths.map((path) => options.fileStore!.deleteFile(path)));
    }
    return { id };
  }, reply));

  app.post('/api/finance/companies/:id/attachments', async (request: FastifyRequest<{ Params: IdParams }>, reply) => safeRoute(async () => {
    if (!options.fileStore) throw new ApiError(503, 'FILE_STORE_UNAVAILABLE', '附件存储尚未配置');
    const id = parseId(request.params.id);
    if (!options.repository.get(id)) throw new ApiError(404, 'COMPANY_NOT_FOUND', '公司不存在');
    const file = await request.file(contractFileOptions);
    if (!file) throw new ApiError(400, 'FILE_REQUIRED', '请选择公司附件', 'file');
    const stored = await options.fileStore.saveFile(file.file, 'company-attachment', file.filename, file.mimetype);
    try {
      return options.repository.addAttachment(id, stored);
    } catch (error) {
      await options.fileStore.deleteFile(stored.relativePath);
      throw error;
    }
  }, reply, 201));

  app.delete('/api/finance/companies/:id/attachments/:attachmentId', async (request: FastifyRequest<{ Params: AttachmentParams }>, reply) => safeRoute(async () => {
    if (!options.fileStore) throw new ApiError(503, 'FILE_STORE_UNAVAILABLE', '附件存储尚未配置');
    const id = parseId(request.params.id);
    const attachmentId = parseId(request.params.attachmentId, 'attachmentId');
    const relativePath = options.repository.deleteAttachment(id, attachmentId);
    if (!relativePath) throw new ApiError(404, 'ATTACHMENT_NOT_FOUND', '公司附件不存在');
    await options.fileStore.deleteFile(relativePath);
    return null;
  }, reply));
}

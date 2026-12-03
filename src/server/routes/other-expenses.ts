import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, asRecord, parseId, sendFailure, sendSuccess } from './api-response.js';
import { assertMultipartFileNotTruncated, contractPartsOptions } from './multipart-limits.js';
import { FileStoreError } from '../files/file-store.js';
import { OtherExpenseError, OtherExpenseService, type OtherExpenseFileInput, type OtherExpenseInput } from '../services/other-expense-service.js';

interface IdParams {
  id: string;
}

function expenseError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof OtherExpenseError) return new ApiError(400, 'VALIDATION_ERROR', error.message);
  if (error instanceof FileStoreError) {
    if (error.code === 'CONTRACT_TOO_LARGE') return new ApiError(413, error.code, error.message, 'files');
    if (error.code === 'UNSUPPORTED_CONTRACT_TYPE' || error.code === 'INVALID_FILE_NAME') return new ApiError(415, error.code, error.message, 'files');
    return new ApiError(400, error.code, error.message, 'files');
  }
  return new ApiError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : '其他成本请求无效');
}

async function safeRoute<T>(handler: () => Promise<T> | T, reply: Parameters<typeof sendFailure>[0]): Promise<unknown> {
  try {
    return await handler();
  } catch (error) {
    return sendFailure(reply, expenseError(error));
  }
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '字段必须是文本', field);
  return value;
}

function parseExpenseInput(payload: Record<string, unknown>): OtherExpenseInput {
  const name = optionalString(payload.name, 'name') ?? '';
  const expenseDate = optionalString(payload.expenseDate, 'expenseDate') ?? '';
  const payerName = optionalString(payload.payerName, 'payerName') ?? '';
  const note = optionalString(payload.note, 'note') ?? '';
  const orderNo = optionalString(payload.orderNo, 'orderNo') ?? '';
  const amountCents = Number(payload.amountCents);
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', '金额必须是非负整数分', 'amountCents');
  }
  return { name, expenseDate, orderNo, amountCents, payerName, note };
}

function parseKeepIds(payload: Record<string, unknown>): number[] {
  const raw = payload.attachmentsToKeep;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, 'VALIDATION_ERROR', '附件保留列表必须是数组', 'attachmentsToKeep');
  return raw.map((value, index) => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, 'VALIDATION_ERROR', '附件 ID 无效', `attachmentsToKeep[${index}]`);
    return id;
  });
}

async function parseMultipart(request: FastifyRequest): Promise<{ payload: Record<string, unknown>; files: OtherExpenseFileInput[] }> {
  let payload: Record<string, unknown> = {};
  const files: OtherExpenseFileInput[] = [];
  for await (const part of request.parts(contractPartsOptions)) {
    if (part.type === 'field') {
      if (part.fieldname !== 'payload') continue;
      try {
        payload = asRecord(JSON.parse(String(part.value ?? '{}')));
      } catch {
        throw new ApiError(400, 'INVALID_JSON', 'payload 不是有效的 JSON', 'payload');
      }
      continue;
    }
    if (part.fieldname !== 'files') throw new ApiError(400, 'FILE_FIELD_INVALID', '附件字段必须是 files', 'files');
    const buffer = await part.toBuffer();
    assertMultipartFileNotTruncated(part, 'contract');
    files.push({ buffer, originalName: part.filename, mimeType: part.mimetype });
    if (files.length > 9) throw new ApiError(400, 'FILE_COUNT_INVALID', '最多上传 9 个附件', 'files');
  }
  return { payload, files };
}

export async function registerOtherExpenseRoutes(app: FastifyInstance, options: { service: OtherExpenseService }): Promise<void> {
  const service = options.service;

  app.get('/api/finance/other-expenses', async (request, reply) => safeRoute(() => {
    const query = request.query as Record<string, string | undefined>;
    return sendSuccess(reply, service.list({
      month: query.month?.trim() || undefined,
      dateFrom: query.dateFrom?.trim() || undefined,
      dateTo: query.dateTo?.trim() || undefined,
      query: query.q ?? query.query,
      page: query.page ? Number(query.page) : undefined,
      pageSize: query.pageSize ? Number(query.pageSize) : undefined,
    }));
  }, reply));

  app.post('/api/finance/other-expenses', async (request, reply) => safeRoute(async () => {
    const { payload, files } = await parseMultipart(request);
    const created = await service.create(parseExpenseInput(payload), files, request.user?.username ?? '');
    return sendSuccess(reply, created, 201);
  }, reply));

  app.put('/api/finance/other-expenses/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) => safeRoute(async () => {
    const expenseId = parseId(request.params.id, 'id');
    const { payload, files } = await parseMultipart(request);
    const updated = await service.update(expenseId, parseExpenseInput(payload), parseKeepIds(payload), files);
    if (!updated) throw new ApiError(404, 'NOT_FOUND', '其他成本记录不存在');
    return sendSuccess(reply, updated);
  }, reply));

  app.delete('/api/finance/other-expenses/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) => safeRoute(async () => {
    const removed = await service.delete(parseId(request.params.id, 'id'));
    if (!removed) throw new ApiError(404, 'NOT_FOUND', '其他成本记录不存在');
    return sendSuccess(reply, { removed: true });
  }, reply));
}

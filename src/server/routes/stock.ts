import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { StockConfirmationInput } from '../../shared/stock.js';
import { StockPreparationError, StockPreparationService } from '../services/stock-service.js';
import { ApiError, asRecord, sendFailure, sendSuccess } from './api-response.js';

interface StockRouteOptions {
  service: StockPreparationService;
}

function stockError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof StockPreparationError) {
    if (error.code === 'CONFIRMATION_UNAVAILABLE') return new ApiError(503, error.code, error.message);
    if (error.code === 'ITEM_NOT_FOUND' || error.code === 'SPEC_NOT_FOUND' || error.code === 'CONFIRMATION_NOT_FOUND') {
      return new ApiError(404, error.code, error.message);
    }
    return new ApiError(409, error.code, error.message);
  }
  return new ApiError(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : '服务器处理请求失败');
}

async function safeRoute<T>(
  handler: () => T | Promise<T>,
  reply: FastifyReply,
): Promise<unknown> {
  try {
    return await handler();
  } catch (error) {
    return sendFailure(reply, stockError(error));
  }
}

/** 解析 scope 查询参数：缺省或 'all' 表示全部待备货，否则必须是 YYYY-MM-DD。 */
function parseScopeDate(request: FastifyRequest<{ Querystring: { date?: string; channel?: string } }>): string | null {
  const raw = request.query?.date?.trim() ?? '';
  if (!raw || raw === 'all') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
  }
  return raw;
}

function parseChannel(request: FastifyRequest<{ Querystring: { date?: string; channel?: string } }>): string | undefined {
  const raw = request.query?.channel?.trim();
  if (!raw) return undefined;
  if (raw !== 'online' && raw !== 'offline') {
    throw new ApiError(400, 'VALIDATION_ERROR', '订单渠道必须是线上或线下', 'channel');
  }
  return raw;
}

function parseSupplier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', '供应商不能为空', 'supplier');
  }
  const supplier = value.trim();
  if (supplier.length > 80) {
    throw new ApiError(400, 'VALIDATION_ERROR', '供应商名称不能超过 80 个字', 'supplier');
  }
  return supplier;
}

/** 产品名称：必填、去首尾空格；旧显示名可能是很长的平台标题，只给新报供名限 80 字。 */
function parseProductName(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', '产品名称不能为空', field);
  }
  const name = value.trim();
  if (name.length > maxLength) {
    throw new ApiError(400, 'VALIDATION_ERROR', `产品名称不能超过 ${maxLength} 个字`, field);
  }
  return name;
}

function parseNote(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '备注必须是文本', 'note');
  const note = value.trim();
  if (note.length > 200) throw new ApiError(400, 'VALIDATION_ERROR', '备注不能超过 200 个字', 'note');
  return note;
}

export async function registerStockRoutes(app: FastifyInstance, options: StockRouteOptions): Promise<void> {
  app.get('/api/stock/preparation', async (
    request: FastifyRequest<{ Querystring: { date?: string; channel?: string } }>,
    reply,
  ) => safeRoute(() => {
    const preparation = options.service.getPreparation(parseScopeDate(request), parseChannel(request));
    return sendSuccess(reply, preparation);
  }, reply));

  app.get('/api/stock/confirmations', async (
    request: FastifyRequest<{ Querystring: { date?: string; channel?: string; supplier?: string; limit?: string } }>,
    reply,
  ) => safeRoute(() => {
    const rawSupplier = request.query.supplier?.trim();
    const rawLimit = request.query.limit?.trim();
    let limit = 50;
    if (rawLimit) {
      if (!/^\d+$/.test(rawLimit)) throw new ApiError(400, 'VALIDATION_ERROR', 'limit 必须是正整数', 'limit');
      limit = Number(rawLimit);
    }
    const rawDate = request.query.date?.trim();
    let scope: string | undefined;
    if (rawDate && rawDate !== 'all') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
      }
      scope = rawDate;
    } else if (rawDate === 'all') {
      scope = 'all';
    }
    return sendSuccess(reply, options.service.listConfirmations({
      scope,
      channel: parseChannel(request),
      supplier: rawSupplier || undefined,
      limit,
    }));
  }, reply));

  app.put('/api/stock/item-name', async (
    request: FastifyRequest<{ Body: Record<string, unknown> }>,
    reply,
  ) => safeRoute(() => {
    const body = asRecord(request.body);
    const rawDate = body.date === undefined || body.date === null ? 'all' : body.date;
    if (typeof rawDate !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    const date = rawDate.trim() || 'all';
    if (date !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    }
    const rawChannel = body.channel;
    if (rawChannel !== undefined && rawChannel !== null && rawChannel !== '' && rawChannel !== 'online' && rawChannel !== 'offline') {
      throw new ApiError(400, 'VALIDATION_ERROR', '订单渠道必须是线上或线下', 'channel');
    }
    const newName = parseProductName(body.newName, 'newName', 80);
    const result = options.service.renameItem({
      date,
      channel: rawChannel ? String(rawChannel) : '',
      supplier: parseSupplier(body.supplier),
      oldName: parseProductName(body.oldName, 'oldName', 200),
      newName,
    });
    return sendSuccess(reply, { ...result, itemName: newName });
  }, reply));

  app.post('/api/stock/item-confirm', async (
    request: FastifyRequest<{ Body: Record<string, unknown> }>,
    reply,
  ) => safeRoute(() => {
    const body = asRecord(request.body);
    const rawDate = body.date === undefined || body.date === null ? 'all' : body.date;
    if (typeof rawDate !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    const date = rawDate.trim() || 'all';
    if (date !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    }
    const rawChannel = body.channel;
    if (rawChannel !== undefined && rawChannel !== null && rawChannel !== '' && rawChannel !== 'online' && rawChannel !== 'offline') {
      throw new ApiError(400, 'VALIDATION_ERROR', '订单渠道必须是线上或线下', 'channel');
    }
    const rawSpecification = body.specification;
    if (rawSpecification !== undefined && rawSpecification !== null && typeof rawSpecification !== 'string') {
      throw new ApiError(400, 'VALIDATION_ERROR', '规格必须是文本', 'specification');
    }
    const rawQuantity = body.quantity;
    if (typeof rawQuantity !== 'number' || !Number.isInteger(rawQuantity) || rawQuantity <= 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', '备货数量必须是正整数', 'quantity');
    }
    const result = options.service.confirmItem({
      date,
      channel: rawChannel ? String(rawChannel) : '',
      supplier: parseSupplier(body.supplier),
      displayName: parseProductName(body.displayName, 'displayName', 200),
      specification: String(rawSpecification ?? '').trim(),
      quantity: rawQuantity,
      note: parseNote(body.note),
    }, request.user?.username ?? '');
    return sendSuccess(reply, result, 201);
  }, reply));

  app.post('/api/stock/confirmations/:id/undo', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply,
  ) => safeRoute(() => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', '确认记录 id 无效', 'id');
    }
    const confirmation = options.service.undoConfirmation(id, request.user?.username ?? '');
    return sendSuccess(reply, confirmation);
  }, reply));

  app.post('/api/stock/confirmations', async (
    request: FastifyRequest<{ Body: Record<string, unknown> }>,
    reply,
  ) => safeRoute(() => {
    const body = asRecord(request.body);
    const rawDate = body.date === undefined || body.date === null ? 'all' : body.date;
    if (typeof rawDate !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    const date = rawDate.trim() || 'all';
    if (date !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD 或 all', 'date');
    }
    const rawChannel = body.channel;
    let channel: StockConfirmationInput['channel'];
    if (rawChannel !== undefined && rawChannel !== null && rawChannel !== '') {
      if (rawChannel !== 'online' && rawChannel !== 'offline') {
        throw new ApiError(400, 'VALIDATION_ERROR', '订单渠道必须是线上或线下', 'channel');
      }
      channel = rawChannel;
    }
    const input: StockConfirmationInput = {
      date,
      channel,
      supplier: parseSupplier(body.supplier),
      note: parseNote(body.note),
    };
    const result = options.service.confirmSupplier(input, request.user?.username ?? '');
    return sendSuccess(reply, result, 201);
  }, reply));
}

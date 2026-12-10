import type { FastifyInstance } from 'fastify';
import { asRecord, parseId, sendFailure, sendSuccess } from './api-response.js';
import { OrderTagRepository } from '../db/order-tag-repository.js';

export interface OrderTagRouteOptions {
  tagRepository: OrderTagRepository;
}

function normalizeTagInput(body: Record<string, unknown>): { name: string; color: string } {
  const name = String(body.name ?? '').trim();
  if (!name) throw Object.assign(new Error('标签名称不能为空'), { statusCode: 400 });
  if (name.length > 20) throw Object.assign(new Error('标签名称不超过 20 字'), { statusCode: 400 });
  const color = String(body.color ?? '').trim().slice(0, 32);
  return { name, color };
}

function parseIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => Number(item)).filter((id) => Number.isSafeInteger(id) && id > 0);
}

/** 订单标签管理 + 打标 + 异常分桶计数 + 留言已阅。 */
export async function registerOrderTagRoutes(app: FastifyInstance, options: OrderTagRouteOptions): Promise<void> {
  const { tagRepository } = options;

  app.get('/api/order-tags', async (_request, reply) => sendSuccess(reply, tagRepository.list()));

  app.post('/api/order-tags', async (request, reply) => {
    try {
      return sendSuccess(reply, tagRepository.create(normalizeTagInput(asRecord(request.body))), 201);
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.put('/api/order-tags/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const changed = tagRepository.update(parseId(id), normalizeTagInput(asRecord(request.body)));
      if (!changed) return sendFailure(reply, new Error('标签不存在'), 404);
      return sendSuccess(reply, { updated: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.delete('/api/order-tags/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      if (!tagRepository.remove(parseId(id))) return sendFailure(reply, new Error('标签不存在'), 404);
      return sendSuccess(reply, { deleted: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.get('/api/orders/:id/tags', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return sendSuccess(reply, tagRepository.listForOrder(parseId(id)));
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.put('/api/orders/:id/tags', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      tagRepository.setOrderTags(parseId(id), parseIdList(asRecord(request.body).tagIds));
      return sendSuccess(reply, { updated: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.post('/api/orders/tags/batch', async (request, reply) => {
    try {
      const body = asRecord(request.body);
      const orderIds = parseIdList(body.orderIds);
      const tagIds = parseIdList(body.tagIds);
      const action = body.action === 'remove' ? 'remove' : 'add';
      const changes = action === 'remove'
        ? tagRepository.removeTagsFromOrders(orderIds, tagIds)
        : tagRepository.addTagsToOrders(orderIds, tagIds);
      return sendSuccess(reply, { changes });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.post('/api/orders/:id/remark-read', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = asRecord(request.body ?? {});
      tagRepository.setRemarkRead(parseId(id), body.read !== false);
      return sendSuccess(reply, { updated: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });
}

import type { FastifyInstance } from 'fastify';
import { asRecord, parseId, sendFailure, sendSuccess } from './api-response.js';
import type { Platform1688SyncService } from '../services/1688-sync-service.js';
import type { SettingsRepository } from '../db/settings-repository.js';
import { maskSecret } from '../../shared/platform-orders.js';

export interface Platform1688RouteOptions {
  service: Platform1688SyncService;
  settingsRepository: SettingsRepository;
}

/** 1688 卖家订单对接：配置、手动同步、死信复核、物流公司列表与发货回传。同步本身只读平台；发货回传仅在确认发货/手动重试时显式调用。 */
export async function registerPlatform1688Routes(app: FastifyInstance, options: Platform1688RouteOptions): Promise<void> {
  const { service, settingsRepository } = options;

  app.get('/api/platform/1688/settings', async (_request, reply) => {
    const settings = settingsRepository.getPlatform1688Settings();
    return sendSuccess(reply, {
      appKey: settings.appKey,
      appSecret: maskSecret(settings.appSecret),
      accessToken: maskSecret(settings.accessToken),
      enabled: settings.enabled,
      status: service.getStatus(),
    });
  });

  app.put('/api/platform/1688/settings', async (request, reply) => {
    try {
      const body = asRecord(request.body);
      const saved = settingsRepository.savePlatform1688Settings({
        appKey: typeof body.appKey === 'string' ? body.appKey : undefined,
        appSecret: typeof body.appSecret === 'string' ? body.appSecret : undefined,
        accessToken: typeof body.accessToken === 'string' ? body.accessToken : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      });
      return sendSuccess(reply, {
        appKey: saved.appKey,
        appSecret: maskSecret(saved.appSecret),
        accessToken: maskSecret(saved.accessToken),
        enabled: saved.enabled,
      });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.post('/api/platform/1688/sync', async (request, reply) => {
    try {
      const body = asRecord(request.body ?? {});
      const full = body.full === true;
      const result = await service.syncOnce(full);
      return sendSuccess(reply, result);
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  /** 本机地址同步小助手配置（仅登录用户可见）：用于本机常驻助手自动补全详细收件地址。 */
  app.get('/api/platform/1688/recipient-agent-config', async (_request, reply) => {
    return sendSuccess(reply, {
      token: settingsRepository.getOrCreateRecipientAgentToken(),
      pendingEndpoint: '/api/orders/recipient-pending',
      writeEndpoint: '/api/orders/batch-recipient-info',
    });
  });

  /** 自联物流公司列表（发货时选择物流公司）：默认读本地缓存，refresh=1 强制重拉平台。 */
  app.get('/api/platform/1688/logistics-companies', async (request, reply) => {
    try {
      const query = request.query as { refresh?: string };
      return sendSuccess(reply, await service.getLogisticsCompanies({ refresh: query.refresh === '1' }));
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  /** 手动重试回传发货单号到 1688 后台（本地发货已完成，失败不影响本地状态）。 */
  app.post('/api/platform/1688/orders/:orderId/shipment/retry', async (request, reply) => {
    try {
      const { orderId } = request.params as { orderId: string };
      return sendSuccess(reply, await service.pushOrderShipment(parseId(orderId, 'orderId'), { manual: true }));
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.get('/api/platform/1688/products', async (_request, reply) => {
    return sendSuccess(reply, service.listProductSkus());
  });

  /** 改价弹窗顶部：商品当前起批量、阶梯数与各规格平台价（只读）。 */
  app.get('/api/platform/1688/products/:productId/price-summary', async (request, reply) => {
    try {
      const { productId } = request.params as { productId: string };
      const id = String(productId ?? '').trim();
      if (!id) return sendFailure(reply, new Error('缺少商品 ID'), 400);
      return sendSuccess(reply, await service.getPriceSummary(id));
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  /** 某商品的最近改价记录（弹窗底部「最近改价」）。 */
  app.get('/api/platform/1688/products/:productId/price-changes', async (request, reply) => {
    const { productId } = request.params as { productId: string };
    return sendSuccess(reply, service.listPriceChangesByProduct(String(productId ?? '').trim()));
  });

  app.post('/api/platform/1688/products/sync', async (_request, reply) => {
    try {
      return sendSuccess(reply, await service.syncProducts());
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.put('/api/platform/1688/products/:id/link', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const body = asRecord(request.body ?? {});
      const systemProductId = body.systemProductId == null ? null : parseId(String(body.systemProductId), 'systemProductId');
      const changed = service.linkProductSku(parseId(id), systemProductId);
      if (!changed) return sendFailure(reply, new Error('商品 SKU 不存在'), 404);
      return sendSuccess(reply, { linked: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  /** 商品级设置：主机关联一次覆盖全部规格。 */
  app.put('/api/platform/1688/products/:productId/settings', async (request, reply) => {
    try {
      const { productId } = request.params as { productId: string };
      const id = String(productId ?? '').trim();
      if (!id) return sendFailure(reply, new Error('缺少商品 ID'), 400);
      const body = asRecord(request.body ?? {});
      const patch: { systemProductId?: number | null } = {};
      if ('systemProductId' in body) {
        patch.systemProductId = body.systemProductId == null ? null : parseId(String(body.systemProductId), 'systemProductId');
      }
      const saved = service.saveProductSettings(id, patch);
      if (!saved) return sendFailure(reply, new Error('商品不存在'), 404);
      return sendSuccess(reply, { saved: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  /**
   * 手动关联平台订单行：商品不在商品列表（如已下架）时，从备货表直接补关联系统产品。
   * 同商品同规格的订单行与以后拉到的同款订单会自动带上关联。
   */
  app.post('/api/platform/1688/order-items/:itemId/link', async (request, reply) => {
    try {
      const { itemId } = request.params as { itemId: string };
      const body = asRecord(request.body ?? {});
      const systemProductId = parseId(String(body.systemProductId ?? ''), 'systemProductId');
      return sendSuccess(reply, service.linkOrderItem(parseId(itemId, 'itemId'), systemProductId));
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.post('/api/platform/1688/products/batch-price', async (request, reply) => {    try {
      const body = asRecord(request.body);
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items = rawItems.map((entry) => {
        const item = asRecord(entry);
        return { skuRowId: parseId(String(item.skuRowId), 'skuRowId'), newPriceCents: Number(item.newPriceCents) };
      });
      const result = await service.batchPriceChange({
        items,
        confirm: body.confirm === true,
        createdBy: request.user?.username ?? '',
        note: typeof body.note === 'string' ? body.note : '',
      });
      return sendSuccess(reply, result);
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });

  app.get('/api/platform/1688/price-changes', async (request, reply) => {
    const query = request.query as { batchId?: string };
    return sendSuccess(reply, service.listPriceChanges(query.batchId));
  });

  app.get('/api/platform/1688/dead-letters', async (request, reply) => {
    const query = request.query as { includeResolved?: string };
    return sendSuccess(reply, service.listDeadLetters(query.includeResolved === '1'));
  });

  app.post('/api/platform/1688/dead-letters/:id/resolve', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      service.resolveDeadLetter(parseId(id));
      return sendSuccess(reply, { resolved: true });
    } catch (error) {
      return sendFailure(reply, error, 400);
    }
  });
}
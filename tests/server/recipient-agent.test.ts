import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { SettingsRepository } from '../../src/server/db/settings-repository';
import { Platform1688SyncService, type PlatformOrderSource } from '../../src/server/services/1688-sync-service';
import { createApp } from '../../src/server/app';
import { setupAdmin } from './helpers/auth';
import type { FastifyInstance } from 'fastify';
import type { PlatformOrder } from '../../src/shared/platform-orders';

const databases: DatabaseSync[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  while (databases.length) databases.pop()!.close();
});

function freshDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  return database;
}

function sampleOrder(no: string, overrides: Partial<PlatformOrder> = {}): PlatformOrder {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  return {
    platform: '1688', platformOrderNo: no, orderedAt: today,
    buyerMemberId: 'UID_' + no, buyerName: 'b*', recipientName: '买家',
    recipientPhone: '', recipientAddress: '广东省 广州市',
    amountCents: 10000, shippingCents: 0, platformFeeCents: 0,
    platformStatus: 'waitsellersend', trackingNo: '', remark: '',
    items: [{ name: '吸尘器', sku: '', specification: '裸机', quantity: 1, unitPriceCents: 10000, amountCents: 10000, productId: '9001', specId: 'S1', imageUrl: '' }],
    ...overrides,
  };
}

describe('本机地址同步小助手与每分钟增量同步', () => {
  it('增量同步：第 1 页全是已入库订单时立即停止翻页', async () => {
    const database = freshDatabase();
    createRepositories(database);
    const settingsRepository = new SettingsRepository(database);
    settingsRepository.savePlatform1688Settings({ appKey: 'ak', appSecret: 'sk', accessToken: 'tk', enabled: true });
    const p1 = sampleOrder('INCR-1');
    let calls = 0;
    const source: PlatformOrderSource = {
      async listOrders({ pageNo }) {
        calls += 1;
        return { orders: Array.from({ length: 50 }, (_, i) => sampleOrder('INCR-' + i)), total: 100000 };
      },
      async getLogistics() { return ''; },
      async listProducts() { return { skus: [], total: 0 }; },
    };
    void p1;
    const service = new Platform1688SyncService({ database, repositories: createRepositories(database), settingsRepository, sourceFactory: () => source });
    await service.syncIncremental(); // 首轮把 INCR-0..49 建进去
    expect(calls).toBe(2); // 首轮第1页50个新单入库，第2页全是老单即停
    calls = 0;
    await service.syncIncremental();
    expect(calls).toBe(1); // 第二轮第1页就全是已入库老单，只拉1次就停
  });

  it('小助手令牌：无令牌返回 401；有令牌只能读缺地址单号与回填平台单收件信息，不能传 platformOnly:false 改线下单', async () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const settingsRepository = new SettingsRepository(database);
    const token = settingsRepository.getOrCreateRecipientAgentToken();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);

    const plat = repositories.createOrder({
      orderNo: 'AG-P1', platform: '1688', platformOrderNo: 'AG-P1', orderedAt: new Date().toISOString().slice(0, 10),
      customerName: '买家A', recipientName: '买家A', recipientInfo: '广东省 广州市',
      amountCents: 5000, channel: 'online',
      items: [{ name: '吸尘器', specification: '裸机', quantity: 1, packCount: 1, unitPriceCents: 5000, amountCents: 5000 }],
    }) as { id: number };
    repositories.createOrder({
      orderNo: 'AG-OFF1', orderedAt: new Date().toISOString().slice(0, 10),
      customerName: '线下客户', recipientName: '张三', recipientInfo: '线下原地址不动',
      amountCents: 8000, channel: 'offline',
      items: [{ name: '电池', specification: '15节', quantity: 1, packCount: 1, unitPriceCents: 8000, amountCents: 8000 }],
    });

    // 1. 无令牌请求 401
    const unauth = await app.inject({ method: 'GET', url: '/api/orders/recipient-pending' });
    expect(unauth.statusCode).toBe(401);

    // 2. 带令牌能查到 AG-P1
    const pending = await app.inject({ method: 'GET', url: '/api/orders/recipient-pending', headers: { 'x-recipient-agent-token': token } });
    expect(pending.statusCode).toBe(200);
    expect(pending.json().data.items.map((x: { orderNo: string }) => x.orderNo)).toContain('AG-P1');

    // 3. 回填收件信息，即使传 platformOnly:false 也不能改线下单
    const write = await app.inject({
      method: 'POST', url: '/api/orders/batch-recipient-info',
      headers: { 'x-recipient-agent-token': token },
      payload: {
        platformOnly: false,
        entries: [
          { orderNo: 'AG-P1', recipientName: '买家A', recipientInfo: '收货人： 买家A\n收货地址： 广东省 广州市 白云区 龙归路 1 号\n手机： 13800138000' },
          { orderNo: 'AG-OFF1', recipientName: '坏人', recipientInfo: '广东省 深圳市 手机 13900139000 这里很长超过25个字符长度' },
        ],
      },
    });
    expect(write.statusCode).toBe(200);

    const pRow = database.prepare('SELECT recipient_info, status, amount_cents FROM orders WHERE id = ?').get(plat.id) as { recipient_info: string; status: string; amount_cents: number };
    expect(pRow.recipient_info).toContain('13800138000');
    expect(pRow.status).toBe('pending_stock');
    expect(pRow.amount_cents).toBe(5000);
    const oRow = database.prepare("SELECT recipient_name, recipient_info FROM orders WHERE order_no = 'AG-OFF1'").get() as { recipient_name: string; recipient_info: string };
    expect(oRow).toEqual({ recipient_name: '张三', recipient_info: '线下原地址不动' });

    // 4. 补全后的 AG-P1 不再出现在缺地址列表中
    const pendingAfter = await app.inject({ method: 'GET', url: '/api/orders/recipient-pending', headers: { 'x-recipient-agent-token': token } });
    expect(pendingAfter.json().data.items.map((x: { orderNo: string }) => x.orderNo)).not.toContain('AG-P1');
  });
});

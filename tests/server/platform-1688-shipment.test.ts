import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { SettingsRepository } from '../../src/server/db/settings-repository';
import { Platform1688SyncService, type PlatformOrderSource } from '../../src/server/services/1688-sync-service';
import { normalizeOrder, Platform1688Client } from '../../src/server/services/platform-1688-client';
import { ShippingService } from '../../src/server/services/shipping-service';
import {
  parsePlatformShipmentEntries,
  type PlatformLogisticsCompany,
  type PlatformOrder,
} from '../../src/shared/platform-orders';

const databases: DatabaseSync[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

function freshDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  return database;
}

function shanghaiToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function samplePlatformOrder(overrides: Partial<PlatformOrder> = {}): PlatformOrder {
  return {
    platform: '1688',
    platformOrderNo: 'P-SHIP-1',
    orderedAt: shanghaiToday(),
    buyerMemberId: 'UID_A',
    buyerName: '张*',
    recipientName: '张三',
    recipientPhone: '13800000000',
    recipientAddress: '浙江省 金华市 义乌市',
    amountCents: 12000,
    shippingCents: 0,
    platformFeeCents: 0,
    platformStatus: 'waitsellersend',
    trackingNo: '',
    remark: '',
    items: [{
      name: '电锤',
      sku: '',
      specification: '裸机',
      quantity: 2,
      unitPriceCents: 6000,
      amountCents: 12000,
      productId: '9001',
      specId: 'SPEC-1',
      imageUrl: '',
      entryId: 'E1',
      weightKg: 0.5,
    }],
    ...overrides,
  };
}

interface SetupOptions {
  order?: PlatformOrder;
  deliver?: (input: {
    orderNo: string;
    trackingNo: string;
    companyCode: string;
    companyName: string;
    entries: Array<{ entryId: string; quantity: number; weightKg: number }>;
  }) => Promise<{ success: boolean; error: string }>;
}

function setupPlatform(options: SetupOptions = {}) {
  const database = freshDatabase();
  const settingsRepository = new SettingsRepository(database);
  settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
  const repositories = createRepositories(database);
  const order = options.order ?? samplePlatformOrder();
  const deliverCalls: Array<Parameters<NonNullable<PlatformOrderSource['deliverOfflineShipment']>>[0]> = [];
  let companyCalls = 0;
  const source: PlatformOrderSource = {
    async listOrders() {
      return { orders: [order], total: 1 };
    },
    async getLogistics() {
      return '';
    },
    async listLogisticsCompanies(): Promise<PlatformLogisticsCompany[]> {
      companyCalls += 1;
      return [{ id: '106422', companyNo: 'SF', companyName: '顺丰', companyPhone: '95338', supportPrint: false }];
    },
    async deliverOfflineShipment(input) {
      deliverCalls.push(input);
      if (options.deliver) return options.deliver(input);
      return { success: true, error: '' };
    },
  };
  const service = new Platform1688SyncService({
    database,
    repositories,
    settingsRepository,
    sourceFactory: () => source,
  });
  return { database, repositories, settingsRepository, service, deliverCalls, getCompanyCalls: () => companyCalls };
}

function markPaid(database: DatabaseSync, orderId: number): void {
  const amountCents = Number(database.prepare('SELECT amount_cents FROM orders WHERE id = ?').get(orderId)?.amount_cents ?? 0);
  const now = new Date().toISOString();
  database.prepare(
    `UPDATE order_finance SET receivable_cents = ?, received_cents = ?, outstanding_cents = 0, payment_status = 'paid', updated_at = ? WHERE order_id = ?`,
  ).run(amountCents, amountCents, now, orderId);
}

function prepareOrderForShipping(database: DatabaseSync, orderId: number): number {
  markPaid(database, orderId);
  database.prepare("UPDATE orders SET status = 'shipping', logistics_method = 'offline', payment_policy = 'before_ship' WHERE id = ?").run(orderId);
  return Number(database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id LIMIT 1').get(orderId)?.id ?? 0);
}

async function syncedOrderId(database: DatabaseSync): Promise<number> {
  return Number(database.prepare("SELECT id FROM orders WHERE platform = '1688' AND platform_order_no = 'P-SHIP-1'").get()?.id ?? 0);
}

describe('1688 发货回传客户端', () => {
  it('归一化订单行保留子订单 ID 与重量（g→kg）', () => {
    const order = normalizeOrder({
      baseInfo: { idOfStr: 'P1', createTime: '20261225090000000+0800', status: 'waitsellersend' },
      productItems: [
        { name: 'A', quantity: 2, price: 10, productID: 1, specId: 'S1', subItemIDString: 'E1', weight: '500', weightUnit: 'g' },
        { name: 'B', quantity: 1, price: 5, productID: 1, specId: 'S2', subItemID: 987654321, weight: '1.5', weightUnit: 'kg' },
      ],
    });
    expect(order.items[0].entryId).toBe('E1');
    expect(order.items[0].weightKg).toBe(0.5);
    expect(order.items[1].entryId).toBe('987654321');
    expect(order.items[1].weightKg).toBe(1.5);
  });

  it('物流公司列表与自联物流发货请求报文/响应解析', async () => {
    const calls: string[] = [];
    const client = new Platform1688Client({ appKey: 'appkey', appSecret: 'secret', accessToken: 'token' }, async (url) => {
      calls.push(url);
      if (url.includes('OpQueryLogisticCompanyList.offline')) {
        return {
          success: true,
          result: [
            { id: 106422, companyName: '顺丰', companyNo: 'SF', companyPhone: '95338', supportPrint: false },
            { id: 106423, companyName: '顺丰重复', companyNo: 'SF' },
            { id: 1, companyName: '', companyNo: 'BAD' },
          ],
        };
      }
      return { success: true, result: { logisticsId: 'ZX1' } };
    });
    const companies = await client.listLogisticsCompanies();
    expect(companies).toEqual([{ id: '106422', companyNo: 'SF', companyName: '顺丰', companyPhone: '95338', supportPrint: false }]);
    expect(calls[0]).toContain('/param2/1/com.alibaba.logistics/alibaba.logistics.OpQueryLogisticCompanyList.offline/appkey?');
    expect(calls[0]).toContain('access_token=token');

    const outcome = await client.deliverOfflineShipment({
      orderNo: 'P1',
      trackingNo: 'SF123',
      companyCode: 'SF',
      companyName: '顺丰',
      entries: [{ entryId: 'E1', quantity: 2, weightKg: 0.5 }],
    });
    expect(outcome).toEqual({ success: true, error: '' });
    expect(calls[1]).toContain('/param2/1/com.alibaba.logistics/alibaba.logistics.OpDeliverySendOrder.offline/appkey?');
    const params = new URL(calls[1]).searchParams;
    expect(JSON.parse(params.get('sendGoods') ?? 'null')).toEqual([{
      sourceId: 'P1',
      sendGoodEntries: [{ sourceEntryId: 'E1', amount: 2, weight: 0.5 }],
    }]);
    expect(JSON.parse(params.get('extBody') ?? 'null')).toEqual({ cpCode: 'SF', logisticsCpName: '顺丰', mailNo: 'SF123' });
  });

  it('发货回传业务失败带上平台错误码与原因', async () => {
    const client = new Platform1688Client({ appKey: 'appkey', appSecret: 'secret' }, async () => ({
      success: false,
      errorCode: 'INVALID_PARAM',
      errorMessage: '运单号不符合规则或已被使用',
      extErrorMessage: '',
    }));
    const outcome = await client.deliverOfflineShipment({
      orderNo: 'P1',
      trackingNo: 'SF123',
      companyCode: 'SF',
      companyName: '顺丰',
      entries: [{ entryId: 'E1', quantity: 1, weightKg: 0 }],
    });
    expect(outcome).toEqual({ success: false, error: '运单号不符合规则或已被使用（INVALID_PARAM）' });
  });
});

describe('1688 发货回传同步与服务', () => {
  it('同步时保存平台子订单明细快照（entryId/数量/重量）', async () => {
    const { database, service } = setupPlatform();
    await service.syncOnce();
    const row = database.prepare("SELECT platform_entries_json FROM orders WHERE platform_order_no = 'P-SHIP-1'").get() as { platform_entries_json: string };
    expect(parsePlatformShipmentEntries(row.platform_entries_json)).toEqual([{
      entryId: 'E1',
      quantity: 2,
      weightKg: 0.5,
      productId: '9001',
      specId: 'SPEC-1',
      name: '电锤',
    }]);
  });

  it('物流公司列表读取后写缓存，refresh 强制重拉', async () => {
    const { service, settingsRepository, getCompanyCalls } = setupPlatform();
    const first = await service.getLogisticsCompanies();
    expect(first.companies.map((company) => company.companyNo)).toEqual(['SF']);
    expect(first.error).toBe('');
    expect(getCompanyCalls()).toBe(1);
    expect(settingsRepository.getPlatform1688LogisticsCompanies().map((company) => company.companyName)).toEqual(['顺丰']);

    await service.getLogisticsCompanies();
    expect(getCompanyCalls()).toBe(1);
    await service.getLogisticsCompanies({ refresh: true });
    expect(getCompanyCalls()).toBe(2);
  });

  it('部分发货不回传，全部发完才用最后单号回传；同单号不重复回传', async () => {
    const { database, repositories, service, deliverCalls } = setupPlatform();
    await service.syncOnce();
    const orderId = await syncedOrderId(database);
    const itemId = prepareOrderForShipping(database, orderId);
    repositories.updateOrderLogisticsCompany(orderId, 'SF', '顺丰');
    const shipping = new ShippingService({
      repositories,
      pushPlatformShipment: (id) => service.pushOrderShipment(id),
    });

    const first = await shipping.confirmPartial([{ orderId, trackingNo: 'YT1', items: [{ orderItemId: itemId, quantity: 1 }] }]);
    expect(first.platformPushes).toEqual([]);
    expect(deliverCalls).toHaveLength(0);
    expect((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string }).status).toBe('shipping');

    const second = await shipping.confirmPartial([{ orderId, trackingNo: 'YT2', items: [{ orderItemId: itemId, quantity: 1 }] }]);
    expect(second.platformPushes).toEqual([{ orderId, orderNo: 'P-SHIP-1', success: true, skipped: false, error: '' }]);
    expect(deliverCalls).toEqual([{
      orderNo: 'P-SHIP-1',
      trackingNo: 'YT2',
      companyCode: 'SF',
      companyName: '顺丰',
      entries: [{ entryId: 'E1', quantity: 2, weightKg: 0.5 }],
    }]);
    const pushed = database.prepare(`
      SELECT status, platform_ship_status, platform_ship_error, platform_ship_tracking_no,
        platform_ship_company_code, platform_ship_company_name, platform_ship_attempts, platform_ship_pushed_at
      FROM orders WHERE id = ?
    `).get(orderId) as Record<string, unknown>;
    expect(pushed.status).toBe('shipped');
    expect(pushed.platform_ship_status).toBe('success');
    expect(pushed.platform_ship_error).toBe('');
    expect(pushed.platform_ship_tracking_no).toBe('YT2');
    expect(pushed.platform_ship_company_code).toBe('SF');
    expect(pushed.platform_ship_company_name).toBe('顺丰');
    expect(Number(pushed.platform_ship_attempts)).toBe(1);
    expect(String(pushed.platform_ship_pushed_at)).not.toBe('');

    // 同一运单号已回传成功：再次触发直接返回成功，不重复调平台。
    const again = await service.pushOrderShipment(orderId);
    expect(again).toMatchObject({ success: true, skipped: false, error: '' });
    expect(deliverCalls).toHaveLength(1);
  });

  it('回传失败不影响本地发货，记录失败原因，可手动重试成功', async () => {
    let fail = true;
    const { database, repositories, service, deliverCalls } = setupPlatform({
      deliver: async () => (fail
        ? { success: false, error: '运单号不符合规则或已被使用（INVALID_PARAM）' }
        : { success: true, error: '' }),
    });
    await service.syncOnce();
    const orderId = await syncedOrderId(database);
    const itemId = prepareOrderForShipping(database, orderId);
    repositories.updateOrderLogisticsCompany(orderId, 'SF', '顺丰');
    const shipping = new ShippingService({
      repositories,
      pushPlatformShipment: (id) => service.pushOrderShipment(id),
    });

    const confirmed = await shipping.confirmPartial([{ orderId, trackingNo: 'YT9', items: [{ orderItemId: itemId, quantity: 2 }] }]);
    expect(confirmed.shipments).toHaveLength(1);
    expect(confirmed.platformPushes).toEqual([{
      orderId,
      orderNo: 'P-SHIP-1',
      success: false,
      skipped: false,
      error: '运单号不符合规则或已被使用（INVALID_PARAM）',
    }]);
    const failedRow = database.prepare("SELECT status, platform_ship_status, platform_ship_error, platform_ship_attempts, platform_ship_pushed_at FROM orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    expect(failedRow.status).toBe('shipped');
    expect(failedRow.platform_ship_status).toBe('failed');
    expect(failedRow.platform_ship_error).toBe('运单号不符合规则或已被使用（INVALID_PARAM）');
    expect(Number(failedRow.platform_ship_attempts)).toBe(1);
    expect(failedRow.platform_ship_pushed_at).toBe('');

    fail = false;
    const retried = await service.pushOrderShipment(orderId, { manual: true });
    expect(retried).toEqual({ orderId, orderNo: 'P-SHIP-1', success: true, skipped: false, error: '' });
    expect(deliverCalls).toHaveLength(2);
    const successRow = database.prepare("SELECT platform_ship_status, platform_ship_error, platform_ship_attempts, platform_ship_pushed_at FROM orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    expect(successRow.platform_ship_status).toBe('success');
    expect(successRow.platform_ship_error).toBe('');
    expect(Number(successRow.platform_ship_attempts)).toBe(2);
    expect(String(successRow.platform_ship_pushed_at)).not.toBe('');
  });

  it('缺物流公司/缺子订单快照/未全部发完时回传给出明确错误且不调平台', async () => {
    const { database, service, deliverCalls } = setupPlatform();
    await service.syncOnce();
    const orderId = await syncedOrderId(database);
    database.prepare("UPDATE orders SET status = 'shipped', tracking_no = 'YT9' WHERE id = ?").run(orderId);

    const noCompany = await service.pushOrderShipment(orderId, { manual: true });
    expect(noCompany).toMatchObject({ success: false, skipped: false });
    expect(noCompany.error).toContain('缺少物流公司');
    expect(deliverCalls).toHaveLength(0);
    expect(database.prepare('SELECT platform_ship_status FROM orders WHERE id = ?').get(orderId)).toEqual({ platform_ship_status: 'failed' });

    database.prepare("UPDATE orders SET logistics_company_code = 'SF', logistics_company_name = '顺丰', platform_entries_json = '' WHERE id = ?").run(orderId);
    const noEntries = await service.pushOrderShipment(orderId, { manual: true });
    expect(noEntries.success).toBe(false);
    expect(noEntries.error).toContain('缺少 1688 平台子订单信息');
    expect(deliverCalls).toHaveLength(0);

    database.prepare("UPDATE orders SET status = 'shipping' WHERE id = ?").run(orderId);
    const notShipped = await service.pushOrderShipment(orderId, { manual: true });
    expect(notShipped).toMatchObject({ success: false, skipped: false });
    expect(notShipped.error).toContain('尚未全部发完');
    expect(deliverCalls).toHaveLength(0);
  });

  it('无物流单号时自动触发静默跳过，不记录失败', async () => {
    const { database, service, deliverCalls } = setupPlatform();
    await service.syncOnce();
    const orderId = await syncedOrderId(database);
    database.prepare("UPDATE orders SET status = 'shipped', logistics_company_code = 'SF', logistics_company_name = '顺丰' WHERE id = ?").run(orderId);
    const result = await service.pushOrderShipment(orderId);
    expect(result).toEqual({ orderId, orderNo: 'P-SHIP-1', success: false, skipped: true, error: '' });
    expect(deliverCalls).toHaveLength(0);
    expect(database.prepare('SELECT platform_ship_status, platform_ship_attempts FROM orders WHERE id = ?').get(orderId)).toEqual({ platform_ship_status: '', platform_ship_attempts: 0 });
  });
});

describe('v81 迁移', () => {
  it('orders 增加物流公司/平台明细快照/回传状态列', () => {
    const database = freshDatabase();
    const columns = (database.prepare('PRAGMA table_info(orders)').all() as Array<{ name: string }>).map((column) => column.name);
    for (const column of [
      'logistics_company_code',
      'logistics_company_name',
      'platform_entries_json',
      'platform_ship_status',
      'platform_ship_error',
      'platform_ship_tracking_no',
      'platform_ship_company_code',
      'platform_ship_company_name',
      'platform_ship_attempts',
      'platform_ship_pushed_at',
    ]) {
      expect(columns).toContain(column);
    }
    const setting = database.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get() as { value: string };
    expect(setting.value).toBe('83');
  });
});

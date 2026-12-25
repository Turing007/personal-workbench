import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { CustomerRepository } from '../../src/server/db/customer-repository';
import { CustomerProductRepository } from '../../src/server/db/customer-product-repository';
import { OrderService } from '../../src/server/services/order-service';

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

function buildService(database: DatabaseSync) {
  return new OrderService({
    repositories: createRepositories(database),
    customerRepository: new CustomerRepository(database),
    customerProductRepository: new CustomerProductRepository(database),
  });
}

function seedOrder(database: DatabaseSync, overrides: Record<string, unknown> = {}): number {
  const repositories = createRepositories(database);
  const order = repositories.createOrder({
    orderNo: '',
    orderedAt: '2026-12-01',
    customerName: '测试客户',
    amountCents: 10000,
    channel: 'online',
    paymentPolicy: 'before_ship',
    logisticsMethod: 'courier',
    receipts: [{ receivedAt: '2026-12-01', amountCents: 10000, paymentMethod: '线上收款', payeeName: '', note: '' }],
    items: [{ name: '测试品', quantity: 2, packCount: 1, unitPriceCents: 5000, amountCents: 10000 }],
    ...overrides,
  });
  return Number((order as unknown as { id: number }).id);
}

function confirmRemainingShipment(database: DatabaseSync, orderId: number): void {
  const repositories = createRepositories(database);
  const detail = repositories.getOrderDetail(orderId) as Record<string, unknown>;
  const items = (detail.items as Array<Record<string, unknown>>).map((item) => ({
    orderItemId: Number(item.id),
    quantity: Math.max(0, Number(item.quantity) - Number(item.shipped_quantity ?? 0)),
  })).filter((entry) => entry.quantity > 0);
  repositories.confirmPartialShipments([{ orderId, trackingNo: '', items }]);
}

describe('渠道（快递/物流）发货流程', () => {
  it('快递单确认备货后直接进入待发货，确认发货直接完成、不进发货中', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database);
    service.transition(orderId, 'pending_packing', 'manual');
    const pending = service.get(orderId) as Record<string, unknown>;
    expect(pending.status).toBe('ship_pending');
    expect((pending.items as Array<Record<string, unknown>>).every((item) => Number(item.shipped_quantity ?? 0) === 0)).toBe(true);

    // 快递单不允许走「发货中」状态推进。
    expect(() => service.transition(orderId, 'shipping', 'manual')).toThrow('不进入发货中');

    // 快递单也不能部分发货进入发货中：必须一次发完剩余数量。
    const repositories = createRepositories(database);
    const firstItem = (pending.items as Array<Record<string, unknown>>)[0];
    expect(() => repositories.confirmPartialShipments([{
      orderId,
      trackingNo: '',
      items: [{ orderItemId: Number(firstItem.id), quantity: 1 }],
    }])).toThrow('不进入发货中');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('ship_pending');

    confirmRemainingShipment(database, orderId);
    const shipped = service.get(orderId) as Record<string, unknown>;
    expect(shipped.status).toBe('shipped');
    expect((shipped.items as Array<Record<string, unknown>>).every((item) => Number(item.shipped_quantity) === Number(item.quantity))).toBe(true);
  });

  it('物流单确认备货后停在待打包，不自动进入待发货', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { logisticsMethod: 'offline' });
    service.transition(orderId, 'pending_packing', 'manual');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('pending_packing');
  });

  it('快递单未收款时停在待发货，确认发货被收款护栏拦下', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { receipts: [] });
    service.transition(orderId, 'pending_packing', 'manual');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('ship_pending');
    expect(() => confirmRemainingShipment(database, orderId)).toThrow('未确认收到货款');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('ship_pending');
  });

  it('先款后货未收齐全款时确认备货被拒，订单留在待备货', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { receipts: [] });
    // 先款后货的新单默认存草稿；这里直接把已发布的待备货单改成先款后货来验证备货门槛。
    database.prepare("UPDATE orders SET payment_policy = 'prepay' WHERE id = ?").run(orderId);
    expect(() => service.transition(orderId, 'pending_packing', 'manual')).toThrow('先款后货');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('pending_stock');
  });

  it('v77 迁移把存量已备货订单改为待打包', () => {
    const database = freshDatabase();
    const orderId = seedOrder(database);
    database.prepare("UPDATE orders SET status = 'stock_reported' WHERE id = ?").run(orderId);
    database.prepare("UPDATE settings SET value = '76' WHERE key = 'schema_version'").run();
    migrateDatabase(database);
    expect(database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)).toEqual({ status: 'pending_packing' });
    expect(String(database.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get()?.value)).toBe('82');
  });
});

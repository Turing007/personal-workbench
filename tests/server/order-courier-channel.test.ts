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

describe('渠道（快递/物流）与快递单自动完成', () => {
  it('快递单备货完成自动推进到已发货，且已发数量补满', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database);
    // 发布草稿 → 待备货（这里直接建正式单：status pending_stock）
    service.transition(orderId, 'stock_reported', 'manual');
    const detail = service.get(orderId) as Record<string, unknown>;
    expect(detail.status).toBe('shipped');
    const items = detail.items as Array<Record<string, unknown>>;
    expect(items.every((item) => Number(item.shipped_quantity) === Number(item.quantity))).toBe(true);
  });

  it('物流单备货完成停在已备货，不自动完成', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { logisticsMethod: 'offline' });
    service.transition(orderId, 'stock_reported', 'manual');
    expect((service.get(orderId) as Record<string, unknown>).status).toBe('stock_reported');
  });

  it('快递单未收款时停住不报错（收款护栏保留）', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { receipts: [] });
    service.transition(orderId, 'stock_reported', 'manual');
    const status = String((service.get(orderId) as Record<string, unknown>).status);
    expect(['stock_reported', 'pending_packing', 'ship_pending']).toContain(status);
    expect(status).not.toBe('shipped');
  });
});

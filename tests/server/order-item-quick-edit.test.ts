import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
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

function seedPlatformOrder(database: DatabaseSync, overrides: Record<string, unknown> = {}): { orderId: number; itemId: number } {
  const order = createRepositories(database).createOrder({
    orderNo: 'P-QUICK-1',
    orderedAt: '2026-12-10',
    customerName: '平台客户',
    amountCents: 31200,
    channel: 'online',
    paymentPolicy: 'before_ship',
    receipts: [{ receivedAt: '2026-12-10', amountCents: 31200, paymentMethod: '线上收款', payeeName: '', note: '' }],
    items: [{ name: '振动器', specification: '裸机+10节一电一充', quantity: 4, packCount: 1, unitPriceCents: 7800, amountCents: 31200, platformProductId: '986140471292', platformSpecId: 'SPEC-Q', needsStock: true }],
    platform: '1688',
    platformOrderNo: 'P-QUICK-1',
    platformStatus: 'waitsellersend',
    ...overrides,
  });
  const orderId = Number((order as unknown as { id: number }).id);
  const itemId = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as { id: number }).id);
  return { orderId, itemId };
}

describe('平台订单行快速编辑（备货口径）', () => {
  it('改规格/数量/备注：行金额按数量×单价重算，订单金额与收付款不变', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);

    const updated = service.updatePlatformItemQuick(orderId, itemId, { specification: '得伟脚', remark: '裸机+10节一电一充', quantity: 2 }) as Record<string, unknown>;
    const items = updated.items as Array<Record<string, unknown>>;
    expect(items[0].specification).toBe('得伟脚');
    expect(items[0].remark).toBe('裸机+10节一电一充');
    expect(Number(items[0].quantity)).toBe(2);
    expect(Number(items[0].amount_cents)).toBe(15600);
    // 订单金额与财务保持平台快照
    expect(Number(updated.amount_cents)).toBe(31200);
    const finance = database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(orderId) as { receivable_cents: number; received_cents: number };
    expect(finance).toEqual({ receivable_cents: 31200, received_cents: 31200 });
  });

  it('非平台单、已发货、非法数量都拒绝', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);
    expect(() => service.updatePlatformItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 0 })).toThrow('数量');
    expect(() => service.updatePlatformItemQuick(orderId, itemId, { specification: '  ', quantity: 1 })).toThrow('规格');
    createRepositories(database).updateOrderStatus(orderId, 'shipped');
    expect(() => service.updatePlatformItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 1 })).toThrow('备货前');

    const offline = createRepositories(database).createOrder({
      orderNo: 'SO-OFF-1', orderedAt: '2026-12-10', customerName: '线下客户', amountCents: 100,
      items: [{ name: '线下品', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100 }],
    });
    const offlineId = Number((offline as unknown as { id: number }).id);
    const offlineItem = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(offlineId) as { id: number }).id);
    expect(() => service.updatePlatformItemQuick(offlineId, offlineItem, { specification: '牧田脚', quantity: 1 })).toThrow('平台订单');
  });

  it('已备货或已有备货确认记录时拒绝修改（确认口径不跟着变）', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);
    createRepositories(database).updateOrderStatus(orderId, 'stock_reported');
    expect(() => service.updatePlatformItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 1 })).toThrow('备货前');

    // 状态即使回退到待备货，只要备货确认记录还在就仍然拒绝。
    const second = seedPlatformOrder(database, { orderNo: 'P-QUICK-3', platformOrderNo: 'P-QUICK-3' });
    database.prepare(`
      INSERT INTO stock_confirmations (supplier, scope, channel, confirmed_at, confirmed_by, note, item_count, total_quantity, detail_json, created_at)
      VALUES ('供应商A', 'day', 'online', '2026-12-10', 'tester', '', 1, 1, ?, '2026-12-10')
    `).run(JSON.stringify({ orders: [{ orderId: second.orderId, orderNo: 'P-QUICK-3', advanced: true }], items: [] }));
    expect(() => service.updatePlatformItemQuick(second.orderId, second.itemId, { specification: '牧田脚', quantity: 1 })).toThrow('备货确认');
  });

  it('迁移 v74：只把未发货平台行的 1688 规格挪到备注并置牧田脚，已发货保持原样', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const pending = seedPlatformOrder(database);
    const shipped = seedPlatformOrder(database, { orderNo: 'P-QUICK-2', platformOrderNo: 'P-QUICK-2' });
    repositories.updateOrderStatus(shipped.orderId, 'shipped');
    // 模拟旧库：把版本号退回 73，重新迁移一次
    database.prepare("UPDATE settings SET value = '73' WHERE key = 'schema_version'").run();
    migrateDatabase(database);
    const pendingItem = database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(pending.itemId) as { specification: string; remark: string };
    expect(pendingItem).toEqual({ specification: '牧田脚', remark: '裸机+10节一电一充' });
    const shippedItem = database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(shipped.itemId) as { specification: string; remark: string };
    expect(shippedItem).toEqual({ specification: '裸机+10节一电一充', remark: '' });
  });
});

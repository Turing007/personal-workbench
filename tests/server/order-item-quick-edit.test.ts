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
    recipientName: '平台收件人',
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

    const updated = service.updateOrderItemQuick(orderId, itemId, { specification: '得伟脚', remark: '裸机+10节一电一充', quantity: 2 }) as Record<string, unknown>;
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

  it('已发货、非法数量都拒绝', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);
    expect(() => service.updateOrderItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 0 })).toThrow('数量');
    expect(() => service.updateOrderItemQuick(orderId, itemId, { specification: '  ', quantity: 1 })).toThrow('规格');
    createRepositories(database).updateOrderStatus(orderId, 'shipped');
    expect(() => service.updateOrderItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 1 })).toThrow('备货前');
  });

  it('线下单快速编辑：改数量重算订单金额与应收，已收不动', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const offline = createRepositories(database).createOrder({
      orderNo: 'SO-OFF-1',
      orderedAt: '2026-12-10',
      customerName: '线下客户',
      amountCents: 5000,
      receipts: [{ receivedAt: '2026-12-10', amountCents: 2000, paymentMethod: '转账', payeeName: '', note: '' }],
      items: [{ name: '线下品', specification: '标准', quantity: 1, packCount: 1, unitPriceCents: 5000, amountCents: 5000 }],
    });
    const offlineId = Number((offline as unknown as { id: number }).id);
    const offlineItem = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(offlineId) as { id: number }).id);
    const updated = service.updateOrderItemQuick(offlineId, offlineItem, { remark: '内部备注', quantity: 3 }) as Record<string, unknown>;
    const items = updated.items as Array<Record<string, unknown>>;
    expect(Number(items[0].quantity)).toBe(3);
    expect(items[0].remark).toBe('内部备注');
    expect(items[0].specification).toBe('标准');
    expect(Number(items[0].amount_cents)).toBe(15000);
    expect(Number(updated.amount_cents)).toBe(15000);
    const finance = database.prepare('SELECT receivable_cents, received_cents, outstanding_cents FROM order_finance WHERE order_id = ?').get(offlineId) as Record<string, unknown>;
    expect(Number(finance.receivable_cents)).toBe(15000);
    expect(Number(finance.received_cents)).toBe(2000);
    expect(Number(finance.outstanding_cents)).toBe(13000);
  });

  it('待打包或已有备货确认记录时拒绝修改数量/规格（确认口径不跟着变）', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);
    createRepositories(database).updateOrderStatus(orderId, 'pending_packing');
    expect(() => service.updateOrderItemQuick(orderId, itemId, { specification: '牧田脚', quantity: 1 })).toThrow('只能修改装箱数');

    // 状态即使回退到待备货，只要备货确认记录还在就仍然拒绝。
    const second = seedPlatformOrder(database, { orderNo: 'P-QUICK-3', platformOrderNo: 'P-QUICK-3' });
    database.prepare(`
      INSERT INTO stock_confirmations (supplier, scope, channel, confirmed_at, confirmed_by, note, item_count, total_quantity, detail_json, created_at)
      VALUES ('供应商A', 'day', 'online', '2026-12-10', 'tester', '', 1, 1, ?, '2026-12-10')
    `).run(JSON.stringify({ orders: [{ orderId: second.orderId, orderNo: 'P-QUICK-3', advanced: true }], items: [] }));
    expect(() => service.updateOrderItemQuick(second.orderId, second.itemId, { specification: '牧田脚', quantity: 1 })).toThrow('备货确认');
  });

  it('迁移 v74 + v83：从 v73 升级到最新后，未发货平台行规格为 1688 原规格、备注清空，已发货保持原样', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const pending = seedPlatformOrder(database);
    const shipped = seedPlatformOrder(database, { orderNo: 'P-QUICK-2', platformOrderNo: 'P-QUICK-2' });
    repositories.updateOrderStatus(shipped.orderId, 'shipped');
    // 模拟旧库：把版本号退回 73，重新迁移一次
    database.prepare("UPDATE settings SET value = '73' WHERE key = 'schema_version'").run();
    migrateDatabase(database);
    const pendingItem = database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(pending.itemId) as { specification: string; remark: string };
    expect(pendingItem).toEqual({ specification: '裸机+10节一电一充', remark: '' });
    const shippedItem = database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(shipped.itemId) as { specification: string; remark: string };
    expect(shippedItem).toEqual({ specification: '裸机+10节一电一充', remark: '' });
  });

  it('待备货可以撤回发布回草稿（清掉逐行备货标记），改完可再发布', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const service = new OrderService({ repositories });
    const { orderId, itemId } = seedPlatformOrder(database);
    expect(String((service.get(orderId) as Record<string, unknown>).status)).toBe('pending_stock');
    database.prepare('UPDATE order_items SET stock_confirmed_at = ? WHERE id = ?').run('2026-12-10T00:00:00.000Z', itemId);

    const rolled = service.transition(orderId, 'draft', 'rollback') as Record<string, unknown>;
    expect(rolled.status).toBe('draft');
    expect(database.prepare('SELECT stock_confirmed_at FROM order_items WHERE id = ?').get(itemId)).toEqual({ stock_confirmed_at: null });

    const published = service.publish(orderId) as Record<string, unknown>;
    expect(published.status).toBe('pending_stock');
  });
});

describe('待打包快速编辑装箱数', () => {
  it('待打包可改装箱数：箱规与箱唛按新装箱数重排；数量/备注仍锁定', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const service = new OrderService({ repositories });
    const { orderId, itemId } = seedPlatformOrder(database);
    const labelsBefore = Number((database.prepare('SELECT COUNT(*) AS n FROM carton_labels WHERE order_id = ?').get(orderId) as { n: number }).n);
    expect(labelsBefore).toBe(4);
    repositories.updateOrderStatus(orderId, 'pending_packing');

    // 只改装箱数：4 件 / 每箱 2 件 → 2 箱
    const updated = service.updateOrderItemQuick(orderId, itemId, { packSize: 2 }) as Record<string, unknown>;
    const items = updated.items as Array<Record<string, unknown>>;
    expect(Number(items[0].pack_count)).toBe(2);
    expect(Number(items[0].quantity)).toBe(4);
    expect(Number((database.prepare('SELECT pack_count FROM order_item_box_sizes WHERE order_item_id = ?').get(itemId) as { pack_count: number }).pack_count)).toBe(2);
    expect(Number((database.prepare('SELECT COUNT(*) AS n FROM carton_labels WHERE order_id = ?').get(orderId) as { n: number }).n)).toBe(2);
    expect(String(updated.status)).toBe('pending_packing');

    // 待打包后再改数量/备注：拒绝
    expect(() => service.updateOrderItemQuick(orderId, itemId, { quantity: 3, packSize: 2 })).toThrow('只能修改装箱数');
    expect(() => service.updateOrderItemQuick(orderId, itemId, { remark: '改备注', packSize: 2 })).toThrow('只能修改装箱数');
    const again = service.updateOrderItemQuick(orderId, itemId, { packSize: 4 }) as Record<string, unknown>;
    expect(Number((again.items as Array<Record<string, unknown>>)[0].pack_count)).toBe(4);
    expect(Number((database.prepare('SELECT COUNT(*) AS n FROM carton_labels WHERE order_id = ?').get(orderId) as { n: number }).n)).toBe(1);
  });

  it('备货前也可改装箱数，数量与装箱数一起改时金额按数量重算', () => {
    const database = freshDatabase();
    const service = new OrderService({ repositories: createRepositories(database) });
    const { orderId, itemId } = seedPlatformOrder(database);
    const updated = service.updateOrderItemQuick(orderId, itemId, { specification: '牧田脚', remark: '裸机+10节一电一充', quantity: 2, packSize: 2 }) as Record<string, unknown>;
    const item = (updated.items as Array<Record<string, unknown>>)[0];
    expect(Number(item.quantity)).toBe(2);
    expect(Number(item.pack_count)).toBe(2);
    expect(Number((database.prepare('SELECT COUNT(*) AS n FROM carton_labels WHERE order_id = ?').get(orderId) as { n: number }).n)).toBe(1);
  });

  it('整单编辑重建产品行时保留平台商品与规格 ID（客户端不带这两个字段）', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const { orderId } = seedPlatformOrder(database);
    repositories.updateOrder(orderId, {
      orderNo: 'P-QUICK-1',
      orderedAt: '2026-12-10',
      customerName: '平台客户',
      recipientName: '平台收件人',
      amountCents: 31200,
      channel: 'online',
      paymentPolicy: 'before_ship',
      items: [{ name: '振动器', specification: '牧田脚', remark: '改行备注', quantity: 1, packCount: 1, unitPriceCents: 7800, amountCents: 7800, needsStock: true }],
    });
    const row = database.prepare('SELECT platform_product_id, platform_spec_id, needs_stock FROM order_items WHERE order_id = ?').get(orderId) as Record<string, unknown>;
    expect(row).toEqual({ platform_product_id: '986140471292', platform_spec_id: 'SPEC-Q', needs_stock: 1 });
  });
});

describe('迁移 v83：原规格从内部备注搬回规格字段', () => {
  it('单行备注原样迁回规格并清空备注；多行备注取最后一行为规格、保留上方原备注', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const a = seedPlatformOrder(database, { orderNo: 'P83-A', platformOrderNo: 'P83-A' });
    const b = seedPlatformOrder(database, { orderNo: 'P83-B', platformOrderNo: 'P83-B' });
    database.prepare("UPDATE order_items SET specification = '牧田脚', remark = '裸机+10节两电一充' WHERE id = ?").run(a.itemId);
    database.prepare("UPDATE order_items SET specification = '牧田脚', remark = '客户要求发顺丰\n裸机-牧田脚' WHERE id = ?").run(b.itemId);
    // 模拟已确认备货数量的行：不动
    database.prepare("UPDATE order_items SET stock_confirmed_quantity = 1 WHERE id = ?").run(a.itemId);

    database.prepare("UPDATE settings SET value = '82' WHERE key = 'schema_version'").run();
    migrateDatabase(database);

    expect(database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(a.itemId)).toEqual({ specification: '牧田脚', remark: '裸机+10节两电一充' });
    expect(database.prepare('SELECT specification, remark FROM order_items WHERE id = ?').get(b.itemId)).toEqual({ specification: '裸机-牧田脚', remark: '客户要求发顺丰' });
  });
});

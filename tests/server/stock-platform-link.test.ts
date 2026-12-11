import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { SettingsRepository } from '../../src/server/db/settings-repository';
import { StockRepository } from '../../src/server/db/stock-repository';
import { StockPreparationService } from '../../src/server/services/stock-service';
import { Platform1688SyncService, type PlatformOrderSource } from '../../src/server/services/1688-sync-service';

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

function buildSyncService(database: DatabaseSync) {
  const settingsRepository = new SettingsRepository(database);
  settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
  const source: PlatformOrderSource = {
    async listOrders() { return { orders: [], total: 0 }; },
    async getLogistics() { return ''; },
  };
  return new Platform1688SyncService({ database, repositories: createRepositories(database), settingsRepository, sourceFactory: () => source });
}

function seedPlatformOrder(database: DatabaseSync, platformProductId: string, platformSpecId: string): { orderId: number; itemId: number } {
  const order = createRepositories(database).createOrder({
    orderNo: `P-${platformProductId}`,
    orderedAt: '2026-12-10',
    customerName: '平台客户',
    amountCents: 10000,
    channel: 'online',
    paymentPolicy: 'before_ship',
    items: [{ name: '下架手电钻', quantity: 2, packCount: 1, unitPriceCents: 5000, amountCents: 10000, platformProductId, platformSpecId, needsStock: true }],
    platform: '1688',
    platformOrderNo: `P-${platformProductId}`,
    platformStatus: 'waitsellersend',
  });
  const orderId = Number((order as unknown as { id: number }).id);
  const itemId = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as { id: number }).id);
  return { orderId, itemId };
}

describe('备货表：未关联的平台订单行', () => {
  it('未关联的平台行出现在「未关联产品」组，手动关联后归到供应商组', () => {
    const database = freshDatabase();
    const { orderId, itemId } = seedPlatformOrder(database, 'GONE-1', 'SPEC-1');
    expect(String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string }).status)).toBe('pending_stock');

    const service = new StockPreparationService(new StockRepository(database));
    const before = service.getPreparation(null);
    expect(before.groups.length).toBe(1);
    expect(before.groups[0].kind).toBe('unlinked');
    expect(before.groups[0].items.length).toBe(1);
    expect(before.groups[0].items[0].platform).toBe(true);
    expect(before.groups[0].items[0].displayName).toBe('下架手电钻');

    const productId = Number(database.prepare("INSERT INTO products (name, sku, supplier, status, created_at, updated_at) VALUES ('系统手电钻', 'VT-1', '高老板', 'active', 't', 't')").run().lastInsertRowid);
    buildSyncService(database).linkOrderItem(itemId, productId);

    const after = service.getPreparation(null);
    expect(after.groups.length).toBe(1);
    expect(after.groups[0].kind).toBe('supplier');
    expect(after.groups[0].title).toBe('高老板');
    expect(after.groups[0].items[0].systemProductId).toBe(productId);
  });

  it('平台已取消/已完成的单不进备货表；非待备货状态也不进', () => {
    const database = freshDatabase();
    const cancelled = seedPlatformOrder(database, 'GONE-2', 'SPEC-2');
    database.prepare("UPDATE orders SET platform_status = 'cancel' WHERE id = ?").run(cancelled.orderId);
    const done = seedPlatformOrder(database, 'GONE-3', 'SPEC-3');
    database.prepare("UPDATE orders SET platform_status = 'success' WHERE id = ?").run(done.orderId);
    const service = new StockPreparationService(new StockRepository(database));
    expect(service.getPreparation(null).groups.length).toBe(0);
  });
});

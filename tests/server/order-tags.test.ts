import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { OrderTagRepository } from '../../src/server/db/order-tag-repository';
import { authInject, setupAdmin } from './helpers/auth';
import type { FastifyInstance } from 'fastify';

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

function seedOrder(database: DatabaseSync, overrides: Record<string, unknown> = {}): number {
  const repositories = createRepositories(database);
  const order = repositories.createOrder({
    orderNo: '',
    orderedAt: '2026-12-01',
    customerName: '测试客户',
    amountCents: 100,
    channel: 'online',
    items: [{ name: '测试品', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100 }],
    ...overrides,
  });
  return Number((order as unknown as { id: number }).id);
}

describe('订单标签', () => {
  it('CRUD、打标、批量追加不覆盖、按标签筛选', async () => {
    const database = freshDatabase();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);
    const a = await authInject(app, { method: 'POST', url: '/api/order-tags', payload: { name: '加急', color: '#ef4444' } });
    expect(a.statusCode).toBe(201);
    const b = await authInject(app, { method: 'POST', url: '/api/order-tags', payload: { name: '重要', color: '#3b82f6' } });
    const tagA = Number(a.json().data.id);
    const tagB = Number(b.json().data.id);
    const order1 = seedOrder(database);
    const order2 = seedOrder(database);
    await authInject(app, { method: 'PUT', url: `/api/orders/${order1}/tags`, payload: { tagIds: [tagA] } });
    await authInject(app, { method: 'POST', url: '/api/orders/tags/batch', payload: { orderIds: [order1], tagIds: [tagB], action: 'add' } });
    const repo = createRepositories(database);
    expect(repo.listOrders({ tagIds: [tagA] }).total).toBe(1);
    expect(repo.listOrders({ tagIds: [tagB] }).total).toBe(1);
    // order1 同时有两个标签
    const tags = new OrderTagRepository(database).listForOrder(order1);
    expect(tags.map((tag) => tag.name).sort()).toEqual(['加急', '重要']);
    // 删除标签解除标记
    await authInject(app, { method: 'DELETE', url: `/api/order-tags/${tagA}` });
    expect(createRepositories(database).listOrders({ tagIds: [tagA] }).total).toBe(0);
    void order2;
  });
});

describe('买家留言已阅', () => {
  it('标记已阅后 buyer_remark_read 置 1', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const order = repositories.createOrder({
      orderNo: 'P-REMARK',
      orderedAt: '2026-12-01',
      customerName: '临时客户',
      amountCents: 100,
      channel: 'online',
      platform: '1688',
      platformOrderNo: 'P-REMARK',
      platformStatus: 'waitsellersend',
      remark: '买家留言',
      isDraft: true,
      items: [{ name: '平台品', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100, platformSpecId: 'S1' }],
    });
    const id = Number((order as unknown as { id: number }).id);
    const repo = new OrderTagRepository(database);
    repo.setRemarkRead(id, true);
    const row = database.prepare('SELECT buyer_remark_read FROM orders WHERE id = ?').get(id) as { buyer_remark_read: number };
    expect(row.buyer_remark_read).toBe(1);
  });
});

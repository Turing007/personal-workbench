import type { FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { authInject, setupAdmin } from './helpers/auth';

const contexts: Array<{ app: FastifyInstance; database: DatabaseSync }> = [];

afterEach(() => {
  while (contexts.length) contexts.pop()!.database.close();
});

async function testApp(): Promise<{ app: FastifyInstance; database: DatabaseSync }> {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  const app = await createApp({ database });
  await setupAdmin(app);
  contexts.push({ app, database });
  return { app, database };
}

async function createProduct(app: FastifyInstance, name: string, supplier: string, sku: string): Promise<number> {
  const response = await authInject(app, {
    method: 'POST',
    url: '/api/products',
    payload: {
      name,
      specification: '标准',
      sku,
      supplier,
      status: 'active',
      packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 10 }],
    },
  });
  expect(response.statusCode).toBe(201);
  return Number(response.json().data.id);
}

function orderPayload(orderNo: string, items: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    orderNo,
    orderedAt: '2026-12-19T08:00:00.000Z',
    channel: 'offline',
    customerName: '配件测试客户',
    recipientName: '张三',
    recipientInfo: '深圳市宝安区',
    amount: 0,
    trackingNo: '',
    paymentNote: '',
    remark: '',
    items,
    ...overrides,
  };
}

async function createOrder(app: FastifyInstance, orderNo: string, items: Array<Record<string, unknown>>) {
  const response = await authInject(app, { method: 'POST', url: '/api/orders', payload: orderPayload(orderNo, items) });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().data as Record<string, unknown> & { id: number; items: Array<Record<string, unknown>> };
}

async function preparation(app: FastifyInstance) {
  const response = await authInject(app, { method: 'GET', url: '/api/stock/preparation' });
  expect(response.statusCode).toBe(200);
  return response.json().data as { groups: Array<Record<string, any>>; supplierCount: number; orderCount: number };
}

function orderStatus(database: DatabaseSync, orderId: number): string {
  return String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status?: unknown } | undefined)?.status ?? '');
}

describe('随主机配件：箱唛重排与备货卡片', () => {
  it('随主机配件与需备货开关都保存生效，切换配件后箱唛按新结构重排', async () => {
    const { app, database } = await testApp();
    const mainId = await createProduct(app, '棘轮扳手', '甲供', 'MAIN-1');
    const socketId = await createProduct(app, '套筒10件套', '乙供', 'SOCK-1');
    const created = await createOrder(app, 'SO-ACC-1', [
      { productId: mainId, name: '棘轮扳手', sku: 'MAIN-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000 },
      { productId: socketId, name: '套筒10件套', sku: 'SOCK-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 500, needsStock: false, isAccessory: true },
    ]);
    const detail = (await authInject(app, { method: 'GET', url: `/api/orders/${created.id}/detail` })).json().data;
    const [mainItem, socketItem] = detail.items as Array<Record<string, unknown>>;
    expect(socketItem).toMatchObject({ is_accessory: 1, needs_stock: 0 });
    expect(mainItem).toMatchObject({ is_accessory: 0, needs_stock: 1 });
    // 套筒随主机配件：从独立 4 张箱唛重排为只按主机算的 2 张，配件并入第 1 张且不占箱号。
    const labels = detail.labels as Array<Record<string, unknown>>;
    expect(labels).toHaveLength(2);
    const labelItems = labels.flatMap((label) => label.items as Array<Record<string, unknown>>);
    const accessoryLines = labelItems.filter((line) => Number(line.orderItemId) === Number(socketItem.id));
    expect(accessoryLines).toHaveLength(1);
    expect(Number(accessoryLines[0].boxCount)).toBe(0);
    expect(Number(accessoryLines[0].totalCount)).toBe(2);

    // 改回普通两行：箱唛按新结构重排回 4 张。
    const toggledOff = await authInject(app, {
      method: 'PUT',
      url: `/api/orders/${created.id}`,
      payload: orderPayload('SO-ACC-1', [
        { productId: mainId, name: '棘轮扳手', sku: 'MAIN-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000, needsStock: true, isAccessory: false },
        { productId: socketId, name: '套筒10件套', sku: 'SOCK-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 500, needsStock: true, isAccessory: false },
      ]),
    });
    expect(toggledOff.statusCode, toggledOff.body).toBe(200);
    expect(toggledOff.json().data.items[1]).toMatchObject({ is_accessory: 0, needs_stock: 1 });
    expect(toggledOff.json().data.labels).toHaveLength(4);

    // 再切回配件 + 取消需备货：箱唛回到 2 张，备货表只剩主机。
    const finalUpdate = await authInject(app, {
      method: 'PUT',
      url: `/api/orders/${created.id}`,
      payload: orderPayload('SO-ACC-1', [
        { productId: mainId, name: '棘轮扳手', sku: 'MAIN-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000, needsStock: true, isAccessory: false },
        { productId: socketId, name: '套筒10件套', sku: 'SOCK-1', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 500, needsStock: false, isAccessory: true },
      ]),
    });
    expect(finalUpdate.statusCode, finalUpdate.body).toBe(200);
    expect(finalUpdate.json().data.labels).toHaveLength(2);
    expect(finalUpdate.json().data.items[1]).toMatchObject({ is_accessory: 1, needs_stock: 0 });

    // 需备货取消的行不进备货表；主机确认备货后整单可正常推进（不被无备货行卡住）。
    const before = await preparation(app);
    expect(before.groups.map((group) => [group.kind, group.title])).toEqual([['supplier', '甲供']]);
    expect(before.groups[0].items[0]).toMatchObject({ displayName: '棘轮扳手', quantity: 2 });
    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '甲供', displayName: '棘轮扳手', specification: '牧田脚', quantity: 2 },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    expect(confirmed.json().data.advancedOrderIds).toEqual([created.id]);
    expect(orderStatus(database, created.id)).toBe('pending_packing');
  });

  it('勾选配件的备货归组按产品自身供应商走（只影响箱唛不占箱号，不影响备货找谁买），未关联产品的配件仍进配件卡片', async () => {
    const { app, database } = await testApp();
    const mainId = await createProduct(app, '棘轮扳手', '甲供', 'MAIN-2');
    const socketId = await createProduct(app, '套筒10件套', '乙供', 'SOCK-2');
    const created = await createOrder(app, 'SO-ACC-2', [
      { productId: mainId, name: '棘轮扳手', sku: 'MAIN-2', specification: '牧田脚', packCount: 10, quantity: 2, unitPriceCents: 1000 },
      { productId: socketId, name: '套筒10件套', sku: 'SOCK-2', specification: '牧田脚', packCount: 10, quantity: 2, unitPriceCents: 500, isAccessory: true },
      { name: '无品牌充电器', specification: '牧田脚', packCount: 1, quantity: 1, unitPriceCents: 300, isAccessory: true },
    ]);
    const prep = await preparation(app);
    expect(prep.groups.map((group) => [group.kind, group.title])).toEqual([
      ['supplier', '甲供'],
      ['supplier', '乙供'],
      ['accessory', '配件'],
    ].sort((a, b) => a[0] === 'supplier' && b[0] === 'supplier' ? String(a[1]).localeCompare(String(b[1]), 'zh-Hans-CN') : (a[0] === 'supplier' ? -1 : b[0] === 'supplier' ? 1 : 0)));
    expect(prep.supplierCount).toBe(2);
    const supplierGroup = prep.groups.find((group) => group.title === '甲供')!;
    expect(supplierGroup.items.map((item: Record<string, unknown>) => item.displayName)).toEqual(['棘轮扳手']);
    const accessoryGroup = prep.groups.find((group) => group.kind === 'accessory')!;
    expect(accessoryGroup.items.map((item: Record<string, unknown>) => [item.displayName, item.quantity])).toEqual([
      ['无品牌充电器', 1],
    ]);

    const confirmedSocket = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '乙供', displayName: '套筒10件套', specification: '牧田脚', quantity: 2 },
    });
    expect(confirmedSocket.statusCode, confirmedSocket.body).toBe(201);
    expect(confirmedSocket.json().data.advancedOrderIds).toEqual([]);
    const confirmedCharger = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '配件', displayName: '无品牌充电器', specification: '牧田脚', quantity: 1 },
    });
    expect(confirmedCharger.statusCode, confirmedCharger.body).toBe(201);
    const confirmedMain = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '甲供', displayName: '棘轮扳手', specification: '牧田脚', quantity: 2 },
    });
    expect(confirmedMain.statusCode, confirmedMain.body).toBe(201);
    expect(confirmedMain.json().data.advancedOrderIds).toEqual([created.id]);
    expect(orderStatus(database, created.id)).toBe('pending_packing');
  });

  it('旧版本已勾选配件但箱唛仍单独占箱的订单，再次保存会按配件重排', async () => {
    const { app, database } = await testApp();
    const mainId = await createProduct(app, '棘轮扳手', '甲供', 'MAIN-3');
    const socketId = await createProduct(app, '套筒10件套', '乙供', 'SOCK-3');
    const created = await createOrder(app, 'SO-ACC-3', [
      { productId: mainId, name: '棘轮扳手', sku: 'MAIN-3', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000 },
      { productId: socketId, name: '套筒10件套', sku: 'SOCK-3', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 500 },
    ]);
    const detail = (await authInject(app, { method: 'GET', url: `/api/orders/${created.id}/detail` })).json().data;
    expect(detail.labels).toHaveLength(4);
    const socketItemId = Number((detail.items as Array<Record<string, unknown>>)[1].id);
    // 模拟旧版本：配件已勾选保存，但箱唛没重排。
    database.prepare('UPDATE order_items SET is_accessory = 1 WHERE id = ?').run(socketItemId);

    const updated = await authInject(app, {
      method: 'PUT',
      url: `/api/orders/${created.id}`,
      payload: orderPayload('SO-ACC-3', [
        { productId: mainId, name: '棘轮扳手', sku: 'MAIN-3', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000, isAccessory: false },
        { productId: socketId, name: '套筒10件套', sku: 'SOCK-3', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 500, isAccessory: true },
      ]),
    });
    expect(updated.statusCode, updated.body).toBe(200);
    const labels = updated.json().data.labels as Array<Record<string, unknown>>;
    expect(labels).toHaveLength(2);
    const newSocketItemId = Number((updated.json().data.items as Array<Record<string, unknown>>)[1].id);
    const accessoryLines = labels.flatMap((label) => label.items as Array<Record<string, unknown>>)
      .filter((line) => Number(line.orderItemId) === newSocketItemId);
    expect(accessoryLines).toHaveLength(1);
    expect(Number(accessoryLines[0].boxCount)).toBe(0);
  });
});

import type { FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { authInject, setupAdmin } from './helpers/auth';

const contexts: Array<{ app: FastifyInstance; database: DatabaseSync }> = [];

afterEach(() => {
  while (contexts.length) {
    contexts.pop()!.database.close();
  }
});

async function testApp(): Promise<{ app: FastifyInstance; database: DatabaseSync }> {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  const app = await createApp({ database });
  await setupAdmin(app);
  contexts.push({ app, database });
  return { app, database };
}

interface TestProduct {
  id: number;
  name: string;
  sku: string;
  specification: string;
  supplier: string;
  packCount: number;
}

async function createProduct(
  app: FastifyInstance,
  overrides: Partial<TestProduct> = {},
): Promise<TestProduct> {
  const product: TestProduct = {
    id: 0,
    name: 'A款扳手',
    sku: 'ANG-1',
    specification: '标准',
    supplier: '甲供',
    packCount: 4,
    ...overrides,
  };
  const created = await authInject(app, {
    method: 'POST',
    url: '/api/products',
    payload: {
      name: product.name,
      specification: product.specification,
      sku: product.sku,
      supplier: product.supplier,
      status: 'active',
      packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: product.packCount }],
    },
  });
  expect(created.statusCode).toBe(201);
  return { ...product, id: Number(created.json().data.id) };
}

interface TestOrderOptions {
  orderedAt?: string;
  channel?: string;
  customerName?: string;
  recipientName?: string;
  recipientInfo?: string;
  items: Array<Record<string, unknown>>;
}

async function createOrder(app: FastifyInstance, options: TestOrderOptions) {
  const created = await authInject(app, {
    method: 'POST',
    url: '/api/orders',
    payload: {
      orderNo: '',
      orderedAt: options.orderedAt ?? '2026-09-08',
      channel: options.channel ?? 'offline',
      customerName: options.customerName ?? '合并客户',
      recipientName: options.recipientName ?? '张三',
      recipientInfo: options.recipientInfo ?? '深圳市宝安区',
      amount: 0,
      trackingNo: '',
      paymentNote: '',
      remark: '',
      items: options.items,
    },
  });
  expect(created.statusCode).toBe(201);
  return created.json().data as Record<string, unknown> & { id: number; items: Array<Record<string, unknown>> };
}

function productItem(product: TestProduct, quantity: number, unitPriceCents = 1000): Record<string, unknown> {
  return {
    name: product.name,
    productId: product.id,
    sku: product.sku,
    specification: product.specification,
    packagingName: '彩盒',
    packCount: product.packCount,
    quantity,
    unitPriceCents,
  };
}

function markPaid(database: DatabaseSync, orderId: number): void {
  database.prepare(
    "UPDATE order_finance SET received_cents = receivable_cents, outstanding_cents = 0, payment_status = 'paid', updated_at = ? WHERE order_id = ?",
  ).run(new Date().toISOString(), orderId);
}

async function advanceToShipping(app: FastifyInstance, orderId: number): Promise<void> {
  for (const to of ['stock_reported', 'pending_packing', 'ship_pending', 'shipping']) {
    const response = await authInject(app, { method: 'POST', url: `/api/orders/${orderId}/status`, payload: { to } });
    expect(response.statusCode, to).toBe(200);
  }
}

async function partialShip(
  app: FastifyInstance,
  orderId: number,
  trackingNo: string,
  items: Array<{ orderItemId: number; quantity: number }>,
) {
  const response = await authInject(app, {
    method: 'POST',
    url: '/api/shipping/partial',
    payload: { orders: [{ orderId, trackingNo, items }] },
  });
  expect(response.statusCode).toBe(201);
  return response.json().data.shipments[0] as Record<string, unknown> & { id: number };
}

async function preparation(app: FastifyInstance) {
  const response = await authInject(app, { method: 'GET', url: '/api/stock/preparation' });
  expect(response.statusCode).toBe(200);
  return response.json().data;
}

function preparationQuantities(data: Awaited<ReturnType<typeof preparation>>): Array<{ supplier: string; name: string; quantity: number }> {
  return (data.groups as Array<Record<string, unknown>>).flatMap((group) => (
    (group.items as Array<Record<string, unknown>>).map((item) => ({
      supplier: String(group.title ?? ''),
      name: String(item.displayName ?? ''),
      quantity: Number(item.quantity ?? 0),
    }))
  ));
}

function orderStatus(database: DatabaseSync, orderId: number): string {
  return String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status?: unknown } | undefined)?.status ?? '');
}

function shipmentCount(database: DatabaseSync, orderId: number): number {
  return Number((database.prepare('SELECT COUNT(*) AS count FROM shipments WHERE order_id = ?').get(orderId) as { count?: number }).count ?? 0);
}

describe('发货中（已部分发货）订单合并', () => {
  it('两张发货中订单合并回待备货：保留已发数量，发货记录改挂并映射新行，箱唛按剩余尾数重出，备货按剩余确认', async () => {
    const { app, database } = await testApp();
    const product = await createProduct(app);
    const orderA = await createOrder(app, {
      orderedAt: '2026-09-08T08:00:00.000Z',
      items: [productItem(product, 5)],
    });
    const orderB = await createOrder(app, {
      orderedAt: '2026-09-09T08:00:00.000Z',
      items: [productItem(product, 7)],
    });
    markPaid(database, orderA.id);
    markPaid(database, orderB.id);
    await advanceToShipping(app, orderA.id);
    await advanceToShipping(app, orderB.id);
    await partialShip(app, orderA.id, 'TRK-A', [{ orderItemId: Number(orderA.items[0].id), quantity: 2 }]);
    await partialShip(app, orderB.id, 'TRK-B', [{ orderItemId: Number(orderB.items[0].id), quantity: 2 }]);
    expect(orderStatus(database, orderA.id)).toBe('shipping');
    expect(orderStatus(database, orderB.id)).toBe('shipping');

    const beforeA = (await authInject(app, { method: 'GET', url: `/api/orders/${orderA.id}/detail` })).json().data;
    const beforeB = (await authInject(app, { method: 'GET', url: `/api/orders/${orderB.id}/detail` })).json().data;
    expect(beforeA.labels).toHaveLength(2);
    expect(beforeB.labels).toHaveLength(2);

    const merged = await authInject(app, {
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [orderA.id, orderB.id], masterOrderId: orderA.id },
    });
    expect(merged.statusCode).toBe(200);
    const master = merged.json().data;
    expect(master).toMatchObject({ id: orderA.id, status: 'pending_stock', amount_cents: 12000 });
    expect(master.items.map((item: Record<string, unknown>) => ({
      quantity: Number(item.quantity),
      shipped: Number(item.shipped_quantity ?? 0),
      confirmed: Number(item.stock_confirmed_quantity ?? 0),
    }))).toEqual([
      { quantity: 5, shipped: 2, confirmed: 0 },
      { quantity: 7, shipped: 2, confirmed: 0 },
    ]);
    const [masterRowA, masterRowB] = master.items as Array<Record<string, unknown>>;

    // 非主单归档、财务清零；主单汇总应收/已收。
    expect(database.prepare('SELECT status, merged_into_order_id, finance_master_order_id FROM orders WHERE id = ?').get(orderB.id))
      .toMatchObject({ status: 'merged', merged_into_order_id: orderA.id, finance_master_order_id: orderA.id });
    expect(database.prepare('SELECT receivable_cents, received_cents, outstanding_cents FROM order_finance WHERE order_id = ?').get(orderA.id))
      .toMatchObject({ receivable_cents: 12000, received_cents: 12000, outstanding_cents: 0 });
    expect(database.prepare('SELECT receivable_cents, received_cents, outstanding_cents FROM order_finance WHERE order_id = ?').get(orderB.id))
      .toMatchObject({ receivable_cents: 0, received_cents: 0, outstanding_cents: 0 });

    // 发货记录改挂主单，发货明细行映射到主单新行。
    expect(shipmentCount(database, orderA.id)).toBe(2);
    expect(shipmentCount(database, orderB.id)).toBe(0);
    const shipments = (await authInject(app, { method: 'GET', url: `/api/shipping/orders/${orderA.id}/shipments` })).json().data as Array<Record<string, unknown>>;
    const byTracking = new Map(shipments.map((shipment) => [String(shipment.trackingNo), shipment]));
    expect(byTracking.get('TRK-A')?.items).toEqual([expect.objectContaining({ orderItemId: Number(masterRowA.id), quantity: 2 })]);
    expect(byTracking.get('TRK-B')?.items).toEqual([expect.objectContaining({ orderItemId: Number(masterRowB.id), quantity: 2 })]);

    // 箱唛只按剩余数量重出：剩余 3 + 5 = 8 件，每箱 4 件 → 2 箱。
    const labels = master.labels as Array<Record<string, unknown>>;
    expect(labels).toHaveLength(2);
    const labelItems = labels.flatMap((label) => label.items as Array<Record<string, unknown>>);
    expect(labelItems.reduce((sum, item) => sum + Number(item.total_count ?? item.totalCount ?? 0), 0)).toBe(8);

    // 备货表按剩余待备数量显示（3 + 5 = 8），确认后推进到已备货。
    const pending = await preparation(app);
    expect(preparationQuantities(pending)).toEqual([{ supplier: '甲供', name: 'A款扳手', quantity: 8 }]);
    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '甲供', displayName: 'A款扳手', specification: '标准', quantity: 8 },
    });
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json().data.advancedOrderIds).toEqual([orderA.id]);
    expect(orderStatus(database, orderA.id)).toBe('stock_reported');
    expect((await preparation(app)).orderCount).toBe(0);
    expect(database.prepare('SELECT stock_confirmed_quantity FROM order_items WHERE id = ?').get(Number(masterRowA.id))?.stock_confirmed_quantity).toBe(3);
    expect(database.prepare('SELECT stock_confirmed_quantity FROM order_items WHERE id = ?').get(Number(masterRowB.id))?.stock_confirmed_quantity).toBe(5);

    // 走完剩余流程：发完剩余 8 件时箱数按重出的箱唛 2 箱对齐（逐行算会是 1 + 2 = 3 箱）。
    for (const to of ['pending_packing', 'ship_pending', 'shipping']) {
      const advanced = await authInject(app, { method: 'POST', url: `/api/orders/${orderA.id}/status`, payload: { to } });
      expect(advanced.statusCode, to).toBe(200);
    }
    const finalShipment = await partialShip(app, orderA.id, 'TRK-FINAL', [
      { orderItemId: Number(masterRowA.id), quantity: 3 },
      { orderItemId: Number(masterRowB.id), quantity: 5 },
    ]);
    expect(finalShipment.totalBoxes).toBe(2);
    expect((finalShipment.items as Array<Record<string, unknown>>).reduce((sum, item) => sum + Number(item.boxes), 0)).toBe(2);
    expect(orderStatus(database, orderA.id)).toBe('shipped');
    expect(database.prepare('SELECT shipped_quantity FROM order_items WHERE id = ?').get(Number(masterRowA.id))?.shipped_quantity).toBe(5);
    expect(database.prepare('SELECT shipped_quantity FROM order_items WHERE id = ?').get(Number(masterRowB.id))?.shipped_quantity).toBe(7);
  });

  it('合并后历史发货记录仍可撤销：回补主单行已发数量，状态按现有规则回退', async () => {
    const { app, database } = await testApp();
    const product = await createProduct(app);
    const orderX = await createOrder(app, {
      orderedAt: '2026-09-08T08:00:00.000Z',
      items: [productItem(product, 5)],
    });
    const orderY = await createOrder(app, {
      orderedAt: '2026-09-09T08:00:00.000Z',
      items: [productItem(product, 3)],
    });
    markPaid(database, orderX.id);
    markPaid(database, orderY.id);
    await advanceToShipping(app, orderX.id);
    await advanceToShipping(app, orderY.id);
    await partialShip(app, orderX.id, 'TRK-X', [{ orderItemId: Number(orderX.items[0].id), quantity: 2 }]);
    await partialShip(app, orderY.id, 'TRK-Y', [{ orderItemId: Number(orderY.items[0].id), quantity: 1 }]);

    const merged = await authInject(app, {
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [orderX.id, orderY.id], masterOrderId: orderX.id },
    });
    expect(merged.statusCode).toBe(200);
    const [rowX, rowY] = merged.json().data.items as Array<Record<string, unknown>>;
    expect([rowX.quantity, rowX.shipped_quantity, rowY.quantity, rowY.shipped_quantity]).toEqual([5, 2, 3, 1]);
    expect(shipmentCount(database, orderX.id)).toBe(2);

    const history = (await authInject(app, { method: 'GET', url: `/api/shipping/orders/${orderX.id}/shipments` })).json().data as Array<Record<string, unknown>>;
    const shipmentY = history.find((shipment) => shipment.trackingNo === 'TRK-Y')!;
    const shipmentX = history.find((shipment) => shipment.trackingNo === 'TRK-X')!;

    const voidY = await authInject(app, { method: 'DELETE', url: `/api/shipping/shipments/${shipmentY.id}` });
    expect(voidY.statusCode).toBe(200);
    expect(database.prepare('SELECT shipped_quantity FROM order_items WHERE id = ?').get(Number(rowX.id))?.shipped_quantity).toBe(2);
    expect(database.prepare('SELECT shipped_quantity FROM order_items WHERE id = ?').get(Number(rowY.id))?.shipped_quantity).toBe(0);
    expect(shipmentCount(database, orderX.id)).toBe(1);
    expect(orderStatus(database, orderX.id)).toBe('shipping');

    const voidX = await authInject(app, { method: 'DELETE', url: `/api/shipping/shipments/${shipmentX.id}` });
    expect(voidX.statusCode).toBe(200);
    expect(database.prepare('SELECT shipped_quantity FROM order_items WHERE id = ?').get(Number(rowX.id))?.shipped_quantity).toBe(0);
    expect(shipmentCount(database, orderX.id)).toBe(0);
    expect(orderStatus(database, orderX.id)).toBe('shipping');
  });

  it('整行已发完不出箱唛也不进备货表，剩余行按尾数合并', async () => {
    const { app, database } = await testApp();
    const productA = await createProduct(app, { name: 'A款扳手', sku: 'ANG-1', specification: '标准' });
    const productB = await createProduct(app, { name: 'B款扳手', sku: 'B-1', specification: '大号' });
    const orderZ = await createOrder(app, {
      orderedAt: '2026-09-08T08:00:00.000Z',
      items: [productItem(productA, 2), productItem(productB, 5)],
    });
    const orderW = await createOrder(app, {
      orderedAt: '2026-09-09T08:00:00.000Z',
      items: [productItem(productB, 3)],
    });
    markPaid(database, orderZ.id);
    markPaid(database, orderW.id);
    await advanceToShipping(app, orderZ.id);
    await advanceToShipping(app, orderW.id);
    const itemA = orderZ.items.find((item) => item.name === 'A款扳手')!;
    const itemB = orderZ.items.find((item) => item.name === 'B款扳手')!;
    // 订单 Z：A 款 2 件全部发完，B 款 5 件只发 1 件（剩余 4）；W：B 款 3 件发 1 件（剩余 2）。
    await partialShip(app, orderZ.id, 'TRK-Z', [
      { orderItemId: Number(itemA.id), quantity: 2 },
      { orderItemId: Number(itemB.id), quantity: 1 },
    ]);
    await partialShip(app, orderW.id, 'TRK-W', [{ orderItemId: Number(orderW.items[0].id), quantity: 1 }]);
    expect(orderStatus(database, orderZ.id)).toBe('shipping');

    const merged = await authInject(app, {
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [orderZ.id, orderW.id], masterOrderId: orderZ.id },
    });
    expect(merged.statusCode).toBe(200);
    const master = merged.json().data;
    expect(master.items.map((item: Record<string, unknown>) => [item.name, Number(item.quantity), Number(item.shipped_quantity)]))
      .toEqual([['A款扳手', 2, 2], ['B款扳手', 5, 1], ['B款扳手', 3, 1]]);

    const labels = master.labels as Array<Record<string, unknown>>;
    const labelItems = labels.flatMap((label) => label.items as Array<Record<string, unknown>>);
    expect(labelItems.some((item) => item.name === 'A款扳手')).toBe(false);
    expect(labelItems.every((item) => item.name === 'B款扳手')).toBe(true);
    expect(labels).toHaveLength(2);
    expect(labelItems.reduce((sum, item) => sum + Number(item.total_count ?? item.totalCount ?? 0), 0)).toBe(6);

    const pending = await preparation(app);
    expect(preparationQuantities(pending)).toEqual([{ supplier: '甲供', name: 'B款扳手', quantity: 6 }]);
    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '甲供', displayName: 'B款扳手', specification: '大号', quantity: 6 },
    });
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json().data.advancedOrderIds).toEqual([orderZ.id]);
  });

  it('合并候选包含同客户同地址的发货中订单（带剩余待发数量），排除已发货/其他客户/其他地址', async () => {
    const { app, database } = await testApp();
    const product = await createProduct(app);
    const base = await createOrder(app, { orderedAt: '2026-09-08T08:00:00.000Z', items: [productItem(product, 2)] });
    const shippingOne = await createOrder(app, { orderedAt: '2026-09-09T08:00:00.000Z', items: [productItem(product, 5)] });
    const shippingTwo = await createOrder(app, { orderedAt: '2026-09-10T08:00:00.000Z', items: [productItem(product, 3)] });
    const shipped = await createOrder(app, { orderedAt: '2026-09-11T08:00:00.000Z', items: [productItem(product, 1)] });
    await createOrder(app, { orderedAt: '2026-09-12T08:00:00.000Z', recipientInfo: '北京市朝阳区', items: [productItem(product, 1)] });
    await createOrder(app, { orderedAt: '2026-09-13T08:00:00.000Z', customerName: '另一个客户', items: [productItem(product, 1)] });
    for (const order of [shippingOne, shippingTwo]) {
      markPaid(database, order.id);
      await advanceToShipping(app, order.id);
    }
    await partialShip(app, shippingOne.id, 'TRK-S1', [{ orderItemId: Number(shippingOne.items[0].id), quantity: 2 }]);
    await partialShip(app, shippingTwo.id, 'TRK-S2', [{ orderItemId: Number(shippingTwo.items[0].id), quantity: 1 }]);
    database.prepare("UPDATE orders SET status = 'shipped' WHERE id = ?").run(shipped.id);

    const fromBase = (await authInject(app, { method: 'GET', url: `/api/orders/${base.id}/merge-candidates` })).json().data;
    expect(fromBase).toMatchObject({ canMerge: true, reason: '' });
    const baseCandidateIds = (fromBase.candidates as Array<Record<string, unknown>>).map((row) => Number(row.id));
    expect(baseCandidateIds).toContain(shippingOne.id);
    expect(baseCandidateIds).toContain(shippingTwo.id);
    expect(baseCandidateIds).not.toContain(shipped.id);
    expect(baseCandidateIds).toHaveLength(2);
    const candidateOne = (fromBase.candidates as Array<Record<string, unknown>>).find((row) => Number(row.id) === shippingOne.id)!;
    expect(candidateOne).toMatchObject({ status: 'shipping', remaining_quantity: 3 });

    const fromShipping = (await authInject(app, { method: 'GET', url: `/api/orders/${shippingOne.id}/merge-candidates` })).json().data;
    expect(fromShipping).toMatchObject({ canMerge: true, reason: '' });
    const shippingCandidateIds = (fromShipping.candidates as Array<Record<string, unknown>>).map((row) => Number(row.id));
    expect(shippingCandidateIds).toContain(base.id);
    expect(shippingCandidateIds).toContain(shippingTwo.id);
    expect(shippingCandidateIds).not.toContain(shipped.id);

    const fromShipped = (await authInject(app, { method: 'GET', url: `/api/orders/${shipped.id}/merge-candidates` })).json().data;
    expect(fromShipped).toMatchObject({ canMerge: false, candidates: [] });
    expect(fromShipped.reason).toContain('已发货');

    const rejected = await authInject(app, {
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [base.id, shipped.id], masterOrderId: base.id },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.message).toContain('不能合并');
  });
});

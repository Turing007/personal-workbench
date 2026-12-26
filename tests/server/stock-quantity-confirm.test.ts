import type { FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { authInject, setupAdmin } from './helpers/auth';

const contexts: Array<{ app: FastifyInstance; database: DatabaseSync }> = [];

afterEach(() => {
  while (contexts.length) {
    const context = contexts.pop()!;
    context.database.close();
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

async function createProduct(app: FastifyInstance, name: string, supplier: string): Promise<number> {
  const product = await authInject(app, {
    method: 'POST',
    url: '/api/products',
    payload: {
      name,
      specification: '标准',
      sku: '',
      supplier,
      status: 'active',
      packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 100 }],
    },
  });
  expect(product.statusCode).toBe(201);
  return Number(product.json().data.id);
}

async function createOrder(
  app: FastifyInstance,
  orderedAt: string,
  items: Array<Record<string, unknown>>,
): Promise<number> {
  const created = await authInject(app, {
    method: 'POST',
    url: '/api/orders',
    payload: {
      orderNo: '',
      orderedAt,
      channel: 'offline',
      recipientName: '张三',
      recipientInfo: '',
      amount: 0,
      trackingNo: '',
      paymentNote: '',
      remark: '',
      items,
    },
  });
  expect(created.statusCode).toBe(201);
  return Number(created.json().data.id);
}

async function preparation(app: FastifyInstance) {
  const list = await authInject(app, { method: 'GET', url: '/api/stock/preparation' });
  expect(list.statusCode).toBe(200);
  return list.json().data;
}

function itemQuantities(database: DatabaseSync, orderId: number): Array<{ quantity: number; confirmed: number }> {
  return (database.prepare('SELECT quantity, stock_confirmed_quantity FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as Array<Record<string, unknown>>)
    .map((row) => ({ quantity: Number(row.quantity ?? 0), confirmed: Number(row.stock_confirmed_quantity ?? 0) }));
}

function orderStatus(database: DatabaseSync, orderId: number): string {
  return String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status?: unknown } | undefined)?.status ?? '');
}

describe('备货按数量确认', () => {
  it('按下单时间优先分配，早单备齐自动推进，晚单可部分确认', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'A款扳手', '甲供');
    const early = await createOrder(app, '2026-09-08T08:00:00.000Z', [
      { name: 'A款扳手', productId, sku: '', specification: '牧田脚', quantity: 5, unitPriceCents: 1000 },
    ]);
    const late = await createOrder(app, '2026-09-09T08:00:00.000Z', [
      { name: 'A款扳手', productId, sku: '', specification: '牧田脚', quantity: 2, unitPriceCents: 1000 },
    ]);

    const before = await preparation(app);
    expect(before.groups[0].items[0]).toMatchObject({ quantity: 7, specs: [{ specification: '牧田脚', quantity: 7 }] });

    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '甲供', displayName: 'A款扳手', specification: '牧田脚', quantity: 6 },
    });
    expect(confirmed.statusCode).toBe(201);
    const result = confirmed.json().data;
    expect(result.advancedOrderIds).toEqual([early]);
    expect(result.pendingOrderIds).toEqual([late]);
    expect(result.confirmation).toMatchObject({ kind: 'item', totalQuantity: 6, canUndo: false });
    expect(result.confirmation.allocations).toEqual([
      expect.objectContaining({ orderId: early, quantity: 5, advanced: true }),
      expect.objectContaining({ orderId: late, quantity: 1, advanced: false }),
    ]);

    expect(orderStatus(database, early)).toBe('pending_packing');
    expect(orderStatus(database, late)).toBe('pending_stock');
    expect(itemQuantities(database, early)).toEqual([{ quantity: 5, confirmed: 5 }]);
    expect(itemQuantities(database, late)).toEqual([{ quantity: 2, confirmed: 1 }]);

    const after = await preparation(app);
    expect(after.orderCount).toBe(1);
    expect(after.groups[0].items[0]).toMatchObject({ quantity: 1, specs: [{ specification: '牧田脚', quantity: 1 }] });

    const detail = await authInject(app, { method: 'GET', url: `/api/orders/${late}/detail` });
    expect(detail.json().data.items[0]).toMatchObject({ quantity: 2, stock_confirmed_quantity: 1 });
  });

  it('不同规格分别确认，互不分配；未推进的确认可撤销', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'B款扳手', '乙供');
    const slim = await createOrder(app, '2026-09-08T08:00:00.000Z', [
      { name: 'B款扳手', productId, sku: '', specification: '58款', quantity: 3, unitPriceCents: 1000 },
    ]);
    const wide = await createOrder(app, '2026-09-08T09:00:00.000Z', [
      { name: 'B款扳手', productId, sku: '', specification: '30款', quantity: 4, unitPriceCents: 1000 },
    ]);

    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '乙供', displayName: 'B款扳手', specification: '58款', quantity: 2 },
    });
    expect(confirmed.statusCode).toBe(201);
    expect(itemQuantities(database, slim)).toEqual([{ quantity: 3, confirmed: 2 }]);
    expect(itemQuantities(database, wide)).toEqual([{ quantity: 4, confirmed: 0 }]);

    const after = await preparation(app);
    expect(after.groups[0].items[0].specs).toEqual([
      { specification: '58款', quantity: 1 },
      { specification: '30款', quantity: 4 },
    ]);

    const recordId = Number(confirmed.json().data.confirmation.id);
    const listed = await authInject(app, { method: 'GET', url: '/api/stock/confirmations?limit=10' });
    expect(listed.json().data[0]).toMatchObject({ id: recordId, canUndo: true, undoneAt: '' });

    const undone = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undone.statusCode).toBe(200);
    expect(undone.json().data).toMatchObject({ id: recordId, undoneAt: expect.any(String), undoneBy: 'admin', canUndo: false });
    expect(itemQuantities(database, slim)).toEqual([{ quantity: 3, confirmed: 0 }]);

    const restored = await preparation(app);
    expect(restored.groups[0].items[0].specs).toEqual([
      { specification: '58款', quantity: 3 },
      { specification: '30款', quantity: 4 },
    ]);
  });

  it('整组确认也保存分配明细；订单已推进后拒绝撤销', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'C款扳手', '丙供');
    const first = await createOrder(app, '2026-09-08T08:00:00.000Z', [
      { name: 'C款扳手', productId, sku: '', specification: '牧田脚', quantity: 2, unitPriceCents: 1000 },
    ]);
    const second = await createOrder(app, '2026-09-09T08:00:00.000Z', [
      { name: 'C款扳手', productId, sku: '', specification: '牧田脚', quantity: 3, unitPriceCents: 1000 },
    ]);

    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/confirmations',
      payload: { date: 'all', supplier: '丙供', note: '一次备齐' },
    });
    expect(confirmed.statusCode).toBe(201);
    const result = confirmed.json().data;
    expect(result.advancedOrderIds.sort()).toEqual([first, second].sort());
    expect(result.confirmation).toMatchObject({ kind: 'supplier', totalQuantity: 5, canUndo: false });
    expect(result.confirmation.allocations).toHaveLength(2);
    expect(itemQuantities(database, first)).toEqual([{ quantity: 2, confirmed: 2 }]);
    expect(itemQuantities(database, second)).toEqual([{ quantity: 3, confirmed: 3 }]);

    const recordId = Number(result.confirmation.id);
    const listed = await authInject(app, { method: 'GET', url: '/api/stock/confirmations?limit=10' });
    expect(listed.json().data[0]).toMatchObject({ id: recordId, canUndo: false });

    const undo = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undo.statusCode).toBe(409);
    expect(itemQuantities(database, first)).toEqual([{ quantity: 2, confirmed: 2 }]);
  });

  it('已确认的订单只允许改价/备注；改数量需先撤销', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'D款扳手', '丁供');
    const orderId = await createOrder(app, '2026-09-08T08:00:00.000Z', [
      { name: 'D款扳手', productId, sku: '', specification: '牧田脚', quantity: 3, unitPriceCents: 1000 },
    ]);
    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '丁供', displayName: 'D款扳手', specification: '牧田脚', quantity: 2 },
    });
    expect(confirmed.statusCode).toBe(201);
    expect(itemQuantities(database, orderId)).toEqual([{ quantity: 3, confirmed: 2 }]);

    const priceEdit = await authInject(app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: {
        orderNo: String((database.prepare('SELECT order_no FROM orders WHERE id = ?').get(orderId) as { order_no?: unknown }).order_no ?? ''),
        orderedAt: '2026-09-08T08:00:00.000Z',
        recipientName: '张三',
        recipientInfo: '',
        items: [{ name: 'D款扳手', productId, sku: '', specification: '牧田脚', quantity: 3, unitPriceCents: 1200 }],
      },
    });
    expect(priceEdit.statusCode).toBe(200);
    expect(itemQuantities(database, orderId)).toEqual([{ quantity: 3, confirmed: 2 }]);
    expect(database.prepare('SELECT unit_price_cents FROM order_items WHERE order_id = ?').get(orderId)?.unit_price_cents).toBe(1200);

    const quantityEdit = await authInject(app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: {
        orderNo: String((database.prepare('SELECT order_no FROM orders WHERE id = ?').get(orderId) as { order_no?: unknown }).order_no ?? ''),
        orderedAt: '2026-09-08T08:00:00.000Z',
        recipientName: '张三',
        recipientInfo: '',
        items: [{ name: 'D款扳手', productId, sku: '', specification: '牧田脚', quantity: 4, unitPriceCents: 1200 }],
      },
    });
    expect(quantityEdit.statusCode).toBe(409);
    expect(quantityEdit.json().error.code).toBe('ORDER_STOCK_CONFIRMED');
    expect(itemQuantities(database, orderId)).toEqual([{ quantity: 3, confirmed: 2 }]);

    // 行内快速编辑同样拦截已有备货数量的行。
    const detail = (await (await authInject(app, { method: 'GET', url: `/api/orders/${orderId}/detail` })).json()).data;
    const itemId = Number(detail.items[0].id);
    const quickEdit = await authInject(app, {
      method: 'PATCH',
      url: `/api/orders/${orderId}/items/${itemId}/quick`,
      payload: { remark: '', quantity: 4 },
    });
    expect(quickEdit.statusCode).toBe(400);

    // 改价重建过订单行：确认记录里的分配行 id 要跟着换，撤销仍然有效。
    const recordId = Number(confirmed.json().data.confirmation.id);
    const undone = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undone.statusCode).toBe(200);
    expect(itemQuantities(database, orderId)).toEqual([{ quantity: 3, confirmed: 0 }]);

    // 撤销后没有生效中的确认，行内快速编辑恢复可用。
    const afterUndo = await authInject(app, {
      method: 'PATCH',
      url: `/api/orders/${orderId}/items/${itemId}/quick`,
      payload: { remark: '撤销后可改', quantity: 3 },
    });
    expect(afterUndo.statusCode).toBe(200);
  });

  it('部分确认后拆单：旧确认记录封存不可撤销，拆出的子单重新确认不受影响', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'F款扳手', '己供');
    const first = await createOrder(app, '2026-09-08T08:00:00.000Z', [
      { name: 'F款扳手', productId, sku: '', specification: '牧田脚', quantity: 5, unitPriceCents: 1000 },
      { name: 'F款扳手', productId, sku: '', specification: '30款', quantity: 2, unitPriceCents: 1000 },
    ]);
    const partial = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '己供', displayName: 'F款扳手', specification: '牧田脚', quantity: 2 },
    });
    expect(partial.statusCode).toBe(201);
    const recordId = Number(partial.json().data.confirmation.id);

    const detail = (await (await authInject(app, { method: 'GET', url: `/api/orders/${first}/detail` })).json()).data;
    const [rowA, rowB] = detail.items as Array<Record<string, unknown>>;
    const split = await authInject(app, {
      method: 'POST',
      url: `/api/orders/${first}/split`,
      payload: { groups: [
        { items: [{ orderItemId: rowA.id, quantity: 5 }] },
        { items: [{ orderItemId: rowB.id, quantity: 2 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);

    // 步骤 1 的确认记录：列表不可撤销、提交撤销被拒、订单行保持清零。
    const listed = await authInject(app, { method: 'GET', url: '/api/stock/confirmations?limit=10' });
    const oldRecord = (listed.json().data as Array<Record<string, unknown>>).find((entry) => Number(entry.id) === recordId);
    expect(oldRecord).toMatchObject({ canUndo: false, undoneBy: 'system' });
    expect(String(oldRecord?.undoneAt ?? '')).not.toBe('');
    const undo = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undo.statusCode).toBe(409);

    // 拆出的子单合计 7 件可重新确认；旧记录提交撤销仍被拒，新确认不被扣掉。
    const reconfirm = await authInject(app, {
      method: 'POST',
      url: '/api/stock/confirmations',
      payload: { date: 'all', supplier: '己供' },
    });
    expect(reconfirm.statusCode).toBe(201);
    expect(reconfirm.json().data.confirmation.totalQuantity).toBe(7);
    const rejected = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(rejected.statusCode).toBe(409);
    const after = await preparation(app);
    expect(after.groups).toEqual([]);
    const rows = database.prepare(
      `SELECT oi.quantity, oi.stock_confirmed_quantity AS c FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE o.status = 'pending_packing' ORDER BY oi.id`,
    ).all() as Array<Record<string, number>>;
    expect(rows.map((row) => [Number(row.quantity), Number(row.c)])).toEqual([[5, 5], [2, 2]]);
  });

  it('部分确认后合并：主单旧确认记录封存，合并后重新确认不受旧记录影响', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, 'G款扳手', '庚供');
    const items = [{ name: 'G款扳手', productId, sku: '', specification: '牧田脚', quantity: 2, unitPriceCents: 1000 }];
    const first = await createOrder(app, '2026-09-08T08:00:00.000Z', items);
    const second = await createOrder(app, '2026-09-09T08:00:00.000Z', items);
    // 两单同客户同地址才允许合并（临时客户按名称快照判断，收件信息都要有地址）。
    database.prepare("UPDATE orders SET customer_name = '合并客户', recipient_info = '深圳市宝安区' WHERE id IN (?, ?)").run(first, second);
    // 只确认 1 件：早单部分确认，两单都留在待备货。
    const partial = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '庚供', displayName: 'G款扳手', specification: '牧田脚', quantity: 1 },
    });
    expect(partial.statusCode).toBe(201);
    const recordId = Number(partial.json().data.confirmation.id);

    const merged = await authInject(app, {
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [first, second], masterOrderId: first },
    });
    expect(merged.statusCode, merged.body).toBe(200);
    expect(merged.json().data.status).toBe('pending_stock');
    expect(itemQuantities(database, first)).toEqual([{ quantity: 2, confirmed: 0 }, { quantity: 2, confirmed: 0 }]);

    const listed = await authInject(app, { method: 'GET', url: '/api/stock/confirmations?limit=10' });
    const oldRecord = (listed.json().data as Array<Record<string, unknown>>).find((entry) => Number(entry.id) === recordId);
    expect(oldRecord).toMatchObject({ canUndo: false, undoneBy: 'system' });
    expect(String(oldRecord?.undoneAt ?? '')).not.toBe('');
    const undo = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undo.statusCode).toBe(409);

    // 合并后重新确认全部 4 件并推进；旧记录再撤销仍被拒，新确认数量不被扣掉。
    const reconfirm = await authInject(app, {
      method: 'POST',
      url: '/api/stock/confirmations',
      payload: { date: 'all', supplier: '庚供' },
    });
    expect(reconfirm.statusCode).toBe(201);
    expect(reconfirm.json().data.advancedOrderIds).toEqual([first]);
    const rejected = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(rejected.statusCode).toBe(409);
    expect(itemQuantities(database, first)).toEqual([{ quantity: 2, confirmed: 2 }, { quantity: 2, confirmed: 2 }]);
  });

  it('v76 迁移把历史整行确认回填成已备数量', async () => {
    const { database } = await testApp();
    const productId = Number(database.prepare(
      `INSERT INTO products (name, specification, sku, supplier, status, created_at, updated_at)
       VALUES ('E款扳手', '标准', '', '戊供', 'active', '2026-09-08', '2026-09-08')`,
    ).run().lastInsertRowid);
    const orderId = Number(database.prepare(
      `INSERT INTO orders (order_no, ordered_at, status, channel, recipient_name, amount_cents, created_at, updated_at)
       VALUES ('SO20260908001', '2026-09-08T08:00:00.000Z', 'pending_stock', 'offline', '张三', 0, '2026-09-08', '2026-09-08')`,
    ).run().lastInsertRowid);
    const itemId = Number(database.prepare(
      `INSERT INTO order_items (order_id, product_id, name, sku, specification, pack_count, quantity, unit_price_cents, amount_cents, sort_order, created_at, updated_at, stock_confirmed_at)
       VALUES (?, ?, 'E款扳手', '', '牧田脚', 100, 4, 1000, 4000, 0, '2026-09-08', '2026-09-08', '2026-09-08T09:00:00.000Z')`,
    ).run(orderId, productId).lastInsertRowid);
    database.prepare("UPDATE settings SET value = '75' WHERE key = 'schema_version'").run();

    migrateDatabase(database);

    expect(database.prepare('SELECT stock_confirmed_quantity FROM order_items WHERE id = ?').get(itemId)?.stock_confirmed_quantity).toBe(4);
    expect(String(database.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get()?.value)).toBe('83');
  });
});

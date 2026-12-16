import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { DatabaseRepositories } from '../../src/server/db/repositories';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeRepositories() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-logistics-fees-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  migrateDatabase(database);
  return { database, repositories: new DatabaseRepositories(database) };
}

type TestDatabase = ReturnType<typeof openDatabase>;

function createOrder(database: TestDatabase, repositories: DatabaseRepositories, overrides: {
  orderedAt: string;
  quantity: number;
  recipientName?: string;
  recipientInfo?: string;
}) {
  const order = repositories.createOrder({
    orderNo: '',
    orderedAt: overrides.orderedAt,
    recipientName: overrides.recipientName ?? '张三',
    recipientInfo: overrides.recipientInfo ?? '广东省深圳市宝安区',
    amount: 100,
    items: [{
      name: '测试产品',
      sku: 'VT-0001',
      specification: '标准规格',
      packagingName: '彩盒包装',
      packCount: 10,
      quantity: overrides.quantity,
    }],
  }) as unknown as Record<string, unknown>;
  return order;
}

function insertShipment(database: TestDatabase, orderId: number, trackingNo: string, quantity: number, shippedAt = '2026-08-10T04:00:00.000Z') {
  const item = database.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id LIMIT 1').get(orderId) as Record<string, unknown>;
  const shipmentId = Number(database.prepare(
    `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, recipient_name)
     VALUES (?, ?, ?, 1, '广东省深圳市宝安区', '', '张三')`,
  ).run(orderId, trackingNo, shippedAt).lastInsertRowid);
  database.prepare(
    `INSERT INTO shipment_items (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
     VALUES (?, ?, '测试产品', 'VT-0001', '标准规格', 10, ?, 1, 0, '', 0, ?)`,
  ).run(shipmentId, Number(item.id), quantity, shippedAt);
  database.prepare("UPDATE orders SET status = 'shipped', tracking_no = ? WHERE id = ?").run(trackingNo, orderId);
  return shipmentId;
}

function logisticsCost(database: TestDatabase, orderId: number): number {
  return Number(database.prepare('SELECT logistics_cost_cents FROM orders WHERE id = ?').get(orderId)?.logistics_cost_cents ?? -1);
}

describe('物流费用按包裹分摊', () => {
  it('合并发货按件数分摊到订单，并精确到分（最大余数法）', async () => {
    const { database, repositories } = await makeRepositories();
    const first = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 30 });
    const second = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 70 });
    insertShipment(database, Number(first.id), 'SF1001', 30);
    insertShipment(database, Number(second.id), 'SF1001', 70);

    repositories.saveLogisticsFee('SF1001', 10000, '合并包裹');
    expect(logisticsCost(database, Number(first.id))).toBe(3000);
    expect(logisticsCost(database, Number(second.id))).toBe(7000);

    const result = repositories.listLogisticsFeeGroups();
    expect(result.total).toBe(1);
    expect(result.groups[0]).toMatchObject({ trackingNo: 'SF1001', feeCents: 10000, totalQuantity: 100 });
    expect(result.groups[0].orders.map((order) => order.allocatedCents)).toEqual([3000, 7000]);
    database.close();
  });

  it('除不尽时尾差按最大余数分配，各单之和等于包裹费用', async () => {
    const { database, repositories } = await makeRepositories();
    const first = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 1 });
    const second = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 2 });
    insertShipment(database, Number(first.id), 'SF2002', 1);
    insertShipment(database, Number(second.id), 'SF2002', 2);

    repositories.saveLogisticsFee('SF2002', 1000);
    const costs = [logisticsCost(database, Number(first.id)), logisticsCost(database, Number(second.id))];
    expect(costs).toEqual([333, 667]);
    expect(costs[0] + costs[1]).toBe(1000);
    database.close();
  });

  it('清除费用后分摊归零；撤销发货后按新成员重新分摊', async () => {
    const { database, repositories } = await makeRepositories();
    const first = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 30 });
    const second = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 70 });
    insertShipment(database, Number(first.id), 'SF3003', 30);
    const secondShipment = insertShipment(database, Number(second.id), 'SF3003', 70);

    repositories.saveLogisticsFee('SF3003', 10000);
    expect(logisticsCost(database, Number(second.id))).toBe(7000);

    repositories.voidShipment(secondShipment);
    expect(logisticsCost(database, Number(first.id))).toBe(10000);
    expect(logisticsCost(database, Number(second.id))).toBe(0);

    repositories.deleteLogisticsFee('SF3003');
    expect(logisticsCost(database, Number(first.id))).toBe(0);
    database.close();
  });

  it('订单列表按时间筛选与状态多选筛选，统计跟随时间范围', async () => {
    const { database, repositories } = await makeRepositories();
    const early = createOrder(database, repositories, { orderedAt: '2026-08-01', quantity: 1 });
    const middle = createOrder(database, repositories, { orderedAt: '2026-08-10', quantity: 1 });
    const late = createOrder(database, repositories, { orderedAt: '2026-08-20', quantity: 1 });
    database.prepare("UPDATE orders SET status = 'shipped' WHERE id = ?").run(Number(middle.id));

    const ranged = repositories.listOrders({ dateFrom: '2026-08-05', dateTo: '2026-08-15' });
    expect(ranged.rows.map((row) => Number(row.id))).toEqual([Number(middle.id)]);

    // 状态多选筛选：只勾选未发货状态时，已发货订单不出现。
    const unfinished = repositories.listOrders({ statuses: ['pending_stock', 'pending_packing', 'ship_pending'] });
    expect(unfinished.rows.map((row) => Number(row.id)).sort()).toEqual([Number(early.id), Number(late.id)].sort());
    const shippedOnly = repositories.listOrders({ statuses: ['shipped'] });
    expect(shippedOnly.rows.map((row) => Number(row.id))).toEqual([Number(middle.id)]);

    const stats = repositories.getOrderStats({ dateFrom: '2026-08-05', dateTo: '2026-08-15' });
    expect(stats.counts.all).toBe(1);
    expect(stats.counts.shipped).toBe(1);
    database.close();
  });
});

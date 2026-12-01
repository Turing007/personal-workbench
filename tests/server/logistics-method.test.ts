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
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-logistics-method-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  migrateDatabase(database);
  return { database, repositories: new DatabaseRepositories(database) };
}

type TestDatabase = ReturnType<typeof openDatabase>;

function orderItems(items: Array<{ name: string; quantity: number; packCount?: number; isAccessory?: boolean }>) {
  return items.map((item) => ({
    name: item.name,
    sku: `SKU-${item.name}`,
    specification: '标准规格',
    packagingName: '彩盒包装',
    packCount: item.packCount ?? 10,
    quantity: item.quantity,
    isAccessory: item.isAccessory,
  }));
}

function createOrder(repositories: DatabaseRepositories, options: {
  orderedAt?: string;
  logisticsMethod?: 'courier' | 'platform' | 'offline';
  items: Array<{ name: string; quantity: number; packCount?: number; isAccessory?: boolean }>;
}) {
  const detail = repositories.createOrder({
    orderNo: '',
    orderedAt: options.orderedAt ?? '2026-09-01',
    recipientName: '张三',
    recipientInfo: '广东省深圳市宝安区',
    amount: 100,
    logisticsMethod: options.logisticsMethod,
    items: orderItems(options.items),
  }) as unknown as Record<string, unknown>;
  return Number(detail.id);
}

function labels(database: TestDatabase, orderId: number) {
  return database.prepare('SELECT id, box_no, total_boxes FROM carton_labels WHERE order_id = ? ORDER BY box_no').all(orderId) as Array<Record<string, unknown>>;
}

function labelItems(database: TestDatabase, labelId: number) {
  return database.prepare('SELECT name, box_count, total_count FROM carton_label_items WHERE carton_label_id = ? ORDER BY sort_order, id').all(labelId) as Array<Record<string, unknown>>;
}

describe('物流方式与箱唛规则', () => {
  it('线下物流：配件不单独成箱，数量并入第一张箱唛且不增加总箱数', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      items: [
        { name: '主机', quantity: 20, packCount: 10 },
        { name: '电池包', quantity: 3, isAccessory: true },
        { name: '充电器', quantity: 3, isAccessory: true },
      ],
    });

    const rows = labels(database, orderId);
    expect(rows.length).toBe(2);
    expect(rows.every((row) => Number(row.total_boxes) === 2)).toBe(true);
    const firstLines = labelItems(database, Number(rows[0].id));
    expect(firstLines.map((line) => String(line.name))).toEqual(['主机', '电池包', '充电器']);
    const accessoryLine = firstLines[1];
    expect(Number(accessoryLine.box_count)).toBe(0);
    expect(Number(accessoryLine.total_count)).toBe(3);
    expect(labelItems(database, Number(rows[1].id)).length).toBe(1);
    database.close();
  });

  it('快递：整单只生成一张箱唛，所有产品行都列在这一张上', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      logisticsMethod: 'courier',
      items: [
        { name: '主机A', quantity: 20, packCount: 10 },
        { name: '主机B', quantity: 5, packCount: 10 },
        { name: '电池包', quantity: 2, isAccessory: true },
      ],
    });

    const rows = labels(database, orderId);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].total_boxes)).toBe(1);
    const lines = labelItems(database, Number(rows[0].id));
    expect(lines.length).toBe(4);
    expect(lines.map((line) => String(line.name))).toContain('电池包');
    database.close();
  });

  it('纯配件单：仍然生成一张箱唛', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      items: [{ name: '电池包', quantity: 4, isAccessory: true }],
    });
    const rows = labels(database, orderId);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].total_boxes)).toBe(1);
    expect(labelItems(database, Number(rows[0].id))[0]?.name).toBe('电池包');
    database.close();
  });

  it('快递/平台物流不进入物流费用列表，也不参与分摊', async () => {
    const { database, repositories } = await makeRepositories();
    const offlineId = createOrder(repositories, { items: [{ name: '主机', quantity: 10, packCount: 10 }] });
    const courierId = createOrder(repositories, { logisticsMethod: 'courier', items: [{ name: '主机', quantity: 10, packCount: 10 }] });

    for (const [orderId, trackingNo] of [[offlineId, 'SF-OFFLINE'] as const, [courierId, 'SF-COURIER'] as const]) {
      const item = database.prepare('SELECT id FROM order_items WHERE order_id = ? LIMIT 1').get(orderId) as Record<string, unknown>;
      const shipmentId = Number(database.prepare(
        `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, recipient_name)
         VALUES (?, ?, '2026-09-02T02:00:00.000Z', 1, '', '', '张三')`,
      ).run(orderId, trackingNo).lastInsertRowid);
      database.prepare(
        `INSERT INTO shipment_items (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
         VALUES (?, ?, '主机', 'SKU', '标准规格', 10, 10, 1, 0, '', 0, '2026-09-02T02:00:00.000Z')`,
      ).run(shipmentId, Number(item.id));
    }

    repositories.saveLogisticsFee('SF-OFFLINE', 1000);
    const result = repositories.listLogisticsFeeGroups();
    expect(result.groups.map((group) => group.trackingNo)).toEqual(['SF-OFFLINE']);
    expect(Number(database.prepare('SELECT logistics_cost_cents FROM orders WHERE id = ?').get(offlineId)?.logistics_cost_cents)).toBe(1000);
    expect(Number(database.prepare('SELECT logistics_cost_cents FROM orders WHERE id = ?').get(courierId)?.logistics_cost_cents ?? 0)).toBe(0);
    database.close();
  });

  it('已发货订单改成快递后，物流费归零并退出物流费用列表', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, { items: [{ name: '主机', quantity: 10, packCount: 10 }] });
    const item = database.prepare('SELECT id FROM order_items WHERE order_id = ? LIMIT 1').get(orderId) as Record<string, unknown>;
    const shipmentId = Number(database.prepare(
      `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, recipient_name)
       VALUES (?, 'SF-SWITCH', '2026-09-02T02:00:00.000Z', 1, '', '', '张三')`,
    ).run(orderId).lastInsertRowid);
    database.prepare(
      `INSERT INTO shipment_items (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
       VALUES (?, ?, '主机', 'SKU', '标准规格', 10, 10, 1, 0, '', 0, '2026-09-02T02:00:00.000Z')`,
    ).run(shipmentId, Number(item.id));
    repositories.saveLogisticsFee('SF-SWITCH', 1200);
    expect(repositories.listLogisticsFeeGroups().total).toBe(1);

    const orderNo = String(database.prepare('SELECT order_no FROM orders WHERE id = ?').get(orderId)?.order_no ?? '');
    repositories.updateOrder(orderId, {
      orderNo,
      orderedAt: '2026-09-01',
      recipientName: '张三',
      recipientInfo: '广东省深圳市宝安区',
      amount: 100,
      logisticsMethod: 'courier',
      items: orderItems([{ name: '主机', quantity: 10, packCount: 10 }]),
    });

    expect(Number(database.prepare('SELECT logistics_cost_cents FROM orders WHERE id = ?').get(orderId)?.logistics_cost_cents)).toBe(0);
    expect(repositories.listLogisticsFeeGroups().total).toBe(0);
    database.close();
  });
});

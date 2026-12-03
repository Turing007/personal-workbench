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

  it('自提：确认发货无需物流单号，确认后订单直接完结；箱唛仍按箱生成', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      logisticsMethod: 'pickup',
      items: [{ name: '主机', quantity: 20, packCount: 10 }],
    });
    const now = new Date().toISOString();
    database.prepare("UPDATE orders SET status = 'ship_pending' WHERE id = ?").run(orderId);
    database.prepare(
      "INSERT INTO finance_receipts (order_id, received_at, amount_cents, created_at, updated_at) VALUES (?, '2026-09-01', 10000, ?, ?)",
    ).run(orderId, now, now);
    database.prepare(
      "UPDATE order_finance SET received_cents = 10000, outstanding_cents = 0, payment_status = 'paid' WHERE order_id = ?",
    ).run(orderId);

    const batchId = repositories.confirmShipmentDirect([{ orderId, trackingNo: '' }]);
    expect(batchId).toBeGreaterThan(0);
    const order = database.prepare('SELECT status, tracking_no FROM orders WHERE id = ?').get(orderId) as Record<string, unknown>;
    expect(String(order.status)).toBe('shipped');
    expect(String(order.tracking_no ?? '')).toBe('');
    const shipment = database.prepare('SELECT tracking_no FROM shipments WHERE order_id = ?').get(orderId) as Record<string, unknown>;
    expect(String(shipment.tracking_no ?? '')).toBe('');
    expect(labels(database, orderId).length).toBe(2);
    database.close();
  });

  it('快递：待发货直接确认发货（无需物流单号）', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      logisticsMethod: 'courier',
      items: [{ name: '主机', quantity: 10, packCount: 10 }],
    });
    const now = new Date().toISOString();
    database.prepare("UPDATE orders SET status = 'ship_pending' WHERE id = ?").run(orderId);
    database.prepare(
      "INSERT INTO finance_receipts (order_id, received_at, amount_cents, created_at, updated_at) VALUES (?, '2026-09-01', 10000, ?, ?)",
    ).run(orderId, now, now);
    database.prepare(
      "UPDATE order_finance SET received_cents = 10000, outstanding_cents = 0, payment_status = 'paid' WHERE order_id = ?",
    ).run(orderId);

    const item = database.prepare('SELECT id FROM order_items WHERE order_id = ? LIMIT 1').get(orderId) as Record<string, unknown>;
    const batchId = repositories.confirmPartialShipments([{
      orderId,
      trackingNo: '',
      items: [{ orderItemId: Number(item.id), quantity: 10 }],
    }]);
    expect(batchId).toBeGreaterThan(0);
    const order = database.prepare('SELECT status, tracking_no FROM orders WHERE id = ?').get(orderId) as Record<string, unknown>;
    expect(String(order.status)).toBe('shipped');
    expect(String(order.tracking_no ?? '')).toBe('');
    database.close();
  });

  it('自提：发货中逐单确认（部分发货接口）不需要物流单号', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      logisticsMethod: 'pickup',
      items: [{ name: '主机', quantity: 5, packCount: 10 }],
    });
    const now = new Date().toISOString();
    database.prepare("UPDATE orders SET status = 'shipping' WHERE id = ?").run(orderId);
    database.prepare(
      "INSERT INTO finance_receipts (order_id, received_at, amount_cents, created_at, updated_at) VALUES (?, '2026-09-01', 10000, ?, ?)",
    ).run(orderId, now, now);
    database.prepare(
      "UPDATE order_finance SET received_cents = 10000, outstanding_cents = 0, payment_status = 'paid' WHERE order_id = ?",
    ).run(orderId);

    const item = database.prepare('SELECT id FROM order_items WHERE order_id = ? LIMIT 1').get(orderId) as Record<string, unknown>;
    const batchId = repositories.confirmPartialShipments([{
      orderId,
      trackingNo: '',
      items: [{ orderItemId: Number(item.id), quantity: 5 }],
    }]);
    expect(batchId).toBeGreaterThan(0);
    expect(String(database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)?.status)).toBe('shipped');
    database.close();
  });

  it('电池数量允许 0（无电池配置），成本按 0 节计算', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      items: [{ name: '裸机', quantity: 5, packCount: 10 }],
    });
    // createOrder helper 使用默认 batteryCount，这里直接走更新路径写入 0。
    const orderNo = String(database.prepare('SELECT order_no FROM orders WHERE id = ?').get(orderId)?.order_no ?? '');
    repositories.updateOrder(orderId, {
      orderNo,
      orderedAt: '2026-09-01',
      recipientName: '张三',
      recipientInfo: '广东省深圳市宝安区',
      amount: 100,
      items: [{
        name: '裸机', sku: 'SKU', specification: '标准规格', packagingName: '彩盒包装',
        packCount: 10, quantity: 5, batteryCount: 0, batteryCostCents: 1200, costConfirmed: true,
      }],
    });
    const stored = Number(database.prepare('SELECT battery_count FROM order_items WHERE order_id = ?').get(orderId)?.battery_count);
    expect(stored).toBe(0);
    database.close();
  });

  it('旧库迁移：放开电池数量约束且数据与外键均保留', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, { items: [{ name: '主机', quantity: 1 }] });
    // 模拟线上旧库：把两张表的约束改回 battery_count >= 1。
    for (const table of ['order_items', 'customer_products']) {
      const original = String((database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(table) as { sql?: unknown }).sql ?? '');
      const rebuilt = original
        .replace('battery_count >= 0', 'battery_count >= 1')
        .replace(/^CREATE TABLE\s+"?[A-Za-z_]+"?/, `CREATE TABLE ${table}_old`);
      database.exec('PRAGMA foreign_keys = OFF;');
      database.exec(`BEGIN; ${rebuilt}; INSERT INTO ${table}_old SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${table}_old RENAME TO ${table}; COMMIT;`);
      database.exec('PRAGMA foreign_keys = ON;');
    }

    migrateDatabase(database);

    const after = String((database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='order_items'").get() as { sql?: unknown }).sql ?? '');
    expect(after).toContain('battery_count >= 0');
    expect(Number(database.prepare('SELECT COUNT(*) AS count FROM order_items WHERE order_id = ?').get(orderId)?.count)).toBe(1);
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    database.prepare('UPDATE order_items SET battery_count = 0 WHERE order_id = ?').run(orderId);
    database.close();
  });

  it('物流费用列表带出发货箱数（合并发货多单相加）', async () => {
    const { database, repositories } = await makeRepositories();
    const first = createOrder(repositories, { items: [{ name: '主机', quantity: 10, packCount: 10 }] });
    const second = createOrder(repositories, { items: [{ name: '主机', quantity: 10, packCount: 10 }] });
    for (const [orderId, boxes] of [[first, 2], [second, 3]] as const) {
      const item = database.prepare('SELECT id FROM order_items WHERE order_id = ? LIMIT 1').get(orderId) as Record<string, unknown>;
      const shipmentId = Number(database.prepare(
        `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, recipient_name)
         VALUES (?, 'BOX-T1', '2026-09-02T02:00:00.000Z', ?, '', '', '张三')`,
      ).run(orderId, boxes).lastInsertRowid);
      const insertItem = database.prepare(
        `INSERT INTO shipment_items (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
         VALUES (?, ?, '主机', 'SKU', '标准规格', 10, ?, ?, 0, '', ?, '2026-09-02T02:00:00.000Z')`,
      );
      insertItem.run(shipmentId, Number(item.id), 10, boxes, 0);
      // 同一包裹多产品行（真实订单常态）：箱数不能被明细行数放大。
      insertItem.run(shipmentId, Number(item.id), 1, 1, 1);
    }
    const group = repositories.listLogisticsFeeGroups().groups[0];
    expect(group.shippedBoxes).toBe(5);
    expect(group.totalQuantity).toBe(22);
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

describe('合箱后的发货箱数', () => {
  it('整单发完且是首批时，发货清单与发货记录按合箱后的箱唛张数计算', async () => {
    const { database, repositories } = await makeRepositories();
    const orderId = createOrder(repositories, {
      items: [
        { name: '产品A', quantity: 25, packCount: 10 },
        { name: '产品B', quantity: 15, packCount: 10 },
      ],
    });
    // 建单时逐行装箱 3 + 2 = 5 箱；模拟把两个尾箱合并成 1 箱 → 实际 4 张箱唛。
    const labelRows = database.prepare('SELECT id FROM carton_labels WHERE order_id = ? ORDER BY box_no').all(orderId);
    database.prepare('DELETE FROM carton_labels WHERE id = ?').run(Number(labelRows[labelRows.length - 1].id));
    database.prepare('UPDATE carton_labels SET total_boxes = 4 WHERE order_id = ?').run(orderId);
    database.prepare("UPDATE orders SET status = 'shipping' WHERE id = ?").run(orderId);

    const items = database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY sort_order, id').all(orderId).map((row) => Number(row.id));
    const entries = [{ orderItemId: items[0], quantity: 25 }, { orderItemId: items[1], quantity: 15 }];
    const preview = repositories.previewOrderShipment(orderId, entries, { trackingNo: '', shippedAt: new Date().toISOString() });
    expect(preview?.totalBoxes).toBe(4);
    expect(preview?.items.reduce((sum, item) => sum + item.boxes, 0)).toBe(4);
    const straightPreview = repositories.previewOrderShipment(orderId, [{ orderItemId: items[0], quantity: 25 }], { trackingNo: '', shippedAt: new Date().toISOString() });
    expect(straightPreview?.totalBoxes).toBe(3);

    const now = new Date().toISOString();
    database.prepare(
      "INSERT INTO finance_receipts (order_id, received_at, amount_cents, created_at, updated_at) VALUES (?, '2026-09-01', 10000, ?, ?)",
    ).run(orderId, now, now);
    database.prepare(
      "UPDATE order_finance SET received_cents = 10000, outstanding_cents = 0, payment_status = 'paid' WHERE order_id = ?",
    ).run(orderId);
    const batchId = repositories.confirmPartialShipments([{ orderId, trackingNo: 'TEST-MERGE', items: entries }]);
    expect(batchId).toBeGreaterThan(0);
    const shipment = database.prepare('SELECT id, total_boxes FROM shipments WHERE order_id = ?').get(orderId) as Record<string, unknown>;
    expect(Number(shipment.total_boxes)).toBe(4);
    const shippedBoxes = database.prepare('SELECT SUM(boxes) AS boxes FROM shipment_items WHERE shipment_id = ?').get(Number(shipment.id)) as Record<string, unknown>;
    expect(Number(shippedBoxes.boxes)).toBe(4);
    database.close();
  });
});

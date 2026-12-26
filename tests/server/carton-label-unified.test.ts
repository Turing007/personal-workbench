import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { DatabaseRepositories } from '../../src/server/db/repositories';
import { registerLabelRoutes } from '../../src/server/routes/labels';
import { registerOrderRoutes } from '../../src/server/routes/orders';
import { registerShippingRoutes } from '../../src/server/routes/shipping';
import { CustomerRepository } from '../../src/server/db/customer-repository';
import { CustomerProductRepository } from '../../src/server/db/customer-product-repository';
import { FileStore } from '../../src/server/files/file-store';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cartonLabelOrderRemark,
  formatCartonLabelRemarkLines,
  mergeCartonLabelRemarkBlocks,
  packedBoxRemark,
} from '../../src/shared/carton-label-remark';
import { labelPackingSignature } from '../../src/shared/carton-label-remark';

const databases: DatabaseSync[] = [];
const apps: FastifyInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  while (databases.length) {
    const db = databases.pop()!;
    if (db.isOpen) db.close();
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function memDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrateDatabase(db);
  databases.push(db);
  return db;
}

async function httpCtx() {
  const dir = await mkdtemp(join(tmpdir(), 'carton-label-unified-'));
  dirs.push(dir);
  const database = openDatabase(join(dir, 'workbench.sqlite'));
  databases.push(database);
  migrateDatabase(database);
  const repositories = new DatabaseRepositories(database);
  const customerRepository = new CustomerRepository(database);
  const customerProductRepository = new CustomerProductRepository(database);
  const fileStore = new FileStore(join(dir, 'files'));
  const app = Fastify();
  await registerOrderRoutes(app, { repositories, customerRepository, customerProductRepository, fileStore });
  await registerLabelRoutes(app, { repositories });
  await registerShippingRoutes(app, { repositories });
  await app.ready();
  apps.push(app);
  return { app, database, repositories };
}

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    orderNo: 'SO-REMARK-1',
    orderedAt: '2026-12-20',
    recipientName: '备注测试收件人',
    recipientInfo: '广东省深圳市',
    amount: 200,
    logisticsMethod: 'offline',
    orderDetail: '详情说明：采购单号 PO-INTERNAL-001',
    remark: '内盒分别贴 Makita、Dewalt',
    items: [
      { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '外箱贴条码', remark: '含税开普票' },
      { name: '主机B', sku: 'B1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '外箱贴条码', remark: '内部价格话术' },
    ],
    ...overrides,
  };
}

interface ApiLabel {
  id: number;
  boxNo: number;
  boxRemark: string;
  orderRemark: string;
  manualEdited: boolean;
  lines: Array<{ sku: string; remark: string; name: string; boxCount?: number }>;
}

function labelIds(database: DatabaseSync, orderId: number): number[] {
  return (database.prepare('SELECT id FROM carton_labels WHERE order_id = ? ORDER BY box_no').all(orderId) as Array<{ id: number }>).map((row) => Number(row.id));
}

describe('产品备注统一规则（去重/编号/块合并/重排签名）', () => {
  it('去重合并：空值忽略、换行与空格归一、相同只留一次、多条按 1. 2. 编号', () => {
    expect(formatCartonLabelRemarkLines([])).toBe('');
    expect(formatCartonLabelRemarkLines(['  外箱贴条码  ', '外箱贴条码', '', '  '])).toBe('外箱贴条码');
    expect(formatCartonLabelRemarkLines(['外箱贴条码', '机器套气泡袋', '外箱贴条码'])).toBe('1. 外箱贴条码\n2. 机器套气泡袋');
    expect(formatCartonLabelRemarkLines(['外箱贴  条码', ' 外箱贴 条码 '])).toBe('外箱贴 条码');
  });

  it('mergeCartonLabelRemarkBlocks 不会把已编号的 1. / 2. 二次嵌套编号', () => {
    expect(mergeCartonLabelRemarkBlocks(['1. 外箱贴条码\n2. 机器套气泡袋', '外箱贴条码', '3. 放防潮剂'])).toBe('1. 外箱贴条码\n2. 机器套气泡袋\n3. 放防潮剂');
  });

  it('cartonLabelOrderRemark 保留订单备注原文，只归一换行并去掉首尾空白', () => {
    expect(cartonLabelOrderRemark(null)).toBe('');
    expect(cartonLabelOrderRemark('  内盒分别贴：Makita, Dewalt  \r\n  第二批用彩盒  ')).toBe('内盒分别贴：Makita, Dewalt\n  第二批用彩盒');
  });

  it('packedBoxRemark 从 tailItems 合并多行备注并去重（不被 group 拼接串干扰）', () => {
    expect(packedBoxRemark({
      productRemark: '外箱贴条码\n外箱贴条码',
      tailItems: [{ remark: '外箱贴条码' }, { remark: '放防潮剂' }],
    })).toBe('1. 外箱贴条码\n2. 放防潮剂');
  });

  it('labelPackingSignature 只对装箱结构敏感：备注、详情说明、价格不参与签名', () => {
    const base = { name: '主机A', sku: 'A1', specification: '牧田脚', quantity: 10, packSizes: [10, 5], isAccessory: false };
    const same = labelPackingSignature([{ ...base, packSizes: [5, 10] }]);
    expect(labelPackingSignature([base])).toBe(same);
    expect(labelPackingSignature([{ ...base, quantity: 20 }])).not.toBe(labelPackingSignature([base]));
    expect(labelPackingSignature([{ ...base, packSizes: [20] }])).not.toBe(same);
  });
});

describe('schema v80：carton_labels.box_remark 迁移与回填', () => {
  it('旧库从 v79 升到 v80 时把原有各箱面行备注去重合并回填进 box_remark，且幂等', () => {
    const db = memDb();
    // 模拟 v79 的箱唛数据：删掉 box_remark 列 + schema_version 回拨，走老数据升级
    db.exec(`
      ALTER TABLE carton_labels DROP COLUMN box_remark;
      UPDATE settings SET value = '79' WHERE key = 'schema_version';
      INSERT INTO orders (id, order_no, ordered_at, customer_name, recipient_name, amount_cents, status, created_at, updated_at)
      VALUES (9001, 'SO-V79', '2026-12-01', '老客户', '老客户', 10000, 'pending_stock', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO carton_labels (id, order_id, box_no, total_boxes, manual_edited, created_at, updated_at)
      VALUES (801, 9001, 1, 2, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
             (802, 9001, 2, 2, 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO carton_label_items (carton_label_id, order_item_id, name, sku, specification, pack_count, box_count, total_count, remark, sort_order)
      VALUES (801, NULL, '主机A', 'A', '', 10, 1, 10, '贴条码', 0),
             (801, NULL, '主机B', 'B', '', 10, 1, 10, '套气泡袋', 1),
             (802, NULL, '主机A', 'A', '', 10, 1, 10, '贴条码', 0);
    `);
    migrateDatabase(db);
    expect(databaseSchemaVersion(db)).toBe('83');
    const rows = db.prepare('SELECT id, box_remark FROM carton_labels ORDER BY id').all();
    expect(rows).toEqual([
      { id: 801, box_remark: '1. 贴条码\n2. 套气泡袋' },
      { id: 802, box_remark: '贴条码' },
    ]);
    // 再跑一次不会重复改写
    migrateDatabase(db);
    expect(db.prepare('SELECT box_remark FROM carton_labels WHERE id = 801').get()).toEqual({ box_remark: '1. 贴条码\n2. 套气泡袋' });
  });
});

function databaseSchemaVersion(db: DatabaseSync): string {
  return String((db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get() as { value: string }).value);
}

describe('箱面备注生成与同步（服务端接口）', () => {
  it('建单自动生成箱唛：产品备注只写一次，订单备注进 orderRemark；行内部备注与详情说明不上箱面；不同产品备注编号合并', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    expect(created.statusCode).toBe(201);
    const orderId = Number(created.json().data.id);
    let labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    // 两行同为 10 件/10 每箱，共 2 箱，备注相同「外箱贴条码」→ 每箱 boxRemark 只写一次（不带 1.），订单备注单独走 orderRemark
    expect(labels).toHaveLength(2);
    expect(labels.map((label) => label.boxRemark)).toEqual(['外箱贴条码', '外箱贴条码']);
    expect(labels.every((label) => label.orderRemark === '内盒分别贴 Makita、Dewalt' && label.lines.every((line) => line.remark === ''))).toBe(true);
    expect(labels.every((label) => !label.boxRemark.includes('PO-INTERNAL') && !label.orderRemark.includes('PO-INTERNAL'))).toBe(true);

    // 更新为不同产品备注：不重排，box_remark 各自同步，手改箱（manual_edited=1）不动
    database.prepare('UPDATE carton_labels SET manual_edited = 1, box_remark = ? WHERE box_no = 2').run('手改的本箱备注');
    const beforeIds = labelIds(database, orderId);
    const detail = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}` })).json().data;
    const items = (detail.items as Array<Record<string, unknown>>).map((item, idx) => ({
      ...item,
      packCount: item.pack_count,
      labelRequirement: idx === 0 ? 'A 箱贴绿标' : 'B 箱贴红标',
    }));
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: orderBody({
        orderNo: orderBody().orderNo,
        orderDetail: '改后的详情说明：也不该印到箱面',
        remark: '改后的备注：补加气泡袋',
        items,
      }),
    });
    expect(updated.statusCode).toBe(200);
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels[0].boxRemark).toBe('A 箱贴绿标');
    expect(labels[1].boxRemark).toBe('手改的本箱备注');
    expect(labels[1].manualEdited).toBe(true);
    expect(labels.every((label) => label.orderRemark === '改后的备注：补加气泡袋')).toBe(true);
    void beforeIds;
  });

  it('单独改订单备注（PATCH）实时反映到箱唛 orderRemark，不重排也不动箱唛', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    const beforeIds = labelIds(database, orderId);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/remark`,
      payload: { remark: '  补加气泡袋\r\n第二行保留 空格  ' },
    });
    expect(patched.statusCode).toBe(200);
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    expect(labels.every((label) => label.boxRemark === '外箱贴条码' && label.orderRemark === '补加气泡袋\n第二行保留 空格' && label.manualEdited === false)).toBe(true);
  });

  it('只改订单备注、详情说明或单价不覆盖手改箱唛；改数量/装箱数才重排', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    database.prepare('UPDATE carton_labels SET manual_edited = 1, box_remark = ? WHERE box_no = 1').run('手改箱一');
    const beforeIds = labelIds(database, orderId);

    const detail = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}` })).json().data;
    const items = (detail.items as Array<Record<string, unknown>>).map((item) => ({ ...item, packCount: item.pack_count, unitPriceCents: 6000 }));
    const res = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: orderBody({ orderNo: orderBody().orderNo, orderDetail: '新详情说明', remark: '新备注', items }),
    });
    expect(res.statusCode).toBe(200);
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels.map((label) => label.boxRemark)).toEqual(['手改箱一', '外箱贴条码']);
    expect(labels.every((label) => label.orderRemark === '新备注')).toBe(true);

    // 改装箱数 → 重排，手改标记清空
    const packChangedItems = (detail.items as Array<Record<string, unknown>>).map((item) => ({ ...item, packCount: 5, packaging: [{ name: item.packaging_name ?? '彩盒包装', packCount: 5 }] }));
    const repack = await app.inject({ method: 'PUT', url: `/api/orders/${orderId}`, payload: orderBody({ orderNo: orderBody().orderNo, items: packChangedItems }) });
    expect(repack.statusCode).toBe(200);
    expect(database.prepare('SELECT COUNT(*) AS n FROM carton_labels WHERE order_id = ? AND manual_edited = 1').get(orderId)).toEqual({ n: 0 });
  });

  it('快速编辑只改产品备注（含待打包状态）不触发备货锁，同步未手改箱唛而不重排', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    const items = (database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as Array<{ id: number }>).map((r) => r.id);
    database.prepare('UPDATE carton_labels SET manual_edited = 1, box_remark = ? WHERE box_no = 2').run('手改箱保留');
    const beforeIds = labelIds(database, orderId);

    // 模拟已有备货确认数量：数量改不动，但产品备注能改
    database.prepare('UPDATE order_items SET stock_confirmed_quantity = 5 WHERE id = ?').run(items[0]);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/items/${items[0]}/quick`,
      payload: { quantity: 10, packSize: 10, remark: (database.prepare('SELECT remark FROM order_items WHERE id = ?').get(items[0]) as { remark: string }).remark, labelRequirement: '   改贴英文箱唛   ' },
    });
    expect(res.statusCode).toBe(200);
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels[0].boxRemark).toBe('改贴英文箱唛');
    expect(labels[1].boxRemark).toBe('手改箱保留');

    // 待打包状态同样允许改产品备注
    database.prepare("UPDATE orders SET status = 'pending_packing' WHERE id = ?").run(orderId);
    const res2 = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/items/${items[0]}/quick`,
      payload: { quantity: 10, packSize: 10, labelRequirement: '待打包改产品备注' },
    });
    expect(res2.statusCode).toBe(200);
    const after2 = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(after2[0].boxRemark).toBe('待打包改产品备注');
    expect(after2[1].boxRemark).toBe('手改箱保留');
  });

  it('有发货记录后仍能改产品备注（同步未手改箱唛），数量/品名仍锁定，不重排箱唛', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    const itemIds = (database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as Array<{ id: number }>).map((r) => r.id);
    database.prepare("UPDATE orders SET status = 'shipping', payment_policy = 'credit' WHERE id = ?").run(orderId);
    const shipped = await app.inject({
      method: 'POST',
      url: '/api/shipping/partial',
      payload: { orders: [{ orderId, trackingNo: 'SF-REMARK-1', items: [{ orderItemId: itemIds[0], quantity: 2 }] }] },
    });
    expect(shipped.statusCode, shipped.body).toBe(201);
    database.prepare("UPDATE orders SET status = 'shipping' WHERE id = ?").run(orderId);
    database.prepare('UPDATE carton_labels SET manual_edited = 1, box_remark = ? WHERE box_no = 2').run('手改箱B');
    const beforeIds = labelIds(database, orderId);

    const detail = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}` })).json().data;
    const items = (detail.items as Array<Record<string, unknown>>).map((item, idx) => ({
      name: item.name,
      sku: item.sku,
      specification: item.specification,
      packCount: item.pack_count,
      quantity: item.quantity,
      unitPriceCents: item.unit_price_cents,
      packaging: Array.isArray(item.packaging) ? (item.packaging as Array<Record<string, unknown>>).map((pack) => ({ name: pack.name, packCount: pack.packCount })) : [{ name: String(item.packaging_name ?? ''), packCount: Number(item.pack_count ?? 1) }],
      labelRequirement: idx === 0 ? '已发部分后补注：贴溯源码' : '',
    }));
    const res = await app.inject({ method: 'PUT', url: `/api/orders/${orderId}`, payload: orderBody({ orderNo: orderBody().orderNo, items }) });
    expect(res.statusCode, res.body).toBe(200);
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    expect(database.prepare('SELECT label_requirement FROM order_items WHERE id = ?').get(itemIds[0])).toEqual({ label_requirement: '已发部分后补注：贴溯源码' });
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels[0].boxRemark).toBe('已发部分后补注：贴溯源码');
    expect(labels[1].boxRemark).toBe('手改箱B');
  });

  it('箱唛编辑器保存 boxRemark（本箱备注）并标记手改；留空则箱面不印备注块', async () => {
    const { app } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    const put = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}/labels`,
      payload: {
        labels: [
          { ...labels[0], boxRemark: '  手改本箱备注第一行\r\n手改第二行  ' },
          { ...labels[1], boxRemark: '' },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    const saved = put.json().data.labels as ApiLabel[];
    expect(saved[0].boxRemark).toBe('手改本箱备注第一行\n手改第二行');
    expect(saved[0].manualEdited).toBe(true);
    expect(saved[1].boxRemark).toBe('');

    // 单行 PUT /api/carton-labels/:id 只传 boxRemark 时不动明细行
    const single = await app.inject({ method: 'PUT', url: `/api/carton-labels/${saved[0].id}`, payload: { boxRemark: '单独改这一箱' } });
    expect(single.statusCode).toBe(200);
    expect((single.json().data.labels as ApiLabel[])[0].boxRemark).toBe('单独改这一箱');
  });

  it('手动合箱把各箱 boxRemark 合并去重到合并后的本箱备注，不套娃编号', async () => {
    const { app, database } = await httpCtx();
    // 用同一产品尾数 15 件（10+5）分两箱，各自改不同产品备注后再合箱
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: orderBody({ items: [{ name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 15, unitPriceCents: 5000, labelRequirement: '原始备注' }] }),
    });
    const orderId = Number(created.json().data.id);
    let labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels.length).toBeGreaterThanOrEqual(2);
    const edit = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}/labels`,
      payload: { labels: labels.map((label, idx) => ({ ...label, boxRemark: idx === 0 ? '贴条码' : idx === 1 ? '贴条码\n放防潮剂' : label.boxRemark })) },
    });
    expect(edit.statusCode).toBe(200);
    labels = edit.json().data.labels as ApiLabel[];
    const merged = await app.inject({ method: 'POST', url: '/api/carton-labels/merge', payload: { orderId, labelIds: labels.slice(0, 2).map((label) => label.id) } });
    expect(merged.statusCode).toBe(200);
    const result = merged.json().data.labels as ApiLabel[];
    const first = result[0];
    expect(first.boxRemark.split('\n')).toHaveLength(new Set(first.boxRemark.split('\n')).size);
    expect(first.boxRemark).toBe('1. 贴条码\n2. 放防潮剂');
    void database;
  });

  it('恢复自动方案走服务端规则（快递整单一张、配件不占箱、备注进 box_remark）', async () => {
    const { app } = await httpCtx();
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: orderBody({
        logisticsMethod: 'courier',
        items: [
          { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 20, unitPriceCents: 5000, labelRequirement: '主机贴标' },
          { name: '充电器', sku: 'C1', specification: '原装', packCount: 20, quantity: 20, unitPriceCents: 0, isAccessory: true, labelRequirement: '充电器贴标' },
        ],
      }),
    });
    const orderId = Number(created.json().data.id);
    // 先破坏箱唛再恢复自动方案
    await app.inject({ method: 'PUT', url: `/api/orders/${orderId}/labels`, payload: { labels: [{ boxNo: 1, manualEdited: true, boxRemark: '手动破坏', items: [{ name: 'X', sku: 'X', packCount: 1, boxCount: 1, totalCount: 1 }] }] } });
    const restored = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/labels/restore-auto` });
    expect(restored.statusCode).toBe(200);
    const labels = restored.json().data.labels as ApiLabel[];
    expect(labels).toHaveLength(1);
    expect(labels[0].boxRemark).toBe('1. 主机贴标\n2. 充电器贴标');
    expect(labels[0].lines.map((line) => line.sku).sort()).toEqual(['A1', 'A1', 'C1']);
  });

  it('打印历史快照记录 boxRemark 与 orderRemark', async () => {
    const { app } = await httpCtx();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: orderBody() });
    const orderId = Number(created.json().data.id);
    const res = await app.inject({ method: 'POST', url: '/api/labels/print-history', payload: { orderIds: [orderId] } });
    expect(res.statusCode).toBe(201);
    const snapshots = res.json().data.labels as Array<{ snapshot: { boxRemark: string; orderRemark: string } }>;
    expect(snapshots.every((entry) => entry.snapshot.boxRemark === '外箱贴条码')).toBe(true);
    expect(snapshots.every((entry) => entry.snapshot.orderRemark === '内盒分别贴 Makita、Dewalt')).toBe(true);
  });

  it('含配件订单在编辑器保存手改箱后，只改行备注（漏传 isAccessory/packaging）不重排、不覆盖手改箱', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: orderBody({
        orderNo: 'SO-ACC-MANUAL',
        items: [
          { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '外箱贴条码' },
          { name: '主机B', sku: 'B1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '套气泡袋' },
          { name: '充电器', sku: 'C1', specification: '原装', packCount: 10, quantity: 10, unitPriceCents: 0, isAccessory: true, labelRequirement: '充电器贴标' },
        ],
      }),
    });
    expect(created.statusCode).toBe(201);
    const orderId = Number(created.json().data.id);
    const before = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(before).toHaveLength(2);
    expect(before[0].boxRemark).toBe('1. 外箱贴条码\n2. 充电器贴标');

    // 编辑器只改箱 1 的本箱备注（不传 manualEdited，走服务端兜底标记手改）
    const put = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}/labels`,
      payload: { labels: [{ ...before[0], boxRemark: '手改：贴易碎标' }, before[1]] },
    });
    expect(put.statusCode).toBe(200);
    const afterEdit = put.json().data.labels as ApiLabel[];
    expect(afterEdit[0].manualEdited).toBe(true);
    // 配件行仍是附加行，boxCount 不被保存逻辑改成 1
    const accLine = afterEdit[0].lines.find((line) => line.sku === 'C1');
    expect(accLine?.boxCount).toBe(0);
    const beforeIds = labelIds(database, orderId);

    // 改订单行产品备注：payload 精简到只带基本字段（不传 isAccessory、packaging、packCount 之外的包装信息）
    const putOrder = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: orderBody({
        orderNo: 'SO-ACC-MANUAL',
        orderDetail: '新的详情说明',
        items: [
          { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '甲行新备注' },
          { name: '主机B', sku: 'B1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '乙行新备注' },
          { name: '充电器', sku: 'C1', specification: '原装', packCount: 10, quantity: 10, unitPriceCents: 0, labelRequirement: '充电器新备注' },
        ],
      }),
    });
    expect(putOrder.statusCode).toBe(200);
    // 行 id 变了但箱唛记录本身没有被删除重建（id 不变、手改标记不变）
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    const after = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(after).toHaveLength(2);
    expect(after[0].manualEdited).toBe(true);
    expect(after[0].boxRemark).toBe('手改：贴易碎标');
    expect(after[1].manualEdited).toBe(false);
    expect(after[1].boxRemark).toBe('乙行新备注');
  });

  it('历史已把配件行 box_count 写成 1 的箱唛（挂在主机箱里），改行备注仍不误判重排', async () => {
    const { app, database } = await httpCtx();
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: orderBody({
        orderNo: 'SO-ACC-LEGACY',
        items: [
          { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '外箱贴条码' },
          { name: '主机B', sku: 'B1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '套气泡袋' },
          { name: '充电器', sku: 'C1', specification: '原装', packCount: 10, quantity: 10, unitPriceCents: 0, isAccessory: true, labelRequirement: '充电器贴标' },
        ],
      }),
    });
    const orderId = Number(created.json().data.id);
    // 模拟旧代码遗留：配件附加行 box_count 被写成 1，且箱 1 是手改箱
    database.prepare("UPDATE carton_label_items SET box_count = 1 WHERE sku = 'C1'").run();
    database.prepare("UPDATE carton_labels SET manual_edited = 1, box_remark = '手改保留' WHERE box_no = 1").run();
    const beforeIds = labelIds(database, orderId);

    const res = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: orderBody({
        orderNo: 'SO-ACC-LEGACY',
        items: [
          { name: '主机A', sku: 'A1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '新A' },
          { name: '主机B', sku: 'B1', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, labelRequirement: '新B' },
          { name: '充电器', sku: 'C1', specification: '原装', packCount: 10, quantity: 10, unitPriceCents: 0, labelRequirement: '新C' },
        ],
      }),
    });
    expect(res.statusCode).toBe(200);
    expect(labelIds(database, orderId)).toEqual(beforeIds);
    const labels = (await app.inject({ method: 'GET', url: `/api/orders/${orderId}/labels` })).json().data.labels as ApiLabel[];
    expect(labels[0]).toMatchObject({ manualEdited: true, boxRemark: '手改保留' });
    expect(labels[1].boxRemark).toBe('新B');
  });
});

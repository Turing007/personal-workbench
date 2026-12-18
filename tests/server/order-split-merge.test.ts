import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { DatabaseRepositories } from '../../src/server/db/repositories';
import { CustomerRepository } from '../../src/server/db/customer-repository';
import { CustomerProductRepository } from '../../src/server/db/customer-product-repository';
import { registerOrderRoutes } from '../../src/server/routes/orders';
import { registerFinanceRoutes } from '../../src/server/routes/finance';
import { FinanceService } from '../../src/server/services/finance-service';
import { LabelService } from '../../src/server/services/label-service';
import { FileStore } from '../../src/server/files/file-store';

const directories: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeContext() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-split-merge-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  migrateDatabase(database);
  const repositories = new DatabaseRepositories(database);
  const fileStore = new FileStore(join(directory, 'files'));
  const app = Fastify();
  await app.register(multipart, { limits: { files: 5, fileSize: 20 * 1024 * 1024 } });
  await registerOrderRoutes(app, {
    repositories,
    customerRepository: new CustomerRepository(database),
    customerProductRepository: new CustomerProductRepository(database),
    fileStore,
  });
  await registerFinanceRoutes(app, { service: new FinanceService({ database, fileStore }), fileStore, repositories });
  apps.push(app);
  return { database, repositories, app, fileStore, labelService: new LabelService({ repositories }) };
}

function insertCustomer(database: ReturnType<typeof openDatabase>, name: string): number {
  const now = new Date().toISOString();
  return Number(database.prepare(
    `INSERT INTO customers (name, contact_name, contact_phone, shipping_info, created_at, updated_at)
     VALUES (?, '', '', '', ?, ?)`,
  ).run(name, now, now).lastInsertRowid);
}

function orderInput(overrides: Record<string, unknown> = {}) {
  return {
    orderNo: '',
    orderedAt: '2026-11-01',
    channel: 'online',
    customerName: '临时客户甲',
    recipientName: '张三',
    recipientInfo: '深圳市宝安区',
    items: [{
      name: '产品A',
      sku: 'A-001',
      specification: '标准',
      packagingName: '彩盒',
      packCount: 10,
      quantity: 2,
      unitPriceCents: 1000,
    }],
    ...overrides,
  };
}

async function createOrder(app: FastifyInstance, overrides: Record<string, unknown> = {}) {
  const response = await app.inject({ method: 'POST', url: '/api/orders', payload: orderInput(overrides) });
  expect(response.statusCode).toBe(201);
  return response.json().data as Record<string, unknown> & { id: number; items: Array<Record<string, unknown>> };
}

function markPaid(database: ReturnType<typeof openDatabase>, orderId: number, amountCents: number): void {
  const now = new Date().toISOString();
  database.prepare(
    `INSERT INTO finance_receipts (order_id, received_at, amount_cents, payment_method, created_at, updated_at)
     VALUES (?, '2026-11-02', ?, '银行转账', ?, ?)`,
  ).run(orderId, amountCents, now, now);
  const finance = database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(orderId) as Record<string, unknown>;
  const receivedCents = Number(finance.received_cents ?? 0) + amountCents;
  const receivableCents = Number(finance.receivable_cents ?? 0);
  const paymentStatus = receivedCents === 0 ? 'unpaid' : receivedCents < receivableCents ? 'partial' : receivedCents === receivableCents ? 'paid' : 'overpaid';
  database.prepare(
    `UPDATE order_finance SET received_cents = ?, outstanding_cents = ?, payment_status = ?, updated_at = ? WHERE order_id = ?`,
  ).run(receivedCents, receivableCents - receivedCents, paymentStatus, now, orderId);
}

function insertShipment(database: ReturnType<typeof openDatabase>, orderId: number): void {
  const now = new Date().toISOString();
  database.prepare(
    `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark)
     VALUES (?, 'SF-TEST', ?, 1, '深圳市宝安区', '')`,
  ).run(orderId, now);
}

function insertStickerProduct(database: ReturnType<typeof openDatabase>): number {
  const now = new Date().toISOString();
  const customerId = insertCustomer(database, '标贴客户');
  return Number(database.prepare(
    `INSERT INTO customer_products (customer_id, name, sku, specification, pack_count, sticker_enabled, created_at, updated_at)
     VALUES (?, '标贴产品', 'ST-001', '标准', 10, 1, ?, ?)`,
  ).run(customerId, now, now).lastInsertRowid);
}

function insertStickerTransaction(
  database: ReturnType<typeof openDatabase>,
  productId: number,
  orderId: number,
  kind: 'consume' | 'print',
  quantity: number,
): void {
  database.prepare(
    `INSERT INTO sticker_transactions (customer_product_id, kind, quantity, order_id, note, created_at)
     VALUES (?, ?, ?, ?, '', ?)`,
  ).run(productId, kind, quantity, orderId, new Date().toISOString());
}

describe('订单拆分', () => {
  it('一次拆成两张子单，主单不再保留产品但保留原应收，子单沿用主单单号', async () => {
    const { app, database, labelService } = await makeContext();
    const created = await createOrder(app, {
      shippingCents: 1500,
      items: [
        { name: '产品A', sku: 'A-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 },
        { name: '产品B', sku: 'B-001', specification: '大号', packagingName: '纸箱', packCount: 5, quantity: 5, unitPriceCents: 2000 },
      ],
    });
    const orderId = created.id;
    expect(created.amount_cents).toBe(21500);
    markPaid(database, orderId, 5000);

    const itemA = created.items.find((item) => item.sku === 'A-001')!;
    const itemB = created.items.find((item) => item.sku === 'B-001')!;
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/split`,
      payload: { groups: [
        { items: [{ orderItemId: itemA.id, quantity: 4 }] },
        { items: [{ orderItemId: itemA.id, quantity: 6 }, { orderItemId: itemB.id, quantity: 5 }] },
      ] },
    });

    expect(split.statusCode).toBe(201);
    const data = split.json().data;
    expect(data.order).toMatchObject({ id: orderId, status: 'split', amount_cents: 21500 });
    expect(data.order.items).toEqual([]);
    expect(data.order.split_child_count).toBe(2);
    expect(data.splitOrderIds).toHaveLength(2);
    expect(data.splitOrders.map((order: Record<string, unknown>) => order.amount_cents)).toEqual([4000, 16000]);
    for (const child of data.splitOrders) {
      expect(child).toMatchObject({
        status: 'pending_stock',
        split_from_order_id: orderId,
        finance_master_order_id: orderId,
      });
    }
    expect(data.splitOrders[0].items.map((item: Record<string, unknown>) => [item.sku, item.quantity])).toEqual([['A-001', 4]]);
    expect(data.splitOrders[1].items.map((item: Record<string, unknown>) => [item.sku, item.quantity])).toEqual([['A-001', 6], ['B-001', 5]]);
    // 子单对外沿用主单单号，内部仍保留唯一 order_no；序号用于区分。
    expect(data.splitOrders.map((order: Record<string, unknown>) => order.order_no)).toEqual([created.order_no, created.order_no]);
    expect(data.splitOrders.map((order: Record<string, unknown>) => order.split_child_index)).toEqual([1, 2]);
    expect(data.splitOrders.map((order: Record<string, unknown>) => order.internal_order_no)).not.toContain(created.order_no);

    // 主单财务保留原应收/已收；子单 order_finance 清零。
    expect(database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(orderId))
      .toMatchObject({ receivable_cents: 21500, received_cents: 5000 });
    for (const child of data.splitOrders) {
      expect(database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(child.id))
        .toMatchObject({ receivable_cents: 0, received_cents: 0 });
    }

    const childId = data.splitOrderIds[0];
    const splitDetail = await app.inject({ method: 'GET', url: `/api/orders/${childId}/detail` });
    expect(splitDetail.json().data.financeSummary).toMatchObject({ orderId, receivableCents: 21500, receivedCents: 5000 });
    expect(splitDetail.json().data).toMatchObject({ order_no: created.order_no, split_child_index: 1 });
    expect(splitDetail.json().data.internal_order_no).not.toBe(created.order_no);
    const childLabels = labelService.getOrderLabels(childId);
    expect(childLabels?.[0]?.orderNo).toBe(created.order_no);
    const searched = await app.inject({ method: 'GET', url: `/api/orders?channel=online&q=${encodeURIComponent(created.order_no)}&pageSize=50` });
    expect(searched.json().data.rows.map((row: Record<string, unknown>) => row.id)).toEqual(expect.arrayContaining(data.splitOrderIds));

    const splitFinance = await app.inject({ method: 'GET', url: `/api/finance/orders/${childId}` });
    expect(splitFinance.statusCode).toBe(200);
    expect(splitFinance.json().data.order.id).toBe(orderId);
    expect(splitFinance.json().data.finance).toMatchObject({ receivableCents: 21500, receivedCents: 5000 });

    const masterDetail = await app.inject({ method: 'GET', url: `/api/orders/${orderId}/detail` });
    expect(masterDetail.json().data.splitChildren.map((child: Record<string, unknown>) => child.id)).toEqual(data.splitOrderIds);
    expect(masterDetail.json().data.splitChildren.map((child: Record<string, unknown>) => [child.order_no, child.split_child_index]))
      .toEqual([[created.order_no, 1], [created.order_no, 2]]);
    database.close();
  });

  it('同一行可拆到多张子单，主单标记为已拆分且不再参与发货', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '整单产品', sku: 'FULL-001', specification: '标准', packagingName: '彩盒', packCount: 5, quantity: 5, unitPriceCents: 1000 }],
    });
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 2 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 3 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    expect(split.json().data.order).toMatchObject({ id: created.id, status: 'split', amount_cents: 5000 });
    expect(split.json().data.order.items).toEqual([]);
    expect(split.json().data.splitOrders.map((order: Record<string, unknown>) => order.amount_cents)).toEqual([2000, 3000]);
    expect(split.json().data.splitOrders.every((order: Record<string, unknown>) => order.status === 'pending_stock')).toBe(true);

    const advanced = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      payload: { to: 'pending_stock' },
    });
    expect(advanced.statusCode).toBe(400);

    const splitAgain = await app.inject({
      method: 'POST',
      url: `/api/orders/${split.json().data.splitOrderIds[0]}/split`,
      payload: { groups: [
        { items: [{ orderItemId: split.json().data.splitOrders[0].items[0].id, quantity: 1 }] },
        { items: [{ orderItemId: split.json().data.splitOrders[0].items[0].id, quantity: 1 }] },
      ] },
    });
    expect(splitAgain.statusCode).toBe(400);
    expect(splitAgain.json().error.message).toContain('子单');
    database.close();
  });

  it('同一主单下的子单可以合并回主单，财务仍挂在原主单', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      shippingCents: 1500,
      items: [
        { name: '产品A', sku: 'MA-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 },
        { name: '产品B', sku: 'MB-001', specification: '大号', packagingName: '纸箱', packCount: 5, quantity: 5, unitPriceCents: 2000 },
      ],
    });
    markPaid(database, created.id, 5000);
    const itemA = created.items.find((item) => item.sku === 'MA-001')!;
    const itemB = created.items.find((item) => item.sku === 'MB-001')!;
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: itemA.id, quantity: 4 }] },
        { items: [{ orderItemId: itemA.id, quantity: 6 }, { orderItemId: itemB.id, quantity: 5 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const [firstChildId, secondChildId] = split.json().data.splitOrderIds as number[];

    const candidates = await app.inject({ method: 'GET', url: `/api/orders/${firstChildId}/merge-candidates` });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.json().data).toMatchObject({ canMerge: true });
    expect(candidates.json().data.candidates.map((row: Record<string, unknown>) => row.id)).toEqual([secondChildId]);
    expect(candidates.json().data.candidates[0]).toMatchObject({ order_no: created.order_no, split_child_index: 2 });

    const merged = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [firstChildId, secondChildId], masterOrderId: created.id },
    });
    expect(merged.statusCode).toBe(200);
    const master = merged.json().data;
    expect(master).toMatchObject({
      id: created.id,
      order_no: created.order_no,
      status: 'pending_stock',
      amount_cents: created.amount_cents,
      split_child_count: 0,
      total_boxes: 2,
    });
    expect(master.items.map((item: Record<string, unknown>) => [item.sku, item.quantity])).toEqual([['MA-001', 4], ['MA-001', 6], ['MB-001', 5]]);
    expect(database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(created.id))
      .toMatchObject({ receivable_cents: 21500, received_cents: 5000 });

    for (const childId of [firstChildId, secondChildId]) {
      expect(database.prepare('SELECT status, merged_into_order_id, finance_master_order_id, split_from_order_id FROM orders WHERE id = ?').get(childId))
        .toMatchObject({
          status: 'merged_back',
          merged_into_order_id: created.id,
          finance_master_order_id: created.id,
          split_from_order_id: null,
        });
      expect(database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(childId))
        .toMatchObject({ receivable_cents: 0, received_cents: 0 });
      const detail = await app.inject({ method: 'GET', url: `/api/orders/${childId}/detail` });
      expect(detail.json().data.order_no).toBe(created.order_no);
    }

    const list = await app.inject({ method: 'GET', url: '/api/orders?channel=online&pageSize=50' });
    const listedIds = list.json().data.rows.map((row: Record<string, unknown>) => row.id);
    expect(listedIds).toContain(created.id);
    expect(listedIds).not.toContain(firstChildId);
    expect(listedIds).not.toContain(secondChildId);
    database.close();
  });

  it('子单的付款门槛读取原单财务主单摘要', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '门槛产品', sku: 'GATE-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 4 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 6 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const splitOrderId = split.json().data.splitOrderIds[0];
    for (const to of ['pending_packing', 'ship_pending', 'shipping']) {
      const advanced = await app.inject({ method: 'POST', url: `/api/orders/${splitOrderId}/status`, payload: { to } });
      expect(advanced.statusCode, to).toBe(200);
    }
    // 拆分单自身 finance 为 0，但门槛必须按原单应收 10000 判断，而不是看成已收齐。
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/orders/${splitOrderId}/status`,
      payload: { to: 'shipped', trackingNo: 'SF-GATE' },
    });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error.message).toContain('未确认收到货款');
    database.close();
  });

  it('拆分后的子单可单独补录成本，不改产品、数量、金额和状态', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '成本产品', sku: 'COST-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 5, unitPriceCents: 1000 }],
    });
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 2 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 3 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const child = split.json().data.splitOrders[0];
    const childId = Number(child.id);
    const childItem = child.items[0];

    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${childId}/costs`,
      payload: {
        logisticsCostCents: 300,
        labelCostCents: 120,
        otherCostCents: 80,
        otherCostNote: '拆分后补录',
        costConfirmed: true,
        items: [{
          id: childItem.id,
          machineCostCents: 500,
          batteryCostCents: 100,
          batteryCount: 2,
          chargerCostCents: 40,
          packagingCostCents: 30,
          accessoryCostCents: 20,
          otherCostCents: 10,
          costConfirmed: true,
        }],
      },
    });
    expect(saved.statusCode).toBe(200);
    const detail = saved.json().data;
    expect(detail).toMatchObject({
      id: childId,
      status: 'pending_stock',
      amount_cents: 2000,
      logistics_cost_cents: 300,
      label_cost_cents: 120,
      other_cost_cents: 80,
      other_cost_note: '拆分后补录',
      cost_confirmed: 1,
    });
    expect(detail.items[0]).toMatchObject({
      id: childItem.id,
      name: '成本产品',
      quantity: 2,
      unit_price_cents: 1000,
      amount_cents: 2000,
      machine_cost_cents: 500,
      battery_cost_cents: 100,
      battery_count: 2,
      charger_cost_cents: 40,
      packaging_cost_cents: 30,
      accessory_cost_cents: 20,
      other_cost_cents: 10,
      cost_confirmed: 1,
    });

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${childId}/costs`,
      payload: { items: [{ id: created.items[0].id, machineCostCents: 1, costConfirmed: true }] },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.message).toContain('不属于该订单');
    database.close();
  });

  it('拆分主单的毛利按子单成本汇总，全部子单核对后才算成本完整', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '汇总产品', sku: 'SUM-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 5, unitPriceCents: 1000 }],
    });
    const masterId = created.id;
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${masterId}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 2 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 3 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const [first, second] = split.json().data.splitOrders;

    const saveCosts = (child: Record<string, unknown>, machineCostCents: number, logisticsCostCents: number) => app.inject({
      method: 'PATCH',
      url: `/api/orders/${Number(child.id)}/costs`,
      payload: {
        logisticsCostCents,
        labelCostCents: 0,
        otherCostCents: 0,
        costConfirmed: true,
        items: [{ id: Number((child.items as Array<Record<string, unknown>>)[0].id), machineCostCents, costConfirmed: true }],
      },
    });

    // 只补了第一张子单：主单毛利仍待补，不能提前算钱。
    expect((await saveCosts(first, 500, 300)).statusCode).toBe(200);
    const partial = await app.inject({ method: 'GET', url: `/api/finance/orders/${masterId}` });
    expect(partial.statusCode).toBe(200);
    expect(partial.json().data.order.id).toBe(masterId);
    expect(partial.json().data.profit.costComplete).toBe(false);

    // 第二张子单补完：主单毛利 = 主单应收 5000 − (子单1 2×500+300 + 子单2 3×400+200)。
    expect((await saveCosts(second, 400, 200)).statusCode).toBe(200);
    const detail = await app.inject({ method: 'GET', url: `/api/finance/orders/${masterId}` });
    expect(detail.statusCode).toBe(200);
    const profit = detail.json().data.profit;
    expect(profit).toMatchObject({
      costComplete: true,
      totalCostCents: 2700,
      profitCents: 2300,
      missingItemCount: 0,
    });

    // 财务列表的主单行同样按汇总口径给出成本与毛利。
    const list = await app.inject({ method: 'GET', url: '/api/finance/orders?query=' + encodeURIComponent(created.order_no as string) });
    expect(list.statusCode).toBe(200);
    const row = list.json().data.rows.find((item: Record<string, unknown>) => Number(item.orderId) === masterId);
    expect(row).toMatchObject({ costCents: 2700, profitCents: 2300, costComplete: true });
    database.close();
  });

  it('合并两张订单后财务详情成本不重复计算', async () => {
    const { app, database } = await makeContext();
    const first = await createOrder(app, {
      customerName: '合并成本客户',
      items: [{ name: '产品成本A', sku: 'MC-A', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 2, unitPriceCents: 1000 }],
    });
    const second = await createOrder(app, {
      customerName: '合并成本客户',
      items: [{ name: '产品成本B', sku: 'MC-B', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 3, unitPriceCents: 2000 }],
    });
    for (const [order, unitCostCents] of [[first, 100], [second, 200]] as const) {
      const saved = await app.inject({
        method: 'PATCH',
        url: `/api/orders/${order.id}/costs`,
        payload: {
          logisticsCostCents: 0,
          labelCostCents: 0,
          otherCostCents: 0,
          costConfirmed: true,
          items: [{ id: Number(order.items[0].id), machineCostCents: unitCostCents, costConfirmed: true }],
        },
      });
      expect(saved.statusCode).toBe(200);
    }
    const merged = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [first.id, second.id], masterOrderId: first.id },
    });
    expect(merged.statusCode).toBe(200);

    // 主单并入两张订单共 2+3 件：成本 2×100 + 3×200 = 800，归档子单（merged）不能再算一遍。
    const detail = await app.inject({ method: 'GET', url: `/api/finance/orders/${first.id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.profit).toMatchObject({
      costComplete: true,
      totalCostCents: 800,
      profitCents: 7200,
    });
    database.close();
  });

  it('子单合并回主单后成本不重复计算', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '回并产品', sku: 'BACK-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 4, unitPriceCents: 1000 }],
    });
    const masterId = created.id;
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${masterId}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 2 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 2 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const [first, second] = split.json().data.splitOrders;
    for (const child of [first, second]) {
      const saved = await app.inject({
        method: 'PATCH',
        url: `/api/orders/${Number(child.id)}/costs`,
        payload: {
          logisticsCostCents: 0,
          labelCostCents: 0,
          otherCostCents: 0,
          costConfirmed: true,
          items: [{ id: Number((child.items as Array<Record<string, unknown>>)[0].id), machineCostCents: 100, costConfirmed: true }],
        },
      });
      expect(saved.statusCode).toBe(200);
    }
    const merged = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [Number(first.id), Number(second.id)], masterOrderId: masterId },
    });
    expect(merged.statusCode).toBe(200);

    // 4 件 × 100 = 400，合并回主单的子单（merged_back）不能再算一遍。
    const detail = await app.inject({ method: 'GET', url: `/api/finance/orders/${masterId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.profit).toMatchObject({
      costComplete: true,
      totalCostCents: 400,
      profitCents: 3600,
    });
    database.close();
  });

  it('拒绝单张子单、非法数量、未分完数量和已有发货记录的拆分', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '校验产品', sku: 'CHK-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    const itemId = created.items[0].id;
    const split = (groups: unknown) => app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups },
    });

    expect((await split([{ items: [{ orderItemId: itemId, quantity: 10 }] }])).statusCode).toBe(400);
    for (const quantity of [0, -1, 11]) {
      const response = await split([
        { items: [{ orderItemId: itemId, quantity }] },
        { items: [{ orderItemId: itemId, quantity: 1 }] },
      ]);
      expect(response.statusCode, String(quantity)).toBe(400);
    }

    const incomplete = await split([
      { items: [{ orderItemId: itemId, quantity: 4 }] },
      { items: [{ orderItemId: itemId, quantity: 5 }] },
    ]);
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json().error.message).toContain('全部分配');

    const foreignItem = await split([
      { items: [{ orderItemId: 999999, quantity: 1 }] },
      { items: [{ orderItemId: itemId, quantity: 1 }] },
    ]);
    expect(foreignItem.statusCode).toBe(400);

    insertShipment(database, created.id);
    const shipped = await split([
      { items: [{ orderItemId: itemId, quantity: 4 }] },
      { items: [{ orderItemId: itemId, quantity: 6 }] },
    ]);
    expect(shipped.statusCode).toBe(400);
    expect(shipped.json().error.message).toContain('发货');
    database.close();
  });
});

describe('订单合并', () => {
  it('同客户同地址未发货订单可合并，主单聚合已收，非主单归档且财务清零', async () => {
    const { app, database } = await makeContext();
    const first = await createOrder(app, {
      customerName: '合并客户',
      items: [{ name: '产品A', sku: 'M-A', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 2, unitPriceCents: 1000 }],
    });
    const second = await createOrder(app, {
      customerName: '合并客户',
      items: [{ name: '产品B', sku: 'M-B', specification: '大号', packagingName: '纸箱', packCount: 5, quantity: 3, unitPriceCents: 2000 }],
    });
    markPaid(database, first.id, 1000);
    markPaid(database, second.id, 2000);
    const stickerProductId = insertStickerProduct(database);
    insertStickerTransaction(database, stickerProductId, first.id, 'consume', -2);
    insertStickerTransaction(database, stickerProductId, second.id, 'consume', -3);
    insertStickerTransaction(database, stickerProductId, first.id, 'print', 5);

    const merged = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [first.id, second.id], masterOrderId: second.id },
    });
    expect(merged.statusCode).toBe(200);
    const master = merged.json().data;
    expect(master).toMatchObject({ id: second.id, status: 'pending_stock', amount_cents: 8000 });
    expect(master.items.map((item: Record<string, unknown>) => item.sku).sort()).toEqual(['M-A', 'M-B']);
    expect(database.prepare('SELECT receivable_cents, received_cents, outstanding_cents FROM order_finance WHERE order_id = ?').get(second.id))
      .toMatchObject({ receivable_cents: 8000, received_cents: 3000, outstanding_cents: 5000 });

    const archived = database.prepare(
      'SELECT status, merged_into_order_id, finance_master_order_id FROM orders WHERE id = ?',
    ).get(first.id) as Record<string, unknown>;
    expect(archived).toMatchObject({
      status: 'merged',
      merged_into_order_id: second.id,
      finance_master_order_id: second.id,
    });
    expect(database.prepare('SELECT receivable_cents, received_cents, outstanding_cents, payment_status FROM order_finance WHERE order_id = ?').get(first.id))
      .toMatchObject({ receivable_cents: 0, received_cents: 0, outstanding_cents: 0, payment_status: 'unpaid' });
    // 收款记录仍留在原订单，不物理搬移。
    expect(database.prepare('SELECT COUNT(*) AS count FROM finance_receipts WHERE order_id = ?').get(first.id)).toMatchObject({ count: 1 });
    // 合并同样冲销所有被选订单的标贴 consume 流水，保留打印流水。
    expect(database.prepare(
      `SELECT COALESCE(SUM(CASE WHEN kind = 'consume' THEN 1 ELSE 0 END), 0) AS consume_count,
        COALESCE(SUM(CASE WHEN kind = 'print' THEN 1 ELSE 0 END), 0) AS print_count
       FROM sticker_transactions WHERE order_id IN (?, ?)`,
    ).get(first.id, second.id)).toMatchObject({ consume_count: 0, print_count: 1 });

    const list = await app.inject({ method: 'GET', url: '/api/finance/orders' });
    const rows = list.json().data.rows as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.orderId)).toEqual([second.id]);
    expect(rows[0]).toMatchObject({ receivedCents: 3000, receivableCents: 8000, outstandingCents: 5000 });
    expect(list.json().data.stats).toMatchObject({ receivedCents: 3000, receivableCents: 8000 });

    const archivedFinance = await app.inject({ method: 'GET', url: `/api/finance/orders/${first.id}` });
    expect(archivedFinance.statusCode).toBe(200);
    expect(archivedFinance.json().data.order.id).toBe(second.id);
    expect(archivedFinance.json().data.receipts.map((receipt: Record<string, unknown>) => receipt.orderId).sort())
      .toEqual([first.id, second.id].sort());

    const blockedStatus = await app.inject({
      method: 'POST',
      url: `/api/orders/${first.id}/status`,
      payload: { to: 'pending_stock' },
    });
    expect(blockedStatus.statusCode).toBe(400);
    const blockedUpdate = await app.inject({
      method: 'PUT',
      url: `/api/orders/${first.id}`,
      payload: orderInput({ orderNo: first.order_no, customerName: '合并客户' }),
    });
    expect(blockedUpdate.statusCode).toBe(400);
    database.close();
  });

  it('拒绝不同客户或不同收件地址的合并', async () => {
    const { app, database } = await makeContext();
    const customerA = insertCustomer(database, '客户A');
    const customerB = insertCustomer(database, '客户B');
    const first = await createOrder(app, { customerId: customerA, customerName: '客户A' });
    const second = await createOrder(app, { customerId: customerB, customerName: '客户B' });
    const differentCustomer = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [first.id, second.id], masterOrderId: first.id },
    });
    expect(differentCustomer.statusCode).toBe(400);
    expect(differentCustomer.json().error.message).toContain('客户');

    const third = await createOrder(app, { customerId: customerA, customerName: '客户A', recipientInfo: '北京市朝阳区' });
    const differentAddress = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [first.id, third.id], masterOrderId: first.id },
    });
    expect(differentAddress.statusCode).toBe(400);
    expect(differentAddress.json().error.message).toContain('收件');
    database.close();
  });

  it('合并候选只返回同客户同渠道同收件信息的其他可合并订单', async () => {
    const { app, database } = await makeContext();
    const current = await createOrder(app, { customerName: '候选客户' });
    const sameAddress = await createOrder(app, { customerName: '候选客户', items: [{ name: '产品B', sku: 'C-B', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 1, unitPriceCents: 1000 }] });
    const otherAddress = await createOrder(app, { customerName: '候选客户', recipientInfo: '北京市朝阳区' });
    const otherCustomer = await createOrder(app, { customerName: '另一个客户' });

    const result = await app.inject({ method: 'GET', url: `/api/orders/${current.id}/merge-candidates` });
    expect(result.statusCode).toBe(200);
    expect(result.json().data).toMatchObject({ orderId: current.id, canMerge: true });
    expect(result.json().data.candidates.map((row: Record<string, unknown>) => row.id)).toEqual([sameAddress.id]);
    expect(result.json().data.candidates.map((row: Record<string, unknown>) => row.id)).not.toContain(otherAddress.id);
    expect(result.json().data.candidates.map((row: Record<string, unknown>) => row.id)).not.toContain(otherCustomer.id);
    database.close();
  });
});

describe('拆合归档保护', () => {
  it('拆分后的主单和子单都不能删除或修改', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '保护产品', sku: 'LOCK-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 4 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 6 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const splitOrderId = split.json().data.splitOrderIds[0];

    const deleteMaster = await app.inject({ method: 'DELETE', url: `/api/orders/${created.id}` });
    expect(deleteMaster.statusCode).toBe(400);
    expect(deleteMaster.json().error.message).toContain('归档');

    const deleteChild = await app.inject({ method: 'DELETE', url: `/api/orders/${splitOrderId}` });
    expect(deleteChild.statusCode).toBe(400);
    expect(deleteChild.json().error.message).toContain('子单');

    const updateChild = await app.inject({
      method: 'PUT',
      url: `/api/orders/${splitOrderId}`,
      payload: orderInput({ orderNo: split.json().data.splitOrders[0].order_no }),
    });
    expect(updateChild.statusCode).toBe(400);
    expect(updateChild.json().error.message).toContain('子单');

    // 备注是内部信息，走独立通道：拆分子单可改，已归档主单不可改。
    const childRemark = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${splitOrderId}/remark`,
      payload: { remark: '  子单备注  ' },
    });
    expect(childRemark.statusCode).toBe(200);
    expect(database.prepare('SELECT remark FROM orders WHERE id = ?').get(splitOrderId)).toMatchObject({ remark: '子单备注' });
    const masterRemark = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${created.id}/remark`,
      payload: { remark: '主单备注' },
    });
    expect(masterRemark.statusCode).toBe(400);
    expect(masterRemark.json().error.message).toContain('归档');

    const masterCandidates = await app.inject({ method: 'GET', url: `/api/orders/${created.id}/merge-candidates` });
    expect(masterCandidates.json().data).toMatchObject({ canMerge: false });
    const childCandidates = await app.inject({ method: 'GET', url: `/api/orders/${splitOrderId}/merge-candidates` });
    expect(childCandidates.json().data).toMatchObject({ canMerge: true });
    const mergeChild = await app.inject({
      method: 'POST',
      url: '/api/orders/merge',
      payload: { orderIds: [splitOrderId, created.id], masterOrderId: splitOrderId },
    });
    expect(mergeChild.statusCode).toBe(400);
    database.close();
  });
});

describe('账期对账只统计财务主单', () => {
  it('拆分单先发货时，对账按原单应收和原单号统计一次', async () => {
    const { app, database, repositories } = await makeContext();
    const customerId = insertCustomer(database, '账期客户');
    const created = await createOrder(app, {
      customerId,
      customerName: '账期客户',
      paymentPolicy: 'credit',
      creditDays: 30,
      items: [{ name: '账期产品', sku: 'CR-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    markPaid(database, created.id, 1000);
    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 4 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 6 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    const splitOrderId = split.json().data.splitOrderIds[0];
    insertShipment(database, splitOrderId);
    database.prepare("UPDATE orders SET status = 'shipped' WHERE id = ?").run(splitOrderId);

    const balances = repositories.listCreditOrderBalances();
    expect(balances).toHaveLength(1);
    expect(balances[0]).toMatchObject({
      orderId: created.id,
      orderNo: created.order_no,
      receivableCents: created.amount_cents,
      receivedCents: 1000,
    });
    expect(balances[0].lastShippedAt).not.toBe('');

    const receipts = repositories.listCreditReceipts(customerId, '0000-01-01', '9999-12-31');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ orderId: created.id, orderNo: created.order_no, amountCents: 1000 });
    database.close();
  });
});

describe('产品行附件随行', () => {
  it('拆分时把客户产品附件复制到拆分单，原单附件保留', async () => {
    const { app, database, fileStore } = await makeContext();
    const productId = insertStickerProduct(database);
    const created = await createOrder(app, {
      items: [{ name: '附件产品', sku: 'ATT-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    database.prepare('UPDATE order_items SET customer_product_id = ? WHERE order_id = ?').run(productId, created.id);
    const stored = await fileStore.saveFile(Readable.from([Buffer.from('%PDF-1.4 attachment')]), 'order-item-requirement', 'label.pdf', 'application/pdf');
    database.prepare(`
      INSERT INTO order_contracts (order_id, relative_path, original_name, mime_type, size_bytes, category, source_customer_product_id, created_at)
      VALUES (?, ?, ?, ?, ?, 'label', ?, ?)
    `).run(created.id, stored.relativePath, stored.originalName, stored.mimeType, stored.size, productId, new Date().toISOString());

    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 4 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 6 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    for (const splitOrderId of split.json().data.splitOrderIds) {
      const copied = database.prepare('SELECT relative_path, original_name, category, source_customer_product_id FROM order_contracts WHERE order_id = ?').all(splitOrderId) as Array<Record<string, unknown>>;
      expect(copied).toHaveLength(1);
      expect(copied[0]).toMatchObject({ original_name: 'label.pdf', category: 'label', source_customer_product_id: productId });
      expect(copied[0].relative_path).not.toBe(stored.relativePath);
      expect((await fileStore.readFile(String(copied[0].relative_path))).toString()).toContain('%PDF-1.4 attachment');
    }
    // 产品行附件随子单走；主单只保留订单级附件。
    expect(database.prepare('SELECT COUNT(*) AS count FROM order_contracts WHERE order_id = ?').get(created.id)).toMatchObject({ count: 0 });
    database.close();
  });
});

describe('标贴流水冲销', () => {
  it('拆分时冲销原单 consume 流水，保留其他标贴流水', async () => {
    const { app, database } = await makeContext();
    const created = await createOrder(app, {
      items: [{ name: '标贴产品', sku: 'ST-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
    });
    const productId = insertStickerProduct(database);
    insertStickerTransaction(database, productId, created.id, 'consume', -10);
    insertStickerTransaction(database, productId, created.id, 'print', 10);

    const split = await app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/split`,
      payload: { groups: [
        { items: [{ orderItemId: created.items[0].id, quantity: 4 }] },
        { items: [{ orderItemId: created.items[0].id, quantity: 6 }] },
      ] },
    });
    expect(split.statusCode).toBe(201);
    expect(database.prepare("SELECT COUNT(*) AS count FROM sticker_transactions WHERE order_id = ? AND kind = 'consume'").get(created.id))
      .toMatchObject({ count: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sticker_transactions WHERE order_id = ? AND kind = 'print'").get(created.id))
      .toMatchObject({ count: 1 });
    database.close();
  });
});

describe('合并过的订单可以再次拆分', () => {
  it('归档的合并子单不再阻挡拆分；拆分后应收仍留在主单', async () => {
    const { app, database } = await makeContext();
    const a = await createOrder(app, { orderNo: 'SO-MRG-SPLIT-A' });
    const b = await createOrder(app, {
      orderNo: 'SO-MRG-SPLIT-B',
      items: [{ name: '产品B', sku: 'B-001', specification: '标准', packagingName: '彩盒', packCount: 10, quantity: 1, unitPriceCents: 1000 }],
    });
    const merged = await app.inject({ method: 'POST', url: '/api/orders/merge', payload: { orderIds: [a.id, b.id], masterOrderId: a.id } });
    expect(merged.statusCode).toBe(200);
    const masterDetail = (await app.inject({ method: 'GET', url: `/api/orders/${a.id}` })).json().data;
    const items = masterDetail.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);

    const split = await app.inject({ method: 'POST', url: `/api/orders/${a.id}/split`, payload: { groups: [
      { items: [{ orderItemId: items[0].id, quantity: 1 }] },
      { items: [{ orderItemId: items[0].id, quantity: 1 }, { orderItemId: items[1].id, quantity: 1 }] },
    ] } });
    expect(split.statusCode).toBe(201);
    const data = split.json().data;
    expect(data.order.status).toBe('split');
    expect(data.order.amount_cents).toBe(3000);
    expect(data.splitOrderIds).toHaveLength(2);
    const fin = database.prepare('SELECT receivable_cents, outstanding_cents FROM order_finance WHERE order_id = ?').get(a.id);
    expect(fin).toMatchObject({ receivable_cents: 3000, outstanding_cents: 3000 });
    // 归档的合并子单保持原状，不影响新子单。
    expect(database.prepare("SELECT COUNT(*) AS count FROM orders WHERE merged_into_order_id = ? AND status = 'merged'").get(a.id)).toMatchObject({ count: 1 });

    // 已拆分的订单仍不能再次拆分。
    const again = await app.inject({ method: 'POST', url: `/api/orders/${a.id}/split`, payload: { groups: [
      { items: [{ orderItemId: items[0].id, quantity: 1 }] },
      { items: [{ orderItemId: items[0].id, quantity: 1 }] },
    ] } });
    expect(again.statusCode).toBe(400);
    database.close();
  });
});

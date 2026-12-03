import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { DatabaseRepositories } from '../../src/server/db/repositories';
import { registerOrderRoutes } from '../../src/server/routes/orders';
import { CustomerRepository } from '../../src/server/db/customer-repository';
import { CustomerProductRepository } from '../../src/server/db/customer-product-repository';
import { FileStore } from '../../src/server/files/file-store';
import { calculateOrderProfit } from '../../src/shared/order-profit';
import { quickCostLineToItemCosts, quickCostSheetTotals, type QuickCostLine } from '../../src/shared/quick-order-cost';

const directories: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeContext() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-quick-order-'));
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
  apps.push(app);
  return { database, repositories, app };
}

function quickPayload(overrides: Record<string, unknown> = {}) {
  return {
    quick: true,
    orderNo: 'TB-20261202-001',
    orderedAt: '2026-12-02',
    customerName: '',
    recipientName: '',
    recipientInfo: '',
    shippingCents: 0,
    logisticsCostCents: 800,
    costConfirmed: true,
    items: [{
      name: '测试产品',
      quantity: 2,
      unitPriceCents: 5000,
      machineCostCents: 3000,
      costConfirmed: true,
    }],
    receipts: [{ receivedAt: '2026-12-02', amountCents: 10000, paymentMethod: '线上收款' }],
    ...overrides,
  };
}

function normalPayload(overrides: Record<string, unknown> = {}) {
  return {
    orderNo: '',
    orderedAt: '2026-12-02',
    recipientName: '张三',
    recipientInfo: '深圳市宝安区',
    items: [{
      name: '普通订单产品',
      sku: 'VT-NORMAL',
      specification: '标准规格',
      packagingName: '彩盒包装',
      packCount: 10,
      quantity: 10,
      unitPriceCents: 1000,
    }],
    ...overrides,
  };
}

describe('线上快速建单', () => {
  it('直接记为已发货，生成应收和线上收款，不生成箱唛与发货记录', async () => {
    const { app, database } = await makeContext();
    const response = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload() });
    expect(response.statusCode).toBe(201);
    const order = response.json().data;
    expect(order).toMatchObject({
      order_no: 'TB-20261202-001',
      status: 'shipped',
      quick_order: 1,
      channel: 'online',
      logistics_method: 'courier',
      settlement_type: 'personal',
      customer_name: '',
      recipient_name: '',
      logistics_cost_cents: 800,
      cost_confirmed: 1,
    });
    const orderId = Number(order.id);
    expect(Number(database.prepare('SELECT COUNT(*) AS count FROM carton_labels WHERE order_id = ?').get(orderId)?.count)).toBe(0);
    expect(Number(database.prepare('SELECT COUNT(*) AS count FROM shipments WHERE order_id = ?').get(orderId)?.count)).toBe(0);
    expect(database.prepare('SELECT receivable_cents, received_cents, outstanding_cents, payment_status FROM order_finance WHERE order_id = ?').get(orderId)).toMatchObject({
      receivable_cents: 10000,
      received_cents: 10000,
      outstanding_cents: 0,
      payment_status: 'paid',
    });
    const item = database.prepare('SELECT machine_cost_cents, cost_confirmed FROM order_items WHERE order_id = ?').get(orderId);
    expect(item).toMatchObject({ machine_cost_cents: 3000, cost_confirmed: 1 });
    database.close();
  });

  it('保存完整成本明细，收款金额作为应收，成本合计与利润一致', async () => {
    const { app, database } = await makeContext();
    const line: QuickCostLine = {
      id: 'line-1',
      name: '成本测试产品',
      quantity: 2,
      bareUnitCents: 3000,
      batteryUnitCents: 500,
      batteryCount: 2,
      chargerUnitCents: 1000,
      chargerCount: 2,
      accessoryUnitCents: 200,
      boxUnitCents: 400,
      expressBagTotalCents: 300,
      labelManualTotalCents: 100,
    };
    const sheet = { version: 1 as const, lines: [line], platformFeeCents: 500, payeeName: '李四' };
    const totals = quickCostSheetTotals(sheet);
    const itemCosts = quickCostLineToItemCosts(line);
    const response = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: quickPayload({
        orderNo: 'TB-COST-001',
        amount: 150,
        amountCents: 15000,
        logisticsCostCents: 800,
        labelCostCents: totals.labelCostCents,
        otherCostCents: totals.otherCostCents,
        otherCostNote: '快速单：快递袋 ¥3.00；平台佣金 ¥5.00',
        quickCostJson: JSON.stringify(sheet),
        items: [{
          name: line.name,
          quantity: line.quantity,
          unitPriceCents: 0,
          amountCents: 0,
          ...itemCosts,
          costConfirmed: true,
        }],
        receipts: [{ receivedAt: '2026-12-02', amountCents: 15000, paymentMethod: '线上收款', payeeName: '李四' }],
      }),
    });
    expect(response.statusCode).toBe(201);
    const order = response.json().data;
    const orderId = Number(order.id);
    expect(order).toMatchObject({
      amount_cents: 15000,
      logistics_cost_cents: 800,
      label_cost_cents: 100,
      other_cost_cents: 800,
      cost_confirmed: 1,
    });
    expect(JSON.parse(String(order.quick_cost_json))).toMatchObject({ platformFeeCents: 500, payeeName: '李四' });
    const item = database.prepare('SELECT quantity, machine_cost_cents, battery_cost_cents, battery_count, charger_cost_cents, packaging_cost_cents, accessory_cost_cents, cost_confirmed FROM order_items WHERE order_id = ?').get(orderId);
    expect(item).toMatchObject({
      quantity: 2,
      machine_cost_cents: 3000,
      battery_cost_cents: 500,
      battery_count: 2,
      charger_cost_cents: 2000,
      packaging_cost_cents: 400,
      accessory_cost_cents: 200,
      cost_confirmed: 1,
    });
    const profit = calculateOrderProfit({
      amountCents: 15000,
      items: [{
        quantity: 2,
        machineCostCents: 3000,
        batteryCostCents: 500,
        batteryCount: 2,
        chargerCostCents: 2000,
        packagingCostCents: 400,
        accessoryCostCents: 200,
        costConfirmed: true,
      }],
      logisticsCostCents: 800,
      labelCostCents: 100,
      otherCostCents: 800,
      costConfirmed: true,
    });
    expect(profit.totalCostCents).toBe(14900);
    expect(profit.profitCents).toBe(100);
    expect(database.prepare('SELECT received_cents, payment_status FROM order_finance WHERE order_id = ?').get(orderId)).toMatchObject({
      received_cents: 15000,
      payment_status: 'paid',
    });
    database.close();
  });

  it('订单编号必填且不能与已有订单重复', async () => {
    const { app, database } = await makeContext();
    const missing = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload({ orderNo: '' }) });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.message).toContain('订单编号');

    const first = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload() });
    expect(first.statusCode).toBe(201);
    const duplicate = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload() });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('ORDER_NO_EXISTS');
    database.close();
  });

  it('快速单可在已发货状态编辑成本与金额，不补箱唛，也不能做状态流转', async () => {
    const { app, database } = await makeContext();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload() });
    const orderId = Number(created.json().data.id);

    // 旧客户端/编辑请求可能不带 quick 标记：服务端应按库里的快速单放行空收件人。
    const updatePayload = quickPayload({
      items: [{
        name: '测试产品',
        quantity: 1,
        unitPriceCents: 8000,
        machineCostCents: 4500,
        costConfirmed: true,
      }],
      logisticsCostCents: 1000,
      receipts: undefined,
    });
    delete (updatePayload as Record<string, unknown>).quick;
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: updatePayload,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data).toMatchObject({ status: 'shipped', quick_order: 1, amount_cents: 8000, logistics_cost_cents: 1000 });
    expect(Number(database.prepare('SELECT COUNT(*) AS count FROM carton_labels WHERE order_id = ?').get(orderId)?.count)).toBe(0);
    expect(database.prepare('SELECT machine_cost_cents FROM order_items WHERE order_id = ?').get(orderId)).toMatchObject({ machine_cost_cents: 4500 });

    const transition = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, payload: { to: 'shipping', reason: 'manual' } });
    expect(transition.statusCode).toBe(400);
    expect(transition.json().error.message).toContain('快速单');
    database.close();
  });

  it('服务重启后快速单不会被补成已发数量，仍可编辑', async () => {
    const { app, database } = await makeContext();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload({ orderNo: 'TB-RESTART' }) });
    expect(created.statusCode).toBe(201);
    const orderId = Number(created.json().data.id);
    // 模拟服务重启：迁移会再次执行，旧逻辑会把已发货订单的已发数量补满。
    migrateDatabase(database);
    expect(Number(database.prepare('SELECT shipped_quantity FROM order_items WHERE order_id = ?').get(orderId)?.shipped_quantity)).toBe(0);

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: quickPayload({ orderNo: 'TB-RESTART', items: [{ name: '重启后产品', quantity: 1, unitPriceCents: 1000, machineCostCents: 600, costConfirmed: true }], receipts: undefined }),
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.items[0].name).toBe('重启后产品');
    database.close();
  });

  it('快速单没有收款时可删除，有收款时受财务护栏保护', async () => {
    const { app, database } = await makeContext();
    const noReceipt = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload({ orderNo: 'TB-NO-RECEIPT', receipts: undefined }) });
    expect(noReceipt.statusCode).toBe(201);
    const noReceiptId = Number(noReceipt.json().data.id);
    const deleted = await app.inject({ method: 'DELETE', url: `/api/orders/${noReceiptId}` });
    expect(deleted.statusCode).toBe(200);

    const withReceipt = await app.inject({ method: 'POST', url: '/api/orders', payload: quickPayload({ orderNo: 'TB-WITH-RECEIPT' }) });
    const withReceiptId = Number(withReceipt.json().data.id);
    const blocked = await app.inject({ method: 'DELETE', url: `/api/orders/${withReceiptId}` });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error.message).toContain('收款');
    database.close();
  });

  it('普通订单仍进入待备货并生成箱唛', async () => {
    const { app, database } = await makeContext();
    const created = await app.inject({ method: 'POST', url: '/api/orders', payload: normalPayload() });
    expect(created.statusCode).toBe(201);
    expect(created.json().data).toMatchObject({ status: 'pending_stock', quick_order: 0 });
    const orderId = Number(created.json().data.id);
    expect(Number(database.prepare('SELECT COUNT(*) AS count FROM carton_labels WHERE order_id = ?').get(orderId)?.count)).toBeGreaterThan(0);
    database.close();
  });
});

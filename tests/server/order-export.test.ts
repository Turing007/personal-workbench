import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import * as XLSX from 'xlsx';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { DatabaseRepositories } from '../../src/server/db/repositories';
import { registerOrderRoutes } from '../../src/server/routes/orders';
import { CustomerRepository } from '../../src/server/db/customer-repository';
import { CustomerProductRepository } from '../../src/server/db/customer-product-repository';
import { FileStore } from '../../src/server/files/file-store';
import { ORDER_EXPORT_HEADERS } from '../../src/server/services/order-export';
import { quickCostLineToItemCosts, type QuickCostLine } from '../../src/shared/quick-order-cost';

const directories: string[] = [];
const apps: FastifyInstance[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  while (databases.length) databases.pop()!.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeContext() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-order-export-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  databases.push(database);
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

async function readExport(app: FastifyInstance, query = ''): Promise<unknown[][]> {
  const response = await app.inject({ method: 'GET', url: `/api/orders/export${query}` });
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toContain('spreadsheetml');
  const workbook = XLSX.read(Buffer.from(response.rawPayload), { type: 'buffer' });
  return XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' });
}

const quickLineOne: QuickCostLine = {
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

const quickLineTwo: QuickCostLine = {
  id: 'line-2',
  name: '第二行产品',
  quantity: 1,
  bareUnitCents: 5000,
  batteryUnitCents: null,
  batteryCount: 0,
  chargerUnitCents: null,
  chargerCount: 0,
  accessoryUnitCents: null,
  boxUnitCents: null,
  expressBagTotalCents: null,
  labelManualTotalCents: null,
};

function quickPayload(overrides: Record<string, unknown> = {}) {
  return {
    quick: true,
    orderNo: '3317225304037462058',
    orderedAt: '2026-12-02',
    customerName: '',
    recipientName: '',
    recipientInfo: '',
    shippingCents: 0,
    logisticsCostCents: 800,
    costConfirmed: true,
    amount: 150,
    amountCents: 15000,
    items: [{ name: '成本测试产品', quantity: 2, unitPriceCents: 0, ...quickCostLineToItemCosts(quickLineOne), costConfirmed: true }],
    receipts: [{ receivedAt: '2026-12-02', amountCents: 15000, paymentMethod: '线上收款' }],
    ...overrides,
  };
}

function normalPayload(overrides: Record<string, unknown> = {}) {
  return {
    orderNo: '',
    orderedAt: '2026-12-01',
    recipientName: '张三',
    recipientInfo: '深圳市宝安区',
    items: [{
      name: '普通订单产品',
      specification: '标准规格',
      packCount: 1,
      quantity: 3,
      unitPriceCents: 1000,
      machineCostCents: 1200,
      batteryCostCents: 300,
      batteryCount: 2,
      chargerCostCents: 250,
      packagingCostCents: 150,
      accessoryCostCents: 400,
      costConfirmed: true,
    }],
    ...overrides,
  };
}

describe('订单导出', () => {
  it('按 20 列表头导出快速单：逐项成本取自 quick_cost_json，发货运费只挂每单第一行', async () => {
    const { app } = await makeContext();
    const sheet = { version: 1 as const, lines: [quickLineOne, quickLineTwo], platformFeeCents: 500, payeeName: '李四' };
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: quickPayload({
        quickCostJson: JSON.stringify(sheet),
        items: [
          { name: quickLineOne.name, quantity: quickLineOne.quantity, unitPriceCents: 0, ...quickCostLineToItemCosts(quickLineOne), costConfirmed: true },
          { name: quickLineTwo.name, quantity: quickLineTwo.quantity, unitPriceCents: 0, ...quickCostLineToItemCosts(quickLineTwo), costConfirmed: true },
        ],
      }),
    });
    expect(created.statusCode).toBe(201);

    const rows = await readExport(app);
    expect(rows[0]).toEqual([...ORDER_EXPORT_HEADERS]);
    expect(rows).toHaveLength(3);
    // 第一行：裸机 30×2=60、电池 5×2×2=20、充电器 10×2×2=40、配件 2×2=4、纸盒 4×2=8、快递袋 3、标贴 1、发货渠道 快递、发货运费 8
    expect(rows[1]).toEqual([
      '2026-12-02', '3317225304037462058', '成本测试产品', 2,
      30, 60, 5, 2, 20, 10, 2, 40, 2, 4, 4, 8, 3, 1, '快递', 8,
    ]);
    // 第二行：没填的单价/总价留空（不写 0），发货运费为订单级费用只在第一行出现
    expect(rows[2]).toEqual([
      '2026-12-02', '3317225304037462058', '第二行产品', 1,
      50, 50, '', 0, '', '', 0, '', '', '', '', '', '', '', '快递', '',
    ]);
  });

  it('普通订单用订单行的单件成本字段导出，充电器按 1 件计，快递袋/标贴留空', async () => {
    const { app } = await makeContext();
    const created = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: normalPayload({ logisticsMethod: 'offline', logisticsCostCents: 1500 }),
    });
    expect(created.statusCode).toBe(201);

    const rows = await readExport(app);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual([
      '2026-12-01', String(created.json().data.order_no), '普通订单产品 标准规格', 3,
      12, 36, 3, 2, 18, 2.5, 1, 7.5, 4, 12, 1.5, 4.5, '', '', '线下物流', 15,
    ]);
  });

  it('导出沿用列表筛选：渠道、日期区间与关键词', async () => {
    const { app } = await makeContext();
    const quick = await app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: quickPayload({ orderNo: '1688-ONLINE-001', orderedAt: '2026-12-02', quickCostJson: JSON.stringify({ version: 1, lines: [quickLineOne], platformFeeCents: null, payeeName: '' }) }),
    });
    expect(quick.statusCode).toBe(201);
    const normal = await app.inject({ method: 'POST', url: '/api/orders', payload: normalPayload({ orderedAt: '2026-12-01', channel: 'offline' }) });
    expect(normal.statusCode).toBe(201);

    const online = await readExport(app, '?channel=online');
    expect(online).toHaveLength(2);
    expect(online[1][1]).toBe('1688-ONLINE-001');

    const offline = await readExport(app, '?channel=offline');
    expect(offline).toHaveLength(2);
    expect(String(offline[1][2])).toContain('普通订单产品');

    const byDate = await readExport(app, '?dateFrom=2026-12-02&dateTo=2026-12-02');
    expect(byDate).toHaveLength(2);

    const byKeyword = await readExport(app, `?q=${encodeURIComponent('普通订单产品')}`);
    expect(byKeyword).toHaveLength(2);
    expect(String(byKeyword[1][2])).toContain('普通订单产品');

    const badDate = await app.inject({ method: 'GET', url: '/api/orders/export?dateFrom=2026/12/01' });
    expect(badDate.statusCode).toBe(400);
  });
});

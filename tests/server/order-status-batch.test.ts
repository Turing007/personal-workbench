import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../src/server/app.js';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/server/db/connection.js';
import { migrateDatabase } from '../../src/server/db/migrate.js';
import { authInject, setupAdmin } from './helpers/auth.js';

const directories: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-order-status-batch-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  migrateDatabase(database);
  const app = await createApp({ database, filesDirectory: join(directory, 'files') });
  await setupAdmin(app);
  apps.push(app);
  return { database, app };
}

/** 用最小订单体建单，再把状态直接改到指定值，省掉一长串单步推进。 */
async function createOrderAt(app: FastifyInstance, database: DatabaseSync, status: string) {
  const created = await authInject(app, {
    method: 'POST',
    url: '/api/orders',
    payload: {
      orderNo: '',
      orderedAt: '2026-08-10T08:00:00.000Z',
      recipientName: '张三',
      recipientInfo: '深圳市宝安区',
      amount: 100,
      trackingNo: '',
      paymentNote: '',
      remark: '',
      items: [{
        name: '测试产品',
        sku: 'VT-0001',
        specification: '标准规格',
        packagingName: '彩盒包装',
        packCount: 10,
        quantity: 10,
      }],
    },
  });
  expect(created.statusCode).toBe(201);
  const orderId = Number(created.json().data.id);
  const orderNo = String(created.json().data.order_no);
  database.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, orderId);
  return { orderId, orderNo };
}

function statusOf(database: DatabaseSync, orderId: number): string {
  return String(database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId)?.status ?? '');
}

describe('订单批量状态推进', () => {
  it('一次请求把多单推进到同一目标状态', async () => {
    const { database, app } = await setup();
    const first = await createOrderAt(app, database, 'pending_stock');
    const second = await createOrderAt(app, database, 'pending_stock');

    const response = await authInject(app, {
      method: 'POST',
      url: '/api/orders/status/batch',
      payload: { items: [{ id: first.orderId, to: 'pending_packing' }, { id: second.orderId, to: 'pending_packing' }] },
    });

    expect(response.statusCode).toBe(200);
    const data = response.json().data;
    expect(data.updated).toBe(2);
    expect(data.unchanged).toBe(0);
    expect(data.items.map((item: { orderNo: string; to: string }) => [item.orderNo, item.to])).toEqual([
      [first.orderNo, 'pending_packing'],
      [second.orderNo, 'pending_packing'],
    ]);
    expect(statusOf(database, first.orderId)).toBe('pending_packing');
    expect(statusOf(database, second.orderId)).toBe('pending_packing');
    database.close();
  });

  it('批量里有一单不合法时整批回滚，合法的那单也不生效', async () => {
    const { database, app } = await setup();
    const movable = await createOrderAt(app, database, 'pending_stock');
    const stuck = await createOrderAt(app, database, 'label_pending');

    const response = await authInject(app, {
      method: 'POST',
      url: '/api/orders/status/batch',
      payload: {
        ids: [movable.orderId, stuck.orderId],
        to: 'pending_packing',
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('ORDER_STATUS_BATCH_CONFLICT');
    // 失败提示里要说清是哪一单、为什么没过。
    expect(response.json().error.message).toContain(stuck.orderNo);
    expect(response.json().error.message).toContain('全部未生效');
    expect(statusOf(database, movable.orderId)).toBe('pending_stock');
    expect(statusOf(database, stuck.orderId)).toBe('label_pending');
    database.close();
  });

  it('订单不存在时同样整批回滚', async () => {
    const { database, app } = await setup();
    const order = await createOrderAt(app, database, 'pending_stock');

    const response = await authInject(app, {
      method: 'POST',
      url: '/api/orders/status/batch',
      payload: { items: [{ id: order.orderId, to: 'pending_packing' }, { id: 999_999, to: 'pending_packing' }] },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain('订单不存在');
    expect(statusOf(database, order.orderId)).toBe('pending_stock');
    database.close();
  });

  it('重复提交同一批不算失败，第二次全部记为已在目标状态', async () => {
    const { database, app } = await setup();
    const first = await createOrderAt(app, database, 'pending_stock');
    const second = await createOrderAt(app, database, 'pending_stock');
    const payload = { ids: [first.orderId, second.orderId], to: 'pending_packing' };

    const initial = await authInject(app, { method: 'POST', url: '/api/orders/status/batch', payload });
    expect(initial.statusCode).toBe(200);

    const repeated = await authInject(app, { method: 'POST', url: '/api/orders/status/batch', payload });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().data.updated).toBe(0);
    expect(repeated.json().data.unchanged).toBe(2);
    expect(statusOf(database, first.orderId)).toBe('pending_packing');
    expect(statusOf(database, second.orderId)).toBe('pending_packing');
    database.close();
  });

  it('一个请求里可以按顺序推进多步（确认备货 → 待打包 → 待发货）', async () => {
    const { database, app } = await setup();
    const order = await createOrderAt(app, database, 'pending_stock');

    const response = await authInject(app, {
      method: 'POST',
      url: '/api/orders/status/batch',
      payload: { items: [{ id: order.orderId, to: ['pending_packing', 'ship_pending'] }] },
    });

    expect(response.statusCode).toBe(200);
    expect(statusOf(database, order.orderId)).toBe('ship_pending');
    expect(response.json().data.items[0].applied).toEqual(['pending_packing', 'ship_pending']);
    database.close();
  });

  it('单订单接口保持可用，且请求体不合法时立刻 400', async () => {
    const { database, app } = await setup();
    const order = await createOrderAt(app, database, 'pending_stock');

    const single = await authInject(app, {
      method: 'POST',
      url: `/api/orders/${order.orderId}/status`,
      payload: { to: 'pending_packing' },
    });
    expect(single.statusCode).toBe(200);
    expect(single.json().data.status).toBe('pending_packing');

    const empty = await authInject(app, { method: 'POST', url: '/api/orders/status/batch', payload: { items: [] } });
    expect(empty.statusCode).toBe(400);
    const duplicated = await authInject(app, {
      method: 'POST',
      url: '/api/orders/status/batch',
      payload: { ids: [order.orderId, order.orderId], to: 'pending_packing' },
    });
    expect(duplicated.statusCode).toBe(400);
    database.close();
  });
});
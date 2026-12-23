import type { FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { OrderSplitMergeService } from '../../src/server/services/order-split-merge-service';
import { authInject, setupAdmin } from './helpers/auth';

const contexts: Array<{ app: FastifyInstance; database: DatabaseSync }> = [];

afterEach(async () => {
  while (contexts.length) {
    const context = contexts.pop()!;
    await context.app.close();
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

function freshDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  return database;
}

/** 直接造一张未关联系统产品的 1688 平台单，模拟已下架商品拉进待备货。 */
function seedPlatformOrder(
  database: DatabaseSync,
  no: string,
  options: { specification?: string; remark?: string; quantity?: number; name?: string } = {},
): { orderId: number; itemId: number } {
  const quantity = options.quantity ?? 2;
  const order = createRepositories(database).createOrder({
    orderNo: `P-${no}`,
    orderedAt: '2026-12-10T08:00:00.000Z',
    customerName: '平台客户',
    recipientName: '平台收件人',
    recipientInfo: '平台地址',
    amountCents: quantity * 5000,
    channel: 'offline',
    paymentPolicy: 'before_ship',
    items: [{
      name: options.name ?? '平台未关联配件',
      specification: options.specification ?? '牧田脚',
      remark: options.remark ?? '1688原规格M1',
      quantity,
      packCount: 1,
      unitPriceCents: 5000,
      amountCents: quantity * 5000,
      platformProductId: `GONE-${no}`,
      platformSpecId: `SPEC-${no}`,
      needsStock: true,
    }],
    platform: '1688',
    platformOrderNo: `P-${no}`,
    platformStatus: 'waitsellersend',
  });
  const orderId = Number((order as unknown as { id: number }).id);
  const itemId = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as { id: number }).id);
  return { orderId, itemId };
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
  expect(product.statusCode, product.body).toBe(201);
  return Number(product.json().data.id);
}

async function preparation(app: FastifyInstance) {
  const list = await authInject(app, { method: 'GET', url: '/api/stock/preparation' });
  expect(list.statusCode).toBe(200);
  return list.json().data;
}

function orderStatus(database: DatabaseSync, orderId: number): string {
  return String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status?: unknown } | undefined)?.status ?? '');
}

function itemConfirmed(database: DatabaseSync, itemId: number): number {
  return Number((database.prepare('SELECT stock_confirmed_quantity FROM order_items WHERE id = ?').get(itemId) as { stock_confirmed_quantity?: unknown } | undefined)?.stock_confirmed_quantity ?? 0);
}

describe('备货表临时供应商归属', () => {
  it('未关联平台行可新建临时供应商，按报供规格确认并撤销', async () => {
    const { app, database } = await testApp();
    const { orderId, itemId } = seedPlatformOrder(database, 'T1');

    const before = await preparation(app);
    expect(before.groups.map((group: { kind: string; title: string }) => [group.kind, group.title])).toEqual([['unlinked', '未关联产品']]);
    expect(before.groups[0].items[0]).toMatchObject({
      platform: true,
      displayName: '平台未关联配件',
      quantity: 2,
      specs: [{ specification: '牧田脚', quantity: 2, suggestedSpecification: '1688原规格M1' }],
    });

    const suppliersBefore = await authInject(app, { method: 'GET', url: '/api/stock/suppliers' });
    expect(suppliersBefore.statusCode).toBe(200);
    expect(suppliersBefore.json().data).toEqual([]);

    const assigned = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-supplier',
      payload: {
        orderItemIds: [itemId],
        supplier: '临时新供应商',
        productName: '报供手电钻',
        specifications: [{ from: '牧田脚', to: '1688原规格M1' }],
      },
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect(assigned.json().data).toEqual({ updated: 1, supplier: '临时新供应商', productName: '报供手电钻' });

    const suppliersAfter = await authInject(app, { method: 'GET', url: '/api/stock/suppliers' });
    expect(suppliersAfter.json().data).toContain('临时新供应商');
    // 只是订单行上的临时归属，不新建系统产品。
    expect(Number((database.prepare('SELECT COUNT(*) AS n FROM products').get() as { n: number }).n)).toBe(0);

    const after = await preparation(app);
    expect(after.groups.map((group: { kind: string; title: string }) => [group.kind, group.title])).toEqual([['supplier', '临时新供应商']]);
    expect(after.supplierCount).toBe(1);
    expect(after.groups[0].items[0]).toMatchObject({
      displayName: '报供手电钻',
      quantity: 2,
      manual: true,
      specs: [{ specification: '1688原规格M1', quantity: 2 }],
    });

    const partial = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-confirm',
      payload: { date: 'all', supplier: '临时新供应商', displayName: '报供手电钻', specification: '1688原规格M1', quantity: 1 },
    });
    expect(partial.statusCode, partial.body).toBe(201);
    expect(partial.json().data.pendingOrderIds).toEqual([orderId]);
    expect(partial.json().data.advancedOrderIds).toEqual([]);
    expect(orderStatus(database, orderId)).toBe('pending_stock');
    expect(itemConfirmed(database, itemId)).toBe(1);

    const recordId = Number(partial.json().data.confirmation.id);
    const undone = await authInject(app, { method: 'POST', url: `/api/stock/confirmations/${recordId}/undo` });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(itemConfirmed(database, itemId)).toBe(0);

    const remaining = await preparation(app);
    expect(remaining.groups[0].items[0]).toMatchObject({ quantity: 2, specs: [{ specification: '1688原规格M1', quantity: 2 }] });

    const whole = await authInject(app, {
      method: 'POST',
      url: '/api/stock/confirmations',
      payload: { date: 'all', supplier: '临时新供应商' },
    });
    expect(whole.statusCode, whole.body).toBe(201);
    expect(whole.json().data.advancedOrderIds).toEqual([orderId]);
    expect(orderStatus(database, orderId)).toBe('pending_packing');
    expect(itemConfirmed(database, itemId)).toBe(2);
  });

  it('配件行指定供应商后离开配件卡片；改名、解除归属各自只作用于订单行', async () => {
    const { app, database } = await testApp();
    await createProduct(app, '棘轮扳手', '甲供');
    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'SO-ACC-M1',
        orderedAt: '2026-12-10',
        channel: 'offline',
        paymentPolicy: 'before_ship',
        recipientName: '张三',
        recipientInfo: '',
        amount: 0,
        trackingNo: '',
        paymentNote: '',
        remark: '',
        items: [
          { name: '棘轮扳手', specification: '牧田脚', packCount: 1, quantity: 2, unitPriceCents: 1000 },
          { name: '螺丝包', specification: '', packCount: 1, quantity: 3, unitPriceCents: 100, isAccessory: true, needsStock: true },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const orderId = Number(created.json().data.id);
    // 第一行挂上系统产品，第二行保持无产品、配件标记。
    const productId = Number((database.prepare("SELECT id FROM products WHERE name = '棘轮扳手'").get() as { id: number }).id);
    const itemRows = created.json().data.items as Array<Record<string, unknown>>;
    const mainItemId = Number(itemRows.find((row) => row.name === '棘轮扳手')!.id);
    const accessoryItemId = Number(itemRows.find((row) => row.name === '螺丝包')!.id);
    database.prepare('UPDATE order_items SET product_id = ? WHERE id = ?').run(productId, mainItemId);

    const before = await preparation(app);
    expect(before.groups.map((group: { kind: string; title: string }) => [group.kind, group.title])).toEqual([
      ['supplier', '甲供'],
      ['accessory', '配件'],
    ]);

    const assigned = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-supplier',
      payload: {
        orderItemIds: [accessoryItemId],
        supplier: '配件新供',
        productName: '大号螺丝包',
        specifications: [{ from: '', to: 'M6' }],
      },
    });
    expect(assigned.statusCode, assigned.body).toBe(200);

    const afterAssign = await preparation(app);
    expect(afterAssign.groups).toHaveLength(2);
    expect(afterAssign.groups.map((group: { kind: string; title: string }) => [group.kind, group.title])).toEqual(
      expect.arrayContaining([['supplier', '甲供'], ['supplier', '配件新供']]),
    );
    expect(afterAssign.supplierCount).toBe(2);
    const manualGroup = afterAssign.groups.find((group: { title: string }) => group.title === '配件新供');
    expect(manualGroup.items[0]).toMatchObject({
      displayName: '大号螺丝包',
      quantity: 3,
      manual: true,
      specs: [{ specification: 'M6', quantity: 3 }],
    });

    const renamed = await authInject(app, {
      method: 'PUT',
      url: '/api/stock/item-name',
      payload: { date: 'all', supplier: '配件新供', oldName: '大号螺丝包', newName: '加长螺丝包' },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().data).toMatchObject({ orderItems: 1, customerProducts: 0, products: 0 });
    const stockRow = database.prepare('SELECT stock_supplier_product_name FROM order_items WHERE id = ?').get(accessoryItemId) as { stock_supplier_product_name: string };
    expect(stockRow.stock_supplier_product_name).toBe('加长螺丝包');
    const productRow = database.prepare('SELECT supplier_product_name FROM products WHERE id = ?').get(productId) as { supplier_product_name: string };
    expect(productRow.supplier_product_name).toBe('');

    const afterRename = await preparation(app);
    expect(afterRename.groups.find((group: { title: string }) => group.title === '配件新供').items[0].displayName).toBe('加长螺丝包');

    const cleared = await authInject(app, {
      method: 'DELETE',
      url: '/api/stock/item-supplier',
      payload: { orderItemIds: [accessoryItemId] },
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().data).toEqual({ updated: 1 });

    const afterClear = await preparation(app);
    expect(afterClear.groups.map((group: { kind: string; title: string }) => [group.kind, group.title])).toEqual([
      ['supplier', '甲供'],
      ['accessory', '配件'],
    ]);
    expect(afterClear.groups[1].items[0]).toMatchObject({
      displayName: '螺丝包',
      quantity: 3,
      specs: [{ specification: '', quantity: 3 }],
    });
    expect(afterClear.groups[1].items[0].manual).toBeFalsy();

    // 解除后可以重新归属并直接整组确认配件，主机未备齐时订单仍留在待备货。
    const reassigned = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-supplier',
      payload: { orderItemIds: [accessoryItemId], supplier: '配件二供', productName: '螺丝包二', specifications: [{ from: '', to: 'M8' }] },
    });
    expect(reassigned.statusCode, reassigned.body).toBe(200);
    const confirmed = await authInject(app, {
      method: 'POST',
      url: '/api/stock/confirmations',
      payload: { date: 'all', supplier: '配件二供' },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    expect(confirmed.json().data.advancedOrderIds).toEqual([]);
    expect(orderStatus(database, orderId)).toBe('pending_stock');
    expect(itemConfirmed(database, accessoryItemId)).toBe(3);
  });

  it('已关联系统产品的普通行不能临时指定供应商；保留分组名和非法参数被拒绝', async () => {
    const { app, database } = await testApp();
    const productId = await createProduct(app, '系统电钻', '甲供');
    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'SO-LINK-M1',
        orderedAt: '2026-12-10',
        channel: 'offline',
        recipientName: '张三',
        recipientInfo: '',
        amount: 0,
        trackingNo: '',
        paymentNote: '',
        remark: '',
        items: [{ productId, name: '系统电钻', specification: '标准', packCount: 1, quantity: 1, unitPriceCents: 1000 }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const linkedItemId = Number(created.json().data.items[0].id);

    const rejectLinked = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-supplier',
      payload: { orderItemIds: [linkedItemId], supplier: '新供', productName: '报供名' },
    });
    expect(rejectLinked.statusCode).toBe(409);
    expect(rejectLinked.json().error?.code ?? rejectLinked.json().code).toBe('ITEM_NOT_ASSIGNABLE');

    const { itemId } = seedPlatformOrder(database, 'T2');
    for (const reserved of ['配件', '未关联产品', '未填供应商']) {
      const response = await authInject(app, {
        method: 'POST',
        url: '/api/stock/item-supplier',
        payload: { orderItemIds: [itemId], supplier: reserved, productName: '报供名' },
      });
      expect(response.statusCode, response.body).toBe(400);
    }

    const empty = await authInject(app, {
      method: 'POST',
      url: '/api/stock/item-supplier',
      payload: { orderItemIds: [], supplier: '新供', productName: '报供名' },
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe('备货临时供应商字段随订单编辑/拆分/合并保留', () => {
  it('编辑订单同产品行保留归属；换规格清空；拆分和合并把归属带入新行', () => {
    const database = freshDatabase();
    try {
      const repositories = createRepositories(database);
      const baseInput = {
        orderedAt: '2026-12-10T08:00:00.000Z',
        customerName: '客户甲',
        recipientName: '张三',
        recipientInfo: '深圳',
        channel: 'offline',
        paymentPolicy: 'before_ship',
      };
      const first = repositories.createOrder({
        ...baseInput,
        orderNo: 'M-1',
        amountCents: 10000,
        items: [{
          name: '报供前手电钻',
          specification: '牧田脚',
          quantity: 4,
          packCount: 1,
          unitPriceCents: 2500,
          amountCents: 10000,
          stockSupplier: '临时供A',
          stockSupplierProductName: '报供手电钻A',
          stockSupplierSpec: '1688规格A',
        }],
      }) as unknown as { id: number; items: Array<Record<string, unknown>> };
      const orderId = Number(first.id);
      const firstItem = first.items[0];
      expect(firstItem).toMatchObject({
        stock_supplier: '临时供A',
        stock_supplier_product_name: '报供手电钻A',
        stock_supplier_spec: '1688规格A',
      });

      // 编辑订单不传归属字段：同位置同产品行保留。
      repositories.updateOrder(orderId, {
        ...baseInput,
        orderNo: 'M-1',
        amountCents: 7500,
        items: [{
          name: '报供前手电钻',
          specification: '牧田脚',
          quantity: 3,
          packCount: 1,
          unitPriceCents: 2500,
          amountCents: 7500,
        }],
      });
      const kept = (repositories.getOrderDetail(orderId) as unknown as { items: Array<Record<string, unknown>> }).items[0];
      expect(kept).toMatchObject({
        quantity: 3,
        stock_supplier: '临时供A',
        stock_supplier_product_name: '报供手电钻A',
        stock_supplier_spec: '1688规格A',
      });

      // 改了规格视为换了产品行，旧归属不沿用。
      repositories.updateOrder(orderId, {
        ...baseInput,
        orderNo: 'M-1',
        amountCents: 7500,
        items: [{
          name: '报供前手电钻',
          specification: '大艺脚',
          quantity: 3,
          packCount: 1,
          unitPriceCents: 2500,
          amountCents: 7500,
        }],
      });
      const cleared = (repositories.getOrderDetail(orderId) as unknown as { items: Array<Record<string, unknown>> }).items[0];
      expect(cleared).toMatchObject({ stock_supplier: '', stock_supplier_product_name: '', stock_supplier_spec: '' });

      // 两张各有临时归属的订单合并，主单保留两行各自的归属。
      const second = repositories.createOrder({
        ...baseInput,
        orderNo: 'M-2',
        amountCents: 2000,
        items: [{
          name: '报供前扳手',
          specification: '标准',
          quantity: 2,
          packCount: 1,
          unitPriceCents: 1000,
          amountCents: 2000,
          stockSupplier: '临时供B',
          stockSupplierProductName: '报供扳手B',
          stockSupplierSpec: '1688规格B',
        }],
      }) as unknown as { id: number };
      const manualOrder = repositories.createOrder({
        ...baseInput,
        orderNo: 'M-3',
        amountCents: 4000,
        items: [{
          name: '报供前钳子',
          specification: '标准',
          quantity: 4,
          packCount: 1,
          unitPriceCents: 1000,
          amountCents: 4000,
          stockSupplier: '临时供C',
          stockSupplierProductName: '报供钳子C',
          stockSupplierSpec: '1688规格C',
        }],
      }) as unknown as { id: number };
      const service = new OrderSplitMergeService({ repositories });
      const merged = service.merge([Number(second.id), Number(manualOrder.id)], Number(second.id)) as unknown as { items: Array<Record<string, unknown>> };
      expect(merged.items.map((item) => [item.stock_supplier, item.stock_supplier_product_name, item.stock_supplier_spec])).toEqual([
        ['临时供B', '报供扳手B', '1688规格B'],
        ['临时供C', '报供钳子C', '1688规格C'],
      ]);

      // 拆出子单，子单产品行同样带上原行的临时归属。
      const mergedOrderId = Number(second.id);
      const itemB = merged.items.find((item) => item.name === '报供前扳手')!;
      const itemC = merged.items.find((item) => item.name === '报供前钳子')!;
      const split = service.split(mergedOrderId, [
        { items: [{ orderItemId: Number(itemB.id), quantity: 2 }] },
        { items: [{ orderItemId: Number(itemC.id), quantity: 4 }] },
      ]) as unknown as { splitOrders: Array<{ items: Array<Record<string, unknown>> }> };
      expect(split.splitOrders.map((order) => order.items[0]).map((item) => [
        item.stock_supplier,
        item.stock_supplier_product_name,
        item.stock_supplier_spec,
      ])).toEqual([
        ['临时供B', '报供扳手B', '1688规格B'],
        ['临时供C', '报供钳子C', '1688规格C'],
      ]);
    } finally {
      database.close();
    }
  });
});

import type { FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { ProductComponentRepository } from '../../src/server/db/product-component-repository';
import { authInject, setupAdmin } from './helpers/auth';

const contexts: Array<{ app: FastifyInstance; database: DatabaseSync }> = [];

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
    await ctx.app.close();
    ctx.database.close();
  }
});

async function testApp() {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  const app = await createApp({ database });
  await setupAdmin(app);
  contexts.push({ app, database });
  return { app, database };
}

async function createProduct(app: FastifyInstance, name: string, supplier: string, sku: string, extra: Record<string, unknown> = {}) {
  const response = await authInject(app, {
    method: 'POST',
    url: '/api/products',
    payload: {
      name, sku, supplier, specification: '', status: 'active',
      packaging: [{ name: '彩盒', packCount: 4 }],
      ...extra,
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  return Number(response.json().data.id);
}

async function createCustomer(app: FastifyInstance, name: string) {
  const r = await authInject(app, { method: 'POST', url: '/api/customers', payload: { name, contactName: name, phone: '13800000000', settlementType: 'personal' } });
  expect(r.statusCode, r.body).toBe(201);
  return Number(r.json().data.id);
}

describe('套装组成（BOM）与备货展开', () => {
  it('系统产品与加载回读组成；客户产品自有组成优先，为空回退系统产品组成', async () => {
    const { app, database } = await testApp();
    const battId = await createProduct(app, '电池-15节', '袁军', 'B-15');
    const chgId = await createProduct(app, '小线充', '袁军', 'C-1');
    const hostId = await createProduct(app, '吸尘器-F款', '超科', 'H-1', {
      components: [
        { name: '电池-15节1500', specification: '3mos 小板', quantityPerUnit: 2, systemProductId: battId },
        { name: '小线充', specification: '欧规', quantityPerUnit: 1, systemProductId: chgId },
      ],
    });
    const list = await authInject(app, { method: 'GET', url: '/api/products' });
    const host = (list.json().data.items ?? list.json().data).find((p: { id: number }) => Number(p.id) === hostId);
    expect(host.components).toHaveLength(2);
    expect(host.components[0]).toMatchObject({ name: '电池-15节1500', quantityPerUnit: 2, systemProductId: battId, supplier: '袁军' });

    const customerId = await createCustomer(app, '科铂特工具');
    // 客户产品关联系统产品，不单独配组成 -> effectiveComponents 用系统产品的
    const cpNoOwn = await authInject(app, {
      method: 'POST', url: '/api/customers/' + customerId + '/products/from-library',
      payload: { systemProductId: hostId, name: '无刷吸尘器两电一充', specification: '牧田脚', finalPriceCents: 18000, packCount: 4, packaging: [{ name: '彩盒', packCount: 4 }] },
    });
    expect(cpNoOwn.statusCode, cpNoOwn.body).toBe(201);
    const cpA = cpNoOwn.json().data;
    expect(cpA.components).toHaveLength(0);
    expect(cpA.effectiveComponents).toHaveLength(2);

    // 更新客户产品加自己的组成
    const ownComp = [{ name: '电池-15节1500', specification: '3mos 小板', quantityPerUnit: 2, systemProductId: battId }];
    const upd = await authInject(app, { method: 'PUT', url: '/api/customer-products/' + cpA.id, payload: { ...cpA, components: ownComp } });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(upd.json().data.components).toHaveLength(1);
    expect(upd.json().data.effectiveComponents).toHaveLength(1);

    const compRepo = new ProductComponentRepository(database);
    expect(compRepo.effectiveForCustomerProduct(cpA.id)).toHaveLength(1);
  });

  it('套装主行 + 展开组件行：金额/成本只算主行，箱唛并箱不占箱号，备货按供应商拆分确认后整单推进', async () => {
    const { app, database } = await testApp();
    const battId = await createProduct(app, '电池-15节', '袁军', 'B-15');
    const chgId = await createProduct(app, '充电器', '袁军', 'C-1');
    const hostId = await createProduct(app, '吸尘器-F款（无刷）', '超科', 'H-1');
    const groupKey = 'bg-test-1';
    // 模拟客户产品「两电一充」+ 额外 1 块电池：电池组件行 3 件、充电器组件行 1 件，单价 0
    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'SO-BUNDLE-1', orderedAt: '2026-12-25', channel: 'offline', logisticsMethod: 'offline',
        customerName: '科铂特工具', recipientName: '张三', recipientInfo: '深圳', status: 'pending_stock',
        items: [
          { productId: hostId, name: '无刷吸尘器+15节1500 两电一充 欧规', specification: '牧田脚', quantity: 1, packCount: 4, unitPriceCents: 18000, machineCostCents: 9500, batteryCostCents: 3000, batteryCount: 2, chargerCostCents: 230, costConfirmed: true, bundleGroupKey: groupKey },
          { productId: battId, name: '电池-15节1500', specification: '3mos 小板', quantity: 3, packCount: 1, unitPriceCents: 0, bundleGroupKey: groupKey, bundlePerUnit: 2 },
          { productId: chgId, name: '充电器', specification: '欧规', quantity: 1, packCount: 1, unitPriceCents: 0, bundleGroupKey: groupKey, bundlePerUnit: 1 },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const order = created.json().data;
    expect(order.items).toHaveLength(3);
    expect(Number(order.amount_cents)).toBe(18000);
    // 组件行被服务端强制 0 成本、已核对、随主机配件、component 标志
    const comps = database.prepare('SELECT * FROM order_items WHERE order_id = ? AND bundle_per_unit > 0 ORDER BY sort_order').all(order.id) as Array<Record<string, unknown>>;
    expect(comps).toHaveLength(2);
    expect(comps.every((c) => Number(c.unit_price_cents) === 0 && Number(c.machine_cost_cents) === 0 && Number(c.cost_confirmed) === 1 && Number(c.is_accessory) === 1)).toBe(true);

    // 箱唛：1 张箱唛，主产品 1 行 + 附加组件 2 行；不占箱数
    const labels = database.prepare('SELECT * FROM carton_labels WHERE order_id = ?').all(order.id);
    expect(labels).toHaveLength(1);
    const labelItems = database.prepare('SELECT name, total_count, box_count FROM carton_label_items cli JOIN carton_labels cl ON cl.id = cli.carton_label_id WHERE cl.order_id = ?').all(order.id);
    expect(labelItems).toHaveLength(3);

    // 备货表：超科有主机，袁军有 3 块电池和 1 个充电器（组件按组件供应商归组）
    const prepRes = await authInject(app, { method: 'GET', url: '/api/stock/preparation?date=all' });
    const prep = prepRes.json().data;
    const titles = prep.groups.map((g: { title: string }) => g.title);
    expect(titles).toContain('超科');
    expect(titles).toContain('袁军');
    const yuanjun = prep.groups.find((g: { title: string }) => g.title === '袁军');
    expect(yuanjun.items.find((i: { displayName: string }) => i.displayName === '电池-15节').specs[0]).toMatchObject({ specification: '3mos 小板', quantity: 3 });

    // 超科先备完主机：整单还没齐（电池充电器未备），停在待备货
    const c1 = await authInject(app, { method: 'POST', url: '/api/stock/item-confirm', payload: { date: 'all', supplier: '超科', displayName: '吸尘器-F款（无刷）', specification: '牧田脚', quantity: 1 } });
    expect(c1.statusCode, c1.body).toBe(201);
    expect(c1.json().data.advancedOrderIds).toEqual([]);
    expect(String((database.prepare('SELECT status FROM orders WHERE id = ?').get(order.id) as { status: string }).status)).toBe('pending_stock');

    // 袁军备完电池 3 块 + 充电器 1 个：整单备齐，推进到 pending_packing（线下物流）
    const c2 = await authInject(app, { method: 'POST', url: '/api/stock/item-confirm', payload: { date: 'all', supplier: '袁军', displayName: '电池-15节', specification: '3mos 小板', quantity: 3 } });
    expect(c2.statusCode, c2.body).toBe(201);
    const c3 = await authInject(app, { method: 'POST', url: '/api/stock/item-confirm', payload: { date: 'all', supplier: '袁军', displayName: '充电器', specification: '欧规', quantity: 1 } });
    expect(c3.statusCode, c3.body).toBe(201);
    expect(c3.json().data.advancedOrderIds).toEqual([order.id]);
    expect(String((database.prepare('SELECT status FROM orders WHERE id = ?').get(order.id) as { status: string }).status)).toBe('pending_packing');
  });

  it('发货箱数不重复算组件行：随主机组件只随主箱发，发货总箱数等于箱唛张数', async () => {
    const { app, database } = await testApp();
    const battId = await createProduct(app, '电池-15节', '袁军', 'B-15');
    const hostId = await createProduct(app, '吸尘器', '超科', 'H-1');
    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'SO-BUNDLE-SHIP', orderedAt: '2026-12-25', channel: 'offline', logisticsMethod: 'offline', paymentPolicy: 'credit',
        customerName: '科铂特工具', recipientName: '张三', recipientInfo: '深圳',
        items: [
          { productId: hostId, name: '吸尘器套装', quantity: 1, packCount: 4, unitPriceCents: 18000, costConfirmed: true, bundleGroupKey: 'g1' },
          { productId: battId, name: '电池-15节', specification: '3mos', quantity: 3, packCount: 1, unitPriceCents: 0, bundleGroupKey: 'g1', bundlePerUnit: 2 },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const orderId = Number(created.json().data.id);
    database.prepare("UPDATE orders SET status = 'shipping' WHERE id = ?").run(orderId);
    const items = database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY sort_order').all(orderId) as Array<{ id: number }>;
    const { createRepositories } = await import('../../src/server/db/repositories');
    const q = database.prepare('SELECT quantity FROM order_items WHERE id = ?');
    createRepositories(database).confirmPartialShipments([{ orderId, trackingNo: 'SF001', items: items.map((i) => ({ orderItemId: i.id, quantity: (q.get(i.id) as { quantity: number }).quantity })) }]);
    const shipItems = database.prepare('SELECT name, boxes FROM shipment_items').all() as Array<{ name: string; boxes: number }>;
    expect(shipItems.reduce((s, i) => s + i.boxes, 0)).toBe(1);
    expect(String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string }).status)).toBe('shipped');
  });
});

describe('平台订单手动补关联 SKU 保护', () => {
  it('linkOrderItem 不覆盖同一链接下其它已关联到不同系统产品的规格', async () => {
    const { database } = await testApp();
    const pA = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统水枪', 'G-1', 'active', 't', 't')").run().lastInsertRowid);
    const pB = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统马刀锯', 'M-1', 'active', 't', 't')").run().lastInsertRowid);
    // 同链接 GONE-SET 下已有 SPEC-B 关联到 pB（马刀锯），SPEC-A 未关联
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, system_product_id, created_at, updated_at) VALUES ('GONE-SET', 'SPEC-B', '马刀锯', ?, 't', 't')").run(pB);
    const order = await (async () => {
      const { createRepositories } = await import('../../src/server/db/repositories');
      return createRepositories(database).createOrder({
        orderNo: '1688-MULTI-1', orderedAt: '2026-12-25', customerName: '测试', amountCents: 100,
        channel: 'online', paymentPolicy: 'before_ship',
        items: [{ name: '水枪', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100, platformProductId: 'GONE-SET', platformSpecId: 'SPEC-A' }],
        platform: '1688', platformOrderNo: '1688-MULTI-1', platformStatus: 'waitsellersend',
      });
    })();
    const orderId = Number((order as { id: number }).id);
    const itemId = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as { id: number }).id);
    const { Platform1688SyncService } = await import('../../src/server/services/1688-sync-service');
    void Platform1688SyncService;
    // 直接用 1688-sync 的 repository 逻辑等价模拟 linkOrderItem 事务：ensureSkuForLink + linkProductToSystemIfUnassigned
    const { PlatformSyncRepository } = await import('../../src/server/db/platform-sync-repository');
    const repo = new PlatformSyncRepository(database);
    repo.ensureSkuForLink('GONE-SET', 'SPEC-A', '水枪', '', pA);
    repo.linkProductToSystemIfUnassigned('GONE-SET', pA);
    const rows = database.prepare("SELECT spec_id, system_product_id FROM platform_product_skus WHERE product_id = 'GONE-SET' ORDER BY spec_id").all() as Array<{ spec_id: string; system_product_id: number }>;
    expect(rows).toEqual([
      { spec_id: 'SPEC-A', system_product_id: pA },
      { spec_id: 'SPEC-B', system_product_id: pB },
    ]);
    expect(itemId).toBeGreaterThan(0);
  });
});

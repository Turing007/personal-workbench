import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { SettingsRepository } from '../../src/server/db/settings-repository';
import { StockRepository } from '../../src/server/db/stock-repository';
import { Platform1688SyncService, type PlatformOrderSource } from '../../src/server/services/1688-sync-service';
import { OrderService } from '../../src/server/services/order-service';
import { normalizeOrder, normalizeProductSkus, Platform1688Client, sign1688 } from '../../src/server/services/platform-1688-client';
import { maskSecret, type PlatformOrder } from '../../src/shared/platform-orders';
import { createApp } from '../../src/server/app';
import { authInject, setupAdmin } from './helpers/auth';
import type { FastifyInstance } from 'fastify';

const databases: DatabaseSync[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  while (databases.length) databases.pop()!.close();
});

function freshDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  return database;
}

function shanghaiToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function sampleOrder(overrides: Partial<PlatformOrder> = {}): PlatformOrder {
  return {
    platform: '1688',
    platformOrderNo: 'P1001',
    orderedAt: shanghaiToday(),
    buyerMemberId: 'UID_A',
    buyerName: 'w*',
    recipientName: '张三',
    recipientPhone: '13800000000',
    recipientAddress: '浙江省 金华市 义乌市 某路 1 号',
    amountCents: 12345,
    shippingCents: 500,
    platformFeeCents: 300,
    platformStatus: 'waitsellersend',
    trackingNo: '',
    remark: '一台，老板改价，谢谢',
    items: [{ name: '电锤', sku: '', specification: '21V', quantity: 2, unitPriceCents: 6000, amountCents: 12000, productId: '9001', specId: 'SPEC-1', imageUrl: '' }],
    ...overrides,
  };
}

function mockSource(orders: PlatformOrder[]): PlatformOrderSource {
  return {
    async listOrders() {
      return { orders, total: orders.length };
    },
    async getLogistics() {
      return '';
    },
    async listProducts() {
      return { skus: [], total: 0 };
    },
  };
}

function buildService(database: DatabaseSync, source: PlatformOrderSource) {
  const settingsRepository = new SettingsRepository(database);
  settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
  return new Platform1688SyncService({
    database,
    repositories: createRepositories(database),
    settingsRepository,
    sourceFactory: () => source,
  });
}

describe('sign1688 / normalizeOrder', () => {
  it('商品列表展开保留首图（mainImageUrl）与规格图', () => {
    const skus = normalizeProductSkus({
      productID: 9001,
      subject: '电锤',
      status: 'published',
      image: { images: ['/img/ibank/main.jpg'] },
      skuInfos: [
        { specId: 'S1', skuId: '1', price: 9, attributes: [{ attributeValue: '裸机', skuImageUrl: '/img/ibank/sku1.jpg' }] },
        { specId: 'S2', skuId: '2', price: 11, attributes: [{ attributeValue: '组合' }] },
      ],
    });
    expect(skus[0].mainImageUrl).toBe('https://cbu01.alicdn.com/img/ibank/main.jpg');
    expect(skus[0].imageUrl).toBe('https://cbu01.alicdn.com/img/ibank/sku1.jpg');
    expect(skus[1].imageUrl).toBe('https://cbu01.alicdn.com/img/ibank/main.jpg');
  });
  it('签名符合官方 HMAC-SHA1 向量', () => {
    expect(sign1688('param2/1/system/currentTime/1000000', { b: '2', a: '1' }, 'test123'))
      .toBe('33E54F4F7B989E3E0E912D3FBD2F1A03CA7CCE88');
    const a = sign1688('param2/1/x/y/1', { b: '2', a: '1' }, 's');
    expect(a).toBe(sign1688('param2/1/x/y/1', { a: '1', b: '2' }, 's'));
    expect(a).toBe(a.toUpperCase());
    expect(a).not.toBe(sign1688('param2/1/x/y/1', { a: '1', b: '2' }, 'other'));
  });

  it('归一化真实报文（idOfStr/紧凑时间/buyerOpenUid/remark/specId/原图）', () => {
    const order = normalizeOrder({
      baseInfo: {
        id: 5127910704094025000, idOfStr: '5127910704094024934',
        createTime: '20261209174259000+0800', buyerOpenUid: 'UID1', buyerLoginId: 'w*',
        totalAmount: 108, shippingFee: 10, status: 'waitsellersend', remark: '改价备注',
        buyerContact: { phone: '' }, receiverInfo: { toFullName: '吕先生', toArea: '广东省 深圳市 宝安区' },
      },
      productItems: [{
        name: '吸尘器', price: 98, itemAmount: 98, quantity: 1, productID: 9001, specId: 'SPEC-1',
        skuInfos: [{ name: '型号', value: '裸机+配件' }],
        productImgUrl: ['http://x/a.80x80.jpg', 'http://x/a.jpg'],
      }],
      nativeLogistics: { address: '广东省 深圳市 宝安区', contactPerson: '吕先生-NH-01' },
    });
    expect(order.platformOrderNo).toBe('5127910704094024934');
    expect(order.orderedAt).toBe('2026-12-09');
    expect(order.buyerMemberId).toBe('UID1');
    expect(order.remark).toBe('改价备注');
    expect(order.amountCents).toBe(10800);
    expect(order.items[0].specId).toBe('SPEC-1');
    expect(order.items[0].productId).toBe('9001');
    expect(order.items[0].imageUrl).toBe('http://x/a.jpg');
    expect(order.recipientName).toBe('吕先生-NH-01');
  });
});

describe('Platform1688SyncService', () => {
  it('订单号直接用平台单号；临时客户不建档；重复同步幂等', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder()]));
    const first = await service.syncOnce();
    expect(first.created).toBe(1);
    const second = await service.syncOnce();
    expect(second.created).toBe(0);
    expect(second.updated).toBe(1);
    const order = database.prepare("SELECT order_no, customer_id, customer_name, remark, status FROM orders WHERE platform = '1688'").get() as Record<string, unknown>;
    expect(order.order_no).toBe('P1001');
    expect(order.customer_id).toBeNull();
    expect(order.customer_name).toBe('张三');
    expect(order.remark).toBe('一台，老板改价，谢谢');
    expect(order.status).toBe('draft');
    expect(database.prepare("SELECT needs_stock FROM order_items LIMIT 1").get()).toEqual({ needs_stock: 1 });
    expect(database.prepare("SELECT COUNT(*) n FROM customers WHERE platform_member_id <> ''").get()).toEqual({ n: 0 });
    expect(database.prepare("SELECT COUNT(*) n FROM orders WHERE platform = '1688'").get()).toEqual({ n: 1 });
  });

  it('不覆盖人工修改的备注；金额跟随平台实收', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder()]));
    await service.syncOnce();
    database.prepare("UPDATE orders SET remark = '人工备注', amount_cents = 999 WHERE platform_order_no = 'P1001'").run();
    await service.syncOnce();
    const row = database.prepare("SELECT remark, amount_cents FROM orders WHERE platform_order_no = 'P1001'").get() as { remark: string; amount_cents: number };
    expect(row.remark).toBe('人工备注');
    // 干净的未发货平台单：金额以平台为准（sampleOrder 平台总额 12345 分）。
    expect(row.amount_cents).toBe(12345);
  });

  it('商品管理关联 specId 后订单行带系统产品；商家编码兜底', async () => {
    const database = freshDatabase();
    const productId = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统电锤', 'VT-1', 'active', 't', 't')").run().lastInsertRowid);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, cargo_number, title, created_at, updated_at) VALUES ('9001', 'SPEC-1', '', '平台电锤', 't', 't')").run();
    database.prepare('UPDATE platform_product_skus SET system_product_id = ? WHERE spec_id = ?').run(productId, 'SPEC-1');
    const service = buildService(database, mockSource([sampleOrder()]));
    await service.syncOnce();
    const item = database.prepare('SELECT product_id, platform_spec_id FROM order_items LIMIT 1').get() as { product_id: number | null; platform_spec_id: string };
    expect(item.product_id).toBe(productId);
    expect(item.platform_spec_id).toBe('SPEC-1');
  });

  it('商品级关联一次覆盖全部规格', async () => {
    const database = freshDatabase();
    const productId = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统电锤', 'VT-1', 'active', 't', 't')").run().lastInsertRowid);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-1', '平台电锤', 9000, 't', 't')").run();
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-2', '平台电锤', 11000, 't', 't')").run();
    const service = buildService(database, mockSource([sampleOrder({ items: [
      { name: '电锤', sku: '', specification: '裸机', quantity: 1, unitPriceCents: 9000, amountCents: 9000, productId: '9001', specId: 'SPEC-1', imageUrl: '' },
      { name: '电锤', sku: '', specification: '裸机+5节一电一充', quantity: 1, unitPriceCents: 11000, amountCents: 11000, productId: '9001', specId: 'SPEC-2', imageUrl: '' },
    ] })]));
    // 只关联一次（商品级），两条订单行都要带出主机
    expect(service.saveProductSettings('9001', { systemProductId: productId })).toBe(true);
    await service.syncOnce();
    const items = database.prepare('SELECT platform_spec_id, product_id FROM order_items ORDER BY platform_spec_id').all() as Array<{ platform_spec_id: string; product_id: number | null }>;
    expect(items).toEqual([
      { platform_spec_id: 'SPEC-1', product_id: productId },
      { platform_spec_id: 'SPEC-2', product_id: productId },
    ]);
    const rows = service.listProductSkus() as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.system_product_id === productId)).toBe(true);
    // 商品不存在时拒绝保存
    expect(service.saveProductSettings('missing', { systemProductId: productId })).toBe(false);
  });

  it('草稿不进备货；发布+关联后进入；直发行与取消单排除', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder()]));
    await service.syncOnce();
    const stock = new StockRepository(database);
    // 草稿阶段不进备货
    expect(stock.listPendingStockItems().length).toBe(0);
    const productId = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统电锤', 'VT-1', 'active', 't', 't')").run().lastInsertRowid);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, system_product_id, created_at, updated_at) VALUES ('9001', 'SPEC-1', '平台电锤', ?, 't', 't')").run(productId);
    service.linkProductSku(Number(database.prepare('SELECT id FROM platform_product_skus LIMIT 1').get()!.id), productId);
    // 发布（模拟人工编辑后发布）+ 平台待发货 → 进备货
    database.prepare("UPDATE orders SET status = 'pending_stock', platform_status = 'waitsellersend' WHERE platform_order_no = 'P1001'").run();
    expect(stock.listPendingStockItems().length).toBe(1);
    // 行切直发 → 排除
    database.prepare('UPDATE order_items SET needs_stock = 0').run();
    expect(stock.listPendingStockItems().length).toBe(0);
    database.prepare('UPDATE order_items SET needs_stock = 1').run();
    // 平台取消 → 排除
    database.prepare("UPDATE orders SET platform_status = 'cancel' WHERE platform_order_no = 'P1001'").run();
    expect(stock.listPendingStockItems().length).toBe(0);
  });

  it('人工编辑并发布后，重拉平台单不覆盖状态/备注/数量，金额跟随平台', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder()]));
    await service.syncOnce();
    database.prepare("UPDATE orders SET status = 'pending_stock', remark = '人工改过', amount_cents = 8888 WHERE platform_order_no = 'P1001'").run();
    database.prepare('UPDATE order_items SET needs_stock = 0, quantity = 7').run();
    const second = await service.syncOnce();
    expect(second.updated).toBe(1);
    const order = database.prepare("SELECT status, remark, amount_cents FROM orders WHERE platform_order_no = 'P1001'").get() as Record<string, unknown>;
    expect(order.status).toBe('pending_stock');
    expect(order.remark).toBe('人工改过');
    // 金额以平台为准；数量与行级开关保持人工口径。
    expect(order.amount_cents).toBe(12345);
    expect(database.prepare('SELECT needs_stock, quantity FROM order_items LIMIT 1').get()).toEqual({ needs_stock: 0, quantity: 7 });
  });

  it('单条失败进死信，不影响其他单', async () => {
    const database = freshDatabase();
    const bad = sampleOrder({ platformOrderNo: 'BAD', items: [] });
    const service = buildService(database, mockSource([bad, sampleOrder()]));
    const result = await service.syncOnce();
    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
    expect(service.getStatus().openDeadLetters).toBe(1);
  });

  it('未配置密钥时拒绝同步', async () => {
    const database = freshDatabase();
    const settingsRepository = new SettingsRepository(database);
    const service = new Platform1688SyncService({
      database, repositories: createRepositories(database), settingsRepository, sourceFactory: () => mockSource([]),
    });
    await expect(service.syncOnce()).rejects.toThrow(/AppKey/);
  });
});

describe('批量改价护栏与审计', () => {
  function seedSku(database: DatabaseSync, priceCents: number): number {
    return Number(database.prepare(
      "INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-1', '平台电锤', ?, 't', 't')",
    ).run(priceCents).lastInsertRowid);
  }

  it('未确认拒绝；确认后逐条回写、旧价落审计、失败不中断', async () => {
    const database = freshDatabase();
    const settingsRepository = new SettingsRepository(database);
    settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
    const good = seedSku(database, 9800);
    const bad = Number(database.prepare(
      "INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9002', 'SPEC-2', '平台钻头', 500, 't', 't')",
    ).run().lastInsertRowid);
    const service = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      sourceFactory: () => ({
        async listOrders() { return { orders: [], total: 0 }; },
        async getLogistics() { return ''; },
        async getProductPriceSummary(productId) {
          return {
            skus: productId === '9001'
              ? [{ specId: 'SPEC-1', priceCents: 9800, amountOnSale: 50 }]
              : [{ specId: 'SPEC-2', priceCents: 500, amountOnSale: 20 }],
            minOrderQuantity: 2,
            tierCount: 1,
            quoteType: 1,
          };
        },
        async updateProductSkuPrices(input) {
          return input.productId === '9002' ? { success: false, error: '修改商品失败。' } : { success: true, error: '' };
        },
      }),
    });
    await expect(service.batchPriceChange({ items: [{ skuRowId: good, newPriceCents: 9900 }], confirm: false, createdBy: 'admin' }))
      .rejects.toThrow(/二次确认/);
    const result = await service.batchPriceChange({
      items: [{ skuRowId: good, newPriceCents: 9900 }, { skuRowId: bad, newPriceCents: 600 }],
      confirm: true,
      createdBy: 'admin',
    });
    expect(result.results.map((r) => r.success)).toEqual([true, false]);
    expect(database.prepare('SELECT price_cents FROM platform_product_skus WHERE id = ?').get(good)).toEqual({ price_cents: 9900 });
    expect(database.prepare('SELECT price_cents FROM platform_product_skus WHERE id = ?').get(bad)).toEqual({ price_cents: 500 });
    const audit = database.prepare('SELECT old_price_cents, new_price_cents, status FROM platform_price_changes ORDER BY id').all();
    expect(audit).toEqual([
      { old_price_cents: 9800, new_price_cents: 9900, status: 'success' },
      { old_price_cents: 500, new_price_cents: 600, status: 'failed' },
    ]);
  });

  it('sku_price 全量提交：带上同商品其它规格当前价与可售数量；多阶梯/非规格报价拒绝', async () => {
    const database = freshDatabase();
    const settingsRepository = new SettingsRepository(database);
    settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
    const a = Number(database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-A', '甲', 1000, 't', 't')").run().lastInsertRowid);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-B', '乙', 2000, 't', 't')").run();
    let captured: Array<{ productId: string; entries: Array<{ specId: string; amountOnSale: number; priceCents: number }> }> = [];
    const service = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      sourceFactory: () => ({
        async listOrders() { return { orders: [], total: 0 }; },
        async getLogistics() { return ''; },
        async getProductPriceSummary() {
          return {
            skus: [
              { specId: 'SPEC-A', priceCents: 1000, amountOnSale: 11 },
              { specId: 'SPEC-B', priceCents: 2000, amountOnSale: 22 },
            ],
            minOrderQuantity: 2,
            tierCount: 1,
            quoteType: 1,
          };
        },
        async updateProductSkuPrices(input) {
          captured.push(input);
          return { success: true, error: '' };
        },
      }),
    });
    await service.batchPriceChange({ items: [{ skuRowId: a, newPriceCents: 1500 }], confirm: true, createdBy: 'admin' });
    // 一次调用提交全量规格：目标规格新价，其余保持当前价；amountOnSale 原样带回，不再有「恢复起批价」第二步。
    expect(captured).toEqual([{
      productId: '9001',
      entries: [
        { specId: 'SPEC-A', amountOnSale: 11, priceCents: 1500 },
        { specId: 'SPEC-B', amountOnSale: 22, priceCents: 2000 },
      ],
    }]);
    // 多阶梯商品拒绝
    const multi = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      sourceFactory: () => ({
        async listOrders() { return { orders: [], total: 0 }; },
        async getLogistics() { return ''; },
        async getProductPriceSummary() { return { skus: [{ specId: 'SPEC-A', priceCents: 1000, amountOnSale: 11 }], minOrderQuantity: 2, tierCount: 3, quoteType: 1 }; },
        async updateProductSkuPrices() { return { success: true, error: '' }; },
      }),
    });
    const result = await multi.batchPriceChange({ items: [{ skuRowId: a, newPriceCents: 1600 }], confirm: true, createdBy: 'admin' });
    expect(result.results[0].success).toBe(false);
    expect(result.results[0].error).toMatch(/多阶梯/);
    // 非 SKU 规格报价（如 quoteType=2 区间报价）明确拒绝，不假装成功
    let rangeWrites = 0;
    const range = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      sourceFactory: () => ({
        async listOrders() { return { orders: [], total: 0 }; },
        async getLogistics() { return ''; },
        async getProductPriceSummary() { return { skus: [{ specId: 'SPEC-A', priceCents: 1000, amountOnSale: 11 }], minOrderQuantity: 2, tierCount: 1, quoteType: 2 }; },
        async updateProductSkuPrices() { rangeWrites += 1; return { success: true, error: '' }; },
      }),
    });
    const rangeResult = await range.batchPriceChange({ items: [{ skuRowId: a, newPriceCents: 1700 }], confirm: true, createdBy: 'admin' });
    expect(rangeResult.results[0].success).toBe(false);
    expect(rangeResult.results[0].error).toMatch(/SKU 规格报价/);
    expect(rangeWrites).toBe(0);
  });

  it('调价原因写入审计；演练模式不调平台写接口但更新本地价', async () => {
    const database = freshDatabase();
    const settingsRepository = new SettingsRepository(database);
    settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
    const a = Number(database.prepare(
      "INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('9001', 'SPEC-A', '甲', 1000, 't', 't')",
    ).run().lastInsertRowid);
    let writes = 0;
    const service = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      priceDryRun: true,
      sourceFactory: () => ({
        async listOrders() { return { orders: [], total: 0 }; },
        async getLogistics() { return ''; },
        async getProductPriceSummary() { return { skus: [{ specId: 'SPEC-A', priceCents: 1000, amountOnSale: 11 }], minOrderQuantity: 2, tierCount: 1, quoteType: 1 }; },
        async updateProductSkuPrices() { writes += 1; return { success: true, error: '' }; },
      }),
    });
    const result = await service.batchPriceChange({ items: [{ skuRowId: a, newPriceCents: 1200 }], confirm: true, createdBy: 'admin', note: '清库存' });
    expect(result.dryRun).toBe(true);
    expect(result.results).toEqual([{ skuRowId: a, success: true, error: '' }]);
    expect(writes).toBe(0);
    expect(database.prepare('SELECT price_cents FROM platform_product_skus WHERE id = ?').get(a)).toEqual({ price_cents: 1200 });
    const audit = database.prepare('SELECT old_price_cents, new_price_cents, status, note FROM platform_price_changes WHERE sku_row_id = ?').get(a);
    expect(audit).toEqual({ old_price_cents: 1000, new_price_cents: 1200, status: 'success', note: '清库存' });
    // 按商品查最近改价（弹窗底部历史）
    const history = service.listPriceChangesByProduct('9001');
    expect(history.length).toBe(1);
    expect(history[0]).toMatchObject({ new_price_cents: 1200, note: '清库存' });
  });

  it('真实客户端 + 假传输层：绑定方法不丢 this，且按 quoteType=1 走 sku_price 全量 skuPrice', async () => {
    // 回归一：方法曾被直接取出当函数调用，Platform1688Client 内部 this.call 丢失，
    // 线上报 Cannot read properties of undefined (reading 'call')；mock 源没有 this，只有真实客户端能抓到。
    // 回归二：sku_price_range + productPriceRange 对 SKU 规格报价商品（quoteType=1）返回 success
    // 但价格纹丝不动（2026-12-14 假成功）；必须用 sku_price + skuPrice[{specId, amountOnSale, price}]。
    const database = freshDatabase();
    const settingsRepository = new SettingsRepository(database);
    settingsRepository.savePlatform1688Settings({ appKey: 'key', appSecret: 'secret', enabled: true });
    const row = Number(database.prepare(
      "INSERT INTO platform_product_skus (product_id, spec_id, title, price_cents, created_at, updated_at) VALUES ('965606647942', 'SPEC-1', '平台电锤', 10050, 't', 't')",
    ).run().lastInsertRowid);
    const calls: string[] = [];
    const transport = async (url: string): Promise<unknown> => {
      calls.push(url);
      if (url.includes('alibaba.product.get')) {
        return {
          productInfo: {
            saleInfo: { quoteType: 1, minOrderQuantity: 2, priceRanges: [{ startQuantity: 2 }] },
            skuInfos: [{ specId: 'SPEC-1', price: 100.5, amountOnSale: 33 }],
          },
        };
      }
      if (url.includes('alibaba.product.price.update')) return { productId: 965606647942, success: true };
      return {};
    };
    const service = new Platform1688SyncService({
      database,
      repositories: createRepositories(database),
      settingsRepository,
      sourceFactory: () => new Platform1688Client({ appKey: 'key', appSecret: 'secret', accessToken: 'token' }, transport),
    });
    const summary = await service.getPriceSummary('965606647942');
    expect(summary).toMatchObject({
      ok: true,
      quoteType: 1,
      tierCount: 1,
      minOrderQuantity: 2,
      skus: [{ specId: 'SPEC-1', priceCents: 10050, amountOnSale: 33 }],
    });
    const result = await service.batchPriceChange({ items: [{ skuRowId: row, newPriceCents: 10200 }], confirm: true, createdBy: 'admin' });
    expect(result.results).toEqual([{ skuRowId: row, success: true, error: '' }]);
    const updateUrls = calls.filter((url) => url.includes('alibaba.product.price.update'));
    expect(updateUrls.length).toBe(1);
    const updateUrl = new URL(updateUrls[0]);
    expect(updateUrl.searchParams.get('modifyType')).toBe('sku_price');
    expect(JSON.parse(updateUrl.searchParams.get('skuPrice') ?? '[]')).toEqual([
      { specId: 'SPEC-1', amountOnSale: 33, price: 102 },
    ]);
    expect(updateUrl.searchParams.get('productPriceRange')).toBeNull();
    expect(database.prepare('SELECT price_cents FROM platform_product_skus WHERE id = ?').get(row)).toEqual({ price_cents: 10200 });
  });
});

describe('订单列表平台筛选与搜索', () => {
  it('platform=1688 只看平台单，manual 只看手工单，搜索命中平台单号', async () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const service = buildService(database, mockSource([sampleOrder()]));
    await service.syncOnce();
    repositories.createOrder({ orderNo: '', orderedAt: shanghaiToday(), customerName: '手工客户', amountCents: 100, channel: 'offline', items: [{ name: '手工品', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100 }] });
    const platformOnly = repositories.listOrders({ platform: '1688' });
    expect(platformOnly.rows.length).toBe(1);
    expect(platformOnly.rows[0].order_no).toBe('P1001');
    const manualOnly = repositories.listOrders({ platform: 'manual' });
    expect(manualOnly.rows.length).toBe(1);
    expect(manualOnly.rows[0].customer_name).toBe('手工客户');
    expect(repositories.listOrders({ q: 'P1001' }).rows.length).toBe(1);
  });
});

describe('1688 设置与路由', () => {
  it('密钥掩码读取，掩码写回保留原值', () => {
    const database = freshDatabase();
    const repo = new SettingsRepository(database);
    repo.savePlatform1688Settings({ appKey: 'k', appSecret: 'supersecret', enabled: true });
    expect(repo.getPlatform1688Settings().appSecret).toBe('supersecret');
    repo.savePlatform1688Settings({ appSecret: maskSecret('supersecret') });
    expect(repo.getPlatform1688Settings().appSecret).toBe('supersecret');
    expect(maskSecret('supersecret')).toBe('****cret');
  });

  it('GET 设置接口不回显明文密钥', async () => {
    const database = freshDatabase();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);
    const repo = new SettingsRepository(database);
    repo.savePlatform1688Settings({ appKey: 'k', appSecret: 'supersecret', enabled: false });
    const response = await authInject(app, { method: 'GET', url: '/api/platform/1688/settings' });
    expect(response.statusCode).toBe(200);
    const data = response.json().data;
    expect(data.appSecret).toBe('****cret');
    expect(data.appSecret).not.toContain('supersecret');
  });

  it('物流公司缓存读取与订单物流公司保存路由', async () => {
    const database = freshDatabase();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);
    const repo = new SettingsRepository(database);
    repo.savePlatform1688LogisticsCompanies([{ id: '106422', companyNo: 'SF', companyName: '顺丰', companyPhone: '95338', supportPrint: false }]);
    const list = await authInject(app, { method: 'GET', url: '/api/platform/1688/logistics-companies' });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.companies).toEqual([{ id: '106422', companyNo: 'SF', companyName: '顺丰', companyPhone: '95338', supportPrint: false }]);

    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'LC-1',
        orderedAt: '2026-12-20T08:00:00.000Z',
        recipientName: '张三',
        recipientInfo: '深圳市宝安区',
        items: [{ name: '测试产品', sku: '', specification: '', packCount: 1, quantity: 1, unitPriceCents: 100 }],
      },
    });
    expect(created.statusCode).toBe(201);
    const orderId = Number(created.json().data.id);
    const saved = await authInject(app, {
      method: 'PATCH',
      url: `/api/orders/${orderId}/logistics-company`,
      payload: { companyCode: 'SF', companyName: '顺丰' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data).toMatchObject({ id: orderId, logisticsCompanyCode: 'SF', logisticsCompanyName: '顺丰' });
    expect(database.prepare('SELECT logistics_company_code, logistics_company_name FROM orders WHERE id = ?').get(orderId)).toEqual({
      logistics_company_code: 'SF',
      logistics_company_name: '顺丰',
    });
  });

  it('手动重试回传路由：缺物流公司记录失败原因并返回错误', async () => {
    const database = freshDatabase();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);
    const created = await authInject(app, {
      method: 'POST',
      url: '/api/orders',
      payload: {
        orderNo: 'P-RETRY-1',
        orderedAt: '2026-12-20T08:00:00.000Z',
        recipientName: '张三',
        recipientInfo: '深圳市宝安区',
        items: [{ name: '测试产品', sku: '', specification: '', packCount: 1, quantity: 1, unitPriceCents: 100 }],
      },
    });
    expect(created.statusCode).toBe(201);
    const orderId = Number(created.json().data.id);
    database.prepare("UPDATE orders SET platform = '1688', platform_order_no = 'P-RETRY-1', platform_status = 'waitsellersend', status = 'shipped', tracking_no = 'YT1' WHERE id = ?").run(orderId);
    const retry = await authInject(app, { method: 'POST', url: `/api/platform/1688/orders/${orderId}/shipment/retry`, payload: {} });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().data).toMatchObject({ orderId, orderNo: 'P-RETRY-1', success: false, skipped: false });
    expect(retry.json().data.error).toContain('缺少物流公司');
    expect(database.prepare('SELECT platform_ship_status, platform_ship_error, platform_ship_attempts FROM orders WHERE id = ?').get(orderId)).toEqual({
      platform_ship_status: 'failed',
      platform_ship_error: '缺少物流公司，请先选择物流公司后重试',
      platform_ship_attempts: 1,
    });
  });

  it('商品管理路由：列表/关联可用', async () => {
    const database = freshDatabase();
    const app = await createApp({ database });
    apps.push(app);
    await setupAdmin(app);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, created_at, updated_at) VALUES ('9001', 'SPEC-1', '平台电锤', 't', 't')").run();
    const list = await authInject(app, { method: 'GET', url: '/api/platform/1688/products' });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.length).toBe(1);
    const id = Number(list.json().data[0].id);
    const productId = Number(database.prepare("INSERT INTO products (name, status, created_at, updated_at) VALUES ('系统电锤', 'active', 't', 't')").run().lastInsertRowid);
    const link = await authInject(app, { method: 'PUT', url: `/api/platform/1688/products/${id}/link`, payload: { systemProductId: productId } });
    expect(link.statusCode).toBe(200);
    expect(database.prepare('SELECT system_product_id FROM platform_product_skus WHERE id = ?').get(id)).toEqual({ system_product_id: productId });
  });
});

describe('平台取消与启用日（2026-12-01）分流', () => {
  it('启用日前的历史单直接记已发货，财务照常全额已收', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'OLD1', orderedAt: '2026-11-15', platformStatus: 'success' })]));
    const result = await service.syncOnce(true);
    expect(result.created).toBe(1);
    const order = database.prepare("SELECT id, status FROM orders WHERE platform_order_no = 'OLD1'").get() as { id: number; status: string };
    expect(order.status).toBe('shipped');
    const finance = database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(order.id) as { receivable_cents: number; received_cents: number };
    expect(finance.receivable_cents).toBe(12345);
    expect(finance.received_cents).toBe(12345);
  });

  it('启用日起的平台单仍落草稿，等人工发布', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'NEW1', orderedAt: '2026-12-01', platformStatus: 'waitsellersend' })]));
    await service.syncOnce(true);
    const order = database.prepare("SELECT status FROM orders WHERE platform_order_no = 'NEW1'").get() as { status: string };
    expect(order.status).toBe('draft');
  });

  it('新建时平台已取消：直接归档，自动收款冲掉、财务清零', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'CXL1', orderedAt: '2026-11-20', platformStatus: 'cancel' })]));
    await service.syncOnce(true);
    const order = database.prepare("SELECT id, status FROM orders WHERE platform_order_no = 'CXL1'").get() as { id: number; status: string };
    expect(order.status).toBe('cancelled');
    const finance = database.prepare('SELECT receivable_cents, received_cents FROM order_finance WHERE order_id = ?').get(order.id) as { receivable_cents: number; received_cents: number };
    expect(finance.receivable_cents).toBe(0);
    expect(finance.received_cents).toBe(0);
    expect(database.prepare('SELECT COUNT(*) n FROM finance_receipts WHERE order_id = ?').get(order.id)).toEqual({ n: 0 });
  });

  it('已在系统里的草稿被平台取消：同步时自动归档', async () => {
    const database = freshDatabase();
    const first = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'A1' })]));
    await first.syncOnce();
    const second = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'A1', platformStatus: 'cancel' })]));
    await second.syncOnce();
    const order = database.prepare("SELECT id, status FROM orders WHERE platform_order_no = 'A1'").get() as { id: number; status: string };
    expect(order.status).toBe('cancelled');
    expect(database.prepare('SELECT COUNT(*) n FROM finance_receipts WHERE order_id = ?').get(order.id)).toEqual({ n: 0 });
  });

  it('有人工收款痕迹的订单不自动取消，只更新平台状态', async () => {
    const database = freshDatabase();
    const first = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'B1' })]));
    await first.syncOnce();
    const order = database.prepare("SELECT id FROM orders WHERE platform_order_no = 'B1'").get() as { id: number };
    database.prepare(`INSERT INTO finance_receipts (order_id, payment_proof_id, received_at, amount_cents, payment_method, payee_name, note, created_at, updated_at)
      VALUES (?, NULL, '2026-12-10', 100, '线上收款', '公司', '', '2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z')`).run(order.id);
    const second = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'B1', platformStatus: 'cancel' })]));
    await second.syncOnce();
    const after = database.prepare("SELECT status, platform_status FROM orders WHERE platform_order_no = 'B1'").get() as { status: string; platform_status: string };
    expect(after.status).toBe('draft');
    expect(after.platform_status).toBe('cancel');
  });
});

describe('平台商品关联按「商品+规格」匹配', () => {
  it('同一规格 ID 出现在多个商品时互不串单', async () => {
    const database = freshDatabase();
    const productId = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统电钻', 'VT-9', 'active', 't', 't')").run().lastInsertRowid);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, system_product_id, created_at, updated_at) VALUES ('A', 'SHARED', '商品A', ?, 't', 't')").run(productId);
    database.prepare("INSERT INTO platform_product_skus (product_id, spec_id, title, system_product_id, created_at, updated_at) VALUES ('B', 'SHARED', '商品B', NULL, 't', 't')").run();
    const service = buildService(database, mockSource([
      sampleOrder({ platformOrderNo: 'PA', items: [{ name: '商品A', sku: '', specification: '裸机', quantity: 1, unitPriceCents: 100, amountCents: 100, productId: 'A', specId: 'SHARED', imageUrl: '' }] }),
      sampleOrder({ platformOrderNo: 'PB', items: [{ name: '商品B', sku: '', specification: '裸机', quantity: 1, unitPriceCents: 100, amountCents: 100, productId: 'B', specId: 'SHARED', imageUrl: '' }] }),
    ]));
    await service.syncOnce();
    const rows = database.prepare(`
      SELECT o.order_no, oi.product_id FROM order_items oi JOIN orders o ON o.id = oi.order_id ORDER BY o.order_no
    `).all() as Array<{ order_no: string; product_id: number | null }>;
    expect(rows).toEqual([
      { order_no: 'PA', product_id: productId },
      { order_no: 'PB', product_id: null },
    ]);
  });

  it('手动关联订单行：补商品行并应用到同款订单，商品列表里也有这条', async () => {
    const database = freshDatabase();
    const productId = Number(database.prepare("INSERT INTO products (name, sku, status, created_at, updated_at) VALUES ('系统振动器', 'VT-8', 'active', 't', 't')").run().lastInsertRowid);
    // 商品不在 1688 商品列表（下架），订单行未关联
    const order = createRepositories(database).createOrder({
      orderNo: 'DELIST-1', orderedAt: '2026-12-10', customerName: '测试', amountCents: 100,
      channel: 'online', paymentPolicy: 'before_ship',
      items: [{ name: '下架振动器', quantity: 2, packCount: 1, unitPriceCents: 50, amountCents: 100, platformProductId: 'GONE', platformSpecId: 'SPEC-G', needsStock: true }],
      platform: '1688', platformOrderNo: 'DELIST-1', platformStatus: 'waitsellersend',
    });
    const orderId = Number((order as unknown as { id: number }).id);
    expect(String((database.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string }).status)).toBe('pending_stock');
    const itemId = Number((database.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as { id: number }).id);
    expect((database.prepare('SELECT product_id FROM order_items WHERE id = ?').get(itemId) as { product_id: number | null }).product_id).toBeNull();

    const service = buildService(database, mockSource([]));
    const result = service.linkOrderItem(itemId, productId);
    expect(result.linkedCount).toBe(1);
    expect((database.prepare('SELECT product_id FROM order_items WHERE id = ?').get(itemId) as { product_id: number | null }).product_id).toBe(productId);
    const sku = database.prepare("SELECT system_product_id, title FROM platform_product_skus WHERE product_id = 'GONE' AND spec_id = 'SPEC-G'").get() as { system_product_id: number; title: string };
    expect(sku).toEqual({ system_product_id: productId, title: '下架振动器' });
    const link = database.prepare("SELECT system_product_id FROM platform_product_links WHERE product_id = 'GONE'").get() as { system_product_id: number };
    expect(link.system_product_id).toBe(productId);
    // 以后同商品同规格的订单行自动关联（走同步建单路径）
    const secondService = buildService(database, mockSource([
      sampleOrder({ platformOrderNo: 'DELIST-2', items: [{ name: '下架振动器', sku: '', specification: '裸机', quantity: 1, unitPriceCents: 100, amountCents: 100, productId: 'GONE', specId: 'SPEC-G', imageUrl: '' }] }),
    ]));
    await secondService.syncOnce();
    const secondId = Number((database.prepare("SELECT id FROM orders WHERE platform_order_no = 'DELIST-2'").get() as { id: number }).id);
    const secondItem = database.prepare('SELECT product_id FROM order_items WHERE order_id = ?').get(secondId) as { product_id: number | null };
    expect(secondItem.product_id).toBe(productId);
    // 已关联的行不能重复关联
    expect(() => service.linkOrderItem(itemId, productId)).toThrow('已关联');
  });
});

describe('平台金额跟随、待付款收款与同单号认领', () => {
  it('待买家付款不记已收；付款状态变化后同步补记全额', async () => {
    const database = freshDatabase();
    const first = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'W1', platformStatus: 'waitbuyerpay' })]));
    await first.syncOnce();
    let order = database.prepare("SELECT id, amount_cents FROM orders WHERE platform_order_no = 'W1'").get() as { id: number; amount_cents: number };
    expect(order.amount_cents).toBe(12345);
    expect(database.prepare('SELECT COUNT(*) n FROM finance_receipts WHERE order_id = ?').get(order.id)).toEqual({ n: 0 });
    let finance = database.prepare('SELECT received_cents, outstanding_cents, payment_status FROM order_finance WHERE order_id = ?').get(order.id) as Record<string, unknown>;
    expect(Number(finance.received_cents)).toBe(0);
    expect(Number(finance.outstanding_cents)).toBe(12345);
    expect(finance.payment_status).toBe('unpaid');

    const paid = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'W1', platformStatus: 'waitsellersend' })]));
    await paid.syncOnce();
    order = database.prepare("SELECT id FROM orders WHERE platform_order_no = 'W1'").get() as { id: number };
    expect(database.prepare('SELECT amount_cents FROM finance_receipts WHERE order_id = ?').get(order.id)).toEqual({ amount_cents: 12345 });
    finance = database.prepare('SELECT received_cents, outstanding_cents, payment_status FROM order_finance WHERE order_id = ?').get(order.id) as Record<string, unknown>;
    expect(Number(finance.received_cents)).toBe(12345);
    expect(Number(finance.outstanding_cents)).toBe(0);
    expect(finance.payment_status).toBe('paid');
  });

  it('同单号手工单被认领：补平台标记、清死信、金额跟随平台，业务状态不动', async () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const manual = repositories.createOrder({
      orderNo: 'ADOPT-1',
      orderedAt: shanghaiToday(),
      customerName: '手工客户',
      amountCents: 10000,
      channel: 'online',
      paymentPolicy: 'before_ship',
      items: [{ name: '手工电锤', quantity: 2, packCount: 1, unitPriceCents: 5000, amountCents: 10000 }],
    });
    const manualId = Number((manual as unknown as { id: number }).id);
    database.prepare("INSERT INTO platform_sync_dead_letters (platform, platform_order_no, reason, payload_json, resolved, created_at, updated_at) VALUES ('1688', 'ADOPT-1', 'UNIQUE constraint failed: orders.order_no', '{}', 0, 't', 't')").run();
    const service = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'ADOPT-1' })]));
    await service.syncOnce();
    const order = database.prepare('SELECT platform, platform_order_no, platform_status, status, amount_cents FROM orders WHERE id = ?').get(manualId) as Record<string, unknown>;
    expect(order.platform).toBe('1688');
    expect(order.platform_order_no).toBe('ADOPT-1');
    expect(order.platform_status).toBe('waitsellersend');
    expect(order.status).toBe('pending_stock');
    expect(order.amount_cents).toBe(12345);
    expect(database.prepare("SELECT resolved FROM platform_sync_dead_letters WHERE platform_order_no = 'ADOPT-1'").get()).toEqual({ resolved: 1 });
    // 产品行按顺序补上平台商品/规格 ID，行金额随后跟随平台
    const item = database.prepare('SELECT platform_product_id, platform_spec_id, unit_price_cents, amount_cents FROM order_items WHERE order_id = ?').get(manualId) as Record<string, unknown>;
    expect(item.platform_product_id).toBe('9001');
    expect(item.platform_spec_id).toBe('SPEC-1');
    expect(Number(item.unit_price_cents)).toBe(6000);
    expect(Number(item.amount_cents)).toBe(12000);
  });

  it('90 天外的已有平台单也能收到平台状态变化（不再被同步窗口挡住）', async () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const old = repositories.createOrder({
      orderNo: 'OLD-1',
      orderedAt: '2026-08-01',
      customerName: '旧单',
      amountCents: 100,
      channel: 'online',
      paymentPolicy: 'before_ship',
      platform: '1688',
      platformOrderNo: 'OLD-1',
      platformStatus: 'waitsellersend',
      items: [{ name: '旧品', quantity: 1, packCount: 1, unitPriceCents: 100, amountCents: 100, needsStock: true }],
    });
    const orderId = Number((old as unknown as { id: number }).id);
    repositories.updateOrderStatus(orderId, 'shipped');
    const service = buildService(database, mockSource([sampleOrder({ platformOrderNo: 'OLD-1', orderedAt: '2026-08-01', platformStatus: 'success' })]));
    await service.syncOnce();
    expect((database.prepare('SELECT platform_status FROM orders WHERE id = ?').get(orderId) as { platform_status: string }).platform_status).toBe('success');
  });
});

describe('待买家付款不能发布进入流程', () => {
  it('waitbuyerpay 草稿拒绝发布；其他平台状态正常发布', async () => {
    const database = freshDatabase();
    const service = buildService(database, mockSource([
      sampleOrder({ platformOrderNo: 'UNPAID-1', platformStatus: 'waitbuyerpay' }),
      sampleOrder({ platformOrderNo: 'PAID-1', platformStatus: 'waitsellersend' }),
    ]));
    await service.syncOnce();
    const unpaidId = Number((database.prepare("SELECT id FROM orders WHERE platform_order_no = 'UNPAID-1'").get() as { id: number }).id);
    const paidId = Number((database.prepare("SELECT id FROM orders WHERE platform_order_no = 'PAID-1'").get() as { id: number }).id);
    const orderService = new OrderService({ repositories: createRepositories(database) });
    expect(() => orderService.publish(unpaidId)).toThrow('待买家付款');
    const published = orderService.publish(paidId) as Record<string, unknown>;
    expect(published.status).toBe('pending_stock');
  });
});

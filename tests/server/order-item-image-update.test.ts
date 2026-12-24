import { mkdtemp, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { FileStore } from '../../src/server/files/file-store';
import { authInject, setupAdmin } from './helpers/auth';

const apps: FastifyInstance[] = [];
const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  while (databases.length) databases.pop()!.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function multipartImage(filename: string, bytes: Buffer) {
  const boundary = `----order-item-image-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return {
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function lineItem(name: string, specification: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    sku: '',
    specification,
    packCount: 1,
    quantity: 2,
    unitPriceCents: 7500,
    amountCents: 15000,
    ...overrides,
  };
}

function putPayload(items: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    orderNo: '3317237724090001290',
    orderedAt: '2026-12-24',
    recipientName: '张三',
    recipientInfo: '深圳市南山区',
    amount: items.reduce((sum, item) => sum + Number(item.amountCents ?? 15000), 0) / 100,
    items,
    ...overrides,
  };
}

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-order-item-image-'));
  directories.push(directory);
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  const fileStore = new FileStore(join(directory, 'files'));
  const app = await createApp({ database, filesDirectory: join(directory, 'files'), fileStore });
  apps.push(app);
  await setupAdmin(app);

  const customer = await authInject(app, {
    method: 'POST',
    url: '/api/customers',
    payload: { name: '古道-线上', contactName: '', contactPhone: '', shippingInfo: '' },
  });
  expect(customer.statusCode).toBe(201);
  const customerId = Number(customer.json().data.id);

  const now = new Date().toISOString();
  const insertProduct = database.prepare(
    `INSERT INTO products (name, sku, specification, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const oldProductId = Number(insertProduct.run('旧吹灰枪', 'OLD-1', '米沃奇脚', now, now).lastInsertRowid);
  const newProductId = Number(insertProduct.run('40涵道吹-米沃奇脚', 'JME0909-MW', '米沃奇脚', now, now).lastInsertRowid);

  database.prepare(
    `INSERT INTO product_images (product_id, relative_path, original_name, mime_type, size_bytes, created_at)
     VALUES (?, ?, 'sys.jpg', 'image/jpeg', 100, ?)`,
  ).run(newProductId, 'product-images/sys-new.jpg', now);

  const customerProductId = Number(database.prepare(
    `INSERT INTO customer_products
      (customer_id, system_product_id, name, specification, sku, image_relative_path, created_at, updated_at)
     VALUES (?, ?, '40涵道吹-米沃奇脚', '米沃奇脚', 'JME0909-MW', 'customer-product-images/cp-150.jpg', ?, ?)`,
  ).run(customerId, newProductId, now, now).lastInsertRowid);

  const repositories = createRepositories(database);
  return { app, database, fileStore, repositories, directory, customerId, oldProductId, newProductId, customerProductId };
}

/** 模拟 1688 同步拉单：平台商品图下载到 order-detail-images/ 并直接写在行 image_relative_path 上。 */
async function seed1688Order(
  context: Awaited<ReturnType<typeof setup>>,
  items = [lineItem('旧吹灰枪', '米沃奇脚', { productId: context.oldProductId })],
) {
  const { database, fileStore, customerId } = context;
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).png().toBuffer();
  const platformFile = await fileStore.saveImage(Readable.from(png), 'order-detail', 'p.png', 'image/png');
  const orderItems = items.map((item, index) => ({
    ...item,
    imageRelativePath: index === 0 ? platformFile.relativePath : (item.imageRelativePath as string | null | undefined),
  }));
  const created = context.repositories.createOrder({
    orderNo: '3317237724090001290',
    orderedAt: '2026-12-24',
    customerId,
    recipientName: '张三',
    recipientInfo: '深圳市南山区',
    channel: 'online',
    platform: '1688',
    platformOrderNo: '3317237724090001290',
    platformStatus: 'waitbuyerpay',
    status: 'draft',
    amountCents: orderItems.reduce((sum, item) => sum + Number(item.amountCents ?? 15000), 0),
    items: orderItems,
  } as never) as { id: number };
  const orderId = Number(created.id);
  const itemIds = (database.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY sort_order, id').all(orderId) as Array<{ id: number }>).map((row) => row.id);
  return { orderId, platformImagePath: platformFile.relativePath, platformImageAbs: join(context.directory, 'files', platformFile.relativePath), itemIds };
}

async function getItemImages(app: FastifyInstance, orderId: number, itemId: number): Promise<string[]> {
  const response = await authInject(app, { method: 'GET', url: `/api/orders/${orderId}/items-images` });
  expect(response.statusCode).toBe(200);
  const itemImages = response.json().data.itemImages as Record<string, Array<{ url: string }>>;
  return (itemImages[String(itemId)] ?? []).map((image) => image.url);
}

describe('编辑平台拉取订单的产品/图片', () => {
  it('换成客户产品并提交 imageRelativePath: null 时清掉 1688 原图，回退显示客户产品图，并清理孤儿图片文件', async () => {
    const context = await setup();
    const { orderId, platformImagePath, platformImageAbs } = await seed1688Order(context);

    // 复刻前端 draftToInput：本行没有自己的图（只有回退产品图）时发 null。
    const response = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([lineItem('40涵道吹-米沃奇脚', '米沃奇脚', {
        customerProductId: context.customerProductId,
        productId: context.newProductId,
        imageRelativePath: null,
      })], { customerId: context.customerId, status: 'draft', isDraft: true }),
    });
    expect(response.statusCode).toBe(200);

    const rows = context.database.prepare('SELECT image_relative_path FROM order_items WHERE order_id = ?').all(orderId) as Array<{ image_relative_path: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].image_relative_path).toBeNull();

    const savedItems = response.json().data.items as Array<{ id: number }>;
    expect(await getItemImages(context.app, orderId, savedItems[0].id)).toEqual(['/files/customer-product-images/cp-150.jpg']);

    // 1688 下载的孤立图片不再被任何行/详情图附件引用，应被清掉
    expect(platformImagePath).not.toBe('customer-product-images/cp-150.jpg');
    expect(await fileExists(platformImageAbs)).toBe(false);
  });

  it('显式 imageRelativePath: null 也支持清空旧的 1688 图并回退到系统产品图', async () => {
    const context = await setup();
    const { orderId } = await seed1688Order(context);

    const response = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([lineItem('旧吹灰枪', '米沃奇脚', {
        productId: context.newProductId,
        image_relative_path: null,
      })]),
    });
    expect(response.statusCode).toBe(200);
    const savedItems = response.json().data.items as Array<{ id: number; image_relative_path: string | null }>;
    expect(savedItems[0].image_relative_path).toBeNull();
    expect(await getItemImages(context.app, orderId, savedItems[0].id)).toEqual(['/files/product-images/sys-new.jpg']);
  });

  it('旧客户端省略 imageRelativePath 时：换产品不继承旧 1688 图；同一产品保留行图；调序不把图带错行', async () => {
    const context = await setup();
    const { orderId } = await seed1688Order(context, [
      lineItem('A 产品', '规格A', { productId: context.oldProductId }),
      lineItem('B 产品', '规格B', { productId: context.newProductId, imageRelativePath: 'order-detail-images/manual-b.png' }),
    ]);

    // 1) 把第 0 行直接换成 C 产品（省略 imageRelativePath，不传 customerProductId/productId），不得继承 A 的 1688 图
    const replaced = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([
        lineItem('C 新产品', '规格C'),
        lineItem('B 产品', '规格B', { productId: context.newProductId }),
      ]),
    });
    expect(replaced.statusCode).toBe(200);
    const afterReplace = replaced.json().data.items as Array<{ name: string; image_relative_path: string | null }>;
    expect(afterReplace.map((row) => [row.name, row.image_relative_path])).toEqual([
      ['C 新产品', null],
      ['B 产品', 'order-detail-images/manual-b.png'],
    ]);

    // 2) 颠倒两行顺序，省略 imageRelativePath：图片跟随产品走，而不是跟着位置走
    const reordered = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([
        lineItem('B 产品', '规格B', { productId: context.newProductId }),
        lineItem('C 新产品', '规格C'),
      ]),
    });
    expect(reordered.statusCode).toBe(200);
    const afterReorder = reordered.json().data.items as Array<{ name: string; image_relative_path: string | null }>;
    expect(afterReorder.map((row) => [row.name, row.image_relative_path])).toEqual([
      ['B 产品', 'order-detail-images/manual-b.png'],
      ['C 新产品', null],
    ]);
  });

  it('本行自定义上传的图片随 PUT 带回保留；前端点移除图片（imageCleared）后 DELETE 清空并回退客户产品图', async () => {
    const context = await setup();
    const { orderId, itemIds } = await seed1688Order(context);

    // 模拟 OrderForm 新选/上传了客户产品并点了移除旧平台图：PUT 清路径 + DELETE /items/:id/image
    const putResponse = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([lineItem('40涵道吹-米沃奇脚', '米沃奇脚', {
        customerProductId: context.customerProductId,
        productId: context.newProductId,
        imageRelativePath: null,
      })], { customerId: context.customerId }),
    });
    expect(putResponse.statusCode).toBe(200);
    const rebuiltItemId = (putResponse.json().data.items as Array<{ id: number }>)[0].id;
    expect(rebuiltItemId).not.toBe(itemIds[0]);

    // 手动上传一张行级图
    const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#aa5533' } }).png().toBuffer();
    const upload = await authInject(context.app, {
      method: 'POST',
      url: `/api/orders/${orderId}/items/${rebuiltItemId}/image`,
      ...multipartImage('row.png', png),
    });
    expect(upload.statusCode).toBe(201);
    const uploadedPath = upload.json().data.relativePath as string;
    expect(await getItemImages(context.app, orderId, rebuiltItemId)).toEqual([`/files/${uploadedPath}`]);

    // 再次保存（本行自己有图 → ownImageRelativePath 带回）：不被清掉
    const keepOwn = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([lineItem('40涵道吹-米沃奇脚', '米沃奇脚', {
        customerProductId: context.customerProductId,
        productId: context.newProductId,
        imageRelativePath: uploadedPath,
      })], { customerId: context.customerId }),
    });
    expect(keepOwn.statusCode).toBe(200);
    const afterKeepId = (keepOwn.json().data.items as Array<{ id: number }>)[0].id;
    expect(await getItemImages(context.app, orderId, afterKeepId)).toEqual([`/files/${uploadedPath}`]);

    // 点移除：PUT 已把路径清空，DELETE 幂等成功且回退到客户产品图
    const del = await authInject(context.app, {
      method: 'DELETE',
      url: `/api/orders/${orderId}/items/${afterKeepId}/image`,
    });
    expect(del.statusCode).toBe(200);
    expect(await getItemImages(context.app, orderId, afterKeepId)).toEqual(['/files/customer-product-images/cp-150.jpg']);
    expect(await fileExists(join(context.directory, 'files', uploadedPath))).toBe(false);
  });

  it('详情图附件引用同一张图片时不清理；只有其他行引用同一行图时也不清理', async () => {
    const context = await setup();
    const { orderId, platformImageAbs } = await seed1688Order(context);

    // 把旧图同时挂成订单详情图附件：即使行换成 null，也不能把附件文件删了
    context.database.prepare(
      `INSERT INTO order_detail_images (order_id, relative_path, original_name, mime_type, size_bytes, created_at)
       VALUES (?, ?, 'detail.jpg', 'image/jpeg', 10, ?)`,
    ).run(orderId, 'order-detail-images/' + platformImageAbs.split(/[\\/]/).pop(), new Date().toISOString());

    const response = await authInject(context.app, {
      method: 'PUT',
      url: `/api/orders/${orderId}`,
      payload: putPayload([lineItem('40涵道吹-米沃奇脚', '米沃奇脚', {
        customerProductId: context.customerProductId,
        productId: context.newProductId,
        imageRelativePath: null,
      })], { customerId: context.customerId }),
    });
    expect(response.statusCode).toBe(200);
    expect(await fileExists(platformImageAbs)).toBe(true);
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/server/db/connection';
import { migrateDatabase } from '../../src/server/db/migrate';
import { registerAttachmentRoutes } from '../../src/server/routes/attachments';

const directories: string[] = [];
const apps: FastifyInstance[] = [];
const databases: DatabaseSync[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) {
    try { database.close(); } catch { /* 已关闭 */ }
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeContext(): Promise<{ database: DatabaseSync; app: FastifyInstance; now: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-attachment-rename-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  databases.push(database);
  migrateDatabase(database);
  const app = Fastify();
  await registerAttachmentRoutes(app, { database });
  apps.push(app);
  return { database, app, now: new Date().toISOString() };
}

function insertProductImage(database: DatabaseSync, now: string, name: string): number {
  const product = database.prepare(
    `INSERT INTO products (name, sku, specification, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('测试产品', 'RENAME-1', '标准', now, now);
  const row = database.prepare(
    `INSERT INTO product_images (product_id, relative_path, original_name, mime_type, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(Number(product.lastInsertRowid), 'products/rename-test.png', name, 'image/png', 100, now);
  return Number(row.lastInsertRowid);
}

function insertCompanyAttachment(database: DatabaseSync, now: string, name: string): number {
  const company = database.prepare(
    `INSERT INTO companies (short_name, created_at, updated_at) VALUES (?, ?, ?)`,
  ).run('测试公司', now, now);
  const row = database.prepare(
    `INSERT INTO company_attachments (company_id, relative_path, original_name, mime_type, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(Number(company.lastInsertRowid), 'companies/rename-test.pdf', name, 'application/pdf', 100, now);
  return Number(row.lastInsertRowid);
}

function insertSupplierFile(database: DatabaseSync, now: string, name: string): number {
  const catalog = database.prepare(
    `INSERT INTO supplier_catalogs (supplier, name, received_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('测试供应商', '测试图册', now.slice(0, 10), now, now);
  const row = database.prepare(
    `INSERT INTO supplier_catalog_files (catalog_id, relative_path, original_name, mime_type, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(Number(catalog.lastInsertRowid), 'supplier/rename-test.pdf', name, 'application/pdf', 100, now);
  return Number(row.lastInsertRowid);
}

describe('附件改名接口', () => {
  it('改产品图片名时只换主干、保留扩展名', async () => {
    const { database, app, now } = await makeContext();
    const id = insertProductImage(database, now, '0a1b2c3d4e5f6071.png');
    const response = await app.inject({ method: 'PATCH', url: `/api/attachment-files/product_image/${id}`, payload: { name: '主图正面' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.name).toBe('主图正面.png');
    const row = database.prepare('SELECT original_name FROM product_images WHERE id = ?').get(id) as { original_name: string };
    expect(row.original_name).toBe('主图正面.png');
  });

  it('用户误带扩展名时仍以原名扩展名为准', async () => {
    const { database, app, now } = await makeContext();
    const id = insertCompanyAttachment(database, now, '营业执照.PDF');
    const response = await app.inject({ method: 'PATCH', url: `/api/attachment-files/company_attachment/${id}`, payload: { name: '营业执照-副本.jpg' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.name).toBe('营业执照-副本.jpg.PDF');
  });

  it('供应商图册文件可改名且持久化', async () => {
    const { database, app, now } = await makeContext();
    const id = insertSupplierFile(database, now, 'file-1726512345.pdf');
    const response = await app.inject({ method: 'PATCH', url: `/api/attachment-files/supplier_catalog_file/${id}`, payload: { name: '2026 新款图册' } });
    expect(response.statusCode).toBe(200);
    const row = database.prepare('SELECT original_name FROM supplier_catalog_files WHERE id = ?').get(id) as { original_name: string };
    expect(row.original_name).toBe('2026 新款图册.pdf');
  });

  it('空名、非法字符和超长名字都会被拒绝', async () => {
    const { database, app, now } = await makeContext();
    const id = insertProductImage(database, now, '原图.png');
    for (const name of ['   ', 'a/b', 'a*b', 'x'.repeat(81)]) {
      const response = await app.inject({ method: 'PATCH', url: `/api/attachment-files/product_image/${id}`, payload: { name } });
      expect(response.statusCode, `name=${name}`).toBe(400);
      expect(response.json().error.code).toBe('INVALID_NAME');
    }
  });

  it('未知 scope 和不存在附件返回 404', async () => {
    const { app } = await makeContext();
    const unknownScope = await app.inject({ method: 'PATCH', url: '/api/attachment-files/not_a_scope/1', payload: { name: 'x' } });
    expect(unknownScope.statusCode).toBe(404);
    expect(unknownScope.json().error.code).toBe('UNKNOWN_SCOPE');
    const missing = await app.inject({ method: 'PATCH', url: '/api/attachment-files/product_image/9999', payload: { name: 'x' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
  });
});
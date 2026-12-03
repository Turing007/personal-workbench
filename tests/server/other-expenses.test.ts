import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { openDatabase } from '../../src/server/db/connection.js';
import { migrateDatabase } from '../../src/server/db/migrate.js';
import { FileStore } from '../../src/server/files/file-store.js';
import { authInject, setupAdmin } from './helpers/auth';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'personal-workbench-other-costs-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'workbench.sqlite'));
  migrateDatabase(database);
  const filesDirectory = join(directory, 'files');
  const fileStore = new FileStore(filesDirectory);
  const app = await createApp({ database, filesDirectory, fileStore });
  await setupAdmin(app);
  const now = new Date().toISOString();
  database.prepare(
    `INSERT INTO orders (order_no, ordered_at, recipient_name, amount, amount_cents, shipping_cents, status, channel, created_at, updated_at)
     VALUES ('SO-OTHER-1', '2026-12-04', '客户', 100, 10000, 0, 'pending_stock', 'offline', ?, ?)`,
  ).run(now, now);
  return { database, app, filesDirectory };
}

function expenseForm(payload: Record<string, unknown>, files: Array<{ name: string; content: string }> = []) {
  const form = new FormData();
  form.append('payload', JSON.stringify(payload));
  files.forEach((file) => form.append('files', new Blob([Buffer.from(file.content)], { type: 'image/png' }), file.name));
  return { form, headers: Object.fromEntries(form.entries()) };
}

async function fileExists(filesDirectory: string, relativePath: string) {
  try {
    await stat(join(filesDirectory, ...relativePath.split('/')));
    return true;
  } catch {
    return false;
  }
}

describe('财务其他成本', () => {
  it('记录、筛选、改附件与删除，附件文件同步落盘/清理', async () => {
    const { database, app, filesDirectory } = await setup();
    const created = await (async () => {
      const { form, headers } = expenseForm({
        name: '1688 年度会员', expenseDate: '2026-12-04', orderNo: 'SO-OTHER-1', amountCents: 12345, payerName: '高先生', note: '年费',
      }, [{ name: 'receipt.png', content: 'first-file' }]);
      return authInject(app, { method: 'POST', url: '/api/finance/other-expenses', payload: form as unknown as BodyInit, headers });
    })();
    expect(created.statusCode).toBe(201);
    const record = created.json().data;
    expect(record).toMatchObject({ name: '1688 年度会员', expenseDate: '2026-12-04', orderNo: 'SO-OTHER-1', amountCents: 12345, payerName: '高先生' });
    expect(record.attachments).toHaveLength(1);
    const firstPath = String(record.attachments[0].relativePath);
    expect(firstPath.startsWith('other-expense-attachments/')).toBe(true);
    expect(await fileExists(filesDirectory, firstPath)).toBe(true);

    const list = await authInject(app, { method: 'GET', url: '/api/finance/other-expenses?month=2026-12&q=高先生' });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toMatchObject({ total: 1, stats: { amountCents: 12345, count: 1 } });
    expect(list.json().data.rows[0].attachments).toHaveLength(1);

    const notFoundOrder = await (async () => {
      const { form, headers } = expenseForm({ name: '无效订单', expenseDate: '2026-12-04', orderNo: 'SO-NOT-EXIST', amountCents: 100, payerName: '高先生' });
      return authInject(app, { method: 'POST', url: '/api/finance/other-expenses', payload: form as unknown as BodyInit, headers });
    })();
    expect(notFoundOrder.statusCode).toBe(400);

    const updated = await (async () => {
      const { form, headers } = expenseForm({
        name: '1688 年度会员（续费）', expenseDate: '2026-12-04', orderNo: '', amountCents: 20000, payerName: '高先生', note: '',
        attachmentsToKeep: [],
      }, [{ name: 'invoice.png', content: 'second-file' }]);
      return authInject(app, { method: 'PUT', url: `/api/finance/other-expenses/${record.id}`, payload: form as unknown as BodyInit, headers });
    })();
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.attachments).toHaveLength(1);
    const secondPath = String(updated.json().data.attachments[0].relativePath);
    expect(secondPath).not.toBe(firstPath);
    expect(await fileExists(filesDirectory, firstPath)).toBe(false);
    expect(await fileExists(filesDirectory, secondPath)).toBe(true);
    expect(updated.json().data.orderId).toBeNull();

    const removed = await authInject(app, { method: 'DELETE', url: `/api/finance/other-expenses/${record.id}` });
    expect(removed.statusCode).toBe(200);
    expect(await fileExists(filesDirectory, secondPath)).toBe(false);
    const empty = await authInject(app, { method: 'GET', url: '/api/finance/other-expenses' });
    expect(empty.json().data.total).toBe(0);
    await app.close();
    database.close();
  });
});

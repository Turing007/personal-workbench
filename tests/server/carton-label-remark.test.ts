import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';

const databases: DatabaseSync[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

function freshDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  return database;
}

describe('箱唛备注取字：内部备注不上箱唛', () => {
  it('只有内部备注时，自动箱唛行不带文字；填了箱唛备注才印', () => {
    const database = freshDatabase();
    const repositories = createRepositories(database);
    const order = repositories.createOrder({
      orderNo: 'SO-LABEL-1',
      orderedAt: '2026-12-11',
      customerName: '备注客户',
      amountCents: 20000,
      items: [
        { name: 'A款振动器', quantity: 2, packCount: 1, unitPriceCents: 5000, amountCents: 10000, remark: '开普票' },
        { name: 'B款振动器', quantity: 2, packCount: 1, unitPriceCents: 5000, amountCents: 10000, remark: '内部价格备注', labelRequirement: '外箱贴条码箱唛' },
      ],
    });
    const orderId = Number((order as unknown as { id: number }).id);
    const lines = database.prepare(`
      SELECT DISTINCT cli.name, cli.remark FROM carton_label_items cli
      JOIN carton_labels cl ON cl.id = cli.carton_label_id
      WHERE cl.order_id = ? ORDER BY cli.name
    `).all(orderId) as Array<{ name: string; remark: string }>;
    expect(lines).toEqual([
      { name: 'A款振动器', remark: '' },
      { name: 'B款振动器', remark: '外箱贴条码箱唛' },
    ]);
    // 内部备注本身仍保留在订单行上
    expect(database.prepare('SELECT remark FROM order_items WHERE order_id = ? ORDER BY id').all(orderId))
      .toEqual([{ remark: '开普票' }, { remark: '内部价格备注' }]);
  });
});

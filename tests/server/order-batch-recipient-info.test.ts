import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { OrderService } from '../../src/server/services/order-service';

const databases: DatabaseSync[] = [];
afterEach(() => { while (databases.length) databases.pop()!.close(); });

function setup() {
  const database = new DatabaseSync(':memory:');
  migrateDatabase(database);
  databases.push(database);
  const repositories = createRepositories(database);
  const service = new OrderService({ repositories });
  const plat = repositories.createOrder({
    orderNo: '16880001', platform: '1688', platformOrderNo: '16880001',
    orderedAt: '2026-12-20', customerName: '买家A', recipientName: '买家A',
    recipientInfo: '浙江省 金华市', amountCents: 15000, channel: 'online',
    paymentPolicy: 'before_ship',
    items: [{ name: '吸尘器', specification: '裸机', quantity: 2, packCount: 1, unitPriceCents: 7500, amountCents: 15000, needsStock: true }],
  }) as { id: number };
  const off = repositories.createOrder({
    orderNo: 'SO-OFF-1',
    orderedAt: '2026-12-20', customerName: '线下客户', recipientName: '张三',
    recipientInfo: '原地址不动', amountCents: 9000, channel: 'offline',
    items: [{ name: '电池', specification: '15节', quantity: 1, packCount: 1, unitPriceCents: 9000, amountCents: 9000, needsStock: true }],
  }) as { id: number };
  return { database, service, platId: Number(plat.id), offId: Number(off.id) };
}

describe('批量补录收件信息（不改金额、状态、非平台单）', () => {
  it('只更新匹配平台单的收件信息，保持金额与状态不变，忽略同单号的线下单', () => {
    const { database, service, platId, offId } = setup();
    const result = service.batchUpdateRecipientInfo([
      { orderNo: '16880001', recipientName: '艾莉华', recipientInfo: '广东省 惠州市 惠阳区 淡水街道 好益康大厦 801，手机 13800138000' },
      { orderNo: 'SO-OFF-1', recipientName: '坏人', recipientInfo: '不该被改' },
      { orderNo: '99999999', recipientName: '不存在', recipientInfo: 'xxx' },
      { orderNo: '16880001', recipientName: '', recipientInfo: '' },
    ]);
    expect(result.updatedCount).toBe(1);
    expect(result.skippedCount).toBe(3);
    const plat = database.prepare('SELECT status, amount_cents, recipient_name, recipient_info FROM orders WHERE id = ?').get(platId) as Record<string, unknown>;
    expect(plat.status).toBe('pending_stock');
    expect(plat.amount_cents).toBe(15000);
    expect(plat.recipient_name).toBe('艾莉华');
    expect(plat.recipient_info).toContain('好益康大厦');
    const off = database.prepare('SELECT recipient_name, recipient_info FROM orders WHERE id = ?').get(offId) as Record<string, unknown>;
    expect(off).toEqual({ recipient_name: '张三', recipient_info: '原地址不动' });
  });

  it('未提供姓名时自动取首段文字作为收件人名', () => {
    const { database, service, platId } = setup();
    service.batchUpdateRecipientInfo([{ orderNo: '16880001', recipientInfo: '浙江省金华市义乌市北苑街道青莲一区11栋 13800138000' }]);
    const row = database.prepare('SELECT recipient_name, recipient_info FROM orders WHERE id = ?').get(platId) as Record<string, unknown>;
    expect(row.recipient_name).toBe('浙江省金华市义乌市北苑街道青莲一区11栋');
  });
});

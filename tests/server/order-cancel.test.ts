import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../../src/server/db/migrate';
import { createRepositories } from '../../src/server/db/repositories';
import { FinanceRepository } from '../../src/server/db/finance-repository';
import { FinanceService } from '../../src/server/services/finance-service';
import { OrderService } from '../../src/server/services/order-service';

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

function buildService(database: DatabaseSync) {
  return new OrderService({ repositories: createRepositories(database) });
}

function seedOrder(database: DatabaseSync, overrides: Record<string, unknown> = {}): number {
  const repositories = createRepositories(database);
  const order = repositories.createOrder({
    orderNo: '',
    orderedAt: '2026-12-10',
    customerName: '测试客户',
    amountCents: 126000,
    channel: 'online',
    paymentPolicy: 'before_ship',
    items: [{ name: '测试品', quantity: 10, packCount: 1, unitPriceCents: 12600, amountCents: 126000 }],
    ...overrides,
  });
  return Number((order as unknown as { id: number }).id);
}

describe('客户取消订单', () => {
  it('取消后归档、财务清零，默认列表/统计/财务列表都不再计入', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const repositories = createRepositories(database);
    const orderId = seedOrder(database);

    const before = service.list();
    expect(before.rows.length).toBe(1);
    expect(before.totals.receivableCents).toBe(126000);

    const cancelled = service.cancel(orderId, { reason: '客户在 1688 取消' }) as Record<string, unknown>;
    expect(cancelled.status).toBe('cancelled');
    expect(String(cancelled.remark)).toContain('[取消] 客户在 1688 取消');

    const finance = repositories.getOrderFinanceSummary(orderId);
    expect(Number(finance?.receivable_cents ?? -1)).toBe(0);
    expect(Number(finance?.received_cents ?? -1)).toBe(0);
    expect(Number(finance?.outstanding_cents ?? -1)).toBe(0);

    // 默认列表与汇总都不再出现这单。
    const after = service.list();
    expect(after.rows.length).toBe(0);
    expect(after.totals.receivableCents).toBe(0);
    expect(after.totals.outstandingCents).toBe(0);

    // 明确筛选「已取消」仍可查。
    const filtered = service.list({ statuses: ['cancelled'] });
    expect(filtered.rows.length).toBe(1);
    expect(String((filtered.rows[0] as Record<string, unknown>).status)).toBe('cancelled');

    // 状态计数与渠道数不计入，单独暴露 cancelled 数量。
    const stats = service.stats();
    expect(stats.counts.all).toBe(0);
    expect(stats.counts.pending_stock ?? 0).toBe(0);
    expect(stats.counts.cancelled).toBe(1);
    expect(stats.channelCounts.online).toBe(0);

    // 财务页订单应收不再列出。
    const financeList = new FinanceRepository(database).list({});
    expect(financeList.total).toBe(0);
    expect(financeList.stats.receivableCents).toBe(0);
  });

  it('已有收款的订单不能取消', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, {
      receipts: [{ receivedAt: '2026-12-10', amountCents: 126000, paymentMethod: '线上收款', payeeName: '', note: '' }],
    });
    expect(() => service.cancel(orderId)).toThrow('已有收款');
    expect(String((service.get(orderId) as Record<string, unknown>).status)).toBe('pending_stock');
  });

  it('已发货订单不能取消', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database, { quick: true, orderNo: '3317224656315056481' });
    expect(String((service.get(orderId) as Record<string, unknown>).status)).toBe('shipped');
    expect(() => service.cancel(orderId)).toThrow('已发货');
  });

  it('重复取消给出明确提示，不重复改状态', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database);
    service.cancel(orderId);
    expect(() => service.cancel(orderId)).toThrow('订单已取消');
  });

  it('取消后财务重算仍保持清零，不会把应收带回来', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const repositories = createRepositories(database);
    const orderId = seedOrder(database);
    service.cancel(orderId);
    const finance = new FinanceRepository(database);
    const summary = finance.recalculateOrderFinanceAtomic(orderId);
    expect(Number(summary.receivableCents)).toBe(0);
    expect(Number(summary.receivedCents)).toBe(0);
    // 订单本身的金额快照保留，便于回查。
    expect(Number((service.get(orderId) as Record<string, unknown>).amount_cents)).toBe(126000);
    expect(repositories.listOrders().rows.length).toBe(0);
  });

  it('取消后不能再记录收款或退款', () => {
    const database = freshDatabase();
    const service = buildService(database);
    const orderId = seedOrder(database);
    service.cancel(orderId);
    const financeService = new FinanceService({ database });
    expect(() => financeService.addOnlineReceipt(orderId, { receivedAt: '2026-12-10', amountCents: 10000 })).toThrow('订单已取消');
    expect(() => financeService.createRefund(orderId, { refundedAt: '2026-12-10', amountCents: 10000 })).toThrow('订单已取消');
  });
});

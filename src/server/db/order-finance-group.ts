import type { DatabaseSync } from 'node:sqlite';
import {
  calculateOutstandingCents,
  deriveFinancePaymentStatus,
  deriveInvoiceStatus,
  deriveProofStatus,
  type FinancePaymentStatus,
  type FinanceProofStatus,
  type InvoiceStatus,
  type PaymentProofStatus,
} from '../../shared/finance.js';

/**
 * 拆分/合并后的财务主单。
 * - 拆分单、被合并单的 finance_master_order_id 指向主单；
 * - 主单自身的 finance_master_order_id 保持为空；
 * - 财务列表、发货门槛、详情聚合都通过这里解析主单，避免重复统计。
 */
export interface FinanceGroupContext {
  masterOrderId: number;
  /** 主单在第一位，其余为挂在主单下的订单。 */
  orderIds: number[];
}

export interface OrderFinanceSnapshot {
  orderId: number;
  receivableCents: number;
  receivedCents: number;
  outstandingCents: number;
  refundedCents: number;
  paymentStatus: FinancePaymentStatus;
  proofStatus: FinanceProofStatus;
  invoiceStatus: InvoiceStatus;
}

function now(): string {
  return new Date().toISOString();
}

function numberValue(value: unknown, fallback = 0): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** 允许多级关联（历史脏数据）时也能稳定回到最顶层主单，避免死循环。 */
export function resolveFinanceMasterOrderId(database: DatabaseSync, orderId: number): number {
  let current = orderId;
  const seen = new Set<number>();
  for (let depth = 0; depth < 20; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const row = database
      .prepare('SELECT finance_master_order_id FROM orders WHERE id = ?')
      .get(current) as { finance_master_order_id?: unknown } | undefined;
    const masterId = row?.finance_master_order_id == null ? null : Number(row.finance_master_order_id);
    if (masterId == null || !Number.isSafeInteger(masterId) || masterId <= 0 || masterId === current) return current;
    current = masterId;
  }
  return current;
}

export function getFinanceGroupContext(database: DatabaseSync, orderId: number): FinanceGroupContext {
  const masterOrderId = resolveFinanceMasterOrderId(database, orderId);
  const children = database
    // merged / merged_back 是已合并归档的记录，不再参与财务组（金额已并入主单）。
    .prepare("SELECT id FROM orders WHERE finance_master_order_id = ? AND status NOT IN ('merged', 'merged_back') ORDER BY id")
    .all(masterOrderId) as Array<{ id?: unknown }>;
  const orderIds = [masterOrderId];
  for (const row of children) {
    const id = Number(row.id);
    if (Number.isSafeInteger(id) && id > 0 && !orderIds.includes(id)) orderIds.push(id);
  }
  return { masterOrderId, orderIds };
}

export function listFinanceGroupOrderIds(database: DatabaseSync, orderId: number): number[] {
  return getFinanceGroupContext(database, orderId).orderIds;
}

export function mapFinanceSnapshot(
  row: Record<string, unknown> | undefined,
  orderId: number,
): OrderFinanceSnapshot | undefined {
  if (!row) return undefined;
  return {
    orderId,
    receivableCents: numberValue(row.receivable_cents),
    receivedCents: numberValue(row.received_cents),
    outstandingCents: numberValue(row.outstanding_cents),
    refundedCents: numberValue(row.refunded_cents),
    paymentStatus: String(row.payment_status ?? 'unpaid') as FinancePaymentStatus,
    proofStatus: String(row.proof_status ?? 'none') as FinanceProofStatus,
    invoiceStatus: String(row.invoice_status ?? 'not_requested') as InvoiceStatus,
  };
}

export function getOrderFinanceSnapshot(database: DatabaseSync, orderId: number): OrderFinanceSnapshot | undefined {
  const row = database.prepare('SELECT * FROM order_finance WHERE order_id = ?').get(orderId) as Record<string, unknown> | undefined;
  return mapFinanceSnapshot(row, orderId);
}

/** 拆分时把原单财务快照（尤其是“原应收”）原样恢复，抵消 updateOrder 按新金额重算的影响。 */
export function restoreOrderFinanceSnapshot(
  database: DatabaseSync,
  orderId: number,
  snapshot: OrderFinanceSnapshot,
): void {
  database.prepare(`
    UPDATE order_finance
    SET receivable_cents = ?, received_cents = ?, outstanding_cents = ?, refunded_cents = ?,
      payment_status = ?, proof_status = ?, invoice_status = ?, updated_at = ?
    WHERE order_id = ?
  `).run(
    snapshot.receivableCents,
    snapshot.receivedCents,
    snapshot.outstandingCents,
    snapshot.refundedCents,
    snapshot.paymentStatus,
    snapshot.proofStatus,
    snapshot.invoiceStatus,
    now(),
    orderId,
  );
}

export function zeroOrderFinance(database: DatabaseSync, orderId: number): void {
  database.prepare(`
    UPDATE order_finance
    SET receivable_cents = 0, received_cents = 0, outstanding_cents = 0, refunded_cents = 0,
      payment_status = 'unpaid', proof_status = 'none', invoice_status = 'not_requested', updated_at = ?
    WHERE order_id = ?
  `).run(now(), orderId);
}

function sumReceipts(database: DatabaseSync, orderIds: readonly number[]): number {
  if (!orderIds.length) return 0;
  const row = database.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM finance_receipts WHERE order_id IN (${placeholders(orderIds.length)})`,
  ).get(...orderIds) as { total?: unknown } | undefined;
  return numberValue(row?.total);
}

function sumRefunds(database: DatabaseSync, orderIds: readonly number[]): number {
  if (!orderIds.length) return 0;
  const row = database.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM finance_refunds WHERE order_id IN (${placeholders(orderIds.length)})`,
  ).get(...orderIds) as { total?: unknown } | undefined;
  return numberValue(row?.total);
}

function groupProofStatus(database: DatabaseSync, orderIds: readonly number[]): FinanceProofStatus {
  if (!orderIds.length) return 'none';
  const rows = database.prepare(
    `SELECT status FROM payment_proofs WHERE order_id IN (${placeholders(orderIds.length)})`,
  ).all(...orderIds) as Array<{ status?: unknown }>;
  return deriveProofStatus(rows.map((row) => ({ status: String(row.status ?? 'pending') as PaymentProofStatus })));
}

function groupInvoiceStatus(database: DatabaseSync, orderIds: readonly number[]): InvoiceStatus {
  if (!orderIds.length) return 'not_requested';
  const rows = database.prepare(
    `SELECT status FROM finance_invoices WHERE order_id IN (${placeholders(orderIds.length)})`,
  ).all(...orderIds) as Array<{ status?: unknown }>;
  return deriveInvoiceStatus(rows.map((row) => ({ status: String(row.status) as Exclude<InvoiceStatus, 'not_requested'> })));
}

export function sumReceiptsForOrders(database: DatabaseSync, orderIds: readonly number[]): number {
  return sumReceipts(database, orderIds);
}

export function sumRefundsForOrders(database: DatabaseSync, orderIds: readonly number[]): number {
  return sumRefunds(database, orderIds);
}

function writeMasterAndClearChildren(
  database: DatabaseSync,
  masterOrderId: number,
  orderIds: readonly number[],
  totals: Pick<OrderFinanceSnapshot, 'receivableCents' | 'receivedCents' | 'refundedCents' | 'paymentStatus' | 'proofStatus' | 'invoiceStatus'>,
): Record<string, unknown> | undefined {
  const existing = database.prepare('SELECT 1 FROM order_finance WHERE order_id = ?').get(masterOrderId);
  if (!existing) {
    throw new Error('财务主单缺少 order_finance 记录');
  }
  const timestamp = now();
  database.prepare(`
    UPDATE order_finance
    SET receivable_cents = ?, received_cents = ?, outstanding_cents = ?, refunded_cents = ?,
      payment_status = ?, proof_status = ?, invoice_status = ?, updated_at = ?
    WHERE order_id = ?
  `).run(
    totals.receivableCents,
    totals.receivedCents,
    calculateOutstandingCents(totals.receivableCents, totals.receivedCents),
    totals.refundedCents,
    totals.paymentStatus,
    totals.proofStatus,
    totals.invoiceStatus,
    timestamp,
    masterOrderId,
  );
  for (const orderId of orderIds) {
    if (orderId !== masterOrderId) zeroOrderFinance(database, orderId);
  }
  return database.prepare('SELECT * FROM order_finance WHERE order_id = ?').get(masterOrderId) as Record<string, unknown> | undefined;
}

/** 合并时：按各订单当前 order_finance 快照汇总应收/已收/退款，写回主单并清零非主单。 */
export function aggregateOrderFinanceForMerge(
  database: DatabaseSync,
  masterOrderId: number,
  snapshots: readonly OrderFinanceSnapshot[],
): Record<string, unknown> | undefined {
  const orderIds = [masterOrderId, ...snapshots.map((snapshot) => snapshot.orderId).filter((id) => id !== masterOrderId)];
  const receivableCents = snapshots.reduce((sum, snapshot) => sum + snapshot.receivableCents, 0);
  const receivedCents = snapshots.reduce((sum, snapshot) => sum + snapshot.receivedCents, 0);
  const refundedCents = snapshots.reduce((sum, snapshot) => sum + snapshot.refundedCents, 0);
  if (receivedCents < 0) throw new Error('退款金额不能超过订单已收金额');
  const proofStatuses = snapshots
    .filter((snapshot) => snapshot.proofStatus !== 'none')
    .map((snapshot) => ({ status: snapshot.proofStatus as PaymentProofStatus }));
  const invoiceStatuses = snapshots
    .filter((snapshot) => snapshot.invoiceStatus !== 'not_requested')
    .map((snapshot) => ({ status: snapshot.invoiceStatus as Exclude<InvoiceStatus, 'not_requested'> }));
  return writeMasterAndClearChildren(database, masterOrderId, orderIds, {
    receivableCents,
    receivedCents,
    refundedCents,
    paymentStatus: deriveFinancePaymentStatus(receivableCents, receivedCents),
    proofStatus: deriveProofStatus(proofStatuses),
    invoiceStatus: deriveInvoiceStatus(invoiceStatuses),
  });
}

/**
 * 拆合后的日常重算：主单应收保持不变（拆分原单保留原应收；合并主单应收是各单汇总），
 * 已收/退款/水单/发票状态按整组实际记录重算，非主单 finance 始终保持清零。
 */
export function refreshGroupFinanceFromTransactions(
  database: DatabaseSync,
  orderId: number,
): Record<string, unknown> | undefined {
  const { masterOrderId, orderIds } = getFinanceGroupContext(database, orderId);
  if (orderIds.length <= 1) return undefined;
  const masterRow = database.prepare('SELECT * FROM order_finance WHERE order_id = ?').get(masterOrderId) as Record<string, unknown> | undefined;
  if (!masterRow) throw new Error('财务主单缺少 order_finance 记录');
  const receivableCents = numberValue(masterRow.receivable_cents);
  const refundedCents = sumRefunds(database, orderIds);
  const receivedCents = sumReceipts(database, orderIds) - refundedCents;
  if (receivedCents < 0) throw new Error('退款金额不能超过订单已收金额');
  return writeMasterAndClearChildren(database, masterOrderId, orderIds, {
    receivableCents,
    receivedCents,
    refundedCents,
    paymentStatus: deriveFinancePaymentStatus(receivableCents, receivedCents),
    proofStatus: groupProofStatus(database, orderIds),
    invoiceStatus: groupInvoiceStatus(database, orderIds),
  });
}

/** 给订单列表/详情展示用：有财务主单时始终返回主单摘要。 */
export function getFinanceMasterSummaryRow(database: DatabaseSync, orderId: number): Record<string, unknown> | undefined {
  const masterOrderId = resolveFinanceMasterOrderId(database, orderId);
  return database.prepare(`
    SELECT order_id, receivable_cents, received_cents, outstanding_cents, refunded_cents,
      CASE WHEN received_cents > receivable_cents THEN received_cents - receivable_cents ELSE 0 END AS overpaid_cents,
      payment_status, proof_status, invoice_status, updated_at
    FROM order_finance WHERE order_id = ?
  `).get(masterOrderId) as Record<string, unknown> | undefined;
}

/**
 * 拆分子单改价后同步主单：
 * 主单金额/应收 = 有效子单金额合计 + 主单运费；已收/退款/水单/发票状态按整组记录重算。
 */
export function syncSplitMasterAmountFromChildren(
  database: DatabaseSync,
  masterOrderId: number,
): Record<string, unknown> | undefined {
  const master = database
    .prepare('SELECT id, shipping_cents FROM orders WHERE id = ?')
    .get(masterOrderId) as Record<string, unknown> | undefined;
  if (!master) throw new Error('财务主单不存在');
  const childSum = database
    .prepare("SELECT COALESCE(SUM(amount_cents), 0) AS total FROM orders WHERE finance_master_order_id = ? AND status <> 'merged_back'")
    .get(masterOrderId) as { total?: unknown } | undefined;
  const receivableCents = numberValue(childSum?.total) + numberValue(master.shipping_cents);
  const timestamp = now();
  database
    .prepare('UPDATE orders SET amount_cents = ?, amount = ?, updated_at = ? WHERE id = ?')
    .run(receivableCents, receivableCents / 100, timestamp, masterOrderId);
  const { orderIds } = getFinanceGroupContext(database, masterOrderId);
  const refundedCents = sumRefunds(database, orderIds);
  const receivedCents = sumReceipts(database, orderIds) - refundedCents;
  if (receivedCents < 0) throw new Error('退款金额不能超过订单已收金额');
  return writeMasterAndClearChildren(database, masterOrderId, orderIds, {
    receivableCents,
    receivedCents,
    refundedCents,
    paymentStatus: deriveFinancePaymentStatus(receivableCents, receivedCents),
    proofStatus: groupProofStatus(database, orderIds),
    invoiceStatus: groupInvoiceStatus(database, orderIds),
  });
}

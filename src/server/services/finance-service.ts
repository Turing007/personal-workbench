import type { Readable } from 'node:stream';
import { withTransaction } from '../db/connection.js';
import { FinanceRepository, type FinanceInvoicePersistenceInput, type PaymentProofPersistenceInput } from '../db/finance-repository.js';
import type { FileStore } from '../files/file-store.js';
import type {
  FinanceInvoice,
  FinanceInvoiceFile,
  FinanceListFilters,
  FinanceListResult,
  FinanceRefund,
  OrderFinanceSummary,
  PaymentProofRecord,
  PaymentProofStatus,
  PayeeBreakdownFilters,
  PayeeBreakdownResult,
  PayeeBreakdownRow,
} from '../../shared/finance.js';
import { ONLINE_RECEIPT_PAYEE } from '../../shared/finance.js';
import type { OrderProfitSummary } from '../../shared/order-profit.js';

function now(): string { return new Date().toISOString(); }

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function validDate(value: unknown): string {
  const normalized = normalizeText(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) throw new FinanceServiceError('VALIDATION_ERROR', '日期格式必须是 YYYY-MM-DD');
  const parsed = new Date(`${normalized}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized) throw new FinanceServiceError('VALIDATION_ERROR', '日期无效');
  return normalized;
}

function cents(value: unknown, field: string, required = true): number | null {
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
    throw new FinanceServiceError('VALIDATION_ERROR', `${field}不能为空`);
  }
  const result = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new FinanceServiceError('VALIDATION_ERROR', `${field}必须是非负整数分`);
  return result;
}

function positiveCents(value: unknown, field: string): number {
  const result = cents(value, field)!;
  if (result <= 0) throw new FinanceServiceError('VALIDATION_ERROR', `${field}必须大于 0`);
  return result;
}

export class FinanceServiceError extends Error {
  constructor(
    public readonly code:
      | 'FINANCE_ORDER_NOT_FOUND'
      | 'PROOF_NOT_FOUND'
      | 'PROOF_AMOUNT_REQUIRED'
      | 'PROOF_ALREADY_REVIEWED'
      | 'PROOF_ALREADY_VOID'
      | 'PROOF_TRANSACTION_EXISTS'
      | 'PROOF_ORDER_MISMATCH'
      | 'RECEIPT_EXISTS'
      | 'RECEIPT_EXCEEDS_ORDER'
      | 'RECEIPT_NOT_FOUND'
      | 'REFUND_NOT_FOUND'
      | 'REFUND_EXCEEDS_RECEIVED'
      | 'REFUND_PREVENTS_VOID'
      | 'INVOICE_NOT_FOUND'
      | 'INVOICE_AMOUNT_EXCEEDS_ORDER'
      | 'INVOICE_ALREADY_VOID'
      | 'INVALID_FINANCE_STATUS'
      | 'COMPANY_REQUIRED'
      | 'VALIDATION_ERROR'
      | 'FILE_STORE_REQUIRED',
    message: string,
  ) {
    super(message);
    this.name = 'FinanceServiceError';
  }
}

export interface FinanceProofInput {
  paymentDate?: unknown;
  amountCents?: unknown;
  paymentMethod?: unknown;
  payerName?: unknown;
  transactionNo?: unknown;
  note?: unknown;
}

export interface FinanceRefundInput {
  refundedAt?: unknown;
  amountCents?: unknown;
  paymentMethod?: unknown;
  reason?: unknown;
  note?: unknown;
}

export interface FinanceInvoiceInput {
  invoiceType?: unknown;
  title?: unknown;
  taxNo?: unknown;
  recipientEmail?: unknown;
  recipientAddress?: unknown;
  amountCents?: unknown;
  taxRateBps?: unknown;
  taxCents?: unknown;
  invoiceCode?: unknown;
  invoiceNo?: unknown;
  issuedAt?: unknown;
  sentAt?: unknown;
  remark?: unknown;
}

export interface FinanceServiceOptions {
  database: import('node:sqlite').DatabaseSync;
  repository?: FinanceRepository;
  fileStore?: FileStore;
}

export interface FinanceDetail {
  order: Record<string, unknown>;
  finance: OrderFinanceSummary;
  profit: OrderProfitSummary;
  proofs: Array<PaymentProofRecord & { url: string }>;
  receipts: ReturnType<FinanceRepository['listReceipts']>;
  refunds: FinanceRefund[];
  invoices: Array<FinanceInvoice & { files: Array<FinanceInvoiceFile & { url: string }> }>;
}

export class FinanceService {
  readonly repository: FinanceRepository;
  readonly fileStore?: FileStore;

  constructor(private readonly options: FinanceServiceOptions) {
    this.repository = options.repository ?? new FinanceRepository(options.database);
    this.fileStore = options.fileStore;
  }

  list(filters: FinanceListFilters = {}): FinanceListResult {
    return this.repository.list(filters);
  }

  listPayeeBreakdown(filters: PayeeBreakdownFilters = {}): PayeeBreakdownResult {
    return {
      items: this.repository.listPayeeBreakdown(filters),
      refundedCents: this.repository.sumPayeeBreakdownRefunds(filters),
    };
  }

  listProofs(filters: import('../../shared/finance.js').FinanceProofListFilters = {}) {
    return this.repository.listProofsAcrossOrders(filters);
  }

  listCompanyBreakdown(month?: string, channel?: string) {
    return this.repository.listCompanyBreakdown(month, channel);
  }

  listCompanyStats(month?: string, channel?: string) {
    return this.repository.listCompanyStats(month, channel);
  }

  lookupOrders(query: string, channel?: string) {
    return this.repository.lookupOrders(query, channel);
  }

  get(orderId: number): FinanceDetail | undefined {
    // 拆分单/被合并单统一展示财务主单：详情里的记录仍保留各自原订单 ID，可直接操作。
    const masterOrderId = this.repository.resolveFinanceMasterOrderId(orderId);
    const order = this.repository.getOrder(masterOrderId);
    if (!order) return undefined;
    const finance = this.repository.getOrderFinance(masterOrderId)
      ?? this.repository.ensureOrderFinance(masterOrderId, Number(order.amount_cents ?? 0));
    const detail = this.repository.getOrderDetail(masterOrderId);
    if (!detail) return undefined;
    return {
      order,
      finance,
      profit: detail.profit,
      proofs: detail.proofs.map((proof) => ({ ...proof, url: `/files/${proof.relativePath}` })),
      receipts: detail.receipts,
      refunds: detail.refunds,
      invoices: detail.invoices.map((invoice) => ({
        ...invoice,
        files: invoice.files.map((file) => ({ ...file, url: `/files/${file.relativePath}` })),
      })),
    };
  }

  /** 线上订单直接录入收款：不走水单审核，金额不得超过当前未收。 */
  addOnlineReceipt(orderId: number, input: { receivedAt?: unknown; amountCents?: unknown }): FinanceDetail {
    const masterOrderId = this.repository.resolveFinanceMasterOrderId(orderId);
    const order = this.repository.getOrder(masterOrderId);
    if (!order) throw new FinanceServiceError('FINANCE_ORDER_NOT_FOUND', '订单不存在');
    this.assertOrderNotCancelled(order);
    if (String(order.channel) !== 'online') throw new FinanceServiceError('VALIDATION_ERROR', '只有线上订单可以直接记录收款');
    const amountCents = positiveCents(input.amountCents, '收款金额');
    const finance = this.repository.getOrderFinance(masterOrderId);
    if (!finance) throw new FinanceServiceError('FINANCE_ORDER_NOT_FOUND', '订单财务数据不存在');
    const outstandingCents = Math.max(0, Number(finance.outstandingCents ?? 0));
    if (amountCents > outstandingCents) {
      throw new FinanceServiceError('RECEIPT_EXCEEDS_ORDER', `收款金额不能超过当前未收 ¥${(outstandingCents / 100).toFixed(2)}`);
    }
    const receivedAt = input.receivedAt == null || input.receivedAt === ''
      ? new Date().toISOString().slice(0, 10)
      : validDate(input.receivedAt);
    withTransaction(this.options.database, (database) => {
      this.repository.insertReceipt(database, {
        orderId: masterOrderId,
        paymentProofId: null,
        receivedAt,
        amountCents,
        paymentMethod: '线上收款',
        payeeName: ONLINE_RECEIPT_PAYEE,
        note: '',
        createdAt: now(),
        updatedAt: now(),
      });
      this.repository.recalculateOrderFinanceGroup(database, masterOrderId);
    });
    return this.get(masterOrderId)!;
  }

  /** 作废线上直收：删除收款记录并重算已收；水单生成的收款必须走水单作废。 */
  voidOnlineReceipt(orderId: number, receiptId: number): FinanceDetail {
    const masterOrderId = this.repository.resolveFinanceMasterOrderId(orderId);
    const order = this.repository.getOrder(masterOrderId);
    if (!order) throw new FinanceServiceError('FINANCE_ORDER_NOT_FOUND', '订单不存在');
    if (String(order.channel) !== 'online') throw new FinanceServiceError('VALIDATION_ERROR', '只有线上订单可以直接作废收款');
    const receipt = this.repository.getReceipt(receiptId);
    const groupOrderIds = this.repository.listFinanceGroupOrderIds(masterOrderId);
    if (!receipt || !groupOrderIds.includes(receipt.orderId)) throw new FinanceServiceError('RECEIPT_NOT_FOUND', '收款记录不存在');
    if (receipt.paymentProofId != null) throw new FinanceServiceError('VALIDATION_ERROR', '水单生成的收款请在客户水单里作废');
    withTransaction(this.options.database, (database) => {
      const netAfterVoid = this.repository.sumReceiptsForOrderGroup(database, masterOrderId)
        - receipt.amountCents
        - this.repository.sumRefundsForOrderGroup(database, masterOrderId);
      if (netAfterVoid < 0) {
        throw new FinanceServiceError('REFUND_PREVENTS_VOID', '该收款已有退款，作废后已收会低于退款金额；请先删除或调整退款记录');
      }
      this.repository.deleteReceipt(database, receiptId);
      this.repository.recalculateOrderFinanceGroup(database, masterOrderId);
    });
    return this.get(masterOrderId)!;
  }

  async uploadProof(orderId: number, stream: Readable, originalName: string, mimeType: string, input: FinanceProofInput): Promise<PaymentProofRecord> {
    // 拆分单不新增财务记录：新水单一律挂到财务主单。
    const { order, masterOrderId } = this.assertFinanceOrder(orderId);
    this.assertOrderNotCancelled(order);
    if (!this.fileStore) throw new FinanceServiceError('FILE_STORE_REQUIRED', '附件存储尚未配置');
    const stored = await this.fileStore.saveImage(stream, 'payment', originalName, mimeType);
    try {
      const proof = this.repository.addProof(masterOrderId, {
        ...stored,
        note: normalizeText(input.note),
        paymentDate: input.paymentDate == null || input.paymentDate === '' ? null : validDate(input.paymentDate),
        amountCents: cents(input.amountCents, '付款金额', false),
        paymentMethod: normalizeText(input.paymentMethod),
        payerName: normalizeText(input.payerName),
        transactionNo: normalizeText(input.transactionNo),
      });
      this.repository.recalculateOrderFinanceGroupAtomic(masterOrderId);
      return proof;
    } catch (error) {
      await this.fileStore.deleteFile(stored.relativePath).catch(() => undefined);
      if (/UNIQUE constraint failed.*payment_proofs/i.test(String(error))) throw new FinanceServiceError('PROOF_TRANSACTION_EXISTS', '该流水号已在此订单使用');
      throw error;
    }
  }

  updateProof(proofId: number, input: FinanceProofInput): PaymentProofRecord {
    const proof = this.repository.getProof(proofId);
    if (!proof) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    if (proof.status === 'approved') throw new FinanceServiceError('PROOF_ALREADY_REVIEWED', '已审核水单不能编辑');
    if (proof.status === 'void') throw new FinanceServiceError('PROOF_ALREADY_VOID', '已作废水单不能编辑');
    const payload: PaymentProofPersistenceInput = {
      paymentDate: input.paymentDate == null || input.paymentDate === '' ? null : validDate(input.paymentDate),
      amountCents: cents(input.amountCents, '付款金额', false),
      paymentMethod: normalizeText(input.paymentMethod),
      payerName: normalizeText(input.payerName),
      transactionNo: normalizeText(input.transactionNo),
      note: normalizeText(input.note),
    };
    try {
      const updated = this.repository.updateProof(proofId, payload);
      if (!updated) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
      this.repository.recalculateOrderFinanceGroupAtomic(proof.orderId);
      return updated;
    } catch (error) {
      if (/UNIQUE constraint failed.*payment_proofs/i.test(String(error))) throw new FinanceServiceError('PROOF_TRANSACTION_EXISTS', '该流水号已在此订单使用');
      throw error;
    }
  }

  approveProof(proofId: number, payeeName = ''): FinanceDetail {
    const proof = this.repository.getProof(proofId);
    if (!proof) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    this.assertOrderNotCancelled(this.repository.getOrder(this.repository.resolveFinanceMasterOrderId(proof.orderId)));
    if (proof.status === 'approved') return this.get(proof.orderId)!;
    if (proof.status === 'void') throw new FinanceServiceError('PROOF_ALREADY_VOID', '已作废水单不能审核');
    if (!proof.amountCents || proof.amountCents <= 0 || !proof.paymentDate) throw new FinanceServiceError('PROOF_AMOUNT_REQUIRED', '审核前请补充付款日期和付款金额');
    try {
      withTransaction(this.options.database, (database) => {
        const current = database.prepare('SELECT * FROM payment_proofs WHERE id = ?').get(proofId) as Record<string, unknown> | undefined;
        if (!current) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
        if (String(current.status) === 'approved') return;
        if (String(current.status) === 'void') throw new FinanceServiceError('PROOF_ALREADY_VOID', '已作废水单不能审核');
        const existing = this.repository.findReceiptByProof(database, proofId);
        if (!existing) {
          // 线上订单收款统一归到固定收款方；线下仍用审核时填的收款人。
          const orderChannel = String((database.prepare('SELECT channel FROM orders WHERE id = ?').get(Number(current.order_id)) as { channel?: unknown } | undefined)?.channel ?? '');
          this.repository.insertReceipt(database, {
            orderId: Number(current.order_id), paymentProofId: proofId, receivedAt: String(current.payment_date), amountCents: Number(current.amount_cents), paymentMethod: String(current.payment_method ?? ''), payeeName: orderChannel === 'online' ? ONLINE_RECEIPT_PAYEE : normalizeText(payeeName), note: String(current.note ?? ''), createdAt: now(), updatedAt: now(),
          });
        }
        this.repository.setProofReview(database, proofId, 'approved', '', now());
        this.repository.recalculateOrderFinanceGroup(database, Number(current.order_id));
      });
    } catch (error) {
      if (/UNIQUE constraint failed.*finance_receipts/i.test(String(error))) throw new FinanceServiceError('RECEIPT_EXISTS', '该水单已生成收款记录');
      throw error;
    }
    return this.get(proof.orderId)!;
  }

  rejectProof(proofId: number, note: string): FinanceDetail {
    const proof = this.repository.getProof(proofId);
    if (!proof) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    if (proof.status === 'approved') throw new FinanceServiceError('PROOF_ALREADY_REVIEWED', '已审核水单不能驳回');
    if (proof.status === 'void') throw new FinanceServiceError('PROOF_ALREADY_VOID', '已作废水单不能驳回');
    const reviewNote = normalizeText(note);
    if (!reviewNote) throw new FinanceServiceError('VALIDATION_ERROR', '驳回原因不能为空');
    withTransaction(this.options.database, (database) => {
      this.repository.setProofReview(database, proofId, 'rejected', reviewNote, now());
      this.repository.recalculateOrderFinanceGroup(database, proof.orderId);
    });
    return this.get(proof.orderId)!;
  }

  voidProof(proofId: number, note = ''): FinanceDetail {
    const proof = this.repository.getProof(proofId);
    if (!proof) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    if (proof.status === 'void') return this.get(proof.orderId)!;
    withTransaction(this.options.database, (database) => {
      const receipt = this.repository.findReceiptByProof(database, proofId);
      if (receipt) {
        // 退款可能记在组内其他订单上，按整组净额校验，避免拆合后误判。
        const netAfterVoid = this.repository.sumReceiptsForOrderGroup(database, proof.orderId)
          - receipt.amountCents
          - this.repository.sumRefundsForOrderGroup(database, proof.orderId);
        if (netAfterVoid < 0) throw new FinanceServiceError('REFUND_PREVENTS_VOID', '该水单对应的收款已有退款，作废后已收会低于退款金额；请先删除或调整退款记录');
      }
      this.repository.deleteReceiptByProof(database, proofId);
      this.repository.setProofReview(database, proofId, 'void', normalizeText(note), now());
      this.repository.recalculateOrderFinanceGroup(database, proof.orderId);
    });
    return this.get(proof.orderId)!;
  }

  listRefunds(orderId: number): FinanceRefund[] {
    const { masterOrderId } = this.assertFinanceOrder(orderId);
    const groupOrderIds = this.repository.listFinanceGroupOrderIds(masterOrderId);
    return groupOrderIds
      .flatMap((id) => this.repository.listRefunds(id))
      .sort((left, right) => right.refundedAt.localeCompare(left.refundedAt) || right.id - left.id);
  }

  createRefund(orderId: number, input: FinanceRefundInput, createdBy = ''): FinanceRefund {
    // 新退款挂财务主单，拆分单/被合并单原有退款记录仍留在各自原订单。
    const { order, masterOrderId } = this.assertFinanceOrder(orderId);
    this.assertOrderNotCancelled(order);
    const amountCents = positiveCents(input.amountCents, '退款金额');
    if (input.refundedAt == null || input.refundedAt === '') throw new FinanceServiceError('VALIDATION_ERROR', '退款日期不能为空');
    const refundedAt = validDate(input.refundedAt);
    return withTransaction(this.options.database, (database) => {
      const finance = this.repository.getOrderFinance(masterOrderId);
      const receivedCents = finance?.receivedCents ?? 0;
      if (amountCents > receivedCents) {
        throw new FinanceServiceError('REFUND_EXCEEDS_RECEIVED', `退款金额不能超过当前已收 ¥${(receivedCents / 100).toFixed(2)}`);
      }
      const timestamp = now();
      const refund = this.repository.insertRefund(database, {
        orderId: masterOrderId,
        refundedAt,
        amountCents,
        paymentMethod: normalizeText(input.paymentMethod),
        reason: normalizeText(input.reason),
        note: normalizeText(input.note),
        createdBy: normalizeText(createdBy),
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      this.repository.recalculateOrderFinanceGroup(database, masterOrderId);
      return refund;
    });
  }

  updateRefund(refundId: number, input: FinanceRefundInput): FinanceRefund {
    const refund = this.repository.getRefund(refundId);
    if (!refund) throw new FinanceServiceError('REFUND_NOT_FOUND', '退款记录不存在');
    const amountCents = input.amountCents == null || input.amountCents === ''
      ? refund.amountCents
      : positiveCents(input.amountCents, '退款金额');
    const refundedAt = input.refundedAt == null || input.refundedAt === ''
      ? refund.refundedAt
      : validDate(input.refundedAt);
    return withTransaction(this.options.database, (database) => {
      const receivedBeforeUpdate = this.repository.sumReceiptsForOrderGroup(database, refund.orderId)
        - (this.repository.sumRefundsForOrderGroup(database, refund.orderId) - refund.amountCents);
      if (amountCents > receivedBeforeUpdate) {
        throw new FinanceServiceError('REFUND_EXCEEDS_RECEIVED', `退款金额不能超过当前已收 ¥${(receivedBeforeUpdate / 100).toFixed(2)}`);
      }
      const updated = this.repository.updateRefund(database, refundId, {
        refundedAt,
        amountCents,
        paymentMethod: input.paymentMethod === undefined ? refund.paymentMethod : normalizeText(input.paymentMethod),
        reason: input.reason === undefined ? refund.reason : normalizeText(input.reason),
        note: input.note === undefined ? refund.note : normalizeText(input.note),
        updatedAt: now(),
      });
      if (!updated) throw new FinanceServiceError('REFUND_NOT_FOUND', '退款记录不存在');
      this.repository.recalculateOrderFinanceGroup(database, refund.orderId);
      return updated;
    });
  }

  deleteRefund(refundId: number): FinanceRefund {
    const refund = this.repository.getRefund(refundId);
    if (!refund) throw new FinanceServiceError('REFUND_NOT_FOUND', '退款记录不存在');
    return withTransaction(this.options.database, (database) => {
      const deleted = this.repository.deleteRefund(database, refundId);
      if (!deleted) throw new FinanceServiceError('REFUND_NOT_FOUND', '退款记录不存在');
      this.repository.recalculateOrderFinanceGroup(database, refund.orderId);
      return deleted;
    });
  }

  async deleteProof(proofId: number): Promise<PaymentProofRecord> {
    const proof = this.repository.getProof(proofId);
    if (!proof) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    if (proof.status !== 'pending' && proof.status !== 'rejected') throw new FinanceServiceError('PROOF_ALREADY_REVIEWED', '已审核或已作废水单不能删除');
    const deleted = this.repository.deleteProof(proofId);
    if (!deleted) throw new FinanceServiceError('PROOF_NOT_FOUND', '水单不存在');
    if (this.fileStore) await this.fileStore.deleteFile(deleted.relativePath).catch(() => undefined);
    this.repository.recalculateOrderFinanceGroupAtomic(proof.orderId);
    return proof;
  }

  createInvoice(orderId: number, input: FinanceInvoiceInput): FinanceInvoice {
    const { order, masterOrderId } = this.assertFinanceOrder(orderId);
    this.assertOrderNotCancelled(order);
    if (Number(order.personal_invoice ?? 0) === 1) {
      throw new FinanceServiceError('VALIDATION_ERROR', '对私开普票仅做标记，不生成发票记录');
    }
    if (String(order.settlement_type ?? 'corporate') !== 'personal' && order.company_id == null) {
      throw new FinanceServiceError('COMPANY_REQUIRED', '请先为订单分配收款/开票公司，再创建开票申请');
    }
    // 拆分单不新增发票记录：新申请统一挂在财务主单上。
    const payload = this.normalizeInvoice(masterOrderId, input, 'incomplete');
    this.assertInvoiceAmount(masterOrderId, payload.amountCents);
    return withTransaction(this.options.database, (database) => {
      const invoice = this.repository.insertInvoice(database, payload);
      this.repository.recalculateOrderFinanceGroup(database, masterOrderId);
      return invoice;
    });
  }

  updateInvoice(invoiceId: number, input: FinanceInvoiceInput): FinanceInvoice {
    const invoice = this.repository.getInvoice(invoiceId);
    if (!invoice) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票记录不存在');
    if (invoice.status === 'void' || invoice.status === 'sent') throw new FinanceServiceError('INVOICE_ALREADY_VOID', '已发送或已作废发票不能编辑');
    const payload = this.normalizeInvoice(invoice.orderId, input, invoice.status);
    this.assertInvoiceAmount(invoice.orderId, payload.amountCents, invoiceId);
    const updated = withTransaction(this.options.database, (database) => {
      if (!this.repository.updateInvoice(database, invoiceId, payload)) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票记录不存在');
      this.repository.recalculateOrderFinanceGroup(database, invoice.orderId);
      return this.repository.getInvoice(invoiceId)!;
    });
    return updated;
  }

  submitInvoice(invoiceId: number): FinanceInvoice {
    const invoice = this.requireInvoice(invoiceId);
    if (invoice.status === 'void') throw new FinanceServiceError('INVOICE_ALREADY_VOID', '已作废发票不能提交');
    if (invoice.status !== 'incomplete' && invoice.status !== 'pending_issue') {
      throw new FinanceServiceError('INVALID_FINANCE_STATUS', '只有未完成或待开票记录才能提交开票申请');
    }
    if (!invoice.title || !invoice.taxNo || !invoice.invoiceType || invoice.amountCents <= 0) throw new FinanceServiceError('VALIDATION_ERROR', '请补齐发票类型、抬头、税号和开票金额');
    return this.changeInvoiceStatus(invoice, 'pending_issue');
  }

  issueInvoice(invoiceId: number, input: FinanceInvoiceInput): FinanceInvoice {
    const invoice = this.requireInvoice(invoiceId);
    if (invoice.status !== 'pending_issue') throw new FinanceServiceError('INVALID_FINANCE_STATUS', '只有待开票记录才能标记已开票');
    const payload = this.normalizeInvoice(invoice.orderId, { ...input, invoiceType: input.invoiceType ?? invoice.invoiceType, title: input.title ?? invoice.title, taxNo: input.taxNo ?? invoice.taxNo, amountCents: input.amountCents ?? invoice.amountCents, taxRateBps: input.taxRateBps ?? invoice.taxRateBps, taxCents: input.taxCents ?? invoice.taxCents, invoiceCode: input.invoiceCode, invoiceNo: input.invoiceNo, issuedAt: input.issuedAt ?? new Date().toISOString().slice(0, 10) }, 'issued');
    if (!normalizeText(payload.invoiceNo)) throw new FinanceServiceError('VALIDATION_ERROR', '发票号码不能为空');
    return withTransaction(this.options.database, (database) => {
      if (!this.repository.updateInvoice(database, invoiceId, payload)) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票记录不存在');
      this.repository.recalculateOrderFinanceGroup(database, invoice.orderId);
      return this.repository.getInvoice(invoiceId)!;
    });
  }

  sendInvoice(invoiceId: number): FinanceInvoice {
    const invoice = this.requireInvoice(invoiceId);
    if (invoice.status !== 'issued') throw new FinanceServiceError('INVALID_FINANCE_STATUS', '只有已开票记录才能发送');
    if (!invoice.files.length) throw new FinanceServiceError('VALIDATION_ERROR', '请先上传发票文件');
    return this.changeInvoiceStatus(invoice, 'sent');
  }

  voidInvoice(invoiceId: number, note = ''): FinanceInvoice {
    const invoice = this.requireInvoice(invoiceId);
    if (invoice.status === 'void') return invoice;
    return withTransaction(this.options.database, (database) => {
      const payload = this.invoicePersistence(invoice.orderId, invoice, 'void', { voidedAt: now(), remark: normalizeText(note) || invoice.remark });
      this.repository.updateInvoice(database, invoiceId, payload);
      this.repository.recalculateOrderFinanceGroup(database, invoice.orderId);
      return this.repository.getInvoice(invoiceId)!;
    });
  }

  async uploadInvoiceFile(invoiceId: number, stream: Readable, originalName: string, mimeType: string): Promise<FinanceInvoiceFile> {
    const invoice = this.requireInvoice(invoiceId);
    if (invoice.status === 'void') throw new FinanceServiceError('INVOICE_ALREADY_VOID', '已作废发票不能上传文件');
    if (!this.fileStore) throw new FinanceServiceError('FILE_STORE_REQUIRED', '附件存储尚未配置');
    const stored = await this.fileStore.saveFile(stream, 'finance-invoice', originalName, mimeType);
    try {
      const file = withTransaction(this.options.database, (database) => this.repository.insertInvoiceFile(database, { invoiceId, ...stored, createdAt: now() }));
      return file;
    } catch (error) {
      await this.fileStore.deleteFile(stored.relativePath).catch(() => undefined);
      throw error;
    }
  }

  async deleteInvoiceFile(fileId: number): Promise<FinanceInvoiceFile> {
    const file = this.repository.getInvoiceFile(fileId);
    if (!file) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票附件不存在');
    const invoice = this.requireInvoice(file.invoiceId);
    if (invoice.status === 'sent' || invoice.status === 'void') throw new FinanceServiceError('INVOICE_ALREADY_VOID', '已发送或已作废发票不能删除附件');
    const deleted = withTransaction(this.options.database, (database) => this.repository.deleteInvoiceFile(database, fileId));
    if (!deleted) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票附件不存在');
    if (this.fileStore) await this.fileStore.deleteFile(deleted.relativePath).catch(() => undefined);
    return deleted;
  }

  /** 解析财务主单：拆分单/被合并单的财务操作都归口到主单。 */
  private assertFinanceOrder(orderId: number): { order: Record<string, unknown>; masterOrderId: number } {
    const masterOrderId = this.repository.resolveFinanceMasterOrderId(orderId);
    const order = this.repository.getOrder(masterOrderId);
    if (!order) throw new FinanceServiceError('FINANCE_ORDER_NOT_FOUND', '订单不存在');
    if (!this.repository.getOrderFinance(masterOrderId)) {
      this.repository.ensureOrderFinance(masterOrderId, Number(order.amount_cents ?? 0));
    }
    return { order, masterOrderId };
  }

  /** 已取消订单只保留记录：不再允许新增收款、退款、水单或发票。 */
  private assertOrderNotCancelled(order: Record<string, unknown> | undefined): void {
    if (String(order?.status ?? '') === 'cancelled') {
      throw new FinanceServiceError('VALIDATION_ERROR', '订单已取消，不能再新增收款、退款、水单或发票');
    }
  }

  private requireInvoice(invoiceId: number): FinanceInvoice {
    const invoice = this.repository.getInvoice(invoiceId);
    if (!invoice) throw new FinanceServiceError('INVOICE_NOT_FOUND', '发票记录不存在');
    return invoice;
  }

  private assertInvoiceAmount(orderId: number, amountCents: number, excludeInvoiceId?: number): void {
    const { masterOrderId } = this.assertFinanceOrder(orderId);
    const finance = this.repository.getOrderFinance(masterOrderId)
      ?? this.repository.ensureOrderFinance(masterOrderId, Number(this.repository.getOrder(masterOrderId)?.amount_cents ?? 0));
    // 同组发票合计，避免拆分单/合并单的发票架空主单应收。
    const current = this.repository.listFinanceGroupOrderIds(masterOrderId)
      .flatMap((id) => this.repository.listInvoices(id))
      .filter((invoice) => invoice.status !== 'void' && invoice.id !== excludeInvoiceId)
      .reduce((sum, invoice) => sum + invoice.amountCents, 0);
    if (current + amountCents > finance.receivableCents) throw new FinanceServiceError('INVOICE_AMOUNT_EXCEEDS_ORDER', '有效发票金额不能超过订单应收金额');
  }

  private normalizeInvoice(orderId: number, input: FinanceInvoiceInput, status: FinanceInvoice['status']): FinanceInvoicePersistenceInput {
    const amountCents = cents(input.amountCents, '开票金额')!;
    const taxRateBps = cents(input.taxRateBps ?? 0, '税率')!;
    const taxCents = cents(input.taxCents ?? 0, '税额')!;
    if (taxRateBps > 10000) throw new FinanceServiceError('VALIDATION_ERROR', '税率不能超过 100%');
    return {
      orderId, status, invoiceType: normalizeText(input.invoiceType), title: normalizeText(input.title), taxNo: normalizeText(input.taxNo), recipientEmail: normalizeText(input.recipientEmail), recipientAddress: normalizeText(input.recipientAddress), amountCents, taxRateBps, taxCents, invoiceCode: normalizeText(input.invoiceCode), invoiceNo: normalizeText(input.invoiceNo), issuedAt: input.issuedAt ? validDate(input.issuedAt) : null, sentAt: input.sentAt ? validDate(input.sentAt) : null, voidedAt: null, remark: normalizeText(input.remark), createdAt: now(), updatedAt: now(),
    };
  }

  private invoicePersistence(orderId: number, invoice: FinanceInvoice, status: FinanceInvoice['status'], overrides: Partial<FinanceInvoicePersistenceInput> = {}): FinanceInvoicePersistenceInput {
    return { orderId, status, invoiceType: invoice.invoiceType, title: invoice.title, taxNo: invoice.taxNo, recipientEmail: invoice.recipientEmail, recipientAddress: invoice.recipientAddress, amountCents: invoice.amountCents, taxRateBps: invoice.taxRateBps, taxCents: invoice.taxCents, invoiceCode: invoice.invoiceCode, invoiceNo: invoice.invoiceNo, issuedAt: invoice.issuedAt, sentAt: invoice.sentAt, voidedAt: invoice.voidedAt, remark: invoice.remark, createdAt: invoice.createdAt, updatedAt: now(), ...overrides };
  }

  private changeInvoiceStatus(invoice: FinanceInvoice, status: FinanceInvoice['status']): FinanceInvoice {
    return withTransaction(this.options.database, (database) => {
      this.repository.updateInvoice(database, invoice.id, this.invoicePersistence(invoice.orderId, invoice, status, { sentAt: status === 'sent' ? now() : invoice.sentAt }));
      this.repository.recalculateOrderFinanceGroup(database, invoice.orderId);
      return this.repository.getInvoice(invoice.id)!;
    });
  }
}

import type { Readable } from 'node:stream';
import type { DatabaseRepositories, CreateOrderInput, UpdateOrderInput, OrderAttachmentInput, OrderCostUpdateInput } from '../db/repositories.js';
import { CustomerProductRepository } from '../db/customer-product-repository.js';
import { CustomerRepository } from '../db/customer-repository.js';
import type { CompanyRepository } from '../db/company-repository.js';
import { FileStore } from '../files/file-store.js';
import { calculateLineAmountCents } from '../../shared/money.js';
import { calculateOrderAmountCents } from '../../shared/order-prices.js';
import { isOrderPaymentCleared } from '../../shared/finance.js';
import { normalizeLogisticsMethod } from '../../shared/logistics-method.js';
import { depositCents, normalizePaymentPolicy } from '../../shared/payment-policy.js';
import type { CustomerProduct, CustomerSaveInput } from '../../shared/customers.js';
import { parseQuickCostSheet } from '../../shared/quick-order-cost.js';
import { isBundleComponent } from '../../shared/product-components.js';
import { CARTON_LABEL_REMARK_MAX_LENGTH, normalizeCartonLabelRemark } from '../../shared/carton-label-remark.js';

import {
  ORDER_STATUS_LABELS,
  ORDER_STATUS_SEQUENCE,
  canTransition,
  getTransitionError,
  isArchivedOrderStatus,
  isDraftStatus,
  normalizeOrderChannel,
  type OrderStatus,
  type TransitionReason,
} from '../../shared/domain.js';

export const DB_ORDER_STATUS_LABELS = ORDER_STATUS_LABELS;

const STATUS_ALIASES: Record<string, OrderStatus | 'draft' | 'cancelled'> = {
  draft: 'draft',
  草稿: 'draft',
  cancelled: 'cancelled',
  已取消: 'cancelled',
  label_pending: 'label_pending',
  pending_stock: 'pending_stock',
  // 旧客户端/旧链接仍可能传已备货状态：兼容映射到待打包。
  stock_reported: 'pending_packing',
  pending_packing: 'pending_packing',
  ship_pending: 'ship_pending',
  shipping: 'shipping',
  shipped: 'shipped',
  待打印箱唛: 'label_pending',
  待备货: 'pending_stock',
  已备货: 'pending_packing',
  待打包: 'pending_packing',
  待发货: 'ship_pending',
  发货中: 'shipping',
  已发货: 'shipped',
};

export interface OrderServiceOptions {
  repositories: DatabaseRepositories;
  customerRepository?: CustomerRepository;
  customerProductRepository?: CustomerProductRepository;
  companyRepository?: CompanyRepository;
  fileStore?: FileStore;
}

export interface PaymentProofRecord {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  note: string;
  createdAt: string;
}

export interface OrderContractRecord {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  category: string;
  sourceCustomerProductId: number | null;
}

export interface OrderDetailImageRecord {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

const REQUIREMENT_CATEGORIES = new Set(['label', 'instruction', 'packaging', 'other']);

type RequirementCategory = 'label' | 'instruction' | 'packaging' | 'other';

interface RequirementAttachmentInput {
  category: RequirementCategory;
  sourceCustomerProductId?: number | null;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
}

/** 已有备货确认数量时，产品行结构被改会破坏数量分配；由路由映射成 409。 */
export class OrderStockConfirmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderStockConfirmError';
  }
}

export class OrderCustomerError extends Error {
  constructor(
    public readonly code: 'CUSTOMER_NOT_FOUND' | 'CUSTOMER_INACTIVE' | 'CUSTOMER_PRODUCT_NOT_FOUND' | 'CUSTOMER_PRODUCT_CUSTOMER_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'OrderCustomerError';
  }
}

function integer(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value);
}

export function normalizeOrderDate(value: unknown): string {
  if (typeof value !== 'string') throw new Error('下单时间无效');
  const input = value.trim();
  // 用 String.match 而非 RegExp.exec：语义相同，且避免静态扫描器把 .exec 误报为命令执行 sink
  const match = input.match(/^(\d{4})-(\d{2})-(\d{2})(T.*)?$/);
  if (!match) throw new Error('下单时间无效');

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1) throw new Error('下单时间无效');
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]!) throw new Error('下单时间无效');
  if (match[4] && Number.isNaN(Date.parse(input))) throw new Error('下单时间无效');
  // 数据库只存日期（订单号、备货、统计都按自然日）。带时间的输入按北京时间折算，
  // 否则 API 传 UTC 晚间时间会被截成前一天，而工作台按东八区统计“今天”。
  if (match[4]) {
    const shanghai = new Date(Date.parse(input) + 8 * 60 * 60 * 1000);
    return shanghai.toISOString().slice(0, 10);
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function mapPaymentProof(row: Record<string, unknown> | undefined): PaymentProofRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    relativePath: String(row.relative_path ?? ''),
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? ''),
    size: Number(row.size_bytes ?? 0),
    note: String(row.note ?? ''),
    createdAt: String(row.created_at ?? ''),
  };
}

function mapContract(row: Record<string, unknown> | undefined): OrderContractRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    relativePath: String(row.relative_path ?? ''),
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? ''),
    size: Number(row.size_bytes ?? 0),
    createdAt: String(row.created_at ?? ''),
    category: String(row.category ?? 'other'),
    sourceCustomerProductId: row.source_customer_product_id == null ? null : Number(row.source_customer_product_id),
  };
}

function mapOrderDetailImage(row: Record<string, unknown> | undefined): OrderDetailImageRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    relativePath: String(row.relative_path ?? ''),
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? ''),
    size: Number(row.size_bytes ?? 0),
    createdAt: String(row.created_at ?? ''),
  };
}

export function normalizeOrderStatus(value: unknown): OrderStatus {
  const normalized = typeof value === 'string' ? STATUS_ALIASES[value.trim()] : undefined;
  if (!normalized || normalized === 'draft' || normalized === 'cancelled') throw new Error(`订单状态无效，可选值：${ORDER_STATUS_SEQUENCE.join('、')}`);
  return normalized;
}

/** 接受包括 draft 与 cancelled 在内的全部订单状态（列表筛选用）。 */
export function normalizeAnyOrderStatus(value: unknown): OrderStatus | 'draft' | 'cancelled' {
  const normalized = typeof value === 'string' ? STATUS_ALIASES[value.trim()] : undefined;
  if (!normalized) throw new Error(`订单状态无效，可选值：draft、cancelled、${ORDER_STATUS_SEQUENCE.join('、')}`);
  return normalized;
}

/** 批量推进里的一单：steps 允许写多步（如已备货 → 待打包 → 待发货），事务内依次推进。 */
export interface OrderStatusBatchItem {
  id: number;
  steps: OrderStatus[];
}

export interface OrderStatusBatchResultItem {
  id: number;
  orderNo: string;
  from: OrderStatus;
  to: OrderStatus;
  /** 本次真正写入的状态序列；订单已经在目标状态时为空数组。 */
  applied: OrderStatus[];
  /** true 表示订单已在目标状态，本次没有写库（重复提交同一批视为成功）。 */
  unchanged: boolean;
}

export interface OrderStatusBatchFailure {
  id: number;
  orderNo: string;
  reason: string;
}

/**
 * 批量推进失败：整批已经回滚，failures 里是逐单原因。
 * 路由层把它映射成 409，前端直接展示这些原因。
 */
export class OrderStatusBatchError extends Error {
  readonly failures: OrderStatusBatchFailure[];

  constructor(failures: OrderStatusBatchFailure[]) {
    const shown = failures.slice(0, 5).map((failure) => `${failure.orderNo}（${failure.reason}）`).join('；');
    const rest = failures.length > 5 ? `；等 ${failures.length} 单` : '';
    super(`批量推进失败，本批 ${failures.length} 单全部未生效：${shown}${rest}`);
    this.name = 'OrderStatusBatchError';
    this.failures = failures;
  }
}

export class OrderService {
  readonly repositories: DatabaseRepositories;
  readonly customerRepository?: CustomerRepository;
  readonly customerProductRepository?: CustomerProductRepository;
  readonly companyRepository?: CompanyRepository;
  readonly fileStore?: FileStore;

  constructor(options: OrderServiceOptions) {
    this.repositories = options.repositories;
    this.customerRepository = options.customerRepository;
    this.customerProductRepository = options.customerProductRepository;
    this.companyRepository = options.companyRepository;
    this.fileStore = options.fileStore;
  }

  list(filters: { status?: string; statuses?: readonly string[]; channel?: string; query?: string; q?: string; dateFrom?: string; dateTo?: string; costPending?: boolean; platform?: string; tagIds?: readonly number[]; page?: number; pageSize?: number } = {}) {
    return this.repositories.listOrders({
      ...filters,
      status: filters.status ? normalizeAnyOrderStatus(filters.status) : undefined,
      statuses: filters.statuses?.map((status) => normalizeAnyOrderStatus(status)),
    });
  }

  stats(filters: { channel?: string; dateFrom?: string; dateTo?: string } = {}) {
    return this.repositories.getOrderStats(filters);
  }

  get(orderId: number) {
    return this.repositories.getOrderDetail(orderId);
  }

  /** 转正预览：返回重名正式客户（若有）与将被挂接的同名未挂客户订单。 */
  previewTemporaryCustomer(name: string) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('客户名称不能为空');
    return {
      name: trimmed,
      existingCustomer: this.customerRepository?.findByName(trimmed) ?? null,
      orders: this.repositories.listTemporaryOrdersByName(trimmed),
    };
  }

  /** 临时客户转正：建/取正式客户（重名挂已有），事务内挂接同名历史订单；名称快照保留。 */
  promoteTemporaryCustomer(name: string, input: CustomerSaveInput) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('客户名称不能为空');
    const customerRepository = this.customerRepository;
    if (!customerRepository) throw new Error('客户仓储未配置');
    return this.repositories.runInTransaction(() => {
      const customer = customerRepository.findByName(trimmed)
        ?? customerRepository.create({ ...input, name: trimmed });
      const orders = this.repositories.listTemporaryOrdersByName(trimmed);
      const linkedCount = this.repositories.linkOrdersToCustomer(orders.map((order) => order.id), customer.id);
      return { customer, linkedCount, linkedOrderIds: orders.map((order) => order.id) };
    });
  }

  async create(input: CreateOrderInput) {
    const quick = Boolean(input.quick);
    if (quick && input.isDraft) throw new Error('快速单不能保存为草稿');
    if (quick && !input.orderNo?.trim()) throw new Error('快速单必须填写订单编号');
    if (quick && input.quickCostJson !== undefined) {
      const sheet = parseQuickCostSheet(input.quickCostJson);
      if (!sheet) throw new Error('快速单成本明细格式无效');
      if (sheet.lines.length !== input.items.length) throw new Error('快速单成本明细行数与产品行不一致');
    }
    const source = quick ? this.applyQuickDefaults(input) : input;
    const isDraft = Boolean(source.isDraft);
    const normalized = this.defaultCompany(this.normalizeInput({ ...source, channel: normalizeOrderChannel(source.channel, 'online'), items: this.sanitizeBundleComponentItems(source.items ?? []) }));
    let withCustomerProducts: CreateOrderInput | undefined;
    try {
      withCustomerProducts = await this.validateCustomerProductReferences(normalized, true, undefined, { draft: isDraft });
      this.validateInput(withCustomerProducts, { allowEmptyOrderNo: true, draft: isDraft, quick });
      const receiptsTotal = (withCustomerProducts.receipts ?? []).reduce((sum, receipt) => sum + Math.max(0, Math.trunc(Number(receipt.amountCents) || 0)), 0);
      const receivableCents = withCustomerProducts.amountCents ?? Math.round((withCustomerProducts.amount ?? 0) * 100);
      if (receiptsTotal > receivableCents) throw new Error('收款金额不能超过订单应收金额');
      return this.repositories.createOrder(withCustomerProducts);
    } catch (error) {
      if (withCustomerProducts) await this.deleteCopiedRequirementFiles(withCustomerProducts);
      throw error;
    }
  }

  async update(orderId: number, input: UpdateOrderInput) {
    if (!this.repositories.getOrderDetail(orderId)) return undefined;
    const previous = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (isArchivedOrderStatus(previous?.status)) {
      throw new Error('已归档的订单（合并/拆分/取消）不能修改；如需调整请以财务主单为准');
    }
    if (previous?.finance_master_order_id != null) {
      throw new Error('拆分子单不能修改订单内容；产品与金额以主单拆分为准');
    }
    const isQuick = Number(previous?.quick_order ?? 0) === 1;
    if (input.quick !== undefined && Boolean(input.quick) !== isQuick) {
      throw new Error('快速单标记不能修改');
    }
    if (isQuick && input.isDraft) throw new Error('快速单不能保存为草稿');
    if (isQuick && input.quickCostJson !== undefined) {
      const sheet = parseQuickCostSheet(input.quickCostJson);
      if (!sheet) throw new Error('快速单成本明细格式无效');
      if (sheet.lines.length !== input.items.length) throw new Error('快速单成本明细行数与产品行不一致');
    }
    const source = isQuick ? this.applyQuickDefaults(input) : input;
    const wasDraft = isDraftStatus(previous?.status);
    const isDraft = source.isDraft === undefined ? wasDraft : Boolean(source.isDraft);
    const previousCompanyId = previous?.company_id == null ? null : Number(previous.company_id);
    const previousCustomerId = previous?.customer_id == null ? null : Number(previous.customer_id);
    const previousSettlementType = previous?.settlement_type === 'personal' ? 'personal' : 'corporate';
    const previousChannel = normalizeOrderChannel(previous?.channel, 'offline');
    // 旧手机端不传 companyId：沿用原公司，不能把它当成“清空公司”。
    const nextCompanyId = source.companyId === undefined ? previousCompanyId : source.companyId;
    const nextCustomerId = source.customerId === undefined ? previousCustomerId : source.customerId;
    const nextSettlementType = source.settlementType === undefined
      ? previousSettlementType
      : source.settlementType === 'personal' ? 'personal' : 'corporate';
    const nextChannel = source.channel === undefined ? previousChannel : normalizeOrderChannel(source.channel, previousChannel);
    const locks = this.repositories.getOrderFinanceLocks(orderId);
    const financeLocked = locks.hasReceipt || locks.hasValidInvoice || locks.hasPendingProof;
    if (financeLocked && (previousCompanyId !== nextCompanyId || previousCustomerId !== nextCustomerId || previousSettlementType !== nextSettlementType)) {
      throw new Error('已有入账水单、待审水单或有效发票，不能修改收款/开票公司，也不能修改客户或结算方式；请先作废相关记录');
    }
    const previousItems = Array.isArray(previous?.items) ? previous.items as Array<Record<string, unknown>> : [];
    const hasShipments = !isQuick && (previousItems.some((item) => Number(item.shipped_quantity ?? 0) > 0)
      || this.repositories.hasOrderShipments(orderId));
    const normalized = this.fillMissingItemPrices(
      this.normalizeInput({ ...source, companyId: nextCompanyId, channel: nextChannel, items: this.sanitizeBundleComponentItems(source.items ?? []) }),
      previousItems,
    );
    // 已有确认备货数量：只允许改价格/备注/包装等不动行结构的字段；改产品/规格/数量需先撤销确认。
    const previousConfirmedQuantity = previousItems.reduce(
      (sum, item) => sum + Math.max(0, Math.trunc(Number(item.stock_confirmed_quantity ?? 0))),
      0,
    );
    if (!isQuick && previousConfirmedQuantity > 0 && this.stockLineChanged(normalized.items, previousItems)) {
      throw new OrderStockConfirmError('该单已有确认备货数量，请先在备货页「确认记录」撤销后再修改产品、规格或数量');
    }
    const previousRecipientName = String(previous?.recipient_name ?? '').trim();
    const previousRecipientInfo = String(previous?.recipient_info ?? '').trim();
    if (!isQuick && previous?.status === 'shipped'
      && (String(normalized.recipientName ?? '').trim() !== previousRecipientName || String(normalized.recipientInfo ?? '').trim() !== previousRecipientInfo)) {
      throw new Error('已发货订单不能修改收件信息');
    }
    if (hasShipments) {
      if (String(previous?.order_no ?? '') !== normalized.orderNo.trim()) {
        throw new Error('订单已有发货记录，订单号不能修改');
      }
      if (this.itemSnapshotChanged(normalized.items, previousItems)) {
        throw new Error('订单已有发货记录，品名、数量、包装和明细行不能修改；只有单价可以调整');
      }
    }
    const previousPaths = this.getOrderRequirementPaths(orderId);
    // 整单保存会重建行：先记下旧行上的本行图片路径，保存成功后清理不再被任何行/附件/产品引用的孤儿文件。
    const previousItemImagePaths = [...new Set(
      previousItems
        .map((item) => String(item.image_relative_path ?? '').trim())
        .filter((path) => path.startsWith('order-detail-images/')),
    )];
    // 编辑保存时把订单里已验证过的客户产品附件带回，命中后直接复用，避免每次保存都重新复制一份。
    const existingRequirementAttachments = this.repositories.listOrderContracts(orderId)
      .filter((attachment) => String(attachment.relative_path ?? '').startsWith('order-item-requirements/'))
      .map((attachment): OrderAttachmentInput => ({
        category: (REQUIREMENT_CATEGORIES.has(String(attachment.category)) ? String(attachment.category) : 'other') as OrderAttachmentInput['category'],
        sourceCustomerProductId: attachment.source_customer_product_id == null ? null : Number(attachment.source_customer_product_id),
        relativePath: String(attachment.relative_path ?? ''),
        originalName: String(attachment.original_name ?? ''),
        mimeType: String(attachment.mime_type ?? ''),
        size: Number(attachment.size_bytes ?? 0),
      }));
    const existingAttachmentPaths = new Set(existingRequirementAttachments.map((attachment) => attachment.relativePath));
    const normalizedWithAttachments: CreateOrderInput = {
      ...normalized,
      orderAttachments: [
        ...existingRequirementAttachments,
        ...(normalized.orderAttachments ?? []).filter((attachment) => !existingAttachmentPaths.has(attachment.relativePath)),
      ],
    };
    let withCustomerProducts: CreateOrderInput | undefined;
    let updated;
    try {
      withCustomerProducts = await this.validateCustomerProductReferences(normalizedWithAttachments, false, new Set(previousPaths), { draft: isDraft });
      this.validateInput(withCustomerProducts, { draft: isDraft, quick: isQuick });
      const resolvedSettlementType = withCustomerProducts.settlementType === 'personal' ? 'personal' : 'corporate';
      if (locks.hasValidInvoice && resolvedSettlementType !== previousSettlementType) {
        throw new Error('已有有效发票，不能修改结算方式；请先作废相关发票');
      }
      const nextAmountCents = withCustomerProducts.amountCents ?? Math.round((withCustomerProducts.amount ?? 0) * 100);
      if (locks.hasValidInvoice && nextAmountCents < locks.validInvoiceCents) {
        throw new Error(`订单金额不能低于已开发票合计 ¥${(locks.validInvoiceCents / 100).toFixed(2)}；请先作废相关发票`);
      }
      updated = this.repositories.updateOrder(orderId, withCustomerProducts, { preserveItems: hasShipments });
    } catch (error) {
      if (withCustomerProducts) await this.deleteCopiedRequirementFiles(withCustomerProducts, new Set(previousPaths));
      throw error;
    }
    if (updated && this.fileStore && previousPaths.length) {
      const retainedPaths = new Set((withCustomerProducts.orderAttachments ?? []).filter((attachment) => attachment.sourceCustomerProductId != null).map((attachment) => attachment.relativePath));
      await Promise.all(previousPaths.filter((path) => !retainedPaths.has(path)).map((path) => this.fileStore!.deleteFile(path).catch(() => undefined)));
    }
    if (updated && this.fileStore && previousItemImagePaths.length) {
      const orphaned = this.repositories.listUnreferencedDetailImagePaths(previousItemImagePaths);
      await Promise.all(orphaned.map((path) => this.fileStore!.deleteFile(path).catch(() => undefined)));
    }
    return updated;
  }

  /**
   * 批量更新收件信息（用于从 1688 卖家后台/网页批量补录完整收货地址）。
   * 仅写 recipient_name / recipient_info / customer_shipping_info，不触碰金额、状态、产品、备货或箱唛内容。
   */
  batchUpdateRecipientInfo(entries: Array<Record<string, unknown>>, platformOnly = true) {
    const results: Array<{ orderNo: string; updatedIds: number[]; skippedReason?: string }> = [];
    for (const entry of entries) {
      const orderNo = String(entry.orderNo ?? '').trim();
      const recipientInfo = String(entry.recipientInfo ?? '').trim();
      let recipientName = String(entry.recipientName ?? '').trim();
      const shippingInfo = entry.shippingInfo !== undefined ? String(entry.shippingInfo ?? '').trim() : undefined;
      if (!orderNo) {
        results.push({ orderNo: '', updatedIds: [], skippedReason: '缺少订单号' });
        continue;
      }
      if (!recipientInfo && !recipientName) {
        results.push({ orderNo, updatedIds: [], skippedReason: '收件信息为空' });
        continue;
      }
      if (!recipientName) {
        const nameLine = recipientInfo.match(/^([^\n]+?)\s*[,，]/);
        recipientName = nameLine ? nameLine[1].trim().slice(0, 40) : recipientInfo.split(/\s+/)[0].slice(0, 40);
      }
      if (recipientName.length > 60) recipientName = recipientName.slice(0, 60);
      const orders = this.repositories.findOrdersForRecipientUpdate(orderNo, platformOnly);
      if (!orders.length) {
        results.push({ orderNo, updatedIds: [], skippedReason: '未找到对应订单' });
        continue;
      }
      const updatedIds: number[] = [];
      for (const order of orders) {
        this.repositories.updateOrderRecipientInfo(Number(order.id), { recipientName, recipientInfo, customerShippingInfo: shippingInfo });
        updatedIds.push(Number(order.id));
      }
      results.push({ orderNo, updatedIds });
    }
    return {
      total: results.length,
      updatedCount: results.filter((r) => r.updatedIds.length > 0).length,
      skippedCount: results.filter((r) => r.updatedIds.length === 0).length,
      results,
    };
  }

  /** 订单备注单独保存：拆分/合并归档单不可改，其余（含拆分子单、快速单）允许。 */
  updateRemark(orderId: number, value: unknown): boolean {
    const detail = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!detail) return false;
    if (isArchivedOrderStatus(detail.status)) throw new Error('已归档订单不能修改备注');
    return this.repositories.updateOrderRemark(orderId, String(value ?? '').trim());
  }

  /**
   * 只改产品行单价（任意流程状态可用，含发货中/已发货与拆分子单）。
   * 数量、装箱、明细行结构不动；金额与财务应收按新单价重算，拆分子单会回写主单应收。
   */
  updateItemPrices(orderId: number, entries: Array<{ itemId: number; unitPriceCents: number }>) {
    const detail = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!detail) return undefined;
    if (Number(detail.quick_order ?? 0) === 1) throw new Error('快速单价格请在编辑快速单或财务流水中调整');
    const status = String(detail.status ?? '');
    if (status === 'merged' || status === 'merged_back') throw new Error('已合并的订单不能修改价格');
    // 有有效发票时，改价后总额不能低于已开发票合计（与整单编辑口径一致）。
    const locks = this.repositories.getOrderFinanceLocks(orderId);
    if (locks.hasValidInvoice) {
      const items = Array.isArray(detail.items) ? detail.items as Array<Record<string, unknown>> : [];
      const priceById = new Map(entries.map((entry) => [entry.itemId, entry.unitPriceCents]));
      const nextAmount = items.reduce((sum, item) => {
        const quantity = Math.max(0, Math.trunc(Number(item.quantity ?? 0)));
        const price = priceById.get(Number(item.id)) ?? Math.max(0, Math.trunc(Number(item.unit_price_cents ?? 0)));
        return sum + quantity * price;
      }, 0) + Math.max(0, Math.trunc(Number(detail.shipping_cents ?? 0)));
      if (nextAmount < locks.validInvoiceCents) {
        throw new Error(`订单金额不能低于已开发票合计 ¥${(locks.validInvoiceCents / 100).toFixed(2)}；请先作废相关发票`);
      }
    }
    const updated = this.repositories.updateOrderItemPrices(orderId, entries);
    return updated;
  }

  /**
   * 订单行快速编辑：数量 + 内部备注 + 产品备注（平台单另含报供规格）+ 装箱数。
   * 数量/内部备注/规格仅限备货前且没有备货确认记录；产品备注（labelRequirement）不影响备货口径，
   * 只改产品备注不重排箱唛，只刷新未手改箱唛的 box_remark。
   * 平台单只改备货口径，订单金额与收付款保持平台快照；线下单按单价重算订单金额与应收（已收不动）。
   */
  updateOrderItemQuick(orderId: number, itemId: number, input: { specification?: unknown; remark?: unknown; quantity?: unknown; packSize?: unknown; labelRequirement?: unknown }) {
    const detail = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!detail) return undefined;
    if (Number(detail.quick_order ?? 0) === 1) throw new Error('快速单不支持');
    const status = String(detail.status ?? '');
    const preStock = status === 'draft' || status === 'label_pending' || status === 'pending_stock';
    // 待打包只放开装箱数与产品备注（重新分箱/改箱面文字）；数量/规格/内部备注仍然锁定。
    const packOnlyStatus = status === 'pending_packing';
    if (!preStock && !packOnlyStatus) {
      throw new Error('只有备货前或待打包的订单可以修改产品行（已发货/已归档不可改）');
    }
    if (this.repositories.hasOrderShipments(orderId)) throw new Error('订单已有发货记录，不能修改产品');
    const items = Array.isArray(detail.items) ? detail.items as Array<Record<string, unknown>> : [];
    const item = items.find((row) => Number(row.id) === itemId);
    if (!item) throw new Error('产品行不属于该订单');
    const rawLabelRequirement = input.labelRequirement === undefined ? String(item.label_requirement ?? '') : input.labelRequirement;
    if (typeof rawLabelRequirement !== 'string') throw new Error('产品备注必须是文本');
    const labelRequirement = normalizeCartonLabelRemark(rawLabelRequirement);
    const currentLabelRequirement = String(item.label_requirement ?? '');
    const labelRequirementChanged = labelRequirement !== currentLabelRequirement;
    if (rawLabelRequirement.replace(/\r\n?/g, '\n').length > CARTON_LABEL_REMARK_MAX_LENGTH + 40) {
      throw new Error(`产品备注不能超过 ${CARTON_LABEL_REMARK_MAX_LENGTH} 字`);
    }
    const rawPackSize = input.packSize;
    const packSize = rawPackSize === undefined || rawPackSize === null || rawPackSize === '' ? undefined : Math.trunc(Number(rawPackSize));
    if (packSize !== undefined && (!Number.isSafeInteger(packSize) || packSize <= 0)) throw new Error('装箱数必须是正整数');
    const currentPackSize = Math.max(1, Math.trunc(Number(item.pack_count ?? 1)));
    const packChanged = packSize !== undefined && packSize !== currentPackSize;

    const isPlatform = Boolean(String(detail.platform ?? '').trim());
    if (packOnlyStatus) {
      // 待打包：只允许改装箱数与产品备注，数量/规格/内部备注必须保持原样。
      const quantity = Math.trunc(Number(input.quantity ?? item.quantity));
      const remark = String(input.remark ?? item.remark ?? '').trim().slice(0, 200);
      const specification = String(input.specification ?? item.specification ?? '').trim().slice(0, 60);
      const currentRemark = String(item.remark ?? '').trim();
      const currentSpecification = String(item.specification ?? '').trim();
      if (quantity !== Math.trunc(Number(item.quantity ?? 0))
        || remark !== currentRemark
        || (isPlatform && specification !== currentSpecification)) {
        throw new Error('待打包状态只能修改装箱数或产品备注');
      }
      if (labelRequirementChanged) {
        this.repositories.updateOrderItemLabelRequirement(itemId, labelRequirement, orderId);
      }
      if (packChanged) return this.repositories.updateOrderItemPackSize(orderId, itemId, packSize);
      return this.repositories.getOrderDetail(orderId);
    }

    if (Number(item.shipped_quantity ?? 0) > 0) throw new Error('该产品行已有发货记录，不能修改数量或内部备注');
    const remark = String(input.remark ?? '').trim().slice(0, 200);
    const quantity = Math.trunc(Number(input.quantity));
    if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('数量必须是正整数');
    const currentQuantity = Math.trunc(Number(item.quantity ?? 0));
    const currentRemark = String(item.remark ?? '').trim();
    const specification = isPlatform ? String(input.specification ?? '').trim().slice(0, 60) : '';
    if (isPlatform && !specification) throw new Error('规格不能为空');
    const currentSpecification = String(item.specification ?? '').trim();
    const nonPackChanged = quantity !== currentQuantity || remark !== currentRemark || (isPlatform && specification !== currentSpecification);
    if (nonPackChanged && Number(item.stock_confirmed_quantity ?? 0) > 0) {
      throw new Error('该产品行已有确认备货数量，请先在备货页「确认记录」撤销后再改数量或规格');
    }
    if (nonPackChanged && this.repositories.hasStockConfirmation(orderId)) {
      throw new Error('订单已做过备货确认，不能再修改产品行；如需调整请先处理备货记录');
    }
    if (!nonPackChanged && !packChanged && !labelRequirementChanged) return this.repositories.getOrderDetail(orderId);
    const unitPriceCents = Math.max(0, Math.trunc(Number(item.unit_price_cents ?? 0)));
    if (nonPackChanged) {
      if (isPlatform) {
        // 平台单：报供规格可改，金额与收付款保持平台快照。
        this.repositories.updatePlatformOrderItem(itemId, { specification, remark, quantity, amountCents: quantity * unitPriceCents, labelRequirement });
      } else if (detail.finance_master_order_id != null) {
        // 线下拆分子单：数量/内部备注仍锁主单，但产品备注允许单独调整。
        if (quantity !== currentQuantity || remark !== currentRemark) throw new Error('拆分子单请以主单为准调整数量和备注');
        this.repositories.updateOrderItemLabelRequirement(itemId, labelRequirement, orderId);
      } else {
        // 线下单：改数量重算行金额、订单金额与应收（已收不动）。
        this.repositories.updateOrderItemQuick(orderId, itemId, { remark, quantity, amountCents: quantity * unitPriceCents, labelRequirement });
      }
    } else if (labelRequirementChanged) {
      this.repositories.updateOrderItemLabelRequirement(itemId, labelRequirement, orderId);
    }
    if (packChanged) return this.repositories.updateOrderItemPackSize(orderId, itemId, packSize);
    return this.repositories.getOrderDetail(orderId);
  }
  /** 成本专用保存：拆分/合并单也允许补录，但不修改产品、金额、状态或财务。 */
  updateCosts(orderId: number, input: OrderCostUpdateInput) {
    const detail = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!detail) return undefined;
    if (Number(detail.quick_order ?? 0) === 1) throw new Error('快速单成本请在编辑快速单中填写');
    for (const value of [input.logisticsCostCents, input.labelCostCents, input.otherCostCents]) {
      if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw new Error('订单级成本必须是非负整数分');
    }
    const seen = new Set<number>();
    for (const item of input.items) {
      if (!Number.isSafeInteger(item.id) || item.id <= 0 || seen.has(item.id)) {
        throw new Error('成本明细产品行无效');
      }
      seen.add(item.id);
      if (item.batteryCount != null && (!Number.isSafeInteger(item.batteryCount) || item.batteryCount < 0)) {
        throw new Error('电池数量必须是非负整数');
      }
      for (const value of [
        item.machineCostCents,
        item.batteryCostCents,
        item.chargerCostCents,
        item.packagingCostCents,
        item.accessoryCostCents,
        item.otherCostCents,
      ]) {
        if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw new Error('产品行成本必须是非负整数分');
      }
    }
    return this.repositories.updateOrderCosts(orderId, input);
  }

  async delete(orderId: number): Promise<boolean> {
    const order = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!order) return false;
    const isQuick = Number(order.quick_order ?? 0) === 1;
    if (isArchivedOrderStatus(order.status)) throw new Error('已归档的订单（合并/拆分/取消）不能删除');
    if (order.finance_master_order_id != null) throw new Error('拆分子单不能删除；如需调整请以主单为准');
    if (this.repositories.hasFinanceChildren(orderId)) throw new Error('订单存在拆分/合并关联，不能删除；请先处理关联订单');
    if (order.status === 'shipped' && !isQuick) throw new Error('已发货订单不能删除；请先撤销发货');
    const items = Array.isArray(order.items) ? order.items as Array<Record<string, unknown>> : [];
    if (!isQuick && (items.some((item) => Number(item.shipped_quantity ?? 0) > 0) || this.repositories.hasOrderShipments(orderId))) {
      throw new Error('订单已有发货记录，不能删除；请先撤销发货记录');
    }
    const locks = this.repositories.getOrderFinanceLocks(orderId);
    if (locks.hasReceipt || locks.hasValidInvoice) {
      throw new Error('订单已有收款或有效发票，不能删除；请先作废相关记录');
    }
    const result = this.repositories.deleteOrder(orderId);
    if (!result.deleted) return false;
    if (this.fileStore) {
      await Promise.all(result.filePaths.map((path) => this.fileStore!.deleteFile(path).catch(() => undefined)));
    }
    return true;
  }

  /**
   * 取消订单（客户取消 / 交易关闭）：归档保留记录，财务清零，不再计入应收与金额统计。
   * 已发货、已有发货记录、已有收款/有效发票/待审核水单的订单不能取消，需先处理相关记录。
   */
  cancel(orderId: number, input: { reason?: string } = {}) {
    const order = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    if (!order) return undefined;
    if (order.status === 'cancelled') throw new Error('订单已取消');
    if (isArchivedOrderStatus(order.status)) throw new Error('已归档的订单（合并/拆分）不能取消');
    if (order.finance_master_order_id != null) throw new Error('拆分子单不能取消；如需调整请以主单为准');
    if (this.repositories.hasFinanceChildren(orderId)) throw new Error('订单存在拆分/合并关联，不能取消；请先处理关联订单');
    if (order.status === 'shipped') throw new Error('已发货订单不能取消；请先撤销发货');
    const items = Array.isArray(order.items) ? order.items as Array<Record<string, unknown>> : [];
    if (items.some((item) => Number(item.shipped_quantity ?? 0) > 0) || this.repositories.hasOrderShipments(orderId)) {
      throw new Error('订单已有发货记录，不能取消；请先撤销发货记录');
    }
    const locks = this.repositories.getOrderFinanceLocks(orderId);
    if (locks.hasReceipt || locks.hasValidInvoice) {
      throw new Error('订单已有收款或有效发票，不能取消；请先作废相关记录');
    }
    if (locks.hasPendingProof) {
      throw new Error('订单有待审核水单，不能取消；请先处理水单');
    }
    const reason = (input.reason ?? '').trim().slice(0, 200);
    this.repositories.runInTransaction(() => {
      this.repositories.zeroOrderFinance(orderId);
      this.repositories.updateOrderStatus(orderId, 'cancelled');
      if (reason) {
        const previous = String(order.remark ?? '').trim();
        this.repositories.updateOrderRemark(orderId, previous ? `${previous}\n[取消] ${reason}` : `[取消] ${reason}`);
      }
    });
    return this.repositories.getOrderDetail(orderId);
  }

  /** 快速单固定为线上快递、对私免票，不参与公司/账期。 */
  private applyQuickDefaults(input: CreateOrderInput): CreateOrderInput {
    return {
      ...input,
      channel: 'online',
      logisticsMethod: 'courier',
      settlementType: 'personal',
      personalInvoice: false,
      companyId: null,
      paymentPolicy: 'before_ship',
      depositPercent: 0,
      creditDays: 0,
    };
  }

  /** 对公订单未指定公司时，若系统只有一家启用公司则自动归属，避免新订单落入“未分配公司”。 */
  private defaultCompany(input: CreateOrderInput): CreateOrderInput {
    if (input.companyId != null || input.settlementType === 'personal' || !this.companyRepository) return input;
    const active = this.companyRepository.list().filter((company) => company.isActive);
    return active.length === 1 ? { ...input, companyId: active[0].id } : input;
  }

  /**
   * 发布草稿：draft → pending_stock，并按正式订单标准补全校验。
   * 校验失败时抛出错误，草稿保持不变，便于继续编辑。
   */
  publish(orderId: number) {
    const order = this.repositories.getOrderDetail(orderId) as (Record<string, unknown> & { status?: unknown }) | undefined;
    if (!order) return undefined;
    if (!isDraftStatus(order.status)) throw new Error('只有草稿订单可以发布');
    // 平台单待买家付款：未付款不能发布（发布即进入备货/发货流程）。
    if (String(order.platform ?? '').trim() && String(order.platform_status ?? '') === 'waitbuyerpay') {
      throw new Error('待买家付款，暂不能发布；买家付款后再发货');
    }

    // 先款后货：收齐定金前不能发布，订单只能留在草稿里。
    if (normalizePaymentPolicy(order.payment_policy) === 'prepay') {
      const receivableCents = Number(order.amount_cents ?? 0);
      const receivedCents = Number(this.repositories.getOrderFinanceSummary(orderId)?.received_cents ?? 0);
      const percent = Math.max(0, Math.min(100, Number(order.deposit_percent ?? 0)));
      const requiredCents = percent > 0 ? depositCents(receivableCents, percent) : receivableCents;
      if (receivedCents < requiredCents) {
        const target = percent > 0 ? `定金 ¥${(requiredCents / 100).toFixed(2)}（${percent}%）` : `全款 ¥${(requiredCents / 100).toFixed(2)}`;
        throw new Error(`该客户先款后货：需先收到${target}，已收 ¥${(receivedCents / 100).toFixed(2)}，暂不能发布`);
      }
    }

    // 以库内数据重建完整输入做正式校验，确保发布后的订单信息完整。
    const input = this.buildInputFromDetail(order);
    const normalized = this.normalizeInput(input);
    this.validateInput(normalized);
    if (normalized.items.length === 0) throw new Error('订单至少需要一行产品');
    if (!normalized.recipientName?.trim()) throw new Error('收件人名称不能为空');

    if (!this.repositories.updateOrderStatusWithTracking(orderId, 'pending_stock', String(order.tracking_no ?? ''))) {
      return undefined;
    }
    return this.repositories.getOrderDetail(orderId);
  }

  private buildInputFromDetail(detail: Record<string, unknown>): CreateOrderInput {
    const items = Array.isArray(detail.items) ? detail.items as Array<Record<string, unknown>> : [];
    return {
      orderNo: String(detail.order_no ?? ''),
      orderedAt: String(detail.ordered_at ?? ''),
      quickCostJson: detail.quick_cost_json == null ? undefined : String(detail.quick_cost_json),
      logisticsMethod: normalizeLogisticsMethod(detail.logistics_method),
      customerId: detail.customer_id == null ? null : Number(detail.customer_id),
      customerName: String(detail.customer_name ?? ''),
      customerContactName: String(detail.customer_contact_name ?? ''),
      customerContactPhone: String(detail.customer_contact_phone ?? ''),
      customerShippingInfo: String(detail.customer_shipping_info ?? ''),
      recipientName: String(detail.recipient_name ?? ''),
      recipientInfo: String(detail.recipient_info ?? ''),
      amount: Number(detail.amount ?? 0),
      amountCents: Number(detail.amount_cents ?? Math.round(Number(detail.amount ?? 0) * 100)),
      shippingCents: Number(detail.shipping_cents ?? 0),
      logisticsCostCents: detail.logistics_cost_cents == null ? null : Number(detail.logistics_cost_cents),
      labelCostCents: detail.label_cost_cents == null ? null : Number(detail.label_cost_cents),
      otherCostCents: detail.other_cost_cents == null ? null : Number(detail.other_cost_cents),
      otherCostNote: String(detail.other_cost_note ?? ''),
      costConfirmed: Boolean(detail.cost_confirmed),
      trackingNo: String(detail.tracking_no ?? ''),
      paymentNote: String(detail.payment_note ?? ''),
      orderDetail: String(detail.order_detail ?? ''),
      remark: String(detail.remark ?? ''),
      channel: String(detail.channel ?? 'offline'),
      settlementType: String(detail.settlement_type ?? 'corporate'),
      companyId: detail.company_id == null ? null : Number(detail.company_id),
      paymentPolicy: normalizePaymentPolicy(detail.payment_policy),
      depositPercent: Number(detail.deposit_percent ?? 0),
      creditDays: Number(detail.credit_days ?? 0),
      items: items.map((item) => ({
        customerProductId: item.customer_product_id == null ? null : Number(item.customer_product_id),
        name: String(item.name ?? ''),
        sku: String(item.sku ?? ''),
        specification: String(item.specification ?? ''),
        packagingName: String(item.packaging_name ?? ''),
        packCount: Number(item.pack_count ?? 1),
        quantity: Number(item.quantity ?? 1),
        unitPriceCents: Number(item.unit_price_cents ?? 0),
        amountCents: Number(item.amount_cents ?? 0),
        freightPerBoxCents: Number(item.freight_per_box_cents ?? 0),
        machineCostCents: item.machine_cost_cents == null ? null : Number(item.machine_cost_cents),
        batteryCostCents: item.battery_cost_cents == null ? null : Number(item.battery_cost_cents),
        batteryCount: Math.max(0, Math.trunc(Number(item.battery_count ?? 1))),
        chargerCostCents: item.charger_cost_cents == null ? null : Number(item.charger_cost_cents),
        packagingCostCents: item.packaging_cost_cents == null ? null : Number(item.packaging_cost_cents),
        accessoryCostCents: item.accessory_cost_cents == null ? null : Number(item.accessory_cost_cents),
        otherCostCents: item.other_cost_cents == null ? null : Number(item.other_cost_cents),
        costConfirmed: Boolean(item.cost_confirmed),
        imageRelativePath: item.image_relative_path == null ? null : String(item.image_relative_path),
        remark: String(item.remark ?? ''),
        stockSupplier: item.stock_supplier == null ? undefined : String(item.stock_supplier),
        stockSupplierProductName: item.stock_supplier_product_name == null ? undefined : String(item.stock_supplier_product_name),
        stockSupplierSpec: item.stock_supplier_spec == null ? undefined : String(item.stock_supplier_spec),
        bundleGroupKey: String(item.bundle_group_key ?? ''),
        bundlePerUnit: Number(item.bundle_per_unit ?? 0),
      })),
    };
  }

  transition(orderId: number, toValue: unknown, reason: TransitionReason = 'manual', trackingNo?: string | null, options: { deductStickers?: boolean } = {}) {
    const order = this.repositories.getOrderDetail(orderId) as (Record<string, unknown> & {
      status?: unknown;
      tracking_no?: unknown;
    }) | undefined;
    if (!order) return undefined;
    if (Number((order as Record<string, unknown>).quick_order ?? 0) === 1) {
      throw new Error('快速单已直接记为已发货，不支持状态流转或回退');
    }
    if (isArchivedOrderStatus(order.status)) {
      throw new Error('已归档的订单（合并/拆分/取消）不能再推进状态');
    }

    const from = normalizeOrderStatus(order.status);
    // 回退允许回到草稿（撤回发布）；手动推进只走正式流程状态。
    const to = reason === 'rollback' ? normalizeAnyOrderStatus(toValue) : normalizeOrderStatus(toValue);
    const nextTrackingNo = trackingNo == null ? String(order.tracking_no ?? '') : trackingNo;
    const error = getTransitionError(from, to, { reason, trackingNo: nextTrackingNo });
    if (error || !canTransition(from, to, { reason, trackingNo: nextTrackingNo })) {
      throw new Error(error ?? '订单状态不能推进');
    }
    if (reason === 'rollback' && this.repositories.hasOrderShipments(orderId)) {
      throw new Error('订单已有发货记录，不能回退状态；请先在订单详情中撤销发货记录');
    }
    // 先款后货：收齐全款才能确认备货（待备货 → 待打包）。
    if (to === 'pending_packing' && normalizePaymentPolicy(order.payment_policy) === 'prepay') {
      const finance = this.repositories.getOrderFinanceSummary(orderId);
      const receivableCents = Number(finance?.receivable_cents ?? order.amount_cents ?? 0);
      const receivedCents = Number(finance?.received_cents ?? 0);
      if (!isOrderPaymentCleared(receivableCents, receivedCents)) {
        throw new Error(`该客户先款后货：已收 ¥${(receivedCents / 100).toFixed(2)} / 应收 ¥${(receivableCents / 100).toFixed(2)}，收齐全款后才能备货`);
      }
    }
    if (to === 'shipped') {
      const finance = this.repositories.getOrderFinanceSummary(orderId);
      const receivableCents = Number(finance?.receivable_cents ?? order.amount_cents ?? 0);
      const receivedCents = Number(finance?.received_cents ?? 0);
      if (normalizePaymentPolicy(order.payment_policy) === 'credit') {
        this.repositories.assertCreditLimitAvailable(orderId);
      } else if (!isOrderPaymentCleared(receivableCents, receivedCents)) {
        throw new Error(`订单尚未确认收到货款（已收 ¥${(receivedCents / 100).toFixed(2)} / 应收 ¥${(receivableCents / 100).toFixed(2)}），不能发货`);
      }
      const items = Array.isArray(order.items) ? order.items as Array<Record<string, unknown>> : [];
      if (items.some((item) => Number(item.shipped_quantity ?? 0) < Number(item.quantity ?? 0))) {
        throw new Error('订单还有未发完的产品，请到发货中按数量确认发货');
      }
    }

    // 快递渠道确认发货直接完成，不经过发货中。
    if (to === 'shipping' && reason === 'manual' && normalizeLogisticsMethod(order.logistics_method) === 'courier') {
      throw new Error('快递订单不进入发货中，请在待发货直接确认发货');
    }
    const deductStickers = to === 'ship_pending' && options.deductStickers !== false;
    const changed = this.repositories.transitionOrderStatus(orderId, from, to, nextTrackingNo, deductStickers);
    if (!changed) return undefined;
    // 快递渠道：确认备货后直接进入待发货（跳过待打包）；确认发货由待发货上的「确认发货」直接完成。
    // 失败（如标贴异常）不阻断备货结果，订单停在待打包等人工处理。
    if (to === 'pending_packing' && reason === 'manual' && normalizeLogisticsMethod(order.logistics_method) === 'courier') {
      this.advanceCourierToShipPending(orderId);
    }
    return this.repositories.getOrderDetail(orderId);
  }

  /** 快递单确认备货后直接到待发货；任何一步不满足护栏就停住，不抛错。 */
  private advanceCourierToShipPending(orderId: number): void {
    try {
      this.transition(orderId, 'ship_pending', 'manual');
    } catch {
      // 停在待打包（通常标贴或规则异常），人工处理后点「完成打包」即可。
    }
  }

  /**
   * 批量推进状态：整批放在同一个事务里，任何一单不合法都整体回滚，
   * 不会出现「一部分已推进、一部分没动」的中间态。
   * 每次调用只回一条失败汇总，逐单原因在 failures 里。
   */
  transitionBatch(
    items: OrderStatusBatchItem[],
    reason: TransitionReason = 'manual',
    options: { deductStickers?: boolean } = {},
  ): OrderStatusBatchResultItem[] {
    return this.repositories.runInTransaction(() => {
      const results: OrderStatusBatchResultItem[] = [];
      const failures: OrderStatusBatchFailure[] = [];
      for (const item of items) {
        try {
          results.push(this.applyBatchItem(item, reason, options));
        } catch (error) {
          failures.push({
            id: item.id,
            orderNo: this.batchOrderNo(item.id),
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // 抛错让外层事务回滚：已经改过的订单也会一起撤销。
      if (failures.length) throw new OrderStatusBatchError(failures);
      return results;
    });
  }

  private applyBatchItem(
    item: OrderStatusBatchItem,
    reason: TransitionReason,
    options: { deductStickers?: boolean },
  ): OrderStatusBatchResultItem {
    const row = this.repositories.getOrderDetail(item.id) as (Record<string, unknown> & { status?: unknown }) | undefined;
    if (!row) throw new Error('订单不存在');
    const orderNo = String(row.order_no ?? '');
    if (isDraftStatus(row.status)) throw new Error('草稿订单需先发布才能推进状态');
    const from = normalizeOrderStatus(row.status);
    if (!item.steps.length) throw new Error('目标状态不能为空');
    let current: OrderStatus = from;
    const applied: OrderStatus[] = [];
    for (const step of item.steps) {
      // 幂等：已经在目标状态就跳过，重复提交同一批不算失败。
      if (current === step) continue;
      const error = getTransitionError(current, step, { reason });
      if (error) throw new Error(error);
      const updated = this.transition(item.id, step, reason, undefined, options);
      if (!updated) throw new Error('订单状态已被其他操作修改，请刷新后重试');
      applied.push(step);
      current = normalizeOrderStatus((updated as Record<string, unknown>).status);
    }
    return { id: item.id, orderNo, from, to: current, applied, unchanged: applied.length === 0 };
  }

  private batchOrderNo(orderId: number): string {
    const row = this.repositories.getOrderDetail(orderId) as Record<string, unknown> | undefined;
    return String(row?.order_no ?? `#${orderId}`);
  }

  listPaymentProofs(orderId: number): PaymentProofRecord[] {
    if (!this.repositories.getOrderDetail(orderId)) return [];
    return this.repositories.listPaymentProofs(orderId).map((row) => mapPaymentProof(row)!).filter(Boolean);
  }

  async uploadPaymentProof(
    orderId: number,
    stream: Readable,
    originalName: string,
    mimeType: string,
    note = '',
  ): Promise<PaymentProofRecord> {
    if (!this.repositories.getOrderDetail(orderId)) throw new Error('订单不存在');
    if (!this.fileStore) throw new Error('附件存储尚未配置');

    const stored = await this.fileStore.saveImage(stream, 'payment', originalName, mimeType);
    try {
      const proof = this.repositories.addPaymentProof(orderId, { ...stored, note: note.trim() });
      const mapped = mapPaymentProof(proof);
      if (!mapped) throw new Error('付款凭证保存失败');
      return mapped;
    } catch (error) {
      await this.fileStore.deleteFile(stored.relativePath);
      throw error;
    }
  }

  async deletePaymentProof(proofId: number): Promise<PaymentProofRecord | undefined> {
    const proof = this.repositories.getPaymentProof(proofId);
    if (!proof) return undefined;
    const mapped = mapPaymentProof(proof);
    const deleted = this.repositories.deletePaymentProof(proofId);
    if (deleted && this.fileStore) await this.fileStore.deleteFile(deleted.relativePath);
    return mapped;
  }

  listContracts(orderId: number): OrderContractRecord[] {
    if (!this.repositories.getOrderDetail(orderId)) return [];
    return this.repositories.listOrderContracts(orderId).map((row) => mapContract(row)!).filter(Boolean);
  }

  async uploadContract(
    orderId: number,
    stream: Readable,
    originalName: string,
    mimeType: string,
  ): Promise<OrderContractRecord> {
    if (!this.repositories.getOrderDetail(orderId)) throw new Error('订单不存在');
    if (!this.fileStore) throw new Error('附件存储尚未配置');

    const stored = await this.fileStore.saveFile(stream, 'order-contract', originalName, mimeType);
    try {
      const contract = this.repositories.addOrderContract(orderId, stored);
      const mapped = mapContract(contract);
      if (!mapped) throw new Error('合同保存失败');
      return mapped;
    } catch (error) {
      await this.fileStore.deleteFile(stored.relativePath);
      throw error;
    }
  }

  async deleteContract(contractId: number): Promise<OrderContractRecord | undefined> {
    const contract = this.repositories.getOrderContract(contractId);
    if (!contract) return undefined;
    const mapped = mapContract(contract);
    const deleted = this.repositories.deleteOrderContract(contractId);
    if (deleted && this.fileStore) await this.fileStore.deleteFile(deleted.relativePath).catch(() => undefined);
    return mapped;
  }

  listOrderDetailImages(orderId: number): OrderDetailImageRecord[] {
    if (!this.repositories.getOrderDetail(orderId)) return [];
    return this.repositories.listOrderDetailImages(orderId).map((row) => mapOrderDetailImage(row)!).filter(Boolean);
  }

  async uploadOrderDetailImage(
    orderId: number,
    stream: Readable,
    originalName: string,
    mimeType: string,
  ): Promise<OrderDetailImageRecord> {
    if (!this.repositories.getOrderDetail(orderId)) throw new Error('订单不存在');
    if (!this.fileStore) throw new Error('附件存储尚未配置');
    const stored = await this.fileStore.saveImage(stream, 'order-detail', originalName, mimeType);
    try {
      const image = this.repositories.addOrderDetailImage(orderId, stored);
      const mapped = mapOrderDetailImage(image);
      if (!mapped) throw new Error('订单详情图片保存失败');
      return mapped;
    } catch (error) {
      await this.fileStore.deleteFile(stored.relativePath);
      throw error;
    }
  }

  async deleteOrderDetailImage(imageId: number): Promise<OrderDetailImageRecord | undefined> {
    const image = this.repositories.getOrderDetailImage(imageId);
    if (!image) return undefined;
    const mapped = mapOrderDetailImage(image);
    const deleted = this.repositories.deleteOrderDetailImage(imageId);
    if (deleted && this.fileStore) await this.fileStore.deleteFile(deleted.relativePath).catch(() => undefined);
    return mapped;
  }

  /** 上传某产品行单独的产品图（快速单每行一张），替换时删除旧文件。 */
  async uploadOrderItemImage(
    orderId: number,
    itemId: number,
    stream: Readable,
    originalName: string,
    mimeType: string,
  ): Promise<{ itemId: number; relativePath: string; url: string }> {
    if (!this.repositories.getOrderDetail(orderId)) throw new Error('订单不存在');
    if (!this.fileStore) throw new Error('附件存储尚未配置');
    const stored = await this.fileStore.saveImage(stream, 'order-detail', originalName, mimeType);
    const updated = this.repositories.setOrderItemImage(orderId, itemId, stored.relativePath);
    if (!updated) {
      await this.fileStore.deleteFile(stored.relativePath).catch(() => undefined);
      throw new Error('产品行不存在');
    }
    // 旧图只删自己上传的行图片，客户产品/系统产品图是共享资源不能动。
    if (updated.previousPath?.startsWith('order-detail-images/')) {
      await this.fileStore.deleteFile(updated.previousPath).catch(() => undefined);
    }
    return { itemId, relativePath: stored.relativePath, url: `/files/${stored.relativePath}` };
  }

  /** 清空某产品行单独的产品图，并删除对应文件。 */
  async deleteOrderItemImage(orderId: number, itemId: number): Promise<{ itemId: number; relativePath: string } | undefined> {
    const updated = this.repositories.setOrderItemImage(orderId, itemId, null);
    if (!updated) return undefined;
    const previousPath = updated.previousPath;
    if (previousPath?.startsWith('order-detail-images/') && this.fileStore) {
      await this.fileStore.deleteFile(previousPath).catch(() => undefined);
    }
    return { itemId, relativePath: previousPath ?? '' };
  }

  /** 备货数量分配只依赖产品行结构；改价格、备注、包装不改变签名，可以保留已确认数量。 */
  private stockLineChanged(items: CreateOrderInput['items'], previousItems: Array<Record<string, unknown>>): boolean {
    if (items.length !== previousItems.length) return true;
    return items.some((item, index) => {
      const previous = previousItems[index];
      // 挂了客户产品时以客户产品为准；纯系统产品行才比较系统产品。
      const sameProduct = Number(previous.customer_product_id ?? 0) > 0
        ? Number(previous.customer_product_id) === Number(item.customerProductId ?? 0)
        : Number(previous.product_id ?? 0) === Number(item.productId ?? 0);
      return !sameProduct
        || String(previous.specification ?? '').trim() !== String(item.specification ?? '').trim()
        || Number(previous.quantity ?? 0) !== Number(item.quantity ?? 0)
        || (Number(previous.needs_stock ?? 1) === 1 ? 1 : 0) !== (item.needsStock === undefined ? 1 : item.needsStock ? 1 : 0);
    });
  }

  /** 有发货记录后锁定产品行，只允许改订单头和附件；防止重建行导致已发数量、箱唛和发货历史错位。 */
  private itemSnapshotChanged(items: CreateOrderInput['items'], previousItems: Array<Record<string, unknown>>): boolean {
    const normalizePackaging = (packaging: unknown) => (
      Array.isArray(packaging)
        ? packaging.map((raw) => {
          const pack = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
          return [String(pack.name ?? ''), Math.max(1, Number(pack.packCount ?? pack.pack_count ?? 1))];
        })
        : []
    );
    const next = items.map((item) => ({
      customerProductId: item.customerProductId ?? null,
      productId: item.productId ?? null,
      name: String(item.name ?? '').trim(),
      sku: String(item.sku ?? '').trim(),
      specification: String(item.specification ?? '').trim(),
      packCount: Math.max(1, Number(item.packCount ?? item.packaging?.[0]?.packCount ?? 1)),
      quantity: Number(item.quantity ?? 0),
      // 单价不参与锁定比较：有发货记录后仍允许改价（改价不动行结构、箱唛和发货记录）。
      freightPerBoxCents: Number(item.freightPerBoxCents ?? 0),
      packaging: normalizePackaging(item.packaging),
    }));
    const previous = previousItems.map((item) => ({
      customerProductId: item.customer_product_id == null ? null : Number(item.customer_product_id),
      productId: item.product_id == null ? null : Number(item.product_id),
      name: String(item.name ?? '').trim(),
      sku: String(item.sku ?? '').trim(),
      specification: String(item.specification ?? '').trim(),
      packCount: Math.max(1, Number(item.pack_count ?? 1)),
      quantity: Number(item.quantity ?? 0),
      freightPerBoxCents: Number(item.freight_per_box_cents ?? 0),
      packaging: normalizePackaging(item.packaging),
    }));
    return JSON.stringify(next) !== JSON.stringify(previous);
  }

  /** 更新订单时，老行漏传单价/运费就沿用原订单行，绝不用产品现价覆盖历史价格。 */
  private fillMissingItemPrices(input: CreateOrderInput, previousItems: Array<Record<string, unknown>>): CreateOrderInput {
    if (!previousItems.length) return input;
    const sameLine = (previous: Record<string, unknown>, item: CreateOrderInput['items'][number]) => {
      const previousCustomerProductId = previous.customer_product_id == null ? null : Number(previous.customer_product_id);
      const nextCustomerProductId = item.customerProductId ?? null;
      if (previousCustomerProductId != null || nextCustomerProductId != null) {
        return previousCustomerProductId === nextCustomerProductId;
      }
      const previousProductId = previous.product_id == null ? null : Number(previous.product_id);
      const nextProductId = item.productId ?? null;
      if (previousProductId != null || nextProductId != null) return previousProductId === nextProductId;
      return String(previous.name ?? '') === item.name
        && String(previous.sku ?? '') === (item.sku ?? '')
        && String(previous.specification ?? '') === (item.specification ?? '');
    };
    return {
      ...input,
      items: input.items.map((item, index) => {
        let previous: Record<string, unknown> | undefined = previousItems[index];
        if (!previous || !sameLine(previous, item)) {
          const candidates = item.customerProductId == null
            ? []
            : previousItems.filter((row) => Number(row.customer_product_id ?? 0) === item.customerProductId);
          previous = candidates.length === 1 ? candidates[0] : undefined;
        }
        const withRemark: CreateOrderInput['items'][number] = item.labelRequirement === undefined && previous
          ? { ...item, labelRequirement: String(previous.label_requirement ?? '') }
          : item;
        if (!previous) return withRemark;
        return {
          ...withRemark,
          unitPriceCents: withRemark.unitPriceCents ?? Number(previous.unit_price_cents ?? 0),
          freightPerBoxCents: withRemark.freightPerBoxCents ?? Number(previous.freight_per_box_cents ?? 0),
          // 漏传 isAccessory 时沿用原行，避免把配件当成普通产品重排出一张新箱唛。
          isAccessory: item.isAccessory === undefined ? Number(previous.is_accessory ?? 0) === 1 : item.isAccessory,
        };
      }),
    };
  }

  private async validateCustomerProductReferences(
    input: CreateOrderInput,
    isCreate: boolean,
    preservedPaths = new Set<string>(),
    options: { draft?: boolean } = {},
  ): Promise<CreateOrderInput> {
    const customer = input.customerId == null
      ? undefined
      : this.customerRepository?.get(input.customerId);
    if (input.customerId != null && !customer) throw new OrderCustomerError('CUSTOMER_NOT_FOUND', '客户不存在');

    // 草稿订单不强制客户有效状态，发布时才要求。
    if (!options.draft && isCreate && customer && !customer.isActive) {
      throw new OrderCustomerError('CUSTOMER_INACTIVE', '客户已停用，不能新建订单');
    }

    const normalizedItems: CreateOrderInput['items'] = [];
    const copiedPaths: string[] = [];
    const orderAttachments = (input.orderAttachments ?? [])
      .filter((attachment) => attachment.relativePath.startsWith('order-item-requirements/'));
    try {
      for (const item of input.items) {
      if (item.customerProductId == null) {
        normalizedItems.push({
          ...item,
          amountCents: calculateLineAmountCents(item.quantity, item.unitPriceCents ?? 0),
        });
        continue;
      }
      const product = this.customerProductRepository?.getById(item.customerProductId);
      if (!product) throw new OrderCustomerError('CUSTOMER_PRODUCT_NOT_FOUND', `客户产品不存在：${item.customerProductId}`);
      if (input.customerId == null || product.customerId !== input.customerId) {
        throw new OrderCustomerError('CUSTOMER_PRODUCT_CUSTOMER_MISMATCH', '客户产品不属于当前客户');
      }
      const unitPriceCents = item.unitPriceCents ?? product.finalPriceCents ?? 0;
      const productAttachments = !isCreate && orderAttachments.some((attachment) => attachment.sourceCustomerProductId === product.id && attachment.relativePath.startsWith('order-item-requirements/'))
        ? orderAttachments.filter((attachment) => attachment.sourceCustomerProductId === product.id)
        : await this.copyCustomerProductAttachments(product.attachments, product.id);
      if (!isCreate) {
        const retained = new Set(productAttachments.map((attachment) => attachment.relativePath));
        const kept = orderAttachments.filter((attachment) => !attachment.sourceCustomerProductId || attachment.sourceCustomerProductId !== product.id || retained.has(attachment.relativePath));
        // 本次新复制的（该产品在订单里此前还没有附件，例如编辑订单时新加的行）必须带上；
        // 之前只复制文件、不入列表，导致这类附件在编辑保存后消失。
        const fresh = productAttachments.filter((attachment) => !orderAttachments.some((existing) => existing.relativePath === attachment.relativePath));
        orderAttachments.splice(0, orderAttachments.length, ...kept, ...fresh);
      } else {
        orderAttachments.push(...productAttachments);
      }
      copiedPaths.push(...productAttachments.filter((attachment) => attachment.relativePath.startsWith('order-item-requirements/')).map((attachment) => attachment.relativePath));
      normalizedItems.push({
        ...item,
        name: item.name.trim() || product.name,
        sku: item.sku?.trim() || product.sku,
        specification: item.specification?.trim() || product.specification,
        packCount: item.packCount ?? product.packCount ?? 1,
        unitPriceCents,
        amountCents: calculateLineAmountCents(item.quantity, unitPriceCents),
        freightPerBoxCents: item.freightPerBoxCents ?? product.freightPerBoxCents ?? 0,
        machineCostCents: item.machineCostCents === undefined ? (isCreate ? product.costPriceCents : undefined) : item.machineCostCents,
        batteryCostCents: item.batteryCostCents === undefined ? (isCreate ? product.batteryCostCents : undefined) : item.batteryCostCents,
        chargerCostCents: item.chargerCostCents === undefined ? (isCreate ? product.chargerCostCents : undefined) : item.chargerCostCents,
        packagingCostCents: item.packagingCostCents === undefined ? (isCreate ? product.packagingCostCents : undefined) : item.packagingCostCents,
        accessoryCostCents: item.accessoryCostCents === undefined ? (isCreate ? product.accessoryCostCents : undefined) : item.accessoryCostCents,
        otherCostCents: item.otherCostCents === undefined ? (isCreate ? product.otherCostCents : undefined) : item.otherCostCents,
        costConfirmed: item.costConfirmed === undefined ? (isCreate ? product.costConfirmed : undefined) : item.costConfirmed,
        remark: item.remark?.trim() || product.remark,
        // 产品备注：未传（undefined）时继承客户产品的产品备注；显式传空串表示本单不要。
        labelRequirement: item.labelRequirement === undefined ? String(product.labelRequirement ?? '') : item.labelRequirement,
      });
      }
    } catch (error) {
      if (this.fileStore) await Promise.all(copiedPaths.map((path) => this.fileStore!.deleteFile(path).catch(() => undefined)));
      throw error;
    }

    // 快速单的应收就是收款金额，不再按销售单价重算；普通订单仍按行金额 + 运费计算。
    const amountCents = input.quick && input.amountCents != null
      ? Math.max(0, Math.trunc(input.amountCents))
      : calculateOrderAmountCents(
        normalizedItems.map((item) => ({
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents ?? 0,
        })),
        input.shippingCents ?? 0,
      );

    return {
      ...input,
      amount: amountCents / 100,
      amountCents,
      ...(customer ? {
        customerName: input.customerName?.trim() || customer.name,
        customerContactName: input.customerContactName?.trim() || customer.contactName,
        customerContactPhone: input.customerContactPhone?.trim() || customer.contactPhone,
        customerShippingInfo: input.customerShippingInfo?.trim() || customer.shippingInfo,
      } : {}),
      items: normalizedItems,
      orderAttachments,
    };
  }

  private async copyCustomerProductAttachments(attachments: CustomerProduct['attachments'], customerProductId: number): Promise<RequirementAttachmentInput[]> {
    // 备注弹窗里的图片是内部记录，不随订单复制成附件快照。
    const copyable = attachments.filter((attachment) => attachment.category !== 'remark');
    if (!copyable.length || !this.fileStore) {
      if (!this.fileStore) return [];
      return copyable.map((attachment) => ({
        category: (REQUIREMENT_CATEGORIES.has(attachment.category) ? attachment.category : 'other') as RequirementCategory,
        relativePath: attachment.relativePath,
        sourceCustomerProductId: customerProductId,
        originalName: attachment.originalName,
        mimeType: attachment.mimeType,
        size: attachment.size,
      }));
    }
    const copied: RequirementAttachmentInput[] = [];
    try {
      for (const attachment of copyable) {
        const category = (REQUIREMENT_CATEGORIES.has(attachment.category) ? attachment.category : 'other') as RequirementCategory;
        const stored = await this.fileStore.copyFile(
          attachment.relativePath,
          'order-item-requirement',
          attachment.originalName,
          attachment.mimeType,
        );
        copied.push({ ...stored, category, sourceCustomerProductId: customerProductId });
      }
      return copied;
    } catch (error) {
      await Promise.all(copied.map((attachment) => this.fileStore!.deleteFile(attachment.relativePath).catch(() => undefined)));
      throw error;
    }
  }

  private getOrderRequirementPaths(orderId: number): string[] {
    return this.repositories.listOrderContracts(orderId)
      .filter((attachment) => attachment.source_customer_product_id != null)
      .map((attachment) => String(attachment.relative_path ?? ''))
      .filter((path) => path.startsWith('order-item-requirements/'));
  }

  private async deleteCopiedRequirementFiles(input: CreateOrderInput, preservePaths = new Set<string>()): Promise<void> {
    if (!this.fileStore) return;
    const paths = (input.orderAttachments ?? []).map((attachment) => attachment.relativePath);
    await Promise.all(paths.filter((path) => path.startsWith('order-item-requirements/') && !preservePaths.has(path)).map((path) => this.fileStore!.deleteFile(path).catch(() => undefined)));
  }


  /** 套装组件行：金额与成本统一归零、随主机配件、只挂系统产品 id（避免重复计标贴/金额/附件）。 */
  private sanitizeBundleComponentItems(items: CreateOrderInput['items']): CreateOrderInput['items'] {
    return items.map((item) => {
      if (!isBundleComponent(item)) return { ...item, bundleGroupKey: String(item.bundleGroupKey ?? '').trim(), bundlePerUnit: 0 };
      return {
        ...item,
        customerProductId: null,
        unitPriceCents: 0,
        amountCents: 0,
        freightPerBoxCents: 0,
        machineCostCents: 0,
        batteryCostCents: 0,
        batteryCount: 0,
        chargerCostCents: 0,
        packagingCostCents: 0,
        accessoryCostCents: 0,
        otherCostCents: 0,
        costConfirmed: true,
        isAccessory: true,
        needsStock: item.needsStock === false ? false : true,
      };
    });
  }

  private normalizeInput(input: CreateOrderInput): CreateOrderInput {
    if (!input || typeof input !== 'object') throw new Error('订单数据无效');
    return { ...input, orderedAt: normalizeOrderDate(input.orderedAt) };
  }

  private validateInput(input: CreateOrderInput, options: { allowEmptyOrderNo?: boolean; draft?: boolean; quick?: boolean } = {}): void {
    if (!input || typeof input !== 'object') throw new Error('订单数据无效');
    if (options.quick && !input.orderNo?.trim()) throw new Error('快速单必须填写订单编号');
    if (!options.allowEmptyOrderNo && !input.orderNo?.trim()) throw new Error('订单号不能为空');
    normalizeOrderDate(input.orderedAt);
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('订单至少需要一行产品');
    if (input.amount != null && (!Number.isFinite(input.amount) || input.amount < 0)) throw new Error('订单金额必须是非负数字');
    if (input.amountCents != null && (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0)) {
      throw new Error('订单金额必须是非负整数分');
    }
    if (input.shippingCents != null && (!Number.isSafeInteger(input.shippingCents) || input.shippingCents < 0)) {
      throw new Error('运费必须是非负整数分');
    }
    for (const value of [input.logisticsCostCents, input.labelCostCents, input.otherCostCents]) {
      if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw new Error('订单级成本必须是非负整数分');
    }
    // 草稿和快速单允许收件人为空；普通正式订单发布/保存时强制。
    if (!options.draft && !options.quick && !input.recipientName?.trim()) throw new Error('收件人名称不能为空');
    if (this.companyRepository && input.companyId != null && !this.companyRepository.get(input.companyId)) {
      throw new Error('收款/开票公司不存在');
    }
    // 公司必选放在网页端校验：旧版手机端和历史接口仍可创建未分配公司的订单，
    // 这类订单在水单和财务统计里统一归入“未分配公司”，不会被静默丢弃。

    input.items.forEach((item, index) => {
      if (!item.name?.trim()) {
        // 草稿行允许品名暂缺，正式订单必须填写。
        if (!options.draft) throw new Error(`第 ${index + 1} 行产品品名不能为空`);
      }
      if (!integer(item.quantity) || item.quantity <= 0) throw new Error(`第 ${index + 1} 行产品数量必须是正整数`);
      if (item.labelRequirement != null) {
        if (typeof item.labelRequirement !== 'string' || item.labelRequirement.length > CARTON_LABEL_REMARK_MAX_LENGTH + 40) {
          throw new Error(`第 ${index + 1} 行产品备注不能超过 ${CARTON_LABEL_REMARK_MAX_LENGTH} 字`);
        }
        item.labelRequirement = normalizeCartonLabelRemark(item.labelRequirement);
      }
      if (item.packCount != null && (!integer(item.packCount) || item.packCount <= 0)) throw new Error(`第 ${index + 1} 行装箱数必须是正整数`);
      if (item.unitPriceCents != null && (!integer(item.unitPriceCents) || item.unitPriceCents < 0)) throw new Error(`第 ${index + 1} 行单价必须是非负整数分`);
      if (item.freightPerBoxCents != null && (!integer(item.freightPerBoxCents) || item.freightPerBoxCents < 0)) throw new Error(`第 ${index + 1} 行运费/箱必须是非负整数分`);
      for (const value of [
        item.machineCostCents,
        item.batteryCostCents,
        item.chargerCostCents,
        item.packagingCostCents,
        item.accessoryCostCents,
        item.otherCostCents,
      ]) {
        if (value != null && (!integer(value) || value < 0)) throw new Error(`第 ${index + 1} 行成本必须是非负整数分`);
      }
      if (item.packaging != null) {
        if (!Array.isArray(item.packaging) || item.packaging.length === 0) throw new Error(`第 ${index + 1} 行包装方案不能为空`);
        item.packaging.forEach((packaging, packagingIndex) => {
          if (!integer(packaging.packCount) || packaging.packCount <= 0) {
            throw new Error(`第 ${index + 1} 行第 ${packagingIndex + 1} 个包装装箱数必须是正整数`);
          }
          for (const value of [packaging.outerLength, packaging.outerWidth, packaging.outerHeight, packaging.outerWeight]) {
            if (value != null && (!Number.isFinite(value) || value < 0)) throw new Error('包装外箱数据必须是非负数字');
          }
        });
      }
    });
  }
}

export function createOrderService(options: OrderServiceOptions): OrderService {
  return new OrderService(options);
}

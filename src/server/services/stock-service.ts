import {
  planSupplierStockConfirm,
  type StockConfirmation,
  type StockConfirmationInput,
  type StockConfirmationResult,
  type StockPreparation,
  type StockPreparationGroup,
  type StockPreparationGroupKind,
  type StockPreparationItem,
  type StockOrder,
  type StockOrderItem,
  type StockOrderView,
} from '../../shared/stock.js';
import {
  StockConfirmationRepository,
  type StockConfirmationBadge,
  type StockConfirmationFilters,
} from '../db/stock-confirmation-repository.js';
import { StockRepository, type StockPreparationRow, type StockOrderRow } from '../db/stock-repository.js';

export const UNLINKED_GROUP_TITLE = '未关联产品';
export const MISSING_SUPPLIER_GROUP_TITLE = '未填供应商';

export class StockPreparationError extends Error {
  constructor(
    public readonly code: 'SUPPLIER_GROUP_NOT_FOUND' | 'CONFIRMATION_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'StockPreparationError';
  }
}

export interface StockPreparationServiceOptions {
  confirmations?: StockConfirmationRepository;
  /** 把订单推进到「已备货」；失败时抛错，由确认流程记录哪些订单未推进。 */
  advanceOrder?: (orderId: number) => void;
  orderNumber?: (orderId: number) => string;
  now?: () => string;
}

export class StockPreparationService {
  constructor(
    private readonly repository: StockRepository,
    private readonly options: StockPreparationServiceOptions = {},
  ) {}

  /** 生成备货表：date 为 null 时汇总全部待备货订单；channel 为空表示全部渠道。 */
  getPreparation(date: string | null, channel?: string): StockPreparation {
    const preparation = buildPreparation(this.repository.listPendingStockItems(date ?? undefined, channel), date);
    const confirmations = this.options.confirmations;
    if (!confirmations) return preparation;
    const badges = confirmations.latestBySupplier(preparation.scope, channel ?? '');
    for (const group of preparation.groups) {
      if (group.kind !== 'supplier') continue;
      applyBadge(group, badges.get(group.title));
    }
    return preparation;
  }

  /** 记录供应商确认备货：只推进只涉及该供应商的订单，其余等整页或后续供应商确认。 */
  confirmSupplier(input: StockConfirmationInput, actor: string): StockConfirmationResult {
    const confirmations = this.options.confirmations;
    const advanceOrder = this.options.advanceOrder;
    if (!confirmations || !advanceOrder) {
      throw new StockPreparationError('CONFIRMATION_UNAVAILABLE', '备货确认记录服务尚未配置');
    }
    const supplier = input.supplier.trim();
    if (!supplier) throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', '供应商不能为空');
    const scope = input.date?.trim() && input.date.trim() !== 'all' ? input.date.trim() : 'all';
    const channel = input.channel ?? '';
    const preparation = this.getPreparation(scope === 'all' ? null : scope, channel || undefined);
    const group = preparation.groups.find((entry) => entry.kind === 'supplier' && entry.title === supplier);
    if (!group) {
      throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', `「${supplier}」在当前备货范围没有待备货产品`);
    }
    const plan = planSupplierStockConfirm(preparation.groups, group);
    const advancedOrderIds: number[] = [];
    const failedOrderIds: number[] = [];
    for (const orderId of plan.advanceOrderIds) {
      try {
        advanceOrder(orderId);
        advancedOrderIds.push(orderId);
      } catch {
        failedOrderIds.push(orderId);
      }
    }
    const advanced = new Set(advancedOrderIds);
    const confirmedAt = this.options.now?.() ?? new Date().toISOString();
    const items = group.items.map((item) => ({
      displayName: item.displayName,
      quantity: item.quantity,
      specs: item.specs.map((spec) => ({ ...spec })),
    }));
    const orderIds = [...plan.advanceOrderIds, ...plan.pendingOrderIds, ...failedOrderIds]
      .filter((orderId, index, list) => list.indexOf(orderId) === index);
    const orders = orderIds.map((orderId) => ({
      orderId,
      orderNo: this.options.orderNumber?.(orderId) ?? '',
      advanced: advanced.has(orderId),
    }));
    const itemCount = group.items.length;
    const totalQuantity = group.items.reduce((sum, item) => sum + item.quantity, 0);
    const id = confirmations.insert({
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note: (input.note ?? '').trim(),
      itemCount,
      totalQuantity,
      detailJson: JSON.stringify({ orders, items }),
      createdAt: confirmedAt,
    });
    const confirmation: StockConfirmation = {
      id,
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note: (input.note ?? '').trim(),
      itemCount,
      totalQuantity,
      orders,
      items,
    };
    return {
      confirmation,
      advancedOrderIds,
      pendingOrderIds: plan.pendingOrderIds,
      failedOrderIds,
    };
  }

  listConfirmations(filters: StockConfirmationFilters = {}): StockConfirmation[] {
    return this.options.confirmations?.list(filters) ?? [];
  }

  /** 备货工作台「按订单」视图：订单下逐行展示产品与是否已备货。 */
  getOrderView(date: string | null, channel?: string): StockOrderView {
    const rows = this.repository.listStockOrderItems(date ?? undefined, channel);
    return buildStockOrderView(rows, date);
  }

  /** 逐行确认备货；整单备齐的订单随后推进到「已备货」。只返回实际确认成功的行 id。 */
  confirmOrderItems(orderItemIds: number[]): { confirmedItemIds: number[]; advancedOrderIds: number[]; pendingReasons: string[] } {
    const confirmedAt = this.options.now?.() ?? new Date().toISOString();
    const confirmedItemIds = this.repository.confirmItems(orderItemIds, confirmedAt);
    const advancedOrderIds: number[] = [];
    const pendingReasons: string[] = [];
    this.tryAdvanceOrders(this.repository.orderIdsForItems(confirmedItemIds), advancedOrderIds, pendingReasons);
    return { confirmedItemIds, advancedOrderIds, pendingReasons };
  }

  /** 对已全部确认、却仍留在待备货的订单重试推进（例如先款后货刚收齐全款）。 */
  retryAdvanceOrders(orderIds: number[]): { advancedOrderIds: number[]; pendingReasons: string[] } {
    const advancedOrderIds: number[] = [];
    const pendingReasons: string[] = [];
    this.tryAdvanceOrders(orderIds, advancedOrderIds, pendingReasons);
    return { advancedOrderIds, pendingReasons };
  }

  /** 只推进仍在待备货、且全部产品行都已确认的订单。 */
  private tryAdvanceOrders(orderIds: number[], advancedOrderIds: number[], pendingReasons: string[]): void {
    const advanceOrder = this.options.advanceOrder;
    if (!advanceOrder) return;
    for (const orderId of orderIds) {
      const state = this.repository.getOrderStockState(orderId);
      if (!state || state.status !== 'pending_stock' || state.total === 0 || state.confirmed < state.total) continue;
      try {
        advanceOrder(orderId);
        advancedOrderIds.push(orderId);
      } catch (error) {
        // 财务未收齐等业务限制：保留已备货标记，订单继续留在待备货等待放行。
        pendingReasons.push(error instanceof Error ? error.message : '订单暂时不能转入已备货');
      }
    }
  }

  /** 撤销备货标记；订单因此不再备齐时，从「已备货」退回待备货。 */
  unconfirmOrderItems(orderItemIds: number[]): number {
    const clearedAt = this.options.now?.() ?? new Date().toISOString();
    const { cleared, orderIds } = this.repository.unconfirmItems(orderItemIds, clearedAt);
    for (const orderId of orderIds) {
      const state = this.repository.getOrderStockState(orderId);
      if (!state || state.status !== 'stock_reported' || state.confirmed >= state.total) continue;
      this.repository.revertOrderToPendingStock(orderId, clearedAt);
    }
    return cleared;
  }
}

function applyBadge(group: StockPreparationGroup, badge: StockConfirmationBadge | undefined): void {
  if (!badge) return;
  group.lastConfirmedAt = badge.confirmedAt;
  group.lastConfirmedBy = badge.confirmedBy;
  group.lastConfirmedOrderCount = badge.orderCount;
}

/** 把待备货明细行聚合为按供应商分组的备货表：同供应商同产品合并数量，未关联/未填供应商各自成警示组。 */
export function buildPreparation(rows: StockPreparationRow[], date: string | null): StockPreparation {
  const groupsByKey = new Map<string, StockPreparationGroup>();
  const itemsByKey = new Map<string, StockPreparationItem>();
  const orderIds = new Set<number>();

  for (const row of rows) {
    orderIds.add(Number(row.order_id));
    const linked = row.product_id != null;
    const supplier = linked ? String(row.product_supplier ?? '').trim() : '';
    const kind: StockPreparationGroupKind = !linked ? 'unlinked' : supplier ? 'supplier' : 'missing-supplier';
    const title = kind === 'unlinked' ? UNLINKED_GROUP_TITLE : kind === 'missing-supplier' ? MISSING_SUPPLIER_GROUP_TITLE : supplier;
    const groupKey = `${kind}\u0000${title}`;
    let group = groupsByKey.get(groupKey);
    if (!group) {
      group = { kind, title, items: [] };
      groupsByKey.set(groupKey, group);
    }

    const displayName = pickDisplayName(row);
    // 供应商分组内按品名合并（规格在括号里分行列出并累加）；未关联组保留按客户产品/手填行分开，便于逐条补关联。
    const itemKey = `${groupKey}\u0000${kind === 'unlinked'
      ? row.customer_product_id != null ? `cp${row.customer_product_id}` : `oi${row.order_item_id}`
      : `name:${displayName}`}`;
    let item = itemsByKey.get(itemKey);
    if (!item) {
      item = {
        systemProductId: linked ? Number(row.product_id) : null,
        customerProductId: row.customer_product_id == null ? null : Number(row.customer_product_id),
        displayName,
        quantity: 0,
        specs: [],
        orderIds: [],
      };
      itemsByKey.set(itemKey, item);
      group.items.push(item);
    }

    const quantity = Math.max(0, Math.trunc(Number(row.quantity) || 0));
    const specification = String(row.item_specification ?? '').trim();
    item.quantity += quantity;
    const spec = item.specs.find((entry) => entry.specification === specification);
    if (spec) spec.quantity += quantity;
    else item.specs.push({ specification, quantity });
    const orderId = Number(row.order_id);
    if (!item.orderIds.includes(orderId)) item.orderIds.push(orderId);
  }

  const groups = [...groupsByKey.values()];
  const supplierGroups = groups
    .filter((group) => group.kind === 'supplier')
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  const missingSupplierGroups = groups.filter((group) => group.kind === 'missing-supplier');
  const unlinkedGroups = groups.filter((group) => group.kind === 'unlinked');
  const orderedGroups = [...supplierGroups, ...missingSupplierGroups, ...unlinkedGroups];

  return {
    scope: date ?? 'all',
    orderCount: orderIds.size,
    supplierCount: supplierGroups.length,
    itemCount: orderedGroups.reduce((sum, group) => sum + group.items.length, 0),
    totalQuantity: orderedGroups.reduce(
      (sum, group) => sum + group.items.reduce((subtotal, item) => subtotal + item.quantity, 0),
      0,
    ),
    groups: orderedGroups,
  };
}

/** 把订单产品行聚合成「订单 → 产品」视图，保留每行的备货标记。 */
export function buildStockOrderView(rows: StockOrderRow[], date: string | null): StockOrderView {
  const orders = new Map<number, StockOrder>();
  for (const row of rows) {
    const orderId = Number(row.order_id);
    let order = orders.get(orderId);
    if (!order) {
      order = {
        orderId,
        orderNo: String(row.order_no ?? ''),
        customerName: String(row.customer_name ?? ''),
        orderedAt: String(row.ordered_at ?? ''),
        status: String(row.order_status ?? ''),
        items: [],
        confirmedCount: 0,
        totalCount: 0,
      };
      orders.set(orderId, order);
    }
    const linked = row.product_id != null;
    const supplier = linked ? String(row.product_supplier ?? '').trim() : '';
    const item: StockOrderItem = {
      orderItemId: Number(row.order_item_id),
      name: pickDisplayName(row),
      specification: String(row.item_specification ?? ''),
      quantity: Math.max(0, Math.trunc(Number(row.quantity) || 0)),
      supplier: !linked ? UNLINKED_GROUP_TITLE : supplier || MISSING_SUPPLIER_GROUP_TITLE,
      linked,
      confirmed: row.stock_confirmed_at != null,
      confirmedAt: row.stock_confirmed_at == null ? null : String(row.stock_confirmed_at),
      customerProductId: row.customer_product_id == null ? null : Number(row.customer_product_id),
    };
    order.items.push(item);
    order.totalCount += 1;
    if (item.confirmed) order.confirmedCount += 1;
  }
  const list = [...orders.values()].sort((a, b) => a.orderedAt.localeCompare(b.orderedAt) || a.orderId - b.orderId);
  return { scope: date ?? 'all', orders: list };
}

/** 显示名回退链：客户产品报供名称 → 系统产品名 → 订单快照名（未关联时兜底；规格单独在括号里展示）。 */
function pickDisplayName(row: StockPreparationRow): string {
  const supplierName = String(row.supplier_product_name ?? '').trim();
  if (supplierName) return supplierName;
  const productName = String(row.product_name ?? '').trim();
  if (productName) return productName;
  const snapshot = String(row.item_name ?? '').trim();
  return snapshot || '未命名产品';
}

export const ORDER_CHANNELS = ['online', 'offline'] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

export const ORDER_CHANNEL_LABELS: Record<OrderChannel, string> = {
  online: '线上',
  offline: '线下',
};

export function normalizeOrderChannel(value: unknown, fallback: OrderChannel = 'offline'): OrderChannel {
  return value === 'online' || value === 'offline' ? value : fallback;
}

export const ORDER_STATUS_SEQUENCE = [
  'label_pending',
  'pending_stock',
  'stock_reported',
  'pending_packing',
  'ship_pending',
  'shipping',
  'shipped',
] as const;

export type OrderStatus = (typeof ORDER_STATUS_SEQUENCE)[number];

/**
 * 订单草稿状态：不属于正式流程序列，仅允许 draft → pending_stock（发布）。
 * 独立定义避免把 draft 混入 ORDER_STATUS_SEQUENCE，影响既有索引推导逻辑。
 */
export const ORDER_DRAFT_STATUS = 'draft' as const;

/** 全量订单状态（含草稿、拆合归档与客户取消），供类型与展示标签使用。 */
export type AnyOrderStatus = OrderStatus | typeof ORDER_DRAFT_STATUS | 'merged' | 'merged_back' | 'split' | 'cancelled';

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  label_pending: '待打印箱唛',
  pending_stock: '待备货',
  stock_reported: '已备货',
  pending_packing: '待打包',
  ship_pending: '待发货',
  shipping: '发货中',
  shipped: '已发货',
};

export const ORDER_STATUS_LABELS_WITH_DRAFT: Record<AnyOrderStatus, string> = {
  ...ORDER_STATUS_LABELS,
  [ORDER_DRAFT_STATUS]: '草稿',
  merged: '已合并',
  merged_back: '已并入主单',
  split: '已拆分',
  cancelled: '已取消',
};

export type ArchivedOrderStatus = 'merged' | 'merged_back' | 'split' | 'cancelled';

/** 归档状态（拆合归档 / 客户取消）：保留历史记录，但不再参与备货/发货流程与金额统计。 */
export function isArchivedOrderStatus(status: unknown): status is ArchivedOrderStatus {
  return status === 'merged' || status === 'merged_back' || status === 'split' || status === 'cancelled';
}

/**
 * 未发货状态：草稿、拆合归档不算，已发货排除。
 * 发货中仍属于未发完，允许继续处理和打印箱唛。
 */
export function isUnshippedStatus(status: unknown): boolean {
  return status !== ORDER_DRAFT_STATUS && status !== 'shipped' && !isArchivedOrderStatus(status);
}

export function isDraftStatus(status: unknown): status is typeof ORDER_DRAFT_STATUS {
  return status === ORDER_DRAFT_STATUS;
}

export type TransitionReason = 'manual' | 'rollback';

/** 只开放可撤销的上一步业务动作，不按序号盲目回退；已发货可退回发货中（有发货记录时由服务端拦截）。 */
const ROLLBACK_TARGETS: Partial<Record<OrderStatus, OrderStatus | 'draft'>> = {
  pending_stock: 'draft',
  stock_reported: 'pending_stock',
  pending_packing: 'stock_reported',
  ship_pending: 'pending_packing',
  shipping: 'ship_pending',
  shipped: 'shipping',
};
export const ORDER_ROLLBACK_TARGETS = ROLLBACK_TARGETS;

export function canRollback(from: OrderStatus, to: AnyOrderStatus): boolean {
  return ROLLBACK_TARGETS[from] === to;
}

export interface StatusTransitionContext {
  reason?: TransitionReason;
  trackingNo?: string | null;
  /** 快递月结/自提：允许空物流单号确认已发货。 */
  allowEmptyTracking?: boolean;
}

export interface PackagingOption {
  id?: string;
  name: string;
  outerLength?: number;
  outerWidth?: number;
  outerHeight?: number;
  outerWeight?: number;
  packCount: number;
}

export interface CustomerProductSnapshot {
  customerProductId?: string;
  productName: string;
  sku: string;
  spec: string;
  packaging: PackagingOption[];
  remark?: string;
}

export interface OrderItemSnapshot extends CustomerProductSnapshot {
  id?: string;
  orderId?: string;
  quantity: number;
  packSizes: number[];
  lineRemark?: string;
}

export interface CartonLabelItem {
  sku: string;
  productName: string;
  spec: string;
  quantity: number;
  packSize: number;
}

export interface CartonLabel {
  id: string;
  orderId: string;
  orderNo: string;
  recipientName: string;
  cartonNo: number;
  totalCartons: number;
  items: CartonLabelItem[];
  printedAt?: string;
  manuallyEdited?: boolean;
}

export interface ShippingRow {
  totalCartons: number;
  shippingInfo: string;
}

export interface PaymentProof {
  id: string;
  relativePath: string;
  originalName: string;
  note: string;
  createdAt: string;
}

export interface Order {
  id: string;
  orderNo: string;
  orderTime: string;
  recipientName: string;
  shippingInfo: string;
  amount: number;
  trackingNo: string;
  status: OrderStatus;
  note: string;
}

export function canTransition(
  from: OrderStatus,
  to: AnyOrderStatus,
  context: StatusTransitionContext = {},
): boolean {
  if (context.reason === 'rollback') return canRollback(from, to);
  const fromIndex = ORDER_STATUS_SEQUENCE.indexOf(from);
  const toIndex = ORDER_STATUS_SEQUENCE.indexOf(to as OrderStatus);

  if (fromIndex < 0 || toIndex !== fromIndex + 1) return false;
  if (context.reason !== 'manual') return false;
  if (from === 'shipping' && to === 'shipped') {
    return Boolean(context.trackingNo?.trim()) || Boolean(context.allowEmptyTracking);
  }
  return true;
}

/**
 * 草稿订单的合法流转：仅允许发布（draft → pending_stock）。
 */
export function canDraftTransition(
  from: AnyOrderStatus,
  to: OrderStatus,
): boolean {
  return from === ORDER_DRAFT_STATUS && to === 'pending_stock';
}

export function getTransitionError(
  from: OrderStatus,
  to: AnyOrderStatus,
  context: StatusTransitionContext = {},
): string | null {
  if (from === to) return '订单状态未发生变化';
  if (context.reason === 'rollback') {
    return canRollback(from, to) ? null : '该订单当前状态不支持回退到目标状态';
  }

  const fromIndex = ORDER_STATUS_SEQUENCE.indexOf(from);
  const toIndex = ORDER_STATUS_SEQUENCE.indexOf(to as OrderStatus);
  if (fromIndex < 0 || toIndex !== fromIndex + 1) {
    return '订单状态只能按流程顺序逐步推进';
  }

  if (context.reason !== 'manual') {
    return '该状态推进必须由用户手动操作';
  }
  if (from === 'shipping' && to === 'shipped' && !context.trackingNo?.trim() && !context.allowEmptyTracking) {
    return '确认已发货前必须填写物流单号';
  }
  return canTransition(from, to, context) ? null : '当前条件不满足状态推进要求';
}

import { Ban, ChevronDown, ChevronLeft, ChevronRight, Clipboard, Copy, Download, Eye, EyeOff, Merge, Package, PackageCheck, ListFilter, Paperclip, Plus, Printer, RefreshCw, Save, Tag, Trash2, Truck, Zap } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { autoPack } from '../../shared/packing';
import LabelEditorModal, { type CartonLabel } from '../components/LabelEditorModal';
import Modal from '../components/Modal';
import SearchInput from '../components/SearchInput';
import OrderDetailModal from '../components/OrderDetailModal';
import OrderItemCards from '../components/OrderItemCards';
import OrderForm, { type CustomerProduct, type OrderDraft, type OrderStatus } from '../components/OrderForm';
import QuickOrderForm from '../components/orders/QuickOrderForm';
import OrderProductQuickList from '../components/orders/OrderProductQuickList';
import OrderSplitModal, { type SplitOrderGroupInput } from '../components/orders/OrderSplitModal';
import OrderMergeModal from '../components/orders/OrderMergeModal';
import OrderItemPricesModal from '../components/orders/OrderItemPricesModal';
import ShippingOrderMobileCard from '../components/orders/ShippingOrderMobileCard';
import OrdersFilterPanel from '../components/orders/OrdersFilterPanel';
import ShippingOrderTableRow from '../components/orders/ShippingOrderTableRow';
import PromoteCustomerModal from '../components/orders/PromoteCustomerModal';
import PrintWorkspace from '../components/PrintWorkspace';
import StatusCards from '../components/StatusCards';
import { ORDER_CHANNELS, ORDER_CHANNEL_LABELS, ORDER_STATUS_LABELS_WITH_DRAFT, isArchivedOrderStatus, type OrderChannel } from '../../shared/domain';
import { isPlatformTerminalStatus, platformStatusLabel, type PlatformLogisticsCompany } from '../../shared/platform-orders';
import { LOGISTICS_METHOD_LABELS, LOGISTICS_METHOD_OPTIONS, normalizeLogisticsMethod, type LogisticsMethod } from '../../shared/logistics-method';
import { getOrderNextAction, getOrderRollbackAction, isDraftOrder, isUnshippedOrder, type BatchAdvanceAction, type OrderNextAction } from '../order-workflow';
import { FINANCE_PAYMENT_STATUS_LABELS, isOrderPaymentCleared, type FinancePaymentStatus } from '../../shared/finance';
import { getOrderFinance, mergeOrders, splitOrder, updateOrderRemark, updateOrderLogisticsMethod, updateOrderItemQuick, listOrderTags, batchOrderTags, setOrderTags, setOrderRemarkRead, exportOrders, getPlatform1688LogisticsCompanies, retryPlatform1688Shipment, type ApiFinanceDetail, type OrderListStats, type OrderListTotals, type OrderTag } from '../api';
import { saveFileOrDownload } from '../file-save';
import { pageWindow, totalPages } from '../pagination';
import PaymentProofEditor, { type PaymentProofEditorHandle } from '../components/finance/PaymentProofEditor';
import RefundEditor from '../components/finance/RefundEditor';
import { OrderCostEditor, OrderItemCostEditor, OrderProfitSummaryCard } from '../components/orders/OrderProfitEditor';
import { badgeClass, errorText, money } from '../components/finance/finance-format';
import { calculateOrderProfit } from '../../shared/order-profit';
import { boxesForOrderSelection, buildShippingSheetLine, getOrderFulfillmentProgress, groupShippingOrders, remainingQuantity, type PartialShipmentEntryInput } from '../../shared/shipping';
import { formatDateTime } from '../../shared/formatters';
import { depositCents, normalizePaymentPolicy } from '../../shared/payment-policy';
import type { Company } from '../../shared/companies';
import type { Customer, CustomerSaveInput } from '../../shared/customers';
import { cartonLabelRequirement } from '../../shared/customers';
import { cartonLabelOrderRemark, formatCartonLabelRemarkLines } from '../../shared/carton-label-remark';
import { useIsNarrow } from '../use-is-narrow';
import { useHideOnScroll } from '../use-hide-on-scroll';
import { copyText } from '../copy-text';
import { buildOrderCopyDraft } from '../order-copy';

/** 服务端订单列表的筛选与分页状态；由 App 持有，筛选变更后重新请求。 */
export interface OrdersListQuery {
  channel: OrderChannel;
  statuses: OrderStatus[];
  q: string;
  /** 下单时间范围（YYYY-MM-DD，含首尾）；为空表示全部时间。 */
  dateFrom?: string;
  dateTo?: string;
  /** 「全部」页签下的状态多选筛选；为空/未设置表示不限状态。 */
  statusFilter?: OrderStatus[];
  /** 只看成本没核对完整的订单。 */
  costPending?: boolean;
  /** 平台来源筛选：'1688' / 'manual'；未设置表示不限。 */
  platform?: string;
  /** 异常分桶筛选键。 */
  alert?: string;
  /** 标签筛选：命中任一标签。 */
  tagIds?: number[];
  page: number;
  pageSize: number;
}

export interface OrdersPageProps {
  orders: OrderDraft[];
  ordersQuery: OrdersListQuery;
  /** 服务端筛选后的总条数（不是当前页条数）。 */
  ordersTotal?: number;
  /** 当前筛选结果（跨分页）的应收/已收/未收合计。 */
  ordersTotals?: OrderListTotals;
  ordersLoading?: boolean;
  /** 当前渠道的状态计数与渠道徽标；服务端统计，避免分页后数字失真。 */
  orderStats?: OrderListStats;
  onOrdersQueryChange: (patch: Partial<OrdersListQuery>) => void;
  /** 深链打开不在当前页的订单时按 ID 拉取详情。 */
  fetchOrderById?: (id: number | string) => Promise<OrderDraft | undefined>;
  customers: Customer[];
  companies?: Company[];
  /** 系统产品列表：订单内新增客户产品时用于关联系统产品。 */
  systemProducts?: import('../components/ProductEditor').ProductRecord[];
  labelsByOrderId?: Record<string, CartonLabel[]>;
  initialOrderId?: number | null;
  /** 工作台跳转：直接设置状态筛选并打开新建订单。 */
  initialStatus?: OrderStatus;
  onInitialStatusConsumed?: () => void;
  /** 跨模块跳转时指定订单页签。 */
  initialChannel?: OrderChannel;
  onInitialChannelConsumed?: () => void;
  startCreate?: boolean;
  onStartCreateConsumed?: () => void;
  onSaveOrder: (order: OrderDraft) => void;
  /** 成本专用保存：拆分/合并单也允许补录，且不修改订单内容。 */
  onSaveOrderCosts?: (order: OrderDraft) => Promise<boolean> | boolean;
  /** 快速单保存：返回 false 时弹窗保持打开，避免单号重复等错误把已填内容清掉。 */
  onSaveQuickOrder?: (order: OrderDraft) => Promise<boolean>;
  onSaveDraft?: (order: OrderDraft) => void;
  onDeleteOrder?: (order: OrderDraft) => void;
  onSaveCustomerProduct?: (customerId: number, input: import('../../shared/customers').CustomerProductSaveInput) => Promise<import('../../shared/customers').CustomerProduct | undefined>;
  onCreateCustomer?: (input: CustomerSaveInput) => Promise<Customer>;
  onGetNextOrderNumber?: (date?: string) => Promise<string | undefined>;
  onDeleteContract?: (contractId: string) => Promise<void>;
  onGenerateContract?: (order: OrderDraft) => Promise<void>;
  onAdvanceStatus?: (order: OrderDraft, status: OrderStatus) => void;
  onRollbackStatus?: (order: OrderDraft, status: OrderStatus) => void;
  onBatchAdvance?: (orders: OrderDraft[], action: BatchAdvanceAction) => void;
  onPublishOrder?: (order: OrderDraft) => void;
  /** 客户取消订单：归档保留记录，财务清零，不再计入应收。 */
  onCancelOrder?: (order: OrderDraft, reason: string) => Promise<void> | void;
  /** 发货中：暂存物流单号，不推进状态。 */
  onSaveTracking?: (orderId: string, trackingNo: string) => Promise<boolean>;
  /** 发货中：保存选择的物流公司（1688 发货回传用）。 */
  onSaveLogisticsCompany?: (orderId: string, companyCode: string, companyName: string) => Promise<boolean>;
  /** 发货中：确认本批/合并发货，返回批次 ID 用于下载清单。 */
  onConfirmShipping?: (entries: PartialShipmentEntryInput[]) => Promise<{ batchId: number } | undefined>;
  onOpenFinance?: (order: OrderDraft) => void;
  onSaveLabels?: (order: OrderDraft, labels: CartonLabel[]) => void | Promise<CartonLabel[] | undefined>;
  onMergeLabels?: (order: OrderDraft, labelIds: string[]) => Promise<CartonLabel[] | undefined> | CartonLabel[] | undefined;
  onRestoreAutoLabels?: (order: OrderDraft) => Promise<CartonLabel[] | undefined> | CartonLabel[] | undefined;
  onPrintHistory?: (labels: CartonLabel[]) => void | Promise<void>;
  /** 临时客户转正后刷新订单与客户数据。 */
  onRefreshOrders?: () => void | Promise<void>;
  onNotify?: (message: string, kind?: 'success' | 'info' | 'error') => void;
}

const statusLabels: Record<OrderStatus, string> = ORDER_STATUS_LABELS_WITH_DRAFT;

function statusBadgeClass(status?: OrderStatus): string {
  if (status === 'draft') return 'badge badge-neutral';
  if (status === 'shipped') return 'badge badge-success';
  if (status === 'shipping') return 'badge badge-info';
  if (status === 'ship_pending') return 'badge badge-warning';
  return 'badge badge-neutral';
}

/** 订单标签胶囊：最多展示 3 个，超出 +N，title 全量。 */
function renderTagChips(tags?: Array<{ id: number; name: string; color: string }>, max = 3): ReactNode {
  if (!tags?.length) return null;
  const visible = tags.slice(0, max);
  const rest = tags.slice(max);
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
    {visible.map((tag) => (
      <span key={tag.id} title={tag.name} style={{
        fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 999,
        border: `1px solid ${tag.color || 'var(--color-border)'}`,
        color: tag.color || 'var(--color-text-secondary)',
        background: `${tag.color || 'transparent'}1a`,
        whiteSpace: 'nowrap', maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis',
      }}>{tag.name}</span>
    ))}
    {rest.length > 0 && <span title={rest.map((tag) => tag.name).join('、')} style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>+{rest.length}</span>}
  </span>;
}

function OrderRefreshButton({ className, refreshing, disabled, onClick }: { className: string; refreshing: boolean; disabled: boolean; onClick: () => void }) {
  return <button
    type="button"
    className={`orders-refresh-button ${className}`}
    title={refreshing ? '正在刷新订单数据' : '刷新订单数据'}
    aria-label="刷新订单数据"
    aria-busy={refreshing}
    disabled={disabled || refreshing}
    onClick={onClick}
  ><RefreshCw size={13} className={refreshing ? 'spin' : undefined} /><span>刷新</span></button>;
}

function orderKey(order: OrderDraft): string { return order.id ?? order.orderNo; }

/** 标贴 PDF 已随订单归档时，以归档附件为准，避免和标贴快捷入口重复；库存不足状态合并到该附件上。 */
function orderAttachmentGroups(order: OrderDraft) {
  const stickers = order.stickerAttachments ?? [];
  const contracts = order.contracts ?? [];
  const stickerByProductId = new Map(stickers.map((sticker) => [sticker.customerProductId, sticker]));
  const stickerByFileName = new Map(stickers.filter((sticker) => sticker.fileName).map((sticker) => [sticker.fileName, sticker]));
  const matchingSticker = (contract: NonNullable<OrderDraft['contracts']>[number]) => {
    const byProduct = contract.sourceCustomerProductId != null ? stickerByProductId.get(contract.sourceCustomerProductId) : undefined;
    // 订单归档时的附件分类可能是「其他文件」，不能只靠 label 分类，原文件名也要能命中。
    if (byProduct && (contract.category === 'label' || (byProduct.fileName && contract.name === byProduct.fileName))) return byProduct;
    if (contract.sourceCustomerProductId == null && contract.name) return stickerByFileName.get(contract.name);
    return undefined;
  };
  const archivedStickerProductIds = new Set(
    contracts.flatMap((contract) => {
      const sticker = matchingSticker(contract);
      return sticker ? [sticker.customerProductId] : [];
    }),
  );
  return {
    stickers: stickers.filter((sticker) => !archivedStickerProductIds.has(sticker.customerProductId)),
    contracts: contracts.map((contract) => ({ contract, sticker: matchingSticker(contract) })),
  };
}

function OrderAttachmentLinks({ order }: { order: OrderDraft }) {
  const { stickers, contracts } = orderAttachmentGroups(order);
  if (!stickers.length && !contracts.length) return null;
  return <div className="order-extra-files">
    {stickers.map((sticker) => <a key={`sticker-${sticker.customerProductId}`} href={`/files/${sticker.file}`} target="_blank" rel="noreferrer" className={sticker.remaining < sticker.required ? 'is-short' : undefined} title={`标贴：${sticker.fileName || sticker.name}（剩 ${sticker.remaining}，本单需 ${sticker.required}）`}><span>标贴 · {sticker.fileName || sticker.name}</span><Printer size={10} /></a>)}
    {contracts.map(({ contract, sticker }) => <a key={contract.id} href={contract.url} target="_blank" rel="noreferrer" className={sticker && sticker.remaining < sticker.required ? 'is-short' : undefined} title={sticker ? `标贴：${contract.name}（剩 ${sticker.remaining}，本单需 ${sticker.required}）` : contract.name}><span>{contract.name}</span><Printer size={10} /></a>)}
  </div>;
}

function orderPaymentStatus(order: OrderDraft): FinancePaymentStatus { return order.financeSummary?.paymentStatus ?? 'unpaid'; }

/** 拆分单/被合并单的财务挂在主单上，行内不能把主单已收当成自己的已收。 */
function financeFollowsMaster(order: OrderDraft): boolean {
  return order.financeMasterOrderId != null && Number(order.financeMasterOrderId) !== Number(order.id);
}

function isSplitChildOrder(order: OrderDraft): boolean {
  return order.splitFromOrderId != null;
}

/** 子单沿用主单单号，无障碍名称和确认文案用“子单 N”补充区分。 */
function orderRef(order: OrderDraft): string {
  return `${order.orderNo}${order.splitChildIndex ? ` 子单 ${order.splitChildIndex}` : ''}`;
}

const paymentBadgeClass: Record<FinancePaymentStatus, string> = {
  unpaid: 'badge badge-neutral',
  partial: 'badge badge-warning',
  paid: 'badge badge-success',
  overpaid: 'badge badge-info',
};

/** 平台单待买家付款：未付款不能发布进入流程。 */
function platformUnpaidGate(order: OrderDraft): string {
  return String(order.platform ?? '').trim() && order.platformStatus === 'waitbuyerpay'
    ? '待买家付款，暂不能发布；买家付款后再发货'
    : '';
}

/** 先款后货的付款门槛：未达门槛时返回拦截原因，用于按钮置灰和提示。 */
function paymentGateReason(order: OrderDraft, target: OrderStatus): string {
  if (normalizePaymentPolicy(order.paymentPolicy) !== 'prepay') return '';
  const receivableCents = order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100);
  const receivedCents = order.financeSummary?.receivedCents ?? 0;
  if (target === 'pending_stock') {
    const percent = Math.max(0, Math.min(100, order.depositPercent ?? 0));
    const requiredCents = percent > 0 ? depositCents(receivableCents, percent) : receivableCents;
    if (receivedCents >= requiredCents) return '';
    return percent > 0
      ? `先款后货：收齐定金 ¥${(requiredCents / 100).toFixed(2)}（已收 ¥${(receivedCents / 100).toFixed(2)}）才能发布`
      : `先款后货：收齐全款 ¥${(requiredCents / 100).toFixed(2)}（已收 ¥${(receivedCents / 100).toFixed(2)}）才能发布`;
  }
  if (target === 'pending_packing' && receivedCents < receivableCents) {
    return `先款后货：已收 ¥${(receivedCents / 100).toFixed(2)} / 应收 ¥${(receivableCents / 100).toFixed(2)}，收齐全款才能确认已备货`;
  }
  return '';
}

/** 确认发货的收款门槛：账期客户不受限，其余需收齐全款（与服务端一致）。 */
function shipmentPaymentGateReason(order: OrderDraft): string {
  if (normalizePaymentPolicy(order.paymentPolicy) === 'credit') return '';
  const receivableCents = order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100);
  const receivedCents = order.financeSummary?.receivedCents ?? 0;
  if (receivedCents >= receivableCents) return '';
  return `已收 ¥${(receivedCents / 100).toFixed(2)} / 应收 ¥${(receivableCents / 100).toFixed(2)}，收齐全款才能确认发货`;
}

function orderBoxCount(order: OrderDraft): number {
  return order.totalBoxes && order.totalBoxes > 0
    ? order.totalBoxes
    : order.items.reduce((sum, item) => sum + item.boxes, 0);
}

/** 手机端悬浮搜索框：下滑收起、回滑展开。收起状态只重渲染这个小组件，不牵动整页订单列表。 */
function OrdersSearchBar({ value, onChange, refresh }: { value: string; onChange: (value: string) => void; refresh?: ReactNode }) {
  const narrow = useIsNarrow();
  const [focused, setFocused] = useState(false);
  const hidden = useHideOnScroll(narrow && !focused);
  return <div className={`orders-search-row${hidden ? ' is-scroll-hidden' : ''}`}>
    <SearchInput
      value={value}
      onChange={onChange}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      placeholder="搜索订单号、客户、收件人、品名、SKU、规格"
    />
    {refresh}
  </div>;
}

export function fallbackLabels(order: OrderDraft): CartonLabel[] {
  // 兜底方案与后端 createAutomaticLabels 同一口径：配件不单独成箱、快递整单一张、
  // 产品备注按 labelRequirement 去重合并写进 boxRemark；订单备注单独带到 orderRemark；内部备注/详情说明绝不进入箱唛。
  const mainItems = order.items.filter((item) => !item.isAccessory);
  const accessoryItems = order.items.filter((item) => Boolean(item.isAccessory));
  const toLine = (item: OrderDraft['items'][number]) => ({
    orderItemId: Number.isSafeInteger(Number(item.id)) ? Number(item.id) : null,
    name: item.name,
    sku: item.sku,
    specification: item.specification,
    packSize: Math.max(1, Math.trunc(item.packSize || 1)),
    boxCount: 0,
    quantity: Math.max(1, Math.trunc(item.quantity)),
  });
  const accessoryLines = accessoryItems.map(toLine);
  const buildLabel = (
    cartonNo: number,
    totalCartons: number,
    key: string,
    lines: Array<ReturnType<typeof toLine> & { totalQuantity?: number }>,
    isTail: boolean,
    remarks: unknown[],
  ): CartonLabel => ({
    id: `${orderKey(order)}-label-${cartonNo}-${key}`,
    orderId: orderKey(order),
    orderNo: order.orderNo,
    recipientName: order.recipientName,
    cartonNo,
    totalCartons,
    isTail,
    manuallyEdited: false,
    boxRemark: formatCartonLabelRemarkLines(remarks),
    orderRemark: cartonLabelOrderRemark(order.remark),
    lines: lines.map((line, lineIndex) => ({
      id: `${key}-line-${lineIndex}`,
      orderItemId: line.orderItemId,
      sku: line.sku,
      name: line.name,
      specification: line.specification,
      packSize: line.packSize,
      quantity: line.quantity,
      boxCount: line.boxCount ?? 1,
      totalQuantity: line.totalQuantity ?? line.quantity,
      remark: '',
    })),
  });

  if (normalizeLogisticsMethod(order.logisticsMethod) === 'courier') {
    if (!mainItems.length && !accessoryLines.length) return [];
    const lines: Array<ReturnType<typeof toLine> & { totalQuantity?: number }> = [];
    mainItems.forEach((item) => {
      const quantity = Math.max(1, Math.trunc(item.quantity));
      const packSize = Math.max(1, Math.trunc(item.packSize || 1));
      lines.push({ ...toLine(item), quantity, boxCount: Math.max(1, Math.ceil(quantity / packSize)), totalQuantity: quantity });
    });
    accessoryLines.forEach((line) => lines.push(line));
    const remarks = [...mainItems, ...accessoryItems].map((item) => cartonLabelRequirement(item));
    return [buildLabel(1, 1, 'courier', lines, false, remarks)];
  }

  const packed = autoPack(mainItems.map((item) => ({
    id: item.id,
    orderId: orderKey(order),
    orderNo: order.orderNo,
    recipientName: order.recipientName,
    productName: item.name,
    sku: item.sku,
    spec: item.specification,
    quantity: Math.max(1, Math.trunc(item.quantity)),
    packSizes: (item.packaging?.map((pack) => Math.max(1, Math.trunc(pack.packSize))) ?? [Math.max(1, Math.trunc(item.packSize))]),
    remark: cartonLabelRequirement(item),
  })));

  if (!packed.length) {
    if (!accessoryLines.length) return [];
    return [buildLabel(1, 1, 'accessory-only', accessoryLines, false, accessoryItems.map((item) => cartonLabelRequirement(item)))];
  }

  return packed.map((box, index) => {
    const rawLines = box.tailItems?.length ? box.tailItems : [{
      sourceItemId: box.sourceItemIds[0],
      productName: box.productName,
      sku: box.sku,
      spec: box.spec,
      quantity: box.quantity,
      packSize: box.packSize,
      boxCount: box.boxCount ?? 1,
      totalQuantity: box.totalQuantity,
    }];
    const lines: Array<ReturnType<typeof toLine> & { totalQuantity?: number }> = rawLines.map((line) => ({
      orderItemId: line.sourceItemId == null ? null : Number(line.sourceItemId),
      name: line.productName,
      sku: line.sku,
      specification: line.spec,
      packSize: line.packSize,
      boxCount: line.boxCount ?? 1,
      quantity: line.quantity,
      totalQuantity: line.totalQuantity,
    }));
    if (index === 0) lines.push(...accessoryLines);
    const remarks = [
      ...rawLines.map((line) => line.remark),
      box.productRemark,
      ...(index === 0 ? accessoryItems.map((item) => cartonLabelRequirement(item)) : []),
    ];
    return buildLabel(box.cartonNo, box.totalCartons, box.id, lines, Boolean(box.isTail), remarks);
  });
}

const ORDERS_CHANNEL_STORAGE_KEY = 'workbench:orders-channel';

export default function OrdersPage({ orders, ordersQuery, ordersTotal = 0, ordersTotals, ordersLoading = false, orderStats, onOrdersQueryChange, fetchOrderById, customers, companies = [], systemProducts = [], labelsByOrderId, initialOrderId, initialStatus, onInitialStatusConsumed, initialChannel, onInitialChannelConsumed, startCreate, onStartCreateConsumed, onSaveOrder, onSaveOrderCosts, onSaveQuickOrder, onSaveDraft, onDeleteOrder, onSaveCustomerProduct, onCreateCustomer, onGetNextOrderNumber, onDeleteContract, onGenerateContract, onAdvanceStatus, onRollbackStatus, onBatchAdvance, onPublishOrder, onCancelOrder, onSaveTracking, onSaveLogisticsCompany, onConfirmShipping, onOpenFinance, onSaveLabels, onMergeLabels, onRestoreAutoLabels, onPrintHistory, onRefreshOrders, onNotify }: OrdersPageProps) {
  const activeChannel = ordersQuery.channel;
  const statusFilters = ordersQuery.statuses;
  const selectChannel = (channel: OrderChannel) => {
    setSelectedIds([]);
    try { localStorage.setItem(ORDERS_CHANNEL_STORAGE_KEY, channel); } catch { /* localStorage 不可用时仅当前页生效 */ }
    onOrdersQueryChange({ channel, page: 1 });
  };
  /** 搜索框即时输入，去抖后交给服务端查询，避免每敲一个字都发请求。 */
  const [queryInput, setQueryInput] = useState(ordersQuery.q);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = queryInput.trim();
      if (next !== ordersQuery.q) onOrdersQueryChange({ q: next, page: 1 });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [queryInput, ordersQuery.q, onOrdersQueryChange]);
  useEffect(() => { setQueryInput(ordersQuery.q); }, [ordersQuery.q]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [detailOrder, setDetailOrder] = useState<OrderDraft>();
  // 1688 自联物流公司列表（发货中选物流公司用）；缓存为空时服务端自动拉一次。
  const [platformLogisticsCompanies, setPlatformLogisticsCompanies] = useState<PlatformLogisticsCompany[]>([]);
  const [platformLogisticsError, setPlatformLogisticsError] = useState('');
  useEffect(() => {
    let cancelled = false;
    getPlatform1688LogisticsCompanies()
      .then((result) => {
        if (cancelled) return;
        setPlatformLogisticsCompanies(result.companies);
        setPlatformLogisticsError(result.error);
      })
      .catch((error) => {
        if (!cancelled) setPlatformLogisticsError(error instanceof Error ? error.message : '物流公司列表加载失败');
      });
    return () => { cancelled = true; };
  }, []);
  // 1688 发货回传手动重试：成功后刷新列表与详情，失败原因直接提示。
  const retryPlatformShipment = async (order: OrderDraft) => {
    if (!order.id) return;
    try {
      const result = await retryPlatform1688Shipment(order.id);
      if (result.success) {
        onNotify?.(result.skipped ? '1688 平台已发货，无需重复回传' : '物流单号已回传 1688', 'success');
      } else {
        onNotify?.(result.error || '1688 回传失败', 'error');
      }
      await onRefreshOrders?.();
      if (fetchOrderById) {
        const fresh = await fetchOrderById(order.id).catch(() => undefined);
        if (fresh) setDetailOrder(fresh);
      }
    } catch (error) {
      onNotify?.(errorText(error, '1688 回传失败'), 'error');
    }
  };
  // 渠道内联切换中：防止重复点击，按订单 id 标记。
  const [channelBusyIds, setChannelBusyIds] = useState<number[]>([]);
  const changeDeliveryChannel = async (order: OrderDraft, method: LogisticsMethod) => {
    if (!order.id) return;
    if (normalizeLogisticsMethod(order.logisticsMethod) === method) return;
    const id = Number(order.id);
    setChannelBusyIds((ids) => [...ids, id]);
    try {
      await updateOrderLogisticsMethod(id, method);
      await onRefreshOrders?.();
    } catch (error) {
      onNotify?.(errorText(error, '修改渠道失败'), 'error');
    } finally {
      setChannelBusyIds((ids) => ids.filter((current) => current !== id));
    }
  };
  // 订单标签：筛选面板与批量打标共用。
  const [allTags, setAllTags] = useState<OrderTag[]>([]);
  const [tagBatchOpen, setTagBatchOpen] = useState(false);
  const [batchTagPick, setBatchTagPick] = useState<number[]>([]);
  const [batchTagBusy, setBatchTagBusy] = useState(false);
  useEffect(() => { void listOrderTags().then(setAllTags).catch(() => undefined); }, []);
  const [splitTarget, setSplitTarget] = useState<OrderDraft>();
  const [mergeTarget, setMergeTarget] = useState<OrderDraft>();
  const [bulkMergeOrders, setBulkMergeOrders] = useState<OrderDraft[]>();
  const [collapsedMasters, setCollapsedMasters] = useState<Set<number>>(new Set());
  const [relatedOrders, setRelatedOrders] = useState<Record<string, OrderDraft>>({});
  const relationFetches = useRef(new Set<number>());
  const [productsOrder, setProductsOrder] = useState<OrderDraft>();
  const [pricesOrder, setPricesOrder] = useState<OrderDraft>();
  /** 订单行快速编辑：备货前改数量/备注（平台单另含报供规格）；待打包只改装箱数。 */
  const [quickItemTarget, setQuickItemTarget] = useState<{ order: OrderDraft; item: OrderDraft['items'][number] }>();
  const [quickSpec, setQuickSpec] = useState('');
  const [quickQty, setQuickQty] = useState('');
  const [quickPackSize, setQuickPackSize] = useState('');
  const [quickRemark, setQuickRemark] = useState('');
  const [quickLabelRemark, setQuickLabelRemark] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
  const [editingOrder, setEditingOrder] = useState<OrderDraft>();
  const [quickEditingOrder, setQuickEditingOrder] = useState<OrderDraft>();
  const [copyingOrder, setCopyingOrder] = useState<{ sourceNo: string; draft: OrderDraft }>();
  const [creating, setCreating] = useState(false);
  const [quickCreating, setQuickCreating] = useState(false);
  const [refreshingOrders, setRefreshingOrders] = useState(false);
  const [exportingOrders, setExportingOrders] = useState(false);
  const [labelOrder, setLabelOrder] = useState<OrderDraft>();
  const [labels, setLabels] = useState<CartonLabel[]>([]);
  const [printLabels, setPrintLabels] = useState<CartonLabel[]>([]);
  const [promoteName, setPromoteName] = useState<string | null>(null);
  const [financeOrder, setFinanceOrder] = useState<OrderDraft>();
  const [financeDetail, setFinanceDetail] = useState<ApiFinanceDetail>();
  const [financeLoading, setFinanceLoading] = useState(false);
  const financeEditorRef = useRef<PaymentProofEditorHandle>(null);
  const [costOrder, setCostOrder] = useState<OrderDraft>();
  const [costSaving, setCostSaving] = useState(false);
  // 小眼睛控制列表里的毛利显示；偏好存本地，刷新后保持。
  const [profitVisible, setProfitVisible] = useState(() => {
    try { return window.localStorage.getItem('orders-profit-hidden') !== '1'; } catch { return true; }
  });
  const toggleProfitVisible = () => {
    setProfitVisible((current) => {
      const next = !current;
      try { window.localStorage.setItem('orders-profit-hidden', next ? '0' : '1'); } catch { /* 本地存储不可用时只影响记忆 */ }
      return next;
    });
  };
  const [remarkOrder, setRemarkOrder] = useState<OrderDraft>();
  const [remarkDraft, setRemarkDraft] = useState('');
  /** 客户取消：可选填原因，确认后归档并清零应收。 */
  const [cancelTarget, setCancelTarget] = useState<OrderDraft>();
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [recipientOrder, setRecipientOrder] = useState<OrderDraft>();
  const [recipientNameDraft, setRecipientNameDraft] = useState('');
  const [recipientInfoDraft, setRecipientInfoDraft] = useState('');
  const [selectedShippingKeys, setSelectedShippingKeys] = useState<string[]>([]);
  const [shippingQuantities, setShippingQuantities] = useState<Record<string, Record<string, number>>>({});
  const [shippingSheetOpen, setShippingSheetOpen] = useState(false);
  const consumedInitialOrderId = useRef<number | null>(null);
  /** 深链订单正在按 ID 拉取时记住 ID，避免列表刷新导致 effect 重入并重复请求。 */
  const fetchingInitialOrderId = useRef<number | null>(null);
  useEffect(() => {
    if (!initialStatus) return;
    // 工作台入口已在 App 里把查询切到该状态；这里只在真正不一致时补一次，避免重复请求。
    const alreadyApplied = statusFilters.length === 1 && statusFilters[0] === initialStatus;
    if (!alreadyApplied) onOrdersQueryChange({ statuses: [initialStatus], page: 1 });
    onInitialStatusConsumed?.();
  }, [initialStatus, onInitialStatusConsumed, onOrdersQueryChange, statusFilters]);
  useEffect(() => {
    if (!startCreate) return;
    setCreating(true);
    onStartCreateConsumed?.();
  }, [startCreate, onStartCreateConsumed]);
  const narrow = useIsNarrow();

  const refreshOrderList = async () => {
    if (refreshingOrders || !onRefreshOrders) return;
    setRefreshingOrders(true);
    try {
      await onRefreshOrders();
    } catch (reason) {
      onNotify?.(reason instanceof Error ? reason.message : '刷新订单失败', 'error');
    } finally {
      setRefreshingOrders(false);
    }
  };

  // 订单导出：与列表同一套筛选条件（跨分页），按「线上统计表」列口径导出 xlsx（含总成本、收款金额、收款人、物流单号）。
  const exportOrderList = async () => {
    if (exportingOrders) return;
    setExportingOrders(true);
    try {
      const effectiveStatuses = ordersQuery.statuses.length ? ordersQuery.statuses : (ordersQuery.statusFilter ?? []);
      const blob = await exportOrders({
        channel: activeChannel,
        statuses: effectiveStatuses as never,
        q: ordersQuery.q,
        dateFrom: ordersQuery.dateFrom,
        dateTo: ordersQuery.dateTo,
        costPending: ordersQuery.costPending,
        platform: ordersQuery.platform,
        tagIds: ordersQuery.tagIds,
      });
      const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      await saveFileOrDownload(blob, `订单导出-${date}.xlsx`);
      onNotify?.('订单已导出', 'success');
    } catch (error) {
      onNotify?.(errorText(error, '订单导出失败'), 'error');
    } finally {
      setExportingOrders(false);
    }
  };

  useEffect(() => {
    if (!detailOrder) return;
    const refreshed = orders.find((order) => orderKey(order) === orderKey(detailOrder));
    if (refreshed && refreshed !== detailOrder) setDetailOrder(refreshed);
  }, [detailOrder, orders]);

  // 关联订单号可能不在当前页/当前渠道，打开详情时按 ID 补拉一次用于显示与跳转。
  useEffect(() => {
    if (!detailOrder) return;
    const ids = [detailOrder.splitFromOrderId, detailOrder.mergedIntoOrderId, detailOrder.financeMasterOrderId]
      .filter((id): id is number => id != null && Number(id) !== Number(detailOrder.id));
    for (const id of ids) {
      if (relatedOrders[String(id)] || orders.some((order) => Number(order.id) === id) || relationFetches.current.has(id) || !fetchOrderById) continue;
      relationFetches.current.add(id);
      void fetchOrderById(id).then((fetched) => {
        if (fetched) setRelatedOrders((current) => ({ ...current, [String(id)]: fetched }));
        else relationFetches.current.delete(id);
      }).catch(() => { relationFetches.current.delete(id); });
    }
  }, [detailOrder, orders, relatedOrders, fetchOrderById]);

  const openRelatedOrder = async (orderId: number) => {
    const known = relatedOrders[String(orderId)] ?? orders.find((order) => Number(order.id) === orderId);
    const next = known ?? await fetchOrderById?.(orderId);
    if (!next) {
      onNotify?.('关联订单不在当前列表，请刷新后重试', 'error');
      return;
    }
    setDetailOrder(next);
  };

  const confirmSplit = async (groups: SplitOrderGroupInput[]) => {
    if (!splitTarget?.id) return false;
    try {
      const result = await splitOrder(splitTarget.id, groups);
      onNotify?.(`已把 ${splitTarget.orderNo} 拆成 ${groups.length} 张子单，均沿用主单单号；子单已回到待备货`, 'success');
      setDetailOrder(undefined);
      setSplitTarget(undefined);
      setMergeTarget(undefined);
      await onRefreshOrders?.();
      return true;
    } catch (error) {
      onNotify?.(errorText(error, '拆分订单失败'), 'error');
      return false;
    }
  };

  const confirmMerge = async (orderIds: number[], masterOrderId: number) => {
    const findOrder = (id: number) => orders.find((item) => Number(item.id) === id)
      ?? bulkMergeOrders?.find((item) => Number(item.id) === id)
      ?? (Number(mergeTarget?.id) === id ? mergeTarget : undefined);
    const mergeChildrenToMaster = orderIds.every((id) => {
      const found = findOrder(id);
      return found?.splitFromOrderId != null && Number(found.financeMasterOrderId) === masterOrderId;
    });
    try {
      const order = await mergeOrders(orderIds, masterOrderId);
      onNotify?.(mergeChildrenToMaster
        ? `已把 ${orderIds.length} 张子单合并回主单 ${String(order.order_no ?? '')}，主单已回到待备货`
        : `已合并 ${orderIds.length} 张订单，财务汇总到主单 ${String(order.order_no ?? '')}`, 'success');
      setDetailOrder(undefined);
      setSplitTarget(undefined);
      setMergeTarget(undefined);
      setBulkMergeOrders(undefined);
      setSelectedIds([]);
      await onRefreshOrders?.();
      return true;
    } catch (error) {
      onNotify?.(errorText(error, '合并订单失败'), 'error');
      return false;
    }
  };

  const openBulkMerge = () => {
    if (selectedOrders.length < 2) {
      onNotify?.('至少选择两张订单才能合并', 'info');
      return;
    }
    const childSelections = selectedOrders.filter((order) => isSplitChildOrder(order));
    if (childSelections.length > 0) {
      if (childSelections.length !== selectedOrders.length) {
        onNotify?.('拆分子单只能和同一主单下的其他子单合并', 'error');
        return;
      }
      const roots = new Set(selectedOrders.map((order) => order.financeMasterOrderId == null ? null : Number(order.financeMasterOrderId)));
      if (roots.size !== 1 || roots.has(null)) {
        onNotify?.('只能合并同一主单下的子单', 'error');
        return;
      }
      if (selectedOrders.some((order) => order.status === 'shipping' || order.status === 'shipped')) {
        onNotify?.('发货中或已发货的子单不能合并', 'error');
        return;
      }
      setBulkMergeOrders(selectedOrders);
      return;
    }
    const first = selectedOrders[0];
    const customerKey = (order: OrderDraft) => order.customerId != null
      ? `id:${order.customerId}`
      : `name:${(order.customerName ?? '').trim().toLowerCase()}`;
    const same = selectedOrders.every((order) => customerKey(order) === customerKey(first)
      && (order.channel ?? 'offline') === (first.channel ?? 'offline')
      && order.recipientName.trim() === first.recipientName.trim()
      && order.recipientInfo.trim() === first.recipientInfo.trim());
    if (!same) {
      onNotify?.('只能合并同客户、同渠道、同收件信息的订单', 'error');
      return;
    }
    if (selectedOrders.some((order) => order.financeMasterOrderId != null || order.mergedIntoOrderId != null)) {
      onNotify?.('已关联拆分/合并单的订单不能再次合并，请从主单操作', 'error');
      return;
    }
    setBulkMergeOrders(selectedOrders);
  };

  useEffect(() => {
    if (!initialChannel) return;
    try { localStorage.setItem(ORDERS_CHANNEL_STORAGE_KEY, initialChannel); } catch { /* ignore */ }
    if (initialChannel !== activeChannel) {
      setSelectedIds([]);
      onOrdersQueryChange({ channel: initialChannel, page: 1 });
    }
    onInitialChannelConsumed?.();
  }, [initialChannel, onInitialChannelConsumed, onOrdersQueryChange, activeChannel]);

  useEffect(() => {
    if (initialOrderId == null || consumedInitialOrderId.current === initialOrderId) return;
    const order = orders.find((item) => String(item.id) === String(initialOrderId));
    if (order) {
      consumedInitialOrderId.current = initialOrderId;
      selectChannel(order.channel ?? 'offline');
      setDetailOrder(order);
      return;
    }
    // 列表已改成服务端分页：目标订单可能不在当前页/当前渠道，按 ID 直接取详情。
    // 注意不要在 effect 清理时取消请求：列表刷新会让 effect 重跑，取消后就会被 consumed 拦住而永远打不开。
    if (!fetchOrderById || fetchingInitialOrderId.current === initialOrderId) return;
    fetchingInitialOrderId.current = initialOrderId;
    void fetchOrderById(initialOrderId).then((fetched) => {
      if (fetchingInitialOrderId.current === initialOrderId) fetchingInitialOrderId.current = null;
      if (!fetched) return;
      consumedInitialOrderId.current = initialOrderId;
      selectChannel(fetched.channel ?? 'offline');
      setDetailOrder(fetched);
    });
  }, [initialOrderId, orders, fetchOrderById]);

  // 列表、状态数、渠道数都来自服务端，当前页不再做二次过滤。
  // 发货中表格允许直接填物流单号/确认发货，切换查询后新结果返回前不能拿旧页数据渲染：
  // 此时仍按订单状态再过滤一次，避免把「上一筛选」的订单误当成发货中订单操作。
  const relatedOrderLookup = useMemo(
    () => ({ ...Object.fromEntries(orders.map((order) => [String(order.id), order])), ...relatedOrders }),
    [orders, relatedOrders],
  );
  const counts: Partial<Record<'all' | OrderStatus, number>> = orderStats?.counts ?? {};
  const channelCounts: Record<string, number> = orderStats?.channelCounts ?? {};
  const orderPageCount = totalPages(ordersTotal, ordersQuery.pageSize);
  const orderRangeStart = ordersTotal === 0 ? 0 : (ordersQuery.page - 1) * ordersQuery.pageSize + 1;
  const orderRangeEnd = Math.min(ordersTotal, ordersQuery.page * ordersQuery.pageSize);
  const activeStatusKey = statusFilters.length === 1 ? statusFilters[0] : 'all';
  const showCreateOrder = activeStatusKey === 'all' || activeStatusKey === 'draft';
  const shippingViewActive = activeStatusKey === 'shipping';
  const visibleOrders = shippingViewActive ? orders.filter((order) => order.status === 'shipping') : orders;
  useEffect(() => {
    if (shippingViewActive) setSelectedIds([]);
  }, [shippingViewActive]);
  useEffect(() => {
    setSelectedShippingKeys([]);
    setShippingSheetOpen(false);
  }, [shippingViewActive, activeChannel]);
  // 服务端分页下跨页的选中项不可见也不能操作，翻页/换筛选时清空，避免“已选 N 条”对不上当前页。
  useEffect(() => {
    setSelectedIds([]);
    setSelectedShippingKeys([]);
    setShippingSheetOpen(false);
  }, [ordersQuery.page, ordersQuery.q, ordersQuery.statuses, activeChannel]);

  const selectedShippingOrders = useMemo(
    () => visibleOrders.filter((order) => selectedShippingKeys.includes(orderKey(order))),
    [visibleOrders, selectedShippingKeys],
  );
  const allShippingSelected = visibleOrders.length > 0 && visibleOrders.every((order) => selectedShippingKeys.includes(orderKey(order)));
  const toggleShippingSelection = (order: OrderDraft) => {
    const key = orderKey(order);
    setSelectedShippingKeys((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  };
  const toggleAllShipping = () => {
    setSelectedShippingKeys(allShippingSelected ? [] : visibleOrders.map(orderKey));
  };
  const updateShippingQuantities = (key: string, quantities: Record<string, number>) => {
    setShippingQuantities((current) => current[key] === quantities ? current : { ...current, [key]: quantities });
  };
  const shippingSheetLines = useMemo(() => {
    const groups = groupShippingOrders(selectedShippingOrders);
    return groups.map((group) => {
      const entries = group.orders.map((order) => {
        const quantities = shippingQuantities[orderKey(order)]
          ?? Object.fromEntries(order.items.map((item) => [item.id, remainingQuantity(item)]));
        const boxes = boxesForOrderSelection(
          order.items.map((item) => ({
            item,
            quantity: Math.min(remainingQuantity(item), Math.max(0, Math.trunc(Number(quantities[item.id] ?? 0) || 0))),
          })),
          { labelBoxes: order.totalBoxes, labelTotalQuantity: order.labelTotalQuantity },
        );
        return { boxes };
      }).filter((entry) => entry.boxes > 0);
      if (!entries.length) return '';
      return buildShippingSheetLine({ recipientName: group.recipientName, recipientInfo: group.recipientInfo, entries });
    }).filter(Boolean);
  }, [selectedShippingOrders, shippingQuantities]);
  const shippingSheetText = shippingSheetLines.join('\n\n');
  const copyShippingSheet = async () => {
    if (!shippingSheetText) {
      onNotify?.('勾选的订单还没有可复制的发货表内容', 'error');
      return;
    }
    if (await copyText(shippingSheetText)) onNotify?.(`已复制发货表（${shippingSheetLines.length} 个地址）`, 'success');
    else onNotify?.('复制失败，请手动选择文本复制', 'error');
  };
  const showAttachmentColumn = visibleOrders.some((order) => (order.contracts?.length ?? 0) > 0 || (order.stickerAttachments?.length ?? 0) > 0);
  // 表头列数：勾选列 + 8 个固定列 + 可选的附件列；间隔行要跨满整行。
  const orderTableColumnCount = 9 + (showAttachmentColumn ? 1 : 0);

  const openLabels = (order: OrderDraft) => {
    setLabelOrder(order);
    setLabels(labelsByOrderId?.[orderKey(order)] ?? fallbackLabels(order));
  };
  const printableOrders = visibleOrders.filter((order) => isUnshippedOrder(order) && !isDraftOrder(order));
  const selectedOrders = printableOrders.filter((order) => selectedIds.includes(orderKey(order)));
  const displayRows = useMemo(() => {
    const byId = new Map(visibleOrders.map((order) => [Number(order.id), order]));
    const childrenByMaster = new Map<number, OrderDraft[]>();
    for (const order of visibleOrders) {
      if (order.splitFromOrderId == null || !byId.has(order.splitFromOrderId)) continue;
      const children = childrenByMaster.get(order.splitFromOrderId) ?? [];
      children.push(order);
      childrenByMaster.set(order.splitFromOrderId, children);
    }
    const rows: Array<{ order: OrderDraft; depth: 0 | 1; childCount: number; canExpand: boolean; expanded: boolean }> = [];
    for (const order of visibleOrders) {
      if (order.splitFromOrderId != null && byId.has(order.splitFromOrderId)) continue;
      const children = childrenByMaster.get(Number(order.id)) ?? [];
      const expanded = children.length > 0 && !collapsedMasters.has(Number(order.id));
      rows.push({ order, depth: 0, childCount: children.length || order.splitChildCount || 0, canExpand: children.length > 0, expanded });
      if (expanded) {
        for (const child of children) rows.push({ order: child, depth: 1, childCount: 0, canExpand: false, expanded: false });
      }
    }
    return rows;
  }, [visibleOrders, collapsedMasters]);
  const toggleSplitMaster = (orderId: number) => {
    setCollapsedMasters((current) => {
      const next = new Set(current);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };
  const allPrintableSelected = printableOrders.length > 0 && printableOrders.every((order) => selectedIds.includes(orderKey(order)));
  const toggleAll = () => setSelectedIds((ids) => {
    const visiblePrintableIds = printableOrders.map(orderKey);
    if (allPrintableSelected) return ids.filter((id) => !visiblePrintableIds.includes(id));
    return [...new Set([...ids, ...visiblePrintableIds])];
  });
  const bulkPrint = () => setPrintLabels(selectedOrders.flatMap((order) => labelsByOrderId?.[orderKey(order)] ?? fallbackLabels(order)));
  const saveLabels = async (next: CartonLabel[]) => {
    setLabels(next);
    if (!labelOrder) return undefined;
    const saved = await onSaveLabels?.(labelOrder, next);
    return saved ?? next;
  };

  const openEdit = (order: OrderDraft) => {
    setDetailOrder(undefined);
    if (order.quickOrder) setQuickEditingOrder(order);
    else setEditingOrder(order);
  };
  const openCopy = (order: OrderDraft) => {
    if (!order.items.length) return;
    setDetailOrder(undefined);
    setEditingOrder(undefined);
    setCreating(false);
    setCopyingOrder({ sourceNo: order.orderNo, draft: buildOrderCopyDraft(order) });
  };
  const openFinanceModal = async (order: OrderDraft) => {
    if (!order.id) return;
    setFinanceOrder(order);
    setFinanceDetail(undefined);
    setFinanceLoading(true);
    try {
      setFinanceDetail(await getOrderFinance(order.id));
    } catch (error) {
      onNotify?.(errorText(error, '财务与水单加载失败'), 'error');
      setFinanceOrder(undefined);
    } finally {
      setFinanceLoading(false);
    }
  };
  const refreshFinance = async () => {
    if (!financeOrder?.id) return;
    setFinanceDetail(await getOrderFinance(financeOrder.id));
    await onRefreshOrders?.();
  };
  const saveFinanceModal = async () => {
    const shouldClose = await financeEditorRef.current?.savePending() ?? true;
    if (!shouldClose) return;
    setFinanceOrder(undefined);
    setFinanceDetail(undefined);
  };
  const openCostModal = (order: OrderDraft) => {
    if (order.quickOrder) { openEdit(order); return; }
    setCostOrder({ ...order, items: order.items.map((item) => ({ ...item })) });
  };
  const updateCostItem = (id: string, patch: Partial<OrderDraft['items'][number]>) => {
    setCostOrder((current) => current ? { ...current, items: current.items.map((item) => item.id === id ? { ...item, ...patch } : item) } : current);
  };
  const saveCosts = async () => {
    if (!costOrder) return;
    if (!onSaveOrderCosts) {
      onSaveOrder(costOrder);
      setCostOrder(undefined);
      return;
    }
    setCostSaving(true);
    try {
      const saved = await onSaveOrderCosts(costOrder);
      if (saved !== false) setCostOrder(undefined);
    } finally {
      setCostSaving(false);
    }
  };
  const openRemarkModal = (order: OrderDraft) => {
    setRemarkOrder(order);
    setRemarkDraft(order.remark ?? '');
  };
  const saveRemark = async () => {
    if (!remarkOrder) return;
    // 备注走独立通道：拆分子单的产品/金额被锁定，整单保存会被服务端拒绝。
    try {
      await updateOrderRemark(Number(remarkOrder.id), remarkDraft);
      setRemarkOrder(undefined);
      await onRefreshOrders?.();
      onNotify?.('备注已保存', 'success');
    } catch (error) {
      onNotify?.(errorText(error, '备注保存失败'), 'error');
    }
  };
  const openRecipientModal = (order: OrderDraft) => {
    if (order.status === 'shipped') return;
    setRecipientOrder(order);
    setRecipientNameDraft(order.recipientName ?? '');
    setRecipientInfoDraft(order.recipientInfo ?? '');
  };
  const saveRecipient = () => {
    if (!recipientOrder) return;
    if (!recipientNameDraft.trim()) {
      onNotify?.('收件人名称不能为空', 'error');
      return;
    }
    onSaveOrder({ ...recipientOrder, recipientName: recipientNameDraft.trim(), recipientInfo: recipientInfoDraft.trim() });
    setRecipientOrder(undefined);
  };
  const copyRecipientInfo = async () => {
    const name = recipientNameDraft.trim();
    const info = recipientInfoDraft.trim();
    const text = !info ? name : !name || info.includes(name) ? info : `${name} ${info}`;
    if (!text) {
      onNotify?.('收件信息为空，无法复制', 'error');
      return;
    }
    if (await copyText(text)) onNotify?.('已复制收件信息', 'success');
    else onNotify?.('复制失败，请手动选择文本复制', 'error');
  };
  const deleteOrder = (order: OrderDraft) => { if (!onDeleteOrder) return; onDeleteOrder(order); setDetailOrder(undefined); setEditingOrder(undefined); setQuickEditingOrder(undefined); setLabelOrder(undefined); };
  const confirmDeleteOrder = (order: OrderDraft) => {
    if (order.quickOrder && (order.financeSummary?.receivedCents ?? 0) > 0) {
      onNotify?.('该快速单已有收款，请先在财务详情作废收款后再删除', 'error');
      return;
    }
    if (!window.confirm(`确定删除订单“${order.orderNo}”吗？订单及其附件、箱唛数据将一并删除。`)) return;
    deleteOrder(order);
  };
  const openCancelModal = (order: OrderDraft) => {
    setDetailOrder(undefined);
    setCancelTarget(order);
    setCancelReason('');
  };
  const confirmCancelOrder = async () => {
    if (!cancelTarget || !onCancelOrder) return;
    setCancelBusy(true);
    try {
      await onCancelOrder(cancelTarget, cancelReason.trim());
      setCancelTarget(undefined);
      setCancelReason('');
    } catch {
      // 失败提示由上层弹出；保留弹窗便于修改原因后重试。
    } finally {
      setCancelBusy(false);
    }
  };
  /** 订单行快速编辑：备货前（草稿/待箱唛/待备货）改数量/备注；待打包只改装箱数。 */
  const canQuickEditItems = (order: OrderDraft) => !order.quickOrder
    && (order.status === 'draft' || order.status === 'label_pending' || order.status === 'pending_stock'
      || order.status === 'pending_packing')
    && !order.items.some((item) => (item.shippedQuantity ?? 0) > 0);
  const isPackOnlyQuickEdit = (order: OrderDraft) => order.status === 'pending_packing';
  const openQuickItem = (item: OrderDraft['items'][number]) => {
    if (!productsOrder) return;
    setQuickItemTarget({ order: productsOrder, item });
    setQuickSpec(item.specification || '牧田脚');
    setQuickQty(String(item.quantity));
    setQuickPackSize(String(item.packSize || 1));
    setQuickRemark(item.remark ?? '');
  };
  const saveQuickItem = async () => {
    if (!quickItemTarget?.order.id || !quickItemTarget.item.id) return;
    const orderId = quickItemTarget.order.id;
    const itemId = quickItemTarget.item.id;
    const isPlatform = Boolean(quickItemTarget.order.platform);
    const packOnly = isPackOnlyQuickEdit(quickItemTarget.order);
    const packSize = Math.trunc(Number(quickPackSize));
    if (!Number.isSafeInteger(packSize) || packSize <= 0) {
      onNotify?.('装箱数必须是正整数', 'error');
      return;
    }
    let quantity = packSize; // 占位，仅备货前使用
    let specification = '';
    let remark = '';
    if (!packOnly) {
      quantity = Math.trunc(Number(quickQty));
      if (!Number.isSafeInteger(quantity) || quantity <= 0) {
        onNotify?.('数量必须是正整数', 'error');
        return;
      }
      specification = quickSpec.trim();
      if (isPlatform && !specification) {
        onNotify?.('报供规格不能为空', 'error');
        return;
      }
      remark = quickRemark.trim();
    }
    setQuickBusy(true);
    try {
      await updateOrderItemQuick(orderId, itemId, packOnly
        ? { packSize }
        : { ...(isPlatform ? { specification } : {}), remark, quantity, packSize });
      setQuickItemTarget(undefined);
      onNotify?.(packOnly
        ? '已更新装箱数，箱唛已按新装箱数重排'
        : isPlatform ? '已更新报供规格与数量（订单金额与收付款未变）' : '已更新数量与备注（订单金额与应收已重算）', 'success');
      await onRefreshOrders?.();
      if (fetchOrderById) {
        const fresh = await fetchOrderById(Number(orderId)).catch(() => undefined);
        if (fresh) setProductsOrder(fresh);
      }
    } catch (error) {
      onNotify?.(errorText(error, '快速编辑失败'), 'error');
    } finally {
      setQuickBusy(false);
    }
  };

  // 草稿发布是不可逆的正式流程入口：桌面行内链接与手机胶囊共用同一确认文案。
  const publishOrder = (order: OrderDraft) => {
    if (!onPublishOrder) return;
    const unpaid = platformUnpaidGate(order);
    if (unpaid) { onNotify?.(unpaid, 'error'); return; }
    if (!window.confirm(`确定发布草稿订单“${order.orderNo}”吗？发布后将进入待备货流程。`)) return;
    onPublishOrder(order);
  };

  // 进入发货中页签：本次发货直接在该页签的订单卡片里编辑。
  const openShippingView = () => {
    setDetailOrder(undefined);
    setSelectedIds([]);
    onOrdersQueryChange({ statuses: ['shipping'], page: 1 });
  };

  /** 快递月结订单：待发货即可直接确认发货，不进发货中、不填物流单号。 */
  const isCourierDirect = (order: OrderDraft) => order.status === 'ship_pending'
    && order.logisticsMethod === 'courier'
    && Boolean(onConfirmShipping);

  const confirmCourierOrder = async (order: OrderDraft) => {
    if (!order.id || !onConfirmShipping) return;
    const entries = order.items
      .map((item) => ({ item, quantity: remainingQuantity(item) }))
      .filter((entry) => entry.quantity > 0);
    if (!entries.length) {
      onNotify?.('订单没有待发货数量', 'error');
      return;
    }
    if (!window.confirm(`确认订单 ${order.orderNo} 已发货？快递月结无需物流单号。`)) return;
    await onConfirmShipping([{
      orderId: Number(order.id),
      trackingNo: '',
      items: entries.map(({ item, quantity }) => ({ orderItemId: Number(item.id), quantity })),
    }]);
  };

  // 手机卡片把状态胶囊本身做成「一键推进」按钮：胶囊上直接写着下一步动作，点一下完成本步。
  // 缺对应回调时返回 undefined，让胶囊退回只读徽章，避免出现「点了没反应」的按钮。
  const cardStatusAction = (order: OrderDraft) => {
    const nextAction = getOrderNextAction(order.status);
    if (!nextAction) return undefined;
    const available = nextAction.kind === 'advance'
      ? Boolean(onAdvanceStatus)
      : nextAction.kind === 'shipping-view' ? true : Boolean(onPublishOrder);
    return available ? nextAction : undefined;
  };

  const runCardStatusAction = (order: OrderDraft, nextAction: OrderNextAction) => {
    if (isCourierDirect(order)) { void confirmCourierOrder(order); return; }
    if (nextAction.kind === 'advance') onAdvanceStatus?.(order, nextAction.target);
    else if (nextAction.kind === 'shipping-view') openShippingView();
    else publishOrder(order);
  };

  const renderCardStatus = (order: OrderDraft) => {
    const nextAction = cardStatusAction(order);
    const progress = getOrderFulfillmentProgress(order.items);
    const label = order.status ? statusLabels[order.status] : '-';
    const progressText = order.status === 'shipping' ? `已发 ${progress.shippedQuantity}/${progress.totalQuantity} 件 · 剩余 ${progress.remainingQuantity} 件` : undefined;
    // 工作台状态胶囊仍在「下一步」区；平台状态胶囊显示在订单号旁。
    if (!nextAction) return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}><span className={statusBadgeClass(order.status)} title={progressText}>{label}</span>{order.quickOrder && <span className="badge badge-accent">快速</span>}{renderTagChips(order.tags)}</span>;
    const nextLabel = isCourierDirect(order) ? '确认发货' : nextAction.label;
    const gate = isCourierDirect(order)
      ? shipmentPaymentGateReason(order)
      : nextAction.kind === 'advance' ? paymentGateReason(order, nextAction.target) : nextAction.kind === 'shipping-view' ? '' : (platformUnpaidGate(order) || paymentGateReason(order, 'pending_stock'));
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><button type="button" className={`status-action-pill tone-${(order.status ?? 'draft').replace(/_/g, '-')}`} aria-label={`${label}，一键${nextLabel}`} title={gate || `一键${nextLabel}${progressText ? ` · ${progressText}` : ''}`} disabled={Boolean(gate)} onClick={() => runCardStatusAction(order, nextAction)}><span className="status-action-pill-next">{nextLabel}</span></button></span>;
  };

  // 桌面表格行与手机卡片共用的操作按钮。草稿订单不显示箱唛/流程推进，改为发布入口。
  // 手机卡片里状态胶囊已承担「下一步」，用 hideNextAction 去掉重复的小字入口。
  const renderOrderActions = (order: OrderDraft, options?: { hideNextAction?: boolean; twoLine?: boolean }) => {
    const nextAction = getOrderNextAction(order.status);
    const rollbackAction = getOrderRollbackAction(order.status);
    const archived = isArchivedOrderStatus(order.status);
    const splitChild = isSplitChildOrder(order);
    const quickOrder = Boolean(order.quickOrder);
    const showNextAction = !options?.hideNextAction;
    const detailButton = <button type="button" className="link-button" onClick={() => setDetailOrder(order)}>详情</button>;
    const editButton = archived || splitChild ? null : <button type="button" className="link-button" onClick={() => openEdit(order)}>编辑</button>;
    const copyButton = !archived && !quickOrder && order.items.length > 0
      ? <button type="button" className="link-button" title="复制为新订单，改单号即可重复下单" onClick={() => openCopy(order)}>复制</button>
      : null;
    // 桌面两行操作区宽度只有 92px，复制用图标避免挤出第三列；手机卡片用文字更易点。
    const copyIconButton = !archived && !quickOrder && order.items.length > 0
      ? <button type="button" className="icon-button" title="复制订单（改单号即可重复下单）" aria-label="复制订单" onClick={() => openCopy(order)}><Copy size={14} /></button>
      : null;
    const publishGate = platformUnpaidGate(order) || paymentGateReason(order, 'pending_stock');
    const publishButton = order.status === 'draft' && showNextAction && onPublishOrder
      ? <button type="button" className="link-button muted" disabled={Boolean(publishGate)} title={publishGate || '校验并发布草稿订单，进入正式流程'} onClick={() => publishOrder(order)}>发布</button>
      : null;
    const advanceGate = nextAction?.kind === 'advance' ? paymentGateReason(order, nextAction.target) : '';
    const courierDirect = isCourierDirect(order);
    const courierGate = courierDirect ? shipmentPaymentGateReason(order) : '';
    const advanceButton = order.status !== 'draft' && showNextAction
      ? courierDirect
        ? <button type="button" className="link-button muted" disabled={Boolean(courierGate)} title={courierGate || '快递月结订单：直接确认发货，无需物流单号'} onClick={() => { void confirmCourierOrder(order); }}>确认发货</button>
        : nextAction?.kind === 'advance' && onAdvanceStatus
        ? <button type="button" className="link-button muted" disabled={Boolean(advanceGate)} title={advanceGate || nextAction.label} onClick={() => onAdvanceStatus(order, nextAction.target)}>{nextAction.label}</button>
        : nextAction?.kind === 'shipping-view'
          ? <button type="button" className="link-button muted" title="切到发货中页签直接填写本次发货" onClick={() => openShippingView()}>{nextAction.label}</button>
          : null
      : null;
    const hasShipments = !quickOrder && order.items.some((item) => (item.shippedQuantity ?? 0) > 0);
    const rollbackButton = order.status !== 'draft' && rollbackAction && onRollbackStatus && !hasShipments && !splitChild && !quickOrder
      ? <button type="button" className="link-button muted" title={`${rollbackAction.label}（保留物流、附件与收款数据）`} onClick={() => onRollbackStatus(order, rollbackAction.target)}>{order.status === 'shipped' ? rollbackAction.label : '回退'}</button>
      : null;
    const deleteButton = onDeleteOrder && !hasShipments && !archived && !splitChild
      ? <button type="button" className="icon-button danger" title="删除订单" onClick={() => confirmDeleteOrder(order)}><Trash2 size={14} /></button>
      : null;
    // 客户取消：低频率、破坏性操作，桌面收在详情里，手机卡片留一个图标入口。
    const cancelButton = onCancelOrder && !archived && !splitChild && order.status !== 'shipped' && !hasShipments
      ? <button type="button" className="icon-button danger" title="客户取消订单：归档保留记录，不再计入应收" aria-label={`取消订单${orderRef(order)}`} onClick={() => openCancelModal(order)}><Ban size={14} /></button>
      : null;
    if (options?.twoLine) {
      return <div className="row-actions is-two-line">
        <div className="row-actions-row is-top">
          <div className="row-actions-cell is-top">{detailButton}</div>
          <div className="row-actions-cell is-top">{editButton}</div>
          <div className="row-actions-cell is-top">{copyIconButton}</div>
        </div>
        <div className="row-actions-row is-bottom">
          <div className="row-actions-cell is-bottom">{publishButton ?? advanceButton}</div>
          <div className="row-actions-cell is-bottom">{rollbackButton}</div>
          <div className="row-actions-cell is-bottom">{deleteButton}</div>
        </div>
      </div>;
    }
    return <div className="row-actions">{detailButton}{editButton}{copyButton}{order.status === 'draft' ? publishButton : <>{advanceButton}{rollbackButton}</>}{cancelButton}{deleteButton}</div>;
  };

  // 详情内编辑标签 / 标记留言已阅。
  const changeOrderTags = async (order: OrderDraft, tagIds: number[]) => {
    if (!order.id) return;
    try {
      await setOrderTags(order.id, tagIds);
      onNotify?.('标签已更新', 'success');
      await onRefreshOrders?.();
    } catch (error) {
      onNotify?.(errorText(error, '标签更新失败'), 'error');
    }
  };
  const markRemarkRead = async (order: OrderDraft) => {
    if (!order.id) return;
    try {
      await setOrderRemarkRead(order.id, true);
      await onRefreshOrders?.();
    } catch (error) {
      onNotify?.(errorText(error, '标记留言已阅失败'), 'error');
    }
  };

  return <div className={`page-shell orders-page${(shippingViewActive ? selectedShippingOrders.length : selectedOrders.length) > 0 ? ' has-bulk-bar' : ''}`}>
    <div className="orders-channel-tabs" role="tablist" aria-label="订单渠道">
      {ORDER_CHANNELS.map((channel) => <button key={channel} type="button" role="tab" aria-selected={activeChannel === channel} className={activeChannel === channel ? 'is-active' : undefined} onClick={() => selectChannel(channel)}>{ORDER_CHANNEL_LABELS[channel]}订单<b>{channelCounts[channel] ?? 0}</b></button>)}
    </div>
    <section className="table-panel orders-panel">
      <div className="page-toolbar table-toolbar orders-table-toolbar">
        <div className="orders-toolbar-left">
          <OrdersSearchBar value={queryInput} onChange={setQueryInput} refresh={<OrderRefreshButton className="orders-refresh-inline" refreshing={refreshingOrders} disabled={!onRefreshOrders} onClick={() => { void refreshOrderList(); }} />} />
          <OrderRefreshButton className="orders-refresh-desktop" refreshing={refreshingOrders} disabled={!onRefreshOrders} onClick={() => { void refreshOrderList(); }} />
          <StatusCards activeKey={activeStatusKey} counts={counts} onSelect={(key) => onOrdersQueryChange({ statuses: key === 'all' ? [] : [key], page: 1 })} />
        </div>
        <div className="orders-toolbar-right">
          <OrdersFilterPanel
            dateFrom={ordersQuery.dateFrom}
            dateTo={ordersQuery.dateTo}
            statusFilter={ordersQuery.statusFilter}
            costPending={ordersQuery.costPending}
            platform={ordersQuery.platform}
            tags={allTags}
            tagIds={ordersQuery.tagIds}
            counts={counts}
            onChange={(patch) => onOrdersQueryChange({ ...patch, statuses: [], page: 1 })}
          />
          <span className="toolbar-count"><ListFilter size={14} />{ordersLoading ? '加载中…' : `${ordersTotal} 条订单`}</span>
          <button type="button" className="button button-secondary orders-export-button" title="按当前筛选导出订单 Excel（含成本明细、总成本、收款与物流信息）" aria-label="导出订单" disabled={exportingOrders} onClick={() => { void exportOrderList(); }}><Download size={15} />{exportingOrders ? '导出中…' : '导出'}</button>
          {showCreateOrder && <div className="orders-create-actions">
            {activeChannel === 'online' && <button type="button" className="button button-primary orders-create-button orders-quick-create-button" title="快速建单（线上零散订单直接记已发货）" aria-label="快速建单" onClick={() => setQuickCreating(true)}><Zap size={15} />快速</button>}
            <button type="button" className={`button ${activeChannel === 'online' ? 'button-secondary' : 'button-primary'} orders-create-button`} title="新建订单" aria-label="新建订单" onClick={() => setCreating(true)}><Plus size={15} />新建</button>
          </div>}
        </div>
      </div>
      {!shippingViewActive && <div className="orders-amount-summary" aria-label="当前筛选订单金额汇总">
        <span>应收<b>{money(ordersTotals?.receivableCents ?? 0)}</b></span>
        <span className="is-received">已收<b>{money(ordersTotals?.receivedCents ?? 0)}</b></span>
        <span className={(ordersTotals?.outstandingCents ?? 0) > 0 ? 'is-outstanding' : 'is-clear'}>未收<b>{money(ordersTotals?.outstandingCents ?? 0)}</b></span>
        {profitVisible && <span className={`is-profit${(ordersTotals?.profitCents ?? 0) < 0 ? ' is-loss' : ''}`} title={`只统计成本已核对完整的 ${ordersTotals?.profitOrderCount ?? 0} 单；还有 ${ordersTotals?.costPendingOrderCount ?? 0} 单成本待补，暂不计入`}>毛利<b>{money(ordersTotals?.profitCents ?? 0)}</b>{ordersTotals?.costPendingOrderCount ? <button type="button" className={`orders-pending-cost-link${ordersQuery.costPending ? ' is-active' : ''}`} aria-pressed={Boolean(ordersQuery.costPending)} title={ordersQuery.costPending ? '正在只看成本待补订单，点击取消筛选' : '只看成本待补订单'} onClick={() => onOrdersQueryChange({ costPending: ordersQuery.costPending ? undefined : true, page: 1 })}>{ordersTotals.costPendingOrderCount} 单待补</button> : null}</span>}
        <button type="button" className="icon-button orders-profit-toggle" title={profitVisible ? '隐藏毛利' : '显示毛利'} aria-label={profitVisible ? '隐藏毛利' : '显示毛利'} aria-pressed={!profitVisible} onClick={toggleProfitVisible}>{profitVisible ? <Eye size={16} /> : <EyeOff size={16} />}</button>
      </div>}
      {shippingViewActive ? <>
      <div className="table-scroll orders-table-desktop orders-shipping-table-wrap">
        <table className="data-table orders-data-table orders-shipping-table">
          <thead><tr>
            <th className="order-check-cell"><input type="checkbox" checked={allShippingSelected} onChange={toggleAllShipping} aria-label="选择当前列表发货中订单" /></th>
            <th className="order-no-cell">订单号</th>
            <th className="order-customer-cell">客户 / 收件人</th>
            <th className="order-product-cell">产品详情</th>
            <th className="order-box-cell">总箱数</th>
            <th className="order-status-cell">状态</th>
            <th className="order-tracking-cell">物流单号</th>
            <th className="order-ops-cell">操作</th>
          </tr></thead>
          <tbody>{visibleOrders.map((order) => <ShippingOrderTableRow
            key={orderKey(order)}
            order={order}
            selected={selectedShippingKeys.includes(orderKey(order))}
            onToggleSelect={() => toggleShippingSelection(order)}
            onQuantitiesChange={updateShippingQuantities}
            onOpenDetail={setDetailOrder}
            onEditLabels={openLabels}
            onEditRecipient={openRecipientModal}
            onRollbackStatus={onRollbackStatus}
            onConfirmShipping={onConfirmShipping}
            onSaveTracking={onSaveTracking}
            logisticsCompanies={platformLogisticsCompanies}
            logisticsCompaniesError={platformLogisticsError}
            onSaveLogisticsCompany={onSaveLogisticsCompany}
            onRefresh={onRefreshOrders}
            onNotify={onNotify}
          />)}</tbody>
        </table>
        {!visibleOrders.length && <div className="table-state">{ordersLoading ? '正在加载订单…' : '暂无符合条件的发货中订单'}</div>}
      </div>
      <div className="orders-card-list orders-shipping-mobile-list" aria-label="发货中订单">
        {visibleOrders.map((order) => <ShippingOrderMobileCard
          key={orderKey(order)}
          order={order}
          selected={selectedShippingKeys.includes(orderKey(order))}
          onToggleSelect={() => toggleShippingSelection(order)}
          onQuantitiesChange={updateShippingQuantities}
          onOpenDetail={setDetailOrder}
          onEditLabels={openLabels}
          onEditRecipient={openRecipientModal}
          onRollbackStatus={onRollbackStatus}
          onConfirmShipping={onConfirmShipping}
          onSaveTracking={onSaveTracking}
          logisticsCompanies={platformLogisticsCompanies}
          logisticsCompaniesError={platformLogisticsError}
          onSaveLogisticsCompany={onSaveLogisticsCompany}
          onRefresh={onRefreshOrders}
          onNotify={onNotify}
        />)}
        {!visibleOrders.length && <div className="table-state">{ordersLoading ? '正在加载订单…' : '暂无符合条件的发货中订单'}</div>}
      </div>
      {selectedShippingOrders.length > 0 && <div className="orders-bulk-bar orders-shipping-bulk-bar" role="region" aria-label="发货表批量操作">
        <span className="badge badge-accent">已选 {selectedShippingOrders.length} 单</span>
        <button type="button" className="button button-primary button-sm" onClick={() => setShippingSheetOpen(true)}>查看发货表</button>
        <button type="button" className="button button-ghost button-sm" onClick={() => setSelectedShippingKeys([])}>取消选择</button>
      </div>}
      </> : <>
      <div className="table-scroll orders-table-desktop">
        <table className="data-table orders-data-table orders-normal-table">
          <thead><tr><th className="order-check-cell"><input type="checkbox" checked={allPrintableSelected} onChange={toggleAll} aria-label="选择当前列表待打印箱唛订单" /></th>{[
            ['订单号', 'order-no-cell'],
            ['客户 / 收件人', 'order-customer-cell'],
            ['渠道', 'order-channel-cell'],
            ['产品详情', 'order-product-cell'],
            ['总箱数', 'order-box-cell'],
            ...(showAttachmentColumn ? [['附件', 'order-attachment-cell']] : []),
            ['备注', 'order-remark-cell'],
            ['金额', 'order-amount-cell is-right'],
            ['状态', 'order-status-cell'],
            ['操作', 'order-ops-cell'],
          ].map(([title, className]) => <th key={title} className={className}>{title}</th>)}</tr></thead>
          <tbody>{displayRows.map(({ order, depth, childCount, canExpand, expanded }, rowIndex) => {
            const id = orderKey(order); const boxCount = orderBoxCount(order);
            const archived = isArchivedOrderStatus(order.status);
            const cancelled = order.status === 'cancelled';
            const splitChild = isSplitChildOrder(order);
            const splitChildCount = order.splitChildCount ?? childCount;
            const financeOnMaster = financeFollowsMaster(order);
            const receivableCents = order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100);
            const receivedCents = order.financeSummary?.receivedCents ?? 0;
            const paymentCleared = isOrderPaymentCleared(receivableCents, receivedCents);
            const profit = calculateOrderProfit({
              amountCents: Math.round(Number(order.amount || 0) * 100),
              items: order.items,
              logisticsCostCents: order.logisticsCostCents,
              labelCostCents: order.labelCostCents,
              otherCostCents: order.otherCostCents,
              costConfirmed: order.costConfirmed,
            });
            // 子单和主单是同一个订单组：组内不隔开，只有不同订单之间才留间距。
            const groupEnd = rowIndex === displayRows.length - 1 || displayRows[rowIndex + 1].depth === 0;
            return <Fragment key={id}>
              {depth === 0 && rowIndex > 0 && <tr className="order-row-gap" aria-hidden="true"><td className="order-row-gap-cell" colSpan={orderTableColumnCount} /></tr>}
              <tr className={`${depth > 0 ? 'is-split-child' : ''}${childCount > 0 ? ' is-split-master' : ''}${groupEnd ? ' is-order-group-end' : ''}`}>
                <td className="order-check-cell">{canExpand
                  ? <button type="button" className="split-expand-button" aria-label={expanded ? `收起 ${order.orderNo} 的子单` : `展开 ${order.orderNo} 的子单`} title={expanded ? '收起子单' : '展开子单'} onClick={() => toggleSplitMaster(Number(order.id))}>{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>
                  : <input type="checkbox" disabled={!isUnshippedOrder(order) || isDraftOrder(order)} checked={isUnshippedOrder(order) && !isDraftOrder(order) && selectedIds.includes(id)} onChange={() => setSelectedIds((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id])} aria-label={`选择订单${orderRef(order)}`} />}</td>
                <td className="strong-cell order-no-cell"><div className="order-no-stack">
                  <span className="order-no-value">
                    {splitChild && <span className="split-child-badge">子单{order.splitChildIndex ? ` ${order.splitChildIndex}` : ''}</span>}
                    <span className="order-no-text" title={order.orderNo}>{order.orderNo}</span>
                    {order.platform && order.platformStatus && <span className={isPlatformTerminalStatus(order.platformStatus) ? 'badge badge-warning' : 'badge badge-neutral'} title={`1688 平台状态：${order.platformStatus}`} style={{ flexShrink: 0 }}>{platformStatusLabel(order.platformStatus)}</span>}
                  </span>
                  <span className="order-no-date" title={order.orderedAt ? `下单时间：${order.orderedAt}` : undefined}>{order.orderedAt.replace('T', ' ')}{childCount > 0 ? ` · ${childCount} 张子单` : ''}</span>
                </div></td>
                <td className="order-customer-cell"><div className="order-party"><strong className="order-party-customer" title={order.customerName || undefined}>{order.customerName || '未填客户'}{order.customerId == null && order.customerName?.trim() && <span className="badge badge-neutral" style={{ marginLeft: 5 }}>临时</span>}</strong>{order.status === 'shipped' || archived ? <span className="order-party-recipient" title={order.recipientName || undefined}>收件人：{order.recipientName || '—'}</span> : <button type="button" className="order-party-recipient order-recipient-link" title="编辑收件人信息" onClick={() => openRecipientModal(order)}>收件人：{order.recipientName || '未填'}</button>}</div></td>
                <td className="order-channel-cell"><select className="input order-channel-select" aria-label={`订单${orderRef(order)}渠道`} title={archived || order.status === 'shipped' ? '已发货/已归档订单不能改渠道' : '快递：备货完成即完成，不走打包发货；其余走完整流程'} disabled={archived || order.status === 'shipped' || channelBusyIds.includes(Number(order.id))} value={normalizeLogisticsMethod(order.logisticsMethod)} onChange={(event) => void changeDeliveryChannel(order, normalizeLogisticsMethod(event.target.value))}>{LOGISTICS_METHOD_OPTIONS.map((method) => <option key={method} value={method}>{LOGISTICS_METHOD_LABELS[method]}</option>)}</select></td>
                <td className="order-product-cell">{order.items.length > 0 ? <OrderProductQuickList order={order} onOpen={() => setProductsOrder(order)} /> : splitChildCount > 0 ? <span className="order-split-products-note">产品已拆分到 {splitChildCount} 张子单</span> : null}</td>
                <td className="order-box-cell">{order.quickOrder ? <span title="快速单不走箱唛流程">—</span> : archived ? <span title="已归档订单的箱唛不再参与打印">{boxCount}</span> : <button type="button" className="order-box-link" title="编辑/打印箱唛" aria-label={`编辑或打印订单${orderRef(order)}箱唛`} onClick={() => openLabels(order)}>{boxCount}</button>}</td>
                {showAttachmentColumn && <td className="order-attachment-cell">{((order.contracts?.length ?? 0) > 0 || (order.stickerAttachments?.length ?? 0) > 0) && <OrderAttachmentLinks order={order} />}</td>}
                <td className="order-remark-cell">{archived ? <span className="order-remark-full" title={order.remark?.trim() || undefined}>{order.remark?.trim() || '—'}</span> : <button type="button" className={`order-remark-full order-remark-edit${order.remark?.trim() ? '' : ' is-empty'}`} title={order.remark?.trim() ? order.remark : '点击添加备注'} aria-label={`编辑订单${orderRef(order)}备注`} onClick={() => openRemarkModal(order)}>{order.remark?.trim() || '点击添加'}</button>}</td>
                <td className="amount order-amount-cell"><button type="button" className="order-amount-link" title={cancelled ? '订单已取消，财务已清零' : financeOnMaster ? `查看主单 ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`} 财务与水单` : '查看/编辑财务与水单'} aria-label={`查看订单${orderRef(order)}财务与水单`} onClick={() => void openFinanceModal(order)}>¥ {order.amount || '0.00'}</button>{cancelled
                  ? <div className="payment-sub" style={{ color: 'var(--tone-text-soft)' }}>已取消 · 不计入应收</div>
                  : <>{financeOnMaster
                    ? <div className="payment-sub" style={{ color: 'var(--tone-text-soft)' }} title={`财务挂主单 ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`}`}>财务挂主单</div>
                    : <div className="payment-sub" style={{ color: paymentCleared ? 'var(--color-success)' : 'var(--color-danger)' }}>已收 {money(receivedCents)}</div>}{profitVisible && (splitChildCount > 0
                    ? <span className="order-profit-sub is-pending" title="拆分主单不录成本：产品行已分到子单，请在子订单里补录成本；毛利按子订单汇总">成本按子单核算</span>
                    : archived
                    ? <span className={`order-profit-sub ${profit.costComplete ? (profit.profitCents ?? 0) < 0 ? 'is-loss' : 'is-profit' : 'is-pending'}`} title="已归档订单的成本只读">{profit.costComplete ? `毛利 ¥${((profit.profitCents ?? 0) / 100).toFixed(2)}` : '成本待补'}</span>
                    : <button type="button" className={`order-profit-sub ${profit.costComplete ? (profit.profitCents ?? 0) < 0 ? 'is-loss' : 'is-profit' : 'is-pending'}`} title={profit.costComplete ? `毛利 ${(profit.profitCents ?? 0) / 100} · 毛利率 ${profit.marginPercent ?? '—'}%（点击调整成本）` : `成本待补：${profit.missingItemCount} 行产品未确认（点击补录成本）`} aria-label={`补录或调整订单${orderRef(order)}成本`} onClick={() => openCostModal(order)}>{profit.costComplete ? `毛利 ¥${((profit.profitCents ?? 0) / 100).toFixed(2)}` : '成本待补'}</button>)}</>}</td>
                <td className="order-status-cell"><span className={statusBadgeClass(order.status)}>{order.status ? statusLabels[order.status] : '-'}</span>{order.quickOrder && <span className="badge badge-accent" style={{ marginLeft: 5 }}>快速</span>}<span style={{ marginLeft: 5 }}>{renderTagChips(order.tags, 2)}</span>{order.status !== 'shipped' && (isArchivedOrderStatus(order.status)
                  ? (cancelled
                    ? <div className="status-sub is-printed" title="客户取消/交易关闭后归档，金额不再计入应收">已取消 · 不计入应收</div>
                    : <div className="status-sub is-printed" title={order.financeMasterOrderId != null ? `财务挂主单 ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`}` : '拆合归档订单'}>{order.status === 'split' ? ((order.splitChildCount ?? 0) > 0 ? `拆分主单 · ${order.splitChildCount} 张子单` : '财务主单') : '已并入主单'}{order.status !== 'split' && order.financeMasterOrderId != null && order.financeMasterOrderId !== Number(order.id) ? ` ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`}` : ''}</div>)
                  : <div className={`status-sub ${order.labelPrintedAt ? 'is-printed' : 'is-pending'}`} title={order.labelPrintedAt ? `箱唛打印时间：${formatDateTime(order.labelPrintedAt)}` : undefined}>{order.status === 'draft' ? '草稿订单，发布后进入流程' : order.labelPrintedAt ? '已打印箱唛' : '箱唛待打印'}</div>)}</td>
                <td className="order-ops-cell">{renderOrderActions(order, { twoLine: true })}</td>
              </tr>
            </Fragment>;
          })}</tbody>
        </table>
        {!visibleOrders.length && <div className="table-state">{ordersLoading ? '正在加载订单…' : '暂无符合条件的订单'}</div>}
      </div>
      <div className="orders-card-list" aria-label="订单卡片列表">{displayRows.map(({ order, depth, childCount, canExpand, expanded }) => {
        const boxCount = orderBoxCount(order);
        const archived = isArchivedOrderStatus(order.status);
        const cancelled = order.status === 'cancelled';
        const splitChild = isSplitChildOrder(order);
        const splitChildCount = order.splitChildCount ?? childCount;
        const financeOnMaster = financeFollowsMaster(order);
        const receivableCents = order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100);
        const receivedCents = order.financeSummary?.receivedCents ?? 0;
        const paymentCleared = isOrderPaymentCleared(receivableCents, receivedCents);
        const profit = calculateOrderProfit({
          amountCents: Math.round(Number(order.amount || 0) * 100),
          items: order.items,
          logisticsCostCents: order.logisticsCostCents,
          labelCostCents: order.labelCostCents,
          otherCostCents: order.otherCostCents,
          costConfirmed: order.costConfirmed,
        });
        return <article key={orderKey(order)} className={`order-card${depth > 0 ? ' is-split-child' : ''}${childCount > 0 ? ' is-split-master' : ''}`}>
          <div className="order-card-head">
            <div className="order-card-title"><strong>{splitChild && <span className="split-child-badge">子单{order.splitChildIndex ? ` ${order.splitChildIndex}` : ''}</span>}{order.orderNo}{order.platform && order.platformStatus && <span className={isPlatformTerminalStatus(order.platformStatus) ? 'badge badge-warning' : 'badge badge-neutral'} style={{ marginLeft: 5, flexShrink: 0 }}>{platformStatusLabel(order.platformStatus)}</span>}<span className={`badge ${normalizeLogisticsMethod(order.logisticsMethod) === 'courier' ? 'badge-info' : 'badge-neutral'}`} style={{ marginLeft: 5, flexShrink: 0 }} title={normalizeLogisticsMethod(order.logisticsMethod) === 'courier' ? '快递：备货完成即完成' : `${LOGISTICS_METHOD_LABELS[normalizeLogisticsMethod(order.logisticsMethod)]}：走打包发货流程`}>{LOGISTICS_METHOD_LABELS[normalizeLogisticsMethod(order.logisticsMethod)]}</span></strong><span>{order.customerId == null && order.customerName?.trim() ? '临时 · ' : ''}{order.customerName || '未填客户'} · <span className="order-card-date">{order.orderedAt.replace('T', ' ')}</span>{childCount > 0 ? ` · ${childCount} 张子单` : ''} · {order.status === 'shipped' || archived ? order.recipientName || '未填收件人' : <button type="button" className="order-recipient-link" title="编辑收件人信息" onClick={() => openRecipientModal(order)}>{order.recipientName || '未填收件人'}</button>}</span></div>
            {order.quickOrder ? <span className="order-box-link" title="快速单不走箱唛流程">—</span> : archived ? <span className="order-box-link" title="已归档订单的箱唛不再参与打印">{boxCount} 箱</span> : <button type="button" className="order-box-link" title="编辑/打印箱唛" aria-label={`编辑或打印订单${orderRef(order)}箱唛`} onClick={() => openLabels(order)}>{boxCount} 箱</button>}
            {renderCardStatus(order)}
          </div>
          <div className="order-card-mid">
            {order.items.length > 0 ? <OrderProductQuickList order={order} className="order-card-products" onOpen={() => setProductsOrder(order)} /> : splitChildCount > 0 ? <span className="order-split-products-note">产品已拆分到 {splitChildCount} 张子单</span> : null}
            <div className="order-card-money">
              <button type="button" className="order-card-amount" title={cancelled ? '订单已取消，财务已清零' : financeOnMaster ? `查看主单 ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`} 财务与水单` : '查看/编辑财务与水单'} aria-label={`查看订单${orderRef(order)}财务与水单`} onClick={() => void openFinanceModal(order)}>¥ {order.amount || '0.00'}</button>
              <span className="order-card-payment" style={{ color: cancelled || financeOnMaster ? 'var(--tone-text-soft)' : paymentCleared ? 'var(--color-success)' : 'var(--color-danger)' }}>{cancelled ? '已取消 · 不计入应收' : financeOnMaster ? '财务挂主单' : `已收 ${money(receivedCents)}`}</span>
              {!cancelled && profitVisible && (splitChildCount > 0
                ? <span className="order-card-profit-link finance-warning" title="拆分主单不录成本：产品行已分到子单，请在子订单里补录成本；毛利按子订单汇总">成本按子单核算</span>
                : archived
                ? <span className={`order-card-profit-link ${profit.costComplete ? (profit.profitCents ?? 0) < 0 ? 'finance-warning' : 'finance-positive' : 'finance-warning'}`} title="已归档订单的成本只读">{profit.costComplete ? `毛利 ¥${((profit.profitCents ?? 0) / 100).toFixed(2)}` : '成本待补'}</span>
                : <button type="button" className={`order-card-profit-link ${profit.costComplete ? (profit.profitCents ?? 0) < 0 ? 'finance-warning' : 'finance-positive' : 'finance-warning'}`} title={profit.costComplete ? '点击调整成本' : '点击补录成本'} aria-label={`补录或调整订单${orderRef(order)}成本`} onClick={() => openCostModal(order)}>{profit.costComplete ? `毛利 ¥${((profit.profitCents ?? 0) / 100).toFixed(2)}` : '成本待补'}</button>)}
            </div>
          </div>
          {order.status !== 'shipped' && <div className="order-card-meta">
            <span>{cancelled ? '已取消 · 不计入应收' : archived ? (order.status === 'split' ? `已归档 · ${childCount > 0 ? `拆分主单（${childCount} 张子单）` : '财务主单'}` : `已归档 · 财务挂主单${order.financeMasterOrderId != null ? ` ${order.financeMasterOrderNo ?? `#${order.financeMasterOrderId}`}` : ''}`) : order.status === 'draft' ? '草稿未发布' : order.labelPrintedAt ? '箱唛已打印' : '箱唛待打印'}</span>
            {canExpand && <button type="button" className="split-child-toggle" onClick={() => toggleSplitMaster(Number(order.id))}>{expanded ? '收起' : '展开'} {childCount} 张子单</button>}
          </div>}
          <div className="order-card-extra">
            {((order.contracts?.length ?? 0) > 0 || (order.stickerAttachments?.length ?? 0) > 0) && <div className="order-extra-section">
              <span className="order-extra-label"><Paperclip size={11} />附件</span>
              <OrderAttachmentLinks order={order} />
            </div>}
            <div className="order-extra-section">
              <span className="order-extra-label">备注</span>
              {archived
                ? <span className="order-remark-full" title={order.remark?.trim() || undefined}>{order.remark?.trim() || '—'}</span>
                : <button type="button" className={`order-remark-full order-remark-edit${order.remark?.trim() ? '' : ' is-empty'}`} title={order.remark?.trim() ? order.remark : '点击添加备注'} aria-label={`编辑订单${orderRef(order)}备注`} onClick={() => openRemarkModal(order)}>{order.remark?.trim() || '点击添加'}</button>}
            </div>
          </div>
          {renderOrderActions(order, { hideNextAction: true })}
        </article>;
      })}{!visibleOrders.length && <div className="table-state">{ordersLoading ? '正在加载订单…' : '暂无符合条件的订单'}</div>}</div>
      {selectedOrders.length > 0 && <div className="orders-bulk-bar" role="region" aria-label="批量操作">
        <span className="badge badge-accent">已选 {selectedOrders.length} 条</span>
        {selectedOrders.length >= 2 && <button type="button" className="button button-secondary button-sm" title="把所选同客户、同渠道、同收件信息的订单合并到一张主单" onClick={openBulkMerge}><Merge size={14} />合并订单</button>}
        <button type="button" className="button button-secondary button-sm" title="将所选待备货订单推进到待打包（快递订单会直接进入待发货）" onClick={() => onBatchAdvance?.(selectedOrders, 'stock')}><PackageCheck size={14} />一键备货</button>
        <button type="button" className="button button-secondary button-sm" title="将所选待打包订单完成打包，推进到待发货" onClick={() => onBatchAdvance?.(selectedOrders, 'pack')}><Package size={14} />一键打包</button>
        <button type="button" className="button button-secondary button-sm" title="将所选待发货订单推进到发货中，之后在发货中回填单号并确认" onClick={() => onBatchAdvance?.(selectedOrders, 'ship')}><Truck size={14} />进入发货中</button>
        <button type="button" className="button button-secondary button-sm" onClick={bulkPrint}><Printer size={14} />批量打印箱唛</button>
        {allTags.length > 0 && <button type="button" className="button button-secondary button-sm" title="给所选订单追加标签（不覆盖已有标签）" onClick={() => { setBatchTagPick([]); setTagBatchOpen(true); }}><Tag size={14} />标签</button>}
        <button type="button" className="button button-ghost button-sm" onClick={() => setSelectedIds([])}>取消选择</button>
      </div>}
      </>}
      {ordersTotal > 0 && <div className="orders-pagination">
        <span>第 {orderRangeStart}-{orderRangeEnd} 条 · 共 {ordersTotal} 条</span>
        <div className="orders-pagination-controls">
          <button className="icon-button orders-page-step" type="button" aria-label="上一页" title="上一页" disabled={ordersQuery.page <= 1 || ordersLoading} onClick={() => onOrdersQueryChange({ page: ordersQuery.page - 1 })}><ChevronLeft size={14} /></button>
          {pageWindow(ordersQuery.page, orderPageCount).map((entry, index) => entry === 'gap'
            ? <span className="orders-page-gap" key={`gap-${index}`}>…</span>
            : <button className={entry === ordersQuery.page ? 'orders-page-button is-current' : 'orders-page-button'} key={entry} type="button" aria-current={entry === ordersQuery.page ? 'page' : undefined} disabled={ordersLoading} onClick={() => onOrdersQueryChange({ page: entry })}>{entry}</button>)}
          <button className="icon-button orders-page-step" type="button" aria-label="下一页" title="下一页" disabled={ordersQuery.page >= orderPageCount || ordersLoading} onClick={() => onOrdersQueryChange({ page: ordersQuery.page + 1 })}><ChevronRight size={14} /></button>
          <span className="orders-pagination-page">第 {ordersQuery.page} / {orderPageCount} 页</span>
        </div>
      </div>}
    </section>

    <Modal open={creating || Boolean(editingOrder) || Boolean(copyingOrder)} title={editingOrder ? `编辑订单 · ${editingOrder.orderNo}` : copyingOrder ? `复制订单 · ${copyingOrder.sourceNo}` : '新建订单'} onClose={() => { setCreating(false); setEditingOrder(undefined); setCopyingOrder(undefined); }} width={1040}><OrderForm key={editingOrder?.id ?? (copyingOrder ? `copy-${copyingOrder.draft.copiedFromOrderId}` : creating ? `new-${activeChannel}` : 'closed')} value={editingOrder ?? copyingOrder?.draft} defaultChannel={activeChannel} customers={customers} companies={companies} systemProducts={systemProducts} onSaveCustomerProduct={onSaveCustomerProduct} onCreateCustomer={onCreateCustomer} onGetNextOrderNumber={onGetNextOrderNumber} onNotify={onNotify} onCustomersChanged={onRefreshOrders} onSubmit={(order) => { onSaveOrder(order); setCreating(false); setEditingOrder(undefined); setCopyingOrder(undefined); }} onSaveDraft={onSaveDraft ? (order) => { onSaveDraft(order); setCreating(false); setEditingOrder(undefined); setCopyingOrder(undefined); } : undefined} onCancel={() => { setCreating(false); setEditingOrder(undefined); setCopyingOrder(undefined); }} /></Modal>
    {(quickCreating || Boolean(quickEditingOrder)) && <QuickOrderForm key={quickEditingOrder ? `quick-${quickEditingOrder.id}` : 'quick-new'} open order={quickEditingOrder} onNotify={onNotify} onSubmit={async (order) => {
      const saved = onSaveQuickOrder ? await onSaveQuickOrder(order) : (onSaveOrder(order), true);
      if (saved) { setQuickCreating(false); setQuickEditingOrder(undefined); }
      return saved;
    }} onClose={() => { setQuickCreating(false); setQuickEditingOrder(undefined); }} />}
    <Modal open={Boolean(remarkOrder)} title={remarkOrder ? `订单备注 · ${remarkOrder.orderNo}` : '订单备注'} onClose={() => setRemarkOrder(undefined)} width={520}>
      <div style={{ display: 'grid', gap: 12 }}>
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>备注内容（显示在箱唛上）</span>
          <textarea aria-label="备注内容" rows={5} autoFocus value={remarkDraft} onChange={(event) => setRemarkDraft(event.target.value)} placeholder="例如：内盒分别贴 Makita、Dewalt 标签；会打印在箱唛上" style={{ width: '100%', minHeight: 110, padding: 8, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit', resize: 'vertical' }} />
        </label>
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" onClick={() => setRemarkOrder(undefined)}>取消</button>
          <button type="button" className="button button-primary" onClick={saveRemark}>保存备注</button>
        </div>
      </div>
    </Modal>
    <Modal open={Boolean(cancelTarget)} title={cancelTarget ? `取消订单 · ${cancelTarget.orderNo}` : '取消订单'} onClose={() => { if (!cancelBusy) setCancelTarget(undefined); }} width={460} compact>
      <div style={{ display: 'grid', gap: 12 }}>
        <div className="notice notice-warning">取消后订单归档保留记录，财务清零，不再计入应收、已收、未收与毛利；已取消不可撤销。</div>
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>取消原因（选填）</span>
          <textarea aria-label="取消原因" rows={3} value={cancelReason} onChange={(event) => setCancelReason(event.target.value)} placeholder="例如：客户在 1688 取消订单" style={{ width: '100%', minHeight: 72, padding: 8, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit', resize: 'vertical' }} />
        </label>
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" disabled={cancelBusy} onClick={() => setCancelTarget(undefined)}>再想想</button>
          <button type="button" className="button button-danger" disabled={cancelBusy} onClick={() => { void confirmCancelOrder(); }}>{cancelBusy ? '正在取消…' : '确认取消订单'}</button>
        </div>
      </div>
    </Modal>
    <Modal open={shippingSheetOpen} title="发货表" onClose={() => setShippingSheetOpen(false)} width={560} variant="drawer" className="orders-shipping-sheet-modal">
      <div className="orders-shipping-sheet-drawer">
        <div className="orders-shipping-sheet-head">
          <span>{shippingSheetLines.length} 个地址 · {selectedShippingOrders.length} 单</span>
          <button type="button" className="button button-primary" disabled={!shippingSheetText} onClick={() => { void copyShippingSheet(); }}>复制发货表</button>
        </div>
        <textarea className="textarea" readOnly rows={Math.max(6, Math.min(18, shippingSheetLines.length * 2))} value={shippingSheetText} aria-label="发货表" placeholder="勾选订单并填写本次数量后生成发货表" />
      </div>
    </Modal>
    <Modal open={Boolean(recipientOrder)} title={recipientOrder ? `收件人信息 · ${recipientOrder.orderNo}` : '收件人信息'} onClose={() => setRecipientOrder(undefined)} width={520} compact>
      <div style={{ display: 'grid', gap: 12 }}>
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>收件人姓名</span>
          <input aria-label="收件人姓名" autoFocus value={recipientNameDraft} onChange={(event) => setRecipientNameDraft(event.target.value)} placeholder="填写收件人姓名" style={{ width: '100%', height: 38, padding: '0 10px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit' }} />
        </label>
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>收件信息</span>
          <textarea aria-label="收件信息" rows={4} value={recipientInfoDraft} onChange={(event) => setRecipientInfoDraft(event.target.value)} placeholder="电话、地址等完整收件信息" style={{ width: '100%', minHeight: 96, padding: 8, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit', resize: 'vertical' }} />
        </label>
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" onClick={() => { void copyRecipientInfo(); }}><Clipboard size={14} />复制收件信息</button>
          <button type="button" className="button button-ghost" onClick={() => setRecipientOrder(undefined)}>取消</button>
          <button type="button" className="button button-primary" onClick={saveRecipient}>保存</button>
        </div>
      </div>
    </Modal>
    <Modal open={Boolean(costOrder)} title={costOrder ? `成本与利润 · ${costOrder.orderNo}` : '成本与利润'} onClose={() => setCostOrder(undefined)} width={860}>
      {costOrder && <div className="order-profit-editor-modal">
        <p className="order-cost-hint">成本会随订单一起保存；勾选“已核对”的行和整单费用才计入毛利。</p>
        <OrderProfitSummaryCard order={costOrder} />
        <OrderCostEditor order={costOrder} onChange={(patch) => setCostOrder((current) => current ? { ...current, ...patch } : current)} />
        <section className="order-item-cost-list">
          <div className="order-item-cost-list-head">
            <div><strong>产品单件成本</strong><span>逐行核对机头、电池、充电器、包装、配件和标贴</span></div>
            <span>{costOrder.items.length} 行</span>
          </div>
          {costOrder.items.map((item) => <div className="order-item-cost-row" key={item.id}>
            <div className="order-item-cost-row-head">
              <strong>{item.name || '未填产品'}</strong>
              <span>{item.specification || '未填规格'} · {item.quantity} 件</span>
            </div>
            <OrderItemCostEditor item={item} onChange={(patch) => updateCostItem(item.id, patch)} />
          </div>)}
          {!costOrder.items.length && <div className="table-state">先添加产品，再填写成本。</div>}
        </section>
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" disabled={costSaving} onClick={() => setCostOrder(undefined)}>取消</button>
          <button type="button" className="button button-primary" disabled={costSaving} onClick={() => { void saveCosts(); }}>{costSaving ? '保存中…' : '保存成本'}</button>
        </div>
      </div>}
    </Modal>
    <Modal open={Boolean(financeOrder)} title={financeOrder ? `财务与水单 · ${financeOrder.orderNo}` : '财务与水单'} onClose={() => { setFinanceOrder(undefined); setFinanceDetail(undefined); }} width={860} footer={financeDetail ? <button type="button" className="button button-primary" onClick={() => { void saveFinanceModal(); }}><Save size={14} />保存</button> : undefined}>
      {financeLoading && <div className="table-state">正在加载财务数据...</div>}
      {financeDetail && <div className="finance-detail">
        <div className="finance-detail-summary">
          <div><span>应收金额</span><strong>{money(financeDetail.finance.receivableCents)}</strong></div>
          <div><span>已收金额</span><strong className="finance-positive">{money(financeDetail.finance.receivedCents)}</strong>{financeDetail.finance.refundedCents > 0 && <small>已退 {money(financeDetail.finance.refundedCents)}</small>}</div>
          <div><span>{financeDetail.finance.overpaidCents > 0 ? '超收金额' : '未收金额'}</span><strong className={financeDetail.finance.outstandingCents > 0 || financeDetail.finance.overpaidCents > 0 ? 'finance-warning' : 'finance-positive'}>{money(financeDetail.finance.overpaidCents > 0 ? financeDetail.finance.overpaidCents : financeDetail.finance.outstandingCents)}</strong>{financeDetail.finance.overpaidCents > 0 && <small>客户多付，可在下方退款</small>}</div>
          <div><span>付款状态</span><b className={badgeClass(financeDetail.finance.paymentStatus)}>{FINANCE_PAYMENT_STATUS_LABELS[financeDetail.finance.paymentStatus]}</b></div>
        </div>
        {!isOrderPaymentCleared(financeDetail.finance.receivableCents, financeDetail.finance.receivedCents) && <div className="notice notice-warning">{String(financeDetail.order.channel ?? '') === 'online' ? '该订单尚未收齐全额货款；记录线上收款并收齐全款后才能确认发货。' : '该订单尚未收齐全额货款；上传水单并审核通过后才能确认发货。'}</div>}
        <PaymentProofEditor ref={financeEditorRef} mode="order-modal" detail={financeDetail} onRefresh={refreshFinance} onNotify={onNotify} />
        <RefundEditor detail={financeDetail} onRefresh={refreshFinance} onNotify={onNotify} />
        <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11 }}>发票编辑请从订单详情的“打开财务详情”进入财务页。</p>
      </div>}
    </Modal>
    <Modal open={tagBatchOpen} title={`批量打标 · 已选 ${selectedOrders.length} 条`} onClose={() => setTagBatchOpen(false)} width={420}>
      <div style={{ display: 'grid', gap: 10 }}>
        <p style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>给所选订单追加标签，不覆盖已有标签。</p>
        <div style={{ display: 'grid', gap: 6 }}>
          {allTags.map((tag) => <label key={tag.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={batchTagPick.includes(tag.id)} onChange={(event) => setBatchTagPick((current) => event.target.checked ? [...current, tag.id] : current.filter((id) => id !== tag.id))} />
            <span style={{ color: tag.color || undefined }}>{tag.name}</span>
          </label>)}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="button button-secondary" onClick={() => setTagBatchOpen(false)}>取消</button>
          <button type="button" className="button button-primary" disabled={batchTagBusy || !batchTagPick.length} onClick={async () => {
            setBatchTagBusy(true);
            try {
              await batchOrderTags(selectedOrders.map((order) => Number(order.id ?? 0)).filter((id) => id > 0), batchTagPick, 'add');
              onNotify?.('已批量打标', 'success');
              setTagBatchOpen(false);
              setSelectedIds([]);
              await onRefreshOrders?.();
            } catch (error) {
              onNotify?.(errorText(error, '批量打标失败'), 'error');
            } finally {
              setBatchTagBusy(false);
            }
          }}>{batchTagBusy ? '应用中…' : '应用标签'}</button>
        </div>
      </div>
    </Modal>
    <OrderDetailModal open={Boolean(detailOrder)} order={detailOrder} allTags={allTags} onChangeTags={changeOrderTags} onMarkRemarkRead={markRemarkRead} relatedOrders={relatedOrderLookup} onOpenRelatedOrder={(orderId) => { void openRelatedOrder(orderId); }} onSplitOrder={(order) => setSplitTarget(order)} onMergeOrder={(order) => setMergeTarget(order)} onEditItemPrices={(order) => setPricesOrder(order)} onClose={() => setDetailOrder(undefined)} onEditOrder={openEdit} onEditCosts={openCostModal} onCopyOrder={openCopy} onEditLabels={(order) => { setDetailOrder(undefined); openLabels(order); }} onPrintLabels={(order) => { setDetailOrder(undefined); setPrintLabels(labelsByOrderId?.[orderKey(order)] ?? fallbackLabels(order)); }} onDeleteContract={onDeleteContract} onDeleteOrder={onDeleteOrder ? confirmDeleteOrder : undefined} onAdvanceStatus={onAdvanceStatus} onRollbackStatus={onRollbackStatus} onPublishOrder={onPublishOrder} onCancelOrder={onCancelOrder ? openCancelModal : undefined} onOpenFinance={onOpenFinance} onPromoteCustomer={(order) => setPromoteName(order.customerName?.trim() ?? '')} onShipmentChanged={async () => { await onRefreshOrders?.(); }} onRetryPlatformShipment={retryPlatformShipment} onNotify={onNotify} />
    <OrderSplitModal open={Boolean(splitTarget)} order={splitTarget} onClose={() => setSplitTarget(undefined)} onConfirm={confirmSplit} />
    <OrderMergeModal open={Boolean(mergeTarget)} order={mergeTarget} onClose={() => setMergeTarget(undefined)} onConfirm={confirmMerge} />
    <OrderMergeModal open={Boolean(bulkMergeOrders)} order={bulkMergeOrders?.[0]} presetOrders={bulkMergeOrders} onClose={() => setBulkMergeOrders(undefined)} onConfirm={confirmMerge} />
    <OrderItemPricesModal open={Boolean(pricesOrder)} order={pricesOrder} onClose={() => setPricesOrder(undefined)} onNotify={onNotify} onSaved={async (saved) => {
      await onRefreshOrders?.();
      if (detailOrder && saved?.id != null && String(detailOrder.id) === String(saved.id) && fetchOrderById) {
        const fresh = await fetchOrderById(saved.id).catch(() => undefined);
        if (fresh) setDetailOrder(fresh);
      }
    }} />
    <Modal open={Boolean(productsOrder)} title={productsOrder ? `产品明细 · ${productsOrder.orderNo}` : '产品明细'} onClose={() => setProductsOrder(undefined)} width={920}>{productsOrder && <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'grid', gridTemplateColumns: narrow ? 'repeat(2, minmax(0, 1fr))' : 'repeat(5, minmax(0, 1fr))', gap: 12, padding: 12, background: 'var(--tone-surface-frost)', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)' }}>
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>订单号</span><strong style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{productsOrder.orderNo}</strong></div>
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>收件人</span><strong style={{ fontSize: 13 }}>{productsOrder.recipientName || '未填写'}</strong></div>
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>总箱数</span><strong style={{ fontSize: 13 }}>{orderBoxCount(productsOrder)}</strong><span style={{ color: 'var(--tone-text-soft)', fontSize: 11 }}>{productsOrder.items.length} 个品项</span></div>
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>订单金额</span><strong style={{ fontSize: 13, color: 'var(--tone-accent-text)' }}>{`¥ ${productsOrder.amount || '0.00'}`}</strong><span style={{ color: 'var(--tone-text-soft)', fontSize: 11 }}>{productsOrder.quickOrder ? '客户运费' : '运费'} · {`¥ ${((productsOrder.shippingCents ?? 0) / 100).toFixed(2)}`}</span></div>
        <div style={{ display: 'grid', gap: 4, minWidth: 0, alignItems: 'start' }}><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>付款状态</span><span className={paymentBadgeClass[orderPaymentStatus(productsOrder)]} style={{ justifySelf: 'start' }}>{FINANCE_PAYMENT_STATUS_LABELS[orderPaymentStatus(productsOrder)]}{orderPaymentStatus(productsOrder) === 'partial' && productsOrder.financeSummary ? ` · 已收 ¥${(productsOrder.financeSummary.receivedCents / 100).toFixed(2)}` : ''}</span></div>
      </div>
      <OrderItemCards order={productsOrder} showPackaging={false} onQuickEditItem={canQuickEditItems(productsOrder) ? openQuickItem : undefined} />
    </div>}</Modal>
    <Modal open={Boolean(quickItemTarget)} title={quickItemTarget ? `快速编辑 · ${quickItemTarget.item.name || '产品'}` : '快速编辑'} onClose={() => { if (!quickBusy) setQuickItemTarget(undefined); }} width={480} compact>
      <div style={{ display: 'grid', gap: 12 }}>
        {quickItemTarget && isPackOnlyQuickEdit(quickItemTarget.order) ? <>
          <label style={{ display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>装箱数（每箱件数）</span>
            <input aria-label="装箱数" type="number" min={1} step={1} value={quickPackSize} onChange={(event) => setQuickPackSize(event.target.value)} style={{ width: '100%', height: 38, padding: '0 10px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit' }} />
          </label>
          <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11 }}>待打包只可修改装箱数；保存后箱唛会按新装箱数重排（数量、规格、备注与金额不变）。</p>
        </> : <>
          {quickItemTarget?.order.platform && <label style={{ display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>报供规格（报给供应商的插脚口径）</span>
            <div className="segmented" role="group" aria-label="常用插脚规格">
              {['牧田脚', '得伟脚', '米沃奇脚'].map((option) => <button key={option} type="button" className={`segmented-item${quickSpec.trim() === option ? ' is-active' : ''}`} onClick={() => setQuickSpec(option)}>{option}</button>)}
            </div>
            <input aria-label="报供规格" value={quickSpec} onChange={(event) => setQuickSpec(event.target.value)} placeholder="默认牧田脚，也可以手填" style={{ width: '100%', height: 38, padding: '0 10px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit' }} />
          </label>}
          <label style={{ display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>数量</span>
            <input aria-label="数量" type="number" min={1} step={1} value={quickQty} onChange={(event) => setQuickQty(event.target.value)} style={{ width: '100%', height: 38, padding: '0 10px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit' }} />
          </label>
          <label style={{ display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>装箱数（每箱件数）</span>
            <input aria-label="装箱数" type="number" min={1} step={1} value={quickPackSize} onChange={(event) => setQuickPackSize(event.target.value)} style={{ width: '100%', height: 38, padding: '0 10px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit' }} />
          </label>
          <label style={{ display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{quickItemTarget?.order.platform ? '内部备注（1688 原规格，不打印）' : '内部备注（不打印）'}</span>
            <textarea aria-label="内部备注" rows={3} value={quickRemark} onChange={(event) => setQuickRemark(event.target.value)} placeholder={quickItemTarget?.order.platform ? '例如：裸机+10节一电一充' : '内部备注，不会印到箱唛上'} style={{ width: '100%', minHeight: 72, padding: 8, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', font: 'inherit', resize: 'vertical' }} />
          </label>
          <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11 }}>「产品备注」印上箱面：只改它不会重排箱唛，未手改的产品备注会自动同步，手改箱唛不动。{quickItemTarget?.order.platform ? '「内部备注」与报供规格不印上箱；订单金额、应收、已收不变。' : '「内部备注」不印上箱；改数量会按单价重算金额与应收（已收不变）。'}装箱数变了会按新装箱数重排箱唛。</p>
        </>}
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" disabled={quickBusy} onClick={() => setQuickItemTarget(undefined)}>取消</button>
          <button type="button" className="button button-primary" disabled={quickBusy} onClick={() => { void saveQuickItem(); }}>{quickBusy ? '保存中…' : '保存'}</button>
        </div>
      </div>
    </Modal>
    <LabelEditorModal open={Boolean(labelOrder)} order={labelOrder} labels={labels} onClose={() => setLabelOrder(undefined)} onSave={saveLabels} onMerge={onMergeLabels && labelOrder ? (ids) => { void Promise.resolve(onMergeLabels(labelOrder, ids)).then((next) => { if (next) setLabels(next); }); } : undefined} onRestoreAuto={onRestoreAutoLabels && labelOrder ? () => { void Promise.resolve(onRestoreAutoLabels(labelOrder)).then((next) => { if (next) setLabels(next); }); } : undefined} onPrint={(next) => setPrintLabels(next)} />
    <PrintWorkspace open={printLabels.length > 0} labels={printLabels} onClose={() => setPrintLabels([])} onPrinted={onPrintHistory} />
    <PromoteCustomerModal name={promoteName ?? ''} open={Boolean(promoteName)} onClose={() => setPromoteName(null)} onPromoted={async ({ customer, linkedCount }) => { setPromoteName(null); setDetailOrder(undefined); await onRefreshOrders?.(); onNotify?.(`已转正为客户「${customer.name}」，挂接 ${linkedCount} 个订单`, 'success'); }} />
  </div>;
}

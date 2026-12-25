import { Ban, Copy, Download, ExternalLink, FileText, Image as ImageIcon, Merge, Package, Printer, Scissors, Trash2, Truck, Undo2, UserRound, Wallet } from 'lucide-react';
import { useState } from 'react';
import { FINANCE_PAYMENT_STATUS_LABELS, INVOICE_STATUS_LABELS, PAYMENT_PROOF_STATUS_LABELS } from '../../shared/finance';
import { settlementLabel, invoiceDisplayLabel } from '../../shared/settlement';
import { getOrderFulfillmentProgress } from '../../shared/shipping';
import { normalizePaymentPolicy, paymentPolicySummary } from '../../shared/payment-policy';
import { LOGISTICS_METHOD_LABELS } from '../../shared/logistics-method';
import { quickCostLineTotals, quickCostSheetTotals } from '../../shared/quick-order-cost';
import { ORDER_STATUS_LABELS_WITH_DRAFT, isArchivedOrderStatus } from '../../shared/domain';
import { platformStatusLabel } from '../../shared/platform-orders';
import { formatDateTime } from '../../shared/formatters';
import { thumbUrl } from '../image-urls';
import { copyText } from '../copy-text';
import Modal from './Modal';
import AttachmentNameEditor from './AttachmentNameEditor';
import OrderItemCards from './OrderItemCards';
import type { OrderContractDraft, OrderDraft, OrderStatus } from './OrderForm';
import { getOrderNextAction, getOrderRollbackAction } from '../order-workflow';
import { OrderProfitSummaryCard } from './orders/OrderProfitEditor';
import OrderShipmentsPanel from './orders/OrderShipmentsPanel';

export interface OrderDetailModalProps {
  open: boolean;
  order?: OrderDraft;
  onClose: () => void;
  /** 可选的标签库；传入后可编辑标签。 */
  allTags?: Array<{ id: number; name: string; color: string }>;
  onChangeTags?: (order: OrderDraft, tagIds: number[]) => void;
  /** 标记买家留言已阅。 */
  onMarkRemarkRead?: (order: OrderDraft) => void;
  onEditOrder?: (order: OrderDraft) => void;
  /** 成本专用入口：拆分单/合并单不能整单编辑，但可以补录成本。 */
  onEditCosts?: (order: OrderDraft) => void;
  /** 单价专用入口：拆分子单不能整单编辑，但可以只改单价（自动回写主单应收）。 */
  onEditItemPrices?: (order: OrderDraft) => void;
  onCopyOrder?: (order: OrderDraft) => void;
  onEditLabels?: (order: OrderDraft) => void;
  onPrintLabels?: (order: OrderDraft) => void;
  onDeleteContract?: (contractId: string) => Promise<void>;
  onGenerateContract?: (order: OrderDraft) => Promise<void>;
  onDeleteOrder?: (order: OrderDraft) => void;
  onAdvanceStatus?: (order: OrderDraft, status: OrderStatus) => void;
  onRollbackStatus?: (order: OrderDraft, status: OrderStatus) => void;
  onPublishOrder?: (order: OrderDraft) => void;
  /** 客户取消：归档保留记录，财务清零，不再计入应收。 */
  onCancelOrder?: (order: OrderDraft) => void;
  onOpenFinance?: (order: OrderDraft) => void;
  onPromoteCustomer?: (order: OrderDraft) => void;
  onSplitOrder?: (order: OrderDraft) => void;
  onMergeOrder?: (order: OrderDraft) => void;
  /** 拆分来源 / 合并去向 / 财务主单的订单号，用于关联跳转。 */
  relatedOrders?: Record<string, OrderDraft>;
  onOpenRelatedOrder?: (orderId: number) => void;
  onShipmentChanged?: () => Promise<void> | void;
  /** 手动重试把物流单号回传 1688（仅平台单、已全部发货时显示）。 */
  onRetryPlatformShipment?: (order: OrderDraft) => Promise<void> | void;
  onNotify?: (message: string, kind?: 'success' | 'error' | 'info') => void;
}

const statusLabels: Record<OrderStatus, string> = ORDER_STATUS_LABELS_WITH_DRAFT;

const detailStyle = { display: 'grid', gap: 4, minWidth: 0 };
const labelStyle = { color: 'var(--tone-text-faint)', fontSize: 11 };
const valueStyle = { color: 'var(--tone-text-strong)', fontSize: 12, overflowWrap: 'anywhere' as const };

function formatFileSize(size = 0) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value?: string) {
  return value ? value.replace('T', ' ').slice(0, 16) : '未填写';
}

function isImageContract(contract: OrderContractDraft) {
  return contract.mimeType?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(contract.name);
}

const requirementAttachmentLabels: Record<string, string> = {
  label: '标贴文件',
  instruction: '说明书文件',
  packaging: '打包文件',
  other: '其他文件',
};

function moneyCents(value: number | null | undefined): string {
  return `¥ ${((value ?? 0) / 100).toFixed(2)}`;
}

function QuickCostBreakdown({ order }: { order: OrderDraft }) {
  const sheet = order.quickCost;
  if (!sheet) return null;
  const totals = quickCostSheetTotals(sheet);
  const shippingCents = order.logisticsCostCents ?? 0;
  const totalCostCents = totals.totalCostCents + shippingCents;
  const amountCents = Math.max(0, Math.round(Number(order.amount || 0) * 100));
  const profitCents = amountCents - totalCostCents;
  return <section style={{ display: 'grid', gap: 8, padding: 12, border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--tone-surface-frost)' }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
      <strong style={{ fontSize: 13 }}>快速单成本明细</strong>
      <span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>发货渠道：{LOGISTICS_METHOD_LABELS[order.logisticsMethod ?? 'courier']} · 收款人：{sheet.payeeName || '—'}</span>
    </div>
    <div style={{ display: 'grid', gap: 6 }}>
      {sheet.lines.map((line) => {
        const lineTotals = quickCostLineTotals(line);
        const pieces = [
          ['裸机', lineTotals.bareTotalCents],
          [`电池${line.batteryCount ? ` ×${line.batteryCount}` : ''}`, lineTotals.batteryTotalCents],
          [`充电器${line.chargerCount ? ` ×${line.chargerCount}` : ''}`, lineTotals.chargerTotalCents],
          ['配件', lineTotals.accessoryTotalCents],
          ['纸盒外箱', lineTotals.boxTotalCents],
          ['快递袋', lineTotals.expressBagTotalCents],
          ['标贴/说明书', lineTotals.labelManualTotalCents],
        ] as Array<[string, number]>;
        return <div key={line.id} style={{ display: 'grid', gap: 4, padding: '7px 8px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ color: 'var(--tone-text-strong)', fontSize: 12 }}>{line.name || '未填销售明细'} × {line.quantity}</strong>
            <strong style={{ color: 'var(--tone-accent-text)', fontSize: 12 }}>{moneyCents(lineTotals.lineTotalCents)}</strong>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', color: 'var(--tone-text-soft)', fontSize: 11 }}>
            {pieces.map(([label, value]) => <span key={label}>{label} {moneyCents(value)}</span>)}
          </div>
        </div>;
      })}
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px 14px', paddingTop: 6, borderTop: '1px solid var(--tone-border-soft)', color: 'var(--tone-text-soft)', fontSize: 11 }}>
      <span>发货运费 <b>{moneyCents(shippingCents)}</b></span>
      <span>平台佣金 <b>{moneyCents(totals.platformFeeCents)}</b></span>
      <span>总成本 <b style={{ color: 'var(--tone-accent-text)' }}>{moneyCents(totalCostCents)}</b></span>
      <span>收款金额 <b>{moneyCents(amountCents)}</b></span>
      <span>产生利润 <b style={{ color: profitCents < 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>{moneyCents(profitCents)}</b></span>
    </div>
  </section>;
}

export default function OrderDetailModal({
  open,
  order,
  onClose,
  allTags = [],
  onChangeTags,
  onMarkRemarkRead,
  onEditOrder,
  onEditCosts,
  onEditItemPrices,
  onCopyOrder,
  onEditLabels,
  onPrintLabels,
  onDeleteContract,
  onGenerateContract,
  onDeleteOrder,
  onAdvanceStatus,
  onRollbackStatus,
  onPublishOrder,
  onCancelOrder,
  onOpenFinance,
  onPromoteCustomer,
  onSplitOrder,
  onMergeOrder,
  relatedOrders,
  onOpenRelatedOrder,
  onShipmentChanged,
  onRetryPlatformShipment,
  onNotify,
}: OrderDetailModalProps) {
  const [deletingContractId, setDeletingContractId] = useState<string>();
  const [generatingContract, setGeneratingContract] = useState(false);
  const [platformRetryBusy, setPlatformRetryBusy] = useState(false);

  if (!order) return null;

  const nextAction = getOrderNextAction(order.status);
  const rollbackAction = getOrderRollbackAction(order.status);
  const contracts = order.contracts ?? [];
  const paymentProofs = order.paymentProofs ?? [];
  const labels = order.labels ?? [];
  const financePaymentStatus = (order.financeSummary?.paymentStatus ?? 'unpaid') as keyof typeof FINANCE_PAYMENT_STATUS_LABELS;
  const financeProofStatus = (order.financeSummary?.proofStatus ?? 'none') as keyof typeof PAYMENT_PROOF_STATUS_LABELS;
  const financeInvoiceStatus = (order.financeSummary?.invoiceStatus ?? 'not_requested') as keyof typeof INVOICE_STATUS_LABELS;
  const fulfillment = getOrderFulfillmentProgress(order.items);
  const shippingInProgress = order.status === 'shipping';
  const platformShipLabel = (() => {
    if (order.platform !== '1688') return '';
    if (order.platformShipStatus === 'success') return `已回传${order.platformShipPushedAt ? ` · ${formatDateTime(order.platformShipPushedAt)}` : ''}`;
    if (order.platformShipStatus === 'failed') return `失败：${order.platformShipError || '未知原因'}`;
    if (order.status === 'shipped') return order.trackingNo?.trim() ? '未回传' : '无物流单号，未回传';
    return '发货后自动回传';
  })();
  const canRetryPlatform = Boolean(onRetryPlatformShipment)
    && order.platform === '1688'
    && order.status === 'shipped'
    && Boolean(order.trackingNo?.trim())
    && order.platformShipStatus !== 'success';
  const quickOrder = Boolean(order.quickOrder);
  const hasShipments = !quickOrder && order.items.some((item) => (item.shippedQuantity ?? 0) > 0);
  const archived = isArchivedOrderStatus(order.status);
  const splitChild = order.splitFromOrderId != null;
  const splitChildren = order.splitChildren ?? [];
  const splitChildCount = splitChildren.length || order.splitChildCount || 0;
  const canSplit = !archived && !shippingInProgress && order.status !== 'shipped' && order.status !== 'draft' && !hasShipments && !splitChild && order.items.length > 0;
  const canMerge = !archived && order.status !== 'shipped'
    && (splitChild ? !shippingInProgress && !hasShipments : order.status === 'shipping' || !hasShipments);
  const currentOrderId = Number(order.id);
  const financeOnMaster = order.financeMasterOrderId != null && order.financeMasterOrderId !== currentOrderId;
  const relationLabel = (relatedId: number, fallback?: string | null) => fallback?.trim() || relatedOrders?.[String(relatedId)]?.orderNo || `#${relatedId}`;
  const relationLinks: Array<{ key: string; text: string; orderId: number }> = [];
  if (order.splitFromOrderId != null) {
    relationLinks.push({ key: 'split-from', text: `主单 ${relationLabel(order.splitFromOrderId, order.splitFromOrderNo)} 的子单${order.splitChildIndex ? ` ${order.splitChildIndex}` : ''}，财务挂主单`, orderId: order.splitFromOrderId });
  }
  if (order.mergedIntoOrderId != null) {
    relationLinks.push({ key: 'merged-into', text: `已合并到主单 ${relationLabel(order.mergedIntoOrderId, order.mergedIntoOrderNo)}，财务挂该主单`, orderId: order.mergedIntoOrderId });
  }
  if (order.financeMasterOrderId != null
    && order.financeMasterOrderId !== currentOrderId
    && order.financeMasterOrderId !== order.splitFromOrderId
    && order.financeMasterOrderId !== order.mergedIntoOrderId) {
    relationLinks.push({ key: 'finance-master', text: `财务挂主单 ${relationLabel(order.financeMasterOrderId, order.financeMasterOrderNo)}`, orderId: order.financeMasterOrderId });
  }

  const deleteContract = async (contract: OrderContractDraft) => {
    if (!onDeleteContract || deletingContractId || !window.confirm(`确定删除合同“${contract.name}”吗？`)) return;
    setDeletingContractId(contract.id);
    try {
      await onDeleteContract(contract.id);
    } finally {
      setDeletingContractId(undefined);
    }
  };

  const generateContract = async () => {
    if (!onGenerateContract || generatingContract) return;
    setGeneratingContract(true);
    try {
      await onGenerateContract(order);
    } finally {
      setGeneratingContract(false);
    }
  };

  return (
    <Modal open={open} title={`订单详情 · ${order.orderNo}${order.splitChildIndex ? ` · 子单 ${order.splitChildIndex}` : ''}`} onClose={onClose} width={760} variant="drawer" className="order-detail-drawer">
      <div style={{ display: 'grid', gap: 16 }}>
        <div className="order-detail-summary">
          <div style={detailStyle}><span style={labelStyle}>订单状态</span><strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: order.status === 'draft' ? 'var(--tone-text-soft)' : shippingInProgress ? 'var(--status-shipping)' : 'var(--tone-accent-text)', fontSize: 13 }}>{order.status ? statusLabels[order.status] : '未设置'}{quickOrder && <span className="badge badge-accent">快速</span>}</strong><span style={{ color: quickOrder ? 'var(--tone-accent-text)' : archived ? 'var(--tone-text-soft)' : shippingInProgress ? 'var(--status-shipping)' : order.status === 'draft' ? 'var(--tone-text-soft)' : order.labelPrintedAt ? 'var(--tone-accent-text)' : 'var(--color-warning-text)', fontSize: 11 }}>{quickOrder ? '快速单 · 已直接发货，无需备货/打包/箱唛' : archived ? (order.status === 'split' ? (splitChildCount > 0 ? `拆分主单 · ${splitChildCount} 张子单` : '已归档，保留为财务主单') : '已归档，财务挂主单') : shippingInProgress ? `已发 ${fulfillment.shippedQuantity}/${fulfillment.totalQuantity} 件 · 剩余 ${fulfillment.remainingQuantity} 件` : order.status === 'draft' ? '草稿订单，发布后进入正式流程' : order.labelPrintedAt ? `箱唛已打印 · ${formatDateTime(order.labelPrintedAt)}` : '箱唛待打印（不影响流程）'}</span></div>
          <div style={detailStyle}><span style={labelStyle}>下单时间</span><strong style={{ fontSize: 13 }}>{formatDate(order.orderedAt)}</strong>{order.createdBy && <span style={{ color: 'var(--tone-text-soft)', fontSize: 11 }}>创建人 · {order.createdBy}</span>}</div>
          <div style={detailStyle}><span style={labelStyle}>订单金额</span><strong style={{ fontSize: 13 }}>¥ {order.amount || '0.00'}</strong><span style={{ color: 'var(--tone-text-soft)', fontSize: 11 }}>{quickOrder ? '客户运费' : '运费'} · ¥ {((order.shippingCents ?? 0) / 100).toFixed(2)}</span></div>
          <div style={detailStyle}><span style={labelStyle}>付款方式</span><strong style={{ fontSize: 13 }}>{paymentPolicySummary(normalizePaymentPolicy(order.paymentPolicy), order.depositPercent ?? 0, order.creditDays ?? 0)}</strong></div>
          <div style={detailStyle}><span style={labelStyle}>总箱数</span><strong style={{ fontSize: 13 }}>{quickOrder || splitChildCount > 0 ? '—' : (order.totalBoxes ?? order.items.reduce((sum, item) => sum + item.boxes, 0))}</strong></div>
          <div style={detailStyle}><span style={labelStyle}>物流单号</span><strong style={{ fontSize: 13 }}>{order.trackingNo || '未填写'}</strong></div>
          {order.logisticsCompanyName && <div style={detailStyle}><span style={labelStyle}>物流公司</span><strong style={{ fontSize: 13 }}>{order.logisticsCompanyName}</strong></div>}
          {order.platform && <div style={detailStyle}><span style={labelStyle}>平台来源</span><strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>{order.platform}<button type="button" className="icon-button" title="复制平台单号（即订单号）" aria-label="复制平台单号" onClick={() => { void copyText(order.platformOrderNo || order.orderNo); }}><Copy size={13} /></button></strong><span style={{ color: 'var(--tone-text-soft)', fontSize: 11 }}>平台状态 · {order.platformStatus ? platformStatusLabel(order.platformStatus) : '—'}（单号即平台单号）</span>
            {order.platform === '1688' && <span style={{ color: order.platformShipStatus === 'failed' ? 'var(--tone-danger-text)' : order.platformShipStatus === 'success' ? 'var(--tone-accent-text)' : 'var(--tone-text-soft)', fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>1688 回传 · {platformShipLabel}
              {canRetryPlatform && <button type="button" className="link-button" disabled={platformRetryBusy} onClick={async () => { setPlatformRetryBusy(true); try { await onRetryPlatformShipment?.(order); } finally { setPlatformRetryBusy(false); } }}>{platformRetryBusy ? '回传中…' : '重新回传'}</button>}
            </span>}
          </div>}
        </div>

        {(allTags.length > 0 || (order.platform && order.remark?.trim())) && <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '4px 0' }}>
          {allTags.length > 0 && <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>标签</span>}
          {allTags.map((tag) => {
            const on = Boolean(order.tags?.some((current) => current.id === tag.id));
            if (!onChangeTags) return on ? <span key={tag.id} style={{ fontSize: 11, padding: '0 6px', borderRadius: 999, border: `1px solid ${tag.color || 'var(--color-border)'}`, color: tag.color || undefined }}>{tag.name}</span> : null;
            const ids = (order.tags ?? []).map((current) => current.id);
            return <button key={tag.id} type="button" aria-pressed={on} onClick={() => onChangeTags(order, on ? ids.filter((id) => id !== tag.id) : [...ids, tag.id])}
              style={{ fontSize: 11, padding: '0 8px', borderRadius: 999, cursor: 'pointer',
                border: `1px solid ${on ? (tag.color || 'var(--color-accent)') : 'var(--color-border)'}`,
                color: on ? (tag.color || 'var(--color-accent)') : 'var(--color-text-muted)',
                background: on ? `${tag.color || 'var(--color-accent)'}1a` : 'transparent' }}>{tag.name}</button>;
          })}
          {order.platform && order.remark?.trim() && !order.buyerRemarkRead && onMarkRemarkRead && <button type="button" className="link-button" style={{ fontSize: 11, marginLeft: 'auto' }} onClick={() => onMarkRemarkRead(order)}>标记留言已阅</button>}
        </div>}

        {relationLinks.length > 0 && <div className="order-relation-banner">
          {relationLinks.map((link) => <div key={link.key} className="order-relation-line">
            <span>{link.text}</span>
            {onOpenRelatedOrder && <button type="button" className="link-button" onClick={() => onOpenRelatedOrder(link.orderId)}>查看关联订单</button>}
          </div>)}
        </div>}

        {splitChildren.length > 0 && <section className="order-split-children">
          <div className="order-split-children-head"><Package size={15} /><strong>子订单（{splitChildren.length}）</strong><span>主单只保留财务；产品、箱唛和发货都在子单完成</span></div>
          <div className="order-split-children-list">
            {splitChildren.map((child, index) => <div key={child.id} className="order-split-child-row">
              <div className="order-split-child-main"><strong>子单 {child.splitChildIndex || index + 1} · {child.orderNo}</strong><span>{statusLabels[child.status as OrderStatus] ?? child.status} · {child.itemCount} 行 / {child.totalQuantity} 件</span></div>
              <span>¥ {(child.amountCents / 100).toFixed(2)}</span>
              {onOpenRelatedOrder && <button type="button" className="link-button" onClick={() => onOpenRelatedOrder(child.id)}>查看子单</button>}
            </div>)}
          </div>
        </section>}

        {order.financeSummary && <section style={{ display: 'grid', gap: 8, padding: 12, background: 'linear-gradient(135deg, var(--color-accent-soft), var(--color-surface) 62%)', border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)' }}>
          <div className="order-detail-finance-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Wallet size={15} /><strong style={{ fontSize: 13 }}>{financeOnMaster ? '主单财务摘要' : '财务摘要'}</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>{financeOnMaster ? `（挂在 ${relationLabel(order.financeMasterOrderId!, order.financeMasterOrderNo)}，收款与发票以主单为准）` : '（水单审核通过后才计入已收）'}</span></div>
            {onOpenFinance && <button type="button" onClick={() => onOpenFinance(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', padding: '5px 10px', background: 'var(--color-accent-soft)', color: 'var(--tone-accent-text)', cursor: 'pointer', fontSize: 12 }}>打开财务详情</button>}
          </div>
          <div className="order-detail-finance-metrics">
            <div style={detailStyle}><span style={labelStyle}>应收金额</span><strong style={{ fontSize: 13 }}>{`¥ ${(order.financeSummary.receivableCents / 100).toFixed(2)}`}</strong></div>
            <div style={detailStyle}><span style={labelStyle}>已收金额</span><strong style={{ fontSize: 13, color: 'var(--color-success)' }}>{`¥ ${(order.financeSummary.receivedCents / 100).toFixed(2)}`}</strong>{order.financeSummary.refundedCents > 0 && <small style={{ color: 'var(--color-warning-text)', fontSize: 11 }}>已退 ¥{(order.financeSummary.refundedCents / 100).toFixed(2)}</small>}</div>
            <div style={detailStyle}><span style={labelStyle}>{order.financeSummary.overpaidCents > 0 ? '超收金额' : '未收金额'}</span><strong style={{ fontSize: 13, color: order.financeSummary.outstandingCents > 0 || order.financeSummary.overpaidCents > 0 ? 'var(--color-warning-text)' : 'var(--color-success)' }}>{order.financeSummary.overpaidCents > 0 ? `¥ ${(order.financeSummary.overpaidCents / 100).toFixed(2)}` : `¥ ${(order.financeSummary.outstandingCents / 100).toFixed(2)}`}</strong></div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <span style={{ padding: '3px 8px', borderRadius: 999, background: order.companyName ? 'var(--color-neutral-pill)' : 'var(--color-warning-soft)', color: order.companyName ? 'var(--color-text-secondary)' : 'var(--color-warning-text)', fontSize: 11 }}>公司：{order.companyName || '未分配'}</span>
            <span style={{ padding: '3px 8px', borderRadius: 999, background: 'var(--color-neutral-pill)', color: 'var(--color-text-secondary)', fontSize: 11 }}>结算：{settlementLabel(order.settlementType, order.personalInvoice)}</span>
            <span style={{ padding: '3px 8px', borderRadius: 999, background: 'var(--color-neutral-pill)', color: 'var(--color-text-secondary)', fontSize: 11 }}>付款：{FINANCE_PAYMENT_STATUS_LABELS[financePaymentStatus]}</span>
            <span style={{ padding: '3px 8px', borderRadius: 999, background: 'var(--color-neutral-pill)', color: 'var(--color-text-secondary)', fontSize: 11 }}>水单:{' '}{PAYMENT_PROOF_STATUS_LABELS[financeProofStatus]}</span>
            <span style={{ padding: '3px 8px', borderRadius: 999, background: 'var(--color-neutral-pill)', color: 'var(--color-text-secondary)', fontSize: 11 }}>发票：{invoiceDisplayLabel(order.settlementType, financeInvoiceStatus, order.personalInvoice)}</span>
          </div>
        </section>}

        {quickOrder && <QuickCostBreakdown order={order} />}
        {!quickOrder && order.items.length > 0 && <OrderProfitSummaryCard order={order} onEdit={(onEditCosts ?? onEditOrder) ? () => (onEditCosts ?? onEditOrder)!(order) : undefined} />}
        {!quickOrder && order.items.length === 0 && splitChildCount > 0 && (
          <section style={{ display: 'grid', gap: 6, padding: 12, background: 'var(--tone-surface-frost)', borderRadius: 'var(--radius-ui)' }}>
            <strong style={{ fontSize: 13 }}>成本按子单核算</strong>
            <span style={{ color: 'var(--tone-text-soft)', fontSize: 12, lineHeight: 1.7 }}>产品行已拆分到 {splitChildCount} 张子单，请在子订单里补录成本；主单毛利按主单应收减去子单成本汇总。</span>
          </section>
        )}

        <section style={{ display: 'grid', gap: 9, padding: 12, background: 'var(--tone-surface-frost)', borderRadius: 'var(--radius-ui)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><UserRound size={15} /><strong style={{ fontSize: 13 }}>客户与收件信息</strong></div>
          <div className="order-detail-customer-fields">
            <div style={detailStyle}><span style={labelStyle}>客户名称</span><span style={valueStyle}>{order.customerName || '未填写'}{order.customerId == null && order.customerName?.trim() && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>临时</span>}</span></div>
            <div style={detailStyle}><span style={labelStyle}>联系人</span><span style={valueStyle}>{order.customerContactName || '未填写'}</span></div>
            <div style={detailStyle}><span style={labelStyle}>联系电话</span><span style={valueStyle}>{order.customerContactPhone || '未填写'}</span></div>
          </div>
          <div className="order-detail-recipient">
            <div style={detailStyle}><span style={labelStyle}>收件人</span><strong style={{ fontSize: 13 }}>{order.recipientName || '未填写'}</strong></div>
            <div style={detailStyle}><span style={labelStyle}>收件信息</span><span style={{ ...valueStyle, whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{order.recipientInfo || '未填写'}</span></div>
          </div>
        </section>

        <section style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FileText size={15} /><strong style={{ fontSize: 13 }}>订单详情</strong></div>
          <div style={{ whiteSpace: 'pre-wrap', color: 'var(--tone-text-strong)', fontSize: 12, lineHeight: 1.7 }}>{order.orderDetail || '未填写文字详情'}</div>
          {order.orderDetailImages?.length ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {order.orderDetailImages.map((image) => <a key={image.id} href={image.url} target="_blank" rel="noreferrer" title={image.name}><img src={thumbUrl(image.url, 240)} alt={image.name} loading="lazy" decoding="async" style={{ width: 92, height: 70, objectFit: 'cover', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)' }} /></a>)}
            </div>
          ) : <span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}><ImageIcon size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />暂无详情图片</span>}
        </section>

        {quickOrder ? null : order.items.length > 0 ? <section style={{ display: 'grid', gap: 7 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Package size={15} /><strong style={{ fontSize: 13 }}>产品明细</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>（金额按数量 × 单价自动计算）</span></div>
          <OrderItemCards order={order} />
        </section> : splitChildCount > 0 ? <div className="order-split-empty-products">该主单不再保留产品，产品明细、箱唛和发货都在上方子订单中完成。</div> : null}

        {!quickOrder && <OrderShipmentsPanel order={order} onChanged={onShipmentChanged} onNotify={onNotify} />}

        {order.items.some((item) => item.customerProductAttachments?.length) && <section style={{ display: 'none' }} />}
        {contracts.length > 0 && <section style={{ display: 'grid', gap: 7 }}><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FileText size={15} /><strong style={{ fontSize: 13 }}>订单附件</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>（{contracts.length}）</span></div><div style={{ display: 'grid', gap: 6 }}>{contracts.map((contract) => <div key={`contract-${contract.id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '7px 9px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--tone-surface-tint)' }}><FileText size={18} color="var(--tone-accent-text)" /><div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--tone-text-strong)', fontSize: 12 }}>{/^\d+$/.test(String(contract.id)) ? <AttachmentNameEditor scope="order_contract" fileId={Number(contract.id)} name={contract.name} onNotify={onNotify} /> : <span title={contract.name}>{contract.name}</span>}</div><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>{formatFileSize(contract.size)} · {contract.category && contract.category !== 'other' ? requirementAttachmentLabels[contract.category] ?? '订单附件' : '订单附件'}</span></div>{contract.url && <><a href={contract.url} target="_blank" rel="noreferrer" title="打开订单附件" style={{ color: 'var(--tone-accent-text)' }}><ExternalLink size={14} /></a><a href={contract.url} download={contract.name} title="下载订单附件" style={{ color: 'var(--color-text-secondary)' }}><Download size={14} /></a></>}{onDeleteContract && <button type="button" onClick={() => { void deleteContract(contract); }} title="删除订单附件" style={{ border: 0, background: 'transparent', color: 'var(--tone-danger-text)', cursor: 'pointer' }}><Trash2 size={14} /></button>}</div>)}</div></section>}

        <section style={{ display: 'grid', gap: 7 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FileText size={15} /><strong style={{ fontSize: 13 }}>付款信息</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>（{paymentProofs.length} 张凭证）</span></div>
          <div style={detailStyle}><span style={labelStyle}>付款备注</span><span style={{ ...valueStyle, whiteSpace: 'pre-wrap' }}>{order.paymentNote || '未填写'}</span></div>
          {paymentProofs.length ? <div style={{ display: 'grid', gap: 6 }}>{paymentProofs.map((proof) => <div key={proof.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--tone-surface-tint)' }}>{proof.url ? <img src={thumbUrl(proof.url, 240)} alt={proof.name} loading="lazy" decoding="async" style={{ width: 42, height: 34, objectFit: 'cover', borderRadius: 'var(--radius-ui)' }} /> : <FileText size={20} color="var(--tone-text-soft)" />}<div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--tone-text-strong)', fontSize: 12 }}><AttachmentNameEditor scope="payment_proof" fileId={Number(proof.id)} name={proof.name} onNotify={onNotify} /></div><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>{formatFileSize(proof.size)}{proof.createdAt ? ` · ${formatDate(proof.createdAt)}` : ''}{proof.note ? ` · ${proof.note}` : ''}</span></div>{proof.url && <a href={proof.url} target="_blank" rel="noreferrer" title="打开付款凭证" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--tone-accent-text)', fontSize: 12, textDecoration: 'none' }}><ExternalLink size={14} />打开</a>}</div>)}</div> : <div style={{ padding: '10px 12px', border: '1px dashed var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', color: 'var(--tone-text-faint)', fontSize: 12 }}>暂无付款凭证</div>}
        </section>

        <section style={{ display: 'none' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FileText size={15} /><strong style={{ fontSize: 13 }}>合同附件</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>（{contracts.length}）</span></div>
          {contracts.length ? <div style={{ display: 'grid', gap: 6 }}>{contracts.map((contract) => <div key={contract.id} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '7px 9px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--tone-surface-tint)' }}>{isImageContract(contract) && contract.url ? <img src={thumbUrl(contract.url, 240)} alt="" loading="lazy" decoding="async" style={{ width: 34, height: 34, objectFit: 'cover', borderRadius: 'var(--radius-ui)' }} /> : <FileText size={22} color="var(--tone-text-soft)" />}<div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--tone-text-strong)', fontSize: 12 }}>{/^\d+$/.test(String(contract.id)) ? <AttachmentNameEditor scope="order_contract" fileId={Number(contract.id)} name={contract.name} onNotify={onNotify} /> : <span title={contract.name}>{contract.name}</span>}</div><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>{formatFileSize(contract.size)}{contract.createdAt ? ` · ${formatDate(contract.createdAt)}` : ''}</span></div>{contract.url && <><a href={contract.url} target="_blank" rel="noreferrer" title="打开合同" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--tone-accent-text)', fontSize: 12, textDecoration: 'none' }}><ExternalLink size={14} />打开</a><a href={contract.url} download={contract.name} title="下载合同" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--color-text-secondary)', fontSize: 12, textDecoration: 'none' }}><Download size={14} />下载</a></>}{onDeleteContract && <button type="button" onClick={() => { void deleteContract(contract); }} disabled={Boolean(deletingContractId)} title="删除合同" style={{ display: 'inline-flex', alignItems: 'center', border: 0, background: 'transparent', color: 'var(--tone-danger-text)', cursor: deletingContractId ? 'wait' : 'pointer', opacity: deletingContractId && deletingContractId !== contract.id ? .45 : 1 }}><Trash2 size={14} /></button>}</div>)}</div> : <div style={{ padding: '10px 12px', border: '1px dashed var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', color: 'var(--tone-text-faint)', fontSize: 12 }}>暂无合同附件</div>}
        </section>

        {labels.length > 0 && <section style={{ display: 'grid', gap: 7 }}><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Package size={15} /><strong style={{ fontSize: 13 }}>箱唛摘要</strong><span style={{ color: 'var(--tone-text-faint)', fontSize: 11 }}>（{labels.length} 箱）</span></div><div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{labels.map((label, index) => <span key={String(label.id ?? index)} style={{ padding: '5px 8px', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', color: 'var(--color-text-secondary)', fontSize: 11 }}>第 {String(label.box_no ?? label.boxNo ?? index + 1)} 箱 / 共 {String(label.total_boxes ?? label.totalBoxes ?? labels.length)} 箱</span>)}</div></section>}
        {order.remark && <div style={{ display: 'grid', gap: 4 }}><span style={labelStyle}>订单备注</span><span style={{ ...valueStyle, whiteSpace: 'pre-wrap' }}>{order.remark}</span></div>}
        <div className="order-detail-actions">
          {onEditItemPrices && splitChild && order.items.length > 0 && <button type="button" title="子单只开放单价修改，保存后自动回写主单应收" onClick={() => onEditItemPrices(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}><Wallet size={14} />修改单价</button>}
          {onEditOrder && !archived && !splitChild && <button type="button" onClick={() => onEditOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}>编辑订单</button>}
          {onCopyOrder && !archived && !quickOrder && order.items.length > 0 && <button type="button" title="复制为新订单，改单号即可重复下单" onClick={() => onCopyOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}><Copy size={14} />复制订单</button>}
          {onSplitOrder && canSplit && <button type="button" title="把全部产品自由分到两张以上子单" onClick={() => onSplitOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}><Scissors size={14} />拆分订单</button>}
          {onMergeOrder && canMerge && <button type="button" title={splitChild ? '把同一主单下的子单合并回主单' : '合并同客户、同渠道、同收件信息的其他未发货或发货中订单（尾数合并后重走备货/打包）'} onClick={() => onMergeOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}><Merge size={14} />{splitChild ? '合并子单' : '合并订单'}</button>}
          {onPromoteCustomer && !archived && !splitChild && order.customerId == null && order.customerName?.trim() && <button type="button" title="把临时客户转成正式客户档案，并挂接同名历史订单" onClick={() => onPromoteCustomer(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-soft)', color: 'var(--tone-accent-text)', cursor: 'pointer', fontSize: 12 }}><UserRound size={14} />转正为客户</button>}
          {order.status === 'draft'
            ? onPublishOrder && (() => {
              const unpaid = String(order.platform ?? '').trim() && order.platformStatus === 'waitbuyerpay';
              return <button type="button" disabled={Boolean(unpaid)} title={unpaid ? '待买家付款，暂不能发布；买家付款后再发货' : '校验并发布草稿订单，进入正式流程'} onClick={() => { if (unpaid) return; if (window.confirm(`确定发布草稿订单“${order.orderNo}”吗？发布后将进入待备货流程。`)) onPublishOrder(order); }} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: 0, borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-fill)', color: '#fff', cursor: unpaid ? 'not-allowed' : 'pointer', opacity: unpaid ? 0.5 : 1, fontSize: 12 }}><Truck size={14} />发布订单</button>;
            })()
            : !archived && !quickOrder ? <>{onEditLabels && <button type="button" onClick={() => onEditLabels(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }}><ExternalLink size={14} />编辑箱唛</button>}
          {onPrintLabels && <button type="button" onClick={() => onPrintLabels(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-accent-text)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-soft)', color: 'var(--tone-accent-text)', cursor: 'pointer', fontSize: 12 }}><Printer size={14} />打印箱唛</button>}</> : null}
          {onGenerateContract && !archived && !splitChild && !quickOrder && <button type="button" onClick={() => { void generateContract(); }} disabled={generatingContract} title="按设置中的合同模板生成购销合同 PDF，并归档到订单附件" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-accent-text)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-soft)', color: 'var(--tone-accent-text)', cursor: generatingContract ? 'wait' : 'pointer', opacity: generatingContract ? 0.6 : 1, fontSize: 12 }}><FileText size={14} />{generatingContract ? '正在生成…' : '生成购销合同'}</button>}
          {onOpenFinance && <button type="button" onClick={() => onOpenFinance(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-soft)', color: 'var(--tone-accent-text)', cursor: 'pointer', fontSize: 12 }}>财务详情</button>}
          {onCancelOrder && !hasShipments && !archived && !splitChild && order.status !== 'shipped' && <button type="button" title="客户取消/交易关闭：归档保留记录，财务清零，不再计入应收" onClick={() => onCancelOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', color: 'var(--tone-danger-text)', cursor: 'pointer', fontSize: 12 }}><Ban size={14} />取消订单</button>}
          {onDeleteOrder && !hasShipments && !archived && !splitChild && <button type="button" onClick={() => onDeleteOrder(order)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', color: 'var(--tone-danger-text)', cursor: 'pointer', fontSize: 12 }}><Trash2 size={14} />删除订单</button>}
          {rollbackAction && onRollbackStatus && !hasShipments && !splitChild && !quickOrder && <button type="button" title={`${rollbackAction.label}（保留物流、附件与收款数据）`} onClick={() => onRollbackStatus(order, rollbackAction.target)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--tone-border-cool)', borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-surface)', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: 12 }}><Undo2 size={14} />{rollbackAction.label}</button>}
          {nextAction?.kind === 'advance' && onAdvanceStatus && <button type="button" onClick={() => onAdvanceStatus(order, nextAction.target)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: 0, borderRadius: 'var(--radius-ui)', padding: '7px 11px', background: 'var(--color-accent-fill)', color: '#fff', cursor: 'pointer', fontSize: 12 }}><Truck size={14} />{nextAction.label}</button>}
        </div>
      </div>
    </Modal>
  );
}

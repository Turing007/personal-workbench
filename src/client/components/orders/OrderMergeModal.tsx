import { Merge } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import Modal from '../Modal';
import { getOrderMergeCandidates, type ApiMergeCandidate } from '../../api';
import { ORDER_STATUS_LABELS_WITH_DRAFT } from '../../../shared/domain';
import { errorText, money } from '../finance/finance-format';
import type { OrderDraft } from '../OrderForm';

export interface OrderMergeModalProps {
  open: boolean;
  order?: OrderDraft;
  /** 列表批量选择进入时，直接用已选订单作为候选，不再按同客户规则额外查找。 */
  presetOrders?: OrderDraft[];
  onClose: () => void;
  onConfirm: (orderIds: number[], masterOrderId: number) => Promise<boolean>;
}

function candidateFromOrder(order: OrderDraft): ApiMergeCandidate {
  const amountCents = Math.round(Number(order.amount || 0) * 100);
  return {
    id: Number(order.id),
    order_no: order.orderNo,
    split_child_index: order.splitChildIndex,
    ordered_at: order.orderedAt,
    status: order.status ?? 'draft',
    channel: order.channel,
    customer_id: order.customerId,
    customer_name: order.customerName,
    recipient_name: order.recipientName,
    recipient_info: order.recipientInfo,
    amount_cents: amountCents,
    shipping_cents: order.shippingCents ?? 0,
    receivable_cents: order.financeSummary?.receivableCents ?? amountCents,
    received_cents: order.financeSummary?.receivedCents ?? 0,
    item_count: order.items.length,
    total_quantity: order.items.reduce((sum, item) => sum + item.quantity, 0),
    total_boxes: order.totalBoxes ?? order.items.reduce((sum, item) => sum + item.boxes, 0),
  };
}

function childBadge(index?: number): string {
  return index ? `子单 ${index}` : '子单';
}

/** 合并订单：普通订单合并到指定主单；拆分子单只合并同一主单下的兄弟子单，结果回主单。 */
export default function OrderMergeModal({ open, order, presetOrders, onClose, onConfirm }: OrderMergeModalProps) {
  const presetMode = Boolean(presetOrders && presetOrders.length > 1);
  const childMode = order?.splitFromOrderId != null && order?.financeMasterOrderId != null;
  const rootId = order?.financeMasterOrderId == null ? undefined : Number(order.financeMasterOrderId);
  const [loading, setLoading] = useState(false);
  const [canMerge, setCanMerge] = useState(true);
  const [reason, setReason] = useState('');
  const [candidates, setCandidates] = useState<ApiMergeCandidate[]>([]);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [masterId, setMasterId] = useState<number>();
  const [busy, setBusy] = useState(false);

  const currentId = order?.id == null ? undefined : Number(order.id);

  useEffect(() => {
    if (!open || !order?.id) return;
    setBusy(false);
    setMasterId(childMode ? rootId : Number(order.id));
    if (presetMode) {
      const presetCandidates = presetOrders!.slice(1).map(candidateFromOrder);
      setLoading(false);
      setCanMerge(true);
      setReason('');
      setCandidates(presetCandidates);
      setSelectedIds(presetCandidates.map((candidate) => candidate.id));
      return;
    }
    let cancelled = false;
    setLoading(true);
    setCandidates([]);
    setSelectedIds([]);
    void getOrderMergeCandidates(order.id).then((result) => {
      if (cancelled) return;
      setCanMerge(result.canMerge);
      setReason(result.reason);
      setCandidates(result.candidates);
    }).catch((loadError) => {
      if (cancelled) return;
      setCanMerge(false);
      setReason(errorText(loadError, '加载可合并订单失败'));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [open, order?.id, presetMode, presetOrders, childMode, rootId]);

  const selectedCandidates = useMemo(
    () => candidates.filter((candidate) => selectedIds.includes(candidate.id)),
    [candidates, selectedIds],
  );
  const selectedCount = 1 + selectedCandidates.length;
  const minimumCount = childMode ? 1 : 2;

  const totals = useMemo(() => {
    const currentAmount = Math.round(Number(order?.amount ?? 0) * 100);
    return {
      childAmountCents: currentAmount + selectedCandidates.reduce((sum, candidate) => sum + Number(candidate.amount_cents ?? 0), 0),
      receivableCents: (order?.financeSummary?.receivableCents ?? currentAmount)
        + selectedCandidates.reduce((sum, candidate) => sum + Number(candidate.receivable_cents ?? candidate.amount_cents ?? 0), 0),
      receivedCents: (order?.financeSummary?.receivedCents ?? 0)
        + selectedCandidates.reduce((sum, candidate) => sum + Number(candidate.received_cents ?? 0), 0),
    };
  }, [order, selectedCandidates]);

  if (!order || currentId == null) return null;

  const toggleCandidate = (candidateId: number, checked: boolean) => {
    setSelectedIds((current) => checked ? [...current, candidateId] : current.filter((id) => id !== candidateId));
    if (!childMode && !checked && masterId === candidateId) setMasterId(currentId);
  };

  const submit = async () => {
    const targetMasterId = childMode ? rootId : masterId;
    if (busy || selectedCount < minimumCount || targetMasterId == null) return;
    setBusy(true);
    try {
      if (await onConfirm([currentId, ...selectedIds], targetMasterId)) onClose();
    } finally {
      setBusy(false);
    }
  };

  const title = childMode
    ? (presetMode ? `批量合并子单 · ${selectedCount} 张` : `合并子单回主单 · ${order.orderNo}${order.splitChildIndex ? ` · 子单 ${order.splitChildIndex}` : ''}`)
    : (presetMode ? `批量合并订单 · ${presetOrders!.length} 张` : `合并订单 · ${order.orderNo}`);

  return <Modal open={open} title={title} onClose={onClose} width={780} layer={30}>
    <div className="order-merge-modal">
      <div className="order-split-hint">
        <Merge size={15} />
        <span>{childMode
          ? `只能合并同一主单下的子单。合并后产品回到主单，子单归档；财务和单号仍挂主单 ${order.orderNo}。`
          : '只能合并同客户、同渠道、同收件信息的未发货或发货中订单。合并后产品、金额和箱唛都由主单承载，所有相关订单回到待备货，已发货记录改挂主单，箱唛按剩余待发数量重出，标贴会冲销后重新扣减。'}</span>
      </div>
      {loading ? <div className="table-state">正在查找可合并订单…</div> : !canMerge ? <>
        <div className="order-merge-blocked">{reason || '当前订单不能合并'}</div>
        <div className="order-form-actions"><button type="button" className="button button-secondary" onClick={onClose}>关闭</button></div>
      </> : <>
        <div className="order-merge-list">
          <div className="order-merge-row is-current">
            <label className="order-split-check"><input type="checkbox" checked disabled aria-label={childMode ? `当前子单 ${order.splitChildIndex ?? ''}` : '当前订单'} /></label>
            <div className="order-merge-main">
              <strong>{order.orderNo}
                {childMode && <span className="split-child-badge">{childBadge(order.splitChildIndex)}</span>}
                <span className="badge badge-neutral">{presetMode ? '已选' : childMode ? '当前子单' : '当前订单'}</span>
              </strong>
              <span>{order.customerName || '临时客户'} · {order.recipientName || '未填收件人'} · {ORDER_STATUS_LABELS_WITH_DRAFT[order.status ?? 'draft']}</span>
            </div>
            <div className="order-merge-money">
              {childMode ? <>
                <span>子单金额 {money(Math.round(Number(order.amount || 0) * 100))}</span>
                <span>财务挂主单</span>
              </> : <>
                <span>应收 {money(order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100))}</span>
                <span>已收 {money(order.financeSummary?.receivedCents ?? 0)}</span>
              </>}
            </div>
            {childMode
              ? <span className="order-merge-master is-note">合并回主单</span>
              : <label className="order-merge-master">
                <input type="radio" name="merge-master" checked={masterId === currentId} onChange={() => setMasterId(currentId)} />
                <span>设为主单</span>
              </label>}
          </div>
          {candidates.map((candidate) => {
            const checked = selectedIds.includes(candidate.id);
            return <div key={candidate.id} className={`order-merge-row${checked ? ' is-checked' : ''}`}>
              <label className="order-split-check"><input type="checkbox" checked={checked} onChange={(event) => toggleCandidate(candidate.id, event.target.checked)} aria-label={`选择订单 ${candidate.order_no}${candidate.split_child_index ? ` 子单 ${candidate.split_child_index}` : ''}`} /></label>
              <div className="order-merge-main">
                <strong>{candidate.order_no}
                  {childMode && <span className="split-child-badge">{childBadge(candidate.split_child_index)}</span>}
                  <span className="badge badge-neutral">{ORDER_STATUS_LABELS_WITH_DRAFT[candidate.status] ?? candidate.status}</span>
                </strong>
                <span>{candidate.customer_name || '临时客户'} · {candidate.recipient_name || '未填收件人'} · {candidate.ordered_at?.slice(0, 10)} · {candidate.item_count} 行 / {candidate.status === 'shipping' && candidate.remaining_quantity != null ? `共 ${candidate.total_quantity} 件 · 待发 ${candidate.remaining_quantity} 件` : `${candidate.total_quantity} 件`}</span>
              </div>
              <div className="order-merge-money">
                {childMode ? <>
                  <span>子单金额 {money(candidate.amount_cents ?? 0)}</span>
                  <span>财务挂主单</span>
                </> : <>
                  <span>应收 {money(candidate.receivable_cents ?? candidate.amount_cents)}</span>
                  <span>已收 {money(candidate.received_cents ?? 0)}</span>
                </>}
              </div>
              {childMode
                ? <span className="order-merge-master is-note">{checked ? '并入主单' : ''}</span>
                : <label className="order-merge-master">
                  <input type="radio" name="merge-master" checked={masterId === candidate.id} disabled={!checked} onChange={() => setMasterId(candidate.id)} />
                  <span>设为主单</span>
                </label>}
            </div>;
          })}
          {!candidates.length && <div className="table-state">{childMode ? '没有其他可合并子单；可单独把当前子单合并回主单。' : '没有找到同客户、同渠道、同收件信息的其他未发货或发货中订单。'}</div>}
        </div>
        <div className="order-split-summary">
          <div><span>{childMode ? '合并子单' : '合并订单'}</span><strong>{selectedCount} 张</strong></div>
          {childMode
            ? <><div><span>子单金额合计</span><strong>{money(totals.childAmountCents)}</strong></div>
              <p>财务仍挂主单 {order.orderNo}，不重复计算；合并后主单重新参与备货和发货。</p></>
            : <><div><span>财务汇总</span><strong>应收 {money(totals.receivableCents)} · 已收 {money(totals.receivedCents)}</strong></div>
              <p>主单保留所选订单中指定的那张；其余订单标记为「已合并」并保留原财务记录，财务页只显示主单。</p></>}
        </div>
        <div className="order-form-actions">
          <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="button button-primary" onClick={() => { void submit(); }} disabled={busy || selectedCount < minimumCount}>
            <Merge size={14} />{busy ? '正在合并…' : childMode ? `合并回主单（${selectedCount} 张子单）` : `确认合并 ${selectedCount} 张订单`}
          </button>
        </div>
      </>}
    </div>
  </Modal>;
}

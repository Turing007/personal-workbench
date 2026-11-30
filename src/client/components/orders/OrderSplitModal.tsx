import { Plus, Scissors, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import Modal from '../Modal';
import NumberField from '../NumberField';
import { money } from '../finance/finance-format';
import type { OrderDraft } from '../OrderForm';

export interface SplitOrderLineInput {
  orderItemId: number;
  quantity: number;
}

export interface SplitOrderGroupInput {
  items: SplitOrderLineInput[];
}

export interface OrderSplitModalProps {
  open: boolean;
  order?: OrderDraft;
  onClose: () => void;
  onConfirm: (groups: SplitOrderGroupInput[]) => Promise<boolean>;
}

/** 拆分订单：把所有产品自由分配到两张以上子单，主单不再保留产品。 */
export default function OrderSplitModal({ open, order, onClose, onConfirm }: OrderSplitModalProps) {
  const [childCount, setChildCount] = useState(2);
  const [allocations, setAllocations] = useState<Record<string, number[]>>({});
  const [busy, setBusy] = useState(false);
  const rows = order?.items ?? [];
  const childIndexes = Array.from({ length: childCount }, (_, index) => index);

  useEffect(() => {
    if (!open) return;
    setChildCount(2);
    setAllocations(Object.fromEntries((order?.items ?? []).map((item) => [item.id, [item.quantity, 0]])));
    setBusy(false);
  }, [open, order?.id]);

  const summary = useMemo(() => {
    const childTotals = childIndexes.map((index) => {
      let quantity = 0;
      let amountCents = 0;
      let lines = 0;
      for (const item of rows) {
        const value = allocations[item.id]?.[index] ?? 0;
        if (value <= 0) continue;
        quantity += value;
        amountCents += value * (item.unitPriceCents ?? 0);
        lines += 1;
      }
      return { quantity, amountCents, lines };
    });
    let unallocatedQuantity = 0;
    let totalQuantity = 0;
    let totalAmountCents = 0;
    for (const item of rows) {
      const allocated = (allocations[item.id] ?? []).reduce((sum, value) => sum + (value || 0), 0);
      unallocatedQuantity += Math.max(0, item.quantity - allocated);
      totalQuantity += item.quantity;
      totalAmountCents += item.quantity * (item.unitPriceCents ?? 0);
    }
    return {
      childTotals,
      unallocatedQuantity,
      totalQuantity,
      totalAmountCents,
      canRemoveLast: childCount > 2 && (childTotals[childCount - 1]?.quantity ?? 0) === 0,
      valid: childCount >= 2 && unallocatedQuantity === 0 && childTotals.every((total) => total.quantity > 0),
    };
  }, [allocations, childCount, childIndexes, rows]);

  if (!order) return null;

  const addChild = () => {
    if (childCount >= 8) return;
    setChildCount(childCount + 1);
    setAllocations((current) => Object.fromEntries(rows.map((item) => [item.id, [...(current[item.id] ?? Array(childCount).fill(0)), 0]])));
  };

  const removeLastChild = () => {
    if (!summary.canRemoveLast) return;
    setChildCount(childCount - 1);
    setAllocations((current) => Object.fromEntries(rows.map((item) => [item.id, (current[item.id] ?? []).slice(0, -1)])));
  };

  const setAllocation = (itemId: string, originalQuantity: number, childIndex: number, value: number) => {
    setAllocations((current) => {
      const values = [...(current[itemId] ?? Array(childCount).fill(0))];
      const desired = Math.min(originalQuantity, Math.max(0, Math.trunc(value)));
      // 超出当前可分配量时，从其他子单按顺序回抽，避免新子单输入框因为“可用量为 0”而无法录入。
      let excess = desired - originalQuantity + values.reduce((sum, entry, index) => index === childIndex ? sum : sum + (entry || 0), 0);
      for (let index = 0; index < values.length && excess > 0; index += 1) {
        if (index === childIndex) continue;
        const moved = Math.min(values[index], excess);
        values[index] -= moved;
        excess -= moved;
      }
      values[childIndex] = desired;
      return { ...current, [itemId]: values };
    });
  };

  const submit = async () => {
    if (busy || !summary.valid) return;
    setBusy(true);
    try {
      const groups = childIndexes
        .map((index) => ({
          items: rows.flatMap((item) => {
            const quantity = allocations[item.id]?.[index] ?? 0;
            return quantity > 0 ? [{ orderItemId: Number(item.id), quantity }] : [];
          }),
        }))
        .filter((group) => group.items.length > 0);
      if (await onConfirm(groups)) onClose();
    } finally {
      setBusy(false);
    }
  };

  return <Modal open={open} title={`拆分订单 · ${order.orderNo}`} onClose={onClose} width={900} layer={30}>
    <div className="order-split-modal">
      <div className="order-split-hint">
        <Scissors size={15} />
        <span>把每行产品的数量分配到不同子单。提交后主单不再保留产品，只保留财务记录；子单各自打印箱唛、备货和发货。</span>
      </div>
      <div className="order-split-toolbar">
        <span>原单 {rows.length} 行 · {summary.totalQuantity} 件 · 拆成 {childCount} 张子单</span>
        <button type="button" className="link-button" onClick={addChild} disabled={childCount >= 8} title={childCount >= 8 ? '最多 8 张子单' : '再增加一张子单'}><Plus size={13} />添加子单</button>
      </div>
      <div className="split-group-scroll">
        <div className="split-group-grid" style={{ '--split-child-count': childCount } as CSSProperties}>
          <div className="split-group-header">
            <span>产品</span>
            <span>原数量</span>
            {childIndexes.map((index) => <span key={index}>子单 {index + 1}</span>)}
          </div>
          {rows.map((item) => {
            const values = allocations[item.id] ?? Array(childCount).fill(0);
            const allocated = values.reduce((sum, value) => sum + (value || 0), 0);
            const remaining = Math.max(0, item.quantity - allocated);
            return <div key={item.id} className="split-group-row">
              <div className="split-group-product">
                <strong title={item.name}>{item.name || '未填产品'}</strong>
                <span title={`${item.sku} ${item.specification}`}>{item.sku || '无 SKU'}{item.specification ? ` · ${item.specification}` : ''}</span>
              </div>
              <div className="split-group-original">
                <strong>{item.quantity}</strong>
                {remaining > 0 && <small>未分配 {remaining}</small>}
              </div>
              <div className="split-group-inputs">
                {childIndexes.map((index) => <label key={index} className="split-group-input">
                  <span>子单 {index + 1}</span>
                  <NumberField
                    value={values[index] ?? 0}
                    min={0}
                    max={item.quantity}
                    integer
                    ariaLabel={`子单 ${index + 1} 的 ${item.name || '产品'} 数量`}
                    onChange={(value) => setAllocation(item.id, item.quantity, index, value)}
                  />
                </label>)}
              </div>
            </div>;
          })}
        </div>
      </div>
      <div className="split-child-summary">
        {summary.childTotals.map((total, index) => <div key={index} className={`split-child-card${total.quantity === 0 ? ' is-empty' : ''}`}>
          <div className="split-child-card-head">
            <strong>子单 {index + 1}</strong>
            {index === childCount - 1 && childCount > 2 && <button type="button" className="icon-button danger" title={summary.canRemoveLast ? '移除这张子单' : '先把该子单的数量调为 0 再移除'} disabled={!summary.canRemoveLast} onClick={removeLastChild}><Trash2 size={13} /></button>}
          </div>
          <span>{total.quantity} 件 · {money(total.amountCents)}</span>
          <small>{total.lines} 行产品</small>
        </div>)}
      </div>
      <div className="order-split-summary">
        <div><span>原单产品金额</span><strong>{money(summary.totalAmountCents)}</strong></div>
        <div><span>未分配</span><strong style={{ color: summary.unallocatedQuantity > 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>{summary.unallocatedQuantity} 件</strong></div>
        {(order.shippingCents ?? 0) > 0 && <p>运费 {money(order.shippingCents ?? 0)} 留在主单财务，子单不重复计运费。</p>}
        <p className="is-warning">提交后主单变为「已拆分」主单，不再有产品和箱唛；所有子单回到待备货，箱唛、标贴和备货确认重新做。</p>
      </div>
      <div className="order-form-actions">
        <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="button button-primary" onClick={() => { void submit(); }} disabled={busy || !summary.valid}>
          <Scissors size={14} />{busy ? '正在拆分…' : `确认拆成 ${childCount} 张子单`}
        </button>
      </div>
    </div>
  </Modal>;
}

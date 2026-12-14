import { History, Loader2, RefreshCw, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { StockConfirmation } from '../../../shared/stock';
import { getStockConfirmations, undoStockConfirmation } from '../../api';
import Modal from '../Modal';

export interface StockConfirmationHistoryModalProps {
  open: boolean;
  onClose: () => void;
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
  /** 撤销后通知备货表刷新。 */
  onChanged?: () => Promise<void> | void;
}

function errorText(error: unknown, fallback: string): string {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message
    : fallback;
}

function scopeLabel(scope: string): string {
  return scope === 'all' ? '全部待备货' : scope;
}

function channelLabel(channel: string): string {
  if (channel === 'online') return '线上';
  if (channel === 'offline') return '线下';
  return '全部渠道';
}

function formatTime(value: string): string {
  return value.replace('T', ' ').slice(0, 16);
}

function itemLine(item: StockConfirmation['items'][number]): string {
  const specs = item.specs.length
    ? item.specs.map((spec) => `${spec.specification ? `${spec.specification} × ` : '× '}${spec.quantity}`).join('，')
    : `× ${item.quantity}`;
  return `${item.displayName}（${specs}）`;
}

/** 备货确认历史：查看确认人、时间、产品数量和订单，可撤销有分配明细的确认。 */
export default function StockConfirmationHistoryModal({ open, onClose, onNotify, onChanged }: StockConfirmationHistoryModalProps) {
  const [items, setItems] = useState<StockConfirmation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [undoTarget, setUndoTarget] = useState<StockConfirmation | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setItems(await getStockConfirmations({ limit: 100 }));
    } catch (reason) {
      setError(errorText(reason, '读取确认记录失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const submitUndo = async () => {
    if (!undoTarget) return;
    setUndoing(true);
    setUndoError('');
    try {
      await undoStockConfirmation(undoTarget.id);
      onNotify?.(`已撤销「${undoTarget.supplier}」的这笔确认，${undoTarget.totalQuantity} 件已备数量已退回`, 'success');
      setUndoTarget(null);
      await load();
      await onChanged?.();
    } catch (reason) {
      setUndoError(errorText(reason, '撤销失败'));
    } finally {
      setUndoing(false);
    }
  };

  return <>
    <Modal open={open} title="备货确认记录" onClose={onClose} width={820}>
      <div className="stock-confirm-history">
        <div className="stock-confirm-history-head">
          <div>
            <strong>备货确认留痕</strong>
            <span>记录确认人、时间、备货范围与当时的产品和订单；只追加，不会随订单推进而消失。有分配明细的确认可撤销。</span>
          </div>
          <button className="button button-secondary button-sm" type="button" disabled={loading} onClick={() => void load()}>
            {loading ? <Loader2 size={14} /> : <RefreshCw size={14} />}
            {loading ? '读取中…' : '刷新'}
          </button>
        </div>

        {error && <div className="notice notice-danger">{error}</div>}
        {loading && !items.length && <div className="table-state"><Loader2 size={15} />正在读取确认记录…</div>}
        {!loading && !items.length && !error && <div className="table-state">暂无确认记录。在备货表按产品填数量确认，或点供应商卡片的「确认备货」后会在这里留下记录。</div>}

        {items.map((item) => <article key={item.id} className="stock-confirm-record">
          <header>
            <div>
              <strong>{item.supplier}</strong>
              <span>{formatTime(item.confirmedAt)}{item.confirmedBy ? ` · ${item.confirmedBy}` : ''}{item.kind === 'item' ? ' · 按规格确认' : ''}</span>
            </div>
            <div className="stock-confirm-record-actions">
              {item.undoneAt
                ? <span className="badge badge-neutral">已撤销 · {formatTime(item.undoneAt)}{item.undoneBy ? ` · ${item.undoneBy}` : ''}</span>
                : item.canUndo
                  ? <button className="button button-secondary button-sm" type="button" onClick={() => { setUndoError(''); setUndoTarget(item); }}><Undo2 size={13} />撤销</button>
                  : null}
              <span className="badge badge-neutral">{scopeLabel(item.scope)} · {channelLabel(item.channel)}</span>
            </div>
          </header>
          <p>
            产品 {item.itemCount} 项 · 合计 {item.totalQuantity} 件 · 涉及订单 {item.orders.length} 张
            {item.note ? ` · 备注：${item.note}` : ''}
          </p>
          <details>
            <summary><History size={13} />查看明细</summary>
            <div className="stock-confirm-record-lines">
              {item.items.map((entry, index) => <span key={`${entry.displayName}-${index}`}>{itemLine(entry)}</span>)}
              {!item.items.length && <span>未保存产品明细</span>}
            </div>
            <div className="stock-confirm-record-orders">
              {item.allocations.length
                ? item.allocations.map((allocation) => <span key={`${allocation.orderId}-${allocation.orderItemId}`}>
                  {allocation.orderNo || `订单 #${allocation.orderId}`} +{allocation.quantity} 件{allocation.advanced ? '（已转入已备货）' : '（仍待备货）'}
                </span>)
                : item.orders.map((order) => <span key={order.orderId}>
                  {order.orderNo || `订单 #${order.orderId}`}{order.advanced ? '（已转入已备货）' : '（仍待备货）'}
                </span>)}
              {!item.allocations.length && !item.orders.length && <span>未保存订单明细</span>}
            </div>
          </details>
        </article>)}
      </div>
    </Modal>

    <Modal open={Boolean(undoTarget)} title="撤销备货确认" onClose={undoing ? () => undefined : () => setUndoTarget(null)} width={440} compact>
      {undoTarget && <div style={{ display: 'grid', gap: 12, fontSize: 13, color: 'var(--color-text)' }}>
        <span>将撤销「<strong>{undoTarget.supplier}</strong>」这笔确认，把 <strong>{undoTarget.totalQuantity}</strong> 件已备数量从 {undoTarget.orders.length} 张订单退回。</span>
        <span style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>只有涉及订单都还在待备货时才能撤销；已转入已备货或已发货的订单需先处理。</span>
        {undoError && <span style={{ color: 'var(--color-danger)' }}>{undoError}</span>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="button button-secondary" type="button" disabled={undoing} onClick={() => setUndoTarget(null)}>取消</button>
          <button className="button button-primary" type="button" disabled={undoing} onClick={() => void submitUndo()}>{undoing ? '撤销中…' : '确定撤销'}</button>
        </div>
      </div>}
    </Modal>
  </>;
}

import { useEffect, useState } from 'react';
import { updateOrderItemPrices } from '../../api';
import Modal from '../Modal';
import type { OrderDraft } from '../OrderForm';

export interface OrderItemPricesModalProps {
  open: boolean;
  order?: OrderDraft;
  onClose: () => void;
  onSaved?: (order: OrderDraft) => void;
  onNotify?: (message: string, kind?: 'success' | 'error' | 'info') => void;
}

const inputStyle = { width: 110, border: '1px solid var(--control-border)', borderRadius: 'var(--radius-control)', padding: '6px 8px', background: 'var(--control-bg)', color: 'var(--color-text)', font: 'inherit', fontSize: 13, textAlign: 'right' as const };

function centsToInput(cents: number | undefined): string {
  return ((cents ?? 0) / 100).toFixed(2);
}

/**
 * 只改产品行单价的小弹窗：拆分子单（以及没有完整编辑入口的订单）用。
 * 数量与明细行结构不动，保存后服务端回写金额；子单会同步主单应收。
 */
export default function OrderItemPricesModal({ open, order, onClose, onSaved, onNotify }: OrderItemPricesModalProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !order) return;
    setDrafts(Object.fromEntries(order.items.map((item) => [item.id, centsToInput(item.unitPriceCents)])));
    setError('');
  }, [open, order]);

  const submit = async () => {
    if (!order || saving) return;
    const items: Array<{ id: number; unitPriceCents: number }> = [];
    for (const item of order.items) {
      const id = Number(item.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const raw = (drafts[item.id] ?? centsToInput(item.unitPriceCents)).trim();
      const yuan = raw === '' ? 0 : Number(raw);
      if (!Number.isFinite(yuan) || yuan < 0) {
        setError(`「${item.name || '未填产品'}」的单价无效`);
        return;
      }
      items.push({ id, unitPriceCents: Math.round(yuan * 100) });
    }
    if (!items.length) {
      setError('没有可修改单价的产品行');
      return;
    }
    setError('');
    setSaving(true);
    try {
      const saved = await updateOrderItemPrices(Number(order.id), items);
      onNotify?.('单价已保存，订单金额与应收已重算', 'success');
      onSaved?.(saved as unknown as OrderDraft);
      onClose();
    } catch (cause) {
      setError((cause as { message?: string }).message ?? '单价保存失败');
    } finally {
      setSaving(false);
    }
  };

  return <Modal open={open} title={order ? `修改单价 · ${order.orderNo}${order.splitChildIndex ? ` · 子单 ${order.splitChildIndex}` : ''}` : '修改单价'} onClose={onClose} width={620} footer={<>
    <button type="button" className="button button-secondary" onClick={onClose}>取消</button>
    <button type="button" className="button button-primary" disabled={saving} onClick={() => { void submit(); }}>{saving ? '保存中…' : '保存单价'}</button>
  </>}>
    <div style={{ display: 'grid', gap: 10 }}>
      {error && <div role="alert" style={{ padding: '8px 10px', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', fontSize: 12 }}>{error}</div>}
      <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11, lineHeight: 1.6 }}>
        只改单价，数量、装箱和明细行结构不动；保存后订单金额与财务应收自动重算。拆分子单改价会同步回主单应收。
      </p>
      <div style={{ display: 'grid', gap: 6 }}>
        {order?.items.map((item) => <div key={item.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', alignItems: 'center', gap: 10, padding: '8px 10px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
          <div style={{ display: 'grid', gap: 2, minWidth: 0 }}>
            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.name}>{item.name || '未填产品'}</strong>
            <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{item.specification || '—'} · × {item.quantity}</span>
          </div>
          <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>单价（元）</span>
          <input
            aria-label={`${item.name || '产品'}单价`}
            inputMode="decimal"
            value={drafts[item.id] ?? centsToInput(item.unitPriceCents)}
            onChange={(event) => {
              const next = event.target.value;
              if (next !== '' && !/^\d*(?:\.\d{0,2})?$/.test(next)) return;
              setDrafts((current) => ({ ...current, [item.id]: next }));
            }}
            style={inputStyle}
          />
        </div>)}
      </div>
    </div>
  </Modal>;
}

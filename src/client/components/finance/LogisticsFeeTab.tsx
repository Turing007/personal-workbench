import { ChevronLeft, ChevronRight, ChevronsUpDown, RefreshCw, Truck, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import Modal from '../Modal';
import SearchInput from '../SearchInput';
import DateRangePicker, { LOGISTICS_RANGE_PRESETS } from '../DateRangePicker';
import { formatDateTime } from '../../../shared/formatters';
import { deleteLogisticsFee, listLogisticsFees, saveLogisticsFee, type LogisticsFeeGroup } from '../../api';
import { money } from './finance-format';

export interface LogisticsFeeTabProps {
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

const PAGE_SIZE = 30;

/** 与服务端一致的最大余数分摊，用于录入弹窗里的实时预览。 */
function allocatePreview(feeCents: number, orders: Array<{ orderId: number; quantity: number }>): Map<number, number> {
  const result = new Map<number, number>();
  const totalQuantity = orders.reduce((sum, order) => sum + Math.max(0, order.quantity), 0);
  if (!orders.length) return result;
  if (feeCents <= 0 || totalQuantity <= 0) {
    orders.forEach((order) => result.set(order.orderId, 0));
    return result;
  }
  const shares = orders.map((order) => {
    const quantity = Math.max(0, order.quantity);
    const numerator = feeCents * quantity;
    return { orderId: order.orderId, quantity, cents: Math.floor(numerator / totalQuantity), remainder: numerator % totalQuantity };
  });
  let remaining = feeCents - shares.reduce((sum, share) => sum + share.cents, 0);
  shares.sort((a, b) => b.remainder - a.remainder || b.quantity - a.quantity || a.orderId - b.orderId);
  for (let index = 0; index < shares.length && remaining > 0; index += 1, remaining -= 1) shares[index].cents += 1;
  shares.forEach((share) => result.set(share.orderId, share.cents));
  return result;
}

function parseFeeInput(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

function orderChips(group: LogisticsFeeGroup): string {
  return group.orders.map((order) => order.orderNo).join(' / ');
}

export default function LogisticsFeeTab({ onNotify }: LogisticsFeeTabProps) {
  const [groups, setGroups] = useState<LogisticsFeeGroup[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [dateFrom, setDateFrom] = useState<string>();
  const [dateTo, setDateTo] = useState<string>();
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [editing, setEditing] = useState<LogisticsFeeGroup>();
  const [feeInput, setFeeInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const load = async () => {
    setLoading(true);
    try {
      const result = await listLogisticsFees({ dateFrom, dateTo, q: query, page, pageSize: PAGE_SIZE });
      setGroups(result.groups);
      setTotal(result.total);
      if (!result.groups.length && result.total > 0 && result.page > 1) {
        const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
        if (lastPage !== result.page) setPage(lastPage);
      }
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '物流费用加载失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, [dateFrom, dateTo, query, page]); // eslint-disable-line react-hooks/exhaustive-deps

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const feeCentsPreview = useMemo(() => parseFeeInput(feeInput), [feeInput]);
  const previewAllocations = useMemo(() => {
    if (!editing || feeCentsPreview == null) return new Map<number, number>();
    return allocatePreview(feeCentsPreview, editing.orders.map((order) => ({ orderId: order.orderId, quantity: order.quantity })));
  }, [editing, feeCentsPreview]);

  const openEditor = (group: LogisticsFeeGroup) => {
    setEditing(group);
    setFeeInput(group.feeCents == null ? '' : (group.feeCents / 100).toFixed(2));
    setNoteInput(group.note);
  };

  const submitFee = async () => {
    if (!editing) return;
    const cents = parseFeeInput(feeInput);
    if (cents == null) {
      onNotify?.('请填写有效的物流费用（不小于 0）', 'error');
      return;
    }
    setSaving(true);
    try {
      await saveLogisticsFee(editing.trackingNo, cents, noteInput);
      onNotify?.(`物流费用已保存，金额已按件数分摊到 ${editing.orders.length} 张订单`, 'success');
      setEditing(undefined);
      await load();
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '物流费用保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const clearFee = async (group: LogisticsFeeGroup) => {
    if (!window.confirm(`确定清除物流单号 ${group.trackingNo} 的物流费吗？相关订单的分摊金额会归零。`)) return;
    try {
      await deleteLogisticsFee(group.trackingNo);
      onNotify?.('物流费用已清除', 'success');
      setEditing(undefined);
      await load();
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '清除物流费用失败', 'error');
    }
  };

  const toggleExpand = (trackingNo: string) => {
    setExpanded((current) => current.includes(trackingNo) ? current.filter((item) => item !== trackingNo) : [...current, trackingNo]);
  };

  return <div className="logistics-fee-view">
    <div className="page-toolbar finance-toolbar logistics-fee-toolbar">
      <SearchInput value={queryInput} onChange={setQueryInput} placeholder="搜索订单号 / 物流单号 / 收件人" />
      <DateRangePicker value={{ from: dateFrom ?? '', to: dateTo ?? '' }} presets={LOGISTICS_RANGE_PRESETS} onChange={(range) => { setDateFrom(range.from || undefined); setDateTo(range.to || undefined); setPage(1); }} ariaLabel="按发货日期区间筛选" />
      <span className="toolbar-count">{loading ? '加载中…' : `${total} 个包裹`}</span>
      <button className="icon-button" type="button" title="刷新物流费用" disabled={loading} onClick={() => void load()}><RefreshCw size={15} /></button>
    </div>
    <div className="table-scroll finance-table-desktop">
      <table className="data-table logistics-fee-table">
        <thead><tr><th>发货时间</th><th>订单号</th><th className="is-right">发货箱数</th><th>收件人</th><th>物流单号</th><th className="is-right">物流费用</th><th>操作</th></tr></thead>
        <tbody>
          {groups.map((group) => {
            const merged = group.orders.length > 1;
            const open = expanded.includes(group.trackingNo);
            return [
              <tr key={group.trackingNo} className={merged ? 'is-merged' : undefined}>
                <td className="strong-cell">{formatDateTime(group.shippedAt)}</td>
                <td className="logistics-fee-orders">
                  {merged ? <button type="button" className="logistics-fee-merge-toggle" title="展开每单分摊" onClick={() => toggleExpand(group.trackingNo)}><ChevronsUpDown size={13} />{group.orders.length} 单合并</button> : null}
                  <span title={orderChips(group)}>{merged ? orderChips(group) : group.orders[0]?.orderNo || '—'}</span>
                </td>
                <td className="is-right">{group.shippedBoxes} 箱</td>
                <td>{group.recipientName || '—'}</td>
                <td className="logistics-fee-tracking">{group.trackingNo}</td>
                <td className="is-right">{group.feeCents == null
                  ? <button type="button" className="logistics-fee-missing" onClick={() => openEditor(group)}>未记录</button>
                  : <button type="button" className="logistics-fee-amount" title="修改物流费用" onClick={() => openEditor(group)}>{money(group.feeCents)}</button>}</td>
                <td><button type="button" className="button button-ghost" onClick={() => openEditor(group)}>{group.feeCents == null ? '录入' : '修改'}</button></td>
              </tr>,
              open ? <tr key={`${group.trackingNo}-alloc`} className="logistics-fee-alloc-row"><td colSpan={7}>
                <div className="logistics-fee-alloc-list">
                  {group.orders.map((order) => <div key={order.orderId} className="logistics-fee-alloc-item">
                    <span>{order.orderNo}</span>
                    <span>{order.quantity} 件</span>
                    <strong>{order.allocatedCents == null ? '待记录' : money(order.allocatedCents)}</strong>
                  </div>)}
                </div>
              </td></tr> : null,
            ];
          })}
        </tbody>
      </table>
      {!groups.length && <div className="table-state">{loading ? '正在加载物流费用…' : '暂无已发货记录。订单确认发货后会自动出现在这里，录入费用后按件数分摊到各订单。'}</div>}
    </div>
    <div className="finance-card-list" aria-label="物流费用列表">
      {groups.map((group) => <article key={group.trackingNo} className="finance-card logistics-fee-card">
        <div className="order-card-head">
          <div className="order-card-title">
            <strong className="finance-order-number">{group.orders.length > 1 ? `${group.orders.length} 单合并` : group.orders[0]?.orderNo || '—'}</strong>
            <span>{formatDateTime(group.shippedAt)} · 收件人 {group.recipientName || '—'}</span>
          </div>
          <span className="logistics-fee-tracking">{group.trackingNo}</span>
        </div>
        <div className="finance-card-amounts">
          <div><span>物流费用</span><strong>{group.feeCents == null ? '未记录' : money(group.feeCents)}</strong></div>
          <div><span>箱数</span><strong>{group.shippedBoxes} 箱</strong></div>
          <div><span>件数</span><strong>{group.totalQuantity} 件</strong></div>
          <div><span>订单</span><strong>{group.orders.length} 单</strong></div>
        </div>
        {group.orders.length > 1 && <div className="logistics-fee-card-orders">{group.orders.map((order) => <span key={order.orderId}>{order.orderNo}（{order.quantity} 件）</span>)}</div>}
        <div className="row-actions">
          <button className="button button-ghost" type="button" onClick={() => openEditor(group)}>{group.feeCents == null ? '录入费用' : '修改费用'}</button>
          {group.feeCents != null && <button className="button button-ghost" type="button" onClick={() => void clearFee(group)}>清除</button>}
        </div>
      </article>)}
      {!groups.length && <div className="table-state">{loading ? '正在加载物流费用…' : '暂无已发货记录。'}</div>}
    </div>
    {pageCount > 1 && <div className="finance-pagination">
      <button className="icon-button" type="button" aria-label="上一页" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}><ChevronLeft size={14} /></button>
      <span>第 {page} / {pageCount} 页</span>
      <button className="icon-button" type="button" aria-label="下一页" disabled={page >= pageCount || loading} onClick={() => setPage((value) => Math.min(pageCount, value + 1))}><ChevronRight size={14} /></button>
    </div>}
    <Modal open={Boolean(editing)} title={editing ? `物流费用 · ${editing.trackingNo}` : '物流费用'} onClose={() => { if (!saving) setEditing(undefined); }} width={520}>
      {editing && <div className="logistics-fee-editor">
        <div className="logistics-fee-editor-meta"><Truck size={14} /><span>收件人：{editing.recipientName || '—'}</span><span>{editing.orders.length} 张订单 · {editing.totalQuantity} 件</span></div>
        <label className="logistics-fee-field"><span>物流费用（元）</span><input type="text" inputMode="decimal" autoFocus value={feeInput} onChange={(event) => { const next = event.target.value; if (next === '' || /^\d*(?:\.\d{0,2})?$/.test(next)) setFeeInput(next); }} placeholder="0.00" /></label>
        <label className="logistics-fee-field"><span>备注（可选）</span><input type="text" value={noteInput} onChange={(event) => setNoteInput(event.target.value)} placeholder="如：顺丰到付、含保价" /></label>
        <div className="logistics-fee-preview">
          <div className="logistics-fee-preview-head"><strong>按件数分摊</strong><span>合计 {feeCentsPreview == null ? '—' : money(feeCentsPreview)}</span></div>
          {editing.orders.map((order) => <div key={order.orderId} className="logistics-fee-alloc-item">
            <span>{order.orderNo}</span>
            <span>{order.quantity} 件</span>
            <strong>{feeCentsPreview == null ? '—' : money(previewAllocations.get(order.orderId) ?? 0)}</strong>
          </div>)}
        </div>
        <div className="logistics-fee-editor-actions">
          <button type="button" className="button button-secondary" onClick={() => setEditing(undefined)} disabled={saving}><X size={14} />取消</button>
          <button type="button" className="button button-primary" onClick={() => void submitFee()} disabled={saving}>{saving ? '保存中…' : '保存并分摊'}</button>
        </div>
      </div>}
    </Modal>
  </div>;
}

import { ListFilter, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { dateInputValue } from '../../../shared/date-input';
import type { OrderStatus } from '../OrderForm';
import { STATUS_FILTER_OPTIONS } from '../StatusCards';
import AnchoredPopover from '../AnchoredPopover';

export interface OrdersFilterPanelProps {
  dateFrom?: string;
  dateTo?: string;
  statusFilter?: OrderStatus[];
  counts?: Partial<Record<'all' | OrderStatus, number>>;
  onChange: (patch: { dateFrom?: string; dateTo?: string; statusFilter?: OrderStatus[] }) => void;
}

const TOTAL_STATUSES = STATUS_FILTER_OPTIONS.length;

function dayOffset(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return dateInputValue(date);
}

function monthStart(): string {
  return `${dateInputValue().slice(0, 8)}01`;
}

const TIME_PRESETS: Array<{ key: string; label: string; range: () => { dateFrom?: string; dateTo?: string } }> = [
  { key: 'all', label: '全部时间', range: () => ({}) },
  { key: 'today', label: '今天', range: () => ({ dateFrom: dateInputValue(), dateTo: dateInputValue() }) },
  { key: 'week', label: '近 7 天', range: () => ({ dateFrom: dayOffset(-6), dateTo: dateInputValue() }) },
  { key: 'month', label: '本月', range: () => ({ dateFrom: monthStart(), dateTo: dateInputValue() }) },
];

function detectTimePreset(dateFrom?: string, dateTo?: string): string {
  if (!dateFrom && !dateTo) return 'all';
  return TIME_PRESETS.find((preset) => {
    const range = preset.range();
    return range.dateFrom === dateFrom && range.dateTo === dateTo;
  })?.key ?? 'custom';
}

/** 订单筛选：时间（快捷 + 自定义）和状态多选放在同一个面板，工具条只留一个「筛选」入口。 */
export default function OrdersFilterPanel({ dateFrom, dateTo, statusFilter, counts = {}, onChange }: OrdersFilterPanelProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  const [draftStatuses, setDraftStatuses] = useState<OrderStatus[]>(STATUS_FILTER_OPTIONS.map((option) => option.key));

  const timeActive = Boolean(dateFrom || dateTo);
  const statusActive = Boolean(statusFilter && statusFilter.length > 0 && statusFilter.length < TOTAL_STATUSES);
  const activeCount = (timeActive ? 1 : 0) + (statusActive ? 1 : 0);
  const activePreset = detectTimePreset(dateFrom, dateTo);

  const openPanel = () => {
    setDraftFrom(dateFrom ?? '');
    setDraftTo(dateTo ?? '');
    setDraftStatuses(statusFilter ?? STATUS_FILTER_OPTIONS.map((option) => option.key));
    setOpen(true);
  };
  const choosePreset = (key: string) => {
    const range = TIME_PRESETS.find((preset) => preset.key === key)?.range() ?? {};
    setDraftFrom(range.dateFrom ?? '');
    setDraftTo(range.dateTo ?? '');
  };
  const apply = () => {
    const range = draftFrom && draftTo && draftFrom > draftTo ? { dateFrom: draftTo, dateTo: draftFrom } : { dateFrom: draftFrom || undefined, dateTo: draftTo || undefined };
    onChange({
      ...range,
      statusFilter: draftStatuses.length === 0 || draftStatuses.length === TOTAL_STATUSES ? undefined : draftStatuses,
    });
    setOpen(false);
  };
  const reset = () => {
    onChange({ dateFrom: undefined, dateTo: undefined, statusFilter: undefined });
    setOpen(false);
  };

  return <>
    <button
      ref={anchorRef}
      type="button"
      className={`orders-status-filter${activeCount ? ' is-active' : ''}`}
      title="筛选：下单时间与订单状态"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => (open ? setOpen(false) : openPanel())}
    >
      <ListFilter size={14} />
      <span>{activeCount ? `筛选 ${activeCount}` : '筛选'}</span>
      {activeCount > 0 && <span className="orders-date-filter-clear" role="button" aria-label="清除筛选" title="清除筛选" onClick={(event) => { event.stopPropagation(); reset(); }}><X size={12} /></span>}
    </button>
    {open && anchorRef.current && <AnchoredPopover anchor={anchorRef.current} width={286} maxHeight={520} onClose={() => setOpen(false)}>
      <div className="orders-filter-panel" role="dialog" aria-label="筛选订单">
        <section className="orders-filter-section">
          <strong>下单时间</strong>
          <div className="orders-date-presets">{TIME_PRESETS.map((preset) => <button key={preset.key} type="button" className={activePreset === preset.key ? 'is-active' : undefined} onClick={() => choosePreset(preset.key)}>{preset.label}</button>)}</div>
          <div className="orders-filter-range">
            <label>开始<input type="date" value={draftFrom} max={draftTo || undefined} onChange={(event) => setDraftFrom(event.target.value)} /></label>
            <label>结束<input type="date" value={draftTo} min={draftFrom || undefined} onChange={(event) => setDraftTo(event.target.value)} /></label>
          </div>
        </section>
        <section className="orders-filter-section">
          <div className="orders-status-panel-head"><strong>订单状态</strong><button type="button" onClick={() => setDraftStatuses(STATUS_FILTER_OPTIONS.map((option) => option.key))}>全选</button></div>
          <div className="orders-filter-statuses">
            {STATUS_FILTER_OPTIONS.map((option) => <label key={option.key} className="orders-status-option">
              <input
                type="checkbox"
                checked={draftStatuses.includes(option.key)}
                onChange={(event) => setDraftStatuses((current) => event.target.checked ? [...current, option.key] : current.filter((key) => key !== option.key))}
              />
              <span>{option.label}</span>
              <small>{counts[option.key] ?? 0}</small>
            </label>)}
          </div>
          <p className="orders-status-panel-hint">状态筛选在「全部」页签生效；全部取消视为不限状态。</p>
        </section>
        <div className="orders-date-actions">
          <button type="button" className="button button-secondary" onClick={reset}>清除</button>
          <button type="button" className="button button-primary" onClick={apply}>应用</button>
        </div>
      </div>
    </AnchoredPopover>}
  </>;
}

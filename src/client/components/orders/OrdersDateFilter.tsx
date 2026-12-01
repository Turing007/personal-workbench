import { CalendarDays, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { dateInputValue } from '../../../shared/date-input';
import AnchoredPopover from '../AnchoredPopover';

export interface OrdersDateFilterProps {
  dateFrom?: string;
  dateTo?: string;
  onChange: (range: { dateFrom?: string; dateTo?: string }) => void;
}

type PresetKey = 'all' | 'today' | 'week' | 'month' | 'custom';

function dayOffset(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return dateInputValue(date);
}

function monthStart(): string {
  return `${dateInputValue().slice(0, 8)}01`;
}

const PRESETS: Array<{ key: Exclude<PresetKey, 'custom'>; label: string; range: () => { dateFrom?: string; dateTo?: string } }> = [
  { key: 'all', label: '全部时间', range: () => ({}) },
  { key: 'today', label: '今天', range: () => ({ dateFrom: dateInputValue(), dateTo: dateInputValue() }) },
  { key: 'week', label: '近 7 天', range: () => ({ dateFrom: dayOffset(-6), dateTo: dateInputValue() }) },
  { key: 'month', label: '本月', range: () => ({ dateFrom: monthStart(), dateTo: dateInputValue() }) },
];

function detectPreset(dateFrom?: string, dateTo?: string): PresetKey {
  if (!dateFrom && !dateTo) return 'all';
  const match = PRESETS.find((preset) => {
    const range = preset.range();
    return range.dateFrom === dateFrom && range.dateTo === dateTo;
  });
  return match?.key ?? 'custom';
}

function presetLabel(key: PresetKey, dateFrom?: string, dateTo?: string): string {
  if (key === 'custom') {
    if (dateFrom && dateTo) return `${dateFrom.slice(5)} ~ ${dateTo.slice(5)}`;
    return dateFrom ? `${dateFrom.slice(5)} 起` : `截至 ${String(dateTo).slice(5)}`;
  }
  return PRESETS.find((preset) => preset.key === key)?.label ?? '全部时间';
}

/** 订单列表的时间筛选：快捷项 + 自定义起止日期，按「下单时间」过滤。 */
export default function OrdersDateFilter({ dateFrom, dateTo, onChange }: OrdersDateFilterProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(dateFrom ?? '');
  const [customTo, setCustomTo] = useState(dateTo ?? '');
  const active = detectPreset(dateFrom, dateTo);

  const close = () => setOpen(false);
  const choosePreset = (key: Exclude<PresetKey, 'custom'>) => {
    const range = PRESETS.find((preset) => preset.key === key)?.range() ?? {};
    onChange(range);
    close();
  };
  const applyCustom = () => {
    if (!customFrom && !customTo) {
      onChange({});
    } else if (customFrom && customTo && customFrom > customTo) {
      onChange({ dateFrom: customTo, dateTo: customFrom });
    } else {
      onChange({ dateFrom: customFrom || undefined, dateTo: customTo || undefined });
    }
    close();
  };

  return <>
    <button
      ref={anchorRef}
      type="button"
      className={`orders-date-filter${active === 'all' ? '' : ' is-active'}`}
      title="按下单时间筛选"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => {
        setCustomFrom(dateFrom ?? '');
        setCustomTo(dateTo ?? '');
        setOpen((value) => !value);
      }}
    >
      <CalendarDays size={14} />
      <span>{presetLabel(active, dateFrom, dateTo)}</span>
      {active !== 'all' && <span className="orders-date-filter-clear" role="button" aria-label="清除时间筛选" title="清除时间筛选" onClick={(event) => { event.stopPropagation(); onChange({}); }}><X size={12} /></span>}
    </button>
    {open && anchorRef.current && <AnchoredPopover anchor={anchorRef.current} width={260} maxHeight={320} onClose={close}>
      <div className="orders-date-panel" role="dialog" aria-label="按下单时间筛选">
        <div className="orders-date-presets">
          {PRESETS.map((preset) => <button key={preset.key} type="button" className={active === preset.key ? 'is-active' : undefined} onClick={() => choosePreset(preset.key)}>{preset.label}</button>)}
        </div>
        <label className="orders-date-custom-field"><span>开始日期</span><input type="date" value={customFrom} max={customTo || undefined} onChange={(event) => setCustomFrom(event.target.value)} /></label>
        <label className="orders-date-custom-field"><span>结束日期</span><input type="date" value={customTo} min={customFrom || undefined} onChange={(event) => setCustomTo(event.target.value)} /></label>
        <div className="orders-date-actions">
          <button type="button" className="button button-secondary" onClick={() => { setCustomFrom(''); setCustomTo(''); onChange({}); close(); }}>清除</button>
          <button type="button" className="button button-primary" onClick={applyCustom}>应用</button>
        </div>
      </div>
    </AnchoredPopover>}
  </>;
}

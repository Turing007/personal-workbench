import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useRef, useState } from 'react';
import AnchoredPopover from './AnchoredPopover';
import { dateInputValue } from '../../shared/date-input';
import { currentMonth } from '../../shared/finance';
import { useIsNarrow } from '../use-is-narrow';

export interface DateRangeValue {
  from: string;
  to: string;
}

export interface DateRangePreset {
  key: string;
  label: string;
  value: () => DateRangeValue;
}

const EMPTY_RANGE: DateRangeValue = { from: '', to: '' };

function dayOffset(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return dateInputValue(date);
}

function lastDayOfPreviousMonth(): string {
  const now = new Date();
  const previous = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const month = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, '0')}`;
  // 当前月 0 号就是上个月最后一天。
  const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
  return `${month}-${String(lastDay).padStart(2, '0')}`;
}

export const FINANCE_RANGE_PRESETS: DateRangePreset[] = [
  { key: 'this-month', label: '本月', value: () => ({ from: `${currentMonth()}-01`, to: dateInputValue() }) },
  { key: 'last-month', label: '上月', value: () => ({ from: lastMonthFirstDay(), to: lastDayOfPreviousMonth() }) },
  { key: 'all', label: '全部', value: () => ({ ...EMPTY_RANGE }) },
];

export const LOGISTICS_RANGE_PRESETS: DateRangePreset[] = [
  { key: 'all', label: '全部时间', value: () => ({ ...EMPTY_RANGE }) },
  { key: 'today', label: '今天', value: () => ({ from: dateInputValue(), to: dateInputValue() }) },
  { key: 'week', label: '近 7 天', value: () => ({ from: dayOffset(-6), to: dateInputValue() }) },
  { key: 'month', label: '本月', value: () => ({ from: `${currentMonth()}-01`, to: dateInputValue() }) },
];

export const ORDER_RANGE_PRESETS: DateRangePreset[] = [
  { key: 'rolling30', label: '近 30 天', value: () => ({ from: dayOffset(-29), to: dateInputValue() }) },
  { key: 'today', label: '今天', value: () => ({ from: dateInputValue(), to: dateInputValue() }) },
  { key: 'week', label: '近 7 天', value: () => ({ from: dayOffset(-6), to: dateInputValue() }) },
  { key: 'month', label: '本月', value: () => ({ from: `${currentMonth()}-01`, to: dateInputValue() }) },
  { key: 'last-month', label: '上月', value: () => ({ from: lastMonthFirstDay(), to: lastDayOfPreviousMonth() }) },
  { key: 'all', label: '全部时间', value: () => ({ ...EMPTY_RANGE }) },
];

function lastMonthFirstDay(): string {
  const now = new Date();
  const previous = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, '0')}-01`;
}

export function detectRangePreset(value: DateRangeValue, presets: DateRangePreset[]): DateRangePreset | undefined {
  return presets.find((preset) => {
    const range = preset.value();
    return range.from === value.from && range.to === value.to;
  });
}

/** 工具条按钮上的文案：命中快捷项显示名称；自定义区间显示「12-01 ~ 12-10」（桌面带年份）。 */
export function rangeLabel(value: DateRangeValue, presets: DateRangePreset[], full = false): string {
  const preset = detectRangePreset(value, presets);
  if (preset) return preset.label;
  const short = (date: string) => (full ? date : date.slice(5));
  if (value.from && value.to) return `${short(value.from)} ~ ${short(value.to)}`;
  return value.from ? `${short(value.from)} 起` : `截至 ${short(value.to)}`;
}

function shiftMonth(month: string, offset: number): string {
  const [year, mon] = month.split('-').map(Number);
  const date = new Date(year, (mon ?? 1) - 1 + offset, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function monthTitle(month: string): string {
  const [year, mon] = month.split('-').map(Number);
  return `${year}年${mon}月`;
}

/** 一个月的日历格子：周一开头，补齐 6 行；空格子为 null。 */
function calendarCells(month: string): Array<string | null> {
  const [year, mon] = month.split('-').map(Number);
  const first = new Date(year, (mon ?? 1) - 1, 1);
  const offset = (first.getDay() + 6) % 7;
  const days = new Date(year, mon ?? 1, 0).getDate();
  const cells: Array<string | null> = Array.from({ length: offset }, () => null);
  for (let day = 1; day <= days; day += 1) cells.push(`${month}-${String(day).padStart(2, '0')}`);
  while (cells.length < 42) cells.push(null);
  return cells;
}

export interface RangeCalendarProps {
  value: DateRangeValue;
  presets: DateRangePreset[];
  onChange: (value: DateRangeValue) => void;
  ariaLabel: string;
  /** 选完起止（或点快捷项/清除）后回调；弹窗用它自动收起。 */
  onComplete?: () => void;
  /** 内嵌在筛选面板里：不带「清除」按钮，也不占用 dialog 角色。 */
  inline?: boolean;
}

/**
 * 时间区间日历：点第一下定开始日，第二下定结束日，区间高亮；第二下更早会自动对调。
 * 同一天点两下就是单日。弹窗和内嵌面板共用这一块。
 */
export function RangeCalendar({ value, presets, onChange, ariaLabel, onComplete, inline = false }: RangeCalendarProps) {
  const [pendingFrom, setPendingFrom] = useState('');
  const [viewMonth, setViewMonth] = useState(() => (value.from || value.to || currentMonth()).slice(0, 7));
  const today = dateInputValue();
  const activePreset = detectRangePreset(value, presets);

  const pickDay = (date: string) => {
    if (!pendingFrom) {
      setPendingFrom(date);
      return;
    }
    const from = date < pendingFrom ? date : pendingFrom;
    const to = date < pendingFrom ? pendingFrom : date;
    onChange({ from, to });
    setPendingFrom('');
    onComplete?.();
  };
  const choosePreset = (preset: DateRangePreset) => {
    onChange(preset.value());
    setPendingFrom('');
    onComplete?.();
  };
  const clear = () => {
    onChange({ ...EMPTY_RANGE });
    setPendingFrom('');
    onComplete?.();
  };

  const highlightFrom = pendingFrom || value.from;
  const highlightTo = pendingFrom ? '' : value.to;

  return <div className={`date-range-panel${inline ? ' is-inline' : ''}`} role={inline ? 'group' : 'dialog'} aria-label={ariaLabel}>
    <div className="date-range-presets" role="group" aria-label="日期快捷筛选">
      {presets.map((preset) => <button key={preset.key} type="button" className={`date-range-preset${activePreset?.key === preset.key ? ' is-active' : ''}`} onClick={() => choosePreset(preset)}>{preset.label}</button>)}
    </div>
    <div className="date-range-month">
      <button className="icon-button" type="button" title="上一月" aria-label="上一月" onClick={() => setViewMonth((month) => shiftMonth(month, -1))}><ChevronLeft size={16} /></button>
      <strong>{monthTitle(viewMonth)}</strong>
      <button className="icon-button" type="button" title="下一月" aria-label="下一月" onClick={() => setViewMonth((month) => shiftMonth(month, 1))}><ChevronRight size={16} /></button>
    </div>
    <div className="date-range-weekdays" aria-hidden>{['一', '二', '三', '四', '五', '六', '日'].map((label) => <span key={label}>{label}</span>)}</div>
    <div className="date-range-days">
      {calendarCells(viewMonth).map((date, index) => {
        if (!date) return <span key={`blank-${index}`} />;
        const isEdge = date === highlightFrom || date === highlightTo;
        const inRange = Boolean(highlightFrom && highlightTo && date > highlightFrom && date < highlightTo);
        const classes = ['date-range-day'];
        if (inRange) classes.push('is-in-range');
        if (isEdge) classes.push('is-edge');
        if (date === today) classes.push('is-today');
        return <button key={date} type="button" className={classes.join(' ')} aria-label={date} aria-pressed={isEdge} onClick={() => pickDay(date)}>{Number(date.slice(8))}</button>;
      })}
    </div>
    <p className="date-range-hint">{pendingFrom ? `已选开始日 ${pendingFrom}，再点一下结束日` : '点一下开始日，再点一下结束日'}</p>
    {!inline && <div className="date-range-actions">
      <button type="button" className="button button-secondary" onClick={clear}>清除</button>
    </div>}
  </div>;
}

export interface DateRangePickerProps {
  value: DateRangeValue;
  presets: DateRangePreset[];
  onChange: (value: DateRangeValue) => void;
  ariaLabel: string;
}

/** 工具条上的时间区间按钮：点开是同一本日历，选完自动收起。 */
export default function DateRangePicker({ value, presets, onChange, ariaLabel }: DateRangePickerProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const narrow = useIsNarrow();
  const active = detectRangePreset(value, presets);
  const empty = !value.from && !value.to;

  return <>
    <button
      ref={anchorRef}
      type="button"
      className={`date-range-trigger${empty ? '' : ' has-value'}`}
      title={rangeLabel(value, presets, true)}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={ariaLabel}
      onClick={() => setOpen((current) => !current)}
    >
      <CalendarDays size={14} aria-hidden />
      <span className="date-range-trigger-label">{rangeLabel(value, presets, !narrow)}</span>
      {!empty && <span className="date-range-trigger-clear" role="button" aria-label="清除日期筛选" onClick={(event) => { event.stopPropagation(); onChange({ ...EMPTY_RANGE }); setOpen(false); }}><X size={12} /></span>}
    </button>
    {open && anchorRef.current && <AnchoredPopover anchor={anchorRef.current} width={320} maxHeight={460} onClose={() => setOpen(false)}>
      <RangeCalendar value={value} presets={presets} onChange={onChange} ariaLabel={ariaLabel} onComplete={() => setOpen(false)} />
    </AnchoredPopover>}
  </>;
}

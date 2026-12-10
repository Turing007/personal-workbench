import { ListFilter, X } from 'lucide-react';
import { useRef, useState } from 'react';
import type { OrderStatus } from '../OrderForm';
import { STATUS_FILTER_OPTIONS } from '../StatusCards';
import AnchoredPopover from '../AnchoredPopover';
import { RangeCalendar, ORDER_RANGE_PRESETS } from '../DateRangePicker';

export interface OrdersFilterPanelProps {
  dateFrom?: string;
  dateTo?: string;
  statusFilter?: OrderStatus[];
  /** 只看成本没核对完整的订单。 */
  costPending?: boolean;
  /** 平台来源筛选：'1688' / 'manual'；未设置表示不限。 */
  platform?: string;
  /** 标签筛选候选与已选。 */
  tags?: Array<{ id: number; name: string; color: string }>;
  tagIds?: number[];
  counts?: Partial<Record<'all' | OrderStatus, number>>;
  onChange: (patch: { dateFrom?: string; dateTo?: string; statusFilter?: OrderStatus[]; costPending?: boolean; platform?: string; tagIds?: number[] }) => void;
}

const PLATFORM_OPTIONS: Array<{ key: string; label: string }> = [
  { key: '', label: '全部来源' },
  { key: '1688', label: '1688' },
  { key: 'manual', label: '手工单' },
];

const TOTAL_STATUSES = STATUS_FILTER_OPTIONS.length;

/** 「已取消」默认隐藏，单独作为筛选选项提供；不参与“全选=不限状态”的判定。 */
const CANCELLED_OPTION = { key: 'cancelled' as OrderStatus, label: '已取消' };
const ALL_STATUS_KEYS = STATUS_FILTER_OPTIONS.map((option) => option.key);

/** 订单筛选：时间（日历两下选区间）和状态多选放在同一个面板，工具条只留一个「筛选」入口。 */
export default function OrdersFilterPanel({ dateFrom, dateTo, statusFilter, costPending, platform, tags = [], tagIds, counts = {}, onChange }: OrdersFilterPanelProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  const [draftStatuses, setDraftStatuses] = useState<OrderStatus[]>(ALL_STATUS_KEYS);
  const [draftCostPending, setDraftCostPending] = useState(false);
  const [draftPlatform, setDraftPlatform] = useState('');
  const [draftTagIds, setDraftTagIds] = useState<number[]>([]);

  const timeActive = Boolean(dateFrom || dateTo);
  const statusActive = Boolean(statusFilter && statusFilter.length > 0 && (statusFilter.includes('cancelled') || statusFilter.length < TOTAL_STATUSES));
  const costActive = Boolean(costPending);
  const platformActive = Boolean(platform);
  const tagActive = Boolean(tagIds && tagIds.length > 0);
  const activeCount = (timeActive ? 1 : 0) + (statusActive ? 1 : 0) + (costActive ? 1 : 0) + (platformActive ? 1 : 0) + (tagActive ? 1 : 0);

  const openPanel = () => {
    setDraftFrom(dateFrom ?? '');
    setDraftTo(dateTo ?? '');
    setDraftStatuses(statusFilter ?? ALL_STATUS_KEYS);
    setDraftCostPending(Boolean(costPending));
    setDraftPlatform(platform ?? '');
    setDraftTagIds(tagIds ?? []);
    setOpen(true);
  };
  const apply = () => {
    const range = draftFrom && draftTo && draftFrom > draftTo ? { dateFrom: draftTo, dateTo: draftFrom } : { dateFrom: draftFrom || undefined, dateTo: draftTo || undefined };
    // 全部流程状态勾满且没勾「已取消」= 默认视图（不限状态，已取消仍隐藏）。
    const defaultSelection = draftStatuses.length === TOTAL_STATUSES && !draftStatuses.includes('cancelled');
    onChange({
      ...range,
      statusFilter: draftStatuses.length === 0 || defaultSelection ? undefined : draftStatuses,
      costPending: draftCostPending || undefined,
      platform: draftPlatform || undefined,
      tagIds: draftTagIds.length ? draftTagIds : undefined,
    });
    setOpen(false);
  };
  const reset = () => {
    onChange({ dateFrom: undefined, dateTo: undefined, statusFilter: undefined, costPending: undefined, platform: undefined, tagIds: undefined });
    setOpen(false);
  };

  return <>
    <button
      ref={anchorRef}
      type="button"
      className={`orders-status-filter${activeCount ? ' is-active' : ''}`}
      title="筛选：下单时间、订单状态与成本待补"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => (open ? setOpen(false) : openPanel())}
    >
      <ListFilter size={14} />
      <span>{activeCount ? `筛选 ${activeCount}` : '筛选'}</span>
      {activeCount > 0 && <span className="orders-date-filter-clear" role="button" aria-label="清除筛选" title="清除筛选" onClick={(event) => { event.stopPropagation(); reset(); }}><X size={12} /></span>}
    </button>
    {open && anchorRef.current && <AnchoredPopover anchor={anchorRef.current} width={286} maxHeight={620} onClose={() => setOpen(false)}>
      <div className="orders-filter-panel" role="dialog" aria-label="筛选订单">
        <section className="orders-filter-section">
          <strong>下单时间</strong>
          <RangeCalendar inline value={{ from: draftFrom, to: draftTo }} presets={ORDER_RANGE_PRESETS} ariaLabel="下单时间区间" onChange={(range) => { setDraftFrom(range.from); setDraftTo(range.to); }} />
        </section>
        <section className="orders-filter-section">
          <div className="orders-status-panel-head"><strong>订单状态</strong><button type="button" onClick={() => setDraftStatuses(ALL_STATUS_KEYS)}>全选</button></div>
          <div className="orders-filter-statuses">
            {[...STATUS_FILTER_OPTIONS, CANCELLED_OPTION].map((option) => <label key={option.key} className="orders-status-option">
              <input
                type="checkbox"
                checked={draftStatuses.includes(option.key)}
                onChange={(event) => setDraftStatuses((current) => event.target.checked ? [...current, option.key] : current.filter((key) => key !== option.key))}
              />
              <span>{option.label}</span>
              <small>{counts[option.key] ?? 0}</small>
            </label>)}
          </div>
          <p className="orders-status-panel-hint">状态筛选在「全部」页签生效；全部取消视为不限状态。「已取消」默认隐藏，勾选后可查看。</p>
        </section>
        <section className="orders-filter-section">
          <strong>成本</strong>
          <label className="orders-status-option">
            <input type="checkbox" checked={draftCostPending} onChange={(event) => setDraftCostPending(event.target.checked)} />
            <span>只看成本待补</span>
          </label>
          <p className="orders-status-panel-hint">列出产品行或整单还没勾「已核对」的订单；拆分子单按各自成本判断。</p>
        </section>
        <section className="orders-filter-section">
          <strong>来源</strong>
          <div className="orders-date-presets">{PLATFORM_OPTIONS.map((option) => <button key={option.key || 'all'} type="button" className={draftPlatform === option.key ? 'is-active' : undefined} onClick={() => setDraftPlatform(option.key)}>{option.label}</button>)}</div>
          <p className="orders-status-panel-hint">1688 为平台同步单，手工单为工作台自建；「全部来源」不限。</p>
        </section>
        {tags.length > 0 && <section className="orders-filter-section">
          <div className="orders-status-panel-head"><strong>标签</strong><button type="button" onClick={() => setDraftTagIds([])}>全部</button></div>
          <div className="orders-filter-statuses">
            {tags.map((tag) => <label key={tag.id} className="orders-status-option">
              <input type="checkbox" checked={draftTagIds.includes(tag.id)} onChange={(event) => setDraftTagIds((current) => event.target.checked ? [...current, tag.id] : current.filter((id) => id !== tag.id))} />
              <span style={{ color: tag.color || undefined }}>{tag.name}</span>
            </label>)}
          </div>
          <p className="orders-status-panel-hint">命中任一已选标签即入选。</p>
        </section>}
        <div className="orders-date-actions">
          <button type="button" className="button button-secondary" onClick={reset}>清除</button>
          <button type="button" className="button button-primary" onClick={apply}>应用</button>
        </div>
      </div>
    </AnchoredPopover>}
  </>;
}

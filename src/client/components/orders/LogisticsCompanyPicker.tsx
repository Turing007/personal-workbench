import { ChevronDown, Star } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PlatformLogisticsCompany } from '../../../shared/platform-orders';
import { filterLogisticsCompanies } from '../../../shared/logistics-company-prefs';

export interface LogisticsCompanyPickerProps {
  companies: PlatformLogisticsCompany[];
  value: string;
  onChange: (companyNo: string) => void;
  favoriteCodes: string[];
  onToggleFavorite: (companyNo: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  errorText?: string;
}

/**
 * 发货中物流公司选择：支持关键词搜索、星标收藏置顶（收藏顺序排最前）。
 * 未收藏项保持接口原顺序，便于查找。
 */
export default function LogisticsCompanyPicker({
  companies, value, onChange, favoriteCodes, onToggleFavorite, ariaLabel, disabled = false, errorText,
}: LogisticsCompanyPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = companies.find((item) => item.companyNo === value);
  const matched = useMemo(() => filterLogisticsCompanies(companies, query, favoriteCodes), [companies, query, favoriteCodes]);
  const favSet = useMemo(() => new Set(favoriteCodes), [favoriteCodes]);
  const active = Math.min(activeIndex, Math.max(0, matched.length - 1));

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  useEffect(() => { setActiveIndex(0); }, [query]);

  const choose = (companyNo: string) => {
    onChange(companyNo);
    setOpen(false);
    setQuery('');
  };

  return <div ref={wrapRef} className="logistics-company-picker" style={{ position: 'relative', width: '100%' }}>
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
      <input
        ref={inputRef}
        className="input orders-shipping-company-select"
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-autocomplete="list"
        title={errorText || '点击选择或输入关键词搜索物流公司，点星标收藏常用物流商'}
        value={open ? query : (selected?.companyName ?? '')}
        disabled={disabled}
        placeholder={selected ? selected.companyName : '选择/搜索物流公司（默认顺心捷达）'}
        onClick={() => { if (!open) { setOpen(true); setQuery(''); setActiveIndex(0); setTimeout(() => inputRef.current?.focus(), 0); } }}
        onFocus={() => { if (!open) { setOpen(true); setQuery(''); } }}
        onChange={(event) => { setQuery(event.target.value); if (!open) setOpen(true); }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((index) => (matched.length ? (index + 1) % matched.length : 0));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((index) => (matched.length ? (index - 1 + matched.length) % matched.length : 0));
          } else if (event.key === 'Enter') {
            if (open && matched[active]) {
              event.preventDefault();
              choose(matched[active].companyNo);
            }
          } else if (event.key === 'Escape') {
            setOpen(false);
            setQuery('');
          }
        }}
        style={{ width: '100%', paddingRight: 28 }}
      />
      <ChevronDown
        size={15}
        style={{ position: 'absolute', right: 8, color: 'var(--color-text-muted)', pointerEvents: 'none' }}
      />
    </div>
    {open && <div
      role="listbox"
      aria-label={`${ariaLabel}候选`}
      style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 80, minWidth: 230, width: '100%', maxWidth: '90vw', maxHeight: 280, overflowY: 'auto', background: 'var(--color-surface)', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', boxShadow: '0 10px 28px rgba(0,0,0,.18)' }}
    >
      {favoriteCodes.length > 0 && !query.trim() && <div style={{ padding: '5px 10px 2px', fontSize: 10.5, color: 'var(--color-text-muted)', background: 'var(--color-surface-subtle)' }}>已收藏（置顶显示）</div>}
      {matched.map((company, index) => {
        const isFav = favSet.has(company.companyNo);
        const showDivider = favoriteCodes.length > 0 && !query.trim() && index > 0
          && !favSet.has(company.companyNo) && favSet.has(matched[index - 1].companyNo);
        return <div key={company.companyNo}>
          {showDivider && <div style={{ padding: '5px 10px 2px', fontSize: 10.5, color: 'var(--color-text-muted)', background: 'var(--color-surface-subtle)', borderTop: '1px solid var(--color-border)' }}>全部物流商</div>}
          <div
            role="option"
            aria-selected={company.companyNo === value}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 8px 6px 10px', cursor: 'pointer', background: index === active || company.companyNo === value ? 'var(--color-accent-soft)' : 'var(--color-surface)' }}
            onMouseEnter={() => setActiveIndex(index)}
            onMouseDown={(event) => { event.preventDefault(); choose(company.companyNo); }}
          >
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--color-text)' }}>
              {company.companyName}
              {isFav && <span style={{ marginLeft: 5, fontSize: 10, color: 'var(--color-accent)' }}>· 收藏</span>}
            </span>
            <button
              type="button"
              aria-label={isFav ? `取消收藏${company.companyName}` : `收藏${company.companyName}`}
              title={isFav ? '取消收藏（移出置顶）' : '收藏后置顶显示'}
              onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); onToggleFavorite(company.companyNo); }}
              style={{ border: 0, background: 'transparent', cursor: 'pointer', padding: 2, display: 'inline-flex', color: isFav ? '#f59e0b' : 'var(--color-text-muted)', flexShrink: 0 }}
            >
              <Star size={14} fill={isFav ? '#f59e0b' : 'none'} />
            </button>
          </div>
        </div>;
      })}
      {!matched.length && <div style={{ padding: '10px', fontSize: 12, color: 'var(--color-text-muted)', textAlign: 'center' }}>没有匹配「{query}」的物流公司</div>}
    </div>}
  </div>;
}

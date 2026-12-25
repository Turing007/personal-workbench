import { Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties } from 'react';
import { getProducts } from '../api';
import type { ProductComponentInput } from '../../shared/product-components';
import SystemProductOptionRow from './SystemProductOptionRow';
import { thumbUrl } from '../image-urls';

export interface ProductComponentsEditorProps {
  value: ProductComponentInput[];
  onChange: (next: ProductComponentInput[]) => void;
  systemProducts?: Array<{ id: number | string; name: string; specification?: string; sku?: string; supplier?: string; images?: Array<{ url?: string; relativePath?: string; name?: string; originalName?: string }>; purchasePrice?: string | number | null }>;
  /** 若当前产品关联了系统产品且有系统产品组成，传入用于展示「未配置自有组成时，下单将沿用系统产品的组成」提示。 */
  fallbackHint?: string;
  disabled?: boolean;
  compact?: boolean;
}

export interface SelectableSystemProduct {
  id: number | string;
  name: string;
  specification?: string;
  sku?: string;
  supplier?: string;
  images?: Array<{ url?: string; relativePath?: string; name?: string; originalName?: string }>;
  purchasePrice?: string | number | null;
}


function productPreviewImageUrls(item: SelectableSystemProduct): { thumb: string; full: string } | null {
  const first = item.images?.[0];
  if (!first) return null;
  const raw = first.url ?? (first.relativePath ? '/files/' + first.relativePath : '');
  if (!raw) return null;
  return { thumb: thumbUrl(raw, 240), full: thumbUrl(raw, 960) };
}

/**
 * 组件候选过滤：空格分隔多个关键词时需全部命中（品名/SKU/规格/供应商），
 * 不输入时返回前 limit 个候选供快速浏览。
 */
export function filterSystemProductCandidates(
  products: readonly SelectableSystemProduct[],
  query: string,
  limit = 50,
): SelectableSystemProduct[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = !tokens.length
    ? products
    : products.filter((item) => {
      const haystack = [item.name, item.sku, item.specification, item.supplier].map((part) => String(part ?? '').toLowerCase()).join(' ');
      return tokens.every((token) => haystack.includes(token));
    });
  return matched.slice(0, limit);
}

const inputStyle: CSSProperties = {
  width: '100%',
  minWidth: 0,
  border: '1px solid var(--color-border-control)',
  borderRadius: 'var(--radius-ui)',
  padding: '6px 8px',
  font: 'inherit',
  fontSize: 12,
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
};

export function ProductComponentsEditor({ value, onChange, systemProducts: systemProductsProp, fallbackHint, disabled = false, compact = false }: ProductComponentsEditorProps) {
  const [fetchedProducts, setFetchedProducts] = useState<SelectableSystemProduct[]>([]);

  // 未显式传入候选系统产品时（如系统产品编辑器），自行拉取在售系统产品供下拉选择。
  useEffect(() => {
    if (systemProductsProp !== undefined) return undefined;
    let cancelled = false;
    void getProducts()
      .then((items) => {
        if (cancelled) return;
        setFetchedProducts(items
          .filter((item) => (item.status ?? 'active') === 'active' && Number(item.id) > 0)
          .map((item) => ({ id: Number(item.id), name: item.name, specification: item.specification, sku: item.sku, supplier: item.supplier, images: (item.images ?? []) as SelectableSystemProduct['images'], purchasePrice: (item as { purchasePrice?: string | number | null }).purchasePrice ?? null })));
      })
      .catch(() => {
        if (!cancelled) setFetchedProducts([]);
      });
    return () => { cancelled = true; };
  }, [systemProductsProp]);

  const systemProducts = systemProductsProp ?? fetchedProducts;
  const systemProductById = useMemo(() => {
    const map = new Map<number, SelectableSystemProduct>();
    for (const item of systemProducts) map.set(Number(item.id), item);
    return map;
  }, [systemProducts]);

  const updateRow = (index: number, patch: Partial<ProductComponentInput>) => {
    onChange(value.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  };

  const addManualRow = () => {
    onChange([...value, { name: '', specification: '', quantityPerUnit: 1, systemProductId: null }]);
  };

  const addFromSystemProduct = (rawId: string) => {
    if (!rawId) return;
    const product = systemProductById.get(Number(rawId));
    if (!product) return;
    const numericId = Number(product.id);
    onChange([...value, {
      name: product.name,
      specification: product.specification ?? '',
      quantityPerUnit: 1,
      systemProductId: Number.isSafeInteger(numericId) && numericId > 0 ? numericId : null,
    }]);
  };

  return <section aria-label="套装组成" style={{ display: 'grid', gap: compact ? 6 : 8, padding: compact ? '8px 10px' : '10px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
      <span style={{ color: 'var(--color-text)', fontSize: 12.5, fontWeight: 650 }}>套装组成（组件备货）</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
<SystemProductComponentPicker
  products={systemProducts}
  disabled={disabled}
  onSelect={(product) => addFromSystemProduct(String(product.id))}
/>
        <button type="button" className="button button-secondary button-sm" disabled={disabled} onClick={addManualRow} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Plus size={13} />手动添加一行
        </button>
      </div>
    </div>
    <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11, lineHeight: 1.5 }}>
      套装里的电池、充电器、配件会按这里的清单自动展开到订单，按各自供应商备货；组件不重复计订单金额与成本。
    </p>
    {!value.length && fallbackHint && <div style={{ padding: '6px 8px', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)', color: 'var(--color-accent)', fontSize: 11, lineHeight: 1.5 }}>
      {fallbackHint}
    </div>}
    {value.length === 0 ? <div style={{ padding: '10px 12px', border: '1px dashed var(--color-border)', borderRadius: 'var(--radius-ui)', color: 'var(--color-text-muted)', fontSize: 12 }}>
      暂未配置套装组成（普通单品无需配置）
    </div> : <div style={{ display: 'grid', gap: 6 }}>
      {value.map((row, index) => {
        const linked = row.systemProductId != null ? systemProductById.get(Number(row.systemProductId)) : undefined;
        const linkedText = linked
          ? `关联：${linked.name}${linked.supplier ? ` · ${linked.supplier}` : ''}`
          : row.systemProductId != null ? `关联：系统产品 #${row.systemProductId}` : '';
        return <div key={index} style={{ display: 'grid', gap: 4, padding: compact ? '6px 7px' : '7px 8px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1.4fr) minmax(100px, 1fr) 96px auto', gap: 6, alignItems: 'center' }}>
            <input
              aria-label={`组件第 ${index + 1} 行品名`}
              required
              value={row.name}
              disabled={disabled}
              onChange={(event) => updateRow(index, { name: event.target.value })}
              placeholder={`组件品名（必填）${index === 0 ? ' *' : ''}`}
              style={inputStyle}
            />
            <input
              aria-label={`组件第 ${index + 1} 行规格`}
              value={row.specification ?? ''}
              disabled={disabled}
              onChange={(event) => updateRow(index, { specification: event.target.value })}
              placeholder="规格（可留空）"
              style={inputStyle}
            />
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--color-text-muted)', fontSize: 11 }} title="每套包含的组件数量">
              ×
              <input
                type="number"
                min={1}
                step={1}
                aria-label={`组件第 ${index + 1} 行每套数量`}
                value={row.quantityPerUnit}
                disabled={disabled}
                onChange={(event) => updateRow(index, { quantityPerUnit: Math.max(1, Math.trunc(Number(event.target.value) || 1)) })}
                onBlur={() => { if (!Number.isInteger(row.quantityPerUnit) || row.quantityPerUnit < 1) updateRow(index, { quantityPerUnit: 1 }); }}
                style={{ ...inputStyle, textAlign: 'right' }}
              />
            </label>
            <button
              type="button"
              className="icon-button danger"
              title="删除该组件"
              aria-label={`删除第 ${index + 1} 行组件`}
              disabled={disabled}
              onClick={() => onChange(value.filter((_, rowIndex) => rowIndex !== index))}
            ><Trash2 size={14} /></button>
          </div>
          {linkedText && <small style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{linkedText}</small>}
        </div>;
      })}
    </div>}
  </section>;
}


interface SystemProductComponentPickerProps {
  products: SelectableSystemProduct[];
  disabled?: boolean;
  onSelect: (product: SelectableSystemProduct) => void;
}

/** 可搜索的系统产品组件选择器：输入即匹配，上下键选择、回车添加，选中后清空搜索框可连续添加。 */
function SystemProductComponentPicker({ products, disabled = false, onSelect }: SystemProductComponentPickerProps) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [hoverPreview, setHoverPreview] = useState<{ url: string; name: string; left: number; top: number; size: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => filterSystemProductCandidates(products, query, 50), [products, query]);
  const active = Math.min(activeIndex, Math.max(0, matches.length - 1));

  useEffect(() => { setActiveIndex(0); }, [query]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) { setOpen(false); setHoverPreview(null); }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [open]);

  const choose = (item: SelectableSystemProduct) => {
    setHoverPreview(null);
    onSelect(item);
    setQuery('');
    setActiveIndex(0);
    setOpen(true);
    inputRef.current?.focus();
  };

  return <>
  <div ref={containerRef} style={{ position: 'relative', width: 300, maxWidth: '100%' }}>
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
      <Search size={13} style={{ position: 'absolute', left: 8, color: 'var(--color-text-muted)', pointerEvents: 'none' }} />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="搜索系统产品添加组件"
        aria-expanded={open}
        aria-autocomplete="list"
        value={query}
        onBlur={() => { setTimeout(() => setHoverPreview(null), 100); }}
        disabled={disabled || !products.length}
        placeholder={products.length ? '搜索品名 / SKU / 规格 / 供应商添加…' : '暂无可选在售系统产品'}
        onFocus={() => setOpen(true)}
        onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((index) => (matches.length ? (index + 1) % matches.length : 0));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((index) => (matches.length ? (index - 1 + matches.length) % matches.length : 0));
          } else if (event.key === 'Enter') {
            if (open && matches[active]) {
              event.preventDefault();
              choose(matches[active]);
            }
          } else if (event.key === 'Escape') {
            setOpen(false);
          }
        }}
        style={{ ...inputStyle, paddingLeft: 26, paddingRight: query ? 26 : 8 }}
      />
      {query && <button
        type="button"
        aria-label="清空搜索"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { setQuery(''); inputRef.current?.focus(); }}
        style={{ position: 'absolute', right: 4, border: 0, background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer', padding: 2, display: 'inline-flex' }}
      ><X size={13} /></button>}
    </div>
    {open && !disabled && products.length > 0 && <div
      onScroll={() => setHoverPreview(null)}
      role="listbox"
      aria-label="匹配的系统产品组件"
      style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 60, width: 360, maxWidth: '90vw', maxHeight: 280, overflowY: 'auto', background: 'var(--color-surface)', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}
    >
      {matches.map((item, index) => <div
        key={String(item.id)}
        role="option"
        aria-selected={index === active}
        onMouseDown={(event) => { event.preventDefault(); setHoverPreview(null); }}
        onMouseEnter={(event) => {
          const urls = productPreviewImageUrls(item);
          if (!urls) { setHoverPreview(null); return; }
          const rect = event.currentTarget.getBoundingClientRect();
          const size = Math.min(300, window.innerWidth - 24, window.innerHeight - 24);
          const gap = 12;
          const canPlaceRight = rect.right + gap + size <= window.innerWidth - gap;
          const left = canPlaceRight ? rect.right + gap : Math.max(gap, rect.left - size - gap);
          const top = Math.min(Math.max(gap, rect.top), window.innerHeight - size - gap);
          setHoverPreview({ url: urls.full, name: item.name, left, top, size });
        }}
        onMouseLeave={() => setHoverPreview(null)}
        onClick={() => { setHoverPreview(null); choose(item); }}
        style={{ padding: '6px 8px', cursor: 'pointer', borderBottom: '1px solid var(--color-border)', background: index === active ? 'var(--color-accent-soft)' : 'var(--color-surface)' }}
      >
        <div style={{ pointerEvents: 'none' }}><SystemProductOptionRow product={item} thumbSize={32} /></div>
      </div>)}
      {!matches.length && <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--color-text-muted)', textAlign: 'center' }}>没有匹配「{query}」的在售系统产品</div>}
    </div>}
  </div>
  {hoverPreview && createPortal(
    <div
      className="component-hover-preview"
      role="tooltip"
      style={{ position: 'fixed', left: hoverPreview.left, top: hoverPreview.top, width: hoverPreview.size, height: hoverPreview.size, zIndex: 9999, pointerEvents: 'none', display: 'flex', flexDirection: 'column', padding: 10, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)', boxShadow: '0 12px 32px rgba(0,0,0,.22)' }}
    >
      <img src={hoverPreview.url} alt={hoverPreview.name} style={{ flex: 1, minHeight: 0, width: '100%', objectFit: 'contain' }} />
      <div style={{ marginTop: 6, fontSize: 11, color: 'var(--color-text-secondary)', textAlign: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hoverPreview.name}</div>
    </div>,
    document.body,
  )}
  </>;
}

export default ProductComponentsEditor;


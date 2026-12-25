import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { getProducts } from '../api';
import type { ProductComponentInput } from '../../shared/product-components';

export interface ProductComponentsEditorProps {
  value: ProductComponentInput[];
  onChange: (next: ProductComponentInput[]) => void;
  systemProducts?: Array<{ id: number | string; name: string; specification?: string; sku?: string; supplier?: string }>;
  /** 若当前产品关联了系统产品且有系统产品组成，传入用于展示「未配置自有组成时，下单将沿用系统产品的组成」提示。 */
  fallbackHint?: string;
  disabled?: boolean;
  compact?: boolean;
}

interface SelectableSystemProduct {
  id: number | string;
  name: string;
  specification?: string;
  sku?: string;
  supplier?: string;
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
          .map((item) => ({ id: Number(item.id), name: item.name, specification: item.specification, sku: item.sku, supplier: item.supplier })));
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
        <select
          aria-label="从系统产品添加组件"
          value=""
          disabled={disabled || !systemProducts.length}
          onChange={(event) => { addFromSystemProduct(event.target.value); event.target.value = ''; }}
          style={{ ...inputStyle, width: 'auto', maxWidth: 260, color: 'var(--color-text-secondary)', cursor: systemProducts.length ? 'pointer' : 'default' }}
        >
          <option value="">{systemProducts.length ? '从系统产品添加组件…' : '暂无可选在售系统产品'}</option>
          {systemProducts.map((item) => <option key={String(item.id)} value={String(item.id)}>
            {item.name}{item.specification ? `（${item.specification}）` : ''}{item.sku ? ` · ${item.sku}` : ''}
          </option>)}
        </select>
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

export default ProductComponentsEditor;

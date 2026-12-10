import { useCallback, useEffect, useMemo, useState } from 'react';
import { Calculator, ChevronLeft, ChevronRight, ExternalLink, RefreshCw, Store } from 'lucide-react';
import {
  batchPlatform1688Price,
  getPlatform1688PriceSummary,
  listPlatform1688ProductPriceChanges,
  listPlatform1688Products,
  savePlatform1688ProductSettings,
  syncPlatform1688Products,
  type PlatformPriceChangeRow,
  type PlatformProductPriceSummary,
  type PlatformProductSkuRow,
} from '../api';
import type { ProductRecord } from '../components/ProductEditor';
import PriceCalculatorModal from '../components/PriceCalculatorModal';
import { planSpecFill, type PriceCalcFillValues } from '../../shared/platform-spec-fill';
import { thumbUrl } from '../image-urls';
import { listCacheKey, readListCache, writeListCache } from '../list-cache';
import { pageWindow, totalPages } from '../pagination';
import { formatDateTime } from '../../shared/formatters';
import Modal from '../components/Modal';
import SearchInput from '../components/SearchInput';

export interface PlatformProductsPageProps {
  systemProducts: ProductRecord[];
  onNotify?: (message: string, tone?: 'success' | 'error') => void;
}

const CACHE_KEY = listCacheKey({ scope: 'platform-1688-products' });
const PAGE_SIZE_OPTIONS = [20, 50, 100] as const;

function yuan(cents: number | null): string {
  return cents == null ? '—' : `¥${(cents / 100).toFixed(2)}`;
}

function priceInputValue(cents: number | null): string {
  return cents == null ? '' : (cents / 100).toFixed(2);
}

/** 把输入框里的元转成分；非法返回 null。 */
function parseYuan(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null;
  const cents = Math.round(Number(trimmed) * 100);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/**
 * 从粘贴内容里提取价格（元）：支持售价计算器复制的「… 138.12元（不含税运）」，
 * 也支持纯数字；提取不到返回 null，走浏览器默认粘贴。
 */
function pastePrice(text: string): string | null {
  const matched = text.match(/(\d+(?:\.\d{1,2})?)\s*元/) ?? text.trim().match(/^(\d+(?:\.\d{1,2})?)$/);
  return matched ? matched[1] : null;
}

function minPrice(skus: PlatformProductSkuRow[]): number | null {
  let min: number | null = null;
  for (const row of skus) {
    if (row.price_cents == null) continue;
    if (min == null || row.price_cents < min) min = row.price_cents;
  }
  return min;
}

function statusLabel(status: string): string {
  if (status === 'published') return '在售';
  if (status === 'member expired') return '会员过期';
  return status || '—';
}

/** 1688 商品管理：列表每个商品只显示最低价，点价格弹出该商品的规格改价弹窗。 */
export default function PlatformProductsPage({ systemProducts, onNotify }: PlatformProductsPageProps) {
  const [rows, setRows] = useState<PlatformProductSkuRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [onlyUnlinked, setOnlyUnlinked] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(20);
  const [openProductId, setOpenProductId] = useState<string | null>(null);

  const load = useCallback(async () => {
    // 首屏缓存：先渲染上次结果，后台拉新覆盖。
    const cached = readListCache<PlatformProductSkuRow[]>(CACHE_KEY);
    if (cached) {
      setRows(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    try {
      const fresh = await listPlatform1688Products();
      setRows(fresh);
      writeListCache(CACHE_KEY, fresh);
    } catch (error) {
      if (!cached) onNotify?.(error instanceof Error ? error.message : '读取 1688 商品失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => { void load(); }, [load]);

  const runSync = async () => {
    setSyncing(true);
    try {
      const result = await syncPlatform1688Products();
      onNotify?.(`商品同步完成：拉取 ${result.fetched} 条 SKU`, 'success');
      await load();
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '商品同步失败', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const filtered = useMemo(() => {
    const key = keyword.trim().toLowerCase();
    return rows.filter((row) => {
      if (onlyUnlinked && row.system_product_id != null) return false;
      if (!key) return true;
      return [row.title, row.specification, row.cargo_number, row.product_id, row.system_product_name ?? '']
        .some((value) => value.toLowerCase().includes(key));
    });
  }, [rows, keyword, onlyUnlinked]);

  /** 按商品分组，卡片顺序跟随列表（未关联优先、标题排序由服务端给出）。 */
  const groups = useMemo(() => {
    const map = new Map<string, PlatformProductSkuRow[]>();
    for (const row of filtered) {
      const list = map.get(row.product_id) ?? [];
      list.push(row);
      map.set(row.product_id, list);
    }
    return [...map.entries()];
  }, [filtered]);

  const unlinkedCount = rows.filter((row) => row.system_product_id == null).length;
  const pageCount = totalPages(groups.length, pageSize);
  const currentPage = Math.min(page, pageCount);
  const visibleGroups = groups.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const openGroup = openProductId ? rows.filter((row) => row.product_id === openProductId) : [];

  useEffect(() => { setPage(1); }, [keyword, onlyUnlinked, pageSize]);

  return <div className="page-shell platform-products-page">
    <div className="platform-page-head">
      <div className="platform-heading-copy">
        <span className="page-breadcrumb">产品 / 1688 商品</span>
        <strong className="page-title">1688 商品管理</strong>
        <span className="page-subtitle">每个商品只显示最低价，点价格打开规格改价弹窗；关联系统产品后可直接打开它的售价计算器算价</span>
      </div>
    </div>
    <div className="page-toolbar platform-toolbar">
      <SearchInput value={keyword} onChange={setKeyword} history resultCount={keyword.trim() ? groups.length : undefined} placeholder="搜标题 / 规格 / 商家编码" />
      <button className={`pp-filter-toggle${onlyUnlinked ? ' is-active' : ''}`} type="button" aria-pressed={onlyUnlinked} onClick={() => setOnlyUnlinked((current) => !current)}>
        只看未关联（{unlinkedCount}）
      </button>
      <span className="toolbar-count">{loading ? '加载中…' : `${groups.length} 个商品 · ${filtered.length} 条规格`}</span>
      <button className="button button-primary pp-sync-button" type="button" disabled={syncing} onClick={() => void runSync()}>
        <RefreshCw size={15} />{syncing ? '同步中…' : '同步 1688 商品'}
      </button>
    </div>

    {groups.length === 0 && !loading && <div className="table-panel pp-empty">
      <p>暂无商品。点「同步 1688 商品」拉取本店商品；需先在设置页填好 1688 凭据。</p>
    </div>}

    <div className="pp-grid">
      {visibleGroups.map(([productId, skus]) => {
        const head = skus[0];
        const image = head.main_image_url || (head.image_relative_path ? thumbUrl(head.image_relative_path) : head.image_url);
        const linked = head.system_product_id != null;
        const lowest = minPrice(skus);
        return <article className="pp-card" key={productId}>
          <button className="pp-card-image-button" type="button" title="调整该商品规格价" onClick={() => setOpenProductId(productId)}>
            {image
              ? <span className="pp-card-image"><img src={image} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" /></span>
              : <span className="pp-card-image pp-card-placeholder"><Store size={20} /></span>}
          </button>
          <a
            className="pp-card-title"
            href={`https://detail.1688.com/offer/${productId}.html`}
            target="_blank"
            rel="noreferrer"
            title={`在 1688 前台查看：${head.title || productId}`}
          >
            <span className="pp-card-title-text">{head.title || '（无标题）'}</span>
            <ExternalLink size={11} className="pp-card-title-icon" aria-hidden="true" />
          </a>
          <div className="pp-card-meta">
            <span className="pp-card-specs">{productId} · {skus.length} 规格</span>
            {linked
              ? <span className="badge badge-success" title={head.system_product_name ?? ''}>已关联</span>
              : <span className="badge badge-neutral">未关联</span>}
          </div>
          <button className="pp-price-button" type="button" onClick={() => setOpenProductId(productId)} title="点开调整各规格价格">
            <span className="pp-price-value">{lowest == null ? '设置价格' : yuan(lowest)}</span>
            <span className="pp-price-hint">{lowest == null ? '点开填写' : '起 · 改规格价'}</span>
          </button>
        </article>;
      })}
    </div>

    {groups.length > 0 && <div className="pp-pagination">
      <span className="pp-pagination-total">共 {groups.length} 个商品</span>
      <select className="toolbar-select pp-page-size" aria-label="每页数量" value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}>
        {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size}>每页 {size}</option>)}
      </select>
      {pageCount > 1 && <>
        <button className="icon-button" type="button" aria-label="上一页" disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}><ChevronLeft size={15} /></button>
        <span className="pp-pagination-pages">
          {pageWindow(currentPage, pageCount).map((item, index) => item === 'gap'
            ? <span key={`gap-${index}`} className="pp-pagination-gap">…</span>
            : <button key={item} type="button" className={`pp-page-button${item === currentPage ? ' is-current' : ''}`} onClick={() => setPage(item)}>{item}</button>)}
        </span>
        <button className="icon-button" type="button" aria-label="下一页" disabled={currentPage >= pageCount} onClick={() => setPage((value) => Math.min(pageCount, value + 1))}><ChevronRight size={15} /></button>
      </>}
    </div>}

    <PriceEditorModal
      open={openProductId != null}
      productId={openProductId ?? ''}
      group={openGroup}
      systemProducts={systemProducts}
      onClose={() => setOpenProductId(null)}
      onNotify={onNotify}
      onReload={load}
    />
  </div>;
}

interface PriceEditorModalProps {
  open: boolean;
  productId: string;
  group: PlatformProductSkuRow[];
  systemProducts: ProductRecord[];
  onClose: () => void;
  onNotify?: (message: string, tone?: 'success' | 'error') => void;
  onReload: () => Promise<void>;
}

type PriceMode = 'fixed' | 'percent' | 'share';

/**
 * 单商品规格改价弹窗：主机关联一次（商品级）；关联后可直接打开该产品的售价计算器，
 * 算好的价格复制后粘贴到对应规格的新价（粘贴时自动取「xx元」里的数字）。
 * 提交仍是「预览旧→新 → 确认」，只提交有变化的规格。
 */
function PriceEditorModal({ open, productId, group, systemProducts, onClose, onNotify, onReload }: PriceEditorModalProps) {
  const [inputs, setInputs] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [mode, setMode] = useState<PriceMode>('fixed');
  const [batchValue, setBatchValue] = useState('');
  const [note, setNote] = useState('');
  const [stage, setStage] = useState<'edit' | 'preview'>('edit');
  const [submitting, setSubmitting] = useState(false);
  const [summary, setSummary] = useState<PlatformProductPriceSummary | null>(null);
  const [history, setHistory] = useState<PlatformPriceChangeRow[]>([]);
  const [settings, setSettings] = useState<{ systemProductId: number | null }>({ systemProductId: null });
  const [savingSettings, setSavingSettings] = useState(false);
  const [calculatorOpen, setCalculatorOpen] = useState(false);

  const head = group[0];
  const tierLocked = (summary?.tierCount ?? 0) > 1;
  const linkedProduct = settings.systemProductId == null
    ? undefined
    : systemProducts.find((product) => Number(product.id) === settings.systemProductId);

  // 打开（或切换商品）时重置编辑状态，并按本地价初始化输入；商品级设置从行上带回。
  useEffect(() => {
    if (!open) {
      setCalculatorOpen(false);
      return;
    }
    setInputs(Object.fromEntries(group.map((row) => [row.id, priceInputValue(row.price_cents)])));
    setSelected(new Set());
    setMode('fixed');
    setBatchValue('');
    setNote('');
    setStage('edit');
    setSubmitting(false);
    setSettings({ systemProductId: group[0]?.system_product_id ?? null });
    setCalculatorOpen(false);
    // 只在换商品时初始化，避免列表刷新把正在编辑的输入冲掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, productId]);

  useEffect(() => {
    if (!open || !productId) return;
    let cancelled = false;
    setSummary(null);
    getPlatform1688PriceSummary(productId)
      .then((data) => { if (!cancelled) setSummary(data); })
      .catch(() => { if (!cancelled) setSummary({ ok: false, error: '读取报价失败', skus: [], minOrderQuantity: 1, tierCount: 0 }); });
    return () => { cancelled = true; };
  }, [open, productId]);

  const refreshHistory = useCallback(() => {
    if (!productId) return;
    listPlatform1688ProductPriceChanges(productId)
      .then(setHistory)
      .catch(() => setHistory([]));
  }, [productId]);

  useEffect(() => {
    if (!open) return;
    refreshHistory();
  }, [open, refreshHistory]);

  const specName = useMemo(() => new Map(group.map((row) => [row.spec_id, row.specification || '无规格'])), [group]);

  /** 已填且与当前价不同的行（提交与预览只认这些）。 */
  const changed = useMemo(() => group
    .map((row) => {
      const cents = parseYuan(inputs[row.id] ?? '');
      return cents != null && cents !== row.price_cents ? { row, newPriceCents: cents } : null;
    })
    .filter((item): item is { row: PlatformProductSkuRow; newPriceCents: number } => item != null), [group, inputs]);

  const invalidRows = useMemo(() => group.filter((row) => {
    const text = (inputs[row.id] ?? '').trim();
    if (!text) return false;
    return parseYuan(text) == null;
  }), [group, inputs]);

  const priceRange = useMemo(() => {
    const prices = group.map((row) => row.price_cents).filter((value): value is number => value != null);
    if (!prices.length) return { min: null as number | null, max: null as number | null };
    return { min: Math.min(...prices), max: Math.max(...prices) };
  }, [group]);

  const toggle = (id: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectableRows = useMemo(() => group.filter((row) => row.spec_id), [group]);
  const allSelected = selectableRows.length > 0 && selectableRows.every((row) => selected.has(row.id));

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(selectableRows.map((row) => row.id)));
  };

  const applyBatch = () => {
    const targets = group.filter((row) => selected.has(row.id) && row.spec_id);
    if (!targets.length) {
      onNotify?.('请先勾选要改价的规格', 'error');
      return;
    }
    const raw = batchValue.trim();
    const next: Record<number, string> = {};
    if (mode === 'fixed') {
      const cents = parseYuan(raw);
      if (cents == null) {
        onNotify?.('请输入统一新价（元，最多两位小数）', 'error');
        return;
      }
      for (const row of targets) next[row.id] = (cents / 100).toFixed(2);
    } else if (mode === 'percent') {
      const percent = Number(raw);
      if (!raw || !Number.isFinite(percent)) {
        onNotify?.('请输入调整百分比，如 10 或 -5', 'error');
        return;
      }
      for (const row of targets) {
        const base = row.price_cents ?? 0;
        const cents = Math.round(base * (1 + percent / 100));
        if (cents <= 0) {
          onNotify?.('计算后存在非正价格，请调整百分比', 'error');
          return;
        }
        next[row.id] = (cents / 100).toFixed(2);
      }
    } else {
      // 按总价比例分摊：按当前价占比分配，尾差给最后一行，保证合计正好等于输入总价。
      const totalCents = parseYuan(raw);
      if (totalCents == null) {
        onNotify?.('请输入这组规格的合计总价（元）', 'error');
        return;
      }
      const withPrice = targets.filter((row) => (row.price_cents ?? 0) > 0);
      if (withPrice.length !== targets.length) {
        onNotify?.('所选规格中有未设价格的，无法按比例分摊，请先单独填价', 'error');
        return;
      }
      const baseSum = withPrice.reduce((sum, row) => sum + (row.price_cents ?? 0), 0);
      let remaining = totalCents;
      withPrice.forEach((row, index) => {
        const cents = index === withPrice.length - 1
          ? remaining
          : Math.round((totalCents * (row.price_cents ?? 0)) / baseSum);
        remaining -= cents;
        next[row.id] = (cents / 100).toFixed(2);
      });
      if (Object.values(next).some((text) => parseYuan(text) == null)) {
        onNotify?.('分摊后存在非正价格，请调整总价', 'error');
        return;
      }
    }
    setInputs((current) => ({ ...current, ...next }));
  };

  const saveSettings = async (patch: { systemProductId?: number | null }) => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      await savePlatform1688ProductSettings(productId, patch);
      setSettings((current) => ({ ...current, ...patch }));
      await onReload();
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '保存商品设置失败', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const toPreview = () => {
    if (tierLocked) {
      onNotify?.('该商品为多阶梯报价，暂不支持在线改价，请到 1688 后台修改', 'error');
      return;
    }
    if (invalidRows.length) {
      onNotify?.('有规格的新价格式不正确（最多两位小数且大于 0）', 'error');
      return;
    }
    if (!changed.length) {
      onNotify?.('还没有任何价格变化，先填写新价', 'error');
      return;
    }
    setStage('preview');
  };

  const submit = async () => {
    if (!changed.length) return;
    const plan = changed.map((item) => ({ skuRowId: item.row.id, newPriceCents: item.newPriceCents }));
    setSubmitting(true);
    try {
      const result = await batchPlatform1688Price(plan, true, note);
      const failed = result.results.filter((item) => !item.success);
      const suffix = result.dryRun ? '（演练模式：未回写 1688 平台）' : '';
      onNotify?.(
        failed.length
          ? `改价完成：成功 ${result.results.length - failed.length}，失败 ${failed.length}（${failed[0].error}）批次 ${result.batchId}${suffix}`
          : `改价成功 ${result.results.length} 条，批次 ${result.batchId}${suffix}`,
        failed.length ? 'error' : 'success',
      );
      // 成功条目的输入同步成新价，失败的保留原输入方便重试。
      const succeeded = new Set(result.results.filter((item) => item.success).map((item) => item.skuRowId));
      setInputs((current) => {
        const next = { ...current };
        for (const item of plan) {
          if (succeeded.has(item.skuRowId)) next[item.skuRowId] = (item.newPriceCents / 100).toFixed(2);
        }
        return next;
      });
      setStage('edit');
      setNote('');
      await onReload();
      refreshHistory();
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '改价失败', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const linked = settings.systemProductId != null;

  /** 售价计算器「一键填充」：识别出的规格（裸机 / N节一电一充 / N节两电一充）按所选容量行填价，其余保持手填。 */
  const fillSpecsFromCalculator = (values: PriceCalcFillValues): string => {
    const targets = group.filter((row) => row.spec_id);
    const { fills, skipped } = planSpecFill(targets.map((row) => ({ id: row.id, specification: row.specification })), values);
    if (!fills.length) return '没有可填充的规格：只有 裸机 / N节一电一充 / N节两电一充 能自动填，带配件的请手填';
    setInputs((current) => {
      const next = { ...current };
      for (const item of fills) next[item.id] = item.price;
      return next;
    });
    return `已填充 ${fills.length} 个规格${skipped ? `；${skipped} 个识别不出或有配件，保持手填` : ''}`;
  };

  return <>
    <Modal
      open={open}
      title={head ? `规格价格 · ${head.title || productId}` : '规格价格'}
      onClose={() => { if (!submitting) onClose(); }}
      width={760}
      headerExtra={group.length ? <span className={`badge ${linked ? 'badge-success' : 'badge-neutral'}`} title={head?.system_product_name ?? ''}>{linked ? `已关联 ${head?.system_product_name ?? ''}` : '未关联主机'}</span> : null}
      footer={<div className="pp-modal-footer">
        {stage === 'edit'
          ? <>
            <span className="pp-footer-hint">{changed.length ? `将改 ${changed.length} 个规格` : '填写或套用新价后可预览'}</span>
            <button className="button button-secondary" type="button" onClick={onClose} disabled={submitting}>关闭</button>
            <button className="button button-primary" type="button" onClick={toPreview} disabled={submitting}>预览改价</button>
          </>
          : <>
            <span className="pp-footer-hint">{changed.length} 个规格 · 旧价会存入审计表</span>
            <button className="button button-secondary" type="button" onClick={() => setStage('edit')} disabled={submitting}>返回修改</button>
            <button className="button button-primary" type="button" onClick={() => void submit()} disabled={submitting}>{submitting ? '提交中…' : '确认改价'}</button>
          </>}
      </div>}
    >
      {stage === 'edit' && <div className="pp-editor">
        <div className="pp-summary">
          <div className="pp-summary-item"><span>最低价</span><strong>{yuan(priceRange.min)}</strong></div>
          <div className="pp-summary-item"><span>最高价</span><strong>{yuan(priceRange.max)}</strong></div>
          <div className="pp-summary-item"><span>起批量</span><strong>{summary?.ok ? summary.minOrderQuantity : '—'}</strong></div>
          <div className="pp-summary-item"><span>阶梯</span><strong>{summary ? `${summary.tierCount} 档` : '—'}</strong></div>
          <div className="pp-summary-item"><span>状态</span><strong>{statusLabel(head?.status ?? '')}</strong></div>
        </div>

        <div className="pp-settings-bar">
          <label className="pp-settings-field">
            <span>关联系统产品（主机）</span>
            <select
              className="toolbar-select"
              value={settings.systemProductId ?? ''}
              disabled={savingSettings || tierLocked}
              onChange={(event) => void saveSettings({ systemProductId: event.target.value ? Number(event.target.value) : null })}
              title="关联一次覆盖该商品全部规格；订单行会带出这台主机"
            >
              <option value="">未关联系统产品</option>
              {systemProducts.map((product) => (
                <option key={product.id} value={Number(product.id)}>{product.name}{product.sku ? `（${product.sku}）` : ''}</option>
              ))}
            </select>
          </label>
          <button
            className="button button-secondary pp-calculator-button"
            type="button"
            disabled={!linkedProduct}
            title={linkedProduct ? `打开「${linkedProduct.name}」的售价计算器` : '先关联系统产品，才能打开它的售价计算器'}
            onClick={() => setCalculatorOpen(true)}
          >
            <Calculator size={15} />售价计算器
          </button>
        </div>
        {!linked && <p className="pp-hint">关联主机后，订单行会自动带出这台主机进入备货，并可直接打开它的售价计算器算价。</p>}
        {linked && <p className="pp-hint">点「售价计算器」按成本算价；在计算器里选容量行点「一键填充」，会自动填 裸机 / N节一电一充 / N节两电一充 的规格，带配件的规格保持手填。</p>}

        {tierLocked && <p className="pp-warning">该商品为多阶梯报价（{summary?.tierCount} 档），在线整表替换会压平阶梯，暂不支持在这里改价，请到 1688 后台修改。</p>}
        {summary && !summary.ok && <p className="pp-hint">读取平台报价失败：{summary.error}。仍可编辑，提交时会再次校验。</p>}

        <div className="pp-batch-bar">
          <label className="pp-select-all">
            <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={tierLocked || selectableRows.length === 0} />
            全选（{selected.size}/{selectableRows.length}）
          </label>
          <select className="toolbar-select" value={mode} onChange={(event) => setMode(event.target.value as PriceMode)} disabled={tierLocked}>
            <option value="fixed">统一新价（元）</option>
            <option value="percent">按百分比调整</option>
            <option value="share">按总价分摊</option>
          </select>
          <input
            className="input pp-batch-input"
            inputMode="decimal"
            placeholder={mode === 'fixed' ? '新单价' : mode === 'percent' ? '如 10 或 -5' : '合计总价'}
            value={batchValue}
            onChange={(event) => setBatchValue(event.target.value)}
            disabled={tierLocked}
          />
          <button className="button button-secondary" type="button" onClick={applyBatch} disabled={tierLocked}>套用到已选</button>
        </div>

        <div className="pp-spec-list">
          {group.map((row) => {
            const text = inputs[row.id] ?? '';
            const cents = parseYuan(text);
            const invalid = text.trim() !== '' && cents == null;
            const isChanged = cents != null && cents !== row.price_cents;
            const noSpec = !row.spec_id;
            return <div key={row.id} className={`pp-spec-row${isChanged ? ' is-changed' : ''}${noSpec ? ' is-locked' : ''}`}>
              <input type="checkbox" className="pp-spec-check" checked={selected.has(row.id)} onChange={() => toggle(row.id)} disabled={tierLocked || noSpec} title="选择用于批量套用" />
              <div className="pp-spec-main">
                <span className="pp-spec-name" title={row.specification}>{row.specification || '无规格'}</span>
                <span className="pp-spec-code">
                  {row.cargo_number ? `编码 ${row.cargo_number}` : '无商家编码'}{noSpec ? ' · 无规格商品需到平台改价' : ''}
                </span>
              </div>
              <div className="pp-spec-price">
                <span className="pp-spec-price-label">当前</span>
                <strong>{yuan(row.price_cents)}</strong>
              </div>
              <div className={`pp-spec-input${invalid ? ' is-invalid' : ''}`}>
                <span className="pp-spec-price-label">新价</span>
                <input
                  className="input"
                  inputMode="decimal"
                  placeholder={row.price_cents == null ? '未设价' : priceInputValue(row.price_cents)}
                  value={text}
                  onChange={(event) => setInputs((current) => ({ ...current, [row.id]: event.target.value }))}
                  onPaste={(event) => {
                    const next = pastePrice(event.clipboardData.getData('text'));
                    if (next == null) return;
                    event.preventDefault();
                    setInputs((current) => ({ ...current, [row.id]: next }));
                  }}
                  disabled={tierLocked || noSpec}
                  aria-label={`${row.specification || '无规格'} 新价格（元）`}
                />
              </div>
            </div>;
          })}
        </div>

        <label className="pp-note-field">
          <span>调价原因（选填，仅记入审计）</span>
          <input className="input" value={note} onChange={(event) => setNote(event.target.value)} maxLength={200} placeholder="如：成本上涨 / 清库存 / 竞品降价" />
        </label>

        {history.length > 0 && <div className="pp-history">
          <strong className="pp-history-title">最近改价</strong>
          {history.slice(0, 5).map((item) => <div key={item.id} className="pp-history-row">
            <span className="pp-history-time">{formatDateTime(item.created_at)}</span>
            <span className="pp-history-spec" title={specName.get(item.spec_id) ?? item.spec_id}>{specName.get(item.spec_id) ?? item.spec_id ?? '—'}</span>
            <span className="pp-history-prices">{yuan(item.old_price_cents)} → {yuan(item.new_price_cents)}</span>
            <span className={`pp-history-status${item.status === 'success' ? ' is-ok' : ' is-failed'}`}>{item.status === 'success' ? '成功' : '失败'}</span>
            {item.note && <span className="pp-history-note" title={item.note}>{item.note}</span>}
          </div>)}
        </div>}
      </div>}

      {stage === 'preview' && <div className="pp-preview">
        <p className="pp-preview-hint">确认后将逐条回写 1688 平台售价；旧价会存入本地审计表可追溯。单条失败不影响其余。</p>
        <div className="pp-preview-list">
          {changed.map((item) => <div key={item.row.id} className="pp-preview-row">
            <span className="pp-preview-spec" title={`${item.row.specification}`}>{item.row.specification || '无规格'}</span>
            <span className="pp-preview-prices">{yuan(item.row.price_cents)} → <strong>{yuan(item.newPriceCents)}</strong></span>
          </div>)}
        </div>
        {note.trim() && <p className="pp-preview-note">调价原因：{note.trim()}</p>}
      </div>}
    </Modal>
    <PriceCalculatorModal
      open={open && calculatorOpen && linkedProduct != null}
      product={linkedProduct}
      onClose={() => setCalculatorOpen(false)}
      onFillSpecs={fillSpecsFromCalculator}
    />
  </>;
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, RefreshCw, Store } from 'lucide-react';
import {
  batchPlatform1688Price,
  getBatteryPriceMatrix,
  getChargerPrices,
  getPlatform1688PriceSummary,
  listPlatform1688ProductPriceChanges,
  listPlatform1688Products,
  savePlatform1688ProductSettings,
  syncPlatform1688Products,
  type PlatformPriceChangeRow,
  type PlatformProductPriceSummary,
  type PlatformProductSkuRow,
} from '../api';
import { batteryUnitPriceOf, type BatteryPriceMatrix } from '../../shared/battery-prices';
import type { AccessoryPrice } from '../../shared/accessory-prices';
import { thumbUrl } from '../image-urls';
import { listCacheKey, readListCache, writeListCache } from '../list-cache';
import { pageWindow, totalPages } from '../pagination';
import { formatDateTime } from '../../shared/formatters';
import Modal from '../components/Modal';
import SearchInput from '../components/SearchInput';

export interface PlatformProductsPageProps {
  systemProducts: Array<{ id: number; name: string; sku?: string }>;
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

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 节数解析：阿拉伯数字或「五 / 十 / 十五 / 二十 / 二十五」。 */
function parseChineseNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  const matched = text.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (matched) {
    const tens = matched[1] ? CN_NUM[matched[1]] : 1;
    const ones = matched[2] ? CN_NUM[matched[2]] : 0;
    return tens * 10 + ones;
  }
  if (text.length === 1 && CN_NUM[text]) return CN_NUM[text];
  return null;
}

interface ComboSpec {
  packCount: number;
  batteryCount: number;
  chargerCount: number;
}

/** 组合规格识别：如「裸机+5节两电一充」→ 5 节电池 ×2 + 1 个充电器。解析不出返回 null。 */
function parseComboSpec(spec: string): ComboSpec | null {
  const packMatch = spec.match(/(\d+|[一二两三四五六七八九十]+)\s*节/);
  const packCount = packMatch ? parseChineseNumber(packMatch[1]) : null;
  const batteryCount = /两电|2电|双电/.test(spec) ? 2 : /一电|1电|单电/.test(spec) ? 1 : 0;
  if (!packCount || !batteryCount) return null;
  const chargerCount = /两充|2充|双充/.test(spec) ? 2 : /一充|1充|单充/.test(spec) ? 1 : 0;
  return { packCount, batteryCount, chargerCount };
}

/** 规格的头部（第一个空格前的部分），用于把组合规格对到它的裸机基准行。 */
function specHead(spec: string): string {
  return spec.trim().split(/\s+/)[0] ?? '';
}

/** 组合规格的基准行：非组合行里头部是它前缀、且最长的那个（如「裸机+配件」优先于「裸机」）。 */
function findBaseRow(combo: PlatformProductSkuRow, rows: PlatformProductSkuRow[]): PlatformProductSkuRow | null {
  const comboHead = specHead(combo.specification);
  let best: PlatformProductSkuRow | null = null;
  let bestLength = -1;
  for (const row of rows) {
    if (row.id === combo.id) continue;
    if (parseComboSpec(row.specification)) continue;
    const head = specHead(row.specification);
    if (!head || !comboHead.startsWith(head)) continue;
    if (head.length > bestLength) {
      best = row;
      bestLength = head.length;
    }
  }
  if (best) return best;
  return rows.find((row) => /裸机/.test(row.specification) && !parseComboSpec(row.specification)) ?? null;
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
        <span className="page-subtitle">每个商品只显示最低价，点价格打开规格改价弹窗；关联主机后组合规格价按电池/充电器固定值推算</span>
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
  systemProducts: Array<{ id: number; name: string; sku?: string }>;
  onClose: () => void;
  onNotify?: (message: string, tone?: 'success' | 'error') => void;
  onReload: () => Promise<void>;
}

type PriceMode = 'fixed' | 'percent' | 'share';

/**
 * 单商品规格改价弹窗：主机只关联一次（商品级），组合规格价按「裸机价 + 电池价×电数 + 充电器价」固定值推算；
 * 推算不出的规格保留手动填价。提交仍是「预览旧→新 → 确认」，只提交有变化的规格。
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
  const [matrix, setMatrix] = useState<BatteryPriceMatrix | null>(null);
  const [chargers, setChargers] = useState<AccessoryPrice[]>([]);
  const [settings, setSettings] = useState<{ systemProductId: number | null; batteryCapacity: number; chargerId: string }>({ systemProductId: null, batteryCapacity: 0, chargerId: '' });
  const [savingSettings, setSavingSettings] = useState(false);

  const head = group[0];
  const tierLocked = (summary?.tierCount ?? 0) > 1;
  const charger = chargers.find((item) => item.id === settings.chargerId) ?? null;

  // 打开（或切换商品）时重置编辑状态，并按本地价初始化输入；商品级设置从行上带回。
  useEffect(() => {
    if (!open) return;
    setInputs(Object.fromEntries(group.map((row) => [row.id, priceInputValue(row.price_cents)])));
    setSelected(new Set());
    setMode('fixed');
    setBatchValue('');
    setNote('');
    setStage('edit');
    setSubmitting(false);
    setSettings({
      systemProductId: group[0]?.system_product_id ?? null,
      batteryCapacity: group[0]?.battery_capacity ?? 0,
      chargerId: group[0]?.charger_id ?? '',
    });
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

  // 电池矩阵与充电器价格：设置里维护的「固定值」，读缓存，打开弹窗时补拉。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    getBatteryPriceMatrix().then((data) => { if (!cancelled) setMatrix(data); }).catch(() => { if (!cancelled) setMatrix(null); });
    getChargerPrices().then((data) => { if (!cancelled) setChargers(data); }).catch(() => { if (!cancelled) setChargers([]); });
    return () => { cancelled = true; };
  }, [open]);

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

  /** 每个组合规格的基准行（主机价来源）。 */
  const baseRowOf = useMemo(() => {
    const map = new Map<number, PlatformProductSkuRow | null>();
    for (const row of group) {
      map.set(row.id, parseComboSpec(row.specification) ? findBaseRow(row, group) : null);
    }
    return map;
  }, [group]);

  const baseIds = useMemo(() => {
    const ids = new Set<number>();
    for (const base of baseRowOf.values()) {
      if (base) ids.add(base.id);
    }
    return ids;
  }, [baseRowOf]);

  /** 组合规格按固定值推算出的价格；推算不出的行不在表里（保留手动输入）。 */
  const comboComputed = useMemo(() => {
    const map = new Map<number, { cents: number; label: string }>();
    if (!matrix || !settings.batteryCapacity) return map;
    for (const row of group) {
      const combo = parseComboSpec(row.specification);
      if (!combo) continue;
      const base = baseRowOf.get(row.id);
      if (!base) continue;
      const baseCents = parseYuan(inputs[base.id] ?? '') ?? base.price_cents;
      if (baseCents == null) continue;
      const unit = batteryUnitPriceOf(matrix, settings.batteryCapacity, combo.packCount);
      if (unit == null) continue;
      if (combo.chargerCount > 0 && !charger) continue;
      const unitCents = Math.round(unit * 100);
      const chargerCents = charger ? Math.round(charger.price * 100) : 0;
      const cents = baseCents + unitCents * combo.batteryCount + chargerCents * combo.chargerCount;
      if (cents <= 0) continue;
      const parts = [`主机 ${yuan(baseCents)}`, `${combo.packCount}节${settings.batteryCapacity}电池 ${yuan(unitCents)}×${combo.batteryCount}`];
      if (combo.chargerCount > 0) parts.push(`充电器 ${yuan(chargerCents)}×${combo.chargerCount}`);
      map.set(row.id, { cents, label: parts.join(' + ') });
    }
    return map;
  }, [group, inputs, matrix, charger, settings.batteryCapacity, baseRowOf]);

  /** 已填且与当前价不同的行（提交与预览只认这些；组合行按推算值）。 */
  const changed = useMemo(() => group
    .map((row) => {
      const auto = comboComputed.get(row.id);
      if (auto) return auto.cents !== row.price_cents ? { row, newPriceCents: auto.cents } : null;
      const cents = parseYuan(inputs[row.id] ?? '');
      return cents != null && cents !== row.price_cents ? { row, newPriceCents: cents } : null;
    })
    .filter((item): item is { row: PlatformProductSkuRow; newPriceCents: number } => item != null), [group, inputs, comboComputed]);

  const invalidRows = useMemo(() => group.filter((row) => {
    if (comboComputed.has(row.id)) return false;
    const text = (inputs[row.id] ?? '').trim();
    if (!text) return false;
    return parseYuan(text) == null;
  }), [group, inputs, comboComputed]);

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

  const manualRows = group.filter((row) => row.spec_id && !comboComputed.has(row.id));
  const allSelectable = manualRows;
  const allSelected = allSelectable.length > 0 && allSelectable.every((row) => selected.has(row.id));

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(allSelectable.map((row) => row.id)));
  };

  const applyBatch = () => {
    const targets = group.filter((row) => selected.has(row.id) && row.spec_id && !comboComputed.has(row.id));
    if (!targets.length) {
      onNotify?.('请先勾选要改价的规格（组合规格按固定值自动推算，不参与批量套用）', 'error');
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

  const saveSettings = async (patch: { systemProductId?: number | null; batteryCapacity?: number; chargerId?: string }) => {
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
      onNotify?.('还没有任何价格变化，先填写主机价或套用新价', 'error');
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
  const capacityOptions = matrix?.capacities ?? [];
  const formulaReady = Boolean(matrix) && settings.batteryCapacity > 0 && (charger != null || !group.some((row) => (parseComboSpec(row.specification)?.chargerCount ?? 0) > 0));
  /** 商品里有没有可识别的裸机基准行：没有的话组合规格只能手填。 */
  const hasBareBase = group.some((row) => !parseComboSpec(row.specification) && /裸机/.test(specHead(row.specification)));

  return <Modal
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
              <option key={product.id} value={product.id}>{product.name}{product.sku ? `（${product.sku}）` : ''}</option>
            ))}
          </select>
        </label>
        <label className="pp-settings-field">
          <span>电池容量（固定值）</span>
          <select
            className="toolbar-select"
            value={settings.batteryCapacity || ''}
            disabled={savingSettings || tierLocked}
            onChange={(event) => void saveSettings({ batteryCapacity: event.target.value ? Number(event.target.value) : 0 })}
            title="组合规格按「电池矩阵(容量×节数) + 充电器价格」推算"
          >
            <option value="">未选择</option>
            {capacityOptions.map((capacity) => <option key={capacity} value={capacity}>{capacity} mAh</option>)}
          </select>
        </label>
        <label className="pp-settings-field">
          <span>充电器（固定值）</span>
          <select
            className="toolbar-select"
            value={settings.chargerId}
            disabled={savingSettings || tierLocked}
            onChange={(event) => void saveSettings({ chargerId: event.target.value })}
            title="组合规格里的「一充」按这个充电器价格计入"
          >
            <option value="">未选择</option>
            {chargers.map((item) => <option key={item.id} value={item.id}>{item.name}（{yuan(Math.round(item.price * 100))}）</option>)}
          </select>
        </label>
      </div>
      {!linked && <p className="pp-hint">关联主机后，订单行会自动带出这台主机进入备货{hasBareBase ? '；组合规格价按电池/充电器固定值推算' : '。'}。</p>}
      {linked && !hasBareBase && <p className="pp-hint">该商品没有可识别的裸机规格，组合规格价请手动填写；主机关联仍用于订单备货。</p>}
      {linked && hasBareBase && !formulaReady && <p className="pp-hint">选好电池容量和充电器后，组合规格（如「裸机+5节两电一充」）会自动按固定值推算价格；推算不出的规格仍可手动填价。</p>}

      {tierLocked && <p className="pp-warning">该商品为多阶梯报价（{summary?.tierCount} 档），在线整表替换会压平阶梯，暂不支持在这里改价，请到 1688 后台修改。</p>}
      {summary && !summary.ok && <p className="pp-hint">读取平台报价失败：{summary.error}。仍可编辑，提交时会再次校验。</p>}

      <div className="pp-batch-bar">
        <label className="pp-select-all">
          <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={tierLocked || allSelectable.length === 0} />
          全选（{selected.size}/{allSelectable.length}）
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
          const auto = comboComputed.get(row.id);
          const text = auto ? (auto.cents / 100).toFixed(2) : inputs[row.id] ?? '';
          const cents = parseYuan(text);
          const invalid = !auto && text.trim() !== '' && cents == null;
          const isChanged = cents != null && cents !== row.price_cents;
          const noSpec = !row.spec_id;
          const isBase = baseIds.has(row.id);
          return <div key={row.id} className={`pp-spec-row${isChanged ? ' is-changed' : ''}${noSpec ? ' is-locked' : ''}`}>
            <input type="checkbox" className="pp-spec-check" checked={selected.has(row.id)} onChange={() => toggle(row.id)} disabled={tierLocked || noSpec || Boolean(auto)} title={auto ? '组合规格按固定值自动推算' : '选择用于批量套用'} />
            <div className="pp-spec-main">
              <span className="pp-spec-name" title={row.specification}>
                {row.specification || '无规格'}
                {isBase && <em className="pp-spec-tag">主机</em>}
                {auto && <em className="pp-spec-tag is-auto">自动</em>}
              </span>
              <span className="pp-spec-code" title={auto?.label}>
                {auto ? auto.label : row.cargo_number ? `编码 ${row.cargo_number}` : '无商家编码'}{noSpec ? ' · 无规格商品需到平台改价' : ''}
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
                disabled={tierLocked || noSpec || Boolean(auto)}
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
  </Modal>;
}

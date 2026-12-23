import { Calculator, ImagePlus, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { dateInputValue, dateOnlyValue } from '../../../shared/date-input';
import { LOGISTICS_METHOD_LABELS, LOGISTICS_METHOD_OPTIONS, normalizeLogisticsMethod, type LogisticsMethod } from '../../../shared/logistics-method';
import {
  emptyQuickCostLine,
  quickCostLineFromOrderItem,
  quickCostLineToItemCosts,
  quickCostLineTotals,
  quickCostSheetTotals,
  type QuickCostLine,
  type QuickCostSheet,
} from '../../../shared/quick-order-cost';
import { useIsNarrow } from '../../use-is-narrow';
import Modal from '../Modal';
import NumberField from '../NumberField';
import type { OrderContractDraft, OrderDraft, OrderItemDraft } from '../OrderForm';
import OrderAttachmentField from './OrderAttachmentField';

export interface QuickOrderFormProps {
  open: boolean;
  order?: OrderDraft;
  onSubmit: (draft: OrderDraft) => Promise<boolean> | boolean;
  onClose: () => void;
  onNotify?: (message: string, kind?: 'success' | 'info' | 'error') => void;
}

const controlStyle = { width: '100%', minWidth: 0, border: '1px solid var(--control-border)', borderRadius: 'var(--radius-control)', padding: '7px 9px', color: 'var(--color-text)', background: 'var(--control-bg)', font: 'inherit', fontSize: 'var(--text-xs)' };
const labelStyle = { display: 'grid', gap: 'var(--space-2)', color: 'var(--color-text-secondary)', fontSize: 'var(--text-xs)' };
const miniLabelStyle = { display: 'grid', gap: 3, color: 'var(--color-text-secondary)', fontSize: 11, minWidth: 0 };

function money(cents: number | null | undefined): string {
  return `¥ ${((cents ?? 0) / 100).toFixed(2)}`;
}

function centsFromInput(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : null;
}

/** 金额输入：允许空值和输入中间态，失焦后规范化；空值表示未填（成本待补）。 */
function MoneyField({ value, onChange, ariaLabel, placeholder = '0.00' }: {
  value: number | null | undefined;
  onChange: (cents: number | null) => void;
  ariaLabel: string;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const display = draft ?? (value == null ? '' : (value / 100).toFixed(2));
  return <input
    type="text"
    inputMode="decimal"
    aria-label={ariaLabel}
    value={display}
    placeholder={placeholder}
    onChange={(event) => {
      const next = event.target.value;
      if (next !== '' && !/^\d*(?:\.\d{0,2})?$/.test(next)) return;
      setDraft(next);
      onChange(centsFromInput(next));
    }}
    onBlur={() => setDraft(null)}
    style={controlStyle}
  />;
}

function CostGroup({ title, children }: { title: string; children: ReactNode }) {
  return <div style={{ display: 'grid', gap: 6, padding: '7px 8px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
    <strong style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>{title}</strong>
    {children}
  </div>;
}

function CostTotal({ label, cents }: { label: string; cents: number }) {
  return <span style={{ display: 'flex', justifyContent: 'space-between', gap: 6, color: 'var(--color-text-muted)', fontSize: 11 }}>
    <span>{label}</span><strong style={{ color: 'var(--color-accent)' }}>{money(cents)}</strong>
  </span>;
}

function hasAnyCost(line: QuickCostLine): boolean {
  return [
    line.bareUnitCents,
    line.batteryUnitCents,
    line.chargerUnitCents,
    line.accessoryUnitCents,
    line.boxUnitCents,
    line.expressBagTotalCents,
    line.labelManualTotalCents,
  ].some((value) => value != null);
}

function initialLines(order?: OrderDraft): QuickCostLine[] {
  const source = order?.quickCost?.lines.length
    ? order.quickCost.lines
    : order?.items?.length
      ? order.items.map((item) => quickCostLineFromOrderItem(item, item.id))
      : [emptyQuickCostLine(`quick-line-${Date.now()}`)];
  // 行图片以产品行为准（quick_cost 老数据里没有这个字段）。
  return source.map((line, index) => ({
    ...line,
    imageRelativePath: line.imageRelativePath ?? order?.items?.[index]?.imageRelativePath ?? null,
  }));
}

/** 产品行小图：粘贴（Ctrl+V）或点击上传，已保存的显示缩略图并可移除。 */
function LineImageBox({ line, pending, onPick, onClear }: {
  line: QuickCostLine;
  pending?: File;
  onPick: (file: File) => void;
  onClear: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [previewUrl, setPreviewUrl] = useState<string>();
  useEffect(() => {
    if (!pending) return undefined;
    const url = URL.createObjectURL(pending);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pending]);
  const savedUrl = line.imageRelativePath ? `/files/${line.imageRelativePath}` : '';
  const display = previewUrl ?? savedUrl;
  const pickFromClipboard = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const file = Array.from(event.clipboardData.files).find((entry) => entry.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    onPick(file);
  };
  return <div
    className={`quick-line-image${display ? ' has-image' : ''}`}
    tabIndex={0}
    role="button"
    aria-label="粘贴或上传产品图"
    title={display ? '点击更换产品图（也可 Ctrl+V 粘贴）' : '粘贴（Ctrl+V）或点击上传产品图'}
    onPaste={pickFromClipboard}
    onClick={() => inputRef.current?.click()}
    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inputRef.current?.click(); } }}
  >
    {display ? <img src={display} alt="" /> : <ImagePlus size={16} />}
    <input ref={inputRef} type="file" accept="image/*" hidden onChange={(event) => {
      const file = event.target.files?.[0];
      if (file) onPick(file);
      event.target.value = '';
    }} />
    {display && <button type="button" className="quick-line-image-clear" aria-label="移除产品图" title="移除产品图" onClick={(event) => { event.stopPropagation(); onClear(); }}><X size={11} /></button>}
  </div>;
}

export default function QuickOrderForm({ open, order, onSubmit, onClose, onNotify }: QuickOrderFormProps) {
  const narrow = useIsNarrow();
  const [orderNo, setOrderNo] = useState(() => order?.orderNo ?? '');
  const [orderedAt, setOrderedAt] = useState(() => dateOnlyValue(order?.orderedAt ?? dateInputValue()));
  const [logisticsMethod, setLogisticsMethod] = useState<LogisticsMethod>(() => normalizeLogisticsMethod(order?.logisticsMethod, 'courier'));
  const [payeeName, setPayeeName] = useState(() => order?.quickCost?.payeeName ?? '');
  const [lines, setLines] = useState<QuickCostLine[]>(() => initialLines(order));
  // 每行待上传的产品图与已清空的旧图（保存订单后由 App 统一补传/删除）。
  const [pendingImages, setPendingImages] = useState<Record<string, File>>({});
  const [clearedImages, setClearedImages] = useState<Set<string>>(() => new Set());
  const [shippingCents, setShippingCents] = useState<number | null>(order?.logisticsCostCents ?? null);
  const [platformFeeCents, setPlatformFeeCents] = useState<number | null>(order?.quickCost?.platformFeeCents ?? null);
  const [receivedInput, setReceivedInput] = useState('');
  const [contracts, setContracts] = useState<OrderContractDraft[]>(() => order?.contracts ?? []);
  const [deletedContractIds, setDeletedContractIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const sheet = useMemo<QuickCostSheet>(() => ({
    version: 1,
    lines,
    platformFeeCents,
    payeeName: payeeName.trim(),
  }), [lines, platformFeeCents, payeeName]);
  const sheetTotals = useMemo(() => quickCostSheetTotals(sheet), [sheet]);
  const totalCostCents = sheetTotals.totalCostCents + Math.max(0, shippingCents ?? 0);
  const receivedCents = Math.max(0, Math.round(Number(receivedInput || 0) * 100));
  const amountCents = order ? Math.max(0, Math.round(Number(order.amount || 0) * 100)) : receivedCents;
  const profitCents = amountCents - totalCostCents;
  const orderCostConfirmed = lines.length > 0 && lines.every(hasAnyCost);

  const updateLine = (id: string, patch: Partial<QuickCostLine>) => {
    setLines((current) => current.map((line) => {
      if (line.id !== id) return line;
      const next = { ...line, ...patch };
      next.quantity = Math.max(1, Math.trunc(next.quantity));
      next.batteryCount = Math.max(0, Math.trunc(next.batteryCount));
      next.chargerCount = Math.max(0, Math.trunc(next.chargerCount));
      return next;
    }));
  };

  const addLine = () => setLines((current) => [...current, emptyQuickCostLine(`quick-line-${Date.now()}-${current.length}`)]);

  const pickLineImage = (lineId: string, file: File) => {
    setPendingImages((current) => ({ ...current, [lineId]: file }));
    setClearedImages((current) => {
      if (!current.has(lineId)) return current;
      const next = new Set(current);
      next.delete(lineId);
      return next;
    });
  };

  /** 移除行图片：刚贴还没上传的直接丢弃；已保存的标记待删除（保存成功后调接口清文件）。 */
  const clearLineImage = (line: QuickCostLine) => {
    setPendingImages((current) => {
      if (!current[line.id]) return current;
      const next = { ...current };
      delete next[line.id];
      return next;
    });
    if (line.imageRelativePath) {
      setLines((current) => current.map((entry) => entry.id === line.id ? { ...entry, imageRelativePath: null } : entry));
      setClearedImages((current) => new Set(current).add(line.id));
    }
  };

  const buildDraft = (): OrderDraft => {
    const items: OrderItemDraft[] = lines.map((line) => {
      const costs = quickCostLineToItemCosts(line);
      const quantity = Math.max(1, Math.trunc(line.quantity));
      return {
        id: line.id,
        customerProductId: null,
        name: line.name.trim(),
        sku: '',
        specification: '',
        quantity,
        packSize: 1,
        boxes: quantity,
        unitPriceCents: 0,
        amountCents: 0,
        freightPerBoxCents: 0,
        // 只把已保存的路径带回；待上传/已清空的行保持 undefined，避免更新时提前丢旧图。
        imageRelativePath: line.imageRelativePath ?? undefined,
        ownImageRelativePath: line.imageRelativePath ?? null,
        pendingImageFile: pendingImages[line.id] ?? null,
        imageCleared: clearedImages.has(line.id),
        machineCostCents: costs.machineCostCents,
        batteryCostCents: costs.batteryCostCents,
        batteryCount: costs.batteryCount,
        chargerCostCents: costs.chargerCostCents,
        packagingCostCents: costs.packagingCostCents,
        accessoryCostCents: costs.accessoryCostCents,
        otherCostCents: null,
        costConfirmed: hasAnyCost(line),
        remark: '',
        labelRequirement: '',
        isAccessory: false,
      };
    });
    const noteParts: string[] = [];
    const expressBagTotal = lines.reduce((sum, line) => sum + quickCostLineTotals(line).expressBagTotalCents, 0);
    if (expressBagTotal > 0) noteParts.push(`快递袋 ${money(expressBagTotal)}`);
    if ((platformFeeCents ?? 0) > 0) noteParts.push(`平台佣金 ${money(platformFeeCents)}`);
    return {
      ...(order ?? {}),
      id: order?.id,
      orderNo: orderNo.trim(),
      orderNoAuto: false,
      orderedAt,
      customerId: null,
      customerName: '',
      recipientName: '',
      recipientInfo: '',
      trackingNo: '',
      remark: '',
      channel: 'online',
      quickOrder: true,
      quickCost: sheet,
      logisticsMethod,
      settlementType: 'personal',
      personalInvoice: false,
      companyId: null,
      companyName: '',
      paymentPolicy: 'before_ship',
      depositPercent: 0,
      creditDays: 0,
      amount: (amountCents / 100).toFixed(2),
      shippingCents: 0,
      logisticsCostCents: shippingCents,
      labelCostCents: sheetTotals.labelCostCents,
      otherCostCents: sheetTotals.otherCostCents,
      otherCostNote: noteParts.length ? `快速单：${noteParts.join('；')}` : '',
      costConfirmed: orderCostConfirmed,
      paymentNote: order?.paymentNote ?? '',
      paymentProofs: [],
      orderDetail: order?.orderDetail ?? '',
      orderDetailImages: order?.orderDetailImages ?? [],
      contracts,
      deletedContractIds,
      labels: [],
      status: order?.status ?? 'shipped',
      initialReceivedCents: order ? undefined : (amountCents > 0 ? amountCents : undefined),
      items,
    };
  };

  const submit = async () => {
    if (saving) return;
    if (!orderNo.trim()) return setError('请填写 1688 订单号');
    if (!lines.length) return setError('请至少添加一行产品');
    if (lines.some((line) => !line.name.trim() || line.quantity < 1)) return setError('请填写销售明细和数量');
    setError('');
    setSaving(true);
    try {
      await onSubmit(buildDraft());
    } finally {
      setSaving(false);
    }
  };

  return <Modal open={open} title={order ? `编辑快速单 · ${order.orderNo}` : '快速建单'} onClose={onClose} width={1040}>
    <div style={{ display: 'grid', gap: 12 }}>
      {error && <div role="alert" style={{ padding: '9px 11px', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', fontSize: 12 }}>{error}</div>}

      <section style={{ display: 'grid', gridTemplateColumns: narrow ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))', gap: 9 }}>
        <label style={labelStyle}>时间<input aria-label="时间" type="date" value={orderedAt} onChange={(event) => setOrderedAt(event.target.value)} style={controlStyle} /></label>
        <label style={labelStyle}>1688订单号<input aria-label="1688订单号" value={orderNo} onChange={(event) => setOrderNo(event.target.value)} placeholder="填写平台订单编号" style={controlStyle} /></label>
        <label style={labelStyle}>发货渠道<select aria-label="发货渠道" value={logisticsMethod} onChange={(event) => setLogisticsMethod(normalizeLogisticsMethod(event.target.value))} style={controlStyle}>
          {LOGISTICS_METHOD_OPTIONS.map((method) => <option key={method} value={method}>{LOGISTICS_METHOD_LABELS[method]}</option>)}
        </select></label>
        <label style={labelStyle}>收款人<input aria-label="收款人" value={payeeName} disabled={Boolean(order)} onChange={(event) => setPayeeName(event.target.value)} placeholder={order ? '编辑时请在财务流水调整' : '选填'} style={controlStyle} /></label>
      </section>

      <section style={{ display: 'grid', gap: 8, padding: '9px 11px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13 }}>销售明细与成本</strong>
          <button type="button" onClick={addLine} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: 0, color: 'var(--color-accent)', background: 'transparent', cursor: 'pointer', fontSize: 12 }}><Plus size={14} />添加一行</button>
        </div>
        <div style={{ display: 'grid', gap: 9 }}>{lines.map((line) => {
          const totals = quickCostLineTotals(line);
          return <div key={line.id} style={{ display: 'grid', gap: 8, padding: '9px 10px', border: '1px solid var(--tone-border-soft)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
              <LineImageBox
                line={line}
                pending={pendingImages[line.id]}
                onPick={(file) => pickLineImage(line.id, file)}
                onClear={() => clearLineImage(line)}
              />
              <label style={{ ...labelStyle, flex: 1 }}>销售明细<input aria-label="销售明细" value={line.name} onChange={(event) => updateLine(line.id, { name: event.target.value })} placeholder="产品名称、规格、颜色等" style={controlStyle} /></label>
              <label style={{ ...labelStyle, width: 84 }}>数量<NumberField min={1} integer ariaLabel="数量" value={line.quantity} onChange={(next) => updateLine(line.id, { quantity: next })} style={controlStyle} /></label>
              <button type="button" title="删除产品" aria-label="删除产品" onClick={() => setLines((current) => current.length > 1 ? current.filter((entry) => entry.id !== line.id) : current)} style={{ display: 'inline-flex', border: 0, background: 'transparent', color: 'var(--color-danger)', cursor: 'pointer', padding: '7px 2px' }}><Trash2 size={15} /></button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: narrow ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
              <CostGroup title="裸机成本">
                <label style={miniLabelStyle}>单价（元）<MoneyField ariaLabel="裸机成本单价" value={line.bareUnitCents} onChange={(cents) => updateLine(line.id, { bareUnitCents: cents })} /></label>
                <CostTotal label="总价" cents={totals.bareTotalCents} />
              </CostGroup>
              <CostGroup title="电池">
                <label style={miniLabelStyle}>单价（元）<MoneyField ariaLabel="电池单价" value={line.batteryUnitCents} onChange={(cents) => updateLine(line.id, { batteryUnitCents: cents })} /></label>
                <label style={miniLabelStyle}>数量<NumberField min={0} integer ariaLabel="电池数量" value={line.batteryCount} onChange={(next) => updateLine(line.id, { batteryCount: next })} style={controlStyle} /></label>
                <CostTotal label="总价" cents={totals.batteryTotalCents} />
              </CostGroup>
              <CostGroup title="充电器">
                <label style={miniLabelStyle}>单价（元）<MoneyField ariaLabel="充电器单价" value={line.chargerUnitCents} onChange={(cents) => updateLine(line.id, { chargerUnitCents: cents })} /></label>
                <label style={miniLabelStyle}>数量<NumberField min={0} integer ariaLabel="充电器数量" value={line.chargerCount} onChange={(next) => updateLine(line.id, { chargerCount: next })} style={controlStyle} /></label>
                <CostTotal label="总价" cents={totals.chargerTotalCents} />
              </CostGroup>
              <CostGroup title="配件">
                <label style={miniLabelStyle}>单价（元）<MoneyField ariaLabel="配件单价" value={line.accessoryUnitCents} onChange={(cents) => updateLine(line.id, { accessoryUnitCents: cents })} /></label>
                <CostTotal label="总价（×数量）" cents={totals.accessoryTotalCents} />
              </CostGroup>
              <CostGroup title="产品纸盒外箱">
                <label style={miniLabelStyle}>单价（元）<MoneyField ariaLabel="产品纸盒外箱单价" value={line.boxUnitCents} onChange={(cents) => updateLine(line.id, { boxUnitCents: cents })} /></label>
                <CostTotal label="总价（×数量）" cents={totals.boxTotalCents} />
              </CostGroup>
              <CostGroup title="其他（整行总额）">
                <label style={miniLabelStyle}>产品快递袋<MoneyField ariaLabel="产品快递袋" value={line.expressBagTotalCents} onChange={(cents) => updateLine(line.id, { expressBagTotalCents: cents })} /></label>
                <label style={miniLabelStyle}>标贴/说明书<MoneyField ariaLabel="产品标贴说明书" value={line.labelManualTotalCents} onChange={(cents) => updateLine(line.id, { labelManualTotalCents: cents })} /></label>
              </CostGroup>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 }}>
              <span style={{ color: hasAnyCost(line) ? 'var(--color-text-muted)' : 'var(--color-warning-text)', fontSize: 11 }}>{hasAnyCost(line) ? '本行成本已记录' : '本行成本待补，未填项按 0 计入'}</span>
              <strong style={{ color: 'var(--color-accent)', fontSize: 12 }}>行总成本 {money(totals.lineTotalCents)}</strong>
            </div>
          </div>;
        })}</div>
      </section>

      <section style={{ display: 'grid', gap: 9, padding: '9px 11px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)' }}>
        <div style={{ display: 'grid', gridTemplateColumns: narrow ? 'repeat(2, minmax(0, 1fr))' : 'repeat(5, minmax(0, 1fr))', gap: 9 }}>
          <label style={labelStyle}>发货运费（元）<MoneyField ariaLabel="发货运费" value={shippingCents} onChange={setShippingCents} placeholder="实际快递费" /></label>
          <label style={labelStyle}>平台佣金（元）<MoneyField ariaLabel="平台佣金" value={platformFeeCents} onChange={setPlatformFeeCents} placeholder="整单佣金" /></label>
          <span style={labelStyle}>总成本<strong style={{ color: 'var(--color-accent)', fontSize: 14 }}>{money(totalCostCents)}</strong><small style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>行成本 {money(sheetTotals.itemCostCents + sheetTotals.labelCostCents + (sheetTotals.otherCostCents - sheetTotals.platformFeeCents))} + 运费 {money(shippingCents)} + 佣金 {money(platformFeeCents)}</small></span>
          {order ? <span style={labelStyle}>收款金额<strong style={{ fontSize: 14 }}>{money(order.financeSummary?.receivedCents ?? amountCents)}</strong><small style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>订单金额 {money(amountCents)}，调整请到财务流水</small></span> : <label style={labelStyle}>收款金额（元）<MoneyField ariaLabel="收款金额" value={receivedCents} onChange={(cents) => setReceivedInput(((cents ?? 0) / 100).toFixed(2))} /><small style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>作为订单应收并直接入账</small></label>}
          <span style={labelStyle}>产生利润<strong style={{ color: profitCents < 0 ? 'var(--color-danger)' : 'var(--color-success)', fontSize: 14 }}>{money(profitCents)}</strong><small style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>收款 - 总成本</small></span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>快递袋/标贴按整行总额计入；裸机、电池、充电器、配件、纸盒按单价 × 数量计入。</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: orderCostConfirmed ? 'var(--color-success)' : 'var(--color-warning-text)', fontSize: 11 }}><Calculator size={13} />{orderCostConfirmed ? '成本已核对' : '有产品行成本待补'}</span>
        </div>
      </section>

      <OrderAttachmentField
        contracts={contracts}
        deletedContractIds={deletedContractIds}
        onChange={(nextContracts, nextDeletedIds) => {
          setContracts(nextContracts);
          setDeletedContractIds(nextDeletedIds);
        }}
        onNotify={onNotify}
        onError={setError}
      />

      <div className="order-form-actions">
        <button type="button" className="button button-secondary" onClick={onClose}>取消</button>
        <button type="button" className="button button-primary" disabled={saving} onClick={() => { void submit(); }}>{saving ? '保存中…' : order ? '保存快速单' : '保存快速单（已发货）'}</button>
      </div>
    </div>
  </Modal>;
}

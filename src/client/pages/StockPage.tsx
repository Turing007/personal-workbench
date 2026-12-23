import { CalendarDays, Copy, History, Link2, PackageOpen, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  advanceOrderStatusBatch,
  assignStockItemSupplier,
  clearStockItemSupplier,
  confirmStockItem,
  confirmSupplierStock,
  getStockPreparation,
  getStockSuppliers,
  linkCustomerProductToSystem,
  linkPlatformOrderItem,
  renameStockItemName,
} from '../api';
import { errorText } from '../components/finance/finance-format';
import StockConfirmationHistoryModal from '../components/stock/StockConfirmationHistoryModal';
import { copyText } from '../copy-text';
import Modal from '../components/Modal';
import SystemProductOptionRow from '../components/SystemProductOptionRow';
import type { ProductRecord } from '../components/ProductEditor';
import {
  formatStockGroupLine,
  planSupplierStockConfirm,
  type StockPreparation,
  type StockPreparationGroup,
  type StockPreparationItem,
} from '../../shared/stock';

interface StockPageProps {
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
  systemProducts?: ProductRecord[];
}

function todayISO(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** YYYY-MM-DD → 9月8日；全部待备货返回汇总标题。 */
function scopeTitle(scope: string): string {
  if (scope === 'all') return '全部待备货';
  const [, month, day] = scope.split('-').map(Number);
  return `${month}月${day}日`;
}

/** 复制全部：首行日期，其后每个供应商一段，保留供应商名便于区分。 */
function buildCopyAllText(preparation: StockPreparation, groups: StockPreparationGroup[]): string {
  const blocks = groups.map((group) => `【${group.title}】\n${formatStockGroupLine(group)}`);
  return [scopeTitle(preparation.scope), ...blocks].filter(Boolean).join('\n');
}

/** 单个供应商复制：直接发给供应商，不带供应商名；抬头只出现一次。 */
function groupCopyText(group: StockPreparationGroup): string {
  return formatStockGroupLine(group);
}

export default function StockPage({ onNotify, systemProducts = [] }: StockPageProps) {
  // 默认看全部待备货，避免当天没有订单时以为备货表是空的；需要时再切回按日期。
  const [scope, setScope] = useState<'date' | 'all'>('all');
  const [date, setDate] = useState(todayISO);
  const [channel, setChannel] = useState<'all' | import('../../shared/domain').OrderChannel>('all');
  const [preparation, setPreparation] = useState<StockPreparation>();
  const [loading, setLoading] = useState(false);
  const [marking, setMarking] = useState(false);
  const [confirmMarkOpen, setConfirmMarkOpen] = useState(false);
  const [confirmSupplier, setConfirmSupplier] = useState<StockPreparationGroup | null>(null);
  const [confirmNote, setConfirmNote] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [linkTarget, setLinkTarget] = useState<StockPreparationItem | null>(null);
  const [supplierTarget, setSupplierTarget] = useState<{ group: StockPreparationGroup; item: StockPreparationItem } | null>(null);

  const scopeParam = scope === 'all' ? 'all' : (date || todayISO());
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setPreparation(await getStockPreparation(scopeParam, channel === 'all' ? undefined : channel));
    } catch (error) {
      onNotify?.(errorText(error, '备货表加载失败'), 'error');
    } finally {
      setLoading(false);
    }
  }, [scopeParam, channel, onNotify]);
  useEffect(() => { void load(); }, [load]);

  const groups = useMemo(() => preparation?.groups ?? [], [preparation]);
  const warningGroups = useMemo(() => groups.filter((group) => group.kind === 'unlinked' || group.kind === 'missing-supplier'), [groups]);
  const orderIds = useMemo(() => {
    const ids = new Set<number>();
    for (const group of groups) {
      for (const item of group.items) {
        for (const orderId of item.orderIds) ids.add(orderId);
      }
    }
    return [...ids];
  }, [groups]);
  const supplierPlan = useMemo(
    () => confirmSupplier ? planSupplierStockConfirm(groups, confirmSupplier) : { advanceOrderIds: [], pendingOrderIds: [] },
    [confirmSupplier, groups],
  );
  const unconfirmedSupplierGroups = useMemo(
    () => groups.filter((group) => group.kind === 'supplier' && !group.lastConfirmedAt),
    [groups],
  );

  const copyStockText = async (text: string) => {
    if (!await copyText(text)) {
      onNotify?.('复制失败，请手动选择文本复制', 'error');
      return;
    }
    onNotify?.('已复制到剪贴板', 'success');
  };

  const renameItem = async (group: StockPreparationGroup, item: StockPreparationItem, newName: string) => {
    try {
      await renameStockItemName({
        date: scope === 'all' ? 'all' : scopeParam,
        channel: channel === 'all' ? undefined : channel,
        supplier: group.title,
        oldName: item.displayName,
        newName,
      });
      onNotify?.(`已更新报供名称：${newName}`, 'success');
      await load();
    } catch (error) {
      onNotify?.(errorText(error, '修改报供名称失败'), 'error');
    }
  };

  const clearSupplier = async (group: StockPreparationGroup, item: StockPreparationItem) => {
    if (!item.manual) return;
    if (!window.confirm(`解除「${item.displayName}」的临时供应商归属吗？解除后该产品会回到未关联产品/配件分组。`)) return;
    try {
      const result = await clearStockItemSupplier({ orderItemIds: item.orderItemIds });
      onNotify?.(`已解除「${item.displayName}」的供应商归属（${result.updated} 行）`, 'success');
      await load();
    } catch (error) {
      onNotify?.(errorText(error, '解除供应商归属失败'), 'error');
    }
  };

  const confirmItem = async (group: StockPreparationGroup, item: StockPreparationItem, specification: string, quantity: number) => {
    try {
      const result = await confirmStockItem({
        date: scope === 'all' ? 'all' : scopeParam,
        channel: channel === 'all' ? undefined : channel,
        supplier: group.title,
        displayName: item.displayName,
        specification,
        quantity,
      });
      const specText = specification ? `${specification} ` : '';
      const parts = [`已确认「${item.displayName}」${specText}${quantity} 件`];
      if (result.advancedOrderIds.length) parts.push(`${result.advancedOrderIds.length} 张订单整单备齐，已转入待打包（快递转入待发货）`);
      if (result.pendingOrderIds.length) parts.push(`${result.pendingOrderIds.length} 张订单部分备货，留在待备货`);
      if (result.failedOrderIds.length) parts.push(`${result.failedOrderIds.length} 张已备齐但未能转入下一状态，请到订单页处理`);
      onNotify?.(parts.join('；'), result.failedOrderIds.length ? 'error' : 'success');
      await load();
      return true;
    } catch (error) {
      onNotify?.(errorText(error, '确认备货失败'), 'error');
      return false;
    }
  };

  const markStocked = async () => {
    if (!orderIds.length) return;
    setMarking(true);
    setConfirmMarkOpen(false);
    // 只调一次批量接口：服务端整批一个事务，不会出现一部分单子已备货、一部分没动。
    try {
      await advanceOrderStatusBatch(orderIds.map((orderId) => ({ id: orderId, to: 'pending_packing' })));
      onNotify?.(`已把 ${orderIds.length} 张订单标记为备货完成，转入待打包（快递转入待发货）`, 'success');
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '标记备货完成失败，请重试', 'error');
    } finally {
      setMarking(false);
    }
    await load();
  };

  const markSupplierStocked = async () => {
    if (!confirmSupplier) return;
    const supplierTitle = confirmSupplier.title;
    setMarking(true);
    setConfirmSupplier(null);
    try {
      const result = await confirmSupplierStock({
        date: scope === 'all' ? 'all' : scopeParam,
        channel: channel === 'all' ? undefined : channel,
        supplier: supplierTitle,
        note: confirmNote.trim(),
      });
      const parts = [`已确认「${supplierTitle}」：${result.confirmation.itemCount} 项产品备货完成`];
      if (result.advancedOrderIds.length) parts.push(`${result.advancedOrderIds.length} 张订单整单备齐，已转入待打包（快递转入待发货）`);
      if (result.pendingOrderIds.length) parts.push(`${result.pendingOrderIds.length} 张订单还涉及其他供应商，待其余产品备齐后自动转入`);
      if (result.failedOrderIds.length) parts.push(`${result.failedOrderIds.length} 张已备齐但未能转入下一状态，请到订单页处理`);
      onNotify?.(parts.join('；'), result.failedOrderIds.length ? 'error' : 'success');
    } catch (error) {
      onNotify?.(errorText(error, '确认备货失败'), 'error');
    } finally {
      setMarking(false);
      setConfirmNote('');
      await load();
    }
  };

  return <div className="page-shell stock-page">
    <div className="stock-page-head">
      <div className="stock-heading-copy">
        <span className="page-breadcrumb">履约 / 备货</span>
        <strong className="page-title">备货工作台</strong>
        <span className="page-subtitle">按供应商生成备货卡片；按规格填数量确认会按下单时间优先分配到订单，整单备齐自动转入待打包（快递转入待发货）。点产品名可改报供名称，卡头「确认备货」= 全部备齐</span>
      </div>
    </div>
    <section className="table-panel stock-panel">
      <div className="stock-stat-grid">
        <div><span>待备货订单</span><strong>{preparation?.orderCount ?? 0}<small> 单</small></strong></div>
        <div><span>供应商</span><strong>{preparation?.supplierCount ?? 0}<small> 家</small></strong></div>
        <div><span>产品项</span><strong>{preparation?.itemCount ?? 0}<small> 项</small></strong></div>
        <div><span>合计数量</span><strong>{preparation?.totalQuantity ?? 0}</strong></div>
      </div>
      <div className="page-toolbar stock-toolbar">
        <div className="month-control" role="group" aria-label="备货范围">
          <input
            type="date"
            className="toolbar-select"
            aria-label="按下单日期筛选"
            value={scope === 'date' ? date : ''}
            disabled={scope === 'all'}
            onChange={(event) => setDate(event.target.value || todayISO())}
          />
          <button className="button button-secondary month-scope-button" type="button" title={scope === 'date' ? '切换为全部待备货' : '回到按日期'} onClick={() => setScope((value) => (value === 'date' ? 'all' : 'date'))}>
            {scope === 'date' ? <X size={14} /> : <CalendarDays size={14} />}
            {scope === 'date' ? '全部' : '按日期'}
          </button>
        </div>
        <select className="toolbar-select" aria-label="订单渠道筛选" value={channel} onChange={(event) => setChannel(event.target.value as 'all' | import('../../shared/domain').OrderChannel)}><option value="all">全部渠道</option><option value="online">线上订单</option><option value="offline">线下订单</option></select>
        <button className="icon-button" type="button" title="刷新备货表" disabled={loading} onClick={() => void load()}><RefreshCw size={15} /></button>
        <div className="stock-action-row">
          <button className="button button-secondary" type="button" onClick={() => setHistoryOpen(true)}><History size={14} />确认记录</button>
          <button className="button button-secondary" type="button" disabled={!groups.length || !preparation} onClick={() => { if (preparation) void copyStockText(buildCopyAllText(preparation, groups)); }}><Copy size={14} />复制全部</button>
          <button className="button button-primary" type="button" disabled={marking || !orderIds.length} onClick={() => setConfirmMarkOpen(true)}><PackageOpen size={14} />标记备货完成</button>
        </div>
      </div>
      {warningGroups.length > 0 && <div className="stock-warning-bar" role="status">
        <TriangleAlert size={15} />
        <span>{warningGroups.map((group) => `${group.title} ${group.items.length} 项`).join('、')}：未关联或未填供应商的产品不会发给对应供应商，请先补全再报备。</span>
      </div>}
      <div className="stock-groups-scroll">
        {loading && <div className="table-state">正在生成备货表...</div>}
        {!loading && !groups.length && <div className="table-state">当前范围没有待备货订单。订单发布后会自动出现在这里。</div>}
        {!loading && groups.length > 0 && <div className="stock-groups-grid">
          {groups.map((group) => <StockGroupCard
            key={`${group.kind}:${group.title}`}
            group={group}
            onCopyGroup={(text) => void copyStockText(text)}
            onRename={(item, newName) => void renameItem(group, item, newName)}
            onConfirm={(item, specification, quantity) => confirmItem(group, item, specification, quantity)}
            onLink={(item) => setLinkTarget(item)}
            onAssignSupplier={(group, item) => setSupplierTarget({ group, item })}
            onClearSupplier={(group, item) => void clearSupplier(group, item)}
            onConfirmSupplier={(target) => { setConfirmNote(''); setConfirmSupplier(target); }}
            marking={marking}
            systemProductCount={systemProducts.length}
            onNotify={onNotify}
          />)}
        </div>}
      </div>
    </section>

    <Modal open={confirmMarkOpen} title="标记备货完成" onClose={() => setConfirmMarkOpen(false)} width={420} compact>
      <div style={{ display: 'grid', gap: 12, fontSize: 13, color: 'var(--color-text)' }}>
        <span>将把当前范围内的 <strong>{orderIds.length}</strong> 张待备货订单标记为备货完成并推进到下一环节（待打包，快递为待发货），订单会离开备货表。确认继续？</span>
        {warningGroups.length > 0 && <span style={{ color: 'var(--color-warning-text)' }}>
          当前还有 {warningGroups.reduce((sum, group) => sum + group.items.length, 0)} 项未关联产品或未填供应商，相关订单可能尚未报给供应商。请确认已线下处理后再继续。
        </span>}
        {unconfirmedSupplierGroups.length > 0 && <span style={{ color: 'var(--color-warning-text)' }}>
          还有 {unconfirmedSupplierGroups.length} 家供应商未单独确认：{unconfirmedSupplierGroups.map((group) => group.title).join('、')}。确认记录只会保留已确认的供应商。
        </span>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="button button-secondary" type="button" disabled={marking} onClick={() => setConfirmMarkOpen(false)}>取消</button>
          <button className="button button-primary" type="button" disabled={marking} onClick={() => void markStocked()}>{marking ? '处理中…' : warningGroups.length > 0 || unconfirmedSupplierGroups.length > 0 ? '仍然标记' : '确认标记'}</button>
        </div>
      </div>
    </Modal>

    <Modal open={Boolean(confirmSupplier)} title="确认备货" onClose={() => setConfirmSupplier(null)} width={460} compact>
      <div style={{ display: 'grid', gap: 12, fontSize: 13, color: 'var(--color-text)' }}>
        <span>确认供应商「<strong>{confirmSupplier?.title}</strong>」的备货已完成？</span>
        <span>本次会把这个供应商的产品标记为备货完成；其中 <strong>{supplierPlan.advanceOrderIds.length}</strong> 张只涉及该供应商的订单会整单转入待打包（快递为待发货）并离开备货表。</span>
        {supplierPlan.pendingOrderIds.length > 0 && <span style={{ color: 'var(--color-warning-text)' }}>另有 {supplierPlan.pendingOrderIds.length} 张订单还涉及其他供应商或待补全分组：本次只确认该供应商的产品，订单留在备货表，等其余产品备齐后自动转入。</span>}
        <label style={{ display: 'grid', gap: 5, fontSize: 12, color: 'var(--color-text-secondary)' }}>
          备注（可选）
          <input
            value={confirmNote}
            maxLength={200}
            placeholder="例如：已电话确认，周五到货"
            onChange={(event) => setConfirmNote(event.target.value)}
            style={{ border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '7px 8px', font: 'inherit', fontSize: 12, background: 'var(--color-surface)' }}
          />
        </label>
        <span style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>确认后会在「确认记录」里保存操作人、时间和本次备货明细。</span>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="button button-secondary" type="button" disabled={marking} onClick={() => setConfirmSupplier(null)}>取消</button>
          <button className="button button-primary" type="button" disabled={marking || (supplierPlan.advanceOrderIds.length === 0 && supplierPlan.pendingOrderIds.length === 0)} onClick={() => void markSupplierStocked()}>{marking ? '处理中…' : '确定'}</button>
        </div>
      </div>
    </Modal>

    <LinkSystemProductModal
      target={linkTarget}
      systemProducts={systemProducts}
      onClose={() => setLinkTarget(null)}
      onNotify={onNotify}
      onLinked={async () => {
        setLinkTarget(null);
        await load();
      }}
    />

    <AssignSupplierModal
      target={supplierTarget}
      onClose={() => setSupplierTarget(null)}
      onNotify={onNotify}
      onSaved={async () => {
        setSupplierTarget(null);
        await load();
      }}
    />

    <StockConfirmationHistoryModal
      open={historyOpen}
      onClose={() => setHistoryOpen(false)}
      onNotify={onNotify}
      onChanged={async () => { await load(); }}
    />
  </div>;
}

function stockSpecKey(item: StockPreparationItem, specification: string): string {
  return `${item.displayName}\u0000${specification}`;
}

function StockGroupCard({ group, onCopyGroup, onRename, onConfirm, onLink, onAssignSupplier, onClearSupplier, onConfirmSupplier, marking, systemProductCount, onNotify }: {
  group: StockPreparationGroup;
  onCopyGroup: (text: string) => void;
  /** 已关联系统产品的行可改报供名称；未关联组仍走「关联产品」。 */
  onRename: (item: StockPreparationItem, newName: string) => void;
  /** 按产品+规格+数量确认；返回是否成功。 */
  onConfirm: (item: StockPreparationItem, specification: string, quantity: number) => Promise<boolean>;
  onLink: (item: StockPreparationItem) => void;
  onAssignSupplier: (group: StockPreparationGroup, item: StockPreparationItem) => void;
  onClearSupplier: (group: StockPreparationGroup, item: StockPreparationItem) => void;
  onConfirmSupplier: (group: StockPreparationGroup) => void;
  marking: boolean;
  systemProductCount: number;
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const warning = group.kind === 'missing-supplier' || group.kind === 'unlinked';
  const canRename = group.kind === 'supplier' || group.kind === 'missing-supplier';
  const canConfirm = group.kind !== 'unlinked';
  const [editingName, setEditingName] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const cancelRenameRef = useRef(false);
  const [draftQuantities, setDraftQuantities] = useState<Record<string, string>>({});
  const [busySpec, setBusySpec] = useState('');

  // 每次备货表重新加载后，数量输入回到最新待备数量。
  useEffect(() => {
    setDraftQuantities({});
    setBusySpec('');
  }, [group]);

  const submitQuantity = async (item: StockPreparationItem, specification: string, remaining: number) => {
    const key = stockSpecKey(item, specification);
    const raw = draftQuantities[key] ?? String(remaining);
    const quantity = Math.trunc(Number(raw));
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      onNotify?.('备货数量必须是正整数', 'error');
      return;
    }
    if (quantity > remaining) {
      onNotify?.(`该规格当前待备 ${remaining} 件，本次不能超过待备数量`, 'error');
      return;
    }
    setBusySpec(key);
    try {
      if (await onConfirm(item, specification, quantity)) {
        setDraftQuantities((previous) => {
          const next = { ...previous };
          delete next[key];
          return next;
        });
      }
    } finally {
      setBusySpec('');
    }
  };

  const startRename = (item: StockPreparationItem) => {
    cancelRenameRef.current = false;
    setEditingName(item.displayName);
    setDraftName(item.displayName);
  };

  const finishRename = (item: StockPreparationItem) => {
    setEditingName(null);
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const next = draftName.trim();
    if (next && next !== item.displayName) onRename(item, next);
  };
  const totalQuantity = group.items.reduce((sum, item) => sum + item.quantity, 0);
  return <section className={`stock-group${warning ? ' stock-group-warning' : ''}${group.kind === 'accessory' ? ' stock-group-accessory' : ''}`}>
    <div className="stock-group-head">
      <strong className="stock-group-title">{group.title}</strong>
      <span className="stock-group-count">{group.items.length} 项 · {totalQuantity} 件</span>
      {warning && <span className="stock-group-hint">{group.kind === 'unlinked' ? '未关联系统产品' : '系统产品未填供应商'}</span>}
      {group.lastConfirmedAt && <span
        className="stock-group-confirmed"
        title={`${group.lastConfirmedBy || '未知操作人'} 于 ${group.lastConfirmedAt.replace('T', ' ').slice(0, 16)} 确认${group.lastConfirmedOrderCount ? `（${group.lastConfirmedOrderCount} 张订单）` : ''}`}
      >
        已确认 · {group.lastConfirmedAt.replace('T', ' ').slice(5, 16)}{group.lastConfirmedBy ? ` · ${group.lastConfirmedBy}` : ''}
      </span>}
      <div className="row-actions">
        {group.kind === 'supplier' && <button className="button button-secondary button-sm stock-confirm-button" type="button" disabled={marking} onClick={() => onConfirmSupplier(group)}>确认备货</button>}
        <button className="icon-button" type="button" title="复制备货明细" onClick={() => onCopyGroup(groupCopyText(group))}><Copy size={14} /></button>
      </div>
    </div>
    <div className="stock-group-items">
      {group.items.map((item, index) => <div className="stock-item" key={`${item.systemProductId ?? item.customerProductId ?? item.displayName}-${index}`}>
        <div className="stock-item-main">
          {canRename && editingName === item.displayName
            ? <input
              className="stock-item-name-input"
              value={draftName}
              maxLength={80}
              autoFocus
              aria-label={`修改「${item.displayName}」的报供名称`}
              onChange={(event) => setDraftName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
                else if (event.key === 'Escape') {
                  cancelRenameRef.current = true;
                  event.currentTarget.blur();
                }
              }}
              onBlur={() => finishRename(item)}
            />
            : canRename
              ? <button
                type="button"
                className="stock-item-display stock-item-name"
                title="点击修改报给供应商的名称"
                onClick={() => startRename(item)}
              >{item.displayName}</button>
              : <span className="stock-item-display">{item.displayName}</span>}
          {canConfirm
            ? (item.specs.length ? item.specs : [{ specification: '', quantity: item.quantity }]).map((spec, specIndex) => {
              const key = stockSpecKey(item, spec.specification);
              return <div className="stock-item-confirm-line" key={`${spec.specification}-${specIndex}`}>
                <span className="stock-item-spec">{spec.specification ? `${spec.specification} × ` : '× '}<strong className="stock-item-quantity">{spec.quantity}</strong></span>
                <input
                  className="stock-item-qty-input"
                  type="text"
                  inputMode="numeric"
                  value={draftQuantities[key] ?? String(spec.quantity)}
                  aria-label={`${item.displayName}${spec.specification ? ` ${spec.specification}` : ''} 本次备货数量`}
                  onChange={(event) => setDraftQuantities((previous) => ({ ...previous, [key]: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitQuantity(item, spec.specification, spec.quantity);
                  }}
                />
                <button
                  className="button button-secondary button-sm stock-item-confirm-button"
                  type="button"
                  disabled={busySpec === key}
                  onClick={() => void submitQuantity(item, spec.specification, spec.quantity)}
                >{busySpec === key ? '确认中…' : '确认'}</button>
              </div>;
            })
            : <span className="stock-item-spec">（{item.specs.length
              ? item.specs.map((spec, specIndex) => <Fragment key={`${spec.specification}-${specIndex}`}>{specIndex > 0 ? '，' : ''}{spec.specification ? `${spec.specification} × ` : '× '}<strong className="stock-item-quantity">{spec.quantity}</strong></Fragment>)
              : <>× <strong className="stock-item-quantity">{item.quantity}</strong></>}）</span>}
        </div>
        {(group.kind === 'unlinked' || group.kind === 'accessory' || (group.kind === 'supplier' && item.manual)) && <div className="stock-item-actions">
          {group.kind === 'unlinked' && <button className="button button-ghost stock-item-link" type="button"
            disabled={!systemProductCount || (item.customerProductId == null && !item.platform)}
            title={item.customerProductId == null && !item.platform
              ? '该明细未挂客户产品，请编辑订单选择客户产品后再来关联'
              : !systemProductCount ? '产品库为空，请先添加系统产品'
                : item.platform ? '关联系统产品；同商品同规格的订单行和以后拉到的同款订单会自动带上'
                  : '关联系统产品并填写报供名称'}
            onClick={() => onLink(item)}
          ><Link2 size={13} />关联产品</button>}
          {(group.kind === 'unlinked' || group.kind === 'accessory' || item.manual) && <button className="button button-ghost stock-item-link" type="button"
            title={item.manual ? '修改临时指定的供应商、报供产品名和规格' : '没有系统产品也能指定供应商，只记录在订单行，不写入系统产品库'}
            onClick={() => onAssignSupplier(group, item)}
          >{item.manual ? '改归属' : '指定供应商'}</button>}
          {item.manual && <button className="button button-ghost stock-item-link" type="button"
            title="解除临时供应商归属，回到未关联产品/配件分组"
            onClick={() => onClearSupplier(group, item)}
          >解除归属</button>}
        </div>}
      </div>)}
    </div>
  </section>;
}

function AssignSupplierModal({ target, onClose, onSaved, onNotify }: {
  target: { group: StockPreparationGroup; item: StockPreparationItem } | null;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [supplier, setSupplier] = useState('');
  const [productName, setProductName] = useState('');
  const [specRows, setSpecRows] = useState<Array<{ from: string; to: string; quantity: number }>>([]);
  const [suppliers, setSuppliers] = useState<string[]>([]);
  const [loadingSuppliers, setLoadingSuppliers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!target) return;
    setSupplier(target.item.manual ? target.group.title : '');
    setProductName(target.item.displayName);
    setSpecRows((target.item.specs.length ? target.item.specs : [{ specification: '', quantity: target.item.quantity }]).map((spec) => ({
      from: spec.specification,
      to: spec.suggestedSpecification ?? spec.specification,
      quantity: spec.quantity,
    })));
    setError('');
    setBusy(false);
    let cancelled = false;
    setLoadingSuppliers(true);
    void getStockSuppliers()
      .then((list) => { if (!cancelled) setSuppliers(Array.isArray(list) ? list : []); })
      .catch(() => { if (!cancelled) setSuppliers([]); })
      .finally(() => { if (!cancelled) setLoadingSuppliers(false); });
    return () => { cancelled = true; };
  }, [target]);

  const submit = async () => {
    if (!target) return;
    const nextSupplier = supplier.trim();
    const nextProductName = productName.trim();
    if (!nextSupplier) { setError('请填写或选择供应商'); return; }
    if (nextSupplier.length > 80) { setError('供应商名称不能超过 80 个字'); return; }
    if (['配件', '未关联产品', '未填供应商'].includes(nextSupplier)) {
      setError(`「${nextSupplier}」是备货表内置分组名，请换一个供应商名称`);
      return;
    }
    if (!nextProductName) { setError('请填写报供产品名称'); return; }
    if (nextProductName.length > 80) { setError('产品名称不能超过 80 个字'); return; }
    if (specRows.some((row) => row.to.trim().length > 80)) { setError('报供规格不能超过 80 个字'); return; }
    setBusy(true);
    setError('');
    try {
      const result = await assignStockItemSupplier({
        orderItemIds: target.item.orderItemIds,
        supplier: nextSupplier,
        productName: nextProductName,
        specifications: specRows.map((row) => ({ from: row.from, to: row.to.trim() })),
      });
      onNotify?.(`已指定供应商「${nextSupplier}」：${nextProductName}（${result.updated} 行产品）`, 'success');
      await onSaved();
    } catch (err) {
      setBusy(false);
      setError(errorText(err, '指定供应商失败'));
    }
  };

  const inputStyle = {
    width: '100%',
    border: '1px solid var(--color-border-control)',
    borderRadius: 'var(--radius-ui)',
    padding: '8px 9px',
    font: 'inherit',
    fontSize: 12,
    background: 'var(--color-surface)',
  } as const;

  return <Modal open={Boolean(target)} title={target?.item.manual ? '修改供应商归属' : '指定供应商'} onClose={busy ? () => undefined : onClose} width={520}>
    {target && <div style={{ display: 'grid', gap: 11 }}>
      <div style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>
        订单明细：<strong>{target.item.displayName}</strong>{target.item.quantity ? ` × ${target.item.quantity}` : ''}
      </div>
      <div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>
        供应商不存在时直接输入新名称即可，会作为备货表临时供应商：只记录在订单行，不写入系统产品库；到货后在供应商卡片里按规格填数量确认。
      </div>
      <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>供应商名称
        <input
          list="stock-supplier-name-options"
          value={supplier}
          maxLength={80}
          placeholder="输入新供应商，或从已有供应商中选择"
          style={inputStyle}
          onChange={(event) => setSupplier(event.target.value)}
        />
        <datalist id="stock-supplier-name-options">
          {suppliers.map((name) => <option key={name} value={name} />)}
        </datalist>
        <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>
          {loadingSuppliers ? '正在加载已有供应商…' : suppliers.length ? `已有 ${suppliers.length} 家供应商可选` : '暂无已有供应商，可直接输入新名称'}
        </span>
      </label>
      <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>报供产品名称
        <input
          value={productName}
          maxLength={80}
          placeholder="报给供应商的名称"
          style={inputStyle}
          onChange={(event) => setProductName(event.target.value)}
        />
      </label>
      {specRows.length > 0 && <div style={{ display: 'grid', gap: 6 }}>
        <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>报供规格（数量取自订单行；规格留空则沿用订单原规格）</span>
        {specRows.map((row, index) => <div key={`${row.from}-${index}`} style={{ display: 'grid', gap: 4, padding: '8px 9px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
          <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>
            订单规格：{row.from || '未填'} · 数量 {row.quantity}
          </span>
          <input
            value={row.to}
            maxLength={80}
            placeholder={row.from || '报供规格（可留空）'}
            aria-label={`${row.from || '默认规格'} 的报供规格`}
            style={inputStyle}
            onChange={(event) => setSpecRows((previous) => previous.map((entry, entryIndex) => (
              entryIndex === index ? { ...entry, to: event.target.value } : entry
            )))}
          />
        </div>)}
      </div>}
      {error && <div style={{ color: 'var(--color-danger-text, #b42318)', fontSize: 12 }}>{error}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="button button-secondary" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button button-primary" type="button" disabled={busy} onClick={() => void submit()}>{busy ? '保存中…' : target.item.manual ? '保存修改' : '保存归属'}</button>
      </div>
    </div>}
  </Modal>;
}

function LinkSystemProductModal({ target, systemProducts, onClose, onLinked, onNotify }: {
  target: StockPreparationItem | null;
  systemProducts: ProductRecord[];
  onClose: () => void;
  onLinked: () => Promise<void> | void;
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [supplierName, setSupplierName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!target) return;
    setQuery('');
    setSelectedId(null);
    setSupplierName(target.displayName);
    setBusy(false);
  }, [target]);

  const selectable = useMemo(() => systemProducts.filter((item) => item.status !== 'draft'), [systemProducts]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return selectable;
    return selectable.filter((item) => [item.name, item.specification, item.sku, item.supplier, String(item.id)].join(' ').toLowerCase().includes(needle));
  }, [query, selectable]);
  const selected = useMemo(() => selectable.find((item) => Number(item.id) === selectedId), [selectedId, selectable]);

  const submit = async () => {
    if (!target || !selected) return;
    setBusy(true);
    try {
      if (target.platform) {
        const result = await linkPlatformOrderItem(target.orderItemIds[0], Number(selected.id));
        onNotify?.(`已关联「${selected.name || '系统产品'}」，${result.linkedCount} 行产品同步生效`, 'success');
      } else if (target.customerProductId) {
        await linkCustomerProductToSystem(target.customerProductId, Number(selected.id), supplierName.trim());
        onNotify?.(`已关联「${selected.name || '系统产品'}」`, 'success');
      } else {
        return;
      }
      await onLinked();
    } catch (error) {
      setBusy(false);
      onNotify?.(errorText(error, '关联失败'), 'error');
    }
  };

  return <Modal open={Boolean(target)} title="关联系统产品" onClose={busy ? () => undefined : onClose} width={560}>
    {target && <div style={{ display: 'grid', gap: 11 }}>
      <div style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>订单明细：<strong>{target.displayName}</strong>{target.quantity ? `*${target.quantity}` : ''}</div>
      {target.platform && <div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>平台商品不在「1688 商品」列表（可能已下架），在这里补关联即可；同商品同规格的订单行会自动生效。</div>}
      <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>搜索系统产品
        <span style={{ position: 'relative', display: 'block' }}>
          <input value={query} onChange={(event) => { setQuery(event.target.value); setSelectedId(null); }} placeholder="输入品名、规格、SKU或供应商搜索" style={{ width: '100%', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: query ? '8px 28px 8px 9px' : '8px 9px', font: 'inherit', fontSize: 12 }} />
          {!!query && <button type="button" aria-label="清空搜索" title="清空" onMouseDown={(event) => event.preventDefault()} onClick={() => { setQuery(''); setSelectedId(null); }} style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, border: 0, borderRadius: '50%', padding: 0, color: 'var(--color-text-muted)', background: 'transparent', cursor: 'pointer' }}><X size={13} /></button>}
        </span>
      </label>
      <div style={{ maxHeight: 240, overflowY: 'auto', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)' }}>
        {filtered.map((item) => <button
          key={item.id}
          type="button"
          onClick={() => {
            setSelectedId(Number(item.id));
            setSupplierName(item.name || supplierName);
          }}
          disabled={busy}
          style={{ display: 'block', width: '100%', padding: '8px 10px', border: 0, borderBottom: '1px solid var(--color-border)', color: 'var(--color-text)', background: Number(item.id) === selectedId ? 'var(--color-accent-soft)' : 'var(--color-surface)', cursor: 'pointer', textAlign: 'left' }}
        >
          <SystemProductOptionRow product={item} />
        </button>)}
        {!filtered.length && <div style={{ padding: 12, color: 'var(--color-text-muted)', textAlign: 'center', fontSize: 12 }}>没有匹配的系统产品</div>}
      </div>
      {!target.platform && <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>供应商产品名称
        <input value={supplierName} onChange={(event) => setSupplierName(event.target.value)} placeholder="报给供应商的名称，留空则按系统产品报供名/品名报供" style={{ width: '100%', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '8px 9px', font: 'inherit', fontSize: 12 }} />
      </label>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className="button button-secondary" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button button-primary" type="button" disabled={busy || !selected} onClick={() => void submit()}>{busy ? '保存中…' : '保存关联'}</button>
      </div>
    </div>}
  </Modal>;
}

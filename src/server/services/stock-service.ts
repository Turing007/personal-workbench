import {
  planSupplierStockConfirm,
  type StockConfirmation,
  type StockConfirmationInput,
  type StockConfirmationResult,
  type StockPreparation,
  type StockPreparationGroup,
  type StockPreparationGroupKind,
  type StockPreparationItem,
  type StockRenameInput,
} from '../../shared/stock.js';
import {
  StockConfirmationRepository,
  type StockConfirmationBadge,
  type StockConfirmationFilters,
} from '../db/stock-confirmation-repository.js';
import { StockRepository, type StockPreparationRow } from '../db/stock-repository.js';

export const UNLINKED_GROUP_TITLE = '未关联产品';
export const MISSING_SUPPLIER_GROUP_TITLE = '未填供应商';

export class StockPreparationError extends Error {
  constructor(
    public readonly code: 'SUPPLIER_GROUP_NOT_FOUND' | 'CONFIRMATION_UNAVAILABLE' | 'ITEM_NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'StockPreparationError';
  }
}

export interface StockPreparationServiceOptions {
  confirmations?: StockConfirmationRepository;
  /** 把订单推进到「已备货」；失败时抛错，由确认流程记录哪些订单未推进。 */
  advanceOrder?: (orderId: number) => void;
  orderNumber?: (orderId: number) => string;
  now?: () => string;
}

export class StockPreparationService {
  constructor(
    private readonly repository: StockRepository,
    private readonly options: StockPreparationServiceOptions = {},
  ) {}

  /** 生成备货表：date 为 null 时汇总全部待备货订单；channel 为空表示全部渠道。 */
  getPreparation(date: string | null, channel?: string): StockPreparation {
    const preparation = buildPreparation(this.repository.listPendingStockItems(date ?? undefined, channel), date);
    const confirmations = this.options.confirmations;
    if (!confirmations) return preparation;
    const badges = confirmations.latestBySupplier(preparation.scope, channel ?? '');
    for (const group of preparation.groups) {
      if (group.kind !== 'supplier') continue;
      applyBadge(group, badges.get(group.title));
    }
    return preparation;
  }

  /** 记录供应商确认备货：逐行标记该供应商的产品，整单备齐的订单随即推进到「已备货」。 */
  confirmSupplier(input: StockConfirmationInput, actor: string): StockConfirmationResult {
    const confirmations = this.options.confirmations;
    const advanceOrder = this.options.advanceOrder;
    if (!confirmations || !advanceOrder) {
      throw new StockPreparationError('CONFIRMATION_UNAVAILABLE', '备货确认记录服务尚未配置');
    }
    const supplier = input.supplier.trim();
    if (!supplier) throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', '供应商不能为空');
    const scope = input.date?.trim() && input.date.trim() !== 'all' ? input.date.trim() : 'all';
    const channel = input.channel ?? '';
    const preparation = this.getPreparation(scope === 'all' ? null : scope, channel || undefined);
    const group = preparation.groups.find((entry) => entry.kind === 'supplier' && entry.title === supplier);
    if (!group) {
      throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', `「${supplier}」在当前备货范围没有待备货产品`);
    }
    const plan = planSupplierStockConfirm(preparation.groups, group);
    const confirmedAt = this.options.now?.() ?? new Date().toISOString();
    // 跨供应商订单也一样：先把该供应商的产品逐行标为已备货，产品随即离开备货表。
    this.repository.confirmItems(group.items.flatMap((item) => item.orderItemIds), confirmedAt);

    const advancedOrderIds: number[] = [];
    const pendingOrderIds: number[] = [];
    const failedOrderIds: number[] = [];
    // 标记后按订单的剩余明细判断：整单备齐才推进，还涉及其他供应商/分组的继续留在待备货。
    for (const orderId of [...plan.advanceOrderIds, ...plan.pendingOrderIds]) {
      if (!this.repository.isOrderFullyConfirmed(orderId)) {
        pendingOrderIds.push(orderId);
        continue;
      }
      try {
        advanceOrder(orderId);
        advancedOrderIds.push(orderId);
      } catch {
        failedOrderIds.push(orderId);
      }
    }
    const advanced = new Set(advancedOrderIds);
    const items = group.items.map((item) => ({
      displayName: item.displayName,
      quantity: item.quantity,
      specs: item.specs.map((spec) => ({ ...spec })),
    }));
    const orders = [...advancedOrderIds, ...pendingOrderIds, ...failedOrderIds].map((orderId) => ({
      orderId,
      orderNo: this.options.orderNumber?.(orderId) ?? '',
      advanced: advanced.has(orderId),
    }));
    const itemCount = group.items.length;
    const totalQuantity = group.items.reduce((sum, item) => sum + item.quantity, 0);
    const id = confirmations.insert({
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note: (input.note ?? '').trim(),
      itemCount,
      totalQuantity,
      detailJson: JSON.stringify({ orders, items }),
      createdAt: confirmedAt,
    });
    const confirmation: StockConfirmation = {
      id,
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note: (input.note ?? '').trim(),
      itemCount,
      totalQuantity,
      orders,
      items,
    };
    return {
      confirmation,
      advancedOrderIds,
      pendingOrderIds,
      failedOrderIds,
    };
  }

  listConfirmations(filters: StockConfirmationFilters = {}): StockConfirmation[] {
    return this.options.confirmations?.list(filters) ?? [];
  }

  /** 备货表就地改名：按当前范围的供应商分组和旧显示名定位，写入报供名称。 */
  renameItem(input: StockRenameInput): { customerProducts: number; products: number } {
    const date = input.date?.trim() && input.date.trim() !== 'all' ? input.date.trim() : null;
    const supplier = input.supplier.trim();
    const oldName = input.oldName.trim();
    const preparation = buildPreparation(this.repository.listPendingStockItems(date ?? undefined, input.channel || undefined), date);
    const group = preparation.groups.find(
      (entry) => (entry.kind === 'supplier' || entry.kind === 'missing-supplier') && entry.title === supplier,
    );
    const item = group?.items.find((entry) => entry.displayName === oldName);
    if (!item) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '该产品已不在当前备货范围，请刷新后再改');
    }
    const updatedAt = this.options.now?.() ?? new Date().toISOString();
    return this.repository.renameSupplierNames(item.orderItemIds, input.newName.trim(), updatedAt);
  }
}

function applyBadge(group: StockPreparationGroup, badge: StockConfirmationBadge | undefined): void {
  if (!badge) return;
  group.lastConfirmedAt = badge.confirmedAt;
  group.lastConfirmedBy = badge.confirmedBy;
  group.lastConfirmedOrderCount = badge.orderCount;
}

/** 把待备货明细行聚合为按供应商分组的备货表：同供应商同产品合并数量，未关联/未填供应商各自成警示组。 */
export function buildPreparation(rows: StockPreparationRow[], date: string | null): StockPreparation {
  const groupsByKey = new Map<string, StockPreparationGroup>();
  const itemsByKey = new Map<string, StockPreparationItem>();
  const orderIds = new Set<number>();

  for (const row of rows) {
    orderIds.add(Number(row.order_id));
    const linked = row.product_id != null;
    const supplier = linked ? String(row.product_supplier ?? '').trim() : '';
    const kind: StockPreparationGroupKind = !linked ? 'unlinked' : supplier ? 'supplier' : 'missing-supplier';
    const title = kind === 'unlinked' ? UNLINKED_GROUP_TITLE : kind === 'missing-supplier' ? MISSING_SUPPLIER_GROUP_TITLE : supplier;
    const groupKey = `${kind}\u0000${title}`;
    let group = groupsByKey.get(groupKey);
    if (!group) {
      group = { kind, title, items: [] };
      groupsByKey.set(groupKey, group);
    }

    const displayName = pickDisplayName(row);
    // 供应商分组内按品名合并（规格在括号里分行列出并累加）；未关联组保留按客户产品/手填行分开，便于逐条补关联。
    const itemKey = `${groupKey}\u0000${kind === 'unlinked'
      ? row.customer_product_id != null ? `cp${row.customer_product_id}` : `oi${row.order_item_id}`
      : `name:${displayName}`}`;
    let item = itemsByKey.get(itemKey);
    if (!item) {
      item = {
        systemProductId: linked ? Number(row.product_id) : null,
        customerProductId: row.customer_product_id == null ? null : Number(row.customer_product_id),
        platform: Boolean(String(row.platform ?? '').trim()),
        platformProductId: String(row.platform_product_id ?? '').trim(),
        platformSpecId: String(row.platform_spec_id ?? '').trim(),
        displayName,
        quantity: 0,
        specs: [],
        orderIds: [],
        orderItemIds: [],
      };
      itemsByKey.set(itemKey, item);
      group.items.push(item);
    }

    const quantity = Math.max(0, Math.trunc(Number(row.quantity) || 0));
    const specification = String(row.item_specification ?? '').trim();
    item.quantity += quantity;
    const spec = item.specs.find((entry) => entry.specification === specification);
    if (spec) spec.quantity += quantity;
    else item.specs.push({ specification, quantity });
    const orderId = Number(row.order_id);
    if (!item.orderIds.includes(orderId)) item.orderIds.push(orderId);
    const orderItemId = Number(row.order_item_id);
    if (!item.orderItemIds.includes(orderItemId)) item.orderItemIds.push(orderItemId);
  }

  const groups = [...groupsByKey.values()];
  const supplierGroups = groups
    .filter((group) => group.kind === 'supplier')
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  const missingSupplierGroups = groups.filter((group) => group.kind === 'missing-supplier');
  const unlinkedGroups = groups.filter((group) => group.kind === 'unlinked');
  const orderedGroups = [...supplierGroups, ...missingSupplierGroups, ...unlinkedGroups];

  return {
    scope: date ?? 'all',
    orderCount: orderIds.size,
    supplierCount: supplierGroups.length,
    itemCount: orderedGroups.reduce((sum, group) => sum + group.items.length, 0),
    totalQuantity: orderedGroups.reduce(
      (sum, group) => sum + group.items.reduce((subtotal, item) => subtotal + item.quantity, 0),
      0,
    ),
    groups: orderedGroups,
  };
}

/**
 * 显示名回退链：客户产品报供名称 → 系统产品报供名称 → 系统产品名 → 订单快照名
 * （未关联时兜底；规格单独在括号里展示）。
 */
function pickDisplayName(row: StockPreparationRow): string {
  const supplierName = String(row.supplier_product_name ?? '').trim();
  if (supplierName) return supplierName;
  const productSupplierName = String(row.product_supplier_name ?? '').trim();
  if (productSupplierName) return productSupplierName;
  const productName = String(row.product_name ?? '').trim();
  if (productName) return productName;
  const snapshot = String(row.item_name ?? '').trim();
  return snapshot || '未命名产品';
}

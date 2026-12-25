import {
  type StockConfirmation,
  type StockConfirmationAllocation,
  type StockConfirmationInput,
  type StockConfirmationResult,
  type StockItemConfirmInput,
  type StockPreparation,
  type StockPreparationGroup,
  type StockPreparationGroupKind,
  type StockPreparationItem,
  type StockRenameInput,
  type StockSupplierAssignInput,
  type StockSupplierAssignResult,
  type StockSupplierClearInput,
  type StockSupplierClearResult,
} from '../../shared/stock.js';
import {
  StockConfirmationRepository,
  type StockConfirmationBadge,
  type StockConfirmationFilters,
} from '../db/stock-confirmation-repository.js';
import { StockRepository, type StockPreparationRow } from '../db/stock-repository.js';

export const UNLINKED_GROUP_TITLE = '未关联产品';
export const MISSING_SUPPLIER_GROUP_TITLE = '未填供应商';
export const ACCESSORY_GROUP_TITLE = '配件';

export type StockPreparationErrorCode =
  | 'SUPPLIER_GROUP_NOT_FOUND'
  | 'CONFIRMATION_UNAVAILABLE'
  | 'ITEM_NOT_FOUND'
  | 'ITEM_NOT_ASSIGNABLE'
  | 'SPEC_NOT_FOUND'
  | 'QUANTITY_INVALID'
  | 'QUANTITY_EXCEEDED'
  | 'CONFIRMATION_NOT_FOUND'
  | 'CONFIRMATION_LOCKED'
  | 'CONFIRMATION_UNDONE';

export class StockPreparationError extends Error {
  constructor(
    public readonly code: StockPreparationErrorCode,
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

interface ConfirmAllocation {
  orderId: number;
  orderItemId: number;
  quantity: number;
  confirmedQuantity: number;
  confirmedAt: string | null;
}

export class StockPreparationService {
  constructor(
    private readonly repository: StockRepository,
    private readonly options: StockPreparationServiceOptions = {},
  ) {}

  /** 生成备货表：date 为 null 时汇总全部待备货订单；channel 为空表示全部渠道。 */
  getPreparation(date: string | null, channel?: string): StockPreparation {
    const preparation = this.loadPreparation(date, channel);
    const confirmations = this.options.confirmations;
    if (!confirmations) return preparation;
    const badges = confirmations.latestBySupplier(preparation.scope, channel ?? '');
    for (const group of preparation.groups) {
      if (group.kind !== 'supplier') continue;
      applyBadge(group, badges.get(group.title));
    }
    return preparation;
  }

  private loadPreparation(date: string | null, channel?: string): StockPreparation {
    return buildPreparation(this.repository.listPendingStockItems(date ?? undefined, channel), date);
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  /** 按供应商整组备齐：把该分组剩余全部数量一次确认，内部同样按订单时间分配并留痕。 */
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
    const preparation = this.loadPreparation(scope === 'all' ? null : scope, channel || undefined);
    const group = preparation.groups.find(
      (entry) => (entry.kind === 'supplier' || entry.kind === 'accessory') && entry.title === supplier,
    );
    if (!group) {
      throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', `「${supplier}」在当前备货范围没有待备货产品`);
    }
    const confirmedAt = this.now();
    const rows = this.repository.listConfirmableRows(group.items.flatMap((item) => item.orderItemIds));
    const allocations: ConfirmAllocation[] = [];
    for (const row of rows) {
      const remaining = Math.max(0, row.quantity - row.confirmed_quantity);
      if (remaining <= 0) continue;
      allocations.push({
        orderId: row.order_id,
        orderItemId: row.order_item_id,
        quantity: remaining,
        confirmedQuantity: row.confirmed_quantity + remaining,
        confirmedAt,
      });
    }
    if (!allocations.length) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '该供应商已没有待备货数量，请刷新后再试');
    }
    this.repository.setConfirmedQuantities(
      allocations.map((entry) => ({
        orderItemId: entry.orderItemId,
        confirmedQuantity: entry.confirmedQuantity,
        confirmedAt: entry.confirmedAt,
      })),
      confirmedAt,
    );
    const orderIds = [...new Set(allocations.map((entry) => entry.orderId))];
    const settlement = this.settleOrders(orderIds, advanceOrder);
    const advanced = new Set(settlement.advancedOrderIds);
    const itemCount = group.items.length;
    const items = group.items.map((item) => ({
      displayName: item.displayName,
      quantity: item.quantity,
      specs: item.specs.map((spec) => ({ ...spec })),
    }));
    const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
    const orderRecords = orderIds
      .map((orderId) => ({
        orderId,
        orderNo: this.options.orderNumber?.(orderId) ?? '',
        advanced: advanced.has(orderId),
      }))
      .sort((a, b) => Number(b.advanced) - Number(a.advanced));
    const allocationRecords = this.allocationRecords(allocations, advanced);
    const note = (input.note ?? '').trim();
    const id = confirmations.insert({
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note,
      itemCount,
      totalQuantity,
      detailJson: JSON.stringify({ kind: 'supplier', orders: orderRecords, items, allocations: allocationRecords }),
      createdAt: confirmedAt,
    });
    return {
      confirmation: {
        id,
        kind: 'supplier',
        supplier,
        scope,
        channel,
        confirmedAt,
        confirmedBy: actor,
        note,
        itemCount,
        totalQuantity,
        orders: orderRecords,
        items,
        allocations: allocationRecords,
        canUndo: settlement.advancedOrderIds.length === 0,
        undoneAt: '',
        undoneBy: '',
      },
      ...settlement,
    };
  }

  /** 按产品+规格+数量确认：数量按下单时间从早到晚分配到订单行，可只确认部分订单。 */
  confirmItem(input: StockItemConfirmInput, actor: string): StockConfirmationResult {
    const confirmations = this.options.confirmations;
    const advanceOrder = this.options.advanceOrder;
    if (!confirmations || !advanceOrder) {
      throw new StockPreparationError('CONFIRMATION_UNAVAILABLE', '备货确认记录服务尚未配置');
    }
    const supplier = input.supplier.trim();
    const displayName = input.displayName.trim();
    const specification = input.specification.trim();
    const requested = Math.trunc(Number(input.quantity));
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw new StockPreparationError('QUANTITY_INVALID', '备货数量必须是正整数');
    }
    if (!supplier) throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', '供应商不能为空');
    if (!displayName) throw new StockPreparationError('ITEM_NOT_FOUND', '备货产品不能为空');
    const scope = input.date?.trim() && input.date.trim() !== 'all' ? input.date.trim() : 'all';
    const channel = input.channel ?? '';
    const preparation = this.loadPreparation(scope === 'all' ? null : scope, channel || undefined);
    const group = preparation.groups.find(
      (entry) => (entry.kind === 'supplier' || entry.kind === 'missing-supplier' || entry.kind === 'accessory') && entry.title === supplier,
    );
    const item = group?.items.find((entry) => entry.displayName === displayName);
    if (!group || !item) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '该产品已不在当前备货范围，请刷新后再确认');
    }
    const spec = item.specs.find((entry) => entry.specification === specification);
    if (!spec) {
      throw new StockPreparationError('SPEC_NOT_FOUND', '该规格已不在当前备货范围，请刷新后再确认');
    }
    if (requested > spec.quantity) {
      throw new StockPreparationError('QUANTITY_EXCEEDED', `该规格当前待备 ${spec.quantity} 件，本次不能超过待备数量`);
    }

    const confirmedAt = this.now();
    const rows = this.repository.listConfirmableRows(item.orderItemIds, specification);
    const allocations: ConfirmAllocation[] = [];
    let left = requested;
    for (const row of rows) {
      if (left <= 0) break;
      const remaining = Math.max(0, row.quantity - row.confirmed_quantity);
      const take = Math.min(remaining, left);
      if (take <= 0) continue;
      const nextConfirmed = row.confirmed_quantity + take;
      allocations.push({
        orderId: row.order_id,
        orderItemId: row.order_item_id,
        quantity: take,
        confirmedQuantity: nextConfirmed,
        confirmedAt: nextConfirmed >= row.quantity ? confirmedAt : null,
      });
      left -= take;
    }
    if (left > 0) {
      throw new StockPreparationError('QUANTITY_EXCEEDED', `该规格当前只能再分 ${requested - left} 件，请刷新后重试`);
    }

    this.repository.setConfirmedQuantities(
      allocations.map((entry) => ({
        orderItemId: entry.orderItemId,
        confirmedQuantity: entry.confirmedQuantity,
        confirmedAt: entry.confirmedAt,
      })),
      confirmedAt,
    );
    const orderIds = [...new Set(allocations.map((entry) => entry.orderId))];
    const settlement = this.settleOrders(orderIds, advanceOrder);
    const advanced = new Set(settlement.advancedOrderIds);
    const items = [{ displayName, quantity: requested, specs: [{ specification, quantity: requested }] }];
    const orderRecords = orderIds
      .map((orderId) => ({
        orderId,
        orderNo: this.options.orderNumber?.(orderId) ?? '',
        advanced: advanced.has(orderId),
      }))
      .sort((a, b) => Number(b.advanced) - Number(a.advanced));
    const allocationRecords = this.allocationRecords(allocations, advanced);
    const note = (input.note ?? '').trim();
    const id = confirmations.insert({
      supplier,
      scope,
      channel,
      confirmedAt,
      confirmedBy: actor,
      note,
      itemCount: 1,
      totalQuantity: requested,
      detailJson: JSON.stringify({ kind: 'item', orders: orderRecords, items, allocations: allocationRecords }),
      createdAt: confirmedAt,
    });
    return {
      confirmation: {
        id,
        kind: 'item',
        supplier,
        scope,
        channel,
        confirmedAt,
        confirmedBy: actor,
        note,
        itemCount: 1,
        totalQuantity: requested,
        orders: orderRecords,
        items,
        allocations: allocationRecords,
        canUndo: settlement.advancedOrderIds.length === 0,
        undoneAt: '',
        undoneBy: '',
      },
      ...settlement,
    };
  }

  /** 撤销一笔确认：把本次分配的数量从订单行退回；只有涉及订单都还在待备货时才允许。 */
  undoConfirmation(id: number, actor: string): StockConfirmation {
    const confirmations = this.options.confirmations;
    if (!confirmations) {
      throw new StockPreparationError('CONFIRMATION_UNAVAILABLE', '备货确认记录服务尚未配置');
    }
    const record = confirmations.get(id);
    if (!record) throw new StockPreparationError('CONFIRMATION_NOT_FOUND', '确认记录不存在');
    if (record.undoneAt) throw new StockPreparationError('CONFIRMATION_UNDONE', '这笔确认已经撤销过了');
    if (!record.allocations.length) {
      throw new StockPreparationError('CONFIRMATION_LOCKED', '旧确认记录没有分配明细，不能撤销');
    }
    const orderIds = [...new Set(record.allocations.map((entry) => entry.orderId))];
    if (this.repository.countPendingOrders(orderIds) !== orderIds.length) {
      throw new StockPreparationError('CONFIRMATION_LOCKED', '涉及订单已推进或已发货，请先处理订单再撤销');
    }
    const itemIds = [...new Set(record.allocations.map((entry) => entry.orderItemId))];
    const rows = new Map(this.repository.listOrderItemQuantities(itemIds).map((row) => [row.id, row]));
    const entries = record.allocations.map((entry) => {
      const row = rows.get(entry.orderItemId);
      // 订单被回退/重编辑时确认数量已清零：这笔确认不能再扣一次。
      if (!row || row.confirmed_quantity < entry.quantity) {
        throw new StockPreparationError('CONFIRMATION_LOCKED', '订单明细或备货数量已变化，无法撤回这笔确认');
      }
      const nextConfirmed = Math.max(0, row.confirmed_quantity - entry.quantity);
      return {
        orderItemId: entry.orderItemId,
        confirmedQuantity: nextConfirmed,
        confirmedAt: nextConfirmed >= row.quantity ? row.stock_confirmed_at : null,
      };
    });
    const undoneAt = this.now();
    this.repository.setConfirmedQuantities(entries, undoneAt);
    if (!confirmations.markUndone(id, actor, undoneAt)) {
      throw new StockPreparationError('CONFIRMATION_UNDONE', '这笔确认已经撤销过了');
    }
    return confirmations.get(id)!;
  }

  listConfirmations(filters: StockConfirmationFilters = {}): StockConfirmation[] {
    const records = this.options.confirmations?.list(filters) ?? [];
    return records.map((record) => {
      if (!record.canUndo) return record;
      const orderIds = [...new Set(record.allocations.map((entry) => entry.orderId))];
      if (this.repository.countPendingOrders(orderIds) !== orderIds.length) return { ...record, canUndo: false };
      const rows = new Map(this.repository
        .listOrderItemQuantities([...new Set(record.allocations.map((entry) => entry.orderItemId))])
        .map((row) => [row.id, row]));
      const reversible = record.allocations.every((entry) => (rows.get(entry.orderItemId)?.confirmed_quantity ?? 0) >= entry.quantity);
      return reversible ? record : { ...record, canUndo: false };
    });
  }

  /** 备货表就地改名：按当前范围的供应商分组和旧显示名定位，写入报供名称。 */
  renameItem(input: StockRenameInput): { customerProducts: number; products: number; orderItems: number } {
    const date = input.date?.trim() && input.date.trim() !== 'all' ? input.date.trim() : null;
    const supplier = input.supplier.trim();
    const oldName = input.oldName.trim();
    const preparation = this.loadPreparation(date, input.channel || undefined);
    const group = preparation.groups.find(
      (entry) => (entry.kind === 'supplier' || entry.kind === 'missing-supplier' || entry.kind === 'accessory') && entry.title === supplier,
    );
    const item = group?.items.find((entry) => entry.displayName === oldName);
    if (!item) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '该产品已不在当前备货范围，请刷新后再改');
    }
    return this.repository.renameSupplierNames(item.orderItemIds, input.newName.trim(), this.now());
  }

  /** 备货表可选供应商：新建临时供应商时给出已有名称候选。 */
  listSuppliers(): string[] {
    return this.repository.listSupplierNames();
  }

  /**
   * 临时创建/指定供应商：只写订单行，不建系统产品。适用于未关联系统产品的订单行，
   * 以及随主机配件行（配件指定后从「配件」卡片移到对应供应商卡片）。
   */
  assignSupplier(input: StockSupplierAssignInput): StockSupplierAssignResult {
    const supplier = input.supplier.trim();
    const productName = input.productName.trim();
    if (!supplier) throw new StockPreparationError('SUPPLIER_GROUP_NOT_FOUND', '供应商不能为空');
    if (!productName) throw new StockPreparationError('ITEM_NOT_FOUND', '报供产品名称不能为空');
    const orderItemIds = [...new Set(input.orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!orderItemIds.length) throw new StockPreparationError('ITEM_NOT_FOUND', '请选择要指定供应商的产品');
    const rows = this.repository.listSupplierAssignableRows(orderItemIds);
    if (rows.length !== orderItemIds.length) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '部分产品行已不在待备货范围，请刷新后重试');
    }
    if (rows.some((row) => row.linked_product_id != null && Number(row.is_accessory ?? 0) !== 1)) {
      throw new StockPreparationError('ITEM_NOT_ASSIGNABLE', '该产品已关联系统产品，请在系统产品里维护供应商');
    }
    const specMap = new Map<string, string>();
    for (const entry of input.specifications ?? []) {
      specMap.set(String(entry.from ?? '').trim(), String(entry.to ?? '').trim());
    }
    const entries = rows.map((row) => {
      const originalSpec = String(row.specification ?? '').trim();
      const manualActive = String(row.stock_supplier ?? '').trim() !== ''
        && (Number(row.is_accessory ?? 0) === 1 || row.linked_product_id == null);
      const currentSpec = manualActive
        ? (String(row.stock_supplier_spec ?? '').trim() || originalSpec)
        : originalSpec;
      const mapped = specMap.has(currentSpec) ? specMap.get(currentSpec)! : (specMap.get('') ?? '');
      const override = mapped && mapped !== originalSpec ? mapped : '';
      return { orderItemId: row.id, supplier, productName, specification: override };
    });
    const updated = this.repository.setSupplierAssignments(entries, this.now());
    return { updated, supplier, productName };
  }

  /** 解除临时供应商归属，让订单行回到系统产品/配件/未关联产品分组。 */
  clearSupplier(input: StockSupplierClearInput): StockSupplierClearResult {
    const orderItemIds = [...new Set(input.orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!orderItemIds.length) throw new StockPreparationError('ITEM_NOT_FOUND', '请选择要解除归属的产品');
    const updated = this.repository.clearSupplierAssignments(orderItemIds, this.now());
    if (updated <= 0) {
      throw new StockPreparationError('ITEM_NOT_FOUND', '该产品已没有可解除的供应商归属，请刷新后重试');
    }
    return { updated };
  }

  /** 已确认数量落到订单后，整单备齐的推进到已备货；其余仍留在待备货。 */
  private settleOrders(orderIds: number[], advanceOrder: (orderId: number) => void): {
    advancedOrderIds: number[];
    pendingOrderIds: number[];
    failedOrderIds: number[];
  } {
    const advancedOrderIds: number[] = [];
    const pendingOrderIds: number[] = [];
    const failedOrderIds: number[] = [];
    for (const orderId of orderIds) {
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
    return { advancedOrderIds, pendingOrderIds, failedOrderIds };
  }

  private allocationRecords(
    allocations: ConfirmAllocation[],
    advanced: Set<number>,
  ): StockConfirmationAllocation[] {
    return allocations.map((entry) => ({
      orderId: entry.orderId,
      orderNo: this.options.orderNumber?.(entry.orderId) ?? '',
      orderItemId: entry.orderItemId,
      quantity: entry.quantity,
      advanced: advanced.has(entry.orderId),
    }));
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
    const accessory = Number(row.is_accessory ?? 0) === 1;
    const linked = row.product_id != null;
    const manualSupplier = String(row.stock_supplier ?? '').trim();
    // 备货归组按供应商走（随主机配件只影响箱唛，不影响货从哪家供应商来）：
    // 1) 备货页手动指定的临时供应商最优先；2) 关联了系统产品且有供应商 → 对应供应商卡片；
    // 3) 关联了系统产品但没填供应商 → 未填供应商；4) 没关联系统产品：配件进「配件」卡片，其余进「未关联产品」。
    const manualApplies = manualSupplier !== '' && (accessory || !linked);
    const supplier = manualApplies ? manualSupplier : (linked ? String(row.product_supplier ?? '').trim() : '');
    const kind: StockPreparationGroupKind = manualApplies
      ? 'supplier'
      : !linked
        ? (accessory ? 'accessory' : 'unlinked')
        : supplier ? 'supplier' : 'missing-supplier';
    const title = kind === 'accessory'
      ? ACCESSORY_GROUP_TITLE
      : kind === 'unlinked' ? UNLINKED_GROUP_TITLE : kind === 'missing-supplier' ? MISSING_SUPPLIER_GROUP_TITLE : supplier;
    const groupKey = `${kind}\u0000${title}`;
    let group = groupsByKey.get(groupKey);
    if (!group) {
      group = { kind, title, items: [] };
      groupsByKey.set(groupKey, group);
    }

    // 手动指定供应商后优先显示报供产品名；配件仍按订单行品名集中列在「配件」卡片里，其余按报供名称。
    const manualName = manualApplies ? String(row.stock_supplier_product_name ?? '').trim() : '';
    const rawDisplayName = manualName || (kind === 'accessory'
      ? (String(row.item_name ?? '').trim() || pickDisplayName(row))
      : pickDisplayName(row));
    // 默认仍按报供品名聚合（同系统产品若指定了不同报供名则分开报货）。
    // 特例：当组内同时存在「人工指定了报供名的行」与「同系统产品的未指定报供名行（如套装自动展开的组件行）」时，
    // 组件行并入人工指定的品名项，保证「自带 2 电 + 额外 1 电」显示在同一品名同一规格下。
    let itemKeyName = rawDisplayName;
    if (kind !== 'unlinked' && !manualApplies && linked) {
      const manualSib = rows.find((other) => (
        Number(other.order_item_id) !== Number(row.order_item_id)
        && Number(other.product_id ?? 0) === Number(row.product_id)
        && (String(other.product_supplier ?? '').trim() === title || (String(other.stock_supplier ?? '').trim() === title && String(other.stock_supplier ?? '').trim() !== ''))
        && String(other.stock_supplier ?? '').trim() !== ''
      ));
      if (manualSib) {
        itemKeyName = String(manualSib.stock_supplier_product_name ?? '').trim() || rawDisplayName;
      }
    }
    const itemKey = `${groupKey}\u0000${kind === 'unlinked'
      ? row.customer_product_id != null ? `cp${row.customer_product_id}` : `oi${row.order_item_id}`
      : `name:${itemKeyName}`}`;
    const finalDisplayName = itemKeyName;
    const displayName = finalDisplayName;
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
        ...(manualApplies ? { manual: true } : {}),
      };
      itemsByKey.set(itemKey, item);
      group.items.push(item);
    } else {
      if (manualApplies) {
        // 已有项若还没有人工指定名称，采用后来遇到的人工报供名称；已有则保持首次。
        item.manual = true;
      }
      // 名称冲突时优先用客户产品/人工报供名称（更贴近报给供应商的叫法），并跟随该供应商下更常见的报供名。
    }

    // 备货表只显示剩余待备数量：已确认的部分离开卡片。
    const quantity = Math.max(
      0,
      Math.trunc(Number(row.quantity) || 0) - Math.trunc(Number(row.confirmed_quantity) || 0),
    );
    const manualSpec = manualApplies ? String(row.stock_supplier_spec ?? '').trim() : '';
    const specification = manualSpec || String(row.item_specification ?? '').trim();
    // 平台单同步时把 1688 原始规格存在订单行备注里，指定供应商时预填为建议报供规格。
    const platformRemark = String(row.platform ?? '').trim() ? String(row.item_remark ?? '').trim() : '';
    const suggestedSpecification = manualSpec || platformRemark || specification;
    item.quantity += quantity;
    const spec = item.specs.find((entry) => entry.specification === specification);
    if (spec) {
      spec.quantity += quantity;
      if (!spec.suggestedSpecification && suggestedSpecification && suggestedSpecification !== specification) {
        spec.suggestedSpecification = suggestedSpecification;
      }
    } else {
      item.specs.push({
        specification,
        quantity,
        ...(suggestedSpecification && suggestedSpecification !== specification ? { suggestedSpecification } : {}),
      });
    }
    const orderId = Number(row.order_id);
    if (!item.orderIds.includes(orderId)) item.orderIds.push(orderId);
    const orderItemId = Number(row.order_item_id);
    if (!item.orderItemIds.includes(orderItemId)) item.orderItemIds.push(orderItemId);
  }

  const groups = [...groupsByKey.values()];
  const supplierGroups = groups
    .filter((group) => group.kind === 'supplier')
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  const accessoryGroups = groups.filter((group) => group.kind === 'accessory');
  const missingSupplierGroups = groups.filter((group) => group.kind === 'missing-supplier');
  const unlinkedGroups = groups.filter((group) => group.kind === 'unlinked');
  const orderedGroups = [...supplierGroups, ...accessoryGroups, ...missingSupplierGroups, ...unlinkedGroups];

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

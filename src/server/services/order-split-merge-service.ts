import type { CreateOrderInput, DatabaseRepositories, OrderItemInput } from '../db/repositories.js';
import { calculateLineAmountCents } from '../../shared/money.js';
import { isArchivedOrderStatus } from '../../shared/domain.js';
import { normalizeLogisticsMethod } from '../../shared/logistics-method.js';
import type { OrderFinanceSnapshot } from '../db/order-finance-group.js';
import type { FileStore } from '../files/file-store.js';

export interface SplitOrderLineInput {
  orderItemId: number;
  quantity: number;
}

export interface SplitOrderGroupInput {
  items: SplitOrderLineInput[];
}

export interface MergeOrdersInput {
  orderIds: number[];
  masterOrderId: number;
}

export interface SplitOrderResult {
  orderId: number;
  splitOrderIds: number[];
  order: Record<string, unknown>;
  splitOrders: Record<string, unknown>[];
}

/** 可拆分的源状态：所有未发货正式流程状态；拆合后统一回待备货。 */
const SPLIT_SOURCE_STATUSES = new Set([
  'label_pending',
  'pending_stock',
  'pending_packing',
  'ship_pending',
]);

/** 合并只拒绝已归档、已取消和已发货；发货中（已部分发货，仍有尾数）可合并后重走备货/打包。 */
const MERGE_REJECTED_STATUSES = new Set(['merged', 'merged_back', 'split', 'cancelled', 'shipped']);
/** 子单并回主单仍不接受发货中的子单/主单（有发货记录，主单不能变发货中）。 */
const MERGE_CHILD_REJECTED_STATUSES = new Set([...MERGE_REJECTED_STATUSES, 'shipping']);

type OrderDetail = Record<string, unknown>;
type OrderItemRow = Record<string, unknown>;

function numberValue(value: unknown, fallback = 0): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function nullableNumber(value: unknown): number | null {
  return value == null || value === '' ? null : Number(value);
}

function text(value: unknown): string {
  return value == null ? '' : String(value);
}

function itemsOf(detail: OrderDetail): OrderItemRow[] {
  return Array.isArray(detail.items) ? detail.items as OrderItemRow[] : [];
}

function lineAmountCents(row: OrderItemRow, quantity: number): number {
  return calculateLineAmountCents(quantity, numberValue(row.unit_price_cents));
}

function packagingOf(row: OrderItemRow): OrderItemInput['packaging'] {
  if (!Array.isArray(row.packaging) || row.packaging.length === 0) return undefined;
  return row.packaging.map((raw) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      name: text(item.name ?? item.packaging_name ?? row.packaging_name),
      outerLength: numberValue(item.outerLength ?? item.outer_length),
      outerWidth: numberValue(item.outerWidth ?? item.outer_width),
      outerHeight: numberValue(item.outerHeight ?? item.outer_height),
      outerWeight: numberValue(item.outerWeight ?? item.outer_weight),
      packCount: Math.max(1, numberValue(item.packCount ?? item.pack_count, numberValue(row.pack_count, 1))),
    };
  });
}

function itemInput(row: OrderItemRow, quantity: number): OrderItemInput {
  return {
    customerProductId: row.customer_product_id == null ? null : Number(row.customer_product_id),
    productId: row.product_id == null ? null : Number(row.product_id),
    name: text(row.name),
    sku: text(row.sku),
    specification: text(row.specification),
    packagingName: text(row.packaging_name),
    packCount: Math.max(1, numberValue(row.pack_count, 1)),
    quantity,
    unitPriceCents: numberValue(row.unit_price_cents),
    amountCents: lineAmountCents(row, quantity),
    freightPerBoxCents: numberValue(row.freight_per_box_cents),
    machineCostCents: nullableNumber(row.machine_cost_cents),
    batteryCostCents: nullableNumber(row.battery_cost_cents),
    batteryCount: Math.max(0, Math.trunc(numberValue(row.battery_count, 1))),
    chargerCostCents: nullableNumber(row.charger_cost_cents),
    packagingCostCents: nullableNumber(row.packaging_cost_cents),
    accessoryCostCents: nullableNumber(row.accessory_cost_cents),
    otherCostCents: nullableNumber(row.other_cost_cents),
    costConfirmed: numberValue(row.cost_confirmed) === 1,
    packaging: packagingOf(row),
    remark: text(row.remark),
    labelRequirement: text(row.label_requirement),
    isAccessory: numberValue(row.is_accessory) === 1,
    imageRelativePath: row.image_relative_path == null ? null : text(row.image_relative_path) || null,
    platformSpecId: text(row.platform_spec_id),
    platformProductId: text(row.platform_product_id),
    needsStock: row.needs_stock == null ? true : numberValue(row.needs_stock) === 1,
    stockSupplier: text(row.stock_supplier),
    stockSupplierProductName: text(row.stock_supplier_product_name),
    stockSupplierSpec: text(row.stock_supplier_spec),
    bundleGroupKey: text(row.bundle_group_key),
    bundlePerUnit: numberValue(row.bundle_per_unit),
  };
}

function sumNullableCents(values: readonly unknown[]): number | null {
  const parsed = values.map(nullableNumber);
  return parsed.some((value) => value != null)
    ? parsed.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : null;
}

/**
 * 订单拆分/合并服务端能力。
 * 所有写操作都包在一个事务里（repositories 内部事务会自动复用当前连接事务），
 * 财务只挂在主单上，拆分单/被合并单保留记录但 order_finance 清零。
 */
export class OrderSplitMergeService {
  constructor(private readonly options: { repositories: DatabaseRepositories; fileStore?: FileStore }) {}

  private get repositories(): DatabaseRepositories {
    return this.options.repositories;
  }

  split(orderId: number, groups: readonly SplitOrderGroupInput[]): SplitOrderResult | undefined {
    if (groups.length < 2) throw new Error('拆分至少需要生成两张子单');
    const copiedPaths: string[] = [];
    let removedMasterFiles: string[] = [];
    try {
      const result = this.repositories.runInTransaction(() => {
        const detail = this.getDetail(orderId);
        if (!detail) return undefined;
        if (detail.split_from_order_id != null || detail.finance_master_order_id != null) {
          throw new Error('拆分子单不能再次拆分');
        }
        const status = text(detail.status);
        if (!SPLIT_SOURCE_STATUSES.has(status)) {
          throw new Error('当前订单状态不能拆分；已拆分、发货中或已发货的订单不能拆分');
        }
        // 合并过的订单可以再次拆分：merged / merged_back 的归档子单不算“已有拆分子单”。
        if (this.repositories.hasActiveFinanceChildren(orderId)) throw new Error('该订单已有拆分子单，不能再次拆分');
        const rows = itemsOf(detail);
        this.assertNoShipment(orderId, rows, '拆分');

        const originalFinance = this.repositories.getOrderFinanceRecord(orderId);
        if (!originalFinance) throw new Error('订单财务数据不存在，不能拆分');
        const originalShippingCents = numberValue(detail.shipping_cents);
        const originalAmountCents = rows.reduce((sum, row) => sum + lineAmountCents(row, numberValue(row.quantity)), 0) + originalShippingCents;

        const rowById = new Map(rows.map((row) => [Number(row.id), row]));
        const allocations = groups.map(() => new Map<number, number>());
        const totals = new Map<number, number>();
        groups.forEach((group, index) => {
          if (!Array.isArray(group.items) || group.items.length === 0) throw new Error(`子单 ${index + 1} 没有产品`);
          const allocation = allocations[index];
          for (const line of group.items) {
            const orderItemId = Number(line.orderItemId);
            const quantity = Number(line.quantity);
            if (!Number.isSafeInteger(orderItemId) || orderItemId <= 0) throw new Error('orderItemId 必须是正整数');
            if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('拆分数量必须是正整数');
            if (allocation.has(orderItemId)) throw new Error(`子单 ${index + 1} 存在重复产品行`);
            const row = rowById.get(orderItemId);
            if (!row) throw new Error('拆分明细包含不属于该订单的产品行');
            const available = numberValue(row.quantity);
            if (quantity > available) throw new Error(`拆分数量不能超过该行原数量（最多 ${available}）`);
            allocation.set(orderItemId, quantity);
            totals.set(orderItemId, (totals.get(orderItemId) ?? 0) + quantity);
          }
        });
        for (const row of rows) {
          const originalQuantity = numberValue(row.quantity);
          if ((totals.get(Number(row.id)) ?? 0) !== originalQuantity) {
            throw new Error(`产品行「${text(row.name)}」的数量必须全部分配到子单`);
          }
        }
        const groupItems = allocations.map((allocation) => rows.flatMap((row) => {
          const quantity = allocation.get(Number(row.id)) ?? 0;
          return quantity > 0 ? [itemInput(row, quantity)] : [];
        }));

        // 主单不再保留产品：先冲销标贴 consume 并删掉旧箱唛，产品行附件复制到子单后从主单移除。
        this.repositories.deleteStickerConsumeTransactions([orderId]);
        this.repositories.deleteCartonLabelsForOrders([orderId]);
        const sourceContracts = Array.isArray(detail.contracts) ? detail.contracts as Record<string, unknown>[] : [];
        const splitOrderIds: number[] = [];
        for (const items of groupItems) {
          const amountCents = items.reduce((sum, item) => sum + (item.amountCents ?? 0), 0);
          const splitOrder = this.repositories.createOrder(this.splitOrderInput(detail, items, amountCents)) as OrderDetail;
          const splitOrderId = Number(splitOrder.id);
          splitOrderIds.push(splitOrderId);
          this.repositories.zeroOrderFinance(splitOrderId);
          this.repositories.setOrderArchiveLinks(splitOrderId, {
            splitFromOrderId: orderId,
            mergedIntoOrderId: null,
            financeMasterOrderId: orderId,
          });
          this.repositories.updateOrderStatus(splitOrderId, 'pending_stock');
          const productIds = new Set(items.flatMap((item) => item.customerProductId == null ? [] : [item.customerProductId]));
          this.copyLineAttachments(splitOrderId, sourceContracts, productIds, copiedPaths);
        }
        removedMasterFiles = this.repositories.deleteLineContractsForOrder(orderId);
        this.repositories.clearOrderItemsAndSetAmount(orderId, originalAmountCents);
        this.repositories.updateOrderStatus(orderId, 'split');
        this.repositories.clearOrderLabelPrintedAt([orderId, ...splitOrderIds]);
        // 主单保留原应收与全部财务记录，子单财务清零并读取主单。
        this.repositories.restoreOrderFinance(orderId, originalFinance);

        return {
          orderId,
          splitOrderIds,
          order: this.getDetail(orderId) as OrderDetail,
          splitOrders: splitOrderIds.map((id) => this.getDetail(id) as OrderDetail),
        };
      });
      const fileStore = this.options.fileStore;
      if (fileStore) {
        for (const path of removedMasterFiles) void fileStore.deleteFile(path).catch(() => undefined);
      }
      return result;
    } catch (error) {
      this.cleanupCopiedFiles(copiedPaths);
      throw error;
    }
  }

  merge(orderIds: readonly number[], masterOrderId: number): Record<string, unknown> | undefined {
    const copiedPaths: string[] = [];
    try {
      return this.repositories.runInTransaction(() => {
        const ids = [...new Set(orderIds.map(Number))];
        if (ids.length < 1) throw new Error('至少选择一张订单');
        if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error('订单 ID 必须是正整数');
        if (!Number.isSafeInteger(masterOrderId) || masterOrderId <= 0) throw new Error('主单 ID 必须是正整数');
        const details = ids.map((id) => this.getDetail(id));
        if (details.some((detail) => !detail)) throw new Error('所选订单不存在');
        const masterDetail = this.getDetail(masterOrderId);
        if (!masterDetail) throw new Error('主单不存在');
        const rows = details as OrderDetail[];

        // 拆分子单合并：不选一张子单当财务主单，而是把产品全部并回原主单。
        const mergeBackToMaster = rows.every((detail) => Number(detail.split_from_order_id) === masterOrderId
          && Number(detail.finance_master_order_id) === masterOrderId);
        if (mergeBackToMaster) {
          return this.mergeChildrenToMaster(masterDetail, rows, copiedPaths);
        }

        if (ids.length < 2) throw new Error('合并至少需要选择两张订单');
        if (!ids.includes(masterOrderId)) throw new Error('主单必须是所选订单中的一张');
        const snapshots: OrderFinanceSnapshot[] = ids.map((id) => {
          const snapshot = this.repositories.getOrderFinanceRecord(id);
          if (!snapshot) throw new Error(`订单 ${id} 缺少财务数据，不能合并`);
          return snapshot;
        });

        rows.forEach((detail, index) => {
          const status = text(detail.status);
          if (MERGE_REJECTED_STATUSES.has(status)) {
            throw new Error(`订单 ${text(detail.order_no)} 当前状态不能合并`);
          }
          if (status === 'shipping') {
            // 发货中：允许已有发货记录，但必须是还有剩余尾数的部分发货单。
            if (!itemsOf(detail).some((row) => numberValue(row.quantity) - numberValue(row.shipped_quantity) > 0)) {
              throw new Error(`订单 ${text(detail.order_no)} 已全部发完，不能参与合并`);
            }
          } else {
            this.assertNoShipment(ids[index], itemsOf(detail), '合并');
          }
          if (detail.finance_master_order_id != null || detail.merged_into_order_id != null) {
            throw new Error(`订单 ${text(detail.order_no)} 已关联拆分/合并单，不能再合并`);
          }
          if (this.repositories.hasFinanceChildren(ids[index])) {
            throw new Error(`订单 ${text(detail.order_no)} 已有拆分/合并单，不能再合并`);
          }
        });
        const master = rows[ids.indexOf(masterOrderId)];
        rows.forEach((detail) => {
          if (!this.sameCustomer(master, detail)) throw new Error('只能合并同一客户的订单');
          if (text(master.channel) !== text(detail.channel)) throw new Error('只能合并同一渠道的订单');
          if (text(master.recipient_name).trim() !== text(detail.recipient_name).trim()
            || text(master.recipient_info).trim() !== text(detail.recipient_info).trim()) {
            throw new Error('只能合并收件人和收件信息完全一致的订单');
          }
        });

        // 主单产品行在前，其余订单按传入顺序并入；各自价格、成本、备注和包装快照保持原样。
        const orderedDetails = [master, ...rows.filter((_, index) => ids[index] !== masterOrderId)];
        const mergedItems: OrderItemInput[] = [];
        const oldRowsInOrder: OrderItemRow[] = [];
        const shippedByOldItem = new Map<number, number>();
        for (const detail of orderedDetails) {
          for (const row of itemsOf(detail)) {
            mergedItems.push(itemInput(row, numberValue(row.quantity)));
            oldRowsInOrder.push(row);
            shippedByOldItem.set(Number(row.id), Math.max(0, numberValue(row.shipped_quantity)));
          }
        }
        // updateOrder 会重建主单产品行；先抓取发货明细对应的旧行 id，合并后映射到新行。
        const hasShipments = rows.some((detail, index) => text(detail.status) === 'shipping'
          || this.repositories.hasOrderShipments(ids[index]));
        const shipmentItemLinks = hasShipments ? this.repositories.listShipmentItemLinksForOrders(ids) : [];
        const shippingCents = rows.reduce((sum, detail) => sum + numberValue(detail.shipping_cents), 0);
        const mergedAmountCents = mergedItems.reduce<number>((sum, item) => sum + (item.amountCents ?? 0), 0) + shippingCents;
        const otherCostNotes = [...new Set(rows.map((detail) => text(detail.other_cost_note).trim()).filter(Boolean))];

        this.repositories.deleteStickerConsumeTransactions(ids);
        this.repositories.deleteCartonLabelsForOrders(ids);

        const updatedMaster = this.repositories.updateOrder(masterOrderId, this.updatedHeaderInput(master, mergedItems, {
          amountCents: mergedAmountCents,
          shippingCents,
          logisticsCostCents: sumNullableCents(rows.map((detail) => detail.logistics_cost_cents)),
          labelCostCents: sumNullableCents(rows.map((detail) => detail.label_cost_cents)),
          otherCostCents: sumNullableCents(rows.map((detail) => detail.other_cost_cents)),
          otherCostNote: otherCostNotes.join('；'),
          costConfirmed: rows.every((detail) => numberValue(detail.cost_confirmed) === 1),
        })) as OrderDetail | undefined;
        if (!updatedMaster) throw new Error('主单不存在');
        const newItems = itemsOf(updatedMaster);
        if (newItems.length !== oldRowsInOrder.length) throw new Error('合并后产品行数量不一致');
        const itemRemap = new Map<number, number>();
        oldRowsInOrder.forEach((row, index) => itemRemap.set(Number(row.id), Number(newItems[index].id)));
        // 发货记录改挂主单、明细行映射到新行；恢复各行已发数量并清空备货确认，主单回待备货重新确认剩余。
        this.repositories.applyMergedShipments(masterOrderId, ids, itemRemap, shippedByOldItem, shipmentItemLinks);
        // 箱唛按剩余待发数量重出（已发完的行不出；同产品/多产品尾箱在主单内自然合并）。
        this.repositories.regenerateAutomaticLabelsForRemaining(masterOrderId);
        const mergedProductIds = new Set(mergedItems.flatMap((item) => item.customerProductId == null ? [] : [item.customerProductId]));
        const nonMasterContracts = rows
          .filter((detail) => Number(detail.id) !== masterOrderId)
          .flatMap((detail) => Array.isArray(detail.contracts) ? detail.contracts as Record<string, unknown>[] : []);
        this.copyLineAttachments(masterOrderId, nonMasterContracts, mergedProductIds, copiedPaths);
        // 拆合涉及的订单统一回到待备货，重新确认备货、打包、箱唛和标贴。
        this.repositories.updateOrderStatus(masterOrderId, 'pending_stock');

        for (const id of ids) {
          if (id === masterOrderId) continue;
          this.repositories.setOrderArchiveLinks(id, {
            mergedIntoOrderId: masterOrderId,
            financeMasterOrderId: masterOrderId,
          });
          // 保留原 items 供审计，只把状态归档并删除当前箱唛，不再参与备货/发货。
          this.repositories.updateOrderStatus(id, 'merged');
        }
        // 所有被选订单的财务快照汇总到主单，非主单 order_finance 清零；收款/发票/退款记录不搬移。
        this.repositories.aggregateOrderFinance(masterOrderId, snapshots);
        this.repositories.clearOrderLabelPrintedAt(ids);
        return this.getDetail(masterOrderId);
      });
    } catch (error) {
      this.cleanupCopiedFiles(copiedPaths);
      throw error;
    }
  }

  /** 子单合并回原主单：产品、数量归主单，子单归档；财务和单号仍归主单。 */
  private mergeChildrenToMaster(
    master: OrderDetail,
    children: readonly OrderDetail[],
    copiedPaths: string[],
  ): OrderDetail {
    const masterId = Number(master.id);
    const masterStatus = text(master.status);
    if (master.merged_into_order_id != null || master.finance_master_order_id != null) {
      throw new Error('主单已关联拆分/合并单，不能接收子单');
    }
    if (masterStatus === 'merged' || masterStatus === 'merged_back' || masterStatus === 'cancelled' || masterStatus === 'shipping' || masterStatus === 'shipped') {
      throw new Error('主单当前状态不能接收子单；请先撤销发货');
    }
    this.assertNoShipment(masterId, itemsOf(master), '合并');

    const childIds = children.map((detail) => Number(detail.id));
    children.forEach((detail) => {
      const status = text(detail.status);
      if (MERGE_CHILD_REJECTED_STATUSES.has(status)) throw new Error(`子单 ${text(detail.order_no)} 当前状态不能合并`);
      this.assertNoShipment(Number(detail.id), itemsOf(detail), '合并');
      if (detail.merged_into_order_id != null) throw new Error(`子单 ${text(detail.order_no)} 已合并，不能再次合并`);
      if (Number(detail.split_from_order_id) !== masterId || Number(detail.finance_master_order_id) !== masterId) {
        throw new Error('只能合并同一主单下的子单');
      }
      if (this.repositories.hasFinanceChildren(Number(detail.id))) throw new Error('子单存在下级关联，不能合并');
      if (!this.sameCustomer(master, detail)) throw new Error('子单客户与主单不一致');
      if (text(master.channel) !== text(detail.channel)) throw new Error('子单渠道与主单不一致');
      if (text(master.recipient_name).trim() !== text(detail.recipient_name).trim()
        || text(master.recipient_info).trim() !== text(detail.recipient_info).trim()) {
        throw new Error('子单收件信息与主单不一致');
      }
    });

    const mergedItems: OrderItemInput[] = [];
    for (const row of itemsOf(master)) mergedItems.push(itemInput(row, numberValue(row.quantity)));
    for (const child of children) {
      for (const row of itemsOf(child)) mergedItems.push(itemInput(row, numberValue(row.quantity)));
    }
    const shippingCents = numberValue(master.shipping_cents);
    const amountCents = mergedItems.reduce((sum, item) => sum + (item.amountCents ?? 0), 0) + shippingCents;
    // 子单补录的整单费用随产品行一起并回主单，否则合并后成本会凭空少一块。
    const mergedOrderCosts = [master, ...children];
    const otherCostNotes = [...new Set(mergedOrderCosts.map((detail) => text(detail.other_cost_note).trim()).filter(Boolean))];

    this.repositories.deleteStickerConsumeTransactions([masterId, ...childIds]);
    this.repositories.deleteCartonLabelsForOrders([masterId, ...childIds]);
    this.repositories.updateOrder(masterId, this.updatedHeaderInput(master, mergedItems, {
      amountCents,
      shippingCents,
      logisticsCostCents: sumNullableCents(mergedOrderCosts.map((detail) => detail.logistics_cost_cents)),
      labelCostCents: sumNullableCents(mergedOrderCosts.map((detail) => detail.label_cost_cents)),
      otherCostCents: sumNullableCents(mergedOrderCosts.map((detail) => detail.other_cost_cents)),
      otherCostNote: otherCostNotes.join('；'),
      // 主单本身没有产品行，成本完整与否取决于子单是否都勾了「整单成本已核对」。
      costConfirmed: children.every((detail) => numberValue(detail.cost_confirmed) === 1),
    }));
    const mergedProductIds = new Set(mergedItems.flatMap((item) => item.customerProductId == null ? [] : [item.customerProductId]));
    const childContracts = children.flatMap((detail) => Array.isArray(detail.contracts) ? detail.contracts as Record<string, unknown>[] : []);
    this.copyLineAttachments(masterId, childContracts, mergedProductIds, copiedPaths);
    this.repositories.updateOrderStatus(masterId, 'pending_stock');

    for (const childId of childIds) {
      this.repositories.zeroOrderFinance(childId);
      this.repositories.setOrderArchiveLinks(childId, {
        mergedIntoOrderId: masterId,
        financeMasterOrderId: masterId,
        splitFromOrderId: null,
      });
      this.repositories.updateOrderStatus(childId, 'merged_back');
    }
    this.repositories.clearOrderLabelPrintedAt([masterId, ...childIds]);
    return this.getDetail(masterId) as OrderDetail;
  }

  /** 合并入口：返回当前订单能否合并、不能合并的原因，以及同客户同地址的可选订单。 */
  mergeCandidates(orderId: number): {
    orderId: number;
    canMerge: boolean;
    reason: string;
    candidates: Array<Record<string, unknown>>;
  } | undefined {
    const detail = this.getDetail(orderId);
    if (!detail) return undefined;
    const status = text(detail.status);
    const splitChild = detail.split_from_order_id != null && detail.finance_master_order_id != null;
    let reason = '';
    if (isArchivedOrderStatus(status)) reason = '已归档的订单（合并/拆分/取消）不能参与新的合并';
    else if (status === 'shipped') reason = '已发货订单不能合并';
    else if (splitChild) {
      // 拆分子单只能和同一主单下的其他子单一起合并回主单；子单已有发货记录的不能并回。
      if (status === 'shipping' || this.repositories.hasOrderShipments(orderId)
        || itemsOf(detail).some((row) => numberValue(row.shipped_quantity) > 0)) {
        reason = '发货中的订单不能合并；请先撤销发货记录';
      } else if (detail.merged_into_order_id != null) {
        reason = '该子单已合并，不能再次合并';
      }
      return {
        orderId,
        canMerge: !reason,
        reason,
        candidates: reason ? [] : this.repositories.listSplitSiblingCandidates(orderId),
      };
    } else if (status === 'shipping') {
      // 发货中（已部分发货）允许和同客户同地址的其他订单合并，尾数在合并后主单内一起装箱。
      if (!itemsOf(detail).some((row) => numberValue(row.quantity) - numberValue(row.shipped_quantity) > 0)) {
        reason = '订单已全部发完，不能合并';
      } else if (detail.finance_master_order_id != null || detail.merged_into_order_id != null) {
        reason = '订单已关联拆分/合并单，不能再合并';
      } else if (this.repositories.hasFinanceChildren(orderId)) {
        reason = '订单已有拆分/合并单，不能再合并；请从主单操作';
      }
    } else if (this.repositories.hasOrderShipments(orderId) || itemsOf(detail).some((row) => numberValue(row.shipped_quantity) > 0)) {
      reason = '已有发货记录的订单不能合并';
    } else if (detail.finance_master_order_id != null || detail.merged_into_order_id != null) {
      reason = '订单已关联拆分/合并单，不能再合并';
    } else if (this.repositories.hasFinanceChildren(orderId)) {
      reason = '订单已有拆分/合并单，不能再合并；请从主单操作';
    }
    return {
      orderId,
      canMerge: !reason,
      reason,
      candidates: reason ? [] : this.repositories.listMergeCandidateOrders(orderId),
    };
  }

  /** 产品行附件随产品行走：拆出/并入时复制物理文件并在目标订单补一条附件记录。 */
  private copyLineAttachments(
    targetOrderId: number,
    sourceContracts: readonly Record<string, unknown>[],
    productIds: ReadonlySet<number>,
    copiedPaths: string[],
  ): void {
    const fileStore = this.options.fileStore;
    if (!fileStore) return;
    for (const contract of sourceContracts) {
      const sourceProductId = contract.source_customer_product_id == null ? null : Number(contract.source_customer_product_id);
      if (sourceProductId == null || !productIds.has(sourceProductId)) continue;
      if (!text(contract.relative_path).startsWith('order-item-requirements/')) continue;
      const stored = fileStore.copyFileSync(
        text(contract.relative_path),
        'order-item-requirement',
        text(contract.original_name) || '产品资料',
        text(contract.mime_type) || 'application/octet-stream',
      );
      try {
        this.repositories.addOrderContract(targetOrderId, {
          ...stored,
          category: text(contract.category) || 'other',
          sourceCustomerProductId: sourceProductId,
        });
        copiedPaths.push(stored.relativePath);
      } catch (error) {
        void fileStore.deleteFile(stored.relativePath);
        throw error;
      }
    }
  }

  private cleanupCopiedFiles(paths: readonly string[]): void {
    const fileStore = this.options.fileStore;
    if (!fileStore || !paths.length) return;
    for (const path of paths) void fileStore.deleteFile(path).catch(() => undefined);
  }

  private getDetail(orderId: number): OrderDetail | undefined {
    return this.repositories.getOrderDetail(orderId) as OrderDetail | undefined;
  }

  private assertNoShipment(orderId: number, rows: readonly OrderItemRow[], action: string): void {
    if (this.repositories.hasOrderShipments(orderId)) {
      throw new Error(`订单已有发货记录，不能${action}`);
    }
    if (rows.some((row) => numberValue(row.shipped_quantity) > 0)) {
      throw new Error(`订单已有已发数量，不能${action}`);
    }
  }

  private sameCustomer(left: OrderDetail, right: OrderDetail): boolean {
    const leftId = left.customer_id == null ? null : Number(left.customer_id);
    const rightId = right.customer_id == null ? null : Number(right.customer_id);
    if (leftId !== rightId) return false;
    if (leftId != null) return true;
    // 临时客户没有 customer_id，只能按名称快照判断。
    const leftName = text(left.customer_name).trim().toLowerCase();
    const rightName = text(right.customer_name).trim().toLowerCase();
    return leftName === rightName;
  }

  /** 拆分单：复制订单头元数据，运费记 0；产品和成本快照原样带入。 */
  private splitOrderInput(detail: OrderDetail, items: OrderItemInput[], amountCents: number): CreateOrderInput {
    return {
      orderNo: '',
      orderedAt: text(detail.ordered_at),
      customerId: detail.customer_id == null ? null : Number(detail.customer_id),
      customerName: text(detail.customer_name),
      customerContactName: text(detail.customer_contact_name),
      customerContactPhone: text(detail.customer_contact_phone),
      customerShippingInfo: text(detail.customer_shipping_info),
      recipientName: text(detail.recipient_name),
      recipientInfo: text(detail.recipient_info),
      amount: amountCents / 100,
      amountCents,
      shippingCents: 0,
      logisticsCostCents: null,
      labelCostCents: null,
      otherCostCents: null,
      otherCostNote: '',
      costConfirmed: false,
      trackingNo: '',
      paymentNote: '',
      orderDetail: text(detail.order_detail),
      remark: text(detail.remark),
      channel: text(detail.channel) || 'offline',
      logisticsMethod: normalizeLogisticsMethod(detail.logistics_method),
      settlementType: text(detail.settlement_type) || 'corporate',
      personalInvoice: numberValue(detail.personal_invoice) === 1,
      companyId: detail.company_id == null ? null : Number(detail.company_id),
      paymentPolicy: text(detail.payment_policy) || 'before_ship',
      depositPercent: numberValue(detail.deposit_percent),
      creditDays: numberValue(detail.credit_days),
      items,
    };
  }

  /** 原单/主单保留订单头，只按新的产品行和金额重排箱唛与财务。 */
  private updatedHeaderInput(
    detail: OrderDetail,
    items: OrderItemInput[],
    overrides: {
      amountCents: number;
      shippingCents: number;
      logisticsCostCents?: number | null;
      labelCostCents?: number | null;
      otherCostCents?: number | null;
      otherCostNote?: string;
      costConfirmed?: boolean;
    },
  ): CreateOrderInput {
    return {
      orderNo: text(detail.order_no),
      orderedAt: text(detail.ordered_at),
      customerId: detail.customer_id == null ? null : Number(detail.customer_id),
      customerName: text(detail.customer_name),
      customerContactName: text(detail.customer_contact_name),
      customerContactPhone: text(detail.customer_contact_phone),
      customerShippingInfo: text(detail.customer_shipping_info),
      recipientName: text(detail.recipient_name),
      recipientInfo: text(detail.recipient_info),
      amount: overrides.amountCents / 100,
      amountCents: overrides.amountCents,
      shippingCents: overrides.shippingCents,
      logisticsCostCents: overrides.logisticsCostCents === undefined
        ? nullableNumber(detail.logistics_cost_cents)
        : overrides.logisticsCostCents,
      labelCostCents: overrides.labelCostCents === undefined
        ? nullableNumber(detail.label_cost_cents)
        : overrides.labelCostCents,
      otherCostCents: overrides.otherCostCents === undefined
        ? nullableNumber(detail.other_cost_cents)
        : overrides.otherCostCents,
      otherCostNote: overrides.otherCostNote === undefined ? text(detail.other_cost_note) : overrides.otherCostNote,
      costConfirmed: overrides.costConfirmed === undefined
        ? numberValue(detail.cost_confirmed) === 1
        : overrides.costConfirmed,
      trackingNo: text(detail.tracking_no),
      paymentNote: text(detail.payment_note),
      orderDetail: text(detail.order_detail),
      remark: text(detail.remark),
      channel: text(detail.channel) || 'offline',
      logisticsMethod: normalizeLogisticsMethod(detail.logistics_method),
      settlementType: text(detail.settlement_type) || 'corporate',
      personalInvoice: numberValue(detail.personal_invoice) === 1,
      companyId: detail.company_id == null ? null : Number(detail.company_id),
      paymentPolicy: text(detail.payment_policy) || 'before_ship',
      depositPercent: numberValue(detail.deposit_percent),
      creditDays: numberValue(detail.credit_days),
      items,
    };
  }
}

export function createOrderSplitMergeService(options: { repositories: DatabaseRepositories; fileStore?: FileStore }): OrderSplitMergeService {
  return new OrderSplitMergeService(options);
}

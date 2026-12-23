/** 同一品名下按规格汇总的数量。 */
export interface StockPreparationSpec {
  specification: string;
  quantity: number;
  /** 指定供应商弹窗里的建议报供规格（平台单取原始规格），仅作预填。 */
  suggestedSpecification?: string;
}

/** 按供应商聚合后的备货产品行。 */
export interface StockPreparationItem {
  /** 聚合键：已关联系统产品时为其 id，未关联时为 null（此时按客户产品聚合）。 */
  systemProductId: number | null;
  customerProductId: number | null;
  /** 平台订单行（1688）：未关联时可在备货表里手动关联系统产品。 */
  platform?: boolean;
  platformProductId?: string;
  platformSpecId?: string;
  /** 显示名：供应商产品名称 → 系统产品名 → 订单快照名。 */
  displayName: string;
  /** 同品名多订单合并后的总数量。 */
  quantity: number;
  /** 同品名下按规格汇总的数量（同规格累加，不同规格并列）。 */
  specs: StockPreparationSpec[];
  /** 贡献该产品的待备货订单 id（去重），用于分供应商/整页确认备货。 */
  orderIds: number[];
  /** 贡献该产品的订单产品行 id（去重），供应商确认时逐行标记为已备货。 */
  orderItemIds: number[];
  /** 是否通过备货表手动指定了临时供应商（未写入系统产品库）。 */
  manual?: boolean;
}

/** 为未关联系统产品的订单行（或配件行）临时指定供应商与报供口径。 */
export interface StockSupplierAssignInput {
  orderItemIds: number[];
  supplier: string;
  productName: string;
  /** 当前规格 → 报供规格；未出现的规格沿用订单行原规格。 */
  specifications?: Array<{ from: string; to: string }>;
}

export interface StockSupplierAssignResult {
  updated: number;
  supplier: string;
  productName: string;
}

export interface StockSupplierClearInput {
  orderItemIds: number[];
}

export interface StockSupplierClearResult {
  updated: number;
}

export type StockPreparationGroupKind = 'supplier' | 'accessory' | 'missing-supplier' | 'unlinked';

export interface StockPreparationGroup {
  kind: StockPreparationGroupKind;
  /** 分组标题：供应商名，或「未填供应商」「未关联产品」。 */
  title: string;
  items: StockPreparationItem[];
  /** 当前筛选范围内该供应商最近一次确认备货的时间与操作人。 */
  lastConfirmedAt?: string;
  lastConfirmedBy?: string;
  lastConfirmedOrderCount?: number;
}

export interface StockPreparation {
  /** 'all' 或 YYYY-MM-DD（按订单下单日期过滤）。 */
  scope: string;
  orderCount: number;
  supplierCount: number;
  itemCount: number;
  totalQuantity: number;
  groups: StockPreparationGroup[];
}

/** 备货明细行文本：名称（规格 × 数量，规格 × 数量）。 */
export function formatStockItemLine(item: StockPreparationItem): string {
  const specs = item.specs.length
    ? item.specs.map((spec) => `${spec.specification ? `${spec.specification} × ` : '× '}${spec.quantity}`).join('，')
    : `× ${item.quantity}`;
  return `${item.displayName}（${specs}）`;
}

/** 送货单抬头：同一供应商只写一次，产品之间用逗号分隔。 */
export const SUPPLIER_SLIP_PREFIX = '高：';

/** 同一供应商的备货明细压成一行：高：产品A（规格 × 数量），产品B（规格 × 数量）。 */
export function formatStockGroupLine(group: StockPreparationGroup): string {
  return `${SUPPLIER_SLIP_PREFIX}${group.items.map(formatStockItemLine).join('，')}`;
}

/** 供应商备货确认记录里的一笔订单。 */
export interface StockConfirmationOrder {
  orderId: number;
  orderNo: string;
  /** 本次确认是否已把该订单推进到「已备货」。 */
  advanced: boolean;
}

/** 供应商备货确认记录里的产品快照。 */
export interface StockConfirmationItem {
  displayName: string;
  quantity: number;
  specs: StockPreparationSpec[];
}

/** 一笔确认实际分配到某张订单行的数量。 */
export interface StockConfirmationAllocation {
  orderId: number;
  orderNo: string;
  orderItemId: number;
  quantity: number;
  /** 这张订单是否因本次确认整单备齐、已推进到已备货。 */
  advanced: boolean;
}

export interface StockConfirmation {
  id: number;
  /** supplier=供应商整组备齐；item=按产品规格数量确认。旧记录按 supplier 处理。 */
  kind: 'supplier' | 'item';
  supplier: string;
  /** 'all' 或 YYYY-MM-DD，与备货表筛选范围一致。 */
  scope: string;
  /** '' 表示全部渠道，否则 online/offline。 */
  channel: string;
  confirmedAt: string;
  confirmedBy: string;
  note: string;
  itemCount: number;
  totalQuantity: number;
  orders: StockConfirmationOrder[];
  items: StockConfirmationItem[];
  /** 有分配明细的记录才可撤销；旧整组记录为空。 */
  allocations: StockConfirmationAllocation[];
  canUndo: boolean;
  undoneAt: string;
  undoneBy: string;
}

/** 备货表按产品+规格+数量确认：数量由服务端按下单时间分配给订单行。 */
export interface StockItemConfirmInput {
  /** 'all' 或 YYYY-MM-DD。 */
  date?: string | null;
  /** ''/缺省表示全部渠道。 */
  channel?: string;
  /** 供应商分组标题，含「未填供应商」。 */
  supplier: string;
  displayName: string;
  specification: string;
  quantity: number;
  note?: string;
}

/** 备货表就地修改报供名称：按当前筛选范围 + 供应商 + 旧显示名定位。 */
export interface StockRenameInput {
  /** 'all' 或 YYYY-MM-DD。 */
  date?: string | null;
  /** ''/缺省表示全部渠道。 */
  channel?: string;
  supplier: string;
  oldName: string;
  newName: string;
}

export interface StockConfirmationInput {
  date?: string;
  channel?: 'online' | 'offline';
  supplier: string;
  note?: string;
}

export interface StockConfirmationResult {
  confirmation: StockConfirmation;
  /** 本次确认后整单备齐、已推进到「已备货」的订单。 */
  advancedOrderIds: number[];
  /** 本次只标记了该供应商的产品，仍在等其余供应商/分组备齐的订单。 */
  pendingOrderIds: number[];
  /** 整单已备齐但推进失败（如先款后货未收齐）的订单。 */
  failedOrderIds: number[];
}

export interface SupplierStockConfirmPlan {
  /** 本次确认后该订单不再有未备产品，可推进到已备货。 */
  advanceOrderIds: number[];
  /** 还涉及其他供应商/待补全分组：本次只标记该供应商的产品，订单继续留在待备货。 */
  pendingOrderIds: number[];
}

/** 单个供应商确认备货时，按订单剩余明细判断哪些订单可以整单推进。 */
export function planSupplierStockConfirm(groups: StockPreparationGroup[], target: StockPreparationGroup): SupplierStockConfirmPlan {
  const groupCountByOrder = new Map<number, number>();
  for (const group of groups) {
    const orderIds = new Set<number>();
    for (const item of group.items) for (const orderId of item.orderIds) orderIds.add(orderId);
    for (const orderId of orderIds) groupCountByOrder.set(orderId, (groupCountByOrder.get(orderId) ?? 0) + 1);
  }
  const targetOrderIds = new Set<number>();
  for (const item of target.items) for (const orderId of item.orderIds) targetOrderIds.add(orderId);
  const advanceOrderIds: number[] = [];
  const pendingOrderIds: number[] = [];
  for (const orderId of targetOrderIds) {
    if ((groupCountByOrder.get(orderId) ?? 0) <= 1) advanceOrderIds.push(orderId);
    else pendingOrderIds.push(orderId);
  }
  return { advanceOrderIds, pendingOrderIds };
}

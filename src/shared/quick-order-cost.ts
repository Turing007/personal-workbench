/** 快速单成本明细：完整保留用户统计表里的费用项，便于回看和再次编辑。 */

export interface QuickCostLine {
  id: string;
  /** 销售明细（品名/规格描述）。 */
  name: string;
  quantity: number;
  /** 裸机成本单价。 */
  bareUnitCents: number | null;
  /** 电池单价（每块/每节，按用户口径）。 */
  batteryUnitCents: number | null;
  batteryCount: number;
  chargerUnitCents: number | null;
  chargerCount: number;
  /** 配件单价，总价 = 单价 × 数量。 */
  accessoryUnitCents: number | null;
  /** 产品纸盒外箱单价，总价 = 单价 × 数量。 */
  boxUnitCents: number | null;
  /** 产品快递袋：整行总额。 */
  expressBagTotalCents: number | null;
  /** 产品标贴/说明书：整行总额。 */
  labelManualTotalCents: number | null;
  /** 产品行图片（/files/ 下相对路径）：快速单每行单独贴的一张，列表缩略图直接用它。 */
  imageRelativePath?: string | null;
}

export interface QuickCostSheet {
  version: 1;
  lines: QuickCostLine[];
  /** 平台佣金：整单。 */
  platformFeeCents: number | null;
  payeeName: string;
}

export interface QuickCostLineTotals {
  bareTotalCents: number;
  batteryTotalCents: number;
  chargerTotalCents: number;
  accessoryTotalCents: number;
  boxTotalCents: number;
  expressBagTotalCents: number;
  labelManualTotalCents: number;
  lineTotalCents: number;
}

export interface QuickCostSheetTotals {
  itemCostCents: number;
  labelCostCents: number;
  otherCostCents: number;
  platformFeeCents: number;
  totalCostCents: number;
}

function cents(value: unknown): number {
  if (value == null || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
}

function nullableCents(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

function count(value: unknown, fallback = 1): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function emptyQuickCostLine(id: string, name = '', quantity = 1): QuickCostLine {
  return {
    id,
    name,
    quantity: Math.max(1, Math.trunc(quantity)),
    bareUnitCents: null,
    batteryUnitCents: null,
    // 快速单常卖裸机/无电池配置，默认 0 节；需要时再手动加。
    batteryCount: 0,
    chargerUnitCents: null,
    chargerCount: 1,
    accessoryUnitCents: null,
    boxUnitCents: null,
    expressBagTotalCents: null,
    labelManualTotalCents: null,
    imageRelativePath: null,
  };
}

export function normalizeQuickCostLine(value: unknown, index = 0): QuickCostLine {
  const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    id: typeof row.id === 'string' && row.id.trim() ? row.id : `quick-line-${index + 1}`,
    name: String(row.name ?? '').trim(),
    quantity: Math.max(1, Math.trunc(count(row.quantity, 1))),
    bareUnitCents: nullableCents(row.bareUnitCents),
    batteryUnitCents: nullableCents(row.batteryUnitCents),
    batteryCount: Math.max(0, Math.trunc(count(row.batteryCount, 1))),
    chargerUnitCents: nullableCents(row.chargerUnitCents),
    chargerCount: Math.max(0, Math.trunc(count(row.chargerCount, 1))),
    accessoryUnitCents: nullableCents(row.accessoryUnitCents),
    boxUnitCents: nullableCents(row.boxUnitCents),
    expressBagTotalCents: nullableCents(row.expressBagTotalCents),
    labelManualTotalCents: nullableCents(row.labelManualTotalCents),
  };
}

export function normalizeQuickCostSheet(value: unknown): QuickCostSheet {
  const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const lines = Array.isArray(row.lines) ? row.lines.map((line, index) => normalizeQuickCostLine(line, index)) : [];
  return {
    version: 1,
    lines,
    platformFeeCents: nullableCents(row.platformFeeCents),
    payeeName: String(row.payeeName ?? '').trim(),
  };
}

export function parseQuickCostSheet(value: unknown): QuickCostSheet | null {
  if (value == null || value === '') return null;
  try {
    const raw = typeof value === 'string' ? JSON.parse(value) : value;
    if (!raw || typeof raw !== 'object') return null;
    return normalizeQuickCostSheet(raw);
  } catch {
    return null;
  }
}

export function quickCostLineTotals(line: QuickCostLine): QuickCostLineTotals {
  const quantity = Math.max(1, Math.trunc(line.quantity));
  const bareTotalCents = cents(line.bareUnitCents) * quantity;
  const batteryTotalCents = cents(line.batteryUnitCents) * Math.max(0, Math.trunc(line.batteryCount)) * quantity;
  const chargerTotalCents = cents(line.chargerUnitCents) * Math.max(0, Math.trunc(line.chargerCount)) * quantity;
  const accessoryTotalCents = cents(line.accessoryUnitCents) * quantity;
  const boxTotalCents = cents(line.boxUnitCents) * quantity;
  const expressBagTotalCents = cents(line.expressBagTotalCents);
  const labelManualTotalCents = cents(line.labelManualTotalCents);
  return {
    bareTotalCents,
    batteryTotalCents,
    chargerTotalCents,
    accessoryTotalCents,
    boxTotalCents,
    expressBagTotalCents,
    labelManualTotalCents,
    lineTotalCents: bareTotalCents + batteryTotalCents + chargerTotalCents + accessoryTotalCents
      + boxTotalCents + expressBagTotalCents + labelManualTotalCents,
  };
}

export function quickCostSheetTotals(sheet: QuickCostSheet): QuickCostSheetTotals {
  let itemCostCents = 0;
  let labelCostCents = 0;
  let expressBagCostCents = 0;
  for (const line of sheet.lines) {
    const totals = quickCostLineTotals(line);
    itemCostCents += totals.bareTotalCents + totals.batteryTotalCents + totals.chargerTotalCents
      + totals.accessoryTotalCents + totals.boxTotalCents;
    expressBagCostCents += totals.expressBagTotalCents;
    labelCostCents += totals.labelManualTotalCents;
  }
  const platformFeeCents = cents(sheet.platformFeeCents);
  return {
    itemCostCents,
    labelCostCents,
    otherCostCents: expressBagCostCents + platformFeeCents,
    platformFeeCents,
    totalCostCents: itemCostCents + expressBagCostCents + labelCostCents + platformFeeCents,
  };
}

/**
 * 把成本明细映射到订单行现有成本字段，供财务毛利 SQL 统一计算。
 * 充电器数量没有单独列存，按 单价 × 数量 折成单件充电器成本；原始单价和数量保留在 quick_cost_json。
 */
export function quickCostLineToItemCosts(line: QuickCostLine): {
  machineCostCents: number | null;
  batteryCostCents: number | null;
  batteryCount: number;
  chargerCostCents: number | null;
  packagingCostCents: number | null;
  accessoryCostCents: number | null;
} {
  const chargerCount = Math.max(0, Math.trunc(line.chargerCount));
  const chargerUnitCents = nullableCents(line.chargerUnitCents);
  return {
    machineCostCents: nullableCents(line.bareUnitCents),
    batteryCostCents: nullableCents(line.batteryUnitCents),
    batteryCount: Math.max(0, Math.trunc(line.batteryCount)),
    chargerCostCents: chargerUnitCents == null ? null : chargerUnitCents * Math.max(0, chargerCount),
    packagingCostCents: nullableCents(line.boxUnitCents),
    accessoryCostCents: nullableCents(line.accessoryUnitCents),
  };
}

export function quickCostLineFromOrderItem(item: {
  name: string;
  quantity: number;
  machineCostCents?: number | null;
  batteryCostCents?: number | null;
  batteryCount?: number;
  chargerCostCents?: number | null;
  packagingCostCents?: number | null;
  accessoryCostCents?: number | null;
  imageRelativePath?: string | null;
}, id: string): QuickCostLine {
  return {
    ...emptyQuickCostLine(id, item.name, item.quantity),
    bareUnitCents: item.machineCostCents ?? null,
    batteryUnitCents: item.batteryCostCents ?? null,
    batteryCount: Math.max(0, Math.trunc(item.batteryCount ?? 1)),
    // 旧快速单没有充电器数量，只能按 1 个还原。
    chargerUnitCents: item.chargerCostCents ?? null,
    chargerCount: 1,
    accessoryUnitCents: item.accessoryCostCents ?? null,
    boxUnitCents: item.packagingCostCents ?? null,
    imageRelativePath: item.imageRelativePath ?? null,
  };
}

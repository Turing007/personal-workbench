import * as XLSX from 'xlsx';
import { LOGISTICS_METHOD_LABELS, normalizeLogisticsMethod } from '../../shared/logistics-method.js';
import { parseQuickCostSheet, type QuickCostLine } from '../../shared/quick-order-cost.js';

/** 订单导出表头，顺序对应「线上统计表」：明细列 + 订单级成本/收款/物流列。 */
export const ORDER_EXPORT_HEADERS = [
  '时间',
  '1688订单号',
  '销售明细',
  '数量',
  '裸机成本单价',
  '裸机成本总价',
  '电池单价',
  '电池数量',
  '电池总价',
  '充电器单价',
  '充电器数量',
  '充电器总价',
  '配件单价',
  '配件总价',
  '产品纸盒外箱单价',
  '产品纸盒外箱总价',
  '产品快递袋',
  '产品标贴/说明书',
  '发货渠道',
  '物流单号',
  '发货运费',
  '总成本',
  '收款金额',
  '收款人',
] as const;

/** 金额列（0 基）：写出时统一设成两位小数的数字格式。 */
const MONEY_COLUMNS = [4, 5, 6, 8, 9, 11, 12, 13, 14, 15, 16, 17, 20, 21, 22];

const COLUMN_WIDTHS = [12, 22, 40, 8, 12, 12, 10, 10, 10, 10, 10, 10, 10, 10, 14, 14, 12, 14, 12, 18, 12, 12, 12, 18];

/**
 * 订单级列（0 基）：同一订单占多行时，这些列纵向合并成一格、只在首行写值，
 * 订单号不会在每行重复出现；销售明细、各项成本仍按行展开。
 */
const ORDER_LEVEL_COLUMNS = [0, 1, 18, 19, 20, 21, 22, 23];

export interface OrderExportItemSource {
  name?: unknown;
  specification?: unknown;
  quantity?: unknown;
  machine_cost_cents?: unknown;
  battery_cost_cents?: unknown;
  battery_count?: unknown;
  charger_cost_cents?: unknown;
  packaging_cost_cents?: unknown;
  accessory_cost_cents?: unknown;
}

export interface OrderExportOrderSource {
  order_no?: unknown;
  platform_order_no?: unknown;
  ordered_at?: unknown;
  quick_order?: unknown;
  quick_cost_json?: unknown;
  logistics_method?: unknown;
  logistics_cost_cents?: unknown;
  tracking_no?: unknown;
  /** 订单总成本（分）；由 SQL 按各明细成本 + 标贴/其他/发货运费汇总。 */
  total_cost_cents?: unknown;
  /** 是否录过成本（1/0）；全空时总成本留白，不写 0。 */
  has_cost_data?: unknown;
  /** 已收金额（分，净额，已扣退款）。 */
  received_cents?: unknown;
  /** 收款人，多个用「、」连接。 */
  payee_names?: unknown;
  items?: readonly OrderExportItemSource[];
}

type ExportCell = string | number | null;

function optionalCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

/** 分 → 元（写进 Excel 的数字）；没填的留空，不写成 0。 */
function yuan(cents: number | null): number | null {
  return cents === null ? null : cents / 100;
}

/** 总价 = 单价 × 数量 × [单件个数]；单价没填时总价也留空。 */
function lineTotalCents(unitCents: number | null, quantity: number, count = 1): number | null {
  return unitCents === null ? null : unitCents * quantity * count;
}

function itemDetailName(item: OrderExportItemSource): string {
  const name = String(item.name ?? '').trim();
  const specification = String(item.specification ?? '').trim();
  return specification ? `${name} ${specification}`.trim() : name;
}

/** 行明细列（第 2～17 列）：销售明细、数量、裸机/电池/充电器/配件/纸盒外箱单价与总价、快递袋、标贴。 */
function quickLineDetailCells(line: QuickCostLine, item: OrderExportItemSource | undefined): ExportCell[] {
  const quantity = Math.max(1, Math.trunc(line.quantity));
  return [
    String(line.name ?? '').trim() || (item ? itemDetailName(item) : ''),
    quantity,
    yuan(optionalCents(line.bareUnitCents)),
    yuan(lineTotalCents(optionalCents(line.bareUnitCents), quantity)),
    yuan(optionalCents(line.batteryUnitCents)),
    line.batteryCount,
    yuan(lineTotalCents(optionalCents(line.batteryUnitCents), quantity, line.batteryCount)),
    yuan(optionalCents(line.chargerUnitCents)),
    line.chargerCount,
    yuan(lineTotalCents(optionalCents(line.chargerUnitCents), quantity, line.chargerCount)),
    yuan(optionalCents(line.accessoryUnitCents)),
    yuan(lineTotalCents(optionalCents(line.accessoryUnitCents), quantity)),
    yuan(optionalCents(line.boxUnitCents)),
    yuan(lineTotalCents(optionalCents(line.boxUnitCents), quantity)),
    yuan(optionalCents(line.expressBagTotalCents)),
    yuan(optionalCents(line.labelManualTotalCents)),
  ];
}

/** 普通订单行：成本字段都是「单件成本」，充电器没有单独数量列，按 1 件计。 */
function itemDetailCells(item: OrderExportItemSource): ExportCell[] {
  const quantity = Math.max(1, Math.trunc(Number(item.quantity) || 1));
  const machine = optionalCents(item.machine_cost_cents);
  const battery = optionalCents(item.battery_cost_cents);
  const batteryCount = Math.max(0, Math.trunc(Number(item.battery_count ?? 1)));
  const charger = optionalCents(item.charger_cost_cents);
  const accessory = optionalCents(item.accessory_cost_cents);
  const packaging = optionalCents(item.packaging_cost_cents);
  return [
    itemDetailName(item),
    quantity,
    yuan(machine),
    yuan(lineTotalCents(machine, quantity)),
    yuan(battery),
    battery === null ? null : batteryCount,
    yuan(lineTotalCents(battery, quantity, batteryCount)),
    yuan(charger),
    charger === null ? null : 1,
    yuan(lineTotalCents(charger, quantity)),
    yuan(accessory),
    yuan(lineTotalCents(accessory, quantity)),
    yuan(packaging),
    yuan(lineTotalCents(packaging, quantity)),
    null,
    null,
  ];
}

export interface OrderExportSheetData {
  rows: ExportCell[][];
  /** 同一订单多行时，订单级列跨行合并的区域（0 基数据行下标，不含表头）。 */
  merges: Array<{ startRow: number; endRow: number }>;
}

/**
 * 把订单展开成导出行：每张订单的每条销售明细占一行。
 * 快速单优先用 quick_cost_json 的逐项明细（充电器/电池有单独数量）；
 * 其他订单退回到订单行的单件成本字段。
 * 时间、订单号、发货渠道、物流单号、发货运费、总成本、收款金额、收款人都是订单级信息：
 * 只在每单第一行写值，多行订单靠合并单元格显示一次。
 */
export function buildOrderExportSheetData(orders: readonly OrderExportOrderSource[]): OrderExportSheetData {
  const rows: ExportCell[][] = [];
  const merges: Array<{ startRow: number; endRow: number }> = [];
  for (const order of orders) {
    const items = Array.isArray(order.items) ? order.items : [];
    if (!items.length) continue;
    const isQuick = Number(order.quick_order) === 1;
    const quickSheet = isQuick ? parseQuickCostSheet(order.quick_cost_json) : null;
    const quickLines = quickSheet?.lines ?? [];
    const time = String(order.ordered_at ?? '').slice(0, 10);
    const platformOrderNo = String(order.platform_order_no ?? '').trim();
    const orderNo = platformOrderNo || String(order.order_no ?? '').trim();
    const channelLabel = LOGISTICS_METHOD_LABELS[normalizeLogisticsMethod(order.logistics_method)];
    const trackingNo = String(order.tracking_no ?? '').trim();
    const shippingYuan = yuan(optionalCents(order.logistics_cost_cents));
    const totalCostYuan = Number(order.has_cost_data) === 1 ? yuan(optionalCents(order.total_cost_cents)) : null;
    const receivedYuan = order.received_cents == null ? null : yuan(optionalCents(order.received_cents));
    const payeeNames = String(order.payee_names ?? '').trim();
    const startRow = rows.length;
    items.forEach((item, index) => {
      const line = quickLines[index];
      const detail = line ? quickLineDetailCells(line, item) : itemDetailCells(item);
      const first = index === 0;
      rows.push([
        first ? time : null,
        first ? orderNo : null,
        ...detail,
        first ? channelLabel : null,
        first ? (trackingNo || null) : null,
        first ? shippingYuan : null,
        first ? totalCostYuan : null,
        first ? receivedYuan : null,
        first ? (payeeNames || null) : null,
      ]);
    });
    if (items.length > 1) merges.push({ startRow, endRow: rows.length - 1 });
  }
  return { rows, merges };
}

export function buildOrderExportRows(orders: readonly OrderExportOrderSource[]): ExportCell[][] {
  return buildOrderExportSheetData(orders).rows;
}

export function buildOrderExportWorkbook(orders: readonly OrderExportOrderSource[]): Buffer {
  const { rows, merges } = buildOrderExportSheetData(orders);
  const sheet = XLSX.utils.aoa_to_sheet([[...ORDER_EXPORT_HEADERS], ...rows]);
  sheet['!cols'] = COLUMN_WIDTHS.map((wch) => ({ wch }));
  // 多行订单：订单级列跨行合并（表头占第 0 行，所以数据行下标 +1）。
  sheet['!merges'] = merges.flatMap(({ startRow, endRow }) => ORDER_LEVEL_COLUMNS.map((c) => ({
    s: { r: startRow + 1, c },
    e: { r: endRow + 1, c },
  })));
  for (let rowIndex = 1; rowIndex <= rows.length; rowIndex += 1) {
    for (const column of MONEY_COLUMNS) {
      const cell = sheet[XLSX.utils.encode_cell({ r: rowIndex, c: column })];
      if (cell && cell.t === 'n') cell.z = '0.00';
    }
  }
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, '订单导出');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

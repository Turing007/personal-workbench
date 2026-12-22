import * as XLSX from 'xlsx';
import { LOGISTICS_METHOD_LABELS, normalizeLogisticsMethod } from '../../shared/logistics-method.js';
import { parseQuickCostSheet, type QuickCostLine } from '../../shared/quick-order-cost.js';

/** 订单导出表头，顺序对应「线上统计表」：明细列 + 成本/汇总列。 */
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
  '发货运费',
] as const;

/** 金额列（0 基）：写出时统一设成两位小数的数字格式。 */
const MONEY_COLUMNS = [4, 5, 6, 8, 9, 11, 12, 13, 14, 15, 16, 17, 19];

const COLUMN_WIDTHS = [12, 22, 40, 8, 12, 12, 10, 10, 10, 10, 10, 10, 10, 10, 14, 14, 12, 14, 12, 12];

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

function quickLineCells(
  line: QuickCostLine,
  item: OrderExportItemSource | undefined,
  channelLabel: string,
  shippingYuan: number | null,
): ExportCell[] {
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
    channelLabel,
    shippingYuan,
  ];
}

/** 普通订单行：成本字段都是「单件成本」，充电器没有单独数量列，按 1 件计。 */
function itemCells(
  item: OrderExportItemSource,
  channelLabel: string,
  shippingYuan: number | null,
): ExportCell[] {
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
    channelLabel,
    shippingYuan,
  ];
}

/**
 * 把订单展开成导出行：每张订单的每条销售明细占一行。
 * 快速单优先用 quick_cost_json 的逐项明细（充电器/电池有单独数量）；
 * 其他订单退回到订单行的单件成本字段。
 * 发货运费是订单级费用，只写在每单第一行，避免多行订单在 Excel 求和时重复计算。
 */
export function buildOrderExportRows(orders: readonly OrderExportOrderSource[]): ExportCell[][] {
  const rows: ExportCell[][] = [];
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
    const shippingYuan = yuan(optionalCents(order.logistics_cost_cents));
    items.forEach((item, index) => {
      const line = quickLines[index];
      // 每单第一行挂发货运费，其余行留空。
      const shipping = index === 0 ? shippingYuan : null;
      const detail = line
        ? quickLineCells(line, item, channelLabel, shipping)
        : itemCells(item, channelLabel, shipping);
      rows.push([time, orderNo, ...detail]);
    });
  }
  return rows;
}

export function buildOrderExportWorkbook(orders: readonly OrderExportOrderSource[]): Buffer {
  const rows = buildOrderExportRows(orders);
  const sheet = XLSX.utils.aoa_to_sheet([[...ORDER_EXPORT_HEADERS], ...rows]);
  sheet['!cols'] = COLUMN_WIDTHS.map((wch) => ({ wch }));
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

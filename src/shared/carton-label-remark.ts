/**
 * 产品备注统一口径：
 * - 「产品备注」= 印在箱面表格末尾的「产品备注：」块，存放在 carton_labels.box_remark（订单行上的来源字段仍是 label_requirement）。
 * - 「订单备注」= orders.remark，在箱面表格末尾单独印一行「订单备注：」，跟随订单实时读取，不写入 carton_labels。
 * - 「内部备注」= 订单行 remark / 客户产品 remark，只在内部界面展示，任何情况下不上箱唛。
 * - 「详情说明」= order_detail，只在订单详情里查看，不印到箱唛上。
 * - 同一个箱子里的多条产品备注去重合并成一块：1 条直接写内容，多条按 1. 2. 编号换行。
 */

export const CARTON_LABEL_REMARK_MAX_LENGTH = 300;

/** 订单备注上箱面：归一换行、去掉各行尾部空白与整体首尾空白，保留原文与行内空格，不截断。 */
export function cartonLabelOrderRemark(value: unknown): string {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

export function normalizeCartonLabelRemark(value: unknown): string {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/[ \t]+/g, ' '))
    .filter(Boolean)
    .join('\n');
  return text.slice(0, CARTON_LABEL_REMARK_MAX_LENGTH);
}

/** 按出现顺序去重（忽略首尾空白与换行风格差异）。 */
export function dedupeCartonLabelRemarks(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = normalizeCartonLabelRemark(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/** 多条备注合并成箱面上的一块文字：单条不加序号，多条加 1. 2. 序号。 */
export function formatCartonLabelRemarkLines(values: readonly unknown[]): string {
  const unique = dedupeCartonLabelRemarks(values);
  if (unique.length <= 1) return unique[0] ?? '';
  return unique.map((item, index) => `${index + 1}. ${item}`).join('\n');
}

/** 把若干段「产品备注块」（可能本身已带 1. 2. 编号或换行）拆行、去编号、去重后重新排成一块。 */
export function mergeCartonLabelRemarkBlocks(blocks: readonly unknown[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    const source = normalizeCartonLabelRemark(block);
    if (!source) continue;
    for (const rawLine of source.split('\n')) {
      const line = rawLine.replace(/^\d{1,2}[.、)]\s*/, '').trim();
      if (line) lines.push(line);
    }
  }
  return formatCartonLabelRemarkLines(lines);
}

/** 从一箱装箱结果里提取本箱产品备注：优先取尾数明细各行备注，没有尾数明细时才取 productRemark（可能是合并行拼接的多行文本）。 */
export function packedBoxRemark(box: { productRemark?: unknown; tailItems?: readonly { remark?: unknown }[] }): string {
  if (box.tailItems?.length) {
    return mergeCartonLabelRemarkBlocks(box.tailItems.map((item) => item.remark));
  }
  return mergeCartonLabelRemarkBlocks([box.productRemark]);
}

export interface LabelPackingSignatureItem {
  name: string;
  sku: string;
  specification: string;
  quantity: number;
  packSizes: number[];
  isAccessory: boolean;
}

function normalizeLabelPackingItem(item: LabelPackingSignatureItem) {
  return {
    name: item.name.trim(),
    sku: item.sku.trim(),
    specification: item.specification.trim(),
    quantity: Math.trunc(Number(item.quantity || 0)),
    packSizes: [...new Set(item.packSizes.map((size) => Math.trunc(Number(size))))].sort((a, b) => a - b),
    isAccessory: Boolean(item.isAccessory),
  };
}

/**
 * 只有影响「装哪几箱、每箱装什么、装多少」的字段变化才重排箱唛。
 * 产品备注、内部备注、详情说明、单价、附件等变化不触发重排，避免冲掉手工合箱/改过的箱唛。
 */
export function labelPackingSignature(items: readonly LabelPackingSignatureItem[]): string {
  return JSON.stringify(items.map(normalizeLabelPackingItem));
}

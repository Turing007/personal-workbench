/** 套装组成（BOM）组件：一套产品里包含的一个组件。 */
export interface ProductComponent {
  id?: number;
  /** 组件品名（备货/箱唛上的名称；关联系统产品时若名称为空则取系统产品名）。 */
  name: string;
  /** 组件规格（备货按规格确认）。 */
  specification: string;
  /** 每套包含的组件数量（正整数）。 */
  quantityPerUnit: number;
  /** 可选关联的系统产品 ID：关联后随订单行写入 product_id，用于备货按供应商归组、回退图片。 */
  systemProductId: number | null;
  /** 展示辅助（从系统产品带出）：供应商名；不落库，前端回显用。 */
  supplier?: string;
  /** 组件 SKU（关联系统产品时用于明细行展示）。 */
  sku?: string;
}

export interface ProductComponentInput {
  name: string;
  specification?: string;
  quantityPerUnit: number;
  systemProductId?: number | null;
}

export const MAX_COMPONENTS_PER_PRODUCT = 30;
export const MAX_COMPONENT_QTY_PER_UNIT = 999;

export function normalizeProductComponents(value: unknown): ProductComponentInput[] {
  if (!Array.isArray(value)) return [];
  const result: ProductComponentInput[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const name = String(row.name ?? '').trim();
    const specification = String(row.specification ?? '').trim();
    const quantityPerUnit = Math.trunc(Number(row.quantityPerUnit ?? row.quantity_per_unit ?? 1));
    const systemProductId = row.systemProductId ?? row.system_product_id;
    const pid = typeof systemProductId === 'number' && Number.isSafeInteger(systemProductId) && systemProductId > 0
      ? systemProductId
      : null;
    if (!name && !pid) continue;
    result.push({
      name,
      specification,
      quantityPerUnit: Number.isSafeInteger(quantityPerUnit) && quantityPerUnit >= 1
        ? Math.min(quantityPerUnit, MAX_COMPONENT_QTY_PER_UNIT)
        : 1,
      systemProductId: pid,
    });
    if (result.length >= MAX_COMPONENTS_PER_PRODUCT) break;
  }
  return result;
}

/**
 * 订单行的套装标识约定：
 * - 主行（或普通行）bundlePerUnit = 0；当它是某组套装主行时带 bundleGroupKey（非空字符串）；
 * - 组件行 bundlePerUnit >= 1（每套包含数量）且带相同的 bundleGroupKey，同时强制 isAccessory = true、unitPrice = 0、成本为 0。
 * 用 bundlePerUnit 区分主行与组件行，主行成本/金额照常计算，组件行不计入金额与成本。
 */
export interface BundleItemLike {
  id?: string | number;
  name: string;
  sku?: string;
  specification?: string;
  quantity: number;
  packSize?: number;
  productId?: string | null;
  imageRelativePath?: string | null;
  isAccessory?: boolean;
  bundleGroupKey?: string;
  bundlePerUnit?: number;
  boxes?: number;
}

export interface ResolvedComponentLine {
  name: string;
  sku?: string;
  specification: string;
  quantityPerUnit: number;
  productId?: number | null;
  imageRelativePath?: string | null;
}

export function isBundleComponent(item: { bundlePerUnit?: number }): boolean {
  return Number(item.bundlePerUnit ?? 0) > 0;
}

export function makeBundleGroupKey(): string {
  return "bg-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
}

/** 由套装组成生成紧随主行后面的组件草稿行；主行自身需要被赋上对应的 groupKey。 */
export function buildComponentDraftItems<T extends BundleItemLike>(
  main: T,
  components: readonly ResolvedComponentLine[],
  groupKey: string,
  makeId: () => string,
  packSizeFor?: (component: ResolvedComponentLine) => number,
): T[] {
  const mainQty = Math.max(1, Math.trunc(Number(main.quantity) || 1));
  return components.map((component) => {
    const perUnit = Math.max(1, Math.trunc(component.quantityPerUnit || 1));
    return {
      ...main,
      id: makeId(),
      name: component.name,
      sku: component.sku ?? "",
      specification: component.specification,
      quantity: perUnit * mainQty,
      packSize: Math.max(1, Math.trunc(packSizeFor?.(component) ?? 1)),
      boxes: 1,
      productId: component.productId != null ? String(component.productId) : undefined,
      imageRelativePath: component.imageRelativePath ?? null,
      ownImageRelativePath: null,
      isAccessory: true,
      unitPriceCents: 0,
      amountCents: 0,
      freightPerBoxCents: 0,
      machineCostCents: 0,
      batteryCostCents: 0,
      batteryCount: 0,
      chargerCostCents: 0,
      packagingCostCents: 0,
      accessoryCostCents: 0,
      otherCostCents: 0,
      costConfirmed: true,
      remark: "",
      labelRequirement: "",
      bundleGroupKey: groupKey,
      bundlePerUnit: perUnit,
    } as unknown as T;
  });
}

/**
 * 订单行改动后的联动：主行数量变化时，同组组件行数量按「增量 × 每套件数」调整
 * （保留用户在组件行上手动多加的额外件数，例如套装自带 2 电、客户额外再备 1 电 → 组件行 3 件，主行翻倍后变 5 件）。
 * 删除主行时连同同组组件一起删除。
 */
export function reconcileBundleItems<T extends BundleItemLike>(
  items: readonly T[],
  options: { changedMainId?: string | number; prevMainQuantity?: number; removedIds?: ReadonlySet<string | number> } = {},
): T[] {
  const removedIds = options.removedIds ?? new Set<string | number>();
  const deletedGroups = new Set<string>();
  for (const item of items) {
    if (item.id !== undefined && removedIds.has(item.id) && item.bundleGroupKey && !isBundleComponent(item)) {
      deletedGroups.add(String(item.bundleGroupKey));
    }
  }
  const result: T[] = [];
  for (const item of items) {
    if (item.id !== undefined && removedIds.has(item.id)) continue;
    const groupKey = String(item.bundleGroupKey ?? '').trim();
    if (!groupKey) { result.push(item); continue; }
    if (deletedGroups.has(groupKey)) continue;
    if (!isBundleComponent(item)) {
      result.push(item);
      continue;
    }
    if (options.changedMainId !== undefined && options.prevMainQuantity !== undefined) {
      const main = items.find((entry) => entry.id === options.changedMainId && entry.bundleGroupKey === groupKey && !isBundleComponent(entry));
      if (main) {
        const perUnit = Math.max(1, Math.trunc(Number(item.bundlePerUnit) || 1));
        const delta = Math.max(1, Math.trunc(Number(main.quantity) || 1)) - Math.max(1, Math.trunc(Number(options.prevMainQuantity) || 1));
        const nextQty = Math.max(1, Math.trunc(Number(item.quantity) || 1) + delta * perUnit);
        result.push({ ...item, quantity: nextQty, boxes: Math.ceil(nextQty / Math.max(1, Number(item.packSize) || 1)) });
        continue;
      }
    }
    result.push(item);
  }
  return result;
}

/**
 * 替换指定主行的套装组件：移除该主行原有的同组组件行，以及紧跟在主行后面但归属组已失效（无对应主行）的孤儿组件行，
 * 再插入新生成的组件草稿行。用于「按套装组成重新展开」，避免重复点击产生两份电池/充电器。
 */
export function replaceItemBundleComponents<T extends BundleItemLike>(
  items: readonly T[],
  targetId: string | number,
  groupKey: string,
  newComponents: readonly T[],
): T[] {
  const targetIndex = items.findIndex((item) => item.id === targetId);
  if (targetIndex < 0) return [...items];
  const oldGroupKey = String(items[targetIndex].bundleGroupKey ?? '').trim();
  // 收集当前仍存活的主行组键（不含即将替换的目标）
  const validGroups = new Set<string>();
  for (const item of items) {
    if (isBundleComponent(item)) continue;
    const g = String(item.bundleGroupKey ?? '').trim();
    if (g && item.id !== targetId) validGroups.add(g);
  }
  validGroups.add(groupKey);

  const out: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (i === targetIndex) {
      out.push({ ...item, bundleGroupKey: groupKey, bundlePerUnit: 0 });
      out.push(...newComponents);
      continue;
    }
    if (isBundleComponent(item)) {
      const g = String(item.bundleGroupKey ?? '').trim();
      // 属于被替换旧组的组件，或组键为空 / 找不到对应主行的孤儿组件 → 一并清除
      if ((oldGroupKey && g === oldGroupKey) || !g || !validGroups.has(g)) continue;
    }
    out.push(item);
  }
  return out;
}

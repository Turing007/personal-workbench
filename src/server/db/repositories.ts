import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';
import { mapPackagingRecord, normalizePackagingItem, type PackagingInputLike } from './packaging.js';
import { normalizeAccessoryPrices } from '../../shared/accessory-prices.js';
import type { PackagingSourceRow } from '../../shared/packaging-presets.js';
import { OrderNumberService } from '../services/order-number-service.js';
import { autoPack, type PackedBox } from '../../shared/packing.js';
import { calculateOutstandingCents, deriveFinancePaymentStatus, isOrderPaymentCleared, ONLINE_RECEIPT_PAYEE } from '../../shared/finance.js';
import { normalizePaymentPolicy } from '../../shared/payment-policy.js';
import { DEFAULT_PRODUCT_IMAGE_CATEGORY } from '../../shared/product-image-categories.js';
import { normalizeProductStatus, type ProductStatus } from '../../shared/product-status.js';
import { mapStoredPurchaseQuotes, normalizePurchaseQuotes, purchaseQuoteMirror } from '../../shared/product-purchase-quotes.js';
import { cartonLabelRequirement } from '../../shared/customers.js';
import { labelPackingSignature, mergeCartonLabelRemarkBlocks, normalizeCartonLabelRemark } from '../../shared/carton-label-remark.js';
import type { PartialShipmentEntryInput, ShipmentItemRecord, ShipmentRecord } from '../../shared/shipping.js';
import { allowsEmptyTracking, needsLogisticsFee, normalizeLogisticsMethod, type LogisticsMethod } from '../../shared/logistics-method.js';
import { isArchivedOrderStatus } from '../../shared/domain.js';
import { ORDER_COST_COMPLETE_SQL, ORDER_COST_PENDING_SQL, ORDER_TOTAL_COST_SQL } from './order-cost-sql.js';
import { ProductComponentRepository } from './product-component-repository.js';
import { normalizeProductComponents, type ProductComponentInput } from '../../shared/product-components.js';
import {
  aggregateOrderFinanceForMerge,
  getFinanceMasterSummaryRow,
  getOrderFinanceSnapshot,
  getFinanceGroupContext,
  refreshGroupFinanceFromTransactions,
  syncSplitMasterAmountFromChildren,
  resolveFinanceMasterOrderId,
  restoreOrderFinanceSnapshot,
  zeroOrderFinance,
  type OrderFinanceSnapshot,
} from './order-finance-group.js';

type SqlValue = string | number | null;

/** 子单对外沿用主单单号；内部 order_no 仍保持唯一，供物流单/审计等底层记录使用。 */
function orderDisplayNoSql(alias: string): string {
  return `COALESCE(
    (SELECT split_master.order_no FROM orders split_master WHERE split_master.id = ${alias}.split_from_order_id),
    (SELECT finance_master.order_no FROM orders finance_master WHERE finance_master.id = ${alias}.finance_master_order_id),
    ${alias}.order_no
  )`;
}

function splitChildIndexSql(alias: string): string {
  return `(SELECT COUNT(*) FROM orders split_sibling WHERE split_sibling.split_from_order_id = ${alias}.split_from_order_id AND split_sibling.id <= ${alias}.id)`;
}

export interface PackagingInput {
  id?: number | string;
  imageIds?: number[];
  name?: string;
  innerSize?: string;
  innerWeight?: number;
  outerSize?: string;
  outerLength?: number;
  outerWidth?: number;
  outerHeight?: number;
  outerWeight?: number;
  packCount: number;
  purchasePrice?: number | null;
}

export interface ProductInput {
  name: string;
  sku?: string;
  specification?: string;
  parameters?: string;
  category?: string;
  purchasePrice?: number | null;
  supplier?: string;
  colors?: string[];
  batteryPlugs?: string[];
  /** 12V / 16.8V / 21V；缺省保持原值（新建默认 21V）。 */
  batteryVoltage?: string;
  accessories?: string;
  remark?: string;
  /** 草稿产品允许信息不完整，在售与停售都要求品名必填。 */
  status?: ProductStatus;
  /** 多档采购报价；传了就整表覆盖，没传（如 Excel 导入）保持原样。 */
  purchaseQuotes?: unknown[];
  /** 产品专有的「配件与价格」（售价计算器取数）；传了就整体覆盖，没传保持原样。 */
  accessoryPrices?: unknown[];
  /** 套装组成（每套包含哪些组件）：传了就整表覆盖，没传保持原样。 */
  components?: ProductComponentInput[];
  packaging?: PackagingInput[];
}

export interface ProductImportInput {
  sourceSku?: string;
  product: ProductInput;
}

export interface CustomerProductInput {
  name: string;
  sku?: string;
  specification?: string;
  packCount?: number;
  packaging?: PackagingInput[];
  remark?: string;
}

export interface OrderItemInput {
  customerProductId?: number | null;
  /** 系统产品引用：从系统产品库直选的行带上，用于图片回退与后续存入客户产品库。 */
  productId?: number | null;
  name: string;
  sku?: string;
  specification?: string;
  packagingName?: string;
  packCount?: number;
  quantity: number;
  unitPriceCents?: number;
  amountCents?: number;
  freightPerBoxCents?: number;
  /** 单件成本快照（分）；null 表示已确认无此成本，undefined 表示沿用旧值/未填写。 */
  machineCostCents?: number | null;
  batteryCostCents?: number | null;
  /** 单台电池数量（默认 1）；电池成本按单节快照存储，计算成本时乘该数量。 */
  batteryCount?: number;
  chargerCostCents?: number | null;
  packagingCostCents?: number | null;
  accessoryCostCents?: number | null;
  otherCostCents?: number | null;
  /** 本行成本是否已核对；未核对时利润显示“成本待补”。 */
  costConfirmed?: boolean;
  packaging?: PackagingInput[];
  /** 备注：内部信息，不会印到箱唛上。 */
  remark?: string;
  /** 产品备注：要印在箱面上的作业指令。 */
  labelRequirement?: string;
  /** 随主机配件（电池/充电器）：不单独打箱唛、不占箱号。 */
  isAccessory?: boolean;
  /**
   * 本行单独贴的产品图（/files/ 下的相对路径）。快速单每行一张，优先于客户产品图/系统产品图。
   * null 表示清空本行图、回退客户产品/系统产品图；undefined 表示沿用同一产品旧行的图片（仅限未传该字段的旧客户端）。
   */
  imageRelativePath?: string | null;
  /** 平台规格 ID / 商品 ID：仅平台同步写入，编辑时不传则保留旧值。 */
  platformSpecId?: string;
  platformProductId?: string;
  /** 需备货开关：true 进备货表 / false 有库存直发；不传保留旧值（新建默认 true）。 */
  needsStock?: boolean;
  /**
   * 备货临时供应商归属：未关联系统产品的订单行（或配件行）在备货表直接填写的供应商、
   * 报供产品名和规格。undefined 时订单编辑按同位置同产品行保留；拆分/合并显式带入。
   */
  stockSupplier?: string;
  stockSupplierProductName?: string;
  stockSupplierSpec?: string;
  /** 套装自动展开的组件行归属组键：非空表示是套装组件行（与同组主行的 bundleGroupKey 对应），普通行为空/undefined。 */
  bundleGroupKey?: string;
  /** 每套主产品包含本组件的数量（正整数）。 */
  bundlePerUnit?: number;
}

export interface OrderItemCostUpdateInput {
  id: number;
  machineCostCents?: number | null;
  batteryCostCents?: number | null;
  batteryCount?: number;
  chargerCostCents?: number | null;
  packagingCostCents?: number | null;
  accessoryCostCents?: number | null;
  otherCostCents?: number | null;
  costConfirmed?: boolean;
}

export interface OrderCostUpdateInput {
  logisticsCostCents?: number | null;
  labelCostCents?: number | null;
  otherCostCents?: number | null;
  otherCostNote?: string;
  costConfirmed?: boolean;
  items: OrderItemCostUpdateInput[];
}

export interface OrderAttachmentInput {
  category: 'label' | 'instruction' | 'packaging' | 'other';
  sourceCustomerProductId?: number | null;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
}

/** 从销售单转入订单的收款快照；paymentProofId 为空，凭证仍保留在销售单侧。 */
export interface CreateOrderReceiptInput {
  receivedAt: string;
  amountCents: number;
  paymentMethod?: string;
  payeeName?: string;
  note?: string;
  createdAt?: string;
}

export interface CreateOrderInput {
  orderNo: string;
  orderedAt: string;
  customerId?: number | null;
  customerName?: string;
  customerContactName?: string;
  customerContactPhone?: string;
  customerShippingInfo?: string;
  recipientName?: string;
  recipientInfo?: string;
  amount?: number;
  amountCents?: number;
  shippingCents?: number;
  /** 实际物流支出，不是向客户收取的运费。 */
  logisticsCostCents?: number | null;
  /** 标贴按整单核算。 */
  labelCostCents?: number | null;
  /** 其他整单费用（打样、报关、佣金等）。 */
  otherCostCents?: number | null;
  otherCostNote?: string;
  /** 订单级成本是否已核对。 */
  costConfirmed?: boolean;
  trackingNo?: string;
  paymentNote?: string;
  orderDetail?: string;
  remark?: string;
  /** 订单渠道：online 线上 / offline 线下；旧接口不传时由服务层默认 online。 */
  channel?: string;
  /** 物流方式：courier 快递 / platform 平台物流 / offline 线下物流；旧接口不传按线下物流。 */
  logisticsMethod?: LogisticsMethod;
  /** 结算方式：corporate 对公（需开票）/ personal 对私（免开票），历史订单默认 corporate */
  settlementType?: string;
  /** 对私开普票标记：结算仍为 personal，只标记需要开普票，不生成发票记录。 */
  personalInvoice?: boolean;
  /** 收款/开票公司；对公订单新建时必填，历史订单可为空 */
  companyId?: number | null;
  orderAttachments?: OrderAttachmentInput[];
  sourceSalesDocumentId?: number | null;
  /** 草稿订单：宽松校验，status 存为 draft，发布后回到正式流程。 */
  isDraft?: boolean;
  /** 快速单：线上零散订单直接记为已发货，不生成箱唛和发货记录。 */
  quick?: boolean;
  /** 快速单成本明细 JSON（裸机/电池/充电器/配件/纸盒/快递袋/标贴/平台佣金/收款人）。 */
  quickCostJson?: string;
  /** 付款方式快照：prepay 先款后货 / before_ship 发货前付清 / credit 账期。 */
  paymentPolicy?: string;
  /** 先款后货的定金比例（%）。 */
  depositPercent?: number;
  /** 账期天数。 */
  creditDays?: number;
  /** 创建订单时一并写入的收款（销售单转订单用）；更新订单不会读取该字段。 */
  receipts?: readonly CreateOrderReceiptInput[];
  /** 创建人用户名，由服务端从会话注入，不接受客户端提交。 */
  createdBy?: string;
  /** 平台来源标识（如 1688）；手工单留空。仅平台同步写入，不接受客户端提交。 */
  platform?: string;
  /** 平台订单号，对账/售后依据，也是同步幂等键。 */
  platformOrderNo?: string;
  /** 平台原始状态文本，仅展示与筛选，不驱动工作台状态。 */
  platformStatus?: string;
  /** 最近一次平台同步时间。 */
  platformSyncedAt?: string | null;
  items: OrderItemInput[];
}

export type UpdateOrderInput = CreateOrderInput;

export interface OrderListFilters {
  status?: string;
  /** 多状态筛选（状态卡多选）；与 status 同时传入时以 statuses 为准。 */
  statuses?: readonly string[];
  channel?: string;
  query?: string;
  q?: string;
  /** 下单时间范围（YYYY-MM-DD，含首尾）。 */
  dateFrom?: string;
  dateTo?: string;
  /** 只看成本没核对完整的订单：按订单自身产品行与整单确认判断，拆分主单（无产品行）不参与。 */
  costPending?: boolean;
  /** 平台来源筛选：'1688' 只看平台单；'manual' 只看手工单；不传不限。 */
  platform?: string;
  /** 标签筛选：命中任一标签即入选。 */
  tagIds?: readonly number[];
  page?: number;
  pageSize?: number;
}

function now(): string {
  return new Date().toISOString();
}

/** 把一笔包裹物流费按件数分摊到分：最大余数法保证各份之和恰好等于总额。 */
function allocateFeeCents(feeCents: number, parts: Array<{ key: number; quantity: number }>): Map<number, number> {
  const result = new Map<number, number>();
  const totalQuantity = parts.reduce((sum, part) => sum + Math.max(0, part.quantity), 0);
  if (!parts.length) return result;
  if (feeCents <= 0 || totalQuantity <= 0) {
    parts.forEach((part) => result.set(part.key, 0));
    return result;
  }
  const shares = parts.map((part) => {
    const quantity = Math.max(0, part.quantity);
    const numerator = feeCents * quantity;
    return { key: part.key, quantity, cents: Math.floor(numerator / totalQuantity), remainder: numerator % totalQuantity };
  });
  let remaining = feeCents - shares.reduce((sum, share) => sum + share.cents, 0);
  shares.sort((a, b) => b.remainder - a.remainder || b.quantity - a.quantity || a.key - b.key);
  for (let index = 0; index < shares.length && remaining > 0; index += 1, remaining -= 1) {
    shares[index].cents += 1;
  }
  shares.forEach((share) => result.set(share.key, share.cents));
  return result;
}

function json(value: unknown, fallback: unknown = []): string {
  return JSON.stringify(value ?? fallback);
}

function numberOrZero(value: number | undefined): number {
  return Number.isFinite(value) ? Number(value) : 0;
}

/** 判断重建后的订单行与旧行是否同一产品行，用于旧客户端省略 imageRelativePath 时的图片归属匹配。 */
function sameOrderItemForImage(previous: Record<string, unknown>, item: OrderItemInput): boolean {
  const previousCustomerProductId = previous.customer_product_id == null ? null : Number(previous.customer_product_id);
  const nextCustomerProductId = item.customerProductId == null ? null : Number(item.customerProductId);
  if (previousCustomerProductId != null || nextCustomerProductId != null) {
    if (previousCustomerProductId !== nextCustomerProductId) return false;
  } else {
    const previousProductId = previous.product_id ?? null;
    const nextProductId = item.productId == null ? null : Number(item.productId);
    if (previousProductId != null || nextProductId != null) {
      if ((previousProductId == null ? null : Number(previousProductId)) !== nextProductId) return false;
    } else {
      if (String(previous.name ?? '').trim() !== String(item.name ?? '').trim()) return false;
      if (String(previous.sku ?? '').trim() !== String(item.sku ?? '').trim()) return false;
    }
  }
  return String(previous.specification ?? '').trim() === String(item.specification ?? '').trim();
}

function normalizePackaging(packaging: PackagingInput[] | undefined, fallback: PackagingInput): PackagingInput[] {
  const values = packaging?.length ? packaging : [fallback];
  return values.map((item) => normalizePackagingItem({
    ...item,
    name: item.name ?? fallback.name ?? '',
    packCount: item.packCount ?? fallback.packCount,
  }));
}

function effectivePackSizes(packaging: PackagingInput[] | undefined, packCount: number | undefined): number[] {
  const sizes = normalizePackaging(packaging, { name: '', packCount: packCount ?? 1 })
    .map((item) => Math.trunc(item.packCount))
    .filter((count) => count > 0);
  return sizes.length ? sizes : [Math.max(1, Math.trunc(packCount ?? 1))];
}


function lastInsertId(result: { lastInsertRowid: number | bigint }): number {
  return Number(result.lastInsertRowid);
}

function rowId(row: Record<string, unknown> | undefined): number {
  return Number(row?.id ?? 0);
}

function nextProductSku(database: DatabaseSync, timestamp: string): string {
  const rows = database.prepare('SELECT sku FROM products WHERE sku LIKE ?').all('VT-%');
  const savedSequence = database
    .prepare("SELECT value FROM settings WHERE key = 'product_sku_last_value'")
    .get() as { value?: unknown } | undefined;
  let max = Number(savedSequence?.value ?? 0);
  if (!Number.isSafeInteger(max) || max < 0) max = 0;

  for (const row of rows) {
    const match = String(row.sku ?? '').trim().match(/^VT-(\d+)$/i);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value)) max = Math.max(max, value);
    }
  }

  const next = max + 1;
  database
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run('product_sku_last_value', String(next), timestamp);
  return `VT-${String(next).padStart(4, '0')}`;
}

export class DatabaseRepositories {
  private readonly orderNumbers: OrderNumberService;
  readonly productComponents: ProductComponentRepository;

  constructor(private readonly database: DatabaseSync) {
    this.orderNumbers = new OrderNumberService(database);
    this.productComponents = new ProductComponentRepository(database);
  }

  previewNextOrderNumber(date?: Date | string): string {
    return this.orderNumbers.preview(date);
  }

  listProducts(filters: { query?: string; name?: string; sku?: string; specification?: string; status?: ProductStatus } = {}) {
    const values: SqlValue[] = [];
    const conditions: string[] = [];
    const query = filters.query?.trim();
    if (query) {
      conditions.push('(p.name LIKE ? OR p.sku LIKE ? OR p.specification LIKE ?)');
      values.push(`%${query}%`, `%${query}%`, `%${query}%`);
    }
    for (const [field, value] of [
      ['p.name', filters.name],
      ['p.sku', filters.sku],
      ['p.specification', filters.specification],
    ] as const) {
      if (value?.trim()) {
        conditions.push(`${field} LIKE ?`);
        values.push(`%${value.trim()}%`);
      }
    }
    if (filters.status) {
      conditions.push('p.status = ?');
      values.push(filters.status);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.database
      .prepare(
        `SELECT p.*,
          COALESCE((SELECT json_group_array(json_object(
            'id', pp.id, 'name', pp.name, 'innerSize', pp.inner_size,
            'innerWeight', pp.inner_weight, 'outerSize', pp.outer_size,
            'outerLength', pp.outer_length,
            'outerWidth', pp.outer_width, 'outerHeight', pp.outer_height,
            'outerWeight', pp.outer_weight, 'packCount', pp.pack_count,
            'purchasePrice', pp.purchase_price,
            'sortOrder', pp.sort_order,
            'images', COALESCE((SELECT json_group_array(json_object(
              'id', ppi.id, 'relativePath', ppi.relative_path, 'originalName', ppi.original_name,
              'mimeType', ppi.mime_type, 'size', ppi.size_bytes, 'createdAt', ppi.created_at
            )) FROM product_packaging_images ppi WHERE ppi.packaging_id = pp.id ORDER BY ppi.created_at, ppi.id), '[]')
          )) FROM product_packaging pp WHERE pp.product_id = p.id ORDER BY pp.sort_order), '[]') AS packaging_json,
          COALESCE((SELECT json_group_array(json_object(
            'id', q.id, 'supplier', q.supplier, 'variant', q.variant,
            'price', q.price, 'isDefault', q.is_default
          )) FROM product_purchase_quotes q WHERE q.product_id = p.id
            ORDER BY q.is_default DESC, q.sort_order, q.id), '[]') AS purchase_quotes_json,
          COALESCE((SELECT json_group_array(json_object(
            'id', ordered_pi.id, 'relativePath', ordered_pi.relative_path, 'originalName', ordered_pi.original_name,
            'mimeType', ordered_pi.mime_type, 'size', ordered_pi.size_bytes,
            'category', ordered_pi.category, 'note', ordered_pi.note
          )) FROM (
            SELECT pi.id, pi.relative_path, pi.original_name, pi.mime_type, pi.size_bytes, pi.category, pi.note
            FROM product_images pi
            WHERE pi.product_id = p.id
            ORDER BY pi.sort_order, pi.id
          ) ordered_pi), '[]') AS images_json
          ,COALESCE((SELECT json_group_array(json_object(
            'id', pv.id, 'relativePath', pv.relative_path, 'originalName', pv.original_name,
            'mimeType', pv.mime_type, 'size', pv.size_bytes, 'createdAt', pv.created_at
          )) FROM product_videos pv WHERE pv.product_id = p.id ORDER BY pv.created_at, pv.id), '[]') AS videos_json
          ,COALESCE((SELECT json_group_array(json_object(
            'id', pa.id, 'category', pa.category, 'relativePath', pa.relative_path,
            'originalName', pa.original_name, 'mimeType', pa.mime_type,
            'size', pa.size_bytes, 'createdAt', pa.created_at
          )) FROM product_attachments pa WHERE pa.product_id = p.id ORDER BY pa.created_at, pa.id), '[]') AS attachments_json
         FROM products p ${where} ORDER BY p.updated_at DESC, p.id DESC`,
      )
      .all(...values);

    const productsList = rows.map((row) => ({
      ...row,
      colors: JSON.parse(String(row.colors_json)),
      batteryPlugs: JSON.parse(String(row.battery_plugs_json)),
      accessoryPrices: normalizeAccessoryPrices(JSON.parse(String(row.accessory_prices ?? '[]'))),
      accessoryPricesCustomized: Number(row.accessory_prices_customized ?? 0) === 1,
      packaging: JSON.parse(String(row.packaging_json)).map((item: PackagingInputLike) => mapPackagingRecord(item)),
      purchaseQuotes: mapStoredPurchaseQuotes(JSON.parse(String(row.purchase_quotes_json ?? '[]'))),
      images: JSON.parse(String(row.images_json)),
      videos: JSON.parse(String(row.videos_json ?? '[]')),
      attachments: JSON.parse(String(row.attachments_json)),
    }));
    const compMap = this.productComponents.mapForSystemProducts(productsList.map((p) => Number((p as { id?: unknown }).id ?? 0)));
    return productsList.map((p) => ({ ...p, components: compMap.get(Number((p as { id?: unknown }).id ?? 0)) ?? [] }));
  }

  /** 包装预设的统计原料：全库包装记录里与预设相关的几个字段，连同所属产品的分类一起带回。 */
  listPackagingRowsForPresets(): PackagingSourceRow[] {
    const rows = this.database
      .prepare(`
        SELECT pp.name, pp.inner_size, pp.outer_size, pp.pack_count, pp.purchase_price, p.category
        FROM product_packaging pp
        JOIN products p ON p.id = pp.product_id
      `)
      .all() as Array<{ name: string | null; inner_size: string | null; outer_size: string | null; pack_count: number | null; purchase_price: number | null; category: string | null }>;
    return rows.map((row) => ({
      name: row.name ?? '',
      innerSize: row.inner_size ?? '',
      outerSize: row.outer_size ?? '',
      packSize: row.pack_count ?? 1,
      purchasePrice: row.purchase_price == null ? '' : String(row.purchase_price),
      category: row.category ?? '',
    }));
  }

  /**
   * 产品库现存分类（含产品数）：包装管理的「可以装哪些产品」候选来源。
   * 手动输入的新分类不在其中，由调用方自行合并。
   */
  listProductCategoriesWithCounts(): Array<{ name: string; productCount: number }> {
    const rows = this.database
      .prepare(`
        SELECT TRIM(category) AS name, COUNT(*) AS product_count
        FROM products
        WHERE TRIM(category) != ''
        GROUP BY TRIM(category)
        ORDER BY product_count DESC, name ASC
      `)
      .all() as Array<{ name: string; product_count: number }>;
    return rows.map((row) => ({ name: row.name, productCount: Number(row.product_count) }));
  }

  /**
   * 颜色 / 插脚的可选清单来源：产品库里实际用过的取值。
   * 设置页「从产品库重新统计」与首次自动生成都用它。
   */
  listProductOptionRows(): Array<{ colors: string[]; batteryPlugs: string[] }> {
    const rows = this.database
      .prepare('SELECT colors_json, battery_plugs_json FROM products')
      .all() as Array<{ colors_json: string | null; battery_plugs_json: string | null }>;
    const parse = (value: string | null): string[] => {
      if (!value) return [];
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
      } catch {
        return [];
      }
    };
    return rows.map((row) => ({ colors: parse(row.colors_json), batteryPlugs: parse(row.battery_plugs_json) }));
  }

  /**
   * 类目默认配件即将被改写：先把旧模板固化到仍在跟随该类目的产品上。
   * 这样已经建好的产品保持原样，新模板只影响以后新建的产品。
   * 只写配件两列，不刷新 updated_at（避免产品库列表顺序被这批快照改动）。
   */
  freezeCategoryAccessoryPrices(category: string, items: unknown): number {
    const key = category.trim();
    if (!key) return 0;
    const result = this.database
      .prepare(`
        UPDATE products
        SET accessory_prices = ?, accessory_prices_customized = 1
        WHERE TRIM(category) = ?
          AND accessory_prices_customized = 0
          AND (accessory_prices IS NULL OR TRIM(accessory_prices) IN ('', '[]'))
      `)
      .run(json(normalizeAccessoryPrices(items)), key);
    return Number(result.changes ?? 0);
  }

  saveProduct(input: ProductInput, productId?: number) {
    const timestamp = now();
    // 报价数组是唯一事实：给了就用默认档的供应商与价格回写镜像列，没给（Excel 导入等老路径）沿用手上的值。
    const quotesProvided = Array.isArray(input.purchaseQuotes);
    const quotes = quotesProvided ? normalizePurchaseQuotes(input.purchaseQuotes) : [];
    const accessoryPricesProvided = Array.isArray(input.accessoryPrices);
    const accessoryPrices = accessoryPricesProvided ? normalizeAccessoryPrices(input.accessoryPrices) : [];
    const mirror = quotesProvided ? purchaseQuoteMirror(quotes) : { supplier: input.supplier ?? '', purchasePrice: input.purchasePrice == null ? '' : String(input.purchasePrice) };
    const mirrorPrice = mirror.purchasePrice.trim() === '' ? null : Number(mirror.purchasePrice);
    const mirrorSupplier = mirror.supplier;
    return withTransaction(this.database, (database) => {
      let id = productId;
      const existingPackagingImages = productId
        ? this.database.prepare(`
            SELECT pp.id AS packaging_id, ppi.id, ppi.relative_path, ppi.original_name, ppi.mime_type, ppi.size_bytes, ppi.created_at
            FROM product_packaging pp
            JOIN product_packaging_images ppi ON ppi.packaging_id = pp.id
            WHERE pp.product_id = ?
          `).all(productId) as Array<Record<string, unknown>>
        : [];
      if (id) {
        database
          .prepare(
            `UPDATE products SET name = ?, specification = ?, category = ?, purchase_price = ?,
              parameters = ?, supplier = ?, colors_json = ?, battery_plugs_json = ?, battery_voltage = COALESCE(?, battery_voltage),
              accessories = ?, remark = ?, status = ?,
              accessory_prices = COALESCE(?, accessory_prices),
              accessory_prices_customized = CASE WHEN ? THEN 1 ELSE accessory_prices_customized END,
              updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.name.trim(),
            input.specification ?? '',
            input.category ?? '',
            mirrorPrice,
            input.parameters ?? '',
            mirrorSupplier,
            json(input.colors),
            json(input.batteryPlugs),
            input.batteryVoltage ?? null,
            input.accessories ?? '',
            input.remark ?? '',
            input.status ?? 'active',
            accessoryPricesProvided ? json(accessoryPrices) : null,
            accessoryPricesProvided ? 1 : 0,
            timestamp,
            id,
          );
        database.prepare('DELETE FROM product_packaging WHERE product_id = ?').run(id);
      } else {
        const sku = nextProductSku(database, timestamp);
        id = lastInsertId(
          database
            .prepare(
              `INSERT INTO products
                (name, sku, specification, parameters, category, purchase_price, supplier, colors_json, battery_plugs_json, battery_voltage, accessories, accessory_prices, accessory_prices_customized, remark, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.name.trim(),
              sku,
              input.specification ?? '',
              input.parameters ?? '',
              input.category ?? '',
              mirrorPrice,
              mirrorSupplier,
              json(input.colors),
              json(input.batteryPlugs),
              input.batteryVoltage ?? '21V',
              input.accessories ?? '',
              json(accessoryPrices),
              accessoryPricesProvided ? 1 : 0,
              input.remark ?? '',
              input.status ?? 'active',
              timestamp,
              timestamp,
            ),
        );
      }

      const packaging = input.packaging ?? [];
      const insertPackaging = database.prepare(
        `INSERT INTO product_packaging
          (product_id, name, inner_size, inner_weight, outer_size, outer_length, outer_width, outer_height, outer_weight, pack_count, purchase_price, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertedPackagingIds: number[] = [];
      packaging.forEach((item, index) => {
        const normalized = normalizePackagingItem(item);
        const result = insertPackaging.run(
          id,
          normalized.name,
          normalized.innerSize,
          normalized.innerWeight,
          normalized.outerSize,
          normalized.outerLength,
          normalized.outerWidth,
          normalized.outerHeight,
          normalized.outerWeight,
          normalized.packCount,
          normalized.purchasePrice,
          index,
          timestamp,
          timestamp,
        );
        insertedPackagingIds[index] = lastInsertId(result);
        const previousId = item.id == null ? 0 : Number(item.id);
        if (previousId && insertedPackagingIds[index]) {
          const selectedImageIds = Array.isArray(item.imageIds) ? new Set(item.imageIds.map(Number)) : undefined;
          const images = existingPackagingImages.filter((image) => Number(image.packaging_id) === previousId && (!selectedImageIds || selectedImageIds.has(Number(image.id))));
          const insertImage = database.prepare(`
            INSERT INTO product_packaging_images
              (packaging_id, relative_path, original_name, mime_type, size_bytes, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `);
          images.forEach((image) => insertImage.run(
            insertedPackagingIds[index],
            String(image.relative_path),
            String(image.original_name),
            String(image.mime_type),
            Number(image.size_bytes),
            String(image.created_at),
          ));
        }
      });

      if (quotesProvided) {
        database.prepare('DELETE FROM product_purchase_quotes WHERE product_id = ?').run(id);
        const insertQuote = database.prepare(
          `INSERT INTO product_purchase_quotes
            (product_id, supplier, variant, price, is_default, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        quotes.forEach((quote, index) => insertQuote.run(
          id,
          quote.supplier,
          quote.variant,
          quote.price === '' ? 0 : Number(quote.price),
          quote.isDefault ? 1 : 0,
          index,
          timestamp,
          timestamp,
        ));
      } else {
        // 没带报价数组的路径（Excel 导入、老客户端）：保证至少有一条默认档，镜像列不会成为孤儿事实。
        const hasQuote = database.prepare('SELECT 1 FROM product_purchase_quotes WHERE product_id = ?').get(id);
        if (!hasQuote && (mirrorPrice != null || mirrorSupplier)) {
          database.prepare(
            `INSERT INTO product_purchase_quotes
              (product_id, supplier, variant, price, is_default, sort_order, created_at, updated_at)
             VALUES (?, ?, '', ?, 1, 0, ?, ?)`,
          ).run(id, mirrorSupplier, mirrorPrice ?? 0, timestamp, timestamp);
        }
      }

      if (input.components !== undefined) {
        new ProductComponentRepository(database).saveForSystemProduct(id, input.components);
      }
      return this.listProducts({}).find((product) => rowId(product) === id);
    });
  }

  /** 在售 ↔ 停售 互切。故意不刷新 updated_at：产品库按最近更新排序，改状态不该让老品窜到最前。 */
  setProductStatus(productId: number, status: ProductStatus) {
    if (status === 'draft') return null;
    const result = this.database.prepare('UPDATE products SET status = ? WHERE id = ?').run(status, productId);
    return result.changes > 0 ? this.getProduct(productId) : null;
  }

  importProducts(inputs: ProductImportInput[]) {
    return withTransaction(this.database, () => {
      let created = 0;
      let updated = 0;
      const products = inputs.map(({ sourceSku, product }) => {
        // 按 SKU 匹配非草稿产品：停售的老品也要对上，否则重复导入会长出一条同 SKU 的新品。
        const existing = sourceSku?.trim()
          ? this.database.prepare("SELECT id, status FROM products WHERE sku = ? AND status != 'draft' ORDER BY id LIMIT 1").get(sourceSku.trim()) as { id?: number; status?: string } | undefined
          : undefined;
        // 导入不带状态列，更新时保留原状态（停售的不会因为导一次 Excel 就回到在售）。
        if (existing?.id != null) product.status = normalizeProductStatus(existing.status);
        const saved = this.saveProduct(product, existing?.id == null ? undefined : Number(existing.id));
        if (existing?.id == null) created += 1;
        else updated += 1;
        if (!saved) throw new Error('产品导入保存失败');
        return saved;
      });
      return { created, updated, products };
    });
  }

  /** 删除系统产品前检查引用；有关联客户产品/订单/单据时应改为停用，避免供应商映射和快照失联。 */
  productUsage(productId: number): { customerProducts: number; orderItems: number; quotationItems: number; salesDocumentItems: number } {
    const row = this.database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM customer_products WHERE system_product_id = ?) AS customer_products,
        (SELECT COUNT(*) FROM order_items WHERE product_id = ?) AS order_items,
        (SELECT COUNT(*) FROM quotation_items WHERE product_id = ?) AS quotation_items,
        (SELECT COUNT(*) FROM sales_document_items WHERE product_id = ?) AS sales_document_items
    `).get(productId, productId, productId, productId) as Record<string, unknown> | undefined;
    return {
      customerProducts: Number(row?.customer_products ?? 0),
      orderItems: Number(row?.order_items ?? 0),
      quotationItems: Number(row?.quotation_items ?? 0),
      salesDocumentItems: Number(row?.sales_document_items ?? 0),
    };
  }

  deleteProduct(productId: number): string[] {
    const paths = [
      ...this.database.prepare('SELECT relative_path FROM product_images WHERE product_id = ?').all(productId),
      ...this.database.prepare(`SELECT ppi.relative_path FROM product_packaging_images ppi JOIN product_packaging pp ON pp.id = ppi.packaging_id WHERE pp.product_id = ?`).all(productId),
      ...this.database.prepare('SELECT relative_path FROM product_attachments WHERE product_id = ?').all(productId),
      ...this.database.prepare('SELECT relative_path FROM product_videos WHERE product_id = ?').all(productId),
    ].map((row) => String((row as { relative_path?: unknown }).relative_path ?? '')).filter(Boolean);
    this.database.prepare('DELETE FROM products WHERE id = ?').run(productId);
    return paths;
  }

  getProduct(productId: number) {
    return this.listProducts().find((product) => rowId(product) === productId);
  }

  addProductImage(
    productId: number,
    image: { relativePath: string; originalName: string; mimeType: string; size: number },
    category = DEFAULT_PRODUCT_IMAGE_CATEGORY,
    note = '',
  ) {
    const createdAt = now();
    const imageId = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO product_images
            (product_id, relative_path, original_name, mime_type, size_bytes, sort_order, created_at, category, note)
           VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM product_images WHERE product_id = ?), ?, ?, ?)`,
        )
        .run(productId, image.relativePath, image.originalName, image.mimeType, image.size, productId, createdAt, category, note),
    );
    return this.database.prepare('SELECT * FROM product_images WHERE id = ?').get(imageId);
  }

  addProductVideo(
    productId: number,
    video: { relativePath: string; originalName: string; mimeType: string; size: number; transcodeStatus?: string },
  ) {
    const createdAt = now();
    const videoId = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO product_videos
            (product_id, relative_path, original_name, mime_type, size_bytes, transcode_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(productId, video.relativePath, video.originalName, video.mimeType, video.size, video.transcodeStatus ?? 'pending', createdAt),
    );
    return this.database.prepare('SELECT * FROM product_videos WHERE id = ?').get(videoId);
  }

  /** 转码成功后把压缩结果落库：文件已被替换，体积换成压缩后的。 */
  completeProductVideoTranscode(videoId: number, sizeBytes: number): boolean {
    const result = this.database
      .prepare("UPDATE product_videos SET transcode_status = 'done', size_bytes = ?, transcoded_size_bytes = ? WHERE id = ?")
      .run(sizeBytes, sizeBytes, videoId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 转码失败：保留原文件，只把状态标成 failed，界面照常能播放原画质。 */
  failProductVideoTranscode(videoId: number): boolean {
    const result = this.database
      .prepare("UPDATE product_videos SET transcode_status = 'failed' WHERE id = ?")
      .run(videoId);
    return Number(result.changes ?? 0) > 0;
  }

  /**
   * 待转码的视频（含卡在 processing 的）：服务重启后 processing 不会自动回到 pending，
   * 这里一并返回，由队列重置后重跑 —— 否则那条视频会永远停在「压缩中」。
   */
  listPendingVideoTranscodes(): Array<{ id: number; relativePath: string; originalName: string }> {
    const rows = this.database
      .prepare("SELECT id, relative_path, original_name FROM product_videos WHERE transcode_status IN ('pending', 'processing') ORDER BY id")
      .all() as Array<{ id: number; relative_path: string; original_name: string }>;
    return rows.map((row) => ({ id: Number(row.id), relativePath: String(row.relative_path), originalName: String(row.original_name) }));
  }

  /** 领取一个转码任务：把状态推进到 processing，避免重复入队。 */
  claimVideoTranscode(videoId: number): boolean {
    const result = this.database
      .prepare("UPDATE product_videos SET transcode_status = 'processing' WHERE id = ? AND transcode_status IN ('pending', 'processing')")
      .run(videoId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 删除一条产品视频并返回文件路径（不存在返回 null），文件由调用方落盘删除。 */
  deleteProductVideo(productId: number, videoId: number): string | null {
    const row = this.database
      .prepare('SELECT relative_path FROM product_videos WHERE id = ? AND product_id = ?')
      .get(videoId, productId) as { relative_path?: unknown } | undefined;
    if (!row) return null;
    this.database.prepare('DELETE FROM product_videos WHERE id = ?').run(videoId);
    return String(row.relative_path ?? '');
  }

  updateProductImage(productId: number, imageId: number, patch: { category?: string; note?: string }): boolean {
    const assignments: string[] = [];
    const values: SqlValue[] = [];
    if (patch.category !== undefined) {
      assignments.push('category = ?');
      values.push(patch.category);
    }
    if (patch.note !== undefined) {
      assignments.push('note = ?');
      values.push(patch.note);
    }
    if (!assignments.length) return false;
    const result = this.database
      .prepare(`UPDATE product_images SET ${assignments.join(', ')} WHERE id = ? AND product_id = ?`)
      .run(...values, imageId, productId);
    return Number(result.changes ?? 0) > 0;
  }

  getProductPackaging(productId: number, packagingId: number) {
    return this.database.prepare('SELECT * FROM product_packaging WHERE id = ? AND product_id = ?').get(packagingId, productId);
  }

  addProductPackagingImage(
    packagingId: number,
    image: { relativePath: string; originalName: string; mimeType: string; size: number },
  ) {
    const createdAt = now();
    const imageId = lastInsertId(this.database.prepare(`
      INSERT INTO product_packaging_images
        (packaging_id, relative_path, original_name, mime_type, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(packagingId, image.relativePath, image.originalName, image.mimeType, image.size, createdAt));
    return this.database.prepare('SELECT * FROM product_packaging_images WHERE id = ?').get(imageId);
  }

  removeProductPackagingImage(packagingId: number, imageId: number): string | undefined {
    const image = this.database.prepare('SELECT relative_path FROM product_packaging_images WHERE id = ? AND packaging_id = ?').get(imageId, packagingId) as { relative_path?: unknown } | undefined;
    if (!image) return undefined;
    this.database.prepare('DELETE FROM product_packaging_images WHERE id = ? AND packaging_id = ?').run(imageId, packagingId);
    return String(image.relative_path);
  }

  removeProductImage(productId: number, imageId: number): string | undefined {
    const image = this.database
      .prepare('SELECT relative_path FROM product_images WHERE id = ? AND product_id = ?')
      .get(imageId, productId);
    if (!image) return undefined;
    this.database.prepare('DELETE FROM product_images WHERE id = ? AND product_id = ?').run(imageId, productId);
    return String(image.relative_path);
  }

  listProductAttachments(productId: number) {
    return this.database
      .prepare('SELECT * FROM product_attachments WHERE product_id = ? ORDER BY created_at, id')
      .all(productId);
  }

  addProductAttachment(
    productId: number,
    category: string,
    file: { relativePath: string; originalName: string; mimeType: string; size: number },
  ) {
    const id = lastInsertId(this.database.prepare(`
      INSERT INTO product_attachments
        (product_id, category, relative_path, original_name, mime_type, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(productId, category, file.relativePath, file.originalName, file.mimeType, file.size, now()));
    return this.database.prepare('SELECT * FROM product_attachments WHERE id = ?').get(id);
  }

  updateProductAttachmentCategory(attachmentId: number, productId: number, category: string): boolean {
    const result = this.database.prepare('UPDATE product_attachments SET category = ? WHERE id = ? AND product_id = ?').run(category, attachmentId, productId);
    return Number(result.changes ?? 0) > 0;
  }

  deleteProductAttachment(productId: number, attachmentId: number): string | undefined {
    const attachment = this.database.prepare('SELECT relative_path FROM product_attachments WHERE id = ? AND product_id = ?').get(attachmentId, productId) as { relative_path?: unknown } | undefined;
    if (!attachment) return undefined;
    this.database.prepare('DELETE FROM product_attachments WHERE id = ? AND product_id = ?').run(attachmentId, productId);
    return String(attachment.relative_path ?? '');
  }

  reorderProductImages(productId: number, imageIds: number[]): boolean {
    const rows = this.database
      .prepare('SELECT id FROM product_images WHERE product_id = ? ORDER BY id')
      .all(productId) as Array<{ id?: unknown }>;
    const existingIds = rows.map((row) => Number(row.id));
    const requestedIds = [...new Set(imageIds.map(Number))];
    if (requestedIds.length !== existingIds.length || requestedIds.some((id) => !existingIds.includes(id))) return false;
    withTransaction(this.database, (database) => {
      const update = database.prepare('UPDATE product_images SET sort_order = ? WHERE id = ? AND product_id = ?');
      requestedIds.forEach((imageId, index) => update.run(index, imageId, productId));
    });
    return true;
  }

  listCustomerProducts(filters: { query?: string; name?: string; sku?: string; specification?: string } = {}) {
    const values: SqlValue[] = [];
    const conditions: string[] = [];
    const query = filters.query?.trim();
    if (query) {
      conditions.push('(name LIKE ? OR sku LIKE ? OR specification LIKE ?)');
      values.push(`%${query}%`, `%${query}%`, `%${query}%`);
    }
    for (const [field, value] of [
      ['name', filters.name],
      ['sku', filters.sku],
      ['specification', filters.specification],
    ] as const) {
      if (value?.trim()) {
        conditions.push(`${field} LIKE ?`);
        values.push(`%${value.trim()}%`);
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.database
      .prepare(`SELECT * FROM customer_products ${where} ORDER BY updated_at DESC, id DESC`)
      .all(...values)
      .map((row) => {
        const packaging = JSON.parse(String(row.packaging_json)).map((item: PackagingInputLike) => mapPackagingRecord(item));
        return { ...row, packaging, packCount: Number(packaging[0]?.packCount ?? 1) };
      });
  }

  saveCustomerProduct(input: CustomerProductInput, productId?: number) {
    const timestamp = now();
    const existing = productId
      ? this.database.prepare('SELECT packaging_json, remark FROM customer_products WHERE id = ?').get(productId) as Record<string, unknown> | undefined
      : undefined;
    const existingPackaging = existing?.packaging_json
      ? (JSON.parse(String(existing.packaging_json)) as PackagingInputLike[])
        .map((item) => mapPackagingRecord(item))
      : undefined;
    const packaging = input.packaging?.length
      ? normalizePackaging(input.packaging, { packCount: input.packCount ?? input.packaging[0]?.packCount ?? 1 })
      : existingPackaging?.length
        ? existingPackaging.map((item, index) => index === 0 && input.packCount != null
          ? { ...item, packCount: Math.trunc(input.packCount) }
          : item)
        : normalizePackaging(undefined, { name: '', packCount: input.packCount ?? 1 });
    const remark = input.remark === undefined ? String(existing?.remark ?? '') : input.remark;
    if (productId) {
      this.database
        .prepare(
          `UPDATE customer_products SET name = ?, sku = ?, specification = ?, packaging_json = ?, remark = ?, updated_at = ? WHERE id = ?`,
        )
        .run(input.name.trim(), input.sku ?? '', input.specification ?? '', json(packaging), remark, timestamp, productId);
      return this.listCustomerProducts().find((product) => rowId(product) === productId);
    }
    const id = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO customer_products (name, sku, specification, packaging_json, remark, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.name.trim(), input.sku ?? '', input.specification ?? '', json(packaging), remark, timestamp, timestamp),
    );
    return this.listCustomerProducts().find((product) => rowId(product) === id);
  }

  deleteCustomerProduct(productId: number): void {
    this.database.prepare('DELETE FROM customer_products WHERE id = ?').run(productId);
  }

  getCustomerProduct(productId: number) {
    return this.listCustomerProducts().find((product) => rowId(product) === productId);
  }

  createOrder(input: CreateOrderInput) {
    const timestamp = now();
    const paymentPolicy = normalizePaymentPolicy(input.paymentPolicy);
    // 快速单创建即视为已发货；先款后货订单在收到定金前只能是草稿，不能进入待备货。
    const status = input.quick ? 'shipped' : input.isDraft || paymentPolicy === 'prepay' ? 'draft' : 'pending_stock';
    const settlementType = input.settlementType === 'personal' ? 'personal' : 'corporate';
    return withTransaction(this.database, (database) => {
      // 订单号按「下单时间」而非保存时刻生成：补录历史订单时单号跟日期一致。
      const orderNo = input.orderNo.trim() || this.orderNumbers.next(input.orderedAt);
      const logisticsMethod = normalizeLogisticsMethod(input.logisticsMethod);
      // 快递/平台物流月结，不记单票物流费（毛利也不再要求录这一项）；快速单允许直接记本单快递成本。
      const logisticsCostCents = input.quick || needsLogisticsFee(logisticsMethod) ? input.logisticsCostCents ?? null : 0;
      const amountCents = input.amountCents ?? Math.round((input.amount ?? 0) * 100);
      const orderId = lastInsertId(
        database
          .prepare(
        `INSERT INTO orders
          (customer_id, customer_name, customer_contact_name, customer_contact_phone, customer_shipping_info,
           order_no, ordered_at, recipient_name, recipient_info, amount, amount_cents, shipping_cents,
           logistics_cost_cents, label_cost_cents, other_cost_cents, other_cost_note, cost_confirmed,
           tracking_no, payment_note, order_detail, remark, status, channel, quick_order, quick_cost_json, logistics_method, source_sales_document_id, settlement_type,
           personal_invoice, company_id, payment_policy, deposit_percent, credit_days, created_at, updated_at, created_by,
           platform, platform_order_no, platform_status, platform_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
          .run(
            input.customerId ?? null,
            input.customerName ?? '',
            input.customerContactName ?? '',
            input.customerContactPhone ?? '',
            input.customerShippingInfo ?? '',
            orderNo,
            input.orderedAt,
            input.recipientName ?? '',
            input.recipientInfo ?? '',
            input.amount ?? amountCents / 100,
            amountCents,
            input.shippingCents ?? 0,
            logisticsCostCents,
            input.labelCostCents ?? null,
            input.otherCostCents ?? null,
            input.otherCostNote ?? '',
            input.costConfirmed ? 1 : 0,
            input.trackingNo ?? '',
            input.paymentNote ?? '',
            input.orderDetail ?? '',
            input.remark ?? '',
            status,
            input.channel ?? 'offline',
            input.quick ? 1 : 0,
            input.quick ? input.quickCostJson ?? '[]' : '[]',
            logisticsMethod,
            input.sourceSalesDocumentId ?? null,
            settlementType,
            input.personalInvoice ? 1 : 0,
            input.companyId ?? null,
            paymentPolicy,
            Math.max(0, Math.min(100, Math.trunc(Number(input.depositPercent) || 0))),
            Math.max(0, Math.trunc(Number(input.creditDays) || 0)),
            timestamp,
            timestamp,
            input.createdBy ?? '',
            input.platform ?? '',
            input.platformOrderNo ?? '',
            input.platformStatus ?? '',
            input.platformSyncedAt ?? null,
          ),
      );
      const importedReceipts = (input.receipts ?? [])
        .map((receipt) => ({
          receivedAt: String(receipt.receivedAt ?? '').trim() || timestamp.slice(0, 10),
          amountCents: Math.max(0, Math.trunc(Number(receipt.amountCents) || 0)),
          paymentMethod: String(receipt.paymentMethod ?? '').trim(),
          // 线上订单收款统一归到固定收款方。
          payeeName: (input.channel ?? 'offline') === 'online' ? ONLINE_RECEIPT_PAYEE : String(receipt.payeeName ?? '').trim(),
          note: String(receipt.note ?? '').trim(),
          createdAt: receipt.createdAt ? String(receipt.createdAt) : timestamp,
        }))
        .filter((receipt) => receipt.amountCents > 0);
      const receivedCents = importedReceipts.reduce((sum, receipt) => sum + receipt.amountCents, 0);
      database.prepare(`
        INSERT INTO order_finance
          (order_id, receivable_cents, received_cents, outstanding_cents, payment_status, proof_status, invoice_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'none', 'not_requested', ?, ?)
      `).run(
        orderId,
        amountCents,
        receivedCents,
        calculateOutstandingCents(amountCents, receivedCents),
        deriveFinancePaymentStatus(amountCents, receivedCents),
        timestamp,
        timestamp,
      );
      if (importedReceipts.length) {
        const insertReceipt = database.prepare(`
          INSERT INTO finance_receipts
            (order_id, payment_proof_id, received_at, amount_cents, payment_method, payee_name, note, created_at, updated_at)
          VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const receipt of importedReceipts) {
          insertReceipt.run(
            orderId,
            receipt.receivedAt,
            receipt.amountCents,
            receipt.paymentMethod,
            receipt.payeeName,
            receipt.note,
            receipt.createdAt,
            receipt.createdAt,
          );
        }
      }

      const itemIds: number[] = [];
      const insertItem = database.prepare(
        `INSERT INTO order_items
          (order_id, customer_product_id, product_id, name, sku, specification, packaging_name, pack_count, quantity,
           unit_price_cents, amount_cents, freight_per_box_cents, remark, label_requirement, is_accessory, battery_count,
           machine_cost_cents, battery_cost_cents, charger_cost_cents, packaging_cost_cents,
           accessory_cost_cents, other_cost_cents, cost_confirmed, image_relative_path,
           platform_spec_id, platform_product_id, needs_stock,
           stock_supplier, stock_supplier_product_name, stock_supplier_spec,
           bundle_group_key, bundle_per_unit,
           sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertBoxSize = database.prepare(
        `INSERT INTO order_item_box_sizes
          (order_item_id, packaging_name, outer_length, outer_width, outer_height, outer_weight, pack_count, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertOrderAttachment = database.prepare(`
        INSERT INTO order_contracts
          (order_id, category, source_customer_product_id, relative_path, original_name, mime_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const attachment of input.orderAttachments ?? []) {
        insertOrderAttachment.run(orderId, attachment.category, attachment.sourceCustomerProductId ?? null, attachment.relativePath, attachment.originalName, attachment.mimeType, attachment.size, timestamp);
      }

      input.items.forEach((item, itemIndex) => {
        const packaging = normalizePackaging(item.packaging, {
          name: item.packagingName,
          packCount: item.packCount ?? 1,
        });
        const itemId = lastInsertId(
          insertItem.run(
            orderId,
            item.customerProductId ?? null,
            item.productId ?? null,
            item.name,
            item.sku ?? '',
            item.specification ?? '',
            packaging[0]?.name ?? item.packagingName ?? '',
            packaging[0]?.packCount ?? item.packCount ?? 1,
            item.quantity,
            item.unitPriceCents ?? 0,
            item.amountCents ?? Math.round(item.quantity * (item.unitPriceCents ?? 0)),
            item.freightPerBoxCents ?? 0,
            item.remark ?? '',
            item.labelRequirement ?? '',
            item.isAccessory ? 1 : 0,
            Math.max(0, Math.trunc(item.batteryCount ?? 1)),
            item.machineCostCents ?? null,
            item.batteryCostCents ?? null,
            item.chargerCostCents ?? null,
            item.packagingCostCents ?? null,
            item.accessoryCostCents ?? null,
            item.otherCostCents ?? null,
            item.costConfirmed ? 1 : 0,
            item.imageRelativePath ?? null,
            item.platformSpecId ?? '',
            item.platformProductId ?? '',
            item.needsStock === undefined ? 1 : item.needsStock ? 1 : 0,
            item.stockSupplier ?? '',
            item.stockSupplierProductName ?? '',
            item.stockSupplierSpec ?? '',
            String(item.bundleGroupKey ?? '').trim(),
            Math.max(0, Math.trunc(Number(item.bundlePerUnit ?? 0))),
            itemIndex,
            timestamp,
            timestamp,
          ),
        );
        itemIds.push(itemId);
        packaging.forEach((size, sizeIndex) => {
          insertBoxSize.run(
            itemId,
            size.name ?? '',
            numberOrZero(size.outerLength),
            numberOrZero(size.outerWidth),
            numberOrZero(size.outerHeight),
            numberOrZero(size.outerWeight),
            Math.trunc(size.packCount),
            sizeIndex,
          );
        });
      });

      // 快速单没有箱唛/发货流程，不生成箱唛。
      if (!input.quick) this.createAutomaticLabels(database, orderId, input.items, itemIds, timestamp);
      return this.getOrderDetail(orderId);
    });
  }

  updateOrder(orderId: number, input: UpdateOrderInput, options: { preserveItems?: boolean } = {}) {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const existing = database.prepare(`SELECT id, customer_id, customer_name, customer_contact_name, customer_contact_phone,
        customer_shipping_info, recipient_name, recipient_info, shipping_cents, tracking_no, payment_note, order_detail, remark,
        channel, logistics_method, settlement_type, company_id, payment_policy, deposit_percent, credit_days,
        logistics_cost_cents, label_cost_cents, other_cost_cents, other_cost_note, cost_confirmed,
        quick_order, quick_cost_json, finance_master_order_id
        FROM orders WHERE id = ?`).get(orderId) as Record<string, unknown> | undefined;
      if (!existing) return undefined;
      const isQuick = Number(existing.quick_order ?? 0) === 1;
      const quickCostJson = isQuick
        ? (input.quickCostJson === undefined ? String(existing.quick_cost_json ?? '[]') : input.quickCostJson)
        : String(existing.quick_cost_json ?? '[]');
      // 更新接口允许旧客户端只提交部分字段：字段缺失时沿用原值，不能用默认值把已有数据清空。
      const settlementType = input.settlementType === undefined
        ? (existing.settlement_type === 'personal' ? 'personal' : 'corporate')
        : input.settlementType === 'personal' ? 'personal' : 'corporate';
      const previousItems = database.prepare(`SELECT id, customer_product_id, product_id, name, sku, specification, pack_count, quantity, remark, label_requirement, is_accessory,
        machine_cost_cents, battery_cost_cents, battery_count, charger_cost_cents,
        packaging_cost_cents, accessory_cost_cents, other_cost_cents, cost_confirmed, image_relative_path, unit_price_cents,
        stock_confirmed_quantity, stock_confirmed_at,
        platform_product_id, platform_spec_id, needs_stock,
        stock_supplier, stock_supplier_product_name, stock_supplier_spec,
        bundle_group_key, bundle_per_unit,
        customer_product_id AS stock_customer_product_id, product_id AS stock_product_id,
        COALESCE(needs_stock, 1) AS stock_needs_stock
        FROM order_items WHERE order_id = ? ORDER BY sort_order, id`).all(orderId) as Array<Record<string, unknown>>;
      const previousLogisticsMethod = normalizeLogisticsMethod(existing.logistics_method);
      const logisticsMethod = normalizeLogisticsMethod(input.logisticsMethod, previousLogisticsMethod);
      const preserveNullableCost = (value: number | null | undefined, previous: unknown): number | null => {
        if (value !== undefined) return value;
        return previous == null ? null : Number(previous);
      };
      // 只有线下物流记单票物流费；快递/平台物流（月结）和自提一律归零；快速单允许直接记本单快递成本。
      const logisticsCostCents = isQuick || needsLogisticsFee(logisticsMethod)
        ? preserveNullableCost(input.logisticsCostCents, existing.logistics_cost_cents)
        : 0;
      const labelCostCents = preserveNullableCost(input.labelCostCents, existing.label_cost_cents);
      const otherCostCents = preserveNullableCost(input.otherCostCents, existing.other_cost_cents);
      const otherCostNote = input.otherCostNote === undefined ? String(existing.other_cost_note ?? '') : input.otherCostNote;
      const orderCostConfirmed = input.costConfirmed === undefined ? Boolean(existing.cost_confirmed) : input.costConfirmed;

      const amountCents = input.amountCents ?? Math.round((input.amount ?? 0) * 100);

      database
        .prepare(
          `UPDATE orders SET customer_id = ?, customer_name = ?, customer_contact_name = ?, customer_contact_phone = ?,
            customer_shipping_info = ?, order_no = ?, ordered_at = ?,
            recipient_name = ?, recipient_info = ?, amount = ?, amount_cents = ?, shipping_cents = ?,
            logistics_cost_cents = ?, label_cost_cents = ?, other_cost_cents = ?, other_cost_note = ?, cost_confirmed = ?,
            tracking_no = ?, payment_note = ?, order_detail = ?, remark = ?, channel = ?, logistics_method = ?, quick_cost_json = ?, settlement_type = ?, personal_invoice = ?, company_id = ?,
            payment_policy = ?, deposit_percent = ?, credit_days = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          input.customerId === undefined ? (existing.customer_id == null ? null : Number(existing.customer_id)) : input.customerId,
          input.customerName === undefined ? String(existing.customer_name ?? '') : input.customerName,
          input.customerContactName === undefined ? String(existing.customer_contact_name ?? '') : input.customerContactName,
          input.customerContactPhone === undefined ? String(existing.customer_contact_phone ?? '') : input.customerContactPhone,
          input.customerShippingInfo === undefined ? String(existing.customer_shipping_info ?? '') : input.customerShippingInfo,
          input.orderNo.trim(),
          input.orderedAt,
          input.recipientName === undefined ? String(existing.recipient_name ?? '') : input.recipientName,
          input.recipientInfo === undefined ? String(existing.recipient_info ?? '') : input.recipientInfo,
          input.amount ?? amountCents / 100,
          amountCents,
          input.shippingCents === undefined ? Number(existing.shipping_cents ?? 0) : input.shippingCents,
          logisticsCostCents,
          labelCostCents,
          otherCostCents,
          otherCostNote,
          orderCostConfirmed ? 1 : 0,
          input.trackingNo === undefined ? String(existing.tracking_no ?? '') : input.trackingNo,
          input.paymentNote === undefined ? String(existing.payment_note ?? '') : input.paymentNote,
          input.orderDetail === undefined ? String(existing.order_detail ?? '') : input.orderDetail,
          input.remark === undefined ? String(existing.remark ?? '') : input.remark,
          input.channel ?? String(existing.channel ?? 'offline'),
          logisticsMethod,
          quickCostJson,
          settlementType,
          input.personalInvoice === undefined ? Number(existing.personal_invoice ?? 0) : input.personalInvoice ? 1 : 0,
          input.companyId === undefined ? (existing.company_id == null ? null : Number(existing.company_id)) : input.companyId,
          input.paymentPolicy === undefined ? normalizePaymentPolicy(existing.payment_policy) : normalizePaymentPolicy(input.paymentPolicy),
          input.depositPercent === undefined
            ? Math.max(0, Math.min(100, Math.trunc(Number(existing.deposit_percent) || 0)))
            : Math.max(0, Math.min(100, Math.trunc(Number(input.depositPercent) || 0))),
          input.creditDays === undefined
            ? Math.max(0, Math.trunc(Number(existing.credit_days) || 0))
            : Math.max(0, Math.trunc(Number(input.creditDays) || 0)),
          timestamp,
          orderId,
        );

      // 订单金额变动时同步财务快照，保证应收/未收/付款状态与订单实时一致。
      // 已是财务主单（有拆分单/合并单挂着）时，应收是整组口径，不能按单个订单金额覆盖；
      // 只按整组实际收款/退款重算已收与状态，非主单 finance 继续保持清零。
      const financeRow = database.prepare('SELECT received_cents FROM order_finance WHERE order_id = ?').get(orderId) as { received_cents?: unknown } | undefined;
      if (financeRow) {
        if (existing.finance_master_order_id != null) {
          // 拆分单/被合并单的财务挂在主单上，编辑自身不能重新长出应收。
          zeroOrderFinance(database, orderId);
        } else {
          // merged / merged_back 是已合并归档的记录：应收跟着主单金额走，不算“有财务子单”。
          const hasFinanceChildren = database.prepare("SELECT 1 AS found FROM orders WHERE finance_master_order_id = ? AND status NOT IN ('merged', 'merged_back') LIMIT 1").get(orderId) !== undefined;
          if (hasFinanceChildren) {
            refreshGroupFinanceFromTransactions(database, orderId);
          } else {
            const receivedCents = Number(financeRow.received_cents ?? 0);
            database.prepare(`
              UPDATE order_finance SET receivable_cents = ?, outstanding_cents = ?, payment_status = ?, updated_at = ?
              WHERE order_id = ?
            `).run(amountCents, calculateOutstandingCents(amountCents, receivedCents), deriveFinancePaymentStatus(amountCents, receivedCents), timestamp, orderId);
          }
        }
      }

      if (options.preserveItems) {
        const insertAttachment = database.prepare(`
          INSERT OR IGNORE INTO order_contracts
            (order_id, category, source_customer_product_id, relative_path, original_name, mime_type, size_bytes, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const attachment of input.orderAttachments ?? []) {
          insertAttachment.run(orderId, attachment.category, attachment.sourceCustomerProductId ?? null, attachment.relativePath, attachment.originalName, attachment.mimeType, attachment.size, timestamp);
        }
        const updateItemCosts = database.prepare(`
          UPDATE order_items SET machine_cost_cents = ?, battery_cost_cents = ?, battery_count = ?, charger_cost_cents = ?,
            packaging_cost_cents = ?, accessory_cost_cents = ?, other_cost_cents = ?, cost_confirmed = ?, updated_at = ?
          WHERE id = ? AND order_id = ?
        `);
        input.items.forEach((item, index) => {
          const previousItem = previousItems[index];
          if (!previousItem) return;
          const batteryCount = item.batteryCount === undefined
            ? Math.max(1, Math.trunc(Number(previousItem.battery_count ?? 1)))
            : Math.max(0, Math.trunc(item.batteryCount));
          updateItemCosts.run(
            item.machineCostCents ?? null,
            item.batteryCostCents ?? null,
            batteryCount,
            item.chargerCostCents ?? null,
            item.packagingCostCents ?? null,
            item.accessoryCostCents ?? null,
            item.otherCostCents ?? null,
            item.costConfirmed ? 1 : 0,
            timestamp,
            Number(previousItem.id),
            orderId,
          );
        });
        // 有发货记录时数量/行结构锁定，但仍允许改单价：按行原位更新单价与金额，不重建行。
        const updateItemPrice = database.prepare(
          'UPDATE order_items SET unit_price_cents = ?, amount_cents = ?, label_requirement = ?, updated_at = ? WHERE id = ? AND order_id = ?',
        );
        input.items.forEach((item, index) => {
          const previousItem = previousItems[index];
          if (!previousItem) return;
          const unitPriceCents = item.unitPriceCents ?? Math.max(0, Math.trunc(Number(previousItem.unit_price_cents ?? 0)));
          const quantity = Math.max(0, Math.trunc(Number(previousItem.quantity ?? item.quantity ?? 0)));
          const amountCents = item.amountCents ?? Math.round(quantity * unitPriceCents);
          const labelRequirement = item.labelRequirement === undefined
            ? String(previousItem.label_requirement ?? '')
            : cartonLabelRequirement(item);
          updateItemPrice.run(unitPriceCents, amountCents, labelRequirement, timestamp, Number(previousItem.id), orderId);
        });
        // 有发货记录不重排箱唛，但未手改的产品备注随订单行产品备注同步；手改箱唛不动。
        this.syncUneditedBoxRemarks(database, orderId, timestamp);
        return this.getOrderDetail(orderId);
      }

      // 装箱结构（品名/SKU/规格/数量/装箱数/配件标记）没变时保留现有箱唛：
      // 只改产品备注、内部备注、详情说明、价格或附件都不重排，避免冲掉手工合箱/手改的箱唛。
      const previousItemIds = previousItems.map((item) => Number(item.id));
      const previousBoxRows = database.prepare(
        `SELECT order_item_id, pack_count FROM order_item_box_sizes
         WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = ?)
         ORDER BY sort_order, id`,
      ).all(orderId) as Array<Record<string, unknown>>;
      const previousPackSizes = new Map<number, number[]>();
      previousBoxRows.forEach((row) => {
        const itemId = Number(row.order_item_id);
        const sizes = previousPackSizes.get(itemId) ?? [];
        sizes.push(Math.trunc(Number(row.pack_count)));
        previousPackSizes.set(itemId, sizes);
      });
      const previousLabelSignature = labelPackingSignature(previousItems.map((item) => {
        const sizes = previousPackSizes.get(Number(item.id)) ?? [];
        return {
          name: String(item.name ?? ''),
          sku: String(item.sku ?? ''),
          specification: String(item.specification ?? ''),
          quantity: Math.trunc(Number(item.quantity ?? 1)),
          packSizes: sizes.length ? sizes : [Math.max(1, Math.trunc(Number(item.pack_count ?? 1)))],
          isAccessory: Number(item.is_accessory ?? 0) === 1,
        };
      }));
      const nextLabelSignature = labelPackingSignature(input.items.map((item, index) => {
        const previousItem = previousItems[index];
        const savedSizes = previousPackSizes.get(Number(previousItem?.id)) ?? [];
        // 请求未带 packaging（或 packCount 仍是原首行装箱数）时沿用库中包装规格，避免局部保存误判为重排。
        const reuseSavedSizes = savedSizes.length > 0
          && (item.packCount === undefined || savedSizes.includes(Math.trunc(item.packCount)));
        return {
          name: item.name,
          sku: item.sku ?? '',
          specification: item.specification ?? '',
          quantity: Math.trunc(item.quantity),
          packSizes: item.packaging !== undefined || !reuseSavedSizes
            ? effectivePackSizes(item.packaging, item.packCount)
            : savedSizes,
          isAccessory: item.isAccessory === undefined
            ? Number(previousItem?.is_accessory ?? 0) === 1
            : Boolean(item.isAccessory),
        };
      }));
      const labelCount = Number((database.prepare('SELECT COUNT(*) AS count FROM carton_labels WHERE order_id = ?').get(orderId) as { count?: unknown } | undefined)?.count ?? 0);
      // 旧版本曾在配件生成后改配件标记：只有「自动箱里配件单独占了一整箱（箱内无主产品行）」才是旧残留；
      // 配件作为附加行挂在主机箱里（哪怕 box_count 被旧编辑器写成 1）或手改箱里的配件都不算，不重排。
      const accessoryIds = previousItems.filter((item) => Number(item.is_accessory ?? 0) === 1).map((item) => Number(item.id));
      const hasMainItem = previousItems.some((item) => Number(item.is_accessory ?? 0) !== 1);
      const staleAccessoryLabels = hasMainItem && accessoryIds.length > 0 && database.prepare(`
        SELECT 1 AS found FROM carton_label_items cli
        JOIN carton_labels cl ON cl.id = cli.carton_label_id
        WHERE cl.order_id = ? AND cl.manual_edited = 0
          AND cli.order_item_id IN (${accessoryIds.map(() => '?').join(', ')})
          AND NOT EXISTS (
            SELECT 1 FROM carton_label_items other
            LEFT JOIN order_items oi ON oi.id = other.order_item_id
            WHERE other.carton_label_id = cli.carton_label_id
              AND COALESCE(oi.is_accessory, 0) = 0
          )
        LIMIT 1
      `).get(orderId, ...accessoryIds) !== undefined;
      const keepLabels = labelCount > 0 && previousLabelSignature === nextLabelSignature && !staleAccessoryLabels;
      const savedLabelLinks = keepLabels
        ? database.prepare(
          `SELECT cli.id, cli.order_item_id FROM carton_label_items cli
           JOIN carton_labels cl ON cl.id = cli.carton_label_id
           WHERE cl.order_id = ? AND cli.order_item_id IS NOT NULL`,
        ).all(orderId) as Array<Record<string, unknown>>
        : [];
      if (!keepLabels) database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
      database.prepare('DELETE FROM order_items WHERE order_id = ?').run(orderId);

      const itemIds: number[] = [];
      const insertItem = database.prepare(
        `INSERT INTO order_items
          (order_id, customer_product_id, product_id, name, sku, specification, packaging_name, pack_count, quantity,
           unit_price_cents, amount_cents, freight_per_box_cents, remark, label_requirement, is_accessory, battery_count,
           machine_cost_cents, battery_cost_cents, charger_cost_cents, packaging_cost_cents,
           accessory_cost_cents, other_cost_cents, cost_confirmed, image_relative_path,
           platform_spec_id, platform_product_id, needs_stock,
           stock_supplier, stock_supplier_product_name, stock_supplier_spec,
           bundle_group_key, bundle_per_unit,
           sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertBoxSize = database.prepare(
        `INSERT INTO order_item_box_sizes
          (order_item_id, packaging_name, outer_length, outer_width, outer_height, outer_weight, pack_count, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertOrderAttachment = database.prepare(`
        INSERT OR IGNORE INTO order_contracts
          (order_id, category, source_customer_product_id, relative_path, original_name, mime_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const attachment of input.orderAttachments ?? []) {
        insertOrderAttachment.run(orderId, attachment.category, attachment.sourceCustomerProductId ?? null, attachment.relativePath, attachment.originalName, attachment.mimeType, attachment.size, timestamp);
      }

      // 旧客户端省略 imageRelativePath（undefined）时代表“沿用原行图片”：必须匹配同一产品的旧行，
      // 不能盲按数组下标继承（换产品、删行、插行后同一位置已是别的产品，会把旧平台图带到新行上）。
      const matchedImageRows = new Set<number>();
      const findPreviousImageRow = (item: OrderItemInput, index: number): Record<string, unknown> | undefined => {
        const positional = previousItems[index];
        if (positional && !matchedImageRows.has(index) && sameOrderItemForImage(positional, item)) {
          matchedImageRows.add(index);
          return positional;
        }
        const candidates: number[] = [];
        previousItems.forEach((row, rowIndex) => {
          if (!matchedImageRows.has(rowIndex) && sameOrderItemForImage(row, item)) candidates.push(rowIndex);
        });
        if (candidates.length !== 1) return undefined;
        matchedImageRows.add(candidates[0]);
        return previousItems[candidates[0]];
      };

      input.items.forEach((item, itemIndex) => {
        const previousItem = previousItems[itemIndex] ?? {};
        const inheritedImage = item.imageRelativePath === undefined
          ? findPreviousImageRow(item, itemIndex)?.image_relative_path
          : item.imageRelativePath;
        const itemCostConfirmed = item.costConfirmed === undefined ? Boolean(previousItem.cost_confirmed) : item.costConfirmed;
        const nextIsAccessory = item.isAccessory === undefined ? Number(previousItem.is_accessory ?? 0) : item.isAccessory ? 1 : 0;
        const sameStockRow = Number(previousItem.stock_customer_product_id ?? 0) === Number(item.customerProductId ?? 0)
          && Number(previousItem.stock_product_id ?? 0) === Number(item.productId ?? 0)
          && String(previousItem.specification ?? '').trim() === String(item.specification ?? '').trim()
          && Number(previousItem.is_accessory ?? 0) === nextIsAccessory;
        const stockSupplier = item.stockSupplier !== undefined
          ? item.stockSupplier
          : sameStockRow ? String(previousItem.stock_supplier ?? '') : '';
        const stockSupplierProductName = item.stockSupplierProductName !== undefined
          ? item.stockSupplierProductName
          : sameStockRow ? String(previousItem.stock_supplier_product_name ?? '') : '';
        const stockSupplierSpec = item.stockSupplierSpec !== undefined
          ? item.stockSupplierSpec
          : sameStockRow ? String(previousItem.stock_supplier_spec ?? '') : '';
        const nextBundleGroupKey = item.bundleGroupKey !== undefined
          ? String(item.bundleGroupKey).trim()
          : String(previousItem.bundle_group_key ?? '').trim();
        const nextBundlePerUnit = item.bundlePerUnit !== undefined
          ? Math.max(0, Math.trunc(Number(item.bundlePerUnit)))
          : nextBundleGroupKey ? Math.max(1, Math.trunc(Number(previousItem.bundle_per_unit ?? 1))) : 0;
        const packaging = normalizePackaging(item.packaging, {
          name: item.packagingName,
          packCount: item.packCount ?? 1,
        });
        const itemId = lastInsertId(
          insertItem.run(
            orderId,
            item.customerProductId ?? null,
            item.productId ?? null,
            item.name,
            item.sku ?? '',
            item.specification ?? '',
            packaging[0]?.name ?? item.packagingName ?? '',
            packaging[0]?.packCount ?? item.packCount ?? 1,
            item.quantity,
            item.unitPriceCents ?? 0,
            item.amountCents ?? Math.round(item.quantity * (item.unitPriceCents ?? 0)),
            item.freightPerBoxCents ?? 0,
            item.remark ?? '',
            item.labelRequirement ?? '',
            item.isAccessory === undefined ? Number(previousItem.is_accessory ?? 0) : item.isAccessory ? 1 : 0,
            item.batteryCount === undefined ? Math.max(0, Math.trunc(Number(previousItem.battery_count ?? 1))) : Math.max(0, Math.trunc(item.batteryCount)),
            preserveNullableCost(item.machineCostCents, previousItem.machine_cost_cents),
            preserveNullableCost(item.batteryCostCents, previousItem.battery_cost_cents),
            preserveNullableCost(item.chargerCostCents, previousItem.charger_cost_cents),
            preserveNullableCost(item.packagingCostCents, previousItem.packaging_cost_cents),
            preserveNullableCost(item.accessoryCostCents, previousItem.accessory_cost_cents),
            preserveNullableCost(item.otherCostCents, previousItem.other_cost_cents),
            itemCostConfirmed ? 1 : 0,
            inheritedImage == null ? null : String(inheritedImage),
            item.platformSpecId === undefined ? String(previousItem.platform_spec_id ?? '') : item.platformSpecId,
            item.platformProductId === undefined ? String(previousItem.platform_product_id ?? '') : item.platformProductId,
            item.needsStock === undefined ? Number(previousItem.needs_stock ?? 1) : item.needsStock ? 1 : 0,
            stockSupplier,
            stockSupplierProductName,
            stockSupplierSpec,
            nextBundleGroupKey,
            nextBundlePerUnit,
            itemIndex,
            timestamp,
            timestamp,
          ),
        );
        itemIds.push(itemId);
        packaging.forEach((size, sizeIndex) => {
          insertBoxSize.run(
            itemId,
            size.name ?? '',
            numberOrZero(size.outerLength),
            numberOrZero(size.outerWidth),
            numberOrZero(size.outerHeight),
            numberOrZero(size.outerWeight),
            Math.trunc(size.packCount),
            sizeIndex,
          );
        });
      });

      // 产品行结构没变（只改价格/备注/包装等）时，把已确认备货数量带回重建后的行；
      // 结构变了由订单服务先拒绝，这里不静默清零。
      const carryStockConfirm = !isQuick
        && previousItems.length === input.items.length
        && itemIds.length === input.items.length
        && previousItems.every((previous, index) => {
          const next = input.items[index];
          // 挂了客户产品时以客户产品为准；纯系统产品行才比较系统产品。
          const sameProduct = Number(previous.stock_customer_product_id ?? 0) > 0
            ? Number(previous.stock_customer_product_id) === Number(next.customerProductId ?? 0)
            : Number(previous.stock_product_id ?? 0) === Number(next.productId ?? 0);
          return sameProduct
            && String(previous.specification ?? '').trim() === String(next.specification ?? '').trim()
            && Number(previous.quantity ?? 0) === Number(next.quantity ?? 0)
            && Number(previous.stock_needs_stock ?? 1) === (next.needsStock === undefined ? 1 : next.needsStock ? 1 : 0);
        });
      if (carryStockConfirm) {
        const restoreConfirmed = database.prepare(
          'UPDATE order_items SET stock_confirmed_quantity = ?, stock_confirmed_at = ? WHERE id = ?',
        );
        const remapItemIds = new Map<number, number>();
        previousItems.forEach((previous, index) => {
          const confirmedQuantity = Number(previous.stock_confirmed_quantity ?? 0);
          if (confirmedQuantity <= 0) return;
          const confirmedAt = previous.stock_confirmed_at == null ? null : String(previous.stock_confirmed_at);
          restoreConfirmed.run(confirmedQuantity, confirmedAt, itemIds[index]);
          remapItemIds.set(Number(previous.id), itemIds[index]);
        });
        // 重建后的订单行 id 变了：把确认记录里的分配行 id 跟上，撤销才能找到原行。
        if (remapItemIds.size) {
          const records = database.prepare(
            "SELECT id, detail_json FROM stock_confirmations WHERE undone_at IS NULL AND detail_json LIKE '%allocations%'",
          ).all() as Array<{ id: number; detail_json: string }>;
          const updateDetail = database.prepare('UPDATE stock_confirmations SET detail_json = ? WHERE id = ?');
          for (const record of records) {
            try {
              const parsed = JSON.parse(record.detail_json) as { allocations?: Array<Record<string, unknown>> };
              if (!Array.isArray(parsed.allocations)) continue;
              let changed = false;
              const allocations = parsed.allocations.map((entry) => {
                const nextId = remapItemIds.get(Number(entry.orderItemId));
                if (nextId == null) return entry;
                changed = true;
                return { ...entry, orderItemId: nextId };
              });
              if (changed) updateDetail.run(JSON.stringify({ ...parsed, allocations }), record.id);
            } catch {
              // 旧记录 JSON 异常时保持原样，不影响订单保存。
            }
          }
        }
      }

      if (keepLabels) {
        const updateLabelItemSource = database.prepare('UPDATE carton_label_items SET order_item_id = ? WHERE id = ?');
        savedLabelLinks.forEach((link) => {
          const index = previousItemIds.indexOf(Number(link.order_item_id));
          const nextItemId = index >= 0 ? itemIds[index] : undefined;
          if (nextItemId != null) updateLabelItemSource.run(nextItemId, Number(link.id));
        });
        this.syncUneditedBoxRemarks(database, orderId, timestamp);
      } else if (!isQuick) {
        const labelItems = input.items.map((item, index) => {
          const previousItem = previousItems[index];
          return {
            ...item,
            isAccessory: item.isAccessory === undefined ? Number(previousItem?.is_accessory ?? 0) === 1 : Boolean(item.isAccessory),
            labelRequirement: item.labelRequirement === undefined ? String(previousItem?.label_requirement ?? '') : item.labelRequirement,
          };
        });
        this.createAutomaticLabels(database, orderId, labelItems, itemIds, timestamp);
      }
      // 物流方式变了：已发货订单的物流费要按新口径重算（月结直接归零）。
      if (logisticsMethod !== previousLogisticsMethod && this.hasOrderShipments(orderId)) {
        this.recalculateLogisticsCosts(database, [orderId]);
      }
      return this.getOrderDetail(orderId);
    });
  }

  /**
   * 成本专用更新：不碰产品行、数量、金额、状态和财务，只写成本快照。
   * 拆分单/合并单禁止普通编辑，但成本核算仍需允许补录。
   */
  updateOrderCosts(orderId: number, input: OrderCostUpdateInput) {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const existing = database.prepare(`
        SELECT logistics_cost_cents, label_cost_cents, other_cost_cents, other_cost_note, cost_confirmed
        FROM orders WHERE id = ?
      `).get(orderId) as Record<string, unknown> | undefined;
      if (!existing) return undefined;
      const existingItems = database.prepare(`
        SELECT id, machine_cost_cents, battery_cost_cents, battery_count, charger_cost_cents,
          packaging_cost_cents, accessory_cost_cents, other_cost_cents, cost_confirmed
        FROM order_items WHERE order_id = ?
      `).all(orderId) as Array<Record<string, unknown>>;
      const byId = new Map(existingItems.map((item) => [Number(item.id), item]));
      const preserveValue = (value: string | undefined, previous: unknown, fallback: string): string => {
        if (value !== undefined) return value;
        return previous == null ? fallback : String(previous);
      };
      const preserveCost = (value: number | null | undefined, previous: unknown): number | null => {
        if (value !== undefined) return value;
        return previous == null ? null : Number(previous);
      };

      database.prepare(`
        UPDATE orders SET logistics_cost_cents = ?, label_cost_cents = ?, other_cost_cents = ?,
          other_cost_note = ?, cost_confirmed = ?, updated_at = ?
        WHERE id = ?
      `).run(
        preserveCost(input.logisticsCostCents, existing.logistics_cost_cents),
        preserveCost(input.labelCostCents, existing.label_cost_cents),
        preserveCost(input.otherCostCents, existing.other_cost_cents),
        preserveValue(input.otherCostNote, existing.other_cost_note, ''),
        input.costConfirmed === undefined
          ? Number(existing.cost_confirmed ?? 0)
          : input.costConfirmed ? 1 : 0,
        timestamp,
        orderId,
      );

      const updateItem = database.prepare(`
        UPDATE order_items SET machine_cost_cents = ?, battery_cost_cents = ?, battery_count = ?,
          charger_cost_cents = ?, packaging_cost_cents = ?, accessory_cost_cents = ?,
          other_cost_cents = ?, cost_confirmed = ?, updated_at = ?
        WHERE id = ? AND order_id = ?
      `);
      for (const item of input.items) {
        const previous = byId.get(item.id);
        if (!previous) throw new Error('成本明细包含不属于该订单的产品行');
        updateItem.run(
          preserveCost(item.machineCostCents, previous.machine_cost_cents),
          preserveCost(item.batteryCostCents, previous.battery_cost_cents),
          item.batteryCount === undefined
            ? Math.max(0, Math.trunc(Number(previous.battery_count ?? 1)))
            : item.batteryCount,
          preserveCost(item.chargerCostCents, previous.charger_cost_cents),
          preserveCost(item.packagingCostCents, previous.packaging_cost_cents),
          preserveCost(item.accessoryCostCents, previous.accessory_cost_cents),
          preserveCost(item.otherCostCents, previous.other_cost_cents),
          item.costConfirmed === undefined
            ? Number(previous.cost_confirmed ?? 0)
            : item.costConfirmed ? 1 : 0,
          timestamp,
          item.id,
          orderId,
        );
      }
      return this.getOrderDetail(orderId);
    });
  }

  /**
   * 拆分把全部产品行移出后原单没有明细：清空行和箱唛，只保留订单头与运费金额。
   * 不走 updateOrder（自动箱唛要求至少一行产品），财务由拆分服务恢复原快照。
   */
  clearOrderItemsAndSetAmount(orderId: number, amountCents: number): boolean {
    return withTransaction(this.database, (database) => {
      database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
      database.prepare('DELETE FROM order_items WHERE order_id = ?').run(orderId);
      const result = database
        .prepare('UPDATE orders SET amount = ?, amount_cents = ?, updated_at = ? WHERE id = ?')
        .run(amountCents / 100, amountCents, now(), orderId);
      return Number(result.changes ?? 0) > 0;
    });
  }

  deleteOrder(orderId: number): { deleted: boolean; filePaths: string[] } {
    return withTransaction(this.database, (database) => {
      const filePaths = [
        ...database.prepare('SELECT relative_path FROM order_contracts WHERE order_id = ?').all(orderId),
        ...database.prepare('SELECT relative_path FROM payment_proofs WHERE order_id = ?').all(orderId),
        ...database.prepare('SELECT relative_path FROM order_detail_images WHERE order_id = ?').all(orderId),
        // 产品行图片只删本系统上传的（order-detail-images/），客户产品/系统产品图是共享资源不能删。
        ...database.prepare(`
          SELECT image_relative_path AS relative_path FROM order_items
          WHERE order_id = ? AND image_relative_path LIKE 'order-detail-images/%'
        `).all(orderId),
        // 发票文件挂在 finance_invoices 下，随订单级联删除前必须先收集物理路径。
        ...database.prepare(`
          SELECT f.relative_path FROM finance_invoice_files f
          JOIN finance_invoices i ON i.id = f.invoice_id
          WHERE i.order_id = ?
        `).all(orderId),
      ].map((row) => String(row.relative_path ?? '')).filter(Boolean);
      // 发货记录与批次明细对订单是 RESTRICT 外键，不会随订单级联删除，必须先显式清理。
      database.prepare('DELETE FROM shipment_batch_orders WHERE order_id = ?').run(orderId);
      database.prepare('DELETE FROM shipments WHERE order_id = ?').run(orderId);
      const result = database.prepare('DELETE FROM orders WHERE id = ?').run(orderId);
      return { deleted: Number(result.changes ?? 0) > 0, filePaths };
    });
  }

  updateOrderStatus(orderId: number, status: string): boolean {
    const timestamp = now();
    const result = this.database
      .prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, timestamp, orderId);
    if (Number(result.changes ?? 0) === 0) return false;
    if (status === 'pending_stock' || status === 'draft' || isArchivedOrderStatus(status)) {
      // 回到备货前/被拆合归档/取消：订单行的已备数量清零，旧确认记录封存不可再撤销。
      this.database.prepare('UPDATE order_items SET stock_confirmed_at = NULL, stock_confirmed_quantity = 0 WHERE order_id = ?').run(orderId);
      this.invalidateStockConfirmationsForOrders([orderId]);
    }
    return true;
  }

  /**
   * 订单已拆分/合并/取消、备货数量被清零时，把仍指向这些订单的未撤销确认记录整笔封存。
   * 记录保留留痕（undone_at/undone_by 有值），但列表不再显示「撤销」，直接提交也会被拒绝，避免重复扣减。
   */
  private invalidateStockConfirmationsForOrders(orderIds: readonly number[], database: DatabaseSync = this.database): number {
    const ids = [...new Set(orderIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const result = database.prepare(`
      UPDATE stock_confirmations
      SET undone_at = COALESCE(undone_at, ?),
          undone_by = CASE WHEN undone_at IS NULL THEN 'system' ELSE undone_by END
      WHERE undone_at IS NULL
        AND id IN (
          SELECT sc.id
          FROM stock_confirmations sc,
            json_each(CASE WHEN json_valid(sc.detail_json) THEN json_extract(sc.detail_json, '$.allocations') ELSE '[]' END) allocation
          WHERE CAST(json_extract(allocation.value, '$.orderId') AS INTEGER) IN (${placeholders})
        )
    `).run(now(), ...ids);
    return Number(result.changes ?? 0);
  }

  /** 订单详情用的轻量财务摘要，避免详情页加载全部水单/发票附件。 */
  getOrderFinanceLocks(orderId: number): { hasReceipt: boolean; hasValidInvoice: boolean; hasPendingProof: boolean; validInvoiceCents: number } {
    // 拆分/合并后水单、收款、发票可能仍在同组其他订单上，编辑主单时要按整组判断锁定。
    const orderIds = getFinanceGroupContext(this.database, orderId).orderIds;
    const placeholders = orderIds.map(() => '?').join(', ');
    const row = this.database.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM finance_receipts WHERE order_id IN (${placeholders})) AS has_receipt,
        EXISTS(SELECT 1 FROM finance_invoices WHERE order_id IN (${placeholders}) AND status <> 'void') AS has_valid_invoice,
        EXISTS(SELECT 1 FROM payment_proofs WHERE order_id IN (${placeholders}) AND status = 'pending') AS has_pending_proof,
        COALESCE((SELECT SUM(amount_cents) FROM finance_invoices WHERE order_id IN (${placeholders}) AND status <> 'void'), 0) AS valid_invoice_cents
    `).get(...orderIds, ...orderIds, ...orderIds, ...orderIds);
    return {
      hasReceipt: Number(row?.has_receipt ?? 0) === 1,
      hasValidInvoice: Number(row?.has_valid_invoice ?? 0) === 1,
      hasPendingProof: Number(row?.has_pending_proof ?? 0) === 1,
      validInvoiceCents: Number(row?.valid_invoice_cents ?? 0),
    };
  }

  getOrderFinanceSummary(orderId: number) {
    // 拆分单/被合并单不再单独持有财务：详情、发货门槛统一读财务主单摘要。
    return getFinanceMasterSummaryRow(this.database, orderId);
  }

  getOrderFinanceRecord(orderId: number): OrderFinanceSnapshot | undefined {
    return getOrderFinanceSnapshot(this.database, orderId);
  }

  /** 拆分原单保留原应收与全部财务记录：updateOrder 重算后再恢复快照。 */
  restoreOrderFinance(orderId: number, snapshot: OrderFinanceSnapshot): void {
    restoreOrderFinanceSnapshot(this.database, orderId, snapshot);
  }

  zeroOrderFinance(orderId: number): void {
    zeroOrderFinance(this.database, orderId);
  }

  /**
   * 平台取消自动归档：仅当订单完全未被人工处理时生效——未发货、无水单/发票/退款，
   * 收款只有建单时自动记的那笔（创建时间与订单一致）。删除自动收款、财务清零并置「已取消」。
   * 返回 true 表示已自动取消；false 表示订单已有人工处理痕迹，留给人工处理。
   */
  cancelPlatformOrder(orderId: number): boolean {
    return withTransaction(this.database, (database) => {
      const order = database.prepare('SELECT status, created_at FROM orders WHERE id = ?').get(orderId) as { status?: unknown; created_at?: unknown } | undefined;
      if (!order) return false;
      const status = String(order.status ?? '');
      if (status === 'cancelled' || status === 'merged' || status === 'merged_back' || status === 'split' || status === 'shipped') return false;
      if (this.hasOrderShipments(orderId)) return false;
      const touched = database.prepare(`
        SELECT 1 AS found WHERE
          EXISTS (SELECT 1 FROM order_items WHERE order_id = ? AND COALESCE(shipped_quantity, 0) > 0)
          OR EXISTS (SELECT 1 FROM payment_proofs WHERE order_id = ?)
          OR EXISTS (SELECT 1 FROM finance_invoices WHERE order_id = ? AND status <> 'void')
          OR EXISTS (SELECT 1 FROM finance_refunds WHERE order_id = ?)
      `).get(orderId, orderId, orderId, orderId);
      if (touched) return false;
      const receipts = database.prepare('SELECT id, payment_proof_id, created_at FROM finance_receipts WHERE order_id = ?').all(orderId) as Array<{ id?: unknown; payment_proof_id?: unknown; created_at?: unknown }>;
      const createdAt = String(order.created_at ?? '');
      if (receipts.some((receipt) => receipt.payment_proof_id != null || String(receipt.created_at ?? '') !== createdAt)) return false;
      for (const receipt of receipts) database.prepare('DELETE FROM finance_receipts WHERE id = ?').run(Number(receipt.id));
      zeroOrderFinance(database, orderId);
      database.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('cancelled', now(), orderId);
      this.invalidateStockConfirmationsForOrders([orderId], database);
      return true;
    });
  }

  /** 合并：把所选订单的 order_finance 汇总写回主单，并清零非主单。 */
  aggregateOrderFinance(masterOrderId: number, snapshots: readonly OrderFinanceSnapshot[]): void {
    aggregateOrderFinanceForMerge(this.database, masterOrderId, snapshots);
  }

  resolveFinanceMasterOrderId(orderId: number): number {
    return resolveFinanceMasterOrderId(this.database, orderId);
  }

  listFinanceGroupOrderIds(orderId: number): number[] {
    return getFinanceGroupContext(this.database, orderId).orderIds;
  }

  hasFinanceChildren(orderId: number): boolean {
    return this.database.prepare('SELECT 1 AS found FROM orders WHERE finance_master_order_id = ? LIMIT 1').get(orderId) !== undefined;
  }

  /** 有效财务子单：排除 merged / merged_back 的归档记录（金额已并入主单，不阻挡再次拆分）。 */
  hasActiveFinanceChildren(orderId: number): boolean {
    return this.database.prepare("SELECT 1 AS found FROM orders WHERE finance_master_order_id = ? AND status NOT IN ('merged', 'merged_back') LIMIT 1").get(orderId) !== undefined;
  }

  /** 设置拆分来源、合并去向和财务主单；null 明确清空，undefined 保持原值。 */
  setOrderArchiveLinks(
    orderId: number,
    links: { splitFromOrderId?: number | null; mergedIntoOrderId?: number | null; financeMasterOrderId?: number | null },
  ): void {
    const assignments: string[] = [];
    const values: SqlValue[] = [];
    if (links.splitFromOrderId !== undefined) {
      assignments.push('split_from_order_id = ?');
      values.push(links.splitFromOrderId);
    }
    if (links.mergedIntoOrderId !== undefined) {
      assignments.push('merged_into_order_id = ?');
      values.push(links.mergedIntoOrderId);
    }
    if (links.financeMasterOrderId !== undefined) {
      assignments.push('finance_master_order_id = ?');
      values.push(links.financeMasterOrderId);
    }
    if (!assignments.length) return;
    assignments.push('updated_at = ?');
    values.push(now(), orderId);
    this.database.prepare(`UPDATE orders SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
  }

  /** 拆合后箱唛需要按新明细重排，当前箱唛标记为未打印（历史打印记录仍保留）。 */
  clearOrderLabelPrintedAt(orderIds: readonly number[]): void {
    if (!orderIds.length) return;
    const placeholders = orderIds.map(() => '?').join(', ');
    this.database.prepare(`UPDATE orders SET label_printed_at = NULL, updated_at = ? WHERE id IN (${placeholders})`)
      .run(now(), ...orderIds);
  }

  deleteCartonLabelsForOrders(orderIds: readonly number[]): void {
    if (!orderIds.length) return;
    const placeholders = orderIds.map(() => '?').join(', ');
    this.database.prepare(`DELETE FROM carton_labels WHERE order_id IN (${placeholders})`).run(...orderIds);
  }

  /** 冲销标贴扣减流水，让重新打包时按新明细重新扣；打印/调整流水保留。 */
  deleteStickerConsumeTransactions(orderIds: readonly number[]): number {
    if (!orderIds.length) return 0;
    const placeholders = orderIds.map(() => '?').join(', ');
    const result = this.database
      .prepare(`DELETE FROM sticker_transactions WHERE kind = 'consume' AND order_id IN (${placeholders})`)
      .run(...orderIds);
    return Number(result.changes ?? 0);
  }

  /** 状态推进 + 标贴扣减放在同一事务，并用原状态做乐观校验，避免状态已变、台账未扣。 */
  transitionOrderStatus(orderId: number, fromStatus: string, toStatus: string, trackingNo: string, deductStickers: boolean): boolean {
    return withTransaction(this.database, (database) => {
      const result = database
        .prepare('UPDATE orders SET status = ?, tracking_no = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(toStatus, trackingNo.trim(), now(), orderId, fromStatus);
      if (Number(result.changes ?? 0) === 0) return false;
      // 退回待备货/撤回发布要重新逐行备货：清掉旧的备货数量与整行标记，避免看起来已经备齐；
      // 旧确认记录一并封存，避免撤销把回退后重新确认的数量扣掉。
      if (toStatus === 'pending_stock' || toStatus === 'draft') {
        database.prepare('UPDATE order_items SET stock_confirmed_at = NULL, stock_confirmed_quantity = 0 WHERE order_id = ?').run(orderId);
        this.invalidateStockConfirmationsForOrders([orderId], database);
      }
      if (toStatus === 'ship_pending' && deductStickers) {
        this.consumeStickersForOrderInDatabase(database, orderId);
      }
      return true;
    });
  }

  updateOrderStatusWithTracking(orderId: number, status: string, trackingNo: string): boolean {
    const result = this.database
      .prepare('UPDATE orders SET status = ?, tracking_no = ?, updated_at = ? WHERE id = ?')
      .run(status, trackingNo.trim(), now(), orderId);
    if (Number(result.changes ?? 0) > 0 && status === 'pending_stock') {
      // 发布/回到待备货：旧确认不能撤销到新流程里。
      this.database.prepare('UPDATE order_items SET stock_confirmed_at = NULL, stock_confirmed_quantity = 0 WHERE order_id = ?').run(orderId);
      this.invalidateStockConfirmationsForOrders([orderId]);
    }
    return Number(result.changes ?? 0) > 0;
  }

  /** 只回填物流单号、不动状态：发货中视图里暂存单号用。 */
  updateOrderTracking(orderId: number, trackingNo: string): boolean {
    const result = this.database
      .prepare('UPDATE orders SET tracking_no = ?, updated_at = ? WHERE id = ?')
      .run(trackingNo.trim(), now(), orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 保存发货时选择的物流公司（1688 发货回传用 cpCode/名称快照）。 */
  updateOrderLogisticsCompany(orderId: number, companyCode: string, companyName: string): boolean {
    const result = this.database
      .prepare('UPDATE orders SET logistics_company_code = ?, logistics_company_name = ?, updated_at = ? WHERE id = ?')
      .run(companyCode.trim(), companyName.trim(), now(), orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 只改物流方式（渠道）：列表内联切换快递/物流用，不动其它字段。 */
  updateOrderLogisticsMethod(orderId: number, method: LogisticsMethod): boolean {
    const result = this.database
      .prepare('UPDATE orders SET logistics_method = ?, updated_at = ? WHERE id = ?')
      .run(method, now(), orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 批量/单独更新收件信息（姓名、收件信息、客户收货信息），不动金额、状态、产品与备货确认。 */
  updateOrderRecipientInfo(orderId: number, input: { recipientName: string; recipientInfo: string; customerShippingInfo?: string }): boolean {
    const existing = this.database.prepare('SELECT customer_shipping_info FROM orders WHERE id = ?').get(orderId) as { customer_shipping_info?: string } | undefined;
    if (!existing) return false;
    const shippingInfo = input.customerShippingInfo !== undefined ? input.customerShippingInfo : String(existing.customer_shipping_info ?? '');
    const result = this.database
      .prepare('UPDATE orders SET recipient_name = ?, recipient_info = ?, customer_shipping_info = ?, updated_at = ? WHERE id = ?')
      .run(input.recipientName, input.recipientInfo, shippingInfo, now(), orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 查询指定天数内缺少完整收件信息的平台订单号（供本机地址同步小助手补全）。 */
  listOrdersMissingRecipientInfo(sinceDate: string, limit = 50): Array<{ orderNo: string; platformOrderNo: string; recipientName: string; recipientInfo: string }> {
    const rows = this.database.prepare(`
      SELECT order_no, platform_order_no, recipient_name, recipient_info, ordered_at
      FROM orders
      WHERE COALESCE(platform, '') <> ''
        AND status NOT IN ('merged', 'merged_back', 'cancelled', 'split')
        AND substr(ordered_at, 1, 10) >= ?
      ORDER BY id DESC
      LIMIT 1500
    `).all(sinceDate) as Array<{ order_no: string; platform_order_no: string; recipient_name: string; recipient_info: string }>;
    const items: Array<{ orderNo: string; platformOrderNo: string; recipientName: string; recipientInfo: string }> = [];
    for (const row of rows) {
      const info = String(row.recipient_info ?? '').trim();
      const digits = info.replace(/[^0-9]/g, '');
      // 已有 11 位以上连续数字（手机号）且信息非空，视为已补全/人工已填完整
      if (digits.length >= 11 && info.length >= 25) continue;
      items.push({
        orderNo: String(row.platform_order_no || row.order_no),
        platformOrderNo: String(row.platform_order_no || ''),
        recipientName: String(row.recipient_name || ''),
        recipientInfo: info,
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  /** 按平台单号或订单号查找非合并作废的平台订单（含拆分子单，按传入顺序返回）。 */
  findOrdersForRecipientUpdate(orderNo: string, platformOnly = true): Array<{ id: number; order_no: string; platform_order_no: string; status: string }> {
    const key = String(orderNo ?? '').trim();
    if (!key) return [];
    const cond = platformOnly ? "AND COALESCE(platform, '') <> ''" : '';
    return this.database.prepare(`
      SELECT id, order_no, platform_order_no, status FROM orders
      WHERE (platform_order_no = ? OR order_no = ?) ${cond}
        AND status NOT IN ('merged', 'merged_back')
      ORDER BY CASE WHEN status = 'split' THEN 1 ELSE 0 END, id
    `).all(key, key) as Array<{ id: number; order_no: string; platform_order_no: string; status: string }>;
  }

  /** 订单备注单独保存：拆分/合并单的内容锁定不拦内部备注。 */
  updateOrderRemark(orderId: number, remark: string): boolean {
    const result = this.database
      .prepare('UPDATE orders SET remark = ?, updated_at = ? WHERE id = ?')
      .run(remark, now(), orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 合箱后真实箱数 = 箱唛张数；没有箱唛时返回 null。 */
  private cartonLabelCount(database: DatabaseSync, orderId: number): number | null {
    const count = Number((database.prepare('SELECT COUNT(*) AS count FROM carton_labels WHERE order_id = ?').get(orderId) as { count?: unknown } | undefined)?.count ?? 0);
    return count > 0 ? count : null;
  }

  /** 整单发完剩余全部时，箱数要以合箱后的箱唛张数为准：逐行「数量÷装箱数」会把已合并的尾箱重新算成一箱，导致发货清单比实际多。 */
  private cartonLabelTotalQuantity(database: DatabaseSync, orderId: number): number {
    return Number((database.prepare(`
      SELECT COALESCE(SUM(cli.total_count), 0) AS total
      FROM carton_label_items cli JOIN carton_labels cl ON cl.id = cli.carton_label_id
      WHERE cl.order_id = ?
    `).get(orderId) as { total?: unknown } | undefined)?.total ?? 0);
  }

  /**
   * 整单发完剩余全部时，箱数要以箱唛张数为准（合箱后的真实箱数；一张箱唛可含多行产品，其余行分摊 0 箱）。
   * 首次发完直接按箱唛对齐；已有历史发货（发货中/合并后主单）时，只有箱唛合计数量等于当前剩余待发数量
   * （合并后按尾数重出的箱唛）才对，避免用整单旧箱唛把尾数箱算错。
   */
  private alignBoxesToCartonLabels(
    database: DatabaseSync,
    orderId: number,
    items: Array<{ boxes: number }>,
    previousShipments: number,
  ): void {
    if (!items.length) return;
    const labelCount = this.cartonLabelCount(database, orderId);
    if (labelCount == null) return;
    if (previousShipments > 0) {
      const remaining = Number((database.prepare(
        'SELECT COALESCE(SUM(quantity - shipped_quantity), 0) AS remaining FROM order_items WHERE order_id = ?',
      ).get(orderId) as { remaining?: unknown } | undefined)?.remaining ?? 0);
      if (remaining <= 0 || this.cartonLabelTotalQuantity(database, orderId) !== remaining) return;
    }
    const target = labelCount;
    let excess = items.reduce((sum, item) => sum + item.boxes, 0) - target;
    while (excess > 0) {
      let index = -1;
      let maxBoxes = 0;
      // 从后往前挑箱数最多的行往下压，优先让前面的行保留箱数；允许压到 0（与其它行共用一张箱唛）。
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].boxes > maxBoxes) {
          maxBoxes = items[i].boxes;
          index = i;
        }
      }
      if (index < 0) break;
      items[index].boxes -= 1;
      excess -= 1;
    }
  }

  private createAutomaticLabels(
    database: DatabaseSync,
    orderId: number,
    items: OrderItemInput[],
    itemIds: number[],
    timestamp: string,
  ): void {
    const orderRow = database.prepare('SELECT logistics_method FROM orders WHERE id = ?')
      .get(orderId) as { logistics_method?: unknown } | undefined;
    const logisticsMethod = normalizeLogisticsMethod(orderRow?.logistics_method);

    interface LabelLine {
      sourceItemId: string | number;
      productName: string;
      sku: string;
      spec: string;
      packSize: number;
      boxCount: number;
      quantity: number;
      remark: string;
    }

    // 配件（电池/充电器）不单独成箱：只作为主产品箱唛上的附加行；其产品备注并入所在箱的 box_remark。
    const accessoryLines: LabelLine[] = [];
    const mainEntries: Array<{ item: OrderItemInput; itemId: string }> = [];
    items.forEach((item, index) => {
      const itemId = String(itemIds[index] ?? index + 1);
      if (item.isAccessory) {
        accessoryLines.push({
          sourceItemId: itemId,
          productName: item.name,
          sku: item.sku ?? '',
          spec: item.specification ?? '',
          packSize: Math.max(1, Math.trunc(item.packCount ?? 1)),
          boxCount: 0,
          quantity: Math.max(1, Math.trunc(item.quantity)),
          remark: cartonLabelRequirement(item),
        });
        return;
      }
      mainEntries.push({ item, itemId });
    });

    const packed = mainEntries.length ? autoPack(mainEntries.map(({ item, itemId }) => {
      const sizes = normalizePackaging(item.packaging, {
        name: item.packagingName,
        packCount: item.packCount ?? 1,
      }).map((size) => Math.trunc(size.packCount)).filter((size) => size > 0);
      return {
        id: itemId,
        orderId: String(orderId),
        productName: item.name,
        sku: item.sku ?? '',
        spec: item.specification ?? '',
        quantity: Math.trunc(item.quantity),
        packSizes: sizes.length ? sizes : [Math.max(1, Math.trunc(item.packCount ?? 1))],
        remark: cartonLabelRequirement(item),
      };
    })) : [];

    const insertLabel = database.prepare(
      `INSERT INTO carton_labels (order_id, box_no, total_boxes, manual_edited, box_remark, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?)`,
    );
    const insertLabelItem = database.prepare(
      `INSERT INTO carton_label_items
        (carton_label_id, order_item_id, name, sku, specification, pack_count, box_count, total_count, remark, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
    );
    const writeLines = (labelId: number, lines: LabelLine[], startIndex = 0) => {
      lines.forEach((line, index) => {
        const sourceId = Number(line.sourceItemId);
        insertLabelItem.run(
          labelId,
          Number.isSafeInteger(sourceId) ? sourceId : null,
          line.productName,
          line.sku,
          line.spec,
          Math.max(1, Math.trunc(line.packSize)),
          Math.max(0, Math.trunc(line.boxCount)),
          Math.max(1, Math.trunc(line.quantity)),
          startIndex + index,
        );
      });
    };
    const boxLines = (box: PackedBox): LabelLine[] => box.tailItems?.length
      ? box.tailItems.map((line) => ({
        sourceItemId: line.sourceItemId ?? '',
        productName: line.productName,
        sku: line.sku,
        spec: line.spec,
        packSize: Math.max(1, Math.trunc(line.packSize)),
        boxCount: Math.max(1, Math.trunc(line.boxCount ?? 1)),
        quantity: Math.max(1, Math.trunc(line.quantity)),
        remark: line.remark ?? '',
      }))
      : [{
        sourceItemId: box.sourceItemIds[0] ?? '',
        productName: box.productName,
        sku: box.sku,
        spec: box.spec,
        packSize: box.packSize,
        boxCount: Math.max(1, Math.trunc(box.boxCount ?? 1)),
        quantity: box.quantity,
        remark: box.productRemark ?? '',
      }];

    // 快递：整单一张箱唛，所有产品行与数量都列在这一张上，备注合并去重成一块。
    if (logisticsMethod === 'courier' && packed.length) {
      const allLines = [...packed.flatMap(boxLines), ...accessoryLines];
      const boxRemark = mergeCartonLabelRemarkBlocks(allLines.map((line) => line.remark));
      const labelId = lastInsertId(insertLabel.run(orderId, 1, 1, boxRemark, timestamp, timestamp));
      writeLines(labelId, packed.flatMap(boxLines));
      writeLines(labelId, accessoryLines, packed.flatMap(boxLines).length);
      return;
    }

    // 纯配件单（全部行都是配件）：仍生成一张箱唛，方便贴箱。
    if (!packed.length) {
      if (!accessoryLines.length) return;
      const boxRemark = mergeCartonLabelRemarkBlocks(accessoryLines.map((line) => line.remark));
      const labelId = lastInsertId(insertLabel.run(orderId, 1, 1, boxRemark, timestamp, timestamp));
      writeLines(labelId, accessoryLines);
      return;
    }

    const totalBoxes = packed.length;
    packed.forEach((box, index) => {
      const lines = boxLines(box);
      const boxRemark = mergeCartonLabelRemarkBlocks([
        ...lines.map((line) => line.remark),
        ...(index === 0 ? accessoryLines.map((line) => line.remark) : []),
      ]);
      const labelId = lastInsertId(insertLabel.run(orderId, index + 1, totalBoxes, boxRemark, timestamp, timestamp));
      writeLines(labelId, lines);
      // 配件行并入第一张箱唛，不占箱号。
      if (index === 0 && accessoryLines.length) writeLines(labelId, accessoryLines, lines.length);
    });
  }

  /**
   * 只同步未手改箱唛（manual_edited = 0）的产品备注：按箱唛明细关联的订单行 label_requirement 合并去重。
   * 手工改过/手动合箱过的箱唛（manual_edited = 1）保留其 box_remark 不动。
   */
  syncUneditedBoxRemarks(database: DatabaseSync = this.database, orderId?: number, timestamp = now()): void {
    const where = orderId === undefined ? '' : 'WHERE cl.order_id = ?';
    const params = orderId === undefined ? [] : [orderId];
    const rows = database.prepare(`
      SELECT cl.id AS label_id, oi.label_requirement AS label_requirement
      FROM carton_labels cl
      JOIN carton_label_items cli ON cli.carton_label_id = cl.id
      JOIN order_items oi ON oi.id = cli.order_item_id
      ${where ? `${where} AND` : 'WHERE'} cl.manual_edited = 0
      ORDER BY cl.box_no, cli.sort_order, cli.id
    `).all(...params) as Array<Record<string, unknown>>;
    const remarksByLabel = new Map<number, string[]>();
    rows.forEach((row) => {
      const labelId = Number(row.label_id);
      const remark = String(row.label_requirement ?? '').trim();
      const list = remarksByLabel.get(labelId) ?? [];
      if (remark) list.push(remark);
      remarksByLabel.set(labelId, list);
    });
    const update = database.prepare('UPDATE carton_labels SET box_remark = ?, updated_at = ? WHERE id = ?');
    remarksByLabel.forEach((remarks, labelId) => {
      update.run(mergeCartonLabelRemarkBlocks(remarks), timestamp, labelId);
    });
  }

  /** 恢复自动方案：按库里的产品行、装箱数和物流方式重建箱唛（清除手改标记），备注合并写入 box_remark。 */
  regenerateAutomaticLabels(orderId: number): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      const rows = database.prepare(`
        SELECT oi.*, COALESCE((SELECT json_group_array(json_object(
          'name', s.packaging_name, 'packCount', s.pack_count,
          'outerLength', s.outer_length, 'outerWidth', s.outer_width, 'outerHeight', s.outer_height, 'outerWeight', s.outer_weight
        )) FROM order_item_box_sizes s WHERE s.order_item_id = oi.id ORDER BY s.sort_order, s.id), '[]') AS box_json
        FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.sort_order, oi.id
      `).all(orderId) as Array<Record<string, unknown>>;
      const itemIds = rows.map((row) => Number(row.id));
      const inputs: OrderItemInput[] = rows.map((row) => {
        let packaging: PackagingInput[] = [];
        try {
          const parsed = JSON.parse(String(row.box_json ?? '[]'));
          if (Array.isArray(parsed)) packaging = parsed as PackagingInput[];
        } catch { packaging = []; }
        return {
          name: String(row.name ?? ''),
          sku: String(row.sku ?? ''),
          specification: String(row.specification ?? ''),
          packCount: Math.max(1, Math.trunc(Number(row.pack_count ?? 1))),
          quantity: Math.max(1, Math.trunc(Number(row.quantity ?? 1))),
          isAccessory: Number(row.is_accessory ?? 0) === 1,
          remark: String(row.remark ?? ''),
          labelRequirement: String(row.label_requirement ?? ''),
          packaging,
        };
      });
      database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
      this.createAutomaticLabels(database, orderId, inputs, itemIds, timestamp);
    });
  }

  /** 订单列表与异常分桶计数共用的基础条件（状态/渠道/来源/时间/搜索），不含分页与桶/标签。 */
  private orderBaseConditions(filters: OrderListFilters): { conditions: string[]; values: SqlValue[] } {
    const query = (filters.query ?? filters.q)?.trim();
    const statuses = (filters.statuses?.length ? filters.statuses : filters.status ? [filters.status] : [])
      .filter((status): status is string => typeof status === 'string' && status.length > 0);
    const values: SqlValue[] = [];
    // 合并回主单的原子单只保留审计记录，不再出现在订单列表和统计里。
    const conditions: string[] = ["o.status NOT IN ('merged', 'merged_back')"];
    // 客户取消的订单默认隐藏；只在明确筛选「已取消」时列出。
    if (!statuses.includes('cancelled')) conditions.push("o.status <> 'cancelled'");
    if (statuses.length) {
      conditions.push(`o.status IN (${statuses.map(() => '?').join(', ')})`);
      values.push(...statuses);
    }
    if (filters.channel) {
      conditions.push('o.channel = ?');
      values.push(filters.channel);
    }
    if (filters.platform === 'manual') {
      conditions.push("COALESCE(o.platform, '') = ''");
    } else if (filters.platform) {
      conditions.push('o.platform = ?');
      values.push(filters.platform);
    }
    if (filters.dateFrom) {
      conditions.push('date(o.ordered_at) >= ?');
      values.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      conditions.push('date(o.ordered_at) <= ?');
      values.push(filters.dateTo);
    }
    if (query) {
      conditions.push(`(
        ${orderDisplayNoSql('o')} LIKE ? OR o.order_no LIKE ? OR o.platform_order_no LIKE ? OR o.customer_name LIKE ? OR o.recipient_name LIKE ? OR
        o.recipient_info LIKE ? OR o.tracking_no LIKE ? OR EXISTS (
          SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND
            (oi.name LIKE ? OR oi.sku LIKE ? OR oi.specification LIKE ?)
        )
      )`);
      values.push(...Array(10).fill(`%${query}%`));
    }
    return { conditions, values };
  }

  /** 列表与导出共用的筛选条件：基础条件（渠道/时间/状态/搜索/来源）+ 成本待补 + 标签。 */
  private orderListConditions(filters: OrderListFilters): { conditions: string[]; values: SqlValue[] } {
    const { conditions, values } = this.orderBaseConditions(filters);
    if (filters.costPending) {
      // 只按订单自身成本判断：有产品行，且整单未确认或存在未核对的产品行。
      // 拆分主单没有产品行（成本在子单），不在这里出现，避免筛出无法补录的归档行。
      conditions.push(ORDER_COST_PENDING_SQL);
    }
    if (filters.tagIds?.length) {
      const ids = [...new Set(filters.tagIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
      if (ids.length) {
        conditions.push(`EXISTS (SELECT 1 FROM order_tag_links l WHERE l.order_id = o.id AND l.tag_id IN (${ids.map(() => '?').join(', ')}))`);
        values.push(...ids);
      }
    }
    return { conditions, values };
  }

  listOrders(filters: OrderListFilters = {}) {
    const rawPage = Math.trunc(Number(filters.page ?? 1));
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const rawPageSize = Math.trunc(Number(filters.pageSize ?? 50));
    const pageSize = Number.isFinite(rawPageSize) ? Math.min(200, Math.max(1, rawPageSize)) : 50;
    const { conditions, values } = this.orderListConditions(filters);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const count = Number(this.database.prepare(`SELECT COUNT(*) AS count FROM orders o ${where}`).get(...values)?.count ?? 0);
    // 表头汇总跟随当前筛选（渠道/时间/状态/搜索），跨分页；金额取财务主单，拆分单/子单不会重复计。
    // 毛利只汇总成本完整的订单；子单财务清零且没有独立应收，不会重复计入。
    const totalsRow = this.database.prepare(`
      SELECT
        COALESCE(SUM(COALESCE(f.receivable_cents, 0)), 0) AS receivable_cents,
        COALESCE(SUM(COALESCE(f.received_cents, 0)), 0) AS received_cents,
        COALESCE(SUM(CASE
          WHEN f.receivable_cents IS NULL THEN 0
          WHEN COALESCE(f.received_cents, 0) >= f.receivable_cents THEN 0
          ELSE f.receivable_cents - COALESCE(f.received_cents, 0)
        END), 0) AS outstanding_cents,
        COALESCE(SUM(CASE WHEN o.finance_master_order_id IS NULL AND ${ORDER_COST_COMPLETE_SQL}
          THEN o.amount_cents - ${ORDER_TOTAL_COST_SQL} ELSE 0 END), 0) AS profit_cents,
        COALESCE(SUM(CASE WHEN o.finance_master_order_id IS NULL AND ${ORDER_COST_COMPLETE_SQL} THEN 1 ELSE 0 END), 0) AS profit_order_count,
        COALESCE(SUM(CASE WHEN ${ORDER_COST_PENDING_SQL} THEN 1 ELSE 0 END), 0) AS cost_pending_order_count
      FROM orders o LEFT JOIN order_finance f ON f.order_id = o.id ${where}
    `).get(...values) as Record<string, unknown> | undefined;
    const rows = this.database
      .prepare(
        `SELECT o.*, COALESCE(NULLIF(c.full_name, ''), c.short_name) AS company_name,
          ${orderDisplayNoSql('o')} AS display_order_no,
          ${splitChildIndexSql('o')} AS split_child_index,
          (SELECT m.order_no FROM orders m WHERE m.id = o.finance_master_order_id) AS finance_master_order_no,
          (SELECT s.order_no FROM orders s WHERE s.id = o.split_from_order_id) AS split_from_order_no,
          (SELECT m.order_no FROM orders m WHERE m.id = o.merged_into_order_id) AS merged_into_order_no,
          (SELECT COUNT(*) FROM orders child WHERE child.split_from_order_id = o.id) AS split_child_count,
          (SELECT COALESCE(json_group_array(json_object('id', t.id, 'name', t.name, 'color', t.color)), '[]') FROM order_tag_links l JOIN order_tags t ON t.id = l.tag_id WHERE l.order_id = o.id) AS tags_json,
          COALESCE(o.label_printed_at, (SELECT MAX(ph.printed_at) FROM print_histories ph JOIN print_history_labels phl ON phl.print_history_id = ph.id WHERE phl.order_id = o.id)) AS label_printed_at,
          COALESCE((SELECT SUM(cli.total_count) FROM carton_labels cl JOIN carton_label_items cli ON cli.carton_label_id = cl.id WHERE cl.order_id = o.id), 0) AS total_quantity,
          COALESCE((SELECT SUM(cli.total_count) FROM carton_labels cl JOIN carton_label_items cli ON cli.carton_label_id = cl.id WHERE cl.order_id = o.id), 0) AS label_total_quantity,
          COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes,
          (SELECT COUNT(*) FROM sticker_transactions st WHERE st.order_id = o.id AND st.kind = 'consume') AS sticker_consumed_count,
          (SELECT json_group_array(json_object('customerProductId', cp.id, 'name', cp.name, 'file', COALESCE((SELECT cpa.relative_path FROM customer_product_attachments cpa WHERE cpa.customer_product_id = cp.id AND cpa.category = 'label' AND lower(cpa.original_name) LIKE '%.pdf' ORDER BY cpa.created_at DESC, cpa.id DESC LIMIT 1), cp.sticker_file_relative_path), 'fileName', COALESCE((SELECT cpa.original_name FROM customer_product_attachments cpa WHERE cpa.customer_product_id = cp.id AND cpa.category = 'label' AND lower(cpa.original_name) LIKE '%.pdf' ORDER BY cpa.created_at DESC, cpa.id DESC LIMIT 1), ''), 'remaining', COALESCE((SELECT SUM(st.quantity) FROM sticker_transactions st WHERE st.customer_product_id = cp.id), 0), 'required', oi.quantity))
            FROM order_items oi JOIN customer_products cp ON cp.id = oi.customer_product_id
            WHERE oi.order_id = o.id AND cp.sticker_enabled = 1) AS sticker_json
         FROM orders o LEFT JOIN companies c ON c.id = o.company_id ${where}
         ORDER BY o.ordered_at DESC, o.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, pageSize, (page - 1) * pageSize);
    return {
      rows: (rows as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        order_no: String(row.display_order_no ?? row.order_no ?? ''),
      })),
      total: count,
      page,
      pageSize,
      totals: {
        receivableCents: Number(totalsRow?.receivable_cents ?? 0),
        receivedCents: Number(totalsRow?.received_cents ?? 0),
        outstandingCents: Number(totalsRow?.outstanding_cents ?? 0),
        profitCents: Number(totalsRow?.profit_cents ?? 0),
        profitOrderCount: Number(totalsRow?.profit_order_count ?? 0),
        costPendingOrderCount: Number(totalsRow?.cost_pending_order_count ?? 0),
      },
    };
  }

  /**
   * 订单导出：和列表用同一套筛选条件，但不分页，取全量匹配订单。
   * 只查导出需要的订单级字段与产品行成本字段，不加载附件/标签等重数据。
   * 成本/已收/收款人取订单自身（不跨拆分子单汇总）：拆分子单的财务挂在主单上，自身为 0。
   * has_cost_data：订单是否录过任何成本（明细/标贴/其他/运费），全空时导出留白而不是写 0。
   */
  listOrdersForExport(filters: OrderListFilters = {}) {
    const { conditions, values } = this.orderListConditions(filters);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const orders = this.database.prepare(`
      SELECT o.id, o.order_no, o.platform_order_no, o.ordered_at, o.quick_order, o.quick_cost_json,
        o.logistics_method, o.logistics_cost_cents, o.tracking_no,
        f.received_cents AS received_cents,
        (SELECT GROUP_CONCAT(payee_name, '、') FROM (
          SELECT TRIM(fr.payee_name) AS payee_name, MIN(fr.received_at) AS first_at
          FROM finance_receipts fr
          WHERE fr.order_id = o.id AND TRIM(fr.payee_name) <> ''
          GROUP BY TRIM(fr.payee_name)
          ORDER BY first_at
        )) AS payee_names,
        ${ORDER_TOTAL_COST_SQL} AS total_cost_cents,
        CASE WHEN (
          COALESCE(o.label_cost_cents, 0) <> 0 OR COALESCE(o.other_cost_cents, 0) <> 0
          OR COALESCE(o.logistics_cost_cents, 0) <> 0
          OR EXISTS (
            SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND (
              oi.machine_cost_cents IS NOT NULL OR oi.battery_cost_cents IS NOT NULL OR oi.charger_cost_cents IS NOT NULL
              OR oi.packaging_cost_cents IS NOT NULL OR oi.accessory_cost_cents IS NOT NULL OR COALESCE(oi.other_cost_cents, 0) <> 0
            )
          )
        ) THEN 1 ELSE 0 END AS has_cost_data
      FROM orders o LEFT JOIN order_finance f ON f.order_id = o.id
      ${where}
      ORDER BY o.ordered_at DESC, o.id DESC
    `).all(...values) as Array<Record<string, unknown>>;
    if (!orders.length) return [];
    const orderIds = orders.map((order) => Number(order.id));
    const items = this.database.prepare(`
      SELECT order_id, name, specification, quantity, machine_cost_cents, battery_cost_cents, battery_count,
        charger_cost_cents, packaging_cost_cents, accessory_cost_cents
      FROM order_items
      WHERE order_id IN (${orderIds.map(() => '?').join(', ')})
      ORDER BY order_id, sort_order, id
    `).all(...orderIds) as Array<Record<string, unknown>>;
    const itemsByOrder = new Map<number, Array<Record<string, unknown>>>();
    for (const item of items) {
      const orderId = Number(item.order_id);
      const list = itemsByOrder.get(orderId);
      if (list) list.push(item);
      else itemsByOrder.set(orderId, [item]);
    }
    return orders.map((order) => ({ ...order, items: itemsByOrder.get(Number(order.id)) ?? [] }));
  }

  /**
   * 只改产品行单价（原位，不重建行）：任意流程状态可用。
   * 普通单重算自身金额与应收；拆分子单改价后把主单应收同步为「子单金额合计 + 主单运费」。
   */
  /**
   * 平台订单行快速编辑（备货口径）：只改报供规格、行备注与数量，行金额按数量×单价重算；
   * 订单金额、应收、已收都不动（平台金额是快照）。
   */
  /** 只更新单行产品备注（不碰数量/金额/内部备注），并同步未手改箱唛的 box_remark。 */
  updateOrderItemLabelRequirement(itemId: number, labelRequirement: string, orderId?: number): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      const result = database.prepare('UPDATE order_items SET label_requirement = ?, updated_at = ? WHERE id = ?')
        .run(normalizeCartonLabelRemark(labelRequirement), timestamp, itemId);
      if (!Number(result.changes ?? 0)) return;
      const resolvedOrderId = orderId ?? Number((database.prepare('SELECT order_id FROM order_items WHERE id = ?').get(itemId) as { order_id?: unknown } | undefined)?.order_id ?? 0);
      if (resolvedOrderId) this.syncUneditedBoxRemarks(database, resolvedOrderId, timestamp);
    });
  }

  updatePlatformOrderItem(itemId: number, patch: { specification: string; remark: string; quantity: number; amountCents: number; labelRequirement?: string }): boolean {
    const timestamp = now();
    const labelRequirement = patch.labelRequirement === undefined ? undefined : normalizeCartonLabelRemark(patch.labelRequirement);
    return withTransaction(this.database, (database) => {
      const result = labelRequirement === undefined
        ? database.prepare(
          'UPDATE order_items SET specification = ?, remark = ?, quantity = ?, amount_cents = ?, updated_at = ? WHERE id = ?',
        ).run(patch.specification, patch.remark, patch.quantity, patch.amountCents, timestamp, itemId)
        : database.prepare(
          'UPDATE order_items SET specification = ?, remark = ?, quantity = ?, amount_cents = ?, label_requirement = ?, updated_at = ? WHERE id = ?',
        ).run(patch.specification, patch.remark, patch.quantity, patch.amountCents, labelRequirement, timestamp, itemId);
      if (labelRequirement !== undefined) {
        const order = database.prepare('SELECT order_id FROM order_items WHERE id = ?').get(itemId) as { order_id?: unknown } | undefined;
        if (order?.order_id != null) this.syncUneditedBoxRemarks(database, Number(order.order_id), timestamp);
      }
      return Number(result.changes ?? 0) > 0;
    });
  }

  /**
   * 线下订单行快速编辑（数量/备注）：行金额 = 数量 × 单价，
   * 订单金额按产品合计 + 运费重算，应收/未收跟随金额；已收保持不动。
   */
  updateOrderItemQuick(orderId: number, itemId: number, patch: { remark: string; quantity: number; amountCents: number; labelRequirement?: string }) {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const item = database.prepare('SELECT id FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId);
      if (!item) throw new Error('产品行不属于该订单');
      const labelRequirement = patch.labelRequirement === undefined ? undefined : normalizeCartonLabelRemark(patch.labelRequirement);
      if (labelRequirement === undefined) {
        database.prepare('UPDATE order_items SET remark = ?, quantity = ?, amount_cents = ?, updated_at = ? WHERE id = ?')
          .run(patch.remark, patch.quantity, patch.amountCents, timestamp, itemId);
      } else {
        database.prepare('UPDATE order_items SET remark = ?, quantity = ?, amount_cents = ?, label_requirement = ?, updated_at = ? WHERE id = ?')
          .run(patch.remark, patch.quantity, patch.amountCents, labelRequirement, timestamp, itemId);
        this.syncUneditedBoxRemarks(database, orderId, timestamp);
      }
      const order = database.prepare('SELECT shipping_cents, finance_master_order_id FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
      if (!order) return undefined;
      const productTotal = Number((database.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS total FROM order_items WHERE order_id = ?').get(orderId) as { total?: unknown } | undefined)?.total ?? 0);
      const amountCents = productTotal + Math.max(0, Math.trunc(Number(order.shipping_cents ?? 0)));
      database.prepare('UPDATE orders SET amount_cents = ?, amount = ?, updated_at = ? WHERE id = ?').run(amountCents, amountCents / 100, timestamp, orderId);
      const masterId = order.finance_master_order_id == null ? null : Number(order.finance_master_order_id);
      if (masterId != null) {
        zeroOrderFinance(database, orderId);
        syncSplitMasterAmountFromChildren(database, masterId);
      } else {
        const finance = database.prepare('SELECT received_cents FROM order_finance WHERE order_id = ?').get(orderId) as { received_cents?: unknown } | undefined;
        if (finance) {
          const receivedCents = Math.max(0, Math.trunc(Number(finance.received_cents ?? 0)));
          database.prepare(`
            UPDATE order_finance SET receivable_cents = ?, outstanding_cents = ?, payment_status = ?, updated_at = ?
            WHERE order_id = ?
          `).run(amountCents, calculateOutstandingCents(amountCents, receivedCents), deriveFinancePaymentStatus(amountCents, receivedCents), timestamp, orderId);
        }
      }
      return this.getOrderDetail(orderId);
    });
  }

  /**
   * 修改订单行装箱数（快速编辑）：更新 pack_count 与箱规行；装箱数变了就按新装箱数重排自动箱唛。
   * 不动产品行 id、数量、金额、备货标记与财务，已有备货/打包进度不受影响。
   */
  updateOrderItemPackSize(orderId: number, itemId: number, packSize: number) {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const item = database.prepare('SELECT id, pack_count FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as Record<string, unknown> | undefined;
      if (!item) throw new Error('产品行不属于该订单');
      const current = Math.max(1, Math.trunc(Number(item.pack_count ?? 1)));
      if (current !== packSize) {
        database.prepare('UPDATE order_items SET pack_count = ?, updated_at = ? WHERE id = ?').run(packSize, timestamp, itemId);
        const boxRows = database.prepare('SELECT id FROM order_item_box_sizes WHERE order_item_id = ? ORDER BY sort_order, id').all(itemId) as Array<{ id?: unknown }>;
        if (boxRows.length) {
          database.prepare('UPDATE order_item_box_sizes SET pack_count = ? WHERE id = ?').run(packSize, Number(boxRows[0].id));
          for (const extra of boxRows.slice(1)) database.prepare('DELETE FROM order_item_box_sizes WHERE id = ?').run(Number(extra.id));
        } else {
          database.prepare("INSERT INTO order_item_box_sizes (order_item_id, packaging_name, outer_length, outer_width, outer_height, outer_weight, pack_count, sort_order) VALUES (?, '', 0, 0, 0, 0, ?, 0)").run(itemId, packSize);
        }
        // 装箱数变了：按库里的产品行与箱规重排箱唛（与原单编辑重排口径一致）。
        const rows = database.prepare(`
          SELECT oi.*, COALESCE((SELECT json_group_array(json_object(
            'name', s.packaging_name, 'packCount', s.pack_count,
            'outerLength', s.outer_length, 'outerWidth', s.outer_width, 'outerHeight', s.outer_height, 'outerWeight', s.outer_weight
          )) FROM order_item_box_sizes s WHERE s.order_item_id = oi.id ORDER BY s.sort_order, s.id), '[]') AS box_json
          FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.sort_order, oi.id
        `).all(orderId) as Array<Record<string, unknown>>;
        const itemIds = rows.map((row) => Number(row.id));
        const inputs: OrderItemInput[] = rows.map((row) => {
          let packaging: PackagingInput[] = [];
          try {
            const parsed = JSON.parse(String(row.box_json ?? '[]'));
            if (Array.isArray(parsed)) packaging = parsed as PackagingInput[];
          } catch { packaging = []; }
          return {
            name: String(row.name ?? ''),
            sku: String(row.sku ?? ''),
            specification: String(row.specification ?? ''),
            packCount: Math.max(1, Math.trunc(Number(row.pack_count ?? 1))),
            quantity: Math.max(1, Math.trunc(Number(row.quantity ?? 1))),
            isAccessory: Number(row.is_accessory ?? 0) === 1,
            remark: String(row.remark ?? ''),
            labelRequirement: String(row.label_requirement ?? ''),
            packaging,
          };
        });
        database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
        this.createAutomaticLabels(database, orderId, inputs, itemIds, timestamp);
      }
      return this.getOrderDetail(orderId);
    });
  }

  /**
   * 按剩余待发数量重出自动箱唛：已发完的行不出箱唛，尾数在同单内按 autoPack 合并尾箱。
   * 合并已部分发货订单后主线回待备货，只打还要发的尾箱。
   */
  regenerateAutomaticLabelsForRemaining(orderId: number): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      const rows = database.prepare(`
        SELECT oi.*, COALESCE((SELECT json_group_array(json_object(
          'name', s.packaging_name, 'packCount', s.pack_count,
          'outerLength', s.outer_length, 'outerWidth', s.outer_width, 'outerHeight', s.outer_height, 'outerWeight', s.outer_weight
        )) FROM order_item_box_sizes s WHERE s.order_item_id = oi.id ORDER BY s.sort_order, s.id), '[]') AS box_json
        FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.sort_order, oi.id
      `).all(orderId) as Array<Record<string, unknown>>;
      const itemIds: number[] = [];
      const inputs: OrderItemInput[] = [];
      for (const row of rows) {
        const quantity = Math.max(0, Math.trunc(Number(row.quantity ?? 0)) - Math.trunc(Number(row.shipped_quantity ?? 0)));
        if (quantity <= 0) continue;
        let packaging: PackagingInput[] = [];
        try {
          const parsed = JSON.parse(String(row.box_json ?? '[]'));
          if (Array.isArray(parsed)) packaging = parsed as PackagingInput[];
        } catch { packaging = []; }
        itemIds.push(Number(row.id));
        inputs.push({
          name: String(row.name ?? ''),
          sku: String(row.sku ?? ''),
          specification: String(row.specification ?? ''),
          packCount: Math.max(1, Math.trunc(Number(row.pack_count ?? 1))),
          quantity,
          isAccessory: Number(row.is_accessory ?? 0) === 1,
          remark: String(row.remark ?? ''),
          labelRequirement: String(row.label_requirement ?? ''),
          packaging,
        });
      }
      database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
      this.createAutomaticLabels(database, orderId, inputs, itemIds, timestamp);
    });
  }

  updateOrderItemPrices(
    orderId: number,
    entries: Array<{ itemId: number; unitPriceCents: number }>,
  ) {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const order = database.prepare('SELECT id, shipping_cents, finance_master_order_id FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
      if (!order) return undefined;
      const hasChildren = database.prepare("SELECT 1 AS found FROM orders WHERE finance_master_order_id = ? AND status NOT IN ('merged', 'merged_back') LIMIT 1").get(orderId) !== undefined;
      if (hasChildren) throw new Error('拆分主单没有产品行，请到子单上修改单价');
      const rows = database.prepare('SELECT id, quantity FROM order_items WHERE order_id = ?').all(orderId) as Array<Record<string, unknown>>;
      const rowById = new Map(rows.map((row) => [Number(row.id), row]));
      const updateItem = database.prepare('UPDATE order_items SET unit_price_cents = ?, amount_cents = ?, updated_at = ? WHERE id = ? AND order_id = ?');
      for (const entry of entries) {
        const row = rowById.get(entry.itemId);
        if (!row) throw new Error('产品行不属于该订单');
        if (!Number.isSafeInteger(entry.unitPriceCents) || entry.unitPriceCents < 0) throw new Error('单价必须是非负整数分');
        const quantity = Math.max(0, Math.trunc(Number(row.quantity ?? 0)));
        updateItem.run(entry.unitPriceCents, quantity * entry.unitPriceCents, timestamp, entry.itemId, orderId);
      }
      const productTotal = Number((database.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS total FROM order_items WHERE order_id = ?').get(orderId) as { total?: unknown } | undefined)?.total ?? 0);
      const amountCents = productTotal + Math.max(0, Math.trunc(Number(order.shipping_cents ?? 0)));
      database.prepare('UPDATE orders SET amount_cents = ?, amount = ?, updated_at = ? WHERE id = ?').run(amountCents, amountCents / 100, timestamp, orderId);
      const masterId = order.finance_master_order_id == null ? null : Number(order.finance_master_order_id);
      if (masterId != null) {
        // 子单自身财务保持清零，应收统一挂主单。
        zeroOrderFinance(database, orderId);
        syncSplitMasterAmountFromChildren(database, masterId);
      } else {
        const finance = database.prepare('SELECT received_cents FROM order_finance WHERE order_id = ?').get(orderId) as { received_cents?: unknown } | undefined;
        if (finance) {
          const receivedCents = Math.max(0, Math.trunc(Number(finance.received_cents ?? 0)));
          database.prepare(`
            UPDATE order_finance SET receivable_cents = ?, outstanding_cents = ?, payment_status = ?, updated_at = ?
            WHERE order_id = ?
          `).run(amountCents, calculateOutstandingCents(amountCents, receivedCents), deriveFinancePaymentStatus(amountCents, receivedCents), timestamp, orderId);
        }
      }
      return this.getOrderDetail(orderId);
    });
  }
  /** 合并候选：同客户、同渠道、同收件信息的订单；未发货的可选，发货中且还有剩余的可选（尾数可合并后重走备货）。 */
  listMergeCandidateOrders(orderId: number): Array<Record<string, unknown>> {
    const source = this.database.prepare(`
      SELECT customer_id, customer_name, channel, recipient_name, recipient_info
      FROM orders WHERE id = ?
    `).get(orderId) as Record<string, unknown> | undefined;
    if (!source) return [];
    const customerId = source.customer_id == null ? null : Number(source.customer_id);
    const customerName = String(source.customer_name ?? '').trim().toLowerCase();
    const values: SqlValue[] = [orderId];
    const conditions = [
      'o.id <> ?',
      `o.status NOT IN ('merged', 'merged_back', 'split', 'cancelled', 'shipped')`,
      'o.finance_master_order_id IS NULL',
      'o.merged_into_order_id IS NULL',
      'NOT EXISTS (SELECT 1 FROM orders child WHERE child.finance_master_order_id = o.id)',
      // 发货中：只列还有剩余待发数量的；其他状态：仍需没有发货记录与已发数量。
      `((o.status = 'shipping' AND EXISTS (
          SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.quantity - COALESCE(oi.shipped_quantity, 0) > 0
        ))
        OR (o.status <> 'shipping'
          AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND COALESCE(oi.shipped_quantity, 0) > 0)))`,
      'COALESCE(o.channel, \'offline\') = ?',
      'TRIM(COALESCE(o.recipient_name, \'\')) = ?',
      'TRIM(COALESCE(o.recipient_info, \'\')) = ?',
    ];
    values.push(String(source.channel ?? 'offline'), String(source.recipient_name ?? '').trim(), String(source.recipient_info ?? '').trim());
    if (customerId != null) {
      conditions.push('o.customer_id = ?');
      values.push(customerId);
    } else {
      conditions.push('o.customer_id IS NULL AND lower(trim(COALESCE(o.customer_name, \'\'))) = ?');
      values.push(customerName);
    }
    return this.database.prepare(`
      SELECT o.id, o.order_no, o.ordered_at, o.status, o.channel, o.customer_id, o.customer_name,
        o.recipient_name, o.recipient_info, o.amount_cents, o.shipping_cents,
        f.receivable_cents, f.received_cents,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
        COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) AS total_quantity,
        COALESCE((SELECT SUM(MAX(oi.quantity - COALESCE(oi.shipped_quantity, 0), 0)) FROM order_items oi WHERE oi.order_id = o.id), 0) AS remaining_quantity,
        COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes
      FROM orders o
      LEFT JOIN order_finance f ON f.order_id = o.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY o.ordered_at DESC, o.id DESC
    `).all(...values) as Array<Record<string, unknown>>;
  }

  /** 同一主单下的其他可合并子单：合并结果是回到主单，因此只列兄弟子单。 */
  listSplitSiblingCandidates(orderId: number): Array<Record<string, unknown>> {
    const source = this.database.prepare(`
      SELECT split_from_order_id, finance_master_order_id FROM orders WHERE id = ?
    `).get(orderId) as Record<string, unknown> | undefined;
    const rootId = source?.split_from_order_id == null ? null : Number(source.split_from_order_id);
    const financeMasterId = source?.finance_master_order_id == null ? null : Number(source.finance_master_order_id);
    if (rootId == null || rootId !== financeMasterId) return [];
    return this.database.prepare(`
      SELECT o.id, ${orderDisplayNoSql('o')} AS order_no, ${splitChildIndexSql('o')} AS split_child_index,
        o.ordered_at, o.status, o.channel, o.customer_id, o.customer_name,
        o.recipient_name, o.recipient_info, o.amount_cents, o.shipping_cents,
        f.receivable_cents, f.received_cents,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
        COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) AS total_quantity,
        COALESCE((SELECT SUM(MAX(oi.quantity - COALESCE(oi.shipped_quantity, 0), 0)) FROM order_items oi WHERE oi.order_id = o.id), 0) AS remaining_quantity,
        COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes
      FROM orders o
      LEFT JOIN order_finance f ON f.order_id = o.id
      WHERE o.id <> ? AND o.split_from_order_id = ? AND o.finance_master_order_id = ?
        AND o.status NOT IN ('merged', 'split', 'shipping', 'shipped')
        AND o.merged_into_order_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND COALESCE(oi.shipped_quantity, 0) > 0)
      ORDER BY o.id
    `).all(orderId, rootId, rootId) as Array<Record<string, unknown>>;
  }

  /**
   * 订单页/工作台的状态卡与渠道徽标统计。
   * 状态数按渠道过滤；渠道数始终跨渠道统计；今日与未分配公司只算正式订单（不含草稿）。
   */
  getOrderStats(filters: { channel?: string; dateFrom?: string; dateTo?: string } = {}) {
    const channel = filters.channel;
    const dateValues: SqlValue[] = [];
    let dateCondition = '';
    if (filters.dateFrom) {
      dateCondition += ' AND date(o.ordered_at) >= ?';
      dateValues.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      dateCondition += ' AND date(o.ordered_at) <= ?';
      dateValues.push(filters.dateTo);
    }
    const channelCondition = channel ? ' AND o.channel = ?' : '';
    const channelValues: SqlValue[] = channel ? [channel] : [];

    const counts: Record<string, number> = { all: 0 };
    const statusRows = this.database
      .prepare(`SELECT o.status AS status, COUNT(*) AS count FROM orders o WHERE o.status NOT IN ('merged', 'merged_back', 'cancelled')${channelCondition}${dateCondition} GROUP BY o.status`)
      .all(...channelValues, ...dateValues);
    for (const row of statusRows) {
      const status = String(row.status ?? '');
      const count = Number(row.count ?? 0);
      if (!status) continue;
      counts[status] = (counts[status] ?? 0) + count;
      counts.all += count;
    }
    // 已取消默认不进「全部」计数，只在筛选面板的「已取消」选项上展示数量。
    const cancelledRow = this.database
      .prepare(`SELECT COUNT(*) AS count FROM orders o WHERE o.status = 'cancelled'${channelCondition}${dateCondition}`)
      .get(...channelValues, ...dateValues);
    counts.cancelled = Number(cancelledRow?.count ?? 0);

    const channelCounts: Record<string, number> = { online: 0, offline: 0 };
    const channelRows = this.database
      .prepare(`SELECT o.channel AS channel, COUNT(*) AS count FROM orders o WHERE o.status NOT IN ('merged', 'merged_back', 'cancelled')${dateCondition} GROUP BY o.channel`)
      .all(...dateValues);
    for (const row of channelRows) {
      const value = String(row.channel ?? '');
      if (!value) continue;
      channelCounts[value] = (channelCounts[value] ?? 0) + Number(row.count ?? 0);
    }

    const todayRow = this.database
      .prepare(
        `SELECT COUNT(*) AS count,
          COALESCE(SUM(COALESCE(o.amount_cents, CAST(ROUND(o.amount * 100) AS INTEGER))), 0) AS cents
         FROM orders o
         WHERE o.status NOT IN ('draft', 'merged', 'merged_back', 'cancelled') AND date(o.ordered_at, '+8 hours') = date('now', '+8 hours')${channelCondition}`,
      )
      .get(...channelValues);

    const unassignedRow = this.database
      .prepare(
        `SELECT COUNT(*) AS count FROM orders o
         WHERE o.status NOT IN ('draft', 'merged', 'merged_back', 'cancelled') AND COALESCE(o.settlement_type, 'corporate') <> 'personal'
           AND o.company_id IS NULL${channelCondition}`,
      )
      .get(...channelValues);

    return {
      counts,
      channelCounts,
      todayOrderCount: Number(todayRow?.count ?? 0),
      todaySalesCents: Number(todayRow?.cents ?? 0),
      unassignedCompanyCount: Number(unassignedRow?.count ?? 0),
    };
  }

  getOrderDetail(orderId: number) {
    const order = this.database.prepare(`
      SELECT o.*, COALESCE(NULLIF(c.full_name, ''), c.short_name) AS company_name,
        ${orderDisplayNoSql('o')} AS display_order_no,
        ${splitChildIndexSql('o')} AS split_child_index,
        (SELECT m.order_no FROM orders m WHERE m.id = o.finance_master_order_id) AS finance_master_order_no,
        (SELECT s.order_no FROM orders s WHERE s.id = o.split_from_order_id) AS split_from_order_no,
        (SELECT m.order_no FROM orders m WHERE m.id = o.merged_into_order_id) AS merged_into_order_no,
        (SELECT COUNT(*) FROM orders child WHERE child.split_from_order_id = o.id) AS split_child_count,
        COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes,
        COALESCE((SELECT SUM(cli.total_count) FROM carton_labels cl JOIN carton_label_items cli ON cli.carton_label_id = cl.id WHERE cl.order_id = o.id), 0) AS label_total_quantity,
        (SELECT COUNT(*) FROM sticker_transactions st WHERE st.order_id = o.id AND st.kind = 'consume') AS sticker_consumed_count,
        (SELECT json_group_array(json_object('customerProductId', cp.id, 'name', cp.name, 'file', COALESCE((SELECT cpa.relative_path FROM customer_product_attachments cpa WHERE cpa.customer_product_id = cp.id AND cpa.category = 'label' AND lower(cpa.original_name) LIKE '%.pdf' ORDER BY cpa.created_at DESC, cpa.id DESC LIMIT 1), cp.sticker_file_relative_path), 'fileName', COALESCE((SELECT cpa.original_name FROM customer_product_attachments cpa WHERE cpa.customer_product_id = cp.id AND cpa.category = 'label' AND lower(cpa.original_name) LIKE '%.pdf' ORDER BY cpa.created_at DESC, cpa.id DESC LIMIT 1), ''), 'remaining', COALESCE((SELECT SUM(st.quantity) FROM sticker_transactions st WHERE st.customer_product_id = cp.id), 0), 'required', oi.quantity))
          FROM order_items oi JOIN customer_products cp ON cp.id = oi.customer_product_id
          WHERE oi.order_id = o.id AND cp.sticker_enabled = 1) AS sticker_json
      FROM orders o LEFT JOIN companies c ON c.id = o.company_id
      WHERE o.id = ?
    `).get(orderId);
    if (!order) return undefined;
    const items = this.database
      .prepare(
        `SELECT oi.*, COALESCE((SELECT json_group_array(json_object(
          'id', s.id, 'name', s.packaging_name, 'outerLength', s.outer_length,
          'outerWidth', s.outer_width, 'outerHeight', s.outer_height,
          'outerWeight', s.outer_weight, 'packCount', s.pack_count, 'sortOrder', s.sort_order
        )) FROM order_item_box_sizes s WHERE s.order_item_id = oi.id ORDER BY s.sort_order), '[]') AS packaging_json
         FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.sort_order, oi.id`,
      )
      .all(orderId)
      .map((row) => ({
        ...row,
        packaging: JSON.parse(String(row.packaging_json)),
      }));
    const labels = this.database
      .prepare(
        `SELECT cl.*, COALESCE((SELECT json_group_array(json_object(
          'id', cli.id, 'orderItemId', cli.order_item_id, 'name', cli.name, 'sku', cli.sku,
          'specification', cli.specification, 'packCount', cli.pack_count,
          'boxCount', cli.box_count, 'totalCount', cli.total_count, 'remark', cli.remark, 'sortOrder', cli.sort_order
        )) FROM carton_label_items cli WHERE cli.carton_label_id = cl.id ORDER BY cli.sort_order, cli.id), '[]') AS items_json
         FROM carton_labels cl WHERE cl.order_id = ? ORDER BY cl.box_no`,
      )
      .all(orderId)
      .map((row) => ({ ...row, manualEdited: Boolean(row.manual_edited), boxRemark: String(row.box_remark ?? ''), items: JSON.parse(String(row.items_json)) }));
    const proofs = this.database.prepare('SELECT * FROM payment_proofs WHERE order_id = ? ORDER BY created_at, id').all(orderId);
    const contracts = this.listOrderContracts(orderId);
    const orderDetailImages = this.listOrderDetailImages(orderId);
    const splitChildren = this.database.prepare(`
      SELECT o.id, ${orderDisplayNoSql('o')} AS order_no, ${splitChildIndexSql('o')} AS split_child_index,
        o.status, o.amount_cents, o.created_at,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
        COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) AS total_quantity
      FROM orders o WHERE o.split_from_order_id = ? ORDER BY o.id
    `).all(orderId);
    const displayOrderNo = String(order.display_order_no ?? order.order_no ?? '');
    return {
      ...order,
      internal_order_no: String(order.order_no ?? ''),
      order_no: displayOrderNo,
      items,
      labels,
      paymentProofs: proofs,
      contracts,
      orderDetailImages,
      splitChildren,
    };
  }

  getOrderItemImages(orderId: number): Record<number, Array<{ url: string; name: string; mimeType: string }>> {
    const rows = this.database
      .prepare(
        `SELECT oi.id AS order_item_id,
            NULLIF(trim(oi.image_relative_path), '') AS oi_image,
            cp.id AS cp_id, cp.image_cleared AS cp_image_cleared,
            NULLIF(trim(cp.image_relative_path), '') AS cp_image,
            pi.relative_path AS pi_relative_path, pi.original_name, pi.mime_type
         FROM order_items oi
         LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
         LEFT JOIN product_images pi ON pi.product_id = CASE WHEN cp.id IS NOT NULL THEN cp.system_product_id ELSE oi.product_id END
         WHERE oi.order_id = ?
         ORDER BY oi.id, pi.sort_order, pi.id`,
      )
      .all(orderId) as Array<{
        order_item_id: number;
        oi_image: string | null;
        cp_id: number | null;
        cp_image_cleared: number | null;
        cp_image: string | null;
        pi_relative_path: string | null;
        original_name: string | null;
        mime_type: string | null;
      }>;
    const result: Record<number, Array<{ url: string; name: string; mimeType: string }>> = {};
    for (const row of rows) {
      if (!result[row.order_item_id]) result[row.order_item_id] = [];
      if (result[row.order_item_id].length >= 5) continue;
      // 行级产品图（快速单每行单独贴的那张）最优先，且只有这一张。
      if (row.oi_image) {
        if (!result[row.order_item_id].length) {
          result[row.order_item_id].push({ url: `/files/${row.oi_image}`, name: '', mimeType: 'image/png' });
        }
        continue;
      }
      const linked = row.cp_id != null;
      // 客户产品已主动清除图片：尊重清除，不回退系统图。
      if (linked && Number(row.cp_image_cleared) === 1) continue;
      const own = linked && row.cp_image && row.cp_image.trim() ? row.cp_image.trim() : null;
      // 客户产品自有图优先且只用自有图；无自有图（或未挂客户产品）时用系统产品图。
      if (own) {
        if (!result[row.order_item_id].length) {
          result[row.order_item_id].push({ url: `/files/${own}`, name: '', mimeType: 'image/png' });
        }
        continue;
      }
      if (!row.pi_relative_path) continue;
      result[row.order_item_id].push({
        url: `/files/${row.pi_relative_path}`,
        name: String(row.original_name ?? ''),
        mimeType: String(row.mime_type ?? 'image/png'),
      });
    }
    return result;
  }

  /** 在同一连接上开事务，供跨仓储的原子操作（如临时客户转正）使用。 */
  runInTransaction<T>(callback: () => T): T {
    return withTransaction(this.database, () => callback());
  }

  /** 列出某临时客户名称下尚未挂接正式客户的订单（含草稿，不分创建人），供转正预览与挂接。 */
  listTemporaryOrdersByName(name: string): Array<{ id: number; orderNo: string; customerName: string; status: string }> {
    const rows = this.database.prepare(`
      SELECT o.id, ${orderDisplayNoSql('o')} AS order_no, o.customer_name, o.status FROM orders o
      WHERE o.customer_id IS NULL AND o.status NOT IN ('merged', 'merged_back') AND lower(trim(o.customer_name)) = lower(trim(?))
      ORDER BY o.ordered_at DESC, o.id DESC
    `).all(name) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      orderNo: String(row.order_no ?? ''),
      customerName: String(row.customer_name ?? ''),
      status: String(row.status ?? ''),
    }));
  }

  /** 把未挂客户的订单挂接到正式客户；只改 customer_id，不刷新 updated_at，避免打乱列表排序。 */
  linkOrdersToCustomer(orderIds: number[], customerId: number): number {
    if (!orderIds.length) return 0;
    const placeholders = orderIds.map(() => '?').join(',');
    const result = this.database.prepare(`
      UPDATE orders SET customer_id = ? WHERE customer_id IS NULL AND id IN (${placeholders})
    `).run(customerId, ...orderIds);
    return Number(result.changes);
  }

  listPaymentProofs(orderId: number) {
    return this.database
      .prepare('SELECT * FROM payment_proofs WHERE order_id = ? ORDER BY created_at, id')
      .all(orderId);
  }

  addPaymentProof(
    orderId: number,
    input: { relativePath: string; originalName: string; mimeType: string; size: number; note?: string },
  ) {
    const id = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO payment_proofs
            (order_id, relative_path, original_name, mime_type, size_bytes, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(orderId, input.relativePath, input.originalName, input.mimeType, input.size, input.note ?? '', now()),
    );
    return this.database.prepare('SELECT * FROM payment_proofs WHERE id = ?').get(id);
  }

  getPaymentProof(proofId: number) {
    return this.database.prepare('SELECT * FROM payment_proofs WHERE id = ?').get(proofId);
  }

  deletePaymentProof(proofId: number): { relativePath: string; orderId: number } | undefined {
    const proof = this.database
      .prepare('SELECT relative_path, order_id FROM payment_proofs WHERE id = ?')
      .get(proofId) as { relative_path?: unknown; order_id?: unknown } | undefined;
    if (!proof) return undefined;
    this.database.prepare('DELETE FROM payment_proofs WHERE id = ?').run(proofId);
    return { relativePath: String(proof.relative_path ?? ''), orderId: Number(proof.order_id) };
  }

  listOrderDetailImages(orderId: number) {
    return this.database
      .prepare('SELECT * FROM order_detail_images WHERE order_id = ? ORDER BY created_at, id')
      .all(orderId);
  }

  addOrderDetailImage(
    orderId: number,
    input: { relativePath: string; originalName: string; mimeType: string; size: number },
  ) {
    const id = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO order_detail_images
            (order_id, relative_path, original_name, mime_type, size_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(orderId, input.relativePath, input.originalName, input.mimeType, input.size, now()),
    );
    return this.database.prepare('SELECT * FROM order_detail_images WHERE id = ?').get(id);
  }

  getOrderDetailImage(imageId: number) {
    return this.database.prepare('SELECT * FROM order_detail_images WHERE id = ?').get(imageId);
  }

  /** 从给定路径里筛出已不再被任何产品行、详情图附件或产品/单据引用的 order-detail-images/ 路径。 */
  listUnreferencedDetailImagePaths(paths: readonly string[]): string[] {
    const query = this.database.prepare(`
      SELECT 1 FROM (
        SELECT image_relative_path AS path FROM order_items WHERE image_relative_path IS NOT NULL
        UNION
        SELECT relative_path FROM order_detail_images
        UNION
        SELECT image_relative_path FROM customer_products WHERE image_relative_path IS NOT NULL
        UNION
        SELECT image_relative_path FROM quotation_items WHERE image_relative_path IS NOT NULL
        UNION
        SELECT image_relative_path FROM sales_document_items WHERE image_relative_path IS NOT NULL
      ) WHERE path = ? LIMIT 1
    `);
    return paths.filter((path) =>
      path.startsWith('order-detail-images/') && !path.includes('..') && query.get(path) === undefined,
    );
  }

  /**
   * 设置某产品行单独的产品图。返回该行之前的路径，供调用方删除被替换掉的旧文件。
   * 行必须属于该订单，否则返回 undefined。
   */
  setOrderItemImage(
    orderId: number,
    itemId: number,
    relativePath: string | null,
  ): { previousPath: string | null } | undefined {
    const row = this.database
      .prepare('SELECT image_relative_path FROM order_items WHERE id = ? AND order_id = ?')
      .get(itemId, orderId) as { image_relative_path?: unknown } | undefined;
    if (!row) return undefined;
    this.database
      .prepare('UPDATE order_items SET image_relative_path = ?, updated_at = ? WHERE id = ? AND order_id = ?')
      .run(relativePath, now(), itemId, orderId);
    return { previousPath: row.image_relative_path == null ? null : String(row.image_relative_path) || null };
  }

  deleteOrderDetailImage(imageId: number): { relativePath: string; orderId: number } | undefined {
    const image = this.database
      .prepare('SELECT relative_path, order_id FROM order_detail_images WHERE id = ?')
      .get(imageId) as { relative_path?: unknown; order_id?: unknown } | undefined;
    if (!image) return undefined;
    this.database.prepare('DELETE FROM order_detail_images WHERE id = ?').run(imageId);
    return { relativePath: String(image.relative_path ?? ''), orderId: Number(image.order_id) };
  }

  listOrderContracts(orderId: number) {
    return this.database
      .prepare('SELECT * FROM order_contracts WHERE order_id = ? ORDER BY created_at DESC, id DESC')
      .all(orderId);
  }

  addOrderContract(
    orderId: number,
    input: { relativePath: string; originalName: string; mimeType: string; size: number; category?: string; sourceCustomerProductId?: number | null },
  ) {
    const id = lastInsertId(
      this.database
        .prepare(
          `INSERT INTO order_contracts
            (order_id, category, source_customer_product_id, relative_path, original_name, mime_type, size_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(orderId, input.category ?? 'other', input.sourceCustomerProductId ?? null, input.relativePath, input.originalName, input.mimeType, input.size, now()),
    );
    return this.database.prepare('SELECT * FROM order_contracts WHERE id = ?').get(id);
  }

  getOrderContract(contractId: number) {
    return this.database.prepare('SELECT * FROM order_contracts WHERE id = ?').get(contractId);
  }

  /** 拆分为子单后，产品行附件已复制到子单，主单只保留订单级附件。 */
  deleteLineContractsForOrder(orderId: number): string[] {
    const rows = this.database.prepare(`
      SELECT id, relative_path FROM order_contracts
      WHERE order_id = ? AND source_customer_product_id IS NOT NULL
        AND relative_path LIKE 'order-item-requirements/%'
    `).all(orderId) as Array<{ id?: unknown; relative_path?: unknown }>;
    if (!rows.length) return [];
    this.database.prepare(`
      DELETE FROM order_contracts
      WHERE order_id = ? AND source_customer_product_id IS NOT NULL
        AND relative_path LIKE 'order-item-requirements/%'
    `).run(orderId);
    return rows.map((row) => String(row.relative_path ?? '')).filter(Boolean);
  }

  deleteOrderContract(contractId: number): { relativePath: string; orderId: number } | undefined {
    const contract = this.database
      .prepare('SELECT relative_path, order_id FROM order_contracts WHERE id = ?')
      .get(contractId) as { relative_path?: unknown; order_id?: unknown } | undefined;
    if (!contract) return undefined;
    this.database.prepare('DELETE FROM order_contracts WHERE id = ?').run(contractId);
    return { relativePath: String(contract.relative_path ?? ''), orderId: Number(contract.order_id) };
  }

  getCartonLabel(labelId: number) {
    return this.database
      .prepare(
        `SELECT cl.*, o.order_no, o.recipient_name, o.status
         FROM carton_labels cl JOIN orders o ON o.id = cl.order_id WHERE cl.id = ?`,
      )
      .get(labelId);
  }

  listPrintHistories(orderId?: number) {
    const values: SqlValue[] = [];
    const condition = orderId == null ? '' : 'WHERE phl.order_id = ?';
    if (orderId != null) values.push(orderId);
    return this.database
      .prepare(
        `SELECT ph.id, ph.printed_at, ph.action_type, ph.order_count, ph.label_count,
            phl.order_id, phl.order_no, phl.box_no, phl.total_boxes, phl.snapshot_json
         FROM print_histories ph
         JOIN print_history_labels phl ON phl.print_history_id = ph.id
         ${condition}
         ORDER BY ph.printed_at DESC, ph.id DESC, phl.order_id, phl.box_no`,
      )
      .all(...values)
      .map((row) => ({ ...row, snapshot: JSON.parse(String(row.snapshot_json)) }));
  }

  saveCartonLabels(orderId: number, labels: Array<{ boxNo: number; boxRemark?: string; items: Array<Record<string, unknown>>; manualEdited?: boolean }>): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      database.prepare('DELETE FROM carton_labels WHERE order_id = ?').run(orderId);
      const insertLabel = database.prepare(
        `INSERT INTO carton_labels (order_id, box_no, total_boxes, manual_edited, box_remark, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertItem = database.prepare(
        `INSERT INTO carton_label_items (carton_label_id, order_item_id, name, sku, specification, pack_count, box_count, total_count, remark, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
      );
      labels.forEach((label, index) => {
        const boxRemark = label.boxRemark === undefined
          ? mergeCartonLabelRemarkBlocks(label.items.map((item) => item.remark))
          : normalizeCartonLabelRemark(label.boxRemark);
        const labelId = lastInsertId(insertLabel.run(orderId, index + 1, labels.length, label.manualEdited ? 1 : 0, boxRemark, timestamp, timestamp));
        label.items.forEach((item, itemIndex) => {
          insertItem.run(
            labelId,
            item.orderItemId == null ? null : Number(item.orderItemId),
            String(item.name ?? ''),
            String(item.sku ?? ''),
            String(item.specification ?? ''),
            Math.trunc(Number(item.packCount ?? 1)),
            Math.trunc(Number(item.boxCount ?? 1)),
            Math.trunc(Number(item.totalCount ?? 0)),
            itemIndex,
          );
        });
      });
    });
  }

  recordPrintHistory(input: {
    actionType?: string;
    orderIds: number[];
    labels: Array<{ labelId?: number | null; orderId: number; orderNo: string; boxNo: number; totalBoxes: number; snapshot: unknown }>;
  }): number {
    const printedAt = now();
    return withTransaction(this.database, (database) => {
      const historyId = lastInsertId(
        database
          .prepare('INSERT INTO print_histories (printed_at, action_type, order_count, label_count) VALUES (?, ?, ?, ?)')
          .run(printedAt, input.actionType ?? 'print', input.orderIds.length, input.labels.length),
      );
      const insert = database.prepare(
        `INSERT INTO print_history_labels (print_history_id, label_id, order_id, order_no, box_no, total_boxes, snapshot_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      input.labels.forEach((label) => {
        insert.run(historyId, label.labelId ?? null, label.orderId, label.orderNo, label.boxNo, label.totalBoxes, json(label.snapshot, {}));
      });
      const updatePrintedAt = database.prepare('UPDATE orders SET label_printed_at = ? WHERE id = ?');
      const printedOrderIds = [...new Set(input.labels.map((label) => label.orderId))];
      printedOrderIds.forEach((orderId) => updatePrintedAt.run(printedAt, orderId));
      return historyId;
    });
  }

  createShipmentBatch(orderIds: number[]): number {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const batchId = lastInsertId(
        database
          .prepare('INSERT INTO shipment_batches (batch_no, status, created_at) VALUES (?, \'draft\', ?)')
          .run(`BATCH-${timestamp.replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`, timestamp),
      );
      const insert = database.prepare(
        'INSERT INTO shipment_batch_orders (batch_id, order_id, sort_order) SELECT ?, id, ? FROM orders WHERE id = ? AND status = \'ship_pending\'',
      );
      orderIds.forEach((orderId, index) => insert.run(batchId, index, orderId));
      return batchId;
    });
  }

  updateShipmentBatchOrder(batchId: number, orderId: number, trackingNo: string): void {
    const result = this.database
      .prepare('UPDATE shipment_batch_orders SET tracking_no = ? WHERE batch_id = ? AND order_id = ?')
      .run(trackingNo.trim(), batchId, orderId);
    if (Number(result.changes ?? 0) === 0) throw new Error('发货批次中不存在该订单');
  }

  getShipmentBatch(batchId: number) {
    const batch = this.database.prepare('SELECT * FROM shipment_batches WHERE id = ?').get(batchId);
    if (!batch) return undefined;
    const orders = this.database
      .prepare(
        `SELECT sbo.id AS batch_order_id, sbo.order_id, sbo.tracking_no, sbo.sort_order,
            ${orderDisplayNoSql('o')} AS order_no, o.status, o.logistics_method, o.recipient_info,
            COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes
         FROM shipment_batch_orders sbo JOIN orders o ON o.id = sbo.order_id
         WHERE sbo.batch_id = ? ORDER BY sbo.sort_order, sbo.id`,
      )
      .all(batchId);
    return { ...batch, orders };
  }

  /** 旧版整单发货接口：把剩余未发数量全部记入本次发货明细，保持进度与历史一致。 */
  private addFullRemainingShipmentItems(database: DatabaseSync, shipmentId: number, orderId: number, timestamp: string): void {
    const items = database.prepare(
      'SELECT * FROM order_items WHERE order_id = ? AND shipped_quantity < quantity ORDER BY sort_order, id',
    ).all(orderId) as Array<Record<string, unknown>>;
    const insert = database.prepare(`
      INSERT INTO shipment_items
        (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `);
    const update = database.prepare('UPDATE order_items SET shipped_quantity = quantity, updated_at = ? WHERE id = ?');
    const pending = items.map((item) => {
      const quantity = Math.max(0, Number(item.quantity ?? 0) - Number(item.shipped_quantity ?? 0));
      const packCount = Math.max(1, Number(item.pack_count ?? 1));
      return { item, quantity, packCount, boxes: Number(item.is_accessory ?? 0) === 1 ? 0 : Math.max(1, Math.ceil(quantity / packCount)) };
    }).filter((entry) => entry.quantity > 0);
    // 整单发货/快递直达同样发完剩余全部：箱数按合箱后的箱唛张数对齐。
    const shipmentsCount = Number((database.prepare('SELECT COUNT(*) AS count FROM shipments WHERE order_id = ?').get(orderId) as { count?: unknown } | undefined)?.count ?? 0);
    this.alignBoxesToCartonLabels(database, orderId, pending, Math.max(0, shipmentsCount - 1));
    pending.forEach((entry, index) => {
      insert.run(
        shipmentId,
        Number(entry.item.id),
        String(entry.item.name ?? ''),
        String(entry.item.sku ?? ''),
        String(entry.item.specification ?? ''),
        entry.packCount,
        entry.quantity,
        entry.boxes,
        String(entry.item.remark ?? ''),
        index,
        timestamp,
      );
      update.run(timestamp, Number(entry.item.id));
    });
  }

  /** 完成打包时按订单行数量扣减标贴库存（每台 1 张）；回退不返还，由调用方决定重复打包是否跳过。 */
  consumeStickersForOrder(orderId: number): number {
    return this.consumeStickersForOrderInDatabase(this.database, orderId);
  }

  private consumeStickersForOrderInDatabase(database: DatabaseSync, orderId: number): number {
    const timestamp = now();
    const items = database.prepare(`
      SELECT oi.id AS order_item_id, oi.customer_product_id, oi.quantity
      FROM order_items oi JOIN customer_products cp ON cp.id = oi.customer_product_id
      WHERE oi.order_id = ? AND cp.sticker_enabled = 1 AND oi.quantity > 0
    `).all(orderId) as Array<Record<string, unknown>>;
    const insert = database.prepare(
      `INSERT INTO sticker_transactions (customer_product_id, kind, quantity, order_id, order_item_id, note, created_at)
       VALUES (?, 'consume', ?, ?, ?, '', ?)`,
    );
    for (const item of items) {
      insert.run(Number(item.customer_product_id), -Math.max(0, Math.trunc(Number(item.quantity ?? 0))), orderId, Number(item.order_item_id), timestamp);
    }
    return items.length;
  }

  private assertShipmentPaymentCleared(order: Record<string, unknown>): void {
    const receivableCents = Number(order.finance_receivable_cents ?? order.amount_cents ?? 0);
    const receivedCents = Number(order.finance_received_cents ?? 0);
    if (!isOrderPaymentCleared(receivableCents, receivedCents)) {
      throw new Error(`订单 ${String(order.order_no ?? '')} 未确认收到货款，不能发货；请先上传并审核水单`);
    }
  }

  /** 发货前的收款规则：账期客户跳过全额收款、改校验账期额度；其余付款方式维持全额收款门槛。 */
  private assertShipmentAllowed(database: DatabaseSync, order: Record<string, unknown>): void {
    if (normalizePaymentPolicy(order.payment_policy) === 'credit') {
      this.assertCreditLimit(database, Number(order.id ?? order.order_id));
      return;
    }
    this.assertShipmentPaymentCleared(order);
  }

  /** 账期额度：该客户已有发货中/已发货账期订单的未收 + 本单应收不能超过额度；额度 0 表示不限额。 */
  private assertCreditLimit(database: DatabaseSync, orderId: number): void {
    const order = database.prepare(`
      SELECT o.id, o.order_no, o.customer_id, o.amount_cents, o.payment_policy,
        f.receivable_cents AS finance_receivable_cents
      FROM orders o LEFT JOIN order_finance f ON f.order_id = COALESCE(o.finance_master_order_id, o.id)
      WHERE o.id = ?
    `).get(orderId) as Record<string, unknown> | undefined;
    if (!order || normalizePaymentPolicy(order.payment_policy) !== 'credit') return;
    const customerId = order.customer_id == null ? null : Number(order.customer_id);
    if (customerId == null) return;
    const customer = database.prepare('SELECT credit_limit_cents FROM customers WHERE id = ?').get(customerId) as { credit_limit_cents?: unknown } | undefined;
    const limitCents = Math.max(0, Number(customer?.credit_limit_cents ?? 0));
    if (!limitCents) return;
    // 拆合后的额度占用按财务主单统计，并排除当前订单所在的整个财务组，避免主单应收重复计算。
    const masterOrderId = resolveFinanceMasterOrderId(database, orderId);
    const usedCents = Number((database.prepare(`
      SELECT COALESCE(SUM(f.outstanding_cents), 0) AS used
      FROM orders o JOIN order_finance f ON f.order_id = o.id
      WHERE o.customer_id = ? AND o.id <> ? AND o.payment_policy = 'credit'
        AND o.finance_master_order_id IS NULL
        AND (
          o.status IN ('shipping', 'shipped')
          OR EXISTS (SELECT 1 FROM orders child WHERE child.finance_master_order_id = o.id AND child.status IN ('shipping', 'shipped'))
        )
    `).get(customerId, masterOrderId) as { used?: unknown } | undefined)?.used ?? 0);
    const receivableCents = Number(order.finance_receivable_cents ?? order.amount_cents ?? 0);
    if (usedCents + receivableCents > limitCents) {
      throw new Error(`客户账期额度不足：已用 ¥${(usedCents / 100).toFixed(2)} + 本单 ¥${(receivableCents / 100).toFixed(2)}，超过额度 ¥${(limitCents / 100).toFixed(2)}；请先收款或调整额度`);
    }
  }

  assertCreditLimitAvailable(orderId: number): void {
    this.assertCreditLimit(this.database, orderId);
  }

  /** 账期对账：所有已发货/发货中的账期订单余额（含最后发货日、最近收款日、客户额度）。 */
  listCreditOrderBalances(): Array<{
    orderId: number;
    orderNo: string;
    customerId: number | null;
    customerName: string;
    creditLimitCents: number;
    receivableCents: number;
    receivedCents: number;
    outstandingCents: number;
    creditDays: number;
    lastShippedAt: string;
    lastReceiptAt: string;
  }> {
    const rows = this.database.prepare(`
      SELECT o.id, o.order_no, o.customer_id, COALESCE(NULLIF(c.name, ''), NULLIF(o.customer_name, ''), '临时客户') AS customer_name,
        COALESCE(c.credit_limit_cents, 0) AS credit_limit_cents,
        f.receivable_cents, f.received_cents, f.outstanding_cents, o.credit_days,
        COALESCE((SELECT MAX(s.shipped_at) FROM shipments s
          WHERE s.order_id = o.id OR s.order_id IN (SELECT child.id FROM orders child WHERE child.finance_master_order_id = o.id)), '') AS last_shipped_at,
        COALESCE((SELECT MAX(fr.received_at) FROM finance_receipts fr
          WHERE fr.order_id = o.id OR fr.order_id IN (SELECT child.id FROM orders child WHERE child.finance_master_order_id = o.id)), '') AS last_receipt_at
      FROM orders o
      JOIN order_finance f ON f.order_id = o.id
      LEFT JOIN customers c ON c.id = o.customer_id
      WHERE o.payment_policy = 'credit'
        AND o.finance_master_order_id IS NULL
        AND (
          o.status IN ('shipping', 'shipped')
          OR EXISTS (SELECT 1 FROM orders child WHERE child.finance_master_order_id = o.id AND child.status IN ('shipping', 'shipped'))
        )
      ORDER BY o.id
    `).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      orderId: Number(row.id),
      orderNo: String(row.order_no ?? ''),
      customerId: row.customer_id == null ? null : Number(row.customer_id),
      customerName: String(row.customer_name ?? ''),
      creditLimitCents: Math.max(0, Number(row.credit_limit_cents ?? 0)),
      receivableCents: Number(row.receivable_cents ?? 0),
      receivedCents: Number(row.received_cents ?? 0),
      outstandingCents: Number(row.outstanding_cents ?? 0),
      creditDays: Math.max(0, Number(row.credit_days ?? 0)),
      lastShippedAt: String(row.last_shipped_at ?? ''),
      lastReceiptAt: String(row.last_receipt_at ?? ''),
    }));
  }

  /** 账期对账：某客户在日期区间内的收款与退款明细（只统计账期订单）；退款以负数计入。 */
  listCreditReceipts(customerId: number, from: string, to: string): Array<{
    orderId: number;
    orderNo: string;
    receivedAt: string;
    amountCents: number;
    paymentMethod: string;
    note: string;
    kind: 'receipt' | 'refund';
  }> {
    const rows = this.database.prepare(`
      SELECT order_id, order_no, received_at, amount_cents, payment_method, note, kind
      FROM (
        SELECT m.id AS order_id, m.order_no, fr.received_at, fr.amount_cents, fr.payment_method, fr.note, 'receipt' AS kind
        FROM finance_receipts fr
        JOIN orders o ON o.id = fr.order_id
        JOIN orders m ON m.id = COALESCE(o.finance_master_order_id, o.id)
        WHERE m.payment_policy = 'credit' AND m.customer_id = ?
          AND fr.received_at >= ? AND fr.received_at <= ?
        UNION ALL
        SELECT m.id AS order_id, m.order_no, rf.refunded_at AS received_at, -rf.amount_cents AS amount_cents,
          rf.payment_method,
          CASE
            WHEN rf.reason <> '' AND rf.note <> '' THEN '退款：' || rf.reason || ' · ' || rf.note
            WHEN rf.reason <> '' THEN '退款：' || rf.reason
            ELSE rf.note
          END AS note,
          'refund' AS kind
        FROM finance_refunds rf
        JOIN orders o ON o.id = rf.order_id
        JOIN orders m ON m.id = COALESCE(o.finance_master_order_id, o.id)
        WHERE m.payment_policy = 'credit' AND m.customer_id = ?
          AND rf.refunded_at >= ? AND rf.refunded_at <= ?
      ) combined
      ORDER BY received_at, kind
    `).all(customerId, from, to, customerId, from, to) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      orderId: Number(row.order_id),
      orderNo: String(row.order_no ?? ''),
      receivedAt: String(row.received_at ?? ''),
      amountCents: Number(row.amount_cents ?? 0),
      paymentMethod: String(row.payment_method ?? ''),
      note: String(row.note ?? ''),
      kind: String(row.kind) === 'refund' ? 'refund' : 'receipt',
    }));
  }

  confirmShipment(batchId: number): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      const batch = database.prepare('SELECT * FROM shipment_batches WHERE id = ?').get(batchId);
      if (!batch) throw new Error('发货批次不存在');
      const orders = database
        .prepare(
          `SELECT sbo.*, o.id, ${orderDisplayNoSql('o')} AS order_no, o.status, o.logistics_method, o.recipient_info, o.amount_cents, o.payment_policy, o.customer_id,
            f.receivable_cents AS finance_receivable_cents, f.received_cents AS finance_received_cents,
            COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes
           FROM shipment_batch_orders sbo JOIN orders o ON o.id = sbo.order_id
           LEFT JOIN order_finance f ON f.order_id = COALESCE(o.finance_master_order_id, o.id)
           WHERE sbo.batch_id = ? ORDER BY sbo.sort_order`,
        )
        .all(batchId);
      if (!orders.length) throw new Error('发货批次没有订单');
      const missing = orders.filter((order) => !allowsEmptyTracking(order.logistics_method) && !String(order.tracking_no ?? '').trim());
      if (missing.length) throw new Error(`以下订单缺少物流单号：${missing.map((order) => order.order_no).join('、')}`);
      const insertShipment = database.prepare(
        `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark) VALUES (?, ?, ?, ?, ?, '')`,
      );
      orders.forEach((order) => {
        if (order.status !== 'ship_pending') throw new Error(`订单 ${order.order_no} 当前不可发货`);
        this.assertShipmentAllowed(database, order);
        const shipmentId = Number(insertShipment.run(order.order_id, String(order.tracking_no), timestamp, Math.max(1, Number(order.total_boxes)), String(order.recipient_info ?? '')).lastInsertRowid);
        this.addFullRemainingShipmentItems(database, shipmentId, Number(order.order_id), timestamp);
        database.prepare('UPDATE orders SET tracking_no = ?, status = \'shipped\', updated_at = ? WHERE id = ?').run(order.tracking_no, timestamp, order.order_id);
      });
      database.prepare('UPDATE shipment_batches SET status = \'confirmed\', confirmed_at = ? WHERE id = ?').run(timestamp, batchId);
    });
  }

  /** 发货工作区一次提交：建批次、写物流单号、确认发货放在同一个事务里，避免中途失败留下草稿批次。 */
  confirmShipmentDirect(entries: Array<{ orderId: number; trackingNo: string }>): number {
    const timestamp = now();
    const unique = [...new Map(entries.map((entry) => [entry.orderId, entry])).values()];
    if (!unique.length) throw new Error('至少选择一个待发货订单');
    return withTransaction(this.database, (database) => {
      const batchId = lastInsertId(
        database.prepare('INSERT INTO shipment_batches (batch_no, status, created_at) VALUES (?, \'draft\', ?)')
          .run(`BATCH-${timestamp.replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`, timestamp),
      );
      const selectOrder = database.prepare(
        `SELECT o.id, ${orderDisplayNoSql('o')} AS order_no, o.status, o.logistics_method, o.recipient_info, o.amount_cents, o.payment_policy, o.customer_id,
          f.receivable_cents AS finance_receivable_cents, f.received_cents AS finance_received_cents,
          COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes
         FROM orders o LEFT JOIN order_finance f ON f.order_id = COALESCE(o.finance_master_order_id, o.id) WHERE o.id = ?`,
      );
      const insertBatchOrder = database.prepare('INSERT INTO shipment_batch_orders (batch_id, order_id, tracking_no, sort_order) VALUES (?, ?, ?, ?)');
      const insertShipment = database.prepare(
        `INSERT INTO shipments (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark) VALUES (?, ?, ?, ?, ?, '')`,
      );
      const updateOrder = database.prepare("UPDATE orders SET tracking_no = ?, status = 'shipped', updated_at = ? WHERE id = ?");
      unique.forEach((entry, index) => {
        const order = selectOrder.get(entry.orderId) as Record<string, unknown> | undefined;
        if (!order) throw new Error(`订单不存在：${entry.orderId}`);
        if (order.status !== 'ship_pending') throw new Error(`订单 ${order.order_no} 当前不可发货`);
        const trackingNo = allowsEmptyTracking(order.logistics_method) ? '' : entry.trackingNo.trim();
        if (!trackingNo && !allowsEmptyTracking(order.logistics_method)) throw new Error(`订单 ${order.order_no} 缺少物流单号`);
        this.assertShipmentAllowed(database, order);
        insertBatchOrder.run(batchId, entry.orderId, trackingNo, index);
        const shipmentId = Number(insertShipment.run(entry.orderId, trackingNo, timestamp, Math.max(1, Number(order.total_boxes)), String(order.recipient_info ?? '')).lastInsertRowid);
        this.addFullRemainingShipmentItems(database, shipmentId, entry.orderId, timestamp);
        updateOrder.run(trackingNo, timestamp, entry.orderId);
      });
      database.prepare("UPDATE shipment_batches SET status = 'confirmed', confirmed_at = ? WHERE id = ?").run(timestamp, batchId);
      return batchId;
    });
  }

  hasOrderShipments(orderId: number): boolean {
    const row = this.database.prepare('SELECT 1 AS found FROM shipments WHERE order_id = ? LIMIT 1').get(orderId);
    return row !== undefined;
  }

  /** 合并前抓取所选订单（含主单）发货明细对应的旧订单行 id，避免 updateOrder 重建主单行后关联丢失。 */
  listShipmentItemLinksForOrders(orderIds: readonly number[]): Array<{ shipmentItemId: number; orderItemId: number | null }> {
    if (!orderIds.length) return [];
    const placeholders = orderIds.map(() => '?').join(', ');
    return (this.database.prepare(`
      SELECT si.id AS shipment_item_id, si.order_item_id
      FROM shipment_items si JOIN shipments s ON s.id = si.shipment_id
      WHERE s.order_id IN (${placeholders})
    `).all(...orderIds) as Array<Record<string, unknown>>).map((row) => ({
      shipmentItemId: Number(row.shipment_item_id),
      orderItemId: row.order_item_id == null ? null : Number(row.order_item_id),
    }));
  }

  /**
   * 合并已部分发货订单：历史发货记录改挂主单，发货明细映射到主单重排后的新行，
   * 恢复各行已发数量并清空备货确认（主单回待备货重新确认剩余数量）。
   */
  applyMergedShipments(
    masterOrderId: number,
    sourceOrderIds: readonly number[],
    itemRemap: ReadonlyMap<number, number>,
    shippedByOldItem: ReadonlyMap<number, number>,
    shipmentItemLinks: ReadonlyArray<{ shipmentItemId: number; orderItemId: number | null }>,
  ): void {
    const timestamp = now();
    withTransaction(this.database, (database) => {
      for (const sourceId of sourceOrderIds) {
        if (sourceId === masterOrderId) continue;
        database.prepare('UPDATE shipments SET order_id = ? WHERE order_id = ?').run(masterOrderId, sourceId);
        const batchRows = database.prepare('SELECT id, batch_id FROM shipment_batch_orders WHERE order_id = ?').all(sourceId) as Array<Record<string, unknown>>;
        for (const row of batchRows) {
          const existing = database.prepare('SELECT id FROM shipment_batch_orders WHERE batch_id = ? AND order_id = ?').get(Number(row.batch_id), masterOrderId);
          if (existing) database.prepare('DELETE FROM shipment_batch_orders WHERE id = ?').run(Number(row.id));
          else database.prepare('UPDATE shipment_batch_orders SET order_id = ? WHERE id = ?').run(masterOrderId, Number(row.id));
        }
      }
      const updateLink = database.prepare('UPDATE shipment_items SET order_item_id = ? WHERE id = ?');
      for (const link of shipmentItemLinks) {
        const nextId = link.orderItemId == null ? undefined : itemRemap.get(link.orderItemId);
        if (nextId != null) updateLink.run(nextId, link.shipmentItemId);
      }
      const updateItem = database.prepare(`
        UPDATE order_items
        SET shipped_quantity = ?, stock_confirmed_quantity = 0, stock_confirmed_at = NULL, updated_at = ?
        WHERE id = ? AND order_id = ?
      `);
      for (const [oldItemId, newItemId] of itemRemap) {
        updateItem.run(Math.max(0, Math.trunc(shippedByOldItem.get(oldItemId) ?? 0)), timestamp, newItemId, masterOrderId);
      }
      // 合并清零了主单与来源单的已备数量：旧确认记录封存，撤销不会再扣到合并后重新确认的数量上。
      this.invalidateStockConfirmationsForOrders([masterOrderId, ...sourceOrderIds], database);
    });
  }

  /** 该订单是否进过供应商备货确认记录（确认记录只追加，回退状态也不会消失）。 */
  hasStockConfirmation(orderId: number): boolean {
    const row = this.database.prepare(`
      SELECT 1 AS found FROM stock_confirmations sc,
        json_each(json_extract(sc.detail_json, '$.orders')) entry
      WHERE CAST(json_extract(entry.value, '$.orderId') AS INTEGER) = ?
        AND COALESCE(sc.undone_at, '') = ''
      LIMIT 1
    `).get(orderId);
    return row !== undefined;
  }

  private mapShipmentRow(row: Record<string, unknown>): ShipmentRecord {
    const items = this.database
      .prepare('SELECT * FROM shipment_items WHERE shipment_id = ? ORDER BY sort_order, id')
      .all(Number(row.id)) as Array<Record<string, unknown>>;
    return {
      id: Number(row.id),
      shipmentNo: String(row.shipment_no ?? `FH-${row.id}`),
      orderId: Number(row.order_id),
      orderNo: String(row.order_no ?? ''),
      batchId: row.batch_id == null ? null : Number(row.batch_id),
      batchNo: String(row.batch_no ?? ''),
      trackingNo: String(row.tracking_no ?? ''),
      shippedAt: String(row.shipped_at ?? ''),
      totalBoxes: Math.max(1, Number(row.total_boxes ?? 1)),
      customerName: String(row.customer_name || row.order_customer_name || ''),
      recipientName: String(row.recipient_name || row.order_recipient_name || ''),
      recipientInfo: String(row.recipient_info ?? ''),
      remark: String(row.remark ?? ''),
      companyName: String(row.company_name ?? ''),
      items: items.map((item): ShipmentItemRecord => ({
        id: Number(item.id),
        orderItemId: item.order_item_id == null ? null : Number(item.order_item_id),
        name: String(item.name ?? ''),
        sku: String(item.sku ?? ''),
        specification: String(item.specification ?? ''),
        packCount: Math.max(1, Number(item.pack_count ?? 1)),
        quantity: Math.max(1, Number(item.quantity ?? 1)),
        boxes: Math.max(0, Number(item.boxes ?? 1)),
        remainingAfter: Math.max(0, Number(item.remaining_after ?? 0)),
        remark: String(item.remark ?? ''),
        sortOrder: Number(item.sort_order ?? 0),
      })),
    };
  }

  listOrderShipments(orderId: number): ShipmentRecord[] {
    const rows = this.database
      .prepare(`
        SELECT s.*, ${orderDisplayNoSql('o')} AS order_no, o.customer_name AS order_customer_name, o.recipient_name AS order_recipient_name,
          sb.batch_no,
          COALESCE(NULLIF(c.full_name, ''), c.short_name, '') AS company_name
        FROM shipments s
        JOIN orders o ON o.id = s.order_id
        LEFT JOIN shipment_batches sb ON sb.id = s.batch_id
        LEFT JOIN companies c ON c.id = o.company_id
        WHERE s.order_id = ?
        ORDER BY s.shipped_at DESC, s.id DESC
      `)
      .all(orderId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapShipmentRow(row));
  }

  getShipment(shipmentId: number): ShipmentRecord | undefined {
    const row = this.database
      .prepare(`
        SELECT s.*, ${orderDisplayNoSql('o')} AS order_no, o.customer_name AS order_customer_name, o.recipient_name AS order_recipient_name,
          sb.batch_no,
          COALESCE(NULLIF(c.full_name, ''), c.short_name, '') AS company_name
        FROM shipments s
        JOIN orders o ON o.id = s.order_id
        LEFT JOIN shipment_batches sb ON sb.id = s.batch_id
        LEFT JOIN companies c ON c.id = o.company_id
        WHERE s.id = ?
      `)
      .get(shipmentId) as Record<string, unknown> | undefined;
    return row ? this.mapShipmentRow(row) : undefined;
  }

  listBatchShipments(batchId: number): ShipmentRecord[] {
    const rows = this.database
      .prepare(`
        SELECT s.*, ${orderDisplayNoSql('o')} AS order_no, o.customer_name AS order_customer_name, o.recipient_name AS order_recipient_name,
          sb.batch_no,
          COALESCE(NULLIF(c.full_name, ''), c.short_name, '') AS company_name
        FROM shipments s
        JOIN orders o ON o.id = s.order_id
        LEFT JOIN shipment_batches sb ON sb.id = s.batch_id
        LEFT JOIN companies c ON c.id = o.company_id
        WHERE s.batch_id = ?
        ORDER BY s.id
      `)
      .all(batchId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapShipmentRow(row));
  }

  /** 发货前按当前填写的本次数量生成清单草稿；只读，不写发货记录、不改已发数量。 */
  previewOrderShipment(
    orderId: number,
    entries: Array<{ orderItemId: number; quantity: number }>,
    options: { trackingNo: string; shippedAt: string },
  ): ShipmentRecord | undefined {
    const order = this.database.prepare(`
      SELECT ${orderDisplayNoSql('o')} AS order_no, o.status, o.customer_name, o.recipient_name, o.recipient_info,
        COALESCE(NULLIF(c.full_name, ''), c.short_name, '') AS company_name
      FROM orders o LEFT JOIN companies c ON c.id = o.company_id WHERE o.id = ?
    `).get(orderId) as Record<string, unknown> | undefined;
    if (!order) return undefined;
    const orderNo = String(order.order_no ?? '');
    if (order.status !== 'shipping') throw new Error(`订单 ${orderNo} 当前不是发货中状态，不能打印发货清单`);
    const available = new Map((this.database
      .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
      .all(orderId) as Array<Record<string, unknown>>).map((item) => [Number(item.id), item]));
    const seen = new Set<number>();
    const items: ShipmentItemRecord[] = [];
    for (const entry of entries) {
      if (entry.quantity === 0) continue;
      if (seen.has(entry.orderItemId)) throw new Error(`订单 ${orderNo} 存在重复或无效的产品行`);
      seen.add(entry.orderItemId);
      const item = available.get(entry.orderItemId);
      if (!item) throw new Error(`订单 ${orderNo} 中不存在产品行 ${entry.orderItemId}`);
      const remaining = Math.max(0, Number(item.quantity ?? 0) - Number(item.shipped_quantity ?? 0));
      if (entry.quantity > remaining) throw new Error(`订单 ${orderNo} 的「${String(item.name ?? '')}」最多还能发 ${remaining}`);
      const packCount = Math.max(1, Number(item.pack_count ?? 1));
      items.push({
        id: 0,
        orderItemId: entry.orderItemId,
        name: String(item.name ?? ''),
        sku: String(item.sku ?? ''),
        specification: String(item.specification ?? ''),
        packCount,
        quantity: entry.quantity,
        boxes: Number(item.is_accessory ?? 0) === 1 ? 0 : Math.max(1, Math.ceil(entry.quantity / packCount)),
        remainingAfter: remaining - entry.quantity,
        remark: String(item.remark ?? ''),
        sortOrder: items.length,
      });
    }
    if (!items.length) throw new Error(`订单 ${orderNo} 没有选择发货产品`);
    // 本次把剩余数量全部发完：箱数按合箱后的箱唛张数展示（合并后主单要求箱唛合计=剩余数量）。
    const selectedByItem = new Map(entries.map((entry) => [entry.orderItemId, entry.quantity]));
    const fullShipment = [...available.values()].every((item) => (
      Math.max(0, Number(item.quantity ?? 0) - Number(item.shipped_quantity ?? 0) - Number(selectedByItem.get(Number(item.id)) ?? 0)) === 0
    ));
    if (fullShipment) {
      const previousShipments = Number((this.database.prepare('SELECT COUNT(*) AS count FROM shipments WHERE order_id = ?').get(orderId) as { count?: unknown } | undefined)?.count ?? 0);
      this.alignBoxesToCartonLabels(this.database, orderId, items, previousShipments);
    }
    return {
      id: 0,
      shipmentNo: '',
      orderId,
      orderNo,
      batchId: null,
      batchNo: '',
      trackingNo: options.trackingNo,
      shippedAt: options.shippedAt,
      totalBoxes: items.reduce((sum, item) => sum + item.boxes, 0),
      customerName: String(order.customer_name ?? ''),
      recipientName: String(order.recipient_name ?? ''),
      recipientInfo: String(order.recipient_info ?? ''),
      remark: '',
      companyName: String(order.company_name ?? ''),
      items,
    };
  }

  /** 一次确认多个订单的部分发货；每单一条物流单号、一条发货记录。 */
  confirmPartialShipments(entries: PartialShipmentEntryInput[]): number {
    const unique = [...new Map(entries.map((entry) => [entry.orderId, entry])).values()];
    if (!unique.length) throw new Error('至少选择一个待发货订单');
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const batchNo = `BATCH-${timestamp.replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
      const batchId = lastInsertId(
        database.prepare("INSERT INTO shipment_batches (batch_no, status, created_at) VALUES (?, 'draft', ?)").run(batchNo, timestamp),
      );
      const selectOrder = database.prepare(`
        SELECT o.id, ${orderDisplayNoSql('o')} AS order_no, ${splitChildIndexSql('o')} AS split_child_index,
          o.status, o.logistics_method, o.customer_name, o.recipient_name, o.recipient_info, o.amount_cents,
          o.payment_policy, o.customer_id,
          f.receivable_cents AS finance_receivable_cents, f.received_cents AS finance_received_cents
        FROM orders o LEFT JOIN order_finance f ON f.order_id = COALESCE(o.finance_master_order_id, o.id) WHERE o.id = ?
      `);
      const selectItems = database.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id');
      const insertShipment = database.prepare(`
        INSERT INTO shipments
          (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, batch_id, shipment_no, customer_name, recipient_name)
        VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)
      `);
      const insertShipmentItem = database.prepare(`
        INSERT INTO shipment_items
          (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updateItem = database.prepare(
        'UPDATE order_items SET shipped_quantity = shipped_quantity + ?, updated_at = ? WHERE id = ? AND order_id = ? AND shipped_quantity + ? <= quantity',
      );
      const insertBatchOrder = database.prepare(
        'INSERT INTO shipment_batch_orders (batch_id, order_id, tracking_no, sort_order) VALUES (?, ?, ?, ?)',
      );

      unique.forEach((entry, index) => {
        const order = selectOrder.get(entry.orderId) as Record<string, unknown> | undefined;
        if (!order) throw new Error(`订单不存在：${entry.orderId}`);
        // 新流程在发货中确认；旧的待发货直接确认保留兼容，避免缓存页面整批失败。
        if (order.status !== 'shipping' && order.status !== 'ship_pending') throw new Error(`订单 ${order.order_no} 当前不可发货`);
        this.assertShipmentAllowed(database, order);
        const skipTracking = allowsEmptyTracking(order.logistics_method);
        const trackingNo = skipTracking ? '' : String(entry.trackingNo ?? '').trim();
        if (!trackingNo && !skipTracking) throw new Error(`订单 ${order.order_no} 缺少物流单号`);
        const available = new Map((selectItems.all(entry.orderId) as Array<Record<string, unknown>>).map((item) => [Number(item.id), item]));
        const selected: Array<{ item: Record<string, unknown>; quantity: number; boxes: number; remainingAfter: number }> = [];
        const seen = new Set<number>();
        entry.items.forEach((input) => {
          const orderItemId = Number(input.orderItemId);
          if (!Number.isSafeInteger(orderItemId) || seen.has(orderItemId)) throw new Error(`订单 ${order.order_no} 存在重复或无效的产品行`);
          seen.add(orderItemId);
          const item = available.get(orderItemId);
          if (!item) throw new Error(`订单 ${order.order_no} 中不存在产品行 ${orderItemId}`);
          const ordered = Math.max(0, Number(item.quantity ?? 0));
          const shipped = Math.max(0, Number(item.shipped_quantity ?? 0));
          const remaining = Math.max(0, ordered - shipped);
          const quantity = Math.trunc(Number(input.quantity));
          if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error(`订单 ${order.order_no} 的「${String(item.name ?? '')}」发货数量必须大于 0`);
          if (quantity > remaining) throw new Error(`订单 ${order.order_no} 的「${String(item.name ?? '')}」最多还能发 ${remaining}`);
          const packCount = Math.max(1, Number(item.pack_count ?? 1));
          selected.push({ item, quantity, boxes: Number(item.is_accessory ?? 0) === 1 ? 0 : Math.max(1, Math.ceil(quantity / packCount)), remainingAfter: remaining - quantity });
        });
        if (!selected.length) throw new Error(`订单 ${order.order_no} 没有选择发货产品`);
        const previousShipments = Number((database.prepare('SELECT COUNT(*) AS count FROM shipments WHERE order_id = ?').get(entry.orderId) as { count?: unknown } | undefined)?.count ?? 0);
        // 本次发完剩余全部：箱数按合箱后的箱唛张数对齐（合并重出的箱唛只含剩余数量），避免尾箱合并后仍按逐行装箱数多算。
        const remainingBefore = Number((database.prepare(
          'SELECT COALESCE(SUM(quantity - shipped_quantity), 0) AS remaining FROM order_items WHERE order_id = ?',
        ).get(entry.orderId) as { remaining?: unknown } | undefined)?.remaining ?? 0);
        const selectedQuantity = selected.reduce((sum, item) => sum + item.quantity, 0);
        // 快递渠道确认发货直接完成，不进入发货中：必须一次发完剩余数量。
        if (normalizeLogisticsMethod(order.logistics_method) === 'courier' && remainingBefore - selectedQuantity > 0) {
          throw new Error(`快递订单 ${order.order_no} 确认发货需一次发完剩余数量，不进入发货中`);
        }
        if (remainingBefore - selectedQuantity <= 0) {
          this.alignBoxesToCartonLabels(database, entry.orderId, selected, previousShipments);
        }
        const totalBoxes = selected.reduce((sum, item) => sum + item.boxes, 0);
        const shipmentId = lastInsertId(insertShipment.run(
          entry.orderId,
          trackingNo,
          timestamp,
          totalBoxes,
          String(order.recipient_info ?? ''),
          batchId,
          `${String(order.order_no ?? entry.orderId)}${Number(order.split_child_index ?? 0) > 0 ? `-子单${order.split_child_index}` : ''}-FH${previousShipments + 1}`,
          String(order.customer_name ?? ''),
          String(order.recipient_name ?? ''),
        ));
        selected.forEach((item, itemIndex) => {
          const update = updateItem.run(item.quantity, timestamp, Number(item.item.id), entry.orderId, item.quantity);
          if (Number(update.changes ?? 0) === 0) throw new Error(`订单 ${order.order_no} 的「${String(item.item.name ?? '')}」发货数量超出剩余`);
          insertShipmentItem.run(
            shipmentId,
            Number(item.item.id),
            String(item.item.name ?? ''),
            String(item.item.sku ?? ''),
            String(item.item.specification ?? ''),
            Math.max(1, Number(item.item.pack_count ?? 1)),
            item.quantity,
            item.boxes,
            item.remainingAfter,
            String(item.item.remark ?? ''),
            itemIndex,
            timestamp,
          );
        });
        const remaining = Number((database.prepare(
          'SELECT COUNT(*) AS count FROM order_items WHERE order_id = ? AND shipped_quantity < quantity',
        ).get(entry.orderId) as { count?: unknown } | undefined)?.count ?? 0);
        database.prepare('UPDATE orders SET tracking_no = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(trackingNo, remaining === 0 ? 'shipped' : 'shipping', timestamp, entry.orderId);
        insertBatchOrder.run(batchId, entry.orderId, trackingNo, index);
      });
      database.prepare("UPDATE shipment_batches SET status = 'confirmed', confirmed_at = ? WHERE id = ?").run(timestamp, batchId);
      return batchId;
    });
  }

  voidShipment(shipmentId: number): { orderId: number } | undefined {
    return withTransaction(this.database, (database) => {
      const shipment = database.prepare('SELECT * FROM shipments WHERE id = ?').get(shipmentId) as Record<string, unknown> | undefined;
      if (!shipment) return undefined;
      const trackingNo = String(shipment.tracking_no ?? '');
      const items = database.prepare('SELECT * FROM shipment_items WHERE shipment_id = ?').all(shipmentId) as Array<Record<string, unknown>>;
      for (const item of items) {
        if (item.order_item_id == null) throw new Error('发货明细缺少订单行，不能撤销');
        database.prepare(
          'UPDATE order_items SET shipped_quantity = MAX(0, shipped_quantity - ?), updated_at = ? WHERE id = ? AND order_id = ?',
        ).run(Math.max(0, Number(item.quantity ?? 0)), now(), Number(item.order_item_id), Number(shipment.order_id));
      }
      database.prepare('DELETE FROM shipments WHERE id = ?').run(shipmentId);
      const remaining = Number((database.prepare(
        'SELECT COALESCE(SUM(quantity - shipped_quantity), 0) AS remaining FROM order_items WHERE order_id = ?',
      ).get(Number(shipment.order_id)) as { remaining?: unknown } | undefined)?.remaining ?? 0);
      const latest = database.prepare(
        'SELECT tracking_no FROM shipments WHERE order_id = ? ORDER BY shipped_at DESC, id DESC LIMIT 1',
      ).get(Number(shipment.order_id)) as { tracking_no?: unknown } | undefined;
      // 撤销后只要还有未发数量，就退回发货中继续处理；不再回到待发货。
      const nextStatus = remaining === 0 ? 'shipped' : 'shipping';
      database.prepare('UPDATE orders SET tracking_no = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(String(latest?.tracking_no ?? ''), nextStatus, now(), Number(shipment.order_id));
      // 撤销发货改变了这个包裹的件数占比（乃至成员），相关订单的物流分摊要重算。
      const affected = new Set<number>([Number(shipment.order_id), ...this.logisticsFeeOrderIds(database, trackingNo)]);
      this.recalculateLogisticsCosts(database, [...affected]);
      return { orderId: Number(shipment.order_id) };
    });
  }

  /** 财务「物流费用」列表：按物流单号（包裹）聚合发货记录，合并发货的多张订单归到同一行。 */
  listLogisticsFeeGroups(filters: { dateFrom?: string; dateTo?: string; q?: string; page?: number; pageSize?: number } = {}) {
    const rawPage = Math.trunc(Number(filters.page ?? 1));
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const rawPageSize = Math.trunc(Number(filters.pageSize ?? 50));
    const pageSize = Number.isFinite(rawPageSize) ? Math.min(200, Math.max(1, rawPageSize)) : 50;

    const values: SqlValue[] = [];
    // 快递/平台物流月结，不进入「物流费用」待录列表。
    const conditions = ["TRIM(s.tracking_no) <> ''", "COALESCE(o.logistics_method, 'offline') = 'offline'"];
    if (filters.dateFrom) {
      conditions.push("date(s.shipped_at, '+8 hours') >= ?");
      values.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      conditions.push("date(s.shipped_at, '+8 hours') <= ?");
      values.push(filters.dateTo);
    }
    const rows = this.database
      .prepare(
        `SELECT TRIM(s.tracking_no) AS tracking_no, s.order_id AS order_id,
          ${orderDisplayNoSql('o')} AS order_no,
          o.customer_name AS customer_name,
          COALESCE(NULLIF(s.recipient_name, ''), o.recipient_name, '') AS recipient_name,
          COALESCE(NULLIF(s.recipient_info, ''), o.recipient_info, '') AS recipient_info,
          MAX(s.shipped_at) AS shipped_at,
          SUM(s.total_boxes) AS boxes,
          SUM((SELECT COALESCE(SUM(si.quantity), COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = s.order_id), 0)) FROM shipment_items si WHERE si.shipment_id = s.id)) AS quantity
         FROM shipments s JOIN orders o ON o.id = s.order_id
         WHERE ${conditions.join(' AND ')}
         GROUP BY TRIM(s.tracking_no), s.order_id
         ORDER BY shipped_at DESC, TRIM(s.tracking_no), s.order_id`,
      )
      .all(...values) as Array<Record<string, unknown>>;

    const fees = new Map<string, { feeCents: number; note: string; updatedAt: string }>();
    (this.database.prepare('SELECT tracking_no, fee_cents, note, updated_at FROM logistics_fees').all() as Array<Record<string, unknown>>)
      .forEach((row) => fees.set(String(row.tracking_no), {
        feeCents: Number(row.fee_cents ?? 0),
        note: String(row.note ?? ''),
        updatedAt: String(row.updated_at ?? ''),
      }));

    const grouped = new Map<string, {
      trackingNo: string;
      shippedAt: string;
      recipientName: string;
      recipientInfo: string;
      feeCents: number | null;
      note: string;
      totalQuantity: number;
      shippedBoxes: number;
      orders: Array<{ orderId: number; orderNo: string; customerName: string; recipientName: string; quantity: number; allocatedCents: number | null }>;
    }>();
    for (const row of rows) {
      const trackingNo = String(row.tracking_no ?? '');
      let group = grouped.get(trackingNo);
      if (!group) {
        const fee = fees.get(trackingNo);
        group = {
          trackingNo,
          shippedAt: String(row.shipped_at ?? ''),
          recipientName: String(row.recipient_name ?? ''),
          recipientInfo: String(row.recipient_info ?? ''),
          feeCents: fee ? fee.feeCents : null,
          note: fee?.note ?? '',
          totalQuantity: 0,
          shippedBoxes: 0,
          orders: [],
        };
        grouped.set(trackingNo, group);
      }
      if (String(row.shipped_at ?? '') > group.shippedAt) group.shippedAt = String(row.shipped_at ?? '');
      if (!group.recipientName && String(row.recipient_name ?? '')) group.recipientName = String(row.recipient_name);
      if (!group.recipientInfo && String(row.recipient_info ?? '')) group.recipientInfo = String(row.recipient_info ?? '');
      const quantity = Math.max(0, Number(row.quantity ?? 0));
      group.totalQuantity += quantity;
      group.shippedBoxes += Math.max(0, Number(row.boxes ?? 0));
      group.orders.push({
        orderId: Number(row.order_id ?? 0),
        orderNo: String(row.order_no ?? ''),
        customerName: String(row.customer_name ?? ''),
        recipientName: String(row.recipient_name ?? ''),
        quantity,
        allocatedCents: null,
      });
    }

    const groups = [...grouped.values()];
    for (const group of groups) {
      if (group.feeCents == null) continue;
      const allocations = allocateFeeCents(group.feeCents, group.orders.map((order) => ({ key: order.orderId, quantity: order.quantity })));
      group.orders.forEach((order) => { order.allocatedCents = allocations.get(order.orderId) ?? 0; });
    }

    const needle = filters.q?.trim().toLowerCase();
    const matched = needle
      ? groups.filter((group) => group.trackingNo.toLowerCase().includes(needle)
        || group.recipientName.toLowerCase().includes(needle)
        || group.orders.some((order) => order.orderNo.toLowerCase().includes(needle) || order.customerName.toLowerCase().includes(needle)))
      : groups;
    matched.sort((a, b) => (a.shippedAt === b.shippedAt ? a.trackingNo.localeCompare(b.trackingNo) : (a.shippedAt < b.shippedAt ? 1 : -1)));
    return {
      groups: matched.slice((page - 1) * pageSize, page * pageSize),
      total: matched.length,
      page,
      pageSize,
    };
  }

  /** 保存某个包裹的物流费，并按本次发货件数分摊写回各订单物流成本。 */
  saveLogisticsFee(trackingNo: string, feeCents: number, note = '') {
    const trimmed = trackingNo.trim();
    if (!trimmed) throw new Error('物流单号不能为空');
    if (!Number.isSafeInteger(feeCents) || feeCents < 0) throw new Error('物流费用必须是非负整数分');
    return withTransaction(this.database, (database) => {
      const exists = database.prepare('SELECT 1 AS found FROM shipments WHERE TRIM(tracking_no) = ? LIMIT 1').get(trimmed);
      if (!exists) throw new Error('该物流单号没有发货记录');
      const timestamp = now();
      database
        .prepare(
          `INSERT INTO logistics_fees (tracking_no, fee_cents, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(tracking_no) DO UPDATE SET fee_cents = excluded.fee_cents, note = excluded.note, updated_at = excluded.updated_at`,
        )
        .run(trimmed, feeCents, note.trim(), timestamp, timestamp);
      this.recalculateLogisticsCosts(database, this.logisticsFeeOrderIds(database, trimmed));
      return { trackingNo: trimmed, feeCents, note: note.trim() };
    });
  }

  /** 清空某个包裹的物流费；相关订单的分摊一并归零。 */
  deleteLogisticsFee(trackingNo: string): boolean {
    const trimmed = trackingNo.trim();
    if (!trimmed) return false;
    return withTransaction(this.database, (database) => {
      const deleted = database.prepare('DELETE FROM logistics_fees WHERE tracking_no = ?').run(trimmed);
      if (Number(deleted.changes ?? 0) === 0) return false;
      this.recalculateLogisticsCosts(database, this.logisticsFeeOrderIds(database, trimmed));
      return true;
    });
  }

  private logisticsFeeOrderIds(database: DatabaseSync, trackingNo: string): number[] {
    return (database.prepare(
      `SELECT DISTINCT s.order_id AS order_id FROM shipments s JOIN orders o ON o.id = s.order_id
       WHERE TRIM(s.tracking_no) = ? AND COALESCE(o.logistics_method, 'offline') = 'offline'`,
    ).all(trackingNo) as Array<Record<string, unknown>>)
      .map((row) => Number(row.order_id ?? 0))
      .filter((id) => id > 0);
  }

  /** 订单物流成本 = 它在各包裹里的分摊之和；没有录过费用的包裹按 0 计。 */
  private recalculateLogisticsCosts(database: DatabaseSync, orderIds: number[]): void {
    if (!orderIds.length) return;
    const timestamp = now();
    const selectGroups = database.prepare(
      `SELECT TRIM(s.tracking_no) AS tracking_no
       FROM shipments s WHERE s.order_id = ? GROUP BY TRIM(s.tracking_no)`,
    );
    const selectMembers = database.prepare(
      `SELECT s.order_id AS order_id,
        COALESCE(SUM(si.quantity), COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = s.order_id), 0)) AS quantity
       FROM shipments s JOIN orders o ON o.id = s.order_id
       LEFT JOIN shipment_items si ON si.shipment_id = s.id
       WHERE TRIM(s.tracking_no) = ? AND COALESCE(o.logistics_method, 'offline') = 'offline'
       GROUP BY s.order_id`,
    );
    const selectFee = database.prepare('SELECT fee_cents FROM logistics_fees WHERE tracking_no = ?');
    const updateOrder = database.prepare('UPDATE orders SET logistics_cost_cents = ?, updated_at = ? WHERE id = ?');
    const selectMethod = database.prepare('SELECT logistics_method FROM orders WHERE id = ?');
    for (const orderId of orderIds) {
      const method = normalizeLogisticsMethod((selectMethod.get(orderId) as { logistics_method?: unknown } | undefined)?.logistics_method);
      if (!needsLogisticsFee(method)) {
        // 快递/平台物流月结：不参与包裹分摊，单票物流费固定为 0。
        updateOrder.run(0, timestamp, orderId);
        continue;
      }
      let total = 0;
      for (const group of selectGroups.all(orderId) as Array<Record<string, unknown>>) {
        const trackingNo = String(group.tracking_no ?? '');
        const fee = selectFee.get(trackingNo) as { fee_cents?: unknown } | undefined;
        if (!fee) continue;
        const members = (selectMembers.all(trackingNo) as Array<Record<string, unknown>>)
          .map((row) => ({ key: Number(row.order_id ?? 0), quantity: Math.max(0, Number(row.quantity ?? 0)) }));
        total += allocateFeeCents(Number(fee.fee_cents ?? 0), members).get(orderId) ?? 0;
      }
      updateOrder.run(total, timestamp, orderId);
    }
  }

  getShipmentBatchText(batchId: number): string {
    const rows = this.database
      .prepare(
        `SELECT COALESCE((SELECT MAX(cl.total_boxes) FROM carton_labels cl WHERE cl.order_id = o.id), 0) AS total_boxes,
          o.recipient_info FROM shipment_batch_orders sbo JOIN orders o ON o.id = sbo.order_id
         WHERE sbo.batch_id = ? ORDER BY sbo.sort_order`,
      )
      .all(batchId);
    return rows.map((row) => `${Math.max(1, Number(row.total_boxes))}箱 ${String(row.recipient_info ?? '')}`.trimEnd()).join('\n');
  }
}

export { DatabaseRepositories as Repositories };

export function createRepositories(database: DatabaseSync): DatabaseRepositories {
  return new DatabaseRepositories(database);
}

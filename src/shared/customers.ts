export type CustomerProductCompletionStatus = 'incomplete' | 'complete';
/** remark：备注弹窗里的图片，单独存放，不计入附件数量、不复制进订单快照。 */
export type CustomerProductAttachmentCategory = 'label' | 'instruction' | 'packaging' | 'other' | 'remark';

import type { PaymentPolicy } from './payment-policy.js';
import type { ProductComponent, ProductComponentInput } from './product-components.js';

/** 客户常用收件地址：一个客户可保存多条，下单时直接选。 */
export interface CustomerAddress {
  id: number;
  label: string;
  addressText: string;
  isDefault: boolean;
}

export interface CustomerAddressInput {
  id?: number | null;
  label?: string;
  addressText?: string;
  isDefault?: boolean;
}

export interface Customer {
  id: number;
  name: string;
  contactName: string;
  contactPhone: string;
  shippingInfo: string;
  /** 收件地址列表；shippingInfo 保留为默认地址的镜像，兼容老逻辑。 */
  addresses: CustomerAddress[];
  invoiceTitle: string;
  taxNo: string;
  /** 付款方式：先款后货 / 发货前付清 / 账期。 */
  paymentPolicy: PaymentPolicy;
  /** 先款后货的定金比例（%），0 表示收全款才能发布。 */
  depositPercent: number;
  /** 账期天数，账期客户必填。 */
  creditDays: number;
  /** 账期额度（分），0 表示不限额。 */
  creditLimitCents: number;
  isActive: boolean;
  productCount: number;
  incompleteProductCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerSaveInput {
  name: string;
  contactName: string;
  contactPhone: string;
  shippingInfo: string;
  /** 收件地址列表；传 undefined 表示不改动现有地址。 */
  addresses?: CustomerAddressInput[];
  invoiceTitle: string;
  taxNo: string;
  paymentPolicy?: PaymentPolicy;
  depositPercent?: number;
  creditDays?: number;
  creditLimitCents?: number;
  confirmDuplicateName?: boolean;
}

export interface CustomerProduct {
  id: number;
  customerId: number;
  systemProductId: number | null;
  name: string;
  supplierProductName: string;
  /** 系统产品档案里的供应商名称；临时添加的客户产品为空。 */
  supplier?: string;
  specification: string;
  sku: string;
  packCount: number | null;
  latestQuoteCents: number | null;
  finalPriceCents: number | null;
  /** 最终价格口径：inc 含税 / exc 不含税 / null 未标记；只做标记，不改数字。 */
  finalPriceIncludesTax?: CustomerProductTaxMode | null;
  /** 机头/基础成本；历史数据沿用 cost_price_cents。 */
  costPriceCents: number | null;
  batteryCostCents: number | null;
  /** 单台机器搭载的电池数量（两电一充为 2）；电池成本按单节填写，计算时乘以该数量。 */
  batteryCount: number;
  chargerCostCents: number | null;
  packagingCostCents: number | null;
  accessoryCostCents: number | null;
  otherCostCents: number | null;
  costConfirmed: boolean;
  freightPerBoxCents: number | null;
  /** 备注：只给自己看的内部信息（含税运、单价话术等），永远不会印到箱唛上。 */
  remark: string;
  /** 产品备注：要印在箱面上的作业指令（贴条码箱唛、机器套气泡袋等），开单时带到订单行并出现在箱唛上。 */
  labelRequirement: string;
  /** 随主机配件：电池/充电器等配件随主机销售，不单独打箱唛、不占箱号。 */
  isAccessory: boolean;
  /** 是否需贴标：标贴贴在机器上，PDF 为打印店原始文件（存客户产品上）。 */
  stickerEnabled: boolean;
  stickerFileRelativePath: string | null;
  /** 每张标贴上的小标数量（可贴台数）。 */
  stickerPerSheet: number;
  /** 标贴库存剩余可贴数量（入库 − 消耗 + 手动调整）。 */
  stickerRemaining: number;
  packaging: CustomerProductPackaging[];
  attachments: CustomerProductAttachment[];
  /** 客户产品自己的套装组成（未设置时下单展开会回退到所关联系统产品的组成）。 */
  components?: ProductComponent[];
  /** 下单展开套装时实际使用的组成：自有组成为空时回退关联系统产品的组成。 */
  effectiveComponents?: ProductComponent[];
  completionStatus: CustomerProductCompletionStatus;
  sourceQuotationId: number | null;
  imageRelativePath: string | null;
  /** 图片是否为本产品自有：false 表示当前显示的是系统产品首图（只借用、删除不影响系统图）。 */
  imageOwned: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerProductSaveInput {
  systemProductId?: number | null;
  name: string;
  /** 报给供应商的产品名称；留空时备货表回退使用系统产品名。 */
  supplierProductName?: string;
  specification: string;
  sku: string;
  packCount: number | null;
  finalPriceCents: number | null;
  /** 最终价格口径：inc 含税 / exc 不含税 / null 清除；不传表示保持原值。 */
  finalPriceIncludesTax?: CustomerProductTaxMode | null;
  costPriceCents?: number | null;
  batteryCostCents?: number | null;
  /** 电池数量（默认 1）；电池成本按单节填写。 */
  batteryCount?: number;
  chargerCostCents?: number | null;
  packagingCostCents?: number | null;
  accessoryCostCents?: number | null;
  otherCostCents?: number | null;
  costConfirmed?: boolean;
  freightPerBoxCents?: number | null;
  remark?: string;
  labelRequirement?: string;
  /** 随主机配件：不单独打箱唛；不传表示保持原值。 */
  isAccessory?: boolean;
  stickerEnabled?: boolean;
  stickerPerSheet?: number;
  packaging?: CustomerProductPackaging[];
  imageRelativePath?: string | null;
  /** 套装组成清单：传了就覆盖客户产品的组成，没传保持原样。 */
  components?: ProductComponentInput[];
}

/** 批量新建客户产品：清单中每行是一个独立产品（品名必填，规格、SKU 可逐行填写），其余资料与包装为共享信息。 */
export interface CustomerProductBatchItemInput {
  name: string;
  specification?: string;
  sku?: string;
}

export interface CustomerProductBatchSaveInput {
  items: CustomerProductBatchItemInput[];
  packCount: number | null;
  finalPriceCents: number | null;
  finalPriceIncludesTax?: CustomerProductTaxMode | null;
  costPriceCents?: number | null;
  freightPerBoxCents?: number | null;
  remark?: string;
  labelRequirement?: string;
  /** 随主机配件：本批产品都不单独打箱唛。 */
  isAccessory?: boolean;
  stickerEnabled?: boolean;
  stickerPerSheet?: number;
  packaging?: CustomerProductPackaging[];
}

/** 最终价格口径：只标记，不做含税/不含税数字换算。 */
export type CustomerProductTaxMode = 'inc' | 'exc';

export function normalizeCustomerProductTaxMode(value: unknown): CustomerProductTaxMode | null {
  return value === 'inc' || value === 'exc' ? value : null;
}

export interface CustomerProductAttachment {
  id: number;
  customerProductId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  url: string;
  category: CustomerProductAttachmentCategory;
}

export interface CustomerProductPackaging {
  id?: string | number;
  name: string;
  innerSize: string;
  innerWeight: number;
  outerSize: string;
  outerWeight: number;
  packCount: number;
}

export interface CustomerProductCompletenessInput {
  sku: string;
  packCount: number | null;
  finalPriceCents: number | null;
}

export interface CustomerProductListFilters {
  search?: string;
  status?: CustomerProductCompletionStatus | 'all';
}

export type QuotationCustomerProductSyncAction = 'create' | 'update' | 'unchanged';

export interface QuotationCustomerProductSyncPreviewItem {
  quotationItemId: number;
  customerProductId: number | null;
  imageRelativePath: string | null;
  name: string;
  specification: string;
  unitPriceCents: number;
  action: QuotationCustomerProductSyncAction;
  selected: boolean;
}

export interface QuotationCustomerProductSyncPreview {
  quotationId: number;
  customerId: number;
  items: QuotationCustomerProductSyncPreviewItem[];
}

export type QuotationCustomerProductSyncItemStatus =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'failed';

export interface QuotationCustomerProductSyncResultItem {
  quotationItemId: number;
  customerProductId: number | null;
  status: QuotationCustomerProductSyncItemStatus;
  error: string | null;
}

export interface QuotationCustomerProductSyncResult {
  quotationId: number;
  customerId: number;
  syncedAt: string;
  summary: {
    created: number;
    updated: number;
    unchanged: number;
    failed: number;
  };
  items: QuotationCustomerProductSyncResultItem[];
}

export function getCustomerProductCompletionStatus(
  input: CustomerProductCompletenessInput,
): CustomerProductCompletionStatus {
  return input.sku.trim()
    && Number.isSafeInteger(input.packCount)
    && Number(input.packCount) > 0
    && Number.isSafeInteger(input.finalPriceCents)
    && Number(input.finalPriceCents) >= 0
    ? 'complete'
    : 'incomplete';
}

/** 客户产品标准单件成本合计；未核对返回 null，空成本按 0。电池成本按单节 × 电池数量。 */
export function customerProductStandardCostCents(product: Pick<CustomerProduct,
  'costPriceCents' | 'batteryCostCents' | 'batteryCount' | 'chargerCostCents' | 'packagingCostCents' |
  'accessoryCostCents' | 'otherCostCents' | 'costConfirmed'
>): number | null {
  if (!product.costConfirmed) return null;
  const batteryCount = Math.max(0, Math.trunc(Number(product.batteryCount) || 0));
  return [
    product.costPriceCents,
    (product.batteryCostCents ?? 0) * batteryCount,
    product.chargerCostCents,
    product.packagingCostCents,
    product.accessoryCostCents,
    product.otherCostCents,
  ].reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

/**
 * 箱唛上要印的文字：只取「产品备注」。
 * 备注是内部信息（含税运、开票、规格说明等），任何情况下都不上箱唛；
 * 历史「要求为空回退备注」的兼容分支已下线（备注被误印到箱唛）。
 */
export function cartonLabelRequirement(value: { labelRequirement?: string | null; remark?: string | null }): string {
  return value.labelRequirement?.trim() || '';
}

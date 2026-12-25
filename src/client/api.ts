import type { AnyOrderStatus, OrderChannel, OrderStatus } from '../shared/domain';
import type { WorkbenchEnvironment } from '../shared/environment';
import { calculateOrderAmountCents } from '../shared/order-prices';
import { normalizeProductImageCategory } from '../shared/product-image-categories';
import type { CatalogDensity } from '../shared/product-catalog';
import type { AccessoryPrice } from '../shared/accessory-prices';
import { normalizeBatteryVoltage } from '../shared/battery-voltage';
import type { BatteryPriceMatrix } from '../shared/battery-prices';
import type { PricePlanItemInput } from '../shared/price-calculator';
import { normalizeProductStatus } from '../shared/product-status';
import { pricingSettingsCache } from './pricing-settings-cache';
import type { ProductComponent, ProductComponentInput } from '../shared/product-components';
import type { PricePlanParams } from '../shared/price-calculator';
import { mapStoredPurchaseQuotes, type ProductPurchaseQuote } from '../shared/product-purchase-quotes';
import type { PackagingPreset } from '../shared/packaging-presets';
import type { ProductOptionPresets } from '../shared/product-options';
import type {
  StockConfirmation,
  StockConfirmationInput,
  StockConfirmationResult,
  StockItemConfirmInput,
  StockPreparation,
  StockRenameInput,
  StockSupplierAssignInput,
  StockSupplierAssignResult,
  StockSupplierClearInput,
  StockSupplierClearResult,
} from '../shared/stock';
import type { AuditLogFilters, AuditLogListResult } from '../shared/audit';
import type {
  DocumentVersionDetail,
  DocumentVersionSummary,
  DocumentVersionType,
} from '../shared/document-versions';
import type { PartialShipmentEntryInput, ShipmentRecord } from '../shared/shipping';
import type { PlatformLogisticsCompany, PlatformShipmentPushResult } from '../shared/platform-orders';
import type { LibraryCategory, LibrarySort } from '../shared/library';
import type {
  Customer,
  CustomerAddress,
  CustomerProduct as SharedCustomerProduct,
  CustomerProductAttachment,
  CustomerProductBatchSaveInput,
  CustomerProductListFilters,
  CustomerProductPackaging,
  CustomerProductSaveInput,
  CustomerSaveInput,
  QuotationCustomerProductSyncPreview,
  QuotationCustomerProductSyncResult,
} from '../shared/customers';
import type {
  CompanySnapshot,
  DocumentCustomerSuggestion,
  PaymentStatus,
  QuotationDetail,
  QuotationSaveInput,
  QuotationStatus,
  QuotationSummary,
  SalesDocumentDetail,
  SalesDocumentSaveInput,
  SalesDocumentStatus,
  SalesDocumentSummary,
  SalesReceipt,
  SalesReceiptFile,
  SalesReceiptInput,
} from '../shared/documents';
import type {
  FinanceInvoice,
  FinanceInvoiceFile,
  FinanceListFilters,
  FinanceListResult,
  FinanceOrderLookupRow,
  FinanceProofListFilters,
  FinanceProofListRow,
  FinanceReceipt,
  FinanceRefund,
  OrderFinanceSummary,
  PayeeBreakdownResult,
  PaymentProofRecord,
} from '../shared/finance';
import type {
  Company,
  CompanyAttachment,
  CompanyReceiptBreakdownRow,
  CompanySaveInput,
  CompanyStatsRow,
} from '../shared/companies';
import type { CustomerProduct as LegacyCustomerProduct, OrderDraft, OrderItemDraft, PackagingOption } from './components/OrderForm';
import type { ProductRecord } from './components/ProductEditor';
import type { ProductAttachmentCategory, ProductVideo } from './components/ProductEditor';

export interface ApiErrorShape {
  code: string;
  message: string;
  field?: string;
}

export interface ApiOrderPackaging {
  id: number;
  name: string;
  innerSize?: string;
  innerWeight?: number;
  outerSize?: string;
  outerLength?: number;
  outerWidth?: number;
  outerHeight?: number;
  outerWeight?: number;
  packCount: number;
  sortOrder?: number;
}

export interface ApiOrderItemDetail {
  id: number;
  order_id?: number;
  customer_product_id?: number | null;
  name: string;
  sku: string;
  specification: string;
  quantity: number;
  pack_count: number;
  shipped_quantity?: number;
  unit_price_cents?: number;
  amount_cents?: number;
  machine_cost_cents?: number | null;
  battery_cost_cents?: number | null;
  battery_count?: number;
  charger_cost_cents?: number | null;
  packaging_cost_cents?: number | null;
  accessory_cost_cents?: number | null;
  other_cost_cents?: number | null;
  cost_confirmed?: number;
  remark?: string;
  packaging?: ApiOrderPackaging[];
}

export interface ApiOrderPaymentProof {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  note: string;
  createdAt: string;
  url: string;
}

export interface ApiOrderRow {
  id: number;
  order_no: string;
  ordered_at: string;
  channel?: string;
  platform?: string;
  platform_order_no?: string;
  platform_status?: string;
  customer_id?: number | null;
  customer_name?: string;
  customer_contact_name?: string;
  customer_contact_phone?: string;
  customer_shipping_info?: string;
  recipient_name: string;
  recipient_info: string;
  amount: number;
  amount_cents?: number;
  shipping_cents?: number;
  logistics_cost_cents?: number | null;
  label_cost_cents?: number | null;
  other_cost_cents?: number | null;
  other_cost_note?: string;
  cost_confirmed?: number;
  tracking_no: string;
  split_from_order_id?: number | null;
  merged_into_order_id?: number | null;
  finance_master_order_id?: number | null;
  split_from_order_no?: string | null;
  merged_into_order_no?: string | null;
  finance_master_order_no?: string | null;
  split_child_count?: number;
  split_child_index?: number;
  payment_note?: string;
  order_detail?: string;
  remark?: string;
  created_at?: string;
  updated_at?: string;
  /** 含 draft（草稿）在内的全部订单状态。 */
  status: AnyOrderStatus;
  /** 快速单标记：1 表示线上零散订单直接记已发货。 */
  quick_order?: number;
  /** 快速单成本明细 JSON。 */
  quick_cost_json?: string;
  /** 收款/开票公司；历史订单可能为空 */
  company_id?: number | null;
  company_name?: string;
  label_printed_at?: string | null;
  total_boxes: number;
  total_quantity: number;
}

export interface ApiSplitChild {
  id: number;
  order_no: string;
  split_child_index?: number;
  status: AnyOrderStatus;
  amount_cents: number;
  item_count: number;
  total_quantity: number;
  created_at: string;
}

export interface ApiOrderDetail extends ApiOrderRow {
  splitChildren?: ApiSplitChild[];
  payment_note: string;
  remark: string;
  items: ApiOrderItemDetail[];
  itemImages?: Record<number, Array<{ url: string; name: string; mimeType: string }>>;
  labels: Array<Record<string, unknown>>;
  paymentProofs: ApiOrderPaymentProof[];
  contracts: ApiOrderContract[];
  orderDetail?: string;
  order_detail?: string;
  orderDetailImages?: ApiOrderDetailImage[];
}


export interface ApiOrderContract {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  url: string;
}

export interface ApiOrderDetailImage {
  id: number;
  orderId: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  url: string;
}

export interface ListResponse<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ProductApiRecord {
  id: number;
  name: string;
  sku: string;
  specification: string;
  parameters?: string;
  category?: string;
  purchase_price?: number | null;
  supplier?: string;
  colors?: string[];
  batteryPlugs?: string[];
  batteryVoltage?: string;
  battery_voltage?: string;
  packaging?: Array<Record<string, unknown>>;
  purchaseQuotes?: unknown[];
  accessoryPrices?: unknown[];
  accessoryPricesCustomized?: boolean;
  remark?: string;
  accessories?: string;
  images?: Array<Record<string, unknown>>;
  videos?: Array<Record<string, unknown>>;
  attachments?: Array<Record<string, unknown>>;
  status?: string;
  components?: ProductComponent[];
  createdAt?: string;
  updatedAt?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ProductAttachmentApiRecord {
  id: number;
  productId?: number;
  category: string;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt?: string;
  url?: string;
}

export interface ProductImageApiRecord {
  id: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  category?: string;
  note?: string;
  createdAt?: string;
}

function toError(payload: unknown, fallback: string, status: number): ApiErrorShape {
  if (payload && typeof payload === 'object') {
    const candidate = payload as Record<string, unknown>;
    const error = candidate.error && typeof candidate.error === 'object' ? candidate.error as Record<string, unknown> : candidate;
    if (typeof error.message === 'string') return { code: String(error.code ?? `HTTP_${status}`), message: error.message, field: typeof error.field === 'string' ? error.field : undefined };
    if (typeof candidate.message === 'string') return { code: `HTTP_${status}`, message: candidate.message };
  }
  return { code: `HTTP_${status}`, message: fallback };
}

// 访问密码/账号会话失效时由服务端返回 401/AUTH_REQUIRED；这里广播全局事件，
// AuthGate 监听后切换到登录界面。事件名导出以便测试与订阅方复用。
export const AUTH_REQUIRED_EVENT = 'workbench:auth-required';

function notifyAuthRequired(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
}

/**
 * 所有请求都带超时：手机端走的隧道链路会静默断流，请求发出后可能永远不返回（服务器日志里
 * 只有请求头、请求体一个字节都没有的上传，以及同样挂死的图片 GET 都是这个）。
 * fetch 不 abort 就一直占着 WebView 每域 6 个连接名额，后续请求全部排队，表现就是「点了没反应」。
 */
const REQUEST_TIMEOUT_MS = 30_000;
// 整本图册要在无头浏览器里排几十页并内联上百张主图，30 秒的常规下载超时不够用。
const PRODUCT_CATALOG_TIMEOUT_MS = 180_000;
const UPLOAD_TIMEOUT_MS = 100_000;
export const NETWORK_TIMEOUT_MESSAGE = '网络超时：请求没有回音，请检查手机网络后重试';

async function timedFetch<T>(
  path: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const controller = new AbortController();
  // 计时要覆盖到响应体读完为止：链路也可能在响应头之后断掉。
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, { ...init, headers, signal: controller.signal });
    return await consume(response);
  } catch (error) {
    if (controller.signal.aborted) throw { code: 'NETWORK_TIMEOUT', message: NETWORK_TIMEOUT_MESSAGE } satisfies ApiErrorShape;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const timeoutMs = init.body instanceof FormData ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  return timedFetch(path, init, timeoutMs, async (response) => {
    if (!response.ok) {
      const text = await response.text();
      let payload: unknown = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
      throw toError(payload, response.statusText || '请求失败', response.status);
    }
    const text = await response.text();
    let payload: unknown = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
    if (payload && typeof payload === 'object' && 'ok' in payload) {
      const envelope = payload as { ok?: boolean; data?: T; error?: unknown };
      if (envelope.ok === false) {
        const error = toError(payload, '请求失败', response.status);
        if (error.code === 'AUTH_REQUIRED') notifyAuthRequired();
        throw error;
      }
      return envelope.data as T;
    }
    return payload as T;
  });
}

/** 客户端失败回报（如 App 内保存到相册失败）：写进服务端日志，线上排查不用再靠猜。 */
export async function reportClientDiagnostic(input: { kind: string; stage: string; message: string }): Promise<void> {
  await request('/api/client-diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

/**
 * XHR 版上传：只有 XMLHttpRequest 能在上传过程中拿到字节进度（fetch 没有），
 * 产品图库的逐张进度条靠它。错误映射与 request() 保持一致。
 *
 * stallMs：断流检测 —— 连续这么久收不到任何上传进度就中止。大文件（视频）不能用
 * 固定总超时一刀切：传 200MB 本身就要好几分钟，真正要防的是"卡住不动"。
 */
function xhrUpload<T>(
  path: string,
  form: FormData,
  options: { onProgress?: (percent: number | undefined) => void; timeoutMs?: number; stallMs?: number } = {},
): Promise<T> {
  const { onProgress, timeoutMs = UPLOAD_TIMEOUT_MS, stallMs = 0 } = options;
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.timeout = timeoutMs;
    let stalled = false;
    let stallTimer: number | undefined;
    const clearStall = () => {
      if (stallTimer !== undefined) { clearTimeout(stallTimer); stallTimer = undefined; }
    };
    const armStall = () => {
      if (!stallMs) return;
      clearStall();
      stallTimer = window.setTimeout(() => {
        stalled = true;
        try { xhr.abort(); } catch { /* 已经结束时忽略 */ }
      }, stallMs);
    };
    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        armStall();
        // 总大小未知时给 undefined：界面画流动条，不假装 0%。
        onProgress(event.lengthComputable && event.total > 0 ? Math.round((event.loaded / event.total) * 100) : undefined);
      };
    }
    // 整个请求体已经发出：后面的等待交给总超时，不再按"没有进度"判死。
    xhr.upload.onload = () => clearStall();
    xhr.onload = () => {
      clearStall();
      let payload: unknown = null;
      try { payload = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { payload = xhr.responseText; }
      if (xhr.status < 200 || xhr.status >= 300) {
        const error = toError(payload, xhr.statusText || '请求失败', xhr.status);
        if (error.code === 'AUTH_REQUIRED') notifyAuthRequired();
        reject(error);
        return;
      }
      if (payload && typeof payload === 'object' && 'ok' in payload) {
        const envelope = payload as { ok?: boolean; data?: T };
        if (envelope.ok === false) {
          const error = toError(payload, '请求失败', xhr.status);
          if (error.code === 'AUTH_REQUIRED') notifyAuthRequired();
          reject(error);
          return;
        }
        resolve(envelope.data as T);
        return;
      }
      resolve(payload as T);
    };
    xhr.onerror = () => { clearStall(); reject({ code: 'NETWORK_ERROR', message: '网络异常，上传失败，请重试' } satisfies ApiErrorShape); };
    xhr.ontimeout = () => { clearStall(); reject({ code: 'NETWORK_TIMEOUT', message: NETWORK_TIMEOUT_MESSAGE } satisfies ApiErrorShape); };
    xhr.onabort = () => {
      clearStall();
      if (stalled) reject({ code: 'NETWORK_TIMEOUT', message: NETWORK_TIMEOUT_MESSAGE } satisfies ApiErrorShape);
      else reject({ code: 'NETWORK_ABORTED', message: '上传已取消' } satisfies ApiErrorShape);
    };
    armStall();
    xhr.send(form);
  });
}

export async function requestBlob(path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Blob> {
  return timedFetch(path, init, timeoutMs, async (response) => {
    if (!response.ok) {
      const text = await response.text();
      let payload: unknown = text;
      try { payload = text ? JSON.parse(text) : null; } catch { /* Keep the response text for a useful fallback error. */ }
      const error = toError(payload, response.statusText || '下载失败', response.status);
      if (error.code === 'AUTH_REQUIRED') notifyAuthRequired();
      throw error;
    }
    return response.blob();
  });
}

function asPackaging(row: Record<string, unknown> | undefined): PackagingOption {
  const oldLength = String(row?.outerLength ?? row?.outer_length ?? '');
  const oldWidth = String(row?.outerWidth ?? row?.outer_width ?? '');
  const oldHeight = String(row?.outerHeight ?? row?.outer_height ?? '');
  const legacyOuterSize = [oldLength, oldWidth, oldHeight].every(Boolean) ? `${oldLength}×${oldWidth}×${oldHeight}` : '';
  const rawImages = typeof row?.images === 'string'
    ? (() => { try { return JSON.parse(row.images) as unknown; } catch { return []; } })()
    : row?.images;
  return {
    id: String(row?.id ?? `pack-${Date.now()}-${Math.random().toString(16).slice(2)}`),
    name: String(row?.name ?? '标准包装'),
    innerSize: String(row?.innerSize ?? row?.inner_size ?? ''),
    innerWeight: String(row?.innerWeight ?? row?.inner_weight ?? ''),
    outerSize: String(row?.outerSize ?? row?.outer_size ?? legacyOuterSize),
    outerWeight: String(row?.outerWeight ?? row?.outer_weight ?? ''),
    packSize: Math.max(1, Number(row?.packCount ?? row?.pack_count ?? 1)),
    purchasePrice: row?.purchasePrice == null && row?.purchase_price == null
      ? ''
      : String(row?.purchasePrice ?? row?.purchase_price ?? ''),
    length: oldLength || undefined,
    width: oldWidth || undefined,
    height: oldHeight || undefined,
    images: (Array.isArray(rawImages) ? rawImages : []).map((raw) => {
      const image = raw as Record<string, unknown>;
      const relativePath = String(image.relativePath ?? image.relative_path ?? '');
      return {
        id: String(image.id ?? relativePath),
        name: String(image.originalName ?? image.original_name ?? '包装图片'),
        url: `/files/${relativePath}`,
      };
    }).filter((image) => image.url !== '/files/'),
  };
}

export function mapProduct(row: ProductApiRecord): LegacyCustomerProduct {
  const packaging = (row.packaging ?? []).map((item) => asPackaging(item));
  return { id: String(row.id), name: row.name, sku: row.sku ?? '', specification: row.specification ?? '', packCount: packaging[0]?.packSize ?? 1 };
}

function mapCustomerProduct(row: SharedCustomerProduct): SharedCustomerProduct {
  return {
    ...row,
    id: Number(row.id),
    customerId: Number(row.customerId),
    systemProductId: row.systemProductId == null ? null : Number(row.systemProductId),
    packCount: row.packCount == null ? null : Number(row.packCount),
    latestQuoteCents: row.latestQuoteCents == null ? null : Number(row.latestQuoteCents),
    finalPriceCents: row.finalPriceCents == null ? null : Number(row.finalPriceCents),
    finalPriceIncludesTax: row.finalPriceIncludesTax === 'inc' || row.finalPriceIncludesTax === 'exc' ? row.finalPriceIncludesTax : null,
    costPriceCents: row.costPriceCents == null ? null : Number(row.costPriceCents),
    batteryCostCents: row.batteryCostCents == null ? null : Number(row.batteryCostCents),
    chargerCostCents: row.chargerCostCents == null ? null : Number(row.chargerCostCents),
    packagingCostCents: row.packagingCostCents == null ? null : Number(row.packagingCostCents),
    accessoryCostCents: row.accessoryCostCents == null ? null : Number(row.accessoryCostCents),
    otherCostCents: row.otherCostCents == null ? null : Number(row.otherCostCents),
    costConfirmed: Boolean(row.costConfirmed),
    freightPerBoxCents: row.freightPerBoxCents == null ? null : Number(row.freightPerBoxCents),
    remark: String(row.remark ?? ''),
    labelRequirement: String(row.labelRequirement ?? ''),
    packaging: Array.isArray(row.packaging) ? row.packaging : [],
    components: Array.isArray(row.components) ? row.components : [],
    effectiveComponents: Array.isArray(row.effectiveComponents) ? row.effectiveComponents : [],
    attachments: Array.isArray(row.attachments)
      ? row.attachments.map((attachment) => ({
        ...attachment,
        id: Number(attachment.id),
        customerProductId: Number(attachment.customerProductId),
        size: Number(attachment.size ?? 0),
        category: attachment.category ?? 'other',
        url: attachment.url || (attachment.relativePath ? `/files/${attachment.relativePath}` : ''),
      }))
      : [],
  };
}

export function mapProductRecord(row: ProductApiRecord): ProductRecord {
  const purchasePrice = row.purchase_price ?? (row as ProductApiRecord & { purchasePrice?: number | null }).purchasePrice;
  const rawImages = row.images ?? (row as ProductApiRecord & { images_json?: Array<Record<string, unknown>> }).images_json ?? [];
  const packaging = (row.packaging ?? []).map((item) => asPackaging(item));
  const rawAttachments = row.attachments ?? [];
  return { ...mapProduct(row), category: row.category ?? '', purchasePrice: purchasePrice == null ? '' : String(purchasePrice), supplier: row.supplier ?? '', parameters: typeof row.parameters === 'string' ? row.parameters : '', status: normalizeProductStatus(row.status), colors: row.colors ?? [], batteryPlugs: row.batteryPlugs ?? [], batteryVoltage: normalizeBatteryVoltage(row.batteryVoltage ?? row.battery_voltage), images: rawImages.map((image) => ({ id: String(image.id ?? image.relativePath ?? image.relative_path), name: String(image.originalName ?? image.original_name ?? '产品图片'), url: `/files/${String(image.relativePath ?? image.relative_path ?? '')}`, category: normalizeProductImageCategory(image.category), note: String(image.note ?? '') })), videos: (row.videos ?? []).map((raw) => { const item = raw as Record<string, unknown>; const relativePath = String(item.relativePath ?? item.relative_path ?? ''); const status = String(item.transcodeStatus ?? item.transcode_status ?? 'done'); return { id: String(item.id ?? relativePath), name: String(item.originalName ?? item.original_name ?? '产品视频'), size: Number(item.size ?? item.size_bytes ?? 0), url: `/files/${relativePath}`, transcodeStatus: (['pending', 'processing', 'done', 'failed'].includes(status) ? status : 'done') as ProductVideo['transcodeStatus'] }; }), attachments: rawAttachments.map((raw) => { const item = raw as Record<string, unknown>; const category = String(item.category ?? 'other'); const relativePath = String(item.relativePath ?? item.relative_path ?? ''); return { id: String(item.id), category: (['manual', 'packaging-design', 'label-dieline', 'other'].includes(category) ? category : 'other') as ProductAttachmentCategory, name: String(item.originalName ?? item.original_name ?? '产品附件'), url: String(item.url ?? (relativePath ? `/files/${relativePath}` : '')), mimeType: String(item.mimeType ?? item.mime_type ?? ''), size: Number(item.size ?? item.size_bytes ?? 0), createdAt: String(item.createdAt ?? item.created_at ?? '') }; }), accessories: row.accessories ?? '', remark: row.remark ?? '', purchaseQuotes: mapStoredPurchaseQuotes(row.purchaseQuotes),
    packaging: packaging.length ? packaging : [asPackaging(undefined)], createdAt: String(row.createdAt ?? row.created_at ?? ''), updatedAt: String(row.updatedAt ?? row.updated_at ?? ''),
    // 本产品自己的配件价格清单；未固化时为空，详情/计算器沿用类目默认。
    accessoryPrices: Array.isArray(row.accessoryPrices) ? row.accessoryPrices as AccessoryPrice[] : [],
    accessoryPricesCustomized: row.accessoryPricesCustomized === true,
    components: Array.isArray(row.components) ? row.components : [],
  };
}

export function draftToInput(draft: OrderDraft) {
  const isDraft = draft.status === 'draft';
  const itemInputs = draft.items.map((item) => ({
    quantity: Math.max(1, Math.trunc(item.quantity)),
    unitPriceCents: Math.max(0, Math.trunc(item.unitPriceCents ?? 0)),
  }));
  const shippingCents = draft.quickOrder ? 0 : Math.max(0, Math.trunc(draft.shippingCents ?? 0));
  // 快速单的应收就是收款金额，不再按销售单价重算；普通订单仍按行金额 + 运费。
  const amountCents = draft.quickOrder
    ? Math.max(0, Math.round((Number(draft.amount) || 0) * 100))
    : calculateOrderAmountCents(itemInputs, shippingCents);
  return {
    // 放最前面：审计正文超长会截断，复制来源必须留在预览里。
    ...(!draft.id && draft.copiedFromOrderId ? { copiedFromOrderId: draft.copiedFromOrderId } : {}),
    orderNo: draft.orderNo.trim(),
    orderedAt: draft.orderedAt.slice(0, 10),
    isDraft: isDraft || undefined,
    ...(draft.quickOrder ? { quick: true, quickCostJson: JSON.stringify(draft.quickCost ?? { version: 1, lines: [], platformFeeCents: null, payeeName: '' }) } : {}),
    customerId: draft.customerId ?? null,
    customerName: draft.customerName ?? '',
    customerContactName: draft.customerContactName ?? '',
    customerContactPhone: draft.customerContactPhone ?? '',
    customerShippingInfo: draft.customerShippingInfo ?? '',
    recipientName: draft.recipientName,
    recipientInfo: draft.recipientInfo,
    amount: amountCents / 100,
    amountCents,
    shippingCents,
    logisticsCostCents: draft.logisticsCostCents ?? null,
    labelCostCents: draft.labelCostCents ?? null,
    otherCostCents: draft.otherCostCents ?? null,
    otherCostNote: draft.otherCostNote ?? '',
    costConfirmed: Boolean(draft.costConfirmed),
    trackingNo: draft.trackingNo,
    paymentNote: draft.paymentNote,
    orderDetail: draft.orderDetail,
    remark: draft.remark,
    channel: draft.channel ?? 'offline',
    logisticsMethod: draft.logisticsMethod ?? 'offline',
    settlementType: draft.settlementType === 'personal' ? 'personal' : 'corporate',
    personalInvoice: Boolean(draft.personalInvoice),
    companyId: draft.companyId ?? null,
    paymentPolicy: draft.paymentPolicy ?? 'before_ship',
    depositPercent: Math.max(0, Math.min(100, Math.trunc(draft.depositPercent ?? 0))),
    creditDays: Math.max(0, Math.trunc(draft.creditDays ?? 0)),
    items: draft.items.map((item) => ({ customerProductId: item.customerProductId ?? null, productId: item.productId ? Number(item.productId) : null, name: item.name.trim(), sku: item.sku.trim(), specification: item.specification.trim(), packCount: Math.max(1, Math.trunc(item.packSize)), quantity: Math.max(1, Math.trunc(item.quantity)), unitPriceCents: Math.max(0, Math.trunc(item.unitPriceCents ?? 0)), freightPerBoxCents: Math.max(0, Math.trunc(item.freightPerBoxCents ?? 0)), machineCostCents: item.machineCostCents ?? null, batteryCostCents: item.batteryCostCents ?? null, batteryCount: Math.max(0, Math.trunc(item.batteryCount ?? 1)), chargerCostCents: item.chargerCostCents ?? null, packagingCostCents: item.packagingCostCents ?? null, accessoryCostCents: item.accessoryCostCents ?? null, otherCostCents: item.otherCostCents ?? null, costConfirmed: Boolean(item.costConfirmed), packaging: item.packaging?.length ? item.packaging.map((pack) => ({ name: pack.name, innerSize: pack.innerSize, innerWeight: Number(pack.innerWeight) || 0, outerSize: pack.outerSize, outerWeight: Number(pack.outerWeight) || 0, packCount: Math.max(1, Math.trunc(pack.packSize)) })) : [{ name: '', packCount: Math.max(1, Math.trunc(item.packSize)) }], remark: item.remark, labelRequirement: (item.labelRequirement ?? '').trim(), isAccessory: Boolean(item.isAccessory), needsStock: item.needsStock !== false, imageRelativePath: item.imageCleared ? null : (item.ownImageRelativePath ?? null), bundleGroupKey: item.bundleGroupKey ?? '', bundlePerUnit: item.bundlePerUnit ?? 0 }))
    , orderAttachments: draft.items.flatMap((item) => (item.customerProductAttachments ?? []).map((attachment) => ({ category: attachment.category, sourceCustomerProductId: item.customerProductId ?? null, relativePath: attachment.relativePath, originalName: attachment.originalName, mimeType: attachment.mimeType, size: attachment.size }))),
    ...(!draft.id && (draft.channel ?? 'offline') === 'online' && draft.initialReceivedCents && draft.initialReceivedCents > 0
      ? { receipts: [{ receivedAt: draft.orderedAt.slice(0, 10), amountCents: draft.initialReceivedCents, paymentMethod: '线上收款', payeeName: draft.quickCost?.payeeName ?? '', note: '' }] }
      : {}),
  };
}

export type OrderListStatus = AnyOrderStatus;

export interface OrderListStats {
  /** 当前渠道下的状态计数（含 draft），all 为该渠道总数。 */
  counts: Partial<Record<'all' | OrderListStatus, number>>;
  /** 各渠道订单数，始终跨渠道统计。 */
  channelCounts: Record<string, number>;
  todayOrderCount: number;
  todaySalesCents: number;
  unassignedCompanyCount: number;
}

export interface OrderListTotals {
  receivableCents: number;
  receivedCents: number;
  outstandingCents: number;
  /** 成本完整的订单毛利合计（拆分主单按子单汇总，子单不重复）。 */
  profitCents: number;
  profitOrderCount: number;
  /** 成本还没核对完整、暂不计入毛利的订单数。 */
  costPendingOrderCount: number;
}

export interface OrderListResult extends ListResponse<ApiOrderRow> {
  /** 当前筛选结果（跨分页）的应收/已收/未收合计。 */
  totals: OrderListTotals;
}

export interface OrderListFilterParams {
  status?: 'all' | OrderListStatus;
  statuses?: readonly OrderListStatus[];
  channel?: OrderChannel;
  q?: string;
  dateFrom?: string;
  dateTo?: string;
  /** 只看成本没核对完整的订单。 */
  costPending?: boolean;
  /** 平台来源筛选：'1688' / 'manual'；不传不限。 */
  platform?: string;
  /** 标签筛选：命中任一标签。 */
  tagIds?: readonly number[];
}

/** 订单列表与导出共用的筛选参数序列化。 */
function buildOrderListQuery(params: OrderListFilterParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params.status && params.status !== 'all') query.set('status', params.status);
  if (params.statuses?.length) query.set('statuses', params.statuses.join(','));
  if (params.channel) query.set('channel', params.channel);
  if (params.q?.trim()) query.set('q', params.q.trim());
  if (params.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params.dateTo) query.set('dateTo', params.dateTo);
  if (params.costPending) query.set('costPending', '1');
  if (params.platform) query.set('platform', params.platform);
  if (params.tagIds?.length) query.set('tagIds', params.tagIds.join(','));
  return query;
}

export function getOrders(params: OrderListFilterParams & { page?: number; pageSize?: number } = {}) {
  const query = buildOrderListQuery(params);
  query.set('page', String(params.page ?? 1));
  query.set('pageSize', String(params.pageSize ?? 50));
  return request<OrderListResult>(`/api/orders?${query.toString()}`);
}

/** 按当前筛选导出订单（xlsx）：与列表同一套筛选参数，跨分页导出全部匹配订单。 */
export function exportOrders(params: OrderListFilterParams = {}) {
  const suffix = buildOrderListQuery(params).toString();
  return requestBlob(`/api/orders/export${suffix ? `?${suffix}` : ''}`);
}

export function getOrderStats(params: { channel?: OrderChannel; dateFrom?: string; dateTo?: string } = {}) {
  const query = new URLSearchParams();
  if (params.channel) query.set('channel', params.channel);
  if (params.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params.dateTo) query.set('dateTo', params.dateTo);
  const suffix = query.toString();
  return request<OrderListStats>(`/api/orders/stats${suffix ? `?${suffix}` : ''}`);
}

export function getOrderDetail(id: number | string) { return request<ApiOrderDetail>(`/api/orders/${id}/detail`); }

export interface ApiMergeCandidate {
  id: number;
  order_no: string;
  split_child_index?: number;
  ordered_at: string;
  status: AnyOrderStatus;
  channel?: string;
  customer_id?: number | null;
  customer_name?: string;
  recipient_name: string;
  recipient_info: string;
  amount_cents: number;
  shipping_cents: number;
  receivable_cents?: number;
  received_cents?: number;
  item_count: number;
  total_quantity: number;
  /** 剩余待发数量（订单数量 - 已发数量）；发货中候选用于显示待发尾数。 */
  remaining_quantity?: number;
  total_boxes: number;
}

export interface ApiMergeCandidatesResult {
  orderId: number;
  canMerge: boolean;
  reason: string;
  candidates: ApiMergeCandidate[];
}

/** 拆分：把全部产品分到两张以上子单，主单只保留财务。 */
export function splitOrder(id: number | string, groups: Array<{ items: Array<{ orderItemId: number; quantity: number }> }>) {
  return request<{ orderId: number; splitOrderIds: number[]; order: ApiOrderDetail; splitOrders: ApiOrderDetail[] }>(`/api/orders/${id}/split`, { method: 'POST', body: JSON.stringify({ groups }) });
}

/** 合并：把所选未发货订单并入主单。 */
export function mergeOrders(orderIds: number[], masterOrderId: number) {
  return request<ApiOrderDetail>('/api/orders/merge', { method: 'POST', body: JSON.stringify({ orderIds, masterOrderId }) });
}

export function getOrderMergeCandidates(id: number | string) {
  return request<ApiMergeCandidatesResult>(`/api/orders/${id}/merge-candidates`);
}

export function getNextOrderNumber(date?: string) {
  const suffix = date ? `?date=${encodeURIComponent(date)}` : '';
  return request<{ number: string; date: string }>(`/api/orders/next-number${suffix}`);
}
export function getOrderItemImages(orderId: number | string) {
  return request<{ itemImages: Record<number, Array<{ url: string; name: string; mimeType: string }>> }>(`/api/orders/${orderId}/items-images`);
}

export interface TemporaryCustomerPreview {
  name: string;
  existingCustomer: import('../shared/customers').Customer | null;
  orders: Array<{ id: number; orderNo: string; customerName: string; status: string }>;
}

export function previewTemporaryCustomer(name: string) {
  return request<TemporaryCustomerPreview>(`/api/temporary-customer/preview?name=${encodeURIComponent(name)}`);
}

export function promoteTemporaryCustomer(input: { name: string; contactName?: string; contactPhone?: string; shippingInfo?: string; invoiceTitle?: string; taxNo?: string }) {
  return request<{ customer: import('../shared/customers').Customer; linkedCount: number; linkedOrderIds: number[] }>('/api/temporary-customer/promote', { method: 'POST', body: JSON.stringify(input) });
}

export function saveOrder(draft: OrderDraft) {
  const input = { method: draft.id ? 'PUT' : 'POST', body: JSON.stringify(draftToInput(draft)) } as const;
  return request<ApiOrderDetail>(draft.id ? `/api/orders/${draft.id}` : '/api/orders', input);
}

/** 只保存订单备注；拆分/合并单的内容锁定不拦内部备注。 */
export function updateOrderRemark(orderId: number | string, remark: string) {
  return request<{ id: number; remark: string }>(`/api/orders/${orderId}/remark`, { method: 'PATCH', body: JSON.stringify({ remark }) });
}

/** 只保存成本快照；拆分/合并单也能补录，不影响产品、金额、状态和财务。 */
export function updateOrderCosts(order: OrderDraft) {
  const orderId = Number(order.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new Error('订单 ID 无效');
  const items = order.items.map((item) => {
    const id = Number(item.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('订单产品行 ID 无效，请刷新后重试');
    return {
      id,
      machineCostCents: item.machineCostCents ?? null,
      batteryCostCents: item.batteryCostCents ?? null,
      batteryCount: Math.max(0, Math.trunc(item.batteryCount ?? 1)),
      chargerCostCents: item.chargerCostCents ?? null,
      packagingCostCents: item.packagingCostCents ?? null,
      accessoryCostCents: item.accessoryCostCents ?? null,
      otherCostCents: item.otherCostCents ?? null,
      costConfirmed: Boolean(item.costConfirmed),
    };
  });
  return request<ApiOrderDetail>(`/api/orders/${orderId}/costs`, {
    method: 'PATCH',
    body: JSON.stringify({
      logisticsCostCents: order.logisticsCostCents ?? null,
      labelCostCents: order.labelCostCents ?? null,
      otherCostCents: order.otherCostCents ?? null,
      otherCostNote: order.otherCostNote ?? '',
      costConfirmed: Boolean(order.costConfirmed),
      items,
    }),
  });
}

/** 发布草稿订单：draft → pending_stock，进入正式流程。 */
export function publishOrder(id: number | string) {
  return request<ApiOrderDetail>(`/api/orders/${id}/publish`, { method: 'POST' });
}

/** 客户取消订单：归档保留记录，财务清零，不再计入应收。 */
export function cancelOrder(id: number | string, reason?: string) {
  return request<ApiOrderDetail>(`/api/orders/${id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: reason?.trim() || undefined }) });
}

/** 只改产品行单价：任意流程状态可用；拆分子单改价由服务端回写主单应收。 */
export function updateOrderItemPrices(orderId: number | string, items: Array<{ id: number; unitPriceCents: number }>) {
  return request<ApiOrderDetail>(`/api/orders/${orderId}/prices`, {
    method: 'PATCH',
    body: JSON.stringify({ items }),
  });
}

/** 订单行快速编辑：数量/内部备注/产品备注/装箱数（平台单另含报供规格）；待打包只放开装箱数与产品备注。 */
export function updateOrderItemQuick(orderId: number | string, itemId: number | string, input: { specification?: string; remark?: string; quantity?: number; packSize?: number; labelRequirement?: string }) {
  return request<ApiOrderDetail>(`/api/orders/${orderId}/items/${itemId}/quick`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function deleteOrder(id: number | string) {
  return request<null>(`/api/orders/${id}`, { method: 'DELETE' });
}

export async function uploadOrderDetailImage(orderId: number | string, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<ApiOrderDetailImage>(`/api/orders/${orderId}/detail-images`, { method: 'POST', body: form });
}

export function deleteOrderDetailImage(id: number | string) {
  return request<null>(`/api/order-detail-images/${id}`, { method: 'DELETE' });
}

/** 快速单产品行图片：每行单独贴一张，保存订单后按行补传。 */
export async function uploadOrderItemImage(orderId: number | string, itemId: number, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<{ itemId: number; relativePath: string; url: string }>(`/api/orders/${orderId}/items/${itemId}/image`, { method: 'POST', body: form });
}

/** 清空产品行图片并删除文件（订单更新后行 id 会重建，需用保存后的新 id 调用）。 */
export function deleteOrderItemImage(orderId: number | string, itemId: number) {
  return request<{ itemId: number; relativePath: string }>(`/api/orders/${orderId}/items/${itemId}/image`, { method: 'DELETE' });
}

export async function uploadOrderContract(orderId: number | string, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<ApiOrderContract>(`/api/orders/${orderId}/contracts`, { method: 'POST', body: form });
}

export function getOrderContracts(orderId: number | string) {
  return request<ApiOrderContract[] | { contracts?: ApiOrderContract[]; items?: ApiOrderContract[] }>(`/api/orders/${orderId}/contracts`)
    .then((result) => Array.isArray(result) ? result : result.contracts ?? result.items ?? []);
}

export function deleteOrderContract(id: number | string) {
  return request<null>(`/api/order-contracts/${id}`, { method: 'DELETE' });
}

export function generateOrderContractPdf(orderId: number | string) {
  return requestBlob(`/api/orders/${orderId}/contracts/generate`, { method: 'POST' });
}

export function advanceOrderStatus(id: number | string, to: OrderStatus | 'draft', reason: 'manual' | 'rollback' = 'manual', options?: { deductStickers?: boolean }) { return request(`/api/orders/${id}/status`, { method: 'POST', body: JSON.stringify({ to, reason, ...(options?.deductStickers === false ? { deductStickers: false } : {}) }) }); }
export function rollbackOrderStatus(id: number | string, to: OrderStatus | 'draft') { return advanceOrderStatus(id, to, 'rollback'); }

export interface OrderStatusBatchResult {
  items: Array<{ id: number; orderNo: string; from: OrderStatus; to: OrderStatus; applied: OrderStatus[]; unchanged: boolean }>;
  updated: number;
  unchanged: number;
}

/**
 * 批量推进状态：服务端把整批放进一个事务，任何一单不合法都会整体回滚，
 * 失败时抛出带逐单原因的 409。to 可以给状态数组，表示依次推进多步。
 */
export function advanceOrderStatusBatch(
  items: Array<{ id: number | string; to: OrderStatus | OrderStatus[] }>,
  options?: { deductStickers?: boolean },
) {
  return request<OrderStatusBatchResult>('/api/orders/status/batch', {
    method: 'POST',
    body: JSON.stringify({ items, ...(options?.deductStickers === false ? { deductStickers: false } : {}) }),
  });
}

// 服务端单次最多返回 200 条，产品库列表要全量（页面自己做显示分页），按页循环取回直到 total。
const PRODUCTS_FETCH_SIZE = 200;
export async function getProducts(q = '') {
  const collected: ProductApiRecord[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const query = new URLSearchParams({ q, page: String(page), pageSize: String(PRODUCTS_FETCH_SIZE) });
    const result = await request<{ items?: ProductApiRecord[]; rows?: ProductApiRecord[]; total?: number }>(`/api/products?${query.toString()}`);
    const items = result.items ?? result.rows ?? [];
    collected.push(...items);
    if (items.length < PRODUCTS_FETCH_SIZE || collected.length >= (result.total ?? collected.length)) break;
  }
  return collected.map(mapProductRecord);
}
/** 单品刷新：后台上传每传完一张就拉一次这个产品，比整表刷新轻得多。 */
export function getProduct(id: string) {
  return request<ProductApiRecord>(`/api/products/${id}`).then(mapProductRecord);
}
/** 批量取产品详情：报价单明细弹窗一次拉齐全部产品行，避免逐行 N+1 请求。 */
export function getProductsByIds(ids: number[]): Promise<ProductRecord[]> {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!unique.length) return Promise.resolve([]);
  return request<{ items: ProductApiRecord[] }>(`/api/products?ids=${unique.join(',')}`).then((result) => result.items.map(mapProductRecord));
}
export function exportProducts() { return requestBlob('/api/products/export'); }
export function downloadProductImportTemplate() { return requestBlob('/api/products/import-template'); }
/** 产品图册 PDF：只传 id，字段由服务端按库里的最新资料取，客户版不带供应商与价格。cover 默认带封面。 */
export function generateProductCatalog(ids: number[], density: CatalogDensity, cover = true) {
  return requestBlob('/api/products/catalog', {
    method: 'POST',
    body: JSON.stringify({ ids, density, cover }),
  }, PRODUCT_CATALOG_TIMEOUT_MS);
}

/** 产品图册（在线链接版）：一本图册 = 名称 + 随机链接 + 有序选品。 */
export interface CatalogSummary {
  id: number;
  token: string;
  name: string;
  enabled: boolean;
  /** 图册毛利率（%）；0 = 不向客户显示价格。 */
  markupPercent: number;
  viewCount: number;
  lastViewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  itemCount: number;
}

export interface CatalogDetail extends CatalogSummary {
  productIds: number[];
}

export function listCatalogs(): Promise<CatalogSummary[]> {
  return request<{ items: CatalogSummary[] }>('/api/catalogs').then((result) => result.items);
}

export function getCatalog(id: number): Promise<CatalogDetail> {
  return request<CatalogDetail>(`/api/catalogs/${id}`);
}

export function createCatalog(input: { name: string; productIds: number[]; markupPercent?: number }): Promise<CatalogSummary> {
  return request<CatalogSummary>('/api/catalogs', { method: 'POST', body: JSON.stringify(input) });
}

export function updateCatalog(id: number, input: { name?: string; enabled?: boolean; productIds?: number[]; markupPercent?: number }): Promise<CatalogSummary> {
  return request<CatalogSummary>(`/api/catalogs/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteCatalog(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/catalogs/${id}`, { method: 'DELETE' });
}

/** 供应商产品图册：收集供应商发来的 PDF / 图片，仅内部可见。 */
export interface SupplierCatalogFile {
  id: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  url: string;
}

export interface SupplierCatalog {
  id: number;
  supplier: string;
  name: string;
  /** 收到日期（YYYY-MM-DD）。 */
  receivedAt: string;
  remark: string;
  createdAt: string;
  updatedAt: string;
  files: SupplierCatalogFile[];
}

export interface SupplierCatalogInput {
  supplier: string;
  name: string;
  receivedAt: string;
  remark: string;
}

export function listSupplierCatalogs(): Promise<SupplierCatalog[]> {
  return request<{ items: SupplierCatalog[] }>('/api/supplier-catalogs').then((result) => result.items);
}

export function createSupplierCatalog(input: SupplierCatalogInput): Promise<SupplierCatalog> {
  return request<SupplierCatalog>('/api/supplier-catalogs', { method: 'POST', body: JSON.stringify(input) });
}

export function updateSupplierCatalog(id: number, input: SupplierCatalogInput): Promise<SupplierCatalog> {
  return request<SupplierCatalog>(`/api/supplier-catalogs/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteSupplierCatalog(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/supplier-catalogs/${id}`, { method: 'DELETE' });
}

export function uploadSupplierCatalogFile(catalogId: number, file: File): Promise<SupplierCatalogFile> {
  const form = new FormData();
  form.append('file', file, file.name);
  return request<SupplierCatalogFile>(`/api/supplier-catalogs/${catalogId}/files`, { method: 'POST', body: form });
}

export function deleteSupplierCatalogFile(catalogId: number, fileId: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/supplier-catalogs/${catalogId}/files/${fileId}`, { method: 'DELETE' });
}

// ===== 资料库：合同表格 / 客户标贴 / 产品资料 =====

export interface LibraryFile {
  id: number;
  title: string;
  category: LibraryCategory;
  customerId: number | null;
  customerName: string;
  tags: string[];
  note: string;
  originalName: string;
  mimeType: string;
  size: number;
  relativePath: string;
  url: string;
  createdBy: string;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryListFilters {
  q?: string;
  category?: LibraryCategory | 'all';
  customerId?: number;
  sort?: LibrarySort;
  trash?: boolean;
  page?: number;
  pageSize?: number;
}

export interface LibraryListResult {
  items: LibraryFile[];
  total: number;
  page: number;
  pageSize: number;
}

export interface LibraryMetaInput {
  title: string;
  category: LibraryCategory;
  customerId: number | null;
  tags: string[];
  note: string;
}

export function listLibraryFiles(filters: LibraryListFilters = {}): Promise<LibraryListResult> {
  const params = new URLSearchParams();
  if (filters.q?.trim()) params.set('q', filters.q.trim());
  if (filters.category && filters.category !== 'all') params.set('category', filters.category);
  if (filters.customerId) params.set('customerId', String(filters.customerId));
  if (filters.sort) params.set('sort', filters.sort);
  if (filters.trash) params.set('trash', '1');
  if (filters.page) params.set('page', String(filters.page));
  if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
  const query = params.toString();
  return request<LibraryListResult>(`/api/library${query ? `?${query}` : ''}`);
}

export function uploadLibraryFile(input: LibraryMetaInput & { file: File; allowDuplicate?: boolean }): Promise<LibraryFile> {
  const form = new FormData();
  // 字段必须排在文件前面：服务端读取文件时会顺带解析已出现的字段。
  form.append('title', input.title);
  form.append('category', input.category);
  if (input.customerId != null) form.append('customerId', String(input.customerId));
  form.append('tags', JSON.stringify(input.tags));
  form.append('note', input.note);
  if (input.allowDuplicate) form.append('allowDuplicate', '1');
  form.append('file', input.file, input.file.name);
  return request<LibraryFile>('/api/library', { method: 'POST', body: form });
}

export function updateLibraryFile(id: number, input: LibraryMetaInput): Promise<LibraryFile> {
  return request<LibraryFile>(`/api/library/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteLibraryFile(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/library/${id}`, { method: 'DELETE' });
}

export function restoreLibraryFile(id: number): Promise<LibraryFile> {
  return request<LibraryFile>(`/api/library/${id}/restore`, { method: 'POST' });
}

export function purgeLibraryFile(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/library/${id}/purge`, { method: 'DELETE' });
}
export async function importProducts(file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<{ total: number; created: number; updated: number }>('/api/products/import', { method: 'POST', body: form });
}

/** 包装管理：产品编辑器一键填入的常用包装组合（含适用分类），存在服务端供多设备共用。 */
export async function getPackagingPresets() {
  const result = await request<{ items?: PackagingPreset[] }>('/api/settings/packaging-presets');
  return result.items ?? [];
}

export async function savePackagingPresets(items: PackagingPreset[]) {
  const result = await request<{ items?: PackagingPreset[] }>('/api/settings/packaging-presets', { method: 'PUT', body: JSON.stringify({ items }) });
  return result.items ?? [];
}

export async function reseedPackagingPresets() {
  const result = await request<{ items?: PackagingPreset[] }>('/api/settings/packaging-presets/reseed', { method: 'POST' });
  return result.items ?? [];
}

/** 「可以装哪些产品」的分类候选：产品库现存分类 + 已关联过的手工分类。 */
export async function getPackagingCategories() {
  const result = await request<{ items?: Array<{ name: string; productCount: number }> }>('/api/settings/packaging-categories');
  return result.items ?? [];
}

/** 颜色 / 插脚的可选项：产品编辑器只从这里勾选，设置页维护。 */
export async function getProductOptionPresets() {
  return request<ProductOptionPresets>('/api/settings/product-option-presets');
}

export async function saveProductOptionPresets(value: ProductOptionPresets) {
  return request<ProductOptionPresets>('/api/settings/product-option-presets', { method: 'PUT', body: JSON.stringify(value) });
}

export async function reseedProductOptionPresets() {
  return request<ProductOptionPresets>('/api/settings/product-option-presets/reseed', { method: 'POST' });
}

export function getCustomers(includeInactive = false, q = '') {
  const query = new URLSearchParams({ includeInactive: includeInactive ? '1' : '0' });
  if (q.trim()) query.set('q', q.trim());
  return request<{ items: Customer[] }>(`/api/customers?${query.toString()}`).then((result) => result.items);
}

export function getCustomer(id: number) {
  return request<Customer>(`/api/customers/${id}`);
}

export function createCustomer(input: CustomerSaveInput) {
  return request<Customer>('/api/customers', { method: 'POST', body: JSON.stringify(input) });
}

export function updateCustomer(id: number, input: CustomerSaveInput) {
  return request<Customer>(`/api/customers/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function setCustomerActive(id: number, isActive: boolean) {
  return request<Customer>(`/api/customers/${id}/status`, { method: 'PATCH', body: JSON.stringify({ isActive }) });
}

/** 下单时把当前收件信息存为客户常用地址。 */
export function addCustomerAddress(customerId: number | string, input: { label?: string; addressText: string; isDefault?: boolean }) {
  return request<CustomerAddress>(`/api/customers/${customerId}/addresses`, { method: 'POST', body: JSON.stringify(input) });
}

export function deleteCustomer(id: number) {
  return request<null>(`/api/customers/${id}`, { method: 'DELETE' });
}

export interface StickerLedger {
  remaining: number;
  printed: number;
  consumed: number;
  transactions: Array<{ id: number; kind: string; quantity: number; sheets: number | null; perSheet: number | null; orderId: number | null; note: string; createdAt: string }>;
}

export async function uploadCustomerProductSticker(productId: number | string, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<SharedCustomerProduct>(`/api/customer-products/${productId}/sticker-file`, { method: 'POST', body: form });
}

export function deleteCustomerProductSticker(productId: number | string) {
  return request<SharedCustomerProduct>(`/api/customer-products/${productId}/sticker-file`, { method: 'DELETE' });
}

export function getStickerLedger(productId: number | string) {
  return request<StickerLedger>(`/api/customer-products/${productId}/sticker`);
}

export function addStickerTransaction(productId: number | string, input: { kind: 'print' | 'adjust'; sheets?: number; quantity?: number; note?: string }) {
  return request<StickerLedger>(`/api/customer-products/${productId}/sticker/transactions`, { method: 'POST', body: JSON.stringify(input) });
}

export function updateCustomerProductStickerSettings(productId: number | string, input: { stickerEnabled: boolean; stickerPerSheet: number }) {
  return request<SharedCustomerProduct>(`/api/customer-products/${productId}/sticker-settings`, { method: 'PATCH', body: JSON.stringify(input) }).then(mapCustomerProduct);
}

export function updateCustomerProductRemark(productId: number | string, remark: string) {
  return request<SharedCustomerProduct>(`/api/customer-products/${productId}/remark`, { method: 'PATCH', body: JSON.stringify({ remark }) }).then(mapCustomerProduct);
}

/** 产品备注（印在箱面上）单独保存，不动产品其他字段。 */
export function updateCustomerProductLabelRequirement(productId: number | string, labelRequirement: string) {
  return request<SharedCustomerProduct>(`/api/customer-products/${productId}/label-requirement`, { method: 'PATCH', body: JSON.stringify({ labelRequirement }) }).then(mapCustomerProduct);
}

export function getCustomerProductDetail(id: number | string) {
  return request<SharedCustomerProduct>("/api/customer-products/" + id).then(mapCustomerProduct);
}

export function getCustomerProducts(customerId: number, filters: CustomerProductListFilters = {}) {
  const query = new URLSearchParams();
  if (filters.search?.trim()) query.set('q', filters.search.trim());
  if (filters.status && filters.status !== 'all') query.set('status', filters.status);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return request<{ items: SharedCustomerProduct[] }>(`/api/customers/${customerId}/products${suffix}`)
    .then((result) => result.items.map(mapCustomerProduct));
}

function packagingPayload(packaging: CustomerProductPackaging[] | undefined) {
  return (packaging ?? []).map((item) => ({
    id: item.id,
    name: item.name,
    innerSize: item.innerSize,
    innerWeight: Number(item.innerWeight) || 0,
    outerSize: item.outerSize,
    outerWeight: Number(item.outerWeight) || 0,
    packCount: Math.max(1, Math.trunc(Number(item.packCount) || 1)),
  }));
}

function customerProductInput(product: CustomerProductSaveInput) {
  return {
    ...(product.systemProductId === undefined ? {} : { systemProductId: product.systemProductId }),
    name: product.name.trim(),
    supplierProductName: (product.supplierProductName ?? '').trim(),
    specification: product.specification.trim(),
    sku: product.sku.trim(),
    packCount: product.packCount,
    finalPriceCents: product.finalPriceCents,
    ...(product.finalPriceIncludesTax === undefined ? {} : { finalPriceIncludesTax: product.finalPriceIncludesTax }),
    costPriceCents: product.costPriceCents ?? null,
    batteryCostCents: product.batteryCostCents ?? null,
    ...(product.batteryCount === undefined ? {} : { batteryCount: product.batteryCount }),
    chargerCostCents: product.chargerCostCents ?? null,
    packagingCostCents: product.packagingCostCents ?? null,
    accessoryCostCents: product.accessoryCostCents ?? null,
    otherCostCents: product.otherCostCents ?? null,
    costConfirmed: Boolean(product.costConfirmed),
    freightPerBoxCents: product.freightPerBoxCents ?? null,
    remark: product.remark ?? '',
    labelRequirement: product.labelRequirement ?? '',
    ...(product.stickerEnabled === undefined ? {} : { stickerEnabled: product.stickerEnabled }),
    ...(product.stickerPerSheet === undefined ? {} : { stickerPerSheet: product.stickerPerSheet }),
    packaging: packagingPayload(product.packaging),
    ...(product.imageRelativePath === undefined ? {} : { imageRelativePath: product.imageRelativePath }),
    ...(product.components !== undefined ? { components: product.components } : {}),
  };
}

export function saveCustomerProduct(customerId: number, product: CustomerProductSaveInput) {
  return request<SharedCustomerProduct>(`/api/customers/${customerId}/products`, { method: 'POST', body: JSON.stringify(customerProductInput(product)) })
    .then(mapCustomerProduct);
}

export function saveCustomerProductsBatch(customerId: number, input: CustomerProductBatchSaveInput) {
  return request<{ items: SharedCustomerProduct[] }>(`/api/customers/${customerId}/products/batch`, {
    method: 'POST',
    body: JSON.stringify({
      items: input.items.map((item) => ({
        name: item.name.trim(),
        specification: (item.specification ?? '').trim(),
        sku: (item.sku ?? '').trim(),
      })),
      packCount: input.packCount,
      finalPriceCents: input.finalPriceCents,
      ...(input.finalPriceIncludesTax === undefined ? {} : { finalPriceIncludesTax: input.finalPriceIncludesTax }),
      costPriceCents: input.costPriceCents ?? null,
      freightPerBoxCents: input.freightPerBoxCents ?? null,
      remark: input.remark ?? '',
      packaging: packagingPayload(input.packaging),
    }),
  }).then((result) => result.items.map(mapCustomerProduct));
}

export function importCustomerProduct(customerId: number, systemProductId: number) {
  return request<SharedCustomerProduct>(`/api/customers/${customerId}/products/from-library`, { method: 'POST', body: JSON.stringify({ systemProductId }) })
    .then(mapCustomerProduct);
}

export function importCustomerProductWithInput(customerId: number, systemProductId: number, product: CustomerProductSaveInput) {
  return request<SharedCustomerProduct>(`/api/customers/${customerId}/products/from-library/complete`, {
    method: 'POST',
    body: JSON.stringify({ systemProductId, ...customerProductInput(product) }),
  }).then(mapCustomerProduct);
}

export async function uploadCustomerProductImage(id: number, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<SharedCustomerProduct>(`/api/customer-products/${id}/images`, { method: 'POST', body: form }).then(mapCustomerProduct);
}

export function deleteCustomerProductImage(id: number) {
  return request<SharedCustomerProduct | null>(`/api/customer-products/${id}/images`, { method: 'DELETE' }).then((value) => value ? mapCustomerProduct(value) : value);
}

export async function uploadCustomerProductAttachment(id: number, file: File, category: string) {
  const form = new FormData();
  form.append('file', file);
  return request<CustomerProductAttachment>(`/api/customer-products/${id}/attachments?category=${encodeURIComponent(category)}`, { method: 'POST', body: form });
}

export function deleteCustomerProductAttachment(id: number, attachmentId: number) {
  return request<null>(`/api/customer-products/${id}/attachments/${attachmentId}`, { method: 'DELETE' });
}

export function updateCustomerProductAttachmentCategory(id: number, attachmentId: number, category: string) {
  return request<CustomerProductAttachment>(`/api/customer-products/${id}/attachments/${attachmentId}`, { method: 'PATCH', body: JSON.stringify({ category }) });
}

export function updateCustomerProduct(id: number, product: CustomerProductSaveInput) {
  return request<SharedCustomerProduct>(`/api/customer-products/${id}`, { method: 'PUT', body: JSON.stringify(customerProductInput(product)) })
    .then(mapCustomerProduct);
}

export function deleteCustomerProduct(id: number) {
  return request<null>(`/api/customer-products/${id}`, { method: 'DELETE' });
}

export function deleteCustomerProducts(customerId: number, ids: number[]) {
  return request<{ deletedCount: number }>(`/api/customers/${customerId}/products/batch-delete`, { method: 'POST', body: JSON.stringify({ ids }) });
}

/** 备货模块补关联：建立客户产品与系统产品的映射并写入报供名称；systemProductId 传 null 表示清除映射。 */
export function linkCustomerProductToSystem(id: number | string, systemProductId: number | null, supplierProductName: string) {
  return request<SharedCustomerProduct>(`/api/customer-products/${id}/link`, { method: 'POST', body: JSON.stringify({ systemProductId, supplierProductName }) })
    .then(mapCustomerProduct);
}

/** 备货模块补关联（平台订单行）：商品不在 1688 商品列表时手动关联系统产品，同商品同规格自动生效。 */
export function linkPlatformOrderItem(itemId: number | string, systemProductId: number) {
  return request<{ itemId: number; linkedCount: number }>(`/api/platform/1688/order-items/${itemId}/link`, { method: 'POST', body: JSON.stringify({ systemProductId }) });
}

export function getStockPreparation(date: string | 'all', channel?: string) {
  const query = new URLSearchParams({ date });
  if (channel) query.set('channel', channel);
  return request<StockPreparation>(`/api/stock/preparation?${query.toString()}`);
}

export function getStockConfirmations(params: { date?: string; channel?: string; supplier?: string; limit?: number } = {}) {
  const query = new URLSearchParams();
  if (params.date) query.set('date', params.date);
  if (params.channel) query.set('channel', params.channel);
  if (params.supplier) query.set('supplier', params.supplier);
  if (params.limit) query.set('limit', String(params.limit));
  return request<StockConfirmation[]>(`/api/stock/confirmations${query.size ? `?${query.toString()}` : ''}`);
}

export function confirmSupplierStock(input: StockConfirmationInput) {
  return request<StockConfirmationResult>('/api/stock/confirmations', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 按产品+规格+数量确认备货：服务端按下单时间分配到订单行。 */
export function confirmStockItem(input: StockItemConfirmInput) {
  return request<StockConfirmationResult>('/api/stock/item-confirm', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 撤销一笔有分配明细的备货确认（涉及订单必须都还在待备货）。 */
export function undoStockConfirmation(id: number) {
  return request<StockConfirmation>(`/api/stock/confirmations/${id}/undo`, { method: 'POST' });
}

/** 备货表就地改名：写客户产品/系统产品的报供名称，返回更新的源头条数。 */
export function renameStockItemName(input: StockRenameInput) {
  return request<{ customerProducts: number; products: number; orderItems?: number; itemName: string }>('/api/stock/item-name', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

/** 备货表可选的供应商名称（已有系统/临时/图册供应商候选）。 */
export function getStockSuppliers() {
  return request<string[]>('/api/stock/suppliers');
}

/** 为未关联系统产品的订单行（或配件行）临时指定供应商与报供产品名/规格，不建系统产品。 */
export function assignStockItemSupplier(input: StockSupplierAssignInput) {
  return request<StockSupplierAssignResult>('/api/stock/item-supplier', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 解除订单行的临时供应商归属，回到未关联/配件分组。 */
export function clearStockItemSupplier(input: StockSupplierClearInput) {
  return request<StockSupplierClearResult>('/api/stock/item-supplier', {
    method: 'DELETE',
    body: JSON.stringify(input),
  });
}

function parseDimensionTriplet(value: string) {
  const values = value.match(/[0-9]+(?:\.[0-9]+)?/g)?.map(Number) ?? [];
  return values.length === 3 ? values : [0, 0, 0];
}
function packagingToInput(row: PackagingOption) {
  const [outerLength, outerWidth, outerHeight] = parseDimensionTriplet(row.outerSize || `${row.length ?? ''}×${row.width ?? ''}×${row.height ?? ''}`);
  const id = /^\d+$/.test(row.id) ? Number(row.id) : undefined;
  const imageIds = (row.images ?? []).filter((image) => !image.file && /^\d+$/.test(image.id)).map((image) => Number(image.id));
  return { id, imageIds, name: row.name.trim(), innerSize: row.innerSize.trim(), innerWeight: Math.max(0, Number(row.innerWeight || 0)), outerSize: row.outerSize.trim(), outerWeight: Math.max(0, Number(row.outerWeight || 0)), packCount: Math.max(1, Math.trunc(row.packSize)), purchasePrice: row.purchasePrice.trim() ? Math.max(0, Number(row.purchasePrice)) : null, outerLength, outerWidth, outerHeight };
}
export function productToInput(product: ProductRecord) { return { name: product.name.trim(), sku: product.sku.trim(), specification: product.specification.trim(), parameters: product.parameters ?? '', category: product.category, purchasePrice: Number(product.purchasePrice || 0), supplier: product.supplier, colors: product.colors, batteryPlugs: product.batteryPlugs, batteryVoltage: product.batteryVoltage, accessories: product.accessories, remark: product.remark, status: normalizeProductStatus(product.status), purchaseQuotes: product.purchaseQuotes, packaging: product.packaging.map(packagingToInput),
  // 配件清单只在这次真的动过（增/删/改）时才写：没动过的产品保持「未固化」，详情与计算器继续沿用类目默认；动过并保存后即固化为本产品自己的清单（含删空）。
  ...(product.accessoryPricesTouched ? { accessoryPrices: product.accessoryPrices ?? [] } : {}),
  // 套装组成：编辑器草稿带 components 时整表覆盖（空数组表示清空），未带则保持原样。
  ...(product.components !== undefined ? { components: product.components.map((item: ProductComponentInput) => ({ name: item.name.trim(), specification: (item.specification ?? '').trim(), quantityPerUnit: Math.max(1, Math.trunc(Number(item.quantityPerUnit) || 1)), systemProductId: item.systemProductId == null ? null : Number(item.systemProductId) })) } : {}),
}; }
export function saveProduct(product: ProductRecord) { return request<ProductApiRecord>('/api/products', { method: 'POST', body: JSON.stringify(productToInput(product)) }); }
export function updateProduct(id: string, product: ProductRecord) { return request<ProductApiRecord>(`/api/products/${id}`, { method: 'PUT', body: JSON.stringify(productToInput(product)) }); }
export function deleteProduct(id: string) { return request(`/api/products/${id}`, { method: 'DELETE' }); }

/** 电池价格矩阵（设置页维护；行=容量、列=节数）。 */
export function getBatteryPriceMatrix(): Promise<BatteryPriceMatrix> {
  const cached = pricingSettingsCache.matrix();
  if (cached) return Promise.resolve(cached);
  return request<BatteryPriceMatrix>('/api/settings/battery-price-matrix').then((value) => { pricingSettingsCache.setMatrix(value); return value; });
}

export function saveBatteryPriceMatrix(matrix: BatteryPriceMatrix): Promise<BatteryPriceMatrix> {
  return request<BatteryPriceMatrix>('/api/settings/battery-price-matrix', { method: 'PUT', body: JSON.stringify(matrix) }).then((value) => { pricingSettingsCache.setMatrix(value); return value; });
}

/** 体积重参数（cm³/kg）：运费自动预估用，所有产品共用，默认 8000。 */
export function getVolumeDivisor(): Promise<number> {
  const cached = pricingSettingsCache.divisor();
  if (cached !== undefined) return Promise.resolve(cached);
  return request<{ divisor: number }>('/api/settings/volume-divisor').then((result) => { pricingSettingsCache.setDivisor(result.divisor); return result.divisor; });
}

export function saveVolumeDivisor(divisor: number): Promise<number> {
  return request<{ divisor: number }>('/api/settings/volume-divisor', { method: 'PUT', body: JSON.stringify({ divisor }) }).then((result) => { pricingSettingsCache.setDivisor(result.divisor); return result.divisor; });
}

/** 充电器价格清单（设置页维护；名称 + 单价）。 */
export function getChargerPrices(): Promise<AccessoryPrice[]> {
  const cached = pricingSettingsCache.chargers();
  if (cached) return Promise.resolve(cached);
  return request<{ items: AccessoryPrice[] }>('/api/settings/charger-prices').then((result) => { pricingSettingsCache.setChargers(result.items); return result.items; });
}

export function saveChargerPrices(items: AccessoryPrice[]): Promise<AccessoryPrice[]> {
  return request<{ items: AccessoryPrice[] }>('/api/settings/charger-prices', { method: 'PUT', body: JSON.stringify({ items }) }).then((result) => { pricingSettingsCache.setChargers(result.items); return result.items; });
}

/** 类目配件：按产品分类共享（如电锤的钻头，同类目所有产品可用）。 */
export function getCategoryAccessoryPrices(category: string): Promise<AccessoryPrice[]> {
  return request<{ items: AccessoryPrice[] }>(`/api/settings/category-accessory-prices?category=${encodeURIComponent(category)}`).then((result) => result.items);
}

export function saveCategoryAccessoryPrices(category: string, items: AccessoryPrice[]): Promise<AccessoryPrice[]> {
  return request<{ items: AccessoryPrice[] }>('/api/settings/category-accessory-prices', { method: 'PUT', body: JSON.stringify({ category, items }) }).then((result) => result.items);
}

/** 算价方案：每次保存新增一条历史，列表按时间倒序。 */
export interface PricePlanRecord {
  id: number;
  productId: number;
  name: string;
  markupPercent: number;
  totalCost: number;
  salePrice: number;
  targetPrice: number | null;
  createdAt: string;
  items: Array<{ id: number; name: string; qty: number; unitPrice: number; amount: number }>;
  /** 矩阵口径的参数快照；旧方案为 null（只按明细回显）。 */
  params: PricePlanParams | null;
}

export function listPricePlans(productId: string): Promise<PricePlanRecord[]> {
  return request<{ items: PricePlanRecord[] }>(`/api/products/${productId}/price-plans`).then((result) => result.items);
}

export function savePricePlan(productId: string, input: { name: string; markupPercent: number; targetPrice: number | null; items: PricePlanItemInput[]; params: PricePlanParams }): Promise<PricePlanRecord> {
  return request<PricePlanRecord>(`/api/products/${productId}/price-plans`, { method: 'POST', body: JSON.stringify(input) });
}

export function deletePricePlan(productId: string, planId: number) {
  return request<{ deleted: boolean }>(`/api/products/${productId}/price-plans/${planId}`, { method: 'DELETE' });
}
/** 在售 ↔ 停售。只切状态，产品资料与更新时间都不动。 */
export function setProductStatus(id: string, status: 'active' | 'discontinued') {
  return request<ProductApiRecord>(`/api/products/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) });
}
export async function uploadProductAttachment(productId: string, file: File, category: string, onProgress?: (percent: number | undefined) => void) {
  const form = new FormData();
  form.append('file', file);
  return xhrUpload<ProductAttachmentApiRecord>(`/api/products/${productId}/attachments?category=${encodeURIComponent(category)}`, form, { onProgress, timeoutMs: 10 * 60_000, stallMs: 60_000 });
}
export function updateProductAttachmentCategory(productId: string, attachmentId: string, category: string) {
  return request<ProductAttachmentApiRecord>(`/api/products/${productId}/attachments/${attachmentId}`, { method: 'PATCH', body: JSON.stringify({ category }) });
}
export function deleteProductAttachment(productId: string, attachmentId: string) {
  return request<null>(`/api/products/${productId}/attachments/${attachmentId}`, { method: 'DELETE' });
}
export async function uploadProductImage(id: string, file: File, category = '', note = '', onProgress?: (percent: number | undefined) => void) {
  const form = new FormData();
  form.append('file', file);
  const search = new URLSearchParams();
  if (category) search.set('category', category);
  if (note) search.set('note', note);
  const query = search.toString();
  return xhrUpload<ProductImageApiRecord>(`/api/products/${id}/images${query ? `?${query}` : ''}`, form, { onProgress, timeoutMs: 10 * 60_000, stallMs: 60_000 });
}
export function updateProductImage(productId: string, imageId: string, patch: { category?: string; note?: string }) {
  return request<ProductImageApiRecord>(`/api/products/${productId}/images/${imageId}`, { method: 'PATCH', body: JSON.stringify(patch) });
}
export function deleteProductImage(productId: string, imageId: string) { return request(`/api/products/${productId}/images/${imageId}`, { method: 'DELETE' }); }
export function reorderProductImages(productId: string, imageIds: number[]) { return request<null>(`/api/products/${productId}/images/order`, { method: 'PUT', body: JSON.stringify({ imageIds }) }); }
export async function uploadProductPackagingImage(productId: string, packagingId: string, file: File, onProgress?: (percent: number | undefined) => void) {
  const form = new FormData();
  form.append('file', file);
  return xhrUpload(`/api/products/${productId}/packaging/${packagingId}/images`, form, { onProgress, timeoutMs: 10 * 60_000, stallMs: 60_000 });
}
export function deleteProductPackagingImage(productId: string, packagingId: string, imageId: string) {
  return request(`/api/products/${productId}/packaging/${packagingId}/images/${imageId}`, { method: 'DELETE' });
}

/** 产品视频上传：大文件用"长超时 + 断流检测"，传 200MB 时不再被固定超时砍断。 */
export async function uploadProductVideo(productId: string, file: File, onProgress?: (percent: number | undefined) => void) {
  const form = new FormData();
  form.append('file', file);
  return xhrUpload<{ id: number }>(`/api/products/${productId}/videos`, form, { onProgress, timeoutMs: 30 * 60_000, stallMs: 60_000 });
}
export function deleteProductVideo(productId: string, videoId: string) {
  return request<null>(`/api/products/${productId}/videos/${videoId}`, { method: 'DELETE' });
}
export function getLabels(orderId: number | string) { return request<{ labels: Array<Record<string, unknown>> }>(`/api/orders/${orderId}/labels`); }
export function mergeLabels(orderId: number | string, labelIds: Array<number | string>) {
  return request<{ labels: Array<Record<string, unknown>> }>('/api/carton-labels/merge', {
    method: 'POST',
    body: JSON.stringify({ orderId: Number(orderId), labelIds: labelIds.map(Number) }),
  });
}
export function saveLabels(orderId: number | string, labels: unknown[]) {
  const normalized = labels.map((raw) => {
    const label = raw as Record<string, unknown>;
    const lines = Array.isArray(label.lines) ? label.lines : Array.isArray(label.items) ? label.items : [];
    const rawBoxRemark = label.boxRemark;
    return {
      boxNo: Number(label.cartonNo ?? label.boxNo ?? 0),
      manualEdited: Boolean(label.manuallyEdited ?? label.manualEdited),
      ...(rawBoxRemark === undefined ? {} : { boxRemark: String(rawBoxRemark) }),
      items: lines.map((rawLine) => {
        const line = rawLine as Record<string, unknown>;
        return { orderItemId: line.orderItemId == null ? null : Number(line.orderItemId), name: String(line.name ?? line.productName ?? ''), sku: String(line.sku ?? ''), specification: String(line.specification ?? line.spec ?? ''), packCount: Number(line.packSize ?? line.packCount ?? 1), boxCount: Number(line.boxCount ?? 1), totalCount: Number(line.quantity ?? line.totalCount ?? 0), remark: '' };
      }),
    };
  });
  return request<{ labels: Array<Record<string, unknown>> }>(`/api/orders/${orderId}/labels`, { method: 'PUT', body: JSON.stringify({ labels: normalized }) });
}
/** 恢复自动方案：由服务端按当前装箱规则重建（快递整单一张、配件不占箱）。 */
export function restoreAutoLabels(orderId: number | string) {
  return request<{ labels: Array<Record<string, unknown>> }>(`/api/orders/${orderId}/labels/restore-auto`, { method: 'POST' });
}
export function recordPrintHistory(orderIds: number[], labels: unknown[], actionType: 'print' | 'first-print' = 'print') { return request('/api/labels/print-history', { method: 'POST', body: JSON.stringify({ orderIds, labels, actionType }) }); }

export interface ShippingBatch { id: number; batchNo: string; status: string; orderIds: number[]; text: string; }
export function getEligibleOrders() { return request<ApiOrderRow[]>('/api/shipping/eligible-orders'); }
export function createShippingBatch(orderIds: number[]) { return request<ShippingBatch>('/api/shipping/batches', { method: 'POST', body: JSON.stringify({ orderIds }) }); }
export function updateOrderTracking(id: number | string, trackingNo: string) { return request<{ id: number; trackingNo: string }>(`/api/orders/${id}/tracking`, { method: 'PATCH', body: JSON.stringify({ trackingNo }) }); }

/** 发货时选择的物流公司（1688 发货回传用）：保存公司编码与名称快照。 */
export function updateOrderLogisticsCompany(id: number | string, companyCode: string, companyName: string) {
  return request<{ id: number; logisticsCompanyCode: string; logisticsCompanyName: string }>(`/api/orders/${id}/logistics-company`, { method: 'PATCH', body: JSON.stringify({ companyCode, companyName }) });
}

/** 渠道（物流方式）内联切换：快递 = courier，物流 = offline。 */
export function updateOrderLogisticsMethod(id: number | string, logisticsMethod: string) {
  return request<{ id: number; logisticsMethod: string }>(`/api/orders/${id}/logistics-method`, { method: 'PATCH', body: JSON.stringify({ logisticsMethod }) });
}

export function updateShippingTracking(batchId: number, orderId: number, trackingNo: string) { return request(`/api/shipping/batches/${batchId}/orders/${orderId}`, { method: 'PUT', body: JSON.stringify({ trackingNo }) }); }
export function getShippingBatchText(batchId: number) { return request<{ text: string }>(`/api/shipping/batches/${batchId}/text`); }
export function confirmShippingBatch(batchId: number) { return request(`/api/shipping/batches/${batchId}/confirm`, { method: 'POST' }); }
export function confirmShippingDirect(orders: Array<{ orderId: number; trackingNo: string }>) {
  return request<{ id: number; batchNo: string; status: string }>('/api/shipping/confirm', { method: 'POST', body: JSON.stringify({ orders }) });
}
export function confirmPartialShipments(orders: PartialShipmentEntryInput[]) {
  return request<{ batchId: number; shipments: ShipmentRecord[]; platformPushes?: PlatformShipmentPushResult[] }>('/api/shipping/partial', { method: 'POST', body: JSON.stringify({ orders }) });
}
export function getOrderShipments(orderId: number | string) {
  return request<ShipmentRecord[]>(`/api/shipping/orders/${orderId}/shipments`);
}
export function voidShipment(shipmentId: number | string) {
  return request<{ orderId: number }>(`/api/shipping/shipments/${shipmentId}`, { method: 'DELETE' });
}
export function downloadShipmentPdf(shipmentId: number | string) {
  return requestBlob(`/api/shipping/shipments/${shipmentId}/pdf`);
}
export function downloadOrderShippingListPreview(orderId: number | string, input: { trackingNo: string; items: Array<{ orderItemId: number; quantity: number }> }) {
  return requestBlob(`/api/shipping/orders/${orderId}/list-preview`, { method: 'POST', body: JSON.stringify(input) });
}
export function downloadShippingBatchPdf(batchId: number | string) {
  return requestBlob(`/api/shipping/batches/${batchId}/pdf`);
}

export async function uploadPaymentProof(orderId: number | string, file: File, note = '') {
  const form = new FormData();
  form.append('file', file);
  form.append('note', note);
  return request(`/api/orders/${orderId}/payment-proofs`, { method: 'POST', body: form });
}
export function deletePaymentProof(id: number | string) { return request(`/api/payment-proofs/${id}`, { method: 'DELETE' }); }

export interface ApiFinanceDetail {
  order: Record<string, unknown>;
  finance: OrderFinanceSummary;
  profit: import('../shared/order-profit').OrderProfitSummary;
  proofs: Array<PaymentProofRecord & { url: string }>;
  receipts: FinanceReceipt[];
  refunds: FinanceRefund[];
  invoices: Array<FinanceInvoice & { files: Array<FinanceInvoiceFile & { url: string }> }>;
}

export interface FinanceListParams extends FinanceListFilters {
  q?: string;
}

export function listCompanies(includeInactive = false) {
  return request<{ items: Company[] }>(`/api/finance/companies${includeInactive ? '?includeInactive=1' : ''}`);
}
export function createCompany(input: CompanySaveInput) {
  return request<Company>('/api/finance/companies', { method: 'POST', body: JSON.stringify(input) });
}
export function updateCompany(id: number, input: CompanySaveInput) {
  return request<Company>(`/api/finance/companies/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}
export function deleteCompany(id: number) {
  return request<{ id: number }>(`/api/finance/companies/${id}`, { method: 'DELETE' });
}
export async function uploadCompanyAttachment(id: number, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<CompanyAttachment>(`/api/finance/companies/${id}/attachments`, { method: 'POST', body: form });
}
export function deleteCompanyAttachment(id: number, attachmentId: number) {
  return request<null>(`/api/finance/companies/${id}/attachments/${attachmentId}`, { method: 'DELETE' });
}
export function listCompanyStats(month?: string, channel?: string) {
  const query = new URLSearchParams();
  if (month) query.set('month', month);
  if (channel) query.set('channel', channel);
  const qs = query.toString();
  return request<{ items: CompanyStatsRow[] }>(`/api/finance/companies/stats${qs ? `?${qs}` : ''}`);
}
export function listCompanyBreakdown(month?: string, channel?: string) {
  const query = new URLSearchParams();
  if (month) query.set('month', month);
  if (channel) query.set('channel', channel);
  const qs = query.toString();
  return request<{ items: CompanyReceiptBreakdownRow[] }>(`/api/finance/receipts/by-company${qs ? `?${qs}` : ''}`);
}
export function lookupFinanceOrders(orderNo: string, channel?: string) {
  const query = new URLSearchParams({ orderNo });
  if (channel) query.set('channel', channel);
  return request<{ items: FinanceOrderLookupRow[] }>(`/api/finance/orders/lookup?${query.toString()}`);
}
export function listFinanceProofs(filters: FinanceProofListFilters = {}) {
  const query = new URLSearchParams();
  if (filters.month) query.set('month', filters.month);
  if (filters.channel) query.set('channel', filters.channel);
  if (filters.companyId != null) query.set('companyId', String(filters.companyId));
  if (filters.companyIds?.length) query.set('companyIds', filters.companyIds.join(','));
  if (filters.includeUnassignedCompany) query.set('includeUnassignedCompany', '1');
  if (filters.status) query.set('status', filters.status);
  if (filters.statuses?.length) query.set('statuses', filters.statuses.join(','));
  if (filters.query?.trim()) query.set('q', filters.query.trim());
  if (filters.limit != null) query.set('limit', String(filters.limit));
  return request<{ items: FinanceProofListRow[] }>(`/api/finance/proofs?${query.toString()}`);
}

export interface ReconciliationAging {
  notDueCents: number;
  overdue30Cents: number;
  overdue60Cents: number;
  overdue90Cents: number;
  overdue90PlusCents: number;
}

export interface ReconciliationCustomer extends ReconciliationAging {
  customerId: number | null;
  customerName: string;
  creditLimitCents: number;
  outstandingCents: number;
  overdueCents: number;
  oldestOverdueDays: number;
  lastReceiptAt: string;
  orderCount: number;
}

export interface ReconciliationSummary extends ReconciliationAging {
  outstandingCents: number;
  overdueCents: number;
  oldestOverdueDays: number;
}

export interface CustomerStatement extends ReconciliationAging {
  customerId: number;
  customerName: string;
  creditLimitCents: number;
  from: string;
  to: string;
  openingCents: number;
  periodReceivableCents: number;
  periodReceiptCents: number;
  closingCents: number;
  overdueCents: number;
  orders: Array<{ orderId: number; orderNo: string; lastShippedAt: string; dueDate: string; overdueDays: number; receivableCents: number; receivedCents: number; outstandingCents: number }>;
  receipts: Array<{ orderId: number; orderNo: string; receivedAt: string; amountCents: number; paymentMethod: string; note: string; kind?: 'receipt' | 'refund' }>;
}

export function getReconciliation() {
  return request<{ items: ReconciliationCustomer[]; totals: ReconciliationSummary }>('/api/finance/reconciliation');
}

export function getCustomerStatement(customerId: number | string, from: string, to: string) {
  return request<CustomerStatement>(`/api/finance/reconciliation/${customerId}?from=${from}&to=${to}`);
}

export function downloadReconciliationPdf(customerId: number | string, from: string, to: string) {
  return requestBlob(`/api/finance/reconciliation/${customerId}/pdf?from=${from}&to=${to}`);
}

export function listFinanceOrders(params: FinanceListParams = {}) {
  const query = new URLSearchParams();
  const values = { ...params, query: params.q ?? params.query };
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '' && key !== 'q') query.set(key, String(value));
  });
  return request<FinanceListResult>(`/api/finance/orders?${query.toString()}`);
}

export interface LogisticsFeeOrder {
  orderId: number;
  orderNo: string;
  customerName: string;
  recipientName: string;
  quantity: number;
  allocatedCents: number | null;
}

/** 一个物流单号（包裹）一条费用；合并发货的多个订单在同一组里。 */
export interface LogisticsFeeGroup {
  trackingNo: string;
  shippedAt: string;
  recipientName: string;
  recipientInfo: string;
  feeCents: number | null;
  note: string;
  totalQuantity: number;
  /** 该包裹的发货箱数合计（合并发货时多单相加）。 */
  shippedBoxes: number;
  orders: LogisticsFeeOrder[];
}

export interface LogisticsFeeListResult {
  groups: LogisticsFeeGroup[];
  total: number;
  page: number;
  pageSize: number;
}

export function listLogisticsFees(params: { dateFrom?: string; dateTo?: string; q?: string; page?: number; pageSize?: number } = {}) {
  const query = new URLSearchParams();
  if (params.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params.dateTo) query.set('dateTo', params.dateTo);
  if (params.q?.trim()) query.set('q', params.q.trim());
  query.set('page', String(params.page ?? 1));
  query.set('pageSize', String(params.pageSize ?? 50));
  return request<LogisticsFeeListResult>(`/api/finance/logistics-fees?${query.toString()}`);
}

export function saveLogisticsFee(trackingNo: string, feeCents: number, note = '') {
  return request<{ trackingNo: string; feeCents: number; note: string }>(`/api/finance/logistics-fees/${encodeURIComponent(trackingNo)}`, {
    method: 'PUT',
    body: JSON.stringify({ feeCents, note }),
  });
}

export function deleteLogisticsFee(trackingNo: string) {
  return request<{ removed: boolean }>(`/api/finance/logistics-fees/${encodeURIComponent(trackingNo)}`, { method: 'DELETE' });
}

export function getOrderFinance(orderId: number | string) {
  return request<ApiFinanceDetail>(`/api/finance/orders/${orderId}`);
}

export function addFinanceOnlineReceipt(orderId: number | string, input: { receivedAt: string; amountCents: number }) {
  return request<ApiFinanceDetail>(`/api/finance/orders/${orderId}/receipts`, { method: 'POST', body: JSON.stringify(input) });
}

export function voidFinanceOnlineReceipt(orderId: number | string, receiptId: number) {
  return request<ApiFinanceDetail>(`/api/finance/orders/${orderId}/receipts/${receiptId}`, { method: 'DELETE' });
}

export function listFinanceRefunds(orderId: number | string) {
  return request<{ items: FinanceRefund[] }>(`/api/finance/orders/${orderId}/refunds`);
}
export function createFinanceRefund(orderId: number | string, input: { refundedAt: string; amountCents: number; paymentMethod?: string; reason?: string; note?: string }) {
  return request<FinanceRefund>(`/api/finance/orders/${orderId}/refunds`, { method: 'POST', body: JSON.stringify(input) });
}
export function updateFinanceRefund(id: number, input: Record<string, unknown>) {
  return request<FinanceRefund>(`/api/finance/refunds/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}
export function deleteFinanceRefund(id: number) {
  return request<FinanceRefund>(`/api/finance/refunds/${id}`, { method: 'DELETE' });
}

export async function uploadFinanceProof(orderId: number | string, file: File, input: { paymentDate?: string; amountCents?: number; paymentMethod?: string; payerName?: string; transactionNo?: string; note?: string }) {
  const form = new FormData();
  form.append('file', file);
  Object.entries(input).forEach(([key, value]) => { if (value !== undefined) form.append(key, String(value)); });
  return request<PaymentProofRecord & { url: string }>(`/api/finance/orders/${orderId}/proofs`, { method: 'POST', body: form });
}

export function updateFinanceProof(id: number, input: Record<string, unknown>) { return request<PaymentProofRecord & { url: string }>(`/api/finance/proofs/${id}`, { method: 'PUT', body: JSON.stringify(input) }); }
export function approveFinanceProof(id: number, payeeName = '') { return request<ApiFinanceDetail>(`/api/finance/proofs/${id}/approve`, { method: 'POST', body: JSON.stringify({ payeeName }) }); }
export function listReceivedByPayee(params: { month?: string; dateFrom?: string; dateTo?: string; channel?: OrderChannel; q?: string } = {}) {
  const query = new URLSearchParams();
  if (params.month) query.set('month', params.month);
  if (params.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params.dateTo) query.set('dateTo', params.dateTo);
  if (params.channel) query.set('channel', params.channel);
  if (params.q?.trim()) query.set('q', params.q.trim());
  const suffix = query.toString();
  return request<PayeeBreakdownResult>(`/api/finance/receipts/by-payee${suffix ? `?${suffix}` : ''}`);
}
export function rejectFinanceProof(id: number, note: string) { return request<ApiFinanceDetail>(`/api/finance/proofs/${id}/reject`, { method: 'POST', body: JSON.stringify({ note }) }); }
export function voidFinanceProof(id: number, note: string) { return request<ApiFinanceDetail>(`/api/finance/proofs/${id}/void`, { method: 'POST', body: JSON.stringify({ note }) }); }
export function deleteFinanceProof(id: number) { return request<PaymentProofRecord>(`/api/finance/proofs/${id}`, { method: 'DELETE' }); }
export function createFinanceInvoice(orderId: number, input: Record<string, unknown>) { return request<FinanceInvoice>(`/api/finance/orders/${orderId}/invoices`, { method: 'POST', body: JSON.stringify(input) }); }
export function updateFinanceInvoice(id: number, input: Record<string, unknown>) { return request<FinanceInvoice>(`/api/finance/invoices/${id}`, { method: 'PUT', body: JSON.stringify(input) }); }
export function submitFinanceInvoice(id: number) { return request<FinanceInvoice>(`/api/finance/invoices/${id}/submit`, { method: 'POST', body: JSON.stringify({}) }); }
export function issueFinanceInvoice(id: number, input: Record<string, unknown>) { return request<FinanceInvoice>(`/api/finance/invoices/${id}/issue`, { method: 'POST', body: JSON.stringify(input) }); }
export function sendFinanceInvoice(id: number) { return request<FinanceInvoice>(`/api/finance/invoices/${id}/send`, { method: 'POST', body: JSON.stringify({}) }); }
export function voidFinanceInvoice(id: number, note: string) { return request<FinanceInvoice>(`/api/finance/invoices/${id}/void`, { method: 'POST', body: JSON.stringify({ note }) }); }
export async function uploadFinanceInvoiceFile(id: number, file: File) {
  const form = new FormData(); form.append('file', file);
  return request<FinanceInvoiceFile & { url: string }>(`/api/finance/invoices/${id}/files`, { method: 'POST', body: form });
}
export function deleteFinanceInvoiceFile(id: number) { return request<FinanceInvoiceFile>(`/api/finance/invoice-files/${id}`, { method: 'DELETE' }); }

export interface BackupResult {
  fileName: string;
  createdAt: string;
  recordCounts: Record<string, number>;
  downloadUrl: string;
}

export function getServiceVersion() {
  return request<{ status: string; version: string; buildTime: string | null; gitCommit: string | null; mode: 'production' | 'development'; environment: WorkbenchEnvironment }>('/health');
}

export function createBackup() { return request<BackupResult>('/api/backups', { method: 'POST' }); }

export interface AutoBackupFileInfo {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
}

export interface AutoBackupSettings {
  directory: string;
  keepCount: number;
}

export interface AutoBackupStatus {
  enabled: boolean;
  running: boolean;
  todayDone: boolean;
  lastBackupAt: string | null;
  lastResult: 'success' | 'failed' | null;
  lastError: string | null;
  keepCount: number;
  directory: string;
  files: AutoBackupFileInfo[];
}

export function getAutoBackupStatus() { return request<AutoBackupStatus>('/api/backups/auto/status'); }
export function runAutoBackupNow() { return request<BackupResult & { createdAt: string }>('/api/backups/auto/run', { method: 'POST' }); }
export function getAutoBackupSettings() { return request<AutoBackupSettings>('/api/backups/auto/settings'); }
export function updateAutoBackupSettings(input: Partial<AutoBackupSettings>) { return request<AutoBackupSettings>('/api/backups/auto/settings', { method: 'PUT', body: JSON.stringify(input) }); }
export async function previewBackup(file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<{ formatVersion: number; createdAt: string; recordCounts: Record<string, number>; attachments: string[] }>('/api/backups/preview', { method: 'POST', body: form });
}
export async function restoreBackup(file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<{ restoredAt: string; safetyBackup: BackupResult }>('/api/backups/restore', { method: 'POST', body: form });
}

export interface QuotationListParams {
  status?: 'all' | QuotationStatus;
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface SalesDocumentListParams {
  documentStatus?: 'all' | SalesDocumentStatus;
  paymentStatus?: 'all' | PaymentStatus;
  q?: string;
  page?: number;
  pageSize?: number;
}

type DocumentSaveBody = FormData | QuotationSaveInput | SalesDocumentSaveInput | Record<string, unknown>;

function documentRequestBody(body: DocumentSaveBody): BodyInit {
  return body instanceof FormData ? body : JSON.stringify(body);
}

function appendListParams(
  params: { q?: string; page?: number; pageSize?: number },
  query = new URLSearchParams(),
): URLSearchParams {
  if (params.q?.trim()) query.set('q', params.q.trim());
  query.set('page', String(params.page ?? 1));
  query.set('pageSize', String(params.pageSize ?? 50));
  return query;
}

export function listQuotations(params: QuotationListParams = {}) {
  const query = new URLSearchParams();
  if (params.status && params.status !== 'all') query.set('status', params.status);
  appendListParams(params, query);
  return request<ListResponse<QuotationSummary>>(`/api/quotations?${query.toString()}`);
}

export function getQuotation(id: number | string) {
  return request<QuotationDetail>(`/api/quotations/${id}`);
}

export function createQuotation(input: FormData | QuotationSaveInput | Record<string, unknown>) {
  return request<QuotationDetail>('/api/quotations', { method: 'POST', body: documentRequestBody(input) });
}

export function updateQuotation(id: number | string, input: FormData | QuotationSaveInput | Record<string, unknown>) {
  return request<QuotationDetail>(`/api/quotations/${id}`, { method: 'PUT', body: documentRequestBody(input) });
}

export function saveQuotation(input: FormData | QuotationSaveInput | Record<string, unknown>, id?: number | string) {
  return id == null ? createQuotation(input) : updateQuotation(id, input);
}

export function deleteQuotation(id: number | string, confirmed = false) {
  return request<null>(`/api/quotations/${id}`, { method: 'DELETE', body: JSON.stringify({ confirmed }) });
}

export function setQuotationStatus(id: number | string, status: QuotationStatus) {
  return request<QuotationDetail>(`/api/quotations/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

export function downloadQuotationPdf(id: number | string) {
  return requestBlob(`/api/quotations/${id}/pdf`);
}

export function copyQuotationToSales(id: number | string) {
  return request<SalesDocumentDetail>(`/api/quotations/${id}/copy-to-sales`, { method: 'POST' });
}

export function previewQuotationCustomerProductSync(quotationId: number) {
  return request<QuotationCustomerProductSyncPreview>(`/api/quotations/${quotationId}/customer-products/preview`, { method: 'POST' });
}

export function syncQuotationCustomerProducts(quotationId: number, quotationItemIds?: number[]) {
  return request<QuotationCustomerProductSyncResult>(`/api/quotations/${quotationId}/customer-products/sync`, {
    method: 'POST',
    body: JSON.stringify(quotationItemIds === undefined ? {} : { quotationItemIds }),
  });
}

export function listSalesDocuments(params: SalesDocumentListParams = {}) {
  const query = new URLSearchParams();
  if (params.documentStatus && params.documentStatus !== 'all') query.set('documentStatus', params.documentStatus);
  if (params.paymentStatus && params.paymentStatus !== 'all') query.set('paymentStatus', params.paymentStatus);
  appendListParams(params, query);
  return request<ListResponse<SalesDocumentSummary>>(`/api/sales-documents?${query.toString()}`);
}

export function getSalesDocument(id: number | string) {
  return request<SalesDocumentDetail>(`/api/sales-documents/${id}`);
}

export function createSalesDocument(input: FormData | SalesDocumentSaveInput | Record<string, unknown>) {
  return request<SalesDocumentDetail>('/api/sales-documents', { method: 'POST', body: documentRequestBody(input) });
}

export function updateSalesDocument(id: number | string, input: FormData | SalesDocumentSaveInput | Record<string, unknown>) {
  return request<SalesDocumentDetail>(`/api/sales-documents/${id}`, { method: 'PUT', body: documentRequestBody(input) });
}

export function saveSalesDocument(input: FormData | SalesDocumentSaveInput | Record<string, unknown>, id?: number | string) {
  return id == null ? createSalesDocument(input) : updateSalesDocument(id, input);
}

export function deleteSalesDocument(id: number | string, confirmed = false) {
  return request<null>(`/api/sales-documents/${id}`, { method: 'DELETE', body: JSON.stringify({ confirmed }) });
}

export function setSalesDocumentStatus(id: number | string, status: SalesDocumentStatus) {
  return request<SalesDocumentDetail>(`/api/sales-documents/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

export function listDocumentVersions(type: DocumentVersionType, id: number | string) {
  return request<DocumentVersionSummary[]>(`/api/${type === 'quotation' ? 'quotations' : 'sales-documents'}/${id}/versions`);
}

export function getDocumentVersion(type: DocumentVersionType, id: number | string, versionNo: number) {
  return request<DocumentVersionDetail>(`/api/${type === 'quotation' ? 'quotations' : 'sales-documents'}/${id}/versions/${versionNo}`);
}

export function listQuotationVersions(id: number | string) {
  return listDocumentVersions('quotation', id);
}

export function getQuotationVersion(id: number | string, versionNo: number) {
  return getDocumentVersion('quotation', id, versionNo);
}

export function listSalesDocumentVersions(id: number | string) {
  return listDocumentVersions('sales_document', id);
}

export function getSalesDocumentVersion(id: number | string, versionNo: number) {
  return getDocumentVersion('sales_document', id, versionNo);
}

export interface GeneratedOrderResult {
  id: number;
  orderNo: string;
  amountCents: number;
  shippingCents: number;
}

export async function createOrderFromSalesDocument(id: number | string): Promise<GeneratedOrderResult> {
  const detail = await request<Record<string, unknown>>(`/api/sales-documents/${id}/create-order`, { method: 'POST' });
  return {
    id: Number(detail.id),
    orderNo: String(detail.order_no ?? ''),
    amountCents: Number(detail.amount_cents ?? 0),
    shippingCents: Number(detail.shipping_cents ?? 0),
  };
}

export function downloadSalesDocumentPdf(id: number | string) {
  return requestBlob(`/api/sales-documents/${id}/pdf`);
}

export function addSalesReceipt(documentId: number | string, input: SalesReceiptInput) {
  return request<SalesReceipt>(`/api/sales-documents/${documentId}/receipts`, { method: 'POST', body: JSON.stringify(input) });
}

export function updateSalesReceipt(id: number | string, input: SalesReceiptInput) {
  return request<SalesReceipt>(`/api/sales-receipts/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteSalesReceipt(id: number | string) {
  return request<null>(`/api/sales-receipts/${id}`, { method: 'DELETE' });
}

export async function uploadSalesReceiptFile(receiptId: number | string, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<SalesReceiptFile>(`/api/sales-receipts/${receiptId}/files`, { method: 'POST', body: form });
}

export function deleteSalesReceiptFile(id: number | string) {
  return request<null>(`/api/sales-receipt-files/${id}`, { method: 'DELETE' });
}

export interface NetworkAddresses {
  addresses: string[];
  /** 内网穿透/隧道地址，手机在流量网络下使用；空字符串表示未配置。 */
  tunnelUrl: string;
  /** 当前实例是测试端还是线上，手机端二维码靠它给地址打标签。 */
  environment: WorkbenchEnvironment;
}

/** 本机局域网地址与隧道地址（供「手机连接」二维码与网络切换使用）。 */
export function getNetworkAddresses() {
  return request<NetworkAddresses>('/api/settings/network-addresses');
}

export function updateTunnelUrl(tunnelUrl: string) {
  return request<NetworkAddresses>('/api/settings/network-addresses', {
    method: 'PUT',
    body: JSON.stringify({ tunnelUrl }),
  });
}

/** 1688 卖家订单对接（只读同步）。密钥读取时为掩码，写回掩码表示不修改。 */
export interface Platform1688SettingsView {
  appKey: string;
  appSecret: string;
  accessToken: string;
  enabled: boolean;
  status?: {
    enabled: boolean;
    configured: boolean;
    running: boolean;
    lastSyncAt: string;
    lastResult: { fetched: number; created: number; updated: number; skipped: number; failed: number } | null;
    lastError: string;
    openDeadLetters: number;
  };
}

export function getPlatform1688Settings() {
  return request<Platform1688SettingsView>('/api/platform/1688/settings');
}

export function updatePlatform1688Settings(input: { appKey?: string; appSecret?: string; accessToken?: string; enabled?: boolean }) {
  return request<Platform1688SettingsView>('/api/platform/1688/settings', { method: 'PUT', body: JSON.stringify(input) });
}

export function syncPlatform1688(full = false) {
  return request<{ fetched: number; created: number; updated: number; skipped: number; failed: number }>('/api/platform/1688/sync', { method: 'POST', body: JSON.stringify({ full }) });
}

/** 1688 自联物流公司列表（发货时选择物流公司下拉）；refresh=true 强制重拉平台。 */
export function getPlatform1688LogisticsCompanies(refresh = false) {
  return request<{ companies: PlatformLogisticsCompany[]; error: string; refreshedAt: string }>(`/api/platform/1688/logistics-companies${refresh ? '?refresh=1' : ''}`);
}

/** 手动重试回传物流单号到 1688 后台。 */
export function retryPlatform1688Shipment(orderId: number | string) {
  return request<PlatformShipmentPushResult>(`/api/platform/1688/orders/${orderId}/shipment/retry`, { method: 'POST', body: '{}' });
}

export function listPlatform1688DeadLetters(includeResolved = false) {
  return request<Array<Record<string, unknown>>>(`/api/platform/1688/dead-letters${includeResolved ? '?includeResolved=1' : ''}`);
}

export function resolvePlatform1688DeadLetter(id: number) {
  return request<{ resolved: boolean }>(`/api/platform/1688/dead-letters/${id}/resolve`, { method: 'POST', body: '{}' });
}

/** 1688 商品管理：本店商品 SKU 行 + 商品级主机关联。 */
export interface PlatformProductSkuRow {
  id: number;
  product_id: string;
  spec_id: string;
  sku_id: string;
  cargo_number: string;
  title: string;
  specification: string;
  image_url: string;
  /** 商品首图（平台列表同款），卡片默认显示。 */
  main_image_url: string;
  image_relative_path: string | null;
  price_cents: number | null;
  status: string;
  system_product_id: number | null;
  system_product_name: string | null;
  system_product_sku: string | null;
}

export function listPlatform1688Products() {
  return request<PlatformProductSkuRow[]>('/api/platform/1688/products');
}

/** 改价弹窗顶部：商品当前起批量、阶梯数、报价类型与各规格平台价（只读，读失败时 ok=false）。 */
export interface PlatformProductPriceSummary {
  ok: boolean;
  error: string;
  skus: Array<{ specId: string; priceCents: number }>;
  minOrderQuantity: number;
  tierCount: number;
  /** 商品报价类型：1=SKU规格报价（可在线改价）；其它=不支持；-1=未知（读取失败）。 */
  quoteType: number;
}

export function getPlatform1688PriceSummary(productId: string) {
  return request<PlatformProductPriceSummary>(`/api/platform/1688/products/${encodeURIComponent(productId)}/price-summary`);
}

/** 审计表里的一条改价记录（弹窗底部「最近改价」用）。 */
export interface PlatformPriceChangeRow {
  id: number;
  batch_id: string;
  sku_row_id: number;
  product_id: string;
  spec_id: string;
  old_price_cents: number | null;
  new_price_cents: number;
  status: string;
  error: string;
  created_by: string;
  note: string;
  created_at: string;
}

export function listPlatform1688ProductPriceChanges(productId: string) {
  return request<PlatformPriceChangeRow[]>(`/api/platform/1688/products/${encodeURIComponent(productId)}/price-changes`);
}

export function syncPlatform1688Products() {
  return request<{ fetched: number; upserted: number }>('/api/platform/1688/products/sync', { method: 'POST', body: '{}' });
}

export function linkPlatform1688Product(id: number, systemProductId: number | null) {
  return request<{ linked: boolean }>(`/api/platform/1688/products/${id}/link`, { method: 'PUT', body: JSON.stringify({ systemProductId }) });
}

/** 商品级设置：主机关联一次覆盖全部规格。 */
export function savePlatform1688ProductSettings(productId: string, patch: { systemProductId?: number | null }) {
  return request<{ saved: boolean }>(`/api/platform/1688/products/${encodeURIComponent(productId)}/settings`, { method: 'PUT', body: JSON.stringify(patch) });
}

/** 批量回写 1688 规格售价：必须 confirm=true；返回逐条结果与批次号（审计可查）。note 为调价原因（选填）。 */
export function batchPlatform1688Price(items: Array<{ skuRowId: number; newPriceCents: number }>, confirm: boolean, note?: string) {
  return request<{ batchId: string; dryRun: boolean; results: Array<{ skuRowId: number; success: boolean; error: string }> }>('/api/platform/1688/products/batch-price', { method: 'POST', body: JSON.stringify({ items, confirm, note: note ?? '' }) });
}

export function listPlatform1688PriceChanges(batchId?: string) {
  return request<Array<Record<string, unknown>>>(`/api/platform/1688/price-changes${batchId ? `?batchId=${encodeURIComponent(batchId)}` : ''}`);
}

/** 订单标签。 */
export interface OrderTag {
  id: number;
  name: string;
  color: string;
  orderCount?: number;
}

export function listOrderTags() {
  return request<OrderTag[]>('/api/order-tags');
}

export function createOrderTag(input: { name: string; color: string }) {
  return request<OrderTag>('/api/order-tags', { method: 'POST', body: JSON.stringify(input) });
}

export function updateOrderTag(id: number, input: { name: string; color: string }) {
  return request<{ updated: boolean }>(`/api/order-tags/${id}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteOrderTag(id: number) {
  return request<{ deleted: boolean }>(`/api/order-tags/${id}`, { method: 'DELETE' });
}

export function getOrderTags(orderId: number | string) {
  return request<OrderTag[]>(`/api/orders/${orderId}/tags`);
}

export function setOrderTags(orderId: number | string, tagIds: number[]) {
  return request<{ updated: boolean }>(`/api/orders/${orderId}/tags`, { method: 'PUT', body: JSON.stringify({ tagIds }) });
}

export function batchOrderTags(orderIds: Array<number | string>, tagIds: number[], action: 'add' | 'remove' = 'add') {
  return request<{ changes: number }>('/api/orders/tags/batch', { method: 'POST', body: JSON.stringify({ orderIds, tagIds, action }) });
}

export function setOrderRemarkRead(orderId: number | string, read = true) {
  return request<{ updated: boolean }>(`/api/orders/${orderId}/remark-read`, { method: 'POST', body: JSON.stringify({ read }) });
}

export function getCompanyProfile() {
  return request<CompanySnapshot>('/api/settings/company-profile');
}

export function updateCompanyProfile(profile: Partial<CompanySnapshot>) {
  const { logoRelativePath: _ignored, ...editable } = profile;
  return request<CompanySnapshot>('/api/settings/company-profile', { method: 'PUT', body: JSON.stringify(editable) });
}

export async function uploadCompanyLogo(file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<CompanySnapshot>('/api/settings/company-profile/logo', { method: 'POST', body: form });
}

export function deleteCompanyLogo() {
  return request<CompanySnapshot>('/api/settings/company-profile/logo', { method: 'DELETE' });
}

export function getDocumentCustomerSuggestions(q = '') {
  return request<{ items: DocumentCustomerSuggestion[] }>(`/api/document-customers/suggestions?q=${encodeURIComponent(q.trim())}`)
    .then((result) => result.items);
}

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: 'admin' | 'member';
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthStatus {
  initialized: boolean;
}

export function getAuthStatus() {
  return request<AuthStatus>('/api/auth/status');
}

export function setupFirstAdmin(input: { username: string; password: string; displayName?: string }) {
  return request<{ user: AuthUser }>('/api/auth/setup', { method: 'POST', body: JSON.stringify(input) });
}

export function login(input: { username: string; password: string }) {
  return request<{ user: AuthUser }>('/api/auth/login', { method: 'POST', body: JSON.stringify(input) });
}

export function logout() {
  return request<null>('/api/auth/logout', { method: 'POST' });
}

export function fetchCurrentUser() {
  return request<{ user: AuthUser }>('/api/auth/me');
}

export function changeOwnPassword(input: { currentPassword: string; newPassword: string }) {
  return request<{ user: AuthUser }>('/api/auth/password', { method: 'PUT', body: JSON.stringify(input) });
}

export function listUsers() {
  return request<{ users: AuthUser[] }>('/api/auth/users');
}

export function createManagedUser(input: { username: string; password: string; displayName?: string; role: 'admin' | 'member' }) {
  return request<{ user: AuthUser }>('/api/auth/users', { method: 'POST', body: JSON.stringify(input) });
}

export function updateManagedUser(id: number, patch: { displayName?: string; password?: string; role?: 'admin' | 'member'; isActive?: boolean }) {
  return request<{ user: AuthUser }>(`/api/auth/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** 操作审计日志（仅管理员可查）。 */
export function listAuditLogs(filters: AuditLogFilters = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return request<AuditLogListResult>(`/api/audit-logs${query ? `?${query}` : ''}`);
}

export const getQuotationDetail = getQuotation;
export const getSalesDocumentDetail = getSalesDocument;
export const getCustomerSuggestions = getDocumentCustomerSuggestions;
export const uploadSalesReceiptProof = uploadSalesReceiptFile;
export const deleteSalesReceiptProof = deleteSalesReceiptFile;

/** 附件范围白名单，与服务端 routes/attachments.ts 保持一致。 */
export type AttachmentFileScope =
  | 'product_image'
  | 'product_packaging_image'
  | 'product_video'
  | 'product_attachment'
  | 'customer_product_attachment'
  | 'order_contract'
  | 'order_detail_image'
  | 'payment_proof'
  | 'invoice_file'
  | 'sales_receipt_file'
  | 'company_attachment'
  | 'supplier_catalog_file';

/** 修改附件显示名（扩展名由服务端锁定，只传主干或全名均可）。 */
export function renameAttachmentFile(scope: AttachmentFileScope, id: number, name: string) {
  return request<{ id: number; name: string }>(`/api/attachment-files/${scope}/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
}

export interface OtherExpensePayload {
  name: string;
  expenseDate: string;
  orderNo?: string;
  amountCents: number;
  payerName: string;
  note?: string;
  attachmentsToKeep?: number[];
}

export function listOtherExpenses(params: { month?: string; dateFrom?: string; dateTo?: string; q?: string; page?: number; pageSize?: number } = {}) {
  const query = new URLSearchParams();
  if (params.month) query.set('month', params.month);
  if (params.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params.dateTo) query.set('dateTo', params.dateTo);
  if (params.q?.trim()) query.set('q', params.q.trim());
  query.set('page', String(params.page ?? 1));
  query.set('pageSize', String(params.pageSize ?? 50));
  return request<import('../shared/other-expenses').OtherExpenseListResult>(`/api/finance/other-expenses?${query.toString()}`);
}

function otherExpenseForm(input: OtherExpensePayload, files: File[]) {
  const form = new FormData();
  form.append('payload', JSON.stringify(input));
  files.forEach((file) => form.append('files', file));
  return form;
}

export function createOtherExpense(input: OtherExpensePayload, files: File[] = []) {
  return request<import('../shared/other-expenses').OtherExpense>('/api/finance/other-expenses', { method: 'POST', body: otherExpenseForm(input, files) });
}

export function updateOtherExpense(id: number, input: OtherExpensePayload, files: File[] = []) {
  return request<import('../shared/other-expenses').OtherExpense>(`/api/finance/other-expenses/${id}`, { method: 'PUT', body: otherExpenseForm(input, files) });
}

export function deleteOtherExpense(id: number) {
  return request<{ removed: boolean }>(`/api/finance/other-expenses/${id}`, { method: 'DELETE' });
}

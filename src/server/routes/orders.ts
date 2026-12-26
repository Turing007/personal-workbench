import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MultipartFile } from '@fastify/multipart';
import { Readable } from 'node:stream';
import type { CreateOrderInput, DatabaseRepositories, OrderCostUpdateInput, PackagingInput } from '../db/repositories.js';
import { CustomerProductRepository } from '../db/customer-product-repository.js';
import { CustomerRepository } from '../db/customer-repository.js';
import { FileStore, FileStoreError } from '../files/file-store.js';
import {
  ApiError,
  asRecord,
  finiteNumber,
  mapDatabaseError,
  optionalText,
  parseId,
  positiveInteger,
  requiredText,
  sendFailure,
  sendSuccess,
} from './api-response.js';
import { normalizeOrderDate, normalizeOrderStatus, OrderCustomerError, OrderService, OrderStatusBatchError, OrderStockConfirmError, type OrderStatusBatchItem } from '../services/order-service.js';
import {
  OrderSplitMergeService,
  type SplitOrderGroupInput,
  type SplitOrderLineInput,
} from '../services/order-split-merge-service.js';
import { orderDateKey, orderDateKeyFromOrderedAt } from '../services/order-number-service.js';
import { isSettlementType } from '../../shared/settlement.js';
import { normalizePaymentPolicy } from '../../shared/payment-policy.js';
import { isArchivedOrderStatus } from '../../shared/domain.js';
import { normalizeLogisticsMethod } from '../../shared/logistics-method.js';
import { assertMultipartFileNotTruncated, contractPartsOptions, imagePartsOptions } from './multipart-limits.js';
import { PdfRenderer, PdfRendererError } from '../documents/pdf-renderer.js';
import { renderContractHtml } from '../documents/contract-template.js';
import { buildOrderExportWorkbook } from '../services/order-export.js';
import type { SettingsRepository } from '../db/settings-repository.js';

interface OrderRouteOptions {
  repositories: DatabaseRepositories;
  customerRepository?: CustomerRepository;
  customerProductRepository?: CustomerProductRepository;
  fileStore?: FileStore;
  service?: OrderService;
  settingsRepository?: SettingsRepository;
  pdfRenderer?: Pick<PdfRenderer, 'render'>;
  /** 订单经状态流转到「已发货」后调用（1688 平台单发货回传）；异常不阻断状态流转结果。 */
  onOrderShipped?: (orderId: number) => Promise<unknown> | unknown;
}

interface IdParams {
  id: string;
}

function parsePackaging(value: unknown, field = 'packaging'): PackagingInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new ApiError(400, 'VALIDATION_ERROR', '包装方案不能为空', field);
  return value.map((raw, index) => {
    const item = asRecord(raw);
    const prefix = `${field}[${index}]`;
    return {
      name: optionalText(item.name, `${prefix}.name`, '包装名称'),
      innerSize: optionalText(item.innerSize, `${prefix}.innerSize`, '内盒尺寸'),
      innerWeight: finiteNumber(item.innerWeight, `${prefix}.innerWeight`, '内盒重量'),
      outerSize: optionalText(item.outerSize, `${prefix}.outerSize`, '外箱尺寸'),
      outerLength: finiteNumber(item.outerLength, `${prefix}.outerLength`, '外箱长度'),
      outerWidth: finiteNumber(item.outerWidth, `${prefix}.outerWidth`, '外箱宽度'),
      outerHeight: finiteNumber(item.outerHeight, `${prefix}.outerHeight`, '外箱高度'),
      outerWeight: finiteNumber(item.outerWeight, `${prefix}.outerWeight`, '外箱重量'),
      packCount: positiveInteger(item.packCount, `${prefix}.packCount`, '装箱数'),
    };
  });
}

function optionalId(value: unknown, field: string): number | null | undefined {
  if (value === undefined || value === null || value === '') return value === null ? null : undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'ID 必须是正整数', field);
  }
  return value;
}

function optionalPositiveInteger(value: unknown, field: string, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return positiveInteger(value, field, label);
}

function optionalNonNegativeInteger(value: unknown, field: string, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}必须是非负整数`, field);
  }
  return value;
}

function optionalCents(value: unknown, field: string, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}必须是非负整数分`, field);
  }
  return value;
}

function parseOrderReceipts(value: unknown): CreateOrderInput['receipts'] {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ApiError(400, 'VALIDATION_ERROR', '收款记录必须是数组', 'receipts');
  return value.map((raw, index) => {
    const item = asRecord(raw);
    const prefix = `receipts[${index}]`;
    const amountCents = optionalCents(item.amountCents, `${prefix}.amountCents`, '收款金额');
    if (!amountCents) throw new ApiError(400, 'VALIDATION_ERROR', '收款金额必须大于 0', 'receipts');
    return {
      receivedAt: requiredText(item.receivedAt, `${prefix}.receivedAt`, '收款日期'),
      amountCents,
      paymentMethod: optionalText(item.paymentMethod, `${prefix}.paymentMethod`, '收款方式'),
      payeeName: optionalText(item.payeeName, `${prefix}.payeeName`, '收款人'),
      note: optionalText(item.note, `${prefix}.note`, '收款备注'),
    };
  });
}

function nullableCents(value: unknown, field: string, label: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}必须是非负整数分`, field);
  }
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  return value === true || value === 'true';
}

/** 产品行图片路径：undefined = 沿用旧行图片，null = 明确清空，字符串 = /files/ 下的相对路径。 */
function optionalRelativeImagePath(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', '产品行图片路径必须是文本', field);
  return value.trim() || null;
}

function parseRequirementAttachments(value: unknown, field: string) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new ApiError(400, 'VALIDATION_ERROR', '客户资料附件必须是数组', field);
  return value.map((raw, index) => {
    const item = asRecord(raw);
    const prefix = `${field}[${index}]`;
    const relativePath = requiredText(item.relativePath ?? item.relative_path, `${prefix}.relativePath`, '附件路径');
    if (!relativePath.startsWith('order-item-requirements/') && !relativePath.startsWith('customer-product-attachments/')) {
      throw new ApiError(400, 'VALIDATION_ERROR', '订单产品资料路径无效', `${prefix}.relativePath`);
    }
    const category = optionalText(item.category, `${prefix}.category`, '附件类型') || 'other';
    if (!['label', 'instruction', 'packaging', 'other'].includes(category)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '订单产品资料类型无效', `${prefix}.category`);
    }
    return {
      category: category as 'label' | 'instruction' | 'packaging' | 'other',
      relativePath,
      originalName: optionalText(item.originalName ?? item.original_name, `${prefix}.originalName`, '附件名称'),
      mimeType: optionalText(item.mimeType ?? item.mime_type, `${prefix}.mimeType`, '附件类型'),
      size: Math.max(0, Number(item.size ?? item.size_bytes ?? 0)),
      // 必须保留来源客户产品：服务端靠它复用已归档的附件、并避免编辑时误删磁盘文件。
      sourceCustomerProductId: optionalId(item.sourceCustomerProductId ?? item.source_customer_product_id, `${prefix}.sourceCustomerProductId`),
    };
  });
}

function parseSettlementType(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!isSettlementType(value)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '结算方式必须是对公或对私', 'settlementType');
  }
  return value;
}

function parseOrderChannel(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value !== 'online' && value !== 'offline') {
    throw new ApiError(400, 'VALIDATION_ERROR', '订单渠道必须是线上或线下', 'channel');
  }
  return value;
}

function parseOrderLogisticsMethod(value: unknown): 'courier' | 'platform' | 'pickup' | 'offline' | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value !== 'courier' && value !== 'platform' && value !== 'pickup' && value !== 'offline') {
    throw new ApiError(400, 'VALIDATION_ERROR', '物流方式必须是快递、平台物流、自提或线下物流', 'logisticsMethod');
  }
  return value;
}

/** 状态卡多选：逗号分隔，去重；空串视为全部。 */
function parseOrderStatuses(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const statuses = value.split(',').map((item) => item.trim()).filter(Boolean);
  return statuses.length ? [...new Set(statuses)] : undefined;
}

function parseSplitOrderLines(value: unknown): SplitOrderLineInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择要拆分的产品行', 'items');
  }
  const seen = new Set<number>();
  return value.map((raw, index) => {
    const item = asRecord(raw);
    const orderItemId = positiveInteger(item.orderItemId ?? item.order_item_id, `items[${index}].orderItemId`, '产品行 ID');
    if (seen.has(orderItemId)) throw new ApiError(400, 'VALIDATION_ERROR', '拆分明细存在重复产品行', `items[${index}].orderItemId`);
    seen.add(orderItemId);
    return {
      orderItemId,
      quantity: positiveInteger(item.quantity, `items[${index}].quantity`, '拆分数量'),
    };
  });
}

function parseSplitGroups(value: unknown): SplitOrderGroupInput[] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new ApiError(400, 'VALIDATION_ERROR', '拆分至少需要生成两张子单', 'groups');
  }
  return value.map((raw, index) => {
    const group = asRecord(raw);
    if (!Array.isArray(group.items) || group.items.length === 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', `子单 ${index + 1} 没有产品`, `groups[${index}].items`);
    }
    return { items: parseSplitOrderLines(group.items) };
  });
}

function parseMergeOrderIds(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 1) {
    throw new ApiError(400, 'VALIDATION_ERROR', '至少选择一张订单', 'orderIds');
  }
  return value.map((id, index) => positiveInteger(id, `orderIds[${index}]`, '订单 ID'));
}

function queryPositiveInteger(value: string | undefined, field: string, label: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}必须是正整数`, field);
  }
  return parsed;
}

function parseOrderInput(value: unknown, options: { allowEmptyOrderNo?: boolean; allowEmptyRecipient?: boolean } = {}): CreateOrderInput {
  const body = asRecord(value);
  if (!Array.isArray(body.items)) throw new ApiError(400, 'VALIDATION_ERROR', '订单至少需要一行产品', 'items');
  // 草稿允许收件人暂缺，由服务层在发布时强制校验；快速单允许客户/收件信息全部留空。
  const isDraft = body.isDraft === true || body.isDraft === 'true';
  const isQuick = body.quick === true || body.quick === 'true' || body.quick_order === true || body.quick_order === 'true';
  return {
    orderNo: options.allowEmptyOrderNo
      ? optionalText(body.orderNo, 'orderNo', '订单号')
      : requiredText(body.orderNo, 'orderNo', '订单号'),
    orderedAt: requiredText(body.orderedAt, 'orderedAt', '下单时间'),
    isDraft: isDraft || undefined,
    quick: isQuick || undefined,
    quickCostJson: optionalText(body.quickCostJson ?? body.quick_cost_json, 'quickCostJson', '快速单成本明细') || undefined,
    customerId: optionalId(body.customerId, 'customerId'),
    customerName: optionalText(body.customerName, 'customerName', '客户名称'),
    customerContactName: optionalText(body.customerContactName, 'customerContactName', '客户联系人'),
    customerContactPhone: optionalText(body.customerContactPhone, 'customerContactPhone', '客户联系电话'),
    customerShippingInfo: optionalText(body.customerShippingInfo, 'customerShippingInfo', '客户常用收件信息'),
    recipientName: isDraft || isQuick || options.allowEmptyRecipient
      ? optionalText(body.recipientName, 'recipientName', '收件人名称')
      : requiredText(body.recipientName, 'recipientName', '收件人名称'),
    recipientInfo: optionalText(body.recipientInfo, 'recipientInfo', '收件信息'),
    amount: finiteNumber(body.amount, 'amount', '订单金额'),
    amountCents: optionalCents(body.amountCents, 'amountCents', '订单金额'),
    shippingCents: optionalCents(body.shippingCents, 'shippingCents', '运费'),
    logisticsCostCents: nullableCents(body.logisticsCostCents, 'logisticsCostCents', '实际物流费'),
    labelCostCents: nullableCents(body.labelCostCents, 'labelCostCents', '标贴成本'),
    otherCostCents: nullableCents(body.otherCostCents, 'otherCostCents', '其他订单费用'),
    otherCostNote: optionalText(body.otherCostNote, 'otherCostNote', '其他订单费用说明'),
    costConfirmed: optionalBoolean(body.costConfirmed),
    trackingNo: optionalText(body.trackingNo, 'trackingNo', '物流单号'),
    paymentNote: optionalText(body.paymentNote, 'paymentNote', '付款备注'),
    orderDetail: optionalText(body.orderDetail, 'orderDetail', '订单详情'),
    remark: optionalText(body.remark, 'remark', '订单备注'),
    channel: parseOrderChannel(body.channel ?? body.order_channel),
    logisticsMethod: parseOrderLogisticsMethod(body.logisticsMethod ?? body.logistics_method),
    settlementType: parseSettlementType(body.settlementType ?? body.settlement_type),
    personalInvoice: optionalBoolean(body.personalInvoice ?? body.personal_invoice),
    companyId: optionalId(body.companyId ?? body.company_id, 'companyId'),
    paymentPolicy: normalizePaymentPolicy(body.paymentPolicy ?? body.payment_policy),
    depositPercent: optionalNonNegativeInteger(body.depositPercent ?? body.deposit_percent, 'depositPercent', '定金比例'),
    creditDays: optionalNonNegativeInteger(body.creditDays ?? body.credit_days, 'creditDays', '账期天数'),
    orderAttachments: parseRequirementAttachments(body.orderAttachments, 'orderAttachments'),
    receipts: parseOrderReceipts(body.receipts),
    items: body.items.map((raw, index) => {
      const item = asRecord(raw);
      const prefix = `items[${index}]`;
      return {
        customerProductId: optionalId(item.customerProductId, `${prefix}.customerProductId`),
        productId: optionalId(item.productId, `${prefix}.productId`),
        name: optionalText(item.name, `${prefix}.name`, '产品品名'),
        sku: optionalText(item.sku, `${prefix}.sku`, 'SKU'),
        specification: optionalText(item.specification, `${prefix}.specification`, '规格'),
        packagingName: optionalText(item.packagingName, `${prefix}.packagingName`, '包装名称'),
        packCount: optionalPositiveInteger(item.packCount, `${prefix}.packCount`, '装箱数'),
        quantity: positiveInteger(item.quantity, `${prefix}.quantity`, '产品数量'),
        batteryCount: optionalNonNegativeInteger(item.batteryCount, `${prefix}.batteryCount`, '电池数量'),
        unitPriceCents: optionalCents(item.unitPriceCents, `${prefix}.unitPriceCents`, '单价'),
        freightPerBoxCents: optionalCents(item.freightPerBoxCents, `${prefix}.freightPerBoxCents`, '运费/箱'),
        machineCostCents: nullableCents(item.machineCostCents, `${prefix}.machineCostCents`, '机头成本'),
        batteryCostCents: nullableCents(item.batteryCostCents, `${prefix}.batteryCostCents`, '电池成本'),
        chargerCostCents: nullableCents(item.chargerCostCents, `${prefix}.chargerCostCents`, '充电器成本'),
        packagingCostCents: nullableCents(item.packagingCostCents, `${prefix}.packagingCostCents`, '包装成本'),
        accessoryCostCents: nullableCents(item.accessoryCostCents, `${prefix}.accessoryCostCents`, '配件成本'),
        otherCostCents: nullableCents(item.otherCostCents, `${prefix}.otherCostCents`, '其他单件成本'),
        costConfirmed: optionalBoolean(item.costConfirmed),
        // 显式传 null 表示“清空本行图片、回退产品图”，不能被 ?? 吞成 undefined（undefined 在仓储层代表“沿用原图”）。
        imageRelativePath: optionalRelativeImagePath(
          item.imageRelativePath !== undefined ? item.imageRelativePath : item.image_relative_path,
          `${prefix}.imageRelativePath`,
        ),
        packaging: parsePackaging(item.packaging, `${prefix}.packaging`),
        remark: optionalText(item.remark, `${prefix}.remark`, '内部备注'),
        labelRequirement: item.labelRequirement === undefined || item.labelRequirement === null
          ? undefined
          : optionalText(item.labelRequirement, `${prefix}.labelRequirement`, '产品备注'),
        isAccessory: optionalBoolean(item.isAccessory),
        needsStock: optionalBoolean(item.needsStock),
        ...(item.bundleGroupKey !== undefined ? { bundleGroupKey: optionalText(item.bundleGroupKey, `${prefix}.bundleGroupKey`, '套装组标识').slice(0, 80) } : {}),
        ...(item.bundlePerUnit !== undefined ? { bundlePerUnit: optionalNonNegativeInteger(item.bundlePerUnit, `${prefix}.bundlePerUnit`, '每套数量') } : {}),
      };
    }),
  };
}

function parseOrderCostInput(value: unknown): OrderCostUpdateInput {
  const body = asRecord(value);
  if (!Array.isArray(body.items)) throw new ApiError(400, 'VALIDATION_ERROR', '成本明细必须是数组', 'items');
  const seen = new Set<number>();
  const items = body.items.map((raw, index) => {
    const item = asRecord(raw);
    const prefix = `items[${index}]`;
    const id = positiveInteger(item.id, `${prefix}.id`, '产品行 ID');
    if (seen.has(id)) throw new ApiError(400, 'VALIDATION_ERROR', '成本明细存在重复产品行', `${prefix}.id`);
    seen.add(id);
    return {
      id,
      machineCostCents: nullableCents(item.machineCostCents, `${prefix}.machineCostCents`, '机头成本'),
      batteryCostCents: nullableCents(item.batteryCostCents, `${prefix}.batteryCostCents`, '电池成本'),
      batteryCount: optionalNonNegativeInteger(item.batteryCount, `${prefix}.batteryCount`, '电池数量'),
      chargerCostCents: nullableCents(item.chargerCostCents, `${prefix}.chargerCostCents`, '充电器成本'),
      packagingCostCents: nullableCents(item.packagingCostCents, `${prefix}.packagingCostCents`, '包装成本'),
      accessoryCostCents: nullableCents(item.accessoryCostCents, `${prefix}.accessoryCostCents`, '配件成本'),
      otherCostCents: nullableCents(item.otherCostCents, `${prefix}.otherCostCents`, '其他单件成本'),
      costConfirmed: optionalBoolean(item.costConfirmed),
    };
  });
  return {
    logisticsCostCents: nullableCents(body.logisticsCostCents, 'logisticsCostCents', '实际物流费'),
    labelCostCents: nullableCents(body.labelCostCents, 'labelCostCents', '标贴成本'),
    otherCostCents: nullableCents(body.otherCostCents, 'otherCostCents', '其他订单费用'),
    otherCostNote: optionalText(body.otherCostNote, 'otherCostNote', '其他订单费用说明'),
    costConfirmed: optionalBoolean(body.costConfirmed),
    items,
  };
}

function parseOrderDateQuery(value: string | undefined, field: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) throw new ApiError(400, 'VALIDATION_ERROR', '日期格式必须是 YYYY-MM-DD', field);
  return normalizeOrderDate(trimmed);
}

/** 订单列表与订单导出共用的筛选参数解析，保证「导出的就是当前筛选看到的」。 */
function parseOrderListFilters(query: Record<string, string | undefined>) {
  return {
    status: query.status,
    statuses: parseOrderStatuses(query.statuses),
    channel: parseOrderChannel(query.channel),
    q: query.q,
    query: query.query,
    dateFrom: parseOrderDateQuery(query.dateFrom, 'dateFrom'),
    dateTo: parseOrderDateQuery(query.dateTo, 'dateTo'),
    costPending: query.costPending === '1' || query.costPending === 'true' ? true : undefined,
    platform: query.platform === '1688' || query.platform === 'manual' ? query.platform : undefined,
    tagIds: query.tagIds ? query.tagIds.split(',').map((value) => Number(value)).filter((id) => Number.isSafeInteger(id) && id > 0) : undefined,
  };
}

/** 一次批量推进最多多少单：给个上限，避免一个请求里塞几千单把事务拖住。 */
const MAX_BATCH_STATUS_ORDERS = 200;
const MAX_BATCH_STATUS_STEPS = 8;

function parseBatchOrderId(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return parseId(value.trim(), field);
  throw new ApiError(400, 'INVALID_ID', '订单 ID 无效', field);
}

/** to 可以是单个状态，也可以是状态数组（批量打包要依次经过待打包再进待发货）。 */
function parseBatchStatusSteps(value: unknown, field: string): OrderStatusBatchItem['steps'] {
  const raw = Array.isArray(value) ? value : [value];
  if (!raw.length) throw new ApiError(400, 'VALIDATION_ERROR', '目标状态不能为空', field);
  if (raw.length > MAX_BATCH_STATUS_STEPS) {
    throw new ApiError(400, 'VALIDATION_ERROR', `一次最多推进 ${MAX_BATCH_STATUS_STEPS} 个状态`, field);
  }
  return raw.map((item) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ApiError(400, 'VALIDATION_ERROR', '目标状态必须是文本', field);
    }
    try {
      return normalizeOrderStatus(item);
    } catch (error) {
      throw new ApiError(400, 'VALIDATION_ERROR', error instanceof Error ? error.message : '订单状态无效', field);
    }
  });
}

/**
 * 批量推进的请求体，两种写法都接受：
 * - { items: [{ id, to: 状态 | 状态[] }] }：逐单目标可以不同；
 * - { ids: [1, 2], to: 状态 }：所有单子同一个目标。
 */
function parseBatchStatusItems(body: Record<string, unknown>): OrderStatusBatchItem[] {
  const rawItems = body.items;
  const items: OrderStatusBatchItem[] = [];
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'items 必须是非空数组', 'items');
    }
    rawItems.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError(400, 'VALIDATION_ERROR', `items[${index}] 必须是对象`, `items[${index}]`);
      }
      const record = raw as Record<string, unknown>;
      items.push({
        id: parseBatchOrderId(record.id, `items[${index}].id`),
        steps: parseBatchStatusSteps(record.to ?? record.steps, `items[${index}].to`),
      });
    });
  } else {
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', '请提供 items，或 ids 加 to', 'items');
    }
    const steps = parseBatchStatusSteps(body.to, 'to');
    body.ids.forEach((raw, index) => {
      items.push({ id: parseBatchOrderId(raw, `ids[${index}]`), steps });
    });
  }
  if (items.length > MAX_BATCH_STATUS_ORDERS) {
    throw new ApiError(400, 'VALIDATION_ERROR', `一次最多批量处理 ${MAX_BATCH_STATUS_ORDERS} 单`, 'items');
  }
  const seen = new Set<number>();
  for (const item of items) {
    if (seen.has(item.id)) throw new ApiError(400, 'VALIDATION_ERROR', `订单 ${item.id} 在批量请求中重复出现`, 'items');
    seen.add(item.id);
  }
  return items;
}

function serviceError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  // 批量推进：整批已回滚，message 里带着逐单原因，用 409 让前端区分「冲突」和「请求格式错」。
  if (error instanceof OrderStatusBatchError) return new ApiError(409, 'ORDER_STATUS_BATCH_CONFLICT', error.message);
  if (error instanceof OrderStockConfirmError) return new ApiError(409, 'ORDER_STOCK_CONFIRMED', error.message);
  if (error instanceof PdfRendererError) return new ApiError(500, error.code, error.message);
  if (error instanceof FileStoreError) {
    if (error.code === 'UNSUPPORTED_CONTRACT_TYPE') return new ApiError(415, error.code, error.message, 'file');
    if (error.code === 'CONTRACT_TOO_LARGE') return new ApiError(413, error.code, error.message, 'file');
    if (error.code === 'UNSUPPORTED_IMAGE_TYPE') return new ApiError(415, error.code, error.message, 'file');
    if (error.code === 'IMAGE_TOO_LARGE') return new ApiError(413, error.code, error.message, 'file');
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed.*orders\.order_no/i.test(message)) {
    return new ApiError(409, 'ORDER_NO_EXISTS', '订单号已存在', 'orderNo');
  }
  if (error instanceof OrderCustomerError) {
    const status = error.code === 'CUSTOMER_NOT_FOUND' || error.code === 'CUSTOMER_PRODUCT_NOT_FOUND' ? 404 : 409;
    return new ApiError(status, error.code, error.message);
  }
  if (/UNIQUE constraint failed|CHECK constraint failed|FOREIGN KEY constraint failed/i.test(message)) return mapDatabaseError(error);
  return new ApiError(400, 'VALIDATION_ERROR', message || '请求数据无效');
}

async function safeRoute<T>(handler: () => Promise<T> | T, reply: Parameters<typeof sendFailure>[0]): Promise<unknown> {
  try {
    return await handler();
  } catch (error) {
    return sendFailure(reply, serviceError(error));
  }
}

function mapProofs(proofs: ReturnType<OrderService['listPaymentProofs']>) {
  return proofs.map((proof) => ({
    id: proof.id,
    orderId: proof.orderId,
    relativePath: proof.relativePath,
    originalName: proof.originalName,
    mimeType: proof.mimeType,
    size: proof.size,
    note: proof.note,
    createdAt: proof.createdAt,
    url: `/files/${proof.relativePath}`,
  }));
}

function mapContracts(contracts: ReturnType<OrderService['listContracts']>) {
  return contracts.map((contract) => ({
    id: contract.id,
    orderId: contract.orderId,
    relativePath: contract.relativePath,
    originalName: contract.originalName,
    mimeType: contract.mimeType,
    size: contract.size,
    createdAt: contract.createdAt,
    category: contract.category,
    sourceCustomerProductId: contract.sourceCustomerProductId,
    url: `/files/${contract.relativePath}`,
  }));
}

function mapOrderDetailImages(images: ReturnType<OrderService['listOrderDetailImages']>) {
  return images.map((image) => ({
    id: image.id,
    orderId: image.orderId,
    relativePath: image.relativePath,
    originalName: image.originalName,
    mimeType: image.mimeType,
    size: image.size,
    createdAt: image.createdAt,
    url: `/files/${image.relativePath}`,
  }));
}

function multipartFieldText(part: MultipartFile, fieldName: string): string {
  const field = part.fields[fieldName];
  if (!field || Array.isArray(field) || field.type !== 'field') return '';
  return String(field.value ?? '').trim();
}

export async function registerOrderRoutes(app: FastifyInstance, options: OrderRouteOptions): Promise<void> {
  const service = options.service ?? new OrderService(options);
  const splitMergeService = new OrderSplitMergeService({ repositories: options.repositories, fileStore: options.fileStore });
  const pdfRenderer = options.pdfRenderer ?? new PdfRenderer();
  const settingsRepository = options.settingsRepository;
  const afterOrdersShipped = async (orderIds: number[]) => {
    if (!options.onOrderShipped) return;
    for (const orderId of [...new Set(orderIds)]) {
      try {
        await options.onOrderShipped(orderId);
      } catch {
        // 平台回传失败由平台服务记录状态与原因，不影响本地状态流转响应。
      }
    }
  };

  app.get('/api/orders', async (request, reply) =>
    safeRoute(() => {
      const query = request.query as Record<string, string | undefined>;
      return sendSuccess(reply, service.list({
        ...parseOrderListFilters(query),
        page: queryPositiveInteger(query.page, 'page', '页码'),
        pageSize: queryPositiveInteger(query.pageSize, 'pageSize', '每页条数'),
      }));
    }, reply),
  );

  // 订单导出：与列表同一套筛选（不分页），按「线上统计表」列口径输出 xlsx（含物流单号、总成本、收款金额、收款人）。
  app.get('/api/orders/export', async (request, reply) =>
    safeRoute(() => {
      const query = request.query as Record<string, string | undefined>;
      const orders = options.repositories.listOrdersForExport(parseOrderListFilters(query));
      const fileName = `订单导出-${new Date().toISOString().slice(0, 10)}.xlsx`;
      return reply
        .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('Content-Disposition', `attachment; filename="orders.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
        .send(buildOrderExportWorkbook(orders));
    }, reply),
  );

  app.get('/api/orders/stats', async (request, reply) =>
    safeRoute(() => {
      const query = request.query as Record<string, string | undefined>;
      return sendSuccess(reply, service.stats({
        channel: parseOrderChannel(query.channel),
        dateFrom: parseOrderDateQuery(query.dateFrom, 'dateFrom'),
        dateTo: parseOrderDateQuery(query.dateTo, 'dateTo'),
      }));
    }, reply),
  );

  app.post('/api/orders', async (request, reply) =>
    safeRoute(async () => {
      const input = parseOrderInput(request.body, { allowEmptyOrderNo: true });
      // 创建人来自会话，而非请求体，保证留痕可信。
      const order = await service.create({ ...input, createdBy: request.user?.username ?? '' });
      return sendSuccess(reply, order, 201);
    }, reply),
  );

  app.get('/api/orders/next-number', async (request, reply) =>
    safeRoute(() => {
      const query = request.query as Record<string, string | undefined>;
      const orderedAt = query.date?.trim() ? normalizeOrderDate(query.date) : undefined;
      return sendSuccess(reply, {
        number: options.repositories.previewNextOrderNumber(orderedAt),
        date: orderedAt ? orderDateKeyFromOrderedAt(orderedAt) : orderDateKey(new Date()),
      });
    }, reply),
  );

  // 拆分：所有产品按 groups 分成两张以上子单；原单清空产品，只保留财务和关联。
  // 只改产品行单价：任意流程状态可用（含发货中/已发货、拆分子单），数量与行结构不动。
  app.patch('/api/orders/:id/prices', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      const body = asRecord(request.body);
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (!rawItems.length) throw new ApiError(400, 'VALIDATION_ERROR', '至少提交一行产品单价', 'items');
      const seen = new Set<number>();
      const items = rawItems.map((raw, index) => {
        const item = asRecord(raw);
        const itemId = positiveInteger(item.id ?? item.itemId, `items[${index}].id`, '产品行');
        if (seen.has(itemId)) throw new ApiError(400, 'VALIDATION_ERROR', '产品行重复提交', 'items');
        seen.add(itemId);
        const unitPriceCents = optionalCents(item.unitPriceCents ?? item.unit_price_cents, `items[${index}].unitPriceCents`, '单价');
        if (unitPriceCents == null) throw new ApiError(400, 'VALIDATION_ERROR', '请填写单价', `items[${index}].unitPriceCents`);
        return { itemId, unitPriceCents };
      });
      const updated = await service.updateItemPrices(orderId, items);
      if (!updated) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, updated);
    }, reply),
  );
  app.post('/api/orders/:id/split', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      const result = splitMergeService.split(parseId(request.params.id), parseSplitGroups(body.groups));
      if (!result) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, result, 201);
    }, reply),
  );

  // 合并：同客户、同渠道、同收件信息的未发货订单合并进主单。
  app.post('/api/orders/merge', async (request, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      const orderIds = parseMergeOrderIds(body.orderIds);
      const masterOrderId = positiveInteger(body.masterOrderId ?? body.master_order_id, 'masterOrderId', '主单 ID');
      const order = splitMergeService.merge(orderIds, masterOrderId);
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  // 合并弹窗的候选订单：服务端按同客户/渠道/收件信息筛选，避免前端各自复制规则。
  app.get('/api/orders/:id/merge-candidates', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const result = splitMergeService.mergeCandidates(parseId(request.params.id));
      if (!result) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, result);
    }, reply),
  );

  app.get('/api/temporary-customer/preview', async (request, reply) =>
    safeRoute(() => {
      const query = request.query as Record<string, string | undefined>;
      const name = requiredText(query.name, 'name', '客户名称');
      return sendSuccess(reply, service.previewTemporaryCustomer(name));
    }, reply),
  );

  app.post('/api/temporary-customer/promote', async (request, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      const name = requiredText(body.name, 'name', '客户名称');
      const input = {
        name,
        contactName: optionalText(body.contactName, 'contactName', '联系人'),
        contactPhone: optionalText(body.contactPhone, 'contactPhone', '联系电话'),
        shippingInfo: optionalText(body.shippingInfo, 'shippingInfo', '收件信息'),
        invoiceTitle: optionalText(body.invoiceTitle, 'invoiceTitle', '开票抬头'),
        taxNo: optionalText(body.taxNo, 'taxNo', '税号'),
      };
      return sendSuccess(reply, service.promoteTemporaryCustomer(name, input));
    }, reply),
  );

  app.get('/api/orders/:id/contracts', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, { items: mapContracts(service.listContracts(orderId)) });
    }, reply),
  );

  app.post('/api/orders/:id/contracts', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      let uploaded: Awaited<ReturnType<OrderService['uploadContract']>> | undefined;
      let fileSeen = false;
      for await (const part of request.parts(contractPartsOptions)) {
        if (part.type !== 'file') continue;
        if (fileSeen) throw new ApiError(400, 'FILE_COUNT_INVALID', '一次只能上传一个合同文件');
        fileSeen = true;
        if (part.fieldname !== 'file') throw new ApiError(400, 'FILE_FIELD_INVALID', '合同文件字段必须是 file', 'file');
        const fileBuffer = await part.toBuffer();
        // throwFileSizeLimit 关掉了：超限文件会被截断，直接流式存库就是一条“看起来正常”的损坏附件。
        assertMultipartFileNotTruncated(part, 'contract');
        uploaded = await service.uploadContract(orderId, Readable.from(fileBuffer), part.filename, part.mimetype);
      }
      if (!fileSeen || !uploaded) throw new ApiError(400, 'FILE_REQUIRED', '请选择合同文件', 'file');
      return sendSuccess(reply, { ...uploaded, url: `/files/${uploaded.relativePath}` }, 201);
    }, reply),
  );

  app.post('/api/orders/:id/contracts/generate', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      if (!settingsRepository) throw new ApiError(500, 'SETTINGS_UNAVAILABLE', '设置存储尚未配置');
      const orderId = parseId(request.params.id);
      const detail = options.repositories.getOrderDetail(orderId);
      if (!detail) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      // getOrderDetail 返回扁平结构：订单列在顶层，items/labels 等作为附加字段。
      const orderRow = detail as unknown as Record<string, unknown>;
      // 按当前模板渲染合同 PDF，并归档一份到订单合同附件，方便后续重复下载。
      const html = renderContractHtml({
        template: settingsRepository.getContractTemplate(),
        company: settingsRepository.getCompanyProfile(),
        order: orderRow,
        items: detail.items as Record<string, unknown>[],
        generatedAt: new Date().toISOString(),
      });
      const pdf = await pdfRenderer.render(html);
      const filename = `${String(orderRow.order_no ?? orderId)}-购销合同.pdf`;
      await service.uploadContract(orderId, Readable.from(pdf), filename, 'application/pdf');
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="contract-${orderId}.pdf"`)
        .send(pdf);
    }, reply),
  );

  app.get('/api/orders/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const order = service.get(parseId(request.params.id));
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  app.get('/api/orders/:id/detail', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      const order = service.get(orderId);
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      const financeRow = options.repositories.getOrderFinanceSummary(orderId) as Record<string, unknown> | undefined;
      const financeSummary = financeRow ? {
        orderId: Number(financeRow.order_id),
        receivableCents: Number(financeRow.receivable_cents ?? 0),
        receivedCents: Number(financeRow.received_cents ?? 0),
        outstandingCents: Number(financeRow.outstanding_cents ?? 0),
        refundedCents: Number(financeRow.refunded_cents ?? 0),
        overpaidCents: Number(financeRow.overpaid_cents ?? 0),
        paymentStatus: String(financeRow.payment_status ?? 'unpaid'),
        proofStatus: String(financeRow.proof_status ?? 'none'),
        invoiceStatus: String(financeRow.invoice_status ?? 'not_requested'),
        updatedAt: String(financeRow.updated_at ?? ''),
      } : null;
      return sendSuccess(reply, {
        ...order,
        paymentNote: String((order as Record<string, unknown>).payment_note ?? ''),
        paymentProofs: mapProofs(service.listPaymentProofs(orderId)),
        contracts: mapContracts(service.listContracts(orderId)),
        orderDetailImages: mapOrderDetailImages(service.listOrderDetailImages(orderId)),
        itemImages: options.repositories.getOrderItemImages(orderId),
        financeSummary,
      });
    }, reply),
  );

  app.put('/api/orders/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const order = await service.update(parseId(request.params.id), parseOrderInput(request.body, { allowEmptyRecipient: true }));
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  // 批量补录收件信息：只改收件人姓名/收件信息/客户收货信息，不动金额、状态、备货与产品。
  app.post('/api/orders/batch-recipient-info', async (request: FastifyRequest, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      if (!Array.isArray(body.entries)) throw new ApiError(400, 'VALIDATION_ERROR', 'entries 必须是数组');
      if (body.entries.length > 500) throw new ApiError(400, 'VALIDATION_ERROR', '单次最多提交 500 条收件信息');
      const entries = body.entries.map((item) => asRecord(item));
      // 小助手令牌通道强制只允许改平台订单，即使传了 platformOnly:false 也不生效
      const isAgentChannel = Boolean((request as unknown as { agentChannel?: boolean }).agentChannel);
      const platformOnly = isAgentChannel ? true : (body.platformOnly === undefined ? true : Boolean(body.platformOnly));
      return sendSuccess(reply, service.batchUpdateRecipientInfo(entries, platformOnly));
    }, reply),
  );

  // 查询近 N 天仍缺详细地址的平台订单号（供本机小助手自动补全地址）：需登录或小助手令牌。
  app.get('/api/orders/recipient-pending', async (request: FastifyRequest, reply) =>
    safeRoute(() => {
      const query = request.query as { days?: string; limit?: string };
      const days = Math.min(90, Math.max(1, Number(query.days) || 7));
      const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
      const sinceDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const items = options.repositories.listOrdersMissingRecipientInfo(sinceDate, limit);
      return sendSuccess(reply, { count: items.length, items });
    }, reply),
  );

  // 订单备注单独保存：拆分/合并单的内容锁定不拦内部备注。
  app.patch('/api/orders/:id/remark', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      const remark = optionalText(asRecord(request.body).remark, 'remark', '订单备注') ?? '';
      const saved = service.updateRemark(orderId, remark);
      if (!saved) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, { id: orderId, remark });
    }, reply),
  );

  // 只更新成本快照：拆分单/合并单虽然锁定产品与金额，仍允许补录利润成本。
  app.patch('/api/orders/:id/costs', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const order = service.updateCosts(parseId(request.params.id), parseOrderCostInput(request.body));
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  // 发布草稿订单：draft → pending_stock，进入正式流程。
  app.post('/api/orders/:id/publish', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const order = service.publish(parseId(request.params.id));
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  // 客户取消订单：归档保留记录，财务清零，不再计入应收与金额统计。
  app.post('/api/orders/:id/cancel', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      const order = service.cancel(parseId(request.params.id), {
        reason: body.reason == null ? '' : optionalText(body.reason, 'reason', '取消原因'),
      });
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  app.delete('/api/orders/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      if (!await service.delete(parseId(request.params.id))) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, null);
    }, reply),
  );

  app.post('/api/orders/:id/status', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      const body = asRecord(request.body);
      const reason = body.reason === undefined ? 'manual' : body.reason;
      if (reason !== 'manual' && reason !== 'rollback') {
        throw new ApiError(400, 'VALIDATION_ERROR', 'reason 必须是 manual 或 rollback', 'reason');
      }
      const order = service.transition(
        orderId,
        body.to,
        reason,
        body.trackingNo == null ? undefined : optionalText(body.trackingNo, 'trackingNo', '物流单号'),
        { deductStickers: body.deductStickers === false ? false : undefined },
      );
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      if (normalizeOrderStatus((order as Record<string, unknown>).status) === 'shipped') {
        await afterOrdersShipped([orderId]);
      }
      return sendSuccess(reply, order);
    }, reply),
  );

  // 批量推进状态：整批一个事务，任何一单不合法都整体回滚（前端一键备货/打包/进入发货中）。
  // 单订单接口 POST /api/orders/:id/status 保持原样，其它调用方不受影响。
  app.post('/api/orders/status/batch', async (request: FastifyRequest, reply) =>
    safeRoute(async () => {
      const body = asRecord(request.body);
      const reason = body.reason === undefined ? 'manual' : body.reason;
      if (reason !== 'manual' && reason !== 'rollback') {
        throw new ApiError(400, 'VALIDATION_ERROR', 'reason 必须是 manual 或 rollback', 'reason');
      }
      const items = parseBatchStatusItems(body);
      const results = service.transitionBatch(items, reason, {
        deductStickers: body.deductStickers === false ? false : undefined,
      });
      await afterOrdersShipped(results.filter((item) => item.to === 'shipped' && !item.unchanged).map((item) => item.id));
      return sendSuccess(reply, {
        items: results,
        updated: results.filter((item) => !item.unchanged).length,
        unchanged: results.filter((item) => item.unchanged).length,
      });
    }, reply),
  );

  // 只回填物流单号，不推进状态：发货工作区允许给还没到「待发货」的订单先把单号存下来。
  app.patch('/api/orders/:id/tracking', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      const trackingNo = optionalText(asRecord(request.body).trackingNo, 'trackingNo', '物流单号');
      options.repositories.updateOrderTracking(orderId, trackingNo);
      return sendSuccess(reply, { id: orderId, trackingNo });
    }, reply),
  );

  // 发货时选择的物流公司（1688 发货回传用）：按订单保存公司编码与名称快照。
  app.patch('/api/orders/:id/logistics-company', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      const body = asRecord(request.body);
      const companyCode = optionalText(body.companyCode, 'companyCode', '物流公司编码') ?? '';
      const companyName = optionalText(body.companyName, 'companyName', '物流公司名称') ?? '';
      options.repositories.updateOrderLogisticsCompany(orderId, companyCode, companyName);
      return sendSuccess(reply, { id: orderId, logisticsCompanyCode: companyCode.trim(), logisticsCompanyName: companyName.trim() });
    }, reply),
  );

  // 渠道（物流方式）单独切换：列表内联改快递/物流，不动订单其它字段。
  app.patch('/api/orders/:id/logistics-method', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      const order = service.get(orderId) as Record<string, unknown> | undefined;
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      if (order.status === 'shipped' || isArchivedOrderStatus(order.status)) {
        throw new ApiError(400, 'VALIDATION_ERROR', '已发货或已归档订单不能修改渠道');
      }
      const method = normalizeLogisticsMethod(asRecord(request.body).logisticsMethod, 'offline');
      options.repositories.updateOrderLogisticsMethod(orderId, method);
      return sendSuccess(reply, { id: orderId, logisticsMethod: method });
    }, reply),
  );

  app.get('/api/orders/:id/payment-proofs', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, { items: mapProofs(service.listPaymentProofs(orderId)) });
    }, reply),
  );

  app.post('/api/orders/:id/payment-proofs', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      let file: MultipartFile | undefined;
      let fileBuffer: Buffer | undefined;
      let note = '';
      for await (const part of request.parts(imagePartsOptions)) {
        if (part.type === 'file') {
          if (file) throw new ApiError(400, 'FILE_COUNT_INVALID', '一次只能上传一个付款凭证');
          file = part;
          fileBuffer = await part.toBuffer();
          assertMultipartFileNotTruncated(file, 'image');
        } else if (part.fieldname === 'note') {
          note = String(part.value ?? '').trim();
        }
      }
      if (!file) throw new ApiError(400, 'FILE_REQUIRED', '请选择付款凭证', 'file');
      const proof = await service.uploadPaymentProof(orderId, Readable.from(fileBuffer ?? Buffer.alloc(0)), file.filename, file.mimetype, note);
      return sendSuccess(reply, {
        ...proof,
        url: `/files/${proof.relativePath}`,
      }, 201);
    }, reply),
  );

  app.get('/api/orders/:id/detail-images', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, { items: mapOrderDetailImages(service.listOrderDetailImages(orderId)) });
    }, reply),
  );

  app.get('/api/orders/:id/items-images', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(() => {
      const orderId = parseId(request.params.id);
      return sendSuccess(reply, { itemImages: options.repositories.getOrderItemImages(orderId) });
    }, reply),
  );

  app.post('/api/orders/:id/detail-images', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      let file: MultipartFile | undefined;
      let fileBuffer: Buffer | undefined;
      for await (const part of request.parts(imagePartsOptions)) {
        if (part.type !== 'file') continue;
        if (file) throw new ApiError(400, 'FILE_COUNT_INVALID', '一次只能上传一张订单详情图片');
        if (part.fieldname !== 'file') throw new ApiError(400, 'FILE_FIELD_INVALID', '图片字段必须是 file', 'file');
        file = part;
        fileBuffer = await part.toBuffer();
        assertMultipartFileNotTruncated(file, 'image');
      }
      if (!file) throw new ApiError(400, 'FILE_REQUIRED', '请选择订单详情图片', 'file');
      const image = await service.uploadOrderDetailImage(orderId, Readable.from(fileBuffer ?? Buffer.alloc(0)), file.filename, file.mimetype);
      return sendSuccess(reply, { ...image, url: `/files/${image.relativePath}` }, 201);
    }, reply),
  );

  // 订单行快速编辑：数量/内部备注（平台单另含报供规格）+ 产品备注 + 装箱数；已备货/待打包只放开装箱数与产品备注。
  app.patch('/api/orders/:id/items/:itemId/quick', async (request: FastifyRequest<{ Params: { id: string; itemId: string } }>, reply) =>
    safeRoute(() => {
      const body = asRecord(request.body);
      const order = service.updateOrderItemQuick(parseId(request.params.id), parseId(request.params.itemId), {
        specification: body.specification,
        remark: body.remark,
        quantity: body.quantity,
        packSize: body.packSize,
        labelRequirement: body.labelRequirement,
      });
      if (!order) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      return sendSuccess(reply, order);
    }, reply),
  );

  app.post('/api/orders/:id/items/:itemId/image', async (request: FastifyRequest<{ Params: { id: string; itemId: string } }>, reply) =>
    safeRoute(async () => {
      const orderId = parseId(request.params.id);
      const itemId = parseId(request.params.itemId);
      if (!service.get(orderId)) throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      let file: MultipartFile | undefined;
      let fileBuffer: Buffer | undefined;
      for await (const part of request.parts(imagePartsOptions)) {
        if (part.type !== 'file') continue;
        if (file) throw new ApiError(400, 'FILE_COUNT_INVALID', '一次只能上传一张产品行图片');
        if (part.fieldname !== 'file') throw new ApiError(400, 'FILE_FIELD_INVALID', '图片字段必须是 file', 'file');
        file = part;
        fileBuffer = await part.toBuffer();
        assertMultipartFileNotTruncated(file, 'image');
      }
      if (!file) throw new ApiError(400, 'FILE_REQUIRED', '请选择产品行图片', 'file');
      const image = await service.uploadOrderItemImage(orderId, itemId, Readable.from(fileBuffer ?? Buffer.alloc(0)), file.filename, file.mimetype);
      return sendSuccess(reply, image, 201);
    }, reply),
  );

  app.delete('/api/orders/:id/items/:itemId/image', async (request: FastifyRequest<{ Params: { id: string; itemId: string } }>, reply) =>
    safeRoute(async () => {
      const deleted = await service.deleteOrderItemImage(parseId(request.params.id), parseId(request.params.itemId));
      if (!deleted) throw new ApiError(404, 'NOT_FOUND', '产品行不存在');
      return sendSuccess(reply, deleted);
    }, reply),
  );

  app.delete('/api/order-contracts/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const deleted = await service.deleteContract(parseId(request.params.id));
      if (!deleted) throw new ApiError(404, 'NOT_FOUND', '合同附件不存在');
      return sendSuccess(reply, { ...deleted, url: `/files/${deleted.relativePath}` });
    }, reply),
  );

  app.delete('/api/order-detail-images/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const deleted = await service.deleteOrderDetailImage(parseId(request.params.id));
      if (!deleted) throw new ApiError(404, 'NOT_FOUND', '订单详情图片不存在');
      return sendSuccess(reply, { ...deleted, url: `/files/${deleted.relativePath}` });
    }, reply),
  );
}

export async function registerPaymentProofDeleteRoute(app: FastifyInstance, options: OrderRouteOptions): Promise<void> {
  const service = new OrderService(options);
  app.delete('/api/payment-proofs/:id', async (request: FastifyRequest<{ Params: IdParams }>, reply) =>
    safeRoute(async () => {
      const deleted = await service.deletePaymentProof(parseId(request.params.id));
      if (!deleted) throw new ApiError(404, 'NOT_FOUND', '付款凭证不存在');
      return sendSuccess(reply, deleted);
    }, reply),
  );
}

export const orderRoutes = registerOrderRoutes;

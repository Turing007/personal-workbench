/**
 * 平台订单接入的归一化数据结构。
 * 1688 客户端负责把平台原始响应转成这里的中性结构；同步服务只依赖该结构，
 * 不关心具体平台的报文格式，便于用 mock 数据做单元测试。
 */

export const PLATFORM_1688 = '1688';

export interface PlatformOrderItem {
  /** 平台商品名。 */
  name: string;
  /** 商家编码 / SKU，用于匹配系统产品；可能为空。 */
  sku: string;
  specification: string;
  quantity: number;
  unitPriceCents: number;
  amountCents: number;
  /** 平台商品 ID，用于关联 1688 商品管理模块。 */
  productId: string;
  /** 平台规格 ID，订单行与商品 SKU 的映射键。 */
  specId: string;
  /** 平台商品主图 URL（原图），同步时下载归档到订单行图片。 */
  imageUrl: string;
  /** 平台子订单明细 ID（1688 productItems[].subItemIDString），回传发货时的 sourceEntryId。 */
  entryId?: string;
  /** 平台商品行重量（千克），回传发货时的 weight；平台未给时为 0。 */
  weightKg?: number;
}

export interface PlatformOrder {
  platform: string;
  /** 平台订单号，幂等键。 */
  platformOrderNo: string;
  /** 下单日期 YYYY-MM-DD（北京时间）。 */
  orderedAt: string;
  /** 买家会员名 / 会员 ID，自动建档查重键。 */
  buyerMemberId: string;
  buyerName: string;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  /** 实付金额（分）。 */
  amountCents: number;
  /** 向买家收取的运费（分）。 */
  shippingCents: number;
  /** 平台佣金 / 运费险等费用（分），落到 other_cost_cents。 */
  platformFeeCents: number;
  /** 平台原始状态文本，仅展示与筛选，不驱动工作台状态。 */
  platformStatus: string;
  trackingNo: string;
  /** 买家留言 / 订单备注（baseInfo.remark），仅建单时写入，不覆盖人工修改。 */
  remark: string;
  items: PlatformOrderItem[];
}

/** 1688 自联物流公司（alibaba.logistics.OpQueryLogisticCompanyList.offline）。 */
export interface PlatformLogisticsCompany {
  id: string;
  /** 物流公司编码（companyNo），回传发货时作为 cpCode。 */
  companyNo: string;
  companyName: string;
  companyPhone: string;
  supportPrint: boolean;
}

/** 回传 1688 发货所需的订单明细快照（同步时从平台子订单保存）。 */
export interface PlatformShipmentEntry {
  /** 平台子订单明细 ID（sourceEntryId）。 */
  entryId: string;
  quantity: number;
  /** 千克；平台未给时为 0。 */
  weightKg: number;
  productId?: string;
  specId?: string;
  name?: string;
}

/** 一次 1688 发货回传的结果（自动回传与手动重试共用）。 */
export interface PlatformShipmentPushResult {
  orderId: number;
  orderNo: string;
  success: boolean;
  /** 非 1688 订单、未全部发完、无物流单号等无需回传的场景。 */
  skipped: boolean;
  error: string;
}

/** 1688 商品管理模块的 SKU 行（平台商品 × 规格）。 */
export interface PlatformProductSku {
  id: number;
  productId: string;
  specId: string;
  skuId: string;
  cargoNumber: string;
  title: string;
  specification: string;
  imageUrl: string;
  imageRelativePath: string | null;
  priceCents: number | null;
  status: string;
  systemProductId: number | null;
}

/** 同步结果统计，供设置页与手动同步接口返回。 */
export interface PlatformSyncResult {
  fetched: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

/** 1688 对接配置（存 settings 表，AppSecret 读取时掩码）。 */
export interface Platform1688Settings {
  appKey: string;
  /** 写入时明文；读取接口返回掩码，不回显明文。 */
  appSecret: string;
  accessToken: string;
  enabled: boolean;
}

export const EMPTY_PLATFORM_1688_SETTINGS: Platform1688Settings = {
  appKey: '',
  appSecret: '',
  accessToken: '',
  enabled: false,
};

/** 平台订单状态中文标签（实测枚举 + 常见关闭态）。 */
export function platformStatusLabel(status: string): string {
  const map: Record<string, string> = {
    waitbuyerpay: '待买家付款',
    waitsellersend: '待卖家发货',
    waitbuyerreceive: '已发货待签收',
    confirm_goods_but_not_fund: '已签收待打款',
    success: '交易完成',
    cancel: '已取消',
    closed: '已关闭',
  };
  return map[status] ?? status;
}

/** 取消/关闭/已完成等终态：不允许再备货/发货推进。 */
export function isPlatformTerminalStatus(status: string): boolean {
  return ['cancel', 'closed', 'success', 'waitbuyerreceive', 'confirm_goods_but_not_fund'].includes(status);
}

/** 平台已取消/交易关闭：交易已终止，订单不应再计入应收。 */
export function isPlatformCancelledStatus(status: string): boolean {
  return status === 'cancel' || status === 'closed';
}

/** 把密钥掩码成 ****abcd 形式，避免明文回显到前端。 */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '****';
  return `****${trimmed.slice(-4)}`;
}

/** 归一化物流公司列表：丢弃缺编码/名称的项，按 companyNo 去重。 */
export function normalizePlatformLogisticsCompanies(value: unknown): PlatformLogisticsCompany[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: PlatformLogisticsCompany[] = [];
  for (const raw of value) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const companyNo = String(item.companyNo ?? '').trim();
    const companyName = String(item.companyName ?? '').trim();
    if (!companyNo || !companyName || seen.has(companyNo)) continue;
    seen.add(companyNo);
    result.push({
      id: String(item.id ?? '').trim(),
      companyNo,
      companyName,
      companyPhone: String(item.companyPhone ?? '').trim(),
      supportPrint: Boolean(item.supportPrint),
    });
  }
  return result;
}

/** 解析 orders.platform_entries_json（JSON 字符串或已解析数组）。 */
export function parsePlatformShipmentEntries(value: unknown): PlatformShipmentEntry[] {
  let parsed = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const entries: PlatformShipmentEntry[] = [];
  for (const raw of parsed) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const entryId = String(item.entryId ?? '').trim();
    const quantity = Math.trunc(Number(item.quantity));
    if (!entryId || !Number.isFinite(quantity) || quantity <= 0) continue;
    const weight = Number(item.weightKg);
    const weightKg = Number.isFinite(weight) && weight > 0 ? Math.round(weight * 1000) / 1000 : 0;
    entries.push({
      entryId,
      quantity,
      weightKg,
      productId: String(item.productId ?? '').trim() || undefined,
      specId: String(item.specId ?? '').trim() || undefined,
      name: String(item.name ?? '').trim() || undefined,
    });
  }
  return entries;
}

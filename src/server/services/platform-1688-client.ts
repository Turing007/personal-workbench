/**
 * 1688 开放平台客户端（卖家视角：订单/商品只读、改价与自联物流发货回传）。
 *
 * 重要：网关地址、参数组装与签名规则依据公开接入资料实现，尚未用真实
 * AppKey/AppSecret 联调。首次真实调用前必须对照开放平台控制台 / 官方 SDK
 * 校验 `buildRequest` 的报文格式；`normalizeOrder` 的字段映射也需以真实
 * 响应为准调整。同步业务逻辑（幂等、建档、映射）不依赖本文件的报文细节，
 * 已通过 mock 传输层做单元测试。
 */
import { createHmac } from 'node:crypto';
import {
  PLATFORM_1688,
  normalizePlatformLogisticsCompanies,
  type PlatformLogisticsCompany,
  type PlatformOrder,
  type PlatformOrderItem,
} from '../../shared/platform-orders.js';

export interface Platform1688Credentials {
  appKey: string;
  appSecret: string;
  accessToken?: string;
}

/** 传输层注入点：测试用 mock 替换，生产用 fetch。 */
export type PlatformTransport = (url: string, init?: { method?: string; body?: string }) => Promise<unknown>;

const DEFAULT_GATEWAY = 'https://gw.open.1688.com/openapi/';

async function fetchTransport(url: string, init?: { method?: string; body?: string }): Promise<unknown> {
  const response = await fetch(url, {
    method: init?.method ?? 'GET',
    body: init?.body,
    headers: init?.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
  });
  if (!response.ok) {
    // 网关的错误码/错误信息在响应体里，必须带出来才能定位签名/参数问题。
    const text = await response.text().catch(() => '');
    throw new Error(`1688 HTTP ${response.status}: ${text.slice(0, 500)}`);
  }
  return response.json();
}

/**
 * 1688 param2 签名（官方算法）：
 * s = urlPath（param2/1/<namespace>/<api>/<appKey>）+ 参数按 key 升序的「key+value」无分隔拼接；
 * signature = uppercase(hex(HMAC-SHA1(s, appSecret)))。签名因子不含 _aop_signature 本身。
 * 官方向量：secret=test123, urlPath=param2/1/system/currentTime/1000000, {a:1,b:2}
 * → 33E54F4F7B989E3E0E912D3FBD2F1A03CA7CCE88。
 */
export function sign1688(urlPath: string, params: Record<string, string>, appSecret: string): string {
  const joined = Object.keys(params).sort().map((k) => `${k}${params[k]}`).join('');
  return createHmac('sha1', appSecret).update(`${urlPath}${joined}`, 'utf8').digest('hex').toUpperCase();
}

function toCents(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.round(num * 100));
}

/** 1688 时间形如 20261209174259000+0800，取前 8 位日期（北京时间）。 */
function toDateKey(value: unknown): string {
  const text = String(value ?? '').trim();
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return new Date().toISOString().slice(0, 10);
}

/** 平台商品行重量换算成千克（weightUnit 可能为 g/kg/t）。 */
function toWeightKg(weight: unknown, unit: unknown): number {
  const num = Number(weight);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const normalized = String(unit ?? 'kg').trim().toLowerCase();
  const kg = normalized === 'g' || normalized === '克'
    ? num / 1000
    : normalized === 't' || normalized === '吨'
      ? num * 1000
      : num;
  return Math.round(kg * 1000) / 1000;
}

/**
 * 把 getSellerOrderList 真实报文归一化为中性结构（2026-12-09 联调实测）：
 * 单号取 baseInfo.idOfStr（id 为 number 会丢精度）；买家登录名已掩码，
 * 稳定查重键用 buyerOpenUid；商品行无商家编码，规格取 skuInfos；地址取 nativeLogistics。
 */
export function normalizeOrder(raw: Record<string, unknown>): PlatformOrder {
  const base = (raw.baseInfo ?? raw) as Record<string, unknown>;
  const itemsRaw = Array.isArray(raw.productItems) ? raw.productItems : [];
  const items: PlatformOrderItem[] = (itemsRaw as Array<Record<string, unknown>>).map((item) => {
    const quantity = Math.max(1, Math.trunc(Number(item.quantity ?? 1) || 1));
    const unitPriceCents = toCents(item.price);
    const amountCents = item.itemAmount != null ? toCents(item.itemAmount) : unitPriceCents * quantity;
    const skuInfos = Array.isArray(item.skuInfos) ? item.skuInfos as Array<Record<string, unknown>> : [];
    const images = Array.isArray(item.productImgUrl) ? item.productImgUrl as string[] : [];
    return {
      name: String(item.name ?? '').trim(),
      sku: '',
      specification: skuInfos.map((info) => String(info.value ?? '').trim()).filter(Boolean).join(' '),
      quantity,
      unitPriceCents,
      amountCents,
      productId: String(item.productID ?? '').trim(),
      specId: String(item.specId ?? '').trim(),
      // 最后一张为原图（前面是 80x80 缩略图）。
      imageUrl: String(images[images.length - 1] ?? '').trim(),
      entryId: String(item.subItemIDString ?? item.subItemID ?? '').trim(),
      weightKg: toWeightKg(item.weight, item.weightUnit),
    };
  });
  const logistics = (raw.nativeLogistics ?? {}) as Record<string, unknown>;
  const receiver = (base.receiverInfo ?? {}) as Record<string, unknown>;
  const buyerContact = (base.buyerContact ?? {}) as Record<string, unknown>;
  return {
    platform: PLATFORM_1688,
    platformOrderNo: String(base.idOfStr ?? base.id ?? '').trim(),
    orderedAt: toDateKey(base.createTime),
    buyerMemberId: String(base.buyerOpenUid ?? base.buyerLoginId ?? '').trim(),
    buyerName: String(base.buyerLoginId ?? '').trim(),
    recipientName: String(logistics.contactPerson ?? receiver.toFullName ?? '').trim(),
    recipientPhone: String(buyerContact.phone ?? '').trim(),
    recipientAddress: String(logistics.address ?? receiver.toArea ?? '').trim(),
    amountCents: toCents(base.totalAmount),
    shippingCents: toCents(base.shippingFee),
    platformFeeCents: 0,
    platformStatus: String(base.status ?? '').trim(),
    trackingNo: '',
    remark: String(base.remark ?? base.buyerFeedback ?? '').trim(),
    items,
  };
}

/** 1688 商品管理模块拉取的本店商品 SKU 中性结构。 */
export interface PlatformProductSkuSource {
  productId: string;
  specId: string;
  skuId: string;
  cargoNumber: string;
  title: string;
  specification: string;
  imageUrl: string;
  /** 商品首图（与平台列表一致），用于商品卡片默认展示。 */
  mainImageUrl: string;
  priceCents: number | null;
  status: string;
}

const IMAGE_HOST = 'https://cbu01.alicdn.com/';

/** 平台图片相对路径补全为可下载 URL。 */
export function platformImageUrl(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^https?:\/\//.test(text)) return text;
  return `${IMAGE_HOST}${text.replace(/^\/+/, '')}`;
}

/** 把 alibaba.product.list.get 报文展开为 SKU 行。 */
export function normalizeProductSkus(raw: Record<string, unknown>): PlatformProductSkuSource[] {
  const productId = String(raw.productID ?? '').trim();
  const title = String(raw.subject ?? '').trim();
  const status = String(raw.status ?? '').trim();
  const images = ((raw.image ?? {}) as Record<string, unknown>).images;
  const mainImage = platformImageUrl(Array.isArray(images) ? images[0] : '');
  const skus = Array.isArray(raw.skuInfos) ? raw.skuInfos as Array<Record<string, unknown>> : [];
  if (!skus.length) {
    return [{ productId, specId: '', skuId: '', cargoNumber: '', title, specification: '', imageUrl: mainImage, mainImageUrl: mainImage, priceCents: null, status }];
  }
  return skus.map((sku) => {
    const attributes = Array.isArray(sku.attributes) ? sku.attributes as Array<Record<string, unknown>> : [];
    return {
      productId,
      specId: String(sku.specId ?? '').trim(),
      skuId: String(sku.skuId ?? '').trim(),
      cargoNumber: String(sku.cargoNumber ?? '').trim(),
      title,
      specification: attributes.map((attr) => String(attr.attributeValue ?? '').trim()).filter(Boolean).join(' '),
      imageUrl: platformImageUrl(attributes.map((attr) => attr.skuImageUrl).find(Boolean) ?? mainImage),
      mainImageUrl: mainImage,
      priceCents: sku.price != null ? toCents(sku.price) : null,
      status,
    };
  });
}

export interface ListOrdersOptions {
  pageNo?: number;
  pageSize?: number;
}

export class Platform1688Client {
  constructor(
    private readonly credentials: Platform1688Credentials,
    private readonly transport: PlatformTransport = fetchTransport,
    private readonly gateway: string = DEFAULT_GATEWAY,
  ) {}

  /** 组装一次 API 请求：urlPath 参与签名，发送参数与签名因子完全一致。 */
  buildRequest(apiName: string, bizParams: Record<string, string>, namespace = 'com.alibaba.trade'): { url: string; body: string } {
    const urlPath = `param2/1/${namespace}/${apiName}/${this.credentials.appKey}`;
    const params: Record<string, string> = { ...bizParams };
    if (this.credentials.accessToken) params.access_token = this.credentials.accessToken;
    const signature = sign1688(urlPath, params, this.credentials.appSecret);
    const query = new URLSearchParams({ ...params, _aop_signature: signature }).toString();
    return { url: `${this.gateway}${urlPath}?${query}`, body: '' };
  }

  private async call(apiName: string, bizParams: Record<string, string>, namespace = 'com.alibaba.trade'): Promise<Record<string, unknown>> {
    const { url } = this.buildRequest(apiName, bizParams, namespace);
    const result = (await this.transport(url)) as Record<string, unknown>;
    if (result && typeof result === 'object' && 'error_response' in result) {
      const err = result.error_response as Record<string, unknown>;
      throw new Error(`1688 API ${apiName} 失败 [${String(err.code ?? '')}]: ${String(err.msg ?? err.message ?? '')}`);
    }
    return result;
  }

  /**
   * 拉取卖家订单列表。实测网关不收 Date 型时间参数（字符串/毫秒均报 ParamIllegal），
   * 故不传时间范围，由同步服务按 orderedAt 本地过滤；result 为订单数组，totalRecord 为总数。
   */
  async listOrders(options: ListOrdersOptions = {}): Promise<{ orders: PlatformOrder[]; total: number }> {
    const result = await this.call('alibaba.trade.getSellerOrderList', {
      // 实测翻页参数为 page（pageNo 会被忽略、永远返回第一页）。
      page: String(options.pageNo ?? 1),
      pageSize: String(options.pageSize ?? 50),
    });
    const list = Array.isArray(result.result) ? result.result : [];
    const orders = (list as Array<Record<string, unknown>>).map(normalizeOrder).filter((o) => o.platformOrderNo);
    return { orders, total: Number(result.totalRecord ?? orders.length) || orders.length };
  }

  /** 查询订单物流单号（卖家视角）。 */
  async getLogistics(orderId: string): Promise<string> {
    const result = await this.call('alibaba.trade.ec.getLogisticsInfos.sellerView', { orderId });
    const payload = (result.result ?? result) as Record<string, unknown>;
    const list = Array.isArray(payload.logisticsOrders) ? payload.logisticsOrders : [];
    const first = (list as Array<Record<string, unknown>>)[0];
    return String(first?.billNo ?? first?.logisticsCode ?? '').trim();
  }

  /**
   * 读取商品当前报价结构（改价前快照用）：各规格价格与可售数量、起批量、阶梯数、报价类型。
   * quoteType：0=普通报价、1=SKU规格报价、2/3=SKU区间报价；本店商品是 1，改价走 sku_price。
   * 阶梯数 >1 的商品不允许批量改价（整表替换会压平阶梯）。
   */
  async getProductPriceSummary(productId: string): Promise<{
    skus: Array<{ specId: string; priceCents: number; amountOnSale: number }>;
    minOrderQuantity: number;
    tierCount: number;
    quoteType: number;
  }> {
    const result = await this.call('alibaba.product.get', { productID: productId, webSite: '1688' }, 'com.alibaba.product');
    const info = (result.productInfo ?? result) as Record<string, unknown>;
    const saleInfo = (info.saleInfo ?? {}) as Record<string, unknown>;
    const ranges = Array.isArray(saleInfo.priceRanges) ? saleInfo.priceRanges as Array<Record<string, unknown>> : [];
    const skus = (Array.isArray(info.skuInfos) ? info.skuInfos as Array<Record<string, unknown>> : [])
      .map((sku) => ({
        specId: String(sku.specId ?? '').trim(),
        priceCents: toCents(sku.price),
        amountOnSale: Math.max(0, Math.trunc(Number(sku.amountOnSale ?? 0) || 0)),
      }))
      .filter((sku) => sku.specId);
    return {
      skus,
      minOrderQuantity: Math.max(1, Math.trunc(Number(saleInfo.minOrderQuantity ?? 1) || 1)),
      tierCount: ranges.length,
      quoteType: Math.trunc(Number(saleInfo.quoteType ?? -1)),
    };
  }

  /**
   * 回写规格售价（alibaba.product.price.update，「单独修改商品价格」）。
   * 官方参数表（2026-12-15 核对）：modifyType 必须匹配商品报价类型——
   * sku_price=SKU规格报价（quoteType=1），传 skuPrice[{specId, amountOnSale, price}]；
   * sku_price_range=SKU阶梯价，传 productPriceRange[{startQuantity, price}]（模型里没有 specId）；
   * none_sku_price/none_sku_price_range=无规格商品的单价/阶梯价。
   * 本店商品是 SKU 规格报价：必须走 sku_price，全量带上该商品所有规格（目标规格新价、
   * 其余当前价；amountOnSale 原样带回不动库存）。2026-12-14 曾用 sku_price_range 提交，
   * specId 被忽略、接口仍返回 success，价格纹丝不动——不要再改回区间类型。
   */
  async updateProductSkuPrices(input: {
    productId: string;
    entries: Array<{ specId: string; amountOnSale: number; priceCents: number }>;
  }): Promise<{ success: boolean; error: string }> {
    const result = await this.call('alibaba.product.price.update', {
      productId: input.productId,
      modifyType: 'sku_price',
      skuPrice: JSON.stringify(input.entries.map((entry) => ({
        specId: entry.specId,
        amountOnSale: Math.max(0, Math.trunc(entry.amountOnSale)),
        price: Number((entry.priceCents / 100).toFixed(2)),
      }))),
    }, 'com.alibaba.product');
    const success = result.success === true;
    if (success) return { success, error: '' };
    const message = String(result.errorMsg ?? result.error_message ?? '平台返回失败');
    const code = result.errorCode != null ? `（${String(result.errorCode)}）` : '';
    return { success, error: `${message}${code}` };
  }

  /** 拉取本店商品列表（alibaba.product.list.get，实测 2026-12-09），展开为 SKU 行。 */
  async listProducts(options: { pageNo?: number; pageSize?: number } = {}): Promise<{ skus: PlatformProductSkuSource[]; total: number }> {
    const result = await this.call('alibaba.product.list.get', {
      pageNo: String(options.pageNo ?? 1),
      pageSize: String(options.pageSize ?? 50),
      webSite: '1688',
    }, 'com.alibaba.product');
    const page = ((result.result ?? {}) as Record<string, unknown>).pageResult as Record<string, unknown> | undefined;
    const list = Array.isArray(page?.resultList) ? page!.resultList as Array<Record<string, unknown>> : [];
    const skus = list.flatMap(normalizeProductSkus).filter((sku) => sku.productId);
    return { skus, total: Number(page?.totalRecords ?? skus.length) || skus.length };
  }

  /**
   * 自联物流公司列表（alibaba.logistics.OpQueryLogisticCompanyList.offline）。
   * 返回的 companyNo 是发货回传 extBody.cpCode 的取值（不是数字 id）。
   */
  async listLogisticsCompanies(): Promise<PlatformLogisticsCompany[]> {
    const result = await this.call('alibaba.logistics.OpQueryLogisticCompanyList.offline', {}, 'com.alibaba.logistics');
    if (result.success === false) {
      const code = String(result.errorCode ?? '').trim();
      const message = String(result.errorMessage ?? result.extErrorMessage ?? '获取物流公司列表失败').trim();
      throw new Error(`1688 API OpQueryLogisticCompanyList.offline 失败${code ? ` [${code}]` : ''}: ${message}`);
    }
    return normalizePlatformLogisticsCompanies(Array.isArray(result.result) ? result.result : []);
  }

  /**
   * 自己联系物流发货（alibaba.logistics.OpDeliverySendOrder.offline）。
   * 单包裹：sendGoods 传订单子明细（sourceEntryId=subItemIDString，必须带 amount/weight），
   * extBody 传 { cpCode(=companyNo), logisticsCpName, mailNo }；不传 receiverInfo（官方示例提示会报系统繁忙）。
   */
  async deliverOfflineShipment(input: {
    orderNo: string;
    trackingNo: string;
    companyCode: string;
    companyName: string;
    entries: Array<{ entryId: string; quantity: number; weightKg: number }>;
  }): Promise<{ success: boolean; error: string }> {
    const sendGoods = JSON.stringify([{
      sourceId: input.orderNo,
      sendGoodEntries: input.entries.map((entry) => ({
        sourceEntryId: entry.entryId,
        amount: entry.quantity,
        weight: entry.weightKg,
      })),
    }]);
    const extBody = JSON.stringify({
      cpCode: input.companyCode,
      logisticsCpName: input.companyName,
      mailNo: input.trackingNo,
    });
    const result = await this.call(
      'alibaba.logistics.OpDeliverySendOrder.offline',
      { sendGoods, extBody },
      'com.alibaba.logistics',
    );
    if (result.success === true) return { success: true, error: '' };
    const payload = (result.result && typeof result.result === 'object' ? result.result : {}) as Record<string, unknown>;
    const code = String(result.errorCode ?? payload.errorCode ?? '').trim();
    const message = String(result.errorMessage ?? payload.errorMessage ?? result.errorMsg ?? '1688 发货回传失败').trim();
    const ext = String(result.extErrorMessage ?? payload.extErrorMessage ?? '').trim();
    const detail = [message, ext && ext !== message ? ext : ''].filter(Boolean).join('；') || '1688 发货回传失败';
    return { success: false, error: code ? `${detail}（${code}）` : detail };
  }
}

/**
 * 1688 卖家订单同步服务。
 * 红线：同步流程只调读接口、只写平台相关字段；已存在订单绝不覆盖人工修改的业务字段。
 * 显式写操作（改价 batchPriceChange、确认发货后的发货回传 pushOrderShipment）独立于同步，
 * 不由定时同步自动触发。订单号直接用平台单号；不新建客户（临时客户）；
 * 买家留言建单时写入备注；行图下载归档；未关联系统产品的平台行不进备货。
 */
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { DatabaseRepositories } from '../db/repositories.js';
import { PlatformSyncRepository } from '../db/platform-sync-repository.js';
import type { SettingsRepository } from '../db/settings-repository.js';
import type { FileStore } from '../files/file-store.js';
import { Platform1688Client, type ListOrdersOptions, type PlatformProductSkuSource } from './platform-1688-client.js';
import {
  PLATFORM_1688,
  isPlatformCancelledStatus,
  normalizePlatformLogisticsCompanies,
  parsePlatformShipmentEntries,
  type PlatformLogisticsCompany,
  type PlatformOrder,
  type PlatformShipmentPushResult,
  type PlatformSyncResult,
} from '../../shared/platform-orders.js';
import { calculateOutstandingCents, deriveFinancePaymentStatus, ONLINE_RECEIPT_PAYEE } from '../../shared/finance.js';

export interface PlatformOrderSource {
  listOrders(options?: ListOrdersOptions): Promise<{ orders: PlatformOrder[]; total: number }>;
  getLogistics(orderId: string): Promise<string>;
  listProducts?(options?: { pageNo?: number; pageSize?: number }): Promise<{ skus: PlatformProductSkuSource[]; total: number }>;
  getProductPriceSummary?(productId: string): Promise<{
    skus: Array<{ specId: string; priceCents: number; amountOnSale: number }>;
    minOrderQuantity: number;
    tierCount: number;
    quoteType: number;
  }>;
  updateProductSkuPrices?(input: {
    productId: string;
    entries: Array<{ specId: string; amountOnSale: number; priceCents: number }>;
  }): Promise<{ success: boolean; error: string }>;
  listLogisticsCompanies?(): Promise<PlatformLogisticsCompany[]>;
  deliverOfflineShipment?(input: {
    orderNo: string;
    trackingNo: string;
    companyCode: string;
    companyName: string;
    entries: Array<{ entryId: string; quantity: number; weightKg: number }>;
  }): Promise<{ success: boolean; error: string }>;
}

export interface SyncServiceOptions {
  database: DatabaseSync;
  repositories: DatabaseRepositories;
  settingsRepository: SettingsRepository;
  fileStore?: FileStore;
  /** 注入点：测试用 mock source，生产用真实客户端。 */
  sourceFactory?: (settings: { appKey: string; appSecret: string; accessToken: string }) => PlatformOrderSource;
  /**
   * 改价演练：置 true 时不调用平台写接口，直接按成功记账并更新本地价。
   * 只给隔离预览用（环境变量 WORKBENCH_1688_PRICE_DRY_RUN=1），避免点检时把真实店铺价格改掉。
   */
  priceDryRun?: boolean;
  now?: () => Date;
  scheduleFn?: (fn: () => void, ms: number) => unknown;
  clearFn?: (handle: unknown) => void;
}

function shanghaiDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

const FULL_WINDOW_DAYS = 90; // 新单补建只取近 90 天；已有单不论新旧都更新
const SYNC_INTERVAL_MS = 1 * 60 * 1000; // 每 1 分钟轻量增量同步一次新单
const INCREMENTAL_MAX_PAGES = 3; // 单次增量最多翻 3 页（150 单），防止突发爆单漏单
const PAGE_SIZE = 50;
const MAX_PAGES = 200;
/** 系统启用日：此前下单的平台单直接记「已发货」，不再进流程；平台已取消的记「已取消」。 */
const PLATFORM_GO_LIVE_DATE = '2026-12-01';

export class Platform1688SyncService {
  private readonly repo: PlatformSyncRepository;
  private readonly now: () => Date;
  private readonly scheduleFn: (fn: () => void, ms: number) => unknown;
  private readonly clearFn: (handle: unknown) => void;
  private timerHandle: unknown = null;
  private running = false;
  private lastResult: PlatformSyncResult | null = null;
  private lastError = '';
  private lastSyncAt = '';

  constructor(private readonly options: SyncServiceOptions) {
    this.repo = new PlatformSyncRepository(options.database);
    this.now = options.now ?? (() => new Date());
    this.scheduleFn = options.scheduleFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearFn = options.clearFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  private buildSource(): PlatformOrderSource {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (this.options.sourceFactory) return this.options.sourceFactory(settings);
    return new Platform1688Client({ appKey: settings.appKey, appSecret: settings.appSecret, accessToken: settings.accessToken });
  }

  getStatus() {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    return {
      enabled: settings.enabled,
      configured: Boolean(settings.appKey && settings.appSecret),
      running: this.running,
      lastSyncAt: this.lastSyncAt,
      lastResult: this.lastResult,
      lastError: this.lastError,
      openDeadLetters: this.repo.countOpenDeadLetters(),
    };
  }

  /** 手动/定时触发一次订单同步。full 参数保留兼容：新单补建取近 90 天，已有单不论新旧都更新。 */
  async syncOnce(full = false): Promise<PlatformSyncResult> {
    if (this.running) throw new Error('同步正在进行中');
    void full;
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) throw new Error('请先在设置页填写 1688 AppKey / AppSecret');
    this.running = true;
    const result: PlatformSyncResult = { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
    try {
      const source = this.buildSource();
      const end = this.now();
      const syncedAt = end.toISOString();
      // 网关不收 Date 型时间参数，按下单日期本地过滤（北京时间日期键）。
      // 新单补建只取近 90 天；已有单（改价/取消/状态变化）不论新旧都处理，避免晚出现的单漏建、状态不回流。
      const creationStartKey = shanghaiDateKey(new Date(end.getTime() - FULL_WINDOW_DAYS * 24 * 60 * 60 * 1000));
      const endKey = shanghaiDateKey(end);
      for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
        const { orders, total } = await source.listOrders({ pageNo, pageSize: PAGE_SIZE });
        result.fetched += orders.length;
        for (const order of orders) {
          const exists = this.repo.findOrderByPlatform(PLATFORM_1688, order.platformOrderNo) !== undefined
            || this.repo.findOrderByOrderNo(order.platformOrderNo) !== undefined;
          if (!exists && (order.orderedAt < creationStartKey || order.orderedAt > endKey)) {
            result.skipped += 1;
            continue;
          }
          try {
            const outcome = await this.upsertOrder(order, syncedAt);
            result[outcome] += 1;
          } catch (error) {
            result.failed += 1;
            this.repo.recordDeadLetter({
              platform: PLATFORM_1688,
              platformOrderNo: order.platformOrderNo,
              reason: error instanceof Error ? error.message : String(error),
              payload: order,
            });
          }
        }
        if (orders.length < PAGE_SIZE || pageNo * PAGE_SIZE >= total) break;
      }
      // 商品管理里维护的关联，应用到尚未关联的平台订单行（只填空）。
      this.repo.applySkuLinksToOrderItems();
      this.lastResult = result;
      this.lastError = '';
      this.lastSyncAt = syncedAt;
      return result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** 拉取本店商品 SKU 到商品管理模块（保留人工关联与已归档图片）。 */
  async syncProducts(): Promise<{ fetched: number; upserted: number }> {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) throw new Error('请先在设置页填写 1688 AppKey / AppSecret');
    const source = this.buildSource();
    if (!source.listProducts) throw new Error('当前来源不支持商品拉取');
    let fetched = 0;
    let upserted = 0;
    for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
      const { skus, total } = await source.listProducts({ pageNo, pageSize: PAGE_SIZE });
      fetched += skus.length;
      for (const sku of skus) {
        this.repo.upsertProductSku(sku);
        upserted += 1;
      }
      if (skus.length < PAGE_SIZE || pageNo * PAGE_SIZE >= total) break;
    }
    this.repo.applySkuLinksToOrderItems();
    return { fetched, upserted };
  }

  listProductSkus() {
    return this.repo.listProductSkus();
  }

  /** 单规格关联：转成商品级设置（一次覆盖该商品全部规格，与商品管理模块口径一致）。 */
  linkProductSku(id: number, systemProductId: number | null): boolean {
    const row = this.repo.getSkuRow(id);
    if (!row) return false;
    this.repo.saveProductSettings(row.product_id, { systemProductId });
    this.repo.applySkuLinksToOrderItems();
    return true;
  }

  /** 保存商品级设置：主机关联一次覆盖该商品全部规格（镜像到所有 SKU 行）。 */
  saveProductSettings(productId: string, patch: { systemProductId?: number | null }): boolean {
    if (!productId || !this.repo.productExists(productId)) return false;
    this.repo.saveProductSettings(productId, patch);
    if (patch.systemProductId !== undefined) this.repo.applySkuLinksToOrderItems();
    return true;
  }

  /**
   * 手动关联平台订单行：商品不在「1688 商品」列表（如已下架）时，从备货表直接补关联。
   * 会补一条（商品, 规格）SKU 行并写商品级关联，同商品同规格的订单行与以后拉到的同款订单都会自动带上。
   */
  linkOrderItem(itemId: number, systemProductId: number): { itemId: number; linkedCount: number } {
    const row = this.options.database.prepare(`
      SELECT oi.id, oi.platform_product_id, oi.platform_spec_id, oi.name, oi.specification, oi.remark, oi.product_id,
        o.platform, o.status AS order_status
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE oi.id = ?
    `).get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error('订单产品行不存在');
    if (!String(row.platform ?? '')) throw new Error('只有平台订单的产品行可以手动关联');
    if (String(row.order_status ?? '') !== 'pending_stock') throw new Error('只有待备货订单的产品行可以手动关联');
    if (row.product_id != null) throw new Error('该产品行已关联系统产品');
    const productId = String(row.platform_product_id ?? '').trim();
    const specId = String(row.platform_spec_id ?? '').trim();
    if (!productId || !specId) throw new Error('该产品行缺少平台商品/规格信息，无法关联');
    const product = this.options.database.prepare("SELECT id FROM products WHERE id = ? AND status = 'active'").get(systemProductId);
    if (!product) throw new Error('系统产品不存在或已停售');
    // 商品行的规格取 1688 原规格（现在存在行备注里），没有则退回当前规格。
    const platformSpec = String(row.remark ?? '').trim() || String(row.specification ?? '');
    this.options.repositories.runInTransaction(() => {
      this.repo.ensureSkuForLink(productId, specId, String(row.name ?? ''), platformSpec, systemProductId);
      // 只把「未关联」的 SKU 关联到本系统产品，避免把同链接下其它不同货物规格（如电池/充电器）强行改掉。
      this.repo.linkProductToSystemIfUnassigned(productId, systemProductId);
      this.repo.applySkuLinksToOrderItems();
    });
    const linkedCount = Number(this.options.database
      .prepare('SELECT COUNT(*) AS n FROM order_items WHERE platform_product_id = ? AND platform_spec_id = ? AND product_id = ?')
      .get(productId, specId, systemProductId)?.n ?? 0);
    return { itemId, linkedCount };
  }

  /**
   * 批量回写 1688 规格售价。护栏：必须显式 confirm；改价前旧价落审计表。
   * 按商品一次提交全量 skuPrice（modifyType=sku_price，amountOnSale 原样带回不动库存），
   * 只支持 SKU 规格报价（quoteType=1）；失败不中断其余；成功才更新本地价。
   */
  async batchPriceChange(input: {
    items: Array<{ skuRowId: number; newPriceCents: number }>;
    confirm: boolean;
    createdBy: string;
    /** 调价原因（选填），只进审计表便于日后回看，不回写平台。 */
    note?: string;
  }): Promise<{ batchId: string; dryRun: boolean; results: Array<{ skuRowId: number; success: boolean; error: string }> }> {
    if (!input.confirm) throw new Error('批量改价必须二次确认');
    if (!input.items.length) throw new Error('未选择要改价的商品');
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) throw new Error('请先在设置页填写 1688 AppKey / AppSecret');
    const source = this.buildSource();
    const dryRun = this.options.priceDryRun === true;
    // 必须绑定到 source：Platform1688Client 的方法内部用 this.call 发请求，
    // 直接取出来当函数调用会丢 this（线上实测报 Cannot read properties of undefined (reading 'call')）。
    const updateSkuPrices = source.updateProductSkuPrices?.bind(source);
    const getPriceSummary = source.getProductPriceSummary?.bind(source);
    if (!dryRun && (!updateSkuPrices || !getPriceSummary)) throw new Error('当前来源不支持改价');
    // 演练模式不会走到下面，但类型上仍需收窄成非空。
    if (!updateSkuPrices || !getPriceSummary) return { batchId: `B${Date.now()}`, dryRun, results: [] };
    const note = (input.note ?? '').trim().slice(0, 200);
    const batchId = `B${Date.now()}`;
    const results: Array<{ skuRowId: number; success: boolean; error: string }> = [];
    // 按商品分组：sku_price 提交该商品全部规格（目标规格新价、其余当前价）。
    const byProduct = new Map<string, Array<{ row: { id: number; product_id: string; spec_id: string; price_cents: number | null }; newPriceCents: number; auditId: number }>>();
    for (const item of input.items) {
      const row = this.repo.getSkuRow(item.skuRowId);
      if (!row) {
        results.push({ skuRowId: item.skuRowId, success: false, error: '商品 SKU 不存在' });
        continue;
      }
      if (!Number.isSafeInteger(item.newPriceCents) || item.newPriceCents <= 0) {
        results.push({ skuRowId: item.skuRowId, success: false, error: '新价必须为正整数（分）' });
        continue;
      }
      const auditId = this.repo.recordPriceChange({
        batchId,
        skuRowId: row.id,
        productId: row.product_id,
        specId: row.spec_id,
        oldPriceCents: row.price_cents,
        newPriceCents: item.newPriceCents,
        createdBy: input.createdBy,
        note,
      });
      const list = byProduct.get(row.product_id) ?? [];
      list.push({ row, newPriceCents: item.newPriceCents, auditId });
      byProduct.set(row.product_id, list);
    }
    // 演练模式：不碰平台接口，直接按成功记账，便于预览里点检整条交互。
    if (dryRun) {
      for (const group of byProduct.values()) {
        for (const entry of group) {
          this.repo.updateSkuLocalPrice(entry.row.id, entry.newPriceCents);
          this.repo.finishPriceChange(entry.auditId, 'success', '演练模式：未回写平台');
          results.push({ skuRowId: entry.row.id, success: true, error: '' });
        }
      }
      return { batchId, dryRun, results };
    }
    for (const [productId, group] of byProduct) {
      const failAll = (message: string) => {
        for (const entry of group) {
          this.repo.finishPriceChange(entry.auditId, 'failed', message);
          results.push({ skuRowId: entry.row.id, success: false, error: message });
        }
      };
      let summary: {
        skus: Array<{ specId: string; priceCents: number; amountOnSale: number }>;
        minOrderQuantity: number;
        tierCount: number;
        quoteType: number;
      };
      try {
        summary = await getPriceSummary(productId);
      } catch (error) {
        failAll(error instanceof Error ? error.message : String(error));
        continue;
      }
      if (summary.quoteType !== 1) {
        failAll(`该商品不是 SKU 规格报价（quoteType=${summary.quoteType}），暂不支持在线改价，请到 1688 后台修改`);
        continue;
      }
      if (summary.tierCount > 1) {
        failAll('多阶梯商品暂不支持批量改价（整表替换会压平阶梯）');
        continue;
      }
      if (!summary.skus.length) {
        failAll('平台未返回该商品的规格报价，请先同步 1688 商品后重试');
        continue;
      }
      const platformSkus = new Map(summary.skus.map((sku) => [sku.specId, sku]));
      const applicable: typeof group = [];
      for (const entry of group) {
        if (platformSkus.has(entry.row.spec_id)) {
          applicable.push(entry);
        } else {
          const message = '平台未找到该规格的报价，请先同步 1688 商品后重试';
          this.repo.finishPriceChange(entry.auditId, 'failed', message);
          results.push({ skuRowId: entry.row.id, success: false, error: message });
        }
      }
      if (!applicable.length) continue;
      const targets = new Map(applicable.map((entry) => [entry.row.spec_id, entry.newPriceCents]));
      // 全量 SKU：目标规格用新价，其它保持当前价；amountOnSale 原样带回，不改动可售库存。
      const entries = summary.skus.map((sku) => ({
        specId: sku.specId,
        amountOnSale: sku.amountOnSale,
        priceCents: targets.get(sku.specId) ?? sku.priceCents,
      }));
      let outcome: { success: boolean; error: string };
      try {
        outcome = await updateSkuPrices({ productId, entries });
      } catch (error) {
        outcome = { success: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.success) {
        for (const entry of applicable) {
          this.repo.updateSkuLocalPrice(entry.row.id, entry.newPriceCents);
          this.repo.finishPriceChange(entry.auditId, 'success', '');
          results.push({ skuRowId: entry.row.id, success: true, error: '' });
        }
      } else {
        for (const entry of applicable) {
          this.repo.finishPriceChange(entry.auditId, 'failed', outcome.error);
          results.push({ skuRowId: entry.row.id, success: false, error: outcome.error });
        }
      }
    }
    return { batchId, dryRun, results };
  }

  listPriceChanges(batchId?: string) {
    return this.repo.listPriceChanges(batchId);
  }

  listPriceChangesByProduct(productId: string, limit = 20) {
    return this.repo.listPriceChangesByProduct(productId, limit);
  }

  /**
   * 读取商品当前报价结构（只读），供改价弹窗显示起批量、阶梯数与报价类型。
   * 读失败不抛错：弹窗仍可编辑，提交时服务端还会再校验一次。
   * quoteType：1=SKU规格报价（可在线改价）；其它值不支持；-1=未知（读取失败）。
   */
  async getPriceSummary(productId: string): Promise<{
    ok: boolean;
    error: string;
    skus: Array<{ specId: string; priceCents: number; amountOnSale: number }>;
    minOrderQuantity: number;
    tierCount: number;
    quoteType: number;
  }> {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) return { ok: false, error: '未配置 1688 凭据', skus: [], minOrderQuantity: 1, tierCount: 0, quoteType: -1 };
    const source = this.buildSource();
    if (!source.getProductPriceSummary) return { ok: false, error: '当前来源不支持读取报价', skus: [], minOrderQuantity: 1, tierCount: 0, quoteType: -1 };
    try {
      const summary = await source.getProductPriceSummary(productId);
      return { ok: true, error: '', ...summary };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), skus: [], minOrderQuantity: 1, tierCount: 0, quoteType: -1 };
    }
  }

  /**
   * 读取 1688 自联物流公司列表（发货时选择物流公司用），优先读 settings 缓存。
   * refresh=true 强制重拉；拉取失败时保留原缓存并把错误带回前端提示。
   */
  async getLogisticsCompanies(options: { refresh?: boolean } = {}): Promise<{ companies: PlatformLogisticsCompany[]; error: string; refreshedAt: string }> {
    const cached = this.options.settingsRepository.getPlatform1688LogisticsCompanies();
    if (!options.refresh && cached.length) return { companies: cached, error: '', refreshedAt: '' };
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) {
      return { companies: cached, error: cached.length ? '' : '请先在设置页填写 1688 AppKey / AppSecret', refreshedAt: '' };
    }
    const source = this.buildSource();
    if (!source.listLogisticsCompanies) {
      return { companies: cached, error: cached.length ? '' : '当前来源不支持读取物流公司列表', refreshedAt: '' };
    }
    try {
      const listed = await source.listLogisticsCompanies();
      const companies = normalizePlatformLogisticsCompanies(listed);
      if (!companies.length) return { companies: cached, error: '1688 未返回物流公司列表', refreshedAt: '' };
      const saved = this.options.settingsRepository.savePlatform1688LogisticsCompanies(companies);
      return { companies: saved, error: '', refreshedAt: this.now().toISOString() };
    } catch (error) {
      return { companies: cached, error: error instanceof Error ? error.message : String(error), refreshedAt: '' };
    }
  }

  /**
   * 确认发货后把工作台填写的物流单号回传 1688（alibaba.logistics.OpDeliverySendOrder.offline）。
   * 护栏：
   * - 只在本地订单全部发完（status=shipped）、有物流单号、已选物流公司、有平台子订单快照时调用；
   * - 同一运单号已回传成功不重复调用；失败只记录状态与原因，绝不抛出影响本地发货结果；
   * - manual=true 用于手动重试：缺少前置条件时返回具体错误（不吞成 skipped）。
   */
  async pushOrderShipment(orderId: number, options: { manual?: boolean } = {}): Promise<PlatformShipmentPushResult> {
    const manual = options.manual === true;
    const state = this.repo.getPlatformShipmentState(orderId);
    if (!state) {
      if (manual) throw new Error('订单不存在');
      return { orderId, orderNo: '', success: false, skipped: true, error: '' };
    }
    const orderNo = state.order_no || state.platform_order_no;
    const result = (success: boolean, skipped: boolean, error: string): PlatformShipmentPushResult => ({ orderId, orderNo, success, skipped, error });
    const precondition = (message: string) => (manual ? result(false, false, message) : result(false, true, ''));
    if (state.platform !== PLATFORM_1688 || !state.platform_order_no.trim()) {
      return precondition('只有 1688 平台订单可以回传发货');
    }
    if (state.status !== 'shipped') {
      return precondition('订单尚未全部发完，不能回传 1688');
    }
    const trackingNo = state.tracking_no.trim();
    if (!trackingNo) {
      return precondition('订单没有物流单号，无法回传 1688');
    }
    if (state.platform_ship_status === 'success' && state.platform_ship_tracking_no.trim() === trackingNo) {
      return result(true, false, '');
    }
    const companyCode = state.logistics_company_code.trim();
    const companyName = state.logistics_company_name.trim();
    const nowIso = this.now().toISOString();
    const attempts = Math.max(0, state.platform_ship_attempts) + 1;
    const recordFailed = (message: string): PlatformShipmentPushResult => {
      this.repo.recordPlatformShipment(orderId, {
        status: 'failed',
        error: message,
        trackingNo,
        companyCode,
        companyName,
        attempts,
        updatedAt: nowIso,
      });
      return result(false, false, message);
    };
    const platformStatus = state.platform_status.trim();
    if (['waitbuyerreceive', 'confirm_goods_but_not_fund', 'success'].includes(platformStatus)) {
      // 平台侧已发货（可能人工在 1688 后台发过）：不重复调接口，直接记成功。
      this.repo.recordPlatformShipment(orderId, {
        status: 'success',
        error: '',
        trackingNo,
        companyCode,
        companyName,
        attempts: Math.max(0, state.platform_ship_attempts),
        pushedAt: nowIso,
        updatedAt: nowIso,
      });
      return result(true, true, '');
    }
    if (isPlatformCancelledStatus(platformStatus)) return recordFailed('平台订单已取消/关闭，无法回传发货');
    if (platformStatus === 'waitbuyerpay') return recordFailed('平台订单待买家付款，无法回传发货');
    if (!companyCode || !companyName) return recordFailed('缺少物流公司，请先选择物流公司后重试');
    const entries = parsePlatformShipmentEntries(state.platform_entries_json);
    if (!entries.length) return recordFailed('缺少 1688 平台子订单信息，请先同步 1688 订单后重试');
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) return recordFailed('请先在设置页填写 1688 AppKey / AppSecret');
    const source = this.buildSource();
    const deliver = source.deliverOfflineShipment?.bind(source);
    if (!deliver) return recordFailed('当前来源不支持 1688 发货回传');
    let outcome: { success: boolean; error: string };
    try {
      outcome = await deliver({
        orderNo: state.platform_order_no.trim(),
        trackingNo,
        companyCode,
        companyName,
        entries: entries.map((entry) => ({ entryId: entry.entryId, quantity: entry.quantity, weightKg: entry.weightKg })),
      });
    } catch (error) {
      outcome = { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.success) {
      this.repo.recordPlatformShipment(orderId, {
        status: 'success',
        error: '',
        trackingNo,
        companyCode,
        companyName,
        attempts,
        pushedAt: nowIso,
        updatedAt: nowIso,
      });
      return result(true, false, '');
    }
    return recordFailed(outcome.error || '1688 发货回传失败');
  }

  private async upsertOrder(order: PlatformOrder, syncedAt: string): Promise<'created' | 'updated' | 'skipped'> {
    if (!order.platformOrderNo) return 'skipped';
    const existing = this.repo.findOrderByPlatform(PLATFORM_1688, order.platformOrderNo);
    if (existing) {
      this.repo.updatePlatformFields(existing.id, {
        platformStatus: order.platformStatus,
        trackingNo: order.trackingNo,
        syncedAt,
      });
      this.repo.updateOrderPlatformEntries(existing.id, order.items, syncedAt);
      // 平台已取消：订单还完全未处理时自动归档；已有人工处理痕迹的只保留平台状态，人工处理。
      if (isPlatformCancelledStatus(order.platformStatus)) {
        this.options.repositories.cancelPlatformOrder(existing.id);
      } else {
        // 平台改价/优惠、代收状态变化：未发货且干净的订单金额跟随平台。
        this.reconcilePlatformMoney(existing.id, order, syncedAt);
      }
      return 'updated';
    }
    // 同步启用前手工建过的同单号订单：补上平台标记（认领），不再撞单号唯一约束进死信。
    const sameNo = this.repo.findOrderByOrderNo(order.platformOrderNo);
    if (sameNo) {
      if (String(sameNo.platform ?? '').trim()) {
        throw new Error(`订单号 ${order.platformOrderNo} 已被其它平台订单占用，请人工核对`);
      }
      this.repo.adoptOrder(sameNo.id, {
        platform: PLATFORM_1688,
        platformOrderNo: order.platformOrderNo,
        platformStatus: order.platformStatus,
        syncedAt,
      });
      this.repo.updateOrderPlatformEntries(sameNo.id, order.items, syncedAt);
      // 手工单的产品行按顺序补上平台商品/规格 ID（只补空），后续金额跟随、手动关联都能用。
      const ourItems = this.options.database
        .prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
        .all(sameNo.id) as Array<{ id?: unknown }>;
      if (ourItems.length === order.items.length) {
        const updateIds = this.options.database.prepare('UPDATE order_items SET platform_product_id = ?, platform_spec_id = ? WHERE id = ? AND COALESCE(platform_product_id, \'\') = \'\'');
        ourItems.forEach((item, index) => {
          const platformItem = order.items[index];
          updateIds.run(platformItem.productId, platformItem.specId, Number(item.id));
        });
      }
      this.repo.resolveDeadLettersByOrderNo(PLATFORM_1688, order.platformOrderNo);
      if (isPlatformCancelledStatus(order.platformStatus)) {
        this.options.repositories.cancelPlatformOrder(sameNo.id);
      } else {
        this.reconcilePlatformMoney(sameNo.id, order, syncedAt);
      }
      return 'updated';
    }
    if (!order.items.length) {
      this.repo.recordDeadLetter({ platform: PLATFORM_1688, platformOrderNo: order.platformOrderNo, reason: '订单无商品明细', payload: order });
      return 'skipped';
    }
    // 平台把买家登录名掩码（如「靳*」）时用真实收件人做临时客户名；不新建正式客户。
    const displayName = order.buyerName && !order.buyerName.includes('*')
      ? order.buyerName
      : (order.recipientName || order.buyerMemberId);
    const items = [];
    for (const item of order.items) {
      // 映射链：商品管理维护的关联优先（按商品+规格匹配，避免同规格串单），其次商家编码命中系统 SKU。
      const linked = this.repo.findSkuBySpec(item.productId, item.specId);
      let productId = linked?.system_product_id ?? null;
      if (productId == null && linked?.cargo_number) {
        productId = this.repo.findProductBySku(linked.cargo_number)?.id ?? null;
      }
      const imageRelativePath = await this.downloadItemImage(item.imageUrl, order.platformOrderNo);
      items.push({
        productId,
        name: item.name || '平台商品',
        sku: '',
        // 1688 拉取的原规格直接写入规格字段；内部备注留空供人工填写。
        specification: String(item.specification ?? '').trim(),
        remark: '',
        packCount: 1,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        amountCents: item.amountCents,
        imageRelativePath,
        platformSpecId: item.specId,
        platformProductId: item.productId,
        needsStock: true,
      });
    }
    const created = this.options.repositories.createOrder({
      // 订单号直接对接 1688 平台单号，不再生成 SO 号。
      orderNo: order.platformOrderNo,
      orderedAt: order.orderedAt,
      customerId: null,
      customerName: displayName,
      customerContactName: order.recipientName,
      customerContactPhone: order.recipientPhone,
      customerShippingInfo: order.recipientAddress,
      recipientName: order.recipientName,
      recipientInfo: order.recipientAddress,
      amountCents: order.amountCents,
      shippingCents: order.shippingCents,
      otherCostCents: order.platformFeeCents > 0 ? order.platformFeeCents : null,
      otherCostNote: order.platformFeeCents > 0 ? '1688 平台费用' : '',
      channel: 'online',
      paymentPolicy: 'before_ship',
      // 平台单先落草稿：人工编辑确认后再发布进入正式流程；重拉不覆盖人工修改。
      isDraft: true,
      // 平台已代收货款：按线上收款全额入账；待买家付款的单先不记，付款后同步自动补记。
      receipts: order.amountCents > 0 && order.platformStatus !== 'waitbuyerpay'
        ? [{ receivedAt: order.orderedAt, amountCents: order.amountCents, paymentMethod: '线上收款', payeeName: '', note: '' }]
        : [],
      platform: PLATFORM_1688,
      platformOrderNo: order.platformOrderNo,
      platformStatus: order.platformStatus,
      platformSyncedAt: syncedAt,
      trackingNo: order.trackingNo,
      remark: order.remark,
      createdBy: 'platform-sync',
      items,
    });
    // 建单后立即按平台状态定分流：平台已取消 → 归档不计应收；启用日前历史单 → 直接记已发货；其余留草稿。
    const createdId = Number((created as unknown as { id: number }).id);
    this.repo.updateOrderPlatformEntries(createdId, order.items, syncedAt);
    if (isPlatformCancelledStatus(order.platformStatus)) {
      this.options.repositories.cancelPlatformOrder(createdId);
    } else if (order.orderedAt < PLATFORM_GO_LIVE_DATE) {
      this.options.repositories.updateOrderStatus(createdId, 'shipped');
    }
    return 'created';
  }

  /**
   * 平台单金额跟随：只在订单未发货且未被人工处理时生效——
   * 无发货记录、无水单/发票/退款，收款只有建单时自动记的那笔。
   * 对齐行单价/金额（数量与规格保持人工口径）、运费与订单总额；收款跟随平台代收状态。
   */
  private reconcilePlatformMoney(orderId: number, platformOrder: PlatformOrder, syncedAt: string): void {
    const db = this.options.database;
    this.options.repositories.runInTransaction(() => {
      const order = db.prepare('SELECT status, created_at FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
      if (!order) return;
      const status = String(order.status ?? '');
      if (['shipped', 'merged', 'merged_back', 'split', 'cancelled'].includes(status)) return;
      if (this.options.repositories.hasOrderShipments(orderId)) return;
      const touched = db.prepare(`
        SELECT 1 AS found WHERE
          EXISTS (SELECT 1 FROM order_items WHERE order_id = ? AND COALESCE(shipped_quantity, 0) > 0)
          OR EXISTS (SELECT 1 FROM payment_proofs WHERE order_id = ?)
          OR EXISTS (SELECT 1 FROM finance_invoices WHERE order_id = ? AND status <> 'void')
          OR EXISTS (SELECT 1 FROM finance_refunds WHERE order_id = ?)
      `).get(orderId, orderId, orderId, orderId);
      if (touched) return;
      const receipts = db.prepare('SELECT id, payment_proof_id, created_at, amount_cents FROM finance_receipts WHERE order_id = ?').all(orderId) as Array<Record<string, unknown>>;
      const createdAt = String(order.created_at ?? '');
      // 收款被人工动过（水单生成、或有建单之后新增的收款）就不跟，交人工处理。
      if (receipts.some((receipt) => receipt.payment_proof_id != null || String(receipt.created_at ?? '') !== createdAt)) return;

      // 行金额跟随平台（按商品+规格成对匹配）；数量、报供规格保持人工口径。
      const items = db.prepare('SELECT id, platform_product_id, platform_spec_id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as Array<Record<string, unknown>>;
      const used = new Set<number>();
      for (const platformItem of platformOrder.items) {
        const match = items.find((item) => !used.has(Number(item.id))
          && String(item.platform_product_id ?? '') === platformItem.productId
          && String(item.platform_spec_id ?? '') === platformItem.specId);
        if (!match) continue;
        used.add(Number(match.id));
        db.prepare('UPDATE order_items SET unit_price_cents = ?, amount_cents = ?, updated_at = ? WHERE id = ?')
          .run(platformItem.unitPriceCents, platformItem.amountCents, syncedAt, Number(match.id));
      }
      const shippingCents = Math.max(0, Math.trunc(platformOrder.shippingCents));
      // 订单总额以平台实收为准（平台可能整单优惠，行金额之和未必等于总额）。
      const amountCents = Math.max(0, Math.trunc(platformOrder.amountCents));
      db.prepare('UPDATE orders SET amount_cents = ?, amount = ?, shipping_cents = ?, updated_at = ? WHERE id = ?')
        .run(amountCents, amountCents / 100, shippingCents, syncedAt, orderId);

      // 收款跟随平台代收：待买家付款不记已收；其他状态记全额（缺的补记、金额变了更新）。
      const waitPay = platformOrder.platformStatus === 'waitbuyerpay';
      const autoReceipt = receipts[0] as { id?: unknown; amount_cents?: unknown } | undefined;
      if (waitPay) {
        if (receipts.length) db.prepare('DELETE FROM finance_receipts WHERE order_id = ?').run(orderId);
      } else if (amountCents > 0 && (!autoReceipt || Number(autoReceipt.amount_cents ?? 0) !== amountCents)) {
        if (autoReceipt) {
          db.prepare('UPDATE finance_receipts SET amount_cents = ?, updated_at = ? WHERE id = ?').run(amountCents, syncedAt, Number(autoReceipt.id));
        } else {
          db.prepare(`
            INSERT INTO finance_receipts (order_id, payment_proof_id, received_at, amount_cents, payment_method, payee_name, note, created_at, updated_at)
            VALUES (?, NULL, ?, ?, '线上收款', ?, '', ?, ?)
          `).run(orderId, platformOrder.orderedAt, amountCents, ONLINE_RECEIPT_PAYEE, createdAt, syncedAt);
        }
      }
      const receivedCents = waitPay ? 0 : amountCents;
      db.prepare(`
        UPDATE order_finance SET receivable_cents = ?, received_cents = ?, outstanding_cents = ?, refunded_cents = 0,
          payment_status = ?, updated_at = ?
        WHERE order_id = ?
      `).run(amountCents, receivedCents, calculateOutstandingCents(amountCents, receivedCents), deriveFinancePaymentStatus(amountCents, receivedCents), syncedAt, orderId);
    });
  }

  /** 下载平台行图归档到本地附件；失败留痕但不阻塞建单。 */
  private async downloadItemImage(imageUrl: string, orderNo: string): Promise<string | null> {
    const fileStore = this.options.fileStore;
    if (!fileStore || !imageUrl) return null;
    try {
      const response = await fetch(imageUrl);
      if (!response.ok || !response.body) return null;
      const mime = response.headers.get('content-type') ?? 'image/jpeg';
      const extension = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
      const stored = await fileStore.saveImage(
        Readable.fromWeb(response.body as never),
        'order-detail',
        `1688-${orderNo}.${extension}`,
        mime,
      );
      return stored.relativePath;
    } catch {
      return null;
    }
  }

  /** 轻量增量拉单：只拉最新几页，某页全部订单均已入库则提前结束。每 1 分钟执行一次。 */
  async syncIncremental(): Promise<PlatformSyncResult> {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret || this.running) {
      return { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
    }
    this.running = true;
    const result: PlatformSyncResult = { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
    try {
      const source = this.buildSource();
      const end = this.now();
      const syncedAt = end.toISOString();
      const endKey = shanghaiDateKey(end);
      const creationStartKey = shanghaiDateKey(new Date(end.getTime() - FULL_WINDOW_DAYS * 24 * 60 * 60 * 1000));
      for (let pageNo = 1; pageNo <= INCREMENTAL_MAX_PAGES; pageNo += 1) {
        const { orders } = await source.listOrders({ pageNo, pageSize: PAGE_SIZE });
        result.fetched += orders.length;
        let pageAllExisting = orders.length > 0;
        for (const order of orders) {
          const exists = this.repo.findOrderByPlatform(PLATFORM_1688, order.platformOrderNo) !== undefined
            || this.repo.findOrderByOrderNo(order.platformOrderNo) !== undefined;
          if (!exists) pageAllExisting = false;
          if (!exists && (order.orderedAt < creationStartKey || order.orderedAt > endKey)) {
            result.skipped += 1;
            continue;
          }
          try {
            const outcome = await this.upsertOrder(order, syncedAt);
            result[outcome] += 1;
          } catch (error) {
            result.failed += 1;
            this.repo.recordDeadLetter({
              platform: PLATFORM_1688,
              platformOrderNo: order.platformOrderNo,
              reason: error instanceof Error ? error.message : String(error),
              payload: order,
            });
          }
        }
        if (orders.length < PAGE_SIZE || pageAllExisting) break;
      }
      if (result.created > 0 || result.updated > 0) {
        this.repo.applySkuLinksToOrderItems();
      }
      this.lastResult = result;
      this.lastError = '';
      this.lastSyncAt = syncedAt;
      return result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** 启动定时增量同步（每 1 分钟增量）。设置未启用时仍调度但跳过执行。 */
  start(): void {
    this.scheduleNext();
  }

  stop(): void {
    if (this.timerHandle !== null) this.clearFn(this.timerHandle);
    this.timerHandle = null;
  }

  private scheduleNext(): void {
    this.timerHandle = this.scheduleFn(() => {
      void this.runIfEnabled().finally(() => this.scheduleNext());
    }, SYNC_INTERVAL_MS);
  }

  private async runIfEnabled(): Promise<void> {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.enabled || !settings.appKey || !settings.appSecret) return;
    try {
      await this.syncIncremental();
    } catch {
      // 错误已记录在 lastError / 死信，定时任务不中断。
    }
  }

  listDeadLetters(includeResolved = false) {
    return this.repo.listDeadLetters(includeResolved);
  }

  resolveDeadLetter(id: number): void {
    this.repo.resolveDeadLetter(id);
  }
}

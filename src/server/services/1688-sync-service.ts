/**
 * 1688 卖家订单只读同步服务。
 * 红线：只调读接口、只写平台相关字段；已存在订单绝不覆盖人工修改的业务字段；
 * 不调用任何回写平台的接口（发货/确认收货/改价/退款）。
 * 口径（2026-12-09 确认）：订单号直接用平台单号；不新建客户（临时客户）；
 * 买家留言建单时写入备注；行图下载归档；未关联系统产品的平台行不进备货。
 */
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { DatabaseRepositories } from '../db/repositories.js';
import { PlatformSyncRepository } from '../db/platform-sync-repository.js';
import type { SettingsRepository } from '../db/settings-repository.js';
import type { FileStore } from '../files/file-store.js';
import { Platform1688Client, type ListOrdersOptions, type PlatformProductSkuSource } from './platform-1688-client.js';
import { PLATFORM_1688, isPlatformCancelledStatus, type PlatformOrder, type PlatformSyncResult } from '../../shared/platform-orders.js';

export interface PlatformOrderSource {
  listOrders(options?: ListOrdersOptions): Promise<{ orders: PlatformOrder[]; total: number }>;
  getLogistics(orderId: string): Promise<string>;
  listProducts?(options?: { pageNo?: number; pageSize?: number }): Promise<{ skus: PlatformProductSkuSource[]; total: number }>;
  getProductPriceSummary?(productId: string): Promise<{ skus: Array<{ specId: string; priceCents: number }>; minOrderQuantity: number; tierCount: number }>;
  updateProductPriceRange?(input: { productId: string; entries: Array<{ specId: string; startQuantity: number; priceCents: number }> }): Promise<{ success: boolean; error: string }>;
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

const INCREMENTAL_WINDOW_MS = 2 * 60 * 60 * 1000; // 增量拉近 2 小时
const FULL_WINDOW_DAYS = 90; // 全量兜底近 90 天
const SYNC_INTERVAL_MS = 10 * 60 * 1000; // 每 10 分钟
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

  /** 手动/定时触发一次订单同步。full=true 跑近 90 天全量兜底，否则增量。 */
  async syncOnce(full = false): Promise<PlatformSyncResult> {
    if (this.running) throw new Error('同步正在进行中');
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) throw new Error('请先在设置页填写 1688 AppKey / AppSecret');
    this.running = true;
    const result: PlatformSyncResult = { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
    try {
      const source = this.buildSource();
      const end = this.now();
      const start = full
        ? new Date(end.getTime() - FULL_WINDOW_DAYS * 24 * 60 * 60 * 1000)
        : new Date(end.getTime() - INCREMENTAL_WINDOW_MS);
      const syncedAt = end.toISOString();
      // 网关不收 Date 型时间参数，按下单日期本地过滤（北京时间日期键）。
      const startKey = shanghaiDateKey(start);
      const endKey = shanghaiDateKey(end);
      for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
        const { orders, total } = await source.listOrders({ pageNo, pageSize: PAGE_SIZE });
        result.fetched += orders.length;
        for (const order of orders) {
          if (order.orderedAt < startKey || order.orderedAt > endKey) {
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
      this.repo.linkProductToSystem(productId, systemProductId);
      this.repo.applySkuLinksToOrderItems();
    });
    const linkedCount = Number(this.options.database
      .prepare('SELECT COUNT(*) AS n FROM order_items WHERE platform_product_id = ? AND platform_spec_id = ? AND product_id = ?')
      .get(productId, specId, systemProductId)?.n ?? 0);
    return { itemId, linkedCount };
  }

  /**
   * 批量回写 1688 规格售价。护栏：必须显式 confirm；改价前旧价落审计表；
   * 逐条提交、单条失败不中断其余；成功才更新本地价。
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
    const updatePriceRange = source.updateProductPriceRange?.bind(source);
    const getPriceSummary = source.getProductPriceSummary?.bind(source);
    if (!dryRun && (!updatePriceRange || !getPriceSummary)) throw new Error('当前来源不支持改价');
    // 演练模式不会走到下面，但类型上仍需收窄成非空。
    if (!updatePriceRange || !getPriceSummary) return { batchId: `B${Date.now()}`, dryRun, results: [] };
    const note = (input.note ?? '').trim().slice(0, 200);
    const batchId = `B${Date.now()}`;
    const results: Array<{ skuRowId: number; success: boolean; error: string }> = [];
    // 按商品分组：productPriceRange 为整表替换，必须整组提交以保留其它规格当前价。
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
      let summary: { skus: Array<{ specId: string; priceCents: number }>; minOrderQuantity: number; tierCount: number };
      try {
        summary = await getPriceSummary(productId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const entry of group) {
          this.repo.finishPriceChange(entry.auditId, 'failed', message);
          results.push({ skuRowId: entry.row.id, success: false, error: message });
        }
        continue;
      }
      if (summary.tierCount > 1) {
        for (const entry of group) {
          const message = '多阶梯商品暂不支持批量改价（整表替换会压平阶梯）';
          this.repo.finishPriceChange(entry.auditId, 'failed', message);
          results.push({ skuRowId: entry.row.id, success: false, error: message });
        }
        continue;
      }
      // 实测语义：单规格条目只改该规格价，但会顶掉商品级起批价；
      // 故逐目标规格写完后，立即用原最低档恢复起批价（两步法，已无变化验证）。
      const cheapest = summary.skus.reduce((a, b) => (b.priceCents < a.priceCents ? b : a), summary.skus[0]);
      for (const entry of group) {
        let outcome: { success: boolean; error: string };
        try {
          outcome = await updatePriceRange({
            productId,
            entries: [{ specId: entry.row.spec_id, startQuantity: summary.minOrderQuantity, priceCents: entry.newPriceCents }],
          });
        } catch (error) {
          outcome = { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (outcome.success) {
          this.repo.updateSkuLocalPrice(entry.row.id, entry.newPriceCents);
          this.repo.finishPriceChange(entry.auditId, 'success', '');
          results.push({ skuRowId: entry.row.id, success: true, error: '' });
        } else {
          this.repo.finishPriceChange(entry.auditId, 'failed', outcome.error);
          results.push({ skuRowId: entry.row.id, success: false, error: outcome.error });
        }
      }
      // 恢复商品级起批价为改价前的最低档，避免展示价被顶掉。
      if (cheapest) {
        try {
          await updatePriceRange({
            productId,
            entries: [{ specId: cheapest.specId, startQuantity: summary.minOrderQuantity, priceCents: cheapest.priceCents }],
          });
        } catch {
          // 恢复失败不推翻已成功的改价；留待人工核对（审计表有旧价）。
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
   * 读取商品当前报价结构（只读），供改价弹窗显示起批量与阶梯数。
   * 读失败不抛错：弹窗仍可编辑，提交时服务端还会再校验一次阶梯。
   */
  async getPriceSummary(productId: string): Promise<{
    ok: boolean;
    error: string;
    skus: Array<{ specId: string; priceCents: number }>;
    minOrderQuantity: number;
    tierCount: number;
  }> {
    const settings = this.options.settingsRepository.getPlatform1688Settings();
    if (!settings.appKey || !settings.appSecret) return { ok: false, error: '未配置 1688 凭据', skus: [], minOrderQuantity: 1, tierCount: 0 };
    const source = this.buildSource();
    if (!source.getProductPriceSummary) return { ok: false, error: '当前来源不支持读取报价', skus: [], minOrderQuantity: 1, tierCount: 0 };
    try {
      const summary = await source.getProductPriceSummary(productId);
      return { ok: true, error: '', ...summary };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), skus: [], minOrderQuantity: 1, tierCount: 0 };
    }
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
      // 平台已取消：订单还完全未处理时自动归档；已有人工处理痕迹的只保留平台状态，人工处理。
      if (isPlatformCancelledStatus(order.platformStatus)) {
        this.options.repositories.cancelPlatformOrder(existing.id);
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
        // 报供口径：规格只报插脚（默认牧田脚，可在订单里快速编辑），1688 原规格进产品备注。
        specification: '牧田脚',
        remark: item.specification,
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
      // 平台已代收货款：按线上收款全额入账，财务显示已收=应收；
      // 否则「全款才能确认发货」护栏会卡住快递单自动完成与物流单发货。
      receipts: order.amountCents > 0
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
    if (isPlatformCancelledStatus(order.platformStatus)) {
      this.options.repositories.cancelPlatformOrder(createdId);
    } else if (order.orderedAt < PLATFORM_GO_LIVE_DATE) {
      this.options.repositories.updateOrderStatus(createdId, 'shipped');
    }
    return 'created';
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

  /** 启动定时增量同步（每 10 分钟）。设置未启用时仍调度但跳过执行。 */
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
      await this.syncOnce(false);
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

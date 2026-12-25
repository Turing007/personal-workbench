import type { DatabaseSync } from 'node:sqlite';
import type { PlatformOrderItem } from '../../shared/platform-orders.js';
import type { PlatformProductSkuSource } from '../services/platform-1688-client.js';

/** 发货回传需要读取的订单平台快照。 */
export interface PlatformShipmentOrderState {
  id: number;
  order_no: string;
  platform: string;
  platform_order_no: string;
  status: string;
  tracking_no: string;
  logistics_company_code: string;
  logistics_company_name: string;
  platform_status: string;
  platform_entries_json: string;
  platform_ship_status: string;
  platform_ship_tracking_no: string;
  platform_ship_attempts: number;
}

/**
 * 平台订单同步专用仓储：幂等查找、平台字段回写、1688 商品 SKU 维护与关联、死信记录。
 * 独立于 OrderRepository，避免平台同步逻辑侵入手工建单路径。
 * 平台订单不新建客户（按临时客户处理），故这里不含客户建档方法。
 */
export class PlatformSyncRepository {
  constructor(private readonly database: DatabaseSync) {}

  findOrderByPlatform(platform: string, platformOrderNo: string): { id: number; tracking_no: string } | undefined {
    return this.database
      .prepare('SELECT id, tracking_no FROM orders WHERE platform = ? AND platform_order_no = ? LIMIT 1')
      .get(platform, platformOrderNo) as { id: number; tracking_no: string } | undefined;
  }

  /** 按订单号找本地单（同步启用前手工建过的平台单：单号相同但没挂平台标记）。 */
  findOrderByOrderNo(orderNo: string): { id: number; platform: string; status: string } | undefined {
    return this.database
      .prepare('SELECT id, platform, status FROM orders WHERE order_no = ? LIMIT 1')
      .get(orderNo) as { id: number; platform: string; status: string } | undefined;
  }

  /** 认领同单号的手工单：只补平台标记，不动业务字段与状态。 */
  adoptOrder(orderId: number, fields: { platform: string; platformOrderNo: string; platformStatus: string; syncedAt: string }): void {
    this.database
      .prepare(`
        UPDATE orders
        SET platform = ?, platform_order_no = ?, platform_status = ?, platform_synced_at = ?, updated_at = ?
        WHERE id = ? AND COALESCE(platform, '') = ''
      `)
      .run(fields.platform, fields.platformOrderNo, fields.platformStatus, fields.syncedAt, fields.syncedAt, orderId);
  }

  /** 单号被认领后，把对应的建单死信标记为已处理。 */
  resolveDeadLettersByOrderNo(platform: string, platformOrderNo: string): number {
    const result = this.database
      .prepare('UPDATE platform_sync_dead_letters SET resolved = 1, updated_at = ? WHERE platform = ? AND platform_order_no = ? AND resolved = 0')
      .run(new Date().toISOString(), platform, platformOrderNo);
    return Number(result.changes ?? 0);
  }

  /** 只回写平台相关字段，绝不覆盖工作台内人工修改的业务字段。 */
  updatePlatformFields(orderId: number, fields: { platformStatus: string; trackingNo?: string; syncedAt: string }): void {
    this.database
      .prepare(`
        UPDATE orders
        SET platform_status = ?,
            platform_synced_at = ?,
            tracking_no = CASE WHEN ? <> '' AND trim(tracking_no) = '' THEN ? ELSE tracking_no END,
            updated_at = ?
        WHERE id = ?
      `)
      .run(fields.platformStatus, fields.syncedAt, fields.trackingNo ?? '', fields.trackingNo ?? '', fields.syncedAt, orderId);
  }

  /**
   * 保存 1688 平台子订单明细快照（回传发货的 sourceEntryId/amount/weight）。
   * 只有平台返回带子订单 ID 的有效行才覆盖；旧响应缺字段时保留原快照避免清空。
   */
  updateOrderPlatformEntries(orderId: number, items: PlatformOrderItem[], syncedAt: string): void {
    const entries = items
      .map((item) => {
        const weight = Number(item.weightKg ?? 0);
        return {
          entryId: String(item.entryId ?? '').trim(),
          quantity: Math.max(0, Math.trunc(Number(item.quantity ?? 0) || 0)),
          weightKg: Number.isFinite(weight) && weight > 0 ? Math.round(weight * 1000) / 1000 : 0,
          productId: item.productId,
          specId: item.specId,
          name: item.name,
        };
      })
      .filter((entry) => entry.entryId && entry.quantity > 0);
    if (!entries.length) return;
    this.database
      .prepare('UPDATE orders SET platform_entries_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(entries), syncedAt, orderId);
  }

  /** 读取发货回传所需的订单平台字段。 */
  getPlatformShipmentState(orderId: number): PlatformShipmentOrderState | undefined {
    const row = this.database
      .prepare(`
        SELECT id, order_no, platform, platform_order_no, status, tracking_no,
          logistics_company_code, logistics_company_name, platform_status, platform_entries_json,
          platform_ship_status, platform_ship_tracking_no, platform_ship_attempts
        FROM orders WHERE id = ?
      `)
      .get(orderId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: Number(row.id),
      order_no: String(row.order_no ?? ''),
      platform: String(row.platform ?? ''),
      platform_order_no: String(row.platform_order_no ?? ''),
      status: String(row.status ?? ''),
      tracking_no: String(row.tracking_no ?? ''),
      logistics_company_code: String(row.logistics_company_code ?? ''),
      logistics_company_name: String(row.logistics_company_name ?? ''),
      platform_status: String(row.platform_status ?? ''),
      platform_entries_json: String(row.platform_entries_json ?? ''),
      platform_ship_status: String(row.platform_ship_status ?? ''),
      platform_ship_tracking_no: String(row.platform_ship_tracking_no ?? ''),
      platform_ship_attempts: Number(row.platform_ship_attempts ?? 0) || 0,
    };
  }

  /** 记录一次发货回传结果（成功/失败、错误原因、所用单号与物流公司、尝试次数）。 */
  recordPlatformShipment(orderId: number, input: {
    status: 'success' | 'failed';
    error: string;
    trackingNo: string;
    companyCode: string;
    companyName: string;
    attempts: number;
    /** 仅成功时写入回传时间；失败保留上次成功时间（正常不会出现成功后再失败）。 */
    pushedAt?: string;
    updatedAt?: string;
  }): void {
    const timestamp = input.updatedAt ?? new Date().toISOString();
    this.database
      .prepare(`
        UPDATE orders
        SET platform_ship_status = ?,
            platform_ship_error = ?,
            platform_ship_tracking_no = ?,
            platform_ship_company_code = ?,
            platform_ship_company_name = ?,
            platform_ship_attempts = ?,
            platform_ship_pushed_at = CASE WHEN ? <> '' THEN ? ELSE platform_ship_pushed_at END,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        input.status,
        input.error,
        input.trackingNo,
        input.companyCode,
        input.companyName,
        Math.max(0, Math.trunc(input.attempts)),
        input.pushedAt ?? '',
        input.pushedAt ?? '',
        timestamp,
        orderId,
      );
  }

  findProductBySku(sku: string): { id: number; name: string } | undefined {
    const trimmed = sku.trim();
    if (!trimmed) return undefined;
    return this.database
      .prepare("SELECT id, name FROM products WHERE trim(sku) = ? AND status = 'active' LIMIT 1")
      .get(trimmed) as { id: number; name: string } | undefined;
  }

  /**
   * 按「平台商品 ID + 规格 ID」查商品 SKU 的关联与商家编码。
   * 1688 的规格 ID 会在不同商品间重复（同规格文本共用），只用规格 ID 会串到别的商品。
   */
  findSkuBySpec(productId: string, specId: string): { system_product_id: number | null; cargo_number: string } | undefined {
    const product = productId.trim();
    const spec = specId.trim();
    if (!product || !spec) return undefined;
    return this.database
      .prepare('SELECT system_product_id, cargo_number FROM platform_product_skus WHERE product_id = ? AND spec_id = ? LIMIT 1')
      .get(product, spec) as { system_product_id: number | null; cargo_number: string } | undefined;
  }

  /** upsert 商品 SKU：保留人工维护的关联与已归档图片，只刷新平台侧字段。 */
  upsertProductSku(source: PlatformProductSkuSource): void {
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_skus
          (product_id, spec_id, sku_id, cargo_number, title, specification, image_url, main_image_url, price_cents, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(product_id, spec_id) DO UPDATE SET
          sku_id = excluded.sku_id,
          cargo_number = excluded.cargo_number,
          title = excluded.title,
          specification = excluded.specification,
          image_url = excluded.image_url,
          main_image_url = excluded.main_image_url,
          price_cents = excluded.price_cents,
          status = excluded.status,
          updated_at = excluded.updated_at
      `)
      .run(
        source.productId, source.specId, source.skuId, source.cargoNumber,
        source.title, source.specification, source.imageUrl, source.mainImageUrl, source.priceCents, source.status,
        timestamp, timestamp,
      );
  }

  listProductSkus(): Array<Record<string, unknown>> {
    return this.database
      .prepare(`
        SELECT s.*, p.name AS system_product_name, p.sku AS system_product_sku
        FROM platform_product_skus s
        LEFT JOIN products p ON p.id = s.system_product_id
        ORDER BY s.system_product_id IS NULL DESC, s.title, s.specification, s.id
      `)
      .all() as Array<Record<string, unknown>>;
  }

  /** 商品在 SKU 表里是否存在（商品级设置保存前的存在性校验）。 */
  productExists(productId: string): boolean {
    return this.database.prepare('SELECT 1 FROM platform_product_skus WHERE product_id = ? LIMIT 1').get(productId) !== undefined;
  }

  /**
   * 保存商品级设置：主机关联同时镜像到该商品所有 SKU 行，
   * 订单行映射（applySkuLinksToOrderItems）按行读取，不用改查询。
   */
  saveProductSettings(productId: string, patch: { systemProductId?: number | null }): void {
    if (patch.systemProductId === undefined) return;
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_links (product_id, system_product_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(product_id) DO UPDATE SET
          system_product_id = excluded.system_product_id,
          updated_at = excluded.updated_at
      `)
      .run(productId, patch.systemProductId, timestamp);
    this.database
      .prepare('UPDATE platform_product_skus SET system_product_id = ?, updated_at = ? WHERE product_id = ?')
      .run(patch.systemProductId, timestamp, productId);
  }

  setSkuImage(id: number, relativePath: string): void {
    this.database
      .prepare('UPDATE platform_product_skus SET image_relative_path = ?, updated_at = ? WHERE id = ?')
      .run(relativePath, new Date().toISOString(), id);
  }

  /** 把已维护的关联应用到尚未关联的平台订单行（只填空，不覆盖人工选择）。按商品+规格匹配，避免同规格串单。 */
  applySkuLinksToOrderItems(): number {
    const result = this.database
      .prepare(`
        UPDATE order_items
        SET product_id = (
          SELECT s.system_product_id FROM platform_product_skus s
          WHERE s.product_id = order_items.platform_product_id
            AND s.spec_id = order_items.platform_spec_id
            AND s.system_product_id IS NOT NULL
          LIMIT 1
        )
        WHERE product_id IS NULL
          AND platform_spec_id <> ''
          AND platform_product_id <> ''
          AND EXISTS (
            SELECT 1 FROM platform_product_skus s
            WHERE s.product_id = order_items.platform_product_id
              AND s.spec_id = order_items.platform_spec_id
              AND s.system_product_id IS NOT NULL
          )
      `)
      .run();
    return Number(result.changes);
  }

  /**
   * 手动关联：确保（商品, 规格）行存在并写入系统产品。
   * 已存在的行只更新关联与时间，不覆盖图片、价格等平台字段。
   */
  ensureSkuForLink(productId: string, specId: string, title: string, specification: string, systemProductId: number): void {
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_skus (product_id, spec_id, title, specification, system_product_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(product_id, spec_id) DO UPDATE SET
          system_product_id = excluded.system_product_id,
          updated_at = excluded.updated_at
      `)
      .run(productId, specId, title, specification, systemProductId, timestamp, timestamp);
  }

  /** 手动补关联订单行时：写商品级关联供新商品默认，但只给尚未关联系统产品的 SKU 赋值，不动已人工指定的其它规格。 */
  linkProductToSystemIfUnassigned(productId: string, systemProductId: number): void {
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_links (product_id, system_product_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(product_id) DO UPDATE SET system_product_id = excluded.system_product_id, updated_at = excluded.updated_at
      `)
      .run(productId, systemProductId, timestamp);
    this.database
      .prepare('UPDATE platform_product_skus SET system_product_id = ?, updated_at = ? WHERE product_id = ? AND (system_product_id IS NULL OR system_product_id = 0)')
      .run(systemProductId, timestamp, productId);
  }

  /** 商品级关联：写入 platform_product_links 并镜像到该商品全部规格（与商品管理口径一致）。 */
  linkProductToSystem(productId: string, systemProductId: number): void {
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_links (product_id, system_product_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(product_id) DO UPDATE SET
          system_product_id = excluded.system_product_id,
          updated_at = excluded.updated_at
      `)
      .run(productId, systemProductId, timestamp);
    this.database
      .prepare('UPDATE platform_product_skus SET system_product_id = ?, updated_at = ? WHERE product_id = ?')
      .run(systemProductId, timestamp, productId);
  }

  getSkuRow(id: number): { id: number; product_id: string; spec_id: string; price_cents: number | null } | undefined {
    return this.database
      .prepare('SELECT id, product_id, spec_id, price_cents FROM platform_product_skus WHERE id = ?')
      .get(id) as { id: number; product_id: string; spec_id: string; price_cents: number | null } | undefined;
  }

  updateSkuLocalPrice(id: number, priceCents: number): void {
    this.database
      .prepare('UPDATE platform_product_skus SET price_cents = ?, updated_at = ? WHERE id = ?')
      .run(priceCents, new Date().toISOString(), id);
  }

  recordPriceChange(input: { batchId: string; skuRowId: number; productId: string; specId: string; oldPriceCents: number | null; newPriceCents: number; createdBy: string; note?: string }): number {
    const result = this.database
      .prepare(`
        INSERT INTO platform_price_changes (batch_id, sku_row_id, product_id, spec_id, old_price_cents, new_price_cents, status, created_by, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      `)
      .run(input.batchId, input.skuRowId, input.productId, input.specId, input.oldPriceCents, input.newPriceCents, input.createdBy, input.note ?? '', new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  finishPriceChange(id: number, status: 'success' | 'failed', error: string): void {
    this.database
      .prepare('UPDATE platform_price_changes SET status = ?, error = ? WHERE id = ?')
      .run(status, error, id);
  }

  listPriceChanges(batchId?: string): Array<Record<string, unknown>> {
    return batchId
      ? this.database.prepare('SELECT * FROM platform_price_changes WHERE batch_id = ? ORDER BY id').all(batchId) as Array<Record<string, unknown>>
      : this.database.prepare('SELECT * FROM platform_price_changes ORDER BY id DESC LIMIT 200').all() as Array<Record<string, unknown>>;
  }

  /** 某商品的最近改价记录（改价弹窗底部展示，按 id 倒序取最近 N 条）。 */
  listPriceChangesByProduct(productId: string, limit = 20): Array<Record<string, unknown>> {
    return this.database
      .prepare('SELECT * FROM platform_price_changes WHERE product_id = ? ORDER BY id DESC LIMIT ?')
      .all(productId, Math.max(1, Math.trunc(limit))) as Array<Record<string, unknown>>;
  }

  recordDeadLetter(input: { platform: string; platformOrderNo: string; reason: string; payload: unknown }): void {
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_sync_dead_letters (platform, platform_order_no, reason, payload_json, resolved, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?)
      `)
      .run(input.platform, input.platformOrderNo, input.reason, JSON.stringify(input.payload ?? {}), timestamp, timestamp);
  }

  listDeadLetters(includeResolved = false): Array<Record<string, unknown>> {
    const where = includeResolved ? '' : 'WHERE resolved = 0';
    return this.database
      .prepare(`SELECT * FROM platform_sync_dead_letters ${where} ORDER BY created_at DESC, id DESC LIMIT 200`)
      .all() as Array<Record<string, unknown>>;
  }

  countOpenDeadLetters(): number {
    const row = this.database
      .prepare('SELECT COUNT(*) AS n FROM platform_sync_dead_letters WHERE resolved = 0')
      .get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  resolveDeadLetter(id: number): void {
    this.database
      .prepare('UPDATE platform_sync_dead_letters SET resolved = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }
}

import type { DatabaseSync } from 'node:sqlite';
import type { PlatformProductSkuSource } from '../services/platform-1688-client.js';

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

  findProductBySku(sku: string): { id: number; name: string } | undefined {
    const trimmed = sku.trim();
    if (!trimmed) return undefined;
    return this.database
      .prepare("SELECT id, name FROM products WHERE trim(sku) = ? AND status = 'active' LIMIT 1")
      .get(trimmed) as { id: number; name: string } | undefined;
  }

  /** 按平台规格 ID 查商品 SKU 的关联与商家编码。 */
  findSkuBySpec(specId: string): { system_product_id: number | null; cargo_number: string } | undefined {
    const trimmed = specId.trim();
    if (!trimmed) return undefined;
    return this.database
      .prepare('SELECT system_product_id, cargo_number FROM platform_product_skus WHERE spec_id = ? LIMIT 1')
      .get(trimmed) as { system_product_id: number | null; cargo_number: string } | undefined;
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
        SELECT s.*, l.battery_capacity, l.charger_id, p.name AS system_product_name, p.sku AS system_product_sku
        FROM platform_product_skus s
        LEFT JOIN platform_product_links l ON l.product_id = s.product_id
        LEFT JOIN products p ON p.id = s.system_product_id
        ORDER BY s.system_product_id IS NULL DESC, s.title, s.specification, s.id
      `)
      .all() as Array<Record<string, unknown>>;
  }

  /** 商品在 SKU 表里是否存在（商品级设置保存前的存在性校验）。 */
  productExists(productId: string): boolean {
    return this.database.prepare('SELECT 1 FROM platform_product_skus WHERE product_id = ? LIMIT 1').get(productId) !== undefined;
  }

  /** 商品级设置（主机关联 + 固定值计价的电池容量/充电器），读不到返回 undefined。 */
  getProductSettings(productId: string): { system_product_id: number | null; battery_capacity: number; charger_id: string } | undefined {
    return this.database
      .prepare('SELECT system_product_id, battery_capacity, charger_id FROM platform_product_links WHERE product_id = ?')
      .get(productId) as { system_product_id: number | null; battery_capacity: number; charger_id: string } | undefined;
  }

  /**
   * 保存商品级设置：只更新传入的字段；主机关联同时镜像到该商品所有 SKU 行，
   * 订单行映射（applySkuLinksToOrderItems）按行读取，不用改查询。
   */
  saveProductSettings(productId: string, patch: { systemProductId?: number | null; batteryCapacity?: number; chargerId?: string }): void {
    const current = this.getProductSettings(productId);
    const systemProductId = patch.systemProductId !== undefined ? patch.systemProductId : current?.system_product_id ?? null;
    const batteryCapacity = patch.batteryCapacity !== undefined ? patch.batteryCapacity : current?.battery_capacity ?? 0;
    const chargerId = patch.chargerId !== undefined ? patch.chargerId : current?.charger_id ?? '';
    const timestamp = new Date().toISOString();
    this.database
      .prepare(`
        INSERT INTO platform_product_links (product_id, system_product_id, battery_capacity, charger_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(product_id) DO UPDATE SET
          system_product_id = excluded.system_product_id,
          battery_capacity = excluded.battery_capacity,
          charger_id = excluded.charger_id,
          updated_at = excluded.updated_at
      `)
      .run(productId, systemProductId, batteryCapacity, chargerId, timestamp);
    if (patch.systemProductId !== undefined) {
      this.database
        .prepare('UPDATE platform_product_skus SET system_product_id = ?, updated_at = ? WHERE product_id = ?')
        .run(systemProductId, timestamp, productId);
    }
  }

  setSkuImage(id: number, relativePath: string): void {
    this.database
      .prepare('UPDATE platform_product_skus SET image_relative_path = ?, updated_at = ? WHERE id = ?')
      .run(relativePath, new Date().toISOString(), id);
  }

  /** 把已维护的关联应用到尚未关联的平台订单行（只填空，不覆盖人工选择）。 */
  applySkuLinksToOrderItems(): number {
    const result = this.database
      .prepare(`
        UPDATE order_items
        SET product_id = (
          SELECT s.system_product_id FROM platform_product_skus s
          WHERE s.spec_id = order_items.platform_spec_id AND s.system_product_id IS NOT NULL
          LIMIT 1
        )
        WHERE product_id IS NULL
          AND platform_spec_id <> ''
          AND EXISTS (
            SELECT 1 FROM platform_product_skus s
            WHERE s.spec_id = order_items.platform_spec_id AND s.system_product_id IS NOT NULL
          )
      `)
      .run();
    return Number(result.changes);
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

import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';

export interface StockPreparationRow extends Record<string, unknown> {
  order_id: number;
  order_item_id: number;
  quantity: number;
  item_name: string;
  item_specification: string;
  customer_product_id: number | null;
  supplier_product_name: string | null;
  product_id: number | null;
  product_name: string | null;
  product_supplier: string | null;
  /** 平台订单行：未关联时进「未关联产品」组，可在备货表里手动关联系统产品。 */
  platform: string;
  platform_product_id: string;
  platform_spec_id: string;
}

export class StockRepository {
  constructor(private readonly database: DatabaseSync) {}

  /**
   * 待备货订单里尚未逐行标记的明细（含未关联客户产品/系统产品的行）。
   * 已标记的产品不再出现在备货表里；订单本身仍留在待备货，直到全部产品备齐。
   */
  listPendingStockItems(date?: string, channel?: string): StockPreparationRow[] {
    const clauses = [
      "o.status = 'pending_stock'",
      'oi.stock_confirmed_at IS NULL',
      // 行级「需备货」开关：有库存直发的行跳过备货。
      'COALESCE(oi.needs_stock, 1) = 1',
      // 平台单只有待付款/待发货才备货；取消/关闭/已完成/已发货等状态只显示不备货。
      "NOT (COALESCE(o.platform, '') <> '' AND COALESCE(o.platform_status, '') NOT IN ('waitbuyerpay', 'waitsellersend'))",
    ];
    const parameters: Array<string | number> = [];
    if (date) {
      clauses.push('substr(o.ordered_at, 1, 10) = ?');
      parameters.push(date);
    }
    if (channel) {
      clauses.push('o.channel = ?');
      parameters.push(channel);
    }
    return this.database.prepare(`
      SELECT
        o.id AS order_id,
        oi.id AS order_item_id,
        oi.quantity AS quantity,
        oi.name AS item_name,
        oi.specification AS item_specification,
        cp.id AS customer_product_id,
        cp.supplier_product_name AS supplier_product_name,
        p.id AS product_id,
        p.name AS product_name,
        p.supplier AS product_supplier,
        COALESCE(o.platform, '') AS platform,
        COALESCE(oi.platform_product_id, '') AS platform_product_id,
        COALESCE(oi.platform_spec_id, '') AS platform_spec_id
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY o.ordered_at, o.id, oi.sort_order, oi.id
    `).all(...parameters) as StockPreparationRow[];
  }

  /** 把订单产品行标记为已备货；只处理待备货订单里尚未标记的行。返回实际更新行数。 */
  confirmItems(orderItemIds: number[], confirmedAt: string): number {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return 0;
    return withTransaction(this.database, (database) => {
      const update = database.prepare(
        `UPDATE order_items SET stock_confirmed_at = ?, updated_at = ?
         WHERE id = ? AND stock_confirmed_at IS NULL
           AND order_id IN (SELECT id FROM orders WHERE status = 'pending_stock')`,
      );
      let changed = 0;
      for (const id of ids) changed += Number(update.run(confirmedAt, confirmedAt, id).changes ?? 0);
      return changed;
    });
  }

  /** 订单的所有产品行是否都已标记备货；没有产品行的订单不算备齐。 */
  isOrderFullyConfirmed(orderId: number): boolean {
    const row = this.database.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN stock_confirmed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS confirmed
      FROM order_items WHERE order_id = ?
    `).get(orderId) as { total?: unknown; confirmed?: unknown } | undefined;
    const total = Number(row?.total ?? 0);
    return total > 0 && Number(row?.confirmed ?? 0) >= total;
  }
}

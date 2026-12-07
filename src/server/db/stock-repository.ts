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
}

/** 按订单查看的备货明细：一行对应一条订单产品。 */
export interface StockOrderRow extends StockPreparationRow {
  order_no: string;
  customer_name: string;
  ordered_at: string;
  order_status: string;
  stock_confirmed_at: string | null;
}

export class StockRepository {
  constructor(private readonly database: DatabaseSync) {}

  /** 待备货订单的全部明细行（含未关联客户产品的行），date 为 YYYY-MM-DD 时按下单日期过滤。 */
  listPendingStockItems(date?: string, channel?: string): StockPreparationRow[] {
    const clauses = ["o.status = 'pending_stock'"];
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
        p.supplier AS product_supplier
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY o.ordered_at, o.id, oi.sort_order, oi.id
    `).all(...parameters) as StockPreparationRow[];
  }

  /**
   * 备货工作台的订单视图：待备货订单的全部产品行，含每行是否已确认备货。
   * 整单备齐后订单会推进到「已备货」，这里就查不到它了。
   */
  listStockOrderItems(date?: string, channel?: string): StockOrderRow[] {
    const clauses = ["o.status = 'pending_stock'", 'o.merged_into_order_id IS NULL'];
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
        oi.stock_confirmed_at AS stock_confirmed_at,
        cp.id AS customer_product_id,
        cp.supplier_product_name AS supplier_product_name,
        p.id AS product_id,
        p.name AS product_name,
        p.supplier AS product_supplier,
        COALESCE((SELECT master.order_no FROM orders master WHERE master.id = o.split_from_order_id), o.order_no) AS order_no,
        o.customer_name AS customer_name,
        o.ordered_at AS ordered_at,
        o.status AS order_status
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY o.ordered_at, o.id, oi.sort_order, oi.id
    `).all(...parameters) as StockOrderRow[];
  }

  /** 把指定的订单产品行标记为已备货；已确认过的行保持原时间。返回实际更新的行 id。 */
  confirmItems(orderItemIds: number[], confirmedAt: string): number[] {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return [];
    return withTransaction(this.database, (database) => {
      const update = database.prepare(
        `UPDATE order_items SET stock_confirmed_at = ?, updated_at = ?
         WHERE id = ? AND stock_confirmed_at IS NULL
           AND order_id IN (SELECT id FROM orders WHERE status = 'pending_stock')`,
      );
      const confirmed: number[] = [];
      for (const id of ids) {
        if (Number(update.run(confirmedAt, confirmedAt, id).changes ?? 0) > 0) confirmed.push(id);
      }
      return confirmed;
    });
  }

  /**
   * 撤销已备货标记，用于误点或订单回退到待备货后重新备货。
   * 只处理待备货/已备货状态的订单，返回实际清除的行数及涉及的订单。
   */
  unconfirmItems(orderItemIds: number[], clearedAt: string): { cleared: number; orderIds: number[] } {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return { cleared: 0, orderIds: [] };
    return withTransaction(this.database, (database) => {
      const placeholders = ids.map(() => '?').join(', ');
      const rows = database.prepare(
        `SELECT id, order_id FROM order_items
         WHERE id IN (${placeholders}) AND stock_confirmed_at IS NOT NULL
           AND order_id IN (SELECT id FROM orders WHERE status IN ('pending_stock', 'stock_reported'))`,
      ).all(...ids) as Array<{ id: unknown; order_id: unknown }>;
      if (!rows.length) return { cleared: 0, orderIds: [] };
      const update = database.prepare('UPDATE order_items SET stock_confirmed_at = NULL, updated_at = ? WHERE id = ?');
      let cleared = 0;
      for (const row of rows) cleared += Number(update.run(clearedAt, Number(row.id)).changes ?? 0);
      return { cleared, orderIds: [...new Set(rows.map((row) => Number(row.order_id)))] };
    });
  }

  /** 仅把订单状态退回待备货，保留其余产品行的备货标记（撤销单项确认时用）。 */
  revertOrderToPendingStock(orderId: number, revertedAt: string): boolean {
    const result = this.database.prepare(
      "UPDATE orders SET status = 'pending_stock', updated_at = ? WHERE id = ? AND status = 'stock_reported'",
    ).run(revertedAt, orderId);
    return Number(result.changes ?? 0) > 0;
  }

  /** 这些产品行所属的订单 id（去重）。 */
  orderIdsForItems(orderItemIds: number[]): number[] {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return (this.database.prepare(
      `SELECT DISTINCT order_id FROM order_items WHERE id IN (${placeholders})`,
    ).all(...ids) as Array<{ order_id: unknown }>).map((row) => Number(row.order_id));
  }

  /** 订单当前状态与备货进度，用于撤销后决定是否回退状态。 */
  getOrderStockState(orderId: number): { status: string; total: number; confirmed: number } | undefined {
    const row = this.database.prepare(`
      SELECT o.status AS status,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS total,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.stock_confirmed_at IS NOT NULL) AS confirmed
      FROM orders o WHERE o.id = ?
    `).get(orderId) as { status?: unknown; total?: unknown; confirmed?: unknown } | undefined;
    if (!row) return undefined;
    return { status: String(row.status ?? ''), total: Number(row.total ?? 0), confirmed: Number(row.confirmed ?? 0) };
  }

}

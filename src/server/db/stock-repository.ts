import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';

export interface StockPreparationRow extends Record<string, unknown> {
  order_id: number;
  order_item_id: number;
  /** 剩余待发数量（订单原数量 - 已发数量）；待备数量再按 quantity - confirmed_quantity 计算。 */
  quantity: number;
  confirmed_quantity: number;
  item_name: string;
  item_specification: string;
  customer_product_id: number | null;
  supplier_product_name: string | null;
  product_id: number | null;
  product_name: string | null;
  product_supplier_name: string | null;
  product_supplier: string | null;
  /** 平台订单行：未关联时进「未关联产品」组，可在备货表里手动关联系统产品。 */
  platform: string;
  platform_product_id: string;
  platform_spec_id: string;
  /** 随主机配件：归入单独的「配件」卡片，不混进供应商产品。 */
  is_accessory: number;
  /** 套装组件行标记（每套包含数量，>0 表示组件行）。 */
  bundle_per_unit: number;
  /** 订单行备注：平台单同步时存的是 1688 原始规格，用于指定供应商时预填报供规格。 */
  item_remark: string;
  /** 备货表临时指定的供应商、报供产品名和规格（未写入系统产品库）。 */
  stock_supplier: string;
  stock_supplier_product_name: string;
  stock_supplier_spec: string;
}

/** 订单行在备货表里的有效规格：手动指定了供应商且该行可手动归属时取报供规格，否则取订单行规格。 */
const EFFECTIVE_STOCK_SPEC_SQL = `CASE
  WHEN TRIM(COALESCE(oi.stock_supplier, '')) <> ''
    AND (COALESCE(oi.is_accessory, 0) = 1 OR COALESCE(p.id, 0) = 0)
  THEN COALESCE(NULLIF(TRIM(oi.stock_supplier_spec), ''), oi.specification)
  ELSE oi.specification
END`;

/** 手动归属只作用于未关联系统产品的订单行，或随主机配件行；关联了系统产品的普通行以产品库为准。 */
function manualSupplierApplies(row: {
  linked_product_id: number | null;
  is_accessory: number;
  stock_supplier: string;
}): boolean {
  return String(row.stock_supplier ?? '').trim() !== ''
    && (Number(row.is_accessory ?? 0) === 1 || row.linked_product_id == null);
}

export class StockRepository {
  constructor(private readonly database: DatabaseSync) {}

  /**
   * 待备货订单里仍有剩余待备数量的明细（含未关联客户产品/系统产品的行）。
   * 口径：待备基数 = 订单数量 - 已发数量；备货表显示再扣已确认备货数量。
   * 已备数量从基数里扣掉后为 0 的行不再出现；订单本身仍留在待备货，直到全部产品备齐。
   */
  listPendingStockItems(date?: string, channel?: string): StockPreparationRow[] {
    const clauses = [
      "o.status = 'pending_stock'",
      'oi.quantity - COALESCE(oi.shipped_quantity, 0) - COALESCE(oi.stock_confirmed_quantity, 0) > 0',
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
        MAX(oi.quantity - COALESCE(oi.shipped_quantity, 0), 0) AS quantity,
        COALESCE(oi.stock_confirmed_quantity, 0) AS confirmed_quantity,
        oi.name AS item_name,
        oi.specification AS item_specification,
        cp.id AS customer_product_id,
        cp.supplier_product_name AS supplier_product_name,
        p.id AS product_id,
        p.name AS product_name,
        p.supplier_product_name AS product_supplier_name,
        p.supplier AS product_supplier,
        COALESCE(o.platform, '') AS platform,
        COALESCE(oi.platform_product_id, '') AS platform_product_id,
        COALESCE(oi.platform_spec_id, '') AS platform_spec_id,
        COALESCE(oi.is_accessory, 0) AS is_accessory,
        COALESCE(oi.bundle_per_unit, 0) AS bundle_per_unit,
        COALESCE(oi.remark, '') AS item_remark,
        COALESCE(oi.stock_supplier, '') AS stock_supplier,
        COALESCE(oi.stock_supplier_product_name, '') AS stock_supplier_product_name,
        COALESCE(oi.stock_supplier_spec, '') AS stock_supplier_spec
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY o.ordered_at, o.id, oi.sort_order, oi.id
    `).all(...parameters) as StockPreparationRow[];
  }

  /**
   * 备货确认可分配的订单行：只取待备货、需备货、还有剩余待备数量的行，
   * 数量口径同样按「订单数量 - 已发数量」；按下单时间从早到晚排序（补录单按补录的下单时间）。
   */
  listConfirmableRows(orderItemIds: number[], specification?: string): Array<{
    order_item_id: number;
    order_id: number;
    quantity: number;
    confirmed_quantity: number;
    item_specification: string;
  }> {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const parameters: Array<string | number> = [...ids];
    let specClause = '';
    if (specification !== undefined) {
      specClause = `AND ${EFFECTIVE_STOCK_SPEC_SQL} = ?`;
      parameters.push(specification);
    }
    return this.database.prepare(`
      SELECT oi.id AS order_item_id, oi.order_id,
        MAX(oi.quantity - COALESCE(oi.shipped_quantity, 0), 0) AS quantity,
        COALESCE(oi.stock_confirmed_quantity, 0) AS confirmed_quantity,
        ${EFFECTIVE_STOCK_SPEC_SQL} AS item_specification
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
      WHERE oi.id IN (${placeholders})
        AND o.status = 'pending_stock'
        AND COALESCE(oi.needs_stock, 1) = 1
        AND oi.quantity - COALESCE(oi.shipped_quantity, 0) - COALESCE(oi.stock_confirmed_quantity, 0) > 0
        ${specClause}
      ORDER BY o.ordered_at, o.id, oi.sort_order, oi.id
    `).all(...parameters) as Array<{
      order_item_id: number;
      order_id: number;
      quantity: number;
      confirmed_quantity: number;
      item_specification: string;
    }>;
  }

  /**
   * 写入每行确认后的绝对已备数量；累计到整行数量时补整行时间，否则清空。
   * 只更新仍在待备货的订单行，返回实际更新行数。
   */
  setConfirmedQuantities(
    entries: Array<{ orderItemId: number; confirmedQuantity: number; confirmedAt: string | null }>,
    updatedAt: string,
  ): number {
    if (!entries.length) return 0;
    return withTransaction(this.database, (database) => {
      const update = database.prepare(`
        UPDATE order_items
        SET stock_confirmed_quantity = ?, stock_confirmed_at = ?, updated_at = ?
        WHERE id = ? AND order_id IN (SELECT id FROM orders WHERE status = 'pending_stock')
      `);
      let changed = 0;
      for (const entry of entries) {
        changed += Number(update.run(entry.confirmedQuantity, entry.confirmedAt, updatedAt, entry.orderItemId).changes ?? 0);
      }
      return changed;
    });
  }

  /** 撤销确认时读取订单行当前的已备数量与整行时间。 */
  listOrderItemQuantities(ids: number[]): Array<{
    id: number;
    order_id: number;
    quantity: number;
    confirmed_quantity: number;
    stock_confirmed_at: string | null;
  }> {
    const valid = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!valid.length) return [];
    const placeholders = valid.map(() => '?').join(',');
    return this.database.prepare(`
      SELECT id, order_id,
        MAX(quantity - COALESCE(shipped_quantity, 0), 0) AS quantity,
        COALESCE(stock_confirmed_quantity, 0) AS confirmed_quantity,
        stock_confirmed_at
      FROM order_items WHERE id IN (${placeholders})
    `).all(...valid) as Array<{
      id: number;
      order_id: number;
      quantity: number;
      confirmed_quantity: number;
      stock_confirmed_at: string | null;
    }>;
  }

  /** 指定订单里仍在待备货的数量；撤销确认前整笔校验。 */
  countPendingOrders(orderIds: number[]): number {
    const ids = [...new Set(orderIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    const row = this.database.prepare(
      `SELECT COUNT(*) AS n FROM orders WHERE id IN (${placeholders}) AND status = 'pending_stock'`,
    ).get(...ids) as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * 备货表改名落到报供名称源头：有客户产品的行写客户产品报供名，
   * 没有客户产品的行（平台单等）写系统产品报供名；手动指定供应商的行只改该行的报供品名。
   * 只处理仍在待备货且未确认的行。
   */
  renameSupplierNames(
    orderItemIds: number[],
    newName: string,
    updatedAt: string,
  ): { customerProducts: number; products: number; orderItems: number } {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return { customerProducts: 0, products: 0, orderItems: 0 };
    const placeholders = ids.map(() => '?').join(',');
    return withTransaction(this.database, (database) => {
      const rows = database.prepare(`
        SELECT oi.id AS item_id, oi.customer_product_id AS cp_id, p.id AS product_id,
          COALESCE(oi.is_accessory, 0) AS is_accessory,
          COALESCE(oi.stock_supplier, '') AS stock_supplier
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
        LEFT JOIN products p ON p.id = COALESCE(cp.system_product_id, oi.product_id)
        WHERE oi.id IN (${placeholders})
          AND oi.quantity - COALESCE(oi.shipped_quantity, 0) - COALESCE(oi.stock_confirmed_quantity, 0) > 0
          AND o.status = 'pending_stock'
      `).all(...ids) as Array<{
        item_id: number;
        cp_id: number | null;
        product_id: number | null;
        is_accessory: number;
        stock_supplier: string;
      }>;
      const manualRows = rows.filter((row) => manualSupplierApplies({
        linked_product_id: row.product_id,
        is_accessory: row.is_accessory,
        stock_supplier: row.stock_supplier,
      }));
      const sourceRows = rows.filter((row) => !manualRows.includes(row));
      const customerProductIds = [...new Set(sourceRows.map((row) => row.cp_id))].filter((id): id is number => id != null);
      // 只有无客户产品的行（平台单等）才写系统产品报供名，避免把某个客户的产品叫法扩散到其他行。
      const hasBareRow = sourceRows.some((row) => row.cp_id == null);
      const productIds = hasBareRow
        ? [...new Set(sourceRows.map((row) => row.product_id))].filter((id): id is number => id != null)
        : [];
      let customerProducts = 0;
      let products = 0;
      let orderItems = 0;
      const updateCustomerProduct = database.prepare(
        'UPDATE customer_products SET supplier_product_name = ?, updated_at = ? WHERE id = ?',
      );
      for (const id of customerProductIds) customerProducts += Number(updateCustomerProduct.run(newName, updatedAt, id).changes ?? 0);
      const updateProduct = database.prepare(
        'UPDATE products SET supplier_product_name = ?, updated_at = ? WHERE id = ?',
      );
      for (const id of productIds) products += Number(updateProduct.run(newName, updatedAt, id).changes ?? 0);
      const updateOrderItem = database.prepare(
        'UPDATE order_items SET stock_supplier_product_name = ?, updated_at = ? WHERE id = ? AND TRIM(COALESCE(stock_supplier, \'\')) <> \'\'',
      );
      for (const row of manualRows) orderItems += Number(updateOrderItem.run(newName, updatedAt, row.item_id).changes ?? 0);
      return { customerProducts, products, orderItems };
    });
  }

  /** 备货表可选供应商名：产品库、备货临时归属和供应商图册里的供应商去重排序。 */
  listSupplierNames(): string[] {
    const rows = this.database.prepare(`
      SELECT supplier AS name FROM products WHERE TRIM(COALESCE(supplier, '')) <> ''
      UNION
      SELECT stock_supplier AS name FROM order_items WHERE TRIM(COALESCE(stock_supplier, '')) <> ''
      UNION
      SELECT supplier AS name FROM supplier_catalogs WHERE TRIM(COALESCE(supplier, '')) <> ''
    `).all() as Array<{ name?: unknown }>;
    return rows
      .map((row) => String(row.name ?? '').trim())
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  }

  /** 校验订单行仍在待备货范围，并返回指定供应商所需的产品关联与当前规格信息。 */
  listSupplierAssignableRows(orderItemIds: number[]): Array<{
    id: number;
    order_id: number;
    specification: string;
    is_accessory: number;
    linked_product_id: number | null;
    stock_supplier: string;
    stock_supplier_spec: string;
  }> {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.database.prepare(`
      SELECT oi.id, oi.order_id, oi.specification,
        COALESCE(oi.is_accessory, 0) AS is_accessory,
        COALESCE(cp.system_product_id, oi.product_id) AS linked_product_id,
        COALESCE(oi.stock_supplier, '') AS stock_supplier,
        COALESCE(oi.stock_supplier_spec, '') AS stock_supplier_spec
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN customer_products cp ON cp.id = oi.customer_product_id
      WHERE oi.id IN (${placeholders})
        AND o.status = 'pending_stock'
        AND COALESCE(oi.needs_stock, 1) = 1
        AND oi.quantity - COALESCE(oi.shipped_quantity, 0) - COALESCE(oi.stock_confirmed_quantity, 0) > 0
        AND NOT (COALESCE(o.platform, '') <> '' AND COALESCE(o.platform_status, '') NOT IN ('waitbuyerpay', 'waitsellersend'))
    `).all(...ids) as Array<{
      id: number;
      order_id: number;
      specification: string;
      is_accessory: number;
      linked_product_id: number | null;
      stock_supplier: string;
      stock_supplier_spec: string;
    }>;
  }

  /** 写入订单行的临时供应商归属；specification 为空表示沿用订单行原规格。 */
  setSupplierAssignments(
    entries: Array<{ orderItemId: number; supplier: string; productName: string; specification: string }>,
    updatedAt: string,
  ): number {
    if (!entries.length) return 0;
    return withTransaction(this.database, (database) => {
      const update = database.prepare(`
        UPDATE order_items
        SET stock_supplier = ?, stock_supplier_product_name = ?, stock_supplier_spec = ?, updated_at = ?
        WHERE id = ? AND order_id IN (SELECT id FROM orders WHERE status = 'pending_stock')
      `);
      let changed = 0;
      for (const entry of entries) {
        changed += Number(update.run(
          entry.supplier,
          entry.productName,
          entry.specification,
          updatedAt,
          entry.orderItemId,
        ).changes ?? 0);
      }
      return changed;
    });
  }

  /** 解除手动供应商归属，恢复按系统产品/配件/未关联产品分组。只清仍待备货的行。 */
  clearSupplierAssignments(orderItemIds: number[], updatedAt: string): number {
    const ids = [...new Set(orderItemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return withTransaction(this.database, (database) => {
      const result = database.prepare(`
        UPDATE order_items
        SET stock_supplier = '', stock_supplier_product_name = '', stock_supplier_spec = '', updated_at = ?
        WHERE id IN (${placeholders})
          AND TRIM(COALESCE(stock_supplier, '')) <> ''
          AND order_id IN (SELECT id FROM orders WHERE status = 'pending_stock')
      `).run(updatedAt, ...ids);
      return Number(result.changes ?? 0);
    });
  }

  /**
   * 订单所有产品行的已备数量是否都达到剩余待备基数（订单数量 - 已发数量）；
   * 已全部发完、数量为 0 或不需要备货（需备货已取消）的行视为无需备货；没有产品行的订单不算备齐。
   */
  isOrderFullyConfirmed(orderId: number): boolean {
    const row = this.database.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN COALESCE(needs_stock, 1) = 0
          OR quantity - COALESCE(shipped_quantity, 0) <= 0
          OR COALESCE(stock_confirmed_quantity, 0) >= quantity - COALESCE(shipped_quantity, 0) THEN 1 ELSE 0 END), 0) AS confirmed
      FROM order_items WHERE order_id = ?
    `).get(orderId) as { total?: unknown; confirmed?: unknown } | undefined;
    const total = Number(row?.total ?? 0);
    return total > 0 && Number(row?.confirmed ?? 0) >= total;
  }
}

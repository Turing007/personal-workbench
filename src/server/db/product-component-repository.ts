import type { DatabaseSync } from 'node:sqlite';
import { normalizeProductComponents, type ProductComponent, type ProductComponentInput } from '../../shared/product-components.js';

/**
 * 套装组成（BOM）仓储：系统产品存 product_components，客户产品存 customer_product_components。
 * 客户产品没有自己的组成、但关联了有组成的系统产品时，回退沿用系统产品的组成。
 */
export class ProductComponentRepository {
  constructor(private readonly database: DatabaseSync) {}

  private readTable(table: 'product_components' | 'customer_product_components', ownerColumn: 'product_id' | 'customer_product_id', ownerId: number): ProductComponent[] {
    const rows = this.database.prepare(`
      SELECT c.id, c.name, c.specification, c.quantity_per_unit, c.system_product_id,
        COALESCE(p.supplier, '') AS supplier, COALESCE(p.sku, '') AS sku
      FROM ${table} c
      LEFT JOIN products p ON p.id = c.system_product_id
      WHERE c.${ownerColumn} = ?
      ORDER BY c.sort_order, c.id
    `).all(ownerId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      name: String(row.name ?? ''),
      specification: String(row.specification ?? ''),
      quantityPerUnit: Math.max(1, Math.trunc(Number(row.quantity_per_unit ?? 1))),
      systemProductId: row.system_product_id == null ? null : Number(row.system_product_id),
      supplier: String(row.supplier ?? ''),
      sku: String(row.sku ?? ''),
    }));
  }

  private writeTable(table: 'product_components' | 'customer_product_components', ownerColumn: 'product_id' | 'customer_product_id', ownerId: number, components: readonly ProductComponentInput[]): void {
    const normalized = normalizeProductComponents(components);
    this.database.prepare(`DELETE FROM ${table} WHERE ${ownerColumn} = ?`).run(ownerId);
    if (!normalized.length) return;
    const insert = this.database.prepare(`
      INSERT INTO ${table} (${ownerColumn}, name, specification, quantity_per_unit, system_product_id, sort_order)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    normalized.forEach((component, index) => {
      insert.run(ownerId, component.name, component.specification ?? '', component.quantityPerUnit, component.systemProductId ?? null, index);
    });
  }

  listForSystemProduct(productId: number): ProductComponent[] {
    return this.readTable('product_components', 'product_id', productId);
  }

  saveForSystemProduct(productId: number, components: readonly ProductComponentInput[]): void {
    this.writeTable('product_components', 'product_id', productId, components);
  }

  listForCustomerProduct(cpId: number): ProductComponent[] {
    return this.readTable('customer_product_components', 'customer_product_id', cpId);
  }

  saveForCustomerProduct(cpId: number, components: readonly ProductComponentInput[]): void {
    this.writeTable('customer_product_components', 'customer_product_id', cpId, components);
  }

  /** 取客户产品的有效套装组成：客户产品自己的组成优先；为空且关联了系统产品时回退系统产品组成。 */
  effectiveForCustomerProduct(cpId: number): ProductComponent[] {
    const own = this.listForCustomerProduct(cpId);
    if (own.length) return own;
    const row = this.database.prepare('SELECT system_product_id FROM customer_products WHERE id = ?').get(cpId) as { system_product_id?: number | null } | undefined;
    if (row?.system_product_id != null) return this.listForSystemProduct(Number(row.system_product_id));
    return [];
  }

  /** 批量读取客户产品自有组成（不含系统产品回退）。 */
  mapForCustomerProductComponents(idsInput: readonly number[]): Map<number, ProductComponent[]> {
    const result = new Map<number, ProductComponent[]>();
    const ids = [...new Set(idsInput.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return result;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.database.prepare(`
      SELECT c.id, c.customer_product_id AS cp_owner, c.name, c.specification, c.quantity_per_unit, c.system_product_id,
        COALESCE(p.supplier, '') AS supplier, COALESCE(p.sku, '') AS sku
      FROM customer_product_components c
      LEFT JOIN products p ON p.id = c.system_product_id
      WHERE c.customer_product_id IN (${placeholders})
      ORDER BY c.customer_product_id, c.sort_order, c.id
    `).all(...ids) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const ownerId = Number(row.cp_owner);
      const list = result.get(ownerId) ?? [];
      list.push({
        id: Number(row.id),
        name: String(row.name ?? ''),
        specification: String(row.specification ?? ''),
        quantityPerUnit: Math.max(1, Math.trunc(Number(row.quantity_per_unit ?? 1))),
        systemProductId: row.system_product_id == null ? null : Number(row.system_product_id),
        supplier: String(row.supplier ?? ''),
        sku: String(row.sku ?? ''),
      });
      result.set(ownerId, list);
    }
    return result;
  }

  /** 批量读取系统产品组成，key 为 productId（供列表接口拼装）。 */
  mapForSystemProducts(productIds: readonly number[]): Map<number, ProductComponent[]> {
    const result = new Map<number, ProductComponent[]>();
    const ids = [...new Set(productIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return result;
    const rows = this.database.prepare(`
      SELECT c.id, c.product_id, c.name, c.specification, c.quantity_per_unit, c.system_product_id,
        COALESCE(p.supplier, '') AS supplier, COALESCE(p.sku, '') AS sku
      FROM product_components c
      LEFT JOIN products p ON p.id = c.system_product_id
      WHERE c.product_id IN (${ids.map(() => '?').join(', ')})
      ORDER BY c.product_id, c.sort_order, c.id
    `).all(...ids) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const ownerId = Number(row.product_id);
      const list = result.get(ownerId) ?? [];
      list.push({
        id: Number(row.id),
        name: String(row.name ?? ''),
        specification: String(row.specification ?? ''),
        quantityPerUnit: Math.max(1, Math.trunc(Number(row.quantity_per_unit ?? 1))),
        systemProductId: row.system_product_id == null ? null : Number(row.system_product_id),
        supplier: String(row.supplier ?? ''),
        sku: String(row.sku ?? ''),
      });
      result.set(ownerId, list);
    }
    return result;
  }

  /** 批量读取客户产品有效组成（含系统产品组成回退），key 为 cpId。 */
  mapEffectiveForCustomerProducts(cpIds: readonly number[]): Map<number, ProductComponent[]> {
    const result = new Map<number, ProductComponent[]>();
    const ids = [...new Set(cpIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return result;
    const placeholders = ids.map(() => '?').join(', ');
    const ownRows = this.database.prepare(`
      SELECT c.id, c.customer_product_id, c.name, c.specification, c.quantity_per_unit, c.system_product_id,
        COALESCE(p.supplier, '') AS supplier, COALESCE(p.sku, '') AS sku
      FROM customer_product_components c
      LEFT JOIN products p ON p.id = c.system_product_id
      WHERE c.customer_product_id IN (${placeholders})
      ORDER BY c.customer_product_id, c.sort_order, c.id
    `).all(...ids) as Array<Record<string, unknown>>;
    for (const row of ownRows) {
      const ownerId = Number(row.customer_product_id);
      const list = result.get(ownerId) ?? [];
      list.push({
        id: Number(row.id),
        name: String(row.name ?? ''),
        specification: String(row.specification ?? ''),
        quantityPerUnit: Math.max(1, Math.trunc(Number(row.quantity_per_unit ?? 1))),
        systemProductId: row.system_product_id == null ? null : Number(row.system_product_id),
        supplier: String(row.supplier ?? ''),
        sku: String(row.sku ?? ''),
      });
      result.set(ownerId, list);
    }
    const missing = ids.filter((id) => !result.has(id));
    if (!missing.length) return result;
    const cpRows = this.database.prepare(`
      SELECT id, system_product_id FROM customer_products WHERE id IN (${missing.map(() => '?').join(', ')}) AND system_product_id IS NOT NULL
    `).all(...missing) as Array<{ id: number; system_product_id: number }>;
    const sysMap = this.mapForSystemProducts(cpRows.map((row) => Number(row.system_product_id)));
    for (const cp of cpRows) {
      const components = sysMap.get(Number(cp.system_product_id)) ?? [];
      if (components.length) result.set(Number(cp.id), components);
    }
    return result;
  }
}

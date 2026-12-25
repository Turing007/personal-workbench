import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';
import { ProductComponentRepository } from './product-component-repository.js';
import type { ProductComponent } from '../../shared/product-components.js';
import {
  getCustomerProductCompletionStatus,
  type CustomerProduct,
  type CustomerProductAttachment,
  type CustomerProductPackaging,
  type CustomerProductListFilters,
  type CustomerProductSaveInput,
} from '../../shared/customers.js';

interface CustomerProductRow extends Record<string, unknown> {
  id: number;
  customer_id: number;
  system_product_id: number | null;
  name: string;
  supplier_product_name: string;
  system_supplier: string | null;
  specification: string;
  sku: string;
  pack_count: number | null;
  latest_quote_cents: number | null;
  final_price_cents: number | null;
  cost_price_cents: number | null;
  battery_cost_cents: number | null;
  battery_count: number;
  charger_cost_cents: number | null;
  packaging_cost_cents: number | null;
  accessory_cost_cents: number | null;
  other_cost_cents: number | null;
  cost_confirmed: number;
  freight_per_box_cents: number | null;
  packaging_json: string | null;
  remark: string;
  label_requirement: string;
  attachments_json: string | null;
  source_quotation_id: number | null;
  image_relative_path: string | null;
  resolved_image_relative_path: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SystemProductImportRow extends Record<string, unknown> {
  id: number;
  name: string;
  specification: string;
  image_relative_path: string | null;
  purchase_price: number | null;
  packaging_json: string;
}

const customerProductSelect = `
  SELECT
    cp.id,
    cp.customer_id,
    cp.system_product_id,
    cp.name,
    cp.supplier_product_name,
    p.supplier AS system_supplier,
    cp.specification,
    cp.sku,
    cp.pack_count,
    cp.latest_quote_cents,
    cp.final_price_cents,
    cp.cost_price_cents,
    cp.battery_cost_cents,
    cp.battery_count,
    cp.charger_cost_cents,
    cp.packaging_cost_cents,
    cp.accessory_cost_cents,
    cp.other_cost_cents,
    cp.cost_confirmed,
    cp.freight_per_box_cents,
    cp.packaging_json,
    cp.remark,
    cp.label_requirement,
    cp.is_accessory,
    cp.sticker_enabled,
    COALESCE((
      SELECT cpa.relative_path
      FROM customer_product_attachments cpa
      WHERE cpa.customer_product_id = cp.id
        AND cpa.category = 'label'
        AND lower(cpa.original_name) LIKE '%.pdf'
      ORDER BY cpa.created_at DESC, cpa.id DESC
      LIMIT 1
    ), cp.sticker_file_relative_path) AS sticker_file_relative_path,
    cp.sticker_per_sheet,
    COALESCE((SELECT SUM(st.quantity) FROM sticker_transactions st WHERE st.customer_product_id = cp.id), 0) AS sticker_remaining,
    cp.source_quotation_id,
    cp.image_relative_path,
    cp.image_cleared,
    CASE WHEN cp.image_cleared = 1 THEN NULL ELSE COALESCE(
      NULLIF(trim(cp.image_relative_path), ''),
      (
        SELECT pi.relative_path
        FROM product_images pi
        WHERE pi.product_id = cp.system_product_id
        ORDER BY pi.id
        LIMIT 1
      )
    ) END AS resolved_image_relative_path,
    COALESCE((SELECT json_group_array(json_object(
      'id', cpa.id,
      'customerProductId', cpa.customer_product_id,
      'relativePath', cpa.relative_path,
      'originalName', cpa.original_name,
      'mimeType', cpa.mime_type,
      'size', cpa.size_bytes,
      'createdAt', cpa.created_at
      ,'category', cpa.category
    )) FROM customer_product_attachments cpa WHERE cpa.customer_product_id = cp.id ORDER BY cpa.created_at, cpa.id), '[]') AS attachments_json,
    cp.last_synced_at,
    cp.created_at,
    cp.updated_at
  FROM customer_products cp
  LEFT JOIN products p ON p.id = cp.system_product_id
`;

function mapCustomerProduct(row: CustomerProductRow | undefined, ownComponents: ProductComponent[] = [], effectiveComponents: ProductComponent[] = []): CustomerProduct | undefined {
  if (!row) return undefined;
  const product: CustomerProduct = {
    id: Number(row.id),
    customerId: Number(row.customer_id),
    systemProductId: row.system_product_id === null ? null : Number(row.system_product_id),
    name: String(row.name ?? ''),
    supplierProductName: String(row.supplier_product_name ?? ''),
    supplier: String(row.system_supplier ?? ''),
    specification: String(row.specification ?? ''),
    sku: String(row.sku ?? ''),
    packCount: row.pack_count === null ? null : Number(row.pack_count),
    latestQuoteCents: row.latest_quote_cents === null ? null : Number(row.latest_quote_cents),
    finalPriceCents: row.final_price_cents === null ? null : Number(row.final_price_cents),
    costPriceCents: row.cost_price_cents == null ? null : Number(row.cost_price_cents),
    batteryCostCents: row.battery_cost_cents == null ? null : Number(row.battery_cost_cents),
    batteryCount: Math.max(0, Math.trunc(Number(row.battery_count ?? 1))),
    chargerCostCents: row.charger_cost_cents == null ? null : Number(row.charger_cost_cents),
    packagingCostCents: row.packaging_cost_cents == null ? null : Number(row.packaging_cost_cents),
    accessoryCostCents: row.accessory_cost_cents == null ? null : Number(row.accessory_cost_cents),
    otherCostCents: row.other_cost_cents == null ? null : Number(row.other_cost_cents),
    costConfirmed: Number(row.cost_confirmed) === 1,
    freightPerBoxCents: row.freight_per_box_cents == null ? null : Number(row.freight_per_box_cents),
    remark: String(row.remark ?? ''),
    labelRequirement: String(row.label_requirement ?? ''),
    isAccessory: Number(row.is_accessory ?? 0) === 1,
    stickerEnabled: Number(row.sticker_enabled ?? 0) === 1,
    stickerFileRelativePath: row.sticker_file_relative_path == null ? null : String(row.sticker_file_relative_path),
    stickerPerSheet: Math.max(0, Number(row.sticker_per_sheet ?? 0)),
    stickerRemaining: Number(row.sticker_remaining ?? 0),
    packaging: parsePackaging(row.packaging_json),
    attachments: parseAttachments(row.attachments_json, Number(row.id)),
    components: ownComponents,
    effectiveComponents,
    completionStatus: 'incomplete',
    sourceQuotationId: row.source_quotation_id === null ? null : Number(row.source_quotation_id),
    imageRelativePath: row.resolved_image_relative_path === null
      ? null
      : String(row.resolved_image_relative_path),
    imageOwned: typeof row.image_relative_path === 'string' && row.image_relative_path.trim() !== '',
    lastSyncedAt: row.last_synced_at === null ? null : String(row.last_synced_at),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
  product.completionStatus = getCustomerProductCompletionStatus(product);
  return product;
}

export class CustomerProductRepository {
  private readonly componentsRepo: ProductComponentRepository;

  constructor(private readonly database: DatabaseSync) {
    this.componentsRepo = new ProductComponentRepository(database);
  }

  private attachComponents<T extends CustomerProduct>(products: T[]): T[] {
    if (!products.length) return products;
    const ids = products.map((p) => p.id);
    const own = this.componentsRepo.mapForCustomerProductComponents(ids);
    const effective = this.componentsRepo.mapEffectiveForCustomerProducts(ids);
    for (const product of products) {
      product.components = own.get(product.id) ?? [];
      product.effectiveComponents = effective.get(product.id) ?? [];
    }
    return products;
  }

  listEffectiveComponentsFor(ids: number[]): Map<number, ProductComponent[]> {
    return this.componentsRepo.mapEffectiveForCustomerProducts(ids);
  }

  list(customerId: number, filters: CustomerProductListFilters = {}): CustomerProduct[] {
    const clauses = ['cp.customer_id = ?'];
    const parameters: Array<string | number> = [customerId];
    const search = filters.search?.trim();
    if (search) {
      clauses.push(`(
        cp.name LIKE ? ESCAPE '\\'
        OR cp.sku LIKE ? ESCAPE '\\'
        OR cp.specification LIKE ? ESCAPE '\\'
      )`);
      const pattern = `%${escapeLike(search)}%`;
      parameters.push(pattern, pattern, pattern);
    }
    const rows = this.database.prepare(`
      ${customerProductSelect}
      WHERE ${clauses.join(' AND ')}
      ORDER BY cp.updated_at DESC, cp.id DESC
    `).all(...parameters) as CustomerProductRow[];
    const products = this.attachComponents(rows.map((row) => mapCustomerProduct(row)!));
    return filters.status && filters.status !== 'all'
      ? products.filter((product) => product.completionStatus === filters.status)
      : products;
  }

  getById(id: number): CustomerProduct | undefined {
    const row = this.database.prepare(`
      ${customerProductSelect}
      WHERE cp.id = ?
    `).get(id) as CustomerProductRow | undefined;
    const mapped = mapCustomerProduct(row);
    return mapped ? this.attachComponents([mapped])[0] : undefined;
  }

  /**
   * 同一个系统产品可以被同一客户的多条客户产品匹配（系统 SKU 有多个规格）。
   * 给了 specification 时优先取规格一致的那条，报价同步据此避免把别的规格一起改掉。
   */
  findBySystemProduct(customerId: number, systemProductId: number, specification?: string): CustomerProduct | undefined {
    const normalized = specification?.trim();
    const row = normalized
      ? this.database.prepare(`
          ${customerProductSelect}
          WHERE cp.customer_id = ? AND cp.system_product_id = ?
            AND lower(trim(cp.specification)) = lower(trim(?))
          ORDER BY cp.updated_at DESC, cp.id DESC
          LIMIT 1
        `).get(customerId, systemProductId, normalized) as CustomerProductRow | undefined
      : undefined;
    if (row) return this.attachComponents([mapCustomerProduct(row)!])[0];
    const fallbackRow = this.database.prepare(`
      ${customerProductSelect}
      WHERE cp.customer_id = ? AND cp.system_product_id = ?
      ORDER BY cp.updated_at DESC, cp.id DESC
      LIMIT 1
    `).get(customerId, systemProductId) as CustomerProductRow | undefined;
    const fallbackMapped = mapCustomerProduct(fallbackRow);
    return fallbackMapped ? this.attachComponents([fallbackMapped])[0] : undefined;
  }

  findTemporary(customerId: number, name: string, specification: string): CustomerProduct | undefined {
    const row = this.database.prepare(`
      ${customerProductSelect}
      WHERE cp.customer_id = ?
        AND cp.system_product_id IS NULL
        AND lower(trim(cp.name)) = lower(trim(?))
        AND lower(trim(cp.specification)) = lower(trim(?))
      LIMIT 1
    `).get(customerId, name, specification) as CustomerProductRow | undefined;
    const tempMapped = mapCustomerProduct(row);
    return tempMapped ? this.attachComponents([tempMapped])[0] : undefined;
  }

  create(customerId: number, input: CustomerProductSaveInput): CustomerProduct {
    const timestamp = new Date().toISOString();
    const result = this.database.prepare(`
      INSERT INTO customer_products
        (customer_id, system_product_id, name, supplier_product_name, specification, sku, pack_count,
         final_price_cents, cost_price_cents, battery_cost_cents, battery_count, charger_cost_cents, packaging_cost_cents,
         accessory_cost_cents, other_cost_cents, cost_confirmed,
         freight_per_box_cents, packaging_json, image_relative_path, remark, label_requirement, is_accessory, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      customerId,
      input.systemProductId ?? null,
      input.name,
      input.supplierProductName ?? '',
      input.specification,
      input.sku,
      input.packCount,
      input.finalPriceCents,
      input.costPriceCents ?? null,
      input.batteryCostCents ?? null,

      input.batteryCount ?? 1,
      input.chargerCostCents ?? null,
      input.packagingCostCents ?? null,
      input.accessoryCostCents ?? null,
      input.otherCostCents ?? null,
      input.costConfirmed ? 1 : 0,
      input.freightPerBoxCents ?? null,
      JSON.stringify(input.packaging ?? []),
      input.imageRelativePath ?? null,
      input.remark ?? '',
      input.labelRequirement ?? '',
      input.isAccessory ? 1 : 0,
      timestamp,
      timestamp,
    );
    const createdId = Number(result.lastInsertRowid);
    if (input.components !== undefined) this.componentsRepo.saveForCustomerProduct(createdId, input.components);
    if (input.stickerEnabled || input.stickerPerSheet) {
      this.database.prepare('UPDATE customer_products SET sticker_enabled = ?, sticker_per_sheet = ? WHERE id = ?')
        .run(input.stickerEnabled ? 1 : 0, Math.max(0, Math.trunc(Number(input.stickerPerSheet) || 0)), createdId);
    }
    return this.getById(createdId)!;
  }

  /** 在单个事务里创建多条客户产品，任一条失败则整体回滚。 */
  createMany(customerId: number, inputs: CustomerProductSaveInput[]): CustomerProduct[] {
    return withTransaction(this.database, (database) => {
      const insert = database.prepare(`
        INSERT INTO customer_products
          (customer_id, system_product_id, name, supplier_product_name, specification, sku, pack_count,
           final_price_cents, cost_price_cents, battery_cost_cents, battery_count, charger_cost_cents, packaging_cost_cents,
           accessory_cost_cents, other_cost_cents, cost_confirmed,
           freight_per_box_cents, packaging_json, image_relative_path, remark, label_requirement, is_accessory, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const created: CustomerProduct[] = [];
      for (const input of inputs) {
        const timestamp = new Date().toISOString();
        const result = insert.run(
          customerId,
          input.systemProductId ?? null,
          input.name,
          input.supplierProductName ?? '',
          input.specification,
          input.sku,
          input.packCount,
          input.finalPriceCents,
          input.costPriceCents ?? null,
          input.batteryCostCents ?? null,

          input.batteryCount ?? 1,
          input.chargerCostCents ?? null,
          input.packagingCostCents ?? null,
          input.accessoryCostCents ?? null,
          input.otherCostCents ?? null,
          input.costConfirmed ? 1 : 0,
          input.freightPerBoxCents ?? null,
          JSON.stringify(input.packaging ?? []),
          input.imageRelativePath ?? null,
          input.remark ?? '',
          input.labelRequirement ?? '',
          input.isAccessory ? 1 : 0,
          timestamp,
          timestamp,
        );
        const newId = Number(result.lastInsertRowid);
        if (input.components !== undefined) this.componentsRepo.saveForCustomerProduct(newId, input.components);
        created.push(this.getById(newId)!);
      }
      return created;
    });
  }

  update(id: number, input: CustomerProductSaveInput): CustomerProduct | undefined {
    const existing = this.getById(id);
    // 读取原始图片列：映射后的 imageRelativePath 可能是系统产品首图的回退值，
    // 用它回写会把「本来就没有自有图」误记成「存了一张系统图快照」。
    const rawImage = this.database
      .prepare('SELECT image_relative_path, image_cleared FROM customer_products WHERE id = ?')
      .get(id) as { image_relative_path: string | null; image_cleared: number } | undefined;
    const nextImagePath = input.imageRelativePath === undefined
      ? rawImage?.image_relative_path ?? null
      : input.imageRelativePath;
    // 明确传 null 视为「用户删掉了自有图」：无自有图时不再回退系统产品首图，
    // 否则删完刷新又冒出来，看起来像删除没生效。
    const nextImageCleared = input.imageRelativePath === undefined
      ? Number(rawImage?.image_cleared ?? 0)
      : input.imageRelativePath === null ? 1 : 0;
    const result = this.database.prepare(`
      UPDATE customer_products
      SET name = ?, supplier_product_name = ?, specification = ?, sku = ?, pack_count = ?, final_price_cents = ?,
          cost_price_cents = ?, battery_cost_cents = ?, battery_count = ?, charger_cost_cents = ?, packaging_cost_cents = ?,
          accessory_cost_cents = ?, other_cost_cents = ?, cost_confirmed = ?,
          freight_per_box_cents = ?, packaging_json = ?, image_relative_path = ?, image_cleared = ?, remark = ?, label_requirement = ?,
          is_accessory = ?, sticker_enabled = ?, sticker_per_sheet = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.name,
      input.supplierProductName ?? existing?.supplierProductName ?? '',
      input.specification,
      input.sku,
      input.packCount,
      input.finalPriceCents,
      input.costPriceCents ?? null,
      input.batteryCostCents === undefined ? existing?.batteryCostCents ?? null : input.batteryCostCents,

      input.batteryCount === undefined ? Math.max(0, Math.trunc(existing?.batteryCount ?? 1)) : Math.max(0, Math.trunc(input.batteryCount)),
      input.chargerCostCents === undefined ? existing?.chargerCostCents ?? null : input.chargerCostCents,
      input.packagingCostCents === undefined ? existing?.packagingCostCents ?? null : input.packagingCostCents,
      input.accessoryCostCents === undefined ? existing?.accessoryCostCents ?? null : input.accessoryCostCents,
      input.otherCostCents === undefined ? existing?.otherCostCents ?? null : input.otherCostCents,
      input.costConfirmed === undefined ? (existing?.costConfirmed ? 1 : 0) : input.costConfirmed ? 1 : 0,
      input.freightPerBoxCents ?? existing?.freightPerBoxCents ?? null,
      JSON.stringify(input.packaging ?? existing?.packaging ?? []),
      nextImagePath,
      nextImageCleared,
      input.remark ?? existing?.remark ?? '',
      input.labelRequirement ?? existing?.labelRequirement ?? '',
      input.isAccessory === undefined ? (existing?.isAccessory ? 1 : 0) : input.isAccessory ? 1 : 0,
      input.stickerEnabled === undefined ? (existing?.stickerEnabled ? 1 : 0) : input.stickerEnabled ? 1 : 0,
      input.stickerPerSheet === undefined ? existing?.stickerPerSheet ?? 0 : Math.max(0, Math.trunc(Number(input.stickerPerSheet) || 0)),
      new Date().toISOString(),
      id,
    );
    if (!result.changes) return undefined;
    if (input.components !== undefined) this.componentsRepo.saveForCustomerProduct(id, input.components);
    return this.getById(id);
  }

  /** 建立或清除与系统产品的映射，并同步写入报供名称（备货模块补关联用）。 */
  setSystemProduct(
    id: number,
    systemProductId: number | null,
    supplierProductName: string,
  ): CustomerProduct | undefined {
    const result = this.database.prepare(`
      UPDATE customer_products
      SET system_product_id = ?, supplier_product_name = ?, updated_at = ?
      WHERE id = ?
    `).run(systemProductId, supplierProductName, new Date().toISOString(), id);
    return result.changes ? this.getById(id) : undefined;
  }

  setStickerFile(id: number, relativePath: string | null): CustomerProduct | undefined {
    const result = this.database.prepare('UPDATE customer_products SET sticker_file_relative_path = ?, updated_at = ? WHERE id = ?')
      .run(relativePath, new Date().toISOString(), id);
    return result.changes ? this.getById(id) : undefined;
  }

  updateRemark(id: number, remark: string): CustomerProduct | undefined {
    const result = this.database.prepare('UPDATE customer_products SET remark = ?, updated_at = ? WHERE id = ?')
      .run(remark, new Date().toISOString(), id);
    return result.changes ? this.getById(id) : undefined;
  }

  /** 产品备注（箱面作业指令）单独保存：与内部备注一样走轻量通道，不动产品其他字段。 */
  updateLabelRequirement(id: number, labelRequirement: string): CustomerProduct | undefined {
    const result = this.database.prepare('UPDATE customer_products SET label_requirement = ?, updated_at = ? WHERE id = ?')
      .run(labelRequirement, new Date().toISOString(), id);
    return result.changes ? this.getById(id) : undefined;
  }

  updateStickerSettings(id: number, enabled: boolean, perSheet: number): CustomerProduct | undefined {
    // 贴标开关与每张数量属于辅助设置：不刷新 updated_at，避免列表按更新时间跳动。
    const result = this.database.prepare('UPDATE customer_products SET sticker_enabled = ?, sticker_per_sheet = ? WHERE id = ?')
      .run(enabled ? 1 : 0, perSheet, id);
    return result.changes ? this.getById(id) : undefined;
  }

  listStickerTransactions(customerProductId: number, limit = 100): Array<Record<string, unknown>> {
    return this.database.prepare('SELECT * FROM sticker_transactions WHERE customer_product_id = ? ORDER BY id DESC LIMIT ?')
      .all(customerProductId, limit) as Array<Record<string, unknown>>;
  }

  addStickerTransaction(customerProductId: number, input: { kind: 'print' | 'adjust'; quantity: number; sheets?: number | null; perSheet?: number | null; note?: string }): number {
    const result = this.database.prepare(
      `INSERT INTO sticker_transactions (customer_product_id, kind, quantity, sheets, per_sheet, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(customerProductId, input.kind, input.quantity, input.sheets ?? null, input.perSheet ?? null, input.note ?? '', new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  createFromSystemProduct(customerId: number, systemProductId: number, overrides?: CustomerProductSaveInput): CustomerProduct {
    const product = this.getSystemProductImport(systemProductId);
    if (!product) throw new SystemProductNotFoundError();
    const packaging = overrides?.packaging ?? parsePackaging(product.packaging_json);
    // 装箱数取包装方式首行的外箱装箱数，不再单独从系统产品字段复制。
    const fallbackPackCount = packaging[0]?.packCount;
    const timestamp = new Date().toISOString();
    const result = this.database.prepare(`
      INSERT INTO customer_products
        (customer_id, system_product_id, name, supplier_product_name, specification, sku, pack_count,
         final_price_cents, cost_price_cents, battery_cost_cents, battery_count, charger_cost_cents, packaging_cost_cents,
         accessory_cost_cents, other_cost_cents, cost_confirmed,
         freight_per_box_cents, packaging_json, image_relative_path, remark, label_requirement, is_accessory, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      customerId,
      product.id,
      overrides?.name ?? product.name,
      overrides?.supplierProductName ?? '',
      overrides?.specification ?? product.specification,
      // 客户 SKU 不自动带出系统产品 SKU，留空由客户自己填。
      overrides?.sku ?? '',
      overrides?.packCount ?? fallbackPackCount ?? null,
      overrides?.finalPriceCents ?? null,
      overrides?.costPriceCents ?? (product.purchase_price == null ? null : Math.round(product.purchase_price * 100)),
      overrides?.batteryCostCents ?? null,

      overrides?.batteryCount ?? 1,
      overrides?.chargerCostCents ?? null,
      overrides?.packagingCostCents ?? null,
      overrides?.accessoryCostCents ?? null,
      overrides?.otherCostCents ?? null,
      overrides?.costConfirmed ? 1 : 0,
      overrides?.freightPerBoxCents ?? null,
      JSON.stringify(packaging),
      overrides?.imageRelativePath ?? product.image_relative_path,
      overrides?.remark ?? '',
      overrides?.labelRequirement ?? '',
      overrides?.isAccessory ? 1 : 0,
      timestamp,
      timestamp,
    );
    const createdId = Number(result.lastInsertRowid);
    if (overrides?.components !== undefined) this.componentsRepo.saveForCustomerProduct(createdId, overrides.components);
    return this.getById(createdId)!;
  }

  createFromQuotation(
    customerId: number,
    input: CustomerProductSaveInput & {
      latestQuoteCents: number;
      sourceQuotationId: number;
      lastSyncedAt: string;
    },
  ): CustomerProduct {
    const timestamp = input.lastSyncedAt;
    const result = this.database.prepare(`
      INSERT INTO customer_products
        (customer_id, system_product_id, name, specification, sku, pack_count,
         latest_quote_cents, final_price_cents, cost_price_cents, battery_cost_cents, battery_count, charger_cost_cents,
         packaging_cost_cents, accessory_cost_cents, other_cost_cents, cost_confirmed,
         freight_per_box_cents, packaging_json, source_quotation_id, image_relative_path, remark,
         last_synced_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      customerId,
      input.systemProductId ?? null,
      input.name,
      input.specification,
      input.sku,
      input.packCount,
      input.latestQuoteCents,
      input.costPriceCents ?? null,
      input.batteryCostCents ?? null,

      input.batteryCount ?? 1,
      input.chargerCostCents ?? null,
      input.packagingCostCents ?? null,
      input.accessoryCostCents ?? null,
      input.otherCostCents ?? null,
      input.costConfirmed ? 1 : 0,
      input.freightPerBoxCents ?? null,
      JSON.stringify(input.packaging ?? []),
      input.sourceQuotationId,
      input.imageRelativePath ?? null,
      input.remark ?? '',
      input.lastSyncedAt,
      timestamp,
      timestamp,
    );
    return this.getById(Number(result.lastInsertRowid))!;
  }

  syncLatestQuote(
    id: number,
    latestQuoteCents: number,
    sourceQuotationId: number,
    lastSyncedAt: string,
  ): CustomerProduct | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;
    if (
      existing.latestQuoteCents === latestQuoteCents
      && existing.sourceQuotationId === sourceQuotationId
    ) return existing;
    const result = this.database.prepare(`
      UPDATE customer_products
      SET latest_quote_cents = ?, source_quotation_id = ?, last_synced_at = ?, updated_at = ?
      WHERE id = ?
    `).run(latestQuoteCents, sourceQuotationId, lastSyncedAt, lastSyncedAt, id);
    return result.changes ? this.getById(id) : undefined;
  }

  /** 删除前检查：待备货订单和标贴台账都依赖客户产品，硬删除会破坏备货分组或抹掉台账历史。 */
  usage(id: number): { pendingStockOrders: number; stickerTransactions: number } {
    const row = this.database.prepare(`
      SELECT
        (SELECT COUNT(DISTINCT o.id) FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.customer_product_id = ? AND o.status = 'pending_stock') AS pending_stock_orders,
        (SELECT COUNT(*) FROM sticker_transactions WHERE customer_product_id = ?) AS sticker_transactions
    `).get(id, id) as { pending_stock_orders?: unknown; sticker_transactions?: unknown } | undefined;
    return {
      pendingStockOrders: Number(row?.pending_stock_orders ?? 0),
      stickerTransactions: Number(row?.sticker_transactions ?? 0),
    };
  }

  delete(id: number): boolean {
    return this.database.prepare('DELETE FROM customer_products WHERE id = ?').run(id).changes > 0;
  }

  deleteMany(customerId: number, ids: number[]): number {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.database.prepare(
      `DELETE FROM customer_products WHERE customer_id = ? AND id IN (${placeholders})`,
    ).run(customerId, ...ids);
    return Number(result.changes);
  }

  setImagePath(id: number, imageRelativePath: string | null): CustomerProduct | undefined {
    const result = this.database.prepare(
      'UPDATE customer_products SET image_relative_path = ?, image_cleared = ?, updated_at = ? WHERE id = ?',
    ).run(imageRelativePath, imageRelativePath === null ? 1 : 0, new Date().toISOString(), id);
    return result.changes ? this.getById(id) : undefined;
  }

  addAttachment(
    customerProductId: number,
    file: { relativePath: string; originalName: string; mimeType: string; size: number; category: CustomerProductAttachment['category'] },
  ) {
    const result = this.database.prepare(`
      INSERT INTO customer_product_attachments
        (customer_product_id, relative_path, original_name, mime_type, size_bytes, category, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      customerProductId,
      file.relativePath,
      file.originalName,
      file.mimeType,
      file.size,
      file.category,
      new Date().toISOString(),
    );
    return this.database.prepare('SELECT * FROM customer_product_attachments WHERE id = ?').get(Number(result.lastInsertRowid));
  }

  deleteAttachment(customerProductId: number, attachmentId: number): string | undefined {
    const attachment = this.database.prepare(
      'SELECT relative_path FROM customer_product_attachments WHERE id = ? AND customer_product_id = ?',
    ).get(attachmentId, customerProductId) as { relative_path?: unknown } | undefined;
    if (!attachment) return undefined;
    this.database.prepare(
      'DELETE FROM customer_product_attachments WHERE id = ? AND customer_product_id = ?',
    ).run(attachmentId, customerProductId);
    return String(attachment.relative_path ?? '');
  }

  updateAttachmentCategory(customerProductId: number, attachmentId: number, category: CustomerProductAttachment['category']): boolean {
    const result = this.database.prepare(
      'UPDATE customer_product_attachments SET category = ? WHERE id = ? AND customer_product_id = ?',
    ).run(category, attachmentId, customerProductId);
    return Number(result.changes ?? 0) > 0;
  }

  private getSystemProductImport(systemProductId: number): SystemProductImportRow | undefined {
    return this.database.prepare(`
      SELECT
        p.id,
        p.name,
        p.specification,
        (
          SELECT pi.relative_path
          FROM product_images pi
          WHERE pi.product_id = p.id
          ORDER BY pi.id
          LIMIT 1
        ) AS image_relative_path
        , p.purchase_price
        , COALESCE((SELECT json_group_array(json_object(
          'id', pp.id,
          'name', pp.name,
          'innerSize', pp.inner_size,
          'innerWeight', pp.inner_weight,
          'outerSize', pp.outer_size,
          'outerWeight', pp.outer_weight,
          'packCount', pp.pack_count
        )) FROM product_packaging pp WHERE pp.product_id = p.id ORDER BY pp.sort_order, pp.id), '[]') AS packaging_json
      FROM products p
      WHERE p.id = ? AND p.status != 'draft'
    `).get(systemProductId) as SystemProductImportRow | undefined;
  }
}

export class SystemProductNotFoundError extends Error {
  constructor() {
    super('系统产品不存在');
    this.name = 'SystemProductNotFoundError';
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function parsePackaging(value: unknown): CustomerProductPackaging[] {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item, index) => {
      const row = item as Record<string, unknown>;
      return {
        id: row.id == null ? `pack-${index}` : String(row.id),
        name: String(row.name ?? ''),
        innerSize: String(row.innerSize ?? row.inner_size ?? ''),
        innerWeight: Number(row.innerWeight ?? row.inner_weight ?? 0) || 0,
        outerSize: String(row.outerSize ?? row.outer_size ?? ''),
        outerWeight: Number(row.outerWeight ?? row.outer_weight ?? 0) || 0,
        packCount: Math.max(1, Math.trunc(Number(row.packCount ?? row.pack_count ?? 1) || 1)),
      };
    });
  } catch {
    return [];
  }
}

function parseAttachments(value: unknown, customerProductId: number): CustomerProduct['attachments'] {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => {
      const row = item as Record<string, unknown>;
      const relativePath = String(row.relativePath ?? row.relative_path ?? '');
      return {
        id: Number(row.id),
        customerProductId,
        relativePath,
        originalName: String(row.originalName ?? row.original_name ?? '客户产品附件'),
        mimeType: String(row.mimeType ?? row.mime_type ?? ''),
        size: Number(row.size ?? row.size_bytes ?? 0),
        createdAt: String(row.createdAt ?? row.created_at ?? ''),
        url: relativePath ? `/files/${relativePath}` : '',
        category: ['label', 'instruction', 'packaging', 'other', 'remark'].includes(String(row.category))
          ? String(row.category) as CustomerProductAttachment['category']
          : 'other',
      };
    });
  } catch {
    return [];
  }
}

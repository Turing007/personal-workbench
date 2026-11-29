import type { DatabaseSync } from 'node:sqlite';
import type { Customer, CustomerAddress, CustomerAddressInput, CustomerSaveInput } from '../../shared/customers.js';
import { normalizePaymentPolicy } from '../../shared/payment-policy.js';

interface CustomerRow extends Record<string, unknown> {
  id: number;
  name: string;
  contact_name: string;
  contact_phone: string;
  shipping_info: string;
  addresses_json: string;
  invoice_title: string;
  tax_no: string;
  payment_policy: string;
  deposit_percent: number;
  credit_days: number;
  credit_limit_cents: number;
  is_active: number;
  product_count: number;
  incomplete_product_count: number;
  created_at: string;
  updated_at: string;
}

export interface CustomerListOptions {
  search?: string;
  includeInactive?: boolean;
}

export type CustomerDeleteResult =
  | { mode: 'deleted'; id: number }
  | { mode: 'deactivated'; customer: Customer };

const customerSelect = `
  SELECT
    c.id,
    c.name,
    c.contact_name,
    c.contact_phone,
    c.shipping_info,
    c.invoice_title,
    c.tax_no,
    c.payment_policy,
    c.deposit_percent,
    c.credit_days,
    c.credit_limit_cents,
    c.is_active,
    c.created_at,
    c.updated_at,
    COALESCE((
      SELECT json_group_array(json_object(
        'id', a.id,
        'label', a.label,
        'addressText', a.address_text,
        'isDefault', a.is_default
      ))
      FROM customer_addresses a
      WHERE a.customer_id = c.id
      ORDER BY a.is_default DESC, a.id
    ), '[]') AS addresses_json,
    COUNT(cp.id) AS product_count,
    COALESCE(SUM(
      CASE
        WHEN cp.id IS NOT NULL AND (
          typeof(cp.sku) <> 'text'
          OR trim(cp.sku) = ''
          OR typeof(cp.pack_count) <> 'integer'
          OR cp.pack_count <= 0
          OR cp.pack_count > 9007199254740991
          OR typeof(cp.final_price_cents) <> 'integer'
          OR cp.final_price_cents < 0
          OR cp.final_price_cents > 9007199254740991
        ) THEN 1
        ELSE 0
      END
    ), 0) AS incomplete_product_count
  FROM customers c
  LEFT JOIN customer_products cp ON cp.customer_id = c.id
`;

function mapCustomer(row: CustomerRow | undefined): Customer | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    contactName: String(row.contact_name ?? ''),
    contactPhone: String(row.contact_phone ?? ''),
    shippingInfo: String(row.shipping_info ?? ''),
    addresses: parseAddresses(row.addresses_json),
    invoiceTitle: String(row.invoice_title ?? ''),
    taxNo: String(row.tax_no ?? ''),
    paymentPolicy: normalizePaymentPolicy(row.payment_policy),
    depositPercent: Math.max(0, Math.min(100, Number(row.deposit_percent ?? 0))),
    creditDays: Math.max(0, Number(row.credit_days ?? 0)),
    creditLimitCents: Math.max(0, Number(row.credit_limit_cents ?? 0)),
    isActive: Boolean(row.is_active),
    productCount: Number(row.product_count ?? 0),
    incompleteProductCount: Number(row.incomplete_product_count ?? 0),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function parseAddresses(value: unknown): CustomerAddress[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const item = entry as Record<string, unknown>;
      const id = Number(item.id);
      if (!Number.isSafeInteger(id) || id <= 0) return [];
      return [{
        id,
        label: String(item.label ?? ''),
        addressText: String(item.addressText ?? ''),
        isDefault: Boolean(item.isDefault),
      }];
    });
  } catch {
    return [];
  }
}

export class CustomerRepository {
  constructor(private readonly database: DatabaseSync) {}

  list(options: CustomerListOptions = {}): Customer[] {
    const clauses: string[] = [];
    const parameters: string[] = [];
    if (!options.includeInactive) clauses.push('c.is_active = 1');
    if (options.search) {
      clauses.push(`(
        c.name LIKE ? ESCAPE '\\'
        OR c.contact_name LIKE ? ESCAPE '\\'
        OR c.contact_phone LIKE ? ESCAPE '\\'
      )`);
      const pattern = `%${escapeLike(options.search)}%`;
      parameters.push(pattern, pattern, pattern);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database.prepare(`
      ${customerSelect}
      ${where}
      GROUP BY c.id
      ORDER BY
        c.is_active DESC,
        incomplete_product_count DESC,
        c.updated_at DESC,
        c.id DESC
    `).all(...parameters) as CustomerRow[];
    return rows.map((row) => mapCustomer(row)!);
  }

  get(id: number): Customer | undefined {
    const row = this.database.prepare(`
      ${customerSelect}
      WHERE c.id = ?
      GROUP BY c.id
    `).get(id) as CustomerRow | undefined;
    return mapCustomer(row);
  }

  hasName(name: string, excludeId?: number): boolean {
    const row = excludeId === undefined
      ? this.database.prepare('SELECT 1 FROM customers WHERE name = ? LIMIT 1').get(name)
      : this.database.prepare('SELECT 1 FROM customers WHERE name = ? AND id <> ? LIMIT 1').get(name, excludeId);
    return Boolean(row);
  }

  /** 按名称精确查找客户（忽略大小写与首尾空格），优先返回启用中的那条；临时客户转正时用于重名挂接。 */
  findByName(name: string): Customer | undefined {
    const row = this.database.prepare(`
      ${customerSelect}
      WHERE lower(trim(c.name)) = lower(trim(?))
      GROUP BY c.id
      ORDER BY c.is_active DESC, c.id
      LIMIT 1
    `).get(name) as CustomerRow | undefined;
    return mapCustomer(row);
  }

  create(input: CustomerSaveInput): Customer {
    const timestamp = new Date().toISOString();
    const result = this.database.prepare(`
      INSERT INTO customers
        (name, contact_name, contact_phone, shipping_info, invoice_title, tax_no,
         payment_policy, deposit_percent, credit_days, credit_limit_cents, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      input.name,
      input.contactName,
      input.contactPhone,
      input.shippingInfo,
      input.invoiceTitle,
      input.taxNo,
      normalizePaymentPolicy(input.paymentPolicy),
      Math.max(0, Math.min(100, Math.trunc(Number(input.depositPercent) || 0))),
      Math.max(0, Math.trunc(Number(input.creditDays) || 0)),
      Math.max(0, Math.trunc(Number(input.creditLimitCents) || 0)),
      timestamp,
      timestamp,
    );
    const customerId = Number(result.lastInsertRowid);
    if (input.addresses !== undefined) this.syncAddresses(customerId, input.addresses);
    return this.get(customerId)!;
  }

  update(id: number, input: CustomerSaveInput): Customer | undefined {
    const result = this.database.prepare(`
      UPDATE customers
      SET name = ?, contact_name = ?, contact_phone = ?, shipping_info = ?, invoice_title = ?, tax_no = ?,
        payment_policy = ?, deposit_percent = ?, credit_days = ?, credit_limit_cents = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.name,
      input.contactName,
      input.contactPhone,
      input.shippingInfo,
      input.invoiceTitle,
      input.taxNo,
      normalizePaymentPolicy(input.paymentPolicy),
      Math.max(0, Math.min(100, Math.trunc(Number(input.depositPercent) || 0))),
      Math.max(0, Math.trunc(Number(input.creditDays) || 0)),
      Math.max(0, Math.trunc(Number(input.creditLimitCents) || 0)),
      new Date().toISOString(),
      id,
    );
    if (!result.changes) return undefined;
    if (input.addresses !== undefined) this.syncAddresses(id, input.addresses);
    return this.get(id);
  }

  /** 下单时把当前收件信息存为常用地址。 */
  addAddress(customerId: number, input: { label: string; addressText: string; isDefault: boolean }): CustomerAddress | undefined {
    const addressText = input.addressText.trim();
    if (!addressText) return undefined;
    const count = Number(
      (this.database.prepare('SELECT COUNT(*) AS n FROM customer_addresses WHERE customer_id = ?').get(customerId) as { n: number } | undefined)?.n ?? 0,
    );
    const makeDefault = input.isDefault || count === 0;
    const timestamp = new Date().toISOString();
    if (makeDefault) {
      this.database.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?').run(customerId);
    }
    const result = this.database.prepare(`
      INSERT INTO customer_addresses (customer_id, label, address_text, is_default, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(customerId, input.label.trim(), addressText, makeDefault ? 1 : 0, timestamp, timestamp);
    if (makeDefault) {
      this.database.prepare('UPDATE customers SET shipping_info = ? WHERE id = ?').run(addressText, customerId);
    }
    return {
      id: Number(result.lastInsertRowid),
      label: input.label.trim(),
      addressText,
      isDefault: makeDefault,
    };
  }

  /** 全量同步客户地址：保留带 id 的旧行、删除不在列表里的、插入新行；默认地址唯一并镜像到 shipping_info。 */
  private syncAddresses(customerId: number, addresses: CustomerAddressInput[]): void {
    const normalized = addresses
      .map((address) => ({
        id: address.id == null ? null : Number(address.id),
        label: String(address.label ?? '').trim(),
        addressText: String(address.addressText ?? '').trim(),
        isDefault: Boolean(address.isDefault),
      }))
      .filter((address) => address.addressText);
    if (normalized.length && !normalized.some((address) => address.isDefault)) normalized[0].isDefault = true;
    let defaultTaken = false;
    for (const address of normalized) {
      if (!address.isDefault) continue;
      if (defaultTaken) address.isDefault = false;
      defaultTaken = true;
    }

    const existingIds = new Set(
      (this.database.prepare('SELECT id FROM customer_addresses WHERE customer_id = ?').all(customerId) as Array<{ id: number }>)
        .map((row) => Number(row.id)),
    );
    const timestamp = new Date().toISOString();
    const update = this.database.prepare(
      'UPDATE customer_addresses SET label = ?, address_text = ?, is_default = ?, updated_at = ? WHERE id = ? AND customer_id = ?',
    );
    const insert = this.database.prepare(
      'INSERT INTO customer_addresses (customer_id, label, address_text, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const remove = this.database.prepare('DELETE FROM customer_addresses WHERE id = ? AND customer_id = ?');
    const keptIds = new Set<number>();
    for (const address of normalized) {
      const existingId = address.id != null && Number.isSafeInteger(address.id) && existingIds.has(address.id) ? address.id : null;
      if (existingId != null) {
        update.run(address.label, address.addressText, address.isDefault ? 1 : 0, timestamp, existingId, customerId);
        keptIds.add(existingId);
      } else {
        insert.run(customerId, address.label, address.addressText, address.isDefault ? 1 : 0, timestamp, timestamp);
      }
    }
    for (const id of existingIds) {
      if (!keptIds.has(id)) remove.run(id, customerId);
    }
    const defaultAddress = normalized.find((address) => address.isDefault);
    this.database.prepare('UPDATE customers SET shipping_info = ? WHERE id = ?').run(defaultAddress?.addressText ?? '', customerId);
  }

  setActive(id: number, isActive: boolean): Customer | undefined {
    const result = this.database.prepare(`
      UPDATE customers SET is_active = ?, updated_at = ? WHERE id = ?
    `).run(isActive ? 1 : 0, new Date().toISOString(), id);
    return result.changes ? this.get(id) : undefined;
  }

  hasReferences(id: number): boolean {
    return ['customer_products', 'orders', 'quotations', 'sales_documents'].some((table) => Boolean(
      this.database.prepare(`SELECT 1 FROM ${table} WHERE customer_id = ? LIMIT 1`).get(id),
    ));
  }

  remove(id: number): CustomerDeleteResult | undefined {
    const customer = this.get(id);
    if (!customer) return undefined;
    if (this.hasReferences(id)) {
      return { mode: 'deactivated', customer: this.setActive(id, false)! };
    }
    this.database.prepare('DELETE FROM customers WHERE id = ?').run(id);
    return { mode: 'deleted', id: customer.id };
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

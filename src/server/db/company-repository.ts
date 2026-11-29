import type { DatabaseSync } from 'node:sqlite';
import { companyDisplayName, normalizeInvoiceCategories, type Company, type CompanyAttachment, type CompanySaveInput } from '../../shared/companies.js';

interface CompanyRow {
  id: number;
  short_name: string;
  full_name: string;
  tax_no: string;
  bank_name: string;
  bank_account: string;
  address: string;
  phone: string;
  contact_name: string;
  remark: string;
  invoice_categories: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export type CompanyErrorCode = 'COMPANY_NOT_FOUND' | 'COMPANY_NAME_EXISTS' | 'COMPANY_IN_USE' | 'COMPANY_NAME_REQUIRED';

export class CompanyRepositoryError extends Error {
  constructor(public readonly code: CompanyErrorCode, message: string) {
    super(message);
    this.name = 'CompanyRepositoryError';
  }
}

/** 数据库里按 JSON 数组保存；历史数据或手工写入的异常值退化为分隔文本解析。 */
function storedInvoiceCategories(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    return normalizeInvoiceCategories(JSON.parse(value));
  } catch {
    return normalizeInvoiceCategories(value);
  }
}

interface CompanyAttachmentRow {
  id: number;
  company_id: number;
  relative_path: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
}

function mapAttachment(row: CompanyAttachmentRow): CompanyAttachment {
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    relativePath: String(row.relative_path ?? ''),
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? ''),
    size: Number(row.size_bytes ?? 0),
    createdAt: String(row.created_at ?? ''),
    url: `/files/${String(row.relative_path ?? '')}`,
  };
}

function mapCompany(row: CompanyRow, attachments: CompanyAttachment[] = []): Company {
  const fullName = String(row.full_name ?? '').trim();
  const displayName = companyDisplayName({ shortName: String(row.short_name ?? ''), fullName });
  return {
    id: Number(row.id),
    // 前端统一把 shortName 当作展示名使用；数据库 short_name 仍保留作兼容与唯一索引。
    shortName: displayName,
    fullName: fullName || displayName,
    taxNo: String(row.tax_no ?? ''),
    bankName: String(row.bank_name ?? ''),
    bankAccount: String(row.bank_account ?? ''),
    address: String(row.address ?? ''),
    phone: String(row.phone ?? ''),
    contactName: String(row.contact_name ?? ''),
    remark: String(row.remark ?? ''),
    invoiceCategories: storedInvoiceCategories(row.invoice_categories),
    attachments,
    isActive: Number(row.is_active) === 1,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export class CompanyRepository {
  constructor(private readonly database: DatabaseSync) {}

  list(includeInactive = false): Company[] {
    const where = includeInactive ? '' : 'WHERE is_active = 1';
    const rows = this.database
      .prepare(`SELECT * FROM companies ${where} ORDER BY is_active DESC, COALESCE(NULLIF(full_name, ''), short_name) COLLATE NOCASE, id`)
      .all() as unknown as CompanyRow[];
    const attachments = this.attachmentsByCompany();
    return rows.map((row) => mapCompany(row, attachments.get(Number(row.id)) ?? []));
  }

  get(id: number): Company | undefined {
    const row = this.database.prepare('SELECT * FROM companies WHERE id = ?').get(id) as CompanyRow | undefined;
    return row ? mapCompany(row, this.listAttachments(id)) : undefined;
  }

  listAttachments(companyId: number): CompanyAttachment[] {
    const rows = this.database
      .prepare('SELECT * FROM company_attachments WHERE company_id = ? ORDER BY created_at, id')
      .all(companyId) as unknown as CompanyAttachmentRow[];
    return rows.map(mapAttachment);
  }

  addAttachment(companyId: number, file: { relativePath: string; originalName: string; mimeType: string; size: number }): CompanyAttachment {
    if (!this.get(companyId)) throw new CompanyRepositoryError('COMPANY_NOT_FOUND', '公司不存在');
    const result = this.database.prepare(`
      INSERT INTO company_attachments (company_id, relative_path, original_name, mime_type, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(companyId, file.relativePath, file.originalName, file.mimeType, file.size, new Date().toISOString());
    const row = this.database
      .prepare('SELECT * FROM company_attachments WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as unknown as CompanyAttachmentRow;
    return mapAttachment(row);
  }

  /** 删除附件记录并返回文件相对路径，由路由负责清理磁盘文件。 */
  deleteAttachment(companyId: number, attachmentId: number): string | null {
    const row = this.database
      .prepare('SELECT * FROM company_attachments WHERE id = ? AND company_id = ?')
      .get(attachmentId, companyId) as CompanyAttachmentRow | undefined;
    if (!row) return null;
    this.database.prepare('DELETE FROM company_attachments WHERE id = ?').run(attachmentId);
    return String(row.relative_path ?? '');
  }

  create(input: CompanySaveInput): Company {
    const fullName = text(input.fullName);
    const name = fullName || text(input.shortName);
    if (!name) throw new CompanyRepositoryError('COMPANY_NAME_REQUIRED', '公司名称不能为空');
    const timestamp = new Date().toISOString();
    try {
      const result = this.database.prepare(`
        INSERT INTO companies
          (short_name, full_name, tax_no, bank_name, bank_account, address, phone, contact_name, remark, invoice_categories, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        name,
        fullName || name,
        text(input.taxNo),
        text(input.bankName),
        text(input.bankAccount),
        text(input.address),
        text(input.phone),
        text(input.contactName),
        text(input.remark),
        JSON.stringify(normalizeInvoiceCategories(input.invoiceCategories)),
        input.isActive === false ? 0 : 1,
        timestamp,
        timestamp,
      );
      return this.get(Number(result.lastInsertRowid))!;
    } catch (error) {
      if (/UNIQUE constraint failed.*companies/i.test(String(error))) {
        throw new CompanyRepositoryError('COMPANY_NAME_EXISTS', '公司名称已存在');
      }
      throw error;
    }
  }

  update(id: number, input: CompanySaveInput): Company {
    const existing = this.get(id);
    if (!existing) throw new CompanyRepositoryError('COMPANY_NOT_FOUND', '公司不存在');
    const fullName = text(input.fullName);
    const name = fullName || text(input.shortName);
    if (!name) throw new CompanyRepositoryError('COMPANY_NAME_REQUIRED', '公司名称不能为空');
    const timestamp = new Date().toISOString();
    try {
      this.database.prepare(`
        UPDATE companies SET
          short_name = ?, full_name = ?, tax_no = ?, bank_name = ?, bank_account = ?,
          address = ?, phone = ?, contact_name = ?, remark = ?, invoice_categories = ?, is_active = ?, updated_at = ?
        WHERE id = ?
      `).run(
        name,
        fullName || name,
        text(input.taxNo),
        text(input.bankName),
        text(input.bankAccount),
        text(input.address),
        text(input.phone),
        text(input.contactName),
        text(input.remark),
        JSON.stringify(normalizeInvoiceCategories(input.invoiceCategories)),
        input.isActive === false ? 0 : 1,
        timestamp,
        id,
      );
      return this.get(id)!;
    } catch (error) {
      if (/UNIQUE constraint failed.*companies/i.test(String(error))) {
        throw new CompanyRepositoryError('COMPANY_NAME_EXISTS', '公司名称已存在');
      }
      throw error;
    }
  }

  countOrders(id: number): number {
    const row = this.database.prepare('SELECT COUNT(*) AS count FROM orders WHERE company_id = ?').get(id);
    return Number(row?.count ?? 0);
  }

  /** 删除公司并返回其附件相对路径，由路由负责清理磁盘文件。 */
  remove(id: number): string[] {
    const existing = this.get(id);
    if (!existing) throw new CompanyRepositoryError('COMPANY_NOT_FOUND', '公司不存在');
    if (this.countOrders(id) > 0) {
      throw new CompanyRepositoryError('COMPANY_IN_USE', '该公司已被订单引用，不能删除；如不再使用请停用');
    }
    const paths = this.listAttachments(id).map((attachment) => attachment.relativePath);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare('DELETE FROM company_attachments WHERE company_id = ?').run(id);
      this.database.prepare('DELETE FROM companies WHERE id = ?').run(id);
      this.database.exec('COMMIT');
    } catch (error) {
      try { this.database.exec('ROLLBACK'); } catch { /* keep original failure */ }
      throw error;
    }
    return paths;
  }

  private attachmentsByCompany(): Map<number, CompanyAttachment[]> {
    const rows = this.database
      .prepare('SELECT * FROM company_attachments ORDER BY company_id, created_at, id')
      .all() as unknown as CompanyAttachmentRow[];
    const grouped = new Map<number, CompanyAttachment[]>();
    for (const row of rows) {
      const list = grouped.get(row.company_id);
      if (list) list.push(mapAttachment(row));
      else grouped.set(row.company_id, [mapAttachment(row)]);
    }
    return grouped;
  }
}

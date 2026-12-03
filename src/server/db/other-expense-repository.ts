import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';
import type { StoredFile } from '../files/file-store.js';
import type {
  OtherExpense,
  OtherExpenseAttachment,
  OtherExpenseListFilters,
  OtherExpenseListResult,
} from '../../shared/other-expenses.js';

type SqlRow = Record<string, unknown>;
type SqlValue = string | number | null;

export interface OtherExpenseFieldsInput {
  name: string;
  expenseDate: string;
  orderId: number | null;
  amountCents: number;
  payerName: string;
  note: string;
}

function now(): string {
  return new Date().toISOString();
}

function text(value: unknown): string {
  return String(value ?? '');
}

function mapAttachment(row: SqlRow): OtherExpenseAttachment {
  const relativePath = text(row.relative_path);
  return {
    id: Number(row.id),
    relativePath,
    originalName: text(row.original_name),
    mimeType: text(row.mime_type),
    size: Number(row.size_bytes ?? 0),
    createdAt: text(row.created_at),
    url: relativePath ? `/files/${relativePath}` : '',
  };
}

function mapExpense(row: SqlRow, attachments: OtherExpenseAttachment[]): OtherExpense {
  return {
    id: Number(row.id),
    name: text(row.name),
    expenseDate: text(row.expense_date),
    orderId: row.order_id == null ? null : Number(row.order_id),
    orderNo: text(row.order_no),
    amountCents: Number(row.amount_cents ?? 0),
    payerName: text(row.payer_name),
    note: text(row.note),
    createdBy: text(row.created_by),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
    attachments,
  };
}

const EXPENSE_SELECT = `
  SELECT e.*, o.order_no AS order_no
  FROM other_expenses e
  LEFT JOIN orders o ON o.id = e.order_id
`;

/** 财务「其他成本」台账的读写；附件文件的落盘/清理由服务层负责。 */
export class OtherExpenseRepository {
  constructor(private readonly database: DatabaseSync) {}

  list(filters: OtherExpenseListFilters = {}): OtherExpenseListResult {
    const page = Math.max(1, Math.trunc(Number(filters.page) || 1));
    const pageSize = Math.min(200, Math.max(1, Math.trunc(Number(filters.pageSize) || 50)));
    const values: SqlValue[] = [];
    const conditions: string[] = [];
    const month = filters.month?.trim();
    if (month) {
      conditions.push('substr(e.expense_date, 1, 7) = ?');
      values.push(month);
    }
    if (filters.dateFrom) {
      conditions.push('e.expense_date >= ?');
      values.push(filters.dateFrom);
    }
    if (filters.dateTo) {
      conditions.push('e.expense_date <= ?');
      values.push(filters.dateTo);
    }
    const query = filters.query?.trim();
    if (query) {
      conditions.push('(e.name LIKE ? OR e.payer_name LIKE ? OR e.note LIKE ? OR o.order_no LIKE ?)');
      values.push(...Array(4).fill(`%${query}%`));
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const statsRow = this.database.prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(e.amount_cents), 0) AS amount_cents
       FROM other_expenses e LEFT JOIN orders o ON o.id = e.order_id ${where}`,
    ).get(...values) as SqlRow;
    const rows = this.database.prepare(
      `${EXPENSE_SELECT} ${where} ORDER BY e.expense_date DESC, e.id DESC LIMIT ? OFFSET ?`,
    ).all(...values, pageSize, (page - 1) * pageSize) as SqlRow[];
    const attachmentsByExpense = new Map<number, OtherExpenseAttachment[]>();
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(', ');
      const attachmentRows = this.database.prepare(
        `SELECT * FROM other_expense_attachments WHERE expense_id IN (${placeholders}) ORDER BY created_at, id`,
      ).all(...rows.map((row) => Number(row.id))) as SqlRow[];
      attachmentRows.forEach((row) => {
        const expenseId = Number(row.expense_id);
        const current = attachmentsByExpense.get(expenseId) ?? [];
        current.push(mapAttachment(row));
        attachmentsByExpense.set(expenseId, current);
      });
    }
    return {
      rows: rows.map((row) => mapExpense(row, attachmentsByExpense.get(Number(row.id)) ?? [])),
      total: Number(statsRow.count ?? 0),
      page,
      pageSize,
      stats: {
        amountCents: Number(statsRow.amount_cents ?? 0),
        count: Number(statsRow.count ?? 0),
      },
    };
  }

  get(expenseId: number): OtherExpense | undefined {
    const row = this.database.prepare(`${EXPENSE_SELECT} WHERE e.id = ?`).get(expenseId) as SqlRow | undefined;
    if (!row) return undefined;
    const attachments = (this.database.prepare(
      'SELECT * FROM other_expense_attachments WHERE expense_id = ? ORDER BY created_at, id',
    ).all(expenseId) as SqlRow[]).map(mapAttachment);
    return mapExpense(row, attachments);
  }

  /** 关联订单号按订单号精确匹配；找不到返回 undefined。 */
  findOrderIdByNo(orderNo: string): number | undefined {
    const trimmed = orderNo.trim();
    if (!trimmed) return undefined;
    const row = this.database.prepare('SELECT id FROM orders WHERE order_no = ? ORDER BY id LIMIT 1').get(trimmed) as SqlRow | undefined;
    return row ? Number(row.id) : undefined;
  }

  create(input: OtherExpenseFieldsInput & { createdBy: string }, attachments: StoredFile[]): OtherExpense {
    const timestamp = now();
    const id = withTransaction(this.database, (database) => {
      const expenseId = Number(database.prepare(
        `INSERT INTO other_expenses (name, expense_date, order_id, amount_cents, payer_name, note, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.name, input.expenseDate, input.orderId, input.amountCents, input.payerName, input.note, input.createdBy, timestamp, timestamp).lastInsertRowid);
      const insertAttachment = database.prepare(
        `INSERT INTO other_expense_attachments (expense_id, relative_path, original_name, mime_type, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      attachments.forEach((file) => insertAttachment.run(
        expenseId, file.relativePath, file.originalName, file.mimeType, file.size, timestamp,
      ));
      return expenseId;
    });
    return this.get(id)!;
  }

  /**
   * 更新字段与附件：保留 keepAttachmentIds，删除其余并返回被删文件路径；
   * 新附件在同一事务里写入。
   */
  update(
    expenseId: number,
    input: OtherExpenseFieldsInput,
    keepAttachmentIds: number[],
    newAttachments: StoredFile[],
  ): { expense: OtherExpense | undefined; removedPaths: string[] } {
    const timestamp = now();
    return withTransaction(this.database, (database) => {
      const exists = database.prepare('SELECT id FROM other_expenses WHERE id = ?').get(expenseId);
      if (!exists) return { expense: undefined, removedPaths: [] };
      database.prepare(
        `UPDATE other_expenses SET name = ?, expense_date = ?, order_id = ?, amount_cents = ?, payer_name = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      ).run(input.name, input.expenseDate, input.orderId, input.amountCents, input.payerName, input.note, timestamp, expenseId);
      const existing = database.prepare(
        'SELECT id, relative_path FROM other_expense_attachments WHERE expense_id = ?',
      ).all(expenseId) as SqlRow[];
      const keep = new Set(keepAttachmentIds);
      const removedPaths: string[] = [];
      const deleteAttachment = database.prepare('DELETE FROM other_expense_attachments WHERE id = ?');
      existing.forEach((row) => {
        if (keep.has(Number(row.id))) return;
        removedPaths.push(text(row.relative_path));
        deleteAttachment.run(Number(row.id));
      });
      const insertAttachment = database.prepare(
        `INSERT INTO other_expense_attachments (expense_id, relative_path, original_name, mime_type, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      newAttachments.forEach((file) => insertAttachment.run(
        expenseId, file.relativePath, file.originalName, file.mimeType, file.size, timestamp,
      ));
      return { expense: this.get(expenseId), removedPaths };
    });
  }

  /** 删除记录并返回附件路径，由服务层清理磁盘文件。 */
  delete(expenseId: number): { removedPaths: string[] } | undefined {
    return withTransaction(this.database, (database) => {
      const exists = database.prepare('SELECT id FROM other_expenses WHERE id = ?').get(expenseId);
      if (!exists) return undefined;
      const removedPaths = (database.prepare(
        'SELECT relative_path FROM other_expense_attachments WHERE expense_id = ?',
      ).all(expenseId) as SqlRow[]).map((row) => text(row.relative_path));
      database.prepare('DELETE FROM other_expenses WHERE id = ?').run(expenseId);
      return { removedPaths };
    });
  }
}

import type { DatabaseSync } from 'node:sqlite';

/**
 * 订单标签（人工彩色标记）+ 买家留言已阅。
 * 系统自动标签（平台单/临时客户/未关联产品）由查询动态判定，不在此维护。
 */
export class OrderTagRepository {
  constructor(private readonly database: DatabaseSync) {}

  list(): Array<{ id: number; name: string; color: string; orderCount: number }> {
    return (this.database.prepare(`
      SELECT t.id, t.name, t.color,
        (SELECT COUNT(*) FROM order_tag_links l WHERE l.tag_id = t.id) AS order_count
      FROM order_tags t
      ORDER BY t.name COLLATE NOCASE
    `).all() as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row.id),
      name: String(row.name ?? ''),
      color: String(row.color ?? ''),
      orderCount: Number(row.order_count ?? 0),
    }));
  }

  create(input: { name: string; color: string }): { id: number; name: string; color: string } {
    const timestamp = new Date().toISOString();
    const result = this.database
      .prepare('INSERT INTO order_tags (name, color, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(input.name, input.color, timestamp, timestamp);
    return { id: Number(result.lastInsertRowid), name: input.name, color: input.color };
  }

  update(id: number, input: { name: string; color: string }): boolean {
    const result = this.database
      .prepare('UPDATE order_tags SET name = ?, color = ?, updated_at = ? WHERE id = ?')
      .run(input.name, input.color, new Date().toISOString(), id);
    return Number(result.changes) > 0;
  }

  remove(id: number): boolean {
    const result = this.database.prepare('DELETE FROM order_tags WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  /** 订单当前标签（详情用）。 */
  listForOrder(orderId: number): Array<{ id: number; name: string; color: string }> {
    return (this.database.prepare(`
      SELECT t.id, t.name, t.color FROM order_tag_links l JOIN order_tags t ON t.id = l.tag_id
      WHERE l.order_id = ? ORDER BY t.name COLLATE NOCASE
    `).all(orderId) as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row.id), name: String(row.name ?? ''), color: String(row.color ?? ''),
    }));
  }

  /** 列表批量取标签：orderId → 标签数组。 */
  mapForOrders(orderIds: number[]): Record<string, Array<{ id: number; name: string; color: string }>> {
    const ids = [...new Set(orderIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const result: Record<string, Array<{ id: number; name: string; color: string }>> = {};
    if (!ids.length) return result;
    const rows = this.database.prepare(`
      SELECT l.order_id, t.id, t.name, t.color
      FROM order_tag_links l JOIN order_tags t ON t.id = l.tag_id
      WHERE l.order_id IN (${ids.map(() => '?').join(', ')})
      ORDER BY t.name COLLATE NOCASE
    `).all(...ids) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const key = String(row.order_id);
      (result[key] ??= []).push({ id: Number(row.id), name: String(row.name ?? ''), color: String(row.color ?? '') });
    }
    return result;
  }

  /** 整单设置标签（覆盖）。 */
  setOrderTags(orderId: number, tagIds: number[]): void {
    const ids = [...new Set(tagIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const timestamp = new Date().toISOString();
    this.database.prepare('DELETE FROM order_tag_links WHERE order_id = ?').run(orderId);
    const insert = this.database.prepare('INSERT OR IGNORE INTO order_tag_links (order_id, tag_id, created_at) VALUES (?, ?, ?)');
    for (const tagId of ids) insert.run(orderId, tagId, timestamp);
  }

  /** 批量追加标签（不覆盖已有序号标签）。 */
  addTagsToOrders(orderIds: number[], tagIds: number[]): number {
    const oids = [...new Set(orderIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const tids = [...new Set(tagIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!oids.length || !tids.length) return 0;
    const timestamp = new Date().toISOString();
    const insert = this.database.prepare('INSERT OR IGNORE INTO order_tag_links (order_id, tag_id, created_at) VALUES (?, ?, ?)');
    let changes = 0;
    this.database.exec('BEGIN');
    try {
      for (const orderId of oids) for (const tagId of tids) changes += Number(insert.run(orderId, tagId, timestamp).changes);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    return changes;
  }

  /** 批量移除标签。 */
  removeTagsFromOrders(orderIds: number[], tagIds: number[]): number {
    const oids = [...new Set(orderIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const tids = [...new Set(tagIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!oids.length || !tids.length) return 0;
    const result = this.database.prepare(
      `DELETE FROM order_tag_links WHERE order_id IN (${oids.map(() => '?').join(', ')}) AND tag_id IN (${tids.map(() => '?').join(', ')})`,
    ).run(...oids, ...tids);
    return Number(result.changes);
  }

  setRemarkRead(orderId: number, read: boolean): boolean {
    const result = this.database.prepare('UPDATE orders SET buyer_remark_read = ? WHERE id = ?').run(read ? 1 : 0, orderId);
    return Number(result.changes) > 0;
  }
}

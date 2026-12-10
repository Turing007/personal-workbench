// 一次性数据修正（2026-12-01 启用日口径）：
// - 平台单平台状态为 cancel/closed：按「已取消」处理（删建单时自动记的收款、财务清零、状态置 cancelled）。
// - 12/1 前（下单日期 < 2026-12-01）的其余平台草稿单：置「已发货」，不再进流程。
// - 12/1 起的平台单保持现状（草稿待发布 / 流程中）。
// 默认只统计（dry-run）；加 --apply 才写库。写库前请先 VACUUM INTO 快照。
// 用法：node scripts/backfill-platform-orders-2026-12-01.mjs --db <sqlite 路径> [--apply]
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const CUTOFF = '2026-12-01';
const CANCELLED_PLATFORM_STATUSES = new Set(['cancel', 'closed']);
const LOCKED_STATUSES = new Set(['cancelled', 'merged', 'merged_back', 'split', 'shipped']);

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const orders = db.prepare(`
  SELECT id, order_no, ordered_at, status, platform_status, amount_cents, created_at
  FROM orders WHERE COALESCE(platform, '') <> ''
`).all();

function cancelBlockReason(order) {
  if (LOCKED_STATUSES.has(String(order.status))) return '状态已结束';
  const touched = db.prepare(`
    SELECT 1 AS found WHERE
      EXISTS (SELECT 1 FROM shipments WHERE order_id = ?)
      OR EXISTS (SELECT 1 FROM order_items WHERE order_id = ? AND COALESCE(shipped_quantity, 0) > 0)
      OR EXISTS (SELECT 1 FROM payment_proofs WHERE order_id = ?)
      OR EXISTS (SELECT 1 FROM finance_invoices WHERE order_id = ? AND status <> 'void')
      OR EXISTS (SELECT 1 FROM finance_refunds WHERE order_id = ?)
  `).get(order.id, order.id, order.id, order.id, order.id);
  if (touched) return '有人工处理痕迹（发货/水单/发票/退款）';
  const receipts = db.prepare('SELECT payment_proof_id, created_at FROM finance_receipts WHERE order_id = ?').all(order.id);
  if (receipts.some((r) => r.payment_proof_id != null || String(r.created_at ?? '') !== String(order.created_at ?? ''))) {
    return '收款记录非建单自动收款';
  }
  return '';
}

function cancelPlatformOrder(order) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM finance_receipts WHERE order_id = ?').run(order.id);
    db.prepare(`
      UPDATE order_finance SET receivable_cents = 0, received_cents = 0, outstanding_cents = 0, refunded_cents = 0,
        payment_status = 'unpaid', proof_status = 'none', invoice_status = 'not_requested', updated_at = ?
      WHERE order_id = ?
    `).run(new Date().toISOString(), order.id);
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('cancelled', new Date().toISOString(), order.id);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const toCancel = [];
const toShip = [];
const skipped = [];
for (const order of orders) {
  if (CANCELLED_PLATFORM_STATUSES.has(String(order.platform_status))) {
    if (String(order.status) === 'cancelled') continue;
    const reason = cancelBlockReason(order);
    if (reason) skipped.push({ order, reason });
    else toCancel.push(order);
  } else if (String(order.ordered_at) < CUTOFF && String(order.status) === 'draft') {
    toShip.push(order);
  }
}

const sum = (rows) => rows.reduce((total, row) => total + Number(row.amount_cents ?? 0), 0);
console.log(`平台单总数：${orders.length}`);
console.log(`→ 置已取消：${toCancel.length} 张，金额 ¥${(sum(toCancel) / 100).toFixed(2)}`);
console.log(`→ 置已发货：${toShip.length} 张，金额 ¥${(sum(toShip) / 100).toFixed(2)}`);
console.log(`→ 跳过（有人工痕迹，需人工处理）：${skipped.length} 张`);
for (const item of skipped) console.log(`   ${item.order.order_no} ${item.order.ordered_at} ${item.order.platform_status} ${item.reason}`);

if (!apply) {
  console.log('dry-run：未写库；确认后加 --apply 执行。');
  db.close();
  process.exit(0);
}

let cancelledCount = 0;
for (const order of toCancel) {
  if (cancelPlatformOrder(order)) cancelledCount += 1;
}
let shippedCount = 0;
for (const order of toShip) {
  const result = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('shipped', new Date().toISOString(), order.id);
  shippedCount += Number(result.changes ?? 0);
}
console.log(`已执行：取消 ${cancelledCount} 张，置已发货 ${shippedCount} 张。`);

const after = db.prepare(`
  SELECT CASE WHEN ordered_at < ? THEN 'before' ELSE 'after' END seg,
    CASE WHEN platform_status IN ('cancel', 'closed') THEN 'cancelled-platform' ELSE 'normal' END kind,
    status, COUNT(*) n, COALESCE(SUM(amount_cents), 0) amt
  FROM orders WHERE COALESCE(platform, '') <> ''
  GROUP BY seg, kind, status ORDER BY seg, kind, status
`).all(CUTOFF);
for (const row of after) console.log(JSON.stringify(row));
const finance = db.prepare(`
  SELECT COALESCE(SUM(f.receivable_cents), 0) receivable, COALESCE(SUM(f.received_cents), 0) received
  FROM orders o LEFT JOIN order_finance f ON f.order_id = o.id WHERE COALESCE(o.platform, '') <> ''
`).get();
console.log('平台单财务合计：', JSON.stringify(finance));
db.close();

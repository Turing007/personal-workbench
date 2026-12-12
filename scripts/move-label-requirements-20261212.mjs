// 一次性：把疑似真实箱面要求的 5 张单，其内部备注挪进「箱唛备注」（保留箱唛文字），
// 再由 clean-label-internal-remarks.mjs 清掉其余内部备注。
// 默认 dry-run；--apply 才写库。
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const ITEM_IDS = [226, 227, 209, 210, 211, 212, 194];
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const rows = db.prepare(`
  SELECT oi.id, o.order_no, oi.name, oi.remark, oi.label_requirement
  FROM order_items oi JOIN orders o ON o.id = oi.order_id
  WHERE oi.id IN (${ITEM_IDS.map(() => '?').join(', ')})
`).all(...ITEM_IDS);
for (const row of rows) console.log('MOVE', JSON.stringify({ itemId: row.id, order: row.order_no, remark: row.remark, requirement: row.label_requirement }));

if (!apply) {
  console.log('dry-run：未写库；确认后加 --apply 执行。');
  db.close();
  process.exit(0);
}

db.exec('BEGIN');
try {
  const update = db.prepare("UPDATE order_items SET label_requirement = TRIM(remark), updated_at = ? WHERE id = ? AND TRIM(COALESCE(label_requirement, '')) = ''");
  const now = new Date().toISOString();
  let changed = 0;
  for (const id of ITEM_IDS) changed += Number(update.run(now, id).changes ?? 0);
  db.exec('COMMIT');
  console.log(`已挪入箱唛备注：${changed} 行产品`);
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
db.close();

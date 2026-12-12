// 一次性清理：把误印到箱唛上的「内部备注」清掉（来源是要求为空时的回退打印）。
// 只处理：箱唛行的文字 = 订单行内部备注，且该行订单的箱唛备注为空。
// 默认 dry-run；--apply 才写库。可用 --order <订单号> 限定单个订单。
// 写库前请先 VACUUM INTO 快照。
// 用法：node scripts/clean-label-internal-remarks.mjs --db <sqlite 路径> [--order SO...] [--apply]
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const orderNo = args.includes('--order') ? args[args.indexOf('--order') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const conditions = `
  TRIM(COALESCE(oi.label_requirement, '')) = ''
  AND TRIM(COALESCE(cli.remark, '')) <> ''
  AND TRIM(cli.remark) = TRIM(COALESCE(oi.remark, ''))
`;
const params = [];
let scope = conditions;
if (orderNo) {
  scope += ' AND o.order_no = ?';
  params.push(orderNo);
}

const summary = db.prepare(`
  SELECT o.order_no, o.status, cli.remark, COUNT(*) n
  FROM carton_label_items cli
  JOIN carton_labels cl ON cl.id = cli.carton_label_id
  JOIN orders o ON o.id = cl.order_id
  JOIN order_items oi ON oi.order_id = o.id AND oi.name = cli.name
  WHERE ${scope}
  GROUP BY o.id, cli.remark ORDER BY n DESC
`).all(...params);
for (const row of summary) console.log('AFFECTED', JSON.stringify(row));
const total = summary.reduce((sum, row) => sum + Number(row.n ?? 0), 0);
console.log(`共 ${summary.length} 组、${total} 行箱唛文字来自内部备注。`);

if (!apply) {
  console.log('dry-run：未写库；确认后加 --apply 执行。');
  db.close();
  process.exit(0);
}

db.exec('BEGIN');
try {
  const result = db.prepare(`
    UPDATE carton_label_items SET remark = ''
    WHERE id IN (
      SELECT cli.id FROM carton_label_items cli
      JOIN carton_labels cl ON cl.id = cli.carton_label_id
      JOIN orders o ON o.id = cl.order_id
      JOIN order_items oi ON oi.order_id = o.id AND oi.name = cli.name
      WHERE ${scope}
    )
  `).run(...params);
  db.exec('COMMIT');
  console.log(`已清理 ${Number(result.changes ?? 0)} 行`);
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
db.close();

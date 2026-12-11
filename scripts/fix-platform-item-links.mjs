// 一次性数据修正：清掉「按规格 ID 串单」的遗留关联。
// 规则：平台订单行的 product_id 必须与它自己的（平台商品 ID + 规格 ID）SKU 行一致；
// 不一致（行缺失/未关联/指向别的产品）说明是旧匹配留下的，清回未关联，待人工或同步重新关联。
// 默认只统计（dry-run）；加 --apply 才写库。执行前请先 VACUUM INTO 快照。
// 用法：node scripts/fix-platform-item-links.mjs --db <sqlite 路径> [--apply]
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const staleWhere = `
  COALESCE(o.platform, '') <> '' AND oi.product_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM platform_product_skus s
    WHERE s.product_id = oi.platform_product_id
      AND s.spec_id = oi.platform_spec_id
      AND s.system_product_id = oi.product_id
  )
`;

const before = db.prepare(`SELECT COUNT(*) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE ${staleWhere}`).get();
console.log(`不一致关联：${Number(before?.n ?? 0)} 行`);

if (!apply) {
  console.log('dry-run：未写库；确认后加 --apply 执行。');
  db.close();
  process.exit(0);
}

db.exec('BEGIN');
try {
  const result = db.prepare(`UPDATE order_items SET product_id = NULL WHERE id IN (
    SELECT oi.id FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE ${staleWhere}
  )`).run();
  db.exec('COMMIT');
  console.log(`已清理：${Number(result.changes ?? 0)} 行`);
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

const after = db.prepare(`SELECT COUNT(*) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE ${staleWhere}`).get();
console.log(`剩余不一致：${Number(after?.n ?? 0)} 行`);
db.close();

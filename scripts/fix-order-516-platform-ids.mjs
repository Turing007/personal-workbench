// 一次性数据修正：订单 516（1688 单 3317233872014030564）的订单行 1020 在整单编辑保存时
// 被代码 bug 清空了 platform_product_id / platform_spec_id，导致备货表无法关联系统产品。
// 从 1688 原始订单报文取回该行的商品/规格 ID 回填；不动名称、数量、价格等人工修改内容。
// 默认只打印待改行（dry-run）；加 --apply 才写库。执行前请先 VACUUM INTO 快照。
// 用法：node scripts/fix-order-516-platform-ids.mjs --db <sqlite 路径> [--apply]
import { DatabaseSync } from 'node:sqlite';

const ORDER_NO = '3317233872014030564';
const ORDER_ID = 516;
const ITEM_ID = 1020;
const PLATFORM_PRODUCT_ID = '987438353563';
const PLATFORM_SPEC_ID = '7fcd63ca60e0eec8fe40f4371891ecec';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const target = db.prepare(`
  SELECT oi.id, oi.order_id, oi.name, oi.quantity, oi.specification, oi.remark,
    oi.platform_product_id, oi.platform_spec_id, oi.product_id,
    o.order_no, o.platform, o.status
  FROM order_items oi JOIN orders o ON o.id = oi.order_id
  WHERE oi.id = ? AND oi.order_id = ? AND o.order_no = ?
`).get(ITEM_ID, ORDER_ID, ORDER_NO);

if (!target) {
  console.error('找不到目标订单行，终止。');
  db.close();
  process.exit(1);
}
console.log('目标行：', JSON.stringify(target));

if (target.platform_product_id !== '' || target.platform_spec_id !== '') {
  console.error('该行已有平台商品/规格 ID，不覆盖，终止。');
  db.close();
  process.exit(1);
}

if (!apply) {
  console.log(`dry-run：将回填 platform_product_id=${PLATFORM_PRODUCT_ID}、platform_spec_id=${PLATFORM_SPEC_ID}；未写库。`);
  db.close();
  process.exit(0);
}

db.exec('BEGIN');
try {
  const result = db.prepare(`
    UPDATE order_items
    SET platform_product_id = ?, platform_spec_id = ?, updated_at = ?
    WHERE id = ? AND order_id = ? AND platform_product_id = '' AND platform_spec_id = ''
  `).run(PLATFORM_PRODUCT_ID, PLATFORM_SPEC_ID, new Date().toISOString(), ITEM_ID, ORDER_ID);
  if (Number(result.changes ?? 0) !== 1) throw new Error(`预期更新 1 行，实际 ${Number(result.changes ?? 0)} 行`);
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

const after = db.prepare('SELECT id, platform_product_id, platform_spec_id FROM order_items WHERE id = ?').get(ITEM_ID);
console.log('已回填：', JSON.stringify(after));
db.close();

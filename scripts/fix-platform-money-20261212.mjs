// 一次性修正：按 1688 平台当前金额对齐下列订单（含已发货单），并清理待买家付款单的已收。
// 平台金额通过只读接口实时获取；默认 dry-run，--apply 才写库。写库前请先 VACUUM INTO 快照。
// 用法：node scripts/fix-platform-money-20261212.mjs --db <sqlite 路径> [--apply]
// 容器内执行时用 APP_DIST=/app/dist 指定编译产物目录。
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const distBase = process.env.APP_DIST || fileURLToPath(new URL('../dist', import.meta.url));
const { SettingsRepository } = await import(`${distBase}/server/db/settings-repository.js`);
const { Platform1688Client } = await import(`${distBase}/server/services/platform-1688-client.js`);
const { calculateOutstandingCents, deriveFinancePaymentStatus, ONLINE_RECEIPT_PAYEE } = await import(`${distBase}/shared/finance.js`);

const TARGETS = ['3316623782137145167', '3316623818141626096', '3317230272173012195'];
const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
const apply = args.includes('--apply');
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');
const settings = new SettingsRepository(db).getPlatform1688Settings();
if (!settings.appKey || !settings.appSecret) {
  console.error('未配置 1688 凭据');
  process.exit(1);
}
const client = new Platform1688Client({ appKey: settings.appKey, appSecret: settings.appSecret, accessToken: settings.accessToken });
const platformOrders = new Map();
for (let page = 1; page <= 200; page += 1) {
  const { orders, total } = await client.listOrders({ pageNo: page, pageSize: 50 });
  for (const order of orders) if (TARGETS.includes(order.platformOrderNo)) platformOrders.set(order.platformOrderNo, order);
  if (orders.length < 50 || page * 50 >= total) break;
}

const now = new Date().toISOString();
for (const no of TARGETS) {
  const platformOrder = platformOrders.get(no);
  const order = db.prepare('SELECT id, order_no, status, platform_status, amount_cents, shipping_cents, created_at FROM orders WHERE order_no = ?').get(no);
  if (!order) { console.log(`${no}: 本地无此单，跳过`); continue; }
  if (!platformOrder) { console.log(`${no}: 平台列表里没有，跳过`); continue; }
  const waitPay = platformOrder.platformStatus === 'waitbuyerpay';
  const total = Math.max(0, Math.trunc(platformOrder.amountCents));
  const shipping = Math.max(0, Math.trunc(platformOrder.shippingCents));
  const receipts = db.prepare('SELECT id, payment_proof_id, created_at, amount_cents FROM finance_receipts WHERE order_id = ?').all(order.id);
  const createdAt = String(order.created_at ?? '');
  const onlyAuto = receipts.every((r) => r.payment_proof_id == null && String(r.created_at ?? '') === createdAt);
  console.log(`${no}: 本地 ${order.amount_cents / 100}（已收 ${receipts.reduce((s, r) => s + Number(r.amount_cents), 0) / 100}）→ 平台 ${total / 100}（${platformOrder.platformStatus}${waitPay ? '，清已收' : ''}），收款仅自动: ${onlyAuto}`);
  if (!onlyAuto) { console.log(`  ! 收款含人工记录，跳过（交人工处理）`); continue; }
  if (!apply) continue;

  db.exec('BEGIN');
  try {
    const items = db.prepare('SELECT id, platform_product_id, platform_spec_id FROM order_items WHERE order_id = ? ORDER BY id').all(order.id);
    const used = new Set();
    for (const platformItem of platformOrder.items) {
      const match = items.find((item) => !used.has(item.id)
        && String(item.platform_product_id ?? '') === platformItem.productId
        && String(item.platform_spec_id ?? '') === platformItem.specId);
      if (!match) continue;
      used.add(match.id);
      db.prepare('UPDATE order_items SET unit_price_cents = ?, amount_cents = ?, updated_at = ? WHERE id = ?')
        .run(platformItem.unitPriceCents, platformItem.amountCents, now, match.id);
    }
    db.prepare('UPDATE orders SET amount_cents = ?, amount = ?, shipping_cents = ?, updated_at = ? WHERE id = ?')
      .run(total, total / 100, shipping, now, order.id);
    db.prepare('DELETE FROM finance_receipts WHERE order_id = ?').run(order.id);
    if (!waitPay && total > 0) {
      db.prepare(`
        INSERT INTO finance_receipts (order_id, payment_proof_id, received_at, amount_cents, payment_method, payee_name, note, created_at, updated_at)
        VALUES (?, NULL, ?, ?, '线上收款', ?, '', ?, ?)
      `).run(order.id, platformOrder.orderedAt, total, ONLINE_RECEIPT_PAYEE, createdAt, now);
    }
    const received = waitPay ? 0 : total;
    db.prepare(`
      UPDATE order_finance SET receivable_cents = ?, received_cents = ?, outstanding_cents = ?, refunded_cents = 0,
        payment_status = ?, updated_at = ? WHERE order_id = ?
    `).run(total, received, calculateOutstandingCents(total, received), deriveFinancePaymentStatus(total, received), now, order.id);
    db.exec('COMMIT');
    console.log(`  已修正`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
if (!apply) console.log('dry-run：未写库；确认后加 --apply 执行。');
db.close();

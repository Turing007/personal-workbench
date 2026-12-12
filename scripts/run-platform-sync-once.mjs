// 对指定库手动跑一次平台订单同步（用真实 1688 只读接口），并输出关键核对结果。
// 用法：node scripts/run-platform-sync-once.mjs --db <sqlite 路径>
// 容器内执行时用 APP_DIST=/app/dist 指定编译产物目录。
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const distBase = process.env.APP_DIST || fileURLToPath(new URL('../dist', import.meta.url));
const { SettingsRepository } = await import(`${distBase}/server/db/settings-repository.js`);
const { createRepositories } = await import(`${distBase}/server/db/repositories.js`);
const { Platform1688SyncService } = await import(`${distBase}/server/services/1688-sync-service.js`);

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : '';
if (!dbPath) {
  console.error('缺少 --db <sqlite 路径>');
  process.exit(1);
}
const database = new DatabaseSync(dbPath);
const settingsRepository = new SettingsRepository(database);
const service = new Platform1688SyncService({ database, repositories: createRepositories(database), settingsRepository });
const result = await service.syncOnce(true);
console.log('sync result:', JSON.stringify(result));

const checks = database.prepare(`
  SELECT order_no, platform_status, status, amount_cents,
    (SELECT received_cents FROM order_finance f WHERE f.order_id = o.id) AS received
  FROM orders o
  WHERE order_no IN ('3316623782137145167', '3316623818141626096', '3317230272173012195')
`).all();
for (const row of checks) console.log('ORDER', JSON.stringify(row));
const dead = database.prepare('SELECT COUNT(*) n FROM platform_sync_dead_letters WHERE resolved = 0').get();
console.log('未处理死信:', JSON.stringify(dead));
const adopted = database.prepare("SELECT COUNT(*) n FROM orders WHERE platform = '1688'").get();
console.log('已挂平台的订单:', JSON.stringify(adopted));
database.close();

// 预览库初始化：直插 123/123 管理员并清掉登录锁定（只对 data-preview 生效）。
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../dist/server/auth/password.js';

const dbPath = fileURLToPath(new URL('../data-preview/workbench.sqlite', import.meta.url));
const database = new DatabaseSync(dbPath);
const now = new Date().toISOString();
const hash = await hashPassword('123');
const existing = database.prepare('SELECT id FROM users WHERE username = ?').get('123');
if (existing) {
  database.prepare('UPDATE users SET password_hash = ?, role = ?, is_active = 1, updated_at = ? WHERE username = ?').run(hash, 'admin', now, '123');
  console.log('updated preview user 123');
} else {
  database.prepare('INSERT INTO users (username, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run('123', '预览', hash, 'admin', now, now);
  console.log('created preview user 123');
}
database.prepare("DELETE FROM settings WHERE key = 'login_lockouts'").run();
const users = database.prepare('SELECT username, role, is_active FROM users').all();
console.log('users:', JSON.stringify(users));
database.close();

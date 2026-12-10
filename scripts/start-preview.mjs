// 启动隔离预览：独立进程 + 日志 + PID 文件，避免受后台任务时限影响。
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = openSync(join(root, 'data-preview', 'preview.log'), 'a');
const err = openSync(join(root, 'data-preview', 'preview-error.log'), 'a');
const child = spawn(process.execPath, [join(root, 'dist', 'server', 'main.js')], {
  cwd: root,
  env: {
    ...process.env,
    WORKBENCH_DATA_DIR: join(root, 'data-preview'),
    WORKBENCH_PORT: '52501',
    WORKBENCH_ENV: 'test',
  },
  detached: true,
  stdio: ['ignore', out, err],
  windowsHide: true,
});
child.unref();
writeFileSync(join(root, 'data-preview', 'preview.pid'), String(child.pid));
console.log(child.pid);

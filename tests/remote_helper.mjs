// 測試用:啟動 serve.py(用 WEBGIT_SSH_CMD 取代 ssh),回傳連線函式。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSsh, remoteConfig } from '../web/remotefs.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function startServe({ ssh, port = 8790 + Math.floor(Math.random() * 100) }) {
  const proc = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(port), '--no-browser'], {
    env: { ...process.env, WEBGIT_SSH_CMD: ssh, PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  remoteConfig.base = `http://127.0.0.1:${port}/`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(remoteConfig.base + 'api/ping', { headers: { 'X-WebGit': '1' } })).ok) break; } catch { /* 還沒起來 */ }
    if (i > 50) throw new Error('serve.py 沒有啟動');
    await new Promise((r) => setTimeout(r, 100));
  }
  return { open: (target) => openSsh(target), stop: () => proc.kill() };
}

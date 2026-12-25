// 大型真實專案的操作計時(WASM 引擎,Node)。
// 用法: node tests/bench_bigrepo.mjs <repo 路徑>   例如先 git clone https://github.com/git/git.git
// 量:開啟、分支清單、歷史第一頁、往下捲(再 2000 筆)、點 commit 看改過的檔案、工作區狀態(第一次 / 第二次)、搜尋整個歷史。
// 每項重開 repo 量「冷」的時間(不吃前一項的快取),狀態另外量第二次(有快取)。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { nodeFs } from './nodefs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir) { console.log('用法: node tests/bench_bigrepo.mjs <repo 路徑>'); process.exit(1); }
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
const t = async (fn) => { const s = performance.now(); const r = await fn(); return [r, Math.round(performance.now() - s)]; };
const rows = [];
const row = (name, ms, note = '') => { rows.push([name, ms, note]); console.log(`  ${name.padEnd(22)} ${String(ms).padStart(7)} ms  ${note}`); };
const open = () => Repo.open(nodeFs(dir), core);

console.log(`== ${dir}`);
{
  const [repo, ms] = await t(open); row('開啟', ms);
  const [refs, ms2] = await t(() => repo.listRefs()); row('分支 / tag 清單', ms2, `${refs.length} 個`);
  repo.close();
}
let head, page1;
{
  const repo = await open();
  head = (await repo.head()).oid;
  const [r, ms] = await t(() => repo.log([head], 200)); page1 = r; row('歷史第一頁(200)', ms);
  const [r2, ms2] = await t(() => repo.log([head], 2200)); row('歷史 2200 筆', ms2, `${(r2.commits || r2).length} 筆`);
  repo.close();
}
{
  const repo = await open();
  const list = page1.commits || page1;
  const pick = list[Math.min(50, list.length - 1)];
  const oid = pick.oid || pick;
  const [c, ms] = await t(() => repo.commitChanges(oid)); row('點 commit 看改過的檔案', ms, `${(c.files || c).length ?? ''} 個檔`);
  repo.close();
}
{
  const repo = await open();
  const [st, ms] = await t(() => repo.status()); row('工作區狀態(第一次)', ms, `${(st.entries || st).length ?? ''} 筆變更`);
  const [, ms2] = await t(() => repo.status()); row('工作區狀態(第二次)', ms2);
  repo.close();
}
{
  const repo = await open();
  let cursor = null, r, n = 0;
  const [, ms] = await t(async () => { do { r = await repo.searchLog([head], 'nothing-matches-this', { limit: 400, cursor }); n += r.commits.length; cursor = r.cursor; } while (!r.done); });
  row('搜尋整個歷史(找不到)', ms, `看過 ${r.scanned} 個`);
  repo.close();
}
console.log(JSON.stringify(rows));

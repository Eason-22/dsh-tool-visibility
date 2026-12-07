// 第 30 条 m2 证据：lib/ 与 scripts/ 里旧名字（dynamic_tools / dynamic-tools / dsh-dynamic-tools）必须 0 命中
// 跑法：node scripts/check-no-old-names.mjs   （退出码 0 = 干净）
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PATTERNS = ['dynamic_tools', 'dynamic-tools', 'dsh-dynamic-tools'];
const DIRS = ['lib', 'scripts'];

const hits = [];
for (const dir of DIRS) {
  const abs = join(ROOT, dir);
  let entries;
  try { entries = readdirSync(abs); } catch { continue; }
  for (const name of entries) {
    const p = join(abs, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    if (!/\.(js|mjs|cjs|json|yml|yaml)$/.test(name)) continue;
    // ★ 本检查器自己的模式串里就含旧名字，必须排除自身，否则恒红
    if (name === 'check-no-old-names.mjs') continue;
    const text = readFileSync(p, 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      for (const pat of PATTERNS) {
        if (line.includes(pat)) hits.push(`${dir}/${name}:${i + 1}  ← ${pat}`);
      }
    });
  }
}

console.log(`扫描目录：${DIRS.join(' + ')}`);
console.log(`扫描模式：${PATTERNS.join(' / ')}`);
console.log(`命中数：${hits.length}`);
if (hits.length) {
  for (const h of hits.slice(0, 40)) console.log('  ' + h);
  console.log('结论：不过 —— 代码里还有旧名字');
  process.exit(1);
}
console.log('结论：通过 —— lib/ 与 scripts/ 里旧名字 0 命中');
process.exit(0);

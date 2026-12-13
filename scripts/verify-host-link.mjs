/**
 * scripts/verify-host-link.mjs —— 宿主加载的是软链，才算「改完生效」。
 *
 * 这条验证证明什么：
 *   1. profile 的 node_modules/dsh-tool-visibility 存在；
 *   2. 它是**软链**（不是一份复制品）—— 复制品意味着改源码对宿主没有任何影响；
 *   3. 软链指向的就是本仓库这个插件目录；
 *   4. 宿主那份 lib/index.js 与仓库里这份的 sha256 **完全一致**（同一份文件）；
 *   5. profile 的 package.json 能被 JSON.parse，且**前 3 字节不是 EF BB BF**（BOM 会让宿主起不来）。
 *
 * 失败意味着什么：
 *   改完源码重启宿主，行为一点没变（宿主跑的是副本）；或者宿主直接起不来（BOM）。
 *
 * 退出码约定（本脚本专用）：
 *   0 = 全部通过（软链正确 + 哈希一致 + profile JSON 干净）；
 *   2 = 插件还没装进 profile / 装的是副本 / 软链指向别处；
 *   3 = 软链指向对了，但两份 lib/index.js 的哈希不一致；
 *   4 = profile 的 package.json 有 BOM 或解析不了。
 *
 * 顺序说明（与施工单的差别，刻意为之）：
 *   施工单把 profile package.json 的 BOM 检查写成第 4 步「顺带检查」。
 *   本脚本把它放在**最前面**：如果它在第 2 步就 exit 2 退出，BOM 这项永远不会被检查到，
 *   而 BOM 是「宿主直接起不来」级别的问题，不该被静默跳过。
 *   （本机 desktop profile 的 package.json 已确认无 BOM，所以当前退出码仍是 2。）
 *
 * 本脚本**只读**，不写任何文件、不改任何 profile。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(scriptDir, '..');

// ★ 2026-12-13（t23）：这条检查**只对「宿主真正加载的那个目录」有意义**。
//   工作树（.agents/worktrees/xxx）里 profile 软链指向**主检出** ⇒ 结构性不适用
//   （实测：主检出里 exit 0，工作树里 exit 2）—— 与代码对错无关。
//   ⇒ 判据**一个字不改**（该红还是红），只在工作树里多打一句「为什么红」，
//     免得下一个人把它当成「代码坏了」去修。
//   ★ CI 侧按 HOST_ONLY 跳过它（见 .github/scripts/run-ci-checks.sh 头的理由）。
const IN_WORKTREE = pluginDir.split(path.sep).join('/').includes('/.agents/worktrees/');
if (IN_WORKTREE) {
  console.log('（提示：当前目录是工作树。这条检查只对宿主真正加载的那个目录有意义 ——');
  console.log('  工作树里 profile 软链指向主检出，结构性不适用；CI 已按 HOST_ONLY 跳过它。）');
}

/** 退出码：0 过；2 没装/是副本/指错；3 哈希不一致；4 profile JSON 有 BOM 或坏掉。 */
function exitWith(code, ...lines) {
  for (const line of lines) console.log(line);
  process.exit(code);
}

function sha256Of(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Windows 上路径大小写不敏感，比较前统一成小写并把分隔符归一。 */
function samePath(a, b) {
  const norm = (value) => path.resolve(value).replace(/[\\/]+/g, '/').toLowerCase();
  return norm(a) === norm(b);
}

console.log('== verify-host-link：宿主加载的是软链吗 ==');

/* ---------- 1. 定位 profile 目录 ---------- */

const profileDir = process.env.DSH_PROFILE_DIR
  && process.env.DSH_PROFILE_DIR.trim()
  ? path.resolve(process.env.DSH_PROFILE_DIR.trim())
  : path.join(
    process.env.DSH_HOME && process.env.DSH_HOME.trim()
      ? process.env.DSH_HOME.trim()
      : path.join(os.homedir(), '.dsh'),
    'profiles',
    process.env.DSH_PROFILE && process.env.DSH_PROFILE.trim()
      ? process.env.DSH_PROFILE.trim()
      : 'desktop',
  );

const linkPath = path.join(profileDir, 'node_modules', 'dsh-tool-visibility');
const repoIndex = path.join(pluginDir, 'lib', 'index.js');

console.log(`  [信息] 插件源码目录：${pluginDir}`);
console.log(`  [信息] profile 目录：${profileDir}`);
console.log(`  [信息] 期望的链接位置：${linkPath}`);

/* ---------- 2. profile package.json：BOM 与可解析性（先查，避免被静默跳过） ---------- */

const profilePkg = path.join(profileDir, 'package.json');
if (fs.existsSync(profilePkg)) {
  let raw = null;
  try {
    raw = fs.readFileSync(profilePkg);
  } catch (error) {
    exitWith(4,
      `[不过] profile 的 package.json 读不出来：${String(error)}`,
      `[不过] 文件：${profilePkg}`,
      '宿主会用严格 JSON 解析读它 —— 读不出来 = 宿主起不来。请用 Node 的 fs.writeFileSync 重写（别用 PowerShell 的 Set-Content / Out-File，那会写出 BOM）。',
    );
  }
  const head = [...raw.subarray(0, 3)];
  const hasBom = head.length === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
  if (hasBom) {
    exitWith(4,
      `[不过] profile 的 package.json 前 3 字节是 EF BB BF（BOM）`,
      `[不过] 文件：${profilePkg}`,
      'BOM 会让 DSH 启动时那个严格 JSON 解析直接失败 —— 宿主会起不来。请用 Node 的 fs.writeFileSync 去掉 BOM（不要用 PowerShell，它判断 BOM 也不可靠）。',
    );
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    exitWith(4,
      `[不过] profile 的 package.json 解析失败：${String(error)}`,
      `[不过] 文件：${profilePkg}`,
      '宿主会用严格 JSON 解析读它 —— 解析失败 = 宿主起不来。',
    );
  }
  console.log(`  [过] profile 的 package.json 无 BOM 且能 JSON.parse（前 3 字节 ${head.map((b) => b.toString(16).padStart(2, '0')).join(' ')}）`);
  console.log(`  [信息] profile name = ${String(parsed?.name ?? '(没写)')}`);
} else {
  console.log(`  [信息] profile 的 package.json 不存在（${profilePkg}），跳过 BOM 检查`);
}

/* ---------- 3. node_modules 里的插件：存在 / 是软链 / 指向本目录 ---------- */

let stat = null;
try {
  stat = fs.lstatSync(linkPath);
} catch { /* 不存在（或读不到） */ }

if (!stat) {
  exitWith(2,
    `[不过] 插件还没装进 profile：${linkPath} 不存在`,
    '先跑：plugin_manager install_bundle --target ' + pluginDir,
    '（本机其它本地插件用的就是 link: 软链方式，dsh-plugin-orchestrator 就是这么装的）',
  );
}

if (!stat.isSymbolicLink()) {
  exitWith(2,
    `[不过] ${linkPath} 存在，但它不是软链（是一份复制品）`,
    `[不过] 真实路径：${fs.realpathSync(linkPath)}`,
    '宿主跑的是副本 —— 改源码不会生效。请把 profile 依赖改成 "link:' + pluginDir.replace(/\\/g, '/') + '" 再重装。',
  );
}

const realLink = fs.realpathSync(linkPath);
const realPlugin = fs.realpathSync(pluginDir);
console.log(`  [过] ${linkPath} 是软链`);
console.log(`  [信息] 软链指向：${realLink}`);
console.log(`  [信息] 插件源码：${realPlugin}`);

if (!samePath(realLink, realPlugin)) {
  exitWith(2,
    '[不过] 软链指向的不是本插件目录（改源码不会生效）',
    `[不过] 软链指向：${realLink}`,
    `[不过] 本插件目录：${realPlugin}`,
    '请把 profile 依赖改成 "link:' + pluginDir.replace(/\\/g, '/') + '" 再重装。',
  );
}
console.log('  [过] 软链指向的就是本插件目录');

/* ---------- 4. 两份 lib/index.js 的 sha256 必须一致 ---------- */

const linkedIndex = path.join(linkPath, 'lib', 'index.js');
if (!fs.existsSync(linkedIndex) || !fs.existsSync(repoIndex)) {
  exitWith(3,
    '[不过] 比对不了哈希：文件缺失',
    `[不过] 宿主那份：${linkedIndex}（存在：${fs.existsSync(linkedIndex)}）`,
    `[不过] 源码那份：${repoIndex}（存在：${fs.existsSync(repoIndex)}）`,
  );
}

const linkedHash = sha256Of(linkedIndex);
const repoHash = sha256Of(repoIndex);
console.log(`  [信息] 宿主那份 sha256：${linkedHash}`);
console.log(`  [信息] 源码那份 sha256：${repoHash}`);

if (linkedHash !== repoHash) {
  exitWith(3,
    '[不过] 宿主加载的那份与仓库源码不是同一份文件（哈希不一致）',
    `[不过] 宿主那份：${linkedIndex}`,
    `[不过] 源码那份：${repoIndex}`,
    '改完源码没生效，多半是这里对不上。',
  );
}

console.log('  [过] 两份 lib/index.js 的 sha256 一致（改源码即生效）');
console.log('\nverify-host-link：全部通过。');
process.exit(0);

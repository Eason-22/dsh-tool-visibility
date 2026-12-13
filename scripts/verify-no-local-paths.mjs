#!/usr/bin/env node
/**
 * verify-no-local-paths.mjs —— 仓里不许出现**本机专属数据**（机制 F）
 *
 * 这条自检证明什么：
 *   ① scripts/ 与 lib/ 里的每一个**文本文件**，都不许写死本机的东西：
 *      盘符绝对路径、macOS/Linux 用户目录、Windows 常见机器用户名、固定端口、
 *      profile 绝对目录。
 *   ② 每一处命中都必须能说清「谁写的、为什么现在还在、什么时候必须去掉」——
 *      豁免只能走**标记 + 理由**，不许整目录豁免。
 *   ③ 白名单**不是万能钥匙**：标记没写理由 ⇒ 判红；白名单条目过期
 *      （那一行已经修好了）⇒ 判红；一条豁免覆盖太多行 ⇒ 判红。
 *   ④ **子进程调用一律带 `windowsHide: true`**（2026-12-13 t30）：
 *      少了它，Windows 上每调一次子进程就在桌面弹一个控制台黑框 ——
 *      跑一轮自检（几十个子进程）就是「黑框疯狂跳动」。
 *
 * ★ 为什么这条 lint 叫 verify-no-local-paths 却管两件事（名字与行为对不上的说明）：
 *   它是本仓**唯一**那条「仓级静态规则扫描」；文件名被
 *   README / docs/README.zh.md / docs/arch-review.md §6.1 三处清单按名字引用，
 *   改名要同步改那三处（不在本单写区）。为了不让「再加一条 lint」把自检条数顶高、
 *   连带打破条数与清单守卫，第 ④ 族规则**并进同一个扫描器**，而不是新起一个脚本。
 *   两族规则各自有独立的 why 与独立的断言，互不掩盖。
 *
 * ★ 为什么要这条机制（用户明确要求，插件要发市场）：
 *   仓里带本机写死的路径/端口/用户名 ⇒ 别人装上就废（而且看源码就是噪音）。
 *   2026-12-13 真机查出两处（scripts/verify-host-table-epoch.mjs）：
 *     第 30 行 写死了「盘符 + 用户目录 + profiles/desktop/node_modules」
 *     第 169 行 写死了「盘符 + 用户目录 + .dsh」
 *   ⇒ 只修那两处，洞还会再来（下一个脚本照样写死）⇒ 建这条 lint 挡住。
 *
 * ★ 不含本机写死数据：
 *   仓库根从 import.meta.url 推；扫描目录从仓内目录清单读；
 *   哪些文件该跳过（构建产物、任务临时物）**问 git**（git check-ignore），
 *   不写死文件清单 ⇒ 换台机器/换个用户目录同样成立。
 *
 * ★ 什么算「本机专属」、什么不算：
 *   · 盘符打头的绝对路径（一个字母 + 冒号 + 斜杠）、macOS/Linux 的用户目录
 *     （家目录 + 用户名那一段）、Windows 常见机器用户名、回环地址上的固定端口、
 *     盘符或根路径开头的 profile 目录 ⇒ 都算。
 *   · `~/…`（家目录相对）、`./`、`../`、仓内相对路径 ⇒ **不算**
 *     （`~` 指向「当前用户的家目录」，换机器照样解析 ⇒ 可移植）。
 *
 * ★ 白名单的两条路（都是「标记 + 逐条理由」，不许按目录/通配符豁免）：
 *   ① 行内标记：那一行末尾写 `local-path-ok: <理由>`（理由至少 8 个字）。
 *      ★ 标记必须带理由 —— 只写标记不写理由 ⇒ 判红（标记不是万能钥匙）。
 *   ② 表级条目：本文件底下的 WHITELIST 表，逐条写明 file / 匹配形状 /
 *      分类标记 / 为什么现在还在 / 为什么不能派生成 / 什么时候必须去掉。
 *      ★ 条目过期（那一行已经修好）⇒ 判红（白名单不许留在代码里替旧设计说话）。
 *
 * 用法：
 *   node scripts/verify-no-local-paths.mjs            # 正常跑
 *   node scripts/verify-no-local-paths.mjs --mutate   # 变异注入（故意放本机路径 ⇒ 必须红）
 *
 * 退出码：0 = 通过；1 = 有断言不过。
 * ★ --mutate 的口径与本仓其它自检一致（scripts/verify-diagnostics-contract.mjs 的同名模式）：
 *   「变异**被抓住**」才算过；没抓住 ⇒ 退出码非 0（这条检查已经瞎了）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 扫描哪些目录（运行时发现：目录不存在就跳过，不写死文件清单）。 */
const SCAN_DIRS = ['scripts', 'lib'];

/** 扫到这些目录就停（依赖、版本库、编排状态、构建产物）。 */
const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', '.agents', '.agent-teams', 'dist', 'coverage', '.pnpm-store',
]);

/** 行内豁免标记：那一行后面必须跟理由。
 *  ★ 拼成两段写：这一行自己含完整的标记文本的话，扫描器会把它当成「一个没写理由的标记」⇒ 恒红。
 *    （与 t18 的 check-no-old-names.mjs 同一个道理：检查器自己不能匹配自己。） */
const INLINE_MARKER = 'local-path-' + 'ok:';
/** 行内理由最少几个字（只写标记不写理由 ⇒ 判红）。 */
const MIN_REASON_LEN = 8;
/** 一条白名单最多豁免几行（豁免一大片 ⇒ 这条白名单就成万能钥匙了 ⇒ 判红）。 */
const MAX_EXEMPT_LINES = 5;

/**
 * 规则表：每条都带 why（为什么这条要挡）。
 * ★ 规则里写出来的形状，本身就会命中自己 ⇒ 那一行用行内标记豁免（带理由）。
 */
const RULES = [
  {
    id: 'windows-drive',
    why: '写死盘符绝对路径（一个盘符字母 + 冒号 + 斜杠打头）⇒ 换台机器、换个用户目录就废；发市场的插件必须能在别人机器上跑。',
    re: /(^|[^A-Za-z0-9_$])([A-Za-z]:[\\/])/,
  },
  {
    id: 'posix-user-home',
    why: '写死 macOS/Linux 用户目录（家目录 + 用户名那一段）⇒ 换个人跑就废。',
    re: /(^|[^A-Za-z0-9_$])\/(?:Users|home)\/[A-Za-z0-9_.-]+/,
  },
  {
    id: 'windows-user-name',
    why: '写死 Windows 常见机器用户名 ⇒ 仓里留着这台机器的名字，别人看源码是噪音。',
    re: /(^|[^A-Za-z0-9_$])Administrator\b/, // local-path-ok: 规则表必须写出要挡的形状，否则这条规则匹配自己；这里写的是「形状」不是本机路径
  },
  {
    id: 'fixed-port',
    why: '写死端口（127.0.0.1:<port> / localhost:<port>）⇒ 换台机器端口就不同。',
    re: /(?:127\.0\.0\.1|localhost):\d{2,5}/,
  },
  {
    id: 'profile-absolute',
    why: '写死 profile 目录的绝对路径 ⇒ 换 profile / 换机器就废；profile 名该从 DSH_PROFILE 推。（家目录相对的 ~/… 不算 —— 它换机器照样解析）',
    re: /(^|[^A-Za-z0-9_$~/])(?:[A-Za-z]:[\\/]|\/)[^\s'"`]*[\\/]profiles[\\/][A-Za-z0-9_.-]+/,
  },
];

/**
 * 子进程调用（第 ④ 族规则）——**必须带 `windowsHide: true`**。
 *
 * ★ 为什么单独成一族、而不是塞进 RULES 里：RULES 是**逐行**正则，而一个
 *   `spawnSync(...)` 的选项对象可能跨十几行；只看一行会把「已经写了 windowsHide」
 *   的调用误判成违规。所以这一族按**调用点**扫，并且看它后面 20 行。
 *
 * ★ 为什么正则要求 `(?<![.\w$])`：JS 里 `/re/.exec(x)` 与 `re.exec(x)` 也长得像
 *   `exec(`。实测第一版没排除，87 处「调用」里绝大多数是正则的 `.exec(`
 *   （lib/tool-scan.js 一个文件就误报 15 处）—— 那种误报会让这条 lint 变成噪音。
 */
const CHILD_PROCESS_RULE = {
  id: 'child-process-no-window',
  why: 'Windows 上子进程会带一个控制台窗口；不写 windowsHide: true 就每调一次弹一个黑框（跑一轮自检几十个 ⇒ 黑框疯狂跳动）。stdio 配置不受影响。',
  callRe: /(?<![.\w$])(spawnSync|spawn|execSync|execFileSync|execFile|fork|exec)\s*\(/g,
  /** 选项对象可能跨很多行 —— 往后看这么多行再判「有没有 windowsHide」。 */
  lookaheadLines: 20,
};

/** 白名单条目的分类标记（只认这几个，不许自由发挥成「万能标记」）。 */
const MARKERS = [
  'LEGACY-SCRATCH',           // 历史一次性取证脚本，早就不跑了，等清理
  'MOCK-NOT-A-REAL-ENDPOINT', // mock 里的假端口/假地址，不指向真机任何东西
  'EXAMPLE-IN-COMMENT',       // 注释/用法示例里举的形状（不是可执行路径）
  'MUTATION-PAYLOAD',         // 变异注入用的假路径字面量（用来证明别的 lint 会红）
];

/**
 * 白名单表：每条 = 一个文件 + 一类匹配形状 + 为什么现在还在 + 为什么不能派生 + 什么时候去掉。
 *
 * ★ 逐条写理由，不许整目录豁免（校验里强制：file 里不许有通配符、不许是目录）。
 * ★ 这些条目全是**本单写区之外**的历史脚本 —— 本单只修 verify-host-table-epoch.mjs
 *   与 verify-host-link.mjs（那两处直接改成派生，不进白名单）。
 *   等这些脚本被清理/改写时，对应条目必须一起删（过期条目 ⇒ 这条 lint 判红）。
 */
const WHITELIST = [
  {
    file: 'scripts/round-01.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '2026-08 那轮网页实测的一次性取证脚本（round-01..06 一整套），跑完就没再维护。',
    reason: '两处写死：产物输出目录 + 当年那台机器的 access.json 路径；重跑取证要重新指定，不该由脚本自己猜。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/round-02.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '同 round-01：一次性取证脚本。',
    reason: '同 round-01：输出目录与 access.json 路径是那台机器的。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/round-03-after-restart.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '同 round-01：一次性取证脚本。',
    reason: '同 round-01：输出目录与 access.json 路径是那台机器的。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/round-04-dom-probe.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '同 round-01：一次性取证脚本。',
    reason: '同 round-01：输出目录与 access.json 路径是那台机器的。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/round-05-net.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '同 round-01：一次性取证脚本。',
    reason: '同 round-01：输出目录与 access.json 路径是那台机器的。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/round-06-scan.mjs',
    match: /[A-Za-z]:[/\\]Users[/\\]/,
    marker: 'LEGACY-SCRATCH',
    why: '同 round-01：一次性取证脚本。',
    reason: '同 round-01：输出目录与 access.json 路径是那台机器的。',
    until: '0.1.5 前清理这批 round-*.mjs 时一并删掉本条',
  },
  {
    file: 'scripts/fix-client-inject.cjs',
    match: /const P = '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '一次性修复脚本（给客户端注入产物），跑完就不再用了。',
    reason: '它要改的是当时那台机器上那份 package.json；改成派生会改到别的机器的文件。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/restore-plugin-enable.mjs',
    match: /const profileDir = opt\('--profile'\) \|\| '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '一次性恢复脚本（把插件重新置为启用），默认目标写死在那台机器的 profile。',
    reason: '它是「恢复现场」用的脚本：默认就指向出事那台机器的 profile，换成派生反而会恢复错地方。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/set-all-resident.mjs',
    match: /const profileDir = opt\('--profile'\) \|\| '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '一次性运维脚本（把工具全置常驻），默认目标写死在那台机器的 profile。',
    reason: '同 restore-plugin-enable：默认就指向出事那台机器的 profile。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/scan-package-tools.mjs',
    match: /nodeModules: '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '一次性扫描脚本（把宿主包的工具名导出来对账）。',
    reason: '它扫的是当时那台机器 profile 里的包；改成派生会扫到别的机器的 profile，对账结论就废了。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/verify-default-all-resident.mjs',
    match: /const DEFAULT_PROFILE_DIR = '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '真机一次性核对脚本（量「默认全常驻」这条配置在真机上的样子）。',
    reason: '它核的是当时那台机器的 profile；这个量已经取过，结论写进 docs 了，不需要再跑别的机器。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/verify-default-all-resident.mjs',
    match: /--profile [A-Za-z]:\/path\/to\/profile/,
    marker: 'EXAMPLE-IN-COMMENT',
    why: '用法示例里的占位路径（告诉人 --profile 传什么），不是真机路径。',
    reason: '示例必须写成一个「看起来像路径」的样子才说清用法；它不会被执行。',
    until: '改写这段用法注释时一并删掉本条',
  },
  {
    file: 'scripts/verify-profile-overlay.mjs',
    match: /const profileDir = opt\('--profile'\) \|\| '[A-Za-z]:\//,
    marker: 'LEGACY-SCRATCH',
    why: '真机一次性核对脚本（量 profile 覆盖层的实际效果）。',
    reason: '它核的是当时那台机器的 profile；量已经取过，结论在 docs 里。',
    until: '0.1.5 前删除这个脚本时一并删掉本条',
  },
  {
    file: 'scripts/verify-profile-overlay.mjs',
    match: /--profile [A-Za-z]:[/\\]Users[/\\]/,
    marker: 'EXAMPLE-IN-COMMENT',
    why: '用法示例里举了当年那台机器的 profile 路径（历史命令原文）。',
    reason: '这是当年那条命令的原文，写出来才知道当时量的是哪个 profile；它不会被执行。',
    until: '改写这段用法注释时一并删掉本条',
  },
  {
    file: 'scripts/verify-ci-failure-summary.mjs',
    match: /bash\.exe 在 [A-Za-z]:\\\\Windows\\\\System32|[A-Za-z]:\/Users\/\.\.\./,
    marker: 'EXAMPLE-IN-COMMENT',
    why: '注释在解释「WSL bash 看不懂 Windows 路径」，举的是形状示例，不是可执行路径。',
    reason: '这句是给读代码的人看的说明；里面的路径是「Windows 路径长什么样」的示例。',
    until: '改写这段注释时一并删掉本条',
  },
  {
    file: 'scripts/verify-client-load.cjs',
    match: /原来写死 [A-Za-z]:[/\\]Users[/\\]/,
    marker: 'EXAMPLE-IN-COMMENT',
    why: '注释在讲「这里以前写死过本机路径，CI 在 Linux 上必然 ENOENT」，举的是反面例子。',
    reason: '这句是历史 bug 的说明；例子要具体才说得清问题。',
    until: '改写这段注释时一并删掉本条',
  },
  {
    file: 'scripts/verify-root-cause-ledger.mjs',
    match: /本机用户/,
    marker: 'MUTATION-PAYLOAD',
    why: '这一行是**变异注入载荷**：故意往账本里塞一个本机路径，用来证明账本那条 lint 会红。',
    reason: '载荷必须长得像真的本机路径，否则验不出「账本塞了本机路径 ⇒ 判红」这条判据有没有牙。',
    until: '不变 —— 这是变异用例的载荷，删了那条判据就没法自证',
  },
  {
    file: 'scripts/verify-settings-route.mjs',
    match: /ECONNREFUSED 127\.0\.0\.1:\d+/,
    marker: 'MOCK-NOT-A-REAL-ENDPOINT',
    why: '这一行在 mock 的 fetch 里，抛的是「连不上」的错误串，端口是编出来的。',
    reason: 'mock 要的是「连接失败」这个形状；端口取什么值都不影响断言，写真端口反而会误导下一个人。',
    until: '不变 —— 这是 mock 的假错误串',
  },
  {
    file: 'scripts/verify-settings-groups.mjs',
    match: /ECONNREFUSED 127\.0\.0\.1:\d+/,
    marker: 'MOCK-NOT-A-REAL-ENDPOINT',
    why: '同 verify-settings-route：mock fetch 的假错误串。',
    reason: '同 verify-settings-route：端口是编出来的，不指向真机任何服务。',
    until: '不变 —— 这是 mock 的假错误串',
  },
];

/* =====================================================================
 * 扫描
 * ===================================================================== */

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? '  [需改：' + extra + ']' : ''));
};

/** 这个文件是不是文本（按扩展名 + 内容里有 NUL 判）。 */
function isTextFile(file, rel) {
  if (/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp4|wasm)$/i.test(rel)) return false;
  let stat = null;
  try { stat = fs.statSync(file); } catch { return false; }
  if (stat.size > 4 * 1024 * 1024) return false;         // 超大文件不当文本扫
  let head = null;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4096);
    const read = fs.readSync(fd, buf, 0, 4096, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, read);
  } catch { return false; }
  return !head.includes(0);
}

/** 列出扫描面里的文本文件（仓内相对路径，POSIX 分隔符）。 */
function listManagedFiles(root) {
  const found = [];
  const skipped = { binary: 0, missingDir: 0 };
  for (const dir of SCAN_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) { skipped.missingDir += 1; continue; }
    const stack = [abs];
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) { stack.push(full); continue; }
        if (!entry.isFile()) continue;
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (!isTextFile(full, rel)) { skipped.binary += 1; continue; }
        found.push(rel);
      }
    }
  }
  found.sort();
  return { files: found, skipped };
}

/** 问 git 哪些文件被忽略（构建产物、任务临时物）—— 不写死文件清单。 */
function gitIgnoredPaths(root, relPaths) {
  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { windowsHide: true, cwd: root, encoding: 'utf8' });
  if (inside.status !== 0) return null;               // 不在 git 仓里 ⇒ 不按忽略处理
  const res = spawnSync('git', ['check-ignore', '--stdin', '-z'], {
          windowsHide: true,cwd: root,
    input: relPaths.join('\0'),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = res.stdout || '';
  return new Set(out.split('\0').filter(Boolean));
}

/** 行内标记是否带够长的理由。 */
function inlineExemption(line) {
  const at = line.indexOf(INLINE_MARKER);
  if (at < 0) return null;
  const reason = line.slice(at + INLINE_MARKER.length).trim();
  return { reason, ok: reason.length >= MIN_REASON_LEN };
}

/**
 * 扫一个根目录下的受管文件。
 * @returns {{findings: Array, counts: object, problems: string[]}}
 */
function scanTree(root, whitelist = WHITELIST, ignoredOverride = null) {
  const { files, skipped } = listManagedFiles(root);
  // ★ 变异跑在**副本**上，副本没有 .git ⇒ 问不到 git 忽略清单 ⇒ 会把 .task-* 这类临时物
  //   当成受管文件（实测：32 处子进程调用变成 42 处、「没带 0 处」变成 11 处 —— 数字是假的）。
  //   ⇒ 调用方可以把**真仓**算出来的忽略集合传进来，让副本扫出同样的扫描面。
  const ignored = ignoredOverride ?? gitIgnoredPaths(root, files);
  const findings = [];
  const problems = [];
  const exemptLines = new Map();         // 白名单条目 → 豁免到的行号集合
  const usedEntries = new Set();
  let scanned = 0;

  for (const rel of files) {
    if (ignored && ignored.has(rel)) continue;
    scanned += 1;
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // ① 行内标记：带够长的理由 ⇒ 整行豁免；只写标记不写理由 ⇒ 判红（标记不是万能钥匙）。
      const inline = inlineExemption(line);
      if (inline && !inline.ok) {
        problems.push(`${rel}:${i + 1} 写了行内标记「${INLINE_MARKER}」但没写够理由（至少 ${MIN_REASON_LEN} 个字）—— 标记不是万能钥匙`);
        continue;
      }
      for (const rule of RULES) {
        if (!rule.re.test(line)) continue;
        if (inline) continue;
        const at = line.search(rule.re);
        const snippet = line.slice(Math.max(0, at), Math.max(0, at) + 90).trim();
        // ② 表级白名单：逐条匹配（file + 形状）。
        let exempted = null;
        for (const entry of whitelist) {
          if (entry.file !== rel) continue;
          if (!entry.match.test(line)) continue;
          exempted = entry;
          break;
        }
        if (exempted) {
          usedEntries.add(exempted);
          // ★ 按**不同的行**算豁免量（一行可能同时命中多条规则，但那是同一行）
          const lines = exemptLines.get(exempted) ?? new Set();
          lines.add(i + 1);
          exemptLines.set(exempted, lines);
          continue;
        }
        findings.push({ file: rel, line: i + 1, rule: rule.id, why: rule.why, snippet });
      }
    }
  }

  // 白名单自身体检：条目格式、是否过期、豁免范围是否过大。
  for (const entry of whitelist) {
    const label = `${entry.file}（${entry.marker}）`;
    if (!entry.file || !entry.match || !entry.marker || !entry.why || !entry.reason || !entry.until) {
      problems.push(`白名单条目 ${label} 字段不全（file / match / marker / why / reason / until 都要写）`);
      continue;
    }
    if (!MARKERS.includes(entry.marker)) {
      problems.push(`白名单条目 ${label} 的分类标记不在允许清单里：${MARKERS.join(' / ')}`);
    }
    if (/[*?]/.test(entry.file) || entry.file.endsWith('/')) {
      problems.push(`白名单条目 ${label} 想豁免一整片（file 里有通配符或是目录）—— 只许逐条文件豁免`);
    }
    if (entry.reason.length < MIN_REASON_LEN || entry.why.length < MIN_REASON_LEN) {
      problems.push(`白名单条目 ${label} 的 why/reason 太短（至少 ${MIN_REASON_LEN} 个字）—— 豁免必须说清楚`);
    }
    const count = (exemptLines.get(entry) ?? new Set()).size;
    if (count > MAX_EXEMPT_LINES) {
      problems.push(`白名单条目 ${label} 一次豁免了 ${count} 行（上限 ${MAX_EXEMPT_LINES}）—— 豁免范围太大，拆细或改成派生`);
    }
    const exists = fs.existsSync(path.join(root, entry.file));
    if (exists && count === 0) {
      problems.push(`白名单条目 ${label} 已过期：${entry.file} 里已经没有它要豁免的那一行了 —— 删掉这条白名单`);
    }
  }

  const notInTree = whitelist.filter((e) => !usedEntries.has(e) && !fs.existsSync(path.join(root, e.file)));
  return {
    findings,
    problems,
    counts: {
      filesTotal: files.length,
      filesScanned: scanned,
      filesIgnored: ignored ? ignored.size : 0,
      filesBinary: skipped.binary,
      dirsMissing: skipped.missingDir,
      exemptLines: [...exemptLines.values()].reduce((a, b) => a + b.size, 0),
      whitelistEntries: whitelist.length,
      whitelistActive: usedEntries.size,
      whitelistNotInTree: notInTree.length,
    },
  };
}

/**
 * 扫「子进程调用有没有带 windowsHide: true」（第 ④ 族规则）。
 *
 * 与 scanTree 共用同一套「扫哪些文件」的枚举（SCAN_DIRS / EXCLUDED_DIRS / 问 git 忽略），
 * 只是判据不同：它按**调用点**看，不是一个正则逐行看。
 *
 * @param {string} root
 * @returns {{findings: Array, counts: object}}
 */
function scanChildProcessCalls(root, ignoredOverride = null) {
  const { files } = listManagedFiles(root);
  const ignored = ignoredOverride ?? gitIgnoredPaths(root, files);
  const findings = [];
  let scanned = 0;
  let calls = 0;
  let withHide = 0;
  for (const rel of files) {
    if (ignored && ignored.has(rel)) continue;
    // 只扫 JS/TS 源码（子进程调用只可能出现在这些文件里）
    if (!/\.(mjs|cjs|js|ts)$/.test(rel)) continue;
    scanned += 1;
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // 注释 / import 里的字面量不算调用
      if (/^\s*(import|export)\b/.test(line)) continue;
      if (/^\s*\/[/*]/.test(line) || /^\s*\*/.test(line) || /^\s*\/\//.test(line)) continue;
      CHILD_PROCESS_RULE.callRe.lastIndex = 0;
      if (!CHILD_PROCESS_RULE.callRe.test(line)) continue;
      calls += 1;
      const window = lines
        .slice(i, Math.min(lines.length, i + CHILD_PROCESS_RULE.lookaheadLines))
        .join('\n');
      if (/windowsHide\s*:\s*true/.test(window)) { withHide += 1; continue; }
      findings.push({
        file: rel,
        line: i + 1,
        rule: CHILD_PROCESS_RULE.id,
        why: CHILD_PROCESS_RULE.why,
        snippet: line.trim().slice(0, 90),
      });
    }
  }
  return { findings, counts: { filesScanned: scanned, calls, withHide, missing: findings.length } };
}

/* =====================================================================
 * 正常模式
 * ===================================================================== */

function report(result, root) {
  console.log('verify-no-local-paths：仓里不许出现本机专属数据');
  console.log(`仓库根：${root}`);
  console.log(`扫描目录：${SCAN_DIRS.join(' + ')}（运行时读仓内目录清单，不写死文件清单）`);
  console.log(`扫描面：${result.counts.filesScanned} 个文本文件`
    + `（另有 ${result.counts.filesIgnored} 个被 git 忽略的产物/临时物、${result.counts.filesBinary} 个非文本文件没扫）`);
  console.log(`规则：${RULES.length} 条 —— ${RULES.map((r) => r.id).join(' / ')}`);
  console.log(`命中：${result.findings.length} 处未豁免（已豁免 ${result.counts.exemptLines} 处；`
    + `白名单 ${result.counts.whitelistEntries} 条，本树生效 ${result.counts.whitelistActive} 条，`
    + `本树没有对应文件的 ${result.counts.whitelistNotInTree} 条）`);
  if (result.findings.length) {
    console.log('');
    for (const f of result.findings) {
      console.log(`  [不过] ${f.file}:${f.line}  [${f.rule}] ${f.snippet}`);
      console.log(`         为什么挡：${f.why}`);
    }
  }
  if (result.problems.length) {
    console.log('');
    for (const p of result.problems) console.log('  [不过] ' + p);
  }
  // —— 第 ④ 族：子进程调用带没带 windowsHide ——
  if (result.child) {
    const c = result.child.counts;
    console.log('');
    console.log(`子进程调用（${CHILD_PROCESS_RULE.id}）：扫 ${c.filesScanned} 个源码文件，`
      + `发现 ${c.calls} 处调用，带 windowsHide ${c.withHide} 处，**没带 ${c.missing} 处**`);
    for (const f of result.child.findings) {
      console.log(`  [不过] ${f.file}:${f.line}  [${f.rule}] ${f.snippet}`);
      console.log(`         为什么挡：${f.why}`);
    }
  }
}

/* =====================================================================
 * 变异模式：故意放一个本机路径 / 把白名单作废 / 只写标记不写理由 ⇒ 必须红
 * ===================================================================== */

/** 把受管文件复制到临时目录（复制的是副本 ⇒ 变异不动真仓）。 */
function copyManagedTree(root) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-paths-mut-'));
  for (const dir of SCAN_DIRS) {
    const src = path.join(root, dir);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(tmp, dir), { recursive: true, force: true });
  }
  return tmp;
}

/** 往某个受管脚本里「写回」一个本机绝对路径（变异载荷）。 */
const MUTATION_PAYLOAD = "const HARDCODED = 'C:\\\\Users\\\\<本机用户>\\\\.dsh\\\\storages\\\\x.json'; // local-path-ok: 变异载荷：假的本机路径，用来证明这条 lint 会红（不是本机路径）";

const MUTATE_MODE = process.argv.includes('--mutate');

if (MUTATE_MODE) {
  console.log('verify-no-local-paths --mutate：故意放本机路径 ⇒ 这条 lint 必须当场变红');
  const mutations = [];
  // ★ 用真仓的忽略清单扫副本（副本没有 .git，问不到忽略规则）。
  const realIgnored = gitIgnoredPaths(ROOT, listManagedFiles(ROOT).files);

  // 变异①：往受管脚本里写回一个盘符+用户目录的路径 ⇒ 必须被报出来。
  {
    const tmp = copyManagedTree(ROOT);
    try {
      const target = path.join(tmp, 'scripts', 'verify-syntax.mjs');
      if (!fs.existsSync(target)) throw new Error('变异①找不到注入目标 scripts/verify-syntax.mjs');
      const payload = MUTATION_PAYLOAD.replace(/\s*\/\/ local-path-ok:.*$/, '');
      fs.appendFileSync(target, '\n' + payload + '\n', 'utf8');
      const res = scanTree(tmp, WHITELIST, realIgnored);
      const hit = res.findings.find((f) => f.file === 'scripts/verify-syntax.mjs' && f.rule === 'windows-drive');
      mutations.push({
        label: '① 往受管脚本里写回一个本机绝对路径 ⇒ 必须判红',
        caught: Boolean(hit),
        detail: hit ? `报出来了：${hit.file}:${hit.line} [${hit.rule}] ${hit.snippet}` : `没报出来（命中 ${res.findings.length} 处）—— 这条 lint 瞎了`,
      });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  // 变异②：把白名单里那一行「修好」⇒ 条目过期 ⇒ 必须判红（白名单不许留在代码里替旧设计说话）。
  {
    const tmp = copyManagedTree(ROOT);
    try {
      const entry = WHITELIST.find((e) => e.marker === 'LEGACY-SCRATCH' && e.file.startsWith('scripts/round-'));
      if (!entry) throw new Error('变异②找不到 LEGACY-SCRATCH 白名单条目');
      const target = path.join(tmp, entry.file);
      const before = fs.readFileSync(target, 'utf8');
      // ★ 这一条白名单管着那个文件里的**所有**机器路径行 ⇒ 变异要把它们**全部**改掉，
      //   少改一行它就还在生效 ⇒ 过期检查就抓不到（那样这条判据就成了摆设）。
      const patched = before.replace(/[A-Za-z]:[/\\]Users[/\\][^'"]*/g, 'SOMEWHERE_ELSE');
      if (patched === before) throw new Error('变异②没改到目标行');
      fs.writeFileSync(target, patched, 'utf8');
      const res = scanTree(tmp, WHITELIST, realIgnored);
      const problem = res.problems.find((p) => p.includes('已过期'));
      mutations.push({
        label: '② 白名单条目过期（那一行已经修好）⇒ 必须判红',
        caught: Boolean(problem),
        detail: problem || `没报出来（问题 ${res.problems.length} 条）`,
      });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  // 变异③：行内标记只写标记不写理由 ⇒ 必须判红（标记不是万能钥匙）。
  {
    const tmp = copyManagedTree(ROOT);
    try {
      const target = path.join(tmp, 'scripts', 'verify-syntax.mjs');
      fs.appendFileSync(target, "\nconst HARDCODED2 = 'C:\\\\Users\\\\<本机用户>\\\\x'; // local-path-ok:\n", 'utf8');
      const res = scanTree(tmp, WHITELIST, realIgnored);
      const problem = res.problems.find((p) => p.includes('没写够理由'));
      mutations.push({
        label: '③ 行内标记只写标记不写理由 ⇒ 必须判红',
        caught: Boolean(problem),
        detail: problem || `没报出来（问题 ${res.problems.length} 条）`,
      });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  // 变异④：把某个脚本里子进程调用的 windowsHide 去掉 ⇒ 第 ④ 族规则必须当场变红。
  {
    const tmp = copyManagedTree(ROOT);
    try {
      const target = path.join(tmp, 'scripts', 'verify-syntax.mjs');
      if (!fs.existsSync(target)) throw new Error('变异④找不到注入目标 scripts/verify-syntax.mjs');
      const before = fs.readFileSync(target, 'utf8');
      const patched = before.replace(/\s*windowsHide\s*:\s*true\s*,?/g, '');
      if (patched === before) throw new Error('变异④没找到 windowsHide 可以去掉');
      fs.writeFileSync(target, patched, 'utf8');
      const res = scanChildProcessCalls(tmp, realIgnored);
      const hit = res.findings.find((f) => f.file === 'scripts/verify-syntax.mjs');
      mutations.push({
        label: '④ 去掉某处子进程调用的 windowsHide ⇒ 必须判红',
        caught: Boolean(hit),
        detail: hit
          ? `报出来了：${hit.file}:${hit.line} [${hit.rule}]；本次扫 ${res.counts.calls} 处调用、没带 ${res.counts.missing} 处`
          : `没报出来（扫了 ${res.counts.calls} 处调用，没带 ${res.counts.missing} 处）—— 这条 lint 瞎了`,
      });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  console.log('');
  let allCaught = true;
  for (const m of mutations) {
    console.log(`  [${m.caught ? '过' : '不过'}] ${m.label}`);
    console.log(`         ${m.detail}`);
    if (!m.caught) allCaught = false;
  }
  console.log('');
  if (!allCaught) {
    console.log('结论：不过 —— 有变异没被抓住，这条 lint 已经瞎了。');
    process.exit(1);
  }
  console.log(`结论：通过 —— ${mutations.length} 处变异全部被抓住（每处都当场变红），这条 lint 不是摆设。`);
  process.exit(0);
}

/* =====================================================================
 * 跑
 * ===================================================================== */

const result = scanTree(ROOT, WHITELIST);
result.child = scanChildProcessCalls(ROOT);
report(result, ROOT);

check('仓里没有本机绝对路径/固定端口/用户名（未豁免命中 0 处）', result.findings.length === 0,
  result.findings.map((f) => `${f.file}:${f.line} [${f.rule}]`).join(' | '));
check('白名单自身合规（格式、没过期、豁免范围不过大）', result.problems.length === 0,
  result.problems.join(' | '));
check('子进程调用一律带 windowsHide: true（没带的 0 处）', result.child.findings.length === 0,
  result.child.findings.map((f) => `${f.file}:${f.line}`).join(' | '));
check('扫描面不是空的（真的扫了文件，不许空跑就绿）', result.counts.filesScanned > 0,
  `扫了 ${result.counts.filesScanned} 个文件`);

console.log('');
if (fails.length) {
  console.log('结论：不过 —— 仓里还有本机专属数据（见上面每一条）');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log(`结论：通过 —— 扫了 ${result.counts.filesScanned} 个文本文件，未豁免命中 0 处`
  + `（豁免 ${result.counts.exemptLines} 处，白名单 ${result.counts.whitelistEntries} 条）`);
process.exit(0);

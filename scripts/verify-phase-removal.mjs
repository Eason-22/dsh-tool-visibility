#!/usr/bin/env node
/**
 * verify-phase-removal —— 旧机制**一个不剩**（仓级扫描）+ 可见集只有三个来源
 *
 * 这条自检证明两件事：
 *
 * ① **旧机制一个不剩**：整仓（**运行时扫出来的**，不是写死的文件清单）里，
 *    再也搜不到「阶段门控」那套机制的任何痕迹（工具名、两个配置项、五个内核导出、
 *    以及那两个字的中文说法）。
 *    ★ 为什么从「只扫 lib/index.js」扩到**整仓**：旧机制的名字只要还留在**任何**
 *      一个文件里（文档、设计稿、脚本注释），下一个人就可能照着它改代码 ——
 *      只扫产品代码的那个文件，等于只扫了四分之一。
 *    ★ 白名单**按标记判断，不按行号**（行号会漂）：每一条都写明**为什么**放过。
 * ② **可见集只有三个来源**：① 勾选的包/工具 ② 手动常驻名单 ③ 本插件元工具
 *    —— 阶段那一项已经整个拿掉；统计常驻（decision.resident）也**不再**参与可见性。
 *
 * 背景（为什么第 ② 条这么重要）：
 *   旧的阶段门控把每个阶段的 allows **并进**可见集（visible = packageVisible ∪
 *   decision.resident ∪ phaseAllowed）。因为是**并集**，它不是「在统计收窄之上再多收一点」
 *   （那段注释与实现对不上），而是**把按插件包常驻的新方案收起来的工具又放出来** ——
 *   也就是说，阶段门控一直在抵消新方案。删掉它之后，可见集只剩两个来源。
 *
 * 失败意味着什么：
 *   旧机制（或它的残留）又开始参与判定，新方案被抵消。
 *
 * ★ 为什么本文件的关键词是**拆开拼**的：
 *   本文件自己也在仓里（整仓扫描会扫到它），如果把关键词原样写出来，
 *   它自己就会被那条 grep 命中，于是「搜不到任何痕迹」这句话永远为假。
 *   拆开拼 ⇒ 本文件不含任何完整关键词。
 *
 * 用法：
 *   node scripts/verify-phase-removal.mjs            # 正常跑
 *   node scripts/verify-phase-removal.mjs --mutate   # 变异注入（故意写回 ⇒ 必须红）
 *
 * 退出码：0 = 通过；1 = 有断言不过。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-phase-removal.mjs' });


const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(here, '..');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

/* =====================================================================
 * 一、禁用字样的**规则**（规则与执行分离；白名单每条写明理由）
 *
 * ★ 为什么规则写在脚本里而不是散在别处：这份规则**只此一份**，
 *   改规则的人只需要改这一处，执行它的还是这一条脚本 ⇒ 不会「规则改了、执行没跟上」。
 * ★ 规则里**不许**出现本机路径 / 本机装的插件名 / 固定条数 ——
 *   这个插件要发市场，别人装上必须照样成立（清单是**机制的名字**，与机器无关）。
 * ================================================================== */
const FORBIDDEN_RULES = [
  {
    id: 'old-phase-gate',
    why: '旧的「阶段门控」机制（那套逐段放开的可见性）必须一个不剩 —— 它的名字一出现，就有人会以为它还在参与判定。',
    // 关键词拆开拼：保证本文件不含任何完整关键词（否则它自己就会被命中）。
    words: [
      'tool_visibility' + '_phase',
      'phases' + 'Enabled',
      'DEFAULT_' + 'PHASES',
      'advance' + 'Phase',
      'match' + 'Exit',
      '分' + '诊',
    ],
    /**
     * 白名单：**按标记判断，不按行号**（行号会漂 ⇒ 写死行号 = 手修 = 会漏）。
     * 每条都要写**为什么**放过 —— 没有理由的白名单就是「后门」。
     */
    allow: [
      {
        file: 'docs/README.zh.md',
        marker: '已随代码删除',
        reason: '文档在**记述**旧机制已被删除（历史说明，不是产品代码，也不参与任何判定）',
      },
      {
        file: 'docs/方案定稿.md',
        marker: 'triage',
        reason: '方案定稿里的旧流程图（那份方案早已作废，文档留作决策留痕）',
      },
      {
        file: 'docs/settings-design.html',
        marker: 'tool_visibility_status',
        reason: '设计稿里的**示意**工具清单（HTML 原型稿，不是产品代码；发布包里也不参与运行）',
      },
      {
        file: 'docs/settings-design-final.html',
        marker: 'tool_visibility_status',
        reason: '同上：设计稿里的示意工具清单（原型稿，不是产品代码）',
      },
    ],
  },
];

/* =====================================================================
 * 二、扫描面（**运行时发现**，不写死文件清单）
 *
 * ★ 排除的目录是**通用**的（依赖 / 版本库 / 工作树 / 产物 / 团队运行期状态），与本机无关；
 *   任何机器上排除的都是同一类东西 ⇒ 换台机器结论一致。
 *   ★ `.agent-teams` 也在里面：那是**团队编排的运行期状态**（收件箱、账本），
 *     仓里的 .gitignore 已经写明「不是产品代码」；它会被别人在消息里提到旧机制的名字
 *     （讨论记录里本来就会出现那些词）—— 那不是产品代码里的残留。
 * ★ 二进制文件（头里有 NUL 字节）直接跳过：那是图片，不是文本规则能管的东西。
 * ================================================================== */
const SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.agent-teams', 'dist', 'build', 'coverage']);

/** 递归列出仓内所有**普通文件**（排除 skipDirs 下的）。 */
function collectFiles(dir, out = [], depth = 0, skipDirs = SCAN_SKIP_DIRS) {
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { collectFiles(full, out, depth + 1, skipDirs); continue; }
    if (!entry.isFile()) continue;
    out.push(full);
  }
  return out;
}

/** 是不是文本文件（头里有 NUL 字节 ⇒ 二进制，跳过）。 */
function readText(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

/**
 * 扫一遍：按规则找命中，并按白名单放过。
 *
 * @param {string[]} files 要扫的文件（绝对路径）
 * @param {object} [override] 变异用的替换表：{ 绝对路径 → 替换内容 }
 */
function scanForbidden(files, override = {}) {
  const hits = [];
  let scanned = 0;
  for (const file of files) {
    const text = Object.prototype.hasOwnProperty.call(override, file)
      ? override[file]
      : readText(file);
    if (text === null || text === undefined) continue;
    scanned += 1;
    const rel = path.relative(PLUGIN, file).replace(/\\/g, '/');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const rule of FORBIDDEN_RULES) {
        for (const word of rule.words) {
          if (!line.includes(word)) continue;
          const allowed = rule.allow.find((entry) => entry.file === rel && line.includes(entry.marker));
          hits.push({
            rule: rule.id,
            word,
            rel,
            line: i + 1,
            text: line.trim().slice(0, 120),
            allowed: Boolean(allowed),
            reason: allowed ? allowed.reason : null,
          });
        }
      }
    });
  }
  return { hits, scanned };
}

/* =====================================================================
 * 三、可见集只展开三个来源（口径与 lib/index.js 的构造区一致）
 * ================================================================== */
const SRC = path.join(PLUGIN, 'lib', 'index.js');
const code = readText(SRC) ?? '';

// ── lib/index.js 里一个阶段字样都不剩 ─────────────────────────────────
//   （旧机制留下的注释 —— 比如「阶段门控只是再多收一点」——与参数都必须清干净。）
const indexPhaseHits = code.split(/\r?\n/)
  .map((line, i) => ({ line, no: i + 1 }))
  .filter(({ line }) => /phase/i.test(line))
  .map(({ no, line }) => `${no}: ${line.trim().slice(0, 70)}`);
check('lib/index.js 里没有任何阶段字样（旧的注释与参数都清干净了）',
  indexPhaseHits.length === 0, indexPhaseHits.slice(0, 5).join(' | '));

// ★★ 取数方法必须换（2026-12-04 task-105 之后）：
//   旧写法是「一行两个展开」—— new Set([...packageVisible, ...decision.resident])；
//   现在是「空 Set + 三个 for 循环」（lib/index.js 的 computeDenyList），
//   那一行里**一个展开项都没有** ⇒ 只看一行数展开项，恒为 0。
//   ⇒ 这里取**整块构造区**（从 const visible = new Set( 到 const deny = [ 之前）。
const ls = code.split(/\r?\n/);
const start = ls.findIndex((line) => /const visible = new Set\(/.test(line));
check('找得到可见集构造区', start >= 0, '没找到 `const visible = new Set(`');
let end = start;
for (let i = Math.max(start, 0); i < ls.length; i++) {
  if (/const deny = \[\]/.test(ls[i])) { end = i - 1; break; }
}
const block = ls.slice(Math.max(start, 0), end + 1).join('\n');

// ★ 三个来源（2026-12-04 task-105 之后的口径）：
//   ① packageVisible —— 勾选的包/工具（按插件包常驻）
//   ② manualResident —— 手动常驻名单（config.resident）
//   ③ protectNames   —— 本插件元工具
//   ★ decision.resident（统计常驻）**不再**参与可见性 —— 它混着统计，
//     同一份勾选会因调用次数不同而收出不同的名单。
const sources = ['packageVisible', 'manualResident', 'protectNames'].filter((name) => block.includes(name));
check('可见集恰好由三个来源填充', sources.length === 3, `实际来源：${sources.join(', ')}`);
check(
  '来源是 packageVisible（勾选的包/工具）/ manualResident（手动常驻名单）/ protectNames（本插件元工具）',
  sources.includes('packageVisible') && sources.includes('manualResident') && sources.includes('protectNames'),
  sources.join(', '),
);
check('decision.resident 不再参与可见集', !block.includes('decision.resident'), '构造区里仍然出现 decision.resident');

// ── computeDenyList 不再收阶段参数 ─────────────────────────────────────
const sigLine = code.split(/\r?\n/).find((line) => /function computeDenyList\(/.test(line)) ?? '';
check('找得到 computeDenyList 的定义', sigLine.length > 0, '没找到 function computeDenyList(');
check('computeDenyList 的签名里没有旧机制的参数', !/phase/i.test(sigLine), sigLine.trim());

/* =====================================================================
 * 四、仓级扫描（旧机制零痕迹）
 * ================================================================== */
const files = collectFiles(PLUGIN);
const { hits, scanned } = scanForbidden(files);
const notAllowed = hits.filter((hit) => !hit.allowed);
const usedAllow = hits.filter((hit) => hit.allowed);

console.log('── 扫描面（证据）──');
console.log(`仓内文件（排除 ${[...SCAN_SKIP_DIRS].join('、')} 与二进制）：${scanned} 个`);
console.log(`禁用字样规则：${FORBIDDEN_RULES.length} 条，关键词 ${FORBIDDEN_RULES.reduce((n, r) => n + r.words.length, 0)} 个`);
console.log(`命中 ${hits.length} 处，其中被白名单放过 ${usedAllow.length} 处，真正违规 ${notAllowed.length} 处`);
for (const hit of usedAllow) {
  console.log(`  [白名单·放过] ${hit.rel}:${hit.line} —— ${hit.word}（理由：${hit.reason}）`);
}
for (const hit of notAllowed) {
  console.log(`  [命中] ${hit.rel}:${hit.line} —— ${hit.word}：${hit.text}`);
}
check('整仓搜不到旧机制的任何痕迹（白名单放过的除外）', notAllowed.length === 0,
  notAllowed.slice(0, 10).map((h) => `${h.rel}:${h.line} ${h.word}`).join(' | '));

console.log('── 可见集构造区（证据）──');
console.log(block.trim());
console.log(`── 三个来源：${sources.join(' + ')} ──`);

/* =====================================================================
 * 五、变异注入（--mutate）：在**受管文件**里写回一个禁用字样 ⇒ 必须红
 *
 * ★ 受管文件是**运行时选的**（仓里 lib/ 下第一个文本文件）——
 *   写死文件名 = 换个机器/换个版本就失效。
 * ★ 注入只在**临时目录的副本**里做，真仓一个字都不写（跑完即删）。
 * ================================================================== */
if (process.argv.includes('--mutate')) {
  const managed = files
    .filter((file) => path.relative(PLUGIN, file).replace(/\\/g, '/').startsWith('lib/'))
    .sort();
  const target = managed[0];
  if (!target) {
    console.error('  [FAIL] 仓里找不到受管文件（lib/ 下一个都没有）—— 变异没法注入');
    process.exit(1);
  }
  const original = readText(target);
  if (original === null) {
    console.error('  [FAIL] 受管文件读不了（或是二进制）—— 变异没法注入');
    process.exit(1);
  }
  const word = FORBIDDEN_RULES[0].words[0];
  const tmp = path.join(
    process.env.TEMP?.trim() || process.env.TMP?.trim() || path.join(PLUGIN, '.tmp'),
    `dtv-phase-${process.pid}.mjs`,
  );
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, `${original}\n// ★ 变异注入：把旧机制的名字写回受管文件。\nconst injected = '${word}';\n`, 'utf8');
  const mutated = scanForbidden(files, { [target]: fs.readFileSync(tmp, 'utf8') });
  fs.rmSync(tmp, { force: true });
  const caught = mutated.hits.filter((hit) => !hit.allowed && hit.rel === path.relative(PLUGIN, target).replace(/\\/g, '/'));
  console.log('');
  console.log('── 变异注入（故意写回 ⇒ 必须红）──');
  console.log(`受管文件：${path.relative(PLUGIN, target).replace(/\\/g, '/')}（运行时选的）`);
  for (const hit of caught) {
    console.log(`  [FAIL] ${hit.rel}:${hit.line} —— ${hit.word}：${hit.text}`);
  }
  console.log(`变异被抓住：${caught.length > 0 ? '是' : '否'}`);
  if (!caught.length) {
    console.error('verify-phase-removal：变异没被抓住 —— 这条检查已经瞎了');
    process.exit(1);
  }

  /* ── M2（2026-12-13，t18）：嵌套工作树副本 ⇒ 扫描数量不得翻倍 ──
   *   机制：仓里会嵌一份**同一份代码**的副本（`.agents/worktrees/...`）。
   *   同一份代码不能被当成第二份 ⇒ 扫描面必须**排除** `.agents/`。
   *   ★ 怎么证明这条机制有牙（不是「 Exclusion 写了但没人验」）：
   *     ① 临时在 `.agents/` 下造一份副本（里面有禁用字样）——
   *        · 带排除 ⇒ 副本**不 scanned**、文件数不变（不得翻倍）；
   *        · 不带排除（把 `.agents` 从排除名单里拿掉）⇒ 副本**必须被扫到**（否则这条机制是摆设）。
   *   ★ 副本只在扫描期间存在，跑完即删（真仓一个字都不留）。
   */
  const dupRoot = path.join(PLUGIN, '.agents', `tmp-dup-${process.pid}`);
  const dupFile = path.join(dupRoot, 'lib', 'copied.js');
  const filesBefore = collectFiles(PLUGIN).length;
  try {
    fs.mkdirSync(path.dirname(dupFile), { recursive: true });
    fs.writeFileSync(dupFile, `// ★ 临时副本：同一份代码的第二次出现。\nconst injected = '${word}';\n`, 'utf8');
    const filesAfter = collectFiles(PLUGIN).length;
    const noAgentsSkip = new Set([...SCAN_SKIP_DIRS].filter((d) => d !== '.agents'));
    const filesWithout = collectFiles(PLUGIN, [], 0, noAgentsSkip);
    const hitsWithout = scanForbidden(filesWithout).hits.filter((hit) => hit.rel.startsWith('.agents/'));
    console.log('');
    console.log('── 变异注入 M2：在 .agents 下再造一份副本 ⇒ 扫描数量不得翻倍 ──');
    console.log(`副本就位：${path.relative(PLUGIN, dupRoot).replace(/\\/g, '/')}/lib/copied.js`);
    console.log(`  带排除：扫了 ${filesAfter} 个文件（造副本前 ${filesBefore} 个）⇒ 数量${filesAfter === filesBefore ? '没变（对）' : '变了（错！）'}`);
    console.log(`  不带排除：扫了 ${filesWithout.length} 个文件，副本里的禁用字样命中 ${hitsWithout.length} 处 ⇒ ${hitsWithout.length > 0 ? '抓到了（机制有牙）' : '没抓到（机制是摆设！）'}`);
    if (filesAfter !== filesBefore) {
      console.error('  [FAIL] 造了副本之后扫描数量变了 ⇒ 嵌套副本被当成第二份代码扫进来了');
      process.exit(1);
    }
    if (!hitsWithout.length) {
      console.error('  [FAIL] 把 .agents 从排除名单里拿掉也扫不到副本 ⇒ 这条排除规则没人验（机制是摆设）');
      process.exit(1);
    }
    console.log('结论：副本被排除（数量没翻倍）+ 排除规则确实有牙（拿掉它就抓得到）');
  } finally {
    fs.rmSync(dupRoot, { recursive: true, force: true });
  }
  console.log('结论：变异被抓住（真仓一个字没改）—— 这条检查确实在管这件事');
  process.exit(0);
}

if (fails.length) {
  console.error('verify-phase-removal（旧机制零痕迹 + 可见集三个来源）：失败');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-phase-removal（旧机制零痕迹 + 可见集三个来源）：${pass} 条断言全部通过。`);
process.exit(0);

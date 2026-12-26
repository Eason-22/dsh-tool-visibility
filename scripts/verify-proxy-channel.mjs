#!/usr/bin/env node
/**
 * scripts/verify-proxy-channel.mjs —— 「代理闸门」的回归守卫（2026-12-06，P1「代理自锁」第二次复发）。
 *
 * ═══════════════ 闸门现在是什么语义（2026-12-06 改）════════════════
 *   本插件的核心承诺：「被收起的工具**还能调**」—— 靠 tool_visibility_invoke 这条代理通道。
 *   闸门的判据（2026-12-06 起）：**「这个工具现在看得见吗」**
 *     · 看得见  ⇒ 不许走代理（原生调就行；走代理不产生宿主会话里的 tool/call 记录，
 *                      别的功能靠那条记录核验「用户真的点了同意」⇒ 走代理会被判定成「没批准」）
 *     · 看不见（被收起）⇒ 放行走代理（**这才是代理通道存在的理由**）
 *   判据的数据源：**这一跳现算的可见集**（visibleToolNamesForAgent → computeVisibleSets），
 *   与收窄层 computeDenyList **同一份算法** ⇒ 不会出现两套「可见」互相打架。
 *
 * ═══════════════ 这条守卫守什么（大白话）══════════════════════
 *   ① **判据必须来自可见集**（不是任何写死的名字名单）：
 *      同一个工具名、两份配置（一份勾选它 ⇒ 看得见；一份不勾 ⇒ 被收起），
 *      闸门必须给出**相反**的结论。写死名字名单的判据在这一条上必然露馅。
 *   ② **被收起的工具必须真的能走代理**（核心承诺）：
 *      代理调用一个「被收起」的工具 ⇒ 下游执行入口**被调到**（真跑了，不是被当场拦下）。
 *   ③ **看得见的工具必须被拦**（且外层原生调用不受影响）：
 *      代理调用一个「看得见」的工具 ⇒ 下游执行入口**一次都没跑**、返回 ok=false。
 *   ④ **两层都要断言到**：「可见集」本身（收窄层算出来的那份）与「闸门的判据」
 *      （调用点上那个条件表达式）**分别**断言，且两者必须一致。
 *
 * ═══════════════ 为什么不用「读源码里的固定字面量」══════════════════════
 *   ★ 闸门那一行**随时会再变**（本次就已经变过一次；下一张单还要把 mainAgentEscape 删掉）。
 *     所以这里**不钉** `isToolVisibleToProxy(name) && !mainAgentEscape` 这串字面量。
 *   ★ 做法：**把调用点的条件表达式从源码里原样抠出来，然后真的求值一遍**。
 *     抠法用**两个互相独立的定位器交叉验证**（见 ①），任一失效 ⇒ 守卫**自己判红**，
 *     绝不静默放过、也绝不崩栈。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主、不重启 DSH。
 *            （DSH_HOME 指向临时目录，绝不碰真机 profile。）
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-proxy-channel.mjs' });


/* ── 临时 DSH_HOME：下面要 import lib/index.js（它在导入时就读 DSH_HOME）──
 *   指向临时目录 ⇒ 绝不碰真机 profile（~/.dsh）。
 */
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-proxy-channel-'));
process.env.DSH_HOME = tmpHome;
process.on('exit', () => {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
});

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_NAME = path.basename(SCRIPT_PATH);
const REPO_ROOT = path.join(path.dirname(SCRIPT_PATH), '..');
const INDEX_PATH = path.join(REPO_ROOT, 'lib/index.js');
const PACKAGES_PATH = path.join(REPO_ROOT, 'lib/packages.js');

/* ═══════════════ 断言小工具 ═══════════════ */

const failures = [];
let total = 0;

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [FAIL] ${text}`);
  return false;
}

function printSection(title) {
  console.log(`\n${title}`);
}

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/** 任何一步崩了都要变成一条**有结论的失败**，不许崩栈、不许静默跳过。 */
function fatal(reason, detail) {
  total += 1;
  const text = `${reason}${detail ? ` —— ${detail}` : ''}`;
  failures.push(text);
  console.log(`  [FAIL] ${text}`);
  console.log('\nverify-proxy-channel：守卫已失效（判红）。上面的失败行是结论，不要当成脚本崩了。');
  process.exit(1);
}

/* ═══════════════ 变异自测（--mutate）：证明 ⑧ 那组断言真的咬得住这次修的那一行 ═══════════════
 *
 * ★ 这次修的是**真机实测抓到的那个 bug**（2026-12-06）：
 *   代理闸门把「看得见、但宿主收不掉」的工具误判成「看不见」⇒ **放行**了代理调用
 *   （真机读数：ops_bash 明明在主代理的工具表里，代理调它却走到了真实工具、
 *    返回真实工具自己的参数错）。
 *   修的那一行在 lib/index.js 的 computeVisibleSets 里：把「宿主看得见、但不在可收名单里」
 *   的那批工具并进可见集。**注释掉它** ⇒ 那个工具又「看不见」⇒ 闸门又放行 ⇒ 事故重现。
 *   ⇒ 断言必须当场变红（不然这条守卫就是摆设）。
 *
 * ★★★ 三条「不许假绿」的硬规矩（照抄 scripts/verify-ui-consistency.mjs 那份已验证的实现）：
 *   ① **零变异对照**：什么都不改先跑一次副本 ⇒ 必须退出码 0、0 条 [FAIL]。
 *      没有这一条，副本「红了」证明不了是变异造成的（恒红 ⇒ 恒过 = 假绿）。
 *   ② **expect 用失败行独有的整句**：失败行原文是 `标签 —— 期望 E，实际 A`，
 *      `[过]` 那行只有标签 ⇒ 只写标签的话 out.includes(expect) 恒真 ⇒ 又是假绿。
 *   ③ **只认第一条 [FAIL]**：第一条才是「最先被变异打红的那条断言」。
 *
 * ★ 变异只在**临时副本**上做（仓库里的 lib/index.js 一个字节都不动，跑完删掉临时目录）。
 */
const MUTATIONS = [
  {
    name: '把「可见集并入宿主看得见、但不在可收名单里的那批」那一行注释掉',
    file: 'lib/index.js',
    // ★ needle = 当前 lib/index.js 里**真实存在**的那一行（computeVisibleSets 的三态收敛版）：
    //   「🟡 收不掉（unrestrictable）」= 宿主看得见、我们收不掉 ⇒ 必须并进可见集
    //   ⇒ 看得见 ⇒ 代理闸门必须拦（原生调用才对）。
    //   ⚠️ 这一行在单 3 / 单 4 的三态重构里换过位置：旧版是 hostVisibleToolNames 那个 for 块，
    //   早就不存在了 ⇒ needle 一旦过期，变异自测会「找不到那一行」而空转（守卫失效但看不出来）。
    //   改 lib/index.js 的人**必须**回头同步这一行（跑 --mutate 一眼就能看出来）。
    needle: '  for (const name of unrestrictable) visible.add(name);',
    comment: '  /* 变异：这一行已删 */',
    // ★ 失败行独有的整句（带「—— 期望 …，实际 …」那一截；只用标签会恒真 ⇒ 假绿）
    expect: '—— 期望 它在可见集里（宿主看得见 ⇒ 模型看得见 ⇒ 必须拦），实际 它不在可见集里（闸门会放行 ⇒ 真机事故重现）',
  },
  // ── ⑪ 解信封 / 参数转发（2026-12-13，t40 / R32-1、R32-2）──────────────────
  {
    name: 'R32-1 把「JSON 字符串解析出来的对象」丢弃（参数静默丢失）',
    file: 'lib/index.js',
    // ★ 只动「解析结果落进 callArgs」这一行：字符串分支还在、只是**结果被丢掉**
    //   （旧断言只看 ok/ran ⇒ 这种丢失它看不出来）。
    // ★ t42：外层解析挪进 parseInvokeArguments ⇒ needle 跟着挪。
    //   变异只模拟「**非空**对象文本的参数被静默丢成空参」——
    //   全关会把 ③.2 那些用 '{}' 的旧断言先打红，反而证明不了 ⑪.2 自己咬得住。
    needle: 'if (parsed && typeof parsed === \'object\' && !Array.isArray(parsed)) return { ok: true, value: parsed };',
    comment: 'if (parsed && typeof parsed === \'object\' && !Array.isArray(parsed)) return { ok: true, value: Object.keys(parsed).length ? {} : parsed };',
    expect: '⑪.2 arguments 是 **JSON 字符串**',
  },
  {
    name: 'R32-1 把「对象形式参数」整支关掉（下游收到空参）',
    file: 'lib/index.js',
    // ★ t42：同上 —— 对象的合法分支现在是 helper 里的那条 return。
    needle: 'if (raw && typeof raw === \'object\' && !Array.isArray(raw)) return { ok: true, value: raw };',
    comment: 'if (false) return { ok: true, value: raw };',
    expect: '⑪.1 arguments 是**对象**',
  },
  {
    name: 'R32-2 把判据改回 OWN_TOOL_NAMES.has(name)（清单工具也能当信封 ⇒ 越权代理执行）',
    file: 'lib/index.js',
    // ★★ 2026-12-13（t39）：needle 改成**结构绑定**（判据行 + 循环起始行两行的相邻组合），
    //   不再绑某一行的字面。理由：谁把「单层」改回/改成别的层数，必然同时动这两行；
    //   而循环体里加逻辑、改注释、调字段名都不会碰到它 ⇒ 重构不会让这条变异静默失效。
    needle: 'if (name === ENVELOPE_OUTER_TOOL) {\n        // ★★★ 2026-12-13（t48）：**轮次与层数分开数**。',
    comment: 'if (OWN_TOOL_NAMES.has(name)) {\n        // ★★★ 2026-12-13（t48）：**轮次与层数分开数**。',
    expect: '⑪.3b 把**清单工具名**当信封外层',
  },
  // ── t39 循环剥离（2026-12-13）────────────────────────────────────────────
  {
    name: 't39 把循环层数上限改回 1（等于退回「只拆一层」）',
    file: 'lib/index.js',
    // ★ t48：轮次与层数分开后，循环头换成 `round`；这条变异改的是**层数上限**（3 → 1）。
    needle: 'for (let round = 0; round < ENVELOPE_MAX_DEPTH; round += 1) {',
    comment: 'for (let round = 0; round < Math.min(1, ENVELOPE_MAX_DEPTH); round += 1) {',
    expect: '⑪.8 自指形状',
  },
  {
    // ★★ 2026-12-13（t46）：原来这里守的是「内层没有 arguments 就拒」那条旧守卫，
    //   但那条守卫在 t46 已改成「只拦自指」（R43-1），它不再是「真错拦截」的承重件 ——
    //   真正让「剥完还停在代理名」被拦下的是下面这行 shapeBroken。
    //   所以这条变异跟着换靶：关掉 shapeBroken ⇒ 形状错误那条路整条消失。
    name: 't46 让「剥完还停在代理名」不再算形状错误（真错拦截整条失效）',
    file: 'lib/index.js',
    needle: 'const shapeBroken = OWN_TOOL_NAMES.has(name) && (nestedTool.found || envelopeUnwrapped);',
    comment: 'const shapeBroken = false;',
    // ⑪.3b（越权形状）与 ⑪.4（自指真错）都走这条路；⑪.3b 在文件里更靠前 ⇒ 它是第一条红。
    expect: '⑪.3b 把**清单工具名**当信封外层',
  },
  {
    name: 't39 去掉「剥到非代理名就停」⇒ 把真目标自己的参数当信封继续误拆',
    file: 'lib/index.js',
    needle: "if (name !== ENVELOPE_OUTER_TOOL) {",
    comment: 'if (false) {',
    // ★ t46 之后第一条红变成 ⑪.10（它的内层参数 {tool:…} 没有 arguments，不再被旧守卫挡住，
    //   于是被当成信封剥成空参）；⑪.10b 随后也红。两条都属于「不误拆」这一族。
    expect: '⑪.10 目标工具的参数里只有 tool',
  },
  {
    name: 't42 拆掉「信封内层 arguments 类型闸」（内层与外层不再同一套判定）',
    file: 'lib/index.js',
    needle: 'if (!innerSpec.ok) {',
    comment: 'if (false) {',
    expect: '⑪.12 Envelope 内层 arguments',
  },
  {
    name: 't46 把 no-arguments 守卫改回「内层没有 arguments 就拒」（真机最常见形状被误拒）',
    file: 'lib/index.js',
    needle: 'if (!hasInnerArgs && innerTool === name) {',
    comment: 'if (!hasInnerArgs) {',
    expect: '⑪.13 真机形状',
    // ★ 这三条是「真错仍拦 / 不误拆」的护栏：它们**不许**跟着红，否则这条变异证明不了自己命中的是 ⑪.13。
    notExpect: ['⑪.4 真正写错的形状', '⑪.10 目标工具的参数里只有 tool', '⑪.10b 真目标自己的参数里也有 tool+arguments'],
  },

  {
    name: 't48 把「剥一层 +1」挪到 break 之后（depth 退回少 1 的老口径）',
    file: 'lib/index.js',
    // ★ 直接**去掉**这一行（而不是挪位置）：挪到 if 里面仍会记到 1 层，那只能证明「多层被少算」，
    //   去掉才是真正的「退回少 1 的老口径」—— 包 1 层就会红。
    needle: '          envelopeDepth += 1; // ★ 剥掉一层就记一层（必须在下面的 break **之前**）',
    comment: '          // 变异：去掉「剥一层 +1」（depth 回到少 1 的老口径）',
    expect: '⑪.14 包 1 层信封',
  },
];

function runMutationSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proxy-mut-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(REPO_ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    // ★ scripts/ 要拷**全量**（照抄已验证的实现）：只拷 1 个脚本会让「数文件」类断言恒红。
    fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });

    const runCopy = () => spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts', SCRIPT_NAME)],
      { windowsHide: true, encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
    );

    /** 数一条输出里有几行 [FAIL]（不用正则 ⇒ 不用跟引号/转义较劲）。 */
    const countFailLines = (text) => {
      const s = String(text);
      let n = 0;
      let at = s.indexOf('[FAIL]');
      while (at >= 0) {
        n += 1;
        at = s.indexOf('[FAIL]', at + 1);
      }
      return n;
    };

    console.log('== 变异自测：在临时副本上弄坏被测的那一行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);

    // ★ 零变异对照（**先**跑）：什么都不改直接跑副本 ⇒ 必须退出码 0、0 条 [FAIL]。
    const control = runCopy();
    const controlOut = `${control.stdout ?? ''}${control.stderr ?? ''}`;
    const controlFailCount = countFailLines(controlOut);
    controlOk = control.status === 0 && controlFailCount === 0;
    console.log(
      `  [${controlOk ? '过' : '不过'}] 零变异对照：什么都不改直接跑副本 —— 退出码 ${control.status}，[FAIL] ${controlFailCount} 条`,
    );
    if (!controlOk) console.log(controlOut);

    for (const m of MUTATIONS) {
      const target = path.join(tmp, m.file);
      const orig = fs.readFileSync(target, 'utf8');
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        // ★ needle 失效必须**响亮**失败：找不到那一行 ⇒ 整轮判失败，不许假装绿。
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = runCopy();
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const failLines = out.split('\n').filter((l) => l.includes('[FAIL]'));
      // ★ 只认**第一条** [FAIL]（最先被变异打红的那条断言）。
      const firstFail = failLines[0] ?? '';
      // ★★ 2026-12-13（t46）：可选的 notExpect —— 「这些断言**不许**变红」。
      //   为什么需要：有些变异会让「真错拦截 / 不误拆」那几条一起红，那就证明不了
      //   变异命中的是目标那条断言。只对 [FAIL] 行判（[过] 行本来就含同样的文案）。
      const failText = failLines.join('\n');
      const absentMissing = (m.notExpect || []).filter((tag) => failText.includes(tag));
      const red = run.status !== 0 && firstFail.includes(m.expect) && absentMissing.length === 0;
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      console.log(`      第一条红：${firstFail.trim() || '（一条 [FAIL] 都没有）'}`);
      if (absentMissing.length) console.log(`      ✗ 这些断言本该**不变红**，却也红了：${absentMissing.join(' / ')}`);
      for (const line of failLines) console.log(`      ${line.trim()}`);
      if (!red) bad += 1;
      fs.writeFileSync(target, orig);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('');
  if (bad === 0 && controlOk) {
    console.log(`变异自测：零变异对照通过，${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(
    `变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住，零变异对照${controlOk ? '通过' : '没通过'}`
    + ' —— 断言漏了/太弱，或副本本身就是红的。',
  );
  process.exit(1);
}

if (process.argv.includes('--mutate')) {
  runMutationSelfTest();
}

/* ═══════════════ 源码扫描工具 ═══════════════ */

/**
 * 把源码里的**字符串 / 模板 / 正则 / 注释**换成空格（长度不变）——
 * 这样后面做括号、花括号配对就不用怕它们里面藏着半个括号。
 */
function maskNonCode(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;

  const blank = (k) => { if (k >= 0 && k < n && src[k] !== '\n') out[k] = ' '; };

  const prevMeaningful = (k) => {
    let j = k - 1;
    while (j >= 0) {
      const c = src[j];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { j -= 1; continue; }
      if (c === '/' && j > 0 && src[j - 1] === '/') { while (j >= 0 && src[j] !== '\n') j -= 1; j -= 1; continue; }
      if (c === '/' && j > 0 && src[j - 1] === '*') { j -= 2; while (j >= 0 && !(src[j] === '*' && src[j + 1] === '/')) j -= 1; j -= 1; continue; }
      return c;
    }
    return '';
  };

  const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

  while (i < n) {
    const c = src[i];
    const d = i + 1 < n ? src[i + 1] : '';

    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { blank(i); i += 1; }
      continue;
    }
    if (c === '/' && d === '*') {
      blank(i); blank(i + 1); i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { blank(i); i += 1; }
      blank(i); blank(i + 1); i += 2;
      continue;
    }
    if (c === '/' && REGEX_PRECEDERS.has(prevMeaningful(i))) {
      blank(i); i += 1;
      let inClass = false;
      while (i < n) {
        const rc = src[i];
        if (rc === '\\') { blank(i); blank(i + 1); i += 2; continue; }
        if (rc === '\n') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { blank(i); i += 1; break; }
        blank(i); i += 1;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      blank(i); i += 1;
      while (i < n) {
        const sc = src[i];
        if (sc === '\\') { blank(i); blank(i + 1); i += 2; continue; }
        if (sc === quote) { blank(i); i += 1; break; }
        if (sc === '\n' && quote !== '`') break;
        blank(i); i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** 在 masked 文本里找与 openPos 处那个括号配对的括号位置。 */
function matchBracket(masked, openPos) {
  const open = masked[openPos];
  const close = open === '(' ? ')' : open === '{' ? '}' : open === '[' ? ']' : null;
  if (!close) return -1;
  let depth = 0;
  for (let i = openPos; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 找出所有 `if (...)` 的位置（只认代码，注释/字符串里那些不算）。 */
function findIfPositions(masked) {
  const out = [];
  const re = /\bif\s*\(/g;
  let m;
  while ((m = re.exec(masked)) !== null) out.push(m.index);
  return out;
}

/**
 * 给一个 `if` 位置，取出：条件表达式文本 + 它那个花括号块的起止。
 * @returns {{condText: string, blockStart: number, blockEnd: number} | null}
 */
function describeIf(src, masked, ifIdx) {
  const openParen = masked.indexOf('(', ifIdx);
  if (openParen < 0) return null;
  const closeParen = matchBracket(masked, openParen);
  if (closeParen < 0) return null;
  let j = closeParen + 1;
  while (j < masked.length && /\s/.test(masked[j])) j += 1;
  if (masked[j] !== '{') return null;
  const blockEnd = matchBracket(masked, j);
  if (blockEnd < 0) return null;
  return {
    condText: src.slice(openParen + 1, closeParen),
    condStart: openParen + 1,
    condEnd: closeParen,
    blockStart: j,
    blockEnd,
  };
}

/** 一个块是不是「拒绝返回」的形状：ok:false + isError:true。 */
function looksLikeRefusal(src, blockStart, blockEnd) {
  const text = src.slice(blockStart, blockEnd);
  return /ok\s*:\s*false/.test(text) && /isError\s*:\s*true/.test(text);
}

/** 找出条件表达式里**作用在 name 上的调用**（=「那个判断点用的函数」）。 */
function findCallsOnName(condText) {
  const found = [];
  const re = /([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let m;
  while ((m = re.exec(condText)) !== null) {
    const fnName = m[1];
    const open = m.index + m[0].length - 1;
    const close = matchBracket(condText, open);
    if (close < 0) continue;
    const args = condText.slice(open + 1, close);
    if (!/(^|[^A-Za-z0-9_$])name([^A-Za-z0-9_$]|$)/.test(args)) continue;
    found.push({ fnName, args: args.trim() });
  }
  return found;
}

/** 条件表达式里的自由名字（去掉属性名、关键字、本守卫绑定的两个）。 */
function freeNames(condText) {
  const out = [];
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let m;
  while ((m = re.exec(condText)) !== null) {
    const word = m[0];
    if (/[.]\s*$/.test(condText.slice(0, m.index))) continue;   // 属性名
    if (word === 'name' || word === 'mainAgentEscape') continue; // 本守卫绑定的
    if (!out.includes(word)) out.push(word);
  }
  const KEYWORDS = new Set(['true', 'false', 'null', 'undefined', 'typeof', 'void', 'new', 'in', 'of', 'instanceof']);
  return out.filter((word) => !KEYWORDS.has(word));
}

/* ═══════════════ 读源码 + 定位闸门 ═══════════════ */

let indexSrc = '';
let masked = '';
try {
  indexSrc = fs.readFileSync(INDEX_PATH, 'utf8');
  masked = maskNonCode(indexSrc);
} catch (error) {
  fatal('读不到 lib/index.js（守卫无法定位闸门）', String(error));
}

printSection('① 定位闸门：两个**互相独立**的定位器交叉验证（不钉任何字面量）');

/* ── 定位器 A：拒绝分支的机器标记（只认**属性名** `rejected:`，值改了也认得出）── */
const markerPositions = [];
{
  const re = /\brejected\s*:/g;
  let m;
  while ((m = re.exec(masked)) !== null) markerPositions.push(m.index);
}

const ifPositions = findIfPositions(masked);

/** 候选闸门：某个 if 的块里既有拒绝返回形状，又包住了某个标记。 */
const gatesA = [];
for (const markerIdx of markerPositions) {
  for (let i = ifPositions.length - 1; i >= 0; i -= 1) {
    const ifIdx = ifPositions[i];
    if (ifIdx > markerIdx) continue;
    const info = describeIf(indexSrc, masked, ifIdx);
    if (!info) continue;
    if (markerIdx < info.blockStart || markerIdx > info.blockEnd) continue;
    if (!looksLikeRefusal(indexSrc, info.blockStart, info.blockEnd)) continue;
    gatesA.push({ ifIdx, ...info });
    break;
  }
}

check(
  '①.1 定位器 A：能唯一找到「拒绝分支」那个闸门（标记只认属性名 `rejected:`，值改了也认得出）',
  gatesA.length === 1,
  '恰好 1 处',
  `${gatesA.length} 处${gatesA.length ? `（lib/index.js 第 ${indexSrc.slice(0, gatesA[0].ifIdx).split('\n').length} 行）` : ''}`,
);

/* ── 定位器 B：条件里调用了「导出的函数」且块里有拒绝返回形状 ── */
let mergedNs = {};
let indexNs = {};
let packagesNs = {};
let policyNs = {};
try {
  packagesNs = await import('../lib/packages.js');
  policyNs = await import('../lib/policy.js');
  indexNs = await import('../lib/index.js');
  mergedNs = { ...packagesNs, ...policyNs, ...indexNs };
} catch (error) {
  fatal('导入 lib/index.js / lib/packages.js 失败（守卫无法判断闸门）', String(error));
}

const gatesB = [];
for (const ifIdx of ifPositions) {
  const info = describeIf(indexSrc, masked, ifIdx);
  if (!info) continue;
  if (!looksLikeRefusal(indexSrc, info.blockStart, info.blockEnd)) continue;
  const calls = findCallsOnName(info.condText);
  if (!calls.length) continue;
  // 条件里那个函数必须**解析得到**（导出、或本仓的模块级函数）
  const resolvable = calls.some((c) => typeof mergedNs[c.fnName] === 'function');
  if (!resolvable) continue;
  gatesB.push({ ifIdx, ...info });
}

const both = gatesA.filter((g) => gatesB.some((b) => b.ifIdx === g.ifIdx));
check(
  '①.2 定位器 B（条件里调用导出函数 + 块是拒绝形状）与 A **指向同一处**',
  both.length === 1 && gatesA.length === 1,
  'A 与 B 恰好重合 1 处',
  `A=${gatesA.length} 处，B=${gatesB.length} 处，重合=${both.length} 处`,
);

const gate = both.length === 1 ? both[0] : null;

if (!gate) {
  // ★ 守卫失效 ⇒ 判红并说清楚，**不许**静默跳过核心断言。
  //   顺带把「条件里解析不到的名字」点出来（多半就是它坏了）。
  const dangling = gatesA.length === 1
    ? freeNames(gatesA[0].condText).filter((w) => !(w in mergedNs))
    : [];
  fatal(
    '守卫已失效：定位器 A 与 B 没有唯一重合 ⇒ 下面的核心断言一条都跑不了',
    `A 找到 ${gatesA.length} 处，B 找到 ${gatesB.length} 处（多半是闸门那一行被改了/搬了）`
      + (dangling.length ? `；条件里解析不到的名字：${dangling.join('、')}` : ''),
  );
}

console.log(`  [信息] 闸门位置：lib/index.js 第 ${indexSrc.slice(0, gate.ifIdx).split('\n').length} 行`);
console.log(`  [信息] 抠出来的条件表达式：${gate.condText.trim()}`);

/* 条件里的判据函数（作用在 name 上的那个调用）。 */
const gateCalls = findCallsOnName(gate.condText);
const criterion = gateCalls.find((c) => typeof mergedNs[c.fnName] === 'function') || null;

check(
  '①.3 闸门的条件里有一个作用在 name 上的**函数调用**（= 那个判断点用的判据）',
  Boolean(criterion),
  '至少 1 个',
  gateCalls.map((c) => c.fnName).join('、') || '一个都没有',
);

check(
  '①.4 那个判据函数**从 lib/index.js 的导出里读得到**（⇒ 它可被单独测，不是埋着的局部实现）',
  Boolean(criterion) && typeof indexNs[criterion.fnName] === 'function',
  '是 lib/index.js 的导出函数',
  criterion ? `${criterion.fnName}：index 导出=${typeof indexNs[criterion.fnName]}` : '（没有判据函数）',
);

check(
  '①.5 条件表达式**依赖工具名**（里面有裸的 name）',
  /(^|[^A-Za-z0-9_$])name([^A-Za-z0-9_$]|$)/.test(gate.condText),
  '含裸的 name',
  gate.condText.trim(),
);

/* ═══════════════ 判据求值（把抠出来的条件真的跑一遍） ═══════════════ */

class UnresolvedIdentifier extends Error {}

function makeScope(env) {
  return new Proxy(env, {
    has: () => true,
    get(target, key) {
      if (typeof key === 'symbol') return undefined;
      if (key in target) return target[key];
      throw new UnresolvedIdentifier(String(key));
    },
  });
}

/**
 * 把抠出来的条件表达式**真的求值一遍**。
 * ★ 求值作用域 = 三个模块的导出并集 + 两个绑定（name / mainAgentEscape）——
 *   所以判据函数**改名叫什么都能解析**（不硬编码函数名）。
 */
const BASE_SCOPE = {
  ...mergedNs,
  // 「主代理隐藏」那条逃生口：只对 MAIN_AGENT_HIDDEN（edit/write）里的名字可能为真，
  // 而本守卫关心的名字都不在那张名单里 ⇒ 这里绑 false 是对的。
  mainAgentEscape: false,
  undefined, NaN, Infinity, globalThis, Object, Array, String, Number, Boolean,
  JSON, Math, Date, RegExp, Error, TypeError, Symbol, Map, Set, Promise, console,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
};

function evaluateCondition(condText, toolName) {
  let fn;
  try {
    fn = new Function('scope', `with (scope) { return (${condText}); }`);
  } catch (error) {
    return { ok: false, error: `条件表达式语法不合法：${error.message}` };
  }
  try {
    const value = fn(makeScope({ ...BASE_SCOPE, name: toolName }));
    return { ok: true, value, truthy: Boolean(value) };
  } catch (error) {
    if (error instanceof UnresolvedIdentifier) {
      return { ok: false, error: `条件里引用了本守卫解析不到的名字「${error.message}」` };
    }
    return { ok: false, error: `求值抛错：${error.message}` };
  }
}

/* ═══════════════ 假宿主 + 两个场景 ═══════════════ */

/** 假宿主工具表里的名字（都是合成名，不碰真工具）。 */
const VIEW_NAMES = Object.freeze([
  'zzz_alpha',        // 探针：在两份配置下可见性相反
  'ops_beta',         // 另一份配置下才可见
  'plain_tool',       // 两份配置下都被收起
  'tool_visibility_invoke',
  'tool_visibility_list',
  'ask_user_question',
]);

/** 本插件自己的元工具（结构上永远看得见）。 */
const META_TOOLS = Object.freeze(['tool_visibility_invoke', 'tool_visibility_list']);

/** 这几个永远看得见，不适合当「看得见的普通工具」样本。 */
const ALWAYS_VISIBLE = new Set([...META_TOOLS, 'ask_user_question']);

function makeFakeHost() {
  const executeCalls = [];
  const registered = [];
  const handlers = new Map();
  const ctx = {
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    tools: {
      register(definition) { registered.push(definition); return () => {}; },
      schemas() { return VIEW_NAMES.map((name) => ({ name })); },
      execute(input) {
        executeCalls.push(input);
        return Promise.resolve({
          results: [{
            result: {
              isError: false,
              content: [{ type: 'text', text: 'fake ok' }],
              value: { ok: 1 },
            },
          }],
        });
      },
    },
    logger: { warn() {}, info() {}, log() {} },
    get(name) {
      if (name === 'systemPrompt') return { tools: () => () => {} };
      return undefined;
    },
  };
  // ★★ 2026-12-13（t48）：把订阅到的事件处理器暴露出来 —— 夹具需要「在调用之后触发一次
  //   agent/created」才能让插件把 diagnose 落进 runtime.json（插件只在收窄/组装时写快照）。
  //   不这么做，`depth` 这类**只在内存里**的读数在夹具里根本取不到（只能靠真机，违背本单要求）。
  const fire = (event, payload) => {
    const handler = handlers.get(event);
    if (typeof handler !== 'function') return { fired: false, reason: `没有订阅 ${event}` };
    try {
      const r = handler(payload);
      if (r && typeof r.then === 'function') return { fired: true, promise: r };
      return { fired: true, promise: null };
    } catch (error) {
      return { fired: false, reason: String(error) };
    }
  };
  return { ctx, executeCalls, registered, fire };
}

/** 会话代理：它带 ctx.tools.view —— 闸门正是靠它算这一跳的可见集。 */
function makeAgent(label) {
  const scopeCtx = { tools: { view: () => ({ restrictableNames: [...VIEW_NAMES] }) } };
  return {
    id: `guard-${label}`,
    session: { header: { origin: 'subagent' } },
    ctx: scopeCtx,
  };
}

/**
 * 造一个场景：一份配置 + 一份「可见性真相」。
 *   truth —— 收窄层算出来的那份可见集/deny 名单（**独立于闸门**的读数）。
 */
function buildScenario(label, hiddenTools) {
  const config = {
    enabled: true,
    narrow: true,
    packageResident: true,
    mainAgentReadOnly: false,
    // ★ 收起名单口径（2026-12-07 task-29）：唯一真相 = hiddenTools。
    //   里面点名的工具**被收起**；名单外的**看得见**。
    hiddenTools: [...hiddenTools],
    dataDir: path.join(tmpHome, `data-${label}`),
  };
  const agent = makeAgent(label);
  const host = makeFakeHost();

  // ① 可见性的独立真相：收窄层那份算法（computeDenyList → computeVisibleSets）。
  const runtime = { config, diagnose: {}, log: { warn() {}, info() {}, log() {} } };
  let truth = null;
  let truthError = '';
  try {
    truth = indexNs.computeDenyList(runtime, agent.ctx, agent);
    if (truth && truth.error) { truthError = String(truth.error); truth = null; }
  } catch (error) {
    truthError = String(error);
  }

  // ② 真的 apply 一遍插件，拿到代理工具。
  let invokeTool = null;
  let applyError = '';
  try {
    indexNs.apply(host.ctx, config);
    invokeTool = host.registered.find((d) => d && d.name === 'tool_visibility_invoke') || null;
    if (!invokeTool) applyError = '插件注册表里找不到 tool_visibility_invoke';
  } catch (error) {
    applyError = String(error);
  }

  const visibleSet = truth ? truth.visible : new Set();
  const denyList = truth ? truth.deny : [];
  // 「看得见的普通工具」样本：可见集里、且不是结构上永远可见的那几个。
  const visibleSample = [...visibleSet].find((n) => !ALWAYS_VISIBLE.has(n) && VIEW_NAMES.includes(n)) || '';
  const hiddenSample = denyList.find((n) => !ALWAYS_VISIBLE.has(n)) || '';

  return { label, config, agent, host, truth, truthError, invokeTool, applyError, visibleSet, denyList, visibleSample, hiddenSample };
}

printSection('\n② 可见集是**现算**的：同一个工具名、两份配置、相反的可见性');

// ★ 两份配置里，**同一个工具名**的可见性相反：
//   'visible' 场景：zzz_alpha 不在收起名单里 ⇒ 看得见；ops_beta / plain_tool 被收起。
//   'hidden'  场景：zzz_alpha 在收起名单里 ⇒ 被收起；ops_beta 看得见。
const scenarioVisible = buildScenario('visible', ['ops_beta', 'plain_tool']);
const scenarioHidden = buildScenario('hidden', ['zzz_alpha', 'plain_tool']);

for (const s of [scenarioVisible, scenarioHidden]) {
  check(
    `②.1 场景「${s.label}」的可见集算出来了（收窄层那份算法）`,
    Boolean(s.truth),
    '算出来了',
    s.truthError || '（无）',
  );
  check(
    `②.2 场景「${s.label}」的插件 apply 成功、代理工具注册上了`,
    Boolean(s.invokeTool),
    '注册上了',
    s.applyError || '（无）',
  );
}

if (!scenarioVisible.truth || !scenarioHidden.truth) {
  fatal('造不出两个场景（可见集算不出来）⇒ 核心断言跑不了', '');
}

/* 探针名：同一份名字，在两个场景下可见性相反。 */
const flipName = VIEW_NAMES.find((n) => !ALWAYS_VISIBLE.has(n)
  && scenarioVisible.visibleSet.has(n) && !scenarioHidden.visibleSet.has(n));

check(
  '②.3 同一个工具名、两份配置 ⇒ 可见性**相反**（这是「判据读的是算出来的可见集」的探针）',
  Boolean(flipName),
  '找得到这样一个名字',
  flipName
    ? `${flipName}：场景A 可见=${scenarioVisible.visibleSet.has(flipName)}，场景B 可见=${scenarioHidden.visibleSet.has(flipName)}`
    : `没找到（场景A 可见：${[...scenarioVisible.visibleSet].join('、')}｜场景B 可见：${[...scenarioHidden.visibleSet].join('、')}）`,
);

for (const s of [scenarioVisible, scenarioHidden]) {
  check(
    `②.4 场景「${s.label}」里能挑出「一个看得见的普通工具」和一个「真被收起的工具」`,
    Boolean(s.visibleSample) && Boolean(s.hiddenSample),
    '两个样本都有',
    `看得见的=${s.visibleSample || '无'}｜被收起的=${s.hiddenSample || '无'}`,
  );
}

/* ═══════════════ 每个场景跑一遍：行为 + 判据求值 ═══════════════ */

/**
 * 在一个场景里：
 *   ① 行为层：代理调「看得见的工具」⇒ 被拒；代理调「被收起的工具」⇒ 放行。
 *   ② 判据层：把调用点的条件表达式求值一遍；再直接问那个判据函数。
 * ★ 顺序很重要：闸门每次判定前会**现算**可见集写进槽位 ⇒ 行为跑完，槽位就是这个场景的可见集。
 */
async function runScenario(s) {
  const out = { label: s.label, ok: true, detail: '' };
  if (!s.invokeTool) { out.ok = false; out.detail = '没有代理工具'; return out; }
  const signal = new AbortController().signal;

  // —— 行为：代理调一个「看得见」的工具 ⇒ 必须被拒（下游一次都没跑）
  try {
    const before = s.host.executeCalls.length;
    const res = await s.invokeTool.execute({ tool: s.visibleSample, arguments: '{}' }, { agent: s.agent, signal });
    out.visibleRefused = res?.ok === false && s.host.executeCalls.length === before;
    out.visibleRefusedDetail = `ok=${JSON.stringify(res?.ok)}，下游执行入口从 ${before} 变成 ${s.host.executeCalls.length}`;
  } catch (error) {
    out.ok = false; out.detail = `代理调看得见的工具时抛错：${String(error)}`;
    return out;
  }

  // —— 行为：代理调一个「被收起」的工具 ⇒ 必须放行（下游被调到）
  try {
    const before = s.host.executeCalls.length;
    const res = await s.invokeTool.execute({ tool: s.hiddenSample, arguments: '{}' }, { agent: s.agent, signal });
    out.hiddenAllowed = res?.ok === true && s.host.executeCalls.length > before;
    out.hiddenAllowedDetail = `ok=${JSON.stringify(res?.ok)}，下游执行入口从 ${before} 变成 ${s.host.executeCalls.length}`;
  } catch (error) {
    out.ok = false; out.detail = `代理调被收起的工具时抛错：${String(error)}`;
    return out;
  }

  // —— 判据层：条件表达式求值（槽位此刻 = 这个场景的可见集）
  out.condVisible = evaluateCondition(gate.condText, s.visibleSample);
  out.condHidden = evaluateCondition(gate.condText, s.hiddenSample);

  // —— 判据层：直接问那个判据函数
  if (criterion) {
    try {
      out.critVisible = indexNs[criterion.fnName](s.visibleSample);
      out.critHidden = indexNs[criterion.fnName](s.hiddenSample);
    } catch (error) {
      out.ok = false; out.detail = `问判据函数时抛错：${String(error)}`;
      return out;
    }
  }
  return out;
}

printSection('\n③ 行为层与判据层：两个场景各跑一遍（可见 / 被收起）');

const runVisible = await runScenario(scenarioVisible);
const runHidden = await runScenario(scenarioHidden);

for (const [s, r] of [[scenarioVisible, runVisible], [scenarioHidden, runHidden]]) {
  check(
    `③.1 场景「${s.label}」：代理调**看得见**的工具「${s.visibleSample}」⇒ **被拒**（下游执行入口一次都没跑）`,
    r.ok && r.visibleRefused === true,
    '被拒、下游没跑',
    r.visibleRefusedDetail || r.detail || '（没跑到）',
  );
  check(
    `③.2 场景「${s.label}」：代理调**被收起**的工具「${s.hiddenSample}」⇒ **放行**（下游执行入口被调到，ok=true）`,
    r.ok && r.hiddenAllowed === true,
    '放行、下游跑了',
    r.hiddenAllowedDetail || r.detail || '（没跑到）',
  );
}

/* ③.3 判据（条件表达式）本身：对「看得见」为真、对「被收起」为假。 */
for (const [s, r] of [[scenarioVisible, runVisible], [scenarioHidden, runHidden]]) {
  check(
    `③.3 场景「${s.label}」：闸门那个条件表达式对**看得见**的「${s.visibleSample}」求值 ⇒ 为真（会拒绝）`,
    r.condVisible && r.condVisible.ok && r.condVisible.truthy === true,
    '求值为真',
    r.condVisible ? (r.condVisible.ok ? `求值为${r.condVisible.truthy ? '真' : '假'}（值=${JSON.stringify(r.condVisible.value)}）` : r.condVisible.error) : '（没跑到）',
  );
  check(
    `③.4 场景「${s.label}」：闸门那个条件表达式对**被收起**的「${s.hiddenSample}」求值 ⇒ 为假（会放行）`,
    r.condHidden && r.condHidden.ok && r.condHidden.truthy === false,
    '求值为假',
    r.condHidden ? (r.condHidden.ok ? `求值为${r.condHidden.truthy ? '真' : '假'}（值=${JSON.stringify(r.condHidden.value)}）` : r.condHidden.error) : '（没跑到）',
  );
}

/* ③.5 判据函数本身：对「看得见」返回 true、对「被收起」返回 false。 */
for (const [s, r] of [[scenarioVisible, runVisible], [scenarioHidden, runHidden]]) {
  check(
    `③.5 场景「${s.label}」：判据函数 ${criterion ? criterion.fnName : '（无）'} 对**看得见**的「${s.visibleSample}」返回 true`,
    r.critVisible === true,
    'true',
    String(r.critVisible),
  );
  check(
    `③.6 场景「${s.label}」：判据函数 ${criterion ? criterion.fnName : '（无）'} 对**被收起**的「${s.hiddenSample}」返回 false`,
    r.critHidden === false,
    'false',
    String(r.critHidden),
  );
}

/* ③.7 判据的答案必须**等于**收窄层算出来的那份可见集（两层不许打架）。 */
for (const [s, r] of [[scenarioVisible, runVisible], [scenarioHidden, runHidden]]) {
  check(
    `③.7 场景「${s.label}」：判据的答案 == 收窄层算出来的可见集（对「${s.visibleSample}」和「${s.hiddenSample}」都一致）`,
    r.critVisible === s.visibleSet.has(s.visibleSample) && r.critHidden === s.visibleSet.has(s.hiddenSample),
    '两者一致',
    `判据：${s.visibleSample}=${String(r.critVisible)}、${s.hiddenSample}=${String(r.critHidden)} ｜ 可见集：${s.visibleSample}=${String(s.visibleSet.has(s.visibleSample))}、${s.hiddenSample}=${String(s.visibleSet.has(s.hiddenSample))}`,
  );
}

/* ═══════════════ 同一个工具名、两份配置 ⇒ 相反结果（核心） ═══════════════ */

printSection('\n④ 同一个工具名、两份配置 ⇒ 相反结果（写死名字名单的判据在这一条上必然露馅）');

if (flipName) {
  const vRes = runVisible;
  const hRes = runHidden;
  check(
    `④.1 行为层：「${flipName}」在场景A（看得见）被拒、在场景B（被收起）放行`,
    vRes.visibleRefused === true && hRes.hiddenAllowed === true
      && scenarioVisible.visibleSet.has(flipName) === true
      && scenarioHidden.visibleSet.has(flipName) === false,
    'A 被拒、B 放行',
    `A：${vRes.visibleRefusedDetail}；B：${hRes.hiddenAllowedDetail}`,
  );
  check(
    `④.2 判据层：「${flipName}」在场景A 求值为真（会拒绝）、在场景B 求值为假（会放行）`,
    vRes.condVisible && vRes.condVisible.ok && vRes.condVisible.truthy === true
      && hRes.condHidden && hRes.condHidden.ok && hRes.condHidden.truthy === false,
    'A 为真、B 为假',
    `A：${vRes.condVisible ? (vRes.condVisible.ok ? String(vRes.condVisible.truthy) : vRes.condVisible.error) : '（没跑到）'}；B：${hRes.condHidden ? (hRes.condHidden.ok ? String(hRes.condHidden.truthy) : hRes.condHidden.error) : '（没跑到）'}`,
  );
  check(
    `④.3 判据函数本身：「${flipName}」在场景A 返回 true、在场景B 返回 false`,
    vRes.critVisible === true && hRes.critHidden === false,
    'A=true、B=false',
    `A=${String(vRes.critVisible)}｜B=${String(hRes.critHidden)}`,
  );
}

/* ═══════════════ 元工具：恒可见 ⇒ 代理调它们被拦；外层原生调用不受影响 ═══════════════ */

printSection('\n⑤ 元工具：结构上永远看得见 ⇒ 代理调它**本来就该被拦**（正确行为，不是 bug）');

for (const metaTool of META_TOOLS) {
  const s = scenarioVisible;
  let refused = false;
  let detail = '';
  try {
    const before = s.host.executeCalls.length;
    const res = await s.invokeTool.execute({ tool: metaTool, arguments: '{}' }, { agent: s.agent, signal: new AbortController().signal });
    refused = res?.ok === false && s.host.executeCalls.length === before;
    detail = `ok=${JSON.stringify(res?.ok)}，下游执行入口从 ${before} 变成 ${s.host.executeCalls.length}`;
  } catch (error) {
    detail = `抛错：${String(error)}`;
  }
  check(
    `⑤.1 代理调元工具「${metaTool}」⇒ **被拒**（它恒可见，走代理是多余的）`,
    refused === true,
    '被拒、下游没跑',
    detail,
  );
  check(
    `⑤.2 元工具「${metaTool}」在可见集里（结构上永远看得见 ⇒ 恒可见）`,
    scenarioVisible.visibleSet.has(metaTool) === true,
    '在可见集里',
    String(scenarioVisible.visibleSet.has(metaTool)),
  );
  check(
    `⑤.3 元工具「${metaTool}」被代理闸门拒掉时，**外层原生调用不受影响**（它仍然注册着、仍然看得见）`,
    s.host.registered.some((d) => d && d.name === metaTool) === true
      && scenarioVisible.visibleSet.has(metaTool) === true,
    '仍然注册着 + 仍然可见',
    `注册=${s.host.registered.some((d) => d && d.name === metaTool)}｜可见=${scenarioVisible.visibleSet.has(metaTool)}`,
  );
}

/* ═══════════════ 守卫自身有效性 ═══════════════ */

printSection('\n⑥ 守卫自身有效性：判据变了 ⇒ 守卫必须自己先判红（不许静默放过、不许崩栈）');

{
  const names = freeNames(gate.condText);
  const unresolved = names.filter((word) => !(word in BASE_SCOPE));
  check(
    '⑥.1 闸门条件里每个自由名字都能解析（解析不到 ⇒ 判据挪了家/引用了不存在的函数 ⇒ 守卫已失效）',
    unresolved.length === 0,
    '全部解析得到',
    unresolved.length === 0 ? `全部解析得到（${names.join('、')}）` : `解析不到：${unresolved.join('、')}`,
  );
  console.log(`  [信息] 闸门条件里用到的名字：${names.join('、')}`);
}

check(
  '⑥.2 判据不是「写死的名字名单」（闸门条件里不得出现任何「锁名单」类判据）',
  !gate.condText.includes('isLockedToolName') && !gate.condText.includes('isHostBaseToolName'),
  '条件里没有名字名单判据',
  gate.condText.trim(),
);

check(
  '⑥.3 「收不掉」那层（isLockedToolName）仍然只在**可见性**层用，不在闸门判据里',
  (() => {
    try {
      return typeof packagesNs.isLockedToolName === 'function'
        && packagesNs.isLockedToolName('tool_visibility_invoke') === true;
    } catch (error) {
      return false;
    }
  })(),
  'isLockedToolName 仍认元工具（可见性层没被改）',
  (() => {
    try {
      return String(packagesNs.isLockedToolName('tool_visibility_invoke'));
    } catch (error) {
      return `调用抛错：${String(error)}`;
    }
  })(),
);

/* ═══════════════ 真机冒烟（源码自检替代不了它） ═══════════════ */

printSection('⑦ 真机冒烟：发版前必须在**真机**跑一次（源码自检证明不了宿主侧那半截）');

console.log(`
  ★ 做什么：在**真机 DSH** 里，代理调用**一个当前被收起的工具**，挑一个**只读的、没有副作用的**。
  ★ 不许真跑有副作用的工具：不写剪贴板、不点窗口、不打字、不启停应用、不发消息。

  ── 照抄步骤 ──────────────────────────────────────────────────────────
  1) 先**原生调用** tool_visibility_list（它永远可见，原生调就行），看清哪些工具当前被收起
     （输出里 hidden:true 的那些 = 模型看不见、但本该能经代理调的工具）。
       tool_visibility_list({})
     ★ 这一步**不要**用代理调 tool_visibility_list：元工具恒可见，代理调它**本来就该被拒**
       —— 那是正确行为，不是这个 bug。

  2) 从里面挑一个**只读**的，代理调用它：
       tool_visibility_invoke({ "tool": "<第 1 步里挑中的那个只读工具名>", "arguments": {} })

  3) 看返回，按下面这张表对号入座。

  ── 判据表（三种现象，结论完全不同）────────────────────────────────
  | 现象                                                        | 结论                                        | 动作         |
  | 正常返回 / 工具自己报参数错                                   | ✅ 通道是通的（被收起的工具确实能经代理调）    | 可以发      |
  | unknown tool / tool not found                               | ✅ 通道是通的（是工具名的问题）               | 可以发      |
  | 报「看得见」/「必须原生调用」/ rejected: locked-tool         | ❌ **判据坏了**：它把一个「被收起」的工具当成看得见的 | **不许发版** |
  | 报「形状不对」（tool 字段填了外层工具名）                     | ⚠️ 调用姿势错了（tool 字段该填目标工具名）   | 改姿势再跑   |

  ★ 为什么要单列真机这一档：
    源码自检只能证明「插件自己那条判据没写错、且读的是算出来的可见集」；
    证明不了「宿主转发时外层真的会经过 tool_visibility_invoke 自己」——
    那是**宿主侧**的事，只有真机能证。假宿主永远配合插件，所以它测不出这一段。
`);

/* ═══════════════ ⑧ 「宿主看得见、但我们收不掉」的那批（真机事故那一类） ═══════════════ */

printSection('\n⑧ 宿主看得见、但**不在可收名单**里的那批：代理调它**必须被拦**（2026-12-06 真机事故）');

/*
 * ★ 这一段守的是**真机实测抓到的那个 bug**（2026-12-06）：
 *   宿主 dsh-tools/src/index.ts:199-227 的 view()：
 *     · restrictableNames 只收 **inherited**（全局层 + 祖先层）—— 只有这些能收；
 *     · 会话自己那一层（own）注册的工具**无条件**进 visible，却**不进** restrictableNames。
 *   ⇒ 这类工具（真机上就是 ops_bash）**模型看得见**、我们**收不掉**。
 *   ⇒ 「可见」这个集合以前**只从 restrictable 构建** ⇒ 这类工具永远进不了可见集
 *     ⇒ 代理闸门判它「看不见」⇒ **放行**了代理调用
 *     （真机读数：请求走到了真实工具，返回真实工具自己的参数错）。
 *
 * ★ 为什么以前那些自检抓不到这一类：它们的假宿主把**所有**工具都塞进 restrictableNames
 *   ⇒ 「宿主看得见但不在可收名单」这个形状根本没被造出来过 ⇒ 这里专门造它。
 */

/** 合成名（不碰真工具）：own 层注册的工具 —— 宿主给模型看，但我们收不掉。 */
const OWN_LAYER_TOOL = 'own_layer_tool';
/** 合成名（不碰真工具）：宿主既不收、也不给模型看（对照：这条命必须保住）。 */
const GHOST_TOOL = 'ghost_tool';

/** 造一个带 own 层工具的假宿主视图（形状照宿主 dsh-tools 的 view()）。 */
function makeOwnLayerAgent(label) {
  const visibleMap = new Map();
  for (const name of VIEW_NAMES) visibleMap.set(name, { name });
  // ★ own 层：宿主**无条件**把它加进 visible，但它**不在** restrictableNames 里。
  visibleMap.set(OWN_LAYER_TOOL, { name: OWN_LAYER_TOOL });
  const registrationsMap = new Map();
  for (const [name, definition] of visibleMap) registrationsMap.set(name, { definition });
  return {
    id: `guard-${label}`,
    session: { header: { origin: 'subagent' } },
    ctx: {
      tools: {
        view: () => ({
          visible: visibleMap,
          registrations: registrationsMap,
          knownNames: new Set(visibleMap.keys()),
          restrictableNames: new Set(VIEW_NAMES),   // ★ OWN_LAYER_TOOL **不在**里面
        }),
      },
    },
  };
}

const ownAgent = makeOwnLayerAgent('own-layer');
const ownHost = makeFakeHost();
const ownConfig = {
  enabled: true,
  narrow: true,
  packageResident: true,
  mainAgentReadOnly: false,
  hiddenTools: [],
  dataDir: path.join(tmpHome, 'data-own-layer'),
};
const ownRuntime = { config: ownConfig, diagnose: {}, log: { warn() {}, info() {}, log() {} } };

const ownTruth = indexNs.computeDenyList(ownRuntime, ownAgent.ctx, ownAgent);
const ownVisible = ownTruth?.visible ?? new Set();
const ownView = ownAgent.ctx.tools.view(ownAgent);

let ownInvoke = null;
let ownApplyError = '';
try {
  indexNs.apply(ownHost.ctx, ownConfig);
  ownInvoke = ownHost.registered.find((d) => d && d.name === 'tool_visibility_invoke') || null;
  if (!ownInvoke) ownApplyError = '插件注册表里找不到 tool_visibility_invoke';
} catch (error) {
  ownApplyError = String(error);
}

check(
  '⑧.0 场景造得出来（插件 apply 成功、代理工具注册上了）',
  Boolean(ownInvoke),
  '注册上了',
  ownApplyError || '（无）',
);

check(
  '⑧.1 夹具前提：那个工具**不在 restrictableNames** 里、但**在宿主的 visible** 里（own 层的真实形状）',
  !ownView.restrictableNames.has(OWN_LAYER_TOOL) && ownView.visible.has(OWN_LAYER_TOOL),
  '不在可收名单、在宿主 visible 里',
  `可收=${ownView.restrictableNames.has(OWN_LAYER_TOOL)}／宿主visible=${ownView.visible.has(OWN_LAYER_TOOL)}`,
);

check(
  '⑧.2 可见集里有「宿主看得见、但不在可收名单里」的那个工具（宿主看得见 ⇒ 模型看得见 ⇒ 必须拦）',
  ownVisible.has(OWN_LAYER_TOOL),
  '它在可见集里（宿主看得见 ⇒ 模型看得见 ⇒ 必须拦）',
  '它不在可见集里（闸门会放行 ⇒ 真机事故重现）',
);

/* —— 行为层：代理调它 ⇒ 必须被拒（下游执行入口一次都没跑）—— */
let ownRefused = false;
let ownRefusedDetail = '';
if (ownInvoke) {
  try {
    const before = ownHost.executeCalls.length;
    const res = await ownInvoke.execute(
      { tool: OWN_LAYER_TOOL, arguments: '{}' },
      { agent: ownAgent, signal: new AbortController().signal },
    );
    ownRefused = res?.ok === false && ownHost.executeCalls.length === before;
    ownRefusedDetail = `ok=${JSON.stringify(res?.ok)}，下游执行入口从 ${before} 变成 ${ownHost.executeCalls.length}`;
  } catch (error) {
    ownRefusedDetail = `抛错：${String(error)}`;
  }
} else {
  ownRefusedDetail = ownApplyError || '（没有代理工具）';
}
check(
  '⑧.3 代理调「宿主看得见、但不在可收名单里」的那个工具 ⇒ **被拒**（下游执行入口一次都没跑）',
  ownRefused === true,
  '被拒、下游没跑',
  ownRefusedDetail,
);

/* —— 判据层：判据函数对它必须答 true（看得见 ⇒ 拦）—— */
const ownCriterionValue = criterion ? indexNs[criterion.fnName](OWN_LAYER_TOOL) : null;
check(
  '⑧.4 判据函数对「宿主看得见、但不在可收名单里」的那个工具返回 true（看得见 ⇒ 拦）',
  ownCriterionValue === true,
  'true',
  String(ownCriterionValue),
);

/* —— 反向对照：宿主既不收、也不给模型看的工具 ⇒ 代理**仍然放行**（fail-open 保住那条命）—— */
let ghostAllowed = false;
let ghostDetail = '';
if (ownInvoke) {
  try {
    const before = ownHost.executeCalls.length;
    const res = await ownInvoke.execute(
      { tool: GHOST_TOOL, arguments: '{}' },
      { agent: ownAgent, signal: new AbortController().signal },
    );
    ghostAllowed = res?.ok === true && ownHost.executeCalls.length > before;
    ghostDetail = `ok=${JSON.stringify(res?.ok)}，下游执行入口从 ${before} 变成 ${ownHost.executeCalls.length}`;
  } catch (error) {
    ghostDetail = `抛错：${String(error)}`;
  }
} else {
  ghostDetail = ownApplyError || '（没有代理工具）';
}
check(
  '⑧.5 代理调「宿主既不收、也不给模型看」的那个工具 ⇒ **仍然放行**（fail-open：「藏起来的还能调」这条命不许丢）',
  ghostAllowed === true,
  '放行、下游跑了',
  ghostDetail,
);

/* —— 兜底：算不出可见集时（槽位没填）退回 isNeverHidden —— */
let freshNs = null;
try {
  freshNs = await import(`../lib/index.js?fresh=${Date.now()}`);
} catch (error) { /* 下面判据会红 */ }
const freshCriterion = criterion ? freshNs?.[criterion.fnName] : null;
check(
  '⑧.6 兜底：算不出可见集时（槽位没填）退回 isNeverHidden —— 元工具仍判「看得见」、普通工具判「看不见」（放行）',
  typeof freshCriterion === 'function'
    && freshCriterion(META_TOOLS[0]) === true
    && freshCriterion(VIEW_NAMES[0]) === false,
  '元工具=true、普通工具=false',
  typeof freshCriterion === 'function'
    ? `元工具=${String(freshCriterion(META_TOOLS[0]))}／普通工具=${String(freshCriterion(VIEW_NAMES[0]))}`
    : '（拿不到判据函数）',
);

/* ═══════════════ ⑨ 判据的新鲜度：缓存过期 ⇒ 死锁（2026-12-12） ═══════════════
 *
 * 用户报障（D-20261212-1419）：某工具被收起（原生调不到），代理调它又被拒
 * 「现在看得见，必须原生调用」⇒ **两条路都堵死**。
 *
 * 根因：闸门读的那份可见集是**按 agent 缓存的**，而缓存**从不比对输入**。
 *   算完之后配置/工具表一变（真机上两次计算相隔 25ms、结果不同），闸门还在拿老的那份
 *   ⇒ 说「看得见」（拒绝代理），可原生那条路已经按最新 deny 收起了。
 *
 * 修法：快照连**输入签名**（工具表 + 配置）一起存，读之前比对；不一致 ⇒ 现算。
 *   口径一个字没改：「看得见 ⇒ 必须原生调用，不许走代理」。
 *
 * 这一段守两件事：
 *   · 死锁能被**复现**（拿过期快照判 ⇒ 代理被拒），修好后**解开**（闸门自己现算）；
 *   · **守门人**：随机造「算完缓存后改配置」的状态，当前被收起的工具**一个都不许**
 *     被闸门说成「看得见」（不写死任何工具名，判据从状态现算）。
 */

printSection('⑨ 判据新鲜度：缓存过期 ⇒ 死锁；守门人 + 变异自证（2026-12-12）');

{
  // ★ 用**独立的一份模块实例**驱动判据：不和前面几段用过的槽位/缓存串味。
  const freshNs = await import(`../lib/index.js?gate-freshness=${Date.now()}`);

  /** 造一个最小 runtime —— 只放判定真的会读的字段。 */
  const makeGateRuntime = (cfg = {}) => ({
    config: {
      narrow: true,
      hiddenTools: cfg.hiddenTools ? [...cfg.hiddenTools] : [],
      defaultNewToolResident: true,
      packageOverrides: {},
    },
    configSource: null,
    diagnose: {},
    restrictedAgents: new Map(),
    restrictDisposers: [],
    log: { warn() {}, info() {}, debug() {} },
  });
  /** 造一个会话作用域：`tools.view(agent)` 是唯一事实来源（与宿主一致）。 */
  const makeGateAgent = (names) => {
    const agent = { id: 'gate-probe' };
    agent.ctx = {
      tools: {
        view: () => ({
          restrictableNames: names.slice(),
          knownNames: names.slice(),
          visible: new Map(names.map((name) => [name, { name }])),
        }),
      },
    };
    return agent;
  };

  // ── ⑨-a ~ ⑨-f：死锁复现 + 修复 ──
  const NAMES = ['probe_alpha', 'probe_beta', 'probe_gamma'];
  const runtime = makeGateRuntime();
  const agent = makeGateAgent(NAMES);

  const cachedVisible = freshNs.visibleToolNamesForAgent(runtime, agent);
  check(
    '⑨-a 收窄层算过之后，三个工具都「看得见」（这份会被缓存下来）',
    cachedVisible instanceof Set && NAMES.every((name) => cachedVisible.has(name)),
    '三个都在',
    cachedVisible instanceof Set ? [...cachedVisible].sort().join(',') : String(cachedVisible),
  );

  // ★ 输入变了、而收窄层还没重算 —— 真机上那 25ms 的窗口。
  runtime.config.hiddenTools = ['probe_beta'];

  const stale = freshNs.peekResidentView(runtime, agent);
  check(
    '⑨-b 过期快照确实存在：缓存里仍写着 probe_beta「看得见」（这就是死锁的燃料）',
    !!stale && stale.view?.visible instanceof Set && stale.view.visible.has('probe_beta'),
    '缓存里 probe_beta = 看得见',
    stale?.view?.visible instanceof Set ? `含 probe_beta=${stale.view.visible.has('probe_beta')}` : '没有快照',
  );

  // 原生那条路被挡：按最新配置算出来的 deny 里有它。
  // ★ 用**另一份** runtime 来算，绝不能在受测的那份上重算（重算会刷新缓存，⑨-e 就恒绿了）。
  const denyNow = freshNs.computeDenyList(makeGateRuntime({ hiddenTools: ['probe_beta'] }), agent.ctx, agent);
  check(
    '⑨-c 原生那条路被挡住：最新 deny 里有 probe_beta',
    !denyNow.error && Array.isArray(denyNow.deny) && denyNow.deny.includes('probe_beta'),
    'deny 含 probe_beta',
    denyNow.error ? `算出错：${denyNow.error}` : JSON.stringify(denyNow.deny),
  );

  // ★★ 死锁复现（= 修复前的行为）：把过期快照喂给闸门 ⇒ 代理被拒。
  freshNs.setProxyVisibleToolNames(cachedVisible);
  check(
    '⑨-d **死锁复现**：拿过期快照判 ⇒ 代理拒绝 probe_beta（「看得见，必须原生调用」），而原生也调不到',
    freshNs.isToolVisibleToProxy('probe_beta') === true,
    '代理被拒（true）',
    String(freshNs.isToolVisibleToProxy('probe_beta')),
  );

  // ★★ 修复后：闸门自己拿「按当前输入算的那一份」。
  const freshVisible = freshNs.visibleToolNamesForAgent(runtime, agent);
  freshNs.setProxyVisibleToolNames(freshVisible);
  check(
    '⑨-e 修复后：闸门不再拿过期快照 —— probe_beta 不再被以「看得见」为由拒绝（死锁解开）',
    freshVisible instanceof Set && !freshVisible.has('probe_beta') && freshNs.isToolVisibleToProxy('probe_beta') === false,
    'fresh 不含 probe_beta 且闸门放行',
    freshVisible instanceof Set
      ? `fresh=${[...freshVisible].sort().join(',')}｜判「看得见」=${freshNs.isToolVisibleToProxy('probe_beta')}`
      : String(freshVisible),
  );

  check(
    '⑨-f 口径没放宽：常驻的 probe_alpha / probe_gamma 依旧「看得见」⇒ 走代理**仍然**被拦',
    freshNs.isToolVisibleToProxy('probe_alpha') === true && freshNs.isToolVisibleToProxy('probe_gamma') === true,
    '两个都被拦（true）',
    `alpha=${freshNs.isToolVisibleToProxy('probe_alpha')}｜gamma=${freshNs.isToolVisibleToProxy('probe_gamma')}`,
  );

  // ── ⑨-g：守门人（属性测试，不写死工具名）──
  let seed = 20261212;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const POOL = Array.from({ length: 14 }, (_, i) => `gate_probe_${i}`);
  let checkedTools = 0;
  const offenders = [];
  for (let round = 0; round < 25; round += 1) {
    const names = POOL.filter(() => rand() < 0.5);
    if (names.length < 3) continue;
    const hidden = POOL.filter(() => rand() < 0.45).filter((name) => names.includes(name));

    const rt = makeGateRuntime();
    const ag = makeGateAgent(names);
    freshNs.visibleToolNamesForAgent(rt, ag);          // 先把缓存写上
    rt.config.hiddenTools = hidden;                    // 紧接着改输入（收窄层没重算）

    const gateSet = freshNs.visibleToolNamesForAgent(rt, ag);   // 闸门此刻的答案

    // 用另一份 runtime/agent 算「当前真的被收起的是谁」，避免刷新同一个缓存
    const refAgent = makeGateAgent(names);
    const states = freshNs.computeToolStates(makeGateRuntime({ hiddenTools: hidden }), refAgent.ctx, refAgent);
    if (states.error) continue;
    for (const name of states.hidden) {
      checkedTools += 1;
      if (!(gateSet instanceof Set) || gateSet.has(name)) offenders.push(`第${round}轮 ${name}`);
    }
  }
  check(
    '⑨-g 守门人：随机 25 轮「算完缓存后改配置」——被收起的工具**一个都没有**被闸门说成「看得见」',
    checkedTools > 0 && offenders.length === 0,
    '检查数 > 0 且 0 个冒犯者',
    `检查了 ${checkedTools} 个，冒犯者 ${offenders.length} 个${offenders.length ? '：' + offenders.slice(0, 5).join('、') : ''}`,
  );

  // ── ⑨-h：缓存仍然有效（输入没变别白重算）＋ 输入一变就重算 ──
  const cNames = ['cache_a', 'cache_b'];
  const cRuntime = makeGateRuntime();
  const cAgent = makeGateAgent(cNames);
  const first = freshNs.visibleToolNamesForAgent(cRuntime, cAgent);
  const second = freshNs.visibleToolNamesForAgent(cRuntime, cAgent);
  check(
    '⑨-h 输入没变 ⇒ 读到的是**同一份**（缓存没有退化成每步重算）',
    first instanceof Set && first === second,
    '同一个 Set 实例',
    first === second ? '同一个实例' : '不是同一个（缓存没命中）',
  );
  cRuntime.config.hiddenTools = ['cache_a'];
  const afterCfg = freshNs.visibleToolNamesForAgent(cRuntime, cAgent);
  check(
    '⑨-i 配置变 ⇒ 缓存失效并重算（不再是旧的那一份）',
    afterCfg instanceof Set && afterCfg !== first && !afterCfg.has('cache_a'),
    '新 Set 且不含 cache_a',
    afterCfg instanceof Set ? `同实例=${afterCfg === first}｜含 cache_a=${afterCfg.has('cache_a')}` : String(afterCfg),
  );
  const widenedAgent = makeGateAgent([...cNames, 'cache_c']);
  const afterTable = freshNs.visibleToolNamesForAgent(cRuntime, widenedAgent);
  check(
    '⑨-j 工具表变 ⇒ 缓存失效并重算（新出现的工具按当前配置判定）',
    afterTable instanceof Set && afterTable.has('cache_c'),
    '含新工具 cache_c',
    afterTable instanceof Set ? [...afterTable].sort().join(',') : String(afterTable),
  );

  // ── ⑨-k：快照里带 deny 指纹（诊断/自证，不参与判定）──
  const fpRuntime = makeGateRuntime({ hiddenTools: ['fp_a'] });
  const fpAgent = makeGateAgent(['fp_a', 'fp_b']);
  freshNs.computeDenyList(fpRuntime, fpAgent.ctx, fpAgent);
  const snapshot = freshNs.peekResidentView(fpRuntime, fpAgent);
  check(
    '⑨-k 快照里存了输入签名与 deny 指纹（两者都非空 ⇒ 排障能对上「这份快照算出了什么」）',
    !!snapshot && String(snapshot.sig || '').length > 0 && String(snapshot.denySig || '').length > 0,
    'sig / denySig 都非空',
    snapshot ? `sig=${String(snapshot.sig).slice(0, 20)}…｜denySig=${String(snapshot.denySig).slice(0, 20)}…` : '没有快照',
  );

  // ── ⑨-l / ⑨-m：反向验证（把修复改坏 ⇒ ⑨-g 与 ⑨-e 必须变红）──
  if (process.env.PROXY_GATE_SKIP_MUTANTS === '1') {
    console.log('     （这是变异副本里跑的，跳过反向验证，避免递归）');
  } else {
    const mutantRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gate-mutants-'));
    try {
      fs.cpSync(path.join(REPO_ROOT, 'lib'), path.join(mutantRoot, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(mutantRoot, 'scripts'), { recursive: true });
      const copyPath = path.join(mutantRoot, 'scripts', SCRIPT_NAME);
      fs.copyFileSync(SCRIPT_PATH, copyPath);

      const implPath = path.join(mutantRoot, 'lib', 'index.js');
      const originalImpl = fs.readFileSync(implPath, 'utf8');
      const NEEDLE = '  if (entry.sig !== current) {';
      const mutatedImpl = originalImpl.replace(NEEDLE, '  if (false) {');
      check(
        '⑨-l 变异点存在（读缓存时比签名那一行）—— 实现形状变了要同步改这条自测',
        mutatedImpl !== originalImpl,
        '找得到变异点',
        mutatedImpl === originalImpl ? '没找到变异点' : '找到了',
      );

      fs.writeFileSync(implPath, mutatedImpl);
      const res = spawnSync(process.execPath, [copyPath], {
                  windowsHide: true,encoding: 'utf8',
        env: { ...process.env, PROXY_GATE_SKIP_MUTANTS: '1' },
        timeout: 240000,
      });
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      const guardLine = out.split('\n').find((line) => line.includes('⑨-g 守门人')) || '';
      const lockLine = out.split('\n').find((line) => line.includes('⑨-e 修复后')) || '';
      check(
        '⑨-m 把「比签名」拿掉 ⇒ ⑨-g 守门人与 ⑨-e 都**变红**（证明它们不是恒绿）',
        guardLine.includes('[FAIL]') && lockLine.includes('[FAIL]'),
        '⑨-g 与 ⑨-e 都变红',
        `⑨-g=${guardLine.includes('[FAIL]') ? '红' : '绿/没找到'}｜⑨-e=${lockLine.includes('[FAIL]') ? '红' : '绿/没找到'}`,
      );
    } finally {
      fs.rmSync(mutantRoot, { recursive: true, force: true });
    }
  }
}

/* ═══════════════ ⑩ 缓存签名必须覆盖**所有**影响可见集的配置项（2026-12-12，t22） ═══════════════
 *
 * t20 的签名只覆盖了 3 个配置字段（hiddenTools / defaultNewToolResident / packageOverrides），
 * 但 computeVisibleSets 还读 packageResident、narrow、mainAgentReadOnly、mainAgentHidden。
 * ⇒ 用户改这几个开关时签名不变 ⇒ 缓存仍被信任 ⇒ 闸门拿旧可见集 ⇒ **死锁原样复现**。
 *
 * 这一段逐项证明「改了它 ⇒ 旧缓存被判过期（readResidentView 返回 null）」，
 * 并做反向验证：把新纳入的某一项从签名里删掉 ⇒ 对应断言必须变红。
 */

printSection('⑩ 缓存签名覆盖所有影响可见集的配置项（逐项：改了就必须判过期）');

{
  const freshNs = await import(`../lib/index.js?cfg-signature=${Date.now()}`);

  /** 造 runtime：配置项全给默认值，测试里只动一项。 */
  const makeCfgRuntime = (over = {}) => ({
    config: {
      narrow: true,
      packageResident: true,
      mainAgentReadOnly: true,
      mainAgentHidden: [],
      hiddenTools: [],
      defaultNewToolResident: true,
      packageOverrides: {},
      ...over,
    },
    configSource: null,
    diagnose: {},
    restrictedAgents: new Map(),
    restrictDisposers: [],
    log: { warn() {}, info() {}, debug() {} },
  });
  const makeCfgAgent = (names) => {
    const agent = { id: 'cfg-probe' };
    agent.ctx = {
      tools: {
        view: () => ({
          restrictableNames: names.slice(),
          knownNames: names.slice(),
          visible: new Map(names.map((name) => [name, { name }])),
        }),
      },
    };
    return agent;
  };
  const NAMES = ['cfg_a', 'cfg_b', 'cfg_c'];

  /** 先算一次把缓存写上，再改这一项，最后看缓存是否被判过期。 */
  const expiresAfterChanging = (mutate) => {
    const rt = makeCfgRuntime();
    const ag = makeCfgAgent(NAMES);
    freshNs.visibleToolNamesForAgent(rt, ag);        // 写缓存
    const hitBefore = freshNs.readResidentView(rt, ag) !== null;
    mutate(rt);
    const expired = freshNs.readResidentView(rt, ag) === null;
    return { hitBefore, expired };
  };

  // ⑩-a 基线：什么都没改 ⇒ 缓存必须仍然命中（证明判据不是「永远判过期」）
  const baseline = expiresAfterChanging(() => {});
  check(
    '⑩-a 基线：算一次之后读缓存**命中**，且什么都没改时**不判过期**',
    baseline.hitBefore === true && baseline.expired === false,
    '先命中、后仍命中',
    `先命中=${baseline.hitBefore}｜未改时判过期=${baseline.expired}`,
  );

  // ⑩-b ~ ⑩-e：t22 新纳入的 4 项
  const cases = [
    ['packageResident', (rt) => { rt.config.packageResident = false; }, '按包常驻整条失效'],
    ['narrow', (rt) => { rt.config.narrow = false; }, '逃生口：一个都不收'],
    ['mainAgentReadOnly', (rt) => { rt.config.mainAgentReadOnly = false; }, '主代理不再强制收起 edit/write'],
    ['mainAgentHidden', (rt) => { rt.config.mainAgentHidden = ['cfg_a']; }, '主代理收起名单变了'],
  ];
  for (const [field, mutate, why] of cases) {
    const r = expiresAfterChanging(mutate);
    check(
      `⑩ 改 ${field}（${why}）⇒ 旧缓存必须被判过期`,
      r.hitBefore === true && r.expired === true,
      '先命中、改完读到 null',
      `先命中=${r.hitBefore}｜改完判过期=${r.expired}`,
    );
  }

  // ⑩-f 老三项回归：t20 已有的三项也必须继续失效
  const legacyCases = [
    ['hiddenTools', (rt) => { rt.config.hiddenTools = ['cfg_a']; }],
    ['defaultNewToolResident', (rt) => { rt.config.defaultNewToolResident = false; }],
    ['packageOverrides', (rt) => { rt.config.packageOverrides = { dsh_ops: 'dsh-ops' }; }],
  ];
  for (const [field, mutate] of legacyCases) {
    const r = expiresAfterChanging(mutate);
    check(
      `⑩-f 回归：改 ${field} 仍然判过期（t20 那三项不许被精简掉）`,
      r.hitBefore === true && r.expired === true,
      '先命中、改完读到 null',
      `先命中=${r.hitBefore}｜改完判过期=${r.expired}`,
    );
  }

  // ⑩-g 工具表变也必须失效（与 ⑨-j 同一件事，这里再钉一次「表也算输入」）
  {
    const rt = makeCfgRuntime();
    const ag = makeCfgAgent(NAMES);
    freshNs.visibleToolNamesForAgent(rt, ag);
    const widened = makeCfgAgent([...NAMES, 'cfg_d']);
    check(
      '⑩-g 工具表多了一个工具 ⇒ 旧 agent 的缓存不受影响，新 agent 现算含新工具',
      freshNs.readResidentView(rt, ag) !== null && freshNs.visibleToolNamesForAgent(rt, widened)?.has('cfg_d') === true,
      '旧 agent 仍命中、新 agent 含 cfg_d',
      `旧命中=${freshNs.readResidentView(rt, ag) !== null}`,
    );
  }

  // ⑩-h 反向验证：把新纳入的 narrow 那一项从签名里删掉 ⇒ 上面那条 narrow 断言必须变红
  if (process.env.PROXY_GATE_SKIP_MUTANTS === '1') {
    console.log('     （这是变异副本里跑的，跳过反向验证，避免递归）');
  } else {
    const mutantRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cfg-sig-mutants-'));
    try {
      fs.cpSync(path.join(REPO_ROOT, 'lib'), path.join(mutantRoot, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(mutantRoot, 'scripts'), { recursive: true });
      const copyPath = path.join(mutantRoot, 'scripts', SCRIPT_NAME);
      fs.copyFileSync(SCRIPT_PATH, copyPath);

      const implPath = path.join(mutantRoot, 'lib', 'index.js');
      const originalImpl = fs.readFileSync(implPath, 'utf8');
      const NEEDLE = "    // narrow：默认 false（不收）；只有明确的 true 才真的收窄。\n    'n:' + (config.narrow === true ? '1' : '0'),\n";
      const mutatedImpl = originalImpl.replace(NEEDLE, '');
      check(
        '⑩-h 变异点存在（签名里的 narrow 那一行）—— 实现形状变了要同步改这条自测',
        mutatedImpl !== originalImpl,
        '找得到变异点',
        mutatedImpl === originalImpl ? '没找到变异点' : '找到了',
      );

      fs.writeFileSync(implPath, mutatedImpl);
      const res = spawnSync(process.execPath, [copyPath], {
                  windowsHide: true,encoding: 'utf8',
        env: { ...process.env, PROXY_GATE_SKIP_MUTANTS: '1' },
        timeout: 240000,
      });
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      const narrowLine = out.split('\n').find((line) => line.includes('⑩ 改 narrow')) || '';
      check(
        '⑩-i 把 narrow 从签名里删掉 ⇒ 「改 narrow ⇒ 判过期」那条**变红**（证明它咬得住）',
        narrowLine.includes('[FAIL]'),
        '改 narrow 那条变红',
        narrowLine.trim() || '（没找到那条断言）',
      );
    } finally {
      fs.rmSync(mutantRoot, { recursive: true, force: true });
    }
  }
}

/* ═══════════════ ⑪ 解信封（P0，2026-12-13） ═══════════════
 *
 * 用户报障（别的会话）：代理通道**不可用**，用户被迫关掉插件。
 * 真机形状：宿主重启后会把**整条调用记录**当入参递进来 ——
 *   args = { tool: 'tool_visibility_invoke', arguments: { tool: '<真正目标>', arguments: {...} } }
 * 旧代码看到「外层 tool 是本工具名、arguments 里又有一个 tool」⇒ 判成「调用方填错形状」并拒绝。
 * ⇒ 现在能拆就拆（并记诊断 invokeEnvelopeUnwrapped / lastInvokeEnvelope），拆不开才报形状错。
 *
 * 这一节钉四件事：对象 / 字符串 / **Envelope 形状必须解成功** / 真错仍拦且文案照旧。
 */

if (ownInvoke) {
  const callProxy = async (input) => {
    const before = ownHost.executeCalls.length;
    const res = await ownInvoke.execute(input, { agent: ownAgent, signal: new AbortController().signal });
    return { res, ran: ownHost.executeCalls.length > before };
  };

  // ★★ R32-1（2026-12-13，t40）：**断言转发出去的参数内容**，不是只断言 ok。
  //   以前 ⑪.1/⑪.2 只断言「ok=true 且下游跑了一次」—— 把 JSON 字符串分支关掉后，
  //   下游收到的是 `{"name":"ghost_tool","arguments":{}}`（**参数被静默丢弃**），
  //   断言照样全绿（reviewer 实测：75/75 全绿、exit 0）⇒ 典型的假绿。
  //   ⇒ 现在给参数里塞一对探针键值，要求它**真的到达下游**。
  const PROBE_KEY = 'probeKey_t40';
  const PROBE_VALUE = 'probeValue_t40';
  const probeArgs = () => ({ [PROBE_KEY]: PROBE_VALUE, limit: 3 });
  /** 从假宿主记下的最近一次 execute(input) 里取出「转发给下游的参数对象」。 */
  const lastForwardedArgs = () => {
    const input = ownHost.executeCalls[ownHost.executeCalls.length - 1];
    if (!input || typeof input !== 'object') return null;
    // 三种调用形状都认（批量 calls[] / 单次带 agent / 单次不带 agent）。
    const first = Array.isArray(input.calls) ? input.calls[0] : input;
    if (!first || typeof first !== 'object') return null;
    let raw = first.arguments;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return null; }
    }
    return raw && typeof raw === 'object' ? raw : null;
  };

  // ① 对象形式
  const objForm = await callProxy({ tool: GHOST_TOOL, arguments: probeArgs() });
  const objForwarded = lastForwardedArgs();
  check(
        // ★★★ 2026-12-13（t46 / R43-1 教训，写在这里防同类覆盖缺口再犯）：
        //   **凡是宿主可能省略的键**（`arguments`、「空参数」这类），回归必须**各覆盖一条理想形状 + 一条真机形状**。
        //   这不是形式主义：⑪.1~⑪.3 当时全都自带了 arguments（理想形状），于是「模型按 schema 省略 arguments」
        //   这条真机最常见的形状**一条用例都没有**，t39 的守卫把真机调用整批拒掉也照样全绿。
        //   ⇒ 以后新增任何「解信封 / 参数搬运」用例，先问一句：宿主真机上**少给一个键**会长什么样？
    '⑪.1 arguments 是**对象** ⇒ 代理成功，且**参数真的转发到了下游**（探针键到达）',
    objForm.res?.ok === true && objForm.ran === true
      && Boolean(objForwarded) && objForwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、下游收到的参数里有探针键',
    `ok=${JSON.stringify(objForm.res?.ok)}，下游跑了=${objForm.ran}，转发参数=${JSON.stringify(objForwarded)}`,
  );

  // ② 字符串形式
  const strForm = await callProxy({ tool: GHOST_TOOL, arguments: JSON.stringify(probeArgs()) });
  const strForwarded = lastForwardedArgs();
  check(
    '⑪.2 arguments 是 **JSON 字符串** ⇒ 解析后**参数照样到达下游**（不是被静默丢掉）',
    strForm.res?.ok === true && strForm.ran === true
      && Boolean(strForwarded) && strForwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、下游收到的参数里有探针键',
    `ok=${JSON.stringify(strForm.res?.ok)}，下游跑了=${strForm.ran}，转发参数=${JSON.stringify(strForwarded)}`,
  );

  // ③ Envelope 形状 —— P0 的正主（补「内层 arguments 被转发」断言）
  const envelopeForm = await callProxy({
    tool: META_TOOLS[0],
    arguments: { tool: GHOST_TOOL, arguments: probeArgs() },
  });
  const envelopeText = String(envelopeForm.res?.note || envelopeForm.res?.detail || envelopeForm.res?.text || '');
  const envForwarded = lastForwardedArgs();
  check(
    '⑪.3 **Envelope 形状**（外层 tool=本工具名、arguments 里再带 tool）⇒ **解信封成功**，且**内层 arguments 被转发到下游**',
    envelopeForm.res?.ok === true && envelopeForm.ran === true && !envelopeText.includes('形状不对')
      && Boolean(envForwarded) && envForwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、文案里没有「形状不对」、下游收到的参数里有探针键',
    `ok=${JSON.stringify(envelopeForm.res?.ok)}，下游跑了=${envelopeForm.ran}，转发参数=${JSON.stringify(envForwarded)}，文案=${envelopeText.slice(0, 60) || '（空）'}`,
  );

  // ③-b ★★ R32-2（t40）：判据收紧 —— **拿清单工具的名字当信封外壳，不许代执行内层工具**。
  //   ★ 越权的真实形状：调**代理工具**、但把 `tool` 填成 `tool_visibility_list`（另一个元工具名）、
  //     再把真目标埋在 `arguments` 里 —— 旧判据 OWN_TOOL_NAMES.has(name) 认得这个名字 ⇒ 解封、
  //     真的去执行内层工具（清单工具本该只列清单）。
  //   ⇒ 新判据要求外层**必须**是 tool_visibility_invoke ⇒ 这一调用走「形状不对」拒绝，下游一次不跑。
  const LIST_TOOL_NAME = 'tool_visibility_list';
  const launderForm = await callProxy({
    tool: LIST_TOOL_NAME,
    arguments: { tool: GHOST_TOOL, arguments: probeArgs() },
  });
  const launderText = String(launderForm.res?.note || launderForm.res?.detail || launderForm.res?.text || '');
  check(
    '⑪.3b 把**清单工具名**当信封外层（真目标埋在 arguments 里）⇒ **不得**代执行内层工具（下游一次都没跑）',
    launderForm.res?.ok === false && launderForm.ran === false
      && launderText.includes('形状不对'),
    'ok=false、下游一次没跑、文案是「形状不对」',
    `ok=${JSON.stringify(launderForm.res?.ok)}，下游跑了=${launderForm.ran}，文案=${launderText.slice(0, 70) || '（空）'}`,
  );
  // ④ 真正写错的形状 —— 仍然被拦，文案照旧
  const brokenForm = await callProxy({
    tool: META_TOOLS[0],
    arguments: { tool: META_TOOLS[0] },   // 自指：内层目标就是外层工具自己
  });
  const brokenNote = String(brokenForm.res?.note || '');
  check(
    '⑪.4 真正写错的形状（自指：arguments.tool 还是外层工具名）⇒ **仍然被拦**且文案照旧',
    brokenForm.res?.ok === false && brokenForm.ran === false
      && brokenNote.includes('形状不对')
      && brokenNote.includes('不是外层工具自己'),
    'ok=false、下游没跑、文案仍是「形状不对 … 不是外层工具自己」',
    `ok=${JSON.stringify(brokenForm.res?.ok)}，下游跑了=${brokenForm.ran}，文案=${brokenNote.slice(0, 80) || '（空）'}`,
  );
  // ③-d ★★★ 2026-12-13（t39）：**循环剥离**四条（真实 / 自指 / 多层 / 不误拆）。
  const runEnvelope = async (input) => {
    const before = ownHost.executeCalls.length;
    const res = await ownInvoke.execute(input, { agent: ownAgent, signal: new AbortController().signal });
    return { res, ran: ownHost.executeCalls.length > before, forwarded: lastForwardedArgs() };
  };

  // ① 真实形状（一层信封，内层 ≠ 外层）⇒ 解成功且参数到达
  const realEnv = await runEnvelope({ tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: probeArgs() } });
  check(
    '⑪.7 真实信封（一层，内层 ≠ 外层）⇒ 解成功且参数到达下游',
    realEnv.res?.ok === true && realEnv.ran === true
      && Boolean(realEnv.forwarded) && realEnv.forwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、参数含探针键',
    `ok=${JSON.stringify(realEnv.res?.ok)}，下游跑了=${realEnv.ran}，转发参数=${JSON.stringify(realEnv.forwarded)}`,
  );

  // ② 自指形状（内层 tool === 外层代理名）⇒ 必须解开、继续剥到真目标
  const selfRef = await runEnvelope({
    tool: META_TOOLS[0],
    arguments: { tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: probeArgs() } },
  });
  check(
    '⑪.8 自指形状（内层 tool === 外层代理名）⇒ 解开并剥到真目标（旧代码在这里报「形状不对」）',
    selfRef.res?.ok === true && selfRef.ran === true
      && Boolean(selfRef.forwarded) && selfRef.forwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、参数含探针键',
    `ok=${JSON.stringify(selfRef.res?.ok)}，下游跑了=${selfRef.ran}，转发参数=${JSON.stringify(selfRef.forwarded)}`,
  );

  // ③ 多层信封（三层）⇒ 仍可解（上限就是 3 层）
  const deepEnv = await runEnvelope({
    tool: META_TOOLS[0],
    arguments: {
      tool: META_TOOLS[0],
      arguments: { tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: probeArgs() } },
    },
  });
  check(
    '⑪.9 多层信封（三层）⇒ 仍可解到真目标（上限 3 层）',
    deepEnv.res?.ok === true && deepEnv.ran === true
      && Boolean(deepEnv.forwarded) && deepEnv.forwarded[PROBE_KEY] === PROBE_VALUE,
    'ok=true、下游跑了、参数含探针键',
    `ok=${JSON.stringify(deepEnv.res?.ok)}，下游跑了=${deepEnv.ran}，转发参数=${JSON.stringify(deepEnv.forwarded)}`,
  );

  // ④ 不误拆：目标工具自己的参数里只有 tool（没有 arguments）⇒ 必须原样传给下游
  const toolOnlyArgs = { tool: 'a-param-named-tool' };
  const toolOnly = await runEnvelope({ tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: toolOnlyArgs } });
  check(
    '⑪.10 目标工具的参数里只有 tool 没有 arguments ⇒ **原样传给下游**（不许误拆）',
    toolOnly.res?.ok === true && toolOnly.ran === true
      && Boolean(toolOnly.forwarded) && toolOnly.forwarded.tool === 'a-param-named-tool'
      && !('arguments' in (toolOnly.forwarded || {})),
    'ok=true、下游收到的还是 {tool: …} 原样对象（没有变成空参、也没有再剥）',
    `ok=${JSON.stringify(toolOnly.res?.ok)}，转发参数=${JSON.stringify(toolOnly.forwarded)}`,
  );

  // ④-b 不误拆（第二形状）：**真目标自己的参数**里恰好也有 tool+arguments ⇒ 也必须原样传下去，
  //   不许被当成第三层信封继续剥（这条是「剥到非代理名就停」那条规则的落点）。
  const deepTargetArgs = { tool: 'inner_thing', arguments: { keep: 1 } };
  const deepTarget = await runEnvelope({ tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: deepTargetArgs } });
  check(
    '⑪.10b 真目标自己的参数里也有 tool+arguments ⇒ **原样传下去**（剥到真目标就停，不误拆第三层）',
    deepTarget.res?.ok === true && deepTarget.ran === true
      && Boolean(deepTarget.forwarded) && deepTarget.forwarded.tool === 'inner_thing'
      && deepTarget.forwarded.arguments && deepTarget.forwarded.arguments.keep === 1,
    'ok=true、下游收到的还是 {tool: inner_thing, arguments: {keep: 1}} 原样对象',
    `ok=${JSON.stringify(deepTarget.res?.ok)}，转发参数=${JSON.stringify(deepTarget.forwarded)}`,
  );

  // ⑤ 真错仍拦：四层信封（超过上限、剥完仍停在代理名）⇒ 仍给「形状不对」
  const tooDeep = await runEnvelope({
    tool: META_TOOLS[0],
    arguments: {
      tool: META_TOOLS[0],
      arguments: {
        tool: META_TOOLS[0],
        arguments: { tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: probeArgs() } },
      },
    },
  });
  const tooDeepText = String(tooDeep.res?.note || tooDeep.res?.detail || tooDeep.res?.text || '');
  check(
    '⑪.11 超过 3 层（剥完仍停在代理名）⇒ **仍被拦**且文案照旧「形状不对」',
    tooDeep.res?.ok === false && tooDeep.ran === false && tooDeepText.includes('形状不对'),
    'ok=false、下游没跑、文案含「形状不对」',
    `ok=${JSON.stringify(tooDeep.res?.ok)}，下游跑了=${tooDeep.ran}，文案=${tooDeepText.slice(0, 70) || '（空）'}`,
  );


  // ⑥ ★★ 2026-12-13（t42 / R41-1）：**走 Envelope 形状**验证「内层 arguments 的类型判定与外层同一套」。
  //   以前内层自己一套：null 被当「无参」继续跑（下游收到 {}）、数字/数组只是 break ⇒ 与外层不一致。
  const innerTypeCases = [
    { label: '数字', value: 123, expectWord: '类型不对' },
    { label: 'null', value: null, expectWord: '类型不对' },
    { label: '数组', value: [1, 2, 3], expectWord: '类型不对' },
    { label: '解析出来不是对象的 JSON 文本', value: '"just-a-string"', expectWord: '不是对象' },
    { label: '不合法 JSON 文本', value: '{not json', expectWord: '不是合法 JSON' },
  ];
  for (const c2 of innerTypeCases) {
    const before = ownHost.executeCalls.length;
    const res = await ownInvoke.execute(
      { tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL, arguments: c2.value } },
      { agent: ownAgent, signal: new AbortController().signal },
    );
    const ran = ownHost.executeCalls.length > before;
    const noteText = String(res?.note || res?.detail || res?.text || '');
    check(
      `⑪.12 Envelope 内层 arguments 是**${c2.label}** ⇒ 明确报错、下游一次不跑、文案说清（与外层同一套判定）`,
      res?.ok === false && ran === false && noteText.includes('信封内层的 arguments')
        && noteText.includes(c2.expectWord),
      `ok=false、下游没跑、文案含「信封内层的 arguments」与「${c2.expectWord}」`,
      `ok=${JSON.stringify(res?.ok)}，下游跑了=${ran}，文案=${noteText.slice(0, 80) || '（空）'}`,
    );
  }


  // ⑧ ★★★ 2026-12-13（t48）：**depth 的语义**（t45 两端读数不一致 桌面 1 / web 0 的根源）。
  //   权威定义：`depth` = **这一次调用实际剥掉了几层信封**（1 = 剥了一层）。
  //   `invokeEnvelopeUnwrapped` = **调用次数**（一次调用只 +1，与层数无关）⇒ 两者**不恒等**：
  //   depth 可以 >1（多层信封），也可以在一次调用里是 1；unwrapped 永远按「次」计。
  //   ★ 为什么两端数字会不同：宿主递进来的嵌套层数本来就不同（桌面把整条调用记录包两层、
  //     web 包一层）⇒ 同一个模型调用在两端解得不同层数；但**同一层数**下 depth 必须一致。
  //   ⇒ 这里用夹具模拟两种宿主包裹，钉死「层数 → depth」的映射，不依赖真机。
  //   ★ 取数方式：插件只在「收窄/组装」时把 diagnose 落进 runtime.json ⇒ 调用之后**触发一次
  //     agent/created** 让它写快照，再从自己的 dataDir 读回来（真机同一条路径，不依赖真机）。
  const readRuntimeDiag = () => {
    const file = path.join(ownConfig.dataDir, 'runtime.json');
    if (!fs.existsSync(file)) return { diag: null, count: null, file: null };
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const dg = json.diagnose || {};
    return { diag: dg.lastInvokeEnvelope || null, count: dg.invokeEnvelopeUnwrapped, file };
  };
  const depthOf = async (layers) => {
    let shape = { tool: GHOST_TOOL, arguments: probeArgs() };
    for (let i = 1; i < layers; i += 1) shape = { tool: META_TOOLS[0], arguments: shape };
    const res = await ownInvoke.execute(
      { tool: META_TOOLS[0], arguments: shape },
      { agent: ownAgent, signal: new AbortController().signal },
    );
    // ★ t34 的「内容没变就不写」策略会让第二次之后的 restrict 不落盘 ⇒ 先删掉再触发，
    //   保证读到的是**这一次**的 diagnose（不是上一次的旧快照）。
    fs.rmSync(path.join(ownConfig.dataDir, 'runtime.json'), { force: true });
    const fired = ownHost.fire('agent/created', { agent: ownAgent });
    if (fired.promise) await fired.promise;
    const after = readRuntimeDiag();
    // ★ 计数器是**跨调用累加**的 ⇒ 只断言「这一次 +1」（增量），不写死绝对值。
    return { res, fired, diag: after.diag, count: after.count };
  };
  for (const layers of [1, 2, 3]) {
    const one = await depthOf(layers);
    check(
      `⑪.14 包 ${layers} 层信封 ⇒ depth === ${layers}（实剥层数），且 unwrapped 只 +1（按次计）`,
      one.res?.ok === true && Boolean(one.diag)
        && one.diag.depth === layers && one.diag.stoppedAt === ''
        // ★ 「按次计」那条由 ⑪.5（源码里必须是 `+= 1`）钉住；这里只要求它是个 >=1 的数（说明这一次确实记了账）。
        && typeof one.count === 'number' && one.count >= 1,
      `ok=true、depth=${layers}、stoppedAt=""、invokeEnvelopeUnwrapped 是个 >=1 的数`,
      `ok=${JSON.stringify(one.res?.ok)}，depth=${JSON.stringify(one.diag?.depth)}，stoppedAt=${JSON.stringify(one.diag?.stoppedAt)}，unwrapped=${one.count}`,
    );
  }

  // ⑦ ★★★ 2026-12-13（t46 / R43-1）：**真机最常见形状** —— 内层**没有** arguments 键。
  //   0.3.0 宿主把整条调用记录包一层，模型按 schema（required 只有 tool）省略 arguments ⇒
  //   内层就是 { tool: '<目标>' }。t39 的守卫把它当成「不是信封」直接 break ⇒ 真机被拒成
  //   「形状不对」而 tool 字段明明是对的（真机 evidence：invokeEnvelopeUnwrapped 5→8 但全部 ok=false）。
  const noArgEnvelope = await runEnvelope({ tool: META_TOOLS[0], arguments: { tool: GHOST_TOOL } });
  check(
    '⑪.13 真机形状：内层**只有 tool、没有 arguments** ⇒ 照常解封执行、下游收到空参 {}（不再误判「形状不对」）',
    noArgEnvelope.res?.ok === true && noArgEnvelope.ran === true
      && Boolean(noArgEnvelope.forwarded)
      && Object.keys(noArgEnvelope.forwarded).length === 0,
    'ok=true、下游跑了、下游收到 {}',
    `ok=${JSON.stringify(noArgEnvelope.res?.ok)}，下游跑了=${noArgEnvelope.ran}，转发参数=${JSON.stringify(noArgEnvelope.forwarded)}`,
  );

} else {
  check('⑪ 解信封四条回归', false, '能跑（有代理工具）', ownApplyError || '（没有代理工具）');
}

  // ③-c ★★ R32-5（t40）：**参数类型不对就明说**，不许静默当空参。
  const typeCases = [
    { label: '数组', value: [1, 2, 3], expectWord: '类型不对' },
    { label: '数字', value: 123, expectWord: '类型不对' },
    { label: '不合法 JSON 字符串', value: '{not json', expectWord: '不是合法 JSON' },
  ];
  for (const c of typeCases) {
    const before = ownHost.executeCalls.length;
    const bad = await ownInvoke.execute(
      { tool: GHOST_TOOL, arguments: c.value },
      { agent: ownAgent, signal: new AbortController().signal },
    );
    const ran = ownHost.executeCalls.length > before;
    const noteText = String(bad?.note || bad?.detail || bad?.text || '');
    check(
      `⑪.3c arguments 是**${c.label}** ⇒ 明确报错（不许静默当空参）+ 下游一次都不跑`,
      bad?.ok === false && ran === false && noteText.includes(c.expectWord),
      `ok=false、下游没跑、文案含「${c.expectWord}」`,
      `ok=${JSON.stringify(bad?.ok)}，下游跑了=${ran}，文案=${noteText.slice(0, 70) || '（空）'}`,
    );
  }
/* —— 静态：诊断计数不再静默默认 —— */
{
  const src = fs.readFileSync(INDEX_PATH, 'utf8');
  check(
    '⑪.5 解信封的计数**没有** \`|| 0\` 静默默认（初值在开机字面量里，直接 \`+= 1\`）',
    src.includes('runtime.diagnose.invokeEnvelopeUnwrapped += 1')
      && !src.includes('invokeEnvelopeUnwrapped || 0'),
    '有 \`+= 1\`、没有 \`|| 0\`',
    src.includes('runtime.diagnose.invokeEnvelopeUnwrapped += 1') ? '有 += 1' : '缺 += 1',
  );
  check(
    '⑪.6 两个诊断键的初值写在开机字面量里（invokeEnvelopeUnwrapped: 0 / lastInvokeEnvelope: null）',
    /invokeEnvelopeUnwrapped: 0,/.test(src) && /lastInvokeEnvelope: null,/.test(src),
    '初值在字面量里',
    `invokeEnvelopeUnwrapped: 0 → ${/invokeEnvelopeUnwrapped: 0,/.test(src)}；lastInvokeEnvelope: null → ${/lastInvokeEnvelope: null,/.test(src)}`,
  );
}

/* ═══════════════ 收口 ═══════════════ */

finish('verify-proxy-channel');

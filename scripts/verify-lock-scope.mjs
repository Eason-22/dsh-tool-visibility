#!/usr/bin/env node
/**
 * scripts/verify-lock-scope.mjs —— 「锁死范围」的自检（2026-12-05 task-36）。
 *
 * 这条验证证明什么（用户原话：只有本插件自己的 tool_visibility_* 才锁死不可取消，
 * 其它工具一律用户可取消）：
 *   ① **只有 tool_visibility_* 锁死**：
 *      - 本插件自己的元工具 isLockedTool === true；
 *      - 官方协作工具那 9 个 isLockedTool === false（**可以取消**）；
 *      - lib/packages.js 里那张写死的「工具名 → 包名」表**已经整个删掉**
 *        （归属只认真实证据；锁只剩 SELF_TOOL_NAME_PREFIX 一条路）。
 *   ② 那 9 个官方协作工具**默认常驻**（isResident === true）**但可取消**
 *      （用户存了别的名单 ⇒ 它们不再被强制常驻 ⇒ 取消了就不常驻）。
 *   ③ **不许按包加**：DEFAULT_RESIDENT_PACKAGES 里**没有** dsh-native-team-shell
 *      （按包加会把 agent_teams_* 与 native_team_* 一起拖成常驻 ＝ 改了常驻语义）。
 *   ④ agent_teams_* / native_team_* 的常驻状态**没被这次改动改变**：
 *      点名那 9 个官方工具**不会**把它们带进来。
 *
 * ★ 根因（已查实，不要重新怀疑）：
 *   2026-12-03 的提交 df6a85d 给这 9 个加了 alwaysResident: true。
 *   那个字段干的是**两件事**：① 始终常驻；② 在设置页里**锁死（取消不了）**。
 *   目标只是 ①（别让「改前常驻的」被收起来），实现手段顺手把 ② 也做了
 *   ⇒ 剥夺了用户取消它们的权利。
 *
 * ★ 为什么这里断言的是**行为**、不是「某一行代码长什么样」：
 *   锁的判定实现在 lib/settings-page.js 的 isLockedTool，常驻的判定实现在
 *   lib/packages.js 的 isResident —— 两条都是**真判定**，自检直接问它们。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-lock-scope.mjs' });


/* ── 临时 DSH_HOME：⑤ 要真的把插件 apply 一遍 ──────────────────────────
 *   ★ 为什么必须**先设再 import**：lib/index.js 在**导入时**就会读 DSH_HOME，
 *     而 ⑤ 的代理调用自检要真的 apply 一遍插件（它会往 <DSH_HOME>/storages 写）。
 *   ★ 指到临时目录 ⇒ 绝不碰真机 profile（~/.dsh）。
 */
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-lock-scope-'));
process.env.DSH_HOME = tmpHome;
process.on('exit', () => {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
});

/* 动态 import（让上面的 DSH_HOME 先生效）。 */
const {
  DEFAULT_RESIDENT_PACKAGES,
  DEFAULT_RESIDENT_TOOLS,
  SELF_TOOL_NAME_PREFIX,
  isResident,
  isLockedToolName,
  // ★ 代理拒绝口径（2026-12-06 P1「代理自锁」）：**只认显式名单**，不认 tool_visibility_ 前缀。
  isHostBaseToolName,
  // ★ 归属判定（写死的归属表删掉之后，归属只走真实证据 ⇒ 这两个是真判定）。
  packageOf,
  resolveOwner,
  setRuntimeOwnership,
} = await import('../lib/packages.js');
const { isLockedTool } = await import('../lib/settings-page.js');

/* ═══════════════ 名单（逐个列出来，不写「等等」） ═══════════════ */

/**
 * 官方协作工具那 9 个（df6a85d 之前是「默认勾选、可取消」，那次被错做成「锁死」）。
 * 归属包：dsh-native-team-shell。
 */
const OFFICIAL_TEAM_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'send_message',
  'wait_agent',
  'list_agents',
]);

/** 这 9 个的归属包（归属还得靠它 —— 锁死与否跟归属无关）。 */
const TEAM_SHELL_PACKAGE = 'dsh-native-team-shell';

/** 本插件自己的元工具（**唯一**该锁死的一类：收了就没有「把工具取回来」的通路）。 */
const SELF_TOOLS = Object.freeze([
  'tool_visibility_invoke',
  'tool_visibility_list',
  'tool_visibility_search',
  'tool_visibility_status',
]);

/**
 * 团队那两族（改前改后都应该是「非常驻」）：
 *   agent_teams_* → dsh-agent-teams；native_team_* → dsh-native-team-shell。
 */
const TEAM_FAMILY_TOOLS = Object.freeze([
  { name: 'agent_teams_status', owner: 'dsh-agent-teams' },
  { name: 'agent_teams_create_task', owner: 'dsh-agent-teams' },
  { name: 'agent_teams_send_message', owner: 'dsh-agent-teams' },
  { name: 'native_team_brief', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_ping', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_roles', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_resolve', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_dispatch', owner: TEAM_SHELL_PACKAGE },
]);

/**
 * 判定用的「工具全表」（ctx）。
 *
 * ★★ 为什么必须给（2026-12-07 收起名单口径，task-24/29）：
 *   判定的唯一真相是**收起名单 hiddenTools**（不在里面 = 常驻，在里面 = 收起）。
 *   ★ **没有「换算」这个概念了**：老配置那套读时换算已整段删除
 *     ⇒ 自检里一律**直接给一份 hiddenTools 名单**。
 *   ⇒ 工具全表仍要一起给（判定层算「整组常驻」时用得上）。
 */
const RESIDENT_UNIVERSE = Object.freeze([
  ...OFFICIAL_TEAM_TOOLS,
  ...TEAM_FAMILY_TOOLS.map((item) => item.name),
  ...SELF_TOOLS,
  'ask_user_question',
]);

/** 给一份配置补上判定用的 ctx（老配置 ⇒ 先换算成收起名单再判）。 */
const residentCfg = (cfg) => ({ ...cfg, toolNames: RESIDENT_UNIVERSE, runtime: null });

/* ═══════════════ 断言小工具：失败时必须点名是哪一条没过 ═══════════════ */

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

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════
 *
 * ★ 干什么：把 lib/index.js **复制**一份到临时目录 → 在副本里弄坏代理闸门那两行
 *   → 跑副本里那一份自检 → 断言它**当场变红**（退出码非 0 且那条断言真的红了）。
 *
 * ★ 为什么在**副本**上做：仓库里的 lib/index.js 是别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * ★★★ 三条「不许假绿」的硬规矩（照抄 scripts/verify-ui-consistency.mjs 那份已验证的实现）：
 *   ① **零变异对照**：什么都不改先跑一次副本 ⇒ 必须退出码 0、0 条 [FAIL]。
 *      没有这一条，副本「红了」证明不了是变异造成的（恒红 ⇒ 恒过 = 假绿）。
 *   ② **expect 用失败行独有的整句**：失败行原文是 `标签 —— 期望 E，实际 A`，
 *      `[过]` 那行只有标签 ⇒ 只写标签的话 expect 恒真 ⇒ 又是假绿。
 *   ③ **expect 必须落在真的失败行里**：这里查「失败行里**有**这一句」，
 *      而零变异对照必须是绿的（那条保证这句话在没变异时不会出现）。
 *
 * ★ 只挑**弄坏之后代码仍然合法**的那一行（改条件、不删整块），
 *   且改动里**不许出现被检查的那个标识符**（本仓踩过两次的坑：注释里写着关键词，
 *   自检里「文案必须含它」那条断言就会误判成「还在」⇒ 假绿）。
 */
const MUTATIONS = [
  {
    name: 'M1 代理闸门那条判据（把「看得见」那一层换成常量假）',
    needle: '      if (isToolVisibleToProxy(name)) {',
    replacement: '      if (false) {',
    // ★ expect 是**失败行独有的整句**（含「—— 期望」那一截 ⇒ 只有失败行有）。
    expect: '① 代理调用 ops_bash（**看得见**：勾了 ops_ 前缀）⇒ **当场被拦**（下游执行入口一次都没跑） —— 期望 执行入口调用次数不变（',
  },
  {
    name: 'M2 形状诊断那一行（先判形状、再谈可见性）',
    // ★ 2026-12-13（t46 / R43-1）：判据改成 `(nestedTool.found || envelopeUnwrapped)` ⇒ needle 同步。
    needle: '      const shapeBroken = OWN_TOOL_NAMES.has(name) && (nestedTool.found || envelopeUnwrapped);',
    replacement: '      const shapeBroken = false;',
    expect: '⑥ 形状诊断说清「真正的目标被埋在 arguments 里」 —— 期望 文案里含',
  },
  {
    // ★★★ 2026-12-13（t46 / RC-2026-1213-07）：**这条变异是账本证据**。
    //   把 `envelopeUnwrapped` 从判据里去掉（退回只看 nestedTool.found）⇒
    //   「解过封、落点是元工具」那种真机事故形状就没人认了 ⇒ ⑥ 三条当场变红。
    //   它证明「代理不许用来调元工具」这条判据是**承重件**，不是摆设。
    name: 'M2b 把「解过封」从形状判据里去掉（RC-2026-1213-07）',
    needle: '      const shapeBroken = OWN_TOOL_NAMES.has(name) && (nestedTool.found || envelopeUnwrapped);',
    replacement: '      const shapeBroken = OWN_TOOL_NAMES.has(name) && nestedTool.found;',
    expect: '⑥ 形状诊断说清「真正的目标被埋在 arguments 里」 —— 期望 文案里含',
    // ★ 只许 ⑥ 那一族红：别的断言（① 代理闸门 / ⑦ 只读开关等）**不许**跟着红，
    //   否则证明不了这条变异命中的是形状判据（写法照抄 t46 给 verify-proxy-channel 扩的 notExpect）。
    notExpect: ['① 代理调用', '⑦ '],
  },
  {
    // ★★ 这条是「把代理闸门收敛成一条逻辑」那一步的**承重件**：
    //   「主代理隐藏」的那批名字（只读开关打开时）必须**同时**从「可见」集合里删掉。
    //   删掉它 ⇒ edit 留在「可见」里 ⇒ 闸门（按可见性判定）会拦 ⇒ 主代理代理调 edit 被拒
    //   ⇒ ⑦ 那条**行为级**断言当场变红（这正是「只钉字面量不够」要补的那条）。
    // ★ 注释文本里**绝对不许出现被检查的标识符**（否则自检会被自己判绿）——
    //   所以这里只写一句不含任何标识符的中文说明。
    name: 'M3 「从可见集合里删掉」那一行（主代理隐藏的那批名字必须同时从可见里删掉）',
    needle: '      visible.delete(name);',
    replacement: '      /* 变异：这一行已删 */',
    expect: '⑦ 主代理 + 只读开关打开 + edit 被勾成可见 ⇒ 代理调 edit ⇒ **仍然放行**（下游执行入口被调到、ok=true） —— 期望 ',
  },
  {
    // ★★ 2026-12-07（收起名单口径）：判定层的**判据那一行**。
    //   新实现的 isResident 只剩一句：「不在收起名单里 ⇒ 常驻」。
    //   把这一行改成恒真 ⇒ 所有工具都常驻 ⇒ ② 里「用户存了别的名单 ⇒ 那几个可取消」
    //   那批**行为级**断言当场变红（这正是「钉住判定改了会红」的那条）。
    name: 'M4 判定层那一行（不在收起名单里 ⇒ 常驻）',
    file: 'lib/packages.js',
    needle: '  return !sel.hiddenTools.has(name);',
    replacement: '  return true;',
    // ★ 2026-12-13（t46）：t35 把「存了别的名单」改成「写进收起名单」口径，断言文案变了 ⇒ expect 同步。
    //   （旧 expect 匹配不到任何失败行 ⇒ 这条变异一直「抓不住」，等于假阴性。）
    expect: '可取消（写进收起名单 ⇒ 不再常驻） —— 期望 isResident === false',
  },
  {
    // ★★ 读配置那一行（把存下来的收起名单读进判定）。
    //   改成「读进来就丢掉」⇒ 收起名单失效 ⇒ ④′ 里「收起名单里的工具不常驻」变红。
    name: 'M5 读收起名单那一行（把存下来的收起名单读进判定）',
    file: 'lib/packages.js',
    // ★ 2026-12-13（t46）：t35 改写后真实那一行是 `const hiddenTools = toToolNameSet(cfg ? cfg.hiddenTools : undefined);`
    //   （旧 needle 停留在更早的实现上 ⇒ 这条变异一直「找不到那一行」⇒ 假阴性）。
    needle: '  const hiddenTools = toToolNameSet(cfg ? cfg.hiddenTools : undefined);',
    replacement: '  const hiddenTools = new Set();',
    // ★ 2026-12-13（t46）：同上，断言文案随 t35 改写 ⇒ expect 同步到现行说法。
    expect: '可取消（写进收起名单 ⇒ 不再常驻） —— 期望 isResident === false',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里弄坏一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0，且**有一条失败行**正好是预期那条）。
 */
function runMutationSelfTest() {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-lock-scope-mut-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    // ★ scripts/ 要拷**全量**（不是只拷这一个脚本）：
    //   副本里只放 1 个脚本 ⇒ 「数文件」那类断言必然红 ⇒ 副本恒红 ⇒
    //   「抓住变异」这件事跟变异无关（恒红 ⇒ 恒过 = 假绿）。
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    // ★★ 2026-12-13（t46 / RC-2026-1213-07）：**locale/ 也得拷**。
    //   `lib/settings-page.js` 会 import `../locale/zh.json`；t35 把文案抽成 locale 文件之后，
    //   副本里没有这个目录 ⇒ 副本一启动就 ERR_MODULE_NOT_FOUND ⇒ **零变异对照恒红** ⇒
    //   整轮变异自测变成「恒不过」，一条都证明不了（响亮点：它确实报红了，不是假绿）。
    fs.cpSync(path.join(repo, 'locale'), path.join(tmp, 'locale'), { recursive: true });
    try {
      fs.cpSync(path.join(repo, 'package.json'), path.join(tmp, 'package.json'));
    } catch { /* 有没有都行（读版本号那步） */ }
    /** 每个待变异文件（相对副本根）的原文 —— ★ 逐个文件记，互不干扰。 */
    const originals = new Map();
    const originalOf = (rel) => {
      if (!originals.has(rel)) {
        originals.set(rel, fs.readFileSync(path.join(tmp, rel), 'utf8'));
      }
      return originals.get(rel);
    };
    /** 把碰过的文件全部还原成原文（每一轮变异**之前**都还原一次 ⇒ 前一处变异不会留给后一处）。 */
    const restoreAll = () => {
      for (const [rel, text] of originals) fs.writeFileSync(path.join(tmp, rel), text);
    };

    /** 跑副本里那一份自检（cwd 放在副本里 ⇒ 它数的是副本自带的那份 scripts/）。 */
    const runCopy = () => spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts', 'verify-lock-scope.mjs')],
      { windowsHide: true, encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
    );

    /** 挑出失败行（不用正则 ⇒ 不用跟引号/转义较劲）。 */
    const failLinesOf = (text) => String(text).split('\n').filter((l) => l.includes('[FAIL]'));

    console.log('== 变异自测：在临时副本上弄坏代理闸门那两行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);

    // ★ 零变异对照（**先**跑）：什么都不改直接跑副本 ⇒ 必须退出码 0、0 条 [FAIL]。
    const control = runCopy();
    const controlOut = `${control.stdout ?? ''}${control.stderr ?? ''}`;
    const controlFails = failLinesOf(controlOut);
    controlOk = control.status === 0 && controlFails.length === 0;
    console.log(`  [${controlOk ? '过' : '不过'}] 零变异对照：什么都不改直接跑副本 —— 退出码 ${control.status}，[FAIL] ${controlFails.length} 条`);
    if (!controlOk) console.log(controlOut);

    for (const m of MUTATIONS) {
      // ★ 每一处变异可以指定**改哪个文件**（默认 lib/index.js；收起名单那两处在 lib/packages.js）。
      const rel = m.file || 'lib/index.js';
      const orig = originalOf(rel);
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        // ★ needle 失效必须**响亮**失败：找不到那一行 ⇒ 整轮判失败，不许假装绿。
        console.log(`  [FAIL] ${m.name} —— 没找到要弄坏的那一行（${rel} 改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      restoreAll();
      fs.writeFileSync(
        path.join(tmp, rel),
        orig.slice(0, idx) + m.replacement + orig.slice(idx + m.needle.length),
      );
      const run = runCopy();
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const failLines = failLinesOf(out);
      // ★ 2026-12-13（t46）：可选的 notExpect —— 「这些断言**不许**变红」。
      //   为什么需要：有些变异会让一堆无关断言一起红，那就证明不了它命中的是目标那条。
      const failText = failLines.join('\n');
      const absentMissing = (m.notExpect || []).filter((tag) => failText.includes(tag));
      const red = run.status !== 0 && failLines.some((line) => line.includes(m.expect))
        && absentMissing.length === 0;
      if (absentMissing.length) {
        console.log(`      ✗ 这些断言本该**不变红**，却也红了：${absentMissing.join(' / ')}`);
      }
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 弄坏 ${rel} 那一行后，自检退出码 ${run.status}`);
      for (const line of failLines) console.log(`      ${line.trim()}`);
      if (!red) bad += 1;
    }
    restoreAll();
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
}function printSection(title) {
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

/* ═══════════════ ① 只有 tool_visibility_* 锁死 ═══════════════ */

printSection('① 锁死：只有本插件自己的 tool_visibility_*');

check(
  '锁死的那把钥匙还是 tool_visibility_ 前缀',
  SELF_TOOL_NAME_PREFIX === 'tool_visibility_',
  "'tool_visibility_'",
  JSON.stringify(SELF_TOOL_NAME_PREFIX),
);

for (const name of SELF_TOOLS) {
  check(
    `本插件元工具 ${name} 锁死（取消不了）`,
    isLockedTool(name, 'dsh-tool-visibility') === true,
    'locked === true',
    `locked === ${String(isLockedTool(name, 'dsh-tool-visibility'))}`,
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const locked = isLockedTool(name, TEAM_SHELL_PACKAGE);
  check(
    `官方协作工具 ${name} **不锁死**（用户能取消）`,
    locked === false,
    'locked === false',
    `locked === ${String(locked)}`,
  );
}

/* ★ 写死的「工具名 → 包名」表已经**整个删掉**（那是 df6a85d 时代的产物）。
 *   归属现在只认真实证据（运行时记账 / 磁盘缓存 / 扫源码 / 宿主自带包 / 宿主牌子）。
 *
 *   ★ 这条断言分三层，缺一层就可能假绿：
 *     ① 文件里**不再有**那个常量（表整个没了，不是「表还在但不用了」）；
 *     ② resolveOwner 的源码里**不再出现**那个包名的字面量（表没在别处复活）；
 *     ③ 行为层：那 9 个工具在没有运行时归属时**不再**被归到那个包（真判定的结果）。
 *
 *   ★ 为什么 ② 不能写成「整个文件不含 dsh-native-team-shell」：
 *     lib/packages.js 的 PACKAGE_INFO（**显示用的中文名表**）里仍然有
 *     'dsh-native-team-shell' 这一条 —— 那是**给人看的名字**，不是归属表
 *     （归属表是「工具名 → 包名」那一层），属于有意保留，两者不是一回事。
 */
const PACKAGES_SRC = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'packages.js'),
  'utf8',
);
const RESOLVE_OWNER_SRC = String(resolveOwner);

check(
  'lib/packages.js 里已经没有 HOST_BUILTIN_TOOLS 这个写死的归属表',
  !PACKAGES_SRC.includes('HOST_BUILTIN_TOOLS'),
  '文件里不含 HOST_BUILTIN_TOOLS',
  `文件里还有 ${PACKAGES_SRC.split('HOST_BUILTIN_TOOLS').length - 1} 处 HOST_BUILTIN_TOOLS`,
);

check(
  `resolveOwner 的源码里不再出现 ${TEAM_SHELL_PACKAGE} 这个字面量`,
  !RESOLVE_OWNER_SRC.includes(TEAM_SHELL_PACKAGE),
  `resolveOwner 源码里不含 ${TEAM_SHELL_PACKAGE}`,
  'resolveOwner 源码里出现了这个包名（写死的表复活了）',
);

/* ★ 行为层：没有运行时归属时，这 9 个工具**不得**再被归到那个包。 */
const NO_RUNTIME_OWNERSHIP = Object.freeze({
  degraded: false,
  tools: {},
  hostPackageTools: {},
  hostToolNames: [],
});

for (const name of OFFICIAL_TEAM_TOOLS) {
  const owner = packageOf(name, undefined, NO_RUNTIME_OWNERSHIP);
  check(
    `${name} 没有运行时归属时不再被归到 ${TEAM_SHELL_PACKAGE}（写死的表已删）`,
    owner !== TEAM_SHELL_PACKAGE,
    `owner !== ${TEAM_SHELL_PACKAGE}`,
    `owner = ${JSON.stringify(owner)}`,
  );
}

/* ═══════════════ ② 那 9 个：默认常驻，但可取消 ═══════════════ */

printSection('② 官方协作工具那 9 个：默认勾选（常驻），但用户能取消');

for (const name of OFFICIAL_TEAM_TOOLS) {
  check(
    `${name} 在 DEFAULT_RESIDENT_TOOLS 里（默认勾选，逐个点名）`,
    DEFAULT_RESIDENT_TOOLS.includes(name),
    '名单里有',
    '名单里没有',
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, residentCfg({}));
  check(
    `${name} 默认常驻（没存过勾选配置 ⇒ isResident 为 true）`,
    resident === true,
    'isResident === true',
    `isResident === ${String(resident)}`,
  );
}

// ★ 收起名单口径（2026-12-07 task-29）：判定的唯一真相是 hiddenTools。
//   「可取消」= **把它写进收起名单** ⇒ 它就不常驻；
//   「别的工具被收起」**不影响**它（判定只看工具名）。
for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, residentCfg({ hiddenTools: [name] }));
  check(
    `${name} 可取消（写进收起名单 ⇒ 不再常驻）`,
    resident === false,
    'isResident === false',
    `isResident === ${String(resident)}`,
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, residentCfg({ hiddenTools: ['ask_user_question'] }));
  check(
    `${name} 不在收起名单里时确实常驻（别的工具被收起不影响它）`,
    resident === true,
    'isResident === true',
    `isResident === ${String(resident)}`,
  );
}

/* ═══════════════ ③ 不许按包加 ═══════════════ */

printSection('③ 不许按包加（按包加会把团队那两族一起拖成常驻）');

check(
  `DEFAULT_RESIDENT_PACKAGES 里没有 ${TEAM_SHELL_PACKAGE}`,
  !DEFAULT_RESIDENT_PACKAGES.includes(TEAM_SHELL_PACKAGE),
  '不在这份名单里',
  DEFAULT_RESIDENT_PACKAGES.join(', '),
);

check(
  'DEFAULT_RESIDENT_PACKAGES 里没有 dsh-agent-teams',
  !DEFAULT_RESIDENT_PACKAGES.includes('dsh-agent-teams'),
  '不在这份名单里',
  DEFAULT_RESIDENT_PACKAGES.join(', '),
);

const packageLikeInTools = DEFAULT_RESIDENT_TOOLS.filter(
  (name) => name.startsWith('dsh-') || name.includes('.'),
);
check(
  'DEFAULT_RESIDENT_TOOLS 里没有包名（只放工具名）',
  packageLikeInTools.length === 0,
  '0 条',
  `${packageLikeInTools.length} 条（${packageLikeInTools.join(', ') || '无'}）`,
);

const teamFamilyInTools = DEFAULT_RESIDENT_TOOLS.filter(
  (name) => name.startsWith('agent_teams_') || name.startsWith('native_team_'),
);
check(
  'DEFAULT_RESIDENT_TOOLS 里没有 agent_teams_* / native_team_*',
  teamFamilyInTools.length === 0,
  '0 条',
  `${teamFamilyInTools.length} 条（${teamFamilyInTools.join(', ') || '无'}）`,
);

/* ═══════════════ ④ 团队那两族的常驻状态没被改 ═══════════════ */

printSection('④ agent_teams_* / native_team_*：常驻状态没被这次改动改变');

for (const { name, owner } of TEAM_FAMILY_TOOLS) {
  // ★ 收起名单里点名的是那 9 个官方工具 ⇒ 它们被收起；
  //   团队那两族**不在名单里** ⇒ 照常常驻（判定只看工具名，不跨类泄漏）。
  const resident = isResident(name, residentCfg({
    hiddenTools: [...OFFICIAL_TEAM_TOOLS],
  }));
  check(
    `${name} 不会因为「收起那 9 个官方工具」而被一起收起（判定只看工具名）`,
    resident === true,
    'isResident === true',
    `isResident === ${String(resident)}`,
  );
}

for (const { name, owner } of TEAM_FAMILY_TOOLS) {
  const locked = isLockedTool(name, owner);
  check(
    `${name} 不锁死`,
    locked === false,
    'locked === false',
    `locked === ${String(locked)}`,
  );
}

for (const { name } of TEAM_FAMILY_TOOLS) {
  check(
    `${name} 不在 DEFAULT_RESIDENT_TOOLS 里`,
    !DEFAULT_RESIDENT_TOOLS.includes(name),
    '名单里没有',
    '名单里没有',
  );
}

/* ═══════════════ ④′ 新口径：收起名单（hiddenTools）是唯一真相 ═══════════════
 *
 * ★ 口径（2026-12-07 task-24，用户拍板）：
 *   判定的唯一真相是**收起名单 hiddenTools**（不在里面 = 常驻）。
 *   · 键**不存在** ⇒ 等价于空名单 ⇒ 一个都不收起 ⇒ 全部常驻；
 *   · 键**存在且为空** ⇒ 用户明确「一个都不收起」⇒ 全部常驻；
 *   · 键**存在且非空** ⇒ 名单里的工具收起、名单外的常驻（老那两份名单不再参与判定）。
 *
 * ★ 前面几节验的是「换算出来的结果」；这一节把**唯一真相本身**钉住 ——
 *   没有它，判定层哪天改成「读老配置」或「忽略存下来的收起名单」，前面几节照样绿。
 */
printSection('④′ 新口径：收起名单（hiddenTools）是唯一真相');

const HIDDEN_PROBE = OFFICIAL_TEAM_TOOLS[0];
const hiddenCfg = (extra) => ({
  ...extra,
  toolNames: RESIDENT_UNIVERSE,
  runtime: null,
});

check(
  '收起名单（hiddenTools）里的工具不常驻',
  isResident(HIDDEN_PROBE, hiddenCfg({ hiddenTools: [HIDDEN_PROBE] })) === false,
  'isResident === false',
  `isResident === ${String(isResident(HIDDEN_PROBE, hiddenCfg({ hiddenTools: [HIDDEN_PROBE] })))}`,
);
check(
  '收起名单为空 ⇒ 全部常驻（用户明确「一个都不收起」）',
  isResident(HIDDEN_PROBE, hiddenCfg({ hiddenTools: [] })) === true,
  'isResident === true',
  `isResident === ${String(isResident(HIDDEN_PROBE, hiddenCfg({ hiddenTools: [] })))}`,
);
check(
  'hiddenTools 键存在 ⇒ 老那两份名单不再参与判定（唯一真相只有一个）',
  isResident(HIDDEN_PROBE, hiddenCfg({
    hiddenTools: [],
    residentTools: ['ask_user_question'],
    residentPackages: [],
  })) === true,
  'isResident === true',
  `isResident === ${String(isResident(HIDDEN_PROBE, hiddenCfg({
    hiddenTools: [],
    residentTools: ['ask_user_question'],
    residentPackages: [],
  })))}`,
);

/* ═══════════════ ⑤ 回退自检（2026-12-06 task-56）═══════════════════════
 *
 * ★ 背景：2026-12-05（task-52）曾加过一份「5 个受保护工具永不收起」的机制
 *   （edit / write / todo_write / ask_user_question / skill）——
 *   它把「保护」的优先级提到用户勾选名单之上，压住了用户的自主权。
 *   2026-12-06 用户拍板**回退**：「回退吧！这次不要再搞错了」⇒
 *   **锁只有 3 个**（tool_visibility_list / tool_visibility_invoke / ask_user_question），
 *   另外 4 个受保护工具（edit / write / todo_write / skill）**用户可以自由勾选收起**。
 *
 * ★ 这节证明四件事（一条不多一条不少）：
 *   ① 另外 4 个受保护工具**现在能被收起**（用户显式配的名单不含它们 ⇒ 不在可见集里）
 *   ② **锁的 3 个仍然收不掉**（同一份配置下它们仍在可见集里）
 *   ③ **代理调用锁名单里的工具 ⇒ 仍然拒绝**（下游工具一次都没跑）
 *   ④ 代理调用 `edit` / `write` ⇒ **不再被拒绝**（回归：它们现在可以正常收起）
 *
 * ★ 为什么 ① ② 走 computeDenyList、③④ 要真的 apply + 真的调一次 execute：
 *   「可见集计算」与「代理调用拒绝」是**两个判据**，各自会坏 ——
 *   只验一个就会出现「页面说锁着、代理却放行」这种两处各说各话（2026-12-05 那次事故的形状）。
 */

printSection('⑤ 回退自检：锁只有 3 个，另外 4 个受保护工具能被收起');

const { computeDenyList } = await import('../lib/index.js');
const { normalizeConfig } = await import('../lib/policy.js');

/** 固定归属夹具（结果不许随「本机装了什么」变）。 */
const REVERT_OWNERSHIP = {
  tools: {
    edit: '@deepseek-ai/dsh-tool-fs',
    write: '@deepseek-ai/dsh-tool-fs',
    todo_write: '@deepseek-ai/dsh-tool-todo',
    ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
    skill: 'dsh-host',
    ops_bash: 'dsh-ops',
    tool_visibility_list: 'dsh-tool-visibility',
    tool_visibility_invoke: 'dsh-tool-visibility',
  },
  hostPackageTools: {},
  hostToolNames: [],
};
setRuntimeOwnership(REVERT_OWNERSHIP);

const REVERT_TOOL_NAMES = Object.keys(REVERT_OWNERSHIP.tools);
/** 假会话作用域 ctx（宿主给的就是这个形状）。 */
const REVERT_SCOPE_CTX = {
  tools: { view: () => ({ restrictableNames: [...REVERT_TOOL_NAMES] }) },
};

/** 造一份假 runtime（形状照 lib/index.js，只填判定要用的字段）。 */
function makeRevertRuntime(config) {
  return {
    config: normalizeConfig({
      enabled: true,
      narrow: true,
      packageResident: true,
      // ★ 收起名单（唯一真相）：空 = 一个都不收起（= 全部常驻）。
      hiddenTools: [],
      packageOverrides: {},
      mainAgentReadOnly: false,
      mainAgentHidden: [],
      dataDir: path.join(tmpHome, 'data'),
      ...config,
    }, null),
    learned: null,
    diagnose: {},
    log: { warn() {}, info() {}, error() {} },
  };
}

/** 假代理：子代理（委派深度 1）—— 「主代理隐藏」那条语义对它不生效。 */
const REVERT_SUB_AGENT = {
  id: 'fa-sub',
  session: { header: { delegationDepth: 1, origin: 'subagent' } },
  // ★ 会话作用域的 ctx：代理闸门要靠它算「这一跳看得见哪些工具」
  //   （computeVisibleSets → agent.ctx.tools.view(agent)）。
  ctx: { tools: { view: () => ({ restrictableNames: [...REVERT_TOOL_NAMES] }) } },
};

/** 假代理：**主代理**（委派深度 0、不是子代理）—— 「主代理只读」那条语义对它生效。 */
const REVERT_MAIN_AGENT = {
  id: 'fa-main',
  session: { header: { delegationDepth: 0 } },
  ctx: { tools: { view: () => ({ restrictableNames: [...REVERT_TOOL_NAMES] }) } },
};

/** 受保护但**不锁**的那 4 个（回退后：用户可以自由勾选收起）。 */
const REVERTIBLE = Object.freeze(['edit', 'write', 'todo_write', 'skill']);
/** 锁住的 3 个（永远收不掉）。 */
const LOCKED_THREE = Object.freeze([
  'tool_visibility_list',
  'tool_visibility_invoke',
  'ask_user_question',
]);

/* ── ① ② 可见集：用户显式配的名单不含那 4 个 ⇒ 它们被收；锁的 3 个收不掉 ── */

// ★ 用户**显式**配了常驻名单（只勾 ops_ 前缀），**没有**勾那 4 个受保护工具。
//   默认配置（没存过勾选）⇒ 默认全开 ⇒ 什么都看得见 ⇒ 那条路证明不了任何事。
// ★ 用户**显式**把那 4 个受保护但不锁的工具写进了收起名单 ⇒ 它们被收起；
//   ops_bash 不在名单里 ⇒ 看得见（这份配置让「看得见的 ⇒ 拦 / 看不见的 ⇒ 放行」
//   两条能在同一个夹具里同时验）。
const REVERT_CFG = { hiddenTools: [...REVERTIBLE] };
const revertRuntime = makeRevertRuntime(REVERT_CFG);
const revertComputed = computeDenyList(revertRuntime, REVERT_SCOPE_CTX, REVERT_SUB_AGENT);
const revertDeny = Array.isArray(revertComputed.deny) ? revertComputed.deny : [];

const keptRevertible = REVERTIBLE.filter((name) => !revertDeny.includes(name));
check(
  `受保护但不锁的那 4 个（${REVERTIBLE.join('、')}）**能被收起**（显式收起名单=${REVERT_CFG.hiddenTools.join('、')} ⇒ 它们不在可见集里）`,
  keptRevertible.length === 0,
  '4 个都在 deny 名单里（= 已被收起）',
  `没被收的有 ${keptRevertible.length} 个：${keptRevertible.join('、') || '无'} ｜ deny=${JSON.stringify(revertDeny)}`,
);

const leakedLocked = LOCKED_THREE.filter((name) => revertDeny.includes(name));
check(
  `锁的 3 个（${LOCKED_THREE.join('、')}）**仍然收不掉**（同一份配置下都不在 deny 名单里）`,
  leakedLocked.length === 0,
  '3 个都不在 deny 名单里',
  `被收的有 ${leakedLocked.length} 个：${leakedLocked.join('、') || '无'} ｜ deny=${JSON.stringify(revertDeny)}`,
);

check(
  '锁的判定口径没被改（isLockedToolName 认这 3 个、不认那 4 个）',
  LOCKED_THREE.every((name) => isLockedToolName(name) === true)
    && REVERTIBLE.every((name) => isLockedToolName(name) === false),
  '3 个锁、4 个不锁',
  `锁=${LOCKED_THREE.map((n) => `${n}:${isLockedToolName(n)}`).join('、')} `
  + `不锁=${REVERTIBLE.map((n) => `${n}:${isLockedToolName(n)}`).join('、')}`,
);

/* ── ③④ 代理调用：锁名单里的仍然拒绝；edit / write 不再被拒 ───────────── */

const plugin = await import('../lib/index.js');

/** 宿主执行入口的调用记录（用来证明「下游工具一次都没跑」）。 */
const executeCalls = [];
/** 注册上去的工具（用来拿到真的 tool_visibility_invoke）。 */
const registered = [];
const handlers = new Map();
let providerRef = null;

const fakeCtx = {
  on(event, handler) { handlers.set(event, handler); return () => {}; },
  effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
  tools: {
    register(definition) { registered.push(definition); return () => {}; },
    schemas() { return REVERT_TOOL_NAMES.map((name) => ({ name })); },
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
    if (name === 'systemPrompt') {
      return { tools: (provider) => { providerRef = provider; return () => {}; } };
    }
    return undefined;
  },
};

// ★ mainAgentReadOnly: false —— 「主代理隐藏」那条规则**默认关着**（2026-12-05 task-54），
//   本节要验的是「锁的口径」，不该被另一条语义搅进来。
plugin.apply(fakeCtx, {
  enabled: true,
  narrow: true,
  packageResident: true,
  // ★ 收起名单里点名那 4 个 ⇒ **edit/write/todo_write/skill 被收起**，ops_bash 看得见。
  //   这份配置让「看得见的 ⇒ 拦 / 看不见的 ⇒ 放行」两条能在同一个夹具里同时验。
  hiddenTools: [...REVERTIBLE],
  mainAgentReadOnly: false,
  dataDir: path.join(tmpHome, 'data'),
});
// ★ 归属必须在 apply **之后**再设（apply 内部会算一遍并写进全局槽位）。
setRuntimeOwnership(REVERT_OWNERSHIP);

const invokeTool = registered.find((definition) => definition && definition.name === 'tool_visibility_invoke');
check(
  '插件注册了 tool_visibility_invoke（代理执行工具）',
  Boolean(invokeTool),
  '注册表里找得到',
  registered.map((d) => d?.name).join('、') || '（一个都没注册）',
);

if (invokeTool) {
  const signal = new AbortController().signal;

  // ③ 代理调用锁名单里的工具 ⇒ 当场拒绝（下游工具一次都没跑）
  const beforeLocked = executeCalls.length;
  const refused = await invokeTool.execute(
    { tool: 'ask_user_question' },
    { agent: REVERT_SUB_AGENT, signal },
  );
  check(
    '代理调用 ask_user_question（锁名单里的）⇒ **下游工具一次都没跑**',
    executeCalls.length === beforeLocked,
    `执行入口调用次数不变（${beforeLocked}）`,
    `执行入口调用次数变成 ${executeCalls.length}`,
  );
  check(
    '代理调用 ask_user_question ⇒ 返回 ok=false（当场拒绝，不是静默执行）',
    refused?.ok === false,
    'ok=false',
    `ok=${JSON.stringify(refused?.ok)}`,
  );
  const refusedText = String(refused?.text ?? '');
  const refusedNote = String(refused?.note ?? '');
  check(
    '拒绝文案说清「不能走代理」',
    refusedText.includes('不能走代理') || refusedNote.includes('不能走代理'),
    '文案里含「不能走代理」',
    `text=${JSON.stringify(refusedText)} ｜ note=${JSON.stringify(refusedNote)}`,
  );
  check(
    '拒绝文案说清「必须原生调用」',
    refusedText.includes('必须原生调用') || refusedNote.includes('必须原生调用'),
    '文案里含「必须原生调用」',
    `text=${JSON.stringify(refusedText)} ｜ note=${JSON.stringify(refusedNote)}`,
  );
  console.log(`  [信息] 拒绝时返回的原文：${refusedText || refusedNote}`);

  // ④ 代理调用 edit / write ⇒ **不再被拒绝**（回归）
  for (const name of ['edit', 'write']) {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      { tool: name, arguments: '{}' },
      { agent: REVERT_SUB_AGENT, signal },
    );
    check(
      `代理调用 ${name}（受保护但不锁；这份配置下它**被收起了** ⇒ 代理是它唯一的通路）⇒ **放行**（ok=true）`,
      result?.ok === true,
      'ok=true',
      `ok=${JSON.stringify(result?.ok)} text=${JSON.stringify(String(result?.text ?? ''))}`,
    );
    check(
      `代理调用 ${name} ⇒ 下游执行入口被调到（真的跑了，不是被当场拦下）`,
      executeCalls.length > before,
      `执行入口调用次数增加（> ${before}）`,
      `执行入口调用次数变成 ${executeCalls.length}`,
    );
  }
}

/* ═══════════════ ⑥ 代理闸门：按「看得见」判定（2026-12-06 用户拍板的新口径）══
 *
 * ★ 口径（用户原话）：
 *   「没藏起来的直接调用（这个我觉得门卫可以拦），藏起来的都要用 tool_visibility_invoke
 *     调用，否则也用不了啊，就这一个逻辑不是吗？跟什么宿主基础能力没关系，
 *     一句话：**勾选了显示什么工具就什么工具直接用啊**」
 *   ⇒ 判据**只有一条**：这个工具**现在看得见**吗？
 *     · **看得见** ⇒ 当场拒绝（必须原生调用）；
 *     · **看不见** ⇒ 放行（代理是它唯一的通路，拦了就真的用不了）。
 *   ★ **不再有任何名字名单当判据**（原先是 isHostBaseToolName：只认 ask_user_question
 *     那份显式名单 ⇒「看得见的 edit/write 走代理」这条根本没人管）。
 *   ★ **也不给元工具开特例**：元工具自己常驻可见 ⇒ 代理调它们同样该被拦
 *     （用户明确否掉了「加个例外就能自调用套娃」那条）。
 *
 * ★ 这节证明六件事（一条不多一条不少）：
 *   ① 看得见的工具（ops_bash，勾选着）走代理 ⇒ 被拦，下游一次都没跑
 *   ② 看不见的工具（edit，被收起了）走代理 ⇒ 放行，下游真的跑了
 *   ③ ask_user_question（锁着 ⇒ 永远看得见）走代理 ⇒ 被拦
 *   ④ 两个元工具（tool_visibility_invoke / tool_visibility_list，看得见）走代理 ⇒ 被拦
 *   ⑤ 主代理只读开关打开时，主代理走代理调 edit/write ⇒ 仍然放行
 *   ⑥ 调用形状不对（外层工具名填进了 tool 字段）⇒ 返回能照着改的形状诊断
 *
 * ★ 判据分两层，两层都要钉住：
 *   · 机制层：代理拒绝判据**不再**认名字名单（源码里那一行不再出现 isHostBaseToolName）。
 *   · 行为层：真的调一次代理 ⇒ 看**下游执行入口有没有被调到**（不看返回文案）。
 */

printSection('⑥ 代理闸门：按「看得见」判定（看得见的拦、看不见的放行）');

/* ── 机制层：判据不许再是名字名单 ─────────────────────────────────────── */

const INDEX_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js'),
  'utf8',
);
check(
  '代理拒绝那条判据**不再**是名字名单（源码里没有「if (isHostBaseToolName(」这一句）',
  !INDEX_SOURCE.includes('if (isHostBaseToolName('),
  '0 处',
  `${INDEX_SOURCE.split('if (isHostBaseToolName(').length - 1} 处`,
);
check(
  '代理拒绝那条判据是「按可见性判定」（源码里有「if (isToolVisibleToProxy(name))」这一句）',
  INDEX_SOURCE.includes('if (isToolVisibleToProxy(name)) {'),
  '1 处',
  `${INDEX_SOURCE.split('if (isToolVisibleToProxy(name)) {').length - 1} 处`,
);
check(
  '代理拒绝那条判据**只有一条**（源码里那条「主代理隐藏」的额外放行条件的标识符**一个都不剩**）',
  !INDEX_SOURCE.includes('mainAgentEscape'),
  '0 处',
  `${INDEX_SOURCE.split('mainAgentEscape').length - 1} 处`,
);
check(
  '「主代理隐藏」的那批名字**同时**从「可见」集合里删掉了（源码里有那一行删除动作）',
  INDEX_SOURCE.includes('visible.delete(name);'),
  '1 处',
  `${INDEX_SOURCE.split('visible.delete(name);').length - 1} 处`,
);

/* ── 行为层：真的调一次代理，看下游执行入口有没有被调到 ─────────────────── */

if (invokeTool) {
  const signal = new AbortController().signal;

  // ① 看得见的工具（ops_bash：勾了 ops_ 前缀）⇒ 当场被拦
  {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      { tool: 'ops_bash', arguments: '{}' },
      { agent: REVERT_SUB_AGENT, signal },
    );
    check(
      '① 代理调用 ops_bash（**看得见**：勾了 ops_ 前缀）⇒ **当场被拦**（下游执行入口一次都没跑）',
      executeCalls.length === before && result?.ok === false,
      `执行入口调用次数不变（${before}）且 ok=false`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
    const visibleText = String(result?.text ?? '');
    check(
      '① 拒绝文案说清「必须原生调用」',
      visibleText.includes('必须原生调用'),
      '文案里含「必须原生调用」',
      `text=${JSON.stringify(visibleText)}`,
    );
    check(
      '① 拒绝文案**不再**说「宿主的基础能力」（用户明确否掉了这个说法）',
      !visibleText.includes('宿主的基础能力'),
      '文案里不含「宿主的基础能力」',
      `text=${JSON.stringify(visibleText)}`,
    );
  }

  // ② 看不见的工具（edit：没勾 ⇒ 被收起）⇒ 放行
  {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      { tool: 'edit', arguments: '{}' },
      { agent: REVERT_SUB_AGENT, signal },
    );
    check(
      '② 代理调用 edit（**看不见**：没勾 ⇒ 被收起）⇒ **放行**（下游执行入口被调到，ok=true）',
      executeCalls.length > before && result?.ok === true,
      `执行入口调用次数增加（> ${before}）且 ok=true`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
  }

  // ③ ask_user_question（锁着 ⇒ 永远看得见）⇒ 当场被拦
  {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      { tool: 'ask_user_question' },
      { agent: REVERT_SUB_AGENT, signal },
    );
    check(
      '③ 代理调用 ask_user_question（锁着 ⇒ 永远看得见）⇒ **当场被拦**（下游工具一次都没跑）',
      executeCalls.length === before && result?.ok === false,
      `执行入口调用次数不变（${before}）且 ok=false`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
    const askText = String(result?.text ?? '');
    check(
      '③ 拒绝文案说清「不能走代理」与「必须原生调用」',
      askText.includes('不能走代理') && askText.includes('必须原生调用'),
      '文案里同时含「不能走代理」与「必须原生调用」',
      `text=${JSON.stringify(askText)}`,
    );
  }

  // ④ 两个元工具（它们自己常驻可见）⇒ 同样被拦（**没有**元工具特例）
  for (const metaName of ['tool_visibility_invoke', 'tool_visibility_list']) {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      { tool: metaName, arguments: '{}' },
      { agent: REVERT_SUB_AGENT, signal },
    );
    check(
      `④ 代理调用 ${metaName}（**看得见** ⇒ 必须原生调用）⇒ **当场被拦**（没有元工具特例）`,
      executeCalls.length === before && result?.ok === false,
      `执行入口调用次数不变（${before}）且 ok=false`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
    const metaText = String(result?.text ?? '');
    check(
      `④ 代理调用 ${metaName} 给的是「看得见 ⇒ 必须原生调用」那条文案（不是形状诊断）`,
      metaText.includes('必须原生调用') && !metaText.includes('真正的目标被埋在'),
      '含「必须原生调用」且不含「真正的目标被埋在」',
      `text=${JSON.stringify(metaText)}`,
    );
  }

  // ⑤ 主代理只读开关打开 ⇒ 主代理走代理调 edit/write ⇒ 仍然放行
  //   ★ 这条要**另一个插件实例**（只读开关是配置级的）。
  //   ★ 为什么必须放行：只读开关打开时 edit/write 对**主代理**是收起的
  //     ⇒ 原生调不到 ⇒ 代理是唯一的通路 ⇒ 拦了就是「主代理写不了文件」。
  const readOnlyRegistered = [];
  const readOnlyCtx = {
    ...fakeCtx,
    tools: {
      ...fakeCtx.tools,
      register(definition) { readOnlyRegistered.push(definition); return () => {}; },
    },
  };
  plugin.apply(readOnlyCtx, {
    enabled: true,
    narrow: true,
    packageResident: true,
    hiddenTools: [...REVERTIBLE],
    mainAgentReadOnly: true,     // ★ 只读开关打开
    dataDir: path.join(tmpHome, 'data-readonly'),
  });
  setRuntimeOwnership(REVERT_OWNERSHIP);
  const readOnlyInvoke = readOnlyRegistered.find((d) => d && d.name === 'tool_visibility_invoke');
  check(
    '只读实例也注册了 tool_visibility_invoke（⑤ 要用另一个实例验主代理那条路）',
    Boolean(readOnlyInvoke),
    '注册表里找得到',
    readOnlyRegistered.map((d) => d?.name).join('、') || '（一个都没注册）',
  );
  if (readOnlyInvoke) {
    for (const name of ['edit', 'write']) {
      const before = executeCalls.length;
      const result = await readOnlyInvoke.execute(
        { tool: name, arguments: '{}' },
        { agent: REVERT_MAIN_AGENT, signal },
      );
      check(
        `⑤ 主代理 + 只读开关打开 ⇒ 代理调用 ${name} ⇒ **仍然放行**（它对主代理是收起的 ⇒ 代理是唯一通路）`,
        executeCalls.length > before && result?.ok === true,
        `执行入口调用次数增加（> ${before}）且 ok=true`,
        `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
      );
    }
  }

  // ⑥ 调用形状不对 ⇒ 能照着改的形状诊断（**优先于**普通拒绝文案）
  {
    const before = executeCalls.length;
    const result = await invokeTool.execute(
      {
        tool: 'tool_visibility_invoke',
        // ★ 真机那份事故记录就是这个形状：外层 tool 填了**外层工具自己的名字**，
        //   真正的目标被埋在 arguments 里。
        arguments: JSON.stringify({
          arguments: JSON.stringify({ tool: 'tool_visibility_list' }),
          tool: 'tool_visibility_invoke',
        }),
      },
      { agent: REVERT_SUB_AGENT, signal },
    );
    const shapeText = String(result?.text ?? '');
    check(
      '⑥ 形状不对的调用（tool 字段填了外层工具名）⇒ **当场被拦**（下游执行入口一次都没跑）',
      executeCalls.length === before && result?.ok === false,
      `执行入口调用次数不变（${before}）且 ok=false`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
    check(
      '⑥ 形状诊断说清「真正的目标被埋在 arguments 里」',
      shapeText.includes('真正的目标被埋在 `arguments` 里了'),
      '文案里含「真正的目标被埋在 `arguments` 里了」',
      `text=${JSON.stringify(shapeText)}`,
    );
    check(
      '⑥ 形状诊断给出正确写法（tool 填目标工具名，arguments 放参数）',
      shapeText.includes('{"tool": "<目标工具名>", "arguments": {...}}'),
      '文案里含正确的调用形状',
      `text=${JSON.stringify(shapeText)}`,
    );
    check(
      '⑥ 形状诊断说清「tool 字段要填你要调的那个工具的名字」',
      shapeText.includes('`tool` 字段要填**你要调的那个工具**的名字，不是 `tool_visibility_invoke` 自己'),
      '文案里含「`tool` 字段要填**你要调的那个工具**的名字，不是 `tool_visibility_invoke` 自己」',
      `text=${JSON.stringify(shapeText)}`,
    );
    check(
      '⑥ 形状诊断挖出了真正想调的那个工具（tool_visibility_list）',
      shapeText.includes('tool_visibility_list'),
      '文案里含真正想调的工具名',
      `text=${JSON.stringify(shapeText)}`,
    );
    check(
      '⑥ 形状诊断**没有**说「宿主的基础能力」（那是普通拒绝分支的说法，不是形状问题的说法）',
      !shapeText.includes('宿主的基础能力'),
      '文案里不含「宿主的基础能力」',
      `text=${JSON.stringify(shapeText)}`,
    );
  }

  /* ═══════════════ ⑦ 只读开关打开 + edit **被勾成可见** + 主代理 ══════════
   *
   * ★ 这一格是「把代理闸门收敛成一条逻辑」那一步的**核心验收**：
   *
   *   改前：edit 在「可见」集合里、**也在** deny 名单里
   *        ⇒ 「看得见吗」答的是「看得见」⇒ 闸门要拦
   *        ⇒ 靠闸门里那条**额外的放行条件**兜着才放行（PASSED）；
   *   改后：edit **不在**「可见」集合里（从可见里删掉了）、在 deny 名单里
   *        ⇒ 「看得见吗」答的是「看不见」⇒ 闸门**直接**放行（PASSED）。
   *   ⇒ 两边都是 **PASSED**（代理调得到）⇒ 行为等价。
   *
   * ★ 为什么夹具必须让 edit **可见**（这是原来那条自检最大的弱点）：
   *   edit 不可见时它压根进不了闸门的「看得见」那一支，
   *   改前改后都是「看不见 ⇒ 放行」⇒ 证明不了任何事。
   *   ⇒ 这里让 edit **留在收起名单之外**（= 可见），
   *     再打开只读开关 + 用主代理 ⇒ 正好落在那一格上。
   */
  const readOnlyVisibleRegistered = [];
  const readOnlyVisibleCtx = {
    ...fakeCtx,
    tools: {
      ...fakeCtx.tools,
      register(definition) { readOnlyVisibleRegistered.push(definition); return () => {}; },
    },
  };
  plugin.apply(readOnlyVisibleCtx, {
    enabled: true,
    narrow: true,
    packageResident: true,
    hiddenTools: REVERTIBLE.filter((n) => n !== 'edit'),   // ★ 把 edit **留在外面**（= 可见，这一格的关键）
    mainAgentReadOnly: true,      // ★ 只读开关打开
    dataDir: path.join(tmpHome, 'data-readonly-visible'),
  });
  setRuntimeOwnership(REVERT_OWNERSHIP);
  const readOnlyVisibleInvoke = readOnlyVisibleRegistered.find((d) => d && d.name === 'tool_visibility_invoke');
  check(
    '⑦ 只读+edit 可见的实例也注册了 tool_visibility_invoke（这一格要另一个实例：只读开关是配置级的）',
    Boolean(readOnlyVisibleInvoke),
    '注册表里找得到',
    readOnlyVisibleRegistered.map((d) => d?.name).join('、') || '（一个都没注册）',
  );

  /* ── 前提：同一份勾选、只读开关**关着** ⇒ edit 确实**看得见**（夹具没配错）── */
  const roNormalRuntime = makeRevertRuntime({
    hiddenTools: REVERTIBLE.filter((n) => n !== 'edit'),
    mainAgentReadOnly: false,
  });
  const roNormalComputed = computeDenyList(roNormalRuntime, REVERT_SCOPE_CTX, REVERT_MAIN_AGENT);
  const roNormalVisible = roNormalComputed?.visible ?? new Set();
  check(
    '⑦ 前提：只读开关**关着**、同一份勾选下 edit **在可见集合里**（夹具确实把它勾成可见了）',
    roNormalVisible.has('edit') && !(roNormalComputed?.deny ?? []).includes('edit'),
    'edit 在可见集合里且不在 deny 名单里',
    `visible=${JSON.stringify([...roNormalVisible])} ｜ deny=${JSON.stringify(roNormalComputed?.deny ?? [])}`,
  );

  /* ── 只读开关**打开** + 主代理 ⇒ edit 被收起（原生调不到）── */
  const roRuntime = makeRevertRuntime({
    hiddenTools: REVERTIBLE.filter((n) => n !== 'edit'),
    mainAgentReadOnly: true,
  });
  const roComputed = computeDenyList(roRuntime, REVERT_SCOPE_CTX, REVERT_MAIN_AGENT);
  const roVisible = roComputed?.visible ?? new Set();
  const roDeny = roComputed?.deny ?? [];
  check(
    '⑦ 只读开关打开 + 主代理 ⇒ edit **不在可见集合里**（原生调不到 ⇒ 代理闸门必须放行）',
    !roVisible.has('edit'),
    'edit 不在可见集合里',
    `visible=${JSON.stringify([...roVisible])}`,
  );
  check(
    '⑦ 只读开关打开 + 主代理 ⇒ edit **在 deny 名单里**（原生调不到，代理是它唯一的通路）',
    roDeny.includes('edit'),
    'deny 名单里有 edit',
    `deny=${JSON.stringify(roDeny)}`,
  );

  /* ── 死路不变量：「原生调不到（deny 里有）」且「代理被拒（可见集合里有）」= 死路 ──
   *   ⇒ deny 名单里的名字**必须**都不在可见集合里。 */
  const deadPath = roDeny.filter((name) => roVisible.has(name));
  check(
    '⑦ 死路检查：deny 名单里的名字**一个都不在**可见集合里（0 个死路）',
    deadPath.length === 0,
    '0 个',
    `死路有 ${deadPath.length} 个：${deadPath.join('、') || '无'}`,
  );

  /* ── 行为层：主代理走代理调 edit ⇒ 放行（改前改后都是这一格）── */
  if (readOnlyVisibleInvoke) {
    const before = executeCalls.length;
    const result = await readOnlyVisibleInvoke.execute(
      { tool: 'edit', arguments: '{}' },
      { agent: REVERT_MAIN_AGENT, signal },
    );
    check(
      '⑦ 主代理 + 只读开关打开 + edit 被勾成可见 ⇒ 代理调 edit ⇒ **仍然放行**（下游执行入口被调到、ok=true）',
      executeCalls.length > before && result?.ok === true,
      `执行入口调用次数增加（> ${before}）且 ok=true`,
      `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
    );
  }

  /* ── 两个元工具在这份配置下**仍然常驻可见** ⇒ 代理调它们**仍然被拦**（不许开特例）── */
  for (const metaName of ['tool_visibility_invoke', 'tool_visibility_list']) {
    check(
      `⑦ 只读开关打开 + 主代理 ⇒ 元工具 ${metaName} **仍然在可见集合里**（不许被主代理隐藏那条收掉）`,
      roVisible.has(metaName),
      `${metaName} 在可见集合里`,
      `visible=${JSON.stringify([...roVisible])}`,
    );
    if (readOnlyVisibleInvoke) {
      const before = executeCalls.length;
      const result = await readOnlyVisibleInvoke.execute(
        { tool: metaName, arguments: '{}' },
        { agent: REVERT_MAIN_AGENT, signal },
      );
      check(
        `⑦ 主代理 + 只读开关打开 ⇒ 代理调 ${metaName}（**看得见** ⇒ 必须原生调用）⇒ **当场被拦**（没有元工具特例）`,
        executeCalls.length === before && result?.ok === false,
        `执行入口调用次数不变（${before}）且 ok=false`,
        `执行入口调用次数变成 ${executeCalls.length} ｜ ok=${JSON.stringify(result?.ok)}`,
      );
    }
  }
}

/* ── 残留扫描：源码里不该再有「永远可见」那份机制的符号（2026-12-06 task-56 删掉了）── */

// ★ 判据用**运行时拼出来的**字符串 ⇒ 本文件自己不会被自己判红
//   （文件里没有连续的原文，只有拼好的片段）。
const LEFTOVER_NEEDLE = ['always', 'visible'].join('').toLowerCase();
const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const leftoverFiles = [];
for (const dir of ['lib', 'scripts']) {
  let names = [];
  try { names = fs.readdirSync(path.join(REPO_ROOT, dir)); } catch { continue; }
  for (const name of names) {
    if (!/\.(js|mjs|cjs|ts)$/.test(name)) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(REPO_ROOT, dir, name), 'utf8'); } catch { continue; }
    if (text.toLowerCase().includes(LEFTOVER_NEEDLE)) leftoverFiles.push(`${dir}/${name}`);
  }
}
check(
  '源码里不再有「永远可见」那份机制的符号（lib/ 与 scripts/ 全扫，0 命中）',
  leftoverFiles.length === 0,
  '0 个文件命中',
  `命中有 ${leftoverFiles.length} 个：${leftoverFiles.join('、') || '无'}`,
);

finish('verify-lock-scope');

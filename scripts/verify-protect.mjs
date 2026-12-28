#!/usr/bin/env node
/**
 * scripts/verify-protect.mjs —— 保护名单自检：「保护名单的工具一个都不许被收掉」。
 *
 * 这条验证证明什么（本插件最硬的一条底线）：
 *   插件真正收窄工具靠的是 `computeDenyList`（lib/index.js）算出的 deny 名单，
 *   再由宿主在**会话作用域**上执行 `tools.restrict({ deny })`。
 *   ★ 这条路是唯一真生效的路：早先那条「组装时裁剪」的路在真机上永久降级
 *     （宿主给过来的组装数据里没有工具清单），已于 2026-12 整条删掉。
 *   所以「保护工具不会被收掉」这条底线**必须**在这条路上验。
 *
 * ★★ 核心断言（真的在算、真的在比，不是假断言）：
 *   1. 用**假**的会话作用域 ctx 调 `computeDenyList` ⇒ 拿到真实的 deny 名单；
 *   2. 用 lib/policy.js 的唯一判定实现 `isProtectedToolName` 把保护集合算出来；
 *   3. **逐个名字比对**：保护集合 ∩ deny 名单 必须为空（漏了谁就点名谁）。
 *   ⚠ 这条断言绝不能退化成「grep 一下函数名在不在文件里」那种假断言 ——
 *     那种断言哪怕代码全错也会绿。本脚本的判定全部来自**运行时算出来的 deny 名单**。
 *   ⚠ 为了证明它不是空转，本脚本同时带一条**控制组**：
 *     约定的低频工具**必须**出现在 deny 名单里。
 *     ⇒ 「往保护名单里塞一个本该被收的工具名」会让控制组变红（那个工具不再被收），
 *       说明这条自检确实跟着 deny 名单走。
 *
 * ★ 为什么用假数据（硬要求）：
 *   `scopeCtx.tools.view(agent).restrictableNames` 由本脚本自造（见 FAKE_TOOLS），
 *   真机工具表会变 ⇒ 读真机数据的自检必然不稳定。
 *   归属（工具属于哪个包）在自检进程里只来自本脚本自己装的**固定夹具**（见 FIXED_OWNERSHIP）：
 *   进程内的归属缓存（ownerCache）是空的 —— 本脚本会断言这一点（P1）。
 *   ★ 2026-12-07：lib/packages.js 里那张写死的「宿主内置工具」表**已整条删除**
 *     ⇒ 归属只认夹具 / 运行时证据，本脚本不再 import 那张表。
 *
 * 失败意味着什么：
 *   保护工具被收进 deny 名单 ⇒ 宿主会把它们对模型隐藏 ⇒ 会话当场失去行动能力
 *   （真机事故：write/edit/subagent 一起不见，会话直接废掉）。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeDenyList } from '../lib/index.js';
import { normalizeConfig, normalizeLearned, isProtectedToolName } from '../lib/policy.js';
import { ownerCacheCount, setRuntimeOwnership, NONE_SELECTED, isLockedToolName } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-protect.mjs' });


/* ── 断言小工具：失败时必须点名是哪一条没过 ─────────────────────────── */

const failures = [];
let total = 0;

function check(label, ok, detail = '') {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = detail ? `${label} —— ${detail}` : label;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function finish(title) {
  console.log('');
  if (failures.length === 0) {
    console.log(`${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ── 临时目录：自检不写真机任何地方 ──────────────────────────────────── */

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-verify-protect-'));
process.on('exit', () => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
});

/* ── 假数据：工具表（**不读真机**） ──────────────────────────────────── */

/**
 * 假工具表：每一类都写清「它凭什么受保护 / 凭什么该被收」。
 * 这些名字的判定来源全是**静态**规则（宿主原生名单、族前缀、按包展开的归属），
 * 与真机状态无关。
 */
const FAKE_TOOLS = [
  // ① 宿主原生保护工具（PROTECT_HOST_TOOLS）
  'edit', 'write', 'todo_write', 'ask_user_question', 'skill',
  // ② 宿主原生工具族前缀（PROTECT_HOST_PREFIXES：ops_）
  'ops_bash', 'ops_grep',
  // ③ 官方协作工具那 9 个（宿主注册、本机没装对应插件实现）
  //    ★ 2026-12-05（task-36）起它们**不再**受保护、也不锁死
  //      ⇒ 保护集合里不该有它们（见 P5b 与 NOT_PROTECTED_ANYMORE）。
  'subagent', 'subagent_fork', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'send_message', 'wait_agent', 'list_agents',
  // ④ 按包展开的保护集（归属来自 lib/packages.js 的静态表：dsh-goal-contract）
  'create_goal', 'get_goal', 'update_goal',
  // ⑤ 我们自己的元工具（结构上永不收：收了就再也找不回被收的工具）
  //    ★ status 工具已整条删掉（task-113）⇒ 这里只剩 list / invoke 两个。
  //      「元工具永不被收」这条断言**没有**被删掉 —— 由下面 OWN_META_TOOLS
  //      里**还存在的**那两个继续守（见 P3 / P7 两条）。
  'tool_visibility_list', 'tool_visibility_invoke',
  // ⑥ 该被收的低频工具（**控制组**：deny 名单里必须真的有它们）
  'zz_fake_cold_a', 'zz_fake_cold_b',
];

/** 保护集合：按 lib/policy.js 的唯一判定实现算出来（不手抄名单）。 */
const PROTECTED_BY_POLICY = FAKE_TOOLS.filter((name) => isProtectedToolName(name));

/**
 * 我们自己的元工具（lib/index.js 的 OWN_TOOL_NAMES：结构上永不收）。
 * ★ 与 lib/index.js 的 OWN_TOOL_NAMES **一一对应**：那边删掉了 status 工具
 *   （task-113），这边同步删掉 ⇒ 这条「元工具永不被收」的断言守的是
 *   **还存在的**那两个（list / invoke），不是「没人守了」。
 */
const OWN_META_TOOLS = ['tool_visibility_list', 'tool_visibility_invoke'];

/** 「永不该被收」的全集 = 保护集合 ∪ 我们的元工具。 */
const NEVER_HIDDEN = [...new Set([...PROTECTED_BY_POLICY, ...OWN_META_TOOLS])];

/** 控制组：约定的低频工具**必须**出现在 deny 名单里（否则下面的断言全是空转）。 */
const MUST_DENY = ['zz_fake_cold_a', 'zz_fake_cold_b'];

/** 关键保护工具：逐个点名，缺一个就红（防止保护名单被悄悄改窄）。 */
const KEY_PROTECTED = [
  'edit', 'write', 'todo_write', 'ask_user_question', 'skill', 'ops_bash',
];

/**
 * ★ 官方协作工具那 9 个 —— **不再**受保护（2026-12-05 task-36）。
 *
 *   它们改前靠 lib/packages.js 那张写死的「宿主内置工具」表上的 alwaysResident 标记受保护；
 *   那个标记同时把设置页里的它们**锁死**（取消不了）⇒ task-36 把它删了
 *   （用户原话：只有本插件自己的 tool_visibility_* 才锁死，其它工具一律用户可取消）。
 *   ⇒ 现在它们是「**默认勾选、用户可取消**」⇒ 保护集合里**不该**有它们。
 *   ★ 2026-12-07：那张写死的表**已整条删除**（连 alwaysResident 标记一起没了）⇒
 *     本单据不再引用它，改成「结构性常驻只由锁名单推导」（见 P9 处的 STRUCTURAL_RESIDENT）。
 *   ★ 锁死范围本身的钉子在 scripts/verify-lock-scope.mjs。
 */
const NOT_PROTECTED_ANYMORE = [
  'subagent', 'subagent_fork',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'send_message', 'wait_agent', 'list_agents',
];

/** 保护名单不许写宽：这些低频工具**不许**被判为受保护（否则插件会保护一堆没用的东西）。 */
const MUST_NOT_PROTECTED = [
  'cua_driver_native__click', 'context_lens_code', 'mnemon_recall', 'zz_fake_cold_a',
];

/* ── 假数据：配置 / 统计 / 作用域 ctx / 代理 ─────────────────────────── */

/**
 * ★★★ 收起名单口径（2026-12-07 task-29）：**唯一真相** = hiddenTools。
 *   里面点名的工具**被收起**；名单外的工具**一律常驻**。
 *   ★ 原先「勾选常驻包」那一档（保护工具所在的包全勾上）现在表达成
 *     「**它们不在收起名单里**」—— 判定只看工具名，包不参与判定。
 */
const RESIDENT_BY_SELECTION = [
  'edit', 'write',                        // @deepseek-ai/dsh-tool-fs
  'todo_write',                           // @deepseek-ai/dsh-tool-todo
  'ask_user_question',                    // @deepseek-ai/dsh-tool-ask-user
  'skill',                                // dsh-host
  'ops_bash', 'ops_grep',                 // dsh-ops
  'create_goal', 'get_goal', 'update_goal', // dsh-goal-contract
  'subagent', 'subagent_fork', 'team_task_create', 'team_task_get',
  'team_task_list', 'team_task_update', 'send_message', 'wait_agent', 'list_agents',
];

const BASE_CONFIG = {
  enabled: true,
  narrow: true,
  // ★ 收起名单（**唯一真相**）：**该被收的那几个**在这里点名。
  //   保护工具 / 元工具 / 锁住的那几个**不在里面** ⇒ 它们常驻（P3 / P7 守的就是这个）。
  //   控制组那两个低频工具在里面 ⇒ deny 名单**不是空的**（P4 守的就是这个）。
  hiddenTools: FAKE_TOOLS.filter(
    (name) => !RESIDENT_BY_SELECTION.includes(name) && !isLockedToolName(name),
  ),
  packageOverrides: {},
  mainAgentReadOnly: true,
  mainAgentHidden: ['edit', 'write'],
  // 数据目录指到临时目录 ⇒ 本地退路配置也读不到真机的
  dataDir: tempDir,
};

const FAKE_LEARNED = {
  generatedAt: '2026-01-01T00:00:00.000Z',
  windowDays: 7,
  totalSessions: 100,
  tools: {},
};

/** 造一个假的会话作用域 ctx：宿主给的就是这个形状（tools.view(agent).restrictableNames）。 */
function makeScopeCtx(names = FAKE_TOOLS) {
  return { tools: { view: () => ({ restrictableNames: names }) } };
}

/** 造一份假 runtime（形状照 lib/index.js 里的 runtime，只填判定要用的那几个字段）。 */
function makeRuntime({ config = {}, learned = FAKE_LEARNED } = {}) {
  const warnings = [];
  const runtime = {
    config: normalizeConfig({ ...BASE_CONFIG, ...config }, null),
    learned: learned === null ? null : normalizeLearned(learned),
    diagnose: {},
    log: {
      warn: (message) => warnings.push(String(message)),
      info: () => {},
      error: () => {},
    },
  };
  return { runtime, warnings };
}

/* ── 固定归属夹具（模拟「插件启动时装好了归属」那一刻） ────────────────── */

/**
 * 一份**确定**的工具归属表（固定夹具）。
 *
 * ★ 为什么必须写死，**不许读真机的 tool-ownership.json**：
 *   读真机 ⇒ 自检结果随「本机装了什么」变 ⇒ 自检变成「测本机」而不是「测机制」，
 *   本机一升级就红。自检要稳定，就必须自带数据。
 *
 * ★ 归属是从**模块级槽位**读的（lib/packages.js 的 resolveOwner → runtimeOwnership）：
 *   槽位空 ⇒ 工具算不出归属 ⇒ 被当「独立工具」⇒ 独立工具那一类在「存过配置」档是空的
 *   ⇒ 被收 ⇒ 保护工具被误伤（真机上真发生过：edit/write 一起不见）。
 *   ⇒ 自检必须**显式装**这份夹具，否则它验的是「自检进程里啥都没有」的假象。
 */
const FIXED_OWNERSHIP = {
  tools: {
    edit: '@deepseek-ai/dsh-tool-fs',
    write: '@deepseek-ai/dsh-tool-fs',
    todo_write: '@deepseek-ai/dsh-tool-todo',
    ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
    skill: 'dsh-host',
    ops_bash: 'dsh-ops',
    ops_grep: 'dsh-ops',
    subagent: 'dsh-native-team-shell',
    subagent_fork: 'dsh-native-team-shell',
    team_task_create: 'dsh-native-team-shell',
    team_task_get: 'dsh-native-team-shell',
    team_task_list: 'dsh-native-team-shell',
    team_task_update: 'dsh-native-team-shell',
    send_message: 'dsh-native-team-shell',
    wait_agent: 'dsh-native-team-shell',
    list_agents: 'dsh-native-team-shell',
    create_goal: 'dsh-goal-contract',
    get_goal: 'dsh-goal-contract',
    update_goal: 'dsh-goal-contract',
  },
  hostPackageTools: {},
  hostToolNames: [],
};

// ★ 装夹具（**这一行是本自检唯一的归属来源**）：固定归属装进模块级槽位。
setRuntimeOwnership(FIXED_OWNERSHIP);

/** 假代理：子代理（委派深度 1）—— 「主代理只读」那条语义对它不生效。 */
const FAKE_SUBAGENT = {
  id: 'fake-subagent',
  session: { header: { delegationDepth: 1, origin: 'subagent' } },
};

/** 假代理：主代理（委派深度 0）—— 「主代理只读」对它生效（另一种语义，见断言 P8）。 */
const FAKE_MAINAGENT = {
  id: 'fake-mainagent',
  session: { header: { delegationDepth: 0 } },
};

/* ── 断言 ────────────────────────────────────────────────────────────── */

console.log('verify-protect：保护名单工具一个都不许被收掉（在真正生效的收窄路径上验）');
console.log('');

// P1 · 自检不读真机数据：归属缓存必须是空的。
check(
  '归属缓存在自检进程里是空的（判定只可能用静态表 ⇒ 结果与真机无关）',
  ownerCacheCount() === 0,
  `ownerCacheCount()=${ownerCacheCount()}（不为 0 说明自检读到了真机归属，自检会不稳定）`,
);

const { runtime, warnings } = makeRuntime();
const scopeCtx = makeScopeCtx();
const computed = computeDenyList(runtime, scopeCtx, FAKE_SUBAGENT);
const deny = Array.isArray(computed.deny) ? computed.deny : [];

// P2 · 保护集合不是空的（保护名单确实被判成了保护 —— 否则下面的断言是空转）。
check(
  `保护集合算出来非空（${PROTECTED_BY_POLICY.length} 个：${PROTECTED_BY_POLICY.join('、')}）`,
  PROTECTED_BY_POLICY.length > 0,
  '保护集合是空的 ⇒ 后面的断言什么也证明不了',
);

// P3 · ★★ 核心断言：保护集合 ∩ deny 名单 = ∅（逐个名字比对，漏了谁就点名谁）。
//   ★ 口径（2026-12-04 task-105，用户拍板）：可见性**只由勾选决定** ——
//     保护名单**不再是第二道关卡**了，它的内容由「勾没勾」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
//     ⇒ 这条断言成立的原因是「BASE_CONFIG 里的**勾选**把它们的包全勾上了」
//     （见 BASE_CONFIG.hiddenTools 的注释），**不是**「它们在保护名单里」。
//     守「不勾的就不保护」那半的是 P9。
const leaked = NEVER_HIDDEN.filter((name) => deny.includes(name));
check(
  `★★ 保护名单与元工具在 deny 名单里一个都不出现（逐个比对 ${NEVER_HIDDEN.length} 个：靠的是勾选，不是保护名单）`,
  leaked.length === 0,
  leaked.length ? `被收进 deny 名单的有：${leaked.join('、')}` : '',
);

// P4 · 【控制组】约定的低频工具**必须**出现在 deny 名单里。
//   ★ 这条是「P3 不是空转」的证据：deny 名单为空的话，P3 会假绿。
//   ★ 也让「往保护名单里塞一个本该被收的工具名」这种改动必然让本脚本变红。
const notDenied = MUST_DENY.filter((name) => !deny.includes(name));
check(
  `【控制组】该收的低频工具确实出现在 deny 名单里（${MUST_DENY.join('、')}）`,
  notDenied.length === 0,
  notDenied.length ? `没有出现在 deny 名单里：${notDenied.join('、')}（deny 名单可能压根没算出来）` : '',
);

// P5 · 关键保护工具逐个点名必须受保护（防止保护名单被悄悄改窄）。
const lostProtection = KEY_PROTECTED.filter((name) => !isProtectedToolName(name));
check(
  `关键保护工具逐个点名都受保护（${KEY_PROTECTED.join('、')}）`,
  lostProtection.length === 0,
  lostProtection.length ? `已经不受保护了：${lostProtection.join('、')}` : '',
);

// P5b · ★ 官方协作工具那 9 个**不再**受保护（task-36：锁死只留给 tool_visibility_*）。
const wronglyProtectedTeam = NOT_PROTECTED_ANYMORE.filter((name) => isProtectedToolName(name));
check(
  `官方协作工具那 ${NOT_PROTECTED_ANYMORE.length} 个不再受保护（用户可取消）`,
  wronglyProtectedTeam.length === 0,
  '一个都不受保护',
  `仍然受保护：${wronglyProtectedTeam.join('、') || '无'}`,
);

// P6 · 保护名单不许写宽（低频工具不许被保护）。
const tooWide = MUST_NOT_PROTECTED.filter((name) => isProtectedToolName(name));
check(
  `保护名单不许写宽（${MUST_NOT_PROTECTED.join('、')} 都不许受保护）`,
  tooWide.length === 0,
  tooWide.length ? `被当成保护工具了：${tooWide.join('、')}` : '',
);

// P7 · 我们的元工具不许被收（收了就再也找不回被收的工具 ⇒ 插件把自己锁死）。
const metaDenied = OWN_META_TOOLS.filter((name) => deny.includes(name));
check(
  '我们自己的元工具（tool_visibility_*）不在 deny 名单里',
  metaDenied.length === 0,
  metaDenied.length ? `被收了：${metaDenied.join('、')}` : '',
);

// P8 · 「主代理只读」是**另一种**语义：主代理作用域下 edit/write 是被**专门**收起的
//   （用户要的就是主代理少动手），但**其它**保护工具一个都不许被误伤。
const mainComputed = computeDenyList(runtime, scopeCtx, FAKE_MAINAGENT);
const mainDeny = Array.isArray(mainComputed.deny) ? mainComputed.deny : [];
const mainLeaked = NEVER_HIDDEN
  .filter((name) => name !== 'edit' && name !== 'write')
  .filter((name) => mainDeny.includes(name));
check(
  '主代理作用域下，除 edit/write 外的保护工具一个都没被误伤',
  mainLeaked.length === 0,
  mainLeaked.length ? `被误伤了：${mainLeaked.join('、')}` : '',
);
check(
  '主代理只读开关是另一种语义：edit/write 在主代理作用域下被专门收起（不是保护名单失效）',
  mainDeny.includes('edit') && mainDeny.includes('write'),
  `主代理 deny=${JSON.stringify(mainDeny)}`,
);

// P9 · ★★ 「不勾的就不保护」：保护名单**不再是第二道关卡**。
//   ★ 口径（2026-12-04 task-105，用户拍板）：「保护名单就是勾选名单，这两个是一个东西，
//     所以只留第二道关卡就好了，**不勾的就不保护**」⇒ 保护名单里的工具，
//     勾了才常驻；**没勾的照样被收**。
//   ★ 做法：把勾选换成「一个都不勾」（NONE_SELECTED 哨兵 = 明确表达「全不选」），
//     于是除了**结构性常驻**的那些（锁住的那几个：本插件元工具 + 锁名单），
//     保护名单里的工具**必须**出现在 deny 名单里。
//   ★ 旧口径（保护名单是一道独立的关）下，它们一个都不会被收 ⇒ 这条断言当场变红。
//   ⚠ 「必须被收」的那一批必须**非空** —— 否则这条断言会空转（成永远绿的死条款）。
// ★★★ 结构性常驻**由锁名单推导**，不再由任何写死的表推导 ★★★
//   2026-12-07：lib/packages.js 里那张写死的「宿主内置工具」表**整条删除**了
//   （连它当年带的 alwaysResident 标记一起没了）⇒ 「收不掉」现在只有一处出处：
//   锁名单（lib/packages.js 的 isLockedToolName = 锁死名单 + 本插件元工具前缀）。
//   ⇒ 这份名单与 lib/index.js 的 isNeverHidden **同源**（同一个 isLockedToolName）。
//   ⇒ 「写死表复活」这个回归由下面 P10 的两条钉子继续盯着（一条看源码、一条看运行时）。
const STRUCTURAL_RESIDENT = new Set([
  ...OWN_META_TOOLS,
  ...FAKE_TOOLS.filter((name) => isLockedToolName(name)),
]);
// ★★★ 2026-12-06（task-56，用户拍板回退）：「收不掉」的**只有锁名单** ★★★
//   2026-12-05（task-52）曾有一份「5 个受保护工具永不收起」的机制（已删）：
//   edit / write / todo_write / ask_user_question / skill 压过了用户的勾选名单。
//   现在：edit / write / todo_write / skill 与普通工具一样 —— **不勾就照常被收**；
//   锁住的那几个（tool_visibility_* + ask_user_question）**永远不被收**。
//   ★ 判定与 lib/index.js 的 isNeverHidden **同源**（都用 lib/packages.js 的 isLockedToolName）。
const LOCKED = new Set(FAKE_TOOLS.filter((name) => isLockedToolName(name)));
const uncheckedProtected = PROTECTED_BY_POLICY
  .filter((name) => !STRUCTURAL_RESIDENT.has(name))
  .filter((name) => !LOCKED.has(name));
// ★ 「一个都不勾」在新口径下 = **把能收的都收起来**（收起名单 = 除锁住之外的全集）。
const noneChecked = makeRuntime({
  config: { hiddenTools: FAKE_TOOLS.filter((name) => !isLockedToolName(name)) },
});
const noneComputed = computeDenyList(noneChecked.runtime, scopeCtx, FAKE_SUBAGENT);
const noneDeny = Array.isArray(noneComputed.deny) ? noneComputed.deny : [];
const notDeniedWhenUnchecked = uncheckedProtected.filter((name) => !noneDeny.includes(name));
// ★ 锁住的那几个：**永远**不被收（回归：这次回退没把锁碰掉）
const lockedLeaked = [...LOCKED].filter((name) => noneDeny.includes(name));
check(
  `锁住的那几个（${[...LOCKED].join('、')}）即使「一个都不勾」也**不被收**`,
  lockedLeaked.length === 0,
  `${LOCKED.size} 个都不在 deny 名单里`,
  `被收的有 ${lockedLeaked.length} 个：${lockedLeaked.join('、') || '无'}`,
);
// ★★★ 回退的核心断言：受保护但**不锁**的那 4 个现在**能被收起** ★★★
//   （2026-12-05 task-52 加的「5 个永不收起」已随 2026-12-06 task-56 回退删掉。）
const REVERTIBLE = ['edit', 'write', 'todo_write', 'skill'];
const stillKept = REVERTIBLE.filter((name) => !noneDeny.includes(name));
check(
  `受保护但不锁的那 4 个（${REVERTIBLE.join('、')}）「一个都不勾」时**被收**（2026-12-06 task-56 回退）`,
  stillKept.length === 0,
  '4 个都在 deny 名单里',
  `没被收的有 ${stillKept.length} 个：${stillKept.join('、') || '无'} ｜ deny=${JSON.stringify(noneDeny)}`,
);
check(
  `保护名单里没被勾选的工具全部被收（${uncheckedProtected.length} 个：${uncheckedProtected.join('、')}）`,
  uncheckedProtected.length > 0 && notDeniedWhenUnchecked.length === 0,
  notDeniedWhenUnchecked.length
    ? `没被收：${notDeniedWhenUnchecked.join('、')}（保护名单还在当第二道关卡）`
    : (uncheckedProtected.length === 0 ? '待判定的工具一个都没有（这条断言会空转）' : ''),
);

// P10 · ★★★ 「写死的宿主内置工具表」不许复活（2026-12-07 task-1 把它整条删了） ★★★
//   ★ 这两条**取代**的是「结构性常驻名单由那张写死的表推导」，并且**加强**：
//     · ① 源码钉子：那张表（或换了个名字的同类表）再加回 lib/packages.js ⇒ 立刻红；
//     · ② 运行时钉子：任何地方（不只 lib/packages.js）让某个工具「无论勾没勾都收不掉」⇒ 立刻红。
//   ★ 一个都不许放宽：两条都只加不减，原来的断言一条没动。
// ① 源码钉子：lib/packages.js 的**代码**里不许再有「HOST_…TOOLS」形状的写死表，
//    也不许再有 alwaysResident 这个标记（注释里的历史说明不算 —— 先把注释剥掉）。
const PACKAGES_SRC = fs.readFileSync(new URL('../lib/packages.js', import.meta.url), 'utf8');
const PACKAGES_CODE = PACKAGES_SRC
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:"'`])\/\/[^\n]*/gm, '$1');
const RESURRECTED_NAMES = [...new Set(
  [...PACKAGES_CODE.matchAll(/\bHOST_[A-Z0-9_]*TOOLS\b/g)].map((m) => m[0]),
)];
if (PACKAGES_CODE.includes('alwaysResident')) RESURRECTED_NAMES.push('alwaysResident');
check(
  'lib/packages.js 里没有写死的「宿主内置工具」表（写死表复活 ⇒ 这里红）',
  RESURRECTED_NAMES.length === 0,
  `又出现了：${RESURRECTED_NAMES.join('、') || '无'}`,
);
// ② 运行时钉子：「一个都不勾」时，deny 名单之外**活下来**的只能是被锁住的那几个。
//    ⇒ 「结构性常驻」只有锁名单这一个出处；谁让别的工具收不掉（写死表复活）这里就红。
const SURVIVED_WHEN_UNCHECKED = FAKE_TOOLS.filter((name) => !noneDeny.includes(name));
const UNEXPECTED_SURVIVORS = SURVIVED_WHEN_UNCHECKED.filter((name) => !LOCKED.has(name));
check(
  `「一个都不勾」时活下来的只有锁住的那几个（结构性常驻没有别的出处：${[...LOCKED].join('、')}）`,
  UNEXPECTED_SURVIVORS.length === 0,
  `不该活却活着的：${UNEXPECTED_SURVIVORS.join('、') || '无'} ｜ 活着的全部：${SURVIVED_WHEN_UNCHECKED.join('、')}`,
);

// ── 读数（给人看） ────────────────────────────────────────────────────
console.log('');
console.log(`读数：假工具表 ${FAKE_TOOLS.length} 个 · deny 名单 ${deny.length} 个 · 保护集合 ${PROTECTED_BY_POLICY.length} 个`);
console.log(`  deny = ${JSON.stringify(deny)}`);
console.log(`  保护集合 = ${JSON.stringify(PROTECTED_BY_POLICY)}`);
console.log(`  主代理作用域 deny = ${JSON.stringify(mainDeny)}`);
console.log(`  展开警告 ${warnings.length} 条（假工具表里没有那些包的工具，属预期）`);

finish('verify-protect');

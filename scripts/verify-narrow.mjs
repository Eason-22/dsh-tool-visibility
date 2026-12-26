#!/usr/bin/env node
/**
 * scripts/verify-narrow.mjs —— 收窄自检：在**真正生效**的那条路上验。
 *
 * 这条验证证明什么：
 *   插件真正收窄工具靠的是 `computeDenyList`（lib/index.js）算出的 deny 名单，
 *   再由宿主在**会话作用域**上执行 `tools.restrict({ deny })`。
 *   ★ 这条路是唯一真生效的路：早先那条「组装时裁剪」的路在真机上永久降级
 *     （宿主给过来的组装数据里没有工具清单），已于 2026-12 整条删掉。
 *   本脚本因此**直接验 computeDenyList**：给它一个假的会话作用域 ctx，
 *   断言它算出来的 deny 名单是对的。
 *
 * 失败意味着什么：
 *   要么该收的不收（token 白花），要么不该收的收了（会话当场失去行动能力 —— 真机上发生过）。
 *
 * ★ 为什么用假数据（硬要求）：
 *   `scopeCtx.tools.view(agent).restrictableNames` 由本脚本自造（见 FAKE_TOOLS），
 *   真机工具表会变 ⇒ 读真机数据的自检必然不稳定。
 *   归属（工具属于哪个包）在自检进程里只可能来自**本脚本自带的固定夹具**
 *   （FIXED_OWNERSHIP，见下）：进程内的归属缓存（ownerCache）与磁盘缓存在这个进程里都是空的
 *   —— 本脚本会断言这一点（断言 N1），所以判定结果与真机无关。
 *   ★ 固定夹具是**必须**的：归属是从模块级槽位读的，槽位空 ⇒ 工具算不出归属 ⇒ 被当独立工具
 *     ⇒ 独立工具那一类在「存过配置」档是空的 ⇒ 被收 ⇒ 保护工具被误伤。
 *     不装夹具的话，这条自检验的是「自检进程里啥都没有」的假象，不是真机行为。
 *
 * ★ 已知答案（假数据长什么样 ⇒ 名单应该长什么样）：
 *   · zz_fake_cold_a / zz_fake_cold_b —— 统计里没有它们 ⇒ **必须被收**（控制组：证明 deny 名单不是空的）
 *   · zz_fake_hot_by_stats —— 统计里调用很多 ⇒ 不许被收
 *   · zz_fake_resident_by_tool —— 显式常驻名单里 ⇒ 不许被收
 *   · zz_fake_resident_by_package —— 归属被指定成常驻包 ⇒ 不许被收
 *   · edit、write、todo_write、ask_user_question、skill、ops_ 族、subagent、team_task_ 族、send_message
 *     —— 保护名单 ⇒ 一个都不许被收
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeDenyList } from '../lib/index.js';
import { normalizeConfig, normalizeLearned, isProtectedToolName } from '../lib/policy.js';
import { ownerCacheCount, setRuntimeOwnership } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-narrow.mjs' });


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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-verify-narrow-'));
process.on('exit', () => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
});

/* ── 假数据：工具表（**不读真机**） ──────────────────────────────────── */

/**
 * 假工具表：本自检用的**已知答案**的工具名清单。
 * 每一类都在下面写清「为什么它该被收 / 不该被收」。
 */
const FAKE_TOOLS = [
  // ① 宿主原生保护工具（PROTECT_HOST_TOOLS）
  'edit', 'write', 'todo_write', 'ask_user_question', 'skill',
  // ② 宿主原生工具族前缀（PROTECT_HOST_PREFIXES：ops_）
  'ops_bash', 'ops_grep',
  // ③ 宿主点名「始终常驻」的内置工具（HOST_BUILTIN_TOOLS.alwaysResident）
  'subagent', 'subagent_fork', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'send_message', 'wait_agent', 'list_agents',
  // ④ 按包展开的保护集（归属来自 lib/packages.js 的静态表：dsh-goal-contract）
  'create_goal', 'get_goal', 'update_goal',
  // ⑤ 我们自己的元工具（结构上永不收：收了就再也找不回被收的工具）
  //    ★ status 工具已整条删掉（task-113）⇒ 这里只剩 list / invoke 两个。
  //      「元工具永不被收」这条断言**没有**被删掉 —— 由下面 OWN_META_TOOLS
  //      里**还存在的**那两个继续守（见 N7 那条）。
  'tool_visibility_list', 'tool_visibility_invoke',
  // ⑥ 常驻包的工具（归属用 packageOverrides 造 ⇒ 与真机无关）
  'zz_fake_resident_by_package',
  // ⑦ 显式常驻名单里的工具
  'zz_fake_resident_by_tool',
  // ⑧ 统计上高频的**两个**工具：统计**完全一样**，**只有勾选不同** ——
  //    这是「只有勾选决定常驻」的**配对对照**（守在 N4 / N4a 两条断言上）。
  //      zz_fake_hot_by_stats     —— 被用户勾选 ⇒ 常驻
  //      zz_fake_hot_not_selected —— **没被勾选** ⇒ 照样要收
  //    ★ 光有「被勾选的那个」守不住口径（它两个条件都满足）——
  //      除非把「没勾选的那个」也放进来，否则谁把统计接回可见性都没人发现。
  'zz_fake_hot_by_stats',
  'zz_fake_hot_not_selected',
  // ⑨ 该被收的低频工具（**控制组**：deny 名单里必须真的有它们）
  'zz_fake_cold_a', 'zz_fake_cold_b',
];

/** 保护名单工具（按 lib/policy.js 的唯一判定实现算出来，不手抄名单）。 */
const PROTECTED_BY_POLICY = FAKE_TOOLS.filter((name) => isProtectedToolName(name));

/**
 * 我们自己的元工具（lib/index.js 的 OWN_TOOL_NAMES：结构上永不收）。
 * ★ 与 lib/index.js 的 OWN_TOOL_NAMES **一一对应**：那边删掉了 status 工具
 *   （task-113），这边同步删掉 ⇒ 这条「元工具永不被收」的断言守的是
 *   **还存在的**那两个（list / invoke），不是「没人守了」。
 */
const OWN_META_TOOLS = ['tool_visibility_list', 'tool_visibility_invoke'];

/** 「永不该被收」的全集 = 保护名单 ∪ 我们的元工具。 */
const NEVER_HIDDEN = [...new Set([...PROTECTED_BY_POLICY, ...OWN_META_TOOLS])];

/** 约定「这一轮必须被收」的低频工具（控制组）。 */
const MUST_DENY = ['zz_fake_cold_a', 'zz_fake_cold_b'];

/** 约定「这一轮不许被收」的工具（各自不在收起名单里 ⇒ 常驻）。 */
const MUST_KEEP = [
  'zz_fake_resident_by_package',   // 不在收起名单里（它的归属是 dsh-ops）
  'zz_fake_resident_by_tool',      // 不在收起名单里
  'zz_fake_hot_by_stats',          // 不在收起名单里（统计上调用很多也不影响）
];

/* ── 假数据：配置 / 统计 / 作用域 ctx / 代理 ─────────────────────────── */

const BASE_CONFIG = {
  enabled: true,
  narrow: true,
  // ★★★ 收起名单口径（2026-12-07 task-29）：**唯一真相** = hiddenTools。
  //   里面点名的工具**被收起**（deny 名单里有它）；
  //   名单外的工具**一律常驻**（不在里面 = 常驻）。
  //   ⇒ 夹具里「该收的那几个」直接点名进来，**不再有**「先勾常驻、再取补集」那一步。
  //   ★ 这份夹具把保护工具 / 元工具 / 归属包工具 / 显式点名工具**全部留在名单外**
  //     ⇒ 它们常驻（N4 / N5 / N6 / N7 守的就是这个）。
  hiddenTools: [
    'zz_fake_cold_a',            // ⑨ 该被收的低频工具（控制组：deny 名单里必须真的有它们）
    'zz_fake_cold_b',
    'zz_fake_hot_not_selected',  // ⑧ 统计上高频但**进了收起名单** ⇒ 照样要收（见 N4a）
  ],
  packageOverrides: { zz_fake_resident_by_package: 'dsh-ops' },
  mainAgentReadOnly: true,
  mainAgentHidden: ['edit', 'write'],
  // 数据目录指到临时目录 ⇒ 本地退路配置也读不到真机的
  dataDir: tempDir,
};

const FAKE_LEARNED = {
  generatedAt: '2026-01-01T00:00:00.000Z',
  windowDays: 7,
  totalSessions: 100,
  tools: {
    // ★ 两个高频工具的统计**完全一样**（calls 500 / sessions 80 —— 统计上很热）——
    //   唯一的差别是「勾没勾」⇒ 可见性的差别只可能来自勾选，不可能来自统计。
    zz_fake_hot_by_stats: { calls: 500, sessions: 80 },
    zz_fake_hot_not_selected: { calls: 500, sessions: 80 },
  },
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
 * 一份**确定**的工具归属表。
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

/* ── 断言 ────────────────────────────────────────────────────────────── */

console.log('verify-narrow：在真正生效的收窄路径（computeDenyList → tools.restrict）上验');
console.log('');

// N1 · 自检不读真机数据：归属缓存必须是空的（进程内的 ownerCache 只在插件启动时装）。
check(
  '归属缓存在自检进程里是空的（判定只可能用静态表 ⇒ 结果与真机无关）',
  ownerCacheCount() === 0,
  `ownerCacheCount()=${ownerCacheCount()}（不为 0 说明自检读到了真机归属，自检会不稳定）`,
);

// 主场景：假 ctx + 假统计。
const { runtime, warnings } = makeRuntime();
const scopeCtx = makeScopeCtx();
const computed = computeDenyList(runtime, scopeCtx, FAKE_SUBAGENT);
const deny = Array.isArray(computed.deny) ? computed.deny : [];

// N2 · 算得出名单（没有 error）。
check(
  'computeDenyList 在假 ctx 上算出 deny 名单（没有 error）',
  !computed.error,
  computed.error ? `error=${computed.error}` : '',
);

// N3 · 【控制组】该收的低频工具**确实**在 deny 名单里。
//   ★ 这条是「断言不是空转」的证据：deny 名单为空的话，上面所有「不在 deny 里」都会假绿。
const missingFromDeny = MUST_DENY.filter((name) => !deny.includes(name));
check(
  `该收的低频工具确实被收进 deny 名单（${MUST_DENY.join('、')}）`,
  missingFromDeny.length === 0,
  missingFromDeny.length ? `没被收：${missingFromDeny.join('、')}` : '',
);

// N4 · 被用户勾选的工具不许被收（它统计上热不热都一样：常驻靠的是**勾选**）。
//   ★ 口径（2026-12-04 task-105，用户拍板）：可见性**只由勾选决定**，统计**完全不参与**
//     （lib/index.js 的 computeDenyList 明确不再并入 decision.resident）。
//   ★ 这条守的是「**勾了**就常驻」；守「**没勾就不常驻**」的是 N4a，
//     守「**统计怎么变都不影响可见性**」的是 N4b。
//   ⚠ 光有这一条**守不住**口径：夹具里它既被勾选又统计高频 ⇒
//     就算有人把统计偷偷接回可见性，这条照样绿（它两个条件都满足）。
const hotDenied = ['zz_fake_hot_by_stats'].filter((name) => deny.includes(name));
check(
  '不在收起名单里的工具不在 deny 名单里（常驻靠的是不在收起名单里，不是它统计上热不热）',
  hotDenied.length === 0,
  hotDenied.length ? `被收了：${hotDenied.join('、')}` : '',
);

// N4a · ★★ 统计上高频、**但没被勾选**的工具 ⇒ 必须被收。
//   ★ 这是口径的**配对对照**：N4a 与 N4 的两个夹具**统计完全一样**
//     （calls 500 / sessions 80 —— 统计上很热），
//     唯一的差别是「勾没勾」⇒ 可见性的差别只可能来自勾选，**不可能来自统计**。
//   ★ 旧口径（统计参与可见性）下，它会因为「高频」而常驻 ⇒ 这条断言当场变红。
const hotNotSelected = ['zz_fake_hot_not_selected'].filter((name) => !deny.includes(name));
check(
  '统计上高频、但被写进收起名单的工具照样被收进 deny 名单（统计不参与可见性）',
  hotNotSelected.length === 0,
  hotNotSelected.length ? `没被收（统计把它保住了？）：${hotNotSelected.join('、')}` : '',
);

// N4b · ★★ 同一份勾选 + 两份**完全相反**的统计 ⇒ deny 名单**逐名相同**。
//   ★ 这是口径最直接的形式：把统计整个换掉，可见性不许动一个名字。
//   ★ 两份统计取两个极端：全部工具都「极热」（若统计参与 ⇒ deny 应为空）
//     与全部工具都「极冷」（若统计参与 ⇒ deny 应几乎全满）。两份必须一模一样。
const uniformLearned = (calls, sessions) => ({
  generatedAt: '2026-01-01T00:00:00.000Z',
  windowDays: 7,
  totalSessions: 100,
  tools: Object.fromEntries(FAKE_TOOLS.map((name) => [name, { calls, sessions }])),
});
const denyWithLearned = (learned) => [...(computeDenyList(
  makeRuntime({ learned }).runtime, scopeCtx, FAKE_SUBAGENT,
).deny ?? [])].sort();
const baseDenySorted = [...deny].sort();
const allHotDeny = denyWithLearned(uniformLearned(9999, 99));
const allColdDeny = denyWithLearned(uniformLearned(0, 0));
const sameList = (a, b) => a.length === b.length && a.every((name, i) => name === b[i]);
check(
  '统计整个换成「每个工具都极热」或「每个工具都极冷」⇒ deny 名单逐名不变（统计完全不参与可见性）',
  sameList(baseDenySorted, allHotDeny) && sameList(baseDenySorted, allColdDeny),
  `基准 ${baseDenySorted.length} 个 ｜ 全热 ${allHotDeny.length} 个 ｜ 全冷 ${allColdDeny.length} 个`
    + ` ｜ 全热与基准差=${allHotDeny.filter((n) => !baseDenySorted.includes(n)).join('、') || '无'}`
    + ` ｜ 全冷与基准差=${allColdDeny.filter((n) => !baseDenySorted.includes(n)).join('、') || '无'}`,
);

// N5 · 不在收起名单里的工具不许被收（它的归属是 dsh-ops，但**包不参与判定**）。
const pkgDenied = ['zz_fake_resident_by_package'].filter((name) => deny.includes(name));
check(
  '不在收起名单里的工具不在 deny 名单里（哪怕它有归属包）',
  pkgDenied.length === 0,
  pkgDenied.length ? `被收了：${pkgDenied.join('、')}` : '',
);

// N6 · 不在收起名单里的工具不许被收（老口径的「显式常驻名单」已被收起名单取代）。
const toolDenied = ['zz_fake_resident_by_tool'].filter((name) => deny.includes(name));
check(
  '不在收起名单里的工具不在 deny 名单里（没有第二份「显式常驻名单」在起作用）',
  toolDenied.length === 0,
  toolDenied.length ? `被收了：${toolDenied.join('、')}` : '',
);

// N7 · 保护名单 + 我们的元工具：一个都不许出现在 deny 名单里。
const leaked = NEVER_HIDDEN.filter((name) => deny.includes(name));
check(
  `保护名单与元工具一个都不在 deny 名单里（共 ${NEVER_HIDDEN.length} 个：${NEVER_HIDDEN.join('、')}）`,
  leaked.length === 0,
  leaked.length ? `被收的有：${leaked.join('、')}` : '',
);

// N8 · deny 名单里的每个名字都必须在 restrictableNames 内。
//   ★ 宿主只接受全局层（restrictableNames）里的名字，陌生名字会让 restrict 直接抛错。
const unknown = deny.filter((name) => !FAKE_TOOLS.includes(name));
check(
  'deny 名单里的每个名字都在 restrictableNames 内（宿主只认这些名字）',
  unknown.length === 0,
  unknown.length ? `不认识的名字：${unknown.join('、')}` : '',
);

// N9 · 逃生口：narrow:false ⇒ 一个都不许收。
const narrowOff = makeRuntime({ config: { narrow: false } });
const narrowOffComputed = computeDenyList(narrowOff.runtime, scopeCtx, FAKE_SUBAGENT);
check(
  'narrow:false（逃生口）⇒ deny 名单为空（一个都不收）',
  !narrowOffComputed.error && Array.isArray(narrowOffComputed.deny) && narrowOffComputed.deny.length === 0,
  `deny=${JSON.stringify(narrowOffComputed.deny ?? null)} error=${narrowOffComputed.error ?? '(无)'}`,
);

// N10 · fail-safe：**收起名单是空的** ⇒ 一个都不许收（宁可少省 token，绝不误收）。
//   ★ 口径（2026-12-07 task-29）：收起名单是唯一真相，**空名单 = 一个都不收起**
//     （= 全部常驻）。所以这条 fail-safe 的前提是「收起名单为空」，
//     而不是「有没有统计数据」—— 统计早已不参与可见性（见 N4a / N4b 的口径说明）。
//     这里两条一起置空（收起名单为空 + 没有统计数据），验「最保守的那种情况」。
const noSelection = makeRuntime({ config: { hiddenTools: [] }, learned: null });
const noSelectionComputed = computeDenyList(noSelection.runtime, scopeCtx, FAKE_SUBAGENT);
check(
  '收起名单为空（且没有统计数据）⇒ deny 名单为空（fail-safe：一个都不收）',
  !noSelectionComputed.error && Array.isArray(noSelectionComputed.deny) && noSelectionComputed.deny.length === 0,
  `deny=${JSON.stringify(noSelectionComputed.deny ?? null)} error=${noSelectionComputed.error ?? '(无)'}`,
);

// N11 · 坏 ctx 不许抛错：算不出就返回 error（fail-open 的前提：这一轮不收窄，而不是会话崩掉）。
const brokenCases = [
  ['会话 ctx 上没有 tools 服务', {}],
  ['tools.view 抛错', { tools: { view: () => { throw new Error('boom'); } } }],
  ['可收工具为空', { tools: { view: () => ({ restrictableNames: [] }) } }],
];
for (const [label, badCtx] of brokenCases) {
  let result = null;
  let threw = null;
  try {
    result = computeDenyList(runtime, badCtx, FAKE_SUBAGENT);
  } catch (error) {
    threw = error;
  }
  check(
    `坏 ctx（${label}）⇒ 返回 error 而不是抛错`,
    threw === null && !!result && typeof result.error === 'string' && result.error.length > 0,
    threw ? `抛了：${threw}` : `result=${JSON.stringify(result)}`,
  );
}

// ── 读数（给人看） ────────────────────────────────────────────────────
console.log('');
console.log(`读数：假工具表 ${FAKE_TOOLS.length} 个 · deny 名单 ${deny.length} 个 · 保护/元工具 ${NEVER_HIDDEN.length} 个`);
console.log(`  deny = ${JSON.stringify(deny)}`);
console.log(`  保护集合 = ${JSON.stringify(PROTECTED_BY_POLICY)}`);
console.log(`  展开警告 ${warnings.length} 条（假工具表里没有那些包的工具，属预期）`);

finish('verify-narrow');

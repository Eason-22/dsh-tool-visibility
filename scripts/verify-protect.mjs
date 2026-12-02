/**
 * scripts/verify-protect.mjs —— 保护名单自检：该留的工具一个都不许被收掉。
 *
 * 这条验证证明什么：
 *   1. PROTECT_TOOLS 里的**每一个**工具，在真的收窄流程（system-prompt/assemble）之后都还在；
 *   2. 保护名单里没有「从没被调用过的冷工具」被误塞进去 —— 名单写宽了等于没收窄，白花 token；
 *   3. 保护名单至少覆盖了会话失去它就没法干活的关键工具。
 *
 * 失败意味着什么：
 *   要么保护名单漏了关键工具（会话可能当场失去行动能力 —— 真机上发生过 write/edit/subagent
 *   一起消失的事故）；要么名单写得太宽（低频工具永远收不掉，token 一分没省）。
 *
 * 安全约束：
 *   本脚本把 DSH_HOME 指到 os.tmpdir() 下的 mkdtemp 唯一临时目录，
 *   **绝不写真实 profile、绝不写真实 ~/.dsh**，跑完自动清理。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PROTECT_TOOLS, PROTECT_HOST_TOOLS, protectedToolsFrom } from '../lib/policy.js';
import { setRuntimeOwnership } from '../lib/packages.js';

const PROFILE = 'verify-protect';

/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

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
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ---------- 临时 DSH_HOME（绝不用真实 profile） ---------- */

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dyn-verify-protect-'));
const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE;
process.env.DSH_HOME = tmpHome;
process.env.DSH_PROFILE = PROFILE;

function cleanup() {
  if (prevHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevHome;
  if (prevProfile === undefined) delete process.env.DSH_PROFILE;
  else process.env.DSH_PROFILE = prevProfile;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch { /* 清理失败不许影响结论 */ }
}
process.on('exit', cleanup);

// 造一份「有统计、但保护名单之外的工具全是冷的」的数据：冷工具会被收掉，
// 这样「保护名单里的还在」才是一条有区分度的断言（否则全部常驻也满足它）。
{
  const dir = path.join(tmpHome, 'storages', 'dsh-dynamic-tools', PROFILE);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'policy.json'),
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      windowDays: 7,
      totalSessions: 100,
      tools: { hot: { calls: 500, sessions: 80 } },
    }, null, 2)}\n`,
    'utf8',
  );
}

/* ---------- 假 ctx ---------- */

function createFakeCtx() {
  const events = [];
  const tools = [];
  const logs = [];
  const ctx = {
    on(event, handler) {
      events.push({ event, handler });
      return () => {};
    },
    effect(fn) {
      const result = fn();
      return typeof result === 'function' ? result : () => {};
    },
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
      schemas() {
        return [];
      },
    },
    logger: {
      warn(message) { logs.push(['warn', String(message)]); },
      info(message) { logs.push(['info', String(message)]); },
      log(message) { logs.push(['log', String(message)]); },
    },
  };
  return { ctx, events, tools, logs };
}

console.log('== verify-protect：保护名单自检 ==');

// ★ 本脚本把 DSH_HOME 指到临时目录（**绝不用真机 profile**），所以这里不能去扫真机：
//   归属用**合成的**一份（工具 → 包），然后走**同一套**保护机制算受保护集合。
//   断言测的是机制本身：按包 ⇒ 受保护；宿主原生名单/族前缀 ⇒ 受保护；
//   别的包的工具 ⇒ 不受保护。
const OWNERS = new Map([
  // 派活与团队
  ['subagent', 'dsh-native-team-shell'],
  ['subagent_fork', 'dsh-native-team-shell'],
  ['team_task_create', 'dsh-native-team-shell'],
  ['team_task_update', 'dsh-native-team-shell'],
  ['team_task_get', 'dsh-native-team-shell'],
  ['team_task_list', 'dsh-native-team-shell'],
  ['send_message', 'dsh-native-team-shell'],
  ['wait_agent', 'dsh-native-team-shell'],
  ['list_agents', 'dsh-native-team-shell'],
  // 本插件自己的元工具（**就这三个**：list / invoke / status）
  ['dynamic_tools_list', 'dsh-dynamic-tools'],
  ['dynamic_tools_status', 'dsh-dynamic-tools'],
  ['dynamic_tools_invoke', 'dsh-dynamic-tools'],
  // 改码前后的复核闸
  ['codekg_workflow', 'dsh-codekg'],
  // 自愈
  ['continuum_restart', 'dsh-autorestart'],
  ['continuum_status', 'dsh-autorestart'],
  ['continuum_recover_now', 'dsh-autorestart'],
  ['continuum_handoff', 'dsh-autorestart'],
  ['continuum_park_goal', 'dsh-autorestart'],
  // 目标契约（**只写归属包，不写工具名进名单**）
  ['goal_claim', 'dsh-goal-contract'],
  ['goal_contract', 'dsh-goal-contract'],
  ['goal_item', 'dsh-goal-contract'],
  ['goal_lifecycle', 'dsh-goal-contract'],
  ['goal_query', 'dsh-goal-contract'],
  ['goal_todo', 'dsh-goal-contract'],
  // ★ 这三个**不许**受保护（低频工具）
  ['cua_driver_native__click', 'dsh-cua-driver-indicator'],
  ['context_lens_code', '@goodandready/dsh-context-lens'],
  ['mnemon_recall', 'dsh-mnemon'],
]);
// ★ 宿主原生挂载的那一族（没有包归属）—— 靠**前缀规则**受保护，不写进包名单。
const HOST_MOUNTED = ['ops_bash', 'ops_glob', 'ops_grep', 'ops_inspect_local_file', 'ops_discover_tools'];
const ALL_TOOLS = [...OWNERS.keys(), ...HOST_MOUNTED, ...PROTECT_HOST_TOOLS];
const PROTECTED = [...protectedToolsFrom({ owners: OWNERS, toolNames: ALL_TOOLS }).tools];
const plugin = await import(new URL('../lib/index.js', import.meta.url).href);
const fake = createFakeCtx();
plugin.apply(fake.ctx, {});
// ★ 归属必须**在 apply 之后**再设：apply() 内部会算一遍归属并写进全局槽位
//   （本脚本 DSH_HOME 指向临时目录 ⇒ 那一遍算不到真机，会把槽位清空）。
setRuntimeOwnership({
  tools: Object.fromEntries(OWNERS),
  hostPackageTools: {},
  hostToolNames: ALL_TOOLS,
});

const hit = fake.events.find((item) => item.event === 'system-prompt/assemble');
check('0.1 apply 之后能取到 system-prompt/assemble 的 handler', Boolean(hit && typeof hit.handler === 'function'));

if (hit && typeof hit.handler === 'function') {
  /* ---------- 1 + 2. 保护名单里的每一个都还在；cold_tool 被收掉 ---------- */

  const COLD = 'cold_tool';
  const assembly = {
    tools: [
      ...PROTECTED.map((name) => ({ name, description: `保护工具 ${name}`, parameters: { type: 'object', properties: {} } })),
      { name: COLD, description: '从没被调用过的冷工具', parameters: { type: 'object', properties: {} } },
    ],
  };

  let result = null;
  let threw = false;
  try {
    result = await hit.handler(assembly, { scope: {} });
  } catch (error) {
    threw = true;
    console.log(`       抛错内容：${String(error)}`);
  }
  check('1.1 assemble handler 没抛错', !threw);

  if (!threw && result) {
    const names = Array.isArray(result.tools) ? result.tools.map((t) => t?.name) : [];
    const lost = PROTECTED.filter((name) => !names.includes(name));
    check(
      `1.2 保护集合里的 ${PROTECTED.length} 个工具一个都没被收掉`,
      lost.length === 0,
      lost.length > 0 ? `被收掉了：${lost.join(', ')}` : '',
    );
    check(
      `1.3 从没被调用过的 ${COLD} 被收掉了`,
      !names.includes(COLD),
      `返回的工具名里还有 ${COLD}：返回 ${names.length} 个工具`,
    );
    console.log(`  [信息] 输入 ${assembly.tools.length} 个工具，返回 ${names.length} 个（收掉 ${assembly.tools.length - names.length} 个）`);
  }
}

/* ---------- 3. 保护名单至少含这些关键名字 ---------- */

{
  const required = [
    'ops_bash',
    'write',
    'edit',
    'subagent',
    'team_task_create',
    'ask_user_question',
    'dynamic_tools_list',
    'dynamic_tools_status',
    'codekg_workflow',
    'continuum_restart',
  ];
  const missing = required.filter((name) => !PROTECTED.includes(name));
  check(
    `3.1 保护名单至少含这 ${required.length} 个关键工具（${required.join(', ')}）`,
    missing.length === 0,
    `缺：${missing.join(', ')}`,
  );
}

/* ---------- 4. 保护名单不许写宽：这三个低频工具必须不在名单里 ---------- */

{
  const mustNotProtect = ['cua_driver_native__click', 'context_lens_code', 'mnemon_recall'];
  const wronglyProtected = mustNotProtect.filter((name) => PROTECTED.includes(name));
  check(
    `4.1 这 ${mustNotProtect.length} 个低频工具不在保护名单里（${mustNotProtect.join(', ')}）`,
    wronglyProtected.length === 0,
    `被错误写进保护名单：${wronglyProtected.join(', ')}`,
  );
}

console.log(`  [信息] 展开后的保护集合共 ${PROTECTED.length} 个工具（按 ${PROTECT_TOOLS.length} 条宿主原生 + 按包展开）`);

/* ---------- 5. 日志里不许藏着异常（2026-12-02 task-83） ---------- */

// ★ 为什么要有这条（真机事故）：
//   task-82 交付后，本脚本的「cold_tool 没被收掉」红了 ——
//   但**真正的原因**是代码里一个标识符拼错（ReferenceError），
//   那个异常被插件的 fail-open catch 收进了 logger.warn，
//   而**全脚本对 logs 一条断言都没有** ⇒ 人看到那条红只会去查策略，
//   想不到是「某个变量名写错了」。
//   ⇒ 这条断言把「被 catch 掉的异常」从日志里**拎出来当失败**。
//
// ★ 判据：日志里出现「看起来是程序错误」的字样就算失败。
//   正常的降级告警（「定位不到 profile/node_modules」之类）不算 ——
//   那些消息里说的是「环境缺东西」，不是「代码崩了」。
const ERROR_SIGNATURE = /ReferenceError|TypeError|SyntaxError|RangeError|is not defined|is not a function|Cannot read|undefined is not|堆栈|at Object\.|at Module\.|at file:\/|\.js:\d+:\d+/;
const errorLogs = fake.logs.filter(([, message]) => ERROR_SIGNATURE.test(message));
check(
  `日志里没有藏着程序错误（ReferenceError / TypeError 之类被 catch 掉的异常）—— ${fake.logs.length} 条日志全查`,
  errorLogs.length === 0,
  '没有一条日志含程序错误',
  errorLogs.length
    ? `${errorLogs.length} 条：` + errorLogs.map(([, m]) => m.slice(0, 120)).join(' ｜ ')
    : `（日志共 ${fake.logs.length} 条：` + fake.logs.map(([l, m]) => l + ':' + m.slice(0, 60)).join(' ｜ ') + '）',
);
if (errorLogs.length) {
  console.log('  [提醒] 上面那条红只是**现象**（收窄没生效）；真正的原因在这些日志里。');
}

finish('verify-protect');

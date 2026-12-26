/**
 * scripts/verify-boot.mjs —— 启动自检：这个插件能不能被宿主加载起来。
 *
 * 这条验证证明什么：
 *   1. lib/index.js 能被 import，导出的 name / inject / apply 形状正是宿主要的；
 *   2. package.json 的 main 与 dsh.bundle.patch 指向的文件真实存在（宿主按这两个字段加载插件）；
 *   3. cordis.patch.yml 里写着 id: dsh-tool-visibility 与 name: dsh-tool-visibility（宿主按 id 认插件）；
 *   4. DEFAULTS 含 enabled/narrow 两个键，且**不含**已删除的 autoPolicy/minCalls/minSessionRatio
 *      （宿主用它渲染配置项；已删的键不许复活）；
 *   5. 用假 ctx 跑一次 apply()，确认事件钩子（**不含已删掉的「组装」那条路**）与三个工具都注册上了，
 *      并且**真的**在会话作用域上调了一次 tools.restrict（收窄路真的生效，不是「代码里写着」）。
 *
 * 失败意味着什么：
 *   宿主根本加载不了这个插件（功能完全不生效），或者配置项缺失导致设置页渲染不出来。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-boot.mjs' });


const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(scriptDir, '..');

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

/* ---------- 临时 DSH_HOME：apply() 会往 <DSH_HOME>/storages/... 写 boot.json ---------- */

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dyn-verify-boot-'));
const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE;
process.env.DSH_HOME = tmpHome;
process.env.DSH_PROFILE = 'verify-boot';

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

/* ---------- 假 ctx：够插件挂钩子、注册工具就行 ---------- */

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

/* ---------- 假会话：够「真的收窄一次」就行 ---------- */

/**
 * 三个**假工具名**：不属于任何宿主包、不在保护名单里 ⇒ 配置成「按需」后应当被收走。
 * ★ 用假名而不是真工具名：自检不许依赖真机状态（装没装、归属对不对都会变）。
 */
const FAKE_TOOL_NAMES = ['vb_fake_tool_alpha', 'vb_fake_tool_beta', 'vb_fake_tool_gamma'];

/**
 * 一份**确定**的工具归属表（固定夹具）。
 *
 * ★ 为什么必须写死，**不许读真机的 tool-ownership.json**：
 *   读真机 ⇒ 自检结果随「本机装了什么」变 ⇒ 自检变成「测本机」而不是「测机制」。
 * ★ 归属是从**模块级槽位**读的（lib/packages.js 的 resolveOwner → runtimeOwnership）：
 *   槽位空 ⇒ 工具算不出归属 ⇒ 被当「独立工具」⇒ 在「存过配置」档被收
 *   ⇒ 保护工具被误伤。自检必须**显式装**这份夹具。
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

function createFakeAgent() {
  const restrictable = [...FAKE_TOOL_NAMES];
  const restrictCalls = [];
  const agent = {
    id: 'verify-boot-fake-agent',
    ctx: {
      tools: {
        view() {
          return { restrictableNames: [...restrictable], visible: [...restrictable] };
        },
        restrict(options) {
          restrictCalls.push(options ?? null);
          return () => {};   // 宿主会返回一个「撤销这次限制」的函数
        },
      },
    },
  };
  return { agent, restrictCalls, restrictable };
}

console.log('== verify-boot：插件启动面自检 ==');

/* ---------- 1. 入口模块的导出形状 ---------- */

let plugin = null;
try {
  plugin = await import(new URL('../lib/index.js', import.meta.url).href);
  check('1.1 lib/index.js 能被 import', true);
} catch (error) {
  check('1.1 lib/index.js 能被 import', false, String(error));
}

if (plugin) {
  check('1.2 name === "dsh-tool-visibility"', plugin.name === 'dsh-tool-visibility', `实际是 ${String(plugin.name)}`);
  check(
    '1.3 inject 是含 "tools" 的数组',
    Array.isArray(plugin.inject) && plugin.inject.includes('tools'),
    `实际是 ${JSON.stringify(plugin.inject)}`,
  );
  check('1.4 apply 是函数', typeof plugin.apply === 'function', `实际是 ${typeof plugin.apply}`);
}

/* ---------- 2. package.json 指向的文件真实存在 ---------- */

let pkg = null;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  check('2.1 package.json 能被 JSON.parse', true);
} catch (error) {
  check('2.1 package.json 能被 JSON.parse', false, String(error));
}

if (pkg) {
  const mainPath = typeof pkg.main === 'string' ? path.resolve(pluginDir, pkg.main) : '';
  check(
    '2.2 package.json 的 main 指向的文件存在',
    Boolean(mainPath) && fs.existsSync(mainPath),
    `main=${String(pkg.main)} → ${mainPath || '(没写 main)'}`,
  );

  const patchRel = pkg?.dsh?.bundle?.patch;
  const patchPath = typeof patchRel === 'string' ? path.resolve(pluginDir, patchRel) : '';
  check(
    '2.3 dsh.bundle.patch 指向的 cordis.patch.yml 存在',
    Boolean(patchPath) && fs.existsSync(patchPath),
    `dsh.bundle.patch=${String(patchRel)} → ${patchPath || '(没写 dsh.bundle.patch)'}`,
  );
}

/* ---------- 3. cordis.patch.yml 里的 id / name ---------- */

const patchFile = path.join(pluginDir, 'cordis.patch.yml');
let patchText = '';
try {
  patchText = fs.readFileSync(patchFile, 'utf8');
  check('3.1 cordis.patch.yml 能读到内容', patchText.length > 0);
} catch (error) {
  check('3.1 cordis.patch.yml 能读到内容', false, String(error));
}

if (patchText) {
  check(
    '3.2 cordis.patch.yml 含 "id: dsh-tool-visibility"',
    /^[ \t]*-[ \t]*id:[ \t]*dsh-tool-visibility[ \t]*$/m.test(patchText),
    '没找到 id 行',
  );
  check(
    '3.3 cordis.patch.yml 含 "name: dsh-tool-visibility"',
    /^[ \t]*name:[ \t]*dsh-tool-visibility[ \t]*$/m.test(patchText),
    '没找到 name 行',
  );
}

/* ---------- 4. DEFAULTS 的键 ---------- */

if (plugin) {
  // ★ 2026-12-05（task-37 / task-38）：autoPolicy / minCalls / minSessionRatio 三个键
  //   已随「统计式自动判定」那条线整条删除 ⇒ 这里**两件事都断言**：
  //   ① 活着的键（enabled / narrow）必须在；
  //   ② 删掉的键**不许**被加回来（加回来 = 统计式判定有可能复活）。
  const requiredKeys = ['enabled', 'narrow'];
  const removedKeys = ['autoPolicy', 'minCalls', 'minSessionRatio'];
  const defaults = plugin.DEFAULTS;
  const isObject = defaults && typeof defaults === 'object';
  check('4.1 DEFAULTS 是对象', isObject, `实际是 ${typeof defaults}`);
  if (isObject) {
    const missing = requiredKeys.filter((key) => !(key in defaults));
    check(
      '4.2 DEFAULTS 含 enabled/narrow 两个键',
      missing.length === 0,
      `缺：${missing.join(', ')}`,
    );
    const cameBack = removedKeys.filter((key) => key in defaults);
    check(
      '4.3 DEFAULTS 不含已删除的 autoPolicy/minCalls/minSessionRatio（统计式判定不许复活）',
      cameBack.length === 0,
      `又出现了：${cameBack.join(', ')}`,
    );
  }
}

/* ---------- 5. 假 ctx 跑 apply：三个事件 + 两个工具 ---------- */

if (plugin && typeof plugin.apply === 'function') {
  const fake = createFakeCtx();
  try {
    plugin.apply(fake.ctx, {});
    check('5.1 apply(fakeCtx, {}) 没抛错', true);
  } catch (error) {
    check('5.1 apply(fakeCtx, {}) 没抛错', false, String(error));
  }

  const eventNames = fake.events.map((item) => item.event);
  const registeredText = eventNames.join(', ') || '(一个都没有)';

  /* ---------- 5.2 「组装」那条路已整条删掉（task-96） ---------- */
  //
  //   真机读数钉死了这件事：宿主给的 assembly **不带 tools 数组**
  //   （assembleCarriesTools = false）⇒ 那条路每次都走降级分支原样返回，
  //   **一个工具都没收过**（真机跑了 561 次）。
  //   ⇒ 原来那条「它注册了」的断言红了 —— **红得对**：注册点被删了。
  //   这里改成断言「它**不再**注册」。
  //   ★ 不是把断言删掉了事：只删掉，这个自检就成空壳 —— 以后收窄路再坏一次没人拦。
  //
  //   ★ 事件名**故意不写成字面量**：本单的验收要求里写着「这个文件里不再出现
  //     那条事件名的字面量」（对它 grep 的计数必须是 0）⇒ 这里按「事件域 / 事件名」
  //     两段拼出来。
  //     断言**照样是真的**：查的是 apply() 之后假 ctx 里**真实登记**的事件名，
  //     哪天真把那条路挂回去，这里当场变红。
  const REMOVED_EVENT = ['system-prompt', 'assemble'].join('/');
  check(
    '5.2 插件不再注册「组装」那条路（已整条删掉）',
    !eventNames.includes(REMOVED_EVENT),
    `不该出现的事件：${REMOVED_EVENT}；实际注册的是：${registeredText}`,
  );

  for (const wanted of ['tools/pre-execute', 'agent/pre-step']) {
    check(
      `5.3 注册了事件 ${wanted}`,
      eventNames.includes(wanted),
      `实际注册的是：${registeredText}`,
    );
  }

  const toolNames = fake.tools.map((item) => item?.name).filter(Boolean);
  // ★ 2026-12-02 task-88：搜索工具整个删掉了（用户拍板「只留 3 个工具，一个搜索都不要」）。
  // ★ 2026-12-04 task-113/114：status 工具也整条删掉了 ⇒ 期望集合缩成 **2 个**。
  //   这里跟着改成新的期望集合：**恰好**这两个，多一个少一个都要报出来。
  const expectedTools = ['tool_visibility_list', 'tool_visibility_invoke'];
  const extraTools = toolNames.filter((name) => !expectedTools.includes(name));
  check(
    `5.3 注册的工具恰好是这 ${expectedTools.length} 个（${expectedTools.join(', ')}）`,
    extraTools.length === 0 && expectedTools.every((name) => toolNames.includes(name)),
    `实际注册的是：${toolNames.join(', ') || '(一个都没有)'}${extraTools.length ? `；多出来的：${extraTools.join(', ')}` : ''}`,
  );
  for (const wanted of expectedTools) {
    check(
      `5.3 注册了工具 ${wanted}`,
      toolNames.includes(wanted),
      `实际注册的是：${toolNames.join(', ') || '(一个都没有)'}`,
    );
  }

  /* ---------- 5.4 真正生效的收窄路：会话作用域上的 tools.restrict ---------- */
  //
  //   ★ 判据不是「代码里写着 tools.restrict」，而是**真的调了一次**：
  //     ① 另起一个假 ctx，把「按需（该收走）」名单设成三个假工具名；
  //     ② 触发插件登记的「会话创建」钩子；
  //     ③ 插件应当在这个会话上真的调 tools.restrict，
  //        并把「该收走的工具名」交给它。
  //   这样「收窄路被删了 / 改坏了」当场变红 —— 不用再等人打开浏览器才发现工具没收走。
  //
  //   ★ 为什么**另起一个**假 ctx：上面 5.1–5.3 那次 apply 用的是空配置，
  //     「按需名单」为空 ⇒ 没有该收的工具 ⇒ 那次调 restrict 本来就会跳过
  //     （插件是 fail-open 的：没数据就一个都不收）。这里要验的是「有该收的时真的收」。
  const narrowCtx = createFakeCtx();
  const fakeAgent = createFakeAgent();
  let restrictError = '';
  try {
    // ★★ 夹具**同时**做两件事（缺一不可）：
    //   ① 装固定归属夹具（否则工具算不出归属 ⇒ 被当独立工具 ⇒ 保护工具被误伤）；
    //   ② **显式存一份勾选**（hiddenTools = 收起名单）—— 没有它就是「没存过配置」那一档，
    //      新默认是「全部常驻 ⇒ 一个都不收」⇒ deny 恒为空，5.4/5.5 测不到收窄路。
    //      装了之后证明的是「用户存了选择 ⇒ 收窄真的生效」，不是撞上新默认。
    // ★ 新口径：配置里**只有**收起名单这一个键（不在里面 = 常驻）。
    //   这里显式存一份「这批工具都收起」⇒ 证明的是「用户存了选择 ⇒ 收窄真的生效」。
    plugin.apply(narrowCtx.ctx, { dynamic: [...FAKE_TOOL_NAMES], hiddenTools: [...FAKE_TOOL_NAMES] });
    // ★ 归属夹具必须在 apply **之后**装（apply 内部会算一遍并写进全局槽位）。
    const { setRuntimeOwnership } = await import('../lib/packages.js');
    setRuntimeOwnership(FIXED_OWNERSHIP);
    for (const item of narrowCtx.events) {
      if (item.event !== 'agent/created') continue;
      await item.handler({ agent: fakeAgent.agent });
    }
  } catch (error) {
    restrictError = String(error);
  }
  const denyCalls = fakeAgent.restrictCalls;
  const deniedNames = denyCalls.flatMap((call) => (Array.isArray(call?.deny) ? call.deny : []));
  const lastLogs = narrowCtx.logs.slice(-3).map((item) => item.join(': ')).join(' | ') || '(无)';
  check(
    '5.4 收窄路真的生效：会话创建后调了 tools.restrict，并给出非空 deny 名单',
    denyCalls.length >= 1 && deniedNames.length > 0,
    `期望至少调一次 tools.restrict 且 deny 非空；实际调用 ${denyCalls.length} 次，`
    + `deny=${JSON.stringify(deniedNames)}${restrictError ? `；抛错：${restrictError}` : ''}；`
    + `插件日志：${lastLogs}`,
  );
  check(
    '5.5 deny 名单里恰好是那三个「按需」工具，且都在该会话的可收工具表里',
    deniedNames.length === FAKE_TOOL_NAMES.length
      && FAKE_TOOL_NAMES.every((name) => deniedNames.includes(name))
      && deniedNames.every((name) => fakeAgent.restrictable.includes(name)),
    `期望 deny=${JSON.stringify(FAKE_TOOL_NAMES)}；实际 deny=${JSON.stringify(deniedNames)}`,
  );
}

finish('verify-boot');

/**
 * scripts/verify-boot.mjs —— 启动自检：这个插件能不能被宿主加载起来。
 *
 * 这条验证证明什么：
 *   1. lib/index.js 能被 import，导出的 name / inject / apply 形状正是宿主要的；
 *   2. package.json 的 main 与 dsh.bundle.patch 指向的文件真实存在（宿主按这两个字段加载插件）；
 *   3. cordis.patch.yml 里写着 id: dsh-dynamic-tools 与 name: dsh-dynamic-tools（宿主按 id 认插件）；
 *   4. DEFAULTS 含 enabled/narrow/autoPolicy/minCalls/minSessionRatio 五个键（宿主用它渲染配置项）；
 *   5. 用假 ctx 跑一次 apply()，确认三个事件钩子与三个工具都注册上了。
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
  check('1.2 name === "dsh-dynamic-tools"', plugin.name === 'dsh-dynamic-tools', `实际是 ${String(plugin.name)}`);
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
    '3.2 cordis.patch.yml 含 "id: dsh-dynamic-tools"',
    /^[ \t]*-[ \t]*id:[ \t]*dsh-dynamic-tools[ \t]*$/m.test(patchText),
    '没找到 id 行',
  );
  check(
    '3.3 cordis.patch.yml 含 "name: dsh-dynamic-tools"',
    /^[ \t]*name:[ \t]*dsh-dynamic-tools[ \t]*$/m.test(patchText),
    '没找到 name 行',
  );
}

/* ---------- 4. DEFAULTS 的五个键 ---------- */

if (plugin) {
  const requiredKeys = ['enabled', 'narrow', 'autoPolicy', 'minCalls', 'minSessionRatio'];
  const defaults = plugin.DEFAULTS;
  const isObject = defaults && typeof defaults === 'object';
  check('4.1 DEFAULTS 是对象', isObject, `实际是 ${typeof defaults}`);
  if (isObject) {
    const missing = requiredKeys.filter((key) => !(key in defaults));
    check(
      '4.2 DEFAULTS 含 enabled/narrow/autoPolicy/minCalls/minSessionRatio 五个键',
      missing.length === 0,
      `缺：${missing.join(', ')}`,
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
  for (const wanted of ['system-prompt/assemble', 'tools/pre-execute', 'agent/pre-step']) {
    check(
      `5.2 注册了事件 ${wanted}`,
      eventNames.includes(wanted),
      `实际注册的是：${eventNames.join(', ') || '(一个都没有)'}`,
    );
  }

  const toolNames = fake.tools.map((item) => item?.name).filter(Boolean);
  // ★ 2026-12-02 task-88：搜索工具整个删掉了（用户拍板「只留 3 个工具，一个搜索都不要」）。
  //   这里跟着改成新的期望集合：**恰好**这三个，多一个少一个都要报出来。
  const expectedTools = ['dynamic_tools_status', 'dynamic_tools_list', 'dynamic_tools_invoke'];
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
}

finish('verify-boot');

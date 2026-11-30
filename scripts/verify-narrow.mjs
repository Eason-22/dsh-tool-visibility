/**
 * scripts/verify-narrow.mjs —— 真收窄行为自检：用假 ctx 跑一遍 system-prompt/assemble。
 *
 * 这条验证证明什么：
 *   1. 有统计数据时，低频工具真的会被从模型可见列表里收掉，保护工具与热工具留在原地；
 *   2. assemble handler 遇到畸形 assembly（tools 为 null / 没有 tools / 整个是 null）
 *      **原样返回、一个字节都不改**，而且不抛错；
 *   3. 统计数据读不出来时（policy.json 读不到 / 是坏 JSON）**fail-open**：
 *      一个工具都不许少 —— 这是本插件最硬的安全底线。
 *
 * 失败意味着什么：
 *   要么该收的不收（token 白花），要么不该收的收了（会话当场失去行动能力 —— 真机上发生过）。
 *
 * 安全约束：
 *   本脚本会把 DSH_HOME 指到 os.tmpdir() 下的 mkdtemp 唯一临时目录，
 *   **绝不写真实 profile、绝不写真实 ~/.dsh**，跑完自动清理。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROFILE = 'verify-narrow';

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

/* ---------- 临时目录（绝不用真实 DSH_HOME / profile） ---------- */

const tempHomes = [];
const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE;

function makeTempHome(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

function cleanup() {
  if (prevHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevHome;
  if (prevProfile === undefined) delete process.env.DSH_PROFILE;
  else process.env.DSH_PROFILE = prevProfile;
  for (const dir of tempHomes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 清理失败不许影响结论 */ }
  }
}
process.on('exit', cleanup);

/** 在指定的 DSH_HOME 下写一份 policy.json（形状与 scripts/audit-tools.mjs 的产物一致）。 */
function writePolicy(home, tools) {
  const dir = path.join(home, 'storages', 'dsh-dynamic-tools', PROFILE);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'policy.json');
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      windowDays: 7,
      totalSessions: 100,
      tools,
    }, null, 2)}\n`,
    'utf8',
  );
  return file;
}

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

/** 从假 ctx 里取出某个事件的 handler；取不到返回 null。 */
function handlerOf(fake, event) {
  const hit = fake.events.find((item) => item.event === event);
  return hit ? hit.handler : null;
}

console.log('== verify-narrow：真收窄行为自检 ==');

const plugin = await import(new URL('../lib/index.js', import.meta.url).href);

/* ---------- 1 + 2. 有统计数据时真的收窄 ---------- */

{
  const home = makeTempHome('dsh-dyn-verify-narrow-');
  process.env.DSH_HOME = home;
  process.env.DSH_PROFILE = PROFILE;
  writePolicy(home, { hot: { calls: 500, sessions: 80 } });

  const fake = createFakeCtx();
  plugin.apply(fake.ctx, {});

  const handler = handlerOf(fake, 'system-prompt/assemble');
  check('1.1 apply 之后能取到 system-prompt/assemble 的 handler', typeof handler === 'function');

  if (typeof handler === 'function') {
    const assembly = {
      tools: [
        { name: 'ops_bash', description: '跑命令', parameters: { type: 'object', properties: {} } },
        { name: 'hot', description: '热工具', parameters: { type: 'object', properties: {} } },
        { name: 'cold_tool', description: '冷工具', parameters: { type: 'object', properties: {} } },
      ],
    };

    let result = null;
    let threw = false;
    try {
      result = await handler(assembly, { scope: {} });
    } catch (error) {
      threw = true;
      console.log(`       抛错内容：${String(error)}`);
    }

    check('2.1 assemble handler 没抛错', !threw);
    if (!threw && result) {
      const names = Array.isArray(result.tools) ? result.tools.map((t) => t?.name) : [];
      check('2.2 冷工具 cold_tool 被收掉了', !names.includes('cold_tool'), `返回的工具名：${JSON.stringify(names)}`);
      check('2.3 保护工具 ops_bash 还在', names.includes('ops_bash'), `返回的工具名：${JSON.stringify(names)}`);
      check('2.4 热工具 hot 还在', names.includes('hot'), `返回的工具名：${JSON.stringify(names)}`);
    }

    /* ---------- 3. 畸形 assembly：原样返回、不抛错 ---------- */

    const malformed = [
      { label: '{tools:null}', value: { tools: null } },
      { label: '{}', value: {} },
      { label: 'null', value: null },
    ];
    for (const item of malformed) {
      let returned = Symbol('unset');
      let bad = false;
      try {
        returned = await handler(item.value, { scope: {} });
      } catch (error) {
        bad = true;
        console.log(`       ${item.label} 抛错内容：${String(error)}`);
      }
      check(`3.${malformed.indexOf(item) + 1} 畸形 assembly（${item.label}）不抛错`, !bad);
      check(
        `3.${malformed.indexOf(item) + 1} 畸形 assembly（${item.label}）原样返回`,
        !bad && returned === item.value,
        bad ? '上一步抛错了' : `返回的是 ${JSON.stringify(returned)}`,
      );
    }
  }
}

/* ---------- 4. 异常 fail-open：统计读不出来时一个工具都不许少 ---------- */

{
  const home = makeTempHome('dsh-dyn-verify-narrow-broken-');
  process.env.DSH_HOME = home;
  process.env.DSH_PROFILE = PROFILE;
  // 把 policy.json 做成一个目录：读它必然失败 → 判定层拿不到统计 → 必须全部常驻。
  fs.mkdirSync(path.join(home, 'storages', 'dsh-dynamic-tools', PROFILE, 'policy.json'), { recursive: true });

  const fake = createFakeCtx();
  plugin.apply(fake.ctx, {});

  const handler = handlerOf(fake, 'system-prompt/assemble');
  check('4.1 统计读不出来时 apply 仍能挂上 assemble handler', typeof handler === 'function');

  if (typeof handler === 'function') {
    const tools = [
      { name: 'ops_bash', description: '跑命令', parameters: { type: 'object', properties: {} } },
      { name: 'hot', description: '热工具', parameters: { type: 'object', properties: {} } },
      { name: 'cold_tool', description: '冷工具', parameters: { type: 'object', properties: {} } },
    ];
    let result = null;
    let threw = false;
    try {
      result = await handler({ tools }, { scope: {} });
    } catch (error) {
      threw = true;
      console.log(`       抛错内容：${String(error)}`);
    }
    check('4.2 统计读不出来时 assemble 不抛错', !threw);
    if (!threw && result) {
      const names = Array.isArray(result.tools) ? result.tools.map((t) => t?.name) : [];
      const lost = tools.map((t) => t.name).filter((name) => !names.includes(name));
      check(
        '4.3 统计读不出来时一个工具都没少（fail-open）',
        lost.length === 0,
        `少了：${lost.join(', ')}；返回：${JSON.stringify(names)}`,
      );
    }
  }
}

/* ---------- 4b. 附加：policy.json 是坏 JSON 时同样 fail-open ---------- */

{
  const home = makeTempHome('dsh-dyn-verify-narrow-badjson-');
  process.env.DSH_HOME = home;
  process.env.DSH_PROFILE = PROFILE;
  const dir = path.join(home, 'storages', 'dsh-dynamic-tools', PROFILE);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'policy.json'), '{ this is not json ', 'utf8');

  const fake = createFakeCtx();
  plugin.apply(fake.ctx, {});
  const handler = handlerOf(fake, 'system-prompt/assemble');
  if (typeof handler === 'function') {
    const tools = [
      { name: 'ops_bash', description: '跑命令', parameters: { type: 'object', properties: {} } },
      { name: 'cold_tool', description: '冷工具', parameters: { type: 'object', properties: {} } },
    ];
    let result = null;
    let threw = false;
    try {
      result = await handler({ tools }, { scope: {} });
    } catch (error) {
      threw = true;
      console.log(`       抛错内容：${String(error)}`);
    }
    check('4.4 坏 JSON 时 assemble 不抛错', !threw);
    if (!threw && result) {
      const names = Array.isArray(result.tools) ? result.tools.map((t) => t?.name) : [];
      check(
        '4.5 坏 JSON 时一个工具都没少（fail-open）',
        names.length === tools.length,
        `返回：${JSON.stringify(names)}`,
      );
    }
  } else {
    check('4.4 坏 JSON 时能挂上 assemble handler', false, '取不到 handler');
  }
}

finish('verify-narrow');

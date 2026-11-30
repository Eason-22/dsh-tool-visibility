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

import { PROTECT_TOOLS } from '../lib/policy.js';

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

const plugin = await import(new URL('../lib/index.js', import.meta.url).href);
const fake = createFakeCtx();
plugin.apply(fake.ctx, {});

const hit = fake.events.find((item) => item.event === 'system-prompt/assemble');
check('0.1 apply 之后能取到 system-prompt/assemble 的 handler', Boolean(hit && typeof hit.handler === 'function'));

if (hit && typeof hit.handler === 'function') {
  /* ---------- 1 + 2. 保护名单里的每一个都还在；cold_tool 被收掉 ---------- */

  const COLD = 'cold_tool';
  const assembly = {
    tools: [
      ...PROTECT_TOOLS.map((name) => ({ name, description: `保护工具 ${name}`, parameters: { type: 'object', properties: {} } })),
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
    const lost = PROTECT_TOOLS.filter((name) => !names.includes(name));
    check(
      `1.2 保护名单里的 ${PROTECT_TOOLS.length} 个工具一个都没被收掉`,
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
    'tool_search',
    'dynamic_tools_status',
    'codekg_workflow',
    'continuum_restart',
  ];
  const missing = required.filter((name) => !PROTECT_TOOLS.includes(name));
  check(
    `3.1 保护名单至少含这 ${required.length} 个关键工具（${required.join(', ')}）`,
    missing.length === 0,
    `缺：${missing.join(', ')}`,
  );
}

/* ---------- 4. 保护名单不许写宽：这三个低频工具必须不在名单里 ---------- */

{
  const mustNotProtect = ['cua_driver_native__click', 'context_lens_code', 'mnemon_recall'];
  const wronglyProtected = mustNotProtect.filter((name) => PROTECT_TOOLS.includes(name));
  check(
    `4.1 这 ${mustNotProtect.length} 个低频工具不在保护名单里（${mustNotProtect.join(', ')}）`,
    wronglyProtected.length === 0,
    `被错误写进保护名单：${wronglyProtected.join(', ')}`,
  );
}

console.log(`  [信息] PROTECT_TOOLS 共 ${PROTECT_TOOLS.length} 条`);

finish('verify-protect');

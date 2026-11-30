/**
 * scripts/verify-order.mjs —— 顺序提示自检：**只提示，绝不拦截**。
 *
 * 这条验证证明什么：
 *   1. 命中流程跳步时确实会给出一条提示；
 *   2. 同一条规则同一个会话只提示一次（不重复唠叨）；
 *   3. 插件路径的写入会触发「先走需求质询」那条；
 *   4. 已经拍过基线（codekg_workflow(action="start")）之后，不再催「先拍基线」；
 *   5. orderHints=false 时一条提示都不给；
 *   6. **最硬的一条**：tools/pre-execute 永远返回下游的决定（allow 仍是 allow、ask 仍是 ask），
 *      插件没有拒绝权 —— 顺序提示只可能是提示，不可能是闸；
 *   7. 每条提示不超过 200 个字符（每回合短唤起的预算）。
 *
 * 失败意味着什么：
 *   顺序提示开始拦截工具调用 —— 那会让会话当场卡死（真事故：工具被收窄或被拦后 write/edit
 *   一起不可用，会话直接废掉）。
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

import { createOrderState, observeToolCall, drainHints } from '../lib/order.js';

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

/* ---------- 临时 DSH_HOME（apply 会往里写 boot.json） ---------- */

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dyn-verify-order-'));
const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE;
process.env.DSH_HOME = tmpHome;
process.env.DSH_PROFILE = 'verify-order';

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

console.log('== verify-order：顺序提示自检（只提示不拦截） ==');

/* ---------- 1. 命中就提示 ---------- */

{
  const state = createOrderState();
  observeToolCall(state, { tool: 'write', args: { file_path: 'x/y.ts' } });
  const hints = drainHints(state, {});
  check(
    '1.1 write 之后 drainHints 返回非空',
    Array.isArray(hints) && hints.length > 0,
    `实际返回：${JSON.stringify(hints)}`,
  );
}

/* ---------- 2. 同一条规则不重复唠叨 ---------- */

{
  const state = createOrderState();
  observeToolCall(state, { tool: 'write', args: { file_path: 'x/y.ts' } });
  drainHints(state, {});
  const again = drainHints(state, {});
  check(
    '2.1 同一个 state 再 drainHints 返回空',
    Array.isArray(again) && again.length === 0,
    `实际返回：${JSON.stringify(again)}`,
  );
}

/* ---------- 3. 插件路径的写入触发 intake 那条 ---------- */

{
  const state = createOrderState();
  observeToolCall(state, { tool: 'edit', args: { file_path: 'plugins/foo/lib/a.js' } });
  const hints = drainHints(state, {});
  const hasIntake = Array.isArray(hints) && hints.some((hint) => String(hint).includes('intake'));
  check(
    '3.1 改 plugins/ 下的文件时提示里有「intake」那条',
    hasIntake,
    `实际提示：${JSON.stringify(hints)}`,
  );
}

/* ---------- 4. 拍过基线之后不再催基线 ---------- */

{
  const state = createOrderState();
  observeToolCall(state, { tool: 'codekg_workflow', args: { action: 'start' } });
  observeToolCall(state, { tool: 'write', args: { file_path: 'a.js' } });
  const hints = drainHints(state, {});
  const mentionsBaseline = Array.isArray(hints) && hints.some((hint) => String(hint).includes('codekg_workflow'));
  check(
    '4.1 已拍过基线后不再出现「先 codekg_workflow」那条',
    !mentionsBaseline,
    `实际提示：${JSON.stringify(hints)}`,
  );
}

/* ---------- 5. orderHints=false 永远不给提示 ---------- */

{
  const state = createOrderState();
  observeToolCall(state, { tool: 'write', args: { file_path: 'x/y.ts' } });
  const off = drainHints(state, { orderHints: false });
  check(
    '5.1 drainHints(state, {orderHints:false}) 返回空数组',
    Array.isArray(off) && off.length === 0,
    `实际返回：${JSON.stringify(off)}`,
  );

  const state2 = createOrderState();
  observeToolCall(state2, { tool: 'subagent', args: {} });
  const off2 = drainHints(state2, { orderHints: false });
  check(
    '5.2 派活那条在 orderHints=false 时也不给',
    Array.isArray(off2) && off2.length === 0,
    `实际返回：${JSON.stringify(off2)}`,
  );
}

/* ---------- 6. 不拦的硬证据：pre-execute 永远透传下游决定 ---------- */

{
  const plugin = await import(new URL('../lib/index.js', import.meta.url).href);
  const fake = createFakeCtx();
  plugin.apply(fake.ctx, {});

  const hit = fake.events.find((item) => item.event === 'tools/pre-execute');
  check('6.1 apply 之后能取到 tools/pre-execute 的 handler', Boolean(hit && typeof hit.handler === 'function'));

  if (hit && typeof hit.handler === 'function') {
    const allowDecision = { kind: 'allow' };
    let allowResult = null;
    let threw = false;
    try {
      allowResult = await hit.handler({ name: 'write', args: {} }, async () => allowDecision);
    } catch (error) {
      threw = true;
      console.log(`       抛错内容：${String(error)}`);
    }
    check('6.2 pre-execute 调 write 不抛错', !threw);
    check(
      "6.3 下游返回 allow 时，pre-execute 也返回 allow（不是 deny）",
      !threw && allowResult && allowResult.kind === 'allow',
      threw ? '上一步抛错了' : `实际返回：${JSON.stringify(allowResult)}`,
    );

    const askDecision = { kind: 'ask', reason: '需要确认' };
    let askResult = null;
    let askThrew = false;
    try {
      askResult = await hit.handler({ name: 'write', args: {} }, async () => askDecision);
    } catch (error) {
      askThrew = true;
      console.log(`       抛错内容：${String(error)}`);
    }
    check('6.4 pre-execute 调 write（下游 ask）不抛错', !askThrew);
    check(
      "6.5 下游返回 ask 时原样透传（插件不篡改下游决定）",
      !askThrew && askResult && askResult.kind === 'ask',
      askThrew ? '上一步抛错了' : `实际返回：${JSON.stringify(askResult)}`,
    );
    check(
      '6.6 透传的是同一个对象（插件没有包一层、也没有改字段）',
      !askThrew && askResult === askDecision,
      askThrew ? '上一步抛错了' : `实际返回：${JSON.stringify(askResult)}`,
    );
  }
}

/* ---------- 7. 每条提示不超过 200 个字符 ---------- */

{
  const MAX = 200;
  const cases = [
    { label: 'baseline-before-edit', state: (() => { const s = createOrderState(); observeToolCall(s, { tool: 'write', args: { file_path: 'x/y.ts' } }); return s; })() },
    { label: 'baseline-before-close', state: (() => { const s = createOrderState(); observeToolCall(s, { tool: 'codekg_workflow', args: { action: 'finish' } }); return s; })() },
    { label: 'task-before-dispatch', state: (() => { const s = createOrderState(); observeToolCall(s, { tool: 'subagent', args: {} }); return s; })() },
    { label: 'intake-before-plugin-write', state: (() => { const s = createOrderState(); observeToolCall(s, { tool: 'edit', args: { file_path: 'plugins/foo/lib/a.js' } }); return s; })() },
  ];

  const tooLong = [];
  let seen = 0;
  for (const item of cases) {
    const hints = drainHints(item.state, {});
    for (const hint of hints) {
      seen += 1;
      const length = String(hint).length;
      console.log(`  [信息] ${item.label} 产出提示长度 ${length} 字符：${String(hint).slice(0, 34)}…`);
      if (length > MAX) tooLong.push(`${item.label}（${length} 字符）`);
    }
  }
  check(`7.1 四条规则共产出 ${seen} 条提示，全部 ≤ ${MAX} 字符`, tooLong.length === 0, `超长：${tooLong.join(', ')}`);
}

finish('verify-order');

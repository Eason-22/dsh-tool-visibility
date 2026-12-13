#!/usr/bin/env node
/**
 * 自检：设置页「保存」失败时，reason 必须说清**断在哪一环**。
 *
 * 这条验证证明什么：
 *   以前 saveResidentConfig() 的三条路失败时返回同一句话（`no-config-editor`），
 *   拿到提示的人不知道断在表单、编辑器还是退路上 —— 只能靠猜。
 *   现在三条路各自的结果都进 reason，一眼能定位。
 *
 * 失败意味着什么：
 *   三条 reason 有任何两条一样 ⇒ 还是有断点分不清的老毛病；
 *   任何一条不含它该有的关键词 ⇒ 那条路的结果没被如实报出来。
 *
 * 退出码：0 = 通过；1 = 断言失败。
 */

import { saveResidentConfig } from '../lib/settings-page.js';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

const selection = { packages: ['dsh-codekg'], tools: ['ops_bash'] };

// ── 场景 1：宿主表单未找到 ────────────────────────────────────────────────────
const ctxFormMissing = {
  configForms: { get: () => undefined },
  fiber: { entry: 'dsh-tool-visibility' },
  get: () => undefined,
};

// ── 场景 2：表单存在但写入被拒（宿主只接受 volatile 字段时就是这个结果）──────
//   假表单：收起名单（hiddenTools）被拒（false）——
//   与任务单给的例子一致（"set(hiddenTools)=false"）。
const ctxFormRejected = {
  configForms: {
    get: () => ({
      set: async () => false,
    }),
  },
};

// ── 场景 3：宿主编辑器抛错 ────────────────────────────────────────────────────
const ctxEditorThrows = {
  configForms: { get: () => undefined },
  fiber: { entry: 'dsh-tool-visibility' },
  get: (key) => (key === 'configEditor'
    ? { edit: async () => { throw new Error('宿主拒绝写入：配置项被锁'); } }
    : undefined),
};

const r1 = await saveResidentConfig(ctxFormMissing, selection);
const r2 = await saveResidentConfig(ctxFormRejected, selection);
const r3 = await saveResidentConfig(ctxEditorThrows, selection);

console.log('── 场景 1（表单未找到）reason 全文 ──');
console.log(r1.reason);
console.log('── 场景 2（表单返回 false）reason 全文 ──');
console.log(r2.reason);
console.log('── 场景 3（编辑器抛错）reason 全文 ──');
console.log(r3.reason);
console.log('');

check('三条都判失败', r1.ok === false && r2.ok === false && r3.ok === false,
  `ok=${r1.ok}/${r2.ok}/${r3.ok}`);
check('三条 reason 都非空', Boolean(r1.reason) && Boolean(r2.reason) && Boolean(r3.reason),
  JSON.stringify([r1.reason, r2.reason, r3.reason]));

const unique = new Set([r1.reason, r2.reason, r3.reason]);
check('三条 reason 互不相同', unique.size === 3, `去重后只剩 ${unique.size} 条`);

check('场景 1 点名「宿主表单未找到」', String(r1.reason).includes('宿主表单未找到'), r1.reason);
check('场景 2 点名「写入被拒」并带出 set 的返回值',
  String(r2.reason).includes('写入被拒')
  && String(r2.reason).includes('set(hiddenTools)=false'), r2.reason);
check('场景 3 点名「编辑器」并带出原始错误',
  String(r3.reason).includes('编辑器') && String(r3.reason).includes('宿主拒绝写入'), r3.reason);

// 成功路径不许被诊断逻辑误伤：宿主表单接受 ⇒ 直接成功。
const ctxFormOk = {
  configForms: { get: () => ({ set: async () => true }) },
  fiber: { entry: 'dsh-tool-visibility' },
  get: () => undefined,
};
// ★ t58：表单成功之后还会**刷新一次插件路由**（GET ?refresh=1）⇒ 给一个
//   「刷新成功」的 fetch 替身（这条自检关心的是 reason，不是路由）。
const refreshOk = async () => ({ status: 200, json: async () => ({ ok: true }) });
const okResult = await saveResidentConfig(ctxFormOk, selection, { fetch: refreshOk });
check('宿主表单接受时判成功且 channel=config-form',
  okResult.ok === true && okResult.channel === 'config-form', JSON.stringify(okResult));

// 退路可用时：宿主两条都失败 ⇒ 走本地退路，channel=local-config。
const fallbackResult = await saveResidentConfig(ctxFormMissing, selection, {
  write: async () => ({ ok: true, path: '/tmp/example/config.json' }),
});
check('宿主两条都失败时走本地退路（channel=local-config）',
  fallbackResult.ok === true && fallbackResult.channel === 'local-config', JSON.stringify(fallbackResult));

console.log('');
console.log(failures === 0 ? '结论：PASS（reason 能定位到断点）' : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);

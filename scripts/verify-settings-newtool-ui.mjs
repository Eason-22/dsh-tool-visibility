#!/usr/bin/env node
/**
 * scripts/verify-settings-newtool-ui.mjs —— 设置页那三样新东西的自检（task-32）。
 *
 * 这条验证证明什么（任务单 task-32 的六条，一条不多一条不少）：
 *   ① 「新出现的工具默认」开关**渲染出来了**，且**默认选中「常驻（看得见）」**；
 *   ② 配置里 `defaultNewToolResident=false` 时，渲染成**选中「收起（看不见）」**；
 *   ③ 「独立工具」组**非空**时，那行归属缺失的提示**出现**（而且就在那一组里）；
 *   ④ 「独立工具」组**为空**时，那行提示**不出现**（整组都没有）；
 *   ⑤ `ambiguous` 清单**非空**时，清单里的工具带「可能改过名」标记（别的工具不带）；
 *   ⑥ `ambiguous` 为**空 / undefined** 时，标记与说明**都不出现**（不许出现空提示）。
 *
 * 外加三条守底线的：
 *   ⑦ **认得出包的组一个字都不许多写**（不许给正常工具加任何提示文字）；
 *   ⑧ 中英文案**两套都齐**（PAGE_COPY / PAGE_COPY_EN 各一份，且非空）；
 *   ⑨ 底部状态条的结构（**2026-12-08 task-39 改口径**）：开关与统计条都在**分组列表下方**
 *      （位置钉死）；统计面板**永远展开**（展开/收起那几样不许再冒出来）；底部只剩
 *      **全选 + 保存**两个按钮（「恢复默认」与状态药丸不许再冒出来）；
 *   ⑩ 开关**走现有的保存通道**（宿主表单那条），失败时**说清断在哪一环**。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据每次都在变（工具名、归属表都会变）⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把判定逻辑改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 为什么从 **renderToHtml 出来的 HTML** 里验，而不是看视图模型：
 *   buildViewModel 返回的是**vdom 树**（不是结构化对象）⇒ 用户真正看到的东西
 *   只有渲染成 HTML 之后才说得清（本仓既有脚本都是这么验的）。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import {
  CONFIG_KEY_NEW_TOOL_RESIDENT,
  PAGE_COPY,
  PAGE_COPY_EN,
  SOLO_GROUP_ID,
  buildRows,
  buildViewModel,
  normalizeAmbiguousNames,
  readNewToolResident,
  renderToHtml,
  saveNewToolResident,
  setHostAmbiguousNames,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let total = 0;
const failures = [];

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

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ───────────────────────── 假数据集 ───────────────────────── */

/**
 * 认得出包的工具（三个，分属两个包）+ 一个**认不出归属**的工具。
 * ★ 「认不出归属」的那个 ⇒ buildGroups 把它归到「独立工具」组（SOLO_GROUP_ID）。
 */
const OWNERS = {
  alpha_one: 'pkg-alpha',
  alpha_two: 'pkg-alpha',
  beta_one: 'pkg-beta',
};
const OWNED_TOOLS = Object.keys(OWNERS);
const LONELY_TOOL = 'lonely_tool';
const VERDICTS = { 'pkg-alpha': 'owner', 'pkg-beta': 'owner' };
const INVENTORY = ['pkg-alpha', 'pkg-beta'];

/** 把假归属表装进运行时槽位（跑完还原，不给后面的人留残留）。 */
function installOwnership(names) {
  const tools = {};
  for (const name of names) {
    if (OWNERS[name]) tools[name] = OWNERS[name];
  }
  setRuntimeOwnership({
    degraded: false,
    tools,
    hostPackageTools: {},
    hostToolNames: [...names],
    verdicts: { ...VERDICTS },
  });
}

/** 用假数据集造出这一页的行清单。 */
function makeRows(names) {
  installOwnership(names);
  return buildRows({ merged: {} }, INVENTORY, { ...VERDICTS });
}

/**
 * 渲染整页（假数据 + 指定的页面状态）。
 * @param {string[]} names 这一页认识的工具名
 * @param {object} [state] 页面状态（config / ambiguous …）
 */
function renderPage(names, state = {}) {
  const rows = makeRows(names);
  return renderToHtml(buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    // ★ 宿主给的「可被收」名单 = 全部工具名 ⇒ 这批工具**都能收**
    //   （本插件自己的元工具不在名单里 ⇒ 它们进「不可取消」那一组，与本单无关）。
    restrictableNames: [...names],
    ...state,
  }));
}

/* ───────────────────────── 看 HTML 的小工具 ───────────────────────── */

/** 开关那两个单选钮（{ value, checked }）。 */
function newToolRadios(html) {
  const out = [];
  for (const m of html.matchAll(/<input[^>]*name="dt-new-tool-default"[^>]*>/g)) {
    const tag = m[0];
    const value = (tag.match(/value="([^"]*)"/) || [])[1] || '';
    out.push({ value, checked: /\bchecked\b/.test(tag) });
  }
  return out;
}

/** 某个选项是不是勾着。 */
function radioChecked(html, value) {
  const radio = newToolRadios(html).find((r) => r.value === value);
  return radio ? radio.checked : null;
}

/** 把页面按组切开（组头 → 下一个组头之前）。 */
function groupChunks(html) {
  const segs = [...html.matchAll(/data-id="([^"]*)" data-kind="group"/g)];
  return segs.map((m, i) => {
    const end = i + 1 < segs.length ? segs[i + 1].index : html.length;
    return { id: m[1], chunk: html.slice(m.index, end) };
  });
}

/** 某一个组的那一块 HTML（按组 id 找）。 */
function groupChunk(html, groupId) {
  return (groupChunks(html).find((g) => g.id === groupId) || { chunk: '' }).chunk;
}

/** 某个工具那一行的 HTML（组内展开后的那一行）。 */
function toolRowChunk(html, toolName) {
  const segs = [...html.matchAll(/data-id="([^"]*)" data-kind="group-tool"/g)];
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i][1] !== toolName) continue;
    const end = i + 1 < segs.length ? segs[i + 1].index : html.length;
    return html.slice(segs[i].index, end);
  }
  return '';
}

/* ───────────────────────── ① 开关渲染 + 默认常驻 ───────────────────────── */

const htmlWithSolo = renderPage([...OWNED_TOOLS, LONELY_TOOL]);
const radios = newToolRadios(htmlWithSolo);

check(
  '①.1 「新出现的工具默认」开关渲染出来了（标题 + 两个选项 + 说明小字）',
  radios.length === 2
    && htmlWithSolo.includes(PAGE_COPY.newToolDefaultLabel)
    && htmlWithSolo.includes(PAGE_COPY.newToolDefaultResident)
    && htmlWithSolo.includes(PAGE_COPY.newToolDefaultHidden)
    && htmlWithSolo.includes(PAGE_COPY.newToolDefaultHint),
  '2 个选项 + 标题 + 说明小字',
  `选项 ${radios.length} 个｜标题 ${htmlWithSolo.includes(PAGE_COPY.newToolDefaultLabel)}`
  + `｜常驻 ${htmlWithSolo.includes(PAGE_COPY.newToolDefaultResident)}`
  + `｜收起 ${htmlWithSolo.includes(PAGE_COPY.newToolDefaultHidden)}`
  + `｜说明 ${htmlWithSolo.includes(PAGE_COPY.newToolDefaultHint)}`,
);

check(
  '①.2 默认选中「常驻（看得见）」（配置里没有这一项 ⇒ 按 true 当）',
  radioChecked(htmlWithSolo, 'resident') === true && radioChecked(htmlWithSolo, 'hidden') === false,
  '常驻勾着、收起不勾',
  `常驻 ${radioChecked(htmlWithSolo, 'resident')}｜收起 ${radioChecked(htmlWithSolo, 'hidden')}`,
);

check(
  '①.3 读配置的默认值：没有这一项 ⇒ true；显式 false ⇒ false',
  readNewToolResident({}) === true
    && readNewToolResident({ config: {} }) === true
    && readNewToolResident({ config: { [CONFIG_KEY_NEW_TOOL_RESIDENT]: false } }) === false
    && readNewToolResident({ newToolResident: false }) === false,
  'true / true / false / false',
  `${readNewToolResident({})} / ${readNewToolResident({ config: {} })}`
  + ` / ${readNewToolResident({ config: { [CONFIG_KEY_NEW_TOOL_RESIDENT]: false } })}`
  + ` / ${readNewToolResident({ newToolResident: false })}`,
);

/* ───────────────────────── ② 配置 false ⇒ 选中「收起」 ───────────────────────── */

const htmlHidden = renderPage([...OWNED_TOOLS, LONELY_TOOL], {
  config: { [CONFIG_KEY_NEW_TOOL_RESIDENT]: false },
});

check(
  '② 配置里 defaultNewToolResident=false 时，渲染成选中「收起（看不见）」',
  radioChecked(htmlHidden, 'hidden') === true && radioChecked(htmlHidden, 'resident') === false,
  '收起勾着、常驻不勾',
  `收起 ${radioChecked(htmlHidden, 'hidden')}｜常驻 ${radioChecked(htmlHidden, 'resident')}`,
);

/* ───────────────────────── ③ 独立工具组非空 ⇒ 提示出现 ───────────────────────── */

const soloChunk = groupChunk(htmlWithSolo, SOLO_GROUP_ID);

check(
  '③.1 「独立工具」组非空时，归属缺失的提示出现',
  htmlWithSolo.includes(PAGE_COPY.soloGroupNote),
  '页面里有那句话',
  htmlWithSolo.includes(PAGE_COPY.soloGroupNote) ? '有' : '没有',
);

check(
  '③.2 那行提示就在「独立工具」组里（不是撒在别的组上）',
  soloChunk.includes(PAGE_COPY.soloGroupNote),
  '「独立工具」组里有那句话',
  soloChunk.includes(PAGE_COPY.soloGroupNote) ? '有' : '没有',
);

/* ───────────────────────── ④ 独立工具组为空 ⇒ 提示不出现 ───────────────────────── */

const htmlNoSolo = renderPage(OWNED_TOOLS);

check(
  '④.1 「独立工具」组为空时（这一页没有认不出归属的工具），整组不显示',
  !groupChunks(htmlNoSolo).some((g) => g.id === SOLO_GROUP_ID),
  '页面里没有「独立工具」组',
  groupChunks(htmlNoSolo).map((g) => g.id).join(' | '),
);

check(
  '④.2 「独立工具」组为空时，归属缺失的提示**不出现**',
  !htmlNoSolo.includes(PAGE_COPY.soloGroupNote),
  '页面里没有那句话',
  htmlNoSolo.includes(PAGE_COPY.soloGroupNote) ? '有' : '没有',
);

/* ───────────────────────── ⑤ ambiguous 非空 ⇒ 「可能改过名」标记 ───────────────────────── */

const htmlAmbiguous = renderPage([...OWNED_TOOLS, LONELY_TOOL], {
  ambiguous: ['alpha_one'],
});
const alphaRow = toolRowChunk(htmlAmbiguous, 'alpha_one');
const betaRow = toolRowChunk(htmlAmbiguous, 'beta_one');

check(
  '⑤.1 ambiguous 非空时，清单里的工具带「可能改过名」标记',
  alphaRow.includes(PAGE_COPY.ambiguousBadge),
  '那一行里有那枚标记',
  alphaRow.includes(PAGE_COPY.ambiguousBadge) ? '有' : '没有',
);

check(
  '⑤.2 不在清单里的工具**不带**那枚标记（不许给正常工具加多余文字）',
  !betaRow.includes(PAGE_COPY.ambiguousBadge),
  '那一行里没有那枚标记',
  betaRow.includes(PAGE_COPY.ambiguousBadge) ? '有' : '没有',
);

check(
  '⑤.3 清单里的工具所在的那一组底下有「可能改过名」的说明',
  groupChunk(htmlAmbiguous, 'pkg-alpha').includes(PAGE_COPY.ambiguousNote),
  '那一组里有那句话',
  groupChunk(htmlAmbiguous, 'pkg-alpha').includes(PAGE_COPY.ambiguousNote) ? '有' : '没有',
);

check(
  '⑤.4 那份清单也能从模块级槽位进来（判定层给清单的那条路）',
  (() => {
    setHostAmbiguousNames(['beta_one']);
    const html = renderPage([...OWNED_TOOLS, LONELY_TOOL]);
    const ok = toolRowChunk(html, 'beta_one').includes(PAGE_COPY.ambiguousBadge);
    setHostAmbiguousNames(null);
    return ok;
  })(),
  'beta_one 那一行里有那枚标记',
  '见上面的判定过程',
);

/* ───────────────────────── ⑥ ambiguous 空 / undefined ⇒ 什么都不显示 ───────────────────────── */

const htmlAmbiguousEmpty = renderPage([...OWNED_TOOLS, LONELY_TOOL], { ambiguous: [] });
const htmlAmbiguousMissing = renderPage([...OWNED_TOOLS, LONELY_TOOL]);

check(
  '⑥.1 ambiguous = [] 时，标记与说明**都不出现**',
  !htmlAmbiguousEmpty.includes(PAGE_COPY.ambiguousBadge)
    && !htmlAmbiguousEmpty.includes(PAGE_COPY.ambiguousNote),
  '页面里既没有标记也没有说明',
  `标记 ${htmlAmbiguousEmpty.includes(PAGE_COPY.ambiguousBadge)}`
  + `｜说明 ${htmlAmbiguousEmpty.includes(PAGE_COPY.ambiguousNote)}`,
);

check(
  '⑥.2 ambiguous = undefined（判定层还没接上）时，标记与说明**都不出现**',
  !htmlAmbiguousMissing.includes(PAGE_COPY.ambiguousBadge)
    && !htmlAmbiguousMissing.includes(PAGE_COPY.ambiguousNote),
  '页面里既没有标记也没有说明',
  `标记 ${htmlAmbiguousMissing.includes(PAGE_COPY.ambiguousBadge)}`
  + `｜说明 ${htmlAmbiguousMissing.includes(PAGE_COPY.ambiguousNote)}`,
);

check(
  '⑥.3 ambiguous 清单的规整：undefined / [] ⇒ 空；字符串数组 / 对象 ⇒ 工具名',
  normalizeAmbiguousNames(undefined).size === 0
    && normalizeAmbiguousNames([]).size === 0
    && normalizeAmbiguousNames(['a']).size === 1
    && normalizeAmbiguousNames(new Set(['a', 'b'])).size === 2
    && normalizeAmbiguousNames([{ name: 'c' }]).has('c'),
  '0 / 0 / 1 / 2 / 含 c',
  `${normalizeAmbiguousNames(undefined).size} / ${normalizeAmbiguousNames([]).size}`
  + ` / ${normalizeAmbiguousNames(['a']).size} / ${normalizeAmbiguousNames(new Set(['a', 'b'])).size}`
  + ` / ${normalizeAmbiguousNames([{ name: 'c' }]).has('c')}`,
);

/* ───────────────────────── ⑦ 认得出包的组一个字都不许多写 ───────────────────────── */

const extraInPackageGroups = groupChunks(htmlWithSolo)
  .filter((g) => g.id !== SOLO_GROUP_ID && !g.id.startsWith('__'))
  .filter((g) => g.chunk.includes(PAGE_COPY.soloGroupNote) || g.chunk.includes(PAGE_COPY.ambiguousNote));

check(
  '⑦ 认得出包的组**没有**任何新加的提示文字（不许给正常工具加多余文字）',
  extraInPackageGroups.length === 0,
  '0 个包组带新提示',
  extraInPackageGroups.map((g) => g.id).join(' | ') || '（无）',
);

/* ───────────────────────── ⑧ 中英文案两套都齐 ───────────────────────── */

const NEW_KEYS = [
  'newToolDefaultLabel',
  'newToolDefaultResident',
  'newToolDefaultHidden',
  'newToolDefaultHint',
  'soloGroupNote',
  'ambiguousBadge',
  'ambiguousNote',
];

check(
  '⑧ 中英文案两套都齐（PAGE_COPY / PAGE_COPY_EN 各一份，且都不是空串）',
  NEW_KEYS.every((key) => typeof PAGE_COPY[key] === 'string' && PAGE_COPY[key].trim() !== ''
    && typeof PAGE_COPY_EN[key] === 'string' && PAGE_COPY_EN[key].trim() !== ''),
  '7 个键中英都有',
  NEW_KEYS.filter((key) => !(typeof PAGE_COPY[key] === 'string' && PAGE_COPY[key].trim()
    && typeof PAGE_COPY_EN[key] === 'string' && PAGE_COPY_EN[key].trim())).join(' | ') || '（无缺）',
);

/* ───────────────────────── ⑨ 底部状态条的结构 ───────────────────────── */

/*
 * ★★ 2026-12-08（task-39，t1 改完设置页之后）：这一节改钉**新结构** ——
 *   ① 统计面板**永远展开** ⇒ 展开/收起那几样（stats-toggle / stats-collapse）
 *      连同标题行（stats-title）、三角（stats-chevron）**全删了**；
 *   ② 统计面板的标题行没了 ⇒「上次统计…」挪到「统计」按钮右侧（stats-summary）；
 *   ③ 底部状态条只剩**两个**按钮（全选 / 保存）⇒「恢复默认」按钮与
 *      「已全选 / 未全选」那个状态药丸**都删了**。
 *   ⇒ 老口径那条「分组列表 < 统计行 < 开关」**只保留位置那一半**，
 *     另外把「已删的那几样不许再冒出来」钉死（不许它们偷偷回来）。
 */

const switchAt = htmlWithSolo.indexOf('dt-new-tool-default');
const listAt = htmlWithSolo.indexOf('id="dt-resident-list"');
const statsAt = htmlWithSolo.indexOf('summary-bar');

check(
  '⑨.1 统计条与开关都在**分组列表下方**（底部状态条内），且开关紧跟统计条',
  listAt !== -1 && statsAt !== -1 && switchAt !== -1 && listAt < statsAt && switchAt > statsAt,
  '分组列表 < 统计条 < 开关',
  `列表 ${listAt}｜统计条 ${statsAt}｜开关 ${switchAt}`,
);

/** t1 从统计面板里删掉的那几样（**不许再出现**）。 */
const REMOVED_STATS_PARTS = ['stats-toggle', 'stats-collapse', 'stats-chevron', 'stats-title'];
const stillThere = REMOVED_STATS_PARTS.filter((part) => htmlWithSolo.includes(part));

check(
  '⑨.2 统计面板**永远展开**：t1 删掉的展开/收起那几样一个都不许再出现',
  stillThere.length === 0,
  'stats-toggle / stats-collapse / stats-chevron / stats-title 全都不在',
  stillThere.join(' | ') || '（都不在）',
);

const statsBodyTag = (htmlWithSolo.match(/<div[^>]*id="dt-stats-body"[^>]*>/) || [''])[0];

check(
  '⑨.3 统计结果**永远展开**（结果容器不许带 hidden）',
  statsBodyTag.includes('id="dt-stats-body"') && !/\shidden(\s|=|>)/.test(statsBodyTag),
  '容器在，且没有 hidden 属性',
  statsBodyTag || '（没找到那个容器）',
);

const footActionsHtml = (htmlWithSolo.match(/<div class="foot-actions">([\s\S]*?)<\/div>/) || ['', ''])[1];
const footActions = [...footActionsHtml.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);

check(
  '⑨.4 底部状态条只剩**两个**按钮：全选（reset）与保存（save）——「恢复默认」删了',
  footActions.length === 2 && footActions.includes('reset') && footActions.includes('save'),
  'reset + save 两个',
  footActions.join(' + ') || '（一个都没有）',
);

// ★ 状态药丸（「已全选 / 未全选」）原来住在**底部** ⇒ 现在底部不许再有它
//   （页面上还剩的那一枚在**组头**里，是「已选 N 项」，跟它不是一回事）。
const footAt = htmlWithSolo.indexOf('panel-foot');
const footHtml = footAt === -1 ? '' : htmlWithSolo.slice(footAt);

check(
  '⑨.5 底部状态条里不许再有「已全选 / 未全选」那个状态药丸',
  !footHtml.includes('count-pill') && !/已全选|未全选/.test(footHtml),
  '底部没有状态药丸',
  footHtml.includes('count-pill') ? '有 count-pill' : (/已全选|未全选/.test(footHtml) ? '有「已全选/未全选」' : '没有'),
);

/* ───────────────────────── ⑩ 走现有的保存通道 ───────────────────────── */

const written = [];
const saved = await saveNewToolResident({
  configForms: {
    get: () => ({
      set: async (key, value) => { written.push([key, value]); return true; },
    }),
  },
}, false);

check(
  '⑩.1 开关走**现有的宿主表单通道**，写对了键与值',
  saved.ok === true
    && saved.channel === 'config-form'
    && written.length === 1
    && written[0][0] === CONFIG_KEY_NEW_TOOL_RESIDENT
    && written[0][1] === false,
  'ok=true，channel=config-form，写入 defaultNewToolResident=false',
  `ok=${saved.ok}｜channel=${saved.channel}｜写入 ${JSON.stringify(written)}`,
);

const failed = await saveNewToolResident({}, true, {
  fetch: async () => { throw new Error('没有这条路由'); },
});

check(
  '⑩.2 一条通道都走不通时，**如实说清断在哪一环**（不假装保存成功）',
  failed.ok === false
    && /表单/.test(failed.reason || '')
    && /插件路由/.test(failed.reason || '')
    && /编辑器/.test(failed.reason || ''),
  'ok=false，reason 里点着名表单 / 插件路由 / 编辑器',
  `ok=${failed.ok}｜reason=${failed.reason}`,
);

/* ───────────────────────── ⑪ 构建产物：新东西在里面，已删的没残留 ───────────────────────── */

/*
 * ★ 2026-12-08（task-30，t7 第 4 条验收的落点）：
 *   设置页改了之后，**浏览器真正跑的那份产物**（lib/client.js）与
 *   **给人看的预览产物**（docs/settings-preview.html）必须跟上：
 *     · 新东西搜得到：新备注逐字原文、stats-scan-overlay（浮窗）、STATS_SCAN_POLL_MS；
 *     · 已删的搜不到：stats-collapse / stats-toggle / dt-intro / note-box /
 *       「工具调用次数统计」/「恢复默认」。
 *   ★ 只查**代码**：源码注释里提到旧名字是**文档**（说明「为什么删了」），不算残留。
 *   ★ 产物是**构建产物**（都不跟踪 git）⇒ 不在时**跳过**，不许因为没构建就报红。
 */

const ARTIFACT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = [
  path.join(ARTIFACT_DIR, 'lib', 'client.js'),
  path.join(ARTIFACT_DIR, 'docs', 'settings-preview.html'),
];
const REMOVED_SYMBOLS = [
  'stats-collapse', 'stats-toggle', 'dt-intro', 'note-box', '工具调用次数统计', '恢复默认',
];
const REQUIRED_IN_ARTIFACT = [
  '每天 0 点后才会统计前一天的数据，不含当天数据。你选几天，就显示从昨天往前数几天的数据。',
  'stats-scan-overlay',
  'STATS_SCAN_POLL_MS',
];

/** 一行是不是注释（整行注释 / 块注释里的行）—— 那些行不算「代码残留」。 */
function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
}

const missingArtifacts = ARTIFACTS.filter((file) => !fs.existsSync(file));

if (missingArtifacts.length > 0) {
  console.log(`  [过] ⑪ 构建产物不在（没构建过）⇒ 产物检查跳过：${missingArtifacts.map((f) => path.basename(f)).join('、')}`);
} else {
  for (const file of ARTIFACTS) {
    const text = fs.readFileSync(file, 'utf8');
    const codeLines = text.split('\n').filter((line) => !isCommentLine(line));
    const leftovers = REMOVED_SYMBOLS.filter((s) => codeLines.some((line) => line.includes(s)));
    const absent = REQUIRED_IN_ARTIFACT.filter((s) => !text.includes(s));

    // ★ 逐个打印读数（六个已删符号各多少处代码命中、三个新东西在不在）——
    //   光看「过了」不够：得能一眼看出**每个**符号的命中数。
    console.log(`      · ${path.basename(file)} 已删符号代码命中：${REMOVED_SYMBOLS.map((s) => `${s}=${codeLines.filter((line) => line.includes(s)).length}`).join('、')}`);
    console.log(`      · ${path.basename(file)} 新东西：${REQUIRED_IN_ARTIFACT.map((s) => `${s.slice(0, 10)}…=${text.includes(s) ? '在' : '缺'}`).join('、')}`);

    check(
      `⑪-a ${path.basename(file)}：已删的符号在**代码**里一个都不许残留`,
      leftovers.length === 0,
      '0 处代码命中',
      leftovers.join(' | ') || '（0 处）',
    );

    check(
      `⑪-b ${path.basename(file)}：新东西必须搜得到（新备注逐字原文 / stats-scan-overlay / STATS_SCAN_POLL_MS）`,
      absent.length === 0,
      '三个都在',
      absent.join(' | ') || '（都在）',
    );
  }
}

/* 还原：不给后面的人留残留。 */
setRuntimeOwnership(null);
setHostAmbiguousNames(null);

finish('verify-settings-newtool-ui');

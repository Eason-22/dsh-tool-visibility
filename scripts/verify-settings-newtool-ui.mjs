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
  createNavIcon,
  normalizeAmbiguousNames,
  readNewToolResident,
  renderToHtml,
  saveNewToolResident,
  setHostAmbiguousNames,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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
// ★ t58：开关保存成功后还会**刷新一次插件路由**（GET ?refresh=1）⇒ 给一个
//   「刷新成功」的 fetch 替身（这条自检关心的是**写对了键与值**，不是路由）。
const refreshOk = async () => ({ status: 200, json: async () => ({ ok: true }) });
const saved = await saveNewToolResident({
  configForms: {
    get: () => ({
      set: async (key, value) => { written.push([key, value]); return true; },
    }),
  },
}, false, { fetch: refreshOk });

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

/* ───────────────────────── ⑫ 预览页的 ⓘ 弹层：真跑一遍（t41） ───────────────────────── */

/*
 * ★ 2026-12-08（t41）：真实设置页（React 版）点 ⓘ 能弹卡片，预览页以前不行
 *   ⇒ 两处行为不一致。本段**把生成出来的预览页真跑一遍**（最小 DOM 替身 + node:vm），
 *   驱动：点 ⓘ ⇒ 弹卡片；点外面 / Esc / 再点图标 ⇒ 三种都收起。
 *
 * ★ 为什么用「最小 DOM 替身」而不是只做源码核对：
 *   预览壳是**生成**出来的（scripts/build-settings-client.mjs 的 previewScript 数组），
 *   源码里那几行不保证在产物里还连着 ⇒ 跑一遍产物才是**用户真看到的那份**。
 *
 * ★ 安全约束：只在内存里跑（不写文件、不联网 —— fetch 一律抛错）。
 */

const PREVIEW_FILE = path.join(ARTIFACT_DIR, 'docs', 'settings-preview.html');

/** 最小 DOM 替身：够预览壳跑起来（它只用 innerHTML / querySelectorAll / getElementById / 事件）。 */
function makePreviewDom() {
  const docListeners = {};
  const appListeners = {};
  const app = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    querySelectorAll: () => [],
    addEventListener(type, fn) { (appListeners[type] ||= []).push(fn); },
    focus() {}, setSelectionRange() {}, getAttribute: () => null,
  };
  const byId = (id) => {
    if (id === 'app') return app;
    const m = app._html.match(new RegExp(`id="${id}"[^>]*`));
    if (!m) return null;
    const readStyle = (key) => {
      const sm = (m[0].match(/style="([^"]*)"/) || [])[1] || '';
      for (const part of sm.split(';')) {
        const [k, v] = part.split(':');
        if (k && k.trim() === key) return v.trim();
      }
      return '0px';
    };
    // ★ style 的写入要**回写进 html 字符串** —— 预览壳就是靠改元素的 style 来挪卡片的，
    //   替身不写回去的话「向上翻」这件事就看不见了。
    const patchStyle = (key, value) => {
      const re = new RegExp(`(id="${id}"[^>]*style=")([^"]*)(")`);
      app._html = app._html.replace(re, (whole, a, css, c) => {
        const parts = css.split(';').filter(Boolean).filter((p) => !p.trim().startsWith(`${key}:`));
        parts.push(`${key}:${value}`);
        return `${a}${parts.join(';')}${c}`;
      });
    };
    const style = {
      get left() { return readStyle('left'); },
      set left(v) { patchStyle('left', v); },
      get top() { return readStyle('top'); },
      set top(v) { patchStyle('top', v); },
    };
    const left = Number(String(readStyle('left')).replace('px', '')) || 0;
    const top = Number(String(readStyle('top')).replace('px', '')) || 0;
    return {
      style,
      getAttribute: (name) => (name === 'id' ? id : null),
      getBoundingClientRect: () => ({ left, top, right: left + 300, bottom: top + 80, width: 300, height: 80 }),
    };
  };
  const document = {
    activeElement: undefined,
    getElementById: byId,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    querySelectorAll: () => [],
  };
  const window = { innerWidth: 1200, innerHeight: 800 };
  return { document, window, app, docListeners, appListeners };
}

if (!fs.existsSync(PREVIEW_FILE)) {
  console.log('  [过] ⑫ 预览产物不在（没构建过）⇒ 预览页行为检查跳过');
} else {
  const previewText = fs.readFileSync(PREVIEW_FILE, 'utf8');
  const previewScript = (previewText.match(/<script>([\s\S]*)<\/script>/) || [])[1] || '';
  const dom = makePreviewDom();
  const sandbox = {
    document: dom.document,
    window: dom.window,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async () => { throw new Error('预览页不该发请求'); },   // 预览页不许联网
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(previewScript, sandbox, { filename: 'settings-preview.html#script' });

  const pageHtml = () => dom.app._html;
  const cardShown = () => pageHtml().includes('summary-scope-pop');
  const cardBodyText = () => (pageHtml().match(/class="summary-scope-pop-body">([^<]*)</) || [])[1] || '';
  const fireApp = (type, target) => {
    for (const fn of dom.appListeners[type] || []) fn({ target });
  };
  const fireDoc = (type, target, extra = {}) => {
    for (const fn of dom.docListeners[type] || []) fn({ target, ...extra });
  };
  // 假的 ⓘ 按钮（点击目标）：坐标固定在 (480,380)。
  //   ★ closest('[data-action]') 也要认它 —— 预览壳就是靠它取 data-action 的。
  const iconTarget = {
    getAttribute: (n) => (n === 'data-action' ? 'summary-scope-toggle' : null),
    closest: (sel) => (sel.includes('summary-scope-toggle') || sel.includes('[data-action]') ? iconTarget : null),
    getBoundingClientRect: () => ({ left: 480, top: 380, right: 500, bottom: 400, width: 20, height: 20 }),
  };
  const outsideTarget = { closest: () => null };
  const insideCardTarget = { closest: (sel) => (sel.includes('data-summary-scope-pop') ? {} : null) };

  check(
    '⑫-a 预览页里有那个 ⓘ 图标（点它能弹卡片），且默认**不**显示卡片',
    pageHtml().includes('data-action="summary-scope-toggle"')
      && pageHtml().includes('class="summary-scope-info"')
      && !cardShown(),
    'ⓘ 在、卡片不在',
    `图标:${pageHtml().includes('data-action="summary-scope-toggle"') ? '在' : '不在'}`
    + ` / 卡片:${cardShown() ? '在（不该）' : '不在'}`,
  );

  fireApp('click', iconTarget);
  const openedBody = cardBodyText();
  // ★ 期望值**写死成同一份 PAGE_COPY + 产物里那份快照时间戳**（不写死文案本身）。
  let artifactStamp = '未知';
  try {
    const usage = JSON.parse(fs.readFileSync(path.join(ARTIFACT_DIR, 'scripts', 'usage-raw.json'), 'utf8'));
    if (usage && typeof usage.generatedAt === 'string' && usage.generatedAt) artifactStamp = usage.generatedAt;
  } catch { /* 读不到就按「未知」算（那句文案里本来就是这个词） */ }
  const expectedBody = PAGE_COPY.summarySourceNoteNoRun.replace('{at}', artifactStamp);
  check(
    '⑫-b 点 ⓘ ⇒ 预览页浮出小卡片，正文**逐字**是同一份 PAGE_COPY（不写死文案）',
    cardShown()
      && pageHtml().includes('这个百分比怎么算的')
      && openedBody === expectedBody,
    `正文 = ${expectedBody}`,
    openedBody || '（卡片没出来）',
  );

  fireDoc('click', outsideTarget);
  check(
    '⑫-c 三种关闭方式之一：**点卡片外面** ⇒ 收起',
    !cardShown(),
    '卡片收起',
    cardShown() ? '还在（不对）' : '收起了',
  );

  fireApp('click', iconTarget);
  fireDoc('keydown', outsideTarget, { key: 'Escape' });
  check(
    '⑫-d 三种关闭方式之二：**按 Esc** ⇒ 收起',
    !cardShown(),
    '卡片收起',
    cardShown() ? '还在（不对）' : '收起了',
  );

  fireApp('click', iconTarget);
  fireApp('click', iconTarget);
  check(
    '⑫-e 三种关闭方式之三：**再点一次图标** ⇒ 收起',
    !cardShown(),
    '卡片收起',
    cardShown() ? '还在（不对）' : '收起了',
  );

  fireApp('click', iconTarget);
  const insideKept = cardShown();
  fireDoc('click', insideCardTarget);
  check(
    '⑫-f 点卡片**里面**不收起（点外面才收）',
    insideKept && !cardShown() ? false : insideKept,
    '点卡片里面 ⇒ 卡片还在',
    insideKept ? '还在（对）' : '不在（不对）',
  );

  // 边界避让：先把卡片**收起来**，再把窗口压矮 ⇒ 卡片应当向上翻并夹在视口内（不许超出窗口）。
  if (cardShown()) fireApp('click', iconTarget);
  dom.window.innerHeight = 300;
  fireApp('click', iconTarget);
  const popStyle = (pageHtml().match(/class="summary-scope-pop"[^>]*style="([^"]*)"/) || [])[1] || '';
  const popTop = Number((popStyle.match(/top:([0-9.]+)px/) || [])[1]);
  check(
    '⑫-g 卡片**不会超出窗口**：窗口很矮时向上翻并夹在视口内（top ≤ 视口高）',
    cardShown() && Number.isFinite(popTop) && popTop >= 0 && popTop <= dom.window.innerHeight,
    `top ≤ ${dom.window.innerHeight}`,
    `style=${popStyle || '（没有卡片）'}`,
  );

  check(
    '⑫-h 预览页的卡片是 **position: fixed**（不被面板的 overflow: clip 裁掉）+ 白底细边圆角',
    /\.dt-resident \.summary-scope-pop \{[^}]*position: fixed/.test(previewText)
      && /\.dt-resident \.summary-scope-pop \{[^}]*border: 1px solid var\(--border\)/.test(previewText)
      && /\.dt-resident \.summary-scope-pop \{[^}]*border-radius/.test(previewText),
    'fixed + 细边 + 圆角',
    `fixed:${/\.dt-resident \.summary-scope-pop \{[^}]*position: fixed/.test(previewText) ? '是' : '否'}`,
  );

  check(
    '⑫-i 预览页**不写死**口径文案：弹层内容走的是同一份视图模型（状态接线在）',
    previewText.includes('summaryScopeOpen: __summaryScopeOpen')
      && previewText.includes('summaryScopePos: __summaryScopePos'),
    'summaryScopeOpen / summaryScopePos 传给 buildViewModel',
    `open:${previewText.includes('summaryScopeOpen: __summaryScopeOpen') ? '接了' : '没接'}`
    + ` / pos:${previewText.includes('summaryScopePos: __summaryScopePos') ? '接了' : '没接'}`,
  );
}

/* ───────────────────────── ⑬ 设置页导航图标：方案9“工具箱 + 对勾”（2026-12-27 t11） ───────────────────────── */

/*
 * 用户选定的插件图标是彩色「蓝色工具箱 + 暖金提手/对勾」；设置页导航列的图标
 * （settings.section.icon，createNavIcon）必须是同一母题的单色线性版：
 *   · currentColor、viewBox 24、圆头圆角、strokeWidth 1.8；
 *   · 默认 size=16 可调；active=false 时 opacity=0.75；aria-hidden / focusable 保持；
 *   · 含提手、圆角箱体、箱口线、对勾、两颗铆钉；不得残留旧双滑杆路径/滑块。
 * 这里直接调用 createNavIcon（假 React 只收树），并核对两个构建产物里的生成代码。
 */
function createPlainReact() {
  return {
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
    },
  };
}

const NavIcon = createNavIcon(createPlainReact());
const navDefault = NavIcon({});
const navSized = NavIcon({ size: 24 });
const navInactive = NavIcon({ size: 20, active: false });
const navActive = NavIcon({ active: true });
const navKids = navDefault.children || [];
const navPaths = navKids.filter((n) => n.tag === 'path').map((n) => n.props.d || '');
const navRect = navKids.find((n) => n.tag === 'rect') || null;
const navCircles = navKids.filter((n) => n.tag === 'circle');
const navSerialized = JSON.stringify(navDefault);

const TOOLBOX_HANDLE_D = 'M8.6 7.8V6.2C8.6 4.9 9.8 3.8 11.2 3.8H12.8C14.2 3.8 15.4 4.9 15.4 6.2V7.8';
const TOOLBOX_SEAM_D = 'M3.8 11.6H20.2';
const TOOLBOX_CHECK_D = 'M7.6 15.4L10.4 18.1L16.2 12.4';
const OLD_SLIDER_PATHS = ['M4 8h10M18 8h2', 'M4 16h4M12 16h8'];

check(
  '⑬.1 导航图标根是单色线性 SVG：currentColor / viewBox 0 0 24 24 / fill none / strokeWidth 1.8 / aria-hidden / focusable=false',
  navDefault.tag === 'svg'
    && navDefault.props.viewBox === '0 0 24 24'
    && navDefault.props.fill === 'none'
    && navDefault.props.stroke === 'currentColor'
    && navDefault.props.strokeWidth === 1.8
    && navDefault.props.strokeLinecap === 'round'
    && navDefault.props.strokeLinejoin === 'round'
    && navDefault.props['aria-hidden'] === 'true'
    && navDefault.props.focusable === 'false',
  'svg + viewBox 0 0 24 24 + fill none + stroke currentColor + strokeWidth 1.8 + aria-hidden=true + focusable=false',
  JSON.stringify(navDefault.props),
);
check(
  '⑬.2 导航图标默认 size=16 且可调；active=false 时 opacity=0.75，默认/active=true 时 opacity=1',
  navDefault.props.width === 16 && navDefault.props.height === 16
    && navSized.props.width === 24 && navSized.props.height === 24
    && navInactive.props.width === 20 && navInactive.props.height === 20
    && navDefault.props.style?.opacity === 1
    && navActive.props.style?.opacity === 1
    && navInactive.props.style?.opacity === 0.75,
  '默认 16/16 opacity=1；size=24 → 24/24；active=false → opacity=0.75',
  JSON.stringify({
    default: [navDefault.props.width, navDefault.props.height, navDefault.props.style?.opacity],
    sized: [navSized.props.width, navSized.props.height],
    inactive: [navInactive.props.width, navInactive.props.height, navInactive.props.style?.opacity],
    active: navActive.props.style?.opacity,
  }),
);
check(
  '⑬.3 导航图标是方案9「工具箱 + 对勾」：提手/圆角箱体/箱口线/对勾路径 + 两颗铆钉',
  navPaths.includes(TOOLBOX_HANDLE_D)
    && navPaths.includes(TOOLBOX_SEAM_D)
    && navPaths.includes(TOOLBOX_CHECK_D)
    && !!navRect
    && navRect.props.x === 3.5 && navRect.props.y === 7.8
    && navRect.props.width === 17 && navRect.props.height === 12.8 && navRect.props.rx === 3.4
    && navCircles.length === 2
    && navCircles.some((c) => c.props.cx === 5.1 && c.props.cy === 9.9 && c.props.r === 0.8 && c.props.fill === 'currentColor' && c.props.stroke === 'none')
    && navCircles.some((c) => c.props.cx === 18.9 && c.props.cy === 9.9 && c.props.r === 0.8 && c.props.fill === 'currentColor' && c.props.stroke === 'none'),
  '提手 + 圆角箱体 rect(3.5,7.8,17,12.8,rx3.4) + 箱口线 + 对勾 + 铆钉(5.1/18.9,9.9,r0.8)',
  JSON.stringify({ tags: navKids.map((n) => n.tag), paths: navPaths, rect: navRect?.props, circles: navCircles.map((c) => c.props) }),
);
check(
  '⑬.4 导航图标不含旧双滑杆路径/滑块残留（track-top / knob-top / track-bottom / knob-bottom 已删干净）',
  OLD_SLIDER_PATHS.every((d) => !navSerialized.includes(d))
    && !/track-(?:top|bottom)|knob-(?:top|bottom)/.test(navSerialized)
    && !navCircles.some((c) => c.props.r === 2)
    && !navPaths.some((d) => d === OLD_SLIDER_PATHS[0] || d === OLD_SLIDER_PATHS[1]),
  '无旧路径/旧 key/旧 r=2 滑块',
  `paths=${JSON.stringify(navPaths)} / keys=${JSON.stringify(navKids.map((n) => n.props.key))} / circles=${JSON.stringify(navCircles.map((c) => c.props))}`,
);

if (missingArtifacts.length > 0) {
  console.log(`  [过] ⑬.5 构建产物不在（没构建过）⇒ 导航图标产物检查跳过：${missingArtifacts.map((f) => path.basename(f)).join('、')}`);
} else {
  for (const file of ARTIFACTS) {
    const text = fs.readFileSync(file, 'utf8');
    const hasNew = text.includes(TOOLBOX_HANDLE_D)
      && text.includes(TOOLBOX_SEAM_D)
      && text.includes(TOOLBOX_CHECK_D)
      && text.includes('toolbox-case');
    const hasOld = OLD_SLIDER_PATHS.some((d) => text.includes(d))
      || /track-(?:top|bottom)|knob-(?:top|bottom)/.test(text);
    check(
      `⑬.5 ${path.basename(file)} 的生成代码含工具箱+对勾（提手/箱口线/对勾/箱体），不含旧双滑杆路径或旧滑块 key`,
      hasNew && !hasOld,
      '新路径在、旧路径/key 无残留',
      `新=${hasNew ? '在' : '缺'} / 旧=${hasOld ? '有残留' : '无'}`,
    );
  }
}

/* 还原：不给后面的人留残留。 */
setRuntimeOwnership(null);
setHostAmbiguousNames(null);

finish('verify-settings-newtool-ui');

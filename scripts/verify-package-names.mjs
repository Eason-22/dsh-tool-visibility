#!/usr/bin/env node
/**
 * scripts/verify-package-names.mjs —— 「插件名显示完整包名」的自检（t1，2026-12-09）。
 *
 * 用户拍板的口径（这张单的全部内容）：
 *   **不要手写中文名表**，插件名统一显示**完整包名**，与插件市场列表一致
 *   （市场显示的就是 package.json 的 name，没有显示名、也不翻译插件名）。
 *   唯一例外是**分类标签**（不是真包的概念，如 dsh-host = 宿主内置）——
 *   它没有包名可显示，也不许显示成编造的包名，改走宿主语言词条（中英各一份）。
 *
 * 这条验证证明什么（四条，一条不少）：
 *   ① 手写中文名表**已删干净**：
 *      · PACKAGE_INFO 里没有任何中文名（只剩分类标签那一条）；
 *      · 「从 description 算中文名」的降级链（nameFromDescription / resolvePackageName）
 *        已经不在了 —— 它还留着的话，未登记的包会**又冒出**中文名；
 *      · lib/packages.js 里没有 `'包名': { zh: ... }` 这种条目。
 *   ② **真包名场景显示完整包名**：行标题 / 组名 / 渲染出来的 HTML 三处都是
 *      `@nanmicoder/dsh-agent-teams`、`dsh-ops` 这样的完整包名（与市场一字不差）。
 *   ③ **分类标签**走宿主语言词条：中文「宿主内置」/ 英文「Host built-in」两份都在；
 *      渲染里出现的是词条，既不是编造的包名、也不是 `dsh-host` 这个内部标识；
 *      并且带独立样式（.pkg-category），与真包名视觉可区分。
 *   ④ **英文环境不出现中文**：用 PAGE_COPY_EN 渲染整页，HTML 里一个汉字都没有。
 *
 * 为什么这些断言值钱：
 *   以前页面上显示的是本机手写的中文名（「系统运维」「记忆」…）—— 那张表只对本机成立，
 *   发到市场就不通用；而且真机上「中文名 · 包名」两段加起来比纯包名还长。
 *   这条自检就是防止有人把中文名表加回来，或者把分类标签又渲染成一个编造的包名。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主、不改 profile。
 *   运行时归属用 setRuntimeOwnership 注入**夹具**（同一进程，跑完即退出，不留残留）。
 *
 * 退出码：0 = 全部断言通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as PKG from '../lib/packages.js';
import {
  PACKAGE_INFO,
  describePackage,
  isCategoryPackage,
  categoryLabelKey,
  setRuntimeOwnership,
} from '../lib/packages.js';
import {
  PAGE_COPY,
  PAGE_COPY_EN,
  PAGE_CSS,
  buildRows,
  buildGroups,
  buildViewModel,
  renderToHtml,
  packageDisplayName,
} from '../lib/settings-page.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGES_SRC = path.join(HERE, '..', 'lib', 'packages.js');

/* ───────────────────────── 断言小工具 ───────────────────────── */

let total = 0;
const failures = [];

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return;
  }
  const line = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(line);
  console.log(`  [FAIL] ${line}`);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const cjkOf = (text) => (String(text).match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/gu) || []);

/* ───────────────────────── 夹具：两张真包 + 一个分类标签 ───────────────────────── */

const PKG_TEAM = '@nanmicoder/dsh-agent-teams';
const PKG_OPS = 'dsh-ops';
const CATEGORY = 'dsh-host';
const INVENTORY = [PKG_OPS, PKG_TEAM, 'dsh-tool-visibility'];
const VERDICTS = { [PKG_OPS]: 'owner', [PKG_TEAM]: 'owner', 'dsh-tool-visibility': 'owner' };
const TOOLS = {
  ops_bash: PKG_OPS,
  agent_teams_accept: PKG_TEAM,
  tool_visibility_list: 'dsh-tool-visibility',
  host_only_tool: CATEGORY,
};
setRuntimeOwnership({
  degraded: false,
  tools: TOOLS,
  hostToolNames: Object.keys(TOOLS),
  verdicts: VERDICTS,
  hostPackageTools: {},
});
const USAGE = { merged: { ops_bash: 5, agent_teams_accept: 3, host_only_tool: 1, tool_visibility_list: 2 } };
const rows = buildRows(USAGE, INVENTORY, VERDICTS);
const groups = buildGroups(rows);
const htmlZh = renderToHtml(buildViewModel({ rows, copy: PAGE_COPY, query: '' }));
const htmlEn = renderToHtml(buildViewModel({ rows, copy: PAGE_COPY_EN, query: '' }));

/** 以前那张手写中文名表里的插件名（现在**一个都不许**出现在页面上）。 */
const LEGACY_NAMES = [
  '系统运维', '移动端通道', '目标契约', '智能体团队协作', '代码知识图谱', '工具可见性',
  '宿主·智能体团队', '宿主·询问用户', '宿主·命令行', '宿主·常驻命令行', '宿主·超时策略',
  '宿主·内核接口', '宿主·原生执行器', '宿主·PTC 执行器', '宿主·文件工具', '宿主·文件搜索',
  '宿主·目标契约', '宿主·后台任务', '宿主·文档工具', '宿主·交付文件', '宿主·PowerShell',
  '宿主·常驻 PowerShell', '宿主·Ralph 循环', '宿主·定时任务', '宿主·会话查询', '宿主·技能',
  '宿主·字符串替换编辑器', '宿主·子代理', '宿主·子代理调度', '宿主·终端', '宿主·待办',
  '宿主·网页抓取', '宿主·工作流', '宿主·工作目录', '宿主·工作区依赖', '宿主·工作树工具',
  '宿主·插件管理', '宿主·终端面板', '空闲重启', '开工前检查', '记忆', '需求质询门',
  '密钥保险箱', '增强侧栏', '电脑控制标识', '飞书 IM 通道', 'WSL 工作区', 'WorkBuddy 接入',
  '会话归档管理', '代码上下文透镜', '电脑操作（原生）',
];

console.log('① 手写中文名表已删干净（PACKAGE_INFO 只剩分类标签，降级链已删）');

check(
  '①.1 PACKAGE_INFO 只剩分类标签一条（dsh-host）',
  same(Object.keys(PACKAGE_INFO), [CATEGORY]),
  JSON.stringify([CATEGORY]),
  JSON.stringify(Object.keys(PACKAGE_INFO)),
);
check(
  '①.2 PACKAGE_INFO 里没有任何中文名（值只有词条键，序列化后一个汉字都没有）',
  !CJK_RE.test(JSON.stringify(PACKAGE_INFO))
    && Object.values(PACKAGE_INFO).every((v) => !Object.prototype.hasOwnProperty.call(v || {}, 'zh')),
  '序列化无汉字、条目上无 zh 字段',
  JSON.stringify(PACKAGE_INFO),
);
check(
  '①.3 「从 description 算中文名」的降级链已删（nameFromDescription / resolvePackageName 都不存在）',
  typeof PKG.nameFromDescription === 'undefined' && typeof PKG.resolvePackageName === 'undefined',
  '两个导出都不存在',
  `nameFromDescription=${typeof PKG.nameFromDescription}, resolvePackageName=${typeof PKG.resolvePackageName}`,
);
const packagesSource = fs.readFileSync(PACKAGES_SRC, 'utf8');
check(
  "①.4 lib/packages.js 源码里没有 '包名': { zh: ... } 这种手写条目",
  !/['"][^'"\n]+['"]\s*:\s*\{\s*zh\s*:/.test(packagesSource),
  '源码里没有 zh 条目',
  '源码里仍有 zh 条目',
);

console.log('');
console.log('② 真包名场景显示**完整包名**（与插件市场列表一致）');

check(
  '②.1 describePackage(dsh-ops) 给的是完整包名，且没有 zh 字段',
  describePackage(PKG_OPS)?.name === PKG_OPS
    && !Object.prototype.hasOwnProperty.call(describePackage(PKG_OPS) || {}, 'zh'),
  `name=${PKG_OPS} 且无 zh`,
  JSON.stringify(describePackage(PKG_OPS)),
);
check(
  '②.2 describePackage(@nanmicoder/dsh-agent-teams) 给的是完整包名（带 scope，一字不差）',
  describePackage(PKG_TEAM)?.name === PKG_TEAM,
  PKG_TEAM,
  JSON.stringify(describePackage(PKG_TEAM)?.name),
);
const packageTitles = rows.packages.map((r) => r.title);
check(
  '②.3 包行标题 = 完整包名（不再翻成中文名）',
  packageTitles.includes(PKG_OPS) && packageTitles.includes(PKG_TEAM),
  `含 ${PKG_OPS} 与 ${PKG_TEAM}`,
  JSON.stringify(packageTitles),
);
const teamGroup = groups.find((g) => g.id === PKG_TEAM);
check(
  '②.4 组名 = 完整包名，且组对象上没有 zh 字段（「中文名 · 包名」两段已改成一段）',
  teamGroup?.label === PKG_TEAM
    && !Object.prototype.hasOwnProperty.call(teamGroup || {}, 'zh'),
  `label=${PKG_TEAM} 且无 zh 字段`,
  JSON.stringify({ label: teamGroup?.label, zh: teamGroup?.zh }),
);
check(
  '②.5 渲染出来的页面里有完整包名（两个真包都在）',
  htmlZh.includes(PKG_TEAM) && htmlZh.includes(PKG_OPS),
  'HTML 含两个完整包名',
  JSON.stringify({
    team: htmlZh.includes(PKG_TEAM),
    ops: htmlZh.includes(PKG_OPS),
  }),
);
check(
  '②.6 渲染结果里不出现任何手写中文插件名（旧表 51 个名字全查一遍）',
  LEGACY_NAMES.every((name) => !htmlZh.includes(name)),
  '一个都不出现',
  JSON.stringify(LEGACY_NAMES.filter((name) => htmlZh.includes(name))),
);
check(
  '②.7 分组标题不再有「中文名 · 包名」两段（group-zh / group-sep 那两个类不再出现）',
  !htmlZh.includes('group-zh') && !htmlZh.includes('group-sep'),
  '两个类都不出现',
  `group-zh=${htmlZh.includes('group-zh')}, group-sep=${htmlZh.includes('group-sep')}`,
);

console.log('');
console.log('③ 分类标签（不是真包）走宿主语言词条，中英各一份，且视觉上可区分');

check(
  '③.1 dsh-host 被认成分类标签；真包不是分类标签',
  isCategoryPackage(CATEGORY) === true && isCategoryPackage(PKG_OPS) === false,
  'dsh-host=true, dsh-ops=false',
  `dsh-host=${isCategoryPackage(CATEGORY)}, dsh-ops=${isCategoryPackage(PKG_OPS)}`,
);
check(
  '③.2 分类标签的词条键是 categoryHostBuiltin；真包没有词条键',
  categoryLabelKey(CATEGORY) === 'categoryHostBuiltin' && categoryLabelKey(PKG_OPS) === null,
  "dsh-host='categoryHostBuiltin', dsh-ops=null",
  JSON.stringify({ host: categoryLabelKey(CATEGORY), ops: categoryLabelKey(PKG_OPS) }),
);
check(
  '③.3 中文词条在（宿主内置）',
  PAGE_COPY.categoryHostBuiltin === '宿主内置',
  '宿主内置',
  JSON.stringify(PAGE_COPY.categoryHostBuiltin),
);
check(
  '③.4 英文词条在（Host built-in），且与中文那份不是同一个字符串（真的是两份）',
  PAGE_COPY_EN.categoryHostBuiltin === 'Host built-in'
    && PAGE_COPY_EN.categoryHostBuiltin !== PAGE_COPY.categoryHostBuiltin,
  'Host built-in（≠ 宿主内置）',
  JSON.stringify(PAGE_COPY_EN.categoryHostBuiltin),
);
check(
  '③.5 packageDisplayName(dsh-host) 按语言取词条：中文「宿主内置」/ 英文「Host built-in」',
  packageDisplayName(CATEGORY, PAGE_COPY) === '宿主内置'
    && packageDisplayName(CATEGORY, PAGE_COPY_EN) === 'Host built-in',
  '宿主内置 / Host built-in',
  JSON.stringify({
    zh: packageDisplayName(CATEGORY, PAGE_COPY),
    en: packageDisplayName(CATEGORY, PAGE_COPY_EN),
  }),
);
check(
  '③.6 中文页面显示词条「宿主内置」，且**不显示** dsh-host 这个内部标识',
  htmlZh.includes('宿主内置') && !htmlZh.includes(CATEGORY),
  '含「宿主内置」、不含 dsh-host',
  `宿主内置=${htmlZh.includes('宿主内置')}, dsh-host=${htmlZh.includes(CATEGORY)}`,
);
check(
  '③.7 英文页面显示「Host built-in」，且**不显示** dsh-host 这个内部标识',
  htmlEn.includes('Host built-in') && !htmlEn.includes(CATEGORY),
  '含 Host built-in、不含 dsh-host',
  `Host built-in=${htmlEn.includes('Host built-in')}, dsh-host=${htmlEn.includes(CATEGORY)}`,
);
check(
  '③.8 分类标签与真包名视觉可区分（渲染里带 pkg-category，CSS 里也有这条样式）',
  htmlZh.includes('pkg-category') && PAGE_CSS.includes('.pkg-category'),
  'HTML 与 CSS 都含 pkg-category',
  `html=${htmlZh.includes('pkg-category')}, css=${PAGE_CSS.includes('.pkg-category')}`,
);

console.log('');
console.log('④ 英文环境不出现中文（整页渲染，一个汉字都不许有）');

const enCjk = [...new Set(cjkOf(htmlEn))];
check(
  '④.1 英文渲染的整页 HTML 里没有任何汉字',
  enCjk.length === 0,
  '0 个汉字',
  JSON.stringify(enCjk.slice(0, 20)),
);
const enPackageGroups = groups.filter((g) => !g.solo);
check(
  '④.2 英文渲染里的组名仍是**完整包名**（每组 label === 包名，且都渲染进了页面）',
  enPackageGroups.length > 0
    && enPackageGroups.every((g) => g.label === g.id && htmlEn.includes(g.label)),
  '每组 label === 包名且出现在英文页面里',
  JSON.stringify(enPackageGroups.map((g) => ({ label: g.label, id: g.id }))),
);

/* ───────────────────────── 汇总 ───────────────────────── */

console.log('');
if (failures.length === 0) {
  console.log(`结论：通过（${total} 条断言全部通过 —— 插件名显示完整包名、分类标签走中英词条、英文页无中文）。`);
  process.exit(0);
}
console.log(`结论：不通过（${failures.length}/${total} 条断言没过）：`);
for (const line of failures) console.log(`  - ${line}`);
process.exit(1);

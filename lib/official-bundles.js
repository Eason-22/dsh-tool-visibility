/**
 * DSH 官方「组合包」名单 —— 设置页「官方 / 非官方」标记的**唯一依据**。
 *
 * ★ 这份名单从哪来（别再自己猜）：
 *   来源包：@deepseek-ai/dsh-official-bundles
 *   版本：  0.2.2-rc.5（本机 DSH 安装包 app.asar 里自带的那个版本）
 *   抓取：  2026-12-01
 *   抄自：  app.asar → dsh/node_modules/@deepseek-ai/dsh-official-bundles/src/bundles.ts
 *           的 OPTIONAL_BUNDLES 与 ON_DEMAND_BUNDLES 两个常量。
 *   ⚠️ 名单**会过期**：DSH 升级会带进新的官方组合包，这个文件不会自动更新。
 *      核对办法：node scripts/build-settings-client.mjs --check 会打印这条提醒。
 *
 * 为什么是硬编码，而不是运行时去读（2026-12-01 实测结论）：
 *   ① 直接 import('@deepseek-ai/dsh-official-bundles') —— **解析不到**。
 *      宿主把它编译进了 app.asar，插件所在的 profile 侧没有这个包，
 *      实测报 MODULE_NOT_FOUND（createRequire + import 两种写法都失败）。
 *   ② 宿主确实有 pluginPackages 服务（ctx.get('pluginPackages').packageOf(name, anchor)），
 *      但它只负责「按 anchor 找一个包的 manifest」，能不能命中 app.asar 里那个官方包
 *      **要重启宿主才能验**，而本单明确不许重启 ⇒ 不能拿它当唯一依据。
 *   ③ 浏览器半侧（lib/client.js 是 classic script）**根本读不了磁盘**，
 *      而「官方与否」必须在页面渲染时同步判定 ⇒ 名单必须是**纯数据**，
 *      所以这个文件不 import 任何 node 模块，能被原样内联进前端产物。
 *   ⇒ 结论：走「硬编码兜底」这条路，但把来源、版本、日期写死，过期了照着改。
 *
 * ★ 判定口径（重要，别写反）：
 *   官方名单里的包名**带 @deepseek-ai/ 前缀**（例如 @deepseek-ai/dsh-cua-bundle），
 *   而设置页拿到的包名可能是带前缀的完整名、也可能是不带前缀的裸名。
 *   所以两个形态都认：完整名精确匹配，或去掉 scope 之后的裸名匹配。
 *   ⚠️ 裸名匹配意味着「第三方发布的同名裸包」也会被标成官方 ——
 *      页面同时显示原始包名，用户能自己核对。
 *
 * ★ 这份名单**只对「组合包」成立**：单个插件包官方没有「官方」标记。
 *   不在名单里**只说明它不是官方组合包，不代表它有问题、不代表有风险**。
 */

/** 名单的来源信息（自检与报告都读它）。 */
export const OFFICIAL_BUNDLE_SOURCE = Object.freeze({
  package: '@deepseek-ai/dsh-official-bundles',
  version: '0.2.2-rc.5',
  capturedAt: '2026-12-01',
  lists: 'OPTIONAL_BUNDLES（16 条）+ ON_DEMAND_BUNDLES（2 条）',
  note: '名单会随 DSH 版本过期；核对办法：node scripts/build-settings-client.mjs --check',
});

/**
 * 随 DSH 一起安装、但默认关闭的可选组合包（官方名单第一张，16 条）。
 * 抄自 @deepseek-ai/dsh-official-bundles 的 OPTIONAL_BUNDLES。
 */
export const OPTIONAL_BUNDLES = Object.freeze([
  '@deepseek-ai/dsh-personalized-recommendations',
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-ralph-bundle',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-experimental-cot-translation-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-deepseek-chat-import',
]);

/**
 * 官方发布的按需下载组合包（官方名单第二张，2 条）。
 * 抄自 @deepseek-ai/dsh-official-bundles 的 ON_DEMAND_BUNDLES
 * （与 OFFICIAL_ON_DEMAND_CATALOG 的 packageName 一一对应）。
 */
export const ON_DEMAND_BUNDLES = Object.freeze([
  '@deepseek-ai/dsh-subagent-claude-code',
  '@deepseek-ai/dsh-subagent-codex',
]);

/** 两张名单合起来的 18 条（官方组合包全集）。 */
export const OFFICIAL_BUNDLES = Object.freeze([
  ...OPTIONAL_BUNDLES,
  ...ON_DEMAND_BUNDLES,
]);

/**
 * 去掉 scope 之后的裸名集合（官方名单里 18 条的裸名）。
 * 用来认「设置页拿到的包名不带 @deepseek-ai/ 前缀」的那种情况。
 */
const OFFICIAL_BARE_NAMES = Object.freeze(new Set(
  OFFICIAL_BUNDLES.map((name) => (name.startsWith('@') ? name.split('/').slice(1).join('/') : name)),
));

/** 完整名 → 所属名单（optional / on-demand）的对照表。 */
const OFFICIAL_KIND_BY_NAME = Object.freeze(Object.fromEntries([
  ...OPTIONAL_BUNDLES.map((name) => [name, 'optional']),
  ...ON_DEMAND_BUNDLES.map((name) => [name, 'on-demand']),
]));

/**
 * 去掉包名的 scope 前缀：`@scope/name` → `name`，`name` → `name`。
 * @param {string} name
 * @returns {string}
 */
function bareName(name) {
  return name.startsWith('@') ? name.split('/').slice(1).join('/') : name;
}

/**
 * 判断某个包名是不是 DSH 官方组合包。
 *
 * 判定顺序：
 *   ① 完整名精确命中官方名单（`@deepseek-ai/dsh-cua-bundle`）→ 官方
 *   ② 裸名命中官方名单的裸名（`dsh-cua-bundle`）→ 官方
 *   ③ 其它 → **不是官方组合包**（只是「不是官方组合包」，不代表有问题）
 *
 * @param {string} pkg 包名
 * @returns {boolean}
 */
export function isOfficialBundle(pkg) {
  const name = String(pkg || '').trim();
  if (!name) return false;
  if (OFFICIAL_KIND_BY_NAME[name]) return true;
  return OFFICIAL_BARE_NAMES.has(bareName(name));
}

/**
 * 某个包名属于哪张官方名单（'optional' / 'on-demand'）；不是官方组合包返回 null。
 * @param {string} pkg 包名
 * @returns {'optional'|'on-demand'|null}
 */
export function officialBundleKind(pkg) {
  const name = String(pkg || '').trim();
  if (!name) return null;
  const kind = OFFICIAL_KIND_BY_NAME[name];
  if (kind) return kind;
  const bare = bareName(name);
  for (const [official, k] of Object.entries(OFFICIAL_KIND_BY_NAME)) {
    if (bareName(official) === bare) return k;
  }
  return null;
}

/**
 * 名单的来源说明（一行），给自检脚本与构建脚本打印用。
 * @returns {string}
 */
export function officialBundleSourceNote() {
  const s = OFFICIAL_BUNDLE_SOURCE;
  return `官方组合包名单：${s.package}@${s.version}（抓取于 ${s.capturedAt}，${s.lists}，共 ${OFFICIAL_BUNDLES.length} 条）`;
}

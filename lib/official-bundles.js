/**
 * DSH 官方包的判定 —— 按**作者标识**判断（2026-12-09，t5）。
 *
 * ★ 以前这里有一份「官方组合包名单」：抄自 `@deepseek-ai/dsh-official-bundles` 的
 *   `OPTIONAL_BUNDLES` + `ON_DEMAND_BUNDLES`（抄于 2026-12-01，18 条）。
 *   ★ 那份名单**会过期**：DSH 升级会带进新的官方包，名单不会自己更新 ⇒
 *     新包被漏认成「非官方」，而**没人会发现**（页面照样正常，只是标记不对）。
 *   ⇒ 现在改成**按作者标识判断**：包名以 `@deepseek-ai/` 开头 ⇒ 官方。
 *     · 不维护名单 ⇒ 宿主升级带进新的官方包，**自动就认**；
 *     · 不猜名字 ⇒ 第三方包不会因为「长得像」被标成官方。
 *
 * ★ 为什么「按 scope 前缀」是可靠的（这不是拍脑袋，是 npm 的规则）：
 *   npm 的 scope（`@deepseek-ai/`）是**账号级受控**的：只有这个 scope 的持有者
 *   能发布 `@deepseek-ai/*`；别人既发不出、也占不了这个前缀 ⇒
 *   「带这个前缀」= 「官方作者发布的」，第三方**冒充不了**。
 *   ⚠️ 反过来：官方作者**也可能**发布**不带这个前缀**的包（生态里的其它插件）。
 *   那类包**不算**这里说的官方 —— 本插件只标「官方作者发布的」，
 *   **不代表别的包有问题、不代表有风险**。
 *
 * ★ 判定口径（重要，别写反）：
 *   ① 包名**以 `@deepseek-ai/` 开头** ⇒ 官方；
 *   ② 其它一切（含**裸名**，即去掉 scope 之后的名字）⇒ 不是官方。
 *   ★ 以前还有一层「裸名也认」（去掉 scope 之后的裸名也算官方）——
 *     那会把「第三方发布的同名裸包」错标成官方 ⇒ 这一层**已删**（t5）。
 *
 * ★ 为什么还是**纯数据**（不 import 任何 node 模块）：
 *   这个文件会被**原样内联进浏览器半侧产物**（lib/client.js 是 classic script），
 *   那边读不了磁盘 ⇒ 判定必须能在渲染时**同步**算出来。
 *   ★ 至于「官方包到底有哪些」——**根本不需要知道**：
 *     按作者标识判断就是答案本身（这也是为什么名单可以删掉）。
 */

/** 官方作者的 scope 前缀（判定依据；**这不是包名单**）。 */
export const OFFICIAL_AUTHOR_SCOPE = '@deepseek-ai/';

/** 判定口径的来源说明（自检与构建脚本打印用）。 */
export const OFFICIAL_BUNDLE_SOURCE = Object.freeze({
  rule: '作者标识：包名以 @deepseek-ai/ 开头',
  scope: OFFICIAL_AUTHOR_SCOPE,
  note: '不维护名单：宿主升级带进新的官方包时自动就认；npm scope 受控，第三方占不了这个前缀',
});

/**
 * 判断某个包名是不是**官方作者发布的**包。
 *
 * 判定只有一条：**包名以 `@deepseek-ai/` 开头**。
 *   ① 完整名（`@deepseek-ai/dsh-xxx`）⇒ 官方；
 *   ② 裸名（`dsh-xxx`）⇒ **不是官方**（以前会认，这一层已删）；
 *   ③ 其它 ⇒ 不是官方（只是「不是官方」，不代表有问题）。
 *
 * @param {string} pkg 包名
 * @returns {boolean}
 */
export function isOfficialPackage(pkg) {
  const name = String(pkg || '').trim();
  if (!name) return false;
  return name.startsWith(OFFICIAL_AUTHOR_SCOPE);
}

/**
 * 判定口径的说明（一行），给自检脚本与构建脚本打印用。
 * @returns {string}
 */
export function officialBundleSourceNote() {
  const s = OFFICIAL_BUNDLE_SOURCE;
  return `官方包判定：${s.rule} —— ${s.note}`;
}

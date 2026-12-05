/**
 * lib/index.js — dsh-dynamic-tools 的宿主接线层
 *
 * 这一层只做「接线」，不做判定：
 *   - 判定（谁该常驻、谁该按需）交给 lib/policy.js；
 *
 * 本文件与宿主的四处接触点，以及为什么这么接：
 *
 *   ① `ctx.tools.restrict()` —— 收窄模型可见的工具列表（省 token）。★ **现在走这条**。
 *      ★★ 真机读数钉死了这件事（2026-12-04 runtime.json，**改动前**的快照）：组装那条路
 *        **每轮都在跑、但一次都没收窄**（历史计数 375；宿主给的 assembly **不带 tools 数组**
 *        ⇒ 每次都走降级分支原样返回），请求头里一个工具都没少。
 *        所以组装那条路**已整条删掉**（连它的计数器也一并删掉了 —— 现在读数里**没有**这个字段；
 *        375 是「它曾经每轮都在跑」的证据，不是「现在还在跑」），
 *        改成在**会话作用域**上一次性 restrict：
 *        `agent.ctx.tools.restrict({ deny })` —— 宿主自己的用法见
 *        `dsh-subagent/lib/index.js:395`。
 *        作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
 *        （`dsh-tools/lib/index.js:2802` + `:3069`）⇒ 收窄后的清单自然就进去了。
 *      ★★ **必须在会话作用域上调用**：restrict 看的是 scopeOf(this.ctx)，
 *        在插件自己的 ctx 上调会抛「requires a scoped context (agent.ctx)」。
 *      ★★ deny 名单只接受 view(scope).restrictableNames 里的名字（**全局层**的工具），
 *        名字不认识会抛错 —— 所以要先跟 restrictableNames 求交集。
 *      ★★ restrict 求交集、**不可逆** ⇒ deny 名单必须一次算对（来自「勾选」的判定：
 *        residentPackages / residentTools / resident），并且必须保留 `narrow:false` 逃生口。
 *
 *      （下面这段组装的说明保留：它记录了**试过并被真机读数证伪**的路子，
 *        免得下一轮又在那上面加东西。）
 *      ★ 真机读数（runtime.json → diagnose，**改动前**的快照）：组装那条路
 *      **每轮都在跑**（历史计数 375 —— 这是**删路之前**的计数），但宿主给过来的
 *      assembly **不带 tools 数组** ⇒ 每次都走降级分支原样返回，
 *      **一个工具都没收过**（请求头里一个工具都没少）。
 *      ⚠ 删掉那条路之后，那个计数器**也一并删掉了**（读数里已经没有这个字段）：
 *      375 只是「它曾经每轮都在跑」的证据，**不是「现在还在跑」**。
 *      ⚠️ 也**别去 boot.json 里找**这个数：boot.json 只在插件启动时写两次
 *      （两处 writeBoot() 都在 apply() 里）⇒ 它是**开机快照**，运行时的计数永远到不了盘上。
 *      运行时读数在 **runtime.json**（每次组装/每次收窄后重写）。
 *      ⇒ 这条组装路已**整条删掉**（2026-12）：真正收窄的只有 ① 的
 *        `tools.restrict`（见 {@link applyRestrict}），组装不再是任何读数的来源。
 *      ★ 收窄永远**必须 fail-open**：任何异常都原样放行，一个字节都不改。
 *      理由：让会话里的工具「凭空消失」是最严重的事故形态（本机真实事故：
 *      lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉）。
 *      一个字节都不改地放行，比「少省一点 token」重要一万倍。
 *   ② `tools/pre-execute` —— 观察工具调用，只观察、绝不拦截。
 *      这里**永远 `return next()`**：本插件只是「把工具收起来」，没有权力
 *      「因为工具被收起来了所以不许调」。模型凭记忆调了一个被收起的工具时，
 *      正确动作是把它放出来（并记住它），而不是拒绝。
 *
 *   ③ `agent/pre-step` —— ① 漏掉 agent/created 的会话在这里补一次收窄（applyRestrict）；
 *      ② 往**系统提示段**注入「能力目录」（`## 被收起的工具（能力目录，共 N 个）`）——
 *         引导用 dynamic_tools_list / dynamic_tools_invoke。
 *         ★ **不再有「一次性唤起」**（task-111 已整条删除）：它把清单塞进对话消息，
 *           而对话会被压缩成八段式摘要、摘要里没有一段保留工具清单 ⇒ 压缩一次就永久消失。
 *           现在改挂系统提示段：系统提示不参与压缩，且每轮重新渲染（见 buildCapabilityCatalog）。
 *      两个必须照抄的细节：
 *        - 注入的消息**必须带非空 `id`**（用 randomUUID）。缺了这个字段，
 *          宿主会把整场会话判成 corrupt，根本打不开。
 *        - 返回值**必须 spread 原 decision**（`{ ...decision, messages: [...] }`）。
 *          只回 `{ messages }` 会丢掉 decision 里的其它字段，一轮会被拆成多轮。
 *
 *   ④ 两个元工具（list / invoke）—— 照抄 rpgeeganage/lazy-tool 的
 *      search 模式：上游工具一个都不下发，只留几个元工具。**核心是
 *      `dynamic_tools_invoke`**：它按名字**代理执行**一个当前不在可见清单里的
 *      工具 —— 被收起的工具**不需要回到列表里也能用**。这是「藏起来还能用」的
 *      唯一硬证据，也是本插件不依赖「塞回列表」也能干活的原因。
 *
 * 全链路 fail-open：任何异常都不许让会话卡住或工具消失。每个 handler 自己 try/catch。
 *
 * @module dsh-dynamic-tools
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROTECT_TOOLS,
  PROTECT_PACKAGES,
  PROTECT_HOST_TOOLS,
  PROTECT_HOST_PREFIXES,
  protectedToolsFrom,
  isProtectedToolName,
  DEFAULTS as POLICY_DEFAULTS,
  normalizeConfig,
  normalizeLearned,
  describeLearned,
  estimateTokens,
  toMatcher,
} from './policy.js';
import {
  isResident,
  packageOf,
  describePackage,
  PACKAGE_INFO,
  DEFAULT_RESIDENT_PACKAGES,
  DEFAULT_RESIDENT_TOOLS,
  LOCKED_PACKAGES,
  MAIN_AGENT_HIDDEN,
  hiddenToolHint,
  setRuntimeOwnership,
  installOwnerAccounting,
  setOwnerCache,
  ownerSnapshot,
  ownerCacheSnapshot,
  runtimeOwnerCount,
  ownerCacheCount,
  removeRuntimeOwner,
  runtimeOwnerSnapshot,
} from './packages.js';
// ★ 运行时工具归属（2026-12-01，task-49）。
//   「工具属于哪个包」不再靠手抄的表，而是**运行时扫启用中的插件源码算出来**。
//   静态表降级成兜底（扫不动那些包时才顶上）。
import {
  resolveInstalledPackages,
  loadOwnership,
  locateProfileDir,
  OWNERSHIP_CACHE_FILE,
  loadOwnerCache,
  saveOwnerCache,
  readAutorestartWatch,
  writeOwnToolWatch,
  OWNER_CACHE_FILE,
  isKnownOwnerName,
  knownOwnerContext,
  ownerHostEnv,
  // ★ 归属表自带的宿主工具表：唯一能拿到**发布层**工具（ops_* 全在里面）的来源。
  //   现场 ctx.tools.schemas() 看不到发布层，缺了它 ops 那批就没有归属。
  //   （2026-12-04 task-102：原先那个独立的名单模块 479 行里只有这一个函数在用，
  //     采集链整体不可达，已整个删除 —— 这段实现搬进了本模块，行为不变。）
  readPersistedHostToolNames,
} from './tool-ownership.js';
// ★ 产物新鲜度自检（2026-12-01，task-54）。
//   设置页的包判定表是**构建时**烘进 lib/client.js 的，用户装/卸插件后就过期了。
//   这一层只管「查一下 + 对不上就打条警告」，绝不抛错、绝不拖慢启动。
import { checkArtifactFreshness } from './artifact-freshness.js';
// ★ 宿主侧设置路由（task-59）。
//   浏览器半侧拿不到 configEditor（那是宿主进程里的服务），所以「保存」必须由宿主自己
//   开一条 HTTP 路由代劳。整份实现是**照抄** dsh-before-code/src/settings-route.js。
import { registerSettingsRoute, SETTINGS_ROUTE_PATH } from './settings-route.js';

/** 插件名（宿主靠它加载）。 */
export const name = 'dsh-dynamic-tools';

/**
 * 需要注入的服务：只有 tools（所有工具都挂在 tools 上）。
 *
 * ★ `agents` **故意不进 inject**：`ctx.agents` 只是用来「枚举已经在跑的会话」，
 *   拿不到就退化成「只对新会话生效」，绝不让整个插件因为缺一个服务而加载不了。
 *   会话钩子本身走 `ctx.on('agent/created')`，不需要注入服务。
 */
export const inject = ['tools'];

/**
 * 元工具名：常驻入口，永远不许被收起。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 search 模式：它只暴露 5 个元工具
 *   （search_tools / inspect_capability / invoke_proxy_tool /
 *    get_proxy_prompt / read_proxy_resource），上游工具一个都不下发。
 *   本插件对应 2 个：列出 / 代理执行。
 */
export const META_TOOLS = Object.freeze([
  'dynamic_tools_list',
  'dynamic_tools_invoke',
]);

/** 配置默认值：与 lib/policy.js 的 DEFAULTS 同形，宿主读它来渲染配置项。 */
export const DEFAULTS = Object.freeze({
  enabled: POLICY_DEFAULTS.enabled,
  narrow: POLICY_DEFAULTS.narrow,
  dataDir: POLICY_DEFAULTS.dataDir,
  resident: Object.freeze([]),
  // ★ 2026-12-05（task-37）：autoPolicy / minCalls / minSessionRatio / dynamic 四个键已删 ——
  //   它们对「收不收工具」完全无效（可见性只由勾选决定），留在配置表里只会误导人。
  // ★ 2026-12-04（task-3）补齐的 6 个键：packageResident / residentPackages / residentTools /
  //   packageOverrides / mainAgentReadOnly / mainAgentHidden（键集合要与 Config 一致，
  //   否则宿主读这份默认值渲染配置项时会少项）。
  //   **值一律取自 lib/policy.js 的同名默认值**（不另造新值）—— policy.js 是这三个名单键
  //   「空 = 用默认值」口径的唯一出处（EMPTY_MEANS_DEFAULT + nameListOrDefault）：
  //   这里的空数组是「用默认名单」，**不是「一个都不常驻」**。
  //   ★ mainAgentHidden 在 policy.js 的 DEFAULTS 里是空数组，在 Config 的 schema 里是
  //     MAIN_AGENT_HIDDEN（['edit','write']）—— 两边**字面不同、语义相同**（空 = 用默认），
  //     这里跟 policy.js 同形（它才是判定层认的那一份）。
  packageResident: POLICY_DEFAULTS.packageResident,
  residentPackages: POLICY_DEFAULTS.residentPackages,
  residentTools: POLICY_DEFAULTS.residentTools,
  packageOverrides: POLICY_DEFAULTS.packageOverrides,
  mainAgentReadOnly: POLICY_DEFAULTS.mainAgentReadOnly,
  mainAgentHidden: POLICY_DEFAULTS.mainAgentHidden,
});

// ── 配置声明（宿主设置页据此渲染表单） ─────────────────────────────────────
//
// ★ 为什么必须有这一段（task-56，2026-12-01）：
//   宿主**只认插件自己声明过的字段**。插件不声明 `export const Config` ⇒
//   宿主给本条目**建不出配置表单**：dsh-settings 的 describe() 里
//   `const form = volatileForm(schema)` 返回 undefined（一个 volatile 叶子都没有），
//   这个条目**根本不出现在表单列表里** ⇒ 设置页点「保存」时 form.set() 返回 false，
//   用户勾的东西一个字都存不进去（页面提示「本部署没有接受这些值」）。
//   ★ 读数出处：app.asar 里 @deepseek-ai/dsh-settings/lib/index.js 的 describe()
//     与 lib/types/schema.js 的 volatileForm()。
//
// ★ 方言是 **schemastery**（`@deepseek-ai/schemastery`）的对象 schema：
//   `z.object({ 键: z.<类型>().default(…).volatile().description(…) })`
//   - 宿主读 `Config.dict`（z.object 的字段表）来渲染表单；
//   - 每个叶子都要 `.volatile()`：**只有 volatile 的叶子才会进表单**
//     （volatileForm() 只保留 volatile 叶子；一个都没有 ⇒ 整个表单不存在）；
//   - 宿主读配置走 `runtime.Config["~standard"].validate(config)`（Cordis 4 的
//     resolveConfig），所以 Config 必须实现 standard-schema 的 `~standard.validate`
//     —— 真 schemastery 自带；
//   - schema 里没有的键会被**悄悄丢掉** ⇒ 字段必须覆盖 normalizeConfig 认的全部键。
//   ★ 同一套写法抄自本工作区已经在跑的 plugins/dsh-goal-contract/src/index.js
//     （loadSchemastery() + schemastery.object({...})）与
//     plugins/dsh-evidence-chain/src/index.js。
//
// ★ 为什么**动态加载** schemastery（而不是静态 import）：
//   本插件是「工作区软链进 profile」的本地插件，Node 按**真实路径**解析依赖，
//   解析链里没有 profile 的 node_modules ⇒ `import '@deepseek-ai/schemastery'`
//   直接 ERR_MODULE_NOT_FOUND（真机实测）。静态 import 一旦解析不到，
//   **整个插件挂不上**（工具与收窄全没）。所以：动态 import → profile 的
//   node_modules → dsh 安装目录 → 兜底构造器（形状一样，宿主照样能挂上）。

/**
 * schemastery 的可能位置（绝对 file URL）。
 *
 * ① **profile 的 node_modules**（最靠谱：宿主把插件装在 profile 里，schemastery
 *    就在它旁边 —— 本机实测 `~/.dsh/profiles/desktop/node_modules/@deepseek-ai/schemastery`）；
 * ② 正在运行的 dsh 安装目录（asar / unpacked）。
 *
 * @returns {string[]}
 */
export function schemasteryCandidates() {
  const pkgRel = ['node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'];
  const asarRel = ['dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'];
  const out = [];
  const push = (root, parts) => {
    if (typeof root !== 'string' || root.trim() === '') return;
    const file = path.join(root, ...parts);
    try {
      out.push(new URL(`file:///${file.replace(/\\/g, '/')}`).href);
    } catch {
      // 拼不出合法 URL 就跳过这个候选。
    }
  };
  const env = process.env ?? {};
  push(env.DSH_PROFILE_DIR, pkgRel);
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh');
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== ''
    ? env.DSH_PROFILE.trim()
    : 'desktop';
  push(path.join(home, 'profiles', profile), pkgRel);
  try {
    if (process.resourcesPath) {
      push(path.join(process.resourcesPath, 'app.asar'), asarRel);
      push(path.join(process.resourcesPath, 'app.asar.unpacked'), asarRel);
    }
  } catch {
    // 取不到 resourcesPath 就算了（还有前面那条路）。
  }
  for (const arg of process.argv.slice(1)) {
    if (typeof arg !== 'string') continue;
    const index = arg.indexOf('app.asar');
    if (index < 0) continue;
    push(arg.slice(0, index + 'app.asar'.length), asarRel);
  }
  return [...new Set(out)];
}

/**
 * 动态加载 schemastery（拿不到就退回到内置的等价构造器）。
 *
 * @returns {Promise<any>} 一个 schemastery 形状的构造器（`object` / `string` / …）。
 */
async function loadSchemastery() {
  try {
    const loaded = await import('@deepseek-ai/schemastery');
    const api = loaded?.default ?? loaded;
    if (api && typeof api.object === 'function') return api;
  } catch {
    // 解析不到（profile 里没装 / 不在本仓的解析路径上）→ 走下面的候选。
  }
  for (const candidate of schemasteryCandidates()) {
    try {
      const loaded = await import(candidate);
      const api = loaded?.default ?? loaded;
      if (api && typeof api.object === 'function') return api;
    } catch {
      // 换下一个候选。
    }
  }
  return fallbackSchemastery();
}

/**
 * 内置的 schemastery 形状构造器（真包拿不到时的兜底）。
 *
 * ★ 它**不是** schemastery 本体：不校验类型，只把默认值记下来；
 *   但它实现了 standard-schema 的 `~standard.validate` —— 宿主读配置时**不会抛**
 *   （抛了 = 整个插件挂不上）。
 * ★ 它必须带 `toJSON()`：宿主渲染表单前会 `new z(schema.toJSON())`
 *   （dsh-settings/lib/types/schema.js 的 plainSchema）—— 没有 toJSON 宿主就会崩。
 *   所以这里 toJSON 吐的是**纯描述树**，宿主那侧会用自己的 schemastery 重新水合。
 *
 * @returns {any}
 */
function fallbackSchemastery() {
  const node = (type) => {
    const schema = {
      type,
      meta: {},
      defaultValue: undefined,
      min() { return schema; },
      max() { return schema; },
      step() { return schema; },
      default(value) {
        schema.defaultValue = value;
        schema.meta.default = value;
        return schema;
      },
      description(text) {
        if (typeof text === 'string') schema.meta.description = text;
        return schema;
      },
      optional() { schema.meta.optional = true; return schema; },
      required() { schema.meta.required = true; return schema; },
      volatile() { schema.meta.volatile = true; return schema; },
      toJSON() {
        const out = { type: schema.type, meta: { ...schema.meta } };
        if (schema.inner) out.inner = schema.inner.toJSON();
        if (schema.dict) {
          out.dict = Object.fromEntries(
            Object.entries(schema.dict).map(([key, child]) => [key, child.toJSON()]),
          );
        }
        return out;
      },
    };
    return schema;
  };
  return {
    boolean: () => node('boolean'),
    string: () => node('string'),
    number: () => node('number'),
    array: () => node('array'),
    any: () => node('any'),
    dict: (inner) => {
      const schema = node('dict');
      schema.inner = inner;
      return schema;
    },
    object: (properties) => {
      const schema = node('object');
      const table = properties ?? {};
      // ★ 宿主读 `Config.dict`；`properties` 是同一张表的别名（两个名字指向同一份，
      //   不会出现「宿主看得到、自检看不到」的分裂）。
      schema.dict = table;
      schema.properties = table;
      schema['~standard'] = {
        version: 1,
        vendor: 'dsh-dynamic-tools',
        validate: (input) => ({ value: input }),
      };
      return schema;
    },
  };
}

const schemastery = await loadSchemastery();

/**
 * 本插件向宿主声明的配置字段（宿主设置页据此渲染表单）。
 *
 * ★ 字段集合必须**覆盖 normalizeConfig 认的全部键**（lib/policy.js 的 normalizeConfig）——
 *   schema 里没有的键会被宿主校验时悄悄丢掉，那个键就永远存不进去。
 *   scripts/verify-config-schema.mjs 把这条写成断言：以后谁加了新键忘了声明，
 *   自检当场报出来。
 * ★ **哪些叶子带 `.volatile()`（2026-12-01, task-58）**：
 *   只有 volatile 的叶子会进宿主的配置表单（宿主 volatileForm() 只保留 volatile 叶子；
 *   一个都没有 ⇒ 整条 namespace 都不产出 ⇒ `configForms.get('<本插件>')` 拿不到表单）。
 *   - **带 volatile 的 5 个**：用户在设置页里会改、且要能当场生效的 ——
 *     residentPackages、residentTools、enabled、narrow、mainAgentReadOnly。
 *   - **不带 volatile 的 5 个**：只给高级用户手改配置文件、或者改了会静默换一份数据的 ——
 *     dataDir（换路径 = 换一份数据）、resident、packageOverrides、
 *     mainAgentHidden、packageResident。**它们不进表单**（宿主 volatileForm 会滤掉），
 *     改了要重启宿主才生效。
 * ★ 2026-12-05（task-37）：autoPolicy / minCalls / minSessionRatio / dynamic 四个键已删 ——
 *   它们对「收不收工具」完全无效（可见性只由「勾选」决定），留在表单里只会误导用户与模型。
 * ★ 字段的**类型 / 默认值 / description 一律不许因为加/减 volatile 而改动** ——
 *   volatile 只决定「进不进表单、能不能被宿主表单写」，不决定值的形状。
 * ★ 每个叶子都带中文 description：用户会在配置页上看到它，写的是「改它会发生什么」。
 *
 * @type {any}
 */
export const Config = schemastery.object({
  enabled: schemastery.boolean()
    .default(true)
    .volatile()
    .description('总开关：关掉后本插件的元工具（列出 / 代理执行）都不注册，模型只能用宿主原样下发的全套工具。默认开启；关掉 = 退回「不收窄」。'),
  narrow: schemastery.boolean()
    .default(true)
    .volatile()
    .description('收窄开关：开启时把你在设置页没勾的工具从模型可见列表里拿掉（要用时用 dynamic_tools_list 看清单、dynamic_tools_invoke 直接调用）；关掉后所有工具始终可见 —— 这是收窄出问题时的紧急逃生口。默认开启。'),
  dataDir: schemastery.string()
    .default(POLICY_DEFAULTS.dataDir)
    .description('本插件的数据目录（统计、工具归属表、启动台账都放这儿）。留空 = 用默认的 <DSH_HOME>/storages/dsh-dynamic-tools；改成别的路径 = 换一份数据，旧数据不再被读。'),
  resident: schemastery.array(schemastery.string())
    .default([])
    .description('手动常驻工具名单：列在这里的工具永远可见，不参与收窄。空 = 不额外指定（只走包级常驻与勾选名单）。'),
  packageResident: schemastery.boolean()
    .default(true)
    .description('按插件包常驻：开启时按「哪个插件包」整包常驻（见 residentPackages / residentTools）；关掉后**没有**「退回统计式名单」那条退路 —— 不按包算常驻 ⇒ 只剩手动常驻名单与本插件的元工具可见，其余工具几乎全部收起（想一个都不收请用 narrow:false）。默认开启。'),
  residentPackages: schemastery.array(schemastery.string())
    .default([])
    .volatile()
    .description('常驻的插件包名（例如 dsh-codekg）：列出来的包，其工具全部常驻。留空 = 用内置默认包清单（不是「一个都不常驻」）；要一个都不常驻请用设置页里的显式「全关」选项。'),
  residentTools: schemastery.array(schemastery.string())
    .default([])
    .volatile()
    .description('常驻的工具名（例如 edit）：列出来的工具即使来自统计上很少用的包也始终可见。留空 = 用内置默认工具清单（不是「一个都不常驻」）。'),
  packageOverrides: schemastery.dict(schemastery.string())
    .default({})
    .description('手工改包归属：{"工具名": "包名"}，把统计认错的工具归到正确的包（覆盖自动判定）。例：{"ops_bash": "dsh-ops"}。空 = 全部交给自动判定。'),
  mainAgentReadOnly: schemastery.boolean()
    .default(true)
    .volatile()
    .description('主代理偏只读：开启时主代理看不见 edit / write（要改文件得派给子代理）；关掉后主代理什么都能看见。默认开启 —— 主代理直改文件容易把「谁改的」搞混。'),
  mainAgentHidden: schemastery.array(schemastery.string())
    .default([...MAIN_AGENT_HIDDEN])
    .description('主代理额外收起的工具名：除了只读开关，再把这些工具从主代理的清单里去掉。默认 edit、write；换成别的名字 = 换一份隐藏名单。'),
});

// ★ 宿主读的是 `Config.dict`（schemastery 把对象 schema 的字段表放在 dict）。
//   这里再挂一个 `properties` 别名指向**同一个对象** —— 自检与调试按 properties 读，
//   两个名字永远指向同一份表。
if (!Config.properties) {
  try {
    Config.properties = Config.dict;
  } catch {
    // 不可写就跳过（自检会退回读 dict）。
  }
}

/**
 * 把宿主下发的配置里的「易失盒子」（volatile box）拆成真值。
 *
 * ★ 为什么需要：声明成 volatile 的叶子，宿主下发的是 `{ get() }` 盒子，不是值本身 ——
 *   直接读会拿到一个对象（永远不等于 false），「关闭某项开关」就**关不掉**；
 *   名单类字段还会被当成「不是数组」而整个回落默认值（白勾）。
 * ★ 抄的是宿主自己的实现（app.asar 里 @deepseek-ai/dsh-settings/lib/types/schema.js 的
 *   plainConfig）与 plugins/dsh-goal-contract/src/index.js 的同名函数。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function plainConfig(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => plainConfig(item));
  if (typeof value.get === 'function') return plainConfig(value.get());
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plainConfig(item)]),
  );
}

/**
 * 保护集合（**运行时算出来的**，不是模块常量）。
 *
 * ★ 三条来源（详见 lib/policy.js 顶部的机制说明）：
 *   ① 宿主原生工具（PROTECT_HOST_TOOLS）—— 没有插件归属，只能写名字；
 *   ② 宿主原生工具族前缀（PROTECT_HOST_PREFIXES）—— 宿主自己挂载的族；
 *   ③ **按包展开**（PROTECT_PACKAGES）—— 归属是算出来的（packageOf），
 *      插件改了工具名，这里自动跟着变。
 *
 * 为什么不能退回「模块常量 + 手写工具名」：那份名单过期时是**静默**的 ——
 * 看着在保护，实际保护的是几个不存在的名字（真实事故：goal 插件改名后，
 * 15 个旧名全成了死名字，真正在用的 6 个工具反而没人管）。
 */
const PROTECT_PACKAGE_SET = new Set(PROTECT_PACKAGES);

/**
 * 这个工具受不受保护？
 *
 * @param {string} toolName
 * @returns {boolean}
 */
function isProtectedTool(toolName) {
  // ★ 走**唯一的那份实现**（lib/policy.js 的 isProtectedToolName）——
  //   逐个判定与「按包展开」必须同口径，否则两处会各说各话（2026-12-02 task-82 的坑）。
  return isProtectedToolName(toolName);
}

/**
 * 「结构上永不会被收起」的工具全集 = 我们自己的元工具 ∪ 宿主保留名（run_code）。
 *
 * ★ 我们的元工具**必须**留在模型面前 —— 它们是「取回被收起的工具」的唯一通路，
 *   被收掉 = 模型再也找不回被收起的工具，插件把自己锁死。
 *
 * ★★ 2026-12-04（task-105，用户拍板的新口径）：**保护名单不再是第二道关**。
 *   用户原话：「保护名单就是勾选名单，这两个是一个东西，所以只留第二道关卡就好了，
 *   **不勾的就不保护**」⇒ 原先这里的 `isProtectedTool(toolName)`（保护名单）**已删**：
 *   那些工具现在的去向由「勾选」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
 *   这里只保留两类**结构上**不能收的：我们自己的元工具 + `run_code`
 *   （宿主保留的传输名，restrict 收到它会直接抛错）。
 */
function isNeverHidden(toolName) {
  return OWN_TOOL_NAMES.has(toolName) || toolName === 'run_code';
}

/**
 * 把当前工具表的归属算出来，展开成「受保护的包 → 工具」，并把对不上的地方报出来。
 *
 * ★ 展开失败**必须点名报错**（不许静默）：包名写错 / 插件没装 / 插件改版没工具了，
 *   都会让「保护」变成空话 —— 而空话是**看不出来**的（那正是这个机制要消灭的病）。
 *
 * @param {string[]} toolNames 当前工具表里的全部工具名
 * @param {object} runtime
 * @returns {{tools: Set<string>, byPackage: Map<string,string[]>, errors: Array<object>}}
 */
function expandProtectedTools(toolNames, runtime) {
  const owners = new Map();
  for (const name of toolNames) {
    if (typeof name !== 'string' || !name) continue;
    owners.set(name, packageOf(name, null));
  }
  const known = new Set();
  try {
    const knownCtx = knownOwnerContext(ownerHostEnv());
    for (const name of knownCtx.enabledPlugins || []) known.add(name);
    for (const name of knownCtx.hostPackages || []) known.add(name);
  } catch { /* 算不出来就当「不知道」——错误信息里会说清楚 */ }
  // ★★ 保护集合的算法**只有这一份**（lib/policy.js 的 protectedToolsFrom）。
  //   这里**不许**再写一遍「宿主原生 + 前缀 + alwaysResident + 按包展开」——
  //   2026-12-02 task-83 的教训：逐名判定统一了、集合算法仍是两份，
  //   漏掉 alwaysResident 的那一份会让诊断少报 9 个（真机行为安全，但排查会被误导）。
  const result = protectedToolsFrom({ owners, toolNames, knownPackages: known });
  // ★ 报错只报一次（这个函数每个会话都会调，重复刷屏没有意义）。
  if (result.errors.length && !runtime.protectErrorsLogged) {
    runtime.protectErrorsLogged = true;
    for (const error of result.errors) {
      runtime.log.warn(`dsh-dynamic-tools: ${error.message}`);
    }
    runtime.diagnose.protectExpandErrors = result.errors.map((e) => ({ code: e.code, package: e.package }));
  }
  runtime.diagnose.protectedPackages = [...result.byPackage.entries()]
    .filter(([pkg]) => PROTECT_PACKAGE_SET.has(pkg))
    .map(([pkg, tools]) => ({ package: pkg, tools: tools.length }));
  return result;
}

/** 每个 Agent（= 每个会话）一份状态；取不到 Agent 时回落到进程级默认状态。 */
const states = new WeakMap();

/** 进程级默认状态：没有 Agent 上下文时用它，**不许抛错**。 */
let fallbackState = null;

/**
 * 造一份会话状态。
 * @returns {{activated: Set<string>, lastAssemble: object|null, hiddenNames: Set<string>, pendingHints: string[]}}
 */
function createState() {
  return {
    /** 已放行的工具名：模型直接调用过一次被收起的工具 ⇒ 本会话内永久可见（此后不再被收）。 */
    activated: new Set(),
    /** 上一次收窄的结果，给设置页与诊断读数用。 */
    lastAssemble: null,
    /** 当前被收起的工具名：模型凭记忆调了它时，把它放出来。 */
    hiddenNames: new Set(),
    /** 待注入的短提示（**只放行提示**：工具被直接调用后的那几句）。 */
    pendingHints: [],
    /** 本会话当前**看得见**的工具名（收窄之后的结果）。 */
    visibleNames: new Set(),
    /** 本会话当前**常驻**的工具名（policy.json 判定 + 保护名单）。 */
    residentNames: new Set(),
    /** 代理执行（dynamic_tools_invoke）的统计：调用数 / 成功数 / 最近一次。 */
    invokeCalls: 0,
    invokeOkCalls: 0,
    lastInvoke: null,
  };
}

/**
 * 取某个 Agent 的状态；没有 Agent（或 Agent 不是对象）时用进程级默认状态。
 * @param {unknown} agent
 * @returns {ReturnType<typeof createState>}
 */
function stateOf(agent) {
  if (agent !== null && (typeof agent === 'object' || typeof agent === 'function')) {
    let state = states.get(agent);
    if (state === undefined) {
      state = createState();
      states.set(agent, state);
    }
    return state;
  }
  if (fallbackState === null) fallbackState = createState();
  return fallbackState;
}

/**
 * 把宿主的 logger 包成两个安全的方法：宿主没有 logger 时也不许炸。
 * @param {any} ctx
 */
function makeLogger(ctx) {
  const logger = ctx?.logger;
  return {
    warn(message) {
      try {
        if (typeof logger?.warn === 'function') logger.warn(message);
      } catch { /* ignore：记日志失败不许反过来影响主流程 */ }
    },
    info(message) {
      try {
        if (typeof logger?.info === 'function') logger.info(message);
        else if (typeof logger?.log === 'function') logger.log(message);
      } catch { /* ignore */ }
    },
    // ★ debug 通道（task-54 新增）：给「不影响用户、但值得留痕」的事用。
    //   宿主没有 debug 方法就当没写（不影响任何行为）。
    debug(message) {
      try {
        if (typeof logger?.debug === 'function') logger.debug(message);
      } catch { /* ignore */ }
    },
  };
}

/**
 * 读插件版本号；读不到就用 '0.0.0'（不许因此让插件加载失败）。
 * @returns {string}
 */
function readVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch { /* ignore */ }
  return '0.0.0';
}

/**
 * 算数据目录：显式配置优先，否则 `<DSH_HOME>/storages/dsh-dynamic-tools`（**不带 profile 子目录**）。
 *
 * ★ 为什么**不再拼 profile 子目录**：
 *   宿主进程里 `DSH_PROFILE` 不可靠（真机上根本没设），统计脚本与插件各拼一份
 *   profile 目录，就会出现「统计写 desktop/、插件读 default/」这种**静默失配** ——
 *   症状是「统计跑完了，插件一 token 没省」（插件读不到统计 → 判定层退回「全部常驻」）。
 *   两边统一用同一个绝对路径，这类失配就不存在了。
 *
 * @param {{dataDir?: string}} config
 * @returns {string}
 */
function resolveDataDir(config) {
  const explicit = typeof config?.dataDir === 'string' ? config.dataDir.trim() : '';
  if (explicit) return explicit;
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'dsh-dynamic-tools');
}

/**
 * 原子写 JSON：先写 .tmp 再 rename。写失败只 warn，**不许抛错**。
 * @param {string} file
 * @param {unknown} value
 * @param {{warn: (m: string) => void}} log
 */
function writeJsonAtomic(file, value, log) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 写 ${file} 失败（已忽略）：${String(error)}`);
  }
}

/**
 * 读统计数据；坏了就当没有（判定层会因此退回「全部常驻」，绝不误收）。
 *
 * 查找顺序（**正式位置在前，旧位置只作保底**）：
 *   ① `<dataDir>/policy.json`               —— 正式位置（scripts/audit-tools.mjs 就写这里）
 *   ② `<dataDir>/<DSH_PROFILE>/policy.json` —— 旧版带 profile 子目录的位置（保底兼容）
 *   ③ `<dataDir>/desktop/policy.json`       —— 旧版真机实际用过的那份（保底兼容）
 *
 * ★ 保底兼容的意义：**已经跑过统计的机器不用重跑统计就能立刻省上 token**。
 *   读到旧位置时把来源记进 boot.json 的 `learnedSource`（形如 `legacy-desktop`），
 *   并 warn 一句提醒重跑统计。
 *
 * ★ 读不出来（不存在 / 是坏 JSON / 读失败）一律当「没有统计数据」：
 *   判定层因此退回「全部常驻」——安全，但一 token 不省。
 *
 * @param {string} dataDir
 * @param {{warn: (m: string) => void}} log
 * @returns {{learned: ReturnType<typeof normalizeLearned>, source: string|null}}
 */
function loadLearned(dataDir, log) {
  /** @type {Array<{file: string, source: string}>} */
  const candidates = [];
  const seen = new Set();
  const push = (file, source) => {
    if (seen.has(file)) return;
    seen.add(file);
    candidates.push({ file, source });
  };

  push(path.join(dataDir, 'policy.json'), 'canonical');
  // 旧版带 profile 子目录的位置：DSH_PROFILE 不可靠，所以多试几个常见名字。
  const profile = process.env.DSH_PROFILE?.trim();
  if (profile && /^[A-Za-z0-9._-]+$/.test(profile)) {
    push(path.join(dataDir, profile, 'policy.json'), `legacy-${profile}`);
  }
  push(path.join(dataDir, 'desktop', 'policy.json'), 'legacy-desktop');

  for (const candidate of candidates) {
    let exists = false;
    try {
      exists = fs.existsSync(candidate.file);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(candidate.file, 'utf8'));
      const learned = normalizeLearned(raw);
      if (learned === null) {
        log.warn(`dsh-dynamic-tools: ${candidate.file} 形状不认识，当作没有统计数据（全部常驻）`);
        return { learned: null, source: null };
      }
      if (candidate.source !== 'canonical') {
        log.warn(`dsh-dynamic-tools: 统计取自旧位置 ${candidate.file}（${candidate.source}）——重跑 scripts/audit-tools.mjs 会写进正式位置`);
      }
      return { learned, source: candidate.source };
    } catch (error) {
      log.warn(`dsh-dynamic-tools: 读 ${candidate.file} 失败，当作没有统计数据：${String(error)}`);
      return { learned: null, source: null };
    }
  }
  return { learned: null, source: null };
}

/**
 * 把一个工具定义整理成清单条目。
 * @param {any} tool
 * @returns {{name: string, description: string, parameters: unknown}|null}
 */
function toCatalogEntry(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const toolName = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (!toolName) return null;
  const description = typeof tool.description === 'string' ? tool.description : '';
  const parameters = tool.parameters ?? tool.inputSchema ?? tool.schema ?? null;
  return { name: toolName, description, parameters };
}

/**
 * 粗估一个工具定义占多少字符（用来估「省了多少 token」）。
 * @param {any} entry
 * @returns {number}
 */
function toolBytes(entry) {
  try {
    const text = JSON.stringify({
      name: entry?.name,
      description: entry?.description,
      parameters: entry?.parameters ?? null,
    });
    return typeof text === 'string' ? text.length : 0;
  } catch {
    return 0;
  }
}

/**
 * 组装一条注入消息。
 *
 * ★ `id` 必须是非空字符串：宿主用它做消息去重/回放，缺了会把整场会话
 *   判成 corrupt、根本打不开（真机踩过）。
 * ★ `source: { kind: 'system' }` 表明这条是系统注入，不是用户说的。
 * @param {string} text
 */
function makeInjectedMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    source: { kind: 'system' },
    content: [{ type: 'text', text: String(text) }],
  };
}

/**
 * ★★ 「一次性唤起」（nudgeText / nudgeSent）**已整条撤掉**（task-111）。
 *
 * 为什么撤：它把「被收起了哪些工具」这条信息塞进**对话消息**（agent/pre-step 的
 * `messages`），而宿主会把对话压缩成八段式摘要（dsh-compaction），
 * 摘要里**没有一段**保留「可用工具清单」⇒ **压缩一次就永久消失**。
 * 这正是用户问的那件事：「我们给的那个告诉我模型有哪些工具，那个表会不会被压缩」
 * —— 会。所以这条路整条拆掉，改挂到**系统提示段**（见 {@link buildCapabilityCatalog}
 * 与 apply() 里的 catalogSectionHook）：系统提示不参与压缩，且每轮重新渲染。
 *
 * ★ 保留不动的是 `hiddenToolHint`（工具被直接调用后的放行提示）——
 *   它是**一次性事件提示**，不是「工具清单」，压缩掉也没有损失。
 */

/**
 * 读一份工具 schema 清单（会话作用域优先；拿不到再退回全局视图）。
 *
 * ★ 为什么先读**会话作用域**（`schemas(agent)`）：
 *   全局视图在 Web/Desktop 上读不到面向模型的工具（preset 把它们挂在会话作用域里），
 *   而**被收起的那些工具恰恰只出现在会话视图里** ——
 *   只读全局视图 ⇒ 清单里根本没有它们 ⇒ 一个都列不出来。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Promise<Array<object>>}
 */
async function readToolSchemas(ctx, agent) {
  const raw = typeof ctx?.tools?.schemas === 'function' ? ctx.tools.schemas(agent) : null;
  const list = raw && typeof raw.then === 'function' ? await raw : raw;
  if (!list) return [];
  if (Array.isArray(list)) return list;
  if (list instanceof Map) return [...list.values()];
  return Object.values(list);
}

/**
 * 取「当前被收起的工具名」——**清单池子必须带上它们**（2026-12-04 实测修的致命项）。
 *
 * ★ 多路合并（哪一路有就用哪一路，取不到就是空集，绝不抛错）：
 *   ① 本会话状态里的 hiddenNames（provider 每轮组装时算的，最准）；
 *   ② runtime.diagnose.protectBreakdown.collectible（最近一次收窄算出的 deny 名单，兜底）。
 *
 * @param {object} runtime
 * @param {any} agent
 * @returns {Set<string>}
 */
function hiddenNamesForList(runtime, agent) {
  const names = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value) names.add(value);
  };
  try {
    const state = stateOf(agent);
    if (state?.hiddenNames instanceof Set) {
      for (const name of state.hiddenNames) add(name);
    }
  } catch { /* 读不到就跳过：清单少几项也不能让工具整个失败 */ }
  try {
    const collectible = runtime?.diagnose?.protectBreakdown?.collectible;
    if (Array.isArray(collectible)) {
      for (const name of collectible) add(name);
    }
  } catch { /* 同上 */ }
  return names;
}

/**
 * 从宿主工具注册表取一份工具清单（dynamic_tools_list 列清单用；**唯一**来源）。
 *
 * ★★ 关键（2026-12-04）：**被收起的工具必须留下**。
 *   老口径用 `ctx.tools.executable(name, agent)` 过滤「真能调起来」的工具 ——
 *   而被收起的工具**按定义** not executable（它们就是被 restrict 掉的），
 *   于是这个过滤条件对本插件**正好反了**：清单里 145 个被收起的工具一个都列不出来，
 *   模型只能空手而归、再去猜名字（真实事故：连问 5 次 list 全空，最后刨磁盘才刨到）。
 *   ⇒ 现在是「**能直接调** ∪ **被收起的（经 dynamic_tools_invoke 能调）**」。
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} [hiddenNames] 本会话被收起的工具名
 * @returns {Promise<Array<{name: string, description: string, parameters: unknown}>>}
 */
export async function fallbackCatalog(ctx, agent, hiddenNames) {
  try {
    // ★ 先读会话作用域（含被收起的那些）；读不到再退回全局视图。
    let values = [];
    if (agent !== null && agent !== undefined) {
      try { values = await readToolSchemas(ctx, agent); } catch { values = []; }
    }
    if (values.length === 0) values = await readToolSchemas(ctx, undefined);
    if (values.length === 0) return [];
    // ★★ 先按「本会话工具池」过滤（2026-12-05 实测修的「清单在骗人」事故）。
    //   schemas() 给的是**所有注册过的**名字（比本会话多）；
    //   而「被收起的工具放行」那一路用的又是**全局** deny 名单
    //   ⇒ 清单里会冒出**本会话根本不存在**的工具（实测：exit_plan_mode）。
    //   模型拿清单里的名字去调只会得到 unknown tool —— 那是清单在骗人。
    //   ⇒ 池子只认本会话：明面且这一步真能用的 ∪ 本会话真被收走的。
    const scope = sessionToolScope(agent, ctx);
    if (scope) {
      const scoped = values.filter((entry) => {
        const name = entry?.name;
        return typeof name === 'string' && name && scope.has(name);
      });
      // 筛完空了 ⇒ 保留原清单（空清单比「多几项可能调不通的名字」更糟）
      if (scoped.length > 0) values = scoped;
    }
    const hidden = hiddenNames instanceof Set ? hiddenNames : new Set();
    // ★ 只列「真能调起来」的工具。schemas() 会给出所有注册过的名字，
    //   但注册 ≠ 能执行：被别的插件 restrict 掉的、条件式注册的都在里面。
    //   拿列表里的名字去 invoke 会直接报 unknown tool，那是清单在骗人。
    //   宿主自己判断「能不能调」用的就是 executable(name, agent)（dsh-ops 同款）。
    // ★ agent 为空时「不做过滤」而不是「过滤后剩零个」：
    //   executable(name, undefined) 在宿主里可能一律返回 false，
    //   那样清单会整个变空 —— 空清单比「多几个可能调不通的名字」更糟，
    //   因为模型会以为这个插件什么工具都能调、结果一个也拿不到。
    const canFilter = typeof ctx?.tools?.executable === 'function' && agent !== null && agent !== undefined;
    const usable = canFilter
      ? values.filter((entry) => {
          const name = entry?.name;
          if (typeof name !== 'string' || !name) return false;
          // ★★ 被收起的工具：**按定义** not executable，但经 dynamic_tools_invoke 可用
          //   ⇒ 这里必须放行，否则「被收起的 145 个」一个都列不出来。
          if (hidden.has(name)) return true;
          try { return Boolean(ctx.tools.executable(name, agent)); } catch { return false; }
        })
      : values;  // 宿主没这个 API、或拿不到 agent 时退回旧行为，不假装筛过
    return usable.map(toCatalogEntry).filter((entry) => entry !== null);
  } catch {
    return [];
  }
}

/**
 * 算「被收起的那些工具」占多少字符（用来算省了多少 token）。
 *
 * ★ 口径：被收起的工具的 schema 字符数 ÷ 3.5（estimateTokens）。
 *   读不到清单时返回 0 —— 上层据此**省掉**「省约 N tokens」这句话，
 *   绝不拿 0 冒充「省了 0 token」。
 * @param {object} runtime
 * @param {object} state 会话状态
 * @param {any} scope 会话作用域（取工具清单用）
 * @returns {number} 字符数
 */
function hiddenToolBytes(runtime, state, scope) {
  try {
    const hidden = state?.hiddenNames;
    if (!(hidden instanceof Set) || hidden.size === 0) return 0;
    const schemas = scopedSchemas(runtime?.ctx, scope);
    if (!Array.isArray(schemas) || schemas.length === 0) return 0;
    let bytes = 0;
    for (const schema of schemas) {
      const name = typeof schema?.name === 'string' ? schema.name.trim() : '';
      if (!name || !hidden.has(name)) continue;
      const entry = toCatalogEntry(schema);
      if (entry === null) continue;
      bytes += toolBytes(entry);
    }
    return bytes;
  } catch {
    // 读不到清单就说读不到（0），绝不影响状态自报。
    return 0;
  }
}

/**
 * 取「上次组装」的真实读数（**只读**：只取已经算好的读数，不改任何判定）。
 *
 * ★ 为什么不能只看 state.lastAssemble：
 *   本宿主版本的 assemble 值不带工具数组 → 那条 assemble 路（已整条删掉）
 *   永远走不到写 lastAssemble 那一段，
 *   会话级 lastAssemble 永远是 null → 状态工具只能显示「? ? ?」与「省约 0 tokens」。
 *   真实的「可见 / 保留 / 收起」读数在 runtime.diagnose 里（provider 每轮组装都记）。
 *
 * 来源（按顺序取第一个有真数的）：
 *   1. 会话级 state.lastAssemble —— assemble 带工具数组时才有（那条路已删 ⇒ 恒为 null）；
 *   2. 运行级 runtime.diagnose.lastAssemble —— 同上，但跨会话（runtime.json 里也有这一份）。
 *   3. 本会话当前读数 —— provider 刚算完的 visibleNames（保留）/ hiddenNames（收起）。
 *   4. runtime.diagnose.lastProvider —— provider 每轮组装的全局读数（total / visible / hidden）。
 *   都取不到 → null（渲染成「还没有组装记录」）。
 *
 * @param {object} runtime
 * @param {object} state 会话状态
 * @param {any} scope 会话作用域
 * @returns {{at: string|null, agentId: string|null, visible: number, kept: number, hidden: number, savedTokens: number}|null}
 */
function readAssembleReading(runtime, state, scope) {
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const savedFromBytes = () => estimateTokens(hiddenToolBytes(runtime, state, scope));

  for (const record of [state?.lastAssemble ?? null, runtime?.diagnose?.lastAssemble ?? null]) {
    if (!record || typeof record !== 'object') continue;
    const visible = count(record.visible);
    const kept = count(record.kept);
    const hidden = count(record.hidden);
    if (visible === null || kept === null || hidden === null) continue;
    const saved = count(record.savedTokens);
    return {
      at: typeof record.at === 'string' ? record.at : null,
      agentId: typeof record.agentId === 'string' ? record.agentId : null,
      visible,
      kept,
      hidden,
      savedTokens: saved !== null ? saved : savedFromBytes(),
    };
  }

  // ③ 本会话当前读数（provider 每轮组装都算一遍）。
  const kept = state?.visibleNames instanceof Set ? state.visibleNames.size : 0;
  const hidden = state?.hiddenNames instanceof Set ? state.hiddenNames.size : 0;
  if (kept + hidden > 0) {
    return {
      at: null,
      agentId: agentIdOf(scope),
      visible: kept + hidden,
      kept,
      hidden,
      savedTokens: savedFromBytes(),
    };
  }

  // ④ 全局读数（最近一轮组装的）。
  const provider = runtime?.diagnose?.lastProvider;
  const providerKept = count(provider?.visible);
  const providerHidden = count(provider?.hidden);
  if (providerKept !== null && providerHidden !== null) {
    const total = count(provider?.total);
    return {
      at: typeof provider?.at === 'string' ? provider.at : null,
      agentId: null,
      visible: total !== null ? total : providerKept + providerHidden,
      kept: providerKept,
      hidden: providerHidden,
      savedTokens: savedFromBytes(),
    };
  }
  return null;
}

/**
 * 读「某个代理自己那一份」的收窄读数（**只读**：只取已经算好的读数，不改任何状态）。
 *
 * ★ 为什么必须有这个函数（task-97）：
 *   收窄是**按代理**做的（每个代理的工具表不一样，deny 名单也不同），
 *   但读数以前只存在 `runtime.diagnose` 这个**全局单例**里 ⇒ 谁最后收窄谁赢，
 *   你在状态工具里看到的「收起 N 个」可能是**别的代理**的数
 *   （真机：同一份 runtime.json 里同时躺着三个不同代理的数）。
 *   现在每次成功收窄都把结果挂在这个代理自己的条目上（见 {@link applyRestrict}），
 *   这里只取「调用者自己那一条」——取不到返回 null，由调用方回落现有逻辑。
 *
 * @param {object} runtime
 * @param {any} agent 调用者所在的代理（可能 undefined）
 * @returns {{agentId: string, denyCount: number, keptCount: number, total: number}|null}
 */
function readAgentRestrictReading(runtime, agent) {
  try {
    if (!agent || typeof agent !== 'object') return null;
    const entry = runtime?.restrictedAgents?.get?.(agent);
    if (!entry || typeof entry !== 'object') return null;
    const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const denyCount = count(entry.denyCount);
    const keptCount = count(entry.keptCount);
    if (denyCount === null || keptCount === null) return null;
    const total = count(entry.total) ?? (denyCount + keptCount);
    // ★ agentId 取不到时给**空串**，不给 null（宿主的 output schema 不支持 null 变体）。
    const agentId = typeof entry.agentId === 'string' && entry.agentId
      ? entry.agentId
      : (agentIdOf(agent) ?? '');
    return { agentId, denyCount, keptCount, total };
  } catch {
    // 取读数失败**不许影响状态工具**（它只是自报状态，报不出来就回落）。
    return null;
  }
}

// ★ 宿主 register() 要求 output 为 { schema, render }（见 dsh-tools 校验与 codekg 的 OUTPUT 常量）。
//   这里把已有的 output(裸 schema) + 顶层 render 合成宿主认的形状，业务逻辑一行不动。
/**
 * 删掉对象里值为 null 的键（递归，只走普通对象/数组，别的原样返回）。
 *
 * ★ 为什么必须这么做（真踩过两次）：
 *   宿主的工具输出 schema 是**严格校验**——`{ type: 'integer' }` 表示「这个键存在时必须是整数」，
 *   它不接受 null。所以「取不到值就填 null」会让**整个工具**在运行时被判定输出非法：
 *     · value.lastAssemble must be an object   （第一次踩）
 *     · value.signalDepth must be an integer   （第二次踩）
 *   正确做法不是把类型放宽（宿主不支持 type 数组），而是**干脆不放这个键**：
 *   字段本来就不在 required 里，缺省即合法，渲染层照旧按「没有这个读数」处理。
 *
 * ★ 宿主的判定规则（读 dsh-tools/src/json-schema.ts 的 checkValue 得到的，别凭印象改）：
 *   1. 属性**声明了 type** → null 不合法（报 "value.x" must be a string / an object …）。
 *   2. 属性**没声明 type** → 只要求「是合法 JSON」，null 合法。
 *   3. required 里的键必须**存在**（缺了报 missing required property）。
 *   ⇒ 推论：**自己造的字段**（schema 里声明了类型）不能有 null；
 *     **原样透传下游的字段**（schema 里没声明类型）可以是 null。
 *
 * ★ opaqueKeys（第二个参数）：列出来的键**一个字节都不许动** ——
 *   它们的值是**下游工具的真实返回**（原样透传是本工具存在的意义），
 *   递归进去删 null 就是在篡改别人的数据；而且它们在 schema 里本来就没类型约束，
 *   null 是合法的，删掉反而会让 required 报 missing required property。
 *
 * @param {any} value
 * @param {string[]} [opaqueKeys] 原样透传、不许递归进去的键
 * @returns {any}
 */
function pruneNulls(value, opaqueKeys) {
  if (Array.isArray(value)) return value.map((item) => pruneNulls(item));
  if (value === null || typeof value !== 'object') return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const opaque = Array.isArray(opaqueKeys) ? opaqueKeys : null;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    // 原样透传的键：值**原封不动**地留着（null 也留着 —— 它在 schema 里本来就合法）。
    if (opaque && opaque.includes(key)) { out[key] = item; continue; }
    if (item === null) continue;
    out[key] = pruneNulls(item);
  }
  return out;
}

function withOutputShape(tool) {
  return { ...tool, output: { schema: tool.output, render: tool.render } };
}

/**
 * 读某个会话作用域当前「宿主准备发布」的工具 schema 清单。
 *
 * ★ 用 `ctx.tools.schemas(agent)`（会话作用域视图），不是全局视图 ——
 *   全局视图在 Web/Desktop 上读不到任何面向模型的工具（preset 把它们挂在会话作用域里）。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Array<{name: string}>}
 */
function scopedSchemas(ctx, agent) {
  const schemas = ctx?.tools?.schemas?.(agent);
  if (!Array.isArray(schemas)) return [];
  return schemas.filter((schema) => schema && typeof schema.name === 'string' && schema.name.trim());
}

/**
 * 列出某个会话作用域里的工具名。
 *
 * ★ 2026-12-05（task-37）：这里原来调判定层（lib/policy.js 的 decide）算「被收起的名字」，
 *   那条线是**统计式自动判定**（autoPolicy / minCalls / minSessionRatio / dynamic 四个键），
 *   它对「收不收工具」完全无效 ⇒ 整条删掉。
 *   ⇒ 真正被收起的工具名在 `runtime.diagnose.protectBreakdown.collectible`
 *     （computeDenyList 算出来的那份 deny 名单）—— hiddenNamesForList 已经把它并进清单。
 *   ⇒ 本函数现在只负责「列出会话作用域里的工具名」，`hidden` 恒为空集。
 * @param {any} ctx
 * @param {any} agent
 * @returns {{names: string[], hidden: Set<string>, schemas: Array<object>}}
 */
function hiddenNamesFor(ctx, agent) {
  const schemas = scopedSchemas(ctx, agent);
  const names = schemas.map((schema) => schema.name);
  return { names, hidden: new Set(), schemas };
}

/**
 * 能力目录在系统提示里的位置（宿主 dsh-system-prompt 的 SECTION_ORDERS 口径）。
 *
 * ★ 宿主那张表（dsh-system-prompt/src/index.ts:136-173）：
 *   HARNESS_IDENTITY -1000 / DEPLOYMENT_PERSONA_PREFIX 0 / PLAN_POLICY 500 / TEAM_POLICY 600 /
 *   PTC_ONLY 800 / FILE_REFERENCE 900 / TOOL_BASH 1000 … TOOL_COMPUTER_USE 3000 /
 *   MCP_SERVERS 3100 / TOOLS_SDK 5000 / DELIVERABLE_FILE_REFERENCES 9000 /
 *   STRUCTURED_OUTPUT 9900 / HARNESS_SOURCE 10000 / WEB_SURFACE 10100 /
 *   DEPLOYMENT_PERSONA_SUFFIX 10200
 * ★ 3200 = 排在宿主那批 tool:* 段与 mcp: 段**之后**、tools:sdk（5000）**之前**；
 *   **不跟身份段（-1000）抢最前面**，也不挤占工具说明段的位置。
 * ★ 这张表里没有「能力目录」这一格（那是宿主的集中分配表，第三方插件只能自己取数），
 *   所以这里用**字面数字**，并把理由写在上面。
 */
const CAPABILITY_CATALOG_ORDER = 3200;

/**
 * 能力目录：**每个前缀一句能力说明**。
 *
 * ★ 没登记的前缀走兜底文案（宁可笼统，也不瞎编具体能力）。
 * ★ 键是**前缀本身**（含下划线）；空前缀（''）= 名字里没有下划线的那批。
 */
const PREFIX_CAPABILITY = {
  '': '不带前缀的基础能力',
  'codekg_': '代码知识图谱：建图、查调用关系、影响面与差异核对',
  'continuum_': '会话重启、交接与恢复',
  'cua_': '桌面与浏览器的原生自动化',
  'mnemon_': '记忆与项目文档：召回、写入、归档',
  'intake_': '需求质询与开工前检查',
  'vault_': '密钥保管与授权动作',
  'goal_': '目标契约与里程碑记账',
  'terminal_': '持久终端会话管理',
  'ops_': '通用命令通道与后台作业',
  'native_': '本地团队外壳：角色、派活与验收清单',
  'session_': '历史会话与事件检索',
  'team_': '团队任务板',
  'debug_': '排障单：症状、假设与验证',
  'schedule_': '定时任务',
  'job_': '后台作业的输出与停止',
  'create_': '创建工作树与分支',
  'feishu_': '飞书会话切换与权限',
  'list_': '列表类查询',
  'user_': '用户侧终端读取',
  'web_': '网页检索与抓取',
};

/**
 * 按前缀把工具名分组（能力目录的分组规则；**纯函数、零 IO、确定性**）。
 *
 * ★ 规则（task-111 施工单）：
 *   · 前缀 = 工具名里第一个下划线之前那段 + 下划线；
 *     **没有下划线**的工具归到空前缀（清单里显示成「无前缀」一组）。
 *   · **≥2 个工具的前缀才成组**；
 *   · **只有 1 个工具的前缀** → 进「独立工具」，那里**列全名**。
 *   · 独立工具里**一个单工具前缀都不许自己成组**（这是判据，不是口味）。
 *
 * @param {string[]} toolNames
 * @returns {{groups: Array<{prefix: string, names: string[]}>, solo: string[]}}
 */
export function groupToolNames(toolNames) {
  const byPrefix = new Map();
  for (const raw of Array.isArray(toolNames) ? toolNames : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const cut = name.indexOf('_');
    // cut <= 0 ⇒ 名字里没有下划线（或以下划线开头）⇒ 空前缀。
    const prefix = cut > 0 ? name.slice(0, cut + 1) : '';
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
    byPrefix.get(prefix).push(name);
  }
  const groups = [];
  const solo = [];
  for (const [prefix, names] of byPrefix) {
    names.sort();
    if (names.length >= 2) groups.push({ prefix, names });
    else solo.push(names[0]);
  }
  groups.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  solo.sort();
  return { groups, solo };
}

/**
 * 把分组结果渲染成一段「能力目录」文本（给系统提示段用）。
 *
 * ★★ 硬红线：这里只输出**文字清单**（名字 + 能力说明），
 *   **工具本身永远不进上下文** —— 被收起的工具照旧不在模型的工具表里，
 *   要用只能靠 dynamic_tools_invoke 代理调用
 *   （用户原话：「我要的是不取回来直接去调用」）。
 * ★ 空字符串 = 这一轮没有东西要展示（宿主会把空段直接丢掉）。
 *
 * @param {string[]} toolNames 当前被收起的工具名
 * @returns {string}
 */
export function buildCapabilityCatalog(toolNames) {
  const { groups, solo } = groupToolNames(toolNames);
  if (groups.length === 0 && solo.length === 0) return '';
  const total = groups.reduce((sum, group) => sum + group.names.length, 0) + solo.length;
  const lines = [];
  lines.push(`## 被收起的工具（能力目录，共 ${total} 个）`);
  lines.push('它们当前不在你的工具清单里，但都能直接调用：dynamic_tools_invoke <工具名>；要完整清单用 dynamic_tools_list。');
  for (const group of groups) {
    const label = group.prefix === '' ? '无前缀' : group.prefix;
    const capability = PREFIX_CAPABILITY[group.prefix] ?? '其它低频工具';
    // 空前缀那组把**全名**列出来：这批工具光看「无前缀」猜不出是哪些。
    const names = group.prefix === '' ? ` —— ${group.names.join('、')}` : '';
    lines.push(`- ${label}（${group.names.length} 个）：${capability}${names}`);
  }
  if (solo.length > 0) lines.push(`独立工具（${solo.length} 个）：${solo.join('、')}`);
  return lines.join('\n');
}

/**
 * 读某个会话**当前实际被收起的工具名**（**只读**，一个字都不动收窄）。
 *
 * ★ 口径 = 宿主自己的视图：`agent.ctx.tools.view(agent)` 返回
 *   `{ visible, registrations, knownNames, restrictableNames }`；
 *   `restrictableNames` 是全局层（可被收）的工具，
 *   被 restrict 掉的那些**不在** `visible` 里
 *   （dsh-tools/lib/index.js:19648：`visible.set` 只在每层都 admits 时才发生）。
 *   ⇒ **restrictable \ visible** = 这个会话**当前真的被收走**的工具。
 *   —— 这正是喂给 `tools.restrict({ deny })` 的那份名单的**结果**，
 *      所以目录与模型真正看不见的东西**天然一致**。
 * ★ 为什么不自己再算一遍：算的那份是 computeDenyList 的 deny 名单，
 *   再算一遍就是**两份真相**（task-84 踩过的坑：两处口径不同，数字对不上）。
 * ★ 读不到就返回空数组 ⇒ 这一轮不展示目录（绝不让组装失败）。
 *
 * @param {any} agent 当前会话
 * @returns {string[]}
 */
function hiddenToolNamesForScope(agent) {
  try {
    if (!agent || typeof agent !== 'object') return [];
    const tools = agent?.ctx?.tools;
    if (!tools || typeof tools.view !== 'function') return [];
    const view = tools.view(agent);
    const restrictable = view?.restrictableNames;
    if (!restrictable || typeof restrictable[Symbol.iterator] !== 'function') return [];
    const visible = view?.visible;
    const hidden = [];
    for (const name of restrictable) {
      if (typeof name !== 'string' || !name) continue;
      if (visible && typeof visible.has === 'function' && visible.has(name)) continue;
      hidden.push(name);
    }
    return hidden;
  } catch {
    return [];
  }
}

/**
 * 取「本会话工具池」的名字集合（dynamic_tools_list 的清单只列这些）。
 *
 * ★ 口径 = 宿主自己的视图：agent.ctx.tools.view(agent) 返回
 *   { visible, registrations, knownNames, restrictableNames }。
 *   本会话工具池 = ① 明面且**这一步真能用**的 ∪ ② 本会话**真被收走**的：
 *     ① registrations 里 when 为空的那批 —— 这正是宿主 executable() 的口径
 *        （带 when 条件注册的 = 条件式注册，例如只在计划模式才有的
 *        exit_plan_mode；这一步它根本不在可用集合里）；
 *     ② hiddenToolNamesForScope(agent)（restrictable \\ visible）——
 *        它们能经 dynamic_tools_invoke 调，**必须留着**。
 *
 * ★ 为什么必须有这一步（2026-12-05 实测修的）：
 *   schemas() 给的是所有注册过的名字（比本会话多）；
 *   「被收起的工具放行」那一路用的又是**全局** deny 名单
 *   ⇒ 清单里冒出本会话根本不存在的工具（实测：exit_plan_mode）。
 *
 * ★ 兜底：读不到（view 不存在 / 抛错 / 算出来是空集）⇒ 返回 null，
 *   调用方**不筛**（退回旧行为）—— 空清单比「多几项可能调不通的名字」更糟。
 *
 * @param {any} agent 当前会话
 * @param {any} [ctx] 宿主 ctx（agent 自己没有 ctx 时拿它兜底）
 * @returns {Set<string>|null} null = 读不到本会话工具池（调用方别筛）
 */
function sessionToolScope(agent, ctx) {
  try {
    if (!agent || typeof agent !== 'object') return null;
    const agentTools = agent?.ctx?.tools;
    const tools = (agentTools && typeof agentTools.view === 'function')
      ? agentTools
      : (ctx?.tools && typeof ctx.tools.view === 'function' ? ctx.tools : null);
    if (!tools) return null;
    const view = tools.view(agent);
    if (!view || typeof view !== 'object') return null;
    const scope = new Set();
    // ① 明面且这一步真能用的（when 有值的 = 条件式注册，这一步用不了）
    const registrations = view.registrations;
    let usable = 0;
    if (registrations && typeof registrations.forEach === 'function') {
      registrations.forEach((registration, name) => {
        if (typeof name !== 'string' || !name) return;
        if (registration?.when === void 0) {
          scope.add(name);
          usable += 1;
        }
      });
    }
    if (usable === 0) {
      // 宿主没给 registrations ⇒ 退回 visible（此时分不出条件式注册）
      const visible = view.visible;
      if (visible && typeof visible.forEach === 'function' && typeof visible.get === 'function') {
        visible.forEach((_definition, name) => {
          if (typeof name === 'string' && name) scope.add(name);
        });
      } else if (visible && typeof visible[Symbol.iterator] === 'function') {
        for (const name of visible) {
          if (typeof name === 'string' && name) scope.add(name);
        }
      }
    }
    // ② 本会话真被收走的那批（复用现成口径，别重写）
    for (const name of hiddenToolNamesForScope(agent)) scope.add(name);
    // 空集 = 读不到 ⇒ 不筛（清单别整个清空）
    return scope.size > 0 ? scope : null;
  } catch {
    return null;
  }
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   `ToolProviderResult = { schemas: readonly ToolSchema[], knownNames?: readonly string[] }`
 *   —— provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步释放」都是天然的：放行过的工具下一轮就出现在清单里。
 *
 * ★ fail-open：provider 抛异常时**返回全部 schema**（一个工具都不许少）。
 *   让会话失去工具比多花一点 token 严重得多。
 * @param {any} ctx
 * @param {object} runtime
 * @param {any} agent 该 provider 所属的会话（注册在会话作用域上）
 */
/**
 * 取一个「可能不存在」的服务。
 *
 * ★ cordis 的硬规矩：**不写进 `inject` 的服务不能用 `ctx.xxx` 直接取**，
 *   否则抛 `cannot get property "xxx" without inject`（真机读数：上一版就是
 *   `ctx.agents` 抛错，把整个 effect（含 provider 注册）一起带坏了）。
 *   `ctx.get(name)` 是可选访问，取不到返回 undefined，不抛。
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
function optionalService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get(name);
      if (service !== undefined && service !== null) return service;
      // strict=false 兜底：strict=true 要求提供方 fiber 处于 active 状态，
      // 否则取不到（真机读数：agents service unavailable）。
      const relaxed = ctx.get(name, false);
      if (relaxed !== undefined && relaxed !== null) return relaxed;
    }
  } catch { /* ignore */ }
  try {
    const service = ctx?.[name];
    if (service !== undefined && service !== null) return service;
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步放行」都是天然的。
 *
 * ★ ★ **provider 的结果是并集，删不掉东西** —— 这是宿主的事实，不是我们的选择：
 *   宿主自己在 `dsh-tools/lib/index.js:2802` 注册了一个**全局** provider
 *   （`ctx.systemPrompt.tools((context) => this.wireSchemas(context.scope))`），
 *   它每轮发布该作用域 `view(scope).visible` 的**全部**工具（`:2932-2944`）；
 *   而 `SystemPrompt.assemble()` 对多个 provider 的结果是**并集**
 *   （`dsh-system-prompt/lib/index.js:365-378`：`collected.push(...schemas)`）。
 *   → 在这里发布一份「收窄后的清单」只会造成**重复声明**，模型看到的还是一个都没少。
 *   → 真正能让模型少看到工具的，是**会话作用域上的 `tools.restrict`**
 *     （见 {@link applyRestrict}）：宿主下一轮组装时，dsh-tools 的 provider 读的是
 *     `view(scope).visible`（`dsh-tools/lib/index.js:2802` + `:3069`），
 *     被 restrict 掉的工具自然就不在那份清单里。
 *
 * ★ 所以本 provider 的职责是：**每轮按 scope 重算 + 记账**（diagnose）；
 *   真正的裁剪由 {@link applyRestrict} 的 `tools.restrict` 完成。
 *   （assemble waterfall 那条路已在 2026-12 整条删掉：宿主给的 assembly 不带
 *    tools 数组 ⇒ 每次都走降级分支，一个工具都没收过。）
 *   `schemas: []` = 不往并集里再加东西（避免重复声明）。
 *
 * ★ fail-open：provider 内部任何异常都不许影响组装（返回空 schemas = 不加不减）。
 * @param {object} runtime
 */
function makeToolProvider(runtime) {
  return (context) => {
    const scope = context?.scope ?? runtime.fallbackScope;
    const state = stateOf(scope);
    try {
      runtime.diagnose.providerCalls += 1;
      const { names, hidden } = hiddenNamesFor(runtime.ctx, scope);
      const resident = names.filter((name) => !hidden.has(name));
      state.hiddenNames = hidden;
      state.residentNames = new Set(resident);
      // ★ 别名去掉（task-97）：原来「可见」是直接**指向「常驻」那同一个 Set 对象**的别名
      //   （没复制），于是两个读数永远一模一样（实测 89/89）—— 其实只是同一个读数报了两遍。
      //   现在各存一份（复制），互不影响。
      state.visibleNames = new Set(resident);
      // ★★ protectedKept 对应的**名字集合**（task-84）：
      //   以前只有「个数」，两个「保护集」的数字只能靠猜（真机上 41 vs 68 差 27）。
      //   现在把名字一起记下来 —— 诊断与判定层是不是同一份，**逐名一眼看得见**。
      //   ★ protectedKept 的**值一个字没改**（同一个 filter，只是算一次存两份）。
      const protectedNames = names.filter((name) => isProtectedTool(name)).sort();
      runtime.diagnose.lastProvider = {
        at: new Date().toISOString(),
        scope: scope?.id ?? null,
        total: names.length,
        visible: resident.length,
        hidden: hidden.size,
        protectedKept: protectedNames.length,
        protectedNames,
        mechanism: 'tools.restrict',
      };
      // ★ 这次读数**当场落盘**（task-84）：
      //   之前那次落盘发生在**设 lastProvider 之前**
      //   ⇒ 「provider 报了多少」与「runtime.json 里记了多少」本来就可能对不上。
      //   这里补一次落盘，让这份读数在产生的那一刻就在盘上。
      writeRuntimeSnapshot(runtime);
      // schemas 为空 = 不往并集里再加东西（避免重复声明）；knownNames 给出全量名字。
      return { schemas: [], knownNames: names };
    } catch (error) {
      runtime.log.warn(`dsh-dynamic-tools: 工具声明提供者失败（已放行全部工具）：${String(error)}`);
      runtime.diagnose.providerError = String(error);
      return { schemas: [], knownNames: [] };
    }
  };
}

/**
 * 把**运行时**读数写进 runtime.json。
 *
 * ★ 为什么要有这个文件：boot.json 只在插件启动时写两次（apply() 里），
 *   里面的 providerCalls **永远是开机那一刻的值**（0）。
 *   把它当「运行读数」读会得出完全错误的结论 —— 这一条已经坑过一轮。
 *   runtime.json 每次组装/每次收窄后重写，装的才是**当下**的读数。
 *   ★ 读它时注意：里面**没有**「组装次数」这类计数器（那条路已删、字段也删了）——
 *     看到的每个数字都有写者；**看不到就是「没这项」，不是「这项是 0」**。
 * @param {object} runtime
 */
function writeRuntimeSnapshot(runtime) {
  try {
    writeJsonAtomic(path.join(runtime.dataDir, 'runtime.json'), {
      at: new Date().toISOString(),
      version: runtime.version,
      diagnose: runtime.diagnose,
    }, runtime.log);
  } catch (error) {
    // 读数写不下去也不许影响会话（收窄比读数重要）—— 但必须**留痕**。
    // ★ 为什么这一处必须留痕：runtime.json 是**唯一的运行读数文件**，
    //   它写失败却一声不吭 ⇒ 排查的人会把「上一次写成功时的旧读数」
    //   当成「当下的读数」来读（真机上就这么被坑过：以为读数是最新的，其实是旧的）。
    //   留痕**不改变控制流**：异常照样被吞掉，只是多一句 warn。
    try {
      runtime.log.warn('dsh-dynamic-tools: 写 runtime.json 失败（已忽略）：' + errorText(error));
    } catch { /* 忽略：连日志都写不出去也不能影响会话 */ }
  }
}

/**
 * 记一次代理调用并**立刻**落盘。
 *
 * ★ 为什么要单独写：对外报的那句「代理执行：调用 0 次」不可信 ——
 *   计数只活在内层 state 里，而快照只写 runtime.diagnose，于是永远是 0。
 *   排障时这直接导致「分不清是没调用还是调用失败」。
 */
function recordInvoke(runtime, patch) {
  try {
    const diagnose = runtime.diagnose;
    diagnose.invokeCalls = (diagnose.invokeCalls ?? 0) + 1;
    if (patch.ok) diagnose.invokeOk = (diagnose.invokeOk ?? 0) + 1;
    diagnose.lastInvoke = { at: new Date().toISOString(), ...patch };
    writeRuntimeSnapshot(runtime);
  } catch (error) {
    // 记账失败不许影响代理调用本身 —— 但必须**留痕**。
    // ★ 为什么这一处必须留痕：对外报的那句「代理执行：调用 0 次」
    //   不可信 ⇒ 排障时要「分不清是没调用还是调用失败」。
    //   记账失败却一声不吭，正好让人在这两者之间猜。
    //   留痕**不改变控制流**：异常照样被吞掉，只是多一句 warn。
    try {
      runtime.log.warn('dsh-dynamic-tools: 记代理调用读数失败（已忽略）：' + errorText(error));
    } catch { /* 忽略：连日志都写不出去也不能影响代理调用 */ }
  }
}

/**
 * 我们自己的工具名（**永远不进 deny 名单**）。
 *
 * ★ 为什么单独钉一份：deny 名单里一旦出现 dynamic_tools_invoke，
 *   模型就再也找不回被收起的工具 —— 插件把自己锁死。
 *   这份名单是**结构上**的保险，与 PROTECT_TOOLS 的内容无关。
 */
const OWN_TOOL_NAMES = new Set([
  'dynamic_tools_list',
  'dynamic_tools_invoke',
]);

/**
 * **永远不会被收起**的工具全集 = 内置保护名单 ∪ 我们自己的工具。
 *
 * ★ 为什么要在接线侧再拼一次：
 *   lib/policy.js 的 PROTECT_TOOLS 是**另一个文件**（本单写区只有 lib/index.js），
 *   而我们的元工具**必须**留在模型面前 —— 它们是「取回被收起的工具」的唯一通路，
 *   被收掉 = 模型再也找不回被收起的工具，插件把自己锁死。
 *   所以凡是要判断「这个工具是不是被藏了」的地方一律用这个集合，
 *   而不是只看 PROTECT_TOOLS（否则我们的元工具会被算成「按需工具」，
 *   被收掉，或者被误判成「模型凭记忆调了被藏的工具」而弹一句废话）。
 */
// （原先这里是 `const NEVER_HIDDEN = new Set([...PROTECT_SET, ...OWN_TOOL_NAMES])` ——
//   现在保护集合是**运行时算出来的**，判定走 isNeverHidden()，见文件上方。）

/**
 * 当前配置下「要对主代理收起」的工具名。
 *
 * ★ 这里**不能**拿 PROTECT_TOOLS 当否决票：
 *   保护名单的语义是「统计收窄永不收它」（它的来历是一次真实事故：
 *   lazy-tools 收窄后 write/edit/subagent 一起消失、会话当场废掉）；
 *   而「主代理隐藏」是**另一种语义** —— 只对主代理收起、子代理保留，
 *   且模型还能用 dynamic_tools_invoke 代跑，不存在「会话失去行动能力」的风险。
 *   之前这里用 PROTECT_SET 过滤，edit / write 被**全部滤掉**（函数返回 []），
 *   「主代理隐藏」这个功能等于没做（task-28 诊断结论）。
 *   现在只排除**我们自己的元工具**（OWN_TOOL_NAMES：它们本来就不许被收）。
 * @param {object} runtime
 * @returns {string[]}
 */
export function mainAgentHiddenToolNames(runtime) {
  const configured = Array.isArray(runtime?.config?.mainAgentHidden)
    ? runtime.config.mainAgentHidden
    : MAIN_AGENT_HIDDEN;
  return configured.filter((name) => typeof name === 'string' && name && !OWN_TOOL_NAMES.has(name));
}

/**
 * 把一个异常变成**可读原文**（不许只写 '[object Object]'）。
 *
 * ★ 为什么单独抽一个函数：读数里必须能看到「到底抛的什么」。
 *   静默吞掉错误是这一层最不能犯的错（真机上就栽过：插件加载了、boot.json 写了，
 *   三个注册点全失败却一点痕迹都没留下）。
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  try {
    if (error === null || error === undefined) return String(error);
    if (typeof error === 'string') return error;
    if (typeof error.message === 'string' && error.message) return error.message;
    return String(error);
  } catch {
    return '未知错误';
  }
}


/**
 * 委派深度：0 = 主代理，>=1 = 子代理。
 *
 * ★ 字段来源：agent.session.header / agent.options —— 与官方 `dsh-subagent` 的
 *   depth.ts 同一套口径（`Math.max(header.delegationDepth ?? 0, options.subagentDepth ?? 0)`）。
 * @param {any} agent
 * @returns {number}
 */
export function delegationDepthOf(agent) {
  const h = agent?.session?.header;
  const rt = agent?.options?.subagentDepth;
  return Math.max(h?.delegationDepth ?? 0, Number.isSafeInteger(rt) && rt > 0 ? rt : 0);
}

/**
 * 只在能确证是主代理时返回 true；拿不到证据就返回 false（宁可不收，不误伤子代理）。
 *
 * ★ 判据依据（task-29 查证，官方先例 + 真机写盘读数双重对证）：
 *   - 官方 `dsh-subagent/src/depth.ts`：委派深度 = max(header.delegationDepth, options.subagentDepth)
 *   - 官方 `dsh-agent-team/src/index.ts:82`：`agent.session.header.origin === 'subagent'`
 *   - 真机写盘：主代理 session header = { delegationDepth: 0 }（没有 origin）；
 *                子代理 = { delegationDepth: 1, origin: 'subagent' }（还有 parentSession）
 * ★ 拿不到 header 时返回 false：宁可**不收**（功能没生效），也**不误伤子代理**
 *   （子代理失去 edit/write ⇒ 「派活给子代理写文件」整条流程断掉）。
 * @param {any} agent
 * @returns {boolean}
 */
export function isMainAgent(agent) {
  const h = agent?.session?.header;
  if (!h) return false;
  if (h.origin === 'subagent') return false;
  return delegationDepthOf(agent) === 0;
}

/**
 * 算一个会话的 deny 名单（**只收全局层的工具**）。
 *
 * ★ 关键约束（宿主源码 dsh-tools/lib/index.js:2991-3005）：
 *   tools.restrict({deny}) 只接受 view(scope).restrictableNames 里的名字 ——
 *   也就是全局层（+ 祖先层）的工具；会话自己那一层注册的工具**收不掉**
 *   （view():3071-3073 把 own 层无条件加进 visible）。
 *   名字不认识会**抛错**，所以名单必须先跟 restrictableNames 求交集。
 *
 *
 * @param {object} runtime
 * @param {any} scopeCtx 会话作用域的 ctx（agent.ctx）
 * @param {any} agent
 * @returns {{deny?: string[], total?: number, error?: string}}
 */
export function computeDenyList(runtime, scopeCtx, agent) {
  const tools = scopeCtx?.tools;
  if (!tools || typeof tools.view !== 'function') {
    return { error: '会话 ctx 上没有 tools 服务' };
  }
  let view = null;
  try {
    view = tools.view(agent);
  } catch (error) {
    return { error: 'tools.view 失败：' + String(error) };
  }
  const restrictable = [...(view?.restrictableNames ?? [])];
  if (restrictable.length === 0) return { error: '没有可收的全局工具' };

  // ★ 保护集合**只算一次**（2026-12-02 task-84 的真机事故：诊断那份单独算、
  //   判定层那份又算一次 ⇒ 两个数天生可能不同；而且诊断那段引用过一个**根本没定义的**
  //   protectedSet ⇒ 抛 ReferenceError ⇒ runtime.json 里留下的是**上一轮的旧值**，
  //   看着像「改了没生效」）。
  //   ★ 2026-12-05（task-37）：判定层（decide）连同它的统计分支**整条删掉了** ——
  //   它算出来的 resident 混着统计常驻，可见性**只由「勾选」决定**（见下面 visible 三个来源）。
  //   ⇒ 现在这里算出来的保护集合**只用于诊断**（protectedPackages 那几行）。
  const expanded = expandProtectedTools(restrictable, runtime);
  // ★★ 「可见」= **只有勾选说了算**（2026-12-04 task-105，用户拍板的新口径）。
  //
  //   用户原话：「保护名单就是勾选名单，这两个是一个东西，所以只留第二道关卡就好了，
  //   **不勾的就不保护**」⇒ 「可见」只由三样东西组成：
  //     ① 勾选的包/工具（packageVisible，来自 isResident —— 它已含 LOCKED_PACKAGES 短路）
  //     ② 手动常驻名单（config.resident，用 lib/policy.js 导出的 toMatcher 判断）
  //     ③ 本插件自己的元工具 + 宿主保留名 run_code（结构上不能收，见 isNeverHidden）
  //
  //   ★ **统计完全不参与**：原先 visible 里并着 decision.resident，它混着「统计常驻」，
  //     于是同一份勾选会因调用次数不同而收出**不同**的名单 —— 那正是用户不想要的「自动」。
  //     统计只用来在设置页显示数字给人看，由用户自己判断勾哪些。
  //   ★ 2026-12-05（task-37）：判定层（decide）连同它的统计分支**整条删掉了**，
  //     这里连一次 decide() 都不调。
  //   ★ 保护名单**不再是第二道关**：原先 expanded.tools（保护名单）整包并进 visible，
  //     现在它的内容由「勾选」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
  const protectNames = [...OWN_TOOL_NAMES, 'run_code'];
  // ★★ 按插件包常驻（v4，2026-11-30 用户拍板的简化方案）。
  //
  //   为什么不再按「调用频率统计」精挑：实测前 5 个工具占 68.7%、前 25 个占 91.2%，
  //   调用极度集中；但按工具挑维护不住（插件一增删工具就漏），按包一刀切覆盖 78.4%
  //   且规则一句话说清。
  //   ★★ packageResident=false **没有**「退回统计式名单」那条退路（那条路 2026-12-05 已删）：
  //     packageMode=false ⇒ packageVisible 直接为空 ⇒ 只剩「手动常驻名单 + 元工具」可见，
  //     其余几乎全部收起（想一个都不收请用 narrow:false）。
  const packageMode = runtime.config?.packageResident !== false;
  // ★★ 2026-12-04（task-18）：residentPackages 装的是**工具名前缀**（codekg_ / ops_ / …）。
  //   老配置里的**包名**由 lib/packages.js 的 resolveResidentSelection 在**读的时候**换算
  //   （并留「老包名」兜底档 ⇒ 归属数据拿不到时也不丢常驻）。
  //   ⇒ **profile 文件一个字都不改**，迁移不靠写回。
  const pkgCfg = {
    residentPackages: runtime.config?.residentPackages,
    residentTools: runtime.config?.residentTools,
    packageOverrides: runtime.config?.packageOverrides,
  };
  const packageVisible = new Set();
  if (packageMode) {
    for (const name of restrictable) {
      if (isResident(name, pkgCfg)) packageVisible.add(name);
    }
  }

  // 手动常驻名单（config.resident）：显式写出来的「这几个永远留着」。
  const manualResident = toMatcher(runtime.config?.resident);

  // ★★ 逃生口：narrow 关掉 ⇒ 一个都不收。
  //   ★ 这条判断**必须留在本函数里**（不能只靠 applyRestrict 那道）：
  //     判定层（decide）已删（2026-12-05 task-37），这里可见性只由 visible 决定 ——
  //     不在这里自己判 narrow，narrow:false 就会照样收。
  const narrowOn = runtime.config?.narrow === true;

  const visible = new Set();
  if (!narrowOn) {
    // 逃生口：全部可见 ⇒ deny 为空。
    for (const name of restrictable) visible.add(name);
  } else {
    // ① 勾选的包/工具
    for (const name of packageVisible) visible.add(name);
    // ② 手动常驻名单
    for (const name of restrictable) {
      if (manualResident(name)) visible.add(name);
    }
    // ③ 本插件元工具 + 宿主保留名
    for (const name of protectNames) visible.add(name);
  }

  // ★ 主代理偏只读：edit / write 对**主代理**收起，子代理保留（restrict 按 scope 隔离，
  //   宿主 dsh-tools/lib/index.js:449「Restrict global tools for THE CALLING AGENT SCOPE」）。
  //   `agent` 为 undefined 表示全局视图（不是某个具体代理），此时不收起。
  //   ★★ **必须判「是不是主代理」**：`agent !== undefined` 对**每一个**代理都为真
  //   （task-28 诊断发现的第二处缺陷）—— 照旧写就会把子代理的 edit / write 也收掉，
  //   「派活给子代理写文件」整条流程会断。
  //   判据见 isMainAgent()：拿不到证据就返回 false（宁可不收，不误伤子代理）。
  const hidesForMainAgent = packageMode
    && agent !== undefined
    && isMainAgent(agent)
    && runtime.config?.mainAgentReadOnly !== false;

  const deny = [];
  for (const name of restrictable) {
    if (isNeverHidden(name)) continue;     // 保护名单 + 我们的元工具永不收
    if (name === 'run_code') continue;        // 宿主保留的传输名（restrict 会拒）
    if (visible.has(name)) continue;          // 常驻 ⇒ 看得见
    deny.push(name);
  }

  // ★ edit / write：即使在「可见」集合里也要对主代理收起。
  //   注意这里**追加**到 deny，而不是从 visible 删 —— 语义更直白，且不动上面的判定链。
  if (hidesForMainAgent) {
    for (const name of mainAgentHiddenToolNames(runtime)) {
      if (OWN_TOOL_NAMES.has(name)) continue;  // 我们的元工具永远赢（不许收自己）
      if (!restrictable.includes(name)) continue;
      if (!deny.includes(name)) deny.push(name);
    }
  }

  // ★ 诊断：把三个集合**连名字**一起记进 runtime.json ——
  //   「省 token 归零」这类问题**必须能从 runtime.json 直接读出是哪一层算错了**，
  //   不能靠猜（2026-12-02 task-82 的教训：两份政策不一致，保护集合膨胀到 92 个，
  //   结果一个工具都收不起来，而 diagnose 里只写着 protectedKept:92，看不出是谁）。
  runtime.diagnose.protectBreakdown = {
    at: new Date().toISOString(),
    // ★ 这是**哪个 agent** 的口径（task-84）：
    //   2026-12-02 真机上「诊断 41」与「lastProvider.protectedKept 68」被拿来互校，
    //   但它们**分属两个不同的 agent**（mnemon-r vs session-c7db8d03），
    //   工具表根本不是同一张 ⇒ 数字天生不相等，不是哪边算错了。
    //   把 agent 记下来，下次一眼就知道该不该比。
    agentId: agent?.id ?? null,
    total: restrictable.length,
    // ★ 这里的 protected = 上面 expandProtectedTools() 算出来的那一份（同一个对象）
    //   ⇒ 诊断与运行时用的是同一份，不会「诊断说 41 个、真机保护 68 个」
    //   （2026-12-02 task-83/84 的教训）。
    // ★ 「结构上不可收」的集合 = 本插件元工具 + 宿主保留名（run_code）。
    //   原先这里是「保护名单」（宿主原生 + 按包展开）—— 那是一道**独立的关**，
    //   与「只有勾选决定」冲突，已删（2026-12-04 task-105）。
    //   ★ 原保护名单那些工具现在的去向由 visible 表达（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
    //   ★ protectedCount 必须等于 protected 的长度（verify-protect-breakdown.mjs 在断言）。
    protectedCount: protectNames.length,
    protected: [...protectNames].sort(),
    // ★★ 但「保护集」和「宿主挡下的工具数」**不是一回事**：
    //   protectedCount = 受保护的**工具名**（判定层的输入）；
    //   keptByProtect  = 宿主**真的没有收走**的那些（判定层算完、deny 循环里被放过的）。
    //   两个数不同是正常的（前者含常驻包，后者是「因受保护而没被收」）。
    //   宿主自己的读数是 lastProvider.protectedKept（= names 里 isProtectedTool 的个数），
    //   那是**会话作用域**上的数，与这里的全局层不是同一个集合 —— 不要拿它们互相校。
    //   这里把两者都记下来，并注明各自的口径，避免下次再被拿来对数。
    visibleCount: visible.size,
    visible: [...visible].sort(),
    collectibleCount: deny.length,
    collectible: [...deny].sort(),
    protectedPackages: [...expanded.byPackage.entries()]
      .filter(([pkg]) => PROTECT_PACKAGE_SET.has(pkg))
      .map(([pkg, tools]) => ({ package: pkg, tools: tools.length })),
  };

  return { deny, total: restrictable.length };
}

/**
 * 对一个会话**一次性**收窄：在会话作用域上 deny 掉非常驻工具。
 *
 * ★ 为什么是 restrict 而不是 assemble：
 *   本宿主版本的 assemble **每轮都在跑**（真机读数：assemble 计数是几百，**不是 0**），
 *   但宿主给过来的 assembly **不带工具数组** ⇒ 那条路**收不到工具**，永远空跑
 *   （该路已在 2026-12 整条删掉）。restrict 作用在**会话作用域的可见性**上，
 *   宿主下一轮组装时读到的就是收窄后的清单（dsh-tools 的 provider 读 view(scope).visible）。
 *   参照宿主自己的用法：dsh-subagent/lib/index.js:395
 *   「childCtx.tools.restrict(composition.toolFilter)」。
 *
 *
 * ★ 任何一步抛错 → 记原文到 runtime.diagnose，并以「**放行全部工具**」收场：
 *   这一轮不收窄（deny 为空），绝不让会话变成「工具全没」。
 *   （本机真实事故：lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉。）
 *
 * @param {object} runtime
 * @param {any} agent
 * @param {string} source 触发来源（写进读数，便于判断哪条路生效）
 * @returns {boolean} 是否真的收窄了
 */
/**
 * 取「这个 agent 当前能看到的、可被收窄的工具名」。
 * ★ 只读，不改任何状态；拿不到就返回空数组（调用方按「空表」处理，不会误判）。
 * @param {any} agent
 * @returns {string[]}
 */
export function collectRestrictableNames(agent) {
  try {
    const tools = agent && agent.ctx && agent.ctx.tools;
    if (!tools || typeof tools.view !== 'function') return [];
    const view = tools.view(agent);
    const names = view && view.restrictableNames;
    if (!names) return [];
    // ★ 不能只认 Array（2026-12-03 踩过）：宿主的 restrictableNames 可能是 Set，
    //   用 Array.isArray 判会**直接返回空**，于是「名单一律为空」，
    //   而同一份数据在 computeDenyList 里用展开运算符却能正常用 —— 两处判据不一致。
    //   这里统一用展开（数组、Set、任何可迭代都吃）。
    try { return [...names].filter((x) => typeof x === 'string'); } catch { return []; }
  } catch {
    return [];
  }
}

/**
 * 取「这个 agent 当前**已知**的全部工具名」（**全量口径**）。
 *
 * ★ 为什么另起一个函数、**不动** collectRestrictableNames：
 *   collectRestrictableNames 取的是 view(agent).restrictableNames ——
 *   按宿主 dsh-tools 的 view() 实现（@deepseek-ai/dsh-tools/src/index.ts:199-227），
 *   restrictableNames 只收 **inherited**（全局层 + 祖先层）的名字，
 *   **会话自己那一层（own）的注册不收**。
 *   而会话自己那一层里就有工具（dsh-ops 发布的 ops_*、本插件的 dynamic_tools_*），
 *   它们**不在 restrictableNames 里** ⇒ 归属表漏掉它们 ⇒ 设置页勾不到、
 *   它们被当成「非常驻」收起。
 *   view(agent).knownNames = inherited ∪ own，**才是全量口径**。
 *   ★ 原函数另有一处调用点（算工具表签名，决定要不要重算 restrict）——
 *     那边必须继续用 restrictableNames（表没变就零开销返回），
 *     所以这里**另起函数**，两处口径各归各位。
 *
 * ★ 只读、不改任何状态；拿不到就返回空数组（坏输入一律不抛错，fail-open）。
 *
 * @param {any} agent
 * @returns {string[]}
 */
export function collectAllNames(agent) {
  try {
    const tools = agent && agent.ctx && agent.ctx.tools;
    if (!tools || typeof tools.view !== 'function') return [];
    const view = tools.view(agent);
    if (!view) return [];
    // ★ 优先 knownNames（全量：inherited ∪ 会话自己那一层）
    const known = view.knownNames;
    if (known && typeof known[Symbol.iterator] === 'function') {
      try {
        const list = [...known].filter((x) => typeof x === 'string' && x);
        if (list.length > 0) return list;
      } catch { /* 取不到就落回下面那份 */ }
    }
    // ★ 落回：全局层那一份（与 collectRestrictableNames 同口径）
    const restrictable = view.restrictableNames;
    if (!restrictable || typeof restrictable[Symbol.iterator] !== 'function') return [];
    try { return [...restrictable].filter((x) => typeof x === 'string' && x); } catch { return []; }
  } catch {
    return [];
  }
}

/**
 * 工具名集合的指纹：排序后拼接。
 * ★ 为什么排序：宿主每次给的顺序不保证稳定，不排序会把「顺序变了」误判成「表变了」，
 *   于是每步都重建 restrict（白跑 + 抖动）。
 * ★ 为什么用拼接而不是数量：数量相同但关一个开一个，也必须算变。
 * @param {string[]} names
 * @returns {string}
 */
export function signatureOfNames(names) {
  if (!Array.isArray(names) || names.length === 0) return '';
  return names.length + '|' + names.slice().sort().join('\u0000');
}

/**
 * ★ 归属跟随**实时工具表**（2026-12-03，方案 A）。
 *
 * 为什么需要它：归属缓存原本只在 apply() 时算一次，而那个时刻**还没有会话**，
 * 手上只有 ctx.tools.schemas() 那几路 —— 它看不到**发布层**的工具
 * （dsh-ops 的 ops_bash / ops_grep … 全在发布层）。结果就是 ops 那批工具没有归属，
 * 被当成非常驻收起，设置页显示 0 工具。
 *
 * 而会话一旦出现，宿主给的 restrictableNames 就是**完整表**（含发布层）。
 * 所以：每步都拿它比对签名，表变了就用完整表重算一次归属；表没变零开销返回。
 *
 * ★ 与「读别人的插件」的区别：这里**唯一的数据源是宿主自己**，
 *   不读 dsh-autorestart、不读任何落盘快照 —— 谁装都成立。
 */
/** 启动时扫到的已安装插件清单（模块级：供会话里按实时工具表重算归属时复用）。
 *  ★ 必须声明在使用点**之前**：let 有 TDZ，放后面赋值会抛 ReferenceError。 */
let ownerPackagesForLive = null;

function refreshOwnerFromLiveTable(runtime, agent) {
  const d0 = runtime.diagnose;
  try {
    const liveNames = collectAllNames(agent);
    d0.ownerProbe = { at: new Date().toISOString(), count: Array.isArray(liveNames) ? liveNames.length : -1 };
    // ★ 探针必须**当场落盘**：后面任何一条 return 都不会再写盘，不写这里就永远看不到它。
    writeRuntimeSnapshot(runtime);
    if (!Array.isArray(liveNames) || liveNames.length === 0) { d0.ownerSkip = '工具表为空'; writeRuntimeSnapshot(runtime); return false; }
    const sig = signatureOfNames(liveNames);
    if (!sig) { d0.ownerSkip = '签名为空'; return false; }
    if (runtime.ownerLiveSig === sig) { d0.ownerSkip = '表没变（已重算过）'; writeRuntimeSnapshot(runtime); return false; }
    runtime.ownerLiveSig = sig;
    // ★★ 必须走 loadOwnership，不是 loadOwnerCache（2026-12-03 查清）：
    //   设置页读的是 <dataDir>/tool-ownership.json，生产者是 loadOwnership；
    //   而 loadOwnerCache 写的是另一个文件（tool-owner-cache.json），
    //   两者是两套不同的系统 —— 之前几轮改错了对象，所以怎么改设置页都没反应。
    //   hostTools 传实时工具表：这是唯一自包含、又含发布层（ops_*）的口径，
    //   不传它会退回读 dsh-autorestart 的 plugin-watch，而那条路已经不存在了。
    const pkgs = ownerPackagesForLive;
    if (!Array.isArray(pkgs) || pkgs.length === 0) { d0.ownerSkip = '没有包清单（启动时没扫到）'; writeRuntimeSnapshot(runtime); return false; }
    // ★★ 合并而不是覆盖（2026-12-03）：每个会话看到的工具表**不一样** ——
    //   主代理会话里有 ops_bash（它落在 agent 自己的层），子代理会话里没有。
    //   若直接拿当前会话的表覆盖，子代理跑一次 pre-step 就会把主代理的 ops 抹掉
    //   （实测：hostToolNames 193 条里 ops 从 5 个变成 0 个）。
    //   工具一时不在 ≠ 它从来不存在，所以取**并集**：旧表 ∪ 本次表。
    const mergedHost = new Set(liveNames);
    try {
      const prevFile = path.join(runtime.dataDir, OWNERSHIP_CACHE_FILE);
      const prevOwn = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
      for (const n of prevOwn.hostToolNames || []) if (typeof n === 'string') mergedHost.add(n);
    } catch { /* 读不到旧表就只用本次的 */ }
    const loaded = loadOwnership({
      dataDir: runtime.dataDir,
      packages: pkgs,
      hostTools: mergedHost,
      force: true,
      log: runtime.log,
    });
    setRuntimeOwnership(loaded);
    // ★ loadOwnerCache **只读不写** —— 重算出来的归属必须自己落盘，否则下次启动又是旧的。
    //   走 scheduleOwnerCacheSave（内部防抖 1s，不会每步都写）。
    scheduleOwnerCacheSave({ dataDir: runtime.dataDir, log: runtime.log });
    const d = runtime.diagnose;
    d.ownerRebuilt = (d.ownerRebuilt || 0) + 1;
    d.lastOwnerRebuild = {
      at: new Date().toISOString(),
      toolCount: liveNames.length,
      ...(loaded.error ? { error: String(loaded.error) } : {}),
    };
    if (loaded.error) {
      runtime.log.warn('dsh-dynamic-tools: 按实时工具表重算归属时出错（已忽略）：' + String(loaded.error));
    }
    writeRuntimeSnapshot(runtime);
    return true;
  } catch (error) {
    // 归属重算失败**不许影响收窄**（收窄比归属重要）。
    try { d0.ownerSkip = '抛错：' + errorText(error); } catch { /* 忽略 */ }
    try { runtime.log.warn('dsh-dynamic-tools: 归属重算失败（已忽略）：' + errorText(error)); } catch { /* 忽略 */ }
    return false;
  }
}

function applyRestrict(runtime, agent, source) {
  const d = runtime.diagnose;
  try {
    // 逃生口：narrow:false 时一个都不收（也不许调 restrict）。
    if (runtime.config.narrow !== true) {
      d.restrictSkipReason = 'narrow 关闭（逃生口）';
      return false;
    }
    if (!agent || typeof agent !== 'object') {
      d.restrictSkipReason = '没有 agent';
      return false;
    }
    // ★ 去重判据（2026-12-03 改）：不再是「这个会话做过了」，而是「工具表没变」。
    //   为什么必须改：宿主在运行中启停插件时会实时重注册工具（下个回合就生效），
    //   而旧口径「每会话只做一次」会让当前会话一直停在旧表上 —— 关掉的插件工具还留着、
    //   新启用的插件工具没有归属 → 被错误收起。
    //   现在每步（agent/pre-step）都会叫到这里：表没变就零开销返回，变了一次就重建。
    //   ★ 判据用**工具名集合**（排序后拼接），不用数量：数量不变但换了两个工具也算变。
    const prevRestrict = runtime.restrictedAgents.get(agent);
    const tableSig = signatureOfNames(collectRestrictableNames(agent));
    if (prevRestrict && prevRestrict.sig === tableSig) return false;
    // ★ 归属跟着这份实时表走（它含发布层那批 ops 工具）。表没变就零开销返回。
    refreshOwnerFromLiveTable(runtime, agent);
    const scopeCtx = agent.ctx;
    if (!scopeCtx) {
      d.restrictSkipReason = 'agent 没有 ctx';
      return false;
    }
    // ★ 必须是**会话作用域上**的 tools：restrict 看的是 scopeOf(this.ctx)，
    //   在插件自己的 ctx 上调会抛「requires a scoped context」。
    const tools = scopeCtx.tools;
    if (!tools || typeof tools.restrict !== 'function') {
      d.restrictSkipReason = '会话 ctx 上没有 tools.restrict';
      return false;
    }


    // ★ 表变了：先撤掉上一次的 restrict，否则新旧两次限制会叠加（restrict 求交集，
    //   旧限制撤不掉会让「新启用的插件」永远看不到自己刚发布出来的工具）。
    if (prevRestrict && typeof prevRestrict.dispose === 'function') {
      try { prevRestrict.dispose(); } catch (error) {
        runtime.log.warn('dsh-dynamic-tools: 撤销上一次 restrict 失败（已忽略）：' + errorText(error));
      }
    }
    if (prevRestrict) d.restrictRebuilt = (d.restrictRebuilt || 0) + 1;
    const computed = computeDenyList(runtime, scopeCtx, agent);
    if (computed.error) {
      d.restrictSkipReason = computed.error;
      return false;
    }
    if (!computed.deny || computed.deny.length === 0) {
      // 没有该收的（无数据 / 全是常驻）⇒ 记下来，但**不**标记成已收窄，
      // 这样等数据到位后还能再试一次。
      d.restrictSkipReason = '没有该收的工具（无数据 / 全是常驻）';
      d.denyCount = 0;
      d.keptCount = computed.total;
      writeRuntimeSnapshot(runtime);
      return false;
    }
    try {
      const dispose = tools.restrict({ deny: computed.deny });
      // ★★ 读数**按代理各存一份**（task-97）：
      //   以前 denyCount / keptCount 只存在 runtime.diagnose 这个**全局单例**里
      //   ⇒ 多个代理轮流收窄时「谁最后写谁赢」，你在状态工具里看到的
      //   「收起 N 个」可能是**别的代理**的数（真机：runtime.json 里同时躺着三个数）。
      //   现在这次收窄的结果同时挂在这个代理自己的条目上，
      //   状态工具只报「调用者自己那一份」（见 readAgentRestrictReading）。
      //   ★ 全局标量（d.denyCount / d.keptCount）**一个字没删**（别的诊断还在读），
      //   语义是「**最近一次**收窄」—— 是哪个代理见 d.lastRestrict.agentId。
      runtime.restrictedAgents.set(agent, {
        sig: tableSig,
        dispose: typeof dispose === 'function' ? dispose : null,
        at: new Date().toISOString(),
        // ↓↓↓ 按代理的读数（状态工具只报这一份）。
        agentId: agentIdOf(agent) ?? '',
        denyCount: computed.deny.length,
        keptCount: computed.total - computed.deny.length,
        total: computed.total,
      });
      if (typeof dispose === 'function') {
        runtime.restrictDisposers.push(dispose);
      }
      d.restrictApplied += 1;
      d.denyCount = computed.deny.length;
      d.keptCount = computed.total - computed.deny.length;
      d.restrictFailed = null;
      d.restrictSkipReason = null;
      d.lastRestrict = {
        at: new Date().toISOString(),
        agentId: agentIdOf(agent),
        source: String(source ?? ''),
        denyCount: computed.deny.length,
        keptCount: computed.total - computed.deny.length,
      };
      writeRuntimeSnapshot(runtime);
      return true;
    } catch (error) {
      // restrict 抛错（名字不认识 / 作用域不对）—— 记原文，**不许静默**。
      // ★ 以「放行全部工具」收场：这一轮不收窄，绝不让会话工具全没。
      d.restrictFailed = errorText(error);
      d.restrictSkipReason = 'restrict 调用失败：' + errorText(error);
      writeRuntimeSnapshot(runtime);
      runtime.log.warn('dsh-dynamic-tools: tools.restrict 失败（已忽略，不影响会话）：' + errorText(error));
      return false;
    }
  } catch (error) {
    d.restrictSkipReason = '收窄时抛错：' + errorText(error);
    return false;
  }
}

/**
 * 代理调用前**临时解封**本会话的收窄（task-17：修「被收窄的工具调不动」）。
 *
 * ★ 为什么需要它（真机复现，2026-12-04）：
 *   agent.ctx.tools.restrict({ deny }) 把被收起的工具从本会话里「抹掉」，
 *   宿主现在**连不带 agent 的全局调用也一起抹** ⇒ dynamic_tools_invoke 的三种调用形状
 *   全部拿到 unknown tool [UNKNOWN_TOOL]（runtime.json 的 lastInvoke 为空）。
 *   ⇒ 光换调用形状救不了，必须在调用的那一下**临时把收窄撤掉**。
 *
 * ★ 怎么撤：tools.restrict() 返回的 dispose 就是「撤销这次收窄」的把手，
 *   它已经存在 runtime.restrictedAgents 里（见 {@link applyRestrict}）。
 *
 * ★★ 安全底线：解封窗口**必须**被 try/finally 包住 ——
 *   无论调用成功、失败、抛错，finally 里都要**立刻重新收窄**。
 *   绝不能让会话停在「工具全放开」的状态（本仓真实事故：收窄没撤销 ⇒ 会话当场废掉）。
 *
 * @param {object} runtime
 * @param {any} agent
 * @returns {{lifted: boolean, restore: () => void}} restore 必须放在 finally 里调
 */
function liftRestrictionForInvoke(runtime, agent) {
  const noop = () => {};
  try {
    if (!agent || typeof agent !== 'object') return { lifted: false, restore: noop };
    const prev = runtime?.restrictedAgents?.get?.(agent);
    if (!prev || typeof prev.dispose !== 'function') return { lifted: false, restore: noop };
    // ★ 先把旧条目摘掉：不摘的话，重新收窄时 applyRestrict 会因「工具表没变」**直接返回**
    //   ⇒ 收窄不会被重建 ⇒ 会话就真的停在「工具全放开」了。
    try { runtime.restrictedAgents.delete(agent); } catch { /* ignore */ }
    try {
      prev.dispose();
    } catch (error) {
      runtime.log.warn('dsh-dynamic-tools: 临时解封时撤销收窄失败（已忽略）：' + errorText(error));
    }
    return {
      lifted: true,
      restore: () => {
        try {
          // ★ 重新收窄走**现成那套**（applyRestrict）：
          //   dispose 上一次 → computeDenyList → tools.restrict → 记回 restrictedAgents。
          applyRestrict(runtime, agent, 'invoke/lift');
        } catch (error) {
          runtime.log.warn('dsh-dynamic-tools: 代理调用后重新收窄失败（已忽略）：' + errorText(error));
          return;
        }
        // ★ 复核：会话**必须**回到「收窄」状态。没回到（如 narrow 关闭 / 名单为空 / restrict 抛错）
        //   就如实留痕 —— 绝不许悄悄停在全开状态而不吭声。
        const now = runtime?.restrictedAgents?.get?.(agent);
        if (!now || typeof now.dispose !== 'function') {
          runtime.log.warn('dsh-dynamic-tools: 代理调用后**没有**重新收窄（会话此刻是全开的），请检查 narrow 配置');
        }
      },
    };
  } catch (error) {
    try { runtime.log.warn('dsh-dynamic-tools: 临时解封失败（已忽略）：' + errorText(error)); } catch { /* ignore */ }
    return { lifted: false, restore: noop };
  }
}

/**
 * 从下游工具的返回里抽出**给模型看的文本**。
 *
 * ★ 为什么不能只看 content：
 *   实测（dsh-tools 真实包）下游返回的形状是 { isError, content: [...], value }，
 *   其中 content 里是**文本块**，而**结构化数据在 value 里，content 可能是空的**
 *   （工具自己没写文本时）。只看 content 就会把数据整段丢掉 —— 这正是
 *   「代理调用只回一句『已执行完成』」的根因。
 *
 * @param {any[]} content 下游的内容块数组
 * @param {any} value 下游的值
 * @returns {string}
 */
function extractDownstreamText(content, value) {
  const parts = [];
  try {
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string' && block.text) parts.push(block.text);
    }
    if (parts.length === 0 && value !== null && value !== undefined) {
      if (typeof value === 'string') {
        if (value) parts.push(value);
      } else {
        const json = JSON.stringify(value);
        if (json && json !== '{}' && json !== 'null') parts.push(json);
      }
    }
  } catch {
    // 取不出来就返回空串，绝不因为取值失败把整个代理调用搞挂。
  }
  return parts.join('\n');
}

/**
 * 从下游工具的返回里抽出**错误原文**。
 *
 * ★ 下游自己报的错必须让调用方看到原文（参数错 / 权限错 / 业务错），
 *   不许被外层包装吞掉。
 *
 * @param {any} result 下游返回的结果
 * @returns {string}
 */
function extractDownstreamError(result) {
  try {
    const error = result?.error;
    if (typeof error === 'string' && error) return error;
    if (error && typeof error === 'object') {
      const message = typeof error.message === 'string' ? error.message : '';
      const code = error.info && typeof error.info.code === 'string' ? ` [${error.info.code}]` : '';
      const name = typeof error.info?.name === 'string' ? ` (${error.info.name})` : '';
      const text = `${message}${code}${name}`;
      if (text.trim()) return text;
    }
    // 有些工具把错误写在文本块里。
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const texts = [];
    for (const block of blocks) {
      if (block && typeof block.text === 'string' && block.text) texts.push(block.text);
    }
    if (texts.length > 0) return texts.join('\n');
  } catch {
    // 取不出来就返回空串。
  }
  return '';
}

/**
 * 判断一个工具调用结果是不是「工具根本没跑」（可以换形状重试）。
 *
 * ★ 只在这种情况下才允许降级（去掉 agent 再调一次）：
 *   被 restrict 收掉的工具在本会话里读起来像不存在（dsh-tools 的 view(scope).visible）。
 *   其它错误（参数不对、工具自己报错、权限拒绝）一律原样报错，不许降级。
 * @param {any} result
 * @returns {boolean}
 */
function isUnreachableToolError(result) {
  try {
    const info = result?.error?.info;
    if (info && typeof info.code === "string" && info.code.includes("UNKNOWN_TOOL")) return true;
    const message = String(result?.error?.message ?? "");
    if (message.includes("unknown tool")) return true;
    // 参数形状不对 ⇒ 宿主没能把这次调用变成可执行的样子 ⇒ 工具**根本没跑**。
    if (message.includes("losslessly JSON-serializable")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 取会话 id（读数用；取不到就是 null，不许抛）。
 *
 * ★ 2026-12：**不再截断**（以前只留前 8 个字符）。
 *   截断有两个害处，两个都已经真机踩过：
 *   ① 两个**完全不同**的代理会被压成同一个名字（都叫 "mnemon-r"）——对账时以为是一个人；
 *   ② 同一个代理的两条记录，一条截断一条完整，看起来像两个人。
 *   真机读数佐证：同一份 runtime.json 里 `lastRestrict.agentId` 是 "mnemon-r"，
 *   `protectBreakdown.agentId` 却是完整的 "mnemon-review-v1-6eddab1d-…"，
 *   两份对不上号 —— 排查报告就被这个坑过。
 *   宁可标识长，不可标识混。
 * @param {any} scope
 * @returns {string|null}
 */
function agentIdOf(scope) {
  try {
    const raw = scope?.id ?? scope?.agent?.id ?? scope?.session?.id ?? null;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * 登记一个会话 —— ★ **这个函数现在只做记账，不挂任何钩子**。
 *
 * ★ 2026-12：这里原来给每个会话挂一个 `system-prompt/assemble` 钩子
 *   （照抄 dsh-lazy-tools 的 install(agent)，`plugins/dsh-lazy-tools-studyzy/src/index.ts:517-555`），
 *   那条路已**整条删掉**：宿主给的 assembly 不带 tools 数组 ⇒ 每次都走降级分支，
 *   一个工具都没收过（真机读数：组装这条路的**历史**计数是几百，不是 0）。
 *   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（在会话作用域上 deny 掉非常驻工具）。
 *   本函数现在只负责「这个会话我们见过没有」（一个会话只登记一次）+ 把
 *   `diagnose.agentsInstalled` 加一 —— **后者是活读数**（scripts/verify-live-narrow.mjs 读它），
 *   所以这个函数**不能删**：删了那个读数会永远停在 0，看起来像「一个会话都没接管」。
 * @param {object} runtime
 * @param {any} agent
 */
function installAgent(runtime, agent) {
  if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return;
  if (runtime.installedAgents.has(agent)) return;
  const scopeCtx = agent.ctx;
  if (!scopeCtx || typeof scopeCtx.on !== 'function') return;
  runtime.installedAgents.add(agent);
  try {
    // ★ 2026-12：assemble 这条路已**整条删掉**（宿主给的 assembly 不带 tools 数组，
    //   每次都走降级分支原样返回，一个工具都没收过）。这里**不再挂 assemble 钩子**。
    //   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`。
    //   本函数从现在起只做记账：把这个会话登记进 installedAgents（一个会话只登记一次）。
    runtime.diagnose.agentsInstalled += 1;
  } catch (error) {
    runtime.log.warn(`dsh-dynamic-tools: 登记会话失败（已忽略）：${String(error)}`);
  }
}

/**
 * 把一个会话从「已登记」名单里去掉 —— ★ **只清记账，不摘任何钩子**。
 *
 * ★ 2026-12：这里原来会在「每个会话的钩子 disposer」那个数组里找出这个会话的钩子并摘掉，
 *   但那个数组**全文件已经没有任何地方写入** ⇒ 那一段是**恒为死代码**（2026-12 整段删掉）。
 *   全局那条组装监听也已删（不存在「以为有人裁过而跳过收窄」这回事）。
 * @param {object} runtime
 * @param {any} agent
 */
function uninstallAgent(runtime, agent) {
  runtime.installedAgents.delete(agent);
}

/**
 * 概览里每个插件包最多列几个工具名（一行太长反而不好读）。
 */
const OVERVIEW_NAMES_PER_GROUP = 5;

/**
 * 能力词**组**（中英混在一组里）：命中组里**任何一个**词，就能换到这一组的**全部**词。
 *
 * ★ 为什么需要它（这是实测出来的事实，不是想当然）：
 *   宿主里的工具描述**中英文混着** —— dsh-codekg / dsh-goal-contract / 本插件的
 *   描述是中文，但 mnemon_recall、team_task_create、send_message 这些
 *   **官方包的描述是英文**。用户搜「记忆」「团队」（中文）时，光靠
 *   「工具名 + 描述」的字符串包含匹配**一条都命中不了** —— 名字是英文、描述也是英文。
 *
 * ★★ **双向**（用户原话：「不能只要求中文就是英文，也要能命中才可以，
 *   因为不同的模型，它使用的调工具的时候的语言习惯是不一样」）：
 *   每一组里中英各若干词，**搜哪个方向的词都能换到整组**：
 *   · 搜「截图」 ⇒ 换到 screenshot / capture / screen / snapshot …
 *   · 搜「screenshot」⇒ 换到 截图 / 截屏 / 抓图 **和** capture / screen / snapshot …
 *   ⇒ **同一件事的不同说法，落在同一组里**，谁搜都得到同一批工具。
 *   ★ 这一条是实测逼出来的：真机里那族截图工具叫 `cua_driver_native__get_desktop_state`
 *     （名字里**没有** screenshot），搜「screenshot」原本命中 **0 个** ——
 *     只有换成「整组互换」，才能靠描述里的 capture / screen 命中它。
 *
 * ★ 它只影响**检索**，不影响**显示**：每条工具显示的用途仍然是它自己的描述，
 *   描述为空就写「（无描述）」，**一个字都不编**。
 */
const KEYWORD_GROUPS = Object.freeze([
  { cn: ['截图', '截屏', '抓图'], en: ['screenshot', 'capture', 'screen', 'snapshot', 'grab'] },
  { cn: ['图片', '图像'], en: ['image', 'picture', 'photo'] },
  { cn: ['屏幕'], en: ['screen', 'display', 'monitor'] },
  { cn: ['桌面'], en: ['desktop', 'computer', 'window'] },
  { cn: ['鼠标'], en: ['mouse', 'cursor', 'pointer'] },
  { cn: ['键盘'], en: ['keyboard', 'key'] },
  { cn: ['点击'], en: ['click', 'tap', 'press'] },
  { cn: ['输入'], en: ['type', 'input', 'fill'] },
  { cn: ['浏览器'], en: ['browser', 'page', 'navigate'] },
  { cn: ['网页'], en: ['web', 'fetch', 'url'] },
  { cn: ['记忆'], en: ['memory', 'memories', 'mnemon', 'recall'] },
  { cn: ['团队', '协作', '子代理'], en: ['team', 'subagent', 'agent_teams'] },
  { cn: ['代码'], en: ['code', 'codekg', 'diff', 'impact'] },
  { cn: ['图谱'], en: ['codekg', 'graph'] },
  { cn: ['命令'], en: ['bash', 'shell', 'command', 'exec'] },
  { cn: ['文件'], en: ['file', 'glob', 'grep', 'read'] },
  { cn: ['搜索'], en: ['search', 'grep', 'find', 'query'] },
  { cn: ['邮件'], en: ['mail', 'email'] },
  { cn: ['数据库'], en: ['sql', 'database'] },
  { cn: ['目标'], en: ['goal', 'objective', 'milestone'] },
  { cn: ['任务'], en: ['task', 'todo'] },
  { cn: ['发布'], en: ['publish', 'release', 'deploy'] },
  { cn: ['密钥'], en: ['secret', 'vault', 'credential'] },
  { cn: ['重启'], en: ['restart', 'reboot'] },
  { cn: ['设置'], en: ['settings', 'config', 'options'] },
  { cn: ['终端'], en: ['terminal', 'shell', 'console'] },
  { cn: ['定时'], en: ['schedule', 'cron', 'timer'] },
  { cn: ['调试'], en: ['debug', 'diagnose', 'trace'] },
  { cn: ['下载'], en: ['download', 'fetch', 'install'] },
  { cn: ['上传'], en: ['upload', 'send', 'post'] },
  { cn: ['表格'], en: ['table', 'csv', 'sheet', 'excel'] },
  { cn: ['文档'], en: ['document', 'docx', 'pdf'] },
  { cn: ['剪贴板'], en: ['clipboard', 'copy', 'paste'] },
  { cn: ['进程'], en: ['process', 'kill', 'job'] },
]);

/**
 * 一个关键词片段与某个别名**算不算对得上**（含反向包含）。
 *
 * ★ 反向包含（别名里含着关键词）只在**两边都够长**时才认 ——
 *   否则「s」会把 screen/screenshot/search 全命中，噪声爆炸。
 * @param {string} piece 关键词片段（已小写）
 * @param {string} alias 别名（中文词或英文词）
 * @param {number} minLen 反向包含要求的最短长度
 * @returns {boolean}
 */
function aliasMatches(piece, alias, minLen) {
  if (!piece || !alias) return false;
  if (piece.includes(alias)) return true;
  return alias.length >= minLen && piece.length >= minLen && alias.includes(piece);
}

/**
 * 从关键词里取出**额外**要尝试的匹配串（命中一组 ⇒ 换到整组，中英双向）。
 *
 * ★ 为什么要有这一步：见 {@link KEYWORD_GROUPS} 的注释 ——
 *   官方工具的描述是英文，用户用中文搜就命中不了；反过来也一样。
 * ★ 多词关键词（「截图 桌面 屏幕」）按**每个词**各算一次 ——
 *   整串匹配不上不代表每个词都匹配不上。
 *
 * @param {string} keyword
 * @returns {string[]}
 */
export function keywordHints(keyword) {
  const hints = [];
  const text = String(keyword || '').trim().toLowerCase();
  if (!text) return hints;
  const push = (value) => {
    if (typeof value === 'string' && value && !hints.includes(value)) hints.push(value);
  };
  const collect = (piece) => {
    if (!piece) return;
    for (const group of KEYWORD_GROUPS) {
      const hitCn = group.cn.some((word) => aliasMatches(piece, word, 2));
      const hitEn = group.en.some((word) => aliasMatches(piece, word, 4));
      if (!hitCn && !hitEn) continue;
      for (const word of group.cn) push(word);
      for (const word of group.en) push(word);
    }
  };
  collect(text);
  for (const token of text.split(/[\s,，、;；/]+/)) {
    const piece = token.trim();
    if (!piece || piece === text) continue;
    collect(piece);
  }
  return hints;
}

/**
 * 近义/词根匹配：关键词是文本里某个词的**前缀**（或反过来）⇒ 也算命中。
 *
 * ★ 为什么要有（实测：「截图」0 个、「screenshot」0 个、「screen」1 个）：
 *   词不必**字面完全相同**才算同一个能力 —— 「screen / screensh / screenshot」
 *   是同一件事，中英文更是两套字面。
 *
 * @param {string[]} fields 要匹配的文本片段（工具名、描述、包名…）
 * @param {string} needle 关键词（小写）
 * @param {string[]} hints 同义词
 * @returns {{rank: number, matchedBy: string}|null}
 */
function fuzzyMatch(fields, needle, hints) {
  const words = [];
  for (const field of fields) {
    if (!field) continue;
    for (const word of field.split(/[^a-z0-9_\u4e00-\u9fff]+/)) {
      if (word) words.push(word);
    }
  }
  if (words.length === 0) return null;
  for (const token of [needle, ...hints]) {
    if (!token) continue;
    const latin = /^[a-z0-9_]+$/.test(token);
    const minLen = latin ? 4 : 2;
    if (token.length < minLen) continue;
    for (const word of words) {
      // 关键词是词的前缀（screensh → screenshot）
      if (word.length >= minLen && word.startsWith(token)) {
        return { rank: 4, matchedBy: `近似命中「${token}」→「${word}」` };
      }
      // 词是关键词的前缀（screen → screenshot）
      if (latin && word.length >= 4 && token.startsWith(word)) {
        return { rank: 4, matchedBy: `近似命中「${token}」→「${word}」` };
      }
    }
  }
  return null;
}

/**
 * 一条工具跟关键词的匹配结果（带「为什么命中」，让人看得懂它凭什么被选出来）。
 *
 * @param {{name: string, description: string, package: string, packageZh: string}} row
 * @param {string} needle 已经小写化后的关键词
 * @param {string[]} hints 同义词（中英双向换来的）
 * @returns {{rank: number, matchedBy: string}|null}
 */
export function matchRow(row, needle, hints) {
  const name = row.name.toLowerCase();
  const desc = row.description.toLowerCase();
  const pkg = (row.package || '').toLowerCase();
  const pkgZh = (row.packageZh || '').toLowerCase();
  if (name.includes(needle)) return { rank: 0, matchedBy: '工具名命中' };
  if (desc.includes(needle)) return { rank: 1, matchedBy: '用途描述命中' };
  if (pkg && pkg.includes(needle)) return { rank: 2, matchedBy: '插件包名命中' };
  if (pkgZh && pkgZh.includes(needle)) return { rank: 2, matchedBy: '插件包中文名命中' };
  for (const hint of hints) {
    if (name.includes(hint) || desc.includes(hint) || (pkg && pkg.includes(hint)) || (pkgZh && pkgZh.includes(hint))) {
      return { rank: 3, matchedBy: `同义词命中「${hint}」` };
    }
  }
  // ★ 近义/词根：字面不完全相同也算同一个能力。
  const fuzzy = fuzzyMatch([name, desc, pkg, pkgZh], needle, hints);
  if (fuzzy) return fuzzy;
  return null;
}

/**
 * 从工具描述里抽出**一句话用途**。
 *
 * ★ 没有描述就写「（无描述）」—— **不许编**（用户原话：「否则可能也会搞错吧？」，
 *   编出来的用途比没有用途更糟）。
 *
 * @param {string} description
 * @returns {string}
 */
/**
 * 宿主**没报出包归属**的那些工具，按**工具名前缀**归一组。
 *
 * ★ 为什么要这一层：归属机制（lib/packages.js + lib/tool-ownership.js）目前只认得出
 *   一部分工具（真机读数：214 个里认得出 124 个），剩下的全落进一个「未归属」大桶 ——
 *   那一个桶就是「100 多个工具一次倒出来」，正是用户嫌难读的那件事。
 *   按名字前缀分组只是**显示层**的归类，**不声称**它就是插件包（所以标 ＊ 并写明）。
 *   ★ 标签里的 ＊ 是「这是前缀分组、不是已核验的包名」的标记。
 *
 * @param {string} toolName
 * @returns {string}
 */
function prefixGroup(toolName) {
  const name = String(toolName || '');
  const cut = name.search(/[_.]/);
  const prefix = cut > 0 ? name.slice(0, cut) : name;
  return prefix + '＊';
}

/**
 * 把一个工具的参数 schema 压成一行人话（「query（必填，检索词）；limit（可选，最多几条）」）。
 *
 * ★ 这是原来那个「看参数说明」工具的能力，用户拍板合并进 dynamic_tools_list：
 *   「关键词出来的就是带参数说明的」—— 只给用途不给参数，模型照样会填错参数。
 * ★ 没参数就写「无参数」—— **不许编**。
 *
 * @param {unknown} parameters 工具的参数 schema
 * @returns {string}
 */
function paramsLine(parameters) {
  const schema = parameters && typeof parameters === 'object' ? parameters : null;
  const props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!props) return '无参数';
  const names = Object.keys(props);
  if (names.length === 0) return '无参数';
  const required = Array.isArray(schema.required) ? schema.required : [];
  const parts = names.map((name) => {
    const prop = props[name] && typeof props[name] === 'object' ? props[name] : {};
    const kind = required.includes(name) ? '必填' : '可选';
    let desc = typeof prop.description === 'string' ? prop.description.trim() : '';
    if (desc.length > 80) desc = `${desc.slice(0, 79)}…`;
    return `${name}（${kind}${desc ? '，' + desc : ''}）`;
  });
  return parts.join('；');
}

function purposeOf(description) {
  const text = typeof description === 'string' ? description.trim() : '';
  if (!text) return '（无描述）';
  // 句号后跟空格也算一句的边界（英文描述用），但「dsh-web」这种不算。
  const parts = text.split(/(?:\r?\n|[。！？!?]|\.\s+)/).map((part) => part.trim()).filter((part) => part.length > 0);
  const one = parts[0] || text;
  return one.length > 120 ? `${one.slice(0, 119)}…` : one;
}

/**
 * 把清单行分成「已收起」与「明面」两组（概览用；**纯函数、零 IO**）。
 *
 * ★ 口径（2026-12-04 用户拍板口径）：
 *   · 第一组 = **已收起**：当前不在模型的工具清单里，但**能直接调**
 *     （dynamic_tools_invoke <工具名>）—— 这组**列全名**，模型一次就拿到全部名字，
 *     不用再绕路去查（真实事故：连问 5 次 list 全空，最后刨磁盘才刨到）。
 *   · 后面 = **明面**：按插件包/前缀分组，每组只列前几个名字（保持好读）。
 * @param {Array<object>} rows 清单行
 * @param {number} limit 最多显示几组
 * @returns {{groups: Array<object>, allGroups: number, prefixGroups: number, hiddenCount: number}}
 */
export function buildOverviewGroups(rows, limit) {
  const visibleRows = rows.filter((row) => row.hidden !== true);
  const hiddenRows = rows.filter((row) => row.hidden === true);
  const buckets = new Map();
  for (const row of visibleRows) {
    const byPrefix = !row.package && !row.packageZh;
    const key = byPrefix ? prefixGroup(row.name) : (row.package || row.packageZh);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { package: key, zh: row.packageZh || '', count: 0, names: [], byPrefix, hidden: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.names.length < OVERVIEW_NAMES_PER_GROUP) bucket.names.push(row.name);
  }
  const all = [...buckets.values()].sort((a, b) => (
    (a.byPrefix === b.byPrefix ? 0 : (a.byPrefix ? 1 : -1))
    || (b.count - a.count)
    || (a.package < b.package ? -1 : a.package > b.package ? 1 : 0)
  ));
  const groups = [];
  // ★ 已收起的那组放**第一位**：它是模型最缺的信息（那些工具它压根看不见）。
  if (hiddenRows.length > 0) {
    groups.push({
      package: '已收起（当前不在你的工具清单里，但能直接调）',
      zh: '',
      byPrefix: false,
      count: hiddenRows.length,
      names: hiddenRows.map((row) => row.name).sort(),
      hidden: hiddenRows.length,
    });
  }
  for (const group of all) groups.push(group);
  const prefixGroups = all.filter((group) => group.byPrefix).length;
  return {
    groups: groups.slice(0, limit),
    allGroups: groups.length,
    prefixGroups,
    hiddenCount: hiddenRows.length,
  };
}

/**
 * 按「包名/中文名/工具名前缀」过滤清单（**纯函数**）。
 *
 * ★ 包名**包含**就算命中（原来只认全等 ⇒ package="cua" 命中 0 个工具）。
 * @param {Array<object>} rows
 * @param {string} pkgFilter
 * @returns {Array<object>}
 */
export function filterPoolByPackage(rows, pkgFilter) {
  const filter = String(pkgFilter || '').trim();
  if (!filter) return rows;
  const needle = filter.toLowerCase();
  return rows.filter((row) => (
    (row.package && row.package.toLowerCase().includes(needle))
    || (row.packageZh && row.packageZh.toLowerCase().includes(needle))
    || row.name.toLowerCase() === needle
    || row.name.toLowerCase().startsWith(needle)
  ));
}

/**
 * 关键词明细：**中英双向 + 近义/词根**命中；查不到就退回概览（**纯函数**）。
 *
 * ★ 查不到时**不许返回空**（真实事故：连问 5 次 list 全空，模型只能去刨磁盘）：
 *   退回「按包分组的概览」，让它自己挑 —— 空手而归比给概览更糟。
 *
 * @param {Array<object>} pool
 * @param {string} keyword
 * @param {number} limit
 * @returns {{mode: string, hits: Array<object>, tools: Array<object>, fallback: object|null, note: string}}
 */
export function buildListDetail(pool, keyword, limit) {
  const needle = String(keyword || '').trim().toLowerCase();
  const hints = keywordHints(needle);
  const hits = [];
  for (const row of pool) {
    const matched = matchRow(row, needle, hints);
    if (!matched) continue;
    hits.push({ ...matched, row });
  }
  hits.sort((a, b) => (a.rank - b.rank) || (a.row.name < b.row.name ? -1 : a.row.name > b.row.name ? 1 : 0));
  const shown = hits.slice(0, limit);
  const tools = shown.map((hit) => ({
    name: hit.row.name,
    purpose: purposeOf(hit.row.description),
    params: paramsLine(hit.row.parameters),
    package: hit.row.package || hit.row.packageZh || '',
    matchedBy: hit.matchedBy,
    // ★ 当前被收起？（模型看不见它，但能经 dynamic_tools_invoke 调）
    hidden: hit.row.hidden === true,
  }));
  const fallback = hits.length === 0 ? buildOverviewGroups(pool, limit) : null;
  const note = fallback
    ? `没找到与「${keyword}」相关的工具；下面是全部 ${pool.length} 个工具的概览（按包分组），换个词再试一次，或用 package 参数单独看某个包。`
    : `与「${keyword}」相关的工具 ${hits.length} 个${hits.length > shown.length ? `（只列前 ${shown.length} 个）` : ''}：`;
  return { mode: fallback ? 'overview' : 'detail', hits, tools, fallback, note };
}

/**
 * dynamic_tools_list —— **按插件包分组列出工具**；带关键词时逐条给用途。
 *
 * ★ 为什么从「搜」改成「列」（用户拍板，2026-12-02）：
 *   旧的「搜索型」元工具（已删）搜「记忆召回」返回的是 native_team_brief/dispatch/resolve
 *   —— 完全不相干。用户的原话是：
 *     「列出工具要加关键词列出，不然一下子出 100 多个工具有点难阅读吧？」
 *     「出来的内容还得写用途用法之类的吧？否则可能也会搞错吧？」
 *   所以这里是两种形态：
 *     A. 不传 keyword → **按插件包分组的概览**（每包一行，绝不一次倒出 100 多行）
 *     B. 传了 keyword → **明细**，每条 `工具名 —— 一句话用途`
 *
 * ★ 「带用途」是硬要求：只给名字，模型会把 codekg_query 当成 codekg_diff。
 *
 * @param {any} ctx
 * @param {object} runtime
 */
function makeMetaListTool(ctx, runtime) {
  return withOutputShape({
    name: 'dynamic_tools_list',
    description: [
      '列出工具：不传 keyword 时按插件包分组给概览；传 keyword 时只给相关的，并逐条写清用途和参数说明。',
      '什么时候用：你要用某个能力、但拿不准该调哪个工具、或者不知道该传哪些参数时，先用它看一遍再动手。',
      '怎么填：keyword 写「你要找什么能力」（中英文都行，例如「记忆」「团队」「截图」）；package 只看某个插件包（例如 dsh-codekg）；limit 限制条数（默认 20，上限 50）。',
      '怎么读结果：概览第一行是「已收起（…）」（当前不在你工具清单里、但能直接调的那些工具，名字列全），后面每行是「包名（N 个）：工具名、工具名 …」；明细每条是「工具名 —— 用途」，下一行是「  参数：字段（必填/可选，说明）…」（没参数就写「无参数」）。',
      '找不到怎么办：换个说法再试一次（中英文都认），或者干脆不带 keyword 看概览 —— 概览第一组就是那些被收起的工具。',
      '找到了怎么用：看准用途和参数说明后直接调那个工具；若它当前被收起了，用 dynamic_tools_invoke 按名字调用（代理执行，不需要先取回）。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        keyword: { type: 'string', description: '关键词，匹配工具名与用途说明（中英文都行）。不填则返回按插件包分组的概览' },
        package: { type: 'string', description: '只看某个插件包（例如 dsh-codekg）' },
        limit: { type: 'integer', description: '最多返回几条（默认 20，上限 50）' },
      },
      required: [],
    },
    output: {
      type: 'object',
      description: '按插件包分组的概览，或按关键词筛出的工具明细（每条带用途）',
      properties: {
        ok: { type: 'boolean', description: '是否成功列出了' },
        mode: { type: 'string', description: 'overview（按包分组概览）或 detail（关键词明细）' },
        keyword: { type: 'string', description: '本次关键词（没传就是空）' },
        package: { type: 'string', description: '本次只看哪个包（没传就是空）' },
        total: { type: 'number', description: '清单里的工具总数' },
        matched: { type: 'number', description: '明细模式里命中了几条' },
        groups: {
          type: 'array',
          description: '概览：按插件包分组',
          items: {
            type: 'object',
            properties: {
              package: { type: 'string', description: '分组名（真包名，或带 ＊ 的前缀分组）' },
              zh: { type: 'string', description: '插件包中文名（没有就是空）' },
              byPrefix: { type: 'boolean', description: 'true = 按工具名前缀归的组（不是已核验的包）' },
              count: { type: 'number', description: '这一组有多少个工具' },
              hidden: { type: 'number', description: '这一组里有多少个当前被收起的工具' },
              names: { type: 'array', items: { type: 'string' }, description: '这个包的工具名（「已收起」那组列全名，明面组只列前几个）' },
            },
          },
        },
        tools: {
          type: 'array',
          description: '明细：命中的工具，每条带一句话用途',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '工具名' },
              purpose: { type: 'string', description: '一句话用途（没有描述就是「（无描述）」）' },
              params: { type: 'string', description: '参数说明（没有参数就是「无参数」）' },
              package: { type: 'string', description: '归属的插件包（认不出就是空）' },
              matchedBy: { type: 'string', description: '为什么命中' },
              hidden: { type: 'boolean', description: 'true = 当前被收起（不在你的工具清单里，但能经 dynamic_tools_invoke 直接调）' },
            },
          },
        },
        note: { type: 'string', description: '一句话说明' },
      },
    },
    render: (_args, value) => {
      const result = value ?? {};
      const groups = Array.isArray(result.groups) ? result.groups : [];
      const tools = Array.isArray(result.tools) ? result.tools : [];
      const lines = [];
      if (result.mode === 'detail') {
        if (typeof result.note === 'string' && result.note) lines.push(result.note);
        for (const item of tools) {
          if (!item || typeof item.name !== 'string') continue;
          const purpose = typeof item.purpose === 'string' && item.purpose ? item.purpose : '（无描述）';
          const params = typeof item.params === 'string' && item.params ? item.params : '无参数';
          lines.push(`${item.name} —— ${purpose}`);
          lines.push(`  参数：${params}`);
          // ★ 被收起的那些：模型看不见它，但能直接调 —— 得告诉它怎么调。
          if (item.hidden === true) lines.push('  （当前被收起：用 dynamic_tools_invoke <工具名> 直接调）');
        }
        if (tools.length === 0 && lines.length === 0) lines.push('没找到相关工具。');
      } else {
        for (const group of groups) {
          if (!group || typeof group.package !== 'string') continue;
          const names = Array.isArray(group.names) ? group.names : [];
          const count = Number.isFinite(group.count) ? group.count : names.length;
          const more = count > names.length ? ' …' : '';
          lines.push(`${group.package}（${count} 个）：${names.join('、')}${more}`);
        }
        if (typeof result.note === 'string' && result.note) lines.push(result.note);
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      try {
        const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
        const pkgFilter = typeof args?.package === 'string' ? args.package.trim() : '';
        const rawLimit = Number(args?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 20;

        // ★ 清单只有**一个**来源：宿主工具注册表。
        //   （原来还有「会话状态里缓存的组装清单」这个来源 —— 那条组装路已删、
        //    那个字段已无写者 ⇒ 2026-12 连字段带读取一起删掉。）
        // ★★ 池子必须带上「本会话被收起的工具」：它们不能直接调，但能经
        //   dynamic_tools_invoke 调；老口径把它们全滤掉了 ⇒ 模型永远找不到它们的名字。
        const hiddenNames = hiddenNamesForList(runtime, exec?.agent);
        const catalog = await fallbackCatalog(ctx, exec?.agent, hiddenNames);
        if (catalog.length === 0) {
          return pruneNulls({
            ok: false,
            mode: keyword ? 'detail' : 'overview',
            keyword,
            package: pkgFilter,
            total: 0,
            matched: 0,
            groups: [],
            tools: [],
            note: '取不到工具清单（本次还没组装过系统提示，宿主也没给出 schemas()）：等模型跑一轮后再查一次。',
          });
        }

        // 逐条准备：名字、描述、归属包（归属算不出来就留空 —— 不猜）。
        const rows = [];
        for (const entry of catalog) {
          if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
          let owner = null;
          try { owner = packageOf(entry.name); } catch { owner = null; }
          let zh = '';
          try { zh = owner ? (describePackage(owner)?.zh ?? '') : ''; } catch { zh = ''; }
          rows.push({
            name: entry.name,
            description: typeof entry.description === 'string' ? entry.description : '',
            parameters: entry.parameters ?? null,
            package: typeof owner === 'string' ? owner : '',
            packageZh: typeof zh === 'string' ? zh : '',
            // ★ 当前被收起？（不是明面工具，但经 dynamic_tools_invoke 能调）
            hidden: hiddenNames.has(entry.name),
          });
        }

        // package 过滤：包名**包含**它 / 包中文名包含它 / 工具名以它开头
        //   （原来只认包名全等 ⇒ package="cua" 命中 0 个工具）。
        const pool = filterPoolByPackage(rows, pkgFilter);

        if (!keyword) {
          // ── A. 概览：第一组「已收起」（列全名），后面是明面工具按包分组 ──
          const overview = buildOverviewGroups(pool, limit);
          const hiddenGroups = overview.allGroups - overview.groups.length;
          const notes = [`共 ${pool.length} 个工具，分在 ${overview.allGroups} 组里。`];
          if (overview.prefixGroups > 0) notes.push('标 ＊ 的是按工具名前缀归的（宿主没报出包归属），不是真的插件包。');
          if (overview.hiddenCount > 0) notes.push(`其中 ${overview.hiddenCount} 个当前被收起（不在你的工具清单里），名字列在第一组，用 dynamic_tools_invoke <工具名> 直接调。`);
          if (hiddenGroups > 0) notes.push(`还有 ${hiddenGroups} 组没显示（用 package 参数单独看，或调大 limit）。`);
          notes.push('加 keyword 参数可以只看相关的，例如 keyword=截图（中文英文都行）');
          return pruneNulls({
            ok: true,
            mode: 'overview',
            keyword: '',
            package: pkgFilter,
            total: pool.length,
            matched: 0,
            groups: overview.groups,
            tools: [],
            note: notes.join(' '),
          });
        }

        // ── B. 明细：命中 + 逐条用途（**查不到就退回概览**，见 buildListDetail）──
        const detail = buildListDetail(pool, keyword, limit);
        return pruneNulls({
          ok: true,
          mode: detail.mode,
          keyword,
          package: pkgFilter,
          total: pool.length,
          matched: detail.hits.length,
          groups: detail.fallback ? detail.fallback.groups : [],
          tools: detail.fallback ? [] : detail.tools,
          note: detail.note,
        });
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: dynamic_tools_list 失败（已忽略）：${String(error)}`);
        return pruneNulls({
          ok: false,
          mode: 'overview',
          keyword: typeof args?.keyword === 'string' ? args.keyword : '',
          package: typeof args?.package === 'string' ? args.package : '',
          total: 0,
          matched: 0,
          groups: [],
          tools: [],
          note: `列出失败：${String(error)}`,
        });
      }
    },
  });
}
/**
 * dynamic_tools_invoke —— **按名字代理执行**一个当前不在可见清单里的工具。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 `invoke_proxy_tool`：代理转发。
 *   工具**不出现在模型工具表里也能被执行** —— 所以「被收起的工具能不能再
 *   出现」这个问题根本不需要回答。这是「藏起来还能用」的唯一硬证据。
 *
 * 执行路径走宿主自己的 `ctx.tools.execute(...)`（完整的 pre-policy / guards /
 * around-dispatch 管线），**不自己调工具实现** —— 自己调会绕过守卫与审批。
 * @param {any} ctx
 * @param {object} runtime
 */
/**
 * dynamic_tools_invoke 返回值里**不许动**的键：下游工具的真实返回（原样透传）。
 *
 * ★ 为什么它们是「例外」（读宿主 dsh-tools 的 json-schema.ts 得到的规则）：
 *   · `value` —— 下游的结构化结果。**我们的 output schema 对它没有声明 type**，
 *     宿主对「无类型属性」只要求「是合法 JSON」⇒ null 合法。
 *     而且它在 required 里 —— 把它删掉反而会让宿主报 missing required property。
 *   · `content` —— 下游的内容块。块内部的字段同样不受我们的 schema 约束。
 *   ⇒ 这两个键原封不动地透传（动它们就是在篡改下游的数据）；
 *     剩下 ok / tool / isError / text / error / note 都是**我们自己造的**，
 *     schema 里都声明了类型 ⇒ 那里的 null 会被宿主判废 ⇒ 必须过 pruneNulls。
 */
const INVOKE_PASSTHROUGH_KEYS = ['value', 'content'];

function makeMetaInvokeTool(ctx, runtime) {
  return withOutputShape({
    name: 'dynamic_tools_invoke',
    description: [
      '按名字执行一个当前看不见的工具（代理调用）。',
      '什么时候用：dynamic_tools_list 给了工具名和参数说明之后，用它把活干掉。',
      '怎么填：tool 写工具的准确名字；arguments 写该工具的参数对象，用 JSON 字符串（按 dynamic_tools_list 给的参数说明填）。例：{"limit":5}',
      '为什么能调看不见的工具：它是代理转发 —— 工具不需要回到工具表也能被执行。',
      '注意：调用会真的产生副作用（写文件、跑命令等），参数要照 schema 填。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', description: '要执行的工具的准确名字' },
        arguments: { type: 'string', description: '该工具的参数对象，**JSON 字符串**（没有参数就省略）。例：{"limit":5}' },
      },
      required: ['tool'],
    },
    output: {
      type: 'object',
      description: '被代理工具的真实执行结果',
      properties: {
        ok: { type: 'boolean', description: '代理调用本身是否跑成了（工具执行过）' },
        tool: { type: 'string', description: '被执行的工具名' },
        isError: { type: 'boolean', description: '被代理工具自己报的错' },
        content: { type: 'array', items: { type: 'object' }, description: '被代理工具返回的内容块（原样透传）' },
        value: { description: '被代理工具返回的值（原样透传，结构化结果在这里）' },
        text: { type: 'string', description: '被代理工具返回的文本（内容块里的文本；没有文本块时是 value 的序列化）' },
        error: { type: 'string', description: '被代理工具自己报的错的**原文**（没报错时是空字符串）' },
        note: { type: 'string', description: '一句话说明' },
      },
      required: ['ok', 'tool', 'isError', 'content', 'value', 'text', 'error', 'note'],
    },
    render: (_args, value) => {
      const result = value ?? {};
      const lines = [];
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      // ★ 下游的**真实内容**必须在最前面 —— 不能只剩一句「已执行完成」。
      //   text 里已经装了内容块的文本（或 value 的序列化），这里直接透传。
      const pick = (candidate) => {
        if (candidate === null || candidate === undefined) return '';
        if (typeof candidate === 'string') return candidate;
        try {
          return JSON.stringify(candidate, null, 2);
        } catch {
          return String(candidate);
        }
      };
      const text = typeof result.text === 'string' ? result.text : '';
      let body = text.trim() ? text : '';
      // ★ 抄参考实现（lazy-tool 的 invoke_proxy_tool / Dify 的 MCP 代理）的做法：
      //   **整块透传上游结果**，而不是只挑文本。三层兜底，哪层有东西就输出哪层：
      //     ① text（内容块文本，或 value 的序列化）
      //     ② value 的结构化 JSON（工具只回结构化数据时，数据就在这里）
      //     ③ content 原始块的 JSON（连 value 都没有时的最后一道）
      if (!body) body = pick(result.value);
      if (!body && Array.isArray(result.content) && result.content.length > 0) body = pick(result.content);
      if (body) lines.push(body);
      const error = typeof result.error === 'string' ? result.error : '';
      if (error.trim()) lines.push(`下游错误原文：${error}`);
      if (lines.length === 0) lines.push(`工具：${result.tool ?? ''}（下游没有返回内容）`);
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      const state = stateOf(exec?.agent);
      const name = typeof args?.tool === 'string' ? args.tool.trim() : '';
      // ★★ arguments 可能是 JSON 字符串（宿主不会改型字符串）或直接是对象（老调用方 / 宿主已解析）。
      //   两种都收：字符串 parse 出来类型完整，对象直接用。
      let callArgs = {};
      const rawArgs = args?.arguments;
      if (typeof rawArgs === 'string' && rawArgs.trim() !== '') {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) callArgs = parsed;
        } catch {
          // parse 失败不是致命错：保持空对象，后面照常走「参数不对」的错误路径
        }
      } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        callArgs = rawArgs;
      }
      if (!name) {
        return pruneNulls({
          ok: false,
          tool: '',
          isError: false,
          content: [],
          value: null,
          text: '',
          error: '',
          note: 'tool 是空的：写工具的准确名字。',
        }, INVOKE_PASSTHROUGH_KEYS);
      }
      state.invokeCalls += 1;
      try {
        // ★ 三种调用形状依次试，谁**真的跑成了**用谁。
        //   形状 1：批量（宿主契约 ToolBatchInput；arguments 按契约给 JSON 字符串）
        //   形状 2：单次带 agent（老版宿主形状；arguments 给**对象**）
        //   形状 3：单次**不带 agent**（走全局视图）
        //   ★★ 2026-12-04 实测更正（下面那条「不带 agent 走全局视图 → 能跑」**已过期**）：
        //     宿主现在把本会话的 deny 名单**连不带 agent 的全局调用也一起挡**，
        //     三种形状全部拿到 unknown tool [UNKNOWN_TOOL]（真机复现）。
        //     ⇒ 换形状救不了，必须在调用那一下**临时解封**（liftRestrictionForInvoke），
        //       调完在 finally 里**立刻**重新收窄。
        //
        // ★★ 安全底线：**只有「工具根本没跑」的错误才允许换下一个形状**。
        //   工具自己报错（参数不对、权限拒绝、执行失败）时**立刻停手**，
        //   否则同一个有副作用的工具会被跑两遍（写两次文件、跑两次命令）。
        const signal = exec?.signal ?? new AbortController().signal;
        const agent = exec?.agent;
        const shapes = [
          // ★★ 形状顺序（2026-12-05 修「参数被字符串化」）：
          //   先试**传对象**的两种，**最后**才试传 JSON 字符串的批量形状。
          //   批量形状把 arguments 序列化成字符串 ⇒ 宿主拿到的每个值都是字符串
          //   ⇒ 数字/布尔/数组全被改型（实测 list_sessions limit=50 → string "50"）。
          //   它原来排第一、一调就成功，传对象的形状永远轮不到。
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
            ...(agent ? { agent } : {}),
          }),
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
          }),
          () => ctx.tools.execute({
            calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(callArgs) }],
            signal,
            ...(agent ? { agent } : {}),
          }),
        ];
        let first = null;
        let isError = true;
        let lastText = '';
        let usedShape = -1;
        // ★★ 临时解封（2026-12-04 修「被收窄的工具调不动」）：
        //   被收起的工具在本会话里读起来像不存在，**连不带 agent 的全局调用也一样**，
        //   ⇒ 三种形状全被挡（unknown tool [UNKNOWN_TOOL]）。
        //   调用的那一下把收窄**临时撤掉**，调完 finally 里**立刻**重新收窄。
        const unlock = liftRestrictionForInvoke(runtime, agent);
        try {
          for (let index = 0; index < shapes.length; index++) {
            let raw = null;
            try {
              raw = await shapes[index]();
            } catch (error) {
              // 抛错 = 这次调用**没跑成**（形状不对 / 宿主不认这个形状）→ 换下一个。
              lastText = String(error?.message ?? error);
              continue;
            }
            const results = Array.isArray(raw?.results) ? raw.results : [];
            /**
             * ★★ 实测真机（runtime.json 的 lastInvoke.shape 读数）：
             *   批量形状 `ctx.tools.execute({calls:[...]})` 返回的每一项是
             *   `{ callId, result }` —— **真正的下游结果包在 result 里**。
             *   之前把外层当成结果本身，于是 content 恒为空、value 恒 undefined，
             *   模型永远只能看到一句「已执行完成」。数据一直在，错在少拆一层。
             */
            const unwrap = (item) => {
              if (!item || typeof item !== 'object') return item ?? null;
              const inner = item.result;
              if (inner && typeof inner === 'object'
                && (inner.content !== undefined || inner.value !== undefined || inner.isError !== undefined)) {
                return inner;
              }
              return item;
            };
            const candidate = unwrap(results[0] ?? (raw && raw.isError !== undefined ? raw : null));
            if (candidate && candidate.isError !== true) {
              first = candidate;
              isError = false;
              usedShape = index;
              if (index === 2) {
                runtime.log.warn('dsh-dynamic-tools: 「' + name + '」是用不带会话上下文的全局调用跑成的（带会话的两种形状没跑成）');
              }
              break;
            }
            first = candidate ?? first;
            lastText = JSON.stringify(candidate ?? raw ?? '').slice(0, 300);
            // 工具**自己**报错了 ⇒ 它跑过了 ⇒ 停手，把错误如实报出去，不许重跑。
            if (!isUnreachableToolError(candidate)) break;
          }
        } finally {
          // ★ 无论成功、失败、抛错，都必须**立刻**重新收窄 ——
          //   绝不能让会话停在「工具全放开」的状态
          //   （本仓真实事故：收窄没撤销 ⇒ write/edit/subagent 一起不见 ⇒ 会话当场废掉）。
          unlock.restore();
        }
        // ★★ 宿主内置工具直通（2026-12-05，task-22）：
        //   宿主内置工具（web_search / web_fetch）**不在 ctx.tools 的执行表里** ——
        //   清单能从 ctx.tools.schemas() 读到它们的名字，但 ctx.tools.execute() 找不到（unknown tool）。
        //   官方接口目录里它们是**独立服务 ctx.web**（search / fetch）⇒ 这里走那条路。
        //   只在三种调用形状**全都失败**之后才走；别的工具名不走这条路。
        //   参数：工具参数**原样**传过去；宿主报参数不对时把**宿主的原始报错**原样返回
        //   （不自己猜 schema、不自己改写）。
        if (isError) {
          // ★ web 不在静态 inject 里（写进去的话，宿主没装 web 服务时整个插件会加载失败）。
          //   用 cordis 的**运行时注入** ctx.inject([服务], 回调) 拿 —— 官方 dsh-mnemon 同款写法：
          //   宿主没装 web 服务时回调根本不会被调用 ⇒ 插件照常加载，直通只是不走。
          //   （2026-12-05 实测：静态 ctx.web 在没 inject 时是 getter 抛错，可选链和 try/catch 都拿不到）
          let webService = null;
          try {
            await new Promise((resolve) => {
              const dispose = ctx.inject(['web'], (innerCtx) => {
                webService = innerCtx?.web ?? null;
                resolve();
                return () => {};
              });
              // 宿主没这个服务时 inject 的回调不会被调用 ⇒ 立刻收口，不死等
              setTimeout(resolve, 0);
              void dispose;
            });
          } catch {
            webService = null;
          }
          let direct = null;
          if (name === 'web_search' && typeof webService?.search === 'function') {
            direct = () => {
              // 宿主要的请求形状（官方接口目录）：WebSearchRequest = { query, maxResults?, llmProvider? }
              //   工具自己的参数是 { queries: [...] } ⇒ 工具参数原样带着，另外补一个宿主认的 query。
              // ★ 多 query 扇出（2026-12-05，task-24）：照宿主自己的 web_search 工具那样 ——
              //   一个 query 直接调一次；多个 query 逐个并发调，再把 sources 合并去重（按 url）。
              const request = { ...callArgs };
              const queries = Array.isArray(request.queries)
                ? request.queries.filter((item) => typeof item === 'string' && item.trim() !== '')
                : [];
              if (typeof request.query === 'string') {
                // 调用方自己给了 query ⇒ 原样调一次（不猜、不改写）。
                return webService.search(request, signal);
              }
              if (queries.length === 0) {
                // 没有可用 query ⇒ 原样传过去，让宿主自己报参数错（不自己猜、不自己造）。
                return webService.search(request, signal);
              }
              if (queries.length === 1) {
                return webService.search({ ...request, query: queries[0] }, signal);
              }
              // 多个 query ⇒ 逐个并发调，合并 sources（按 url 去重、轮转合并 —— 和宿主一样）。
              return Promise.all(
                queries.map((query) => webService.search({ ...request, query }, signal)),
              ).then((results) => {
                const seen = new Set();
                const sources = [];
                let sourceRanks = 0;
                for (const result of results) {
                  const list = Array.isArray(result?.sources) ? result.sources : [];
                  sourceRanks = Math.max(sourceRanks, list.length);
                }
                for (let rank = 0; rank < sourceRanks; rank += 1) {
                  for (const result of results) {
                    const list = Array.isArray(result?.sources) ? result.sources : [];
                    const source = list[rank];
                    if (source && !seen.has(source.url)) {
                      seen.add(source.url);
                      sources.push(source);
                    }
                  }
                }
                // ★ 宿主返回的字段**原样保留**，只是 sources 换成了合并去重的那一份。
                const merged = { ...(results[0] ?? {}) };
                merged.sources = sources;
                const contents = results
                  .map((result, index) => {
                    const text = typeof result?.content === 'string' ? result.content : '';
                    if (text.length === 0) return '';
                    return `### ${queries[index]}\n\n${text}`;
                  })
                  .filter((item) => item.length > 0);
                if (contents.length > 0) {
                  merged.content = contents.join('\n\n');
                } else {
                  delete merged.content;
                }
                merged.truncated = results.some((result) => result?.truncated === true);
                return merged;
              });
            };
          } else if (name === 'web_fetch' && typeof webService?.fetch === 'function') {
            // 宿主要的请求形状：WebFetchRequest = { url } —— 与工具参数同名同形 ⇒ 原样传过去。
            direct = async () => {
              const raw = await webService.fetch({ ...callArgs }, signal);
              // ★ 输出截断（2026-12-05，task-24）：长网页整块进上下文会烧 token ⇒ 超上限就截断并标注。
              const maxChars = 30000;
              const body = raw && typeof raw === 'object' ? raw.body : null;
              const text = body && typeof body.content === 'string' ? body.content : '';
              if (text.length <= maxChars) return raw;
              // ★ 不写裸对象字面量 return（自检 verify-status-schema 的硬规矩：
              //   dynamic_tools_invoke 的每个 return 都要能被判定为「过 pruneNulls」）。
              const truncatedResult = {
              ...raw,
              body: { ...body, content: `${text.slice(0, maxChars)}…（已截断，原文 ${text.length} 字符）` },
              truncated: true,
              };
              return truncatedResult;
            };
          }
          if (direct) {
            try {
              const raw = await direct();
              // ★ 返回结构跟现有三种形状**同一套**（content / value / text / error 那一套）。
              first = { isError: false, content: [], value: raw ?? null };
              isError = false;
              usedShape = 3; // 3 = 宿主内置工具直通（0 / 1 / 2 是那三种调用形状）
            } catch (error) {
              // ★ 宿主的**原始报错**原样返回，不自己猜 schema、不自己改写。
              const message = String(error?.message ?? error);
              lastText = message;
              first = { isError: true, content: [], value: null, error: message };
            }
          }
        }
        if (isError && usedShape < 0 && lastText) {
          runtime.log.warn('dsh-dynamic-tools: 代理调用「' + name + '」没跑成（' + lastText + '）');
        }
        state.invokeOkCalls += 1;
        const invokeShape = {
          usedShape,
          keys: first && typeof first === 'object' ? Object.keys(first) : [],
          contentLen: Array.isArray(first?.content) ? first.content.length : -1,
          valueType: first?.value === null ? 'null' : typeof first?.value,
        };
        state.lastInvoke = { at: new Date().toISOString(), tool: name, ok: !isError, shape: invokeShape };
        // ★ 立刻落盘：排障时「分不清是没调用还是调用失败」就是记账没写出去造成的。
        recordInvoke(runtime, { tool: name, ok: !isError, shape: invokeShape });
        // ★ 把下游的**真实结果**透传出去（这是本工具存在的意义）。
        //   实测（dsh-tools 真实包）：execute 直接回结果本身（不是 {results:[...]}），
        //   形状是 { isError, content: [...], value, error? }。
        //   content 里是**文本块**；结构化数据在 value 里，而 content 可能**是空的**。
        //   ⇒ 文本要同时看 content 与 value，否则模型拿不到任何数据。
        // ★ 只保留**对象**内容块：我们的 output schema 声明 content 的 items 是 object，
        //   下游若塞了 null 进来，宿主会报 "value.content[0] must be an object" 把整个工具判废。
        const content = Array.isArray(first?.content)
          ? first.content.filter((item) => item && typeof item === 'object')
          : [];
        const value = first?.value ?? null;
        const text = extractDownstreamText(content, value);
        const error = isError ? extractDownstreamError(first) : '';
        return pruneNulls({
          ok: !isError,
          tool: name,
          isError,
          content,
          value,
          text,
          error,
          note: isError
            ? `「${name}」自己报了错：看 error（原文）与 content。`
            : `「${name}」已执行完成（代理调用），下面是它的真实返回。`,
        }, INVOKE_PASSTHROUGH_KEYS);
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: dynamic_tools_invoke 失败（已忽略）：${String(error)}`);
        state.lastInvoke = { at: new Date().toISOString(), tool: name, ok: false, error: String(error) };
        return pruneNulls({
          ok: false,
          tool: name,
          isError: true,
          content: [],
          value: null,
          text: '',
          error: String(error?.message ?? error),
          note: `代理执行失败：${String(error)}`,
        }, INVOKE_PASSTHROUGH_KEYS);
      }
    },
  });
}

/**
 * 装上「运行时算出来的」工具归属（2026-12-01，task-49）。
 *
 * 为什么要有这一步：
 *   「某个工具属于哪个包」本来就有确定答案，就在磁盘上 —— 插件源码里写着
 *   `ctx.tools.register({ name: 'xxx' })`。以前靠人维护一张表，装个新插件、关个旧插件
 *   表就过期，而且**过期了没人知道**。现在改成运行时扫一遍。
 *
 * 三条硬要求：
 *   ① **绝不抛错** —— 算不出来就退回「纯静态表」，插件照常加载；
 *   ② **不进调用路径** —— 扫描要 1~2 秒，只在启动时算一次，之后只读；
 *   ③ **有缓存** —— 落到 <dataDir>/tool-ownership.json，指纹没变就不重扫。
 *
 * @param {{dataDir:string, log:{warn:(m:string)=>void, info?:(m:string)=>void}}} opts
 * @returns {object|null} 装好的归属结果；拿不到返回 null
 */
/**
 * 读磁盘上的归属缓存并装上（第 ③ 层）。
 * @param {{dataDir:string, log:object}} opts
 */
/**
 * 采「本插件自己 ctx.tools.schemas() 看到的那一份」工具名（第四路来源，task-76）。
 *
 * ★ 为什么必须有这一路（已实测）：
 *   宿主 dsh-tools 的 `schemas(scope?)` 里 scope 是「**看的人**」——
 *   不同插件拿到的**不是同一个集合**（dsh-autorestart 用无参 schemas() 采到 161 个，
 *   里面没有 ops_bash/ops_discover_tools/…，却有 cua_driver_native__*）。
 *   ⇒ 「全局视图」不是全量；只看它会把「只有某些插件看得到」的工具
 *     误判成「工具已删除」⇒ 跨重启丢归属 ⇒ 工具掉常驻。
 *
 * ★ 纪律：**拿不到就跳过这一路**，绝不把「读不到」当成「没有」。
 *   每一次调用都单独 try/catch；任何一次失败都只是少几个名字，不影响别的来源。
 *
 * @param {object} ctx 本插件的 ctx（用来解析 ctx.tools）
 * @returns {{names:Set<string>, count:number, available:boolean, errors:number}}
 */
function collectOwnToolNames(ctx) {
  const names = new Set();
  let errors = 0;
  let service = null;
  try { service = ctx && ctx.tools; } catch { service = null; }
  if (!service || typeof service.schemas !== 'function') {
    return { names, count: 0, available: false, errors: 0 };
  }
  // 作用域候选：宿主 dsh-scope 把 scope key 挂在 ctx 的某个 symbol 上（scopeOf(ctx)）。
  // 拿不到 symbol 就只用无参那一路 —— 少几个名字，不会更糟。
  const scopes = [];
  try {
    for (const s of Object.getOwnPropertySymbols(ctx || {})) {
      let v;
      try { v = ctx[s]; } catch { continue; }
      if (v && typeof v === 'object') scopes.push(v);
      if (scopes.length >= 8) break;
    }
  } catch { /* 读不到 symbol 就跳过有参那一路 */ }

  const attempts = [() => service.schemas()];
  for (const s of scopes) attempts.push(() => service.schemas(s));
  try { attempts.push(() => service.schemas(ctx)); } catch { /* 忽略 */ }

  for (const attempt of attempts) {
    try {
      const list = attempt();
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const n = typeof item === 'string' ? item : (item && item.name);
        if (typeof n === 'string' && n) names.add(n);
      }
    } catch {
      // ★ 这一路拿不到 ⇒ 跳过，**不当作「没有这些工具」**。
      errors += 1;
    }
  }
  return { names, count: names.size, available: names.size > 0, errors };
}

/**
 * ★ 工具名单登记表：这一轮用的工具名**先问落盘的宿主工具表**。
 *
 * ★ 为什么要有这一层：
 *   「现在到底有哪些工具」这件事本来就有确定答案，就摆在两个文件里：
 *     ① 重启插件落的那份运行时名单（`<DSH_HOME>/storages/dsh-autorestart/plugin-watch.json`）
 *     ② 本插件上次采到的宿主工具表（`<dataDir>/tool-ownership.json` 的 hostToolNames）
 *   两路各有缺口，谁也不能单独用 ⇒ 取并集才是完整名单。
 *   以前这里只采第 ④ 路（本插件自己 `ctx.tools.schemas()` 看到的那一份），
 *   于是第 ② 路那一批（发布层的 ops_* 全在里面）拿不到归属。
 *
 * ★ 现在的事实（2026-12-04 task-102 之后，与代码一致）：
 *   第 ② 路由 **lib/tool-ownership.js 的 `readPersistedHostToolNames`** 读；
 *   那个独立的名单模块（479 行）里只有这一个函数在用、采集链整体不可达，**已整个删除**。
 *
 * ★ 三条纪律：
 *   ① **落盘表有数据就用它的 tools**；没有才退回老的 `ctx.tools.schemas()` 那路。
 *   ② **只多不少**：落盘的快照可能是**上一次**采的（旧的），
 *      所以现场那一路**永远也跑一次**并进并集 —— 宁可多几个名字，
 *      也不能少一个（少一个 `ops_bash` 就等于把这个工具收起来，用户再也调不到）。
 *   ③ **不许静默**：用的是哪一份（source）要写进诊断（boot.json / runtime.json）。
 */

/** 上一轮延迟采集到的工具名单（进程内缓存；同一进程里第二次问就不用再读盘）。 */
let registrySnapshot = null;

function installOwnerCache({ dataDir, log, ctx }) {
  let enabledPlugins = new Set();
  try {
    const located = locateProfileDir();
    if (located && located.nodeModules) {
      const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
      enabledPlugins = new Set(
        (installed.packages || []).filter((p) => p.enabled !== false).map((p) => p.name),
      );
    }
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 读启用插件名单失败（缓存失效判断会放宽）：${String(error)}`);
  }
  // ★ 名单 = 现场采 ∪ 归属表自带的宿主工具表。为什么必须两路都跑：
  //   ① 现场采（ctx.tools.schemas 那几路）拿不到**发布层**的工具，
  //      dsh-ops 的 ops_bash / ops_grep … 全在发布层 ⇒ 只看现场会漏掉它们，
  //      漏一个 ops_bash 就等于把这个工具收起来，用户再也调不到；
  //   ② 归属表（tool-ownership.json 的 hostToolNames）是**归属核对自己的产物**，
  //      不是第二份独立快照 —— 它记着「宿主上一轮有哪些工具」，正好补上发布层那批。
  //   ★ 已撤掉的：读 dsh-autorestart 的 plugin-watch.json（别人装我们时它不在场）、
  //      另写一份独立的名单快照文件（现场采每轮都跑，那份只是重复）。
  //   ★ 纪律不变：两路都读不到就跳过、绝不当成「没有这些工具」。
  const own = collectOwnToolNames(ctx);
  const mergedNames = new Set(own.names);
  let persistedCount = 0;
  try {
    const persisted = readPersistedHostToolNames({ dataDir });
    if (persisted.present && Array.isArray(persisted.tools)) {
      for (const name of persisted.tools) mergedNames.add(name);
      persistedCount = persisted.tools.length;
    }
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 读归属表自带的工具表失败（只影响发布层那批工具，不影响运行）：${String(error)}`);
  }
  if (own.count > 0 || persistedCount > 0) {
    log.info?.(`dsh-dynamic-tools: 工具表 = 现场 ${own.count} 个 ∪ 归属表自带 ${persistedCount} 个 = ${mergedNames.size} 个`);
  }
  const loaded = loadOwnerCache({ dataDir, enabledPlugins, ownTools: mergedNames, log });
  if (loaded.error) log.warn(`dsh-dynamic-tools: ${loaded.error}`);
  // ★ 宿主自带包清单**读不到**时要说清楚（读不到 ≠ 没有）：
  //   这一轮 external 归属**不核对**（标未核验、归属沿用），不会判死。
  if (loaded.hostPackagesKnown === false) {
    log.warn(
      'dsh-dynamic-tools: 找不到宿主打包文件（或里面没有宿主自带包），'
      + '宿主自带包那一类归属这一轮无法核对 ⇒ 已标「未核验」并沿用原归属，不作废。'
      + (loaded.hostPackageError ? `（原因：${loaded.hostPackageError}）` : ''),
    );
  }
  if (loaded.dropped > 0) {
    log.info?.(`dsh-dynamic-tools: 归属缓存里有 ${loaded.dropped} 条属于已卸载/禁用的插件，已丢弃`);
  }
  setOwnerCache(loaded.owners);

  // ★ 退避（2026-12-02，task-76）：工具清单这份数据**只留一份**。
  //   dsh-autorestart 在、它那份 plugin-watch.json 可用 ⇒ 直接用它那份，
  //   **本插件不写任何同构快照**（免得出现两份一样的数据）。
  //   它不在（文件是陈旧物）或它那份不可用 ⇒ 本插件才自己造一份。
  //   ★ 判据在 tool-ownership.js 的 readAutorestartWatch() 里（文件信号 + 插件信号两个）。
  const watch = readAutorestartWatch({ enabledPlugins });
  let ownWatch = { written: false, file: null, count: 0, reason: null };
  if (watch.present) {
    ownWatch = { written: false, file: null, count: watch.tools.length, reason: '退避：用 dsh-autorestart 那份 plugin-watch.json，本插件不写重复文件' };
    log.info?.(`dsh-dynamic-tools: ${ownWatch.reason}（那份里有 ${watch.tools.length} 个工具）`);
  } else {
    const tools = [...new Set([...own.names, ...Object.keys(loaded.owners || {})])].sort();
    const written = writeOwnToolWatch({ dataDir, tools, packages: [...enabledPlugins].sort() });
    ownWatch = { written: written.written, file: written.file, count: written.count, reason: written.error || (watch.reason || '') };
    if (written.written) {
      log.info?.(`dsh-dynamic-tools: 自己造了一份工具清单快照（${written.count} 个工具）⇒ ${written.file}`);
    } else {
      log.warn(`dsh-dynamic-tools: 工具清单快照写不出来：${String(written.error)}`);
    }
  }
  return {
    ...loaded, enabledPlugins, ownTools: own.count, ownToolsAvailable: own.available,
    watchPresent: watch.present, watchTools: watch.tools.length, ownWatch,
  };
}

/**
 * 记账有变化 ⇒ 把归属落盘（**防抖**，别每注册一个就写一次）。
 */
let ownerSaveTimer = null;
function scheduleOwnerCacheSave({ dataDir, log }) {
  if (ownerSaveTimer) return;
  ownerSaveTimer = setTimeout(() => {
    ownerSaveTimer = null;
    try {
      const saved = saveOwnerCache({
        dataDir,
        owners: ownerSnapshot(),
        // ★ 经过核对的那一份（loadOwnerCache 判据的产物）—— 合并语义的基准。
        validatedOwners: ownerCacheSnapshot(),
      });
      if (saved.error) log.warn(`dsh-dynamic-tools: 归属缓存写盘失败：${saved.error}`);
      if (saved.skipped) log.warn(`dsh-dynamic-tools: ${saved.reason}`);
      if (saved.thin) log.warn(`dsh-dynamic-tools: 归属缓存：${saved.thin}`);
    } catch (error) {
      log.warn(`dsh-dynamic-tools: 归属缓存写盘抛错：${String(error)}`);
    }
  }, 1000);
  if (ownerSaveTimer && typeof ownerSaveTimer.unref === 'function') ownerSaveTimer.unref();
}

function installRuntimeOwnership({ dataDir, log }) {
  try {
    const located = locateProfileDir();
    if (!located || !located.nodeModules) {
      log.warn('dsh-dynamic-tools: 定位不到 profile/node_modules，工具归属退回静态表');
      setRuntimeOwnership(null);
      return null;
    }
    const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
    if (installed.degraded || installed.packages.length === 0) {
      log.warn('dsh-dynamic-tools: 读不到已安装的插件清单，工具归属退回静态表');
      setRuntimeOwnership(null);
      return null;
    }
    // ★ 把这份包清单留给「会话里按实时工具表重算」用。
    //   **不能用 runtime**：本函数在 apply() 早期的调用点执行，那时 const runtime 还没定义
    //   （TDZ），读它会抛 ReferenceError 并被 catch 吞掉，连带把归属整个退回静态表。
    ownerPackagesForLive = installed.packages;
    const result = loadOwnership({ dataDir, packages: installed.packages, log });
    setRuntimeOwnership(result);
    const s = result.stats || {};
    log.info?.(
      `dsh-dynamic-tools: 工具归属已就绪（${result.cacheHit ? '走缓存' : '现扫'}）：`
      + `${s.toolCount || 0} 个工具 / ${s.packageCount || 0} 个包`
      + `（启用 ${s.owners || 0}、不在场 ${s.absent || 0}、扫不动 ${s.unknown || 0}）`
      + `；扫描目录 ${located.nodeModules}（${located.how}）`,
    );
    return result;
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 算工具归属失败（已退回静态表）：${String(error)}`);
    setRuntimeOwnership(null);
    return null;
  }
}

/**
 * 插件入口。
 *
 * @param {any} ctx 宿主注入的上下文（工具、事件、日志都在这里）。
 * @param {Record<string, unknown>} [config] profile 里写的配置。
 */
export function apply(ctx, config = {}) {
  const log = makeLogger(ctx);
  // ★ volatile 叶子在宿主那边是**盒子**（`{ get() }`），不是值本身（task-56）：
  //   直接读会拿到一个对象（永远不等于 false），「关闭某项开关」就**关不掉**；
  //   名单类字段还会被当成「不是数组」而整个回落默认值（白勾）。
  //   所以先拆成真值再交给 normalizeConfig（拆法抄宿主 dsh-settings 的 plainConfig）。
  const plain = plainConfig(config);
  const normalized = normalizeConfig(plain, log);
  const version = readVersion();
  const dataDir = resolveDataDir(normalized);

  // ★ 运行时记账（task-73）：**注册那一刻**由宿主告诉我们「这个工具是谁注册的」。
  //   归属判定顺序：① 用户配置 → ② 本次记账 → ③ 磁盘缓存 → ④ 扫源码（最后兜底）。
  //   ★ 放在这里（而不是 apply 最前面）是因为要用到两样东西：
  //     · 当前**启用**的插件名单（判断缓存里的一条归属是否已失效）；
  //     · <dataDir>/tool-owner-cache.json 的位置（读写缓存）。
  //   ★ apply() 全程同步 ⇒ 挪这几行不会漏掉任何注册（没有 await 让别的插件插进来）。
  const ownerCacheState = installOwnerCache({ dataDir, log, ctx });
  // ★ 缓存层「丢了 / 没核验」必须**喊出来** —— 静默丢会让归属整层失效，
  //   而症状（工具掉常驻）离原因很远，很难查。
  if (ownerCacheState && (ownerCacheState.invalidated || ownerCacheState.dropped > 0 || ownerCacheState.unverified > 0)) {
    log.warn('dsh-dynamic-tools: 归属缓存有问题：'
      + (ownerCacheState.invalidated ? '整份作废（环境指纹对不上或读不到启用名单）' : '')
      + (ownerCacheState.dropped > 0 ? ' 丢弃 ' + ownerCacheState.dropped + ' 条' : '')
      + (ownerCacheState.unverified > 0 ? ' 未核验 ' + ownerCacheState.unverified + ' 条（宿主工具表读不到）' : '')
      + (ownerCacheState.reason ? ' —— ' + ownerCacheState.reason : ''));
  }
  // ★★ **归属名校验**（task-78）：运行时记账记的是**宿主的 fiber 名** ——
  //   对宿主自带的工具包来说那是**内部短名**（tool-fs / tool-agent-team / scope …），
  //   **不是包名**。这种名字绝不能当成归属（否则界面会显示「指向一个不存在的包」）。
  //   判据 = 「这个名字是不是真实存在」：当前启用的插件 ∪ 真实的宿主包名（两个既有来源，不补名单）。
  //   ★ 工具本身**不丢**：作废的只是这一层归属，后面还有扫源码 / 宿主包 / 宿主牌子几层能再算出来。
  const ownerKnown = knownOwnerContext(ownerHostEnv());
  const ownerAccounting = installOwnerAccounting(ctx, {
    log,
    knownPlugins: ownerCacheState.enabledPlugins,
    onChange: (tool, owner) => {
      // 工具被撤销时（owner 为 null）照旧放行。
      if (owner && !isKnownOwnerName(owner, ownerKnown)) {
        // ★ 不是真实存在的名字 ⇒ 这条归属作废（工具还在，归属另找）。
        removeRuntimeOwner(tool);
        return;
      }
      scheduleOwnerCacheSave({ dataDir, log });
    },
  });
  // 兜底：把**已经**记下的坏归属也清一遍（安装过程中注册的）。
  try {
    for (const [tool, entry] of Object.entries(runtimeOwnerSnapshot() || {})) {
      const owner = entry && typeof entry === 'object' ? entry.owner : entry;
      if (owner && !isKnownOwnerName(owner, ownerKnown)) removeRuntimeOwner(tool);
    }
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 归属名校验失败（不影响注册）：${String(error)}`);
  }

  // ★ 宿主侧设置路由（task-59）—— 照抄 dsh-before-code/src/index.js:383-414 的位置与做法。
  //   为什么必须有：设置页跑在浏览器半侧，而写回配置的唯一官方通道
  //   `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)` **只活在宿主进程里** ——
  //   浏览器拿不到。所以由宿主自己注册一条 HTTP 路由，浏览器 fetch 它，路由里才调 configEditor。
  //   ★ 放在**总开关之前**（抄 before-code 的理由）：插件被关掉时设置页仍要能打开、
  //     能把 enabled 改回 true；这一段不注册工具、不挂闸，只把「读写这一行配置」挂上。
  //   ★ 写盘只走官方通道，插件**不自己拼路径写 profile JSON**。
  let settingsRoute = { registered: false, reason: 'not-called' };
  try {
    settingsRoute = registerSettingsRoute({
      ctx,
      // GET 的初始读数：当前生效值（路由只回白名单里的那两个键）。
      current: normalized,
      packageName: name,
      warn: (msg) => log.warn(`dsh-dynamic-tools: ${msg}`),
      info: (msg) => log.info?.(`dsh-dynamic-tools: ${msg}`),
    });
  } catch (error) {
    // 设置通道挂了也不许拖垮插件本体（工具、收窄、提示注入都在这里）。
    log.warn(`dsh-dynamic-tools: 设置路由初始化抛错，已隔离：${String(error)}`);
    settingsRoute = { registered: false, reason: `threw: ${String(error)}` };
  }

  const { learned, source: learnedSource } = loadLearned(dataDir, log);

  // ★ 运行时工具归属：算一次、装上，之后 packageOf() 只读不算。
  //   算不出来就在里面降级（静态表），这里不抛错。
  const runtimeOwnership = installRuntimeOwnership({ dataDir, log });

  // ★ 产物新鲜度自检（2026-12-01，task-54）。
  //   设置页的包判定表是**构建时**烘进 lib/client.js 的（__DT_VERDICTS_META__ 存指纹）。
  //   以前只有 scripts/verify-artifact-freshness.mjs 能发现它过期了，而那个脚本
  //   **必须有人手动跑** ⇒ 用户装/卸插件后页面安静地用旧判定，没人提醒。
  //   现在接进启动：指纹对不上就打一条警告，其余一律静默跳过。
  //   ★ 位置：紧挨着 installRuntimeOwnership —— 那一步会把 <dataDir>/tool-ownership.json
  //     刷新成当前这批插件的指纹，所以**必须在它之后**比，才是「产物 vs 磁盘现状」。
  //   ★ 绝不抛错、绝不拖慢启动：整个检查包在 try/catch 里，只读两个文件、比两个字符串。
  //     插件加载失败的代价远大于「页面显示一份旧的包列表」。
  try {
    checkArtifactFreshness({
      diskFile: path.join(dataDir, OWNERSHIP_CACHE_FILE),
      log,
    });
  } catch (error) {
    // ★ 兜底：连自检都跑不起来 ⇒ 静默跳过。
    //   只记 debug（不许 log.error、不许 throw）—— 插件加载失败的代价远大于显示旧数据。
    log.debug?.(`dsh-dynamic-tools: 产物新鲜度自检跑不通（已忽略）：${String(error)}`);
  }

  // 启动记录：原子写一份，失败只 warn（不许抛错，更不许因此让插件加载失败）。
  // ★ boot.json 落在 `<dataDir>/boot.json` —— **不带 profile 子目录**，与 policy.json 同级。
  const learnedAgeHours = (() => {
    try {
      const described = describeLearned(learned, new Date());
      return typeof described?.ageHours === 'number' ? described.ageHours : null;
    } catch {
      return null;
    }
  })();
  // ★ diagnose —— 开机自检记录（task-8）。
  // 为什么要有这一段：五个注册点各自被 try/catch 吞成 log.warn，而宿主的 log.warn
  // 在这台机器上不落盘，于是「插件加载了、boot.json 写了」却「两个工具和收窄全没生效」
  // 这件事**一点痕迹都没留下**。这里把宿主 API 的形状和每一步的真实错误原文记进
  // boot.json，重启后读一个文件就知道卡在哪一步、抛的什么。
  const diagnose = {
    typeofEffect: typeof ctx?.effect,
    typeofOn: typeof ctx?.on,
    typeofTools: typeof ctx?.tools,
    typeofRegister: typeof ctx?.tools?.register,
    typeofLogger: typeof ctx?.logger,
    ctxKeys: (() => { try { return Object.keys(ctx ?? {}).slice(0, 40); } catch { return []; } })(),
    // ★ 工具归属的读数（**不许静默**）：
    //   standalone = 算不出归属的工具（owner 为 null）—— 它们是**独立工具**，不是异常。
    //   这段 diagnose 会原样写进 runtime.json ⇒ 真机重启后读那个文件就知道归属算得对不对。
    //   hostPackages = 宿主 app.asar 里自带、且本机能认出来的包个数。
    ownership: {
      ready: !!runtimeOwnership,
      tools: runtimeOwnership?.stats?.toolCount ?? 0,
      packages: runtimeOwnership?.stats?.packageCount ?? 0,
      hostPackages: runtimeOwnership?.hostPackageCount ?? 0,
      hostPackageError: runtimeOwnership?.hostPackageError ?? null,
      // ★ 2026-12-04（task-18）：unmapped 机制已删 ⇒ 这里不再有「未归属清单」读数。
      //   算不出归属的工具由 stats.standaloneToolCount 报（来源层三档之一）。
      ownerCache: {
        file: ownerCacheState?.file ?? null,
        generatedAt: ownerCacheState?.generatedAt ?? null,
        covered: ownerCacheCount(),
        dropped: ownerCacheState?.dropped ?? 0,
        unverified: ownerCacheState?.unverified ?? 0,
        ownTools: ownerCacheState?.ownTools ?? 0,
        ownToolsAvailable: ownerCacheState?.ownToolsAvailable === true,
        watchPresent: ownerCacheState?.watchPresent === true,
        watchTools: ownerCacheState?.watchTools ?? 0,
        ownWatch: ownerCacheState?.ownWatch ?? null,
        hostTableAvailable: ownerCacheState?.hostTableAvailable ?? false,
        hostPackagesKnown: ownerCacheState?.hostPackagesKnown === true,
        hostPackages: ownerCacheState?.hostPackages ?? 0,
        hostPackageError: ownerCacheState?.hostPackageError ?? null,
        invalidated: ownerCacheState?.invalidated === true,
        reason: ownerCacheState?.reason ?? null,
        recordedThisRun: runtimeOwnerCount(),
      },
    },
    registrations: {
      sessionRegistryHook: null, preExecuteHook: null, preStepHook: null,
      metaListTool: null, metaInvokeTool: null, catalogSectionHook: null,
    },
    // ★ restrict 收窄的读数（本宿主真正干活的那条路）。
    //   restrictApplied = 成功收窄了几次；denyCount/keptCount = 最近一次的规模。
    restrictApplied: 0,
    // restrict 调用失败时的**错误原文**（不许静默）。
    restrictFailed: null,
    // 最近一次「没收成」的原因（narrow 关闭 / 无数据 / 作用域不对 …）。
    restrictSkipReason: null,
    denyCount: 0,
    keptCount: 0,
    // 最近一次成功收窄的详情：{ at, agentId, source, denyCount, keptCount }。
    lastRestrict: null,
    // 插件加载时 agents.list() 里有多少个会话。
    agentsSeen: 0,
    // 已经登记在册的会话数（**只做记账**；>0 说明「已经在跑的会话」也接进来了）。
    //   ★ 这个数**有写者**（installAgent）⇒ 是活读数，别删。
    agentsInstalled: 0,
    // 已经挂上「工具声明提供者」的会话数（官方入口，每轮组装按 scope 重算可见清单）。
    providerRegistered: 0,
    providerCalls: 0,
    lastProvider: null,
    // provider 没挂上时的原因（**不许静默**）：'systemPrompt unavailable' 等。
    providerSkipReason: null,
    // provider 内部抛错的原文。
    providerError: null,
    // ★ 能力目录段（挂在宿主**系统提示段**上，每轮渲染）的注册读数（task-111）。
    //   catalogRegistered = 段注册成功了几次；catalogSkipReason = 没挂上的原因。
    catalogRegistered: 0,
    catalogSkipReason: null,
    // 枚举「已经在跑的会话」失败时的原因原文（agents 服务是可选的）。
    agentsSkipReason: null,
    lastAssemble: null,
    // ★ 宿主侧设置路由的注册结果（task-59）——**宿主侧证据**（AGENTS.md §9）。
    //   用 getter：注册是**异步重试**的（webServer 可能晚几秒才就绪），
    //   快照会永远停在 false；getter 让 boot.json 每次写都拿到**当下**的真实值。
    //   routeRegistered=false 时页面会如实报错，不会假装保存。
    get settingsRoute() {
      return {
        registered: Boolean(settingsRoute?.registered),
        reason: settingsRoute?.reason ?? null,
        attempt: settingsRoute?.attempt ?? null,
        path: SETTINGS_ROUTE_PATH,
      };
    },
  };

  // reg：给一次注册包一层，记下成功/失败（错误**原文** + stack 前 600 字符），然后**原样抛出**。
  // 外层原来的 try/catch 继续吃 —— 行为一个字都不变，变的只是失败原因被记下来了。
  const reg = (key, fn) => {
    try {
      const out = fn();
      diagnose.registrations[key] = { ok: true, error: null };
      return out;
    } catch (error) {
      diagnose.registrations[key] = {
        ok: false,
        error: (error && error.message) ? String(error.message) : String(error),
        stack: (error && error.stack) ? String(error.stack).slice(0, 600) : null,
      };
      throw error;
    }
  };

  // 写 boot.json（开机记录）。注册全部跑完后会**再写一次**（覆盖），
  // 那时的 registrations 才是「注册后的真实结果」。
  const writeBoot = () => {
    try {
      writeJsonAtomic(path.join(dataDir, 'boot.json'), {
        at: new Date().toISOString(),
        version,
        enabled: normalized.enabled,
        narrow: normalized.narrow,
        dataDir,
        learnedReady: learned !== null,
        learnedAgeHours,
        // 统计取自哪儿：canonical（正式位置）/ legacy-*（旧位置保底）/ null（没有数据）。
        learnedSource,
        // ★ 运行时工具归属的读数（task-49）。
        //   「工具属于哪个包」现在靠扫启用中的插件源码算出来，不是手抄的表。
        //   这几行就是「机制到底算出什么」的现场证据。
        ownership: runtimeOwnership
          ? {
            ready: true,
            cacheHit: runtimeOwnership.cacheHit === true,
            durationMs: runtimeOwnership.durationMs ?? null,
            fingerprint: runtimeOwnership.fingerprint ?? null,
            cacheFile: runtimeOwnership.cacheFile ?? null,
            tools: runtimeOwnership.stats?.toolCount ?? 0,
            packages: runtimeOwnership.stats?.packageCount ?? 0,
            owners: runtimeOwnership.stats?.owners ?? 0,
            absent: runtimeOwnership.stats?.absent ?? 0,
            unknown: runtimeOwnership.stats?.unknown ?? 0,
          }
          : { ready: false, reason: '没算出来：已退回纯静态表' },
        diagnose,
      }, log);
    } catch {
      // 开机记录写不下去也不许影响插件加载。
    }
  };
  writeBoot();

  const runtime = {
    ctx,
    /** 没有 scope 时用的兜底会话状态（provider 在全局作用域被调用时）。 */
    fallbackScope: null,
    config: normalized,
    log,
    version,
    dataDir,
    learned,
    learnedSource,
    diagnose,
    /**
     * 已经登记在册的会话（一个会话只登记一次）。
     * ★ 只做记账（installAgent 去重 / uninstallAgent 删除）—— 没有任何决策用途；
     *   但它是 `diagnose.agentsInstalled` 去重的依据 ⇒ 不能删。
     */
    installedAgents: new WeakSet(),
    /** 已经 restrict 过的会话（restrict 求交集不可逆，重复调没有意义）。 */
    restrictedAgents: new WeakMap(),
    /** restrict 的 disposer（插件卸载时把限制撤掉）。 */
    restrictDisposers: [],
    /** 归属重算用：当前启用的插件名单（来自 installOwnerCache 那一次扫描）。 */
    ownerEnabledPlugins: (ownerCacheState && ownerCacheState.enabledPlugins) || new Set(),
    /** 归属上次按哪份工具表重算过（签名门控，表没变就不重算）。 */
    ownerLiveSig: null,
  };
  const disposers = [];
  const track = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer);
  };

  if (!normalized.enabled) {
    log.info('dsh-dynamic-tools: enabled=false —— 什么都不注册，工具列表原样下发。');
    return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
  }

  // ★★ 两个元工具（照抄 rpgeeganage/lazy-tool 的 search 模式）：上游工具一个都
  //   不下发，只留元工具。**dynamic_tools_invoke 是「藏起来还能用」的唯一通路** ——
  //   它按名字代理执行一个当前不在可见清单里的工具，被收起的工具因此**不需要
  //   回到列表里**也能用。这两个工具在 lib/policy.js 的保护名单里，永不收。
  try {
    track(reg('metaListTool', () => ctx.effect(() => ctx.tools.register(makeMetaListTool(ctx, runtime)), 'dsh-dynamic-tools: dynamic_tools_list')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_list 失败（已忽略）：${String(error)}`);
  }
  try {
    track(reg('metaInvokeTool', () => ctx.effect(() => ctx.tools.register(makeMetaInvokeTool(ctx, runtime)), 'dsh-dynamic-tools: dynamic_tools_invoke')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_invoke 失败（已忽略）：${String(error)}`);
  }

  // ① 收窄工具列表 —— ★ **最先注册**：provider 是收窄的真正入口，
  //    它必须排在任何可能抛错的补挂逻辑之前（上一版就是被 `ctx.agents` 抛错
  //    连带带坏的：真机读数 providerRegistered=0，收窄零生效）。
  //
  //   ★ provider 注册在**全局** systemPrompt 上：它每轮被调用一次，
  //     `context.scope` 就是那一轮所属的会话 → 一个注册覆盖所有会话
  //     （连我们没枚举到的长寿会话也覆盖得到）。
  //   ★ 取法：`ctx.get?.('systemPrompt')` —— `ctx.systemPrompt` 直接取在
  //     没写进 inject 时会抛（cordis 硬规矩），所以两路都走 try/catch。
  try {
    track(reg('providerHook', () => ctx.effect(() => {
      const systemPrompt = optionalService(ctx, 'systemPrompt');
      if (!systemPrompt || typeof systemPrompt.tools !== 'function') {
        // ★ 不许静默：取不到就把原因写进 boot.json 的 diagnose。
        runtime.diagnose.providerSkipReason = 'systemPrompt unavailable';
        runtime.log.warn('dsh-dynamic-tools: 取不到 systemPrompt 服务（工具声明提供者没挂上，收窄降级为不收窄）');
        return () => {};
      }
      const removeProvider = systemPrompt.tools(makeToolProvider(runtime));
      runtime.diagnose.providerRegistered += 1;
      runtime.diagnose.providerSkipReason = null;
      return removeProvider;
    }, 'dsh-dynamic-tools: tool schema provider')));
  } catch (error) {
    runtime.diagnose.providerSkipReason = `provider registration failed: ${String(error)}`;
    runtime.log.warn(`dsh-dynamic-tools: 注册工具声明提供者失败（已忽略）：${String(error)}`);
  }

  // ①-c 能力目录 —— 挂在宿主的**系统提示段**上（task-111）。
  //
  //   ★ 为什么必须挂系统提示段（这正是用户问的那件事）：
  //     宿主把对话压缩成八段式摘要（dsh-compaction / dsh-compaction-basic），
  //     摘要里**没有一段**保留「可用工具清单」⇒ 塞进**对话消息**的唤起
  //     被压缩一次就**永久消失**。系统提示段在对话之外，**不参与压缩**。
  //
  //   ★ 宿主接口（app.asar → dsh/node_modules/@deepseek-ai/dsh-system-prompt/src/index.ts）：
  //     · `section(section: PromptSection): () => void`（:485）
  //     · `PromptSection = { name, order, text: string | ((context) => string), interpolate?, complete? }`（:53-76）
  //     · `text` **可以是函数** ⇒ `assemble()` 每次都重新求值（:669）
  //     · `assemble()` 由 dsh-agent-loop **每一步**调用（dsh-agent-loop/lib/index.js:25455）
  //       ⇒ **每轮都在**，不是「只发一次」。
  //     · 宿主自己的用法照抄：dsh-persona / dsh-plan-mode / dsh-tool-agent-team 都走 `ctx.systemPrompt.section({...})`。
  //
  //   ★ order = 3200：排在宿主那批 tool:* 段（1000-3000）与 mcp: 段（3100）之后、
  //     tools:sdk（5000）之前；**不跟身份段（-1000）抢最前面**。
  //
  //   ★★ 硬红线：这一段只输出**文字清单**（名字 + 能力说明）。
  //     **工具本身永远不进上下文** —— 被收起的工具照旧不在模型的工具表里，
  //     要用只能靠 dynamic_tools_invoke 代理调用
  //     （用户原话：「我要的是不取回来直接去调用」）。
  try {
    track(reg('catalogSectionHook', () => ctx.effect(() => {
      // ★ 取法与上面 provider 一致：`ctx.get?.('systemPrompt')`（可选访问，取不到不抛）。
      const systemPrompt = optionalService(ctx, 'systemPrompt');
      if (!systemPrompt || typeof systemPrompt.section !== 'function') {
        // ★ 不许静默：取不到就把原因写进 boot.json 的 diagnose。
        runtime.diagnose.catalogSkipReason = 'systemPrompt unavailable';
        runtime.log.warn('dsh-dynamic-tools: 取不到 systemPrompt 服务（能力目录段没挂上；不影响收窄与其它功能）');
        return () => {};
      }
      const removeSection = systemPrompt.section({
        name: 'dynamic-tools:capability-catalog',
        order: CAPABILITY_CATALOG_ORDER,
        // ★ interpolate:false —— 宿主渲染时不会把这段当变量模板解析
        //   （未注册的 {{变量}} 会让整次组装抛错）；我们这段是纯文本。
        interpolate: false,
        text: (context) => {
          // ★ 每轮重新算一次「这个会话当前真的被收起了哪些工具」。
          //   context.agent 就是那一轮所属的会话（宿主 assembleContextFor：{ agent, scope: agent }）。
          try {
            const agent = context?.agent ?? context?.scope ?? null;
            const hidden = hiddenToolNamesForScope(agent);
            if (hidden.length === 0) return '';
            return buildCapabilityCatalog(hidden);
          } catch (error) {
            try {
              runtime.log.warn('dsh-dynamic-tools: 能力目录渲染失败（已忽略）：' + errorText(error));
            } catch { /* ignore */ }
            return '';
          }
        },
      });
      runtime.diagnose.catalogRegistered += 1;
      runtime.diagnose.catalogSkipReason = null;
      return removeSection;
    }, 'dsh-dynamic-tools: capability catalog section')));
  } catch (error) {
    runtime.diagnose.catalogSkipReason = `section registration failed: ${String(error)}`;
    runtime.log.warn(`dsh-dynamic-tools: 注册能力目录段失败（已忽略）：${String(error)}`);
  }

  // ② 会话登记：给新会话 / 已在跑的会话登记一下（只记账，不挂钩子）。
  //
  //   ★ 2026-12：组装那条路已**整条删掉** —— 宿主给的 assembly 不带
  //     tools 数组，每次都走降级分支原样返回，一个工具都没收过（真机读数：
  //     组装这条路的**历史**计数是几百，不是 0）。
  //     真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（见下面 ①-b）。
  //
  //   ★ 真机读数（上一版）：`ctx.agents` 未 inject 就访问 → 抛
  //     "cannot get property \"agents\" without inject" → 整个 effect 挂掉。
  //     现在：**① `ctx.get?.('agents')`（可选访问，取不到就跳过补挂）；
  //     ② 这一整段**独立包 try/catch** —— 补挂失败绝不许影响 provider 注册。
  try {
    // ★ 这个注册块现在**只做记账**：它挂的是 agent/created / agent/disposed 两个会话生命周期事件，
    //   **不再挂任何组装钩子** —— 所以注册键名里不再有「组装」（名字要跟事实一致）。
    track(reg('sessionRegistryHook', () => ctx.effect(() => {
      // ★ 2026-12：这里原来挂过**两个**组装钩子（全局 + 每会话），现在两个都没了
      //   —— 宿主给的 assembly 不带 tools 数组 ⇒ 那条路永远走降级分支，一个工具都没收过
      //   （真机读数：组装这条路的**历史**计数是几百，不是 0）。
      //   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（见下面 ①-b）。

      // ★ 补挂「已经在跑的会话」：agents 服务是**可选**的，取不到就跳过。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = `agents unavailable: ${String(error)}`;
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents service unavailable';
      } else {
        try {
          const live = agents.list();
          for (const agent of Array.isArray(live) ? live : []) {
            try {
              installAgent(runtime, agent);
            } catch (error) {
              runtime.log.warn(`dsh-dynamic-tools: 给已有会话补挂钩子失败（已忽略）：${String(error)}`);
            }
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = `agents.list() failed: ${String(error)}`;
          runtime.log.warn(`dsh-dynamic-tools: 枚举已有会话失败（已忽略）：${String(error)}`);
        }
      }

      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          installAgent(runtime, payload?.agent);
        } catch (error) {
          runtime.log.warn(`dsh-dynamic-tools: 给新会话挂钩子失败（已忽略）：${String(error)}`);
        }
      });
      const removeDisposed = ctx.on('agent/disposed', (payload) => {
        try {
          uninstallAgent(runtime, payload?.agent);
        } catch { /* ignore */ }
        // 会话没了，它的收窄记录也该清掉（限制本身随作用域层一起消失）。
        try {
          runtime.restrictedAgents.delete(payload?.agent);
        } catch { /* ignore */ }
      });
      return () => {
        try { removeCreated(); } catch { /* ignore */ }
        try { removeDisposed(); } catch { /* ignore */ }
      };
    }, 'dsh-dynamic-tools: session registry (bookkeeping only)')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂会话登记钩子失败（已忽略）：${String(error)}`);
  }

  // ①-b 会话级收窄 —— ★ **本宿主真正干活的那条路**。
  //
  //   真机读数钉死了这件事（2026-12-04 runtime.json）：组装那条路**每轮都在跑**
  //   （**历史**计数是几百，不是 0）但**一次都没收窄**（宿主给的 assembly 不带
  //   tools 数组），请求头里一个工具都没少。
  //   ⇒ 那条 assemble 路已**整条删掉**，本宿主只认下面这条 restrict。
  //
  //   改用宿主自己的做法（dsh-subagent/lib/index.js:395）：
  //   「childCtx.tools.restrict(composition.toolFilter)」——
  //   在**会话作用域**上一次性 deny 掉非常驻工具。
  //   作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
  //   （dsh-tools/lib/index.js:2802 + 3069），收窄后的清单自然就进去了。
  //
  //   ★ 时机很重要：必须**早于第一次组装**。所以：
  //     ① 新会话 → agent/created 事件（宿主创建会话时就派发）；
  //     ② 已在跑的会话 → agents.list() 逐个补；
  //     ③ 兜底 → agent/pre-step（每步都带 agent；漏掉的会话从第二步起生效）。
  try {
    track(reg('restrictHook', () => ctx.effect(() => {
      // 新会话：创建时就收窄。
      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          applyRestrict(runtime, payload?.agent, 'agent/created');
        } catch (error) {
          runtime.log.warn('dsh-dynamic-tools: 给新会话收窄失败（已忽略）：' + String(error));
        }
      });
      // 已经在跑的会话：逐个补上。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = 'agents 读取失败：' + String(error);
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents 服务不可用';
      } else {
        try {
          const live = agents.list();
          const list = Array.isArray(live) ? live : [];
          runtime.diagnose.agentsSeen = list.length;
          for (const agent of list) {
            try {
              applyRestrict(runtime, agent, 'agents.list()');
            } catch (error) {
              runtime.log.warn('dsh-dynamic-tools: 给已有会话收窄失败（已忽略）：' + String(error));
            }
          }
          if (list.length === 0) {
            // ★ 不许静默：列表为空本身就是一个**读数**
            //   （说明插件加载时还没有会话；新会话靠 agent/created 事件）。
            runtime.diagnose.agentsSkipReason =
              'agents.list() 返回 0 个会话（插件加载时还没有会话；新会话靠 agent/created 事件）';
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = 'agents.list() 失败：' + String(error);
          runtime.log.warn('dsh-dynamic-tools: 枚举已有会话失败（已忽略）：' + String(error));
        }
      }
      return () => {
        try { removeCreated(); } catch { /* ignore */ }
        for (const dispose of runtime.restrictDisposers.splice(0)) {
          try { dispose(); } catch { /* ignore */ }
        }
      };
    }, 'dsh-dynamic-tools: restrict tools per agent scope')));
  } catch (error) {
    runtime.log.warn('dsh-dynamic-tools: 挂 restrict 收窄失败（已忽略）：' + String(error));
  }

  // ② 观察工具调用 —— 只观察，永远 return next()。
  try {
    track(reg('preExecuteHook', () => ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const toolName = typeof exec?.name === 'string' ? exec.name.trim() : '';
        if (toolName) {
          const state = stateOf(exec?.agent);
          // ★ 主代理偏只读：edit / write 对主代理已收起。直接调用时**照实说明**它被收起了、
          //   并给出两条改进路径（派子代理 / 走代理调用），而不是静默失败或悄悄放出来。
          //   ★ 仍然**放行**（return next()）：这一层没有拒绝权，而且「工具不存在」是宿主在
          //     组装阶段就挡掉的，走到这里说明它其实还看得见——那就让它成功，只是提示一次。
          // ★ 只在**主代理**身上提示：子代理的 edit / write 是**保留**的，
          //   给它一句「已收起、优先派子代理去做」会直接误导它（它自己就是子代理）。
          const mainHidden = isMainAgent(exec?.agent)
            && mainAgentHiddenToolNames(runtime).includes(toolName);
          if (mainHidden && !state.activated.has(toolName)) {
            state.pendingHints.push(hiddenToolHint(toolName));
          }
          // ★ 安全底线：模型凭记忆调了一个当前被收起的工具 —— 把它放出来（并记住它），
          //   绝不允许因为「工具被收起来了」而拒绝这次调用。
          //   ★ 同时给一句提示（走 pre-step 注入通道，下一轮模型看得见）：
          //   「直接调用了一个被收起的工具」这件事本身值得告诉模型一次。
          if (state.hiddenNames.has(toolName)) {
            state.activated.add(toolName);
            state.pendingHints.push(`提示（不拦）：「${toolName}」刚才被直接调用，已放出来（此后本会话一直可见）；下次可以先用 dynamic_tools_list 看清单。`);
          }
        }
      } catch (error) {
        log.warn(`dsh-dynamic-tools: 观察工具调用失败（已忽略）：${String(error)}`);
      }
      // ★ 永远放行：这一层没有拒绝权。
      return next();
    }), 'dsh-dynamic-tools: observe tool calls')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 tools/pre-execute 失败（已忽略）：${String(error)}`);
  }

  // ③ pre-step —— 补一次收窄（applyRestrict）+ 注入一次性唤起。
  //    必须 spread 原 decision，注入消息必须带 id。
  try {
    track(reg('preStepHook', () => ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      // ★ 兜底：漏掉 agent/created 的会话，在这里补一次收窄。
      //   pre-step 每步都带 agent；补上的收窄从**下一步**的组装起生效
      //   （本宿主 assemble 在 pre-step 之前跑：dsh-agent-loop/lib/index.js:907 → :909）。
      try {
        applyRestrict(runtime, payload?.agent, 'agent/pre-step');
      } catch (error) {
        runtime.log.warn('dsh-dynamic-tools: pre-step 补收窄失败（已忽略）：' + String(error));
      }
      const decision = await next();
      try {
        if (!decision || typeof decision !== 'object') return decision;
        if (decision.kind === 'reject') return decision;
        const messages = decision.messages;
        // messages 不是数组时原样返回（fail-open）。
        if (!Array.isArray(messages)) return decision;

        const state = stateOf(payload?.agent);
        const injected = [];

        // 一次性唤起（dynamic_tools_list / dynamic_tools_invoke）。
        while (state.pendingHints.length > 0) {
          const hint = state.pendingHints.shift();
          if (typeof hint === 'string' && hint.trim()) injected.push(makeInjectedMessage(hint));
        }

        if (injected.length === 0) return decision;
        // ★ 必须 spread 原 decision：只回 { messages } 会把一轮拆成多轮。
        return { ...decision, messages: [...messages, ...injected] };
      } catch (error) {
        log.warn(`dsh-dynamic-tools: 注入提示失败（已放行原 decision）：${String(error)}`);
        return decision;
      }
    }), 'dsh-dynamic-tools: pre-step')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 agent/pre-step 失败（已忽略）：${String(error)}`);
  }

  // ★ 注册全部跑完后**再写一次** boot.json：这一次里的 diagnose.registrations
  // 才是「注册后的真实结果」（成功是 ok:true，失败带错误原文 + stack 前 600 字符）。
  writeBoot();

  // ★★ 再排一个**延后**的补写：cordis 的 ctx.effect 回调可能在 apply() 之后才跑，
  //   那时上面那次 writeBoot 记的还是「还没注册」的快照 —— 读数会骗人
  //   （曾经就骗过一次：registrations 里少了一项，看不出是没注册还是没跑）。
  //   setTimeout(0) 排在所有 effect 回调之后，届时 diagnose 里的真实结果才写进盘。
  setTimeout(() => {
    try { writeBoot(); } catch { /* 写不下去也不许影响插件 */ }
  }, 0);

  return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
}

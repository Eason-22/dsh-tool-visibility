/**
 * lib/diagnostics.js —— 诊断字段契约（**单一来源**）
 *
 * ★ 这个模块存在的唯一理由：**诊断字段不许各写各的**。
 *   生产端（lib/index.js）往 diagnose 里写什么、读取端（scripts/ 下的自检、
 *   别的模块）读什么，都以**本文件这一份定义**为准：
 *   生产端 import 它（写完对账），校验脚本 import 它（读的时候对账）。
 *   ⇒ 脚本里**不再另抄一份键名清单**（抄一份 = 两份真相 = 迟早对不上）。
 *
 * ★ 为什么「诊断字段」值得单独立一份契约（2026-12-13 真机事故）：
 *   `ownership.ownerCache.hostPackages` 这个读数**永远是 0** ——
 *   代码读的是 `ownerCacheState.hostPackages`，而 loadOwnerCache() **根本不返回这个字段**
 *   （它只返回 fingerprint）⇒ `?? 0` 恒为 0 ⇒ 一条**读错对象的死读数**。
 *   害得人以为「宿主包扫描在 app.asar 上失败」——**那是误判**（真机核对：扫描成功，38 个包）。
 *   ⇒ 死读数必须**在测试期就被挡住**，而挡它的前提是：**知道每个字段该从哪儿来**。
 *     这就是 `source` 字段的用途（见下）。
 *
 * ★ 契约的三条硬规矩（**由 scripts/verify-diagnostics-contract.mjs 逐条核对**）：
 *   ① **写的键**与**读的键**都必须在这份契约里 —— 契约外 ⇒ 判红。
 *   ② **读一个不存在的键**不许静默默认（`?? 0` 这类把「缺失」变成「0」的写法）——
 *      缺失必须**原样**参与判断（`undefined` 参与比较就是 false ⇒ 读出来就知道是缺失）。
 *   ③ 声明了 `source` 的字段，读的时候**必须经过声明的那一段** ——
 *      读错对象（死读数）当场判红。
 *
 * ★ 契约里**不许**出现本机路径 / 本机 profile 名 / 固定条数 ——
 *   这个插件要发市场，别人装上必须照样成立（契约只描述**字段的形状与来源**，
 *   来源文件写的是**插件数据目录下的相对文件名**）。
 *
 * @module dsh-tool-visibility/lib/diagnostics
 */

/**
 * 诊断字段契约。
 *
 * 字段说明：
 *   · kind    —— 这个键的值是什么形状（string / number / boolean / array / object / null）
 *   · desc    —— 这个键记的是什么（**一句话**，排障时靠它）
 *   · optional—— true = **不一定每次都出现**（条件触发的读数；没触发时快照里就没有它）
 *   · fields  —— 对象型键的下一层字段（同样递归）
 *   · source  —— 这个键的**来源**：从哪个数据源的哪一段取来的
 *                （只有「读错对象就会变成死读数」的字段才声明；见下面 source 那段注释）
 *
 * ★ source 的形状：
 *   { file, section, field, expect }
 *     · file    —— 插件数据目录下的**相对文件名**（不是绝对路径）
 *     · section —— 从这份文件的哪一段取（'top' = 顶层；其余是顶层对象里的那一段）
 *     · field   —— 那一段里的哪个字段
 *     · expect  —— 'length' = 取数组长度；'value' = 取值本身
 *   ★ 为什么「来源」要写进契约：读点只说「读 hostPackages」时，
 *     没人看得出它读的是**哪个对象的** hostPackages —— 死读数就是这么来的。
 *     声明了来源，校验脚本才能核对「代码读的那一段 == 契约声明的那一段」。
 */
/**
 * 两张快照（**诊断不是只有一份**）。
 *
 * ★ 2026-12-13（t23）真机教训：boot.json 的 diagnoseContract 报
 *   missing: ["protectedPackages","protectBreakdown"] —— 这两个键**只写进 runtime 快照**
 *   （收窄那一步才产生），开机那一刻压根不存在。契约把「runtime 才有的键」
 *   当成「boot 也必须有」⇒ 契约口径错 ⇒ 假红。
 *   ⇒ 每个键声明它出现在**哪张快照**里：
 *     · 不写 snapshot   = 两张都有（开机字面量里就写了）；
 *     · snapshot: 'runtime' = **只有 runtime 快照有**（开机那一刻还没有）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * 「字节身份」覆盖哪些文件 —— **唯一清单**（改这里就两边一起变）。
 *
 * ★★ 2026-12-13（t44）为什么需要它：
 *   profile 用 `link:` 指向插件源码，但**模块是进程启动时加载的** ⇒ 改完源码后
 *   宿主仍然跑旧模块。「改了代码 → 真机复测」天然会拿**旧字节**当新字节验收，
 *   而两边都不报错（t41 复审就是这样发现 R41-2 的：宿主 08:11:46Z 加载、t40 提交 09:29Z，
 *   真机读数全来自旧字节）。
 *   ⇒ 插件在加载那一刻**自己读自己的源文件**算一个指纹落进 boot.json / runtime.json；
 *     真机验收脚本先比「磁盘当前指纹」与「落盘指纹」，不等就直接判红。
 *
 * ★ 为什么包含 package.json：版本号变了但源码没变，也属于「跑的不是这一份」。
 *
 * ★★★ 2026-12-14（t65，verifier 在 t64 里抓到的机制缺口）：
 *   **这份清单以前只列了 5 个文件，漏掉了设置页源码 `lib/settings-page.js`。**
 *   后果是真实发生过的：t65 改的全是设置页，提交前进了、**插件指纹却一点没变**
 *   （还是 f04f751c…）⇒ `verify-source-identity` 发现不了「宿主在跑旧页面」，
 *   只能靠 build --check 与行为证据补位。
 *   ⇒ 现在的规则是：**`lib/` 下所有手写源码都在覆盖集里**，不再挑着列。
 *     「挑着列」这个做法本身就是洞 —— 下次加一个新模块，又会漏。
 *
 * ★ 为什么**不**把 `lib/client.js` 算进来（它是生成物）：
 *   ① 它由 scripts/build-settings-client.mjs 从 lib/packages.js + lib/settings-page.js
 *      生成，且**被 .gitignore 排除**（发布时才构建）。
 *   ② 拿产物做指纹 ⇒ 换一台机器 / 干净 checkout / 忘了构建时，这个文件根本不存在，
 *      指纹会退化成 `unreadable:...` ⇒ 与任何一次正常读数都不等 ⇒ **天天误判成不一致**。
 *   ③ 而且产物与源码是**一一对应**的（产物变了必然源码先变）⇒ 覆盖源码已经足够，
 *      覆盖产物只会多一层环境依赖，不会多发现一件事。
 *   ★ 产物「有没有过期」是**另一件事**，由 lib/artifact-freshness.js 与
 *     `node scripts/build-settings-client.mjs --check` 负责，不混进字节身份。
 *
 * ★ 这份清单是**唯一来源**：scripts/verify-source-identity.mjs 直接 import 它，
 *   脚本里**不许**再抄一份（以前 mutate() 里抄过一份，已删 —— 见 t65）。
 */
export const SOURCE_IDENTITY_FILES = Object.freeze([
  'package.json',
  // ★ 手写源码（`lib/` 下除生成物以外的全部）。新增模块 ⇒ **加进这一份**，别处不用改。
  'lib/artifact-freshness.js',
  'lib/diagnostics.js',
  'lib/host-tools.js',
  'lib/index.js',
  'lib/official-bundles.js',
  'lib/packages.js',
  'lib/policy.js',
  'lib/settings-page.js',
  'lib/settings-route.js',
  'lib/tool-ownership.js',
  'lib/tool-scan.js',
  'lib/tool-usage-stats.js',
]);

/**
 * 算「当前这份源码」的字节身份。
 *
 * ★ 三点口径（真机验收靠它，不许自作聪明）：
 *   ① **插件自己算**：读自身文件，不依赖谁先写一份；否则「改了文件但宿主已重启」
 *      这种事会被一个过期的外部文件糊过去。
 *   ② **确定性**：文件清单固定、按清单顺序拼接 ⇒ 同一份字节永远同一个值（可两次对比）。
 *   ③ **不许静默**：某个文件读不到 ⇒ 把 unreadable:<原因> 写进这一项，
 *      整个指纹照样算出来（≠ 任何一次正常读数 ⇒ 会被判成「不一致」而红）。
 *
 * @param {string} pluginRoot 插件根目录（含 package.json 与 lib/）
 * @returns {string} 形如 `sha256:<64 位十六进制>`
 */
export function computeSourceFingerprint(pluginRoot) {
  const parts = [];
  for (const rel of SOURCE_IDENTITY_FILES) {
    let digest;
    try {
      digest = createHash('sha256').update(fs.readFileSync(path.join(pluginRoot, rel))).digest('hex');
    } catch (error) {
      digest = 'unreadable:' + String((error && error.code) || (error && error.message) || 'unknown');
    }
    parts.push(rel + ':' + digest);
  }
  return 'sha256:' + createHash('sha256').update(parts.join('\n')).digest('hex');
}

export const SNAPSHOT = Object.freeze({
  /** 开机写的那一份（boot.json）——只有字面量里那几个键。 */
  BOOT: 'boot',
  /** 每轮重写的那一份（runtime.json）——字面量 + 运行期陆续写进去的键。 */
  RUNTIME: 'runtime',
});

export const DIAGNOSTIC_CONTRACT = {
  // —— 宿主 API 的形状（开机自检：宿主给的是不是一个能用的接口）——
  typeofEffect: { kind: 'string', desc: 'ctx.effect 的类型（宿主注册接口在不在）' },
  typeofOn: { kind: 'string', desc: 'ctx.on 的类型（事件订阅接口在不在）' },
  typeofTools: { kind: 'string', desc: 'ctx.tools 的类型（工具注册面在不在）' },
  typeofRegister: { kind: 'string', desc: 'ctx.tools.register 的类型' },
  typeofLogger: { kind: 'string', desc: 'ctx.logger 的类型' },
  ctxKeys: { kind: 'array', desc: 'ctx 上看得见的键（前 40 个）' },

  // —— 工具归属（谁属于哪个包）——
  ownership: {
    kind: 'object',
    desc: '工具归属的读数',
    fields: {
      ready: { kind: 'boolean', desc: '归属算出来了没' },
      tools: { kind: 'number', desc: '算出归属的工具数' },
      packages: { kind: 'number', desc: '算出归属的包数' },
      hostPackages: { kind: 'number', desc: '宿主自带（app.asar 里）的包个数' },
      hostPackageError: { kind: 'string|null', desc: '宿主包定位的完整报告（null = 没出错）' },
      ownerCache: {
        kind: 'object',
        desc: '归属缓存（tool-owner-cache.json）这一轮的读数',
        fields: {
          file: { kind: 'string|null', desc: '缓存文件在哪' },
          generatedAt: { kind: 'string|null', desc: '缓存文件的生成时刻' },
          covered: { kind: 'number', desc: '缓存覆盖了多少工具' },
          dropped: { kind: 'number', desc: '缓存里被丢掉的条目数' },
          unverified: { kind: 'number', desc: '没法核对的条目数' },
          ownTools: { kind: 'number', desc: '缓存里属于本插件的工具数' },
          ownToolsAvailable: { kind: 'boolean', desc: 'ownTools 这个数有没有' },
          watchPresent: { kind: 'boolean', desc: '宿主有没有给工具清单' },
          watchTools: { kind: 'number', desc: '宿主给的清单里有多少工具' },
          ownWatch: { kind: 'object|null', desc: '本插件自己那份工具清单的读数' },
          hostTableAvailable: { kind: 'boolean', desc: '宿主工具表能不能拿到' },
          hostPackagesKnown: { kind: 'boolean', desc: '宿主包名单是不是完整的' },
          // ★★★ 本仓唯一声明了 source 的字段 —— **死读数那一条**（见文件头）：
          //   宿主包个数 = 归属缓存文件 **fingerprint 段**里 hostPackages 数组的长度。
          //   以前读的是 ownerCacheState 的顶层 hostPackages —— 那个字段**不存在**
          //   （loadOwnerCache 只返回 fingerprint）⇒ `?? 0` 恒 0 ⇒ 死读数。
          hostPackages: {
            kind: 'number',
            desc: '宿主自带包个数（**来源：归属缓存文件的 fingerprint 段**）',
            source: {
              file: 'tool-owner-cache.json',
              section: 'fingerprint',
              field: 'hostPackages',
              expect: 'length',
            },
          },
          hostPackageError: { kind: 'string|null', desc: '宿主包定位的报告（缓存这一侧）' },
          invalidated: { kind: 'boolean', desc: '缓存是不是作废了' },
          reason: { kind: 'string|null', desc: '作废/跳过的原因' },
          recordedThisRun: { kind: 'number', desc: '这一轮记进去的条目数' },
        },
      },
    },
  },

  // —— 注册结果（六个注册点各自成功没）——
  registrations: {
    kind: 'object',
    desc: '各个注册点的结果',
    fields: {
      sessionRegistryHook: { kind: 'object|null', desc: '会话注册钩子' },
      preExecuteHook: { kind: 'object|null', desc: '执行前钩子' },
      preStepHook: { kind: 'object|null', desc: '每步钩子' },
      metaListTool: { kind: 'object|null', desc: '元工具（列清单）' },
      metaInvokeTool: { kind: 'object|null', desc: '元工具（代调）' },
      catalogSectionHook: { kind: 'object|null', desc: '能力目录段' },
      providerHook: { kind: 'object|null', optional: true, desc: '工具声明提供者' },
      restrictHook: { kind: 'object|null', optional: true, desc: '收窄钩子' },
    },
  },

  // —— 宿主线（这一台机器走的是哪条接口形状）——
  hostLine: { kind: 'string', desc: "宿主线：'registry'（0.3.x 注册表）/ 'view'（0.2.x 老宿主）/ 'none'（没有工具表接口）" },

  // —— 字节身份（t44）：**这一台宿主跑的到底是哪一份字节** ——
  //   ★ 三个键两张快照都有（开机字面量里就写了）⇒ 不标 snapshot。
  //   ★ 为什么必须有：改了源码但宿主没重启时，真机读数来自**旧模块**；
  //     没有这三个键，验收方没有任何办法发现自己验的是旧字节。
  sourceFingerprint: { kind: 'string', desc: '插件加载时自己算的字节身份（sha256，覆盖 package.json 与 lib/ 关键文件）' },
  loadedAt: { kind: 'string', desc: '插件加载时刻（ISO 时间；重启后才会变）' },
  instanceId: { kind: 'string', desc: '本插件实例标识（pid@启动时刻#序号），与设置/统计路由诊断同一份' },

  // —— 收窄（restrict）这条路的读数 ——
  restrictApplied: { kind: 'number', desc: '成功收窄了几次' },
  restrictFailed: { kind: 'string|null', desc: '收窄失败时的错误原文' },
  restrictSkipReason: { kind: 'string|null', desc: '最近一次没收成的原因' },
  denyCount: { kind: 'number', desc: '最近一次收掉了几个工具' },
  keptCount: { kind: 'number', desc: '最近一次留下了几个工具' },
  lastRestrict: {
    kind: 'object|null',
    desc: '最近一次成功收窄的详情',
    fields: {
      at: { kind: 'string', desc: '收窄时刻' },
      agentId: { kind: 'string|null', desc: '收窄落在哪个会话' },
      source: { kind: 'string', desc: '从哪个入口触发的' },
      total: { kind: 'number', desc: '工具总数' },
      denyCount: { kind: 'number', desc: '收掉了几个' },
      keptCount: { kind: 'number', desc: '留下了几个' },
      counts: { kind: 'object|null', desc: '同一套数字的明细' },
    },
  },
  restrictRebuilt: { kind: 'number', desc: '重建收窄状态了几次（累加器：初值在字面量里）' },
  restrictRejectedNames: { kind: 'array', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '宿主拒收的工具名（只有收窄那一步才会写）' },

  // —— 会话（agents）这条路的读数 ——
  agentsSeen: { kind: 'number', desc: '开机时 agents.list() 看见几个会话' },
  agentsInstalled: { kind: 'number', desc: '已经登记在册（接上收窄）的会话数' },
  agentsSkipReason: { kind: 'string|null', desc: '枚举会话失败时的原因原文' },

  // —— 工具声明提供者（provider）这条路的读数 ——
  providerRegistered: { kind: 'number', desc: '挂上提供者的会话数' },
  providerCalls: { kind: 'number', desc: '提供者被调用了几次' },
  lastProvider: {
    kind: 'object|null',
    desc: '最近一次提供者算出来的可见集',
    fields: {
      at: { kind: 'string', desc: '计算时刻' },
      scope: { kind: 'string|null', desc: '算的是哪个会话' },
      total: { kind: 'number', desc: '工具总数' },
      visible: { kind: 'number', desc: '看得见的工具数' },
      hidden: { kind: 'number', desc: '看不见的工具数' },
      protectedKept: { kind: 'number', desc: '收不掉而留下的工具数' },
      protectedNames: { kind: 'array', desc: '收不掉而留下的工具名' },
      mechanism: { kind: 'string', desc: '用哪种机制收窄的' },
    },
  },
  providerSkipReason: { kind: 'string|null', desc: '提供者没挂上的原因' },
  providerError: { kind: 'string|null', desc: '提供者内部抛错的原文' },

  // —— 能力目录段（挂在系统提示段上）——
  catalogRegistered: { kind: 'number', desc: '段注册成功了几次' },
  catalogSkipReason: { kind: 'string|null', desc: '段没挂上的原因' },

  // —— 宿主侧的路由 ——
  settingsRoute: {
    kind: 'object',
    desc: '设置页这条路由的注册结果',
    fields: {
      registered: { kind: 'boolean', desc: '路由挂上了没' },
      reason: { kind: 'string|null', desc: '没挂上的原因' },
      attempt: { kind: 'number|null', desc: '第几次尝试' },
      path: { kind: 'string', desc: '路由路径' },
    },
  },
  statsRoute: {
    kind: 'object',
    desc: '统计页这条路由的注册结果',
    fields: {
      registered: { kind: 'boolean', desc: '路由挂上了没' },
      reason: { kind: 'string|null', desc: '没挂上的原因' },
      attempt: { kind: 'number|null', desc: '第几次尝试' },
      path: { kind: 'string', desc: '路由路径' },
    },
  },
  toolUsageStats: {
    kind: 'object',
    desc: '按天统计的定时器状态',
    fields: {
      started: { kind: 'boolean', desc: '定时器起来没' },
      reason: { kind: 'string|null', desc: '没起来的原因' },
      file: { kind: 'string|null', desc: '统计快照落盘在哪' },
    },
  },

  // —— 归属刷新（owner）这条路的读数 ——
  ownerProbe: { kind: 'object|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '最近一次归属探测' },
  ownerRebuilt: { kind: 'number', desc: '归属重建了几次（累加器：初值在字面量里）' },
  ownerSkip: { kind: 'string|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '归属这次为什么没重算' },
  lastOwnerRebuild: { kind: 'object|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '最近一次归属重建的详情' },

  // —— 保护集合 ——
  protectedPackages: { kind: 'array', snapshot: SNAPSHOT.RUNTIME, desc: '按包统计的保护工具数（收窄那一步才写）' },
  protectExpandErrors: { kind: 'array', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '保护集合展开时的错误' },
  protectBreakdown: {
    snapshot: SNAPSHOT.RUNTIME,
    kind: 'object|null',
    desc: '收窄那一次的集合明细（排障主力）',
    fields: {
      at: { kind: 'string', desc: '这一次收窄的时刻' },
      agentId: { kind: 'string|null', desc: '收窄落在哪个会话' },
      total: { kind: 'number', desc: '工具总数' },
      residentFailOpen: { kind: 'boolean', desc: '这一轮是不是归属不可用而放行全部' },
      protectedCount: { kind: 'number', desc: '结构上收不掉的工具数' },
      protected: { kind: 'array', desc: '结构上收不掉的工具名' },
      lockedCount: { kind: 'number', desc: '锁名单里的工具数' },
      locked: { kind: 'array', desc: '锁名单里的工具名' },
      visibleCount: { kind: 'number', desc: '看得见的工具数' },
      counts: { kind: 'object|null', desc: '同一套数字的明细' },
      // ★★ 2026-12-13（t28）：「宿主不让收」的**逐名名单**（以前只有计数）。
      //   · 与 counts.unrestrictable **同源**（同一个 Set 对象）⇒ 长度必然相等
      //     （scripts/verify-diagnostics-contract.mjs 断言这一条）。
      //   · 设置页那份「不可取消」名单就是它 ⇒ 页面与判定层**同数同名单**
      //     （页面自己相减那份实现已删干净 —— 那是误标的根因）。
      //   · 它在 protectBreakdown 下面（不是顶层键）⇒ 父键已是 snapshot:RUNTIME，
      //     **boot 快照不需要它**（开机那一刻还没有收窄）。
      unrestrictableCount: { kind: 'number', desc: '宿主不让收的工具数（与 counts.unrestrictable 同一个数）' },
      unrestrictableNames: { kind: 'array', desc: '宿主不让收的工具名（逐名；判定层那一份）' },
      visible: { kind: 'array', desc: '看得见的工具名（**收窄指纹**）' },
      collectibleCount: { kind: 'number', desc: '待收起的工具数' },
      collectible: { kind: 'array', desc: '待收起的工具名（**收窄指纹**）' },
      protectedPackages: { kind: 'array', desc: '按包统计的保护工具数' },
    },
  },

  // —— 元工具代调（invoke）这条路的读数 ——
  invokeCalls: { kind: 'number', desc: '代调被请求了几次' },
  invokeOk: { kind: 'number', desc: '代调成功了几次' },
  invokeAttemptSeq: { kind: 'number', desc: '代调尝试的序号' },
  lastInvoke: { kind: 'object|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '最近一次代调的详情' },
  lastInvokeLift: { kind: 'object|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '最近一次「解封窗口」的详情' },
  lastInvokeLiftApply: { kind: 'array', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '解封窗口的应用记录' },
  lastInvokeAttempt: { kind: 'array', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '代调尝试的记录' },
  // ★★ 2026-12-13（t31，P0 代理通道）：宿主重启后会把**整条调用记录**当入参递进来，
  //   元工具 execute 会解一层信封（外层工具名 + 内层 tool/arguments）。这两个字段记的就是
  //   「解了几次、最近一次解的是什么」—— 排障时一眼看出「这次调用是不是被包过一层」。
  //   ★ 只在解信封那一刻写 ⇒ 属**运行期**键（boot 快照不含），故标 snapshot: RUNTIME。
  invokeEnvelopeUnwrapped: { kind: 'number', snapshot: SNAPSHOT.RUNTIME, desc: '入参被多包一层、已解开过几次' },
  lastInvokeEnvelope: { kind: 'object|null', optional: true, snapshot: SNAPSHOT.RUNTIME, desc: '最近一次解信封的详情（外层/内层工具名 + depth=**实剥层数**（1=剥了一层；0=一层都没剥成）+ stoppedAt=为什么停：空串=剥到真目标 / no-arguments=自指且无参 / no-progress=剥了没进展 / depth-limit=满 3 层仍在代理名 / not-object / no-tool）。★ depth 跨端会不同（桌面 2 / web 1）：宿主递进来的嵌套层数本来就不同，不是 bug；同一层数下两端必须一致' },
};

/**
 * 契约的判定规则（**规则也在生产端这一份**）。
 *
 * ★ 为什么规则不写在脚本里：脚本是**执行者**，规则是**判据** ——
 *   判据换地方 = 两份真相。生产端（lib/diagnostics.js）声明规则，
 *   脚本 import 它来执行 ⇒ 规则改了只有一处要改。
 */
export const DIAGNOSTIC_RULES = {
  /**
   * 读取端在哪儿（**运行时发现**，不许写死文件清单）。
   * ★ 只给**目录**与**后缀**，具体文件由脚本在运行时扫出来 ——
   *   写死清单 = 明天新增一个文件就被漏掉。
   */
  readers: {
    dirs: ['lib', 'scripts'],
    extensions: ['.js', '.mjs', '.cjs'],
    skipDirs: ['node_modules', '.git', '.agents', 'dist', 'build', 'coverage'],
  },
  /**
   * 「静默默认」的形状：把「缺失」变成一个**编造出来的值**。
   * ★ `?? null` / `?? undefined` **不算**静默默认 ——
   *   那两个就是「缺失的原样」，正是规矩要的东西。
   *
   * ★ 适用范围：**生产端**（lib/）。
   *   自检脚本（scripts/）不在这条里，但**不是不管**：
   *     · 它们读的键**同样必须在契约里**（那条规矩对所有读取端一视同仁）；
   *     · 它们的取值取舍**不判红**，理由：自检脚本是测试工具，它把读数拿去做数值比较
   *       （`diag.denyCount ?? 0 > 0`），而**原始读数照样打印在证据行里**
   *       （证据行写的是 `denyCount=${diag.denyCount}`）⇒ 缺不缺一眼看得出来，
   *       没有被静默掉。生产代码没有这个「证据行」，所以生产端必须显式。
   */
  silentDefaults: {
    forbidden: ['?? 0', '|| 0', "?? ''", '?? []', '?? {}', '|| false'],
    scope: {
      dirs: ['lib'],
      reason: '生产端没有「证据行」可以把原始读数打出来 ⇒ 缺失必须原样参与判断；自检脚本的原始读数会打印在证据行里，故不判红（读的键仍必须在契约里）',
    },
    note: '缺失必须原样参与判断（undefined 参与比较就是 false ⇒ 读出来就知道缺了）',
  },
  /**
   * 诊断对象的别名怎么找（**运行时发现**，不写死变量名）。
   * ★ 生产代码里 diagnose 有好几种叫法：`runtime.diagnose`、`const d = runtime.diagnose`、
   *   `const d0 = runtime.diagnose`…… 写死名字 = 换个写法就漏掉了。
   */
  aliasDiscovery: {
    from: 'runtime.diagnose',
    note: '凡是「从 runtime.diagnose 取出来」的变量都算别名（连同 runtime.diagnose 本身）',
  },
  /**
   * 生产端在哪找（**运行时发现**）：谁写出 `const diagnose = {`，谁就是生产端。
   */
  producerDiscovery: {
    // ★ 标记**拆开拼**：这份规则文件自己的注释里也写着这句话 ——
    //   原样写出来的话，生产端的发现会先命中这份规则文件（它排在 lib/index.js 前面）。
    marker: 'const diagnose = ' + '{',
    note: '生产端文件 = 含有这个标记的那个文件（不写死文件名）；标记只在**代码**里认（注释不算）',
  },
};

/**
 * 把契约展开成**点号路径**（'ownership.ownerCache.hostPackages'）。
 *
 * ★ 返回的是**路径 + 声明**，不是光路径 —— 校验脚本要拿到每条路径的
 *   kind / optional / source，路径本身不够用。
 *
 * @param {object} [contract]
 * @returns {Array<{path: string, spec: object}>}
 */
export function contractPaths(contract = DIAGNOSTIC_CONTRACT) {
  const out = [];
  const walk = (node, prefix) => {
    for (const [key, spec] of Object.entries(node ?? {})) {
      const p = prefix ? `${prefix}.${key}` : key;
      out.push({ path: p, spec });
      if (spec && spec.kind === 'object' && spec.fields) walk(spec.fields, p);
    }
  };
  walk(contract, '');
  return out;
}

/**
 * 按**快照口径**给出契约路径：这张快照**该有**哪些键。
 *
 * ★ boot 快照只要求「不是 runtime-only」的那些；runtime 快照要求全部。
 *   （可选键照旧由 `optional` 管，与快照无关。）
 *
 * @param {'boot'|'runtime'} snapshot
 * @param {object} [contract]
 * @returns {Array<{path: string, spec: object}>}
 */
export function contractPathsForSnapshot(snapshot, contract = DIAGNOSTIC_CONTRACT) {
  const wantRuntime = snapshot !== SNAPSHOT.BOOT;
  return contractPaths(contract).filter((entry) => {
    if (wantRuntime) return true;
    // boot：只保留「两张都有」的键（顶层声明了 snapshot:'runtime' 的整棵子树都不要求）。
    const top = entry.path.split('.')[0];
    const topSpec = contract[top];
    return !(topSpec && topSpec.snapshot === SNAPSHOT.RUNTIME);
  });
}

/**
 * 契约里所有**叶子字段名**（'hostPackages' 这种，不带路径）。
 *
 * ★ 用途：查「代码里读了这个名字的字段」时用 ——
 *   死读数就是「读了同名但不是同一个来源的字段」。
 *
 * @param {object} [contract]
 * @returns {string[]}
 */
export function contractLeafNames(contract = DIAGNOSTIC_CONTRACT) {
  return contractPaths(contract).map((entry) => entry.path.split('.').pop());
}

/**
 * 生产端对账：**活的 diagnose 对象**与契约是不是一致。
 *
 * ★ 为什么生产端自己要查一遍：契约是「声明」，声明跟实际写出来的东西对不上时，
 *   必须在**开机那一刻**就有人知道（写进 boot.json），不能等到排障时才发现。
 *
 * @param {object} diagnose 活的 diagnose 对象
 * @param {object} [contract]
 * @returns {{ok: boolean, missing: string[], extra: string[]}}
 */
export function checkDiagnoseShape(diagnose, options = {}) {
  // ★ 兼容旧调用（第二参直接给契约对象）：认得出是契约就当成 contract。
  const opts = options && typeof options === 'object' && !('fields' in options) && (options.snapshot || options.contract || Object.keys(options).length === 0)
    ? options
    : { contract: options };
  const snapshot = opts.snapshot ?? SNAPSHOT.RUNTIME;
  const contract = opts.contract ?? DIAGNOSTIC_CONTRACT;
  const declared = new Map(contractPaths(contract).map((entry) => [entry.path, entry.spec]));
  // ★ 这张快照该有的路径（boot 不要求 runtime-only 的键）。
  const requiredPaths = new Set(contractPathsForSnapshot(snapshot, contract).map((entry) => entry.path));
  const missing = [];
  const extra = [];

  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node ?? {})) {
      const p = prefix ? `${prefix}.${key}` : key;
      const spec = declared.get(p);
      if (!spec) {
        // 契约里没有这一条 ⇒ 多写了（要么补进契约，要么删掉这个字段）。
        extra.push(p);
        continue;
      }
      if (spec.kind === 'object' && spec.fields && value && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, p);
      }
    }
  };
  walk(diagnose, '');

  for (const [p, spec] of declared) {
    // ★ 不是这张快照该有的键（boot 遇到 runtime-only）⇒ 不要求、也不算 missing。
    if (!requiredPaths.has(p)) continue;
    // 对象型字段的下一层由递归核对；这里只查「顶层键在不在」。
    const parts = p.split('.');
    let node = diagnose;
    let present = true;
    for (const part of parts) {
      if (!node || typeof node !== 'object' || !(part in node)) { present = false; break; }
      node = node[part];
    }
    if (!present && !spec.optional) missing.push(p);
  }

  return { snapshot, ok: missing.length === 0 && extra.length === 0, missing, extra };
}

/**
 * 显式读一个诊断字段：**不许静默默认**。
 *
 * ★ 返回值把「有没有」和「为什么没有」分开 ——
 *   读不到时 present=false 且 reason 说清是什么缺了；
 *   调用方自己决定怎么表现（不许替它编一个 0）。
 *
 * @param {object} diagnose 活的 diagnose 对象
 * @param {string} path 点号路径（'ownership.ownerCache.hostPackages'）
 * @returns {{value: any, present: boolean, reason: string|null}}
 */
export function readDiagnose(diagnose, path) {
  const parts = String(path ?? '').split('.');
  let node = diagnose;
  for (const part of parts) {
    if (!node || typeof node !== 'object' || !(part in node)) {
      return { value: undefined, present: false, reason: `诊断里没有 ${path}（缺 ${part}）` };
    }
    node = node[part];
  }
  return { value: node, present: true, reason: null };
}

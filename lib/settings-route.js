/**
 * 宿主侧设置路由：`/dsh-tool-visibility/settings`
 *
 * ★ 本文件是**照抄** dsh-before-code/src/settings-route.js ——
 *   同一个 profile、同一套 API、已经跑起来的插件，而且踩过完全一样的坑。
 *   每段代码下面都标了「抄自 … 第 N 行」，方便对回去。
 *
 * 为什么必须有它（这就是「保存永远失败」的根因）：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script），而写回宿主配置的唯一
 *   官方通道 `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)` **只活在宿主进程里** ——
 *   浏览器拿不到（settings-page.js 里那句 `ctx.get('configEditor')` 永远拿不到）。
 *   所以必须由**宿主自己**开一条 HTTP 路由，让浏览器 fetch 它，路由里才调 configEditor。
 *   （抄 dsh-before-code/src/settings-route.js:1-17 的根因说明 + src/client.js:470-481 的浏览器半边。）
 *
 * 与 dsh-before-code 的差异**只有三处**，其余逐字照抄：
 *   ① 写盘通道：before-code 的路由写**它自己的** settings.json（它的配置在 patch 里、
 *      宿主会拒绝 configEditor 写入 —— 见它的 src/index.js:375-376）；
 *      本插件的配置就在**自己的 patch 行**里，官方通道就是 `configEditor.edit(entry, …)`
 *      （抄 dsh-before-code/src/settings-remote.js:279-301 的 `editor.edit(entry, current => merged)`：
 *      **先读旧的再合并**，原子写由宿主负责，插件**不自己拼路径写 profile JSON**）。
 *   ② 返回值：before-code 返回 state 的**快照**；这里返回**实时 getter**（字段与语义完全一样），
 *      好让自检能看着重试一路走到放弃。
 *   ③ **宿主准入层**（2026-12-10，市场维护者在 PR #22000 合并后加的警示）：
 *      这条路由是注册在**裸 webServer** 上的 exact 路由，宿主自己那道
 *      Host/Origin + 登录围栏（长在 /api 前缀上）**根本看不到它**
 *      ⇒ 任何能访问端口的人都能读设置、还能改配置。
 *      修法**不是**自己造第二套登录，而是**去问宿主已经在跑的那一道**
 *      （`ctx.get('connection').requestRejection(request)`，
 *      抄 dshmarket/src/http.ts 的 `setRequestGateSource` / `refuseUnadmitted`）。
 *      拿不到那道闸 ⇒ 一律 503 拒绝（这条路能改配置，宁可拒绝）。
 */

import { LOCAL_CONFIG_KEYS, normalizeConfig, resolveLocalDataDir } from './policy.js';
// ★ t61：页面要知道「这是哪种宿主线」——表单在各代宿主的**落盘行为不同**（见 saveViaHostForm）。
import { detectHostLine } from './host-tools.js';
// ★ 读本插件自己的 package.json（engines.dsh ＝ 宿主版本范围的**唯一来源**）。
//   这个文件是**宿主侧**的（浏览器半边是 lib/client.js，由构建脚本单独打包），
//   所以用 node:fs 没问题 —— 构建脚本只把 lib/packages.js + lib/settings-page.js
//   转成 classic script，settings-route.js 根本不在浏览器产物里。
import fs from 'node:fs';
import path from 'node:path';
// ★ 宿主的实时归属表住在 lib/packages.js 的模块级槽位里（lib/index.js 的
//   refreshOwnerFromLiveTable 每轮探一次工具表，签名变了就重算并 setRuntimeOwnership）。
//   本文件与 lib/index.js import 的是**同一个** './packages.js' 模块实例
//   （ESM 按解析后的文件 URL 缓存）⇒ 槽位是共享的，读到的就是宿主此刻那份。
import { getRuntimeOwnership } from './packages.js';
// ★ 宿主工具视图的**唯一**入口（双线适配层，0.2.x 老宿主 + 0.3.x 注册表宿主）。
//   本文件**不再直接问宿主要工具表**（老线的 tools.view / 老线的 tools.schemas、
//   新线的注册表接口都由这一层去认）⇒ 宿主换线时，这一处不用动。
import { readHostToolView } from './host-tools.js';
// ★ 落盘归属缓存的**文件名常量**（唯一出处就在这一份，本文件只引用、不另写一份字面量）。
//   · OWNERSHIP_CACHE_FILE = tool-ownership.json —— 归属表 + 宿主工具表（宿主每次重算就刷新它）。
//   · OWNER_CACHE_FILE     = tool-owner-cache.json —— 注册那一刻记下的「工具 → 插件名」。
import {
  OWNERSHIP_CACHE_FILE,
  OWNER_CACHE_FILE,
  readAutorestartWatch,
  liveInstalledPackageNames,
} from './tool-ownership.js';

/**
 * 本模块被加载的时刻（≈ 这一轮插件运行的起点）。
 *
 * ★ 它进 `instanceId` 是为了回答「宿主是不是换过人」：
 *   pid 会被复用，光看 pid 分不出「同一个进程」还是「另一个进程碰巧同号」。
 */
const PLUGIN_MODULE_LOADED_AT = new Date().toISOString();

/** 同一进程里创建了几个实例标识（同一毫秒也不撞）。 */
let pluginInstanceSeq = 0;

/**
 * 这一次插件运行的**实例标识**（pid + 启动时刻 + 序号）。
 *
 * ★ 为什么需要它（2026-12-13，t34）：
 *   `runtime.json`、`settings-route-diag.json` 都是**文件快照** ——
 *   插件实例退出（卸载 / 重载）之后**没人再更新它们**，
 *   于是文件里永远留着上一个实例写的「registered:true」⇒
 *   **「诊断绿、实际 404」**（读的人分不出「现在真的挂着」还是「上一个实例挂着」）。
 *   ⇒ 光写「现在不可达」不够，还得能认出「**这份文件是哪个实例写的**」：
 *     文件里的 instanceId 与当前实例不一致 ⇒ 它属于**一个已经退出的实例** ⇒ 陈旧快照。
 *   ★ pid 那段还顺带回答「宿主是不是换过人」（pid 复用时启动时刻也对不上）。
 *
 * @param {string} [startedAt] 这一次的启动时刻（默认 = 本模块被加载的时刻）
 * @returns {string} 形如 `12345@2026-12-13T07:28:02.306Z#1`
 */
export function createPluginInstanceId(startedAt = PLUGIN_MODULE_LOADED_AT) {
  pluginInstanceSeq += 1;
  return `${String(process.pid)}@${startedAt}#${pluginInstanceSeq}`;
}

/**
 * **那份快照是不是「还活着的另一个实例」写的**（2026-12-14，t10 / F4）。
 *
 * ★ 为什么要有它：快照**只允许一份**（用户拍板）⇒ 两个实例共用同一个 dataDir 时
 *   （桌面 + 本机 dsh web），谁写谁把对方那份盖掉 ⇒ **每次 GET 都写盘**
 *   （稳态零写入被打破），而且两边来回覆盖，谁的快照都留不住。
 *   ⇒ 判据：那份文件的 owner **还活着** ⇒ 本实例**不覆盖它**（让它自己管自己那份）。
 *
 * ★ 怎么判「还活着」（**不查进程表** —— 查它要发信号/起别的程序，不值当）：
 *   实例标识的形状是 `<pid>@<启动时刻>#<序号>`：
 *   · pid **是我们** ⇒ **同一个进程** ⇒ 那份快照是我们这条线留下的
 *     （设置路由 / 统计路由 / 宿主那边把插件换掉了之后的又一个模块实例）
 *     ⇒ 它**不算「另一个还活着的宿主」** ⇒ **可以接手**（返回 false）；
 *   · 别的 pid（另一个进程）或形状看不出来 ⇒ **按那份快照的年龄**判：
 *     还新鲜 ⇒ 当它活着（那个进程多半还在跑 ⇒ 不覆盖）；过期了 ⇒ 当它没了（可以接手）。
 *   ★ 注意：这里**故意不比启动时刻** —— 同进程的两个实例（设置路由 + 统计路由）
 *     是同一条线，抢同一份快照是正常的（抢到就抢到，那份内容本来就是同一份工具表）。
 *     宿主那边把插件换掉之后留下的那份也一样：它是上一代模块写的，可以接手。
 *   ★★ 这是**决定，不是 bug**（t13 定口径，t21 把理由与守卫写死）：
 *     同 pid ⇒ 同一进程 ⇒ 可接手，**与那份快照的年龄、与启动时刻都无关**。
 *     理由：同进程里的几条线（设置路由 / 统计路由 / 插件被换掉后的新模块实例 /
 *     自检里多次注册）读的是**同一份工具表**，抢同一份快照没有数据风险；
 *     反倒「启动时刻不同 ⇒ 判它还活着」会让新模块实例一直不敢写
 *     （得等 5 分钟快照过期 ⇒ 首屏一直走慢路径），那才是 bug。
 *   ★ 守卫（改回去就红）：⑯-S6 = 同 pid 的上一实例 ⇒ **必须接手**（新鲜也不等）；
 *     ⑯-S3 = 别的 pid 且新鲜 ⇒ 不许盖；⑯-S5 = 别的 pid 但过期 ⇒ 必须接手。
 *     变异 ⑯-M2 t21-F2 把这里改回「比启动时刻」⇒ ⑯-S6 当场变红。
 *     **改回去 = 红，别当 bug 改回来。**
 *
 * @param {string} foreignId 那个实例的标识
 * @param {{probe?: (id: string) => boolean, ageMs?: number|null, maxAgeMs?: number}} [options]
 * @returns {boolean} true = 那个实例还活着（本实例不该覆盖它）
 */
export function isForeignInstanceAlive(foreignId, options = {}) {
  const probe = typeof options.probe === 'function' ? options.probe : null;
  if (probe) return probe(foreignId) === true;
  const raw = String(foreignId || '');
  const at = raw.indexOf('@');
  if (at > 0) {
    const pid = Number(raw.slice(0, at));
    if (Number.isInteger(pid) && pid > 0 && pid === process.pid) {
      // ★ 同一个进程里的**另一个路由实例**（设置路由 / 统计路由 / 自检里多次注册）
      //   ⇒ 那份快照就是我们这条线留下的 ⇒ **可以接手**（不算「另一个还活着的宿主」）。
      //   ★ 宿主那边把插件换掉了（模块换新实例）也是这个分支 ⇒ 一样可以接手 ✔
      //     （否则每次换插件都要等快照过期才写得进去 ⇒ 首屏一直走慢路径）。
      return false;
    }
  }
  // 别的进程（或形状看不出来）⇒ 按年龄判：新鲜的当它还活着，过期的当它没了。
  const ageMs = Number.isFinite(options.ageMs) ? options.ageMs : null;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 5 * 60 * 1000;
  if (ageMs === null) return false;    // 年龄都读不出来 ⇒ 当它没了（可以接手）
  return ageMs <= maxAgeMs;
}

/**
 * 设置路由的**诊断文件名**（写与读共用这一份 —— 同一个文件名两处字面量是已知的坑）。
 *
 * ★ 为什么要有它：读「上一份快照」时必须知道读的是哪个文件，
 *   而写的那一处在 writeSettingsRouteDiag 的默认参数里 —— 两处各写一份字面量
 *   就会有一天对不上（那时「陈旧快照」判据会静默失效）。
 */
export const SETTINGS_ROUTE_DIAG_FILE = 'settings-route-diag.json';

/**
 * 每条路由**一份**诊断文件（设置路由与统计路由各一份，互不覆盖）。
 *
 * ★ 为什么是一份而不是两份（2026-12-13，t34）：
 *   「路由状态」（挂没挂 / 是不是可达 / 为什么 / 谁写的）与「取数链读数」
 *   （工具视图从哪一路来的、名单多少条）**都在同一份文件里**——
 *   两份文件各写一份状态 ⇒ 同一个状态有两处说法 ⇒ 下一个会话会照着另一份去修。
 *   ⇒ 一条路由一份文件、**一个写者**（createRouteLifecycle）。
 */
export const ROUTE_DIAG_FILES = Object.freeze({
  settings: 'settings-route-diag.json',
  stats: 'stats-route-diag.json',
});

/**
 * 宿主 webServer 的**身份**（只用公开 getter，不写死端口）。
 *
 * ★ 为什么要记它：排障时第一句要问的是「这条路由挂在哪个宿主上」
 *   （桌面宿主每次启动的 GUI 端口都可能变 ⇒ 写死端口的诊断等于没写）。
 * ★ getOrigin() 在**还没绑定端口**时会抛 ⇒ 那就记 null（**不编一个 0 顶上**）。
 *
 * @param {any} webServer 宿主的 webServer 服务（读不到 ⇒ 三个字段全 null）
 * @returns {{origin: string|null, port: number|null, protocol: string|null}}
 */
export function webServerIdentity(webServer) {
  const identity = { origin: null, port: null, protocol: null };
  if (!webServer) return identity;
  try {
    if (typeof webServer.getOrigin === 'function') {
      const origin = webServer.getOrigin();
      identity.origin = typeof origin === 'string' ? origin : null;
    }
  } catch {
    identity.origin = null;
  }
  try {
    const port = webServer.port;
    identity.port = typeof port === 'number' ? port : null;
  } catch {
    identity.port = null;
  }
  try {
    const protocol = webServer.protocol;
    identity.protocol = typeof protocol === 'string' ? protocol : null;
  } catch {
    identity.protocol = null;
  }
  return identity;
}

/**
 * 剔掉「每次请求都在变」的那部分内容（用来判断**要不要写盘**）。
 *
 * ★ 剔哪两样：
 *   · `at` —— 落盘时间戳（它每次都变，但它不代表状态变了）。
 *   · `gateDecisions` —— 门锁判定的**滚动窗口**（每来一个请求就追加一条）
 *     ⇒ 它天生每次都变；它是**日志**，不是状态。
 * ★ 剔掉的只是「比较」用的那份；**写进文件的内容原样保留**。
 *
 * @param {any} value
 * @returns {any} 剔掉易变字段后的副本
 */
export function stripVolatile(value) {
  if (Array.isArray(value)) return value.map((item) => stripVolatile(item));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'at' || key === 'gateDecisions') continue;
    out[key] = stripVolatile(item);
  }
  return out;
}

/**
 * 路由的**生命周期账本**（2026-12-13，t34）。
 *
 * ★ 它是什么：**这条路由此刻的状态**（挂没挂 / 是不是可达 / 为什么）＋
 *   **是谁写的**（instanceId）＋ **宿主 webServer 的身份** ＋ 这一轮的取数链读数。
 *   一条路由一份文件、**一个写者**（设置路由与统计路由都调它 —— AGENTS.md §14）。
 *
 * ★★ 为什么「状态没变就不写」（而不是每次都写）：
 *   账本要能回答「此刻挂没挂」。若每次都写，它就退化成一份**日志**——
 *   读的人分不清「最后一条是状态变化时写的，还是只是路过写了一下」。
 *   ⇒ **内容没变 ⇒ 一个字都不写**（连时间戳都不动）⇒ 文件里最后一条永远是现场。
 *   ⇒ 稳态零写入：文件数不增、mtime 不变（t34 验收的硬判据）。
 *
 * ★★ 为什么**不做插件侧自愈**（2026-12-13，t34 结论）：
 *   官方生命周期只有一条路——
 *   cordis-tutorial/02-lifecycle-and-effects.md：「acquire it inside ctx.effect() and return a
 *   disposer that releases it. Cordis then invokes that release during unloading, including
 *   hot reload」；
 *   cordis-tutorial/06-composition-and-hmr.md：「The old instance unloaded (all its effects
 *   unwound), the new code loaded, apply ran again」；
 *   practices.md §2：「Registrations are effects owned by a context… Plugin unload… remove what
 *   was registered」；
 *   cookbook:174：「every registration is a ctx.effect → vendored HMR just works」。
 *   ⇒ 卸载/重载**官方自己**会释放与重注册 ⇒ 插件侧再「探测 + 重装」是跟官方对着干。
 *   ⇒ 而「诊断绿、实际 404」的真正成因不是「注册丢了」，是**没人更新的文件快照**
 *     （runtime.json 里的 registered:true 属于一个已经退出的实例）——
 *     治它要靠「释放即如实记录 + instanceId 认陈旧」，不是靠自愈。
 *
 * ★★ 为什么**去掉 HTTP 自探针**（2026-12-13，t34 结论）：
 *   真机实测：插件注册那一刻宿主还没就绪，自探针拿到的是**拿不到状态码**（不是 404），
 *   照着它判「不可达」⇒ 会把一条好路由误判成坏的 ⇒ 再触发一次「重装」⇒ 更糟。
 *   官方也**没有**这个机制（安装版文档里搜 reachab|self-check|probe|health check 只命中
 *   无关的 registry/model/MCP/git 探针）⇒ 自造机制没有依据。
 *   ⇒ 判据改成**宿主自己给的事实**（register 的 disposer 跑没跑 = 路由还在不在）。
 *
 * @param {object} options
 * @param {any}    options.ctx          插件 context
 * @param {object} [options.route]      宿主那条路由（{kind, path}）
 * @param {string} [options.label]      这条路由的名字（落进文件里）
 * @param {string} [options.fileName]   诊断文件名（默认 settings-route-diag.json）
 * @param {string} [options.instanceId] 实例标识（不给 ⇒ 自己生成一个）
 * @param {string} [options.dataDir]    诊断目录（不给 ⇒ 走 resolveDiagDataDir 的口径）
 * @returns {object} 账本
 */
export function createRouteLifecycle(options = {}) {
  const ctx = options.ctx;
  const route = options.route || {};
  const label = typeof options.label === 'string' && options.label.trim() ? options.label.trim() : 'route';
  const fileName = typeof options.fileName === 'string' && options.fileName.trim()
    ? options.fileName.trim()
    : SETTINGS_ROUTE_DIAG_FILE;
  const instanceId = typeof options.instanceId === 'string' && options.instanceId.trim()
    ? options.instanceId.trim()
    : createPluginInstanceId();

  const state = { registered: false, reachable: false, reason: 'not-tried', released: false };
  const stale = { stale: false, from: null };
  let writes = 0;

  /** 宿主 webServer 的身份（现读现取，不缓存 —— 端口是宿主给的）。 */
  const identity = () => {
    let webServer = null;
    try {
      webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : (ctx?.webServer ?? null);
    } catch {
      webServer = null;
    }
    return webServerIdentity(webServer);
  };

  /** 状态三件（路由状态的**唯一**一份）。 */
  const reading = () => ({
    registered: state.registered === true,
    reachable: state.reachable === true,
    reason: state.reason ?? null,
  });

  /**
   * 读**上一份**快照，认出它是不是「已退出的实例」写的。
   *
   * ★ 判据：那份文件里的 instanceId 与当前实例不一致 ⇒ 它属于一个已经退出的实例
   *   ⇒ **陈旧快照**（读的人不能把它当现状 —— 这正是「诊断绿」骗人的另一半）。
   * ★ 只在注册那一刻做一次（那时文件还属于上一个实例；我们自己一写就被覆盖了）。
   */
  const captureStaleSnapshot = () => {
    const dir = resolveDiagDataDir(ctx, options.dataDir ? { dataDir: options.dataDir } : {});
    if (!dir) return;
    try {
      const file = path.join(dir, fileName);
      if (!fs.existsSync(file)) return;
      const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
      const from = typeof previous?.instanceId === 'string' ? previous.instanceId : null;
      if (from && from !== instanceId) {
        stale.stale = true;
        stale.from = from;
      }
    } catch {
      /* 读不到旧快照 ⇒ 就没有陈旧问题（不猜） */
    }
  };

  /** 这一轮要落盘的全部内容（状态 + 身份 + 读数）。 */
  const readings = (extra) => ({
    label,
    path: typeof route.path === 'string' ? route.path : null,
    instanceId,
    ...reading(),
    // ★ 「上一份快照是不是已退出的实例写的」—— 与陈旧判据同一个来源。
    snapshotStale: stale.stale,
    snapshotFrom: stale.from,
    webServer: identity(),
    ...extra,
  });

  /**
   * 落盘 —— **内容没变就一个字都不写**（稳态零写入）。
   *
   * @param {object} [extra] 这一笔额外的读数（kind、载荷读数…）
   * @returns {string|null} 写到哪个文件；**没写**（内容没变 / 没目录）⇒ null
   */
  const write = (extra = {}) => {
    const dir = resolveDiagDataDir(ctx, options.dataDir ? { dataDir: options.dataDir } : {});
    if (!dir) return null;
    const next = readings(extra);
    // ★ 比较时剔掉「每次请求都在变」的那部分（at 时间戳、门锁判定滚动窗口）
    //   —— 否则每一次请求都算「变了」⇒ 稳态永远在写 ⇒ 稳态零写入这条判据就废了。
    // ★ 门锁判定的**内容**仍然写进文件（它只在「有东西变了」时被刷新）；
    //   而「门锁判了拒」那一轮会**强制写一笔**（见设置路由的拒绝分支）。
    const fingerprint = JSON.stringify(stripVolatile(next));
    let previous = null;
    try {
      const file = path.join(dir, fileName);
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        previous = JSON.stringify(stripVolatile(raw));
      }
    } catch {
      previous = null;
    }
    if (previous === fingerprint) return null;
    const file = writeSettingsRouteDiag(dir, next, fileName);
    if (!file) return null;
    writes += 1;
    return file;
  };

  return {
    /** 注册成功：状态变成「挂上了、可达」，落一次盘。 */
    markRegistered: (extra = {}) => {
      state.registered = true;
      state.reachable = true;
      state.reason = null;
      state.released = false;
      return write({ kind: 'registered', ...extra });
    },
    /** 注册失败：如实记下原因（不编一个 0 顶上）。 */
    markFailed: (reason, extra = {}) => {
      state.registered = false;
      state.reachable = false;
      state.reason = reason;
      return write({ kind: 'register-failed', ...extra });
    },
    /** 路由被释放（插件卸载）：如实记下，不重装。 */
    markReleased: (extra = {}) => {
      state.registered = false;
      state.reachable = false;
      state.reason = 'route-released';
      state.released = true;
      return write({ kind: 'route-released', ...extra });
    },
    captureStaleSnapshot,
    write,
    reading,
    get instanceId() { return instanceId; },
    get snapshotStale() { return stale.stale; },
    get snapshotFrom() { return stale.from; },
    get writes() { return writes; },
    get fileName() { return fileName; },
    get state() { return { ...state }; },
  };
}

/**
 * 「本插件自己那份工具清单」的落盘文件名（tool-watch.json）。
 *
 * ★ 为什么单独写一个常量：写它的那份代码（lib/tool-ownership.js 的 writeOwnToolWatch）
 *   把它写成了字面量、没导出 ⇒ 本文件只能自己认一份。
 *   ⇒ **同一个文件名两处字面量**：这是已知的、刻意的小重复（改动时两处一起改）。
 */
const TOOL_WATCH_FILE = 'tool-watch.json';

/**
 * ★★ 曾经的「请求形状」猜测：**已被真机否证，整条路删干净**（2026-12-13，t10/t13）★★
 *
 *   当时的说法是：插件把**原始 IncomingMessage**（url 是相对路径、缺 transport/signal）
 *   递给宿主那道闸，而宿主自己判过的是 `{...request, url: request.url.href}`（url 是绝对地址）
 *   ⇒ 「同一份请求、两种形状 ⇒ 判成拒」。
 *
 *   **否证依据**（两条都能核对，2026-12-13）：
 *   ① 宿主那道闸**只读 headers** —— dsh-client-connection/src/api-request-trust.ts 的
 *      isTrustedApiRequest 只看 host / sec-fetch-site / origin 三个头，
 *      **从头到尾不读 url、也不读 transport** ⇒ 「形状不对」这条没有任何依据。
 *   ② 真机复现（2026-12-13T01:30:14Z）：那次调用**在读请求之前就抛了**
 *      ⇒ 形状压根没轮到起作用。**原始异常栈逐字记在
 *      docs/measurements/2026-12-13-403取证.md**（含请求事实与复现步骤；
 *      那次实测的机器名只留在**不进包**的根因账本 docs/measurements/root-causes.md 里）。
 *
 *   ⇒ 真正的根因是「**插件第二次去问宿主那道闸**」，不是「问的时候形状不对」。
 *     （根因结论 + 证据：见根因账本 **RC-2026-1213-01**。
 *     账本里另有一条**已否证**的记录，记着「形状不对」那条说法 ——
 *     **已否证的结论不在代码里引用**（校验脚本会判红），要查去账本里看。）
 *   ⇒ 那份「按宿主那份形状整一份再问」的整形**没有任何依据** ⇒ 整段删掉
 *     （连名字一起删了：全仓搜那个整形函数的名字 = 0 命中），
 *     不留一条会误导下个人的旧路。
 *   ⇒ 真正起作用的是：**宿主已经准入过（peer 在手）⇒ 不再问第二遍**（见下面的 handler）。
 *
 *   ⇒ 留这一段注释只为记着「**这条错路走过了**」；任何「按宿主那份形状整一份再问它」的做法
 *     都不要再写回来。
 */

/** 最近几次门锁判定的读数（诊断用；页面/自检都能读）。 */
const gateDiagnostics = [];

/**
 * 读门锁最近的判定读数（**只读**，供诊断落盘）。
 * @returns {object[]}
 */
export function readGateDiagnostics() {
  return gateDiagnostics.slice(-10);
}

/**
 * 记一条门锁判定读数。
 * @param {string} kind 判定种类
 * @param {string} [detail] 细节
 */
function noteGateDecision(kind, detail) {
  gateDiagnostics.push({ at: new Date().toISOString(), kind, detail: String(detail || '').slice(0, 300) });
  if (gateDiagnostics.length > 50) gateDiagnostics.shift();
}

/**
 * 取一个「可能不存在」的服务（**每一路各自兜住**）。
 *
 * ★ 为什么不能直接 `ctx.get(name)`（2026-12-13，t2 真机读数）：
 *   cordis 的 `ctx.get(name, strict=true)` 在服务拿不到时**抛错**
 *   （`cannot get property "agents" without inject`），
 *   而 `ctx.get(name, false)`（宽松）才返回 undefined。
 *   ⇒ 宽松那一路**必须单独 try**：写在同一个 try 里的话，
 *     严格那一路一抛错，宽松那一路就被**一起跳过** ——
 *     真机读数：agents 服务明明在（runtime.json 的 agentsSeen=8），
 *     却因为严格取法抛错而没被读到 ⇒ 「借一个在线会话的工具表」这条路整个走不通。
 *
 * @param {any} ctx 插件 context
 * @param {string} name 服务名
 * @returns {any} 拿到的服务；拿不到 ⇒ undefined
 */
export function optionalService(ctx, name) {
  const attempts = [
    // ① 宽松（strict=false）：服务提供者不在 active 状态时也拿得到。
    () => (typeof ctx?.get === 'function' ? ctx.get(name, false) : undefined),
    // ② 严格：服务确实在、且提供方 active 时走这条（与老代码口径一致）。
    () => (typeof ctx?.get === 'function' ? ctx.get(name) : undefined),
    // ③ 属性访问（cordis 的 ctx 代理）。
    () => ctx?.[name],
  ];
  for (const attempt of attempts) {
    try {
      const value = attempt();
      if (value !== undefined && value !== null) return value;
    } catch {
      /* 这一路取不到 ⇒ 试下一路（绝不抛出去） */
    }
  }
  return undefined;
}

/** 抄自 dsh-before-code/src/settings-route.js:23-24（路径换成我们自己的）。 */
export const SETTINGS_ROUTE_PATH = '/dsh-tool-visibility/settings';
export const SETTINGS_ROUTE_NAME = 'settings';

/**
 * 空视图（宿主一个接口都给不了时的形状）—— 与 lib/host-tools.js 返回的形状一致。
 * @returns {object}
 */
function emptyHostView(error) {
  return {
    line: 'none',
    source: 'none',
    visible: [],
    restrictable: [],
    known: [],
    definitions: new Map(),
    resolvedDefinitions: new Map(),
    conditional: [],
    executableNames: null,
    error: error || '宿主没有可用的工具视图接口',
  };
}

/**
 * 读宿主工具视图 —— **优先借一个在线会话的作用域**（2026-12-13，t2）。
 *
 * ★ 为什么不能在路由里直接用 `ctx.tools`（0.3.x 注册表宿主）：
 *   宿主的工具表按作用域选根（`selectRoot(scope)`）；设置路由是**插件级**路由，没有 agent，
 *   未作用域的取法在 0.3.x 上选不到根注册表（`getAll` 抛 TOOL_REGISTRY_UNAVAILABLE），
 *   适配层 fail-open 成空视图 ⇒ 页面「常驻工具一条都没有」、统计页也没有数据。
 *   ⇒ 先借一个**在线会话**的作用域；借不到才退回插件自己的 ctx。
 *
 * ★ 「在线会话」怎么找（这是上一版踩空的地方）：
 *   `agents` 服务**故意不在本插件的 inject 里**（lib/index.js 的原话：
 *   「拿不到就退化成只对新会话生效，绝不让整个插件因为缺一个服务而加载不了」）。
 *   cordis 的严格取法在这种情况下会抛错 ⇒ 必须用**宽松取法**
 *   （见上面 optionalService 的说明）⇒ agents.list() 才拿得到（真机读数 agentsSeen=8）。
 *
 * @param {any} ctx 插件 context
 * @param {any} agent 已知的会话（可为 undefined）
 * @returns {{view: object, source: 'session'|'session-list'|'plugin-ctx'|'none', error: string|null}}
 */
export function scopedHostView(ctx, agent) {
  const read = (tools, scope, source) => {
    try {
      const view = readHostToolView(tools, scope);
      if (!view || !Array.isArray(view.known)) {
        return { view: emptyHostView('适配层没有给出可读的工具视图'), source, error: '适配层没有给出可读的工具视图' };
      }
      return { view, source, error: view.error ? String(view.error) : null };
    } catch (error) {
      const text = String(error && error.message ? error.message : error);
      return { view: emptyHostView(text), source, error: text };
    }
  };

  // ① 调用方已经给了会话（自检/内嵌用法）。
  if (agent && agent.ctx && agent.ctx.tools) return read(agent.ctx.tools, agent, 'session');

  // ② 在线会话列表里的第一个（真机常态：设置路由是插件级的，自己没有作用域）。
  try {
    const agents = optionalService(ctx, 'agents');
    const list = agents && typeof agents.list === 'function' ? agents.list() : null;
    const first = Array.isArray(list) ? list.find((item) => item && item.ctx && item.ctx.tools) : null;
    if (first) return read(first.ctx.tools, first, 'session-list');
  } catch (error) {
    // 借不到会话不算失败 ⇒ 退回插件自己的 ctx（老宿主那条路仍可用）。
    void error;
  }

  // ③ 插件自己的 ctx（老宿主：tools.view() 本来就不需要作用域）。
  return read(ctx && ctx.tools, agent, 'plugin-ctx');
}

/**
 * 宿主**完整注册表**（全量口径，2026-12-14 t5）—— 页面/统计的「工具全集」就是它。
 *
 * ★★ 为什么不能只借**一个**会话（t5 真机读数，2026-12-14）：
 *   宿主的工具表是**按作用域分层**的（dsh-tools 的 layers/scope 链）：
 *     · **全局层**（profile 插件注册的那批）—— 任何会话都看得见；
 *     · **会话层**（某个会话自己发布的那批）；
 *     · 以及**被收窄收起来**的那些（`tools.restrict` 的 deny 名单里）——
 *       它们**还在宿主表里**，只是这一轮**不给看** ⇒ 任何一个会话的 `visible` 里都没有它们。
 *   ⇒ 只看会话视图 ⇒ 只看得见「全局层 + 当前可见的那部分」（真机 114~120 条）；
 *     宿主**会话层 + 被收窄收起**的那批（pwsh / read / present / job_* / terminal_* …，
 *     真机 28~33 条）**一条都看不到** ⇒ 用户搜不到、也管不着（用户报障：缺 29 个工具）。
 *   ⇒ 这里把**所有在线会话**的作用域并起来 = 宿主此刻的**完整注册表**。
 *
 * ★★ 两个概念**不许混**（t5 的铁律，页面与统计都靠它）：
 *   · names   = **完整注册表**（存在性判据：在这个集合里 = 宿主此刻还注册着它）
 *   · visible = **收窄后可见集**（收窄生效后宿主还看得见的那批）
 *   两个**分两个字段**返回；调用方不许拿其中一个顶另一个
 *   （拿 visible 当 names ⇒ 被收起的工具会被误标成「已移除」——那正是 t5 要修的 bug）。
 *
 * ★ 不手写任何工具名、不另造第二份名单：全部来自宿主自己的工具表。
 * ★ 一个会话都借不到、宿主也没给未作用域的目录 ⇒ 返回空（namesSource='unavailable'），
 *   **不拿落盘缓存顶上**（t29 的规矩：缓存里可能是已卸载的幽灵）。
 *
 * @param {any} ctx 插件 context
 * @param {any} [agent] 调用方已知的会话（可为 undefined）
 * @param {{recordedNames?: string[]}} [options]
 *   recordedNames：**宿主自己那份工具表**里记着的名字（本插件每轮按宿主表重算并落盘）。
 *   ★ 它们是「宿主注册过、但这一轮被收窄收起来了」那批的唯一来源 ——
 *     宿主没有「忽略收窄地读一遍表」的公开接口（dsh-tools 的 `names(scope)` 是私有的），
 *     所以「存在但当前看不见」这件事只能靠**宿主自己的表**来认。
 * @returns {{names: string[], visible: string[], sessions: number, scopes: object[], source: 'live'|'unavailable'}}
 */
export function hostCompleteRegistry(ctx, agent, options = {}) {
  const names = new Set();
  const visible = new Set();
  const sessionScopes = [];
  const pushScope = (scope) => {
    if (!scope || !scope.ctx || !scope.ctx.tools) return;
    if (sessionScopes.includes(scope)) return;
    sessionScopes.push(scope);
  };

  // ① 调用方已经知道的会话。
  pushScope(agent);
  // ② 所有在线会话（agents 服务**故意不在本插件的 inject 里** ⇒ 只有宽松取法拿得到）。
  try {
    const agents = optionalService(ctx, 'agents');
    const list = agents && typeof agents.list === 'function' ? agents.list() : null;
    if (Array.isArray(list)) for (const item of list) pushScope(item);
  } catch {
    /* 借不到会话不算失败 ⇒ 退回插件自己 ctx 那一层 */
  }

  let sessions = 0;
  const scopes = [];
  for (const scope of sessionScopes) {
    try {
      // ★ 只要名字 ⇒ skipDefinitions（省掉逐个问定义的那些宿主调用）。
      const view = readHostToolView(scope.ctx.tools, scope, { skipDefinitions: true });
      for (const name of view.known) if (typeof name === 'string' && name.trim()) names.add(name);
      for (const name of view.visible) if (typeof name === 'string' && name.trim()) visible.add(name);
      sessions += 1;
      // ★ 逐个作用域的读数（诊断用：分清「压根没注册」与「注册了但被收窄收起来了」）。
      scopes.push({
        id: String(scope.id ?? scope.sessionId ?? scope.name ?? 'session'),
        known: view.known.length,
        visible: view.visible.length,
        catalog: Array.isArray(view.catalog) ? view.catalog.length : 0,
        error: view.error ? String(view.error).slice(0, 120) : '',
      });
    } catch (error) {
      /* 这一路读不到就跳过（不猜、不填） */
      scopes.push({ id: String(scope.id ?? 'session'), error: String(error && error.message ? error.message : error).slice(0, 120) });
    }
  }

  // ③ 插件自己的 ctx，**未作用域**地读一次（老宿主上读得到全局那一份；
  //   0.3.x 注册表宿主上会抛 TOOL_REGISTRY_UNAVAILABLE ⇒ 适配层 fail-open ⇒ 忽略）。
  //   ★ 只并进**注册表**，**不**并进可见集：未作用域的读法拿到的「可见」其实是
  //   **全局目录**（没有任何收窄作用），把它当「收窄后可见集」会让两个概念又混在一起。
  if (ctx && ctx.tools) {
    try {
      const view = readHostToolView(ctx.tools, undefined, { skipDefinitions: true });
      for (const name of view.known) if (typeof name === 'string' && name.trim()) names.add(name);
      sessions += 1;
    } catch {
      /* 读不到就算了（会话那几路已经够了） */
    }
  }

  // ★★ 2026-12-14（t5）：把**宿主自己那份工具表**里记着的名字并进**注册表**（不是可见集）。
  //   ★ 为什么需要这一路（真机读数）：宿主**没有**「忽略收窄地读一遍表」的公开接口
  //     （dsh-tools 的 `names(scope)` 是私有的，`getAll` 永远给的是**收窄后**的那份）
  //     ⇒ 「宿主注册过、但这一轮被收窄收起来了」那批工具（pwsh / read / present / job_* …）
  //     在**任何**会话视图里都看不见 ⇒ 只能靠**宿主自己的表**（本插件每轮按宿主表重算并落盘的
  //     那份）来认 —— 它记的就是宿主注册过的名字。
  //   ★ 只并进**注册表**（存在性判据），**不**并进可见集（收窄后可见集）⇒
  //     「被收起了」与「被卸载了」仍然是两件事，页面照旧能分开说。
  // ★★ 只有**这一轮真的读到了宿主工具表**时，才把「宿主自己那份表」并进来。
  //   读都读不到（没有在线会话 / 宿主没给表接口）⇒ 名单就是空的、标 unavailable
  //   （t29 的规矩：拿不到就不拿缓存顶上 —— 缓存里的名字可能是已卸载的幽灵）。
  const recorded = Array.isArray(options?.recordedNames) ? options.recordedNames : [];
  let recordedOnly = 0;
  if (names.size > 0) {
    for (const name of recorded) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (names.has(name)) continue;
      names.add(name);
      recordedOnly += 1;
    }
  }

  const list = [...names].sort();
  return {
    names: list,
    visible: [...visible].sort(),
    sessions,
    scopes,
    recordedOnly,
    source: list.length > 0 ? 'live' : 'unavailable',
  };
}

/**
 * 这一轮该去哪个目录读**落盘**的归属。
 *
 * ★ 口径（和 lib/index.js 的 resolveDataDir 对齐）：
 *   ① 调用方显式给的（自检用）② 插件自己的配置里的 dataDir ③ 默认那一份
 *   （`<DSH_HOME>/storages/dsh-tool-visibility`）。
 *   ★ 为什么要在意②：用户把 dataDir 改到别处时，落盘归属也在那儿 ——
 *     读错目录 = 读不到 = 页面空（正是这次要修的那个症状）。
 *
 * @param {any} ctx 插件 context
 * @param {{dataDir?: string}} [options]
 * @returns {string}
 */
export function resolveRouteDataDir(ctx, options = {}) {
  const explicit = typeof options.dataDir === 'string' ? options.dataDir.trim() : '';
  if (explicit) return explicit;
  try {
    const configured = ctx && ctx.config && typeof ctx.config === 'object'
      ? ctx.config.dataDir
      : null;
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  } catch {
    /* 读不到配置 ⇒ 用默认那一份 */
  }
  return resolveLocalDataDir();
}

/**
 * 这一轮该往哪个目录**写诊断**。
 *
 * ★★ 与读的那份**故意不同**（2026-12-13，t10 审查 F1）：
 *   读归属：默认那一份（`<DSH_HOME>/storages/dsh-tool-visibility`）—— 不读就读不到。
 *   写诊断：**必须有明确的目录**才写 ⇒ 没有就**不写**。
 *   ★ 为什么分开：自检脚本用的假 ctx 没有自己的配置 ⇒ 若写诊断也走默认口径，
 *     自检就会把**假读数**盖到**生产目录**的那份诊断文件上
 *     （真机排查时看到的是自检留下的假数据，比没有诊断更坏）。
 *   ⇒ 规则一句话：**没有明确 dataDir ⇒ 不写诊断**（宁可没有诊断，也不污染生产目录）。
 *
 * @param {any} ctx 插件 context
 * @param {{dataDir?: string}} [options]
 * @returns {string|null} 能写的目录；不该写 ⇒ null
 */
export function resolveDiagDataDir(ctx, options = {}) {
  const explicit = typeof options.dataDir === 'string' ? options.dataDir.trim() : '';
  if (explicit) return explicit;
  try {
    const configured = ctx && ctx.config && typeof ctx.config === 'object'
      ? ctx.config.dataDir
      : null;
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  } catch {
    /* 读不到配置 ⇒ 不写诊断 */
  }
  return null;
}

/**
 * 读**落盘**的归属（持久化兜底）。
 *
 * ★ 为什么需要它（2026-12-13，t2 真机读数）：
 *   设置路由是插件级的、没有会话；0.3.x 上未作用域的工具表读不到（空视图）⇒
 *   页面「一条工具都没有」。而**落盘**那几份一直都在：
 *     · tool-ownership.json     —— 归属表 + 宿主工具表（宿主每轮重算就刷新它）
 *     · tool-owner-cache.json   —— 注册那一刻记下的「工具 → 插件名」
 *     · tool-watch.json         —— 自己采到的那份宿主工具清单
 *   ⇒ 现场读不到时用这三份兜底：**只多不少**（宁可多几个名字，也不让页面空着）。
 *   ★ **不扫宿主源码**：这三份都是本插件自己算出来并落盘的产物（读文件，不读源码）。
 *
 * @param {{dataDir?: string}} [options]
 * @returns {{dir: string, files: object, tools: object, hostPackageTools: object,
 *            hostToolNames: string[], verdicts: object, present: boolean}}
 */
export function readPersistedOwnership(options = {}) {
  const dir = options.dataDir || resolveLocalDataDir();
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };

  const files = {};
  const tools = {};
  const hostPackageTools = {};
  const verdicts = {};
  const names = new Set();

  // ① 归属表（tool-ownership.json）：宿主算好的那份，最全。
  const ownershipFile = path.join(dir, OWNERSHIP_CACHE_FILE);
  const ownership = readJson(ownershipFile);
  // ★★ 2026-12-14（t6，t5 复核 F1）：归属表里那份「**当前**的宿主工具表」。
  const persistedCurrentNames = [];
  // ★★★ 2026-12-14（t10，复核 F1）：累积的「工具→包」映射 + 已安装清单。
  const persistedToolOwners = {};
  const persistedInstalledPackages = [];
  let scannedAt = '';
  let hostPackagesKnown = true;
  let hostPackages = 0;
  let hostPackageSource = '';
  let hostPackageError = null;
  if (ownership && typeof ownership === 'object') {
    files[OWNERSHIP_CACHE_FILE] = 'present';
    if (typeof ownership.scannedAt === 'string') scannedAt = ownership.scannedAt;
    // ★ 「宿主包清单知不知道」——归属表里的 hostPackageCount / hostPackageError 是它的实情。
    if (typeof ownership.hostPackageCount === 'number') {
      hostPackages = ownership.hostPackageCount;
      hostPackagesKnown = ownership.hostPackageCount > 0;
    }
    // ★ 扫描的**来源**与**有没有出错**（自证用：那几十条宿主包归属不是「未知」，
    //   是扫宿主那份 app.asar 得到的 —— 见 docs/measurements/2026-12-13-宿主包扫描实情.md）。
    if (typeof ownership.hostPackageSource === 'string') hostPackageSource = ownership.hostPackageSource;
    if (typeof ownership.hostPackageError === 'string' && ownership.hostPackageError) {
      hostPackageError = ownership.hostPackageError;
    }
    if (ownership.tools && typeof ownership.tools === 'object') {
      for (const [tool, pkg] of Object.entries(ownership.tools)) {
        if (typeof tool === 'string' && tool && typeof pkg === 'string' && pkg) tools[tool] = pkg;
      }
    }
    if (ownership.hostPackageTools && typeof ownership.hostPackageTools === 'object') {
      for (const [tool, pkg] of Object.entries(ownership.hostPackageTools)) {
        if (typeof tool === 'string' && tool && typeof pkg === 'string' && pkg) hostPackageTools[tool] = pkg;
      }
    }
    if (ownership.verdicts && typeof ownership.verdicts === 'object') {
      for (const [pkg, verdict] of Object.entries(ownership.verdicts)) {
        if (typeof pkg === 'string' && pkg && typeof verdict === 'string') verdicts[pkg] = verdict;
      }
    }
    if (Array.isArray(ownership.hostToolNames)) {
      for (const name of ownership.hostToolNames) {
        if (typeof name === 'string' && name.trim()) names.add(name);
      }
    }
    // ★★ 2026-12-14（t6，t5 复核 F1）：归属表里那份「**当前**的宿主工具表」
    //   （**不累积**）—— 存在性判据认它；上面那份累积的只当兜底。
    if (Array.isArray(ownership.currentHostToolNames)) {
      for (const name of ownership.currentHostToolNames) {
        if (typeof name === 'string' && name.trim()) persistedCurrentNames.push(name);
      }
    }
    // ★★ 2026-12-14（t10，复核 F1）：「工具 → 包」的累积映射 + 已安装清单。
    if (ownership.toolOwnersEverSeen && typeof ownership.toolOwnersEverSeen === 'object') {
      for (const [tool, pkg] of Object.entries(ownership.toolOwnersEverSeen)) {
        if (typeof tool === 'string' && tool && typeof pkg === 'string' && pkg) persistedToolOwners[tool] = pkg;
      }
    }
    if (Array.isArray(ownership.installedPackages)) {
      for (const name of ownership.installedPackages) {
        if (typeof name === 'string' && name.trim()) persistedInstalledPackages.push(name);
      }
    }
  } else {
    files[OWNERSHIP_CACHE_FILE] = 'missing';
  }

  // ② 归属缓存（tool-owner-cache.json）：注册那一刻记下的「工具 → 插件名」。
  const ownerCacheFile = path.join(dir, OWNER_CACHE_FILE);
  const ownerCache = readJson(ownerCacheFile);
  if (ownerCache && typeof ownerCache === 'object' && ownerCache.owners && typeof ownerCache.owners === 'object') {
    files[OWNER_CACHE_FILE] = 'present';
    for (const [tool, entry] of Object.entries(ownerCache.owners)) {
      if (typeof tool !== 'string' || !tool) continue;
      const owner = entry && typeof entry === 'object' ? entry.owner : entry;
      if (typeof owner === 'string' && owner) {
        if (!tools[tool]) tools[tool] = owner;
        names.add(tool);
      }
    }
  } else {
    files[OWNER_CACHE_FILE] = 'missing';
  }

  // ③ 自己采到的那份宿主工具清单（tool-watch.json）。
  const watchFile = path.join(dir, TOOL_WATCH_FILE);
  const watch = readJson(watchFile);
  // ★ 这份**单独留一份**（2026-12-14 t6，t5 复核 F1）：它是**覆写式**的
  //   （每次重采就整份重写，不是只增不减）⇒ 可以当「宿主此刻注册着的那批」的一部分。
  //   上面那份 hostToolNames 是**累积**的（归属表 + 主人缓存 + 这份）⇒ 只能当兜底，
  //   **不许**拿它当存在性判据（幽灵工具就是这么来的）。
  const watchToolNames = [];
  if (watch && typeof watch === 'object' && Array.isArray(watch.tools)) {
    files[TOOL_WATCH_FILE] = 'present';
    for (const name of watch.tools) {
      if (typeof name === 'string' && name.trim()) {
        names.add(name);
        watchToolNames.push(name);
      }
    }
  } else {
    files[TOOL_WATCH_FILE] = 'missing';
  }

  return {
    dir,
    files,
    tools,
    hostPackageTools,
    hostToolNames: [...names].sort(),
    // ★★ 2026-12-14（t6，t5 复核 F1）：归属表里那份「**当前**的宿主工具表」
    //   （**不累积**）—— 存在性判据认它；累积那份（hostToolNames）只当兜底。
    currentHostToolNames: [...(persistedCurrentNames || [])].sort(),
    // ★★★ 2026-12-14（t10，复核 F1）：「工具 → 包」的**累积**映射（**不裁剪**）——
    //   卸载过的包留下的归属在里面 ⇒ 剪枝看得见它 ⇒ 能剪掉。
    toolOwnersEverSeen: { ...(persistedToolOwners || {}) },
    // ★ 这一轮**已安装清单**（包名）—— **只作记录**（诊断用）。
    //   ★★ 不参与剪枝判据（t12）：剪枝只认**当前这一轮现场扫**的那份
    //     （见 buildSettingsPayload 里那段说明）—— 落盘这份是**启动/上一轮**的快照，会过期。
    installedPackages: [...(persistedInstalledPackages || [])].sort(),
    // ★ 「自己采到的那份宿主工具清单」（覆写式 ⇒ 当前）。
    watchToolNames: [...new Set(watchToolNames)].sort(),
    verdicts,
    present: names.size > 0 || Object.keys(tools).length > 0,
    // ★ 新鲜度与宿主包实情（F4 用）：扫描时刻 ＋ 「宿主包清单知不知道」。
    // ★★ 2026-12-14（t13，复核 F1）：「宿主包清单知不知道」现在**直接读载荷里的那个字段**
    //   （tool-ownership.js 记的 packagesKnown）⇒ 扫描失败 ⇒ false ⇒ 剪枝 fail-safe。
    //   ★ 旧缓存（没有这个字段）⇒ 退回老口径（hostPackageCount > 0）。
    scannedAt,
    hostPackagesKnown: (() => {
      if (ownership && typeof ownership.hostPackagesKnown === 'boolean') return ownership.hostPackagesKnown;
      return hostPackagesKnown;
    })(),
    hostPackages,
    hostPackageSource,
    hostPackageError,
    hostPackageToolsCount: Object.keys(hostPackageTools).length,
  };
}

/**
 * **幽灵工具名**：归属包**确证不在**的那些工具（插件被停用/卸载之后留下的）。
 *
 * ★★★ 2026-12-14（t6，t5 复核 F1）：
 *   存在性判据用的那份表**只增不减**（旧表 ∪ 本次表）⇒ 插件被停用/卸载之后，
 *   它的工具名会永远被当成「存在」⇒ 用户能勾一个根本不存在的工具，
 *   统计页也不再标「已移除」（用户看得见、却管不着）。
 *   ⇒ 剪掉**确证**不在的那些。
 *
 * ★ 判据只用「**确证不在**」（verdict === 'absent'）：
 *   'unknown' = 那个包**扫不动**（读不到它的入口扫描器）⇒ **不剪**
 *   （宁可多列一条，也不把真工具误杀掉 —— 那正是 t5 的老 bug）。
 *
 * @param {{tools?: object, verdicts?: object}} source 归属表与判定表
 * @returns {Set<string>} 幽灵工具名
 */
export function ghostToolNames(source) {
  const out = new Set();
  // ★ 「工具 → 包」那份**累积**映射（不被裁剪）—— 卸载过的包留下的归属也在里面。
  const owners = source?.owners && typeof source.owners === 'object' ? source.owners : {};
  const verdicts = source?.verdicts && typeof source.verdicts === 'object' ? source.verdicts : {};
  // ★ 宿主自带包的归属（工具 → 宿主包名）—— 宿主应用的一部分，**永远在** ⇒ 永不剪。
  //   ★ 但这张表**会缩水**（内容 = 那批包的工具名 ∩ 宿主工具表）⇒ 它不是唯一保护，
  //     真正的结构性保护是下面 ② 前那条「归属包名前缀」豁免（t18，t15-F1）。
  const hostOwners = source?.hostOwners && typeof source.hostOwners === 'object' ? source.hostOwners : {};
  // ★ 已安装清单（包名）—— 空 ⇒ 读不到清单 ⇒ **一条都不按「不在清单里」剪**（宁可少剪）。
  const installed = new Set(Array.isArray(source?.installedPackages) ? source.installedPackages : []);
  // ★★★ 2026-12-14（t13，复核 F1）：**宿主包清单知不知道**（扫没扫成功）。
  //   ★ 这条决定规则②能不能用：宿主自带包（@deepseek-ai/*）**不在** profile 的已安装清单里
  //     ⇒ 它们的工具要靠排除名单/结构性豁免才不被规则②剪掉。
  //   ★ 扫描失败（读不到 app.asar / 定位不到 / 权限变化）⇒ 排除名单**不可信**
  //     ⇒ 规则②**整条不适用**（fail-safe，和「已安装清单读不到就不剪」同一口径）。
  //     ★ 不这么做 ⇒ 30 个真实宿主工具（read/write/pwsh/present/job_*/goal_*/session_*…）
  //       会被当成幽灵剪掉 ⇒ 它们从页面消失、统计页还标「已移除」（比缺 29 个工具更严重）。
  //   ★★ 但只加这道门是**堵了一半**（t18，t15-F1）：门的判据是「扫到几个宿主包」
  //     （packages.length > 0，与工具名无关），而要保护的排除名单内容 = 那批包的工具名
  //     ∩ 宿主工具表 ⇒ 宿主工具表退化（实时表被收窄 / 换机 / 读不到）**且**上一轮落盘的
  //     累积表也读不到时：**门仍为 true、排除名单已空** ⇒ 规则②照样把那 30 个真工具剪掉。
  //     ⇒ 另一半由下面 ② 前那条「归属包名前缀」结构性豁免堵死。
  const hostPackagesKnown = source?.hostPackagesKnown === true;
  for (const [tool, pkg] of Object.entries(owners)) {
    if (typeof tool !== 'string' || !tool) continue;
    if (typeof pkg !== 'string' || !pkg) continue;
    // ① 宿主自带包的工具 ⇒ 不许剪（哪怕它不在当前表里 —— 那 26 个会话层工具就是这样）。
    if (Object.prototype.hasOwnProperty.call(hostOwners, tool)) continue;
    // ★★★ 2026-12-14（t18，t15-F1）：**结构性豁免** —— 归属包名以 `@deepseek-ai/` 开头
    //   = 宿主自带包（打包在宿主的 app.asar 里，不来自 profile 的 node_modules）⇒ 永不剪。
    //   ★ 为什么用「归属包名前缀」而不是上面那份 hostOwners 名单：
    //     hostOwners 的**内容是「包的工具名 ∩ 宿主工具表」**——宿主工具表一变就缩水；
    //     而门 `hostPackagesKnown` 只看「扫到几个宿主包」，与工具名无关 ⇒ 会出现
    //     「门开着、名单是空的」这个组合 ⇒ 规则②把 read / write / pwsh / present /
    //     job_* / goal_* / session_* 那 30 个真宿主工具当成「包被卸载」剪掉。
    //     包名前缀是**归属本身**写着的证据，不依赖任何一份可能为空的列表 ⇒ 结构上堵死。
    //   ★ 不会把该剪的放回来：feishu_doc_read / feishu_doc_write 的归属是 dsh-harness-one，
    //     不是 `@deepseek-ai/*` ⇒ 那个包真被卸载时照样按规则② 剪掉（守卫 ⑲-U3b 钉住）。
    //   ★ fail-open 的代价（故意的）：退化场景（实时表收窄 + 落盘累积表也读不到）下，
    //     宿主包自己的 2 个幽灵名会留在页面上（归属 @deepseek-ai/* 但其实已不存在）——
    //     用「30 个真宿主工具被误杀」换「2 个幽灵多列一条」，这个方向取 30 个真工具优先。
    if (/^@deepseek-ai\//.test(pkg)) continue;
    // ② 归属包**不在已安装清单**里 ⇒ 那个包被**卸载**了 ⇒ 剪。
    //    ★ 清单读不到（installed.size === 0）⇒ 不按这条剪（拿不准就别剪）。
    //    ★ **宿主包清单不知道** ⇒ 这条也不适用（排除名单不可信 ⇒ 宁可少剪）。
    if (hostPackagesKnown && installed.size > 0 && !installed.has(pkg)) { out.add(tool); continue; }
    // ③ 包**在**清单里、但**确证不在**（verdict='absent' = 它没启用）⇒ 剪。
    //    ★ 'unknown'（那个包扫不动）**不剪**（宁可多列一条，也不误杀真工具）。
    if (verdicts[pkg] === 'absent') out.add(tool);
  }
  return out;
}

/**
 * 宿主自己那份工具表（dsh-autorestart 的 plugin-watch.json）—— **当前**口径。
 *
 * ★ 为什么是「当前」的一份（2026-12-14 t6，t5 复核 F1）：
 *   存在性判据（「宿主此刻注册着它吗」）只能认**当前**的表 ——
 *   插件自己那份落盘归属表是**累积**的（旧表 ∪ 本次表，只增不减）
 *   ⇒ 插件停用/卸载之后，它的工具名永远被当成「存在」。
 *   ★ 这份文件由**宿主每次重写** ⇒ 不累积 ⇒ 可以当「当前」的一份。
 * ★ 读不到 ⇒ 空数组（一项都不加：宁可少列，也不列幽灵）。
 *
 * @returns {string[]}
 */
function hostWatchToolNames() {
  try {
    const watch = readAutorestartWatch({});
    return Array.isArray(watch?.tools) ? watch.tools : [];
  } catch {
    return [];
  }
}

/**
 * 把 GET 的载荷**组装成一个函数**（路由与自检共用同一份口径）。
 *
 * ★ 数据来源的优先级（每一步都「只多不少」）：
 *   ① 运行时归属槽位（lib/packages.js）—— 宿主每轮探工具表算出来的那份，最新。
 *   ② 在线会话的宿主工具视图 —— 宿主此刻**真的**注册着的名字。
 *   ③ 落盘归属（tool-ownership.json / tool-owner-cache.json / tool-watch.json）—— 现场读不到时的兜底。
 *   ⇒ 三份**并集**：任何一份读不到都不影响另外两份 ⇒ **载荷永远不是空的**
 *     （空载荷 = 页面整页空，这是**注册表那代宿主**上「设置页/统计页为空」的直接原因）。
 *
 * @param {any} ctx 插件 context
 * @param {{agent?: any, getOwnership?: Function, dataDir?: string}} [options]
 * @returns {{ownership: object, restrictableNames: string[], diag: object}}
 */
export function buildSettingsPayload(ctx, options = {}) {
  let runtime = null;
  try {
    runtime = typeof options.getOwnership === 'function'
      ? options.getOwnership()
      : getRuntimeOwnership();
  } catch {
    runtime = null;
  }
  const live = scopedHostView(ctx, options.agent);
  const persisted = readPersistedOwnership({ dataDir: resolveRouteDataDir(ctx, options) });

  // ★★★ 2026-12-14（t5，用户拍板）：**工具全集 = 宿主完整注册表** ★★★
  //   以前这里借**一个**会话的作用域（t29 的「名单只允许一份」）⇒ 只看得到**全局层**那批
  //   （真机 114 条）⇒ 宿主自己那些**会话层**的工具（read / pwsh / terminal_* / job_* …
  //   真机 33 条）在**别的作用域**里 ⇒ 页面列不出来 ⇒ 用户搜不到、也管不着
  //   （用户报障：设置页缺 29 个工具）。
  //   ⇒ 现在并**所有在线会话**的作用域 = 宿主此刻的**完整注册表**
  //   （仍然是**一份**名单、来源仍然是宿主 —— 不新增第二份名单、不手写任何工具名）。
  // ★★★ 2026-12-14（t6，t5 复核 F1）：存在性判据 = **宿主此刻注册着的那批**。
  //   · 这份名单要覆盖**所有在线会话**（t5 的口径：宿主会话层那些工具
  //     —— job_* / get_goal / subagent … 真机 25 条 —— 在任何一个会话的**收窄后**视图里
  //     都看不见 ⇒ 少了这一半，页面就列不出它们 = 用户报障「设置页缺 29 个工具」）。
  //     ⇒ 这里取的是**宿主自己那份表**（累积的那份 + 插件这一轮的实时表 + 两份 watch）。
  //   · ★★ **幽灵剪枝**（F1 要求的机制）：累积的那份**只增不减** ⇒ 插件被停用/卸载后，
  //     它的工具名会永远被当成「存在」（用户能勾一个根本不存在的工具，统计页也不再标
  //     「已移除」）。⇒ 归属包**确证不在**（verdict='absent'）的那些工具名**剪掉**。
  //     ★ 只认「确证不在」：'unknown'（扫不动那个包）**不剪**（宁可留着，也不误杀）。
  //   ★ 复核意见里提的「改用 registry.epochNames（当前纪元的表）」在本机**不成立**：
  //     实测那一列是「当前会话**看得见**的那批」（真机 38 条），不是「注册着的那批」
  //     （真机 143 条）⇒ 拿它当判据会把上面那 25 条真实工具从页面上抹掉（t5 的老 bug）。
  const recordedNamesAll = [
    ...(runtime && Array.isArray(runtime.hostToolNames) ? runtime.hostToolNames : []),
    ...(persisted.hostToolNames || []),
    ...(runtime && Array.isArray(runtime.currentHostToolNames) ? runtime.currentHostToolNames : []),
    ...(persisted.currentHostToolNames || []),
    ...(persisted.watchToolNames || []),
    ...hostWatchToolNames(),
  ];
  // ★★★ 2026-12-14（t10，复核 F1）：剪枝判据换成「归属包**不在已安装清单**里」。
  //   · `owners` = 「工具 → 包」的**累积**映射（不被裁剪）——
  //     卸载过的包留下的归属还在里面 ⇒ 剪枝**看得见**它（这正是上一版漏掉的那一类）。
  //   · `hostOwners` = 宿主自带包的归属 ⇒ 那些工具**永不剪**
  //     （真机那 26 个会话层工具：job_* / present / glob / grep / goal_* / todo_write …）。
  //   · `installedPackages` = 已安装清单（包名）—— 读不到 ⇒ 不按「不在清单里」剪。
  // ★★★ 2026-12-14（t12，真机实测）：已安装清单**只认当前这一轮扫描**。
  //   ★ 以前这里是「本轮 ∪ 落盘那份」⇒ **曾经装过的包永远算「已安装」**
  //     ⇒ 剪枝第②条（归属包不在已安装清单里）**永远不成立**
  //     ⇒ 插件被**卸载**之后，它的工具永远留在页面上（真机：dsh-harness-one 卸了，
  //       feishu_doc_read / feishu_doc_write 还在载荷里 —— 148 条里占 2 条）。
  //     这跟当初「累积表只增不减」是**同一个病**，只是搬到了上一层。
  //   ⇒ 现在**只认当前这一轮**：
  //     · `options.getInstalledPackageNames` —— 自检注入的夹具（**唯一**的注入口）；
  //     · 否则**现场扫**（lib/tool-ownership.js 的 liveInstalledPackageNames，短 TTL 缓存）。
  //   ★ 本轮清单读不到（空）⇒ 一条都不按「不在清单里」剪
  //     （fail-open：宁可少剪，也不误杀真工具）。
  //   ★ **不与落盘那份并集**、**不认运行时槽位里那份**（那是启动时的快照，会过期）。
  const currentInstalledPackages = (() => {
    if (typeof options.getInstalledPackageNames === 'function') {
      const injected = options.getInstalledPackageNames();
      return Array.isArray(injected) ? injected : [];
    }
    return liveInstalledPackageNames();
  })();
  // ★★★ 2026-12-14（t13，复核 F1）：「宿主包清单**知不知道**」——
  //   ★ 扫宿主 app.asar 失败（宿主升级 / 换安装位置 / 权限变化）⇒ 那份
  //     「宿主自带包 ⇒ 永不剪」的排除名单**不可信** ⇒ 规则②（不在已安装清单里就剪）
  //     **整条不适用** ⇒ 否则 read/write/pwsh/present/job_*/goal_*/session_* 那 30 个
  //     真实宿主工具会被当成幽灵剪掉。
  //   ★ 口径：运行时槽位（最新一轮）说了算；槽位空 ⇒ 看落盘那份。
  const hostPackagesKnown = (() => {
    if (runtime && typeof runtime.hostPackagesKnown === 'boolean') return runtime.hostPackagesKnown;
    if (runtime && typeof runtime.hostPackageCount === 'number') return runtime.hostPackageCount > 0;
    if (persisted && typeof persisted.hostPackagesKnown === 'boolean') return persisted.hostPackagesKnown;
    return false;
  })();
  const ghostNames = ghostToolNames({
    hostPackagesKnown,
    owners: {
      ...(persisted.toolOwnersEverSeen || {}),
      ...(persisted.tools || {}),
      ...(persisted.hostPackageTools || {}),
      ...(runtime?.toolOwnersEverSeen || {}),
      ...(runtime?.tools || {}),
      ...(runtime?.hostPackageTools || {}),
    },
    hostOwners: { ...(persisted.hostPackageTools || {}), ...(runtime?.hostPackageTools || {}) },
    verdicts: { ...persisted.verdicts, ...(runtime?.verdicts || {}) },
    // ★★ **只给本轮那份**（不与落盘那份并集 —— 那正是幽灵剪不掉的根因）。
    installedPackages: currentInstalledPackages,
  });
  const recordedNames = recordedNamesAll.filter((name) => !ghostNames.has(name));
  const registry = hostCompleteRegistry(ctx, options.agent, { recordedNames });
  // ★★★ 2026-12-14（t13，复核 F1/F2/F3）：「**没有归属**」的工具**一律不剪**。
  //
  //   ★ 为什么**不**给它们补第二条判据（曾试过，被复核证伪 ⇒ 那段代码整个删掉了）：
  //     存在性判据能拿到的来源只有三类 —— 会话视图、插件这一轮的实时表、watch 表 ——
  //     **三类全是「可见集口径」**（宿主收窄收起来的工具，它们看不见），
  //     而宿主 app.asar 里那些注册在**别的 preset 作用域**下的工具
  //     （todo_write / web_search / web_fetch / workflow / subagent / subagent_fork …）
  //     **恰好落在可见集之外** ⇒ 拿「哪儿都看不见」当「不存在」⇒ 把真工具当幽灵剪掉。
  //     复核真机实测：list_agents / wait_agent / subagent_fork / todo_write /
  //     web_fetch / web_search / workflow **实调是活的**（UNOWNED ≠ 不存在）。
  //   ★ 结论：**没有非可见集口径的存在性来源** ⇒ 无归属工具一律不剪（宁可多列一条，
  //     也不误杀真工具）。守卫：⑲.6e / ⑲-T2 / ⑲-T3（钉死「无归属不许剪」）。
  //
  //   ★ 上面那条剪枝（ghostToolNames）遍历的是**有归属**的那些名字 ⇒ 这批不受影响。
  const completeNames = registry.names;
  const completeSet = new Set(completeNames);
  // ★ 来源标的是「这一轮有没有读到宿主此刻的表」—— 不是说名单里每个名字都是这一轮读到的。
  const namesSource = registry.source;
  // ★★ 收窄后可见集 = **另一个概念**（宿主此刻还看得见的那批）⇒ **单独一个字段**，
  //   不许与全集混用（拿它当全集 ⇒ 被收起的工具会被误标成「已移除」——正是 t5 要修的 bug）。
  const visibleNames = registry.visible;

  const keepInSnapshot = (map) => {
    const out = {};
    for (const [key, value] of Object.entries(map || {})) {
      if (completeSet.has(key)) out[key] = value;
    }
    return out;
  };
  // ★ 归属表/包归属也**按完整注册表过滤**：缓存里多出来的名字不许出现在任何输出或计数里
  //   （它们本来也不会显示，但「不出现在输出里」要由代码保证，不靠渲染层自觉）。
  const tools = keepInSnapshot({ ...persisted.tools });
  const hostPackageTools = keepInSnapshot({ ...persisted.hostPackageTools });
  const verdicts = { ...persisted.verdicts };   // verdict 按**包**，不是工具名，不过滤
  if (runtime && typeof runtime === 'object') {
    for (const [tool, pkg] of Object.entries(runtime.tools || {})) {
      if (typeof tool === 'string' && tool && typeof pkg === 'string' && pkg && completeSet.has(tool)) tools[tool] = pkg;
    }
    for (const [tool, pkg] of Object.entries(runtime.hostPackageTools || {})) {
      if (typeof tool === 'string' && tool && typeof pkg === 'string' && pkg && completeSet.has(tool)) hostPackageTools[tool] = pkg;
    }
    for (const [pkg, verdict] of Object.entries(runtime.verdicts || {})) {
      if (typeof pkg === 'string' && pkg && typeof verdict === 'string') verdicts[pkg] = verdict;
    }
  }

  // ★★ t52：历史四件（页面判「第一次出现」要用；见 OWNERSHIP_FIELDS 的说明）。
  //   原样带过去，**不按快照过滤** —— 历史是「以前见过哪些」，本就该比当前名单宽。
  const historyNames = (value) => (Array.isArray(value)
    ? value.filter((name) => typeof name === 'string' && name.trim())
    : []);
  const ownership = {
    degraded: runtime && runtime.degraded === true,
    // ★ 名单来源：'live' = 宿主此刻的**完整注册表**（跨作用域并集）；
    //   'unavailable' = 这一轮**没有**在线会话/宿主没给工具表 ⇒ 页面必须显示「快照不可用」，
    //   **不许**拿落盘缓存顶上（缓存里的名字可能是已卸载的幽灵）。
    namesSource,
    tools,
    hostPackageTools,
    // ★★ 工具全集 = **宿主完整注册表**（存在性判据：宿主**这一轮还注册着**它 —— 判据是
    //   「宿主此刻的会话视图 ∪ 宿主自己那份（覆写式的）工具表」；
    //   ★ **不是**「插件那份累积的落盘表」—— 累积表里的幽灵（已卸载插件的工具名）
    //     不再进这里，见上面 buildSettingsPayload 里那段说明）。
    hostToolNames: [...completeNames],
    // ★★ 「至少有一个在线会话看得见」的那批 = **另一个概念** ⇒ 单独一个字段。
    //   ★ 它是**所有在线会话 visible 的并集**（不是「此刻这个会话看得见」——
    //     真机：并集 144 条，而被借来那个会话自己只有 35 条）。
    //   ★ 两个概念不许混用：判「已移除」只认 hostToolNames；
    //     拿这份当全集 ⇒ 被收起的工具会被误标成「已移除」（t5 的 bug 就是这么来的）。
    visibleToolNames: [...visibleNames],
    verdicts,
    // ★★ t52：历史四件（页面与判定层用**同一份**历史判「新出现」）。
    knownToolNames: historyNames(runtime?.knownToolNames),
    previousToolNames: historyNames(runtime?.previousToolNames),
    renamedTools: runtime?.renamedTools && typeof runtime.renamedTools === 'object'
      && !Array.isArray(runtime.renamedTools)
      ? { ...runtime.renamedTools }
      : {},
    ambiguousTools: historyNames(runtime?.ambiguousTools),
  };

  // ★ 「可被收」名单：宿主给的那份最准；宿主给不了 ⇒ 用工具名全集减掉宿主保留名。
  //   （页面靠它认「收不掉」；拿不到就**一个都不标**，绝不当成「全都收不掉」。）
  //   ★ 口径顺序（2026-12-13，t2）：
  //     ① **注入**的那份（lib/index.js 给的是**这个会话**的口径 —— 最准）；
  //     ② 在线会话的宿主工具视图（认两条宿主线）；
  //     ③ 工具名全集 − 宿主保留名（最后兜底：宁可多标几个，也不把整页灰掉）。
  const injectedRestrictable = (() => {
    try {
      if (typeof options.getRestrictableNames === 'function') {
        const names = options.getRestrictableNames();
        if (Array.isArray(names)) {
          const out = names.filter((name) => typeof name === 'string' && name.trim());
          if (out.length) return out;
        }
      }
    } catch {
      /* 注入那一路读不到 ⇒ 走下一路 */
    }
    return null;
  })();
  const liveRestrictable = Array.isArray(live.view.restrictable)
    ? live.view.restrictable.filter((name) => typeof name === 'string' && name.trim())
    : [];
  // ★★ 2026-12-13（t29）：**其余名单必须是主名单的子集**（逐名过滤，多一个都不许）。
  //   ★ 同时**删掉那条「工具名全集 − 宿主保留名」兜底** —— 那是第三份名单来源
  //     （用户要求：不许任何兜底）。可收名单拿不到 ⇒ 就是**空数组**（页面据此一个都不标），
  //     而不是「拿全集减一下凑一份」。
  const rawRestrictable = injectedRestrictable && injectedRestrictable.length > 0
    ? injectedRestrictable
    : liveRestrictable;
  const restrictableNames = rawRestrictable.filter((name) => completeSet.has(name));

  // ★★ 2026-12-13（t28）：「**宿主不让收**」的**逐名名单** —— 由**判定层**给，本路由只负责递。
  //   ★ 以前页面自己算这份名单（(页面列出的工具) − restrictableNames）⇒ **两份不同源**
  //     （页面列出的 = runtime+live+persisted 并集；可收的 = 注入的那份）
  //     ⇒ 差集被撑大 ⇒ 真机上 12 个工具被误标成「DSH 不让藏」（加上锁死 3 个＝用户看到的 15）。
  //   ⇒ 现在页面直接用这一份（判定层算的，与可收名单**同一次计算**、同作用域）。
  //   ★ **null 与空数组含义不同**：
  //     null = 没拿到（判定层还没算过）⇒ 页面显示「判定层数据缺失」；
  //     []   = 判定层算过了，结论是 0 个 ⇒ 页面照实显示 0。
  //     **任何一种都不许退回相减**（相减就是那个误标的根因）。
  const judgedUnrestrictable = (() => {
    try {
      if (typeof options.getUnrestrictableNames === 'function') {
        const names = options.getUnrestrictableNames();
        if (names === null || names === undefined) return null;
        if (Array.isArray(names)) {
          return names.filter((name) => typeof name === 'string' && name.trim());
        }
      }
    } catch {
      /* 读不到 ⇒ 当「没拿到」（页面会标注数据缺失） */
    }
    return null;
  })();
  // ★ 判定层那份名单同样**必须是主名单的子集**：不在完整注册表里的名字不许出现在 payload
  //   （缓存/旧作用域多出来的名字，一旦出现在输出里就会被页面当成「真工具」）。
  const unrestrictableNames = judgedUnrestrictable === null
    ? null
    : judgedUnrestrictable.filter((name) => completeSet.has(name));

  const diag = {
    liveSource: live.source,
    liveError: live.error,
    liveKnown: Array.isArray(live.view.known) ? live.view.known.length : 0,
    liveVisible: Array.isArray(live.view.visible) ? live.view.visible.length : 0,
    liveRestrictable: liveRestrictable.length,
    injectedRestrictable: injectedRestrictable ? injectedRestrictable.length : 0,
    runtimePresent: Boolean(runtime),
    runtimeTools: runtime && runtime.tools ? Object.keys(runtime.tools).length : 0,
    runtimeHostToolNames: runtime && Array.isArray(runtime.hostToolNames) ? runtime.hostToolNames.length : 0,
    persistedDir: persisted.dir,
    persistedFiles: persisted.files,
    persistedNames: persisted.hostToolNames.length,
    persistedTools: Object.keys(persisted.tools).length,
    payloadTools: Object.keys(ownership.tools).length,
    payloadHostToolNames: ownership.hostToolNames.length,
    payloadRestrictable: restrictableNames.length,
    // ★ 2026-12-13（t28）：判定层那份「宿主不让收」的逐名名单（null = 没拿到）。
    //   ★ 排障时一眼能看出「页面那份名单是从哪来的、拿到没有」。
    payloadUnrestrictable: unrestrictableNames ? unrestrictableNames.length : null,
    // ★ 2026-12-13（t29）：名单口径的读数（排障时一眼看出「这一轮有没有快照、丢了多少」）。
    namesSource,
    // ★★ t5（2026-12-14）：全集 = 宿主**完整注册表**；可见集 = 收窄后可见集。
    //   两个概念各一个数 —— 排障时一眼能看出「全集有多大、其中多少此刻看得见」。
    completeNames: completeNames.length,
    visibleNames: visibleNames.length,
    registrySessions: registry.sessions,
    // ★ 只有「宿主自己的表」里才有、这一轮的会话视图里看不到的那几个（被收窄收起来的）。
    registryRecordedOnly: registry.recordedOnly ?? 0,
    // ★★ 2026-12-14（t13，复核 F1）：幽灵剪枝这一轮的读数 ——
    //   · hostPackagesKnown：**宿主包清单知不知道**（扫描失败 ⇒ 规则②整条不适用）。
    //   ★ **没有**「无归属工具被剪掉几个」这类读数了（t13 复核 F1）：
    //     那条判据整个删掉了 ⇒ 报一个恒为 0 / 与名单对不上的数**就是说谎**
    //     （复核实测：读数写着剪了 8 个，载荷里那 8 个一个不少）。
    //     「无归属工具一律不剪」这条决定的**理由**写在 buildSettingsPayload 里那段注释。
    hostPackagesKnown,
    // ★ 逐个作用域的读数（分清「压根没注册」与「注册了但被收窄收起来了」）。
    registryScopes: (registry.scopes || []).slice(0, 12),
    // ★ 兼容老字段名（还是「主名单的条数」，只是口径从「一个会话」变成「完整注册表」）。
    snapshotNames: completeNames.length,
    // 落盘/运行时归属里**不在完整注册表内**的名字个数（它们被丢掉，不显示、不计数）。
    droppedBySnapshot: (() => {
      const seen = new Set([
        ...(persisted.hostToolNames || []),
        ...((runtime && runtime.hostToolNames) || []),
      ]);
      let dropped = 0;
      for (const name of seen) if (!completeSet.has(name)) dropped += 1;
      return dropped;
    })(),
  };

  // ★★ 数据来源与新鲜度（2026-12-13，t10 审查 F4）★★
  //   页面必须能看出「这份名单是**哪一路**来的、是不是**上一次扫描的快照**」，
  //   否则用户看到一份旧名单却以为它是此刻的。
  const provenance = buildProvenance({ live, runtime, persisted, ownership, namesSource });
  diag.provenance = provenance;

  return { ownership, restrictableNames, unrestrictableNames, judgedUnrestrictable, namesSource, diag, provenance };
}

/**
 * 载荷的「来源 + 新鲜度」标注（F4）。
 *
 * ★ 这一段要回答三个问题，缺一个页面就会说谎：
 *   ① 工具名**从哪一路**来的（宿主此刻的在线会话 / 宿主工具视图 / 落盘那份）。
 *   ② 归属（工具 → 包）是**此刻算的**还是**上一次扫描的快照**。
 *   ③ 快照**有多旧**（扫描时刻 + 距今多久）⇒ 页面据此显示「这是旧数据」。
 *
 * @param {{live: object, runtime: object|null, persisted: object, ownership: object}} input
 * @returns {object} 载荷里的 provenance 段
 */
export function buildProvenance({ live, runtime, persisted, ownership, namesSource } = {}) {
  // ★★ 2026-12-13（t29）：**名单只有一份**（快照派生）。以前这里会列出
  //   runtime / session / persisted 三路 —— 那正是「多份并存」的自白书。
  //   ⇒ 现在只有两档：'session' / 'host-view'（在线会话的宿主工具视图），
  //     拿不到就是 'unavailable'（页面据此显示「快照不可用」）。
  const namesFrom = [];
  const source = namesSource
    ?? (live && live.view && Array.isArray(live.view.known) && live.view.known.length > 0
      ? (live.source === 'session' || live.source === 'session-list' ? 'session' : 'host-view')
      : null);
  if (source) namesFrom.push(source);
  else namesFrom.push('unavailable');
  const scannedAt = typeof persisted?.scannedAt === 'string' ? persisted.scannedAt : '';
  const ageMs = scannedAt ? Date.now() - Date.parse(scannedAt) : null;
  const stale = ageMs === null ? true : ageMs > 10 * 60 * 1000;
  // ★ 名单本身是不是**此刻**的（2026-12-13，t13 审查 R2-F4）：
  //   'runtime' = 宿主此刻的运行时归属槽位；'session' = 在线会话的宿主工具视图；
  //   'host-view' = 宿主工具视图；'persisted' = 上一次扫描落盘的那份。
  //   ⇒ 名单里有前三种之一 ⇒ **名单是此刻的** ⇒ 页面**不许**说「不是宿主此刻的工具表」
  //     （那时候只有**归属映射**可能是旧的，见 ownershipFrom）。
  // ★★ 2026-12-13（t39）：**标签与判据对齐**。t29 把来源标签换成了 `live`，
  //   但这里的判据还认 session / host-view ⇒ 真机上出现 `namesFrom=["live"]` 却 `namesLive=false`
  //   的自相矛盾（页面据此说「不是此刻的工具表」，与事实相反）。
  //   ⇒ 「此刻」= live / session / host-view 三者之一；只有 unavailable 才是「没有此刻的名单」。
  const namesLive = namesFrom.some((n) => n === 'live' || n === 'session' || n === 'host-view');
  const ownershipFrom = runtime && typeof runtime === 'object' ? 'live' : 'snapshot';
  return {
    // ★ 工具名从哪一路来的（按可信度从高到低；页面照这个顺序显示）。
    namesFrom,
    // ★ 名单是不是此刻的（true = 名单来自宿主此刻；false = 名单只来自落盘那份）。
    namesLive,
    // ★ 归属是哪一份：**只有两档**，与真实读法一一对应 ——
    //   'live'    = 宿主此刻算出来的（运行时归属槽位在场）；
    //   'snapshot' = 上一次扫描落盘的那份（<dataDir>/tool-ownership.json）。
    ownershipFrom,
    // ★ 快照的扫描时刻 + 距今多久（ms；没有就是 null = 不知道）。
    scannedAt,
    ageMs,
    // ★ 旧不旧（**说的是那份落盘快照**）：超过 10 分钟算旧
    //   （宿主每轮重算一次归属，10 分钟是「肯定不是此刻的」的保守线）。
    stale,
    // ★ 人话版的说明（页面直接显示，不需要再翻译一遍）。
    //   ★ 只说**归属**那份旧不旧 —— 名单可能是此刻的（见 namesLive），
    //     把整份名单说成旧的会与事实相反（2026-12-13，t13 审查 R2-F4）。
    note: ownershipFrom === 'snapshot'
      ? '这份归属来自上一次扫描的快照，不是宿主此刻算出来的。'
      : '这份归属是宿主此刻算出来的。',
    // ★ 宿主包归属那部分的**自证**（别和「扫描失败」混为一谈 —— 见
    //   docs/measurements/2026-12-13-宿主包扫描实情.md）：
    //   count = 宿主自带包映射的条数；packages = 扫到的宿主自带包个数；
    //   source = 扫的那份 app.asar 路径；error = 扫描有没有出错（null = 没有）。
    hostPackageTools: Object.keys(ownership?.hostPackageTools || {}).length,
    hostPackages: persisted?.hostPackages ?? 0,
    hostPackageSource: persisted?.hostPackageSource || '',
    hostPackageError: persisted?.hostPackageError ?? null,
    hostPackagesKnown: persisted?.hostPackagesKnown !== false,
  };
}

/**
 * 把「这一轮取数链上的读数」落盘（诊断用）。
 *
 * ★ **没有明确目录就不写**（2026-12-13，t10 审查 F1）：
 *   dataDir 为空 ⇒ 直接返回 null，**一个字都不写**。
 *   ⇒ 自检脚本（假 ctx、没有自己的配置）因此**碰不到生产目录**；
 *     真机（宿主给了自己的 dataDir）照常写诊断。
 *   ★ 落盘位置 = 插件自己的状态目录（`<dataDir>/settings-route-diag.json`）——
 *     **不写进插件仓**（那是源码，会被 git 管、会被发版）。
 * ★ 写失败**不许**抛错（诊断是辅助，不是主链）。
 *
 * @param {string|null} dataDir 插件状态目录（没有 ⇒ 不写）
 * @param {object} readings 这一轮的读数
 * @param {string} [fileName] 诊断文件名（默认 settings-route-diag.json）
 * @returns {string|null} 写到哪个文件；没写 ⇒ null
 */
export function writeSettingsRouteDiag(dataDir, readings, fileName = 'settings-route-diag.json') {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return null;
  try {
    const dir = dataDir.trim();
    const file = path.join(dir, fileName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...readings }, null, 2) + '\n', 'utf8');
    return file;
  } catch {
    return null;
  }
}


/**
 * 写入白名单：与 lib/policy.js 的 LOCAL_CONFIG_KEYS **同一份**（就那两个键），别的键一律不收。
 * （抄 dsh-before-code/src/settings-route.js:27-40 的 WRITABLE_KEYS 写法。）
 */
export const WRITABLE_KEYS = Object.freeze([...LOCAL_CONFIG_KEYS]);

/**
 * 归属表载荷的字段（页面那份 runtimeOwnership 的形状）。
 *
 * ★ 前六个是「这一轮算出来的表」（2026-12-04 task-9）：
 *     tools            工具 → 包（归属判定）
 *     hostPackageTools 宿主自带包的工具
 *     hostToolNames    **宿主此刻注册着的工具名**（页面的名单就是它）
 *     verdicts         包名 → owner/absent/unknown
 *     degraded         宿主这次算归属时是不是降级的
 *     namesSource      这份名单的来源（live / unavailable）
 *   其余字段（stats / diagnostics / unmapped …）页面一个都不读，**不挂上去** ——
 *   路由是同源 HTTP 响应，带的东西越少越好。
 *
 * ★★ 2026-12-13（t52，用户报障）：**再加四份「历史」** ——
 *   knownToolNames / previousToolNames / renamedTools / ambiguousTools。
 *   ★ 为什么必须有：判定层判「这个工具是不是**第一次出现**」靠的就是它们
 *     （lib/packages.js 的 renameContextOf）。浏览器半侧拿不到 ⇒ 页面判不出
 *     「新出现」⇒「新出现的工具默认」那个开关在页面上**完全不起作用**
 *     （页面一律显示成勾上，判定层却按开关收着 ⇒ 两边各说各话；
 *       用户一保存，开关的意图就被写没了）。
 *   ⇒ 宿主把它算好的那四份**原样带过去** ⇒ 页面与判定层用**同一份历史**判。
 */
export const OWNERSHIP_FIELDS = Object.freeze([
  'degraded', 'namesSource', 'tools', 'hostPackageTools', 'hostToolNames', 'verdicts',
  'knownToolNames', 'previousToolNames', 'renamedTools', 'ambiguousTools',
  // ★★ t5（2026-12-14）：**收窄后可见集** —— 与「工具全集」**两个概念**，
  //   各自占一个字段（不许合并、不许互相顶替）：
  //     hostToolNames    = 宿主**完整注册表**（存在性判据：宿主此刻还注册着它）
  //     visibleToolNames = **收窄后可见集**（宿主此刻还看得见的那批）
  'visibleToolNames',
]);

/**
 * 把宿主此刻的归属表整理成「页面能直接用」的形状。
 *
 * 缺什么补什么，形状永远是那五个键 ⇒ 浏览器侧不用到处判空。
 *
 * @param {object|null|undefined} source lib/packages.js 槽位里的那份
 * @returns {{degraded: boolean, tools: object, hostPackageTools: object, hostToolNames: string[], verdicts: object}}
 */
export function pickOwnership(source) {
  const out = {
    degraded: false,
    // ★ 名单来源（t29）：'live' = 在线会话的宿主工具视图；'unavailable' = 这一轮没有快照。
    namesSource: 'unavailable',
    tools: {},
    hostPackageTools: {},
    hostToolNames: [],
    // ★★ t5：收窄后可见集（**另一个概念**，不许与 hostToolNames 混用）。
    visibleToolNames: [],
    verdicts: {},
    // ★★ t52：历史四件（页面判「新出现」要用；见 OWNERSHIP_FIELDS 的说明）。
    knownToolNames: [],
    previousToolNames: [],
    renamedTools: {},
    ambiguousTools: [],
  };
  if (!source || typeof source !== 'object') return out;
  if (source.degraded === true) out.degraded = true;
  if (source.namesSource === 'live') out.namesSource = 'live';
  if (source.tools && typeof source.tools === 'object') out.tools = source.tools;
  if (source.hostPackageTools && typeof source.hostPackageTools === 'object') {
    out.hostPackageTools = source.hostPackageTools;
  }
  if (Array.isArray(source.hostToolNames)) {
    out.hostToolNames = source.hostToolNames.filter((n) => typeof n === 'string' && n.trim());
  }
  // ★★ t5：收窄后可见集原样带过去（**与全集分开**：判「在不在」只认 hostToolNames）。
  if (Array.isArray(source.visibleToolNames)) {
    out.visibleToolNames = source.visibleToolNames.filter((n) => typeof n === 'string' && n.trim());
  }
  if (source.verdicts && typeof source.verdicts === 'object') out.verdicts = source.verdicts;
  // ★★ t52：历史四件原样带过去（页面与判定层要用**同一份**历史判「新出现」）。
  if (Array.isArray(source.knownToolNames)) {
    out.knownToolNames = source.knownToolNames.filter((n) => typeof n === 'string' && n.trim());
  }
  if (Array.isArray(source.previousToolNames)) {
    out.previousToolNames = source.previousToolNames.filter((n) => typeof n === 'string' && n.trim());
  }
  if (source.renamedTools && typeof source.renamedTools === 'object' && !Array.isArray(source.renamedTools)) {
    out.renamedTools = { ...source.renamedTools };
  }
  if (Array.isArray(source.ambiguousTools)) {
    out.ambiguousTools = source.ambiguousTools.filter((n) => typeof n === 'string' && n.trim());
  }
  return out;
}

/** 抄自 dsh-before-code/src/settings-route.js:61-67。 */
const safeGet = (ctx, key) => {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key];
  } catch {
    return undefined;
  }
};

/**
 * 取**宿主的准入闸**（host admission gate）—— 问宿主自己那道，不自己造第二套登录。
 *
 * ★ 宿主有两代授权层，**两把锁的形状不一样，但语义是同一件事**：
 *   ① 老锁 `connection.requestRejection(request)`
 *      —— 宿主**第一代**授权层：先过宿主自己的 Host/Origin 围栏，再过宿主的浏览器登录。
 *      返回 **403 / 401** 表示这个请求**不被接纳**，返回 **undefined** 表示放行。
 *      （宿主侧实现见 dsh 的 client-connection：`admit()` 里
 *      `isTrusted` 不过 ⇒ 403；没有已认证的浏览器会话也没有 API 凭据 ⇒ 401。）
 *   ② 新锁 `connection.admit(request)`
 *      —— 宿主**第二代**授权层：**同一份**判定，但返回的是结构体
 *      `{ rejection: 401 | 403 }`（拒）或 `{ peer: … }`（放行）。
 *      ★ 这两把锁**不是**两套语义，是同一份判定的两种返回形状 —— 别自己另编一套映射。
 *
 * ★ 为什么要有两把（版本故事；**具体版本范围只写在 package.json 的 engines.dsh 里**，这里不重复）：
 *   · 老锁那代宿主**没有统一授权层** —— 只有它自己的 /api 走围栏，
 *     裸 webServer 上的 exact 路由它**根本看不到** ⇒ 这条路由**必须自己拦**：
 *     去问宿主那道闸，把它的答复原样回给客户端。
 *   · 新锁那代宿主**自己加了统一授权层**（默认所有网页接口都要授权），
 *     同时把老锁换成了新锁 ⇒ 问它同一件事即可，语义一样。
 *   · 两把都没有 ⇒ 没有闸可问 ⇒ 一律 503 拒绝（fail-closed）。
 *
 * ★ 选择顺序**写死**：老锁优先、新锁次之、都没有就拒绝。
 *   为什么老锁优先：宿主同一代里两把可能**同时**存在，
 *   而老锁的返回形状更简单（直接是状态码），行为与本插件接入之初**完全一致** ⇒ 不动它。
 *
 * ★ 为什么这道闸是关键（2026-12-10，市场维护者在 PR #22000 合并后加的警示）：
 *   本插件的设置路由是注册在**裸 webServer** 上的 exact 路由，
 *   而宿主自己的围栏长在 `/api` 前缀上 ⇒ **exact 路由它根本看不到**
 *   ⇒ 宿主开着登录时，没会话的客户端照样能读设置、还能改配置。
 *   修法是**问宿主已经在跑的那一道**（抄 dshmarket/src/http.ts 的同一招），
 *   **不是**自己再造一套登录 —— 两套登录迟早对不上。
 *
 * ★ 为什么**每次请求现取**（不是注册路由时取一次）：
 *   插件 apply 的时机比宿主的 connection 服务早（跟 webServer 一样，
 *   注册路由那段本来就写了 30 次重试）。注册时取一次，碰上服务还没到，
 *   拿到的就是永久的 undefined ⇒ 门锁永远是「没有」⇒ 要么全拒、要么全放。
 *   每次现取，后到的服务**立刻**生效（抄 dshmarket #729 的那条教训：
 *   「服务没到」与「没有这道闸」曾经长得一模一样，把洞藏住了）。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @returns {((request: any) => number|undefined)|undefined}
 *   准入闸：调用它 ⇒ **undefined / null** 表示放行，**其它任何值**都表示拒绝
 *   （状态码由调用处取；形状不认识的一律当拒绝 —— fail-closed）。
 *   宿主两把锁都没有时返回 undefined（调用处据此 503 拒绝）。
 */
export function resolveHostGate(ctx) {
  // ★ 用**宽松取法**拿 connection 服务（见 optionalService 的说明）：
  //   严格取法在提供方不在 active 状态时会抛错 ⇒ 一抛错就整条路由 503。
  const connection = optionalService(ctx, 'connection');
  if (!connection) return undefined;

  // ① 老锁优先（宿主第一代授权层）：requestRejection(request) → number | undefined
  if (typeof connection.requestRejection === 'function') {
    // ★ 保留 connection 作为 this（宿主那道闸读的是它自己的 trustedHosts / 浏览器登录态）。
    // ★ 两把锁拿到的**是同一个请求对象**（原始 Node 请求）——
    //   宿主「注册表」那代的准入只读 headers（host / sec-fetch-site / origin 三个头），
    //   新旧两代锁读的都是那几个头 ⇒ 不需要、也不该再整形（整形那套已被真机否证，见上面那段）。
    return (request) => {
      try {
        const status = connection.requestRejection(request);
        noteGateDecision('requestRejection', String(status));
        return status;
      } catch (error) {
        noteGateDecision('requestRejection-threw', String(error && error.message ? error.message : error));
        return 403;
      }
    };
  }

  // ② 新锁（宿主第二代授权层）：admit(request) → { rejection: number } | { peer: … }
  if (typeof connection.admit === 'function') {
    return (request) => {
      let result;
      try {
        // ★★★ 这里**会抛**（真机复现，2026-12-13T01:30:14Z；
        //     根因结论 + 证据：**RC-2026-1213-01**，原始栈逐字记在
        //     docs/measurements/2026-12-13-403取证.md；
        //     那次实测的机器名只留在**不进包**的根因账本 docs/measurements/root-causes.md 里）：
        //   Error: cannot get property "connection.authentication" without inject
        //     at Object.get (cordis/lib/index.js:136:99)
        //     at Proxy.admit (dsh-client-connection/lib/index.js:422:15)
        //   **原始栈逐字记在 docs/measurements/2026-12-13-403取证.md**（含请求事实与复现步骤）。
        //
        //   机制（三条宿主源码，逐条可核对）：
        //   ① 宿主只在**注入作用域**里声明那个服务 ——
        //      dsh-client-connection/lib/index.js:740 `ctx.inject(["connection.authentication"], …)`
        //      ⇒ 别的作用域读它 ⇒ cordis 抛「without inject」。
        //   ② `admit()` 读的是**服务代理**上的属性（同文件 :422 `this.authentication.authenticate(request)`）。
        //   ③ 代理按**使用点（调用方所在作用域）**再解析那个属性 ——
        //      cordis/lib/index.js:136（createTraceable 的 get 陷阱）
        //      ⇒ 调用方是插件自己的作用域（从没声明过它）⇒ 抛错。
        //   ⇒ 插件从自己的作用域问这道闸**调不通**（fail-closed ⇒ 403 ⇒ 两页都空）。
        //   ⇒ 真正的解法不是「换个形状问」，而是**别问第二遍**：
        //     宿主已经准入过的请求，webServer 会把 peer 作为 handler 的**第三个参数**递进来
        //     （dsh-host-webserver/src/index.ts：`await responder.handler(req, res, admission.peer)`）
        //     ⇒ peer 在手 = 宿主已经放行 ⇒ 直接放行（见下面的 handler）。
        result = connection.admit(request);
      } catch (error) {
        // ★ 闸自己抛错 = 它**没有准入**任何东西 ⇒ 当拒绝（fail-closed）。
        noteGateDecision('admit-threw', String(error && error.message ? error.message : error));
        return 403;
      }
      if (result === undefined || result === null) return undefined;
      if (typeof result === 'object') {
        if ('rejection' in result) {
          const status = result.rejection;
          noteGateDecision('admit-rejected', String(status));
          // ★ 状态码不合法（不是整数 / 不在 4xx-5xx）⇒ 仍按拒绝处理，用 403 答复。
          return (Number.isInteger(status) && status >= 400 && status <= 599) ? status : 403;
        }
        if ('peer' in result) {
          noteGateDecision('admit-allowed', '');
          return undefined;   // 宿主认了 ⇒ 放行
        }
      }
      // ★ 形状不认识 ⇒ 不猜、不放行（fail-closed）。
      noteGateDecision('admit-unknown-shape', Object.prototype.toString.call(result));
      return 403;
    };
  }

  // ③ 两把都没有 ⇒ 没有闸可问（调用处 503 拒绝）
  return undefined;
}

/**
 * 读本插件 **package.json 里的 `engines.dsh`**（宿主版本范围的**唯一来源**）。
 *
 * ★ 为什么现读、绝不写死（2026-12-10，t7）：
 *   版本号一旦在这份代码里写死，就和 package.json 的 engines.dsh 变成**两个来源** ——
 *   改了一个忘了另一个，日志就会把人引到错的版本上。
 *   （上一版就写着「宿主需要 DSH ≥ 某个写死的版本」，而**新版本**起宿主恰恰把
 *   requestRejection 换成了 admit() ⇒ **照那句话升宿主，门锁反而整段没了** —— 因果说反了。）
 *   ⇒ 版本范围只从 package.json 现读；读不到就说读不到，**不猜、不写死**。
 *
 * ★ 读不到 / 没有 / 不是字符串 ⇒ 返回 undefined，**不抛错**：
 *   这只是一句日志里的说明，读不到它绝不能让插件加载失败。
 *
 * @returns {string|undefined} engines.dsh 的**原值**（含比较符）；读不到 ⇒ undefined
 */
export function readHostEngineRange() {
  try {
    // ★ ../package.json ＝ 插件根下的那个（lib/ 的上一层），装成 npm 包时也一样在。
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw);
    const range = pkg?.engines?.dsh;
    return typeof range === 'string' && range.trim() !== '' ? range : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 门锁缺失时那句话里的「宿主版本要求」说明。
 *
 * ★ 读得到 ⇒ 把 package.json 的 engines.dsh **原值**写出来（含比较符，别改写）。
 * ★ 读不到 ⇒ **不给版本号**，只说去哪儿看 —— 宁可少说一句，
 *   也不能说一句错的（上一版就是把版本说反了）。
 *
 * @returns {string}
 */
export function describeHostRequirement() {
  const range = readHostEngineRange();
  return range
    ? `本插件要求的宿主版本范围：DSH ${range}（来自 package.json 的 engines.dsh）`
    : '本插件要求的宿主版本范围见 package.json 的 engines.dsh（这里读不到，就不给版本号）';
}

/** 抄自 dsh-before-code/src/settings-route.js:70-80。 */
export function resolveConfigEditor(ctx) {
  const direct = safeGet(ctx, 'configEditor');
  if (direct && typeof direct.edit === 'function') return direct;
  try {
    const service = ctx?.configEditor;
    if (service && typeof service.edit === 'function') return service;
  } catch {
    /* ignore */
  }
  return null;
}

/** 抄自 dsh-before-code/src/settings-route.js:83-100。 */
export function findOwnEntry(editor, packageName) {
  let entries = [];
  try {
    entries = typeof editor.entries === 'function' ? editor.entries() : [];
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const options = entry.options && typeof entry.options === 'object' ? entry.options : null;
    for (const candidate of [options ? options.id : undefined, entry.patchId, entry.id]) {
      if (candidate === undefined || candidate === null) continue;
      if (String(candidate) === packageName) return entry;
    }
  }
  return null;
}

/**
 * 找回「我们自己这一行」的配置条目。
 *
 * ★ 抄 dsh-before-code/src/index.js:470-493 的 findOwnEntry：
 *   先按条目清单找（entry.options.id / patchId / id 三种都认），
 *   找不到再兜底 `ctx.fiber.entry`（宿主把条目直接挂在 fiber 上的旧路径不丢）。
 */
export function resolveOwnEntry(ctx, editor, packageName) {
  const found = findOwnEntry(editor, packageName);
  if (found) return found;
  try {
    return ctx?.fiber?.entry;
  } catch {
    return undefined;
  }
}

/** 抄自 dsh-before-code/src/settings-route.js:102-110（只接受本机回环）。 */
const isLoopback = (req) => {
  const remote = req?.socket ? req.socket.remoteAddress : undefined;
  return (
    remote === undefined
    || remote === '127.0.0.1'
    || remote === '::1'
    || remote === '::ffff:127.0.0.1'
  );
};

/**
 * 把宿主下发的配置拆成**真值**（volatile 叶子在宿主那边是 `{ get() }` 盒子，不是值本身）。
 *
 * ★ 拆法与宿主 dsh-settings 的 plainConfig、lib/index.js 的 plainConfig 一致：
 *   盒子（带 get()）⇒ 现问宿主拿值；数组 ⇒ 逐个拆；普通对象 ⇒ 逐键拆。
 *   ★ 为什么这页要自己拆一份：路由是**插件进程**里的，它拿得到 `ctx.config`（带盒子的那份），
 *   而插件入口（lib/index.js）那份 plainConfig 不导出给路由用；
 *   拆法只有一种（盒子就是盒子），三处写法一样，不是两套口径。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
const plainConfig = (value) => {
  if (Array.isArray(value)) return value.map((item) => plainConfig(item));
  if (value && typeof value.get === 'function') return plainConfig(value.get());
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainConfig(item)]));
  }
  return value;
};

/**
 * 宿主**此刻生效**的那份配置（null = 这条路由读不到）。
 *
 * ★★ 2026-12-13（t52，用户报障的真根因）：路由的 GET 以前回的是 `cached`
 *   （= options.current = **插件装载那一刻**的 normalized）。
 *   而保存常常走**宿主表单通道**（hiddenTools 是 volatile 字段 ⇒ 表单能写），
 *   那条路**不经这条路由** ⇒ `cached` 永远停在装载时的旧值
 *   ⇒ 用户取消勾选并保存后，重开设置页又变回勾上（偏好被真的吃掉）。
 *   ⇒ 现在读 `ctx.config`（volatile 盒子 ⇒ 现问宿主）⇒ 回的永远是**此刻生效**那份。
 *
 * @param {object} ctx 插件上下文
 * @returns {object|null}
 */
const readLiveConfig = (ctx) => {
  try {
    // ★★★ 2026-12-13（t58 F4 blocker）：**权威配置在 `ctx.fiber.config`** ——
    //   cordis 把插件的**原始配置**挂在 fiber 上（app.asar @deepseek-ai/cordis/src/fiber.ts：
    //   `this.config = config`；volatile 更新时**保留同一份引用** ⇒ 那几个 `{ get() }`
    //   盒子读到的就是**此刻**的值）。
    //   ★ 为什么以前读不到：`ctx.config` 在两代宿主上**通常不存在** ——
    //     配置是 `apply(ctx, config)` 的**第二个参数**，不是 ctx 上的字段；
    //     以前只读 `ctx.config` ⇒ 生产上永远读不到 ⇒ 路由回的是装载那一刻的旧值
    //     （这正是 t52 那条「重开看到旧值」的病根）。
    //   ⇒ 先读 fiber 那份（权威），再退回 `ctx.config`（万一某个宿主放在那儿）。
    const raw = ctx?.fiber?.config ?? ctx?.config;
    if (!raw || typeof raw !== 'object') return null;
    const flat = plainConfig(raw);
    if (!flat || typeof flat !== 'object') return null;
    // ★ undefined 的叶子**不在这儿剔**（2026-12-13，t58 F4b）：
    //   合并之后统一走 normalizeConfig（lib/policy.js）—— 那边才是「没配就取默认值」
    //   的**唯一**口径（`!== false` / nameListOrDefault）⇒ 一个机制，不两套。
    return flat;
  } catch {
    return null;
  }
};

/**
 * 这一轮该往哪个目录**写设置快照**。
 *
 * ★★ 与「读归属」那份**故意不同**（2026-12-13，t58 F7 blocker）：
 *   读：默认那一份（不读就读不到）；
 *   写：**必须有明确的目录**才写 ⇒ 没有就**不写**（只走内存）。
 *   ★ 为什么：自检/探针的假 ctx 没有自己的目录 ⇒ 若写也走默认口径，
 *     就会把**假读数**写进生产目录（与 t10 F1 的诊断口径同一条规矩）。
 *
 * @param {any} ctx 插件 context
 * @param {{dataDir?: string}} [options]
 * @returns {string|null} 能写的目录；不该写 ⇒ null
 */
export function resolveSnapshotDir(ctx, options = {}) {
  const explicit = typeof options.dataDir === 'string' ? options.dataDir.trim() : '';
  if (explicit) return explicit;
  try {
    // ★ 用户自己配的 dataDir 也算「明确」（插件的落盘归属就在那儿）。
    const live = readLiveConfig(ctx);
    const configured = live && typeof live.dataDir === 'string' ? live.dataDir.trim() : '';
    if (configured) return configured;
  } catch {
    /* 读不到 ⇒ 不写 */
  }
  return null;
}

/** 抄自 dsh-before-code/src/settings-route.js:112-128。 */
const readJsonBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 256 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (raw.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });

/**
 * 值形状校验：hiddenTools 是**字符串数组**；defaultNewToolResident（2026-12-26 t1 起路由也真正接收）是**布尔**。
 * （抄 dsh-before-code/src/settings-remote.js:315-320 的 validate() 那一段。）
 * @returns {string} 出错时的说明；没问题返回空串。
 */
function badValue(changes) {
  for (const key of Object.keys(changes)) {
    const value = changes[key];
    if (key === 'defaultNewToolResident') {
      if (typeof value !== 'boolean') return `${key} must be a boolean`;
      continue;
    }
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      return `${key} must be a list of strings`;
    }
  }
  return '';
}

/**
 * 宿主**此刻**注册着的工具名 —— 校验提交的工具名单用（2026-12-05 task-35）。
 * ★ 三条纪律（为什么这么定）：
 *   ① **只用实时来源**：宿主自己的**工具视图**（经 lib/host-tools.js 适配层读：
 *      老宿主走 `tools.view(scope)`、新宿主走注册表的 `getAll`）+ 归属表里
 *      那份实时宿主工具表（`getRuntimeOwnership().hostToolNames` —— 它每轮按实时
 *      工具表重算，见 lib/index.js 的 refreshOwnerFromLiveTable）。
 *      **绝不**用产物里烘的那份（lib/client.js 的 `__DT_OWNERSHIP__`）：
 *      那份是「构建那台机器的磁盘状态」，装到别的机器上就是错的 ——
 *      2026-12-05 那次事故的根就在这儿（页面显示 191 条、真表 74 条）。
 *   ② **只多不少**：几路取**并集**。现场那一路（宿主工具视图）看不到
 *      **发布层**的工具（ops_* 全在发布层），归属表那一路看得到；
 *      只看一路会把「真有的工具」误判成「不存在」⇒ 用户就存不下去。
 *   ③ **读不到就说读不到**：读不到**不许**当成「宿主没有这些工具」，
 *      也不许当成「随便写」。
 *
 * ★ 为什么宿主那一路走适配层（2026-12-12，宿主注册表那代）：
 *   新一代宿主把 `tools.view / tools.schemas / tools.executable` **整个删了**
 *   （换成注册表接口）⇒ 本文件**不许**再直接问宿主要工具表 ——
 *   一问就抛错，一抛错这道闸就永远 503（用户再也存不了设置）。
 *   口径统一交给 lib/host-tools.js（它同时认两条线），本文件只认它返回的形状。
 *   ★ 版本范围只有一个来源（package.json 的 engines.dsh）—— 这里不写死任何版本号。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @param {object} [options]
 * @param {Function} [options.getToolNames] 自检注入口：返回工具名数组（返回 null / 抛错 = 读不到）
 * @param {any} [options.agent] 会话作用域（老宿主那线要它；没有就当全局视图读）
 * @returns {{readable: boolean, hasToolService: boolean, names: Set<string>, sources: string[], reason: string}}
 */
export function readLiveToolNames(ctx, options = {}) {
  const names = new Set();
  const sources = [];
  let readable = false;

  const take = (source, list) => {
    if (!Array.isArray(list)) return;
    readable = true;
    sources.push(source);
    for (const item of list) {
      const name = typeof item === 'string' ? item : (item && item.name);
      if (typeof name === 'string' && name.trim()) names.add(name);
    }
  };

  // ① 注入口（自检用；返回 null / 抛错 = 这一路读不到）
  if (typeof options.getToolNames === 'function') {
    try {
      take('injected', options.getToolNames());
    } catch {
      /* 这一路读不到 */
    }
  }

  // ② 宿主自己的工具视图（**经适配层**读：老线 view / 新线注册表 getAll）
  //   ★ 本文件不再直接调用宿主已删除的接口（tools.schemas / tools.view / tools.executable）；
  //   认线、认字段、fail-open 全在 lib/host-tools.js 里 —— 本文件只认它返回的形状。
  //   ★★ 2026-12-13（t2）：**借一个在线会话的作用域**（scopedHostView）——
  //   0.3.x 上未作用域地读工具表会抛 TOOL_REGISTRY_UNAVAILABLE ⇒ 这一路读空 ⇒
  //   写盘前的名单校验 fail-closed（503）⇒ **用户存不了设置**。
  const view = scopedHostView(ctx, options.agent).view;
  // ★ 判据用 `source`（不是 `line`）：适配层有一条「极老宿主」的退化兜底
  //   （既没有 view 也没有 getAll，只有 schemas）—— 那一条 source='schemas'，
  //   读出来的名字**照样算数**（只是来源换了）；source='none' 才是真读不到。
  if (view && view.source && view.source !== 'none') {
    // known = 宿主「知道」的全集（老线 = knownNames ∪ visible ∪ restrictable，
    // 新线 = 全量目录 ∪ 本会话可见）⇒ 这一路永远只多不少。
    // ★ 读不出来（宿主抛错、且一个名字都没拿到）⇒ **不算读到**（readable 仍为 false）
    //   ⇒ 校验走 fail-closed（503 拒绝写入），跟以前「读不到就拒绝」一个口径。
    if (view.known.length > 0 || !view.error) {
      take(`host-tool-view:${view.source}`, view.known);
    }
  }

  // ③ 归属表里那份实时宿主工具表（含发布层那一批）
  try {
    const ownership = getRuntimeOwnership();
    if (ownership && Array.isArray(ownership.hostToolNames)) {
      take('runtime-ownership', ownership.hostToolNames);
    }
  } catch {
    /* 读不到 */
  }

  return {
    readable,
    hasToolService: Boolean(ctx && ctx.tools),
    names,
    sources,
    reason: readable
      ? ''
      : '宿主没有给出可读的工具表（宿主工具视图与运行时归属表都读不到）',
  };
}

/**
 * 核对提交的工具名，**报出**哪些当前不在宿主工具表里（2026-12-13，t35，**用户裁决**）。
 *
 * ★★ 口径改过（用户拍板，2026-12-13）：**一个名字都不许删**。
 *   以前这里是「整份拒绝」（400 unknown-tool）⇒ 用户在设置页存不进去；
 *   中间试过「剔除不在表里的」⇒ **也不行**：那些「这轮没加载」的名字代表
 *   **用户的隐藏偏好**（用户不想看到那个工具）—— 插件这轮没加载 ≠ 用户改主意了。
 *   删掉它们 ⇒ 以后那个插件再加载时，这些偏好**就丢了**（工具会默认可见）。
 *   ⇒ 现在的口径：**原样保存 + 只提示**（哪些名字当前不在表里、已保留、加载后自动生效）。
 *
 * ★ 为什么这与官方一致（2026-12-13 核对）：
 *   · 官方同类插件 dsh-before-code/src/settings-remote.js 的 validate()
 *     **只校验键名与值类型**，从不校验「这个工具名在不在宿主表里」；
 *   · 宿主 dsh-tools/src/index.ts 的 tools.restrict() **只校验 allow 名单**、
 *     **不查 deny 名单** ⇒ 保留 deny 里的陈旧名宿主不会报错。
 *   ⇒ 「不在表里」是**状态**，不是错误 ⇒ 只提示，不拦。
 *
 * ★ 读不到宿主工具表时：**不提示、也不拦**（`checked:false`）——
 *   核对只是提示的来源，核对不了就不提示；保存照常。
 *   ★ **形状校验不在这里**（hiddenTools 必须是字符串数组 ⇒ 那是 badValue 那条，
 *   判据一个字没放松：「不管名字存不存在」≠「不管形状」）。
 *
 * @param {object} changes 提交的那两个白名单键
 * @param {{ctx?: object, options?: object, warn?: Function}} [deps]
 * @returns {{changes: object, notInHostTable: string[], notInHostTableCount: number, checked: boolean}}
 */
export function reportNotInHostTableNames(changes, deps = {}) {
  const { ctx, options = {}, warn } = deps;
  const submitted = Array.isArray(changes && changes.hiddenTools)
    ? changes.hiddenTools.filter((name) => typeof name === 'string' && name.trim())
    : [];
  // 没有工具名 ⇒ 没什么可提示的
  if (submitted.length === 0) {
    return { changes, notInHostTable: [], notInHostTableCount: 0, checked: true };
  }

  const live = readLiveToolNames(ctx, options);
  if (!live.readable) {
    if (typeof warn === 'function') {
      warn('读不到宿主的实时工具表：这一轮不提示「当前不在表里」的名字（保存照常，不拦）');
    }
    return { changes, notInHostTable: [], notInHostTableCount: 0, checked: false };
  }

  // ★ 只是**提示**：这些名字照存（原样写回，顺序/重复/总数都不动）。
  const notInHostTable = submitted.filter((name) => !live.names.has(name));
  return {
    changes,
    notInHostTable,
    notInHostTableCount: notInHostTable.length,
    checked: true,
  };
}

/**
 * 挂上设置路由。
 *
 * @param {object} options
 * @param {any}    options.ctx            插件 context
 * @param {object} [options.current]      当前生效值（GET 的初始读数）
 * @param {string} [options.packageName]  包名，默认 dsh-tool-visibility
 * @param {Function} [options.warn]       logger.warn
 * @param {Function} [options.info]       logger.info
 * @param {Function} [options.getOwnership] 读宿主实时归属表（自检注入假表用；默认读 packages.js 的槽位）
 * @param {Function} [options.getRestrictableNames] 读宿主此刻的「可被收」名单（tools.view(scope).restrictableNames）；
 *        读不到 ⇒ 返回 null ⇒ 页面一个都不标「收不掉」（宁可不标，也不骗人）
 * @param {Function} [options.getUnrestrictableNames] 读**判定层**那份「宿主不让收」的逐名名单
 *        （lib/index.js 的 judgedUnrestrictableNames 算出来的那份，与可收名单同一次计算）；
 *        返回 null = 没拿到 ⇒ 页面显示「判定层数据缺失」；返回 [] = 判定层说 0 个。
 *        ★ 页面**不再自己相减**（2026-12-13，t28 修的误标就是相减造成的）。
 * @returns {{registered: boolean, reason?: string, attempt?: number, path: string, handler: Function}}
 */
export function registerSettingsRoute(ctxOrOptions, maybeOptions) {
  // ★ 入口形状两种都收：
  //   before-code 是 registerSettingsRoute(options)（ctx 在 options 里），
  //   任务单写的是 registerSettingsRoute(ctx, options)。这里都认，调用方不用猜。
  const looksLikeCtx = (value) => Boolean(value)
    && typeof value === 'object'
    && (typeof value.get === 'function'
      || typeof value.effect === 'function'
      || (value.logger && typeof value.logger === 'object'));
  let options;
  if (maybeOptions && typeof maybeOptions === 'object') {
    options = { ...maybeOptions };
    options.ctx = options.ctx ?? ctxOrOptions;
  } else if (ctxOrOptions && typeof ctxOrOptions === 'object' && ctxOrOptions.ctx !== undefined) {
    options = { ...ctxOrOptions };
  } else if (looksLikeCtx(ctxOrOptions)) {
    options = { ctx: ctxOrOptions };
  } else {
    options = {};
  }

  const ctx = options.ctx;
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const info = typeof options.info === 'function' ? options.info : () => {};
  const packageName =
    typeof options.packageName === 'string' && options.packageName !== ''
      ? options.packageName
      : 'dsh-tool-visibility';

  let cached = { ...(options.current || {}) };

  // ★★★ 2026-12-26（t1）：**配置写入的唯一串行队列** —— 设置页保存（本路由 POST）与
  //   新工具默认收起的自动补记（lib/index.js 经 `runConfigWrite` 调用）共用同一条队列、
  //   同一个 `editConfigNow`：每次都在宿主 `configEditor.edit(entry, current => next)` 里
  //   拿**最新 current** 做功能式合并，绝不拿内存旧值整份覆盖。
  //   · 用户刚保存的其他选择 → 自动补记的合并底 = 宿主最新值，不会盖掉；
  //   · 自动补记刚追加的隐藏项 → 用户随后保存的完整 hiddenTools 以用户为准（并触发 onUserConfigWritten
  //     让归属定档状态知道哪些待定项已被用户显式定为常驻，不会再被自动加回）；
  //     `cached` 同步更新，GET 的兜底读数与判定层看到的始终是同一份。
  const configWriteQueue = { tail: Promise.resolve() };
  const enqueueConfigWrite = (task) => {
    const run = configWriteQueue.tail.then(task, task);
    configWriteQueue.tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const configWriteError = (writeCode, message) => {
    const error = new Error(message);
    error.writeCode = writeCode;
    return error;
  };
  const editConfigNow = async (derive) => {
    const editor = resolveConfigEditor(ctx);
    if (!editor) throw configWriteError('no-config-editor', '宿主没有提供 configEditor（无法保存配置）');
    const entry = resolveOwnEntry(ctx, editor, packageName);
    if (entry === undefined || entry === null) {
      throw configWriteError('no-entry', '宿主没有把这一行的配置条目交给插件（entry 缺失），无法保存配置');
    }
    let lastNext;
    let invoked = false;
    await editor.edit(entry, (current, inherited) => {
      invoked = true;
      lastNext = derive(current, inherited);
      return lastNext;
    });
    const liveNow = readLiveConfig(ctx);
    const base = liveNow ? { ...cached, ...liveNow } : cached;
    const merged = invoked && lastNext && typeof lastNext === 'object' ? { ...base, ...lastNext } : base;
    cached = normalizeConfig(merged, { warn });
    return { value: pick(cached), cached };
  };
  // ★★★ 2026-12-13（t58）：**快照只存「工具表那一份」，配置值一律现问宿主**。
  //   · 为什么不再存配置值（F4 blocker）：存了就有「快照里是旧值」这条路 ⇒
  //     重开看到旧值 ⇒ 再保存把旧值写回磁盘（t52 要治的原病）。
  //     配置值改由 readLiveConfig 现问宿主 ⇒ 永远是此刻那份。
  //   · 为什么**跨实例不许命中**（F5 high）：一个文件里只放一份 ⇒ 实例 B 可能拿到
  //     实例 A 的工具表 ⇒ 每份快照都带**写它那个实例的 id**，读的时候对不上就丢弃
  //     （2026-12-14 t6：改成**单份**文件，跨实例这一条口径不变）。
  //   · 为什么写盘要有明确目录（F7 blocker）：没有明确 dataDir ⇒ 一个字都不写
  //     （与 t10 F1 的诊断口径同一条：自检的假读数不许落到生产目录）。
  //   · 原子写（建议项 1）：先写临时文件再改名 ⇒ 进程被强杀时不会留下半截文件
  //     （半截 ⇒ 下次解析失败 ⇒ 走慢路径，白屏一次）。
  const SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;
  // ★★★ 2026-12-14（t6，用户拍板）：**快照只允许一份**（不再按实例分槽、不再留最近 N 份）。
  //   · 文件里只有**当前这一个实例**的那一份；保存 / 刷新 / 实例切换 ⇒ 直接**覆盖**；
  //   · 读到**别的实例**留下的那份 ⇒ **丢弃**（跨实例不许命中 —— 2026-12-13 t58 F5 那条口径不变）；
  //   · **旧的多槽文件直接删掉**（不是「读取时丢弃」）⇒ 启动/加载时发现旧结构就删，
  //     由本实例重建成单份。
  const SNAPSHOT_VERSION = 3;
  const snapshotFile = (() => {
    try {
      const dir = resolveSnapshotDir(ctx, options);
      return dir ? path.join(dir, 'settings-snapshot.json') : '';
    } catch {
      return '';
    }
  })();
  /**
   * 快照**内容**的指纹：剔掉每次都变的字段（写入时刻、距今多久）。
 *
 * ★ 2026-12-13（t58 R54-5）：稳态零写入靠它判断「内容没变」。
 *   `at` 是写入时刻、`provenance.ageMs` 是「距今多久」⇒ 两者每次读都不同，
 *   不剔掉 ⇒ 每次实时 GET 都会重写快照（真机实测 38,395 字节、每次都变）。
 *
 * @param {object} entry 快照里的一份
 * @returns {string} 内容指纹
 */
  const snapshotContentKey = (entry) => {
    const copy = { ...(entry || {}) };
    delete copy.at;
    if (copy.provenance && typeof copy.provenance === 'object') {
      const provenance = { ...copy.provenance };
      delete provenance.ageMs;
      copy.provenance = provenance;
    }
    return JSON.stringify(copy);
  };
  /**
   * 这份快照是**在哪份配置下建的**（一个指纹，不是配置本身）。
   *
   * ★★ 2026-12-13（t59）：快照只存**工具表**那一份（配置值一律现问宿主），
   *   但「工具表」也可能是按**另一份配置**算出来的（restrictableNames 会跟着
   *   mainAgentReadOnly / mainAgentHidden 变）。⇒ 快照必须说明它属于哪份配置，
   *   配置变了**就不算数**（现场重建，不用旧表糊弄）。
   *
   * ★ 为什么是**指纹**而不是 `value`：指纹只用来判「这份快照还算不算数」，
   *   永远不会被当成配置值发给页面 ⇒ 结构上不可能把旧值端出去（t58 F4 那条）。
   *
   * @param {object} value 已经 pick 过的那份配置值
   * @returns {string} 配置指纹
   */
  const configKeyOf = (value) => JSON.stringify(value ?? {});
  /**
   * 删掉快照文件（**旧的多槽结构**用它 —— 用户拍板：旧的直接删除，不留）。
   *
   * ★ 删不掉就算了：下一次写入会**覆盖**它（内容一样就干脆不写）。
   *
   * @returns {boolean} 删掉了没有
   */
  const deleteSnapshotFile = () => {
    if (!snapshotFile) return false;
    try {
      fs.unlinkSync(snapshotFile);
      return true;
    } catch {
      return false;
    }
  };
  /**
   * **读**那份快照文件（**整个文件只有这一处直接读它**）。
   *
   * ★ 只是读，不做判断 —— 判断都在 `readSnapshotEntry`（唯一入口）里。
   *   拆成两层的理由（2026-12-14 t10 / F4）：写入那一步还要看一眼
   *   「那份文件是不是**别的实例**写的、它多旧了」⇒ 而那**不是**「本实例那一份」。
   *
   * @returns {object|null} 文件里的内容；没有 / 读不出来 ⇒ null
   */
  const readSnapshotFile = () => {
    if (!snapshotFile) return null;
    try {
      const body = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      return (body && typeof body === 'object') ? body : null;
    } catch {
      // ★ 文件不存在 / 不是 JSON ⇒ 当作没有（不删：可能是半截文件，删不删都行）。
      return null;
    }
  };
  /**
   * 读快照（**唯一入口** —— 整个文件只有这一处直接读它）。
   *
   * ★★★ 2026-12-14（t6，用户拍板）：**快照只允许一份**。
   *   · 旧结构（按实例分槽）⇒ **把文件删掉**（不是「读取时丢弃」）——
   *     留着它下一次还会被当成一份快照；删掉后由本实例重建成单份。
   *   · 版本不认识 ⇒ 同样删掉（宁可重建，不要拿一份看不懂的旧文件当现状）。
   *   · **别的实例**留下的那份 ⇒ **丢弃**（跨实例不许命中 ⇒ 2026-12-13 t58 F5）。
   *
   * @returns {object|null} 本实例那一份快照；null = 没有可用的
   */
  const readSnapshotEntry = () => {
    const body = readSnapshotFile();
    if (!body) return null;
    // ★ 旧的多槽结构 ⇒ **删掉文件**（用户拍板：旧的直接删除，不留）。
    if (body.instances && typeof body.instances === 'object') {
      deleteSnapshotFile();
      return null;
    }
    if (body.version !== SNAPSHOT_VERSION) {
      deleteSnapshotFile();
      return null;
    }
    // ★ 别的实例写的那份 ⇒ 丢弃（**不删**：本实例马上要写自己那份，直接覆盖即可）。
    if (body.instanceId !== instanceId) return null;
    return body;
  };
  /**
   * 写本实例那一份（**原子写** + **直接覆盖** + **稳态零写入**）。
   *
   * ★ 稳态零写入（2026-12-13，t58 R54-5）：以前**每次**实时 GET 都重写快照文件
   *   （真机实测 38,395 字节、`at` 每次都变）⇒ 与 t34「稳态零写入」相反，
   *   而且每次 GET 都多一次磁盘写。⇒ 内容**一模一样**时**一个字节都不写**。
   *
   * ★ 原子写：先写临时文件再改名 ⇒ 进程被强杀时不会留下半截文件。
   *
   * ★ 2026-12-14（t6）：**直接覆盖** —— 文件里只有当前实例这一份，
   *   实例切换 / 旧结构 ⇒ 整份换掉（不再保留别的实例的槽位）。
   */
  // ★ 2026-12-14（t13，复核 F4）：「那份属于另一个还活着的实例」这件事**每实例只报一次**。
  let foreignSnapshotWarned = false;
  const writeSnapshot = (extra) => {
    if (!snapshotFile) return;
    try {
      // ★★★ 2026-12-14（t10，F4）：那份文件属于**别的实例** ⇒ 先问「它**还活着**吗」。
      //   ★ 为什么：两个实例共用同一个 dataDir 时（桌面 + 本机 dsh web），
      //     互相判 foreign ⇒ 谁写谁把它盖掉 ⇒ **每次 GET 都写盘**（稳态零写入被打破），
      //     而且两边来回覆盖，谁的快照都留不住。
      //   ★ 口径（t13 起；理由写在 isForeignInstanceAlive 的注释里，那是**决定不是 bug**）：
      //     · **同一个 pid**（同一进程里的另一条线 / 上一代模块实例）⇒ **可接手**，
      //       **与那份快照多旧、与启动时刻都无关**（同进程读的是同一份工具表，抢到就抢到）；
      //     · **别的 pid** 且那份**还新鲜**（≤ SNAPSHOT_MAX_AGE_MS）⇒ 当它还活着 ⇒ **不覆盖**；
      //     · **别的 pid** 但那份**过期**了 ⇒ presumed 已退出 ⇒ **接手**
      //       （否则这份文件永远轮不到本实例写）。
      //   ★ 本实例的那份（或者压根没有）⇒ 照常走「直接覆盖」。
      //   ★ 守卫：⑯-S3（别的 pid 且新鲜 ⇒ 不盖）/ ⑯-S5（别的 pid 但过期 ⇒ 接手）/
      //     ⑯-S6（同 pid ⇒ 必接手）；变异 ⑯-M2 t10-F4 / t10-F4b / t21-F2。
      const fileBody = readSnapshotFile();
      if (fileBody && typeof fileBody.instanceId === 'string' && fileBody.instanceId !== instanceId) {
        // ★ 判据全在 isForeignInstanceAlive 里（同一个 pid ⇒ false，别的 pid ⇒ 看年龄）。
        const foreignId = fileBody.instanceId;
        const writtenAt = Date.parse(String(fileBody.at || ''));
        const ageMs = Number.isFinite(writtenAt) ? Math.max(0, Date.now() - writtenAt) : null;
        if (isForeignInstanceAlive(foreignId, { probe: options.isForeignInstanceAlive, ageMs, maxAgeMs: SNAPSHOT_MAX_AGE_MS })) {
          // ★★★ 2026-12-14（t13，复核 F4）：这是**常态**（两个实例共用一个 dataDir 时
          //   每次打开设置页都会遇到），不是异常 ⇒ **每个实例只报一次**，
          //   否则同样的 warn 每次 GET 都打一遍 ⇒ 稳态噪音淹掉真告警。
          //   ★ 事实仍写进**诊断读数**（lifecycle.write 的 snapshotForeign 字段）⇒
          //   排障时看得到，只是不再刷屏。
          if (!foreignSnapshotWarned) {
            foreignSnapshotWarned = true;
            warn('设置快照：那份属于另一个**还活着**的实例 ⇒ 本实例不覆盖它（两个实例共用一个 dataDir 时的规矩；同一个实例只报这一次）', {
              foreignInstance: foreignId,
              ageMs,
            });
          }
          return;
        }
      }
      // ★ 读回来的那份只可能是**本实例**的（别的实例 ⇒ 读入口已丢弃）⇒ 合并进去。
      const prevEntry = readSnapshotEntry() || {};
      const nextEntry = { ...prevEntry, ...extra };
      // ★ 稳态零写入：内容没变 ⇒ 不写。
      //   ★ 「内容」= 剔掉**每次都变**的字段之后的那份：`at`（写入时刻）与
      //     `provenance.ageMs`（「距今多久」⇒ 每读一次变一次）。
      //     不剔掉它 ⇒ 真机上每次实时 GET 都会重写快照（实测每次都变）。
      const same = snapshotContentKey(prevEntry) === snapshotContentKey(nextEntry);
      if (same) return;
      const next = {
        ...nextEntry,
        version: SNAPSHOT_VERSION,
        instanceId,
        at: new Date().toISOString(),
      };
      fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
      const tmp = `${snapshotFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
      fs.renameSync(tmp, snapshotFile);
    } catch (error) {
      warn('设置快照写入失败（不影响本次响应）', { error: String(error && error.message ? error.message : error) });
    }
  };
  let attempt = 0;
  const MAX_ATTEMPTS = 30;
  // 与 dsh-autorestart 同节奏：30 次 × 2000ms（它实测 60 秒内 webServer 必定就绪）
  const RETRY_MS = 2000;
  let state = { registered: false, reason: 'not-tried' };
  // ★ 这一轮插件运行的实例标识（诊断落盘时带上 ⇒ 读的人能认出这份快照是谁写的）。
  //   调用方（lib/index.js 的 apply）可以传同一个 id 进来，让设置路由与统计路由
  //   认的是**同一个实例**（不然两条路由的 id 会各算各的）。
  const instanceId = typeof options.instanceId === 'string' && options.instanceId.trim()
    ? options.instanceId.trim()
    : createPluginInstanceId();
  // ★★★ 2026-12-14（t6，用户拍板）：**启动时就把旧的多槽文件清掉** ——
  //   旧的**直接删除**（不是「读取时丢弃」）；本实例第一次写的时候重建成**单份**。
  //   ★ 这一步走的是**同一个读入口**（readSnapshotEntry）—— 全文件只有那一处直接读它。
  try {
    readSnapshotEntry();
  } catch {
    // 读不到 / 读坏了 ⇒ 什么都不用做（下一次 GET 会重建）。
  }
  // ★ 这条路由的**生命周期账本**（2026-12-13，t34）：状态三件 + instanceId + 陈旧判定
  //   + 宿主 webServer 身份，**一个写者**（统计路由也调它 —— 一条路由一份口径）。
  const lifecycle = createRouteLifecycle({
    ctx,
    route: { kind: 'exact', path: SETTINGS_ROUTE_PATH },
    label: 'settings',
    fileName: SETTINGS_ROUTE_DIAG_FILE,
    instanceId,
    dataDir: options.dataDir ?? options.diagDataDir,
  });
  // ★ 这条路由的注册**是不是已经被释放**（= 插件正在卸载，宿主已把路由摘掉）。
  let released = false;
  let releasedAt = null;
  // ★ 宿主准入闸拿不到时只 warn **一次**（别把日志刷爆）：这条路能改配置，
  //   拿不到闸就一直 503 —— 一句清楚的话比一万条重复有用。
  let gateMissingWarned = false;

  // 抄自 dsh-before-code/src/settings-route.js:159-166（只留白名单里的键）。
  const pick = (value) => {
    const out = {};
    if (!value || typeof value !== 'object') return out;
    for (const key of WRITABLE_KEYS) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    return out;
  };

  // ★ 取数链上的读数都归到**一个**函数里（buildSettingsPayload）：
  //   运行时归属槽位 ＋ 在线会话的宿主工具视图 ＋ 落盘归属，取并集。
  //   ⇒ 「读归属表」「读可被收名单」各只有**一条**路（不再各写一份本地小函数）。
  //   （自检的注入口 options.getOwnership / options.getRestrictableNames 也走那一个函数。）

  // 抄自 dsh-before-code/src/settings-route.js:168-206。
  //
  // ★★ 第三个参数 `peer` 是**宿主已经准入过的身份**（2026-12-13，t2）：
  //   宿主的 webServer 在把请求交给路由**之前**就自己判过一次准入
  //   （路由默认策略 'required' ⇒ 必须有一个活着的 Peer 才轮到 handler），
  //   并把那个 Peer 作为第三个参数递给 handler。
  //   ⇒ 手里有 peer ⇒ **宿主已经放行了** ⇒ 本插件**不再问第二遍**
  //     （第二遍认证既多余、又可能因为「同一个浏览器登录只能有一个 Peer」之类的
  //      细节把本来放行的请求判成 401/403 ⇒ 整页空）。
  //   ⇒ 没有 peer（老宿主不传 / 路由是匿名的）⇒ 走本插件自己的闸（老口径）。
  const handler = (req, res, peer) => {
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
    };

    // ★★★ 宿主准入层：**第一行就问**，问不到就拒（2026-12-10，PR #22000 的警示）★★★
    //   宿主那道闸 ＝ 宿主自己的 Host/Origin 围栏 ＋ 宿主的浏览器登录
    //   （老锁 connection.requestRejection / 新锁 connection.admit，见 resolveHostGate）。
    //   本路由是裸 webServer 上的 exact 路由，宿主自己那道围栏**看不到它**
    //   ⇒ 不问它，就等于没人管。
    //   闸说「拒」＝ 宿主不认这个请求 ⇒ 原样答复，
    //   **不继续处理请求**（一个字节都不读、一个字都不写）。
    // ★★ 2026-12-13（t2）：**宿主已经准入过（peer 在手）⇒ 不再问第二遍**。
    const gate = peer ? null : resolveHostGate(ctx);
    if (!peer && !gate) {
      // ★ 拿不到闸 = 没人能判定「这个请求准不准」⇒ **宁可拒绝**：
      //   这条路能改配置，裸放行等于把「没门」当成「门开着」。
      if (!gateMissingWarned) {
        gateMissingWarned = true;
        // ★ 版本范围**现读** package.json 的 engines.dsh（不写死）：写死就会变成第二个来源，
        //   改了一个忘了另一个，日志就会把人说反（上一版写死了一个「宿主需要升到」的版本，
        //   而**新版本**起宿主恰恰把 requestRejection 换成了 admit()
        //   ⇒ 照它升宿主，门锁反而整段没了）。
        warn(`宿主没有提供准入闸（ctx.get("connection") 上既没有 requestRejection 也没有 admit）：设置路由一律 503 拒绝，不放行（${describeHostRequirement()}）`);
      }
      // ★ 同上：这一支也是「状态变了」（宿主没给闸）⇒ 写一笔排障现场。
      lifecycle.write({
        kind: 'no-host-gate',
        gate: 'none',
        gateDecisions: readGateDiagnostics(),
      });
      return send(503, {
        ok: false,
        error: 'no-host-gate',
        detail: '宿主没有提供准入闸（connection.requestRejection / connection.admit 都没有），无法判定请求是否获准；这条路由能改配置，已拒绝。',
      });
    }
    let rejection;
    if (!peer) {
      try {
        rejection = gate(req);
      } catch {
        // ★ 闸自己抛错 = 它**没有准入**任何东西。放行等于把宿主的一个 bug
        //   变成这次要堵的那个洞（抄 dshmarket/src/http.ts 的 refuseUnadmitted）。
        rejection = 403;
      }
    }
    // ★★ fail-closed（t9 收紧）：**只有 undefined / null 才放行**，其它任何返回值一律当拒绝。
    //   以前只把「数字」当拒绝 ⇒ 宿主若返回非数字的真值（字符串 / 对象 / true），
    //   会被当成「放行」继续处理请求 —— 那是把洞留给将来（verifier-2 在 t8 挖出来的）。
    if (rejection !== undefined && rejection !== null) {
      // 只认合法的错误状态码；别的数字（如 200 / 0）与不认识的值一律用 403 答复，
      // 绝不当成放行，也绝不把非法状态码写进响应。
      const status = (Number.isInteger(rejection) && rejection >= 400 && rejection <= 599) ? rejection : 403;
      // ★ 「门锁判了拒」是排障最需要的那一次 ⇒ 此刻**强制写一笔**
      //   （稳态零写入只针对「什么都没变」的那一轮；这里状态变了：门锁判了拒）。
      lifecycle.write({
        kind: 'gate-rejected',
        gate: 'plugin-gate',
        gateStatus: status,
        gateDecisions: readGateDiagnostics(),
      });
      return send(status, {
        ok: false,
        error: status === 401 ? 'host-login-required' : 'host-rejected',
        detail: status === 401
          ? '这个请求没有通过宿主的准入闸（401）：需要先登录 DSH，请重新打开 dsh web 启动时打印的那个网址。'
          : '这个请求没有通过宿主的准入闸（403）：宿主判定这个请求的来源不受信任，已拒绝。',
      });
    }

    if (!isLoopback(req)) return send(403, { ok: false, error: 'loopback-only' });

    if (req.method === 'GET') {
      // ★★ 2026-12-13（t52，用户报障的真根因）：**回的是宿主此刻生效的那份配置**，
      //   不是插件装载那一刻的那份（`cached`）。
      //   保存常常走宿主表单通道（不经这条路由）⇒ `cached` 会一直停在旧值
      //   ⇒ 取消勾选保存后重开又变回勾上（偏好被真的吃掉）。
      //   ⇒ volatile 叶子在宿主那边是 `{ get() }` 盒子 ⇒ 拆开就是**此刻的值**。
      const liveConfig = readLiveConfig(ctx);
      // ★★ 2026-12-13（t58 F4b）：**两条路都要归一化**。
      //   以前拿不到宿主配置时直接 `effective = cached` —— 而 `cached` 是
      //   `options.current`（**原始**配置，没规整过）⇒ 缺键就缺键
      //   （真机实测：web 实例刚重启那一刻，路由回 defaultNewToolResident=undefined）。
      //   ⇒ 归一化只有一条路（normalizeConfig），两条分支都走它。
      const effective = normalizeConfig(
        liveConfig ? { ...cached, ...liveConfig } : cached,
        { warn },
      );
      const requestUrl = String(req.url || '');
      // ★★ 首屏用**上次保存的那份快照**（毫秒级）；`?refresh=1` = 现场重建（页面首屏之后的后台刷新 fetchLiveOwnership
      //   与设置页保存后的刷新都用它，所以**单独 refresh=1 不能当保存信号**）。
      const wantsFresh = /[?&]refresh=1(?:&|$)/.test(requestUrl);
      // ★★★ 2026-12-26（t16，按 t14 审查意见收紧）：只有 settings-page 的 saveViaHostForm 在宿主表单
      //   **成功写入 hiddenTools 字段之后**才会给刷新请求加 `afterSave=hiddenTools` 来源旗标
      //   （refreshSettingsSnapshot 的 options.afterSaveFields 由 saveViaHostForm 置位，其他刷新不带）。
      //   路由只认白名单值 exactly `hiddenTools` 且必须同时带 refresh=1：
      //   · 页面打开/后台刷新（fetchLiveOwnership 的 ?refresh=1，无 afterSave）⇒ **不**触发 onUserConfigSaved，
      //     不改变 userSaveEpoch / pending；
      //   · saveViaHostForm 保存 hiddenTools 后的那次刷新 ⇒ 通知收窄层完整的 hiddenTools 选择已被用户显式保存。
      //   · saveViaHostForm 只保存其他键（如 defaultNewToolResident）时不带该旗标 ⇒ 不当作 hiddenTools 定档。
      const afterSaveMatch = /[?&]afterSave=([^&]*)/.exec(requestUrl);
      const afterSaveField = afterSaveMatch ? decodeURIComponent(afterSaveMatch[1]) : '';
      const savedHiddenToolsByHostForm = wantsFresh && afterSaveField === 'hiddenTools';
      if (savedHiddenToolsByHostForm && typeof options.onUserConfigSaved === 'function') {
        try {
          options.onUserConfigSaved({
            changes: { hiddenTools: Array.isArray(pick(effective).hiddenTools) ? pick(effective).hiddenTools : [] },
            value: pick(effective),
            source: 'settings-page/saveViaHostForm',
            savedFields: ['hiddenTools'],
          });
        } catch (error) {
          warn('刷新后通知用户保存信号失败（已忽略）', { error: String(error && error.message ? error.message : error) });
        }
      }
      if (!wantsFresh) {
        // ★ 本实例那一份（跨实例不许命中 ⇒ F5）。
        const snap = readSnapshotEntry();
        // ★★ t59：**快照必须属于此刻这份配置**。
        //   配置变了（用户改了开关 / 换了收起名单 / 宿主表单写了一把）⇒ 旧快照里的
        //   工具表可能已经不是这份配置该有的样子 ⇒ 不许拿它糊弄，现场重建一份。
        //   重建后会带着新的 configKey 写回去 ⇒ 下一次打开仍然是秒回。
        const liveKey = configKeyOf(pick(effective));
        if (snap && snap.ownership && snap.configKey === liveKey) {
          // ★★ 新鲜度**读时重算**（F6 high）：快照里的 `at` 是写入时刻 ⇒ 现在算年龄。
          //   以前把「陈旧」冻结在写入那一刻 ⇒ 一小时后的旧快照仍报 fresh=false
          //   …… 页面因此不会提示「这是旧数据」。
          const writtenAt = Date.parse(String(snap.at || ''));
          const ageMs = Number.isFinite(writtenAt) ? Math.max(0, Date.now() - writtenAt) : null;
          const fresh = ageMs !== null && ageMs <= SNAPSHOT_MAX_AGE_MS;
          return send(200, {
            ok: true,
            routeRegistered: true,
            // ★ 配置值**一律现问宿主**（快照里没有配置值了 ⇒ 不可能是旧值）。
            value: pick(effective),
            ownership: snap.ownership ?? null,
            provenance: snap.provenance ?? null,
            restrictableNames: Array.isArray(snap.restrictableNames) ? snap.restrictableNames : null,
            unrestrictableNames: Array.isArray(snap.unrestrictableNames) ? snap.unrestrictableNames : null,
            namesSource: typeof snap.namesSource === 'string' ? snap.namesSource : 'unavailable',
            instanceId,
            // ★ t61：宿主线（页面据此决定保存要不要补一次落盘写）。
            hostLine: detectHostLine(ctx?.tools),
            snapshotStale: lifecycle.snapshotStale,
            // ★ 这两个是**读时算的**（不是写入那一刻冻结的）。
            snapshotAgeMs: ageMs,
            snapshotFresh: fresh,
            fromSnapshot: true,
          });
        }
      }
      // ★★ 2026-12-13（t2）：载荷**由一个函数组装**（buildSettingsPayload）——
      //   三份来源取并集：运行时归属槽位 ＋ 在线会话的宿主工具视图 ＋ 落盘归属。
      //   ★ 为什么必须并集（**注册表那代宿主**上「设置页/统计页整页空」的直接原因）：
      //     设置路由是**插件级**路由、没有会话；0.3.x 上未作用域的工具表读不到
      //     （TOOL_REGISTRY_UNAVAILABLE ⇒ 适配层 fail-open 成空视图）⇒ 载荷空 ⇒
      //     页面拿到空表 ⇒ 「常驻工具」一条都没有、统计页也没有数据。
      //     ⇒ 现场读不到就用落盘那份（宿主算好的，85~119 个工具名）兜底，
      //       **只多不少**（宁可多几个名字，也不让页面空着）。
      const payload = buildSettingsPayload(ctx, { ...options, agent: options.agent });
      const ownership = payload.ownership;
      // ★ 诊断读数落盘（拿数链上每一段的读数；写失败不影响本响应）。
      //   走**账本**这一个写者 ⇒ 状态与读数在同一份文件里、内容没变就不写
      //   （稳态零写入，t34 验收）。
      lifecycle.write({
        kind: 'settings-get',
        ...payload.diag,
        gate: peer ? 'host-peer' : (gate ? 'plugin-gate' : 'none'),
        gateDecisions: readGateDiagnostics(),
      });
      // ★★ t52/t58：现场重建之后**立刻把这一份写成快照** ⇒ 下次打开命中快照（秒回）。
      //   ★ 快照里**只存工具表那一份**（配置值现问宿主 ⇒ 不可能是旧值；F4）。
      //   ★ 按实例分槽（别的实例不许拿它；F5）。
      writeSnapshot({
        // ★ t59：记下「这份表是在哪份配置下算出来的」⇒ 配置一变它就不算数。
        configKey: configKeyOf(pick(effective)),
        ownership,
        provenance: payload.provenance,
        restrictableNames: payload.restrictableNames,
        unrestrictableNames: payload.unrestrictableNames,
        namesSource: payload.namesSource,
      });
      return send(200, {
        ok: true,
        value: pick(effective),
        routeRegistered: true,
        // ★ t61：现场重建这一路也要带（页面可能只在 ?refresh=1 时才拿到载荷）。
        hostLine: detectHostLine(ctx?.tools),
        // ★ 这一轮插件运行的实例标识 + 「落盘那份快照是不是**已退出的实例**写的」。
        //   页面据此显示「陈旧快照（来自已退出的实例）」，而不是把旧快照当现状
        //   （2026-12-13，t34：「诊断绿、实际 404」的另一半）。
        // ★ 这两个字段的**类型在两代宿主线上必须一样**（页面侧不用改）⇒
        //   instanceId 恒为 string、snapshotStale 恒为 boolean；
        //   「上一份快照是谁写的」（snapshotFrom，null 或字符串）只落在**诊断文件**里，
        //   不进响应 —— 否则它的类型会随「有没有陈旧快照」变（页面就不用改了）。
        instanceId,
        snapshotStale: lifecycle.snapshotStale,
        // ★ 实时归属表（2026-12-04 task-9）：**页面打开那一刻**宿主的工具名单。
        //   以前浏览器侧只能拿到**构建期**烘进产物的那份（读的是构建那台机器的磁盘），
        //   于是同一份产物装到托管实例上就会显示另一台机器的名单（实测 191 vs 真表 74）。
        //   ⇒ 同一个 GET 里多挂一份实时表；浏览器拿到就用它，拿不到就退回烘进去那份
        //   （那份**不许删** —— 它是降级兜底）。
        ownership,
        // ★★ 2026-12-13（t10 审查 F4）：**这份载荷的数据来源与新鲜度** ——
        //   工具名从哪一路来的（在线会话 / 宿主工具视图 / 落盘那份）、
        //   归属是此刻算的还是上一次扫描的快照、快照有多旧。
        //   ⇒ 页面据此显示「这是旧数据」，不让用户把一份旧名单当此刻的看。
        provenance: payload.provenance,
        // ★★ 2026-12-06（单 4 收尾）：宿主此刻的「可被收」名单 ——
        //   ★ **不写死任何工具名或前缀**（方案铁律）：值来自宿主自己的工具视图。
        //   ★ 拿不到 ⇒ 用工具名全集兜底（页面照样能标，绝不把整页灰掉）。
        restrictableNames: payload.restrictableNames,
        // ★★ 2026-12-13（t28）：**判定层**那份「宿主不让收」的**逐名名单** ——
        //   ★ 页面**直接显示这一份**（页面自己相减那份实现已删干净）。
        //   ★ null = 没拿到（判定层还没算过）⇒ 页面显示「判定层数据缺失」；
        //     [] = 判定层算过了、结论是 0 个 ⇒ 页面照实显示 0。
        //     **两种都不许退回相减**（相减就是误标的根因）。
        unrestrictableNames: payload.unrestrictableNames,
        // ★★ 2026-12-13（t29）：**名单来源只有一份** —— 'live' = 在线会话的宿主工具视图；
        //   'unavailable' = 这一轮没有快照 ⇒ 页面显示「快照不可用」，**不许**拿缓存顶上。
        namesSource: payload.namesSource,
      });
    }

    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST');
      return send(405, { ok: false, error: 'method-not-allowed' });
    }

    const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return send(415, { ok: false, error: 'json-required' });
    }

    void readJsonBody(req)
      .then(async (body) => {
        const incoming = body && typeof body === 'object' ? body.changes || body : {};
        const changes = pick(incoming);
        if (Object.keys(changes).length === 0) {
          return send(400, { ok: false, error: 'no-writable-key' });
        }
        const bad = badValue(changes);
        if (bad) {
          return send(400, { ok: false, error: 'bad-value', detail: bad });
        }

        // ★★ 2026-12-13（t35，**用户裁决**）：**原样保存 + 只提示**。
        //   以前是整份拒绝（400 unknown-tool）⇒ 配置里那些「这轮没加载」的名字
        //   （create_worktree、cua_driver_native__* …）把用户在设置页的保存**卡死**；
        //   中间试过「剔除」⇒ **也不对**：那些名字代表**用户的隐藏偏好**，
        //   删掉 ⇒ 以后插件再加载时偏好就丢了。
        //   ⇒ 现在：**提交的什么就写回什么**（顺序/重复/总数都不动），
        //     只把「当前不在宿主工具表里」的那几个**报出来**（响应 + 诊断 + 日志）。
        //   ★ 读不到宿主工具表 ⇒ 不提示、**也不拦**（保存照常）。
        //   ★ 形状校验（hiddenTools 必须是字符串数组）由上面的 badValue 负责，判据没放松。
        const reported = reportNotInHostTableNames(changes, { ctx, options, warn });
        if (reported.notInHostTableCount > 0) {
          info('保存时有几个名字当前不在宿主工具表里（已保留，对应插件加载后自动生效）', {
            count: reported.notInHostTableCount,
            names: reported.notInHostTable,
          });
          // ★ 诊断也记一笔（走 t34 那个账本写者 ⇒ 排障时看得到「哪些名字当前不在表里」）。
          lifecycle.write({
            kind: 'save-noted',
            notInHostTableCount: reported.notInHostTableCount,
            notInHostTable: reported.notInHostTable,
          });
        }

        // ★ 写盘只走官方通道（抄 dsh-before-code/src/settings-remote.js:279-301）：
        //   ctx.fiber.entry + ctx.get('configEditor').edit(entry, current => merged)
        //   —— 先读旧的再合并；原子写由宿主负责，插件**不自己拼路径写 profile JSON**。
        // ★★★ 2026-12-26（t1）：与自动补记共用同一条串行队列（enqueueConfigWrite → editConfigNow），
        //   每次都在宿主传入的最新 current 上功能式合并；写成功后同步更新 cached 并通知
        //   onUserConfigWritten（归属定档状态据此把用户刚保存的常驻选择定为最终态）。
        // ★★ 原样写回（用户裁决）：提交的 hiddenTools **一个都不许删** ——
        //   顺序、重复、总数都不动。那些「当前不在表里」的名字是**用户的隐藏偏好**，
        //   插件这轮没加载 ≠ 用户改主意了 ⇒ 删掉就等于把偏好弄丢了。
        let saved;
        try {
          saved = await enqueueConfigWrite(async () => {
            const written = await editConfigNow((current) => ({ ...(current ?? {}), ...changes }));
            if (typeof options.onUserConfigWritten === 'function') {
              try {
                options.onUserConfigWritten({ changes, value: written.value });
              } catch (error) {
                warn('保存后的定档状态同步失败（已忽略）', { error: String(error && error.message ? error.message : error) });
              }
            }
            return written;
          });
        } catch (error) {
          const code = error && error.writeCode;
          if (code === 'no-config-editor' || code === 'no-entry') {
            return send(503, { ok: false, error: code, detail: String(error.message || error) });
          }
          throw error;
        }
        // ★ 快照里**没有配置值**了 ⇒ 这里不用写（工具表那一份没变）。
        info('设置已通过插件路由写回宿主配置', { keys: Object.keys(changes) });
        // ★ 提示**进响应**（页面显示「以下 N 个名字当前不在宿主工具表里（已保留……）」）。
        //   ★ 这里**没有**「已剔除」那套语义（staleNamesRemoved 已删）——
        //   「不在表里」是**状态**，不是错误，也不代表配置被改过。
        return send(200, {
          ok: true,
          value: saved.value,
          routeRegistered: true,
          notInHostTableCount: reported.notInHostTableCount,
          notInHostTable: reported.notInHostTable,
          // ★ 这一轮**核对过没有**（读不到宿主工具表）⇒ 页面不显示那句提示
          //   （不是「0 个」，是「这一轮没核对」）。
          notInHostTableChecked: reported.checked,
        });
      })
      .catch((error) => send(400, {
        ok: false,
        error: 'edit-failed',
        detail: String(error && error.message ? error.message : error),
      }));
  };

  /**
   * 这条路由的注册**被释放**了（effect 的 disposer 跑起来 = 插件正在卸载）。
   *
   * ★ 为什么必须记这一笔（2026-12-13，t34）：
   *   路由注册放在 `ctx.effect` 里（官方写法，见 cordis-tutorial/02-lifecycle-and-effects.md：
   *   「resources managed outside those APIs must be wrapped in ctx.effect()」）⇒
   *   插件卸载时宿主把路由一并摘掉（「Cordis then invokes that release during unloading,
   *   including hot reload」）⇒ 此刻这条路由**真的不在了**。
   *   而 `runtime.json` 是**文件快照** ⇒ 插件一走就没人再更新它 ⇒ 它会一直留着
   *   「registered:true」⇒ **「诊断绿、实际 404」**。
   *   ⇒ 释放那一刻如实写一笔：registered=false / reachable=false / reason='route-released'。
   * ★ 这里**不重装**（官方路径下重新 apply 会重新注册，见 cordis-tutorial/06「apply ran again」）。
   */
  const markRouteReleased = () => {
    released = true;
    releasedAt = new Date().toISOString();
    state = { registered: false, reason: 'route-released', attempt };
    // ★ 如实记一笔（registered:false / reachable:false / reason:'route-released'）。
    //   **不重装**（官方路径下重新 apply 会重新注册，见 cordis-tutorial/06「apply ran again」）。
    lifecycle.markReleased({ releasedAt });
  };

  /**
   * 这一轮路由的**状态三件**（注册 / 可达 / 原因）。
   *
   * ★ 三处落盘（注册那一刻 / 每次 GET / 被释放那一刻）都带上它 ⇒
   *   读那份文件的人**一眼**看出「现在挂没挂」，不必去猜 kind 是什么。
   */
  const routeStatus = () => lifecycle.reading();

  const route = { kind: 'exact', path: SETTINGS_ROUTE_PATH, handler };

  // ★ 必须重试：apply 时机比宿主的 webServer 服务早，一次拿不到不等于没有
  //   （抄 dsh-before-code/src/settings-route.js:210-241）。
  const tryRegister = () => {
    attempt += 1;
    const webServer = safeGet(ctx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      if (attempt >= MAX_ATTEMPTS) {
        warn('宿主始终没有 webServer 服务，设置路由未注册：设置页会如实报「路由没就绪」，不会假装保存');
        state = { registered: false, reason: 'no-webServer' };
        return;
      }
      // ★ 用全局 setTimeout，**不要**碰 ctx.setTimeout：后者属于宿主的 timer 服务，
      //   没在 `export const inject` 里声明就直接抛
      //   `cannot get property "timer" without inject`（2026-11-25 真机踩到）。
      //   设置页的这点重试不该为它去动插件的 inject（会改变加载顺序）。
      setTimeout(tryRegister, RETRY_MS);
      return;
    }
    try {
      if (typeof ctx?.effect === 'function') {
        // ★ 官方写法（cordis-tutorial/02-lifecycle-and-effects.md：「For a resource Cordis does
        //   not manage, acquire it inside ctx.effect() and return a disposer that releases it.」）：
        //   effect 体里注册、返回 disposer。
        // ★ 我们在 disposer 上多接一句「被释放了 ⇒ 如实记一笔」（markRouteReleased）——
        //   不然 runtime.json 这份**文件快照**会一直留着旧实例写的 registered:true。
        ctx.effect(() => {
          const dispose = webServer.register(route);
          return () => {
            try { dispose(); } finally { markRouteReleased(); }
          };
        }, 'dsh-tool-visibility: settings route');
      } else {
        webServer.register(route);
      }
      info('设置路由已注册', { path: SETTINGS_ROUTE_PATH, attempt });
      state = { registered: true, attempt };
      // ★ 认一下「上一份落盘快照是不是**已退出的实例**写的」——
      //   陈旧快照不能当现状（「诊断绿、实际 404」的另一半）。
      lifecycle.captureStaleSnapshot();
      // ★★ 2026-12-13（t2）：**注册那一刻**就把「拿数链上每一段的读数」落盘 ——
      //   这样「页面为什么空」不用等谁打开页面才能查（打开页面时还会再写一次）。
      //   读数：宿主工具视图从哪一路读的（会话 / 会话列表 / 插件 ctx）、
      //   读到了多少个工具名、运行时槽位有没有、落盘那几份各有多少、载荷最终多大。
      //   ★ 走**账本**这一个写者（状态 + 读数在同一份文件里，AGENTS.md §14）。
      try {
        const probe = buildSettingsPayload(ctx, { ...options, agent: options.agent });
        lifecycle.markRegistered({
          ...probe.diag,
          gateDecisions: readGateDiagnostics(),
        });
      } catch (error) {
        lifecycle.markRegistered({
          error: String(error && error.message ? error.message : error),
        });
      }
    } catch (error) {
      warn('设置路由注册失败', { error: String(error), attempt });
      state = { registered: false, reason: String(error) };
      lifecycle.markFailed(String(error));
    }
  };

  tryRegister();

  // ★ 返回**实时 getter**（before-code 返回的是快照）：注册是异步重试的，
  //   快照会永远停在 false；字段名与语义跟 before-code 一模一样（registered/reason/attempt）。
  return {
    get registered() { return state.registered; },
    get reason() { return state.reason; },
    get attempt() { return state.attempt; },
    // ★ 这条路由**此刻**还在不在（注册被释放 ⇒ false ⇒ 「诊断绿、实际 404」不再可能）。
    //   与 registered 同源（释放那一刻两者同时为 false）：两个字段回答的是两个问题 ——
    //   registered 答「宿主那边现在有没有这条路由」，reachable 答「页面现在能不能拿到它」。
    get reachable() { return state.registered === true && !released; },
    // ★ 这一轮插件运行的实例标识（诊断落盘时带上 ⇒ 读的人能认出这份快照是谁写的）。
    get instanceId() { return instanceId; },
    // ★ 落盘那份快照是不是**已退出的实例**写的（陈旧快照 ⇒ 不能当现状）。
    get snapshotStale() { return lifecycle.snapshotStale; },
    get snapshotFrom() { return lifecycle.snapshotFrom; },
    path: SETTINGS_ROUTE_PATH,
    handler,
    /**
     * ★★★ 2026-12-26（t1）：自动补记走**同一条配置写入队列**的入口（宿主收窄层调用）。
     * `task(edit)` 在串行队列里执行：`edit(derive)` = 在宿主 configEditor 里对最新 current
     * 做功能式合并（成功后同步 cached，返回 `{ value, cached }`）。task 可以先把待定状态看清楚
     * 再决定要不要调 edit —— 检查与写入之间没有别的配置写插队。
     * @param {(edit: (derive: (current: Record<string, unknown>, inherited?: Record<string, unknown>) => Record<string, unknown>) => Promise<{value:any, cached:any}>) => Promise<any>} task
     */
    runConfigWrite: (task) => enqueueConfigWrite(() => task((derive) => editConfigNow(derive))),
  };
}

/**
 * lib/host-tools.js — 宿主工具视图适配层（**双线兼容**：0.2.x 老宿主 + 0.3.x 注册表宿主）
 *
 * ★ 这一层存在的唯一理由：宿主把「某个会话看得见哪些工具」这个接口**整个换掉了**。
 *   · 0.2.x 老宿主：`tools.view(scope)` → `{ visible, registrations, knownNames, restrictableNames }`
 *   · 0.3.x 新宿主：**view / schemas / executable / definitions / resolve 全部删除**，
 *     换成注册表接口：`register / include / restrict / get / getAll / execute / guard`
 *     （`getAll(agent)` = 该会话当前看得见的；`getAll()` = 全量目录；`get(name)` = 单个定义）
 *
 * ★ 两条线**不允许有第二份口径**（本仓反复吃亏的地方）：
 *   调用方（lib/index.js / lib/settings-route.js）只认本文件导出的那一个返回形状，
 *   拿到之后再自己算「收哪些」—— **不再直接问宿主**。
 *
 * ★ fail-open 是**硬规矩**：任何宿主调用抛错，**本文件不抛**，只把错误写进 `error` 字段。
 *   让会话里的工具「凭空消失」是最严重的事故形态（本机真实事故：lazy-tools 收窄后
 *   write/edit/subagent 一起不见，会话当场废掉）⇒ 拿不到视图就当「不知道」，
 *   由调用方按「一个都不收」处理，而不是把会话带崩。
 *
 * ★ **不 import lib/index.js**（避免循环依赖）：本文件只用 node 内置能力（这里其实一个都不需要）。
 *
 * ★ 返回值形状（**只增不改**）：
 *   {
 *     line: 'view' | 'registry' | 'none',   // 宿主家族（老宿主 / 新宿主 / 都没有）
 *     source: 'view' | 'schemas' | 'registry' | 'none', // 数据实际来自哪个接口
 *     visible: string[],                     // 这个会话当前看得见的
 *     restrictable: string[],                // 能被收的（老线＝宿主名单；新线＝known 去掉保留名）
 *     known: string[],                       // 已知工具全集
 *     definitions: Map<string, object>,      // 原始注册条目（老线＝view.registrations 原样）
 *     resolvedDefinitions: Map<string, object>, // **解包后的定义**（registration.definition ?? registration）
 *                                              // ＋老线的全局视图补缺
 *     conditional: string[],                 // 条件式注册的那批（这一步真调不了，不许进清单）
 *     executableNames: string[] | null,      // 「宿主说真能调起来」的那份名单
 *                                              // （null = 不可知，不筛；只有 schemas 兜底那条路会填）
 *     error?: string,                        // 宿主调用失败时的说明（有就说明这一路的读数不可信）
 *   }
 *
 * @module dsh-tool-visibility/host-tools
 */

/**
 * 宿主保留的名字 —— **收窄时不能收**（0.3.x 注册表宿主：`restrict({ deny })` 接受任何名字，
 * 唯一保留的是 `run_code`）。
 *
 * ★ 写成常量而不是散在代码里：两条线都要用同一个口径（老线从宿主给的
 *   `restrictableNames` 里天然就不含它，新线要自己剔掉）⇒ 放在一处最省事。
 *
 * @type {ReadonlySet<string>}
 */
export const RESERVED_TOOL_NAMES = new Set(['run_code']);

/**
 * 这一行宿主是**哪一种**（'view' = 0.2.x 老宿主，'registry' = 0.3.x 注册表宿主）。
 *
 * ★ 判据只看**接口在不在**，不看版本号（宿主版本号插件拿不到，也不需要知道）。
 * · 有 `view` 函数 ⇒ 老宿主（老线优先：老宿主上 getAll 语义不同，别混用）。
 * · 没有 `view`、有 `getAll` 或 `get` ⇒ 新宿主。
 * · 都没有 ⇒ 'none'（宿主没给视图接口；调用方按「什么都不知道」处理）。
 *
 * ★⚠️ **调用方不要按 line 分叉去取数**：读 `known` / `definitions` /
 *   `resolvedDefinitions` 就行（适配层已经把两条线收敛成同一份形状）。
 *   `line` 只说明「这是哪种宿主」，`source` 才说明「这次的数是从哪个接口读到的」。
 *
 * @param {any} tools 宿主的 tools 服务（可能是 `ctx.tools` 或 `agent.ctx.tools`）
 * @returns {'view'|'registry'|'none'}
 */
export function detectHostLine(tools) {
  if (!tools || typeof tools !== 'object') return 'none';
  if (typeof tools.view === 'function') return 'view';
  if (typeof tools.getAll === 'function' || typeof tools.get === 'function') return 'registry';
  // ★ 只有 schemas（极老宿主）：归**老线** —— schemas 也是老接口，新宿主上没有它。
  if (typeof tools.schemas === 'function') return 'view';
  return 'none';
}

/**
 * 新宿主（注册表线）判定：这一行是不是 0.3.x 注册表宿主。
 *
 * @param {any} tools
 * @returns {boolean}
 */
export function isRegistryLine(tools) {
  return detectHostLine(tools) === 'registry';
}

/**
 * 把「名字的容器」读成字符串数组（Set / 数组 / Map 的键 / 普通对象的键都吃）。
 *
 * ★ 读不到就返回空数组，**绝不抛错**（fail-open）。
 *
 * @param {any} container
 * @returns {string[]}
 */
function nameList(container) {
  const out = [];
  const seen = new Set();
  const push = (name) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  if (!container) return out;
  try {
    if (typeof container.forEach === 'function' && typeof container.get === 'function') {
      // Map：回调签名是 (value, key) ⇒ 第二个参数才是名字。
      container.forEach((_value, key) => push(key));
      return out;
    }
    if (Array.isArray(container)) {
      for (const item of container) {
        if (typeof item === 'string') push(item);
        else if (item && typeof item.name === 'string') push(item.name);
      }
      return out;
    }
    if (typeof container[Symbol.iterator] === 'function') {
      for (const item of container) push(item);
      return out;
    }
    if (typeof container === 'object') {
      for (const key of Object.keys(container)) push(key);
    }
  } catch {
    // 读不到就当空（拿不到就少几个名字，不许把整份视图带崩）。
  }
  return out;
}

/**
 * 把「名字 → 条目」的容器读成 Map（Map / 普通对象 / 数组都吃）。
 *
 * ★ 读不到就返回空 Map，**绝不抛错**。
 *
 * @param {any} container
 * @returns {Map<string, any>}
 */
function definitionMap(container) {
  const out = new Map();
  if (!container || typeof container !== 'object') return out;
  try {
    if (typeof container.forEach === 'function' && typeof container.get === 'function') {
      container.forEach((value, key) => {
        if (typeof key === 'string' && key) out.set(key, value);
      });
      return out;
    }
    if (Array.isArray(container)) {
      for (const item of container) {
        if (item && typeof item.name === 'string' && item.name) out.set(item.name, item);
      }
      return out;
    }
    for (const [key, value] of Object.entries(container)) out.set(key, value);
  } catch {
    // 读不到就当空（定义只影响描述，不影响能不能收）。
  }
  return out;
}

/**
 * 遍历一个「名字 → 东西」的容器（Map / Set / 数组 / 普通对象都吃），把每一项交给 visit。
 *
 * ★ 为什么要这么一层：宿主给的视图**形状不只一种**（真机是 Map，测试夹具可能是
 *   数组或普通对象）⇒ 每处都自己判形状会长出好几套重复代码，也容易漏。
 *   统一成「(值, 键) => void」这一种回调，读不到就当空，**绝不抛错**。
 *
 * @param {any} container
 * @param {(value: any, key: any) => void} visit
 */
function eachToolEntry(container, visit) {
  if (!container || typeof container !== 'object') return;
  try {
    // ★ 数组**必须先判**：数组也有 forEach（但没有 .get）⇒ 不先判就会掉进下面那条分支，
    //   键会变成「整个条目对象」⇒ 名字读不出来（真机读数：清单整个空掉）。
    if (Array.isArray(container)) {
      for (const item of container) {
        // ★ 数组里的条目若带 `name`（schemas 给的就是这种：{ name, description, parameters }），
        //   键取它的 name（否则键会变成整个对象 ⇒ 名字读不出来）。
        if (item && typeof item === 'object' && typeof item.name === 'string') visit(item, item.name);
        else visit(item, item);
      }
      return;
    }
    // Map：forEach 的回调签名是 (value, key) ⇒ 键才是名字。
    if (typeof container.forEach === 'function') {
      if (typeof container.get === 'function') {
        container.forEach((value, key) => visit(value, key));
      } else {
        // Set：键与值是同一个（那就是名字本身，不是定义）。
        container.forEach((value) => visit(value, value));
      }
      return;
    }
    for (const [key, value] of Object.entries(container)) visit(value, key);
  } catch {
    // 读不到就当空（拿不到定义只是描述空着，不许把整份清单带崩）。
  }
}

/**
 * 取并集（保持第一次出现的顺序，去重）。
 *
 * @param {...(string[]|null|undefined)} lists
 * @returns {string[]}
 */
function unionOf(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!list) continue;
    for (const name of list) {
      if (typeof name !== 'string' || !name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * 往「名字 → 定义」的表里放一条。
 *
 * ★★★ **先到先得，但空描述不许占位**（2026-12-12 真机验证发现的第二个坑）：
 *   真机读数：146 个收起工具里绝大多数取回了描述，可 `job_output` / `job_kill` / `job_list`
 *   这三个仍然「（无描述）」—— 它们在**更早那个来源**里先被放进来了一份**没有描述**的定义，
 *   于是后面的全局视图（那份有完整描述）被「先到先得」挡在门外。
 *   ⇒ 规则改成：已有条目**没有描述**而新条目**有描述**时，用新的覆盖。
 *     反过来（已有有描述、新的是空的）永不覆盖 ⇒ 精确的那份仍然优先。
 *
 * @param {Map<string, any>} out
 * @param {any} name
 * @param {any} definition
 */
function putDefinition(out, name, definition) {
  if (typeof name !== 'string' || !name) return;
  if (!definition || typeof definition !== 'object') return;
  const previous = out.get(name);
  const previousHasDescription = typeof previous?.description === 'string' && previous.description.trim() !== '';
  const nextHasDescription = typeof definition.description === 'string' && definition.description.trim() !== '';
  if (!previous || (!previousHasDescription && nextHasDescription)) out.set(name, definition);
}

/**
 * 从一条注册条目里**解出定义**。
 *
 * ★ 宿主的注册表条目有两种形状：
 *   · `{ when?, definition }` —— 定义在 `definition` 子字段里（真机形状）；
 *   · `{ description?, parameters? }` —— 定义直接挂在条目上（少数宿主）。
 *   ⇒ 统一口径：`registration.definition ?? registration`。
 *   ★ 判定「这条是不是定义」：有描述或参数 ⇒ 是（不然描述/参数会整个空掉）。
 *
 * @param {any} registration
 * @returns {any} 定义对象（或 null —— 这条不带可用定义）
 */
function unwrapDefinition(registration) {
  if (!registration || typeof registration !== 'object') return null;
  if (registration.definition && typeof registration.definition === 'object') return registration.definition;
  if (typeof registration.description === 'string' || registration.parameters) return registration;
  return null;
}

/**
 * 挑出**条件式注册**的那批名字（注册时带 `when` 条件的那批）。
 *
 * ★ 它们在宿主表里、但**这一步真调不了**（宿主对它们一律调不起来）
 *   ⇒ 清单里不该出现（模型拿名字去调只会得到 unknown tool）。
 * ★ 判据来自宿主自己的注册条目（**不写死任何工具名**）——
 *   宿主以后加新的条件式工具，这里自动认出来。
 *
 * @param {any} container 注册表容器（Map / 普通对象 / 数组都吃）
 * @returns {string[]}
 */
function conditionalNames(container) {
  const out = [];
  const seen = new Set();
  eachToolEntry(container, (registration, name) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    if (!registration || typeof registration !== 'object') return;
    if (registration.when === undefined) return;
    seen.add(name);
    out.push(name);
  });
  return out;
}

// @@BRANCH schemas —— 老宿主的**退化兜底**（只在老线上用）
/**
 * 老宿主的退化兜底：用 `tools.schemas(...)` 尽力取一份工具目录（名字 + 定义）。
 *
 * ★ 为什么要有这条兜底：老宿主可能**根本没有 view**（极老版本），或者 view 抛错 / 返回空
 *   —— 这时唯一还能问出工具表的就是 schemas。
 *   ★ 老的清单路（scripts/verify-catalog-scope.mjs 的两条断言）就靠它：
 *   「view() 读不到时清单不许为空」⇒ 没有这条兜底，清单会整个清空。
 * ★ 有参（带 scope）先试，再试无参（不限作用域 ⇒ 更全）—— 两个都试，谁先给就用谁。
 * ★ **只在新线之外用**：新宿主把 schemas 删了，碰了就崩 ⇒ 注册表线**一条都不碰**它。
 *
 * ★★ 顺带算一份「宿主说真能调起来」的名字名单（`executableNames`）：
 *   老线的清单路本来靠 `tools.executable(name, agent)` 把「这一步真调不起来」的名字剔掉
 *   （条件式注册的那批）。0.3.x 宿主把 executable 删了 ⇒ 这个口径**必须落在适配层里**
 *   （调用方不许再直连宿主）。
 *   · 宿主有 executable ⇒ 数组（逐个问宿主；单个名字抛错 ⇒ 当调不起来）。
 *   · 宿主没有 executable（0.3.x 形状）⇒ null（= 不可知，不筛）。
 *
 * @param {any} tools
 * @param {any} agent
 * @returns {{names: string[], definitions: Map<string, any>, executableNames: string[]|null}|null}
 */
function readSchemasFallback(tools, agent) {
  if (!tools || typeof tools.schemas !== 'function') return null;
  const names = [];
  const definitions = new Map();
  const seen = new Set();
  const collect = (raw) => {
    eachToolEntry(raw, (entry, name) => {
      if (typeof name !== 'string' || !name) return;
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
      const definition = unwrapDefinition(entry);
      if (definition) putDefinition(definitions, name, definition);
    });
  };
  let got = false;
  try {
    const scoped = tools.schemas(agent);
    if (scoped) {
      collect(scoped);
      got = true;
    }
  } catch { /* 有参取不到就试无参 */ }
  try {
    const global = tools.schemas();
    if (global) {
      collect(global);
      got = true;
    }
  } catch { /* 两个都取不到 ⇒ 交给调用方按「不知道」处理 */ }
  if (!got) return null;

  // ★ 「真能调起来」的那份名单（宿主没有 executable ⇒ null = 不可知，不筛）。
  let executableNames = null;
  if (typeof tools.executable === 'function') {
    executableNames = [];
    for (const name of names) {
      try {
        if (tools.executable(name, agent)) executableNames.push(name);
      } catch { /* 单个名字问不动 ⇒ 当调不起来 */ }
    }
  }
  return { names, definitions, executableNames };
}
// @@END BRANCH schemas

// @@BRANCH view —— 老宿主线（0.2.x）
/**
 * 老宿主线（0.2.x）：`tools.view(scope)`。
 *
 * ★ 逐字段透传现有语义（**不改口径**）：
 *   visible      = view(agent).visible
 *   definitions  = view(agent).registrations（原样）
 *   known        = view(agent).knownNames ∪ visible ∪ restrictable
 *   restrictable = view(agent).restrictableNames（Set 或数组都吃）
 *
 * ★ 这一线**只碰老接口**（老宿主上没有注册表接口；新接口的语义跟老线不同，混用会算错）。
 *
 * @param {any} tools
 * @param {any} agent
 * @param {{persistedNames?: string[]}} [options]
 * @returns {object}
 */
function readViewLine(tools, agent, options) {
  const result = {
    line: 'view',
    source: 'view',
    visible: [],
    restrictable: [],
    known: [],
    definitions: new Map(),
    resolvedDefinitions: new Map(),
    conditional: [],
    // ★ 老线没有「无参全量目录」这个概念 ⇒ 留空（诊断里看得见「这条路没有这一档」）。
    catalog: [],
    // ★ 「真能调起来」的那份名单 —— **只有 schemas 兜底那条路会填**
    //   （view 读得到时那条路本来就不按 executable 筛 ⇒ 这里是 null = 不筛）。
    executableNames: null,
  };
  let view = null;
  try {
    view = tools.view(agent);
  } catch (error) {
    result.error = 'tools.view 失败：' + String(error);
  }
  if (!view || typeof view !== 'object') {
    // ★ view 读不到 ⇒ 退回 schemas 兜底（老宿主退化路径：清单不许整个空掉）。
    const fallback = readSchemasFallback(tools, agent);
    if (!fallback) {
      if (!result.error) result.error = 'tools.view 没有返回视图';
      return result;
    }
    // ★ 兜底成功 ⇒ 这一份读数是**可信的**（只是来源换了）⇒ 不留 error。
    delete result.error;
    result.source = 'schemas';
    result.visible = [...fallback.names];
    result.known = [...fallback.names];
    result.restrictable = [...fallback.names];
    result.definitions = new Map(fallback.definitions);
    result.resolvedDefinitions = new Map(fallback.definitions);
    result.executableNames = fallback.executableNames;
    return result;
  }

  result.visible = nameList(view.visible);
  result.restrictable = nameList(view.restrictableNames);
  result.known = unionOf(nameList(view.knownNames), result.visible, result.restrictable);
  result.definitions = definitionMap(view.registrations);
  result.conditional = conditionalNames(view.registrations);

  // ★★★ 解包后的定义（描述/参数的来源）+ **全局视图补缺**。
  //
  //   ① registrations = 完整注册表（**被收起的工具也在这儿**）—— 描述/参数的主要来源。
  //   ② visible = Map<name, definition> —— 注册表里没有的，用它补上。
  //   ③ ★★ 全局视图（tools.view() **不传 scope**）—— **被收起的工具只能从这儿拿到定义**。
  //
  //   根因（2026-12-12 真机验证）：宿主 view(scope) 的实现里，registrations 只在
  //   「这个 scope 看得见它」时才写 ⇒ 被收起工具在 agent 视图的 registrations / visible 里
  //   **都不存在**（只在 knownNames 里留个名字）⇒ ①② 对它们永远取不到定义
  //   ⇒ 真机照样显示「（无描述）」「（无参数）」。
  //   正确来源是**全局视图**：restrict() 只作用于 agent scope（宿主明确拒绝全局 restrict）
  //   ⇒ tools.view()（不传 scope）看到的是完整注册表，含被收回的那批。
  //   顺序仍是「agent 视图优先、全局只补缺」：可见工具用 agent 那份最精确。
  const resolved = new Map();
  eachToolEntry(view.registrations, (registration, name) => {
    const definition = unwrapDefinition(registration);
    if (definition) putDefinition(resolved, name, definition);
  });
  eachToolEntry(view.visible, (definition, name) => putDefinition(resolved, name, definition));
  // ★ skipDefinitions（2026-12-14，t5）：只要名字时**不**多问一次全局视图
  //   （全局视图那一次调用只是为了补定义；名字已经齐了）。
  if (!options?.skipDefinitions) {
    try {
      const globalView = tools.view();
      if (globalView && typeof globalView === 'object') {
        eachToolEntry(globalView.registrations, (registration, name) => {
          const definition = unwrapDefinition(registration);
          if (definition) putDefinition(resolved, name, definition);
        });
        eachToolEntry(globalView.visible, (definition, name) => putDefinition(resolved, name, definition));
      }
    } catch { /* 拿不到全局视图 ⇒ 只用 agent 视图，与修复前一致（不崩、不猜） */ }
  }
  result.resolvedDefinitions = resolved;

  // ★ 老线的 known **不掺** options.persistedNames：
  //   老宿主的 knownNames 本来就是全量口径，掺一份落盘名单只会多出宿主已经忘掉的名字。
  void options;
  return result;
}
// @@END BRANCH view

// @@BRANCH registry —— 新宿主线（0.3.x 注册表）
/**
 * 新宿主线（0.3.x 注册表）：`getAll(agent)` / `getAll()` / `get(name)`。
 *
 * ★ 这一线**只碰注册表接口**，不碰老接口（老接口在新宿主上不存在），
 *   也不碰 schemas / executable（新宿主把这两个删了）。
 *
 * @param {any} tools
 * @param {any} agent
 * @param {{persistedNames?: string[]}} [options]
 * @returns {object}
 */
function readRegistryLine(tools, agent, options) {
  const result = {
    line: 'registry',
    source: 'registry',
    visible: [],
    restrictable: [],
    known: [],
    definitions: new Map(),
    resolvedDefinitions: new Map(),
    conditional: [],
    // ★★ t5：全量目录（无参读法）＝「全局层」那批工具（诊断用）。
    catalog: [],
    // ★ 注册表线**不知道**「真能调起来」这件事（0.3.x 没有 executable 接口）⇒ null = 不筛。
    executableNames: null,
  };
  const errors = [];

  // ① 该会话当前看得见的（收窄生效后的可见集）。
  if (typeof tools.getAll === 'function') {
    try {
      result.visible = nameList(tools.getAll(agent));
    } catch (error) {
      errors.push('tools.getAll(agent) 失败：' + String(error));
    }
  }

  // ② 全量目录（无参调用 = 不限作用域 ⇒ 含被收起的那些）。
  let catalog = null;
  if (typeof tools.getAll === 'function') {
    try {
      catalog = tools.getAll();
    } catch (error) {
      errors.push('tools.getAll() 失败：' + String(error));
    }
  }
  const catalogNames = nameList(catalog);
  const definitions = definitionMap(catalog);
  result.conditional = conditionalNames(catalog);
  // ★★ t5（2026-12-14）：**全量目录**（无参读法）单独留一份 ——
  //   它是「全局层」的那批工具（注册在宿主根上的），与「这个会话看得见的那批」是两回事。
  //   诊断与排查要用它分清：「这个工具压根没注册」vs「注册了但这一轮被收窄收起来了」。
  result.catalog = catalogNames;

  // ③ 目录只给了名字、没给定义时，逐个问宿主要定义（拿不到就算了，不影响收窄）。
  //   ★ skipDefinitions（2026-12-14，t5）：调用方**只要名字**时跳过这一步 ——
  //   逐个问定义是 O(目录大小) 次宿主调用；「完整注册表」那条路要读**每个在线会话**一次
  //   ⇒ 不跳过的话，一次读设置页会变成几百次宿主调用（页面明显变慢）。
  if (!options?.skipDefinitions && typeof tools.get === 'function') {
    for (const name of catalogNames) {
      if (definitions.has(name)) continue;
      try {
        const definition = tools.get(name);
        if (definition !== undefined && definition !== null) definitions.set(name, definition);
      } catch (error) {
        errors.push('tools.get(' + name + ') 失败：' + String(error));
      }
    }
  }

  result.definitions = definitions;
  // 解包后的定义（目录条目多半已经是定义本身；有 definition 子字段的解包）。
  const resolved = new Map();
  for (const [name, entry] of definitions) {
    const definition = unwrapDefinition(entry);
    if (definition) putDefinition(resolved, name, definition);
  }
  result.resolvedDefinitions = resolved;

  // known = 全量目录 ∪ 该会话可见 ∪ 落盘留过的名字
  //   （落盘那份是「以前见过、这一轮宿主没报」的名字：留着 ⇒ 清单不漏项）。
  result.known = unionOf(catalogNames, result.visible, nameList(options?.persistedNames));
  // restrictable = known 去掉宿主保留名（新线的 restrict 接受任何名字，只保留 run_code）。
  result.restrictable = result.known.filter((name) => !RESERVED_TOOL_NAMES.has(name));

  if (errors.length > 0) result.error = errors.join('；');
  return result;
}
// @@END BRANCH registry

/**
 * 读某个会话的**宿主工具视图**（两条线收敛成一个形状）。
 *
 * ★ 返回值形状见文件头注释。**只增不改**：既有字段语义不变，新增字段都是加法。
 *
 * @param {any} tools 宿主的 tools 服务（`ctx.tools` 或 `agent.ctx.tools`）
 * @param {any} agent 当前会话（老线要把它当 scope 传给宿主）
 * @param {{persistedNames?: string[], skipDefinitions?: boolean}} [options]
 *   persistedNames：落盘留过的工具名（新宿主线会并进 known）；
 *   skipDefinitions：**只取名字**、不去逐个问宿主要定义（省掉 O(目录大小) 次调用）。
 * @returns {{line: 'view'|'registry'|'none', source: string, visible: string[],
 *            restrictable: string[], known: string[], definitions: Map<string, object>,
 *            resolvedDefinitions: Map<string, object>, conditional: string[], error?: string}}
 */
export function readHostToolView(tools, agent, options = {}) {
  const line = detectHostLine(tools);
  if (line === 'view') return readViewLine(tools, agent, options);
  if (line === 'registry') return readRegistryLine(tools, agent, options);
  // ★ 两条线都没有 ⇒ 只剩 schemas 兜底（极老宿主）。拿不到就 line=none。
  const fallback = readSchemasFallback(tools, agent);
  if (!fallback) {
    return {
      line: 'none',
      source: 'none',
      visible: [],
      restrictable: [],
      known: [],
      definitions: new Map(),
      resolvedDefinitions: new Map(),
      conditional: [],
      catalog: [],
      executableNames: null,
      error: '宿主没有可用的工具视图接口',
    };
  }
  return {
    line: 'none',
    source: 'schemas',
    visible: [...fallback.names],
    restrictable: [...fallback.names],
    known: [...fallback.names],
    definitions: new Map(fallback.definitions),
    resolvedDefinitions: new Map(fallback.definitions),
    conditional: [],
    executableNames: fallback.executableNames,
  };
}

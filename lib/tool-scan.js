/**
 * lib/tool-scan.js —— 「哪个包注册了哪些工具」的**只读扫描**能力。
 *
 * 它是什么：
 *   把插件包里写的 `ctx.tools.register({ name: 'xxx' })` **读出来**，
 *   而不是靠人维护一张「工具 → 包」的表。
 *
 * 来源：这些代码原先住在 scripts/scan-package-tools.mjs（一次性报告脚本）里。
 *   抽成模块是为了让**运行时**（lib/tool-ownership.js）与**报告脚本**
 *   共用同一份实现 —— 两边各写一套，迟早对不上，那就是这个单要消灭的病根。
 *   抽取方式是程序化搬原文（一个字符都没改），不是手抄。
 *
 * 它不做什么（硬约束）：
 *   - **只读**：只读磁盘，不写任何文件；
 *   - 不联网、不 npm install、不改 profile、不重启宿主；
 *   - 扫不到就如实说「扫不到」，**不猜**。
 *
 * 只用 Node 标准库。
 *
 * ★ 风格说明：抽出来的正文保持 scripts/ 那边的原样（无分号），
 *   免得「搬过来顺手改写」把行为改掉。模块自己的新代码用分号。
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ---------------------------------------------------------------- zstd 多帧拆解（t19）
//
// ★ 病是什么：会话日志 `session.v4.jsonl.zstd` 是**一帧一帧追加**出来的（一个文件能有
//   上万帧）。Node 的 zstd 解压遇到**多帧拼接**时**只解第一帧、而且不抛错**
//   （v24.15.0 实测：34340937 字节的日志只解出 252 字节）⇒ 宿主里这里永远扫不到东西，
//   而自检跑在命令行新 Node 上永远绿。
// ★ 解法：**按 zstd 帧结构**切帧后逐帧解压再拼接。**不靠扫 magic 字节硬切** ——
//   压缩块里完全可能出现同样的字节，扫到就切会把帧切坏。必须走结构：
//   magic → 帧头（FHD / Window_Descriptor / Dictionary_ID / Frame_Content_Size）
//   → 逐块（3 字节块头：末块标志 + 块类型 + 块大小）直到末块，带校验和的再跳 4 字节。
// ★ 可跳过帧（magic 0x184D2A50~0x184D2A5F）：长度字段 + 内容，整段跳过。

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MIN = 0x184d2a50
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f

/**
 * 从 start（指向 magic）往后走完一个 zstd 帧，返回帧尾偏移（不含）。
 * 结构不认得（截断 / 保留位 / 保留块类型）返回 -1。
 */
function zstdFrameEnd(buf, start) {
  let pos = start + 4
  if (pos >= buf.length) return -1
  const fhd = buf[pos]
  pos += 1
  const fcsFlag = (fhd >> 6) & 0x3
  const singleSegment = (fhd >> 5) & 0x1
  const checksumFlag = (fhd >> 2) & 0x1
  const dictIdFlag = fhd & 0x3
  if ((fhd & 0x18) !== 0) return -1          // bit4 unused / bit3 reserved 必须为 0
  if (!singleSegment) pos += 1               // Window_Descriptor
  pos += [0, 1, 2, 4][dictIdFlag]            // Dictionary_ID
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  if (pos > buf.length) return -1
  for (;;) {
    if (pos + 3 > buf.length) return -1
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16)
    pos += 3
    const last = header & 0x1
    const type = (header >> 1) & 0x3
    const size = header >>> 3
    if (type === 3) return -1                // 保留块类型 ⇒ 不是我们认得的帧
    pos += type === 1 ? 1 : size             // RLE 块（type=1）只占 1 字节
    if (pos > buf.length) return -1
    if (last === 1) break
  }
  if (checksumFlag) pos += 4
  return pos <= buf.length ? pos : -1
}

/** 按帧结构切分（返回每个标准帧的 [start, end) 与认不出来的尾部字节数）。 */
export function splitZstdFrames(buf) {
  const frames = []
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { frames, trailing: 0 }
  let offset = 0
  while (offset + 4 <= buf.length) {
    const magic = buf.readUInt32LE(offset)
    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (offset + 8 > buf.length) break
      const payload = buf.readUInt32LE(offset + 4)
      const next = offset + 8 + payload
      if (next > buf.length) break
      offset = next
      continue
    }
    if (magic !== ZSTD_MAGIC) break
    const end = zstdFrameEnd(buf, offset)
    if (end <= offset) break
    frames.push([offset, end])
    offset = end
  }
  return { frames, trailing: buf.length - offset }
}

/** 运行时有没有 zstd 解压能力（**每次现探**，不按版本号分支）。 */
export function canDecompressZstdSync() {
  return typeof zlib.zstdDecompressSync === 'function'
}

/** 单个文件的帧数硬上限（防止病态文件把同步路径拖死）。 */
const MAX_ZSTD_FRAMES_PER_FILE = 200000

/**
 * 按帧**逐帧**解压，把每帧文本依次交给 onText（**不把整份内容拼起来**）。
 *
 * ★ 同步版为什么要逐帧交出去：会话日志能有上万帧，原来的「全部解压到一个大 Buffer
 *   再 toString」会同时占住「整份解压数据 + 整份字符串」（真机 34MB 级），
 *   而且一次性做完会把事件循环按住很久。逐帧处理把内存压到「一帧 × 约 117KB」。
 * ★ 单帧 / 认不出帧结构时退回 Node 原生解压；坏帧只跳那一帧，不崩。
 * ★ 帧数超过上限 ⇒ 直接不处理这个文件（返回 false），由调用方记读错误。
 *
 * @param {Buffer} buf
 * @param {(text: string) => void} onText
 * @returns {boolean} 处理了没有（false = 这个文件被放弃了）
 */
export function forEachZstdFrameTextSync(buf, onText) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return true
  if (!canDecompressZstdSync()) return false
  const { frames } = splitZstdFrames(buf)
  if (frames.length === 0) {
    onText(zlib.zstdDecompressSync(buf).toString('utf8'))
    return true
  }
  if (frames.length > MAX_ZSTD_FRAMES_PER_FILE) return false
  for (const [start, end] of frames) {
    let out
    try {
      out = zlib.zstdDecompressSync(buf.subarray(start, end))
    } catch {
      continue                     // 坏帧跳过（不崩、不污染其它帧）
    }
    onText(out.toString('utf8'))
  }
  return true
}

// ---------------------------------------------------------------- 源码路径判定
const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'])
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm', '.cache', 'coverage', '.next', '.turbo'])

/**
 * 非生产目录：测试、示例、脚本 —— 这些目录里的「工具名」多半是**夹具**，不是真注册。
 * 扫到的东西要单独列一栏，不能混进「能确认的归属」。
 */
const NON_PROD_DIRS = new Set([
  'test', 'tests', '__tests__', 'spec', 'specs', '__specs__', 'fixtures', '__fixtures__',
  '__mocks__', 'mocks', 'e2e', 'example', 'examples', 'demo', 'demos', 'sample', 'samples',
  'benchmark', 'benchmarks', 'bench', 'scripts', 'script', 'bin', 'docs', 'doc', 'tools-bin',
])
const NON_PROD_FILE_RE = /(\.|-)test\.|\.spec\.|\.stories\.|\.bench\.|\.mock\./i

/** 这个文件算不算「生产代码」？ */
function isProductionPath(relPath) {
  const parts = relPath.split('/')
  for (const p of parts.slice(0, -1)) {
    // 点开头的目录一律不算生产代码：.work / .cache / .temp 这类是插件自己的
    // 工作目录或缓存，里面的「工具名」是模板/草稿，不是真正注册的工具。
    // 用「点开头」这条通配规则，而不是逐个把目录名加进 NON_PROD_DIRS——后者
    // 每冒出一个新工作目录就会漏一次（goal_ack 就是这么被误算进来的）。
    if (p.startsWith('.')) return false
    if (NON_PROD_DIRS.has(p.toLowerCase())) return false
  }
  return !NON_PROD_FILE_RE.test(parts[parts.length - 1])
}

// ---------------------------------------------------------------- 源码文本工具
function readObjectLiteral(text, start, maxLen = 20000) {
  if (text[start] !== '{') return null
  let depth = 0
  let i = start
  const n = text.length
  while (i < n && i - start < maxLen) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i += 1
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === quote) { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
    i += 1
  }
  return null
}

function topLevelProps(objText) {
  const props = []
  const keys = new Set()
  if (!objText || objText[0] !== '{') return { props, keys }
  let depth = 0
  let i = 0
  const n = objText.length
  let expectKey = true
  while (i < n) {
    const ch = objText[i]
    if (ch === '/' && objText[i + 1] === '/') {
      const nl = objText.indexOf('\n', i); i = nl === -1 ? n : nl + 1; continue
    }
    if (ch === '/' && objText[i + 1] === '*') {
      const end = objText.indexOf('*/', i + 2); i = end === -1 ? n : end + 2; continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      const vStart = i
      i += 1
      while (i < n) {
        if (objText[i] === '\\') { i += 2; continue }
        if (objText[i] === quote) { i += 1; break }
        i += 1
      }
      if (depth === 1 && expectKey) {
        const raw = objText.slice(vStart + 1, i - 1)
        keys.add(raw)
        props.push({ key: raw, valueStart: i })
      }
      expectKey = false
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth += 1; i += 1; expectKey = true; continue }
    if (ch === '}' || ch === ']' || ch === ')') { depth -= 1; i += 1; expectKey = depth === 1; continue }
    if (ch === ',') { i += 1; expectKey = true; continue }
    if (depth === 1 && /[A-Za-z_$]/.test(ch)) {
      const idStart = i
      while (i < n && /[\w$]/.test(objText[i])) i += 1
      const ident = objText.slice(idStart, i)
      let j = i
      while (j < n && /\s/.test(objText[j])) j += 1
      if (expectKey) {
        keys.add(ident)
        props.push({ key: ident, valueStart: j })
        expectKey = false
      }
      continue
    }
    i += 1
  }
  return { props, keys }
}

function pickName(objText) {
  const { props } = topLevelProps(objText)
  const p = props.find((x) => x.key === 'name')
  if (!p) return null
  const rest = objText.slice(p.valueStart)
  const m = /^\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest)
    || /^\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest)
  if (m) return { value: m[2], quoted: true }
  const idm = /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(rest) || /^\s*([A-Za-z_$][\w$]*)/.exec(rest)
  if (idm) return { value: idm[1], quoted: false }
  return null
}

function constStrings(text) {
  const map = new Map()
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g
  let m
  while ((m = re.exec(text)) !== null) map.set(m[1], m[3])
  return map
}

/**
 * 读「const X = [ {..}, {..} ]」这种**批量定义**的数组常量。
 *
 * ★ 为什么要它：很多插件把工具定义写成一个数组，再在循环里逐个 register。
 *   只看 register(标识符) 认不出这一族（数组不是对象），
 *   而「数组被传进 register」**是注册点证据**，不是「提及」。
 */
function constObjectArrays(text) {
  const map = new Map()
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g
  let m
  while ((m = re.exec(text)) !== null) {
    const objs = readArrayObjects(text, m.index + m[0].length - 1)
    if (objs && objs.length) map.set(m[1], objs)
  }
  return map
}

/** 读一个数组字面量里**顶层**的对象字面量（每个元素一段文本）。 */
function readArrayObjects(text, bracketIndex) {
  if (text[bracketIndex] !== '[') return []
  const out = []
  let depth = 0
  let start = -1
  for (let i = bracketIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      if (depth === 0 && start >= 0) {
        const obj = readObjectLiteral(text, start)
        if (obj) out.push(obj)
        start = -1
      }
      continue
    }
    if (ch === ']' && depth === 0) break
  }
  return out
}

function constObjects(text) {
  const map = new Map()
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g
  let m
  while ((m = re.exec(text)) !== null) {
    const obj = readObjectLiteral(text, m.index + m[0].length - 1)
    if (obj) map.set(m[1], obj)
  }
  return map
}

/* ───────────────── 「导出的工具名清单数组」（2026-12-09，t47） ───────────────── */

/**
 * 读一个数组字面量里**顶层**的字符串元素（元素本身都得是字符串字面量）。
 *
 * ★ 为什么要它：有些插件把「我提供哪些工具」写成一个**导出的字符串数组**
 *   （`export const XXX_TOOL_NAMES = ['a_x', 'a_y', ...]`），
 *   那些名字**不以 `name: 'x'` 的形式出现** ⇒ 老的识别路径看不见它们
 *   ⇒ 有几个工具会被漏认成「独立工具」。
 *
 * ★ 只读**顶层**：嵌套数组 / 对象里的字符串一律不算。
 *
 * @param {string} text 源码
 * @param {number} bracketIndex '[' 的位置
 * @returns {string[]} 顶层字符串元素（保持出现顺序）
 */
function readArrayStrings(text, bracketIndex) {
  if (text[bracketIndex] !== '[') return []
  const out = []
  let i = bracketIndex + 1
  const n = text.length
  while (i < n) {
    const ch = text[i]
    // 跳过空白与注释
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i); i = nl === -1 ? n : nl + 1; continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2); i = end === -1 ? n : end + 2; continue
    }
    if (ch === ']') break
    // 只认字符串字面量；碰到别的东西（数字 / 对象 / 嵌套数组）就**整个数组作废**
    //   （半懂半不懂的数组不许当成「工具名清单」——那会凭空造出工具名）。
    if (ch !== '"' && ch !== "'" && ch !== '`') return []
    const quote = ch
    const vStart = i
    i += 1
    let broken = false
    while (i < n) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === quote) { i += 1; break }
      if (text[i] === '\n') { broken = true; break }
      i += 1
    }
    if (broken) return []
    const value = text.slice(vStart + 1, i - 1)
    if (value.includes('${')) return []      // 模板串里拼出来的 ⇒ 不是字面量清单
    out.push(value)
    // 元素后面只允许逗号 / 空白
    while (i < n && /\s/.test(text[i])) i += 1
    if (text[i] === ',') { i += 1; continue }
    if (text[i] === ']') break
    return []
  }
  return out
}

/**
 * 「常见状态词 / 错误词」——**工具名清单里不该出现的东西**。
 *
 * ★ 为什么要有这一条：插件里也有导出数组，但那些数组多半是**状态表 / 错误表 /
 *   词表**（如 `['pending', 'error', 'timeout']`）—— 它们长得像工具名清单，
 *   却一个都不是工具。认了它们 ⇒ 凭空造出**不存在**的工具（比漏认更糟）。
 *
 * ★ 判据：数组里**任何一个元素**等于下面某个词（大小写不敏感）⇒ 整个数组不算工具名清单。
 */
const TOOL_LIST_FORBIDDEN_WORDS = Object.freeze([
  'error', 'errors', 'err', 'pending', 'timeout', 'timedout', 'enabled', 'disabled',
  'active', 'inactive', 'success', 'successful', 'failed', 'failure', 'ok', 'warn',
  'warning', 'unknown', 'empty', 'none', 'null', 'undefined', 'true', 'false',
  'idle', 'busy', 'loading', 'saving', 'done', 'stopped', 'running', 'queued',
]);

/**
 * 这一堆字符串**是不是同一族**（全部同前缀）？
 *
 * ★ 判据：取所有元素的**最长公共前缀**，它必须
 *   ① 非空；
 *   ② 长度 ≥ 3（太短的前缀（如 'a_'）认出来也是噪声）；
 *   ③ 每个元素去掉这个前缀后**还剩下东西**（不能整个元素就是那个前缀）。
 *
 * ★ 为什么这条能挡住「配置表 / 证据表 / 文件表」：
 *   那些数组的元素**前缀各不相同**（如 `['bash','pwsh','shell']`、`['a','b','c']`）
 *   ⇒ 公共前缀为空或极短 ⇒ 不认。
 *   而「工具名清单」天然同族（同一个插件的一批工具共用一个前缀）。
 */
function sameFamilyPrefix(values) {
  if (!values.length) return null
  let prefix = values[0]
  for (const v of values.slice(1)) {
    let i = 0
    while (i < prefix.length && i < v.length && prefix[i] === v[i]) i += 1
    prefix = prefix.slice(0, i)
    if (!prefix) return null
  }
  if (prefix.length < 3) return null
  if (!values.every((v) => v.length > prefix.length)) return null
  return prefix
}

/**
 * 扫「导出的字符串数组」这一族写法 —— 只在**三条筛选全过**时才算工具名清单。
 *
 * ★ 三条筛选（**缺一不认**，宁可少认不可乱认）：
 *   ① **是 export 出来的**：`export const X = [...]`（没 export 的不算 ——
 *      插件内部的临时数组不算「我提供哪些工具」的声明）；
 *   ② **≥ 2 个字符串，且全部同前缀**（公共前缀长度 ≥ 3）；
 *   ③ **不含常见状态词 / 错误词**。
 *
 * ★ 另外每一项都得长得像工具名（NAME_RE：小写字母开头 + 字母数字下划线）。
 *
 * @param {string} text 源码
 * @returns {{values:string[], index:number}[]} 认得的清单（每个元素一组）
 */
function scanExportedToolLists(text) {
  const out = []
  // ① 必须是 `export const X = [`（也认 export let/var —— 少见但同形）。
  const re = /\bexport\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*\[/g
  let m
  while ((m = re.exec(text)) !== null) {
    const bracket = m.index + m[0].length - 1
    const values = readArrayStrings(text, bracket)
    if (values.length < 2) continue
    // 每一项都得长得像工具名
    if (!values.every((v) => NAME_RE.test(v))) continue
    // ② 全部同前缀
    if (!sameFamilyPrefix(values)) continue
    // ③ 不含状态词 / 错误词
    const lower = values.map((v) => v.toLowerCase())
    if (lower.some((v) => TOOL_LIST_FORBIDDEN_WORDS.includes(v))) continue
    out.push({ values, index: m.index })
  }
  return out
}

// ---------------------------------------------------------- 宿主工具表（权威口径）

/**
 * 把各种形状的「宿主工具表」统一成 Set；给不出就返回 null（= 不做过滤）。
 * @param {Set<string>|string[]|{names?:string[]}|null|undefined} value
 * @returns {Set<string>|null}
 */
export function toHostToolSet(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value.filter((n) => typeof n === 'string' && n !== ''))
  if (typeof value === 'object' && Array.isArray(value.names)) {
    return new Set(value.names.filter((n) => typeof n === 'string' && n !== ''))
  }
  return null
}

/**
 * 读「宿主真实注册的工具表」—— **这就是「真正注册」的那一处**。
 *
 * ★ 为什么权威口径在这里：
 *   模型能调用的工具，最终只有宿主真的注册进工具表的那一批。
 *   源码里「长得像工具名」的字符串（老名字、注释、夹具、内部别名）都不算数。
 *   实测反例：dsh-goal-contract 的 `GOAL_TOOL_NAMES` 有 17 个（**定义**清单，
 *   含已废弃的 goal_ack / goal_contract_claim / goal_query），
 *   而宿主当前只给 14 个 —— 差的就是「定义过」与「真的注册了」之差。
 *
 * ★ 口径：**本文件自己的一套**（不是照抄 scripts/scan-package-tools.mjs 的
 *   hostToolRegistry —— 那个脚本是「回看窗口内所有请求头的并集」，
 *   会把上一个宿主纪元里已注销的老工具算回来；这里要的是「当前纪元」）：
 *   宿主把每次请求的工具清单写进会话存档（session.v4.jsonl.zstd，
 *   解压后是 JSONL，每行一个事件，`data.header.tools` 就是那批工具）。
 *
 * ★ 权威表怎么挑（四步，详见函数体注释）：
 *   ① 每个会话只留**自己最新一份**请求头；
 *   ② 从最新往回找**第一份不是窄表的**当纪元锚点
 *      （窄表 = 工具数 < 全局最多的 1/3；实测那是**子代理**的表，只有 9 个工具）；
 *   ③ 从锚点往回只收**工具集是锚点子集**的那几份，碰到第一个「不是子集」的
 *      ⇒ 上一个宿主纪元 ⇒ 停；
 *   ④ 权威表 = 本纪元所有表的并集。
 *
 * ★ 为什么不能取「全局最新那一份」：
 *   会话存档里有**两类**请求头 —— 主代理（顶层会话，86~88 个工具）和
 *   **子代理**（每次起子代理都会写一份，只有 9 个工具：mnemon×4 + ops×5）。
 *   一旦「最新那份」恰好是子代理的，拿它当权威表 ⇒
 *   dsh-goal-contract / dsh-autorestart 的工具全部被当成「宿主没有」，
 *   19 个常驻工具从归属映射里消失（这正是本单被打回的原因）。
 *
 * ★ 为什么不能取「工具最多的那份」/「取并集」：
 *   宿主重启前后工具表会变；旧宿主纪元的那份往往**更多**
 *   （实测老会话是 90 个，里面还有已注销的 goal_ack / goal_contract_claim），
 *   拿它当权威 ⇒ 已注销的老工具又被算回来。
 *
 * ★ 兜底：万一挑出来的那份比上一代小很多（见 lib/tool-ownership.js 的窄表自检），
 *   那就拒绝采信并报 error，不许默默用窄表。
 *
 * @param {{dshHome?:string, lookbackHours?:number, maxSessionFiles?:number, project?:string}} [opts]
 * @returns {{names:Set<string>, count:number, headers:number, filesScanned:number,
 *            readErrors:number, best:object|null, note:string}}
 */
export function readHostToolRegistry(opts = {}) {
  const dshHome = typeof opts.dshHome === 'string' ? opts.dshHome : ''
  const lookbackHours = Number.isFinite(opts.lookbackHours) ? opts.lookbackHours : 72
  const maxSessionFiles = Number.isFinite(opts.maxSessionFiles) ? opts.maxSessionFiles : 120
  const project = typeof opts.project === 'string' ? opts.project : ''
  const result = {
    names: new Set(), count: 0, headers: 0, filesScanned: 0, readErrors: 0,
    perSession: new Map(),   // 会话 key → 该会话最新一份请求头
    latest: null,            // 全局最新那一份（可能是子代理的窄表，只做诊断）
    authority: null,         // 真正当权威的那一份（**只从主代理会话里挑**）
    best: null,              // 工具最多的那一份（只做诊断）
    union: new Set(),        // 每会话最新一份的并集（**只做诊断，不当权威**）
    epochNames: new Set(),   // 当前纪元（主代理）的工具集（兜底用）
    epochSessions: [],       // 当前纪元里的会话
    epochCount: 0,           // 窗口里切出了几个纪元
    mainSessions: 0,         // 主代理会话数
    subSessions: 0,          // 子代理会话数
    globalMax: 0,            // 窗口里最宽的一份请求头（只做诊断）
    noMainTable: false,      // 窗口里**一个主代理会话都没有** ⇒ 不许拿窄表顶上
    narrowSuspect: null,     // {reason, latestCount, authorityCount, globalMax, …}
    note: '',
  }
  if (!dshHome) { result.note = '没给 dshHome，读不到宿主工具表'; return result }
  const sessionsRoot = path.join(dshHome, 'sessions')
  let projects = []
  try {
    projects = fs.readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    result.note = '读不到会话目录：' + sessionsRoot
    return result
  }
  if (project) projects = projects.filter((e) => e.name === project || e.name.includes(project))

  const horizon = Date.now() - lookbackHours * 3600_000
  const candidates = []
  for (const proj of projects) {
    const pdir = path.join(sessionsRoot, proj.name)
    let sdirs = []
    try { sdirs = fs.readdirSync(pdir, { withFileTypes: true }) } catch { continue }
    for (const s of sdirs) {
      if (!s.isDirectory()) continue
      const sdir = path.join(pdir, s.name)
      let files = []
      try { files = fs.readdirSync(sdir) } catch { continue }
      for (const f of files) {
        const fp = path.join(sdir, f)
        let st
        try { st = fs.statSync(fp) } catch { continue }
        if (!st.isFile()) continue
        if (st.mtimeMs < horizon) continue
        candidates.push({ fp, mtime: st.mtimeMs, session: proj.name + '/' + s.name })
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)

  for (const c of candidates.slice(0, maxSessionFiles)) {
    let isSubagent = false
    let carry = ''
    /** 本文件里认出来的请求头（**文件读完**才知道是不是子代理，所以先攒着）。 */
    const pending = []
    const handleLine = (line) => {
      if (!line.includes('"tools"')) return
      let ev
      try { ev = JSON.parse(line) } catch { return }
      const tools = ev?.data?.header?.tools
      if (!Array.isArray(tools) || tools.length === 0) return
      const names = []
      for (const t of tools) {
        const n = typeof t === 'string' ? t : (typeof t?.name === 'string' ? t.name : '')
        if (n) names.push(n)
      }
      if (names.length === 0) return
      const at = typeof ev.time === 'number' ? ev.time : c.mtime
      pending.push({ names, at })
    }
    // ★ 逐帧处理：解出一帧就解析一帧、马上丢弃（不把整份会话内容拼成一个大字符串）。
    //   carry 兜住「被帧边界切断的最后一行」——下一帧来了再拼上（一行不能算两半）。
    const consume = (text) => {
      const chunk = carry + text
      if (chunk.includes('subagent/descriptor')) isSubagent = true
      if (!chunk.includes('"tools"') && !chunk.includes('\n')) { carry = chunk; return }
      const lines = chunk.split('\n')
      carry = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    }
    const flush = () => {
      if (!carry) return
      const last = carry
      carry = ''
      handleLine(last)
    }
    let skipped = false
    try {
      const buf = fs.readFileSync(c.fp)
      if (c.fp.endsWith('.zstd')) {
        // ★ 能力探测：运行时连 zstd 都没有 ⇒ 跳过这个文件（记读错误），插件不崩。
        if (!canDecompressZstdSync()) { result.readErrors += 1; skipped = true }
        else if (!forEachZstdFrameTextSync(buf, consume)) { result.readErrors += 1; skipped = true }
      } else {
        consume(buf.toString('utf8'))
      }
      if (!skipped) flush()
    } catch { result.readErrors += 1; skipped = true }
    if (skipped) continue
    result.filesScanned += 1
    // ★ 文件读完之后才落库：`isSubagent` 按**整份文件**判断（与事件顺序无关）——
    //   子代理的会话里 `subagent/descriptor` 可能出现在任何一个请求头之后。
    for (const { names, at } of pending) {
      result.headers += 1
      // ★ 每个会话只留**自己最新一份**请求头（同一会话里更早的表作废）。
      const cur = result.perSession.get(c.session)
      if (!cur || at > cur.at) {
        result.perSession.set(c.session, {
          names, count: names.length, at, session: c.session, isSubagent,
        })
      }
      // 全局最新那一份（**可能**是子代理的窄表，只做诊断，不直接当权威）。
      if (!result.latest || at > result.latest.at
        || (at === result.latest.at && names.length > result.latest.count)) {
        result.latest = { names, count: names.length, at, session: c.session }
      }
      // 工具最多的那一份（可能来自**上一个宿主纪元**，只做诊断）。
      if (!result.best || names.length > result.best.count
        || (names.length === result.best.count && at > result.best.at)) {
        result.best = { names, count: names.length, at, session: c.session }
      }
    }
  }

  // ---- 挑「真正当权威」的那一份 ----------------------------------------
  // 口径（2026-12-01，task-61 返工）：
  //   ① 每个会话只留**自己最新一份**请求头（同一会话里更早的表作废）。
  //   ② 从最新往回找**第一份不是窄表的**（窄表 = 工具数 < 全局最多的 1/3），
  //      拿它当**纪元锚点**（锚点 = 当前宿主纪元里主代理的那份完整表）。
  //   ③ 从锚点往回走，只收**工具集是锚点的子集**的那几份；
  //      碰到第一份「不是子集」的 ⇒ 那是**上一个宿主纪元**的表
  //      （实测它多出几个后来被注销的工具名）⇒ 停。
  //   ④ 权威表 = 这一纪元里所有表的并集。
  //
  // 为什么要这套（两个坑都是实测出来的）：
  //   · 「取全局最新那份」：最新那份**可能是子代理的窄表**（只有 9 个工具），
  //     拿它当权威 ⇒ dsh-goal-contract / dsh-autorestart 的工具全被当成
  //     「宿主没有」⇒ 19 个常驻工具从归属映射里消失。
  //   · 「取工具最多的那份」/「取并集」：上一个宿主纪元的表**工具更多**
  //     （90 个，且里面还有已注销的 goal_ack / goal_contract_claim），
  //     拿它当权威 ⇒ 已注销的老工具又被算回来。
  //   纪元锚点法两头都躲开了：窄表降级成「子集」，旧纪元的表被「不是子集」挡住。
  const heads = [...result.perSession.values()].sort((a, b) => b.at - a.at);
  for (const h of heads) for (const n of h.names) result.union.add(n);

  result.globalMax = heads.reduce((m, h) => Math.max(m, h.count), 0);

  // ★ 权威表**只从主代理会话里挑**：子代理的表是**它自己那份**
  //   （实测最窄的只有 9 个：mnemon×4 + ops×5），拿它当权威
  //   ⇒ dsh-goal-contract / dsh-autorestart 的工具全被当成「宿主没有」
  //   ⇒ 19 个常驻工具从归属映射里消失。
  const mainHeads = heads.filter((h) => !h.isSubagent);
  result.mainSessions = mainHeads.length;
  result.subSessions = heads.length - mainHeads.length;
  result.noMainTable = mainHeads.length === 0;

  // ---- 纪元分段（只在主代理会话里做）----
  // 从最新往回走：与「本段最宽的那份」**互不包含**时断开 ——
  //   那是**上一个宿主纪元**（实测它多出几个后来被注销的工具名）。
  //   互不包含 ⇒ 老工具不会回来。
  // 同段里「更宽的那份」只在**宽度差不超过 3 倍**时才认作同一纪元：
  //   收窄（ctx.tools.restrict）会慢慢变小，但不会一步缩掉 3 倍；
  //   一步差 3 倍以上 ⇒ 那是宿主重启换了纪元，不是收窄。
  const segments = [];
  let seg = [];
  let ref = null;
  for (const h of mainHeads) {
    const set = new Set(h.names);
    if (!ref) { seg = [h]; ref = set; continue; }
    const isSubset = set.size <= ref.size && [...set].every((n) => ref.has(n));
    const isSuperset = ref.size <= set.size && [...ref].every((n) => set.has(n));
    if (isSubset) {
      seg.push(h);                                        // 更窄 ⇒ 同纪元（收窄）
    } else if (isSuperset && h.count <= ref.size * 3) {
      seg.push(h); ref = set;                             // 更宽但没宽太多 ⇒ 同纪元
    } else {
      segments.push(seg); seg = [h]; ref = set;           // 另一个纪元 ⇒ 断
    }
  }
  if (seg.length) segments.push(seg);
  result.epochCount = segments.length;

  // 权威表 = **最新那一段**里最宽的那份（段内收窄只会变小，
  // 取最宽的那份才不会把被收窄掉的工具弄丢）。
  const current = segments[0] || [];
  const anchor = current.reduce((a, b) => (!a || b.count > a.count ? b : a), null);
  for (const h of current) for (const n of h.names) result.epochNames.add(n);
  result.epochSessions = current.map((h) => h.session);
  result.authority = anchor
    ? { names: [...result.epochNames], count: result.epochNames.size, at: anchor.at, session: anchor.session }
    : null;

  if (result.authority) {
    const ns = {
      latestCount: result.latest ? result.latest.count : 0,
      latestSession: result.latest ? result.latest.session : '',
      authorityCount: result.authority.count,
      authoritySession: result.authority.session,
      globalMax: result.globalMax,
    };
    // ① 最新那份（可能是子代理的窄表）比权威表小很多。
    if (ns.latestCount < ns.authorityCount / 3 || ns.authorityCount - ns.latestCount > 50) {
      result.narrowSuspect = { ...ns, reason: 'latest-narrow' };
    } else if (ns.authorityCount < ns.globalMax / 3) {
      // ② **权威表自己**就比窗口里最宽的那份小很多 ⇒ 它自己也可能是窄表。
      //    以前这里什么都不查，锚点选错时 latest === authority ⇒ 判据空转 ⇒ 静默。
      result.narrowSuspect = { ...ns, reason: 'authority-narrow' };
    }
  }

  const picked = result.authority;
  if (picked) {
    result.names = new Set(picked.names);
    result.count = picked.count;
    result.note = '权威表 = 主代理会话的当前纪元（锚点 ' + (anchor ? anchor.session : '?') + '，'
      + picked.count + ' 个工具，本纪元 ' + current.length + ' 份请求头；主代理会话 '
      + result.mainSessions + ' 个 / 子代理会话 ' + result.subSessions + ' 个）'
      + '；全部会话最新一份的并集共 ' + result.union.size + ' 个（并集只做诊断，不当权威）';
  } else if (result.noMainTable) {
    result.note = '窗口里没有任何**主代理**会话的请求头（只有 ' + result.subSessions
      + ' 个子代理会话的窄表）—— 拒绝采信窄表';
  } else {
    result.note = '会话存档里没找到任何带工具清单的请求头';
  }
  return result;
}

// ------------------------------------------------------------ 工具名提取

const NAME_RE = /^[a-z][a-z0-9_]{1,63}$/

function scanNameProps(text) {
  const stack = []
  const out = []
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i); i = nl === -1 ? n : nl + 1; continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2); i = end === -1 ? n : end + 2; continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      const vStart = i
      i += 1
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === quote) { i += 1; break }
        i += 1
      }
      let j = vStart - 1
      while (j >= 0 && /\s/.test(text[j])) j -= 1
      if (text[j] === ':') {
        let k = j - 1
        while (k >= 0 && /\s/.test(text[k])) k -= 1
        const e = k
        while (k >= 0 && /[\w$]/.test(text[k])) k -= 1
        if (text.slice(k + 1, e + 1) === 'name') {
          out.push({
            value: text.slice(vStart + 1, i - 1),
            index: vStart,
            objStart: stack.length ? stack[stack.length - 1] : -1,
          })
        }
      }
      continue
    }
    if (ch === '{') { stack.push(i); i += 1; continue }
    if (ch === '}') { stack.pop(); i += 1; continue }
    i += 1
  }
  return out
}

/**
 * 抽**候选**：源码里所有「长得像工具名」的名字。
 *
 * ★ 这只是候选，**不是结论** —— 候选里混着老名字、注释、夹具、内部别名。
 *   真正算数的是 {@link extractFromSource}（拿宿主工具表确认过的那一批）。
 *
 * ★ **2026-12-02（task-69→task-70）**：认领**只认注册点**。
 *   ① 注册锚点：`xxx.register(` / `registerTool(` / `tools.register(` 附近的名字；
 *      （含「注册的是一批定义」—— const TOOLS = [{...}] 传进 register）
 *   ② schema 形状：顶层同时有 description + parameters/inputSchema 的对象
 *      —— ★ 只认「name: 'x'」属性，所以数组里的名字 / 注释 / 日志文案都不算。
 *
 * @param {string} text 源码文本
 * @param {string} relPath 相对路径（只用于记证据）
 * @returns {Map<string,{kinds:Set<string>,files:Set<string>,lines:number[]}>}
 */
function extractCandidatesFromSource(text, relPath) {
  const found = new Map()
  const consts = constStrings(text)
  const objects = constObjects(text)
  const objectArrays = constObjectArrays(text)

  const add = (raw, kind, index, isRef) => {
    if (!raw) return
    let name = raw
    if (isRef) {
      const resolved = consts.get(name)
      if (resolved === undefined) return
      name = resolved
    }
    if (!NAME_RE.test(name)) return
    const line = text.slice(0, index).split('\n').length
    let rec = found.get(name)
    if (!rec) { rec = { kinds: new Set(), files: new Set(), lines: [] }; found.set(name, rec) }
    rec.kinds.add(kind)
    rec.files.add(relPath)
    if (rec.lines.length < 3) rec.lines.push(line)
  }

  const addFromObject = (objText, kind, index) => {
    const name = pickName(objText)
    if (name) add(name.value, kind, index, !name.quoted)
  }

  // ① 注册锚点：xxx.register( ... )
  for (const m of text.matchAll(/\b(?:[A-Za-z_$][\w$]*\s*\.\s*)*register(?:Tool)?\s*\(/g)) {
    let i = m.index + m[0].length
    const sm = /^\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(text.slice(i, i + 200))
    if (sm) { add(sm[2], 'register-call', m.index, false); continue }
    const idm = /^\s*([A-Za-z_$][\w$]*)/.exec(text.slice(i, i + 200))
    if (idm) {
      const ident = idm[1]
      const obj = objects.get(ident)
      if (obj) addFromObject(obj, 'register-call', m.index)
      // ★ 注册的是**一批**定义（const TOOLS = [{...},{...}]，再循环 register）——
      //   这是注册点证据，同样算数。
      const arr = objectArrays.get(ident)
      if (arr) for (const el of arr) addFromObject(el, 'register-call', m.index)
      let j = i + idm[0].length
      while (j < text.length && /\s/.test(text[j])) j += 1
      if (text[j] === '(') {
        j += 1
        while (j < text.length && /\s/.test(text[j])) j += 1
        if (text[j] === '{') {
          const wrapped = readObjectLiteral(text, j)
          if (wrapped) addFromObject(wrapped, 'register-call', m.index)
        }
      }
      continue
    }
    let j = i
    while (j < text.length && /\s/.test(text[j])) j += 1
    if (text[j] === '{') {
      const obj = readObjectLiteral(text, j)
      if (obj) addFromObject(obj, 'register-call', m.index)
    }
  }

  // ② 长得像工具 schema 的对象：顶层同时有 description + parameters/inputSchema
  //
  //   ★ 这条路径**只认「name: 'x'」这个属性**，所以天然排除了「提及」：
  //     - 数组字面量里的名字（['a','b'].includes(name)）**没有 name 属性** ⇒ 不算；
  //     - 与别的工具名并列出现的字符串集合（同上）⇒ 不算；
  //     - 注释、���志文案里的名字 ⇒ 没有 name 属性 ⇒ 不算。
  //   ★ 之前把「过度认领」算到这条路径头上是**误判**（task-70 验收员的判断）；
  //     真正的过度认领来自 lib/tool-ownership.js 里那一轮
  //     「去包里源码找字面量」的兜底（它把 dsh-better-sidebar 顺带提到的
  //     create_goal 认领成了侧栏插件的）—— 那一轮已经删掉了。
  //   ★ 保留这条路径的理由：很多插件把工具定义写成一个 schema 对象，
  //     再由别处统一 register —— 那仍然是**这个包自己的工具定义**，不是提及。
  for (const hit of scanNameProps(text)) {
    if (hit.objStart < 0) continue
    const window = text.slice(hit.index, hit.index + 400)
    if (!/description\s*:/.test(window)) continue
    const obj = readObjectLiteral(text, hit.objStart, 60000)
    if (!obj) continue
    const { keys } = topLevelProps(obj)
    if (!keys.has('description')) continue
    if (!(keys.has('parameters') || keys.has('inputSchema') || keys.has('input_schema'))) continue
    add(hit.value, 'schema-shape', hit.index, false)
  }

  // ③ ★★ 2026-12-09（t47）：**导出的「工具名清单数组」** ——
  //   有一族插件把「我提供哪些工具」写成 `export const XXX_TOOL_NAMES = ['a_x', 'a_y']`，
  //   那些名字**不以 `name: 'x'` 的形式出现** ⇒ ①②两条路径都看不见它们
  //   ⇒ 有几个工具会被漏认成「独立工具」（真机上就有一个）。
  //   ★ 这条路径**只认 export 出来、≥2 项、全部同前缀、不含状态词**的数组
  //     （见 scanExportedToolLists）—— 插件里的配置表 / 证据表 / 文件表长得也像数组，
  //     认了它们会**凭空造出不存在**的工具（比漏认更糟）。
  //   ★ 名字形状还得过 NAME_RE（小写开头 + 字母数字下划线）。
  for (const list of scanExportedToolLists(text)) {
    for (const value of list.values) add(value, 'exported-tool-list', list.index, false)
  }

  return found
}

/**
 * 抽「宿主**真的注册了**」的工具名。
 *
 * ★ 这是本机制的核心改动（2026-12-01，task-61）：
 *   以前这里返回的是「源码里长得像工具名的字符串」——那是**候选**，
 *   混着老名字、注释、夹具、内部别名（实测 dsh-goal-contract 因此多算了
 *   goal_ack / goal_contract_claim / goal_query 这 3 个宿主早就不注册的名字）。
 *   现在多一道**确认**：候选里只有「宿主工具表」真的有的才算数。
 *
 * ★ 为什么不拿插件自己导出的常量数组当权威：
 *   dsh-goal-contract 的 `GOAL_TOOL_NAMES`（17 个）是「本插件**定义**了哪些工具」
 *   的**历史名单**（老名字都还在，老测试照常能调它们），
 *   真正注册出去的是 `GOAL_TOOL_NAMES_VISIBLE` 过滤后的那一份
 *   （`tctx.tools.register(definition)` 那一行）。
 *   两份都不是「宿主现在真的注册了什么」——只有宿主工具表是。
 *
 * ★ opts.hostTools 不给 ⇒ **不过滤**（老行为，报告脚本仍按候选口径统计）。
 *
 * @param {string} text 源码文本
 * @param {string} relPath 相对路径（只用于记证据）
 * @param {{hostTools?:Set<string>|string[]|{names?:string[]}}} [opts]
 * @returns {Map<string,{kinds:Set<string>,files:Set<string>,lines:number[]}>}
 */
export function extractFromSource(text, relPath, opts = {}) {
  const all = extractCandidatesFromSource(text, relPath)
  const host = toHostToolSet(opts.hostTools)
  if (!host) return all
  const confirmed = new Map()
  for (const [name, info] of all) {
    if (host.has(name)) confirmed.set(name, info)
  }
  return confirmed
}

/* ────────────────────── 名字是**拼出来的**（模板串前缀） ────────────────────── */

/**
 * ★ 「工具名不是字面量，是模板串拼出来的」—— 抽出它的**常量前缀**。
 *
 * 形状（就认这一种）：反引号模板串，且**常量部分在 `${` 之前** ——
 *   形如 `某个常量前缀${变量}` ⇒ 取到的就是 `${` 之前那段常量。
 *   `${` 之后那截**不猜**（运行时才知道）—— 拿不到就不拿。
 *
 * ★ 证据门槛（宁可少认不可乱认）：
 *   ① **同一个文件里**必须真的出现注册标记（默认 `tools.register(` 或 `defineTool(`，
 *      见 {@link NAME_PREFIX_REGISTER_MARKS}）—— 两种都没有的文件，
 *      里面那些模板串多半是日志文案、报错信息，不是「工具名怎么拼」。
 *   ② 前缀**长度 ≥ 3**。
 *   ③ 前缀**不含空格**，且只允许「工具名里会出现」的字符
 *      （字母 / 数字 / `_` / `.` / `-`，且首字符是字母或数字）。
 *   ④ 注释里的模板串**不算**（扫源码时跳过注释）。
 *
 * @param {string} text 源码文本
 * @returns {string[]} 去重后的常量前缀（保持出现顺序）
 */
const NAME_PREFIX_REGISTER_MARK = 'tools.register(';

/**
 * ★ 「一段字符串够不够格当工具名前缀」的**唯一**判据（本仓别处也要用，所以导出）。
 *
 * 门槛：首字符是字母或数字、只含工具名里会出现的字符（字母 / 数字 / `_` / `.` / `-`）、
 * 且**总长 ≥ 3**。太短的前缀（`a_`、`x`）会把无关的工具一网打尽 ⇒ 一律不认。
 *
 * ★ 为什么要导出来：`lib/tool-ownership.js` 要从**已认领的工具名**反推前缀
 * （唯一映射推断），它必须与这里**同一套**门槛 —— 两套判据就会出现
 * 「扫描阶段认了、推断阶段不认」这种自相矛盾的说法。
 */
export const NAME_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,}$/;

/**
 * 「这个文件能不能声明名字前缀」的证据标记。
 *
 * ★ 2026-12-14（t16）：**从一条放宽成两条**。
 *   原来只认 `tools.register(`：注册点必须**同一个文件**里出现，那段模板串才算
 *   「工具名怎么拼」。实测漏掉的形状（宿主 app.asar 里真实存在）：
 *     · 有的包在 A 文件写 `defineTool({ name: `präfix_${x}` })`，
 *       注册却发生在 B 文件（或者在包级的注册表对象上）——
 *       A 文件里压根没有 `tools.register(`，前缀就此丢掉。
 *   `defineTool(` 同样是「这里在定义一个工具」的**磁盘事实**，
 *   放宽到它不会凭空造名字（前缀只用来**匹配已经注册的工具名**，
 *   匹配不上就等于没认，见 applyNamePrefixOwnership 的三条硬规矩）。
 */
const NAME_PREFIX_REGISTER_MARKS = [NAME_PREFIX_REGISTER_MARK, 'defineTool('];

/** 跳过一个普通引号字符串（'...' / "..."），返回结束后的下标。 */
function skipQuotedLiteral(text, i) {
  const quote = text[i];
  const n = text.length;
  let j = i + 1;
  while (j < n) {
    if (text[j] === '\\') { j += 2; continue; }
    if (text[j] === quote) return j + 1;
    j += 1;
  }
  return n;
}

/**
 * 读一个反引号模板串：返回 { prefix, end }。
 * prefix = **第一个** `${` 之前的常量部分（模板串里没有 `${` ⇒ 空串）。
 */
function readTemplateLiteral(text, start) {
  const n = text.length;
  let i = start + 1;
  let head = '';
  let sawInterpolation = false;
  while (i < n) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) break;
      if (!sawInterpolation) head += next;
      i += 2;
      continue;
    }
    if (ch === '`') return { prefix: sawInterpolation ? head : '', end: i + 1 };
    if (ch === '$' && text[i + 1] === '{') {
      sawInterpolation = true;
      i = skipInterpolation(text, i + 2);
      continue;
    }
    if (!sawInterpolation) head += ch;
    i += 1;
  }
  return { prefix: '', end: n };
}

/** 跳过一个 `${ ... }` 插值（认里面的字符串 / 嵌套模板串 / 花括号配平）。 */
function skipInterpolation(text, i) {
  const n = text.length;
  let depth = 1;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") { i = skipQuotedLiteral(text, i); continue; }
    if (ch === '`') { i = readTemplateLiteral(text, i).end; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return n;
}

/**
 * 抽「工具名是模板串拼出来的」那种写法的**常量前缀**。
 *
 * @param {string} text 源码文本
 * @param {{registerMarks?: string[]}} [opts] `registerMarks` = 「什么算注册证据」的那组标记；
 *   不给就用 {@link NAME_PREFIX_REGISTER_MARKS}（`tools.register(` + `defineTool(`）。
 *   ★ 传它的是宿主扫描那条路：宿主自带包的注册点可能落在**另一个文件**，
 *     只看 `tools.register(` 会把前缀整个丢掉。
 * @returns {string[]} 去重后的前缀（按出现顺序）
 */
export function extractNamePrefixes(text, opts = {}) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  // ★ 证据门槛 ①：这个文件里必须**真的**出现注册标记（默认两条，见 NAME_PREFIX_REGISTER_MARKS）。
  const marks = Array.isArray(opts.registerMarks) && opts.registerMarks.length > 0
    ? opts.registerMarks
    : NAME_PREFIX_REGISTER_MARKS;
  let hasEvidence = false;
  for (const mark of marks) {
    if (typeof mark === 'string' && mark && text.includes(mark)) { hasEvidence = true; break; }
  }
  if (!hasEvidence) return out;
  const seen = new Set();
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { i = skipQuotedLiteral(text, i); continue; }
    if (ch === '`') {
      const r = readTemplateLiteral(text, i);
      i = r.end;
      const p = r.prefix;
      // ★ 证据门槛 ②③④：长度 ≥ 3 / 不含空格 / 只含工具名里会有的字符。
      if (!p || p.length < 3 || /\s/.test(p) || !NAME_PREFIX_RE.test(p)) continue;
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      continue;
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------- 启用 / 关闭 判定
// ---------------------------------------------------- 启用 / 关闭 判定

/**
 * 读 patch 文件，抽出插件条目：{ id, name, disabled }。
 *
 * patch 文件的形状（宿主的 loader patch 格式）：
 *   - id: xxx              ← 直接声明一个插件条目
 *     name: yyy           ← 这个插件由哪个包提供
 *     disabled: true      ← 关掉它
 *   - insert:              ← 往树里插入一批插件
 *       - id: a
 *         name: b
 */
function parsePatchEntries(text) {
  const out = []
  const lines = text.split('\n')
  let cur = null
  let mode = null
  const unquote = (s) => String(s).trim().replace(/^['"]/, '').replace(/['"]$/, '')
  const flush = () => { if (cur && cur.id) out.push(cur); cur = null }

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const t = raw.trim()

    if (indent === 0 && t.startsWith('- ')) {
      flush()
      const rest = t.slice(2).trim()
      if (rest === 'insert:') { mode = 'insert'; cur = null; continue }
      const m = /^id:\s*(.+)$/.exec(rest)
      if (m) { cur = { id: unquote(m[1]), name: '', disabled: false, disabledExpr: false }; mode = 'top' }
      else { mode = null }
      continue
    }

    if (mode === 'insert' || mode === 'insert-item') {
      const m = /^-\s+id:\s*(.+)$/.exec(t)
      if (m) { flush(); cur = { id: unquote(m[1]), name: '', disabled: false, disabledExpr: false }; mode = 'insert-item'; continue }
      if (cur) {
        const nm = /^name:\s*(.+)$/.exec(t)
        if (nm) { cur.name = unquote(nm[1]); continue }
        const dm = /^disabled:\s*(.+)$/.exec(t)
        if (dm) {
          const v = dm[1].trim()
          if (v === 'true') cur.disabled = true
          else if (v === 'false') cur.disabled = false
          else cur.disabledExpr = true
          continue
        }
      }
      continue
    }

    if (mode === 'top' && cur) {
      const nm = /^name:\s*(.+)$/.exec(t)
      if (nm) { cur.name = unquote(nm[1]); continue }
      const dm = /^disabled:\s*(.+)$/.exec(t)
      if (dm) {
        const v = dm[1].trim()
        if (v === 'true') cur.disabled = true
        else if (v === 'false') cur.disabled = false
        else cur.disabledExpr = true
        continue
      }
    }
  }
  flush()
  return out
}

/**
 * 按宿主的 patch 层算出「哪些包当前被接进宿主」。
 *
 * 宿主的树是这样拼的（profile 根目录 cordis.yml 的注释原话）：
 *   每个 bundle（package.json 的 dsh.profile.bundles）自己的 cordis.patch.yml
 *   → 然后 profile 根目录的 cordis.patch.yml
 *   → 然后 --patch 覆盖层
 *
 * 所以**装了包 ≠ 接上了**。只有被某一层声明、且最终没被 disabled 的插件才会真的加载。
 * 声明按 id 覆盖：后一层同 id 的条目盖掉前一层。
 */
function resolveEnabledPlugins(cfg, packages) {
  const profileDir = path.dirname(cfg.nodeModules)
  const result = {
    bundles: [],
    layers: [],
    byId: new Map(),        // id -> { id, name, disabled, layer }
    pkgPluginIds: new Map(), // 包名 -> 该包提供的插件 id 列表
    installed: new Set(packages.map((p) => p.name)),
    profileDir,
    notes: [],
  }
  let profileJson = null
  try { profileJson = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')) } catch { /* 读不到就当没有 bundles */ }
  result.bundles = Array.isArray(profileJson?.dsh?.profile?.bundles) ? profileJson.dsh.profile.bundles : []

  // 每一层：bundle 的 patch → profile 自己的 patch
  const layers = []
  for (const b of result.bundles) {
    const f = path.join(cfg.nodeModules, b, 'cordis.patch.yml')
    layers.push({ label: 'bundle ' + b, file: fs.existsSync(f) ? f : null })
  }
  layers.push({ label: 'profile', file: path.join(profileDir, 'cordis.patch.yml') })

  for (const layer of layers) {
    if (!layer.file) {
      result.notes.push('bundle ' + layer.label + ' 没有 cordis.patch.yml，跳过')
      continue
    }
    let text = ''
    try { text = fs.readFileSync(layer.file, 'utf8') } catch { continue }
    const entries = parsePatchEntries(text)
    result.layers.push({ label: layer.label, file: layer.file, entries: entries.length })
    for (const e of entries) result.byId.set(e.id, { ...e, layer: layer.label })
  }

  // 每个已装包自己的 cordis.patch.yml 声明了哪些插件 id（name → 包名）
  for (const pkg of packages) {
    const f = path.join(pkg.dir, 'cordis.patch.yml')
    if (!fs.existsSync(f)) continue
    let text = ''
    try { text = fs.readFileSync(f, 'utf8') } catch { continue }
    for (const e of parsePatchEntries(text)) {
      if (!e.name) continue
      if (!result.pkgPluginIds.has(e.name)) result.pkgPluginIds.set(e.name, [])
      result.pkgPluginIds.get(e.name).push(e.id)
    }
  }

  return result
}

/**
 * 某个包当前的状态。
 * @returns {{state:'enabled'|'disabled'|'not-wired'|'unknown', reason:string}}
 */
function packageState(pkgName, enabledInfo) {
  const { byId, pkgPluginIds, installed } = enabledInfo
  // ① 这个包自己声明的插件 id，有没有在最终树里且没被 disabled
  const ids = pkgPluginIds.get(pkgName) || []
  for (const id of ids) {
    const decl = byId.get(id)
    if (!decl) continue
    if (decl.disabled) return { state: 'disabled', reason: '插件 ' + id + ' 在 ' + decl.layer + ' 被 disabled' }
    return { state: 'enabled', reason: '插件 ' + id + ' 在 ' + decl.layer + ' 启用' }
  }
  // ② 有没有哪一层的条目直接声明「包名就是它」
  for (const decl of byId.values()) {
    if ((decl.name || decl.id) !== pkgName) continue
    if (decl.disabled) return { state: 'disabled', reason: '条目 ' + decl.id + ' 在 ' + decl.layer + ' 被 disabled' }
    return { state: 'enabled', reason: '条目 ' + decl.id + ' 在 ' + decl.layer + ' 启用' }
  }
  // ③ 有没有条目声明了一个**同名但没装**的包（配置写错了，接不上）
  const unscoped = pkgName.includes('/') ? pkgName.split('/').pop() : pkgName
  for (const decl of byId.values()) {
    if (decl.id !== unscoped) continue
    if ((decl.name || decl.id) === pkgName) continue
    if (installed.has(decl.name || decl.id)) continue
    return {
      state: 'not-wired',
      reason: '配置里声明的插件 id 是 ' + decl.id + '（' + (decl.name || decl.id)
        + '，本机没装这个包），而 ' + pkgName + ' 自己提供的插件 id 没人声明 —— 两者对不上，等同没接上',
    }
  }
  return { state: 'not-wired', reason: '装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明）' }
}

// ------------------------------------------------------------------ 包枚举
// -------------------------------------------------------------- 包枚举

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

function listPackages(root) {
  const out = []
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(root, e.name)
    if (!isDir(full)) continue
    if (e.name.startsWith('@')) {
      let subs
      try { subs = fs.readdirSync(full, { withFileTypes: true }) } catch { continue }
      for (const s of subs) {
        const sp = path.join(full, s.name)
        if (s.name.startsWith('.') || !isDir(sp)) continue
        out.push({ name: e.name + '/' + s.name, dir: sp })
      }
    } else {
      out.push({ name: e.name, dir: full })
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

function collectSources(pkgDir, maxFiles, maxDepth = 6) {
  const files = []
  const stack = [{ dir: pkgDir, depth: 0 }]
  while (stack.length && files.length < maxFiles) {
    const cur = stack.pop()
    let entries
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (files.length >= maxFiles) break
      if (e.name.startsWith('.')) continue
      const full = path.join(cur.dir, e.name)
      let dir = e.isDirectory()
      let file = e.isFile()
      if (!dir && !file) {
        if (isDir(full)) dir = true
        else {
          try { if (fs.statSync(full).isFile()) file = true } catch { /* 忽略 */ }
        }
      }
      if (dir) {
        if (SKIP_DIRS.has(e.name)) continue
        if (cur.depth >= maxDepth) continue
        stack.push({ dir: full, depth: cur.depth + 1 })
      } else if (file) {
        if (!SOURCE_EXT.has(path.extname(e.name).toLowerCase())) continue
        files.push(full)
      }
    }
  }
  return files
}

function entryCandidates(pkg) {
  const cands = []
  const push = (v) => {
    if (typeof v !== 'string' || !v) return
    if (v.startsWith('./')) v = v.slice(2)
    if (v.startsWith('/')) return
    if (v.startsWith('node:') || v.startsWith('http') || v.startsWith('data:')) return
    cands.push(v)
  }
  const exp = pkg.exports
  if (typeof exp === 'string') push(exp)
  else if (exp && typeof exp === 'object') {
    const walk = (node) => {
      if (typeof node === 'string') { push(node); return }
      if (!node || typeof node !== 'object') return
      for (const cond of ['import', 'module', 'require', 'default', 'node', 'browser']) {
        if (cond in node) { walk(node[cond]); return }
      }
    }
    if ('.' in exp) walk(exp['.'])
    for (const key of Object.keys(exp)) {
      if (key === '.') continue
      walk(exp[key])
    }
  }
  push(pkg.main)
  push(pkg.module)
  push(pkg.browser)
  if (pkg.dsh && typeof pkg.dsh.entry === 'string') push(pkg.dsh.entry)
  if (pkg.cordis && typeof pkg.cordis.entry === 'string') push(pkg.cordis.entry)
  return [...new Set(cands)]
}

const EXTS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']

function resolveEntries(pkgDir, cands) {
  const found = []
  const seen = new Set()
  const tryPath = (rel) => {
    const p = path.join(pkgDir, rel)
    if (seen.has(p)) return false
    seen.add(p)
    let st
    try { st = fs.statSync(p) } catch { return false }
    if (!st.isFile()) return false
    if (!SOURCE_EXT.has(path.extname(p).toLowerCase())) return false
    found.push(p)
    return true
  }
  for (const c of cands) {
    const ext = path.extname(c)
    const stem = ext ? c.slice(0, -ext.length) : c
    let ok = tryPath(c)
    if (!ok && ext) { for (const e of EXTS) { if (tryPath(stem + e)) { ok = true; break } } }
    if (!ok && !ext) { for (const e of EXTS) { if (tryPath(c + e)) { ok = true; break } } }
    if (!ok) { for (const e of EXTS) { if (tryPath(stem + '/index' + e)) { ok = true; break } } }
  }
  return found
}

/**
 * 扫一个包：抽出它注册了哪些工具名。
 *
 * 与 scripts/scan-package-tools.mjs 的主流程**同一套逻辑**（那边调
 * extractFromSource + isProductionPath，这里只是把它包成一个能直接用的函数）。
 *
 * 只看**生产代码**（测试 / 脚本 / 示例目录里的「工具名」多半是夹具，不是真注册）。
 *
 * @param {string} pkgDir 包目录
 * @param {object} pkgJson 该包的 package.json（已解析）
 * @param {{maxFiles?:number, maxFileBytes?:number, maxDepth?:number}} [opts]
 * @returns {{tools:string[], filesScanned:number, entries:string[], status:string, note:string,
 *            namePrefixes:string[]}}
 *   status: 'ok' | 'no-package-json' | 'entry-unresolved' | 'entry-unreadable'
 *   namePrefixes: 「工具名是 `前缀${变量}` 拼出来的」那种写法的**常量前缀**
 *     （与 tools 里的字面量名字**并列**，不是它的子集）
 */
export function scanPackageToolNames(pkgDir, pkgJson, opts = {}) {
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : 800;
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) ? opts.maxFileBytes : 4 * 1024 * 1024;
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 6;
  // ★ 宿主工具表：给了就当**权威口径**，只认宿主真的注册了的那一批。
  const hostTools = toHostToolSet(opts.hostTools);

  const out = {
    tools: [],
    scanned: [],
    notRegistered: [],
    // ★ 「名字是模板串拼出来的」那种工具：只拿**常量前缀**，不猜变量那截。
    namePrefixes: [],
    filesScanned: 0,
    entries: [],
    status: 'ok',
    note: '',
    selfCheck: null,
  };
  if (!pkgJson || typeof pkgJson !== 'object') {
    out.status = 'no-package-json';
    out.note = '扫到 0 个工具：读不到 package.json';
    out.selfCheck = { scanned: 0, registered: 0, dropped: 0, note: out.note };
    return out;
  }
  // ★ 对不存在的目录：如实说「扫到 0 个」，**绝不抛错**（2026-12-01，task-61）。
  if (!isDir(pkgDir)) {
    out.status = 'dir-missing';
    out.note = '扫到 0 个工具：包目录不存在或读不到（' + pkgDir + '）';
    out.selfCheck = { scanned: 0, registered: 0, dropped: 0, note: out.note };
    return out;
  }

  out.entries = resolveEntries(pkgDir, entryCandidates(pkgJson));
  const files = collectSources(pkgDir, maxFiles, maxDepth);
  const found = new Map();
  // ★ 「名字是模板串拼出来的」那些工具的前缀（常量部分，变量那截不猜）。
  const prefixSet = new Set();
  for (const f of files) {
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (!st.isFile() || st.size > maxFileBytes) continue;
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const rel = path.relative(pkgDir, f).split(path.sep).join('/');
    if (!isProductionPath(rel)) continue;
    out.filesScanned += 1;
    // ★ 抽**候选**（源码里长得像工具名的字符串），确认交给下面的宿主工具表。
    const hits = extractCandidatesFromSource(text, rel);
    for (const [name, info] of hits) {
      if (!found.has(name)) {
        found.set(name, { kinds: new Set(info.kinds), files: new Set(info.files), lines: [...info.lines] });
        continue;
      }
      const prev = found.get(name);
      for (const k of info.kinds) prev.kinds.add(k);
      for (const fl of info.files) prev.files.add(fl);
      if (prev.lines.length < 3) prev.lines.push(...info.lines.slice(0, 3 - prev.lines.length));
    }
    // ★ 抽**名字前缀**（工具名是 `前缀${变量}` 拼出来的那种）。
    for (const p of extractNamePrefixes(text)) prefixSet.add(p);
  }
  out.namePrefixes = [...prefixSet].sort();

  // ★ 分成两栏：**候选** vs **宿主真的注册了**。
  out.scanned = [...found.keys()].sort();
  if (hostTools) {
    out.tools = out.scanned.filter((name) => hostTools.has(name));
    out.notRegistered = out.scanned.filter((name) => !hostTools.has(name));
  } else {
    out.tools = out.scanned;
    out.notRegistered = [];
  }

  if (out.entries.length === 0) {
    out.status = 'entry-unresolved';
    out.note = 'package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件）';
  } else if (out.filesScanned === 0) {
    out.status = 'entry-unreadable';
    out.note = '入口文件在，但包里没读到任何可解析的**生产代码**文件（可能只有测试/脚本）';
  }
  // 兜底自检：把「扫到几个 / 宿主认了几个 / 被丢掉几个」写成一句话，
  // 让调用方**不必再猜**这次到底扫出了什么（扫到 0 个时这句话最要紧）。
  out.note = (out.note ? out.note + '；' : '')
    + '扫到 ' + out.scanned.length + ' 个候选，宿主真的注册了 ' + out.tools.length + ' 个'
    + (out.notRegistered.length > 0
      ? '（宿主没有的 ' + out.notRegistered.length + ' 个：' + out.notRegistered.join('、') + '）'
      : '')
    + (out.namePrefixes.length > 0
      ? '；名字是模板串拼出来的，认出了 ' + out.namePrefixes.length + ' 个前缀：' + out.namePrefixes.join('、')
      : '');
  out.selfCheck = {
    scanned: out.scanned.length,
    registered: out.tools.length,
    dropped: out.notRegistered.length,
    // ★ 「名字是拼出来的」那种工具的前缀个数（字面量候选里**不含**它们）。
    prefixes: out.namePrefixes.length,
    hostTableSize: hostTools ? hostTools.size : null,
    note: out.note,
  };
  return out;
}

export {
  SOURCE_EXT,
  SKIP_DIRS,
  NON_PROD_DIRS,
  isProductionPath,
  readObjectLiteral,
  topLevelProps,
  pickName,
  constStrings,
  constObjects,
  scanNameProps,
  extractCandidatesFromSource,
  parsePatchEntries,
  resolveEnabledPlugins,
  packageState,
  isDir,
  listPackages,
  collectSources,
  entryCandidates,
  resolveEntries,
  readArrayStrings,
  sameFamilyPrefix,
  scanExportedToolLists,
  TOOL_LIST_FORBIDDEN_WORDS,
}

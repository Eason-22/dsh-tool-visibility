#!/usr/bin/env node
/**
 * scripts/audit-tools.mjs —— dsh-dynamic-tools 的「工具真实使用量」统计（只读脚本）
 *
 * 它做什么：
 *   1. **只读**扫描 <DSH_HOME>/sessions 下的会话存档（zstd 解压，逐行读 JSONL 事件）；
 *   2. 按工具名聚合三类数据：
 *        calls    —— tool/call 事件次数
 *        sessions —— 出现过该工具调用的**会话数**（同一会话调 100 次只算 1）
 *        bytes    —— 该工具在 request/header 里那条 schema 的 JSON.stringify(...).length
 *      · bytes 的取值口径：**最近一份包含该工具的请求头**（同一工具在多份请求头里出现时取时间最新的那一份）。
 *        选它而不是中位数，是因为它代表「当前真实生效的定义大小」，与插件运行时看到的工具表一致；
 *        中位数会把历史版本的旧定义混进来，对「这次能省多少 token」没有参考价值。
 *   3. 取「当前注册表」：最近 48 小时内、工具条数最多的那份 request/header 的工具名集合
 *      （沿用 dsh-lazy-tools 的 eager-audit.mjs 里 liveToolSet() 的口径与回看窗口）；
 *   4. 产出插件要读的 policy.json（原子写：先写 .tmp 再 rename），并打印一张人看的中文表。
 *
 * 它不做什么（硬约束）：
 *   - 不删、不移动、不重命名、**不写入** <DSH_HOME>/sessions 下的任何东西 —— 全程只读；
 *   - 除了 policy.json 与它的 .tmp 中间文件，不写任何别的文件；
 *   - 不联网，不引入第三方依赖（只用 node: 内置模块）。
 *
 * 用法：
 *   node scripts/audit-tools.mjs                    # 最近 7 天，写默认位置的 policy.json
 *   node scripts/audit-tools.mjs --days 30          # 换时间窗口
 *   node scripts/audit-tools.mjs --dry-run          # 只打印表，不写文件
 *   node scripts/audit-tools.mjs --out /tmp/x.json  # 写到指定路径（自检用）
 *   node scripts/audit-tools.mjs --profile web      # 换 profile（决定默认输出目录）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// 保护名单、判定阈值、token 换算一律从判定层拿，脚本里不再写第二份，避免两处口径漂移。
import { PROTECT_TOOLS, DEFAULTS, estimateTokens } from '../lib/policy.js'

// ------------------------------------------------------------------ 配置

const CFG = {
  dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  profile: 'desktop',
  days: 7,
  topN: 40,
  dryRun: false,
  out: '',
  selfCheck: '',
  // 「当前注册表」的回看窗口：只看最近这么多小时内的请求头。
  liveLookbackHours: 48,
}

/** 判定阈值：与插件 lib/policy.js 的 DEFAULTS 完全一致（20 次 / 2% 会话覆盖）。 */
const MIN_CALLS = DEFAULTS.minCalls
const MIN_SESSION_RATIO = DEFAULTS.minSessionRatio
const PROTECT_SET = new Set(PROTECT_TOOLS)

const message = error => (error instanceof Error ? error.message : String(error))

// ------------------------------------------------------------ 参数解析

function parseArgs(argv) {
  const cfg = { ...CFG }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('参数 ' + arg + ' 后面缺值')
      i += 1
      return value
    }
    if (arg === '--days') cfg.days = Number(next())
    else if (arg === '--profile') cfg.profile = next()
    else if (arg === '--top') cfg.topN = Number(next())
    else if (arg === '--dsh-home') cfg.dshHome = next()
    else if (arg === '--out') cfg.out = next()
    else if (arg === '--self-check') cfg.selfCheck = next()
    else if (arg === '--dry-run') cfg.dryRun = true
    else if (arg === '--help' || arg === '-h') { printHelp(); process.exit(0) }
    else throw new Error('不认识的参数：' + arg)
  }
  if (!Number.isFinite(cfg.days) || cfg.days <= 0) throw new Error('--days 必须是正数')
  if (!Number.isFinite(cfg.topN) || cfg.topN <= 0) throw new Error('--top 必须是正数')
  if (!cfg.profile) throw new Error('--profile 不能为空')
  return cfg
}

function printHelp() {
  console.log([
    '用法：node scripts/audit-tools.mjs [选项]',
    '',
    '  --days N        统计最近 N 天（默认 7）',
    '  --profile NAME  profile 名，决定默认输出目录（默认 desktop）',
    '  --top N         表里最多列 N 行（默认 40）',
    '  --out PATH      把 policy.json 写到指定路径',
    '  --dsh-home PATH 指定 DSH 状态目录（默认 $DSH_HOME 或 ~/.dsh）',
    '  --dry-run       只打印表，不写任何文件',
    '  --self-check PATH  只校验一个已写好的 policy.json（不扫描、不写盘）',
  ].join('\n'))
}

/**
 * 自检：校验一份已写好的 policy.json 是否符合插件读它时的要求。
 * 任何一项不满足就退出 1（供 CI / 人工一键复跑）。
 * @param {string} file
 */
function selfCheck(file) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    console.error('自检失败：文件读不了或不是合法 JSON：' + file + ' -> ' + message(error))
    process.exit(1)
  }
  const tools = data && data.tools
  const problems = []
  console.log('自检 ' + file)
  console.log('  generatedAt = ' + (data && data.generatedAt))
  console.log('  windowDays = ' + (data && data.windowDays) + '，totalSessions = ' + (data && data.totalSessions) +
    '，totalCalls = ' + (data && data.totalCalls))
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) {
    problems.push('tools 不是对象')
  } else {
    const names = Object.keys(tools)
    const used = names.filter(name => Number(tools[name]?.calls) > 0)
    const unused = names.filter(name => Number(tools[name]?.calls) === 0)
    console.log('  tools 键数 = ' + names.length + '（要求 >= 50）')
    console.log('  calls 大于 0 的条目 = ' + used.length + '（要求 >= 1）')
    console.log('  calls 等于 0 的条目 = ' + unused.length + '（要求 >= 1）')
    if (names.length < 50) problems.push('tools 键数不足 50（实际 ' + names.length + '）')
    if (used.length < 1) problems.push('没有任何 calls 大于 0 的条目')
    if (unused.length < 1) problems.push('没有任何 calls 等于 0 的条目')
  }
  if (problems.length > 0) {
    console.error('自检失败：' + problems.join('；'))
    process.exit(1)
  }
  console.log('  自检通过')
  process.exit(0)
}

// ------------------------------------------------- 扫描会话存档（只读）

/**
 * 列出时间窗口内的会话存档文件。**只读**：只 stat，不动任何东西。
 * @param {string} dshHome DSH 状态目录
 * @param {number} since 时间戳（毫秒），窗口下界
 */
function listSessionFiles(dshHome, since) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) return null
  const files = []
  for (const project of fs.readdirSync(root)) {
    const projectDir = path.join(root, project)
    let st
    try { st = fs.statSync(projectDir) } catch { continue }
    if (!st.isDirectory()) continue
    let sessions
    try { sessions = fs.readdirSync(projectDir) } catch { continue }
    for (const session of sessions) {
      const file = path.join(projectDir, session, 'session.v4.jsonl.zstd')
      try {
        const s = fs.statSync(file)
        if (s.mtimeMs >= since) files.push({ file, mtime: s.mtimeMs, project, session })
      } catch { /* 没有存档文件的会话跳过 */ }
    }
  }
  return files
}

/**
 * 两份请求头比大小：工具条数多的赢；条数一样时时间新的赢。
 * @param {{count:number,time:number}} a
 * @param {{count:number,time:number}} b
 */
function betterHeader(a, b) {
  if (a.count !== b.count) return a.count > b.count
  return a.time > b.time
}

/**
 * 逐个会话解压、扫事件、聚合。单个会话解压失败只计数跳过，不中断整体扫描。
 *
 * @param {Array<{file:string,mtime:number,project:string,session:string}>} files
 * @param {number} since 窗口下界（毫秒）
 * @param {number} liveHorizon 「当前注册表」回看窗口下界（毫秒）
 */
function scan(files, since, liveHorizon) {
  const calls = new Map()        // 工具名 -> 调用次数
  const perSession = new Map()   // 工具名 -> Set(会话键)，用来算「会话覆盖」
  const defs = new Map()         // 工具名 -> { time, schema }，bytes 的来源
  let totalCalls = 0
  let readErrors = 0
  let sessionsWithCalls = 0
  let bestRecent = null         // 48 小时窗口内、工具条数最多的请求头
  let bestOverall = null        // 全部请求头里工具条数最多的（48 小时内没有请求头时的兜底）

  for (const entry of files) {
    let text
    try {
      text = zlib.zstdDecompressSync(fs.readFileSync(entry.file)).toString('utf8')
    } catch {
      readErrors += 1   // 正在写入的会话可能读到半截帧，跳过即可
      continue
    }
    const sessionKey = entry.project + '/' + entry.session
    let sawCall = false

    for (const line of text.split('\n')) {
      if (!line.includes('"tool/call"') && !line.includes('"request/header"')) continue
      let event
      try { event = JSON.parse(line) } catch { continue }

      if (event.type === 'tool/call') {
        const name = event.data?.name
        if (typeof name !== 'string' || name.length === 0) continue
        const at = typeof event.time === 'number' ? event.time : entry.mtime
        if (at < since) continue
        totalCalls += 1
        sawCall = true
        calls.set(name, (calls.get(name) || 0) + 1)
        let set = perSession.get(name)
        if (!set) { set = new Set(); perSession.set(name, set) }
        set.add(sessionKey)
        continue
      }

      if (event.type === 'request/header') {
        const tools = event.data?.header?.tools
        if (!Array.isArray(tools) || tools.length === 0) continue
        const at = typeof event.time === 'number' ? event.time : entry.mtime
        const names = []
        for (const tool of tools) {
          if (!tool || typeof tool.name !== 'string') continue
          names.push(tool.name)
          // 只留「最近一份包含该工具的请求头」里的那一条 schema；
          // 长度留到扫描结束统一算，避免在 4000+ 会话里反复 JSON.stringify。
          const prev = defs.get(tool.name)
          if (!prev || at >= prev.time) defs.set(tool.name, { time: at, schema: tool })
        }
        const candidate = { count: names.length, time: at, names, session: sessionKey }
        if (!bestOverall || betterHeader(candidate, bestOverall)) bestOverall = candidate
        if (at >= liveHorizon && (!bestRecent || betterHeader(candidate, bestRecent))) bestRecent = candidate
      }
    }
    if (sawCall) sessionsWithCalls += 1
  }

  return { calls, perSession, defs, totalCalls, readErrors, sessionsWithCalls, bestOverall, bestRecent }
}

/**
 * 「现在还存在」的工具名集合（= 当前注册表）。
 * 口径沿用 eager-audit.mjs：优先用回看窗口内工具条数最多的那份请求头；
 * 窗口内一份都没有才退回全部请求头里条数最多的那份。
 */
function liveToolSet(result) {
  const best = result.bestRecent || result.bestOverall
  if (!best) return { names: null, source: null }
  return { names: new Set(best.names), source: best }
}

// ------------------------------------------------------------------ 判定

/**
 * 给一个工具名判「建议」：保护 / 常驻 / 按需。
 * 口径与 lib/policy.js 的 decide() 一致：保护名单优先，其次 calls 或会话覆盖率达标即常驻，否则按需。
 *
 * @param {string} name
 * @param {{calls:number, sessions:number}} stat
 * @param {number} totalSessions
 */
function suggest(name, stat, totalSessions) {
  if (PROTECT_SET.has(name)) return '保护'
  const ratio = totalSessions > 0 ? stat.sessions / totalSessions : 0
  if (stat.calls >= MIN_CALLS || ratio >= MIN_SESSION_RATIO) return '常驻'
  return '按需'
}

// ------------------------------------------------------------- 表格排版

/** 估算字符串在终端里的显示宽度（中日韩字符占 2 列）。 */
function displayWidth(text) {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0)
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      code === 0x2329 || code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    width += wide ? 2 : 1
  }
  return width
}

function padEnd(text, width) {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

function padStart(text, width) {
  return ' '.repeat(Math.max(0, width - displayWidth(text))) + text
}

// --------------------------------------------------------------- 主流程

function main() {
  const cfg = parseArgs(process.argv.slice(2))

  // --self-check：只校验一份已写好的 policy.json，不扫描、不写盘。
  if (cfg.selfCheck) {
    selfCheck(path.resolve(cfg.selfCheck))
    return
  }

  const now = Date.now()
  const since = now - cfg.days * 86400_000
  const liveHorizon = now - cfg.liveLookbackHours * 3600_000

  if (!fs.existsSync(cfg.dshHome)) {
    console.error('找不到 DSH 状态目录：' + cfg.dshHome + '（用 --dsh-home 指一个，或设置 DSH_HOME）')
    process.exit(3)
  }
  const files = listSessionFiles(cfg.dshHome, since)
  if (files === null) {
    console.error('找不到会话存档目录：' + path.join(cfg.dshHome, 'sessions'))
    process.exit(3)
  }

  const scanned = scan(files, since, liveHorizon)
  const live = liveToolSet(scanned)
  if (live.names === null) {
    console.error('窗口内没有找到任何 request/header，无法确定「当前注册表」，本次不出表。')
    process.exit(4)
  }

  const totalSessions = scanned.sessionsWithCalls
  const liveNames = [...live.names]

  // 组装每个工具的统计条目。
  const rows = liveNames.map(name => {
    const set = scanned.perSession.get(name)
    const def = scanned.defs.get(name)
    const stat = {
      calls: scanned.calls.get(name) || 0,
      sessions: set ? set.size : 0,
      bytes: def ? JSON.stringify(def.schema).length : 0,
    }
    return { name, ...stat, advice: suggest(name, stat, totalSessions) }
  })
  rows.sort((a, b) => b.calls - a.calls || b.sessions - a.sessions || a.name.localeCompare(b.name))

  // 窗口内被调用过、但已经不在当前注册表里的名字：单独一段说明，不计入名单。
  const dead = rows.filter(r => r.calls === 0)
  const deadUsed = []
  for (const [name, count] of scanned.calls) {
    if (!live.names.has(name)) deadUsed.push({ name, calls: count })
  }
  deadUsed.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))

  // ---- 汇总
  const protectedRows = rows.filter(r => r.advice === '保护')
  const residentRows = rows.filter(r => r.advice === '常驻')
  const onDemandRows = rows.filter(r => r.advice === '按需')
  const onDemandBytes = onDemandRows.reduce((sum, r) => sum + r.bytes, 0)
  const onDemandTokens = onDemandRows.reduce((sum, r) => sum + estimateTokens(r.bytes), 0)

  // ---- 打印表
  const nameWidth = Math.max(12, ...rows.map(r => displayWidth(r.name)))
  const header = padEnd('工具名', nameWidth) + '  ' + padStart('调用次数', 10) + '  ' +
    padStart('会话覆盖', 10) + '  ' + padStart('定义字符', 10) + '  ' + padEnd('建议', 6)
  const out = []
  out.push('[dsh-dynamic-tools 工具使用统计] ' + new Date(now).toISOString())
  out.push('  窗口：最近 ' + cfg.days + ' 天；扫描会话存档 ' + files.length + ' 个（有工具调用的会话 ' +
    totalSessions + ' 个，工具调用 ' + scanned.totalCalls + ' 次，解压失败跳过 ' + scanned.readErrors + ' 个）')
  out.push('  当前注册表：' + liveNames.length + ' 个工具（取自 ' + String(live.source.session) +
    ' 的请求头，' + new Date(live.source.time).toISOString() + '，共 ' + live.source.count + ' 条）')
  out.push('')
  out.push(header)
  for (const row of rows.slice(0, cfg.topN)) {
    out.push(padEnd(row.name, nameWidth) + '  ' + padStart(String(row.calls), 10) + '  ' +
      padStart(String(row.sessions), 10) + '  ' + padStart(String(row.bytes), 10) + '  ' +
      padEnd(row.advice, 6))
  }
  if (rows.length > cfg.topN) {
    out.push('（当前注册表共 ' + rows.length + ' 个工具，上面只列了调用次数最多的前 ' + cfg.topN + ' 个）')
  }
  out.push('')
  out.push('汇总：当前注册工具 ' + rows.length + ' 个 → 常驻 ' + (protectedRows.length + residentRows.length) +
    ' 个（其中保护 ' + protectedRows.length + ' 个、判定常驻 ' + residentRows.length + ' 个）/ 按需 ' +
    onDemandRows.length + ' 个')
  out.push('      按需工具合计定义字符 ' + onDemandBytes + '，粗估 token 约 ' + onDemandTokens +
    '（字符数 / 3.5）——这就是「全收起来」时理论上能省的上限')
  out.push('      从没用过的工具（calls = 0）：' + dead.length + ' 个')

  if (deadUsed.length > 0) {
    out.push('')
    out.push('已消失（窗口内被调用过，但当前注册表里已经没有，不计入名单）：')
    for (const row of deadUsed.slice(0, 15)) {
      out.push('  - ' + row.name + '（' + row.calls + ' 次）')
    }
    if (deadUsed.length > 15) out.push('  …… 另有 ' + (deadUsed.length - 15) + ' 个')
  }

  // ---- 产物
  const payload = {
    generatedAt: new Date(now).toISOString(),
    windowDays: cfg.days,
    totalSessions,
    totalCalls: scanned.totalCalls,
    tools: {},
  }
  for (const row of rows) {
    payload.tools[row.name] = { calls: row.calls, sessions: row.sessions, bytes: row.bytes }
  }

  const outFile = cfg.out
    ? path.resolve(cfg.out)
    : path.join(cfg.dshHome, 'storages', 'dsh-dynamic-tools', cfg.profile, 'policy.json')

  console.log(out.join('\n'))
  console.log('')

  if (cfg.dryRun) {
    console.log('（--dry-run：不写任何文件。正式产物本来会写到 ' + outFile + '）')
    process.exit(0)
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const tmpFile = outFile + '.tmp'
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8')
  fs.renameSync(tmpFile, outFile)
  console.log('已写出：' + outFile + '（' + Object.keys(payload.tools).length + ' 个工具，totalSessions = ' +
    totalSessions + '，totalCalls = ' + scanned.totalCalls + '）')
  process.exit(0)
}

try {
  main()
} catch (error) {
  console.error('统计失败：' + message(error))
  process.exit(2)
}

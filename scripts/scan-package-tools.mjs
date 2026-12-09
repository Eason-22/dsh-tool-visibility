#!/usr/bin/env node
/**
 * scripts/scan-package-tools.mjs —— 只读扫描「每个插件包到底注册了哪些工具」
 *
 * 它做什么：
 *   1. 枚举 <profile>/node_modules 下**全部**包（不只 dsh-*，含 @scope/*；软链也当包算）；
 *   2. 每个包读 package.json，解析入口文件（main / module / exports / dsh 字段）；
 *   3. 从包内源码里**提取工具注册名**（多种注册形态都认），提取不到就记空，**不猜**；
 *   4. ⚠️ **交叉验证**：拿宿主**真实注册的工具表**（会话 request/header 里的 tools 数组）
 *      对一遍 —— 只有「扫出来属于某包」+「这个名字真在宿主工具表里」的才算数；
 *   5. ⚠️ **启用判定**：按宿主的 patch 层算出「哪些包当前被接进宿主」，
 *      **被关掉的包不进归属映射**；
 *   6. 跟 lib/packages.js 现有的 packageOf() 做差集，列出「有工具但当前认不出归属」的包；
 *   7. 产出 Markdown 报告（docs/tool-ownership-scan.md）。
 *
 * 它不做什么（硬约束）：
 *   - **只读**：除了报告文件与可选的 JSON 原始数据，不写任何别的文件；
 *   - 不改 lib/ 下任何文件（只 import，不写）；
 *   - 不 npm install、不改 profile、不重启宿主、不联网；
 *   - 不把「扫不到」写成「这个包没有工具」——两种状态在报告里分开列。
 *
 * 用法：
 *   node scripts/scan-package-tools.mjs
 *   node scripts/scan-package-tools.mjs --node-modules <dir> --dsh-home <dir>
 *   node scripts/scan-package-tools.mjs --lookback-hours 24 --out <path>
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import { packageOf } from '../lib/packages.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')

// ------------------------------------------------------------------ 配置

const CFG = {
  nodeModules: 'C:/Users/Administrator/.dsh/profiles/desktop/node_modules',
  dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  lookbackHours: 48,
  recentHours: 2,
  out: path.join(PLUGIN_ROOT, 'docs', 'tool-ownership-scan.md'),
  json: '',
  maxFilesPerPackage: 800,
  maxFileBytes: 4 * 1024 * 1024,
  maxSessionFiles: 600,
  maxDepth: 6,
}


// ★ 扫描逻辑（源码解析 / 工具名提取 / 包枚举 / patch 层解析）已经抽到 lib/tool-scan.js。
//   这里**只调用**它，不再自带一份 —— 两份实现迟早对不上，那正是要消灭的病根。
import {
  SOURCE_EXT,
  SKIP_DIRS,
  isProductionPath,
  extractFromSource,
  parsePatchEntries,
  resolveEnabledPlugins,
  packageState,
  isDir,
  listPackages,
  collectSources,
  entryCandidates,
  resolveEntries,
} from '../lib/tool-scan.js'

function parseArgs(argv) {
  const cfg = { ...CFG }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const next = () => {
      const v = argv[i + 1]
      if (v === undefined) throw new Error('参数 ' + a + ' 后面缺值')
      i += 1
      return v
    }
    if (a === '--node-modules') cfg.nodeModules = next()
    else if (a === '--dsh-home') cfg.dshHome = next()
    else if (a === '--lookback-hours') cfg.lookbackHours = Number(next())
    else if (a === '--recent-hours') cfg.recentHours = Number(next())
    else if (a === '--out') cfg.out = next()
    else if (a === '--json') cfg.json = next()
    else if (a === '--help' || a === '-h') {
      console.log([
        '用法：node scripts/scan-package-tools.mjs [选项]',
        '  --node-modules DIR   要扫的 node_modules（默认 ' + CFG.nodeModules + '）',
        '  --dsh-home DIR       DSH 状态目录（默认 $DSH_HOME 或 ~/.dsh）',
        '  --lookback-hours N   宿主工具表的回看窗口小时数（默认 48）',
        '  --recent-hours N     「最近仍在跑」的严格窗口小时数（默认 2）',
        '  --out PATH           报告输出路径（默认 docs/tool-ownership-scan.md）',
        '  --json PATH          额外落一份原始 JSON',
      ].join('\n'))
      process.exit(0)
    } else throw new Error('不认识的参数：' + a)
  }
  if (!Number.isFinite(cfg.lookbackHours) || cfg.lookbackHours <= 0) throw new Error('--lookback-hours 必须是正数')
  if (!Number.isFinite(cfg.recentHours) || cfg.recentHours <= 0) throw new Error('--recent-hours 必须是正数')
  cfg.nodeModules = path.resolve(cfg.nodeModules)
  cfg.dshHome = path.resolve(cfg.dshHome)
  cfg.out = path.resolve(cfg.out)
  if (cfg.json) cfg.json = path.resolve(cfg.json)
  return cfg
}


// -------------------------------------------------------- 宿主工具表

/**
 * 从会话存档里取宿主**真实注册**的工具表。
 * 两套口径：
 *   union —— 回看窗口内所有请求头的并集（「曾经跑过」）
 *   newest —— 每个会话**最新**那份请求头的并集（「最近还在跑」）
 * 因为 dsh-tool-visibility 会把低频工具对主代理收起，只看主代理那一份会把
 * 「被收起的工具」误判成「没注册」；所以用并集 + 每会话最新两份一起看。
 */
function hostToolRegistry(dshHome, lookbackHours, recentHours) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const result = {
    union: new Set(), newest: new Set(), best: null,
    headers: 0, filesScanned: 0, readErrors: 0, sessionsTouched: 0, candidateFiles: 0,
    newestPerSession: new Map(),
  }
  let projects = []
  try { projects = fs.readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()) } catch { return result }
  const horizon = Date.now() - lookbackHours * 3600_000
  const candidates = []
  for (const proj of projects) {
    const pdir = path.join(sessionsRoot, proj.name)
    let sdirs
    try { sdirs = fs.readdirSync(pdir, { withFileTypes: true }) } catch { continue }
    for (const s of sdirs) {
      const sdir = path.join(pdir, s.name)
      if (!isDir(sdir)) continue
      let files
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
  result.candidateFiles = candidates.length
  candidates.sort((a, b) => b.mtime - a.mtime)
  const use = candidates.slice(0, CFG.maxSessionFiles)
  for (const c of use) {
    let text
    try {
      const buf = fs.readFileSync(c.fp)
      text = c.fp.endsWith('.zstd') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
    } catch {
      result.readErrors += 1
      continue
    }
    result.filesScanned += 1
    if (!text.includes('request/header')) continue
    for (const line of text.split('\n')) {
      if (!line.includes('"request/header"')) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      const tools = ev?.data?.header?.tools
      if (!Array.isArray(tools) || tools.length === 0) continue
      result.headers += 1
      const names = []
      for (const t of tools) {
        if (t && typeof t.name === 'string') { names.push(t.name); result.union.add(t.name) }
      }
      const at = typeof ev.time === 'number' ? ev.time : c.mtime
      const prev = result.newestPerSession.get(c.session)
      if (!prev || at > prev.at) result.newestPerSession.set(c.session, { names, at })
      if (!result.best || names.length > result.best.count || (names.length === result.best.count && at > result.best.at)) {
        result.best = { names, count: names.length, at, session: c.session }
      }
    }
  }
  for (const v of result.newestPerSession.values()) for (const n of v.names) result.newest.add(n)
  result.sessionsTouched = result.newestPerSession.size
  return result
}

function hostRuntimeReading(dshHome) {
  const p = path.join(dshHome, 'storages', 'dsh-tool-visibility', 'runtime.json')
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const lp = j?.diagnose?.lastProvider
    if (!lp) return null
    return { at: lp.at, total: lp.total, visible: lp.visible, hidden: lp.hidden, mechanism: lp.mechanism }
  } catch { return null }
}

// ------------------------------------------------------------------ 主流程

function main() {
  const cfg = parseArgs(process.argv.slice(2))

  if (!isDir(cfg.nodeModules)) {
    console.error('找不到 node_modules：' + cfg.nodeModules)
    process.exit(3)
  }

  const packages = listPackages(cfg.nodeModules)
  const enabledInfo = resolveEnabledPlugins(cfg, packages)
  const host = hostToolRegistry(cfg.dshHome, cfg.lookbackHours, cfg.recentHours)
  const hostSet = host.union
  const runtime = hostRuntimeReading(cfg.dshHome)

  const results = []
  let entryOk = 0
  let withTools = 0
  let scannedFiles = 0

  for (const pkg of packages) {
    const rec = {
      name: pkg.name,
      dir: pkg.dir,
      version: '',
      entries: [],
      filesScanned: 0,
      nonProdFilesScanned: 0,
      candidates: new Map(),
      candNonProd: new Map(),
      status: 'ok',
      note: '',
      state: packageState(pkg.name, enabledInfo),
    }
    const pjPath = path.join(pkg.dir, 'package.json')
    let pkgJson = null
    try {
      pkgJson = JSON.parse(fs.readFileSync(pjPath, 'utf8'))
      rec.version = typeof pkgJson.version === 'string' ? pkgJson.version : ''
    } catch {
      rec.status = 'no-package-json'
      rec.note = '读不到 package.json'
      results.push(rec)
      continue
    }
    rec.entries = resolveEntries(pkg.dir, entryCandidates(pkgJson))
    if (rec.entries.length > 0) entryOk += 1

    const files = collectSources(pkg.dir, CFG.maxFilesPerPackage)
    for (const f of files) {
      let st
      try { st = fs.statSync(f) } catch { continue }
      if (!st.isFile() || st.size > CFG.maxFileBytes) continue
      let text
      try { text = fs.readFileSync(f, 'utf8') } catch { continue }
      const rel = path.relative(pkg.dir, f).split(path.sep).join('/')
      const production = isProductionPath(rel)
      if (production) rec.filesScanned += 1
      else rec.nonProdFilesScanned += 1
      scannedFiles += 1
      const target = production ? rec.candidates : rec.candNonProd
      const hits = extractFromSource(text, rel)
      for (const [name, info] of hits) {
        const prev = target.get(name)
        if (!prev) {
          target.set(name, { kinds: new Set(info.kinds), files: new Set(info.files), lines: [...info.lines] })
          continue
        }
        for (const k of info.kinds) prev.kinds.add(k)
        for (const fl of info.files) prev.files.add(fl)
        if (prev.lines.length < 3) prev.lines.push(...info.lines.slice(0, 3 - prev.lines.length))
      }
    }

    if (rec.entries.length === 0) {
      rec.status = 'entry-unresolved'
      rec.note = 'package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件）'
    } else if (rec.filesScanned === 0) {
      rec.status = 'entry-unreadable'
      rec.note = '入口文件在，但包里没读到任何可解析的**生产代码**文件（可能只有测试/脚本）'
    }
    if (rec.candidates.size > 0) withTools += 1
    results.push(rec)
  }

  // ---- 交叉验证 ----
  const confirmed = []   // 生产代码里扫到 + 宿主在跑 + 插件启用
  const notRunning = []  // 生产代码里扫到 + 宿主没在跑
  const disabledPkgs = [] // 生产代码里扫到 + 宿主在跑，但**插件被关掉了**（不进映射）
  const nonProdOnly = []
  let scannedNameCount = 0
  let nonProdNameCount = 0

  for (const rec of results) {
    const ok = []
    const miss = []
    for (const [name, info] of rec.candidates) {
      const item = {
        name, kinds: [...info.kinds], files: [...info.files], lines: info.lines,
        inHost: hostSet.has(name),
        inNewest: host.newest.has(name),
      }
      if (item.inHost) ok.push(item)
      else miss.push(item)
    }
    ok.sort((a, b) => a.name.localeCompare(b.name))
    miss.sort((a, b) => a.name.localeCompare(b.name))
    scannedNameCount += rec.candidates.size
    const enabled = rec.state.state === 'enabled'
    if (ok.length) {
      const row = { pkg: rec.name, version: rec.version, state: rec.state, tools: ok }
      if (enabled) confirmed.push(row)
      else disabledPkgs.push(row)
    }
    if (miss.length) notRunning.push({ pkg: rec.name, version: rec.version, state: rec.state, tools: miss })

    const np = []
    for (const [name, info] of rec.candNonProd) {
      if (rec.candidates.has(name)) continue
      np.push({ name, kinds: [...info.kinds], files: [...info.files], hostHas: hostSet.has(name) })
    }
    np.sort((a, b) => a.name.localeCompare(b.name))
    nonProdNameCount += np.length
    if (np.length) nonProdOnly.push({ pkg: rec.name, version: rec.version, tools: np })
  }
  const matchedCount = confirmed.reduce((n, c) => n + c.tools.length, 0)
  const unmatchedCount = notRunning.reduce((n, c) => n + c.tools.length, 0)
  const matchedRecent = confirmed.reduce((n, c) => n + c.tools.filter((t) => t.inNewest).length, 0)
  const disabledToolCount = disabledPkgs.reduce((n, c) => n + c.tools.length, 0)

  // ---- 启用 / 关闭 统计 ----
  const stateOf = (name) => {
    const rec = results.find((r) => r.name === name)
    return rec ? rec.state : { state: 'unknown', reason: '不在 node_modules 里' }
  }
  const pluginLike = results.filter((r) => r.state.state === 'enabled' || r.state.state === 'disabled' || r.state.state === 'not-wired')
  const enabledCount = results.filter((r) => r.state.state === 'enabled').length
  const disabledCount = results.filter((r) => r.state.state === 'disabled').length
  const notWiredCount = results.filter((r) => r.state.state === 'not-wired').length
  const withToolsPkgs = results.filter((r) => r.candidates.size > 0)
  const enabledWithTools = withToolsPkgs.filter((r) => r.state.state === 'enabled')
  const offWithTools = withToolsPkgs.filter((r) => r.state.state !== 'enabled')

  // ---- 跟 lib/packages.js 现有映射做差集 ----
  const installed = new Set(packages.map((p) => p.name))
  const diffRows = []
  for (const c of confirmed) {
    const rows = c.tools.map((t) => ({
      tool: t.name,
      current: packageOf(t.name),
      currentInstalled: packageOf(t.name) ? installed.has(packageOf(t.name)) : null,
      kinds: t.kinds,
      files: t.files,
      inNewest: t.inNewest,
    }))
    const unclaimed = rows.filter((r) => r.current !== c.pkg)
    diffRows.push({ pkg: c.pkg, version: c.version, tools: rows, unclaimed })
  }
  const newDiscoveries = diffRows.filter((r) => r.unclaimed.length > 0)
  const missingTargets = [...new Set(
    diffRows.flatMap((r) => r.unclaimed).filter((u) => u.current && u.currentInstalled === false).map((u) => u.current),
  )]

  // ---- 报告 ----
  const md = renderReport({
    cfg, packages, results, confirmed, notRunning, disabledPkgs, nonProdOnly, host, runtime, enabledInfo,
    entryOk, withTools, scannedFiles, scannedNameCount, matchedCount, unmatchedCount, matchedRecent,
    nonProdNameCount, disabledToolCount, enabledCount, disabledCount, notWiredCount,
    enabledWithTools, offWithTools,
    diffRows, newDiscoveries, missingTargets,
  })
  fs.mkdirSync(path.dirname(cfg.out), { recursive: true })
  fs.writeFileSync(cfg.out, md, 'utf8')

  if (cfg.json) {
    fs.writeFileSync(cfg.json, JSON.stringify({
      generatedAt: new Date().toISOString(),
      host: { union: [...hostSet], newest: [...host.newest], best: host.best, headers: host.headers, runtime },
      enabled: {
        bundles: enabledInfo.bundles,
        declarations: [...enabledInfo.byId.values()],
        pkgPluginIds: [...enabledInfo.pkgPluginIds.entries()],
      },
      packages: results.map((r) => ({
        name: r.name, version: r.version, status: r.status, note: r.note, state: r.state,
        entries: r.entries.map((e) => path.relative(r.dir, e).split(path.sep).join('/')),
        filesScanned: r.filesScanned,
        candidates: [...r.candidates.entries()].map(([n, i]) => ({ name: n, kinds: [...i.kinds], files: [...i.files] })),
        candidatesNonProd: [...r.candNonProd.entries()].map(([n, i]) => ({ name: n, kinds: [...i.kinds], files: [...i.files] })),
      })),
    }, null, 2), 'utf8')
  }

  // ---- 控制台摘要 ----
  console.log('==== 扫描摘要 ====')
  console.log('扫了多少个包：' + packages.length)
  console.log('多少能解析入口：' + entryOk + '（剩下 ' + (packages.length - entryOk) + ' 个入口不可解析）')
  console.log('多少提取到工具：' + withTools + ' 个包，共扫到 ' + scannedNameCount + ' 个工具名（生产代码）')
  console.log('只在测试/脚本里扫到：' + nonProdNameCount + ' 个名字（不算归属）')
  console.log('读了源码文件：' + scannedFiles + ' 个')
  console.log('--- 插件启用状态（按 patch 层判定） ---')
  console.log('  启用：' + enabledCount + ' 个包')
  console.log('  明确 disabled：' + disabledCount + ' 个包')
  console.log('  装了但没接进树（等同关掉）：' + notWiredCount + ' 个包')
  console.log('  有工具的包里：启用 ' + enabledWithTools.length + ' 个 / 关掉 ' + offWithTools.length + ' 个')
  console.log('宿主工具表：' + hostSet.size + ' 个（回看 ' + cfg.lookbackHours + 'h 内 ' + host.headers
    + ' 份请求头；每会话最新那份的并集 ' + host.newest.size + ' 个；单份最多 ' + (host.best ? host.best.count : 0) + ' 个）')
  console.log('交叉验证：扫到 ' + scannedNameCount + ' 个工具名，其中 ' + matchedCount + ' 个在宿主工具表里对上、'
    + unmatchedCount + ' 个对不上（对上的 ' + matchedRecent + ' 个在「每会话最新」里也还在）')
  console.log('确认归属的包（启用且宿主在跑）：' + confirmed.length + ' 个')
  console.log('被关掉的包（有工具但不进映射）：' + disabledPkgs.length + ' 个包 / ' + disabledToolCount + ' 个工具')
  console.log('新发现（有工具但当前 packageOf 认不出归属）：' + newDiscoveries.length + ' 个包')
  console.log('报告已写：' + cfg.out)
  process.exit(0)
}

// ------------------------------------------------------------------ 报告

const STATE_LABEL = {
  enabled: '**启用**',
  disabled: '**关掉**（patch 层 disabled）',
  'not-wired': '**没接进树**（装了但没有任何一层声明它）',
  unknown: '未知',
}

function renderReport(ctx) {
  const {
    cfg, packages, results, confirmed, notRunning, disabledPkgs, nonProdOnly, host, runtime, enabledInfo,
    entryOk, withTools, scannedFiles, scannedNameCount, matchedCount, unmatchedCount, matchedRecent,
    nonProdNameCount, disabledToolCount, enabledCount, disabledCount, notWiredCount,
    enabledWithTools, offWithTools,
    diffRows, newDiscoveries, missingTargets,
  } = ctx
  const L = []
  const now = new Date().toISOString()

  L.push('# 插件包 → 工具归属扫描报告')
  L.push('')
  L.push('> 生成时间：' + now)
  L.push('> 生成方式：`node scripts/scan-package-tools.mjs`（只读脚本，不改 `lib/`，不装包、不重启宿主）')
  L.push('> 扫描目录：`' + cfg.nodeModules + '`')
  L.push('> 宿主工具表来源：`<DSH_HOME>/sessions/**` 的 `request/header` 事件里的 `header.tools`（宿主实际发给模型的那份清单）')
  L.push('> 插件启用状态来源：profile 的 patch 层（bundles → profile cordis.patch.yml），见第 1.5 节')
  L.push('')

  L.push('## 0. 一页读数')
  L.push('')
  L.push('| 指标 | 数字 |')
  L.push('| --- | --- |')
  L.push('| 扫了多少个包 | ' + packages.length + ' |')
  L.push('| 多少能解析入口 | ' + entryOk + ' |')
  L.push('| 多少提取到工具（包数） | ' + withTools + ' |')
  L.push('| 一共读了源码文件 | ' + scannedFiles + ' 个 |')
  L.push('| **扫到 X 个工具名**（生产代码） | **' + scannedNameCount + '** |')
  L.push('| **其中 Y 个在宿主工具表里对上** | **' + matchedCount + '** |')
  L.push('| **其中 Z 个对不上** | **' + unmatchedCount + '** |')
  L.push('| 对上的里面，「每会话最新」也还在的 | ' + matchedRecent + ' |')
  L.push('| 只在测试/脚本里扫到（**不算归属**） | ' + nonProdNameCount + ' |')
  L.push('| **插件启用** | **' + enabledCount + '** |')
  L.push('| **插件被关掉**（disabled 或没接进树） | **' + (disabledCount + notWiredCount) + '**（明确 disabled ' + disabledCount + ' + 没接进树 ' + notWiredCount + '） |')
  L.push('| 确认归属的包（启用 + 宿主在跑） | ' + confirmed.length + ' |')
  L.push('| 被关掉但有工具的包（**不进映射**） | ' + disabledPkgs.length + ' 个包 / ' + disabledToolCount + ' 个工具 |')
  L.push('| 新发现（有工具但当前认不出归属） | ' + newDiscoveries.length + ' |')
  L.push('| 宿主工具表条数（' + cfg.lookbackHours + 'h 去重并集） | ' + host.union.size + ' |')
  L.push('| 宿主「每会话最新一份」的并集 | ' + host.newest.size + ' |')
  L.push('| 宿主单份请求头里最多的一次 | ' + (host.best ? host.best.count : 0) + '（会话 ' + (host.best ? host.best.session : '—') + '） |')
  if (runtime) {
    L.push('| 宿主自报读数（tool-visibility runtime.json） | total ' + runtime.total + ' / visible ' + runtime.visible
      + ' / hidden ' + runtime.hidden + '（' + runtime.at + '） |')
  }
  L.push('')
  L.push('> ⚠️ **包数口径**：设置页显示 247 个包；本脚本在 `node_modules` 里实际枚举到 **' + packages.length
    + '** 个目录（顶层包 + `@scope/*`）。差值来自「传递依赖也在 node_modules 里」——设置页那一栏多半只算**直接安装的插件包**。'
    + '两个数字都对，但**不是同一个集合**，别拿 247 对 ' + packages.length + '。')
  L.push('')

  L.push('### 交叉验证的口径（这一节是整张单唯一的准确性保证）')
  L.push('')
  L.push('1. **扫出来属于某包** —— 源码里能找到注册点（`ctx.tools.register({...})` / `registerTool(\'x\')` / '
    + '长得像工具 schema 的对象字面量）。')
  L.push('2. **这个名字真在宿主工具表里** —— 宿主实际发给模型的工具清单里有它。')
  L.push('3. **这个插件当前是启用的** —— 按 patch 层判定（见 1.5 节）。**被关掉的包一律不进归属。**')
  L.push('4. **三条都满足才算数**，只满足一两条的不算。')
  L.push('')
  L.push('宿主工具表怎么取到的：`request/header` 事件是宿主每次组装的请求头，里面的 `header.tools` '
    + '就是宿主**当前真正注册**的工具清单。本轮扫描读到 ' + host.headers + ' 份请求头（来自 '
    + host.filesScanned + ' 个会话存档文件、' + host.sessionsTouched + ' 个会话），'
    + cfg.lookbackHours + ' 小时内去重后共 ' + host.union.size + ' 个工具名。')
  L.push('')
  L.push('⚠️ **为什么不用单一会话的工具表**：')
  L.push('')
  L.push('- `dsh-tool-visibility` 会把低频工具对主代理**收起**，主代理那一份请求头比宿主注册表小（'
    + 'runtime.json 自报 total ' + (runtime ? runtime.total : '—') + ' / visible ' + (runtime ? runtime.visible : '—')
    + ' / hidden ' + (runtime ? runtime.hidden : '—') + '）。只看它会把「被收起的工具」误判成「没注册」。')
  L.push('- 但 48 小时**并集**又会把**已经关掉的插件**历史上跑过的工具算进来 —— 所以第 3 条「插件是否启用」'
    + '是必须加的闸，��不是可选项。')
  L.push('')

  // ---- 1.5 启用判定 ----
  L.push('## 1.5 插件启用 / 关闭判定（这一节决定谁能进映射）')
  L.push('')
  L.push('**权威来源**：宿主按 patch 层拼插件树 —— profile 根目录 `cordis.yml` 的注释原话是：')
  L.push('「The tree is composed as patches: each bundle in package.json\'s dsh.profile.bundles, '
    + 'then cordis.patch.yml, then any --patch overlays.」')
  L.push('')
  L.push('所以**「装在 node_modules 里」≠「接进宿主了」**。一个包要被宿主加载，必须有某一层 patch 用 '
    + '`- id:`（必要时配 `name:`）声明它，且最终没被 `disabled: true`。')
  L.push('')
  L.push('| 层 | 文件 | 声明条目数 |')
  L.push('| --- | --- | --- |')
  for (const l of enabledInfo.layers) {
    L.push('| ' + l.label + ' | `' + path.relative(enabledInfo.profileDir, l.file).split(path.sep).join('/') + '` | ' + l.entries + ' |')
  }
  L.push('')
  L.push('| 判定 | 包数 |')
  L.push('| --- | --- |')
  L.push('| **启用**（被某层声明且没被 disabled） | ' + enabledCount + ' |')
  L.push('| **明确 disabled**（条目写了 `disabled: true`） | ' + disabledCount + ' |')
  L.push('| **没接进树**（装了，但没有任何一层声明它） | ' + notWiredCount + ' |')
  L.push('')

  const enabledList = results.filter((r) => r.state.state === 'enabled')
  const disabledList = results.filter((r) => r.state.state === 'disabled')
  L.push('### 1.5.1 启用的包（完整清单，' + enabledList.length + ' 个）')
  L.push('')
  if (enabledList.length === 0) {
    L.push('**无。**')
  } else {
    L.push('| 包名 | 版本 | 判定依据 | 扫到几个工具 |')
    L.push('| --- | --- | --- | --- |')
    for (const r of enabledList) {
      L.push('| `' + r.name + '` | ' + (r.version || '—') + ' | ' + r.state.reason + ' | ' + r.candidates.size + ' |')
    }
  }
  L.push('')
  L.push('### 1.5.2 明确写了 `disabled: true` 的包（' + disabledList.length + ' 个）')
  L.push('')
  if (disabledList.length === 0) {
    L.push('**无。**')
  } else {
    L.push('| 包名 | 版本 | 判定依据 |')
    L.push('| --- | --- | --- |')
    for (const r of disabledList) {
      L.push('| `' + r.name + '` | ' + (r.version || '—') + ' | ' + r.state.reason + ' |')
    }
  }
  L.push('')
  L.push('「有工具的包」按启用状态拆开：');
  L.push('')
  L.push('| 状态 | 包数 |')
  L.push('| --- | --- |')
  L.push('| 启用 | ' + enabledWithTools.length + ' |')
  L.push('| 关掉（disabled 或没接进树） | ' + offWithTools.length + ' |')
  L.push('')
  L.push('**关掉的、但自己注册了工具的包**（这些的工具不进映射）：')
  L.push('')
  if (offWithTools.length === 0) {
    L.push('**无。**')
  } else {
    L.push('| 包名 | 版本 | 判定 | 理由 | 它注册的工具（宿主在跑，但不进映射） |')
    L.push('| --- | --- | --- | --- | --- |')
    for (const r of offWithTools) {
      const tools = [...r.candidates.keys()].sort().map((n) => '`' + n + '`').join(' ')
      L.push('| `' + r.name + '` | ' + (r.version || '—') + ' | ' + STATE_LABEL[r.state.state]
        + ' | ' + r.state.reason + ' | ' + tools + ' |')
    }
  }
  L.push('')

  // ---- 清单 1 ----
  L.push('## 1. 能确认的归属（扫到 + 宿主在跑 + **插件启用**）')
  L.push('')
  if (confirmed.length === 0) {
    L.push('**无。**')
  } else {
    L.push('共 ' + confirmed.length + ' 个包、' + matchedCount + ' 个工具名三关全过。')
    L.push('')
    L.push('| 包名 | 版本 | 工具 | 归属依据 | 插件状态 |')
    L.push('| --- | --- | --- | --- | --- |')
    for (const c of confirmed) {
      const tools = c.tools.map((t) => '`' + t.name + '`' + (t.inNewest ? '' : '（较早）')).join(' ')
      const basis = [...new Set(c.tools.flatMap((t) => t.kinds))].join('/')
      L.push('| `' + c.pkg + '` | ' + (c.version || '—') + ' | ' + tools + ' | ' + basis + ' | ' + STATE_LABEL[c.state.state] + ' |')
    }
  }
  L.push('')

  // ---- 清单 2 ----
  L.push('## 2. 扫到但宿主没在跑')
  L.push('')
  L.push('**为什么不算数**：这些名字在源码里有注册点，但宿主当前的工具表里没有它们。可能是：')
  L.push('')
  L.push('- 该工具**按条件注册**（只在特定 agent / 特定配置下才注册），当前这条会话没触发；')
  L.push('- 该工具**已被宿主下线**，但包里代码还留着；')
  L.push('- 该工具属于**另一个 profile / 另一个宿主实例**，当前桌面版没加载；')
  L.push('- 扫到的是**同名但不是工具**的字符串（提取规则的误报）——这一类要人工再看一眼。')
  L.push('')
  if (notRunning.length === 0) {
    L.push('**无。**')
  } else {
    L.push('共 ' + notRunning.length + ' 个包、' + unmatchedCount + ' 个工具名。')
    L.push('')
    L.push('| 包名 | 版本 | 扫到但宿主没在跑的工具 | 提取依据 | 插件状态 |')
    L.push('| --- | --- | --- | --- | --- |')
    for (const c of notRunning) {
      const tools = c.tools.map((t) => '`' + t.name + '`').join(' ')
      const basis = [...new Set(c.tools.flatMap((t) => t.kinds))].join('/')
      L.push('| `' + c.pkg + '` | ' + (c.version || '—') + ' | ' + tools + ' | ' + basis + ' | ' + STATE_LABEL[c.state.state] + ' |')
    }
  }
  L.push('')

  // ---- 清单 2b ----
  L.push('### 2.1 只在测试 / 脚本 / 示例里扫到的名字（**不算归属，多半是夹具**）')
  L.push('')
  L.push('这些名字在包的 `tests/` `scripts/` `examples/` 等目录里出现过（常见于测试夹具、'
    + '自检脚本里手写的工具 schema），但**生产代码里没有**。所以它们**不能**用来认归属。')
  L.push('')
  if (nonProdOnly.length === 0) {
    L.push('**无。**')
  } else {
    L.push('共 ' + nonProdOnly.length + ' 个包、' + nonProdNameCount + ' 个名字。')
    L.push('')
    L.push('| 包名 | 只在夹具里出现的名字 | 宿主工具表里有吗 |')
    L.push('| --- | --- | --- |')
    for (const c of nonProdOnly) {
      const tools = c.tools.map((t) => '`' + t.name + '`').join(' ')
      L.push('| `' + c.pkg + '` | ' + tools + ' | ' + (c.tools.every((t) => t.hostHas) ? '有' : '部分有') + ' |')
    }
  }
  L.push('')

  // ---- 清单 3 ----
  const noTools = results.filter((r) => r.candidates.size === 0 && r.status === 'ok')
  const unresolved = results.filter((r) => r.status !== 'ok')
  L.push('## 3. 没有工具的包')
  L.push('')
  L.push('### 3.1 确认没有工具（' + noTools.length + ' 个）')
  L.push('')
  L.push('**判定依据**：包内 `package.json` 能解析出入口文件，入口文件**读到了**，'
    + '且整包**生产代码**（不含 `tests/` `scripts/` `examples/` 等目录）里**一次都没出现**'
    + '工具注册形态（`tools.register` / `registerTool` / 工具 schema 对象字面量）。')
  L.push('')
  if (noTools.length === 0) {
    L.push('**无。**')
  } else {
    L.push('| 包名 | 版本 | 入口文件 | 读了几个源码文件 | 插件状态 |')
    L.push('| --- | --- | --- | --- | --- |')
    for (const r of noTools) {
      const entries = r.entries.map((e) => '`' + path.relative(r.dir, e).split(path.sep).join('/') + '`').join(' ')
      L.push('| `' + r.name + '` | ' + (r.version || '—') + ' | ' + (entries || '—') + ' | ' + r.filesScanned + ' | ' + STATE_LABEL[r.state.state] + ' |')
    }
  }
  L.push('')
  L.push('### 3.2 **扫不到**（不等于没有工具）——' + unresolved.length + ' 个')
  L.push('')
  L.push('⚠️ 这一栏**不能**写成「这个包没有工具」。理由逐条列在下面，人工决定要不要再看。')
  L.push('')
  if (unresolved.length === 0) {
    L.push('**无。**')
  } else {
    L.push('| 包名 | 状态 | 为什么扫不到 | 插件状态 |')
    L.push('| --- | --- | --- | --- |')
    for (const r of unresolved) {
      L.push('| `' + r.name + '` | ' + r.status + ' | ' + (r.note || '—') + ' | ' + STATE_LABEL[r.state.state] + ' |')
    }
  }
  L.push('')

  // ---- 清单 4 ----
  L.push('## 4. 与现有映射（`lib/packages.js`）的差集')
  L.push('')
  L.push('现有映射的判定口径：`packageOf(工具名)` —— ① 用户覆盖 → ② 显式工具名表（'
    + '② 扫源码找到的包 → ③ 宿主自带包 → ④ 宿主牌子（算不出归属的就是「独立工具」（正常状态，不再有 unmapped 清单））。')
  L.push('')
  L.push('> 本节**只列启用的插件**。被关掉的包在第 1.5 节单独隔离，不在这里出现。')
  L.push('')
  if (newDiscoveries.length === 0) {
    L.push('**没有新发现**：交叉验证通过的每个工具，`packageOf()` 都指回它自己所在的包。')
  } else {
    L.push('### 4.1 有工具、但当前认不出归属的包（' + newDiscoveries.length + ' 个）')
    L.push('')
    L.push('这就是用户要补的那一栏：**包里确实有工具，而且宿主确实在跑，但 `packageOf()` 现在返回的不是这个包**。')
    L.push('')
    if (missingTargets.length) {
      L.push('⚠️ 其中这些包名**本机根本没装**（在 `node_modules` 里找不到）：'
        + missingTargets.map((p) => '`' + p + '`').join('、')
        + ' —— 也就是说现有映射指向了一个**空包名**，设置页按包名分组时这些工具会落不到任何真实包上。')
      L.push('')
    }
    L.push('| 包名 | 工具 | 当前 `packageOf()` 返回 | 那个包名本机装了吗 | 插件状态 | 提取依据 |')
    L.push('| --- | --- | --- | --- | --- | --- |')
    for (const row of newDiscoveries) {
      for (const u of row.unclaimed) {
        L.push('| `' + row.pkg + '` | `' + u.tool + '`' + (u.inNewest ? '' : '（较早）') + ' | '
          + (u.current === null ? '`null`（未归属）' : '`' + u.current + '`（指错了包）') + ' | '
          + (u.current === null ? '—' : (u.currentInstalled ? '装了' : '**没装**（这个包名本机不存在）')) + ' | '
          + '**启用** | ' + u.kinds.join('/') + ' |')
      }
    }
    L.push('')
    L.push('### 4.2 已确认归属、无需改动的包（' + (diffRows.length - newDiscoveries.length) + ' 个）')
    L.push('')
    L.push('| 包名 | 工具 | 当前 `packageOf()` 返回 |')
    L.push('| --- | --- | --- |')
    for (const row of diffRows) {
      if (row.unclaimed.length > 0) continue
      for (const t of row.tools) {
        L.push('| `' + row.pkg + '` | `' + t.tool + '` | `' + t.current + '` |')
      }
    }
  }
  L.push('')

  // ---- 附录 ----
  L.push('## 附录 A. 提取规则（扫源码时认哪些形态）')
  L.push('')
  L.push('| 依据 | 形态 | 置信度 |')
  L.push('| --- | --- | --- |')
  L.push('| register-call | `ctx.tools.register({ name: \'x\', ... })` / `tools.register({...})` | 高 |')
  L.push('| register-call | `registerTool(\'x\', ...)` / `.register(\'x\')` | 高 |')
  L.push('| register-call | `.register(IDENT)`（`IDENT` 是同文件里的对象常量） | 高 |')
  L.push('| schema-shape | 顶层同时含 `description` + `parameters`/`inputSchema` 的对象字面量 | 中 |')
  L.push('| exported-tool-list | **导出**的字符串数组（`export const X = [\'a_x\', \'a_y\']`），且 ≥2 项、全部同前缀、不含状态词 | 中 |')
  L.push('')
  L.push('提取不到就记空，**不猜**。`name:` 是常量引用且解析不出来时，也不记。')
  L.push('')
  L.push('> `exported-tool-list` 这一档**门槛最高**：插件里到处是导出数组（配置表 / 证据表 / 词表），')
  L.push('> 认错会**凭空造出不存在**的工具（比漏认更糟）⇒ 三条筛选缺一不认（export / ≥2 项同前缀 / 无状态词）。')
  L.push('')
  L.push('## 附录 B. 这张报告**没有**回答的事')
  L.push('')
  L.push('- 「宿主没在跑」到底是**条件注册**、**已下线**，还是**提取误报**——本报告分不出来，需要人看一眼源码；')
  L.push('- 同一个工具名被**两个包**都注册时归谁——本报告按「扫到即列出」，不替用户裁决；')
  L.push('- `disabled: !!js ...` 这种**表达式**的开关本报告按「启用」处理（无法静态求值）；')
  L.push('- `lib/packages.js` 的映射**该不该改**——本单是只读扫描，不改 `lib/`。')
  L.push('')

  return L.join('\n')
}

main()

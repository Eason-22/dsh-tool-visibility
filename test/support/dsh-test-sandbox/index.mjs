/**
 * dsh-test-sandbox — DSH 开发期共享临时落点工具（不是 OS 沙箱）。
 *
 * 每次运行一个只属于本次运行的根：
 *   test: ~/.dsh-scratch/test-runs/<owner>/<runId>/
 *   work: ~/.dsh-scratch/work/<task>/<runId>/
 *
 * 根内固定：os-temp/（TEMP/TMP/TMPDIR 与 os.tmpdir() 的重定向目标）、
 * home/（仅 isolateHome:true 时作为 HOME/USERPROFILE/DSH_HOME 注入）、
 * state/、owner.json（先写临时文件再 rename 的原子归属标记）。
 *
 * 只使用 Node 内置模块，不引入外部依赖。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const TOOL_NAME = 'dsh-test-sandbox'
/** 唯一允许的根：当前用户主目录下的 .dsh-scratch（绝对路径）。 */
export const SCRATCH_ROOT = path.resolve(path.join(os.homedir(), '.dsh-scratch'))
/** 一次清理最多重试 3 次，每次间隔 200ms（首次尝试之外）。 */
export const CLEANUP_MAX_RETRIES = 3
export const CLEANUP_RETRY_DELAY_MS = 200

const TEST_RUNS_CONTAINER = 'test-runs'
const WORK_CONTAINER = 'work'
const OWNER_MARKER = 'owner.json'
const OS_TEMP_DIR = 'os-temp'
const HOME_DIR = 'home'
const STATE_DIR = 'state'
const MAX_ID_LENGTH = 128
const ID_PATTERN = /^[A-Za-z0-9._-]+$/
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

const MANAGED_ENV_KEYS = [
  'TEMP', 'TMP', 'TMPDIR',
  'DSH_SANDBOX_ROOT', 'DSH_SANDBOX_KIND', 'DSH_SANDBOX_OWNER', 'DSH_SANDBOX_RUN_ID',
  'HOME', 'USERPROFILE', 'DSH_HOME',
]
const MISSING = Symbol('missing')
const HANDLED_SIGNALS = process.platform === 'win32'
  ? ['SIGINT', 'SIGTERM', 'SIGBREAK']
  : ['SIGINT', 'SIGTERM', 'SIGHUP']

const activeSandboxes = []
let baseEnvSnapshot = null
let exitHookInstalled = false
const signalHandlers = new Map()
// 模块加载时（任何 createSandbox 改环境之前）记下本进程进入时的 Temp；零残留断言原语只读它。
const SYSTEM_TEMP_AT_MODULE_LOAD = path.resolve(os.tmpdir())

function idProblem(id) {
  if (typeof id !== 'string') return 'must be a string'
  if (id.length === 0) return 'must not be empty'
  if (id.length > MAX_ID_LENGTH) return `must be at most ${MAX_ID_LENGTH} characters`
  if (!ID_PATTERN.test(id)) return 'may only contain ASCII letters, digits, dot, underscore and hyphen'
  if (id.includes('..')) return 'must not contain ".."'
  if (id.startsWith('.')) return 'must not start with "."'
  if (id.endsWith('.')) return 'must not end with "."'
  if (WINDOWS_RESERVED_NAME.test(id)) return 'must not be a Windows reserved device name'
  return null
}

function isValidId(id) {
  return idProblem(id) === null
}

/**
 * 纯函数：校验来自外部的 owner / task / label / runId。
 * 非法直接抛错，绝不静默改写。合法时原样返回 id。
 */
export function assertSafeId(id, label = 'id') {
  const problem = idProblem(id)
  if (problem) {
    throw new Error(`[${TOOL_NAME}] invalid ${label} ${JSON.stringify(id)}: ${problem}`)
  }
  return id
}

/**
 * 零残留断言原语（供各插件测试 / 验收脚本直接复用，不要各写一套）。
 * 抓取真实用户 Temp 的顶层条目名（文件与目录都算，不递归内部文件）。
 * 目录取模块加载时的 os.tmpdir()：正常 npm test 进程里就是真实用户 Temp；
 * 若整个进程本身是被 `dsh-sandbox run` 启动的，这里看到的是上一层运行根的 os-temp。
 */
export function snapshotSystemTempTopLevel() {
  const dir = SYSTEM_TEMP_AT_MODULE_LOAD
  try {
    const entries = fs.readdirSync(dir).slice().sort()
    return { dir, entries }
  } catch (error) {
    throw new Error(`[${TOOL_NAME}] cannot read system temp top level ${dir}: ${describeError(error)}`)
  }
}

/**
 * 对比两次顶层条目名：只允许没有新增（删除旧条目不算失败）。
 * 发现新增 → 抛 Error（code='ERR_SANDBOX_TEMP_LEAK'，带 added/dir）；无新增 → 返回 { dir, added: [] }。
 */
export function assertNoNewSystemTempEntries(before) {
  if (!before || typeof before !== 'object' || typeof before.dir !== 'string' || !Array.isArray(before.entries)) {
    throw new TypeError(`[${TOOL_NAME}] assertNoNewSystemTempEntries(before) needs a snapshot from snapshotSystemTempTopLevel()`)
  }
  const after = snapshotSystemTempTopLevel()
  if (!samePath(before.dir, after.dir)) {
    throw new Error(`[${TOOL_NAME}] system temp snapshot dir mismatch: before=${before.dir} now=${after.dir}`)
  }
  const previous = new Set(before.entries)
  const added = after.entries.filter((name) => !previous.has(name))
  if (added.length > 0) {
    const error = new Error(
      `[${TOOL_NAME}] system temp gained ${added.length} new top-level ${added.length === 1 ? 'entry' : 'entries'} in ${after.dir}: ${added.join(', ')}`,
    )
    error.code = 'ERR_SANDBOX_TEMP_LEAK'
    error.added = added
    error.dir = after.dir
    throw error
  }
  return { dir: after.dir, added: [] }
}

/**
 * 断言一个自有运行根在回收后不存在。只接受 isSandboxRoot 为真的路径。
 * 存在（目录/文件/软链）→ 抛 Error（code='ERR_SANDBOX_RUN_ROOT_REMAINS'，带 root）；不存在 → 返回 { root, gone: true }。
 */
export function assertRunRootGone(root) {
  if (typeof root !== 'string' || !isSandboxRoot(root)) {
    throw new Error(`[${TOOL_NAME}] assertRunRootGone expects an owned sandbox run root, got: ${JSON.stringify(root)}`)
  }
  let stat
  try {
    stat = fs.lstatSync(root)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { root, gone: true }
    throw error
  }
  const kind = stat.isSymbolicLink() ? 'symlink/junction' : stat.isDirectory() ? 'directory' : 'entry'
  const error = new Error(`[${TOOL_NAME}] run root still exists after cleanup: ${root} (${kind})`)
  error.code = 'ERR_SANDBOX_RUN_ROOT_REMAINS'
  error.root = root
  throw error
}

/** label 只写入 owner.json 供人辨认，不进入路径；允许可打印文本（含中文/空格），禁止控制字符。 */
function normalizeLabel(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`[${TOOL_NAME}] invalid label: must be a string`)
  if (value.length === 0) throw new Error(`[${TOOL_NAME}] invalid label: must not be empty`)
  if (value.length > MAX_ID_LENGTH) {
    throw new Error(`[${TOOL_NAME}] invalid label: must be at most ${MAX_ID_LENGTH} characters`)
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`[${TOOL_NAME}] invalid label: must not contain control characters`)
  }
  return value
}

/**
 * 纯函数（不访问磁盘）：p 是否恰好是白名单容器下深度为 2 的运行根路径。
 * 只看归一化后的绝对路径；容器目录本身、更深层路径、相对路径、越界路径都为 false。
 */
export function isSandboxRoot(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false
  if (candidate.includes('\0')) return false
  if (!path.isAbsolute(candidate)) return false
  const scratch = path.resolve(SCRATCH_ROOT)
  const resolved = path.resolve(candidate)
  let rel
  if (process.platform === 'win32') {
    rel = path.win32.relative(scratch.toLowerCase(), resolved.toLowerCase())
    if (path.win32.isAbsolute(rel)) return false
    const segments = rel.split('\\')
    return isRunRootSegments(segments)
  }
  rel = path.relative(scratch, resolved)
  if (path.isAbsolute(rel)) return false
  return isRunRootSegments(rel.split('/'))
}

function isRunRootSegments(segments) {
  if (segments.length !== 3) return false
  const [container, scope, runId] = segments
  if (container !== TEST_RUNS_CONTAINER && container !== WORK_CONTAINER) return false
  return isValidId(scope) && isValidId(runId)
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null
    throw error
  }
}

function samePath(a, b) {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function generateRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return `${stamp}-${crypto.randomBytes(4).toString('hex')}`
}

/** 确保 dir 是真实目录（不是软链/junction），需要时创建。返回 realpath。 */
function ensureRealDirectory(dir, create, label) {
  let stat = lstatOrNull(dir)
  if (!stat) {
    if (!create) throw new Error(`[${TOOL_NAME}] ${label} does not exist: ${dir}`)
    try {
      fs.mkdirSync(dir)
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
    }
    stat = fs.lstatSync(dir)
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`[${TOOL_NAME}] refusing symlink/junction in sandbox path (${label}): ${dir}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`[${TOOL_NAME}] not a directory (${label}): ${dir}`)
  }
  return fs.realpathSync(dir)
}

/** 原子写文件：同目录临时文件 + fsync + rename。失败清掉临时文件并原样抛出。 */
function writeFileAtomic(file, data) {
  const dir = path.dirname(file)
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* 已经在报错了，只做收尾 */ }
    }
    try { fs.unlinkSync(temp) } catch { /* 临时文件可能还没建出来 */ }
    throw error
  }
}

/** 原子写 JSON：同目录临时文件 + fsync + rename。失败清掉临时文件并原样抛出。 */
function atomicWriteJson(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

function captureEnv() {
  const snapshot = {}
  for (const key of MANAGED_ENV_KEYS) {
    snapshot[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : MISSING
  }
  return snapshot
}

/** 按「基础环境 + 当前仍活跃的沙箱（创建顺序）」重算进程环境。 */
function syncProcessEnv() {
  if (!baseEnvSnapshot) return
  const values = { ...baseEnvSnapshot }
  for (const sandbox of activeSandboxes) {
    for (const [key, value] of Object.entries(sandbox._envOverrides)) values[key] = value
  }
  for (const key of MANAGED_ENV_KEYS) {
    const value = values[key]
    if (value === MISSING || value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function ensureExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', handleProcessExit)
}

function addSignalHooks() {
  for (const signal of HANDLED_SIGNALS) {
    if (signalHandlers.has(signal)) continue
    const handler = () => handleTerminationSignal(signal)
    try {
      process.on(signal, handler)
      signalHandlers.set(signal, handler)
    } catch { /* 本平台不支持该信号则跳过 */ }
  }
}

function removeSignalHooks() {
  for (const [signal, handler] of signalHandlers) {
    try { process.removeListener(signal, handler) } catch { /* ignore */ }
  }
  signalHandlers.clear()
}

/**
 * 创建并接入本次运行的沙箱。必须在创建任何临时目录之前调用。
 *
 * 默认只重定向 TEMP/TMP/TMPDIR 与 DSH_SANDBOX_*；只有 isolateHome:true 时才把
 * HOME/USERPROFILE/DSH_HOME 指向 <root>/home。
 */
export function createSandbox(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new Error(`[${TOOL_NAME}] createSandbox(options) expects an object`)
  }
  const kind = options.kind === undefined ? 'test' : options.kind
  if (kind !== 'test' && kind !== 'work') {
    throw new Error(`[${TOOL_NAME}] invalid kind ${JSON.stringify(kind)}: expected "test" or "work"`)
  }
  const owner = assertSafeId(options.owner, 'owner')
  const task = options.task === undefined || options.task === null ? null : assertSafeId(options.task, 'task')
  const label = normalizeLabel(options.label)
  const isolateHome = options.isolateHome === true
  if (options.isolateHome !== undefined && typeof options.isolateHome !== 'boolean') {
    throw new Error(`[${TOOL_NAME}] invalid isolateHome: expected boolean`)
  }
  const handleSignals = options.handleSignals !== false
  if (options.handleSignals !== undefined && typeof options.handleSignals !== 'boolean') {
    throw new Error(`[${TOOL_NAME}] invalid handleSignals: expected boolean`)
  }
  if (kind === 'work' && task === null) {
    throw new Error(`[${TOOL_NAME}] kind "work" requires a task id`)
  }
  const requestedRunId = options.runId === undefined || options.runId === null
    ? null
    : assertSafeId(options.runId, 'runId')

  let rootCreated = false
  let root = null
  try {
    const scratchReal = ensureRealDirectory(SCRATCH_ROOT, true, 'scratch root')
    const containerName = kind === 'test' ? TEST_RUNS_CONTAINER : WORK_CONTAINER
    const containerReal = ensureRealDirectory(path.join(SCRATCH_ROOT, containerName), true, `${containerName} container`)
    if (!samePath(containerReal, path.join(scratchReal, containerName))) {
      throw new Error(`[${TOOL_NAME}] container escaped scratch root: ${containerReal}`)
    }
    const scopeName = kind === 'test' ? owner : task
    const scopeDir = path.join(SCRATCH_ROOT, containerName, scopeName)
    const scopeReal = ensureRealDirectory(scopeDir, true, kind === 'test' ? 'owner scope' : 'task scope')
    if (!samePath(scopeReal, path.join(containerReal, scopeName))) {
      throw new Error(`[${TOOL_NAME}] scope directory escaped its container: ${scopeReal}`)
    }

    let runId = requestedRunId
    if (runId !== null) {
      const existing = lstatOrNull(path.join(scopeDir, runId))
      if (existing) throw new Error(`[${TOOL_NAME}] run root already exists: ${path.join(scopeDir, runId)}`)
    } else {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const candidate = generateRunId()
        if (!lstatOrNull(path.join(scopeDir, candidate))) {
          runId = candidate
          break
        }
      }
      if (runId === null) throw new Error(`[${TOOL_NAME}] could not allocate a unique runId`)
    }

    root = path.join(scopeDir, runId)
    if (!isSandboxRoot(root)) {
      throw new Error(`[${TOOL_NAME}] computed run root is not an allowed sandbox root: ${root}`)
    }
    fs.mkdirSync(root)
    rootCreated = true
    const rootReal = fs.realpathSync(root)
    if (!samePath(rootReal, path.join(scopeReal, runId))) {
      throw new Error(`[${TOOL_NAME}] run root escaped its scope directory (symlink/junction): ${root}`)
    }

    const tempDir = path.join(root, OS_TEMP_DIR)
    const homeDir = path.join(root, HOME_DIR)
    const stateDir = path.join(root, STATE_DIR)
    fs.mkdirSync(tempDir)
    fs.mkdirSync(homeDir)
    fs.mkdirSync(stateDir)

    const markerPath = path.join(root, OWNER_MARKER)
    const marker = {
      tool: TOOL_NAME,
      owner,
      runId,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      platform: process.platform,
      kind,
      task,
      label,
      isolateHome,
    }
    atomicWriteJson(markerPath, marker)

    const envOverrides = {
      TEMP: tempDir,
      TMP: tempDir,
      TMPDIR: tempDir,
      DSH_SANDBOX_ROOT: root,
      DSH_SANDBOX_KIND: kind,
      DSH_SANDBOX_OWNER: owner,
      DSH_SANDBOX_RUN_ID: runId,
    }
    if (isolateHome) {
      envOverrides.HOME = homeDir
      envOverrides.USERPROFILE = homeDir
      envOverrides.DSH_HOME = homeDir
    }

    const sandbox = {
      root,
      tempDir,
      homeDir,
      stateDir,
      ownerMarkerPath: markerPath,
      env: { ...process.env, ...envOverrides },
      kind,
      owner,
      task,
      runId,
      label,
      isolateHome,
      handleSignals,
      dispose: null,
      _envOverrides: envOverrides,
      _released: false,
    }
    sandbox.dispose = () => disposeSandbox(sandbox)

    if (activeSandboxes.length === 0) baseEnvSnapshot = captureEnv()
    activeSandboxes.push(sandbox)
    syncProcessEnv()
    ensureExitHook()
    if (handleSignals) addSignalHooks()
    return sandbox
  } catch (error) {
    if (rootCreated && root) {
      const rollback = cleanupOwnedRoot(root)
      if (!rollback.ok) reportCleanupFailure(root, rollback, { context: 'rollback-after-create-failure' })
    }
    throw error
  }
}

function disposeSandbox(sandbox) {
  const cleanup = cleanupOwnedRoot(sandbox.root)
  if (!cleanup.ok) {
    reportCleanupFailure(sandbox.root, cleanup, {
      context: 'dispose',
      kind: sandbox.kind,
      owner: sandbox.owner,
      runId: sandbox.runId,
    })
  }
  if (!sandbox._released) {
    sandbox._released = true
    const index = activeSandboxes.indexOf(sandbox)
    if (index >= 0) activeSandboxes.splice(index, 1)
    syncProcessEnv()
    if (activeSandboxes.length === 0) {
      baseEnvSnapshot = null
      removeSignalHooks()
    }
  }
  return { ok: cleanup.ok, errors: cleanup.errors }
}

function releaseAllForTermination() {
  const list = activeSandboxes.splice(0).reverse()
  activeSandboxes.length = 0
  for (const sandbox of list) {
    if (sandbox._released) continue
    sandbox._released = true
    try {
      const cleanup = cleanupOwnedRoot(sandbox.root)
      if (!cleanup.ok) {
        reportCleanupFailure(sandbox.root, cleanup, {
          context: 'termination',
          kind: sandbox.kind,
          owner: sandbox.owner,
          runId: sandbox.runId,
        })
      }
    } catch (error) {
      reportCleanupFailure(sandbox.root, { ok: false, errors: [describeError(error)], attempts: 0 }, {
        context: 'termination',
        kind: sandbox.kind,
        owner: sandbox.owner,
        runId: sandbox.runId,
      })
    }
  }
}

function handleProcessExit() {
  releaseAllForTermination()
}

function handleTerminationSignal(signal) {
  releaseAllForTermination()
  removeSignalHooks()
  const number = os.constants.signals && os.constants.signals[signal]
  process.exit(number ? 128 + number : 1)
}

function sleepSync(ms) {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function describeError(error) {
  if (!error) return 'unknown error'
  if (error.code && error.message && !String(error.message).includes(error.code)) {
    return `${error.code}: ${error.message}`
  }
  return error.message || String(error)
}

function writeStderr(text) {
  try {
    fs.writeSync(2, text)
  } catch {
    try { process.stderr.write(text) } catch { /* stderr 本身不可写时没有别的可见通道 */ }
  }
}

function reportCleanupFailure(root, cleanup, context) {
  const errors = Array.isArray(cleanup.errors) && cleanup.errors.length > 0
    ? cleanup.errors
    : ['unknown cleanup failure']
  const reason = errors[errors.length - 1]
  writeStderr(`[dsh-sandbox] cleanup-failed: ${root} ${reason}\n`)
  const record = {
    tool: TOOL_NAME,
    event: 'cleanup-failed',
    at: new Date().toISOString(),
    root,
    attempts: cleanup.attempts ?? 0,
    errors,
    ...context,
  }
  writeStderr(`[dsh-sandbox] cleanup-record ${JSON.stringify(record)}\n`)
}

/** 删除目录链接本身（绝不跟随到目标）。 */
function removeLinkOnly(linkPath) {
  try {
    fs.unlinkSync(linkPath)
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EISDIR' || error.code === 'ENOTEMPTY')) {
      fs.rmdirSync(linkPath)
      return
    }
    throw error
  }
}

/** 递归删除一棵树：软链/junction 只 unlink 链接本身，不进入目标。 */
function removeEntryNoFollow(target) {
  const stat = fs.lstatSync(target)
  if (stat.isSymbolicLink()) {
    removeLinkOnly(target)
    return
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      removeEntryNoFollow(path.join(target, name))
    }
    fs.rmdirSync(target)
    return
  }
  try {
    fs.unlinkSync(target)
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      try {
        fs.chmodSync(target, 0o600)
        fs.unlinkSync(target)
        return
      } catch { /* 抛出原始错误，让上层重试/报告 */ }
    }
    throw error
  }
}

/**
 * 只删除一个通过 isSandboxRoot 校验的运行根，带 3 次 × 200ms 有界重试。
 * 返回 { ok, errors, attempts }；失败不抛错，由调用方可见地上报。
 *
 * 归属标记 owner.json 必须活到根最终删除前：先删其它全部内容，标记最后才 unlink，
 * 紧接着 rmdir(root)；若 rmdir 仍失败（占用等），立刻用开始时抓到的原始字节原子写回标记。
 * 这样任何清理失败留下的自有根仍可被 sweep 按 owner.json 识别接管；成功时根与标记都不存在。
 */

/** 抓取本根原始 owner.json 字节（只在根是真实目录且标记是普通文件时）；失败返回 null，不跟随链接。 */
function captureOwnerMarkerBytes(root, markerPath) {
  try {
    const rootStat = fs.lstatSync(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null
    const markerStat = fs.lstatSync(markerPath)
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) return null
    return fs.readFileSync(markerPath)
  } catch {
    return null
  }
}

/** 标记缺失时按原始字节原子写回；标记已存在且是普通文件则不动。非普通文件路径抛错。 */
function restoreOwnerMarkerIfMissing(markerPath, markerBytes) {
  let stat = null
  try {
    stat = fs.lstatSync(markerPath)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`owner marker path is not a regular file: ${markerPath}`)
    }
    return
  }
  writeFileAtomic(markerPath, markerBytes)
}

/** 先删根内除 owner.json 外的全部内容，最后才 unlink 标记并 rmdir 根。 */
function removeRootMarkerLast(root, markerPath) {
  for (const name of fs.readdirSync(root).slice().sort()) {
    if (name === OWNER_MARKER) continue
    removeEntryNoFollow(path.join(root, name))
  }
  if (lstatOrNull(markerPath)) removeEntryNoFollow(markerPath)
  fs.rmdirSync(root)
}

function cleanupOwnedRoot(root, options = {}) {
  const maxRetries = options.maxRetries ?? CLEANUP_MAX_RETRIES
  const retryDelayMs = options.retryDelayMs ?? CLEANUP_RETRY_DELAY_MS
  if (typeof root !== 'string' || !isSandboxRoot(root)) {
    return { ok: false, errors: [`refusing to remove path outside owned run roots: ${String(root)}`], attempts: 0 }
  }
  const errors = []
  let attempts = 0
  const markerPath = path.join(root, OWNER_MARKER)
  const markerBytes = captureOwnerMarkerBytes(root, markerPath)
  for (let retry = 0; retry <= maxRetries; retry += 1) {
    attempts += 1
    try {
      const rootStat = lstatOrNull(root)
      if (!rootStat) return { ok: true, errors: [], attempts }
      if (markerBytes) restoreOwnerMarkerIfMissing(markerPath, markerBytes)
      if (rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
        removeRootMarkerLast(root, markerPath)
      } else {
        removeEntryNoFollow(root)
      }
      if (!lstatOrNull(root)) return { ok: true, errors: [], attempts }
      errors.push(`run root still exists after removal: ${root}`)
    } catch (error) {
      errors.push(describeError(error))
      if (markerBytes) {
        try {
          const rootAfter = lstatOrNull(root)
          if (rootAfter && rootAfter.isDirectory() && !rootAfter.isSymbolicLink()) {
            restoreOwnerMarkerIfMissing(markerPath, markerBytes)
          }
        } catch (restoreError) {
          errors.push(`failed to restore owner marker ${markerPath}: ${describeError(restoreError)}`)
        }
      }
    }
    if (retry < maxRetries) sleepSync(retryDelayMs)
  }
  return { ok: false, errors, attempts }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

function readOwnMarker(markerPath, expected) {
  const stat = lstatOrNull(markerPath)
  if (!stat) return { status: 'missing' }
  if (stat.isSymbolicLink()) return { status: 'refused', reason: 'symlink-marker' }
  if (!stat.isFile()) return { status: 'missing' }
  let marker
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch {
    return { status: 'foreign' }
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker) || marker.tool !== TOOL_NAME) {
    return { status: 'foreign' }
  }
  const valid = typeof marker.owner === 'string'
    && typeof marker.runId === 'string'
    && typeof marker.kind === 'string'
    && typeof marker.startedAt === 'string'
    && Number.isInteger(marker.pid)
    && marker.pid > 0
  if (!valid) return { status: 'refused', reason: 'malformed-marker' }
  if (marker.kind !== expected.kind || marker.runId !== expected.runId) {
    return { status: 'refused', reason: 'marker-mismatch' }
  }
  if (expected.kind === 'test' && marker.owner !== expected.scope) {
    return { status: 'refused', reason: 'marker-mismatch' }
  }
  if (expected.kind === 'work' && marker.task !== expected.scope) {
    return { status: 'refused', reason: 'marker-mismatch' }
  }
  return { status: 'own', marker, mtimeMs: stat.mtimeMs }
}

/**
 * 限定孤儿清扫：只扫描 <SCRATCH_ROOT>/test-runs/<owner>/<runId>。
 * 只删除「自有 owner.json 标记 + 超过安全时限 + pid 不存活」的运行根。
 * 绝不扫描或删除 work/、test-runs 容器本身、无自有标记/外部标记的目录、软链/junction。
 * dryRun:true 只给出 wouldRemove，不删除。
 */
export function sweepSandboxes(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new Error(`[${TOOL_NAME}] sweepSandboxes(options) expects an object`)
  }
  const dryRun = options.dryRun === true
  const olderThanHours = options.olderThanHours === undefined ? 24 : options.olderThanHours
  if (typeof olderThanHours !== 'number' || !Number.isFinite(olderThanHours) || olderThanHours <= 0) {
    throw new Error(`[${TOOL_NAME}] olderThanHours must be a positive finite number`)
  }
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const thresholdMs = olderThanHours * 3600 * 1000
  const result = {
    tool: TOOL_NAME,
    event: 'sweep-summary',
    dryRun,
    olderThanHours,
    scanned: 0,
    removed: [],
    wouldRemove: [],
    kept: [],
    refused: [],
    refusedCount: 0,
    errors: [],
    note: null,
  }

  const container = path.join(SCRATCH_ROOT, TEST_RUNS_CONTAINER)
  let containerStat
  try {
    containerStat = lstatOrNull(container)
  } catch (error) {
    result.errors.push(`fatal: cannot inspect test-runs container ${container}: ${describeError(error)}`)
    result.note = 'fatal: test-runs container could not be inspected'
    result.ok = false
    return result
  }
  if (!containerStat) {
    result.ok = true
    return result
  }
  if (containerStat.isSymbolicLink()) {
    result.errors.push(`fatal: test-runs container is a symlink/junction and is refused: ${container}`)
    result.note = 'fatal: test-runs container is a symlink/junction'
    result.ok = false
    return result
  }
  if (!containerStat.isDirectory()) {
    result.errors.push(`fatal: test-runs container is not a directory: ${container}`)
    result.note = 'fatal: test-runs container is not a directory'
    result.ok = false
    return result
  }

  const sortedEntries = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      result.errors.push(`read failed: ${dir}: ${describeError(error)}`)
      return []
    }
    return entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  for (const scopeEntry of sortedEntries(container)) {
    const scopePath = path.join(container, scopeEntry.name)
    if (!isValidId(scopeEntry.name)) {
      result.refused.push({ path: scopePath, reason: 'invalid-scope-name' })
      continue
    }
    let scopeStat
    try {
      scopeStat = fs.lstatSync(scopePath)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        result.refused.push({ path: scopePath, reason: 'scope-disappeared' })
      } else {
        result.errors.push(`scan failed: cannot inspect scope ${scopePath}: ${describeError(error)}`)
      }
      continue
    }
    if (scopeStat.isSymbolicLink()) {
      result.refused.push({ path: scopePath, reason: 'symlink-scope' })
      continue
    }
    if (!scopeStat.isDirectory()) {
      result.refused.push({ path: scopePath, reason: 'scope-not-directory' })
      continue
    }

    for (const runEntry of sortedEntries(scopePath)) {
      result.scanned += 1
      const runPath = path.join(scopePath, runEntry.name)
      if (!isValidId(runEntry.name)) {
        result.refused.push({ path: runPath, reason: 'invalid-run-name' })
        continue
      }
      let runStat
      try {
        runStat = fs.lstatSync(runPath)
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          result.refused.push({ path: runPath, reason: 'run-disappeared' })
        } else {
          result.errors.push(`scan failed: cannot inspect run root ${runPath}: ${describeError(error)}`)
        }
        continue
      }
      if (runStat.isSymbolicLink()) {
        result.refused.push({ path: runPath, reason: 'symlink-run' })
        continue
      }
      if (!runStat.isDirectory()) {
        result.refused.push({ path: runPath, reason: 'run-not-directory' })
        continue
      }
      if (!isSandboxRoot(runPath)) {
        result.refused.push({ path: runPath, reason: 'outside-owned-roots' })
        continue
      }

      const markerInfo = readOwnMarker(path.join(runPath, OWNER_MARKER), {
        kind: 'test',
        scope: scopeEntry.name,
        runId: runEntry.name,
      })
      if (markerInfo.status === 'missing' || markerInfo.status === 'foreign') {
        result.kept.push({ path: runPath, reason: 'not-owned' })
        continue
      }
      if (markerInfo.status === 'refused') {
        result.refused.push({ path: runPath, reason: markerInfo.reason })
        continue
      }
      if (now - markerInfo.mtimeMs < thresholdMs) {
        result.kept.push({ path: runPath, reason: 'recent' })
        continue
      }
      if (isProcessAlive(markerInfo.marker.pid)) {
        result.kept.push({ path: runPath, reason: 'pid-alive' })
        continue
      }
      if (dryRun) {
        result.wouldRemove.push(runPath)
        continue
      }
      const cleanup = cleanupOwnedRoot(runPath)
      if (cleanup.ok) {
        result.removed.push(runPath)
      } else {
        result.errors.push(`${runPath}: ${cleanup.errors.join('; ')}`)
        reportCleanupFailure(runPath, cleanup, { context: 'sweep' })
      }
    }
  }

  result.refusedCount = result.refused.length
  result.ok = result.errors.length === 0
  if (result.errors.length > 0) {
    const refusedPart = result.refusedCount > 0 ? `; ${result.refusedCount} refused ${result.refusedCount === 1 ? 'entry was' : 'entries were'} safely skipped (not deleted)` : ''
    result.note = `sweep encountered ${result.errors.length} error${result.errors.length === 1 ? '' : 's'}; see errors${refusedPart}`
  } else if (result.refusedCount > 0) {
    result.note = `safely skipped ${result.refusedCount} refused ${result.refusedCount === 1 ? 'entry' : 'entries'} (not deleted); no cleanup failure`
  }
  return result
}

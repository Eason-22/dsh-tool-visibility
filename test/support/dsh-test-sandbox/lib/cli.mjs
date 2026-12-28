/**
 * dsh-sandbox 启动器实现：run / sweep。由 bin/dsh-sandbox.mjs 调用。
 * 只用 Node 内置模块，不引入外部依赖。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createSandbox, sweepSandboxes, TOOL_NAME } from '../index.mjs'

const PREFIX = '[dsh-sandbox]'
const HANDLED_SIGNALS = process.platform === 'win32'
  ? ['SIGINT', 'SIGTERM', 'SIGBREAK']
  : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_ESCALATION_MS = 5000

export const USAGE = `用法:
  node support/dsh-test-sandbox/bin/dsh-sandbox.mjs run --owner <owner> [--task <task>] [--label <label>] [--isolate-home] -- <cmd> [args...]
  node support/dsh-test-sandbox/bin/dsh-sandbox.mjs sweep [--dry-run] [--older-than-hours N]

run:
  建唯一运行根（无 --task：~/.dsh-scratch/test-runs/<owner>/<runId>/；有 --task：~/.dsh-scratch/work/<task>/<runId>/），
  注入 TEMP/TMP/TMPDIR=<root>/os-temp 与 DSH_SANDBOX_*，spawn 子进程（stdio inherit），原样带回退出码，
  无论成败都回收本运行根。默认不改 HOME/USERPROFILE/DSH_HOME；--isolate-home 才显式把它们指向 <root>/home。
  --label 只写入 owner.json 便于辨认。

退出码:
  0                被测命令成功
  N                被测命令自己的非 0 退出码（原样透传）
  1                被测命令被信号终止（POSIX 为 128+signal；Windows 取不到信号时为 1）；stderr 写「被信号终止」
  70               启动器自身失败（参数非法、根建不出来、命令起不来）
  回收失败不改退出码；额外向 stderr 写 [dsh-sandbox] cleanup-failed: <root> <reason> 与 cleanup-record JSON。

sweep:
  只扫描 ~/.dsh-scratch/test-runs/<owner>/<runId>/，只删除「有 dsh-test-sandbox 自有 owner.json、
  超过安全时限（默认 24h）、pid 不存活」的运行根。不扫描 work/，不动无标记/外部标记目录、软链、容器本身。
  --dry-run 只报告 wouldRemove，不删除。
  退出码：0 扫描完成（kept 与 refused 都是安全跳过，摘要含 refusedCount/note；不删除 refused）；
          1 真正扫描或删除错误（errors 非空）；70 参数非法等启动器错误。

注意（强杀/断电）:
  进程被强杀（SIGKILL / 任务管理器结束 / 断电）或 Windows 上被 TerminateProcess 结束时无法保证即时回收，
  这种孤儿根只能靠 sweep 兜底；sweep 也只清 test-runs 下符合上述条件的自有根。

本工具是开发期临时落点收口工具，不是 OS 沙箱，也不提供安全隔离。
`

class UsageError extends Error {}

function writeErr(text) {
  try {
    fs.writeSync(2, text)
  } catch {
    try { process.stderr.write(text) } catch { /* ignore */ }
  }
}

function describeError(error) {
  if (!error) return 'unknown error'
  if (error.code && error.message && !String(error.message).includes(error.code)) {
    return `${error.code}: ${error.message}`
  }
  return error.message || String(error)
}

function splitLongOption(token) {
  const eq = token.indexOf('=')
  if (eq === -1) return { key: token, value: undefined }
  return { key: token.slice(0, eq), value: token.slice(eq + 1) }
}

function takeValue(args, index, inlineValue, flag) {
  if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index }
  if (index + 1 >= args.length) throw new UsageError(`${flag} requires a value`)
  return { value: args[index + 1], nextIndex: index + 1 }
}

function parseBoolean(value, flag) {
  if (value === undefined) return true
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw new UsageError(`${flag} expects true/false`)
}

function parseRunArgs(args) {
  const separator = args.indexOf('--')
  if (separator === -1) throw new UsageError('run: missing "--" before the command')
  const command = args.slice(separator + 1)
  if (command.length === 0 || command[0] === '') throw new UsageError('run: missing command after "--"')
  const optionArgs = args.slice(0, separator)
  const parsed = { owner: undefined, task: undefined, label: undefined, kind: undefined, isolateHome: false }
  for (let i = 0; i < optionArgs.length; i += 1) {
    const token = optionArgs[i]
    if (!token.startsWith('--')) throw new UsageError(`run: unexpected argument before "--": ${token}`)
    const { key, value: inline } = splitLongOption(token)
    if (key === '--owner' || key === '--task' || key === '--label' || key === '--kind') {
      const taken = takeValue(optionArgs, i, inline, key)
      i = taken.nextIndex
      const field = key.slice(2)
      if (parsed[field] !== undefined) throw new UsageError(`run: ${key} was given more than once`)
      parsed[field] = taken.value
    } else if (key === '--isolate-home') {
      parsed.isolateHome = parseBoolean(inline, key)
    } else {
      throw new UsageError(`run: unknown option ${token}`)
    }
  }
  if (parsed.owner === undefined) throw new UsageError('run: --owner is required')
  if (parsed.kind === undefined) parsed.kind = parsed.task !== undefined ? 'work' : 'test'
  if (parsed.kind !== 'test' && parsed.kind !== 'work') throw new UsageError('run: --kind must be "test" or "work"')
  if (parsed.kind === 'work' && parsed.task === undefined) throw new UsageError('run: --kind work requires --task')
  return {
    owner: parsed.owner,
    task: parsed.task,
    label: parsed.label,
    kind: parsed.kind,
    isolateHome: parsed.isolateHome,
    command: command[0],
    commandArgs: command.slice(1),
  }
}

function parseSweepArgs(args) {
  const parsed = { dryRun: false, olderThanHours: 24 }
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!token.startsWith('--')) throw new UsageError(`sweep: unexpected argument: ${token}`)
    const { key, value: inline } = splitLongOption(token)
    if (key === '--dry-run') {
      parsed.dryRun = parseBoolean(inline, key)
    } else if (key === '--older-than-hours') {
      const taken = takeValue(args, i, inline, key)
      i = taken.nextIndex
      const value = Number(taken.value)
      if (!Number.isFinite(value) || value <= 0) {
        throw new UsageError('sweep: --older-than-hours must be a positive number')
      }
      parsed.olderThanHours = value
    } else {
      throw new UsageError(`sweep: unknown option ${token}`)
    }
  }
  return parsed
}

/** Windows：按 PATH + PATHEXT 解析可执行文件，避免把 .cmd/.bat 当原生可执行直接 spawn。 */
function resolveWindowsCommand(command) {
  const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
    .map((item) => item.toLowerCase())
  const hasSeparator = /[\\/]/.test(command)
  const bases = []
  if (hasSeparator) {
    bases.push(command)
  } else {
    const pathVar = process.env.PATH || process.env.Path || ''
    for (const rawDir of pathVar.split(';')) {
      const dir = rawDir.replace(/^"|"$/g, '').trim()
      if (dir) bases.push(path.join(dir, command))
    }
  }
  const hasExtension = path.extname(command) !== ''
  const candidates = []
  for (const base of bases) {
    if (hasExtension) {
      candidates.push(base)
    } else {
      for (const extension of extensions) candidates.push(`${base}${extension}`)
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate)
    } catch { /* 继续找下一个 */ }
  }
  return null
}

/** cmd.exe 参数的保守引用：含空白或 cmd 元字符时用双引号包住。 */
function quoteForCmd(arg) {
  const text = String(arg)
  if (text === '') return '""'
  if (!/[\s"&|<>^()%!;,]/.test(text)) return text
  return `"${text.replace(/"/g, '\\"')}"`
}

function signalExitCode(signal) {
  if (process.platform === 'win32') return 1
  const number = os.constants.signals && os.constants.signals[signal]
  return number ? 128 + number : 1
}

function buildSpawnSpec(command, args, env) {
  if (process.platform !== 'win32') {
    return { file: command, args, options: { stdio: 'inherit', env } }
  }
  const resolved = resolveWindowsCommand(command)
  if (!resolved) return null
  if (/\.(?:cmd|bat)$/i.test(resolved)) {
    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe'
    const line = `"${[resolved, ...args].map(quoteForCmd).join(' ')}"`
    return {
      file: comspec,
      args: ['/d', '/s', '/c', line],
      options: { stdio: 'inherit', env, windowsVerbatimArguments: true },
    }
  }
  return { file: resolved, args, options: { stdio: 'inherit', env } }
}

/** 启动子进程；收到终止信号时转发给子进程，等它退出后把结果交还调用方。 */
function runChild(command, args, env) {
  return new Promise((resolve) => {
    const spec = buildSpawnSpec(command, args, env)
    if (!spec) {
      resolve({ spawnError: Object.assign(new Error(`command not found on PATH: ${command}`), { code: 'ENOENT' }) })
      return
    }
    let settled = false
    let receivedSignal = null
    let escalation = null
    let child
    const localHandlers = new Map()

    const cleanup = () => {
      for (const [signal, handler] of localHandlers) {
        try { process.removeListener(signal, handler) } catch { /* ignore */ }
      }
      localHandlers.clear()
      if (escalation) {
        clearTimeout(escalation)
        escalation = null
      }
    }
    const finish = (outcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }

    try {
      child = spawn(spec.file, spec.args, spec.options)
    } catch (error) {
      finish({ spawnError: error })
      return
    }

    for (const signal of HANDLED_SIGNALS) {
      const handler = () => {
        if (receivedSignal) return
        receivedSignal = signal
        try { child.kill(signal) } catch { try { child.kill() } catch { /* 子进程可能已退出 */ } }
        escalation = setTimeout(() => {
          if (!settled) {
            try { child.kill('SIGKILL') } catch { /* ignore */ }
          }
        }, SIGNAL_ESCALATION_MS)
        if (typeof escalation.unref === 'function') escalation.unref()
      }
      try {
        process.on(signal, handler)
        localHandlers.set(signal, handler)
      } catch { /* 本平台不支持该信号 */ }
    }

    child.once('error', (error) => finish({ spawnError: error }))
    child.once('exit', (code, signal) => {
      finish({ code, signal: receivedSignal ?? signal ?? null, receivedSignal })
    })
  })
}

async function cmdRun(options) {
  let sandbox
  try {
    sandbox = createSandbox({
      kind: options.kind,
      owner: options.owner,
      task: options.task,
      label: options.label,
      isolateHome: options.isolateHome,
      // 启动器自己负责信号转发、等待子进程退出与回收，不能再让进程内守卫抢先 process.exit。
      handleSignals: false,
    })
  } catch (error) {
    writeErr(`${PREFIX} failed to create sandbox: ${describeError(error)}\n`)
    return 70
  }

  let outcome
  try {
    outcome = await runChild(options.command, options.commandArgs, sandbox.env)
  } catch (error) {
    outcome = { spawnError: error }
  }

  const cleanup = sandbox.dispose()

  let exitCode
  let signalOut = null
  if (outcome.spawnError) {
    writeErr(`${PREFIX} failed to start command: ${describeError(outcome.spawnError)}\n`)
    exitCode = 70
  } else if (outcome.signal) {
    signalOut = outcome.signal
    exitCode = signalExitCode(outcome.signal)
    writeErr(`${PREFIX} child-terminated: 被信号终止 signal=${outcome.signal}\n`)
  } else if (typeof outcome.code === 'number') {
    exitCode = outcome.code
  } else {
    writeErr(`${PREFIX} child exited without an exit code and without a reported signal\n`)
    exitCode = 70
  }

  let finalCleanup = cleanup
  if (!cleanup || typeof cleanup.ok !== 'boolean') {
    finalCleanup = { ok: false, errors: ['dispose() returned no result'] }
    writeErr(`${PREFIX} cleanup-failed: ${sandbox.root} dispose() returned no result\n`)
  }
  const summary = {
    tool: TOOL_NAME,
    event: 'run-summary',
    root: sandbox.root,
    kind: sandbox.kind,
    owner: sandbox.owner,
    task: sandbox.task,
    label: sandbox.label,
    runId: sandbox.runId,
    isolateHome: sandbox.isolateHome,
    exitCode,
    signal: signalOut,
    cleanup: { ok: finalCleanup.ok, errors: finalCleanup.errors ?? [] },
  }
  writeErr(`${PREFIX} run-summary ${JSON.stringify(summary)}\n`)
  return exitCode
}

function cmdSweep(options) {
  let result
  try {
    result = sweepSandboxes({ dryRun: options.dryRun, olderThanHours: options.olderThanHours })
  } catch (error) {
    writeErr(`${PREFIX} sweep failed: ${describeError(error)}\n`)
    return 70
  }
  if (result.note) writeErr(`${PREFIX} sweep-note: ${result.note}\n`)
  writeErr(`${PREFIX} sweep-summary ${JSON.stringify(result)}\n`)
  return result.ok ? 0 : 1
}

/**
 * 命令行入口。返回退出码（不直接调用 process.exit），由 bin 设置 process.exitCode。
 */
export async function main(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    writeErr(`${PREFIX} missing command\n${USAGE}`)
    return 70
  }
  const [command, ...rest] = argv
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE)
    return 0
  }
  try {
    if (command === 'run') return await cmdRun(parseRunArgs(rest))
    if (command === 'sweep') return cmdSweep(parseSweepArgs(rest))
    writeErr(`${PREFIX} unknown command: ${command}\n${USAGE}`)
    return 70
  } catch (error) {
    if (error instanceof UsageError) {
      writeErr(`${PREFIX} ${error.message}\n`)
      return 70
    }
    writeErr(`${PREFIX} launcher-error: ${describeError(error)}\n`)
    return 70
  }
}

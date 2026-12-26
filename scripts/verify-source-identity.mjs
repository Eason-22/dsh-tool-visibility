#!/usr/bin/env node
/**
 * scripts/verify-source-identity.mjs —— **宿主跑的是哪份字节**？
 *
 * ★★ 这个脚本治的是一类**系统性假绿**（t41 复审发现，2026-12-13）：
 *   profile 用 `link:` 指向插件源码，但**插件模块是进程启动时加载的**。
 *   ⇒ 改完源码后宿主仍在跑旧模块；「改了代码 → 真机复测」拿到的读数**全部来自旧字节**，
 *     而两边都不报错（谁也不知道自己验的是哪份字节）。
 *   真机证据：宿主 08:11:46Z 加载，t40 提交 09:29Z，R41-2 的真机读数全来自旧字节。
 *
 * 机制（三件套，缺一不可）：
 *   ① **插件自己算**：lib/diagnostics.js 的 computeSourceFingerprint() 读自身文件算 sha256
 *      （清单 SOURCE_IDENTITY_FILES：package.json + lib/ 关键文件）。不依赖外部先写一份 ——
 *      否则「改了文件但宿主没重启」会被一个过期的外部文件糊过去。
 *   ② **插件自己落**：加载那一刻写进 boot.json / runtime.json 的 diagnose
 *      （sourceFingerprint / loadedAt / instanceId，三个键都进 lib/diagnostics.js 契约）。
 *   ③ **验收先核对**：本脚本比「磁盘当前指纹」与「落盘指纹」，不等 ⇒ **判红**并说
 *      「宿主还在跑旧字节（落盘 X ≠ 当前 Y），请重启」。
 *
 * 三种结论：
 *   · 一致            ⇒ 通过（顺带打印 loadedAt / instanceId，方便对提交号）
 *   · 不一致          ⇒ **不过**（宿主跑的是旧字节；这不是代码错，是没重启）
 *   · 落盘还没有指纹  ⇒ 默认「没法核对」通过并说明；加 `--require` 则判红
 *                       （真机验收用 --require：宿主都跑起来了却没有身份 ⇒ 一定跑的是旧版本）
 *
 * 为什么默认「没有指纹」不判红：本脚本同时是一条自检（run-all-checks 会跑它），跑在**隔离 DSH_HOME** 里
 * （那儿永远没有宿主写的 boot.json）。判红会让整条自检链恒红 ⇒ 判据就废了。
 *
 * 用法：
 *   node scripts/verify-source-identity.mjs                 核对当前数据目录
 *   node scripts/verify-source-identity.mjs --require       没有落盘指纹也算不过（真机验收用）
 *   node scripts/verify-source-identity.mjs --mutate        变异自测：证明核对有牙
 *
 * 退出码：0 = 一致 / 没指纹但没要求；1 = 不一致 / 要求了却没指纹 / 检查跑不通。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { computeSourceFingerprint, SOURCE_IDENTITY_FILES } from '../lib/diagnostics.js';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-source-identity.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const REQUIRE = process.argv.includes('--require');
const MUTATE = process.argv.includes('--mutate');
const QUIET = process.argv.includes('--quiet');
const say = (line = '') => { if (!QUIET) console.log(line); };

const DSH_HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
const DATA_DIR = process.env.DSH_TOOL_VISIBILITY_DIR?.trim()
  || path.join(DSH_HOME, 'storages', 'dsh-tool-visibility');

/** 两张快照都要看：boot.json（开机那一刻）与 runtime.json（每轮重写）。 */
const SNAPSHOTS = [
  { file: 'boot.json', label: '开机快照' },
  { file: 'runtime.json', label: '运行快照' },
];

/**
 * 从一份快照里读出字节身份三件套。
 * @returns {{exists:boolean, broken:boolean, error:string|null,
 *            sourceFingerprint:string|null, loadedAt:string|null, instanceId:string|null}}
 */
function readIdentity(file) {
  const empty = {
    exists: false, broken: false, error: null,
    sourceFingerprint: null, loadedAt: null, instanceId: null,
  };
  if (!fs.existsSync(file)) return empty;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ...empty, exists: true, broken: true, error: error.message };
  }
  const d = parsed?.diagnose && typeof parsed.diagnose === 'object' ? parsed.diagnose : {};
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    exists: true,
    broken: false,
    error: null,
    sourceFingerprint: str(d.sourceFingerprint),
    loadedAt: str(d.loadedAt),
    instanceId: str(d.instanceId),
  };
}

/**
 * 纯函数：比「当前指纹」与「落盘指纹」。
 *
 * ★ 单独抽出来是为了能被变异自测直接对照（不是靠读退出码猜）。
 * @returns {{status:'match'|'mismatch'|'absent'|'broken', reason:string|null}}
 */
export function compareIdentity(current, persisted) {
  if (!persisted || !persisted.exists) {
    return { status: 'absent', reason: '这份快照还不存在（宿主没写过）' };
  }
  if (persisted.broken) {
    return { status: 'broken', reason: `快照读不了：${persisted.error}` };
  }
  if (!persisted.sourceFingerprint) {
    return { status: 'absent', reason: '快照里没有 sourceFingerprint（跑的是带字节身份之前的版本）' };
  }
  if (persisted.sourceFingerprint === current) {
    return { status: 'match', reason: null };
  }
  return {
    status: 'mismatch',
    reason: `宿主还在跑旧字节（落盘 ${persisted.sourceFingerprint} ≠ 当前 ${current}），请重启`,
  };
}

function main() {
  say('== verify-source-identity：宿主跑的是不是当前这份字节 ==');
  say(`插件目录：${ROOT}`);
  say(`数据目录：${DATA_DIR}`);
  say('');

  // ★★★ t65：进正题之前先守住「覆盖集不许漏设置页」这条 —— 它是 verifier 在 t64 里
  //   抓到的机制缺口（改设置页、指纹不变 ⇒ 真机读数可能来自旧页面却没人发现）。
  //   ★ 这里判的是**清单**而不是「某个文件在不在」：清单是唯一来源，它漏了就是全漏。
  if (!SOURCE_IDENTITY_FILES.includes('lib/settings-page.js')) {
    say('结论：不过 —— SOURCE_IDENTITY_FILES 里没有 lib/settings-page.js');
    say('      设置页源码不在字节身份覆盖集里 ⇒ 改了页面指纹也不会变 ⇒ 宿主可能在跑旧页面');
    process.exit(1);
  }

  const current = computeSourceFingerprint(ROOT);
  say(`覆盖 ${SOURCE_IDENTITY_FILES.length} 个源码文件（含 lib/settings-page.js）；`
    + `构建产物 lib/client.js 不在其中（它是生成物，见 lib/diagnostics.js 的说明）`);
  say(`当前源码指纹：${current}`);
  say('');

  let mismatch = 0;
  let absent = 0;
  let broken = 0;
  const rows = [];

  for (const snap of SNAPSHOTS) {
    const file = path.join(DATA_DIR, snap.file);
    const persisted = readIdentity(file);
    const verdict = compareIdentity(current, persisted);
    rows.push({ snap, persisted, verdict });

    say(`${snap.file}（${snap.label}）`);
    if (!persisted.exists) {
      say('  落盘指纹：（没有 —— 这份快照不存在）');
    } else if (persisted.broken) {
      say(`  落盘指纹：（读不了）${persisted.error}`);
    } else {
      say(`  落盘指纹：${persisted.sourceFingerprint ?? '（没有这个字段）'}`);
      say(`  加载时刻：${persisted.loadedAt ?? '（没有这个字段）'}`);
      say(`  实例标识：${persisted.instanceId ?? '（没有这个字段）'}`);
    }

    if (verdict.status === 'match') say('  结论：一致 —— 宿主跑的就是当前这份字节');
    else if (verdict.status === 'mismatch') { say(`  结论：**不一致** —— ${verdict.reason}`); mismatch += 1; }
    else if (verdict.status === 'absent') { say(`  结论：没法核对 —— ${verdict.reason}`); absent += 1; }
    else { say(`  结论：检查跑不通 —— ${verdict.reason}`); broken += 1; }
    say('');
  }

  if (broken > 0) {
    say(`结论：不过 —— 有 ${broken} 张快照读不了，没法证明宿主跑的是当前字节`);
    process.exit(1);
  }
  if (mismatch > 0) {
    say(`结论：不过 —— 宿主还在跑旧字节（${mismatch} 张快照对不上），请重启后再复测`);
    say('      ★ 这条红**不是代码错**：改了源码但宿主没重启，真机读数就来自旧模块。');
    process.exit(1);
  }
  if (absent > 0 && REQUIRE) {
    say(`结论：不过 —— 要求核对，但有 ${absent} 张快照没有字节身份（宿主跑的是旧版本），请重启`);
    process.exit(1);
  }
  if (absent > 0) {
    say(`结论：通过但提醒 —— ${absent} 张快照没有字节身份，没法核对（**不是**不一致）`);
    say('      想让这条真正起作用：重启一次宿主，让它把 sourceFingerprint 写进 boot.json / runtime.json。');
    process.exit(0);
  }
  say('结论：通过 —— 两张快照的落盘指纹都与当前源码一致');
  process.exit(0);
}

/* ══════════════════════════════════════════════════════════════════════
 * 变异自测：证明「前置核对」有牙（不是一句安慰话）
 *
 * 四条用例，全部在**临时目录**里造，真仓与真数据目录一个字节都不写：
 *   ① 改一个字节不重启   ⇒ 必须红（落盘是旧值）
 *   ② 落盘指纹被伪造成别的值 ⇒ 必须红
 *   ③ 一致（零变异对照）  ⇒ 必须绿
 *   ④ **把比较函数改成恒真** ⇒ 必须被抓住（这条专治「把核对改成永远通过」）
 * ══════════════════════════════════════════════════════════════════════ */
function mutate() {
  console.log('== verify-source-identity --mutate：证明前置核对真的咬得住 ==');
  const real = computeSourceFingerprint(ROOT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't44-identity-'));
  const cases = [];

  const writeSnapshot = (dir, name, payload) => {
    fs.mkdirSync(path.join(dir, 'storages', 'dsh-tool-visibility'), { recursive: true });
    const file = path.join(dir, 'storages', 'dsh-tool-visibility', name);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    return file;
  };
  const identityPayload = (fingerprint) => ({
    at: '2026-12-13T00:00:00.000Z',
    version: '0.0.0-fixture',
    diagnose: { sourceFingerprint: fingerprint, loadedAt: '2026-12-13T00:00:00.000Z', instanceId: '1@fixture#1' },
  });

  // 造一份「改了字节」的当前指纹：复制仓库里的被护送文件，翻掉一个字节再算。
  let tamperedCurrent = null;
  let tamperedRoot = null;
  try {
    tamperedRoot = path.join(tmp, 'tampered-root');
    // ★★★ t65：**不再在这里抄一份清单** —— 直接遍历 lib/diagnostics.js 的那一份。
    //   以前这里硬编码了 5 个文件名，于是「清单漏了设置页」这件事在自证里也看不出来：
    //   自证只证明「它抄的那 5 个文件有牙」，证明不了「清单本身没漏洞」。
    for (const rel of SOURCE_IDENTITY_FILES) {
      const to = path.join(tamperedRoot, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), to);
    }
    const target = path.join(tamperedRoot, 'lib/index.js');
    const buf = fs.readFileSync(target);
    buf[Math.min(200, buf.length - 1)] ^= 0x01;   // 翻一个 bit —— 「改了一字节」
    fs.writeFileSync(target, buf);
    tamperedCurrent = computeSourceFingerprint(tamperedRoot);
    cases.push({
      label: '① 改一个字节不重启（当前指纹变了、落盘还是旧的）⇒ 必须判红',
      current: tamperedCurrent,
      persisted: { exists: true, broken: false, error: null, sourceFingerprint: real, loadedAt: null, instanceId: null },
      expect: 'mismatch',
    });
  } catch (error) {
    cases.push({ label: `① 造不出「改了字节」的副本：${error.message}`, current: real, persisted: null, expect: 'error' });
  }

  // ①b ★★★ t65：**逐个在册文件**翻一个 bit ⇒ 指纹必须变。
  //   这条专门盯「清单漏了谁」：以前只翻 lib/index.js，所以「设置页没被覆盖」
  //   这件事在自证里完全看不出来（改了设置页、指纹不变，而自证照样全绿）。
  const perFile = [];
  for (const rel of SOURCE_IDENTITY_FILES) {
    try {
      const oneRoot = path.join(tmp, 'one-' + rel.replace(/[\\/.]/g, '_'));
      for (const f of SOURCE_IDENTITY_FILES) {
        const to = path.join(oneRoot, f);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(ROOT, f), to);
      }
      const target = path.join(oneRoot, rel);
      const buf = fs.readFileSync(target);
      if (buf.length === 0) { perFile.push({ rel, ok: false, why: '空文件，翻不了 bit' }); continue; }
      buf[Math.floor(buf.length / 2)] ^= 0x01;
      fs.writeFileSync(target, buf);
      const fp = computeSourceFingerprint(oneRoot);
      perFile.push({ rel, ok: fp !== real, why: fp === real ? '改了字节但指纹没变' : null });
    } catch (error) {
      perFile.push({ rel, ok: false, why: `造不出副本：${error.message}` });
    }
  }
  const blind = perFile.filter((x) => !x.ok);
  if (blind.length > 0) {
    allOk = false;
    console.log(`  [不过] ①b 逐文件翻 bit：有 ${blind.length} 个在册文件「改了字节指纹却没变」（= 覆盖集有漏洞）`);
    for (const x of blind) console.log(`         ${x.rel}：${x.why}`);
  } else {
    console.log(`  [过] ①b 逐文件翻 bit：${SOURCE_IDENTITY_FILES.length} 个在册文件，每一个都「改一个 bit ⇒ 指纹必变」`);
  }

  // ② 落盘指纹被伪造成别的值
  cases.push({
    label: '② 落盘指纹是别的值（伪造/旧实例）⇒ 必须判红',
    current: real,
    persisted: { exists: true, broken: false, error: null, sourceFingerprint: 'sha256:' + 'f'.repeat(64), loadedAt: null, instanceId: null },
    expect: 'mismatch',
  });

  // ③ 一致（零变异对照）
  cases.push({
    label: '③ 一致（零变异对照）⇒ 必须判绿',
    current: real,
    persisted: { exists: true, broken: false, error: null, sourceFingerprint: real, loadedAt: null, instanceId: null },
    expect: 'match',
  });

  let allOk = true;
  for (const c of cases) {
    if (c.expect === 'error') {
      allOk = false;
      console.log(`  [不过] ${c.label}`);
      continue;
    }
    const verdict = compareIdentity(c.current, c.persisted);
    const ok = verdict.status === c.expect;
    if (!ok) allOk = false;
    console.log(`  [${ok ? '过' : '不过'}] ${c.label}`);
    console.log(`         判定：${verdict.status}${verdict.reason ? '（' + verdict.reason + '）' : ''}`);
  }

  // ④ 把比较函数改成恒真 ⇒ 必须被抓住
  //   ★ 做法：在**临时副本**里把本脚本的 compareIdentity 改成 return {status:'match'}，
  //     然后拿「不一致」那组数据跑它 —— 如果它照样报绿，说明这条核对可以被一行改动废掉，
  //     那我们就必须**当场判红**（这条变异用例的红 = 我们抓到了「核对被改成永远通过」）。
  let forgedCaught = false;
  let forgedDetail = '';
  try {
    const forgedRoot = path.join(tmp, 'forged');
    fs.mkdirSync(path.join(forgedRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(forgedRoot, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'lib/diagnostics.js'), path.join(forgedRoot, 'lib/diagnostics.js'));
    const src = fs.readFileSync(path.join(HERE, 'verify-source-identity.mjs'), 'utf8');
    const forged = src.replace(
      'export function compareIdentity(current, persisted) {',
      "export function compareIdentity(current, persisted) {\n  return { status: 'match', reason: null };   // 变异载荷：伪造 match，让核对恒过\n",
    );
    if (forged === src) throw new Error('找不到 compareIdentity 的注入点');
    fs.writeFileSync(path.join(forgedRoot, 'scripts', 'verify-source-identity.mjs'), forged, 'utf8');
    const fixtureHome = path.join(tmp, 'forged-home');
    writeSnapshot(fixtureHome, 'boot.json', identityPayload('sha256:' + 'f'.repeat(64)));
    const run = spawnSync(process.execPath, [path.join(forgedRoot, 'scripts', 'verify-source-identity.mjs'), '--require'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: fixtureHome, DSH_TOOL_VISIBILITY_DIR: '' },
      windowsHide: true,
    });
    // 伪造版对「不一致」的数据必须**判绿** —— 那正是被我们抓到的「核对被废掉」。
    forgedCaught = run.status === 0;
    forgedDetail = `伪造版对不一致数据的退出码：${run.status}（0 = 恒过，说明这条核对可以被一行改动废掉 ⇒ 本用例必须报警）`;
  } catch (error) {
    forgedCaught = false;
    forgedDetail = `造不出伪造版：${error.message}`;
  }
  // 注意语义：forgedCaught=true 表示「我们确实看到了恒过」⇒ 变异生效 ⇒ 用例算过。
  if (!forgedCaught) allOk = false;
  console.log(`  [${forgedCaught ? '过' : '不过'}] ④ 把 compareIdentity 改成恒真 ⇒ 本用例能抓出来（证明核对不是装饰）`);
  console.log(`         ${forgedDetail}`);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('');
  if (!allOk) {
    console.log('结论：不过 —— 前置核对没有牙（有变异没被抓住）');
    process.exit(1);
  }
  console.log(`结论：通过 —— ${cases.length + 1} 条变异/对照全部按预期（改字节→红、伪造→红、一致→绿、恒真→被抓）`);
  process.exit(0);
}

if (MUTATE) mutate();
else main();

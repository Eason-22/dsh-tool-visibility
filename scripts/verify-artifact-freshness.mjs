#!/usr/bin/env node
/**
 * scripts/verify-artifact-freshness.mjs —— 产物里的包判定表过期了要能被发现。
 *
 * 背景：
 *   设置页用的包判定表（包名 → owner / absent / unknown）是**构建时**从
 *   `<DSH_HOME>/storages/dsh-dynamic-tools/tool-ownership.json` 烘进
 *   `lib/client.js` 的（变量名 `__DT_VERDICTS__`）。
 *   只烘判定表、不带指纹 ⇒ **没有任何东西能发现它过期了**：
 *   以后用户装/卸插件、开关插件，磁盘上的判定表变了，页面还在用旧的那份，
 *   **安静地用错数据**。
 *
 *   所以构建时（scripts/build-settings-client.mjs）把 `fingerprint` 烘进
 *   `__DT_VERDICTS_META__`，这个脚本负责比对：
 *
 *     磁盘上 tool-ownership.json 的 fingerprint / verdicts 条数
 *     产物 lib/client.js 里 __DT_VERDICTS_META__ 的对应值
 *
 *   ★ **只烘 fingerprint，不烘 scannedAt（扫描时刻）**：
 *     扫描时刻是**易变数据** —— 宿主每次重扫判定表都会把它刷新成新的时刻，
 *     而判定表内容可能一个字都没变。把时刻烘进产物，产物就变成「只由时刻决定」：
 *     宿主每重启一次，自检就报一次「产物过期」，而内容其实是对的（假红）。
 *     指纹才是「内容变没变」的判据 —— 指纹不变，产物就不会假过期。
 *
 * 三档判定：
 *   1. 两边指纹相同   → 通过（产物是最新的）
 *   2. 两边指纹不同   → **不过**（产物过期），退出码非 0，并打印
 *                       「产物里的指纹 / 磁盘上的指纹」+ 各自的条数
 *                       + 一句能直接粘的修法
 *   3. 任一边没有指纹 → 通过但提醒（老文件没法核对，**不是**过期）
 *
 * 还有两种「检查本身跑不通」的情况也退出非 0（别让检查假装通过）：
 *   - 产物文件不存在 / 产物里的 __DT_VERDICTS_META__ 解析不了
 *   - 磁盘上的判定表文件存在但**坏了**（JSON 解析失败）
 *
 * 用法：
 *   node scripts/verify-artifact-freshness.mjs            比对磁盘与产物
 *   node scripts/verify-artifact-freshness.mjs --selftest  自证「真的能报过期」
 *
 * --selftest 干什么：
 *   把产物**复制到临时目录**、把复制件里的指纹改掉一个字符，
 *   用同一套判定逻辑跑一遍，必须判成「过期」；
 *   再拿真产物跑一遍，必须判成「不是过期」。
 *   **只动临时目录里的副本，一个字都不写真产物**（也不会碰磁盘上的判定表）。
 *
 * 退出码：0 = 通过（新鲜，或没法核对但只是提醒）；1 = 产物过期 / 检查跑不通。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 要检查的产物：构建时烘了 __DT_VERDICTS_META__ 的那两个文件。 */
const ARTIFACTS = [
  { label: '浏览器半侧', file: path.join(ROOT, 'lib', 'client.js'), rel: 'lib/client.js' },
  { label: 'HTML 预览', file: path.join(ROOT, 'docs', 'settings-preview.html'), rel: 'docs/settings-preview.html' },
];

/** 磁盘上宿主启动时算好的那份判定表。 */
const ownershipPath = path.join(
  process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
  'storages', 'dsh-dynamic-tools', 'tool-ownership.json');

/** 能直接粘的修法。 */
const FIX_COMMAND = 'node scripts/build-settings-client.mjs';

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function asString(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * 读磁盘上的判定表文件（**只读**，一个字都不写）。
 * @returns {{exists:boolean, broken:boolean, error:string|null,
 *            fingerprint:string|null, scannedAt:string|null, count:number}}
 */
function readDisk() {
  if (!fs.existsSync(ownershipPath)) {
    return { exists: false, broken: false, error: null, fingerprint: null, scannedAt: null, count: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(readText(ownershipPath));
  } catch (error) {
    return {
      exists: true, broken: true, error: error.message,
      fingerprint: null, scannedAt: null, count: 0,
    };
  }
  const verdicts = parsed && typeof parsed.verdicts === 'object' && parsed.verdicts !== null ? parsed.verdicts : null;
  return {
    exists: true,
    broken: false,
    error: null,
    fingerprint: asString(parsed?.fingerprint),
    scannedAt: asString(parsed?.scannedAt),
    count: verdicts ? Object.keys(verdicts).length : 0,
  };
}

/**
 * 从产物里读出 __DT_VERDICTS_META__（构建时烘进去的那行）。
 * @returns {{exists:boolean, broken:boolean, error:string|null,
 *            fingerprint:string|null, scannedAt:string|null, count:number|null}}
 */
function readArtifact(file) {
  if (!fs.existsSync(file)) {
    return { exists: false, broken: true, error: '产物文件不存在', fingerprint: null, scannedAt: null, count: null };
  }
  let text;
  try {
    text = readText(file);
  } catch (error) {
    return { exists: true, broken: true, error: `产物读不了：${error.message}`, fingerprint: null, scannedAt: null, count: null };
  }
  const line = text.split('\n').find((l) => l.trim().startsWith('const __DT_VERDICTS_META__ ='));
  if (!line) {
    return {
      exists: true, broken: false, error: null,
      fingerprint: null, scannedAt: null, count: null,
    };
  }
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return {
      exists: true, broken: true, error: '产物里的 __DT_VERDICTS_META__ 解析不了',
      fingerprint: null, scannedAt: null, count: null,
    };
  }
  try {
    const meta = JSON.parse(line.slice(start, end + 1));
    return {
      exists: true,
      broken: false,
      error: null,
      fingerprint: asString(meta?.fingerprint),
      scannedAt: asString(meta?.scannedAt),
      count: typeof meta?.count === 'number' ? meta.count : null,
    };
  } catch (error) {
    return {
      exists: true, broken: true, error: `产物里的 __DT_VERDICTS_META__ 不是合法 JSON：${error.message}`,
      fingerprint: null, scannedAt: null, count: null,
    };
  }
}

/**
 * 三档判定 —— **唯一一处**决定「过 / 不过」的地方。
 * @returns {{status:'fresh'|'stale'|'unverifiable'|'error', reason:string|null,
 *            countMismatch:boolean}}
 */
function decide(disk, artifact) {
  if (!artifact.exists) return { status: 'error', reason: '产物文件不存在', countMismatch: false };
  if (artifact.broken) return { status: 'error', reason: artifact.error, countMismatch: false };
  if (!disk.fingerprint || !artifact.fingerprint) {
    const which = !disk.fingerprint && !artifact.fingerprint
      ? '两边都没有指纹'
      : (!disk.fingerprint ? '磁盘上没有指纹' : '产物里没有指纹');
    return { status: 'unverifiable', reason: `${which}，没法核对（**不是**过期）`, countMismatch: false };
  }
  if (disk.fingerprint === artifact.fingerprint) {
    return { status: 'fresh', reason: null, countMismatch: disk.count !== artifact.count };
  }
  return { status: 'stale', reason: '指纹不同 —— 产物已过期', countMismatch: false };
}

function printDisk(disk) {
  if (!disk.exists) {
    console.log('磁盘指纹：（没有 —— 磁盘上还没有判定表文件）');
    console.log('磁盘扫描时刻：（没有）');
    console.log('磁盘判定表条数：0');
    return;
  }
  if (disk.broken) {
    console.log('磁盘指纹：（读不了）');
    console.log('磁盘扫描时刻：（读不了）');
    console.log('磁盘判定表条数：（读不了）');
    return;
  }
  console.log(`磁盘指纹：${disk.fingerprint ?? '（没有 —— 老文件里没这个字段）'}`);
  console.log(`磁盘扫描时刻：${disk.scannedAt ?? '（没有 —— 老文件里没这个字段）'}`);
  console.log(`磁盘判定表条数：${disk.count}`);
}

function printArtifact(artifact, disk) {
  console.log(`  产物指纹：${artifact.fingerprint ?? '（没有 —— 老产物里没烘指纹）'}`);
  console.log('  产物烘焙时刻：（产物不再烘时刻 —— 判据只看指纹）');
  console.log(`  产物判定表条数：${artifact.count ?? '（没有）'}`);

  const verdict = decide(disk, artifact);
  if (verdict.status === 'stale') {
    console.log('  对不上：**指纹不同 —— 产物已过期**');
    console.log(`    产物里的指纹：${artifact.fingerprint ?? '（没有）'}（${artifact.count ?? 0} 个包）`);
    console.log(`    磁盘上的指纹：${disk.fingerprint ?? '（没有）'}（${disk.count} 个包）`);
    console.log(`    修法：${FIX_COMMAND}`);
    return verdict;
  }
  if (verdict.status === 'error') {
    console.log(`  对不上：检查跑不通 —— ${verdict.reason}`);
    return verdict;
  }
  if (verdict.status === 'unverifiable') {
    console.log(`  对不上：${verdict.reason}`);
    return verdict;
  }
  console.log('  对不上：没有 —— 指纹相同，产物是最新的');
  if (verdict.countMismatch) {
    console.log(`  提醒：判定表条数不一样（磁盘 ${disk.count} / 产物 ${artifact.count}），值得看一眼`);
  }
  return verdict;
}

function main() {
  console.log('== verify-artifact-freshness：产物里的包判定表是不是最新的 ==');
  console.log(`磁盘文件：${ownershipPath}`);
  console.log(`修法（产物过期时跑这条）：${FIX_COMMAND}`);
  console.log('');

  // ★ 再补一道更严的判据：让构建脚本自己回答「产物是不是和当前源码一致」。
  //   上面那道只比「包判定表指纹」——只改了别的代码（比如加个过滤逻辑）它照样通过，
  //   设置页会安静地用旧产物。实测踩过一次：index.js 改了、client.js 没重建，
  //   自检全绿而 --check 报过期。
  {
    const r = spawnSync(process.execPath, [path.join(HERE, 'build-settings-client.mjs'), '--check'], { encoding: 'utf8' });
    if (r.status !== 0) {
      console.log('源码一致性：不过 —— 产物与当前源码不一致（build --check 退出码 ' + r.status + '）');
      const detail = ((r.stderr || '') + (r.stdout || '')).trim();
      if (detail) console.log(detail);
      console.log('修法：' + FIX_COMMAND);
      process.exit(1);
    }
    console.log('源码一致性：通过（build --check 退出码 0）');
    console.log('');
  }

  const disk = readDisk();
  printDisk(disk);
  console.log('');

  let stale = 0;        // 指纹不同（真过期）
  let unverifiable = 0; // 有一边没指纹（没法核对，不是过期）
  let broken = 0;       // 检查本身跑不通

  for (const artifact of ARTIFACTS) {
    console.log(`产物：${artifact.rel}（${artifact.label}）`);
    const meta = readArtifact(artifact.file);
    if (!meta.exists) {
      console.log('  产物指纹：（产物文件不存在）');
      console.log('  产物烘焙时刻：（产物文件不存在 —— 判据只看指纹）');
      console.log('  产物判定表条数：（没有）');
    } else if (meta.broken) {
      console.log('  产物指纹：（读不了）');
      console.log('  产物烘焙时刻：（产物读不了 —— 判据只看指纹）');
      console.log('  产物判定表条数：（读不了）');
    }
    const verdict = printArtifact(meta, disk);
    if (verdict.status === 'stale') stale += 1;
    else if (verdict.status === 'unverifiable') unverifiable += 1;
    else if (verdict.status === 'error') broken += 1;
    console.log('');
  }

  if (stale > 0) {
    console.log(`结论：不过 —— 产物里的包判定表已过期（${stale} 个产物对不上）`);
    console.log(`修法：${FIX_COMMAND}`);
    process.exit(1);
  }
  if (broken > 0) {
    console.log(`结论：不过 —— 检查本身跑不通（${broken} 处读不了），没法证明产物是新的`);
    process.exit(1);
  }
  if (unverifiable > 0) {
    console.log('结论：通过但提醒 —— 有一边没有指纹，没法核对（**不是**过期）');
    console.log(`想让它可核对：跑一次 ${FIX_COMMAND} 把指纹烘进产物，再重扫一次判定表`);
    process.exit(0);
  }
  console.log('结论：通过 —— 产物里的包判定表是最新的');
  process.exit(0);
}

/**
 * 自证「真的能报过期」。
 *
 * 把产物复制到临时目录、把复制件里的指纹改掉一个字符，
 * 用**同一套** decide() 跑：
 *   改坏的副本 → 必须判成 stale（也就是正式跑的时候 exit 非 0）
 *   真产物   → 必须判成不是 stale
 * 只动临时目录里的副本，真产物与磁盘上的判定表一个字都不写。
 */
function selftest() {
  console.log('== verify-artifact-freshness --selftest：证明它真的能报过期 ==');
  const disk = readDisk();
  const primary = ARTIFACTS[0].file;
  const real = readArtifact(primary);

  if (!real.fingerprint) {
    console.log('产物里没有指纹，没法造「过期」这一档（先跑一次构建把指纹烘进去）');
    process.exit(1);
  }
  if (!disk.fingerprint) {
    console.log('磁盘上没有指纹，没法造「过期」这一档（先让宿主扫一次判定表）');
    process.exit(1);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-freshness-selftest-'));
  const copy = path.join(tmpDir, 'client.js');
  try {
    const text = readText(primary);
    const line = text.split('\n').find((l) => l.trim().startsWith('const __DT_VERDICTS_META__ ='));
    const pre = '"fingerprint":"';
    const at = line.indexOf(pre);
    const brokenLine = line.slice(0, at + pre.length) + 'b' + line.slice(at + pre.length + 1);
    fs.writeFileSync(copy, text.replace(line, brokenLine), 'utf8');

    const tampered = readArtifact(copy);
    const staleVerdict = decide(disk, tampered);
    const realVerdict = decide(disk, real);

    console.log(`磁盘指纹：${disk.fingerprint}`);
    console.log(`真产物指纹：${real.fingerprint}`);
    console.log(`改坏的副本指纹：${tampered.fingerprint}`);
    console.log(`改坏的副本判定：${staleVerdict.status}${staleVerdict.reason ? '（' + staleVerdict.reason + '）' : ''}`);
    console.log(`真产物判定：${realVerdict.status}${realVerdict.reason ? '（' + realVerdict.reason + '）' : ''}`);

    const ok = staleVerdict.status === 'stale' && realVerdict.status !== 'stale';
    console.log(ok
      ? '结论：通过 —— 改坏的副本被判成过期，真产物被判成不是过期（证明这套判定真的能报过期）'
      : '结论：不过 —— 判定逻辑没按预期区分「过期」和「没过期」');
    process.exit(ok ? 0 : 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--selftest')) {
  selftest();
} else {
  main();
}

#!/usr/bin/env node
/**
 * probe-evidence-dryrun.mjs —— **离线**跑一遍 intake_verify 的判定逻辑。
 *
 * ★ 为什么需要它：`intake_verify(action="submit")` 每次失败都要真调一次宿主，
 *   一次只报一个缺口，迭代很慢。这里直接 import 证据闸的纯函数
 *   （dsh-intake-gate/evidence.js 的 evaluateEvidence），喂同一份 deps，
 *   把**全部缺口**一次性打出来 —— 提交前先把 ③ ④ ⑤ ⑥ 四项凑齐。
 *
 * ★ 只读：不写任何东西、不调宿主。
 *
 * 用法：node docs/measurements/probes/probe-evidence-dryrun.mjs [证据.json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GATE_DIR = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-intake-gate';
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const GATE_STORE = path.join(DSH_HOME, 'storages', 'dsh-intake-gate');

const repoDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : process.cwd();
const evidenceFile = process.argv[3] ? path.resolve(process.argv[3]) : null;

const gate = await import(pathToFileURL(path.join(GATE_DIR, 'evidence.js')).href);
const gateIndex = await import(pathToFileURL(path.join(GATE_DIR, 'index.js')).href);

const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));

// ── deps：与宿主里 evidenceDeps() 同一口径 ──────────────────────────────
// ★ 只读：**不调 resolveCodeState()**（它会往仓里写 code-states.json ⇒ 污染代码指纹）。
//   这里自己算：指纹 = computeSourceState(dir)；时间窗 = 宿主台账里那一项的 since。
const state = gateIndex.computeSourceState(repoDir);
const repoKey = gateIndex.repoKeyOf(repoDir);
const codeStatesFile = path.join(GATE_STORE, 'evidence', 'code-states.json');
let codeSince = state.maxMtime;
try {
  const all = JSON.parse(fs.readFileSync(codeStatesFile, 'utf8'));
  const prev = all[repoKey];
  if (prev && prev.fingerprint && Number.isFinite(Number(prev.since))) {
    // 同指纹 ⇒ 代码没变 ⇒ 窗口不动；变了 ⇒ 从现在起算（与宿主同一口径）。
    codeSince = prev.fingerprint === state.fingerprint ? Number(prev.since) : Date.now();
  }
} catch { /* 台账读不到 ⇒ 用最新源码 mtime */ }
const codeState = { since: codeSince, fingerprint: state.fingerprint };

const traceDir = path.join(GATE_STORE, 'tool-calls');
const traceFiles = fs.existsSync(traceDir)
  ? fs.readdirSync(traceDir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().slice(-3)
  : [];
let traces = [];
for (const name of traceFiles) {
  traces.push(...gate.parseToolCallLines(fs.readFileSync(path.join(traceDir, name), 'utf8')));
}

const deps = {
  pkg,
  repo: { ok: true, pkg },
  dir: repoDir,
  repoReason: '',
  traces,
  readFile: (target) => {
    try { return fs.readFileSync(target, 'utf8'); } catch { return null; }
  },
  readdir: (target) => {
    try { return fs.readdirSync(target); } catch { throw new Error('EACCES'); }
  },
  stat: (target) => {
    try {
      const st = fs.statSync(target);
      return { exists: true, isDir: st.isDirectory() };
    } catch { return { exists: false, isDir: false }; }
  },
  now: Date.now(),
  codeSince: codeState.since,
  fingerprint: codeState.fingerprint,
  sessionId: '',
  cfg: gate.normalizeEvidenceConfig(null),
  evidencePath: path.join(GATE_STORE, 'verify', `${pkg.name}@${pkg.version}.json`),
  actionLabel: '发版类动作',
};

console.log('repoDir        =', repoDir);
console.log('pluginKey      =', gate.pluginKeyOf(pkg));
console.log('codeSince      =', new Date(codeState.since).toISOString());
console.log('fingerprint    =', codeState.fingerprint.slice(0, 24));
console.log('流水条数        =', traces.length);

const evidence = evidenceFile
  ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8'))
  : JSON.parse(fs.readFileSync(path.join(GATE_DIR, '..', '..', '..', '..', 'default-workspace', 'plugins', 'dsh-tool-visibility', 'docs', 'measurements', 'probes', 'evidence-draft.json'), 'utf8'));

const result = gate.evaluateEvidence(evidence, deps);
console.log('\n=== verdict:', result.verdict, '| gaps:', JSON.stringify(result.gaps));
if (result.problems) {
  for (const [k, v] of Object.entries(result.problems)) console.log(`  ✗ ${k}: ${v}`);
}
console.log('\n=== message ===\n' + String(result.message || ''));
if (result.detail) console.log('\n=== detail ===\n' + JSON.stringify(result.detail, null, 1));

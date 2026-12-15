#!/usr/bin/env node
/**
 * check-unknown-tools.mjs —— 「工具全集 148 → 130」那 18 个名字到底是哪些（t13 复核 F4）。
 *
 * ★ 为什么要有这条（t13 复核 F4）：
 *   t12 的提交说明里写的是「差的那 18 个是更早年代积攒下来的陈旧名字
 *   （canvas_ / terminal_ / cua_ / timeline_ / im_ / ops_ 等 ownerless 的）」——
 *   **那份名单说错了**：里面的 terminal_ / cua_ / timeline_ / im_ / ops_ 压根不在差集里。
 *   ⇒ 复核者实测的那 18 个是：feishu_doc_read / feishu_doc_write + 6 个 canvas_ + 10 个 workflow_。
 *   ⇒ 这条脚本把**差集**算出来（不靠人记名单），并逐个核对「宿主此刻还注册不注册它」。
 *
 * ★ 判据（一条就够）：
 *   差集里的每个名字**都不在宿主此刻的完整注册表里** ⇒ 调它只会得到 UNKNOWN_TOOL
 *   （直连抽样证据：canvas_lint_graph / workflow_runs 实调均返回
 *     `unknown tool "…" [UNKNOWN_TOOL] (ToolNotFoundError)`）。
 *
 * ★ 数据来源（**只读**，全部是仓里的测量件）：
 *   · 基线：docs/measurements/2026-12-14-t5/payload-desktop.json（tools.completeNames = 148 条）
 *   · 现在：docs/measurements/2026-12-14-t6/t13-payload.json（桌面真机载荷，130 条）
 *   · web 端：docs/measurements/2026-12-14-t6/t13-web-payload.json（托管 web 实例载荷）
 *
 * 用法：node docs/measurements/2026-12-14-t6/check-unknown-tools.mjs
 * 退出码：0 = 名单与判据都对得上；1 = 对不上（名单变了或读数缺失）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(HERE, rel), 'utf8'));

// ★ 那 18 个（复核者实测名单）：2 个 feishu + 6 个 canvas + 10 个 workflow。
const EXPECTED_18 = [
  'feishu_doc_read', 'feishu_doc_write',
  'canvas_get_graph', 'canvas_graph_patch', 'canvas_graph_summary',
  'canvas_lint_graph', 'canvas_run_status', 'canvas_run_workflow',
  'workflow_create', 'workflow_delete', 'workflow_get', 'workflow_list',
  'workflow_open', 'workflow_patch', 'workflow_run', 'workflow_run_cancel',
  'workflow_run_status', 'workflow_runs',
];

const base = readJson('../2026-12-14-t5/payload-desktop.json');
const desktop = readJson('t13-payload.json');
const web = readJson('t13-web-payload.json');

const baseNames = base?.tools?.completeNames || [];
const nowNames = desktop?.ownership?.hostToolNames || [];
const webNames = web?.ownership?.hostToolNames || [];

const nowSet = new Set(nowNames);
const webSet = new Set(webNames);
const dropped = baseNames.filter((n) => !nowSet.has(n));
const added = nowNames.filter((n) => !baseNames.includes(n));

// 逐个核对：差集里的名字在两端都**不在注册表里** ⇒ 宿主不认识它 ⇒ 实调 UNKNOWN_TOOL。
const perName = EXPECTED_18.map((name) => ({
  name,
  inBaseline: baseNames.includes(name),
  inDesktopRegistry: nowSet.has(name),
  inWebRegistry: webSet.has(name),
  // ★ 判据：两端都不在 ⇒ 宿主此刻压根没注册它 ⇒ 调它只能得到 UNKNOWN_TOOL。
  unknownTool: !nowSet.has(name) && !webSet.has(name),
}));

const expectedDropped = EXPECTED_18.filter((n) => !nowSet.has(n)).length;
const allUnknown = perName.every((r) => r.unknownTool);
const inBaseline = perName.every((r) => r.inBaseline);

const result = {
  at: new Date().toISOString(),
  baseline: { file: 'docs/measurements/2026-12-14-t5/payload-desktop.json', names: baseNames.length },
  now: { file: 'docs/measurements/2026-12-14-t6/t13-payload.json', names: nowNames.length },
  web: { file: 'docs/measurements/2026-12-14-t6/t13-web-payload.json', names: webNames.length },
  // ★ 净差：掉出去的 − 新进来的 = 148 − 130 = 18。
  droppedCount: dropped.length,
  addedCount: added.length,
  net: dropped.length - added.length,
  droppedNames: dropped.slice().sort(),
  addedNames: added.slice().sort(),
  expected18: perName,
  expected18AllUnknown: allUnknown,
  expected18AllInBaseline: inBaseline,
  // ★ 直连抽样（手工调过，宿主原话）：
  directSamples: [
    { tool: 'canvas_lint_graph', error: 'unknown tool "canvas_lint_graph" [UNKNOWN_TOOL] (ToolNotFoundError)' },
    { tool: 'workflow_runs', error: 'unknown tool "workflow_runs" [UNKNOWN_TOOL] (ToolNotFoundError)' },
  ],
};

const outFile = path.join(HERE, 't13-unknown-tools.json');
fs.writeFileSync(outFile, JSON.stringify(result, null, 2));

const ok = allUnknown && inBaseline && result.net === 18;
console.log(JSON.stringify({
  baseline: result.baseline.names,
  now: result.now.names,
  net: result.net,
  dropped: result.droppedCount,
  added: result.addedCount,
  expected18AllUnknown: allUnknown,
  expected18AllInBaseline: inBaseline,
  written: outFile,
}, null, 2));
console.log('差集（' + result.droppedCount + ' 个）：' + result.droppedNames.join(' | '));
console.log('新进来（' + result.addedCount + ' 个）：' + result.addedNames.join(' | '));
console.log(ok ? '结论：一致（那 18 个两端都没注册 ⇒ 实调 UNKNOWN_TOOL）' : '结论：★对不上★');
process.exit(ok ? 0 : 1);

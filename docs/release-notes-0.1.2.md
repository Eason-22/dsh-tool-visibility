中文 / English

# dsh-tool-visibility v0.1.2

（本页先整段中文、再整段英文 / Chinese block first, English block follows）

**这一版只做一件事：把 0.1.1 的代码补发到 npm。代码与 0.1.1 完全相同 —— 没有新功能，也没有任何行为变化。**
**This release does exactly one thing: get the 0.1.1 code onto npm. The code is identical to 0.1.1 — no new features, no behaviour changes.**

---

## 中文

### 为什么会有 0.1.2

0.1.1 的 GitHub Release 建成功了，但发布流水红在「跑自检」这一步 ⇒ 后面的 npm 发布被跳过 ⇒ **npm 上一直停在 0.1.0，v0.1.1 没发出去**。

原因是发布流水里的测试步骤跑的是**全量自检（52 条）**（历史快照：那是 0.1.2 当时的条数），而其中 11 条**必须有真实 DSH 宿主**才能取证（要读宿主真实的工具表、profile 配置、运行期读数）；干净的 CI 机器上没有宿主，这 11 条必然红。CI 用的是另一条路（`run-ci-checks.sh`，40 条，明确跳过需要宿主的那 11 条），所以**CI 是绿的、Release 流水是红的**。

本版做了两件事：

1. **把发布流水的测试步骤改成与 CI 用同一个脚本、同一行**（`.github/scripts/run-ci-checks.sh`）—— 一处定义、两边共用，以后不会再出现「CI 绿、发版红」。
2. **以 0.1.2 这个新版本号重新发一次**。已经发出去的版本号不回头改（npm 上的号收不回来）。

### 你要做什么

- **想要 0.1.1 那些修复，请装 0.1.2**：`npm i dsh-tool-visibility`。
- 已经拿过 GitHub 上 v0.1.1 源码包的人**不用重装** —— 代码一样。
- 0.1.1 改了什么，看 [v0.1.1 的 Release 说明](https://github.com/Eason-22/dsh-tool-visibility/releases/tag/v0.1.1) 或 `docs/release-notes-0.1.1.md`；本页不重抄一遍。

### 已知限制（与 0.1.1 相同，原样保留）

1. **桌面端是用户本人逐项点过的**（6 项：统计出数 / 改下拉框数字不动 / 点「统计」才变 / 常驻页跟着走 / 空表提示 / 页面无报错），用户确认「没有问题」。这是**人工点击，没有自动化探针** —— 没有截图、没有 node 片段；可复现的读数在托管 web（WSL）的记录里。
2. **0.2.3 线宿主从未真机跑过**。这台机器是 `0.2.2-rc.5`；`0.2.3` 的兼容性来自读宿主源码 + 模拟宿主。如果你在 `0.2.3` 上，请先打开设置页确认能用。
3. **全量 `run-all-checks.mjs` 在 WSL 里跑不全（只过 39/51）**，不过的都是**环境**问题（缺 `schemastery` 等宿主侧依赖），不是代码问题；Windows 宿主上是 51/51。
4. **数字不可横向比较**。1,270 / 1,244 / 103 是**那一台实例、那 91 个会话文件**的账；换机器、换会话就对不上。

---

## English

### Why 0.1.2 exists

The v0.1.1 GitHub Release was created successfully, but the release pipeline went red at the "run the checks" step, so the npm publish step was skipped — **npm stayed at 0.1.0 and v0.1.1 was never published**.

The cause: the release pipeline ran the **full self-check suite (51 checks)**, and 11 of them **require a real DSH host** (they read the host's real tool table, profile config and runtime readings). A clean CI machine has no host, so those 11 always fail. CI uses a different path (`run-ci-checks.sh`, 40 checks, with the host-dependent 11 explicitly skipped) — which is why **CI was green while the release pipeline was red**.

This release does two things:

1. **The release pipeline's test step now calls the same script on the same line as CI** (`.github/scripts/run-ci-checks.sh`) — one definition, shared by both, so "CI green but release red" cannot happen again.
2. **The code is published again under a new version number, 0.1.2.** A version number that has already shipped is never rewritten (numbers on npm cannot be taken back).

### What you need to do

- **If you want the 0.1.1 fixes, install 0.1.2**: `npm i dsh-tool-visibility`.
- If you already took the v0.1.1 source from GitHub, **there is nothing to reinstall** — the code is the same.
- What changed in 0.1.1 is in the [v0.1.1 release notes](https://github.com/Eason-22/dsh-tool-visibility/releases/tag/v0.1.1) and in `docs/release-notes-0.1.1.md`; this page does not repeat them.

### Known limitations (identical to 0.1.1, kept as they were)

1. **The desktop app was clicked through item by item by the user** (6 items: statistics produce numbers / changing the dropdown leaves the digits alone / pressing "Run" is what changes them / the resident tab follows the run / the empty-table message / no page errors), and the user confirmed "no problems". This was a **manual click-through with no automated probe** — no screenshots, no node excerpts; the reproducibly-measured side lives in the managed web (WSL) record.
2. **No `0.2.3` host has ever run this on a real machine.** This machine has `0.2.2-rc.5`; `0.2.3` compatibility comes from reading the host source and from a simulated host. If you are on `0.2.3`, open the settings page first and confirm it works.
3. **The full `run-all-checks.mjs` does not complete inside WSL (only 39/51 pass).** Every item that does not pass is an **environmental** problem, not a code one: they need host-side dependencies (such as `schemastery`) that are absent in WSL. On the Windows host the reading is 51/51.
4. **These numbers are not comparable across machines.** 1,270 / 1,244 / 103 are the accounts of **those 91 session files on that one instance**; a different machine with different sessions will not match.

---

**安装 / Install**：`npm i dsh-tool-visibility`

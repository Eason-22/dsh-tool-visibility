中文 / English

# dsh-tool-visibility v0.1.1

（本页先整段中文、再整段英文 / Chinese block first, English block follows）

修两类问题：设置页背后的网页接口没接宿主的登录校验；统计面板在真机上永远显示 0 次调用。
Two classes of fixes: the web routes behind the settings page were not wired into the host's login check, and the statistics panel always showed 0 calls on a real installation.

---

## 中文

### 1. 设置页和统计页的两个网页接口，现在都要过宿主那道准入闸

以前这两个接口没有接上宿主的登录校验：任何能访问到宿主端口的人，即使没有登录 DSH，也能读到你的完整设置，还能直接改配置。

| | 状态码 | 回包大小 | 能拿到设置吗 |
|---|---|---|---|
| 改之前（无凭据） | 200 | 33443 字节 | 能，完整拿到 |
| 改之后（无凭据） | **401** | 187 字节 | **不能，一个字段都没有** |
| 改之后（已登录） | 200 | 33,078 字节 | 能，与改之前一致 |

修法是**去问宿主自己那道准入闸**，不另造第二套登录。宿主有两代闸，本版两代都认；两代都没有时一律拒绝 —— 宁可拒绝，不可放行。

### 2. 统计终于真的出数了

根因：会话日志是**上万帧拼起来**的，而宿主那个 Node **只解第一帧、还不报错**。以前整份日志丢给运行时解一次，于是只读到最前面那一帧 ⇒ 真机上统计永远是 0，而自检在命令行 Node 上（它能解多帧）全是绿的。

本版改成**按帧结构切分 → 逐帧解压 → 逐帧解析**。同一台托管 web 实例、同样 91 个会话文件：**旧实现 0 次调用，本版 1,270 次**。

### 3. 解压方式重建

上一版把上万帧一次性压进线程池，实机上把宿主**原生崩了**。本版的帧级并发是个**固定常量**（调用方放大不了），另有单文件帧数上限与大文件内存保险；某一帧坏掉只跳过那一帧。

### 4. 统计只有一个数据源

删掉了「采集快照兜底」与「构建期烘进产物的快照」两条旧路径 —— 它们会互相盖掉，正是「明明有数据却显示 0」的来源。现在统计只读那张按天表；表是空的就是空的，不退回旧数据。

### 5. 全量扫描是唯一路径

清掉了旧的「按天增量扫描」残留（书签 / 水位线 / 强制全量开关）。每次扫描从零重建、读窗口内全部会话文件，数字不会因为「以为没变化」而停在旧值上。

### 6. 常驻勾选页的「次调用」跟着你上次点「统计」的那份榜走

以前它只读整张表的累加值、而且只在打开页面时算一次 —— 点统计后统计面板变了、勾选页的数字一成不变，也不跟你选的窗口。现在两边同一口径。

### 7. 改天数下拉框不再自动统计

现在改下拉框**只记住天数**：数字和「上次统计」时间停在**你上次点「统计」那一刻**，直到你再点一次。实测：5 天改 10 天、不点统计 ⇒ 次调用 1,244 → 1,244、快照时间一字未变；再点「统计」⇒ 1,270。

### 8. 统计表是空的时候，页面直说这是插件的问题

以前空表写成「还没扫到数据，每天 0 点自动扫…」，把人引到一个并不存在的正常流程上。现在它如实说：**这张表不该是空的，这是插件的漏洞**，请把提示连同日志反馈。

### 9.「按天统计」改名为「工具调用统计」，旧数据只读迁移

旧文件 `stats-daily.json` 会被**只读**读进来当数据用，不写不删；下次扫描写新文件 `tool-usage-stats.json`。实测：改动前后旧文件 sha256 一致（`68f737f0…`），一个字节都没动。

### 10. 宿主版本声明补上了

`package.json` 写明支持宿主 `0.2.2` 与 `0.2.3` 两条线（`engines.dsh`）。`0.2.3` 起宿主自己给所有网页接口加了统一登录校验、并把老闸换成新闸，所以那条线上由宿主自己守着，插件再叠一道。

### 这一版没验到的（还有需要打折看的）—— 请连同上面的结论一起读

1. **桌面端已由用户在界面上逐项点过（6 项：统计出数 / 改下拉框不动 / 点统计才变 / 常驻页次数跟随 / 空表提示 / 页面无异常），用户确认「没有问题」。本次是人工点击、无自动化探针** —— 没有截图、没有节点原文，读数以用户口述为准；有可复算读数的部分在托管 web 端（WSL）那份记录里。见 `docs/measurements/2026-12-10-web端实测.md` 末尾「附：桌面端实测（用户本人逐项点过）」一节。
2. **`0.2.3` 线宿主从未在真机上跑过。** 本机是 `0.2.2-rc.5`；`0.2.3` 的兼容只来自读宿主源码 + 用假宿主模拟。如果你在 `0.2.3` 上使用，请第一时间打开设置页确认正常。
3. **整条 `run-all-checks.mjs` 在 WSL 里跑不全（只过 39/51）。** 没过的那些项都是**环境**原因不是代码：它们要宿主侧依赖（如 `schemastery`），WSL 里没有。Windows 宿主上那份是 51/51；与宿主无关的那部分（统计自检）在 Linux 上单跑是全绿的。
4. **这些数字不可横向比较。** 1,270 / 1,244 / 103 是**那台实例上这 91 个会话文件**的账，机器不同、会话不同就对不上。

原始读数：`docs/measurements/2026-12-10-网页接口鉴权门锁.md`（鉴权）、`docs/measurements/2026-12-10-web端实测.md`（统计与界面，含截图与节点原文）、`docs/measurements/2026-12-10-web端实测.md` 末尾「附：桌面端实测」（桌面端：用户人工逐项点过）

## English

### 1. Both web routes — settings and statistics — now go through the host's admission gate

Neither route was wired into the host's login check: anyone who could reach the host's port could read your full settings, and change them, without being logged in.

| | Status | Body size | Settings reachable? |
|---|---|---|---|
| Before (no credentials) | 200 | 33443 bytes | Yes, in full |
| After (no credentials) | **401** | 187 bytes | **No, not a single field** |
| After (logged in) | 200 | 33,078 bytes | Yes, identical to before |

The fix **asks the host's own admission gate** rather than inventing a second login. The host has two generations of that gate and this release understands both; with neither present the route refuses everything — refuse rather than let through.

### 2. Statistics now really produce numbers

Root cause: session logs are **tens of thousands of frames concatenated together**, and the host's Node **decompresses only the first frame without reporting an error**. The old code handed the whole log to the runtime once, so only the leading frame was read ⇒ statistics were forever 0 on a real installation, while the self-check stayed green on command-line Node (which *can* decompress multiple frames).

The new code **splits by frame structure → decompresses frame by frame → parses frame by frame**. On the same managed web instance over the same 91 session files: **the old implementation counted 0 calls, this release counts 1,270**.

### 3. The decompression path was rebuilt

The previous release pushed tens of thousands of frames into the thread pool at once and **crashed the host natively** on a real machine. Frame-level concurrency is now a **fixed constant** (callers cannot raise it), with a per-file frame cap and a large-file memory guard; a corrupt frame is skipped on its own.

### 4. Statistics have exactly one data source

The "collected-snapshot fallback" and the "build-time snapshot baked into the bundle" paths were deleted — they could shadow each other, which is exactly where "there is data but it shows 0" came from. Statistics now read the per-day table only; an empty table stays empty and nothing falls back to older data.

### 5. A full scan is the only path

The leftovers of the old "daily incremental scan" (bookmarks, a watermark, a force-full switch) were removed. Every scan rebuilds from scratch and reads every session file in the window, so numbers cannot get stuck on an old value because "nothing looked changed".

### 6. The per-package call count on the resident tab follows the board from your last "Run"

It used to read a whole-table total, computed once when the page opened — so after running statistics the panel changed while the resident tab stayed frozen, and it ignored the window you picked. Both now share one definition.

### 7. Changing the day dropdown no longer runs statistics by itself

The dropdown now **only remembers the number of days**: the figures and the "last run" timestamp stay at **the moment you last pressed "Run"** until you press it again. Measured: switching from 5 days to 10 days without pressing "Run" ⇒ calls stayed 1,244 → 1,244 and the snapshot time did not change by a single character; pressing "Run" ⇒ 1,270.

### 8. When the statistics table is empty, the page says plainly that this is the plugin's bug

The old copy described an empty table as "not scanned yet, it scans automatically at midnight…", pointing people at a normal flow that does not exist. It now states outright: **this table should never be empty — it is a bug in the plugin**, and asks you to send us the message together with the logs.

### 9. "Daily statistics" was renamed to "tool-call statistics", with a read-only migration

The old `stats-daily.json` is **read** as a data source and never written to or deleted; the next scan writes the new `tool-usage-stats.json`. Measured: the old file's sha256 is identical before and after (`68f737f0…`) — not one byte changed.

### 10. The host version declaration is now present

`package.json` declares support for both the `0.2.2` and the `0.2.3` host lines (`engines.dsh`). Starting with `0.2.3` the host applies its own unified login check to every web route and replaced the old gate with a new one, so on that line the host guards this endpoint itself and the plugin adds a second check on top.

### What this release did not verify (and what to discount) — read this together with the conclusions above

1. **The desktop app has been clicked through item by item by the user (6 items: statistics produce numbers / changing the dropdown leaves digits alone / pressing "Run" is what changes them / the resident tab's counts follow the run / the empty-table message / no page errors), and the user confirmed "no problems". This was a manual click-through with no automated probe** — no screenshots and no node excerpts; the readings rest on the user's word. The reproducibly-measured side lives in the managed web (WSL) record. See the section "附：桌面端实测（用户本人逐项点过）" at the end of `docs/measurements/2026-12-10-web端实测.md`.
2. **No `0.2.3` host has ever run this on a real machine.** This machine has `0.2.2-rc.5`; `0.2.3` compatibility comes only from reading the host source and from a simulated host. If you are on `0.2.3`, please open the settings page first and confirm it works.
3. **The full `run-all-checks.mjs` does not complete inside WSL (only 39/51 pass).** Every item that does not pass is an **environmental** problem, not a code one: they need host-side dependencies (such as `schemastery`) that are absent in WSL. On the Windows host the reading is 51/51, and the part that needs no host (the statistics self-check) runs clean on its own on Linux.
4. **These numbers are not comparable across machines.** 1,270 / 1,244 / 103 are the accounts of **those 91 session files on that one instance**; a different machine with different sessions will not match.

Raw readings: `docs/measurements/2026-12-10-网页接口鉴权门锁.md` (auth), `docs/measurements/2026-12-10-web端实测.md` (statistics and UI, with screenshots and node excerpts), and the "附：桌面端实测" section at the end of `docs/measurements/2026-12-10-web端实测.md` (desktop: clicked through manually by the user)

---

**安装 / Install**：`npm i dsh-tool-visibility`

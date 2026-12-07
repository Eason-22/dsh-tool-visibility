# 实测记录 · dsh-tool-visibility 0.1.0 发版前真机实测

- **日期**：2026-12-06
- **被测版本**：`dsh-tool-visibility` 0.1.0
- **源码 commit**：`9d8b37c`（工作区有 64 个文件的既有未提交改动，本轮**未改任何仓库代码**）
- **加载方式**：两端都是 `link:` 软链 → 工作区源码
- **桌面端宿主**：`DeepSeek Harness.exe`（Windows，`restartMode: app`），web GUI `http://127.0.0.1:61730/?token=…`，进程 pid 18444（全程未重启）
- **web 端宿主**：WSL Ubuntu-22.04 的 `dsh web --port 5601 --no-open`，pid 23855（**启动于 Sun Dec 6 02:11:11 2026**，晚于源码最后修改时间 lib/index.js Dec 6 01:39 ⇒ 跑的就是当前源码）
- **浏览器**：ego-browser 0.6.4.31（两个空间：`dsh-tool-visibility-010-desktop-20261206`、`dsh-tool-visibility-010-web-20261206`，收尾已关）

## 1. 两端加载的都是当前源码（sha256 原文）

桌面端 profile：
```
lrwxrwxrwx  node_modules/dsh-tool-visibility -> ..\..\..\..\Documents\deepseek-harness\default-workspace\plugins\dsh-tool-visibility
f1ba4770a405ce6a50d9223fa22072fdd1d5d2483b7e56f349d08cfe28d29e86  node_modules/dsh-tool-visibility/lib/index.js
e4f971e8982c54398961c40e47a05ed17cdebcedbe0b6a3db2160bf9e3f31d6b  node_modules/dsh-tool-visibility/lib/client.js
```
WSL web profile：
```
lrwxrwxrwx /home/fg/.dsh/profiles/web/node_modules/dsh-tool-visibility -> /mnt/c/.../plugins/dsh-tool-visibility
f1ba4770a405ce6a50d9223fa22072fdd1d5d2483b7e56f349d08cfe28d29e86  lib/index.js
e4f971e8982c54398961c40e47a05ed17cdebcedbe0b6a3db2160bf9e3f31d6b  lib/client.js
ae9f095d86a040632e51c04e6874449278b6c853e95b8a5fe3bc0a7f106e882f  lib/policy.js
```
源码侧三份 sha256 与上面完全一致（`lib/index.js` f1ba4770…、`lib/client.js` e4f971e8…、`lib/policy.js` ae9f095d…）。

## 2. 本轮要验的 5 处用户可见改动 —— 逐条读数

### ① 改名 `dsh-dynamic-tools` → `dsh-tool-visibility`，工具名 `dynamic_tools_*` → `tool_visibility_*`
- 桌面端 snapshot 原文（`desktop-15-fullpage-snapshot.txt`）：
  - `checkbox "tool_visibility_invoke 常驻"` / `text "tool_visibility_invoke"` / `text "基础能力 · 不可收起"`
  - `checkbox "tool_visibility_list 常驻"` / `text "tool_visibility_list"` / `text "基础能力 · 不可收起"`
  - `text "这一组是本插件自己的元工具（tool_visibility_*）—— 取消不了：收了就没有「把工具取回来」的通路。"`
- web 端同样命中（`web-07-fullpage-snapshot.txt` 第 919/930/937 行）。
- 源码侧：`grep -rn dynamic_tools lib/` → **0 命中**（lib/index.js、lib/client.js 全部改名干净）。
- 桌面 profile 的插件依赖行：`"dsh-tool-visibility": "link:C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility"`。

### ② 锁 `ask_user_question`，锁名单正好 3 个
- 桌面端宿主自己写的诊断（`~/.dsh/storages/dsh-tool-visibility/runtime.json`，`protectBreakdown`）：
  ```
  lockedCount= 3 locked= ["ask_user_question","tool_visibility_invoke","tool_visibility_list"]
  ```
- web 端宿主自己的诊断（`/home/fg/.dsh/storages/dsh-tool-visibility/runtime.json`）：
  ```
  runtime.at= 2026-12-05T19:07:25.215Z version= 0.1.0
  pb.at= 2026-12-05T19:07:25.215Z lockedCount= 3 locked= ["ask_user_question","tool_visibility_invoke","tool_visibility_list"]
  ```
- 设置页三行都挂「基础能力 · 不可收起」+ 勾选框 `disabled=true`（见下节点击读数）。

### ③ 回退后另外 4 个受保护工具能收起（edit / write / todo_write / skill）
真鼠标点击（桌面端，`desktop-13-click-results.json` 原文）：
```
{"tool":"tool_visibility_list","hitIsSelf":true,"hitTag":"INPUT.","clickAt":{"x":328,"y":787},"disabled":true,"checkedBefore":true,"checkedAfter":true,"changed":false,"counterAfter":{"selected":"11","hidden":"153"}}
{"tool":"tool_visibility_invoke","hitIsSelf":true,…,"disabled":true,"checkedBefore":true,"checkedAfter":true,"changed":false,…}
{"tool":"ask_user_question","hitIsSelf":true,…,"disabled":true,"checkedBefore":true,"checkedAfter":true,"changed":false,…}
{"tool":"edit","hitIsSelf":true,…,"disabled":false,"checkedBefore":true,"checkedAfter":false,"changed":true,"counterAfter":{"selected":"10","hidden":"154"}}
   restored: {"checkedAfterRestore":true,"backToOriginal":true}
{"tool":"write","hitIsSelf":true,…,"disabled":false,"checkedBefore":true,"checkedAfter":false,"changed":true,"counterAfter":{"selected":"10","hidden":"154"}}
   restored: {"checkedAfterRestore":true,"backToOriginal":true}
{"tool":"todo_write","hitIsSelf":true,…,"disabled":false,"checkedBefore":false,"checkedAfter":true,"changed":true,"counterAfter":{"selected":"12","hidden":"152"}}
   restored: {"checkedAfterRestore":false,"backToOriginal":true}
{"tool":"skill","hitIsSelf":true,…,"disabled":false,"checkedBefore":true,"checkedAfter":false,"changed":true,"counterAfter":{"selected":"10","hidden":"154"}}
   restored: {"checkedAfterRestore":true,"backToOriginal":true}
COUNTER AFTER: {"selected":"11","hidden":"153"}
```
副作用读数 = 页面自己的计数（已选 N 项 / 隐藏 N 个）随点击变化；点完复原后计数回到 11/153。
web 端同样 7 个都点过（`web-03-click-results.json`），结果一致：锁的 3 个 `disabled=true` 不动，4 个可勾。

### ④ 主代理直接看得见 edit / write
- 桌面端宿主诊断：`visible has edit/write? edit=true write=true`。
- web 端宿主诊断：`visible has edit/write? edit=true write=true`。
- 代码侧：`DEFAULTS.mainAgentReadOnly = false`（lib/policy.js:382），`hidesForMainAgent` 要求 `mainAgentReadOnly !== false` ⇒ 默认不触发「主代理只读」。

### ⑤ 代理调用受保护工具的行为（桌面端真调用）
在桌面端会话里直接调插件自己的 `tool_visibility_invoke`：
- `tool_visibility_invoke(tool="ask_user_question")` →
  ```
  已拒绝：「ask_user_question」是宿主的基础能力，不能走代理（必须原生调用）。
  「ask_user_question」是宿主的基础能力，不能走代理调用，必须原生调用。它被锁住（永远可见、不可收起）；而代理调用不会在宿主会话里留下 tool/call 记录，别的功能靠那条记录核验「用户真的点了同意」——走代理会被判定成「没批准」。
  ```
- `tool_visibility_invoke(tool="tool_visibility_list")` → 同上（`「tool_visibility_list」是宿主的基础能力，不能走代理（必须原生调用）。`）
- `tool_visibility_invoke(tool="edit", arguments="{…__must_not_exist__.txt…}")` → **没被锁拒**，走到了真工具，报的是工具自己的错：
  ```
  Error: cannot edit "C:\…\verification\dsh-tool-visibility-010-20261206\__must_not_exist__.txt": file changed since it was read — re-read the file, then retry [FS_STALE_VERSION] (FsError)
  ```
- `tool_visibility_invoke(tool="write", arguments="{}")` → **没被锁拒**，走到真工具的参数校验：
  ```
  Error: invalid arguments: missing required property "file_path"; missing required property "content" [INVALID_ARGS] (ToolArgsError)
  ```
- 插件自己写的痕迹（runtime.json）：`invokeCalls = 7`，`lastInvoke = {"tool":"write","ok":false,"shape":{"usedShape":-1,"keys":["isError","error","content"],…}}` —— `usedShape:-1` 且**没有** `rejected:"locked-tool"`（锁住的那两条才有）。
- 副作用核对：`__must_not_exist__.txt` **不存在**（write/edit 没留下任何文件）。

## 3. 「保存后会变成什么」—— 代码 + 落盘证据（**没有点保存**）
- 写盘通道（lib/settings-route.js）：`ctx.fiber.entry + ctx.get('configEditor').edit(entry, current => merged)` —— 官方通道，写进插件自己在 profile patch 里的那一行。
- 写盘前的名单校验（`checkSubmittedToolNames`）：提交的 `residentTools` 必须都在宿主此刻的真实工具表里，对不上**整份拒绝、一个字都不写**（`error: 'unknown-tool'`）。
- 锁的 3 个：客户端勾选框 `disabled`（用户改不了）；即便名字进了配置，运行时 `computeDenyList` 里 `isNeverHidden` → `isLockedToolName` 会跳过它们 ⇒ **永远可见、收不掉**。
- 可收起的 4 个：`edit`/`write`/`todo_write`/`skill` 在配置里就是普通名字，取消勾选即持久化成「收起」。
- 落盘证据（**配置文件 mtime 全程未变 ⇒ 没点过保存**）：
  ```
  -rwxrwxrwx 62316 Dec  5 22:48 C:/Users/Administrator/.dsh/profiles/desktop/cordis.patch.yml
  -rw-------  1188 Dec  5 20:53 /home/fg/.dsh/profiles/web/cordis.patch.yml
  ```
  桌面 profile 里 `dsh-tool-visibility` 那一行当前存的是：`residentPackages: [codekg_, debug_, goal_, ops_, team_, web_, tool_visibility_]`、`residentTools: [edit, …]`。

## 4. 结论

| 端 | 结论 |
|---|---|
| Windows 桌面端（设置 → 工具可见性） | **过**。5 处改动全部有真机读数；锁的 3 个点不动，4 个能勾；配置文件 mtime 未变。 |
| WSL 托管 web（`dsh web --port 5601`） | **过（UI + 宿主诊断层）**。设置页同样的 7 个勾选框行为一致；web 宿主自己的 runtime.json 锁名单=3、edit/write 可见。**⑤（代理调用拒绝）未在 web 会话里实测** —— 要在 web 里发消息才能调起来（会造会话、属"打字/发消息"，本轮禁止），web 端这一条靠"同一份软链源码 sha256 相同 + web 宿主诊断读数"证明。 |

## 5. 本轮没覆盖的
- web 端「代理调用锁住工具被拒绝 / edit·write 不再被拒」的**运行时**读数（只到源码同源 + 宿主诊断层）。
- 原生 Linux（非 WSL）的 `dsh web` 端 —— 未验。
- 托管 dsh web（Windows 宿主）—— 未验。
- 「保存」本身的落盘结果 —— **按要求没点**；已用代码路径 + 落盘校验 + 配置文件 mtime 证明到"保存后配置会变成什么"这一层。

## 6. 证据文件（**不在本目录**）
- 桌面端：`desktop-13-click-results.json`（点击读数）、`desktop-15-fullpage-snapshot.txt`（锁 3 行 snapshot 原文）、`desktop-13-click-results.png`、`desktop-15-final.png`、`desktop-01-landing.png`、`desktop-03-settings.png`
- web 端：`web-03-click-results.json`、`web-07-fullpage-snapshot.txt`、`web-09-final-state.json`、`web-08-final.png` / `web-09-final.png`、`web-01-landing.png`、`web-02-settings.png`
- probe 脚本：`round-01…round-15*.mjs`（桌面）、`web-round-01…06*.mjs`（web）、`close-spaces.mjs`、`verify-spaces-closed.mjs`
- 宿主侧读数：`~/.dsh/storages/dsh-tool-visibility/runtime.json`（桌面）、`/home/fg/.dsh/storages/dsh-tool-visibility/runtime.json`（web）

📍 本记录已落到插件仓：`plugins/dsh-tool-visibility/docs/measurements/2026-12-06-tool-visibility-010.md`（就是本文件）。第 6 节列出的那些证据文件仍留在实测当轮的产物目录（工作区 `verification/dsh-tool-visibility-010-20261206/`），要一起归档时按那份清单取。

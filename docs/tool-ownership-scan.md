# 插件包 → 工具归属扫描报告

> 生成时间：2026-12-02T23:05:27.571Z
> 生成方式：`node scripts/scan-package-tools.mjs`（只读脚本，不改 `lib/`，不装包、不重启宿主）
> 扫描目录：`C:\Users\Administrator\.dsh\profiles\desktop\node_modules`
> 宿主工具表来源：`<DSH_HOME>/sessions/**` 的 `request/header` 事件里的 `header.tools`（宿主实际发给模型的那份清单）
> 插件启用状态来源：profile 的 patch 层（bundles → profile cordis.patch.yml），见第 1.5 节

## 0. 一页读数

| 指标 | 数字 |
| --- | --- |
| 扫了多少个包 | 319 |
| 多少能解析入口 | 257 |
| 多少提取到工具（包数） | 24 |
| 一共读了源码文件 | 11009 个 |
| **扫到 X 个工具名**（生产代码） | **142** |
| **其中 Y 个在宿主工具表里对上** | **107** |
| **其中 Z 个对不上** | **17** |
| 对上的里面，「每会话最新」也还在的 | 89 |
| 只在测试/脚本里扫到（**不算归属**） | 12 |
| **插件启用** | **33** |
| **插件被关掉**（disabled 或没接进树） | **286**（明确 disabled 5 + 没接进树 281） |
| 确认归属的包（启用 + 宿主在跑） | 14 |
| 被关掉但有工具的包（**不进映射**） | 3 个包 / 18 个工具 |
| 新发现（有工具但当前认不出归属） | 14 |
| 宿主工具表条数（48h 去重并集） | 271 |
| 宿主「每会话最新一份」的并集 | 216 |
| 宿主单份请求头里最多的一次 | 216（会话 --C-Users-Administrator-Documents-deepseek-harness-default-workspace--/session-3089dd44-be0b-4392-83bf-7a6f57b7697f） |
| 宿主自报读数（tool-visibility runtime.json） | total 92 / visible 87 / hidden 5（2026-12-02T23:05:09.348Z） |

> ⚠️ **包数口径**：设置页显示 247 个包；本脚本在 `node_modules` 里实际枚举到 **319** 个目录（顶层包 + `@scope/*`）。差值来自「传递依赖也在 node_modules 里」——设置页那一栏多半只算**直接安装的插件包**。两个数字都对，但**不是同一个集合**，别拿 247 对 319。

### 交叉验证的口径（这一节是整张单唯一的准确性保证）

1. **扫出来属于某包** —— 源码里能找到注册点（`ctx.tools.register({...})` / `registerTool('x')` / 长得像工具 schema 的对象字面量）。
2. **这个名字真在宿主工具表里** —— 宿主实际发给模型的工具清单里有它。
3. **这个插件当前是启用的** —— 按 patch 层判定（见 1.5 节）。**被关掉的包一律不进归属。**
4. **三条都满足才算数**，只满足一两条的不算。

宿主工具表怎么取到的：`request/header` 事件是宿主每次组装的请求头，里面的 `header.tools` 就是宿主**当前真正注册**的工具清单。本轮扫描读到 1038 份请求头（来自 374 个会话存档文件、262 个会话），48 小时内去重后共 271 个工具名。

⚠️ **为什么不用单一会话的工具表**：

- `dsh-tool-visibility` 会把低频工具对主代理**收起**，主代理那一份请求头比宿主注册表小（runtime.json 自报 total 92 / visible 87 / hidden 5）。只看它会把「被收起的工具」误判成「没注册」。
- 但 48 小时**并集**又会把**已经关掉的插件**历史上跑过的工具算进来 —— 所以第 3 条「插件是否启用」是必须加的闸，��不是可选项。

## 1.5 插件启用 / 关闭判定（这一节决定谁能进映射）

**权威来源**：宿主按 patch 层拼插件树 —— profile 根目录 `cordis.yml` 的注释原话是：
「The tree is composed as patches: each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any --patch overlays.」

所以**「装在 node_modules 里」≠「接进宿主了」**。一个包要被宿主加载，必须有某一层 patch 用 `- id:`（必要时配 `name:`）声明它，且最终没被 `disabled: true`。

| 层 | 文件 | 声明条目数 |
| --- | --- | --- |
| bundle dsh-wsl-workspace | `node_modules/dsh-wsl-workspace/cordis.patch.yml` | 1 |
| bundle dsh-cost-meter | `node_modules/dsh-cost-meter/cordis.patch.yml` | 1 |
| bundle dsh-codekg | `node_modules/dsh-codekg/cordis.patch.yml` | 1 |
| bundle dsh-secret-vault | `node_modules/dsh-secret-vault/cordis.patch.yml` | 1 |
| bundle dsh-cua-driver-indicator | `node_modules/dsh-cua-driver-indicator/cordis.patch.yml` | 1 |
| bundle dshmarket | `node_modules/dshmarket/cordis.patch.yml` | 1 |
| bundle dsh-github-guard | `node_modules/dsh-github-guard/cordis.patch.yml` | 1 |
| bundle dsh-autorestart | `node_modules/dsh-autorestart/cordis.patch.yml` | 1 |
| bundle dsh-plugin-feishu-im | `node_modules/dsh-plugin-feishu-im/cordis.patch.yml` | 1 |
| bundle dsh-quality-gate | `node_modules/dsh-quality-gate/cordis.patch.yml` | 1 |
| bundle dsh-web-fetch-fallback | `node_modules/dsh-web-fetch-fallback/cordis.patch.yml` | 2 |
| bundle @michengai/dsh-archive-manager | `node_modules/@michengai/dsh-archive-manager/cordis.patch.yml` | 2 |
| bundle dsh-better-sidebar | `node_modules/dsh-better-sidebar/cordis.patch.yml` | 1 |
| bundle dsh-ops | `node_modules/dsh-ops/cordis.patch.yml` | 1 |
| bundle @goodandready/dsh-context-lens | `node_modules/@goodandready/dsh-context-lens/cordis.patch.yml` | 1 |
| bundle dsh-live-compact | `node_modules/dsh-live-compact/cordis.patch.yml` | 1 |
| bundle dsh-intake-gate | `node_modules/dsh-intake-gate/cordis.patch.yml` | 1 |
| bundle dsh-connect-minimaxcode | `node_modules/dsh-connect-minimaxcode/cordis.patch.yml` | 1 |
| bundle dsh-before-code | `node_modules/dsh-before-code/cordis.patch.yml` | 1 |
| bundle dsh-native-team-shell | `node_modules/dsh-native-team-shell/cordis.patch.yml` | 1 |
| bundle dsh-mnemon | `node_modules/dsh-mnemon/cordis.patch.yml` | 11 |
| bundle dsh-connect-workbuddy | `node_modules/dsh-connect-workbuddy/cordis.patch.yml` | 1 |
| bundle dsh-tool-visibility | `node_modules/dsh-tool-visibility/cordis.patch.yml` | 1 |
| bundle dsh-goal-contract | `node_modules/dsh-goal-contract/cordis.patch.yml` | 1 |
| profile | `cordis.patch.yml` | 36 |

| 判定 | 包数 |
| --- | --- |
| **启用**（被某层声明且没被 disabled） | 33 |
| **明确 disabled**（条目写了 `disabled: true`） | 5 |
| **没接进树**（装了，但没有任何一层声明它） | 281 |

### 1.5.1 启用的包（完整清单，33 个）

| 包名 | 版本 | 判定依据 | 扫到几个工具 |
| --- | --- | --- | --- |
| `@deepseek-ai/dsh-computer-use` | 0.2.2-rc.5 | 条目 computer-use-registry 在 profile 启用 | 0 |
| `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native` | 0.2.2-rc.5 | 条目 computer-use-cua-driver-native 在 profile 启用 | 0 |
| `@goodandready/dsh-context-lens` | 0.1.36 | 插件 dsh-context-lens 在 bundle @goodandready/dsh-context-lens 启用 | 2 |
| `@michengai/dsh-archive-manager` | 1.3.0 | 插件 ui-workspace-archive-manager 在 profile 启用 | 1 |
| `dsh-agent-teams` | 0.1.1 | 插件 agent-teams 在 profile 启用 | 16 |
| `dsh-autorestart` | 1.1.1 | 插件 dsh-autorestart 在 profile 启用 | 8 |
| `dsh-before-code` | 0.1.3 | 插件 dsh-before-code 在 profile 启用 | 5 |
| `dsh-better-sidebar` | 0.32.1 | 插件 better-sidebar 在 bundle dsh-better-sidebar 启用 | 1 |
| `dsh-codekg` | 1.10.3 | 插件 dsh-codekg 在 bundle dsh-codekg 启用 | 14 |
| `dsh-connect-minimaxcode` | 0.7.2 | 插件 llm-minimaxcode 在 bundle dsh-connect-minimaxcode 启用 | 0 |
| `dsh-connect-workbuddy` | 5.34.1 | 插件 dsh-connect-workbuddy 在 profile 启用 | 3 |
| `dsh-cost-meter` | 1.9.22 | 插件 cost-meter 在 bundle dsh-cost-meter 启用 | 0 |
| `dsh-cua-driver-indicator` | 0.8.0 | 插件 cua-driver-indicator 在 profile 启用 | 4 |
| `dsh-tool-visibility` | 0.1.0 | 插件 dsh-tool-visibility 在 profile 启用 | 4 |
| `dsh-github-guard` | 0.4.0 | 插件 github-guard 在 bundle dsh-github-guard 启用 | 0 |
| `dsh-goal-contract` | 0.2.14 | 插件 dsh-goal-contract 在 bundle dsh-goal-contract 启用 | 13 |
| `dsh-intake-gate` | 0.14.4 | 插件 intake-gate 在 bundle dsh-intake-gate 启用 | 9 |
| `dsh-live-compact` | 1.1.14 | 插件 compaction-spine 在 bundle dsh-live-compact 启用 | 0 |
| `dsh-mnemon` | 0.5.56 | 插件 mnemon 在 profile 启用 | 19 |
| `dsh-mnemon-source-documents` | 0.6.7 | 插件 mnemon-source-documents 在 bundle dsh-mnemon 启用 | 0 |
| `dsh-mnemon-source-memory-spaces` | 0.5.36 | 插件 mnemon-source-memory-spaces 在 bundle dsh-mnemon 启用 | 0 |
| `dsh-mnemon-source-runtime` | 0.5.27 | 插件 mnemon-source-runtime 在 bundle dsh-mnemon 启用 | 0 |
| `dsh-mnemon-source-skills` | 0.5.20 | 插件 mnemon-source-skills 在 bundle dsh-mnemon 启用 | 0 |
| `dsh-mnemon-strategy-auto-capture` | 0.5.7 | 插件 mnemon-strategy-auto-capture 在 profile 启用 | 0 |
| `dsh-mnemon-strategy-default-three-tier` | 0.5.17 | 插件 mnemon-strategy-default-three-tier 在 bundle dsh-mnemon 启用 | 0 |
| `dsh-native-team-shell` | 0.1.0 | 插件 native-team-shell 在 bundle dsh-native-team-shell 启用 | 5 |
| `dsh-ops` | 0.5.5 | 插件 dsh-ops 在 bundle dsh-ops 启用 | 0 |
| `dsh-plugin-feishu-im` | 1.16.0 | 插件 feishu-im 在 bundle dsh-plugin-feishu-im 启用 | 2 |
| `dsh-quality-gate` | 0.1.0 | 插件 dsh-quality-gate 在 bundle dsh-quality-gate 启用 | 0 |
| `dsh-secret-vault` | 0.5.3 | 插件 dsh-secret-vault 在 profile 启用 | 8 |
| `dsh-web-fetch-fallback` | 0.1.0 | 插件 web-fetch-fallback 在 bundle dsh-web-fetch-fallback 启用 | 0 |
| `dsh-wsl-workspace` | 0.7.8-dsh.1 | 插件 wsl-workspace 在 bundle dsh-wsl-workspace 启用 | 2 |
| `dshmarket` | 1.71.1 | 插件 dsh-market 在 bundle dshmarket 启用 | 1 |

### 1.5.2 明确写了 `disabled: true` 的包（5 个）

| 包名 | 版本 | 判定依据 |
| --- | --- | --- |
| `cc-safety-net` | 2.7.7 | 条目 cc-safety-net 在 profile 被 disabled |
| `dsh-dispatch-guard` | 0.9.0 | 插件 dispatch-guard 在 profile 被 disabled |
| `dsh-mnemon-strategy-general` | 0.5.5 | 插件 mnemon-strategy-general 在 bundle dsh-mnemon 被 disabled |
| `dsh-mnemon-strategy-light-context` | 0.5.8 | 插件 mnemon-strategy-light-context 在 bundle dsh-mnemon 被 disabled |
| `dsh-mnemon-strategy-scoped` | 0.5.7 | 插件 mnemon-strategy-scoped 在 bundle dsh-mnemon 被 disabled |

「有工具的包」按启用状态拆开：

| 状态 | 包数 |
| --- | --- |
| 启用 | 18 |
| 关掉（disabled 或没接进树） | 6 |

**关掉的、但自己注册了工具的包**（这些的工具不进映射）：

| 包名 | 版本 | 判定 | 理由 | 它注册的工具（宿主在跑，但不进映射） |
| --- | --- | --- | --- | --- |
| `@modelcontextprotocol/client` | 2.2.0 | **没接进树**（装了但没有任何一层声明它） | 装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明） | `deploy` `greet` |
| `@studyzy/dsh-lazy-tools` | 0.0.1 | **没接进树**（装了但没有任何一层声明它） | 配置里声明的插件 id 是 dsh-lazy-tools（dsh-lazy-tools，本机没装这个包），而 @studyzy/dsh-lazy-tools 自己提供的插件 id 没人声明 —— 两者对不上，等同没接上 | `defer_execute_tool` `tool_search` |
| `argparse` | 2.0.1 | **没接进树**（装了但没有任何一层声明它） | 装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明） | `action` `type` |
| `dsh-evidence-chain` | 0.1.0 | **没接进树**（装了但没有任何一层声明它） | 装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明） | `ec` `evidence_brief` `evidence_claim` `evidence_close` `evidence_conclude` `evidence_dismiss` `evidence_hypothesis` `evidence_impact` `evidence_locate` `evidence_next` `evidence_note` `evidence_prioritize` `evidence_round` `evidence_search` `evidence_status` `evidence_suspend` |
| `dsh-plugin-orchestrator` | 0.1.4 | **没接进树**（装了但没有任何一层声明它） | 装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明） | `orchestrator_override` `orchestrator_status` |
| `dsh-release-board` | 0.1.0 | **没接进树**（装了但没有任何一层声明它） | 装了，但没有任何一层 patch 声明它（不在 bundles，也没被 profile patch 声明） | `release_board` |

## 1. 能确认的归属（扫到 + 宿主在跑 + **插件启用**）

共 14 个包、107 个工具名三关全过。

（本表为 1.1.1 版扫描快照；`continuum_restart` 已于 2026-12-06 并入 `continuum_apply`）

| 包名 | 版本 | 工具 | 归属依据 | 插件状态 |
| --- | --- | --- | --- | --- |
| `@goodandready/dsh-context-lens` | 0.1.36 | `context_lens_code` `context_lens_log` | register-call/schema-shape | **启用** |
| `dsh-agent-teams` | 0.1.1 | `agent_teams_add_member`（较早） `agent_teams_amend_task`（较早） `agent_teams_approve`（较早） `agent_teams_claim_task`（较早） `agent_teams_create`（较早） `agent_teams_create_task`（较早） `agent_teams_delete`（较早） `agent_teams_edit_plan`（较早） `agent_teams_pause_member`（较早） `agent_teams_reassign_task`（较早） `agent_teams_remove_member`（较早） `agent_teams_resume`（较早） `agent_teams_resume_member`（较早） `agent_teams_send_message`（较早） `agent_teams_update_task`（较早） `spec_record`（较早） | register-call/schema-shape | **启用** |
| `dsh-autorestart` | 1.1.1 | `continuum_abort_agent` `continuum_cancel_restart` `continuum_handoff` `continuum_park_goal` `continuum_recover_now` `continuum_apply` `continuum_status` `continuum_supervisor` | schema-shape | **启用** |
| `dsh-before-code` | 0.1.3 | `debug_history` `debug_hypothesis` `debug_result` `debug_start` | schema-shape | **启用** |
| `dsh-codekg` | 1.10.3 | `codekg_build` `codekg_cochange` `codekg_diff` `codekg_diffcov` `codekg_doc` `codekg_explain` `codekg_impact` `codekg_query` `codekg_rebuild` `codekg_related_tests` `codekg_snapshot` `codekg_status` `codekg_testmap` `codekg_workflow` | register-call/schema-shape | **启用** |
| `dsh-cua-driver-indicator` | 0.8.0 | `computer_control_goal` `cua_snap_click_named` `cua_snap_sequence` `cua_snap_wait_for` | register-call/schema-shape | **启用** |
| `dsh-tool-visibility` | 0.1.0 | `tool_visibility_invoke` `tool_visibility_list` `tool_visibility_status` | schema-shape | **启用** |
| `dsh-goal-contract` | 0.2.14 | `goal_accept` `goal_amend` `goal_claim` `goal_complete` `goal_contract` `goal_declare` `goal_history` `goal_item` `goal_lifecycle` `goal_owe` `goal_query` `goal_route` `goal_todo` | schema-shape | **启用** |
| `dsh-intake-gate` | 0.14.4 | `intake_ask` `intake_card` `intake_cards` `intake_confirm` `intake_dims` `intake_elicit` `intake_purity` `intake_receipt` `intake_verify` | register-call | **启用** |
| `dsh-mnemon` | 0.5.56 | `mnemon_document_create` `mnemon_document_manage` `mnemon_document_search` `mnemon_forget` `mnemon_link` `mnemon_memory_bodies` `mnemon_memory_body_create` `mnemon_memory_body_merge` `mnemon_memory_body_update` `mnemon_recall` `mnemon_related` `mnemon_remember` `mnemon_runtime_memory` `mnemon_status` `mnemon_subagent_result` `mnemon_view_action` `mnemon_view_route` | register-call | **启用** |
| `dsh-native-team-shell` | 0.1.0 | `native_team_brief` `native_team_dispatch` `native_team_ping` `native_team_resolve` `native_team_roles` | register-call/schema-shape | **启用** |
| `dsh-plugin-feishu-im` | 1.16.0 | `feishu_permission` `feishu_sessions` | register-call/schema-shape | **启用** |
| `dsh-secret-vault` | 0.5.3 | `vault_apply` `vault_approve` `vault_audit_tail` `vault_await` `vault_delete` `vault_list` `vault_run` `vault_suggest` | schema-shape | **启用** |
| `dsh-wsl-workspace` | 0.7.8-dsh.1 | `glob`（较早） `grep`（较早） | schema-shape | **启用** |

## 2. 扫到但宿主没在跑

**为什么不算数**：这些名字在源码里有注册点，但宿主当前的工具表里没有它们。可能是：

- 该工具**按条件注册**（只在特定 agent / 特定配置下才注册），当前这条会话没触发；
- 该工具**已被宿主下线**，但包里代码还留着；
- 该工具属于**另一个 profile / 另一个宿主实例**，当前桌面版没加载；
- 扫到的是**同名但不是工具**的字符串（提取规则的误报）——这一类要人工再看一眼。

共 11 个包、17 个工具名。

| 包名 | 版本 | 扫到但宿主没在跑的工具 | 提取依据 | 插件状态 |
| --- | --- | --- | --- | --- |
| `@michengai/dsh-archive-manager` | 1.3.0 | `main` | register-call | **启用** |
| `@modelcontextprotocol/client` | 2.2.0 | `deploy` `greet` | register-call | **没接进树**（装了但没有任何一层声明它） |
| `argparse` | 2.0.1 | `action` `type` | register-call | **没接进树**（装了但没有任何一层声明它） |
| `dsh-before-code` | 0.1.3 | `debug` | register-call | **启用** |
| `dsh-better-sidebar` | 0.32.1 | `sidebar_open` | register-call/schema-shape | **启用** |
| `dsh-connect-workbuddy` | 5.34.1 | `codebuddy` `codebuddy_ask` `main` | register-call/schema-shape | **启用** |
| `dsh-tool-visibility` | 0.1.0 | `xxx` | register-call | **启用** |
| `dsh-evidence-chain` | 0.1.0 | `ec` | register-call | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon` | 0.5.56 | `main` `mnemon` | register-call | **启用** |
| `dsh-plugin-orchestrator` | 0.1.4 | `orchestrator_override` `orchestrator_status` | register-call/schema-shape | **没接进树**（装了但没有任何一层声明它） |
| `dshmarket` | 1.71.1 | `main` | register-call | **启用** |

### 2.1 只在测试 / 脚本 / 示例里扫到的名字（**不算归属，多半是夹具**）

这些名字在包的 `tests/` `scripts/` `examples/` 等目录里出现过（常见于测试夹具、自检脚本里手写的工具 schema），但**生产代码里没有**。所以它们**不能**用来认归属。

共 4 个包、12 个名字。

| 包名 | 只在夹具里出现的名字 | 宿主工具表里有吗 |
| --- | --- | --- |
| `@studyzy/dsh-lazy-tools` | `glob` `office_docx` `read` | 部分有 |
| `dsh-agent-teams` | `lab_forbidden` `lab_step` `main` `write` | 部分有 |
| `dsh-tool-visibility` | `cold_tool` `hot` `ops_bash` | 部分有 |
| `dsh-plugin-orchestrator` | `bash` `read` | 部分有 |

## 3. 没有工具的包

### 3.1 确认没有工具（232 个）

**判定依据**：包内 `package.json` 能解析出入口文件，入口文件**读到了**，且整包**生产代码**（不含 `tests/` `scripts/` `examples/` 等目录）里**一次都没出现**工具注册形态（`tools.register` / `registerTool` / 工具 schema 对象字面量）。

| 包名 | 版本 | 入口文件 | 读了几个源码文件 | 插件状态 |
| --- | --- | --- | --- | --- |
| `@antfu/install-pkg` | 2.1.0 | `dist/index.mjs` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@braintree/sanitize-url` | 7.1.2 | `dist/index.js` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/autocomplete` | 6.20.4 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/commands` | 6.11.1 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-cpp` | 6.0.3 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-css` | 6.3.1 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-go` | 6.0.1 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-html` | 6.4.12 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-java` | 6.0.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-javascript` | 6.2.5 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-json` | 6.0.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-markdown` | 6.5.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-php` | 6.0.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-python` | 6.2.1 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-rust` | 6.0.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-sql` | 6.10.0 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-vue` | 0.1.3 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-xml` | 6.1.0 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lang-yaml` | 6.1.3 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/language` | 6.13.1 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/lint` | 6.9.8 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/search` | 6.7.2 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/state` | 6.7.6 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/streamparser` | 6.0.0 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/view` | 6.43.15 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@deepseek-ai/cosmokit` | 1.9.0 | `lib/index.js` | 15 | **没接进树**（装了但没有任何一层声明它） |
| `@deepseek-ai/dsh-computer-use` | 0.2.2-rc.5 | `lib/index.js` `lib/types/brand.js` | 7 | **启用** |
| `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native` | 0.2.2-rc.5 | `lib/index.js` | 3 | **启用** |
| `@deepseek-ai/dsh-mcp-client` | 0.2.2-rc.5 | `lib/index.js` `lib/types/types.js` | 40 | **没接进树**（装了但没有任何一层声明它） |
| `@deepseek-ai/dsh-util-values` | 0.2.2-rc.5 | `lib/index.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `@deepseek-ai/schemastery` | 3.19.0 | `lib/index.mjs` `lib/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@formkit/auto-animate` | 0.10.2 | `index.mjs` `vue/index.mjs` `preact/index.mjs` `react/index.mjs` `solid/index.mjs` `angular/index.mjs` `nuxt/module.mjs` | 21 | **没接进树**（装了但没有任何一层声明它） |
| `@iconify/types` | 2.0.0 | `types.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@iconify/utils` | 3.1.7 | `lib/index.js` `lib/colors/index.js` `lib/colors/keywords.js` `lib/colors/types.js` `lib/css/common.js` `lib/css/format.js` `lib/css/icon.js` `lib/css/icons.js` `lib/css/types.js` `lib/customisations/bool.js` `lib/customisations/defaults.js` `lib/customisations/flip.js` `lib/customisations/merge.js` `lib/customisations/rotate.js` `lib/emoji/regex/base.js` `lib/emoji/regex/create.js` `lib/emoji/regex/numbers.js` `lib/emoji/regex/similar.js` `lib/emoji/regex/tree.js` `lib/emoji/replace/find.js` `lib/emoji/replace/replace.js` `lib/emoji/test/components.js` `lib/emoji/test/missing.js` `lib/emoji/test/name.js` `lib/emoji/test/parse.js` `lib/emoji/test/tree.js` `lib/emoji/test/similar.js` `lib/emoji/test/variations.js` `lib/emoji/cleanup.js` `lib/emoji/convert.js` `lib/emoji/data.js` `lib/emoji/format.js` `lib/emoji/parse.js` `lib/icon-set/convert-info.js` `lib/icon-set/expand.js` `lib/icon-set/get-icon.js` `lib/icon-set/get-icons.js` `lib/icon-set/minify.js` `lib/icon-set/parse.js` `lib/icon-set/tree.js` `lib/icon-set/validate.js` `lib/icon-set/validate-basic.js` `lib/icon/defaults.js` `lib/icon/merge.js` `lib/icon/name.js` `lib/icon/square.js` `lib/icon/transformations.js` `lib/loader/custom.js` `lib/loader/external-pkg.js` `lib/loader/fs.js` `lib/loader/hmr-utils.js` `lib/loader/install-pkg.js` `lib/loader/loader.js` `lib/loader/modern.js` `lib/loader/node-loader.js` `lib/loader/node-loaders.js` `lib/loader/types.js` `lib/loader/utils.js` `lib/loader/warn.js` `lib/misc/strings.js` `lib/misc/title.js` `lib/misc/licenses.js` `lib/misc/objects.js` `lib/svg/build.js` `lib/svg/defs.js` `lib/svg/encode-svg-for-css.js` `lib/svg/html.js` `lib/svg/id.js` `lib/svg/inner-html.js` `lib/svg/parse.js` `lib/svg/pretty.js` `lib/svg/size.js` `lib/svg/trim.js` `lib/svg/url.js` `lib/svg/viewbox.js` | 138 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/common` | 1.5.5 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/cpp` | 1.1.6 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/css` | 1.3.9 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/go` | 1.0.1 | `dist/index.js` `dist/index.cjs` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/highlight` | 1.2.5 | `dist/index.js` `dist/index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/html` | 1.3.13 | `dist/index.js` `dist/index.cjs` | 11 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/java` | 1.1.5 | `dist/index.js` `dist/index.cjs` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/javascript` | 1.5.6 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/json` | 1.0.3 | `dist/index.js` `dist/index.cjs` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/lr` | 1.4.12 | `dist/index.js` `dist/index.cjs` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/markdown` | 1.8.1 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/php` | 1.0.6 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/python` | 1.1.19 | `dist/index.js` `dist/index.cjs` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/rust` | 1.0.3 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/xml` | 1.0.6 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@lezer/yaml` | 1.0.4 | `dist/index.js` `dist/index.cjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `@marijn/find-cluster-break` | 1.0.4 | `src/index.js` `dist/index.cjs` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `@mermaid-js/parser` | 1.2.1 | `dist/mermaid-parser.core.mjs` | 97 | **没接进树**（装了但没有任何一层声明它） |
| `@modelcontextprotocol/core` | 2.2.0 | `dist/index.mjs` `dist/internal.mjs` `dist/index.cjs` | 12 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/aspromise` | 1.1.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/base64` | 1.1.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/codegen` | 2.0.5 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/eventemitter` | 1.1.1 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/fetch` | 1.1.1 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/float` | 1.0.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/path` | 1.1.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/pool` | 1.1.0 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@protobufjs/utf8` | 1.1.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `@standard-schema/spec` | 1.1.0 | `dist/index.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@trycua/cua-driver` | 0.28.0 | `dist/index.js` `dist/embedded.js` `dist/electron.js` `dist/fleet.js` | 20 | **没接进树**（装了但没有任何一层声明它） |
| `@ubjs/core` | 0.31.0-3 | `dist/esm/index.js` `dist/cjs/index.js` | 75 | **没接进树**（装了但没有任何一层声明它） |
| `@ubjs/node` | 0.31.0-3 | `lib.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `@upsetjs/venn.js` | 2.0.0 | `build/venn.esm.js` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `@xterm/addon-fit` | 0.11.0 | `lib/addon-fit.js` `lib/addon-fit.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `@xterm/xterm` | 6.0.0 | `lib/xterm.js` `lib/xterm.mjs` | 155 | **没接进树**（装了但没有任何一层声明它） |
| `acorn` | 8.15.0 | `dist/acorn.js` `dist/acorn.mjs` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `agent-base` | 6.0.2 | `dist/src/index.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `asynckit` | 0.4.0 | `index.js` | 17 | **没接进树**（装了但没有任何一层声明它） |
| `axios` | 1.21.0 | `dist/node/axios.cjs` `lib/adapters/http.js` `lib/adapters/xhr.js` `lib/core/settle.js` `lib/core/buildFullPath.js` `lib/helpers/isAbsoluteURL.js` `lib/helpers/buildURL.js` `lib/helpers/combineURLs.js` `lib/utils.js` `dist/browser/axios.cjs` `index.js` | 81 | **没接进树**（装了但没有任何一层声明它） |
| `call-bind-apply-helpers` | 1.0.2 | `index.js` `actualApply.js` `applyBind.js` `functionApply.js` `functionCall.js` `reflectApply.js` | 12 | **没接进树**（装了但没有任何一层声明它） |
| `call-bound` | 1.0.4 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `cc-safety-net` | 2.7.7 | `dist/index.js` `dist/api.js` | 17 | **关掉**（patch 层 disabled） |
| `cliui` | 6.0.0 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `clsx` | 2.1.1 | `dist/clsx.mjs` `dist/lite.mjs` `dist/clsx.js` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `color-name` | 1.1.4 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `combined-stream` | 1.0.8 | `lib/combined_stream.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `commander` | 7.2.0 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `cose-base` | 1.0.3 | `cose-base.js` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `crelt` | 1.0.7 | `index.js` `dist/index.cjs` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `cross-spawn` | 7.0.6 | `index.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `cytoscape` | 3.35.0 | `dist/cytoscape.esm.mjs` `dist/cytoscape.esm.min.mjs` `dist/cytoscape.cjs.js` `dist/cytoscape.umd.js` `dist/cytoscape.min.js` | 177 | **没接进树**（装了但没有任何一层声明它） |
| `cytoscape-cose-bilkent` | 4.1.0 | `cytoscape-cose-bilkent.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `cytoscape-fcose` | 2.2.0 | `cytoscape-fcose.js` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `d3` | 7.9.2 | `dist/d3.min.js` `dist/d3.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-array` | 3.2.5 | `dist/d3-array.min.js` `dist/d3-array.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-axis` | 3.0.1 | `dist/d3-axis.min.js` `dist/d3-axis.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-brush` | 3.0.1 | `dist/d3-brush.min.js` `dist/d3-brush.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-chord` | 3.0.2 | `dist/d3-chord.min.js` `dist/d3-chord.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-color` | 3.1.1 | `dist/d3-color.min.js` `dist/d3-color.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-contour` | 4.0.3 | `dist/d3-contour.min.js` `dist/d3-contour.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-delaunay` | 6.0.6 | `dist/d3-delaunay.min.js` `dist/d3-delaunay.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-dispatch` | 3.0.2 | `dist/d3-dispatch.min.js` `dist/d3-dispatch.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-drag` | 3.0.1 | `dist/d3-drag.min.js` `dist/d3-drag.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-dsv` | 3.0.2 | `dist/d3-dsv.min.js` `dist/d3-dsv.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-ease` | 3.0.2 | `dist/d3-ease.min.js` `dist/d3-ease.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-fetch` | 3.0.2 | `dist/d3-fetch.min.js` `dist/d3-fetch.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-force` | 3.0.1 | `dist/d3-force.min.js` `dist/d3-force.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-format` | 3.1.3 | `dist/d3-format.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-geo` | 3.1.2 | `dist/d3-geo.min.js` `dist/d3-geo.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-hierarchy` | 3.1.3 | `dist/d3-hierarchy.min.js` `dist/d3-hierarchy.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-interpolate` | 3.0.2 | `dist/d3-interpolate.min.js` `dist/d3-interpolate.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-path` | 3.1.1 | `dist/d3-path.min.js` `dist/d3-path.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-polygon` | 3.0.2 | `dist/d3-polygon.min.js` `dist/d3-polygon.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-quadtree` | 3.0.2 | `dist/d3-quadtree.min.js` `dist/d3-quadtree.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-random` | 3.0.2 | `dist/d3-random.min.js` `dist/d3-random.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-sankey` | 0.12.3 | `dist/d3-sankey.js` `src/index.js` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `d3-scale` | 4.0.3 | `dist/d3-scale.min.js` `dist/d3-scale.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-scale-chromatic` | 3.1.1 | `dist/d3-scale-chromatic.min.js` `dist/d3-scale-chromatic.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-selection` | 3.0.1 | `dist/d3-selection.min.js` `dist/d3-selection.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-shape` | 3.2.1 | `dist/d3-shape.min.js` `dist/d3-shape.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-time` | 3.1.1 | `dist/d3-time.min.js` `dist/d3-time.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-time-format` | 4.1.1 | `dist/d3-time-format.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-timer` | 3.0.2 | `dist/d3-timer.min.js` `dist/d3-timer.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-transition` | 3.0.2 | `dist/d3-transition.min.js` `dist/d3-transition.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `d3-zoom` | 3.0.1 | `dist/d3-zoom.min.js` `dist/d3-zoom.mjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `dagre-d3-es` | 7.0.14 | `src/index.js` | 134 | **没接进树**（装了但没有任何一层声明它） |
| `dayjs` | 1.11.23 | `dayjs.min.js` | 445 | **没接进树**（装了但没有任何一层声明它） |
| `debug` | 4.4.3 | `src/index.js` `src/browser.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `delaunator` | 5.1.0 | `index.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `delayed-stream` | 1.0.0 | `lib/delayed_stream.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `dijkstrajs` | 1.0.3 | `dijkstra.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `dompurify` | 3.4.18 | `dist/purify.es.mjs` `dist/purify.min.js` `dist/purify.js` `dist/purify.cjs.js` | 14 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-connect-minimaxcode` | 0.7.2 | `lib/index.js` `lib/client.js` | 3 | **启用** |
| `dsh-cost-meter` | 1.9.22 | `lib/bootstrap.js` `lib/client.js` `lib/typert.host.js` | 88 | **启用** |
| `dsh-dispatch-guard` | 0.9.0 | `index.js` | 3 | **关掉**（patch 层 disabled） |
| `dsh-github-guard` | 0.4.0 | `index.js` `client.js` | 2 | **启用** |
| `dsh-live-compact` | 1.1.14 | `shell.js` `client.js` `index.js` `gate.js` `shadow-search.js` | 13 | **启用** |
| `dsh-mnemon-provider-byterover` | 0.5.9 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-hindsight` | 0.5.8 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-holographic` | 0.5.9 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-honcho` | 0.5.6 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-mem0` | 0.5.6 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-mnemon-native` | 0.5.12 | `lib/index.js` `lib/descriptor.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-openviking` | 0.5.12 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-retaindb` | 0.5.8 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-provider-supermemory` | 0.5.7 | `lib/index.js` `lib/descriptor.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-mnemon-source-documents` | 0.6.7 | `lib/index.js` `lib/client.js` `lib/contracts.js` | 11 | **启用** |
| `dsh-mnemon-source-memory-spaces` | 0.5.36 | `lib/index.js` `lib/provider-sdk.js` `lib/testing.js` `lib/client.js` `lib/contracts.js` `lib/native-cli.js` `lib/space-identity.js` | 39 | **启用** |
| `dsh-mnemon-source-runtime` | 0.5.27 | `lib/index.js` `lib/client.js` `lib/contracts.js` | 13 | **启用** |
| `dsh-mnemon-source-skills` | 0.5.20 | `lib/index.js` `lib/client.js` `lib/contracts.js` | 26 | **启用** |
| `dsh-mnemon-strategy-auto-capture` | 0.5.7 | `lib/index.js` | 2 | **启用** |
| `dsh-mnemon-strategy-default-three-tier` | 0.5.17 | `lib/index.js` `lib/extension-sdk.js` | 4 | **启用** |
| `dsh-mnemon-strategy-general` | 0.5.5 | `lib/index.js` | 2 | **关掉**（patch 层 disabled） |
| `dsh-mnemon-strategy-light-context` | 0.5.8 | `lib/index.js` | 2 | **关掉**（patch 层 disabled） |
| `dsh-mnemon-strategy-scoped` | 0.5.7 | `lib/index.js` | 2 | **关掉**（patch 层 disabled） |
| `dsh-ops` | 0.5.5 | `lib/index.js` `lib/prompt-injection/index.js` `lib/policy.js` `lib/components/shell/index.js` `lib/components/file/index.js` `lib/components/background/index.js` `lib/components/ptc/index.js` `lib/components/panel/index.js` `lib/components/tui/index.js` `lib/components/discovery/index.js` `lib/components/download-guard/index.js` `lib/components/hide-official/index.js` `lib/components/mode-minimal/index.js` `lib/components/mode-standard/index.js` `lib/components/mode-ptc/index.js` `lib/components/mode-ops-ptc/index.js` `lib/components/mode-cordis/index.js` `lib/integration/index.js` `lib/adapter/dsh/host.js` `lib/client.js` | 525 | **启用** |
| `dsh-quality-gate` | 0.1.0 | `index.js` `scan/security_scan.mjs` | 6 | **启用** |
| `dsh-skill-market` | 1.0.1 | `src/index.js` `src/client.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `dsh-web-fetch-fallback` | 0.1.0 | `index.js` `client.js` | 8 | **启用** |
| `dunder-proto` | 1.0.1 | `get.js` `set.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `emoji-regex` | 8.0.0 | `index.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `es-define-property` | 1.0.1 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `es-errors` | 1.3.0 | `index.js` `eval.js` `range.js` `ref.js` `syntax.js` `type.js` `uri.js` | 14 | **没接进树**（装了但没有任何一层声明它） |
| `es-object-atoms` | 1.1.2 | `index.js` `RequireObjectCoercible.js` `isObject.js` `ToObject.js` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `es-set-tostringtag` | 2.1.0 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `es-toolkit` | 1.53.2 | `dist/index.mjs` `dist/array/index.mjs` `dist/bigint/index.mjs` `dist/compat/index.mjs` `dist/server/index.mjs` `dist/error/index.mjs` `dist/fp/index.mjs` `dist/fp/iterator/index.mjs` `dist/function/index.mjs` `dist/iterator/index.mjs` `dist/map/index.mjs` `dist/math/index.mjs` `dist/object/index.mjs` `dist/predicate/index.mjs` `dist/promise/index.mjs` `dist/query-string/index.mjs` `dist/set/index.mjs` `dist/string/index.mjs` `dist/util/index.mjs` `dist/util/hash/browser.mjs` `dist/index.js` | 800 | **没接进树**（装了但没有任何一层声明它） |
| `eventsource` | 3.0.7 | `dist/index.js` `dist/index.cjs` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `eventsource-parser` | 3.1.1 | `dist/index.js` `dist/stream.js` `dist/index.cjs` | 14 | **没接进树**（装了但没有任何一层声明它） |
| `fastdom` | 1.0.12 | `fastdom.js` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `fflate` | 0.8.3 | `esm/browser.js` `esm/index.mjs` `lib/index.cjs` | 13 | **没接进树**（装了但没有任何一层声明它） |
| `follow-redirects` | 1.16.2 | `index.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `form-data` | 4.0.6 | `lib/form_data.js` `lib/browser.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `function-bind` | 1.1.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `get-caller-file` | 2.0.5 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `get-intrinsic` | 1.3.0 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `get-proto` | 1.0.1 | `index.js` `Reflect.getPrototypeOf.js` `Object.getPrototypeOf.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `gopd` | 1.2.0 | `index.js` `gOPD.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `hachure-fill` | 0.5.2 | `bin/hachure.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `has-symbols` | 1.1.0 | `index.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `has-tostringtag` | 1.0.2 | `index.js` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `hasown` | 2.0.4 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `https-proxy-agent` | 5.0.1 | `dist/index.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `iconv-lite` | 0.6.3 | `lib/index.js` | 14 | **没接进树**（装了但没有任何一层声明它） |
| `import-meta-resolve` | 4.2.0 | `index.js` | 12 | **没接进树**（装了但没有任何一层声明它） |
| `internmap` | 2.0.3 | `dist/internmap.min.js` `src/index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `isexe` | 2.0.0 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `jose` | 6.2.17 | `dist/webapi/index.js` `dist/webapi/key/import.js` `dist/webapi/key/export.js` `dist/webapi/key/generate_key_pair.js` `dist/webapi/key/generate_secret.js` `dist/webapi/util/decode_jwt.js` `dist/webapi/util/decode_protected_header.js` `dist/webapi/util/errors.js` `dist/webapi/util/base64url.js` | 77 | **没接进树**（装了但没有任何一层声明它） |
| `js-yaml` | 4.3.2 | `dist/js-yaml.mjs` | 29 | **没接进树**（装了但没有任何一层声明它） |
| `katex` | 0.16.47 | `dist/katex.mjs` `dist/contrib/auto-render.mjs` `dist/contrib/mhchem.mjs` `dist/contrib/copy-tex.mjs` `dist/contrib/mathtex-script-type.mjs` `dist/contrib/render-a11y-string.mjs` `dist/katex.js` | 119 | **没接进树**（装了但没有任何一层声明它） |
| `khroma` | 2.1.0 | `dist/index.js` | 151 | **没接进树**（装了但没有任何一层声明它） |
| `layout-base` | 1.0.2 | `layout-base.js` | 30 | **没接进树**（装了但没有任何一层声明它） |
| `lodash-es` | 4.18.1 | `lodash.js` | 644 | **没接进树**（装了但没有任何一层声明它） |
| `long` | 5.3.2 | `index.js` `umd/index.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `marked` | 16.4.2 | `lib/marked.esm.js` `bin/marked.js` `lib/marked.umd.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `math-intrinsics` | 1.1.0 | `abs.js` `floor.js` `isFinite.js` `isInteger.js` `isNaN.js` `isNegativeZero.js` `max.js` `min.js` `mod.js` `pow.js` `sign.js` `round.js` `constants/maxArrayLength.js` `constants/maxSafeInteger.js` `constants/maxValue.js` | 30 | **没接进树**（装了但没有任何一层声明它） |
| `mermaid` | 11.17.2 | `dist/mermaid.core.mjs` | 646 | **没接进树**（装了但没有任何一层声明它） |
| `ms` | 2.1.3 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `object-inspect` | 1.13.4 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `package-manager-detector` | 1.9.0 | `dist/index.mjs` `dist/commands.mjs` `dist/detect.mjs` `dist/constants.mjs` | 9 | **没接进树**（装了但没有任何一层声明它） |
| `path-data-parser` | 0.1.0 | `lib/index.js` | 12 | **没接进树**（装了但没有任何一层声明它） |
| `pkce-challenge` | 5.0.1 | `dist/index.node.js` `dist/index.browser.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `pngjs` | 5.0.0 | `lib/png.js` | 23 | **没接进树**（装了但没有任何一层声明它） |
| `points-on-curve` | 0.2.0 | `lib/index.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `points-on-path` | 0.2.1 | `lib/index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `protobufjs` | 7.6.6 | `index.js` | 51 | **没接进树**（装了但没有任何一层声明它） |
| `proxy-from-env` | 2.1.0 | `index.js` `index.cjs` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `qrcode` | 1.5.4 | `lib/index.js` | 37 | **没接进树**（装了但没有任何一层声明它） |
| `qs` | 6.17.1 | `lib/index.js` | 7 | **没接进树**（装了但没有任何一层声明它） |
| `react-icons` | 5.7.0 | `index.mjs` `lib/index.mjs` `ci/index.mjs` `fa/index.mjs` `fa6/index.mjs` `io/index.mjs` `io5/index.mjs` `md/index.mjs` `ti/index.mjs` `go/index.mjs` `fi/index.mjs` `lu/index.mjs` `gi/index.mjs` `wi/index.mjs` `di/index.mjs` `ai/index.mjs` `bs/index.mjs` `ri/index.mjs` `fc/index.mjs` `gr/index.mjs` `hi/index.mjs` `hi2/index.mjs` `si/index.mjs` `sl/index.mjs` `im/index.mjs` `bi/index.mjs` `cg/index.mjs` `vsc/index.mjs` `tb/index.mjs` `tfi/index.mjs` `rx/index.mjs` `pi/index.mjs` `lia/index.mjs` `lib/index.js` | 102 | **没接进树**（装了但没有任何一层声明它） |
| `require-directory` | 2.1.1 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `require-main-filename` | 2.0.0 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `robust-predicates` | 3.0.3 | `index.js` | 17 | **没接进树**（装了但没有任何一层声明它） |
| `roughjs` | 4.6.6 | `bundled/rough.cjs.js` `bundled/rough.esm.js` | 20 | **没接进树**（装了但没有任何一层声明它） |
| `rw` | 1.3.3 | `index.js` | 8 | **没接进树**（装了但没有任何一层声明它） |
| `rxjs` | 7.8.2 | `dist/cjs/index.js` `dist/cjs/ajax/index.js` `dist/cjs/fetch/index.js` `dist/cjs/operators/index.js` `dist/cjs/testing/index.js` `dist/cjs/webSocket/index.js` `dist/esm5/index.js` | 800 | **没接进树**（装了但没有任何一层声明它） |
| `safer-buffer` | 2.1.2 | `safer.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `set-blocking` | 2.0.0 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `side-channel` | 1.1.1 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `side-channel-list` | 1.0.1 | `index.js` | 3 | **没接进树**（装了但没有任何一层声明它） |
| `side-channel-map` | 1.0.1 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `side-channel-weakmap` | 1.0.2 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `strictdom` | 1.0.1 | `strictdom.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `style-mod` | 4.1.5 | `src/style-mod.js` `dist/style-mod.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `stylis` | 4.4.0 | `index.js` `dist/umd/stylis.js` `dist/stylis.mjs` | 10 | **没接进树**（装了但没有任何一层声明它） |
| `tinyexec` | 1.3.1 | `dist/main.mjs` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `ts-dedent` | 2.3.0 | `esm/index.js` `dist/index.js` | 5 | **没接进树**（装了但没有任何一层声明它） |
| `tslib` | 2.9.1 | `tslib.es6.mjs` `tslib.js` `tslib.es6.js` | 6 | **没接进树**（装了但没有任何一层声明它） |
| `undici` | 7.30.1 | `index.js` | 160 | **没接进树**（装了但没有任何一层声明它） |
| `uuid` | 14.0.3 | `dist/index.js` | 66 | **没接进树**（装了但没有任何一层声明它） |
| `w3c-keyname` | 2.2.8 | `index.js` `index.cjs` | 4 | **没接进树**（装了但没有任何一层声明它） |
| `which` | 2.0.2 | `which.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `which-module` | 2.0.1 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `ws` | 8.22.1 | `wrapper.mjs` `index.js` `browser.js` | 16 | **没接进树**（装了但没有任何一层声明它） |
| `y18n` | 4.0.3 | `index.js` | 1 | **没接进树**（装了但没有任何一层声明它） |
| `yaml` | 2.9.1 | `browser/index.js` `browser/dist/util.js` `dist/index.js` | 214 | **没接进树**（装了但没有任何一层声明它） |
| `yargs` | 15.4.1 | `index.js` | 34 | **没接进树**（装了但没有任何一层声明它） |
| `yargs-parser` | 18.1.3 | `index.js` | 2 | **没接进树**（装了但没有任何一层声明它） |
| `zod` | 4.6.7 | `index.js` `mini/index.js` `compile.js` `locales/index.js` `v3/index.js` `v4/index.js` `v4-mini/index.js` `v4/mini/index.js` `v4/core/index.js` `v4/locales/index.js` `index.cjs` | 604 | **没接进树**（装了但没有任何一层声明它） |

### 3.2 **扫不到**（不等于没有工具）——63 个

⚠️ 这一栏**不能**写成「这个包没有工具」。理由逐条列在下面，人工决定要不要再看。

| 包名 | 状态 | 为什么扫不到 | 插件状态 |
| --- | --- | --- | --- |
| `@chevrotain/types` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@codemirror/legacy-modes` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@larksuiteoapi/node-sdk` | entry-unreadable | 入口文件在，但包里没读到任何可解析的**生产代码**文件（可能只有测试/脚本） | **没接进树**（装了但没有任何一层声明它） |
| `@trycua/cua-driver-win32-x64-msvc` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-array` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-axis` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-brush` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-chord` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-color` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-contour` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-delaunay` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-dispatch` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-drag` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-dsv` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-ease` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-fetch` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-force` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-format` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-geo` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-hierarchy` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-interpolate` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-path` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-polygon` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-quadtree` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-random` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-scale` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-scale-chromatic` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-selection` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-shape` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-time` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-time-format` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-timer` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-transition` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/d3-zoom` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/geojson` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/node` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@types/trusted-types` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `@ubjs/node-win32-x64-msvc` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `ansi-regex` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `ansi-styles` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `camelcase` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `color-convert` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `decamelize` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `find-up` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `is-fullwidth-code-point` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `locate-path` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `lodash.identity` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `lodash.merge` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `lodash.pickby` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `mime-db` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `mime-types` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `p-limit` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `p-locate` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `p-try` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `path-exists` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `path-key` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `shebang-command` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `shebang-regex` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `string-width` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `strip-ansi` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `undici-types` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |
| `wrap-ansi` | entry-unresolved | package.json 里没有能解析到磁盘文件的入口（main/module/exports 全都指不到真实文件） | **没接进树**（装了但没有任何一层声明它） |

## 4. 与现有映射（`lib/packages.js`）的差集

现有映射的判定口径：`packageOf(工具名)` —— ① 用户覆盖 → ② 运行时记账 → ③ 磁盘缓存 → ④ 扫源码找到的包 → ⑤ 宿主自带包 → ⑥ 宿主牌子。
★ 2026-12-04（task-18）：**「归属层（layer）」与「未归属清单（unmapped）」整套机制已删** ——
算不出归属的工具是**独立工具**（owner = null），照常列进设置页、可勾选，不再是「异常」。

> 本节**只列启用的插件**。被关掉的包在第 1.5 节单独隔离，不在这里出现。

### 4.1 有工具、但当前认不出归属的包（14 个）

这就是用户要补的那一栏：**包里确实有工具，而且宿主确实在跑，但 `packageOf()` 现在返回的不是这个包**。

（本表为 1.1.1 版扫描快照；`continuum_restart` 已于 2026-12-06 并入 `continuum_apply`）

| 包名 | 工具 | 当前 `packageOf()` 返回 | 那个包名本机装了吗 | 插件状态 | 提取依据 |
| --- | --- | --- | --- | --- | --- |
| `@goodandready/dsh-context-lens` | `context_lens_code` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `@goodandready/dsh-context-lens` | `context_lens_log` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_add_member`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_amend_task`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_approve`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_claim_task`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_create`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_create_task`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_delete`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_edit_plan`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_pause_member`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_reassign_task`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_remove_member`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_resume`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_resume_member`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_send_message`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-agent-teams` | `agent_teams_update_task`（较早） | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-agent-teams` | `spec_record`（较早） | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-autorestart` | `continuum_abort_agent` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_cancel_restart` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_handoff` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_park_goal` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_recover_now` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_apply` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_status` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-autorestart` | `continuum_supervisor` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-before-code` | `debug_history` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-before-code` | `debug_hypothesis` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-before-code` | `debug_result` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-before-code` | `debug_start` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-codekg` | `codekg_build` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_cochange` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_diff` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_diffcov` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_doc` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_explain` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_impact` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_query` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_rebuild` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_related_tests` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_snapshot` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_status` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_testmap` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-codekg` | `codekg_workflow` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-cua-driver-indicator` | `computer_control_goal` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-cua-driver-indicator` | `cua_snap_click_named` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-cua-driver-indicator` | `cua_snap_sequence` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-cua-driver-indicator` | `cua_snap_wait_for` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-tool-visibility` | `tool_visibility_invoke` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-tool-visibility` | `tool_visibility_list` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-tool-visibility` | `tool_visibility_status` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_accept` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_amend` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_claim` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_complete` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_contract` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_declare` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_history` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_item` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_lifecycle` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_owe` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_query` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_route` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-goal-contract` | `goal_todo` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-intake-gate` | `intake_ask` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_card` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_cards` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_confirm` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_dims` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_elicit` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_purity` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_receipt` | `null`（未归属） | — | **启用** | register-call |
| `dsh-intake-gate` | `intake_verify` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_document_create` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_document_manage` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_document_search` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_forget` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_link` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_memory_bodies` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_memory_body_create` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_memory_body_merge` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_memory_body_update` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_recall` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_related` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_remember` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_runtime_memory` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_status` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_subagent_result` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_view_action` | `null`（未归属） | — | **启用** | register-call |
| `dsh-mnemon` | `mnemon_view_route` | `null`（未归属） | — | **启用** | register-call |
| `dsh-native-team-shell` | `native_team_brief` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-native-team-shell` | `native_team_dispatch` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-native-team-shell` | `native_team_ping` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-native-team-shell` | `native_team_resolve` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-native-team-shell` | `native_team_roles` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-plugin-feishu-im` | `feishu_permission` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-plugin-feishu-im` | `feishu_sessions` | `null`（未归属） | — | **启用** | register-call/schema-shape |
| `dsh-secret-vault` | `vault_apply` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_approve` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_audit_tail` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_await` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_delete` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_list` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_run` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-secret-vault` | `vault_suggest` | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-wsl-workspace` | `glob`（较早） | `null`（未归属） | — | **启用** | schema-shape |
| `dsh-wsl-workspace` | `grep`（较早） | `null`（未归属） | — | **启用** | schema-shape |

### 4.2 已确认归属、无需改动的包（0 个）

| 包名 | 工具 | 当前 `packageOf()` 返回 |
| --- | --- | --- |

## 附录 A. 提取规则（扫源码时认哪些形态）

| 依据 | 形态 | 置信度 |
| --- | --- | --- |
| register-call | `ctx.tools.register({ name: 'x', ... })` / `tools.register({...})` | 高 |
| register-call | `registerTool('x', ...)` / `.register('x')` | 高 |
| register-call | `.register(IDENT)`（`IDENT` 是同文件里的对象常量） | 高 |
| schema-shape | 顶层同时含 `description` + `parameters`/`inputSchema` 的对象字面量 | 中 |

提取不到就记空，**不猜**。`name:` 是常量引用且解析不出来时，也不记。

## 附录 B. 这张报告**没有**回答的事

- 「宿主没在跑」到底是**条件注册**、**已下线**，还是**提取误报**——本报告分不出来，需要人看一眼源码；
- 同一个工具名被**两个包**都注册时归谁——本报告按「扫到即列出」，不替用户裁决；
- `disabled: !!js ...` 这种**表达式**的开关本报告按「启用」处理（无法静态求值）；
- `lib/packages.js` 的映射**该不该改**——本单是只读扫描，不改 `lib/`。

# 2026-12-15 最终验收实测（设置页 + 能力目录）

- 日期：2026-12-15
- 版本：0.1.6（本轮未抬版本号）；设置页实测时的源码为 `0730a9d`（主检出 `ci/next`，含 t1~t35 全部改动）；其后 t36（`92ba70d`）只修改能力目录折叠（不影响下面设置页读数），复核 t37 = pass；当前 HEAD `92ba70d`
- 环境：
  - 托管 web：WSL Ubuntu-22.04，`dsh web --port 5601`，插件为 `link:` 软链；Node v24.15.0；重启后 pid 1140702
  - 桌面：Windows `DeepSeek Harness.exe`（Electron），本机宿主字节 = 当前提交（复核 t35：verify-source-identity PASS，指纹 sha256:f941a13f…b25f）
- 测什么（判据）：
  1. web 端设置页两页规则：常驻勾选只列当前存在的工具（69 条、12 组），搜索命中 / 不命中正确
  2. web 端组头显示「全组调用 + 已勾合计」两列；前缀组按前缀归并（7 组）
  3. web 端统计页保留历史并给已移除的工具标「已移除」
  4. 打开页面只读顺序快照（display-order 文件 mtime/size 不变）
  5. 能力目录：说明来自工具定义原文、整组折叠、预算 2000（桌面注入原文，复核 t35 已核）
- 怎么跑的：
  - web：读完最新 token（`/home/fg/dsh-web-supervisor.log` 末行）→ `ego-browser nodejs -e "await import('file:///.../.tmp/final-web.mjs')"`（脚本与读数归档见证据文件）
  - web 补测搜索：`final-web2.mjs`（用 `page.fill` 向 `#dt-resident-search` 输入）
  - 桌面端读数取 `~/.dsh/storages/dsh-tool-visibility/settings-route-diag.json`、`tool-ownership.json`、`display-order.json`

## 原始读数（web，重启后）

- 设置页载荷：`{"status":200,"names":69,"visible":69,"hasPwsh":false,"hasBash":true}`
- 常驻勾选 DOM：`{"panelFound":true,"groupRows":12,"toolRows":81,"ticked":81,"hasSortBasis":true,"bodyHasPrefixLabel":true,"bodyHasRemoved":false}`
  - 81 = 69 个工具行 + 12 个组行（勾选控件）
- 组头（前 12 组，节选原文）：
  - `不可取消 | 3 个工具·26 次调用·已勾 3·已勾合计 26 次调用·共 3 个：2 个本插件必需 · 1 个其他功能依赖 · 0 个 DSH 不让藏`
  - `dsh-goal-contract | 4 个工具·373 次调用·已勾 4·已勾合计 373 次调用`
  - `独立工具 | 21 个工具·622 次调用·已勾 21·已勾合计 622 次调用`
  - `dsh-autorestart | 8 个工具·4 次调用·已勾 8·已勾合计 4 次调用`
  - `dsh-release-board | 1 个工具·0 次调用·已勾 1·已勾合计 0 次调用`
  - 前缀组 7 个：`job_`(3)、`list_`(2)、`office_`(3)、`orchestrator_`(14)、`schedule_`(4)、`team_`(4)、`web_`(2)
- 搜索（page.fill）：
  - 搜 `bash` → 命中 2 行：组 `__solo__` + 工具 `bash`（toolRows=2，groupRows=1）
  - 搜 `feishu_doc` → toolRows=0、显示「没找到匹配」
  - 清空 → 回到 81 行 / 12 组
- 统计页（切到「调用统计」）：
  - 标题与统计区存在；范围显示 5 天、1,080 次调用 / 31 个工具 / 78 个会话（来自 web 端的统计快照）
  - 「已移除」徽标 8 条：`goal_item已移除`、`goal_todo已移除`、`goal`、`goal_query`、`note`、`goal_claim`、`goal_contract`、`milestone`
  - 页面上「所有工具」筛选下仍列出这些历史行（统计页保留历史；常驻勾选页不列）
- 打开前后顺序快照：`mtime 1797213043 → 1797213043`、`size 1401 → 1401`、**未变=true**

## 桌面端（后端读数，取自落盘文件）

- `settings-route-diag.json`（at 2026-12-14T18:18:20Z）：`completeNames=128`、`visibleNames=126`、`namesSource=live`、`registrySessions=9`、`hostPackagesKnown=true`
- `tool-ownership.json`：`hostToolNames=128`、`installedPackages=160`
- `display-order.json` 存在（历史保存的排序快照）
- 能力目录（由复核 t35 在本会话系统提示中核对）：71 条，展开 9 组（逐条带定义说明）+ 折叠 `dsh-mnemon`(15，按包名查) / `dsh-plugin-feishu-im`(2，只给名字) + `dsh-secret-vault` 整组省略；末尾「2 个组只给了名字或数量、1 个组整个省略」

## 结论

- web 端：**通过**（判据 1~4 全部满足，含只读不落盘、搜索、两页口径）
- 桌面端：后端读数与字节身份 **通过**；客户端界面实测于 2026-12-15 07:3x 补做（用户授权后，用电脑控制读桌面窗口无障碍树）——**通过**（见下「补充：客户端界面实测」）

## 补充：客户端界面实测（2026-12-15 07:35 左右，电脑控制）

- 方式：`cua.getApp` → 窗口 197758「检查插件宿主接口更新 — DeepSeek Harness」→ 读无障碍树（树里含文档内容）→ ExpandCollapse 展开「账号菜单」→ Invoke「设置」→ Invoke「工具可见性」
- 限制：`getScreenshot` 多次报 `WINDOW_CHANGED: The window size changed during capture`（窗口已稳定 1486x893 仍报错）⇒ **没有截图**，证据为无障碍树原文（下方读数）
- 原始读数（无障碍树原文，节选）：
  - Tab：`TabItem selected=true "常驻勾选·已选 42 个工具" automationId="dt-tab-tools"`、`TabItem selected=false "调用统计" automationId="dt-tab-stats"`
  - 常驻勾选：`已选 42 个工具`、`按能力分组 · 28`；分组框 28 个，含：
    - `不可取消（3 个工具）常驻` → 组头：`3 个工具 · 2,052 次调用 · 已勾 3 · 已勾合计 2,052 次调用 · 共 3 个：2 个本插件必需 · 1 个其他功能依赖 · 0 个 DSH 不让藏`
    - `@deepseek-ai/dsh-tool-fs（5 个工具）常驻` → `7,733 次调用 · 已勾 5 · 已勾合计 7,733 次调用`
    - `@nanmicoder/dsh-agent-teams（14 个工具）常驻` → `4,080 次调用 · 已勾 14 · 已勾合计 4,080 次调用`
    - `独立工具（10 个工具）常驻` → `4,591 次调用 · 已勾 4 · 已勾合计 4,549 次调用`
    - 前缀组：`web_（2 个工具）常驻`
  - 搜索 `pwsh`（setValue 到 `dt-resident-search`）：1 个组 `@deepseek-ai/dsh-tool-pwsh-persistent`，含工具 `pwsh`（无「没找到」）
  - 搜索 `feishu_doc`：0 个组，文本 `没找到匹配的插件或工具`、`换个关键词试试`
  - 切「调用统计」（SelectionItem.Select）：`上次统计：5 天 / 51,042 次调用 / 118 个工具`、`快照时间：2026-12-13T16:51:34.115Z`；表内 `pwsh` 行无「已移除」；带「已移除」的行 39 条，含 `ops_bash 已移除`、`ops_grep 已移除`、`ops_inspect_local_file 已移除`、`timeline_tasks 已移除`、`workflow_list 已移除` 等
  - 未点「保存」「统计」：显示的排序仍是以前保存的那份快照（所以看到 `4,080` 仍在 `4,549` 之前——按设计，点「统计」或「保存」才会按新口径重排；用户说过自己点）


## 证据文件

- `docs/measurements/2026-12-15-final/web-01-resident.png`（常驻勾选页截图）
- `docs/measurements/2026-12-15-final/web-02-stats.png`（调用统计页截图）
- `docs/measurements/2026-12-15-final/web-final.json`、`web-final2.json`（DOM / 搜索 / 统计已移除行读数）
- 探针脚本：`C:/Users/Administrator/Documents/deepseek-harness/default-workspace/.tmp/final-web.mjs`、`final-web2.mjs`（未入版本库）

## 限制

- 没有点「保存」「统计」按钮（改用户配置 / 统计快照，属改已有数据，未获点头）⇒ 保存后重开一致、统计后重排落盘两条只有此前单轮的读数，不在本轮重验范围
- web 端没有收起任何工具 ⇒ 能力目录在 web 为空段（正确行为），折叠原文只在桌面端核过
- 桌面端界面实测：已补做（无障碍树原文），但 `getScreenshot` 报 `WINDOW_CHANGED` 未取到截图

## 收尾（t36 / t37，2026-12-15 03:07）

- t36（`92ba70d`）修了两条 low 观察：整组省略时点名被省略的组；reserve 改为按需扣（全部能展开就不预留、不出提示）。复核 t37 = **pass**（6 条全过，117 条断言、15/15 变异全抓住）。
- 留下的 2 条 low 观察（不阻塞、未修）：
  - t37-F1：守卫五-f.12 的界改成相对 `FLOOR` 后接近恒真 → 地板以下的绝对上界覆盖变弱
  - t37-F2：孤立名组被省略时点的名是类别「未归属工具」（本就无包名可查），可在注释写明
- 本轮所有实现单（t1~t36）均已完成并通过独立复核；未推远端、未发版。

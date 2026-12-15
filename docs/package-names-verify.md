# 插件包中文名：验收输出快照（task-55）

> 这份文件是**验收证据快照**：下面的每一段都是真跑出来的输出（2026-12-01，Windows / Node v24.22.1），
> 不是一个「应该会怎样」的描述。复现命令就在每段前面。
> （② 构建输出那段在 **2026-12-09 重录**过 —— 官方包判定改成按作者标识后，构建输出变了。）

## ① `node --check lib/packages.js`

```
> node --check lib/packages.js
（无输出，exit 0）

> node --check lib/client.js
（无输出，exit 0）

> node --check scripts/verify-package-names.mjs
（无输出，exit 0）
```

## ② `node scripts/build-settings-client.mjs` / `--check`

> ★ 这一段在 **2026-12-09 重录**：官方包判定改成「按**作者标识**」（`@deepseek-ai/` 前缀）、
> 不再维护任何名单，于是构建输出里那条「要去手工核对官方包名单」的提醒**已删** ——
> 现在没有名单要维护 ⇒ 宿主升级带进新的官方包时，也不用改任何文件。

```
> node scripts/build-settings-client.mjs
[build-settings-client] 官方包判定：作者标识：包名以 @deepseek-ai/ 开头 —— 不维护名单：宿主升级带进新的官方包时自动就认；npm scope 受控，第三方占不了这个前缀
[build-settings-client] 已带上包判定表：322 个包
[build-settings-client] 判定表指纹：4ee6224a75cdbd35a9f0fac73752f0c011ed32151af147cbe7eb9cf1f2b91b25
[build-settings-client] 判定表扫描时刻（只打印，不烘进产物）：2026-12-09T03:35:21.278Z
[build-settings-client] 已带上词条：137 个键 × 2 种语言（locale/*.json）
[build-settings-client] 未变化：lib\client.js
[build-settings-client] 未变化：docs\settings-preview.html
（exit 0）

> node scripts/build-settings-client.mjs --check
[build-settings-client] 官方包判定：作者标识：包名以 @deepseek-ai/ 开头 —— 不维护名单：宿主升级带进新的官方包时自动就认；npm scope 受控，第三方占不了这个前缀
[build-settings-client] 已带上包判定表：322 个包
[build-settings-client] 判定表指纹：4ee6224a75cdbd35a9f0fac73752f0c011ed32151af147cbe7eb9cf1f2b91b25
[build-settings-client] 判定表扫描时刻（只打印，不烘进产物）：2026-12-09T03:35:21.278Z
[build-settings-client] 已带上词条：137 个键 × 2 种语言（locale/*.json）
[build-settings-client] 未变化：lib\client.js
[build-settings-client] 未变化：docs\settings-preview.html
（exit 0）
```

## ③ 全部自检（当时 16 条，零 FAIL；其中 2 条已于 2026-12-04 删除）

```
> for f in scripts/verify-*.mjs; do node "$f" >/dev/null 2>&1 || echo "FAIL: $f"; done
（无输出 ⇒ 零 FAIL）

scripts/verify-artifact-freshness.mjs          exit=0
scripts/verify-boot.mjs                        exit=0
scripts/verify-host-link.mjs                   exit=0
scripts/verify-inventory.mjs                   exit=0
scripts/verify-live-narrow.mjs                 exit=0
scripts/verify-narrow.mjs                      exit=0
scripts/verify-ownership-live.mjs              exit=0
scripts/verify-package-existence.mjs           exit=0
scripts/verify-package-names.mjs               exit=0
scripts/verify-packages.mjs                    exit=0
scripts/verify-policy.mjs                      exit=0
scripts/verify-protect.mjs                     exit=0
scripts/verify-status-schema.mjs               exit=0
全部自检 FAIL 数：0
```

> **2026-12-04 更正**：这份快照是 2026-12-01 当时的读数，**列表里原本还有两条自检脚本（一条查「阶段门控」的阶段清单、一条查工具调用的先后顺序）已随对应机制一起删除** —— 阶段门控机制整个撤掉了（见 `README.md`「本插件现在做什么」）。上面这两行已从清单里去掉，别照着去跑。
> **2026-12-05 更正**：快照里的 `scripts/verify-tool-ownership.mjs` 那行也已删 —— 那个文件早就不存在了（归属自检现在拆成 `verify-ownership-live.mjs` / `verify-ownership-scope.mjs` 两条），照着去跑会「文件不存在」。
> 现在 `scripts/` 下的自检跑全用一条命令：`node scripts/run-all-checks.mjs`；**条数以 `node scripts/verify-artifact-freshness.mjs --counts` 的输出为准**（这份文档不再写死数字）。

## ④ 页面上的包逐个打印「包名 → 中文名」（0 个显示英文原文）

```
> node scripts/verify-package-names.mjs
检查 19 个包（页面上会出现的那些）：
  ✓ @goodandready/dsh-context-lens → 代码上下文透镜　［表｜宿主树］
  ✓ @michengai/dsh-archive-manager → 会话归档管理　［表｜宿主树］
  ✓ dsh-agent-teams → 智能体团队协作　［表｜宿主树］
  ✓ dsh-autorestart → 空闲重启　［表｜宿主树］
  ✓ dsh-before-code → 开工前检查　［表｜宿主树］
  ✓ dsh-better-sidebar → 增强侧栏　［表｜宿主树］
  ✓ dsh-codekg → 代码知识图谱　［表｜宿主树］
  ✓ dsh-connect-workbuddy → WorkBuddy 接入　［表｜宿主树］
  ✓ dsh-cua-driver-indicator → 电脑控制标识　［表｜宿主树］
  ✓ dsh-tool-visibility → 工具可见性　［表｜宿主树］
  ✓ dsh-goal-contract → 目标契约　［表｜宿主树］
  ✓ dsh-intake-gate → 需求质询门　［表｜宿主树］
  ✓ dsh-mnemon → 记忆　［表｜宿主树］
  ✓ dsh-native-team-shell → 智能体团队协作　［表｜宿主树］
  ✓ dsh-ops → 系统运维　［表｜有工具指向］
  ✓ dsh-plugin-feishu-im → 飞书 IM 通道　［表｜宿主树］
  ✓ dsh-secret-vault → 密钥保险箱　［表｜宿主树］
  ✓ dsh-wsl-workspace → WSL 工作区　［表｜宿主树］
  ✓ dshmarket → 可视化插件市场　［降级（description 算出）｜宿主树］

结论：通过（19 个包全部有中文名，0 个显示英文包名原文）。
（exit 0）
```

**走的是页面真正那条路**（宿主实时清单 → buildRows → 包行标题）：

```
> node -e "…buildRows(usage, inventory, null)…"
页面包行数 = 19
  ✓ @goodandready/dsh-context-lens → 代码上下文透镜
  ✓ @michengai/dsh-archive-manager → 会话归档管理
  ✓ dsh-agent-teams → 智能体团队协作
  ✓ dsh-autorestart → 空闲重启
  ✓ dsh-before-code → 开工前检查
  ✓ dsh-better-sidebar → 增强侧栏
  ✓ dsh-codekg → 代码知识图谱
  ✓ dsh-connect-workbuddy → WorkBuddy 接入
  ✓ dsh-cua-driver-indicator → 电脑控制标识
  ✓ dsh-tool-visibility → 工具可见性
  ✓ dsh-goal-contract → 目标契约
  ✓ dsh-intake-gate → 需求质询门
  ✓ dsh-mnemon → 记忆
  ✓ dsh-native-team-shell → 智能体团队协作
  ✓ dsh-ops → 系统运维
  ✓ dsh-plugin-feishu-im → 飞书 IM 通道
  ✓ dsh-secret-vault → 密钥保险箱
  ✓ dsh-wsl-workspace → WSL 工作区
  ✓ dshmarket → 可视化插件市场
显示英文包名原文的行数 = 0
```

**浏览器半侧（产物）也真的渲染出中文名**（预览 HTML 由同一套 buildRows 渲染）：

```
> grep -c "空闲重启" docs/settings-preview.html   → 命中
  ✓ 空闲重启 / ✓ 开工前检查 / ✓ 记忆 / ✓ 需求质询门 / ✓ 密钥保险箱 / ✓ 增强侧栏
  ✓ 电脑控制标识 / ✓ 飞书 IM 通道 / ✓ WSL 工作区 / ✓ WorkBuddy 接入
  ✓ 会话归档管理 / ✓ 代码上下文透镜

> lib/client.js 里烘进去的东西
  __DT_PKG_DESCRIPTIONS__ 条数 = 33
  含 setPackageDescriptions 调用 = true
  含 nameFromDescription 实现 = true
```

## ⑤ 降级和自检**真的**能发现问题（造一个假包）

### 用例 A：表里没有、description 也没中文 ⇒ 必须被报出来并 exit 非 0

```
> node scripts/verify-package-names.mjs --fake dsh-fake-nameless
检查 20 个包（页面上会出现的那些）：
  …
  ✗ dsh-fake-nameless → **没有中文名**　［假包（命令行）］
  …
结论：不通过（1/20 个包两边都没有名字）：
  - dsh-fake-nameless
    请把这个包的中文名补进 lib/packages.js 的 PACKAGE_INFO（形如 '包名': { zh: '中文名' }），或者让它的 package.json 的 description 开头是中文（降级会自动取名）。
（exit 1）
```

### 用例 B：同一个假包，给它中文 description ⇒ 必须自动取到名字并 exit 0

```
> node scripts/verify-package-names.mjs --fake-with-desc dsh-fake-named "这是一个假包：它的描述是中文的"
  ✓ dsh-fake-named → 这是一个假包　［降级（description 算出）｜假包（命令行）］
结论：通过（20 个包全部有中文名，0 个显示英文包名原文）。
（exit 0）
```

### 用例 C：磁盘上真的造一个假包（读它的 package.json）

```
假包目录：C:\Users\Administrator\AppData\Local\Temp\dsh-fake-pkg
{
  "name": "dsh-fake-from-disk",
  "version": "0.0.1",
  "description": "A fake plugin created on disk, its description has no Chinese at all."
}

> node scripts/verify-package-names.mjs --fake <那个目录>
  ✗ dsh-fake-from-disk → **没有中文名**　［假包（C:\Users\...\dsh-fake-pkg）］
结论：不通过（1/20 个包两边都没有名字）：
  - dsh-fake-from-disk
    请把这个包的中文名补进 lib/packages.js 的 PACKAGE_INFO…
（exit 1）
```

### 自证模式（一条命令证明上面两个用例都成立）

```
> node scripts/verify-package-names.mjs --selftest
① 用例 A：表里没有、description 也没中文的假包 ⇒ 必须被报出来
  [过] 假包在检查清单里
  [过] 假包被判成「没有中文名」
  [过] 假包被列进「缺名字」清单

② 用例 B：同一个假包，给它中文 description ⇒ 必须能自动算出名字
  [过] 假包自动取到了中文名
  [过] 假包不在「缺名字」清单里

结论：通过（5 条断言全部通过 —— 降级和自检都真的能发现问题）。
（exit 0）
```

## ⑥ 受保护的文件一个都没动（按 mtime 证明）

本单开工时间是 **2026-12-01T12:09Z**（12:09 本地）。下面这些 mtime **全部早于**开工时间 ⇒ 没被本单碰过：

```
lib/settings-page.js  2026-12-01T11:39:17.018Z   ← 受保护（不许改）
lib/policy.js         2026-12-01T04:01:41.764Z   ← 受保护
lib/phases.js         2026-12-01T04:01:41.763Z   ← 受保护
lib/index.js          2026-12-01T12:02:41.650Z   ← 另一条线的改动（早于本单开工）
lib/order.js          2026-12-01T04:01:41.761Z
lib/search.js         2026-12-01T04:01:41.764Z
lib/artifact-freshness.js  2026-12-01T12:00:16.706Z
lib/tool-ownership.js 2026-12-01T05:08:41.583Z
lib/tool-scan.js      2026-12-01T05:02:08.108Z
scripts/verify-packages.mjs        2026-12-01T11:05:06.637Z
scripts/verify-package-existence.mjs 2026-12-01T11:44:13.405Z
scripts/verify-artifact-freshness.mjs 2026-12-01T11:52:21.868Z
```

**本单动过的文件**（mtime 全部晚于开工时间）：

```
lib/packages.js                 2026-12-01T12:14:12.117Z
lib/client.js                   2026-12-01T12:15:16.292Z   ← 重新生成的产物
scripts/build-settings-client.mjs 2026-12-01T12:14:44.687Z
scripts/verify-package-names.mjs   2026-12-01T12:18:00.172Z   ← 新增的自检
scripts/verify-inventory.mjs       2026-12-01T12:16:22.066Z   ← 两条写死「6 条」的旧断言改成现算
README.md                                     （自检清单里加了新脚本）
```

中文 / English

# Changelog

本文件记录本插件每一版**用户能看到的变化**，最新一版在最上面。

本版新节的写法是硬规矩：**先写完整中文段落，再写完整英文段落**（不要一句中文一句英文混排），两段说同一件事、数字一致。

## 0.1.8 - 2026-12-26

### 中文

**这一版修的是「把新出现的工具默认设为收起」时，新工具只收一轮、下一轮或重启又自己冒出来，以及改名后的新名字不继承旧工具的隐藏状态的问题；同时把插件声明扩到宿主 0.4.0-alpha.1 / 0.4.0-alpha.2，0.3.x 及旧声明范围保持支持。你的默认选择、已保存的常驻/隐藏名单、默认常驻行为都不变。**

**新工具默认收起现在会真正落账。** `defaultNewToolResident: false` 时，新出现的工具以前只在该轮判定结果里临时显示为收起，判定层从不把「已定档为隐藏」写回配置的 `hiddenTools`：工具名一进累积历史，下一轮、新会话或重启就把它当老工具，按「不在隐藏名单里」放回常驻。现在插件把「只增不减、仅用于改名比较的观测历史」和「已定档的隐藏状态 / 待定隐藏项」分开持久化到归属缓存；判定层对新工具给出「待定隐藏项」并立即按收起处理，收窄层在它首次或仍待定时通过宿主官方 `configEditor` 以功能式合并只把待定项追加进现有 `hiddenTools`，写回确认后才定档并刷新内存配置与配置指纹。写回失败时工具当轮仍按收起处理并保留待定项，后续回合或启动会继续重试，不会先放出来。默认常驻的新工具直接定档、不写配置。

**首次状态不再被启动扫描或重复扫描提前消耗。** 以前启动时安装归属缓存、以及首个会话收窄前的刷新重扫，会先把工具名写进累积历史；等真正收窄时它已经被当成「以前见过」的老工具，「新工具默认收起」这一档就轮不到它。现在采集历史只负责回答「是不是第一次见、是不是改名」，定档状态单独记账；启动或重复扫描只更新历史，不会把一个还没收窄过的新名字算成已定档。

**改名继承隐藏。** 同一插件包内「一个老工具名消失、一个新工具名出现」判为改名时，新名字沿用旧名的状态：旧名是隐藏的，就按隐藏继承并同样写入 `hiddenTools`，不会因为「新名字第一次出现」而被默认常驻放回来；旧名是常驻的照旧常驻。说不准的多进多出仍进 `ambiguous`，不猜；无法判断是否改名时新名字按新工具默认值处理，不猜测。你后来在设置页显式把某个工具保存为常驻，优先于自动补记，插件不会把它再加回隐藏名单。自动补记与设置页保存共用同一条串行功能式写入队列，不互相覆盖，也不覆盖用户刚保存的其他选择。锁定工具（`tool_visibility_list`、`tool_visibility_invoke`、`ask_user_question`）和宿主保留的 `run_code` 永远不会被自动写进隐藏名单，已有 hidden/resident 选择保持；默认常驻（`defaultNewToolResident: true`）、统计与代理调用权限链路都不变。

**保存与自动补记冲突时的边界。** 只有你真正保存了工具常驻名单（隐藏名单 `hiddenTools` 成功写入），插件才按你的名单定档并让待定项让位：你明确存为常驻的工具不会再被自动补回隐藏名单。只改「新出现的工具默认」开关、或只是打开/刷新设置页，不会误取消还在等待自动补记的新工具 —— 它们之后照常补记，你刚保存的开关也不会被覆盖。若自动补记正在写入途中你保存了工具名单，这一批在途补记整批作废，不会覆盖你刚保存的名单，也不会把已存为常驻的工具再加回隐藏名单；之后新出现的工具再按新规则继续补记。

**宿主声明扩到 0.4.0-alpha.1 / 0.4.0-alpha.2，并修正上界口径。** 宿主用 semver 的 `{ includePrerelease: true }` 口径校验 `engines.dsh`（`@deepseek-ai/dsh-app-boot` 的 `plugin-compatibility.ts`）。按这个真实口径，0.1.7 的旧声明（第三段 `>=0.3.0-0 <0.4.0`）本来就放行 `0.4.0-alpha.1` 与 `0.4.0-alpha.2`，也顺带放行 `0.4.0-alpha.0` 等全部 0.4.0 预发布；旧声明的毛病是过窄 —— `0.4.0` 正式版与后续 0.4.x 装不上 —— 而不是把两个 alpha 挡在门外。0.1.8 把 0.2.2 / 0.2.3 两线原样保留，0.3.x 段收紧为 `>=0.3.0-0 <0.4.0-0`（继续放行 0.3.x 宿主，同时旧段不再顺带接受 0.4.0 预发布），并新增 `>=0.4.0-alpha.1 <0.4.1-0`：按宿主口径放行 `0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-rc.1` 与 `0.4.0` 正式版，拒绝 `0.4.0-alpha.0`、`0.4.1-alpha.1` 这类 0.4.1 预发布以及所有 0.5.0 预发布和 `0.5.0` 本身（如果写成 `<0.5.0`，`0.5.0-alpha.1` 会被放行）。0.4.0-alpha.1 把 Cordis 关联子服务名从点号改为冒号，但 alpha.1（Cordis 4.2.2-alpha.3）与 alpha.2（Cordis 4.2.2-alpha.4）仍静默把旧式点号规范化成冒号，而 0.3.x 的 Cordis 4.2.1 只认点号；本插件浏览器端唯一的旧式点号声明是 `remote.pluginInventory`，因此保留该写法 —— 这一项兼容不需要改 `lib/settings-page.js`，也没有为 0.4.0-alpha 改动任何运行时源码；0.4.0-alpha 兼容项本身不改运行时，同版本 `lib/*.js` 的改动属于新工具默认收起修复，与本兼容项无关。alpha.2 的 `std:timer`、事件选项与 `agentLoop.create` 变更不影响本插件（没有宿主 timer 注入、`ctx.on` 没有布尔第三参、不创建代理）。这些 0.4.0-alpha 结论来自对已发布宿主包的静态核对、离线确定性守卫与隔离无头装载烟测：在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2，profile 用 link 指向本仓源码，两个宿主都成功加载插件 0.1.8（`boot.json` 实读：`version=0.1.8`、`enabled=true`、`narrow=true`、`hostLine=registry`、8 个注册全部 ok、`restrictFailed=null`、`ownership.ready=true`）。这次烟测没有 LLM 凭据、也没有 Web/设置页交互，故 `restrictApplied=0`、`agentsSeen=0`：收窄没有实际触发，首条收窄请求、设置页 UI、设置/统计路由与浏览器端取数都未验；它只是隔离无头装载烟测，仅证明「装得上、启动加载得出、注册全成」，不是完整真机/界面/收窄/代理全链路验收结论，不得据此宣称完整真机验收或界面/收窄/代理全链路已获验收。对照说明见 `docs/upgrade-host-0.4.0.md`。新增离线守卫 `scripts/verify-host-compat.mjs` 按宿主口径锁住版本矩阵、旧点号写法、运行时三类变更检测与文档口径。仓库内还补了 116 条回归与变异断言（`scripts/verify-rename-inference.mjs` 的断言从基线 46 条增至 162 条），覆盖连续多轮、重启、写回失败重试、用户改回常驻、改名继承、默认常驻对照、锁定工具、保存来源鉴别与并发保存竞态保护等场景。

**本轮合并补丁（2026-12-27，版本仍为 0.1.8）：设置页包标题只保留「已勾合计」、清理旧设置客户端包声明并删除会写回它的历史脚本。**

**设置页包标题不再重复显示整组总调用次数。** 常驻勾选列表里，每个包组头的第二行现在只显示一个调用合计：有生效统计结果时是「N 个工具 · 已勾 n · 已勾合计 K 次调用」，没有统计结果时是「N 个工具 · 已勾 n」，不显示任何调用合计（也不拿采集数据冒充统计）。全勾时不会再同时出现两个相同的调用数；部分勾选或全未勾时，标题只合计已勾工具的次数，不把未勾工具算进来。回归读数：全勾 14 个工具时「已勾合计 2,169 次调用」只出现一次；部分勾选 14 个工具、已勾 6 个时显示「已勾合计 110 次调用」；全未勾时显示「已勾合计 0 次调用」；未勾工具本身也有调用时，组头仍只合计已勾的工具。工具行各自的调用次数、排序口径、统计计算与缓存、显隐判定和勾选保存都不变。

**客户端清单不再保留已被宿主删除的旧设置包声明。** `package.json` 的 `dsh.client.inject` 删除了 `@deepseek-ai/dsh-client-ui-settings-plugins` —— 该包早已被宿主删除，真实 0.4.0-rc.1 安装里不存在它；清单只保留实际使用的四个客户端包：`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-api-remotes`。`engines.dsh` 范围不变；浏览器客户端里的旧式点号 Cordis 子服务键 `remote.pluginInventory` 仍然保留：0.3.x 需要它、0.4.0-rc.1 仍接受它，这是将来迁移宿主时的风险，不是当前故障。本机实际安装并运行的是 DSH 0.4.0-rc.1（候选版，用户所说的 0.4.0），不是 0.4.0 正式版。

**删除会写回旧声明且写死主仓路径的历史一次性脚本。** 删除 `scripts/fix-client-inject.cjs`：它会重新把已废弃的 `@deepseek-ai/dsh-client-ui-settings-plugins` 推回 `package.json`，还硬编码了主仓绝对路径。同时从 `scripts/verify-no-local-paths.mjs` 的 LEGACY-SCRATCH 白名单里移除它的豁免条目（其余 18 条白名单保留）。`scripts/verify-host-compat.mjs` 增加客户端清单守卫并禁止这个脚本回流。

**这是一个尚未推送远端的合并补丁。** 0.1.8 版本号保持不变，不抬为 0.1.9；以上三项与 0.1.8 原有内容合并为同一个补丁，目前尚未推送到远端仓库、也未发布到 npm。

**新增由用户选定的原创插件图标「工具箱 + 对勾」。** 这是用户从多个方案中选定的方案 9：仓库根 `icon.svg` 是原稿的逐字节拷贝，**透明底 36×36 SVG**，蓝色工具箱配暖金提手与对勾，代表「从整套工具里勾选常驻的那几个」。`package.json` 新增 `exports["./icon"]` 指向 `./icon.svg`，并把 `icon.svg` 列入 `files`，Plugin Manager 通过 `./icon` 导出读取它；设置页导航入口改为同一母题的单色线性版本（`currentColor`、`viewBox 0 0 24 24`、默认 16 px，旧的「两根滑杆」图标已删）。真机插件列表/设置页里的图标肉眼显示尚未点验，待队长集成重载后补验。**2026-12-27 晚最终重载后的补记：** 已在真实网页界面点验——插件管理列表实际显示蓝色工具箱＋暖金对勾，设置页导航显示同款单色图标；完整读数与截图见 `docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md` §8。本项仍属 0.1.8 尚未推送远端的合并补丁，版本号不变。

### English

**This release fixes the problem that, when new tools are set to default-hidden, a new tool is hidden for only one round and then comes back by itself on the next round or after a restart, and that a renamed tool does not inherit the old tool's hidden state. It also extends the plugin's declaration to hosts 0.4.0-alpha.1 / 0.4.0-alpha.2 while keeping 0.3.x and the older declared range supported. Your default choice, your saved resident/hidden lists and the default-resident behaviour are unchanged.**

**New tools set to default-hidden are now actually recorded.** With `defaultNewToolResident: false`, a newly appearing tool used to be treated as hidden only in that round's decision; the policy layer never wrote the "settled as hidden" state back to `hiddenTools` in the configuration. Once the tool name entered the accumulated history, the next round, a new session or a restart treated it as an old tool and let it back as resident because it was not in the hidden list. The plugin now persists two separate things in the ownership cache: a grow-only observation history used only to compare renames, and separately the settled hidden state (`settledToolNames`) and pending hidden items (`pendingHiddenToolNames`). For a new tool the policy layer emits a pending-hidden item and treats it as hidden immediately; when the narrowing layer first sees it (or sees it still pending), it appends only the pending names to the existing `hiddenTools` through the host's official `configEditor` with a functional merge, and the tool is settled only once that write is confirmed and the in-memory configuration and configuration fingerprint are refreshed. If the write fails, the tool is still treated as hidden for that round and stays pending; later rounds or startups retry instead of exposing it first. New tools that are default-resident are settled directly without writing configuration.

**The first-seen state is no longer consumed early by startup or repeated scans.** Previously, installing the ownership cache at startup and the refresh rescan before the first session narrowing wrote tool names into the accumulated history first; by the time narrowing really ran, the tool already counted as a previously seen old tool, and the "new tools default hidden" rule never got its turn. Discovery history now only answers "is this the first time / is this a rename", while settled state is booked separately; startup or repeated scans only update the history and never mark a not-yet-narrowed new name as settled.

**Renames inherit the hidden state.** When within one plugin package an old tool name disappears and a new tool name appears and the pair is judged a rename, the new name inherits the old name's state: if the old name was hidden, the new one inherits that hidden state and is likewise written to `hiddenTools` instead of being brought back as resident because it is "new"; an old resident tool stays resident. Ambiguous many-out/many-in cases still go to `ambiguous` and are never guessed; when it cannot be determined whether a rename happened, the new name follows the new-tool default and is never guessed. If you later explicitly save a tool as resident in the settings page, that explicit choice takes precedence over automatic backfill and the plugin will not add it back to the hidden list. Automatic backfill and settings-page saves use the same serial functional write queue, so they do not overwrite each other or other choices the user has just saved. Locked tools (`tool_visibility_list`, `tool_visibility_invoke`, `ask_user_question`) and the host-reserved `run_code` are never automatically written into the hidden list, existing hidden/resident choices are kept; default-resident behaviour (`defaultNewToolResident: true`), statistics and the proxy's permission path are unchanged.

**What happens when your save meets an automatic backfill.** Only when you actually save the tool resident list (the hidden list `hiddenTools` is successfully written) does the plugin settle pending items against your list: tools you explicitly saved as resident are never added back to the hidden list. Changing only the "new tools default" switch, or simply opening or refreshing the settings page, does not accidentally cancel new tools that are still waiting for automatic backfill — they are backfilled as usual and the switch you just saved is not overwritten. If you save the tool list while an automatic backfill is in flight, that whole in-flight batch is discarded: it does not overwrite the list you just saved and does not add a tool you saved as resident back to the hidden list; tools that appear later are backfilled under the new state.

**Host declaration extended to 0.4.0-alpha.1 / 0.4.0-alpha.2, with the upper bound corrected.** The host checks `engines.dsh` with semver's `{ includePrerelease: true }` option (`plugin-compatibility.ts` in `@deepseek-ai/dsh-app-boot`). Under that real rule, the 0.1.7 declaration already admitted `0.4.0-alpha.1` and `0.4.0-alpha.2` through its third segment `>=0.3.0-0 <0.4.0`, and incidentally admitted every other 0.4.0 prerelease including `0.4.0-alpha.0`; what the old declaration got wrong was being too narrow -- it rejected the `0.4.0` final release and every later 0.4.x release -- not blocking the two alphas. 0.1.8 keeps the 0.2.2 / 0.2.3 lines untouched, tightens the 0.3.x segment to `>=0.3.0-0 <0.4.0-0` (so it stays open for 0.3.x hosts but no longer incidentally accepts 0.4.0 prereleases), and adds `>=0.4.0-alpha.1 <0.4.1-0`. Under the host's rule this admits `0.3.0-rc.5`, `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-rc.1` and `0.4.0` final, and rejects `0.4.0-alpha.0`, 0.4.1 prereleases such as `0.4.1-alpha.1`, every 0.5.0 prerelease and `0.5.0` itself (a plain `<0.5.0` would have admitted `0.5.0-alpha.1`). 0.4.0-alpha.1 changed Cordis associated sub-service names from dots to colons, but alpha.1 (Cordis 4.2.2-alpha.3) and alpha.2 (Cordis 4.2.2-alpha.4) still silently normalize the old dotted form to colons, whereas Cordis 4.2.1 on 0.3.x accepts only the dotted form. The browser side's only old dotted declaration is `remote.pluginInventory`, so it is kept -- this compatibility item requires no change to `lib/settings-page.js`, and no runtime source was changed for 0.4.0-alpha; the 0.4.0-alpha compatibility item itself changes no runtime code, and the `lib/*.js` changes in this same release belong to the new-tool default-hidden bug fix, unrelated to this compatibility work. The alpha.2 changes to `std:timer`, event options and `agentLoop.create` do not affect this plugin (there is no host timer injection, `ctx.on` takes no boolean third argument, and the plugin creates no agents). These 0.4.0-alpha conclusions come from static analysis of the released host packages, the offline deterministic guard and an isolated headless load smoke test: `@deepseek-ai/dsh` 0.4.0-alpha.1 and 0.4.0-alpha.2 were each installed under an isolated `DSH_HOME` with a profile linking this source tree, and both hosts loaded plugin 0.1.8 successfully (boot.json: `version=0.1.8`, `enabled=true`, `narrow=true`, `hostLine=registry`, all 8 registrations ok, `restrictFailed=null`, `ownership.ready=true`). That smoke test had no LLM credentials and no Web/settings-page interaction: `restrictApplied=0` and `agentsSeen=0`, so narrowing was not actually triggered, and the first narrowed request, settings-page UI, settings/stats routes and browser-side fetch remain untested. It is an isolated headless load smoke test only — it shows the plugin installs, boots and registers (all 8 registrations ok), and it is not full real-host, UI, narrowing or proxy end-to-end acceptance; no claim of UI, narrowing or proxy end-to-end coverage may be based on it, and it must not be presented as full real-host acceptance. See `docs/upgrade-host-0.4.0.md`. A new offline guard, `scripts/verify-host-compat.mjs`, locks the version matrix under the host's criterion, the old dotted spelling, the three runtime non-impact checks and the documentation wording. The repository adds 116 regression and mutation assertions (the assertion count of `scripts/verify-rename-inference.mjs` rises from a baseline of 46 to 162), covering consecutive rounds, restart, retrying a failed write-back, a user switching a tool back to resident, rename inheritance, a default-resident control group, locked tools, save-source discrimination and protection against concurrent saves.

**Merged patch for this round (2026-12-27, still version 0.1.8): the settings-page package header keeps only the ticked total, the obsolete settings client package declaration is removed, and the historical script that would write it back is deleted.**

**The settings-page package header no longer repeats the whole-group call total.** In the Resident Selection list, the second line of every package group header now shows a single call total: with a stats result in effect it reads `N tools · n selected · ticked total K calls`, and without a stats result it reads `N tools · n selected` with no call total at all (collected data is never passed off as a stats result). With every tool ticked the header no longer shows two identical call counts; with a partial tick or nothing ticked it sums only the ticked tools and never counts unticked tools. Regression readings: with all 14 tools ticked, `ticked total 2,169 calls` appears exactly once; with a partial tick of 6 out of 14 tools it shows `ticked total 110 calls`; with nothing ticked it shows `ticked total 0 calls`; when unticked tools themselves have calls, the header still sums only the ticked tools. Call counts on the tool rows, the sorting rule, statistics calculation and caching, visibility decisions and saving a selection are all unchanged.

**The client manifest no longer keeps the old settings package declaration that the host has already removed.** In `package.json`, `dsh.client.inject` drops `@deepseek-ai/dsh-client-ui-settings-plugins` — that package had long been removed from the host and does not exist in a real 0.4.0-rc.1 installation; the list keeps only the four client packages actually used: `@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-client-locale`, `@deepseek-ai/dsh-client-ui-settings` and `@deepseek-ai/dsh-api-remotes`. The `engines.dsh` range is unchanged. The old dotted Cordis sub-service key `remote.pluginInventory` in the browser client is still kept on purpose: 0.3.x needs it and 0.4.0-rc.1 still accepts it, so it is a migration risk for a future host upgrade, not a current failure. The host actually installed and running on this machine is DSH 0.4.0-rc.1 (a release candidate, what the user calls 0.4.0), not the 0.4.0 final release.

**The historical one-off script that would write the old declaration back and hardcoded the main checkout path is deleted.** `scripts/fix-client-inject.cjs` is removed: it would push the retired `@deepseek-ai/dsh-client-ui-settings-plugins` back into `package.json` and also hardcoded the main checkout's absolute path. Its LEGACY-SCRATCH whitelist exception is removed from `scripts/verify-no-local-paths.mjs` as well (the other 18 whitelist entries stay). `scripts/verify-host-compat.mjs` gains a client-manifest guard and forbids this script from coming back.

**This is a merged patch not yet pushed to a remote.** The version stays 0.1.8 and is not bumped to 0.1.9; the three items above are merged with the existing 0.1.8 content into one patch that has not yet been pushed to a remote repository and has not been published to npm.

**New original plugin icon chosen by the user — "toolbox + checkmark".** This is option 9 selected by the user from several proposals: `icon.svg` at the repository root is a byte-for-byte copy of the chosen original, a **transparent-background 36×36 SVG** showing a blue toolbox with a warm-gold handle and a warm-gold checkmark, standing for "the few tools you tick to keep resident out of the whole toolbox". `package.json` adds `exports["./icon"]` pointing at `./icon.svg` and lists `icon.svg` in `files`, so Plugin Manager reads the icon through the `./icon` export; the settings-page navigation entry switches to a monochrome line version of the same motif (`currentColor`, `viewBox 0 0 24 24`, default 16 px, with the old "two sliders" glyph removed). The actual on-screen appearance of the icon in the real plugin list and settings page has not been checked yet; the captain will verify it after integration and host reload. **Update after the final host reload on the evening of 2026-12-27:** the live Web GUI check is complete — the Plugin Manager row shows the blue toolbox with warm-gold checkmark, the settings navigation shows the matching monochrome glyph, and the header check is recorded with screenshots in §8 of `docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md`. This item is still part of the same 0.1.8 merged patch not yet pushed to a remote, and the version number is unchanged.

## 0.1.7 - 2026-12-15

### 中文

**这一版修的是「按会话晚出现的隐藏工具会在第一次请求里露一下头、下一步才被收掉」的问题。不改变你的勾选，被隐藏的工具仍可代理调用。**

**不再看到 web 工具一闪一收。** 在 0.3.x 注册表宿主上，`web_fetch`、`web_search` 这类工具是按会话、等凭据检查通过后才异步加入工具表的。以前插件只在会话创建那一刻对「当时已经存在的工具」做隐藏，于是这两个还没出现的工具漏出了隐藏名单：宿主随后把它们加进来，模型的第一次请求里就看到了它们，下一步才被补收——每个会话每次被唤醒都重演一次。现在插件在会话收窄时就直接禁止配置里点名的全部隐藏工具（包括此刻还没出现的名字），宿主之后再把它们加进来，第一次请求的工具表里也不会有它们。

**勾选照旧，常驻与锁定不受影响。** 你勾了常驻的工具照常可见，包括之后才加入的常驻工具；锁定工具（`tool_visibility_list`、`tool_visibility_invoke`、`ask_user_question`）和宿主保留的 `run_code` 永远不会被隐藏。隐藏工具仍然可以通过 `tool_visibility_invoke` 代理调用。以上提前禁止只用于 0.3.x 注册表宿主；0.2.x 老宿主的收窄范围保持原样。

### English

**This release fixes hidden tools that appear late in a session showing up for one request before being removed on the next step. It does not change your selections, and hidden tools remain callable through the proxy.**

**web tools no longer flash in and out.** On the 0.3.x registry host, tools such as `web_fetch` and `web_search` join the tool table asynchronously per session after a credential check passes. The plugin used to narrow only the tools that already existed when the session was created, so these two not-yet-registered tools were missing from the hide list: the host added them shortly after, the model saw them in its first request, and they were only removed on the next step -- repeating every time a session was woken. Now the plugin denies every hidden tool named in the configuration as soon as it narrows the session, including names that do not exist yet, so when the host adds them later they are absent from the very first request's tool table.

**Selections are unchanged; resident and locked tools are unaffected.** Tools you ticked as resident stay visible, including resident tools that join later; the locked tools (`tool_visibility_list`, `tool_visibility_invoke`, `ask_user_question`) and the host-reserved `run_code` are never hidden. Hidden tools can still be called through `tool_visibility_invoke`. This up-front denial applies only to the 0.3.x registry host; the narrowing scope on 0.2.x hosts is unchanged.

## 0.1.6 - 2026-12-13

### 中文

**这一版不改变插件的行为：修的是「插件自己的诊断自检会报假错」和「仓库的检查换台机器就假红」这两件会让人看错的事。装上之后功能与 0.1.5 一致。**

**设置页不再把「收不掉的工具」标错。** 页面原来自己用「总数减去另外两类」算出「DSH 不让藏」有多少个——那个减法把工具名字一起丢了，于是名单里可能出现一行没有名字的「不可取消」，而真正收不掉的工具反倒被算进别的类。现在这一步直接用判定层给出的**逐个名单**（与诊断里的 `protectBreakdown.unrestrictableNames` 同源），页面不再自己做减法；判定层这一轮没给出名单时，页面照实写「未知」，不硬算出 0、也不退回相减。组头那三段数字同样改成同源，加起来一定等于总数。

**诊断契约分成两张快照。** 0.1.5 把「开机那一刻就该有的字段」和「收窄跑过之后才产生的字段」当成同一份来核对，于是真机 `boot.json` 一开机就报「缺两个字段」——而那两个字段本来就不会在那时候出现。现在契约里每个字段声明自己属于哪张快照：开机写的那份只核对开机字段，每轮重写的那份核对全部。真机上这份结论从「缺两个字段」变成空数组，排障时看到的第一个读数不再自相矛盾。

**仓库的检查不再因为「换台机器」而红。** 有几条自检比的是「宿主此刻加载的是不是这份源码」，在没有装本机 profile 的环境里（CI 机器、别人的机器）结构性做不到。以前它把「做不到」显示成「不通过」，看的人会以为代码坏了。现在这类检查单独归成「需要本机宿主」一组：跑的时候明确跳过并计数，理由写在输出里；判据一个字没放宽，真正的失败照样红。

**自检条数不再写死在文档里。** 以前每加一条自检就要手工改十来处文档里的数字，漏一处就红，而且这些数字迟早会对不上。现在条数由脚本从磁盘数出来，文档里只放「以某条命令的输出为准」的指针。同时这道守卫升级成**逐名核对**：README 与架构评审里的自检清单必须与磁盘上的文件一一对应，缺一个、多一个、名字写错都红——比只比个数更难糊弄过去。

**修了一条「失败也不影响退出码」的自检。** 诊断契约校验脚本里的断言失败原本只打印、不改变退出码，于是它会显示「全部通过」而实际有断言没过——这正是最该被抓到的一类假绿。现在两个失败通道都算。

**设置页的排序现在跟数字对得上，也不会一打开就重排。** 排序改为只用「调用统计」那一份结果（你选的天数）；没有统计结果时按名字排，不再拿采集用的全量数据凑数。组头同时显示「全组调用次数」和排序真正用的「已勾合计」。打开页面只读上次保存的顺序（从没点过统计/保存就按名字），不计算、不写盘；只有点「统计」或「保存」成功后才会重算并保存顺序；切页签、改勾选都不重排。

**设置页现在列出宿主里的全部工具。** 之前页面只拿到收窄后的名单，漏了 29 个工具（`pwsh`、`read`、`grep`、`glob` 等）——它们搜不到、勾不上，统计页还把其中被收起的一批误标成「已移除」。现在「工具全集」改用宿主完整注册表；「已移除」只对真正不在宿主里的工具标。被收起不等于被移除。

**分组识别的修正。** 认不出归属的工具不再全塞进「独立工具」：同前缀的归成一组，组名原样显示前缀（如 `web_`）并标注「按前缀归并」；能用已认出的同族工具唯一反推出所属插件的，就归回那个包。归属一律来自扫描结果，不写死工具名。

**卸载/停用的插件不再留残影。** 以前插件停用或卸载后，它的工具会一直留在设置页、统计页也不标「已移除」。现在只要它所属的包不在当前已安装清单里（或已停用），就从名单里剪掉；宿主自带包的工具永不剪（哪怕扫描失败或名单为空），无归属的工具一律不剪。

**快照只保留一份。** 设置页数据快照从「按实例多槽、保留最近 8 份」改回只留当前这一份；旧结构直接删掉重建。

**「常驻勾选」只显示现在存在的工具；「调用统计」保留历史，已移除的照旧标「已移除」。** 两页不再互相借用名单，且各有守卫钉住。

**给模型的「被收起工具」清单：说明都来自工具自己的定义。** 不再有手写说明（原来一个包里的多个工具共用第一句描述、没有描述时兜底一句空话）。整份目录有 2000 token 预算，超了整组折叠（整组展开 / 只给名字 / 只给数量 / 整组省略 四选一，绝不展开一半）；被省略的组会在末尾点名。

### English

**This release does not change the plugin's behaviour. It fixes two things that made people misread the state of the world: the plugin's own diagnostic self-check reported a false error, and the repository's checks went red when run on a different machine. Behaviour is identical to 0.1.5.**

**The settings page no longer mislabels tools that cannot be hidden.** The page used to derive the "DSH will not let you hide this" bucket by subtracting the other two buckets from the total -- a subtraction that also dropped the tool names, so the list could show an unnamed "not hideable" row while tools that genuinely cannot be hidden were folded into some other bucket. That step now uses the per-name list produced by the classification layer (the same source as `protectBreakdown.unrestrictableNames` in the diagnostics) and does no arithmetic of its own; when that layer has no list for the current round, the page says "unknown" instead of inventing a zero or falling back to subtraction. The three numbers in the group header come from the same source, so they always add up to the total.

**The diagnostics contract now has two snapshots.** 0.1.5 checked fields that exist the moment the plugin boots together with fields that only appear after narrowing has run, so on a real machine `boot.json` reported two missing fields right after startup -- fields that by design cannot exist yet. Each field in the contract now declares which snapshot it belongs to: the boot snapshot is checked against boot fields only, and the per-round snapshot is checked against everything. On a real machine that verdict went from two missing fields to an empty array, so the first reading you see while troubleshooting no longer contradicts itself.

**Repository checks no longer fail just because they run on another machine.** Several self-checks compare "is the copy the host loaded the same file as this source tree", which is structurally impossible where no local profile is installed (CI runners, someone else's machine). They used to present "cannot be done here" as "failed", which reads as broken code. They are now grouped as "requires a local host": explicitly skipped and counted at run time with the reason printed. No criterion was relaxed -- real failures still go red.

**The number of self-checks is no longer hard-coded in the docs.** Adding one self-check used to mean editing a dozen numbers across the documentation, and missing one turned the guard red; those numbers were also bound to drift eventually. The count is now produced by a script from what is actually on disk, and the docs only carry a pointer saying "trust the output of this command". The guard itself got stricter: the self-check lists in the README and in the architecture review must match the files on disk one for one -- a missing entry, an extra entry, or a misspelled name all go red, which is harder to game than comparing counts.

**Fixed a self-check whose failures did not affect its exit code.** Assertion failures in the diagnostics-contract checker used to print only, leaving the exit code at zero, so it announced "all assertions passed" while some had actually failed -- exactly the kind of false green worth catching. Both failure paths now count.

**Settings sorting now matches the numbers, and no longer re-sorts on open.** Sorting uses only the result of the last "Usage stats" run (the window you chose); with no stats it sorts by name, never falling back to the collected day-table data. Each group header shows both the whole-group calls and the checked-tools total that the order is based on. Opening the page only reads the saved order (no saved order -> by name): no computation, no write. Only a successful "Stats" or "Save" recomputes and saves the order; switching tabs or toggling checkboxes does not reorder.

**The settings page now lists every tool in the host.** The page used to see only the narrowed list and missed 29 tools (`pwsh`, `read`, `grep`, `glob`, ...): they could not be searched or checked, and the stats page mistakenly flagged some of them as removed. The universe now comes from the host's complete registry; "removed" is only shown for tools that really are not registered. Hidden is not removed.

**Grouping fixed.** Tools with no known package are no longer all dumped into "Standalone tools": tools sharing a prefix are grouped under the prefix as-is (e.g. `web_`) and labelled "grouped by prefix"; when a unique same-family owner can be inferred from tools already recognised, the tool goes back to that package. Ownership always comes from scanning results, never from hard-coded names.

**Disabled or uninstalled plugins no longer leave ghosts behind.** Previously a plugin's tools stayed on the settings page forever after it was disabled or uninstalled, and the stats page did not mark them removed. Now a tool is pruned when its package is no longer in the current installed list (or is disabled). Host-bundled tools are never pruned (even if a scan fails or the list is empty), and tools with no known owner are never pruned.

**One snapshot only.** The settings data snapshot went back from "one slot per instance, keep 8" to a single current one; the old structure is deleted and rebuilt.

**"Resident tools" lists only existing tools; "Usage stats" keeps history and marks removed ones.** The two pages no longer borrow each other's lists, and both rules have guards.

**The hidden-tools catalog shown to the model now takes every description from the tool's own definition.** No hand-written descriptions remain (previously several tools in a package shared the first tool's sentence, and missing descriptions fell back to a stock phrase). The whole catalog has a 2,000-token budget; over budget, whole groups fold (expand all / names only / count only / omit -- never half a group), and omitted groups are named at the end.

## 0.1.5 - 2026-12-13

### 中文

**这一版修的是 0.1.4 在 0.3.0 上「收窄生效了、但设置页和统计页全是空的」那批问题；顺带把诊断字段补全，并让仓库内部的自检与门禁不再污染真机证据（内部改动，不改变插件行为）。**

**① 设置页与统计页恢复。** 0.1.4 在 0.3.0 上会把浏览器的正常请求判成「未准入」，`/settings` 与 `/stats` 两条路由回 403，于是「常驻工具」一条都没有、「统计」点不开。根因是插件在宿主**已经准入之后**又问了一遍门，而 0.3.0 的准入判断在插件作用域里会直接抛错、再按「失败即拒绝」处理。现在改成「宿主已准入（请求带着宿主递来的身份）就不再问第二遍」：两条路由在真机上返回 200，两页都有数据。

**② 页面不再整页空白。** 归属数据拿不到时，工具按「未知归属」照常列出，并标注数据来源与新鲜度（是否来自上一次扫描的快照）；统计页不再依赖归属数据。

**③ 诊断补齐。** `runtime.json` 新增 `hostLine`（0.2.x 读 `view`、0.3.x 读 `registry`），排障时一眼看出走的是哪条宿主线；另修了一处恒为 0 的死读数（宿主包数量读错字段）。

**④ 内部质量手段（不改变插件行为）。** 自检一律在隔离数据目录里跑、跑完生产目录零增删；新增「生产目录零变化」元自检、诊断字段契约校验、根因账本（每条结论必须带证据文件与复现命令）、以及禁用字样/产物新鲜度/本机路径几条仓级门禁。这些只影响仓库自身的验证方式，不出现在功能列表里。

**⑤ 宿主线声明不变。** 0.2.x 与 0.3.x 双线继续支持；按 0.1.4 的声明，0.2.x 线不再新增真机验证（本版在托管 web 的 0.2.2-rc.2 实例上做了一次回归，确认未被本版改坏）。

### English

**This release fixes what 0.1.4 left broken on 0.3.0: narrowing took effect, but the settings and stats pages were completely empty. It also fills in a missing diagnostic field, and makes the repository's own self-checks and gates stop polluting real-machine evidence (internal only, no behaviour change).**

**1. Settings and stats pages restored.** On 0.3.0, 0.1.4 judged ordinary browser requests as "not admitted", so `/settings` and `/stats` answered 403 — the resident-tools page listed nothing and stats could not be opened. The cause: the plugin asked the host's admission gate a second time *after* the host had already admitted the request, and on 0.3.0 that second call throws inside the plugin's own scope and is treated as a refusal. It now skips the second gate when the request already carries the host-provided identity; both routes return 200 on a real machine, and both pages have data.

**2. No more blank pages.** When ownership data is unavailable, tools are still listed under "unknown owner" with data provenance and freshness (whether the mapping came from an older scan); the stats page no longer depends on ownership data.

**3. Diagnostics filled in.** `runtime.json` now reports `hostLine` (`view` on 0.2.x, `registry` on 0.3.x) so the active host line is visible at a glance; a dead reading that was always 0 (host package count read from a field that does not exist) is fixed.

**4. Internal quality tooling (no behaviour change).** Self-checks now run in isolated data directories and leave the production directory untouched; the repository gains a "production directory unchanged" meta-check, a diagnostics-field contract, a root-cause ledger (every conclusion must cite an evidence file and a reproduction command), and repo-level gates for forbidden terms, artifact freshness and machine-local paths. These affect only how the repository verifies itself and are not user-facing features.

**5. Host line support unchanged.** Both 0.2.x and 0.3.x remain supported; per the 0.1.4 announcement, the 0.2.x line receives no new real-machine verification (this release was regression-checked on a hosted web instance running 0.2.2-rc.2 to confirm nothing was broken).

## 0.1.4 - 2026-12-13

### 中文

**这一版修的是宿主升级带来的断档：宿主 0.3.0 删掉了工具表的老接口，本插件在 0.3.0 上「收窄」完全没生效（等于没开）；现在两条宿主线都支持，而且这一版是最后一次在真机验证 0.2.x 线。**

**① 收窄恢复。** 宿主 0.2.x 的工具表接口是 `tools.view() / schemas() / executable()`；0.3.0 把它们**全部删除**，换成 `getAll() / get()`（`restrict()` 保留，且现在接受任何名字）。插件原来只认老接口，于是在 0.3.0 上每一步都走降级分支、一个工具都没收掉，能力目录也是空的。现在改成**按接口在不在自动选线**（有 `view` 走老线，没有 `view` 有 `getAll` 走注册表线），不再靠版本号猜。

**② 双线兼容。** 0.2.x 走老线（`view` + `schemas` 退避），0.3.x 走注册表线（`getAll(agent)` 取该会话可见、无参 `getAll()` 取全量目录与定义、`get(name)` 补定义）。两条线输出同一份口径（可见 / 可收 / 全量 / 定义），下游判定、清单、代理、设置页都不用分叉。

**③ 能力目录在 0.3.x 上也能用。** `tool_visibility_list` 与系统提示里的「被收起的工具」段，在 0.3.x 上不再依赖已删除的 `schemas()`：被收起工具的描述与参数来自注册表目录（`getAll()`），所以清单里照样能看到「这个工具是干什么的、要传什么参数」。

**④ 声明跟着改。** `engines.dsh` 从 `>=0.2.2-0 <0.3.0` 改为 `>=0.2.2-0 <0.4.0`（同时接受 0.2.2 线与 0.3.x；旧值按 semver 是**拒绝** 0.3.0-rc.1 的）；`engines.node` 从 `>=22` 抬到 `>=24.9.0`（宿主 0.2.1 起要求 Node 24.9，0.3.0 要求 24.22.3）。

**⑤ 0.2.x 线的最后一次真机验证。** 0.1.4 是**最后一次**在真机验证 0.2.x 线（托管 web 实例的旧宿主）；0.1.5 起只支持 0.3.x。旧线在这版里行为逐字节不变，但之后不再随宿主升级维护。

### English

**This release fixes the breakage caused by the host upgrade: DSH 0.3.0 removed the old tool-table interfaces, and on 0.3.0 this plugin's narrowing did not take effect at all (equivalent to leaving it off). Both host lines are supported now, and this release is the last one verified on the 0.2.x line on a real machine.**

**1. Narrowing works again.** On 0.2.x the host exposes the tool table through `tools.view() / schemas() / executable()`. 0.3.0 deletes all three and replaces them with `getAll() / get()`, keeping `restrict()` (which now accepts any name). The plugin only knew the old interfaces, so on 0.3.0 every step took the degraded branch, no tool was ever hidden, and the capability catalog was empty. The plugin now selects the line from the interfaces that exist -- `view` means the old line, otherwise `getAll` means the registry line -- instead of guessing from a version number.

**2. Both lines are supported.** 0.2.x uses the old line (`view`, with a `schemas` fallback); 0.3.x uses the registry line (`getAll(agent)` for what the session currently sees, argument-less `getAll()` for the full catalog and definitions, `get(name)` to fill gaps). Both lines produce the same shape (visible / restrictable / known / definitions), so narrowing, listing, proxying, and the settings page need no branches.

**3. The capability catalog works on 0.3.x.** `tool_visibility_list` and the "hidden tools" section of the system prompt no longer depend on the removed `schemas()`: descriptions and parameters come from the registry catalog (`getAll()`), so the list still tells the model what a hidden tool does and which arguments it takes.

**4. The declaration follows.** `engines.dsh` changes from `>=0.2.2-0 <0.3.0` to `>=0.2.2-0 <0.4.0` (accepting both the 0.2.2 line and 0.3.x; the old range rejects 0.3.0-rc.1 under semver), and `engines.node` moves from `>=22` to `>=24.9.0` (the host requires Node 24.9 since 0.2.1 and 24.22.3 on 0.3.0).

**5. The last real-machine verification of the 0.2.x line.** 0.1.4 is the last release verified against the 0.2.x line on a real machine (the old host of the hosted web instance); 0.1.5 onward supports 0.3.x only. Behaviour on the old line is byte-for-byte unchanged in this release, but it is no longer maintained with host upgrades.

## 0.1.3 - 2026-12-12

### 中文

**这一版修两个缺陷、换一套检索：被收起的工具重新有说明可看，经代理执行的工具终于算到它自己头上；搜索换成 BM25，支持中英文混着搜、也支持一次搜多个词。**

**① 被收起的工具有描述和参数了。** 以前 `tool_visibility_list` 里被收起的工具一律显示「—— （无描述）」「参数：无参数」，而常驻工具是完整的。清单的核心用途就是告诉你「这个工具是干什么的、要传什么参数」，那层信息等于丢了，模型只能按名字猜。现在被收起的工具绝大多数和常驻工具一样，有用途说明、也有参数说明。

例外是少数「宿主按会话临时注册」的工具（例如 `job_output`、`job_kill`、`job_list`）：宿主并不把它们的定义交给插件，插件拿不到就只能照旧显示「（无描述）」。这类工具的名字本身已经说明了用途。

**② 经代理执行的工具，调用统计两边都算。** 以前统计只记代理工具 `tool_visibility_invoke` 自己，被代理的真实工具**一次都不算**（宿主不会为内层工具另记一条调用）。越是常被收起的工具，排名被压得越低，于是越不会被「一键勾选前几名」勾回来 —— 这是个闭环。现在代理工具和被代理的真实工具各记一次。实测最近 10 天：`job_output` 从 56 次修正为 394 次，`vault_run` 25 → 84，`present` 13 → 54。

**③ 搜索换成 BM25。** 支持英文词根（`screensh` 能搜到 `screenshot`）和中文二元组分词 —— 「知识库」现在能命中描述里写的是「代码知识图谱」的工具，这件事旧的子串匹配做不到。搜「知识库」以前 0 个结果，现在 6 个。排序上「工具名命中优先」保持不变。

**④ 支持多个关键词。** 用空格、中文逗号、顿号、分号、斜杠分开，**命中任意一个就算命中**（例如 `截图 screenshot`）。

**⑤ 工具说明改成中英双语关键词。** 参数说明里明确要求同一个意思中英文各写一遍（例如 `密钥 vault`、`截图 screenshot`），命中率比只写中文高。

**⑥ 删掉了手写的中英同义词表。** 以前靠一张内置词表把「密钥」对上 `vault_`；装新插件、冒出新工具名时它不会自己更新。现在装任何插件都自动适配，不再依赖内置词表。

**⑦ 长描述截断不再切到半个单词。** 以前按字符数硬截，实测出现过 `… the repository and the branc…`（`branch` 被切成 `branc`）；现在按词边界截断。

**⑧ 修掉一个「工具谁也调不到」的死锁。** 被收起的工具本该走代理调用，但闸门有时会认为它「看得见」而拒绝代理，而原生那条路又已经把它收起来了 —— 两条路同时堵死，这个工具就彻底用不了。原因是闸门读了一份**不会过期**的缓存：算完之后你改了配置或工具表，它仍拿旧答案说「看得见」。现在缓存带上了输入签名（工具表 + 8 项会影响可见性的配置），输入一变就重新算。实测：当前被收起的 137 个工具，代理调用全部能穿透。

**⑨ 同一个问题不再有三份数字。** 以前「常驻多少、收起多少」在三个地方各算一遍，对不上（实测同一时刻出现 49 / 52 / 70 三个「常驻」数，总数也有 196 与 198 两种）。排查时看哪份都像对的，反而更难查。现在只有一次判定，其余地方只读它，并且带一条等式自检：常驻 + 收起 + 收不掉 = 总数。

### English

**This release fixes two defects and replaces the search engine: hidden tools have their descriptions back, proxied calls finally count against the tool that actually ran, and search is now BM25 — it works across Chinese and English, and accepts several keywords at once.**

**① Hidden tools have descriptions and parameters again.** In `tool_visibility_list`, hidden tools used to show "— (no description)" and "parameters: none" while resident tools were complete. The whole point of the list is telling you what a tool does and which arguments it takes; that information was simply lost and the model could only guess from the name. Hidden tools now carry a real purpose line and real parameter documentation, same as resident ones — with one exception.

A few tools registered per session by the host (for example `job_output`, `job_kill`, `job_list`) are the exception: the host never hands their definitions to the plugin, so those still read "(no description)". Their names already say what they do.

**② Proxied calls now count on both sides.** The statistics used to credit only the proxy tool `tool_visibility_invoke` itself — the tool that actually ran got **no credit at all** (the host emits no second call record for the inner tool). The more often a tool was hidden, the lower it sank in the ranking, so "select the top few" never picked it back — a closed loop. Now both the proxy tool and the real tool each get one call. Measured over the last 10 days: `job_output` went from 56 to 394, `vault_run` from 25 to 84, `present` from 13 to 54.

**③ Search is now BM25.** It handles English word roots (`screensh` finds `screenshot`) and Chinese character bigrams — searching 「知识库」 now finds a tool whose description says 「代码知识图谱」, which plain substring matching could not do. 「知识库」 returned 0 results before and 6 now. Name hits still rank above description hits.

**④ Several keywords are supported.** Separate them with spaces, Chinese commas, the Chinese enumeration comma, semicolons or slashes — **any one of them matching counts as a hit** (for example `截图 screenshot`).

**⑤ Tool descriptions now use bilingual keywords.** The parameter documentation asks for the same idea written once in Chinese and once in English (for example `密钥 vault`, `截图 screenshot`), which matches more often than Chinese alone.

**⑥ The hand-written Chinese/English synonym table is gone.** It used to be a built-in list that mapped 「密钥」 to `vault_`; it never updated itself when a new plugin brought in new tool names. Any plugin now works automatically, with no built-in vocabulary to maintain.

**⑦ Long descriptions no longer cut words in half.** Truncation used to be a hard character count — measured output once read `… the repository and the branc…` (`branch` cut down to `branc`). It now cuts on word boundaries.

**⑧ A deadlock where a tool could not be called at all is fixed.** A hidden tool is supposed to be reachable through the proxy, but the gate sometimes decided it "was visible" and refused the proxied call — while the native path had already hidden it. Both routes were blocked and the tool was unusable. The cause was a cache that **never expired**: after it was computed, changing the configuration or the tool table still left it answering with the old "visible". The cache now carries an input signature (the tool table plus the eight configuration values that affect visibility) and is recomputed whenever an input changes. Measured: all 137 currently hidden tools go through the proxy.

**⑨ One question no longer has three different answers.** "How many are resident, how many are hidden" used to be computed in three places and disagreed (measured at one instant: 49 / 52 / 70 resident, and a total of 196 in one place and 198 in another). Every one of them looked authoritative, which made debugging harder rather than easier. There is now one decision; the others only read it, and an equation is checked: resident + hidden + unrestrictable = total.

## 0.1.2 - 2026-12-10

### 中文

**这一版只做一件事：把 0.1.1 的代码补发到 npm。代码与 0.1.1 完全相同 —— 没有新功能，也没有任何行为变化。** GitHub 上 v0.1.1 那个 Release 里的就是这份代码。

为什么会有这一版：0.1.1 的 GitHub Release 建成功了，但发布流水里「跑自检」那一步在干净的 CI 机器上必然红（全量自检里有 11 条必须有真实 DSH 宿主才能取证），红在测试这步 ⇒ 后面的 npm 发布被跳过 ⇒ **npm 上一直停在 0.1.0，v0.1.1 没发出去**。本版把发布流水的测试步骤改成与 CI 用**同一个脚本、同一行**，再以 0.1.2 这个新版本号重新发一次（不回头改已经发出去的版本号）。

所以：**想要 0.1.1 那些修复，请装 0.1.2。** 已经拿过 GitHub 上 v0.1.1 源码包的人不用重装 —— 代码一样。

### English

**This release does exactly one thing: get the 0.1.1 code onto npm. The code is identical to 0.1.1 — no new features, no behaviour changes.** What you find in the v0.1.1 GitHub Release is this code.

Why this release exists: the v0.1.1 GitHub Release was created successfully, but the "run the checks" step of the release pipeline always fails on a clean CI machine (11 of the full self-check suite need a real DSH host), so the pipeline went red at the test step and the npm publish step was skipped — **npm stayed at 0.1.0 and v0.1.1 was never published**. This release points the release pipeline's test step at the **same script, on the same line** as CI, and publishes the code again under a new version number, 0.1.2 (a version number that has already shipped is never rewritten).

So: **if you want the 0.1.1 fixes, install 0.1.2.** If you already took the v0.1.1 source from GitHub, there is nothing to reinstall — the code is the same.

## 0.1.1 - 2026-12-10

### 中文

这一版修两类问题：**设置页背后的网页接口没接宿主的登录校验**（安全），以及**统计面板在真机上永远显示 0 次调用**（统计）。顺带把统计里几条互相打架的数据路径收成一条，并把「按天统计」改名为「工具调用统计」。

**① 设置页和统计页的两个网页接口，现在都要过宿主那道准入闸**
以前这两个接口没有接上宿主的登录校验：任何能访问到宿主端口的人，即使没有登录 DSH，也能读到你的完整设置，还能直接改配置。修复前在真机上用一个**不带任何凭据**的请求打过去，拿到的是 `HTTP 200` 和 33443 字节的完整设置内容；修复后用同一条命令再打：`HTTP 401`、187 字节、回包里只有一个错误码和一句中文说明，**一个设置字段都没有**。已经登录的正常使用不受影响（同样的请求仍是 `200`、33,078 字节，与修复前一致）。

修法是**去问宿主自己那道准入闸** —— 不另造第二套登录。宿主有两代闸，本版两代都认；两代都没有时一律拒绝：宁可拒绝，不可放行。

**② 统计终于真的出数了：根因是宿主运行时只解多帧日志的第一帧**
会话日志是**上万帧拼起来**的，而宿主的那个 Node 只解第一帧、**还不报错**。以前整份日志丢给运行时解一次，于是只读到最前面那一帧 ⇒ 真机上统计永远是 0，而自检在命令行 Node 上（它能解多帧）全是绿的 —— 这就是这个 bug 藏了这么久的原因。

本版改成**按帧结构切分 → 逐帧解压 → 逐帧解析**：解出一帧就计数、马上丢弃，不把整份内容拼在内存里。同一台托管 web 实例、同样 91 个会话文件：**旧实现扫出 0 次调用，本版扫出 1,270 次**。

**③ 解压方式重建：同时在飞的解压任务有固定上限**
上一版把上万帧一次性压进线程池，实机上把宿主**原生崩了**。本版的帧级并发是个**固定常量**（调用方放大不了），另外还有单文件帧数上限与大文件内存保险；某一帧坏掉只跳过那一帧，不连累整份文件。

**④ 统计只有一个数据源：那张按天表**
以前统计有两条数据路径（采集快照兜底 + 构建期烘进产物的快照），两条都可能盖掉另一条，于是「明明有数据却显示 0」。本版把旧的两条**整个删掉**，统计只读那张按天表；表是空的就是空的，不再退回任何旧数据。

**⑤ 全量扫描是唯一路径**
清掉了旧的「按天增量扫描」残留（书签 / 水位线 / 强制全量开关）。每次扫描都从零重建、读窗口内全部会话文件 —— 数字不会因为「以为没变化」而停在旧值上。

**⑥ 常驻勾选页每个包的「次调用」，跟着你上次点「统计」的那份榜走**
以前它只读整张表的累加值、而且只在打开页面时算一次 ⇒ 点统计后统计面板变了、勾选页的数字却一成不变；也不跟你选的窗口。现在两边同一口径：改窗口不点统计，它不动；点一次「统计」，它才跟着变。

**⑦ 改天数下拉框不再自动统计**
以前改下拉框会就地重算并落盘，等于「统计」按钮对这件事形同虚设。现在改下拉框**只记住天数**：页面上的数字和「上次统计」时间停在**你上次点「统计」那一刻**，直到你再点一次。实测：窗口从 5 天改成 10 天、不点统计 ⇒ 次调用 1,244 → 1,244、快照时间一字未变；再点「统计」⇒ 变成 1,270。

**⑧ 统计表是空的时候，页面直说这是插件的问题**
以前空表被写成「还没扫到数据，每天 0 点自动扫…」，把人引到一个并不存在的正常流程上。现在它如实说：**这张表不该是空的，这是插件的漏洞**，请把提示连同日志反馈给我们。

**⑨「按天统计」改名为「工具调用统计」，旧数据文件只读迁移**
改名是为了不再暗示「按天增量」。旧文件 `stats-daily.json` 会被**只读**读进来当数据用，不写、不删；下次扫描写新文件 `tool-usage-stats.json`。实测：改动前后旧文件 sha256 一致（`68f737f0…`），一个字节都没动。

**⑩ 宿主版本声明补上了**
`package.json` 现在写明支持宿主 `0.2.2` 与 `0.2.3` 两条线（`engines.dsh`）。`0.2.3` 起宿主自己给所有网页接口加了统一登录校验、同时把老闸换成新闸，所以在那条线上这道口子由宿主自己守着，插件再叠一道。

**这一版没验到的（还有需要打折看的）—— 请连同上面的结论一起读**

1. **桌面端已由用户在界面上逐项点过（6 项：统计出数 / 改下拉框不动 / 点统计才变 / 常驻页次数跟随 / 空表提示 / 页面无异常），用户确认「没有问题」。本次是人工点击、无自动化探针** —— 没有截图、没有节点原文，读数以用户口述为准；有可复算读数的部分在托管 web 端（WSL）那份记录里。见 [`docs/measurements/2026-12-10-web端实测.md`](./docs/measurements/2026-12-10-web端实测.md) 末尾「附：桌面端实测（用户本人逐项点过）」一节。
2. **`0.2.3` 线宿主从未在真机上跑过。** 本机装的是 `0.2.2-rc.5`；`0.2.3` 的兼容只来自读宿主源码 + 用假宿主模拟。如果你在 `0.2.3` 上使用，请第一时间打开设置页确认正常。
3. **整条 `run-all-checks.mjs` 在 WSL 里只过 39/51。** 那 12 条失败是**环境**不是代码：它们要宿主侧的依赖（如 `schemastery`），WSL 里没有。Windows 宿主上那份是 51/51；与宿主无关的那部分（统计自检）在 Linux 上是 137/137。
4. **这些数字不可横向比较。** 1,270 / 1,244 / 103 是**那台实例上这 91 个会话文件**的账，机器不同、会话不同就对不上；本版比的是「同一台机器上，旧实现 vs 新实现 / 改之前 vs 改之后」。

原始读数见三份记录：[`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md)、[`docs/measurements/2026-12-10-web端实测.md`](./docs/measurements/2026-12-10-web端实测.md)（含截图与节点原文）、[`docs/measurements/2026-12-10-web端实测.md`](./docs/measurements/2026-12-10-web端实测.md) 末尾「附：桌面端实测」（桌面端：用户人工逐项点过）。

### English

This release fixes two classes of problems: **the HTTP routes behind the settings page were not wired into the host's login check** (security), and **the statistics panel always showed 0 calls on a real installation** (statistics). Along the way the statistics code's competing data paths were collapsed into one, and "daily statistics" was renamed to "tool-call statistics".

**1. Both web routes — settings and statistics — now go through the host's admission gate.**
Neither route was wired into the host's login check: anyone who could reach the host's port could read your full settings, and change them, without being logged in. Before the fix, a request carrying **no credentials at all** returned `HTTP 200` with 33443 bytes of complete settings on a real machine. After the fix the same command returns `HTTP 401`, 187 bytes, and a body containing only an error code and one sentence — **no settings field at all**. Logged-in use is unaffected: the same request still returns `200` with 33,078 bytes, identical to before.

The fix **asks the host's own admission gate** rather than inventing a second login. The host has two generations of that gate and this release understands both; when neither is present the route refuses everything — refuse rather than let through.

**2. Statistics now really produce numbers: the root cause was the host runtime decompressing only the first frame of a multi-frame log.**
Session logs are **tens of thousands of frames concatenated together**, and the host's Node decompresses only the first frame — **without reporting any error**. The old code handed the whole log to the runtime once, so only the leading frame was read ⇒ statistics were forever 0 on a real installation, while the self-check stayed green on command-line Node (which *can* decompress multiple frames). That is why the bug survived so long.

The new code **splits by frame structure → decompresses frame by frame → parses frame by frame**: each frame is counted as it arrives and then dropped, so the whole log is never assembled in memory. On the same managed web instance over the same 91 session files: **the old implementation counted 0 calls, this release counts 1,270**.

**3. The decompression path was rebuilt, with a fixed cap on concurrent frames.**
The previous release pushed tens of thousands of frames into the thread pool at once and **crashed the host natively** on a real machine. Frame-level concurrency is now a **fixed constant** (callers cannot raise it), with a per-file frame cap and a large-file memory guard; a corrupt frame is skipped on its own without taking the rest of the file down.

**4. Statistics now have exactly one data source: the per-day table.**
There used to be two data paths (a collected-snapshot fallback plus a build-time snapshot baked into the bundle), and either could shadow the other — which is how "there is data but it shows 0" happened. Both old paths were **deleted outright**; statistics read the per-day table only. If the table is empty, it is empty — nothing falls back to older data.

**5. A full scan is the only path.**
The leftovers of the old "daily incremental scan" (bookmarks, a watermark, a force-full switch) were removed. Every scan rebuilds from scratch and reads every session file in the window, so numbers cannot get stuck on an old value because "nothing looked changed".

**6. The per-package call count on the resident tab now follows the board from your last "Run".**
It used to read a whole-table total, computed once when the page opened — so after running statistics the panel changed while the resident tab stayed frozen, and it ignored the window you picked. Both now share one definition: changing the window without pressing "Run" leaves it untouched; pressing "Run" moves it.

**7. Changing the day dropdown no longer runs statistics by itself.**
It used to recompute and save on the spot, which made the "Run" button meaningless for that action. Now the dropdown **only remembers the number of days**: the figures on screen and the "last run" timestamp stay at **the moment you last pressed "Run"** until you press it again. Measured: switching the window from 5 days to 10 days without pressing "Run" ⇒ calls stayed 1,244 → 1,244 and the snapshot time did not change by a single character; pressing "Run" ⇒ 1,270.

**8. When the statistics table is empty, the page now says plainly that this is the plugin's bug.**
The old copy described an empty table as "not scanned yet, it scans automatically at midnight…", pointing people at a normal flow that does not exist. It now states outright: **this table should never be empty — it is a bug in the plugin**, and asks you to send us the message together with the logs.

**9. "Daily statistics" was renamed to "tool-call statistics", and the old data file is migrated read-only.**
The rename removes the misleading hint of daily incrementality. The old `stats-daily.json` is **read** as a data source and is never written to or deleted; the next scan writes the new `tool-usage-stats.json`. Measured: the old file's sha256 is identical before and after (`68f737f0…`) — not one byte changed.

**10. The host version declaration is now present.**
`package.json` declares support for both the `0.2.2` and the `0.2.3` host lines (`engines.dsh`). Starting with `0.2.3` the host applies its own unified login check to every web route and replaced the old gate with a new one, so on that line the host guards this endpoint itself and the plugin adds a second check on top.

**What this release did not verify (and what to discount) — please read this together with the conclusions above**

1. **The desktop app has been clicked through item by item by the user (6 items: statistics produce numbers / changing the dropdown leaves digits alone / pressing "Run" is what changes them / the resident tab's counts follow the run / the empty-table message / no page errors), and the user confirmed "no problems". This was a manual click-through with no automated probe** — no screenshots and no node excerpts; the readings rest on the user's word. The reproducibly-measured side lives in the managed web (WSL) record. See the section "附：桌面端实测（用户本人逐项点过）" at the end of `docs/measurements/2026-12-10-web端实测.md`.
2. **No `0.2.3` host has ever run this on a real machine.** This machine has `0.2.2-rc.5`; `0.2.3` compatibility comes only from reading the host source and from a simulated host. If you are on `0.2.3`, please open the settings page first and confirm it works.
3. **The full `run-all-checks.mjs` only passes 39/51 inside WSL.** Those 12 failures are **environmental, not code**: they need host-side dependencies (such as `schemastery`) that are absent in WSL. On the Windows host the reading is 51/51, and the part that needs no host (the statistics self-check) is 137/137 on Linux.
4. **These numbers are not comparable across machines.** 1,270 / 1,244 / 103 are the accounts of **those 91 session files on that one instance**; a different machine with different sessions will not match. What this release compares is "old implementation vs new implementation, before vs after" on the same machine.

Raw readings in three records: [`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md), [`docs/measurements/2026-12-10-web端实测.md`](./docs/measurements/2026-12-10-web端实测.md) (with screenshots and node excerpts), and the "附：桌面端实测" section at the end of [`docs/measurements/2026-12-10-web端实测.md`](./docs/measurements/2026-12-10-web端实测.md) (desktop: clicked through manually by the user).

## 0.1.0 - 2026-12-09

### 中文

这是本插件的第一个发布版本。它把**发给模型的工具定义**收窄成你真正在用的那些：没勾的工具不再出现在模型眼前，勾着的工具一直可见。默认**全部常驻** —— 装上之后一个工具都不会被收走，收哪些完全由你在设置页决定。

**怎么决定收哪些**：设置页分「调用统计」和「常驻勾选」两个标签页。统计页按插件包列出每个工具被调用了多少次；你据此在勾选页挑出要常驻的。统计**只用来帮你判断**，不参与任何判定 —— 一个工具收不收，只看你有没有勾它。

**收起不等于不能用**：被收起的工具没有消失，用 `tool_visibility_invoke` 按名字直接调用即可，执行仍然走宿主自己的权限、守卫与审批管线；用 `tool_visibility_list` 可以查出被收起的工具叫什么、参数怎么传。调用完它继续处于收起状态，不需要改任何配置。

**分组按插件包**：每个组就是一个真实插件，组标题是**完整包名**（例如 `@nanmicoder/dsh-agent-teams`、`dsh-ops`），与插件市场列表显示的名字一致。认不出归属的工具单独收进「独立工具」组，组头会写明原因。

**列表顺序按调用次数**：包从「不可取消」开始，接着是**有勾选的包**（按包内已勾工具的调用次数之和降序），最后是**一个都没勾的包**（按包内全部工具之和降序）；展开包之后，已勾选的工具在上、未勾选的在下，各自按调用次数降序。顺序**只在打开页面或切回页签时计算一次** —— 勾选、取消、保存都不会让列表重排，避免你一边点一边跳。

**3 个工具锁着、不能收起**：`tool_visibility_list`、`tool_visibility_invoke`、`ask_user_question`。两个元工具锁住，是因为收了就没有「把工具取回来」的通路；`ask_user_question` 锁住，是因为**别的功能靠它确认「你真的点过同意」** —— 它一被收起，你点过的同意就会被当成没点。其余工具勾与不勾都由你决定。

**新出现的工具默认常驻，并且可以改**：设置页有一行「新出现的工具默认：常驻（看得见）/ 收起（看不见）」，默认常驻，只影响之后新出现的工具，已有的勾选一条不变。插件改工具名时，新名字沿用旧名字的状态；判断不了的情况（一次改好几个名字、全新装的插件）**不猜**，而是在设置页把工具标成「可能改过名」，让你自己确认。

**界面语言跟随宿主**：设置页的中英文案放在独立的词条文件里，由宿主的语言设置决定显示哪一种；宿主语言服务不可用时退回内置文案，不会出现空白或词条名。

**四条安全底线写在代码里**：**勾选说了算**、**统计不参与判定**、**被收起来也能调**、**收窄失败就放行**（任何异常一律原样保留全部工具，绝不出现「收了一半把会话弄瘫」）。

**实测读数**：同一台机器、同一批插件，收窄前模型一次请求能看到的工具定义是 204 个 / 258,267 字符（约 73,791 token），收窄后 81 个 / 102,938 字符（约 29,411 token）—— 每轮约省 44,380 token（−60%）。读数取自宿主自己写的请求头与会话归档，不是估算。原始记录见 [`docs/measurements/2026-12-06-tool-visibility-010.md`](./docs/measurements/2026-12-06-tool-visibility-010.md)（2026-12-06 实测）。

### English

This is the first published version of the plugin. It narrows **the tool definitions sent to the model** down to the tools you actually use: tools you did not tick disappear from the model's view, while ticked tools stay visible. Everything is resident **by default** — right after installation nothing is hidden, and what gets narrowed down is decided entirely by you in the settings page.

**How you decide what to hide:** the settings page has two tabs, "Call Stats" and "Resident Selection". The stats tab lists how many times each tool was called, grouped by plugin package; with that in hand you pick the resident ones on the selection tab. Statistics are **only there to help you decide** and never take part in the decision — whether a tool is hidden depends on nothing but whether you ticked it.

**Hidden does not mean unavailable:** a hidden tool is not gone. Call it by name through `tool_visibility_invoke` and the call still runs through the host's own permission, guard and approval pipeline; `tool_visibility_list` tells you what a hidden tool is called and which arguments it takes. After the call it goes back to being hidden, with no configuration change needed.

**Grouped by plugin package:** each group is one real plugin, titled with the **full package name** (for example `@nanmicoder/dsh-agent-teams`, `dsh-ops`), identical to what the plugin market lists. Tools whose owner cannot be determined go into a separate "standalone tools" group whose header explains why.

**Ordered by call volume:** groups start with "cannot be hidden", then **packages with anything ticked** (sorted by the sum of their ticked tools' call counts, descending), then **packages with nothing ticked** (sorted by the sum over all their tools, descending). Inside a group, ticked tools come first (by call count, descending) followed by unticked ones (also descending). The order is computed **once, when you open the page or switch back to the tab** — ticking, unticking and saving never reorder the list, so it does not jump around while you click.

**3 tools are locked and cannot be hidden:** `tool_visibility_list`, `tool_visibility_invoke` and `ask_user_question`. The two meta tools are locked because hiding them would remove the only way to call a hidden tool back; `ask_user_question` is locked because **other features rely on its call record to confirm that you really approved something** — once it is hidden, an approval you gave would be treated as if it never happened. Every other tool is yours to tick or untick.

**Newly appearing tools are resident by default, and that is configurable:** the settings page has a row reading "New tools default to: resident (visible) / hidden (invisible)", resident by default. It only affects tools that appear later; existing ticks do not change. When a plugin renames a tool, the new name inherits the old name's state; cases that cannot be decided (several names changed at once, a brand-new plugin) are **never guessed** — those tools are marked "possibly renamed" for you to confirm.

**The interface language follows the host:** the settings page's Chinese and English copy lives in separate locale files, and the host's language setting decides which one is shown. If the locale service is unavailable, built-in copy is used, so you never see a blank string or a raw key.

**Four safety rules are enforced in code:** **your selection decides**, **statistics never decide**, **hidden tools stay callable**, and **a failed narrowing passes everything through** (any error keeps the full tool list instead of half-narrowing a session).

**Measured numbers:** on one machine with the same set of plugins, the model could see 204 tool definitions / 258,267 characters (about 73,791 tokens) in a single request before narrowing, and 81 tools / 102,938 characters (about 29,411 tokens) after — roughly 44,380 tokens saved per turn (−60%). The readings come from the request headers and session archives the host itself wrote, not from an estimate. Raw record: [`docs/measurements/2026-12-06-tool-visibility-010.md`](./docs/measurements/2026-12-06-tool-visibility-010.md) (measured 2026-12-06).

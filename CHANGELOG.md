中文 / English

# Changelog

本文件记录本插件每一版**用户能看到的变化**，最新一版在最上面。

本版新节的写法是硬规矩：**先写完整中文段落，再写完整英文段落**（不要一句中文一句英文混排），两段说同一件事、数字一致。

## 未发布

### 中文

设置页的分组从「按工具名前缀」改成**按插件包**：每个组就是一个真实插件，组标题是插件名（认识的有中文名），不再是 `cua_driver_native__` 这种前缀。认不出归属的工具单独收进「独立工具」组，组头会写明「这些工具暂时认不出属于哪个插件。可能是插件刚更新过工具名——重启 DSH 后分组会更准」。

常驻判定改成**只看工具名**：勾一个包组，等于把组里每个工具的名字写进收起名单；包和前缀不再参与判定。判断不了归属的时候，你已经勾好的东西也不会受影响。

新出现的工具默认常驻，并且可以在设置页改：设置页多了一行「新出现的工具默认：常驻（看得见）/ 收起（看不见）」，默认常驻，只影响之后新出现的工具，已有的勾选一条不变。插件改工具名时，新名字沿用旧名字的状态（不会因为作者改个名，你的工具就突然不见了）；判断不了的情况（一次改好几个名字、全新装的插件）**不猜**，而是在设置页把工具标成「可能改过名」，让你自己确认。

修掉一个真问题：设置页显示的调用统计，是**打包那一刻**烘进页面的旧快照（实测差了 7 天），磁盘上早就有更新的统计，页面却没去读它。现在页面打开时向宿主现取磁盘上的最新快照，「快照生成于」显示的是真时间；点「统计」算出的结果也会存盘，重新打开设置页能读回上次结果和统计时间。

排行榜加了「已移除」标注和一个筛选按钮：已经不在当前工具表里的工具（比如卸载掉的插件留下的历史调用）会在名字后面标「已移除」；可以切到「当前生效工具」只看现在还在的，切换时会显示「已隐藏 N 个已移除的工具」。如果统计快照只有窗口汇总、没有按天明细，天数下拉框会停用并写明原因——不会拿 7 天的数字冒充你选的 3 天。

删掉了所有老格式兼容：没有老用户，所以不再保留「按前缀或包名换算」的读取分支，配置里只剩「收起哪些工具名」一份名单。

设置页顶部做了压缩：覆盖率、每轮工具数、隐藏数这三个数字，以及「新出现的工具默认」开关，都从列表上方搬到了**列表下方的底部状态条**，列表因此拿到更多高度（可视区域从 420 提到 520）。覆盖率的口径说明压成一句话：「用你上次 <时间> 点「统计」的榜（近 N 天），已排除 N 个已下线工具；分子是已勾工具在这张榜上的调用数。」统计页的说明改成「每天 0 点后才可以统计前一天的数据，当天数据未统计。」这套数字只在「常驻勾选」页出现，切到「调用统计」页就没有。

展开插件包、只勾其中一部分工具时，包名那一行的复选框会显示**半选**（横杠），既不是全选也不是空着——这个状态会跟着一起保存。

### English

The settings page now groups tools **by plugin package** instead of by tool-name prefix. Each group is one real plugin and is titled with the plugin name (with a Chinese label where one is known) rather than a prefix such as `cua_driver_native__`. Tools whose owner cannot be determined are collected into a separate "standalone tools" group, whose header explains that the owning plugin may have just renamed its tools and that a restart will make the grouping more accurate.

Residency is now decided **purely by tool name**: ticking a package group writes each of that group's tool names into the hidden list, and packages and prefixes no longer take part in the decision. If ownership data is wrong or missing, what you already ticked is unaffected.

Newly appearing tools are resident by default, and that is now configurable: the settings page has a new row, "New tools default to: resident (visible) / hidden (invisible)", resident by default. It only affects tools that appear later; existing ticks do not change. When a plugin renames a tool, the new name inherits the old name's state, so an author renaming a tool will not silently make it disappear for you. Cases that cannot be decided (several names changed at once, a brand-new plugin) are **never guessed**: those tools are marked "possibly renamed" in the settings page for you to confirm.

A real bug is fixed: the call statistics shown in the settings page were a snapshot baked into the page at build time (measured seven days stale), while a newer snapshot already existed on disk that the page never read. The page now asks the host for the current on-disk snapshot when it opens, so "snapshot generated at" shows the real time; pressing "Stats" also persists the result, so reopening the page shows the previous result and its timestamp.

The leaderboard gained a "Removed" badge and a filter: tools that are no longer in the current tool table (historical calls left behind by an uninstalled plugin, for example) are badged "Removed", and you can switch to "Current tools" to see only the ones that still exist, with a note reading "N removed tools hidden". If the snapshot only contains a window aggregate rather than per-day detail, the day selector is disabled and says why instead of passing the 7-day figure off as the 3 days you selected.

All legacy compatibility has been removed: there are no existing users, so the read-time conversion from prefixes or package lists is gone and the configuration now holds a single list of hidden tool names.

The top of the settings page has been compressed: the coverage, tools-per-turn and hidden counts, together with the "new tools default" switch, moved from above the list into a **status bar below the list**, giving the list more room to breathe (the visible area went from 420 to 520). The coverage explanation is now a single sentence: "From the board of your last 'Stats' run (<time>, last N days), excluding N removed tools; the numerator is the checked tools' call count on that board." The note on the stats pane now reads "A day's data becomes available only after 00:00 the next day; today is not counted yet." These figures appear only on the residency tab and are absent from the call-stats tab.

When a package is expanded and only some of its tools are ticked, the checkbox next to the package name shows a **partial** state (a dash) rather than fully ticked or empty, and that state is saved along with the selection.

## 0.1.0 - 2026-12-05

### 中文

这是本插件的第一个版本（0.1.0）。它按**你在设置页勾选的名单**把工具收窄：没勾的工具不再出现在模型眼前，勾着的（按**工具名前缀**或**单个工具名**勾）一直可见。默认**全部常驻** —— 装上之后一个工具都不会被收走，收哪些完全由你在设置页决定。

被收起的工具**没有消失**：用 `tool_visibility_invoke` 按名字直接调用即可，执行仍然走宿主自己的权限、守卫与审批管线；用 `tool_visibility_list` 可以查出被收起的工具叫什么、参数怎么传。

设置页在宿主设置里的「工具可见性」一栏，分「调用统计」与「常驻勾选」两个标签页：常驻名单按工具名前缀分组，组可以展开逐个取消，组勾选框带半选态；调用次数统计只用来显示，**不参与判定**。

设置页上有 **3 个工具**锁着、不让收起：`tool_visibility_list`、`tool_visibility_invoke`、`ask_user_question`。这 3 个都标着「基础能力 · 不可收起」，勾选框是灰的 —— 你取消不了它们，锁的优先级高于你自己的勾选名单。两个元工具锁住，是因为收了就没有「把工具取回来」的通路；`ask_user_question` 锁住，是因为**别的功能靠它确认「你真的点过同意」**，它一被收起，你点过的同意就会被当成没点。其余的工具，勾与不勾都由你决定。

去掉了「主代理收起 `edit` / `write`」这条特殊规则：`mainAgentReadOnly` 的默认值从 `true` 改成 `false`，`mainAgentHidden` 的默认值改成空列表 —— **主代理现在能直接看到 `edit` / `write`**，改文件不用再派给子代理。这两个键都**保留着**：需要的话，可以自己把这条开关再打开。

四条安全底线写在代码里：**勾选说了算**、**统计不参与判定**、**被收起来也能调**、**收窄失败就放行**（任何异常一律原样保留全部工具，绝不出现「收了一半把会话弄瘫」）。

同一台机器、同一批插件的实测读数：收窄前 204 个工具 / 258,267 字符（约 73,791 token），收窄后 81 个工具 / 102,938 字符（约 29,411 token），每轮约省 44,380 token（−60%）。

发布前修掉的五个问题，都是「你在设置页看到的」和「实际生效的」不一致：

**在设置页取消勾选后重新打开，那批工具又显示成勾上。** 原因是设置页读的是它自己那份旧快照，而真正判定常驻读的是宿主的权威配置 —— 两份数据各说各话。现在设置页改读宿主的权威配置，显示与实际一致。

**保存之后下一轮不生效。** 你在设置页点保存，配置确实改了，但插件判断「要不要重新算一遍常驻名单」时只看了「你装了哪些工具」，没看「你勾了什么」—— 工具没增减，它就认为情况没变、接着用上一轮的结果。现在它把勾选名单也算进判断，你一改配置，下一轮就重新算。

**从没配过的新机器上，界面与实际相反。** 两个名单都空时，设置页把它读成「一个都没选」，判定层把它读成「从没配过、默认全部常驻」。现在两边共用同一份判定实现，答案一致。

**一个名单选了「全选」，会连另一个名单的工具一起带成常驻。** 包这一类全选时，连工具这一类（哪怕一个都没勾）也判成常驻，连本机不存在的工具名都说常驻。现在按类内口径判，全选只影响自己那一类。

**代理调用被收起的工具后，会多出一条「下次先查清单」的提示。** 既然模型已经记住了该工具，直接调更省 token，那条提示是白烧。现在静默放行，不再多嘴。

### English

This is the first version of the plugin (0.1.0). It narrows tools down to the list **you tick in the settings page**: tools you did not tick disappear from the model's view, while ticked ones — ticked by **tool-name prefix** or by **individual tool name** — stay visible. Everything is resident **by default**: right after installation nothing is hidden, and what gets narrowed down is decided entirely by you in the settings page.

Hidden tools are **not gone**: call them by name through `tool_visibility_invoke` and the call still runs through the host's own permission, guard and approval pipeline; use `tool_visibility_list` to find out what a hidden tool is called and which arguments it takes.

The settings page lives under "Tool Visibility" in the host's settings, split into two tabs: "Call Stats" and "Resident Selection". The resident list is grouped by tool-name prefix; each group can be expanded to uncheck tools one by one, and a group checkbox shows a half-selected state. Call statistics are display-only and **never take part in the decision**.

3 tools are locked in the settings page and cannot be hidden: `tool_visibility_list`, `tool_visibility_invoke` and `ask_user_question`. All 3 are marked "Core capability · cannot be hidden" and their checkboxes are greyed out — you cannot untick them, and the lock outranks your own tick list. The two meta tools are locked because hiding them would remove the only way to call a hidden tool back; `ask_user_question` is locked because **other features rely on its call record to confirm that you really approved something** — once it is hidden, a click you made would still be treated as if it never happened. Every other tool is yours to tick or untick freely.

The special rule that hid `edit` / `write` from the main agent is gone: `mainAgentReadOnly` now defaults to `false` instead of `true`, and `mainAgentHidden` now defaults to an empty list — **the main agent can see `edit` / `write` directly**, so editing a file no longer requires delegating to a sub-agent. Both keys are **kept**: if you want that behaviour back, you can switch the toggle on yourself.

Four safety rules are enforced in code: **your selection decides**, **statistics never decide**, **hidden tools stay callable**, and **a failed narrowing passes everything through** (any error keeps the full tool list instead of half-narrowing a session).

Measured on one machine with the same set of plugins: before narrowing 204 tools / 258,267 characters (about 73,791 tokens), after narrowing 81 tools / 102,938 characters (about 29,411 tokens) — roughly 44,380 tokens saved per turn (−60%).

Five problems were fixed before release, all of them cases where "what you see in the settings page" and "what actually takes effect" disagreed:

**After unticking tools in the settings page and reopening it, those tools showed up ticked again.** The settings page was reading its own stale snapshot, while the decision of what stays resident read the host's authoritative config — two sources telling different stories. The page now reads the host's authoritative config, so what it shows matches what actually happens.

**Saving did not take effect on the next turn.** When you hit save the config really did change, but the plugin decided "should I recompute the resident list?" by looking only at which tools are installed, not at what you ticked — with no tools added or removed it concluded nothing had changed and kept using the previous turn's result. It now counts your tick lists in that decision too, so the moment you change the config the next turn recomputes.

**On a fresh machine that was never configured, the page and reality were opposite.** With both lists empty, the settings page read it as "nothing selected", while the decision layer read it as "never configured, everything resident by default". Both sides now share one implementation, so they give the same answer.

**Selecting "all" in one list dragged the other list's tools into resident as well.** When the packages list was set to all, tools in the tools list (even with none ticked) were also judged resident — even tool names that do not exist on the machine. Each list is now judged within its own category, so "all" only affects its own list.

**Calling a hidden tool through the proxy added a hint saying "check the list next time".** Since the model already remembers the tool, calling it directly is cheaper, and that hint was wasted tokens. It now passes through silently.

中文 / English

# Changelog

本文件记录本插件每一版**用户能看到的变化**，最新一版在最上面。

本版新节的写法是硬规矩：**先写完整中文段落，再写完整英文段落**（不要一句中文一句英文混排），两段说同一件事、数字一致。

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

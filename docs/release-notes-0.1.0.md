中文 / English

## 中文

这个插件解决一个很具体的问题：**模型每一轮都能看见几十上百个工具定义，而你实际只用其中几个。**

装上之后，它把发给模型的工具清单收窄成**你勾选的那些**。没勾的不再出现，勾着的一直在。默认全部保留——装上之后一个工具都不会被收走，收哪些完全由你在设置页决定。

**怎么知道该收哪些**：设置页的「调用统计」按插件包列出每个工具被调用了多少次，你照着在「常驻勾选」里挑。列表也按调用次数排：用得多的包在上面，一个都没勾的包沉到底部（哪怕它总共被调用过很多次）。顺序只在打开页面时算一次，你一边勾一边改，列表不会跳来跳去。

**收起的工具没有消失**：直接按名字调用它就行（`tool_visibility_invoke`），执行仍然走宿主自己的权限、守卫与审批；调完它继续处于收起状态，不用改配置。

**几个设计上的取舍**：
- 统计**只用来帮你判断**，不参与任何判定——一个工具收不收，只看你有没有勾它。
- 有 3 个工具锁着、不能收起：两个是本插件自己的（收了就没有把工具调回来的通路），一个是「询问用户」（别的功能靠它的调用记录确认你真的点过同意）。
- 任何异常一律**原样放行**：宁可一个都不收，也不会出现「收了一半把会话弄瘫」。
- 分组按**真实插件包**：组标题就是完整包名（例如 `@nanmicoder/dsh-agent-teams`、`dsh-ops`），跟插件市场显示的一致。认不出归属的工具单独收进「独立工具」组并写明原因。
- 界面语言跟随宿主：宿主是中文就中文、英文就英文。

**实测读数**：同一台机器、同一批插件，收窄前模型一次请求能看到的工具定义是 204 个 / 258,267 字符（约 73,791 token），收窄后 81 个 / 102,938 字符（约 29,411 token）——每轮约省 44,380 token。读数取自宿主自己写的请求头与会话归档，不是估算；原始记录在仓库的 `docs/measurements/` 下。

这是第一个发布版本，首次发版前在 Windows 桌面端与 WSL 托管的 `dsh web` 上都做过真机实测（记录见 `docs/measurements/2026-12-09-发版前真机实测桌面与web.md`）。

## English

The plugin solves one concrete problem: **the model can see dozens or hundreds of tool definitions on every turn, while you actually use a handful of them.**

Once installed, it narrows the tool list sent to the model down to **the ones you tick**. What you leave unticked stops showing up; what you tick stays. Everything stays resident by default — right after installation nothing is taken away, and what gets narrowed down is decided entirely by you in the settings page.

**How you know what to hide:** the "Call Stats" tab lists how many times each tool was called, grouped by plugin package; you pick the resident ones on the "Resident Selection" tab with that in hand. The list itself is ordered by call volume too: the packages you use most sit at the top, and packages with nothing ticked sink to the bottom — even if they were called a lot in total. The order is computed once when the page opens, so the list does not jump around while you click.

**Hidden tools are not gone:** call one by name through `tool_visibility_invoke` and the call still runs through the host's own permission, guard and approval pipeline; afterwards it goes back to being hidden, with no configuration change.

**A few deliberate trade-offs:**
- Statistics are **only there to help you decide** and never take part in the decision — whether a tool is hidden depends on nothing but whether you ticked it.
- 3 tools are locked and cannot be hidden: two are this plugin's own (hiding them would remove the only way to call a hidden tool back), and one is the "ask user" tool (other features rely on its call record to confirm that you really approved something).
- Any failure **passes the full list through**: better to hide nothing than to half-narrow a session.
- Groups are **real plugin packages**: the group title is the full package name (for example `@nanmicoder/dsh-agent-teams`, `dsh-ops`), identical to what the plugin market shows. Tools whose owner cannot be determined go into a separate "standalone tools" group that explains why.
- The interface language follows the host: Chinese host shows Chinese, English host shows English.

**Measured numbers:** on one machine with the same set of plugins, the model could see 204 tool definitions / 258,267 characters (about 73,791 tokens) in a single request before narrowing, and 81 tools / 102,938 characters (about 29,411 tokens) after — roughly 44,380 tokens saved per turn. Readings come from the request headers and session archives the host itself wrote, not from an estimate; the raw records live under `docs/measurements/` in the repository.

This is the first published version. Before this release it was verified on the Windows desktop client and on a WSL-hosted `dsh web` instance (record: `docs/measurements/2026-12-09-发版前真机实测桌面与web.md`).

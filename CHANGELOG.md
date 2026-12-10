中文 / English

# Changelog

本文件记录本插件每一版**用户能看到的变化**，最新一版在最上面。

本版新节的写法是硬规矩：**先写完整中文段落，再写完整英文段落**（不要一句中文一句英文混排），两段说同一件事、数字一致。

## 0.1.1 - 2026-12-10

### 中文

这一版修一个安全问题：**设置页背后的那个网页接口，之前没有接上宿主的登录校验**。任何能访问到宿主端口的人，即使没有登录 DSH，也能读到你的完整设置，还能直接改配置。

这不是理论风险。修复前在真机上用一个**不带任何凭据**的请求打过去，拿到的是 `HTTP 200` 和 33,443 字节的完整设置内容。修复后用同一条命令再打：`HTTP 401`、187 字节、回包里只有一个错误码和一句中文说明，**一个设置字段都没有**；已经登录的正常使用完全不受影响（同样的请求仍是 `200`、33,078 字节，与修复前一致）。

**怎么修的**：不自己造第二套登录，而是去问宿主自己那道准入闸。宿主有两代闸，本版两代都认；两代都没有时一律拒绝——宁可拒绝，不可放行。

**关于宿主版本**：本插件现在声明同时支持宿主 `0.2.2` 与 `0.2.3` 两条线。`0.2.3` 起宿主自己给所有网页接口加了统一的登录校验，同时把老闸换成了新闸，所以在那条线上这道口子由宿主自己守着，插件再叠一道。

**这次没验到的**：`0.2.3` 线的兼容只来自读宿主源码 + 用模拟宿主验证，**没有在任何真实的 `0.2.3` 宿主上跑过**（本机是 `0.2.2-rc.5`）。如果你在 `0.2.3` 上使用，请第一时间打开设置页确认正常。这条同样写在实测记录的「限制」段里。

原始读数见 [`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md)。

### English

This release fixes a security issue: **the HTTP route behind the settings page was not wired into the host's login check**. Anyone who could reach the host's port could read your full settings — and change them — without being logged in.

This was not a theoretical risk. Before the fix, a request carrying no credentials at all returned `HTTP 200` with 33,443 bytes of complete settings on a real machine. After the fix, the same command returns `HTTP 401`, 187 bytes, and a body containing only an error code and one sentence — **no settings field at all**. Logged-in use is unaffected: the same request still returns `200` with 33,078 bytes, identical to before.

**How it was fixed**: rather than inventing a second login, the route now asks the host's own admission gate. The host has two generations of that gate and this release understands both; when neither is present, the route refuses everything — refuse rather than let through.

**About host versions**: the plugin now declares support for both the `0.2.2` and the `0.2.3` host lines. Starting with `0.2.3` the host applies its own unified login check to every web route and replaced the old gate with a new one, so on that line the host guards this endpoint itself and the plugin adds a second check on top.

**What was not verified**: compatibility with the `0.2.3` line comes only from reading the host source and from a simulated host — **it has never run on a real `0.2.3` host** (this machine runs `0.2.2-rc.5`). If you are on `0.2.3`, please open the settings page first and confirm it works. The same caveat is recorded in the limitations section of the measurement record.

Raw readings: [`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md).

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

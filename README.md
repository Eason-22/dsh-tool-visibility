# Tool Visibility (dsh-tool-visibility)

[中文](docs/README.zh.md) | **English**

Current version: 0.1.8

Requires DeepSeek Harness 0.2.2 or newer. The host checks `engines.dsh` with semver's `{ includePrerelease: true }` option (the same `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` call appears in `@deepseek-ai/dsh-app-boot`'s `plugin-compatibility.ts` in 0.3.0-rc.5, 0.4.0-alpha.1 and 0.4.0-alpha.2), so prereleases compare by precedence directly instead of being excluded by node-semver's default rule. The declared range is `engines.dsh` in `package.json` (the authoritative value): the old 0.2.2/0.2.3 lines stay as they were, the 0.3.x segment keeps its lower bound and tightens its upper bound to `<0.4.0-0`, and a new segment `>=0.4.0-alpha.1 <0.4.1-0` is added. Under the host's rule the 0.1.7 declaration already admitted `0.4.0-alpha.1` and `0.4.0-alpha.2` — and every other 0.4.0 prerelease, `0.4.0-alpha.0` included — through the old `>=0.3.0-0 <0.4.0` segment, so the two alphas were not blocked by the version declaration; what the old declaration rejected was the 0.4.0 final release and every later 0.4.x release (declaration too narrow). 0.1.8 widens it to cover 0.4.0 final (with its prereleases from alpha.1 up) and stops there: the tightened `<0.4.0-0` keeps 0.3.x hosts admitted while the old segment no longer incidentally accepts 0.4.0 prereleases, and the new `<0.4.1-0` upper bound rejects `0.4.0-alpha.0`, 0.4.1 prereleases such as `0.4.1-alpha.1`, and every 0.5.0 prerelease such as `0.5.0-alpha.1` and `0.5.0` itself — a plain `<0.5.0` or `<0.4.1` would have admitted `0.5.0-alpha.1` or `0.4.1-alpha.1` under the host's rule. The interface side is picked from the interfaces that exist, never from a version number: on 0.2.x the plugin reads the tool table through `tools.view()`, on 0.3.x and the 0.4.0 line through the registry (`getAll()` / `get()`). Before answering any web request the plugin asks the host one question — "is this request allowed through?" — and that admission gate only exists from 0.2.2; on an older host the routes refuse every request (refuse rather than let through). For 0.4.0-alpha.1/alpha.2 the only host-facing compatibility point to watch is the old dotted Cordis sub-service name `remote.pluginInventory` in the browser client: both alphas still silently normalize the old dot form to the new colon form, whereas the 0.3.x line accepts only the old dot form, so 0.1.8 deliberately keeps it. The alpha.2 `std:timer`, event-options and `agentLoop.create` changes do not affect this plugin. **0.1.8's 0.4.0-alpha compatibility rests on static analysis of the released host packages, the offline deterministic guard, and an isolated headless load smoke test. In that smoke test `@deepseek-ai/dsh` 0.4.0-alpha.1 and 0.4.0-alpha.2 were each installed under an isolated DSH_HOME with a profile linking this source tree, and both hosts loaded plugin 0.1.8 (boot.json: `version=0.1.8`, `enabled=true`, `narrow=true`, `hostLine=registry`, all 8 registrations ok, `restrictFailed=null`, `ownership.ready=true`). The smoke test had no LLM credentials and no Web/settings-page interaction, so `restrictApplied=0`: narrowing was not actually triggered, and the first narrowed request, settings-page UI, routes and browser-side plugin-inventory fetch were not exercised. It is an isolated headless load smoke test only, not full real-host, UI, narrowing or proxy acceptance; `0.4.0-alpha.1` and `0.4.0-alpha.2` remain「未验」(not yet verified) in `docs/platform-matrix.md` for those untested columns. 0.1.4 is the last release verified against the 0.2.x line on a real machine; 0.1.5 onward is maintained and verified on the 0.3.x line.** See [docs/upgrade-host-0.4.0.md](docs/upgrade-host-0.4.0.md). **Host facts as actually installed on this machine (updated 2026-12-27):** the desktop host installed and running here is actually DSH 0.4.0-rc.1 — a release candidate, not the 0.4.0 final release (the user calls it 0.4.0) — and the running host loaded plugin 0.1.8 from the main checkout (the desktop application itself — its `app.asar` and `primary-runtime` — and the installed packages `@deepseek-ai/dsh`, `dsh-app-boot`, `dsh-base`, `dsh-web-app` and `dsh-desktop-host` are all 0.4.0-rc.1; boot.json and runtime.json read `version=0.1.8`, `hostLine=registry`, `restrictFailed=null`, `restrictApplied=41`, `denyCount=189`, `keptCount=38`, `agentsInstalled=6` — the runtime counters are a snapshot read at the load recorded in `loadedAt=2026-12-27T11:36:29.427Z`, change as sessions run and are not fixed values). That is real-machine loading of the current host only; the settings-page wording and the client-manifest/dependency cleanup in this round still need the captain's integration, a host reload and the final Web-side point check. The version gate checked by the offline guard is a separate matter and the `engines.dsh` range is unchanged: the accepted matrix covers `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-alpha.3`, `0.4.0-rc.1` and `0.4.0` final, and rejects 0.4.1 prereleases and every 0.5 release. What was actually loaded: `0.4.0-alpha.1` and `0.4.0-alpha.2` were only isolated headless load smoke tests (boot/registration only, no UI or narrowing); `0.4.0-alpha.3` was not launched separately, so for it only the offline guard's version matrix check exists; `0.4.0-rc.1` is the current real-machine load described above; `0.4.0` final is accepted by the matrix only and is not installed. The old dotted Cordis sub-service key `remote.pluginInventory` stays on purpose: 0.3.x needs the dotted form and 0.4.0-rc.1 still accepts it; it is a migration risk for a future host, not a current failure. The client manifest `package.json` → `dsh.client.inject` no longer declares the removed old settings client package `@deepseek-ai/dsh-client-ui-settings-plugins`; it lists only the four packages actually used (`ui-slots`, `locale`, `ui-settings`, `api-remotes`). The historical one-off script `scripts/fix-client-inject.cjs`, which would have pushed that old declaration back and hardcoded the main checkout's absolute path, has been deleted together with its whitelist exception in `scripts/verify-no-local-paths.mjs` (the other 18 whitelist entries stay).

> In one sentence: **hide the tools you rarely use from the model's view to save tokens, and pull any of them back with a single call when you need it.**

## What problem it solves

After installing a few dozen plugins on one machine, how many tool definitions can the model see in a single request? **Measured before narrowing: 204 tools / 258,267 characters ≈ 73,791 tokens** (median ≈ 1,260 characters per tool).

With this plugin installed (same machine, same set of plugins) the measured numbers are **81 tools / 102,938 characters ≈ 29,411 tokens** — **about 44,380 tokens saved per turn (−60%)**. The readings come from the request headers and session archives the host itself wrote, not from an estimate.

A second problem comes with it: when there are many tools, similarly named ones get mixed up (`xxx_send_user` vs `xxx_send_channel`), and it becomes harder for the model to judge which plugin to use at this step.

## What this plugin does today

1. **Stores tools on demand**: tools **you did not tick** in the settings page are taken out of the model's view to save tokens; they are **not gone** — call them directly by name with `tool_visibility_invoke`, **no need to put them back into the tool table first**.
2. **No phase gating**: the old "triage → troubleshoot → delegate → implement → accept" mechanism that opened tools stage by stage was deleted along with its code. This version does not have that feature.

The boundary between "resident" and "on demand" is decided **by what you tick in the settings page**: **everything is resident by default** (no tool is hidden); in the settings page you tick by **tool-name prefix** (`codekg_` / `ops_` and the like) plus **individual tool names** — ticked ones stay resident, unticked ones get hidden, and you can call a hidden tool on demand with `tool_visibility_invoke`.

⚠️ Three older rules are obsolete — do not read the plugin by them anymore: ① the default is **not** "keep only the four packages `dsh-ops` / `dsh-goal-contract` / `dsh-codekg` / `dsh-tool-visibility`", but **everything resident**; ② residency is ticked **by prefix**, not by plugin package; ③ `create_goal` / `get_goal` / `update_goal` are **not** in the default tick list — with the default all-open they are visible, but as soon as you have saved a selection that ticks something else, they get hidden.

## The four safety rules (the big difference from "aggressive narrowing")

| Rule | Meaning |
| --- | --- |
| **Your selection decides** | Which tools stay resident is decided **only** by what you tick in the settings page — the protect list **no longer guarantees anything** (since 2026-12-04 it is diagnostics only and takes no part in "hide or not"). **If you untick `edit` / `write`, they get hidden.** Exactly **3** tools are locked and cannot be hidden: this plugin's own two meta tools (`tool_visibility_list` / `tool_visibility_invoke`) plus `ask_user_question`. The two meta tools are locked because hiding them would remove the only way to call a hidden tool back; `ask_user_question` is locked because **other features rely on its call record to confirm that you really approved something** — once it is hidden, a click you made would still be treated as if it never happened. (Separately, the host's reserved transport name `run_code` can never be hidden either — but that is a host-level reservation, **not** one of the 3 locked tools.) |
| **Statistics never decide** | Whether a tool stays visible depends only on your selection; a missing / broken / stale statistics file **changes the visibility of nothing**. Statistics are only there to show call counts to you |
| **Hidden tools are still callable** | A hidden tool still executes through `tool_visibility_invoke(name, args)`; the call goes through the host's own pipeline (permissions, guards and approvals are all still applied) — the plugin does not bypass anything |
| **A failed narrowing passes through** | If `restrict` throws, the session cannot be found, or the counts cannot be computed, **nothing is hidden** (the full tool list is kept). There is never a "narrowed halfway and wrecked the session" state |

## Plugin icon

`icon.svg` at the repository root is the original plugin icon chosen by the user (option 9, "toolbox + checkmark"): a transparent-background 36×36 SVG with a blue toolbox, a warm-gold handle and a warm-gold checkmark — the few tools you tick to keep resident out of the whole toolbox. `package.json` exposes it through `exports["./icon"]` (→ `./icon.svg`) and lists it in `files`, so Plugin Manager reads the icon via the `./icon` export. The settings-page navigation entry uses a monochrome line version of the same toolbox + checkmark in `currentColor` (drawn by `createNavIcon`); the old two-slider glyph is gone. The asset, generated artifacts and automated guards are covered below; whether the real Plugin Manager list and settings page actually show the icon on screen has not been checked yet and is left to the captain's point check after integration and host reload. **Update after the final host reload (2026-12-27 evening):** that point check has been completed on the real Web GUI. The Plugin Manager row rendered the icon bytes equal to `icon.svg`, the settings navigation showed the new monochrome toolbox + checkmark, and every resident-group header showed only one checked-call total; raw readings and screenshots are in §8 of [the measurement record](./docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md).

## Installation

```bash
dsh plugin --profile <profile> add dsh-tool-visibility
```

Restart the host once afterwards and it is live.

## Configuration

Everything lives in the plugin's row in `cordis.patch.yml`. **The resident list is not written here** — it is the result of **what you tick in the settings page**, and the plugin only does what you ticked; call-count statistics are for display only and **take no part in the decision**.

| Option | Default | What it does |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `false` = the plugin registers nothing at all (not even its two meta tools) and the host's tool list is passed through unchanged |
| `narrow` | `true` | **The fastest way back**: set it to `false` and everything stays resident, nothing is hidden — no uninstall, no restart |
| `resident` | `[]` | Extra resident list (supports a trailing `*` wildcard) |
| `packageResident` | `true` | Keep whole plugin packages resident: when on, residency is computed per "which plugin package" (see `residentPackages` / `residentTools`); when off there is **no** "fall back to a statistics-based list" path — without per-package residency only the manual list and this plugin's meta tools stay visible, and nearly every other tool gets hidden (to hide nothing at all, set `narrow:false`) |
| `residentPackages` | `[]` | Resident **tool-name prefixes** (`codekg_` / `ops_` and the like, **not package names**); empty = **everything is resident** (not "only those four packages"). This is what the settings page writes |
| `residentTools` | `[]` | Extra individually resident tools; empty = **everything is resident**. `ask_user_question` is just **one** entry in the default tick list, not "the only default resident tool". This is what the settings page writes |
| `dataDir` | `''` | Empty = `<DSH_HOME>/storages/dsh-tool-visibility` (**without** a profile subdirectory) |

> ⚠️ **Removed on 2026-12-05**: `autoPolicy` / `minCalls` / `minSessionRatio` / `dynamic` — these four keys **no longer exist in the code**. They have zero effect on whether a tool is hidden (visibility is decided only by your selection), so configuring them does nothing and only misleads you.

## How to use the settings page

The settings page lives under **"Tool Visibility"** in the host's settings. It has two tabs: **"Call Stats"** and **"Resident Selection · N selected"** — the resident list is decided here.

### 1. Switching tabs

Two tabs at the top: "Call Stats" / "Resident Selection · N selected". Clicking one shows that part below (both parts are on the page, switching is just show/hide, and **your ticked state is not lost**).

### 2. Group headers show the Chinese package name

In "Resident Selection" every group is one row. With a stats result in effect, the header looks like this:

```
Chinese package name · prefix · N tools · n selected · ticked total K calls
```

Without a stats result the header stops after `n selected` and shows no call total.

- **Chinese package name** — the Chinese name is shown when the package can be looked up; **when it cannot, only the prefix is shown** — no package name is invented.
- **prefix** — the tool-name prefix (`codekg_` / `ops_` / …), **this is the unit you tick**.
- **N tools** — the number of tools in the group.
- **n selected** — how many tools in the group are already ticked.
- **ticked total K calls** — shown only when a stats result is in effect: the sum of call counts of the **ticked** tools in the group. The group header no longer shows a separate whole-group total call count: with everything ticked it would repeat the same number, and with a partial tick or nothing ticked it would count tools you did not tick. Call counts on the tool rows, sorting, statistics and visibility rules are unchanged.

### 3. Every row carries its call count

Expand a group and every tool is one row: **tool name** on the left, **call count** on the right, and **owning package** on the line below. Tools with no package ownership form their own group and can be ticked as well.

### 4. One-click tick of the top N

The dropdown has five steps: **10 / 20 / 30 / 40 / 50**.

⚠️ **Get the semantics right**: it ticks the tools ranked **1–N** and **leaves everything else you had ticked individually alone** — it is **not** "keep only the top N and untick the rest". It also **does not save automatically** — you have to press "Save".

### 5. Half-selected state on group checkboxes

When only some tools in a group are ticked, the group checkbox shows a **filled minus sign** (half-selected), not a solid checkmark; clicking it once selects the whole group. Half-selected is **display only** — on save it is never written out as "this whole group is selected".

### 6. The stats table is a snapshot, the selection list is live

- **"Call Stats" is a snapshot** — it is the state at the moment you pressed "Stats", and **it does not update unless you do**.
- **"Resident Selection" is live** — disable or install a plugin and the corresponding tools disappear / appear in the list immediately.
- So the stats column is a **mix of the two**: call counts come from the snapshot, selection state comes from the live list.

## Where the list comes from (you tick it in the settings page)

> **The resident list is decided only by what you tick in the settings page.** Call-count statistics **take no part in the decision** — they only show "how often was this tool called", to help you decide what to tick.

The list is **not hardcoded**, but it is **not decided by a machine either**: in the "Resident Selection" tab you tick by **tool-name prefix** (`codekg_` / `ops_` and the like) plus **individual tool names** — ticked ones stay resident, unticked ones get hidden. **Everything is resident by default** (nothing is hidden).

The stats script is still useful — it turns each tool's **call count**, **number of sessions it appeared in** and **how many characters its definition costs** into a table, shows it in the "Call Stats" tab, and tells you at the bottom of the table "how many tokens this saves":

```bash
node scripts/audit-tools.mjs                 # scan the last 7 days, write policy.json, print the table
node scripts/audit-tools.mjs --days 30       # change the window
node scripts/audit-tools.mjs --dry-run       # only show the table, do not write files
```

The output lands in `<DSH_HOME>/storages/dsh-tool-visibility/policy.json`, which the plugin reads at startup (**only for display**). **Re-run it every one or two weeks** — the statistics go stale after new tools are installed, and the statistics freshness shows up in `runtime.json`.

> Why there is **no** profile subdirectory here: the host process has no reliable `DSH_PROFILE`, so the stats script and the plugin each built their own profile directory and could not read each other's files (this plugin hit exactly that in v0.1.0: the script wrote one path, the plugin read another). Both sides now use the same absolute path, so that kind of silent mismatch cannot happen.

### The tool list is the host's **complete registry** (2026-12-14)

The list the settings page shows is **the host's complete tool registry**, read across **every live session scope** — not just the one session the route happens to borrow:

- The host keeps its tools in **layers**: a **global layer** (what your profile plugins register) plus a **session layer** (the host's own `read` / `pwsh` / `terminal_*` / `job_*` / `present` …, which **only that session has**).
- Borrowing a **subagent** session therefore only ever shows the global layer. The host's session-layer tools were **missing from the page altogether** — you could not search for them, could not tick them, and the stats page even labelled them **"removed"**. Measured on this machine: **114** names on the page vs **147** in the host's registry ⇒ **33 tools invisible** (`pwsh`, `read`, `present`, `job_*`, `terminal_*`, `web_search`, …).
- The page now reads **all live sessions' scopes** plus the global directory ⇒ the list **is** the host's complete registry, name for name.

Two different things live in two different fields — they are never mixed:

| What | Field | What it answers |
| --- | --- | --- |
| **Complete registry** — everything the host has registered right now | `ownership.hostToolNames` | "Does the host still have this tool?" ⇒ the **"removed"** badge |
| **Visible set** — what the host still hands out after narrowing | `ownership.visibleToolNames` | "Can the model see it right now?" |

**Hidden is not removed.** A tool the host still has is never labelled "removed", whether or not you narrowed it away. `scripts/verify-settings-route.mjs` pins both halves: the list must contain everything in the registry (including tools that only exist in another session's scope), and the "removed" badge must be judged by the registry — the mutation self-test (`node scripts/verify-settings-route.mjs --mutate`) breaks each half on purpose and has to go red.

## Where the tools and packages come from (stop guessing, and stop building mapping tables)

> This section is the conclusion of the 2026-12-02 investigation — **copy it and you never have to look it up again**.
> Conclusion first: **ownership can only come from two legs — "scan the plugin source" and "the list the host gives you". Any hand-written mapping table is wrong.**

### Three data sources, each with its own job

| What you need to know | Where it comes from | Caveats |
| --- | --- | --- |
| **Which plugins are enabled** | The host composes a tree by patch layer: `dsh.profile.bundles` in the profile's `package.json` → each bundle's `cordis.patch.yml` → the profile-root `cordis.patch.yml` → any `--patch` overlay | A plugin counts as enabled only when some layer declares it with `- id:` and the final state is not `disabled: true`. **Being installed in `node_modules` is not the same as being wired into the host**: measured on this machine, 360 packages are installed but only 34 are actually enabled |
| **Which tools the model can really see** | Listen to the host's `request/header` event and read `header.tools` | This is the list of tools the host **actually registered** — the only authority. ⚠️ But **the main agent's request header has already been narrowed by this plugin** (it is smaller than the full set), so looking at it alone makes you misjudge your own hidden tools as "never registered". Correct reading: the 48-hour union, **then** filtered by the "is the plugin enabled" rule above |
| **Which package a tool belongs to** | Scan the registration points in that package's source: `ctx.tools.register({...})` / `registerTool(...)` | **This is the only way.** The host does not provide a "tool → package" mapping, so you have to scan it yourself |

### Why a mapping table cannot be used (this is a trap we already fell into)

`lib/packages.js` used to hold four hand-written tables:

| Table | What it was for | Why it is wrong |
| --- | --- | --- |
| ~~`PACKAGE_PREFIX_RULES` / `EXPLICIT_TOOL_PACKAGES` / `PACKAGE_ALIASES`~~ | **Deleted on 2026-12-02** (task-69) | All of them were **guesses**: prefixes get guessed wrong, the explicit table has to be maintained by hand, and the alias table hides "which package is actually running here". The ownership chain now has only one conclusion left: **owner (which package it belongs to)** — when it cannot be computed, the tool is a **standalone tool** (not an anomaly), and it is listed one by one in the standalone-tools group in the settings page |
| `PACKAGE_INFO` | Package name → Chinese name | Affects display only, harmless; but it still has to be maintained as packages come and go |

**The real harm was not the tables themselves, it was their position**: they sat *after* "scan the source" as a **fallback**.
Scan fails → the table silently steps in → the page looks fine → **nobody knows it is wrong**.
The result was that this bug kept coming back, kept being investigated, and could never be fixed.

**The rules now (decided by the user, 2026-12-02):**

1. **Delete the three decision-making tables** (prefix / static / alias); ownership is recognised only from the scan result;
2. **When it cannot be scanned, say so honestly — do not guess**: tools whose ownership cannot be computed are listed as **standalone tools** in the settings page (still tickable, still usable), and **no package name is invented**;
3. Better to show "ownership not found for this tool (standalone tool)" than to show a guessed package name.

> ★ 2026-12-04 (task-18): **the whole "layer" mechanism and the "unmapped" list were deleted**.
> Residency no longer looks at packages either: it is ticked by **tool-name prefix** (`codekg_` / `ops_` / …) ——
> ticking a prefix group = **all** tools with that prefix stay resident; expanding it and unticking a few = only those few are removed.
> Package names that older configurations wrote into `residentPackages` are **converted to prefixes while reading** (never written back to the user's profile file).

### What "host built-in" means

DSH's tools come from two kinds of source:

- **Provided by plugins**: shipped inside a plugin package, registered in the plugin's source — scannable, with clear ownership.
- **Provided by the host itself**: the `create_goal` / `update_goal` / `subagent` / `team_task_*` family. They are there **without any plugin installed**, because they are hard-coded into DSH itself, and **there is no corresponding plugin package**.

So scanning plugin source will **never** find that family — that is not a scan failure, they simply are not in plugins.
They are grouped under "host" (computed at runtime: present in the host tool table and not scannable from any enabled package), **not a hand-written list**.

One-line analogy: plugins are shops in a mall, host built-ins are the mall's own information desk — asking "which shop sells this" will never find an answer, because it is not a shop.

### Self-check commands

```bash
node scripts/audit-tools.mjs --dry-run   # print the current ownership and call statistics
node scripts/verify-ownership-scope.mjs  # ownership self-check (reading rule: must use the host's full tool table)
node scripts/verify-rename-inference.mjs          # rename inference + new-tool default-hidden bookkeeping: rename inheritance, pending/settled persistence, backfill retry, save-source and race guards (the script prints its own assertion count)
node scripts/verify-resident-consistency.mjs      # the settings page and the judgement layer agree tool-by-tool (0 divergence)
node scripts/verify-settings-newtool-ui.mjs       # settings page: "new tools default" switch (resident by default), attribution-missing note only on the solo group, "possibly renamed" badge only when ambiguous is non-empty, and the navigation icon (monochrome toolbox + checkmark in currentColor; old two-slider glyph removed; both generated artifacts checked)
```

The ownership cache lands in `<DSH_HOME>/storages/dsh-tool-visibility/tool-ownership.json`.

## Which tools this plugin registers (two meta tools: list / invoke, structurally unhideable)

This plugin registers **two** meta tools: `tool_visibility_list` (find tools, read their parameter docs) and `tool_visibility_invoke` (call one directly by name).

> **Correction on 2026-12-04**: there used to be a third "status tool"; it was **deleted**. To check status now, look at the reading file on disk — see "Where to look when something goes wrong" below.

**There is no search tool and no "fetch a tool back" action** — a hidden tool is always executed directly through `tool_visibility_invoke`, without putting it back into the tool table first.

### `tool_visibility_list`

Use it to find tools and read their parameter docs. Two forms:

```
tool_visibility_list()                        # A. grouped overview (first group "hidden" lists full names, the rest grouped by plugin package)
tool_visibility_list({ keyword: "screenshot screen" })  # B. detail: one "tool name — what it does" per entry + parameter docs
tool_visibility_list({ keyword: "密钥 vault" })         # B. same idea written in both languages — see the note below
```

- **Without `keyword`** → **grouped overview**: the first group "**hidden**" lists **the full names** of the tools that are **not in your tool list right now but can be called directly** (that is the information the model lacks most); the rest is grouped by **plugin package** (`package (N tools): tool name, tool name, …`), and **tools with no package ownership are grouped by tool-name prefix**. It never dumps a hundred lines at once. You can also pass `package` to look at one plugin package only, and `limit` to cap the number of entries (default 20, max 50).
- **With `keyword`** → **detail**: each entry gives the tool name, a one-line description and the parameter docs (`params: field (required/optional, meaning)…`).

★ **Pass several keywords, and write the same idea in both Chinese and English.** Keywords are split on spaces, Chinese commas, the Chinese enumeration comma, semicolons and slashes, and **any one of them matching counts as a hit**. Tool descriptions are usually written in one language only, so `密钥 vault` finds the `vault_*` tools where `密钥` alone finds nothing. This is a plain BM25 search over tool names, descriptions and package names — Chinese is indexed as character bigrams, so 「知识库」 also matches tools whose description says 「代码知识图谱」.

★ **This is the answer to "how do I know what arguments to pass"**: a hidden tool's parameters are invisible in the tool table, so **look them up here first, do not guess**. On zero hits it says honestly that it found nothing, so you can try another keyword or look at the grouped overview without `keyword`.

### `tool_visibility_invoke`

★ **This is the key to "hidden but still usable"**: execute a tool that is **not in the tool table right now**, by name.

```
tool_visibility_invoke({ tool: "cua_driver_native__click", arguments: { x: 100, y: 200 } })
```

It does **not** execute the tool itself — it hands the call to the host's own pipeline (permissions, guards and approvals are all still applied). Three call shapes are tried as fallbacks, but **the next shape is only used when the tool did not run at all** — a tool that reports its own error (bad arguments, permission denied) stops immediately, and **a side-effecting tool is never run twice**.

### Where to look when something goes wrong

The status tool was deleted on 2026-12-04, so **status is now read from the reading file on disk**:

| File | What is inside |
| --- | --- |
| `<DSH_HOME>/storages/dsh-tool-visibility/runtime.json` | **The only authority on runtime readings**: switches, statistics freshness, how many tools the last narrowing removed, how many tokens that saved (all in the `diagnose` section). Refreshed after every narrowing and every proxied call |
| `<DSH_HOME>/storages/dsh-tool-visibility/boot.json` | Startup snapshot. ⚠️ Its `diagnose` counters are all 0 (nothing has run yet at boot), **do not use it as a runtime reading** |

> Narrowing is **set once per session** (a new session applies it automatically when it is created), not recomputed every turn. So: after changing `policy.json` you need a restart or a new session; if you want to let some tool go in the current session, use `tool_visibility_invoke` — there is **no need** to put it back into the tool table.

## Three tools always stay available

These three tools are marked "Core capability · cannot be hidden" in the settings page, and their checkboxes are greyed out:

- `tool_visibility_list` / `tool_visibility_invoke` — this plugin's own two tools. Hiding them would leave no way to bring a hidden tool back.
- `ask_user_question` — the host's "ask the user" tool. **Other features rely on its call record to confirm that you really approved something**; once it is hidden, a click you made would still be treated as if it never happened. So it has to stay resident.

Apart from these three, every other tool is yours to tick or untick freely.

## Self-checks

All self-checks under `scripts/` run with one command — **the count comes from the script itself** (`node scripts/verify-artifact-freshness.mjs --counts`), never from a number written here:

```bash
node scripts/run-all-checks.mjs            # run them all, report pass/fail per script, print the total at the end
node scripts/run-all-checks.mjs --verbose  # also print each script's output
```

Any script with a non-zero exit code means it did not pass. **The rule: when `verify-host-link` does not pass, you may not claim "the change took effect"** — that means the host is running a different copy.

To run one on its own (the list below is the real contents of `ls scripts/verify-*`, one for one with the files in the repository — a guard checks that name by name):

```bash
node scripts/verify-artifact-freshness.mjs        # the package verdict table baked into the artifact lib/client.js must be detected when stale
node scripts/verify-boot.mjs                      # boot self-check: can the host load this plugin
node scripts/verify-catalog-scope.mjs             # the catalog only lists tools from "this session's tool pool"
node scripts/verify-ci-failure-summary.mjs        # when CI fails, the failure text + environment fingerprint must reach the GitHub job summary (one step tees the log, an always() step writes it)
node scripts/verify-client-load.cjs               # the browser-side artifact lib/client.js loads
node scripts/verify-config-schema.mjs             # guards the trap "the plugin must declare a Config to the host"
node scripts/verify-default-all-resident.mjs      # the factory default must be "all tools resident", and the narrow list must be discoverable
node scripts/verify-diagnostics-contract.mjs     # diagnostics-field contract: every key a reader touches must be in the contract; no silent defaults (?? 0); reading the wrong source section goes red
node scripts/verify-display-order.mjs            # the settings page's display-order snapshot: opening reads the persisted copy (never recomputes, never writes); "Statistics"/"Save" recompute + persist; a data refresh never reorders
node scripts/verify-host-compat.mjs               # host compatibility guard for the 0.4.0 line (alpha.1/.2/.3, rc.1 and 0.4.0 final; offline, semver criterion includePrerelease:true): version-range matrix, client manifest cleanup, dotted remote.pluginInventory kept, no host timer injection / no ctx.on third argument / no agent creation, exact-clause wording checks for README / docs/platform-matrix.md / upgrade doc / CHANGELOG / measurements, the plugin icon asset guard (icon.svg option 9 + exports["./icon"] + files), and the isolated-headless-smoke-done vs full-real-host-acceptance-not-done boundary
node scripts/verify-host-link.mjs                 # the host loads a symlink and that copy's hash matches the repo (precondition for "changes take effect")
node scripts/verify-host-restrict-report.mjs      # the "host refuses to narrow" path and the legacy-field read-time migration: one name that cannot be narrowed must not drag down the whole narrowing
node scripts/verify-host-table-epoch.mjs          # the host tool table "epoch rule" (never take a sub-agent's narrow table as authoritative)
node scripts/verify-inventory.mjs                 # the plugin package list in the settings page uses the host's live list, degrading safely when it cannot be fetched
node scripts/verify-known-runtime-publishers.mjs  # the tool names read at runtime still match the package's own source
node scripts/verify-list-hidden.mjs               # the two lifelines of tool_visibility_list (it can list hidden tools)
node scripts/verify-live-narrow.mjs               # real-machine narrowing evidence (read-only): runtime.json + session archives
node scripts/verify-lock-ask-user-question.mjs     # "ask_user_question is locked": the lock beats the user's list, the settings page greys it out
node scripts/verify-lock-scope.mjs                # "lock scope": the lock is exactly 3 (the two meta tools + ask_user_question); edit / write / todo_write / skill are not locked
node scripts/verify-main-agent-default.mjs         # "main agent read-only" is off by default: the main agent sees edit / write directly, and the toggle is still there
node scripts/verify-no-local-paths.mjs           # no local absolute paths / usernames / ports / profile names in the repo scripts (this plugin ships to a market)
node scripts/verify-narrow.mjs                    # narrowing self-check: verified on the path that actually takes effect
node scripts/verify-ownership-live.mjs            # "dead mapping" self-check (guards against a stale mapping table)
node scripts/verify-ownership-scope.mjs           # the ownership table must use the host's full tool table (reading rule)
node scripts/verify-package-existence.mjs         # the settings page's "package existence" criterion
node scripts/verify-package-names.mjs             # every plugin package has a Chinese name (table → description → package name, three-tier fallback)
node scripts/verify-package-origin.mjs            # ownership detection also recognises tools a plugin exports as a string array; three filters must all hold (rather miss than misattribute)
node scripts/verify-packages.mjs                  # pure logic for per-package residency + the main agent's hidden list
node scripts/verify-phase-removal.mjs             # not a single trace of the old "phase gating" mechanism may remain
node scripts/verify-policy.mjs                    # policy layer pure logic: who stays resident, who is on demand — is it decided correctly
node scripts/verify-profile-overlay.mjs           # the profile overlay cordis.patch.yml can be loaded by the host safely
node scripts/verify-protect-breakdown.mjs         # the protect-list breakdown in diagnostics says the same thing as the real behaviour
node scripts/verify-protect-list.mjs              # no dead names in the protect list (silently stale after a rename)
node scripts/verify-protect.mjs                   # self-check for the protect list's diagnostics breakdown
node scripts/verify-proxy-channel.mjs             # the "proxy channel" regression guard (the proxy must not lock itself out)
node scripts/verify-realtime-restrict.mjs         # when the plugin is enabled/disabled at runtime, the narrowing criterion keeps up
node scripts/verify-rename-inference.mjs          # rename inference + new-tool default-hidden bookkeeping: rename inheritance, pending/settled persistence, backfill retry, save-source and race guards (the script prints its own assertion count)
node scripts/verify-resident-consistency.mjs      # the settings page and the judgement layer agree tool-by-tool (0 divergence)
node scripts/verify-removed-tools.mjs             # deleted tools (tool_search / tool_visibility_search / tool_visibility_inspect) really are not registered
node scripts/verify-route-admit.mjs               # the host admission gate: a request with no session is refused and nothing is written; no gate at all means 503; removing the gate turns these red
node scripts/verify-route-guard.mjs              # the host-side route's "tool name validation" self-check
node scripts/verify-root-cause-ledger.mjs         # root-cause ledger: every RC-id cited in the code must exist in the ledger, and its evidence file must exist
node scripts/verify-save-fallback.mjs             # the local fallback config.json can be saved and read back
node scripts/verify-save-guard.mjs                # save guard self-check
node scripts/verify-save-reason.mjs               # when saving fails, the reason says which link broke
node scripts/verify-selftest-isolation.mjs        # self-check isolation: after every self-check runs, the production directory is byte-for-byte unchanged
node scripts/verify-settings-newtool-ui.mjs       # settings page: "new tools default" switch (resident by default), attribution-missing note only on the solo group, "possibly renamed" badge only when ambiguous is non-empty, and the navigation icon (monochrome toolbox + checkmark in currentColor; old two-slider glyph removed; both generated artifacts checked)
node scripts/verify-settings-count.mjs            # settings page "counts": is the tool count on a package row correct
node scripts/verify-settings-groups.mjs           # settings page groups by prefix, groups expand for per-tool untick, list comes from the host tool table
node scripts/verify-settings-route.mjs            # the host-side settings route really registers with webServer; the tool list is the host's COMPLETE registry (all live session scopes) and the narrowed visible set is a separate field
node scripts/verify-stats-filter-ui.mjs            # leaderboard: the "removed" badge + the all-tools / current-tools filter
node scripts/verify-source-identity.mjs           # the host must be running the bytes we are verifying (plugin self-computes sha256 of its own sources; mismatch ⇒ "restart first")
node scripts/verify-stats-source.mjs               # the stats must come from the on-disk snapshot (not the one baked into the artifact); results persist and are readable on reopen
node scripts/verify-stats-daily.mjs                # per-day detail (10 days) + bookmark-style incremental scan: rescanning the same session must not double-count
node scripts/verify-stats-daily-ui.mjs             # settings page per-day stats: the day dropdown is usable again, "N days" means "N whole days counting back from yesterday", today is not counted, and yesterday's numbers are never faked as today's
node scripts/verify-status-schema.mjs             # tool return values must not contain null (the host's schema is strict)
node scripts/verify-syntax.mjs                    # the three key source files can be parsed by Node (node --check)
node scripts/verify-ui-consistency.mjs            # display-layer guard (what the page shows and what actually happens say the same thing)
node scripts/verify-volatile-form.mjs             # validate this plugin's declared Config with the host's real volatileForm
```

## Known limits (stated honestly)

- **The capability catalog hangs in the system-prompt section, not as a one-shot prompt inside the conversation**. The "one-shot prompt" (putting a "there are N tools not shown" line into the conversation) was **deleted entirely** — conversations get compressed into an eight-part summary and no part of that summary keeps the list of available tools, so one compression makes it disappear forever. It now hangs in the **system-prompt section** as `## Hidden tools (capability catalog, N in total)`: the system prompt is not compressed and is **re-rendered every turn**. It contains **only a text list** (tool names + capability descriptions); **the tools themselves never enter the context**.
- **There is a settings page**, under "Tool Visibility" in the host's settings, with two tabs, "Call Stats" / "Resident Selection" (see "How to use the settings page" above). The reading file `runtime.json` on disk is still the only authority on runtime readings (see "Where to look when something goes wrong").
- **The statistics measure "call count in the last N days"** — the per-day window counts back from **yesterday** and **does not include the current day** (a day is only counted after midnight), so a tool not being used this week does not mean it will never be used, which is exactly why a hidden tool can still be pulled back with a single call. Statistics are for display only and take no part in the decision.
- **The narrowing state follows the session**: a new session applies the **current selection** once; after a restart it is re-decided from the **current selection**. This is deliberate — not writing the "narrowing result" to disk means there is never a state like "installing the plugin permanently changed the tool set" that is hard to roll back.
### "Only one snapshot per data directory" — what that means when two instances share one (2026-12-14)

The first-paint snapshot the settings page reads (`settings-snapshot.json`) exists **once per data
directory** (decided by the user: no per-instance slots, no "keep the last N"). That implies one
constraint worth knowing:

- When **two instances share one data directory** (e.g. the desktop host and a local `dsh web` on the
  same machine), both write the **same file**. The rule is "do not overwrite a snapshot written by
  **another process** while it is still fresh" ⇒ two **different processes** never overwrite each
  other ⇒ the snapshot is not rewritten on every settings-page open.
- The cost (stated plainly; it only applies to another process): the file belongs to whichever
  **other process** wrote it first ⇒ while that process is still running, this instance rebuilds on
  every open (the slow path: compute it live, then answer) and never hits that snapshot; it takes the
  file over once that process is gone (the snapshot has gone stale).
- The rule reads the instance id (shape: `<pid>@<started-at>#<seq>`):
  · **Same pid** ⇒ same process (another route instance in this process, or the previous module
    instance left behind when the host swapped the plugin) ⇒ it **may take over immediately**,
    regardless of the start time or the snapshot's age (within one process both sides read the same
    tool table, so taking it over keeps the same data);
  · **Different pid** ⇒ decided by the snapshot's **age**: still fresh (≤ 5 minutes) ⇒ treat that
    process as alive ⇒ do not overwrite; stale ⇒ treat it as gone ⇒ take over.
  In one sentence: **"do not overwrite" only ever applies to another process; within the same
  process it is always a takeover.**
- The snapshot stores **only the tool table**; configuration values are always asked live from the host
  ⇒ reopening never shows stale values.

### One class of tools the plugin **cannot see** (the approach decided by the user)

Some plugins (typically `dsh-ops`) build their tool names at **runtime** by concatenating a prefix and a name, so the source contains no whole-string literal such as
`ops_bash`. Worse: these tools are usable but appear in **no enumerable tool list** (`restrictableNames` / `schemas` / the plugin's own listening files do not have them) — `dsh-ops`'s own comment says
`ops_bash lands in the Agent's own layer`.

The consequence: the ownership system cannot get their names, so **no "infer it from the name" approach has anything to work on**.
In the settings page, such a plugin shows up as "0 tools".

**How this plugin handles it** (`lib/tool-ownership.js`):

1. **It only applies when the host really has that package installed** (`enabled === true`). Not installed ⇒ it is not mentioned at all and
   no entry is faked. So "another person using it" does not break: on their machine it is either installed (this mechanism applies) or
   not (nothing is shown).
2. **The names are read from that package's own source at runtime** — this plugin keeps **no list of tool names**:
   what it uses is what that package itself exports (`NATIVE_FILE_TOOLS` + `IN_PROCESS_TOOLS` + `DISCOVERY_TOOL_NAME` in
   `lib/capabilities/registry.js`, each equal to `TOOL_PREFIX` + the bare name).
   ⇒ When that package adds or renames a tool, this plugin follows **by itself**; there is nothing here to update by hand.
3. **If it cannot be read** (not installed / the structure changed after an upgrade / the file is unreadable) ⇒ that package is
   **skipped**: it is not listed at all, nothing is faked, and no other package is affected.
4. **One honest limitation**:
   - This is what the **source declares**. The plugin publishes its tools on demand per session/preset, and this machine currently publishes only a subset of them
     (measured: 5). So the settings page showing "this plugin declares 18 tools" is **not** "you can call 18 right now".

To add another package of this kind: add only its **package name** to `RUNTIME_PUBLISHER_PACKAGES` in `lib/tool-ownership.js` — the tool names come from that package itself, so there is no tool list to write down.

### Which packages count as "official" (decided by the **author identifier**, not by a list)

`describePackage()` returns an `official` flag per package. It is decided by **one** rule: **the package name starts with `@deepseek-ai/`**.

- **No list is maintained here any more.** There used to be a hand-copied list of the official bundles (copied out of the host's
  `@deepseek-ai/dsh-official-bundles` on 2026-12-01); it could not keep up with DSH upgrades — a newly shipped official package was
  simply not recognized, and nothing noticed. Now the rule *is* the answer: when a host upgrade brings in a new official package, it is
  recognized **automatically**, and no file has to be touched.
- **Why the scope prefix is reliable**: an npm scope (`@deepseek-ai/`) is controlled at the **account** level — only the holder of that
  scope can publish under it, so a third party can neither publish nor squat that prefix. "Carries the prefix" = "published by the official author".
- **What stays unmarked**: a package the official author publishes **without** that prefix (other plugins in the ecosystem) is not marked
  official. That does not mean it is problematic or risky — the flag only says "published by the official author".
- **Bare names no longer count.** A name with the scope stripped off (`dsh-cua-bundle` instead of `@deepseek-ai/dsh-cua-bundle`)
  is **not** official any more — otherwise a third-party package with the same bare name would be marked official by mistake.

The self-check `scripts/verify-packages.mjs` pins this down: it compares the old list-based verdict with the new rule **package by package**
(the old implementation is read from the git history, not copied into the script), and it fails if any package that used to be marked
official loses that mark.

## How to verify this plugin (constraints on real testing)

When you have changed this plugin and want to prove "the tools really work", follow the two rules below — the goal is **to prove the plugin works normally**, not to use the user's machine as a test ground:

1. **Only test the common tools of third-party plugins** (`skill`, computer control and the like) instead of sweeping every tool. A few common samples are enough to judge "is the narrowing / call channel broken"; a full sweep is slow and touches things it should not.
2. **For tools with side effects, stop once you have proven "the call was delivered"**. The criterion must distinguish two kinds of error:
   - `unknown tool` / `tool not found` ⇒ **the call channel is broken**, and that is what needs fixing;
   - the tool reporting its own argument or permission error ⇒ **the channel is fine**, the plugin is not at fault.

   Do not actually perform the action: do not write the clipboard, do not click a window, do not type, do not start or stop apps.

Why these two rules cannot be skipped: the point of real testing is **to assign responsibility to the plugin**. Side effects pollute the user's environment and make "who did it" unclear.

### Test temp directories and the coverage guard (2026-12-27)

Every self-check script and test entry calls the vendored `dsh-test-sandbox` (`createSandbox`) **inside the process itself** before creating any temporary directory. TEMP/TMP/TMPDIR are then redirected into a per-run root under `~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>/os-temp/`, which is removed as a whole on normal exit, assertion failure and termination signals. Running the shared CLI launcher is fine, but correctness does not depend on a caller remembering to do so.

`node scripts/check-sandbox-coverage.mjs --selftest` is the regression guard for that rule. It runs under both the local full check (`scripts/run-all-checks.mjs`) **and the CI self-check script** (`.github/scripts/run-ci-checks.sh`). In a clean checkout with no extra registered worktrees the worktree audit reports the main tree only (zero additional registered worktrees) and passes; the concrete count and names are informational only. The guard performs three audits and a set of negative self-tests on throwaway copies in the sandbox:

1. **Entries** (`scripts/**`, `test/**`, `docs/prove-q1.mjs` when present): the first code-level temporary-directory/file touch must come after a `createSandbox(...)` call whose binding is actually imported from the vendored `test/support/dsh-test-sandbox/index.mjs` (static `import { createSandbox[ as X] }`, namespace import, or dynamic `import(...)` of a URL proven to derive from that vendored path). A local function or const/arrow stub with the same name, a call after a shadowing declaration, comments and string literals do not count; an `import` without a call also fails. The guard detects the real temporary API surface rather than a spelling list: `mkdtemp`/`mkdtempSync`; `tmpdir()` from any `os` import form (named or aliased import, namespace/default import, `require('os')`, dynamic import); directory creation such as `fs.mkdirSync`, `fs.mkdir`, `fsp.mkdir`, `fs.promises.mkdir` or named imports; and file writes/opens/streams/copies/renames such as `fs.writeFileSync`, `fs.writeFile`, `fs.createWriteStream`, `open*`, `copyFile*`, `rename*` when the target is linked to `os.tmpdir()`, `require('os').tmpdir()`, `process.env.TEMP`/`TMP`/`TMPDIR` (direct, destructured or passed through a local variable), or another tainted temp root. Ordinary `fs.mkdirSync` of a non-TEMP directory and commented-out or quoted spellings do not produce a finding.
2. **Production `lib/**`**: any temporary-directory creation or TEMP-root use must be listed in `RUNTIME_TMP_EXCEPTIONS`. The only reviewed runtime exception is `lib/policy.js` `loadProtectedTools()`: it creates a `dt-protect-*` directory in the OS temp directory, uses it only for ownership intermediate data, and removes it with `fs.rmSync(tmpDir, { recursive: true, force: true })` in `finally`. The registry entry must still match a real call, must keep that cleanup, and any new unreviewed creation or TEMP-root use in `lib` fails the guard. **Runtime policy (reviewed option b, production `lib` unchanged):** one reviewed exception, `dt-protect-*`, is allowed at runtime; its normal path is removed whole in `finally` with zero residue. Crash residue (only when the host process crashes or is force-killed) is covered by the sweep/cleanup policy: a residual candidate is a directory directly under the real OS user temp directory (not the sandbox run root's `os-temp`) whose name matches `^dt-protect-[A-Za-z0-9]{6}$`; a normal call adds none before/after and none exists during a live call. Only a matching, pre-existing directory whose creating process is no longer alive (and is past the safety age) is treated as an orphan candidate; entries not matching that prefix are never classified as this exception, and cleanup moves or deletes only such candidates (same volume, restorable or explicit cleanup), never a wildcard sweep of other temp entries. `test/sandbox-cleanup.test.mjs` additionally calls `loadProtectedTools()` for real inside the shared sandbox and checks that no `dt-protect-*` entry remains and the real user Temp gains nothing. The guard never asks production code to import test-only sandbox code.
3. **All registered worktrees** (`git worktree list --porcelain`): every registered checkout other than the current tree is scanned with the same entry and `lib` rules. A clean copy that already contains the shared-sandbox integration passes; a stale copy that can still execute unguarded verification scripts (for example one recreated from an old branch) fails and is named together with its branch, HEAD and offending files. Retire unused clean copies with `git worktree remove` (no force) so their branch ref stays available; archive uncommitted work before moving a dirty copy, then prune the registration. The guard only reads worktrees; it never deletes or modifies them. The unit test only asserts `注册 worktrees 违规：0 个` and that every listed registered worktree is `[过]` or `[跳过]`; the concrete worktree list is printed as information, not as a machine-specific assertion.

The required negative cases — reintroducing a raw `mkdtempSync(path.join(os.tmpdir(), ...))` in a script or in `lib`, writing to `process.env.TEMP`, a named-import `tmpdir` plus `mkdirSync`, a same-name local `createSandbox` stub, removing the `finally` cleanup, bypassing a reviewed prefix, and registering a legacy-branch worktree — are all exercised as real CLI runs with a non-zero exit code expected (memory + disk cases). No test writes to the real user Temp directory.

**Known static-guard limits:** this is a static source guard, not an OS-level sandbox. It does not detect a trusted `createSandbox` call whose failure is swallowed by `try`/`catch` (the script could continue and write to the real temp directory if sandbox creation failed), nor a trusted call placed in a helper that only runs later while top-level code creates temp files first (textual order alone passes). The strong evidence remains the independent real runs and the CI self-check suite; do not read this guard as a complete runtime isolation guarantee.

## Measurements

Every number quoted in this README, in `CHANGELOG.md` and in the release notes — tokens saved, how many packages were scanned, real-machine readings — comes from a record file under [`docs/measurements/`](./docs/measurements/). That directory has its own [README](./docs/measurements/README.md) describing what a record must contain (date, version, environment, the exact criterion, the raw output, the conclusion, what was *not* covered).

If you ever see a number here that you cannot trace to a file in that directory, treat it as stale and say so — a figure without a record is worse than no figure at all.

### What has actually been measured

| What was verified | Conclusion | Record |
|---|---|---|
| Installing a brand-new local probe plugin through the real Web plugin page (desktop host DSH 0.3.0-rc.5, release 0.1.8): its never-before-seen tool was hidden on first appearance, written into the profile's hidden-tools list once, stayed hidden in a later agent round, and remained callable through the proxy; Web UI uninstall + cleanup were also checked | **Passed** for this single-plugin Web test. The transient `pending` state before write confirmation was not sampled live; write failure, concurrent saves, rename/restart persistence, alpha hosts and other install sources are not claimed by this record | [2026-12-27-0.1.8 Web install new tool](./docs/measurements/2026-12-27-0.1.8-网页端安装新插件验证.md) |
| The settings route rejects requests that carry no host session, and still serves requests that do | **Passed** on a real host (`0.2.2-rc.5`). **Not verified on a real 0.2.3 host** — that version line is covered only by source reading + a simulated host | [2026-12-10-网页接口鉴权门锁](./docs/measurements/2026-12-10-网页接口鉴权门锁.md) |
| Late-arriving hidden tools no longer show up in the first request after a session wakes (desktop DSH 0.3.x real host), plus a full hosted-web UI pass (WSL, DSH 0.2.x view line: open panel, toggle off, save, reject bad requests, restore), release 0.1.7 | **Passed** (screenshots + snapshot node text recorded for the web pass; the earlier read-only probe's screenshots timed out and are kept only as history) | [2026-12-15-0.1.7-真机验证](./docs/measurements/2026-12-15-0.1.7-真机验证.md) |
| Diagnostics contract split into boot/runtime snapshots, "requires a local host" checks skipped with a reason instead of faked red, self-check count read from disk instead of hard-coded in docs -- release 0.1.6 (no behaviour change) | **Passed** (code-level checks) | [2026-12-13-0.1.6-交付验证](./docs/measurements/2026-12-13-0.1.6-交付验证.md) |
| Settings page, stats page, narrowing and proxy channel on the desktop app (DSH 0.3.0-rc.1) and on a hosted web instance (0.2.2-rc.2), release 0.1.5 | **Passed** | [2026-12-13-桌面0.3验证](./docs/measurements/2026-12-13-桌面0.3验证.md) · [2026-12-13-web验证](./docs/measurements/2026-12-13-web验证.md) |
| Settings page on the desktop app and on a hosted web instance, release 0.1.0 | **Passed** | [2026-12-09-发版前真机实测桌面与web](./docs/measurements/2026-12-09-发版前真机实测桌面与web.md) |

Figures and raw output live in those records; this section does not repeat them. Measurement records live in the git repository and are not included in the npm package. Each record ends with a **limitations** section saying what was *not* covered — read that before trusting a conclusion.

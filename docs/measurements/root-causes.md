<!-- root-cause-ledger -->
# 根因账本（RC）

**这个账本管的是「根因结论」，不是读数。**
读数放同目录的其它文件里；这里只登记**「为什么会这样」**的结论，以及支撑它的证据。

## 为什么要有这个账本

事故类别：**根因结论与源码/证据矛盾，靠 reviewer 人肉抓**。
真实走过一次：注释里写「403 是因为请求形状不对」，全仓只有**测试 mock** 撑着那个说法，
真机上那个报错位置**根本产生不了**（t6 的 F2 → t11 的 R2-F3）。

没有机制约束 ⇒ 下一轮还会写一个未经证实的根因。
所以：**代码与文档里凡是说「根因是 X」，必须引用一个 RC-id**，
校验脚本 `scripts/verify-root-cause-ledger.mjs` 每次都查：

- 引用的 id 在账本里存在；
- 它的**证据文件真实存在**（不是空文件）；
- 它的状态是 **证实**（未证实 / 已否证的结论**不许**被当成根因引用）。

⇒ 自己写的 mock、自己的推测、自己写的「看着像」都**不算证据**：证据必须是仓内的实测记录。

## 一条记录的格式（固定，别改字段名）

```markdown
## RC-<YYYY>-<MMDD>-<NN> — <一句话结论>

- **状态**：证实 | 未证实 | 已否证
- **证据文件**：`docs/measurements/<某次实测记录>.md`
- **复现命令**：`<一条别人能重跑的命令>`
- **机器与时刻**：<机器> · <ISO 时刻>

<为什么是这个结论 / 怎么排除其它可能>
```

- **状态**只有三档：
  - `证实` —— 有实测证据，且别的解释都被排除了；
  - `未证实` —— 还没拿到证据（**不许**被当成根因引用）；
  - `已否证` —— 被证据推翻了（**不许**被当成根因引用；留着是为了别再走那条路）。
- **证据文件**必须是**仓内**的实测记录（相对路径）。
- **复现命令**必须是别人能重跑的命令（仓内相对路径的脚本）。
- **机器与时刻**记的是**那次实测**的机器与时刻。

★ 账本里**不放本机专属路径**（绝对路径、Cookie、token 之类）——
那些属于证据文件，账本只指过去。
★ **但机器名这一项，本账本里保留着**（2026-12-13，t33）：
  机器名是「那次实测在哪台机器上做的」这个事实的一部分 —— 证据要能对得上，就得记着它。
  而**本文件不进 npm 包**（package.json 的 files 只含 lib/ locale/ cordis.patch.yml README.md CHANGELOG.md
  ⇒ docs/measurements/ 整目录都不随包发出去）⇒ 装包的人看不到这台机器名。
  ⇒ 规矩：**机器名只许出现在这个账本里**；代码与随包文件里**一个字都不许有**
    （scripts/verify-no-local-paths.mjs 的第二类判据「用户名或机器名」盯着这件事）。

## 现有记录

<!-- 本节由人写；校验脚本只读，不改。 -->

## RC-2026-1213-01 — 设置页与统计页 403 的根因：插件第二次去问宿主那道闸，而那道闸从插件自己的作用域调不通

- **状态**：证实
- **证据文件**：`docs/measurements/2026-12-13-403取证.md`
- **复现命令**：`node scripts/verify-route-admit.mjs`
- **机器与时刻**：PC-20260130SVWD · 2026-12-13T01:30:14Z

真机复现的完整链条（原文见证据文件）：

1. 宿主已经准入过的请求，webServer 把 peer 作为 handler 的**第三个参数**递进来
   ⇒ 手上有 peer = 宿主已经放行。
2. 插件**又问了一次**宿主那道闸（`connection.admit`）。宿主那代 `admit()` 读的是
   **服务代理**上的 `this.authentication`（dsh-client-connection/lib/index.js:422），
   而 `connection.authentication` 只在宿主自己的注入作用域里声明过
   （同文件 :740 `ctx.inject(["connection.authentication"], …)`）⇒
   cordis 的服务代理按**调用方（插件）所在作用域**再解析它 ⇒ 插件作用域没见过它 ⇒
   抛 `cannot get property "connection.authentication" without inject`
   （cordis/lib/index.js:136 那一帧）。
3. 插件的门锁包装器对「闸抛错」按 fail-closed 处理 ⇒ 回 **403 host-rejected**
   ⇒ 设置页与统计页两页都空。

⇒ 修法：**宿主已准入（peer 在手）⇒ 不再问第二遍**。

★ 别的解释怎么排除的：宿主那道闸**只读 headers**（host / sec-fetch-site / origin），
url 与 transport 从头到尾没被读过；而真机复现时那次调用**在读请求之前就抛了**
⇒ 「请求形状不对」那条解释既没依据、也没机会起作用（那条已否证记录见账本同节）。

## RC-2026-1213-02 — 「403 是因为交给宿主的请求形状不对」

- **状态**：已否证
- **证据文件**：`docs/measurements/2026-12-13-403取证.md`
- **复现命令**：`node scripts/verify-route-admit.mjs`
- **机器与时刻**：PC-20260130SVWD · 2026-12-13T01:30:14Z

当时的说法：插件把原始 IncomingMessage（url 是相对路径、缺 transport/signal）递给宿主那道闸，
而宿主判过的是 `{...request, url: request.url.href}` ⇒ 同一份请求、两种形状 ⇒ 判成拒。

否证依据（两条都出自真机复现）：

1. 宿主那道闸**只读 headers**（host / sec-fetch-site / origin 三个头）⇒ 形状压根不参与判定；
2. 真机那次调用**在读请求之前就抛了** ⇒ 形状没有机会起作用。

⇒ 「形状整形」那套实现已整体删除（连名字一起删，全仓 0 命中）。
留这条是为了**别再走那条路**；它**不许**被当成根因引用。

## RC-2026-1213-03 — 「宿主包归属扫描在 app.asar 上失败」

- **状态**：已否证
- **证据文件**：`docs/measurements/2026-12-13-宿主包扫描实情.md`
- **复现命令**：`node scripts/build-settings-client.mjs --check`
- **机器与时刻**：PC-20260130SVWD · 2026-12-13T01:21:27Z

否证依据：2026-12-13 **不带缓存**重扫宿主那份 app.asar ⇒ **38 个宿主自带包、58 条原始映射、
`packagesKnown=true`、`hostPackageError=null`**；归属表里 `hostPackageCount=38`、
`hostPackageTools=41 条` ⇒ **那 41 条正是扫描成功的结果**，不是「失败后的残留」。

⇒ 留这条是为了**别再照着它开修复单**；它**不许**被当成根因引用。

## RC-2026-1213-04 — `diagnose.ownership.ownerCache.hostPackages` 恒为 0 的根因：读了一个根本不返回的字段

- **状态**：证实
- **证据文件**：`docs/measurements/2026-12-13-宿主包扫描实情.md`
- **复现命令**：`node scripts/verify-diagnostics-contract.mjs`
- **机器与时刻**：PC-20260130SVWD · 2026-12-13T01:21:27Z

那一行读的是 `ownerCacheState.hostPackages`，而 `loadOwnerCache` **根本不返回这个字段**
（它只返回 `fingerprint`）⇒ `?? 0` **恒为 0** ⇒ 无论宿主包扫描成功还是失败，这一格都是 0
⇒ 于是被误读成「扫描失败」（见 RC-2026-1213-03）。

⇒ 修法：读**真的那份**（`fingerprint.hostPackages` 数组的长度）⇒ 真机现读 **38**。

★ 同一个宿主包里还有别的「读错对象」型死读数（`?? 0` 静默默认把「缺失」和「0」混同），
已由诊断字段契约那条机制统一兜住（见 `lib/diagnostics.js`）。

## RC-2026-1213-05 — 代理通道的「假绿」：⑪.1/⑪.2 只断言 ok/ran，参数被静默丢弃也全绿

- **状态**：证实
- **证据文件**：`docs/measurements/2026-12-13-t40-代理参数转发.md`
- **复现命令**：`node scripts/verify-proxy-channel.mjs --mutate`（R32-1 两条变异）
- **机器与时刻**：Windows 桌面（DSH 0.3.0-rc.1） · 2026-12-13T09:0xZ

代理工具 `tool_visibility_invoke` 的 `arguments` 有两个分支（JSON 字符串 / 对象）。
当时的回归只断言「ok=true 且下游执行入口 +1」，没有断言**转发出去的参数内容** ⇒
把 JSON 字符串分支的「解析结果落回 callArgs」那一行去掉之后，下游收到的是
`{"name":"ghost_tool","arguments":{}}`（参数被静默丢掉），而 `verify-proxy-channel`
**仍然 exit 0、全绿**（reviewer 实测）。

⇒ 修法有两条，都进了代码：① 回归改成**断言下游收到的参数里有探针键**（⑪.1/⑪.2/⑪.3），
并补两条「关掉任一支 ⇒ 必红」的变异；② 参数类型不对（数组 / 数字 / null / 不合法 JSON）
不再静默当空参，**当场回一条明确错误**（⑪.3c 三条断言）。

★ 这条与 RC-2026-1213-0x 一类「守卫在、但没咬住」同源：**断言必须钉在可观察的结果上**
（下游真的收到了什么），不能只钉「没报错、跑过一次」。

## CodeKG 收口的区间口径（2026-12-13，t42 记账）

> 这张卡不是「根因」，是把 **CodeKG 收口到底覆盖了哪一段**记清楚，免得下次把「某条 run 收口了」
> 误读成「这一整批改动都复核过了」。

### 1. `20261213-091436-aecba2` 覆盖的是区间，不是单条改动

· 它是 t40 收口时 facelift 的那次 finish：基线在我动手**之前**（stash 后 rebuild 拍的），
  finish 时把「工作树当前字节 vs 基线」整段比了一遍 ⇒ `changes_total=99`。
· 那 99 里**不只有 t40 的五个文件**：当时主检出还有别人的在制品（t34/t35 的 settings-route、
  locale、test 等）⇒ 这张卡实际覆盖 **「86702a0 之后到工作树」的整体区间**，t40 只是其中一段。
· 因此**不要**把它当成「t40 专属收口」。要做 t40 专属收口，得用 `86702a0^` 作基线、只带 t40 的
  五个文件重跑一次（那是一条独立动作，本次没做）。

### 2. freshness 的语义（工具当前口径）

· 工具只给两档：`baseline_freshness ∈ { fresh, stale }`（另有 `builder_version_mismatch` 单独一档）。
  - `fresh` = 拍基线那一刻，图谱指纹与源码树一致（`fingerprint_current_ok=true`）；
  - `stale` = 图谱比源码旧（或工作树 dirty 没进指纹）⇒ 基线不能当「改动前」用。
· **「renew」不是本工具的概念**：没有任何参数叫 renew；要「重拍基线」就是
  `codekg_rebuild` → `workflow start`（新 run_id），旧的按 `cancel --cause stale-baseline` 作废。
· `finish` 时如果 freshness 不是 `fresh`，工具**拒绝给 verdict**（exit 5 过期 / exit 6 未知）⇒
  「finish 成功」本身已经包含「基线是 fresh 的」这层保证。

### 3. 老 pending 已清理（可复核）

```bash
# 任何人都能在仓里重跑：应当输出「没有未收口的 run」
codekg_workflow(action="status", repo="<插件目录>")
```

· 2026-12-13T10:09:19~20Z：那 4 条历史实验遗留（`20261207-014903-d4b3d8` / `20261207-112457-50da75` /
  `20261209-004631-d691df` / `20261210-075347-91dbe3`）已按 `cancel --cause abandoned --reason 历史实验遗留` 作废。
· 当前 `status` 读数为 `count=0`（未收口 0 条）、`cancelled_count=14`（not-started 1 / superseded 4 /
  stale-baseline 4 / abandoned 5）。**「无 pending」这句话现在有据可查**，不是口头保证。

## 新增一条记录怎么做

1. 先把**证据**做出来：仓内的一份实测记录（`docs/measurements/<日期>-<主题>.md`），
   里面要有**原始读数**、机器与时刻、别人能重跑的命令。
2. 再在**本文件**里加一节，四个字段写全，状态按证据给。
3. 然后在**代码注释 / 文档**里引用那个 RC-id（`// RC-2026-1213-01`）。
   引用一个账本里没有的 id ⇒ `node scripts/verify-root-cause-ledger.mjs` 立刻变红。

★ **不许**把测试里的 mock 当证据：mock 只能证明「如果闸抛错，我们会 fail-closed」，
不能证明「真机上闸就是抛这个错」。真机那次的原始栈在证据文件里。

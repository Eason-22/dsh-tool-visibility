# dsh-tool-visibility v0.1.1

修一个安全问题：设置页背后的网页接口没接宿主登录校验 —— 没登录也能读、也能改。
Security fix: the route behind the settings page was not wired into the host's login check — readable and writable without logging in.

---

## 中文

**修了什么**：设置页背后的那个网页接口，之前没有接上宿主的登录校验。任何能访问到宿主端口的人，即使没有登录 DSH，也能读到你的完整设置，还能直接改配置。

**这不是理论风险**。修复前在真机上用一个**不带任何凭据**的请求打过去，拿到的是 `HTTP 200` 和 33,443 字节的完整设置内容。

| | 状态码 | 回包大小 | 能拿到设置吗 |
|---|---|---|---|
| 改之前（无凭据） | 200 | 33,443 字节 | 能，完整拿到 |
| 改之后（无凭据） | **401** | 187 字节 | **不能，一个字段都没有** |
| 改之后（已登录） | 200 | 33,078 字节 | 能，与改之前一致 |

**怎么修的**：不自己造第二套登录，而是去问宿主自己那道准入闸。宿主有两代闸，本版两代都认；两代都没有时一律拒绝——宁可拒绝，不可放行。

**宿主版本**：现在同时支持宿主 `0.2.2` 与 `0.2.3` 两条线。`0.2.3` 起宿主自己给所有网页接口加了统一登录校验，同时把老闸换成新闸。

**这次没验到的**：`0.2.3` 线的兼容只来自读宿主源码 + 用模拟宿主验证，**没有在任何真实的 `0.2.3` 宿主上跑过**（本机是 `0.2.2-rc.5`）。如果你在 `0.2.3` 上使用，请第一时间打开设置页确认正常。

原始读数：[`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md)

## English

**What was fixed**: the HTTP route behind the settings page was not wired into the host's login check. Anyone able to reach the host's port could read your full settings — and change them — without being logged in.

**This was not a theoretical risk.** Before the fix, a request carrying no credentials at all returned `HTTP 200` with 33,443 bytes of complete settings on a real machine.

| | Status | Body size | Settings reachable? |
|---|---|---|---|
| Before (no credentials) | 200 | 33,443 bytes | Yes, in full |
| After (no credentials) | **401** | 187 bytes | **No, not a single field** |
| After (logged in) | 200 | 33,078 bytes | Yes, identical to before |

**How it was fixed**: rather than inventing a second login, the route now asks the host's own admission gate. The host has two generations of that gate and this release understands both; when neither is present, the route refuses everything — refuse rather than let through.

**Host versions**: the plugin now supports both the `0.2.2` and `0.2.3` host lines. Starting with `0.2.3` the host applies its own unified login check to every web route and replaced the old gate with a new one.

**What was not verified**: compatibility with the `0.2.3` line comes only from reading the host source and from a simulated host — **it has never run on a real `0.2.3` host** (this machine runs `0.2.2-rc.5`). If you are on `0.2.3`, please open the settings page first and confirm it works.

Raw readings: [`docs/measurements/2026-12-10-网页接口鉴权门锁.md`](./docs/measurements/2026-12-10-网页接口鉴权门锁.md)

---

**安装 / Install**：`npm i dsh-tool-visibility`

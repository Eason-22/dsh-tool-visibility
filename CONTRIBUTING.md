# Contributing to dsh-tool-visibility

感谢你愿意改这个插件。这份文件写的是**怎么把改动跑起来、怎么交上来**，以及几条这个仓特有的硬规矩。

> 中文说明见 [docs/README.zh.md](docs/README.zh.md)。

## 1. 跑起来

```bash
git clone https://github.com/Eason-22/dsh-tool-visibility.git
cd dsh-tool-visibility
npm install --no-audit --no-fund   # 本仓没有 lock 文件，只能 npm install
npm run build                      # 生成 lib/client.js（浏览器半侧）
npm test                           # 跑全部自检（条数以 `node scripts/verify-artifact-freshness.mjs --counts` 的输出为准，别写死）
```

- **Node 版本**：`>=22`（见 `package.json` 的 `engines.node`）。
- **`npm test` 等于 `node scripts/run-all-checks.mjs`**：一条命令跑完 `scripts/` 下所有 `verify-*.mjs` 与 `verify-client-load.cjs`，逐条报过/挂，末尾给总数。**任一条退出码非 0 就是没过。**
- **`npm run build` 必须排在 `npm test` 之前**：`lib/client.js` 是构建产物（被 `.gitignore` 忽略，不进仓库），自检要读它。产物过期时自检会红，并提示你跑 `node scripts/build-settings-client.mjs`。
- **`npm run build:check`**：只检查产物是否与当前源码一致（不写文件），CI 与提交前可以用。

## 2. 装进宿主（本机开发）

本地一律用 `link:` 装，**改源码即生效**：

```bash
plugin_manager install_bundle --target <本插件目录绝对路径>
```

装完重启一次宿主；之后改 `lib/**` 不用重新安装，重启即可生效。

⚠️ **`verify-host-link` 不通过时，不许声称「改完生效了」** —— 那说明宿主跑的是另一份副本。

## 3. 仓库结构

| 路径 | 是什么 |
| --- | --- |
| `lib/index.js` | 宿主接线层（注册钩子、算 deny 名单、注入能力目录） |
| `lib/policy.js` | 判定层（纯逻辑：谁该常驻、谁该按需） |
| `lib/settings-page.js` | 设置页的视图模型与渲染（浏览器半侧共用） |
| `lib/settings-route.js` | 宿主侧设置路由 |
| `lib/packages.js` | 包名 / 前缀 / 显示名的映射 |
| `lib/tool-ownership.js` | 工具归属的取数与缓存 |
| `lib/client.js` | **构建产物**（`npm run build` 生成，不提交） |
| `scripts/verify-*.mjs` | 一条一条的自检；新增自检会被 `run-all-checks.mjs` 自动发现 |
| `cordis.patch.yml` | 本插件自己的挂载行（只放粗粒度开关） |

## 4. 写代码的几条硬规矩

1. **失败必须放行（fail-open）**：收窄环节的任何异常一律原样保留全部工具，绝不出现「收了一半把会话弄瘫」。这是这个插件存在的理由，别改。
2. **勾选说了算**：工具可见性**只由用户在设置页的勾选**决定。调用次数统计**不参与判定**，只用来显示。
3. **不许编造归属**：算不出某个工具属于哪个包，就把它当「独立工具」列出来，**不许猜一个包名**。
4. **改代码先查关联**：动某个函数之前先查它的上游调用方与下游依赖，说不出「改它会波及哪几个文件」就不许动手。
5. **改了行为就要配自检**：新逻辑必须有一条对应的 `scripts/verify-*.mjs`；自检要能**抓住**它守的那件事（改坏实现时自检必须当场变红）。
6. **不许改版本号**：`package.json` 的 `version` 由发版流程统一抬，普通改动里一个字节都不许动。

## 5. 改文档

- **两份 README 都要改**：`README.md`（英文，npm 页面正文与 GitHub 首页正文）与 `docs/README.zh.md`（中文）。两份顶部互相跳转。
- **`CHANGELOG.md` 的本版新节必须中英双语**：同一节里**先写完整中文段落、再写完整英文段落**（不要一句中文一句英文混排），两段说同一件事、数字一致。文件最上方第一行写 `中文 / English`。
- **`package.json` 的 `description` 只写英文单句**，不双语、不留空。
- **每句「新增 / 修复 / 支持」都要能在代码里对上**：对不上的删掉，别为了好看加词。写「未验」的端时，不许在别处说成「支持」。
- 平台支持的事实来源是 [`docs/platform-matrix.md`](docs/platform-matrix.md) —— 改了行为就要同步那一行。

## 6. 提 PR

1. 分支命名：`fix/<短描述>` / `feat/<短描述>` / `docs/<短描述>`。
2. 一个 PR 只干一件事；混了两类改动就拆开。
3. PR 描述里写清三件事：**改了什么 / 用户能看到什么变化 / 怎么验证**。
4. CI 必须绿。CI 跑的是 `bash ./.github/scripts/run-ci-checks.sh`（**排除**了两条需要真实宿主的自检，理由写在脚本头里），两条被排除的那条在本机 `npm test` 里会跑到。
5. 提交信息用一句话说清「改了哪、为什么」。

## 7. 报安全问题

**不要**在公开 issue 里报漏洞 —— 见 [SECURITY.md](SECURITY.md)。

## 8. 许可证

本项目用 MIT 协议（见 [LICENSE](LICENSE)）。你提交改动即表示同意按 MIT 发布。

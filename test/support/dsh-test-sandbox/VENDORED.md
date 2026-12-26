<!-- 自动生成，请勿手改。生成器：support/dsh-test-sandbox/scripts/vendor.mjs -->
# VENDORED: dsh-test-sandbox

- 规范源（唯一可改处）：`support/dsh-test-sandbox/`（独立 git 仓；规范源文件 `support/dsh-test-sandbox/index.mjs`）
- 版本：`0.1.0`
- 本副本落点（随消费仓 git 提交）：`test/support/dsh-test-sandbox/`
- 生成：`node support/dsh-test-sandbox/scripts/vendor.mjs sync --target <consumer-repo>`
- 校验：`node support/dsh-test-sandbox/scripts/vendor.mjs check --target <consumer-repo>`

本目录是规范源运行文件的**逐字节副本**，勿手改、勿分叉：改动先改规范源，再 sync、再提交。
`check` 逐文件比对 sha256，并核对本文件与多余文件；任何漂移退出非 0。

## 包含的运行文件（纯 Node 内置、无外部依赖）
- `index.mjs`
- `lib/cli.mjs`
- `bin/dsh-sandbox.mjs`

## 不包含
- `test/`、`test/fixtures/`（规范源自测与夹具只在规范源仓运行；本目录不含自测）
- `README.md`（规范源文档只在规范源仓）
- 本目录不是发布物：插件 `package.json` 的 `files` 白名单不包含 `test/support/`，不进入 npm 发布包。

## 文件 sha256
- `index.mjs`: `21f19f8e1da5b32dbf7e9055890b1fe081cbeda5144bacd00e864baedf3392da`
- `lib/cli.mjs`: `b225d5e9f15dd36e11194bae1e997b03b9b1069d079b53463afe284c5eb8bff8`
- `bin/dsh-sandbox.mjs`: `680dca35a69c524ce93ca4b9589edc08e1e2ee435cf09f1c32bb25d7854f511f`

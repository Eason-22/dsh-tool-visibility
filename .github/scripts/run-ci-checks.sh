#!/usr/bin/env bash
# CI 里跑的自检集合（与 scripts/run-all-checks.mjs 的口径一致，但有两层例外，见文件头 ①②）：
#   ① 完全排除（不跑、不计数、不输出）：verify-host-link —— 只在宿主真正加载的目录里才有意义
#   ② 需要真实宿主 ⇒ 跳过并计数：其余「读本机 DSH 数据 / profile」的那几条
#
# ★ 为什么不直接跑 `node scripts/run-all-checks.mjs`：
#   下面两条自检要**真实的 DSH 宿主**才能取证，干净的 CI runner 上没有宿主 ⇒ 必然红。
#   红的是「环境不具备」，不是「代码坏了」—— 那种红留在 CI 里只会让人忽略 CI。
#     verify-live-narrow  —— 要 runtime.json（宿主真的收窄过一次）+ 会话归档里的 request/header
#     verify-protect-list  —— 要宿主真实的工具表（要定位到装着本插件的 profile/node_modules）
#   这两条在维护者的机器上跑 `npm test`（**全部**自检都跑，退出码非 0 即不过）。
#   ★ 这里**不写条数**：条数每加一条自检就得改一遍，改漏一处就是一句假话 ——
#     「本插件现在有 N 条自检」这个数字由 scripts/verify-artifact-freshness.mjs
#     里的「文档条数守卫」守着（文档里写的条数与磁盘上真实条数必须一致）。
#
# ★ 排除名单必须与本文件一起改：宿主条件变了（CI 能拿到宿主了）就把这两条加回来。
#
# 用法：bash .github/scripts/run-ci-checks.sh
# 退出码：0 = 全部通过；1 = 有自检挂了。
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1

# ★★ 2026-12-10（t34）：先清掉 `npm install` 自己生成的 lock 文件。
#   为什么：npm 7+ 的 `npm install` **会自己生成** package-lock.json（本仓从不提交 lock），
#   而 lock 里会抄一份 `packages[""].engines.dsh` ⇒ 在「engines.dsh 全仓只有一处」那条自检
#   （verify-route-admit ⑧.1）眼里就成了**第二个来源** ⇒ CI 两个 runner 都在「跑自检」红，
#   而维护者本地（不跑 npm install 就直接跑自检）全绿。
#   实测（8d8c02a 的干净快照）：Node 22.24 + `npm install` ⇒ 39/40（红 ⑧.1）；
#   同一份快照去掉这个 lock ⇒ 40/40。与 Node 版本无关（Node 24 上同样红）。
#   ★ 只删**没被 git 跟踪**的 lock：万一有人真的把 lock 提交进仓库，不许在这里悄悄抹掉
#     —— 那种情况要让它照旧红出来（那才是真的「第二个来源」）。
if [ -f package-lock.json ] && ! git ls-files --error-unmatch package-lock.json >/dev/null 2>&1; then
  echo "清理 CI 自己生成的 package-lock.json（npm install 的副产物；本仓不提交 lock）"
  rm -f package-lock.json
fi

# ── ① 完全排除（CI 里**不跑、不计数、不输出**）────────────────────────────
#
# ★ verify-host-link.mjs —— 2026-12-11 用户拍板：「CI 检查里面去掉软链这条」。
#   为什么必须**彻底排除**，而不是留在下面的 HOST_ONLY 里「跳过」：
#     · 这条检查比对的是「profile 的 node_modules/dsh-tool-visibility 软链**指向哪个目录**」，
#       只有站在**宿主真正加载的那个目录**里跑才有意义；
#     · 在独立工作树（.agents/worktrees/xxx）或 CI runner 上，源码目录与软链目标天生不同
#       ⇒ 它的结论**永远是失败**，但与代码对错**毫无关系**（结构性误报）。
#       实测：pristine HEAD 的干净副本在工作树里同样 exit 2，父目录里 exit 0。
#     · 所以它不是「环境不具备 ⇒ 跳过」，而是「在这里问这个问题本身就是错的」⇒ 连 SKIP 都不该占一行。
#   ★ 文件 `scripts/verify-host-link.mjs` **保留不动**：本地要验「改完到底生不生效」时手动跑它
#     （`node scripts/verify-host-link.mjs`，在宿主真正加载的那个目录里跑）。
#   ★ 它也不再计入 total / skipped / failed 任何一项 —— 想把它加回 CI 之前先问：
#     这个 runner 上，「插件目录 == 宿主软链目标」成立吗？不成立就别加。
EXCLUDED="verify-host-link.mjs"

# ── ② 需要真实 DSH 宿主才能取证的自检（CI 里跳过，理由见上）─────────────────
#
# 2026-12-09 补：分别在 Windows（空 DSH_HOME）与 WSL Linux 上各跑了一遍 CI 脚本，
# 实测下面这些在干净 runner 上会挂，全部是「读本机 DSH 数据 / profile」而不是「代码坏了」：
#   verify-live-narrow          —— 要宿主真的收窄过一次（runtime.json）
#   verify-protect-list         —— 要宿主真实的工具表
#   verify-host-table-epoch     —— 读宿主工具表的历史
#   verify-config-schema        —— 读 profile 的 cordis.patch.yml
#   verify-default-all-resident —— 读 profile 配置判断默认常驻
#   verify-profile-overlay      —— 读 profile 的挂载声明
#   verify-ownership-live       —— 要宿主真实的归属数据
#   verify-package-origin ⑤-a   —— 要真装着那个插件才能读到它自己声明的工具名
#   verify-volatile-form        —— 读宿主写下的运行期读数
# 本地 `npm test` 仍然跑全部自检（不跳），宿主条件变了就把它们加回来。
#
# ★★ verify-artifact-freshness **不在**这份名单里（2026-12-13，t18）：
#   它比的是「产物（lib/client.js）里的指纹」与「**产物自己的源码**」——
#   两边都在仓里（CI 在跑自检之前已经构建过一次产物），**不读本机 DSH 数据**
#   ⇒ 干净的 runner 上照样能跑 ⇒ 继续把它放在 HOST_ONLY 里，就是把一条
#   **能在 CI 上执行的检查**白名单掉了（这条门本来就该在 CI 上必然执行）。
#   ★ 它读的那份「磁盘上的判定表」在干净的 runner 上**没有** ⇒ 那半边会判成
#     「没法核对（不是过期）」⇒ 只提醒不判红（脚本自己的三档判定，见脚本头）。
HOST_ONLY="verify-live-narrow.mjs verify-protect-list.mjs verify-host-table-epoch.mjs verify-config-schema.mjs verify-default-all-resident.mjs verify-profile-overlay.mjs verify-ownership-live.mjs verify-package-origin.mjs verify-volatile-form.mjs"

# 失败行的识别口径：与 scripts/run-all-checks.mjs 一致
#   ^\s*\[FAIL\] —— 带缩进的方括号写法
#   ^\s*FAIL\b  —— 行首就是 FAIL 的老写法
FAIL_LINE_RE='^[[:space:]]*(\[FAIL\]|FAIL\b)'

total=0
skipped=0
failed=0

for f in scripts/verify-*.mjs scripts/verify-client-load.cjs; do
  name=$(basename "$f")
  # ★ 完全排除的（见文件头 ①）：**不跑、不计数、不输出** —— 连 SKIP 都不打一行。
  #   为什么放在 HOST_ONLY 之前：EXCLUDED 的语义是「这里不该问这个问题」，
  #   HOST_ONLY 的语义是「该问，但这台机器答不了」。两者混在一起会让下一个人
  #   以为它只是「暂时跳过」，于是把条件满足后它会自己回来 —— 不会。
  case " $EXCLUDED " in
    *" $name "*)
      continue
      ;;
  esac
  case " $HOST_ONLY " in
    *" $name "*)
      skipped=$((skipped + 1))
      echo "SKIP  $name（需要真实 DSH 宿主，见本文件头的说明）"
      continue
      ;;
  esac
  total=$((total + 1))
  out=$(node "$f" 2>&1)
  code=$?
  if [ "$code" -ne 0 ]; then
    failed=$((failed + 1))
    echo "FAIL  $name（退出码 $code）"
    printf '%s\n' "$out" | tail -20 | sed 's/^/      /'
    continue
  fi
  if printf '%s\n' "$out" | grep -qE "$FAIL_LINE_RE"; then
    failed=$((failed + 1))
    echo "FAIL  $name（有 FAIL 行）"
    printf '%s\n' "$out" | grep -E "$FAIL_LINE_RE" | head -5 | sed 's/^/      /'
    continue
  fi
  echo "PASS  $name"
done

echo ""
echo "共 $total 条 CI 自检：通过 $((total - failed))，失败 $failed，跳过（需要宿主） $skipped"
if [ "$failed" -ne 0 ]; then
  echo "结论：FAIL"
  exit 1
fi
echo "结论：PASS"
exit 0

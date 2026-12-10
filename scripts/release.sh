#!/usr/bin/env bash
# 一键发布：本地检查 → 上传部署 → 线上版本校验。
#
# 在 Git Bash / macOS / Linux 中执行：
#   bash scripts/release.sh
#   bash scripts/release.sh root@1.2.3.4 'a.com,www.a.com'
#   WORKBENCH_SERVER=root@1.2.3.4 WORKBENCH_DOMAIN='a.com' bash scripts/release.sh
#
# 不传服务器时默认发布到线上主机（root@101.200.149.84 + vigortech.xyz）；
# 不传域名且服务器不是默认主机时，按 IP 直连模式发布（不起 Caddy）。
#
# 选项:
#   --skip-tests    跳过 npm test（仅应急，正常发布不要跳）
#   --skip-build    跳过本地 npm run build（服务端仍会完整构建）
#   --allow-dirty   工作区有未提交源码时仍发布（版本号记为 <commit>-dirty）
#   --skip-verify   发布后不在本机校验 /health
#   --dry-run       只做本地检查与打包，不连接、不上传服务器
#   -h, --help      显示本帮助
#
# 任一步失败立即中止。发布脚本会在构建前给线上数据库拍快照，
# 出错时用 bash scripts/rollback-server.sh <服务器> --latest 回退数据。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

DEFAULT_SERVER="root@101.200.149.84"
DEFAULT_DOMAIN="vigortech.xyz,www.vigortech.xyz"

SERVER="${WORKBENCH_SERVER:-}"
DOMAIN="${WORKBENCH_DOMAIN:-}"
SKIP_TESTS=0
SKIP_BUILD=0
DRY_RUN=0
# 用字符串而不是数组：macOS 自带的 bash 3.2 在 set -u 下展开空数组会报 unbound variable。
DEPLOY_FLAGS=""

usage() {
  cat <<'EOF'
用法:
  bash scripts/release.sh [服务器] [域名] [选项]

选项:
  --skip-tests    跳过 npm test
  --skip-build    跳过本地 npm run build
  --allow-dirty   工作区有未提交源码时仍发布
  --skip-verify   发布后不在本机校验 /health
  --dry-run       只做本地检查与打包，不连接、不上传服务器
  -h, --help      显示本帮助

默认发布到 root@101.200.149.84（vigortech.xyz,www.vigortech.xyz）。
EOF
}

for arg in "$@"; do
  case "$arg" in
    --skip-tests) SKIP_TESTS=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --allow-dirty) DEPLOY_FLAGS="${DEPLOY_FLAGS} --allow-dirty" ;;
    --skip-verify) DEPLOY_FLAGS="${DEPLOY_FLAGS} --skip-verify" ;;
    --dry-run) DRY_RUN=1; DEPLOY_FLAGS="${DEPLOY_FLAGS} --dry-run" ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "!! 未知参数：$arg（-h 查看用法）" >&2; exit 1 ;;
    *)
      if [ -z "$SERVER" ]; then
        SERVER="$arg"
      elif [ -z "$DOMAIN" ]; then
        DOMAIN="$arg"
      else
        echo "!! 多余参数：$arg（-h 查看用法）" >&2
        exit 1
      fi
      ;;
  esac
done

if [ -z "$SERVER" ]; then
  SERVER="$DEFAULT_SERVER"
fi
# 只有发布到默认线上主机时才默认带域名；换服务器时默认按 IP 直连，避免把证书签错机器。
if [ -z "$DOMAIN" ] && [ "$SERVER" = "$DEFAULT_SERVER" ]; then
  DOMAIN="$DEFAULT_DOMAIN"
fi

cd "$ROOT"

# esbuild 遇到大于 1MB 的 transform 输入时会先写到系统临时目录，再交给子进程读完删除。
# Windows 上这个中转文件常被杀软/索引器短暂占用，删除报 "Access is denied" 直接把构建打挂
# （与 esbuild 版本无关，0.25 与 0.28 都能复现）。把本次发布的临时目录收进项目内绕开占用；
# 目录名 .tmp-* 已被部署包与 .gitignore 排除，不会带到线上。
BUILD_TMP="$ROOT/.tmp-release-build"
mkdir -p "$BUILD_TMP"
if command -v cygpath >/dev/null 2>&1; then
  # Git Bash 的 $ROOT 是 /c/... 形式，Windows 上的 Node 不认；换成 C:/... 再导出。
  BUILD_TMP="$(cygpath -m "$BUILD_TMP" 2>/dev/null || printf '%s' "$BUILD_TMP")"
fi
export TMPDIR="$BUILD_TMP" TEMP="$BUILD_TMP" TMP="$BUILD_TMP"

run_step() {
  local label="$1"
  shift
  local start=$SECONDS
  echo "==> ${label}..."
  "$@"
  echo "    ✓ ${label}（$((SECONDS - start))s）"
}

TOTAL_START=$SECONDS

run_step '类型检查' npm run typecheck
if [ "$SKIP_TESTS" -eq 0 ]; then
  run_step '单元/服务端测试' npm test
else
  echo "==> 已跳过测试（--skip-tests）"
fi
if [ "$SKIP_BUILD" -eq 0 ]; then
  run_step '本地构建' npm run build
else
  echo "==> 已跳过本地构建（--skip-build，服务端仍会构建）"
fi

echo "==> 部署到 ${SERVER}${DOMAIN:+（${DOMAIN}）}..."
if [ -n "$DEPLOY_FLAGS" ]; then
  # shellcheck disable=SC2086 # 这里就是要按空格拆成多个参数
  bash "$ROOT/scripts/deploy-to-server.sh" "$SERVER" "$DOMAIN" $DEPLOY_FLAGS
else
  bash "$ROOT/scripts/deploy-to-server.sh" "$SERVER" "$DOMAIN"
fi

echo ""
if [ "$DRY_RUN" -eq 1 ]; then
  echo "==> dry-run 完成，总用时 $((SECONDS - TOTAL_START))s。未连接、未上传服务器。"
else
  echo "==> 发布完成，总用时 $((SECONDS - TOTAL_START))s。"
fi

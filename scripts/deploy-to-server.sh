#!/usr/bin/env bash
# 从本机（Windows Git Bash / macOS / Linux）一键部署工作台到云服务器。
#
# 用法:
#   bash scripts/deploy-to-server.sh 用户名@服务器IP                # IP 直连（无需备案）
#   bash scripts/deploy-to-server.sh 用户名@服务器IP 已备案域名      # 附带 HTTPS
#   bash scripts/deploy-to-server.sh 用户名@服务器IP 'a.com,www.a.com'  # 多个名字共用一张证书
#
# 选项:
#   --allow-dirty   工作区有未提交源码时仍发布，版本号记为 <commit>-dirty
#   --skip-verify   发布后不在本机校验 /health
#   --dry-run       只做本地预检与打包，不连接、不上传服务器
#   -h, --help      显示本帮助
#
# 本机校验默认请求 https://首域名/health 或 http://服务器IP:52341/health；
# 走内网/代理时可用 WORKBENCH_VERIFY_URL=http://... 覆盖。
#
# 需要指定私钥时用环境变量传（不传时若 ~/.ssh/workbench_deploy_ed25519 存在会自动使用）：
#   SSH_KEY=~/.ssh/workbench_deploy_ed25519 bash scripts/deploy-to-server.sh root@1.2.3.4
#
# 前提:
#   1. 服务器已安装 Docker（缺的话先跑 scripts/provision-server.sh）
#   2. 云控制台防火墙已放行 22 与 52341（HTTPS 模式则放行 80、443）
#   3. 本机可用密钥免密登录该服务器
#
# 发布流程（失败即中止，不会带病上线）:
#   1) 本地预检：源码有未提交改动默认拒绝发布（版本号会撒谎），--allow-dirty 可放行
#   2) 打包：只收运行所需文件（约 1MB；不含测试/文档/预览数据/APK/.env）
#   3) 上传：先解压到暂存目录并校验关键文件，再整体替换 src/ deploy/ scripts/，
#      已删除的源码不会像覆盖解压那样残留在服务器上
#   4) 快照：给线上数据库拍「部署前快照」（VACUUM INTO，应用不停机）
#   5) 构建启动：docker compose up -d --build，并等待应用与 HTTPS 就绪
#   6) 校验：从本机请求 /health，确认 gitCommit 与 environment=production
#
# 数据迁移: 别用 UI 的「选择备份恢复」—— 上传走 multipart，上限 20MB，全量数据有数百 MB。
#          正确做法是把本地 data/ 目录整份拷到服务器的 ~/workbench/data（compose 用的就是
#          bind mount），再重启容器；备份 ZIP 只适合做归档。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

usage() {
  cat <<'EOF'
用法:
  bash scripts/deploy-to-server.sh 用户名@服务器IP [域名]

选项:
  --allow-dirty   工作区有未提交源码时仍发布，版本号记为 <commit>-dirty
  --skip-verify   发布后不在本机校验 /health
  --dry-run       只做本地预检与打包，不连接、不上传服务器
  -h, --help      显示本帮助

示例:
  bash scripts/deploy-to-server.sh root@101.200.149.84 'vigortech.xyz,www.vigortech.xyz'
  bash scripts/deploy-to-server.sh root@1.2.3.4            # IP 直连，不起 Caddy
EOF
}

SERVER=""
DOMAIN=""
ALLOW_DIRTY=0
SKIP_VERIFY=0
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --dry-run) DRY_RUN=1 ;;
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
  usage >&2
  exit 1
fi

REMOTE_DIR="~/workbench"
# 域名要拼进远端命令，先卡死字符集，避免把 shell 元字符带过去。
# 允许写多个（逗号分隔）：Caddy 会给站点块里所有名字签同一张证书，
# 线上就是 vigortech.xyz + www.vigortech.xyz 一起覆盖。
if [ -n "$DOMAIN" ]; then
  printf '%s' "$DOMAIN" | grep -Eq '[A-Za-z0-9]' || { echo "!! 域名无效：$DOMAIN" >&2; exit 1; }
  for domain_part in $(printf '%s' "$DOMAIN" | tr ',' ' '); do
    if ! printf '%s' "$domain_part" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'; then
      echo "!! 域名格式无效：$domain_part" >&2
      exit 1
    fi
  done
fi

# 免密登录：显式给了 SSH_KEY 就用；没给但本机存在项目专用密钥时自动使用，
# 这样日常发布不必每次都带环境变量。
if [ -z "${SSH_KEY:-}" ] && [ -f "$HOME/.ssh/workbench_deploy_ed25519" ]; then
  SSH_KEY="$HOME/.ssh/workbench_deploy_ed25519"
fi
SSH=(ssh)
SCP=(scp)
if [ -n "${SSH_KEY:-}" ]; then
  # 数组里必须带上 ssh/scp 本身：漏掉的话整条命令会以 -i 开头，bash 直接报 command not found。
  SSH=(ssh -i "$SSH_KEY" -o IdentitiesOnly=yes)
  SCP=(scp -i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

# 统一的 SSH 选项：全程免交互，已记录的主机不再重复确认，known_hosts 缺失时自动补写。
# 漏了 BatchMode 时，密钥不对会卡在密码提示上；漏了 accept-new，新主机第一句 yes/no 会把无人值守部署挂死。
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o LogLevel=ERROR)

# ---------------------------------------------------------------------------
echo "==> [1/6] 本地预检..."
GIT_COMMIT=""
if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  GIT_COMMIT="$(git -C "$ROOT" rev-parse --short HEAD)"
  BRANCH="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)"
  if [ "$BRANCH" != "master" ]; then
    echo "    ! 当前分支是 ${BRANCH}（发布基线通常是 master）"
  fi
  if git -C "$ROOT" rev-parse --abbrev-ref '@{upstream}' >/dev/null 2>&1; then
    AHEAD="$(git -C "$ROOT" rev-list --count '@{upstream}..HEAD')"
    if [ "$AHEAD" -gt 0 ]; then
      echo "    ! 有 ${AHEAD} 个提交还没推到远端：线上代码无法从 GitHub 找回"
    fi
  fi
  # 只看会进入发布包的路径：.preview-*、截图等本地杂物不算“工作区不干净”。
  # 注意要带 --untracked-files=all，新加但未 add 的源码文件同样会被发布，必须算脏。
  DIRTY_STATUS="$(git -C "$ROOT" -c core.quotepath=false status --porcelain --untracked-files=all -- \
    src scripts deploy \
    package.json package-lock.json tsconfig.json tsconfig.server.json vite.config.ts \
    Dockerfile docker-compose.yml .dockerignore 2>/dev/null || true)"
  if [ -n "$DIRTY_STATUS" ]; then
    if [ "$ALLOW_DIRTY" -eq 1 ]; then
      GIT_COMMIT="${GIT_COMMIT}-dirty"
      echo "    ! 工作区有未提交改动，按 --allow-dirty 继续；线上版本标记为 ${GIT_COMMIT}"
      printf '%s\n' "$DIRTY_STATUS" | sed -n '1,10p' | sed 's/^/      /'
    else
      echo "!! 工作区有未提交的源码改动，拒绝发布：" >&2
      echo "   覆盖解压旧流程会让线上版本号和实际代码对不上，这里改成硬拦截。" >&2
      printf '%s\n' "$DIRTY_STATUS" | sed -n '1,20p' | sed 's/^/   /' >&2
      echo "   先提交（见 github-ship 流程），或确认后加 --allow-dirty 重跑。" >&2
      exit 1
    fi
  else
    echo "    工作区干净：${GIT_COMMIT}"
  fi
else
  echo "    ! 不是 git 仓库，无法写入版本号（/health 的 gitCommit 将为空）"
fi

# ---------------------------------------------------------------------------
echo "==> [2/6] 打包源代码（只收运行所需，不含测试/文档/预览数据/APK/.env）..."
# tar 会把 "C:/..." 里的冒号当成远程主机语法（Cannot connect to C:），
# Git Bash 下先把 TMPDIR 转回 /c/... 形式再交给 mktemp。
ARCHIVE_DIR="${TMPDIR:-/tmp}"
if command -v cygpath >/dev/null 2>&1; then
  ARCHIVE_DIR="$(cygpath -u "$ARCHIVE_DIR" 2>/dev/null || printf '%s' "$ARCHIVE_DIR")"
fi
ARCHIVE="$(mktemp "${ARCHIVE_DIR%/}/workbench-deploy.XXXXXX")"
trap 'rm -f "$ARCHIVE"' EXIT
tar -czf "$ARCHIVE" -C "$ROOT" \
  --exclude=node_modules \
  --exclude=dist \
  --exclude=data \
  --exclude=data-preview \
  --exclude=test-results \
  --exclude=playwright-report \
  --exclude=.git \
  --exclude=.github \
  --exclude=android \
  --exclude=docs \
  --exclude=tests \
  --exclude=e2e \
  --exclude='.preview-*' \
  --exclude='.tmp-*' \
  --exclude='.deploy-*' \
  --exclude=vibe_images \
  --exclude='*.apk' \
  --exclude='*.bat' \
  --exclude=.mimosa \
  --exclude=.superpowers \
  --exclude=.workbuddy \
  --exclude=.zcode \
  --exclude=.alma-snapshots \
  --exclude=.workbench.pid \
  --exclude=.env \
  --exclude='.env.*' \
  .
PACKAGE_SIZE="$(du -h "$ARCHIVE" | cut -f1)"
PACKAGE_FILES="$(tar -tzf "$ARCHIVE" | wc -l | tr -d ' ')"
echo "    包大小 ${PACKAGE_SIZE}，${PACKAGE_FILES} 个文件"
# 2026-12-11 事故：预览沙箱 data-preview 没被排除，部署包涨到 1.4G，配合构建缓存把磁盘写满。
# 正常源码包是 1MB 级别，超过 100MB 必是误含数据目录，直接拦下。
PACKAGE_KB="$(du -k "$ARCHIVE" | cut -f1)"
if [ "$PACKAGE_KB" -gt 102400 ]; then
  echo "!! 部署包异常偏大（${PACKAGE_SIZE}，正常约 1MB），多半是误含了数据/预览目录。" >&2
  echo "   检查 tar --exclude 清单（如 data-preview、vibe_images），修正后重跑。" >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "==> dry-run：预检与打包均通过，未连接服务器。"
  exit 0
fi

# ---------------------------------------------------------------------------
echo "==> [3/6] 检查服务器连通性、Docker 与磁盘..."
if ! "${SSH[@]}" "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=15 "$SERVER" 'true' 2>/dev/null; then
  echo "!! 连不上 ${SERVER}。请确认：IP 正确、安全组放行 22、已用 SSH_KEY=私钥路径 指定登录密钥（或已配好免密）。" >&2
  exit 1
fi
if ! "${SSH[@]}" "$SERVER" 'command -v docker >/dev/null 2>&1'; then
  echo "!! 服务器上还没有 Docker。先执行: bash scripts/provision-server.sh $SERVER" >&2
  exit 1
fi
AVAIL_KB="$("${SSH[@]}" "${SSH_OPTS[@]}" -o BatchMode=yes "$SERVER" "df -Pk / | awk 'NR==2 {print \$4}'" 2>/dev/null || true)"
case "$AVAIL_KB" in
  ''|*[!0-9]*) echo "    ! 读不到服务器磁盘余量，跳过检查" ;;
  *)
    AVAIL_GB=$((AVAIL_KB / 1024 / 1024))
    if [ "$AVAIL_KB" -lt 1048576 ]; then
      echo "!! 服务器根分区只剩 ${AVAIL_GB}GB，构建镜像和快照可能失败。先清理: docker builder prune -af && docker image prune -af" >&2
      exit 1
    elif [ "$AVAIL_KB" -lt 3145728 ]; then
      echo "    ! 服务器根分区只剩 ${AVAIL_GB}GB，建议先清理构建缓存: docker builder prune -af"
    else
      echo "    服务器磁盘余量 ${AVAIL_GB}GB"
    fi
    ;;
esac

# ---------------------------------------------------------------------------
echo "==> [4/6] 上传并替换源码到 ${SERVER}:${REMOTE_DIR} ..."
"${SSH[@]}" "$SERVER" 'mkdir -p "$HOME/workbench"'
# 服务器上的 .gitignore 由「服务器部署仓库」自己维护（它比源码多出一大段：/src/ /tests/ /docs/ 等
# 一律不入库，只纳管部署配置）。部署包里的 .gitignore 是源码仓库那份，直接解压会把它盖掉 ——
# 表现为部署后服务器 git status 突然冒出几百个未跟踪的源码文件。所以先备份、替换后还原。
"${SSH[@]}" "$SERVER" 'if [ -f "$HOME/workbench/.gitignore" ]; then cp "$HOME/workbench/.gitignore" /tmp/workbench-remote-gitignore.bak; fi'
"${SCP[@]}" -q "$ARCHIVE" "$SERVER:/tmp/workbench-deploy.tgz"
# 先解压到暂存目录并校验关键文件，再整体替换 src/ deploy/ scripts/。
# 覆盖解压不会删除服务器上已从源码删掉的文件，旧文件可能继续参与 tsc 构建；
# 整体替换保证服务器上的代码与本次发布包完全一致。
"${SSH[@]}" "$SERVER" bash -s -- workbench <<'REMOTE'
set -euo pipefail
cd "$HOME/$1"
rm -rf .deploy-staging
mkdir -p .deploy-staging
tar -xzf /tmp/workbench-deploy.tgz -C .deploy-staging
for f in package.json package-lock.json Dockerfile docker-compose.yml \
         tsconfig.json tsconfig.server.json vite.config.ts \
         src/server/main.ts src/client/index.html \
         deploy/remote-deploy.sh scripts/pre-deploy-snapshot.mjs scripts/write-build-info.mjs; do
  if [ ! -e ".deploy-staging/$f" ]; then
    echo "!! 部署包缺少 $f" >&2
    exit 1
  fi
done
rm -rf src deploy scripts
cp -a .deploy-staging/. .
rm -rf .deploy-staging
rm -f /tmp/workbench-deploy.tgz
if [ -f /tmp/workbench-remote-gitignore.bak ]; then mv /tmp/workbench-remote-gitignore.bak .gitignore; fi
REMOTE
rm -f "$ARCHIVE"
trap - EXIT

# ---------------------------------------------------------------------------
# 快照必须在重新构建之前：迁移是容器启动时自动跑的，一旦写坏，
# 最近的回滚点就只剩最多 24 小时前的那份定时备份，中间一天的单据全丢。
echo "==> [5/6] 部署前给线上数据库拍快照..."
# 用 ps -a（不只看 running）：容器在重启循环时依然有数据要保护，
# 而一次性 run 容器不依赖应用健康，照样能把快照拍出来。
CONTAINER_ID="$("${SSH[@]}" -o BatchMode=yes "$SERVER" "cd ${REMOTE_DIR} && docker compose ps -a -q workbench 2>/dev/null | head -1" || true)"
if [ -z "$CONTAINER_ID" ]; then
  echo "    线上还没有容器（首次部署），无数据可快照，跳过。"
elif "${SSH[@]}" -o BatchMode=yes "$SERVER" "cd ${REMOTE_DIR} && cp scripts/pre-deploy-snapshot.mjs data/.deploy-snapshot.mjs && docker compose run --rm -T --no-deps workbench node /data/.deploy-snapshot.mjs; rc=\$?; rm -f data/.deploy-snapshot.mjs; exit \$rc"; then
  echo "    快照已落地在 data/backups/部署前快照-*.sqlite（保留最近 10 份）。"
else
  echo "!! 部署前快照失败，已中止部署：线上仍是上一版在运行，数据未被改动。" >&2
  echo "   先查原因（磁盘满 / 数据库被占用 / 镜像里没有 node:sqlite），修好再重跑本脚本。" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
echo "==> [6/6] 在服务器上构建并启动..."
# 部署包里没有 .git，把本机当前 commit 通过 .env 传进去，线上 /health 才能看出跑的是哪一版。
# 工作区脏时 GIT_COMMIT 已带 -dirty 后缀，避免版本号和实际代码对不上。
if [ -n "$DOMAIN" ]; then
  # 两个约束同时成立才行：
  #   1) Caddyfile 里多个站点名必须是 `a.com, b.com`（逗号后要空格，否则 Caddy 报错）；
  #   2) .env 会被远端用 bash source 一次，裸空格会让 bash 把第二个域名当成命令执行。
  # 所以这里统一规范化成「逗号+空格」，写进 .env 时再整体加单引号 —— bash 与 docker compose
  # 都认带引号的值，compose 会把引号剥掉再传给 Caddy。
  # 逗号列表统一成「逗号+空格」。注意两点坑：
  #   1) 不能用 tr -d '[:space:]'：它是流式删除，会把上一行拆分出的换行一起删掉，
  #      两行直接粘成 a.comb.com —— 静默出错，比报错还难查；只删空格与制表符即可。
  #   2) 不用 paste -sd', '：Git Bash 上多字符分隔符会被吃掉。
  DOMAIN_VALUE="$(printf '%s' "$DOMAIN" | tr ',' '\n' | tr -d ' \t' | sed '/^$/d' | tr '\n' ',' | sed 's/,/, /g; s/, *$//')"
  # 走 Caddy 反向代理，才需要信任 X-Forwarded-*；WORKBENCH_ENV 显式写 production，线上不显示测试横条。
  # WORKBENCH_PUBLIC_PORT 写成 127.0.0.1:52341：域名模式下应用只需要被 Caddy 通过 compose 内网访问，
  # 不必再对公网发布一个端口（值里不能有空格，否则远端 source .env 会报 command not found）。
  "${SSH[@]}" "$SERVER" "cd ${REMOTE_DIR} && printf \"WORKBENCH_DOMAIN='%s'\nWORKBENCH_TRUST_PROXY=1\nWORKBENCH_PUBLIC_PORT=127.0.0.1:52341\nWORKBENCH_ENV=production\nWORKBENCH_GIT_COMMIT=%s\n\" '${DOMAIN_VALUE}' '${GIT_COMMIT}' > .env && bash deploy/remote-deploy.sh"
  PRIMARY_DOMAIN="$(printf '%s' "$DOMAIN_VALUE" | cut -d, -f1 | tr -d '[:space:]')"
  VERIFY_URL="https://${PRIMARY_DOMAIN}/health"
  echo ""
  echo "==> 完成。访问 https://${PRIMARY_DOMAIN}（首次进入会引导创建管理员账号）。"
else
  "${SSH[@]}" "$SERVER" "cd ${REMOTE_DIR} && printf 'WORKBENCH_ENV=production\nWORKBENCH_GIT_COMMIT=%s\n' '${GIT_COMMIT}' > .env && bash deploy/remote-deploy.sh"
  SERVER_HOST="${SERVER#*@}"
  VERIFY_URL="http://${SERVER_HOST}:52341/health"
  echo ""
  echo "==> 完成。访问 http://${SERVER_HOST}:52341 ，首次进入会引导创建管理员账号。"
  echo "    记得先在阿里云轻量控制台的「防火墙」里放行 52341/tcp。"
fi

# ---------------------------------------------------------------------------
# 远端探活只能证明容器活着；这里再从本机请求一次公网地址，确认线上跑的确实是
# 刚发布的 commit、且环境标识是 production（防止 .env 漏传或旧容器没换）。
if [ "$SKIP_VERIFY" -eq 1 ]; then
  echo "==> 已跳过线上版本校验（--skip-verify）。"
else
  if [ -n "${WORKBENCH_VERIFY_URL:-}" ]; then
    VERIFY_URL="$WORKBENCH_VERIFY_URL"
  fi
  echo "==> 从本机校验 ${VERIFY_URL} ..."
  if ! node - "$VERIFY_URL" "$GIT_COMMIT" <<'NODE'
const [url, expected] = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  let lastError = new Error('未开始');
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const data = body?.data ?? body;
      if (data?.status !== 'ok') throw new Error(`status=${data?.status}`);
      if (data.mode !== 'production') throw new Error(`mode=${data.mode}`);
      if (data.environment !== 'production') throw new Error(`environment=${data.environment}`);
      if (expected && data.gitCommit !== expected) {
        throw new Error(`gitCommit=${data.gitCommit ?? '(空)'}，期望 ${expected}`);
      }
      console.log(`    ✓ version=${data.version} commit=${data.gitCommit ?? '(空)'} env=${data.environment}`);
      return;
    } catch (error) {
      lastError = error;
    }
    await sleep(3_000);
  }
  throw lastError;
})().catch((error) => {
  console.error(`!! 线上校验失败：${error.message}`);
  process.exit(1);
});
NODE
  then
    echo "!! 部署命令已执行，但线上版本校验失败；请检查 .env 与容器是否重建。" >&2
    echo "   数据回滚：bash scripts/rollback-server.sh ${SERVER} --latest" >&2
    exit 1
  fi
fi

LATEST_SNAPSHOT="$("${SSH[@]}" -o BatchMode=yes "$SERVER" "cd ${REMOTE_DIR} && ls -1t data/backups/部署前快照-*.sqlite 2>/dev/null | head -1" || true)"
echo ""
echo "==> 发布完成。"
if [ -n "$LATEST_SNAPSHOT" ]; then
  echo "    本次部署前快照：${LATEST_SNAPSHOT}"
  echo "    数据回滚：bash scripts/rollback-server.sh ${SERVER} --latest"
fi

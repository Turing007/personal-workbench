#!/usr/bin/env bash
# 把线上数据库退回到某份「部署前快照」，用于发布后发现问题时救急。
#
# 用法:
#   bash scripts/rollback-server.sh root@1.2.3.4 --list          # 只列出可用快照
#   bash scripts/rollback-server.sh root@1.2.3.4 --latest        # 回退到最新一份
#   bash scripts/rollback-server.sh root@1.2.3.4 部署前快照-20261208T150000Z.sqlite
#
# 选项:
#   --list    只列出 data/backups/ 里的部署前快照，不做任何修改
#   --latest  选最新一份（仍需确认，除非同时给 --yes）
#   --yes     跳过交互确认（仅供无人值守/Agent 使用）
#   -h        显示帮助
#
# 回滚只处理数据库，不动附件与代码；脚本会先给当前数据库再拍一份「回滚前快照」。
# 如果这次发布也带了代码问题，还要在本机 git checkout 到上一个正常版本后重新发布。
set -euo pipefail

SERVER=""
SNAPSHOT=""
ASSUME_YES=0
LIST_ONLY=0

usage() {
  cat <<'EOF'
用法:
  bash scripts/rollback-server.sh 用户名@服务器IP [快照文件名 | --latest] [选项]

选项:
  --list    只列出可用快照
  --latest  选最新一份
  --yes     跳过交互确认
  -h        显示帮助

示例:
  bash scripts/rollback-server.sh root@101.200.149.84 --list
  bash scripts/rollback-server.sh root@101.200.149.84 --latest
EOF
}

for arg in "$@"; do
  case "$arg" in
    --latest) SNAPSHOT="--latest" ;;
    --yes) ASSUME_YES=1 ;;
    --list) LIST_ONLY=1 ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "!! 未知参数：$arg（-h 查看用法）" >&2; exit 1 ;;
    *)
      if [ -z "$SERVER" ]; then
        SERVER="$arg"
      elif [ -z "$SNAPSHOT" ]; then
        SNAPSHOT="$arg"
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

if [ -z "${SSH_KEY:-}" ] && [ -f "$HOME/.ssh/workbench_deploy_ed25519" ]; then
  SSH_KEY="$HOME/.ssh/workbench_deploy_ed25519"
fi
SSH=(ssh)
if [ -n "${SSH_KEY:-}" ]; then
  SSH=(ssh -i "$SSH_KEY" -o IdentitiesOnly=yes)
fi
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o LogLevel=ERROR)

echo "==> 读取 ${SERVER}:~/workbench/data/backups/ 下的部署前快照..."
SNAPSHOTS="$("${SSH[@]}" "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=15 "$SERVER" \
  'cd "$HOME/workbench" && ls -1t data/backups/部署前快照-*.sqlite 2>/dev/null | head -20' || true)"

if [ -z "$SNAPSHOTS" ]; then
  echo "!! 没有找到部署前快照。先确认服务器地址与 ~/workbench 目录，或该实例还没跑过新版部署脚本。" >&2
  exit 1
fi

echo "    可用快照（最新在前）:"
printf '%s\n' "$SNAPSHOTS" | sed 's|^data/backups/|      |'

if [ "$LIST_ONLY" -eq 1 ]; then
  exit 0
fi

if [ "$SNAPSHOT" = "--latest" ]; then
  SNAPSHOT="$(printf '%s\n' "$SNAPSHOTS" | head -1)"
  SNAPSHOT="${SNAPSHOT##*/}"
fi
if [ -z "$SNAPSHOT" ]; then
  echo "!! 请指定快照文件名，或加 --latest 使用最新一份。" >&2
  exit 1
fi

# 文件名必须严格匹配快照命名：它会被拼进远端命令与 cp 路径，不能放任何目录分隔符进去。
case "$SNAPSHOT" in
  */*|*\\*) echo "!! 快照参数只能是文件名，不能带路径：$SNAPSHOT" >&2; exit 1 ;;
esac
if ! printf '%s' "$SNAPSHOT" | grep -Eq '^部署前快照-[0-9]{8}T[0-9]{6}Z\.sqlite$'; then
  echo "!! 快照文件名不合法：$SNAPSHOT" >&2
  exit 1
fi

echo ""
echo "==> 将用 data/backups/${SNAPSHOT} 覆盖线上数据库。"
echo "    执行前会先给当前数据库拍一份「回滚前快照」，服务会短暂停止。"
if [ "$ASSUME_YES" -ne 1 ]; then
  read -r -p "确认继续？输入 yes: " answer
  if [ "$answer" != "yes" ]; then
    echo "已取消。"
    exit 1
  fi
fi

# 远端步骤：先快照当前库，再停应用、覆盖数据库、清掉 -wal/-shm，最后起回来并探活。
# 这里不做交互读取 —— ssh 的 stdin 是脚本本身，read 会吃掉后面的命令。
"${SSH[@]}" "${SSH_OPTS[@]}" -o BatchMode=yes "$SERVER" bash -s -- workbench "$SNAPSHOT" <<'REMOTE'
set -euo pipefail
cd "$HOME/$1"
SNAPSHOT="$2"

if [ -f .env ]; then
  set -a
  if ! . ./.env 2>/dev/null; then
    echo "!! 读取 .env 失败，无法判断是否启用了 Caddy。" >&2
    exit 1
  fi
  set +a
fi
PROFILE=()
if [ -n "${WORKBENCH_DOMAIN:-}" ]; then
  PROFILE=(--profile https)
fi

if [ ! -f "data/backups/$SNAPSHOT" ]; then
  echo "!! 找不到 data/backups/$SNAPSHOT" >&2
  exit 1
fi

echo "==> 给当前数据库拍「回滚前快照」..."
cp scripts/pre-deploy-snapshot.mjs data/.rollback-snapshot.mjs
cleanup() { rm -f data/.rollback-snapshot.mjs; }
trap cleanup EXIT
# 先取输出再判断，不用 `... | grep -q .`：grep 提前退出可能让上游拿到 SIGPIPE，
# 在 set -o pipefail 下会把「有容器在跑」误判成失败。
RUNNING="$(docker compose "${PROFILE[@]}" ps --status running -q workbench 2>/dev/null | head -1 || true)"
if [ -n "$RUNNING" ]; then
  docker compose "${PROFILE[@]}" exec -T workbench \
    env SNAPSHOT_PREFIX=回滚前快照- node /data/.rollback-snapshot.mjs
else
  echo "    应用未运行，用一次性容器拍快照..."
  docker compose "${PROFILE[@]}" run --rm -T --no-deps workbench \
    env SNAPSHOT_PREFIX=回滚前快照- node /data/.rollback-snapshot.mjs
fi

echo "==> 停止应用..."
docker compose "${PROFILE[@]}" stop workbench

echo "==> 恢复数据库：$SNAPSHOT"
cp "data/backups/$SNAPSHOT" data/workbench.sqlite
# -wal/-shm 不删会和新库对不上。
rm -f data/workbench.sqlite-wal data/workbench.sqlite-shm

echo "==> 重新启动..."
docker compose "${PROFILE[@]}" up -d

echo "==> 等待服务就绪..."
ready=0
for _ in $(seq 1 40); do
  if docker compose "${PROFILE[@]}" exec -T workbench node -e \
    "fetch('http://127.0.0.1:' + (process.env.WORKBENCH_PORT || 52341) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" \
    >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 3
done
if [ "$ready" != "1" ]; then
  echo "!! 服务未在 120 秒内就绪，请查看日志：docker compose ${PROFILE[*]} logs workbench --tail 50" >&2
  exit 1
fi
echo "==> 数据回滚完成。"
REMOTE

echo ""
echo "==> 数据已回退到 ${SNAPSHOT}。"
echo "    注意：只回滚了数据，代码仍是当前版本。若问题来自新代码，请在本机"
echo "    git checkout <上一个正常版本的 commit> 后重新发布。"
echo "    回滚前快照在线上 data/backups/回滚前快照-*.sqlite，必要时可再拿来恢复。"

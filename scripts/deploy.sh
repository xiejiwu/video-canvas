#!/usr/bin/env bash
# 一键部署（Linux / macOS），无需克隆仓库：
#   curl -fsSL https://raw.githubusercontent.com/xiejiwu/video-canvas/master/scripts/deploy.sh | bash
# 可选参数：bash -s -- --dir PATH --port 8080 --origin https://canvas.example.com --tag 0.1.6
set -euo pipefail

REPO="xiejiwu/video-canvas"
RAW="https://raw.githubusercontent.com/$REPO"
DIR="$PWD/video-canvas"
ORIGIN=""
TAG=""
PORT="33030"

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)    DIR="${2:?--dir 需要参数}"; shift 2 ;;
    --origin) ORIGIN="${2:?--origin 需要参数}"; shift 2 ;;
    --tag)    TAG="${2:?--tag 需要参数}"; shift 2 ;;
    --port)   PORT="${2:?--port 需要参数}"; shift 2 ;;
    -h|--help)
      echo "用法：deploy.sh [--dir 部署目录] [--port Web端口] [--origin 访问地址] [--tag 镜像版本]"
      echo "默认：目录 ./video-canvas，端口 33030，访问地址 http://localhost:<端口>，版本为 GitHub 上最新的正式版本（写成固定版本号，升级失败时才能回退）。镜像为私有时先 docker login ghcr.io"
      exit 0 ;;
    *) echo "[错误] 不支持的参数：$1" >&2; exit 2 ;;
  esac
done

[ -n "$ORIGIN" ] || ORIGIN="http://localhost:$PORT"

command -v curl >/dev/null 2>&1 || { echo "[错误] 需要 curl。" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "[错误] 未找到 Docker，请先安装。" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "[错误] 需要 Docker Compose v2。" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "[错误] Docker daemon 未运行。" >&2; exit 1; }

rand() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# 保留 Release 的原始 tag（兼容历史 0.8.4 与 v0.8.5），镜像版本统一去掉 v。
if [ -z "$TAG" ]; then
  RELEASE_REF="$(curl -fsSL --max-time 15 -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases/latest" \
    | grep -m1 '"tag_name"' | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)"
  [ -n "$RELEASE_REF" ] || { echo "[错误] 无法从 GitHub 获取最新 Release tag，请用 --tag 指定。" >&2; exit 1; }
else
  RELEASE_REF="$TAG"
fi
TAG="${RELEASE_REF#v}"
REF="$RELEASE_REF"
[ "$TAG" = "latest" ] && REF="master"

mkdir -p "$DIR"
cd "$DIR"

echo "==> 部署目录：$DIR，版本：$TAG"
# compose 文件在仓库根目录；取与镜像同一版本的那份
curl -fsSL "$RAW/$REF/docker-compose.yml" -o docker-compose.yml
curl -fsSL "$RAW/master/scripts/update.sh" -o update.sh && chmod +x update.sh || echo "[提示] 未能下载 update.sh，已跳过。" >&2

if [ -f .env ]; then
  echo "==> 沿用已有 .env（不重新生成密钥）"
else
  echo "==> 生成 .env"
  (umask 077; cat > .env <<EOF
POSTGRES_PASSWORD=$(rand)
APP_JWT_SECRET=$(rand)
APP_AI_SECRET_KEY=$(rand)
APP_SERVER_ALLOWED_ORIGINS=$ORIGIN
IMAGE_TAG=$TAG
WEB_PORT=$PORT
# 后台一键升级用的共享密钥；一键升级默认不启用，启用方法见 docker-compose.yml 里 updater 的注释
UPDATER_TOKEN=$(rand)
# 画布 Agent 是独立的服务，backend 和它靠这个令牌互相认；请当作密码保管
AGENT_SERVICE_TOKEN=$(rand)
IMAGE_OWNER=xiejiwu
EOF
)
  echo "    请备份 $DIR/.env：APP_AI_SECRET_KEY 丢失后，已加密保存的密钥无法解密。"
fi
# 将旧部署的镜像 owner 迁移到新仓库；保留其他部署密钥和配置。
if grep -qE '^IMAGE_OWNER=' .env; then
  sed -i.bak 's/^IMAGE_OWNER=.*/IMAGE_OWNER=xiejiwu/' .env && rm -f .env.bak
else
  printf '\nIMAGE_OWNER=xiejiwu\n' >> .env
fi
# 老部署的 .env 里没有 Agent 服务令牌（旧版本的 Agent 跑在 backend 容器里）：补一个，否则 backend 启用 Agent 时拒绝启动
if ! grep -qE '^AGENT_SERVICE_TOKEN=.{32,}' .env; then
  printf '\nAGENT_SERVICE_TOKEN=%s\n' "$(rand)" >> .env
  echo "==> 已在 .env 里补上 AGENT_SERVICE_TOKEN"
fi

echo "==> 拉取镜像"
docker compose pull

# bind mount 会遮蔽镜像内 /app/data/assets 的属主；部署前按镜像中的 app 用户修正宿主机目录。
ensure_assets_permissions() {
  local assets_dir="$DIR/data/assets" backend_image app_uid app_gid
  backend_image="$(docker compose config --images | grep 'video-canvas-backend:' | head -n1)"
  [ -n "$backend_image" ] || { echo "[错误] 无法确定 Backend 镜像，不能设置图片目录权限。" >&2; exit 1; }
  app_uid="$(docker run --rm --entrypoint sh "$backend_image" -c 'id -u app' 2>/dev/null)" || {
    echo "[错误] 无法读取 Backend 镜像中的 app UID。" >&2; exit 1;
  }
  app_gid="$(docker run --rm --entrypoint sh "$backend_image" -c 'id -g app' 2>/dev/null)" || {
    echo "[错误] 无法读取 Backend 镜像中的 app GID。" >&2; exit 1;
  }
  case "$app_uid:$app_gid" in *[!0-9:]*|:|*:) echo "[错误] Backend app UID/GID 无效：$app_uid:$app_gid" >&2; exit 1 ;; esac
  mkdir -p "$assets_dir"
  chown "$app_uid:$app_gid" "$assets_dir"
  find "$assets_dir" -mindepth 1 -type d -exec chown "$app_uid:$app_gid" {} +
  chmod 755 "$assets_dir"
  find "$assets_dir" -mindepth 1 -type d -exec chmod u+rwx {} +
  echo "    图片目录权限已设置：$assets_dir（app=$app_uid:$app_gid）"
}
ensure_assets_permissions

echo "==> 启动服务"
docker compose up -d --remove-orphans

echo "==> 等待服务就绪"
for _ in $(seq 1 60); do
  bad="$(docker compose ps --format '{{.Service}} {{.Health}}' | awk '$2 != "" && $2 != "healthy" {print $1}')"
  if [ -z "$bad" ] && docker compose ps --status running --services | grep -qx web; then
    echo
    echo "部署完成：http://localhost:$(grep -E '^WEB_PORT=' .env | cut -d= -f2)"
    echo "更新：cd $DIR && ./update.sh    日志：cd $DIR && docker compose logs -f backend web"
    exit 0
  fi
  sleep 3
done

echo "[错误] 3 分钟内服务未全部就绪：cd $DIR && docker compose logs --tail=100 backend plugin-runner" >&2
docker compose ps >&2
exit 1

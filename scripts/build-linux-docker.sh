#!/usr/bin/env bash
# 构建 linux/amd64 Docker 镜像，导出离线镜像 tar，并提取 Ubuntu 24 可用的单文件二进制。
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker 命令" >&2
  exit 1
fi
if ! docker buildx version >/dev/null 2>&1; then
  echo "需要 docker buildx（docker version 需包含 buildx 插件）" >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version || ''" 2>/dev/null || true)"
if [[ -z "${VERSION}" ]]; then
  VERSION="$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d)"
fi

TAG="codeai-ops-desk:linux-amd64-${VERSION}"
STABLE_TAG="codeai-ops-desk:linux-amd64"

BUILD_ARGS=()
if [[ -n "${CBM_VERSION:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CBM_VERSION=${CBM_VERSION}")
fi
if [[ -n "${CBM_DOWNLOAD_BASE:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CBM_DOWNLOAD_BASE=${CBM_DOWNLOAD_BASE}")
fi

echo "==> 构建 ${TAG} (linux/amd64)"
docker buildx build --platform linux/amd64 --load -t "${TAG}" -t "${STABLE_TAG}" ${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"} .

mkdir -p release
TAR="release/codeai-ops-desk-linux-amd64-${VERSION}.tar"

echo "==> 导出离线镜像 ${TAR}"
docker save "${TAG}" -o "${TAR}"

echo "==> 提取单文件二进制 release/ops-desk-linux-x64"
docker create --name ops-extract "${TAG}" >/dev/null
trap 'docker rm -f ops-extract >/dev/null 2>&1 || true' EXIT
docker cp ops-extract:/usr/local/bin/ops-desk release/ops-desk-linux-x64
docker rm ops-extract >/dev/null
trap - EXIT
chmod +x release/ops-desk-linux-x64

echo "镜像 tag: ${TAG}（同时标记 ${STABLE_TAG}）"
echo "离线镜像包: ${TAR}"
echo "单文件二进制: release/ops-desk-linux-x64（Ubuntu 24.04 可原生运行；CentOS 7 请使用 Docker 镜像）"

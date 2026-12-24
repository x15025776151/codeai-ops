#!/usr/bin/env bash
# 构建 CentOS 7（glibc 2.17）原生单文件二进制，并打包为 tar.gz。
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

BUILD_ARGS=()
if [[ -n "${CENTOS7_NODE_VERSION:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CENTOS7_NODE_VERSION=${CENTOS7_NODE_VERSION}")
fi
if [[ -n "${CENTOS7_NODE_URL:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CENTOS7_NODE_URL=${CENTOS7_NODE_URL}")
fi
if [[ -n "${CLAUDE_JS_VERSION:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CLAUDE_JS_VERSION=${CLAUDE_JS_VERSION}")
fi
if [[ -n "${CLAUDE_JS_URL:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CLAUDE_JS_URL=${CLAUDE_JS_URL}")
fi
if [[ -n "${CBM_VERSION:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CBM_VERSION=${CBM_VERSION}")
fi
if [[ -n "${CBM_DOWNLOAD_BASE:-}" ]]; then
  BUILD_ARGS+=(--build-arg "CBM_DOWNLOAD_BASE=${CBM_DOWNLOAD_BASE}")
fi

OUT="release/.centos7-out"
rm -rf "${OUT}"
mkdir -p release

echo "==> 构建 CentOS 7 原生二进制（glibc-217 Node + SEA）"
docker buildx build --platform linux/amd64 --target centos7-export \
  --output "type=local,dest=${OUT}" \
  ${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"} .

BIN="release/ops-desk-centos7-x64"
TARBALL="release/ops-desk-centos7-x64.tar.gz"
rm -rf "${BIN}"
mv "${OUT}/ops-desk-centos7-x64" "${BIN}"
rmdir "${OUT}"
chmod +x "${BIN}"

echo "==> 打包 ${TARBALL}"
tar -czf "${TARBALL}" -C release ops-desk-centos7-x64

node -e '
const crypto = require("crypto");
const fs = require("fs");
const file = process.argv[1];
console.log(`${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}  ${file}`);
' "${BIN}" > release/ops-desk-centos7-x64.sha256

echo "单文件二进制: ${BIN}"
echo "分发包: ${TARBALL}"
echo "校验和: release/ops-desk-centos7-x64.sha256"
echo "CentOS 7 运行示例: CODEAI_OPS_PORT=38771 CODEAI_OPS_HOME=~/.codeai-ops ./ops-desk-centos7-x64（需要系统已安装 git）"

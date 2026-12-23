#!/usr/bin/env bash
# 在 CentOS 7（glibc 2.17）容器中冒烟验证原生二进制：鉴权、首页资源、health、项目创建。
set -euo pipefail

cd "$(dirname "$0")/.."

IMAGE="${CENTOS7_IMAGE:-quay.io/pypa/manylinux2014_x86_64:latest}"
BIN="$PWD/release/ops-desk-centos7-x64"
PORT="${CODEAI_OPS_VERIFY_PORT:-39871}"
NAME="ops-centos7-verify-$$"
TMP="$(mktemp -d)"
BASE="http://127.0.0.1:${PORT}"

cleanup() {
  docker rm -f "${NAME}" >/dev/null 2>&1 || true
  rm -rf "${TMP}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  docker logs "${NAME}" >&2 2>/dev/null || true
  exit 1
}

if [[ ! -f "${BIN}" ]]; then
  echo "缺少 ${BIN}，请先运行 pnpm docker:build:centos7" >&2
  exit 1
fi

mkdir -p "${TMP}/repo"
git -C "${TMP}/repo" init -q
echo "export const ok = true;" > "${TMP}/repo/index.js"
git -C "${TMP}/repo" add .
git -C "${TMP}/repo" -c user.name=Smoke -c user.email=smoke@example.com commit -qm init

echo "==> 启动 CentOS 7 容器 ${NAME}（镜像 ${IMAGE}）"
docker run -d --name "${NAME}" -p "${PORT}:38772" \
  -v "${BIN}:/opt/ops-desk:ro" \
  -v "${TMP}/repo:/repos/smoke" \
  -e CODEAI_OPS_HOME=/tmp/data \
  -e CODEAI_OPS_HOST=0.0.0.0 \
  -e CODEAI_OPS_PORT=38772 \
  -e CODEAI_OPS_NO_OPEN=1 \
  "${IMAGE}" /opt/ops-desk >/dev/null

TOKEN=""
for _ in $(seq 1 60); do
  TOKEN="$(docker logs "${NAME}" 2>&1 | sed -n 's/^Access token: \([^ ]*\).*/\1/p' | tail -n 1)"
  if [[ -n "${TOKEN}" ]]; then break; fi
  sleep 0.5
done
if [[ -z "${TOKEN}" ]]; then
  fail "未在容器日志中找到 Access token"
fi
echo "==> Access token 已获取（${#TOKEN} 位）"

code="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/api/v1/agent-engine")"
[[ "${code}" == "401" ]] || fail "匿名 API 应返回 401，实际 ${code}"

home="$(curl -s "${BASE}/")"
[[ "${home}" == *'<div id="root">'* ]] || fail "GET / 未返回前端页面"

code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${TOKEN}" "${BASE}/api/v1/health")"
[[ "${code}" == "200" ]] || fail "/api/v1/health 应返回 200，实际 ${code}"

code="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
  -d '{"name":"smoke","repositories":[{"name":"smoke","path":"/repos/smoke"}]}' \
  "${BASE}/api/v1/projects")"
[[ "${code}" == "201" ]] || fail "POST /api/v1/projects 应返回 201，实际 ${code}"

echo "CentOS 7 native smoke test passed"

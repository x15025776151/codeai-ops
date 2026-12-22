#!/usr/bin/env bash
# 启动容器并对 Linux 镜像做冒烟验证：鉴权、首页资源、health、项目创建。
set -euo pipefail

cd "$(dirname "$0")/.."

fail() {
  echo "FAIL: $1" >&2
  docker logs "${NAME}" >&2 2>/dev/null || true
  exit 1
}

VERSION="$(node -p "require('./package.json').version || ''" 2>/dev/null || true)"
if [[ -z "${VERSION}" ]]; then
  VERSION="$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d)"
fi

TAG="${1:-codeai-ops-desk:linux-amd64}"
PORT="${CODEAI_OPS_VERIFY_PORT:-38771}"
NAME="ops-verify-$$"
DATA_VOL="ops-verify-data-$$"
BASE="http://127.0.0.1:${PORT}"

cleanup() {
  docker rm -f "${NAME}" >/dev/null 2>&1 || true
  docker volume rm "${DATA_VOL}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> 启动容器 ${NAME}（镜像 ${TAG}）"
docker run -d --name "${NAME}" -p "${PORT}:38771" -v "${DATA_VOL}:/data" "${TAG}" >/dev/null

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

docker exec "${NAME}" sh -c 'mkdir -p /tmp/smoke && cd /tmp/smoke && git init -q && echo "export const ok = true;" > index.js && git add . && git -c user.name=Smoke -c user.email=smoke@example.com commit -qm init' >/dev/null

code="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
  -d '{"name":"smoke","repositories":[{"name":"smoke","path":"/tmp/smoke"}]}' \
  "${BASE}/api/v1/projects")"
[[ "${code}" == "201" ]] || fail "POST /api/v1/projects 应返回 201，实际 ${code}"

echo "Linux docker smoke test passed: ${TAG}"

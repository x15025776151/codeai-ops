#!/usr/bin/env bash
# PostgreSQL 认证复现矩阵：CentOS 7 原生二进制 + PostgreSQL，覆盖普通 ASCII / 含 # / 全角 ＃ / md5 认证。
set -euo pipefail

cd "$(dirname "$0")/.."

IMAGE="${CENTOS7_IMAGE:-quay.io/pypa/manylinux2014_x86_64:latest}"
PG_IMAGE="${PG_IMAGE:-postgres:16.8}"
BIN="$PWD/release/ops-desk-centos7-x64"
PORT="${CODEAI_OPS_VERIFY_PORT:-39872}"
APP="ops-pg-app-$$"
DB="ops-pg-db-$$"
NET="ops-pg-net-$$"
TMP="$(mktemp -d)"
BASE="http://127.0.0.1:${PORT}"

cleanup() {
  docker rm -f "${APP}" "${DB}" >/dev/null 2>&1 || true
  docker network rm "${NET}" >/dev/null 2>&1 || true
  rm -rf "${TMP}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  docker logs "${APP}" >&2 2>/dev/null || true
  docker logs "${DB}" >&2 2>/dev/null || true
  exit 1
}

if [[ ! -f "${BIN}" ]]; then
  echo "缺少 ${BIN}，请先运行 pnpm docker:build:centos7" >&2
  exit 1
fi

mkdir -p "${TMP}/repo" "${TMP}/pg-init"
git -C "${TMP}/repo" init -q
echo "export const ok = true;" > "${TMP}/repo/index.js"
git -C "${TMP}/repo" add .
git -C "${TMP}/repo" -c user.name=Smoke -c user.email=smoke@example.com commit -qm init

cat > "${TMP}/pg-init/01-roles.sql" <<'SQL'
CREATE ROLE gplain LOGIN PASSWORD 'Abc123xyz';
CREATE ROLE ghash LOGIN PASSWORD 'Abc#123#xyz';
CREATE ROLE glead LOGIN PASSWORD '#Abc123';
CREATE ROLE gspec LOGIN PASSWORD $$A$b'c"d\e%f&g h$$;
CREATE ROLE gfull LOGIN PASSWORD 'Abc＃123';
SET password_encryption = 'md5';
CREATE ROLE gmd5 LOGIN PASSWORD 'Abc#123#xyz';
SQL
cat > "${TMP}/pg-init/02-hba.sh" <<'SH'
#!/usr/bin/env bash
set -e
{ echo 'host all gmd5 all md5'; cat "${PGDATA}/pg_hba.conf"; } > /tmp/pg_hba.new
mv /tmp/pg_hba.new "${PGDATA}/pg_hba.conf"
SH
chmod +x "${TMP}/pg-init/02-hba.sh"

echo "==> 启动容器网络 ${NET}"
docker network create "${NET}" >/dev/null

echo "==> 启动 PostgreSQL ${PG_IMAGE}"
docker run -d --name "${DB}" --network "${NET}" \
  -e POSTGRES_PASSWORD=initpass \
  -v "${TMP}/pg-init:/docker-entrypoint-initdb.d:ro" \
  "${PG_IMAGE}" >/dev/null

echo "==> 启动 CentOS 7 容器 ${APP}"
docker run -d --name "${APP}" --network "${NET}" -p "${PORT}:38772" \
  -v "${BIN}:/opt/ops-desk:ro" \
  -v "${TMP}/repo:/repos/smoke" \
  -e CODEAI_OPS_HOME=/tmp/data \
  -e CODEAI_OPS_HOST=0.0.0.0 \
  -e CODEAI_OPS_PORT=38772 \
  -e CODEAI_OPS_NO_OPEN=1 \
  "${IMAGE}" /opt/ops-desk >/dev/null

for _ in $(seq 1 60); do
  if docker exec "${DB}" pg_isready -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.5
done
docker exec "${DB}" pg_isready -U postgres >/dev/null || fail "PostgreSQL 未就绪"

TOKEN=""
for _ in $(seq 1 60); do
  TOKEN="$(docker logs "${APP}" 2>&1 | sed -n 's/^Access token: \([^ ]*\).*/\1/p' | tail -n 1)"
  if [[ -n "${TOKEN}" ]]; then break; fi
  sleep 0.5
done
[[ -n "${TOKEN}" ]] || fail "未在容器日志中找到 Access token"

project_id="$(curl -s -X POST \
  -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
  -d '{"name":"pg-matrix","repositories":[{"name":"smoke","path":"/repos/smoke"}]}' \
  "${BASE}/api/v1/projects" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data.id)}catch{console.log("")}})')"
[[ -n "${project_id}" ]] || fail "创建项目失败"

case_result() {
  local label="$1" user="$2" password="$3"
  local body
  body="$(printf '{"config":{"kind":"postgresql","name":"pg-%s","host":"%s","port":5432,"username":"%s","database":"postgres","environment":"default"},"secret":%s}' \
    "${label}" "${DB}" "${user}" "$(node -p 'JSON.stringify(process.argv[1])' "${password}")")"
  curl -s -w '\n%{http_code}' -X POST \
    -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' \
    -d "${body}" "${BASE}/api/v1/projects/${project_id}/resources" > "${TMP}/${label}.out"
  printf '%-8s %-8s %s %s\n' "${label}" "${user}" \
    "$(tail -n 1 "${TMP}/${label}.out")" "$(head -n 1 "${TMP}/${label}.out")"
}

echo "==> 保存 PostgreSQL 资源（结果：用例 用户 HTTP 响应）"
case_result plain gplain 'Abc123xyz'
case_result hash  ghash  'Abc#123#xyz'
case_result lead  glead  '#Abc123'
case_result spec  gspec  "A\$b'c\"d\\e%f&g h"
case_result full  gfull  'Abc＃123'
case_result md5   gmd5   'Abc#123#xyz'
echo "==> 错误密码（应返回 422 并写出 resource.sql.validate.failed 日志）"
case_result bad   gplain 'Wrong#Pass'

echo "==> 应用容器 resource 校验日志"
docker logs "${APP}" 2>&1 | grep -E 'resource\.(sql\.)?validate\.failed' || fail "未找到失败日志"

#!/usr/bin/env bash
set -euo pipefail

AGENT_IMAGE="${AGENT_IMAGE:-shadow-trader-agent:ci}"
API_IMAGE="${API_IMAGE:-shadow-trader-api:ci}"
WEB_IMAGE="${WEB_IMAGE:-shadow-trader-web:ci}"
POSTGRES_IMAGE="${POSTGRES_IMAGE:-postgres:16-alpine}"

SUFFIX="$$-$(date +%s)"
NET_NAME="shadow-trader-smoke-${SUFFIX}"
PG_NAME="st-smoke-pg-${SUFFIX}"
AGENT_NAME="st-smoke-agent-${SUFFIX}"
API_NAME="st-smoke-api-${SUFFIX}"
WEB_NAME="st-smoke-web-${SUFFIX}"

INTERNAL_KEY="smoke-internal-api-key-${SUFFIX}"
AGENT_KEY="smoke-agent-internal-key-${SUFFIX}"
DB_PASS="smoke-db-pass-${SUFFIX}"
DB_URL="postgresql://smoke:${DB_PASS}@${PG_NAME}:5432/smoke_db"

RUN_DIR=$(mktemp -d "${TMPDIR:-/tmp}/shadow-trader-smoke.XXXXXXXX")
PG_VOLUME=""
cleanup() {
  local result=$?
  trap - EXIT
  docker rm -fv "$WEB_NAME" "$API_NAME" "$AGENT_NAME" "$PG_NAME" >/dev/null 2>&1 || result=1
  docker network rm "$NET_NAME" >/dev/null 2>&1 || result=1
  if [ -n "$PG_VOLUME" ] && docker volume inspect "$PG_VOLUME" >/dev/null 2>&1; then
    echo "Smoke database volume was not removed" >&2
    result=1
  fi
  rm -rf "$RUN_DIR" || result=1
  if [ "$result" -eq 0 ]; then
    echo "==> Docker integration smoke test PASSED"
  fi
  exit "$result"
}
# Register cleanup before creating any Docker resources.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_healthy() {
  local name="$1"
  local max_attempts="${2:-40}"
  local status=""
  for _ in $(seq 1 "$max_attempts"); do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$name" 2>/dev/null || echo "missing")
    if [ "$status" = "healthy" ]; then
      return 0
    fi
    if [ "$status" = "unhealthy" ] || [ "$status" = "missing" ]; then
      echo "Container $name failed health check (status=$status). Logs:" >&2
      docker logs "$name" 2>&1 || true
      return 1
    fi
    sleep 1
  done
  echo "Timed out waiting for $name to become healthy (last status=$status). Logs:" >&2
  docker logs "$name" 2>&1 || true
  return 1
}

echo "==> Creating isolated Docker network ${NET_NAME}"
docker network create "$NET_NAME" >/dev/null

echo "==> Starting PostgreSQL 16 on isolated network"
docker run -d --name "$PG_NAME" --network "$NET_NAME" \
  -e POSTGRES_USER=smoke \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -e POSTGRES_DB=smoke_db \
  "$POSTGRES_IMAGE" >/dev/null
PG_VOLUME=$(docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}' "$PG_NAME")
test -n "$PG_VOLUME"

for _ in $(seq 1 30); do
  if docker exec "$PG_NAME" pg_isready -h 127.0.0.1 -U smoke -d smoke_db >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$PG_NAME" pg_isready -h 127.0.0.1 -U smoke -d smoke_db >/dev/null

echo "==> Verifying non-root users and absence of test files in production images"
agent_uid=$(docker run --rm --entrypoint id "$AGENT_IMAGE" -u)
api_uid=$(docker run --rm --entrypoint id "$API_IMAGE" -u)
web_uid=$(docker run --rm --entrypoint id "$WEB_IMAGE" -u)
echo "Container UIDs: agent=${agent_uid}, api=${api_uid}, web=${web_uid}"
test "$agent_uid" -ne 0
test "$api_uid" -ne 0
test "$web_uid" -ne 0

docker run --rm --entrypoint sh "$API_IMAGE" -c 'test ! -d src && test ! -d node_modules/nodemon && test -z "$(find dist -name "*.test.js" -o -name "routeTestFixtures.js")"'
docker run --rm --entrypoint sh "$AGENT_IMAGE" -c 'test ! -d tests && test ! -f requirements-dev.txt'
docker run --rm --entrypoint sh "$WEB_IMAGE" -c 'test ! -d tests && test ! -d browser'

echo "==> Running Prisma migrations (fresh + repeated idempotency) from production API image"
docker run --rm --network "$NET_NAME" \
  -e DATABASE_URL="$DB_URL" \
  "$API_IMAGE" ./node_modules/.bin/prisma migrate deploy
docker run --rm --network "$NET_NAME" \
  -e DATABASE_URL="$DB_URL" \
  "$API_IMAGE" ./node_modules/.bin/prisma migrate deploy
docker run --rm --network "$NET_NAME" \
  -e DATABASE_URL="$DB_URL" \
  "$API_IMAGE" ./node_modules/.bin/prisma migrate status

echo "==> Starting agent, API, and web containers with dynamic ports"
docker run -d --name "$AGENT_NAME" --network "$NET_NAME" \
  -e PORT=8080 \
  -e APP_ENV=production \
  -e AGENT_INTERNAL_KEY="$AGENT_KEY" \
  -e OPENAI_API_KEY=smoke-dummy-key \
  "$AGENT_IMAGE" >/dev/null

docker run -d --name "$API_NAME" --network "$NET_NAME" \
  -p 127.0.0.1::3011 \
  -e PORT=3011 \
  -e NODE_ENV=production \
  -e DATABASE_URL="$DB_URL" \
  -e DB_AUTO_INIT_SCHEMA=false \
  -e AGENT_HOSTPORT="${AGENT_NAME}:8080" \
  -e AGENT_INTERNAL_KEY="$AGENT_KEY" \
  -e INTERNAL_API_KEY="$INTERNAL_KEY" \
  -e STARTUP_SCAN_ENABLED=false \
  -e AUTOMATION_ENABLED=false \
  -e ALPACA_EXECUTION_MODE=paper \
  -e COINBASE_EXECUTION_MODE=paper \
  "$API_IMAGE" >/dev/null

docker run -d --name "$WEB_NAME" --network "$NET_NAME" \
  -p 127.0.0.1::3010 \
  -e PORT=3010 \
  -e NODE_ENV=production \
  -e API_INTERNAL_HOSTPORT="${API_NAME}:3011" \
  -e INTERNAL_API_KEY="$INTERNAL_KEY" \
  -e AUTH_TRUST_HOST=true \
  -e AUTH_SECRET="smoke-auth-secret-32-chars-minimum" \
  -e AUTH_URL="http://127.0.0.1:3010" \
  -e AUTH_GITHUB_ID=smoke-gh-id \
  -e AUTH_GITHUB_SECRET=smoke-gh-secret \
  -e AUTH_ALLOWED_EMAILS=smoke@example.com \
  "$WEB_IMAGE" >/dev/null

wait_healthy "$AGENT_NAME" 40
wait_healthy "$API_NAME" 40
wait_healthy "$WEB_NAME" 40

API_PORT=$(docker port "$API_NAME" 3011/tcp | head -n 1 | awk -F: '{print $NF}')
WEB_PORT=$(docker port "$WEB_NAME" 3010/tcp | head -n 1 | awk -F: '{print $NF}')
API_URL="http://127.0.0.1:${API_PORT}"
WEB_URL="http://127.0.0.1:${WEB_PORT}"

echo "==> Checking web unauthenticated /api/health and protected / redirect"
web_health_headers="$RUN_DIR/web-headers"
web_health_body=$(curl -fsS -D "$web_health_headers" "${WEB_URL}/api/health")
grep -qi '^cache-control:.*no-store' "$web_health_headers"
echo "$web_health_body" | grep -F '"status":"ok"' >/dev/null
echo "$web_health_body" | grep -F '"service":"shadow-trader-web"' >/dev/null

web_root_status=$(curl -s -o /dev/null -w '%{http_code}' "${WEB_URL}/")
echo "Unauthenticated web / status: ${web_root_status}"
test "$web_root_status" -eq 302 -o "$web_root_status" -eq 307

echo "==> Checking API liveness, auth enforcement, readiness, correlation ID, and API->agent comms"
curl -fsS "${API_URL}/health" | grep -F '"status":"ok"' >/dev/null

no_auth_status=$(curl -s -o /dev/null -w '%{http_code}' "${API_URL}/api/observability/health")
bad_auth_status=$(curl -s -o /dev/null -w '%{http_code}' -H "x-api-key: wrong-key" "${API_URL}/api/observability/health")
test "$no_auth_status" -eq 401
test "$bad_auth_status" -eq 401

ready_headers="$RUN_DIR/ready-headers"
ready_body=$(curl -fsS -D "$ready_headers" \
  -H "x-api-key: ${INTERNAL_KEY}" \
  -H "x-request-id: docker-smoke-req-1" \
  "${API_URL}/api/observability/health")
grep -qi '^x-request-id: docker-smoke-req-1' "$ready_headers"
echo "$ready_body" | grep -F '"status":"ok"' >/dev/null
echo "$ready_body" | grep -F '"database":{"reachable":true}' >/dev/null
echo "$ready_body" | grep -F '"agent":{"reachable":true' >/dev/null
# Ensure internal URLs and credentials never leak in readiness payload
if echo "$ready_body" | grep -qE "${AGENT_NAME}|${PG_NAME}|${DB_PASS}|${INTERNAL_KEY}|${AGENT_KEY}"; then
  echo "Sensitive internal detail leaked in readiness response: $ready_body" >&2
  exit 1
fi

# A static registry also has providers. Require a correlated 200 from the private agent.
models_id="smoke-models-$SUFFIX"
models_body=$(curl -fsS -H "x-api-key: ${INTERNAL_KEY}" -H "x-request-id: $models_id" "${API_URL}/api/agent/models")
echo "$models_body" | grep -F '"source":"agent"' >/dev/null
docker logs "$AGENT_NAME" 2>&1 | grep -F "\"requestId\":\"$models_id\"" | \
  grep -F '"path":"/models"' | grep -F '"statusCode":200' >/dev/null
# An incorrect shared key must also fail directly, without the API fallback.
docker exec "$API_NAME" node -e '
  fetch("http://" + process.env.AGENT_HOSTPORT + "/models", {
    headers: {"x-agent-key": "wrong-smoke-key"}, signal: AbortSignal.timeout(5000)
  }).then(res => process.exit(res.status === 401 ? 0 : 1));
'

echo "==> Testing dependency outage (503) and recovery (200)"
docker stop --time 5 "$AGENT_NAME" >/dev/null
degraded_status=$(curl -s -o "$RUN_DIR/degraded.json" -w '%{http_code}' \
  -H "x-api-key: ${INTERNAL_KEY}" \
  "${API_URL}/api/observability/health")
echo "Readiness while agent stopped: HTTP ${degraded_status}"
test "$degraded_status" -eq 503
grep -F '"status":"degraded"' "$RUN_DIR/degraded.json" >/dev/null
curl -fsS -H "x-api-key: ${INTERNAL_KEY}" "${API_URL}/api/agent/models" | grep -F '"source":"fallback"' >/dev/null
# Liveness must remain 200 during dependency outage
curl -fsS "${API_URL}/health" | grep -F '"status":"ok"' >/dev/null

docker start "$AGENT_NAME" >/dev/null
wait_healthy "$AGENT_NAME" 40
recovered_status=$(curl -s -o /dev/null -w '%{http_code}' \
  -H "x-api-key: ${INTERNAL_KEY}" \
  "${API_URL}/api/observability/health")
echo "Readiness after agent recovery: HTTP ${recovered_status}"
test "$recovered_status" -eq 200

echo "==> Verifying PID 1 and graceful shutdown across all three application containers"
api_pid1=$(docker exec "$API_NAME" cat /proc/1/comm)
web_pid1=$(docker exec "$WEB_NAME" cat /proc/1/comm)
agent_pid1=$(docker exec "$AGENT_NAME" cat /proc/1/comm)
echo "PID 1 processes: api=${api_pid1}, web=${web_pid1}, agent=${agent_pid1}"
test "$api_pid1" = "node"
case "$web_pid1" in
  node|next-server*) ;;
  *) echo "Unexpected web PID 1: $web_pid1" >&2; exit 1 ;;
esac
case "$agent_pid1" in
  python|python3|python3.11) ;;
  *) echo "Unexpected agent PID 1: $agent_pid1" >&2; exit 1 ;;
esac

docker stop --time 10 "$API_NAME" >/dev/null
api_exit=$(docker wait "$API_NAME")
echo "API exit code: ${api_exit}"
test "$api_exit" = "0"
docker logs "$API_NAME" 2>&1 | grep -F 'Shadow Trader API shutdown complete.' >/dev/null

docker stop --time 10 "$AGENT_NAME" >/dev/null
agent_exit=$(docker wait "$AGENT_NAME")
echo "Agent exit code: ${agent_exit}"
test "$agent_exit" = "0"

docker stop --time 10 "$WEB_NAME" >/dev/null
web_exit=$(docker wait "$WEB_NAME")
echo "Web exit code: ${web_exit}"
# Next.js standalone node server exits 0 or 143 (SIGTERM without custom handler) cleanly before timeout
test "$web_exit" = "0" -o "$web_exit" = "143"

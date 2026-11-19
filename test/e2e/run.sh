#!/usr/bin/env bash
# Starts throwaway MongoDB + Mosquitto in Docker, runs dataq-store against them,
# publishes test messages and checks the API. Usage: test/e2e/run.sh
set -euo pipefail
cd "$(dirname "$0")"
compose() { docker compose -f docker-compose.yml "$@"; }

cleanup() {
  [[ -n "${PID:-}" ]] && kill "$PID" 2>/dev/null || true
  compose down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

compose up -d --wait >/dev/null
for i in $(seq 1 30); do
  compose exec -T mongo mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 1
done

TOKEN=$(openssl rand -hex 16)
MQTT_URL=mqtt://127.0.0.1:18830 MQTT_CLIENT_ID=dataq-store-e2e \
MONGO_URL=mongodb://127.0.0.1:27117 MONGO_DB=dataq-store-e2e \
PORT=3311 API_TOKENS="other-token,$TOKEN" LOG_LEVEL=warn \
  node ../../src/index.js &
PID=$!
for i in $(seq 1 30); do
  curl -sf http://127.0.0.1:3311/api/health >/dev/null && break
  sleep 0.5
done
sleep 1

TOKEN=$TOKEN API=http://127.0.0.1:3311 node e2e.mjs

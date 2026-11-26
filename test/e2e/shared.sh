#!/usr/bin/env bash
# Runs the shared-database test (dataq-store on an Analyzer database) in Docker. Usage: test/e2e/migrate.sh
set -euo pipefail
cd "$(dirname "$0")"
compose() { docker compose -f docker-compose.yml "$@"; }
trap 'compose down -v >/dev/null 2>&1 || true' EXIT
compose up -d --wait >/dev/null
for i in $(seq 1 30); do
  compose exec -T mongo mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 1
done
node shared.mjs
node admin.mjs
node retention.mjs
node counters.mjs
OCCUPANCY_TEST_MQTT_URL=mqtt://127.0.0.1:18830 node occupancy.mjs

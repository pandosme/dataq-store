#!/usr/bin/env bash
# Runs the standalone compose stack with a test broker.
#   test/e2e/stack.sh up     start, publish test data, check the API through the container
#   test/e2e/stack.sh down   stop and remove everything
set -euo pipefail
cd "$(dirname "$0")/../.."
ENV=test/e2e/stack.env
compose() { docker compose -p dataq-store-stack --env-file "$ENV" -f docker-compose.yml -f docker-compose.dev.yml -f test/e2e/stack.override.yml "$@"; }
if [[ "${1:-up}" == down ]]; then compose down -v; rm -f "$ENV"; exit 0; fi
[[ ! -e "$ENV" ]] || { echo "$ENV already exists; stop the test stack before starting it again" >&2; exit 1; }

TOKEN=$(openssl rand -hex 16)
cat > "$ENV" <<ENVEOF
STACK_MQTT_URL=mqtt://mosquitto:1883
MQTT_CLIENT_ID=dataq-store-stack
MONGO_DB=dataq-store
DATAQ_API_PORT=3312
API_TOKENS=$TOKEN
GRAFANA_PORT=3301
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 12)
DATAQ_ADMIN_PASSWORD=$(openssl rand -hex 12)
DATAQ_STORE_TOKEN=$TOKEN
ENVEOF
compose up -d --build --wait
TOKEN=$TOKEN API=http://127.0.0.1:3312 node test/e2e/e2e.mjs
for uid in dataq-scene dataq-occupancy dataq-counter dataq-speed; do
  curl --retry 30 --retry-delay 1 --retry-all-errors -fsS -o /dev/null "http://127.0.0.1:3301/api/dashboards/uid/$uid"
done
echo "Grafana: http://localhost:3301/d/dataq-scene (anonymous viewer)"

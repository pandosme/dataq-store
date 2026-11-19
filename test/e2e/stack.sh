#!/usr/bin/env bash
# Runs the real compose stack (image + mongo + grafana profiles) with a test broker.
#   test/e2e/stack.sh up     start, publish test data, check the API through the container
#   test/e2e/stack.sh down   stop and remove everything
set -euo pipefail
cd "$(dirname "$0")/../.."
ENV=test/e2e/stack.env
compose() { docker compose -p dataq-store-stack --env-file "$ENV" -f docker-compose.yml -f test/e2e/stack.override.yml \
  --profile mongo --profile grafana "$@"; }
if [[ "${1:-up}" == down ]]; then compose down -v; rm -f "$ENV"; exit 0; fi

TOKEN=$(openssl rand -hex 16)
cat > "$ENV" <<ENVEOF
MQTT_URL=mqtt://mosquitto:1883
MQTT_CLIENT_ID=dataq-store-stack
MONGO_URL=mongodb://mongo:27017
MONGO_DB=dataq-store
PORT=3312
API_TOKENS=$TOKEN
GRAFANA_PORT=3301
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 12)
DATAQ_STORE_TOKEN=$TOKEN
ENVEOF
# The dataq-store service reads env_file .env; use the test values for this run.
[[ -e .env ]] && { echo ".env exists, refusing to overwrite it"; exit 1; }
cp "$ENV" .env
trap 'rm -f .env' EXIT
compose up -d --build --wait
TOKEN=$TOKEN API=http://127.0.0.1:3312 node test/e2e/e2e.mjs
echo "Grafana: http://localhost:3301/d/dataq-scene (anonymous viewer)"

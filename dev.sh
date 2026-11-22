#!/usr/bin/env bash
# Development stack on this PC (see docker-compose.dev.yml).
#   ./dev.sh up        build and start; API http://localhost:3311, Grafana http://localhost:3300
#   ./dev.sh down      stop (Grafana's data volume is kept; add -v to remove it)
#   ./dev.sh logs      follow the logs
#   ./dev.sh dashboard rebuild the dashboard JSON; the dev Grafana reloads it within ~10 s
# Changes under src/ restart the API automatically; package.json changes need ./dev.sh up again.
set -euo pipefail
cd "$(dirname "$0")"
compose() { docker compose -p dataq-store-dev --env-file .env.dev -f docker-compose.dev.yml "$@"; }
[[ -e .env.dev ]] || { echo "No .env.dev: run dev/create-mongo-user.sh first (see dev/.env.dev.example)"; exit 1; }
case "${1:-}" in
  up)        compose up -d --build --wait
             curl -s http://localhost:${DEV_API_PORT:-3311}/api/health; echo
             echo "Grafana: http://localhost:${DEV_GRAFANA_PORT:-3300}" ;;
  down)      shift; compose down "$@" ;;
  logs)      compose logs -f --tail 50 ;;
  dashboard) python3 grafana/build-dashboard.py ;;
  *)         awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 2 ;;
esac

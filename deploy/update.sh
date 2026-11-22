#!/usr/bin/env bash
# Updates a production checkout of dataq-store from GitHub. Run it on the production host:
#
#   deploy/update.sh              pull origin/main, then rebuild what changed
#   deploy/update.sh <ref>        deploy a tag, branch or commit instead, e.g. to roll back
#   deploy/update.sh --check      show what would be deployed, change nothing
#   deploy/update.sh --force      rebuild backend and dashboard even if nothing changed
#
# From the dev PC: ssh <host> <checkout>/deploy/update.sh
#
# What it does:
#   backend    if src/, package*.json, Dockerfile or docker-compose.yml changed:
#              docker compose up -d --build, then wait until /api/health reports MQTT connected
#   dashboard  rebuild the Grafana dashboard into DASH_OUT (Grafana re-reads it within ~10 s);
#              the previous file is kept as <file>.bak-<stamp>
# Every deploy is appended to DEPLOYED. Site settings come from deploy.env next to
# docker-compose.yml (git-ignored; see deploy/deploy.env.example).
set -euo pipefail
cd "$(dirname "$0")/.."

# Everything runs inside main(): bash reads the whole function before running it, so the
# git checkout below can replace this file safely.
main() {

  check=false; force=false; ref=origin/main
  for a in "$@"; do
    case "$a" in
      --check) check=true ;;
      --force) force=true ;;
      -h|--help) awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
      *) ref=$a ;;
    esac
  done

  [[ -f deploy.env ]] || { echo "deploy.env missing: copy deploy/deploy.env.example and fill it in" >&2; exit 1; }
  # shellcheck disable=SC1091
  source deploy.env
  : "${DASH_OUT:?set DASH_OUT in deploy.env}"
  DASH_UID=${DASH_UID:-dataq-scene}
  DS_UID=${DS_UID:-dataq-store}
  HEALTH_URL=${HEALTH_URL:-http://localhost:${PORT:-3310}/api/health}

  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    echo "Tracked files were edited on this host; commit them in the dev repo instead:" >&2
    git status --short --untracked-files=no >&2
    exit 1
  fi

  git fetch --quiet --tags origin
  old=$(git rev-parse HEAD)
  new=$(git rev-parse "$ref^{commit}")
  echo "deployed: $(git log -1 --format='%h %s' "$old")"
  echo "target:   $(git log -1 --format='%h %s' "$new")  ($ref)"
  if [[ "$old" == "$new" ]] && ! $force; then echo "Nothing to deploy."; exit 0; fi
  [[ "$old" != "$new" ]] && git log --oneline "$old..$new" | sed 's/^/  + /'

  changed=$(git diff --name-only "$old" "$new")
  backend=false; dashboard=false
  grep -qE '^(src/|package(-lock)?\.json$|Dockerfile$|\.dockerignore$|docker-compose\.yml$)' <<<"$changed" && backend=true
  grep -qE '^grafana/' <<<"$changed" && dashboard=true
  $force && { backend=true; dashboard=true; }
  echo "backend: $($backend && echo rebuild || echo unchanged)   dashboard: $($dashboard && echo rebuild || echo unchanged)"
  $check && exit 0

  stamp=$(date +%Y%m%d-%H%M%S)
  git checkout --quiet --detach "$new"

  if $backend; then
    docker compose up -d --build
    echo -n "backend: waiting for health"
    ok=false
    for _ in $(seq 1 30); do
      if curl -sf -m 3 "$HEALTH_URL" | grep -q '"mqttConnected":true'; then ok=true; break; fi
      echo -n "."; sleep 2
    done
    if ! $ok; then
      echo; echo "backend NOT healthy after 60 s: docker logs --tail 50 dataq-store" >&2
      echo "roll back with: deploy/update.sh $(git rev-parse --short "$old")" >&2
      echo "$(date -Is) FAILED backend $(git rev-parse --short "$new")" >> DEPLOYED
      exit 1
    fi
    echo " ok"
  fi

  if $dashboard; then
    tmp=$(mktemp)
    python3 grafana/build-dashboard.py --ds-uid "$DS_UID" --uid "$DASH_UID" \
      ${DASH_CAMERA:+--camera "$DASH_CAMERA"} ${DASH_TITLE:+--title "$DASH_TITLE"} --out "$tmp" >/dev/null
    if [[ -f "$DASH_OUT" ]] && cmp -s "$tmp" "$DASH_OUT"; then
      echo "dashboard: unchanged"
    else
      [[ -f "$DASH_OUT" ]] && cp -p "$DASH_OUT" "$DASH_OUT.bak-$stamp"
      cp "$tmp" "$DASH_OUT"; chmod 644 "$DASH_OUT"
      echo "dashboard: updated $DASH_OUT"
    fi
    rm -f "$tmp"
  fi

  echo "$(date -Is) $(git rev-parse --short "$new") ($ref) backend=$backend dashboard=$dashboard" >> DEPLOYED
  echo "Done. Roll back with: deploy/update.sh $(git rev-parse --short "$old")"
}
main "$@"
exit

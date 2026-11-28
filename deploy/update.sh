#!/usr/bin/env bash
# Updates a production checkout of dataq-store from GitHub, for a host that already runs
# MongoDB and Grafana (deploy/compose.external.yml). Run it on the production host:
#
#   deploy/update.sh              deploy origin/main, rebuilding only what changed
#   deploy/update.sh <ref>        deploy a tag, branch or commit instead, e.g. to roll back
#   deploy/update.sh --check      show what would be deployed, change nothing
#   deploy/update.sh --force      rebuild backend and dashboards even if nothing changed
#
# From the dev PC use deploy/remote.sh: it runs the tests, then runs the *target* commit's copy
# of this script over ssh (DATAQ_CHECKOUT=<checkout> bash <(git show <sha>:deploy/update.sh) <sha>),
# so a deploy never depends on the older script that is still checked out.
#
# What it does:
#   backend     if src/, package*.json, Dockerfile, .dockerignore or deploy/compose.external.yml
#               changed: with DATAQ_STORE_IMAGE in deploy.env, pull <image>:<commit> (published by
#               deploy/publish.sh) and recreate; without it, docker compose up -d --build. Then wait
#               until /api/health reports MQTT connected
#   dashboards  rebuild Flow, Occupancy, Counter and Speed into DASH_DIR (Grafana re-reads them within ~10 s);
#               if grafana/ or this script changed; a changed file is first kept as <file>.bak-<stamp>
# Every deploy is appended to DEPLOYED. Site settings come from deploy.env in the checkout root
# (git-ignored; see deploy/deploy.env.example). Application settings stay in .env.
set -euo pipefail
cd "${DATAQ_CHECKOUT:-$(dirname "$0")/..}"

# Everything runs inside main(): bash reads the whole function before running it, so the
# git checkout below can replace this file safely.
main() {
  check=false; force=false; ref=origin/main
  for a in "$@"; do
    case "$a" in
      --check) check=true ;;
      --force) force=true ;;
      -h|--help) awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
      -*) echo "unknown option $a" >&2; exit 2 ;;
      *) ref=$a ;;
    esac
  done

  [[ -f deploy.env ]] || { echo "deploy.env missing: copy deploy/deploy.env.example and fill it in" >&2; exit 1; }
  [[ -f .env ]] || { echo ".env missing: see .env.example" >&2; exit 1; }
  # shellcheck disable=SC1091
  source deploy.env
  : "${DASH_DIR:?set DASH_DIR in deploy.env}"
  [[ -d "$DASH_DIR" ]] || { echo "DASH_DIR $DASH_DIR does not exist" >&2; exit 1; }
  DASH_UID=${DASH_UID:-dataq-scene}
  OCC_UID=${OCC_UID:-dataq-occupancy}
  COUNTER_UID=${COUNTER_UID:-dataq-counter}
  SPEED_UID=${SPEED_UID:-dataq-speed}
  DS_UID=${DS_UID:-dataq-store}
  HEALTH_URL=${HEALTH_URL:-http://localhost:${PORT:-3310}/api/health}
  compose=(docker compose -p dataq-store --project-directory . -f deploy/compose.external.yml)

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
  backend=false; dashboards=false
  grep -qE '^(src/|package(-lock)?\.json$|Dockerfile$|\.dockerignore$|deploy/compose\.external\.yml$)' <<<"$changed" && backend=true
  grep -qE '^(grafana/|deploy/update\.sh$)' <<<"$changed" && dashboards=true
  $force && { backend=true; dashboards=true; }
  if [[ -n "${DATAQ_STORE_IMAGE:-}" ]]; then
    export DATAQ_STORE_IMAGE DATAQ_STORE_TAG; DATAQ_STORE_TAG=$(git rev-parse --short=7 "$new")
    how="pull $DATAQ_STORE_IMAGE:$DATAQ_STORE_TAG"
  else
    how=rebuild
  fi
  echo "backend: $($backend && echo "$how" || echo unchanged)   dashboards: $($dashboards && echo rebuild || echo unchanged)"
  if grep -qE '^(RETENTION_ENABLED=false)' .env; then
    echo "retention: off (RETENTION_ENABLED=false in .env)"
  else
    echo "retention: ON - daily cleanup deletes data older than the retention settings" >&2
  fi
  $check && exit 0

  stamp=$(date +%Y%m%d-%H%M%S)
  git checkout --quiet --detach "$new"

  if $backend; then
    if [[ -n "${DATAQ_STORE_IMAGE:-}" ]]; then
      "${compose[@]}" pull dataq-store || {
        echo "pull failed: publish the image first (deploy/publish.sh $DATAQ_STORE_TAG on the dev PC)" >&2
        git checkout --quiet --detach "$old"; exit 1; }
      "${compose[@]}" up -d --no-build
    else
      "${compose[@]}" up -d --build
    fi
    echo -n "backend: waiting for health"
    ok=false
    for _ in $(seq 1 60); do
      if curl -sf -m 3 "$HEALTH_URL" | grep -q '"mqttConnected":true'; then ok=true; break; fi
      echo -n "."; sleep 2
    done
    if ! $ok; then
      echo; echo "backend NOT healthy after 120 s: docker logs --tail 50 dataq-store" >&2
      echo "roll back with: deploy/update.sh $(git rev-parse --short "$old")" >&2
      echo "$(date -Is) FAILED backend $(git rev-parse --short "$new")" >> DEPLOYED
      exit 1
    fi
    echo " ok"
  fi

  if $dashboards; then
    build() { # <file name> <uid> [build-dashboard.py options]
      local out="$DASH_DIR/$1" uid=$2 tmp; shift 2
      tmp=$(mktemp)
      python3 grafana/build-dashboard.py --ds-uid "$DS_UID" --uid "$uid" "$@" --out "$tmp" >/dev/null
      if [[ -f "$out" ]] && cmp -s "$tmp" "$out"; then
        echo "dashboard: $1 unchanged"
      else
        [[ -f "$out" ]] && cp -p "$out" "$out.bak-$stamp"
        cp "$tmp" "$out"; chmod 644 "$out"
        echo "dashboard: updated $out"
      fi
      rm -f "$tmp"
    }
    build "$DASH_UID.json" "$DASH_UID" ${DASH_CAMERA:+--camera "$DASH_CAMERA"} ${DASH_TITLE:+--title "$DASH_TITLE"}
    build "$OCC_UID.json" "$OCC_UID" --occupancy
    build "$COUNTER_UID.json" "$COUNTER_UID" --counter
    build "$SPEED_UID.json" "$SPEED_UID" --speed
  fi

  echo "$(date -Is) $(git rev-parse --short "$new") ($ref) backend=$backend dashboards=$dashboards" >> DEPLOYED
  echo "Done. Roll back with: deploy/update.sh $(git rev-parse --short "$old")"
}
main "$@"
exit

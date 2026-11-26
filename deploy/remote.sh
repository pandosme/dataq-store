#!/usr/bin/env bash
# Deploys from the dev PC to a production host that runs deploy/update.sh (see that file).
#
#   deploy/remote.sh              test, then deploy this checkout's HEAD (must be pushed)
#   deploy/remote.sh --check      show what would be deployed, change nothing
#   deploy/remote.sh <ref>        deploy a tag or commit, e.g. to roll back (no tests)
#   deploy/remote.sh --force      rebuild backend and dashboards even if nothing changed
#   deploy/remote.sh --skip-tests deploy HEAD without running npm test
#
# Host settings come from remote.env in the checkout root (git-ignored):
#   DEPLOY_HOST=<ssh host>        DEPLOY_DIR=<checkout path on that host>
#
# The production host pulls the commit from GitHub, so it must be pushed first. The host
# runs the newer of the deployed and target commit's deploy/update.sh, so new deploy logic
# applies at once and a rollback still uses the current script.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f remote.env ]] || { echo "remote.env missing: set DEPLOY_HOST and DEPLOY_DIR" >&2; exit 1; }
# shellcheck disable=SC1091
source remote.env
: "${DEPLOY_HOST:?set DEPLOY_HOST in remote.env}" "${DEPLOY_DIR:?set DEPLOY_DIR in remote.env}"

opts=(); ref=""; tests=true
for a in "$@"; do
  case "$a" in
    --check|--force) opts+=("$a") ;;
    --skip-tests) tests=false ;;
    -h|--help) awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    -*) echo "unknown option $a" >&2; exit 2 ;;
    *) ref=$a ;;
  esac
done

git fetch --quiet origin
if [[ -z "$ref" ]]; then
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    echo "Uncommitted changes: commit (and push) before deploying." >&2
    git status --short --untracked-files=no >&2
    exit 1
  fi
  ref=HEAD
else
  tests=false
fi
sha=$(git rev-parse "$ref^{commit}")
if [[ -z "$(git branch -r --contains "$sha" 2>/dev/null)" ]] && ! git tag --points-at "$sha" | grep -q .; then
  echo "$(git log -1 --format='%h %s' "$sha") is not on GitHub yet: git push first." >&2
  exit 1
fi
if $tests && [[ ! " ${opts[*]} " == *" --check "* ]]; then
  echo "== npm test"
  npm test --silent
fi

echo "== deploying $(git log -1 --format='%h %s' "$sha") to $DEPLOY_HOST:$DEPLOY_DIR"
remote=$(cat <<REMOTE
set -euo pipefail
cd $(printf %q "$DEPLOY_DIR")
git fetch --quiet --tags origin
script=$sha
git merge-base --is-ancestor $sha HEAD && script=HEAD
DATAQ_CHECKOUT="\$PWD" bash <(git show "\$script:deploy/update.sh") ${opts[*]:-} $sha
REMOTE
)
ssh -t "$DEPLOY_HOST" "bash -c $(printf %q "$remote")"

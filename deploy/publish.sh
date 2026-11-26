#!/usr/bin/env bash
# Builds the dataq-store and Grafana images from a pushed commit and pushes them to Docker Hub.
# Run it on the dev PC (logged in with `docker login`):
#
#   deploy/publish.sh            build and push HEAD (must be committed and pushed)
#   deploy/publish.sh <ref>      build and push a tag or commit, e.g. to republish an old version
#   deploy/publish.sh --no-latest <ref>   push only the commit tag, leave :latest alone
#
# Images: $DATAQ_IMAGE_NAMESPACE/dataq-store and $DATAQ_IMAGE_NAMESPACE/dataq-store-grafana
# (default namespace pandosme), each tagged with the 7-character commit and :latest.
# Hosts then pull instead of building: deploy/update.sh pulls <image>:<commit> when
# DATAQ_STORE_IMAGE is set in deploy.env, and a host without a checkout runs
# `docker compose pull && docker compose up -d` with the tag in its .env.
# The build uses `git archive` of the commit, so untracked files never end up in an image.
set -euo pipefail
cd "$(dirname "$0")/.."

latest=true; ref=HEAD
for a in "$@"; do
  case "$a" in
    --no-latest) latest=false ;;
    -h|--help) awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    -*) echo "unknown option $a" >&2; exit 2 ;;
    *) ref=$a ;;
  esac
done

ns=${DATAQ_IMAGE_NAMESPACE:-pandosme}
git fetch --quiet --tags origin
if [[ "$ref" == HEAD && -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Uncommitted changes: commit (and push) before publishing." >&2
  exit 1
fi
sha=$(git rev-parse --short=7 "$ref^{commit}")
if [[ -z "$(git branch -r --contains "$sha" 2>/dev/null)" ]] && ! git tag --points-at "$sha" | grep -q .; then
  echo "$sha is not on GitHub yet: git push first." >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$sha" | tar -x -C "$tmp"

echo "== building $(git log -1 --format='%h %s' "$sha")"
docker build -q -t "$ns/dataq-store:$sha" -f "$tmp/Dockerfile" "$tmp"
docker build -q -t "$ns/dataq-store-grafana:$sha" -f "$tmp/grafana/Dockerfile" "$tmp"

for image in dataq-store dataq-store-grafana; do
  docker push -q "$ns/$image:$sha"
  if $latest; then
    docker tag "$ns/$image:$sha" "$ns/$image:latest"
    docker push -q "$ns/$image:latest"
  fi
done
echo "Published $ns/dataq-store:$sha and $ns/dataq-store-grafana:$sha$($latest && echo ' (+ :latest)')"

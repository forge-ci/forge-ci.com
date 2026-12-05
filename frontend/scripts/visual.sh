#!/bin/sh
# Run the Playwright screenshot specs in the image that gates deploys.
#
# Baselines only match there: fonts and the Chromium build differ on developer
# machines. Extra arguments go to Playwright, for example:
#   npm run test:visual
#   npm run test:visual:update          # rewrite baselines after an intended change
#   npm run test:visual -- -g "By host"
set -eu

frontend="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(dirname "$frontend")"
image="forge-ci-com-web-deps"
shots="e2e/__screenshots__"

docker build --quiet --target web-deps --tag "$image" "$repo" >/dev/null

# As in the gate, Chromium's scratch files stay in memory.
container="$(docker create --tmpfs /tmp:exec --env FORGE_VISUAL=1 "$image" npx playwright test e2e/visual "$@")"
trap 'docker rm --force "$container" >/dev/null' EXIT

tar -C "$frontend" --exclude ./node_modules --exclude ./dist -cf - . |
  docker cp - "$container":/repo/frontend/

status=0
docker start --attach "$container" || status=$?

# Bring back new or rewritten baselines; a failing run leaves them untouched.
if [ "$status" -eq 0 ]; then
  mkdir -p "$frontend/$shots"
  docker cp "$container":/repo/frontend/"$shots"/. "$frontend/$shots"/ 2>/dev/null || true
fi
exit "$status"

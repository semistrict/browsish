#!/usr/bin/env bash
# Run against an already packaged Linux image. Only the two test modules enter the container.
set -euo pipefail
cd "$(dirname "$0")/.."
image="${1:?pass the packaged Browsish Docker image}"
sha=$(git rev-parse HEAD)
mkdir -p target/release-session
out="target/release-session/$sha.json"
tmp=$(mktemp -d)
name="browsish-smoke-${tmp##*.}"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
jq -n --arg commit "$sha" '{commit:$commit,stage:"image",passed:false}' > "$out"
id=$(docker image inspect --format '{{.Id}}' "$image")
run=(docker run --platform linux/amd64 --network none --user browsish --shm-size 1g)
version=$("${run[@]}" --rm --entrypoint /opt/browsish/chrome "$id" --version)
[[ $version =~ ^Chromium[[:space:]]+([0-9.]+)[[:space:]]*$ ]]
version=${BASH_REMATCH[1]}
save() {
  jq -n --arg commit "$sha" --arg image "$id" --arg chromium "$version" \
    --argjson result "$1" --argjson passed "$2" \
    '{commit:$commit,image:$image,chromium:$chromium,passed:$passed} + $result' > "$out"
}
save '{"stage":"launch"}' false
status=0
"${run[@]}" --name "$name" -e NODE_PATH=/opt/browsish-mcp/node_modules \
  -v "$PWD/tests/e2e/harness.mjs:/tests/e2e/harness.mjs:ro" \
  -v "$PWD/tests/e2e/release_session.mjs:/tests/e2e/release_session.mjs:ro" \
  --entrypoint node "$id" /tests/e2e/release_session.mjs \
  > "$tmp/log" 2>&1 || status=$?
result=$(sed -n 's/^SESSION_RESULT //p' "$tmp/log")
if [[ -n $result ]]; then
  save "$result" false
  if [[ $status == 0 ]] && jq -e '.stage == "passed"' "$out" >/dev/null; then
    save "$result" true
  fi
fi
cat "$out"
jq -e '.passed' "$out" >/dev/null

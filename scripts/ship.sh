#!/usr/bin/env bash
# Ships origin/main: deploys the Cloudflare Workers under deploy/cloudflare/ and publishes the
# notarized macOS app as a GitHub release. Push to main first; this runs from a checkout whose
# HEAD is origin/main, with no uncommitted changes to tracked files.
#
#   scripts/ship.sh [cloudflare] [macos] [--chrome DIR] [--runner FILE] [--version X.Y.Z] [--notes TEXT]
#
# Stages (both when none is named):
#   cloudflare  browsish (Worker and its container images, rolled out), browsish-cladefs-gc and
#               browsish-cladefs-probe, after their typechecks and tests. browsish's settings are
#               carried over from the version its live deployment serves, and every Worker keeps
#               its secrets. --runner FILE sets only BROWSISH_RUNNER from a private JSON file
#               (see deploy/runner/README.md). Then it waits until browsers boot the new full
#               image from its runtime version (deploy/cloudflare/src/runtime.ts: imported once,
#               then booted twice as a check and to record what a boot reads); they boot the full
#               image itself meanwhile, and for good if the import fails.
#               The browsish images are rebuilt from this commit: browsish-exitd and
#               browsish-nm-bridge are built here (scripts/build-exitd-linux.sh, in
#               Docker). The Chrome bundle is too big to build here: it is --chrome DIR (the
#               output of chromium/build_single_binary.sh, built from this commit), or else the
#               live image's bundle with this commit's web client staged over it (client-dist).
#               Unchanged inputs rebuild to the same image, so hosts keep their cached copy.
#   macos       the next patch version (or --version), built, signed and notarized by
#               scripts/package-macos.sh and published as the latest GitHub release. Skipped
#               when nothing the app is built from changed since the latest release (unless
#               --version is given).
#
# Private values come from the environment or $BROWSISH_SHIP_ENV (default
# ~/.config/browsish/ship.env, KEY=value lines, outside every checkout): CLOUDFLARE_ACCOUNT_ID
# (cloudflare) and, for macos, either APPLE_NOTARY_KEY, APPLE_NOTARY_KEY_ID and
# APPLE_NOTARY_ISSUER_ID (an App Store Connect API key file) or NOTARY_KEYCHAIN_PROFILE (a
# notarytool keychain profile, which cannot be read while the screen is locked). Cloudflare
# credentials come from `cf`'s login or CLOUDFLARE_API_TOKEN.
set -euo pipefail

say() { printf '\n==> %s\n' "$*"; }
die() { echo "ship.sh: $*" >&2; exit 1; }

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
ship_env="${BROWSISH_SHIP_ENV:-$HOME/.config/browsish/ship.env}"
# shellcheck source=/dev/null
if [[ -f $ship_env ]]; then set -a; . "$ship_env"; set +a; fi

stages=() runner="" chrome="" version="" notes="" allow_binding_changes=0
while (($#)); do
  case $1 in
    cloudflare | macos) stages+=("$1") ;;
    --chrome) chrome="$(cd "${2:?--chrome DIR}" && pwd)"; shift ;;
    --runner) runner="$(realpath "${2:?--runner FILE}")"; shift ;;
    --version) version="${2:?--version X.Y.Z}"; shift ;;
    --notes) notes="${2:?--notes TEXT}"; shift ;;
    --allow-binding-changes) allow_binding_changes=1 ;;
    -h | --help) sed -n '2,/^set -euo/{/^set -euo/d; s/^# \{0,1\}//; p;}' "$0"; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done
((${#stages[@]})) || stages=(cloudflare macos)

git fetch -q origin main
[[ $(git rev-parse HEAD) == "$(git rev-parse origin/main)" ]] ||
  die "HEAD is not origin/main: push to main, then ship from a checkout of it"
git diff --quiet HEAD || die "uncommitted changes to tracked files"
sha="$(git rev-parse HEAD)"
subject="$(git log -1 --format=%s)"
message="${subject:0:100}"

cf_dir="$root/deploy/cloudflare"
export CF_SEND_TELEMETRY=false
cfx() { (cd "$cf_dir" && pnpm exec cf "$@"); }

# The browsish version the live deployment serves (`cf workers versions get` JSON). Not
# `versions get latest`, which has returned a version many deploys old.
live_version() {
  local id
  id="$(cfx workers deployments list --worker browsish 2>/dev/null |
    jq -r '.deployments | max_by(.created_on) | .versions | max_by(.percentage) | .version_id')"
  [[ $id =~ ^[0-9a-f-]{36}$ ]] || die "no live browsish deployment: $id"
  cfx workers versions get "$id" --worker browsish 2>/dev/null
}
# The bindings a deploy must keep: names and types, and the text of plain-text settings.
bindings_of() { jq -S '[.bindings[] | {name, type, text}] | sort_by(.name)'; }

# Pulls an image from the account's managed registry with short-lived pull credentials, and
# logs out again: `cf deploy` logs in itself, and fails when the credential store already
# holds a login for the registry.
registry_pull() {
  local registry="${1%%/*}" creds
  creds="$(cfx containers registries credentials generate "$registry" --permissions pull --expiration-minutes 30 2>/dev/null)"
  jq -r .password <<<"$creds" | docker login "$registry" -u "$(jq -r .username <<<"$creds")" --password-stdin >/dev/null
  docker pull -q --platform linux/amd64 "$1" >/dev/null || { docker logout "$registry" >/dev/null; return 1; }
  docker logout "$registry" >/dev/null
}

verify_chrome_bundle() {
  local dir=$1 f
  for f in chrome icudtl.dat resources.pak v8_context_snapshot.bin libEGL.so libGLESv2.so; do
    [[ -s "$dir/$f" ]] || die "Chrome bundle is missing or empty: $dir/$f"
  done
}

# Deploys the Worker in the current directory. `docker push` sends each image layer as one request
# and gives up on all of them when the registry is slow to confirm one, and `cf deploy` does not
# try again. It pushes images before it changes the Worker, and layers that arrived stay in the
# registry, so an upload that broke off is resumed here by deploying again; any other failure ends
# the ship.
cf_deploy() {
  local log attempt status
  log="$(mktemp)"
  for attempt in 1 2 3 4 5; do
    status=0
    pnpm exec cf deploy --message "$message" "$@" 2>&1 | tee "$log" || status=$?
    ((status == 0)) && break
    grep -Eq '^failed commit on ref .*(timeout|connection reset|EOF)' "$log" || break
    ((attempt < 5)) && say "An image upload broke off; sending the layers that are missing (attempt $((attempt + 1)) of 5)"
  done
  rm -f "$log"
  return "$status"
}

# bin/: the files the browsish Dockerfiles copy in, built from this commit (see the header).
stage_bin() {
  local live_image=$1 bin="$cf_dir/bin" cid
  rm -rf "$bin"
  mkdir -p "$bin"
  if [[ -n $chrome ]]; then
    say "Staging the Chrome bundle from $chrome"
    cp -a "$chrome" "$bin/browsish-chrome"
  else
    say "Staging the live image's Chrome bundle with this commit's web client"
    registry_pull "$live_image"
    cid="$(docker create --platform linux/amd64 "$live_image" true)"
    docker cp -q "$cid:/opt/browsish" "$bin/browsish-chrome"
    docker rm "$cid" >/dev/null
  fi
  # Keep the Chromium layer free of web-client and extension assets that live in their own layers.
  rm -rf "$bin/browsish-chrome/client-dist" "$bin/browsish-chrome/webauthn-ext"
  touch -r "$bin/browsish-chrome/chrome" "$bin/browsish-chrome"
  verify_chrome_bundle "$bin/browsish-chrome"
  pnpm --filter browsish-client run build
  rm -rf "$bin/client-dist"
  cp -a client/dist "$bin/client-dist"
  say "Building embedded Browsish Loopin extension"
  pnpm --filter @loopin/extension run build:browsish
  rm -rf "$bin/loopin-ext"
  cp -a apps/extension/dist-browsish "$bin/loopin-ext"
  say "Building browsish-exitd and browsish-nm-bridge (linux/amd64)"
  scripts/build-exitd-linux.sh
}

ship_cloudflare() {
  : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID (environment or $ship_env)}"
  export CLOUDFLARE_ACCOUNT_ID
  if [[ -n $runner ]]; then
    # Validate with the same parser the Worker uses. Never put the token in argv.
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { runnerConfig } from "./deploy/cloudflare/src/runner.ts";
      if (!runnerConfig(readFileSync(process.argv[1], "utf8"))) process.exit(1);
    ' "$runner" || die "invalid --runner file"
  fi

  say "Checking Rust session and protocol code"
  cargo test --locked -p browsish-server -p bvs-proto -p bvs-producer-chromium
  say "Installing workspace dependencies and checking the Workers"
  pnpm install --frozen-lockfile --silent
  (cd "$cf_dir" && pnpm run typecheck && pnpm test)
  (cd "$cf_dir/cladefs-gc" && pnpm run typecheck && pnpm test)
  (cd "$cf_dir/cladefs-probe" && pnpm run typecheck)

  say "Reading the live browsish deployment"
  local live after
  live="$(live_version)"
  echo "live: version $(jq -r .number <<<"$live") ($(jq -r '.annotations["workers/message"] // ""' <<<"$live"))"
  stage_bin "$(jq -r '.containers[0].images.browsish' <<<"$live")"
  say "Testing the packaged browser through a disconnected and reconnected viewer"
  mkdir -p "$root/target"
  docker build --platform linux/amd64 --iidfile "$root/target/session-image" "$cf_dir"
  scripts/test-release-session.sh "$(cat "$root/target/session-image")"

  # Deploy the collector before browsish so it can already read any newer cladefs bucket
  # metadata/gates before new browsish containers boot and upgrade the shared bucket.
  say "Deploying browsish-cladefs-gc"
  (cd "$cf_dir/cladefs-gc" && cf_deploy)

  say "Deploying browsish"
  (
    # Every plain-text setting as the environment variable of the same name that
    # cloudflare.config.ts reads; the custom domain from the public origin derived from it.
    eval "$(jq -r '.bindings[] | select(.type == "plain_text" and (.name | test("^[A-Z][A-Z0-9_]*$")))
      | "export \(.name)=\(.text | @sh)"' <<<"$live")"
    origin="${BROWSISH_PUBLIC_ORIGIN:-}"
    export BROWSISH_DOMAIN="${origin#https://}"
    [[ -n $BROWSISH_DOMAIN && -n ${BOUNCER_ADMINS:-} ]] || die "the live version has no BROWSISH_PUBLIC_ORIGIN or BOUNCER_ADMINS"
    unset BROWSISH_IMAGE_REF
    cd "$cf_dir"
    if [[ -n $runner ]]; then
      private_dir="$(mktemp -d)"
      trap 'rm -rf "$private_dir"' EXIT
      jq -c '{BROWSISH_RUNNER: tojson}' "$runner" > "$private_dir/runner.json"
      cf_deploy --secrets-file "$private_dir/runner.json"
    else
      cf_deploy
    fi
  )
  after="$(live_version)"
  if [[ -n $runner ]]; then
    jq -e 'any(.bindings[]; .name=="BROWSISH_RUNNER" and .type=="secret_text")' <<<"$after" >/dev/null ||
      die "missing BROWSISH_RUNNER secret after deploy"
    # Only this one new binding is expected. Verify everything else as usual.
    if ! jq -e 'any(.bindings[]; .name=="BROWSISH_RUNNER")' <<<"$live" >/dev/null; then
      live="$(jq '.bindings += [{name:"BROWSISH_RUNNER",type:"secret_text"}]' <<<"$live")"
    fi
  fi
  if ((allow_binding_changes)); then
    diff <(bindings_of <<<"$live") <(bindings_of <<<"$after") || true
    echo "browsish: version $(jq -r .number <<<"$after"), binding changes allowed"
  else
    diff <(bindings_of <<<"$live") <(bindings_of <<<"$after") ||
      die "browsish's bindings changed in version $(jq -r .number <<<"$after") (diff above; pass --allow-binding-changes if intentional)"
    echo "browsish: version $(jq -r .number <<<"$after"), bindings unchanged"
  fi
  jq -r '.containers[0].images | to_entries[] | "  \(.key): \(.value)"' <<<"$after"

  say "Deploying browsish-cladefs-probe"
  (cd "$cf_dir/cladefs-probe" && cf_deploy)

  wait_for_runtime "$(jq -r '.bindings[] | select(.name == "BROWSISH_PUBLIC_ORIGIN") | .text' <<<"$after")"
}

# Asks browsish for the new full image's runtime version (starting its import) and waits until
# it is ready: imported, and booted by the importer's warm-up boots.
wait_for_runtime() {
  local origin=$1 status state deadline=$((SECONDS + 25 * 60)) shown=""
  say "Importing the runtime (browsers boot the full image until it is ready)"
  while :; do
    status="$(curl -fsS --max-time 30 "$origin/_browsish/runtime" || echo '{"state":"unreachable"}')"
    state="$(jq -r .state <<<"$status")"
    case $state in
      ready)
        jq -r '"runtime ready: imported in \(.importMs / 1000 | round)s, warm-up boots \(.warmupsMs | map("\(. / 100 | round / 10)s") | join(", "))"' <<<"$status"
        return
        ;;
      failed)
        echo "ship.sh: warning: the runtime import failed $(jq -r .attempts <<<"$status") times; browsers boot the full image (see browsish's logs)" >&2
        return
        ;;
    esac
    [[ $state == "$shown" ]] || { echo "runtime: $state"; shown=$state; }
    if ((SECONDS > deadline)); then
      echo "ship.sh: warning: the runtime is not ready after 25 minutes ($state); browsers boot the full image until it is" >&2
      return
    fi
    sleep 15
  done
}

# What the macOS app is built from: the workspace crates browsish-desktop depends on, and the
# files that pin or package it.
app_paths() {
  cargo metadata --format-version 1 --locked 2>/dev/null | jq -r --arg root "$root/" '
    def closure($deps): . as $seen | (. + [.[] | $deps[.][]?] | unique)
      | if length == ($seen | length) then . else closure($deps) end;
    (.resolve.nodes | map({key: .id, value: .dependencies}) | from_entries) as $deps
    | (.packages | map({key: .id, value: .}) | from_entries) as $pkgs
    | [.packages[] | select(.name == "browsish-desktop") | .id] | closure($deps)
    | .[] | $pkgs[.] | select(.source == null) | .manifest_path | ltrimstr($root) | rtrimstr("/Cargo.toml")'
  printf '%s\n' Cargo.toml Cargo.lock rust-toolchain.toml scripts/package-macos.sh
}

ship_macos() {
  local repo=semistrict/browsish dmg=dist/Browsish-macOS-arm64.dmg latest tag prev major minor patch line paths
  latest="$(gh release view -R "$repo" --json tagName,targetCommitish -q '.tagName + " " + .targetCommitish')"
  tag="${latest% *}" prev="${latest#* }"
  git cat-file -e "$prev^{commit}" 2>/dev/null || git fetch -q origin "$prev"
  paths=()
  while IFS= read -r line; do paths+=("$line"); done < <(app_paths)
  ((${#paths[@]} > 4)) || die "cargo metadata found no browsish-desktop crates"
  if [[ -z $version ]]; then
    if git diff --quiet "$prev" HEAD -- "${paths[@]}"; then
      say "macOS app: nothing it is built from changed since $tag; no release"
      return
    fi
    IFS=. read -r major minor patch <<<"${tag#v}"
    version="$major.$minor.$((patch + 1))"
  fi
  : "${APPLE_NOTARY_KEY:-${NOTARY_KEYCHAIN_PROFILE:?set APPLE_NOTARY_KEY or NOTARY_KEYCHAIN_PROFILE (environment or $ship_env)}}"
  if [[ -z $notes ]]; then
    notes="$(printf 'Changes since %s:\n\n%s\n' "$tag" "$(git log --no-merges --format='- %s' "$prev..HEAD" -- "${paths[@]}")")"
  fi

  say "Building, signing and notarizing Browsish $version"
  BROWSISH_VERSION="$version" scripts/package-macos.sh
  spctl -a -vv -t install "$dmg" 2>&1 | grep -q "Notarized Developer ID" || die "$dmg is not notarized"

  say "Publishing v$version"
  gh release create "v$version" -R "$repo" --target "$sha" --title "Browsish v$version (macOS arm64)" \
    --notes "$notes" "$dmg" "$dmg.sha256"
  local got
  got="$(curl -fsSL "https://github.com/$repo/releases/latest/download/Browsish-macOS-arm64.dmg" | shasum -a 256 | cut -d' ' -f1)"
  [[ $got == "$(cut -d' ' -f1 "$dmg.sha256")" ]] || die "releases/latest serves a different DMG ($got)"
  echo "v$version is the latest release; its download matches $dmg.sha256"
}

for stage in "${stages[@]}"; do "ship_$stage"; done
say "Shipped $sha ($subject)"

#!/usr/bin/env bash
# Prints `bumped=true` when the push to main that this runs for raised `version` in $FILE since the
# commit $BEFORE, and `bumped=false` otherwise.
set -euo pipefail

bumped() {
  # Hotbed mirrors GitHub events, and must not release a second time.
  [ "${HOTBED_CI:-}" != "true" ] || return 1
  [ "$GITHUB_EVENT_NAME" = "push" ] && [ "$GITHUB_REF" = "refs/heads/main" ] || return 1

  local before after
  after="$(jq -er .version "$FILE")"
  # Without the previous commit there is nothing to compare with, so nothing to release.
  before="$(git show "$BEFORE:$FILE" 2>/dev/null | jq -er .version)" || return 1
  echo "$FILE: $before -> $after" >&2
  [ "$before" != "$after" ] && [ "$(printf '%s\n' "$before" "$after" | sort -V | tail -n 1)" = "$after" ]
}

if bumped; then echo "bumped=true"; else echo "bumped=false"; fi

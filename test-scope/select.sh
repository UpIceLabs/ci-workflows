#!/usr/bin/env bash
# changed on pull_request, full on every other event. Any doubt falls open to full. Never fails.
set -u
here=$(cd "$(dirname "$0")" && pwd)
effective=full; reason=""; changed=0; packages=0
: > "$RUNNER_TEMP/changed-files.txt"; : > "$RUNNER_TEMP/changed-files.z"; : > "$RUNNER_TEMP/rust-packages.txt"
case "$SCOPE" in
  auto) if [ "$EVENT" = "pull_request" ]; then want=changed; else want=full; reason="event-$EVENT"; fi ;;
  full) want=full; reason="requested-full" ;;
  *) want=full; reason="unknown-test-scope" ;;
esac
case "$KIND" in
  node) shared='(^|/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(\.yml)?|tsconfig[^/]*\.json|(jest|vitest|vite)\.config\.[a-z]+|\.nvmrc)$|^\.github/' ;;
  python) shared='(^|/)(requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|tox\.ini|pytest\.ini|conftest\.py|uv\.lock|poetry\.lock|Pipfile(\.lock)?|constraints[^/]*\.txt|\.python-version)$|^\.github/' ;;
  rust) shared='(^|/)(rustfmt\.toml|\.rustfmt\.toml|clippy\.toml|\.clippy\.toml|deny\.toml)$|^\.github/' ;;
  *) want=full; reason="unknown-kind"; shared='^$' ;;
esac
if [ "$want" = "changed" ]; then
  header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "${TOKEN:-}" | base64 | tr -d '\n')"
  if [ -z "${BASE_SHA:-}" ]; then reason="no-base-sha"
  elif ! git -c "http.extraheader=$header" fetch --no-tags --depth=1 origin "$BASE_SHA" 2>/dev/null; then reason="base-fetch-failed"
  elif ! git -c core.quotepath=off diff --no-renames --name-only -z "$BASE_SHA" HEAD > "$RUNNER_TEMP/changed-files.z" 2>/dev/null; then reason="diff-failed"
  else
    prefix=$(git rev-parse --show-prefix 2>/dev/null)  # working-directory relative to the repository root
    tr '\0' '\n' < "$RUNNER_TEMP/changed-files.z" > "$RUNNER_TEMP/changed-files.txt"
    changed=$(wc -l < "$RUNNER_TEMP/changed-files.txt" | tr -d ' ')
    if [ "$(tr -cd '\0' < "$RUNNER_TEMP/changed-files.z" | wc -c | tr -d ' ')" != "$changed" ]; then reason="unsafe-filename"
    elif [ "$changed" -eq 0 ]; then reason="empty-diff"
    elif [ -n "$prefix" ] && awk -v p="$prefix" 'index($0, p) != 1 { bad = 1 } END { exit !bad }' "$RUNNER_TEMP/changed-files.txt"; then
      reason="outside-working-directory"   # a change outside the directory the tests run in may affect them
    else
      if [ -n "$prefix" ]; then            # names relative to the directory the tests run in
        while IFS= read -r -d '' f; do printf '%s\0' "${f#"$prefix"}"; done < "$RUNNER_TEMP/changed-files.z" > "$RUNNER_TEMP/changed-files.rel"
        mv "$RUNNER_TEMP/changed-files.rel" "$RUNNER_TEMP/changed-files.z"
        tr '\0' '\n' < "$RUNNER_TEMP/changed-files.z" > "$RUNNER_TEMP/changed-files.txt"
      fi
      list="$RUNNER_TEMP/changed-files.txt"
      if [ "$KIND" = rust ] && grep -Eq '(^|/)build\.rs$' "$list"; then reason="build-script-changed"
      elif [ "$KIND" = rust ] && grep -Eq '(^|/)Cargo\.(toml|lock)$' "$list"; then reason="workspace-manifest-or-lockfile-changed"
      elif [ "$KIND" = rust ] && grep -Eq '(^|/)(rust-toolchain(\.toml)?|\.cargo/.*)$' "$list"; then reason="toolchain-or-cargo-config-changed"
      elif grep -Eq "$shared" "$list"; then reason="shared-config-changed"
      elif [ "$KIND" != rust ]; then effective=changed
      elif ! command -v python3 >/dev/null 2>&1; then reason="python3-unavailable"
      elif ! cargo metadata --no-deps --format-version 1 --offline > "$RUNNER_TEMP/cargo-metadata.json" 2>/dev/null; then reason="cargo-metadata-failed"
      elif out=$(python3 -I "$here/rust_select.py" "$RUNNER_TEMP/cargo-metadata.json" "$RUNNER_TEMP/changed-files.z" "$RUNNER_TEMP/rust-packages.txt"); then
        effective=changed; packages=$(wc -l < "$RUNNER_TEMP/rust-packages.txt" | tr -d ' ')
      else reason=$(printf '%s' "${out:-rust-selection-failed}" | head -n1); : > "$RUNNER_TEMP/rust-packages.txt"
      fi
    fi
  fi
fi
{ echo "effective=$effective"; echo "reason=$reason"; echo "changed=$changed"; echo "packages=$packages"; } >> "$GITHUB_OUTPUT"
echo "test-scope: requested=$SCOPE effective=$effective reason=${reason:-none} changed=$changed packages=$packages"

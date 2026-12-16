#!/usr/bin/env bash
clean() { printf '%s' "${1//[^A-Za-z0-9._\/-]/_}"; }
printf '{"schema":"test-scope-receipt/v1","repository":"%s","sha":"%s","event":"%s","requested":"%s","effective":"%s","reason":"%s","changed_files":%s,"tests_outcome":"%s"}\n' \
  "$(clean "$REPO")" "$(clean "$SHA")" "$(clean "$EVENT")" "$(clean "$SCOPE")" "$(clean "${EFFECTIVE:-full}")" "$(clean "${REASON:-}")" "${CHANGED:-0}" "$(clean "${OUTCOME:-}")" > "$RUNNER_TEMP/test-scope-receipt.json"
cat "$RUNNER_TEMP/test-scope-receipt.json"
echo "key=$(printf '%s' "${KEY:-}" | tr -c 'A-Za-z0-9._-' '_')" >> "$GITHUB_OUTPUT"

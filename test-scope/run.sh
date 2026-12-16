#!/usr/bin/env bash
# Run the selected scope. Narrowing needs a safe selection; otherwise run the full command.
if [ "${EFFECTIVE:-full}" = "changed" ]; then
  export CHANGED_FILES="$RUNNER_TEMP/changed-files.txt"
  if [ -n "${CHANGED_COMMAND:-}" ]; then bash -c "$CHANGED_COMMAND"; exit $?; fi
  if [ "$KIND" = "node" ]; then
    files=$(grep -E '\.(m|c)?(j|t)sx?$' "$CHANGED_FILES" | tr '\n' ' ')
    if [ -n "$files" ] && grep -q '"vitest"' package.json 2>/dev/null; then
      $EXEC_PREFIX vitest related --run $files; exit $?
    elif [ -n "$files" ] && grep -q '"jest"' package.json 2>/dev/null; then
      $EXEC_PREFIX jest --findRelatedTests --passWithNoTests $files; exit $?
    fi
  elif [ "$KIND" = "python" ] && ! grep -Evq '\.py$' "$CHANGED_FILES"; then
    selected=$(mktemp)
    grep -E '(^|/)(test_[^/]*|[^/]*_test)\.py$' "$CHANGED_FILES" | while read -r f; do [ -f "$f" ] && echo "$f"; done >> "$selected"
    for src in $(grep -E '\.py$' "$CHANGED_FILES" | grep -Ev '(^|/)(test_[^/]*|[^/]*_test)\.py$'); do
      mod=$(basename "$src" .py)
      grep -rlwF --include='*.py' "$mod" . 2>/dev/null | grep -E '(^|/)(test_[^/]*|[^/]*_test)\.py$' >> "$selected" || true
    done
    sort -u "$selected" -o "$selected"
    if [ -s "$selected" ]; then python -m pytest -q $(cat "$selected"); exit $?; fi
  fi
  echo "test-scope: no safe changed selection, running the full suite"
fi
bash -c "$FULL_COMMAND"

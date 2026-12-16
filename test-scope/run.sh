#!/usr/bin/env bash
# Run the selected scope. Narrowing needs a safe selection; otherwise run the full command.
# File names come from the NUL-separated list and are passed as separate arguments, never re-split.
if [ "${EFFECTIVE:-full}" = "changed" ]; then
  export CHANGED_FILES="$RUNNER_TEMP/changed-files.txt" CHANGED_FILES_Z="$RUNNER_TEMP/changed-files.z" RUST_PACKAGES="$RUNNER_TEMP/rust-packages.txt"
  if [ -n "${CHANGED_COMMAND:-}" ]; then bash -c "$CHANGED_COMMAND"; exit $?; fi
  all=(); while IFS= read -r -d '' f; do all+=("$f"); done < "$CHANGED_FILES_Z"
  if [ "$KIND" = "node" ]; then
    read -ra prefix <<< "${EXEC_PREFIX:-npx --no-install}"
    files=(); for f in "${all[@]}"; do
      case "$f" in *.js|*.jsx|*.ts|*.tsx|*.mjs|*.cjs|*.mts|*.cts) files+=("./$f") ;; esac
    done
    if [ "${#files[@]}" -gt 0 ] && grep -q '"vitest"' package.json 2>/dev/null; then
      "${prefix[@]}" vitest related --run "${files[@]}"; exit $?
    elif [ "${#files[@]}" -gt 0 ] && grep -q '"jest"' package.json 2>/dev/null; then
      "${prefix[@]}" jest --findRelatedTests --passWithNoTests "${files[@]}"; exit $?
    fi
  elif [ "$KIND" = "rust" ]; then
    pkgs=(); while IFS= read -r p; do [ -n "$p" ] && pkgs+=(-p "$p"); done < "$RUST_PACKAGES"
    if [ "${#pkgs[@]}" -gt 0 ]; then cargo test --locked --color never "${pkgs[@]}"; exit $?; fi
  elif [ "$KIND" = "python" ]; then
    only_py=1; tests=(); srcs=()
    for f in "${all[@]}"; do
      case "$f" in
        *.py) case "$(basename "$f")" in test_*.py|*_test.py) [ -f "$f" ] && tests+=("./$f") ;; *) srcs+=("$f") ;; esac ;;
        *) only_py=0 ;;
      esac
    done
    if [ "$only_py" = 1 ]; then
      for src in "${srcs[@]}"; do
        mod=$(basename "$src" .py)
        while IFS= read -r -d '' hit; do
          case "$(basename "$hit")" in test_*.py|*_test.py) tests+=("$hit") ;; esac
        done < <(grep -rlwF --null --include='*.py' -- "$mod" . 2>/dev/null)
      done
      if [ "${#tests[@]}" -gt 0 ]; then
        uniq=(); for t in "${tests[@]}"; do dup=0; for u in "${uniq[@]}"; do [ "$u" = "$t" ] && dup=1; done; [ "$dup" = 0 ] && uniq+=("$t"); done
        python -m pytest -q "${uniq[@]}"; exit $?
      fi
    fi
  fi
  echo "test-scope: no safe changed selection, running the full suite"
fi
bash -c "$FULL_COMMAND"

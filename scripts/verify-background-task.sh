#!/usr/bin/env bash
# Verify a background/async agent task actually did what it reported, before
# trusting the result. Two independently-reflected-on build sessions found the
# same failure mode: background agent sessions die silently on first attempt a
# meaningful fraction of the time (empty result, mid-work truncation), and a
# self-reported "done" is not sufficient evidence. This script makes the check
# structural — run it, don't rely on remembering to.
#
# Usage: ./verify-background-task.sh <baseline-git-ref> [expected-file-glob ...]
#
# baseline-git-ref: the commit/ref that was HEAD before the background task
#   started (capture this with `git rev-parse HEAD` right before launching it).
# expected-file-glob: optional — one or more paths/globs the task was supposed
#   to touch. If given, the script checks they actually changed.

set -euo pipefail

BASELINE="${1:?Usage: $0 <baseline-git-ref> [expected-file-glob ...]}"
shift || true
EXPECTED_GLOBS=("$@")

FAIL=0

echo "=== Background task verification against baseline ${BASELINE} ==="

# 1. Did HEAD actually move, or is there uncommitted work? A background agent
#    that "completed" with neither is very likely a silent failure.
CURRENT_HEAD="$(git rev-parse HEAD)"
DIRTY="$(git status --porcelain)"

if [ "$CURRENT_HEAD" = "$BASELINE" ] && [ -z "$DIRTY" ]; then
  echo "FAIL: no new commits and no uncommitted changes since baseline — the task"
  echo "      almost certainly did not run to completion. Do not trust its report."
  FAIL=1
else
  echo "OK: repository state changed since baseline (commits and/or working-tree diff present)."
fi

# 2. If specific files were expected to change, confirm they actually did.
if [ "${#EXPECTED_GLOBS[@]}" -gt 0 ]; then
  CHANGED="$(git diff --name-only "$BASELINE" -- 2>/dev/null || true)"
  CHANGED="${CHANGED}
$(git status --porcelain | awk '{print $2}')"
  for glob in "${EXPECTED_GLOBS[@]}"; do
    if ! echo "$CHANGED" | grep -q "$glob"; then
      echo "FAIL: expected change matching '$glob' not found in diff/working tree."
      FAIL=1
    else
      echo "OK: found a change matching '$glob'."
    fi
  done
fi

# 3. Sanity-check recency: if there's a commit claiming this task's work, its
#    timestamp should be plausible (not stale — e.g. reusing an old commit as
#    if it were new work, which has been observed with stale-artifact reports).
if [ "$CURRENT_HEAD" != "$BASELINE" ]; then
  LAST_COMMIT_AGE_SEC=$(( $(date +%s) - $(git log -1 --format=%ct) ))
  if [ "$LAST_COMMIT_AGE_SEC" -gt 86400 ]; then
    echo "WARNING: latest commit is more than 24h old — confirm this isn't a stale"
    echo "         artifact being mistaken for this task's actual output."
  fi
fi

echo ""
if [ "$FAIL" -eq 1 ]; then
  echo "VERDICT: DO NOT TRUST this task's self-report. Re-run in the foreground or investigate before proceeding."
  exit 1
else
  echo "VERDICT: repository state is consistent with the task having actually run. This is necessary, not sufficient — still review the actual diff."
  exit 0
fi

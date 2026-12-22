#!/usr/bin/env bash
set -euo pipefail

export PATH="${HOME}/.bun/bin:${PATH}"

# Cursor project hooks run from the repository root.
status_before=$(git status --porcelain 2>/dev/null || true)

if ! bun lint --fix; then
  printf '%s\n' \
    '{"permission":"deny","user_message":"Commit blocked: bun lint --fix failed. Fix lint errors before committing.","agent_message":"bun lint --fix failed. Resolve the reported issues, then retry the commit."}'
  exit 2
fi

if ! bun fmt; then
  printf '%s\n' \
    '{"permission":"deny","user_message":"Commit blocked: bun fmt failed. Fix format errors before committing.","agent_message":"bun fmt failed. Resolve the reported issues, then retry the commit."}'
  exit 2
fi

if ! bun check; then
  printf '%s\n' \
    '{"permission":"deny","user_message":"Commit blocked: bun check failed. Fix type errors before committing.","agent_message":"bun check failed. Resolve the reported issues, then retry the commit."}'
  exit 2
fi

status_after=$(git status --porcelain 2>/dev/null || true)
if [[ "$status_before" != "$status_after" ]]; then
  printf '%s\n' \
    '{"permission":"deny","user_message":"Commit blocked: quality checks modified files. Re-stage the changes and commit again.","agent_message":"Lint/format auto-fixed files. Stage the updated files before committing again."}'
  exit 2
fi

printf '%s\n' '{"permission":"allow"}'

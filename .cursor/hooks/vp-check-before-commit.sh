#!/usr/bin/env bash
# Legacy filename kept for environments that still invoke this path.
# Canonical hook: quality-check-before-commit.sh
set -euo pipefail
exec "$(dirname "$0")/quality-check-before-commit.sh"

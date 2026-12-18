#!/usr/bin/env bash
# Local paper demo. Pass --cleanup to remove this run's entry after verification.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/seed_demo.mjs "$@"

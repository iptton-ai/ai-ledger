#!/usr/bin/env bash
set -euo pipefail
BASE="${AI_LEDGER_BASE:-http://127.0.0.1:8790}"
curl -sS -X POST "$BASE/api/backup" -H 'Content-Type: application/json' -d '{}'
echo

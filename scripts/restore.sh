#!/usr/bin/env bash
set -euo pipefail
FILE="${1:?用法: scripts/restore.sh <ai-ledger-backup-YYYYMMDD-HHMMSS.zip>}"
BASE="${AI_LEDGER_BASE:-http://127.0.0.1:8790}"
curl -sS -X POST "$BASE/api/restore" -H 'Content-Type: application/json' -d "{\"file\":\"${FILE}\"}"
echo

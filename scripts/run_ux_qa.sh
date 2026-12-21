#!/usr/bin/env bash
# AI 账房「新手体验整改」隔离验收运行器
# 用法: scripts/run_ux_qa.sh [e2e_ux_audit.py 额外参数]
#   - 只启动 8791 端口上的隔离实例（数据副本 var/qa-ux/data），只杀自己启动的 PID
#   - 不打印 DSH token；DSH 入口取 UX_DSH_URL 或 ~/Library/Logs/ai-ledger-app/log.txt 最近一条 dsh web:
#   - 任何情况下都不碰 8790
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="$(printenv UX_QA_PORT 2>/dev/null || true)"
if [ -z "$PORT" ]; then PORT=8791; fi
if [ "$PORT" = "8790" ]; then
  echo "拒绝：8790 是真实账套端口，隔离运行器不能使用 8790" >&2
  exit 2
fi
BASE="http://127.0.0.1:$PORT"
QA_DIR="$ROOT/var/qa-ux"
DATA_DIR="$QA_DIR/data"
LOG_FILE="$QA_DIR/server.log"
PID_FILE="$QA_DIR/server.pid"
BIN="$ROOT/target/release/ai-ledger"
AUDIT="$ROOT/scripts/e2e_ux_audit.py"

if [ ! -x "$BIN" ]; then
  echo "找不到可执行文件 ${BIN}（先 cargo build --release）" >&2
  exit 2
fi
if [ ! -f "$AUDIT" ]; then
  echo "找不到验收脚本 $AUDIT" >&2
  exit 2
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "端口 $PORT 已被占用；请停掉旧隔离实例或设置 UX_QA_PORT" >&2
  exit 2
fi

echo "== 1/5 复制 data 到隔离副本 var/qa-ux/data（先删旧副本）"
rm -rf "$QA_DIR"
mkdir -p "$DATA_DIR"
cp -R "$ROOT/data/." "$DATA_DIR/" 2>/dev/null || true
rm -f "$DATA_DIR/ai-ledger.db" "$DATA_DIR/ai-ledger.db-wal" "$DATA_DIR/ai-ledger.db-shm"
if ! python3 - "$ROOT/data/ai-ledger.db" "$DATA_DIR/ai-ledger.db" <<'PY'
import os, sqlite3, sys, urllib.parse
src, dst = sys.argv[1], sys.argv[2]
uri = 'file:' + urllib.parse.quote(os.path.abspath(src)) + '?mode=ro'
s = sqlite3.connect(uri, uri=True, timeout=15)
d = sqlite3.connect(dst)
s.backup(d)
d.close(); s.close()
print('SQLite 一致性快照 OK:', os.path.getsize(dst), 'bytes')
PY
then
  echo "sqlite .backup 失败，回退为 cp -R data（含 WAL/SHM）" >&2
  rm -rf "$DATA_DIR"
  cp -R "$ROOT/data" "$DATA_DIR"
fi

echo "== 2/5 读取最近的 DSH 入口地址（不打印 token）"
DSH_URL="$(printenv UX_DSH_URL 2>/dev/null || true)"
if [ -z "$DSH_URL" ]; then
  APP_LOG="$HOME/Library/Logs/ai-ledger-app/log.txt"
  if [ -f "$APP_LOG" ]; then
    DSH_URL="$(python3 - "$APP_LOG" <<'PY'
import re, sys
last = ''
try:
    for line in open(sys.argv[1], encoding='utf-8', errors='replace'):
        m = re.search(r'\[dsh:out\]\s+dsh web:\s+(http://127\.0\.0\.1:\d+/\?token=\S+)', line)
        if m:
            last = m.group(1)
except Exception:
    pass
print(last)
PY
)"
  fi
fi
if [ -n "$DSH_URL" ]; then
  echo "已读取 DSH 入口（token 已隐藏）"
else
  echo "未找到 DSH 入口（UX_DSH_URL / 日志）；U6 将跳过"
fi

echo "== 3/5 启动隔离服务 ${BASE}（PID 仅记录在 var/qa-ux/server.pid）"
export AI_LEDGER_PORT="$PORT"
export AI_LEDGER_HOME="$ROOT"
export AI_LEDGER_DATA_DIR="$DATA_DIR"
export AI_LEDGER_DB="$DATA_DIR/ai-ledger.db"
export AI_LEDGER_STATIC_DIR="$ROOT/static"
if [ -n "$DSH_URL" ]; then
  export AI_LEDGER_DSH_URL="$DSH_URL"
else
  unset AI_LEDGER_DSH_URL || true
fi

"$BIN" >"$LOG_FILE" 2>&1 &
SERVER_PID=$!
echo "$SERVER_PID" >"$PID_FILE"

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "== 清理：只停止本脚本启动的隔离服务 PID $SERVER_PID"
    kill "$SERVER_PID" 2>/dev/null || true
    n=0
    while kill -0 "$SERVER_PID" 2>/dev/null && [ "$n" -lt 20 ]; do
      sleep 0.2
      n=$((n+1))
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -9 "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

READY=0
i=0
while [ "$i" -lt 80 ]; do
  if curl -fsS --max-time 2 "$BASE/api/health" >/dev/null 2>&1; then READY=1; break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "隔离服务提前退出，server.log 末尾：" >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    exit 2
  fi
  sleep 0.25
  i=$((i+1))
done
if [ "$READY" != "1" ]; then
  echo "等待 /api/health 超时（${BASE}）" >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  exit 2
fi

echo "== 4/5 连接 DSH（POST /api/dsh/connect，body 为空对象，url 沿用环境变量）"
if [ -n "$DSH_URL" ]; then
  curl -sS --max-time 20 -X POST "$BASE/api/dsh/connect" -H 'Content-Type: application/json' -d '{}' -o "$QA_DIR/dsh-connect.json" || true
  i=0
  while [ "$i" -lt 40 ]; do
    if python3 - "$BASE" <<'PY'
import json, sys, urllib.request
try:
    d = json.load(urllib.request.urlopen(sys.argv[1] + '/api/dsh/status', timeout=2))
    sys.exit(0 if d.get('connected') else 1)
except Exception:
    sys.exit(1)
PY
    then
      echo "DSH 已连接"
      break
    fi
    sleep 0.25
    i=$((i+1))
  done
fi

echo "== 5/5 运行验收脚本（隔离实例允许 A5 写检查）"
set +e
python3 "$AUDIT" --base-url "$BASE" --allow-write "$@"
RC=$?
set -e
exit "$RC"

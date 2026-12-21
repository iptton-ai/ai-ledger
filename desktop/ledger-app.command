#!/bin/bash
# AI 账房 · 无 Electron 时的启动器（macOS 下双击运行）
#
# 做的事和 Electron 壳一样：
#   ① 账房服务（127.0.0.1:8790）没在跑就拉起来（最多等 15 秒）
#   ② 后台拉起 DSH：node24 dsh/bin.js --profile ledger --no-open --port 41790
#      （注意不能写成 "web --profile ledger"：web 会被展开成 --profile web，第二次 --profile 会报错）
#   ③ 等 DSH 打印入口地址（最多 60 秒）
#   ④ 把入口地址交给账房服务（POST /api/dsh/connect），由它做网站 ⇄ DSH 的同源网关
#   ⑤ 用 Chrome 应用窗口模式打开账房网站（127.0.0.1:8790）；没有 Chrome 就用默认浏览器
#
# DSH 进程会留在后台（关掉 Chrome 窗口不会结束它），pid 记在 /tmp/ai-ledger-dsh.pid：
#   kill "$(cat /tmp/ai-ledger-dsh.pid)"      # 结束 DSH
#   tail -f /tmp/ai-ledger-dsh.log            # 看 DSH 日志
# 再次双击本脚本会先结束上一次留下的 DSH，再重新拉起。

set -u
cd "$(dirname "$0")" || exit 1

PROJECT_ROOT="$(cd .. && pwd)"
WORKSPACE_ROOT="$(cd "$PROJECT_ROOT/.." && pwd)"
NODE="${LEDGER_DSH_NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}"   # 官方 Node 24；DSH 自带的 Node 有库校验，拒绝 npm 原生插件
DSH_BIN="${LEDGER_DSH_BIN:-$WORKSPACE_ROOT/.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js}"
PROFILE="${LEDGER_PROFILE:-ledger}"
PORT="${LEDGER_PORT:-41790}"
DSH_CWD="${LEDGER_DSH_CWD:-$PROJECT_ROOT}"
SERVER_BIN="${LEDGER_SERVER_BIN:-$PROJECT_ROOT/target/release/ai-ledger}"
SERVER_DIR="${LEDGER_SERVER_DIR:-$PROJECT_ROOT}"
SERVER_URL="${LEDGER_SERVER_URL:-http://127.0.0.1:8790}"
LOG="${LEDGER_DSH_LOG:-/tmp/ai-ledger-dsh.log}"
PIDFILE="${LEDGER_DSH_PIDFILE:-/tmp/ai-ledger-dsh.pid}"
READY_TIMEOUT="${LEDGER_STARTUP_TIMEOUT:-60}"

say() { printf '%s\n' "$*"; }

alert() {
  # 双击运行时 Terminal 窗口可能一闪而过，所以同时弹一个系统对话框
  if command -v osascript >/dev/null 2>&1; then
    local msg="${1//\"/\\\"}"
    osascript -e "display alert \"AI 账房\" message \"$msg\" as critical" >/dev/null 2>&1 || true
  fi
}

fail() {
  say "✗ $*"
  alert "$1"
  say
  say "按任意键关闭窗口…"
  read -r -n 1 -s _
  exit 1
}

say "AI 账房 · 启动器"
say "· 目录：$PROJECT_ROOT"

# ── ① 账房服务 ─────────────────────────────────────────────────────────────
if curl -sf -m 2 "$SERVER_URL/api/health" >/dev/null 2>&1; then
  say "· 账房服务已在运行：$SERVER_URL"
else
  if [ ! -x "$SERVER_BIN" ]; then
    fail "找不到账房服务：$SERVER_BIN（请先在 ai-ledger 目录执行 cargo build --release）"
  fi
  say "· 拉起账房服务：$SERVER_BIN"
  (
    cd "$SERVER_DIR" || exit 1
    nohup "$SERVER_BIN" >/dev/null 2>&1 &
  )
  waited=0
  until curl -sf -m 1 "$SERVER_URL/api/health" >/dev/null 2>&1; do
    sleep 0.5
    waited=$((waited + 1))
    if [ "$waited" -ge 30 ]; then
      say "  账房服务在 15 秒内未就绪，继续启动界面（稍后可在界面里点「启动服务」）"
      break
    fi
  done
  [ "$waited" -lt 30 ] && say "  账房服务已就绪"
fi

# ── ② DSH 运行环境检查 ─────────────────────────────────────────────────────
if [ ! -x "$NODE" ]; then
  fail "找不到 Node 24 运行时：$NODE（可用 LEDGER_DSH_NODE 覆盖）"
fi
if [ ! -f "$DSH_BIN" ]; then
  fail "找不到 dsh：$DSH_BIN（请先在 $WORKSPACE_ROOT/.dsh-tools 执行 npm install @deepseek-ai/dsh）"
fi

# 结束上一次留下的 DSH（同一个端口、同一个 profile，不能并存）
if [ -f "$PIDFILE" ]; then
  oldpid="$(cat "$PIDFILE" 2>/dev/null || true)"
  if [ -n "$oldpid" ] && kill -0 "$oldpid" 2>/dev/null; then
    say "· 结束上一次的 DSH（pid $oldpid）"
    kill -TERM "$oldpid" 2>/dev/null || true
    i=0
    while kill -0 "$oldpid" 2>/dev/null && [ "$i" -lt 6 ]; do
      sleep 0.5
      i=$((i + 1))
    done
    kill -0 "$oldpid" 2>/dev/null && kill -KILL "$oldpid" 2>/dev/null || true
  fi
fi

# ── ③ 拉起 DSH 并等入口地址 ────────────────────────────────────────────────
: > "$LOG"
say "· 拉起 DSH：$NODE $DSH_BIN --profile $PROFILE --no-open --port $PORT"
PATH="$(dirname "$NODE"):$PATH" DSH_PROFILE="$PROFILE" nohup "$NODE" "$DSH_BIN" --profile "$PROFILE" --no-open --port "$PORT" >"$LOG" 2>&1 &   # DSH_PROFILE 让 bundle 的开关条件生效
DSH_PID=$!
echo "$DSH_PID" > "$PIDFILE"

URL=""
started="$(date +%s)"
while :; do
  # 入口行形如：dsh web: http://127.0.0.1:41790/?token=xxxx
  # 规则与 main.js 的 parseEntryUrl 一致：有 "label: " 前缀、回环主机、路径只能是根（可带 ?query）、地址在行尾
  URL="$(sed -nE 's#^[^[:space:]].{0,120}:[[:space:]]*(https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/([?][^[:space:]]*)?)[[:space:]]*$#\1#p' "$LOG" 2>/dev/null | head -n 1)"
  if [ -n "$URL" ]; then
    break
  fi
  if ! kill -0 "$DSH_PID" 2>/dev/null; then
    say
    say "DSH 日志（最后 30 行）："
    tail -n 30 "$LOG" 2>/dev/null | sed 's/^/    /'
    fail "DSH 在打印入口地址之前就退出了（常见原因：profile「$PROFILE」不存在，或端口 $PORT 被占用）"
  fi
  if [ $(( $(date +%s) - started )) -ge "$READY_TIMEOUT" ]; then
    kill -TERM "$DSH_PID" 2>/dev/null || true
    say
    say "DSH 日志（最后 30 行）："
    tail -n 30 "$LOG" 2>/dev/null | sed 's/^/    /'
    fail "等待 DSH 就绪超时（${READY_TIMEOUT} 秒）"
  fi
  sleep 0.5
done

say "  DSH 已就绪：pid $DSH_PID，日志 $LOG"

# ── ④ 把入口地址交给账房服务（同源网关）──────────────────────────────────────
say "· 把 DSH 入口交给账房服务：POST $SERVER_URL/api/dsh/connect"
if ! curl -sf -m 10 -X POST "$SERVER_URL/api/dsh/connect" -H 'Content-Type: application/json' -d "{\"url\":\"$URL\",\"cwd\":\"$DSH_CWD\"}" >/tmp/ai-ledger-dsh-connect.json 2>&1; then
  say "  账房服务没有接受 DSH 入口（$(cat /tmp/ai-ledger-dsh-connect.json 2>/dev/null)）"
  say "  网站仍会打开；对话页会提示未接入 DSH，可在「设置 → DSH 操作员」里手动粘贴入口地址："
  say "    $URL"
fi
SITE_URL="$SERVER_URL/"

# ── ⑤ 用 Chrome 应用窗口打开账房网站 ─────────────────────────────────────────
say "· 用 Chrome 应用窗口模式打开 $SITE_URL"
if ! open -na "Google Chrome" --args --app="$SITE_URL" --window-size=1440,900 2>/dev/null; then
  say "  未找到 Google Chrome，改用默认浏览器"
  open "$SITE_URL" || fail "无法打开浏览器：$SITE_URL"
fi

say "✓ 完成。关闭本 Terminal 窗口不影响运行；结束 DSH：kill \$(cat $PIDFILE)"

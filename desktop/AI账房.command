#!/bin/bash
# AI 账房 · 双击启动（Finder / Dock）
# 等价于 cd desktop && npm start；会去掉 ELECTRON_RUN_AS_NODE（宿主终端带来的），并以 Terminal 的方式保留窗口日志。
cd "$(dirname "$0")" || exit 1
unset ELECTRON_RUN_AS_NODE

ELECTRON_BIN="./node_modules/.bin/electron"
if [ ! -x "$ELECTRON_BIN" ]; then
  GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$GIT_COMMON_DIR" ]; then
    MAIN_REPO="$(cd "$GIT_COMMON_DIR/.." 2>/dev/null && pwd)"
    CANDIDATE="$MAIN_REPO/desktop/node_modules/.bin/electron"
    if [ -x "$CANDIDATE" ]; then
      ELECTRON_BIN="$CANDIDATE"
    fi
  fi
fi

if [ ! -x "$ELECTRON_BIN" ]; then
  echo "找不到 Electron 可执行文件（$ELECTRON_BIN）。请先运行：cd desktop && npm install" >&2
  exit 1
fi

exec "$ELECTRON_BIN" . 2>&1 | grep -v 'UNDICI-EHPA\|trace-warnings'

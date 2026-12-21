#!/bin/bash
# AI 账房 · 双击启动（Finder / Dock）
# 等价于 cd desktop && npm start；会去掉 ELECTRON_RUN_AS_NODE（宿主终端带来的），并以 Terminal 的方式保留窗口日志。
cd "$(dirname "$0")" || exit 1
unset ELECTRON_RUN_AS_NODE
exec ./node_modules/.bin/electron . 2>&1 | grep -v 'UNDICI-EHPA\|trace-warnings'

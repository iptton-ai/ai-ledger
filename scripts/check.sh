#!/usr/bin/env bash
# AI 账房一键门禁：提交前统一校验前端语法、全部 JS 单测、Rust 测试与仓库卫生。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> [1/5] 前端 JS 语法检查"
node --check static/app.js static/dsh.js static/assistant.js static/glossary.js static/takeover.js static/companies.js static/agency.js static/guide.js static/onboarding.js static/quickflow.js static/tax-tools.js static/shell-mode.js
node --check dsh-bundle/lib/index.js dsh-bundle/lib/client.js dsh-bundle/lib/skills.js

echo "==> [2/5] 前端 DSH 单测"
node --test scripts/test_dsh_client.test.mjs scripts/test_dsh_context.test.mjs scripts/test_tax_tools_ui.mjs scripts/test_import_opc_tax_state.mjs scripts/test_package_dsh_plugin.mjs

echo "==> [3/5] dsh-bundle 单测"
(cd dsh-bundle && node --test test/*.test.mjs)

echo "==> [4/5] desktop 单测"
(cd desktop && node --test test/main.test.js)

echo "==> [5/5] Rust 全量测试"
CARGO_HOME="$ROOT/.cargo-home" cargo test

echo "==> [卫生] 检查未跟踪的调试探针残留"
BAD_FILES="$(git ls-files --others --exclude-standard | grep -E '(^|/)(\.drag_.*\.js)$' || true)"
if [ -n "$BAD_FILES" ]; then
  echo "发现未跟踪的调试残留文件，请删除或移至 var/：" >&2
  echo "$BAD_FILES" >&2
  exit 1
fi

echo "==> [提示] 超 1000 行源码文件（非阻塞，供后续拆分参考）"
wc -l src/*.rs static/*.js static/*.css desktop/*.js dsh-bundle/lib/*.js scripts/e2e_ux_audit.py 2>/dev/null \
  | awk '$1 > 1000 && $2 != "total" { printf "  %5d  %s\n", $1, $2 }' \
  | sort -rn || true

echo "ALL CHECKS PASSED"

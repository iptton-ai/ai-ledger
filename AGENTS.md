# AGENTS.md — AI 账房协作约定

> 所有在这个仓库里工作的 agent / 协作者先读本文件。审查报告：`docs/12-新手视角界面体验审查-2026-12-21.md`。
> 整改计划与接口契约：`docs/13-新手体验整改-接口契约与实施计划.md`。

## 0. 项目速览

- **形态**：Rust 后端（Axum + rusqlite，`src/`）+ 原生 SPA（`static/app.js`、`static/dsh.js`、`static/styles.css`，无构建步骤）+ Electron 薄壳（`desktop/`）+ DSH 插件包（`dsh-bundle/`）。
- **运行地址**：`http://127.0.0.1:8790`（默认端口；DB `data/ai-ledger.db`；静态文件从 `static/` 直接读取，改前端即时生效，改后端必须重编译并重启）。
- **默认账套**：2026-12（12 月无凭证，最新凭证 2026-11-30，97 张已过账 / 2 张已冲销，1 名员工，0 张发票，0 个待确认提案）。
- **架构文档**：`docs/03-架构与API.md`、`docs/11-账房App-桥接协议.md`、`docs/04-验收与测试报告.md`。

## 1. Git 数据保存纪律（硬规则，用户明确要求）

1. **动手前先确认基线**：先 `git status --short` 与 `git log --oneline -5`。有未提交改动先判断归属；**绝不覆盖、回退或丢弃别人未提交的改动**。需要开工快照时先提交（或至少 `git stash push -u` 并告知）。
2. **任务完成主动提交（无需用户催促）**：AI 每完成一项用户交办的代码、配置或文档任务并通过门禁（`./scripts/check.sh`）后，**应主动执行 `git add` + `git commit`**，在最终回复中注明提交号与验证结果，不把已完成改动滞留在未提交工作区（并行子代理按第 5 条由主协调者统一提交）。
3. **小步增量提交，不等里程碑**：每完成一个可验证的任务条目（含对应门禁通过）就立刻 `git add` + `git commit`，提交信息引用任务编号（如 `ux: P0-1 空账期文案 + P0-2 数据截至日`）并写明验证结果。中断/崩溃时已提交的就是无需对账的事实。
4. **分支 + tag 留痕**：整改在独立分支（当前 `ux-fix-20261221`，基线 tag `baseline-ux-review-20261221`，基线提交 `ea340df`）上进行；每个阶段收口打 tag（如 `ux-p0`）。完成后合并回 `main`。
5. **子代理禁 git 写操作**：并行子代理不执行 `git add/commit/checkout/reset/stash` 等任何写操作（只读查看 `git status/diff` 也不做）；**由主协调者（lead）独占提交权**。子代理用文件列举与 `git diff` 之外的只读方式盘点现状；提交前 lead 必须复核 `git diff` 并独立跑门禁。
6. **禁止破坏性命令**：`git reset --hard`、`git checkout -- .`、`git clean -fd`、`git push --force`、改写已提交历史（rebase/amend）一律禁止；要回滚用 `git revert` 或新提交。删除/移动文件前确认绝对路径。
7. **提交前门禁**：前端 `node --check static/*.js`；后端 `CARGO_HOME="$PWD/.cargo-home" cargo test`；集成用隔离 DB 的 Playwright E2E。门禁不过的改动不入库（可留在工作区或 WIP 分支并说明）。
8. **数据不丢**：改库前先快照 `cp data/ai-ledger.db var/ai-ledger.db.$(date +%Y%m%d-%H%M%S).bak`（WAL 模式下同时拷 `-wal`/`-shm`，或用 `sqlite3 .backup`）；E2E / 走查一律用 **DB 副本 + 独立端口**（见 §4），不许拿真实 `data/ai-ledger.db` 做破坏性试验。
9. **不提交敏感物 / 产物**：`target/`、`data/ai-ledger.db*`、`var/`、`shots/`、`.cargo-home/`、`node_modules/` 已在 `.gitignore`，不要 `git add -f`。提交前检查 diff 里没有 token / API Key / 绝对个人路径。
10. **有 remote 就推送**：若配置了 remote，每个里程碑提交后 `git push -u origin <branch>`；无 remote 时本地提交 + tag 即算保存。
11. **收尾**：合并前 `git status` 必须干净（或有明确说明）；在 `docs/13` 的进度日志里记录提交号、门禁结果与遗留项。

## 2. 并行协作与文件所有权

- 主协调者（lead）负责：拆任务、写契约、派发、独立复验、git 提交、合并与收尾。
- 子代理只改自己任务书写明的文件/函数区域；**跨文件改动先向 lead 申请**。不改契约（`docs/13`）除非 lead 批准并回写。
- 共享大文件（`static/app.js`）允许多代理按**函数区域**分工：只能用小粒度 `apply_patch`/`edit`（先读当前文件再改），**严禁整文件 `write` 覆盖**；不得重排/移动他人区域的代码。
- 新功能优先放新文件（`static/assistant.js`、`static/styles-*.css`、`tests/ux_*.rs`、`scripts/e2e_ux_*.py`），避免争用 `styles.css` / `app.js`。
- 所有 agent 共用同一工作目录与文件系统，改动即时可见；不要动 `target/`、不要重启 8790 服务（lead 统一做）、不要操作 git。

## 3. 构建 / 测试命令

```bash
# 一键提交前门禁（前端语法 + 3 套 JS 单测 + Rust 全量测试 + 卫生检查）
./scripts/check.sh

# Release 构建（产物 target/release/ai-ledger）
CARGO_HOME="$PWD/.cargo-home" cargo build --release

# E2E（Playwright，python3 已装 playwright）
python3 scripts/e2e_v11.py          # 需要 8790 运行中
python3 scripts/e2e_ux_audit.py     # 新手体验验收（见 docs/13）
```

**当前基线状态**：`./scripts/check.sh`（含全部 Rust 集成测试 156 项、DSH 单测、`dsh-bundle` 45 项、`desktop` 23 项、P3/P4 新单测）**100% 绿灯**。绝不允许长期红灯测试留在主干。DSH 插件化（一套内核两个壳：`dsh-ai-ledger` 插件 + 桌面 standalone）的契约与验收见 `docs/18`、`docs/19`、`docs/11 §8`。

### 防踩坑铁律（提交前必查，详情见 `docs/16-代码审查与防腐化指引.md`）

1. **改后端 API 字段/校验，必搜下游**：改 `src/api.rs` 前后必须 `grep` 对应路径在 `static/`、`dsh-bundle/lib/index.js`、`scripts/` 中的调用点。
2. **改 CSS 禁用宽泛后代选择器覆盖通用标签**：对 `details` / `summary` / `button` 必须使用子代选择器（如 `.worklog.flat > details > summary`）。
3. **禁止整文件重写大文件**：`static/app.js`、`assistant.js`、`dsh.js`、`src/invoice.rs`、`src/bank.rs` 均超 1,600 行，只做局部编辑，改完立刻跑 `./scripts/check.sh`。
4. **提交前统一跑 `./scripts/check.sh`**：一条命令覆盖前端、插件、桌面端、后端全部测试与调试残留检查。
5. **严禁遗留调试脚本**：临时探针脚本放 `var/`（已在 `.gitignore`），绝不放 `desktop/` 或项目根目录。

## 4. 隔离走查（不污染真实账套）

```bash
mkdir -p var/qa-ux && cp -R data var/qa-ux/data
AI_LEDGER_PORT=8791 AI_LEDGER_HOME="$PWD" AI_LEDGER_DATA_DIR="$PWD/var/qa-ux/data" \
  AI_LEDGER_DB="$PWD/var/qa-ux/data/ai-ledger.db" AI_LEDGER_STATIC_DIR="$PWD/static" \
  target/release/ai-ledger > var/qa-ux/server.log 2>&1 &
# 走查完只 kill 自己起的 8791，不动 8790。
```

## 5. 代码约定

- 界面文案用简体中文，面向不懂借贷 / 税种的老板：先人话、再数字、再依据。
- 金额一律「分」为整数（字段 `*_cents`）；前端用 `fmt(cents)`。
- 数字只来自确定性 API（`service.rs` / `tax.rs` / `ledger.rs`），LLM 不负责算总和。
- 写操作只提案、用户确认后才入账；已过账不可改，只能冲销 + 更正。
- 改完 API 字段要向后兼容：只增字段、不改旧字段语义；旧前端可继续工作。
- 提交前必须把该任务对应的验收点逐条自检，并在回报里写「证据（命令输出/截图路径）」。

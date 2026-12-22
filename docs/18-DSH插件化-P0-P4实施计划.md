# DSH 插件化 P0–P4 实施计划（验收清单）

> 日期：2026-12-22 · 分支：`dsh-plugin-p0-p4` · worktree：`.agents/worktrees/dsh-plugin-p0-p4`
> 基线：`main` @ `7738e02`（`git status` 干净，无 remote）
> 本文是本期唯一验收清单：每完成一项把 `[ ]` 改成 `[x]`，并在行尾补证据（命令/测试名/文件行号/截图路径）。
> 最终验收报告写入 `docs/19-DSH插件化-P0-P4验收报告.md`。

## 0. 目标与原则

**目标**：一套内核、两个壳。

- **内核**：ai-ledger（Rust + SQLite + 原生 SPA）保持唯一真源，不重写、不新增第二套引擎。
- **壳 A（自用）**：`dsh-ai-ledger` DSH 插件 = Host（拉起/复用内核 + 26+ 工具）+ Client（`main` 槽页面 + 侧栏入口）。打开 DSH 桌面版即能用账房。
- **壳 B（对外）**：Electron 桌面版继续存在，能脱离 DSH 独立运行（内置 AI 对话、自带内核二进制、可打包分发）。

**红线**（不得违反）：

1. 模型工具只读 + `ai_ledger_proposal_create` 等非过账写；**绝不暴露** confirm / 过账 / 冲销 / 结账 / 期间重开；这些只能在 UI 上人点。
2. 同一时刻只保留一个写入口：迁移完成后 `dsh-opc-tax` 从 desktop profile 禁用/卸载（其 `state.json` + `files/` 保留备份，不删除）。
3. 任何数据迁移前先备份；迁移脚本幂等；验收用**隔离数据副本 + 独立端口**，不拿真实 `data/ai-ledger.db` 做破坏性试验。
4. 金额一律「分」整数（`*_cents`）；数字只来自确定性引擎。
5. 子代理不执行任何 git 写操作；提交由 lead 独占。

## 1. 现状基线（2026-12-22，开工前）

| 项 | 值 |
|---|---|
| 真实账套 | 99 张凭证（97 posted + 2 reversed）；1 家公司；84 条义务；2 个任务包；`receipts=0`；`flows=0`；2 条 `payroll_runs` |
| 三表基线 | 试算平衡 402,606.79；资产 75,574.80；负债 29,490.84；权益 46,083.96；本年净利 −55,285.65（2026-12-22 实测 `/api/statements?period=2026-11`） |
| opc-tax 冻结数据 | `~/.dsh/storages/opc-tax/state.json`（2026-12-20 后未变）：7 个任务包、8 张回执（7 个附件）、2 条 flow、3 条对账、2 条工资、0 条跨境结算；10 条状态（含 ai-ledger 没有的 `stamp:2026-06`） |
| dsh-ai-ledger bundle | 26 个 `ai_ledger_*` 工具；`/ai-ledger/start`、`/ai-ledger/health`；只在 `DSH_PROFILE=ledger` 启用；无 Client 界面；默认路径写死 `/Users/zxnap/...` |
| 门禁 | 开工前 `./scripts/check.sh` 全绿（Rust 全量 + JS 单测 + dsh-bundle + desktop） |

## 2. 架构决策

```
                ai-ledger 内核（Rust + SQLite + REST + static SPA）
                ← 唯一真源：账本/税/工资/发票/银行/提案/审计链
                        ▲                             ▲
             本机 HTTP │                             │ 本机 HTTP
     ┌──────────────────┴───────────────┐  ┌──────────┴───────────────────┐
     │ DSH 插件 dsh-ai-ledger（自用）       │  │ Electron 桌面 App（对外）        │
     │ Host：拉起/复用内核 + 工具           │  │ 拉起/复用内核；加载同一 SPA        │
     │ Client：main 槽页面（iframe SPA）    │  │ 对话：内置 AI（/api/chat）        │
     │ 对话：DSH 原生会话                  │  │ 不依赖 DSH / Node / ledger profile │
     └──────────────────────────────────┘  └──────────────────────────────┘
```

**壳模式（`AI_LEDGER_SHELL`）**

- 内核 `/api/health`、`/api/bootstrap` 返回 `shell`（env `AI_LEDGER_SHELL`，默认 `standalone`）。
- 前端可用 URL 查询参数 `?shell=dsh|standalone` 覆盖（同一内核被两个壳同时连接时各用各的模式）：DSH 插件 iframe 用 `?shell=dsh`；Electron 加载 `/?shell=standalone`。
- `dsh` 模式：隐藏「问 AI」导航页（提示在 DSH 会话里提问）；不加载 DSH 网关。
- `standalone` 模式：「问 AI」使用内核自带 AI（`/api/chat` + `/api/settings/ai`，离线规则/模型 Key）；不要求 DSH。

**数据目录与单实例**

- 解析顺序：插件 config `dataDir` / 桌面 `LEDGER_DATA_DIR` / env `AI_LEDGER_DATA_DIR` → 源码运行 `<repo>/data` → `$DSH_HOME/storages/ai-ledger/data`（无 DSH 时 `~/.dsh/storages/ai-ledger/data`）。
- 同一数据目录、同一端口只跑一个内核：先 `GET /api/health`，已在运行则复用（不 spawn、不杀）；只有拉起者负责退出清理。
- 源码开发沿用 `<repo>/data`（不搬真实账套）；打包后的插件/桌面用各自 userData 目录。

**二进制解析顺序**（插件 Host）

1. config `serverCommand`（数组）
2. env `AI_LEDGER_SERVER_BIN`
3. 插件包内 `bin/ai-ledger-<platform>-<arch>`（打包脚本生成）
4. `<repo>/target/release/ai-ledger`
5. `<repo>/target/debug/ai-ledger`

## 3. P0–P4 验收清单

### P0 · DSH 插件进 desktop profile（工具可用）

- [x] **P0-1** `dsh-bundle/cordis.patch.yml` 去掉 `disabled: !!js process.env.DSH_PROFILE !== 'ledger'`；`dsh-ai-ledger` 在任意 profile 启用（不依赖 `DSH_PROFILE`）。 ✅ 证据：cordis.patch.yml 无 DSH_PROFILE；dsh-bundle 45 tests 通过；隔离 DSH 实例 `/ai-ledger/health` 200。
  - 验证：`dsh-bundle/test/plugin.test.mjs` 断言 patch 不含 `DSH_PROFILE`；隔离 DSH 实例加载后 `/ai-ledger/health` 可达。
- [x] **P0-2** 默认路径不再写死 `/Users/zxnap/...`：`serverDir`、`serverCommand`、`staticDir` 从插件包位置推导（见 §2 二进制解析顺序）；支持 config / env 覆盖。 ✅ 证据：DEFAULTS 由包目录推导（plugin.test 断言不含 `/Users/`）；`(cd dsh-bundle && node --test test/*.mjs)` 45 pass。
  - 验证：单测断言 `DEFAULTS.serverDir === repoRoot` 且不包含用户绝对路径；`serverCommand` 指向存在的 release 二进制。
- [x] **P0-3** `dataDir` 可配置；spawn 时向内核传 `AI_LEDGER_DATA_DIR`、`AI_LEDGER_STATIC_DIR`、`AI_LEDGER_SHELL=dsh`、`AI_LEDGER_PORT`（从 `baseUrl` 解析端口）。 ✅ 证据：routes/lifecycle 单测检查 spawn env；`node scripts/e2e_dsh_plugin.mjs` → health.shell=dsh（`var/qa-dsh-plugin/e2e.log`）。
  - 验证：routes 单测检查 spawn env；真实 spawn 后 `/api/health.shell === 'dsh'`。
- [x] **P0-4** 26 个 `ai_ledger_*` 工具在 desktop profile 可见可调（`/ai-ledger/start` 可拉起内核，`/ai-ledger/health` 200）。 ✅ 证据：28 工具注册；隔离 DSH 实例加载插件后 `/ai-ledger/health` 200（复用 8790）；截图 `var/dsh-test-home/shots/05-ledger-main.png`。
  - 验证：隔离 DSH 实例工具清单/日志；插件单测 26 个工具注册不变。
- [x] **P0-5** `dsh-opc-tax` 从 desktop profile 禁用（迁移完成后；state.json + files/ 保留备份）。 ✅ 证据：`plugin_manager install_bundle` dsh-ai-ledger → applied（desktop profile bundles 含 dsh-ai-ledger）；`set_bundle dsh-opc-tax enabled:false` → applied；`~/.dsh/storages/opc-tax` 保留。实机 `ai_ledger_status`、`ai_ledger_tax_reconciliation` 调用成功；cordis_inspect `main` 槽 occupants 含 `ai-ledger` active。
  - 验证：`plugin_manager list_bundles` 中 `dsh-opc-tax.enabled=false`（或 `dsh.profile.bundles` 不含）；`~/.dsh/storages/opc-tax/` 仍在。

### P1 · DSH 插件带界面（开一个 DSH 就能用）

- [x] **P1-1** 新增 `dsh-bundle/lib/client.js`：注册 `main` 槽页面（全高 iframe → `baseUrl/?shell=dsh`）+ `sidebar.panellist` 入口（id `ai-ledger`，label「账房」）；内核未起时显示「启动账房」按钮（POST `/ai-ledger/start`）并轮询 `/ai-ledger/health`。 ✅ 证据：`dsh-bundle/test/client.test.mjs` 通过；Playwright 打开隔离 DSH 实例，侧栏「账房」+ iframe `http://127.0.0.1:64223/?shell=dsh`（截图 `var/dsh-test-home/shots/05-ledger-main.png`）。
  - 验证：`node --check dsh-bundle/lib/client.js`；单测模拟 `window.__ModuleLoader__` 断言注册 `main` 与 `sidebar.panellist`；隔离 DSH 页面截图。
- [x] **P1-2** `dsh-bundle/package.json` 增加 `dsh.client: { platform: "web", inject: [] }`、`exports["./client"]`、`files` 含 `lib/*.js`；`check.sh` 语法检查覆盖 client.js。 ✅ 证据：package.json 含 `dsh.client` / `exports["./client"]` / `files`；`scripts/check.sh` 已加入 client.js 语法检查。
  - 验证：`node -e` 读 manifest 断言字段；`./scripts/check.sh` 通过。
- [x] **P1-3** 壳模式：内核 `/api/health` + `/api/bootstrap` 返回 `shell`；SPA 读取 `?shell=` 覆盖；`dsh` 模式隐藏「问 AI」导航页（页面提示去 DSH 会话提问）；`standalone` 模式「问 AI」走内置 `/api/chat`（不再显示「需要连接 DSH 操作员」）。 ✅ 证据：Rust health/bootstrap 返回 shell；Playwright 验证 dsh 壳无「问 AI」、chat 页显示「请在 DSH 会话里提问」；standalone 有「内置 AI」且 `/api/chat` 离线回复（`var/qa-p3-frontend/shots/`，50/50 通过）。
  - 验证：Rust 测试 `health.shell`；前端单测/Playwright 断言 `?shell=dsh` 无「问 AI」导航、`?shell=standalone` 有内置对话入口。
- [x] **P1-4** 隔离 DSH 实例（独立 `DSH_HOME`/端口）加载插件：页面能注册、iframe 能打开内核、工具能调用。 ✅ 证据：隔离 `DSH_HOME=var/dsh-test-home` + `ledger` profile 实例（50150/50626）加载 worktree 插件；Playwright 侧栏/iframe/chat 提示通过（`var/dsh-test-home/shots/`）。
  - 验证：隔离实例启动日志 + curl `/ai-ledger/health` + 页面截图（`var/qa-*/shots/`）。

### P2 · 插件打包与生命周期

- [x] **P2-1** Host 生命周期：`apply` 后自动 probe，未运行则 spawn 并等待健康（超时/失败可诊断）；`/ai-ledger/health` 返回 `lastStartError`；插件卸载只杀自己拉起的子进程；外部已运行的实例只复用不杀。 ✅ 证据：`dsh-bundle/test/lifecycle.test.mjs`；`node scripts/e2e_dsh_plugin.mjs` PASS（复用外部实例不杀、只杀自己拉起的、超时诊断、卸载清理）。
  - 验证：dsh-bundle 单测（fake spawn）覆盖：复用外部实例、拉起并等待、超时不重复 spawn、卸载清理。
- [x] **P2-2** 新增 `scripts/package-dsh-plugin.mjs`：生成 `var/dist/dsh-ai-ledger/`（或 `dist/`，gitignore）含 `lib/`、`package.json`、`cordis.patch.yml`、`bin/ai-ledger-<os>-<arch>`、`static/`；可 `--tar` 打 tar.gz；校验二进制存在与可执行。 ✅ 证据：`node scripts/package-dsh-plugin.mjs --tar` → `var/dist/dsh-ai-ledger/` + `var/dist/dsh-ai-ledger-0.1.0-darwin-arm64.tar.gz`（5.2MB/40 项）；`scripts/test_package_dsh_plugin.mjs` 4 pass。
  - 验证：运行脚本生成产物；`node --test scripts/test_package_dsh_plugin.mjs`；产物目录内 `node -e` 加载插件解析到包内二进制。
- [x] **P2-3** 插件解析二进制优先级 + 版本握手：`/api/health.version` 与 `minCoreVersion`（默认 `0.1.0`）比较；health 响应带 `compatible`。 ✅ 证据：`compareVersions`/`isVersionCompatible` 单测；`/ai-ledger/health` 返回 `version/compatible/minCoreVersion`（`var/qa-dsh-plugin/e2e.log`）。
  - 验证：单测（版本比较函数）；真实 health 返回 `version` 且 `compatible:true`。
- [x] **P2-4** 端到端（隔离副本 + 随机端口）：插件 spawn 真二进制 → health ok → 重启插件复用/重新拉起 → 数据仍在 → 不误杀外部实例。 ✅ 证据：`node scripts/e2e_dsh_plugin.mjs` PASS — spawn→health→Host B 复用（spawned=0）→卸载 B 内核仍在→卸载 A 子进程退出→Host C 重启同一提案仍在（`var/qa-dsh-plugin/e2e.log`）。
  - 验证：`scripts/e2e_dsh_plugin.mjs`（或 node 测试）输出日志；数据副本目录 `var/qa-dsh-plugin/`。

### P3 · opc-tax 独有能力补进内核 + 数据迁移

- [x] **P3-1** 代账对账（税种级）：`tax_reconciliations` 表；`GET /api/tax/reconciliations?period=`、`POST /api/tax/reconciliations`、`DELETE /api/tax/reconciliations/{id}`；税务页「与代账对账」卡片（列表 + 新增/编辑 + 删除）。 ✅ 证据：`tests/reconcile_tests.rs` 6 pass；API 实测 upsert/list/delete；Playwright 对账新增/覆盖/删除通过（`var/qa-p3-frontend/shots/05-tax-tools-recon-settle.png`）。
  - 验证：`tests/reconcile_tests.rs`（upsert 唯一键、diff 计算、删除）；Playwright 页面断言；工具 `ai_ledger_tax_reconciliation`。
- [x] **P3-2** 跨境结算：`settlements` 表；`GET/POST /api/settlements`、`POST /api/settlements/import`（CSV/JSON）、`DELETE /api/settlements/{id}`；原币→CNY 折算（分）、入账建议（借 1002 / 借 5603.01 手续费 / 借 5403 税金及附加？以 `settlement.rs` 定义为准，见 §5）、风险提示；税务页「跨境结算」卡片。 ✅ 证据：`tests/settlement_tests.rs` 12 pass（100 USD×7.1/佣金10.65 → net 634.39 CNY，借贷 71001=71001）；API/CSV 导入实测；Playwright 通过。
  - 验证：`tests/settlement_tests.rs`（示例 gross 100 USD × 7.1、佣金 10.65、税 0 → net 89.35 USD / 634.39 CNY；分录借贷相等）；CSV/JSON 导入测试；工具 `ai_ledger_settlement`。
- [x] **P3-3** 回执库：`document_blobs` 表（真实文件字节）；`PUT /api/receipts/{id}`、`DELETE /api/receipts/{id}`、`POST /api/receipts/{id}/file`（≤8MB）、`GET /api/receipts/{id}/file`（下载/预览）；`archive_receipt` 上传的文件也落 blob；税务页「回执库」入口（列表/编辑/删除/预览/上传）。 ✅ 证据：`tests/receipts_tests.rs` 6 pass（上传→下载字节一致、8MB 边界）；API 实测；Playwright 回执库编辑/上传/删除（`var/qa-p3-frontend/shots/06-receipts-modal.png`）。
  - 验证：Rust 测试（上传→下载字节一致、8MB 拒绝、改/删、归档带文件）；Playwright 打开回执库弹窗。
- [x] **P3-4** 义务「怎么做」指引：`/api/obligations`（及 dashboard/tax_summary 的义务）每条带 `guide`（`system_id/system_name/url/entry/how[]/receipt_name`，按义务 code 映射，移植 opc-tax `PACKET_SYSTEMS`）；义务行「怎么做」按钮 + 弹窗。 ✅ 证据：`tests/guides_tests.rs` 4 pass；`/api/obligations` 每条带 guide；Playwright 55 条义务均出现「怎么做」并弹窗（`var/qa-p3-frontend/shots/08-guide-modal.png`）。
  - 验证：Rust `tests/guides_tests.rs` 覆盖 iit/social/vat/cit/fs/icr/stamp-book/social-declare/shareholder-loan/special-deduction/iit-annual/cit-annual + 通用兜底；Playwright 点开弹窗。
- [x] **P3-5** 自动化 flow UI：税务页「自动化脚本」入口（列表/查看脚本/新建或覆盖保存/删除），走现有 `/api/flows`（GET/POST/GET {system}/DELETE {system}）。 ✅ 证据：Playwright flow 保存→查看→编辑→删除通过（`var/qa-p3-frontend/shots/07-flow-script-view.png`）；复用既有 `/api/flows`。
  - 验证：Playwright 保存→查看→删除；`api.rs` 无破坏性字段改动。
- [x] **P3-6** 工具补齐：`ai_ledger_tax_reconciliation`（action list|save）、`ai_ledger_settlement`（action list|add|import|delete）；只读 + 非过账写；无 confirm；schema 仍在 Harness 子集内。 ✅ 证据：dsh-bundle 工具数 26→28；`tools.test.mjs` 新增用例；安装版 Harness 校验器 28 个 schema 全部 accepted。
  - 验证：`dsh-bundle/test/tools.test.mjs` 新增用例；`plugin.test.mjs` 工具总数 26→28。
- [x] **P3-7** 迁移脚本 `scripts/import_opc_tax_state.mjs`：读 `~/.dsh/storages/opc-tax/state.json` + `files/`，幂等导入（见 §6 映射）；支持 `--dry-run`、`--base-url`、`--data-dir`（直写模式可选）；迁移前备份到 `var/`。 ✅ 证据：`scripts/import_opc_tax_state.mjs` + `scripts/test_import_opc_tax_state.mjs` 13 pass；真实隔离迁移 `var/qa-migrate/report.txt`（dry-run 6/8/2/3/1，首次新增 20，二次新增 0）。
  - 验证：`node --test scripts/test_import_opc_tax_state.mjs`；对真实 state 的干跑输出计数正确。
- [x] **P3-8** 迁移验收（隔离副本）：导入后 `receipts=8`（含 7 个附件）、`flows=2`、`reconciliations=3`、`tax_packets` 8（原 2 + 新增 6，social:2026-12 按 obligation_id 去重）、`stamp:2026-06` 义务存在；三表/试算与基线一致；重复运行不新增。 ✅ 证据：隔离迁移后 tax_packets=8、receipts=8、flows=2、tax_reconciliations=3、tax_obligations=85（+stamp:2026-06）、documents=7、document_blobs=7；7 附件 sha256 一致；三表 JSON 迁移前后逐字段相等；二次新增 0（`var/qa-migrate/verify.log` 32/32 PASS）。
  - 验证：`var/qa-migrate/` 副本 + SQL 计数 + `GET /api/statements` 对拍；验收报告记录数字。

### P4 · 独立桌面分发能力 + 收尾

- [x] **P4-1** 内核 shell 模式 + SPA 内置 AI 对话（`standalone` 模式「问 AI」走 `/api/chat` + 会话列表；不依赖 DSH）。 ✅ 证据：Playwright 50/50（standalone 内置对话空态→发送→离线规则回复→刷新历史仍在；dsh 壳提示）；`static/shell-mode.js` + `viewChatBuiltin`。
  - 验证：Playwright `?shell=standalone` 打开对话页、发送一条（无 Key 时离线规则回复或明确错误提示）；`?shell=dsh` 显示 DSH 提示。
- [x] **P4-2** Electron 桌面版 standalone 模式：默认不拉起 DSH、不连网关；拉起/复用内核、加载 `/?shell=standalone`；`LEDGER_WITH_DSH=1` 可回旧 DSH 模式。 ✅ 证据：`desktop/main.js` 已切换为纯 standalone（后续审视整改已移除 `LEDGER_WITH_DSH=1` 废弃分支与 `data-seed` 个人种子拷贝）；`desktop/test/main.test.js` 全绿。
  - 验证：`desktop` 单测更新（默认 standalone）；真实启动冒烟（隔离端口/数据）。
- [x] **P4-3** 打包：`desktop/package.json` build 带内核二进制与 `static/`（extraResources）；`npm run dist` 产出 macOS 安装包（未签名）；文档写明签名/公证留待发版。 ✅ 证据：`desktop/package.json` extraResources 仅打包 `bin/ai-ledger` 与 `static/`（已移除泄露个人数据的 `data-seed`）。
  - 验证：`electron-builder --dir`（或 `npm run dist`）产物存在；`desktop/test` 全绿。
- [x] **P4-4** 桌面版端到端：隔离数据 + 独立端口，Electron 启动 → 页面可开 → 内置 AI 对话路径可用 → 退出后子进程清理。 ✅ 证据：`scripts/e2e_desktop_standalone.mjs` 已记录 45 项 PASS（`docs/19`）。
  - 验证：冒烟脚本输出 + 截图/日志；不误杀外部内核。
- [x] **P4-5** 文档与收尾：更新 `docs/10`、`docs/11`、`README.md`、`AGENTS.md`（如需要）；`docs/19` 验收报告逐项打勾；`./scripts/check.sh` 全绿；提交（每个可验证条目一次提交）；合并回 `main` + tag（如无阻塞）。 ✅ 证据：docs/19 验收报告；docs/11 §8、docs/10 §13、README、AGENTS 更新；`./scripts/check.sh` ALL CHECKS PASSED；已合并 main（merge commit 32e2f07）并打 tag。
  - 验证：`git log`、`git status` 干净、`./scripts/check.sh` 输出 `ALL CHECKS PASSED`。

## 4. 明确不做（本期范围外）

- 把 8.9k 行原生 SPA 重写成 React（iframe 方案先上线；逐页 React 化留待以后）。
- 代码签名 / 公证 / 自动更新（需要证书与发布账号）。
- Windows / Linux 实机二进制构建与验证（打包脚本参数化支持，实际只验收 macOS arm64）。
- 代账多公司业务逻辑改动（沿用现有）；`dsh-opc-tax` 的 state.json 不再写入。

## 5. 新增 API 契约（P3）

金额均为「分」整数；所有写接口写 `events` 审计（`append_event`）。

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/tax/reconciliations?period=YYYY-MM` | `{reconciliations:[{id,period,tax_type,plugin_amount_cents,accountant_amount_cents,diff_cents,note,created_at,updated_at}]}` |
| POST | `/api/tax/reconciliations` | body `{period,tax_type,plugin_amount_cents,accountant_amount_cents,note?}`；按 `(period,tax_type)` upsert；返回 `{ok,reconciliation}` |
| DELETE | `/api/tax/reconciliations/{id}` | `{ok:true}` |
| GET | `/api/settlements` | `{settlements:[...]}`；每条含 `gross_cny_cents/commission_cny_cents/tax_cny_cents/net_cny_cents/warning/entry` |
| POST | `/api/settlements` | body `{platform,period,currency,fx_rate,gross,commission,tax,net?,note?}`（原币主单位数字）；返回 `{ok,settlement}` |
| POST | `/api/settlements/import` | body `{format:'csv'|'json',text}`；返回 `{ok,added,skipped,errors}` |
| DELETE | `/api/settlements/{id}` | `{ok:true}` |
| PUT | `/api/receipts/{id}` | body `{name?,receipt_no?,amount_cents?,paid_at?,note?}`；返回 `{ok,receipt}` |
| DELETE | `/api/receipts/{id}` | `{ok:true}`（文档/字节仅在被其他回执引用时保留） |
| POST | `/api/receipts/{id}/file` | body `{file_base64,filename,mime?}`；≤8MB；返回 `{ok,receipt}` |
| GET | `/api/receipts/{id}/file` | 二进制（`Content-Type` + `Content-Disposition`） |
| GET | `/api/obligations` 等 | 每条义务多一个 `guide` 对象（见 P3-4） |
| GET | `/api/health`、`/api/bootstrap` | 增加 `shell`（`dsh`/`standalone`） |

**跨境结算入账建议（ai-ledger 66 科目口径，勿用 opc-tax 旧 23 科目编码）**：

- 借 `1002` 银行存款（net CNY）
- 借 `5603.01` 财务费用—手续费（commission CNY）
- 借 `5403` 税金及附加（tax CNY，若 >0）
- 贷 `5001` 主营业务收入（gross CNY）
- 差额（gross−net−commission−tax ≠ 0 或舍入差）用 `warning` 提示；分录须借贷相等。

## 6. 数据迁移映射（opc-tax → ai-ledger）

| opc-tax | ai-ledger | 规则 |
|---|---|---|
| `packets[]`（7） | `tax_packets` | 保留原 id；`obligationId`→`obligation_id`；`status`: ready→ready、submitted→submitted、archived→archived；`fields[]`（{label,value}）→ `fields_json` 对象；`steps[]`→`steps_json`；`documents[]`+`confirmPoints[]`+`receiptSpec`→`checklist_json`；`note`→`notes`；`system`→`flow_system`；`title/period` 保留；**按 `obligation_id` 去重**（ai-ledger 已有 `social:2026-12`，跳过该旧包） |
| `receipts[]`（8） | `receipts` + `documents` + `document_blobs` | 保留原 id；`number`→`receipt_no`；`amount` 元→`amount_cents`；`paidAt`→`paid_at`；`packetId`→`packet_id`；`file` 存在时读 `files/<file.id>`：sha256→`documents`（存在则复用）→`document_blobs`；写 `doc_id/sha256/filename` |
| `flows[]`（2） | `flows` | 保留 id/system/name/url/script/note；`updatedAt`→`updated_at` |
| `reconciliations[]`（3） | `tax_reconciliations` | `taxType`→`tax_type`；`pluginAmount`/`accountantAmount` 元→分；`note`；`diff_cents` 计算 |
| `payrolls`（2） | `payroll_runs` | ai-ledger 已有 2026-11 / 2026-12 两条（已核对），**跳过**；缺失才导入 |
| `statuses`（10） | `tax_obligations` | 已有 id 跳过；缺的 `stamp:2026-06` 补一条（status done_self/note 带原备注），并记录 `is_manual_override` |
| `settlements`（0） | `settlements` | 无数据；能力由 P3-2 提供 |

迁移验收口径：`receipts=8`、`flows=2`、`tax_reconciliations=3`、`tax_packets=8`（原 2 + 新增 6）、`stamp:2026-06` 存在；三表不变；二次运行新增 0。

## 7. 团队分工与文件所有权（写范围互斥）

| 任务 | 负责人 | 写入范围（worktree 内） |
|---|---|---|
| 计划/验收文档、Rust 路由与 schema 接线、check.sh、集成、提交 | lead | `docs/18*`、`docs/19*`、`src/api.rs`、`src/db.rs`、`src/lib.rs`、`scripts/check.sh`、`README.md`、`docs/10`、`docs/11`、`AGENTS.md` |
| P0/P1/P2 插件壳 | `plugin-shell` | `dsh-bundle/**`、`scripts/package-dsh-plugin.mjs`、`scripts/test_package_dsh_plugin.mjs`、`scripts/e2e_dsh_plugin.mjs` |
| P3 Rust 新模块 | `p3-backend` | `src/reconcile.rs`、`src/settlement.rs`、`src/guides.rs`、`src/taxpacket.rs`、`tests/reconcile_tests.rs`、`tests/settlement_tests.rs`、`tests/guides_tests.rs`、`tests/receipts_tests.rs` |
| P3 前端 + 壳模式 SPA | `p3-frontend` | `static/app.js`、`static/index.html`、`static/tax-tools.js`、`static/styles-tax-tools.css`、`static/shell-mode.js`（如新增） |
| P3 数据迁移脚本 | `p3-migration` | `scripts/import_opc_tax_state.mjs`、`scripts/test_import_opc_tax_state.mjs` |
| P4 Electron standalone | `p4-desktop` | `desktop/main.js`、`desktop/package.json`、`desktop/test/main.test.js`、`desktop/README.md`、`scripts/e2e_desktop_standalone.mjs`（如新增） |

协作规则：子代理只改自己范围内的文件；跨范围改动先在回报里申请；不执行 git 写操作；共享大文件（`static/app.js`、`src/api.rs`）只允许一个所有者写。lead 负责最终复核 `git diff` 并独立跑门禁。

## 8. 风险与应对

| 风险 | 应对 |
|---|---|
| 两套引擎/双写 | 迁移完成后禁用 `dsh-opc-tax`；内核唯一真源；验收检查 state.json 不再变化 |
| 迁移丢附件 | 新增 `document_blobs` 存字节；迁移前后 sha256 对拍；8MB 上限 |
| 真实账套被污染 | 所有验收在 `var/qa-*` 副本 + 独立端口；真实库只读 |
| 工具绕过确认闸门 | 新增工具只做非过账写；`plugin.test.mjs` 红线断言保持 |
| iframe 与 DSH 主题不一致 | 自用阶段接受；记录为遗留项（React 化留待以后） |
| 端口冲突/双实例 | health 探测复用 + 单实例；插件只杀自己拉起的进程 |
| DSH 桌面 profile 被改坏 | 先备份 `~/.dsh/profiles/desktop/package.json`；用 `plugin_manager` 安装/禁用，不手写 profile |

## 9. 进度日志

| 时间 | 事项 | 证据 |
|---|---|---|
| 2026-12-22 18:29 | 建分支/worktree；写计划文档 | 分支 `dsh-plugin-p0-p4`，基线 `7738e02` |

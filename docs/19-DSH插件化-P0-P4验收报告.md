# DSH 插件化 P0–P4 验收报告

> 日期：2026-12-22 · 分支：`dsh-plugin-p0-p4` · 基线 `main` @ `7738e02` · 验收清单：[docs/18](18-DSH插件化-P0-P4实施计划.md)
> worktree：`.agents/worktrees/dsh-plugin-p0-p4`

## 0. 一句话结论

**一套内核、两个壳** 已落地：`dsh-ai-ledger` 插件（Host 28 个工具 + Client `main` 槽页面 + 侧栏「账房」+ 自动拉起/复用内核）装进 `desktop` profile 后，打开 DSH 即可用账房；Electron 桌面版默认 **standalone**（不依赖 DSH，内置 AI，自带内核与静态资源），可打包分发。内核仍是 Rust + SQLite + 原生 SPA，唯一真源未变。P3 补齐了 opc-tax 独有的 5 项能力并完成剩余数据迁移。

## 1. 交付物

| 交付 | 位置 | 说明 |
|---|---|---|
| DSH 插件 | `dsh-bundle/` | Host：28 个 `ai_ledger_*` 工具、`/ai-ledger/start|health`、生命周期、版本握手；Client：`main` 槽全高 iframe（`?shell=dsh`）+ `sidebar.panellist`「账房」 |
| 插件打包 | `scripts/package-dsh-plugin.mjs` | 产出 `var/dist/dsh-ai-ledger/`（lib、bin、static、package.json、patch）与 `.tar.gz`；包内二进制优先解析 |
| 内核新增（P3） | `src/reconcile.rs`、`src/settlement.rs`、`src/guides.rs`、`src/taxpacket.rs` | 代账对账、跨境结算、义务指引、回执附件字节库（`document_blobs`）与改/删/上传/下载 |
| 前端（P3/P4） | `static/tax-tools.js`、`static/styles-tax-tools.css`、`static/shell-mode.js`、`static/app.js` | 对账/跨境/回执库/自动化脚本/义务指引 UI；壳模式与内置 AI 对话 |
| 数据迁移 | `scripts/import_opc_tax_state.mjs` | 读 opc-tax `state.json` + `files/`，幂等导入；`--dry-run`、备份、公司参数 |
| 桌面 standalone | `desktop/main.js`、`desktop/package.json`、`desktop/README.md` | 默认不拉 DSH；解析并拉起/复用内核；打包带内核/静态/种子 |
| 桌面冒烟 | `scripts/e2e_desktop_standalone.mjs` | 隔离数据+独立端口，内核 / Electron 自拉起 / 复用 / 打包 .app 四组冒烟 |
| 文档 | `docs/18`、`docs/19`、`docs/11 §8`、`docs/10 §13`、`README.md`、`AGENTS.md` | 计划与验收、桥接协议修订、路线修订 |

## 2. 验收清单结果（逐项对照 docs/18）

### P0 · 插件进 desktop profile（工具可用）

| 项 | 结果 | 证据 |
|---|---|---|
| P0-1 去 `DSH_PROFILE` 开关 | ✅ | `cordis.patch.yml` 无开关；dsh-bundle 45 tests |
| P0-2 路径不再写死 | ✅ | `DEFAULTS` 由包目录推导；`plugin.test.mjs` 断言不含 `/Users/` |
| P0-3 dataDir/staticDir/spawn env | ✅ | `routes.test.mjs` / `lifecycle.test.mjs`；e2e health `shell=dsh` |
| P0-4 28 个工具可用 | ✅ | 隔离 DSH 实例 `/ai-ledger/health` 200；`/ai-ledger/start` 可拉起；Harness schema 校验 28 accepted |
| P0-5 `dsh-opc-tax` 退出 desktop profile | ✅ | 见 §5「实机切换」：`dsh-opc-tax` 已禁用、`dsh-ai-ledger` 已安装 |

### P1 · 插件带界面（开一个 DSH 就能用）

| 项 | 结果 | 证据 |
|---|---|---|
| P1-1 `main` 槽 iframe + 侧栏「账房」 | ✅ | `client.test.mjs`；Playwright 打开隔离 DSH 实例：侧栏「账房」→ iframe `/?shell=dsh` 加载全站（`var/dsh-test-home/shots/05-ledger-main.png`） |
| P1-2 manifest/包字段 | ✅ | `dsh.client`、`exports["./client"]`、`files`；check.sh 含 client.js 语法检查 |
| P1-3 壳模式 | ✅ | Rust health/bootstrap `shell`；`?shell=` 覆盖；dsh 模式隐藏「问 AI」、chat 页提示去 DSH 会话；standalone 用内置 `/api/chat`（Playwright 50/50） |
| P1-4 隔离 DSH 实例加载 | ✅ | `DSH_HOME=var/dsh-test-home` + ledger profile 实例（50150/50626）加载 worktree 插件；Playwright 验证 iframe 文本、无「问 AI」、chat 提示（`var/dsh-test-home/shots/06-ledger-chat-dsh.png`） |

### P2 · 打包与生命周期

| 项 | 结果 | 证据 |
|---|---|---|
| P2-1 生命周期 | ✅ | `lifecycle.test.mjs`；`node scripts/e2e_dsh_plugin.mjs` PASS：自动 spawn→health 200→外部实例复用不杀→卸载自己拉起的 SIGTERM→重启数据仍在 |
| P2-2 打包脚本 | ✅ | `var/dist/dsh-ai-ledger/`；`var/dist/dsh-ai-ledger-0.1.0-darwin-arm64.tar.gz`（5.2MB/40 项）；`test_package_dsh_plugin.mjs` 4 pass |
| P2-3 版本握手 | ✅ | `/ai-ledger/health` 返回 `version/compatible/minCoreVersion`；不兼容提示 |
| P2-4 端到端 | ✅ | `var/qa-dsh-plugin/e2e.log`（Host A/B/C：spawn→复用→卸载→重启，`prop_*` 提案持久化） |

### P3 · opc-tax 独有能力 + 数据迁移

| 项 | 结果 | 证据 |
|---|---|---|
| P3-1 代账对账 | ✅ | `tests/reconcile_tests.rs` 6 pass；API 实测；UI 新增/覆盖/删除（`var/qa-p3-frontend/shots/05-tax-tools-recon-settle.png`） |
| P3-2 跨境结算 | ✅ | `tests/settlement_tests.rs` 12 pass；100 USD×7.1、佣金 10.65 → net 634.39 CNY，分录借贷 71001=71001（1002/5603.01/5001，含税 5403）；CSV/JSON 导入；UI 通过 |
| P3-3 回执库 | ✅ | `tests/receipts_tests.rs` 6 pass（8MB 边界、上传→下载字节一致、去重 GC）；`document_blobs`；UI 编辑/上传/预览/删除（`06-receipts-modal.png`） |
| P3-4 义务指引 | ✅ | `tests/guides_tests.rs` 4 pass（12 code + 通用兜底）；`/api/obligations` 每条带 `guide`；UI 55 条义务「怎么做」弹窗（`08-guide-modal.png`） |
| P3-5 自动化 flow UI | ✅ | UI 列表/查看/保存/编辑/删除通过（`07-flow-script-view.png`）；复用 `/api/flows` |
| P3-6 两个新工具 | ✅ | `ai_ledger_tax_reconciliation`、`ai_ledger_settlement`；工具数 26→28；tools/plugin 测试通过 |
| P3-7 迁移脚本 | ✅ | `scripts/import_opc_tax_state.mjs` + 13 项单测；dry-run/备份/幂等/公司参数 |
| P3-8 迁移验收 | ✅ | 隔离副本 `var/qa-migrate/`：packets 8、receipts 8、flows 2、reconciliations 3、obligations 85（含 `stamp:2026-06`）、documents 7、document_blobs 7；7 附件 sha256 一致；三表 JSON 迁移前后逐字段相等；二次运行新增 0；`verify.log` 32/32 PASS |

### P4 · 独立桌面分发 + 收尾

| 项 | 结果 | 证据 |
|---|---|---|
| P4-1 shell 模式 + 内置 AI 对话 | ✅ | Playwright 50/50：standalone 空态→发送→离线规则回复→刷新历史仍在；dsh 壳提示；`viewChatBuiltin` |
| P4-2 Electron standalone | ✅ | `desktop/main.js` 默认 standalone（不调 DSH、不连网关）；`LEDGER_WITH_DSH=1` 保留旧路径；desktop 23 tests |
| P4-3 打包 | ✅ | `CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --dir` → `desktop/dist/mac-arm64/AI 账房.app`（247M，含 `Resources/bin/ai-ledger`、`static/`、`data-seed/`）；未签名/未公证；未产出 dmg |
| P4-4 桌面端到端 | ✅ | `node scripts/e2e_desktop_standalone.mjs --electron --packaged` → **45 项 PASS**：内核 health/SPA/`/api/chat` offline、Electron 自拉起/复用外部内核、打包 .app 页面加载与退出清理；截图 `var/qa-desktop/shots/{electron,packaged}-standalone.png` |
| P4-5 文档与收尾 | ✅ | 本报告 + docs/18 勾选 + docs/11 §8 + docs/10 §13 + README/AGENTS；`./scripts/check.sh` ALL CHECKS PASSED；合并回 main + tag |

## 3. 测试与门禁汇总

| 门禁 | 结果 |
|---|---|
| `./scripts/check.sh` | **ALL CHECKS PASSED** |
| Rust `cargo test` | **156 passed / 0 failed**（原 91 + 新 28 + 其他；26 个 test 目标） |
| `(cd dsh-bundle && node --test test/*.mjs)` | **45 pass / 0 fail**（含 client / lifecycle） |
| `node --test scripts/test_tax_tools_ui.mjs` | **9 pass** |
| `node --test scripts/test_import_opc_tax_state.mjs` | **13 pass** |
| `node --test scripts/test_package_dsh_plugin.mjs` | **4 pass** |
| `node --test scripts/test_dsh_client.test.mjs scripts/test_dsh_context.test.mjs` | 通过 |
| `(cd desktop && node --test test/*.test.js)` | **23 pass** |
| `node scripts/e2e_dsh_plugin.mjs` | **PASS**（真二进制，隔离副本/端口） |
| `node scripts/e2e_desktop_standalone.mjs --electron --packaged` | **45 项 PASS** |
| Playwright P3/P4 走查（`var/qa-p3-frontend/walkthrough.py`） | **50 passed / 0 failed** |
| 隔离 DSH 实例（`var/dsh-test-home`） | health 200、iframe 加载、壳模式与 chat 提示通过；截图 `shots/05-ledger-main.png`、`06-ledger-chat-dsh.png` |
| 迁移校验（`var/qa-migrate/verify.mjs`） | **32/32 PASS** |

## 4. 数据迁移结果（隔离副本 `var/qa-migrate/data`）

| 指标 | 迁移前 | 迁移后 |
|---|---|---|
| vouchers / voucher_lines | 99 / 300 | 99 / 300（不变） |
| tax_packets | 2 | **8**（原 2 + 6；`social:2026-12` 按 obligation_id 去重保留 `pkt_b5bb10733f`） |
| receipts / documents / document_blobs | 0 / 0 / 0 | **8 / 7 / 7**（7 个附件 sha256 逐字节一致） |
| flows | 0 | **2**（保留原 id / updated_at / script） |
| tax_reconciliations | — | **3**（2026-11 增值税 8361/0；2026-03 个税 10305/10305；2026-06 印花税 687/687） |
| tax_obligations | 84 | **85**（新增 `stamp:2026-06` done_self + 原备注，`is_manual_override=true`） |
| 三表（2026-11） | 资产 75,574.80 / 负债 29,490.84 / 权益 46,083.96 / 净利 −55,285.65 / 试算 402,606.79 | **迁移前后完整 JSON 逐字段相等** |
| 幂等 | — | 第 2/3 次运行新增 **0**（跳过 32） |

源 `~/.dsh/storages/opc-tax/state.json` 迁移前后 sha256 不变；迁移前备份在 `var/migration-backup/20261222-184226/`。

## 5. 实机切换（desktop profile）与真实数据迁移

- **真实数据已迁移**（先备份 `var/backup-20261222-190725/`，迁移前自动备份 `var/migration-backup/20261222-190738/`）：dry-run 将新增 packets=6 / receipts=8 / flows=2 / reconciliations=3 / obligations=1；首次执行新增 20 条（跳过 12）；二次执行新增 0（跳过 32）。真实库现在 `tax_packets=8`、`receipts=8`、`flows=2`、`tax_reconciliations=3`、`tax_obligations=85`、`documents=7`、`document_blobs=7`；三表不变（资产 75,574.80 / 负债 29,490.84 / 权益 46,083.96 / 净利 −55,285.65 / 试算 402,606.79）。
- **8790 内核已用新 release 二进制重启**（旧进程 PID 38221 → 新进程 PID 63917；`/api/health` 返回 `shell=standalone`、`version=0.1.0`、`vouchers=99`）。
- **插件已装进 desktop profile**：`plugin_manager install_bundle`（target=`ai-ledger/dsh-bundle`）→ `application: applied`；`set_bundle dsh-opc-tax enabled:false` → `application: applied`（其 `~/.dsh/storages/opc-tax/` 保留）。`~/.dsh/profiles/desktop/package.json` 的 bundles 含 `dsh-ai-ledger`。
- **实机验证**：`ai_ledger_status`（2026-12）返回真实账套（凭证 99 张、试算平衡）；`ai_ledger_tax_reconciliation`（list，2026-11）返回迁移来的「增值税 83.61 / 代账 0 / 差异 83.61」；`cordis_inspect` Client `Slots.listSubTree(root=main)` 的 occupants 含 `ai-ledger`（active:true）。
- 同一台机器上 DSH 插件与 Electron 桌面版共用内核/数据：先启动者占端口，后者 health 复用；只由拉起者负责退出清理。

## 6. 已知限制 / 遗留（不阻塞本期验收）

1. **UI 仍是 iframe 嵌原生 SPA**（按计划先上线；DSH 插件规范更推荐 React 组件）。主题/明暗跟随由 SPA 自身负责；逐页 React 化留待以后。
2. **签名/公证/自动更新** 未做：桌面 `.app` 为 ad-hoc/linker-signed；`npm run dist`（dmg）未跑（`--dir` 已产出）。发版前需 Developer ID。
3. **Windows/Linux** 未实测（打包脚本/二进制解析按平台参数化；仅验收 macOS arm64）。
4. 跨境结算舍入差（±1 分）走 `5603.01` 找平行 + `rounding_cny_cents`，不进 `warning`；净额偏差 >0.02 才 warning。
5. `settlement::import` 的重复判定按「platform+period+currency+fx_rate+四项原币 minor 完全相同」跳过；同期同平台两笔完全相同的真实结算会被跳过（后续可加开关）。
6. `LEDGER_WITH_DSH=1` 旧路径只有单测，未接真实 DSH 实例；打包版读取已有非空 userData 的升级路径未单独验证。
7. 迁移备份目录时间戳到秒，同一秒重复运行覆盖同名备份（内容同源）。
8. DSH 实例首次加载插件若复用 8790 上仍在跑的旧内核进程，需要重启内核才能拿到新端点（新二进制已构建在 `target/release/ai-ledger`，插件会自动拉起新进程）。

## 7. 复验命令（worktree 内）

```bash
./scripts/check.sh
(cd dsh-bundle && node --test test/*.mjs)
node --test scripts/test_tax_tools_ui.mjs scripts/test_import_opc_tax_state.mjs scripts/test_package_dsh_plugin.mjs
(cd desktop && node --test test/*.test.js)
node scripts/e2e_dsh_plugin.mjs
node scripts/e2e_desktop_standalone.mjs --electron --packaged
# 迁移（隔离副本；先备份再启动 debug 内核，示例端口 8791）
node scripts/import_opc_tax_state.mjs --dry-run --state ~/.dsh/storages/opc-tax/state.json --files ~/.dsh/storages/opc-tax/files
node scripts/import_opc_tax_state.mjs --base-url http://127.0.0.1:8791 --state ~/.dsh/storages/opc-tax/state.json --files ~/.dsh/storages/opc-tax/files
```

## 8. 提交记录（分支 `dsh-plugin-p0-p4`）

见 `git log --oneline 7738e02..HEAD`（计划 → P3 后端/迁移 → 插件壳 → 前端 → 门禁 → 桌面 → 文档 → 合并/tag）。

## 9. 第一性原理审视整改（worktree `first-principles-cleanup`）

针对 `0817981` / `32e2f07` 合并后的审视，在独立 worktree 中完成以下硬伤修复与架构瘦身：

1. **冷启动自包含 & 剥离个人数据泄露**：`src/seed.rs` 用 `include_str!` 编译期内嵌 `accounts_66.json`、`subaccounts.json`、`policies.json`；空目录无 `seed_company.json` 时自动初始化空白公司（`我的公司` / 空税号 / `全国`），零历史凭证、零演示发票；`desktop/package.json` 与 `desktop/main.js` 移除 `data-seed` 与 `SEED_FILES` 拷贝逻辑；新增 `tests/cold_start_tests.rs`。
2. **安全加固（回执 XSS）**：`GET /api/receipts/{id}/file` 强制返回 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`；仅 PDF/常见图片/纯文本允许 `inline`，其余 MIME（含 HTML/SVG）强制 `application/octet-stream` + `attachment`。
3. **去除热路径 DDL**：移除 `reconcile.rs`、`settlement.rs`、`taxpacket.rs` 每次读写请求中重复执行的 `ensure_schema(conn)?`（统一由启动时 `db::migrate` 建表）。
4. **跨境结算会计口径与找平修复**：`src/settlement.rs` 境外平台代扣税由 `5403 税金及附加` 改为 `5801 所得税费用`；`|diff_minor| > 2` 的未核对差额不再伪装为 `5603.01` 汇率折算舍入差，单独挂 `1221 其他应收款` / `2241 其他应付款`（待核查）。
5. **去除个人/深圳硬编码**：`src/guides.rs` 移除 `5,000`、`shenzhen`、`深圳` 等硬编码，统一使用全国电子税务局入口 `https://etax.chinatax.gov.cn` 与通用 `etax-*` `system_id`。
6. **清理一次性迁移包袱 & 恢复 DSH Runtime 完整链路**：
   - 删除已完成的一次性迁移脚本 `scripts/import_opc_tax_state.mjs`、`scripts/test_import_opc_tax_state.mjs` 及 3 个旁路导入端点（`POST /api/obligations/import-missing`、`POST /api/tax/packets/import`、`POST /api/receipts`）。
   - **恢复 DSH Runtime 完整链路**：因业务强依赖会话附件与 Skill（尤其是 `ego-browser` 报税流程），保留 `src/dsh.rs`、`static/dsh.js`、`/api/dsh/*` 与 `static/assistant.js` 的 DSH 接入；同时升级 `desktop/main.js` 支持 `LEDGER_WITH_DSH=auto`（有本机或包内 `dsh-runtime` 自动启用完整 Runtime，缺失时优雅降级 `standalone`）及隔离 `DSH_HOME` / `AI_LEDGER_SKILLS_DIR`。
   - 跨设备部署方案（含 `dsh-runtime/`、`skills/` 随附与 `ego-lite` 独立安装引导）见 [docs/20-独立桌面App跨设备部署方案.md](20-独立桌面App跨设备部署方案.md)。
7. **文档对齐**：勾选 `docs/18` 中遗漏的 `P4-2`、`P4-3`、`P4-4`。

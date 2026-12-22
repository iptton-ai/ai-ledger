# AI 账房（AI Ledger）· Rust 后端

> 对象：深圳市研翎科技有限公司（一人公司 / 增值税小规模纳税人 / 深圳）  
> 日期：2026-12-18 · 版本：v1.1（V1 + V1.1 后续开发）  
> 依据：《AI-Native 小企业记账系统-实现计划》《AI 对话设计规范》与 Stitch 12 屏设计稿  
> 关键变更：**后台 Rust（axum + rusqlite + SQLite WAL）**；**税务场景专项 Prompt + 确定性护栏**；**2026-12-21 新手体验整改**（P0 数字/状态、P1 易用性、悬浮助手 v1，见 docs/13、docs/14）。

```
一句话 + 数据源  →  AI 调工具（查重/查政策/算税）  →  提案卡  →  你确认  →  确定性引擎过账  →  三表/税务/月结
```

## 快速开始

```bash
cd ai-ledger
CARGO_HOME="$PWD/.cargo-home" cargo run --release
# → http://127.0.0.1:8790
```

- **模型配置在「设置 → 模型配置」里**：选国内大模型预设（DeepSeek / 通义千问 / 智谱 GLM / Kimi / 豆包 / 腾讯混元 / 百度文心 / MiniMax / 硅基流动 / 讯飞星火 / 零一万物 / 自定义），填 API Key → 测试连接 → 保存并启用。立即生效、重启后仍在（存 SQLite `app_settings`，接口只回显后 4 位，key 不写审计日志）。
- 未配置模型时用离线规则引擎（同一套工具/提案/护栏，数字仍来自确定性引擎）；也可用环境变量 `AI_LEDGER_LLM_BASE_URL` / `AI_LEDGER_LLM_API_KEY` / `AI_LEDGER_LLM_MODEL`，设置页保存的配置优先于环境变量。
- 评测：`GET /api/eval` 是 100 条离线规则 + 确定性引擎回归；`POST /api/eval/llm` 只重跑需要模型判断的 21 条（9 条意图分类 + 12 条费用科目分类），设置页有「用模型跑 21 条分类评测」按钮（需先配置模型）。

首次启动自动 seed：66 个《小企业会计准则》科目 + 30 个二级明细、12 条政策、95 张迁移凭证、义务日历、1 张演示数电票、1 个待确认提案（华为云 ¥100）。重置演示：停服后删除 `data/ai-ledger.db*` 再启动。**2026-12-18 已清掉 E2E 测试遗留和演示票，当前正式账套只保留 95 张迁移凭证**（删库重置会重新 seed 出演示票/提案，仅供演示与测试）。

## DSH 插件 / 桌面独立版（2026-12-22）

- **DSH 插件 `dsh-ai-ledger`**（`dsh-bundle/`）：Host 28 个 `ai_ledger_*` 工具（只读 + 非过账写，无 confirm）+ `/ai-ledger/start|health`；Client `main` 槽全高 iframe（`?shell=dsh`）+ 侧栏「账房」；`apply` 后自动拉起/复用内核（二进制解析：config > env > 包内 `bin/` > repo `target/release|debug`）；`scripts/package-dsh-plugin.mjs` 可打可分发包。装进 `desktop` profile 后打开 DSH 即可用。
- **独立桌面版**（`desktop/`）：默认 **standalone**（不依赖 DSH，内置 AI 对话），自带内核与 `static/`；`LEDGER_WITH_DSH=1` 回旧 DSH 路径；`CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --dir` 产出未签名 `.app`（签名/公证留待发版）。
- **壳模式**：`AI_LEDGER_SHELL=dsh|standalone`（默认 standalone）或 URL `?shell=` 覆盖；`dsh` 模式隐藏「问 AI」导航、对话交给 DSH 会话。
- **P3 新增能力**：代账对账（税种级）、跨境结算（CSV/JSON 导入 + 入账建议）、回执库（编辑/删除/附件上传预览，`document_blobs`）、义务「怎么做」指引、自动化 flow UI；迁移脚本 `scripts/import_opc_tax_state.mjs`。
- 计划与验收：[docs/18](docs/18-DSH插件化-P0-P4实施计划.md)、[docs/19](docs/19-DSH插件化-P0-P4验收报告.md)；桥接修订 [docs/11 §8](docs/11-账房App-桥接协议.md)。

## 已实现

| 模块 | 内容 |
|---|---|
| 账本内核 | 整数分、借贷平衡、66 科目、过账/冲销、期间锁定/重开、凭证号连续、试算平衡、利润表/资产负债表/现金流量表/明细账、哈希链审计、**年末结转（3103→3104）** |
| 税引擎 | 小规模增值税（30 万临界/专票/未开票/红冲）、附加税、企税（小型微利 5%）、累计预扣个税、深圳 2026 社保、印花税、义务日历 |
| 政策库 | 12 条带生效日期/地区/身份/官方链接/条款原文；无匹配即报错，不套旧值 |
| AI Agent | 9 个白名单工具、提案状态机、改一句（保留版本）、对话工作记录、离线规则引擎 + LLM function calling；**对话体验**：思考计时+停止、Markdown 渲染、编辑重发/分叉/重新生成/复制、重命名/删除、Enter 发送 Shift+Enter 换行、刷新后恢复进行中状态（见 docs/07）；**对话页 2.0**：全高三区布局+输入框置底、空会话 6 张预设问题卡、日期分隔、提问导航、回到底部、草稿按会话保存、自定义期间下拉与浮层菜单、会话按日期分组（见 docs/08） |
| 税务护栏 | 7 类 guard + 数字出处校验 |
| **DSH 操作员** | 账房 App 里对话页由 DSH 操作员接管：网站自己实现 DSH 服务契约（`static/dsh.js`：会话 / 流式转录 / 工具卡 / 审批 / 提问 / 语音），经账房服务同源网关（`src/dsh.rs` → `/api/dsh/connect|rpc|mux`）直达 DSH；不 iframe、不加载 DSH 前端；语音输入走 DSH speech Remote（页面录音→16kHz WAV→`speech/transcribe`，识别服务跟随 DSH 配置：DeepSeek 云端 / 本地 SenseVoice）。见 docs/11 |
| **发票接入** | 数电票 **XML / OFD / PDF / JSON** 解析、SHA-256 归档去重、发票→采购/销售提案、人工查验任务与结果记录、忽略 |
| **银行对账** | CSV / JSON / XLSX 导入（UTF-8/GBK）、自动匹配（±7 天 + 金额方向 + 关键词打分）、手工匹配/取消/忽略、未达账项与余额调节表 |
| **申报包 / 回执** | 按义务生成申报包（数据+步骤+清单）、提交状态、回执归档（文件 SHA-256）、ego-browser flow 注册表 |
| **固定资产 / 待摊 / 研发** | 资产卡片、直线法折旧计划与月度折旧提案、待摊费用摊销、研发支出辅助账 |
| **工资** | 工资表导入（CSV/JSON/GBK）、三张提案同组、**一键确认整组** |
| **备份 / 导出** | zip 备份（VACUUM INTO 一致性快照 + manifest）、恢复校验与 pre-restore 备份、JSON / CSV zip / **Beancount** 导出 |
| **预算 / 情景模拟** | 月度科目预算 vs 实际；假设情景测算利润与增值税（只算不写账）；**报销单**生成提案 |
| **AI 评测** | `eval/cases_100.json` 100 条（8 类分布同附录 C）+ `GET /api/eval`，实测 **100/100、数字错误 0** |
| 前端 | 今天 / 收件箱 / 账本 / **银行** / 报表 / 税务 / **资产** / **工资** / 月结 / 对话 / 设置；Stitch 暖纸+墨字+玉绿；**新手体验整改**：空账期/数据截至日/税额分项/全量逾期/月结三态/手机导航/拖拽、术语与为什么抽屉、账本搜索、工资模板预览、设置高级折叠、悬浮「问账房」助手（docs/13、docs/14） |
| 迁移 | opc-tax state.json 95 张凭证 → 新账本，旧 23 科目→66 科目映射，与代账三表差异 0；历史 1002 归入 1002.01（银行对账用） |
| 测试 | **91 项 cargo test** + Playwright 全链路 E2E（V1.0 12 步 + V1.1 9 步，0 console error） |

## 目录

| 路径 | 说明 |
|---|---|
| [docs/01-策划方案-Rust版-2026-12-18.md](docs/01-策划方案-Rust版-2026-12-18.md) | 策划：Rust 取舍、架构、范围、里程碑、风险 |
| [docs/02-AI税务Agent-Prompt规范.md](docs/02-AI税务Agent-Prompt规范.md) | **税务 Prompt 规范**：15 类高发错误 → 规则编号、六层防线、工具契约、政策库、评测、变更流程 |
| [docs/03-架构与API.md](docs/03-架构与API.md) | 模块、表结构、不变量、REST API、环境变量、前端路由 |
| [docs/04-验收与测试报告.md](docs/04-验收与测试报告.md) | 测试结果、对账基线、税务 golden、E2E、资源占用、限制 |
| [docs/05-运行与部署.md](docs/05-运行与部署.md) | 本机/小服务器部署、systemd、备份恢复、升级注意 |
| [docs/06-V1.1-后续开发交付报告.md](docs/06-V1.1-后续开发交付报告.md) | **V1.1 交付报告：新增能力、验证结果、决策点、已知限制** |
| [docs/07-对话体验全面分析.md](docs/07-对话体验全面分析.md) | **对话体验体检与实施：状态/停止/Markdown/编辑重发/分叉/重新生成/会话管理** |
| [docs/08-对话页美化与易用性重构.md](docs/08-对话页美化与易用性重构.md) | **对话页美化与易用性重构：全高布局/输入框置底/空态预设/长对话提问导航/自定义下拉** |
| [docs/11-账房App-桥接协议.md](docs/11-账房App-桥接协议.md) | **账房 App × DSH：同源网关 + 网站直实现 DSH 服务契约**（线协议逐字段调研在 docs/research/） |
| [docs/12-新手视角界面体验审查-2026-12-21.md](docs/12-新手视角界面体验审查-2026-12-21.md) | **新手视角界面体验审查：P0 数字/状态误导、AI 问答实测、悬浮 AI 助手方案**（证据图在 docs/screenshots/ux-review-20261221/） |
| [docs/13-新手体验整改-接口契约与实施计划.md](docs/13-新手体验整改-接口契约与实施计划.md) | **整改契约**：dashboard/tax/obligations/checklist 新字段、任务表、文件所有权、验收门禁 |
| [docs/15-新手体验整改-验收报告.md](docs/15-新手体验整改-验收报告.md) | **整改交付报告**：P0 8/8、P1 16/16、悬浮助手 v1；隔离 20/20 与真实 8790 只读复验；遗留项 |
| [docs/16-代码审查与防腐化指引.md](docs/16-代码审查与防腐化指引.md) | **审查与防腐化指引**：高风险隐患修复、弱模型原子工单规范、一键门禁 `scripts/check.sh` 与结构演进路线 |
| [docs/screenshots/](docs/screenshots/) | V1.0 真实运行截图（1440 宽）；`v11/` 为 V1.1 新页面截图 |
| `src/` | Rust 后端（invoice/bank/taxpacket/assets/payroll/backup/plan/eval 为 V1.1 新增） |
| `data/` | 科目/政策/迁移种子（accounts_66.json、subaccounts.json、policies.json、seed_vouchers.json…） |
| `eval/` | 100 条 AI 评测用例（`cases_100.json`，由 `scripts/gen_eval_cases.py` 生成） |
| `static/` | 原生 SPA（无构建链、无 CDN） |
| `tests/` | 91 项测试（原 37 项 + V1.1 51 项 + 模型配置 3 项） |
| `scripts/` | build_seed.mjs、gen_eval_cases.py、e2e*.py、parse_bank.py、backup.sh / restore.sh；DSH 接入回归：test_dsh_client.test.mjs（转录模型 / mux）、e2e_dsh.mjs（真实 DSH 走线）、e2e_dsh_ui.py（对话页假帧回归） |
| `src/dsh.rs` | DSH 同源网关：换 API Cookie、转发一元 RPC、透传 remote.mux WebSocket |
| `static/dsh.js` | 网站 DSH 客户端：mux、会话存储、转录模型、对话页、审批 / 提问应答 |
| `desktop/`、`dsh-bundle/` | Electron 桌面版（默认 standalone：自带内核 + 内置 AI；`LEDGER_WITH_DSH=1` 回旧 DSH 壳）；DSH 插件（Host 28 工具 + Client main 槽页面 + 侧栏「账房」） |

## 核心数字（与代账一致，差异 0）

- 试算平衡借方合计 **362,306.79**；资产 **75,574.80**；负债 **9,490.84**；所有者权益 **66,083.96**；本年累计净利润 **−55,285.65**；2026-11 当月净利润 **−3,669.90**。
- 2026-12 工资 5,000 例：个人社保 **586.22**、单位 **1,425.83**、个税 **0**、实发 **4,413.78**。
- 季度 VAT 31 万（普票）：VAT 3,100 + 城建 108.50 + 附加 186 = **3,394.50**（全额 1%，不是只对超出部分）。
- release 二进制 **≈9.5 MB**（v1.1 新增 zip/quick-xml 等解析依赖）。

## 测试

```bash
CARGO_HOME="$PWD/.cargo-home" cargo test     # 默认在 bank_tests 停；--no-fail-fast 看全量（4 个既有基线失败见 AGENTS.md）
python3 scripts/e2e_v11.py                   # 服务运行中 + playwright（V1.1 新能力全链路，已适配工资预览确认/设置高级折叠）
python3 scripts/e2e_full.py                  # V1.0 全链路（需较干净的演示账套）
bash scripts/run_ux_qa.sh                    # 新手体验整改验收：隔离 DB 副本 + 8791，A1–A6 + U1–U14（20 项）
python3 scripts/e2e_ux_audit.py --base-url http://127.0.0.1:8790 --read-only   # 真实账套只读复验（不写库）
curl -s http://127.0.0.1:8790/api/eval        # 100 条评测结果
```

## 备份 / 恢复 / 导出

```bash
scripts/backup.sh                             # POST /api/backup → data/backups/ai-ledger-backup-*.zip
scripts/restore.sh ai-ledger-backup-xxxx.zip  # POST /api/restore（校验 sha256/完整性/审计链，先自动 pre-restore 备份）
curl -s "http://127.0.0.1:8790/api/export?format=beancount" -o ledger.bean
curl -s "http://127.0.0.1:8790/api/export?format=csv" -o ledger-csv.zip
```

## 明确未做（V1.1 之后，见 docs/06 §4 决策）

多公司/多账套、多用户/权限（老板/会计/出纳）、电子税务局自动开票、银行回单/合同 OCR、库存；
联网查验/申报/开票仍走「生成任务/申报包 → 人工 handoff → 记录结果/回执」而不自动提交。

> 免责声明：本系统是记账/税务辅助工具，不替代会计责任与主管税务机关口径；正式申报前请核对电子税务局与 12366。

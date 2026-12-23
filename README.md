# AI 账房（AI Ledger）

> 对象：深圳市研翎科技有限公司（一人公司 / 增值税小规模纳税人 / 深圳）  
> 日期：2026-12-18 · 版本：v1.1（V1 + V1.1 后续开发）  
> 依据：《AI-Native 小企业记账系统-实现计划》《AI 对话设计规范》与 Stitch 12 屏设计稿  
> 关键变更：**后台 Rust（axum + rusqlite + SQLite WAL）**；**税务场景专项 Prompt + 确定性护栏**；**2026-12-21 新手体验整改**（P0 数字/状态、P1 易用性、悬浮助手 v1，见 docs/13、docs/14）。

```
一句话 + 数据源  →  AI 调工具（查重/查政策/算税）  →  提案卡  →  你确认  →  确定性引擎过账  →  三表/税务/月结
```

## 新电脑部署（给接手部署的 agent）

**先定入口与数据目录，再启动。** 这是源码仓库，不含可跨平台复制的运行时包、个人账套或模型密钥。新设备从空白账套开始；不要把源机的 `data/`、`var/`、数据库或浏览器登录态复制到公开仓库。

| 需要的能力 | 使用入口 | 不包含 / 需自备 |
|---|---|---|
| 本机浏览器记账、离线 AI 规则、普通模型对话 | `cargo build --release` 后运行 `target/release/ai-ledger` | Rust 工具链、Cargo 联网下载依赖；模型可选 |
| 独立桌面窗口 | `desktop/` 的 Electron 应用 | Node/npm、Electron 依赖；先构建内核，再按桌面入口启动 |
| DSH 宿主内打开账房并让 agent 调工具 | `dsh-bundle/` 插件 + 同一份内核二进制 | 对应平台/架构的已安装 DSH；源码仓不提供便携 DSH Runtime |

### 1. 准备源码和构建依赖

```bash
gh repo clone iptton-ai/ai-ledger
cd ai-ledger
# 需要 Rust stable / Cargo；下面从 crates.io 取依赖，不用源机私有 Cargo 缓存。
cargo build --release
```

- 内核由 Rust 编译，含 SQLite 等本地依赖；换系统或 CPU 架构要重新编译。`target/` 和 `.cargo-home/` 均不入库，现有发布只提供源码。
- 浏览器版无需 npm install 或前端构建；DSH 插件运行时要求 Node ≥ 22，`dsh-bundle` 当前没有额外的 npm 生产依赖，仍须安装并配置 DSH 宿主。桌面版安装后再次修改源码，需重新构建内核；前端由 `static/` 直接读取。
- 桌面端单独安装：`cd desktop && npm ci && npm start`。普通终端中运行；它会清掉从宿主继承的 `ELECTRON_RUN_AS_NODE` 再开 Electron。首次安装可能需要能访问 Electron 二进制下载源；macOS 首次启动可能弹出麦克风授权。
- 可选的浏览器检查依赖 Playwright 及对应浏览器，运行测试脚本还需 `python3`。验收在隔离数据副本上执行，见下文；不建议在新设备上直接对正式账套跑写操作 E2E。

### 2. 启动并验证（以 macOS / Linux 的 bash 为例）

浏览器/后端优先尝试离线模式。下面是独立的数据目录；不要沿用父 shell 的 `AI_LEDGER_DB` 指向旧设备。

```bash
DATA_DIR="$(mktemp -d)"
(
  unset AI_LEDGER_DB AI_LEDGER_LLM_API_KEY AI_LEDGER_LLM_BASE_URL AI_LEDGER_LLM_MODEL
  export AI_LEDGER_HOME="$PWD" AI_LEDGER_DATA_DIR="$DATA_DIR" AI_LEDGER_STATIC_DIR="$PWD/static"
  export AI_LEDGER_PORT=8790 AI_LEDGER_SHELL=standalone
  ./target/release/ai-ledger
)
```

另开终端：`curl -fsS http://127.0.0.1:8790/api/health`。预期 `ok: true`、`service: "ai-ledger"`、`shell: "standalone"`、`ai_mode: "offline"`；打开 `http://127.0.0.1:8790`。首次初始化应在**空目录**完成，会创建本机 `ai-ledger.db`、`agency.db` 和子账套目录。需要模型时，在「设置 → 模型配置」使用新设备自己的 Key；也可以给该进程设 `AI_LEDGER_LLM_BASE_URL`、`AI_LEDGER_LLM_API_KEY`、`AI_LEDGER_LLM_MODEL`。

**权限与网络边界**：内核当前只监听 `127.0.0.1`，没有内置账号登录；不要直接改绑 `0.0.0.0` 或做路由器端口转发。同一台新电脑用浏览器即可，无需把 8790 暴露给公网。远程访问须由你另行配置 TLS 和认证反向代理。模型 API Key 存于本地 SQLite 的配置表，接口只回显后 4 位，**不是磁盘加密**；不要上传账套 DB、备份、日志或环境变量文件，已在别处保存的 Key 要独立轮换。

### 3. 桌面版：用独立数据目录，不要把 DSH 模式当必选项

1. 确认 `target/release/ai-ledger` 已构建，且在仓库根执行 `cd desktop && npm ci`。默认是 `standalone`；若明确不启用 DSH，设 `LEDGER_WITH_DSH=0`。
2. 源码运行时先设置 `LEDGER_DATA_DIR`（或者 `AI_LEDGER_DATA_DIR`）到一个新的空目录；如果进程继承 `AI_LEDGER_DB`，手动 `unset AI_LEDGER_DB`。打包态未覆盖数据路径时会用应用自己的 `userData/data`，macOS 下为 `~/Library/Application Support/AI 账房/data`；这不等于源码模式，源码默认是仓库的 `data/`。未随包携带 DSH Runtime 时，默认自动降级 standalone，使用内置的离线/模型对话。
3. 再运行 `npm start`。要同时避开已有实例，先看端口是否空闲；独立演示请同时设置 `LEDGER_PORT`（DSH 端口，默认 41790）和 `LEDGER_SERVER_URL=http://127.0.0.1:<空闲端口>`（内核端口，默认 8790），前者要与 `LEDGER_SERVER_URL` 的端口不同。
4. 若 Windows 使用，`desktop/main.js` 默认二进制名、POSIX 日志路径与原生构建未在这个仓库验证；Windows 需重新构建内核并设置 `LEDGER_SERVER_BIN`、`LEDGER_LOG_FILE`、`LEDGER_STATIC_DIR`、`LEDGER_DATA_DIR`，不要直接复用 macOS 二进制。其他路径见 [desktop/README.md](desktop/README.md)。

**要 DSH 的完整 Agent 能力时**：新设备独立安装 DSH 并确认其 `--profile ledger` 可用，再在宿主中安装 `dsh-bundle/`；Linux/macOS 的 `dsh plugin --profile ledger add link:"$PWD/dsh-bundle"` 是开发链接安装方式，路径必须是新设备上的仓库路径。也可在 DSH 的 Plugins 页面添加。默认会探测/复用 `http://127.0.0.1:8790` 的内核；没运行就尝试拉起，二进制查找顺序为 config → `AI_LEDGER_SERVER_BIN` → 包内平台二进制 → 源码的 release/debug 构建。**源码模式默认连接仓库 `data/`，插件独立安装默认落 `~/.dsh/storages/ai-ledger/data`，都不是桌面独立隔离目录。** 要统一隔离，把插件配置的 `baseUrl`、`dataDir`、`serverDir`、`staticDir` 指向本设备对应位置，并确认 `AI_LEDGER_DB` 不指向旧账本。

当前插件是 DSH 侧的 Host 工具 + Client iframe，不是另一种打包好的账房服务端；DSH 的版本兼容性和浏览器技能（如 `ego-browser`）由宿主及你安装的 Skill 提供，不在账房二进制内。首次启用先看 `/ai-ledger/health`（DSH 路由）的 `compatible`、`managed`、`lastStartError`，排障时勿打印带 token 的入口 URL。细节见 [dsh-bundle/README.md](dsh-bundle/README.md) 与 [docs/11](docs/11-账房App-桥接协议.md)。

**不要假定源码仓库就是可分发安装包**：`desktop/package.json` 只打包当前平台的二进制、静态资源；[docs/20](docs/20-独立桌面App跨设备部署方案.md) 中的 `dsh-runtime/`、`skills/`、`ego lite` 和签名/公证仍是发布时的额外事项，不能通过 npm 命令自动获得。macOS 当前产物未签名、未公证，开发自用启动需自行核对产物；不要把开发者环境变量、个人账本或密钥带进 `.app`。

### 4. 新电脑上线前的安全验收

1. `curl` 检查 `/api/health` 的版本、模式、公司数；打开「今天」「账本」「报表」确认是空白新账，而不是旧公司账本。先备份，再做任何业务写入。
2. 在设置里填入本设备的模型凭据、测试连接。是否启用模型不影响税务结论的适用性；仍按实际地区、纳税人身份和当期政策核对。
3. 若要对真实数据升级或迁移，先停旧实例、备份旧库和附件；不要同时开两个服务指向同一个 SQLite 文件。仅 `git pull` 或重新打包不迁移私有账套；迁移数据库与备份文件不要放进 Git。
4. 后续排查、单测和 E2E 用临时数据目录 + 非 8790 端口；备份/导出入口与日常运行见 [docs/05](docs/05-运行与部署.md)。

## 源开发机的原始开发笔记


```bash
cd ai-ledger
CARGO_HOME="$PWD/.cargo-home" cargo run --release
# → http://127.0.0.1:8790
```

- **模型配置在「设置 → 模型配置」里**：选国内大模型预设（DeepSeek / 通义千问 / 智谱 GLM / Kimi / 豆包 / 腾讯混元 / 百度文心 / MiniMax / 硅基流动 / 讯飞星火 / 零一万物 / 自定义），填 API Key → 测试连接 → 保存并启用。立即生效、重启后仍在（存本地 SQLite 配置，接口只回显后 4 位，key 不写审计日志）。
- 未配置模型时用离线规则引擎（同一套工具/提案/护栏，数字仍来自确定性引擎）；也可用环境变量 `AI_LEDGER_LLM_BASE_URL` / `AI_LEDGER_LLM_API_KEY` / `AI_LEDGER_LLM_MODEL`，设置页保存的配置优先于环境变量。
- 评测：`GET /api/eval` 是 100 条离线规则 + 确定性引擎回归；`POST /api/eval/llm` 只重跑需要模型判断的 21 条（9 条意图分类 + 12 条费用科目分类），设置页有「用模型跑 21 条分类评测」按钮（需先配置模型）。

首次启动自动 seed：66 个《小企业会计准则》科目 + 30 个二级明细、12 条政策、95 张迁移凭证、义务日历、1 张演示数电票、1 个待确认提案（华为云 ¥100）。重置演示：停服后删除 `data/ai-ledger.db*` 再启动。**2026-12-18 已清掉 E2E 测试遗留和演示票，当前正式账套只保留 95 张迁移凭证**（删库重置会重新 seed 出演示票/提案，仅供演示与测试）。

## DSH 插件 / 桌面独立版（2026-12-22）

- **DSH 插件 `dsh-ai-ledger`**（`dsh-bundle/`）：Host 28 个 `ai_ledger_*` 工具（只读 + 非过账写，无 confirm）+ `/ai-ledger/start|health`；Client `main` 槽全高 iframe（`?shell=dsh`）+ 侧栏「账房」；`apply` 后自动拉起/复用内核（二进制解析：config > env > 包内 `bin/` > repo `target/release|debug`）；`scripts/package-dsh-plugin.mjs` 可打可分发包。装进 `desktop` profile 后打开 DSH 即可用。
- **独立桌面版**（`desktop/`）：默认为 **standalone**（不依赖 DSH，内置 AI 对话），以当前平台的内核与 `static/` 提供页面；`LEDGER_WITH_DSH=1` 回旧 DSH 路径；`CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --dir` 产出未签名 `.app`（签名/公证留待发版）。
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

## 测试与维护状态

```bash
./scripts/check.sh                           # 前端语法、JS 单测、桌面/插件单测和 Rust 测试
python3 scripts/e2e_v11.py                   # 服务运行中 + playwright（V1.1 新能力全链路，已适配工资预览确认/设置高级折叠）
python3 scripts/e2e_full.py                  # V1.0 全链路（需较干净的演示账套，脚本默认使用源机路径）
bash scripts/run_ux_qa.sh                    # 新手体验整改验收：隔离 DB 副本 + 8791，A1–A6 + U1–U14（20 项）
python3 scripts/e2e_ux_audit.py --base-url http://127.0.0.1:8790 --read-only   # 真实账套只读复验（不写库）
curl -s http://127.0.0.1:8790/api/eval        # 离线规则及确定性引擎的回归结果（不是在线模型评测）
```

> 历史文档中的「37/91/156 项测试」「100% 通过」和绝对金额都是当时的开发记录，不能当作新设备的数据或当前门禁结果。以当次命令输出为准。

> 以下是早期 V1.0/V1.1 的术语与验收记录，架构部分以代码和 [docs/03](docs/03-架构与API.md)、[docs/11](docs/11-账房App-桥接协议.md) 为准。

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

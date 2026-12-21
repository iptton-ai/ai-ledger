# 架构与 API · AI 账房 v1.0（Rust）

## 1. 目录结构

```
ai-ledger/
├── Cargo.toml / Cargo.lock
├── src/
│   ├── main.rs        启动（端口、目录、env）
│   ├── lib.rs         AppState（Arc<Mutex<Connection>> + 配置）
│   ├── api.rs         axum 路由 + ApiError（code/message）
│   ├── db.rs          schema、WAL、审计哈希链
│   ├── models.rs      数据结构（Account / Voucher / Statement / Policy / Obligation）
│   ├── ledger.rs      凭证、冲销、期间、试算平衡、三表、明细账
│   ├── tax.rs         增值税 / 附加 / 企税 / 个税 / 社保 / 印花税 / 义务日历
│   ├── policy.rs      政策选择（日期+身份+地区）、检索
│   ├── proposal.rs    提案状态机、guard、confirm、revise、reject
│   ├── prompt.rs      税务 System Prompt（唯一真源）+ hash + 上下文
│   ├── ai.rs          工具白名单、工具执行、离线规则引擎、LLM 工具环、数字校验
│   ├── service.rs     首页 / 税务摘要 / 月结清单
│   └── seed.rs        首次启动种子
├── data/
│   ├── accounts_66.json        66 标准科目（来自官方 CSV）
│   ├── subaccounts.json        22 个二级明细
│   ├── policies.json           12 条政策
│   ├── seed_vouchers.json      95 张迁移凭证（分）
│   ├── seed_company.json / seed_payroll.json / seed_legacy_statuses.json
│   ├── migration_report.json   迁移报告（旧→新编码映射、64 行受影响）
│   └── ai-ledger.db            SQLite（首次启动生成；.gitignore）
├── static/            index.html / styles.css / app.js / dsh.js / assistant.js / glossary.js / styles-assistant.css / styles-chat.css（原生 SPA）
├── tests/             ledger_tests / tax_tests / ai_eval / llm_loop_test
├── scripts/           build_seed.mjs（数据迁移）、shot*.py / e2e*.py（Playwright）
└── docs/              策划、Prompt 规范、架构、验收、部署、screenshots/
```

## 2. 数据表（SQLite，`src/db.rs::SCHEMA`）

| 表 | 说明 |
|---|---|
| `companies` | 单行（id=1）：名称、税号、身份、准则、地区、社保单位号、会计年度 |
| `accounts` | 88 行（66 标准 + 22 明细）：code PK、name、official_name、category、kind、normal_balance、is_standard、is_active、parent_code、report_line、aux_required、note |
| `periods` | period PK、status(open/closed)、closed_at/by、reopened_at、reopen_reason |
| `vouchers` | id、no、seq、period、date、summary、status(posted/reversed)、source、proposal_id、reversal_of、reversed_by、evidence_json、created_at、posted_at；UNIQUE(period, seq)、UNIQUE(period, no) |
| `voucher_lines` | voucher_id、line_no、account_code、debit_cents、credit_cents、memo、aux_json；CHECK：金额 ≥0、有且只有一边 >0 |
| `events` | id、at、actor、action、entity、entity_id、detail_json、prev_hash、hash（append-only 哈希链） |
| `proposals` | id、kind、status、title、payload_json、evidence_json、confidence、source、explanation、policy_refs_json、guard_json、version、conversation_id、created_at/updated_at、decided_at/by、voucher_id、voucher_ids_json |
| `proposal_versions` | 每次修改保留旧 payload |
| `policies` | 12 条：id、topic、title、doc_no、url、effective_from/to、region、taxpayer_type、article、summary、last_checked_at |
| `documents` | 电子凭证归档（sha256、filename、mime、kind、size、meta）——V1.1 上传界面 |
| `invoices` | invoice_no UNIQUE、type、date、seller/buyer(+tax_no)、amount/tax/total_cents、verify_status、status(parsed/posted/ignored)、voucher_id、proposal_id、raw_json |
| `tax_obligations` | id、code、kind、title、detail、period、due_at、system、evidence、priority、status(pending/doing/done/skipped)、note |
| `conversations` / `messages` / `tool_calls` / `ai_runs` | 对话、消息（meta 含 tool_call_ids / proposal_ids / warnings）、工具调用（args/result/耗时）、运行记录（model/prompt_hash/mode/tokens/latency） |

## 3. 不变量（服务层 + SQL 约束）

1. 借贷相等；每行有且只有一边 > 0；整数分；
2. 科目必须存在且启用；标准科目 code 不可改；二级 `父码.两位`；
3. 已过账不可 UPDATE/DELETE；冲销 = 新凭证（借贷互换，reversal_of 指向原凭证）；原凭证 status=reversed；
4. 已结账期间禁止过账/冲销；重开必须填写原因并写事件；
5. 期间内凭证号连续（seq = max+1；UNIQUE(period,seq)）；
6. 过账必须有 evidence 或 no_invoice_reason；
7. 试算平衡；资产负债表 `资产 = 负债 + 权益（含本年利润）`；
8. 税：无适用政策即报错（不套旧值）；
9. 审计链 `hash = sha256(prev_hash | at | actor | action | entity | entity_id | detail_json)`，`verify_event_chain` 可校验；
10. 所有写操作经 proposal_create → confirm → post_voucher；AI 无直接写工具。

## 4. REST API

错误统一：`HTTP 4xx/5xx + {"error": "...", "code": "..."}`（code：`invalid_entry / guard_blocked / period_closed / duplicate_invoice / proposal_not_ready / proposal_not_found / ...`）。

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/health` | 版本、凭证数、ai_mode、model、prompt_version、prompt_hash |
| GET | `/api/bootstrap?period=` | company、period、periods、accounts、ai 信息、today |
| GET | `/api/dashboard?period=` | 现金、本月/上月利润、本年累计、税、待办提案、最近凭证、briefing、试算是否平衡 |
| GET | `/api/accounts` | 88 科目 |
| GET | `/api/vouchers?period=&limit=` | 凭证列表（含 lines）；period 省略 = 全部期间 |
| GET | `/api/vouchers/{id}` | 凭证 + 审计事件 + 来源提案 |
| POST | `/api/vouchers/{id}/reverse` `{reason, date?}` | 冲销 → 新凭证；发票恢复 parsed |
| GET | `/api/statements?period=` | 利润表、资产负债表、现金流量表、试算平衡、本年累计、上月利润表 |
| GET | `/api/account-ledger?code=&period=` | 科目明细账（期初、逐笔余额） |
| GET | `/api/tax/summary?period=&special_cents=&unissued_cents=` | 季度税估算、企税、印花税、义务、政策、notes |
| GET | `/api/close/checklist?period=` | 7 项月结检查 + can_close |
| POST | `/api/close` `{period}` | 结账（有 pending 提案/不平衡则 409） |
| POST | `/api/reopen` `{period, reason}` | 重开（必填原因） |
| GET | `/api/proposals?status=` | 提案列表（含 payload/guards/impact/voucher_no） |
| GET | `/api/proposals/{id}` | 单个提案 |
| POST | `/api/proposals/{id}/confirm` | 确认 → 过账（重跑 guard） |
| POST | `/api/proposals/{id}/reject` `{reason}` | 拒绝 |
| POST | `/api/proposals/{id}/revise` `{text}` 或 `{patch}` | 改一句（新版本） |
| GET | `/api/invoices` | 发票列表 |
| GET | `/api/policies?q=` | 政策列表/搜索 |
| GET | `/api/obligations?period=` | 义务日历（当期/季度/上月/年度） |
| POST | `/api/obligations/{id}` `{status, note}` | 标记 pending/doing/done/skipped |
| GET/POST | `/api/conversations` | 对话列表（`active` 是否在生成、过滤 archived）/ 新建空会话 `{title, period}` |
| GET | `/api/conversations/{id}` | 对话详情：messages + tool_calls + proposals + `active` |
| POST | `/api/chat` `{conversation_id?, message, period?}` | AI 对话（离线/LLM）。独立 task 执行：浏览器断开也会跑完落库 |
| POST | `/api/conversations/{id}/stop` | 置取消标记，中断在途模型请求；落「已停止生成。」 |
| POST | `/api/conversations/{id}/branch` `{through?}` | 分叉：复制到 through 消息（含）为新会话；复制 tool_calls，不复制待确认提案 |
| POST | `/api/conversations/{id}/rename` `{title}` / `/archive` | 重命名 / 删除（archived=1，软删） |
| GET | `/api/events?limit=` | 审计事件 + chain_ok |
| GET | `/api/audit/verify` | 哈希链校验 |

示例（提案确认）：

```bash
curl -s -X POST http://127.0.0.1:8790/api/chat -H 'Content-Type: application/json' \
  -d '{"message":"华为云 12 月发票，帮我记一下","period":"2026-12"}'
# → { conversation_id, reply, proposals:[{id,status:"ready",payload:{lines,...},...}], tool_calls }
curl -s -X POST http://127.0.0.1:8790/api/proposals/<id>/confirm -d '{}' -H 'Content-Type: application/json'
# → { ok:true, voucher:{ no:"记-2026-12-001", ... }, proposal:{ status:"posted", voucher_no } }
```

## 5. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `AI_LEDGER_PORT` | `8790` | 监听端口（固定 127.0.0.1） |
| `AI_LEDGER_HOME` | 当前目录 | 基准目录（data/static 的默认父目录） |
| `AI_LEDGER_DATA_DIR` | `$HOME/data` | 数据目录（种子 JSON、DB） |
| `AI_LEDGER_STATIC_DIR` | `$HOME/static` | 前端目录 |
| `AI_LEDGER_DB` | `$DATA_DIR/ai-ledger.db` | SQLite 文件 |
| `AI_LEDGER_LLM_BASE_URL` | — | OpenAI 兼容 base（如 https://api.deepseek.com/v1）；设置页保存的配置优先 |
| `AI_LEDGER_LLM_API_KEY` | — | 模型 key（环境变量方式仅内存；设置页保存会写入本机 SQLite `app_settings`，接口只回显后 4 位） |
| `AI_LEDGER_LLM_MODEL` | —（未配置为空，不再默认显示 deepseek-chat） | 模型名 |

## 6. 前端

- 单页 `static/index.html` + `styles.css` + `app.js`（无构建链、无外部依赖、无 CDN）；对话页由 `dsh.js` + `styles-chat.css` 接管；悬浮助手「问账房」与术语词典见 `assistant.js` + `glossary.js` + `styles-assistant.css`（详见 §8）；
- hash 路由：`#/today #/inbox #/ledger #/ledger/all #/reports #/tax #/close #/chat #/chat/{id} #/settings`；
- 设计令牌：暖纸 `#faf8f3`、墨 `#1c1d1a`、玉绿 `#256b51`、线 `#e2ddd1`；
- 所有金额展示 `fmt(cents)` → `¥1,234.56` / `-¥1,234.56`（tabular-nums）；
- 全局事件委托（`data-act`）：quick / open-proposal / confirm / revise / reject / why / open-voucher / reverse-voucher / obligation / tax-recalc / close-period / reopen-period 等。

## 7. V1.1 新增（2026-12-18）

### 7.1 新模块

| 模块 | 文件 | 说明 |
|---|---|---|
| 发票接入 | `src/invoice.rs` | XML/OFD/PDF/JSON 解析、归档去重、发票→提案、查验记录、忽略 |
| 银行对账 | `src/bank.rs` | 账户、流水导入、自动/手工匹配、忽略、余额调节表 |
| 申报包 | `src/taxpacket.rs` | 申报包生成、提交状态、回执归档、flow 注册表 |
| 资产 | `src/assets.rs` | 固定资产折旧、待摊摊销、研发支出辅助账、确认后回写钩子 |
| 工资 | `src/payroll.rs` | 员工/工资运行、工资表导入、三提案整组、批量确认 |
| 备份导出 | `src/backup.rs` | zip 备份/恢复、JSON/CSV zip/Beancount 导出 |
| 预算与情景 | `src/plan.rs` | 预算 vs 实际、情景模拟（不写账） |
| 评测 | `src/eval.rs` | 100 条用例 harness（include_str! `eval/cases_100.json`） |

### 7.2 新表（`src/db.rs::SCHEMA`）

| 表 | 说明 |
|---|---|
| `invoice_verifications` | 发票查验记录（invoice_id, method, result, message, evidence_json, verified_at） |
| `bank_accounts` | 银行账户（id, name, bank, account_no, opening_cents, currency, ledger_code, is_active） |
| `bank_transactions` | 流水（account_id, txn_date, direction in/out, amount_cents>0, balance_cents, counterparty, memo, bank_txn_no, source_doc_id, matched_voucher_id, match_status, match_note）；UNIQUE(account_id, bank_txn_no) |
| `bank_reconciliations` | 余额调节表（account_id+period 唯一；statement/ledger/adjusted/difference/detail_json） |
| `tax_packets` | 申报包（obligation_id, kind, period, status ready/submitted/archived, fields/steps/checklist_json, flow_system） |
| `receipts` | 回执（packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, doc_id, sha256, filename） |
| `flows` | ego-browser 任务协议注册表（system 唯一, name, url, script, note） |
| `fixed_assets` / `depreciation_entries` | 资产卡片与逐月折旧（asset_id+period 唯一） |
| `prepaid_items` / `amortization_entries` | 待摊费用与逐月摊销 |
| `employees` / `payroll_runs` | 员工与工资运行（period+employee_id 唯一；status draft/proposed/posted；group_id；proposal_ids_json） |
| `budgets` | 预算（period+account_code 唯一） |

### 7.3 新增 REST API

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/invoices/upload` `{filename, mime?, content_base64}` | 上传解析 + 归档 + 去重（返回 {document, invoice, duplicate, duplicate_reason}） |
| GET | `/api/invoices/{id}` | 发票详情（含 items/warnings/source_format/raw_json） |
| POST | `/api/invoices/{id}/proposal` | 发票→提案（幂等；已入账报 duplicate_invoice） |
| POST | `/api/invoices/{id}/verify` `{result: verified/failed/unverified, message, evidence?}` | 记录查验结果 |
| GET | `/api/invoices/{id}/verification-task` | 生成人工查验任务（url/fields/steps/note） |
| POST | `/api/invoices/{id}/ignore` `{reason}` | 忽略发票 |
| GET/POST | `/api/bank/accounts` | 账户列表（含 ledger_balance_cents / unmatched_count）/ 新增账户 |
| GET | `/api/bank/transactions?account_id=&period=` | 流水列表（含 voucher_no/voucher_summary） |
| POST | `/api/bank/import` `{account_id, filename, mime?, content_base64}` | 导入 CSV/JSON/XLSX |
| POST | `/api/bank/match/auto` `{account_id, period?}` | 自动匹配 → {matched, ambiguous, unmatched, total, results} |
| GET | `/api/bank/transactions/{id}/candidates` | 候选凭证（含 score） |
| POST | `/api/bank/transactions/{id}/match` `{voucher_id}` | 手工匹配 |
| POST | `/api/bank/transactions/{id}/unmatch` | 取消匹配（幂等） |
| POST | `/api/bank/transactions/{id}/ignore` `{note?}` | 忽略（仅 unmatched） |
| GET | `/api/bank/reconciliation?account_id=&period=&statement_balance_cents=&saved=1` | 生成/读取余额调节表（`saved=1` 只读已保存的，没有返回 null） |
| GET/POST | `/api/tax/packets` | 列表 / 生成 `{obligation_id}`（幂等） |
| GET | `/api/tax/packets/{id}` | 申报包详情 |
| POST | `/api/tax/packets/{id}/submit` | 标记已提交（义务→doing） |
| POST | `/api/tax/packets/{id}/receipt` | 归档回执（ReceiptInput：name/receipt_no/amount_cents/paid_at/note/filename/mime/file_base64）→ 义务 done |
| GET | `/api/receipts?obligation_id=` | 回执列表 |
| GET/POST | `/api/flows`，GET/DELETE `/api/flows/{system}` | flow 注册表 |
| GET/POST | `/api/assets`，GET `/api/assets/{id}` | 资产列表/新增；详情=折旧计划 |
| POST | `/api/assets/depreciation` `{period}` | 生成本期折旧提案 |
| GET/POST | `/api/prepaid`，POST `/api/prepaid/amortize` `{period}` | 待摊列表/新增；生成本期摊销提案 |
| GET | `/api/rd?period=` | 研发支出辅助账汇总 |
| GET/POST | `/api/employees` | 员工列表 / 保存（按姓名 upsert） |
| GET | `/api/payroll/runs?period=` | 工资运行列表 |
| POST | `/api/payroll/import` `{period, filename, content_base64}` | 导入工资表 CSV/JSON |
| POST | `/api/payroll/runs/{id}/proposals` | 生成三张提案（同 group_id） |
| POST | `/api/payroll/runs/{id}/confirm` | 一键确认整组 |
| POST | `/api/proposals/confirm-batch` `{ids:[...]}` | 批量确认（逐个重跑 guard；已入账跳过） |
| POST/GET | `/api/backup`，GET `/api/backups`，POST `/api/restore` `{file}` | 备份/列表/恢复 |
| GET | `/api/export?format=json\|beancount\|csv` | 导出（Attachment 下载） |
| GET | `/api/eval` | 运行 100 条离线规则/确定性引擎评测 |
| POST | `/api/eval/llm` | 用已配置模型重跑 21 条分类评测（9 意图 + 12 费用科目）；未配置模型返回 409 `invalid_state` |
| GET | `/api/settings/ai` | 模型配置状态（masked key、source=saved/env/none）+ 12 个预设（deepseek/qwen/zhipu/kimi/doubao/tencent/baidu/minimax/siliconflow/spark/yi/custom） |
| POST | `/api/settings/ai` | 保存并启用模型 `{preset, base_url, model, api_key?}`；api_key 留空沿用已保存 key；`{clear:true}` 切回离线。写入 `app_settings.ai_config`，立即生效，重启仍在；审计事件不含 key |
| POST | `/api/settings/ai/test` | 测试连接（表单值优先，key 留空用已保存 key）；最小 `/chat/completions` 调用，30s 超时，返回 ok/latency_ms/reply/usage 或 error |
| GET/POST | `/api/budget` | 预算列表（预算/实际/差异）/ 设置预算 `{period, account_code, amount_cents, note?}` |
| POST | `/api/scenario` `{period, changes:[{account_code, amount_cents}]}` | 情景模拟（不写账） |
| POST | `/api/close/year-end` `{year}` | 年末结转（要求当年 12 个月已结账；只做一次） |
| POST | `/api/reimburse` `{reason, amount_cents, account, has_invoice, date?}` | 报销单→提案（贷 2241.03） |

### 7.4 数据迁移与不变量补充

- 新二级科目（启动幂等补齐）：5602.08 折旧费、5602.09 摊销费、5602.10 研发费用、5602.11 管理费用—其他、4301.01/02 研发支出、2241.03 其他应付款—报销款、1122.02 应收账款—其他客户。
- 历史迁移凭证 `1002` → `1002.01`（`seed::migrate_legacy_bank_subaccount`，只改 source='migration' 的行并写事件）；报表按 top_code 归并，三表不变。
- `NewProposalInput.extra`（flatten）：折旧/摊销/工资组等附加载荷原样并入 payload；`proposal::confirm` 成功后调用 `assets::after_confirm` 回写业务台账。
- `post_voucher` 对 `source='close'` 的年末结转凭证放行已结账的 12 月；其他凭证仍被期间锁定拦截。
- `balance_sheet`：存在 date<=as_of 的 close 凭证时不再叠加 `current_year_profit`（避免权益重复）。
- `reopen_period`：当年已有 close 凭证时拒绝重开（先冲销结转凭证）。

### 7.5 前端路由新增

`#/bank`、`#/assets`、`#/payroll`；收件箱新增上传/查验/忽略/报销单；税务页义务行「申报包」；报表页「本月预算 vs 实际」+「情景模拟」；月结页 12 月结账后「年末结转」；设置页「备份/恢复/导出 + 运行 100 条评测」。

## 8. 悬浮助手「问账房」（`static/assistant.js` + `static/glossary.js` + `static/styles-assistant.css`）

### 8.1 定位与 LLM 调用边界

- 定位为**随页只读解释层**：所有数字来自现有确定性接口（`/api/dashboard`、`/api/tax/summary`、`/api/obligations`、`/api/close/checklist`、`/api/statements`、`/api/policies` 等），不写账、不新增 `/api/explain`。
- **不会触发 LLM 请求的操作**：点击「问账房」按钮打开抽屉、点击抽屉里的建议问题、点击「这页怎么看」、点击页面卡片「为什么」、以及点击术语虚线弹出词典气泡，均在前端用确定性接口数据与内置模板拼装回答。
- **唯一触发 LLM 请求的入口**：用户主动点击回答底部（或术语气泡内）的**「继续问 AI →」**，且 DSH 已连接时，才新建会话并发送带上下文前缀的问题。

### 8.2 入口、抽屉显隐与关闭行为

- 右下角常驻 `#assistant-fab`「问账房」按钮，点击切换抽屉开/关；移动端保留。
- **对话页（`body.chat-mode`）**：直接隐藏 `#assistant-fab`（`display: none`）；切入对话页时若抽屉开着则自动关闭。
- 右侧 400px 抽屉（移动端 `92vw`）带半透明遮罩与 Tab 焦点圈定；点 `×`、点遮罩或按 `Esc`（不抢已有 modal / popover 的 `Esc`）关闭并恢复原焦点。
- 页面卡片上的「为什么」按钮通过 `Assistant.why(topic, opts)` 打开同一抽屉并直达对应主题解释。
- 抽屉内点击站内链接（`#/...`）会自动关闭抽屉并跳转；点 `data-why` 按钮在抽屉内切换对应主题解释。

### 8.3 顶部信息与按需取数

- 顶部上下文 chip：`当前页 · 账套期间 · 本页关键数字`（如现金、本季估算应缴税额、能否结账、凭证数等）。
- 元信息：`数据截至 YYYY-MM-DD（最新已过账凭证日） · 读取于 HH:MM`。
- 顶部提供**「这页怎么看」**导览按钮，点击直接展示当前页的确定性说明。
- 取数策略：优先复用全局缓存 `S.*`，缺失部分由 `urlsFor(view, period)` 按当前页面拉取对应确定性接口（覆盖 `today` / `tax` / `close` / `reports` / `inbox` / `bank` / `ledger` / `payroll` / `assets` / `settings` / `chat`）；点击特定主题问题时若缺少关联数据，由 `ensureTopicData` 按需补拉；拉取失败时显示错误并提供「重试」按钮。

### 8.4 建议问题与确定性回答

- 抽屉内的 3–4 个建议问题由 `buildQuestions(view, data, period)` **按当前路由分支 + 本页实时数据插值与条件判断**动态生成，不是 LLM 生成。
- 每条问题绑定固定 `key`，点击后查前端内置解释表 `B[key]`，渲染固定结构：**一句话结论 → 依据（接口字段/科目/凭证/政策链接）→ 下一步操作按钮 → 「估算，不等于申报表」+ 来源与数据截至日**。

### 8.5 「继续问 AI →」与离线兜底

- 点击「继续问 AI →」前先检查 DSH 连接状态（内存状态或 `/api/dsh/status`）：
  - **已连接**：关闭抽屉，调用 `DshChat.askWithContext(question, ctx)`（不存在时降级为 `DshChat.newSession` + `sendPrompt`），新建 DSH 会话并跳转 `#/chat/<id>`，自动附带 `[账房上下文]`（页面 / 账期 / 数据截至日 / 聚焦对象）与 5 条回答护栏。
  - **未连接**：不弹 DSH token 门禁，直接 toast 提示「AI 暂不可用，可先看这里的确定性解释与政策原文」。

### 8.6 术语词典与扫描

- 词典统一维护在 `static/glossary.js`（`window.AILedgerGlossary`）。
- 通过 `MutationObserver` + 防抖扫描正文术语并添加 `.term` 虚线下划线（**对话页免扫**），捕获阶段拦点击避免误触行事件；点击或按 Enter/Space 弹出词典气泡，气泡内提供「继续问 AI →」。

### 8.7 对外 API

`window.Assistant = { open, close, why, onRoute, scan, currentContext }`

- `open(question?)`：打开抽屉（可带初始问题）。
- `close(restoreFocus?)`：关闭抽屉（默认恢复焦点）。
- `why(topic, opts?)`：打开抽屉并直达指定主题（支持 `cash` / `profit` / `tax` / `close` / `bank` / `receipt` 等；`opts` 可带 `{ focus, period }`）。
- `onRoute(view)`：路由变化钩子（进入 `chat` 时自动关抽屉并按路由同步）。
- `scan(root?)`：手动触发术语扫描（对话页免扫）。
- `currentContext()`：返回 `{ view, period, focus, data_through }`。

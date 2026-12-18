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
├── static/            index.html / styles.css / app.js（原生 SPA）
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
| GET | `/api/conversations` | 对话列表 |
| GET | `/api/conversations/{id}` | 对话详情：messages + tool_calls + proposals |
| POST | `/api/chat` `{conversation_id?, message, period?}` | AI 对话（离线/LLM） |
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
| `AI_LEDGER_LLM_BASE_URL` | — | OpenAI 兼容 base（如 https://api.deepseek.com/v1） |
| `AI_LEDGER_LLM_API_KEY` | — | 模型 key（仅内存/env，不落库） |
| `AI_LEDGER_LLM_MODEL` | `deepseek-chat` | 模型名 |

## 6. 前端

- 单页 `static/index.html` + `styles.css` + `app.js`（约 57 KB，无构建链、无外部依赖、无 CDN）；
- hash 路由：`#/today #/inbox #/ledger #/ledger/all #/reports #/tax #/close #/chat #/chat/{id} #/settings`；
- 设计令牌：暖纸 `#faf8f3`、墨 `#1c1d1a`、玉绿 `#256b51`、线 `#e2ddd1`；
- 所有金额展示 `fmt(cents)` → `¥1,234.56` / `-¥1,234.56`（tabular-nums）；
- 全局事件委托（`data-act`）：quick / open-proposal / confirm / revise / reject / why / open-voucher / reverse-voucher / obligation / tax-recalc / close-period / reopen-period 等。

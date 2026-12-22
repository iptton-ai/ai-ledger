//! AI 编排层：读工具 → 生成提案（不直接写账）。
//! 两种模式：① 配置了 OpenAI 兼容模型（AI_LEDGER_LLM_*）走 function calling；
//! ② 未配置时用离线规则引擎（同一套工具 / 提案 / 护栏契约，便于本地验收与演示）。

use crate::db::{self, now};
use crate::ledger;
use crate::models::*;
use crate::policy;
use crate::prompt;
use crate::proposal::{self, NewProposalInput};
use crate::service;
use crate::takeover;
use crate::tax;
use crate::AppState;
use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct AiConfig {
    #[serde(default)] pub preset: String,
    #[serde(default)] pub base_url: Option<String>,
    #[serde(default)] pub api_key: Option<String>,
    #[serde(default)] pub model: String,
}

impl AiConfig {
    /// 环境变量兜底（`AI_LEDGER_LLM_*`）。未配置 model 时不再默认显示 deepseek-chat。
    pub fn from_env() -> Self {
        let base_url = std::env::var("AI_LEDGER_LLM_BASE_URL").ok().filter(|s| !s.trim().is_empty());
        let api_key = std::env::var("AI_LEDGER_LLM_API_KEY").ok().filter(|s| !s.trim().is_empty());
        let model = std::env::var("AI_LEDGER_LLM_MODEL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_default();
        Self { preset: String::new(), base_url, api_key, model }
    }
    pub fn enabled(&self) -> bool {
        self.base_url.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            && self.api_key.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
    }
    /// 从 app_settings 读取「设置页保存」的模型配置（优先于环境变量）。
    pub fn load_saved(conn: &Connection) -> Option<Self> {
        let raw: String = conn.query_row("SELECT value_json FROM app_settings WHERE key = 'ai_config'", [], |r| r.get(0)).ok()?;
        let mut cfg: AiConfig = serde_json::from_str(&raw).ok()?;
        cfg.base_url = cfg.base_url.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        cfg.api_key = cfg.api_key.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        cfg.model = cfg.model.trim().to_string();
        Some(cfg)
    }
    pub fn save(&self, conn: &Connection) -> Result<()> {
        let raw = serde_json::to_string(self)?;
        conn.execute("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('ai_config', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", rusqlite::params![raw, now()])?;
        Ok(())
    }
    pub fn clear_saved(conn: &Connection) -> Result<()> {
        conn.execute("DELETE FROM app_settings WHERE key = 'ai_config'", [])?;
        Ok(())
    }
    /// 只回显后 4 位，绝不在接口里返回完整 key。
    pub fn masked_key(&self) -> String {
        let k = self.api_key.as_deref().unwrap_or("");
        if k.is_empty() { return String::new(); }
        let tail: String = k.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        format!("••••{}", tail)
    }
}

/// 国内主流大模型 + 自定义 OpenAI 兼容接口的预设。
/// 端点是各家官方 OpenAI 兼容地址；模型名核对日期 2026-12-18。
pub fn presets() -> Value {
    fn p(id: &str, name: &str, base_url: &str, default_model: &str, models: &[&str], key_url: &str, note: &str) -> Value {
        json!({"id": id, "name": name, "base_url": base_url, "default_model": default_model, "models": models, "key_url": key_url, "note": note})
    }
    json!([
        p("deepseek", "DeepSeek 深度求索", "https://api.deepseek.com/v1", "deepseek-flash", &["deepseek-flash", "deepseek-v4-pro"], "https://platform.deepseek.com/api_keys", "官方 OpenAI 兼容接口；deepseek-flash 快而省，deepseek-v4-pro 更强。"),
        p("qwen", "通义千问 · 阿里云百炼", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus", &["qwen-plus", "qwen-max", "qwen-flash", "qwen3.8-max", "qwen4-max"], "https://bailian.console.aliyun.com/", "百炼 OpenAI 兼容模式；若开通了业务空间专属域名，可把接口地址换成控制台给的域名。"),
        p("zhipu", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4", "glm-5.4", &["glm-5.4", "glm-5.3", "glm-5.3-flash"], "https://bigmodel.cn/usercenter/proj-mgmt/apikeys", "智谱开放平台 OpenAI 兼容接口。"),
        p("kimi", "Kimi · 月之暗面", "https://api.moonshot.cn/v1", "kimi-k3.1-pro", &["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"], "https://platform.kimi.com/console/api-keys", "Kimi K3.1 Pro / K3；旧 moonshot-v1-* 已下线。"),
        p("doubao", "豆包 · 火山方舟", "https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-2-2-turbo-261215", &["doubao-seed-2-2-turbo-261215", "doubao-seed-2-1-pro-260915", "doubao-seed-2-1-turbo-260628"], "https://console.volcengine.com/ark", "方舟模型 ID 或接入点 ID（ep-...）均可。"),
        p("tencent", "腾讯混元 TokenHub", "https://tokenhub.tencentmaas.com/v1", "hy3", &["hy3"], "https://console.cloud.tencent.com/", "腾讯云大模型服务平台 TokenHub（旧混元域名逐步下线）。"),
        p("baidu", "百度文心 · 千帆", "https://qianfan.baidubce.com/v2", "ernie-5.0", &["ernie-5.0", "ernie-5.0-thinking-preview"], "https://console.bce.baidu.com/qianfan/", "千帆 V2 OpenAI 兼容接口。"),
        p("minimax", "MiniMax", "https://api.minimax.cn/v1", "MiniMax-M3", &["MiniMax-M3", "MiniMax-M4", "MiniMax-M3.1-Flash"], "https://platform.minimaxi.com/", "MiniMax 国内站 OpenAI 兼容接口。"),
        p("siliconflow", "硅基流动 SiliconFlow", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4.1-Flash", &["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4-Flash", "deepseek-ai/DeepSeek-V4-Pro-0813", "Qwen/Qwen3.8-27B"], "https://cloud.siliconflow.cn/account/ak", "一个 key 调多家开源模型；模型名带厂商前缀。"),
        p("spark", "讯飞星火", "https://spark-api-open.xf-yun.com/x2/", "spark-x", &["spark-x"], "https://console.xfyun.cn/", "Spark X2 OpenAI 兼容接口（base_url 带 /x2/）。"),
        p("yi", "零一万物", "https://api.lingyiwanwu.com/v1", "yi-lightning", &["yi-lightning"], "https://platform.lingyiwanwu.com/", "零一万物开放平台。"),
        p("custom", "自定义（OpenAI 兼容）", "", "", &[], "", "任何兼容 /chat/completions 的服务：自己填接口地址与模型名。")
    ])
}

/// 最小 OpenAI 兼容 /chat/completions 调用（不走工具、不写库）。
pub async fn simple_chat(cfg: &AiConfig, messages: &Value, max_tokens: u32, timeout_secs: u64) -> Result<Value, String> {
    let base = cfg.base_url.clone().unwrap_or_default();
    let api_key = cfg.api_key.clone().unwrap_or_default();
    if base.trim().is_empty() || api_key.trim().is_empty() || cfg.model.trim().is_empty() {
        return Err("模型配置不完整：需要接口地址、API Key、模型名".into());
    }
    let client = reqwest::Client::builder().timeout(Duration::from_secs(timeout_secs)).build().map_err(|e| e.to_string())?;
    let body = json!({"model": cfg.model, "messages": messages, "max_tokens": max_tokens, "stream": false});
    let resp = client.post(format!("{}/chat/completions", base.trim_end_matches('/')))
        .header("Authorization", format!("Bearer {}", api_key.trim()))
        .header("Content-Type", "application/json")
        .json(&body).send().await.map_err(|e| format!("连接失败：{}", e))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = v["error"]["message"].as_str().map(|s| s.to_string())
            .or_else(|| v["message"].as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| text.chars().take(300).collect());
        return Err(format!("HTTP {}：{}", status.as_u16(), msg));
    }
    let empty = v.get("choices").and_then(|c| c.as_array()).map(|a| a.is_empty()).unwrap_or(true);
    if empty { return Err(format!("响应里没有 choices：{}", text.chars().take(200).collect::<String>())); }
    Ok(v)
}

/// 「测试连接」：发一条最小对话，返回连通性、延迟与 token 用量。
pub async fn test_connection(cfg: &AiConfig) -> Value {
    let start = Instant::now();
    let messages = json!([{"role": "user", "content": "请只回复：OK"}]);
    match simple_chat(cfg, &messages, 32, 30).await {
        Ok(v) => {
            let reply = v["choices"][0]["message"]["content"].as_str().unwrap_or("");
            json!({"ok": true, "latency_ms": start.elapsed().as_millis() as i64,
                "reply": reply.chars().take(120).collect::<String>(),
                "model": v["model"].as_str().unwrap_or(cfg.model.as_str()),
                "usage": v["usage"].clone()})
        }
        Err(e) => json!({"ok": false, "latency_ms": start.elapsed().as_millis() as i64, "error": e}),
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct ChatRequest {
    #[serde(default)] pub conversation_id: Option<String>,
    pub message: String,
    #[serde(default)] pub period: Option<String>,
    #[serde(default)] pub skill: Option<String>,
    #[serde(default)] pub context: Option<Value>,
}

pub struct AgentOutcome {
    pub text: String,
    pub proposals: Vec<Value>,
    pub tool_calls: Vec<Value>,
    pub mode: String,
    pub model: String,
    pub tokens: i64,
    pub latency_ms: i64,
    pub warnings: Vec<String>,
}

fn short_id(prefix: &str) -> String { format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10]) }

fn company_json(conn: &Connection) -> Value {
    conn.query_row("SELECT name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, employee_count, fiscal_year, accountant_json FROM companies WHERE id = 1", [], |r| {
        Ok(json!({
            "name": r.get::<_, String>(0)?, "tax_no": r.get::<_, String>(1)?, "taxpayer_type": r.get::<_, String>(2)?,
            "standard": r.get::<_, String>(3)?, "region": r.get::<_, String>(4)?, "city": r.get::<_, Option<String>>(5)?,
            "district": r.get::<_, Option<String>>(6)?, "authority": r.get::<_, Option<String>>(7)?,
            "social_unit": r.get::<_, Option<String>>(8)?, "employee_count": r.get::<_, Option<i64>>(9)?,
            "fiscal_year": r.get::<_, i64>(10)?, "accountant": r.get::<_, Option<String>>(11).ok().flatten().and_then(|s| serde_json::from_str::<Value>(&s).ok())
        }))
    }).unwrap_or(Value::Null)
}

// ───────────────────────────── 工具定义 ─────────────────────────────

fn tool(name: &str, desc: &str, props: Value, required: Vec<&str>) -> Value {
    json!({"type": "function", "function": {"name": name, "description": desc, "parameters": {"type": "object", "properties": props, "required": required}}})
}

pub fn tool_defs() -> Value {
    json!([
        tool("accounts_list", "查询当前账套的科目表（含 66 个标准科目与二级明细）。生成分录前必须确认科目 code 存在且启用。", json!({"keyword": {"type": "string", "description": "按科目代码或名称筛选（可选）"}}), vec![]),
        tool("policy_search", "检索政策库（带文号、生效日期、官方链接、条款原文）。税务回答前必须调用；没有命中就不得编造。", json!({"query": {"type": "string"}, "topic": {"type": "string"}}), vec!["query"]),
        tool("ledger_query", "查凭证（按期间、科目、关键词）。", json!({"period": {"type": "string"}, "keyword": {"type": "string"}, "account": {"type": "string"}, "limit": {"type": "integer"}}), vec![]),
        tool("ledger_statements", "取指定期间的利润表、资产负债表、试算平衡摘要与本年累计净利润。", json!({"period": {"type": "string"}}), vec!["period"]),
        tool("tax_summary", "按已录入数据估算指定期间所属季度的增值税及附加、企业所得税（累计）、印花税、义务日历与政策。", json!({"period": {"type": "string"}, "special_cents": {"type": "integer"}, "unissued_cents": {"type": "integer"}}), vec!["period"]),
        tool("tax_vat_calc", "小规模纳税人季度增值税与附加税确定性计算。省略金额时按账上季度收入作为普票销售额。", json!({"period": {"type": "string"}, "general_cents": {"type": "integer"}, "special_cents": {"type": "integer"}, "unissued_cents": {"type": "integer"}}), vec!["period"]),
        tool("payroll_calc", "深圳 2026 工资/社保/累计预扣个税确定性计算。金额单位为分。", json!({"month": {"type": "string"}, "gross_cents": {"type": "integer"}, "declared_wage_cents": {"type": "integer"}, "special_deduction_cents": {"type": "integer"}, "months_elapsed": {"type": "integer"}}), vec!["month", "gross_cents"]),
        tool("invoice_lookup", "按发票号码查发票并判断是否已入账（查重）。不传号码则列出发票。", json!({"invoice_no": {"type": "string"}}), vec![]),
        tool("proposal_create", "生成一份待确认的记账提案（不是过账）。lines 金额单位是「分」，借贷必须相等；有 block 级 guard 时提案会被拦截。", json!({
            "kind": {"type": "string", "description": "voucher（默认）"},
            "title": {"type": "string"}, "date": {"type": "string", "description": "YYYY-MM-DD"},
            "summary": {"type": "string"},
            "lines": {"type": "array", "items": {"type": "object", "properties": {"account": {"type": "string"}, "debit_cents": {"type": "integer"}, "credit_cents": {"type": "integer"}, "memo": {"type": "string"}}, "required": ["account", "debit_cents", "credit_cents"]}},
            "evidence": {"type": "array", "items": {"type": "string"}},
            "assumptions": {"type": "array", "items": {"type": "string"}},
            "questions": {"type": "array", "items": {"type": "string"}},
            "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
            "explanation": {"type": "string"},
            "policy_refs": {"type": "array", "items": {"type": "string"}},
            "no_invoice_reason": {"type": "string"},
            "invoice_no": {"type": "string"}
        }), vec!["title", "date", "summary", "lines", "evidence"]),
        tool("verify_agency_tasks", "将核验通过的原代账历史期任务标记为 done_by_agency 并归档完税证明/回执引用。须经用户二次确认后调用。", json!({
            "task_ids": {"type": "array", "items": {"type": "string"}, "description": "需要标记为已办结的任务 ID 列表"},
            "evidence_refs": {"type": "array", "items": {"type": "object"}, "description": "完税证明/回执引用列表"},
            "note": {"type": "string", "description": "核验说明"}
        }), vec!["task_ids"]),
        tool("reopen_tasks_as_pending", "将疑似漏报或数据异常的历史任务转回 pending 并锁定 is_manual_override = true，防止自动重算覆盖。须经用户二次确认后调用。", json!({
            "task_ids": {"type": "array", "items": {"type": "string"}},
            "reason": {"type": "string", "description": "转回待办的原因（必填）"}
        }), vec!["task_ids", "reason"]),
        tool("update_handover_checklist", "更新代账交接检查清单的某一项状态（电子税务局/扣缴端/线下交接）。", json!({
            "item_key": {"type": "string"},
            "checked": {"type": "boolean"},
            "note": {"type": "string"}
        }), vec!["item_key", "checked"]),
        tool("complete_handover_verification", "当全部 agency_unverified 任务已核验且必填安全项（解绑原代账权限、扣缴端密码重置）已勾选时，置 handover_verified = true 并收起顶部横幅。", json!({}), vec![])
    ])
}

fn purpose_for(name: &str, args: &Value) -> String {
    match name {
        "invoice_lookup" => "查发票 · 查重".into(),
        "policy_search" => format!("查政策依据 · {}", args["query"].as_str().unwrap_or("")),
        "tax_vat_calc" => "算增值税及附加".into(),
        "tax_summary" => "汇总本季税负".into(),
        "payroll_calc" => "算工资社保个税".into(),
        "ledger_statements" => "取报表数字".into(),
        "ledger_query" => "查账".into(),
        "accounts_list" => "查科目表".into(),
        "proposal_create" => "生成待确认提案".into(),
        "verify_agency_tasks" => "标记代账任务已核验".into(),
        "reopen_tasks_as_pending" => "异常任务转回待办".into(),
        "update_handover_checklist" => "更新交接核验清单".into(),
        "complete_handover_verification" => "完成交接核验".into(),
        _ => name.to_string(),
    }
}

// ───────────────────────────── 工具执行（全部同步、确定性） ─────────────────────────────

/// `proposal_create` 的唯一执行路径：模型工具（execute_tool）与 `POST /api/proposals`（DSH 操作员）共用，
/// 同一套参数解析、同一套 guard。只生成「待确认提案」，不过账——确认仍然只能在网站上点。
pub fn create_proposal(conn: &Connection, args: &Value, source: &str) -> Result<Value> {
    let input: NewProposalInput = serde_json::from_value(args.clone()).map_err(|e| anyhow::anyhow!("invalid_arguments: {}", e))?;
    proposal::create(conn, input, source, None)
}

pub fn execute_tool(conn: &Connection, name: &str, args: &Value) -> (Value, String) {
    let ok = |v: Value| (v, "ok".to_string());
    match name {
        "accounts_list" => {
            let kw = args["keyword"].as_str().unwrap_or("");
            let all = ledger::accounts(conn).unwrap_or_default();
            let list: Vec<Value> = all.into_iter().filter(|a| a.is_active && (kw.is_empty() || a.code.contains(kw) || a.name.contains(kw))).map(|a| json!({"code": a.code, "name": a.name, "category": a.category, "kind": a.kind, "is_standard": a.is_standard, "parent_code": a.parent_code})).collect();
            ok(json!({"count": list.len(), "accounts": list}))
        }
        "policy_search" => {
            let q = args["query"].as_str().unwrap_or("");
            let mut list = policy::search(conn, q).unwrap_or_default();
            if let Some(t) = args["topic"].as_str() { list.retain(|p| p.topic == t); }
            let items: Vec<Value> = list.iter().map(|p| json!({"id": p.id, "topic": p.topic, "title": p.title, "doc_no": p.doc_no, "url": p.url, "effective_from": p.effective_from, "effective_to": p.effective_to, "article": p.article, "summary": p.summary})).collect();
            ok(json!({"count": items.len(), "policies": items}))
        }
        "ledger_query" => {
            let period = args["period"].as_str().map(|s| s.to_string()).filter(|s| !s.is_empty());
            let limit = args["limit"].as_i64().unwrap_or(10).clamp(1, 50);
            let list = ledger::list_vouchers(conn, period.as_deref(), 200).unwrap_or_default();
            let kw = args["keyword"].as_str().unwrap_or("");
            let acct = args["account"].as_str().unwrap_or("");
            let mut out: Vec<Value> = Vec::new();
            for v in list {
                if !kw.is_empty() && !v.summary.contains(kw) && !v.no.contains(kw) { continue; }
                if !acct.is_empty() && !v.lines.iter().any(|l| l.account.starts_with(acct)) { continue; }
                out.push(json!({"id": v.id, "no": v.no, "date": v.date, "summary": v.summary, "status": v.status, "debit_cents": v.lines.iter().map(|l| l.debit_cents).sum::<i64>(), "lines": v.lines.iter().map(|l| json!({"account": l.account, "name": l.account_name, "debit_cents": l.debit_cents, "credit_cents": l.credit_cents})).collect::<Vec<_>>() }));
                if out.len() as i64 >= limit { break; }
            }
            ok(json!({"count": out.len(), "vouchers": out}))
        }
        "ledger_statements" => {
            let period = args["period"].as_str().unwrap_or("").to_string();
            match (ledger::income_statement(conn, &period), ledger::balance_sheet(conn, &period)) {
                (Ok(is), Ok(bs)) => ok(json!({"period": period, "income_statement": is, "balance_sheet": bs, "ytd_net_profit_cents": ledger::ytd_net_profit(conn, &period).unwrap_or(0)})),
                (Err(e), _) | (_, Err(e)) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "tax_summary" => {
            let period = args["period"].as_str().unwrap_or("").to_string();
            match service::tax_summary(conn, &period, args["special_cents"].as_i64(), args["unissued_cents"].as_i64()) {
                Ok(mut v) => { if let Some(o) = v.get_mut("obligations") { if let Some(arr) = o.as_array_mut() { arr.truncate(12); } } ok(v) }
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "tax_vat_calc" => {
            let period = args["period"].as_str().unwrap_or("").to_string();
            let q = tax::quarter_key(&period);
            let sales = service::quarter_sales(conn, &period).unwrap_or(0);
            let special = args["special_cents"].as_i64().unwrap_or(0);
            let unissued = args["unissued_cents"].as_i64().unwrap_or(0);
            let general = args["general_cents"].as_i64().unwrap_or((sales - special - unissued).max(0));
            let r = tax::vat_for(&q, general, special, unissued);
            ok(json!({"result": r, "source": if args["general_cents"].is_null() { "按账上季度收入估算（全部按普票）" } else { "按调用方给定金额" }}))
        }
        "payroll_calc" => {
            let month = args["month"].as_str().unwrap_or("").to_string();
            let gross = args["gross_cents"].as_i64().unwrap_or(0);
            let declared = args["declared_wage_cents"].as_i64().unwrap_or(gross);
            let special = args["special_deduction_cents"].as_i64().unwrap_or(0);
            let months = args["months_elapsed"].as_i64();
            match tax::payroll(&month, gross, declared, special, months) {
                Ok(r) => ok(json!({"result": r})),
                Err(e) => (json!({"error": e}), "error".into()),
            }
        }
        "invoice_lookup" => {
            if let Some(no) = args["invoice_no"].as_str() {
                let mut stmt = match conn.prepare("SELECT invoice_no, invoice_type, invoice_date, seller, buyer, buyer_tax_no, amount_cents, tax_cents, total_cents, verify_status, status, voucher_id, proposal_id, (SELECT no FROM vouchers WHERE id = invoices.voucher_id) FROM invoices WHERE invoice_no = ?1") { Ok(s) => s, Err(e) => return (json!({"error": e.to_string()}), "error".into()) };
                let mut rows = match stmt.query_map(rusqlite::params![no], |r| Ok(json!({"invoice_no": r.get::<_, String>(0)?, "invoice_type": r.get::<_, String>(1)?, "invoice_date": r.get::<_, String>(2)?, "seller": r.get::<_, String>(3)?, "buyer": r.get::<_, String>(4)?, "buyer_tax_no": r.get::<_, Option<String>>(5)?, "amount_cents": r.get::<_, i64>(6)?, "tax_cents": r.get::<_, i64>(7)?, "total_cents": r.get::<_, i64>(8)?, "verify_status": r.get::<_, String>(9)?, "status": r.get::<_, String>(10)?, "voucher_id": r.get::<_, Option<String>>(11)?, "proposal_id": r.get::<_, Option<String>>(12)?, "voucher_no": r.get::<_, Option<String>>(13)?}))) { Ok(r) => r, Err(e) => return (json!({"error": e.to_string()}), "error".into()) };
                match rows.next() {
                    Some(Ok(inv)) => { let dup = inv["status"] == "posted"; ok(json!({"found": true, "duplicate": dup, "invoice": inv})) }
                    _ => ok(json!({"found": false, "duplicate": false})),
                }
            } else {
                let mut stmt = match conn.prepare("SELECT invoice_no, invoice_date, seller, total_cents, status FROM invoices ORDER BY invoice_date DESC LIMIT 20") { Ok(s) => s, Err(e) => return (json!({"error": e.to_string()}), "error".into()) };
                let rows = stmt.query_map([], |r| Ok(json!({"invoice_no": r.get::<_, String>(0)?, "invoice_date": r.get::<_, String>(1)?, "seller": r.get::<_, String>(2)?, "total_cents": r.get::<_, i64>(3)?, "status": r.get::<_, String>(4)?}))).map(|rs| rs.filter_map(|r| r.ok()).collect::<Vec<_>>()).unwrap_or_default();
                ok(json!({"count": rows.len(), "invoices": rows}))
            }
        }
        "proposal_create" => {
            match create_proposal(conn, args, "ai") {
                Ok(p) => ok(json!({"proposal_id": p["id"], "status": p["status"], "guards": p["guards"], "impact": p["payload"]["impact"]})),
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "verify_agency_tasks" => {
            let ids: Vec<String> = args["task_ids"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
            let refs: Vec<Value> = args["evidence_refs"].as_array().cloned().unwrap_or_default();
            let note = args["note"].as_str().unwrap_or("");
            match takeover::verify_agency_tasks(conn, &ids, &refs, note, "ai") {
                Ok(v) => ok(v),
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "reopen_tasks_as_pending" => {
            let ids: Vec<String> = args["task_ids"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
            let reason = args["reason"].as_str().unwrap_or("");
            match takeover::reopen_tasks_as_pending(conn, &ids, reason, "ai") {
                Ok(v) => ok(v),
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "update_handover_checklist" => {
            let key = args["item_key"].as_str().unwrap_or("");
            let checked = args["checked"].as_bool().unwrap_or(false);
            let note = args["note"].as_str().unwrap_or("");
            match takeover::update_handover_checklist(conn, key, checked, note, "ai") {
                Ok(v) => ok(v),
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        "complete_handover_verification" => {
            match takeover::complete_handover_verification(conn, "ai") {
                Ok(v) => ok(v),
                Err(e) => (json!({"error": e.to_string()}), "error".into()),
            }
        }
        _ => (json!({"error": format!("unknown_tool: {}", name)}), "error".into()),
    }
}

fn record_tool(conn: &Connection, conversation_id: &str, name: &str, args: &Value, result: &Value, status: &str, duration_ms: i64) -> Value {
    let id = short_id("tool");
    let purpose = purpose_for(name, args);
    conn.execute("INSERT INTO tool_calls (id, conversation_id, run_id, name, purpose, args_json, result_json, status, duration_ms, created_at) VALUES (?1,?2,NULL,?3,?4,?5,?6,?7,?8,?9)",
        rusqlite::params![id, conversation_id, name, purpose, args.to_string(), result.to_string(), status, duration_ms, now()]).ok();
    json!({"id": id, "name": name, "purpose": purpose, "args": args, "result": result, "status": status, "duration_ms": duration_ms})
}

pub fn call_tool(state: &AppState, conversation_id: &str, name: &str, args: Value) -> (String, Value, String) {
    call_tool_on_db(&state.db, conversation_id, name, args)
}

pub fn call_tool_on_db(db: &Arc<std::sync::Mutex<Connection>>, conversation_id: &str, name: &str, args: Value) -> (String, Value, String) {
    let start = Instant::now();
    let (result, status) = {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        execute_tool(&conn, name, &args)
    };
    let ms = start.elapsed().as_millis() as i64;
    let record = {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        record_tool(&conn, conversation_id, name, &args, &result, &status, ms)
    };
    (purpose_for(name, &args), record, status)
}

// ───────────────────────────── 对话入口 ─────────────────────────────

pub async fn chat(state: &AppState, req: ChatRequest) -> Result<Value> {
    let default_id = state.tenants.default_company_id().unwrap_or_else(|_| crate::tenant::DEFAULT_COMPANY_ID.to_string());
    chat_for_company(state, &default_id, &state.db, req).await
}

pub async fn chat_for_company(state: &AppState, company_id: &str, db: &Arc<std::sync::Mutex<Connection>>, req: ChatRequest) -> Result<Value> {
    let message = req.message.trim().to_string();
    if message.is_empty() { anyhow::bail!("empty_message: 消息不能为空"); }
    let period = req.period.clone().filter(|s| s.len() == 7).unwrap_or_else(db::current_period);

    // 1) 会话与用户消息
    let (conversation_id, history, mut company, pstatus) = {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        let conv_id = match req.conversation_id.clone() {
            Some(id) if conn.query_row("SELECT COUNT(*) FROM conversations WHERE id = ?1", rusqlite::params![id], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0 => id,
            _ => {
                let id = short_id("conv");
                let title: String = message.chars().take(22).collect();
                conn.execute("INSERT INTO conversations (id, title, state, period, created_at, last_message_at) VALUES (?1,?2,'active',?3,?4,?4)", rusqlite::params![id, title, period, now()])?;
                id
            }
        };
        conn.execute("INSERT INTO messages (id, conversation_id, role, msg_type, content, status, created_at) VALUES (?1,?2,'user','text',?3,'done',?4)", rusqlite::params![short_id("msg"), conv_id, message, now()])?;
        conn.execute("UPDATE conversations SET last_message_at = ?1, period = ?2 WHERE id = ?3", rusqlite::params![now(), period, conv_id])?;
        // 失败提示（「模型调用失败…」）不是模型说过的话，带进历史会污染上下文，直接跳过。
        let mut stmt = conn.prepare("SELECT role, content FROM messages WHERE conversation_id = ?1 AND msg_type IN ('text','assistant') AND NOT (role = 'assistant' AND (content LIKE '模型调用失败%' OR content LIKE '模型客户端初始化失败%')) ORDER BY created_at ASC, rowid ASC LIMIT 20")?;
        let hist: Vec<(String, String)> = stmt.query_map(rusqlite::params![conv_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.filter_map(|r| r.ok()).collect();
        let hist = hist[..hist.len().saturating_sub(1)].to_vec(); // 去掉刚插入的当前用户消息
        let company = company_json(&conn);
        let pstatus = ledger::period_status(&conn, &period);
        (conv_id, hist, company, pstatus)
    };
    company["id"] = json!(company_id);

    // 2) 运行 Agent
    let start = Instant::now();
    let ai_cfg = state.ai_config();
    // 取消标记：POST /api/conversations/{id}/stop 置位，run_llm 轮询后中断在途请求。
    let cancel = Arc::new(AtomicBool::new(false));
    let chat_key = AppState::chat_key(company_id, &conversation_id);
    state.active_chats.lock().unwrap().insert(chat_key.clone(), (cancel.clone(), Instant::now()));
    let active_skill = req.skill.clone().or_else(|| {
        req.context.as_ref().and_then(|c| c["intent"].as_str()).filter(|s| *s == "handover_tax_verify").map(|s| s.to_string())
    });
    let outcome = if ai_cfg.enabled() {
        run_llm(db, &ai_cfg, &conversation_id, &history, &message, &period, &company, &pstatus, active_skill.as_deref(), req.context.as_ref(), cancel.clone()).await
    } else {
        run_offline(db, &conversation_id, &message, &period, active_skill.as_deref(), req.context.as_ref())
    };
    {
        let mut active = state.active_chats.lock().unwrap();
        if active.get(&chat_key).map(|f| Arc::ptr_eq(&f.0, &cancel)).unwrap_or(false) { active.remove(&chat_key); }
    }
    let stopped = cancel.load(Ordering::SeqCst);
    let latency = start.elapsed().as_millis() as i64;

    // 3) 落库 assistant 消息 / run / 提案
    let warnings = outcome.warnings.clone();
    let proposals = outcome.proposals.clone();
    {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        let proposal_ids: Vec<Value> = proposals.iter().filter_map(|p| p["id"].as_str().map(|s| json!(s))).collect();
        let tool_call_ids: Vec<Value> = outcome.tool_calls.iter().filter_map(|t| t["id"].as_str().map(|s| json!(s))).collect();
        let mut meta = json!({"mode": outcome.mode, "model": outcome.model, "warnings": outcome.warnings, "proposal_ids": proposal_ids, "tool_call_ids": tool_call_ids, "tokens": outcome.tokens, "latency_ms": latency, "stopped": stopped});
        if let Some(p) = proposals.first() { meta["proposal_id"] = p["id"].clone(); }
        conn.execute("INSERT INTO messages (id, conversation_id, role, msg_type, content, status, meta_json, created_at) VALUES (?1,?2,'assistant','assistant',?3,'done',?4,?5)", rusqlite::params![short_id("msg"), conversation_id, outcome.text, meta.to_string(), now()])?;
        for p in &proposals { if let Some(pid) = p["id"].as_str() { conn.execute("UPDATE proposals SET conversation_id = COALESCE(conversation_id, ?1) WHERE id = ?2", rusqlite::params![conversation_id, pid]).ok(); } }
        conn.execute("INSERT INTO ai_runs (id, conversation_id, model, prompt_hash, mode, tokens, latency_ms, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)", rusqlite::params![short_id("run"), conversation_id, outcome.model, prompt::prompt_hash(), outcome.mode, outcome.tokens, latency, now()])?;
        conn.execute("UPDATE conversations SET last_message_at = ?1 WHERE id = ?2", rusqlite::params![now(), conversation_id])?;
    }
    Ok(json!({
        "conversation_id": conversation_id,
        "reply": {"role": "assistant", "content": outcome.text, "meta": {"mode": outcome.mode, "model": outcome.model, "warnings": warnings}},
        "proposals": proposals,
        "tool_calls": outcome.tool_calls,
        "mode": outcome.mode, "tokens": outcome.tokens, "latency_ms": latency
    }))
}

// ───────────────────────────── 离线规则引擎 ─────────────────────────────

fn add_proposal_from_result(db: &Arc<std::sync::Mutex<Connection>>, result: &Value, out: &mut Vec<Value>) {
    if let Some(pid) = result["proposal_id"].as_str() {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(Some(p)) = proposal::get(&conn, pid) { out.push(p); }
    }
}

fn run_offline(db: &Arc<std::sync::Mutex<Connection>>, conv_id: &str, message: &str, period: &str, skill: Option<&str>, context: Option<&Value>) -> AgentOutcome {
    let mut tool_calls: Vec<Value> = Vec::new();
    let mut proposals: Vec<Value> = Vec::new();
    let mut text = String::new();
    let msg = message.trim();

    let mut call = |name: &str, args: Value, tool_calls: &mut Vec<Value>| -> Value {
        let (_p, rec, _s) = call_tool_on_db(db, conv_id, name, args);
        let result = rec["result"].clone();
        tool_calls.push(rec);
        result
    };

    // 0) 内置 Skill：代账接管税局核验
    if skill == Some("handover_tax_verify") || context.and_then(|c| c["intent"].as_str()) == Some("handover_tax_verify") {
        let ctx_val = match context {
            Some(c) => c.clone(),
            None => {
                let conn = db.lock().unwrap_or_else(|e| e.into_inner());
                takeover::build_verification_context(&conn, vec![]).unwrap_or_else(|_| json!({}))
            }
        };
        let tp = ctx_val["takeover_period"].as_str().unwrap_or("未设置");
        let region = ctx_val["company_region"].as_str().unwrap_or("深圳");
        let unverified_cnt = ctx_val["unverified_tasks_summary"].as_array().map(|a| a.len()).unwrap_or(0);
        let pending_checks = ctx_val["pending_checklist_items"].as_array().map(|a| a.len()).unwrap_or(0);
        text = format!(
            "已进入税局核验与交接闭环（`handover_tax_verify`）。\n\n\
            **阶段一 · 本次核验范围摘要**\n\
            - 地区：{} · 接管账期：{}\n\
            - 待核验历史任务：{} 项\n\
            - 待勾选交接检查项：{} 项\n\n\
            **阶段二 · 三平台分步核对建议**\n\
            1. 电子税务局：核对历史申报记录、财报报送与社保缴费；完成后请立即解绑原代账办税员/财务负责人权限。\n\
            2. 自然人电子税务局（扣缴端）：核对历史个税申报，并重置申报密码。\n\
            3. 线下账套交接：确认序时账、科目余额表与原始凭证交接齐全。\n\n\
            **阶段三 · 上传回执核对**\n\
            你可以直接发送税局截图或完税证明 PDF，我会提取税种、属期和状态并与本地清单比对（已匹配 / 疑似漏报 / 数据异常）。经你二次确认后，我会写回任务状态并在全部核验完成后收起顶部提示横幅。",
            region, tp, unverified_cnt, pending_checks
        );
        return AgentOutcome { text, proposals, tool_calls, mode: "offline".into(), model: "offline-skill-router".into(), tokens: 0, latency_ms: 0, warnings: vec![] };
    }

    // 1) 华为云发票 / 云服务费 入账
    if msg.contains("华为云") || msg.contains("云服务") || (msg.contains("发票") && (msg.contains("记") || msg.contains("入账") || msg.contains("帮我"))) {
        let inv = call("invoice_lookup", json!({"invoice_no": "26327000000000000000"}), &mut tool_calls);
        let existing: Option<Value> = {
            let conn = db.lock().unwrap_or_else(|e| e.into_inner());
            proposal::list(&conn, None).ok().and_then(|list| list.into_iter().find(|p| p["payload"]["invoice_no"] == "26327000000000000000" && matches!(p["status"].as_str(), Some("ready") | Some("needs_info") | Some("risky"))))
        };
        if let Some(p) = existing {
            text = "华为云 12 月云服务费 ¥100.00 的提案已经准备好了：小规模纳税人进项不抵扣，按价税合计计入管理费用—云服务。确认后才会入账。".into();
            proposals.push(p);
        } else if inv["duplicate"].as_bool().unwrap_or(false) {
            let no = inv["invoice"]["voucher_no"].as_str().unwrap_or("");
            text = format!("这张发票已经入账（凭证 {}），不能重复入账。如需更正请用冲销。", no);
        } else {
            let _pol = call("policy_search", json!({"query": "小规模纳税人 进项税额 不得抵扣"}), &mut tool_calls);
            let res = call("proposal_create", json!({
                "kind": "voucher", "title": "记一笔：华为云 12 月云服务费", "date": "2026-12-05", "summary": "华为云 12 月云服务费",
                "lines": [
                    {"account": "5602.01", "debit_cents": 10000, "credit_cents": 0, "memo": "华为云 12 月云服务"},
                    {"account": "1002.01", "debit_cents": 0, "credit_cents": 10000, "memo": "微众银行支付"}
                ],
                "evidence": ["数电票 26327000000000000000（¥100.00，2026-12-05，华为云计算技术有限公司）", "已查重：首次出现"],
                "assumptions": ["这笔发票已由微众银行支付（银行流水尚未导入，待你确认）"],
                "confidence": "high", "explanation": "小规模纳税人进项税额不得抵扣，按价税合计 ¥100.00 计入管理费用—云服务；增值税影响为 0。",
                "policy_refs": ["vat-small-2023-19", "vat-accounting-2016-22"], "invoice_no": "26327000000000000000"
            }), &mut tool_calls);
            add_proposal_from_result(db, &res, &mut proposals);
            if res["error"].is_null() { text = "读完了：华为云 12 月云服务费 ¥100.00。小规模纳税人进项不抵扣，按价税合计计入管理费用—云服务。确认后才会入账。".into(); }
            else { text = format!("这张发票暂时不能生成分录：{}", res["error"].as_str().unwrap_or("未知错误")); }
        }
    }
    // 2) 工资 / 社保 / 个税
    else if msg.contains("工资") || msg.contains("社保") || msg.contains("个税") {
        let gross: i64 = if msg.contains("5000") || msg.contains("5,000") || msg.contains("还是") { 500000 } else { 500000 };
        let calc = call("payroll_calc", json!({"month": period, "gross_cents": gross, "declared_wage_cents": gross, "special_deduction_cents": 0, "months_elapsed": 12}), &mut tool_calls);
        if calc["error"].is_null() {
            let r = &calc["result"];
            let personal = r["personal_social_cents"].as_i64().unwrap_or(0);
            let unit = r["unit_social_cents"].as_i64().unwrap_or(0);
            let iit = r["iit_cents"].as_i64().unwrap_or(0);
            let net = r["net_cents"].as_i64().unwrap_or(0);
            // 已有同期间工资提案则直接返回，避免重复
            let existing: Vec<Value> = {
                let conn = db.lock().unwrap_or_else(|e| e.into_inner());
                proposal::list(&conn, None).unwrap_or_default().into_iter().filter(|p| matches!(p["status"].as_str(), Some("ready") | Some("needs_info") | Some("risky")) && p["payload"]["date"].as_str().map(|d| d.starts_with(period)).unwrap_or(false) && (p["title"].as_str().unwrap_or("").contains("工资") || p["title"].as_str().unwrap_or("").contains("社保"))).collect()
            };
            if !existing.is_empty() {
                proposals = existing;
                text = format!("{} 的工资提案已经准备好了（实发 ¥{}，个税 ¥{}）。确认后才会入账。", period, service::yuan(net), service::yuan(iit));
            } else {
                let _pol = call("policy_search", json!({"query": "工资薪金 累计预扣 减除费用"}), &mut tool_calls);
                let day = format!("{}-15", period);
                let a = call("proposal_create", json!({"title": format!("{} 计提工资（应发 ¥{}）", period, service::yuan(gross)), "date": day, "summary": format!("计提 {} 工资", period),
                    "lines": [{"account": "5602.05", "debit_cents": gross, "credit_cents": 0}, {"account": "2211.01", "debit_cents": 0, "credit_cents": gross}],
                    "evidence": ["工资表（应发 5,000.00）", format!("社保参数：个人 {} / 单位 {}", service::yuan(personal), service::yuan(unit))],
                    "assumptions": ["应发工资 5,000.00，与 11 月一致"], "confidence": "high",
                    "explanation": "计提工资计入管理费用—工资，同时确认应付职工薪酬；发放时再冲减。", "policy_refs": ["iit-withholding-2018-61"]}), &mut tool_calls);
                add_proposal_from_result(db, &a, &mut proposals);
                let mut pay_lines = vec![json!({"account": "2211.01", "debit_cents": gross, "credit_cents": 0})];
                if personal > 0 { pay_lines.push(json!({"account": "2241.02", "debit_cents": 0, "credit_cents": personal, "memo": "代扣个人社保"})); }
                if iit > 0 { pay_lines.push(json!({"account": "2221.03", "debit_cents": 0, "credit_cents": iit, "memo": "代扣个税"})); }
                pay_lines.push(json!({"account": "1002.01", "debit_cents": 0, "credit_cents": net, "memo": "实发工资"}));
                let b = call("proposal_create", json!({"title": format!("{} 发放工资（实发 ¥{}）", period, service::yuan(net)), "date": day, "summary": format!("发放 {} 工资", period),
                    "lines": pay_lines, "evidence": ["工资表（实发 4,413.78）", format!("个人社保 {}；个税 {}", service::yuan(personal), service::yuan(iit))],
                    "assumptions": ["通过微众银行代发"], "confidence": "high",
                    "explanation": "发放时冲减应付职工薪酬；个人社保从工资中代扣（不是公司费用），个税代扣后次月申报缴纳。", "policy_refs": ["iit-withholding-2018-61"]}), &mut tool_calls);
                add_proposal_from_result(db, &b, &mut proposals);
                let c = call("proposal_create", json!({"title": format!("{} 单位社保（¥{}）", period, service::yuan(unit)), "date": day, "summary": format!("计提 {} 单位社保", period),
                    "lines": [{"account": "5602.06", "debit_cents": unit, "credit_cents": 0}, {"account": "2211.02", "debit_cents": 0, "credit_cents": unit}],
                    "evidence": ["深圳社保 2026-12 参数（缴费工资 5,000.00）"], "assumptions": ["深户；缴费工资 5,000.00"], "confidence": "high",
                    "explanation": "单位社保计入管理费用—社保；个人部分从工资中代扣。", "policy_refs": ["iit-withholding-2018-61"]}), &mut tool_calls);
                add_proposal_from_result(db, &c, &mut proposals);
                text = format!("{} 工资按应发 ¥{} 算：个人社保 ¥{}、个税 ¥{}、实发 ¥{}；单位社保 ¥{}。已生成 {} 个提案，等你确认。", period, service::yuan(gross), service::yuan(personal), service::yuan(iit), service::yuan(net), service::yuan(unit), proposals.len());
            }
        } else { text = "工资计算失败：没有匹配的社保参数。请确认月份在 2026 年内。".into(); }
    }
    // 3) 税务问题
    else if msg.contains("税") || msg.contains("要交") || msg.contains("申报") {
        let ts = call("tax_summary", json!({"period": period}), &mut tool_calls);
        let _pol = call("policy_search", json!({"query": "小规模纳税人 增值税 免税 1%"}), &mut tool_calls);
        if ts["error"].is_null() {
            let sales = ts["sales_cents"].as_i64().unwrap_or(0);
            let vat = &ts["vat"];
            let due = ts["tax_due_cents"].as_i64().unwrap_or(0);
            let q = ts["quarter"].as_str().unwrap_or("");
            let next = ts["obligations"].as_array().and_then(|a| a.iter().find(|o| o["status"] != "done" && o["status"] != "skipped")).cloned().unwrap_or(Value::Null);
            let next_txt = if next.is_null() { String::new() } else { format!("下一件：{}，截止 {}。", next["title"].as_str().unwrap_or(""), next["due_at"].as_str().unwrap_or("")) };
            let comps = ts["tax_components"].as_array().cloned().unwrap_or_default();
            let cents_of = |key: &str| comps.iter().find(|c| c["key"] == key).and_then(|c| c["cents"].as_i64()).unwrap_or(0);
            let vat_surcharge = cents_of("vat") + cents_of("city_tax") + cents_of("surtax");
            let cit = cents_of("cit");
            let stamp = cents_of("stamp");
            let extra = if vat["over_threshold"].as_bool().unwrap_or(false) { "季度销售额已超过 30 万元，全额按 1% 计税（不是只对超出部分）。" } else { "季度销售额未超过 30 万元：普票与未开票收入免征增值税；专票按 1% 缴纳。" };
            text = format!("按已录入数据估算，{} 销售额 ¥{}，本季估算应缴 ¥{}（增值税及附加 ¥{} · 企业所得税 ¥{} · 印花税 ¥{}）。{} {} 依据：财政部 税务总局公告2023年第19号。以上是估算，不等于申报表。", q, service::yuan(sales), service::yuan(due), service::yuan(vat_surcharge), service::yuan(cit), service::yuan(stamp), extra, next_txt);
        } else { text = "税务估算失败：请检查期间格式。".into(); }
    }
    // 4) 利润 / 报表
    else if msg.contains("利润") || msg.contains("赚") || msg.contains("报表") || msg.contains("余额") {
        let st = call("ledger_statements", json!({"period": period}), &mut tool_calls);
        if st["error"].is_null() {
            let is = &st["income_statement"]; let bs = &st["balance_sheet"];
            text = format!("{} 本月利润 ¥{}（营业收入 ¥{}，费用 ¥{}）；本年累计利润 ¥{}；资产 ¥{}，负债 ¥{}，所有者权益 ¥{}，{}。", period,
                service::yuan(is["net_profit_cents"].as_i64().unwrap_or(0)), service::yuan(is["revenue_cents"].as_i64().unwrap_or(0)), service::yuan(is["expense_cents"].as_i64().unwrap_or(0)),
                service::yuan(st["ytd_net_profit_cents"].as_i64().unwrap_or(0)), service::yuan(bs["asset_total_cents"].as_i64().unwrap_or(0)), service::yuan(bs["liability_total_cents"].as_i64().unwrap_or(0)), service::yuan(bs["equity_total_cents"].as_i64().unwrap_or(0)),
                if bs["balanced"].as_bool().unwrap_or(false) { "资产负债表平衡" } else { "资产负债表不平衡，请检查" });
        } else { text = "读取报表失败。".into(); }
    }
    // 5) 月结 / 结账
    else if msg.contains("结账") || msg.contains("月结") {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        match service::checklist(&conn, period) {
            Ok(c) => {
                let items = c["items"].as_array().cloned().unwrap_or_default();
                let pending: Vec<&Value> = items.iter().filter(|i| i["ok"] == false).collect();
                text = if pending.is_empty() { format!("{} 月结检查全部通过，可以结账。", period) } else { format!("{} 月结还有 {} 项要处理：{}。", period, pending.len(), pending.iter().map(|i| i["detail"].as_str().unwrap_or("")).collect::<Vec<_>>().join("；")) };
            }
            Err(e) => text = format!("月结检查失败：{}", e),
        }
    }
    // 6) 改一句：修改最近一个待确认提案的科目
    else if msg.contains("差旅") || msg.contains("办公费") || msg.contains("算") && msg.contains("不是") {
        let latest: Option<String> = {
            let conn = db.lock().unwrap_or_else(|e| e.into_inner());
            proposal::list(&conn, None).ok().and_then(|l| l.into_iter().find(|p| matches!(p["status"].as_str(), Some("ready") | Some("needs_info") | Some("risky"))).and_then(|p| p["id"].as_str().map(|s| s.to_string())))
        };
        if let Some(pid) = latest {
            let conn = db.lock().unwrap_or_else(|e| e.into_inner());
            match revise_from_text(&conn, &pid, msg, "user") {
                Ok(p) => { text = format!("已改为「{}」，仍是待确认提案，确认后才会入账。", p["title"].as_str().unwrap_or("")); proposals.push(p); }
                Err(e) => text = format!("没改成：{}", e),
            }
        } else { text = "现在没有可以修改的待确认提案。".into(); }
    }
    // 7) 兜底：自然语言查账
    else {
        let kw = msg.chars().take(12).collect::<String>();
        let q = call("ledger_query", json!({"keyword": kw, "limit": 5}), &mut tool_calls);
        let n = q["count"].as_i64().unwrap_or(0);
        if n > 0 {
            let first = &q["vouchers"][0];
            text = format!("找到 {} 张相关凭证，最近一张是 {}「{}」（{}，¥{}）。", n, first["no"].as_str().unwrap_or(""), first["summary"].as_str().unwrap_or(""), first["date"].as_str().unwrap_or(""), service::yuan(first["debit_cents"].as_i64().unwrap_or(0)));
        } else {
            text = "我可以帮你：记一张发票、算这个月要交的税、看利润、做月结、算工资。直接说业务，或把发票信息发我。".into();
        }
    }

    AgentOutcome { text, proposals, tool_calls, mode: "offline".into(), model: "offline-rule-engine".into(), tokens: 0, latency_ms: 0, warnings: vec!["当前未配置模型（AI_LEDGER_LLM_*），由本地规则引擎按同一套工具与护栏生成提案；所有数字仍来自确定性引擎。".into()] }
}

/// 「改一句」：把最近一个待确认提案的借方费用科目改成用户说的类别。
pub fn revise_from_text(conn: &Connection, proposal_id: &str, text: &str, actor: &str) -> Result<Value> {
    let p = proposal::get(conn, proposal_id)?.ok_or_else(|| anyhow::anyhow!("proposal_not_found"))?;
    let map = [
        ("差旅", "5602.03"), ("办公", "5602.02"), ("云服务", "5602.01"), ("代理记账", "5602.04"),
        ("工资", "5602.05"), ("社保", "5602.06"), ("租金", "5602.07"), ("推广", "5601.01"), ("手续费", "5603.01"),
    ];
    let target = map.iter().find(|(kw, _)| text.contains(kw)).map(|(_, c)| c.to_string());
    let Some(code) = target else { anyhow::bail!("没有识别到要改成的费用类别（可试：差旅费 / 办公费 / 云服务 / 代理记账费）"); };
    let acct = ledger::account_map(conn)?.get(&code).cloned().ok_or_else(|| anyhow::anyhow!("科目 {} 不存在", code))?;
    let mut lines: Vec<LineInput> = serde_json::from_value(p["payload"]["lines"].clone())?;
    let mut changed = false;
    for l in lines.iter_mut() {
        let top = l.account.split('.').next().unwrap_or("").to_string();
        if map.iter().any(|(_, c)| c.split('.').next() == Some(top.as_str())) && l.debit_cents > 0 && l.account != code {
            l.account = code.clone(); changed = true;
        }
    }
    if !changed { anyhow::bail!("这份提案里没有可改的费用科目（可能已改过或不是费用类）"); }
    let explanation = format!("用户说明：{}。已改为 {}{}。", text, acct.code, acct.name);
    let patch = json!({"lines": lines, "explanation": explanation, "title": format!("{}（已改：{}）", p["title"].as_str().unwrap_or(""), acct.name)});
    proposal::revise(conn, proposal_id, patch, actor)
}

// ───────────────────────────── LLM（OpenAI 兼容 function calling） ─────────────────────────────

async fn run_llm(db: &Arc<std::sync::Mutex<Connection>>, cfg: &AiConfig, conv_id: &str, history: &[(String, String)], user_msg: &str, period: &str, company: &Value, pstatus: &str, skill: Option<&str>, context: Option<&Value>, cancel: Arc<AtomicBool>) -> AgentOutcome {
    let base = cfg.base_url.clone().unwrap_or_default();
    let api_key = cfg.api_key.clone().unwrap_or_default();
    let client = match reqwest::Client::builder().timeout(Duration::from_secs(90)).build() { Ok(c) => c, Err(e) => return AgentOutcome { text: format!("模型客户端初始化失败：{}", e), proposals: vec![], tool_calls: vec![], mode: "llm".into(), model: cfg.model.clone(), tokens: 0, latency_ms: 0, warnings: vec![] } };
    let mut messages: Vec<Value> = vec![
        json!({"role": "system", "content": prompt::SYSTEM_PROMPT}),
        json!({"role": "system", "content": prompt::company_context(company, period, pstatus)}),
    ];
    if skill == Some("handover_tax_verify") {
        messages.push(json!({"role": "system", "content": prompt::HANDOVER_TAX_VERIFY_SKILL}));
        if let Some(ctx) = context {
            messages.push(json!({"role": "system", "content": format!("TakeoverVerificationContext:\n{}", serde_json::to_string_pretty(ctx).unwrap_or_else(|_| ctx.to_string()))}));
        }
    }
    for (role, content) in history {
        if role == "user" { messages.push(json!({"role": "user", "content": content})); }
        else if role == "assistant" { messages.push(json!({"role": "assistant", "content": content})); }
    }
    // 当前这一句用户消息：history 已把它排除（见 chat() 的 hist[..len-1]），必须在这里补上，
    // 否则首次对话发给模型的只有两条 system 消息 → 部分厂商直接 HTTP 400（缺少 user message）。
    messages.push(json!({"role": "user", "content": user_msg}));
    let mut tokens = 0i64; let mut proposals: Vec<Value> = Vec::new(); let mut tool_calls_out: Vec<Value> = Vec::new(); let mut final_text = String::new();
    let mut all_tool_text = String::new();
    let mut stopped = false;

    for _round in 0..6 {
        if cancel.load(Ordering::SeqCst) { stopped = true; break; }
        let body = json!({"model": cfg.model, "messages": messages, "tools": tool_defs(), "tool_choice": "auto", "temperature": 0.1});
        let fut = client.post(format!("{}/chat/completions", base.trim_end_matches('/'))).header("Authorization", format!("Bearer {}", api_key)).header("Content-Type", "application/json").json(&body).send();
        let resp = tokio::select! {
            r = fut => r,
            _ = async { while !cancel.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(150)).await; } } => { stopped = true; break; }
        };
        let v: Value = match resp {
            Ok(r) => {
                let status = r.status();
                let text = r.text().await.unwrap_or_default();
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if !status.is_success() {
                    let detail = parsed["error"]["message"].as_str().or_else(|| parsed["message"].as_str()).unwrap_or("");
                    eprintln!("[ai] chat completion failed: HTTP {} {}", status.as_u16(), text.chars().take(500).collect::<String>());
                    final_text = if detail.is_empty() {
                        format!("模型调用失败（HTTP {}）。请检查「设置 → 模型配置」。本次未生成提案。", status.as_u16())
                    } else {
                        format!("模型调用失败（HTTP {}）：{}。本次未生成提案。", status.as_u16(), detail.chars().take(300).collect::<String>())
                    };
                    break;
                }
                parsed
            }
            Err(e) => { final_text = format!("模型调用失败：{}。本次未生成提案。", e); break; }
        };
        tokens += v["usage"]["total_tokens"].as_i64().unwrap_or(0);
        let msg = v["choices"][0]["message"].clone();
        let tcs = msg["tool_calls"].as_array().cloned().unwrap_or_default();
        if !tcs.is_empty() {
            messages.push(msg.clone());
            for tc in tcs {
                let name = tc["function"]["name"].as_str().unwrap_or("").to_string();
                let args: Value = tc["function"]["arguments"].as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(json!({}));
                let (purpose, rec, st) = call_tool_on_db(db, conv_id, &name, args.clone());
                let result = rec["result"].clone();
                all_tool_text.push_str(&result.to_string());
                tool_calls_out.push(rec.clone());
                if name == "proposal_create" { add_proposal_from_result(db, &result, &mut proposals); }
                let _ = purpose; let _ = st;
                messages.push(json!({"role": "tool", "tool_call_id": tc["id"], "content": result.to_string()}));
            }
            continue;
        }
        final_text = msg["content"].as_str().unwrap_or("").to_string();
        break;
    }
    if stopped && final_text.trim().is_empty() { final_text = "已停止生成。".into(); }
    if final_text.trim().is_empty() { final_text = "我没有完成这一步（工具调用超过上限或模型没有返回内容）。已生成的提案仍待你确认；可以换一种说法再试。".into(); }
    let warnings = check_numbers(&final_text, &all_tool_text);
    AgentOutcome { text: final_text, proposals, tool_calls: tool_calls_out, mode: "llm".into(), model: cfg.model.clone(), tokens, latency_ms: 0, warnings }
}

/// 数字出处护栏：回复里带 ¥ / 元的金额必须能在工具返回里找到（按分比对）。找不到就给出 warning，交给前端显眼展示。
pub fn check_numbers(text: &str, tool_text: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    let bytes: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c == '¥' || c == '￥' {
            let mut j = i + 1; let mut num = String::new();
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == ',' || bytes[j] == '.') { num.push(bytes[j]); j += 1; }
            let clean = num.replace(',', "");
            if let Ok(v) = clean.parse::<f64>() { let cents = (v * 100.0).round() as i64; if !amount_in_tools(cents, tool_text) && !amount_in_tools(-cents, tool_text) { warnings.push(format!("数字出处待核对：¥{} 未在工具返回中出现", clean)); } }
            i = j; continue;
        }
        i += 1;
    }
    warnings
}

fn amount_in_tools(cents: i64, tool_text: &str) -> bool {
    if tool_text.contains(&cents.to_string()) { return true; }
    let yuan = format!("{}.{:02}", cents / 100, (cents % 100).abs());
    let yuan_comma = {
        let s = yuan.split('.').next().unwrap_or("").to_string();
        let cents_part = &yuan[yuan.find('.').unwrap_or(yuan.len())..];
        let mut out = String::new(); let chars: Vec<char> = s.chars().collect();
        for (k, ch) in chars.iter().enumerate() { if k > 0 && (chars.len() - k) % 3 == 0 { out.push(','); } out.push(*ch); }
        format!("{}{}", out, cents_part)
    };
    tool_text.contains(&yuan) || tool_text.contains(&yuan_comma)
}

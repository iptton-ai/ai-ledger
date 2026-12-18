//! 提案引擎：AI 的所有写入都先成为 Proposal；只有确认（confirm）才过账。
//! 这里是「AI 不直接写账」的确定性闸门：校验借贷、科目、期间、重复票、小规模进项税等。
use crate::db::{append_event, now};
use crate::ledger;
use crate::models::*;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Issue {
    pub severity: String, // block | warn
    pub code: String,
    pub message: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub struct NewProposalInput {
    #[serde(default)] pub kind: String,
    pub title: String,
    #[serde(default)] pub date: String,
    #[serde(default)] pub summary: String,
    pub lines: Vec<LineInput>,
    #[serde(default)] pub evidence: Vec<Value>,
    #[serde(default)] pub assumptions: Vec<String>,
    #[serde(default)] pub questions: Vec<String>,
    #[serde(default)] pub confidence: String,
    #[serde(default)] pub explanation: String,
    #[serde(default)] pub policy_refs: Vec<String>,
    #[serde(default)] pub no_invoice_reason: Option<String>,
    #[serde(default)] pub invoice_no: Option<String>,
    /// 额外载荷（如 depreciation 的 asset_id / period、payroll 的 group_id 等），原样并入 payload。
    #[serde(flatten, default)] pub extra: serde_json::Map<String, Value>,
}

fn is_cash(code: &str) -> bool { let c = code.split('.').next().unwrap_or(code); c == "1001" || c == "1002" || c == "1012" }

/// 从分录计算影响：利润 / 现金 / 应交增值税（全部来自科目性质，不经过 LLM）。
pub fn compute_impact(conn: &Connection, lines: &[LineInput]) -> Value {
    let map = ledger::account_map(conn).unwrap_or_default();
    let mut profit = 0i64; let mut cash = 0i64; let mut vat = 0i64;
    for l in lines {
        let top = l.account.split('.').next().unwrap_or(&l.account).to_string();
        if is_cash(&top) { cash += l.debit_cents - l.credit_cents; }
        match map.get(&top).map(|a| a.kind.as_str()) {
            Some("revenue") => profit += l.credit_cents - l.debit_cents,
            Some("expense") => profit -= l.debit_cents - l.credit_cents,
            _ => {}
        }
        if top == "2221" && l.account.starts_with("2221.01") { vat += l.credit_cents - l.debit_cents; }
    }
    json!({"profit_cents": profit, "cash_cents": cash, "vat_cents": vat})
}

/// 税务与账务确定性护栏：命中 block 的提案不能确认。
pub fn guards(conn: &Connection, input: &NewProposalInput) -> Vec<Issue> {
    let mut out: Vec<Issue> = Vec::new();
    let mut push = |severity: &str, code: &str, message: String| out.push(Issue { severity: severity.into(), code: code.into(), message });
    let map = ledger::account_map(conn).unwrap_or_default();
    let is_small = conn.query_row("SELECT taxpayer_type FROM companies WHERE id = 1", [], |r| r.get::<_, String>(0)).map(|t| t == "small_scale").unwrap_or(true);

    // 1) 小规模纳税人进项税不得抵扣：禁止借记 2221.01 或名称含「进项」的科目
    if is_small {
        for l in &input.lines {
            let top = l.account.split('.').next().unwrap_or(&l.account);
            let name = map.get(&l.account).map(|a| a.name.clone()).unwrap_or_default();
            if (top == "2221" && l.debit_cents > 0) || (name.contains("进项") && l.debit_cents > 0) {
                push("block", "small_scale_input_vat", format!("小规模纳税人进项税额不得抵扣：第 {} 行借记了「{} {}」。请按价税合计计入成本费用，不要借记应交税费—应交增值税。", l.account, l.account, name));
            }
        }
    }

    // 2) 发票重复入账
    if let Some(inv_no) = input.invoice_no.as_ref() {
        if let Ok(Some((status, vid))) = conn.query_row("SELECT status, voucher_id FROM invoices WHERE invoice_no = ?1", params![inv_no], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))).optional() {
            if status == "posted" {
                let no: String = vid.clone().and_then(|v| conn.query_row("SELECT no FROM vouchers WHERE id = ?1", params![v], |r| r.get(0)).ok()).unwrap_or_default();
                push("block", "duplicate_invoice", format!("发票 {} 已经入账（凭证 {}），禁止重复入账。如需更正请用冲销/更正。", inv_no, no));
            }
        }
    }
    // 证据里出现的 20 位发票号也查重
    for ev in &input.evidence {
        let text = match ev { Value::String(s) => s.clone(), other => other.to_string() };
        if let Some(pos) = text.find("发票号码") {
            let digits: String = text[pos..].chars().filter(|c| c.is_ascii_digit()).take(20).collect();
            if digits.len() >= 20 {
                let posted_vid: Option<String> = conn.query_row("SELECT voucher_id FROM invoices WHERE invoice_no = ?1 AND status = 'posted'", params![digits], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
                if let Some(vid) = posted_vid {
                    let no: String = conn.query_row("SELECT no FROM vouchers WHERE id = ?1", params![vid], |r| r.get(0)).unwrap_or_default();
                    push("block", "duplicate_invoice", format!("发票 {} 已经入账（凭证 {}），禁止重复入账。", digits, no));
                }
            }
        }
    }

    // 3) 期间已结账
    if input.date.len() >= 7 {
        let period = &input.date[0..7];
        if ledger::period_status(conn, period) == "closed" {
            push("block", "period_closed", format!("{} 已结账，不能过账；请先重开期间或改记到开放期间。", period));
        }
    }

    // 4) 依据：必须有 evidence 或明确无票原因
    if input.evidence.is_empty() && input.no_invoice_reason.as_deref().unwrap_or("").trim().is_empty() {
        push("block", "evidence_required", "每张凭证必须有依据（发票/流水/工资表）或明确标记无票原因。".into());
    }

    // 5) 收入未见销项税：提醒（免税需说明）
    let revenue_credit: i64 = input.lines.iter().filter(|l| map.get(l.account.split('.').next().unwrap_or(&l.account)).map(|a| a.kind.as_str()) == Some("revenue")).map(|l| l.credit_cents - l.debit_cents).sum();
    let vat_credit: i64 = input.lines.iter().filter(|l| l.account.starts_with("2221.01")).map(|l| l.credit_cents - l.debit_cents).sum();
    if revenue_credit > 0 && vat_credit <= 0 {
        push("warn", "revenue_without_vat", "确认收入但未见应交增值税（2221.01）。若属小规模季度≤30万普票免税，也应先价税分离计提，季末将免征增值税转入营业外收入；请在说明中写明依据。".into());
    }

    // 6) 往来款转实收资本需提醒
    let has_capital_credit = input.lines.iter().any(|l| l.account == "3001" && l.credit_cents > 0);
    let has_shareholder_debit = input.lines.iter().any(|l| l.account.starts_with("2241") && l.debit_cents > 0);
    if has_capital_credit && has_shareholder_debit {
        push("warn", "shareholder_to_capital", "将股东往来款转实收资本需有股东决定/增资依据并办理工商变更；请确认已取得依据。".into());
    }

    // 7) 单位社保直接走银行，未通过应付职工薪酬
    let has_unit_si_expense = input.lines.iter().any(|l| l.account.starts_with("5602.06") && l.debit_cents > 0);
    let has_payroll_payable = input.lines.iter().any(|l| l.account.starts_with("2211") && l.credit_cents > 0);
    if has_unit_si_expense && !has_payroll_payable {
        push("warn", "social_via_payable", "单位社保建议先计提：借 管理费用—社保，贷 应付职工薪酬—单位社保；缴纳时再冲减应付职工薪酬。".into());
    }

    out
}

fn now_id() -> String { format!("prop_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]) }

pub fn create(conn: &Connection, input: NewProposalInput, source: &str, conversation_id: Option<&str>) -> Result<Value> {
    let mut input = input;
    if input.kind.is_empty() { input.kind = "voucher".into(); }
    if input.confidence.is_empty() { input.confidence = "medium".into(); }
    let line_errors = ledger::validate_lines(conn, &input.lines, &input.date);
    if !line_errors.is_empty() { bail!("invalid_entry: {}", line_errors.join("；")); }
    let issues = guards(conn, &input);
    let blocked = issues.iter().any(|i| i.severity == "block");
    let status = if blocked { "blocked" } else if !input.questions.is_empty() { "needs_info" } else { "ready" };
    let id = now_id(); let ts = now();
    let impact = compute_impact(conn, &input.lines);
    let mut payload = json!({
        "kind": input.kind, "title": input.title, "date": input.date, "summary": input.summary,
        "lines": input.lines, "evidence": input.evidence, "assumptions": input.assumptions,
        "questions": input.questions, "confidence": input.confidence, "explanation": input.explanation,
        "policy_refs": input.policy_refs, "no_invoice_reason": input.no_invoice_reason,
        "invoice_no": input.invoice_no, "impact": impact
    });
    if let Some(obj) = payload.as_object_mut() {
        for (k, v) in &input.extra { if k != "impact" { obj.insert(k.clone(), v.clone()); } }
    }
    conn.execute("INSERT INTO proposals (id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,1,?12,?13,?13)",
        params![id, input.kind, status, input.title, payload.to_string(), serde_json::to_string(&input.evidence)?, input.confidence, source, input.explanation, serde_json::to_string(&input.policy_refs)?, serde_json::to_string(&issues)?, conversation_id, ts])?;
    conn.execute("INSERT INTO proposal_versions (proposal_id, version, payload_json, created_at) VALUES (?1,1,?2,?3)", params![id, payload.to_string(), ts])?;
    if let Some(inv) = input.invoice_no.as_ref() {
        conn.execute("UPDATE invoices SET proposal_id = ?1 WHERE invoice_no = ?2 AND status = 'parsed'", params![id, inv]).ok();
    }
    append_event(conn, source, "proposal.create", "proposal", &id, &json!({"title": input.title, "status": status, "blocked": blocked}))?;
    get(conn, &id)?.ok_or_else(|| anyhow!("proposal_not_found"))
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let mut stmt = conn.prepare("SELECT id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at, decided_at, decided_by, voucher_id, voucher_ids_json FROM proposals WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![id], row_to_json)?;
    let mut v = rows.next().and_then(|r| r.ok());
    if let Some(val) = v.as_mut() { enrich_voucher_no(conn, val); }
    Ok(v)
}

fn enrich_voucher_no(conn: &Connection, v: &mut Value) {
    if let Some(vid) = v["voucher_id"].as_str() {
        if let Ok(no) = conn.query_row("SELECT no FROM vouchers WHERE id = ?1", params![vid], |r| r.get::<_, String>(0)) {
            v["voucher_no"] = json!(no);
        }
    }
}

fn row_to_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let payload: String = r.get(4)?; let evidence: String = r.get(5)?; let policy_refs: String = r.get(9)?; let guards: String = r.get(10)?; let vids: String = r.get(18)?;
    let payload_v: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    Ok(json!({
        "id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)?,
        "title": r.get::<_, String>(3)?, "payload": payload_v, "evidence": serde_json::from_str::<Value>(&evidence).unwrap_or(json!([])),
        "confidence": r.get::<_, String>(6)?, "source": r.get::<_, String>(7)?, "explanation": r.get::<_, String>(8)?,
        "policy_refs": serde_json::from_str::<Value>(&policy_refs).unwrap_or(json!([])),
        "guards": serde_json::from_str::<Value>(&guards).unwrap_or(json!([])),
        "version": r.get::<_, i64>(11)?, "conversation_id": r.get::<_, Option<String>>(12)?,
        "created_at": r.get::<_, String>(13)?, "updated_at": r.get::<_, String>(14)?,
        "decided_at": r.get::<_, Option<String>>(15)?, "decided_by": r.get::<_, Option<String>>(16)?,
        "voucher_id": r.get::<_, Option<String>>(17)?, "voucher_ids": serde_json::from_str::<Value>(&vids).unwrap_or(json!([])),
    }))
}

pub fn list(conn: &Connection, status_filter: Option<&str>) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    let sql = if status_filter.is_some() { "SELECT id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at, decided_at, decided_by, voucher_id, voucher_ids_json FROM proposals WHERE status = ?1 ORDER BY created_at DESC LIMIT 100" } else { "SELECT id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at, decided_at, decided_by, voucher_id, voucher_ids_json FROM proposals ORDER BY created_at DESC LIMIT 100" };
    let mut stmt = conn.prepare(sql)?;
    if let Some(s) = status_filter { for r in stmt.query_map(params![s], row_to_json)? { out.push(r?); } }
    else { for r in stmt.query_map([], row_to_json)? { out.push(r?); } }
    for v in out.iter_mut() { enrich_voucher_no(conn, v); }
    Ok(out)
}

pub fn confirm(conn: &mut Connection, id: &str, actor: &str) -> Result<Voucher> {
    let row = get(conn, id)?.ok_or_else(|| anyhow!("proposal_not_found"))?;
    let status = row["status"].as_str().unwrap_or("");
    if !["ready", "risky"].contains(&status) { bail!("proposal_not_ready: 提案状态为 {}，不能确认入账", status); }
    let payload = &row["payload"];
    let input: NewProposalInput = serde_json::from_value(payload.clone()).map_err(|e| anyhow!("invalid_payload: {}", e))?;
    let issues = guards(conn, &input);
    if let Some(b) = issues.iter().find(|i| i.severity == "block") { bail!("guard_blocked: {} [{}]", b.message, b.code); }
    let evidence: Vec<Value> = payload["evidence"].as_array().cloned().unwrap_or_default();
    let nv = NewVoucher { date: input.date.clone(), summary: input.summary.clone(), lines: input.lines.clone(), evidence, no_invoice_reason: input.no_invoice_reason.clone(), source: Some("proposal".into()), proposal_id: Some(id.to_string()) };
    let voucher = ledger::post_voucher(conn, nv, actor)?;
    conn.execute("UPDATE proposals SET status = 'posted', decided_at = ?1, decided_by = ?2, voucher_id = ?3, voucher_ids_json = ?4, updated_at = ?1 WHERE id = ?5",
        params![now(), actor, voucher.id, json!([voucher.id]).to_string(), id])?;
    // 确认后的业务钩子：折旧 / 摊销等把入账结果回写到业务台账（失败则整体回滚由调用方处理）。
    crate::assets::after_confirm(conn, id, &input.kind, payload, &voucher.id, &voucher.no)?;
    if let Some(inv) = input.invoice_no.as_ref() {
        conn.execute("UPDATE invoices SET status = 'posted', voucher_id = ?1, proposal_id = ?2 WHERE invoice_no = ?3", params![voucher.id, id, inv]).ok();
    }
    append_event(conn, actor, "proposal.confirm", "proposal", id, &json!({"voucher_id": voucher.id, "no": voucher.no}))?;
    Ok(voucher)
}

pub fn reject(conn: &Connection, id: &str, actor: &str, reason: &str) -> Result<Value> {
    let row = get(conn, id)?.ok_or_else(|| anyhow!("proposal_not_found"))?;
    let status = row["status"].as_str().unwrap_or("");
    if !["needs_info", "ready", "risky", "blocked"].contains(&status) { bail!("invalid_state: 状态 {} 不能拒绝", status); }
    conn.execute("UPDATE proposals SET status = 'rejected', decided_at = ?1, decided_by = ?2, updated_at = ?1 WHERE id = ?3", params![now(), actor, id])?;
    append_event(conn, actor, "proposal.reject", "proposal", id, &json!({"reason": reason}))?;
    get(conn, id)?.ok_or_else(|| anyhow!("proposal_not_found"))
}

/// 修改提案（改一句）：保留旧版本，重新计算影响与护栏。
pub fn revise(conn: &Connection, id: &str, patch: Value, actor: &str) -> Result<Value> {
    let row = get(conn, id)?.ok_or_else(|| anyhow!("proposal_not_found"))?;
    let status = row["status"].as_str().unwrap_or("");
    if !["needs_info", "ready", "risky", "blocked"].contains(&status) { bail!("invalid_state: 状态 {} 不能修改", status); }
    let mut payload = row["payload"].clone();
    if let Some(obj) = payload.as_object_mut() {
        if let Some(patch_obj) = patch.as_object() {
            for (k, v) in patch_obj { obj.insert(k.clone(), v.clone()); }
        }
    }
    let input: NewProposalInput = serde_json::from_value(payload.clone()).map_err(|e| anyhow!("invalid_payload: {}", e))?;
    let line_errors = ledger::validate_lines(conn, &input.lines, &input.date);
    if !line_errors.is_empty() { bail!("invalid_entry: {}", line_errors.join("；")); }
    let issues = guards(conn, &input);
    let blocked = issues.iter().any(|i| i.severity == "block");
    let new_status = if blocked { "blocked" } else if !input.questions.is_empty() { "needs_info" } else { "ready" };
    let impact = compute_impact(conn, &input.lines);
    let mut payload = payload; payload["impact"] = impact; payload["lines"] = serde_json::to_value(&input.lines)?;
    let version: i64 = row["version"].as_i64().unwrap_or(1) + 1;
    let ts = now();
    let new_title: String = payload["title"].as_str().map(|s| s.to_string()).unwrap_or_else(|| row["title"].as_str().unwrap_or("").to_string());
    conn.execute("UPDATE proposals SET status = ?1, payload_json = ?2, guard_json = ?3, version = ?4, updated_at = ?5, explanation = ?6, title = ?7 WHERE id = ?8",
        params![new_status, payload.to_string(), serde_json::to_string(&issues)?, version, ts, input.explanation, new_title, id])?;
    conn.execute("INSERT INTO proposal_versions (proposal_id, version, payload_json, created_at) VALUES (?1,?2,?3,?4)", params![id, version, payload.to_string(), ts])?;
    append_event(conn, actor, "proposal.revise", "proposal", id, &json!({"version": version, "status": new_status}))?;
    get(conn, id)?.ok_or_else(|| anyhow!("proposal_not_found"))
}

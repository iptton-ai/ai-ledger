use crate::ai::{self, ChatRequest};
use crate::db;
use crate::ledger;
use crate::models::*;
use crate::policy;
use crate::prompt;
use crate::proposal;
use crate::service;
use crate::tax;
use crate::AppState;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashMap;

pub struct ApiError { pub status: StatusCode, pub code: String, pub message: String }

impl ApiError {
    pub fn new(status: StatusCode, code: &str, message: impl Into<String>) -> Self { Self { status, code: code.to_string(), message: message.into() } }
    pub fn bad(code: &str, message: impl Into<String>) -> Self { Self::new(StatusCode::BAD_REQUEST, code, message) }
    pub fn not_found(code: &str, message: impl Into<String>) -> Self { Self::new(StatusCode::NOT_FOUND, code, message) }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error": self.message, "code": self.code}))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self { Self::new(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e.to_string()) }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self { Self::new(StatusCode::INTERNAL_SERVER_ERROR, "json_error", e.to_string()) }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        let msg = e.to_string();
        let (code, rest) = match msg.split_once(": ") { Some((c, r)) if c.chars().all(|ch| ch.is_ascii_lowercase() || ch == '_') => (c.to_string(), r.to_string()), _ => ("error".to_string(), msg.clone()) };
        let status = match code.as_str() {
            "proposal_not_found" | "voucher_not_found" => StatusCode::NOT_FOUND,
            "period_closed" | "already_closed" | "not_closed" | "already_reversed" | "proposal_not_ready" | "invalid_state" | "pending_proposals" => StatusCode::CONFLICT,
            "invalid_entry" | "guard_blocked" | "evidence_required" | "invalid_payload" | "reason_required" | "invalid_arguments" => StatusCode::UNPROCESSABLE_ENTITY,
            _ => StatusCode::BAD_REQUEST,
        };
        Self { status, code, message: rest }
    }
}

type ApiResult<T> = Result<T, ApiError>;

pub fn router(state: AppState) -> Router {
    let static_dir = state.static_dir.clone();
    let index = static_dir.join("index.html");
    Router::new()
        .route("/api/health", get(health))
        .route("/api/bootstrap", get(bootstrap))
        .route("/api/dashboard", get(dashboard))
        .route("/api/accounts", get(accounts))
        .route("/api/vouchers", get(vouchers))
        .route("/api/vouchers/{id}", get(voucher_detail))
        .route("/api/vouchers/{id}/reverse", post(reverse_voucher))
        .route("/api/statements", get(statements))
        .route("/api/account-ledger", get(account_ledger))
        .route("/api/tax/summary", get(tax_summary))
        .route("/api/close/checklist", get(close_checklist))
        .route("/api/close", post(close_period))
        .route("/api/reopen", post(reopen_period))
        .route("/api/proposals", get(proposals))
        .route("/api/proposals/{id}", get(proposal_detail))
        .route("/api/proposals/{id}/confirm", post(confirm_proposal))
        .route("/api/proposals/{id}/reject", post(reject_proposal))
        .route("/api/proposals/{id}/revise", post(revise_proposal))
        .route("/api/invoices", get(invoices))
        .route("/api/policies", get(policies))
        .route("/api/obligations", get(obligations))
        .route("/api/obligations/{id}", post(update_obligation))
        .route("/api/conversations", get(conversations))
        .route("/api/conversations/{id}", get(conversation_detail))
        .route("/api/chat", post(chat))
        .route("/api/events", get(events))
        .route("/api/audit/verify", get(audit_verify))
        .with_state(state)
        .fallback_service(tower_http::services::ServeDir::new(&static_dir).fallback(tower_http::services::ServeFile::new(index)))
}

fn qp(q: &HashMap<String, String>, key: &str) -> Option<String> { q.get(key).cloned().filter(|s| !s.trim().is_empty()) }

async fn health(State(st): State<AppState>) -> Json<Value> {
    let conn = st.db.lock().unwrap();
    let ok: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap_or(0);
    Json(json!({"ok": true, "service": "ai-ledger", "version": env!("CARGO_PKG_VERSION"), "vouchers": ok, "ai_mode": if st.ai.enabled() { "llm" } else { "offline" }, "model": st.ai.model, "prompt_version": prompt::PROMPT_VERSION, "prompt_hash": prompt::prompt_hash()}))
}

async fn bootstrap(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    let company = conn.query_row("SELECT name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, employee_count, fiscal_year, accountant_json FROM companies WHERE id = 1", [], |r| Ok(json!({
        "name": r.get::<_, String>(0)?, "tax_no": r.get::<_, String>(1)?, "taxpayer_type": r.get::<_, String>(2)?,
        "standard": r.get::<_, String>(3)?, "region": r.get::<_, String>(4)?, "city": r.get::<_, Option<String>>(5)?,
        "district": r.get::<_, Option<String>>(6)?, "authority": r.get::<_, Option<String>>(7)?,
        "social_unit": r.get::<_, Option<String>>(8)?, "employee_count": r.get::<_, Option<i64>>(9)?,
        "fiscal_year": r.get::<_, i64>(10)?, "accountant": serde_json::from_str::<Value>(&r.get::<_, Option<String>>(11)?.unwrap_or_else(|| "null".into())).unwrap_or(Value::Null)
    })))?;
    Ok(Json(json!({
        "company": company, "period": period, "periods": ledger::list_periods(&conn)?,
        "accounts": ledger::accounts(&conn)?,
        "ai": {"mode": if st.ai.enabled() { "llm" } else { "offline" }, "model": st.ai.model, "prompt_version": prompt::PROMPT_VERSION, "prompt_hash": prompt::prompt_hash()},
        "today": db::today(),
    })))
}

async fn dashboard(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    Ok(Json(service::dashboard(&conn, &period)?))
}

async fn accounts(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    Ok(Json(json!({"accounts": ledger::accounts(&conn)?})))
}

async fn vouchers(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period");
    let limit: i64 = qp(&q, "limit").and_then(|s| s.parse().ok()).unwrap_or(100).min(500);
    let list = ledger::list_vouchers(&conn, period.as_deref(), limit)?;
    Ok(Json(json!({"vouchers": list, "count": list.len()})))
}

async fn voucher_detail(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let v = ledger::get_voucher(&conn, &id)?.ok_or_else(|| ApiError::not_found("voucher_not_found", "凭证不存在"))?;
    let mut stmt = conn.prepare("SELECT id, at, actor, action, entity_id, detail_json FROM events WHERE entity = 'voucher' AND entity_id = ?1 ORDER BY id ASC")?;
    let evs: Vec<Value> = stmt.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "at": r.get::<_, String>(1)?, "actor": r.get::<_, String>(2)?, "action": r.get::<_, String>(3)?, "detail": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(Value::Null)})))?.filter_map(|r| r.ok()).collect();
    let proposal = if let Some(pid) = v.proposal_id.clone() { proposal::get(&conn, &pid)? } else { None };
    Ok(Json(json!({"voucher": v, "events": evs, "proposal": proposal})))
}

async fn reverse_voucher(State(st): State<AppState>, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let mut conn = st.db.lock().unwrap();
    let reason = body["reason"].as_str().unwrap_or("");
    let date = body["date"].as_str().filter(|s| !s.is_empty());
    let v = ledger::reverse_voucher(&mut conn, &id, date, reason, "user")?;
    Ok(Json(json!({"ok": true, "voucher": v})))
}

async fn statements(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    let is = ledger::income_statement(&conn, &period)?;
    let bs = ledger::balance_sheet(&conn, &period)?;
    let cf = ledger::cash_flow(&conn, &period)?;
    let tb = ledger::trial_balance(&conn, &ledger::month_end(&period))?;
    let ytd = ledger::ytd_net_profit(&conn, &period)?;
    let prev = ledger::prev_period(&period);
    let prev_is = ledger::income_statement(&conn, &prev).ok();
    Ok(Json(json!({"period": period, "income_statement": is, "balance_sheet": bs, "cash_flow": cf, "trial_balance": tb, "ytd_net_profit_cents": ytd, "prev_period": prev, "prev_income_statement": prev_is})))
}

async fn account_ledger(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let code = qp(&q, "code").ok_or_else(|| ApiError::bad("missing_code", "缺少科目代码"))?;
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    Ok(Json(ledger::account_ledger(&conn, &code, &period)?))
}

async fn tax_summary(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    let special = qp(&q, "special_cents").and_then(|s| s.parse::<i64>().ok());
    let unissued = qp(&q, "unissued_cents").and_then(|s| s.parse::<i64>().ok());
    Ok(Json(service::tax_summary(&conn, &period, special, unissued)?))
}

async fn close_checklist(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    Ok(Json(service::checklist(&conn, &period)?))
}

async fn close_period(State(st): State<AppState>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let mut conn = st.db.lock().unwrap();
    let period = body["period"].as_str().unwrap_or("").to_string();
    let r = ledger::close_period(&mut conn, &period, "user")?;
    Ok(Json(r))
}

async fn reopen_period(State(st): State<AppState>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let mut conn = st.db.lock().unwrap();
    let period = body["period"].as_str().unwrap_or("").to_string();
    let reason = body["reason"].as_str().unwrap_or("");
    let r = ledger::reopen_period(&mut conn, &period, reason, "user")?;
    Ok(Json(r))
}

async fn proposals(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let status = qp(&q, "status");
    let list = proposal::list(&conn, status.as_deref())?;
    Ok(Json(json!({"proposals": list, "count": list.len()})))
}

async fn proposal_detail(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let p = proposal::get(&conn, &id)?.ok_or_else(|| ApiError::not_found("proposal_not_found", "提案不存在"))?;
    Ok(Json(p))
}

async fn confirm_proposal(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let mut conn = st.db.lock().unwrap();
    let v = proposal::confirm(&mut conn, &id, "user")?;
    let p = proposal::get(&conn, &id)?;
    Ok(Json(json!({"ok": true, "voucher": v, "proposal": p})))
}

async fn reject_proposal(State(st): State<AppState>, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let p = proposal::reject(&conn, &id, "user", body["reason"].as_str().unwrap_or(""))?;
    Ok(Json(json!({"ok": true, "proposal": p})))
}

async fn revise_proposal(State(st): State<AppState>, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let p = if let Some(text) = body["text"].as_str() {
        ai::revise_from_text(&conn, &id, text, "user")?
    } else if body.get("patch").is_some() {
        proposal::revise(&conn, &id, body["patch"].clone(), "user")?
    } else {
        return Err(ApiError::bad("invalid_arguments", "需要 text 或 patch"));
    };
    Ok(Json(json!({"ok": true, "proposal": p})))
}

async fn invoices(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let mut stmt = conn.prepare("SELECT id, invoice_no, invoice_type, invoice_date, seller, buyer, buyer_tax_no, amount_cents, tax_cents, total_cents, verify_status, status, voucher_id, proposal_id FROM invoices ORDER BY invoice_date DESC")?;
    let list: Vec<Value> = stmt.query_map([], |r| Ok(json!({
        "id": r.get::<_, String>(0)?, "invoice_no": r.get::<_, String>(1)?, "invoice_type": r.get::<_, String>(2)?, "invoice_date": r.get::<_, String>(3)?,
        "seller": r.get::<_, String>(4)?, "buyer": r.get::<_, String>(5)?, "buyer_tax_no": r.get::<_, Option<String>>(6)?,
        "amount_cents": r.get::<_, i64>(7)?, "tax_cents": r.get::<_, i64>(8)?, "total_cents": r.get::<_, i64>(9)?,
        "verify_status": r.get::<_, String>(10)?, "status": r.get::<_, String>(11)?, "voucher_id": r.get::<_, Option<String>>(12)?, "proposal_id": r.get::<_, Option<String>>(13)?
    })))?.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({"invoices": list})))
}

async fn policies(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let list = match qp(&q, "q") { Some(k) => policy::search(&conn, &k)?, None => policy::list(&conn)? };
    Ok(Json(json!({"policies": list})))
}

async fn obligations(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    let qk = tax::quarter_key(&period);
    Ok(Json(json!({"obligations": service::obligations_for(&conn, &period, &qk)?})))
}

async fn update_obligation(State(st): State<AppState>, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let status = body["status"].as_str().unwrap_or("pending");
    if !["pending", "doing", "done", "skipped"].contains(&status) { return Err(ApiError::bad("invalid_state", "无效状态")); }
    let note = body["note"].as_str().unwrap_or("");
    let n = conn.execute("UPDATE tax_obligations SET status = ?1, note = ?2, updated_at = ?3 WHERE id = ?4", rusqlite::params![status, note, db::now(), id])?;
    if n == 0 { return Err(ApiError::not_found("not_found", "义务不存在")); }
    db::append_event(&conn, "user", "obligation.update", "obligation", &id, &json!({"status": status, "note": note}))?;
    Ok(Json(json!({"ok": true})))
}

async fn conversations(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let mut stmt = conn.prepare("SELECT c.id, c.title, c.state, c.period, c.created_at, c.last_message_at, (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_msg, (SELECT COUNT(*) FROM proposals p WHERE p.conversation_id = c.id AND p.status IN ('needs_info','ready','risky')) AS pending FROM conversations c ORDER BY c.last_message_at DESC LIMIT 50")?;
    let list: Vec<Value> = stmt.query_map([], |r| Ok(json!({"id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "state": r.get::<_, String>(2)?, "period": r.get::<_, Option<String>>(3)?, "created_at": r.get::<_, String>(4)?, "last_message_at": r.get::<_, String>(5)?, "last_message": r.get::<_, Option<String>>(6)?, "pending": r.get::<_, i64>(7)?})))?.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({"conversations": list})))
}

async fn conversation_detail(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let conv = conn.query_row("SELECT id, title, state, period, created_at, last_message_at FROM conversations WHERE id = ?1", rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "state": r.get::<_, String>(2)?, "period": r.get::<_, Option<String>>(3)?, "created_at": r.get::<_, String>(4)?, "last_message_at": r.get::<_, String>(5)?}))).map_err(|_| ApiError::not_found("not_found", "对话不存在"))?;
    let mut stmt = conn.prepare("SELECT id, role, msg_type, content, meta_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")?;
    let messages: Vec<Value> = stmt.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "role": r.get::<_, String>(1)?, "msg_type": r.get::<_, String>(2)?, "content": r.get::<_, String>(3)?, "meta": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(Value::Null), "created_at": r.get::<_, String>(5)?})))?.filter_map(|r| r.ok()).collect();
    let mut stmt2 = conn.prepare("SELECT id, name, purpose, args_json, result_json, status, duration_ms, created_at FROM tool_calls WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")?;
    let tools: Vec<Value> = stmt2.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "purpose": r.get::<_, String>(2)?, "args": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or(Value::Null), "result": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(Value::Null), "status": r.get::<_, String>(5)?, "duration_ms": r.get::<_, i64>(6)?, "created_at": r.get::<_, String>(7)?})))?.filter_map(|r| r.ok()).collect();
    let mut stmt3 = conn.prepare("SELECT id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at, decided_at, decided_by, voucher_id, voucher_ids_json FROM proposals WHERE conversation_id = ?1 ORDER BY created_at ASC")?;
    let proposals: Vec<Value> = stmt3.query_map(rusqlite::params![id], |r| { let payload: String = r.get(4)?; Ok(json!({"id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)?, "title": r.get::<_, String>(3)?, "payload": serde_json::from_str::<Value>(&payload).unwrap_or(Value::Null), "evidence": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])), "confidence": r.get::<_, String>(6)?, "source": r.get::<_, String>(7)?, "explanation": r.get::<_, String>(8)?, "policy_refs": serde_json::from_str::<Value>(&r.get::<_, String>(9)?).unwrap_or(json!([])), "guards": serde_json::from_str::<Value>(&r.get::<_, String>(10)?).unwrap_or(json!([])), "version": r.get::<_, i64>(11)?, "conversation_id": r.get::<_, Option<String>>(12)?, "created_at": r.get::<_, String>(13)?, "updated_at": r.get::<_, String>(14)?, "decided_at": r.get::<_, Option<String>>(15)?, "decided_by": r.get::<_, Option<String>>(16)?, "voucher_id": r.get::<_, Option<String>>(17)?, "voucher_ids": serde_json::from_str::<Value>(&r.get::<_, String>(18)?).unwrap_or(json!([]))})) })?.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({"conversation": conv, "messages": messages, "tool_calls": tools, "proposals": proposals})))
}

async fn chat(State(st): State<AppState>, Json(req): Json<ChatRequest>) -> ApiResult<Json<Value>> {
    let st2 = st.clone();
    let out = ai::chat(&st2, req).await?;
    Ok(Json(out))
}

async fn events(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    let limit: i64 = qp(&q, "limit").and_then(|s| s.parse().ok()).unwrap_or(50).min(500);
    let mut stmt = conn.prepare("SELECT id, at, actor, action, entity, entity_id, detail_json, hash FROM events ORDER BY id DESC LIMIT ?1")?;
    let list: Vec<Value> = stmt.query_map(rusqlite::params![limit], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "at": r.get::<_, String>(1)?, "actor": r.get::<_, String>(2)?, "action": r.get::<_, String>(3)?, "entity": r.get::<_, String>(4)?, "entity_id": r.get::<_, String>(5)?, "detail": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(Value::Null), "hash": r.get::<_, String>(7)?})))?.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({"events": list, "chain_ok": db::verify_event_chain(&conn)?})))
}

async fn audit_verify(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let conn = st.db.lock().unwrap();
    Ok(Json(json!({"ok": db::verify_event_chain(&conn)?})))
}

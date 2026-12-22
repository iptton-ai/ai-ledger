use crate::agency::{self, DispatchFileInput};
use crate::ai::{self, AiConfig, ChatRequest};
use crate::assets::{self, AssetInput, PrepaidInput};
use crate::backup;
use crate::bank;
use crate::eval;
use crate::invoice;
use crate::payroll::{self, EmployeeInput};
use crate::plan::{self, BudgetInput, ScenarioChange};
use crate::taxpacket::{self, FlowInput, ReceiptInput};
use crate::db;
use crate::dsh;
use crate::ledger;
use crate::models::*;
use crate::policy;
use crate::prompt;
use crate::proposal;
use crate::proposal::NewProposalInput;
use crate::reconcile;
use crate::service;
use crate::settlement;
use crate::takeover;
use crate::tax;
use crate::tenant::{CreateCompanyInput, TenantContext, UpdateCompanyInput};
use crate::AppState;
use axum::extract::{FromRequestParts, Path, Query, Request, State};
use axum::extract::DefaultBodyLimit;
use axum::body::Bytes;
use axum::http::request::Parts;
use axum::http::{HeaderValue, Method};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashMap;
use tower_http::cors::{AllowHeaders, AllowOrigin, CorsLayer};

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
            "proposal_not_found" | "voucher_not_found" | "conversation_not_found" | "message_not_found" | "company_not_found" => StatusCode::NOT_FOUND,
            "period_closed" | "already_closed" | "not_closed" | "already_reversed" | "proposal_not_ready" | "invalid_state" | "pending_proposals" | "duplicate_tax_no" | "company_archived" | "last_active_company" => StatusCode::CONFLICT,
            "invalid_entry" | "guard_blocked" | "evidence_required" | "invalid_payload" | "reason_required" | "invalid_arguments" | "tenant_integrity_error" => StatusCode::UNPROCESSABLE_ENTITY,
            _ => StatusCode::BAD_REQUEST,
        };
        Self { status, code, message: rest }
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// 获取 DB 连接锁；若前一次请求在持锁期间发生 panic 导致锁毒化，记录告警并恢复继续服务，避免整个服务永久不可用。
fn lock_db(st: &AppState) -> std::sync::MutexGuard<'_, rusqlite::Connection> {
    st.db.lock().unwrap_or_else(|e| {
        eprintln!("[warn] db mutex poisoned, recovering");
        e.into_inner()
    })
}

fn lock_tenant(tenant: &TenantContext) -> std::sync::MutexGuard<'_, rusqlite::Connection> {
    tenant.db.lock().unwrap_or_else(|e| {
        eprintln!("[warn] tenant db mutex poisoned ({}), recovering", tenant.company_id);
        e.into_inner()
    })
}

/// 租户上下文 Extractor：由 `resolve_tenant` 中间件注入。
struct Tenant(TenantContext);

impl<S> FromRequestParts<S> for Tenant
where
    S: Send + Sync,
{
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        parts
            .extensions
            .get::<TenantContext>()
            .cloned()
            .map(Tenant)
            .ok_or_else(|| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "missing_tenant", "缺少公司上下文"))
    }
}

/// 是否为不随公司切换的全局 API 路径（健康检查、全局公司目录、DSH 网关、共享 AI 配置、离线评测）。
fn is_global_api_path(path: &str) -> bool {
    path == "/api/health"
        || path == "/api/agency"
        || path.starts_with("/api/agency/")
        || path == "/api/dsh"
        || path.starts_with("/api/dsh/")
        || path == "/api/settings/ai"
        || path.starts_with("/api/settings/ai/")
        || path == "/api/eval"
        || path.starts_with("/api/eval/")
}

/// 多公司物理隔离与防串账中间件：
/// 1. 解析 `/api/c/{company_id}/...` 前缀（并安全重写内部 URI 为 `/api/...`）或 `X-Company-Id` 请求头；
/// 2. 同时存在且不一致 → 立即 400 `company_mismatch` 拦截；
/// 3. 归档公司拦截所有写方法 → 409 `company_archived`；
/// 4. 强制回显响应头 `X-Company-Id` / `X-Company-Tax-No` 供前端二次防串账校验。
async fn resolve_tenant(State(st): State<AppState>, mut req: Request, next: Next) -> Response {
    let orig_path = req.uri().path().to_string();
    if !orig_path.starts_with("/api/") && orig_path != "/api" {
        return next.run(req).await;
    }
    if is_global_api_path(&orig_path) {
        return next.run(req).await;
    }

    let mut path_cid: Option<String> = None;
    if let Some(rest) = orig_path.strip_prefix("/api/c/") {
        let (cid, tail) = match rest.split_once('/') {
            Some((c, t)) => (c, format!("/api/{}", t)),
            None => (rest, "/api".to_string()),
        };
        if cid.is_empty() {
            return ApiError::bad("company_not_found", "公司 ID 不能为空").into_response();
        }
        path_cid = Some(cid.to_string());
        let new_pq = match req.uri().query() {
            Some(q) => format!("{}?{}", tail, q),
            None => tail,
        };
        match new_pq.parse::<axum::http::Uri>() {
            Ok(uri) => *req.uri_mut() = uri,
            Err(_) => return ApiError::bad("invalid_arguments", "无效的请求路径").into_response(),
        }
    }

    let header_cid = req
        .headers()
        .get("x-company-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let (Some(pc), Some(hc)) = (&path_cid, &header_cid) {
        if pc != hc {
            return ApiError::bad(
                "company_mismatch",
                format!("路径公司（{}）与请求头公司（{}）不一致，已拦截以防串账", pc, hc),
            )
            .into_response();
        }
    }

    let cid = match path_cid.or(header_cid) {
        Some(c) => c,
        None => match st.tenants.default_company_id() {
            Ok(d) => d,
            Err(e) => return ApiError::from(e).into_response(),
        },
    };

    let ctx = match st.tenants.get_tenant(&cid) {
        Ok(t) => t,
        Err(e) => return ApiError::from(e).into_response(),
    };

    let method = req.method().clone();
    if ctx.status == "archived" && method != Method::GET && method != Method::HEAD && method != Method::OPTIONS {
        return ApiError::new(
            StatusCode::CONFLICT,
            "company_archived",
            "该公司已归档为只读状态，不可写入；如需记账请先在公司管理中恢复",
        )
        .into_response();
    }

    let echo_id = ctx.company_id.clone();
    let echo_tax = ctx.tax_no.clone();
    req.extensions_mut().insert(ctx);

    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&echo_id) {
        headers.insert("x-company-id", v);
    }
    if let Ok(v) = HeaderValue::from_str(&echo_tax) {
        headers.insert("x-company-tax-no", v);
    }
    resp
}

/// 严格校验 period 参数（YYYY-MM，月份 01–12）；缺省返回当前账期。
fn require_period(raw: Option<String>) -> ApiResult<String> {
    let p = raw.unwrap_or_else(db::current_period);
    if ledger::parse_period(&p).is_none() {
        return Err(ApiError::bad("invalid_arguments", "期间格式应为 YYYY-MM（月份 01–12）"));
    }
    Ok(p)
}

/// 本机跨域：只放行 `http://127.0.0.1:<任意端口>` 与 `http://localhost:<任意端口>`（本机脚本/工具直接调网站 API）。
/// 网站不再被 iframe 嵌入：Electron 壳直接加载本站，对话经 `/api/dsh/*` 同源网关调 DSH。
fn is_local_origin(origin: &HeaderValue) -> bool {
    let s = origin.to_str().unwrap_or("").to_ascii_lowercase();
    ["http://127.0.0.1", "http://localhost"].iter().any(|base| match s.strip_prefix(base) {
        Some("") => true,
        Some(rest) => rest.strip_prefix(':').map(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false),
        None => false,
    })
}

fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| is_local_origin(origin)))
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
        .allow_headers(AllowHeaders::mirror_request())     // 预检要哪些头就回哪些头（来源已限定本机）
        .max_age(std::time::Duration::from_secs(3600))
}

/// 静态文件（/ → index.html，/app.js 等直接读 static_dir；未知路径回 index.html 以支持 hash 路由）。
/// 只允许 static_dir 内的常规文件；响应带 `Cache-Control: no-cache`。
async fn spa_static(State(state): State<AppState>, uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path == "api" || path.starts_with("api/") {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "not found", "code": "not_found" }))).into_response();
    }
    let mut file = state.static_dir.join(if path.is_empty() { "index.html" } else { path });
    let clean = match file.canonicalize() {
        Ok(p) => p,
        Err(_) => state.static_dir.join("index.html"),
    };
    if !clean.starts_with(&state.static_dir) || !clean.is_file() {
        file = state.static_dir.join("index.html");
    } else {
        file = clean;
    }
    let (data, modified) = match tokio::fs::read(&file).await {
        Ok(d) => (d, std::fs::metadata(&file).and_then(|m| m.modified()).ok()),
        Err(_) => ("<!doctype html><title>AI 账房</title><p>static/ 目录缺失</p>".as_bytes().to_vec(), None),
    };
    let ctype = match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8", "js" | "mjs" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8", "svg" => "image/svg+xml", "png" => "image/png", "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp", "gif" => "image/gif", "ico" => "image/x-icon", "woff2" => "font/woff2", "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    let mut res = ([(axum::http::header::CONTENT_TYPE, HeaderValue::from_static(ctype))], data).into_response();
    let h = res.headers_mut();
    h.insert(axum::http::header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Some(m) = modified.and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()) {
        if let Some(s) = chrono::DateTime::<chrono::Utc>::from_timestamp(m.as_secs() as i64, 0).map(|d| d.format("%a, %d %b %Y %H:%M:%S GMT").to_string()) {
            if let Ok(v) = HeaderValue::from_str(&s) { h.insert(axum::http::header::LAST_MODIFIED, v); }
        }
    }
    res
}

/// 路由重写中间件（必须在 Router 匹配之前运行，否则 `/api/c/{company_id}/...` 会落入 fallback 返回 404）。
/// 1. 解析 `/api/c/{company_id}/...` 前缀并重写内部 URI 为 `/api/...`；
/// 2. 同时存在路径公司和 `X-Company-Id` 且不一致 → 立即 400 `company_mismatch` 拦截；
/// 3. 归档公司拦截所有写方法 → 409 `company_archived`；
/// 4. 强制回显响应头 `X-Company-Id` / `X-Company-Tax-No`。
pub fn router(state: AppState) -> Router {
    let app = build_inner_router(state.clone());
    Router::new()
        .fallback_service(app)
        .layer(middleware::from_fn_with_state(state, resolve_tenant))
}

fn build_inner_router(state: AppState) -> Router {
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
        .route("/api/tax/reconciliations", get(tax_reconciliations).post(tax_reconciliation_save))
        .route("/api/tax/reconciliations/{id}", delete(tax_reconciliation_delete))
        .route("/api/settlements", get(settlements_list).post(settlement_add))
        .route("/api/settlements/import", post(settlement_import))
        .route("/api/settlements/{id}", delete(settlement_delete))
        .route("/api/close/checklist", get(close_checklist))
        .route("/api/close", post(close_period))
        .route("/api/close/year-end", post(close_year_end))
        .route("/api/reopen", post(reopen_period))
        .route("/api/proposals", get(proposals).post(proposal_create))
        .route("/api/proposals/{id}", get(proposal_detail))
        .route("/api/proposals/{id}/confirm", post(confirm_proposal))
        .route("/api/proposals/{id}/reject", post(reject_proposal))
        .route("/api/proposals/{id}/revise", post(revise_proposal))
        .route("/api/invoices", get(invoices))
        .route("/api/policies", get(policies))
        .route("/api/obligations", get(obligations))
        .route("/api/obligations/import-missing", post(obligation_import_missing))
        .route("/api/obligations/{id}", post(update_obligation))
        .route("/api/conversations", get(conversations).post(create_conversation))
        .route("/api/conversations/{id}", get(conversation_detail))
        .route("/api/conversations/{id}/branch", post(conversation_branch))
        .route("/api/conversations/{id}/stop", post(conversation_stop))
        .route("/api/conversations/{id}/rename", post(conversation_rename))
        .route("/api/conversations/{id}/archive", post(conversation_archive))
        .route("/api/chat", post(chat))
        .route("/api/events", get(events))
        .route("/api/audit/verify", get(audit_verify))
        // ── V1.1: 发票 / 申报包 / 资产 / 工资 / 备份导出 / 评测 ──
        .route("/api/invoices/upload", post(invoice_upload))
        .route("/api/invoices/{id}", get(invoice_detail))
        .route("/api/invoices/{id}/proposal", post(invoice_proposal))
        .route("/api/invoices/{id}/verify", post(invoice_verify))
        .route("/api/invoices/{id}/verification-task", get(invoice_verification_task))
        .route("/api/invoices/{id}/ignore", post(invoice_ignore))
        .route("/api/tax/packets", get(tax_packets).post(tax_packet_generate))
        .route("/api/tax/packets/import", post(tax_packet_import))
        .route("/api/tax/packets/{id}", get(tax_packet_detail))
        .route("/api/tax/packets/{id}/submit", post(tax_packet_submit))
        .route("/api/tax/packets/{id}/receipt", post(tax_packet_receipt))
        .route("/api/receipts", get(receipts_list).post(receipt_create))
        .route("/api/receipts/{id}", put(receipt_update).delete(receipt_delete))
        .route("/api/receipts/{id}/file", get(receipt_file).post(receipt_file_upload))
        .route("/api/flows", get(flows_list).post(flow_save))
        .route("/api/flows/{system}", get(flow_detail).delete(flow_delete))
        .route("/api/assets", get(assets_list).post(asset_add))
        .route("/api/assets/{id}", get(asset_detail))
        .route("/api/assets/depreciation", post(asset_depreciation))
        .route("/api/prepaid", get(prepaid_list).post(prepaid_add))
        .route("/api/prepaid/amortize", post(prepaid_amortize))
        .route("/api/rd", get(rd_summary))
        .route("/api/employees", get(employees_list).post(employee_save))
        .route("/api/payroll/runs", get(payroll_runs))
        .route("/api/payroll/import", post(payroll_import))
        .route("/api/payroll/carry-forward", post(payroll_carry_forward))
        .route("/api/payroll/runs/{id}/proposals", post(payroll_run_proposals))
        .route("/api/payroll/runs/{id}/confirm", post(payroll_run_confirm))
        .route("/api/proposals/confirm-batch", post(proposals_confirm_batch))
        .route("/api/backup", post(backup_create))
        .route("/api/backups", get(backups_list))
        .route("/api/restore", post(backup_restore))
        .route("/api/export", get(export_data))
        .route("/api/eval", get(eval_run))
        .route("/api/eval/llm", post(eval_llm_run))
        // ── DSH 服务契约网关（同源代理）：connect / status / rpc / mux ──
        .route("/api/dsh/connect", post(dsh::connect))
        .route("/api/dsh/status", get(dsh::status))
        .route("/api/dsh/rpc", post(dsh::rpc))
        .route("/api/dsh/mux", get(dsh::mux))
        .route("/api/dsh/file", get(dsh::file))
        .route("/api/settings/ai", get(ai_settings_get).post(ai_settings_save))
        .route("/api/settings/ai/test", post(ai_settings_test))
        .route("/api/bank/accounts", get(bank_accounts).post(bank_account_add))
        .route("/api/bank/transactions", get(bank_transactions))
        .route("/api/bank/import", post(bank_import))
        .route("/api/bank/match/auto", post(bank_auto_match))
        .route("/api/bank/transactions/{id}/candidates", get(bank_candidates))
        .route("/api/bank/transactions/{id}/match", post(bank_manual_match))
        .route("/api/bank/transactions/{id}/unmatch", post(bank_unmatch))
        .route("/api/bank/transactions/{id}/ignore", post(bank_ignore))
        .route("/api/bank/reconciliation", get(bank_reconciliation))
        .route("/api/budget", get(budget_list).post(budget_set))
        .route("/api/scenario", post(scenario_run))
        .route("/api/reimburse", post(reimburse_create))
        // ── 代账接管与税局核验闭环 ──
        .route("/api/company/takeover", get(takeover_get).post(takeover_apply))
        .route("/api/company/takeover/preview", post(takeover_preview))
        .route("/api/obligations/batch-agency", post(obligations_batch_agency))
        .route("/api/obligations/{id}/evidence", post(obligation_attach_evidence))
        .route("/api/takeover/verify-tasks", post(takeover_verify_tasks))
        .route("/api/takeover/reopen-tasks", post(takeover_reopen_tasks))
        .route("/api/takeover/checklist", post(takeover_checklist_update))
        .route("/api/takeover/complete", post(takeover_complete))
        // ── 全局多公司管理（代账控制库 agency.db） ──
        .route("/api/agency/companies", get(agency_companies_list).post(agency_company_create))
        .route("/api/agency/companies/{id}", get(agency_company_get).post(agency_company_update).patch(agency_company_update))
        .route("/api/agency/companies/{id}/archive", post(agency_company_archive))
        .route("/api/agency/companies/{id}/unarchive", post(agency_company_unarchive))
        .route("/api/agency/companies/{id}/set-default", post(agency_company_set_default))
        .route("/api/agency/companies/{id}/handover", get(agency_company_handover))
        .route("/api/agency/audit/verify", get(agency_audit_verify))
        // ── 第二期：代账全局视角工作台与批量收票分拣 ──
        .route("/api/agency/overview", get(agency_overview))
        .route("/api/agency/matrix", get(agency_matrix))
        .route("/api/agency/review-queue", get(agency_review_queue))
        .route("/api/agency/calendar", get(agency_calendar))
        .route("/api/agency/intake/dispatch", post(agency_intake_dispatch))
        .layer(DefaultBodyLimit::max(25 * 1024 * 1024))
        .layer(cors_layer())
        // 静态资源是「无构建链」直接读盘的 SPA：改了文件必须立刻生效，所以一律 Cache-Control: no-cache
        // （每次向服务器核对 Last-Modified），不让浏览器 / Electron 按启发式缓存用旧版。
        .fallback(spa_static)
        .with_state(state)
}

fn qp(q: &HashMap<String, String>, key: &str) -> Option<String> { q.get(key).cloned().filter(|s| !s.trim().is_empty()) }

/// 壳模式：`dsh`（DSH 插件里使用，对话交给 DSH 会话）或 `standalone`（桌面独立版，用内置 AI）。
/// 默认 standalone；前端还可用 `?shell=dsh|standalone` 覆盖（同一内核被两个壳共用时各用各的）。
fn shell_mode() -> &'static str {
    match std::env::var("AI_LEDGER_SHELL").ok().as_deref() {
        Some("dsh") => "dsh",
        _ => "standalone",
    }
}

async fn health(State(st): State<AppState>) -> Json<Value> {
    let conn = lock_db(&st);
    let ok: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap_or(0);
    let ai = st.ai_config();
    let companies_count = st.tenants.companies_count();
    let default_company_id = st.tenants.default_company_id().unwrap_or_else(|_| crate::tenant::DEFAULT_COMPANY_ID.to_string());
    Json(json!({
        "ok": true, "service": "ai-ledger", "version": env!("CARGO_PKG_VERSION"), "vouchers": ok,
        "ai_mode": if ai.enabled() { "llm" } else { "offline" },
        "model": if ai.enabled() { ai.model.clone() } else { String::new() },
        "prompt_version": prompt::PROMPT_VERSION, "prompt_hash": prompt::prompt_hash(),
        "companies_count": companies_count, "default_company_id": default_company_id,
        "shell": shell_mode(),
    }))
}

async fn bootstrap(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    let ai = st.ai_config();
    let tk = takeover::get_config(&conn)?;
    let tk_checklist = takeover::get_checklist(&conn)?;
    let company = conn.query_row("SELECT name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, employee_count, fiscal_year, accountant_json FROM companies WHERE id = 1", [], |r| Ok(json!({
        "id": tenant.company_id, "short_name": tenant.short_name, "color_tag": tenant.color_tag, "status": tenant.status, "is_default": tenant.is_default,
        "name": r.get::<_, String>(0)?, "tax_no": r.get::<_, String>(1)?, "taxpayer_type": r.get::<_, String>(2)?,
        "standard": r.get::<_, String>(3)?, "region": r.get::<_, String>(4)?, "city": r.get::<_, Option<String>>(5)?,
        "district": r.get::<_, Option<String>>(6)?, "authority": r.get::<_, Option<String>>(7)?,
        "social_unit": r.get::<_, Option<String>>(8)?, "employee_count": r.get::<_, Option<i64>>(9)?,
        "fiscal_year": r.get::<_, i64>(10)?, "accountant": serde_json::from_str::<Value>(&r.get::<_, Option<String>>(11)?.unwrap_or_else(|| "null".into())).unwrap_or(Value::Null),
        "established_date": tk.established_date,
        "bookkeeping_mode": tk.bookkeeping_mode,
        "takeover_period": tk.takeover_period,
        "takeover_date": tk.takeover_date,
        "boundary_policy": tk.boundary_policy,
        "handover_verified": tk.handover_verified,
        "handover_checklist": tk_checklist,
    })))?;
    let companies = st.tenants.list_companies().unwrap_or_default();
    Ok(Json(json!({
        "company_id": tenant.company_id, "company_status": tenant.status, "color_tag": tenant.color_tag, "companies": companies,
        "company": company, "period": period, "periods": ledger::list_periods(&conn)?,
        "accounts": ledger::accounts(&conn)?,
        "ai": {"mode": if ai.enabled() { "llm" } else { "offline" }, "model": if ai.enabled() { ai.model.clone() } else { String::new() }, "preset": ai.preset, "prompt_version": prompt::PROMPT_VERSION, "prompt_hash": prompt::prompt_hash()},
        "today": db::today(),
        "shell": shell_mode(),
    })))
}

async fn dashboard(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(service::dashboard(&conn, &period)?))
}

async fn accounts(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"accounts": ledger::accounts(&conn)?})))
}

async fn vouchers(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = qp(&q, "period");
    let limit: i64 = qp(&q, "limit").and_then(|s| s.parse().ok()).unwrap_or(100).min(500);
    let list = ledger::list_vouchers(&conn, period.as_deref(), limit)?;
    Ok(Json(json!({"vouchers": list, "count": list.len()})))
}

async fn voucher_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let v = ledger::get_voucher(&conn, &id)?.ok_or_else(|| ApiError::not_found("voucher_not_found", "凭证不存在"))?;
    let mut stmt = conn.prepare("SELECT id, at, actor, action, entity_id, detail_json FROM events WHERE entity = 'voucher' AND entity_id = ?1 ORDER BY id ASC")?;
    let evs: Vec<Value> = stmt.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "at": r.get::<_, String>(1)?, "actor": r.get::<_, String>(2)?, "action": r.get::<_, String>(3)?, "detail": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(Value::Null)})))?.filter_map(|r| r.ok()).collect();
    let proposal = if let Some(pid) = v.proposal_id.clone() { proposal::get(&conn, &pid)? } else { None };
    Ok(Json(json!({"voucher": v, "events": evs, "proposal": proposal})))
}

async fn reverse_voucher(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let reason = body["reason"].as_str().unwrap_or("");
    let date = body["date"].as_str().filter(|s| !s.is_empty());
    let v = ledger::reverse_voucher(&mut conn, &id, date, reason, "user")?;
    Ok(Json(json!({"ok": true, "voucher": v})))
}

async fn statements(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    let is = ledger::income_statement(&conn, &period)?;
    let bs = ledger::balance_sheet(&conn, &period)?;
    let cf = ledger::cash_flow(&conn, &period)?;
    let tb = ledger::trial_balance(&conn, &ledger::month_end(&period))?;
    let ytd = ledger::ytd_net_profit(&conn, &period)?;
    let prev = ledger::prev_period(&period);
    let prev_is = ledger::income_statement(&conn, &prev).ok();
    Ok(Json(json!({"period": period, "income_statement": is, "balance_sheet": bs, "cash_flow": cf, "trial_balance": tb, "ytd_net_profit_cents": ytd, "prev_period": prev, "prev_income_statement": prev_is})))
}

async fn account_ledger(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let code = qp(&q, "code").ok_or_else(|| ApiError::bad("missing_code", "缺少科目代码"))?;
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(ledger::account_ledger(&conn, &code, &period)?))
}

async fn tax_summary(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    let special = qp(&q, "special_cents").and_then(|s| s.parse::<i64>().ok());
    let unissued = qp(&q, "unissued_cents").and_then(|s| s.parse::<i64>().ok());
    Ok(Json(service::tax_summary(&conn, &period, special, unissued)?))
}

async fn tax_reconciliations(State(_st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let list = reconcile::list(&conn, qp(&q, "period").as_deref())?;
    Ok(Json(json!({"reconciliations": list})))
}

async fn tax_reconciliation_save(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let r = reconcile::save(&conn, &body, "user")?;
    Ok(Json(json!({"ok": true, "reconciliation": r})))
}

async fn tax_reconciliation_delete(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    reconcile::delete(&conn, &id)?;
    Ok(Json(json!({"ok": true})))
}

async fn tax_packet_import(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let id = body["id"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 id"))?;
    let obligation_id = body["obligation_id"].as_str().filter(|s| !s.is_empty());
    if taxpacket::get_packet(&conn, id)?.is_some() {
        return Ok(Json(json!({"ok": true, "created": false, "skipped": true, "id": id})));
    }
    if let Some(oid) = obligation_id {
        let dup: Option<String> = conn.query_row("SELECT id FROM tax_packets WHERE obligation_id = ?1 LIMIT 1", rusqlite::params![oid], |r| r.get(0)).ok();
        if let Some(existing) = dup {
            return Ok(Json(json!({"ok": true, "created": false, "skipped": true, "id": existing, "reason": "obligation_has_packet"})));
        }
    }
    let period = body["period"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 period"))?;
    if ledger::parse_period(period).is_none() { return Err(ApiError::bad("invalid_arguments", "period 格式应为 YYYY-MM")); }
    let title = body["title"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 title"))?;
    let kind = body["kind"].as_str().filter(|s| !s.is_empty()).unwrap_or("manual");
    let raw_status = body["status"].as_str().unwrap_or("ready");
    let status = match raw_status { "ready" | "submitted" | "archived" => raw_status, _ => "ready" };
    let fields_json = match body.get("fields_json") { Some(Value::String(s)) => s.clone(), Some(v) if !v.is_null() => v.to_string(), _ => "{}".to_string() };
    let steps_json = match body.get("steps_json") { Some(Value::String(s)) => s.clone(), Some(v) if !v.is_null() => v.to_string(), _ => "[]".to_string() };
    let checklist_json = match body.get("checklist_json") { Some(Value::String(s)) => s.clone(), Some(v) if !v.is_null() => v.to_string(), _ => "[]".to_string() };
    let notes = body["notes"].as_str().unwrap_or("");
    let flow_system = body["flow_system"].as_str().filter(|s| !s.is_empty());
    let now = db::now();
    let created_at = body["created_at"].as_str().filter(|s| !s.is_empty()).unwrap_or(&now);
    let updated_at = body["updated_at"].as_str().filter(|s| !s.is_empty()).unwrap_or(&now);
    let submitted_at = body["submitted_at"].as_str().filter(|s| !s.is_empty());
    conn.execute(
        "INSERT INTO tax_packets (id, obligation_id, kind, period, title, status, fields_json, steps_json, checklist_json, notes, flow_system, created_at, updated_at, submitted_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        rusqlite::params![id, obligation_id, kind, period, title, status, fields_json, steps_json, checklist_json, notes, flow_system, created_at, updated_at, submitted_at],
    )?;
    db::append_event(&conn, "user", "packet.import", "tax_packet", id, &json!({"obligation_id": obligation_id, "status": status, "source": body["source"].as_str().unwrap_or("import")}))?;
    Ok(Json(json!({"ok": true, "created": true, "id": id, "packet": taxpacket::get_packet(&conn, id)?})))
}

async fn receipt_create(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let id_in = body["id"].as_str().filter(|s| !s.trim().is_empty());
    if let Some(id) = id_in {
        if let Some(existing) = taxpacket::get_receipt(&conn, id)? {
            return Ok(Json(json!({"ok": true, "created": false, "receipt": existing})));
        }
    }
    let rid = id_in.map(|s| s.to_string()).unwrap_or_else(|| format!("rcp_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
    let name = body["name"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 name"))?;
    let packet_id = body["packet_id"].as_str().filter(|s| !s.is_empty());
    let obligation_id = body["obligation_id"].as_str().filter(|s| !s.is_empty());
    let receipt_no = body["receipt_no"].as_str().unwrap_or("");
    let amount_cents = body["amount_cents"].as_i64().unwrap_or(0);
    let paid_at = body["paid_at"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string()).unwrap_or_else(db::today);
    let note = body["note"].as_str().unwrap_or("");
    let ts = db::now();
    conn.execute(
        "INSERT INTO receipts (id, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, doc_id, sha256, filename, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,NULL,NULL,NULL,?9)",
        rusqlite::params![rid, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, ts],
    )?;
    let mut receipt = taxpacket::get_receipt(&conn, &rid)?.ok_or_else(|| ApiError::not_found("receipt_not_found", "回执不存在"))?;
    if let Some(b64) = body["file_base64"].as_str().filter(|s| !s.trim().is_empty()) {
        let bytes = b64_field(&body, "file_base64")?;
        let filename = body["filename"].as_str().unwrap_or("receipt.bin");
        let mime = body["mime"].as_str().unwrap_or("application/octet-stream");
        receipt = taxpacket::set_receipt_file(&conn, &rid, &bytes, filename, mime, "user")?;
    }
    db::append_event(&conn, "user", "receipt.import", "receipt", &rid, &json!({"packet_id": packet_id, "obligation_id": obligation_id, "name": name, "source": body["source"].as_str().unwrap_or("import")}))?;
    Ok(Json(json!({"ok": true, "created": true, "receipt": receipt})))
}

async fn receipt_update(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let receipt = taxpacket::update_receipt(&conn, &id, &body, "user")?;
    Ok(Json(json!({"ok": true, "receipt": receipt})))
}

async fn receipt_delete(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    taxpacket::delete_receipt(&conn, &id)?;
    Ok(Json(json!({"ok": true})))
}

async fn receipt_file_upload(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let bytes = b64_field(&body, "file_base64")?;
    let filename = body["filename"].as_str().unwrap_or("receipt.bin");
    let mime = body["mime"].as_str().unwrap_or("application/octet-stream");
    let receipt = taxpacket::set_receipt_file(&conn, &id, &bytes, filename, mime, "user")?;
    Ok(Json(json!({"ok": true, "receipt": receipt})))
}

async fn receipt_file(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Response> {
    let conn = lock_tenant(&tenant);
    let (filename, mime, bytes) = taxpacket::get_receipt_file(&conn, &id)?.ok_or_else(|| ApiError::not_found("file_not_found", "回执没有附件"))?;
    let mut resp = Response::new(axum::body::Body::from(bytes));
    if let Ok(v) = HeaderValue::from_str(&mime) { resp.headers_mut().insert(axum::http::header::CONTENT_TYPE, v); }
    let disp = format!("inline; filename*=UTF-8''{}", urlencoding(&filename));
    if let Ok(v) = HeaderValue::from_str(&disp) { resp.headers_mut().insert(axum::http::header::CONTENT_DISPOSITION, v); }
    Ok(resp)
}

async fn settlements_list(State(_st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let list = settlement::list(&conn, qp(&q, "period").as_deref())?;
    Ok(Json(json!({"settlements": list})))
}

async fn settlement_add(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let s = settlement::add(&conn, &body, "user")?;
    Ok(Json(json!({"ok": true, "settlement": s})))
}

async fn settlement_import(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let format = body["format"].as_str().unwrap_or("csv");
    let text = body["text"].as_str().unwrap_or("");
    Ok(Json(settlement::import(&conn, format, text, "user")?))
}

async fn settlement_delete(State(_st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    settlement::delete(&conn, &id)?;
    Ok(Json(json!({"ok": true})))
}

async fn close_checklist(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(service::checklist(&conn, &period)?))
}

async fn close_period(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> Response {    let mut conn = lock_tenant(&tenant);
    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() {
        return ApiError::bad("invalid_arguments", "期间格式应为 YYYY-MM（月份 01–12）").into_response();
    }
    let confirm_zero_activity = body["confirm_zero_activity"].as_bool().unwrap_or(false);
    // 先跑月结清单：can_close=false 时服务端拦截（HTTP 400 + close_blocked + blockers）。
    // 例外：仅缺凭证且显式 confirm_zero_activity=true 时，允许零业务月份结账并追加审计留痕。
    // 期间已结账（status != open）时沿用 ledger::close_period 的 already_closed（409）语义。
    let checklist = match service::checklist(&conn, &period) {
        Ok(c) => c,
        Err(e) => return ApiError::from(e).into_response(),
    };
    let mut zero_activity = false;
    if checklist["can_close"].as_bool() != Some(true) && checklist["status"].as_str() == Some("open") {
        let blockers = checklist["blockers"].clone();
        let only_vouchers_missing = blockers.as_array().map(|arr| arr.len() == 1 && arr[0]["code"] == "vouchers").unwrap_or(false);
        if confirm_zero_activity && only_vouchers_missing {
            zero_activity = true;
        } else {
            let titles: Vec<String> = blockers.as_array().map(|arr| arr.iter().filter_map(|b| b["title"].as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
            let message = format!("还有 {} 项未完成，不能结账：{}", titles.len(), titles.join("、"));
            return (StatusCode::BAD_REQUEST, Json(json!({"error": message, "code": "close_blocked", "blockers": blockers}))).into_response();
        }
    }
    match ledger::close_period(&mut conn, &period, "user") {
        Ok(mut r) => {
            if zero_activity {
                let _ = db::append_event(&conn, "user", "period.close_zero_activity", "period", &period, &json!({"reason": "zero_activity_confirmed"}));
                r["zero_activity"] = json!(true);
            }
            Json(r).into_response()
        }
        Err(e) => ApiError::from(e).into_response(),
    }
}

async fn reopen_period(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() {
        return Err(ApiError::bad("invalid_arguments", "期间格式应为 YYYY-MM（月份 01–12）"));
    }
    let reason = body["reason"].as_str().unwrap_or("");
    let r = ledger::reopen_period(&mut conn, &period, reason, "user")?;
    Ok(Json(r))
}

async fn proposals(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let status = qp(&q, "status");
    let list = proposal::list(&conn, status.as_deref())?;
    Ok(Json(json!({"proposals": list, "count": list.len()})))
}

async fn proposal_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let p = proposal::get(&conn, &id)?.ok_or_else(|| ApiError::not_found("proposal_not_found", "提案不存在"))?;
    Ok(Json(p))
}

/// DSH 操作员创建「待确认提案」（不是过账；确认仍只能在网站上点）。与模型工具 `proposal_create`
/// 同契约、同 guard（`ai::create_proposal`）：block 级 guard → status=`blocked`、HTTP 200；参数不合法 → 4xx。
async fn proposal_create(State(st): State<AppState>, Tenant(tenant): Tenant, body: Bytes) -> ApiResult<Json<Value>> {    let args: Value = serde_json::from_slice(&body[..]).map_err(|e| ApiError::bad("invalid_arguments", format!("请求体不是合法的 JSON：{}", e)))?;
    let conn = lock_tenant(&tenant);
    Ok(Json(ai::create_proposal(&conn, &args, "dsh")?))
}

async fn confirm_proposal(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let v = proposal::confirm(&mut conn, &id, "user")?;
    let p = proposal::get(&conn, &id)?;
    Ok(Json(json!({"ok": true, "voucher": v, "proposal": p})))
}

async fn reject_proposal(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let p = proposal::reject(&conn, &id, "user", body["reason"].as_str().unwrap_or(""))?;
    Ok(Json(json!({"ok": true, "proposal": p})))
}

async fn revise_proposal(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let p = if let Some(text) = body["text"].as_str() {
        ai::revise_from_text(&conn, &id, text, "user")?
    } else if body.get("patch").is_some() {
        proposal::revise(&conn, &id, body["patch"].clone(), "user")?
    } else {
        return Err(ApiError::bad("invalid_arguments", "需要 text 或 patch"));
    };
    Ok(Json(json!({"ok": true, "proposal": p})))
}

async fn invoices(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = invoice::list_invoices(&conn)?;
    Ok(Json(json!({"invoices": list})))
}

async fn policies(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = match qp(&q, "q") { Some(k) => policy::search(&conn, &k)?, None => policy::list(&conn)? };
    Ok(Json(json!({"policies": list})))
}

async fn obligations(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    let qk = tax::quarter_key(&period);
    let today = db::today();
    let obligations = service::obligations_for(&conn, &period, &qk)?;
    let overdue = service::overdue_obligations(&conn, &today)?;
    let overdue_count = service::overdue_count(&conn, &today)?;
    let unverified = service::agency_unverified_obligations(&conn)?;
    let tk_cfg = takeover::get_config(&conn)?;
    let tk_checklist = takeover::get_checklist(&conn)?;
    let obligations: Vec<Value> = obligations.iter().map(|o| service::obligation_with_overdue(o, &today)).collect();
    let overdue: Vec<Value> = overdue.iter().map(|o| service::obligation_with_overdue(o, &today)).collect();
    let agency_unverified: Vec<Value> = unverified.iter().map(|o| service::obligation_with_overdue(o, &today)).collect();
    Ok(Json(json!({
        "period": period, "today": today,
        "obligations": obligations, "overdue": overdue, "overdue_count": overdue_count,
        "agency_unverified": agency_unverified, "agency_unverified_count": agency_unverified.len(),
        "takeover": tk_cfg, "handover_checklist": tk_checklist,
    })))
}

async fn update_obligation(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let raw_status = body["status"].as_str().unwrap_or("pending");
    if !takeover::is_valid_status(raw_status) { return Err(ApiError::bad("invalid_state", "无效状态")); }
    let status = takeover::normalize_status(raw_status);
    let note = body["note"].as_str().unwrap_or("");
    if status == "done_self" && note.trim().is_empty() {
        return Err(ApiError::bad("note_required", "标记完成必须填写回执编号或办理说明（如：未见回执，待核验）"));
    }
    let manual = if body["is_manual_override"].is_boolean() {
        if body["is_manual_override"].as_bool().unwrap_or(true) { 1 } else { 0 }
    } else {
        1
    };
    let n = conn.execute(
        "UPDATE tax_obligations SET status = ?1, note = ?2, is_manual_override = ?3, requires_boundary_confirm = 0, updated_at = ?4 WHERE id = ?5",
        rusqlite::params![status, note, manual, db::now(), id],
    )?;
    if n == 0 { return Err(ApiError::not_found("not_found", "义务不存在")); }
    db::append_event(&conn, "user", "obligation.update", "obligation", &id, &json!({"status": status, "note": note, "is_manual_override": manual == 1}))?;
    Ok(Json(json!({"ok": true, "status": status, "is_manual_override": manual == 1})))
}

/// 迁移/补录用：按原样补一条历史义务（幂等）。已存在则 `created:false`。
/// 只用于把旧账套里 ai-ledger 日历没有的义务（如 opc-tax 的 `stamp:2026-06`）带进来，
/// 不替代正常的义务日历生成。
async fn obligation_import_missing(State(_st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let conn = lock_tenant(&tenant);
    let id = body["id"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 id"))?;
    let exists: Option<String> = conn.query_row("SELECT id FROM tax_obligations WHERE id = ?1", rusqlite::params![id], |r| r.get(0)).ok();
    if exists.is_some() {
        return Ok(Json(json!({"ok": true, "created": false, "id": id})));
    }
    let code = body["code"].as_str().filter(|s| !s.is_empty()).unwrap_or_else(|| id.split(':').next().unwrap_or("manual"));
    let kind = body["kind"].as_str().filter(|s| !s.is_empty()).unwrap_or("manual");
    let title = body["title"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 title"))?;
    let detail = body["detail"].as_str().unwrap_or("");
    let period = body["period"].as_str().filter(|s| !s.is_empty()).unwrap_or_else(|| id.split(':').nth(1).unwrap_or(""));
    let due_at = body["due_at"].as_str().unwrap_or("");
    let system = body["system"].as_str().unwrap_or("");
    let evidence = body["evidence"].as_str().unwrap_or("");
    let priority = body["priority"].as_str().filter(|s| !s.is_empty()).unwrap_or("P1");
    let raw_status = body["status"].as_str().unwrap_or("pending");
    let status = if takeover::is_valid_status(raw_status) { takeover::normalize_status(raw_status).to_string() } else { "pending".to_string() };
    let note = body["note"].as_str().unwrap_or("");
    let (ps, pe) = crate::tax::derive_period_months(id, code, kind, period, due_at);
    conn.execute(
        "INSERT INTO tax_obligations (id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note, updated_at, period_start_month, period_end_month, is_manual_override, need_agency_data_merge, requires_boundary_confirm, evidence_refs) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,1,0,0,'[]')",
        rusqlite::params![id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note, db::now(), ps, pe],
    )?;
    db::append_event(&conn, "user", "obligation.import", "obligation", id, &json!({"source": body["source"].as_str().unwrap_or("import"), "status": status, "note": note}))?;
    Ok(Json(json!({"ok": true, "created": true, "id": id})))
}

async fn conversations(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let prefix = format!("{}:", tenant.company_id);
    let active_ids: Vec<String> = st.active_chats.lock().unwrap().keys().filter_map(|k| k.strip_prefix(&prefix).map(str::to_string)).collect();
    let mut stmt = conn.prepare("SELECT c.id, c.title, c.state, c.period, c.created_at, c.last_message_at, (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_msg, (SELECT COUNT(*) FROM proposals p WHERE p.conversation_id = c.id AND p.status IN ('needs_info','ready','risky')) AS pending FROM conversations c WHERE c.archived = 0 ORDER BY c.last_message_at DESC LIMIT 50")?;
    let list: Vec<Value> = stmt.query_map([], |r| Ok(json!({"id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "state": r.get::<_, String>(2)?, "period": r.get::<_, Option<String>>(3)?, "created_at": r.get::<_, String>(4)?, "last_message_at": r.get::<_, String>(5)?, "last_message": r.get::<_, Option<String>>(6)?, "pending": r.get::<_, i64>(7)?})))?.filter_map(|r| r.ok()).map(|mut v| { let a = v["id"].as_str().map(|id| active_ids.iter().any(|x| x == id)).unwrap_or(false); v["active"] = json!(a); v }).collect();
    Ok(Json(json!({"conversations": list})))
}

async fn create_conversation(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let t: String = body["title"].as_str().unwrap_or("新对话").trim().chars().take(40).collect();
    let title = if t.is_empty() { "新对话".to_string() } else { t };
    let period = body["period"].as_str().filter(|s| s.len() == 7).map(|s| s.to_string()).unwrap_or_else(db::current_period);
    let id = format!("conv_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let at = db::now();
    conn.execute("INSERT INTO conversations (id,title,state,period,created_at,last_message_at) VALUES (?1,?2,'active',?3,?4,?4)", rusqlite::params![id, title, period, at])?;
    Ok(Json(json!({"conversation": {"id": id, "title": title, "period": period, "created_at": at}})))
}

async fn conversation_branch(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let through = body["through"].as_str().filter(|s| !s.is_empty());
    let new_id = crate::chatops::branch_conversation(&conn, &id, through)?;
    Ok(Json(json!({"conversation_id": new_id})))
}

async fn conversation_stop(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let key = AppState::chat_key(&tenant.company_id, &id);
    let stopped = match st.chat_handle(&key) { Some(f) => { f.store(true, std::sync::atomic::Ordering::SeqCst); true } None => false };
    Ok(Json(json!({"stopped": stopped})))
}

async fn conversation_rename(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    crate::chatops::rename_conversation(&conn, &id, body["title"].as_str().unwrap_or(""))?;
    Ok(Json(json!({"ok": true})))
}

async fn conversation_archive(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    crate::chatops::archive_conversation(&conn, &id)?;
    Ok(Json(json!({"ok": true})))
}

async fn conversation_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let conv = conn.query_row("SELECT id, title, state, period, created_at, last_message_at FROM conversations WHERE id = ?1", rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "state": r.get::<_, String>(2)?, "period": r.get::<_, Option<String>>(3)?, "created_at": r.get::<_, String>(4)?, "last_message_at": r.get::<_, String>(5)?}))).map_err(|_| ApiError::not_found("not_found", "对话不存在"))?;
    let mut stmt = conn.prepare("SELECT id, role, msg_type, content, meta_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")?;
    let messages: Vec<Value> = stmt.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "role": r.get::<_, String>(1)?, "msg_type": r.get::<_, String>(2)?, "content": r.get::<_, String>(3)?, "meta": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(Value::Null), "created_at": r.get::<_, String>(5)?})))?.filter_map(|r| r.ok()).collect();
    let mut stmt2 = conn.prepare("SELECT id, name, purpose, args_json, result_json, status, duration_ms, created_at FROM tool_calls WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")?;
    let tools: Vec<Value> = stmt2.query_map(rusqlite::params![id], |r| Ok(json!({"id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "purpose": r.get::<_, String>(2)?, "args": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or(Value::Null), "result": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(Value::Null), "status": r.get::<_, String>(5)?, "duration_ms": r.get::<_, i64>(6)?, "created_at": r.get::<_, String>(7)?})))?.filter_map(|r| r.ok()).collect();
    let mut stmt3 = conn.prepare("SELECT id, kind, status, title, payload_json, evidence_json, confidence, source, explanation, policy_refs_json, guard_json, version, conversation_id, created_at, updated_at, decided_at, decided_by, voucher_id, voucher_ids_json FROM proposals WHERE conversation_id = ?1 ORDER BY created_at ASC")?;
    let proposals: Vec<Value> = stmt3.query_map(rusqlite::params![id], |r| { let payload: String = r.get(4)?; Ok(json!({"id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)?, "title": r.get::<_, String>(3)?, "payload": serde_json::from_str::<Value>(&payload).unwrap_or(Value::Null), "evidence": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])), "confidence": r.get::<_, String>(6)?, "source": r.get::<_, String>(7)?, "explanation": r.get::<_, String>(8)?, "policy_refs": serde_json::from_str::<Value>(&r.get::<_, String>(9)?).unwrap_or(json!([])), "guards": serde_json::from_str::<Value>(&r.get::<_, String>(10)?).unwrap_or(json!([])), "version": r.get::<_, i64>(11)?, "conversation_id": r.get::<_, Option<String>>(12)?, "created_at": r.get::<_, String>(13)?, "updated_at": r.get::<_, String>(14)?, "decided_at": r.get::<_, Option<String>>(15)?, "decided_by": r.get::<_, Option<String>>(16)?, "voucher_id": r.get::<_, Option<String>>(17)?, "voucher_ids": serde_json::from_str::<Value>(&r.get::<_, String>(18)?).unwrap_or(json!([]))})) })?.filter_map(|r| r.ok()).collect();
    let active = st.chat_active(&AppState::chat_key(&tenant.company_id, &id));
    Ok(Json(json!({"conversation": conv, "messages": messages, "tool_calls": tools, "proposals": proposals, "active": active})))
}

async fn chat(State(st): State<AppState>, Tenant(tenant): Tenant, Json(req): Json<ChatRequest>) -> ApiResult<Json<Value>> {    // 放进独立 task：浏览器刷新/关页会断开请求、丢掉 handler future，但对话要继续跑完并落库，
    // 否则 active_chats 会留下永远「生成中」的僵尸会话。
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
    let st2 = st.clone();
    let cid = tenant.company_id.clone();
    let tdb = tenant.db.clone();
    tokio::spawn(async move {
        let out = ai::chat_for_company(&st2, &cid, &tdb, req).await.map_err(|e| e.to_string());
        let _ = tx.send(out);
    });
    match rx.await {
        Ok(Ok(v)) => Ok(Json(v)),
        Ok(Err(e)) => Err(ApiError::from(anyhow::anyhow!(e))),
        Err(_) => Err(ApiError::bad("error", "对话任务失败")),
    }
}

async fn events(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let limit: i64 = qp(&q, "limit").and_then(|s| s.parse().ok()).unwrap_or(50).min(500);
    let mut stmt = conn.prepare("SELECT id, at, actor, action, entity, entity_id, detail_json, hash FROM events ORDER BY id DESC LIMIT ?1")?;
    let list: Vec<Value> = stmt.query_map(rusqlite::params![limit], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "at": r.get::<_, String>(1)?, "actor": r.get::<_, String>(2)?, "action": r.get::<_, String>(3)?, "entity": r.get::<_, String>(4)?, "entity_id": r.get::<_, String>(5)?, "detail": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(Value::Null), "hash": r.get::<_, String>(7)?})))?.filter_map(|r| r.ok()).collect();
    Ok(Json(json!({"events": list, "chain_ok": db::verify_event_chain(&conn)?})))
}

async fn audit_verify(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"ok": db::verify_event_chain(&conn)?})))
}

// ───────────────────────────── V1.1 handlers ─────────────────────────────

fn b64_field(body: &Value, key: &str) -> ApiResult<Vec<u8>> {
    use base64::Engine;
    let s = body[key].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", format!("缺少 {}", key)))?;
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|e| ApiError::bad("invalid_arguments", format!("base64 解码失败：{}", e)))
}

async fn invoice_upload(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let filename = body["filename"].as_str().unwrap_or("invoice.bin").to_string();
    let mime = body["mime"].as_str().unwrap_or("application/octet-stream").to_string();
    let bytes = b64_field(&body, "content_base64")?;
    let source = body["source"].as_str().unwrap_or("upload");
    let auto_propose = body["auto_propose"].as_bool().unwrap_or(false);
    let mut conn = lock_tenant(&tenant);
    let mut res = invoice::ingest_invoice(&mut conn, &filename, &mime, &bytes, source)?;
    let is_dup = res["duplicate"].as_bool().unwrap_or(false);
    if auto_propose && !is_dup {
        if let Some(inv_id) = res["invoice"]["id"].as_str().map(|s| s.to_string()) {
            match invoice::create_invoice_proposal(&mut conn, &inv_id, "user") {
                Ok(p) => {
                    if let Some(obj) = res.as_object_mut() {
                        obj.insert("proposal".into(), p);
                    }
                }
                Err(e) => {
                    if let Some(obj) = res.as_object_mut() {
                        obj.insert("proposal_error".into(), json!(e.to_string()));
                    }
                }
            }
        }
    }
    Ok(Json(res))
}

async fn invoice_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let inv = invoice::get_invoice(&conn, &id)?.ok_or_else(|| ApiError::not_found("invoice_not_found", "发票不存在"))?;
    Ok(Json(inv))
}

async fn invoice_proposal(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let p = invoice::create_invoice_proposal(&mut conn, &id, "user")?;
    Ok(Json(json!({"ok": true, "proposal": p})))
}

async fn invoice_verify(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let result = body["result"].as_str().unwrap_or("unverified");
    let message = body["message"].as_str().unwrap_or("");
    let inv = invoice::record_verification(&mut conn, &id, result, message, body.get("evidence"), "user")?;
    Ok(Json(json!({"ok": true, "invoice": inv})))
}

async fn invoice_verification_task(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(invoice::verification_task(&conn, &id)?))
}

async fn invoice_ignore(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    invoice::mark_ignored(&conn, &id, body["reason"].as_str().unwrap_or(""))?;
    Ok(Json(json!({"ok": true})))
}

async fn tax_packets(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = taxpacket::list_packets(&conn, qp(&q, "obligation_id").as_deref())?;
    Ok(Json(json!({"packets": list})))
}

async fn tax_packet_generate(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let oid = body["obligation_id"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 obligation_id"))?;
    let p = taxpacket::generate_packet(&mut conn, oid, "user")?;
    Ok(Json(json!({"ok": true, "packet": p})))
}

async fn tax_packet_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let p = taxpacket::get_packet(&conn, &id)?.ok_or_else(|| ApiError::not_found("packet_not_found", "申报包不存在"))?;
    Ok(Json(p))
}

async fn tax_packet_submit(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let p = taxpacket::submit_packet(&mut conn, &id, "user")?;
    Ok(Json(json!({"ok": true, "packet": p})))
}

async fn tax_packet_receipt(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: ReceiptInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let mut conn = lock_tenant(&tenant);
    let r = taxpacket::archive_receipt(&mut conn, &id, input, "user")?;
    Ok(Json(json!({"ok": true, "receipt": r["receipt"], "packet": r["packet"]})))
}

async fn receipts_list(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = taxpacket::list_receipts(&conn, qp(&q, "obligation_id").as_deref())?;
    Ok(Json(json!({"receipts": list})))
}

async fn flows_list(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"flows": taxpacket::list_flows(&conn)?})))
}

async fn flow_save(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: FlowInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let conn = lock_tenant(&tenant);
    let f = taxpacket::save_flow(&conn, input)?;
    Ok(Json(json!({"ok": true, "flow": f})))
}

async fn flow_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(system): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let f = taxpacket::get_flow(&conn, &system)?.ok_or_else(|| ApiError::not_found("flow_not_found", "流程不存在"))?;
    Ok(Json(f))
}

async fn flow_delete(State(st): State<AppState>, Tenant(tenant): Tenant, Path(system): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    taxpacket::delete_flow(&conn, &system)?;
    Ok(Json(json!({"ok": true})))
}

async fn assets_list(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"assets": assets::list_assets(&conn)?})))
}

async fn asset_add(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: AssetInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let mut conn = lock_tenant(&tenant);
    let a = assets::add_asset(&mut conn, input, "user")?;
    Ok(Json(json!({"ok": true, "asset": a})))
}

async fn asset_detail(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(assets::asset_schedule(&conn, &id)?))
}

async fn asset_depreciation(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() { return Err(ApiError::bad("invalid_arguments", "period 应为 YYYY-MM（月份 01–12）")); }
    let mut conn = lock_tenant(&tenant);
    Ok(Json(assets::run_depreciation(&mut conn, &period, "user")?))
}

async fn prepaid_list(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"items": assets::list_prepaid(&conn)?})))
}

async fn prepaid_add(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: PrepaidInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let mut conn = lock_tenant(&tenant);
    let it = assets::add_prepaid(&mut conn, input, "user")?;
    Ok(Json(json!({"ok": true, "item": it})))
}

async fn prepaid_amortize(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() { return Err(ApiError::bad("invalid_arguments", "period 应为 YYYY-MM（月份 01–12）")); }
    let mut conn = lock_tenant(&tenant);
    Ok(Json(assets::run_amortization(&mut conn, &period, "user")?))
}

async fn rd_summary(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(assets::rd_summary(&conn, &period)?))
}

async fn employees_list(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"employees": payroll::list_employees(&conn)?})))
}

async fn employee_save(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: EmployeeInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let conn = lock_tenant(&tenant);
    let e = payroll::save_employee(&conn, input)?;
    Ok(Json(json!({"ok": true, "employee": e})))
}

async fn payroll_runs(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = payroll::list_runs(&conn, qp(&q, "period").as_deref())?;
    Ok(Json(json!({"runs": list})))
}

async fn payroll_import(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() { return Err(ApiError::bad("invalid_arguments", "period 应为 YYYY-MM（月份 01–12）")); }
    let filename = body["filename"].as_str().unwrap_or("payroll.csv").to_string();
    let bytes = b64_field(&body, "content_base64")?;
    let mut conn = lock_tenant(&tenant);
    Ok(Json(payroll::import_payroll(&mut conn, &period, &filename, &bytes)?))
}

async fn payroll_carry_forward(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let period = body["period"].as_str().unwrap_or("").to_string();
    if ledger::parse_period(&period).is_none() { return Err(ApiError::bad("invalid_arguments", "period 应为 YYYY-MM（月份 01–12）")); }
    let auto_propose = body["auto_propose"].as_bool().unwrap_or(false);
    let mut conn = lock_tenant(&tenant);
    let mut res = payroll::generate_payroll_from_previous(&mut conn, &period)?;
    if auto_propose {
        let mut proposals_created = 0usize;
        let mut proposal_errors: Vec<String> = Vec::new();
        let run_ids: Vec<String> = res["runs"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|r| r["status"].as_str() == Some("draft"))
                    .filter_map(|r| r["id"].as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        for rid in run_ids {
            match payroll::create_run_proposals(&mut conn, &rid, "user") {
                Ok(pr) => {
                    proposals_created += pr["proposals"].as_array().map(|a| a.len()).unwrap_or(0);
                }
                Err(e) => proposal_errors.push(format!("{}: {}", rid, e)),
            }
        }
        if let Some(obj) = res.as_object_mut() {
            obj.insert("proposals_created".into(), json!(proposals_created));
            if !proposal_errors.is_empty() {
                obj.insert("proposal_errors".into(), json!(proposal_errors));
            }
        }
    }
    Ok(Json(res))
}

async fn payroll_run_proposals(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    Ok(Json(payroll::create_run_proposals(&mut conn, &id, "user")?))
}

async fn payroll_run_confirm(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    Ok(Json(payroll::confirm_run(&mut conn, &id, "user")?))
}

async fn proposals_confirm_batch(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let ids: Vec<String> = body["ids"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
    if ids.is_empty() { return Err(ApiError::bad("invalid_arguments", "ids 不能为空")); }
    let mut conn = lock_tenant(&tenant);
    Ok(Json(payroll::confirm_batch(&mut conn, &ids, "user")?))
}

async fn backup_create(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(backup::create_backup(&conn, &tenant.tenant_dir)?))
}

async fn backups_list(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    Ok(Json(json!({"backups": backup::list_backups(&tenant.tenant_dir)?})))
}

async fn backup_restore(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let file = body["file"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 file"))?;
    let mut conn = lock_tenant(&tenant);
    Ok(Json(backup::restore_backup(&mut conn, &tenant.tenant_dir, file)?))
}

async fn export_data(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Response> {    let format = qp(&q, "format").unwrap_or_else(|| "json".to_string());
    let conn = lock_tenant(&tenant);
    let (bytes, content_type, filename) = match format.as_str() {
        "json" => (backup::export_json(&conn)?.into_bytes(), "application/json; charset=utf-8", "ai-ledger-export.json".to_string()),
        "beancount" | "bean" => (backup::export_beancount(&conn)?.into_bytes(), "text/plain; charset=utf-8", "ai-ledger-export.bean".to_string()),
        "csv" => (backup::export_csv_zip(&conn)?, "application/zip", "ai-ledger-export-csv.zip".to_string()),
        other => return Err(ApiError::bad("invalid_arguments", format!("未知导出格式 {}", other))),
    };
    let mut resp = Response::new(axum::body::Body::from(bytes));
    resp.headers_mut().insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static(content_type));
    if let Ok(v) = axum::http::HeaderValue::from_str(&format!("attachment; filename=\"{}\"", filename)) {
        resp.headers_mut().insert(axum::http::header::CONTENT_DISPOSITION, v);
    }
    Ok(resp)
}

async fn eval_run(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let conn = lock_db(&st);
    Ok(Json(eval::run_eval(&conn)?))
}

async fn eval_llm_run(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    Ok(Json(eval::run_llm_eval(&st).await?))
}

// ───────────────────────────── 模型配置（设置页） ─────────────────────────────

fn ai_status(st: &AppState) -> Value {
    let cfg = st.ai_config();
    let saved = st.ai_saved.read().map(|g| g.is_some()).unwrap_or(false);
    let source = if saved { "saved" } else if cfg.enabled() { "env" } else { "none" };
    json!({
        "mode": if cfg.enabled() { "llm" } else { "offline" },
        "preset": cfg.preset,
        "base_url": cfg.base_url.clone().unwrap_or_default(),
        "model": cfg.model,
        "api_key_set": cfg.api_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false),
        "api_key_hint": cfg.masked_key(),
        "source": source,
    })
}

async fn ai_settings_get(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let mut v = ai_status(&st);
    v["presets"] = ai::presets();
    Ok(Json(v))
}

async fn ai_settings_save(State(st): State<AppState>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    if body["clear"].as_bool().unwrap_or(false) {
        {
            let conn = lock_db(&st);
            let _ = st.tenants.delete_global_setting("ai_config");
            AiConfig::clear_saved(&conn)?;
            db::append_event(&conn, "user", "settings.ai.clear", "settings", "ai", &json!({}))?;
        }
        st.set_ai_saved(None);
        let mut v = ai_status(&st);
        v["presets"] = ai::presets();
        return Ok(Json(v));
    }
    let base_url = body["base_url"].as_str().unwrap_or("").trim().to_string();
    let model = body["model"].as_str().unwrap_or("").trim().to_string();
    let preset = body["preset"].as_str().unwrap_or("").trim().to_string();
    if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err(ApiError::bad("invalid_arguments", "接口地址必须以 http:// 或 https:// 开头"));
    }
    if model.is_empty() { return Err(ApiError::bad("invalid_arguments", "模型名不能为空")); }
    let provided_key = body["api_key"].as_str().unwrap_or("").trim().to_string();
    let saved = st.ai_saved.read().map(|g| g.clone()).unwrap_or(None);
    let api_key = if !provided_key.is_empty() {
        provided_key
    } else if let Some(k) = saved.as_ref().and_then(|c| c.api_key.clone()).filter(|k| !k.is_empty()) {
        k
    } else {
        return Err(ApiError::bad("invalid_arguments", "请填写 API Key"));
    };
    let cfg = AiConfig { preset: preset.clone(), base_url: Some(base_url.clone()), api_key: Some(api_key), model: model.clone() };
    {
        let conn = lock_db(&st);
        let _ = st.tenants.set_global_setting("ai_config", &serde_json::to_string(&cfg)?);
        cfg.save(&conn)?;
        db::append_event(&conn, "user", "settings.ai.save", "settings", "ai", &json!({"preset": preset, "base_url": base_url, "model": model}))?;
    }
    st.set_ai_saved(Some(cfg));
    let mut v = ai_status(&st);
    v["presets"] = ai::presets();
    Ok(Json(v))
}

async fn ai_settings_test(State(st): State<AppState>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    // 候选配置：表单里的值优先；API Key 留空则用已保存的 key 试连。
    let cur = st.ai_config();
    let base_url = body["base_url"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        .or_else(|| cur.base_url.clone()).unwrap_or_default();
    let model = body["model"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        .or_else(|| Some(cur.model.clone())).unwrap_or_default();
    let api_key = body["api_key"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        .or_else(|| cur.api_key.clone()).unwrap_or_default();
    let cfg = AiConfig { preset: body["preset"].as_str().unwrap_or("").to_string(), base_url: Some(base_url), api_key: Some(api_key), model };
    Ok(Json(ai::test_connection(&cfg).await))
}

// ───────────────────────────── 银行流水与对账 handlers ─────────────────────────────

async fn bank_accounts(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"accounts": bank::list_accounts(&conn)?})))
}

async fn bank_account_add(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let name = body["name"].as_str().unwrap_or("");
    let bank_name = body["bank"].as_str().unwrap_or("");
    let account_no = body["account_no"].as_str().unwrap_or("");
    let opening = body["opening_cents"].as_i64().unwrap_or(0);
    let ledger_code = body["ledger_code"].as_str().unwrap_or("1002.01");
    let conn = lock_tenant(&tenant);
    let a = bank::add_account(&conn, name, bank_name, account_no, opening, ledger_code)?;
    Ok(Json(json!({"ok": true, "account": a})))
}

async fn bank_transactions(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let list = bank::list_transactions(&conn, qp(&q, "account_id").as_deref(), qp(&q, "period").as_deref())?;
    Ok(Json(json!({"transactions": list})))
}

async fn bank_import(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let account_id = body["account_id"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 account_id"))?;
    let filename = body["filename"].as_str().unwrap_or("bank.csv");
    let mime = body["mime"].as_str().unwrap_or("text/csv");
    let bytes = b64_field(&body, "content_base64")?;
    let auto_match = body["auto_match"].as_bool().unwrap_or(false);
    let period = body["period"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    let mut conn = lock_tenant(&tenant);
    let mut res = bank::import_transactions(&mut conn, account_id, filename, mime, &bytes)?;
    if auto_match {
        match bank::auto_match(&mut conn, account_id, period.as_deref()) {
            Ok(mr) => {
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("match_result".into(), mr);
                }
            }
            Err(e) => {
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("match_error".into(), json!(e.to_string()));
                }
            }
        }
    }
    let latest_bal: Option<i64> = if let Some(p) = period.as_deref() {
        let prefix = format!("{}-%", p);
        conn.query_row(
            "SELECT balance_cents FROM bank_transactions WHERE account_id = ?1 AND txn_date LIKE ?2 AND balance_cents IS NOT NULL ORDER BY txn_date DESC, rowid DESC LIMIT 1",
            rusqlite::params![account_id, prefix],
            |r| r.get(0),
        ).ok()
    } else {
        conn.query_row(
            "SELECT balance_cents FROM bank_transactions WHERE account_id = ?1 AND balance_cents IS NOT NULL ORDER BY txn_date DESC, rowid DESC LIMIT 1",
            rusqlite::params![account_id],
            |r| r.get(0),
        ).ok()
    };
    if let Some(bal) = latest_bal {
        if let Some(obj) = res.as_object_mut() {
            obj.insert("latest_balance_cents".into(), json!(bal));
        }
    }
    Ok(Json(res))
}

async fn bank_auto_match(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let account_id = body["account_id"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 account_id"))?;
    let period = body["period"].as_str().filter(|s| !s.is_empty()).map(|s| s.to_string());
    let mut conn = lock_tenant(&tenant);
    Ok(Json(bank::auto_match(&mut conn, account_id, period.as_deref())?))
}

async fn bank_candidates(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"candidates": bank::match_candidates(&conn, &id)?})))
}

async fn bank_manual_match(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let voucher_id = body["voucher_id"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 voucher_id"))?;
    let mut conn = lock_tenant(&tenant);
    let t = bank::manual_match(&mut conn, &id, voucher_id, "user")?;
    Ok(Json(json!({"ok": true, "transaction": t})))
}

async fn bank_unmatch(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let t = bank::unmatch(&mut conn, &id, "user")?;
    Ok(Json(json!({"ok": true, "transaction": t})))
}

async fn bank_ignore(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let mut conn = lock_tenant(&tenant);
    let t = bank::ignore_transaction(&mut conn, &id, body["note"].as_str().unwrap_or(""))?;
    Ok(Json(json!({"ok": true, "transaction": t})))
}

async fn bank_reconciliation(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let account_id = qp(&q, "account_id").ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 account_id"))?;
    let period = require_period(qp(&q, "period"))?;
    let stmt_balance = qp(&q, "statement_balance_cents").and_then(|s| s.parse::<i64>().ok());
    let mut conn = lock_tenant(&tenant);
    if q.contains_key("saved") {
        return match bank::get_reconciliation(&conn, &account_id, &period)? {
            Some(r) => Ok(Json(r)),
            None => Ok(Json(Value::Null)),
        };
    }
    Ok(Json(bank::reconciliation(&mut conn, &account_id, &period, stmt_balance)?))
}

// ───────────────────────────── 预算 / 情景模拟 / 年结 handlers ─────────────────────────────

async fn close_year_end(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let year = body["year"].as_str().ok_or_else(|| ApiError::bad("invalid_arguments", "缺少 year"))?.to_string();
    let mut conn = lock_tenant(&tenant);
    Ok(Json(ledger::close_year(&mut conn, &year, "user")?))
}

async fn budget_list(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let period = qp(&q, "period").unwrap_or_else(db::current_period);
    Ok(Json(plan::list_budget(&conn, &period)?))
}

async fn budget_set(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let input: BudgetInput = serde_json::from_value(body).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let conn = lock_tenant(&tenant);
    Ok(Json(json!({"ok": true, "budget": plan::set_budget(&conn, input, "user")?})))
}

async fn scenario_run(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let period = body["period"].as_str().unwrap_or("").to_string();
    let changes: Vec<ScenarioChange> = serde_json::from_value(body["changes"].clone()).map_err(|e| ApiError::bad("invalid_arguments", e.to_string()))?;
    let conn = lock_tenant(&tenant);
    Ok(Json(plan::scenario(&conn, &period, &changes)?))
}

// ───────────────────────────── 报销单 ─────────────────────────────

async fn reimburse_create(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let reason = body["reason"].as_str().unwrap_or("").trim().to_string();
    let amount = body["amount_cents"].as_i64().unwrap_or(0);
    let account = body["account"].as_str().unwrap_or("5602.02").to_string();
    let has_invoice = body["has_invoice"].as_bool().unwrap_or(true);
    if reason.is_empty() { return Err(ApiError::bad("invalid_arguments", "请填写报销事由")); }
    if amount <= 0 { return Err(ApiError::bad("invalid_arguments", "金额必须大于 0")); }
    let date = body["date"].as_str().filter(|s| s.len() == 10).map(|s| s.to_string()).unwrap_or_else(|| format!("{}-15", db::current_period()));
    let input = NewProposalInput {
        kind: "voucher".into(), title: format!("报销：{}（{}）", reason, service::yuan(amount)), date: date.clone(), summary: format!("报销 {}", reason),
        lines: vec![
            LineInput { account: account.clone(), debit_cents: amount, credit_cents: 0, memo: Some(reason.clone()), aux: None },
            LineInput { account: "2241.03".into(), debit_cents: 0, credit_cents: amount, memo: Some("报销款".into()), aux: None },
        ],
        evidence: if has_invoice { vec![json!(format!("报销单：{}（附发票/收据）", reason))] } else { vec![] },
        assumptions: vec!["由股东/员工先行垫付，尚未支付".into()], questions: vec![], confidence: "medium".into(),
        explanation: "员工/股东垫付报销：借 费用，贷 其他应付款—报销款；实际支付时再冲减其他应付款。".into(),
        policy_refs: vec![], no_invoice_reason: if has_invoice { None } else { Some(format!("无票报销：{}", reason)) },
        invoice_no: None, extra: Default::default(),
    };
    let mut conn = lock_tenant(&tenant);
    let p = proposal::create(&mut conn, input, "reimburse", None)?;
    Ok(Json(json!({"ok": true, "proposal": p})))
}

// ───────────────────────────── 代账接管与税局核验 ─────────────────────────────

fn parse_takeover_config(body: &Value, base: &takeover::TakeoverConfig) -> takeover::TakeoverConfig {
    let pick_opt_str = |key: &str, fallback: &Option<String>| -> Option<String> {
        match body.get(key) {
            Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() { None } else { Some(t.to_string()) }
            }
            _ => fallback.clone(),
        }
    };
    takeover::TakeoverConfig {
        established_date: pick_opt_str("established_date", &base.established_date),
        bookkeeping_mode: body["bookkeeping_mode"].as_str().map(|s| s.to_string()).unwrap_or_else(|| base.bookkeeping_mode.clone()),
        takeover_period: pick_opt_str("takeover_period", &base.takeover_period),
        takeover_date: pick_opt_str("takeover_date", &base.takeover_date),
        boundary_policy: body["boundary_policy"].as_str().map(|s| s.to_string()).unwrap_or_else(|| base.boundary_policy.clone()),
        handover_verified: body["handover_verified"].as_bool().unwrap_or(base.handover_verified),
    }
}

async fn takeover_get(State(st): State<AppState>, Tenant(tenant): Tenant, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let cfg = takeover::get_config(&conn)?;
    let checklist = takeover::get_checklist(&conn)?;
    let unverified = service::agency_unverified_obligations(&conn)?;
    let target_ids: Vec<String> = qp(&q, "target_task_ids")
        .map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect())
        .unwrap_or_default();
    let verification_context = takeover::build_verification_context(&conn, target_ids)?;
    Ok(Json(json!({
        "config": cfg,
        "checklist": checklist,
        "agency_unverified_count": unverified.len(),
        "verification_context": verification_context,
    })))
}

async fn takeover_preview(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let base = takeover::get_config(&conn)?;
    let cfg = parse_takeover_config(&body, &base);
    let default_status = body["default_agency_status"].as_str().unwrap_or(takeover::STATUS_AGENCY_UNVERIFIED);
    Ok(Json(takeover::preview_takeover(&conn, cfg, default_status)?))
}

async fn takeover_apply(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let base = takeover::get_config(&conn)?;
    let cfg = parse_takeover_config(&body, &base);
    let default_status = body["default_agency_status"].as_str().unwrap_or(takeover::STATUS_AGENCY_UNVERIFIED);
    let mut overrides: HashMap<String, String> = HashMap::new();
    if let Some(obj) = body.get("boundary_overrides").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() { overrides.insert(k.clone(), s.to_string()); }
        }
    }
    Ok(Json(takeover::apply_takeover(&conn, cfg, default_status, &overrides, "user")?))
}

async fn obligations_batch_agency(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let cutoff = body["cutoff_period"].as_str().or_else(|| body["takeover_period"].as_str()).unwrap_or("");
    let status = body["agency_status"].as_str().unwrap_or(takeover::STATUS_AGENCY_UNVERIFIED);
    Ok(Json(takeover::batch_mark_historical_agency(&conn, cutoff, status, "user")?))
}

async fn obligation_attach_evidence(State(st): State<AppState>, Tenant(tenant): Tenant, Path(id): Path<String>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let filename = body["filename"].as_str().unwrap_or("evidence.bin").to_string();
    let mime = body["mime"].as_str().unwrap_or("application/octet-stream").to_string();
    let bytes = b64_field(&body, "content_base64")?;
    let conn = lock_tenant(&tenant);
    Ok(Json(takeover::attach_obligation_evidence(&conn, &id, &filename, &mime, &bytes, "user")?))
}

async fn takeover_verify_tasks(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let task_ids: Vec<String> = body["task_ids"].as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let evidence_refs: Vec<Value> = body["evidence_refs"].as_array().cloned().unwrap_or_default();
    let note = body["note"].as_str().unwrap_or("");
    Ok(Json(takeover::verify_agency_tasks(&conn, &task_ids, &evidence_refs, note, "ai")?))
}

async fn takeover_reopen_tasks(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let task_ids: Vec<String> = body["task_ids"].as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let reason = body["reason"].as_str().unwrap_or("");
    Ok(Json(takeover::reopen_tasks_as_pending(&conn, &task_ids, reason, "ai")?))
}

async fn takeover_checklist_update(State(st): State<AppState>, Tenant(tenant): Tenant, Json(body): Json<Value>) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    let key = body["item_key"].as_str().unwrap_or("");
    let checked = body["checked"].as_bool().unwrap_or(false);
    let note = body["note"].as_str().unwrap_or("");
    Ok(Json(takeover::update_handover_checklist(&conn, key, checked, note, "ai")?))
}

async fn takeover_complete(State(st): State<AppState>, Tenant(tenant): Tenant) -> ApiResult<Json<Value>> {    let conn = lock_tenant(&tenant);
    Ok(Json(takeover::complete_handover_verification(&conn, "ai")?))
}

// ───────────────────────────── 全局多公司管理 handlers ─────────────────────────────

async fn agency_companies_list(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let list = st.tenants.list_companies_with_stats()?;
    let default_id = st.tenants.default_company_id().unwrap_or_else(|_| crate::tenant::DEFAULT_COMPANY_ID.to_string());
    Ok(Json(json!({
        "companies": list,
        "default_company_id": default_id,
        "scope": {
            "region": "深圳",
            "taxpayer_type": "small_scale",
            "standard": "small_enterprise",
            "label": "深圳市 · 增值税小规模纳税人 · 《小企业会计准则》"
        }
    })))
}

async fn agency_company_create(State(st): State<AppState>, Json(input): Json<CreateCompanyInput>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.create_company(input)?;
    Ok(Json(json!({"ok": true, "company": meta})))
}

async fn agency_company_get(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.get_company(&id)?;
    Ok(Json(json!({"company": meta})))
}

async fn agency_company_update(State(st): State<AppState>, Path(id): Path<String>, Json(input): Json<UpdateCompanyInput>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.update_company(&id, input)?;
    Ok(Json(json!({"ok": true, "company": meta})))
}

async fn agency_company_archive(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.archive_company(&id)?;
    Ok(Json(json!({"ok": true, "company": meta})))
}

async fn agency_company_unarchive(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.unarchive_company(&id)?;
    Ok(Json(json!({"ok": true, "company": meta})))
}

async fn agency_company_set_default(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let meta = st.tenants.set_default_company(&id)?;
    Ok(Json(json!({"ok": true, "company": meta})))
}

async fn agency_company_handover(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Response> {
    let (filename, bytes) = st.tenants.export_handover_zip(&id)?;
    let mut resp = Response::new(axum::body::Body::from(bytes));
    resp.headers_mut().insert(axum::http::header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    let disp = format!("attachment; filename*=UTF-8''{}", urlencoding(&filename));
    if let Ok(v) = HeaderValue::from_str(&disp) {
        resp.headers_mut().insert(axum::http::header::CONTENT_DISPOSITION, v);
    }
    Ok(resp)
}

async fn agency_audit_verify(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    Ok(Json(json!({"ok": st.tenants.verify_agency_chain()?})))
}

async fn agency_overview(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(agency::overview(&st.tenants, &period)?))
}

async fn agency_matrix(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let period = require_period(qp(&q, "period"))?;
    let stage = qp(&q, "stage");
    let risk_only = qp(&q, "risk").map(|v| v == "1" || v.eq_ignore_ascii_case("true")).unwrap_or(false);
    let kw = qp(&q, "q");
    Ok(Json(agency::matrix(&st.tenants, &period, stage.as_deref(), risk_only, kw.as_deref())?))
}

async fn agency_review_queue(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let period = qp(&q, "period");
    if let Some(ref p) = period {
        if ledger::parse_period(p).is_none() {
            return Err(ApiError::bad("invalid_arguments", "期间格式应为 YYYY-MM（月份 01–12）"));
        }
    }
    Ok(Json(agency::review_queue(&st.tenants, period.as_deref())?))
}

async fn agency_calendar(State(st): State<AppState>, Query(q): Query<HashMap<String, String>>) -> ApiResult<Json<Value>> {
    let period = require_period(qp(&q, "period"))?;
    Ok(Json(agency::calendar(&st.tenants, &period)?))
}

async fn agency_intake_dispatch(State(st): State<AppState>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let files: Vec<DispatchFileInput> = serde_json::from_value(body["files"].clone())
        .map_err(|e| ApiError::bad("invalid_arguments", format!("files 格式错误：{}", e)))?;
    if files.is_empty() {
        return Err(ApiError::bad("invalid_arguments", "files 不能为空"));
    }
    let auto_propose = body["auto_propose"].as_bool().unwrap_or(false);
    Ok(Json(agency::dispatch_invoices_with_options(&st.tenants, &files, auto_propose)?))
}

fn urlencoding(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => out.push(*b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

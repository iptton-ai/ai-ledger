//! `POST /api/proposals`（DSH 操作员建「待确认提案」，与模型工具 proposal_create 同路径）+ 本机跨域（CORS）。
//! 起真实 HTTP 服务验证；库是临时隔离库，不碰 data/ai-ledger.db。
use ai_ledger::{ai, api, db, proposal, seed, AppState};
use reqwest::StatusCode;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::PathBuf;

fn seeded() -> Connection {
    let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir).unwrap();
    conn
}

async fn spawn_app() -> String {
    let dir = std::env::temp_dir().join(format!("ai-ledger-proposals-api-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let static_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
    let st = AppState::init(&dir.join("test.db"), data_dir, static_dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, api::router(st)).await.unwrap(); });
    format!("http://127.0.0.1:{}", addr.port())
}

/// 一张合法的云服务费分录（价税合计计入费用，银行支付）。
fn sample() -> Value {
    json!({
        "kind": "voucher", "title": "华为云 12 月云服务费", "date": "2026-12-10", "summary": "华为云 12 月云服务费",
        "lines": [
            {"account": "5602.01", "debit_cents": 10000, "credit_cents": 0, "memo": "华为云 12 月云服务"},
            {"account": "1002.01", "debit_cents": 0, "credit_cents": 10000, "memo": "微众银行支付"}
        ],
        "evidence": ["数电票 26327000000000000116（¥100.00，2026-12-10）"], "confidence": "high",
        "explanation": "小规模纳税人进项不抵扣，按价税合计计入管理费用—云服务。"
    })
}

/// 小规模纳税人借记 2221.01（应交增值税）：借贷平衡、科目合法，但必须被 guard 拦成 blocked。
fn input_vat() -> Value {
    let mut v = sample();
    v["title"] = json!("借记应交增值税（小规模不得抵扣）");
    v["summary"] = json!("小规模纳税人借记进项税");
    v["lines"] = json!([
        {"account": "5602.01", "debit_cents": 9000, "credit_cents": 0},
        {"account": "2221.01", "debit_cents": 1000, "credit_cents": 0},
        {"account": "1002.01", "debit_cents": 0, "credit_cents": 10000}
    ]);
    v
}

#[tokio::test]
async fn http_proposal_create_returns_ready_and_matches_tool_path() {
    let base = spawn_app().await;
    let client = reqwest::Client::new();
    let before: Value = client.get(format!("{}/api/health", base)).send().await.unwrap().json().await.unwrap();

    let r = client.post(format!("{}/api/proposals", base)).json(&sample()).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK, "{}", r.text().await.unwrap());
    let p: Value = r.json().await.unwrap();
    assert_eq!(p["status"], "ready");
    assert!(p["id"].as_str().unwrap().starts_with("prop_"));
    assert_eq!(p["source"], "dsh", "DSH 操作员建的提案要能在审计里与 ai / user 区分");
    assert!(p["conversation_id"].is_null(), "不挂网站会话");
    assert_eq!(p["guards"], json!([]), "{}", p["guards"]);
    assert_eq!(p["payload"]["lines"].as_array().unwrap().len(), 2);
    assert_eq!(p["payload"]["impact"]["cash_cents"], -10000);

    // 只是「待确认提案」：列表里能看到，但没有过账
    let list: Value = client.get(format!("{}/api/proposals", base)).send().await.unwrap().json().await.unwrap();
    assert!(list["proposals"].as_array().unwrap().iter().any(|x| x["id"] == p["id"] && x["status"] == "ready"));
    let after: Value = client.get(format!("{}/api/health", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(after["vouchers"], before["vouchers"], "POST /api/proposals 不是过账");

    // 与模型工具 proposal_create 是同一条内部路径：同样的参数 → 同样的 status / guards / impact
    let conn = seeded();
    let (tool, status) = ai::execute_tool(&conn, "proposal_create", &sample());
    assert_eq!(status, "ok");
    assert_eq!(tool["status"], p["status"]);
    assert_eq!(tool["guards"], p["guards"]);
    assert_eq!(tool["impact"], p["payload"]["impact"]);
    let via_tool = proposal::get(&conn, tool["proposal_id"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(via_tool["source"], "ai", "工具路径的 source 不变");
    assert_eq!(via_tool["payload"]["lines"], p["payload"]["lines"]);
}

#[tokio::test]
async fn http_proposal_create_block_guard_is_200_blocked() {
    let base = spawn_app().await;
    let client = reqwest::Client::new();
    let r = client.post(format!("{}/api/proposals", base)).json(&input_vat()).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK, "block 级 guard 仍返回 200");
    let p: Value = r.json().await.unwrap();
    assert_eq!(p["status"], "blocked");
    let hit = p["guards"].as_array().unwrap().iter().find(|g| g["code"] == "small_scale_input_vat").expect("应命中小规模进项税 guard");
    assert_eq!(hit["severity"], "block");
    assert!(hit["message"].as_str().unwrap().contains("小规模纳税人进项税额不得抵扣"), "{}", hit);

    // 模型工具同样被拦，结论一致
    let conn = seeded();
    let (tool, _) = ai::execute_tool(&conn, "proposal_create", &input_vat());
    assert_eq!(tool["status"], "blocked");
    assert_eq!(tool["guards"], p["guards"]);

    // 被拦截的提案不能确认入账（确认只能在网站上点，且 guard 会再跑一遍）
    let r = client.post(format!("{}/api/proposals/{}/confirm", base, p["id"].as_str().unwrap())).json(&json!({})).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::CONFLICT);
    let e: Value = r.json().await.unwrap();
    assert_eq!(e["code"], "proposal_not_ready");
}

#[tokio::test]
async fn http_proposal_create_invalid_input_is_4xx_with_code() {
    let base = spawn_app().await;
    let client = reqwest::Client::new();
    let dsh_count = |list: &Value| list["proposals"].as_array().unwrap().iter().filter(|p| p["source"] == "dsh").count();
    let list0: Value = client.get(format!("{}/api/proposals", base)).send().await.unwrap().json().await.unwrap();

    // 借贷不平
    let mut bad = sample();
    bad["lines"][1]["credit_cents"] = json!(9000);
    let r = client.post(format!("{}/api/proposals", base)).json(&bad).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let e: Value = r.json().await.unwrap();
    assert_eq!(e["code"], "invalid_entry");
    assert!(e["error"].as_str().unwrap().contains("借贷不平"), "{}", e);

    // 请求体不是合法 JSON → 400，仍是 {error, code}
    let r = client.post(format!("{}/api/proposals", base)).header("content-type", "application/json").body("{\"title\": ").send().await.unwrap();
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    let e: Value = r.json().await.unwrap();
    assert_eq!(e["code"], "invalid_arguments");
    assert!(e["error"].as_str().unwrap().contains("JSON"), "{}", e);

    // 缺必填字段 → 422
    let r = client.post(format!("{}/api/proposals", base)).json(&json!({"title": "缺分录"})).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let e: Value = r.json().await.unwrap();
    assert_eq!(e["code"], "invalid_arguments");
    assert!(e["error"].as_str().unwrap().contains("lines"), "{}", e);

    // 都没落库
    let list1: Value = client.get(format!("{}/api/proposals", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(dsh_count(&list1), dsh_count(&list0));
    assert_eq!(list1["proposals"].as_array().unwrap().len(), list0["proposals"].as_array().unwrap().len());
}

#[tokio::test]
async fn cors_allows_loopback_origins_only_and_pages_stay_frameable() {
    let base = spawn_app().await;
    let client = reqwest::Client::new();
    let acao = |r: &reqwest::Response| r.headers().get("access-control-allow-origin").map(|v| v.to_str().unwrap().to_string());

    for origin in ["http://127.0.0.1:62389", "http://localhost:5173", "http://127.0.0.1", "http://localhost"] {
        let r = client.get(format!("{}/api/health", base)).header("origin", origin).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(acao(&r).as_deref(), Some(origin), "{} 应放行并回显 Origin", origin);
        let vary = r.headers().get("vary").map(|v| v.to_str().unwrap().to_ascii_lowercase()).unwrap_or_default();
        assert!(vary.split(',').any(|h| h.trim() == "origin"), "按 Origin 区分响应，缓存键要带 Vary: Origin（实际 Vary: {}）", vary);
    }
    for origin in ["https://example.com", "http://localhost.evil.com", "http://127.0.0.1.evil.com", "http://127.0.0.1:62389.example.com", "http://127.0.0.1:abc", "null"] {
        let r = client.get(format!("{}/api/health", base)).header("origin", origin).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "非本机来源照常响应，只是不带 CORS 头（浏览器会拦）");
        assert!(acao(&r).is_none(), "{} 不应放行", origin);
    }

    // 预检：壳的源 + POST + content-type（JSON 体）
    let r = client.request(reqwest::Method::OPTIONS, format!("{}/api/proposals", base))
        .header("origin", "http://127.0.0.1:62389")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type")
        .send().await.unwrap();
    assert!(r.status().is_success(), "{}", r.status());
    assert_eq!(acao(&r).as_deref(), Some("http://127.0.0.1:62389"));
    let methods = r.headers().get("access-control-allow-methods").unwrap().to_str().unwrap().to_string();
    for m in ["GET", "POST", "DELETE"] { assert!(methods.split(',').any(|x| x.trim() == m), "allow-methods={}", methods); }
    let headers = r.headers().get("access-control-allow-headers").unwrap().to_str().unwrap().to_ascii_lowercase();
    assert!(headers.contains("content-type"), "allow-headers={}", headers);

    // 预检：非本机来源不放行
    let r = client.request(reqwest::Method::OPTIONS, format!("{}/api/proposals", base))
        .header("origin", "https://example.com").header("access-control-request-method", "POST").send().await.unwrap();
    assert!(acao(&r).is_none());

    // 页面与接口都不带 X-Frame-Options（Electron 壳直接加载本站，不再被 iframe 嵌入；只是保持可被本机工具嵌入）
    for path in ["/", "/api/health"] {
        let r = client.get(format!("{}{}", base, path)).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{}", path);
        assert!(r.headers().get("x-frame-options").is_none(), "{} 不应带 X-Frame-Options", path);
    }
}

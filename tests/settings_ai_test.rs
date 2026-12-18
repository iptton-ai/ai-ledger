use ai_ledger::ai::{self, AiConfig};
use ai_ledger::AppState;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

fn data_dir() -> PathBuf { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data") }
fn static_dir() -> PathBuf { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static") }

fn test_state() -> (AppState, PathBuf) {
    let dir = std::env::temp_dir().join(format!("ai-ledger-settings-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let st = AppState::init(&dir.join("test.db"), data_dir(), static_dir()).unwrap();
    (st, dir)
}

#[test]
fn saved_config_survives_reload_and_key_is_masked() {
    let (st, dir) = test_state();
    assert!(!st.ai_config().enabled());
    let cfg = AiConfig {
        preset: "deepseek".into(),
        base_url: Some("https://api.deepseek.com/v1".into()),
        api_key: Some("sk-test-12345678".into()),
        model: "deepseek-flash".into(),
    };
    { let conn = st.db.lock().unwrap(); cfg.save(&conn).unwrap(); }
    st.set_ai_saved(Some(cfg.clone()));
    assert!(st.ai_config().enabled());
    assert_eq!(st.ai_config().model, "deepseek-flash");
    assert_eq!(cfg.masked_key(), "••••5678");
    assert!(!cfg.masked_key().contains("sk-test"));
    // 重启（重新 init 同一个 DB）后仍能读回设置页保存的配置
    let st2 = AppState::init(&dir.join("test.db"), data_dir(), static_dir()).unwrap();
    assert_eq!(st2.ai_config().model, "deepseek-flash");
    assert_eq!(st2.ai_config().base_url.as_deref(), Some("https://api.deepseek.com/v1"));
    // 清空后回落到环境变量/离线
    { let conn = st.db.lock().unwrap(); AiConfig::clear_saved(&conn).unwrap(); }
    st.set_ai_saved(None);
    { let conn = st.db.lock().unwrap(); assert!(AiConfig::load_saved(&conn).is_none()); }
    assert!(!st.ai_config().enabled());
}

#[test]
fn presets_cover_major_domestic_providers() {
    let ps = ai::presets();
    let arr = ps.as_array().unwrap();
    assert!(arr.len() >= 10);
    for id in ["deepseek", "qwen", "zhipu", "kimi", "doubao", "tencent", "baidu", "minimax", "siliconflow"] {
        assert!(arr.iter().any(|p| p["id"] == id), "missing preset {}", id);
    }
    for p in arr {
        if p["id"] == "custom" { continue; }
        assert!(p["base_url"].as_str().unwrap().starts_with("https://"));
        let models = p["models"].as_array().unwrap();
        assert!(!models.is_empty());
        assert!(models.iter().any(|m| m == &p["default_model"]));
    }
}

#[derive(Clone)]
struct MockState { status: u16, calls: Arc<AtomicI64> }

async fn mock_chat(State(st): State<MockState>, Json(body): Json<Value>) -> (axum::http::StatusCode, Json<Value>) {
    st.calls.fetch_add(1, Ordering::SeqCst);
    let code = axum::http::StatusCode::from_u16(st.status).unwrap();
    if st.status == 200 {
        (code, Json(json!({"model": body["model"], "choices": [{"message": {"role": "assistant", "content": "OK"}}], "usage": {"total_tokens": 12}})))
    } else {
        (code, Json(json!({"error": {"message": "invalid api key"}})))
    }
}

async fn spawn(status: u16) -> (String, Arc<AtomicI64>) {
    let calls = Arc::new(AtomicI64::new(0));
    let st = MockState { status, calls: calls.clone() };
    let app = Router::new().route("/v1/chat/completions", post(mock_chat)).with_state(st);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    (format!("http://{}/v1", addr), calls)
}

#[tokio::test]
async fn test_connection_success_and_failure_paths() {
    let (base, calls) = spawn(200).await;
    let cfg = AiConfig { preset: "custom".into(), base_url: Some(base), api_key: Some("k".into()), model: "mock-model".into() };
    let r = ai::test_connection(&cfg).await;
    assert_eq!(r["ok"], true, "{}", r);
    assert_eq!(r["reply"], "OK");
    assert_eq!(r["usage"]["total_tokens"], 12);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let (base2, _) = spawn(401).await;
    let cfg2 = AiConfig { preset: "custom".into(), base_url: Some(base2), api_key: Some("bad".into()), model: "mock-model".into() };
    let r2 = ai::test_connection(&cfg2).await;
    assert_eq!(r2["ok"], false);
    assert!(r2["error"].as_str().unwrap().contains("401"), "{}", r2);
    assert!(r2["error"].as_str().unwrap().contains("invalid api key"), "{}", r2);
}

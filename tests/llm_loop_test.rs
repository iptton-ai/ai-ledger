use ai_ledger::ai::{self, ChatRequest};
use ai_ledger::AppState;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
struct MockState { calls: Arc<Mutex<i64>>, final_text: Arc<Mutex<String>> }

async fn chat_handler(State(st): State<MockState>, Json(body): Json<Value>) -> Json<Value> {
    let mut n = st.calls.lock().unwrap();
    *n += 1;
    let call_no = *n;
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    let has_tool_result = messages.iter().any(|m| m["role"] == "tool");
    // 第一次调用：模型请求调用工具；第二次：基于工具结果给出最终回答。
    if !has_tool_result {
        return Json(json!({
            "choices": [{"message": {"role": "assistant", "content": null, "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "tax_vat_calc", "arguments": "{\"period\":\"2026-12\"}"}},
                {"id": "call_2", "type": "function", "function": {"name": "policy_search", "arguments": "{\"query\":\"小规模纳税人 增值税 免税\"}"}}
            ]}}],
            "usage": {"total_tokens": 123}
        }));
    }
    let text = st.final_text.lock().unwrap().clone();
    let _ = call_no;
    Json(json!({"choices": [{"message": {"role": "assistant", "content": text}}], "usage": {"total_tokens": 456}}))
}

fn test_state(base: String) -> AppState {
    let dir = std::env::temp_dir().join(format!("ai-ledger-llmtest-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let static_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
    let mut st = AppState::init(&dir.join("test.db"), data_dir, static_dir).unwrap();
    st.ai.base_url = Some(base);
    st.ai.api_key = Some("test-key".into());
    st.ai.model = "mock-model".into();
    st
}

async fn spawn_mock(final_text: &str) -> (String, Arc<Mutex<i64>>) {
    let st = MockState { calls: Arc::new(Mutex::new(0)), final_text: Arc::new(Mutex::new(final_text.to_string())) };
    let calls = st.calls.clone();
    let app = Router::new().route("/v1/chat/completions", post(chat_handler)).with_state(st);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    (format!("http://{}/v1", addr), calls)
}

#[tokio::test]
async fn llm_loop_executes_tools_and_accepts_numbers_from_tool_results() {
    let (base, calls) = spawn_mock("按工具结果：本季销售额未超过 30 万元，增值税及附加为 ¥0.00。依据：财政部 税务总局公告2023年第19号。").await;
    let st = test_state(base);
    let r = ai::chat(&st, ChatRequest { conversation_id: None, message: "这个月要交什么税？".into(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap();
    assert_eq!(r["mode"], "llm");
    assert_eq!(r["reply"]["content"].as_str().unwrap(), "按工具结果：本季销售额未超过 30 万元，增值税及附加为 ¥0.00。依据：财政部 税务总局公告2023年第19号。");
    let names: Vec<String> = r["tool_calls"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
    assert!(names.contains(&"tax_vat_calc".to_string()), "{:?}", names);
    assert!(names.contains(&"policy_search".to_string()));
    assert_eq!(*calls.lock().unwrap(), 2, "应先调工具，再基于结果回答");
    // 回复数字能在工具结果中找到 → 不应有数字出处告警
    let warnings = r["reply"]["meta"]["warnings"].as_array().unwrap();
    assert!(warnings.iter().all(|w| !w.as_str().unwrap().contains("数字出处")), "{:?}", warnings);
    // 工具调用与 run 已落库
    let conn = st.db.lock().unwrap();
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM tool_calls", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 2);
    let mode: String = conn.query_row("SELECT mode FROM ai_runs LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(mode, "llm");
}

#[tokio::test]
async fn llm_loop_flags_numbers_not_found_in_tool_results() {
    let (base, _) = spawn_mock("这个月要交 ¥999.00 的税。").await;
    let st = test_state(base);
    let r = ai::chat(&st, ChatRequest { conversation_id: None, message: "这个月要交什么税？".into(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap();
    let warnings = r["reply"]["meta"]["warnings"].as_array().unwrap();
    assert!(warnings.iter().any(|w| w.as_str().unwrap().contains("999.00")), "{:?}", warnings);
}

#[derive(Clone)]
struct CaptureState { seen: Arc<Mutex<Vec<Value>>> }

async fn capture_handler(State(st): State<CaptureState>, Json(body): Json<Value>) -> Json<Value> {
    st.seen.lock().unwrap().push(body);
    Json(json!({"choices": [{"message": {"role": "assistant", "content": "好的"}}], "usage": {"total_tokens": 5}}))
}

#[tokio::test]
async fn llm_request_includes_current_user_message() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new().route("/v1/chat/completions", post(capture_handler)).with_state(CaptureState { seen: seen.clone() });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let st = test_state(format!("http://{}/v1", addr));
    let r = ai::chat(&st, ChatRequest { conversation_id: None, message: "这个月要交什么税？".into(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap();
    assert_eq!(r["mode"], "llm");
    let seen = seen.lock().unwrap();
    let msgs = seen[0]["messages"].as_array().unwrap();
    let last_user = msgs.iter().rev().find(|m| m["role"] == "user").expect("请求里必须带当前用户消息，否则厂商返回 HTTP 400");
    assert_eq!(last_user["content"], "这个月要交什么税？");
}

async fn bad_request_handler() -> (axum::http::StatusCode, Json<Value>) {
    (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error": {"message": "messages is empty"}})))
}

#[tokio::test]
async fn llm_http_error_surfaces_provider_detail() {
    let app = Router::new().route("/v1/chat/completions", post(bad_request_handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let st = test_state(format!("http://{}/v1", addr));
    let r = ai::chat(&st, ChatRequest { conversation_id: None, message: "这个月要交什么税？".into(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap();
    let text = r["reply"]["content"].as_str().unwrap();
    assert!(text.contains("HTTP 400"), "{}", text);
    assert!(text.contains("messages is empty"), "{}", text);
}


async fn slow_handler() -> Json<Value> {
    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    Json(json!({"choices": [{"message": {"role": "assistant", "content": "太晚了"}}]}))
}

#[tokio::test]
async fn chat_stop_interrupts_inflight_request() {
    let app = Router::new().route("/v1/chat/completions", post(slow_handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let st = test_state(format!("http://{}/v1", addr));
    let st2 = st.clone();
    let h = tokio::spawn(async move {
        ai::chat(&st2, ChatRequest { conversation_id: None, message: "慢问题".into(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap()
    });
    let mut flag = None;
    for _ in 0..100 {
        if let Some((f, _)) = st.active_chats.lock().unwrap().values().next().cloned() { flag = Some(f); break; }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let flag = flag.expect("chat 应登记 active_chats");
    flag.store(true, std::sync::atomic::Ordering::SeqCst);
    let r = tokio::time::timeout(std::time::Duration::from_secs(5), h).await.expect("停止应及时返回").unwrap();
    assert_eq!(r["reply"]["content"], "已停止生成。");
    assert_eq!(r["mode"], "llm");
    assert!(st.active_chats.lock().unwrap().is_empty(), "结束后要清掉 active 标记");
}


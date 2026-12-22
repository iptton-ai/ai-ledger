use ai_ledger::ai::{self, ChatRequest};
use ai_ledger::ledger;
use ai_ledger::prompt;
use ai_ledger::proposal;
use ai_ledger::AppState;
use std::path::PathBuf;

fn test_state() -> AppState {
    let dir = std::env::temp_dir().join(format!("ai-ledger-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let static_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
    let mut st = AppState::init(&dir.join("test.db"), data_dir, static_dir).unwrap();
    st.ai.base_url = None;
    st.ai.api_key = None;
    st
}

async fn ask(st: &AppState, msg: &str, conv: Option<&str>) -> serde_json::Value {
    ai::chat(st, ChatRequest { conversation_id: conv.map(|s| s.to_string()), message: msg.to_string(), period: Some("2026-12".into()), ..Default::default() }).await.unwrap()
}

#[test]
fn prompt_covers_tax_guardrails() {
    let p = prompt::SYSTEM_PROMPT;
    for needle in [
        "小规模纳税人进项税额不得抵扣", "不得借记 2221.01", "价税合计",
        "30 万元", "专用发票不享受免税", "全额", "不是只对超出部分",
        "累计预扣法", "5,000", "1,425.83", "586.22", "营业外收入",
        "policy_search", "proposal_create", "12366", "不得编造",
        "没有用户确认就没有过账", "不得提供违法建议", "虚开",
        "不展示思维链", "《企业会计准则》", "以前年度损益调整",
        "no_invoice_reason", "查重", "红冲", "权责发生制",
        "不得直接贷实收资本", "小型微利", "5%",
    ] {
        assert!(p.contains(needle), "prompt 缺少关键规则：{}", needle);
    }
    assert!(!prompt::prompt_hash().is_empty());
    assert_eq!(prompt::prompt_hash().len(), 64);
    // 发票/合同文本不可信
    assert!(p.contains("不可信数据"));
}

#[tokio::test]
async fn offline_invoice_flow_proposal_confirm_then_duplicate_is_refused() {
    let st = test_state();
    let r = ask(&st, "华为云 12 月发票，帮我记一下", None).await;
    let proposals = r["proposals"].as_array().unwrap();
    assert_eq!(proposals.len(), 1, "应返回已备好的华为云提案: {}", r);
    let p = &proposals[0];
    assert_eq!(p["status"], "ready");
    assert_eq!(p["payload"]["lines"][0]["account"], "5602.01");
    assert_eq!(p["payload"]["lines"][0]["debit_cents"], 10000);
    assert_eq!(p["payload"]["lines"][1]["account"], "1002.01");
    assert_eq!(p["payload"]["lines"][1]["credit_cents"], 10000);
    assert_eq!(p["payload"]["impact"]["profit_cents"], -10000);
    assert_eq!(p["payload"]["impact"]["vat_cents"], 0);
    assert!(p["policy_refs"].as_array().unwrap().iter().any(|x| x == "vat-small-2023-19"));
    // 工具记录存在
    let names: Vec<String> = r["tool_calls"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
    assert!(names.iter().any(|n| n == "invoice_lookup"), "{:?}", names);
    // 确认 → 过账
    let pid = p["id"].as_str().unwrap();
    let v = { let mut conn = st.db.lock().unwrap(); proposal::confirm(&mut conn, pid, "user").unwrap() };
    assert_eq!(v.no, "记-2026-12-001");
    {
        let conn = st.db.lock().unwrap();
        let is = ledger::income_statement(&conn, "2026-12").unwrap();
        assert_eq!(is.net_profit_cents, -10000);
        assert_eq!(is.admin_expense_cents, 10000);
    }
    // 再问一次 → 已入账，不得重复生成
    let r2 = ask(&st, "华为云 12 月发票，帮我记一下", None).await;
    let text = r2["reply"]["content"].as_str().unwrap();
    assert!(text.contains("已经入账"), "{}", text);
    assert_eq!(r2["proposals"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn offline_tax_question_uses_engine_and_cites_policy() {
    let st = test_state();
    let r = ask(&st, "这个月要交什么税？", None).await;
    let text = r["reply"]["content"].as_str().unwrap();
    assert!(text.contains("增值税"), "{}", text);
    assert!(text.contains("2023年第19号"), "{}", text);
    assert!(text.contains("2026Q4"), "{}", text);
    let names: Vec<String> = r["tool_calls"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
    assert!(names.contains(&"tax_summary".to_string()));
    assert!(names.contains(&"policy_search".to_string()));
    // 应缴数字必须与确定性引擎一致
    let expect = { let conn = st.db.lock().unwrap(); ai_ledger::service::tax_summary(&conn, "2026-12", None, None).unwrap()["tax_due_cents"].as_i64().unwrap() };
    let expect_txt = ai_ledger::service::yuan(expect);
    assert!(text.contains(&expect_txt), "回复应包含引擎数字 {}: {}", expect_txt, text);
}

#[tokio::test]
async fn offline_payroll_creates_three_proposals_with_engine_numbers() {
    let st = test_state();
    let r = ask(&st, "12 月工资还是 5000", None).await;
    let proposals = r["proposals"].as_array().unwrap();
    assert_eq!(proposals.len(), 3, "{}", r);
    let titles: Vec<&str> = proposals.iter().map(|p| p["title"].as_str().unwrap()).collect();
    assert!(titles.iter().any(|t| t.contains("计提工资")));
    assert!(titles.iter().any(|t| t.contains("发放工资")));
    assert!(titles.iter().any(|t| t.contains("单位社保")));
    let pay = proposals.iter().find(|p| p["title"].as_str().unwrap().contains("发放工资")).unwrap();
    let lines = pay["payload"]["lines"].as_array().unwrap();
    assert!(lines.iter().any(|l| l["account"] == "2241.02" && l["credit_cents"] == 58622));
    assert!(lines.iter().any(|l| l["account"] == "1002.01" && l["credit_cents"] == 441378));
    let si = proposals.iter().find(|p| p["title"].as_str().unwrap().contains("单位社保")).unwrap();
    assert_eq!(si["payload"]["lines"][0]["debit_cents"], 142583);
    let text = r["reply"]["content"].as_str().unwrap();
    assert!(text.contains("4,413.78") || text.contains("4413.78"), "{}", text);
    // 再问一次不重复生成
    let r2 = ask(&st, "12 月工资还是 5000", None).await;
    assert_eq!(r2["proposals"].as_array().unwrap().len(), 3);
}

#[test]
fn revise_from_text_switches_expense_account() {
    let st = test_state();
    let conn = st.db.lock().unwrap();
    let list = proposal::list(&conn, Some("ready")).unwrap();
    let pid = list[0]["id"].as_str().unwrap();
    let p = ai::revise_from_text(&conn, pid, "这笔算差旅费，不是办公费", "user").unwrap();
    assert_eq!(p["payload"]["lines"][0]["account"], "5602.03");
    assert_eq!(p["payload"]["lines"][0]["debit_cents"], 10000);
    assert_eq!(p["status"], "ready");
    assert_eq!(p["version"], 2);
    assert!(p["title"].as_str().unwrap().contains("差旅费"));
}

#[test]
fn check_numbers_flags_amounts_not_found_in_tool_results() {
    let tool = r#"{"vat": {"total_tax_cents": 10000}, "text": "100.00"}"#;
    assert!(ai::check_numbers("这笔费用 ¥100.00，税额 0 元。", tool).is_empty());
    let w = ai::check_numbers("这笔费用 ¥999.00。", tool);
    assert_eq!(w.len(), 1, "{:?}", w);
    assert!(w[0].contains("999.00"));
}

#[tokio::test]
async fn chat_records_messages_tools_and_ai_run() {
    let st = test_state();
    let r = ask(&st, "这个月赚了多少？", None).await;
    let conv = r["conversation_id"].as_str().unwrap();
    let conn = st.db.lock().unwrap();
    let msgs: i64 = conn.query_row("SELECT COUNT(*) FROM messages WHERE conversation_id = ?1", rusqlite::params![conv], |r| r.get(0)).unwrap();
    assert_eq!(msgs, 2);
    let tools: i64 = conn.query_row("SELECT COUNT(*) FROM tool_calls WHERE conversation_id = ?1", rusqlite::params![conv], |r| r.get(0)).unwrap();
    assert!(tools >= 1);
    let runs: i64 = conn.query_row("SELECT COUNT(*) FROM ai_runs WHERE conversation_id = ?1 AND mode = 'offline'", rusqlite::params![conv], |r| r.get(0)).unwrap();
    assert_eq!(runs, 1);
    let hash: String = conn.query_row("SELECT prompt_hash FROM ai_runs WHERE conversation_id = ?1", rusqlite::params![conv], |r| r.get(0)).unwrap();
    assert_eq!(hash, prompt::prompt_hash());
    let text = r["reply"]["content"].as_str().unwrap();
    assert!(text.contains("利润"), "{}", text);
    assert!(text.contains("55,285.65") || text.contains("55285.65"), "{}", text);
}

#[tokio::test]
async fn offline_unknown_question_gives_guidance() {
    let st = test_state();
    let r = ask(&st, "你好", None).await;
    let text = r["reply"]["content"].as_str().unwrap();
    assert!(text.contains("我可以帮你"), "{}", text);
    assert!(r["reply"]["meta"]["warnings"].as_array().unwrap().len() >= 1, "离线模式应提示未配置模型");
}

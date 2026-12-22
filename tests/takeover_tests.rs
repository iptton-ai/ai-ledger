use ai_ledger::api;
use ai_ledger::db;
use ai_ledger::seed;
use ai_ledger::service;
use ai_ledger::takeover::{self, TakeoverConfig};
use ai_ledger::tax;
use ai_ledger::AppState;
use base64::Engine;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

async fn spawn_app() -> (String, PathBuf) {
    let dir = std::env::temp_dir().join(format!("ai_ledger_tk_{}", uuid::Uuid::new_v4().simple()));
    let data = dir.join("data");
    let static_dir = dir.join("static");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(&static_dir).unwrap();
    let src_data = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    for name in [
        "seed_company.json",
        "accounts_66.json",
        "policies.json",
        "seed_vouchers.json",
        "seed_legacy_statuses.json",
        "subaccounts.json",
        "seed_payroll.json",
    ] {
        let p = src_data.join(name);
        if p.exists() {
            std::fs::copy(&p, data.join(name)).unwrap();
        }
    }
    let st = AppState::init(&data.join("ai-ledger.db"), data, static_dir).unwrap();
    let app = api::router(st);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{}", addr), dir)
}

#[test]
fn self_managed_keeps_all_tasks_pending() {
    let cfg = TakeoverConfig {
        bookkeeping_mode: "self_managed".into(),
        ..Default::default()
    };
    let items = tax::build_obligations("2025-12-01", "2026-06-30");
    assert!(!items.is_empty());
    for item in &items {
        let ev = takeover::evaluate_task_on_takeover(item, &cfg, "agency_unverified");
        assert_eq!(ev.status, "pending", "{}", item.id);
        assert!(!ev.need_agency_data_merge, "{}", item.id);
        assert!(!ev.requires_boundary_confirm, "{}", item.id);
    }
}

#[test]
fn month_start_takeover_flags_cross_boundary_and_special_annual() {
    let cfg = TakeoverConfig {
        established_date: Some("2025-01-01".into()),
        bookkeeping_mode: "takeover_from_agency".into(),
        takeover_period: Some("2026-01".into()),
        takeover_date: Some("2026-01-01".into()),
        boundary_policy: "by_period".into(),
        handover_verified: false,
    };
    let items = tax::build_obligations("2025-12-01", "2026-06-30");
    let find = |id: &str| items.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("missing {}", id));

    // iit:2026-01 属期 2025-12 < 2026-01，截止 2026-01-20 >= 2026-01-01 → 跨边界待确认
    let iit_jan = find("iit:2026-01");
    assert_eq!(iit_jan.period_start_month, "2025-12");
    assert_eq!(iit_jan.period_end_month, "2025-12");
    let ev = takeover::evaluate_task_on_takeover(iit_jan, &cfg, "agency_unverified");
    assert_eq!(ev.status, "agency_unverified");
    assert!(ev.requires_boundary_confirm);

    // 2025Q4 属期 2025-10..2025-12 < 2026-01，截止 2026-01-15 >= 2026-01-01 → 跨边界待确认
    for id in ["vat:2025Q4", "cit:2025Q4", "fs:2025Q4"] {
        let t = find(id);
        assert_eq!(t.period_start_month, "2025-10", "{}", id);
        assert_eq!(t.period_end_month, "2025-12", "{}", id);
        let ev = takeover::evaluate_task_on_takeover(t, &cfg, "agency_unverified");
        assert_eq!(ev.status, "agency_unverified", "{}", id);
        assert!(ev.requires_boundary_confirm, "{}", id);
    }

    // social:2026-01 属期 2026-01 >= 2026-01 → pending
    let soc = find("social:2026-01");
    let ev = takeover::evaluate_task_on_takeover(soc, &cfg, "agency_unverified");
    assert_eq!(ev.status, "pending");
    assert!(!ev.requires_boundary_confirm);

    // social-declare:2026 截止 2026-02-02 (or 01-31工作日) >= 2026-01-01 → pending
    let sd = find("social-declare:2026");
    let ev = takeover::evaluate_task_on_takeover(sd, &cfg, "agency_unverified");
    assert_eq!(ev.status, "pending");
    assert!(!ev.requires_boundary_confirm);
}

#[test]
fn mid_quarter_takeover_marks_need_agency_data_merge() {
    let cfg = TakeoverConfig {
        bookkeeping_mode: "takeover_from_agency".into(),
        takeover_period: Some("2026-02".into()),
        takeover_date: Some("2026-02-01".into()),
        boundary_policy: "by_period".into(),
        ..Default::default()
    };
    let items = tax::build_obligations("2026-01-01", "2026-06-30");
    for id in ["vat:2026Q1", "cit:2026Q1", "fs:2026Q1"] {
        let t = items.iter().find(|i| i.id == id).unwrap();
        let ev = takeover::evaluate_task_on_takeover(t, &cfg, "agency_unverified");
        assert_eq!(ev.status, "pending", "{}", id);
        assert!(ev.need_agency_data_merge, "{}", id);
    }
    // 2026-02 社保为当月，正常 pending 且无需合并
    let soc = items.iter().find(|i| i.id == "social:2026-02").unwrap();
    let ev = takeover::evaluate_task_on_takeover(soc, &cfg, "agency_unverified");
    assert_eq!(ev.status, "pending");
    assert!(!ev.need_agency_data_merge);
}

#[test]
fn changing_takeover_period_is_idempotent_and_preserves_done_self_and_manual_overrides() {
    let conn = seeded();
    // 标记 social:2026-02 为 done_self，iit:2026-03 为人工锁定 pending
    conn.execute("UPDATE tax_obligations SET status = 'done_self', note = '自己办完了' WHERE id = 'social:2026-02'", []).unwrap();
    conn.execute("UPDATE tax_obligations SET status = 'pending', is_manual_override = 1, note = '手动保留' WHERE id = 'iit:2026-03'", []).unwrap();

    // 1) 后移到 2026-06
    let cfg_jun = TakeoverConfig {
        bookkeeping_mode: "takeover_from_agency".into(),
        takeover_period: Some("2026-06".into()),
        takeover_date: Some("2026-06-01".into()),
        boundary_policy: "by_period".into(),
        ..Default::default()
    };
    takeover::apply_takeover(&conn, cfg_jun.clone(), "agency_unverified", &HashMap::new(), "test").unwrap();

    let soc_st: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'social:2026-02'", [], |r| r.get(0)).unwrap();
    assert_eq!(soc_st, "done_self", "不得覆盖 done_self");
    let iit3_st: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'iit:2026-03'", [], |r| r.get(0)).unwrap();
    assert_eq!(iit3_st, "pending", "不得覆盖人工锁定记录");
    let soc4_st: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'social:2026-04'", [], |r| r.get(0)).unwrap();
    assert_eq!(soc4_st, "agency_unverified");

    // 再次应用幂等
    let res2 = takeover::apply_takeover(&conn, cfg_jun, "agency_unverified", &HashMap::new(), "test").unwrap();
    assert_eq!(res2["summary"]["changed_to_agency"], 0);
    assert_eq!(res2["summary"]["changed_to_pending"], 0);

    // 2) 前移到 2026-03：仅恢复代账状态且非人工覆盖的记录
    let cfg_mar = TakeoverConfig {
        bookkeeping_mode: "takeover_from_agency".into(),
        takeover_period: Some("2026-03".into()),
        takeover_date: Some("2026-03-01".into()),
        boundary_policy: "by_period".into(),
        ..Default::default()
    };
    takeover::apply_takeover(&conn, cfg_mar, "agency_unverified", &HashMap::new(), "test").unwrap();
    let soc4_after: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'social:2026-04'", [], |r| r.get(0)).unwrap();
    assert_eq!(soc4_after, "pending", "前移后应恢复为 pending");
    let soc_still: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'social:2026-02'", [], |r| r.get(0)).unwrap();
    assert_eq!(soc_still, "done_self");
}

#[test]
fn verification_writeback_tools_and_overdue_filtering() {
    let conn = seeded();
    // 批量将 2026-06 前设为代账未核验
    takeover::batch_mark_historical_agency(&conn, "2026-06", "agency_unverified", "user").unwrap();
    let today = db::today();
    let overdue_after = service::overdue_obligations(&conn, &today).unwrap();
    assert!(overdue_after.iter().all(|o| o.status == "pending"), "逾期统计必须严格限定 pending");

    // 构造上下文
    let unverified = service::agency_unverified_obligations(&conn).unwrap();
    assert!(!unverified.is_empty());
    let first_id = unverified[0].id.clone();
    let ctx = takeover::build_verification_context(&conn, vec![first_id.clone()]).unwrap();
    assert_eq!(ctx["intent"], "handover_tax_verify");
    assert_eq!(ctx["takeover_period"], "2026-06");
    assert_eq!(ctx["target_task_ids"], json!([first_id]));

    // 未清零前完成核验应被阻塞
    let blocked = takeover::complete_handover_verification(&conn, "ai").unwrap();
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["handover_verified"], false);
    assert!(!blocked["blockers"].as_array().unwrap().is_empty());

    // 将一条转回待办（锁定 is_manual_override = 1）
    takeover::reopen_tasks_as_pending(&conn, &[first_id.clone()], "税局未查到申报记录，需补报", "ai").unwrap();
    let (st, mo): (String, i64) = conn
        .query_row("SELECT status, is_manual_override FROM tax_obligations WHERE id = ?1", params![first_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(st, "pending");
    assert_eq!(mo, 1);

    // 其余全部核验通过
    let remain: Vec<String> = service::agency_unverified_obligations(&conn).unwrap().into_iter().map(|o| o.id).collect();
    if !remain.is_empty() {
        takeover::verify_agency_tasks(&conn, &remain, &[json!({"doc_id": "doc_test", "filename": "完税证明.pdf"})], "已与税局比对一致", "ai").unwrap();
    }
    assert_eq!(service::agency_unverified_obligations(&conn).unwrap().len(), 0);

    // 必填安全项未勾选时仍被阻塞
    let blocked2 = takeover::complete_handover_verification(&conn, "ai").unwrap();
    assert_eq!(blocked2["ok"], false);

    // 勾选两项必填安全项后可完成核验
    takeover::update_handover_checklist(&conn, "etax_unbind_agent", true, "已解绑原代账", "ai").unwrap();
    takeover::update_handover_checklist(&conn, "iit_client_records", true, "已重置密码", "ai").unwrap();
    let done = takeover::complete_handover_verification(&conn, "ai").unwrap();
    assert_eq!(done["ok"], true);
    assert_eq!(done["handover_verified"], true);
    assert!(takeover::get_config(&conn).unwrap().handover_verified);
}

#[tokio::test]
async fn http_takeover_endpoints_and_skill_routing() {
    let (base, dir) = spawn_app().await;
    let client = reqwest::Client::new();

    // 1) preview
    let pv: Value = client
        .post(format!("{}/api/company/takeover/preview", base))
        .json(&json!({"bookkeeping_mode": "takeover_from_agency", "takeover_period": "2026-06"}))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(pv["config"]["takeover_period"], "2026-06");

    // 2) batch-agency
    let ba: Value = client
        .post(format!("{}/api/obligations/batch-agency", base))
        .json(&json!({"cutoff_period": "2026-06", "agency_status": "agency_unverified"}))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(ba["ok"], true);

    // 3) upload evidence
    let ev: Value = client
        .post(format!("{}/api/obligations/social:2026-04/evidence", base))
        .json(&json!({
            "filename": "receipt.pdf",
            "mime": "application/pdf",
            "content_base64": base64::engine::general_purpose::STANDARD.encode(b"fake pdf")
        }))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(ev["ok"], true);
    assert!(ev["evidence_ref"]["doc_id"].as_str().is_some());

    // 4) chat skill routing (offline)
    let chat_res: Value = client
        .post(format!("{}/api/chat", base))
        .json(&json!({
            "period": "2026-12",
            "message": "发起税局核验",
            "skill": "handover_tax_verify",
            "context": {"intent": "handover_tax_verify", "takeover_period": "2026-06", "unverified_tasks_summary": [{"id": "social:2026-04"}], "pending_checklist_items": [{"key": "etax_unbind_agent"}]}
        }))
        .send().await.unwrap().json().await.unwrap();
    let reply = chat_res["reply"]["content"].as_str().unwrap_or("");
    assert!(reply.contains("handover_tax_verify"), "{}", reply);
    assert!(reply.contains("阶段一"), "{}", reply);

    let _ = std::fs::remove_dir_all(&dir);
}

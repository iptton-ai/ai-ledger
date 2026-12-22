use ai_ledger::db;
use ai_ledger::reconcile;
use rusqlite::Connection;
use serde_json::json;

fn conn() -> Connection {
    let conn = db::in_memory().unwrap();
    reconcile::ensure_schema(&conn).unwrap();
    conn
}

#[test]
fn ensure_schema_is_idempotent_and_tables_exist() {
    let conn = db::in_memory().unwrap();
    reconcile::ensure_schema(&conn).unwrap();
    reconcile::ensure_schema(&conn).unwrap();
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='tax_reconciliations'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
    // 唯一键 (period, tax_type)
    let idx: i64 = conn
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='tax_reconciliations' AND sql LIKE '%UNIQUE%'", [], |r| r.get(0))
        .unwrap_or(0);
    let _ = idx; // SQLite 自动唯一索引可能未在 sqlite_master.sql 暴露，下面用行为断言唯一性
    assert!(reconcile::list(&conn, None).unwrap().is_empty());
}

#[test]
fn save_computes_diff_and_upserts_on_period_tax_type() {
    let conn = conn();
    let r = reconcile::save(
        &conn,
        &json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 123456, "accountant_amount_cents": 120000, "note": "代账已申报"}),
        "user",
    )
    .unwrap();
    assert_eq!(r["period"], "2026-12");
    assert_eq!(r["tax_type"], "vat");
    assert_eq!(r["plugin_amount_cents"], 123456);
    assert_eq!(r["accountant_amount_cents"], 120000);
    assert_eq!(r["diff_cents"], 3456);
    assert_eq!(r["note"], "代账已申报");
    let id = r["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("rec_"));
    assert!(r["created_at"].as_str().is_some());
    assert_eq!(r["created_at"], r["updated_at"]);

    // 同 (period, tax_type) 再保存 → 更新同一行，不新增
    let r2 = reconcile::save(
        &conn,
        &json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 100000, "accountant_amount_cents": 150000}),
        "user",
    )
    .unwrap();
    assert_eq!(r2["id"], id);
    assert_eq!(r2["diff_cents"], -50000);
    // 未传 note 的更新保留原备注
    assert_eq!(r2["note"], "代账已申报");
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM tax_reconciliations", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);

    // 显式传空串才清空备注
    let r3 = reconcile::save(
        &conn,
        &json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 0, "accountant_amount_cents": 0, "note": ""}),
        "user",
    )
    .unwrap();
    assert_eq!(r3["id"], id);
    assert_eq!(r3["note"], "");
    assert_eq!(r3["diff_cents"], 0);

    // 不同税种是另一行
    let cit = reconcile::save(
        &conn,
        &json!({"period": "2026-12", "tax_type": "cit", "plugin_amount_cents": 5000, "accountant_amount_cents": 4000}),
        "user",
    )
    .unwrap();
    assert_ne!(cit["id"], id);
    assert_eq!(cit["diff_cents"], 1000);
    assert_eq!(reconcile::list(&conn, Some("2026-12")).unwrap().len(), 2);
}

#[test]
fn list_filters_by_period_and_validates_period() {
    let conn = conn();
    for (period, tax_type, p, a) in [
        ("2026-12", "vat", 100, 90),
        ("2026-12", "iit", 200, 210),
        ("2026-11", "vat", 300, 300),
    ] {
        reconcile::save(
            &conn,
            &json!({"period": period, "tax_type": tax_type, "plugin_amount_cents": p, "accountant_amount_cents": a}),
            "user",
        )
        .unwrap();
    }
    let all = reconcile::list(&conn, None).unwrap();
    assert_eq!(all.len(), 3);
    assert_eq!(all[0]["period"], "2026-12"); // 期间倒序
    assert_eq!(all[0]["tax_type"], "iit"); // 同期间按税种排序：iit < vat
    assert_eq!(all[1]["tax_type"], "vat");
    assert_eq!(all[2]["period"], "2026-11");
    let dec = reconcile::list(&conn, Some("2026-12")).unwrap();
    assert_eq!(dec.len(), 2);
    assert!(dec.iter().all(|r| r["period"] == "2026-12"));
    let nov = reconcile::list(&conn, Some("2026-11")).unwrap();
    assert_eq!(nov.len(), 1);
    assert_eq!(nov[0]["diff_cents"], 0);
    assert!(reconcile::list(&conn, Some("2026-13")).is_err());
    assert!(reconcile::list(&conn, Some("2026-1")).is_err());
    assert!(reconcile::list(&conn, Some("2026-12-01")).is_err());
}

#[test]
fn save_validates_period_tax_type_and_integer_cents() {
    let conn = conn();
    let cases = vec![
        json!({"period": "2026-13", "tax_type": "vat", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-1", "tax_type": "vat", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12-01", "tax_type": "vat", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "", "tax_type": "vat", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "   ", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "plugin_amount_cents": 1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 1.5, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": "100", "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": -1, "accountant_amount_cents": 1}),
        json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 1, "accountant_amount_cents": 1, "note": 123}),
        json!("not an object"),
    ];
    for c in cases {
        let err = reconcile::save(&conn, &c, "user").expect_err(&format!("should fail: {}", c));
        assert!(err.to_string().contains("invalid_arguments"), "unexpected error: {}", err);
    }
    assert!(reconcile::list(&conn, None).unwrap().is_empty());
    // 金额缺省按 0 处理
    let r = reconcile::save(&conn, &json!({"period": "2026-12", "tax_type": "vat"}), "user").unwrap();
    assert_eq!(r["plugin_amount_cents"], 0);
    assert_eq!(r["accountant_amount_cents"], 0);
    assert_eq!(r["diff_cents"], 0);
}

#[test]
fn delete_removes_row_writes_event_and_is_idempotent() {
    let conn = conn();
    let r = reconcile::save(
        &conn,
        &json!({"period": "2026-12", "tax_type": "vat", "plugin_amount_cents": 500, "accountant_amount_cents": 450}),
        "accountant-a",
    )
    .unwrap();
    let id = r["id"].as_str().unwrap().to_string();
    reconcile::delete(&conn, &id).unwrap();
    assert!(reconcile::get(&conn, &id).unwrap().is_none());
    assert!(reconcile::list(&conn, None).unwrap().is_empty());
    // 再删一次幂等
    reconcile::delete(&conn, &id).unwrap();
    assert!(reconcile::list(&conn, None).unwrap().is_empty());

    // 审计链完整且记录 actor / action
    assert!(db::verify_event_chain(&conn).unwrap());
    let save_actor: String = conn
        .query_row("SELECT actor FROM events WHERE action = 'reconciliation.save' AND entity = 'tax_reconciliation' AND entity_id = ?1", rusqlite::params![id], |r| r.get(0))
        .unwrap();
    assert_eq!(save_actor, "accountant-a");
    let actions: Vec<String> = conn
        .prepare("SELECT action FROM events ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();
    assert_eq!(actions, vec!["reconciliation.save", "reconciliation.delete"]);
}

#[test]
fn functions_ensure_schema_lazily_on_fresh_db() {
    let conn = db::in_memory().unwrap();
    // 不显式 ensure_schema，直接调用也能用（内部兜底建表）
    assert!(reconcile::list(&conn, None).unwrap().is_empty());
    let r = reconcile::save(&conn, &json!({"period": "2026-11", "tax_type": "social", "plugin_amount_cents": 1, "accountant_amount_cents": 2}), "user").unwrap();
    assert_eq!(r["diff_cents"], -1);
    assert!(reconcile::get(&conn, r["id"].as_str().unwrap()).unwrap().is_some());
}

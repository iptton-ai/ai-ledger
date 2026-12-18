use ai_ledger::backup;
use ai_ledger::db;
use ai_ledger::ledger;
use ai_ledger::models::*;
use ai_ledger::seed;
use rusqlite::Connection;
use std::io::Read;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

fn temp_data_dir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("ai-ledger-test-{}-{}", tag, uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn backup_restore_roundtrip() {
    let mut conn = seeded();
    let dir = temp_data_dir("backup");
    let b = backup::create_backup(&conn, &dir).unwrap();
    let fname = b["file"].as_str().unwrap().to_string();
    assert!(b["audit_chain_ok"].as_bool().unwrap());
    assert!(b["counts"]["vouchers"].as_i64().unwrap() == 95);
    assert!(dir.join("backups").join(&fname).exists());
    let listed = backup::list_backups(&dir).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["file"], fname);
    // 修改账套：新增一张凭证
    let lines = vec![
        LineInput { account: "5602.01".into(), debit_cents: 12345, credit_cents: 0, memo: None, aux: None },
        LineInput { account: "1002.01".into(), debit_cents: 0, credit_cents: 12345, memo: None, aux: None },
    ];
    ledger::post_voucher(&mut conn, NewVoucher { date: "2026-12-09".into(), summary: "备份后新增".into(), lines, evidence: vec![serde_json::json!("测试")], no_invoice_reason: None, source: None, proposal_id: None }, "user").unwrap();
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 96);
    // 恢复
    let r = backup::restore_backup(&mut conn, &dir, &fname).unwrap();
    assert!(r["ok"].as_bool().unwrap());
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 95, "恢复后应回到备份时的 95 张凭证");
    assert!(db::verify_event_chain(&conn).unwrap());
    // 恢复前自动做的 pre-restore 备份存在
    let listed = backup::list_backups(&dir).unwrap();
    assert!(listed.len() >= 2);
    assert!(listed.iter().any(|x| x["file"].as_str().unwrap_or("").contains("backup-")));
    // 路径穿越被拒
    assert!(backup::restore_backup(&mut conn, &dir, "../evil.zip").is_err());
}

#[test]
fn exports_json_csv_beancount_are_wellformed() {
    let conn = seeded();
    let json_text = backup::export_json(&conn).unwrap();
    let v: serde_json::Value = serde_json::from_str(&json_text).unwrap();
    assert_eq!(v["format"], "ai-ledger-export-v1");
    assert_eq!(v["vouchers"].as_array().unwrap().len(), 95);
    let acct_n: i64 = conn.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0)).unwrap();
    assert_eq!(v["accounts"].as_array().unwrap().len() as i64, acct_n);
    // Beancount
    let bean = backup::export_beancount(&conn).unwrap();
    assert!(bean.contains("option \"operating_currency\" \"CNY\""));
    assert!(bean.contains("Assets:Acc1002"));
    assert!(bean.contains("Assets:Acc1001"));
    assert!(bean.contains(" * \"记-2026-01-001"));
    // 每笔交易金额合计为 0
    let mut in_txn = false; let mut sum = 0.0f64;
    for line in bean.lines() {
        if line.starts_with("2026-") && line.contains(" * ") { in_txn = true; sum = 0.0; }
        else if in_txn && line.starts_with("  ") {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 2 { if let Ok(a) = parts[1].parse::<f64>() { sum += a; } }
        } else if in_txn && line.trim().is_empty() { assert!(sum.abs() < 0.001, "unbalanced txn sum {}", sum); in_txn = false; }
    }
    // CSV zip
    let bytes = backup::export_csv_zip(&conn).unwrap();
    assert_eq!(&bytes[0..2], b"PK");
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    let mut names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).unwrap().name().to_string()).collect();
    names.sort();
    assert!(names.contains(&"vouchers.csv".to_string()));
    assert!(names.contains(&"trial_balance.csv".to_string()));
    let mut csv = String::new();
    z.by_name("vouchers.csv").unwrap().read_to_string(&mut csv).unwrap();
    assert!(csv.contains("记-2026-01-001"));
}

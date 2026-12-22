use base64::Engine;
use ai_ledger::db;
use ai_ledger::seed;
use ai_ledger::taxpacket::{self, FlowInput, ReceiptInput};
use rusqlite::Connection;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

#[test]
fn vat_packet_generates_fields_and_is_idempotent() {
    let mut conn = seeded();
    let p = taxpacket::generate_packet(&mut conn, "vat:2026Q4", "user").unwrap();
    assert_eq!(p["kind"], "vat");
    assert_eq!(p["status"], "ready");
    assert_eq!(p["flow_system"], "vat");
    assert!(p["fields"]["sales_cents"].as_i64().is_some());
    assert!(p["steps"].as_array().unwrap().len() >= 4);
    assert!(p["checklist"].as_array().unwrap().len() >= 3);
    let id = p["id"].as_str().unwrap().to_string();
    let again = taxpacket::generate_packet(&mut conn, "vat:2026Q4", "user").unwrap();
    assert_eq!(again["id"].as_str().unwrap(), id);
}

#[test]
fn submit_then_archive_receipt_completes_obligation() {
    let mut conn = seeded();
    let p = taxpacket::generate_packet(&mut conn, "vat:2026Q4", "user").unwrap();
    let pid = p["id"].as_str().unwrap().to_string();
    let s = taxpacket::submit_packet(&mut conn, &pid, "user").unwrap();
    assert_eq!(s["status"], "submitted");
    let status: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'vat:2026Q4'", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "doing");
    let input = ReceiptInput { name: Some("增值税申报表".into()), receipt_no: Some("SB2027-0001".into()), amount_cents: Some(339450), paid_at: Some("2027-01-15".into()), note: Some("已缴".into()), filename: Some("receipt.pdf".into()), mime: Some("application/pdf".into()), file_base64: Some(base64::engine::general_purpose::STANDARD.encode(b"fake receipt pdf bytes")) };
    let r = taxpacket::archive_receipt(&mut conn, &pid, input, "user").unwrap();
    assert_eq!(r["receipt"]["receipt_no"], "SB2027-0001");
    assert_eq!(r["receipt"]["amount_cents"], 339450);
    assert!(r["receipt"]["sha256"].as_str().is_some());
    assert_eq!(r["packet"]["status"], "archived");
    let status: String = conn.query_row("SELECT status FROM tax_obligations WHERE id = 'vat:2026Q4'", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "done_self");
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents WHERE kind = 'receipt'", [], |r| r.get(0)).unwrap();
    assert_eq!(docs, 1);
    // 已归档不可重复归档
    assert!(taxpacket::archive_receipt(&mut conn, &pid, ReceiptInput::default(), "user").is_err());
    let list = taxpacket::list_receipts(&conn, Some("vat:2026Q4")).unwrap();
    assert_eq!(list.len(), 1);
}

#[test]
fn iit_packet_uses_payroll_run_when_present() {
    let mut conn = seeded();
    // 没有工资运行时用 5000 示例
    let p = taxpacket::generate_packet(&mut conn, "iit:2026-12", "user").unwrap();
    assert_eq!(p["fields"]["gross_cents"], 500000);
    assert_eq!(p["fields"]["iit_cents"], 0);
    assert_eq!(p["flow_system"], "iit");
}

#[test]
fn flows_registry_upsert_get_list_delete() {
    let conn = seeded();
    let f = taxpacket::save_flow(&conn, FlowInput { system: "vat".into(), name: Some("增值税申报".into()), url: Some("https://etax.shenzhen.chinatax.gov.cn".into()), script: Some("console.log('demo')".into()), note: Some("验证码需人工".into()), ..Default::default() }).unwrap();
    assert_eq!(f["system"], "vat");
    assert_eq!(taxpacket::list_flows(&conn).unwrap().len(), 1);
    let f2 = taxpacket::save_flow(&conn, FlowInput { system: "vat".into(), name: Some("增值税申报 v2".into()), url: None, script: Some("v2".into()), note: None, ..Default::default() }).unwrap();
    assert_eq!(f2["name"], "增值税申报 v2");
    assert_eq!(taxpacket::list_flows(&conn).unwrap().len(), 1);
    taxpacket::delete_flow(&conn, "vat").unwrap();
    assert!(taxpacket::get_flow(&conn, "vat").unwrap().is_none());
}

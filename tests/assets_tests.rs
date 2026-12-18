use ai_ledger::assets::{self, AssetInput, PrepaidInput};
use ai_ledger::db;
use ai_ledger::ledger;
use ai_ledger::models::*;
use ai_ledger::proposal;
use ai_ledger::seed;
use rusqlite::Connection;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

fn asset() -> AssetInput {
    AssetInput { name: "MacBook Pro".into(), category: Some("电子设备".into()), purchase_date: "2026-11-15".into(), original_cost_cents: 600000, salvage_cents: 0, useful_life_months: 36, note: None }
}

#[test]
fn depreciation_schedule_sums_to_cost_and_last_month_adjusts() {
    let mut conn = seeded();
    let a = assets::add_asset(&mut conn, asset(), "user").unwrap();
    assert_eq!(a["first_period"], "2026-12");
    assert_eq!(a["monthly_depreciation_cents"], 16667);
    let sched = assets::asset_schedule(&conn, a["id"].as_str().unwrap()).unwrap();
    let rows = sched["schedule"].as_array().unwrap();
    assert_eq!(rows.len(), 36);
    let sum: i64 = rows.iter().map(|r| r["amount_cents"].as_i64().unwrap()).sum();
    assert_eq!(sum, 600000);
    assert_eq!(rows[0]["period"], "2026-12");
    assert_eq!(rows[35]["period"], "2029-11");
    assert_ne!(rows[0]["amount_cents"], rows[35]["amount_cents"]); // 最后一个月补差
}

#[test]
fn run_depreciation_creates_proposal_and_confirm_posts_entry() {
    let mut conn = seeded();
    let a = assets::add_asset(&mut conn, asset(), "user").unwrap();
    let aid = a["id"].as_str().unwrap().to_string();
    // 购置当月（2026-11）不计提
    let nov = assets::run_depreciation(&mut conn, "2026-11", "user").unwrap();
    assert_eq!(nov["created"].as_array().unwrap().len(), 0);
    let dec = assets::run_depreciation(&mut conn, "2026-12", "user").unwrap();
    let created = dec["created"].as_array().unwrap();
    assert_eq!(created.len(), 1);
    let p = &created[0];
    assert_eq!(p["kind"], "depreciation");
    assert_eq!(p["status"], "ready");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines[0]["account"], "5602.08");
    assert_eq!(lines[0]["debit_cents"], 16667);
    assert_eq!(lines[1]["account"], "1602");
    assert_eq!(lines[1]["credit_cents"], 16667);
    // 幂等：再次运行不重复生成
    let again = assets::run_depreciation(&mut conn, "2026-12", "user").unwrap();
    assert_eq!(again["created"].as_array().unwrap().len(), 0);
    // 确认 → 过账 → 台账回写
    let pid = p["id"].as_str().unwrap().to_string();
    let v = proposal::confirm(&mut conn, &pid, "user").unwrap();
    assert_eq!(v.lines.len(), 2);
    let sched = assets::asset_schedule(&conn, &aid).unwrap();
    assert_eq!(sched["asset"]["accumulated_cents"], 16667);
    assert_eq!(sched["schedule"][0]["posted"], true);
    assert_eq!(sched["schedule"][0]["voucher_id"], v.id);
    // 再次确认同一提案被拒（已 posted）
    assert!(proposal::confirm(&mut conn, &pid, "user").is_err());
}

#[test]
fn prepaid_amortization_runs_and_marks_entries() {
    let mut conn = seeded();
    let it = assets::add_prepaid(&mut conn, PrepaidInput { name: "一年域名费".into(), total_cents: 120000, start_period: "2026-12".into(), months: 3, expense_account: None, asset_account: None, note: None }, "user").unwrap();
    let iid = it["id"].as_str().unwrap().to_string();
    assert_eq!(it["monthly_cents"], 40000);
    let r = assets::run_amortization(&mut conn, "2026-12", "user").unwrap();
    let created = r["created"].as_array().unwrap();
    assert_eq!(created.len(), 1);
    let p = &created[0];
    assert_eq!(p["kind"], "amortization");
    assert_eq!(p["payload"]["lines"][0]["account"], "5602.09");
    assert_eq!(p["payload"]["lines"][0]["debit_cents"], 40000);
    assert_eq!(p["payload"]["lines"][1]["account"], "1123");
    let pid = p["id"].as_str().unwrap().to_string();
    proposal::confirm(&mut conn, &pid, "user").unwrap();
    let list = assets::list_prepaid(&conn).unwrap();
    let row = list.iter().find(|x| x["id"] == iid.as_str()).unwrap();
    assert_eq!(row["amortized_cents"], 40000);
    assert_eq!(row["remaining_cents"], 80000);
    // 第二期
    let r2 = assets::run_amortization(&mut conn, "2027-01", "user").unwrap();
    assert_eq!(r2["created"].as_array().unwrap().len(), 1);
    assert_eq!(r2["total_cents"], 40000);
}

#[test]
fn rd_summary_collects_4301_and_560210() {
    let mut conn = seeded();
    let lines = vec![
        LineInput { account: "4301.01".into(), debit_cents: 50000, credit_cents: 0, memo: None, aux: None },
        LineInput { account: "1002.01".into(), debit_cents: 0, credit_cents: 50000, memo: None, aux: None },
    ];
    ledger::post_voucher(&mut conn, NewVoucher { date: "2026-12-10".into(), summary: "研发人员工资".into(), lines, evidence: vec![serde_json::json!("工资表")], no_invoice_reason: None, source: None, proposal_id: None }, "user").unwrap();
    let rd = assets::rd_summary(&conn, "2026-12").unwrap();
    assert_eq!(rd["rd_cost_cents"], 50000);
    assert_eq!(rd["total_cents"], 50000);
    assert_eq!(rd["entries"].as_array().unwrap().len(), 1);
}

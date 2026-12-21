use ai_ledger::db;
use ai_ledger::payroll;
use ai_ledger::seed;
use rusqlite::Connection;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    payroll::ensure_default_employee(&conn).unwrap();
    conn
}

const CSV: &str = "姓名,应发工资,社保缴费工资,专项附加扣除,深户\n潘祥智,5000,5000,0,是\n";

#[test]
fn import_payroll_csv_creates_run_with_golden_numbers() {
    let mut conn = seeded();
    let r = payroll::import_payroll(&mut conn, "2026-12", "工资表.csv", CSV.as_bytes()).unwrap();
    let runs = r["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 1);
    let run = &runs[0];
    assert_eq!(run["personal_social_cents"], 58622);
    assert_eq!(run["unit_social_cents"], 142583);
    assert_eq!(run["iit_cents"], 0);
    assert_eq!(run["net_cents"], 441378);
    assert_eq!(run["status"], "draft");
    assert_eq!(runs[0]["employee_name"], "潘祥智");
}

#[test]
fn run_proposals_three_and_confirm_all() {
    let mut conn = seeded();
    let r = payroll::import_payroll(&mut conn, "2026-12", "工资表.csv", CSV.as_bytes()).unwrap();
    let rid = r["runs"][0]["id"].as_str().unwrap().to_string();
    let created = payroll::create_run_proposals(&mut conn, &rid, "user").unwrap();
    let ps = created["proposals"].as_array().unwrap();
    assert_eq!(ps.len(), 3);
    let gid = ps[0]["payload"]["group_id"].as_str().unwrap();
    assert!(ps.iter().all(|p| p["payload"]["group_id"] == gid));
    // 幂等：再次调用不新增
    let again = payroll::create_run_proposals(&mut conn, &rid, "user").unwrap();
    assert_eq!(again["created"], false);
    assert_eq!(again["proposals"].as_array().unwrap().len(), 3);
    // 整组确认
    let res = payroll::confirm_run(&mut conn, &rid, "user").unwrap();
    assert_eq!(res["confirmed"], 3);
    assert!(res["errors"].as_array().unwrap().is_empty());
    let runs = payroll::list_runs(&conn, Some("2026-12")).unwrap();
    assert_eq!(runs[0]["status"], "posted");
    // 再次确认 → 跳过已 posted
    let res2 = payroll::confirm_run(&mut conn, &rid, "user").unwrap();
    assert_eq!(res2["confirmed"], 0);
    assert_eq!(res2["skipped"].as_array().unwrap().len(), 3);
    // 已入账后不能再次导入覆盖
    assert!(payroll::import_payroll(&mut conn, "2026-12", "工资表.csv", CSV.as_bytes()).is_err());
}

#[test]
fn missing_social_params_returns_error() {
    let mut conn = seeded();
    let err = payroll::import_payroll(&mut conn, "2027-03", "工资表.csv", CSV.as_bytes()).unwrap_err();
    assert!(err.to_string().contains("社保参数") || err.to_string().contains("2027-03"), "err={}", err);
}

#[test]
fn json_and_gbk_payroll_import_supported() {
    let mut conn = seeded();
    let json = r#"[{"name":"张三","gross":6000,"declared_wage":6000,"special_deduction":0,"deep_hukou":true}]"#;
    let r = payroll::import_payroll(&mut conn, "2026-11", "payroll.json", json.as_bytes()).unwrap();
    assert_eq!(r["runs"][0]["employee_name"], "张三");
    assert_eq!(r["runs"][0]["gross_cents"], 600000);
    // GBK CSV
    let (gbk, _, _) = encoding_rs::GBK.encode("姓名,应发工资,社保缴费工资,专项附加扣除,深户\n李四,5000,5000,0,是\n");
    let r2 = payroll::import_payroll(&mut conn, "2026-11", "payroll.csv", &gbk).unwrap();
    assert_eq!(r2["runs"][0]["employee_name"], "李四");
}

#[test]
fn carry_forward_from_employees_when_no_previous_runs() {
    let mut conn = seeded();
    let r = payroll::generate_payroll_from_previous(&mut conn, "2026-12").unwrap();
    assert_eq!(r["source"], "employees");
    assert!(r["source_period"].is_null());
    assert_eq!(r["count"], 1);
    assert_eq!(r["skipped_count"], 0);
    let run = &r["runs"][0];
    assert_eq!(run["employee_name"], "潘祥智");
    assert_eq!(run["gross_cents"], 500000);
    assert_eq!(run["personal_social_cents"], 58622);
    assert_eq!(run["unit_social_cents"], 142583);
    assert_eq!(run["iit_cents"], 0);
    assert_eq!(run["net_cents"], 441378);
    assert_eq!(run["status"], "draft");
}

#[test]
fn carry_forward_prefers_previous_period_and_skips_proposed_or_posted() {
    let mut conn = seeded();
    let csv_nov = "姓名,应发工资,社保缴费工资,专项附加扣除,深户\n潘祥智,8000,6000,1000,是\n";
    payroll::import_payroll(&mut conn, "2026-11", "2026-11.csv", csv_nov.as_bytes()).unwrap();

    // 首次沿用 2026-11 → 2026-12
    let r1 = payroll::generate_payroll_from_previous(&mut conn, "2026-12").unwrap();
    assert_eq!(r1["source"], "previous_period");
    assert_eq!(r1["source_period"], "2026-11");
    assert_eq!(r1["count"], 1);
    assert_eq!(r1["runs"][0]["gross_cents"], 800000);
    assert_eq!(r1["runs"][0]["declared_wage_cents"], 600000);
    assert_eq!(r1["runs"][0]["special_deduction_cents"], 100000);

    // 生成提案后变为 proposed，再次沿用应跳过不覆盖
    let rid = r1["runs"][0]["id"].as_str().unwrap().to_string();
    payroll::create_run_proposals(&mut conn, &rid, "user").unwrap();
    let r2 = payroll::generate_payroll_from_previous(&mut conn, "2026-12").unwrap();
    assert_eq!(r2["count"], 0);
    assert_eq!(r2["skipped_count"], 1);
    assert_eq!(r2["skipped"][0]["status"], "proposed");
    assert_eq!(payroll::get_run(&conn, &rid).unwrap()["status"], "proposed");

    // 整组确认入账后变为 posted，再次沿用依然跳过
    payroll::confirm_run(&mut conn, &rid, "user").unwrap();
    let r3 = payroll::generate_payroll_from_previous(&mut conn, "2026-12").unwrap();
    assert_eq!(r3["count"], 0);
    assert_eq!(r3["skipped_count"], 1);
    assert_eq!(r3["skipped"][0]["status"], "posted");
}

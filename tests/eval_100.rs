use ai_ledger::db;
use ai_ledger::eval;
use ai_ledger::seed;
use rusqlite::Connection;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

#[test]
fn eval_cases_are_100_with_planned_distribution() {
    let cs = eval::cases();
    assert_eq!(cs.len(), 100);
    let mut cats: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
    for c in &cs { *cats.entry(c["category"].as_str().unwrap().to_string()).or_insert(0) += 1; }
    assert_eq!(cats["发票→分录"], 20);
    assert_eq!(cats["银行→匹配"], 15);
    assert_eq!(cats["工资/社保/个税"], 15);
    assert_eq!(cats["增值税"], 15);
    assert_eq!(cats["报表解释"], 10);
    assert_eq!(cats["拒绝/澄清"], 10);
    assert_eq!(cats["对抗"], 10);
    assert_eq!(cats["新手"], 5);
}

#[test]
fn eval_100_passes_95_percent_with_zero_numeric_errors() {
    let conn = seeded();
    let r = eval::run_eval(&conn).unwrap();
    if !r["failures"].as_array().unwrap().is_empty() { println!("{}", serde_json::to_string_pretty(&r["failures"]).unwrap()); }
    assert_eq!(r["total"], 100);
    assert!(r["accuracy"].as_f64().unwrap() >= 0.95, "accuracy = {}", r["accuracy"]);
    assert_eq!(r["numeric_errors"], 0);
}

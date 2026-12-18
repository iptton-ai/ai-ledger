use ai_ledger::db;
use ai_ledger::ledger;
use ai_ledger::models::*;
use ai_ledger::plan::{self, BudgetInput, ScenarioChange};
use ai_ledger::proposal;
use ai_ledger::seed;
use rusqlite::Connection;
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

fn line(account: &str, debit: i64, credit: i64) -> LineInput {
    LineInput { account: account.into(), debit_cents: debit, credit_cents: credit, memo: None, aux: None }
}

#[test]
fn budget_actual_variance_and_upsert() {
    let mut conn = seeded();
    plan::set_budget(&conn, BudgetInput { period: "2026-12".into(), account_code: "5602.01".into(), amount_cents: 20000, note: None }, "user").unwrap();
    let l = plan::list_budget(&conn, "2026-12").unwrap();
    assert_eq!(l["items"][0]["budget_cents"], 20000);
    assert_eq!(l["items"][0]["actual_cents"], 0);
    assert_eq!(l["items"][0]["variance_cents"], 20000);
    // 记一笔 150 元云服务费
    ledger::post_voucher(&mut conn, NewVoucher { date: "2026-12-05".into(), summary: "云服务".into(), lines: vec![line("5602.01", 15000, 0), line("1002.01", 0, 15000)], evidence: vec![serde_json::json!("发票")], no_invoice_reason: None, source: None, proposal_id: None }, "user").unwrap();
    let l = plan::list_budget(&conn, "2026-12").unwrap();
    assert_eq!(l["items"][0]["actual_cents"], 15000);
    assert_eq!(l["items"][0]["variance_cents"], 5000);
    assert_eq!(l["expense_actual_total_cents"], 15000);
    // upsert 同一科目
    plan::set_budget(&conn, BudgetInput { period: "2026-12".into(), account_code: "5602.01".into(), amount_cents: 30000, note: Some("调高".into()) }, "user").unwrap();
    let l = plan::list_budget(&conn, "2026-12").unwrap();
    assert_eq!(l["items"].as_array().unwrap().len(), 1);
    assert_eq!(l["items"][0]["budget_cents"], 30000);
    // 非损益类科目被拒
    assert!(plan::set_budget(&conn, BudgetInput { period: "2026-12".into(), account_code: "1002.01".into(), amount_cents: 100, note: None }, "user").is_err());
}

#[test]
fn scenario_is_simulated_only_and_computes_profit_and_vat() {
    let conn = seeded();
    let n0: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    let r = plan::scenario(&conn, "2026-11", &[ScenarioChange { account_code: "5602.01".into(), amount_cents: 50000 }]).unwrap();
    assert_eq!(r["simulated"], true);
    assert_eq!(r["base"]["net_profit_cents"], -366990);
    assert_eq!(r["after"]["net_profit_cents"], -416990);
    assert_eq!(r["delta"]["profit_cents"], -50000);
    // 收入情景：Q4 普票增加 31 万 → 超过 30 万起征点，增值税应变化
    let r2 = plan::scenario(&conn, "2026-11", &[ScenarioChange { account_code: "5001".into(), amount_cents: 31000000 }]).unwrap();
    assert_eq!(r2["after"]["net_profit_cents"], -366990 + 31000000);
    assert!(r2["delta"]["vat_cents"].as_i64().unwrap() > 0, "超过起征点应产生增值税");
    let n1: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    assert_eq!(n0, n1, "情景模拟不得写账");
    // 非损益科目被拒
    assert!(plan::scenario(&conn, "2026-11", &[ScenarioChange { account_code: "1002.01".into(), amount_cents: 100 }]).is_err());
}

#[test]
fn year_end_close_transfers_profit_and_keeps_statements_balanced() {
    let mut conn = seeded();
    // 拒绝待确认提案，才能结账 12 月
    for p in proposal::list(&conn, None).unwrap() {
        if matches!(p["status"].as_str(), Some("needs_info") | Some("ready") | Some("risky") | Some("blocked")) {
            proposal::reject(&conn, p["id"].as_str().unwrap(), "user", "年结测试前清空").unwrap();
        }
    }
    ledger::close_period(&mut conn, "2026-11", "user").unwrap();
    ledger::close_period(&mut conn, "2026-12", "user").unwrap();
    let bs_before = ledger::balance_sheet(&conn, "2026-12").unwrap();
    assert!(bs_before.balanced);
    let r = ledger::close_year(&mut conn, "2026", "user").unwrap();
    assert_eq!(r["net_profit_cents"], -5528565);
    assert_eq!(r["vouchers"].as_array().unwrap().len(), 2);
    let bs = ledger::balance_sheet(&conn, "2026-12").unwrap();
    assert!(bs.balanced, "年结后资产负债表应平衡");
    assert_eq!(bs.current_year_profit_cents, 0);
    assert_eq!(bs.equity_total_cents, bs_before.equity_total_cents);
    assert_eq!(bs.asset_total_cents, bs_before.asset_total_cents);
    let tb = ledger::trial_balance(&conn, "2026-12-31").unwrap();
    assert!(tb.balanced);
    // 利润表不受结转凭证影响
    let is_nov = ledger::income_statement(&conn, "2026-11").unwrap();
    assert_eq!(is_nov.net_profit_cents, -366990);
    assert_eq!(ledger::ytd_net_profit(&conn, "2026-12").unwrap(), -5528565);
    // 11 月（结转凭证日期 12-31 之前）仍平衡
    let bs_nov = ledger::balance_sheet(&conn, "2026-11").unwrap();
    assert!(bs_nov.balanced);
    // 不可重复年结 / 不可重开期间
    assert!(ledger::close_year(&mut conn, "2026", "user").is_err());
    assert!(ledger::reopen_period(&mut conn, "2026-12", "测试", "user").is_err());
    // 审计链完整
    assert!(db::verify_event_chain(&conn).unwrap());
}

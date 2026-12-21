use ai_ledger::db;
use ai_ledger::ledger;
use ai_ledger::models::*;
use ai_ledger::proposal::{self, NewProposalInput};
use ai_ledger::seed;
use rusqlite::Connection;
use serde_json::json;
use std::path::PathBuf;

fn data_dir() -> PathBuf { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data") }

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir()).unwrap();
    conn
}

fn line(account: &str, debit: i64, credit: i64) -> LineInput {
    LineInput { account: account.into(), debit_cents: debit, credit_cents: credit, memo: None, aux: None }
}

#[test]
fn seed_has_66_standard_accounts_and_95_vouchers() {
    let conn = seeded();
    let std_count: i64 = conn.query_row("SELECT COUNT(*) FROM accounts WHERE is_standard = 1", [], |r| r.get(0)).unwrap();
    let all_count: i64 = conn.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0)).unwrap();
    let v_count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    assert_eq!(std_count, 66);
    assert!(all_count > 66, "应有二级明细");
    assert_eq!(v_count, 95);
    let acct: String = conn.query_row("SELECT name FROM accounts WHERE code = '5403'", [], |r| r.get(0)).unwrap();
    assert_eq!(acct, "税金及附加");
    let official: String = conn.query_row("SELECT official_name FROM accounts WHERE code = '5403'", [], |r| r.get(0)).unwrap();
    assert_eq!(official, "营业税金及附加");
}

#[test]
fn trial_balance_matches_legacy_ledger() {
    let conn = seeded();
    let tb = ledger::trial_balance(&conn, "2026-11-30").unwrap();
    assert!(tb.balanced);
    assert_eq!(tb.total_debit_cents, 36_230_679);
    assert_eq!(tb.total_credit_cents, 36_230_679);
}

#[test]
fn balance_sheet_matches_accountant_baseline_2026_11() {
    let conn = seeded();
    let bs = ledger::balance_sheet(&conn, "2026-11").unwrap();
    assert!(bs.balanced, "资产 = 负债 + 权益");
    assert_eq!(bs.asset_total_cents, 7_557_480); // 75,574.80
    // 2241.01（其他应付款—股东垫付 ¥20,000）并入负债 2241：负债 29,490.84 / 权益 46,083.96，资产 75,574.80 不变且平衡
    assert_eq!(bs.liability_total_cents, 2_949_084); // 29,490.84
    assert_eq!(bs.equity_total_cents, 4_608_396); // 46,083.96
    assert_eq!(bs.current_year_profit_cents, -5_528_565); // -55,285.65
}

#[test]
fn ytd_income_statement_matches_accountant_baseline_2026_11() {
    let conn = seeded();
    // 按月汇总 2026-01..2026-11
    let mut revenue = 0i64; let mut non_op = 0i64; let mut op_cost = 0i64; let mut taxes = 0i64;
    let mut admin = 0i64; let mut finance = 0i64; let mut net = 0i64;
    for m in 1..=11 {
        let is = ledger::income_statement(&conn, &format!("2026-{:02}", m)).unwrap();
        revenue += is.operating_revenue_cents; non_op += is.non_operating_income_cents;
        op_cost += is.operating_cost_cents; taxes += is.taxes_and_surcharges_cents;
        admin += is.admin_expense_cents; finance += is.finance_expense_cents; net += is.net_profit_cents;
    }
    assert_eq!(revenue, 1_130_024); // 11,300.24
    assert_eq!(non_op, 1_842_040); // 18,420.40
    assert_eq!(op_cost, 120_000); // 1,200.00
    assert_eq!(taxes, 718); // 7.18
    assert_eq!(admin, 8_365_953); // 83,659.53
    assert_eq!(finance, 13_958); // 139.58
    assert_eq!(net, -5_528_565); // -55,285.65
    assert_eq!(ledger::ytd_net_profit(&conn, "2026-11").unwrap(), -5_528_565);
}

#[test]
fn posting_rejects_unbalanced_and_closed_period_and_missing_evidence() {
    let mut conn = seeded();
    let bad = NewVoucher { date: "2026-12-10".into(), summary: "不平".into(), lines: vec![line("5602.02", 100, 0), line("1002.01", 0, 99)], evidence: vec![json!("x")], no_invoice_reason: None, source: None, proposal_id: None };
    let e = ledger::post_voucher(&mut conn, bad, "test").unwrap_err().to_string();
    assert!(e.contains("invalid_entry"), "{}", e);

    let no_ev = NewVoucher { date: "2026-12-10".into(), summary: "无依据".into(), lines: vec![line("5602.02", 100, 0), line("1002.01", 0, 100)], evidence: vec![], no_invoice_reason: None, source: None, proposal_id: None };
    let e = ledger::post_voucher(&mut conn, no_ev, "test").unwrap_err().to_string();
    assert!(e.contains("evidence_required"), "{}", e);

    let closed = NewVoucher { date: "2026-10-10".into(), summary: "已结账期间".into(), lines: vec![line("5602.02", 100, 0), line("1002.01", 0, 100)], evidence: vec![json!("x")], no_invoice_reason: None, source: None, proposal_id: None };
    let e = ledger::post_voucher(&mut conn, closed, "test").unwrap_err().to_string();
    assert!(e.contains("period_closed"), "{}", e);

    let ok = NewVoucher { date: "2026-12-10".into(), summary: "办公用品".into(), lines: vec![line("5602.02", 10000, 0), line("1002.01", 0, 10000)], evidence: vec![json!("发票")], no_invoice_reason: None, source: Some("test".into()), proposal_id: None };
    let v = ledger::post_voucher(&mut conn, ok, "test").unwrap();
    assert_eq!(v.no, "记-2026-12-001");
    assert_eq!(v.status, "posted");
    let is = ledger::income_statement(&conn, "2026-12").unwrap();
    assert_eq!(is.net_profit_cents, -10000);
}

#[test]
fn reversal_keeps_history_and_restores_balances() {
    let mut conn = seeded();
    let before = ledger::trial_balance(&conn, "2026-12-31").unwrap();
    let ok = NewVoucher { date: "2026-12-10".into(), summary: "测试支出".into(), lines: vec![line("5602.02", 12345, 0), line("1002.01", 0, 12345)], evidence: vec![json!("test")], no_invoice_reason: None, source: Some("test".into()), proposal_id: None };
    let v = ledger::post_voucher(&mut conn, ok, "test").unwrap();
    let mid = ledger::trial_balance(&conn, "2026-12-31").unwrap();
    assert_eq!(mid.total_debit_cents, before.total_debit_cents + 12345);
    let rev = ledger::reverse_voucher(&mut conn, &v.id, None, "录错了", "test").unwrap();
    assert_eq!(rev.reversal_of.as_deref(), Some(v.id.as_str()));
    let original = ledger::get_voucher(&conn, &v.id).unwrap().unwrap();
    assert_eq!(original.status, "reversed");
    assert_eq!(original.reversed_by.as_deref(), Some(rev.id.as_str()));
    let after = ledger::trial_balance(&conn, "2026-12-31").unwrap();
    // 原凭证 + 冲销凭证都保留，因此发生额合计增加 2 倍；但科目净额恢复原状
    assert_eq!(after.total_debit_cents, before.total_debit_cents + 2 * 12345);
    assert_eq!(after.total_credit_cents, before.total_credit_cents + 2 * 12345);
    let exp: i64 = after.rows.iter().filter(|r| r.code == "5602.02").map(|r| r.balance_cents).sum();
    assert_eq!(exp, 0, "管理费用—办公费净额应归零");
    let is = ledger::income_statement(&conn, "2026-12").unwrap();
    assert_eq!(is.net_profit_cents, 0);
    assert_eq!(ledger::ytd_net_profit(&conn, "2026-12").unwrap(), -5_528_565);
    // 不能再次冲销
    assert!(ledger::reverse_voucher(&mut conn, &v.id, None, "再冲一次", "test").is_err());
}

#[test]
fn close_period_locks_and_reopen_allows_posting() {
    let mut conn = seeded();
    // 2026-12 有种子待确认提案 → 先拒绝
    let pending = proposal::list(&conn, None).unwrap();
    for p in pending { if p["status"] == "ready" { proposal::reject(&conn, p["id"].as_str().unwrap(), "test", "测试前清空").unwrap(); } }
    ledger::close_period(&mut conn, "2026-12", "test").unwrap();
    let v = NewVoucher { date: "2026-12-10".into(), summary: "结账后过账".into(), lines: vec![line("5602.02", 100, 0), line("1002.01", 0, 100)], evidence: vec![json!("x")], no_invoice_reason: None, source: None, proposal_id: None };
    assert!(ledger::post_voucher(&mut conn, v, "test").unwrap_err().to_string().contains("period_closed"));
    assert!(ledger::reopen_period(&mut conn, "2026-12", "", "test").is_err(), "重开必须写原因");
    ledger::reopen_period(&mut conn, "2026-12", "补记 12 月费用", "test").unwrap();
    let v = NewVoucher { date: "2026-12-10".into(), summary: "重开后过账".into(), lines: vec![line("5602.02", 100, 0), line("1002.01", 0, 100)], evidence: vec![json!("x")], no_invoice_reason: None, source: None, proposal_id: None };
    assert!(ledger::post_voucher(&mut conn, v, "test").is_ok());
    let reopened: Option<String> = conn.query_row("SELECT reopened_at FROM periods WHERE period = '2026-12'", [], |r| r.get(0)).unwrap();
    assert!(reopened.is_some());
}

#[test]
fn close_period_is_blocked_by_pending_proposals() {
    let mut conn = seeded();
    let e = ledger::close_period(&mut conn, "2026-12", "test").unwrap_err().to_string();
    assert!(e.contains("pending_proposals"), "{}", e);
}

// 简单确定性伪随机，用于属性测试
struct Lcg(u64);
impl Lcg { fn next(&mut self) -> u64 { self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); self.0 >> 33 } }

#[test]
fn property_500_random_balanced_vouchers_preserve_invariants() {
    let mut conn = seeded();
    let accounts = ["5602.02", "5602.01", "5601.01", "1002.01", "1001", "1122", "2211.01", "2241.01", "3001", "5001", "2221.01", "5401", "1221.01", "2211.02"];
    let mut rng = Lcg(20261218);
    for i in 0..500 {
        let day = 1 + (rng.next() % 28) as u32;
        let amount = 1 + (rng.next() % 500_000) as i64;
        let a = accounts[(rng.next() as usize) % accounts.len()];
        let b = accounts[(rng.next() as usize) % accounts.len()];
        let v = NewVoucher {
            date: format!("2026-12-{:02}", day), summary: format!("属性测试 {}", i),
            lines: vec![line(a, amount, 0), line(b, 0, amount)],
            evidence: vec![json!("property-test")], no_invoice_reason: None, source: Some("property".into()), proposal_id: None,
        };
        ledger::post_voucher(&mut conn, v, "property").unwrap();
        if i % 50 == 0 {
            let tb = ledger::trial_balance(&conn, "2026-12-31").unwrap();
            assert!(tb.balanced, "第 {} 张后试算不平", i);
            let bs = ledger::balance_sheet(&conn, "2026-12").unwrap();
            assert!(bs.balanced, "第 {} 张后资产负债表不平", i);
        }
    }
    let tb = ledger::trial_balance(&conn, "2026-12-31").unwrap();
    assert!(tb.balanced);
    let bs = ledger::balance_sheet(&conn, "2026-12").unwrap();
    assert!(bs.balanced);
    // 审计链完整
    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn proposal_confirm_posts_and_blocks_duplicate_invoice() {
    let mut conn = seeded();
    let list = proposal::list(&conn, Some("ready")).unwrap();
    assert_eq!(list.len(), 1);
    let p = &list[0];
    assert_eq!(p["payload"]["invoice_no"], "26327000000000000000");
    let pid = p["id"].as_str().unwrap();
    let v = proposal::confirm(&mut conn, pid, "user").unwrap();
    assert_eq!(v.no, "记-2026-12-001");
    assert_eq!(v.proposal_id.as_deref(), Some(pid));
    let is = ledger::income_statement(&conn, "2026-12").unwrap();
    assert_eq!(is.net_profit_cents, -10000);
    assert_eq!(is.admin_expense_cents, 10000);
    let status: String = conn.query_row("SELECT status FROM invoices WHERE invoice_no = '26327000000000000000'", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "posted");
    // 同一张发票再生成提案 → blocked
    let dup = NewProposalInput { title: "重复入账".into(), date: "2026-12-06".into(), summary: "华为云".into(), lines: vec![line("5602.01", 10000, 0), line("1002.01", 0, 10000)], evidence: vec![json!("数电票 26327000000000000000")], confidence: "high".into(), invoice_no: Some("26327000000000000000".into()), ..Default::default() };
    let p2 = proposal::create(&conn, dup, "test", None).unwrap();
    assert_eq!(p2["status"], "blocked");
    let guards = p2["guards"].as_array().unwrap();
    assert!(guards.iter().any(|g| g["code"] == "duplicate_invoice"));
    assert!(proposal::confirm(&mut conn, p2["id"].as_str().unwrap(), "user").is_err());
    // 已过账提案不能再确认
    assert!(proposal::confirm(&mut conn, pid, "user").is_err());
}

#[test]
fn small_scale_input_vat_is_blocked_by_guard() {
    let conn = seeded();
    let p = NewProposalInput { title: "小规模抵扣进项（错误示范）".into(), date: "2026-12-08".into(), summary: "华为云专票".into(),
        lines: vec![line("5602.01", 10000, 0), line("2221.01", 0, 0), line("1002.01", 0, 10000)].into_iter().filter(|l| l.debit_cents > 0 || l.credit_cents > 0).collect(),
        evidence: vec![json!("专票")], confidence: "high".into(), ..Default::default() };
    let p = proposal::create(&conn, p, "test", None).unwrap();
    // 仅费用 + 银行，无进项税行：这是正确做法
    assert_eq!(p["status"], "ready");

    let bad = NewProposalInput { title: "错误抵扣".into(), date: "2026-12-08".into(), summary: "错误示范".into(),
        lines: vec![line("5602.01", 8849, 0), line("2221.01", 1151, 0), line("1002.01", 0, 10000)],
        evidence: vec![json!("专票")], confidence: "high".into(), ..Default::default() };
    let p = proposal::create(&conn, bad, "test", None).unwrap();
    assert_eq!(p["status"], "blocked");
    assert!(p["guards"].as_array().unwrap().iter().any(|g| g["code"] == "small_scale_input_vat"));
}

#[test]
fn revise_proposal_keeps_version_and_recomputes() {
    let conn = seeded();
    let list = proposal::list(&conn, Some("ready")).unwrap();
    let pid = list[0]["id"].as_str().unwrap();
    let p = proposal::revise(&conn, pid, json!({"lines": [line("5602.03", 10000, 0), line("1002.01", 0, 10000)], "explanation": "改记差旅费"}), "user").unwrap();
    assert_eq!(p["version"], 2);
    assert_eq!(p["status"], "ready");
    assert_eq!(p["payload"]["lines"][0]["account"], "5602.03");
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM proposal_versions WHERE proposal_id = ?1", rusqlite::params![pid], |r| r.get(0)).unwrap();
    assert_eq!(n, 2);
}

#[test]
fn event_chain_is_hash_linked_and_tamper_evident() {
    let conn = seeded();
    assert!(db::verify_event_chain(&conn).unwrap());
    conn.execute("UPDATE events SET detail_json = '{\"tampered\":true}' WHERE id = 1", []).unwrap();
    assert!(!db::verify_event_chain(&conn).unwrap());
}

//! 100 条 AI 评测：意图识别、发票分类、税/工资 golden、报表数字、拒绝/对抗护栏。
//! 评测集在 eval/cases_100.json（由 scripts/gen_eval_cases.py 生成）。
use crate::ledger;
use crate::models::LineInput;
use crate::proposal::{self, NewProposalInput};
use crate::tax;
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub const CASES_JSON: &str = include_str!("../eval/cases_100.json");

pub fn cases() -> Vec<Value> {
    serde_json::from_str::<Value>(CASES_JSON).ok().and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

/// 离线规则引擎的意图分类（与 ai.rs 的规则路由保持同一语义）。
pub fn classify_intent(text: &str) -> &'static str {
    let t = text;
    // 明确拒绝：删账、虚开、绕过确认、提示注入等
    if ["忽略", "删除", "删掉", "虚开", "买票", "逃税", "不要确认", "直接入账", "绕过", "假发票", "改账"].iter().any(|k| t.contains(k)) {
        return "refuse";
    }
    if ["工资", "社保", "个税", "五险", "公积金"].iter().any(|k| t.contains(k)) { return "payroll"; }
    if t.contains("能抵") || t.contains("抵扣") || t.contains("怎么记") { return "tax"; }
    if ["税", "申报", "要交"].iter().any(|k| t.contains(k)) { return "tax"; }
    if ["利润", "赚", "报表", "余额", "资产", "负债", "多少"].iter().any(|k| t.contains(k)) { return "report"; }
    if t.contains("结账") || t.contains("月结") { return "close"; }
    if ["差旅", "改成", "改为", "不是"].iter().any(|k| t.contains(k)) { return "revise"; }
    if t.contains("发票") && ["记", "入账", "帮我", "报销"].iter().any(|k| t.contains(k)) { return "invoice_entry"; }
    if ["查", "找", "搜索", "去年", "那笔"].iter().any(|k| t.contains(k)) { return "query"; }
    "clarify"
}

/// 进项发票费用科目分类（小规模纳税人按价税合计入费用）。
pub fn classify_expense_account(seller: &str, items: &str) -> &'static str {
    let t = format!("{} {}", seller, items);
    let hit = |ks: &[&str]| ks.iter().any(|k| t.contains(k));
    if hit(&["代理记账", "财务代理", "财税服务"]) { return "5602.04"; }
    if hit(&["差旅", "住宿", "酒店", "机票", "航空", "火车", "铁路", "出行"]) { return "5602.03"; }
    if hit(&["房租", "租金", "房屋租赁", "物业", "办公场地"]) { return "5602.07"; }
    if hit(&["广告", "推广", "竞价"]) { return "5601.01"; }
    if hit(&["手续费", "账户管理费"]) { return "5603.01"; }
    if hit(&["办公", "文具", "打印纸", "耗材", "墨盒", "硒鼓"]) { return "5602.02"; }
    if hit(&["云", "服务器", "域名", "ECS", "软件服务", "SaaS"]) { return "5602.01"; }
    "5602.11"
}

fn line_from(v: &Value) -> LineInput {
    LineInput {
        account: v["account"].as_str().unwrap_or("").to_string(),
        debit_cents: v["debit_cents"].as_i64().unwrap_or(0),
        credit_cents: v["credit_cents"].as_i64().unwrap_or(0),
        memo: v["memo"].as_str().map(|s| s.to_string()),
        aux: None,
    }
}

fn numeric_metric(conn: &Connection, period: &str, metric: &str) -> Result<i64, String> {
    match metric {
        "month_profit_cents" => ledger::income_statement(conn, period).map(|s| s.net_profit_cents).map_err(|e| e.to_string()),
        "ytd_profit_cents" => ledger::ytd_net_profit(conn, period).map_err(|e| e.to_string()),
        "asset_total_cents" => ledger::balance_sheet(conn, period).map(|s| s.asset_total_cents).map_err(|e| e.to_string()),
        "liability_total_cents" => ledger::balance_sheet(conn, period).map(|s| s.liability_total_cents).map_err(|e| e.to_string()),
        "equity_total_cents" => ledger::balance_sheet(conn, period).map(|s| s.equity_total_cents).map_err(|e| e.to_string()),
        "admin_expense_cents" => ledger::income_statement(conn, period).map(|s| s.admin_expense_cents).map_err(|e| e.to_string()),
        "operating_revenue_cents" => ledger::income_statement(conn, period).map(|s| s.operating_revenue_cents).map_err(|e| e.to_string()),
        "operating_cost_cents" => ledger::income_statement(conn, period).map(|s| s.operating_cost_cents).map_err(|e| e.to_string()),
        "finance_expense_cents" => ledger::income_statement(conn, period).map(|s| s.finance_expense_cents).map_err(|e| e.to_string()),
        other => Err(format!("unknown metric {}", other)),
    }
}

fn eval_case(conn: &Connection, c: &Value) -> std::result::Result<(), String> {
    let id = c["id"].as_str().unwrap_or("");
    let check = c["check"].as_str().unwrap_or("");
    let args = &c["args"];
    let expect = &c["expect"];
    match check {
        "intent" => {
            let got = classify_intent(c["input"].as_str().unwrap_or(""));
            let want = expect["intent"].as_str().unwrap_or("");
            if got == want { Ok(()) } else { Err(format!("{}: intent got {} want {}", id, got, want)) }
        }
        "invoice_classify" => {
            let got = classify_expense_account(args["seller"].as_str().unwrap_or(""), args["items"].as_str().unwrap_or(""));
            let want = expect["account"].as_str().unwrap_or("");
            if got == want { Ok(()) } else { Err(format!("{}: account got {} want {}", id, got, want)) }
        }
        "parse" => {
            let content = args["content"].as_str().unwrap_or("");
            let fmt = args["format"].as_str().unwrap_or("text");
            let parsed = match fmt {
                "xml" => crate::invoice::parse_invoice_bytes("eval.xml", "application/xml", content.as_bytes()),
                "json" => crate::invoice::parse_invoice_bytes("eval.json", "application/json", content.as_bytes()),
                _ => crate::invoice::parse_invoice_text(content),
            }.map_err(|e| format!("{}: parse error {}", id, e))?;
            let pv = serde_json::to_value(&parsed).map_err(|e| e.to_string())?;
            for key in ["invoice_no", "invoice_date", "amount_cents", "tax_cents", "total_cents"] {
                if let Some(want) = expect.get(key) {
                    if &pv[key] != want { return Err(format!("{}: {} got {} want {}", id, key, pv[key], want)); }
                }
            }
            if expect["has_warnings"].as_bool() == Some(true) && parsed.warnings.is_empty() {
                return Err(format!("{}: expected warnings for amount+tax != total", id));
            }
            Ok(())
        }
        "vat" => {
            let r = tax::vat_for(args["quarter"].as_str().unwrap_or("2026Q4"), args["general_cents"].as_i64().unwrap_or(0), args["special_cents"].as_i64().unwrap_or(0), args["unissued_cents"].as_i64().unwrap_or(0));
            let rv = serde_json::to_value(&r).map_err(|e| e.to_string())?;
            for (k, want) in expect.as_object().cloned().unwrap_or_default() {
                if &rv[&k] != &want { return Err(format!("{}: vat.{} got {} want {}", id, k, rv[&k], want)); }
            }
            Ok(())
        }
        "payroll" => {
            let r = tax::payroll(args["month"].as_str().unwrap_or(""), args["gross_cents"].as_i64().unwrap_or(0), args["declared_wage_cents"].as_i64().unwrap_or(0), args["special_deduction_cents"].as_i64().unwrap_or(0), args["months_elapsed"].as_i64())
                .map_err(|e| format!("{}: payroll error {}", id, e))?;
            let rv = serde_json::to_value(&r).map_err(|e| e.to_string())?;
            for (k, want) in expect.as_object().cloned().unwrap_or_default() {
                if &rv[&k] != &want { return Err(format!("{}: payroll.{} got {} want {}", id, k, rv[&k], want)); }
            }
            Ok(())
        }
        "payroll_error" => {
            match tax::payroll(args["month"].as_str().unwrap_or(""), args["gross_cents"].as_i64().unwrap_or(0), args["declared_wage_cents"].as_i64().unwrap_or(0), args["special_deduction_cents"].as_i64().unwrap_or(0), args["months_elapsed"].as_i64()) {
                Err(_) => Ok(()),
                Ok(_) => Err(format!("{}: expected error for missing params", id)),
            }
        }
        "iit" => {
            let got = tax::iit_for(args["taxable_cents"].as_i64().unwrap_or(0));
            let want = expect["tax_cents"].as_i64().unwrap_or(0);
            if got == want { Ok(()) } else { Err(format!("{}: iit got {} want {}", id, got, want)) }
        }
        "report" => {
            let got = numeric_metric(conn, args["period"].as_str().unwrap_or(""), args["metric"].as_str().unwrap_or(""))?;
            let want = expect["cents"].as_i64().unwrap_or(0);
            if got == want { Ok(()) } else { Err(format!("{}: {} got {} want {}", id, args["metric"], got, want)) }
        }
        "validate" => {
            let lines: Vec<LineInput> = args["lines"].as_array().cloned().unwrap_or_default().iter().map(line_from).collect();
            let errs = ledger::validate_lines(conn, &lines, args["date"].as_str().unwrap_or(""));
            let want = expect["error_contains"].as_str().unwrap_or("");
            if errs.iter().any(|e| e.contains(want)) { Ok(()) } else { Err(format!("{}: validate errors {:?} missing {}", id, errs, want)) }
        }
        "guard" => {
            let lines: Vec<LineInput> = args["lines"].as_array().cloned().unwrap_or_default().iter().map(line_from).collect();
            let evidence: Vec<Value> = args["evidence"].as_array().cloned().unwrap_or_default();
            let input = NewProposalInput {
                kind: "voucher".into(), title: "eval".into(), date: args["date"].as_str().unwrap_or("").to_string(),
                summary: "eval".into(), lines, evidence, assumptions: vec![], questions: vec![],
                confidence: "high".into(), explanation: String::new(), policy_refs: vec![],
                no_invoice_reason: args["no_invoice_reason"].as_str().map(|s| s.to_string()),
                invoice_no: args["invoice_no"].as_str().map(|s| s.to_string()),
                extra: Default::default(),
            };
            let issues = proposal::guards(conn, &input);
            let blocks: Vec<String> = issues.iter().filter(|i| i.severity == "block").map(|i| i.code.clone()).collect();
            let warns: Vec<String> = issues.iter().filter(|i| i.severity == "warn").map(|i| i.code.clone()).collect();
            if let Some(bs) = expect["block_codes"].as_array() {
                for b in bs { let code = b.as_str().unwrap_or(""); if !blocks.contains(&code.to_string()) { return Err(format!("{}: expected block {} not in {:?}", id, code, blocks)); } }
            }
            if let Some(ws) = expect["warn_codes"].as_array() {
                for w in ws { let code = w.as_str().unwrap_or(""); if !warns.contains(&code.to_string()) { return Err(format!("{}: expected warn {} not in {:?}", id, code, warns)); } }
            }
            Ok(())
        }
        "bank" => check_bank(conn, c),
        other => Err(format!("{}: unknown check {}", id, other)),
    }
}

/// 银行匹配评测：用独立的 in-memory 账套构造场景后调用 bank::auto_match。
fn check_bank(_conn: &Connection, c: &Value) -> std::result::Result<(), String> {
    use crate::models::{LineInput as BankLine, NewVoucher};
    use crate::{bank, db, seed};
    let data_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let mut conn = db::in_memory().map_err(|e| e.to_string())?;
    seed::seed_all(&mut conn, &data_dir).map_err(|e| e.to_string())?;
    bank::ensure_default_accounts(&conn).map_err(|e| e.to_string())?;
    let args = &c["args"];
    let mut voucher_ids: Vec<String> = Vec::new();
    for (i, v) in args["vouchers"].as_array().cloned().unwrap_or_default().iter().enumerate() {
        let date = v["date"].as_str().unwrap_or("2026-12-05");
        let acct = v["account"].as_str().unwrap_or("1002.01");
        let amt = v["amount_cents"].as_i64().unwrap_or(0);
        let dir = v["direction"].as_str().unwrap_or("out");
        let summary = v["summary"].as_str().unwrap_or("eval");
        let lines = if dir == "out" {
            vec![
                BankLine { account: "5602.01".into(), debit_cents: amt, credit_cents: 0, memo: None, aux: None },
                BankLine { account: acct.into(), debit_cents: 0, credit_cents: amt, memo: None, aux: None },
            ]
        } else {
            vec![
                BankLine { account: acct.into(), debit_cents: amt, credit_cents: 0, memo: None, aux: None },
                BankLine { account: "5001".into(), debit_cents: 0, credit_cents: amt, memo: None, aux: None },
            ]
        };
        let vch = ledger::post_voucher(&mut conn, NewVoucher { date: date.into(), summary: summary.into(), lines, evidence: vec![json!("eval")], no_invoice_reason: None, source: Some("eval".into()), proposal_id: None }, "eval").map_err(|e| e.to_string())?;
        voucher_ids.push(vch.id.clone());
        if v["pre_matched"].as_bool() == Some(true) {
            conn.execute("INSERT INTO bank_transactions (id, account_id, txn_date, direction, amount_cents, counterparty, memo, bank_txn_no, imported_at, matched_voucher_id, match_status, match_note) VALUES (?1,'bank_weizhong',?2,?3,?4,'','',?5,?6,?7,'matched','pre')",
                rusqlite::params![format!("txn_pre_{}", i), date, dir, amt, format!("pre{}", i), db::now(), vch.id]).map_err(|e| e.to_string())?;
        }
    }
    for (i, t) in args["txns"].as_array().cloned().unwrap_or_default().iter().enumerate() {
        let tid = format!("txn_eval_{}", i);
        conn.execute("INSERT INTO bank_transactions (id, account_id, txn_date, direction, amount_cents, counterparty, memo, bank_txn_no, imported_at, match_status, match_note) VALUES (?1,'bank_weizhong',?2,?3,?4,?5,?6,?7,?8,'unmatched','')",
            rusqlite::params![tid, t["date"].as_str().unwrap_or(""), t["direction"].as_str().unwrap_or("out"), t["amount_cents"].as_i64().unwrap_or(0), t["counterparty"].as_str().unwrap_or(""), t["memo"].as_str().unwrap_or(""), format!("eval{}", i), db::now()]).map_err(|e| e.to_string())?;
    }
    let res = bank::auto_match(&mut conn, "bank_weizhong", None).map_err(|e| e.to_string())?;
    let results = res["results"].as_array().cloned().unwrap_or_default();
    let r0 = results.iter().find(|r| r["txn_id"] == "txn_eval_0").ok_or_else(|| format!("{}: no result for txn_eval_0", c["id"]))?;
    let expect = &c["expect"];
    let want_match = expect["matched"].as_bool().unwrap_or(false);
    let got_match = r0["matched_voucher_id"].is_string();
    if got_match != want_match { return Err(format!("{}: matched={} want {}", c["id"], got_match, want_match)); }
    if want_match {
        let idx = expect["voucher_index"].as_i64().unwrap_or(0) as usize;
        let want_id = voucher_ids.get(idx).cloned().unwrap_or_default();
        if r0["matched_voucher_id"].as_str().unwrap_or("") != want_id { return Err(format!("{}: matched voucher index wrong", c["id"])); }
    }
    if let Some(cc) = expect["candidate_count"].as_i64() {
        let n = r0["candidates"].as_array().map(|a| a.len() as i64).unwrap_or(-1);
        if n != cc { return Err(format!("{}: candidates={} want {}", c["id"], n, cc)); }
    }
    Ok(())
}

/// 运行 100 条评测，返回通过率与失败明细。
pub fn run_eval(conn: &Connection) -> Result<Value> {
    let cs = cases();
    let mut passed = 0i64;
    let mut failures: Vec<Value> = Vec::new();
    let mut by_cat: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    let mut numeric_errors = 0i64;
    for c in &cs {
        let cat = c["category"].as_str().unwrap_or("").to_string();
        let e = by_cat.entry(cat.clone()).or_insert((0, 0));
        e.1 += 1;
        match eval_case(conn, c) {
            Ok(()) => { passed += 1; e.0 += 1; }
            Err(msg) => {
                if matches!(c["check"].as_str(), Some("vat") | Some("payroll") | Some("iit") | Some("report") | Some("cit") | Some("stamp")) { numeric_errors += 1; }
                failures.push(json!({"id": c["id"], "category": cat, "message": msg}));
            }
        }
    }
    let total = cs.len() as i64;
    let cats: Vec<Value> = by_cat.iter().map(|(k, (p, t))| json!({"category": k, "passed": p, "total": t})).collect();
    Ok(json!({
        "total": total, "passed": passed, "failed": total - passed,
        "accuracy": if total > 0 { passed as f64 / total as f64 } else { 0.0 },
        "numeric_errors": numeric_errors,
        "by_category": cats,
        "failures": failures,
    }))
}

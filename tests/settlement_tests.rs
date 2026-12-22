use ai_ledger::db;
use ai_ledger::seed;
use ai_ledger::settlement;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::PathBuf;

fn conn() -> Connection {
    db::in_memory().unwrap()
}

fn line<'a>(entry: &'a Value, account: &str, debit: bool) -> Option<&'a Value> {
    entry["lines"].as_array()?.iter().find(|l| {
        l["account"] == account && if debit { l["debit_cents"].as_i64().unwrap_or(0) > 0 } else { l["credit_cents"].as_i64().unwrap_or(0) > 0 }
    })
}

fn assert_entry_balanced(s: &Value) {
    let entry = &s["entry"];
    let lines = entry["lines"].as_array().unwrap();
    let mut debit = 0i64;
    let mut credit = 0i64;
    for l in lines {
        let d = l["debit_cents"].as_i64().unwrap();
        let c = l["credit_cents"].as_i64().unwrap();
        assert!(d >= 0 && c >= 0, "negative line: {}", l);
        assert!((d > 0) != (c > 0), "line must have exactly one side > 0: {}", l);
        assert!(l["account"].as_str().is_some());
        assert!(l["account_name"].as_str().is_some());
        debit += d;
        credit += c;
    }
    assert_eq!(debit, credit, "debit != credit for {}", s);
    assert_eq!(entry["debit_cents"].as_i64().unwrap(), debit);
    assert_eq!(entry["credit_cents"].as_i64().unwrap(), credit);
    assert_eq!(entry["balanced"], true);
    assert!(entry["summary"].as_str().is_some());
}

#[test]
fn example_usd_settlement_matches_expected_amounts_and_entry() {
    // docs/18 P3-2 验收示例：gross 100 USD × 7.1、佣金 10.65、税 0 → net 89.35 USD / 634.39 CNY
    let s = settlement::normalize(&json!({
        "platform": "google-play", "period": "2026-12", "currency": "USD", "fx_rate": 7.1,
        "gross": 100, "commission": 10.65, "tax": 0
    }))
    .unwrap();
    assert_eq!(s["platform"], "google-play");
    assert_eq!(s["platform_name"], "Google Play");
    assert_eq!(s["period"], "2026-12");
    assert_eq!(s["currency"], "USD");
    assert_eq!(s["fx_rate"], 7.1);
    assert_eq!(s["gross_minor"], 10000);
    assert_eq!(s["commission_minor"], 1065);
    assert_eq!(s["tax_minor"], 0);
    assert_eq!(s["net_minor"], 8935);
    assert_eq!(s["gross"], 100.0);
    assert_eq!(s["commission"], 10.65);
    assert_eq!(s["net"], 89.35);
    assert_eq!(s["gross_cny_cents"], 71000);
    assert_eq!(s["commission_cny_cents"], 7562);
    assert_eq!(s["tax_cny_cents"], 0);
    assert_eq!(s["net_cny_cents"], 63439);
    // 直接折算 710.00 - 634.39 - 75.62 = -0.01 → 5603.01 找平 1 分
    assert_eq!(s["rounding_cny_cents"], -1);
    assert_eq!(s["warning"], "");
    assert_eq!(s["note"], "");

    let entry = &s["entry"];
    assert_entry_balanced(&s);
    assert_eq!(entry["debit_cents"], 71001);
    assert_eq!(entry["credit_cents"], 71001);
    let d1002 = line(entry, "1002", true).expect("借 1002");
    assert_eq!(d1002["debit_cents"], 63439);
    assert_eq!(d1002["account_name"], "银行存款");
    let d5603 = line(entry, "5603.01", true).expect("借 5603.01");
    assert_eq!(d5603["debit_cents"], 7562);
    let c5001 = line(entry, "5001", false).expect("贷 5001");
    assert_eq!(c5001["credit_cents"], 71000);
    let c5603 = line(entry, "5603.01", false).expect("贷 5603.01 找平");
    assert_eq!(c5603["credit_cents"], 1);
    // tax=0 不出 5801 / 5403 行
    assert!(line(entry, "5801", true).is_none());
    assert!(line(entry, "5801", false).is_none());
    assert!(line(entry, "5403", true).is_none());
    assert!(line(entry, "5403", false).is_none());
}

#[test]
fn tax_positive_uses_5801_and_stays_balanced() {
    let s = settlement::normalize(&json!({
        "platform": "rustore", "period": "2026-11", "currency": "RUB", "fx_rate": 0.08,
        "gross": 1000, "commission": 100, "tax": 50
    }))
    .unwrap();
    assert_eq!(s["platform_name"], "RuStore");
    assert_eq!(s["net_minor"], 85000);
    assert_eq!(s["gross_cny_cents"], 8000);
    assert_eq!(s["commission_cny_cents"], 800);
    assert_eq!(s["tax_cny_cents"], 400);
    assert_eq!(s["net_cny_cents"], 6800);
    assert_eq!(s["rounding_cny_cents"], 0);
    assert_entry_balanced(&s);
    assert_eq!(line(&s["entry"], "5801", true).unwrap()["debit_cents"], 400);
    assert!(line(&s["entry"], "5403", true).is_none());
    assert_eq!(line(&s["entry"], "1002", true).unwrap()["debit_cents"], 6800);
    assert_eq!(line(&s["entry"], "5001", false).unwrap()["credit_cents"], 8000);
}

#[test]
fn net_defaults_to_gross_minus_commission_minus_tax() {
    let s = settlement::normalize(&json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 5})).unwrap();
    assert_eq!(s["net_minor"], 8435);
    assert_eq!(s["net"], 84.35);
    assert_eq!(s["warning"], "");
    // 默认 platform/currency
    assert_eq!(s["platform"], "other");
    assert_eq!(s["currency"], "USD");
}

#[test]
fn explicit_net_deviation_over_two_cents_warns_and_entry_still_balances() {
    let ok = settlement::normalize(&json!({
        "period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0, "net": 89.37
    }))
    .unwrap();
    assert_eq!(ok["warning"], ""); // 偏差恰好 0.02，不告警
    assert_entry_balanced(&ok);

    let warn = settlement::normalize(&json!({
        "period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0, "net": 89.38
    }))
    .unwrap();
    let w = warn["warning"].as_str().unwrap();
    assert!(!w.is_empty());
    assert!(w.contains("净额 89.38"), "warning: {}", w);
    assert!(w.contains("89.35"), "warning: {}", w);
    assert_eq!(warn["net_minor"], 8938);
    assert_eq!(warn["net_cny_cents"], 63460);
    assert_entry_balanced(&warn);

    let big = settlement::normalize(&json!({
        "period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0, "net": 89.00
    }))
    .unwrap();
    assert!(!big["warning"].as_str().unwrap().is_empty());
    assert_entry_balanced(&big);
    // 纯汇率折算舍入差仍为 -1 分；大额未核对差额 249 分（2.49 元）单独借 1221 其他应收款待核查，不得塞进 5603.01
    assert_eq!(big["rounding_cny_cents"], -1);
    let debit_5603: i64 = big["entry"]["lines"].as_array().unwrap().iter()
        .filter(|l| l["account"] == "5603.01")
        .map(|l| l["debit_cents"].as_i64().unwrap())
        .sum();
    assert_eq!(debit_5603, 7562);
    let d1221 = line(&big["entry"], "1221", true).expect("实收少于预期应借 1221 其他应收款");
    assert_eq!(d1221["debit_cents"], 249);
    assert!(d1221["memo"].as_str().unwrap().contains("待核查"));

    // 实收多于预期时应贷 2241 其他应付款待核查
    let over = settlement::normalize(&json!({
        "period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0, "net": 90.00
    }))
    .unwrap();
    assert!(!over["warning"].as_str().unwrap().is_empty());
    assert_entry_balanced(&over);
    assert_eq!(over["rounding_cny_cents"], -1);
    let c2241 = line(&over["entry"], "2241", false).expect("实收多于预期应贷 2241 其他应付款");
    assert_eq!(c2241["credit_cents"], 461);
    assert!(c2241["memo"].as_str().unwrap().contains("待核查"));
}

#[test]
fn alias_fields_and_string_numbers_are_accepted() {
    let s = settlement::normalize(&json!({
        "platform": "Google-Play", "date": "2026-12-15", "curr": "usd",
        "exchange_rate": "7.1", "gross_amount": "1,234.56", "fee": "$10.65", "withholding": "0", "payout": ""
    }))
    .unwrap();
    assert_eq!(s["platform"], "google-play");
    assert_eq!(s["period"], "2026-12");
    assert_eq!(s["currency"], "USD");
    assert_eq!(s["gross_minor"], 123456);
    assert_eq!(s["commission_minor"], 1065);
    assert_eq!(s["net_minor"], 122391);
    assert_eq!(s["warning"], "");
    assert_entry_balanced(&s);
    // 中文别名
    let cn = settlement::normalize(&json!({
        "平台": "rustore", "月份": "2026-10", "币种": "rub", "汇率": 0.08,
        "销售额": "500", "佣金": "25", "代扣税": "5", "到账": "470"
    }))
    .unwrap();
    assert_eq!(cn["platform"], "rustore");
    assert_eq!(cn["currency"], "RUB");
    assert_eq!(cn["gross_minor"], 50000);
    assert_eq!(cn["net_minor"], 47000);
    assert_eq!(cn["warning"], "");
    assert_entry_balanced(&cn);
}

#[test]
fn normalize_validates_inputs() {
    let cases = vec![
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100}), // ok, excluded below
    ];
    assert!(settlement::normalize(&cases[0]).is_ok());

    let bad = vec![
        json!({"period": "2026-12", "gross": 100}), // 缺 fx_rate
        json!({"period": "2026-12", "fx_rate": 0, "gross": 100}),
        json!({"period": "2026-12", "fx_rate": -7, "gross": 100}),
        json!({"period": "2026-12", "fx_rate": "abc", "gross": 100}),
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": -1}),
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": -1}),
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "tax": -1}),
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": 60, "tax": 60}), // 默认净额为负
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "net": -1}),
        json!({"period": "2026-13", "fx_rate": 7.1, "gross": 100}),
        json!({"period": "2026-1", "fx_rate": 7.1, "gross": 100}),
        json!({"fx_rate": 7.1, "gross": 100}), // 缺 period
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": "abc"}),
        json!({"period": "2026-12", "fx_rate": 7.1, "gross": 100, "commission": true}),
        json!([1, 2, 3]),
        json!("hello"),
    ];
    for c in bad {
        let err = settlement::normalize(&c).expect_err(&format!("should fail: {}", c));
        assert!(err.to_string().contains("invalid_arguments"), "unexpected error for {}: {}", c, err);
    }
}

#[test]
fn entry_stays_balanced_across_rates_and_amounts() {
    let rates = [1.0_f64, 0.08, 7.1, 7.1234, 0.9231];
    let mut checked = 0;
    for &fx in &rates {
        for gross_cents in (1..=600).step_by(37) {
            for commission_cents in [0_i64, 1, 7, 13, 105] {
                for tax_cents in [0_i64, 1, 5, 19] {
                    if commission_cents + tax_cents > gross_cents {
                        continue;
                    }
                    let s = settlement::normalize(&json!({
                        "period": "2026-12",
                        "currency": "USD",
                        "fx_rate": fx,
                        "gross": gross_cents as f64 / 100.0,
                        "commission": commission_cents as f64 / 100.0,
                        "tax": tax_cents as f64 / 100.0,
                    }))
                    .unwrap();
                    assert_entry_balanced(&s);
                    let rounding = s["rounding_cny_cents"].as_i64().unwrap();
                    assert_eq!(
                        s["gross_cny_cents"].as_i64().unwrap() - s["net_cny_cents"].as_i64().unwrap()
                            - s["commission_cny_cents"].as_i64().unwrap() - s["tax_cny_cents"].as_i64().unwrap(),
                        rounding
                    );
                    checked += 1;
                }
            }
        }
    }
    assert!(checked > 100, "checked {} combinations", checked);
}

#[test]
fn add_list_get_delete_persist_and_audit() {
    let conn = conn();
    let s = settlement::add(
        &conn,
        &json!({"platform": "google-play", "period": "2026-12", "currency": "USD", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0}),
        "user",
    )
    .unwrap();
    let id = s["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("stl_"));
    assert!(s["created_at"].as_str().is_some());
    assert_eq!(s["net_cny_cents"], 63439);
    assert_eq!(s["entry"]["balanced"], true);
    assert_eq!(s["entry"]["lines"].as_array().unwrap().len(), 4);

    let got = settlement::get(&conn, &id).unwrap().unwrap();
    assert_eq!(got["id"], id);
    assert_eq!(got["gross_cny_cents"], 71000);
    assert_eq!(got["entry"]["debit_cents"], 71001);

    let s2 = settlement::add(&conn, &json!({"platform": "other", "period": "2026-11", "fx_rate": 7.0, "gross": 50}), "user").unwrap();
    let id2 = s2["id"].as_str().unwrap().to_string();
    let all = settlement::list(&conn, None).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0]["period"], "2026-12"); // 期间倒序
    assert_eq!(settlement::list(&conn, Some("2026-12")).unwrap().len(), 1);
    assert!(settlement::list(&conn, Some("2026-10")).unwrap().is_empty());
    assert!(settlement::list(&conn, Some("bad")).is_err());

    settlement::delete(&conn, &id).unwrap();
    assert!(settlement::get(&conn, &id).unwrap().is_none());
    assert_eq!(settlement::list(&conn, None).unwrap().len(), 1);
    settlement::delete(&conn, &id).unwrap(); // 幂等
    settlement::delete(&conn, &id2).unwrap();
    assert!(settlement::list(&conn, None).unwrap().is_empty());

    assert!(db::verify_event_chain(&conn).unwrap());
    let actions: Vec<String> = conn
        .prepare("SELECT action FROM events WHERE entity = 'settlement' ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();
    assert_eq!(actions.iter().filter(|a| *a == "settlement.add").count(), 2);
    assert_eq!(actions.iter().filter(|a| *a == "settlement.delete").count(), 2);
}

#[test]
fn import_csv_adds_rows_reports_errors_and_skips_duplicates() {
    let conn = conn();
    let csv = "platform,period,currency,fx_rate,gross,commission,tax,net\n\
google-play,2026-12,USD,7.1,100,10.65,0,\n\
rustore,2026-11,RUB,0.08,1000,100,0,900\n\
bad,2026-13,USD,7.1,100,0,0,\n";
    let r = settlement::import(&conn, "csv", csv, "user").unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(r["added"], 2);
    assert_eq!(r["skipped"], 1);
    let errors = r["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1);
    assert!(errors[0].as_str().unwrap().contains("第 3 条"), "{:?}", errors);
    assert!(errors[0].as_str().unwrap().contains("period"), "{:?}", errors);
    let list = settlement::list(&conn, None).unwrap();
    assert_eq!(list.len(), 2);
    let gp = list.iter().find(|x| x["platform"] == "google-play").unwrap();
    assert_eq!(gp["net_cny_cents"], 63439);
    let rs = list.iter().find(|x| x["platform"] == "rustore").unwrap();
    assert_eq!(rs["currency"], "RUB");
    assert_eq!(rs["net_minor"], 90000);
    assert_eq!(rs["net_cny_cents"], 7200);
    assert_eq!(rs["warning"], "");

    // 重复导入：两行有效记录 skipped（完全重复），无效行仍报错，不新增
    let r2 = settlement::import(&conn, "csv", csv, "user").unwrap();
    assert_eq!(r2["added"], 0);
    assert_eq!(r2["skipped"], 3);
    assert_eq!(r2["errors"].as_array().unwrap().len(), 1);
    assert_eq!(settlement::list(&conn, None).unwrap().len(), 2);
    assert!(db::verify_event_chain(&conn).unwrap());
    let import_events: i64 = conn
        .query_row("SELECT COUNT(*) FROM events WHERE action = 'settlement.import' AND entity = 'settlement'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(import_events, 2);
}

#[test]
fn import_csv_supports_tabs_quotes_aliases_and_blank_lines() {
    let conn = conn();
    // 制表符分隔 + 别名表头 + 千分位引号
    let tsv = "platform\tperiod\tcurrency\tfx_rate\tgross_amount\tfee\twithholding\tpayout\n\
google-play\t2026-12\tUSD\t7.1\t\"1,000.50\"\t10\t0\t\n\
\n";
    let r = settlement::import(&conn, "csv", tsv, "user").unwrap();
    assert_eq!(r["added"], 1);
    assert_eq!(r["skipped"], 0);
    assert!(r["errors"].as_array().unwrap().is_empty());
    let row = &settlement::list(&conn, None).unwrap()[0];
    assert_eq!(row["gross_minor"], 100050);
    assert_eq!(row["commission_minor"], 1000);
    assert_eq!(row["net_minor"], 99050);
    assert_eq!(row["entry"]["balanced"], true);

    // 引号内含逗号/双引号；CRLF；UTF-8 BOM
    let csv = "\u{feff}platform,period,currency,fx_rate,gross,note\r\nother,2026-09,USD,7,\"200\",\"含,逗号\"\r\n";
    let r = settlement::import(&conn, "csv", csv, "user").unwrap();
    assert_eq!(r["added"], 1, "{:?}", r);
    let rows = settlement::list(&conn, Some("2026-09")).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["gross_minor"], 20000);

    // 仅表头 / 空文本 → 0 条，不报错
    let r = settlement::import(&conn, "csv", "platform,period,fx_rate,gross\n", "user").unwrap();
    assert_eq!(r["added"], 0);
    assert_eq!(r["skipped"], 0);
    let r = settlement::import(&conn, "csv", "   \n\n", "user").unwrap();
    assert_eq!(r["added"], 0);
    assert_eq!(r["skipped"], 0);
}

#[test]
fn import_json_accepts_array_rows_wrapper_and_single_object() {
    let conn = conn();
    let arr = json!([
        {"platform": "google-play", "period": "2026-12", "currency": "USD", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 0},
        {"platform": "rustore", "period": "2026-11", "currency": "RUB", "fx_rate": 0.08, "gross": 500, "commission": 50, "tax": 0},
        {"platform": "bad", "period": "nope", "fx_rate": 1, "gross": 1}
    ]);
    let r = settlement::import(&conn, "json", &arr.to_string(), "user").unwrap();
    assert_eq!(r["added"], 2);
    assert_eq!(r["skipped"], 1);
    assert_eq!(r["errors"].as_array().unwrap().len(), 1);
    assert_eq!(settlement::list(&conn, None).unwrap().len(), 2);

    let wrapped = json!({"rows": [{"platform": "other", "period": "2026-10", "fx_rate": 7.0, "gross": 50, "commission": 5, "tax": 0}]});
    let r = settlement::import(&conn, "json", &wrapped.to_string(), "user").unwrap();
    assert_eq!(r["added"], 1);

    let single = json!({"platform": "other", "period": "2026-08", "fx_rate": 7.0, "gross": 10});
    let r = settlement::import(&conn, "json", &single.to_string(), "user").unwrap();
    assert_eq!(r["added"], 1);
    assert_eq!(settlement::list(&conn, None).unwrap().len(), 4);

    // 非法 JSON / 非法格式 / 非对象行
    assert!(settlement::import(&conn, "json", "{not json", "user").is_err());
    assert!(settlement::import(&conn, "xml", "<a/>", "user").is_err());
    assert!(settlement::import(&conn, "json", "[1,2]", "user").is_err());
    assert!(settlement::import(&conn, "json", "{\"rows\": 5}", "user").is_err());
}

#[test]
fn entry_accounts_exist_in_66_chart() {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    let s = settlement::add(
        &conn,
        &json!({"platform": "google-play", "period": "2026-12", "currency": "USD", "fx_rate": 7.1, "gross": 100, "commission": 10.65, "tax": 5}),
        "user",
    )
    .unwrap();
    assert_entry_balanced(&s);
    let lines = s["entry"]["lines"].as_array().unwrap();
    let mut codes: Vec<String> = lines.iter().map(|l| l["account"].as_str().unwrap().to_string()).collect();
    codes.sort();
    codes.dedup();
    assert_eq!(codes, vec!["1002", "5001", "5603.01", "5801"]);
    for code in codes {
        let active: i64 = conn
            .query_row("SELECT is_active FROM accounts WHERE code = ?1", rusqlite::params![code], |r| r.get(0))
            .unwrap_or_else(|e| panic!("account {} missing in chart: {}", code, e));
        assert_eq!(active, 1, "account {} inactive", code);
    }
    // 入账建议不会自动写凭证：凭证数仍为种子基线，settlements 只有 1 条
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM settlements", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

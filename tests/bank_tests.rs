use ai_ledger::bank;
use ai_ledger::db;
use ai_ledger::ledger;
use ai_ledger::models::*;
use ai_ledger::seed;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::PathBuf;

fn data_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")
}

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir()).unwrap();
    bank::ensure_default_accounts(&conn).unwrap();
    conn
}

fn weizhong(conn: &Connection) -> String {
    bank::list_accounts(conn)
        .unwrap()
        .iter()
        .find(|a| a["ledger_code"] == "1002.01")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string()
}

fn line(account: &str, debit: i64, credit: i64) -> LineInput {
    LineInput { account: account.into(), debit_cents: debit, credit_cents: credit, memo: None, aux: None }
}

fn post(conn: &mut Connection, date: &str, summary: &str, lines: Vec<LineInput>) -> Voucher {
    ledger::post_voucher(
        conn,
        NewVoucher {
            date: date.into(),
            summary: summary.into(),
            lines,
            evidence: vec![json!("测试依据")],
            no_invoice_reason: None,
            source: Some("test".into()),
            proposal_id: None,
        },
        "tester",
    )
    .unwrap()
}

fn find_txn(conn: &Connection, bank_txn_no: &str) -> Value {
    bank::list_transactions(conn, None, None)
        .unwrap()
        .into_iter()
        .find(|t| t["bank_txn_no"] == bank_txn_no)
        .unwrap_or_else(|| panic!("txn {} not found", bank_txn_no))
}

fn yuan(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let a = cents.abs();
    format!("{}{}.{:02}", sign, a / 100, a % 100)
}

// ───────────────────────────── 账户 ─────────────────────────────

#[test]
fn default_accounts_are_idempotent_and_listed() {
    let conn = seeded();
    // 再次调用幂等
    bank::ensure_default_accounts(&conn).unwrap();
    let accounts = bank::list_accounts(&conn).unwrap();
    assert_eq!(accounts.len(), 2, "默认只应有两个银行账户");
    let wz = accounts.iter().find(|a| a["ledger_code"] == "1002.01").unwrap();
    assert_eq!(wz["name"], "微众银行");
    assert_eq!(wz["opening_cents"], 0);
    assert_ne!(wz["ledger_balance_cents"].as_i64().unwrap(), 0, "种子账套的 1002 已归入 1002.01 子科目");
    assert_eq!(wz["unmatched_count"], 0);
    assert_eq!(wz["is_active"], true);
    let pa = accounts.iter().find(|a| a["ledger_code"] == "1002.02").unwrap();
    assert_eq!(pa["name"], "平安银行");
    assert_eq!(pa["opening_cents"], 0);

    let new = bank::add_account(&conn, "招商银行", "招商银行", "6225****1234", 5000, "1002.02").unwrap();
    assert_eq!(new["name"], "招商银行");
    assert_eq!(new["opening_cents"], 5000);
    // 1002.02 在种子账套里已有 ¥19,850.00 发生额
    assert_eq!(new["ledger_balance_cents"], 1_985_000);
    assert!(new["id"].as_str().unwrap().starts_with("bank_"));
    assert_eq!(bank::list_accounts(&conn).unwrap().len(), 3);

    // 非法科目被拒
    assert!(bank::add_account(&conn, "坏账户", "x", "1", 0, "9999.99").is_err());
    assert!(bank::add_account(&conn, "  ", "x", "1", 0, "1002.02").is_err());
}

// ───────────────────────────── 导入 ─────────────────────────────

#[test]
fn import_csv_converts_amounts_and_dedupes() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let csv = r#"交易日期,摘要,对方户名,交易金额,方向,余额,流水号
2026/12/05,云服务费,华为云计算技术有限公司,"1,234.56",支出,"8,000.00",SN001
2026-12-06,客户回款,深圳某某客户,¥500.00,收入,8500.00,SN002
"#;
    let res = bank::import_transactions(&mut conn, &acct, "weizhong_2026-12.csv", "text/csv", csv.as_bytes()).unwrap();
    assert_eq!(res["imported"], 2);
    assert_eq!(res["duplicates"], 0);
    assert_eq!(res["total_rows"], 2);
    assert_eq!(res["warnings"].as_array().unwrap().len(), 0, "{:?}", res["warnings"]);
    let doc = &res["document"];
    assert_eq!(doc["kind"], "bank_statement");
    assert_eq!(doc["filename"], "weizhong_2026-12.csv");
    let doc_id = doc["id"].as_str().unwrap();
    let meta_raw: String = conn
        .query_row("SELECT meta_json FROM documents WHERE id = ?1 AND kind = 'bank_statement'", params![doc_id], |r| r.get(0))
        .unwrap();
    let mv: Value = serde_json::from_str(&meta_raw).unwrap();
    assert_eq!(mv["account_id"], acct.as_str());
    assert_eq!(mv["filename"], "weizhong_2026-12.csv");
    assert_eq!(mv["rows"], 2);

    let txns = bank::list_transactions(&conn, Some(&acct), Some("2026-12")).unwrap();
    assert_eq!(txns.len(), 2);
    // 按 txn_date DESC, rowid DESC
    assert_eq!(txns[0]["bank_txn_no"], "SN002");
    assert_eq!(txns[0]["direction"], "in");
    assert_eq!(txns[0]["amount_cents"], 50000);
    assert_eq!(txns[0]["balance_cents"], 850000);
    assert_eq!(txns[0]["txn_date"], "2026-12-06");
    assert_eq!(txns[1]["bank_txn_no"], "SN001");
    assert_eq!(txns[1]["direction"], "out");
    assert_eq!(txns[1]["amount_cents"], 123456);
    assert_eq!(txns[1]["balance_cents"], 800000);
    assert_eq!(txns[1]["txn_date"], "2026-12-05");
    assert_eq!(txns[1]["counterparty"], "华为云计算技术有限公司");
    assert_eq!(txns[1]["memo"], "云服务费");
    assert_eq!(txns[1]["match_status"], "unmatched");
    assert_eq!(txns[1]["match_note"], "");
    assert!(txns[1]["matched_voucher_id"].is_null());
    assert_eq!(txns[1]["source_doc_id"], doc_id);
    // 期间/账户过滤
    assert_eq!(bank::list_transactions(&conn, Some(&acct), Some("2026-11")).unwrap().len(), 0);
    assert_eq!(bank::list_transactions(&conn, None, Some("2026-12")).unwrap().len(), 2);

    // 同文件重复导入被拒
    let err = bank::import_transactions(&mut conn, &acct, "weizhong_2026-12.csv", "text/csv", csv.as_bytes())
        .unwrap_err()
        .to_string();
    assert!(err.contains("duplicate_file"), "{}", err);

    // 不同文件（加一列）但同流水号 → INSERT OR IGNORE，全部计为 duplicates
    let csv2 = r#"交易日期,摘要,对方户名,交易金额,方向,余额,流水号,备注
2026/12/05,云服务费,华为云计算技术有限公司,"1,234.56",支出,"8,000.00",SN001,重复行一
2026-12-06,客户回款,深圳某某客户,¥500.00,收入,8500.00,SN002,重复行二
"#;
    let res2 = bank::import_transactions(&mut conn, &acct, "weizhong_2026-12_v2.csv", "text/csv", csv2.as_bytes()).unwrap();
    assert_eq!(res2["imported"], 0);
    assert_eq!(res2["duplicates"], 2);
    assert_eq!(res2["total_rows"], 2);
    assert_eq!(bank::list_transactions(&conn, Some(&acct), Some("2026-12")).unwrap().len(), 2);
    // 汇总事件一条
    let ev: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.import'", [], |r| r.get(0)).unwrap();
    assert_eq!(ev, 2);
}

#[test]
fn import_generated_bank_txn_no_is_stable_and_ignores_duplicates() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let csv = "交易日期,摘要,对方户名,交易金额,方向,余额\n2026-12-01,无流水号收入,客户甲,10.00,收入,10.00\n";
    let res = bank::import_transactions(&mut conn, &acct, "noserial.csv", "text/csv", csv.as_bytes()).unwrap();
    assert_eq!(res["imported"], 1);
    let txns = bank::list_transactions(&conn, Some(&acct), None).unwrap();
    assert_eq!(txns.len(), 1);
    let no = txns[0]["bank_txn_no"].as_str().unwrap().to_string();
    assert_eq!(no.len(), 16, "无流水号时 sha256 前 16 位");
    assert!(no.chars().all(|c| c.is_ascii_hexdigit()));

    // 内容尾部加空行 → 文件 sha 不同，但按内容生成的流水号一致 → 被忽略
    let csv2 = "交易日期,摘要,对方户名,交易金额,方向,余额\n2026-12-01,无流水号收入,客户甲,10.00,收入,10.00\n\n";
    let res2 = bank::import_transactions(&mut conn, &acct, "noserial2.csv", "text/csv", csv2.as_bytes()).unwrap();
    assert_eq!(res2["imported"], 0);
    assert_eq!(res2["duplicates"], 1);
    assert_eq!(bank::list_transactions(&conn, Some(&acct), None).unwrap().len(), 1);
}

#[test]
fn import_gbk_and_json_and_signed_amounts() {
    let mut conn = seeded();
    let acct = weizhong(&conn);

    // GBK 编码 + 借方/贷方分列 + 两种日期格式
    let gbk_csv = "交易日期,摘要,对方户名,借方发生额,贷方发生额,余额,流水号\n\
2026-12-07,办公费,某供应商,100.00,,9900.00,G001\n\
20261208,收款,某客户,,200.50,10100.50,G002\n";
    let (encoded, _, _) = encoding_rs::GBK.encode(gbk_csv);
    let res = bank::import_transactions(&mut conn, &acct, "gbk.csv", "text/csv", encoded.as_ref()).unwrap();
    assert_eq!(res["imported"], 2, "{:?}", res["warnings"]);
    let g1 = find_txn(&conn, "G001");
    assert_eq!(g1["txn_date"], "2026-12-07");
    assert_eq!(g1["direction"], "out");
    assert_eq!(g1["amount_cents"], 10000);
    assert_eq!(g1["memo"], "办公费");
    assert_eq!(g1["counterparty"], "某供应商");
    let g2 = find_txn(&conn, "G002");
    assert_eq!(g2["txn_date"], "2026-12-08");
    assert_eq!(g2["direction"], "in");
    assert_eq!(g2["amount_cents"], 20050);
    assert_eq!(g2["balance_cents"], 1010050);

    // JSON：{transactions:[...]}，负数金额 → out；显式方向优先；正数无方向 → 默认 in + warning；多种日期格式
    let json_body = r#"{"transactions":[
      {"交易日期":"2026-12-09 10:00:00","摘要":"负数支出","对方户名":"A公司","金额":-300.25,"余额":5000.00,"流水号":"J001"},
      {"交易日期":"2026/12/10","摘要":"贷方收入","对方户名":"B公司","交易金额":"50","方向":"贷","流水号":"J002"},
      {"date":"2026-12-11","memo":"无方向正数","counterparty":"C","amount":12.34,"balance":0,"bank_txn_no":"J003"}
    ]}"#;
    let res = bank::import_transactions(&mut conn, &acct, "bank.json", "application/json", json_body.as_bytes()).unwrap();
    assert_eq!(res["imported"], 3, "{:?}", res["warnings"]);
    let warnings = res["warnings"].as_array().unwrap();
    assert_eq!(warnings.len(), 1, "{:?}", warnings);
    assert!(warnings[0].as_str().unwrap().contains("收入"), "{:?}", warnings);
    let j1 = find_txn(&conn, "J001");
    assert_eq!(j1["txn_date"], "2026-12-09");
    assert_eq!(j1["direction"], "out");
    assert_eq!(j1["amount_cents"], 30025);
    assert_eq!(j1["balance_cents"], 500000);
    let j2 = find_txn(&conn, "J002");
    assert_eq!(j2["txn_date"], "2026-12-10");
    assert_eq!(j2["direction"], "in");
    assert_eq!(j2["amount_cents"], 5000);
    let j3 = find_txn(&conn, "J003");
    assert_eq!(j3["direction"], "in");
    assert_eq!(j3["amount_cents"], 1234);
    assert_eq!(j3["balance_cents"], 0);

    // JSON 数组（无外层 transactions）也能导入；无流水号列 → 自动生成
    let arr = r#"[{"date":"2026-12-12","memo":"数组形式","counterparty":"D","amount":"-1.005","direction":"支出"}]"#;
    let res = bank::import_transactions(&mut conn, &acct, "arr.json", "application/json", arr.as_bytes()).unwrap();
    assert_eq!(res["imported"], 1);
    let last = bank::list_transactions(&conn, Some(&acct), Some("2026-12")).unwrap();
    let arr_txn = last.iter().find(|t| t["memo"] == "数组形式").unwrap();
    assert_eq!(arr_txn["amount_cents"], 101, "四舍五入到分：-1.005 → 101 分");
    assert_eq!(arr_txn["direction"], "out");
    assert_eq!(arr_txn["bank_txn_no"].as_str().unwrap().len(), 16);
}

#[test]
fn import_rejects_bad_rows_with_warnings_and_handles_utf8_bom() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    // UTF-8 BOM + 一行日期非法 + 一行金额非法 + 一行正常
    let csv = "\u{feff}交易日期,摘要,交易金额,方向,流水号\nnot-a-date,坏日期,10.00,支出,W001\n2026-12-01,坏金额,abc,支出,W002\n2026-12-01,好行,10.00,支出,W003\n";
    let res = bank::import_transactions(&mut conn, &acct, "bom.csv", "text/csv", csv.as_bytes()).unwrap();
    assert_eq!(res["total_rows"], 3);
    assert_eq!(res["imported"], 1);
    assert_eq!(res["duplicates"], 0);
    let warnings = res["warnings"].as_array().unwrap();
    assert_eq!(warnings.len(), 2, "{:?}", warnings);
    let good = find_txn(&conn, "W003");
    assert_eq!(good["amount_cents"], 1000);
    // 缺少金额列 → 直接报错
    let bad = "交易日期,摘要,流水号\n2026-12-01,x,W004\n";
    let err = bank::import_transactions(&mut conn, &acct, "bad.csv", "text/csv", bad.as_bytes()).unwrap_err().to_string();
    assert!(err.contains("parse_error"), "{}", err);
}

// ───────────────────────────── 匹配 ─────────────────────────────

#[test]
fn auto_match_unique_candidate_and_no_double_use() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let v1 = post(&mut conn, "2026-12-05", "支付华为云12月云服务费", vec![line("5602.01", 123456, 0), line("1002.01", 0, 123456)]);
    let v2 = post(&mut conn, "2026-12-06", "收到客户回款", vec![line("1002.01", 50000, 0), line("1122.01", 0, 50000)]);
    let v3 = post(&mut conn, "2026-12-08", "其他支出", vec![line("5602.01", 10000, 0), line("1002.01", 0, 10000)]);

    let csv = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n\
2026-12-05,华为云12月云服务费,华为云计算技术有限公司,1234.56,支出,8000.00,M001\n\
2026-12-05,华为云12月云服务费,华为云计算技术有限公司,1234.56,支出,6765.44,M002\n\
2026-12-06,客户回款,深圳某某客户,500.00,收入,7265.44,M003\n\
2026-12-08,零星支出,某杂货店,99.99,支出,7165.45,M004\n";
    let res = bank::import_transactions(&mut conn, &acct, "d.csv", "text/csv", csv.as_bytes()).unwrap();
    assert_eq!(res["imported"], 4);

    // 自动匹配前：M002 的候选只有 v1（金额/方向/日期一致）
    let m2_before = find_txn(&conn, "M002");
    let cands = bank::match_candidates(&conn, m2_before["id"].as_str().unwrap()).unwrap();
    assert_eq!(cands.len(), 1, "{:?}", cands);
    assert_eq!(cands[0]["voucher_id"], v1.id.as_str());
    assert!(cands[0]["score"].as_i64().unwrap() > 0, "华为云/云服务费 公共关键词应得分");

    let out = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out["matched"], 2, "{:?}", out);
    assert_eq!(out["ambiguous"], 0);
    assert_eq!(out["unmatched"], 2);
    assert_eq!(out["results"].as_array().unwrap().len(), 4);

    let m1 = find_txn(&conn, "M001");
    assert_eq!(m1["match_status"], "matched");
    assert_eq!(m1["matched_voucher_id"], v1.id.as_str());
    assert_eq!(m1["match_note"], "auto");
    assert_eq!(m1["voucher_no"], v1.no.as_str());
    assert_eq!(m1["voucher_summary"], "支付华为云12月云服务费");

    let m2 = find_txn(&conn, "M002");
    assert_eq!(m2["match_status"], "unmatched");
    assert!(m2["matched_voucher_id"].is_null());

    let m3 = find_txn(&conn, "M003");
    assert_eq!(m3["match_status"], "matched");
    assert_eq!(m3["matched_voucher_id"], v2.id.as_str());

    let m4 = find_txn(&conn, "M004");
    assert_eq!(m4["match_status"], "unmatched", "99.99 与凭证 100.00 金额不同，不应匹配");

    // 再跑一次不会重复匹配
    let out2 = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out2["matched"], 0);
    assert_eq!(out2["unmatched"], 2);

    // 凭证未被重复占用
    let used: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions WHERE matched_voucher_id = ?1", params![v1.id], |r| r.get(0)).unwrap();
    assert_eq!(used, 1);

    // M002 无候选：v1 已被占用
    let cands2 = bank::match_candidates(&conn, m2["id"].as_str().unwrap()).unwrap();
    assert!(cands2.is_empty(), "{:?}", cands2);
    // M004（99.99）与 v3（100.00）金额不同 → 候选为空（金额不同不匹配）
    let cands4 = bank::match_candidates(&conn, m4["id"].as_str().unwrap()).unwrap();
    assert!(cands4.is_empty(), "{:?}", cands4);
    // 手工强配金额不符 → match_mismatch
    let err = bank::manual_match(&mut conn, m4["id"].as_str().unwrap(), &v3.id, "tester").unwrap_err().to_string();
    assert!(err.contains("match_mismatch"), "{}", err);

    // 事件：2 条 bank.match
    let ev: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.match'", [], |r| r.get(0)).unwrap();
    assert_eq!(ev, 2);
    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn auto_match_ambiguous_candidates_and_keyword_tiebreak() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let a = post(&mut conn, "2026-12-09", "日常报销A", vec![line("5602.02", 7700, 0), line("1002.01", 0, 7700)]);
    let b = post(&mut conn, "2026-12-09", "日常报销B", vec![line("5602.02", 7700, 0), line("1002.01", 0, 7700)]);
    let csv = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n2026-12-09,XYZ,ABC,77.00,支出,0,A001\n";
    bank::import_transactions(&mut conn, &acct, "amb.csv", "text/csv", csv.as_bytes()).unwrap();

    let out = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out["matched"], 0);
    assert_eq!(out["ambiguous"], 1);
    assert_eq!(out["unmatched"], 0);
    let res = &out["results"][0];
    assert!(res["matched_voucher_id"].is_null());
    let cands = res["candidates"].as_array().unwrap();
    assert_eq!(cands.len(), 2, "同金额同日期两张凭证，得分打平 → 不自动匹配");
    assert_eq!(cands[0]["score"], 0);
    assert_eq!(cands[1]["score"], 0);
    let t = find_txn(&conn, "A001");
    assert_eq!(t["match_status"], "unmatched");

    // 加入第三张凭证，摘要与流水有公共关键词 → 唯一最高分
    let c = post(&mut conn, "2026-12-09", "采购办公用品XYZ", vec![line("5602.02", 8800, 0), line("1002.01", 0, 8800)]);
    let csv2 = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n2026-12-09,采购办公用品XYZ,ABC,88.00,支出,0,A002\n";
    bank::import_transactions(&mut conn, &acct, "amb2.csv", "text/csv", csv2.as_bytes()).unwrap();
    let out2 = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out2["matched"], 1, "{:?}", out2);
    assert_eq!(out2["ambiguous"], 1);
    let t2 = find_txn(&conn, "A002");
    assert_eq!(t2["matched_voucher_id"], c.id.as_str());
    assert_eq!(t2["match_note"], "auto");
    // A001 仍为未匹配
    assert_eq!(find_txn(&conn, "A001")["match_status"], "unmatched");
    let _ = (a, b);

    // 日期相差 >7 天不进入候选
    let v_far = post(&mut conn, "2026-12-25", "采购办公用品XYZ", vec![line("5602.02", 9900, 0), line("1002.01", 0, 9900)]);
    let csv3 = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n2026-12-09,采购办公用品XYZ,ABC,99.00,支出,0,A003\n";
    bank::import_transactions(&mut conn, &acct, "amb3.csv", "text/csv", csv3.as_bytes()).unwrap();
    let t3 = find_txn(&conn, "A003");
    let cands3 = bank::match_candidates(&conn, t3["id"].as_str().unwrap()).unwrap();
    assert!(cands3.iter().all(|x| x["voucher_id"] != v_far.id.as_str()), "{:?}", cands3);
}

#[test]
fn manual_match_validates_and_unmatch_restores() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let v_wrong = post(&mut conn, "2026-12-08", "办公用品", vec![line("5602.02", 10000, 0), line("1002.01", 0, 10000)]);
    let v_ok = post(&mut conn, "2026-12-08", "办公用品", vec![line("5602.02", 9999, 0), line("1002.01", 0, 9999)]);
    let v_ok2 = post(&mut conn, "2026-12-08", "办公用品2", vec![line("5602.02", 9999, 0), line("1002.01", 0, 9999)]);
    let v_in = post(&mut conn, "2026-12-08", "收款", vec![line("1002.01", 9999, 0), line("1122.01", 0, 9999)]);
    let csv = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n2026-12-08,办公用品,某文具店,99.99,支出,1000.00,MM01\n";
    bank::import_transactions(&mut conn, &acct, "mm.csv", "text/csv", csv.as_bytes()).unwrap();
    let t = find_txn(&conn, "MM01");
    let tid = t["id"].as_str().unwrap().to_string();

    // 金额不符
    let err = bank::manual_match(&mut conn, &tid, &v_wrong.id, "tester").unwrap_err().to_string();
    assert!(err.contains("match_mismatch"), "{}", err);
    // 方向不符（收入凭证 vs 支出流水）
    let err = bank::manual_match(&mut conn, &tid, &v_in.id, "tester").unwrap_err().to_string();
    assert!(err.contains("match_mismatch"), "{}", err);
    // 凭证不存在
    let err = bank::manual_match(&mut conn, &tid, "vch_nope", "tester").unwrap_err().to_string();
    assert!(err.contains("voucher_not_found"), "{}", err);
    // 流水不存在
    assert!(bank::manual_match(&mut conn, "btx_nope", &v_ok.id, "tester").is_err());

    // 正确匹配
    let ok = bank::manual_match(&mut conn, &tid, &v_ok.id, "tester").unwrap();
    assert_eq!(ok["match_status"], "matched");
    assert_eq!(ok["matched_voucher_id"], v_ok.id.as_str());
    assert_eq!(ok["match_note"], "manual");
    assert_eq!(ok["voucher_no"], v_ok.no.as_str());
    // 同一凭证重复匹配 → 拒绝
    let err = bank::manual_match(&mut conn, &tid, &v_ok.id, "tester").unwrap_err().to_string();
    assert!(err.contains("already_matched"), "{}", err);
    // 其他流水占用同一凭证 → 拒绝
    let csv2 = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n2026-12-08,办公用品,某文具店,99.99,支出,900.00,MM02\n";
    bank::import_transactions(&mut conn, &acct, "mm2.csv", "text/csv", csv2.as_bytes()).unwrap();
    let t2 = find_txn(&conn, "MM02");
    let err = bank::manual_match(&mut conn, &t2["id"].as_str().unwrap(), &v_ok.id, "tester").unwrap_err().to_string();
    assert!(err.contains("voucher_taken"), "{}", err);

    // 改匹配另一张凭证 → 旧凭证解除
    let ok2 = bank::manual_match(&mut conn, &tid, &v_ok2.id, "tester").unwrap();
    assert_eq!(ok2["matched_voucher_id"], v_ok2.id.as_str());
    let old_used: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions WHERE matched_voucher_id = ?1", params![v_ok.id], |r| r.get(0)).unwrap();
    assert_eq!(old_used, 0);

    // unmatch 恢复
    let un = bank::unmatch(&mut conn, &tid, "tester").unwrap();
    assert_eq!(un["match_status"], "unmatched");
    assert!(un["matched_voucher_id"].is_null());
    assert_eq!(un["match_note"], "");
    assert!(un["voucher_no"].is_null());
    let ev_match: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.match' AND entity_id = ?1", params![tid], |r| r.get(0)).unwrap();
    assert_eq!(ev_match, 2);
    let ev_un: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.unmatch' AND entity_id = ?1", params![tid], |r| r.get(0)).unwrap();
    assert_eq!(ev_un, 1);
    // 未匹配时再 unmatch → 幂等（仍为 unmatched，事件再记一条）
    let again = bank::unmatch(&mut conn, &tid, "tester").unwrap();
    assert_eq!(again["match_status"], "unmatched");
    assert!(again["matched_voucher_id"].is_null());
    let ev_un2: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.unmatch' AND entity_id = ?1", params![tid], |r| r.get(0)).unwrap();
    assert_eq!(ev_un2, 2);
    assert!(db::verify_event_chain(&conn).unwrap());
}

// ───────────────────────────── 对账 ─────────────────────────────

#[test]
fn reconciliation_with_outstanding_items_and_statement_override() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let l0: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id \
             WHERE v.status IN ('posted','reversed') AND v.date <= '2026-12-31' AND (l.account_code = '1002.01' OR l.account_code LIKE '1002.01.%')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_ne!(l0, 0, "种子账套的 1002 已归入 1002.01 子科目");

    let a = post(&mut conn, "2026-12-05", "支付华为云12月云服务费", vec![line("5602.01", 123456, 0), line("1002.01", 0, 123456)]);
    let b = post(&mut conn, "2026-12-06", "收到客户回款", vec![line("1002.01", 50000, 0), line("1122.01", 0, 50000)]);
    let c = post(&mut conn, "2026-12-10", "支付办公费（银行未记）", vec![line("5602.02", 30000, 0), line("1002.01", 0, 30000)]);
    let ledger = l0 - 123456 + 50000 - 30000;
    // 使调整后相等：statement + 0(book_in) - 30000(book_out) = ledger + 20000 - 5000
    let stmt_balance = ledger + 20000 - 5000 + 30000;

    let csv = format!(
        "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n\
2026-12-05,华为云12月云服务费,华为云计算技术有限公司,1234.56,支出,{},S001\n\
2026-12-06,客户回款,深圳某某客户,500.00,收入,{},S002\n\
2026-12-20,客户预付款,某新客户,200.00,收入,{},S003\n\
2026-12-21,手续费,微众银行,50.00,支出,{},S004\n",
        yuan(100000),
        yuan(105000),
        yuan(107000),
        yuan(stmt_balance)
    );
    let res = bank::import_transactions(&mut conn, &acct, "rec.csv", "text/csv", csv.as_bytes()).unwrap();
    assert_eq!(res["imported"], 4);
    let m = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(m["matched"], 2, "{:?}", m);

    let rec = bank::reconciliation(&mut conn, &acct, "2026-12", None).unwrap();
    assert_eq!(rec["account_id"], acct.as_str());
    assert_eq!(rec["period"], "2026-12");
    assert_eq!(rec["ledger_balance_cents"], ledger);
    assert_eq!(rec["statement_balance_cents"], stmt_balance);
    assert_eq!(rec["saved"], true);
    assert_eq!(rec["reconciled"], true, "{:?}", rec);
    let bs = rec["bank_side"].as_array().unwrap();
    assert_eq!(bs.len(), 2, "{:?}", bs);
    assert!(bs.iter().any(|x| x["direction"] == "in" && x["amount_cents"] == 20000));
    assert!(bs.iter().any(|x| x["direction"] == "out" && x["amount_cents"] == 5000));
    let s3 = find_txn(&conn, "S003");
    assert!(bs.iter().any(|x| x["txn_id"] == s3["id"]));
    let bk = rec["book_side"].as_array().unwrap();
    assert_eq!(bk.len(), 1, "{:?}", bk);
    assert_eq!(bk[0]["voucher_id"], c.id.as_str());
    assert_eq!(bk[0]["amount_cents"], 30000);
    assert_eq!(bk[0]["direction"], "out");
    assert_eq!(bk[0]["no"], c.no.as_str());
    assert_eq!(rec["adjusted_book_cents"], ledger + 20000 - 5000);
    assert_eq!(rec["adjusted_bank_cents"], stmt_balance - 30000);
    assert_eq!(rec["adjusted_bank_cents"], rec["adjusted_book_cents"]);
    assert_eq!(rec["difference_cents"], 0);
    assert!(rec["note"].as_str().unwrap().contains("差额"));

    // 已保存可读，detail_json 展开
    let got = bank::get_reconciliation(&conn, &acct, "2026-12").unwrap().unwrap();
    assert_eq!(got["difference_cents"], 0);
    assert_eq!(got["reconciled"], true);
    assert_eq!(got["bank_side"].as_array().unwrap().len(), 2);
    assert_eq!(got["book_side"][0]["voucher_id"], c.id.as_str());
    assert_eq!(got["statement_balance_cents"], stmt_balance);
    assert_eq!(got["ledger_balance_cents"], ledger);
    assert_eq!(got["saved"], true);
    assert!(got["created_at"].as_str().unwrap().len() >= 19);

    // statement_balance_cents 传参生效：多 100 元 → 差额 10000 分
    let rec2 = bank::reconciliation(&mut conn, &acct, "2026-12", Some(stmt_balance + 10000)).unwrap();
    assert_eq!(rec2["statement_balance_cents"], stmt_balance + 10000);
    assert_eq!(rec2["difference_cents"], 10000);
    assert_eq!(rec2["reconciled"], false);
    let got2 = bank::get_reconciliation(&conn, &acct, "2026-12").unwrap().unwrap();
    assert_eq!(got2["statement_balance_cents"], stmt_balance + 10000);
    assert_eq!(got2["difference_cents"], 10000);
    assert_eq!(got2["reconciled"], false);
    // UPSERT：同一 account+period 只有一条
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM bank_reconciliations WHERE account_id = ?1 AND period = '2026-12'", params![acct], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);

    // 再按正确对账单余额保存 → 恢复 reconciled
    let rec3 = bank::reconciliation(&mut conn, &acct, "2026-12", Some(stmt_balance)).unwrap();
    assert_eq!(rec3["reconciled"], true);
    assert_eq!(rec3["difference_cents"], 0);

    // 事件
    let ev: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'bank.reconcile'", [], |r| r.get(0)).unwrap();
    assert_eq!(ev, 3);
    assert!(db::verify_event_chain(&conn).unwrap());

    // 非法期间
    assert!(bank::reconciliation(&mut conn, &acct, "2026-13", None).is_err());
    assert!(bank::reconciliation(&mut conn, &acct, "bad", None).is_err());
    let _ = (a, b);
}

#[test]
fn reconciliation_statement_fallback_uses_opening_and_flows() {
    let mut conn = seeded();
    let acct = bank::add_account(&conn, "测试银行账户", "测试银行", "0001", 10000, "1002.02").unwrap();
    let aid = acct["id"].as_str().unwrap();
    // 尚无任何对账记录
    assert!(bank::get_reconciliation(&conn, aid, "2026-12").unwrap().is_none());

    // 无余额列 → 对账单余额 = opening + Σ(in - out) 截至月末
    let csv = "交易日期,摘要,对方户名,交易金额,方向,流水号\n\
2026-12-01,收入,A,100.00,收入,F001\n\
2026-12-02,支出,B,30.00,支出,F002\n\
2027-01-02,跨月收入,C,999.00,收入,F003\n";
    bank::import_transactions(&mut conn, aid, "f.csv", "text/csv", csv.as_bytes()).unwrap();
    let rec = bank::reconciliation(&mut conn, aid, "2026-12", None).unwrap();
    assert_eq!(rec["statement_balance_cents"], 10000 + 10000 - 3000);
    // 1002.02 在种子账套里已有 ¥19,850.00 发生额
    assert_eq!(rec["ledger_balance_cents"], 1_985_000);
    let bs = rec["bank_side"].as_array().unwrap();
    assert_eq!(bs.len(), 2);
    // 2027-01 的流水不计入 2026-12 的未达
    assert!(bs.iter().all(|x| x["date"].as_str().unwrap() <= "2026-12-31"));
    // 不存在的账户
    assert!(bank::reconciliation(&mut conn, "bank_nope", "2026-12", None).is_err());
}

#[test]
fn ignore_removes_from_outstanding_and_guards_state() {
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let v = post(&mut conn, "2026-12-05", "支付云服务费", vec![line("5602.01", 10000, 0), line("1002.01", 0, 10000)]);
    let csv = "交易日期,摘要,对方户名,交易金额,方向,余额,流水号\n\
2026-12-05,云服务费,华为云,100.00,支出,900.00,I001\n\
2026-12-06,内部调账,自有账户,50.00,支出,850.00,I002\n";
    bank::import_transactions(&mut conn, &acct, "ign.csv", "text/csv", csv.as_bytes()).unwrap();
    let out = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out["matched"], 1);

    let before = bank::reconciliation(&mut conn, &acct, "2026-12", None).unwrap();
    assert_eq!(before["bank_side"].as_array().unwrap().len(), 1);
    assert_eq!(before["book_side"].as_array().unwrap().len(), 0, "v 已被 I001 匹配，不算未达");

    let t2 = find_txn(&conn, "I002");
    let tid = t2["id"].as_str().unwrap().to_string();
    let ig = bank::ignore_transaction(&mut conn, &tid, "内部划转，不需要入账").unwrap();
    assert_eq!(ig["match_status"], "ignored");
    assert_eq!(ig["match_note"], "内部划转，不需要入账");
    assert!(ig["matched_voucher_id"].is_null());

    // 已忽略 → 不再进入未达账项
    let after = bank::reconciliation(&mut conn, &acct, "2026-12", None).unwrap();
    assert_eq!(after["bank_side"].as_array().unwrap().len(), 0);
    assert_eq!(after["adjusted_book_cents"], after["ledger_balance_cents"]);

    // 已匹配的流水不能再忽略；已忽略的也不能再忽略
    let t1 = find_txn(&conn, "I001");
    let err = bank::ignore_transaction(&mut conn, t1["id"].as_str().unwrap(), "x").unwrap_err().to_string();
    assert!(err.contains("invalid_state"), "{}", err);
    let err = bank::ignore_transaction(&mut conn, &tid, "again").unwrap_err().to_string();
    assert!(err.contains("invalid_state"), "{}", err);

    // 已忽略的流水不参与自动匹配，也不会被 auto_match 计数
    let out2 = bank::auto_match(&mut conn, &acct, Some("2026-12")).unwrap();
    assert_eq!(out2["matched"], 0);
    assert_eq!(out2["unmatched"], 0);
    assert_eq!(out2["ambiguous"], 0);
    let _ = v;
}

#[test]
fn import_xlsx_via_python_helper_when_available() {
    // 可选能力：环境无 python3/openpyxl 时跳过，不影响主流程
    let probe = std::process::Command::new("python3").args(["-c", "import openpyxl"]).status();
    if probe.map(|s| !s.success()).unwrap_or(true) {
        eprintln!("skip import_xlsx_via_python_helper_when_available: python3/openpyxl 不可用");
        return;
    }
    let mut conn = seeded();
    let acct = weizhong(&conn);
    let tmp = std::env::temp_dir().join(format!("ai_ledger_bank_test_{}.xlsx", std::process::id()));
    let code = "import sys, datetime, openpyxl\n\
wb = openpyxl.Workbook()\n\
ws = wb.active\n\
ws.append(['交易日期','摘要','对方户名','交易金额','方向','余额','流水号'])\n\
ws.append([datetime.date(2026,12,15),'xlsx办公费','某供应商',88.5,'支出',911.5,'X001'])\n\
ws.append(['2026/12/16','xlsx收款','某客户',100,'收入',1011.5,'X002'])\n\
wb.save(sys.argv[1])\n";
    let st = std::process::Command::new("python3").arg("-c").arg(code).arg(&tmp).status().unwrap();
    assert!(st.success(), "生成 xlsx 失败");
    let bytes = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);
    let res = bank::import_transactions(&mut conn, &acct, "statement.xlsx", "", &bytes).unwrap();
    assert_eq!(res["imported"], 2, "{:?}", res["warnings"]);
    assert_eq!(res["document"]["mime"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    let x1 = find_txn(&conn, "X001");
    assert_eq!(x1["txn_date"], "2026-12-15");
    assert_eq!(x1["direction"], "out");
    assert_eq!(x1["amount_cents"], 8850);
    assert_eq!(x1["balance_cents"], 91150);
    let x2 = find_txn(&conn, "X002");
    assert_eq!(x2["txn_date"], "2026-12-16");
    assert_eq!(x2["direction"], "in");
    assert_eq!(x2["amount_cents"], 10000);
}

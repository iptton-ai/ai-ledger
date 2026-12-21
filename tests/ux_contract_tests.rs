//! 新手体验整改 §2 后端契约测试：种子账套用 db::in_memory + seed::seed_all，不碰真实 data/ai-ledger.db。
use ai_ledger::{api, db, seed, service, tax, AppState};
use chrono::NaiveDate;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashSet;
use std::path::PathBuf;

fn data_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")
}

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir()).unwrap();
    conn
}

fn days_between(from: &str, to: &str) -> i64 {
    let a = NaiveDate::parse_from_str(from, "%Y-%m-%d").unwrap();
    let b = NaiveDate::parse_from_str(to, "%Y-%m-%d").unwrap();
    (b - a).num_days()
}

const OCT_OVERDUE: [&str; 3] = ["books:2026-10", "social:2026-10", "iit:2026-10"];

#[test]
fn dashboard_2026_12_exposes_contract_fields() {
    let conn = seeded();
    let d = service::dashboard(&conn, "2026-12").unwrap();
    let today = db::today();
    assert_eq!(d["today"].as_str().unwrap(), today);
    assert_eq!(d["as_of"], "2026-12-31", "as_of 保留为账期结束日");
    assert_eq!(d["data_through"], "2026-11-30", "最新已过账凭证日（全账套）");
    assert_eq!(d["has_activity"], false);
    assert_eq!(d["voucher_count"], 0);
    assert_eq!(d["prev_has_activity"], true);
    let prev_expected: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = '2026-11' AND status = 'posted'", [], |r| r.get(0)).unwrap();
    assert_eq!(d["prev_voucher_count"].as_i64().unwrap(), prev_expected);
    assert!(prev_expected > 0);

    let cb = &d["cash_breakdown"];
    let cash_cents = cb["cash_cents"].as_i64().unwrap();
    let bank_cents = cb["bank_cents"].as_i64().unwrap();
    let other_cents = cb["other_monetary_cents"].as_i64().unwrap();
    let total = cb["total_cents"].as_i64().unwrap();
    assert_eq!(cash_cents + bank_cents + other_cents, total);
    assert_eq!(total, d["cash_cents"].as_i64().unwrap(), "total_cents == dashboard.cash_cents");
    let accounts = cb["accounts"].as_array().unwrap();
    let codes: Vec<&str> = accounts.iter().map(|a| a["code"].as_str().unwrap()).collect();
    assert_eq!(codes, vec!["1001", "1002", "1012"]);
    let names: Vec<&str> = accounts.iter().map(|a| a["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["库存现金", "银行存款", "其他货币资金"]);
    assert_eq!(accounts[0]["cents"].as_i64().unwrap(), cash_cents);
    assert_eq!(accounts[1]["cents"].as_i64().unwrap(), bank_cents);
    assert_eq!(accounts[2]["cents"].as_i64().unwrap(), other_cents);

    let comps = d["tax_components"].as_array().unwrap();
    let keys: Vec<&str> = comps.iter().map(|c| c["key"].as_str().unwrap()).collect();
    assert_eq!(keys, vec!["vat", "city_tax", "surtax", "cit", "stamp"]);
    let sum: i64 = comps.iter().map(|c| c["cents"].as_i64().unwrap()).sum();
    assert_eq!(sum, 1313);
    assert_eq!(d["tax_due_cents"], 1313);
    assert_eq!(d["tax_due_cents"].as_i64().unwrap(), sum);
    let stamp = comps.iter().find(|c| c["key"] == "stamp").unwrap();
    assert_eq!(stamp["label"], "印花税");
    assert_eq!(stamp["cents"], 1313);
    assert_eq!(d["tax_quarter"], "2026Q4");

    let overdue = d["overdue"].as_array().unwrap();
    let overdue_count: i64 = conn.query_row("SELECT COUNT(*) FROM tax_obligations WHERE due_at < ?1 AND status NOT IN ('done','skipped')", rusqlite::params![today], |r| r.get(0)).unwrap();
    assert!(overdue_count >= 3, "种子应有 10 月的 3 条逾期");
    assert_eq!(overdue.len() as i64, overdue_count);
    assert_eq!(d["overdue_count"].as_i64().unwrap(), overdue_count);
    assert!(overdue.iter().all(|o| o["is_overdue"] == true));
    for id in OCT_OVERDUE {
        assert!(overdue.iter().any(|o| o["id"] == id), "dashboard.overdue 缺 {}", id);
    }
    let next = &d["next_obligation"];
    assert_eq!(next["is_overdue"], true);
    let next_days = next["overdue_days"].as_i64().unwrap();
    assert_eq!(next_days, days_between(next["due_at"].as_str().unwrap(), &today));
    assert!(next_days > 0);

    let briefing = d["briefing"].as_str().unwrap();
    assert!(briefing.contains("12 月还没有记账"), "{}", briefing);
    assert!(briefing.contains("最新凭证 11-30"), "{}", briefing);
    assert!(briefing.contains("本季已开票 ¥8,359.70"), "{}", briefing);
    assert!(briefing.contains("离 30 万免税额还差 ¥291,640.30"), "{}", briefing);
    assert!(!briefing.contains("多赚"), "{}", briefing);

    for k in ["period", "month_profit_cents", "prev_month_profit_cents", "ytd_profit_cents", "posted_count", "reversed_count", "pending_count", "pending_proposals", "recent_vouchers", "balance_sheet_balanced", "quarter_sales_cents", "quarter_remaining_cents", "next_obligation"] {
        assert!(d.get(k).is_some(), "dashboard 缺旧字段 {}", k);
    }

    // 有凭证期间（2026-11）：has_activity=true、voucher_count 为该期 posted 数、briefing 用已记账口径。
    let d11 = service::dashboard(&conn, "2026-11").unwrap();
    let nov_expected: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = '2026-11' AND status = 'posted'", [], |r| r.get(0)).unwrap();
    assert!(nov_expected > 0);
    assert_eq!(d11["has_activity"], true);
    assert_eq!(d11["voucher_count"].as_i64().unwrap(), nov_expected);
    assert_eq!(d11["data_through"], "2026-11-30");
    let b11 = d11["briefing"].as_str().unwrap();
    assert!(b11.contains("11 月已记"), "{}", b11);
    assert!(!b11.contains("还没有记账"), "{}", b11);
}

#[test]
fn tax_summary_components_sum_to_tax_due_and_notes_cover_zero_declaration() {
    let conn = seeded();
    let ts = service::tax_summary(&conn, "2026-12", None, None).unwrap();
    let comps = ts["tax_components"].as_array().unwrap();
    let keys: Vec<&str> = comps.iter().map(|c| c["key"].as_str().unwrap()).collect();
    assert_eq!(keys, vec!["vat", "city_tax", "surtax", "cit", "stamp"]);
    let sum: i64 = comps.iter().map(|c| c["cents"].as_i64().unwrap()).sum();
    assert_eq!(sum, 1313);
    assert_eq!(ts["components_sum_cents"], sum);
    assert_eq!(ts["tax_due_cents"], sum);
    assert_eq!(ts["tax_due_consistent"], true);
    assert_eq!(comps[4]["key"], "stamp");
    assert_eq!(comps[4]["label"], "印花税");
    assert_eq!(comps[4]["cents"], 1313);
    assert_eq!(ts["stamp"]["total_cents"], 1313);
    for c in comps {
        assert!(!c["label"].as_str().unwrap().is_empty());
        assert!(!c["notes"].as_array().unwrap().is_empty(), "{} 缺 notes", c["key"]);
        let pids = c["policy_ids"].as_array().unwrap();
        assert!(!pids.is_empty(), "{} 缺 policy_ids", c["key"]);
        assert!(pids.iter().all(|p| p.as_str().map(|s| !s.is_empty()).unwrap_or(false)));
    }
    // 五项与旧字段一致
    assert_eq!(comps[0]["cents"], ts["vat"]["vat_cents"]);
    assert_eq!(comps[1]["cents"], ts["vat"]["city_tax_cents"]);
    assert_eq!(comps[2]["cents"].as_i64().unwrap(), ts["vat"]["surtax_cents"].as_i64().unwrap() - ts["vat"]["city_tax_cents"].as_i64().unwrap());
    assert_eq!(comps[3]["cents"], ts["cit"]["tax_cents"]);

    let join = |v: &Value| -> String {
        v.as_array().unwrap().iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("\n")
    };
    let vat_notes = join(&ts["vat"]["notes"]);
    assert!(vat_notes.contains("零申报"), "{}", vat_notes);
    assert!(vat_notes.contains("必须如实申报销售额"), "{}", vat_notes);
    assert!(vat_notes.contains("零申报只适用于没有应税销售额"), "{}", vat_notes);
    let vat_comp_notes = join(&comps[0]["notes"]);
    assert!(vat_comp_notes.contains("零申报"), "{}", vat_comp_notes);
    let cit_notes = join(&ts["cit"]["notes"]);
    assert!(cit_notes.contains("按账面累计利润口径估算，未做纳税调整"), "{}", cit_notes);
    let notes = join(&ts["notes"]);
    assert!(notes.contains("合计公式"), "{}", notes);
    assert!(notes.contains("印花税"), "{}", notes);
    // 旧字段保留
    for k in ["period", "quarter", "quarter_months", "sales_cents", "general_cents", "special_cents", "unissued_cents", "vat", "cit", "stamp", "ytd_profit_cents", "notes", "policies", "obligations"] {
        assert!(ts.get(k).is_some(), "tax_summary 缺旧字段 {}", k);
    }
    assert!(ts["vat"]["total_tax_cents"].is_i64());
    assert!(ts["policies"].as_array().unwrap().iter().any(|p| p["topic"] == "vat_small_scale"));

    // 其他季度（可能含增值税/附加税）也必须分项与合计一致。
    for period in ["2026-03", "2026-06", "2026-09", "2026-11"] {
        let t = service::tax_summary(&conn, period, None, None).unwrap();
        let cs = t["tax_components"].as_array().unwrap();
        assert_eq!(cs.len(), 5, "{}", period);
        let s: i64 = cs.iter().map(|c| c["cents"].as_i64().unwrap()).sum();
        assert_eq!(t["tax_due_cents"].as_i64().unwrap(), s, "{}", period);
        assert_eq!(t["components_sum_cents"].as_i64().unwrap(), s, "{}", period);
        assert_eq!(t["tax_due_consistent"], true, "{}", period);
    }
}

#[test]
fn obligations_merge_all_overdue_in_both_nov_and_dec() {
    let conn = seeded();
    let today = db::today();
    let expected_count: i64 = conn.query_row("SELECT COUNT(*) FROM tax_obligations WHERE due_at < ?1 AND status NOT IN ('done','skipped')", rusqlite::params![today], |r| r.get(0)).unwrap();
    assert!(expected_count >= 3, "全量逾期应至少含 10 月的 3 条");
    let overdue = service::overdue_obligations(&conn, &today).unwrap();
    assert_eq!(overdue.len() as i64, expected_count);
    assert_eq!(service::overdue_count(&conn, &today).unwrap(), expected_count);
    let overdue_ids: HashSet<&str> = overdue.iter().map(|o| o.id.as_str()).collect();
    for id in OCT_OVERDUE {
        assert!(overdue_ids.contains(id), "overdue 缺 {}", id);
    }
    let due_list: Vec<&str> = overdue.iter().map(|o| o.due_at.as_str()).collect();
    let mut sorted = due_list.clone();
    sorted.sort();
    assert_eq!(due_list, sorted, "overdue 按 due_at 升序");
    for o in &overdue {
        assert!(o.due_at.as_str() < today.as_str(), "{}", o.id);
        assert!(o.status != "done" && o.status != "skipped", "{}", o.id);
    }

    let mut period_lists = Vec::new();
    for period in ["2026-11", "2026-12"] {
        let qk = tax::quarter_key(period);
        let list = service::obligations_for(&conn, period, &qk).unwrap();
        let ids: Vec<&str> = list.iter().map(|o| o.id.as_str()).collect();
        let unique: HashSet<&str> = ids.iter().cloned().collect();
        assert_eq!(unique.len(), ids.len(), "{} 有重复义务", period);
        assert!(list.len() >= overdue.len());
        let prefix: HashSet<&str> = ids.iter().take(overdue.len()).cloned().collect();
        assert_eq!(prefix, overdue_ids, "{} 的逾期必须置顶且为全量逾期", period);
        for o in list.iter().skip(overdue.len()) {
            assert!(o.due_at.as_str() >= today.as_str() || o.status == "done" || o.status == "skipped", "{} 非逾期区出现逾期项 {}", period, o.id);
        }
        for id in OCT_OVERDUE {
            let idx = ids.iter().position(|x| *x == id).unwrap_or_else(|| panic!("{} 缺 {}", period, id));
            assert!(idx < overdue.len(), "{} 的 {} 必须置顶（逾期区）", period, id);
            let o = &list[idx];
            let v = service::obligation_with_overdue(o, &today);
            assert_eq!(v["is_overdue"], true, "{} {}", period, id);
            let expect_days = days_between(&o.due_at, &today);
            assert!(expect_days > 0);
            assert_eq!(v["overdue_days"].as_i64().unwrap(), expect_days, "{} {}", period, id);
            assert_eq!(v["id"], id);
            for k in ["code", "kind", "title", "detail", "period", "due_at", "system", "evidence", "priority", "status", "note"] {
                assert!(v.get(k).is_some(), "obligation 缺旧字段 {}", k);
            }
        }
        if let Some(o) = list.iter().skip(overdue.len()).find(|o| o.status != "done" && o.status != "skipped") {
            let v = service::obligation_with_overdue(o, &today);
            assert_eq!(v["is_overdue"], false, "{}", o.id);
            assert_eq!(v["overdue_days"], 0, "{}", o.id);
        }
        period_lists.push(list);
    }
    let v1: Vec<Value> = period_lists[0].iter().take(overdue.len()).map(|o| service::obligation_with_overdue(o, &today)).collect();
    let v2: Vec<Value> = period_lists[1].iter().take(overdue.len()).map(|o| service::obligation_with_overdue(o, &today)).collect();
    assert_eq!(v1, v2, "2026-11 与 2026-12 的逾期对象应一致");
}

#[test]
fn checklist_tristate_blocks_close_and_reports_summary() {
    let conn = seeded();
    let c = service::checklist(&conn, "2026-12").unwrap();
    assert_eq!(c["period"], "2026-12");
    assert_eq!(c["status"], "open");
    assert_eq!(c["can_close"], false);
    let items = c["items"].as_array().unwrap();
    let by_code = |code: &str| items.iter().find(|i| i["code"] == code).unwrap();
    for item in items {
        let state = item["state"].as_str().unwrap();
        assert!(["ok", "fail", "na"].contains(&state), "{}", item);
        match state {
            "ok" => assert_eq!(item["ok"], true, "{}", item),
            "fail" => assert_eq!(item["ok"], false, "{}", item),
            _ => assert!(item["ok"].is_null(), "{}", item),
        }
    }
    let bank = by_code("bank");
    assert_eq!(bank["state"], "na");
    assert!(bank["ok"].is_null());
    assert_eq!(bank["detail"], "尚未导入银行流水，无法对账");
    assert_eq!(bank["action"], "bank");
    let vouchers = by_code("vouchers");
    assert_eq!(vouchers["state"], "fail");
    assert_eq!(vouchers["ok"], false);
    assert_eq!(vouchers["detail"], "0 张已过账凭证");
    assert_eq!(vouchers["action"], "ledger");
    let tax_item = by_code("tax");
    assert_eq!(tax_item["detail"], "本季估算应缴 ¥13.13（增值税及附加 ¥0.00 · 企业所得税 ¥0.00 · 印花税 ¥13.13）");

    let blockers = c["blockers"].as_array().unwrap();
    let expected_blockers: Vec<&Value> = items.iter().filter(|i| i["state"] == "fail").collect();
    assert_eq!(blockers.len(), expected_blockers.len());
    assert!(blockers.iter().all(|b| b["state"] == "fail"));
    assert!(blockers.iter().any(|b| b["code"] == "vouchers"));
    assert!(!blockers.iter().any(|b| b["code"] == "bank"), "na 不阻塞");
    let blocker_codes: Vec<&str> = blockers.iter().map(|b| b["code"].as_str().unwrap()).collect();
    assert_eq!(blocker_codes, vec!["vouchers", "proposals", "invoices"]);

    let summary = &c["summary"];
    assert_eq!(summary["period"], "2026-12");
    assert_eq!(summary["status"], "open");
    assert_eq!(summary["voucher_count"], 0);
    assert_eq!(summary["bank_imported"], false);
    assert_eq!(summary["bank_transaction_count"], 0);
    assert_eq!(summary["bank_unmatched_count"], 0);
    let pending_expected: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND substr(json_extract(payload_json, '$.date'), 1, 7) = '2026-12'", [], |r| r.get(0)).unwrap();
    let invoices_expected: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE substr(invoice_date, 1, 7) = '2026-12' AND status NOT IN ('posted','ignored')", [], |r| r.get(0)).unwrap();
    assert!(pending_expected > 0);
    assert!(invoices_expected > 0);
    assert_eq!(summary["pending_count"].as_i64().unwrap(), pending_expected);
    assert_eq!(summary["invoices_pending_count"].as_i64().unwrap(), invoices_expected);
    assert!(blockers.iter().any(|b| b["code"] == "proposals"));
    assert!(blockers.iter().any(|b| b["code"] == "invoices"));
}

async fn spawn_app() -> (String, PathBuf) {
    let dir = std::env::temp_dir().join(format!("ai-ledger-ux-contract-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let static_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
    let st = AppState::init(&dir.join("test.db"), data_dir(), static_dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, api::router(st)).await.unwrap(); });
    (format!("http://127.0.0.1:{}", addr.port()), dir)
}

#[tokio::test]
async fn http_contract_and_close_blocked() {
    let (base, dir) = spawn_app().await;
    let client = reqwest::Client::new();
    let today = db::today();
    let conn = seeded();
    let expected_overdue: i64 = conn.query_row("SELECT COUNT(*) FROM tax_obligations WHERE due_at < ?1 AND status NOT IN ('done','skipped')", rusqlite::params![today], |r| r.get(0)).unwrap();

    let d: Value = client.get(format!("{}/api/dashboard?period=2026-12", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(d["today"].as_str().unwrap(), today);
    assert_eq!(d["data_through"], "2026-11-30");
    assert_eq!(d["has_activity"], false);
    assert_eq!(d["voucher_count"], 0);
    assert_eq!(d["tax_due_cents"], 1313);
    assert_eq!(d["overdue_count"].as_i64().unwrap(), expected_overdue);
    assert_eq!(d["overdue"].as_array().unwrap().len() as i64, expected_overdue);
    let comps = d["tax_components"].as_array().unwrap();
    let sum: i64 = comps.iter().map(|c| c["cents"].as_i64().unwrap()).sum();
    assert_eq!(sum, d["tax_due_cents"].as_i64().unwrap());
    assert_eq!(d["cash_breakdown"]["total_cents"].as_i64().unwrap(), d["cash_cents"].as_i64().unwrap());

    let ts: Value = client.get(format!("{}/api/tax/summary?period=2026-12", base)).send().await.unwrap().json().await.unwrap();
    let ts_sum: i64 = ts["tax_components"].as_array().unwrap().iter().map(|c| c["cents"].as_i64().unwrap()).sum();
    assert_eq!(ts_sum, 1313);
    assert_eq!(ts["tax_due_cents"], 1313);
    assert_eq!(ts["components_sum_cents"], 1313);
    assert_eq!(ts["tax_due_consistent"], true);
    let vat_notes: String = ts["vat"]["notes"].as_array().unwrap().iter().filter_map(|n| n.as_str()).collect::<Vec<_>>().join("\n");
    assert!(vat_notes.contains("零申报"), "{}", vat_notes);

    for period in ["2026-11", "2026-12"] {
        let o: Value = client.get(format!("{}/api/obligations?period={}", base, period)).send().await.unwrap().json().await.unwrap();
        assert_eq!(o["period"], period);
        assert_eq!(o["today"].as_str().unwrap(), today);
        assert_eq!(o["overdue_count"].as_i64().unwrap(), expected_overdue);
        assert_eq!(o["overdue"].as_array().unwrap().len() as i64, expected_overdue);
        let list = o["obligations"].as_array().unwrap();
        assert_eq!(&list[..expected_overdue as usize], o["overdue"].as_array().unwrap().as_slice(), "{} 的 obligations 前段应与 overdue 字段一致", period);
        for id in OCT_OVERDUE {
            let item = list.iter().find(|x| x["id"] == id).unwrap_or_else(|| panic!("{} 缺 {}", period, id));
            assert_eq!(item["is_overdue"], true);
            let days = item["overdue_days"].as_i64().unwrap();
            assert_eq!(days, days_between(item["due_at"].as_str().unwrap(), &today));
            assert!(days > 0);
        }
    }

    let c: Value = client.get(format!("{}/api/close/checklist?period=2026-12", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(c["can_close"], false);
    let items = c["items"].as_array().unwrap();
    let bank = items.iter().find(|i| i["code"] == "bank").unwrap();
    assert_eq!(bank["state"], "na");
    assert!(bank["ok"].is_null());
    let vouchers = items.iter().find(|i| i["code"] == "vouchers").unwrap();
    assert_eq!(vouchers["state"], "fail");
    assert!(!c["blockers"].as_array().unwrap().is_empty());
    assert_eq!(c["blockers"].as_array().unwrap().len(), items.iter().filter(|i| i["state"] == "fail").count());

    let r = client.post(format!("{}/api/close", base)).json(&serde_json::json!({"period": "2026-12"})).send().await.unwrap();
    assert_eq!(r.status(), reqwest::StatusCode::BAD_REQUEST);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["code"], "close_blocked");
    let err = body["error"].as_str().unwrap();
    assert!(err.contains("未完成"), "{}", err);
    assert!(err.contains("不能结账"), "{}", err);
    let blockers = body["blockers"].as_array().unwrap();
    assert!(!blockers.is_empty());
    assert!(blockers.iter().all(|b| b["state"] == "fail"));
    assert!(blockers.iter().any(|b| b["code"] == "vouchers"));
    let after: Value = client.get(format!("{}/api/close/checklist?period=2026-12", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(after["status"], "open", "被拦截后期间必须仍为 open");

    // 通过 checklist 的期间（2026-11 有凭证、无 fail 项；bank=na 不阻塞）才调用 ledger::close_period。
    let c11: Value = client.get(format!("{}/api/close/checklist?period=2026-11", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(c11["can_close"], true, "{}", c11);
    assert!(c11["blockers"].as_array().unwrap().is_empty());
    let r11 = client.post(format!("{}/api/close", base)).json(&serde_json::json!({"period": "2026-11"})).send().await.unwrap();
    assert_eq!(r11.status(), reqwest::StatusCode::OK);
    let closed: Value = r11.json().await.unwrap();
    assert_eq!(closed["status"], "closed");
    let c11_after: Value = client.get(format!("{}/api/close/checklist?period=2026-11", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(c11_after["status"], "closed");
    assert_eq!(c11_after["can_close"], false);
    // 已结账期间重复结账仍沿用 ledger 的 already_closed（409）语义。
    let again = client.post(format!("{}/api/close", base)).json(&serde_json::json!({"period": "2026-11"})).send().await.unwrap();
    assert_eq!(again.status(), reqwest::StatusCode::CONFLICT);
    let again_body: Value = again.json().await.unwrap();
    assert_eq!(again_body["code"], "already_closed");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dashboard_historical_period_truncates_data_through() {
    let conn = seeded();
    let d06 = service::dashboard(&conn, "2026-06").unwrap();
    let dt = d06["data_through"].as_str().unwrap_or("");
    assert!(dt.is_empty() || dt <= "2026-06-30", "data_through 应 <= 2026-06-30，实际 {}", dt);
    assert_eq!(d06["latest_voucher_date"], "2026-11-30");

    let d12 = service::dashboard(&conn, "2026-12").unwrap();
    assert_eq!(d12["data_through"], "2026-11-30");
    assert_eq!(d12["latest_voucher_date"], "2026-11-30");
}

#[test]
fn tax_summary_exposes_basis_period_and_split_totals() {
    let conn = seeded();
    let ts = service::tax_summary(&conn, "2026-12", None, None).unwrap();
    assert_eq!(ts["quarterly_vat_cents"], ts["vat"]["total_tax_cents"]);
    assert_eq!(
        ts["non_quarterly_cents"].as_i64().unwrap(),
        ts["cit"]["tax_cents"].as_i64().unwrap() + ts["stamp"]["total_cents"].as_i64().unwrap()
    );
    assert_eq!(
        ts["tax_due_cents"].as_i64().unwrap(),
        ts["quarterly_vat_cents"].as_i64().unwrap() + ts["non_quarterly_cents"].as_i64().unwrap()
    );
    for c in ts["tax_components"].as_array().unwrap() {
        assert!(c["basis_period"].is_string(), "缺 basis_period: {}", c);
        assert!(c["basis_label"].is_string(), "缺 basis_label: {}", c);
    }
    let notes = ts["notes"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("\n");
    assert!(notes.contains("时间口径"), "{}", notes);
}

#[test]
fn bank_check_is_scoped_to_period() {
    let conn = seeded();
    // 在 2026-11 插入一笔未匹配流水，不应阻塞 2026-12 的银行检查项（2026-12 无流水仍为 na）。
    conn.execute(
        "INSERT INTO bank_transactions (id, account_id, txn_date, direction, amount_cents, counterparty, memo, imported_at, match_status, match_note) VALUES ('bt_test_nov', '1002.01', '2026-11-15', 'out', 10000, '测试', '未匹配', '2026-11-15T00:00:00Z', 'unmatched', '')",
        [],
    ).unwrap();
    let c11 = service::checklist(&conn, "2026-11").unwrap();
    let b11 = c11["items"].as_array().unwrap().iter().find(|i| i["code"] == "bank").unwrap();
    assert_eq!(b11["state"], "fail");
    assert_eq!(c11["can_close"], false);

    let c12 = service::checklist(&conn, "2026-12").unwrap();
    let b12 = c12["items"].as_array().unwrap().iter().find(|i| i["code"] == "bank").unwrap();
    assert_eq!(b12["state"], "na", "其他月份的未匹配流水不应阻塞 2026-12");
}

#[test]
fn next_obligation_skips_skipped_status() {
    let conn = seeded();
    let before = service::dashboard(&conn, "2026-12").unwrap();
    let first_id = before["next_obligation"]["id"].as_str().unwrap().to_string();
    conn.execute("UPDATE tax_obligations SET status = 'skipped' WHERE id = ?1", rusqlite::params![first_id]).unwrap();
    let after = service::dashboard(&conn, "2026-12").unwrap();
    assert_ne!(after["next_obligation"]["id"].as_str().unwrap_or(""), first_id);
}

#[tokio::test]
async fn http_close_zero_activity_and_obligation_note_required() {
    let (base, dir) = spawn_app().await;
    let client = reqwest::Client::new();

    // 1) 标记完成无备注必须被后端拦截（400 note_required）
    let bad_ob = client.post(format!("{}/api/obligations/books:2026-10", base))
        .json(&serde_json::json!({"status": "done", "note": "   "}))
        .send().await.unwrap();
    assert_eq!(bad_ob.status(), reqwest::StatusCode::BAD_REQUEST);
    let bad_ob_body: Value = bad_ob.json().await.unwrap();
    assert_eq!(bad_ob_body["code"], "note_required");

    let ok_ob = client.post(format!("{}/api/obligations/books:2026-10", base))
        .json(&serde_json::json!({"status": "done", "note": "未见回执，待核验"}))
        .send().await.unwrap();
    assert_eq!(ok_ob.status(), reqwest::StatusCode::OK);

    // 2) 非法期间格式被拦截
    let bad_per = client.post(format!("{}/api/close", base))
        .json(&serde_json::json!({"period": "202612"}))
        .send().await.unwrap();
    assert_eq!(bad_per.status(), reqwest::StatusCode::BAD_REQUEST);
    let bad_per_body: Value = bad_per.json().await.unwrap();
    assert_eq!(bad_per_body["code"], "invalid_arguments");

    // 3) 默认结账 2026-12 被拦；因仍有待确认提案与未入账发票，即使 confirm_zero_activity=true 也必须被拦
    let blocked = client.post(format!("{}/api/close", base))
        .json(&serde_json::json!({"period": "2026-12"}))
        .send().await.unwrap();
    assert_eq!(blocked.status(), reqwest::StatusCode::BAD_REQUEST);

    let zero_blocked = client.post(format!("{}/api/close", base))
        .json(&serde_json::json!({"period": "2026-12", "confirm_zero_activity": true}))
        .send().await.unwrap();
    assert_eq!(zero_blocked.status(), reqwest::StatusCode::BAD_REQUEST);

    // 4) 清掉 2026-12 的待确认提案与未入账发票后（仅剩 vouchers fail）：默认仍被拦，显式 confirm_zero_activity=true 放行
    {
        let db_conn = rusqlite::Connection::open(dir.join("test.db")).unwrap();
        db_conn.execute("UPDATE proposals SET status = 'rejected' WHERE status IN ('needs_info','ready','risky')", []).unwrap();
        db_conn.execute("UPDATE invoices SET status = 'ignored' WHERE status NOT IN ('posted','ignored')", []).unwrap();
    }
    let empty_blocked = client.post(format!("{}/api/close", base))
        .json(&serde_json::json!({"period": "2026-12"}))
        .send().await.unwrap();
    assert_eq!(empty_blocked.status(), reqwest::StatusCode::BAD_REQUEST);

    let zero_ok = client.post(format!("{}/api/close", base))
        .json(&serde_json::json!({"period": "2026-12", "confirm_zero_activity": true}))
        .send().await.unwrap();
    let zero_status = zero_ok.status();
    let zero_body: Value = zero_ok.json().await.unwrap();
    assert_eq!(zero_status, reqwest::StatusCode::OK, "body={}", zero_body);
    assert_eq!(zero_body["status"], "closed");
    assert_eq!(zero_body["zero_activity"], true);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn http_invalid_period_returns_400_and_never_poisons_db() {
    let (base, dir) = spawn_app().await;
    let client = reqwest::Client::new();

    for path in [
        "/api/dashboard?period=2026-13",
        "/api/obligations?period=%E4%B8%AD%E6%96%87",
        "/api/statements?period=2026-00",
    ] {
        let resp = client.get(format!("{}{}", base, path)).send().await.unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST, "path={}", path);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "invalid_arguments", "path={}, body={}", path, body);
    }

    for bad_period in ["2026-99", "中a-bc"] {
        let resp = client.post(format!("{}/api/close", base))
            .json(&serde_json::json!({"period": bad_period}))
            .send().await.unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST, "period={}", bad_period);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "invalid_arguments", "period={}, body={}", bad_period, body);
    }

    // 所有非法请求之后，DB 锁不得毒化，/api/health 仍返回 200
    let health = client.get(format!("{}/api/health", base)).send().await.unwrap();
    assert_eq!(health.status(), reqwest::StatusCode::OK);

    let _ = std::fs::remove_dir_all(&dir);
}

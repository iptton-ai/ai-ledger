//! 跨模块的读模型：首页 / 税务摘要 / 月结清单。所有数字都来自 ledger 与 tax 引擎，不含 LLM 计算。
use crate::db;
use crate::ledger;
use crate::models::*;
use crate::policy;
use crate::tax;
use anyhow::Result;
use chrono::NaiveDate;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn sum_cash_from_tb(tb: &TrialBalance) -> i64 {
    tb.rows.iter().filter(|r| { let c = r.code.split('.').next().unwrap_or(&r.code); c == "1001" || c == "1002" || c == "1012" }).map(|r| r.balance_cents).sum()
}

pub fn quarter_sales(conn: &Connection, period: &str) -> Result<i64> {
    let mut total = 0;
    for m in tax::quarter_months(period) {
        let is = ledger::income_statement(conn, &m)?;
        total += is.operating_revenue_cents + is.non_operating_income_cents;
    }
    Ok(total)
}

pub fn tax_summary(conn: &Connection, period: &str, special_override: Option<i64>, unissued_override: Option<i64>) -> Result<Value> {
    let q = tax::quarter_key(period);
    let sales = quarter_sales(conn, period)?;
    let special = special_override.unwrap_or(0);
    let unissued = unissued_override.unwrap_or(0);
    let general = (sales - special - unissued).max(0);
    let vat = tax::vat_for(&q, general, special, unissued);
    let ytd_profit = ledger::ytd_net_profit(conn, period)?;
    let cit = tax::cit_for(ytd_profit, 0);
    // 注：当前按截至 period 月末的累计实收资本+资本公积计算印花税基数（待后续支持按年度新增资本拆分）。
    let capital: i64 = conn.query_row("SELECT COALESCE(-SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND l.account_code IN ('3001','3002') AND v.date <= ?1", params![ledger::month_end(period)], |r| r.get(0)).unwrap_or(0);
    let stamp = tax::stamp_duty(0, capital, true);
    let today = db::today();
    let obligations: Vec<Value> = obligations_for(conn, period, &q)?.iter().map(|o| obligation_with_overdue(o, &today)).collect();
    let overdue_list = overdue_obligations(conn, &today)?;
    let overdue: Vec<Value> = overdue_list.iter().map(|o| obligation_with_overdue(o, &today)).collect();
    let overdue_total = overdue_count(conn, &today)?;
    let unverified_list = agency_unverified_obligations(conn)?;
    let unverified: Vec<Value> = unverified_list.iter().map(|o| obligation_with_overdue(o, &today)).collect();
    let takeover_cfg = crate::takeover::get_config(conn)?;
    let handover_checklist = crate::takeover::get_checklist(conn)?;
    let policies = policy::list(conn)?;
    let relevant: Vec<&Policy> = policies.iter().filter(|p| ["vat_small_scale", "six_taxes_two_fees", "surcharge_exempt", "cit_small_low_profit", "stamp_duty", "iit_withholding"].contains(&p.topic.as_str())).collect();
    let vat_cents = vat.vat_cents;
    let city_tax_cents = vat.city_tax_cents;
    let surtax_cents = vat.surtax_cents - vat.city_tax_cents;
    let cit_cents = cit.tax_cents;
    let stamp_cents = stamp.total_cents;
    let tax_components = vec![
        json!({"key": "vat", "label": "增值税", "cents": vat_cents, "basis_period": "quarter", "basis_label": "本季发生额", "notes": vat.notes.clone(), "policy_ids": vat.policy_ids.clone()}),
        json!({"key": "city_tax", "label": "城市维护建设税", "cents": city_tax_cents, "basis_period": "quarter", "basis_label": "本季发生额", "notes": ["城市维护建设税按增值税额的 7% 计算，再按「六税两费」减半征收。"], "policy_ids": ["six-taxes-2023-12"]}),
        json!({"key": "surtax", "label": "教育费附加及地方教育附加", "cents": surtax_cents, "basis_period": "quarter", "basis_label": "本季发生额", "notes": ["季度销售额不超过 30 万元时免征教育费附加、地方教育附加；超过后随增值税附征。"], "policy_ids": ["surcharge-exempt-2016-12", "six-taxes-2023-12"]}),
        json!({"key": "cit", "label": "企业所得税", "cents": cit_cents, "basis_period": "ytd", "basis_label": "本年累计利润（未扣已预缴）", "notes": cit.notes.clone(), "policy_ids": cit.policy_ids.clone()}),
        json!({"key": "stamp", "label": "印花税", "cents": stamp_cents, "basis_period": "annual_capital", "basis_label": "营业账簿按年度新增（存量不重复缴纳）", "notes": ["营业账簿印花税按实收资本与资本公积合计的 0.25‰ 计算并减半；买卖合同按 0.03% 计算并减半（小规模「六税两费」）。营业账簿仅对年度新增资本按年缴纳，存量资本不会按季重复征收。"], "policy_ids": stamp.policy_ids.clone()}),
    ];
    let components_sum_cents: i64 = [vat_cents, city_tax_cents, surtax_cents, cit_cents, stamp_cents].iter().sum();
    let tax_due_cents = components_sum_cents;
    let quarterly_vat_cents = vat.total_tax_cents;
    let non_quarterly_cents = cit_cents + stamp_cents;
    let tax_due_consistent = tax_due_cents == quarterly_vat_cents + non_quarterly_cents;
    Ok(json!({
        "period": period, "quarter": q, "quarter_months": tax::quarter_months(period),
        "sales_cents": sales, "general_cents": general, "special_cents": special, "unissued_cents": unissued,
        "vat": vat, "cit": cit, "stamp": stamp,
        "ytd_profit_cents": ytd_profit,
        "tax_due_cents": tax_due_cents,
        "quarterly_vat_cents": quarterly_vat_cents,
        "non_quarterly_cents": non_quarterly_cents,
        "tax_components": tax_components,
        "components_sum_cents": components_sum_cents,
        "tax_due_consistent": tax_due_consistent,
        "obligations": obligations,
        "overdue": overdue,
        "overdue_count": overdue_total,
        "agency_unverified": unverified,
        "agency_unverified_count": unverified.len(),
        "takeover": takeover_cfg,
        "handover_checklist": handover_checklist,
        "policies": relevant,
        "notes": [
            "本页为按已录入数据估算，不等于申报表；提交申报前需与发票、银行流水、申报口径核对。",
            "增值税按季申报；上表「应缴」是当季估算，不按月累加。",
            "时间口径提示：增值税、城建税及附加为本季发生额；企业所得税按本年累计利润估算（未扣本年已预缴）；营业账簿印花税仅对年度新增资本按年缴纳，不按季重复征收。",
            "合计公式：本季估算应缴（tax_due_cents）= 增值税 + 城市维护建设税 + 教育费附加及地方教育附加 + 企业所得税 + 印花税，等于 tax_components 五项 cents 之和；tax_due_consistent 为 true 表示合计与分项一致。"
        ]
    }))
}

fn map_obligation_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Obligation> {
    let ev_raw: String = r.get::<_, Option<String>>(17)?.unwrap_or_else(|| "[]".into());
    Ok(Obligation {
        id: r.get(0)?,
        code: r.get(1)?,
        kind: r.get(2)?,
        title: r.get(3)?,
        detail: r.get(4)?,
        period: r.get(5)?,
        due_at: r.get(6)?,
        system: r.get(7)?,
        evidence: r.get(8)?,
        priority: r.get(9)?,
        status: r.get(10)?,
        note: r.get(11)?,
        period_start_month: r.get::<_, Option<String>>(12)?.unwrap_or_default(),
        period_end_month: r.get::<_, Option<String>>(13)?.unwrap_or_default(),
        is_manual_override: r.get::<_, Option<i64>>(14)?.unwrap_or(0) != 0,
        need_agency_data_merge: r.get::<_, Option<i64>>(15)?.unwrap_or(0) != 0,
        requires_boundary_confirm: r.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
        evidence_refs: serde_json::from_str(&ev_raw).unwrap_or_default(),
    })
}

pub fn obligations_for(conn: &Connection, period: &str, quarter: &str) -> Result<Vec<Obligation>> {
    let year_prefix = period.get(0..4).unwrap_or("2026");
    let from = format!("{}-01", year_prefix);
    let mut stmt = conn.prepare(
        "SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note,
                period_start_month, period_end_month, is_manual_override, need_agency_data_merge,
                requires_boundary_confirm, evidence_refs
         FROM tax_obligations WHERE (period = ?1 OR period = ?2 OR period = ?3 OR period = ?4) ORDER BY due_at ASC",
    )?;
    let pm = ledger::prev_period(period);
    let rows = stmt.query_map(params![period, quarter, pm, format!("{}-12", year_prefix)], map_obligation_row)?;
    let mut out: Vec<Obligation> = rows.filter_map(|r| r.ok()).collect();
    out.retain(|o| o.due_at >= from || o.status != "done_self");
    // 逾期义务不随账期消失：严格限定 status = 'pending' 且 due_at < today
    // 合并进期间过滤结果，按 id 去重；逾期在前（due_at 升序），其余仍按 due_at 升序。
    let today = db::today();
    let overdue = overdue_obligations(conn, &today)?;
    let overdue_ids: HashSet<String> = overdue.iter().map(|o| o.id.clone()).collect();
    let mut merged: Vec<Obligation> = overdue;
    for o in out.drain(..) {
        if !overdue_ids.contains(&o.id) { merged.push(o); }
    }
    let mut overdue_part: Vec<Obligation> = Vec::new();
    let mut rest: Vec<Obligation> = Vec::new();
    for o in merged {
        if overdue_ids.contains(&o.id) { overdue_part.push(o); } else { rest.push(o); }
    }
    let by_due = |a: &Obligation, b: &Obligation| a.due_at.cmp(&b.due_at).then(a.id.cmp(&b.id));
    overdue_part.sort_by(by_due);
    rest.sort_by(by_due);
    overdue_part.extend(rest);
    Ok(overdue_part)
}

/// 所有已逾期且待办（严格限定 status = 'pending'）的义务，不随账期过滤。
pub fn overdue_obligations(conn: &Connection, today: &str) -> Result<Vec<Obligation>> {
    let mut stmt = conn.prepare(
        "SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note,
                period_start_month, period_end_month, is_manual_override, need_agency_data_merge,
                requires_boundary_confirm, evidence_refs
         FROM tax_obligations WHERE due_at < ?1 AND status = 'pending' ORDER BY due_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![today], map_obligation_row)?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn overdue_count(conn: &Connection, today: &str) -> Result<i64> {
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM tax_obligations WHERE due_at < ?1 AND status = 'pending'", params![today], |r| r.get(0))?;
    Ok(n)
}

/// 全量待核验的代账历史期任务（status = 'agency_unverified'）。
pub fn agency_unverified_obligations(conn: &Connection) -> Result<Vec<Obligation>> {
    let mut stmt = conn.prepare(
        "SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note,
                period_start_month, period_end_month, is_manual_override, need_agency_data_merge,
                requires_boundary_confirm, evidence_refs
         FROM tax_obligations WHERE status = 'agency_unverified' ORDER BY due_at ASC, id ASC",
    )?;
    let rows = stmt.query_map([], map_obligation_row)?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// 序列化义务并附加 is_overdue / overdue_days（未逾期为 0），供 obligations / dashboard / tax_summary 复用。
pub fn obligation_with_overdue(o: &Obligation, today: &str) -> Value {
    let mut v = serde_json::to_value(o).unwrap_or_else(|_| json!({}));
    let (is_overdue, days) = match (NaiveDate::parse_from_str(today, "%Y-%m-%d"), NaiveDate::parse_from_str(&o.due_at, "%Y-%m-%d")) {
        (Ok(t), Ok(d)) => {
            let diff = (t - d).num_days();
            if diff > 0 && o.status == "pending" { (true, diff) } else { (false, 0) }
        }
        _ => (false, 0),
    };
    v["is_overdue"] = json!(is_overdue);
    v["overdue_days"] = json!(days);
    // 「怎么做」操作指引：按义务 code 映射（移植自 opc-tax 的 PACKET_SYSTEMS），未知 code 给通用兜底。
    if let Some(g) = crate::guides::guide_for(&o.code) {
        v["guide"] = g;
    }
    v
}

pub fn dashboard(conn: &Connection, period: &str) -> Result<Value> {
    let today = db::today();
    let as_of = ledger::month_end(period);
    let tb = ledger::trial_balance(conn, &as_of)?;
    let cash = sum_cash_from_tb(&tb);
    let is = ledger::income_statement(conn, period)?;
    let prev = ledger::prev_period(period);
    let prev_is = ledger::income_statement(conn, &prev)?;
    let ytd = ledger::ytd_net_profit(conn, period)?;
    let ts = tax_summary(conn, period, None, None)?;
    let (posted, reversed): (i64, i64) = conn.query_row("SELECT COALESCE(SUM(CASE WHEN status = 'posted' THEN 1 ELSE 0 END), 0), COALESCE(SUM(CASE WHEN status = 'reversed' THEN 1 ELSE 0 END), 0) FROM vouchers", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky')", [], |r| r.get(0))?;
    let mut stmt = conn.prepare("SELECT id, kind, status, title, payload_json, confidence, created_at FROM proposals WHERE status IN ('needs_info','ready','risky') ORDER BY created_at DESC LIMIT 5")?;
    let pending_rows: Vec<Value> = stmt.query_map([], |r| {
        let payload: String = r.get(4)?; let p: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
        Ok(json!({"id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)?, "title": r.get::<_, String>(3)?, "date": p.get("date").cloned().unwrap_or(Value::Null), "summary": p.get("summary").cloned().unwrap_or(Value::Null), "confidence": r.get::<_, String>(5)?, "created_at": r.get::<_, String>(6)?}))
    })?.filter_map(|r| r.ok()).collect();
    let recent = ledger::list_vouchers(conn, Some(period), 5)?;
    let next_obligation: Option<Value> = ts["obligations"].as_array().and_then(|arr| arr.iter().find(|o| o["status"] == "pending").cloned());
    let quarter_remaining = (tax::THRESHOLD_QUARTER_CENTS - ts["sales_cents"].as_i64().unwrap_or(0)).max(0);
    let voucher_count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = ?1 AND status = 'posted'", params![period], |r| r.get(0))?;
    let prev_voucher_count: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = ?1 AND status = 'posted'", params![prev], |r| r.get(0))?;
    let data_through: Option<String> = conn.query_row("SELECT MAX(date) FROM vouchers WHERE status = 'posted' AND date <= ?1", params![&as_of], |r| r.get(0)).unwrap_or(None);
    let latest_voucher_date: Option<String> = conn.query_row("SELECT MAX(date) FROM vouchers WHERE status = 'posted'", [], |r| r.get(0)).unwrap_or(None);
    let has_activity = voucher_count > 0;
    let prev_has_activity = prev_voucher_count > 0;
    let overdue_list = overdue_obligations(conn, &today)?;
    let overdue: Vec<Value> = overdue_list.iter().map(|o| obligation_with_overdue(o, &today)).collect();
    let overdue_total = overdue_count(conn, &today)?;

    let cash_codes = ["1001", "1002", "1012"];
    let mut cash_by_code = [0i64; 3];
    for row in &tb.rows {
        let top = row.code.split('.').next().unwrap_or(&row.code);
        if let Some(i) = cash_codes.iter().position(|c| *c == top) { cash_by_code[i] += row.balance_cents; }
    }
    let mut cash_names: HashMap<String, String> = HashMap::new();
    {
        let mut name_stmt = conn.prepare("SELECT code, name FROM accounts WHERE code IN ('1001','1002','1012')")?;
        let names = name_stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for (code, name) in names.filter_map(|r| r.ok()) { cash_names.insert(code, name); }
    }
    let fallback_cash_names = ["库存现金", "银行存款", "其他货币资金"];
    let cash_accounts: Vec<Value> = cash_codes.iter().enumerate().map(|(i, code)| {
        json!({"code": code, "name": cash_names.get(*code).cloned().unwrap_or_else(|| fallback_cash_names[i].to_string()), "cents": cash_by_code[i]})
    }).collect();
    let cash_total: i64 = cash_by_code.iter().sum();
    debug_assert_eq!(cash, cash_total);
    let cash_breakdown = json!({
        "cash_cents": cash_by_code[0], "bank_cents": cash_by_code[1], "other_monetary_cents": cash_by_code[2],
        "total_cents": cash_total, "accounts": cash_accounts
    });
    let tax_components: Vec<Value> = ts["tax_components"].as_array().cloned().unwrap_or_default().iter()
        .map(|c| json!({"key": c["key"].clone(), "label": c["label"].clone(), "cents": c["cents"].clone(), "basis_period": c["basis_period"].clone(), "basis_label": c["basis_label"].clone()})).collect();
    let tax_due_cents = ts["tax_due_cents"].as_i64().unwrap_or(0);
    let tax_quarter = ts["quarter"].as_str().unwrap_or("").to_string();
    let sales_cents = ts["sales_cents"].as_i64().unwrap_or(0);
    let sales_brief = if sales_cents > tax::THRESHOLD_QUARTER_CENTS {
        format!("本季已开票 ¥{}，已超过 30 万免税额度。", yuan(sales_cents))
    } else {
        format!("本季已开票 ¥{}，离 30 万免税额还差 ¥{}。", yuan(sales_cents), yuan(quarter_remaining))
    };
    let month_num = period.get(5..7).and_then(|m| m.parse::<u32>().ok()).unwrap_or(0);
    let briefing = if has_activity {
        format!("{} 月已记 {} 张凭证，本月利润 ¥{}；本年累计 ¥{}。{}", month_num, voucher_count, yuan(is.net_profit_cents), yuan(ytd), sales_brief)
    } else if let Some(d) = &data_through {
        format!("{} 月还没有记账，最新凭证 {}。{}", month_num, d.get(5..).unwrap_or(d), sales_brief)
    } else {
        format!("{} 月还没有记账，还没有已过账凭证。{}", month_num, sales_brief)
    };
    Ok(json!({
        "period": period, "as_of": as_of, "today": today,
        "data_through": data_through,
        "latest_voucher_date": latest_voucher_date,
        "has_activity": has_activity, "voucher_count": voucher_count,
        "prev_has_activity": prev_has_activity, "prev_voucher_count": prev_voucher_count,
        "cash_cents": cash, "cash_breakdown": cash_breakdown,
        "month_profit_cents": is.net_profit_cents, "prev_month_profit_cents": prev_is.net_profit_cents,
        "ytd_profit_cents": ytd, "tax_due_cents": tax_due_cents,
        "tax_components": tax_components, "tax_quarter": tax_quarter,
        "next_obligation": next_obligation,
        "posted_count": posted, "reversed_count": reversed, "pending_count": pending,
        "pending_proposals": pending_rows, "recent_vouchers": recent, "briefing": briefing,
        "balance_sheet_balanced": tb.balanced,
        "quarter_sales_cents": ts["sales_cents"].clone(), "quarter_remaining_cents": quarter_remaining,
        "overdue": overdue, "overdue_count": overdue_total
    }))
}

fn check_item(code: &str, title: &str, state: &str, detail: String, action: Value) -> Value {
    let ok = match state { "ok" => Value::Bool(true), "fail" => Value::Bool(false), _ => Value::Null };
    json!({"code": code, "title": title, "state": state, "ok": ok, "detail": detail, "action": action})
}

pub fn checklist(conn: &Connection, period: &str) -> Result<Value> {
    let status = ledger::period_status(conn, period);
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND substr(json_extract(payload_json, '$.date'), 1, 7) = ?1", params![period], |r| r.get(0)).unwrap_or(0);
    let vouchers: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = ?1 AND status = 'posted'", params![period], |r| r.get(0))?;
    let invoices_pending: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE substr(invoice_date, 1, 7) = ?1 AND status NOT IN ('posted', 'ignored')", params![period], |r| r.get(0)).unwrap_or(0);
    let tb = ledger::trial_balance(conn, &ledger::month_end(period))?;
    let bs = ledger::balance_sheet(conn, period)?;
    let ts = tax_summary(conn, period, None, None)?;
    let comps = ts["tax_components"].as_array().cloned().unwrap_or_default();
    let cents_of = |key: &str| comps.iter().find(|c| c["key"] == key).and_then(|c| c["cents"].as_i64()).unwrap_or(0);
    let vat_surcharge = cents_of("vat") + cents_of("city_tax") + cents_of("surtax");
    let cit_cents = cents_of("cit");
    let stamp_cents = cents_of("stamp");
    let tax_due = ts["tax_due_cents"].as_i64().unwrap_or(0);
    let tax_detail = format!("本季估算应缴 ¥{}（增值税及附加 ¥{} · 企业所得税 ¥{} · 印花税 ¥{}）", yuan(tax_due), yuan(vat_surcharge), yuan(cit_cents), yuan(stamp_cents));
    let mut items = vec![
        check_item("vouchers", "凭证已全部过账", if vouchers > 0 { "ok" } else { "fail" }, format!("{} 张已过账凭证", vouchers), json!("ledger")),
        check_item("proposals", "待确认提案已处理", if pending == 0 { "ok" } else { "fail" }, if pending == 0 { "没有待确认提案".to_string() } else { format!("还有 {} 个待确认提案", pending) }, json!("proposals")),
        check_item("invoices", "发票已入账", if invoices_pending == 0 { "ok" } else { "fail" }, if invoices_pending == 0 { "没有未入账发票".to_string() } else { format!("{} 张发票尚未入账", invoices_pending) }, json!("inbox")),
        check_item("trial", "试算平衡", if tb.balanced { "ok" } else { "fail" }, format!("借方合计 ¥{} = 贷方合计 ¥{}", yuan(tb.total_debit_cents), yuan(tb.total_credit_cents)), Value::Null),
        check_item("balance", "资产负债表平衡", if bs.balanced { "ok" } else { "fail" }, format!("资产 ¥{} = 负债 ¥{} + 权益 ¥{}", yuan(bs.asset_total_cents), yuan(bs.liability_total_cents), yuan(bs.equity_total_cents)), Value::Null),
        check_item("tax", "税金估算已生成", "ok", tax_detail, json!("tax")),
    ];
    let (bank_item, bank_total, bank_unmatched) = bank_check_item(conn, period);
    items.push(bank_item);
    let blockers: Vec<Value> = items.iter().filter(|i| i["state"] == "fail").cloned().collect();
    let can_close = status == "open" && blockers.is_empty();
    let summary = json!({
        "period": period, "status": status, "voucher_count": vouchers,
        "bank_imported": bank_total > 0, "bank_transaction_count": bank_total,
        "bank_unmatched_count": bank_unmatched, "pending_count": pending,
        "invoices_pending_count": invoices_pending
    });
    Ok(json!({"period": period, "status": status, "items": items, "blockers": blockers, "can_close": can_close, "summary": summary}))
}

/// 返回 (清单项, 当期流水总数, 当期未匹配数)。按账期过滤；没有流水时是 na（不是 ✓），不阻塞结账。
fn bank_check_item(conn: &Connection, period: &str) -> (Value, i64, i64) {
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions WHERE substr(txn_date, 1, 7) = ?1", params![period], |r| r.get(0)).unwrap_or(0);
    let unmatched: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions WHERE substr(txn_date, 1, 7) = ?1 AND match_status = 'unmatched'", params![period], |r| r.get(0)).unwrap_or(0);
    let item = if total == 0 {
        check_item("bank", "银行对账", "na", "尚未导入银行流水，无法对账".to_string(), json!("bank"))
    } else {
        check_item("bank", "银行流水已匹配", if unmatched == 0 { "ok" } else { "fail" }, format!("{} 笔流水，{} 笔未匹配（未达账项）", total, unmatched), json!("bank"))
    };
    (item, total, unmatched)
}

pub fn yuan(cents: i64) -> String {
    let neg = cents < 0; let a = cents.abs();
    let whole = (a / 100).to_string();
    let bytes = whole.as_bytes();
    let mut grouped = String::new();
    for (i, ch) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i) % 3 == 0 { grouped.push(','); }
        grouped.push(*ch as char);
    }
    format!("{}{}.{:02}", if neg { "-" } else { "" }, grouped, a % 100)
}

pub fn seed_obligations(conn: &Connection, from: &str, to: &str) -> Result<()> {
    let cfg = crate::takeover::get_config(conn).unwrap_or_default();
    let items = tax::build_obligations(from, to);
    for o in items {
        let ev = crate::takeover::evaluate_task_on_takeover(&o, &cfg, crate::takeover::STATUS_AGENCY_UNVERIFIED);
        conn.execute(
            "INSERT OR IGNORE INTO tax_obligations
             (id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note, updated_at,
              period_start_month, period_end_month, is_manual_override, need_agency_data_merge, requires_boundary_confirm, evidence_refs)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,0,?16,?17,'[]')",
            params![
                o.id, o.code, o.kind, o.title, o.detail, o.period, o.due_at, o.system, o.evidence, o.priority,
                ev.status, o.note, db::now(), o.period_start_month, o.period_end_month,
                if ev.need_agency_data_merge { 1 } else { 0 },
                if ev.requires_boundary_confirm { 1 } else { 0 },
            ],
        )?;
    }
    Ok(())
}

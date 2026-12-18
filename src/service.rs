//! 跨模块的读模型：首页 / 税务摘要 / 月结清单。所有数字都来自 ledger 与 tax 引擎，不含 LLM 计算。
use crate::db;
use crate::ledger;
use crate::models::*;
use crate::policy;
use crate::tax;
use anyhow::Result;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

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
    let (year, _) = tax::quarter_of(period);
    let prev_year = year - 1;
    let capital: i64 = conn.query_row("SELECT COALESCE(-SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND l.account_code IN ('3001','3002') AND v.date <= ?1", params![ledger::month_end(period)], |r| r.get(0)).unwrap_or(0);
    let stamp = tax::stamp_duty(0, capital, true);
    let obligations = obligations_for(conn, period, &q)?;
    let policies = policy::list(conn)?;
    let relevant: Vec<&Policy> = policies.iter().filter(|p| ["vat_small_scale", "six_taxes_two_fees", "surcharge_exempt", "cit_small_low_profit", "stamp_duty", "iit_withholding"].contains(&p.topic.as_str())).collect();
    Ok(json!({
        "period": period, "quarter": q, "quarter_months": tax::quarter_months(period),
        "sales_cents": sales, "general_cents": general, "special_cents": special, "unissued_cents": unissued,
        "vat": vat, "cit": cit, "stamp": stamp,
        "ytd_profit_cents": ytd_profit,
        "tax_due_cents": vat.total_tax_cents,
        "obligations": obligations,
        "policies": relevant,
        "notes": [
            "本页为按已录入数据估算，不等于申报表；提交申报前需与发票、银行流水、申报口径核对。",
            "增值税按季申报；上表「应缴」是当季估算，不按月累加。"
        ]
    }))
}

pub fn obligations_for(conn: &Connection, period: &str, quarter: &str) -> Result<Vec<Obligation>> {
    let from = format!("{}-01", &period[0..4]);
    let mut stmt = conn.prepare("SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note FROM tax_obligations WHERE (period = ?1 OR period = ?2 OR period = ?3 OR period = ?4) ORDER BY due_at ASC")?;
    let next = ledger::prev_period("2027-01"); // not used; kept simple
    let _ = next;
    let pm = ledger::prev_period(period);
    let rows = stmt.query_map(params![period, quarter, pm, format!("{}-12", &period[0..4])], |r| Ok(Obligation {
        id: r.get(0)?, code: r.get(1)?, kind: r.get(2)?, title: r.get(3)?, detail: r.get(4)?, period: r.get(5)?,
        due_at: r.get(6)?, system: r.get(7)?, evidence: r.get(8)?, priority: r.get(9)?, status: r.get(10)?, note: r.get(11)?,
    }))?;
    let mut out: Vec<Obligation> = rows.filter_map(|r| r.ok()).collect();
    out.retain(|o| o.due_at >= from || o.status != "done");
    Ok(out)
}

pub fn dashboard(conn: &Connection, period: &str) -> Result<Value> {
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
    let next_obligation: Option<Value> = ts["obligations"].as_array().and_then(|arr| arr.iter().find(|o| o["status"] != "done").cloned());
    let quarter_remaining = (tax::THRESHOLD_QUARTER_CENTS - ts["sales_cents"].as_i64().unwrap_or(0)).max(0);
    let briefing = format!("{} 本月利润 ¥{}；本年累计 ¥{}；本季销售额 ¥{}，距小规模季度免税额度还有 ¥{}。", period, yuan(is.net_profit_cents), yuan(ytd), yuan(ts["sales_cents"].as_i64().unwrap_or(0)), yuan(quarter_remaining));
    Ok(json!({
        "period": period, "as_of": as_of,
        "cash_cents": cash, "month_profit_cents": is.net_profit_cents, "prev_month_profit_cents": prev_is.net_profit_cents,
        "ytd_profit_cents": ytd, "tax_due_cents": ts["tax_due_cents"], "next_obligation": next_obligation,
        "posted_count": posted, "reversed_count": reversed, "pending_count": pending,
        "pending_proposals": pending_rows, "recent_vouchers": recent, "briefing": briefing,
        "balance_sheet_balanced": tb.balanced,
        "quarter_sales_cents": ts["sales_cents"], "quarter_remaining_cents": quarter_remaining
    }))
}

pub fn checklist(conn: &Connection, period: &str) -> Result<Value> {
    let status = ledger::period_status(conn, period);
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND substr(json_extract(payload_json, '$.date'), 1, 7) = ?1", params![period], |r| r.get(0)).unwrap_or(0);
    let vouchers: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE period = ?1 AND status = 'posted'", params![period], |r| r.get(0))?;
    let invoices_pending: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE substr(invoice_date, 1, 7) = ?1 AND status NOT IN ('posted', 'ignored')", params![period], |r| r.get(0)).unwrap_or(0);
    let tb = ledger::trial_balance(conn, &ledger::month_end(period))?;
    let bs = ledger::balance_sheet(conn, period)?;
    let ts = tax_summary(conn, period, None, None)?;
    let items = vec![
        json!({"code": "vouchers", "title": "凭证已全部过账", "ok": vouchers > 0, "detail": format!("{} 张已过账凭证", vouchers), "action": null}),
        json!({"code": "proposals", "title": "待确认提案已处理", "ok": pending == 0, "detail": if pending == 0 { "没有待确认提案".to_string() } else { format!("还有 {} 个待确认提案", pending) }, "action": "proposals"}),
        json!({"code": "invoices", "title": "发票已入账", "ok": invoices_pending == 0, "detail": if invoices_pending == 0 { "没有未入账发票".to_string() } else { format!("{} 张发票尚未入账", invoices_pending) }, "action": "inbox"}),
        json!({"code": "trial", "title": "试算平衡", "ok": tb.balanced, "detail": format!("借方合计 ¥{} = 贷方合计 ¥{}", yuan(tb.total_debit_cents), yuan(tb.total_credit_cents)), "action": null}),
        json!({"code": "balance", "title": "资产负债表平衡", "ok": bs.balanced, "detail": format!("资产 ¥{} = 负债 ¥{} + 权益 ¥{}", yuan(bs.asset_total_cents), yuan(bs.liability_total_cents), yuan(bs.equity_total_cents)), "action": null}),
        json!({"code": "tax", "title": "税金估算已生成", "ok": true, "detail": format!("本季增值税及附加估算 ¥{}；企业所得税（累计）¥{}", yuan(ts["vat"]["total_tax_cents"].as_i64().unwrap_or(0)), yuan(ts["cit"]["tax_cents"].as_i64().unwrap_or(0))), "action": "tax"}),
        bank_check_item(conn),
    ];
    let can_close = status == "open" && pending == 0 && tb.balanced && bs.balanced;
    Ok(json!({"period": period, "status": status, "items": items, "can_close": can_close}))
}

fn bank_check_item(conn: &Connection) -> Value {
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions", [], |r| r.get(0)).unwrap_or(0);
    let unmatched: i64 = conn.query_row("SELECT COUNT(*) FROM bank_transactions WHERE match_status = 'unmatched'", [], |r| r.get(0)).unwrap_or(0);
    if total == 0 {
        json!({"code": "bank", "title": "银行对账", "ok": true, "detail": "尚未导入银行流水；可在「银行」页导入 CSV / JSON / XLSX 后自动匹配", "action": "bank"})
    } else {
        json!({"code": "bank", "title": "银行流水已匹配", "ok": unmatched == 0, "detail": format!("{} 笔流水，{} 笔未匹配（未达账项）", total, unmatched), "action": "bank"})
    }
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
    let items = tax::build_obligations(from, to);
    for o in items {
        conn.execute("INSERT OR IGNORE INTO tax_obligations (id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![o.id, o.code, o.kind, o.title, o.detail, o.period, o.due_at, o.system, o.evidence, o.priority, o.status, o.note, db::now()])?;
    }
    Ok(())
}

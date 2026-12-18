//! 固定资产卡片 / 直线法折旧 / 待摊费用摊销 / 研发支出辅助账。
//! 折旧与摊销通过提案（proposal）确认后过账；确认钩子 after_confirm 回写台账。
use crate::db::{append_event, now};
use crate::ledger;
use crate::models::LineInput;
use crate::proposal::{self, NewProposalInput};
use crate::service;
use crate::tax;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize, Clone, Debug, Default)]
pub struct AssetInput {
    pub name: String,
    #[serde(default)] pub category: Option<String>,
    pub purchase_date: String,
    pub original_cost_cents: i64,
    #[serde(default)] pub salvage_cents: i64,
    pub useful_life_months: i64,
    #[serde(default)] pub note: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct PrepaidInput {
    pub name: String,
    pub total_cents: i64,
    pub start_period: String,
    pub months: i64,
    #[serde(default)] pub expense_account: Option<String>,
    #[serde(default)] pub asset_account: Option<String>,
    #[serde(default)] pub note: Option<String>,
}

fn short(prefix: &str) -> String { format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10]) }

/// 直线法月折旧额：四舍五入到分，最后一个月补差（保证累计 = 原值 − 净残值）。
pub fn monthly_amount(cost_cents: i64, salvage_cents: i64, life_months: i64, idx: i64) -> i64 {
    let base = (cost_cents - salvage_cents).max(0);
    if life_months <= 0 || idx < 0 || idx >= life_months { return 0; }
    if life_months == 1 { return base; }
    let monthly = (base + life_months / 2) / life_months;
    if idx == life_months - 1 { base - monthly * (life_months - 1) } else { monthly }
}

fn asset_json(conn: &Connection, r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = r.get(0)?;
    let purchase_date: String = r.get(3)?;
    let cost: i64 = r.get(4)?; let salvage: i64 = r.get(5)?; let life: i64 = r.get(6)?;
    let acc: i64 = r.get(8)?;
    let status: String = r.get(9)?;
    let _ = conn;
    let first_period = if purchase_date.len() >= 7 { tax::add_months(&purchase_date[..7], 1) } else { String::new() };
    let monthly = monthly_amount(cost, salvage, life, 0);
    Ok(json!({
        "id": id, "name": r.get::<_, String>(1)?, "category": r.get::<_, String>(2)?,
        "purchase_date": purchase_date, "original_cost_cents": cost, "salvage_cents": salvage,
        "useful_life_months": life, "method": r.get::<_, String>(7)?,
        "accumulated_cents": acc, "status": status, "voucher_id": r.get::<_, Option<String>>(10)?,
        "disposal_date": r.get::<_, Option<String>>(11)?, "disposal_amount_cents": r.get::<_, Option<i64>>(12)?,
        "note": r.get::<_, String>(13)?, "created_at": r.get::<_, String>(14)?,
        "first_period": first_period, "monthly_depreciation_cents": monthly,
        "remaining_cents": (cost - salvage - acc).max(0),
        "periods_left": if monthly > 0 { ((cost - salvage - acc + monthly - 1) / monthly).max(0) } else { 0 },
    }))
}

const ASSET_COLS: &str = "id, name, category, purchase_date, original_cost_cents, salvage_cents, useful_life_months, method, accumulated_cents, status, voucher_id, disposal_date, disposal_amount_cents, note, created_at";

pub fn list_assets(conn: &Connection) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(&format!("SELECT {} FROM fixed_assets ORDER BY purchase_date DESC, created_at DESC", ASSET_COLS))?;
    let rows = stmt.query_map([], |r| asset_json(conn, r))?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn get_asset(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let mut stmt = conn.prepare(&format!("SELECT {} FROM fixed_assets WHERE id = ?1", ASSET_COLS))?;
    let mut rows = stmt.query_map(params![id], |r| asset_json(conn, r))?;
    Ok(rows.next().and_then(|r| r.ok()))
}

pub fn add_asset(conn: &mut Connection, input: AssetInput, actor: &str) -> Result<Value> {
    if input.name.trim().is_empty() { bail!("invalid_arguments: 资产名称必填"); }
    if chrono::NaiveDate::parse_from_str(&input.purchase_date, "%Y-%m-%d").is_err() { bail!("invalid_arguments: 购置日期应为 YYYY-MM-DD"); }
    if input.original_cost_cents <= 0 { bail!("invalid_arguments: 原值必须大于 0"); }
    if input.salvage_cents < 0 || input.salvage_cents >= input.original_cost_cents { bail!("invalid_arguments: 净残值应 ≥0 且小于原值"); }
    if input.useful_life_months <= 0 || input.useful_life_months > 600 { bail!("invalid_arguments: 使用月数应在 1–600 之间"); }
    let id = short("fa");
    let category = input.category.unwrap_or_else(|| "电子设备".into());
    conn.execute("INSERT INTO fixed_assets (id, name, category, purchase_date, original_cost_cents, salvage_cents, useful_life_months, method, accumulated_cents, status, note, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,'straight_line',0,'active',?8,?9)",
        params![id, input.name.trim(), category, input.purchase_date, input.original_cost_cents, input.salvage_cents, input.useful_life_months, input.note.unwrap_or_default(), now()])?;
    append_event(conn, actor, "asset.create", "fixed_asset", &id, &json!({"name": input.name, "original_cost_cents": input.original_cost_cents, "life_months": input.useful_life_months}))?;
    get_asset(conn, &id)?.ok_or_else(|| anyhow!("asset_not_found"))
}

/// 折旧计划（逐月）：从购置次月起计提，共 life_months 期；已入账的标记 posted。
pub fn asset_schedule(conn: &Connection, id: &str) -> Result<Value> {
    let a = get_asset(conn, id)?.ok_or_else(|| anyhow!("asset_not_found: 固定资产不存在"))?;
    let cost = a["original_cost_cents"].as_i64().unwrap_or(0);
    let salvage = a["salvage_cents"].as_i64().unwrap_or(0);
    let life = a["useful_life_months"].as_i64().unwrap_or(0);
    let first = a["first_period"].as_str().unwrap_or("").to_string();
    let mut rows = Vec::new();
    let mut accumulated = 0i64;
    for idx in 0..life {
        let period = tax::add_months(&first, idx as i32);
        let amount = monthly_amount(cost, salvage, life, idx);
        let posted: Option<(Option<String>, Option<String>)> = conn.query_row(
            "SELECT voucher_id, proposal_id FROM depreciation_entries WHERE asset_id = ?1 AND period = ?2",
            params![id, period], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
        let is_posted = posted.as_ref().and_then(|p| p.0.clone()).is_some();
        if is_posted { accumulated += amount; }
        rows.push(json!({"period": period, "amount_cents": amount, "posted": is_posted, "voucher_id": posted.as_ref().and_then(|p| p.0.clone()), "proposal_id": posted.as_ref().and_then(|p| p.1.clone())}));
    }
    Ok(json!({"asset": a, "schedule": rows, "total_depreciable_cents": cost - salvage}))
}

/// 为指定期间生成折旧提案（每个资产一份，幂等：已计提或已有待确认提案则跳过）。
pub fn run_depreciation(conn: &mut Connection, period: &str, actor: &str) -> Result<Value> {
    let assets = list_assets(conn)?;
    let mut created: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut total = 0i64;
    for a in assets {
        if a["status"].as_str() != Some("active") { continue; }
        let id = a["id"].as_str().unwrap_or("").to_string();
        let first = a["first_period"].as_str().unwrap_or("").to_string();
        let life = a["useful_life_months"].as_i64().unwrap_or(0);
        let last = if life > 0 { tax::add_months(&first, (life - 1) as i32) } else { first.clone() };
        if period < first.as_str() || period > last.as_str() { continue; }
        let idx: i64 = {
            let mut n = 0i64; let mut p = first.clone();
            while p.as_str() < period && n < 1000 { p = tax::add_months(&p, 1); n += 1; }
            n
        };
        let exists: i64 = conn.query_row("SELECT COUNT(*) FROM depreciation_entries WHERE asset_id = ?1 AND period = ?2", params![id, period], |r| r.get(0)).unwrap_or(0);
        if exists > 0 { continue; }
        let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND json_extract(payload_json,'$.asset_id') = ?1 AND json_extract(payload_json,'$.period') = ?2", params![id, period], |r| r.get(0)).unwrap_or(0);
        if pending > 0 { skipped.push(json!({"asset_id": id, "reason": "已有待确认折旧提案"})); continue; }
        let cost = a["original_cost_cents"].as_i64().unwrap_or(0);
        let salvage = a["salvage_cents"].as_i64().unwrap_or(0);
        let amount = monthly_amount(cost, salvage, life, idx);
        if amount <= 0 { continue; }
        let input = NewProposalInput {
            kind: "depreciation".into(),
            title: format!("计提折旧：{} {}（{}）", a["name"].as_str().unwrap_or(""), period, service::yuan(amount)),
            date: ledger::month_end(period),
            summary: format!("计提 {} 固定资产折旧—{}", period, a["name"].as_str().unwrap_or("")),
            lines: vec![
                LineInput { account: "5602.08".into(), debit_cents: amount, credit_cents: 0, memo: Some(format!("{} 折旧", period)), aux: None },
                LineInput { account: "1602".into(), debit_cents: 0, credit_cents: amount, memo: Some("累计折旧".into()), aux: None },
            ],
            evidence: vec![json!(format!("固定资产卡片 {}：原值 {} 分，净残值 {} 分，使用 {} 个月，直线法月折旧 {} 分（第 {}/{} 期）", a["name"], cost, salvage, life, amount, idx + 1, life))],
            assumptions: vec![], questions: vec![], confidence: "high".into(),
            explanation: format!("固定资产当月增加次月起计提折旧；{} 为第 {}/{} 期，借 管理费用—折旧费，贷 累计折旧。", period, idx + 1, life),
            policy_refs: vec!["small-enterprise-accounting-standard".into()], no_invoice_reason: None, invoice_no: None,
            extra: {
                let mut m = serde_json::Map::new();
                m.insert("asset_id".into(), json!(id));
                m.insert("period".into(), json!(period));
                m.insert("amount_cents".into(), json!(amount));
                m
            },
        };
        match proposal::create(conn, input, actor, None) {
            Ok(p) => { total += amount; created.push(p); }
            Err(e) => skipped.push(json!({"asset_id": id, "reason": e.to_string()})),
        }
    }
    Ok(json!({"period": period, "created": created, "skipped": skipped, "total_cents": total}))
}

pub fn list_prepaid(conn: &Connection) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT id, name, total_cents, start_period, months, expense_account, asset_account, note, created_at FROM prepaid_items ORDER BY start_period DESC")?;
    let rows = stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let total: i64 = r.get(2)?; let months: i64 = r.get(4)?; let start: String = r.get(3)?;
        let posted: i64 = 0;
        let _ = posted;
        Ok(json!({"id": id, "name": r.get::<_, String>(1)?, "total_cents": total, "start_period": start, "months": months,
            "expense_account": r.get::<_, String>(5)?, "asset_account": r.get::<_, String>(6)?, "note": r.get::<_, String>(7)?, "created_at": r.get::<_, String>(8)?,
            "monthly_cents": if months > 0 { (total + months / 2) / months } else { 0 }}))
    })?;
    let mut out: Vec<Value> = rows.filter_map(|r| r.ok()).collect();
    for v in out.iter_mut() {
        let id = v["id"].as_str().unwrap_or("");
        let posted: i64 = conn.query_row("SELECT COALESCE(SUM(amount_cents),0) FROM amortization_entries WHERE item_id = ?1 AND voucher_id IS NOT NULL", params![id], |r| r.get(0)).unwrap_or(0);
        let cnt: i64 = conn.query_row("SELECT COUNT(*) FROM amortization_entries WHERE item_id = ?1 AND voucher_id IS NOT NULL", params![id], |r| r.get(0)).unwrap_or(0);
        v["amortized_cents"] = json!(posted);
        v["remaining_cents"] = json!(v["total_cents"].as_i64().unwrap_or(0) - posted);
        v["posted_months"] = json!(cnt);
    }
    Ok(out)
}

pub fn add_prepaid(conn: &mut Connection, input: PrepaidInput, actor: &str) -> Result<Value> {
    if input.name.trim().is_empty() { bail!("invalid_arguments: 项目名称必填"); }
    if input.total_cents <= 0 { bail!("invalid_arguments: 待摊金额必须大于 0"); }
    if input.months <= 0 || input.months > 600 { bail!("invalid_arguments: 摊销月数应在 1–600 之间"); }
    if input.start_period.len() != 7 || input.start_period.as_bytes().get(4) != Some(&b'-') { bail!("invalid_arguments: 开始期间应为 YYYY-MM"); }
    let id = short("pp");
    let expense = input.expense_account.unwrap_or_else(|| "5602.09".into());
    let asset = input.asset_account.unwrap_or_else(|| "1123".into());
    // 校验科目存在
    let map = ledger::account_map(conn)?;
    for code in [&expense, &asset] { if !map.contains_key(code.as_str()) { bail!("invalid_arguments: 科目不存在 {}", code); } }
    conn.execute("INSERT INTO prepaid_items (id, name, total_cents, start_period, months, expense_account, asset_account, note, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![id, input.name.trim(), input.total_cents, input.start_period, input.months, expense, asset, input.note.unwrap_or_default(), now()])?;
    append_event(conn, actor, "prepaid.create", "prepaid_item", &id, &json!({"name": input.name, "total_cents": input.total_cents, "months": input.months}))?;
    Ok(list_prepaid(conn)?.into_iter().find(|v| v["id"] == id.as_str()).unwrap_or(Value::Null))
}

fn amortization_amount(total: i64, months: i64, idx: i64) -> i64 {
    if months <= 0 || idx < 0 || idx >= months { return 0; }
    if months == 1 { return total; }
    let monthly = (total + months / 2) / months;
    if idx == months - 1 { total - monthly * (months - 1) } else { monthly }
}

pub fn run_amortization(conn: &mut Connection, period: &str, actor: &str) -> Result<Value> {
    let items = list_prepaid(conn)?;
    let mut created = Vec::new(); let mut skipped = Vec::new(); let mut total = 0i64;
    for it in items {
        let id = it["id"].as_str().unwrap_or("").to_string();
        let start = it["start_period"].as_str().unwrap_or("").to_string();
        let months = it["months"].as_i64().unwrap_or(0);
        if period < start.as_str() { continue; }
        let mut idx = 0i64; let mut p = start.clone();
        while p.as_str() < period && idx < 1000 { p = tax::add_months(&p, 1); idx += 1; }
        if idx >= months { continue; }
        let exists: i64 = conn.query_row("SELECT COUNT(*) FROM amortization_entries WHERE item_id = ?1 AND period = ?2", params![id, period], |r| r.get(0)).unwrap_or(0);
        if exists > 0 { continue; }
        let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND json_extract(payload_json,'$.item_id') = ?1 AND json_extract(payload_json,'$.period') = ?2", params![id, period], |r| r.get(0)).unwrap_or(0);
        if pending > 0 { skipped.push(json!({"item_id": id, "reason": "已有待确认摊销提案"})); continue; }
        let total_cents = it["total_cents"].as_i64().unwrap_or(0);
        let amount = amortization_amount(total_cents, months, idx);
        if amount <= 0 { continue; }
        let expense = it["expense_account"].as_str().unwrap_or("5602.09").to_string();
        let asset = it["asset_account"].as_str().unwrap_or("1123").to_string();
        let input = NewProposalInput {
            kind: "amortization".into(),
            title: format!("计提摊销：{} {}（{}）", it["name"].as_str().unwrap_or(""), period, service::yuan(amount)),
            date: ledger::month_end(period),
            summary: format!("摊销 {} —{}", period, it["name"].as_str().unwrap_or("")),
            lines: vec![
                LineInput { account: expense.clone(), debit_cents: amount, credit_cents: 0, memo: Some(format!("{} 摊销", period)), aux: None },
                LineInput { account: asset.clone(), debit_cents: 0, credit_cents: amount, memo: Some("待摊费用摊销".into()), aux: None },
            ],
            evidence: vec![json!(format!("待摊费用台账 {}：总额 {} 分，{} 个月，第 {}/{} 期，本期摊销 {} 分", it["name"], total_cents, months, idx + 1, months, amount))],
            assumptions: vec![], questions: vec![], confidence: "high".into(),
            explanation: format!("待摊费用按受益期平均摊销：借 {}，贷 {}。", expense, asset),
            policy_refs: vec![], no_invoice_reason: None, invoice_no: None,
            extra: {
                let mut m = serde_json::Map::new();
                m.insert("item_id".into(), json!(id));
                m.insert("period".into(), json!(period));
                m.insert("amount_cents".into(), json!(amount));
                m
            },
        };
        match proposal::create(conn, input, actor, None) {
            Ok(p) => { total += amount; created.push(p); }
            Err(e) => skipped.push(json!({"item_id": id, "reason": e.to_string()})),
        }
    }
    Ok(json!({"period": period, "created": created, "skipped": skipped, "total_cents": total}))
}

/// proposal::confirm 过账成功后的回写钩子（折旧 / 摊销）。
pub fn after_confirm(conn: &Connection, proposal_id: &str, kind: &str, payload: &Value, voucher_id: &str, _voucher_no: &str) -> Result<()> {
    match kind {
        "depreciation" => {
            let asset_id = payload["asset_id"].as_str().unwrap_or("");
            let period = payload["period"].as_str().unwrap_or("");
            let amount = payload["amount_cents"].as_i64().unwrap_or(0);
            if asset_id.is_empty() || period.is_empty() || amount <= 0 { return Ok(()); }
            conn.execute("INSERT OR IGNORE INTO depreciation_entries (id, asset_id, period, amount_cents, voucher_id, proposal_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![short("dep"), asset_id, period, amount, voucher_id, proposal_id, now()])?;
            conn.execute("UPDATE fixed_assets SET accumulated_cents = (SELECT COALESCE(SUM(amount_cents),0) FROM depreciation_entries WHERE asset_id = fixed_assets.id AND voucher_id IS NOT NULL), voucher_id = ?1, status = CASE WHEN (SELECT COALESCE(SUM(amount_cents),0) FROM depreciation_entries WHERE asset_id = fixed_assets.id AND voucher_id IS NOT NULL) >= original_cost_cents - salvage_cents THEN 'depreciated' ELSE status END WHERE id = ?2",
                params![voucher_id, asset_id])?;
            append_event(conn, "system", "asset.depreciate", "fixed_asset", asset_id, &json!({"period": period, "amount_cents": amount, "voucher_id": voucher_id}))?;
        }
        "amortization" => {
            let item_id = payload["item_id"].as_str().unwrap_or("");
            let period = payload["period"].as_str().unwrap_or("");
            let amount = payload["amount_cents"].as_i64().unwrap_or(0);
            if item_id.is_empty() || period.is_empty() || amount <= 0 { return Ok(()); }
            conn.execute("INSERT OR IGNORE INTO amortization_entries (id, item_id, period, amount_cents, voucher_id, proposal_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![short("amo"), item_id, period, amount, voucher_id, proposal_id, now()])?;
            append_event(conn, "system", "prepaid.amortize", "prepaid_item", item_id, &json!({"period": period, "amount_cents": amount, "voucher_id": voucher_id}))?;
        }
        _ => {}
    }
    Ok(())
}

/// 研发支出辅助账：归集 4301 研发支出 / 5602.10 管理费用—研发费用 的本期发生额。
pub fn rd_summary(conn: &Connection, period: &str) -> Result<Value> {
    let from = format!("{}-01", period); let to = ledger::month_end(period);
    let mut stmt = conn.prepare("SELECT v.id, v.no, v.date, v.summary, l.account_code, COALESCE(a.name,''), l.debit_cents - l.credit_cents FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id LEFT JOIN accounts a ON a.code = l.account_code WHERE v.status IN ('posted','reversed') AND v.date >= ?1 AND v.date <= ?2 AND (l.account_code = '4301' OR l.account_code LIKE '4301.%' OR l.account_code LIKE '5602.10%') ORDER BY v.date, v.seq")?;
    let rows: Vec<Value> = stmt.query_map(params![from, to], |r| Ok(json!({
        "voucher_id": r.get::<_, String>(0)?, "no": r.get::<_, String>(1)?, "date": r.get::<_, String>(2)?,
        "summary": r.get::<_, String>(3)?, "account": r.get::<_, String>(4)?, "account_name": r.get::<_, String>(5)?,
        "amount_cents": r.get::<_, i64>(6)?,
    })))?.filter_map(|r| r.ok()).collect();
    let total: i64 = rows.iter().map(|r| r["amount_cents"].as_i64().unwrap_or(0)).sum();
    let rd_cost: i64 = rows.iter().filter(|r| r["account"].as_str().unwrap_or("").starts_with("4301")).map(|r| r["amount_cents"].as_i64().unwrap_or(0)).sum();
    Ok(json!({
        "period": period, "total_cents": total, "rd_cost_cents": rd_cost, "expensed_cents": total - rd_cost,
        "entries": rows,
        "note": "研发费用加计扣除按现行政策执行（2023 年起符合条件的企业按 100% 加计扣除，具体以税务口径为准）；本页仅归集辅助账，不自动计算加计扣除额。"
    }))
}

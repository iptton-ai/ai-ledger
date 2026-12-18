//! 预算（budgets）与情景模拟（只测算、不写账）。
use crate::db::{append_event, now};
use crate::ledger;
use crate::service;
use crate::tax;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize, Clone, Debug)]
pub struct BudgetInput {
    pub period: String,
    pub account_code: String,
    pub amount_cents: i64,
    #[serde(default)] pub note: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct ScenarioChange {
    pub account_code: String,
    pub amount_cents: i64,
}

fn account_kind(conn: &Connection, code: &str) -> Result<(String, String)> {
    let map = ledger::account_map(conn)?;
    let top = code.split('.').next().unwrap_or(code);
    match map.get(code) {
        Some(a) => Ok((a.name.clone(), a.kind.clone())),
        None => match map.get(top) {
            Some(a) => Ok((format!("{}（{}）", a.name, code), a.kind.clone())),
            None => bail!("invalid_arguments: 科目不存在 {}", code),
        },
    }
}

fn actual_for(conn: &Connection, period: &str, code: &str, kind: &str) -> i64 {
    let net: i64 = conn.query_row(
        "SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.period = ?1 AND v.source <> 'close' AND (l.account_code = ?2 OR l.account_code LIKE ?3)",
        params![period, code, format!("{}.%", code)], |r| r.get(0)).unwrap_or(0);
    if kind == "revenue" { -net } else { net }
}

pub fn set_budget(conn: &Connection, input: BudgetInput, actor: &str) -> Result<Value> {
    if input.period.len() != 7 { bail!("invalid_arguments: period 应为 YYYY-MM"); }
    if input.amount_cents < 0 { bail!("invalid_arguments: 预算金额不能为负"); }
    let (name, kind) = account_kind(conn, &input.account_code)?;
    if kind != "expense" && kind != "revenue" { bail!("invalid_arguments: 预算只支持损益类科目"); }
    let existing: Option<String> = conn.query_row("SELECT id FROM budgets WHERE period = ?1 AND account_code = ?2", params![input.period, input.account_code], |r| r.get(0)).optional()?;
    match existing {
        Some(id) => { conn.execute("UPDATE budgets SET amount_cents = ?1, note = ?2 WHERE id = ?3", params![input.amount_cents, input.note.clone().unwrap_or_default(), id])?; }
        None => { conn.execute("INSERT INTO budgets (id, period, account_code, amount_cents, note, created_at) VALUES (?1,?2,?3,?4,?5,?6)",
            params![format!("bud_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]), input.period, input.account_code, input.amount_cents, input.note.clone().unwrap_or_default(), now()])?; }
    }
    append_event(conn, actor, "budget.set", "budget", &format!("{}:{}", input.period, input.account_code), &json!({"amount_cents": input.amount_cents}))?;
    Ok(json!({"period": input.period, "account_code": input.account_code, "account_name": name, "amount_cents": input.amount_cents}))
}

pub fn list_budget(conn: &Connection, period: &str) -> Result<Value> {
    let mut stmt = conn.prepare("SELECT account_code, amount_cents, note FROM budgets WHERE period = ?1 ORDER BY account_code")?;
    let rows: Vec<(String, i64, String)> = stmt.query_map(params![period], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.filter_map(|r| r.ok()).collect();
    let mut items = Vec::new();
    let mut budget_total = 0i64; let mut actual_total = 0i64;
    for (code, amount, note) in rows {
        let (name, kind) = account_kind(conn, &code).unwrap_or((code.clone(), "expense".into()));
        let actual = actual_for(conn, period, &code, &kind);
        let variance = amount - actual;
        items.push(json!({"account_code": code, "account_name": name, "kind": kind, "budget_cents": amount, "actual_cents": actual,
            "variance_cents": variance, "used_pct": if amount > 0 { (actual as f64 / amount as f64 * 100.0).round() } else { 0.0 }, "note": note}));
        if kind == "expense" { budget_total += amount; actual_total += actual; }
    }
    Ok(json!({"period": period, "items": items, "expense_budget_total_cents": budget_total, "expense_actual_total_cents": actual_total,
        "expense_variance_cents": budget_total - actual_total}))
}

/// 情景模拟：给定「科目 + 金额」的假设变动，按科目性质测算对利润/增值税的影响。不写账、不生成凭证。
pub fn scenario(conn: &Connection, period: &str, changes: &[ScenarioChange]) -> Result<Value> {
    if changes.is_empty() { bail!("invalid_arguments: 至少给一个情景变动"); }
    let is = ledger::income_statement(conn, period)?;
    let map = ledger::account_map(conn)?;
    let mut delta_rev = 0i64; let mut delta_exp = 0i64; let mut lines = Vec::new();
    for ch in changes {
        if ch.amount_cents < 0 { bail!("invalid_arguments: 金额请填正数（方向由科目性质决定）"); }
        let (name, kind) = account_kind(conn, &ch.account_code)?;
        match kind.as_str() {
            "revenue" => delta_rev += ch.amount_cents,
            "expense" => delta_exp += ch.amount_cents,
            _ => bail!("invalid_arguments: 情景模拟只支持损益类科目 {}", ch.account_code),
        }
        lines.push(json!({"account_code": ch.account_code, "account_name": name, "kind": kind, "amount_cents": ch.amount_cents}));
    }
    let base_ts = service::tax_summary(conn, period, None, None)?;
    let vat_before = base_ts["vat"]["total_tax_cents"].as_i64().unwrap_or(0);
    let q = tax::quarter_key(period);
    let new_general = (base_ts["general_cents"].as_i64().unwrap_or(0) + delta_rev).max(0);
    let vat_after_res = tax::vat_for(&q, new_general, base_ts["special_cents"].as_i64().unwrap_or(0), base_ts["unissued_cents"].as_i64().unwrap_or(0));
    let vat_after = vat_after_res.total_tax_cents;
    let base_profit = is.net_profit_cents;
    let after_profit = base_profit + delta_rev - delta_exp;
    let _ = &map;
    Ok(json!({
        "period": period, "simulated": true,
        "base": {"net_profit_cents": base_profit, "revenue_cents": is.revenue_cents, "expense_cents": is.expense_cents, "vat_total_tax_cents": vat_before},
        "delta": {"profit_cents": delta_rev - delta_exp, "revenue_cents": delta_rev, "expense_cents": delta_exp, "vat_cents": vat_after - vat_before},
        "after": {"net_profit_cents": after_profit, "revenue_cents": is.revenue_cents + delta_rev, "expense_cents": is.expense_cents + delta_exp, "vat_total_tax_cents": vat_after},
        "lines": lines,
        "note": "情景模拟：仅按当前期间数据测算，不修改账本、不生成凭证；增值税按本季普票销售额变动粗略估算。"
    }))
}

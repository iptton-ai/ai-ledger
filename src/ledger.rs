//! 确定性复式账内核：凭证校验 / 过账 / 冲销 / 期间锁定 / 试算平衡 / 三表。
//! 不变量：整数分、借贷相等、每行有且只有一边 > 0、科目存在且启用、已过账不可改、已结账期间不可过账。
use crate::db::{append_event, now};
use crate::models::*;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;

pub fn parse_period(period: &str) -> Option<(i32, u32)> {
    if period.len() != 7 || !period.is_ascii() || period.as_bytes()[4] != b'-' {
        return None;
    }
    let y: i32 = period.get(0..4)?.parse().ok()?;
    let m: u32 = period.get(5..7)?.parse().ok()?;
    if !(1970..=2100).contains(&y) || !(1..=12).contains(&m) {
        return None;
    }
    Some((y, m))
}

pub fn month_end(period: &str) -> String {
    let (y, m) = parse_period(period).unwrap_or((2026, 12));
    let next = if m == 12 {
        chrono::NaiveDate::from_ymd_opt(y + 1, 1, 1)
    } else {
        chrono::NaiveDate::from_ymd_opt(y, m + 1, 1)
    };
    let last = next.unwrap_or_else(|| chrono::NaiveDate::from_ymd_opt(2027, 1, 1).expect("valid date"))
        - chrono::Duration::days(1);
    last.format("%Y-%m-%d").to_string()
}

pub fn prev_period(period: &str) -> String {
    let y: i32 = period.get(0..4).and_then(|s| s.parse().ok()).unwrap_or(2026);
    let m: i32 = period.get(5..7).and_then(|s| s.parse().ok()).unwrap_or(1);
    let total = y * 12 + (m - 1) - 1;
    format!("{:04}-{:02}", total.div_euclid(12), total.rem_euclid(12) + 1)
}

pub fn accounts(conn: &Connection) -> Result<Vec<Account>> {
    let mut stmt = conn.prepare("SELECT code, name, official_name, category, kind, normal_balance, is_standard, is_active, parent_code, report_line, aux_required, note FROM accounts ORDER BY code")?;
    let rows = stmt.query_map([], |r| Ok(Account {
        code: r.get(0)?, name: r.get(1)?, official_name: r.get(2)?, category: r.get(3)?, kind: r.get(4)?,
        normal_balance: r.get(5)?, is_standard: r.get::<_, i64>(6)? != 0, is_active: r.get::<_, i64>(7)? != 0,
        parent_code: r.get(8)?, report_line: r.get(9)?, aux_required: r.get(10)?, note: r.get(11)?,
    }))?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn account_map(conn: &Connection) -> Result<HashMap<String, Account>> {
    Ok(accounts(conn)?.into_iter().map(|a| (a.code.clone(), a)).collect())
}

pub fn period_status(conn: &Connection, period: &str) -> String {
    conn.query_row("SELECT status FROM periods WHERE period = ?1", params![period], |r| r.get::<_, String>(0))
        .optional().ok().flatten().unwrap_or_else(|| "open".to_string())
}

pub fn ensure_period(conn: &Connection, period: &str) -> Result<()> {
    conn.execute("INSERT OR IGNORE INTO periods (period, status) VALUES (?1, 'open')", params![period])?;
    Ok(())
}

pub fn list_periods(conn: &Connection) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT period, status, closed_at, closed_by, reopened_at, reopen_reason FROM periods ORDER BY period DESC")?;
    let rows = stmt.query_map([], |r| Ok(json!({
        "period": r.get::<_, String>(0)?, "status": r.get::<_, String>(1)?,
        "closed_at": r.get::<_, Option<String>>(2)?, "closed_by": r.get::<_, Option<String>>(3)?,
        "reopened_at": r.get::<_, Option<String>>(4)?, "reopen_reason": r.get::<_, Option<String>>(5)?,
    })))?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// 校验分录（不含期间状态）。返回错误列表；空 = 通过。
pub fn validate_lines(conn: &Connection, lines: &[LineInput], date: &str) -> Vec<String> {
    let mut errors = Vec::new();
    if chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
        errors.push(format!("日期格式应为 YYYY-MM-DD：{}", date));
    }
    if lines.len() < 2 { errors.push("至少需要两行分录".into()); }
    let map = match account_map(conn) { Ok(m) => m, Err(_) => HashMap::new() };
    let mut debit: i64 = 0; let mut credit: i64 = 0;
    for (i, line) in lines.iter().enumerate() {
        let n = i + 1;
        match map.get(&line.account) {
            None => errors.push(format!("第 {} 行科目不存在：{}", n, line.account)),
            Some(a) => {
                if !a.is_active { errors.push(format!("第 {} 行科目已停用：{} {}", n, a.code, a.name)); }
                if line.debit_cents < 0 || line.credit_cents < 0 { errors.push(format!("第 {} 行金额不能为负", n)); }
                if line.debit_cents > 0 && line.credit_cents > 0 { errors.push(format!("第 {} 行不能同时有借方和贷方", n)); }
                if line.debit_cents == 0 && line.credit_cents == 0 { errors.push(format!("第 {} 行金额为 0", n)); }
            }
        }
        debit += line.debit_cents; credit += line.credit_cents;
    }
    if debit != credit { errors.push(format!("借贷不平：借方 {} 分，贷方 {} 分", debit, credit)); }
    errors
}

fn row_to_voucher(r: &rusqlite::Row<'_>) -> rusqlite::Result<Voucher> {
    let evidence: String = r.get("evidence_json")?;
    Ok(Voucher {
        id: r.get("id")?, no: r.get("no")?, seq: r.get("seq")?, date: r.get("date")?, period: r.get("period")?,
        summary: r.get("summary")?, status: r.get("status")?, source: r.get("source")?,
        proposal_id: r.get("proposal_id")?, reversal_of: r.get("reversal_of")?, reversed_by: r.get("reversed_by")?,
        evidence: serde_json::from_str(&evidence).unwrap_or_default(),
        created_at: r.get("created_at")?, posted_at: r.get("posted_at")?, lines: Vec::new(),
    })
}

fn load_lines(conn: &Connection, voucher_id: &str) -> Result<Vec<VoucherLine>> {
    let mut stmt = conn.prepare("SELECT l.line_no, l.account_code, COALESCE(a.name, l.account_code), l.debit_cents, l.credit_cents, l.memo, l.aux_json FROM voucher_lines l LEFT JOIN accounts a ON a.code = l.account_code WHERE l.voucher_id = ?1 ORDER BY l.line_no")?;
    let rows = stmt.query_map(params![voucher_id], |r| {
        let aux: Option<String> = r.get(6)?;
        Ok(VoucherLine { line_no: r.get(0)?, account: r.get(1)?, account_name: r.get(2)?, debit_cents: r.get(3)?, credit_cents: r.get(4)?, memo: r.get(5)?, aux: aux.and_then(|s| serde_json::from_str(&s).ok()) })
    })?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn get_voucher(conn: &Connection, id: &str) -> Result<Option<Voucher>> {
    let mut stmt = conn.prepare("SELECT * FROM vouchers WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![id], row_to_voucher)?;
    if let Some(v) = rows.next() {
        let mut voucher = v?;
        voucher.lines = load_lines(conn, &voucher.id)?;
        Ok(Some(voucher))
    } else { Ok(None) }
}

pub fn list_vouchers(conn: &Connection, period: Option<&str>, limit: i64) -> Result<Vec<Voucher>> {
    let mut out = Vec::new();
    let mut stmt = if let Some(p) = period {
        conn.prepare("SELECT * FROM vouchers WHERE period = ?1 ORDER BY date DESC, seq DESC LIMIT ?2")?
    } else {
        conn.prepare("SELECT * FROM vouchers ORDER BY date DESC, seq DESC LIMIT ?1")?
    };
    let mapper = |r: &rusqlite::Row<'_>| row_to_voucher(r);
    let rows: Vec<Voucher> = if let Some(p) = period {
        stmt.query_map(params![p, limit], mapper)?.filter_map(|r| r.ok()).collect()
    } else {
        stmt.query_map(params![limit], mapper)?.filter_map(|r| r.ok()).collect()
    };
    for mut v in rows { v.lines = load_lines(conn, &v.id)?; out.push(v); }
    Ok(out)
}

pub fn post_voucher(conn: &mut Connection, input: NewVoucher, actor: &str) -> Result<Voucher> {
    let errors = validate_lines(conn, &input.lines, &input.date);
    if !errors.is_empty() { bail!("invalid_entry: {}", errors.join("；")); }
    let period = input.date[0..7].to_string();
    ensure_period(conn, &period)?;
    // 年末结转凭证（source='close'）允许在已结账的 12 月过账；其他任何凭证仍被期间锁定拦截。
    let is_close_entry = input.source.as_deref() == Some("close");
    if period_status(conn, &period) == "closed" && !is_close_entry { bail!("period_closed: {} 已结账，禁止过账；请先重开期间", period); }
    if input.evidence.is_empty() && input.no_invoice_reason.as_deref().unwrap_or("").trim().is_empty() {
        bail!("evidence_required: 过账必须有依据（evidence）或明确标记 no_invoice_reason");
    }
    let tx = conn.transaction()?;
    let seq: i64 = tx.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM vouchers WHERE period = ?1", params![period], |r| r.get(0))?;
    let no = format!("记-{}-{:03}", period, seq);
    let id = format!("vch_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let ts = now();
    let evidence_json = serde_json::to_string(&input.evidence)?;
    tx.execute("INSERT INTO vouchers (id, no, seq, period, date, summary, status, source, proposal_id, evidence_json, created_at, posted_at) VALUES (?1,?2,?3,?4,?5,?6,'posted',?7,?8,?9,?10,?10)",
        params![id, no, seq, period, input.date, input.summary, input.source.clone().unwrap_or_else(|| "manual".into()), input.proposal_id, evidence_json, ts])?;
    for (i, line) in input.lines.iter().enumerate() {
        let aux = line.aux.as_ref().map(|v| v.to_string());
        tx.execute("INSERT INTO voucher_lines (voucher_id, line_no, account_code, debit_cents, credit_cents, memo, aux_json) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![id, (i + 1) as i64, line.account, line.debit_cents, line.credit_cents, line.memo, aux])?;
    }
    append_event(&tx, actor, "voucher.post", "voucher", &id, &json!({"no": no, "period": period, "summary": input.summary, "debit_cents": input.lines.iter().map(|l| l.debit_cents).sum::<i64>()}))?;
    tx.commit()?;
    Ok(get_voucher(conn, &id)?.ok_or_else(|| anyhow!("voucher_not_found"))?)
}

/// 冲销：生成借贷互换的红字冲销凭证，原凭证保留并标记 reversed。
pub fn reverse_voucher(conn: &mut Connection, voucher_id: &str, date: Option<&str>, reason: &str, actor: &str) -> Result<Voucher> {
    let original = get_voucher(conn, voucher_id)?.ok_or_else(|| anyhow!("voucher_not_found: 凭证不存在"))?;
    if original.status == "reversed" { bail!("already_reversed: 凭证 {} 已被冲销", original.no); }
    if original.status != "posted" { bail!("invalid_state: 只有已过账凭证可以冲销"); }
    if reason.trim().is_empty() { bail!("reason_required: 冲销必须填写原因"); }
    let rev_date = date.unwrap_or(&original.date).to_string();
    let period = rev_date[0..7].to_string();
    ensure_period(conn, &period)?;
    if period_status(conn, &period) == "closed" { bail!("period_closed: {} 已结账，请先重开期间再冲销", period); }
    let lines: Vec<LineInput> = original.lines.iter().map(|l| LineInput {
        account: l.account.clone(), debit_cents: l.credit_cents, credit_cents: l.debit_cents, memo: Some(format!("冲销 {}", original.no)), aux: l.aux.clone(),
    }).collect();
    let input = NewVoucher {
        date: rev_date, summary: format!("冲销 {}：{}", original.no, original.summary), lines,
        evidence: vec![json!({"type": "reversal", "reason": reason, "reversal_of": original.id})],
        no_invoice_reason: Some(reason.to_string()), source: Some("reversal".into()), proposal_id: None,
    };
    let mut new_voucher = post_voucher(conn, input, actor)?;
    conn.execute("UPDATE vouchers SET reversal_of = ?1 WHERE id = ?2", params![voucher_id, new_voucher.id])?;
    conn.execute("UPDATE vouchers SET status = 'reversed', reversed_by = ?1 WHERE id = ?2", params![new_voucher.id, voucher_id])?;
    // 发票随凭证冲销回到「待处理」，允许更正后重新生成提案（原提案保留为已入账记录）。
    conn.execute("UPDATE invoices SET status = 'parsed', voucher_id = NULL, proposal_id = NULL WHERE voucher_id = ?1", params![voucher_id]).ok();
    append_event(conn, actor, "voucher.reverse", "voucher", voucher_id, &json!({"reversal_voucher_id": new_voucher.id, "reason": reason}))?;
    new_voucher.reversal_of = Some(voucher_id.to_string());
    Ok(new_voucher)
}

pub fn trial_balance(conn: &Connection, as_of: &str) -> Result<TrialBalance> {
    let map = account_map(conn)?;
    let mut stmt = conn.prepare("SELECT l.account_code, SUM(l.debit_cents), SUM(l.credit_cents) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date <= ?1 GROUP BY l.account_code ORDER BY l.account_code")?;
    let raw: Vec<(String, i64, i64)> = stmt.query_map(params![as_of], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.filter_map(|r| r.ok()).collect();
    let mut rows = Vec::new(); let mut td = 0i64; let mut tc = 0i64;
    for (code, d, c) in raw {
        td += d; tc += c;
        if d == 0 && c == 0 { continue; }
        let a = map.get(&code);
        rows.push(TrialBalanceRow { code: code.clone(), name: a.map(|x| x.name.clone()).unwrap_or_else(|| code.clone()), category: a.map(|x| x.category.clone()).unwrap_or_default(), kind: a.map(|x| x.kind.clone()).unwrap_or_default(), debit_cents: d, credit_cents: c, balance_cents: d - c });
    }
    Ok(TrialBalance { as_of: as_of.to_string(), rows, total_debit_cents: td, total_credit_cents: tc, balanced: td == tc })
}

/// 把二级明细归并到 4 位标准科目（报表按标准科目出数）。
fn top_code(code: &str) -> &str { code.split('.').next().unwrap_or(code) }

pub fn income_statement(conn: &Connection, period: &str) -> Result<IncomeStatement> {
    let from = format!("{}-01", period); let to = month_end(period);
    let mut stmt = conn.prepare("SELECT l.account_code, l.debit_cents, l.credit_cents FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date >= ?1 AND v.date <= ?2 AND v.source <> 'close'")?;
    let map = account_map(conn)?;
    let mut rev: HashMap<String, i64> = HashMap::new(); let mut exp: HashMap<String, i64> = HashMap::new();
    let rows = stmt.query_map(params![from, to], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?;
    for row in rows.filter_map(|r| r.ok()) {
        let (code, d, c) = row; let top = top_code(&code).to_string();
        match map.get(&top).map(|a| a.kind.as_str()) {
            Some("revenue") => *rev.entry(top).or_insert(0) += c - d,
            Some("expense") => *exp.entry(top).or_insert(0) += d - c,
            _ => {}
        }
    }
    let mk = |m: &HashMap<String, i64>, map: &HashMap<String, Account>| -> Vec<StatementLine> {
        let mut v: Vec<StatementLine> = m.iter().filter(|(_, a)| **a != 0).map(|(code, amount)| StatementLine { code: code.clone(), name: map.get(code).map(|a| a.name.clone()).unwrap_or_else(|| code.clone()), amount_cents: *amount }).collect();
        v.sort_by(|a, b| a.code.cmp(&b.code)); v
    };
    let revenue_lines = mk(&rev, &map); let expense_lines = mk(&exp, &map);
    let g = |m: &HashMap<String, i64>, k: &str| *m.get(k).unwrap_or(&0);
    let revenue_cents: i64 = revenue_lines.iter().map(|l| l.amount_cents).sum();
    let expense_cents: i64 = expense_lines.iter().map(|l| l.amount_cents).sum();
    let operating_revenue_cents = g(&rev, "5001") + g(&rev, "5051");
    let investment_income_cents = g(&rev, "5111");
    let non_operating_income_cents = g(&rev, "5301");
    let operating_cost_cents = g(&exp, "5401") + g(&exp, "5402");
    let taxes_and_surcharges_cents = g(&exp, "5403");
    let selling_expense_cents = g(&exp, "5601");
    let admin_expense_cents = g(&exp, "5602");
    let finance_expense_cents = g(&exp, "5603");
    let non_operating_expense_cents = g(&exp, "5711");
    let income_tax_expense_cents = g(&exp, "5801");
    let operating_profit_cents = operating_revenue_cents + investment_income_cents - operating_cost_cents - taxes_and_surcharges_cents - selling_expense_cents - admin_expense_cents - finance_expense_cents;
    let total_profit_cents = operating_profit_cents + non_operating_income_cents - non_operating_expense_cents;
    let net_profit_cents = total_profit_cents - income_tax_expense_cents;
    Ok(IncomeStatement { period: period.to_string(), revenue_lines, expense_lines, revenue_cents, expense_cents,
        operating_revenue_cents, non_operating_income_cents, operating_cost_cents, taxes_and_surcharges_cents,
        selling_expense_cents, admin_expense_cents, finance_expense_cents, non_operating_expense_cents,
        income_tax_expense_cents, operating_profit_cents, total_profit_cents, net_profit_cents })
}

/// 本年累计（1 月 1 日到 period 月末），用于资产负债表「本年利润」。
pub fn ytd_net_profit(conn: &Connection, period: &str) -> Result<i64> {
    let year = &period[0..4];
    let from = format!("{}-01-01", year); let to = month_end(period);
    let map = account_map(conn)?;
    let mut stmt = conn.prepare("SELECT l.account_code, l.debit_cents, l.credit_cents FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date >= ?1 AND v.date <= ?2 AND v.source <> 'close'")?;
    let rows = stmt.query_map(params![from, to], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?;
    let mut net = 0i64;
    for (code, d, c) in rows.filter_map(|r| r.ok()) {
        match map.get(top_code(&code)).map(|a| a.kind.as_str()) { Some("revenue") => net += c - d, Some("expense") => net -= d - c, _ => {} }
    }
    Ok(net)
}

pub fn balance_sheet(conn: &Connection, period: &str) -> Result<BalanceSheet> {
    let as_of = month_end(period);
    let tb = trial_balance(conn, &as_of)?;
    let map = account_map(conn)?;
    let mut assets = Vec::new(); let mut liabilities = Vec::new(); let mut equity = Vec::new();
    for row in &tb.rows {
        let a = match map.get(&row.code) { Some(a) => a, None => continue };
        if !a.is_standard { continue; } // 二级明细已归并到一级，试算表里可能同时出现父与子；按一级科目余额口径需单独处理
        match a.category.as_str() {
            "asset" => assets.push(StatementLine { code: row.code.clone(), name: row.name.clone(), amount_cents: row.balance_cents }),
            "liability" => liabilities.push(StatementLine { code: row.code.clone(), name: row.name.clone(), amount_cents: -row.balance_cents }),
            "equity" => equity.push(StatementLine { code: row.code.clone(), name: row.name.clone(), amount_cents: -row.balance_cents }),
            _ => {}
        }
    }
    // 如果使用了二级明细（非标准科目），需要把它们的余额并入父级标准科目。
    // trial_balance 的 rows 同时包含标准科目与明细科目，上面的循环跳过了明细；这里把明细余额加到父级行。
    for row in &tb.rows {
        let a = match map.get(&row.code) { Some(a) => a, None => continue };
        if a.is_standard { continue; }
        if let Some(parent) = a.parent_code.as_ref() {
            let target = match a.category.as_str() { "asset" => Some(&mut assets), "liability" => Some(&mut liabilities), "equity" => Some(&mut equity), _ => None };
            if let Some(list) = target {
                if let Some(line) = list.iter_mut().find(|l| &l.code == parent) {
                    if a.category == "asset" { line.amount_cents += row.balance_cents; } else { line.amount_cents -= row.balance_cents; }
                } else {
                    let amount = if a.category == "asset" { row.balance_cents } else { -row.balance_cents };
                    list.push(StatementLine { code: parent.clone(), name: map.get(parent).map(|p| p.name.clone()).unwrap_or_else(|| parent.clone()), amount_cents: amount });
                }
            }
        }
    }
    assets.sort_by(|a, b| a.code.cmp(&b.code)); liabilities.sort_by(|a, b| a.code.cmp(&b.code)); equity.sort_by(|a, b| a.code.cmp(&b.code));
    let asset_total: i64 = assets.iter().map(|l| l.amount_cents).sum();
    let liability_total: i64 = liabilities.iter().map(|l| l.amount_cents).sum();
    let equity_accounts_total: i64 = equity.iter().map(|l| l.amount_cents).sum();
    // 年末结转后，本年利润已结转到 3103/3104 科目余额里，不能再叠加计算本年利润（否则权益重复计算）。
    let year_from = format!("{}-01", &period[0..4]); let year_to = format!("{}-12", &period[0..4]);
    let has_close: i64 = conn.query_row(
        "SELECT COUNT(*) FROM vouchers WHERE source = 'close' AND status IN ('posted','reversed') AND date <= ?1 AND period >= ?2 AND period <= ?3",
        params![as_of, year_from, year_to], |r| r.get(0)).unwrap_or(0);
    let current_year_profit = if has_close > 0 { 0 } else { ytd_net_profit(conn, period)? };
    let equity_total = equity_accounts_total + current_year_profit;
    Ok(BalanceSheet { period: period.to_string(), as_of, assets, liabilities, equity, asset_total_cents: asset_total,
        liability_total_cents: liability_total, equity_total_cents: equity_total, current_year_profit_cents: current_year_profit,
        balanced: asset_total == liability_total + equity_total })
}

pub fn cash_flow(conn: &Connection, period: &str) -> Result<CashFlow> {
    let map = account_map(conn)?;
    let cash_codes: Vec<String> = map.values().filter(|a| a.category == "asset" && (a.code == "1001" || a.code == "1002" || a.code == "1012")).map(|a| a.code.clone()).collect();
    let mut stmt = conn.prepare("SELECT v.id, v.no, v.summary, l.account_code, l.debit_cents, l.credit_cents FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.period = ?1 ORDER BY v.date, v.seq")?;
    let mut by_v: HashMap<String, (String, Vec<(String, i64, i64)>)> = HashMap::new();
    let rows = stmt.query_map(params![period], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?)))?;
    for (vid, _no, summary, acct, d, c) in rows.filter_map(|r| r.ok()) { by_v.entry(vid).or_insert((summary, Vec::new())).1.push((acct, d, c)); }
    let mut flows = Vec::new(); let mut inflows = 0i64; let mut outflows = 0i64;
    for (_vid, (summary, lines)) in by_v {
        let net: i64 = lines.iter().filter(|(a, _, _)| cash_codes.contains(a)).map(|(_, d, c)| d - c).sum();
        if net == 0 { continue; }
        let mut cats: Vec<String> = lines.iter().filter(|(a, _, _)| !cash_codes.contains(a)).map(|(a, _, _)| map.get(a).map(|x| x.name.clone()).unwrap_or_else(|| a.clone())).collect();
        cats.sort(); cats.dedup();
        let category = if cats.is_empty() { summary.clone() } else { cats.join(" / ") };
        if net > 0 { inflows += net; flows.push(CashFlowRow { category, amount_cents: net, direction: "in".into() }); }
        else { outflows += -net; flows.push(CashFlowRow { category, amount_cents: -net, direction: "out".into() }); }
    }
    Ok(CashFlow { period: period.to_string(), inflows_cents: inflows, outflows_cents: outflows, net_cents: inflows - outflows, rows: flows })
}

/// 科目明细账（含期初、逐笔余额）。
pub fn account_ledger(conn: &Connection, code: &str, period: &str) -> Result<Value> {
    let from = format!("{}-01", period); let to = month_end(period);
    let opening: i64 = conn.query_row("SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date < ?1 AND (l.account_code = ?2 OR l.account_code LIKE ?3)", params![from, code, format!("{}.", code)], |r| r.get(0))?;
    let mut stmt = conn.prepare("SELECT v.date, v.no, v.summary, l.debit_cents, l.credit_cents, l.account_code FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date >= ?1 AND v.date <= ?2 AND (l.account_code = ?3 OR l.account_code LIKE ?4) ORDER BY v.date, v.seq, l.line_no")?;
    let rows: Vec<(String, String, String, i64, i64, String)> = stmt.query_map(params![from, to, code, format!("{}.", code)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?.filter_map(|r| r.ok()).collect();
    let mut running = opening; let mut out = Vec::new();
    for (date, no, summary, d, c, acct) in rows { running += d - c; out.push(json!({"date": date, "no": no, "summary": summary, "account": acct, "debit_cents": d, "credit_cents": c, "balance_cents": running})); }
    Ok(json!({"code": code, "period": period, "opening_cents": opening, "rows": out, "closing_cents": running}))
}

pub fn close_period(conn: &mut Connection, period: &str, actor: &str) -> Result<Value> {
    ensure_period(conn, period)?;
    if period_status(conn, period) == "closed" { bail!("already_closed: {} 已经结账", period); }
    // 期间内仍有未决定的提案 → 阻止结账（避免遗漏）
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE status IN ('needs_info','ready','risky') AND substr(json_extract(payload_json, '$.date'), 1, 7) = ?1", params![period], |r| r.get(0)).unwrap_or(0);
    if pending > 0 { bail!("pending_proposals: {} 还有 {} 个待确认提案，先处理或拒绝后再结账", period, pending); }
    conn.execute("UPDATE periods SET status = 'closed', closed_at = ?1, closed_by = ?2 WHERE period = ?3", params![now(), actor, period])?;
    append_event(conn, actor, "period.close", "period", period, &json!({"period": period}))?;
    Ok(json!({"period": period, "status": "closed"}))
}

pub fn reopen_period(conn: &mut Connection, period: &str, reason: &str, actor: &str) -> Result<Value> {
    if reason.trim().is_empty() { bail!("reason_required: 重开期间必须填写原因"); }
    if period_status(conn, period) != "closed" { bail!("not_closed: {} 当前不是已结账状态", period); }
    let has_close: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE source = 'close' AND period LIKE ?1", params![format!("{}-%", &period[0..4])], |r| r.get(0)).unwrap_or(0);
    if has_close > 0 { bail!("year_closed: {} 年已做年末结转，不能重开期间；如需调整请先冲销结转凭证", &period[0..4]); }
    conn.execute("UPDATE periods SET status = 'open', reopened_at = ?1, reopen_reason = ?2 WHERE period = ?3", params![now(), reason, period])?;
    append_event(conn, actor, "period.reopen", "period", period, &json!({"period": period, "reason": reason}))?;
    Ok(json!({"period": period, "status": "open"}))
}

/// 年末结转：把本年全部收入/费用类科目余额结转到 3103 本年利润，再把 3103 转入 3104 利润分配。
/// 前提：当年 12 个月都已结账；只允许做一次；结转凭证 source='close'（报表的利润表/本年累计会排除它）。
pub fn close_year(conn: &mut Connection, year: &str, actor: &str) -> Result<Value> {
    if year.len() != 4 || year.parse::<i32>().is_err() { bail!("invalid_arguments: year 应为 YYYY"); }
    let mut open_months = Vec::new();
    for m in 1..=12 {
        let p = format!("{}-{:02}", year, m);
        if period_status(conn, &p) != "closed" { open_months.push(p); }
    }
    if !open_months.is_empty() { bail!("period_open: 请先完成 12 月结账再年结（未结账期间：{}）", open_months.join("、")); }
    let existing: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers WHERE source = 'close' AND period >= ?1 AND period <= ?2", params![format!("{}-01", year), format!("{}-12", year)], |r| r.get(0))?;
    if existing > 0 { bail!("already_closed: {} 年已做年末结转", year); }
    let map = account_map(conn)?;
    let from = format!("{}-01-01", year); let to = format!("{}-12-31", year);
    let mut stmt = conn.prepare("SELECT l.account_code, SUM(l.debit_cents), SUM(l.credit_cents) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.status IN ('posted','reversed') AND v.date >= ?1 AND v.date <= ?2 AND v.source <> 'close' GROUP BY l.account_code")?;
    let rows: Vec<(String, i64, i64)> = stmt.query_map(params![from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.filter_map(|r| r.ok()).collect();
    drop(stmt);
    let mut rev: HashMap<String, i64> = HashMap::new(); let mut exp: HashMap<String, i64> = HashMap::new();
    for (code, d, c) in rows {
        let top = top_code(&code).to_string();
        match map.get(&top).map(|a| a.kind.as_str()) {
            Some("revenue") => { let net = c - d; if net != 0 { *rev.entry(top).or_insert(0) += net; } }
            Some("expense") => { let net = d - c; if net != 0 { *exp.entry(top).or_insert(0) += net; } }
            _ => {}
        }
    }
    let mut lines: Vec<LineInput> = Vec::new();
    let mut rev_total = 0i64; let mut exp_total = 0i64;
    let mut keys: Vec<String> = rev.keys().cloned().collect(); keys.sort();
    for k in keys { let v = rev[&k]; if v > 0 { rev_total += v; lines.push(LineInput { account: k, debit_cents: v, credit_cents: 0, memo: Some("年末结转收入".into()), aux: None }); } }
    let mut keys: Vec<String> = exp.keys().cloned().collect(); keys.sort();
    for k in keys { let v = exp[&k]; if v > 0 { exp_total += v; lines.push(LineInput { account: k, debit_cents: 0, credit_cents: v, memo: Some("年末结转费用".into()), aux: None }); } }
    let profit = rev_total - exp_total;
    if profit > 0 { lines.push(LineInput { account: "3103".into(), debit_cents: 0, credit_cents: profit, memo: Some("本年利润".into()), aux: None }); }
    else if profit < 0 { lines.push(LineInput { account: "3103".into(), debit_cents: -profit, credit_cents: 0, memo: Some("本年亏损".into()), aux: None }); }
    let evidence = vec![json!({"type": "year_end_close", "year": year, "revenue_cents": rev_total, "expense_cents": exp_total, "net_profit_cents": profit})];
    let v1 = post_voucher(conn, NewVoucher { date: to.clone(), summary: format!("年末结转 {} 本年利润", year), lines, evidence: evidence.clone(), no_invoice_reason: Some("年末结转本年利润".into()), source: Some("close".into()), proposal_id: None }, actor)?;
    let mut out_vouchers = vec![v1.no.clone()];
    if profit != 0 {
        let (d, c) = if profit > 0 { (profit, 0) } else { (0, -profit) };
        let lines2 = vec![
            LineInput { account: "3103".into(), debit_cents: d, credit_cents: c, memo: Some("结转本年利润".into()), aux: None },
            LineInput { account: "3104".into(), debit_cents: c, credit_cents: d, memo: Some("利润分配—未分配利润".into()), aux: None },
        ];
        let v2 = post_voucher(conn, NewVoucher { date: to.clone(), summary: format!("结转 {} 本年利润至利润分配", year), lines: lines2, evidence: evidence.clone(), no_invoice_reason: Some("年末结转利润分配".into()), source: Some("close".into()), proposal_id: None }, actor)?;
        out_vouchers.push(v2.no.clone());
    }
    append_event(conn, actor, "period.year_end_close", "period", year, &json!({"year": year, "revenue_cents": rev_total, "expense_cents": exp_total, "net_profit_cents": profit, "vouchers": out_vouchers}))?;
    Ok(json!({"year": year, "revenue_cents": rev_total, "expense_cents": exp_total, "net_profit_cents": profit, "vouchers": out_vouchers}))
}

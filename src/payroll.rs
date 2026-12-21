//! 工资表导入 / 工资运行（payroll_runs）/ 工资提案整组确认。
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
pub struct EmployeeInput {
    pub name: String,
    #[serde(default)] pub position: Option<String>,
    #[serde(default)] pub gross_cents: i64,
    #[serde(default)] pub declared_wage_cents: i64,
    #[serde(default)] pub special_deduction_cents: i64,
    #[serde(default = "default_true")] pub deep_hukou: bool,
}

fn default_true() -> bool { true }

fn short(prefix: &str) -> String { format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10]) }

/// 新账套默认补一名员工（5000 元示例，与 12 月工资 golden 一致）。
pub fn ensure_default_employee(conn: &Connection) -> Result<()> {
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM employees", [], |r| r.get(0))?;
    if n == 0 {
        conn.execute("INSERT INTO employees (id, name, position, gross_cents, declared_wage_cents, special_deduction_cents, deep_hukou, is_active, created_at) VALUES ('emp_default','潘祥智','负责人',500000,500000,0,1,1,?1)", params![now()])?;
    }
    Ok(())
}

pub fn list_employees(conn: &Connection) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT id, name, position, gross_cents, declared_wage_cents, special_deduction_cents, deep_hukou, is_active, created_at FROM employees ORDER BY created_at")?;
    let rows = stmt.query_map([], |r| Ok(json!({
        "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "position": r.get::<_, String>(2)?,
        "gross_cents": r.get::<_, i64>(3)?, "declared_wage_cents": r.get::<_, i64>(4)?,
        "special_deduction_cents": r.get::<_, i64>(5)?, "deep_hukou": r.get::<_, i64>(6)? != 0,
        "is_active": r.get::<_, i64>(7)? != 0, "created_at": r.get::<_, String>(8)?,
    })))?.filter_map(|r| r.ok()).collect();
    Ok(rows)
}

pub fn save_employee(conn: &Connection, input: EmployeeInput) -> Result<Value> {
    if input.name.trim().is_empty() { bail!("invalid_arguments: 姓名必填"); }
    if input.gross_cents < 0 { bail!("invalid_arguments: 应发工资不能为负"); }
    let declared = if input.declared_wage_cents <= 0 { input.gross_cents } else { input.declared_wage_cents };
    let existing: Option<String> = conn.query_row("SELECT id FROM employees WHERE name = ?1", params![input.name.trim()], |r| r.get(0)).optional()?;
    match existing {
        Some(id) => {
            conn.execute("UPDATE employees SET position = ?1, gross_cents = ?2, declared_wage_cents = ?3, special_deduction_cents = ?4, deep_hukou = ?5 WHERE id = ?6",
                params![input.position.unwrap_or_default(), input.gross_cents, declared, input.special_deduction_cents, input.deep_hukou as i64, id])?;
            append_event(conn, "user", "employee.update", "employee", &id, &json!({"name": input.name}))?;
            get_employee(conn, &id)
        }
        None => {
            let id = short("emp");
            conn.execute("INSERT INTO employees (id, name, position, gross_cents, declared_wage_cents, special_deduction_cents, deep_hukou, is_active, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,1,?8)",
                params![id, input.name.trim(), input.position.unwrap_or_default(), input.gross_cents, declared, input.special_deduction_cents, input.deep_hukou as i64, now()])?;
            append_event(conn, "user", "employee.create", "employee", &id, &json!({"name": input.name}))?;
            get_employee(conn, &id)
        }
    }
}

fn get_employee(conn: &Connection, id: &str) -> Result<Value> {
    let mut stmt = conn.prepare("SELECT id, name, position, gross_cents, declared_wage_cents, special_deduction_cents, deep_hukou, is_active, created_at FROM employees WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![id], |r| Ok(json!({
        "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "position": r.get::<_, String>(2)?,
        "gross_cents": r.get::<_, i64>(3)?, "declared_wage_cents": r.get::<_, i64>(4)?,
        "special_deduction_cents": r.get::<_, i64>(5)?, "deep_hukou": r.get::<_, i64>(6)? != 0,
        "is_active": r.get::<_, i64>(7)? != 0, "created_at": r.get::<_, String>(8)?,
    })))?;
    Ok(rows.next().and_then(|r| r.ok()).unwrap_or(Value::Null))
}

fn parse_yuan(s: &str) -> Result<i64> {
    let clean: String = s.chars().filter(|c| !matches!(c, ',' | ' ' | '¥' | '￥' | '元')).collect();
    let v: f64 = clean.parse().map_err(|_| anyhow!("invalid_arguments: 金额无法解析：{}", s))?;
    Ok((v * 100.0).round() as i64)
}

fn header_index(headers: &[String], names: &[&str]) -> Option<usize> {
    for (i, h) in headers.iter().enumerate() {
        let h = h.trim().trim_matches('"').to_lowercase();
        if names.iter().any(|n| h == n.to_lowercase() || h.contains(&n.to_lowercase())) { return Some(i); }
    }
    None
}

fn parse_bool(s: &str) -> bool {
    matches!(s.trim().to_lowercase().as_str(), "是" | "1" | "true" | "yes" | "y" | "深户" | "√")
}

/// 解析工资表 CSV/JSON（xlsx 由 api 层先转成 CSV/JSON 亦可）。返回员工行。
pub fn parse_payroll_bytes(filename: &str, bytes: &[u8]) -> Result<Vec<EmployeeInput>> {
    let lower = filename.to_lowercase();
    if lower.ends_with(".json") || bytes.first() == Some(&b'[') || bytes.first() == Some(&b'{') {
        let v: Value = serde_json::from_slice(bytes).map_err(|e| anyhow!("invalid_arguments: 工资表 JSON 解析失败 {}", e))?;
        let arr = v.as_array().cloned().or_else(|| v["rows"].as_array().cloned()).or_else(|| v["employees"].as_array().cloned()).unwrap_or_default();
        let mut out = Vec::new();
        for row in arr {
            let name = row["name"].as_str().or_else(|| row["姓名"].as_str()).unwrap_or("").trim().to_string();
            if name.is_empty() { continue; }
            let gross = row["gross_cents"].as_i64().or_else(|| row["gross"].as_i64().map(|v| v * 100)).or_else(|| row["应发工资"].as_str().and_then(|s| parse_yuan(s).ok())).unwrap_or(0);
            let declared = row["declared_wage_cents"].as_i64().or_else(|| row["declared_wage"].as_i64().map(|v| v * 100)).unwrap_or(gross);
            let special = row["special_deduction_cents"].as_i64().or_else(|| row["special_deduction"].as_i64().map(|v| v * 100)).unwrap_or(0);
            let deep = row["deep_hukou"].as_bool().or_else(|| row["深户"].as_bool()).unwrap_or(true);
            out.push(EmployeeInput { name, position: row["position"].as_str().map(|s| s.to_string()), gross_cents: gross, declared_wage_cents: declared, special_deduction_cents: special, deep_hukou: deep });
        }
        return Ok(out);
    }
    // CSV：解码 UTF-8 / GBK
    let text = if let Ok(s) = std::str::from_utf8(bytes) { s.to_string() } else {
        let (cow, _, _) = encoding_rs::GBK.decode(bytes);
        cow.to_string()
    };
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.len() < 2 { bail!("invalid_arguments: 工资表至少需要表头和一行数据"); }
    let split = |l: &str| -> Vec<String> { l.split(',').map(|s| s.trim().trim_matches('"').to_string()).collect() };
    let headers = split(lines[0]);
    let i_name = header_index(&headers, &["姓名", "员工", "name"]).ok_or_else(|| anyhow!("invalid_arguments: 工资表缺少「姓名」列"))?;
    let i_gross = header_index(&headers, &["应发工资", "应发", "工资", "gross"]).ok_or_else(|| anyhow!("invalid_arguments: 工资表缺少「应发工资」列"))?;
    let i_declared = header_index(&headers, &["社保缴费工资", "缴费工资", "declared"]);
    let i_special = header_index(&headers, &["专项附加扣除", "专项扣除", "special"]);
    let i_deep = header_index(&headers, &["深户", "deep"]);
    let i_pos = header_index(&headers, &["岗位", "职位", "position"]);
    let mut out = Vec::new();
    for l in &lines[1..] {
        let cols = split(l);
        let name = cols.get(i_name).cloned().unwrap_or_default();
        if name.is_empty() { continue; }
        let gross = parse_yuan(cols.get(i_gross).map(|s| s.as_str()).unwrap_or("0")).unwrap_or(0);
        let declared = i_declared.and_then(|i| cols.get(i)).and_then(|s| parse_yuan(s).ok()).filter(|v| *v > 0).unwrap_or(gross);
        let special = i_special.and_then(|i| cols.get(i)).and_then(|s| parse_yuan(s).ok()).unwrap_or(0);
        let deep = i_deep.and_then(|i| cols.get(i)).map(|s| parse_bool(s)).unwrap_or(true);
        out.push(EmployeeInput { name, position: i_pos.and_then(|i| cols.get(i)).cloned(), gross_cents: gross, declared_wage_cents: declared, special_deduction_cents: special, deep_hukou: deep });
    }
    Ok(out)
}

pub fn list_runs(conn: &Connection, period: Option<&str>) -> Result<Vec<Value>> {
    let sql = match period {
        Some(_) => "SELECT id, period, employee_id, employee_name, gross_cents, declared_wage_cents, special_deduction_cents, personal_social_cents, unit_social_cents, iit_cents, net_cents, months_elapsed, status, group_id, proposal_ids_json, created_at FROM payroll_runs WHERE period = ?1 ORDER BY created_at DESC",
        None => "SELECT id, period, employee_id, employee_name, gross_cents, declared_wage_cents, special_deduction_cents, personal_social_cents, unit_social_cents, iit_cents, net_cents, months_elapsed, status, group_id, proposal_ids_json, created_at FROM payroll_runs ORDER BY period DESC, created_at DESC LIMIT 200",
    };
    let mut stmt = conn.prepare(sql)?;
    let mapper = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let ids: String = r.get(14)?;
        Ok(json!({
            "id": r.get::<_, String>(0)?, "period": r.get::<_, String>(1)?, "employee_id": r.get::<_, String>(2)?,
            "employee_name": r.get::<_, String>(3)?, "gross_cents": r.get::<_, i64>(4)?,
            "declared_wage_cents": r.get::<_, i64>(5)?, "special_deduction_cents": r.get::<_, i64>(6)?,
            "personal_social_cents": r.get::<_, i64>(7)?, "unit_social_cents": r.get::<_, i64>(8)?,
            "iit_cents": r.get::<_, i64>(9)?, "net_cents": r.get::<_, i64>(10)?,
            "months_elapsed": r.get::<_, i64>(11)?, "status": r.get::<_, String>(12)?,
            "group_id": r.get::<_, Option<String>>(13)?,
            "proposal_ids": serde_json::from_str::<Value>(&ids).unwrap_or(json!([])),
            "created_at": r.get::<_, String>(15)?,
        }))
    };
    let mut out = Vec::new();
    if let Some(p) = period { for r in stmt.query_map(params![p], mapper)? { out.push(r?); } }
    else { for r in stmt.query_map([], mapper)? { out.push(r?); } }
    Ok(out)
}

pub fn get_run(conn: &Connection, id: &str) -> Result<Value> {
    let all = list_runs(conn, None)?;
    all.into_iter().find(|r| r["id"] == id).ok_or_else(|| anyhow!("run_not_found: 工资运行不存在"))
}

/// 导入工资表：按姓名 upsert 员工；为每个员工计算工资/社保/累计个税并写入 payroll_runs（同期间同员工覆盖为新的 draft）。
pub fn import_payroll(conn: &mut Connection, period: &str, filename: &str, bytes: &[u8]) -> Result<Value> {
    if period.len() != 7 { bail!("invalid_arguments: period 应为 YYYY-MM"); }
    let rows = parse_payroll_bytes(filename, bytes)?;
    if rows.is_empty() { bail!("invalid_arguments: 工资表没有有效行"); }
    let months = period.get(5..7).and_then(|s| s.parse::<i64>().ok()).unwrap_or(12).clamp(1, 12);
    let mut imported = Vec::new();
    for row in rows {
        let emp = save_employee(conn, row)?;
        let emp_id = emp["id"].as_str().unwrap_or("").to_string();
        let gross = emp["gross_cents"].as_i64().unwrap_or(0);
        let declared = emp["declared_wage_cents"].as_i64().unwrap_or(gross);
        let special = emp["special_deduction_cents"].as_i64().unwrap_or(0);
        let calc = tax::payroll(period, gross, declared, special, Some(months)).map_err(|e| anyhow!(e))?;
        let existing: Option<String> = conn.query_row("SELECT id FROM payroll_runs WHERE period = ?1 AND employee_id = ?2", params![period, emp_id], |r| r.get(0)).optional()?;
        if let Some(rid) = existing {
            let posted: i64 = conn.query_row("SELECT COUNT(*) FROM proposals WHERE json_extract(payload_json,'$.run_id') = ?1 AND status = 'posted'", params![rid], |r| r.get(0)).unwrap_or(0);
            if posted > 0 { bail!("invalid_state: {} {} 的工资已入账，如需更正请先冲销对应凭证", period, emp["name"]); }
            conn.execute("UPDATE payroll_runs SET gross_cents=?1, declared_wage_cents=?2, special_deduction_cents=?3, personal_social_cents=?4, unit_social_cents=?5, iit_cents=?6, net_cents=?7, months_elapsed=?8, status='draft', proposal_ids_json='[]' WHERE id=?9",
                params![calc.gross_cents, calc.declared_wage_cents, calc.special_deduction_cents, calc.personal_social_cents, calc.unit_social_cents, calc.iit_cents, calc.net_cents, calc.months_elapsed, rid])?;
            imported.push(get_run(conn, &rid)?);
        } else {
            let rid = short("prun");
            conn.execute("INSERT INTO payroll_runs (id, period, employee_id, employee_name, gross_cents, declared_wage_cents, special_deduction_cents, personal_social_cents, unit_social_cents, iit_cents, net_cents, months_elapsed, status, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'draft',?13)",
                params![rid, period, emp_id, emp["name"].as_str().unwrap_or(""), calc.gross_cents, calc.declared_wage_cents, calc.special_deduction_cents, calc.personal_social_cents, calc.unit_social_cents, calc.iit_cents, calc.net_cents, calc.months_elapsed, now()])?;
            imported.push(get_run(conn, &rid)?);
        }
    }
    append_event(conn, "user", "payroll.import", "payroll_run", period, &json!({"filename": filename, "count": imported.len()}))?;
    Ok(json!({"period": period, "runs": imported, "count": imported.len()}))
}

/// 一键沿用上月工资运行（无历史运行则按在职员工花名册）生成指定期间的 draft 工资运行。
/// 目标期间已存在 proposed/posted（或有关联已入账提案）的员工会自动跳过，保证幂等安全。
pub fn generate_payroll_from_previous(conn: &mut Connection, period: &str) -> Result<Value> {
    if ledger::parse_period(period).is_none() {
        bail!("invalid_arguments: period 应为 YYYY-MM（月份 01–12）");
    }
    let months = period.get(5..7).and_then(|s| s.parse::<i64>().ok()).unwrap_or(12).clamp(1, 12);

    struct CarryRow {
        employee_id: String,
        employee_name: String,
        gross_cents: i64,
        declared_wage_cents: i64,
        special_deduction_cents: i64,
    }

    let prev_period: Option<String> = conn
        .query_row("SELECT MAX(period) FROM payroll_runs WHERE period < ?1", params![period], |r| r.get(0))
        .optional()?
        .flatten();

    let (source, source_period, rows): (&str, Option<String>, Vec<CarryRow>) = if let Some(prev) = prev_period {
        let mut stmt = conn.prepare(
            "SELECT r.employee_id, COALESCE(e.name, r.employee_name), r.gross_cents, r.declared_wage_cents, r.special_deduction_cents \
             FROM payroll_runs r LEFT JOIN employees e ON e.id = r.employee_id \
             WHERE r.period = ?1 ORDER BY r.created_at",
        )?;
        let list = stmt
            .query_map(params![&prev], |r| {
                Ok(CarryRow {
                    employee_id: r.get(0)?,
                    employee_name: r.get(1)?,
                    gross_cents: r.get(2)?,
                    declared_wage_cents: r.get(3)?,
                    special_deduction_cents: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ("previous_period", Some(prev), list)
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, name, gross_cents, declared_wage_cents, special_deduction_cents \
             FROM employees WHERE is_active = 1 ORDER BY created_at",
        )?;
        let list = stmt
            .query_map([], |r| {
                Ok(CarryRow {
                    employee_id: r.get(0)?,
                    employee_name: r.get(1)?,
                    gross_cents: r.get(2)?,
                    declared_wage_cents: r.get(3)?,
                    special_deduction_cents: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ("employees", None, list)
    };

    if rows.is_empty() {
        bail!("invalid_arguments: 没有可沿用的上月工资或员工花名册，请先导入工资表");
    }

    let mut created = Vec::new();
    let mut skipped = Vec::new();
    for row in rows {
        let existing: Option<(String, String)> = conn
            .query_row(
                "SELECT id, status FROM payroll_runs WHERE period = ?1 AND employee_id = ?2",
                params![period, &row.employee_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        if let Some((rid, status)) = existing {
            let posted: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM proposals WHERE json_extract(payload_json,'$.run_id') = ?1 AND status = 'posted'",
                    params![&rid],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if status == "proposed" || status == "posted" || posted > 0 {
                skipped.push(json!({"id": rid, "employee_id": row.employee_id, "employee_name": row.employee_name, "status": status}));
                continue;
            }
            let declared = if row.declared_wage_cents <= 0 { row.gross_cents } else { row.declared_wage_cents };
            let calc = tax::payroll(period, row.gross_cents, declared, row.special_deduction_cents, Some(months)).map_err(|e| anyhow!(e))?;
            conn.execute(
                "UPDATE payroll_runs SET employee_name=?1, gross_cents=?2, declared_wage_cents=?3, special_deduction_cents=?4, \
                 personal_social_cents=?5, unit_social_cents=?6, iit_cents=?7, net_cents=?8, months_elapsed=?9, status='draft', proposal_ids_json='[]' \
                 WHERE id=?10",
                params![row.employee_name, calc.gross_cents, calc.declared_wage_cents, calc.special_deduction_cents, calc.personal_social_cents, calc.unit_social_cents, calc.iit_cents, calc.net_cents, calc.months_elapsed, &rid],
            )?;
            created.push(get_run(conn, &rid)?);
        } else {
            let declared = if row.declared_wage_cents <= 0 { row.gross_cents } else { row.declared_wage_cents };
            let calc = tax::payroll(period, row.gross_cents, declared, row.special_deduction_cents, Some(months)).map_err(|e| anyhow!(e))?;
            let rid = short("prun");
            conn.execute(
                "INSERT INTO payroll_runs (id, period, employee_id, employee_name, gross_cents, declared_wage_cents, special_deduction_cents, \
                 personal_social_cents, unit_social_cents, iit_cents, net_cents, months_elapsed, status, created_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'draft',?13)",
                params![rid, period, row.employee_id, row.employee_name, calc.gross_cents, calc.declared_wage_cents, calc.special_deduction_cents, calc.personal_social_cents, calc.unit_social_cents, calc.iit_cents, calc.net_cents, calc.months_elapsed, now()],
            )?;
            created.push(get_run(conn, &rid)?);
        }
    }

    append_event(
        conn,
        "user",
        "payroll.carry_forward",
        "payroll_run",
        period,
        &json!({"source": source, "source_period": source_period, "created": created.len(), "skipped": skipped.len()}),
    )?;
    Ok(json!({
        "period": period,
        "source": source,
        "source_period": source_period,
        "runs": created,
        "count": created.len(),
        "skipped": skipped,
        "skipped_count": skipped.len(),
    }))
}

/// 为一条工资运行生成 3 张提案（计提 / 发放 / 单位社保），一组确认。
pub fn create_run_proposals(conn: &mut Connection, run_id: &str, actor: &str) -> Result<Value> {
    let run = get_run(conn, run_id)?;
    let period = run["period"].as_str().unwrap_or("").to_string();
    let name = run["employee_name"].as_str().unwrap_or("").to_string();
    let gross = run["gross_cents"].as_i64().unwrap_or(0);
    let personal = run["personal_social_cents"].as_i64().unwrap_or(0);
    let unit = run["unit_social_cents"].as_i64().unwrap_or(0);
    let iit = run["iit_cents"].as_i64().unwrap_or(0);
    let net = run["net_cents"].as_i64().unwrap_or(0);
    let existing: Vec<Value> = {
        let all = proposal::list(conn, None)?;
        all.into_iter().filter(|p| p["payload"]["run_id"].as_str() == Some(run_id) && matches!(p["status"].as_str(), Some("needs_info") | Some("ready") | Some("risky") | Some("posted"))).collect()
    };
    if !existing.is_empty() {
        return Ok(json!({"run": run, "proposals": existing, "created": false}));
    }
    let group_id = format!("pg_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let day = format!("{}-15", period);
    let mk_extra = |stage: &str| -> serde_json::Map<String, Value> {
        let mut m = serde_json::Map::new();
        m.insert("run_id".into(), json!(run_id)); m.insert("group_id".into(), json!(group_id)); m.insert("stage".into(), json!(stage));
        m
    };
    let mut ids: Vec<String> = Vec::new();
    let a = proposal::create(conn, NewProposalInput {
        kind: "payroll".into(), title: format!("{} 计提工资—{}（应发 {}）", period, name, service::yuan(gross)), date: day.clone(),
        summary: format!("计提 {} 工资—{}", period, name),
        lines: vec![
            LineInput { account: "5602.05".into(), debit_cents: gross, credit_cents: 0, memo: Some(format!("{} 工资", name)), aux: None },
            LineInput { account: "2211.01".into(), debit_cents: 0, credit_cents: gross, memo: Some("应付职工薪酬—工资".into()), aux: None },
        ],
        evidence: vec![json!(format!("工资表 {}：{} 应发 {} 分（实发 {} 分，个人社保 {} 分，个税 {} 分）", period, name, gross, net, personal, iit))],
        assumptions: vec!["按工资表应发数计提".into()], questions: vec![], confidence: "high".into(),
        explanation: "计提工资：借 管理费用—工资，贷 应付职工薪酬—工资；发放时再冲减。".into(),
        policy_refs: vec!["iit-withholding-2018-61".into()], no_invoice_reason: None, invoice_no: None, extra: mk_extra("accrual"),
    }, actor, None)?;
    ids.push(a["id"].as_str().unwrap_or("").to_string());
    let mut pay_lines = vec![LineInput { account: "2211.01".into(), debit_cents: gross, credit_cents: 0, memo: Some(format!("发放 {} 工资", name)), aux: None }];
    if personal > 0 { pay_lines.push(LineInput { account: "2241.02".into(), debit_cents: 0, credit_cents: personal, memo: Some("代扣个人社保".into()), aux: None }); }
    if iit > 0 { pay_lines.push(LineInput { account: "2221.03".into(), debit_cents: 0, credit_cents: iit, memo: Some("代扣个税".into()), aux: None }); }
    pay_lines.push(LineInput { account: "1002.01".into(), debit_cents: 0, credit_cents: net, memo: Some("实发工资".into()), aux: None });
    let b = proposal::create(conn, NewProposalInput {
        kind: "payroll".into(), title: format!("{} 发放工资—{}（实发 {}）", period, name, service::yuan(net)), date: day.clone(),
        summary: format!("发放 {} 工资—{}", period, name), lines: pay_lines,
        evidence: vec![json!(format!("工资表：实发 {} 分，个人社保 {} 分，个税 {} 分", net, personal, iit))],
        assumptions: vec!["通过微众银行代发".into()], questions: vec![], confidence: "high".into(),
        explanation: "发放工资：冲减应付职工薪酬；代扣个人社保与个税，实发部分走银行存款。".into(),
        policy_refs: vec!["iit-withholding-2018-61".into()], no_invoice_reason: None, invoice_no: None, extra: mk_extra("payment"),
    }, actor, None)?;
    ids.push(b["id"].as_str().unwrap_or("").to_string());
    let c = proposal::create(conn, NewProposalInput {
        kind: "payroll".into(), title: format!("{} 单位社保—{}（{}）", period, name, service::yuan(unit)), date: day,
        summary: format!("计提 {} 单位社保—{}", period, name),
        lines: vec![
            LineInput { account: "5602.06".into(), debit_cents: unit, credit_cents: 0, memo: Some(format!("{} 单位社保", name)), aux: None },
            LineInput { account: "2211.02".into(), debit_cents: 0, credit_cents: unit, memo: Some("应付职工薪酬—单位社保".into()), aux: None },
        ],
        evidence: vec![json!(format!("深圳社保 {} 参数：缴费工资 {} 分，单位社保 {} 分", period, run["declared_wage_cents"], unit))],
        assumptions: vec!["深户；缴费工资按工资表".into()], questions: vec![], confidence: "high".into(),
        explanation: "单位社保计入管理费用—社保，同时确认应付职工薪酬—单位社保；个人部分已从工资中代扣。".into(),
        policy_refs: vec!["iit-withholding-2018-61".into()], no_invoice_reason: None, invoice_no: None, extra: mk_extra("unit_social"),
    }, actor, None)?;
    ids.push(c["id"].as_str().unwrap_or("").to_string());
    conn.execute("UPDATE payroll_runs SET status = 'proposed', group_id = ?1, proposal_ids_json = ?2 WHERE id = ?3", params![group_id, json!(ids).to_string(), run_id])?;
    append_event(conn, actor, "payroll.propose", "payroll_run", run_id, &json!({"group_id": group_id, "proposals": ids.len()}))?;
    let proposals: Vec<Value> = ids.iter().filter_map(|id| proposal::get(conn, id).ok().flatten()).collect();
    Ok(json!({"run": get_run(conn, run_id)?, "proposals": proposals, "created": true}))
}

/// 批量确认（工资整组确认也走这里）：逐个重跑 guard 后过账；已入账的跳过。
pub fn confirm_batch(conn: &mut Connection, ids: &[String], actor: &str) -> Result<Value> {
    let mut vouchers = Vec::new(); let mut errors = Vec::new(); let mut skipped = Vec::new();
    for id in ids {
        let p = match proposal::get(conn, id)? { Some(p) => p, None => { errors.push(json!({"id": id, "error": "proposal_not_found"})); continue; } };
        if p["status"] == "posted" { skipped.push(json!(id)); continue; }
        match proposal::confirm(conn, id, actor) {
            Ok(v) => vouchers.push(v),
            Err(e) => errors.push(json!({"id": id, "error": e.to_string()})),
        }
    }
    // 更新工资运行状态：该组提案全部 posted → posted
    let runs = list_runs(conn, None)?;
    for r in runs {
        let pids: Vec<String> = r["proposal_ids"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
        if pids.is_empty() { continue; }
        let mut all_posted = true;
        for pid in &pids {
            let st: String = conn.query_row("SELECT status FROM proposals WHERE id = ?1", params![pid], |x| x.get(0)).unwrap_or_default();
            if st != "posted" { all_posted = false; break; }
        }
        if all_posted && r["status"] != "posted" {
            conn.execute("UPDATE payroll_runs SET status = 'posted' WHERE id = ?1", params![r["id"].as_str().unwrap_or("")])?;
        }
    }
    Ok(json!({"ok": errors.is_empty(), "vouchers": vouchers, "confirmed": vouchers.len(), "skipped": skipped, "errors": errors}))
}

pub fn confirm_run(conn: &mut Connection, run_id: &str, actor: &str) -> Result<Value> {
    let run = get_run(conn, run_id)?;
    let ids: Vec<String> = run["proposal_ids"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
    if ids.is_empty() { bail!("invalid_state: 该工资运行还没有生成提案，请先生成提案"); }
    confirm_batch(conn, &ids, actor)
}

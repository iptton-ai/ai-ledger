//! 跨境平台结算：原币主单位输入 → 原币 minor（分） + CNY cents（分）折算 + 入账建议 + 风险提示。
//! 不臆造汇率：fx_rate 必须由用户提供且 > 0。
//! 入账建议使用 ai-ledger 66 科目：借 1002 银行存款(net)、借 5603.01 财务费用—手续费(commission)、
//! 借 5801 所得税费用(tax，若为买方代征 VAT 请冲减收入)、贷 5001 主营业务收入(gross)；
//! 纯汇率折算舍入差计入 5603.01 找平；结算净额未核对差额（|diff| > 2 分）单独挂 1221/2241 待核查，保证借贷相等。
use crate::db::{append_event, now};
use crate::ledger::parse_period;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const COLS: &str = "id, platform, period, currency, fx_rate, gross_minor, commission_minor, tax_minor, net_minor, gross_cny_cents, commission_cny_cents, tax_cny_cents, net_cny_cents, rounding_cny_cents, warning, entry_json, note, created_at";

const ALIAS_GROSS: &[&str] = &["gross", "gross_amount", "grossamount", "total", "sales", "revenue", "销售额", "总收入", "收入"];
const ALIAS_COMMISSION: &[&str] = &["commission", "fee", "commission_amount", "commissionamount", "platform_fee", "平台费", "佣金", "手续费"];
const ALIAS_TAX: &[&str] = &["tax", "withholding", "tax_amount", "taxamount", "withheld", "代扣税", "税款"];
const ALIAS_NET: &[&str] = &["net", "net_amount", "netamount", "payout", "结算净额", "净收入", "到账"];
const ALIAS_CURRENCY: &[&str] = &["currency", "curr", "币种"];
const ALIAS_FX: &[&str] = &["fxrate", "fx_rate", "exchange_rate", "exchangerate", "rate", "汇率"];
const ALIAS_PERIOD: &[&str] = &["period", "date", "month", "结算周期", "月份", "日期"];
const ALIAS_PLATFORM: &[&str] = &["platform", "平台"];
const ALIAS_NOTE: &[&str] = &["note", "备注"];

/// 建表（幂等）。lead 在 db 初始化时调用；各读写函数内部也会兜底调用。
pub fn ensure_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS settlements (
            id TEXT PRIMARY KEY,
            platform TEXT NOT NULL DEFAULT 'other',
            period TEXT NOT NULL,
            currency TEXT NOT NULL DEFAULT 'USD',
            fx_rate REAL NOT NULL,
            gross_minor INTEGER NOT NULL DEFAULT 0,
            commission_minor INTEGER NOT NULL DEFAULT 0,
            tax_minor INTEGER NOT NULL DEFAULT 0,
            net_minor INTEGER NOT NULL DEFAULT 0,
            gross_cny_cents INTEGER NOT NULL DEFAULT 0,
            commission_cny_cents INTEGER NOT NULL DEFAULT 0,
            tax_cny_cents INTEGER NOT NULL DEFAULT 0,
            net_cny_cents INTEGER NOT NULL DEFAULT 0,
            rounding_cny_cents INTEGER NOT NULL DEFAULT 0,
            warning TEXT NOT NULL DEFAULT '',
            entry_json TEXT NOT NULL DEFAULT '{}',
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_settlements_period ON settlements(period);",
    )?;
    Ok(())
}

fn normalize_key(s: &str) -> String {
    let mut out = String::new();
    let mut last_sep = false;
    for c in s.trim().to_lowercase().chars() {
        if c == '-' || c.is_whitespace() {
            if !last_sep {
                out.push('_');
                last_sep = true;
            }
        } else {
            out.push(c);
            last_sep = false;
        }
    }
    out
}

fn pick<'a>(source: &'a Value, aliases: &[&str]) -> Option<&'a Value> {
    let obj = source.as_object()?;
    for alias in aliases {
        let key = normalize_key(alias);
        for (k, v) in obj {
            if normalize_key(k) == key && !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn parse_num(v: Option<&Value>, field: &str) -> Result<Option<f64>> {
    let Some(v) = v else { return Ok(None) };
    match v {
        Value::Number(n) => {
            let f = n.as_f64().ok_or_else(|| anyhow!("invalid_arguments: {} 不是合法数字", field))?;
            if !f.is_finite() {
                bail!("invalid_arguments: {} 不是合法数字", field);
            }
            Ok(Some(f))
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Ok(None);
            }
            let cleaned: String = t
                .chars()
                .filter(|c| !matches!(c, ',' | ' ' | '\u{a0}' | '\t' | '¥' | '$' | '€' | '₽'))
                .collect();
            let f: f64 = cleaned
                .parse()
                .map_err(|_| anyhow!("invalid_arguments: {} 不是合法数字：{}", field, t))?;
            if !f.is_finite() {
                bail!("invalid_arguments: {} 不是合法数字：{}", field, t);
            }
            Ok(Some(f))
        }
        _ => bail!("invalid_arguments: {} 必须为数字", field),
    }
}

fn to_minor(major: f64, field: &str) -> Result<i64> {
    if major.abs() > 9_000_000_000_000.0 {
        bail!("invalid_arguments: {} 金额过大", field);
    }
    Ok((major * 100.0).round() as i64)
}

fn to_cny_cents(minor: i64, fx_rate: f64) -> i64 {
    (minor as f64 * fx_rate).round() as i64
}

fn major(minor: i64) -> f64 {
    minor as f64 / 100.0
}

fn fmt_minor(minor: i64) -> String {
    let sign = if minor < 0 { "-" } else { "" };
    let a = minor.abs();
    format!("{}{}.{:02}", sign, a / 100, a % 100)
}

fn platform_name(platform: &str) -> String {
    match platform {
        "google-play" => "Google Play".to_string(),
        "rustore" => "RuStore".to_string(),
        "other" => "其他平台".to_string(),
        other => other.to_string(),
    }
}

fn default_currency(platform: &str) -> &'static str {
    match platform {
        "rustore" => "RUB",
        _ => "USD",
    }
}

fn str_value<'a>(v: Option<&'a Value>, field: &str) -> Result<Option<&'a str>> {
    match v {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(Value::Number(_)) => bail!("invalid_arguments: {} 必须为字符串", field),
        Some(_) => bail!("invalid_arguments: {} 必须为字符串", field),
    }
}

fn push_line(lines: &mut Vec<Value>, account: &str, name: &str, debit: i64, credit: i64, memo: String) {
    if debit != 0 || credit != 0 {
        lines.push(json!({
            "account": account,
            "account_name": name,
            "debit_cents": debit,
            "credit_cents": credit,
            "memo": memo,
        }));
    }
}

/// 生成入账建议（借贷必相等）。
/// 纯汇率折算舍入差（rounding）计入 5603.01 找平；
/// 结算净额未核对差额（unexplained，|diff_minor| > 2）单独挂 1221 其他应收款 / 2241 其他应付款 待核查。
fn build_entry(
    platform_name: &str,
    period: &str,
    currency: &str,
    net_cny: i64,
    commission_cny: i64,
    tax_cny: i64,
    gross_cny: i64,
    rounding: i64,
    unexplained: i64,
) -> Value {
    let mut lines: Vec<Value> = Vec::new();
    push_line(&mut lines, "1002", "银行存款", net_cny, 0, format!("跨境结算到账（{} {}）", platform_name, period));
    push_line(&mut lines, "5603.01", "财务费用—手续费", commission_cny, 0, "平台佣金/手续费".to_string());
    push_line(&mut lines, "5801", "所得税费用", tax_cny, 0, "境外平台代扣税（若为买方代征 VAT 请冲减收入）".to_string());
    push_line(&mut lines, "5001", "主营业务收入", 0, gross_cny, format!("跨境销售收入（{} {}）", currency, period));
    if rounding > 0 {
        push_line(&mut lines, "5603.01", "财务费用—手续费", rounding, 0, "汇率折算舍入差额".to_string());
    } else if rounding < 0 {
        push_line(&mut lines, "5603.01", "财务费用—手续费", 0, -rounding, "汇率折算舍入差额".to_string());
    }
    if unexplained > 0 {
        push_line(&mut lines, "1221", "其他应收款", unexplained, 0, "结算净额未核对差额（待核查）".to_string());
    } else if unexplained < 0 {
        push_line(&mut lines, "2241", "其他应付款", 0, -unexplained, "结算净额未核对差额（待核查）".to_string());
    }
    let debit: i64 = lines.iter().map(|l| l["debit_cents"].as_i64().unwrap_or(0)).sum();
    let credit: i64 = lines.iter().map(|l| l["credit_cents"].as_i64().unwrap_or(0)).sum();
    json!({
        "summary": format!("跨境结算 {} {}（{}）", platform_name, period, currency),
        "lines": lines,
        "debit_cents": debit,
        "credit_cents": credit,
        "balanced": debit == credit,
    })
}

/// 归一化一条结算记录（不落库）：支持 opc-tax 的字段别名（中英文），输入原币主单位数字。
/// 返回原币 minor + CNY cents + warning + entry 建议。
pub fn normalize(input: &Value) -> Result<Value> {
    if !input.is_object() {
        bail!("invalid_arguments: 结算记录必须为 JSON 对象");
    }
    let gross_f = parse_num(pick(input, ALIAS_GROSS), "gross")?.unwrap_or(0.0);
    let commission_f = parse_num(pick(input, ALIAS_COMMISSION), "commission")?.unwrap_or(0.0);
    let tax_f = parse_num(pick(input, ALIAS_TAX), "tax")?.unwrap_or(0.0);
    let explicit_net_f = parse_num(pick(input, ALIAS_NET), "net")?;
    let fx_rate = parse_num(pick(input, ALIAS_FX), "fx_rate")?
        .ok_or_else(|| anyhow!("invalid_arguments: fx_rate 必填（1 外币 = 多少 CNY）"))?;
    if fx_rate <= 0.0 {
        bail!("invalid_arguments: fx_rate 必须大于 0");
    }
    if gross_f < 0.0 || commission_f < 0.0 || tax_f < 0.0 {
        bail!("invalid_arguments: 金额不能为负");
    }
    if let Some(n) = explicit_net_f {
        if n < 0.0 {
            bail!("invalid_arguments: 净额不能为负");
        }
    }

    let raw_period = str_value(pick(input, ALIAS_PERIOD), "period")?.unwrap_or("");
    let raw_period = raw_period.trim();
    if raw_period.is_empty() {
        bail!("invalid_arguments: period 必填（YYYY-MM）");
    }
    let period: String = raw_period.chars().take(7).collect();
    if parse_period(&period).is_none() {
        bail!("invalid_arguments: period 格式应为 YYYY-MM（月份 01–12）");
    }

    let platform = str_value(pick(input, ALIAS_PLATFORM), "platform")?
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "other".to_string());
    let currency = match str_value(pick(input, ALIAS_CURRENCY), "currency")? {
        Some(s) if !s.trim().is_empty() => s.trim().to_uppercase().chars().take(8).collect::<String>(),
        _ => default_currency(&platform).to_string(),
    };
    let note: String = str_value(pick(input, ALIAS_NOTE), "note")?.unwrap_or("").chars().take(500).collect();

    let gross_minor = to_minor(gross_f, "gross")?;
    let commission_minor = to_minor(commission_f, "commission")?;
    let tax_minor = to_minor(tax_f, "tax")?;
    let expected_minor = gross_minor - commission_minor - tax_minor;
    let net_minor = match explicit_net_f {
        Some(n) => to_minor(n, "net")?,
        None => expected_minor,
    };
    if net_minor < 0 {
        bail!("invalid_arguments: 净额不能为负（gross - commission - tax < 0）");
    }

    let gross_cny = to_cny_cents(gross_minor, fx_rate);
    let commission_cny = to_cny_cents(commission_minor, fx_rate);
    let tax_cny = to_cny_cents(tax_minor, fx_rate);
    let net_cny = to_cny_cents(net_minor, fx_rate);
    let expected_cny = to_cny_cents(expected_minor, fx_rate);
    let fx_rounding = gross_cny - expected_cny - commission_cny - tax_cny;

    let diff_minor = net_minor - expected_minor;
    let has_unexplained = explicit_net_f.is_some() && diff_minor.abs() > 2;
    let (rounding, unexplained) = if has_unexplained {
        // 大额净额偏差不得伪装为汇率折算舍入差，单独挂 1221/2241 待核查
        (fx_rounding, expected_cny - net_cny)
    } else {
        // 无手填净额或偏差 ≤ 2 分：归入纯汇率折算舍入差（5603.01 找平）
        (gross_cny - net_cny - commission_cny - tax_cny, 0)
    };
    let warning = if has_unexplained {
        format!(
            "净额 {} 与 毛额-佣金-税 {} 不一致（相差 {} {}）",
            fmt_minor(net_minor),
            fmt_minor(expected_minor),
            fmt_minor(diff_minor),
            currency
        )
    } else {
        String::new()
    };

    let pname = platform_name(&platform);
    let entry = build_entry(&pname, &period, &currency, net_cny, commission_cny, tax_cny, gross_cny, rounding, unexplained);

    Ok(json!({
        "platform": platform,
        "platform_name": pname,
        "period": period,
        "currency": currency,
        "fx_rate": fx_rate,
        "gross": major(gross_minor),
        "commission": major(commission_minor),
        "tax": major(tax_minor),
        "net": major(net_minor),
        "gross_minor": gross_minor,
        "commission_minor": commission_minor,
        "tax_minor": tax_minor,
        "net_minor": net_minor,
        "gross_cny_cents": gross_cny,
        "commission_cny_cents": commission_cny,
        "tax_cny_cents": tax_cny,
        "net_cny_cents": net_cny,
        "rounding_cny_cents": rounding,
        "warning": warning,
        "note": note,
        "entry": entry,
    }))
}

fn row_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let platform: String = r.get(1)?;
    let gross_minor: i64 = r.get(5)?;
    let commission_minor: i64 = r.get(6)?;
    let tax_minor: i64 = r.get(7)?;
    let net_minor: i64 = r.get(8)?;
    let entry_json: String = r.get(15)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "platform": platform,
        "platform_name": platform_name(&platform),
        "period": r.get::<_, String>(2)?,
        "currency": r.get::<_, String>(3)?,
        "fx_rate": r.get::<_, f64>(4)?,
        "gross": major(gross_minor),
        "commission": major(commission_minor),
        "tax": major(tax_minor),
        "net": major(net_minor),
        "gross_minor": gross_minor,
        "commission_minor": commission_minor,
        "tax_minor": tax_minor,
        "net_minor": net_minor,
        "gross_cny_cents": r.get::<_, i64>(9)?,
        "commission_cny_cents": r.get::<_, i64>(10)?,
        "tax_cny_cents": r.get::<_, i64>(11)?,
        "net_cny_cents": r.get::<_, i64>(12)?,
        "rounding_cny_cents": r.get::<_, i64>(13)?,
        "warning": r.get::<_, String>(14)?,
        "entry": serde_json::from_str::<Value>(&entry_json).unwrap_or(json!({})),
        "note": r.get::<_, String>(16)?,
        "created_at": r.get::<_, String>(17)?,
    }))
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM settlements WHERE id = ?1", COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![id], row_json)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

/// 列表：可按 period（YYYY-MM）过滤；按期间倒序 + 创建时间倒序。
pub fn list(conn: &Connection, period: Option<&str>) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    match period {
        Some(p) => {
            if parse_period(p).is_none() {
                bail!("invalid_arguments: period 格式应为 YYYY-MM（月份 01–12）");
            }
            let sql = format!("SELECT {} FROM settlements WHERE period = ?1 ORDER BY created_at DESC, id", COLS);
            let mut stmt = conn.prepare(&sql)?;
            for r in stmt.query_map(params![p], row_json)? {
                out.push(r?);
            }
        }
        None => {
            let sql = format!("SELECT {} FROM settlements ORDER BY period DESC, created_at DESC, id", COLS);
            let mut stmt = conn.prepare(&sql)?;
            for r in stmt.query_map([], row_json)? {
                out.push(r?);
            }
        }
    }
    Ok(out)
}

fn insert_normalized(conn: &Connection, s: &Value, actor: &str, action: &str) -> Result<Value> {
    let id = format!("stl_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let ts = now();
    let entry_json = s["entry"].to_string();
    conn.execute(
        "INSERT INTO settlements (id, platform, period, currency, fx_rate, gross_minor, commission_minor, tax_minor, net_minor, gross_cny_cents, commission_cny_cents, tax_cny_cents, net_cny_cents, rounding_cny_cents, warning, entry_json, note, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
        params![
            id,
            s["platform"].as_str().unwrap_or("other"),
            s["period"].as_str().unwrap_or(""),
            s["currency"].as_str().unwrap_or("USD"),
            s["fx_rate"].as_f64().unwrap_or(1.0),
            s["gross_minor"].as_i64().unwrap_or(0),
            s["commission_minor"].as_i64().unwrap_or(0),
            s["tax_minor"].as_i64().unwrap_or(0),
            s["net_minor"].as_i64().unwrap_or(0),
            s["gross_cny_cents"].as_i64().unwrap_or(0),
            s["commission_cny_cents"].as_i64().unwrap_or(0),
            s["tax_cny_cents"].as_i64().unwrap_or(0),
            s["net_cny_cents"].as_i64().unwrap_or(0),
            s["rounding_cny_cents"].as_i64().unwrap_or(0),
            s["warning"].as_str().unwrap_or(""),
            entry_json,
            s["note"].as_str().unwrap_or(""),
            ts,
        ],
    )?;
    append_event(
        conn,
        actor,
        action,
        "settlement",
        &id,
        &json!({
            "platform": s["platform"],
            "period": s["period"],
            "currency": s["currency"],
            "gross_minor": s["gross_minor"],
            "net_cny_cents": s["net_cny_cents"],
            "warning": s["warning"],
        }),
    )?;
    get(conn, &id)?.ok_or_else(|| anyhow!("settlement_not_found: 结算记录不存在"))
}

/// 新增一条结算（输入同 POST /api/settlements，原币主单位数字）。写 events 审计。
pub fn add(conn: &Connection, input: &Value, actor: &str) -> Result<Value> {
    let s = normalize(input)?;
    insert_normalized(conn, &s, actor, "settlement.add")
}

fn exists_duplicate(conn: &Connection, s: &Value) -> Result<bool> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM settlements WHERE platform = ?1 AND period = ?2 AND currency = ?3 AND ABS(fx_rate - ?4) < 1e-9 AND gross_minor = ?5 AND commission_minor = ?6 AND tax_minor = ?7 AND net_minor = ?8",
        params![
            s["platform"].as_str().unwrap_or("other"),
            s["period"].as_str().unwrap_or(""),
            s["currency"].as_str().unwrap_or("USD"),
            s["fx_rate"].as_f64().unwrap_or(0.0),
            s["gross_minor"].as_i64().unwrap_or(0),
            s["commission_minor"].as_i64().unwrap_or(0),
            s["tax_minor"].as_i64().unwrap_or(0),
            s["net_minor"].as_i64().unwrap_or(0),
        ],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

fn parse_csv(text: &str) -> Result<Vec<Value>> {
    let text = text.trim_start_matches('\u{feff}');
    let text = text.trim_start_matches(|c| c == '\r' || c == '\n');
    let first_line = text.lines().next().unwrap_or("");
    let delim = if first_line.contains('\t') { '\t' } else { ',' };
    let mut records: Vec<Vec<String>> = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut cur_field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur_field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur_field.push(c);
            }
        } else if c == '"' && cur_field.trim().is_empty() {
            in_quotes = true;
            cur_field.clear();
        } else if c == delim {
            cur_row.push(cur_field.trim().to_string());
            cur_field.clear();
        } else if c == '\n' {
            cur_row.push(cur_field.trim().to_string());
            cur_field.clear();
            records.push(std::mem::take(&mut cur_row));
        } else if c == '\r' {
            // 兼容 CRLF；\r 忽略
        } else {
            cur_field.push(c);
        }
    }
    if in_quotes {
        bail!("invalid_arguments: CSV 引号未闭合");
    }
    if !cur_field.is_empty() || !cur_row.is_empty() {
        cur_row.push(cur_field.trim().to_string());
        records.push(cur_row);
    }
    let records: Vec<Vec<String>> = records.into_iter().filter(|r| r.iter().any(|c| !c.trim().is_empty())).collect();
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let headers: Vec<String> = records[0].iter().map(|h| h.trim().to_string()).collect();
    if headers.iter().all(|h| h.is_empty()) {
        bail!("invalid_arguments: CSV 缺少表头");
    }
    let mut rows = Vec::new();
    for rec in records.iter().skip(1) {
        let mut obj = serde_json::Map::new();
        for (i, h) in headers.iter().enumerate() {
            if h.is_empty() {
                continue;
            }
            let cell = rec.get(i).cloned().unwrap_or_default();
            obj.insert(h.clone(), Value::String(cell));
        }
        rows.push(Value::Object(obj));
    }
    Ok(rows)
}

fn parse_json_rows(text: &str) -> Result<Vec<Value>> {
    let text = text.trim_start_matches('\u{feff}');
    let v: Value = serde_json::from_str(text).map_err(|e| anyhow!("invalid_arguments: JSON 解析失败：{}", e))?;
    let rows = match v {
        Value::Array(a) => a,
        Value::Object(mut m) => match m.remove("rows") {
            Some(Value::Array(a)) => a,
            Some(_) => bail!("invalid_arguments: JSON 的 rows 必须为数组"),
            None => vec![Value::Object(m)],
        },
        _ => bail!("invalid_arguments: JSON 需为对象或数组"),
    };
    for (i, row) in rows.iter().enumerate() {
        if !row.is_object() {
            bail!("invalid_arguments: JSON 第 {} 条不是对象", i + 1);
        }
    }
    Ok(rows)
}

/// 批量导入 CSV/JSON。返回 `{ok, added, skipped, errors}`：
/// added=新入账条数；skipped=未入账条数（校验失败或与库内已有记录完全重复）；errors=校验失败说明。
/// 重复判定：platform+period+currency+fx_rate+四项原币 minor 完全相同。
pub fn import(conn: &Connection, format: &str, text: &str, actor: &str) -> Result<Value> {
    let fmt = format.trim().to_lowercase();
    let rows: Vec<Value> = match fmt.as_str() {
        "csv" => parse_csv(text)?,
        "json" => parse_json_rows(text)?,
        _ => bail!("invalid_arguments: format 仅支持 csv 或 json"),
    };
    let mut added = 0i64;
    let mut skipped = 0i64;
    let mut errors: Vec<String> = Vec::new();
    for (idx, row) in rows.iter().enumerate() {
        match normalize(row) {
            Err(e) => {
                skipped += 1;
                errors.push(format!("第 {} 条：{}", idx + 1, e));
            }
            Ok(s) => {
                if exists_duplicate(conn, &s)? {
                    skipped += 1;
                    continue;
                }
                insert_normalized(conn, &s, actor, "settlement.import")?;
                added += 1;
            }
        }
    }
    Ok(json!({"ok": true, "added": added, "skipped": skipped, "errors": errors}))
}

/// 删除；不存在时幂等返回 Ok。写 events 审计。
pub fn delete(conn: &Connection, id: &str) -> Result<()> {
    let Some(existing) = get(conn, id)? else {
        return Ok(());
    };
    conn.execute("DELETE FROM settlements WHERE id = ?1", params![id])?;
    append_event(
        conn,
        "user",
        "settlement.delete",
        "settlement",
        id,
        &json!({"platform": existing["platform"], "period": existing["period"], "currency": existing["currency"]}),
    )?;
    Ok(())
}

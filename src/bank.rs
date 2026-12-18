//! 银行流水与对账（V1.1）：
//! 银行账户 / 流水导入（CSV UTF-8|GBK、JSON、XLSX/XLS）/ 自动与手工匹配凭证 / 月末银行存款余额调节表。
//! 约定：金额一律整数分；日期一律 YYYY-MM-DD；期间 YYYY-MM。
use crate::db::{append_event, now};
use crate::ledger::month_end;
use anyhow::{anyhow, bail, Context, Result};
use chrono::NaiveDate;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

// ───────────────────────────── 通用小工具 ─────────────────────────────

fn new_id(prefix: &str) -> String {
    format!("{}{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..12])
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn guess_mime(filename: &str) -> String {
    let f = filename.to_lowercase();
    if f.ends_with(".json") {
        "application/json".into()
    } else if f.ends_with(".xlsx") {
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into()
    } else if f.ends_with(".xls") {
        "application/vnd.ms-excel".into()
    } else {
        "text/csv".into()
    }
}

// ───────────────────────────── 账户 ─────────────────────────────

struct AccountRow {
    id: String,
    name: String,
    bank: String,
    account_no: String,
    opening_cents: i64,
    currency: String,
    ledger_code: String,
    is_active: bool,
    created_at: String,
}

fn get_account_row(conn: &Connection, account_id: &str) -> Result<AccountRow> {
    conn.query_row(
        "SELECT id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at FROM bank_accounts WHERE id = ?1",
        params![account_id],
        |r| {
            Ok(AccountRow {
                id: r.get(0)?,
                name: r.get(1)?,
                bank: r.get(2)?,
                account_no: r.get(3)?,
                opening_cents: r.get(4)?,
                currency: r.get(5)?,
                ledger_code: r.get(6)?,
                is_active: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| anyhow!("account_not_found: 银行账户不存在 {}", account_id))
}

/// 账面余额：ledger_code 本身 + 其子科目（ledger_code.%），截至 as_of（含）或全部。
fn ledger_balance_of(conn: &Connection, ledger_code: &str, as_of: Option<&str>) -> Result<i64> {
    let pattern = format!("{}.%", ledger_code);
    let v: i64 = match as_of {
        Some(d) => conn.query_row(
            "SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id \
             WHERE v.status IN ('posted','reversed') AND v.date <= ?1 AND (l.account_code = ?2 OR l.account_code LIKE ?3)",
            params![d, ledger_code, pattern],
            |r| r.get(0),
        )?,
        None => conn.query_row(
            "SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id \
             WHERE v.status IN ('posted','reversed') AND (l.account_code = ?1 OR l.account_code LIKE ?2)",
            params![ledger_code, pattern],
            |r| r.get(0),
        )?,
    };
    Ok(v)
}

fn account_json(conn: &Connection, a: &AccountRow) -> Result<Value> {
    let balance = ledger_balance_of(conn, &a.ledger_code, None)?;
    let unmatched: i64 = conn.query_row(
        "SELECT COUNT(*) FROM bank_transactions WHERE account_id = ?1 AND match_status = 'unmatched'",
        params![a.id],
        |r| r.get(0),
    )?;
    Ok(json!({
        "id": a.id,
        "name": a.name,
        "bank": a.bank,
        "account_no": a.account_no,
        "opening_cents": a.opening_cents,
        "currency": a.currency,
        "ledger_code": a.ledger_code,
        "is_active": a.is_active,
        "created_at": a.created_at,
        "ledger_balance_cents": balance,
        "unmatched_count": unmatched,
    }))
}

/// 幂等：表为空时写入默认账户（微众银行 1002.01 / 平安银行 1002.02），期初均为 0。
pub fn ensure_default_accounts(conn: &Connection) -> Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM bank_accounts", [], |r| r.get(0))?;
    if count > 0 {
        return Ok(());
    }
    let ts = now();
    conn.execute(
        "INSERT INTO bank_accounts (id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at) \
         VALUES ('bank_weizhong', '微众银行', '微众银行', '', 0, 'CNY', '1002.01', 1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO bank_accounts (id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at) \
         VALUES ('bank_pingan', '平安银行', '平安银行', '', 0, 'CNY', '1002.02', 1, ?1)",
        params![ts],
    )?;
    Ok(())
}

pub fn list_accounts(conn: &Connection) -> Result<Vec<Value>> {
    let rows: Vec<AccountRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at FROM bank_accounts ORDER BY created_at ASC, rowid ASC",
        )?;
        let mapped = stmt.query_map([], |r| {
            Ok(AccountRow {
                id: r.get(0)?,
                name: r.get(1)?,
                bank: r.get(2)?,
                account_no: r.get(3)?,
                opening_cents: r.get(4)?,
                currency: r.get(5)?,
                ledger_code: r.get(6)?,
                is_active: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        })?;
        let mut v = Vec::new();
        for r in mapped {
            v.push(r?);
        }
        v
    };
    let mut out = Vec::new();
    for a in &rows {
        out.push(account_json(conn, a)?);
    }
    Ok(out)
}

pub fn add_account(
    conn: &Connection,
    name: &str,
    bank: &str,
    account_no: &str,
    opening_cents: i64,
    ledger_code: &str,
) -> Result<Value> {
    let name = name.trim();
    let ledger_code = ledger_code.trim();
    if name.is_empty() {
        bail!("invalid_account: 账户名称不能为空");
    }
    if ledger_code.is_empty() {
        bail!("invalid_account: 必须指定对应的银行科目（ledger_code）");
    }
    let exists: i64 = conn.query_row("SELECT COUNT(*) FROM accounts WHERE code = ?1", params![ledger_code], |r| r.get(0)).unwrap_or(0);
    if exists == 0 {
        bail!("invalid_account: 科目不存在 {}", ledger_code);
    }
    let id = new_id("bank_");
    let ts = now();
    conn.execute(
        "INSERT INTO bank_accounts (id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at) VALUES (?1,?2,?3,?4,?5,'CNY',?6,1,?7)",
        params![id, name, bank.trim(), account_no.trim(), opening_cents, ledger_code, ts],
    )?;
    let a = get_account_row(conn, &id)?;
    account_json(conn, &a)
}

// ───────────────────────────── 解析辅助 ─────────────────────────────

/// 表头归一：全角→半角、去空白、去括号内单位（如「交易金额(元)」）、转小写。
fn norm_header(s: &str) -> String {
    let s = s.trim().trim_start_matches('\u{feff}');
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(raw) = chars.next() {
        let c = match raw {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(raw as u32 - 0xFEE0).unwrap_or(raw),
            '\u{3000}' => ' ',
            _ => raw,
        };
        if c == '(' {
            let mut depth = 1usize;
            while let Some(d) = chars.next() {
                let d = match d {
                    '\u{FF01}'..='\u{FF5E}' => char::from_u32(d as u32 - 0xFEE0).unwrap_or(d),
                    _ => d,
                };
                if d == '(' {
                    depth += 1;
                } else if d == ')' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
            }
            continue;
        }
        if c.is_whitespace() || c == '*' || c == ':' || c == '：' {
            continue;
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

const DATE_SYN: &[&str] = &["交易日期", "记账日期", "交易时间", "日期", "date", "txn_date", "入账日期"];
const DIRECTION_SYN: &[&str] = &["借贷", "收支", "方向", "交易方向", "direction", "借贷标志", "收付标志", "收支标志", "借贷方向", "收支方向", "收付方向", "收支类型", "交易类型"];
const AMOUNT_SYN: &[&str] = &["交易金额", "金额", "发生额", "amount", "交易额"];
const DEBIT_SYN: &[&str] = &["支出", "借方发生额", "付款金额", "借方金额", "debit", "支出金额", "借方"];
const CREDIT_SYN: &[&str] = &["收入", "贷方发生额", "收款金额", "贷方金额", "credit", "收入金额", "贷方"];
const BALANCE_SYN: &[&str] = &["余额", "账户余额", "balance", "账户余额(元)"];
const COUNTERPARTY_SYN: &[&str] = &["对方户名", "对方名称", "对方账户名称", "交易对手", "对手方名称", "counterparty"];
const MEMO_SYN: &[&str] = &["摘要", "用途", "备注", "附言", "交易摘要", "memo", "交易备注"];
const TXNNO_SYN: &[&str] = &["流水号", "交易流水号", "交易参考号", "凭证号", "业务参考号", "bank_txn_no", "serial", "流水", "交易编号", "交易序号"];

struct ColMap {
    date: Vec<usize>,
    direction: Vec<usize>,
    amount: Vec<usize>,
    debit: Vec<usize>,
    credit: Vec<usize>,
    balance: Vec<usize>,
    counterparty: Vec<usize>,
    memo: Vec<usize>,
    bank_txn_no: Vec<usize>,
}

fn find_cols(norm_headers: &[String], syns: &[&str]) -> Vec<usize> {
    let syn_norm: Vec<String> = syns.iter().map(|s| norm_header(s)).collect();
    norm_headers
        .iter()
        .enumerate()
        .filter(|(_, h)| syn_norm.iter().any(|s| s == *h))
        .map(|(i, _)| i)
        .collect()
}

/// 取该角色下第一个非空单元格（兼容 JSON 中同义列名混用、CSV 多列同义）。
fn cell<'a>(row: &'a [String], cols: &[usize]) -> &'a str {
    for i in cols {
        if let Some(s) = row.get(*i) {
            let t = s.trim();
            if !t.is_empty() {
                return t;
            }
        }
    }
    ""
}

fn is_cjk(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c)
}

fn parse_direction(s: &str) -> Option<&'static str> {
    let t: String = s.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
    if t.is_empty() {
        return None;
    }
    const OUT: &[&str] = &["支出", "支", "出", "借", "转出", "付", "debit", "out", "dr", "减"];
    const IN: &[&str] = &["收入", "收", "入", "贷", "转入", "credit", "in", "cr", "加", "进", "存"];
    for k in OUT {
        if t.contains(k) {
            return Some("out");
        }
    }
    for k in IN {
        if t.contains(k) {
            return Some("in");
        }
    }
    if t.starts_with('-') {
        return Some("out");
    }
    if t.starts_with('+') {
        return Some("in");
    }
    None
}

/// 金额字符串 → 分（四舍五入到分）。支持千分位、¥/￥/元、正负号、括号负数。
fn parse_money(raw: &str) -> Option<i64> {
    let mut s: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ',' && *c != '，' && *c != '¥' && *c != '￥' && *c != '$' && *c != '€' && *c != '£' && *c != '"' && *c != '\'')
        .collect();
    if s.is_empty() {
        return None;
    }
    s = s
        .replace('（', "(")
        .replace('）', ")")
        .replace("人民币", "")
        .replace("CNY", "")
        .replace("RMB", "")
        .replace("元", "")
        .replace("整", "");
    let mut neg = false;
    if s.starts_with('(') && s.ends_with(')') && s.len() >= 2 {
        neg = true;
        s = s[1..s.len() - 1].to_string();
    }
    if s.starts_with('-') {
        neg = !neg;
        s = s[1..].to_string();
    } else if s.starts_with('+') {
        s = s[1..].to_string();
    }
    if s.is_empty() {
        return None;
    }
    if !s.chars().all(|c| c.is_ascii_digit() || c == '.') {
        // 兜底：科学计数法等交给 f64
        let v: f64 = s.parse().ok()?;
        if !v.is_finite() {
            return None;
        }
        let c = (v * 100.0).round() as i64;
        return Some(if neg { -c } else { c });
    }
    let (int_part, frac_part) = match s.split_once('.') {
        Some((a, b)) => (a, b),
        None => (s.as_str(), ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return None;
    }
    let int_val: i64 = if int_part.is_empty() { 0 } else { int_part.parse().ok()? };
    let digits: Vec<u8> = frac_part.bytes().filter(|b| b.is_ascii_digit()).collect();
    let mut cents: i64 = 0;
    if digits.len() >= 2 {
        cents = (digits[0] - b'0') as i64 * 10 + (digits[1] - b'0') as i64;
    } else if digits.len() == 1 {
        cents = (digits[0] - b'0') as i64 * 10;
    }
    if digits.len() > 2 && digits[2] >= b'5' {
        cents += 1;
    }
    let total = int_val.checked_mul(100)?.checked_add(cents)?;
    Some(if neg { -total } else { total })
}

/// 日期 → YYYY-MM-DD。支持 2026/12/05、20261205、2026-12-05 10:00:00、2026.12.05、2026年12月5日、Excel 序列号。
fn parse_date(raw: &str) -> Option<String> {
    let mut s = raw.trim().trim_matches('"').to_string();
    if s.is_empty() {
        return None;
    }
    if let Some(idx) = s.find(|c: char| c == ' ' || c == 'T' || c == '　') {
        s = s[..idx].to_string();
    }
    let s = s.replace('年', "-").replace('月', "-").replace('日', "");
    let s = s.trim().trim_end_matches('-').to_string();
    if s.is_empty() {
        return None;
    }
    if s.chars().all(|c| c.is_ascii_digit()) {
        if s.len() == 8 || s.len() >= 14 {
            let y: i32 = s.get(0..4)?.parse().ok()?;
            let m: u32 = s.get(4..6)?.parse().ok()?;
            let d: u32 = s.get(6..8)?.parse().ok()?;
            return NaiveDate::from_ymd_opt(y, m, d).map(|x| x.format("%Y-%m-%d").to_string());
        }
        if s.len() == 4 || s.len() == 5 {
            let n: i64 = s.parse().ok()?;
            if (20000..=80000).contains(&n) {
                let base = NaiveDate::from_ymd_opt(1899, 12, 30)?;
                return Some((base + chrono::Duration::days(n)).format("%Y-%m-%d").to_string());
            }
        }
        return None;
    }
    let parts: Vec<&str> = s.split(|c| c == '-' || c == '/' || c == '.').filter(|p| !p.is_empty()).collect();
    if parts.len() < 3 {
        return None;
    }
    let y: i32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    let d: u32 = parts[2].parse().ok()?;
    let y = if y < 100 { y + 2000 } else { y };
    NaiveDate::from_ymd_opt(y, m, d).map(|x| x.format("%Y-%m-%d").to_string())
}

fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(&bytes[3..]) {
            return s.to_string();
        }
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.trim_start_matches('\u{feff}').to_string();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    // 非 UTF-8：按 GB18030（GBK 超集）解码
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.into_owned()
}

fn detect_delimiter(line: &str) -> char {
    let (mut comma, mut tab, mut semi) = (0usize, 0usize, 0usize);
    let mut in_q = false;
    for c in line.chars() {
        if c == '"' {
            in_q = !in_q;
            continue;
        }
        if in_q {
            continue;
        }
        match c {
            ',' => comma += 1,
            '\t' => tab += 1,
            ';' => semi += 1,
            _ => {}
        }
    }
    if tab > comma && tab >= semi {
        '\t'
    } else if semi > comma && semi > tab {
        ';'
    } else {
        ','
    }
}

fn parse_csv(text: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_q = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_q {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_q = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' if field.trim().is_empty() => {
                    field.clear();
                    in_q = true;
                }
                c if c == delim => {
                    row.push(field.trim().to_string());
                    field.clear();
                }
                '\r' => {}
                '\n' => {
                    row.push(field.trim().to_string());
                    field.clear();
                    rows.push(std::mem::take(&mut row));
                }
                _ => field.push(c),
            }
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field.trim().to_string());
        rows.push(row);
    }
    rows.into_iter().filter(|r| r.iter().any(|c| !c.trim().is_empty())).collect()
}

fn parse_csv_rows(text: &str) -> (Vec<String>, Vec<Vec<String>>) {
    let first_line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let delim = detect_delimiter(first_line);
    let mut rows = parse_csv(text, delim);
    if rows.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let headers = rows.remove(0);
    (headers, rows)
}

fn value_to_cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e15 {
                    format!("{}", f as i64)
                } else if f.is_finite() {
                    format!("{}", f)
                } else {
                    String::new()
                }
            } else {
                n.to_string()
            }
        }
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

fn parse_json_rows(bytes: &[u8]) -> Result<(Vec<String>, Vec<Vec<String>>)> {
    let text = decode_text(bytes);
    let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).context("parse_error: JSON 解析失败")?;
    let arr: Vec<Value> = match &v {
        Value::Array(a) => a.clone(),
        Value::Object(o) => {
            if let Some(Value::Array(a)) = o.get("transactions") {
                a.clone()
            } else if let Some(Value::Array(a)) = o.get("rows") {
                a.clone()
            } else if let Some(Value::Array(a)) = o.get("data") {
                a.clone()
            } else {
                bail!("parse_error: JSON 需为数组，或包含 transactions 数组的对象");
            }
        }
        _ => bail!("parse_error: JSON 需为数组或对象"),
    };
    if arr.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    if arr.iter().all(|x| x.is_array()) {
        let mut rows: Vec<Vec<String>> = arr
            .iter()
            .map(|x| x.as_array().map(|a| a.iter().map(value_to_cell).collect()).unwrap_or_default())
            .collect();
        let headers = rows.remove(0);
        return Ok((headers, rows));
    }
    let mut headers: Vec<String> = Vec::new();
    for x in &arr {
        if let Some(o) = x.as_object() {
            for k in o.keys() {
                if !headers.contains(k) {
                    headers.push(k.clone());
                }
            }
        }
    }
    if headers.is_empty() {
        bail!("parse_error: JSON 数组中没有对象字段");
    }
    let mut rows: Vec<Vec<String>> = Vec::new();
    for x in &arr {
        if let Some(o) = x.as_object() {
            rows.push(headers.iter().map(|h| o.get(h).map(value_to_cell).unwrap_or_default()).collect());
        }
    }
    Ok((headers, rows))
}

fn parse_excel_rows(bytes: &[u8], filename: &str) -> Result<(Vec<String>, Vec<Vec<String>>)> {
    let mut script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("scripts").join("parse_bank.py");
    if !script.exists() {
        script = std::path::PathBuf::from("scripts/parse_bank.py");
    }
    if !script.exists() {
        bail!("xlsx_unsupported: 缺少 scripts/parse_bank.py");
    }
    let ext = if filename.to_lowercase().ends_with(".xls") { "xls" } else { "xlsx" };
    let tmp = std::env::temp_dir().join(format!("ai_ledger_bank_{}.{}", uuid::Uuid::new_v4().simple(), ext));
    std::fs::write(&tmp, bytes).with_context(|| format!("xlsx_parse_failed: 写临时文件失败 {}", tmp.display()))?;
    let out = std::process::Command::new("python3").arg(&script).arg(&tmp).output();
    let _ = std::fs::remove_file(&tmp);
    let out = out.context("xlsx_parse_failed: 无法执行 python3（解析 xlsx/xls 需要 python3 + openpyxl/xlrd/pandas）")?;
    if !out.status.success() {
        let err: String = String::from_utf8_lossy(&out.stderr).chars().take(500).collect();
        bail!("xlsx_parse_failed: {}", err);
    }
    let v: Value = serde_json::from_slice(&out.stdout).context("xlsx_parse_failed: python 输出不是 JSON")?;
    let arr = v.as_array().ok_or_else(|| anyhow!("xlsx_parse_failed: python 输出格式错误"))?;
    let mut rows: Vec<Vec<String>> = Vec::new();
    for r in arr {
        let cells: Vec<String> = r.as_array().map(|a| a.iter().map(value_to_cell).collect()).unwrap_or_default();
        if cells.iter().any(|c| !c.trim().is_empty()) {
            rows.push(cells);
        }
    }
    if rows.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let headers = rows.remove(0);
    Ok((headers, rows))
}

// ───────────────────────────── 导入 ─────────────────────────────

struct ParsedTxn {
    txn_date: String,
    direction: &'static str,
    amount_cents: i64,
    balance_cents: Option<i64>,
    counterparty: String,
    memo: String,
    bank_txn_no: String,
}

pub fn import_transactions(
    conn: &mut Connection,
    account_id: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<Value> {
    let _ = get_account_row(conn, account_id)?;
    let sha = sha256_hex(bytes);
    let existing: Option<(String, String)> = conn
        .query_row("SELECT id, filename FROM documents WHERE sha256 = ?1", params![sha], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    if let Some((doc_id, fname)) = existing {
        bail!("duplicate_file: 该文件已导入过（{}，文档 {}）", fname, doc_id);
    }

    let lower = filename.to_lowercase();
    let is_json = lower.ends_with(".json") || mime.contains("json");
    // 仅按扩展名 / 魔数判定 Excel；浏览器上传 CSV 时可能给 application/vnd.ms-excel，不能只看 mime
    let is_excel = lower.ends_with(".xlsx")
        || lower.ends_with(".xls")
        || bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04])
        || bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]);

    let (headers, rows) = if is_json {
        parse_json_rows(bytes)?
    } else if is_excel {
        parse_excel_rows(bytes, filename)?
    } else {
        let text = decode_text(bytes);
        let trimmed = text.trim_start_matches('\u{feff}').trim_start();
        if trimmed.starts_with('[') || trimmed.starts_with('{') {
            parse_json_rows(bytes)?
        } else {
            parse_csv_rows(&text)
        }
    };

    if headers.is_empty() {
        bail!("parse_error: 文件为空或缺少表头");
    }

    let norm_headers: Vec<String> = headers.iter().map(|h| norm_header(h)).collect();
    let cm = ColMap {
        date: find_cols(&norm_headers, DATE_SYN),
        direction: find_cols(&norm_headers, DIRECTION_SYN),
        amount: find_cols(&norm_headers, AMOUNT_SYN),
        debit: find_cols(&norm_headers, DEBIT_SYN),
        credit: find_cols(&norm_headers, CREDIT_SYN),
        balance: find_cols(&norm_headers, BALANCE_SYN),
        counterparty: find_cols(&norm_headers, COUNTERPARTY_SYN),
        memo: find_cols(&norm_headers, MEMO_SYN),
        bank_txn_no: find_cols(&norm_headers, TXNNO_SYN),
    };
    if cm.date.is_empty() {
        bail!("parse_error: 缺少日期列（支持 交易日期/记账日期/交易时间/日期/date/txn_date/入账日期）");
    }
    if cm.amount.is_empty() && cm.debit.is_empty() && cm.credit.is_empty() {
        bail!("parse_error: 缺少金额列（支持 交易金额/金额/发生额/amount/借方发生额/贷方发生额 等）");
    }

    let mut warnings: Vec<String> = Vec::new();
    let mut parsed: Vec<ParsedTxn> = Vec::new();
    let mut total_rows = 0usize;

    for (idx, row) in rows.iter().enumerate() {
        if row.iter().all(|c| c.trim().is_empty()) {
            continue;
        }
        total_rows += 1;
        let rownum = idx + 1;

        let date_raw = cell(row, &cm.date);
        let date = match parse_date(date_raw) {
            Some(d) => d,
            None => {
                warnings.push(format!("第 {} 行：日期无法识别「{}」，已跳过", rownum, date_raw));
                continue;
            }
        };

        let dir_raw = cell(row, &cm.direction);
        let mut direction: Option<&'static str> = if dir_raw.is_empty() { None } else { parse_direction(dir_raw) };
        if !dir_raw.is_empty() && direction.is_none() {
            warnings.push(format!("第 {} 行：方向「{}」无法识别，改用金额符号判断", rownum, dir_raw));
        }

        let amount_raw = cell(row, &cm.amount);
        let debit_raw = cell(row, &cm.debit);
        let credit_raw = cell(row, &cm.credit);
        let amount_opt: Option<i64>;

        if !amount_raw.is_empty() {
            match parse_money(amount_raw) {
                Some(v) => {
                    let neg = v < 0;
                    amount_opt = Some(v.abs());
                    if direction.is_none() {
                        if neg {
                            direction = Some("out");
                        } else {
                            direction = Some("in");
                            if dir_raw.is_empty() {
                                warnings.push(format!("第 {} 行：未提供方向，正数金额按「收入(in)」处理", rownum));
                            }
                        }
                    }
                }
                None => {
                    warnings.push(format!("第 {} 行：金额无法识别「{}」，已跳过", rownum, amount_raw));
                    continue;
                }
            }
        } else {
            let d = if debit_raw.is_empty() {
                0
            } else {
                match parse_money(debit_raw) {
                    Some(v) => v.abs(),
                    None => {
                        warnings.push(format!("第 {} 行：借方/支出金额无法识别「{}」，已跳过", rownum, debit_raw));
                        continue;
                    }
                }
            };
            let c = if credit_raw.is_empty() {
                0
            } else {
                match parse_money(credit_raw) {
                    Some(v) => v.abs(),
                    None => {
                        warnings.push(format!("第 {} 行：贷方/收入金额无法识别「{}」，已跳过", rownum, credit_raw));
                        continue;
                    }
                }
            };
            if d == 0 && c == 0 {
                warnings.push(format!("第 {} 行：金额为空或为 0，已跳过", rownum));
                continue;
            }
            if d > 0 && c > 0 {
                let net = c - d;
                if net == 0 {
                    warnings.push(format!("第 {} 行：借方=贷方，已跳过", rownum));
                    continue;
                }
                amount_opt = Some(net.abs());
                if direction.is_none() {
                    direction = Some(if net > 0 { "in" } else { "out" });
                }
            } else if d > 0 {
                amount_opt = Some(d);
                if direction.is_none() {
                    direction = Some("out");
                }
            } else {
                amount_opt = Some(c);
                if direction.is_none() {
                    direction = Some("in");
                }
            }
        }

        let amount = amount_opt.unwrap_or(0);
        if amount <= 0 {
            warnings.push(format!("第 {} 行：金额为 0，已跳过", rownum));
            continue;
        }
        let direction = direction.unwrap_or("in");

        let balance_raw = cell(row, &cm.balance);
        let balance_cents = if balance_raw.is_empty() {
            None
        } else {
            match parse_money(balance_raw) {
                Some(v) => Some(v),
                None => {
                    warnings.push(format!("第 {} 行：余额无法识别「{}」，按空处理", rownum, balance_raw));
                    None
                }
            }
        };

        let counterparty = cell(row, &cm.counterparty).to_string();
        let memo = cell(row, &cm.memo).to_string();
        let explicit_no = cell(row, &cm.bank_txn_no).to_string();
        let bank_txn_no = if !explicit_no.is_empty() {
            explicit_no
        } else {
            let bal = balance_cents.map(|v| v.to_string()).unwrap_or_default();
            let key = format!("{}|{}|{}|{}|{}|{}|{}|{}", account_id, date, direction, amount, bal, counterparty, memo, rownum);
            sha256_hex(key.as_bytes())[..16].to_string()
        };

        parsed.push(ParsedTxn {
            txn_date: date,
            direction,
            amount_cents: amount,
            balance_cents,
            counterparty,
            memo,
            bank_txn_no,
        });
    }

    let mime_out = if mime.trim().is_empty() { guess_mime(filename) } else { mime.trim().to_string() };
    let ts = now();
    let doc_id = new_id("doc_");
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO documents (id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json) \
         VALUES (?1, ?2, ?3, ?4, 'bank_statement', ?5, ?6, 'upload', ?7)",
        params![
            doc_id,
            sha,
            filename,
            mime_out,
            bytes.len() as i64,
            ts,
            json!({"account_id": account_id, "filename": filename, "rows": 0, "total_rows": total_rows}).to_string()
        ],
    )?;

    let mut imported = 0usize;
    let mut duplicates = 0usize;
    for p in &parsed {
        let id = new_id("btx_");
        let n = tx.execute(
            "INSERT OR IGNORE INTO bank_transactions \
             (id, account_id, txn_date, direction, amount_cents, balance_cents, counterparty, memo, bank_txn_no, source_doc_id, imported_at, matched_voucher_id, match_status, match_note) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,NULL,'unmatched','')",
            params![
                id,
                account_id,
                p.txn_date,
                p.direction,
                p.amount_cents,
                p.balance_cents,
                p.counterparty,
                p.memo,
                p.bank_txn_no,
                doc_id,
                ts
            ],
        )?;
        if n > 0 {
            imported += 1;
        } else {
            duplicates += 1;
        }
    }

    let meta = json!({
        "account_id": account_id,
        "filename": filename,
        "rows": imported,
        "total_rows": total_rows,
        "duplicates": duplicates,
        "warnings": warnings,
    });
    tx.execute("UPDATE documents SET meta_json = ?1 WHERE id = ?2", params![meta.to_string(), doc_id])?;
    append_event(
        &tx,
        "system",
        "bank.import",
        "bank_account",
        account_id,
        &json!({
            "document_id": doc_id,
            "filename": filename,
            "sha256": sha,
            "imported": imported,
            "duplicates": duplicates,
            "total_rows": total_rows,
        }),
    )?;
    tx.commit()?;

    Ok(json!({
        "document": {
            "id": doc_id,
            "sha256": sha,
            "filename": filename,
            "mime": mime_out,
            "kind": "bank_statement",
            "size_bytes": bytes.len(),
            "uploaded_at": ts,
            "meta": meta,
        },
        "document_id": doc_id,
        "imported": imported,
        "duplicates": duplicates,
        "total_rows": total_rows,
        "warnings": warnings,
    }))
}

// ───────────────────────────── 流水列表 ─────────────────────────────

fn txn_row_to_json(r: &rusqlite::Row<'_>) -> Value {
    json!({
        "id": r.get::<_, String>(0).unwrap_or_default(),
        "account_id": r.get::<_, String>(1).unwrap_or_default(),
        "txn_date": r.get::<_, String>(2).unwrap_or_default(),
        "direction": r.get::<_, String>(3).unwrap_or_default(),
        "amount_cents": r.get::<_, i64>(4).unwrap_or(0),
        "balance_cents": r.get::<_, Option<i64>>(5).unwrap_or(None),
        "counterparty": r.get::<_, String>(6).unwrap_or_default(),
        "memo": r.get::<_, String>(7).unwrap_or_default(),
        "bank_txn_no": r.get::<_, Option<String>>(8).unwrap_or(None),
        "source_doc_id": r.get::<_, Option<String>>(9).unwrap_or(None),
        "imported_at": r.get::<_, String>(10).unwrap_or_default(),
        "matched_voucher_id": r.get::<_, Option<String>>(11).unwrap_or(None),
        "match_status": r.get::<_, String>(12).unwrap_or_default(),
        "match_note": r.get::<_, String>(13).unwrap_or_default(),
        "voucher_no": r.get::<_, Option<String>>(14).unwrap_or(None),
        "voucher_summary": r.get::<_, Option<String>>(15).unwrap_or(None),
    })
}

const TXN_SELECT: &str = "SELECT t.id, t.account_id, t.txn_date, t.direction, t.amount_cents, t.balance_cents, t.counterparty, t.memo, t.bank_txn_no, t.source_doc_id, t.imported_at, t.matched_voucher_id, t.match_status, t.match_note, v.no, v.summary FROM bank_transactions t LEFT JOIN vouchers v ON v.id = t.matched_voucher_id";

pub fn list_transactions(conn: &Connection, account_id: Option<&str>, period: Option<&str>) -> Result<Vec<Value>> {
    let mut sql = String::from(TXN_SELECT);
    sql.push_str(" WHERE 1=1");
    let mut args: Vec<String> = Vec::new();
    if let Some(a) = account_id {
        if !a.trim().is_empty() {
            args.push(a.to_string());
            sql.push_str(&format!(" AND t.account_id = ?{}", args.len()));
        }
    }
    if let Some(p) = period {
        if !p.trim().is_empty() {
            args.push(p.trim().to_string());
            sql.push_str(&format!(" AND substr(t.txn_date, 1, 7) = ?{}", args.len()));
        }
    }
    sql.push_str(" ORDER BY t.txn_date DESC, t.rowid DESC");
    let mut stmt = conn.prepare(&sql)?;
    let mapped = stmt.query_map(rusqlite::params_from_iter(args.iter()), |r| Ok(txn_row_to_json(r)))?;
    let mut out = Vec::new();
    for r in mapped {
        out.push(r?);
    }
    Ok(out)
}

fn get_transaction_json(conn: &Connection, txn_id: &str) -> Result<Value> {
    let sql = format!("{} WHERE t.id = ?1", TXN_SELECT);
    conn.query_row(&sql, params![txn_id], |r| Ok(txn_row_to_json(r)))
        .optional()?
        .ok_or_else(|| anyhow!("txn_not_found: 流水不存在 {}", txn_id))
}

// ───────────────────────────── 匹配 ─────────────────────────────

struct TxnRow {
    id: String,
    account_id: String,
    txn_date: String,
    direction: String,
    amount_cents: i64,
    counterparty: String,
    memo: String,
    match_status: String,
    matched_voucher_id: Option<String>,
}

fn row_to_txn_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TxnRow> {
    Ok(TxnRow {
        id: r.get(0)?,
        account_id: r.get(1)?,
        txn_date: r.get(2)?,
        direction: r.get(3)?,
        amount_cents: r.get(4)?,
        counterparty: r.get(5)?,
        memo: r.get(6)?,
        match_status: r.get(7)?,
        matched_voucher_id: r.get(8)?,
    })
}

fn get_txn_row(conn: &Connection, txn_id: &str) -> Result<TxnRow> {
    conn.query_row(
        "SELECT id, account_id, txn_date, direction, amount_cents, counterparty, memo, match_status, matched_voucher_id FROM bank_transactions WHERE id = ?1",
        params![txn_id],
        row_to_txn_row,
    )
    .optional()?
    .ok_or_else(|| anyhow!("txn_not_found: 流水不存在 {}", txn_id))
}

#[derive(Clone)]
struct Candidate {
    voucher_id: String,
    no: String,
    date: String,
    summary: String,
    score: i64,
}

impl Candidate {
    fn to_json(&self) -> Value {
        json!({
            "voucher_id": self.voucher_id,
            "no": self.no,
            "date": self.date,
            "summary": self.summary,
            "score": self.score,
        })
    }
}

/// 公共关键词打分：对公户名/摘要 与 凭证 summary。
/// 规则：连续汉字公共片段（≥2 字）按长度累加（最长公共连续子串，极大片段）；字母数字 token（≥2）相同也按长度累加。
fn keyword_score(a: &str, b: &str) -> i64 {
    let mut score = 0i64;
    let runs = |s: &str| -> Vec<Vec<char>> {
        let mut out = Vec::new();
        let mut cur: Vec<char> = Vec::new();
        for c in s.chars() {
            if is_cjk(c) {
                cur.push(c);
            } else if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        }
        if !cur.is_empty() {
            out.push(cur);
        }
        out
    };
    let ra = runs(a);
    let rb = runs(b);
    let mut seen: HashSet<String> = HashSet::new();
    for x in &ra {
        for y in &rb {
            let n = x.len();
            let m = y.len();
            if n < 2 || m < 2 {
                continue;
            }
            let mut prev = vec![0usize; m + 1];
            let mut cur = vec![0usize; m + 1];
            for i in 1..=n {
                for j in 1..=m {
                    if x[i - 1] == y[j - 1] {
                        cur[j] = prev[j - 1] + 1;
                    } else {
                        cur[j] = 0;
                    }
                }
                for j in 1..=m {
                    let l = cur[j];
                    if l >= 2 {
                        let extend = i < n && j < m && x[i] == y[j];
                        if !extend {
                            let seg: String = x[i - l..i].iter().collect();
                            if seen.insert(seg) {
                                score += l as i64;
                            }
                        }
                    }
                }
                std::mem::swap(&mut prev, &mut cur);
            }
        }
    }
    let tokens = |s: &str| -> HashSet<String> {
        let mut set = HashSet::new();
        let mut cur = String::new();
        for c in s.chars() {
            if c.is_alphanumeric() && !is_cjk(c) {
                cur.push(c.to_ascii_lowercase());
            } else if cur.len() >= 2 {
                set.insert(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
        if cur.len() >= 2 {
            set.insert(cur);
        }
        set
    };
    let ta = tokens(a);
    let tb = tokens(b);
    for t in ta.intersection(&tb) {
        score += t.len() as i64;
    }
    score
}

/// 找候选凭证：已过账、日期相差 ≤7 天、该账户 ledger_code（含子科目）有金额方向一致的行，且未被其他流水占用。
fn txn_candidates(conn: &Connection, t: &TxnRow, ledger_code: &str) -> Result<Vec<Candidate>> {
    let pattern = format!("{}.%", ledger_code);
    let mut stmt = conn.prepare(
        "SELECT DISTINCT v.id, v.no, v.date, v.summary FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id \
         WHERE v.status = 'posted' \
           AND (l.account_code = ?1 OR l.account_code LIKE ?2) \
           AND ((?3 = 'in' AND l.debit_cents = ?4) OR (?3 = 'out' AND l.credit_cents = ?4)) \
           AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.matched_voucher_id = v.id AND b.id <> ?5) \
         ORDER BY v.date, v.no",
    )?;
    let mapped = stmt.query_map(
        params![ledger_code, pattern, t.direction, t.amount_cents, t.id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
    )?;
    let mut raw: Vec<(String, String, String, String)> = Vec::new();
    for r in mapped {
        raw.push(r?);
    }
    let t_date = NaiveDate::parse_from_str(&t.txn_date, "%Y-%m-%d").ok();
    let text_a = format!("{} {}", t.counterparty, t.memo);
    let mut out: Vec<Candidate> = Vec::new();
    for (id, no, date, summary) in raw {
        let v_date = NaiveDate::parse_from_str(&date, "%Y-%m-%d").ok();
        match (t_date, v_date) {
            (Some(a), Some(b)) => {
                if (a - b).num_days().abs() > 7 {
                    continue;
                }
            }
            _ => continue,
        }
        let score = keyword_score(&text_a, &summary);
        out.push(Candidate { voucher_id: id, no, date, summary, score });
    }
    out.sort_by(|a, b| b.score.cmp(&a.score).then(a.date.cmp(&b.date)).then(a.no.cmp(&b.no)));
    Ok(out)
}

pub fn auto_match(conn: &mut Connection, account_id: &str, period: Option<&str>) -> Result<Value> {
    let acct = get_account_row(conn, account_id)?;
    let txns: Vec<TxnRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, account_id, txn_date, direction, amount_cents, counterparty, memo, match_status, matched_voucher_id \
             FROM bank_transactions WHERE account_id = ?1 AND match_status = 'unmatched' ORDER BY txn_date, rowid",
        )?;
        let mapped = stmt.query_map(params![account_id], row_to_txn_row)?;
        let mut v = Vec::new();
        for r in mapped {
            v.push(r?);
        }
        v
    };
    let txns: Vec<TxnRow> = match period {
        Some(p) if !p.trim().is_empty() => {
            let prefix = format!("{}-", p.trim());
            txns.into_iter().filter(|t| t.txn_date.starts_with(&prefix)).collect()
        }
        _ => txns,
    };

    let tx = conn.transaction()?;
    let mut matched = 0usize;
    let mut ambiguous = 0usize;
    let mut unmatched = 0usize;
    let mut results: Vec<Value> = Vec::new();

    for t in &txns {
        let cands = txn_candidates(&tx, t, &acct.ledger_code)?;
        let chosen: Option<Candidate> = if cands.len() == 1 {
            Some(cands[0].clone())
        } else if cands.len() > 1 && cands[0].score > cands[1].score && cands[0].score > 0 {
            Some(cands[0].clone())
        } else {
            None
        };
        let candidates_json: Vec<Value> = cands.iter().map(|c| c.to_json()).collect();
        if let Some(c) = chosen {
            tx.execute(
                "UPDATE bank_transactions SET match_status = 'matched', matched_voucher_id = ?1, match_note = 'auto' WHERE id = ?2",
                params![c.voucher_id, t.id],
            )?;
            append_event(
                &tx,
                "system",
                "bank.match",
                "bank_transaction",
                &t.id,
                &json!({"voucher_id": c.voucher_id, "voucher_no": c.no, "mode": "auto", "score": c.score}),
            )?;
            matched += 1;
            results.push(json!({
                "txn_id": t.id,
                "matched_voucher_id": c.voucher_id,
                "voucher_no": c.no,
                "candidates": candidates_json,
            }));
        } else {
            if cands.len() > 1 {
                ambiguous += 1;
            } else {
                unmatched += 1;
            }
            results.push(json!({
                "txn_id": t.id,
                "matched_voucher_id": Value::Null,
                "voucher_no": Value::Null,
                "candidates": candidates_json,
            }));
        }
    }
    tx.commit()?;

    Ok(json!({
        "matched": matched,
        "ambiguous": ambiguous,
        "unmatched": unmatched,
        "total": txns.len(),
        "results": results,
    }))
}

pub fn match_candidates(conn: &Connection, txn_id: &str) -> Result<Vec<Value>> {
    let t = get_txn_row(conn, txn_id)?;
    let acct = get_account_row(conn, &t.account_id)?;
    let cands = txn_candidates(conn, &t, &acct.ledger_code)?;
    Ok(cands.iter().map(|c| c.to_json()).collect())
}

pub fn manual_match(conn: &mut Connection, txn_id: &str, voucher_id: &str, actor: &str) -> Result<Value> {
    let t = get_txn_row(conn, txn_id)?;
    let acct = get_account_row(conn, &t.account_id)?;
    if t.match_status == "matched" && t.matched_voucher_id.as_deref() == Some(voucher_id) {
        bail!("already_matched: 该流水已匹配到此凭证");
    }
    let v: Option<(String, String)> = conn
        .query_row("SELECT no, status FROM vouchers WHERE id = ?1", params![voucher_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let (vno, vstatus) = v.ok_or_else(|| anyhow!("voucher_not_found: 凭证不存在 {}", voucher_id))?;
    if vstatus != "posted" {
        bail!("voucher_not_posted: 凭证 {} 当前状态为 {}，仅已过账凭证可匹配", vno, vstatus);
    }
    let taken: Option<String> = conn
        .query_row(
            "SELECT id FROM bank_transactions WHERE matched_voucher_id = ?1 AND id <> ?2 LIMIT 1",
            params![voucher_id, t.id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(other) = taken {
        bail!("voucher_taken: 凭证 {} 已被流水 {} 匹配，请先解除", vno, other);
    }

    let pattern = format!("{}.%", acct.ledger_code);
    let (debit_sum, credit_sum): (i64, i64) = conn.query_row(
        "SELECT COALESCE(SUM(CASE WHEN ?3 = 'in' THEN l.debit_cents ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN ?3 = 'out' THEN l.credit_cents ELSE 0 END), 0) \
         FROM voucher_lines l WHERE l.voucher_id = ?1 AND (l.account_code = ?2 OR l.account_code LIKE ?4)",
        params![voucher_id, acct.ledger_code, t.direction, pattern],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let bank_amount = if t.direction == "in" { debit_sum } else { credit_sum };
    if bank_amount != t.amount_cents {
        let side = if t.direction == "in" { "借方(收入)" } else { "贷方(支出)" };
        bail!(
            "match_mismatch: 流水 {} 分（{}）与凭证 {} 的银行行{} {} 分不一致",
            t.amount_cents,
            if t.direction == "in" { "收入" } else { "支出" },
            vno,
            side,
            bank_amount
        );
    }

    let prev = t.matched_voucher_id.clone();
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE bank_transactions SET match_status = 'matched', matched_voucher_id = ?1, match_note = 'manual' WHERE id = ?2",
        params![voucher_id, t.id],
    )?;
    append_event(
        &tx,
        actor,
        "bank.match",
        "bank_transaction",
        &t.id,
        &json!({
            "voucher_id": voucher_id,
            "voucher_no": vno,
            "mode": "manual",
            "previous_voucher_id": prev,
        }),
    )?;
    tx.commit()?;
    get_transaction_json(conn, txn_id)
}

pub fn unmatch(conn: &mut Connection, txn_id: &str, actor: &str) -> Result<Value> {
    let t = get_txn_row(conn, txn_id)?;
    let prev = t.matched_voucher_id.clone();
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE bank_transactions SET matched_voucher_id = NULL, match_status = 'unmatched', match_note = '' WHERE id = ?1",
        params![txn_id],
    )?;
    append_event(
        &tx,
        actor,
        "bank.unmatch",
        "bank_transaction",
        txn_id,
        &json!({"previous_voucher_id": prev, "previous_status": t.match_status}),
    )?;
    tx.commit()?;
    get_transaction_json(conn, txn_id)
}

pub fn ignore_transaction(conn: &mut Connection, txn_id: &str, note: &str) -> Result<Value> {
    let t = get_txn_row(conn, txn_id)?;
    if t.match_status != "unmatched" {
        bail!("invalid_state: 仅未匹配（unmatched）的流水可忽略，当前状态 {}", t.match_status);
    }
    let note = note.trim();
    conn.execute(
        "UPDATE bank_transactions SET match_status = 'ignored', match_note = ?1 WHERE id = ?2",
        params![note, txn_id],
    )?;
    append_event(conn, "user", "bank.ignore", "bank_transaction", txn_id, &json!({"note": note}))?;
    get_transaction_json(conn, txn_id)
}

// ───────────────────────────── 对账 ─────────────────────────────

pub fn reconciliation(
    conn: &mut Connection,
    account_id: &str,
    period: &str,
    statement_balance_cents: Option<i64>,
) -> Result<Value> {
    let period = period.trim();
    let valid_period = period.len() == 7
        && period.as_bytes()[4] == b'-'
        && period[0..4].chars().all(|c| c.is_ascii_digit())
        && period[5..7].chars().all(|c| c.is_ascii_digit())
        && period[5..7].parse::<u32>().map(|m| (1..=12).contains(&m)).unwrap_or(false);
    if !valid_period {
        bail!("invalid_period: 期间格式应为 YYYY-MM（收到 {}）", period);
    }
    let acct = get_account_row(conn, account_id)?;
    let end = month_end(period);
    let pattern = format!("{}.%", acct.ledger_code);

    // 1) 账面余额（截至月末）
    let ledger_balance = ledger_balance_of(conn, &acct.ledger_code, Some(&end))?;

    // 2) 银行对账单余额
    let statement: i64 = match statement_balance_cents {
        Some(v) => v,
        None => {
            let last: Option<i64> = conn
                .query_row(
                    "SELECT balance_cents FROM bank_transactions WHERE account_id = ?1 AND txn_date <= ?2 AND balance_cents IS NOT NULL ORDER BY txn_date DESC, rowid DESC LIMIT 1",
                    params![account_id, end],
                    |r| r.get(0),
                )
                .optional()?;
            match last {
                Some(v) => v,
                None => {
                    let net: i64 = conn.query_row(
                        "SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount_cents ELSE -amount_cents END), 0) FROM bank_transactions WHERE account_id = ?1 AND txn_date <= ?2",
                        params![account_id, end],
                        |r| r.get(0),
                    )?;
                    acct.opening_cents + net
                }
            }
        }
    };

    // 3) 银行已记、企业未记（unmatched，截至月末）
    let bank_rows: Vec<(String, String, i64, String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, txn_date, amount_cents, direction, counterparty, memo FROM bank_transactions \
             WHERE account_id = ?1 AND match_status = 'unmatched' AND txn_date <= ?2 ORDER BY txn_date, rowid",
        )?;
        let mapped = stmt.query_map(params![account_id, end], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })?;
        let mut v = Vec::new();
        for r in mapped {
            v.push(r?);
        }
        v
    };
    let mut bank_side: Vec<Value> = Vec::new();
    let mut bank_in = 0i64;
    let mut bank_out = 0i64;
    for (id, date, amount, direction, cp, memo) in &bank_rows {
        if direction == "in" {
            bank_in += *amount;
        } else {
            bank_out += *amount;
        }
        bank_side.push(json!({
            "txn_id": id,
            "date": date,
            "amount_cents": amount,
            "direction": direction,
            "counterparty": cp,
            "memo": memo,
        }));
    }

    // 4) 企业已记、银行未记（period 当月已过账凭证，含该银行科目行，且未被任何流水匹配）
    let book_rows: Vec<(String, String, String, String, i64, i64, i64)> = {
        let mut stmt = conn.prepare(
            "SELECT v.id, v.no, v.date, v.summary, l.debit_cents, l.credit_cents, l.line_no \
             FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id \
             WHERE v.status = 'posted' AND v.period = ?1 \
               AND (l.account_code = ?2 OR l.account_code LIKE ?3) \
               AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.matched_voucher_id = v.id) \
             ORDER BY v.date, v.seq, l.line_no",
        )?;
        let mapped = stmt.query_map(params![period, acct.ledger_code, pattern], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
        })?;
        let mut v = Vec::new();
        for r in mapped {
            v.push(r?);
        }
        v
    };
    let mut book_side: Vec<Value> = Vec::new();
    let mut book_in = 0i64;
    let mut book_out = 0i64;
    for (vid, no, date, summary, debit, credit, line_no) in &book_rows {
        if *debit > 0 {
            book_in += *debit;
            book_side.push(json!({
                "voucher_id": vid, "no": no, "date": date, "amount_cents": debit,
                "direction": "in", "summary": summary, "line_no": line_no,
            }));
        }
        if *credit > 0 {
            book_out += *credit;
            book_side.push(json!({
                "voucher_id": vid, "no": no, "date": date, "amount_cents": credit,
                "direction": "out", "summary": summary, "line_no": line_no,
            }));
        }
    }

    let adjusted_book = ledger_balance + bank_in - bank_out;
    let adjusted_bank = statement + book_in - book_out;
    let difference = adjusted_bank - adjusted_book;
    let reconciled = difference == 0;
    let note = format!(
        "账面余额 {} 分，对账单余额 {} 分；银行已记企业未记 {} 笔（收 {} / 付 {}）；企业已记银行未记 {} 笔（收 {} / 付 {}）；调整后银行 {} 分，调整后账面 {} 分，差额 {} 分",
        ledger_balance,
        statement,
        bank_side.len(),
        bank_in,
        bank_out,
        book_side.len(),
        book_in,
        book_out,
        adjusted_bank,
        adjusted_book,
        difference
    );
    let detail = json!({
        "bank_side": bank_side,
        "book_side": book_side,
        "note": note,
    });

    let ts = now();
    let rec_id = new_id("rec_");
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO bank_reconciliations \
         (id, account_id, period, statement_balance_cents, ledger_balance_cents, adjusted_bank_cents, adjusted_book_cents, difference_cents, detail_json, created_at) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) \
         ON CONFLICT(account_id, period) DO UPDATE SET \
           statement_balance_cents = excluded.statement_balance_cents, \
           ledger_balance_cents = excluded.ledger_balance_cents, \
           adjusted_bank_cents = excluded.adjusted_bank_cents, \
           adjusted_book_cents = excluded.adjusted_book_cents, \
           difference_cents = excluded.difference_cents, \
           detail_json = excluded.detail_json, \
           created_at = excluded.created_at",
        params![
            rec_id,
            account_id,
            period,
            statement,
            ledger_balance,
            adjusted_bank,
            adjusted_book,
            difference,
            detail.to_string(),
            ts
        ],
    )?;
    append_event(
        &tx,
        "system",
        "bank.reconcile",
        "bank_account",
        account_id,
        &json!({
            "period": period,
            "statement_balance_cents": statement,
            "ledger_balance_cents": ledger_balance,
            "adjusted_bank_cents": adjusted_bank,
            "adjusted_book_cents": adjusted_book,
            "difference_cents": difference,
            "reconciled": reconciled,
        }),
    )?;
    tx.commit()?;

    let mut out = get_reconciliation(conn, account_id, period)?.ok_or_else(|| anyhow!("reconcile_failed: 对账结果保存失败"))?;
    out["saved"] = json!(true);
    Ok(out)
}

pub fn get_reconciliation(conn: &Connection, account_id: &str, period: &str) -> Result<Option<Value>> {
    let row: Option<(String, String, String, i64, i64, i64, i64, i64, String, String)> = conn
        .query_row(
            "SELECT id, account_id, period, statement_balance_cents, ledger_balance_cents, adjusted_bank_cents, adjusted_book_cents, difference_cents, detail_json, created_at \
             FROM bank_reconciliations WHERE account_id = ?1 AND period = ?2",
            params![account_id, period],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()?;
    let (id, account_id, period, statement, ledger, adj_bank, adj_book, diff, detail_json, created_at) = match row {
        Some(x) => x,
        None => return Ok(None),
    };
    let detail: Value = serde_json::from_str(&detail_json).unwrap_or_else(|_| json!({}));
    let bank_side = detail.get("bank_side").cloned().unwrap_or_else(|| json!([]));
    let book_side = detail.get("book_side").cloned().unwrap_or_else(|| json!([]));
    let note = detail.get("note").and_then(|v| v.as_str()).unwrap_or("").to_string();
    Ok(Some(json!({
        "id": id,
        "account_id": account_id,
        "period": period,
        "statement_balance_cents": statement,
        "ledger_balance_cents": ledger,
        "adjusted_bank_cents": adj_bank,
        "adjusted_book_cents": adj_book,
        "difference_cents": diff,
        "reconciled": diff == 0,
        "bank_side": bank_side,
        "book_side": book_side,
        "note": note,
        "saved": true,
        "created_at": created_at,
    })))
}

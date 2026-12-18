//! 备份 / 恢复 / 导出（JSON、CSV zip、Beancount）。
use crate::db::{append_event, now, verify_event_chain};
use crate::ledger;
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub fn backups_dir(data_dir: &Path) -> PathBuf {
    let d = data_dir.join("backups");
    let _ = std::fs::create_dir_all(&d);
    d
}

fn value_ref_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
        ValueRef::Blob(b) => json!({"base64": base64::engine::general_purpose::STANDARD.encode(b)}),
        _ => Value::Null,
    }
}

/// 通用表转 JSON（表名由调用方白名单给出）。
pub fn dump_table(conn: &Connection, table: &str) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(&format!("SELECT * FROM {}", table))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let mut obj = serde_json::Map::new();
        for (i, c) in cols.iter().enumerate() { obj.insert(c.clone(), value_ref_json(r.get_ref(i)?)); }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

const DUMP_TABLES: &[&str] = &[
    "companies", "accounts", "periods", "vouchers", "voucher_lines", "events", "proposals", "proposal_versions",
    "policies", "documents", "invoices", "invoice_verifications", "tax_obligations", "conversations", "messages",
    "tool_calls", "ai_runs", "bank_accounts", "bank_transactions", "bank_reconciliations", "tax_packets", "receipts",
    "flows", "fixed_assets", "depreciation_entries", "prepaid_items", "amortization_entries", "employees",
    "payroll_runs", "budgets",
];

fn counts(conn: &Connection) -> Value {
    let q = |t: &str| -> i64 { conn.query_row(&format!("SELECT COUNT(*) FROM {}", t), [], |r| r.get(0)).unwrap_or(0) };
    json!({
        "accounts": q("accounts"), "vouchers": q("vouchers"), "voucher_lines": q("voucher_lines"),
        "proposals": q("proposals"), "invoices": q("invoices"), "documents": q("documents"),
        "bank_transactions": q("bank_transactions"), "tax_packets": q("tax_packets"), "receipts": q("receipts"),
        "fixed_assets": q("fixed_assets"), "payroll_runs": q("payroll_runs"), "events": q("events"),
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

fn zip_opts() -> zip::write::SimpleFileOptions {
    zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)
}

/// 生成一份 zip 备份：ai-ledger.db（VACUUM INTO 的一致性快照）+ manifest.json + data/*.json。
pub fn create_backup(conn: &Connection, data_dir: &Path) -> Result<Value> {
    let dir = backups_dir(data_dir);
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut name = format!("ai-ledger-backup-{}.zip", stamp);
    let mut n = 1;
    while dir.join(&name).exists() { name = format!("ai-ledger-backup-{}-{}.zip", stamp, n); n += 1; }
    let path = dir.join(&name);
    let tmp = dir.join(format!(".tmp-{}.db", uuid::Uuid::new_v4().simple()));
    conn.execute("VACUUM INTO ?1", params![tmp.to_str().unwrap_or("")]).map_err(|e| anyhow!("backup_failed: VACUUM INTO 失败 {}", e))?;
    let db_bytes = std::fs::read(&tmp)?;
    let db_sha = sha256_hex(&db_bytes);
    let chain_ok = verify_event_chain(conn).unwrap_or(false);
    let manifest = json!({
        "format": "ai-ledger-backup-v1", "created_at": now(), "app_version": env!("CARGO_PKG_VERSION"),
        "db_sha256": db_sha, "db_size_bytes": db_bytes.len(), "counts": counts(conn), "audit_chain_ok": chain_ok,
    });
    let file = std::fs::File::create(&path)?;
    let mut zw = zip::ZipWriter::new(file);
    zw.start_file("ai-ledger.db", zip_opts())?;
    zw.write_all(&db_bytes)?;
    zw.start_file("manifest.json", zip_opts())?;
    zw.write_all(serde_json::to_string_pretty(&manifest)?.as_bytes())?;
    if let Ok(rd) = std::fs::read_dir(data_dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) == Some("json") {
                if let Some(fname) = p.file_name().and_then(|s| s.to_str()) {
                    zw.start_file(format!("data/{}", fname), zip_opts())?;
                    zw.write_all(&std::fs::read(&p).unwrap_or_default())?;
                }
            }
        }
    }
    zw.finish()?;
    let _ = std::fs::remove_file(&tmp);
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) as i64;
    append_event(conn, "system", "backup.create", "backup", &name, &json!({"db_sha256": db_sha, "size_bytes": size, "counts": manifest["counts"]}))?;
    Ok(json!({"file": name, "path": path.to_string_lossy(), "size_bytes": size, "created_at": manifest["created_at"], "db_sha256": db_sha, "counts": manifest["counts"], "audit_chain_ok": chain_ok}))
}

pub fn list_backups(data_dir: &Path) -> Result<Vec<Value>> {
    let dir = backups_dir(data_dir);
    let mut out = Vec::new();
    let rd = std::fs::read_dir(&dir)?;
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("zip") { continue; }
        let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();
        let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) as i64;
        let modified = std::fs::metadata(&p).ok().and_then(|m| m.modified().ok()).map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%Y-%m-%dT%H:%M:%S%:z").to_string()).unwrap_or_default();
        let mut manifest = Value::Null;
        if let Ok(f) = std::fs::File::open(&p) {
            if let Ok(mut z) = zip::ZipArchive::new(f) {
                if let Ok(mut mf) = z.by_name("manifest.json") {
                    let mut s = String::new();
                    if mf.read_to_string(&mut s).is_ok() { manifest = serde_json::from_str(&s).unwrap_or(Value::Null); }
                }
            }
        }
        out.push(json!({"file": fname, "size_bytes": size, "modified_at": modified, "manifest": manifest}));
    }
    out.sort_by(|a, b| b["file"].as_str().unwrap_or("").cmp(a["file"].as_str().unwrap_or("")));
    Ok(out)
}

/// 从 zip 备份恢复（校验 sha256 + integrity_check + 审计链；恢复前先自动做一份 pre-restore 备份）。
pub fn restore_backup(conn: &mut Connection, data_dir: &Path, filename: &str) -> Result<Value> {
    if filename.contains('/') || filename.contains("\\") || filename.contains("..") || !filename.ends_with(".zip") {
        bail!("invalid_arguments: 备份文件名不合法");
    }
    let path = backups_dir(data_dir).join(filename);
    if !path.exists() { bail!("backup_not_found: 备份文件不存在 {}", filename); }
    let mut zipf = zip::ZipArchive::new(std::fs::File::open(&path)?)?;
    let manifest: Value = { let mut mf = zipf.by_name("manifest.json").map_err(|_| anyhow!("backup_invalid: 缺少 manifest.json"))?; let mut s = String::new(); mf.read_to_string(&mut s)?; serde_json::from_str(&s).unwrap_or(Value::Null) };
    let mut db_bytes = Vec::new();
    { let mut f = zipf.by_name("ai-ledger.db").map_err(|_| anyhow!("backup_invalid: 缺少 ai-ledger.db"))?; f.read_to_end(&mut db_bytes)?; }
    let expect = manifest["db_sha256"].as_str().unwrap_or("");
    if expect.is_empty() || sha256_hex(&db_bytes) != expect { bail!("backup_corrupt: 备份数据库 sha256 校验失败"); }
    let tmp = backups_dir(data_dir).join(format!(".restore-{}.db", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, &db_bytes)?;
    let result = (|| -> Result<Value> {
        let src = Connection::open(&tmp)?;
        let integrity: String = src.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap_or_default();
        if integrity != "ok" { bail!("backup_corrupt: integrity_check = {}", integrity); }
        let chain_ok = verify_event_chain(&src)?;
        if !chain_ok { bail!("backup_corrupt: 备份中的审计哈希链校验失败"); }
        let src_counts = counts(&src);
        let pre = create_backup(conn, data_dir).ok();
        let pre_name = pre.and_then(|v| v["file"].as_str().map(|s| s.to_string()));
        {
            let backup = rusqlite::backup::Backup::new(&src, conn)?;
            backup.run_to_completion(200, std::time::Duration::from_millis(5), None)?;
        }
        drop(src);
        append_event(conn, "user", "backup.restore", "backup", filename, &json!({"pre_restore_backup": pre_name, "db_sha256": expect}))?;
        Ok(json!({"ok": true, "restored_from": filename, "pre_restore_backup": pre_name, "counts": src_counts, "audit_chain_ok": true}))
    })();
    let _ = std::fs::remove_file(&tmp);
    result
}

// ───────────────────────────── 导出 ─────────────────────────────

pub fn export_json(conn: &Connection) -> Result<String> {
    let mut root = serde_json::Map::new();
    root.insert("format".into(), json!("ai-ledger-export-v1"));
    root.insert("exported_at".into(), json!(now()));
    for t in DUMP_TABLES {
        root.insert(t.to_string(), json!(dump_table(conn, t)?));
    }
    Ok(serde_json::to_string_pretty(&Value::Object(root))?)
}

fn csv_cell(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else { s.to_string() }
}

fn csv_value(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => csv_cell(s),
        other => csv_cell(&other.to_string()),
    }
}

/// 把一张表的 JSON 行转 CSV 文本（带 BOM）。
pub fn table_csv(conn: &Connection, table: &str) -> Result<String> {
    let rows = dump_table(conn, table)?;
    if rows.is_empty() { return Ok("\u{feff}".to_string()); }
    let cols: Vec<String> = rows[0].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    let mut out = String::from("\u{feff}");
    out.push_str(&cols.iter().map(|c| csv_cell(c)).collect::<Vec<_>>().join(","));
    out.push_str("\r\n");
    for r in rows {
        let line: Vec<String> = cols.iter().map(|c| csv_value(r.get(c).unwrap_or(&Value::Null))).collect();
        out.push_str(&line.join(","));
        out.push_str("\r\n");
    }
    Ok(out)
}

pub fn export_csv_zip(conn: &Connection) -> Result<Vec<u8>> {
    let tables = ["accounts", "vouchers", "voucher_lines", "invoices", "bank_transactions", "fixed_assets", "payroll_runs", "tax_obligations", "receipts", "events"];
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        for t in tables {
            zw.start_file(format!("{}.csv", t), zip_opts())?;
            zw.write_all(table_csv(conn, t)?.as_bytes())?;
        }
        // 试算平衡（截至最后一个期间月末）
        let last_period: Option<String> = conn.query_row("SELECT MAX(period) FROM periods", [], |r| r.get(0)).ok();
        let mut tb_csv = String::from("\u{feff}code,name,category,debit_cents,credit_cents,balance_cents\r\n");
        if let Some(p) = last_period { if let Ok(tb) = ledger::trial_balance(conn, &ledger::month_end(&p)) {
            for r in tb.rows { tb_csv.push_str(&format!("{},{},{},{},{},{}\r\n", csv_cell(&r.code), csv_cell(&r.name), csv_cell(&r.category), r.debit_cents, r.credit_cents, r.balance_cents)); }
        } }
        zw.start_file("trial_balance.csv", zip_opts())?;
        zw.write_all(tb_csv.as_bytes())?;
        zw.finish()?;
    }
    Ok(buf.into_inner())
}

fn beancount_account(code: &str, category: &str) -> String {
    let root = match category { "asset" => "Assets", "liability" => "Liabilities", "equity" => "Equity", "revenue" => "Income", "expense" | "profit_loss" | "cost" => "Expenses", _ => "Expenses" };
    let norm: String = code.chars().map(|c| if c == '.' { '-' } else { c }).collect();
    format!("{}:Acc{}", root, norm)
}

/// Beancount 导出：所有已过账/已冲销凭证逐张转 txn（借贷按符号表示，保证平衡）。
pub fn export_beancount(conn: &Connection) -> Result<String> {
    let map = ledger::account_map(conn)?;
    let company: String = conn.query_row("SELECT name FROM companies WHERE id = 1", [], |r| r.get(0)).unwrap_or_default();
    let vouchers = ledger::list_vouchers(conn, None, 100000)?;
    let mut out = String::new();
    out.push_str("; AI 账房 Beancount 导出\n");
    out.push_str(&format!("; 公司：{}\n", company));
    out.push_str(&format!("; 生成时间：{}\n", now()));
    out.push_str("; 说明：按凭证逐张导出；金额单位元；科目代码 → Beancount 账户名见 open 注释。\n\n");
    out.push_str(&format!("option \"title\" \"{}\"\n", company.replace('"', "'")));
    out.push_str("option \"operating_currency\" \"CNY\"\n\n");
    let mut opened: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut body = String::new();
    let mut sorted = vouchers.clone();
    sorted.sort_by(|a, b| a.date.cmp(&b.date).then(a.seq.cmp(&b.seq)));
    let mut count = 0;
    for v in &sorted {
        if v.status != "posted" && v.status != "reversed" { continue; }
        let mut lines_out = String::new();
        let mut sum = 0i64;
        for l in &v.lines {
            let top = l.account.split('.').next().unwrap_or(&l.account).to_string();
            let cat = map.get(&top).map(|a| a.category.as_str()).unwrap_or("expense");
            let name = map.get(&l.account).map(|a| a.name.clone()).unwrap_or_else(|| l.account.clone());
            let acct = beancount_account(&l.account, cat);
            if opened.insert(acct.clone()) {
                // open 指令稍后统一输出
            }
            let signed = l.debit_cents - l.credit_cents;
            sum += signed;
            lines_out.push_str(&format!("  {}  {:.2} CNY\n", acct, signed as f64 / 100.0));
            let _ = name;
        }
        if sum != 0 { bail!("export_failed: 凭证 {} 借贷不平衡，无法导出 Beancount", v.no); }
        body.push_str(&format!("{} * \"{} {} {}\"\n", v.date, v.no, v.status, v.summary.replace('"', "'")));
        body.push_str(&lines_out);
        body.push('\n');
        count += 1;
    }
    let mut opens = String::new();
    for acct in &opened {
        opens.push_str(&format!("2020-01-01 open {}\n", acct));
    }
    // 账户注释（代码 → 中文名）
    let mut legend = String::from("; 科目对照：\n");
    for (code, a) in &map {
        let cat = a.category.as_str();
        let acct = beancount_account(code, cat);
        if opened.contains(&acct) { legend.push_str(&format!(";   {} = {} {}\n", acct, code, a.name)); }
    }
    out.push_str(&legend);
    out.push('\n');
    out.push_str(&opens);
    out.push('\n');
    out.push_str(&body);
    out.push_str(&format!("; 共 {} 张凭证\n", count));
    Ok(out)
}

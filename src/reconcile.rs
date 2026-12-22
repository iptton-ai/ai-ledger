//! 代账对账（税种级）：记录账房测算金额与代账申报金额的差异。
//! 金额一律「分」整数；同一 (period, tax_type) 唯一，重复保存走 upsert；所有写操作写 events 审计链。
use crate::db::{append_event, now};
use crate::ledger::parse_period;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

const COLS: &str = "id, period, tax_type, plugin_amount_cents, accountant_amount_cents, note, created_at, updated_at";

/// 建表（幂等）。lead 在 db 初始化时调用；各读写函数内部也会兜底调用，避免漏接线时报错。
pub fn ensure_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS tax_reconciliations (
            id TEXT PRIMARY KEY,
            period TEXT NOT NULL,
            tax_type TEXT NOT NULL,
            plugin_amount_cents INTEGER NOT NULL DEFAULT 0,
            accountant_amount_cents INTEGER NOT NULL DEFAULT 0,
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(period, tax_type)
        );
        CREATE INDEX IF NOT EXISTS idx_tax_reconciliations_period ON tax_reconciliations(period);",
    )?;
    Ok(())
}

fn check_period(period: &str) -> Result<()> {
    if parse_period(period).is_none() {
        bail!("invalid_arguments: period 格式应为 YYYY-MM（月份 01–12）");
    }
    Ok(())
}

fn row_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let plugin: i64 = r.get(3)?;
    let accountant: i64 = r.get(4)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "period": r.get::<_, String>(1)?,
        "tax_type": r.get::<_, String>(2)?,
        "plugin_amount_cents": plugin,
        "accountant_amount_cents": accountant,
        "diff_cents": plugin - accountant,
        "note": r.get::<_, String>(5)?,
        "created_at": r.get::<_, String>(6)?,
        "updated_at": r.get::<_, String>(7)?,
    }))
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<Value>> {
    ensure_schema(conn)?;
    let sql = format!("SELECT {} FROM tax_reconciliations WHERE id = ?1", COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![id], row_json)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

/// 列表：可按 period（YYYY-MM）过滤；不过滤时按期间倒序 + 税种排序。
pub fn list(conn: &Connection, period: Option<&str>) -> Result<Vec<Value>> {
    ensure_schema(conn)?;
    let mut out = Vec::new();
    match period {
        Some(p) => {
            check_period(p)?;
            let sql = format!("SELECT {} FROM tax_reconciliations WHERE period = ?1 ORDER BY tax_type ASC", COLS);
            let mut stmt = conn.prepare(&sql)?;
            for r in stmt.query_map(params![p], row_json)? {
                out.push(r?);
            }
        }
        None => {
            let sql = format!("SELECT {} FROM tax_reconciliations ORDER BY period DESC, tax_type ASC", COLS);
            let mut stmt = conn.prepare(&sql)?;
            for r in stmt.query_map([], row_json)? {
                out.push(r?);
            }
        }
    }
    Ok(out)
}

fn cents_field(input: &Value, key: &str) -> Result<i64> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(0),
        Some(v) => v
            .as_i64()
            .ok_or_else(|| anyhow!("invalid_arguments: {} 必须为整数分", key)),
    }
}

/// 按 (period, tax_type) upsert。body: `{period, tax_type, plugin_amount_cents, accountant_amount_cents, note?}`。
/// note 缺省时：新增记空串；更新保留原备注（显式传 "" 才清空）。返回含 diff_cents 的记录。
pub fn save(conn: &Connection, input: &Value, actor: &str) -> Result<Value> {
    ensure_schema(conn)?;
    if !input.is_object() {
        bail!("invalid_arguments: 请求体必须为 JSON 对象");
    }
    let period = input
        .get("period")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
    if period.is_empty() {
        bail!("invalid_arguments: period 必填（YYYY-MM）");
    }
    check_period(period)?;
    let tax_type = input
        .get("tax_type")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
    if tax_type.is_empty() {
        bail!("invalid_arguments: tax_type 必填");
    }
    let plugin = cents_field(input, "plugin_amount_cents")?;
    let accountant = cents_field(input, "accountant_amount_cents")?;
    if plugin < 0 || accountant < 0 {
        bail!("invalid_arguments: 金额不能为负");
    }
    let note_input = input.get("note");
    if let Some(v) = note_input {
        if !v.is_null() && !v.is_string() {
            bail!("invalid_arguments: note 必须为字符串");
        }
    }

    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT id, note FROM tax_reconciliations WHERE period = ?1 AND tax_type = ?2",
            params![period, tax_type],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let ts = now();
    let (id, created) = match existing {
        Some((id, old_note)) => {
            let note = match note_input {
                Some(Value::String(s)) => s.clone(),
                _ => old_note,
            };
            conn.execute(
                "UPDATE tax_reconciliations SET plugin_amount_cents = ?1, accountant_amount_cents = ?2, note = ?3, updated_at = ?4 WHERE id = ?5",
                params![plugin, accountant, note, ts, id],
            )?;
            (id, false)
        }
        None => {
            let note = match note_input {
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            };
            let id = format!("rec_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            conn.execute(
                "INSERT INTO tax_reconciliations (id, period, tax_type, plugin_amount_cents, accountant_amount_cents, note, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
                params![id, period, tax_type, plugin, accountant, note, ts],
            )?;
            (id, true)
        }
    };
    let diff = plugin - accountant;
    append_event(
        conn,
        actor,
        "reconciliation.save",
        "tax_reconciliation",
        &id,
        &json!({
            "period": period,
            "tax_type": tax_type,
            "plugin_amount_cents": plugin,
            "accountant_amount_cents": accountant,
            "diff_cents": diff,
            "created": created,
        }),
    )?;
    get(conn, &id)?.ok_or_else(|| anyhow!("reconciliation_not_found: 对账记录不存在"))
}

/// 删除；不存在时幂等返回 Ok。写 events 审计。
pub fn delete(conn: &Connection, id: &str) -> Result<()> {
    ensure_schema(conn)?;
    let Some(existing) = get(conn, id)? else {
        return Ok(());
    };
    conn.execute("DELETE FROM tax_reconciliations WHERE id = ?1", params![id])?;
    append_event(
        conn,
        "user",
        "reconciliation.delete",
        "tax_reconciliation",
        id,
        &json!({
            "period": existing["period"],
            "tax_type": existing["tax_type"],
            "plugin_amount_cents": existing["plugin_amount_cents"],
            "accountant_amount_cents": existing["accountant_amount_cents"],
            "diff_cents": existing["diff_cents"],
        }),
    )?;
    Ok(())
}

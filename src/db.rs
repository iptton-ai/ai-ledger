use anyhow::{Context, Result};
use chrono::{Local, Utc};
use rusqlite::Connection;
use std::path::Path;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL, tax_no TEXT NOT NULL, taxpayer_type TEXT NOT NULL,
  standard TEXT NOT NULL, region TEXT NOT NULL, city TEXT, district TEXT,
  authority TEXT, social_unit TEXT, employee_count INTEGER,
  fiscal_year INTEGER NOT NULL, accountant_json TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, official_name TEXT NOT NULL,
  category TEXT NOT NULL, kind TEXT NOT NULL, normal_balance TEXT NOT NULL,
  is_standard INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1,
  parent_code TEXT, report_line TEXT, aux_required TEXT, note TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS periods (
  period TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open',
  closed_at TEXT, closed_by TEXT, reopened_at TEXT, reopen_reason TEXT
);

CREATE TABLE IF NOT EXISTS vouchers (
  id TEXT PRIMARY KEY, no TEXT NOT NULL, seq INTEGER NOT NULL,
  period TEXT NOT NULL, date TEXT NOT NULL, summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'posted', source TEXT NOT NULL DEFAULT 'manual',
  proposal_id TEXT, reversal_of TEXT, reversed_by TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, posted_at TEXT NOT NULL,
  UNIQUE(period, seq), UNIQUE(period, no)
);

CREATE TABLE IF NOT EXISTS voucher_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_id TEXT NOT NULL REFERENCES vouchers(id),
  line_no INTEGER NOT NULL, account_code TEXT NOT NULL,
  debit_cents INTEGER NOT NULL DEFAULT 0, credit_cents INTEGER NOT NULL DEFAULT 0,
  memo TEXT, aux_json TEXT,
  CHECK (debit_cents >= 0 AND credit_cents >= 0),
  CHECK ((debit_cents > 0) <> (credit_cents > 0))
);
CREATE INDEX IF NOT EXISTS idx_lines_voucher ON voucher_lines(voucher_id);
CREATE INDEX IF NOT EXISTS idx_lines_account ON voucher_lines(account_code);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}', prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
  title TEXT NOT NULL, payload_json TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '[]',
  confidence TEXT NOT NULL DEFAULT 'medium', source TEXT NOT NULL DEFAULT 'ai',
  explanation TEXT NOT NULL DEFAULT '', policy_refs_json TEXT NOT NULL DEFAULT '[]',
  guard_json TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1,
  conversation_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  decided_at TEXT, decided_by TEXT, voucher_id TEXT, voucher_ids_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS proposal_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id TEXT NOT NULL,
  version INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY, topic TEXT NOT NULL, title TEXT NOT NULL, doc_no TEXT NOT NULL,
  url TEXT NOT NULL, effective_from TEXT NOT NULL, effective_to TEXT,
  region TEXT NOT NULL, taxpayer_type TEXT NOT NULL, article TEXT NOT NULL,
  summary TEXT NOT NULL, last_checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, filename TEXT NOT NULL,
  mime TEXT NOT NULL, kind TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'upload', meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY, invoice_no TEXT NOT NULL UNIQUE, invoice_type TEXT NOT NULL,
  invoice_date TEXT NOT NULL, seller TEXT NOT NULL, seller_tax_no TEXT,
  buyer TEXT NOT NULL, buyer_tax_no TEXT, amount_cents INTEGER NOT NULL,
  tax_cents INTEGER NOT NULL, total_cents INTEGER NOT NULL,
  verify_status TEXT NOT NULL DEFAULT 'unverified',
  status TEXT NOT NULL DEFAULT 'parsed', voucher_id TEXT, proposal_id TEXT,
  duplicate_of TEXT, doc_id TEXT, raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tax_obligations (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '', period TEXT NOT NULL, due_at TEXT NOT NULL,
  system TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '', updated_at TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
  period TEXT, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_message_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
  msg_type TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'done',
  meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, run_id TEXT,
  name TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL, result_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok', duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_runs (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, model TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, mode TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
"#;

pub fn now() -> String {
    Local::now().format("%Y-%m-%dT%H:%M:%S+08:00").to_string()
}

pub fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let conn = Connection::open(path).with_context(|| format!("open db {}", path.display()))?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.execute_batch(SCHEMA).context("apply schema")?;
    Ok(conn)
}

pub fn in_memory() -> Result<Connection> {
    let conn = Connection::open_in_memory()?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}

// A small helper to append an audit event to the hash chain.
pub fn append_event(conn: &Connection, actor: &str, action: &str, entity: &str, entity_id: &str, detail: &serde_json::Value) -> Result<String> {
    use sha2::{Digest, Sha256};
    let (prev_hash,): (String,) = conn.query_row(
        "SELECT COALESCE((SELECT hash FROM events ORDER BY id DESC LIMIT 1), 'GENESIS')", [], |r| Ok((r.get(0)?,)))
        .unwrap_or(("GENESIS".to_string(),));
    let at = now();
    let detail_json = serde_json::to_string(detail)?;
    let mut hasher = Sha256::new();
    hasher.update(prev_hash.as_bytes());
    hasher.update(at.as_bytes());
    hasher.update(actor.as_bytes());
    hasher.update(action.as_bytes());
    hasher.update(entity.as_bytes());
    hasher.update(entity_id.as_bytes());
    hasher.update(detail_json.as_bytes());
    let hash = hex::encode(hasher.finalize());
    conn.execute(
        "INSERT INTO events (at, actor, action, entity, entity_id, detail_json, prev_hash, hash) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        rusqlite::params![at, actor, action, entity, entity_id, detail_json, prev_hash, hash],
    )?;
    Ok(hash)
}

pub fn verify_event_chain(conn: &Connection) -> Result<bool> {
    use sha2::{Digest, Sha256};
    let mut stmt = conn.prepare("SELECT at, actor, action, entity, entity_id, detail_json, prev_hash, hash FROM events ORDER BY id ASC")?;
    let rows: Vec<(String, String, String, String, String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)))?
        .collect::<std::result::Result<_, _>>()?;
    let mut prev = "GENESIS".to_string();
    for (at, actor, action, entity, entity_id, detail_json, prev_hash, hash) in rows {
        if prev_hash != prev { return Ok(false); }
        let mut hasher = Sha256::new();
        hasher.update(prev_hash.as_bytes());
        hasher.update(at.as_bytes());
        hasher.update(actor.as_bytes());
        hasher.update(action.as_bytes());
        hasher.update(entity.as_bytes());
        hasher.update(entity_id.as_bytes());
        hasher.update(detail_json.as_bytes());
        if hex::encode(hasher.finalize()) != hash { return Ok(false); }
        prev = hash;
    }
    Ok(true)
}

pub fn current_period() -> String {
    Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap()).format("%Y-%m").to_string()
}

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
  fiscal_year INTEGER NOT NULL, accountant_json TEXT, created_at TEXT NOT NULL,
  established_date TEXT,
  bookkeeping_mode TEXT NOT NULL DEFAULT 'self_managed',
  takeover_period TEXT,
  takeover_date TEXT,
  boundary_policy TEXT NOT NULL DEFAULT 'by_period',
  handover_verified INTEGER NOT NULL DEFAULT 0,
  handover_checklist_json TEXT NOT NULL DEFAULT '{}'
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
  note TEXT NOT NULL DEFAULT '', updated_at TEXT,
  period_start_month TEXT NOT NULL DEFAULT '',
  period_end_month TEXT NOT NULL DEFAULT '',
  is_manual_override INTEGER NOT NULL DEFAULT 0,
  need_agency_data_merge INTEGER NOT NULL DEFAULT 0,
  requires_boundary_confirm INTEGER NOT NULL DEFAULT 0,
  evidence_refs TEXT NOT NULL DEFAULT '[]'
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

-- ───────────── V1.1：发票查验 / 银行 / 申报包 / 资产 / 工资 / 预算 ─────────────
CREATE TABLE IF NOT EXISTS invoice_verifications (
  id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, method TEXT NOT NULL DEFAULT 'manual',
  result TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', evidence_json TEXT NOT NULL DEFAULT '[]',
  verified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bank_accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, bank TEXT NOT NULL DEFAULT '', account_no TEXT NOT NULL DEFAULT '',
  opening_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'CNY',
  ledger_code TEXT NOT NULL DEFAULT '1002.01', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bank_transactions (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, txn_date TEXT NOT NULL, direction TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0), balance_cents INTEGER,
  counterparty TEXT NOT NULL DEFAULT '', memo TEXT NOT NULL DEFAULT '', bank_txn_no TEXT,
  source_doc_id TEXT, imported_at TEXT NOT NULL, matched_voucher_id TEXT,
  match_status TEXT NOT NULL DEFAULT 'unmatched', match_note TEXT NOT NULL DEFAULT '',
  UNIQUE(account_id, bank_txn_no)
);
CREATE INDEX IF NOT EXISTS idx_bank_txn_account ON bank_transactions(account_id, txn_date);
CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, period TEXT NOT NULL,
  statement_balance_cents INTEGER NOT NULL, ledger_balance_cents INTEGER NOT NULL,
  adjusted_bank_cents INTEGER NOT NULL, adjusted_book_cents INTEGER NOT NULL,
  difference_cents INTEGER NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
  UNIQUE(account_id, period)
);
CREATE TABLE IF NOT EXISTS tax_packets (
  id TEXT PRIMARY KEY, obligation_id TEXT, kind TEXT NOT NULL, period TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready', fields_json TEXT NOT NULL DEFAULT '{}', steps_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', flow_system TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submitted_at TEXT
);
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY, packet_id TEXT, obligation_id TEXT, name TEXT NOT NULL, receipt_no TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0, paid_at TEXT, note TEXT NOT NULL DEFAULT '',
  doc_id TEXT, sha256 TEXT, filename TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY, system TEXT NOT NULL UNIQUE, name TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
  script TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fixed_assets (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '电子设备', purchase_date TEXT NOT NULL,
  original_cost_cents INTEGER NOT NULL, salvage_cents INTEGER NOT NULL DEFAULT 0, useful_life_months INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'straight_line', accumulated_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', voucher_id TEXT, disposal_date TEXT, disposal_amount_cents INTEGER,
  note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS depreciation_entries (
  id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, period TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  voucher_id TEXT, proposal_id TEXT, created_at TEXT NOT NULL, UNIQUE(asset_id, period)
);
CREATE TABLE IF NOT EXISTS prepaid_items (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, total_cents INTEGER NOT NULL, start_period TEXT NOT NULL,
  months INTEGER NOT NULL, expense_account TEXT NOT NULL DEFAULT '5602.02',
  asset_account TEXT NOT NULL DEFAULT '1123', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS amortization_entries (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, period TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  voucher_id TEXT, proposal_id TEXT, created_at TEXT NOT NULL, UNIQUE(item_id, period)
);
CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, position TEXT NOT NULL DEFAULT '', gross_cents INTEGER NOT NULL DEFAULT 0,
  declared_wage_cents INTEGER NOT NULL DEFAULT 0, special_deduction_cents INTEGER NOT NULL DEFAULT 0,
  deep_hukou INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payroll_runs (
  id TEXT PRIMARY KEY, period TEXT NOT NULL, employee_id TEXT NOT NULL, employee_name TEXT NOT NULL DEFAULT '',
  gross_cents INTEGER NOT NULL, declared_wage_cents INTEGER NOT NULL, special_deduction_cents INTEGER NOT NULL DEFAULT 0,
  personal_social_cents INTEGER NOT NULL, unit_social_cents INTEGER NOT NULL, iit_cents INTEGER NOT NULL,
  net_cents INTEGER NOT NULL, months_elapsed INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'draft',
  group_id TEXT, proposal_ids_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL,
  UNIQUE(period, employee_id)
);
CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY, period TEXT NOT NULL, account_code TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(period, account_code)
);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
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
    migrate(&conn).context("run migrations")?;
    Ok(conn)
}

pub fn in_memory() -> Result<Connection> {
    let conn = Connection::open_in_memory()?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.execute_batch(SCHEMA)?;
    migrate(&conn)?;
    Ok(conn)
}

fn table_columns(conn: &Connection, table: &str) -> Result<std::collections::HashSet<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", table))?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(|r| r.ok())
        .collect();
    Ok(cols)
}

/// 幂等数据库迁移：为存量 DB 补充代账接管字段、规范化 done -> done_self、回填属期起止月。
pub fn migrate(conn: &Connection) -> Result<()> {
    let c_cols = table_columns(conn, "companies")?;
    for (col, ddl) in [
        ("established_date", "ALTER TABLE companies ADD COLUMN established_date TEXT"),
        ("bookkeeping_mode", "ALTER TABLE companies ADD COLUMN bookkeeping_mode TEXT NOT NULL DEFAULT 'self_managed'"),
        ("takeover_period", "ALTER TABLE companies ADD COLUMN takeover_period TEXT"),
        ("takeover_date", "ALTER TABLE companies ADD COLUMN takeover_date TEXT"),
        ("boundary_policy", "ALTER TABLE companies ADD COLUMN boundary_policy TEXT NOT NULL DEFAULT 'by_period'"),
        ("handover_verified", "ALTER TABLE companies ADD COLUMN handover_verified INTEGER NOT NULL DEFAULT 0"),
        ("handover_checklist_json", "ALTER TABLE companies ADD COLUMN handover_checklist_json TEXT NOT NULL DEFAULT '{}'"),
    ] {
        if !c_cols.contains(col) {
            conn.execute_batch(ddl)?;
        }
    }

    let o_cols = table_columns(conn, "tax_obligations")?;
    for (col, ddl) in [
        ("period_start_month", "ALTER TABLE tax_obligations ADD COLUMN period_start_month TEXT NOT NULL DEFAULT ''"),
        ("period_end_month", "ALTER TABLE tax_obligations ADD COLUMN period_end_month TEXT NOT NULL DEFAULT ''"),
        ("is_manual_override", "ALTER TABLE tax_obligations ADD COLUMN is_manual_override INTEGER NOT NULL DEFAULT 0"),
        ("need_agency_data_merge", "ALTER TABLE tax_obligations ADD COLUMN need_agency_data_merge INTEGER NOT NULL DEFAULT 0"),
        ("requires_boundary_confirm", "ALTER TABLE tax_obligations ADD COLUMN requires_boundary_confirm INTEGER NOT NULL DEFAULT 0"),
        ("evidence_refs", "ALTER TABLE tax_obligations ADD COLUMN evidence_refs TEXT NOT NULL DEFAULT '[]'"),
    ] {
        if !o_cols.contains(col) {
            conn.execute_batch(ddl)?;
        }
    }

    // 兼容旧状态：done -> done_self
    conn.execute("UPDATE tax_obligations SET status = 'done_self' WHERE status = 'done'", [])?;

    // 回填存量任务的属期起止月
    let mut stmt = conn.prepare("SELECT id, code, kind, period, due_at FROM tax_obligations WHERE period_start_month = '' OR period_end_month = ''")?;
    let rows: Vec<(String, String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .filter_map(|r| r.ok())
        .collect();
    for (id, code, kind, period, due_at) in rows {
        let (ps, pe) = crate::tax::derive_period_months(&id, &code, &kind, &period, &due_at);
        conn.execute(
            "UPDATE tax_obligations SET period_start_month = ?1, period_end_month = ?2 WHERE id = ?3",
            rusqlite::params![ps, pe, id],
        )?;
    }

    // P3 新表：代账对账 / 跨境结算 / 回执附件字节（幂等 CREATE TABLE IF NOT EXISTS）
    crate::reconcile::ensure_schema(conn)?;
    crate::settlement::ensure_schema(conn)?;
    crate::taxpacket::ensure_schema(conn)?;

    Ok(())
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

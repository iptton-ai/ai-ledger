//! 多公司物理隔离底座：全局控制库 `agency.db` + 一公司一 SQLite + LRU 连接池 + 税号防串账校验。
//!
//! 设计红线：
//! 1. 每家公司拥有独立的 SQLite 文件（`ledger.db`）和备份目录，物理隔离杜绝串账。
//! 2. 当前版本仅支持深圳市、增值税小规模纳税人（`small_scale`）、《小企业会计准则》（`small_enterprise`）。
//! 3. 打开任意公司账套时，必须校验其库内 `companies.tax_no` 与全局目录 `companies_dir.tax_no` 一致。
//! 4. 归档公司为只读锁定状态，写操作由路由中间件统一拦截返回 409。

use crate::backup;
use crate::bank;
use crate::db::{self, now};
use crate::payroll;
use crate::seed;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const DEFAULT_COMPANY_ID: &str = "cmp_default";
pub const MAX_POOL_SIZE: usize = 64;
pub const ALLOWED_TAXPAYER_TYPE: &str = "small_scale";
pub const ALLOWED_STANDARD: &str = "small_enterprise";

pub const AGENCY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS companies_dir (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL,
  tax_no TEXT NOT NULL UNIQUE,
  taxpayer_type TEXT NOT NULL DEFAULT 'small_scale' CHECK (taxpayer_type = 'small_scale'),
  standard TEXT NOT NULL DEFAULT 'small_enterprise',
  region TEXT NOT NULL DEFAULT '深圳',
  city TEXT NOT NULL DEFAULT '深圳',
  district TEXT,
  authority TEXT,
  social_unit TEXT,
  established_date TEXT,
  color_tag TEXT NOT NULL DEFAULT '#256b51',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  is_default INTEGER NOT NULL DEFAULT 0,
  db_path TEXT NOT NULL,
  tenant_dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS agency_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS global_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS company_period_snapshots (
  company_id TEXT NOT NULL,
  period TEXT NOT NULL,
  voucher_count INTEGER NOT NULL DEFAULT 0,
  total_voucher_count INTEGER NOT NULL DEFAULT 0,
  cash_cents INTEGER NOT NULL DEFAULT 0,
  month_profit_cents INTEGER NOT NULL DEFAULT 0,
  quarter_sales_cents INTEGER NOT NULL DEFAULT 0,
  tax_due_cents INTEGER NOT NULL DEFAULT 0,
  pending_proposals INTEGER NOT NULL DEFAULT 0,
  blocked_proposals INTEGER NOT NULL DEFAULT 0,
  risky_proposals INTEGER NOT NULL DEFAULT 0,
  needs_info_proposals INTEGER NOT NULL DEFAULT 0,
  unposted_invoices INTEGER NOT NULL DEFAULT 0,
  unmatched_bank_txns INTEGER NOT NULL DEFAULT 0,
  obligations_pending INTEGER NOT NULL DEFAULT 0,
  obligations_overdue INTEGER NOT NULL DEFAULT 0,
  obligations_done INTEGER NOT NULL DEFAULT 0,
  obligations_summary_json TEXT NOT NULL DEFAULT '[]',
  period_status TEXT NOT NULL DEFAULT 'open',
  can_close INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'collecting',
  risk_flags_json TEXT NOT NULL DEFAULT '[]',
  data_through TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, period)
);
"#;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CompanyMeta {
    pub id: String,
    pub name: String,
    pub short_name: String,
    pub tax_no: String,
    pub taxpayer_type: String,
    pub standard: String,
    pub region: String,
    pub city: String,
    pub district: Option<String>,
    pub authority: Option<String>,
    pub social_unit: Option<String>,
    pub established_date: Option<String>,
    pub color_tag: String,
    pub status: String,
    pub is_default: bool,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
}

#[derive(Clone, Debug)]
struct CompanyRecord {
    meta: CompanyMeta,
    db_path: PathBuf,
    tenant_dir: PathBuf,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CreateCompanyInput {
    pub name: String,
    #[serde(default)]
    pub short_name: Option<String>,
    pub tax_no: String,
    #[serde(default)]
    pub taxpayer_type: Option<String>,
    #[serde(default)]
    pub standard: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub district: Option<String>,
    #[serde(default)]
    pub authority: Option<String>,
    #[serde(default)]
    pub social_unit: Option<String>,
    #[serde(default)]
    pub established_date: Option<String>,
    #[serde(default)]
    pub fiscal_year: Option<i64>,
    #[serde(default)]
    pub color_tag: Option<String>,
    #[serde(default)]
    pub bank_name: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct UpdateCompanyInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub short_name: Option<String>,
    #[serde(default)]
    pub taxpayer_type: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub district: Option<String>,
    #[serde(default)]
    pub authority: Option<String>,
    #[serde(default)]
    pub social_unit: Option<String>,
    #[serde(default)]
    pub established_date: Option<String>,
    #[serde(default)]
    pub color_tag: Option<String>,
}

#[derive(Clone)]
pub struct TenantContext {
    pub company_id: String,
    pub company_name: String,
    pub short_name: String,
    pub tax_no: String,
    pub status: String,
    pub color_tag: String,
    pub is_default: bool,
    pub db: Arc<Mutex<Connection>>,
    pub tenant_dir: PathBuf,
}

struct TenantHandle {
    db: Arc<Mutex<Connection>>,
    last_used: u64,
}

pub struct TenantManager {
    pub agency_db: Arc<Mutex<Connection>>,
    pub agency_root: PathBuf,
    pub seed_data_dir: PathBuf,
    pool: Mutex<HashMap<String, TenantHandle>>,
    clock: AtomicU64,
}

fn open_agency_db(path: &Path) -> Result<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.execute_batch(AGENCY_SCHEMA)?;
    Ok(conn)
}

pub fn append_agency_event(
    conn: &Connection,
    actor: &str,
    action: &str,
    entity: &str,
    entity_id: &str,
    detail: &Value,
) -> Result<String> {
    let prev_hash: String = conn
        .query_row(
            "SELECT COALESCE((SELECT hash FROM agency_events ORDER BY id DESC LIMIT 1), 'GENESIS')",
            [],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "GENESIS".to_string());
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
        "INSERT INTO agency_events (at, actor, action, entity, entity_id, detail_json, prev_hash, hash) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![at, actor, action, entity, entity_id, detail_json, prev_hash, hash],
    )?;
    Ok(hash)
}

pub fn verify_agency_event_chain(conn: &Connection) -> Result<bool> {
    let mut stmt = conn.prepare(
        "SELECT at, actor, action, entity, entity_id, detail_json, prev_hash, hash FROM agency_events ORDER BY id ASC",
    )?;
    let rows: Vec<(String, String, String, String, String, String, String, String)> = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?,
                r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?,
            ))
        })?
        .collect::<std::result::Result<_, _>>()?;
    let mut prev = "GENESIS".to_string();
    for (at, actor, action, entity, entity_id, detail_json, prev_hash, hash) in rows {
        if prev_hash != prev {
            return Ok(false);
        }
        let mut hasher = Sha256::new();
        hasher.update(prev_hash.as_bytes());
        hasher.update(at.as_bytes());
        hasher.update(actor.as_bytes());
        hasher.update(action.as_bytes());
        hasher.update(entity.as_bytes());
        hasher.update(entity_id.as_bytes());
        hasher.update(detail_json.as_bytes());
        if hex::encode(hasher.finalize()) != hash {
            return Ok(false);
        }
        prev = hash;
    }
    Ok(true)
}

fn validate_color(raw: Option<&str>) -> String {
    let s = raw.unwrap_or("#256b51").trim();
    if s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        s.to_ascii_lowercase()
    } else {
        "#256b51".to_string()
    }
}

fn default_short_name(name: &str) -> String {
    let trimmed = name
        .trim()
        .replace("深圳市", "")
        .replace("有限责任公司", "")
        .replace("股份有限公司", "")
        .replace("有限公司", "");
    let s = trimmed.trim();
    if s.is_empty() {
        name.trim().chars().take(6).collect()
    } else {
        s.chars().take(8).collect()
    }
}

fn validate_shenzhen_small_scale(taxpayer_type: Option<&str>, region: Option<&str>, standard: Option<&str>) -> Result<()> {
    if let Some(t) = taxpayer_type {
        let tt = t.trim();
        if !tt.is_empty() && tt != ALLOWED_TAXPAYER_TYPE {
            bail!("invalid_arguments: 当前版本仅支持增值税小规模纳税人（small_scale），暂不支持 {}", tt);
        }
    }
    if let Some(r) = region {
        let rr = r.trim();
        if !rr.is_empty() && !rr.contains("深圳") {
            bail!("invalid_arguments: 当前版本仅支持深圳市企业，暂不支持地区 {}", rr);
        }
    }
    if let Some(st) = standard {
        let ss = st.trim();
        if !ss.is_empty() && ss != ALLOWED_STANDARD {
            bail!("invalid_arguments: 当前版本仅支持《小企业会计准则》（small_enterprise），暂不支持 {}", ss);
        }
    }
    Ok(())
}

fn resolve_path(root: &Path, raw: &str) -> PathBuf {
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        p
    } else {
        root.join(p)
    }
}

fn store_path(root: &Path, p: &Path) -> String {
    if let Ok(rel) = p.strip_prefix(root) {
        rel.to_string_lossy().to_string()
    } else {
        p.to_string_lossy().to_string()
    }
}

fn sanitize_filename(s: &str) -> String {
    let out: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c) || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() { "company".to_string() } else { trimmed.to_string() }
}

fn row_to_record(root: &Path, r: &rusqlite::Row<'_>) -> rusqlite::Result<CompanyRecord> {
    let db_raw: String = r.get(15)?;
    let dir_raw: String = r.get(16)?;
    Ok(CompanyRecord {
        meta: CompanyMeta {
            id: r.get(0)?,
            name: r.get(1)?,
            short_name: r.get(2)?,
            tax_no: r.get(3)?,
            taxpayer_type: r.get(4)?,
            standard: r.get(5)?,
            region: r.get(6)?,
            city: r.get(7)?,
            district: r.get(8)?,
            authority: r.get(9)?,
            social_unit: r.get(10)?,
            established_date: r.get(11)?,
            color_tag: r.get(12)?,
            status: r.get(13)?,
            is_default: r.get::<_, i64>(14)? != 0,
            created_at: r.get(17)?,
            updated_at: r.get(18)?,
            archived_at: r.get(19)?,
        },
        db_path: resolve_path(root, &db_raw),
        tenant_dir: resolve_path(root, &dir_raw),
    })
}

const SELECT_COMPANY_COLS: &str = "id, name, short_name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, established_date, color_tag, status, is_default, db_path, tenant_dir, created_at, updated_at, archived_at";

/// 打开租户 SQLite 并强制校验税号一致性，防止文件错配或误覆盖引发串账。
fn open_and_verify_tenant_db(db_path: &Path, expected_tax_no: &str, seed_data_dir: &Path) -> Result<Connection> {
    let conn = db::open(db_path)?;
    seed::ensure_subaccounts(&conn, seed_data_dir)?;
    let actual_tax_no: String = conn
        .query_row("SELECT tax_no FROM companies WHERE id = 1", [], |r| r.get(0))
        .map_err(|e| anyhow!("tenant_integrity_error: 无法读取账套公司信息（{}）", e))?;
    if actual_tax_no.trim() != expected_tax_no.trim() {
        bail!(
            "tenant_integrity_error: 账套文件税号（{}）与公司目录（{}）不一致，已拒绝访问以防串账",
            actual_tax_no,
            expected_tax_no
        );
    }
    Ok(conn)
}

impl TenantManager {
    /// 初始化全局控制库 `agency.db` 并无损接管存量单库 `default_db_path`。
    pub fn init(default_db_path: &Path, data_dir: &Path) -> Result<(Self, Arc<Mutex<Connection>>)> {
        let agency_root = default_db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(data_dir)
            .to_path_buf();
        std::fs::create_dir_all(&agency_root).ok();
        std::fs::create_dir_all(agency_root.join("tenants")).ok();

        let agency_db_path = agency_root.join("agency.db");
        let agency_conn = open_agency_db(&agency_db_path)?;

        let count: i64 = agency_conn.query_row("SELECT COUNT(*) FROM companies_dir", [], |r| r.get(0))?;
        let mgr = Self {
            agency_db: Arc::new(Mutex::new(agency_conn)),
            agency_root: agency_root.clone(),
            seed_data_dir: data_dir.to_path_buf(),
            pool: Mutex::new(HashMap::new()),
            clock: AtomicU64::new(1),
        };

        if count == 0 {
            let mut default_conn = db::open(default_db_path)?;
            seed::seed_all(&mut default_conn, data_dir)?;
            seed::migrate_legacy_bank_subaccount(&default_conn)?;
            bank::ensure_default_accounts(&default_conn)?;
            payroll::ensure_default_employee(&default_conn)?;

            let (name, tax_no, region, city, district, authority, social_unit, established_date): (
                String, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>,
            ) = default_conn.query_row(
                "SELECT name, tax_no, region, city, district, authority, social_unit, established_date FROM companies WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
            )?;
            let short_name = default_short_name(&name);
            let ts = now();
            let stored_db = store_path(&agency_root, default_db_path);
            let tenant_dir = data_dir.to_path_buf();
            let stored_dir = store_path(&agency_root, &tenant_dir);
            let city_val = city.unwrap_or_else(|| "深圳".to_string());
            {
                let ac = mgr.agency_db.lock().unwrap_or_else(|e| e.into_inner());
                ac.execute(
                    "INSERT INTO companies_dir (id, name, short_name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, established_date, color_tag, status, is_default, db_path, tenant_dir, created_at, updated_at) VALUES (?1,?2,?3,?4,'small_scale','small_enterprise',?5,?6,?7,?8,?9,?10,'#256b51','active',1,?11,?12,?13,?13)",
                    params![DEFAULT_COMPANY_ID, name, short_name, tax_no, region, city_val, district, authority, social_unit, established_date, stored_db, stored_dir, ts],
                )?;
                append_agency_event(
                    &ac,
                    "system",
                    "company.adopt_default",
                    "company",
                    DEFAULT_COMPANY_ID,
                    &json!({"name": name, "tax_no": tax_no, "db_path": stored_db}),
                )?;
            }
            let default_arc = Arc::new(Mutex::new(default_conn));
            let tick = mgr.clock.fetch_add(1, Ordering::Relaxed);
            mgr.pool.lock().unwrap_or_else(|e| e.into_inner()).insert(
                DEFAULT_COMPANY_ID.to_string(),
                TenantHandle { db: default_arc.clone(), last_used: tick },
            );
            Ok((mgr, default_arc))
        } else {
            let def_id = mgr.default_company_id()?;
            let def_ctx = mgr.get_tenant(&def_id)?;
            let def_arc = def_ctx.db;
            Ok((mgr, def_arc))
        }
    }

    pub fn default_company_id(&self) -> Result<String> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        let id: Option<String> = ac
            .query_row(
                "SELECT id FROM companies_dir WHERE status = 'active' ORDER BY is_default DESC, created_at ASC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        id.or_else(|| {
            ac.query_row("SELECT id FROM companies_dir ORDER BY is_default DESC, created_at ASC LIMIT 1", [], |r| r.get(0))
                .optional()
                .ok()
                .flatten()
        })
        .ok_or_else(|| anyhow!("company_not_found: 系统中尚未登记任何公司"))
    }

    fn fetch_record(&self, company_id: &str) -> Result<CompanyRecord> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        let sql = format!("SELECT {} FROM companies_dir WHERE id = ?1", SELECT_COMPANY_COLS);
        ac.query_row(&sql, params![company_id], |r| row_to_record(&self.agency_root, r))
            .optional()?
            .ok_or_else(|| anyhow!("company_not_found: 公司不存在（{}）", company_id))
    }

    pub fn list_companies(&self) -> Result<Vec<CompanyMeta>> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        let sql = format!(
            "SELECT {} FROM companies_dir ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, is_default DESC, created_at ASC",
            SELECT_COMPANY_COLS
        );
        let mut stmt = ac.prepare(&sql)?;
        let rows = stmt
            .query_map([], |r| row_to_record(&self.agency_root, r))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows.into_iter().map(|r| r.meta).collect())
    }

    pub fn list_companies_with_stats(&self) -> Result<Vec<Value>> {
        let metas = self.list_companies()?;
        let mut out = Vec::with_capacity(metas.len());
        for m in metas {
            let mut voucher_count = 0i64;
            let mut pending_proposals = 0i64;
            let mut invoice_count = 0i64;
            let mut integrity_ok = true;
            if let Ok(ctx) = self.get_tenant(&m.id) {
                let conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
                voucher_count = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap_or(0);
                pending_proposals = conn
                    .query_row(
                        "SELECT COUNT(*) FROM proposals WHERE status IN ('ready','needs_info','risky','blocked')",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                invoice_count = conn.query_row("SELECT COUNT(*) FROM invoices", [], |r| r.get(0)).unwrap_or(0);
            } else {
                integrity_ok = false;
            }
            let mut v = serde_json::to_value(&m)?;
            if let Some(obj) = v.as_object_mut() {
                obj.insert("voucher_count".into(), json!(voucher_count));
                obj.insert("pending_proposals".into(), json!(pending_proposals));
                obj.insert("invoice_count".into(), json!(invoice_count));
                obj.insert("integrity_ok".into(), json!(integrity_ok));
            }
            out.push(v);
        }
        Ok(out)
    }

    pub fn get_company(&self, company_id: &str) -> Result<CompanyMeta> {
        Ok(self.fetch_record(company_id)?.meta)
    }

    pub fn companies_count(&self) -> i64 {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        ac.query_row("SELECT COUNT(*) FROM companies_dir", [], |r| r.get(0)).unwrap_or(0)
    }

    pub fn get_tenant(&self, company_id: &str) -> Result<TenantContext> {
        let rec = self.fetch_record(company_id)?;
        let tick = self.clock.fetch_add(1, Ordering::Relaxed);
        {
            let mut pool = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(h) = pool.get_mut(company_id) {
                h.last_used = tick;
                return Ok(TenantContext {
                    company_id: rec.meta.id,
                    company_name: rec.meta.name,
                    short_name: rec.meta.short_name,
                    tax_no: rec.meta.tax_no,
                    status: rec.meta.status,
                    color_tag: rec.meta.color_tag,
                    is_default: rec.meta.is_default,
                    db: h.db.clone(),
                    tenant_dir: rec.tenant_dir,
                });
            }
        }
        // 池外懒加载并校验税号一致性
        let conn = open_and_verify_tenant_db(&rec.db_path, &rec.meta.tax_no, &self.seed_data_dir)?;
        let db_arc = Arc::new(Mutex::new(conn));
        {
            let mut pool = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            if pool.len() >= MAX_POOL_SIZE {
                if let Some(evict_id) = pool
                    .iter()
                    .min_by_key(|(_, h)| h.last_used)
                    .map(|(k, _)| k.clone())
                {
                    pool.remove(&evict_id);
                }
            }
            pool.insert(
                company_id.to_string(),
                TenantHandle { db: db_arc.clone(), last_used: tick },
            );
        }
        Ok(TenantContext {
            company_id: rec.meta.id,
            company_name: rec.meta.name,
            short_name: rec.meta.short_name,
            tax_no: rec.meta.tax_no,
            status: rec.meta.status,
            color_tag: rec.meta.color_tag,
            is_default: rec.meta.is_default,
            db: db_arc,
            tenant_dir: rec.tenant_dir,
        })
    }

    pub fn create_company(&self, input: CreateCompanyInput) -> Result<CompanyMeta> {
        let name = input.name.trim().to_string();
        let tax_no = input.tax_no.trim().to_uppercase();
        if name.is_empty() {
            bail!("invalid_arguments: 公司全称不能为空");
        }
        if tax_no.is_empty() || tax_no.len() < 10 {
            bail!("invalid_arguments: 请输入有效的统一社会信用代码（至少 10 位）");
        }
        validate_shenzhen_small_scale(
            input.taxpayer_type.as_deref(),
            input.region.as_deref(),
            input.standard.as_deref(),
        )?;

        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            let dup: i64 = ac.query_row(
                "SELECT COUNT(*) FROM companies_dir WHERE tax_no = ?1",
                params![tax_no],
                |r| r.get(0),
            )?;
            if dup > 0 {
                bail!("duplicate_tax_no: 该统一社会信用代码已存在，不可重复建账（{}）", tax_no);
            }
        }

        let short_name = input
            .short_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| default_short_name(&name));
        let region = input
            .region
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("深圳")
            .to_string();
        let district = input.district.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let authority = input.authority.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let social_unit = input.social_unit.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let established_date = input
            .established_date
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let color_tag = validate_color(input.color_tag.as_deref());

        let short_hex = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let id = format!("cmp_{}", short_hex);
        let tenant_dir = self.agency_root.join("tenants").join(&id);
        std::fs::create_dir_all(tenant_dir.join("backups"))?;
        let db_path = tenant_dir.join("ledger.db");

        let mut clean_input = input.clone();
        clean_input.name = name.clone();
        clean_input.short_name = Some(short_name.clone());
        clean_input.tax_no = tax_no.clone();
        clean_input.taxpayer_type = Some(ALLOWED_TAXPAYER_TYPE.to_string());
        clean_input.standard = Some(ALLOWED_STANDARD.to_string());
        clean_input.region = Some(region.clone());
        clean_input.district = district.clone();
        clean_input.authority = authority.clone();
        clean_input.social_unit = social_unit.clone();
        clean_input.established_date = established_date.clone();

        let mut conn = db::open(&db_path)?;
        seed::init_blank_company(&mut conn, &self.seed_data_dir, &clean_input)?;

        let ts = now();
        let stored_db = store_path(&self.agency_root, &db_path);
        let stored_dir = store_path(&self.agency_root, &tenant_dir);
        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            ac.execute(
                "INSERT INTO companies_dir (id, name, short_name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, established_date, color_tag, status, is_default, db_path, tenant_dir, created_at, updated_at) VALUES (?1,?2,?3,?4,'small_scale','small_enterprise',?5,'深圳',?6,?7,?8,?9,?10,'active',0,?11,?12,?13,?13)",
                params![id, name, short_name, tax_no, region, district, authority, social_unit, established_date, color_tag, stored_db, stored_dir, ts],
            )?;
            append_agency_event(
                &ac,
                "user",
                "company.create",
                "company",
                &id,
                &json!({"name": name, "tax_no": tax_no, "region": region, "taxpayer_type": ALLOWED_TAXPAYER_TYPE}),
            )?;
        }

        let tick = self.clock.fetch_add(1, Ordering::Relaxed);
        self.pool.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            TenantHandle { db: Arc::new(Mutex::new(conn)), last_used: tick },
        );

        self.get_company(&id)
    }

    pub fn update_company(&self, company_id: &str, input: UpdateCompanyInput) -> Result<CompanyMeta> {
        validate_shenzhen_small_scale(input.taxpayer_type.as_deref(), input.region.as_deref(), None)?;
        let rec = self.fetch_record(company_id)?;
        let name = input
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&rec.meta.name)
            .to_string();
        let short_name = input
            .short_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&rec.meta.short_name)
            .to_string();
        let district = input.district.or(rec.meta.district);
        let authority = input.authority.or(rec.meta.authority);
        let social_unit = input.social_unit.or(rec.meta.social_unit);
        let established_date = input.established_date.or(rec.meta.established_date);
        let color_tag = input
            .color_tag
            .as_deref()
            .map(|c| validate_color(Some(c)))
            .unwrap_or(rec.meta.color_tag);
        let ts = now();

        // 同步更新租户库内的 companies 表
        let tenant = self.get_tenant(company_id)?;
        {
            let conn = tenant.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute(
                "UPDATE companies SET name = ?1, district = ?2, authority = ?3, social_unit = ?4, established_date = ?5 WHERE id = 1",
                params![name, district, authority, social_unit, established_date],
            )?;
            db::append_event(
                &conn,
                "user",
                "company.update",
                "company",
                company_id,
                &json!({"name": name, "short_name": short_name, "color_tag": color_tag}),
            )?;
        }

        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            ac.execute(
                "UPDATE companies_dir SET name = ?1, short_name = ?2, district = ?3, authority = ?4, social_unit = ?5, established_date = ?6, color_tag = ?7, updated_at = ?8 WHERE id = ?9",
                params![name, short_name, district, authority, social_unit, established_date, color_tag, ts, company_id],
            )?;
            append_agency_event(
                &ac,
                "user",
                "company.update",
                "company",
                company_id,
                &json!({"name": name, "short_name": short_name, "color_tag": color_tag}),
            )?;
        }

        self.get_company(company_id)
    }

    pub fn archive_company(&self, company_id: &str) -> Result<CompanyMeta> {
        let rec = self.fetch_record(company_id)?;
        if rec.meta.status == "archived" {
            return Ok(rec.meta);
        }
        let ts = now();
        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            let active_count: i64 = ac.query_row(
                "SELECT COUNT(*) FROM companies_dir WHERE status = 'active'",
                [],
                |r| r.get(0),
            )?;
            if active_count <= 1 {
                bail!("last_active_company: 不能归档最后一家活跃公司，请至少保留一家在用公司");
            }
            ac.execute(
                "UPDATE companies_dir SET status = 'archived', is_default = 0, archived_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![ts, company_id],
            )?;
            if rec.meta.is_default {
                if let Some(next_id) = ac
                    .query_row(
                        "SELECT id FROM companies_dir WHERE status = 'active' AND id != ?1 ORDER BY created_at ASC LIMIT 1",
                        params![company_id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                {
                    ac.execute("UPDATE companies_dir SET is_default = 1 WHERE id = ?1", params![next_id])?;
                }
            }
            append_agency_event(
                &ac,
                "user",
                "company.archive",
                "company",
                company_id,
                &json!({"name": rec.meta.name, "tax_no": rec.meta.tax_no}),
            )?;
        }
        self.get_company(company_id)
    }

    pub fn unarchive_company(&self, company_id: &str) -> Result<CompanyMeta> {
        let rec = self.fetch_record(company_id)?;
        if rec.meta.status == "active" {
            return Ok(rec.meta);
        }
        let ts = now();
        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            ac.execute(
                "UPDATE companies_dir SET status = 'active', archived_at = NULL, updated_at = ?1 WHERE id = ?2",
                params![ts, company_id],
            )?;
            append_agency_event(
                &ac,
                "user",
                "company.unarchive",
                "company",
                company_id,
                &json!({"name": rec.meta.name, "tax_no": rec.meta.tax_no}),
            )?;
        }
        self.get_company(company_id)
    }

    pub fn set_default_company(&self, company_id: &str) -> Result<CompanyMeta> {
        let rec = self.fetch_record(company_id)?;
        if rec.meta.status != "active" {
            bail!("company_archived: 已归档公司不能设为默认公司，请先恢复");
        }
        let ts = now();
        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            ac.execute("UPDATE companies_dir SET is_default = 0", [])?;
            ac.execute(
                "UPDATE companies_dir SET is_default = 1, updated_at = ?1 WHERE id = ?2",
                params![ts, company_id],
            )?;
            append_agency_event(
                &ac,
                "user",
                "company.set_default",
                "company",
                company_id,
                &json!({"name": rec.meta.name, "tax_no": rec.meta.tax_no}),
            )?;
        }
        self.get_company(company_id)
    }

    /// 导出单户交接包 zip（复用 backup::create_backup）。
    pub fn export_handover_zip(&self, company_id: &str) -> Result<(String, Vec<u8>)> {
        let ctx = self.get_tenant(company_id)?;
        let res = {
            let conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
            backup::create_backup(&conn, &ctx.tenant_dir)?
        };
        let path_str = res["path"].as_str().ok_or_else(|| anyhow!("backup_failed: 缺少备份路径"))?;
        let bytes = std::fs::read(path_str)?;
        let date = chrono::Local::now().format("%Y%m%d").to_string();
        let filename = format!(
            "handover-{}-{}-{}.zip",
            sanitize_filename(&ctx.short_name),
            sanitize_filename(&ctx.tax_no),
            date
        );
        {
            let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
            append_agency_event(
                &ac,
                "user",
                "company.handover_export",
                "company",
                company_id,
                &json!({"filename": filename, "size_bytes": bytes.len()}),
            )?;
        }
        Ok((filename, bytes))
    }

    pub fn get_global_setting(&self, key: &str) -> Option<String> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        ac.query_row(
            "SELECT value_json FROM global_settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .ok()
    }

    pub fn set_global_setting(&self, key: &str, value_json: &str) -> Result<()> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        ac.execute(
            "INSERT INTO global_settings (key, value_json, updated_at) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![key, value_json, now()],
        )?;
        Ok(())
    }

    pub fn delete_global_setting(&self, key: &str) -> Result<()> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        ac.execute("DELETE FROM global_settings WHERE key = ?1", params![key])?;
        Ok(())
    }

    pub fn verify_agency_chain(&self) -> Result<bool> {
        let ac = self.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        verify_agency_event_chain(&ac)
    }
}

pub mod ai;
pub mod api;
pub mod assets;
pub mod backup;
pub mod bank;
pub mod db;
pub mod eval;
pub mod invoice;
pub mod ledger;
pub mod models;
pub mod payroll;
pub mod plan;
pub mod policy;
pub mod prompt;
pub mod proposal;
pub mod seed;
pub mod service;
pub mod tax;
pub mod taxpacket;

use ai::AiConfig;
use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    pub data_dir: PathBuf,
    pub static_dir: PathBuf,
    pub ai: AiConfig,
}

impl AppState {
    pub fn init(db_path: &std::path::Path, data_dir: PathBuf, static_dir: PathBuf) -> anyhow::Result<Self> {
        let mut conn = db::open(db_path)?;
        seed::seed_all(&mut conn, &data_dir)?;
        seed::migrate_legacy_bank_subaccount(&conn)?;
        bank::ensure_default_accounts(&conn)?;
        payroll::ensure_default_employee(&conn)?;
        Ok(Self { db: Arc::new(Mutex::new(conn)), data_dir, static_dir, ai: AiConfig::from_env() })
    }
}

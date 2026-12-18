pub mod ai;
pub mod api;
pub mod db;
pub mod ledger;
pub mod models;
pub mod policy;
pub mod prompt;
pub mod proposal;
pub mod seed;
pub mod service;
pub mod tax;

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
        Ok(Self { db: Arc::new(Mutex::new(conn)), data_dir, static_dir, ai: AiConfig::from_env() })
    }
}

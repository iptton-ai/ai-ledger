pub mod ai;
pub mod api;
pub mod assets;
pub mod backup;
pub mod bank;
pub mod chatops;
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
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    pub data_dir: PathBuf,
    pub static_dir: PathBuf,
    pub ai: AiConfig,
    /// 设置页保存的模型配置（app_settings.ai_config），优先于环境变量。
    pub ai_saved: Arc<RwLock<Option<AiConfig>>>,
    /// 正在进行的对话（conversation_id → 取消标记）；「停止生成」用。
    pub active_chats: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl AppState {
    pub fn init(db_path: &std::path::Path, data_dir: PathBuf, static_dir: PathBuf) -> anyhow::Result<Self> {
        let mut conn = db::open(db_path)?;
        seed::seed_all(&mut conn, &data_dir)?;
        seed::migrate_legacy_bank_subaccount(&conn)?;
        bank::ensure_default_accounts(&conn)?;
        payroll::ensure_default_employee(&conn)?;
        let saved = AiConfig::load_saved(&conn);
        Ok(Self { db: Arc::new(Mutex::new(conn)), data_dir, static_dir, ai: AiConfig::from_env(), ai_saved: Arc::new(RwLock::new(saved)), active_chats: Arc::new(Mutex::new(HashMap::new())) })
    }

    /// 当前生效的模型配置：设置页保存的优先，其次环境变量。
    pub fn ai_config(&self) -> AiConfig {
        self.ai_saved.read().ok().and_then(|g| g.clone()).unwrap_or_else(|| self.ai.clone())
    }

    pub fn set_ai_saved(&self, cfg: Option<AiConfig>) {
        if let Ok(mut g) = self.ai_saved.write() { *g = cfg; }
    }
}

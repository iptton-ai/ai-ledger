pub mod ai;
pub mod api;
pub mod assets;
pub mod backup;
pub mod bank;
pub mod chatops;
pub mod db;
pub mod dsh;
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
pub mod takeover;
pub mod tax;
pub mod taxpacket;

use ai::AiConfig;
use dsh::DshGateway;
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
    /// 正在进行的对话（conversation_id → 取消标记 + 开始时间）；「停止生成」用。
    /// 带开始时间是为了兜底：异常路径漏清理时，超过 TTL 的条目自动视为不活跃，
    /// 不然前端会永远显示「正在思考」（判例：Greeting 会话卡 21 分钟）。
    pub active_chats: Arc<Mutex<HashMap<String, (Arc<AtomicBool>, std::time::Instant)>>>,
    /// DSH 服务契约网关（同源代理；见 src/dsh.rs 与 docs/11）。
    pub dsh: Arc<DshGateway>,
}

impl AppState {
    pub fn init(db_path: &std::path::Path, data_dir: PathBuf, static_dir: PathBuf) -> anyhow::Result<Self> {
        let mut conn = db::open(db_path)?;
        seed::seed_all(&mut conn, &data_dir)?;
        seed::migrate_legacy_bank_subaccount(&conn)?;
        bank::ensure_default_accounts(&conn)?;
        payroll::ensure_default_employee(&conn)?;
        let saved = AiConfig::load_saved(&conn);
        Ok(Self { db: Arc::new(Mutex::new(conn)), data_dir, static_dir, ai: AiConfig::from_env(), ai_saved: Arc::new(RwLock::new(saved)), active_chats: Arc::new(Mutex::new(HashMap::new())), dsh: Arc::new(DshGateway::from_env()) })
    }

    /// 当前生效的模型配置：设置页保存的优先，其次环境变量。
   pub fn ai_config(&self) -> AiConfig {
       self.ai_saved.read().ok().and_then(|g| g.clone()).unwrap_or_else(|| self.ai.clone())
   }

    /// 取某会话的在途取消标记；超过 TTL 的僵尸条目顺手清理并返回 None。
    pub fn chat_handle(&self, id: &str) -> Option<Arc<AtomicBool>> {
        const TTL: std::time::Duration = std::time::Duration::from_secs(12 * 60);
        let mut m = self.active_chats.lock().ok()?;
        if let Some((_, t0)) = m.get(id) {
            if t0.elapsed() > TTL { m.remove(id); return None; }
        }
        m.get(id).map(|(f, _)| f.clone())
    }

    /// 会话是否还有在途对话（供详情/列表接口的 active 字段）。
    pub fn chat_active(&self, id: &str) -> bool {
        self.chat_handle(id).is_some()
    }

    pub fn set_ai_saved(&self, cfg: Option<AiConfig>) {
        if let Ok(mut g) = self.ai_saved.write() { *g = cfg; }
    }
}

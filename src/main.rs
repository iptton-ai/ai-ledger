use ai_ledger::{api, AppState};
use std::net::SocketAddr;
use std::path::PathBuf;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let port: u16 = std::env::var("AI_LEDGER_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(8790);
    let base = std::env::var("AI_LEDGER_HOME").map(PathBuf::from).unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let data_dir = std::env::var("AI_LEDGER_DATA_DIR").map(PathBuf::from).unwrap_or_else(|_| base.join("data"));
    let static_dir = std::env::var("AI_LEDGER_STATIC_DIR").map(PathBuf::from).unwrap_or_else(|_| base.join("static"));
    let db_path = std::env::var("AI_LEDGER_DB").map(PathBuf::from).unwrap_or_else(|_| data_dir.join("ai-ledger.db"));

    let state = AppState::init(&db_path, data_dir, static_dir)?;
    let app = api::router(state.clone());
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("AI 账房 listening on http://127.0.0.1:{} (db={}, ai_mode={})", port, db_path.display(), if state.ai_config().enabled() { "llm" } else { "offline" });
    axum::serve(listener, app).await?;
    Ok(())
}

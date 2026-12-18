//! 对话操作：分叉（复制消息到新会话）、重命名、归档。
use crate::db::now;
use anyhow::{anyhow, Result};
use rusqlite::Connection;
use serde_json::{json, Value};

fn short(prefix: &str) -> String { format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10]) }

/// 从 conv_id 的 through 消息（含）复制到新会话，返回新会话 id。through=None → 空分支。
/// 复制消息 + 对应 tool_calls；不复制待确认提案（proposal_ids 从 meta 中移除并加 warning）。
pub fn branch_conversation(conn: &Connection, conv_id: &str, through: Option<&str>) -> Result<String> {
    let (title, period): (String, Option<String>) = conn.query_row(
        "SELECT title, period FROM conversations WHERE id = ?1",
        rusqlite::params![conv_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|_| anyhow!("conversation_not_found: 对话不存在"))?;
    let mut stmt = conn.prepare("SELECT id, role, msg_type, content, status, meta_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")?;
    let all: Vec<(String, String, String, String, String, String, String)> = stmt
        .query_map(rusqlite::params![conv_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
        .filter_map(|r| r.ok()).collect();
    let mut picked: Vec<_> = Vec::new();
    if let Some(t) = through {
        let mut found = false;
        for m in &all {
            picked.push(m.clone());
            if m.0 == t { found = true; break; }
        }
        if !found { return Err(anyhow!("message_not_found: 要分叉的消息不存在")); }
    }
    let new_id = short("conv");
    let base_title: String = title.chars().take(30).collect();
    let new_title = if title.ends_with(" · 分支") { title.clone() } else { format!("{} · 分支", base_title) };
    conn.execute("INSERT INTO conversations (id,title,state,period,created_at,last_message_at) VALUES (?1,?2,'active',?3,?4,?4)",
        rusqlite::params![new_id, new_title, period, now()])?;
    for (_old_id, role, msg_type, content, status, meta_json, created_at) in &picked {
        let mut meta: Value = serde_json::from_str(meta_json).unwrap_or(json!({}));
        // tool_calls 复制成新 id（消息 meta.tool_call_ids 同步改写）
        if let Some(ids) = meta["tool_call_ids"].as_array().cloned() {
            let mut new_ids = Vec::new();
            for idv in ids {
                let old_tid = idv.as_str().unwrap_or("");
                if let Ok(tc) = conn.query_row(
                    "SELECT name, purpose, args_json, result_json, status, duration_ms, created_at FROM tool_calls WHERE id = ?1 AND conversation_id = ?2",
                    rusqlite::params![old_tid, conv_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?, r.get::<_, String>(6)?))) {
                    let nt = short("tool");
                    conn.execute("INSERT INTO tool_calls (id,conversation_id,run_id,name,purpose,args_json,result_json,status,duration_ms,created_at) VALUES (?1,?2,NULL,?3,?4,?5,?6,?7,?8,?9)",
                        rusqlite::params![nt, new_id, tc.0, tc.1, tc.2, tc.3, tc.4, tc.5, tc.6])?;
                    new_ids.push(json!(nt));
                }
            }
            meta["tool_call_ids"] = Value::Array(new_ids);
        }
        // 提案不复制：避免同一张待确认提案在两个会话重复出现 / 被确认两次
        let had_proposals = meta["proposal_ids"].as_array().map(|a| !a.is_empty()).unwrap_or(false) || !meta["proposal_id"].is_null();
        if had_proposals {
            meta["proposal_ids"] = json!([]);
            if let Some(o) = meta.as_object_mut() { o.remove("proposal_id"); }
            if let Some(w) = meta["warnings"].as_array_mut() {
                w.push(json!("分叉不复制待确认提案；原对话里的提案仍保留。"));
            } else {
                meta["warnings"] = json!(["分叉不复制待确认提案；原对话里的提案仍保留。"]);
            }
        }
        let nm = short("msg");
        conn.execute("INSERT INTO messages (id,conversation_id,role,msg_type,content,status,meta_json,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            rusqlite::params![nm, new_id, role, msg_type, content, status, meta.to_string(), created_at])?;
    }
    Ok(new_id)
}

pub fn rename_conversation(conn: &Connection, conv_id: &str, title: &str) -> Result<()> {
    let t = title.trim();
    if t.is_empty() { return Err(anyhow!("invalid_arguments: 标题不能为空")); }
    let n = conn.execute("UPDATE conversations SET title = ?1 WHERE id = ?2", rusqlite::params![t.chars().take(60).collect::<String>(), conv_id])?;
    if n == 0 { return Err(anyhow!("conversation_not_found: 对话不存在")); }
    Ok(())
}

pub fn archive_conversation(conn: &Connection, conv_id: &str) -> Result<()> {
    let n = conn.execute("UPDATE conversations SET archived = 1 WHERE id = ?1", rusqlite::params![conv_id])?;
    if n == 0 { return Err(anyhow!("conversation_not_found: 对话不存在")); }
    Ok(())
}

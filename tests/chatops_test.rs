use ai_ledger::{chatops, db, seed};
use rusqlite::Connection;
use serde_json::json;
use std::path::PathBuf;

fn seeded() -> Connection {
    let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir).unwrap();
    conn
}

fn add_conv(conn: &Connection, id: &str) {
    conn.execute("INSERT INTO conversations (id,title,state,period,created_at,last_message_at) VALUES (?1,'测试对话','active','2026-12','2026-12-18T10:00:00+08:00','2026-12-18T10:00:00+08:00')", rusqlite::params![id]).unwrap();
}

#[test]
fn branch_copies_messages_and_tool_calls_up_to_through() {
    let conn = seeded();
    add_conv(&conn, "conv_a");
    conn.execute("INSERT INTO messages (id,conversation_id,role,msg_type,content,status,meta_json,created_at) VALUES ('m1','conv_a','user','text','你好','done','{}','2026-12-18T10:00:00+08:00')", []).unwrap();
    conn.execute("INSERT INTO tool_calls (id,conversation_id,name,purpose,args_json,result_json,status,duration_ms,created_at) VALUES ('t1','conv_a','tax_summary','查税','{}','{}','ok',5,'2026-12-18T10:00:01+08:00')", []).unwrap();
    conn.execute("INSERT INTO messages (id,conversation_id,role,msg_type,content,status,meta_json,created_at) VALUES ('m2','conv_a','assistant','assistant','回复','done',?1,'2026-12-18T10:00:02+08:00')", rusqlite::params![json!({"tool_call_ids":["t1"],"proposal_ids":["p1"],"warnings":[]}).to_string()]).unwrap();
    conn.execute("INSERT INTO messages (id,conversation_id,role,msg_type,content,status,meta_json,created_at) VALUES ('m3','conv_a','user','text','第二问','done','{}','2026-12-18T10:00:03+08:00')", []).unwrap();

    let new_id = chatops::branch_conversation(&conn, "conv_a", Some("m2")).unwrap();
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM messages WHERE conversation_id=?1", rusqlite::params![new_id], |r| r.get(0)).unwrap();
    assert_eq!(n, 2, "应只复制到 m2（含）");
    let contents: Vec<String> = {
        let mut s = conn.prepare("SELECT content FROM messages WHERE conversation_id=?1 ORDER BY created_at, rowid").unwrap();
        s.query_map(rusqlite::params![new_id], |r| r.get(0)).unwrap().filter_map(|r| r.ok()).collect()
    };
    assert_eq!(contents, vec!["你好".to_string(), "回复".to_string()]);
    let tc: i64 = conn.query_row("SELECT COUNT(*) FROM tool_calls WHERE conversation_id=?1", rusqlite::params![new_id], |r| r.get(0)).unwrap();
    assert_eq!(tc, 1, "tool_calls 应复制");
    let meta: String = conn.query_row("SELECT meta_json FROM messages WHERE conversation_id=?1 AND role='assistant'", rusqlite::params![new_id], |r| r.get(0)).unwrap();
    let v: serde_json::Value = serde_json::from_str(&meta).unwrap();
    assert!(v["proposal_ids"].as_array().unwrap().is_empty(), "提案不复制");
    assert!(v["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("分叉不复制")));
    let orig: i64 = conn.query_row("SELECT COUNT(*) FROM messages WHERE conversation_id='conv_a'", [], |r| r.get(0)).unwrap();
    assert_eq!(orig, 3, "原会话不动");
}

#[test]
fn branch_rejects_unknown_message_and_rename_archive_work() {
    let conn = seeded();
    add_conv(&conn, "conv_a");
    assert!(chatops::branch_conversation(&conn, "conv_a", Some("nope")).is_err());
    chatops::rename_conversation(&conn, "conv_a", "新标题").unwrap();
    let t: String = conn.query_row("SELECT title FROM conversations WHERE id='conv_a'", [], |r| r.get(0)).unwrap();
    assert_eq!(t, "新标题");
    chatops::archive_conversation(&conn, "conv_a").unwrap();
    let a: i64 = conn.query_row("SELECT archived FROM conversations WHERE id='conv_a'", [], |r| r.get(0)).unwrap();
    assert_eq!(a, 1);
    assert!(chatops::rename_conversation(&conn, "missing", "x").is_err());
}

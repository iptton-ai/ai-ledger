use ai_ledger::db;
use ai_ledger::seed;
use ai_ledger::taxpacket::{self, FlowInput, ReceiptInput};
use base64::Engine;
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")).unwrap();
    conn
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn archive(conn: &mut Connection, obligation: &str, file: Option<(&str, &str, &[u8])>) -> Value {
    let p = taxpacket::generate_packet(conn, obligation, "user").unwrap();
    let pid = p["id"].as_str().unwrap().to_string();
    taxpacket::submit_packet(conn, &pid, "user").unwrap();
    let mut input = ReceiptInput {
        name: Some(format!("{} 回执", obligation)),
        receipt_no: Some("NO-1".into()),
        amount_cents: Some(1000),
        paid_at: Some("2027-01-15".into()),
        note: Some("已归档".into()),
        ..Default::default()
    };
    if let Some((filename, mime, bytes)) = file {
        input.filename = Some(filename.to_string());
        input.mime = Some(mime.to_string());
        input.file_base64 = Some(base64::engine::general_purpose::STANDARD.encode(bytes));
    }
    let r = taxpacket::archive_receipt(conn, &pid, input, "user").unwrap();
    r["receipt"].clone()
}

#[test]
fn archive_receipt_with_file_stores_blob_and_downloads_same_bytes() {
    let mut conn = seeded();
    let bytes = b"fake receipt pdf bytes";
    let r = archive(&mut conn, "vat:2026Q4", Some(("receipt.pdf", "application/pdf", bytes)));
    assert_eq!(r["has_file"], true);
    assert_eq!(r["sha256"], sha(bytes));
    assert_eq!(r["filename"], "receipt.pdf");
    let doc_id = r["doc_id"].as_str().unwrap().to_string();
    assert!(!doc_id.is_empty());

    let (blob_len, blob): (i64, Vec<u8>) = conn
        .query_row("SELECT length(bytes), bytes FROM document_blobs WHERE doc_id = ?1", rusqlite::params![doc_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap();
    assert_eq!(blob_len as usize, bytes.len());
    assert_eq!(blob, bytes);

    let (filename, mime, got) = taxpacket::get_receipt_file(&conn, r["id"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(filename, "receipt.pdf");
    assert_eq!(mime, "application/pdf");
    assert_eq!(got, bytes);

    let list = taxpacket::list_receipts(&conn, Some("vat:2026Q4")).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["has_file"], true);
    assert_eq!(list[0]["doc_id"], doc_id);

    // 相同字节再归档到另一个申报包：documents / document_blobs 去重复用
    let r2 = archive(&mut conn, "cit:2026Q4", Some(("copy.pdf", "application/pdf", bytes)));
    assert_eq!(r2["doc_id"], doc_id);
    assert_eq!(r2["sha256"], sha(bytes));
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents WHERE kind = 'receipt'", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs), (1, 1));
    let (_, _, got2) = taxpacket::get_receipt_file(&conn, r2["id"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(got2, bytes);

    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn archive_receipt_without_file_has_no_blob_and_get_file_is_none() {
    let mut conn = seeded();
    let r = archive(&mut conn, "iit:2026-12", None);
    assert_eq!(r["has_file"], false);
    assert!(r["doc_id"].is_null());
    assert!(r["sha256"].is_null());
    let id = r["id"].as_str().unwrap();
    assert!(taxpacket::get_receipt_file(&conn, id).unwrap().is_none());
    assert!(taxpacket::get_receipt_file(&conn, "rcp_missing").unwrap().is_none());
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!(blobs, 0);
    let list = taxpacket::list_receipts(&conn, None).unwrap();
    assert_eq!(list[0]["has_file"], false);
}

#[test]
fn set_receipt_file_dedupes_replaces_and_delete_gc_by_reference_count() {
    let mut conn = seeded();
    let r1 = archive(&mut conn, "vat:2026Q4", None);
    let r2 = archive(&mut conn, "cit:2026Q4", None);
    let id1 = r1["id"].as_str().unwrap().to_string();
    let id2 = r2["id"].as_str().unwrap().to_string();

    let bytes_a = b"receipt attachment A".to_vec();
    let up1 = taxpacket::set_receipt_file(&conn, &id1, &bytes_a, "a.pdf", "application/pdf", "user").unwrap();
    assert_eq!(up1["has_file"], true);
    assert_eq!(up1["filename"], "a.pdf");
    assert_eq!(up1["sha256"], sha(&bytes_a));
    let doc1 = up1["doc_id"].as_str().unwrap().to_string();
    let (fname, mime, got) = taxpacket::get_receipt_file(&conn, &id1).unwrap().unwrap();
    assert_eq!((fname.as_str(), mime.as_str()), ("a.pdf", "application/pdf"));
    assert_eq!(got, bytes_a);

    // 同字节上传到另一张回执：复用同一 doc_id
    let up2 = taxpacket::set_receipt_file(&conn, &id2, &bytes_a, "copy.pdf", "application/pdf", "user").unwrap();
    assert_eq!(up2["doc_id"], doc1);
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents WHERE kind = 'receipt'", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs), (1, 1));

    // 替换 r1 为不同字节：生成新 doc；旧 doc 仍被 r2 引用，保留
    let bytes_b = b"receipt attachment B".to_vec();
    let up3 = taxpacket::set_receipt_file(&conn, &id1, &bytes_b, "b.pdf", "application/pdf", "user").unwrap();
    let doc2 = up3["doc_id"].as_str().unwrap().to_string();
    assert_ne!(doc2, doc1);
    assert_eq!(up3["sha256"], sha(&bytes_b));
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents WHERE kind = 'receipt'", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs), (2, 2));
    assert_eq!(taxpacket::get_receipt_file(&conn, &id1).unwrap().unwrap().2, bytes_b);
    assert_eq!(taxpacket::get_receipt_file(&conn, &id2).unwrap().unwrap().2, bytes_a);

    // 删除 r2：旧 doc 不再被引用 → documents + blob 一起清理
    taxpacket::delete_receipt(&conn, &id2).unwrap();
    assert!(taxpacket::get_receipt(&conn, &id2).unwrap().is_none());
    assert!(taxpacket::get_receipt_file(&conn, &id2).unwrap().is_none());
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs), (1, 1));
    assert_eq!(taxpacket::get_receipt_file(&conn, &id1).unwrap().unwrap().2, bytes_b);

    // 删除 r1：最后一个引用也没了 → 全部清理
    taxpacket::delete_receipt(&conn, &id1).unwrap();
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    let receipts: i64 = conn.query_row("SELECT COUNT(*) FROM receipts", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs, receipts), (0, 0, 0));
    // 幂等删除
    taxpacket::delete_receipt(&conn, &id1).unwrap();
    assert!(db::verify_event_chain(&conn).unwrap());
    let file_events: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'receipt.file'", [], |r| r.get(0)).unwrap();
    assert_eq!(file_events, 3);
}

#[test]
fn update_receipt_partial_fields_and_validation() {
    let mut conn = seeded();
    let r = archive(&mut conn, "iit:2026-12", None);
    let id = r["id"].as_str().unwrap().to_string();

    let up = taxpacket::update_receipt(&conn, &id, &json!({"name": "新名字", "amount_cents": 250000}), "user").unwrap();
    assert_eq!(up["id"], id);
    assert_eq!(up["name"], "新名字");
    assert_eq!(up["amount_cents"], 250000);
    // 未提供的字段保持不变
    assert_eq!(up["receipt_no"], "NO-1");
    assert_eq!(up["paid_at"], "2027-01-15");
    assert_eq!(up["note"], "已归档");
    assert_eq!(up["packet_id"], r["packet_id"]);
    assert_eq!(up["has_file"], false);

    // paid_at 传 null / "" 清空；note 清空；receipt_no 更新
    let up2 = taxpacket::update_receipt(&conn, &id, &json!({"paid_at": null, "note": "", "receipt_no": "SB-9"}), "user").unwrap();
    assert!(up2["paid_at"].is_null());
    assert_eq!(up2["note"], "");
    assert_eq!(up2["receipt_no"], "SB-9");
    let up3 = taxpacket::update_receipt(&conn, &id, &json!({"paid_at": "2027-02-01"}), "user").unwrap();
    assert_eq!(up3["paid_at"], "2027-02-01");
    let up4 = taxpacket::update_receipt(&conn, &id, &json!({"paid_at": "  "}), "user").unwrap();
    assert!(up4["paid_at"].is_null());
    // 空 body 不改字段也不写事件
    let up5 = taxpacket::update_receipt(&conn, &id, &json!({}), "user").unwrap();
    assert_eq!(up5["name"], "新名字");

    for bad in [
        json!({"amount_cents": 12.5}),
        json!({"amount_cents": -1}),
        json!({"amount_cents": "100"}),
        json!({"paid_at": "2027/02/01"}),
        json!({"paid_at": "2027-2-1"}),
        json!({"paid_at": 20270201}),
        json!({"name": ""}),
        json!({"name": "   "}),
        json!({"name": 123}),
        json!({"receipt_no": 5}),
        json!({"note": 5}),
        json!("not object"),
    ] {
        let err = taxpacket::update_receipt(&conn, &id, &bad, "user").expect_err(&format!("should fail: {}", bad));
        assert!(err.to_string().contains("invalid_arguments"), "unexpected error for {}: {}", bad, err);
    }
    let err = taxpacket::update_receipt(&conn, "rcp_missing", &json!({"name": "x"}), "user").unwrap_err();
    assert!(err.to_string().contains("receipt_not_found"), "{}", err);

    let n: i64 = conn.query_row("SELECT COUNT(*) FROM events WHERE action = 'receipt.update'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 4);
    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn set_receipt_file_enforces_8mb_limit_and_handles_missing_receipt() {
    let mut conn = seeded();
    let r = archive(&mut conn, "social:2026-12", None);
    let id = r["id"].as_str().unwrap().to_string();

    let err = taxpacket::set_receipt_file(&conn, &id, &[], "empty.pdf", "application/pdf", "user").unwrap_err();
    assert!(err.to_string().contains("invalid_arguments"), "{}", err);

    let too_big = vec![7u8; taxpacket::MAX_RECEIPT_FILE_BYTES + 1];
    let err = taxpacket::set_receipt_file(&conn, &id, &too_big, "big.pdf", "application/pdf", "user").unwrap_err();
    assert!(err.to_string().contains("invalid_arguments"), "{}", err);
    assert!(err.to_string().contains("8MB"), "{}", err);
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!(blobs, 0);
    let after = taxpacket::get_receipt(&conn, &id).unwrap().unwrap();
    assert_eq!(after["has_file"], false);
    assert!(after["doc_id"].is_null());

    // 恰好 8MB 允许
    let exact = vec![3u8; taxpacket::MAX_RECEIPT_FILE_BYTES];
    let up = taxpacket::set_receipt_file(&conn, &id, &exact, "max.bin", "application/octet-stream", "user").unwrap();
    assert_eq!(up["has_file"], true);
    assert_eq!(up["filename"], "max.bin");
    let (fname, mime, bytes) = taxpacket::get_receipt_file(&conn, &id).unwrap().unwrap();
    assert_eq!(fname, "max.bin");
    assert_eq!(mime, "application/octet-stream");
    assert_eq!(bytes.len(), taxpacket::MAX_RECEIPT_FILE_BYTES);
    assert!(bytes == exact);

    // 空 filename/mime 用默认值
    let up2 = taxpacket::set_receipt_file(&conn, &id, b"x", "  ", "", "user").unwrap();
    assert_eq!(up2["filename"], format!("{}.bin", id));
    let (fname, mime, got) = taxpacket::get_receipt_file(&conn, &id).unwrap().unwrap();
    assert_eq!(fname, format!("{}.bin", id));
    assert_eq!(mime, "application/octet-stream");
    assert_eq!(got, b"x");
    // 替换后旧的大 blob 被清理（无其他引用）
    let docs: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
    let blobs: i64 = conn.query_row("SELECT COUNT(*) FROM document_blobs", [], |r| r.get(0)).unwrap();
    assert_eq!((docs, blobs), (1, 1));

    let err = taxpacket::set_receipt_file(&conn, "rcp_missing", b"x", "x.bin", "application/octet-stream", "user").unwrap_err();
    assert!(err.to_string().contains("receipt_not_found"), "{}", err);
    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn save_flow_preserves_input_id_and_updated_at_only_on_insert() {
    let conn = db::in_memory().unwrap();
    let f = taxpacket::save_flow(
        &conn,
        FlowInput {
            system: "vat".into(),
            id: Some("flow_legacy_vat".into()),
            updated_at: Some("2026-12-20T10:00:00+08:00".into()),
            name: Some("增值税申报".into()),
            url: Some("https://example.test/vat".into()),
            script: Some("console.log(1)".into()),
            note: Some("迁移保留".into()),
        },
    )
    .unwrap();
    assert_eq!(f["id"], "flow_legacy_vat");
    assert_eq!(f["updated_at"], "2026-12-20T10:00:00+08:00");
    assert_eq!(f["system"], "vat");
    assert_eq!(f["name"], "增值税申报");

    // 已存在 system 的 upsert：保持原 id，updated_at 刷新（不采用入参的旧值）
    let f2 = taxpacket::save_flow(
        &conn,
        FlowInput {
            system: "vat".into(),
            id: Some("flow_other".into()),
            updated_at: Some("2020-01-01T00:00:00+08:00".into()),
            name: Some("增值税申报 v2".into()),
            url: None,
            script: Some("console.log(2)".into()),
            note: None,
        },
    )
    .unwrap();
    assert_eq!(f2["id"], "flow_legacy_vat");
    assert_eq!(f2["name"], "增值税申报 v2");
    assert_ne!(f2["updated_at"], "2020-01-01T00:00:00+08:00");
    assert_eq!(taxpacket::list_flows(&conn).unwrap().len(), 1);

    // 新 system 用入参 id；updated_at 缺省用当前时间
    let f3 = taxpacket::save_flow(
        &conn,
        FlowInput { system: "cit".into(), id: Some("flow_cit_1".into()), updated_at: None, name: None, url: None, script: None, note: None },
    )
    .unwrap();
    assert_eq!(f3["id"], "flow_cit_1");
    assert!(f3["updated_at"].as_str().unwrap().len() >= 19);
    assert_eq!(f3["name"], "cit");

    // 入参 id 被其他 system 占用 → 报错
    let conflict = taxpacket::save_flow(
        &conn,
        FlowInput { system: "iit".into(), id: Some("flow_cit_1".into()), updated_at: None, name: None, url: None, script: None, note: None },
    );
    assert!(conflict.is_err());
    assert!(taxpacket::get_flow(&conn, "iit").unwrap().is_none());
    assert!(db::verify_event_chain(&conn).unwrap());
}

#[test]
fn receipt_file_response_headers_block_xss_mimes() {
    use ai_ledger::api::receipt_file_response_headers;

    for (mime, expected_prefix) in [
        ("application/pdf", "inline;"),
        ("image/png", "inline;"),
        ("image/jpeg", "inline;"),
        ("image/webp", "inline;"),
        ("image/gif", "inline;"),
        ("text/plain; charset=utf-8", "inline;"),
    ] {
        let (safe_mime, disp) = receipt_file_response_headers("r.bin", mime);
        assert_eq!(safe_mime, mime, "allowlisted mime should pass through");
        assert!(disp.starts_with(expected_prefix), "mime {} -> {}", mime, disp);
    }

    for dangerous in [
        "text/html",
        "text/html; charset=utf-8",
        "image/svg+xml",
        "application/xhtml+xml",
        "application/javascript",
        "text/javascript",
        "application/octet-stream",
    ] {
        let (safe_mime, disp) = receipt_file_response_headers("evil.html", dangerous);
        assert_eq!(safe_mime, "application/octet-stream", "mime {} must be forced to octet-stream", dangerous);
        assert!(disp.starts_with("attachment;"), "mime {} must force attachment, got {}", dangerous, disp);
    }
}

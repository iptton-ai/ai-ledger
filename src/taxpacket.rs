//! 申报包 / 回执归档 / ego-browser 任务协议（flow 注册表）。
//! 设计：本模块只生成「申报包」和记录结果，不自动提交税局；提交与回执由用户确认后归档。
use crate::db::{append_event, now};
use crate::ledger;
use crate::service;
use crate::tax;
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize, Clone, Debug, Default)]
pub struct ReceiptInput {
    #[serde(default)] pub name: Option<String>,
    #[serde(default)] pub receipt_no: Option<String>,
    #[serde(default)] pub amount_cents: Option<i64>,
    #[serde(default)] pub paid_at: Option<String>,
    #[serde(default)] pub note: Option<String>,
    #[serde(default)] pub filename: Option<String>,
    #[serde(default)] pub mime: Option<String>,
    #[serde(default)] pub file_base64: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct FlowInput {
    pub system: String,
    #[serde(default)] pub id: Option<String>,
    #[serde(default)] pub updated_at: Option<String>,
    #[serde(default)] pub name: Option<String>,
    #[serde(default)] pub url: Option<String>,
    #[serde(default)] pub script: Option<String>,
    #[serde(default)] pub note: Option<String>,
}

fn short(prefix: &str) -> String { format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10]) }

/// 回执附件大小上限：8MB（与 /api/receipts/{id}/file 契约一致）。
pub const MAX_RECEIPT_FILE_BYTES: usize = 8 * 1024 * 1024;

/// 建回执字节表（幂等）。lead 在 DB 初始化处调用；各回执文件读写函数内部也会兜底调用。
pub fn ensure_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS document_blobs (
            doc_id TEXT PRIMARY KEY,
            bytes BLOB NOT NULL,
            created_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// 按 sha256 去重写 documents，并同步写 document_blobs（同 doc_id 覆盖字节）。返回 (doc_id, sha256)。
fn store_document_bytes(conn: &Connection, bytes: &[u8], filename: &str, mime: &str, kind: &str, source: &str, meta: &Value) -> Result<(String, String)> {
    use sha2::{Digest, Sha256};
    let digest = hex::encode(Sha256::digest(bytes));
    let ts = now();
    let existing: Option<String> = conn.query_row("SELECT id FROM documents WHERE sha256 = ?1", params![digest], |r| r.get(0)).optional()?;
    let doc_id = match existing {
        Some(d) => d,
        None => {
            let d = short("doc");
            conn.execute("INSERT INTO documents (id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![d, digest, filename, mime, kind, bytes.len() as i64, ts, source, meta.to_string()])?;
            d
        }
    };
    conn.execute("INSERT INTO document_blobs (doc_id, bytes, created_at) VALUES (?1,?2,?3) ON CONFLICT(doc_id) DO UPDATE SET bytes = excluded.bytes",
        params![doc_id, bytes, ts])?;
    Ok((doc_id, digest))
}

fn packet_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let fields: String = r.get(5)?; let steps: String = r.get(6)?; let checklist: String = r.get(7)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?, "obligation_id": r.get::<_, Option<String>>(1)?,
        "kind": r.get::<_, String>(2)?, "period": r.get::<_, String>(3)?, "title": r.get::<_, String>(4)?,
        "fields": serde_json::from_str::<Value>(&fields).unwrap_or(json!({})),
        "steps": serde_json::from_str::<Value>(&steps).unwrap_or(json!([])),
        "checklist": serde_json::from_str::<Value>(&checklist).unwrap_or(json!([])),
        "notes": r.get::<_, String>(8)?, "flow_system": r.get::<_, Option<String>>(9)?,
        "created_at": r.get::<_, String>(10)?, "updated_at": r.get::<_, String>(11)?,
        "submitted_at": r.get::<_, Option<String>>(12)?,
        "status": r.get::<_, String>(13)?,
    }))
}

const PACKET_COLS: &str = "id, obligation_id, kind, period, title, fields_json, steps_json, checklist_json, notes, flow_system, created_at, updated_at, submitted_at, status";

pub fn get_packet(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM tax_packets WHERE id = ?1", PACKET_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![id], packet_json)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

pub fn list_packets(conn: &Connection, obligation_id: Option<&str>) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    let sql = match obligation_id {
        Some(_) => format!("SELECT {} FROM tax_packets WHERE obligation_id = ?1 ORDER BY created_at DESC", PACKET_COLS),
        None => format!("SELECT {} FROM tax_packets ORDER BY created_at DESC LIMIT 200", PACKET_COLS),
    };
    let mut stmt = conn.prepare(&sql)?;
    if let Some(oid) = obligation_id {
        for r in stmt.query_map(params![oid], packet_json)? { out.push(r?); }
    } else {
        for r in stmt.query_map([], packet_json)? { out.push(r?); }
    }
    Ok(out)
}

fn obligation_row(conn: &Connection, obligation_id: &str) -> Result<Option<Value>> {
    let mut stmt = conn.prepare("SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note FROM tax_obligations WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![obligation_id], |r| Ok(json!({
        "id": r.get::<_, String>(0)?, "code": r.get::<_, String>(1)?, "kind": r.get::<_, String>(2)?,
        "title": r.get::<_, String>(3)?, "detail": r.get::<_, String>(4)?, "period": r.get::<_, String>(5)?,
        "due_at": r.get::<_, String>(6)?, "system": r.get::<_, String>(7)?, "evidence": r.get::<_, String>(8)?,
        "priority": r.get::<_, String>(9)?, "status": r.get::<_, String>(10)?, "note": r.get::<_, String>(11)?,
    })))?;
    Ok(rows.next().and_then(|r| r.ok()))
}

fn month_for_quarter(quarter: &str) -> String {
    // "2026Q4" -> "2026-10"
    let y = quarter.get(0..4).unwrap_or("2026");
    let q = quarter.get(5..6).and_then(|s| s.parse::<i32>().ok()).unwrap_or(1);
    format!("{}-{:02}", y, (q - 1) * 3 + 1)
}

fn period_month(period: &str) -> String {
    if period.contains('Q') { month_for_quarter(period) } else { period.to_string() }
}

/// 按义务生成申报包（幂等：同一义务已有未归档包则直接返回）。
pub fn generate_packet(conn: &mut Connection, obligation_id: &str, actor: &str) -> Result<Value> {
    let ob = obligation_row(conn, obligation_id)?.ok_or_else(|| anyhow!("obligation_not_found: 义务不存在 {}", obligation_id))?;
    if let Some(existing) = list_packets(conn, Some(obligation_id))?.into_iter().find(|p| p["status"] != "archived") {
        return Ok(existing);
    }
    let kind = ob["code"].as_str().unwrap_or("").to_string();
    let period = ob["period"].as_str().unwrap_or("").to_string();
    let title = format!("{} · 申报包", ob["title"].as_str().unwrap_or(""));
    let mut fields = json!({});
    let mut steps: Vec<String> = Vec::new();
    let mut checklist: Vec<Value> = Vec::new();
    let mut notes = String::new();
    let flow_system: Option<String> = match kind.as_str() {
        "vat" => {
            let month = month_for_quarter(&period);
            let ts = service::tax_summary(conn, &month, None, None)?;
            let vat = &ts["vat"];
            fields = json!({
                "quarter": period, "sales_cents": ts["sales_cents"], "general_cents": ts["general_cents"],
                "special_cents": ts["special_cents"], "unissued_cents": ts["unissued_cents"],
                "threshold_cents": vat["threshold_cents"], "over_threshold": vat["over_threshold"],
                "exempt_cents": vat["exempt_cents"], "vat_cents": vat["vat_cents"],
                "city_tax_cents": vat["city_tax_cents"], "surtax_cents": vat["surtax_cents"],
                "total_tax_cents": vat["total_tax_cents"], "policy_ids": vat["policy_ids"],
                "notes": vat["notes"]
            });
            steps = vec![
                "打开电子税务局（深圳）→ 我要办税 → 税费申报及缴纳 → 增值税及附加税费申报（小规模纳税人）".into(),
                format!("选择属期 {}，核对销售额：普票 {}、专票 {}、未开票 {}（分）", period, ts["general_cents"], ts["special_cents"], ts["unissued_cents"]),
                format!("核对本期应纳税额：增值税 {} 分 + 城建税 {} 分 + 附加 {} 分 = {} 分", vat["vat_cents"], vat["city_tax_cents"], vat["surtax_cents"], vat["total_tax_cents"]),
                "与申报包 fields 逐项核对；不一致时以电子税务局带出的数据为准并回填差异说明".into(),
                "提交申报 → 下载申报表 / 缴款凭证 → 在『回执归档』上传并填写回执编号、金额、日期".into(),
            ];
            checklist = vec![
                json!({"item": "销售额与账上收入、发票（普票/专票/未开票）核对一致", "done": false}),
                json!({"item": "30 万免税额度临界判断正确（超额全额计税，不是只对超出部分）", "done": false}),
                json!({"item": "专票部分不享受免税、按 1% 计税", "done": false}),
                json!({"item": "六税两费减半、附加税随增值税计算", "done": false}),
            ];
            notes = "本申报包为按账上已录入数据的估算；正式申报前须与发票、银行流水核对，以电子税务局口径为准。".into();
            Some("vat".into())
        }
        "cit" => {
            let month = month_for_quarter(&period);
            let ytd = ledger::ytd_net_profit(conn, &month)?;
            let cit = tax::cit_for(ytd, 0);
            fields = json!({"quarter": period, "ytd_profit_cents": ytd, "taxable_cents": cit.taxable_cents, "rate_bps": cit.rate_bps, "tax_cents": cit.tax_cents, "small_low_profit": cit.small_low_profit, "policy_ids": cit.policy_ids, "notes": cit.notes});
            steps = vec![
                "电子税务局 → 企业所得税月（季）度预缴纳税申报（A 类）".into(),
                format!("属期 {}：核对本年累计利润总额 {} 分、应纳税所得额 {} 分", period, ytd, cit.taxable_cents),
                format!("核对本期应补（退）所得税额 {} 分（小型微利实际税负 5%，年应纳税所得额 ≤300 万）", cit.tax_cents),
                "提交申报 → 下载申报表 / 缴款凭证 → 回执归档".into(),
            ];
            checklist = vec![json!({"item": "累计利润与利润表一致", "done": false}), json!({"item": "从业人数 ≤300、资产总额 ≤5000 万（小型微利条件）", "done": false})];
            notes = "企业所得税为累计预缴口径；年度汇算清缴（次年 5 月 31 日前）另办。".into();
            Some("cit".into())
        }
        "iit" => {
            let month = period_month(&period);
            let run: Option<(String, i64, i64, i64, i64)> = conn.query_row(
                "SELECT employee_name, gross_cents, personal_social_cents, iit_cents, net_cents FROM payroll_runs WHERE period = ?1 LIMIT 1",
                params![month], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).optional().ok().flatten();
            let (name, gross, personal, iit, net) = match run {
                Some(v) => v,
                None => {
                    let p = tax::payroll(&month, 500_000, 500_000, 0, None).map_err(|e| anyhow!(e))?;
                    ("（示例）员工".to_string(), p.gross_cents, p.personal_social_cents, p.iit_cents, p.net_cents)
                }
            };
            fields = json!({"month": month, "employee": name, "gross_cents": gross, "personal_social_cents": personal, "iit_cents": iit, "net_cents": net, "note": "工资薪金累计预扣法；减除费用 5,000/月"});
            steps = vec![
                "自然人电子税务局（扣缴端）→ 综合所得申报 → 正常工资薪金所得".into(),
                format!("核对 {} 月工资：应发 {} 分、个人社保 {} 分、本期个税 {} 分", month, gross, personal, iit),
                "提交申报 → 缴款（如有）→ 回执归档".into(),
            ];
            checklist = vec![json!({"item": "人员信息、专项附加扣除与工资表一致", "done": false}), json!({"item": "累计减除费用 5,000/月、累计预扣计算正确", "done": false})];
            notes = "未做工资表导入时按 5,000 元示例计算；请以实际工资表为准。".into();
            Some("iit".into())
        }
        "social" => {
            let month = period_month(&period);
            let wage = conn.query_row("SELECT declared_wage_cents FROM payroll_runs WHERE period = ?1 LIMIT 1", params![month], |r| r.get::<_, i64>(0)).optional().ok().flatten().unwrap_or(500_000);
            let s = tax::social_for(&month, wage, true).map_err(|e| anyhow!(e))?;
            fields = json!({"month": month, "declared_wage_cents": wage, "unit_total_cents": s.unit_total_cents, "personal_total_cents": s.personal_total_cents, "unit": s.unit, "personal": s.personal, "bases": s.bases, "notes": s.notes});
            steps = vec![
                "电子税务局 → 社保费管理 → 社保费申报".into(),
                format!("核对 {} 月缴费工资 {} 分：单位 {} 分、个人 {} 分", month, wage, s.unit_total_cents, s.personal_total_cents),
                "提交申报 → 缴款 → 回执归档".into(),
            ];
            checklist = vec![json!({"item": "缴费工资与工资表一致、险种基数上下限正确", "done": false}), json!({"item": "个人部分已从工资中代扣（其他应付款—代扣个人社保）", "done": false})];
            notes = "深圳 2026 社保参数；2027 年参数未公布前不套用旧值。".into();
            Some("social".into())
        }
        _ => {
            fields = json!({"obligation_id": obligation_id, "code": kind, "period": period, "detail": ob["detail"], "evidence": ob["evidence"], "system": ob["system"]});
            steps = vec![
                format!("按义务说明办理：{}", ob["detail"].as_str().unwrap_or("")),
                format!("办理系统：{}", ob["system"].as_str().unwrap_or("")),
                "完成后在『回执归档』上传回执或填写回执编号，义务将自动标记完成".into(),
            ];
            checklist = vec![json!({"item": "已按义务要求办理并取得回执", "done": false})];
            notes = format!("截止日 {}；{}", ob["due_at"].as_str().unwrap_or(""), ob["detail"].as_str().unwrap_or(""));
            None
        }
    };
    let id = short("pkt");
    let ts = now();
    conn.execute("INSERT INTO tax_packets (id, obligation_id, kind, period, title, status, fields_json, steps_json, checklist_json, notes, flow_system, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,'ready',?6,?7,?8,?9,?10,?11,?11)",
        params![id, obligation_id, kind, period, title, fields.to_string(), json!(steps).to_string(), json!(checklist).to_string(), notes, flow_system, ts])?;
    append_event(conn, actor, "packet.generate", "tax_packet", &id, &json!({"obligation_id": obligation_id, "kind": kind, "period": period}))?;
    get_packet(conn, &id)?.ok_or_else(|| anyhow!("packet_not_found"))
}

pub fn submit_packet(conn: &mut Connection, packet_id: &str, actor: &str) -> Result<Value> {
    let p = get_packet(conn, packet_id)?.ok_or_else(|| anyhow!("packet_not_found: 申报包不存在"))?;
    let status = p["status"].as_str().unwrap_or("");
    if status == "archived" { bail!("invalid_state: 已归档的申报包不能再提交"); }
    if status == "submitted" { return Ok(p); }
    let ts = now();
    conn.execute("UPDATE tax_packets SET status = 'submitted', submitted_at = ?1, updated_at = ?1 WHERE id = ?2", params![ts, packet_id])?;
    if let Some(oid) = p["obligation_id"].as_str() {
        conn.execute("UPDATE tax_obligations SET status = 'doing', updated_at = ?1 WHERE id = ?2 AND status IN ('pending','doing')", params![ts, oid]).ok();
    }
    append_event(conn, actor, "packet.submit", "tax_packet", packet_id, &json!({"obligation_id": p["obligation_id"]}))?;
    get_packet(conn, packet_id)?.ok_or_else(|| anyhow!("packet_not_found"))
}

pub fn archive_receipt(conn: &mut Connection, packet_id: &str, input: ReceiptInput, actor: &str) -> Result<Value> {
    ensure_schema(conn)?;
    let p = get_packet(conn, packet_id)?.ok_or_else(|| anyhow!("packet_not_found: 申报包不存在"))?;
    if p["status"].as_str() == Some("archived") { bail!("invalid_state: 该申报包已归档回执"); }
    let name = input.name.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("{} 回执", p["title"].as_str().unwrap_or("")));
    let ts = now();
    let mut doc_id: Option<String> = None;
    let mut sha: Option<String> = None;
    let mut filename: Option<String> = None;
    if let Some(b64) = input.file_base64.as_ref().filter(|s| !s.trim().is_empty()) {
        let data = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|e| anyhow!("invalid_arguments: 回执文件 base64 解码失败 {}", e))?;
        if data.is_empty() { bail!("invalid_arguments: 回执文件内容为空"); }
        if data.len() > MAX_RECEIPT_FILE_BYTES { bail!("invalid_arguments: 回执文件超过 8MB 上限"); }
        let fname = input.filename.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("{}.bin", packet_id));
        let mime = input.mime.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "application/octet-stream".into());
        let (did, digest) = store_document_bytes(conn, &data, &fname, &mime, "receipt", "receipt", &json!({"packet_id": packet_id, "obligation_id": p["obligation_id"]}))?;
        doc_id = Some(did); sha = Some(digest); filename = Some(fname);
    }
    let rid = short("rcp");
    let obligation_id: Option<String> = p["obligation_id"].as_str().map(|s| s.to_string());
    conn.execute("INSERT INTO receipts (id, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, doc_id, sha256, filename, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![rid, packet_id, obligation_id, name, input.receipt_no.clone().unwrap_or_default(), input.amount_cents.unwrap_or(0), input.paid_at.clone().unwrap_or_else(|| ts[..10].to_string()), input.note.clone().unwrap_or_default(), doc_id, sha, filename, ts])?;
    conn.execute("UPDATE tax_packets SET status = 'archived', updated_at = ?1 WHERE id = ?2", params![ts, packet_id])?;
    if let Some(oid) = p["obligation_id"].as_str() {
        let note = format!("已归档回执：{}（{}）", name, input.receipt_no.clone().unwrap_or_default());
        conn.execute("UPDATE tax_obligations SET status = 'done_self', note = ?1, updated_at = ?2 WHERE id = ?3", params![note, ts, oid])?;
    }
    append_event(conn, actor, "receipt.archive", "receipt", &rid, &json!({"packet_id": packet_id, "obligation_id": p["obligation_id"], "receipt_no": input.receipt_no, "amount_cents": input.amount_cents, "doc_id": doc_id}))?;
    let receipt = get_receipt(conn, &rid)?.ok_or_else(|| anyhow!("receipt_not_found"))?;
    Ok(json!({"receipt": receipt, "packet": get_packet(conn, packet_id)?}))
}

pub fn get_receipt(conn: &Connection, id: &str) -> Result<Option<Value>> {
    ensure_schema(conn)?;
    let mut stmt = conn.prepare("SELECT id, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, doc_id, sha256, filename, created_at, EXISTS(SELECT 1 FROM document_blobs b WHERE b.doc_id = receipts.doc_id) FROM receipts WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![id], receipt_json)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

fn receipt_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "packet_id": r.get::<_, Option<String>>(1)?, "obligation_id": r.get::<_, Option<String>>(2)?,
        "name": r.get::<_, String>(3)?, "receipt_no": r.get::<_, String>(4)?, "amount_cents": r.get::<_, i64>(5)?,
        "paid_at": r.get::<_, Option<String>>(6)?, "note": r.get::<_, String>(7)?, "doc_id": r.get::<_, Option<String>>(8)?,
        "sha256": r.get::<_, Option<String>>(9)?, "filename": r.get::<_, Option<String>>(10)?, "created_at": r.get::<_, String>(11)?,
        "has_file": r.get::<_, i64>(12)? != 0,
    }))
}

pub fn list_receipts(conn: &Connection, obligation_id: Option<&str>) -> Result<Vec<Value>> {
    ensure_schema(conn)?;
    let mut out = Vec::new();
    let sql = match obligation_id {
        Some(_) => "SELECT id, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, doc_id, sha256, filename, created_at, EXISTS(SELECT 1 FROM document_blobs b WHERE b.doc_id = receipts.doc_id) FROM receipts WHERE obligation_id = ?1 ORDER BY created_at DESC",
        None => "SELECT id, packet_id, obligation_id, name, receipt_no, amount_cents, paid_at, note, doc_id, sha256, filename, created_at, EXISTS(SELECT 1 FROM document_blobs b WHERE b.doc_id = receipts.doc_id) FROM receipts ORDER BY created_at DESC LIMIT 200",
    };
    let mut stmt = conn.prepare(sql)?;
    if let Some(oid) = obligation_id {
        for r in stmt.query_map(params![oid], receipt_json)? { out.push(r?); }
    } else {
        for r in stmt.query_map([], receipt_json)? { out.push(r?); }
    }
    Ok(out)
}

/// 局部更新回执元数据：body 可含 name / receipt_no / amount_cents / paid_at / note（缺省字段保持不变）。
/// paid_at 传 null 或 "" 表示清空；非空必须为 YYYY-MM-DD。写 events 审计。
pub fn update_receipt(conn: &Connection, id: &str, input: &Value, actor: &str) -> Result<Value> {
    let existing = get_receipt(conn, id)?.ok_or_else(|| anyhow!("receipt_not_found: 回执不存在"))?;
    if !input.is_object() { bail!("invalid_arguments: 请求体必须为 JSON 对象"); }
    let mut name = existing["name"].as_str().unwrap_or("").to_string();
    let mut receipt_no = existing["receipt_no"].as_str().unwrap_or("").to_string();
    let mut amount_cents = existing["amount_cents"].as_i64().unwrap_or(0);
    let mut paid_at: Option<String> = existing["paid_at"].as_str().map(|s| s.to_string());
    let mut note = existing["note"].as_str().unwrap_or("").to_string();
    let mut changed: Vec<&str> = Vec::new();
    if let Some(v) = input.get("name") {
        let s = v.as_str().ok_or_else(|| anyhow!("invalid_arguments: name 必须为字符串"))?.trim().to_string();
        if s.is_empty() { bail!("invalid_arguments: name 不能为空"); }
        name = s; changed.push("name");
    }
    if let Some(v) = input.get("receipt_no") {
        receipt_no = v.as_str().ok_or_else(|| anyhow!("invalid_arguments: receipt_no 必须为字符串"))?.trim().to_string();
        changed.push("receipt_no");
    }
    if let Some(v) = input.get("amount_cents") {
        if v.is_null() {
            amount_cents = 0;
        } else {
            let a = v.as_i64().ok_or_else(|| anyhow!("invalid_arguments: amount_cents 必须为整数分"))?;
            if a < 0 { bail!("invalid_arguments: amount_cents 不能为负"); }
            amount_cents = a;
        }
        changed.push("amount_cents");
    }
    if let Some(v) = input.get("paid_at") {
        match v {
            Value::Null => { paid_at = None; }
            Value::String(s) if s.trim().is_empty() => { paid_at = None; }
            Value::String(s) => {
                let t = s.trim();
                let strict_date = t.len() == 10
                    && t.is_ascii()
                    && t.as_bytes()[4] == b'-'
                    && t.as_bytes()[7] == b'-'
                    && chrono::NaiveDate::parse_from_str(t, "%Y-%m-%d").is_ok();
                if !strict_date {
                    bail!("invalid_arguments: paid_at 格式应为 YYYY-MM-DD");
                }
                paid_at = Some(t.to_string());
            }
            _ => bail!("invalid_arguments: paid_at 必须为 YYYY-MM-DD 字符串"),
        }
        changed.push("paid_at");
    }
    if let Some(v) = input.get("note") {
        note = match v { Value::Null => String::new(), Value::String(s) => s.clone(), _ => bail!("invalid_arguments: note 必须为字符串") };
        changed.push("note");
    }
    if changed.is_empty() { return Ok(existing); }
    conn.execute("UPDATE receipts SET name = ?1, receipt_no = ?2, amount_cents = ?3, paid_at = ?4, note = ?5 WHERE id = ?6",
        params![name, receipt_no, amount_cents, paid_at, note, id])?;
    append_event(conn, actor, "receipt.update", "receipt", id, &json!({
        "fields": changed, "name": name, "receipt_no": receipt_no, "amount_cents": amount_cents, "paid_at": paid_at, "note": note
    }))?;
    get_receipt(conn, id)?.ok_or_else(|| anyhow!("receipt_not_found: 回执不存在"))
}

/// 清理不再被引用的回执文档与字节：仅当没有其他回执引用、kind='receipt'、且没有发票引用时删除。
/// 返回 (文档是否删除, 字节是否删除)。
fn cleanup_orphan_receipt_doc(conn: &Connection, doc_id: &str) -> Result<(bool, bool)> {
    let refs: i64 = conn.query_row("SELECT COUNT(*) FROM receipts WHERE doc_id = ?1", params![doc_id], |r| r.get(0))?;
    if refs > 0 { return Ok((false, false)); }
    let kind: Option<String> = conn.query_row("SELECT kind FROM documents WHERE id = ?1", params![doc_id], |r| r.get(0)).optional()?;
    if kind.is_none() { return Ok((false, false)); }
    if kind.as_deref() != Some("receipt") { return Ok((false, false)); }
    let inv_refs: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE doc_id = ?1", params![doc_id], |r| r.get(0)).unwrap_or(0);
    if inv_refs > 0 { return Ok((false, false)); }
    let blob_deleted = conn.execute("DELETE FROM document_blobs WHERE doc_id = ?1", params![doc_id])? > 0;
    let doc_deleted = conn.execute("DELETE FROM documents WHERE id = ?1", params![doc_id])? > 0;
    Ok((doc_deleted, blob_deleted))
}

/// 删除回执；文档/字节仅在没有其他回执引用且不是被发票共享时删除。不存在时幂等返回 Ok。
pub fn delete_receipt(conn: &Connection, id: &str) -> Result<()> {
    ensure_schema(conn)?;
    let Some(r) = get_receipt(conn, id)? else { return Ok(()); };
    let doc_id = r["doc_id"].as_str().map(|s| s.to_string());
    conn.execute("DELETE FROM receipts WHERE id = ?1", params![id])?;
    let (doc_deleted, blob_deleted) = match doc_id.as_deref() {
        Some(did) => cleanup_orphan_receipt_doc(conn, did)?,
        None => (false, false),
    };
    append_event(conn, "user", "receipt.delete", "receipt", id, &json!({
        "doc_id": doc_id, "doc_deleted": doc_deleted, "blob_deleted": blob_deleted
    }))?;
    Ok(())
}

/// 给回执上传/替换附件：sha256 去重 documents，写 document_blobs；≤8MB（8*1024*1024）。
/// 返回更新后的回执 JSON（含 has_file）。
pub fn set_receipt_file(conn: &Connection, id: &str, bytes: &[u8], filename: &str, mime: &str, actor: &str) -> Result<Value> {
    ensure_schema(conn)?;
    let receipt = get_receipt(conn, id)?.ok_or_else(|| anyhow!("receipt_not_found: 回执不存在"))?;
    if bytes.is_empty() { bail!("invalid_arguments: 文件内容为空"); }
    if bytes.len() > MAX_RECEIPT_FILE_BYTES { bail!("invalid_arguments: 文件超过 8MB 上限"); }
    let fname = filename.trim();
    let fname = if fname.is_empty() { format!("{}.bin", id) } else { fname.to_string() };
    let mime_t = mime.trim();
    let mime = if mime_t.is_empty() { "application/octet-stream".to_string() } else { mime_t.to_string() };
    let old_doc_id = receipt["doc_id"].as_str().map(|s| s.to_string());
    let (doc_id, digest) = store_document_bytes(conn, bytes, &fname, &mime, "receipt", "receipt", &json!({"receipt_id": id, "packet_id": receipt["packet_id"]}))?;
    conn.execute("UPDATE receipts SET doc_id = ?1, sha256 = ?2, filename = ?3 WHERE id = ?4", params![doc_id, digest, fname, id])?;
    if let Some(old) = old_doc_id.as_deref() {
        if old != doc_id {
            cleanup_orphan_receipt_doc(conn, old)?;
        }
    }
    append_event(conn, actor, "receipt.file", "receipt", id, &json!({
        "doc_id": doc_id, "sha256": digest, "filename": fname, "mime": mime, "size_bytes": bytes.len()
    }))?;
    get_receipt(conn, id)?.ok_or_else(|| anyhow!("receipt_not_found: 回执不存在"))
}

/// 读取回执附件字节：返回 (filename, mime, bytes)；回执不存在或没有附件时返回 None。
pub fn get_receipt_file(conn: &Connection, id: &str) -> Result<Option<(String, String, Vec<u8>)>> {
    ensure_schema(conn)?;
    let row: Option<(Option<String>, String, String, Vec<u8>)> = conn.query_row(
        "SELECT r.filename, d.filename, d.mime, b.bytes FROM receipts r JOIN documents d ON d.id = r.doc_id JOIN document_blobs b ON b.doc_id = r.doc_id WHERE r.id = ?1",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?;
    Ok(row.map(|(rf, df, mime, bytes)| {
        let fname = rf
            .filter(|s| !s.trim().is_empty())
            .or_else(|| if df.trim().is_empty() { None } else { Some(df) })
            .unwrap_or_else(|| format!("{}.bin", id));
        let mime = if mime.trim().is_empty() { "application/octet-stream".to_string() } else { mime };
        (fname, mime, bytes)
    }))
}

// ───────────────────────────── ego-browser 任务协议（flow 注册表） ─────────────────────────────

fn flow_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "system": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
        "url": r.get::<_, String>(3)?, "script": r.get::<_, String>(4)?, "note": r.get::<_, String>(5)?,
        "updated_at": r.get::<_, String>(6)?,
    }))
}

pub fn list_flows(conn: &Connection) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT id, system, name, url, script, note, updated_at FROM flows ORDER BY system")?;
    let rows = stmt.query_map([], flow_json)?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn get_flow(conn: &Connection, system: &str) -> Result<Option<Value>> {
    let mut stmt = conn.prepare("SELECT id, system, name, url, script, note, updated_at FROM flows WHERE system = ?1")?;
    let mut rows = stmt.query_map(params![system], flow_json)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

pub fn save_flow(conn: &Connection, input: FlowInput) -> Result<Value> {
    let system = input.system.trim().to_string();
    if system.is_empty() { bail!("invalid_arguments: system 必填"); }
    let name = input.name.unwrap_or_else(|| system.clone());
    // 迁移可保留原 id / updated_at（仅新建时生效；已存在 system 的 upsert 保持原 id 并刷新 updated_at）。
    let input_id = input.id.as_deref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let input_updated_at = input.updated_at.as_deref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let existing: Option<String> = conn.query_row("SELECT id FROM flows WHERE system = ?1", params![system], |r| r.get(0)).optional()?;
    let ts = now();
    match existing {
        Some(id) => {
            conn.execute("UPDATE flows SET name = ?1, url = ?2, script = ?3, note = ?4, updated_at = ?5 WHERE id = ?6",
                params![name, input.url.unwrap_or_default(), input.script.unwrap_or_default(), input.note.unwrap_or_default(), ts, id])?;
        }
        None => {
            let id = match input_id {
                Some(id) => {
                    let taken: Option<String> = conn.query_row("SELECT system FROM flows WHERE id = ?1", params![id], |r| r.get(0)).optional()?;
                    if let Some(other) = taken {
                        bail!("invalid_arguments: flow id 已被 system={} 占用", other);
                    }
                    id
                }
                None => short("flow"),
            };
            let updated_at = input_updated_at.unwrap_or_else(|| ts.clone());
            conn.execute("INSERT INTO flows (id, system, name, url, script, note, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![id, system, name, input.url.unwrap_or_default(), input.script.unwrap_or_default(), input.note.unwrap_or_default(), updated_at])?;
        }
    }
    append_event(conn, "user", "flow.save", "flow", &system, &json!({"system": system}))?;
    get_flow(conn, &system)?.ok_or_else(|| anyhow!("flow_not_found"))
}

pub fn delete_flow(conn: &Connection, system: &str) -> Result<()> {
    conn.execute("DELETE FROM flows WHERE system = ?1", params![system])?;
    append_event(conn, "user", "flow.delete", "flow", system, &json!({}))?;
    Ok(())
}

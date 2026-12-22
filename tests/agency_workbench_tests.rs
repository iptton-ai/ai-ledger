//! 第二期：代账全局视角工作台与批量收票按税号防串账分拣集成测试。
//! 覆盖：overview、matrix（筛选）、review-queue、calendar、intake/dispatch（正常分拣 + 重复 + 未匹配拦截）。

use ai_ledger::{api, AppState};
use base64::Engine;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let p = std::env::temp_dir().join(format!("{}-{}", prefix, uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn spawn_app() -> (String, TempDir) {
    let tmp = TempDir::new("ai-ledger-ag");
    let src_data = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    for entry in std::fs::read_dir(&src_data).unwrap().flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("json") {
            std::fs::copy(&p, data_dir.join(p.file_name().unwrap())).unwrap();
        }
    }
    let db_path = data_dir.join("ai-ledger.db");
    let static_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static");
    let state = AppState::init(&db_path, data_dir, static_dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, api::router(state)).await.unwrap();
    });
    (format!("http://127.0.0.1:{}", addr.port()), tmp)
}

fn b64_json(v: &Value) -> String {
    base64::engine::general_purpose::STANDARD.encode(v.to_string().as_bytes())
}

#[tokio::test]
async fn agency_overview_matrix_review_and_calendar() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    // 获取默认公司税号
    let list_res: Value = client
        .get(format!("{}/api/agency/companies", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let default_tax = list_res["companies"][0]["tax_no"].as_str().unwrap().to_string();
    assert!(!default_tax.is_empty());

    // 新建公司 B
    let b_res: Value = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳乙科技测试有限公司",
            "short_name": "乙科技",
            "tax_no": "91440300MA5BBBB002",
            "region": "深圳",
            "taxpayer_type": "small_scale",
            "fiscal_year": 2026
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid_b = b_res["company"]["id"].as_str().unwrap().to_string();

    // 在 B 公司建一条被拦截提案（小规模借记进项税 2221.01）
    let p_res = client
        .post(format!("{}/api/c/{}/proposals", base, cid_b))
        .json(&json!({
            "kind": "voucher",
            "title": "B公司违规抵扣测试",
            "date": "2026-12-10",
            "summary": "测试拦截",
            "lines": [
                {"account": "5602.02", "debit_cents": 10000, "credit_cents": 0},
                {"account": "2221.01", "debit_cents": 100, "credit_cents": 0},
                {"account": "1002.01", "debit_cents": 0, "credit_cents": 10100}
            ],
            "evidence": ["inv-b-blocked"],
            "confidence": "high",
            "explanation": "测试"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(p_res.status(), StatusCode::OK);

    // 1. overview
    let ov: Value = client
        .get(format!("{}/api/agency/overview?period=2026-12", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov["kpi"]["active_companies"], 2);
    assert!(ov["kpi"]["blocked_proposals"].as_i64().unwrap() >= 1);
    assert_eq!(ov["funnel"].as_array().unwrap().len(), 5);

    // 2. matrix & filtering
    let mat_all: Value = client
        .get(format!("{}/api/agency/matrix?period=2026-12", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mat_all["count"], 2);

    let mat_q: Value = client
        .get(format!("{}/api/agency/matrix?period=2026-12&q=乙科技", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mat_q["count"], 1);
    assert_eq!(mat_q["companies"][0]["company_id"], cid_b);

    // 3. review-queue
    let rq: Value = client
        .get(format!("{}/api/agency/review-queue", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(rq["summary"]["blocked"].as_i64().unwrap() >= 1);
    let first = &rq["items"][0];
    assert_eq!(first["status"], "blocked");
    assert_eq!(first["company_id"], cid_b);
    assert_eq!(first["tax_no"], "91440300MA5BBBB002");

    // 4. calendar
    let cal: Value = client
        .get(format!("{}/api/agency/calendar?period=2026-12", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cal["count"].as_i64().unwrap() > 0);
    assert!(!cal["groups"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn agency_intake_dispatch_routes_by_tax_no_and_blocks_unknown() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    let list_res: Value = client
        .get(format!("{}/api/agency/companies", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let default_tax = list_res["companies"][0]["tax_no"].as_str().unwrap().to_string();

    let b_res: Value = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳收票测试公司",
            "short_name": "收票测试",
            "tax_no": "91440300MA5DISP002",
            "region": "深圳",
            "taxpayer_type": "small_scale",
            "fiscal_year": 2026
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid_b = b_res["company"]["id"].as_str().unwrap().to_string();

    let inv_default = json!({
        "invoice_no": "26990000000000000001",
        "invoice_type": "数电票（普通发票）",
        "invoice_date": "2026-12-12",
        "seller": "某供应商A",
        "seller_tax_no": "91440300SUPPLIER01",
        "buyer": "默认公司",
        "buyer_tax_no": default_tax,
        "amount_cents": 10000,
        "tax_cents": 100,
        "total_cents": 10100
    });
    let inv_b = json!({
        "invoice_no": "26990000000000000002",
        "invoice_type": "数电票（普通发票）",
        "invoice_date": "2026-12-13",
        "seller": "深圳收票测试公司",
        "seller_tax_no": "91440300MA5DISP002",
        "buyer": "某客户C",
        "buyer_tax_no": "91440300CLIENT0003",
        "amount_cents": 50000,
        "tax_cents": 500,
        "total_cents": 50500
    });
    let inv_unknown = json!({
        "invoice_no": "26990000000000000003",
        "invoice_type": "数电票（普通发票）",
        "invoice_date": "2026-12-14",
        "seller": "陌生公司X",
        "seller_tax_no": "91440300UNKNOWN001",
        "buyer": "陌生公司Y",
        "buyer_tax_no": "91440300UNKNOWN002",
        "amount_cents": 30000,
        "tax_cents": 0,
        "total_cents": 30000
    });

    let disp_resp: Value = client
        .post(format!("{}/api/agency/intake/dispatch", base))
        .json(&json!({
            "files": [
                {"filename": "a.json", "mime": "application/json", "content_base64": b64_json(&inv_default)},
                {"filename": "b.json", "mime": "application/json", "content_base64": b64_json(&inv_b)},
                {"filename": "x.json", "mime": "application/json", "content_base64": b64_json(&inv_unknown)}
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(disp_resp["summary"]["dispatched"], 2);
    assert_eq!(disp_resp["summary"]["unmatched"], 1);
    let results = disp_resp["results"].as_array().unwrap();
    assert_eq!(results[0]["company_id"], "cmp_default");
    assert_eq!(results[0]["direction"], "purchase");
    assert_eq!(results[1]["company_id"], cid_b);
    assert_eq!(results[1]["direction"], "sale");
    assert_eq!(results[2]["status"], "unmatched");

    // 确认物理隔离：B 公司只有 1 张发票且不是 A 公司的
    let b_invs: Value = client
        .get(format!("{}/api/c/{}/invoices", base, cid_b))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let arr = b_invs["invoices"].as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["invoice_no"], "26990000000000000002");

    // 重复投递同一张发票：识别为 duplicate
    let dup_resp: Value = client
        .post(format!("{}/api/agency/intake/dispatch", base))
        .json(&json!({
            "files": [
                {"filename": "b-dup.json", "mime": "application/json", "content_base64": b64_json(&inv_b)}
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dup_resp["summary"]["duplicate"], 1);
}

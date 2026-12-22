//! 多公司物理隔离底座（一公司一 SQLite + agency.db）集成测试。
//! 起真实 HTTP 服务（随机空闲端口 + 临时隔离目录），覆盖：
//! 旧单库接管、空白建账、深圳/小规模边界校验、双公司防串账、路径与头冲突拦截、
//! 归档只读锁与恢复、单户交接包 zip 导出、响应头 X-Company-Id / X-Company-Tax-No。

use ai_ledger::{api, AppState};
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
    let tmp = TempDir::new("ai-ledger-mc");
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

#[tokio::test]
async fn adopt_default_and_create_blank_company() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    // 默认老库无损接管
    let list: Value = client
        .get(format!("{}/api/agency/companies", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let companies = list["companies"].as_array().unwrap();
    assert_eq!(companies.len(), 1);
    assert_eq!(companies[0]["id"], "cmp_default");
    assert!(companies[0]["voucher_count"].as_i64().unwrap() >= 90);

    // 新建空白深圳市小规模公司
    let resp = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳测试乙科技有限公司",
            "short_name": "测试乙",
            "tax_no": "91440300MA5TEST002",
            "region": "深圳",
            "taxpayer_type": "small_scale",
            "district": "南山区",
            "fiscal_year": 2026,
            "color_tag": "#2c5d8f"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let created: Value = resp.json().await.unwrap();
    let cid_b = created["company"]["id"].as_str().unwrap().to_string();
    assert_ne!(cid_b, "cmp_default");

    // 校验新公司完全空白，无默认公司数据串联，且响应头回显正确
    let r_b = client
        .get(format!("{}/api/c/{}/vouchers", base, cid_b))
        .send()
        .await
        .unwrap();
    assert_eq!(r_b.status(), StatusCode::OK);
    assert_eq!(r_b.headers().get("x-company-id").unwrap(), cid_b.as_str());
    assert_eq!(r_b.headers().get("x-company-tax-no").unwrap(), "91440300MA5TEST002");
    let vch_b: Value = r_b.json().await.unwrap();
    assert_eq!(vch_b["count"], 0);

    // 默认公司凭证不受影响
    let r_a = client
        .get(format!("{}/api/c/cmp_default/vouchers", base))
        .send()
        .await
        .unwrap();
    assert_eq!(r_a.status(), StatusCode::OK);
    assert_eq!(r_a.headers().get("x-company-id").unwrap(), "cmp_default");
    let vch_a: Value = r_a.json().await.unwrap();
    assert!(vch_a["count"].as_i64().unwrap() >= 90);
}

#[tokio::test]
async fn scope_validation_and_duplicate_tax_no() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    // 拒绝一般纳税人
    let r1 = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳一般纳税人测试",
            "tax_no": "91440300GENERAL001",
            "taxpayer_type": "general",
            "region": "深圳"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let b1: Value = r1.json().await.unwrap();
    assert_eq!(b1["code"], "invalid_arguments");

    // 拒绝非深圳地区
    let r2 = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "广州测试公司",
            "tax_no": "91440100GZTEST0001",
            "taxpayer_type": "small_scale",
            "region": "广州"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let b2: Value = r2.json().await.unwrap();
    assert_eq!(b2["code"], "invalid_arguments");

    // 正常创建后重复税号被 409 拦截
    let r3 = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳重复税号测试一",
            "tax_no": "91440300DUPTAX0001",
            "region": "深圳"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), StatusCode::OK);

    let r4 = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳重复税号测试二",
            "tax_no": "91440300DUPTAX0001",
            "region": "深圳"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r4.status(), StatusCode::CONFLICT);
    let b4: Value = r4.json().await.unwrap();
    assert_eq!(b4["code"], "duplicate_tax_no");
}

#[tokio::test]
async fn cross_company_isolation_mismatch_and_archive_readonly() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    let created: Value = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳隔离测试公司",
            "tax_no": "91440300ISO0000001",
            "region": "深圳",
            "fiscal_year": 2026
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid_b = created["company"]["id"].as_str().unwrap().to_string();

    // 路径与请求头不一致 → 400 company_mismatch
    let mm = client
        .get(format!("{}/api/c/{}/vouchers", base, cid_b))
        .header("X-Company-Id", "cmp_default")
        .send()
        .await
        .unwrap();
    assert_eq!(mm.status(), StatusCode::BAD_REQUEST);
    let mm_body: Value = mm.json().await.unwrap();
    assert_eq!(mm_body["code"], "company_mismatch");

    // 在 B 公司创建一个提案
    let rp = client
        .post(format!("{}/api/c/{}/proposals", base, cid_b))
        .json(&json!({
            "kind": "voucher",
            "title": "B公司测试办公费",
            "date": "2026-12-10",
            "summary": "B公司购买办公用品",
            "lines": [
                {"account": "5602.02", "debit_cents": 20000, "credit_cents": 0},
                {"account": "1002.01", "debit_cents": 0, "credit_cents": 20000}
            ],
            "evidence": ["收据 B-001"],
            "confidence": "high",
            "explanation": "测试隔离"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rp.status(), StatusCode::OK);
    let prop: Value = rp.json().await.unwrap();
    let pid_b = prop["id"].as_str().unwrap().to_string();

    // 默认公司里绝看不到 B 公司的提案
    let list_a: Value = client
        .get(format!("{}/api/c/cmp_default/proposals", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let found_in_a = list_a["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"].as_str() == Some(&pid_b));
    assert!(!found_in_a, "B公司提案泄漏到默认公司！");

    // 归档 B 公司后变为只读：GET 允许，POST 拦截返回 409 company_archived
    let arch = client
        .post(format!("{}/api/agency/companies/{}/archive", base, cid_b))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(arch.status(), StatusCode::OK);

    let g_arch = client
        .get(format!("{}/api/c/{}/vouchers", base, cid_b))
        .send()
        .await
        .unwrap();
    assert_eq!(g_arch.status(), StatusCode::OK);

    let p_arch = client
        .post(format!("{}/api/c/{}/proposals/{}/confirm", base, cid_b, pid_b))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(p_arch.status(), StatusCode::CONFLICT);
    let p_arch_body: Value = p_arch.json().await.unwrap();
    assert_eq!(p_arch_body["code"], "company_archived");

    // 恢复后可正常确认
    let unarch = client
        .post(format!("{}/api/agency/companies/{}/unarchive", base, cid_b))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unarch.status(), StatusCode::OK);

    let conf = client
        .post(format!("{}/api/c/{}/proposals/{}/confirm", base, cid_b, pid_b))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(conf.status(), StatusCode::OK);

    // 导出单户交接包 zip（非空且是 PK zip 头）
    let hz = client
        .get(format!("{}/api/agency/companies/{}/handover", base, cid_b))
        .send()
        .await
        .unwrap();
    assert_eq!(hz.status(), StatusCode::OK);
    let zip_bytes = hz.bytes().await.unwrap();
    assert!(zip_bytes.len() > 200);
    assert_eq!(&zip_bytes[0..2], b"PK");

    // 全局审计哈希链校验通过
    let audit: Value = client
        .get(format!("{}/api/agency/audit/verify", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(audit["ok"], true);
}

#[tokio::test]
async fn blank_company_has_no_overdue_historical_obligations_and_no_hardcoded_demo_copy() {
    let (base, _tmp) = spawn_app().await;
    let client = reqwest::Client::new();

    let created: Value = client
        .post(format!("{}/api/agency/companies", base))
        .json(&json!({
            "name": "深圳新设立测试有限公司",
            "tax_no": "91440300MA5NEW0001",
            "district": "南山区"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid = created["company"]["id"].as_str().unwrap().to_string();

    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let period = &today[0..7];
    let dash: Value = client
        .get(format!("{}/api/c/{}/dashboard?period={}", base, cid, period))
        .header("X-Company-Id", &cid)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dash["overdue_count"], 0, "新建空白公司不应自带建账前逾期事项");

    let obs: Value = client
        .get(format!("{}/api/c/{}/obligations", base, cid))
        .header("X-Company-Id", &cid)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let list = obs["obligations"].as_array().unwrap();
    assert!(!list.is_empty(), "应生成未来的法定办税事项");
    for item in list {
        let due_at = item["due_at"].as_str().unwrap_or("");
        assert!(due_at >= today.as_str(), "不应包含早于今天的待办事项: {} ({})", item["id"], due_at);
        let detail = item["detail"].as_str().unwrap_or("");
        assert!(!detail.contains("1,425.83"), "模板文案不应残留单公司硬编码数字: {}", detail);
    }
}

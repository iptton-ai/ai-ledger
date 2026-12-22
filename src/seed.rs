//! 首次启动种子：66 科目 + 二级明细 + 12 条政策 + 95 张迁移凭证 + 义务日历 + 演示发票 + 12 月工资待确认提案。
use crate::db::append_event;
use crate::models::*;
use crate::proposal::{self, NewProposalInput};
use crate::service;
use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::Path;

const EMBEDDED_ACCOUNTS_66: &str = include_str!("../data/accounts_66.json");
const EMBEDDED_SUBACCOUNTS: &str = include_str!("../data/subaccounts.json");
const EMBEDDED_POLICIES: &str = include_str!("../data/policies.json");

fn read_json(path: &Path) -> Result<Value> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    Ok(serde_json::from_str(&text)?)
}

/// 读取通用静态字典：data_dir 下存在同名文件则优先读磁盘，否则回退编译期内嵌副本。
fn read_dict_json(data_dir: &Path, filename: &str, embedded: &str) -> Result<Value> {
    let path = data_dir.join(filename);
    if path.is_file() {
        return read_json(&path);
    }
    serde_json::from_str(embedded).with_context(|| format!("parse embedded {}", filename))
}

pub fn seed_all(conn: &mut Connection, data_dir: &Path) -> Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM companies", [], |r| r.get(0))?;
    if count > 0 { ensure_subaccounts(conn, data_dir)?; return Ok(()); }

    // 没有个人种子文件（如打包桌面版 / DSH 插件 / 外部用户空目录冷启动）时，
    // 走空白公司初始化，仅使用内嵌通用字典，绝不灌入任何个人或演示账套数据。
    if !data_dir.join("seed_company.json").is_file() {
        return init_blank_company(
            conn,
            data_dir,
            &crate::tenant::CreateCompanyInput {
                name: "我的公司".into(),
                short_name: Some("我的公司".into()),
                tax_no: String::new(),
                taxpayer_type: Some("small_scale".into()),
                standard: Some("small_enterprise".into()),
                region: Some("全国".into()),
                district: None,
                authority: None,
                social_unit: None,
                fiscal_year: None,
                established_date: None,
                bank_name: Some("基本户".into()),
                color_tag: None,
            },
        );
    }

    // 1) company
    let c = read_json(&data_dir.join("seed_company.json"))?;
    conn.execute("INSERT INTO companies (id, name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, employee_count, fiscal_year, accountant_json, created_at) VALUES (1,?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,datetime('now'))",
        params![c["name"].as_str().unwrap_or(""), c["tax_no"].as_str().unwrap_or(""), c["taxpayer_type"].as_str().unwrap_or("small_scale"), c["standard"].as_str().unwrap_or("small_enterprise"), c["region"].as_str().unwrap_or("深圳"), c["city"].as_str(), c["district"].as_str(), c["authority"].as_str(), c["social_unit"].as_str(), c["employee_count"].as_i64().unwrap_or(1), c["fiscal_year"].as_i64().unwrap_or(2026), c["accountant"].to_string()])?;

    // 2) accounts: 66 standard + 21 subaccounts
    let std_accounts = read_dict_json(data_dir, "accounts_66.json", EMBEDDED_ACCOUNTS_66)?;
    for a in std_accounts.as_array().unwrap_or(&vec![]) {
        conn.execute("INSERT INTO accounts (code, name, official_name, category, kind, normal_balance, is_standard, is_active, parent_code, report_line, aux_required, note) VALUES (?1,?2,?3,?4,?5,?6,1,?7,NULL,?8,?9,?10)",
            params![a["code"].as_str().unwrap_or(""), a["name"].as_str().unwrap_or(""), a["official_name"].as_str().unwrap_or(""), a["category"].as_str().unwrap_or(""), a["kind"].as_str().unwrap_or(""), a["normal_balance"].as_str().unwrap_or("debit"), if a["default_enabled"].as_bool().unwrap_or(false) { 1 } else { 0 }, a["report_line"].as_str(), a["aux_required"].as_str(), a["note"].as_str().unwrap_or("")])?;
    }
    ensure_subaccounts(conn, data_dir)?;

    // 3) policies
    let policies = read_dict_json(data_dir, "policies.json", EMBEDDED_POLICIES)?;
    for p in policies.as_array().unwrap_or(&vec![]) {
        conn.execute("INSERT INTO policies (id, topic, title, doc_no, url, effective_from, effective_to, region, taxpayer_type, article, summary, last_checked_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![p["id"].as_str().unwrap_or(""), p["topic"].as_str().unwrap_or(""), p["title"].as_str().unwrap_or(""), p["doc_no"].as_str().unwrap_or(""), p["url"].as_str().unwrap_or(""), p["effective_from"].as_str().unwrap_or("2020-01-01"), p["effective_to"].as_str(), p["region"].as_str().unwrap_or("全国"), p["taxpayer_type"].as_str().unwrap_or("all"), p["article"].as_str().unwrap_or(""), p["summary"].as_str().unwrap_or(""), p["last_checked_at"].as_str().unwrap_or("2026-12-18")])?;
    }

    // 4) periods: 2025-12 .. 2026-10 已结账（历史代账账套）；2026-11、2026-12 开放
    let mut periods: Vec<String> = Vec::new();
    let mut y = 2025; let mut m = 12;
    while !(y == 2027) {
        let p = format!("{:04}-{:02}", y, m);
        periods.push(p.clone());
        if m == 12 { y += 1; m = 1; } else { m += 1; }
        if y == 2027 { break; }
    }
    for p in &periods {
        let closed = p.as_str() <= "2026-10";
        conn.execute("INSERT INTO periods (period, status, closed_at, closed_by) VALUES (?1, ?2, ?3, ?4)",
            params![p, if closed { "closed" } else { "open" }, if closed { Some("2026-12-11T11:30:00+08:00") } else { None }, if closed { Some("migration") } else { None }])?;
    }

    // 5) 95 migrated vouchers → new ledger (cents)
    let vouchers = read_json(&data_dir.join("seed_vouchers.json"))?;
    let mut seq_by_period: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let mut total_debit = 0i64;
    let mut legacy_map: Vec<(String, String, String)> = Vec::new();
    for v in vouchers.as_array().unwrap_or(&vec![]) {
        let period = v["period"].as_str().unwrap_or("").to_string();
        let seq = { let s = seq_by_period.entry(period.clone()).or_insert(0); *s += 1; *s };
        let id = format!("vch_mig_{:03}", legacy_map.len() + 1);
        let no = format!("记-{}-{:03}", period, seq);
        let lines = v["lines"].as_array().cloned().unwrap_or_default();
        let mut dsum = 0i64; for l in &lines { dsum += l["debit_cents"].as_i64().unwrap_or(0); }
        total_debit += dsum;
        let evidence = json!([{"type": "migration", "source": "opc-tax state.json", "legacy_id": v["legacy_id"], "note": "由 dsh-opc-tax 迁移；原件与审计事件保留"}]);
        conn.execute("INSERT INTO vouchers (id, no, seq, period, date, summary, status, source, evidence_json, created_at, posted_at) VALUES (?1,?2,?3,?4,?5,?6,'posted','migration',?7,'2026-12-18T09:00:00+08:00','2026-12-18T09:00:00+08:00')",
            params![id, no, seq, period, v["date"].as_str().unwrap_or(""), v["summary"].as_str().unwrap_or(""), evidence.to_string()])?;
        for (i, l) in lines.iter().enumerate() {
            conn.execute("INSERT INTO voucher_lines (voucher_id, line_no, account_code, debit_cents, credit_cents) VALUES (?1,?2,?3,?4,?5)",
                params![id, (i + 1) as i64, l["account"].as_str().unwrap_or(""), l["debit_cents"].as_i64().unwrap_or(0), l["credit_cents"].as_i64().unwrap_or(0)])?;
        }
        legacy_map.push((id, no, v["summary"].as_str().unwrap_or("").to_string()));
    }

    // 6) obligations (2026-01 .. 2027-06) + legacy statuses
    service::seed_obligations(conn, "2026-01-01", "2027-06-30")?;
    let statuses = read_json(&data_dir.join("seed_legacy_statuses.json"))?;
    if let Some(obj) = statuses.as_object() {
        for (id, val) in obj {
            let st_raw = val["status"].as_str().unwrap_or("pending");
            let st = if st_raw == "done" { "done_self" } else { st_raw };
            let note = val["note"].as_str().unwrap_or("");
            conn.execute("UPDATE tax_obligations SET status = ?1, note = ?2 WHERE id = ?3", params![st, note, id]).ok();
        }
    }

    // 7) 演示发票（来自 Stitch 02 设计稿的华为云 12 月数电票；不声称已联网查验）
    let buyer = c["name"].as_str().unwrap_or(""); let buyer_tax = c["tax_no"].as_str().unwrap_or("");
    conn.execute("INSERT INTO invoices (id, invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no, amount_cents, tax_cents, total_cents, verify_status, status, raw_json, created_at) VALUES ('inv_demo_huawei_202612','26327000000000000000','数电票（普通发票）','2026-12-05','华为云计算技术有限公司',NULL,?1,?2,10000,0,10000,'unverified','parsed',?3,'2026-12-18T09:00:00+08:00')",
        params![buyer, buyer_tax, json!({"source": "stitch-demo-02", "note": "演示票据：金额与字段来自设计稿，未联网查验"}).to_string()])?;

    let acct_count: i64 = conn.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))?;
    let pol_count: i64 = conn.query_row("SELECT COUNT(*) FROM policies", [], |r| r.get(0))?;
    append_event(conn, "system", "migrate", "ledger", "opc-tax-state", &json!({"vouchers": legacy_map.len(), "total_debit_cents": total_debit, "accounts": acct_count, "policies": pol_count}))?;

    // 8) 待确认提案：华为云 12 月数电票（来自设计稿 02；金额与字段为演示票据）
    //    不自动入账：AI 只生成提案，确认后由确定性引擎过账。
    let p1 = NewProposalInput {
        kind: "voucher".into(), title: "记一笔：华为云 12 月云服务费".into(), date: "2026-12-05".into(),
        summary: "华为云 12 月云服务费".into(),
        lines: vec![
            LineInput { account: "5602.01".into(), debit_cents: 10000, credit_cents: 0, memo: Some("华为云 12 月云服务".into()), aux: None },
            LineInput { account: "1002.01".into(), debit_cents: 0, credit_cents: 10000, memo: Some("微众银行支付".into()), aux: None },
        ],
        evidence: vec![json!("数电票 26327000000000000000（¥100.00，2026-12-05，华为云计算技术有限公司）"), json!("已查重：首次出现")],
        assumptions: vec!["这笔发票已由微众银行支付（银行流水尚未导入，待你确认）".into()],
        questions: vec![], confidence: "high".into(),
        explanation: "小规模纳税人进项税额不得抵扣，按价税合计 ¥100.00 计入管理费用—云服务；增值税影响为 0。".into(),
        policy_refs: vec!["vat-small-2023-19".into(), "vat-accounting-2016-22".into()], no_invoice_reason: None,
        invoice_no: Some("26327000000000000000".into()),
        extra: Default::default(),
    };
    proposal::create(conn, p1, "seed:invoice", None)?;
    Ok(())
}

/// 为新建的深圳市小规模纳税人公司初始化干净账套（无历史凭证、无演示发票、无演示工资）。
pub fn init_blank_company(conn: &mut Connection, data_dir: &Path, input: &crate::tenant::CreateCompanyInput) -> Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM companies", [], |r| r.get(0))?;
    if count > 0 {
        ensure_subaccounts(conn, data_dir)?;
        return Ok(());
    }
    let fiscal_year = input.fiscal_year.unwrap_or(2026);
    let region = input.region.as_deref().unwrap_or("深圳");
    let city = if region == "深圳" { "深圳" } else { region };
    let accountant = json!({"name": "主办会计", "role": "bookkeeper"});

    conn.execute(
        "INSERT INTO companies (id, name, tax_no, taxpayer_type, standard, region, city, district, authority, social_unit, employee_count, fiscal_year, accountant_json, created_at, established_date, bookkeeping_mode) VALUES (1,?1,?2,'small_scale','small_enterprise',?3,?10,?4,?5,?6,0,?7,?8,datetime('now'),?9,'self_managed')",
        params![
            input.name,
            input.tax_no,
            region,
            input.district,
            input.authority,
            input.social_unit,
            fiscal_year,
            accountant.to_string(),
            input.established_date,
            city
        ],
    )?;

    // 标准 66 科目 + 二级明细
    let std_accounts = read_dict_json(data_dir, "accounts_66.json", EMBEDDED_ACCOUNTS_66)?;
    for a in std_accounts.as_array().unwrap_or(&vec![]) {
        conn.execute(
            "INSERT INTO accounts (code, name, official_name, category, kind, normal_balance, is_standard, is_active, parent_code, report_line, aux_required, note) VALUES (?1,?2,?3,?4,?5,?6,1,?7,NULL,?8,?9,?10)",
            params![
                a["code"].as_str().unwrap_or(""),
                a["name"].as_str().unwrap_or(""),
                a["official_name"].as_str().unwrap_or(""),
                a["category"].as_str().unwrap_or(""),
                a["kind"].as_str().unwrap_or(""),
                a["normal_balance"].as_str().unwrap_or("debit"),
                if a["default_enabled"].as_bool().unwrap_or(false) { 1 } else { 0 },
                a["report_line"].as_str(),
                a["aux_required"].as_str(),
                a["note"].as_str().unwrap_or("")
            ],
        )?;
    }
    ensure_subaccounts(conn, data_dir)?;

    // 政策库
    let policies = read_dict_json(data_dir, "policies.json", EMBEDDED_POLICIES)?;
    for p in policies.as_array().unwrap_or(&vec![]) {
        conn.execute(
            "INSERT INTO policies (id, topic, title, doc_no, url, effective_from, effective_to, region, taxpayer_type, article, summary, last_checked_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                p["id"].as_str().unwrap_or(""),
                p["topic"].as_str().unwrap_or(""),
                p["title"].as_str().unwrap_or(""),
                p["doc_no"].as_str().unwrap_or(""),
                p["url"].as_str().unwrap_or(""),
                p["effective_from"].as_str().unwrap_or("2020-01-01"),
                p["effective_to"].as_str(),
                p["region"].as_str().unwrap_or("全国"),
                p["taxpayer_type"].as_str().unwrap_or("all"),
                p["article"].as_str().unwrap_or(""),
                p["summary"].as_str().unwrap_or(""),
                p["last_checked_at"].as_str().unwrap_or("2026-12-18")
            ],
        )?;
    }

    // 初始化当年 12 个开放期间
    for m in 1..=12 {
        let p = format!("{:04}-{:02}", fiscal_year, m);
        conn.execute("INSERT INTO periods (period, status) VALUES (?1, 'open')", params![p])?;
    }

    // 初始化税务义务日历：未填成立日期则从今天起算，避免新建空白公司自带历史逾期
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let ob_from = input
        .established_date
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() == 10 && s.as_bytes().get(4) == Some(&b'-') && s.as_bytes().get(7) == Some(&b'-'))
        .map(str::to_string)
        .unwrap_or_else(|| today.clone());
    let today_year: i64 = today[0..4].parse().unwrap_or(fiscal_year);
    let ob_end_year = std::cmp::max(fiscal_year, today_year) + 1;
    let ob_to = format!("{:04}-06-30", ob_end_year);
    service::seed_obligations(conn, &ob_from, &ob_to)?;

    // 默认银行账户（不灌入任何流水或余额）
    let bank_name = input
        .bank_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("基本户");
    conn.execute(
        "INSERT INTO bank_accounts (id, name, bank, account_no, opening_cents, currency, ledger_code, is_active, created_at) VALUES ('bank_default', ?1, '', '', 0, 'CNY', '1002.01', 1, datetime('now'))",
        params![bank_name],
    )?;

    append_event(
        conn,
        "system",
        "company.init",
        "company",
        &input.tax_no,
        &json!({"name": input.name, "tax_no": input.tax_no, "fiscal_year": fiscal_year, "region": region, "taxpayer_type": "small_scale", "mode": "blank"}),
    )?;
    Ok(())
}

/// 幂等补齐二级明细（新增的二级科目在已初始化过的账套也会补入，不改动已有科目）。
pub fn ensure_subaccounts(conn: &Connection, data_dir: &Path) -> Result<()> {
    let subs = read_dict_json(data_dir, "subaccounts.json", EMBEDDED_SUBACCOUNTS)?;
    for s in subs.as_array().unwrap_or(&vec![]) {
        let code = s["code"].as_str().unwrap_or("");
        if code.is_empty() { continue; }
        let exists: i64 = conn.query_row("SELECT COUNT(*) FROM accounts WHERE code = ?1", params![code], |r| r.get(0))?;
        if exists > 0 { continue; }
        let parent = s["parent_code"].as_str().unwrap_or("");
        let (cat, kind, report_line): (String, String, Option<String>) = conn.query_row("SELECT category, kind, report_line FROM accounts WHERE code = ?1", params![parent], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap_or(("asset".into(), "asset".into(), None));
        conn.execute("INSERT INTO accounts (code, name, official_name, category, kind, normal_balance, is_standard, is_active, parent_code, report_line, aux_required, note) VALUES (?1,?2,?2,?3,?4,?5,0,1,?6,?7,NULL,'准则允许的二级明细（父码不变）')",
            params![code, s["name"].as_str().unwrap_or(""), cat, kind, s["normal_balance"].as_str().unwrap_or("debit"), parent, report_line])?;
    }
    Ok(())
}

/// 数据迁移：旧账套迁移凭证的「1002 银行存款」一级科目归入「1002.01 银行存款—微众银行」子科目，
/// 使银行流水对账（按账户的 ledger_code 取账面余额）可用；只改 source='migration' 的凭证行。
pub fn migrate_legacy_bank_subaccount(conn: &Connection) -> Result<()> {
    let n = conn.execute(
        "UPDATE voucher_lines SET account_code = '1002.01' WHERE account_code = '1002' AND voucher_id IN (SELECT id FROM vouchers WHERE source = 'migration')",
        [],
    )?;
    if n > 0 {
        crate::db::append_event(conn, "system", "migrate.bank_subaccount", "ledger", "1002->1002.01", &json!({"lines": n, "reason": "银行对账按账户子科目取数；历史迁移凭证统一归入微众银行 1002.01"}))?;
    }
    Ok(())
}

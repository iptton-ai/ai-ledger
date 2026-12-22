//! 代账全局视角引擎：跨公司物化快照、征期作战总览、客户状态矩阵、例外复核队列、征期日历与批量收票按税号分拣。
//!
//! 设计红线：
//! 1. 所有财务与税务数字一律复用各租户库内的确定性引擎（service/tax/ledger/bank），不在全局层另写公式。
//! 2. 批量收票自动分拣严格按「统一社会信用代码（税号）」精确匹配活跃公司；未命中或购销双方均命中不同公司时拒绝入库，杜绝串账。

use crate::bank;
use crate::db::{self, now};
use crate::invoice;
use crate::proposal;
use crate::service;
use crate::tax;
use crate::tenant::{append_agency_event, CompanyMeta, TenantManager};
use anyhow::Result;
use base64::Engine;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const QUARTER_LIMIT_CENTS: i64 = 30_000_000;
pub const NEAR_LIMIT_CENTS: i64 = 25_000_000;

fn norm_tax_no(s: Option<&str>) -> String {
    s.unwrap_or("")
        .trim()
        .replace(' ', "")
        .to_ascii_uppercase()
}

fn risk_severity(code: &str) -> i32 {
    match code {
        "unbalanced" => 100,
        "blocked_proposal" => 90,
        "overdue_obligation" => 80,
        "over_300k" => 70,
        "near_300k" => 50,
        "bank_unmatched" => 30,
        _ => 10,
    }
}

fn stage_label(stage: &str) -> &'static str {
    match stage {
        "collecting" => "待收齐资料",
        "bookkeeping" => "做账中",
        "reviewing" => "待复核",
        "filing" => "待报税",
        "closed" => "已月结",
        _ => "待收齐资料",
    }
}

/// 计算并持久化单家公司在指定账期的物化快照。
pub fn compute_company_snapshot(tenants: &TenantManager, meta: &CompanyMeta, period: &str) -> Result<Value> {
    let ctx = tenants.get_tenant(&meta.id)?;
    let today = db::today();
    let qk = tax::quarter_key(period);

    let (
        voucher_count,
        total_voucher_count,
        cash_cents,
        month_profit_cents,
        quarter_sales_cents,
        tax_due_cents,
        pending_proposals,
        blocked_proposals,
        risky_proposals,
        needs_info_proposals,
        unposted_invoices,
        unmatched_bank_txns,
        obligations_pending,
        obligations_overdue,
        obligations_done,
        obligations_summary,
        period_status,
        can_close,
        balanced,
        data_through,
    ) = {
        let conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
        let dash = service::dashboard(&conn, period).unwrap_or_else(|_| json!({}));
        let check = service::checklist(&conn, period).unwrap_or_else(|_| json!({}));
        let obls = service::obligations_for(&conn, period, &qk).unwrap_or_default();
        let overdue_cnt = service::overdue_count(&conn, &today).unwrap_or(0);
        let bank_accts = bank::list_accounts(&conn).unwrap_or_default();

        let v_cnt = dash["voucher_count"].as_i64().unwrap_or(0);
        let total_v: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap_or(0);
        let cash = dash["cash_cents"].as_i64().unwrap_or(0);
        let profit = dash["month_profit_cents"].as_i64().unwrap_or(0);
        let q_sales = dash["quarter_sales_cents"].as_i64().unwrap_or(0);
        let tax_due = dash["tax_due_cents"].as_i64().unwrap_or(0);
        let balanced = dash["trial_balanced"].as_bool().unwrap_or(true);
        let dt = dash["data_through"].as_str().map(str::to_string);

        let count_prop = |st: &str| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM proposals WHERE status = ?1",
                params![st],
                |r| r.get(0),
            )
            .unwrap_or(0)
        };
        let blocked = count_prop("blocked");
        let risky = count_prop("risky");
        let needs_info = count_prop("needs_info");
        let ready = count_prop("ready");
        let pending = blocked + risky + needs_info + ready;

        let unposted_inv: i64 = conn
            .query_row("SELECT COUNT(*) FROM invoices WHERE status = 'parsed'", [], |r| r.get(0))
            .unwrap_or(0);
        let unmatched_bank: i64 = bank_accts
            .iter()
            .map(|a| a["unmatched_count"].as_i64().unwrap_or(0))
            .sum();

        let mut obl_pending = 0i64;
        let mut obl_done = 0i64;
        let mut obl_summary = Vec::new();
        for o in &obls {
            let is_done = matches!(o.status.as_str(), "done" | "done_self" | "done_by_agency" | "skipped");
            if is_done {
                obl_done += 1;
            } else {
                obl_pending += 1;
            }
            obl_summary.push(json!({
                "id": o.id,
                "kind": o.kind,
                "title": o.title,
                "due_at": o.due_at,
                "status": o.status,
            }));
        }

        let p_status = check["status"].as_str().unwrap_or("open").to_string();
        let can_c = check["can_close"].as_bool().unwrap_or(false);

        (
            v_cnt, total_v, cash, profit, q_sales, tax_due,
            pending, blocked, risky, needs_info,
            unposted_inv, unmatched_bank,
            obl_pending, overdue_cnt, obl_done, obl_summary,
            p_status, can_c, balanced, dt,
        )
    };

    let stage = if period_status == "closed" {
        "closed"
    } else if pending_proposals > 0 {
        "reviewing"
    } else if (obligations_pending > 0 || obligations_overdue > 0) && voucher_count > 0 {
        "filing"
    } else if unposted_invoices > 0 || unmatched_bank_txns > 0 || voucher_count > 0 {
        "bookkeeping"
    } else {
        "collecting"
    };

    let mut risks: Vec<Value> = Vec::new();
    if !balanced {
        risks.push(json!({"code": "unbalanced", "level": "high", "label": "试算不平衡"}));
    }
    if blocked_proposals > 0 {
        risks.push(json!({"code": "blocked_proposal", "level": "high", "label": format!("{} 笔提案被拦截", blocked_proposals)}));
    }
    if obligations_overdue > 0 {
        risks.push(json!({"code": "overdue_obligation", "level": "high", "label": format!("{} 项税事逾期", obligations_overdue)}));
    }
    if quarter_sales_cents > QUARTER_LIMIT_CENTS {
        risks.push(json!({"code": "over_300k", "level": "high", "label": "季度销售额已超 30 万"}));
    } else if quarter_sales_cents >= NEAR_LIMIT_CENTS {
        risks.push(json!({"code": "near_300k", "level": "warn", "label": "逼近 30 万起征点"}));
    }
    if unmatched_bank_txns > 0 {
        risks.push(json!({"code": "bank_unmatched", "level": "warn", "label": format!("{} 笔流水未匹配", unmatched_bank_txns)}));
    }
    risks.sort_by_key(|r| -risk_severity(r["code"].as_str().unwrap_or("")));

    let ts = now();
    let obl_summary_json = serde_json::to_string(&obligations_summary).unwrap_or_else(|_| "[]".into());
    let risks_json = serde_json::to_string(&risks).unwrap_or_else(|_| "[]".into());

    {
        let ac = tenants.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        ac.execute(
            "INSERT INTO company_period_snapshots (
                company_id, period, voucher_count, total_voucher_count, cash_cents, month_profit_cents,
                quarter_sales_cents, tax_due_cents, pending_proposals, blocked_proposals, risky_proposals,
                needs_info_proposals, unposted_invoices, unmatched_bank_txns, obligations_pending,
                obligations_overdue, obligations_done, obligations_summary_json, period_status,
                can_close, stage, risk_flags_json, data_through, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24)
            ON CONFLICT(company_id, period) DO UPDATE SET
                voucher_count=excluded.voucher_count,
                total_voucher_count=excluded.total_voucher_count,
                cash_cents=excluded.cash_cents,
                month_profit_cents=excluded.month_profit_cents,
                quarter_sales_cents=excluded.quarter_sales_cents,
                tax_due_cents=excluded.tax_due_cents,
                pending_proposals=excluded.pending_proposals,
                blocked_proposals=excluded.blocked_proposals,
                risky_proposals=excluded.risky_proposals,
                needs_info_proposals=excluded.needs_info_proposals,
                unposted_invoices=excluded.unposted_invoices,
                unmatched_bank_txns=excluded.unmatched_bank_txns,
                obligations_pending=excluded.obligations_pending,
                obligations_overdue=excluded.obligations_overdue,
                obligations_done=excluded.obligations_done,
                obligations_summary_json=excluded.obligations_summary_json,
                period_status=excluded.period_status,
                can_close=excluded.can_close,
                stage=excluded.stage,
                risk_flags_json=excluded.risk_flags_json,
                data_through=excluded.data_through,
                updated_at=excluded.updated_at",
            params![
                meta.id, period, voucher_count, total_voucher_count, cash_cents, month_profit_cents,
                quarter_sales_cents, tax_due_cents, pending_proposals, blocked_proposals, risky_proposals,
                needs_info_proposals, unposted_invoices, unmatched_bank_txns, obligations_pending,
                obligations_overdue, obligations_done, obl_summary_json, period_status,
                if can_close { 1 } else { 0 }, stage, risks_json, data_through, ts
            ],
        )?;
    }

    let pct_300k = ((quarter_sales_cents as f64 / QUARTER_LIMIT_CENTS as f64) * 100.0).clamp(0.0, 100.0);
    let max_sev = risks
        .iter()
        .map(|r| risk_severity(r["code"].as_str().unwrap_or("")))
        .max()
        .unwrap_or(0);

    Ok(json!({
        "company_id": meta.id,
        "name": meta.name,
        "short_name": meta.short_name,
        "tax_no": meta.tax_no,
        "color_tag": meta.color_tag,
        "district": meta.district,
        "status": meta.status,
        "is_default": meta.is_default,
        "period": period,
        "voucher_count": voucher_count,
        "total_voucher_count": total_voucher_count,
        "cash_cents": cash_cents,
        "month_profit_cents": month_profit_cents,
        "quarter_sales_cents": quarter_sales_cents,
        "quarter_limit_cents": QUARTER_LIMIT_CENTS,
        "quarter_pct": (pct_300k * 10.0).round() / 10.0,
        "tax_due_cents": tax_due_cents,
        "pending_proposals": pending_proposals,
        "blocked_proposals": blocked_proposals,
        "risky_proposals": risky_proposals,
        "needs_info_proposals": needs_info_proposals,
        "unposted_invoices": unposted_invoices,
        "unmatched_bank_txns": unmatched_bank_txns,
        "obligations_pending": obligations_pending,
        "obligations_overdue": obligations_overdue,
        "obligations_done": obligations_done,
        "obligations_summary": obligations_summary,
        "period_status": period_status,
        "can_close": can_close,
        "stage": stage,
        "stage_label": stage_label(stage),
        "risk_flags": risks,
        "max_risk_severity": max_sev,
        "data_through": data_through,
        "updated_at": ts,
    }))
}

fn collect_active_snapshots(tenants: &TenantManager, period: &str) -> Result<(Vec<Value>, usize)> {
    let metas = tenants.list_companies()?;
    let archived_count = metas.iter().filter(|m| m.status == "archived").count();
    let mut rows = Vec::new();
    for m in metas.into_iter().filter(|m| m.status == "active") {
        if let Ok(snap) = compute_company_snapshot(tenants, &m, period) {
            rows.push(snap);
        }
    }
    Ok((rows, archived_count))
}

/// 征期作战总览：KPI + 5 阶段进度漏斗 + 高危红灯告警公司。
pub fn overview(tenants: &TenantManager, period: &str) -> Result<Value> {
    let (rows, archived_count) = collect_active_snapshots(tenants, period)?;
    let mut funnel: BTreeMap<&'static str, i64> = BTreeMap::new();
    for st in ["collecting", "bookkeeping", "reviewing", "filing", "closed"] {
        funnel.insert(st, 0);
    }
    let mut total_pending_proposals = 0i64;
    let mut total_blocked_proposals = 0i64;
    let mut total_overdue_obligations = 0i64;
    let mut total_unposted_invoices = 0i64;
    let mut total_unmatched_bank = 0i64;
    let mut total_cash_cents = 0i64;
    let mut total_tax_due_cents = 0i64;
    let mut alerts: Vec<Value> = Vec::new();

    for r in &rows {
        let st = r["stage"].as_str().unwrap_or("collecting");
        *funnel.entry(match st {
            "closed" => "closed",
            "filing" => "filing",
            "reviewing" => "reviewing",
            "bookkeeping" => "bookkeeping",
            _ => "collecting",
        }).or_insert(0) += 1;

        total_pending_proposals += r["pending_proposals"].as_i64().unwrap_or(0);
        total_blocked_proposals += r["blocked_proposals"].as_i64().unwrap_or(0);
        total_overdue_obligations += r["obligations_overdue"].as_i64().unwrap_or(0);
        total_unposted_invoices += r["unposted_invoices"].as_i64().unwrap_or(0);
        total_unmatched_bank += r["unmatched_bank_txns"].as_i64().unwrap_or(0);
        total_cash_cents += r["cash_cents"].as_i64().unwrap_or(0);
        total_tax_due_cents += r["tax_due_cents"].as_i64().unwrap_or(0);

        if r["risk_flags"].as_array().map(|a| !a.is_empty()).unwrap_or(false) {
            alerts.push(r.clone());
        }
    }
    alerts.sort_by_key(|a| -a["max_risk_severity"].as_i64().unwrap_or(0));

    let funnel_list: Vec<Value> = ["collecting", "bookkeeping", "reviewing", "filing", "closed"]
        .iter()
        .map(|k| json!({"stage": k, "label": stage_label(k), "count": funnel.get(k).copied().unwrap_or(0)}))
        .collect();

    Ok(json!({
        "period": period,
        "today": db::today(),
        "kpi": {
            "active_companies": rows.len(),
            "archived_companies": archived_count,
            "pending_proposals": total_pending_proposals,
            "blocked_proposals": total_blocked_proposals,
            "overdue_obligations": total_overdue_obligations,
            "unposted_invoices": total_unposted_invoices,
            "unmatched_bank_txns": total_unmatched_bank,
            "alert_companies": alerts.len(),
            "total_cash_cents": total_cash_cents,
            "total_tax_due_cents": total_tax_due_cents,
        },
        "funnel": funnel_list,
        "alerts": alerts,
    }))
}

/// 客户状态矩阵：支持按阶段、风险、关键词筛选。
pub fn matrix(
    tenants: &TenantManager,
    period: &str,
    stage_filter: Option<&str>,
    risk_only: bool,
    keyword: Option<&str>,
) -> Result<Value> {
    let (mut rows, _) = collect_active_snapshots(tenants, period)?;
    let kw = keyword.unwrap_or("").trim().to_ascii_lowercase();
    rows.retain(|r| {
        if let Some(st) = stage_filter {
            if !st.is_empty() && st != "all" && r["stage"].as_str() != Some(st) {
                return false;
            }
        }
        if risk_only && r["risk_flags"].as_array().map(|a| a.is_empty()).unwrap_or(true) {
            return false;
        }
        if !kw.is_empty() {
            let name = r["name"].as_str().unwrap_or("").to_ascii_lowercase();
            let short = r["short_name"].as_str().unwrap_or("").to_ascii_lowercase();
            let tax = r["tax_no"].as_str().unwrap_or("").to_ascii_lowercase();
            if !name.contains(&kw) && !short.contains(&kw) && !tax.contains(&kw) {
                return false;
            }
        }
        true
    });
    rows.sort_by(|a, b| {
        b["max_risk_severity"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["max_risk_severity"].as_i64().unwrap_or(0))
            .then_with(|| a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or("")))
    });
    Ok(json!({
        "period": period,
        "count": rows.len(),
        "companies": rows,
    }))
}

/// 跨公司例外复核队列：汇总全部活跃公司的 blocked / risky / needs_info / ready 提案。
pub fn review_queue(tenants: &TenantManager, period_filter: Option<&str>) -> Result<Value> {
    let metas = tenants.list_companies()?;
    let mut items: Vec<Value> = Vec::new();
    let status_rank = |s: &str| match s {
        "blocked" => 0,
        "risky" => 1,
        "needs_info" => 2,
        "ready" => 3,
        _ => 9,
    };

    for m in metas.into_iter().filter(|m| m.status == "active") {
        let Ok(ctx) = tenants.get_tenant(&m.id) else { continue };
        let conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(list) = proposal::list(&conn, None) else { continue };
        for mut p in list {
            let st = p["status"].as_str().unwrap_or("").to_string();
            if !matches!(st.as_str(), "blocked" | "risky" | "needs_info" | "ready") {
                continue;
            }
            if let Some(pf) = period_filter {
                if !pf.is_empty() {
                    let p_date = p["payload"]["date"].as_str().unwrap_or("");
                    if !p_date.starts_with(pf) {
                        continue;
                    }
                }
            }
            if let Some(obj) = p.as_object_mut() {
                obj.insert("company_id".into(), json!(m.id));
                obj.insert("company_name".into(), json!(m.name));
                obj.insert("short_name".into(), json!(m.short_name));
                obj.insert("tax_no".into(), json!(m.tax_no));
                obj.insert("color_tag".into(), json!(m.color_tag));
                obj.insert("company_status".into(), json!(m.status));
            }
            items.push(p);
        }
    }

    items.sort_by(|a, b| {
        status_rank(a["status"].as_str().unwrap_or(""))
            .cmp(&status_rank(b["status"].as_str().unwrap_or("")))
            .then_with(|| b["created_at"].as_str().unwrap_or("").cmp(a["created_at"].as_str().unwrap_or("")))
    });

    let blocked_count = items.iter().filter(|p| p["status"] == "blocked").count();
    let risky_count = items.iter().filter(|p| p["status"] == "risky").count();
    let needs_info_count = items.iter().filter(|p| p["status"] == "needs_info").count();
    let ready_count = items.iter().filter(|p| p["status"] == "ready").count();

    Ok(json!({
        "count": items.len(),
        "summary": {
            "blocked": blocked_count,
            "risky": risky_count,
            "needs_info": needs_info_count,
            "ready": ready_count,
        },
        "items": items,
    }))
}

/// 跨公司征期日历：汇总所有活跃公司的逾期义务 + 当期/当季义务。
pub fn calendar(tenants: &TenantManager, period: &str) -> Result<Value> {
    let metas = tenants.list_companies()?;
    let today = db::today();
    let qk = tax::quarter_key(period);
    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    for m in metas.into_iter().filter(|m| m.status == "active") {
        let Ok(ctx) = tenants.get_tenant(&m.id) else { continue };
        let conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
        let overdue = service::overdue_obligations(&conn, &today).unwrap_or_default();
        let current = service::obligations_for(&conn, period, &qk).unwrap_or_default();
        for o in overdue.into_iter().chain(current.into_iter()) {
            if !seen.insert((m.id.clone(), o.id.clone())) {
                continue;
            }
            let mut v = service::obligation_with_overdue(&o, &today);
            if let Some(obj) = v.as_object_mut() {
                obj.insert("company_id".into(), json!(m.id));
                obj.insert("company_name".into(), json!(m.name));
                obj.insert("short_name".into(), json!(m.short_name));
                obj.insert("tax_no".into(), json!(m.tax_no));
                obj.insert("color_tag".into(), json!(m.color_tag));
            }
            items.push(v);
        }
    }

    items.sort_by(|a, b| {
        b["is_overdue"]
            .as_bool()
            .unwrap_or(false)
            .cmp(&a["is_overdue"].as_bool().unwrap_or(false))
            .then_with(|| a["due_at"].as_str().unwrap_or("").cmp(b["due_at"].as_str().unwrap_or("")))
            .then_with(|| a["company_name"].as_str().unwrap_or("").cmp(b["company_name"].as_str().unwrap_or("")))
    });

    let overdue_count = items.iter().filter(|x| x["is_overdue"].as_bool().unwrap_or(false)).count();
    let pending_count = items
        .iter()
        .filter(|x| !matches!(x["status"].as_str(), Some("done") | Some("done_self") | Some("done_by_agency") | Some("skipped")))
        .count();

    let mut groups_map: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for item in &items {
        let due = item["due_at"].as_str().unwrap_or("未定").to_string();
        groups_map.entry(due).or_default().push(item.clone());
    }
    let groups: Vec<Value> = groups_map
        .into_iter()
        .map(|(due_at, rows)| json!({"due_at": due_at, "count": rows.len(), "items": rows}))
        .collect();

    Ok(json!({
        "period": period,
        "today": today,
        "count": items.len(),
        "overdue_count": overdue_count,
        "pending_count": pending_count,
        "groups": groups,
        "items": items,
    }))
}

#[derive(Deserialize, Debug, Clone)]
pub struct DispatchFileInput {
    pub filename: String,
    #[serde(default)]
    pub mime: Option<String>,
    pub content_base64: String,
}

/// 批量数电票按税号自动分拣：
/// - 严格匹配活跃公司 `tax_no`；
/// - 购销双方同时匹配到库内不同公司 → 标记 `ambiguous`，交人工确认；
/// - 均未匹配 → 标记 `unmatched`，拒绝入库以防串账。
pub fn dispatch_invoices(tenants: &TenantManager, files: &[DispatchFileInput]) -> Result<Value> {
    dispatch_invoices_with_options(tenants, files, false)
}

pub fn dispatch_invoices_with_options(
    tenants: &TenantManager,
    files: &[DispatchFileInput],
    auto_propose: bool,
) -> Result<Value> {
    let metas = tenants.list_companies()?;
    let mut by_tax: HashMap<String, CompanyMeta> = HashMap::new();
    for m in metas.into_iter().filter(|m| m.status == "active") {
        let k = norm_tax_no(Some(&m.tax_no));
        if !k.is_empty() {
            by_tax.insert(k, m);
        }
    }

    let mut results = Vec::with_capacity(files.len());
    let mut dispatched = 0usize;
    let mut duplicate = 0usize;
    let mut unmatched = 0usize;
    let mut ambiguous = 0usize;
    let mut parse_error = 0usize;
    let mut proposals_created = 0usize;

    for f in files {
        let filename = f.filename.trim();
        let mime = f.mime.as_deref().unwrap_or("");
        let b64 = f.content_base64.trim();
        let b64 = match b64.split_once("base64,") {
            Some((_, rest)) => rest,
            None => b64,
        };
        let bytes = match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(b) => b,
            Err(e) => {
                parse_error += 1;
                results.push(json!({"filename": filename, "status": "parse_error", "error": format!("base64 解码失败：{}", e)}));
                continue;
            }
        };

        let parsed = match invoice::parse_invoice_bytes(filename, mime, &bytes) {
            Ok(p) => p,
            Err(e) => {
                parse_error += 1;
                results.push(json!({"filename": filename, "status": "parse_error", "error": e.to_string()}));
                continue;
            }
        };

        let buyer_tax = norm_tax_no(parsed.buyer_tax_no.as_deref());
        let seller_tax = norm_tax_no(parsed.seller_tax_no.as_deref());
        let buyer_match = if buyer_tax.is_empty() { None } else { by_tax.get(&buyer_tax) };
        let seller_match = if seller_tax.is_empty() { None } else { by_tax.get(&seller_tax) };

        let (target, direction) = match (buyer_match, seller_match) {
            (Some(bm), Some(sm)) if bm.id != sm.id => {
                ambiguous += 1;
                results.push(json!({
                    "filename": filename,
                    "status": "ambiguous",
                    "invoice_no": parsed.invoice_no,
                    "buyer": parsed.buyer,
                    "buyer_tax_no": parsed.buyer_tax_no,
                    "seller": parsed.seller,
                    "seller_tax_no": parsed.seller_tax_no,
                    "candidates": [
                        {"company_id": bm.id, "name": bm.name, "role": "buyer"},
                        {"company_id": sm.id, "name": sm.name, "role": "seller"}
                    ],
                    "reason": "购销双方均为系统内活跃公司，请手动选择要归入的一方",
                }));
                continue;
            }
            (Some(bm), _) => (bm, "purchase"),
            (None, Some(sm)) => (sm, "sale"),
            (None, None) => {
                unmatched += 1;
                results.push(json!({
                    "filename": filename,
                    "status": "unmatched",
                    "invoice_no": parsed.invoice_no,
                    "total_cents": parsed.total_cents,
                    "buyer": parsed.buyer,
                    "buyer_tax_no": parsed.buyer_tax_no,
                    "seller": parsed.seller,
                    "seller_tax_no": parsed.seller_tax_no,
                    "reason": "票面购销方税号均未匹配到系统内的活跃公司，已拒绝入库以防串账",
                }));
                continue;
            }
        };

        let ctx = tenants.get_tenant(&target.id)?;
        let ingest_res = {
            let mut conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
            invoice::ingest_invoice(&mut conn, filename, mime, &bytes, "agency_dispatch")
        };

        match ingest_res {
            Ok(val) => {
                let is_dup = val["duplicate"].as_bool().unwrap_or(false);
                if is_dup {
                    duplicate += 1;
                } else {
                    dispatched += 1;
                }
                let inv_id_opt = val["invoice"]["id"].as_str().map(|s| s.to_string());
                let mut prop_id: Option<String> = None;
                let mut prop_status: Option<String> = None;
                let mut prop_title: Option<String> = None;
                let mut prop_error: Option<String> = None;
                if auto_propose && !is_dup {
                    if let Some(inv_id) = inv_id_opt.as_deref() {
                        let prop_res = {
                            let mut conn = ctx.db.lock().unwrap_or_else(|e| e.into_inner());
                            invoice::create_invoice_proposal(&mut conn, inv_id, "user")
                        };
                        match prop_res {
                            Ok(p) => {
                                proposals_created += 1;
                                prop_id = p["id"].as_str().map(|s| s.to_string());
                                prop_status = p["status"].as_str().map(|s| s.to_string());
                                prop_title = p["title"].as_str().map(|s| s.to_string());
                            }
                            Err(e) => {
                                prop_error = Some(e.to_string());
                            }
                        }
                    }
                }
                let mut item = json!({
                    "filename": filename,
                    "status": "dispatched",
                    "duplicate": is_dup,
                    "duplicate_reason": val["duplicate_reason"],
                    "company_id": target.id,
                    "company_name": target.name,
                    "short_name": target.short_name,
                    "tax_no": target.tax_no,
                    "color_tag": target.color_tag,
                    "direction": direction,
                    "invoice_id": val["invoice"]["id"],
                    "invoice_no": val["invoice"]["invoice_no"],
                    "total_cents": val["invoice"]["total_cents"],
                });
                if let Some(obj) = item.as_object_mut() {
                    if let Some(v) = prop_id { obj.insert("proposal_id".into(), json!(v)); }
                    if let Some(v) = prop_status { obj.insert("proposal_status".into(), json!(v)); }
                    if let Some(v) = prop_title { obj.insert("proposal_title".into(), json!(v)); }
                    if let Some(v) = prop_error { obj.insert("proposal_error".into(), json!(v)); }
                }
                results.push(item);
            }
            Err(e) => {
                parse_error += 1;
                results.push(json!({
                    "filename": filename,
                    "status": "parse_error",
                    "company_id": target.id,
                    "company_name": target.name,
                    "error": e.to_string(),
                }));
            }
        }
    }

    {
        let ac = tenants.agency_db.lock().unwrap_or_else(|e| e.into_inner());
        let _ = append_agency_event(
            &ac,
            "user",
            "intake.dispatch",
            "invoice_batch",
            &format!("batch_{}", files.len()),
            &json!({
                "total": files.len(),
                "dispatched": dispatched,
                "duplicate": duplicate,
                "unmatched": unmatched,
                "ambiguous": ambiguous,
                "parse_error": parse_error,
                "proposals_created": proposals_created,
            }),
        );
    }

    Ok(json!({
        "summary": {
            "total": files.len(),
            "dispatched": dispatched,
            "duplicate": duplicate,
            "unmatched": unmatched,
            "ambiguous": ambiguous,
            "parse_error": parse_error,
            "proposals_created": proposals_created,
        },
        "results": results,
    }))
}

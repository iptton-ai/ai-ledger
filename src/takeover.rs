//! 代账接管配置、边界判定、幂等重算与 AI 税局核验写回工具。
use crate::db::{append_event, now};
use crate::models::Obligation;
use anyhow::{anyhow, bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const STATUS_PENDING: &str = "pending";
pub const STATUS_DOING: &str = "doing";
pub const STATUS_DONE_SELF: &str = "done_self";
pub const STATUS_DONE_BY_AGENCY: &str = "done_by_agency";
pub const STATUS_AGENCY_UNVERIFIED: &str = "agency_unverified";
pub const STATUS_SKIPPED: &str = "skipped";

pub const MODE_SELF_MANAGED: &str = "self_managed";
pub const MODE_TAKEOVER_FROM_AGENCY: &str = "takeover_from_agency";

pub const POLICY_BY_PERIOD: &str = "by_period";
pub const POLICY_BY_DUE_DATE: &str = "by_due_date";

/// 标准交接核验检查项（三平台：电子税务局、自然人扣缴端、线下账套交接）。
pub fn default_checklist_defs() -> Vec<(&'static str, &'static str, &'static str, bool)> {
    vec![
        ("etax_filing_records", "electronic_tax", "电子税务局：历史申报记录与完税证明核对", false),
        ("etax_financial_reports", "electronic_tax", "电子税务局：季度/年度财务报表报送记录核对", false),
        ("etax_social_security", "electronic_tax", "电子税务局：社保费申报与缴费记录核对", false),
        ("etax_unbind_agent", "electronic_tax", "电子税务局：解绑原代账办税员/财务负责人权限", true),
        ("iit_client_records", "iit_client", "自然人电子税务局（扣缴端）：个税申报核对与申报密码重置", true),
        ("offline_books_handover", "offline_handover", "线下交接：序时账、科目余额表、账套备份与原始凭证交接", false),
    ]
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TakeoverConfig {
    pub established_date: Option<String>,
    pub bookkeeping_mode: String,
    pub takeover_period: Option<String>,
    pub takeover_date: Option<String>,
    pub boundary_policy: String,
    pub handover_verified: bool,
}

impl Default for TakeoverConfig {
    fn default() -> Self {
        Self {
            established_date: None,
            bookkeeping_mode: MODE_SELF_MANAGED.to_string(),
            takeover_period: None,
            takeover_date: None,
            boundary_policy: POLICY_BY_PERIOD.to_string(),
            handover_verified: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TakeoverEval {
    pub status: String,
    pub need_agency_data_merge: bool,
    pub requires_boundary_confirm: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct HandoverChecklistItem {
    pub key: String,
    pub platform: String,
    pub label: String,
    pub required: bool,
    pub checked: bool,
    pub note: String,
    pub updated_at: Option<String>,
}

pub fn normalize_status(status: &str) -> &str {
    match status {
        "done" => STATUS_DONE_SELF,
        other => other,
    }
}

pub fn is_valid_status(status: &str) -> bool {
    matches!(
        status,
        "pending" | "doing" | "done" | "done_self" | "done_by_agency" | "agency_unverified" | "skipped"
    )
}

pub fn is_agency_status(status: &str) -> bool {
    matches!(status, STATUS_AGENCY_UNVERIFIED | STATUS_DONE_BY_AGENCY)
}

pub fn is_valid_period_ym(s: &str) -> bool {
    if s.len() != 7 || s.as_bytes().get(4) != Some(&b'-') {
        return false;
    }
    let y_ok = s[0..4].chars().all(|c| c.is_ascii_digit());
    let m: Option<u32> = s[5..7].parse().ok();
    y_ok && matches!(m, Some(1..=12))
}

pub fn get_config(conn: &Connection) -> Result<TakeoverConfig> {
    let row = conn
        .query_row(
            "SELECT established_date, bookkeeping_mode, takeover_period, takeover_date, boundary_policy, handover_verified FROM companies WHERE id = 1",
            [],
            |r| {
                Ok(TakeoverConfig {
                    established_date: r.get(0)?,
                    bookkeeping_mode: r.get::<_, Option<String>>(1)?.unwrap_or_else(|| MODE_SELF_MANAGED.to_string()),
                    takeover_period: r.get(2)?,
                    takeover_date: r.get(3)?,
                    boundary_policy: r.get::<_, Option<String>>(4)?.unwrap_or_else(|| POLICY_BY_PERIOD.to_string()),
                    handover_verified: r.get::<_, Option<i64>>(5)?.unwrap_or(0) != 0,
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or_default())
}

pub fn get_checklist(conn: &Connection) -> Result<Vec<HandoverChecklistItem>> {
    let raw: String = conn
        .query_row(
            "SELECT COALESCE(handover_checklist_json, '{}') FROM companies WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "{}".to_string());
    let map: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    let items = default_checklist_defs()
        .into_iter()
        .map(|(key, platform, label, required)| {
            let entry = map.get(key);
            HandoverChecklistItem {
                key: key.to_string(),
                platform: platform.to_string(),
                label: label.to_string(),
                required,
                checked: entry.and_then(|e| e.get("checked")).and_then(|v| v.as_bool()).unwrap_or(false),
                note: entry.and_then(|e| e.get("note")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                updated_at: entry.and_then(|e| e.get("updated_at")).and_then(|v| v.as_str()).map(|s| s.to_string()),
            }
        })
        .collect();
    Ok(items)
}

/// 核心判定：给定任务与接管配置，计算该任务在接管模式下的归属状态与边界标记。
pub fn evaluate_task_on_takeover(
    task: &Obligation,
    config: &TakeoverConfig,
    default_agency_status: &str,
) -> TakeoverEval {
    let agency_status = if default_agency_status == STATUS_DONE_BY_AGENCY {
        STATUS_DONE_BY_AGENCY
    } else {
        STATUS_AGENCY_UNVERIFIED
    };

    if config.bookkeeping_mode != MODE_TAKEOVER_FROM_AGENCY {
        return TakeoverEval {
            status: STATUS_PENDING.to_string(),
            need_agency_data_merge: false,
            requires_boundary_confirm: false,
        };
    }

    let Some(t_period) = config.takeover_period.as_deref().filter(|s| is_valid_period_ym(s)) else {
        return TakeoverEval {
            status: STATUS_PENDING.to_string(),
            need_agency_data_merge: false,
            requires_boundary_confirm: false,
        };
    };

    let t_date = config
        .takeover_date
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{}-01", t_period));

    // 年度当期专项类（如深圳每年 1 月社保年度缴费工资申报）：按 due_date < takeover_date 判定。
    if task.code == "social-declare" {
        let st = if task.due_at.as_str() < t_date.as_str() {
            agency_status
        } else {
            STATUS_PENDING
        };
        return TakeoverEval {
            status: st.to_string(),
            need_agency_data_merge: false,
            requires_boundary_confirm: false,
        };
    }

    let (ps, pe) = if task.period_start_month.is_empty() || task.period_end_month.is_empty() {
        crate::tax::derive_period_months(&task.id, &task.code, &task.kind, &task.period, &task.due_at)
    } else {
        (task.period_start_month.clone(), task.period_end_month.clone())
    };

    // 季度中途接管：periodStartMonth < T <= periodEndMonth -> pending + need_agency_data_merge = true
    if task.kind == "quarterly" && ps.as_str() < t_period && t_period <= pe.as_str() {
        return TakeoverEval {
            status: STATUS_PENDING.to_string(),
            need_agency_data_merge: true,
            requires_boundary_confirm: false,
        };
    }

    if config.boundary_policy == POLICY_BY_DUE_DATE {
        let st = if task.due_at.as_str() < t_date.as_str() {
            agency_status
        } else {
            STATUS_PENDING
        };
        return TakeoverEval {
            status: st.to_string(),
            need_agency_data_merge: false,
            requires_boundary_confirm: false,
        };
    }

    // 默认按所属期判定（by_period）
    if !pe.is_empty() && pe.as_str() < t_period {
        let cross_boundary = task.due_at.as_str() >= t_date.as_str();
        return TakeoverEval {
            status: agency_status.to_string(),
            need_agency_data_merge: false,
            requires_boundary_confirm: cross_boundary,
        };
    }

    TakeoverEval {
        status: STATUS_PENDING.to_string(),
        need_agency_data_merge: false,
        requires_boundary_confirm: false,
    }
}

fn load_all_obligations(conn: &Connection) -> Result<Vec<Obligation>> {
    let mut stmt = conn.prepare(
        "SELECT id, code, kind, title, detail, period, due_at, system, evidence, priority, status, note,
                period_start_month, period_end_month, is_manual_override, need_agency_data_merge,
                requires_boundary_confirm, evidence_refs
         FROM tax_obligations ORDER BY due_at ASC, id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let ev_raw: String = r.get::<_, Option<String>>(17)?.unwrap_or_else(|| "[]".into());
        Ok(Obligation {
            id: r.get(0)?,
            code: r.get(1)?,
            kind: r.get(2)?,
            title: r.get(3)?,
            detail: r.get(4)?,
            period: r.get(5)?,
            due_at: r.get(6)?,
            system: r.get(7)?,
            evidence: r.get(8)?,
            priority: r.get(9)?,
            status: r.get(10)?,
            note: r.get(11)?,
            period_start_month: r.get::<_, Option<String>>(12)?.unwrap_or_default(),
            period_end_month: r.get::<_, Option<String>>(13)?.unwrap_or_default(),
            is_manual_override: r.get::<_, Option<i64>>(14)?.unwrap_or(0) != 0,
            need_agency_data_merge: r.get::<_, Option<i64>>(15)?.unwrap_or(0) != 0,
            requires_boundary_confirm: r.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
            evidence_refs: serde_json::from_str(&ev_raw).unwrap_or_default(),
        })
    })?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

fn sanitize_config(mut cfg: TakeoverConfig) -> Result<TakeoverConfig> {
    if cfg.bookkeeping_mode != MODE_SELF_MANAGED && cfg.bookkeeping_mode != MODE_TAKEOVER_FROM_AGENCY {
        bail!("invalid_arguments: bookkeeping_mode 仅支持 self_managed 或 takeover_from_agency");
    }
    if cfg.boundary_policy != POLICY_BY_PERIOD && cfg.boundary_policy != POLICY_BY_DUE_DATE {
        bail!("invalid_arguments: boundary_policy 仅支持 by_period 或 by_due_date");
    }
    cfg.takeover_period = cfg.takeover_period.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    cfg.takeover_date = cfg.takeover_date.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    cfg.established_date = cfg.established_date.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if cfg.bookkeeping_mode == MODE_TAKEOVER_FROM_AGENCY {
        let Some(tp) = cfg.takeover_period.as_deref() else {
            bail!("invalid_arguments: 代账接管模式必须填写 takeover_period (YYYY-MM)");
        };
        if !is_valid_period_ym(tp) {
            bail!("invalid_arguments: takeover_period 格式应为 YYYY-MM");
        }
        if cfg.takeover_date.is_none() {
            cfg.takeover_date = Some(format!("{}-01", tp));
        }
    }
    Ok(cfg)
}

fn sanitize_agency_status(raw: &str) -> String {
    if raw == STATUS_DONE_BY_AGENCY {
        STATUS_DONE_BY_AGENCY.to_string()
    } else {
        STATUS_AGENCY_UNVERIFIED.to_string()
    }
}

/// 计算变更配置后的任务状态差异，供向导第 3/4 步预览和实际落库共用。
pub fn preview_takeover(
    conn: &Connection,
    proposed: TakeoverConfig,
    default_agency_status: &str,
) -> Result<Value> {
    let cfg = sanitize_config(proposed)?;
    let agency_status = sanitize_agency_status(default_agency_status);
    let tasks = load_all_obligations(conn)?;

    let mut to_agency: Vec<Value> = Vec::new();
    let mut to_pending: Vec<Value> = Vec::new();
    let mut boundary_confirm: Vec<Value> = Vec::new();
    let mut quarter_merge: Vec<Value> = Vec::new();
    let mut skipped_manual: usize = 0;
    let mut skipped_done_self: usize = 0;

    for t in &tasks {
        let norm_cur = normalize_status(&t.status);
        if norm_cur == STATUS_DONE_SELF || norm_cur == STATUS_SKIPPED {
            skipped_done_self += 1;
            continue;
        }
        if t.is_manual_override {
            skipped_manual += 1;
            continue;
        }
        let ev = evaluate_task_on_takeover(t, &cfg, &agency_status);
        if ev.requires_boundary_confirm {
            boundary_confirm.push(json!({
                "id": t.id, "title": t.title, "code": t.code, "kind": t.kind,
                "period": t.period, "period_start_month": t.period_start_month, "period_end_month": t.period_end_month,
                "due_at": t.due_at, "current_status": norm_cur, "proposed_status": ev.status,
            }));
        }
        if ev.need_agency_data_merge {
            quarter_merge.push(json!({
                "id": t.id, "title": t.title, "period": t.period, "due_at": t.due_at,
                "period_start_month": t.period_start_month, "period_end_month": t.period_end_month,
            }));
        }
        if norm_cur != ev.status {
            let item = json!({
                "id": t.id, "title": t.title, "period": t.period, "due_at": t.due_at,
                "from_status": norm_cur, "to_status": ev.status,
                "requires_boundary_confirm": ev.requires_boundary_confirm,
                "need_agency_data_merge": ev.need_agency_data_merge,
            });
            if is_agency_status(&ev.status) && !is_agency_status(norm_cur) {
                to_agency.push(item);
            } else if ev.status == STATUS_PENDING && is_agency_status(norm_cur) {
                to_pending.push(item);
            }
        }
    }

    Ok(json!({
        "config": cfg,
        "default_agency_status": agency_status,
        "to_agency": to_agency,
        "to_pending": to_pending,
        "boundary_confirm": boundary_confirm,
        "quarter_merge": quarter_merge,
        "skipped_manual_count": skipped_manual,
        "skipped_done_self_count": skipped_done_self,
    }))
}

/// 幂等应用接管配置并重算非人工锁定、非自记账完成的任务。
pub fn apply_takeover(
    conn: &Connection,
    proposed: TakeoverConfig,
    default_agency_status: &str,
    boundary_overrides: &HashMap<String, String>,
    actor: &str,
) -> Result<Value> {
    let old_cfg = get_config(conn)?;
    let mut cfg = sanitize_config(proposed)?;
    let agency_status = sanitize_agency_status(default_agency_status);
    let ts = now();

    // 若接管日期或模式发生变化，重置 handover_verified（需要重新确认核验）
    if old_cfg.bookkeeping_mode != cfg.bookkeeping_mode
        || old_cfg.takeover_period != cfg.takeover_period
    {
        if cfg.bookkeeping_mode == MODE_SELF_MANAGED {
            cfg.handover_verified = false;
        }
    }

    conn.execute(
        "UPDATE companies SET established_date = ?1, bookkeeping_mode = ?2, takeover_period = ?3,
                takeover_date = ?4, boundary_policy = ?5, handover_verified = ?6
         WHERE id = 1",
        params![
            cfg.established_date,
            cfg.bookkeeping_mode,
            cfg.takeover_period,
            cfg.takeover_date,
            cfg.boundary_policy,
            if cfg.handover_verified { 1 } else { 0 },
        ],
    )?;

    let tasks = load_all_obligations(conn)?;
    let mut changed_to_agency = 0usize;
    let mut changed_to_pending = 0usize;
    let mut merge_flagged = 0usize;
    let mut boundary_overridden = 0usize;
    let mut untouched_protected = 0usize;

    let mut is_period_moved_later = false;
    let mut is_period_moved_earlier = false;
    if old_cfg.bookkeeping_mode == MODE_TAKEOVER_FROM_AGENCY
        && cfg.bookkeeping_mode == MODE_TAKEOVER_FROM_AGENCY
    {
        if let (Some(old_t), Some(new_t)) = (&old_cfg.takeover_period, &cfg.takeover_period) {
            if new_t > old_t {
                is_period_moved_later = true;
            } else if new_t < old_t {
                is_period_moved_earlier = true;
            }
        }
    }

    for t in &tasks {
        let norm_cur = normalize_status(&t.status);

        // 绝不覆盖 done_self / skipped
        if norm_cur == STATUS_DONE_SELF || norm_cur == STATUS_SKIPPED {
            untouched_protected += 1;
            continue;
        }

        // 向导显式指定的边界归属覆盖（锁定 is_manual_override = 1）
        if let Some(raw_st) = boundary_overrides.get(&t.id) {
            let st = normalize_status(raw_st);
            if is_valid_status(st) && st != STATUS_DONE_SELF {
                conn.execute(
                    "UPDATE tax_obligations SET status = ?1, is_manual_override = 1, requires_boundary_confirm = 0, updated_at = ?2 WHERE id = ?3",
                    params![st, ts, t.id],
                )?;
                boundary_overridden += 1;
                continue;
            }
        }

        // 人工覆盖过的记录不参与自动重算
        if t.is_manual_override {
            untouched_protected += 1;
            continue;
        }

        let ev = evaluate_task_on_takeover(t, &cfg, &agency_status);
        let merge_int = if ev.need_agency_data_merge { 1 } else { 0 };
        let bconfirm_int = if ev.requires_boundary_confirm { 1 } else { 0 };
        if ev.need_agency_data_merge {
            merge_flagged += 1;
        }

        let mut next_status = t.status.clone();
        if is_period_moved_later {
            // 后移：仅变更 pending / doing 且未人工覆盖的任务
            if matches!(norm_cur, STATUS_PENDING | STATUS_DOING) && is_agency_status(&ev.status) {
                next_status = ev.status.clone();
                changed_to_agency += 1;
            }
        } else if is_period_moved_earlier {
            // 前移：仅恢复代账状态且未人工覆盖的任务
            if is_agency_status(norm_cur) && ev.status == STATUS_PENDING {
                next_status = STATUS_PENDING.to_string();
                changed_to_pending += 1;
            }
        } else {
            // 首次设置接管或切回自记账或同月重算
            if matches!(norm_cur, STATUS_PENDING | STATUS_DOING) && is_agency_status(&ev.status) {
                next_status = ev.status.clone();
                changed_to_agency += 1;
            } else if is_agency_status(norm_cur) && ev.status == STATUS_PENDING {
                next_status = STATUS_PENDING.to_string();
                changed_to_pending += 1;
            } else if is_agency_status(norm_cur) && is_agency_status(&ev.status) && norm_cur != ev.status {
                // 同为代账态，不降级已核验的 done_by_agency 回 agency_unverified
                if norm_cur == STATUS_AGENCY_UNVERIFIED && ev.status == STATUS_DONE_BY_AGENCY {
                    next_status = STATUS_DONE_BY_AGENCY.to_string();
                }
            }
        }

        if next_status != t.status
            || merge_int != (if t.need_agency_data_merge { 1 } else { 0 })
            || bconfirm_int != (if t.requires_boundary_confirm { 1 } else { 0 })
        {
            conn.execute(
                "UPDATE tax_obligations SET status = ?1, need_agency_data_merge = ?2, requires_boundary_confirm = ?3, updated_at = ?4 WHERE id = ?5",
                params![next_status, merge_int, bconfirm_int, ts, t.id],
            )?;
        }
    }

    let summary = json!({
        "bookkeeping_mode": cfg.bookkeeping_mode,
        "takeover_period": cfg.takeover_period,
        "default_agency_status": agency_status,
        "changed_to_agency": changed_to_agency,
        "changed_to_pending": changed_to_pending,
        "merge_flagged": merge_flagged,
        "boundary_overridden": boundary_overridden,
        "untouched_protected": untouched_protected,
    });
    append_event(conn, actor, "takeover.apply", "company", "1", &summary)?;

    Ok(json!({
        "ok": true,
        "config": get_config(conn)?,
        "summary": summary,
    }))
}

/// 一键批量将某账期前未完成任务转为代账状态并写入 takeover_period。
pub fn batch_mark_historical_agency(
    conn: &Connection,
    cutoff_period: &str,
    agency_status: &str,
    actor: &str,
) -> Result<Value> {
    if !is_valid_period_ym(cutoff_period) {
        bail!("invalid_arguments: 截止账期格式应为 YYYY-MM");
    }
    let old = get_config(conn)?;
    let cfg = TakeoverConfig {
        established_date: old.established_date,
        bookkeeping_mode: MODE_TAKEOVER_FROM_AGENCY.to_string(),
        takeover_period: Some(cutoff_period.to_string()),
        takeover_date: Some(format!("{}-01", cutoff_period)),
        boundary_policy: old.boundary_policy,
        handover_verified: false,
    };
    let status = sanitize_agency_status(agency_status);
    let empty = HashMap::new();
    let res = apply_takeover(conn, cfg, &status, &empty, actor)?;
    append_event(
        conn,
        actor,
        "takeover.batch_agency",
        "company",
        "1",
        &json!({"cutoff_period": cutoff_period, "agency_status": status}),
    )?;
    Ok(res)
}

/// 构造 `TakeoverVerificationContext`，供前端发起 AI 核验时注入对话与 Skill 路由。
pub fn build_verification_context(conn: &Connection, target_task_ids: Vec<String>) -> Result<Value> {
    let cfg = get_config(conn)?;
    let (region, taxpayer_type): (String, String) = conn
        .query_row(
            "SELECT region, taxpayer_type FROM companies WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or_else(|_| ("深圳".to_string(), "small_scale".to_string()));
    let tasks = load_all_obligations(conn)?;
    let target_set: HashSet<String> = target_task_ids.iter().cloned().collect();
    let unverified: Vec<Value> = tasks
        .iter()
        .filter(|t| t.status == STATUS_AGENCY_UNVERIFIED)
        .filter(|t| target_set.is_empty() || target_set.contains(&t.id))
        .map(|t| {
            json!({
                "id": t.id, "title": t.title, "code": t.code, "kind": t.kind,
                "period": t.period, "period_start_month": t.period_start_month,
                "period_end_month": t.period_end_month, "due_at": t.due_at,
                "system": t.system, "evidence": t.evidence, "note": t.note,
            })
        })
        .collect();
    let checklist = get_checklist(conn)?;
    let pending_checklist: Vec<Value> = checklist
        .into_iter()
        .filter(|i| !i.checked)
        .map(|i| json!({"key": i.key, "platform": i.platform, "label": i.label, "required": i.required}))
        .collect();

    Ok(json!({
        "intent": "handover_tax_verify",
        "company_region": region,
        "taxpayer_type": taxpayer_type,
        "takeover_period": cfg.takeover_period,
        "target_task_ids": target_task_ids,
        "unverified_tasks_summary": unverified,
        "pending_checklist_items": pending_checklist,
    }))
}

/// 核验写回工具 1：将已核验通过的代账任务置为 done_by_agency 并合并证据引用。
pub fn verify_agency_tasks(
    conn: &Connection,
    task_ids: &[String],
    evidence_refs: &[Value],
    note: &str,
    actor: &str,
) -> Result<Value> {
    if task_ids.is_empty() {
        bail!("invalid_arguments: task_ids 不能为空");
    }
    let ts = now();
    let mut updated = Vec::new();
    for id in task_ids {
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT evidence_refs, note FROM tax_obligations WHERE id = ?1",
                params![id],
                |r| Ok((r.get::<_, Option<String>>(0)?.unwrap_or_else(|| "[]".into()), r.get(1)?)),
            )
            .optional()?;
        let Some((existing_raw, old_note)) = row else {
            continue;
        };
        let mut refs: Vec<Value> = serde_json::from_str(&existing_raw).unwrap_or_default();
        for r in evidence_refs {
            if !refs.contains(r) {
                refs.push(r.clone());
            }
        }
        let next_note = if note.trim().is_empty() {
            if old_note.trim().is_empty() { "AI 核验通过（原代账已办结）".to_string() } else { old_note }
        } else {
            note.trim().to_string()
        };
        conn.execute(
            "UPDATE tax_obligations SET status = 'done_by_agency', evidence_refs = ?1, note = ?2, requires_boundary_confirm = 0, updated_at = ?3 WHERE id = ?4",
            params![serde_json::to_string(&refs)?, next_note, ts, id],
        )?;
        updated.push(id.clone());
    }
    append_event(
        conn,
        actor,
        "takeover.verify_tasks",
        "obligation",
        &updated.join(","),
        &json!({"task_ids": updated, "evidence_count": evidence_refs.len(), "note": note}),
    )?;
    Ok(json!({"ok": true, "updated_count": updated.len(), "updated_ids": updated, "status": STATUS_DONE_BY_AGENCY}))
}

/// 核验写回工具 2：将漏报/异常任务转回 pending 并锁定 is_manual_override = true。
pub fn reopen_tasks_as_pending(
    conn: &Connection,
    task_ids: &[String],
    reason: &str,
    actor: &str,
) -> Result<Value> {
    if task_ids.is_empty() {
        bail!("invalid_arguments: task_ids 不能为空");
    }
    if reason.trim().is_empty() {
        bail!("reason_required: 转回待办必须填写原因（如：疑似漏报/需补报）");
    }
    let ts = now();
    let mut updated = Vec::new();
    for id in task_ids {
        let n = conn.execute(
            "UPDATE tax_obligations SET status = 'pending', is_manual_override = 1, requires_boundary_confirm = 0, note = ?1, updated_at = ?2 WHERE id = ?3",
            params![reason.trim(), ts, id],
        )?;
        if n > 0 {
            updated.push(id.clone());
        }
    }
    append_event(
        conn,
        actor,
        "takeover.reopen_tasks",
        "obligation",
        &updated.join(","),
        &json!({"task_ids": updated, "reason": reason.trim(), "is_manual_override": true}),
    )?;
    Ok(json!({"ok": true, "updated_count": updated.len(), "updated_ids": updated, "status": STATUS_PENDING, "is_manual_override": true}))
}

/// 核验写回工具 3：更新交接检查清单状态。
pub fn update_handover_checklist(
    conn: &Connection,
    item_key: &str,
    checked: bool,
    note: &str,
    actor: &str,
) -> Result<Value> {
    let valid = default_checklist_defs().iter().any(|(k, _, _, _)| *k == item_key);
    if !valid {
        bail!("invalid_arguments: 未知的检查项 key: {}", item_key);
    }
    let raw: String = conn
        .query_row(
            "SELECT COALESCE(handover_checklist_json, '{}') FROM companies WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "{}".to_string());
    let mut map: serde_json::Map<String, Value> =
        serde_json::from_str(&raw).unwrap_or_default();
    let ts = now();
    map.insert(
        item_key.to_string(),
        json!({"checked": checked, "note": note.trim(), "updated_at": ts}),
    );
    conn.execute(
        "UPDATE companies SET handover_checklist_json = ?1 WHERE id = 1",
        params![Value::Object(map).to_string()],
    )?;
    append_event(
        conn,
        actor,
        "takeover.checklist_update",
        "company",
        "1",
        &json!({"item_key": item_key, "checked": checked, "note": note.trim()}),
    )?;
    Ok(json!({"ok": true, "item_key": item_key, "checked": checked, "checklist": get_checklist(conn)?}))
}

/// 核验写回工具 4：校验全部核验与必填权限清理已完成，置 handover_verified = true。
pub fn complete_handover_verification(conn: &Connection, actor: &str) -> Result<Value> {
    let unverified_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tax_obligations WHERE status = 'agency_unverified'",
        [],
        |r| r.get(0),
    )?;
    let checklist = get_checklist(conn)?;
    let mut blockers: Vec<Value> = Vec::new();
    if unverified_count > 0 {
        blockers.push(json!({
            "code": "unverified_tasks_remaining",
            "message": format!("仍有 {} 项代账历史期任务待核验", unverified_count),
            "count": unverified_count
        }));
    }
    for item in &checklist {
        if item.required && !item.checked {
            blockers.push(json!({
                "code": "required_checklist_incomplete",
                "key": item.key,
                "message": format!("必填安全项未完成：{}", item.label)
            }));
        }
    }
    if !blockers.is_empty() {
        return Ok(json!({
            "ok": false,
            "handover_verified": false,
            "blockers": blockers,
            "checklist": checklist,
        }));
    }
    conn.execute("UPDATE companies SET handover_verified = 1 WHERE id = 1", [])?;
    append_event(conn, actor, "takeover.verification_completed", "company", "1", &json!({"handover_verified": true}))?;
    Ok(json!({
        "ok": true,
        "handover_verified": true,
        "blockers": [],
        "checklist": checklist,
    }))
}

/// 上传完税证明/回执文件到 documents 表并关联至 tax_obligations.evidence_refs。
pub fn attach_obligation_evidence(
    conn: &Connection,
    obligation_id: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
    actor: &str,
) -> Result<Value> {
    use sha2::{Digest, Sha256};
    let exists: Option<String> = conn
        .query_row(
            "SELECT evidence_refs FROM tax_obligations WHERE id = ?1",
            params![obligation_id],
            |r| r.get::<_, Option<String>>(0).map(|o| o.unwrap_or_else(|| "[]".into())),
        )
        .optional()?;
    let Some(existing_raw) = exists else {
        return Err(anyhow!("not_found: 义务不存在"));
    };
    let digest = hex::encode(Sha256::digest(bytes));
    let ts = now();
    let existing_doc: Option<String> = conn
        .query_row("SELECT id FROM documents WHERE sha256 = ?1", params![digest], |r| r.get(0))
        .optional()?;
    let doc_id = match existing_doc {
        Some(d) => d,
        None => {
            let d = format!("doc_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            conn.execute(
                "INSERT INTO documents (id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json) VALUES (?1,?2,?3,?4,'tax_evidence',?5,?6,'upload',?7)",
                params![d, digest, filename, mime, bytes.len() as i64, ts, json!({"obligation_id": obligation_id}).to_string()],
            )?;
            d
        }
    };
    let mut refs: Vec<Value> = serde_json::from_str(&existing_raw).unwrap_or_default();
    let new_ref = json!({
        "doc_id": doc_id,
        "filename": filename,
        "mime": mime,
        "sha256": digest,
        "uploaded_at": ts,
    });
    if !refs.iter().any(|r| r["doc_id"] == new_ref["doc_id"]) {
        refs.push(new_ref.clone());
    }
    conn.execute(
        "UPDATE tax_obligations SET evidence_refs = ?1, updated_at = ?2 WHERE id = ?3",
        params![serde_json::to_string(&refs)?, ts, obligation_id],
    )?;
    append_event(
        conn,
        actor,
        "obligation.attach_evidence",
        "obligation",
        obligation_id,
        &new_ref,
    )?;
    Ok(json!({"ok": true, "evidence_ref": new_ref, "evidence_refs": refs}))
}

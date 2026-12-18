use crate::models::Policy;
use anyhow::Result;
use rusqlite::{params, Connection};

pub fn list(conn: &Connection) -> Result<Vec<Policy>> {
    let mut stmt = conn.prepare("SELECT id, topic, title, doc_no, url, effective_from, effective_to, region, taxpayer_type, article, summary, last_checked_at FROM policies ORDER BY topic, effective_from")?;
    let rows = stmt.query_map([], row_to_policy)?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

fn row_to_policy(r: &rusqlite::Row<'_>) -> rusqlite::Result<Policy> {
    Ok(Policy {
        id: r.get(0)?, topic: r.get(1)?, title: r.get(2)?, doc_no: r.get(3)?, url: r.get(4)?,
        effective_from: r.get(5)?, effective_to: r.get(6)?, region: r.get(7)?,
        taxpayer_type: r.get(8)?, article: r.get(9)?, summary: r.get(10)?, last_checked_at: r.get(11)?,
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<Option<Policy>> {
    let mut stmt = conn.prepare("SELECT id, topic, title, doc_no, url, effective_from, effective_to, region, taxpayer_type, article, summary, last_checked_at FROM policies WHERE id = ?1")?;
    let mut rows = stmt.query_map(params![id], row_to_policy)?;
    Ok(rows.next().and_then(|r| r.ok()))
}

/// 按主题 + 日期 + 纳税人身份 + 地区选政策。没有命中就报错，绝不默默套用旧规则。
pub fn select_rule(conn: &Connection, topic: &str, date: &str, taxpayer_type: &str, region: &str) -> Result<Vec<Policy>> {
    let all = list(conn)?;
    let hit: Vec<Policy> = all.into_iter().filter(|p| {
        p.topic == topic
            && p.effective_from.as_str() <= date
            && p.effective_to.as_deref().map(|t| date <= t).unwrap_or(true)
            && (p.taxpayer_type == "all" || p.taxpayer_type == taxpayer_type)
            && (p.region == "全国" || p.region == region)
    }).collect();
    if hit.is_empty() {
        anyhow::bail!("policy_missing: 没有适用于 {} / {} / {} 的「{}」规则，拒绝套用旧税率", date, taxpayer_type, region, topic);
    }
    Ok(hit)
}

pub fn search(conn: &Connection, query: &str) -> Result<Vec<Policy>> {
    let q = query.trim();
    if q.is_empty() { return list(conn); }
    let like = format!("%{}%", q.replace('%', ""));
    let mut stmt = conn.prepare("SELECT id, topic, title, doc_no, url, effective_from, effective_to, region, taxpayer_type, article, summary, last_checked_at FROM policies WHERE title LIKE ?1 OR doc_no LIKE ?1 OR summary LIKE ?1 OR article LIKE ?1 OR topic LIKE ?1 ORDER BY topic")?;
    let rows = stmt.query_map(params![like], row_to_policy)?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

pub fn citation(p: &Policy) -> String {
    format!("{}《{}》{}", p.doc_no, p.title, p.article)
}

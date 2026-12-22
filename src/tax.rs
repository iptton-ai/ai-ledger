//! 确定性税引擎：全部金额用「分」(i64)，税率用基点 (bps)，舍入规则显式（四舍五入到分）。
//! 参数取自 2026 年深圳口径，并与 dsh-opc-tax 的 golden 值对齐（见 tests/tax_tests.rs）。
use crate::models::Obligation;
use chrono::{Datelike, NaiveDate, Weekday};
use serde::{Deserialize, Serialize};

pub const THRESHOLD_QUARTER_CENTS: i64 = 30_000_000; // 季度 30 万元
pub const VAT_RATE_BPS: i64 = 100; // 3% 减按 1%
pub const CITY_TAX_BPS: i64 = 700; // 城建税 7%
pub const CITY_TAX_HALF_BPS: i64 = 5000; // 六税两费减半 50%（基点）
pub const EDU_SURCHARGE_BPS: i64 = 600; // 教育费附加 3% + 地方教育附加 2% + 地方水利 1%? 这里按 opc-tax 口径 6%
pub const CIT_SMALL_PROFIT_THRESHOLD_CENTS: i64 = 300_000_000; // 300 万元
pub const CIT_SMALL_RATE_BPS: i64 = 500; // 25% x 20% = 实际 5%
pub const CIT_STANDARD_RATE_BPS: i64 = 2500;
pub const IIT_BASIC_DEDUCTION_CENTS: i64 = 500_000; // 5,000/月

/// 四舍五入到分：round(cents * bps / 10000)，负数对称。
pub fn mul_bps(cents: i64, bps: i64) -> i64 {
    let n = cents * bps;
    if n >= 0 { (n + 5000) / 10000 } else { -((-n + 5000) / 10000) }
}

/// 四舍五入到分：round(cents * num / den)。
pub fn mul_ratio(cents: i64, num: i64, den: i64) -> i64 {
    let n = cents * num;
    if n >= 0 { (n + den / 2) / den } else { -((-n + den / 2) / den) }
}

// ───────────────────────────── 增值税（小规模） ─────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct VatResult {
    pub period: String,
    pub general_cents: i64,
    pub special_cents: i64,
    pub unissued_cents: i64,
    pub total_cents: i64,
    pub threshold_cents: i64,
    pub over_threshold: bool,
    pub vat_cents: i64,
    pub city_tax_cents: i64,
    pub surtax_cents: i64,
    pub total_tax_cents: i64,
    pub exempt_cents: i64,
    pub policy_ids: Vec<String>,
    pub notes: Vec<String>,
}

/// 小规模纳税人按季：季度销售额 ≤ 30 万，普票/未开票免税；专票按 1% 缴；
/// 超过 30 万，全额（普票+专票+未开票）按 1% 计税（不是只对超出部分）。
pub fn vat_for(period: &str, general_cents: i64, special_cents: i64, unissued_cents: i64) -> VatResult {
    let total = general_cents + special_cents + unissued_cents;
    let over = total > THRESHOLD_QUARTER_CENTS;
    let taxable = if over { total } else { special_cents };
    let vat = mul_bps(taxable, VAT_RATE_BPS);
    let city_tax = mul_bps(mul_bps(vat, CITY_TAX_BPS), CITY_TAX_HALF_BPS);
    let surcharge = if over { mul_bps(vat, EDU_SURCHARGE_BPS) } else { 0 };
    let mut notes = Vec::new();
    if over {
        notes.push(format!("季度销售额 {} 分超过 30 万元起征点：全额按 1% 计税，不是只对超出部分计税。", total));
    } else {
        notes.push("季度销售额未超过 30 万元：普通发票与未开票收入免征增值税；专票不享受免税，按 1% 缴纳。".to_string());
    }
    notes.push("城建税按增值税额 7% 再减半（六税两费）；季度销售额 ≤30 万免征教育费附加、地方教育附加。".to_string());
    notes.push("有销售额（普票/未开票）时即使免征增值税，也必须如实申报销售额，不是「零申报」；零申报只适用于没有应税销售额。".to_string());
    VatResult {
        period: period.to_string(), general_cents, special_cents, unissued_cents,
        total_cents: total, threshold_cents: THRESHOLD_QUARTER_CENTS, over_threshold: over,
        vat_cents: vat, city_tax_cents: city_tax, surtax_cents: city_tax + surcharge,
        total_tax_cents: vat + city_tax + surcharge,
        exempt_cents: if over { 0 } else { general_cents + unissued_cents },
        policy_ids: vec!["vat-small-2023-19".into(), "six-taxes-2023-12".into(), "surcharge-exempt-2016-12".into()],
        notes,
    }
}

// ───────────────────────────── 深圳社保 2026 ─────────────────────────────

#[derive(Clone, Copy)]
pub struct SocialPeriod {
    pub from: &'static str, pub to: &'static str,
    pub pension_min: i64, pub pension_max: i64,
    pub medical_min: i64, pub medical_max: i64,
    pub unemployment_min: i64, pub unemployment_max: i64,
}

const fn c(yuan: i64) -> i64 { yuan * 100 }

pub const SOCIAL_PERIODS_2026: [SocialPeriod; 3] = [
    SocialPeriod { from: "2026-01", to: "2026-06", pension_min: c(4775), pension_max: c(27549), medical_min: c(6727), medical_max: c(33633), unemployment_min: c(2520), unemployment_max: c(27549) },
    SocialPeriod { from: "2026-07", to: "2026-08", pension_min: c(5521), pension_max: c(27603), medical_min: c(6727), medical_max: c(33633), unemployment_min: c(2520), unemployment_max: c(27549) },
    SocialPeriod { from: "2026-09", to: "2026-12", pension_min: c(5521), pension_max: c(27603), medical_min: c(6727), medical_max: c(33633), unemployment_min: c(2700), unemployment_max: c(27603) },
];

pub fn social_period_for(month: &str) -> Option<&'static SocialPeriod> {
    SOCIAL_PERIODS_2026.iter().find(|p| month >= p.from && month <= p.to)
}

fn clamp(v: i64, min: i64, max: i64) -> i64 { v.max(min).min(max) }

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SocialUnit { pub pension: i64, pub local_subsidy: i64, pub medical: i64, pub maternity: i64, pub unemployment: i64, pub injury: i64, pub total: i64 }
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SocialPersonal { pub pension: i64, pub medical: i64, pub unemployment: i64, pub total: i64 }
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SocialBases { pub pension: i64, pub medical: i64, pub maternity: i64, pub unemployment: i64, pub injury: i64 }
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SocialResult {
    pub month: String, pub declared_wage_cents: i64, pub deep_hukou: bool,
    pub bases: SocialBases, pub unit: SocialUnit, pub personal: SocialPersonal,
    pub unit_total_cents: i64, pub personal_total_cents: i64, pub total_cents: i64,
    pub notes: Vec<String>,
}

/// 深圳 2026 社保（深户默认）：缴费基数按险种下限/上限钳制，再乘费率（四舍五入到分）。
pub fn social_for(month: &str, declared_wage_cents: i64, deep_hukou: bool) -> Result<SocialResult, String> {
    let p = social_period_for(month).ok_or_else(|| format!("没有 {} 的社保参数（政策库缺失，拒绝套用旧参数）", month))?;
    let wage = declared_wage_cents.max(0);
    let pb = clamp(wage, p.pension_min, p.pension_max);
    let mb = clamp(wage, p.medical_min, p.medical_max);
    let ub = clamp(wage, p.unemployment_min, p.unemployment_max);
    let unit = SocialUnit {
        pension: mul_bps(pb, 1600),
        local_subsidy: if deep_hukou { mul_bps(pb, 100) } else { 0 },
        medical: mul_bps(mb, 600),
        maternity: mul_bps(mb, 50),
        unemployment: mul_bps(ub, 80),
        injury: mul_bps(ub, 20),
        total: 0,
    };
    let unit_total = unit.pension + unit.local_subsidy + unit.medical + unit.maternity + unit.unemployment + unit.injury;
    let personal = SocialPersonal {
        pension: mul_bps(pb, 800),
        medical: mul_bps(mb, 200),
        unemployment: mul_bps(ub, 20),
        total: 0,
    };
    let personal_total = personal.pension + personal.medical + personal.unemployment;
    let mut unit = unit; unit.total = unit_total;
    let mut personal = personal; personal.total = personal_total;
    Ok(SocialResult {
        month: month.to_string(), declared_wage_cents: wage, deep_hukou,
        bases: SocialBases { pension: pb, medical: mb, maternity: mb, unemployment: ub, injury: ub },
        unit, personal, unit_total_cents: unit_total, personal_total_cents: personal_total,
        total_cents: unit_total + personal_total,
        notes: vec!["单位部分计入费用（管理费用—社保）；个人部分从工资中代扣，不是公司费用。".into()],
    })
}

// ───────────────────────────── 个人所得税（累计预扣） ─────────────────────────────

pub fn iit_for(taxable_cents: i64) -> i64 {
    let t = taxable_cents.max(0);
    let brackets: [(i64, i64, i64); 7] = [
        (c(36000), 300, 0), (c(144000), 1000, c(2520)), (c(300000), 2000, c(16920)),
        (c(420000), 2500, c(31920)), (c(660000), 3000, c(52920)), (c(960000), 3500, c(85920)),
        (i64::MAX, 4500, c(181920)),
    ];
    let b = brackets.iter().find(|(up, _, _)| t <= *up).unwrap();
    (mul_bps(t, b.1) - b.2).max(0)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PayrollResult {
    pub month: String, pub months_elapsed: i64,
    pub gross_cents: i64, pub declared_wage_cents: i64, pub special_deduction_cents: i64,
    pub social: SocialResult,
    pub personal_social_cents: i64, pub unit_social_cents: i64,
    pub iit_cents: i64, pub net_cents: i64, pub company_cost_cents: i64,
    pub monthly_taxable_cents: i64, pub cumulative_taxable_cents: i64,
    pub policy_ids: Vec<String>,
}

/// 工资薪金累计预扣法（单一雇员、每月工资稳定）：累计应纳税所得额 = 月度应纳税所得额 × 月数。
pub fn payroll(month: &str, gross_cents: i64, declared_wage_cents: i64, special_deduction_cents: i64, months_elapsed: Option<i64>) -> Result<PayrollResult, String> {
    let g = gross_cents.max(0);
    let declared = if declared_wage_cents < 0 { g } else { declared_wage_cents };
    let months = months_elapsed.unwrap_or_else(|| month.get(5..7).and_then(|m| m.parse().ok()).unwrap_or(12)).clamp(1, 12);
    let special = special_deduction_cents.max(0);
    let social = social_for(month, declared, true)?;
    let monthly_taxable = g - social.personal_total_cents - special - IIT_BASIC_DEDUCTION_CENTS;
    let cumulative = (monthly_taxable * months).max(0);
    let prev = (monthly_taxable * (months - 1)).max(0);
    let iit = (iit_for(cumulative) - iit_for(prev)).max(0);
    Ok(PayrollResult {
        month: month.to_string(), months_elapsed: months, gross_cents: g,
        declared_wage_cents: declared, special_deduction_cents: special,
        personal_social_cents: social.personal_total_cents, unit_social_cents: social.unit_total_cents,
        iit_cents: iit, net_cents: g - social.personal_total_cents - iit,
        company_cost_cents: g + social.unit_total_cents,
        monthly_taxable_cents: monthly_taxable, cumulative_taxable_cents: cumulative,
        social, policy_ids: vec!["iit-withholding-2018-61".into()],
    })
}

// ───────────────────────────── 企业所得税 ─────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CitResult {
    pub profit_cents: i64, pub adjustments_cents: i64, pub taxable_cents: i64,
    pub rate_bps: i64, pub tax_cents: i64, pub small_low_profit: bool,
    pub policy_ids: Vec<String>, pub notes: Vec<String>,
}

pub fn cit_for(profit_cents: i64, adjustments_cents: i64) -> CitResult {
    let taxable = profit_cents + adjustments_cents;
    if taxable <= 0 {
        return CitResult { profit_cents, adjustments_cents, taxable_cents: taxable, rate_bps: 0, tax_cents: 0, small_low_profit: true,
            policy_ids: vec!["cit-small-2023-12".into()], notes: vec!["应纳税所得额 ≤ 0，本期应纳企业所得税为 0（仍需按期申报）。".into(), "应纳税所得额按账面累计利润口径估算，未做纳税调整。".into()] };
    }
    let small = taxable <= CIT_SMALL_PROFIT_THRESHOLD_CENTS;
    let rate = if small { CIT_SMALL_RATE_BPS } else { CIT_STANDARD_RATE_BPS };
    CitResult { profit_cents, adjustments_cents, taxable_cents: taxable, rate_bps: rate,
        tax_cents: mul_bps(taxable, rate), small_low_profit: small,
        policy_ids: vec!["cit-small-2023-12".into()],
        notes: vec![if small { "小型微利企业：年应纳税所得额 ≤300 万，减按 25% 计入、20% 税率，实际税负 5%。".into() } else { "年应纳税所得额超过 300 万元，不适用小型微利优惠，按 25% 计算。".into() }, "应纳税所得额按账面累计利润口径估算，未做纳税调整。".into()] }
}

// ───────────────────────────── 印花税 ─────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StampResult { pub contract_cents: i64, pub contract_stamp_cents: i64, pub capital_cents: i64, pub capital_stamp_cents: i64, pub total_cents: i64, pub policy_ids: Vec<String> }

/// 买卖合同 0.03%，营业账簿（实收资本+资本公积）0.025%，小规模六税两费减半。
pub fn stamp_duty(contract_cents: i64, capital_cents: i64, small_scale: bool) -> StampResult {
    let contract = if small_scale { mul_ratio(contract_cents, 3, 20000) } else { mul_ratio(contract_cents, 3, 10000) };
    let capital = if small_scale { mul_ratio(capital_cents, 25, 200000) } else { mul_ratio(capital_cents, 25, 100000) };
    StampResult { contract_cents, contract_stamp_cents: contract, capital_cents, capital_stamp_cents: capital, total_cents: contract + capital, policy_ids: vec!["stamp-duty-law".into(), "six-taxes-2023-12".into()] }
}

// ───────────────────────────── 义务日历 ─────────────────────────────

fn pad2(n: u32) -> String { format!("{:02}", n) }

pub fn add_months(month: &str, delta: i32) -> String {
    let y: i32 = month[0..4].parse().unwrap_or(2026);
    let m: i32 = month[5..7].parse().unwrap_or(1);
    let total = y * 12 + (m - 1) + delta;
    let ny = total.div_euclid(12); let nm = total.rem_euclid(12) + 1;
    format!("{:04}-{:02}", ny, nm)
}

fn prev_month(month: &str) -> String { add_months(month, -1) }

fn parse_date(s: &str) -> NaiveDate { NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap_or_else(|_| NaiveDate::from_ymd_opt(2026, 1, 1).unwrap()) }

fn next_workday(iso: &str) -> String {
    let mut d = parse_date(iso);
    for _ in 0..7 {
        match d.weekday() { Weekday::Sat | Weekday::Sun => d = d.succ_opt().unwrap(), _ => return d.format("%Y-%m-%d").to_string() }
    }
    d.format("%Y-%m-%d").to_string()
}

fn monthly_deadline(month: &str) -> String {
    let table = [("2026-01", "2026-01-20"), ("2026-02", "2026-02-24"), ("2026-03", "2026-03-16"), ("2026-04", "2026-04-20"), ("2026-05", "2026-05-22"), ("2026-06", "2026-06-15"), ("2026-07", "2026-07-15"), ("2026-08", "2026-08-17"), ("2026-09", "2026-09-15"), ("2026-10", "2026-10-26"), ("2026-11", "2026-11-16"), ("2026-12", "2026-12-15")];
    if let Some((_, d)) = table.iter().find(|(m, _)| *m == month) { return d.to_string(); }
    next_workday(&format!("{}-15", month))
}

fn quarter_deadline(year: i32, quarter: i32) -> String {
    let key = format!("{}Q{}", year, quarter);
    let table = [("2026Q1", "2026-04-20"), ("2026Q2", "2026-07-15"), ("2026Q3", "2026-10-26"), ("2026Q4", "2027-01-20")];
    if let Some((_, d)) = table.iter().find(|(k, _)| *k == key) { return d.to_string(); }
    let (dy, dm) = if quarter == 4 { (year + 1, 1) } else { (year, quarter * 3 + 1) };
    next_workday(&format!("{}-{}-15", dy, pad2(dm as u32)))
}

fn within(date: &str, from: &str, to: &str) -> bool { date >= from && date <= to }

/// 按义务类型推导所属期起止月 `(period_start_month, period_end_month)`（均为 `YYYY-MM`）。
pub fn derive_period_months(id: &str, code: &str, kind: &str, period: &str, due_at: &str) -> (String, String) {
    let suffix = id.split_once(':').map(|(_, s)| s).unwrap_or("");
    if code == "iit" || code == "books" {
        let base = if suffix.len() == 7 { suffix } else { period };
        if base.len() == 7 && base.as_bytes().get(4) == Some(&b'-') {
            let pm = prev_month(base);
            return (pm.clone(), pm);
        }
    }
    if code == "social" {
        let base = if suffix.len() == 7 { suffix } else { period };
        if base.len() == 7 && base.as_bytes().get(4) == Some(&b'-') {
            return (base.to_string(), base.to_string());
        }
    }
    if kind == "quarterly" {
        let qstr = if suffix.len() == 6 && suffix.as_bytes().get(4) == Some(&b'Q') { suffix } else { period };
        if qstr.len() == 6 && qstr.as_bytes().get(4) == Some(&b'Q') {
            if let (Ok(y), Ok(q)) = (qstr[0..4].parse::<i32>(), qstr[5..6].parse::<i32>()) {
                let (sm, em) = match q {
                    1 => (1, 3),
                    2 => (4, 6),
                    3 => (7, 9),
                    _ => (10, 12),
                };
                return (format!("{:04}-{:02}", y, sm), format!("{:04}-{:02}", y, em));
            }
        }
    }
    if code == "social-declare" {
        let y = if suffix.len() == 4 && suffix.chars().all(|c| c.is_ascii_digit()) {
            suffix
        } else {
            period.get(0..4).unwrap_or("2026")
        };
        let m = format!("{}-01", y);
        return (m.clone(), m);
    }
    if kind == "annual" {
        let y = if suffix.len() == 4 && suffix.chars().all(|c| c.is_ascii_digit()) {
            suffix
        } else {
            period.get(0..4).unwrap_or("2026")
        };
        return (format!("{}-01", y), format!("{}-12", y));
    }
    if period.len() == 7 && period.as_bytes().get(4) == Some(&b'-') {
        return (period.to_string(), period.to_string());
    }
    let fallback = due_at.get(0..7).unwrap_or("2026-01").to_string();
    (fallback.clone(), fallback)
}

fn obligation(id: &str, code: &str, kind: &str, title: &str, detail: &str, period: &str, due_at: &str, system: &str, evidence: &str, priority: &str) -> Obligation {
    let (period_start_month, period_end_month) = derive_period_months(id, code, kind, period, due_at);
    Obligation {
        id: id.into(), code: code.into(), kind: kind.into(), title: title.into(), detail: detail.into(),
        period: period.into(), due_at: due_at.into(), system: system.into(), evidence: evidence.into(),
        priority: priority.into(), status: "pending".into(), note: String::new(),
        period_start_month, period_end_month,
        is_manual_override: false, need_agency_data_merge: false,
        requires_boundary_confirm: false, evidence_refs: Vec::new(),
    }
}

/// 生成 due_at 落在 [from, to] 内的全部义务（对齐 dsh-opc-tax calendar.js 口径）。
pub fn build_obligations(from: &str, to: &str) -> Vec<Obligation> {
    let mut items: Vec<Obligation> = Vec::new();
    let mut month = from[0..7].to_string();
    let end_month = to[0..7].to_string();
    while month <= end_month {
        let prev = prev_month(&month);
        let iit_due = monthly_deadline(&month);
        if within(&iit_due, from, to) {
            items.push(obligation(&format!("iit:{}", month), "iit", "monthly", &format!("个税申报（{} 月）", prev), &format!("申报 {} 月工资薪金个税；按累计预扣法申报，当期应纳税额为 0 也需按月零申报。", prev), &month, &iit_due, "自然人电子税务局（扣缴端）", "申报回执", "P0"));
        }
        let social_due = format!("{}-25", month);
        if within(&social_due, from, to) {
            items.push(obligation(&format!("social:{}", month), "social", "monthly", &format!("社保缴费（{} 月）", month), &format!("申报并缴纳 {} 月社保费；按在职员工当月实际参保基数核算并申报缴纳。", month), &month, &social_due, "电子税务局 · 社保费", "缴费凭证", "P0"));
        }
        let books_due = format!("{}-10", month);
        if within(&books_due, from, to) {
            items.push(obligation(&format!("books:{}", month), "books", "monthly", &format!("记账与归档（{} 月）", prev), &format!("银行流水、工资表、社保凭证、发票、完税凭证归档并出月报（{} 月）。", prev), &month, &books_due, "本地", "凭证、科目余额表、利润表", "P1"));
        }
        month = add_months(&month, 1);
    }
    let start_year: i32 = from[0..4].parse().unwrap_or(2026);
    let end_year: i32 = to[0..4].parse().unwrap_or(2026);
    for year in (start_year - 1)..=end_year {
        for q in 1..=4 {
            let due = quarter_deadline(year, q);
            if !within(&due, from, to) { continue; }
            let period = format!("{}Q{}", year, q);
            items.push(obligation(&format!("vat:{}", period), "vat", "quarterly", &format!("增值税及附加申报（{}）", period), "小规模按季申报；普票季度 ≤30 万免征，专票按 1% 缴纳，附加税随增值税。", &period, &due, "电子税务局", "申报表、完税凭证", "P0"));
            items.push(obligation(&format!("cit:{}", period), "cit", "quarterly", &format!("企业所得税预缴（{}）", period), "按利润总额预缴；小型微利实际税负 5%，亏损则为 0。", &period, &due, "电子税务局", "预缴表", "P1"));
            items.push(obligation(&format!("fs:{}", period), "fs", "quarterly", &format!("财务报表报送（{}）", period), "资产负债表、利润表；小企业会计准则简表即可。", &period, &due, "电子税务局", "报表回执", "P1"));
        }
        let annual: Vec<Obligation> = vec![
            obligation(&format!("icr:{}", year), "icr", "annual", &format!("工商年报（{} 年度）", year), "国家企业信用信息公示系统填报。", &format!("{}-06", year + 1), &format!("{}-06-30", year + 1), "国家企业信用信息公示系统", "年报回执", "P0"),
            obligation(&format!("cit-annual:{}", year), "cit-annual", "annual", &format!("企业所得税汇算清缴（{} 年度）", year), "年度汇算；亏损结转 5 年。", &format!("{}-05", year + 1), &next_workday(&format!("{}-05-31", year + 1)), "电子税务局", "汇算表、完税凭证", "P0"),
            obligation(&format!("iit-annual:{}", year), "iit-annual", "annual", &format!("个税综合所得年度汇算（{} 年度）", year), "员工本人在个人所得税 APP 办理。", &format!("{}-06", year + 1), &next_workday(&format!("{}-06-30", year + 1)), "个人所得税 APP", "汇算结果", "P2"),
            obligation(&format!("social-declare:{}", year), "social-declare", "annual", &format!("社保年度缴费工资申报（{} 年度）", year), "深圳每年 1 月申报本年度缴费工资；按实际工资申报。", &format!("{}-01", year), &next_workday(&format!("{}-01-31", year)), "电子税务局 · 社保费", "申报记录", "P1"),
            obligation(&format!("stamp-book:{}", year), "stamp-book", "annual", &format!("营业账簿印花税（{} 年度）", year), "按实收资本 + 资本公积的 0.25‰ 计算；小规模减半。", &format!("{}-01", year + 1), &next_workday(&format!("{}-01-31", year + 1)), "电子税务局", "申报表", "P1"),
            obligation(&format!("shareholder-loan:{}", year), "shareholder-loan", "annual", &format!("股东借款年末清理（{}）", year), "其他应收款-股东余额年末未归还且未用于经营，可能视同分红 20%。", &format!("{}-12", year), &format!("{}-12-31", year), "本地", "清理记录", "P0"),
            obligation(&format!("special-deduction:{}", year), "special-deduction", "annual", &format!("个税专项附加扣除确认（{} 年度）", year + 1), "在个税 APP 确认次年专项附加扣除。", &format!("{}-12", year), &format!("{}-12-31", year), "个人所得税 APP", "确认截图", "P1"),
        ];
        for item in annual { if within(&item.due_at, from, to) { items.push(item); } }
    }
    items.sort_by(|a, b| a.due_at.cmp(&b.due_at));
    items
}

pub fn quarter_of(period: &str) -> (i32, i32) {
    let y: i32 = period.get(0..4).and_then(|s| s.parse().ok()).unwrap_or(2026);
    let m: i32 = period.get(5..7).and_then(|s| s.parse().ok()).unwrap_or(1);
    (y, (m - 1) / 3 + 1)
}

pub fn quarter_key(period: &str) -> String { let (y, q) = quarter_of(period); format!("{}Q{}", y, q) }

pub fn quarter_months(period: &str) -> Vec<String> {
    let (y, q) = quarter_of(period);
    (1..=3).map(|i| format!("{}-{:02}", y, (q - 1) * 3 + i)).collect()
}

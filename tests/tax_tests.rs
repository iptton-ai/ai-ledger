use ai_ledger::tax::*;

fn yuan(v: i64) -> i64 { v * 100 }

#[test]
fn december_2026_social_insurance_at_5000_declared_wage() {
    let s = social_for("2026-12", 500_000, true).unwrap();
    assert_eq!(s.bases.pension, 552_100);
    assert_eq!(s.bases.medical, 672_700);
    assert_eq!(s.bases.unemployment, 500_000);
    assert_eq!(s.unit.pension, 88_336);
    assert_eq!(s.unit.local_subsidy, 5_521);
    assert_eq!(s.unit.medical, 40_362);
    assert_eq!(s.unit.maternity, 3_364);
    assert_eq!(s.unit.unemployment, 4_000);
    assert_eq!(s.unit.injury, 1_000);
    assert_eq!(s.unit_total_cents, 142_583);
    assert_eq!(s.personal_total_cents, 58_622);
}

#[test]
fn november_2026_social_insurance_at_2520_declared_wage() {
    let s = social_for("2026-11", 252_000, true).unwrap();
    assert_eq!(s.bases.pension, 552_100);
    assert_eq!(s.bases.unemployment, 270_000);
    assert_eq!(s.unit_total_cents, 140_283);
    assert_eq!(s.personal_total_cents, 58_162);
}

#[test]
fn december_payroll_reaches_4413_78_net_with_zero_iit() {
    let r = payroll("2026-12", 500_000, 500_000, 0, None).unwrap();
    assert_eq!(r.personal_social_cents, 58_622);
    assert_eq!(r.iit_cents, 0);
    assert_eq!(r.net_cents, 441_378);
    assert_eq!(r.company_cost_cents, 642_583);
    assert_eq!(r.unit_social_cents, 142_583);
}

#[test]
fn annual_iit_brackets() {
    assert_eq!(iit_for(0), 0);
    assert_eq!(iit_for(yuan(36000)), 108_000);
    assert_eq!(iit_for(yuan(144000)), 1_188_000);
    assert_eq!(iit_for(yuan(300000)), 4_308_000);
    assert_eq!(iit_for(yuan(400000)), 6_808_000); // 400000*25% - 31920
}

#[test]
fn payroll_with_special_deduction_and_mid_year_months() {
    // 月薪 30,000，专项附加 2,000，7 月（累计 7 个月）：只验证公式自洽
    let r = payroll("2026-07", yuan(30000), yuan(30000), yuan(2000), Some(7)).unwrap();
    assert!(r.iit_cents > 0);
    assert_eq!(r.net_cents, yuan(30000) - r.personal_social_cents - r.iit_cents);
    // 累计应纳税所得额 = (30000 - 个人社保 - 2000 - 5000) * 7
    assert_eq!(r.cumulative_taxable_cents, (yuan(30000) - r.personal_social_cents - yuan(2000) - yuan(5000)) * 7);
}

#[test]
fn small_scale_vat_below_and_above_quarterly_threshold() {
    let below = vat_for("2026Q4", yuan(100000), yuan(10000), 0);
    assert_eq!(below.total_cents, yuan(110000));
    assert!(!below.over_threshold);
    assert_eq!(below.vat_cents, yuan(100));
    assert_eq!(below.city_tax_cents, 350); // 3.50
    assert_eq!(below.total_tax_cents, 10_350); // 103.50
    assert_eq!(below.exempt_cents, yuan(100000));

    let above = vat_for("2026Q4", yuan(310000), 0, 0);
    assert!(above.over_threshold);
    assert_eq!(above.vat_cents, yuan(3100));
    assert_eq!(above.city_tax_cents, 10_850); // 108.50
    assert_eq!(above.total_tax_cents, 339_450); // 3,394.50
}

#[test]
fn vat_boundary_exactly_300k_is_exempt_but_300k_01_is_fully_taxed() {
    let at = vat_for("2026Q4", yuan(300000), 0, 0);
    assert!(!at.over_threshold);
    assert_eq!(at.vat_cents, 0);
    let over = vat_for("2026Q4", yuan(300000) + 1, 0, 0);
    assert!(over.over_threshold);
    assert_eq!(over.vat_cents, mul_bps(yuan(300000) + 1, 100));
    assert!(over.vat_cents > 0);
}

#[test]
fn vat_special_invoice_is_never_exempt() {
    let r = vat_for("2026Q4", yuan(50000), yuan(10000), 0);
    assert!(!r.over_threshold);
    assert_eq!(r.vat_cents, yuan(100)); // 仅专票 1 万 × 1%
    assert_eq!(r.exempt_cents, yuan(50000));
    // 普票 + 专票 + 未开票 合计超过 30 万 → 全额计税
    let r2 = vat_for("2026Q4", yuan(200000), yuan(60000), yuan(40001));
    assert!(r2.over_threshold);
    assert_eq!(r2.vat_cents, mul_bps(yuan(300001), 100));
}

#[test]
fn vat_red_invoice_offsets_sales() {
    // 红冲 -10,000 使季度销售额从 305,000 回落到 295,000 → 回到免税区间
    let r = vat_for("2026Q4", yuan(295000), 0, 0);
    assert!(!r.over_threshold);
    assert_eq!(r.vat_cents, 0);
    let r2 = vat_for("2026Q4", yuan(305000), 0, 0);
    assert!(r2.over_threshold);
}

#[test]
fn corporate_income_tax_loss_and_small_profit() {
    assert_eq!(cit_for(-1_200_000, 0).tax_cents, 0);
    assert_eq!(cit_for(yuan(100000), 0).tax_cents, yuan(5000));
    assert_eq!(cit_for(yuan(3000000), 0).tax_cents, yuan(150000));
    assert_eq!(cit_for(yuan(3000000) + 1, 0).rate_bps, 2500);
    // 业务招待费纳税调增 5000 后
    assert_eq!(cit_for(yuan(100000), yuan(5000)).tax_cents, yuan(5250));
}

#[test]
fn stamp_duty_small_scale_halved() {
    let s = stamp_duty(yuan(100000), yuan(125000), true);
    // 买卖合同 0.03% 减半 = 0.015% → 15.00；营业账簿 0.025% 减半 = 0.0125% → 15.625 → 15.63
    assert_eq!(s.contract_stamp_cents, 1500);
    assert_eq!(s.capital_stamp_cents, 1563);
    assert_eq!(s.total_cents, 3063);
}

#[test]
fn calendar_matches_takeover_window() {
    let items = build_obligations("2026-11-01", "2027-12-31");
    let get = |id: &str| items.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("missing {}", id));
    assert_eq!(get("iit:2026-12").due_at, "2026-12-15");
    assert_eq!(get("social:2026-12").due_at, "2026-12-25");
    assert_eq!(get("vat:2026Q4").due_at, "2027-01-20");
    assert_eq!(get("icr:2026").due_at, "2027-06-30");
    assert_eq!(get("cit-annual:2026").due_at, "2027-05-31");
    assert!(items.iter().all(|i| i.due_at.as_str() >= "2026-11-01"));
}

#[test]
fn missing_social_period_is_an_error_not_an_old_default() {
    assert!(social_for("2027-03", 500_000, true).is_err());
    assert!(social_for("2025-01", 500_000, true).is_err());
}

#[test]
fn rounding_is_half_up_to_cent() {
    assert_eq!(mul_bps(90078, 100), 901); // 900.78 × 1% = 9.0078 → 9.01
    assert_eq!(mul_bps(1, 5000), 1); // 0.5 分 → 1 分
    assert_eq!(mul_bps(-90078, 100), -901);
}

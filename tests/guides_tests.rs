use ai_ledger::guides;
use ai_ledger::tax;
use serde_json::Value;
use std::collections::BTreeSet;

const CASES: &[(&str, &str, &str, &str)] = &[
    ("iit", "iit-client", "自然人电子税务局（扣缴端）", "个税申报回执"),
    ("social", "etax-social", "电子税务局 · 社保费", "社保缴费凭证"),
    ("vat", "etax-vat", "电子税务局 · 增值税及附加", "增值税申报回执"),
    ("cit", "etax-cit", "电子税务局 · 企业所得税", "企税预缴回执"),
    ("fs", "etax-fs", "电子税务局 · 财务报表", "财务报表报送回执"),
    ("icr", "gsxt", "国家企业信用信息公示系统", "工商年报回执"),
    ("stamp-book", "etax-stamp", "电子税务局 · 印花税", "印花税申报回执"),
    ("social-declare", "etax-social", "电子税务局 · 社保费", "缴费工资申报记录"),
    ("shareholder-loan", "local", "本地核对", "股东借款清理记录"),
    ("special-deduction", "iit-app", "个人所得税 APP", "专项附加扣除确认截图"),
    ("iit-annual", "iit-app", "个人所得税 APP", "个税年度汇算结果"),
    ("cit-annual", "etax-cit", "电子税务局 · 企业所得税汇算", "企税汇算回执"),
];

fn assert_guide_shape(g: &Value) {
    for key in ["system_id", "system_name", "url", "entry", "receipt_name"] {
        assert!(g[key].is_string(), "missing string field {} in {}", key, g);
    }
    assert!(!g["system_id"].as_str().unwrap().is_empty());
    assert!(!g["system_name"].as_str().unwrap().is_empty());
    assert!(!g["entry"].as_str().unwrap().is_empty());
    assert!(!g["receipt_name"].as_str().unwrap().is_empty());
    let how = g["how"].as_array().expect("how must be array");
    assert!(!how.is_empty(), "how must be non-empty");
    assert!(how.iter().all(|s| s.as_str().map(|t| !t.trim().is_empty()).unwrap_or(false)), "how entries must be non-empty strings: {}", g);
}

#[test]
fn all_twelve_codes_have_specific_guides_with_expected_system_ids() {
    assert_eq!(guides::GUIDE_CODES.len(), 12);
    for &(code, system_id, system_name, receipt) in CASES {
        let g = guides::guide_for(code).unwrap_or_else(|| panic!("guide missing for {}", code));
        assert_guide_shape(&g);
        assert_eq!(g["system_id"], system_id, "code {}", code);
        assert_eq!(g["system_name"], system_name, "code {}", code);
        assert_eq!(g["receipt_name"], receipt, "code {}", code);
        assert_ne!(g["system_id"], "manual", "{} should not fall back to generic", code);
    }
    assert_eq!(guides::GUIDE_CODES.len(), CASES.len());
    for &code in guides::GUIDE_CODES {
        assert!(CASES.iter().any(|c| c.0 == code), "unexpected GUIDE_CODES entry {}", code);
    }
}

#[test]
fn known_guides_carry_urls_entries_and_steps() {
    let iit = guides::guide_for("iit").unwrap();
    assert_eq!(iit["url"], "https://etax.chinatax.gov.cn");
    assert!(iit["entry"].as_str().unwrap().contains("综合所得申报"));
    assert_eq!(iit["how"].as_array().unwrap().len(), 6);

    let vat = guides::guide_for("vat").unwrap();
    assert_eq!(vat["url"], "https://etax.chinatax.gov.cn");
    assert!(vat["entry"].as_str().unwrap().contains("增值税"));
    assert!(vat["how"].as_array().unwrap().iter().any(|s| s.as_str().unwrap().contains("30 万")));

    let icr = guides::guide_for("icr").unwrap();
    assert_eq!(icr["url"], "https://www.gsxt.gov.cn");
    assert!(icr["entry"].as_str().unwrap().contains("年度报告"));

    // 本地办理类没有网址但仍有入口与步骤
    let local = guides::guide_for("shareholder-loan").unwrap();
    assert_eq!(local["url"], "");
    assert!(local["entry"].as_str().unwrap().contains("其他应收款"));
    assert!(local["how"].as_array().unwrap().len() >= 3);

    // 年度类
    let cit_annual = guides::guide_for("cit-annual").unwrap();
    assert!(cit_annual["entry"].as_str().unwrap().contains("年度"));
    let iit_annual = guides::guide_for("iit-annual").unwrap();
    assert!(iit_annual["entry"].as_str().unwrap().contains("年度汇算"));
    let stamp = guides::guide_for("stamp-book").unwrap();
    assert!(stamp["entry"].as_str().unwrap().contains("印花税"));
}

#[test]
fn unknown_and_empty_codes_fall_back_to_generic_guide() {
    let generic = guides::generic_guide();
    assert_guide_shape(&generic);
    assert_eq!(generic["system_id"], "manual");
    assert_eq!(generic["system_name"], "人工办理");
    assert_eq!(generic["url"], "");
    assert_eq!(generic["receipt_name"], "办理回执");

    for code in ["books", "stamp", "unknown-code", "", "  ", "VAT"] {
        let g = guides::guide_for(code).expect("generic fallback must still be Some");
        assert_guide_shape(&g);
        assert_eq!(g, generic, "code {:?} should fall back to generic", code);
    }
}

#[test]
fn every_generated_obligation_code_gets_a_guide() {
    // 覆盖 2026-01 .. 2027-06 生成的全部义务（含 books 等通用兜底）
    let obs = tax::build_obligations("2026-01-01", "2027-06-30");
    let codes: BTreeSet<String> = obs.iter().map(|o| o.code.clone()).collect();
    assert!(codes.contains("iit"));
    assert!(codes.contains("books"), "books obligation should be present for generic fallback test");
    assert!(codes.contains("vat"));
    assert!(codes.contains("cit-annual"));
    for code in &codes {
        let g = guides::guide_for(code).unwrap_or_else(|| panic!("no guide for obligation code {}", code));
        assert_guide_shape(&g);
    }
}

#[test]
fn guides_contain_no_personal_or_city_hardcoding() {
    for &code in guides::GUIDE_CODES {
        let g = guides::guide_for(code).unwrap();
        let text = g.to_string().to_lowercase();
        assert!(!text.contains("shenzhen"), "guide {} contains shenzhen: {}", code, text);
        assert!(!text.contains("深圳"), "guide {} contains 深圳: {}", code, text);
        assert!(!text.contains("5,000"), "guide {} contains 5,000: {}", code, text);
    }
}

//! 冷启动自包含测试：空目录（无任何 seed_*.json / 字典文件）下必须能成功初始化空白公司，
//! 通用字典（66 科目、二级明细、政策表）从编译期内嵌数据加载，绝不混入任何个人账套数据。
use ai_ledger::{db, seed};
use std::fs;
use std::path::PathBuf;

fn empty_temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ai-ledger-cold-{}-{}", name, uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cold_start_empty_dir_loads_embedded_dicts_and_blank_company() {
    let dir = empty_temp_dir("empty");
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &dir).expect("empty data_dir must succeed using embedded dicts");

    let (count, name, tax_no, region, city): (i64, String, String, String, String) = conn
        .query_row(
            "SELECT COUNT(*), name, tax_no, region, city FROM companies WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(name, "我的公司");
    assert!(!name.contains("研翎"));
    assert_eq!(tax_no, "");
    assert!(!tax_no.contains("MAK50AGB78"));
    assert_eq!(region, "全国");
    assert_eq!(city, "全国");

    let vouchers: i64 = conn.query_row("SELECT COUNT(*) FROM vouchers", [], |r| r.get(0)).unwrap();
    assert_eq!(vouchers, 0, "冷启动不应灌入历史凭证");

    let invoices: i64 = conn.query_row("SELECT COUNT(*) FROM invoices", [], |r| r.get(0)).unwrap();
    assert_eq!(invoices, 0, "冷启动不应灌入演示发票");

    let std_accounts: i64 = conn
        .query_row("SELECT COUNT(*) FROM accounts WHERE is_standard = 1", [], |r| r.get(0))
        .unwrap();
    assert!(std_accounts >= 60, "标准科目应从内嵌字典加载，实际 {}", std_accounts);

    let sub_accounts: i64 = conn
        .query_row("SELECT COUNT(*) FROM accounts WHERE is_standard = 0", [], |r| r.get(0))
        .unwrap();
    assert!(sub_accounts >= 20, "二级明细应从内嵌字典加载，实际 {}", sub_accounts);

    let policies: i64 = conn.query_row("SELECT COUNT(*) FROM policies", [], |r| r.get(0)).unwrap();
    assert!(policies > 0, "政策表应从内嵌字典加载");

    // 重复调用应幂等
    seed::seed_all(&mut conn, &dir).unwrap();
    let count_after: i64 = conn.query_row("SELECT COUNT(*) FROM companies", [], |r| r.get(0)).unwrap();
    assert_eq!(count_after, 1);

    let _ = fs::remove_dir_all(&dir);
}

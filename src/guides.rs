//! 义务「怎么做」指引：移植 dsh-opc-tax `PACKET_SYSTEMS` 的静态办理指引。
//! 只给系统、入口、步骤与回执名称，不自动提交；未知义务（如 books）走通用兜底。
use serde_json::{json, Value};

struct GuideSpec {
    code: &'static str,
    system_id: &'static str,
    system_name: &'static str,
    url: &'static str,
    entry: &'static str,
    receipt_name: &'static str,
    how: &'static [&'static str],
}

const SPECS: &[GuideSpec] = &[
    GuideSpec {
        code: "iit",
        system_id: "iit-client",
        system_name: "自然人电子税务局（扣缴端）",
        url: "https://etax.chinatax.gov.cn",
        entry: "打开扣缴端 → 单位登录 → 综合所得申报",
        receipt_name: "个税申报回执",
        how: &[
            "打开自然人电子税务局（扣缴端），单位登录（申报密码或扫码）",
            "左侧「综合所得申报」→「正常工资薪金所得」→「填写」",
            "「导入」→「生成当月数据」或手工加一行：本期收入 5,000、个人社保各险种按工资表填",
            "「税款计算」核对本期应扣缴税额（通常 0）",
            "「申报表报送」→ 发送申报 → 获取申报成功回执",
            "如需缴款：「税款缴纳」→ 三方协议扣款",
        ],
    },
    GuideSpec {
        code: "social",
        system_id: "shenzhen-etax-social",
        system_name: "电子税务局 · 社保费",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 社保费 → 单位社保费申报",
        receipt_name: "社保缴费凭证",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "首页搜「社保费」或左侧「税费申报及缴纳」→「社保费申报」",
            "「单位社保费申报」：核对费款所属期、缴费工资、人数",
            "核对单位 + 个人合计应缴 → 提交申报",
            "「税费缴纳」→ 三方协议扣款或扫码缴款 → 下载缴费凭证",
        ],
    },
    GuideSpec {
        code: "vat",
        system_id: "shenzhen-etax-vat",
        system_name: "电子税务局 · 增值税及附加",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 申报缴税 → 增值税及附加税费申报",
        receipt_name: "增值税申报回执",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「税费申报及缴纳」→「增值税及附加税费申报（小规模纳税人适用）」",
            "按季填报：普票/专票/未开票销售额（不含税），季度 30 万内普票免税",
            "系统自动算增值税与附加 → 核对 → 提交申报",
            "有税额则「税费缴纳」扣款 → 下载申报回执",
        ],
    },
    GuideSpec {
        code: "cit",
        system_id: "shenzhen-etax-cit",
        system_name: "电子税务局 · 企业所得税",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 申报缴税 → 企业所得税月（季）度预缴",
        receipt_name: "企税预缴回执",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「税费申报及缴纳」→「企业所得税月（季）度预缴纳税申报（A 类）」",
            "按利润表填：营业收入、营业成本、利润总额；小型微利自动优惠",
            "核对应补退税额 → 提交 → 下载回执",
        ],
    },
    GuideSpec {
        code: "fs",
        system_id: "shenzhen-etax-fs",
        system_name: "电子税务局 · 财务报表",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 财务报表报送",
        receipt_name: "财务报表报送回执",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「税费申报及缴纳」→「财务报表报送」→ 选择「小企业会计准则」",
            "按账房「报表」页的三表数据填资产负债表、利润表、现金流量表",
            "提交 → 下载报送回执",
        ],
    },
    GuideSpec {
        code: "icr",
        system_id: "gsxt",
        system_name: "国家企业信用信息公示系统",
        url: "https://www.gsxt.gov.cn",
        entry: "登录 → 企业信息填报 → 年度报告",
        receipt_name: "工商年报回执",
        how: &[
            "打开国家企业信用信息公示系统，企业联络员登录（首次需注册联络员）",
            "「企业信息填报」→ 选择登记机关（广东/深圳）→「年度报告」",
            "选报告年度 → 逐项填：基本信息、股东出资、资产状况、社保信息",
            "预览并公示 → 提交成功后截图存档",
        ],
    },
    GuideSpec {
        code: "stamp-book",
        system_id: "shenzhen-etax-stamp",
        system_name: "电子税务局 · 印花税",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 财产和行为税合并申报 → 印花税",
        receipt_name: "印花税申报回执",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「税费申报及缴纳」→「财产和行为税合并申报」→「印花税」",
            "「税源采集」：按实收资本+资本公积增加额填营业账簿税源",
            "合并申报 → 核对税额 → 提交缴款 → 下载回执",
        ],
    },
    GuideSpec {
        code: "social-declare",
        system_id: "shenzhen-etax-social",
        system_name: "电子税务局 · 社保费",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 社保费 → 缴费工资申报",
        receipt_name: "缴费工资申报记录",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「社保费」→「缴费工资申报」（年度调整时用）",
            "按实际工资填各员工缴费工资 → 提交 → 截图留存",
        ],
    },
    GuideSpec {
        code: "shareholder-loan",
        system_id: "local",
        system_name: "本地核对",
        url: "",
        entry: "导出其他应收款-股东明细，核对年末余额并清理",
        receipt_name: "股东借款清理记录",
        how: &[
            "在账房「账务」页或代账账套导出「其他应收款-股东」明细",
            "逐笔核对年末余额与用途（经营周转 vs 个人消费）",
            "12-31 前归还：银行转账备注「归还股东借款」→ 保存流水",
            "在账房录入还款凭证分录并归档清理记录",
        ],
    },
    GuideSpec {
        code: "special-deduction",
        system_id: "iit-app",
        system_name: "个人所得税 APP",
        url: "https://etax.chinatax.gov.cn",
        entry: "个税 APP → 专项附加扣除填报 → 一键带入",
        receipt_name: "专项附加扣除确认截图",
        how: &[
            "打开个人所得税 APP（法人本人账号）",
            "「办&查」→「专项附加扣除填报」或首页「一键带入次年确认」",
            "逐项核对赡养老人/住房租金等 → 确认扣除年度 → 提交",
            "每项确认页截图存档",
        ],
    },
    GuideSpec {
        code: "iit-annual",
        system_id: "iit-app",
        system_name: "个人所得税 APP",
        url: "https://etax.chinatax.gov.cn",
        entry: "个税 APP → 综合所得年度汇算",
        receipt_name: "个税年度汇算结果",
        how: &[
            "打开个人所得税 APP",
            "「办&查」→「综合所得年度汇算」→ 选择年度",
            "核对工资薪金（用扣缴端申报数据），选简化或标准申报",
            "提交 → 应补/应退 0 元也需提交成功 → 保存结果页截图",
        ],
    },
    GuideSpec {
        code: "cit-annual",
        system_id: "shenzhen-etax-cit",
        system_name: "电子税务局 · 企业所得税汇算",
        url: "https://etax.shenzhen.chinatax.gov.cn:8443/loginb/",
        entry: "电子税务局 → 企业所得税年度申报",
        receipt_name: "企税汇算回执",
        how: &[
            "打开深圳市电子税务局，企业业务登录",
            "「税费申报及缴纳」→「企业所得税年度纳税申报（A 类）」",
            "逐项填：主表、纳税调整、弥补亏损、小型微利优惠",
            "提交 → 下载回执（亏损 0 税也要报）",
        ],
    },
];

/// 已覆盖的义务 code（供前端/测试枚举）。
pub const GUIDE_CODES: &[&str] = &[
    "iit",
    "social",
    "vat",
    "cit",
    "fs",
    "icr",
    "stamp-book",
    "social-declare",
    "shareholder-loan",
    "special-deduction",
    "iit-annual",
    "cit-annual",
];

/// 通用兜底指引（未知 code，如 books / stamp 等）。
pub fn generic_guide() -> Value {
    json!({
        "system_id": "manual",
        "system_name": "人工办理",
        "url": "",
        "entry": "按义务说明准备资料",
        "how": [
            "按义务说明准备资料（凭证、表格、账号）",
            "办理完成后在账房归档回执",
        ],
        "receipt_name": "办理回执",
    })
}

/// 按义务 code 返回办理指引。已知 code 返回专属指引；未知/空 code 返回通用兜底，因此恒为 Some。
pub fn guide_for(code: &str) -> Option<Value> {
    let code = code.trim();
    match SPECS.iter().find(|s| s.code == code) {
        Some(s) => Some(json!({
            "system_id": s.system_id,
            "system_name": s.system_name,
            "url": s.url,
            "entry": s.entry,
            "how": s.how,
            "receipt_name": s.receipt_name,
        })),
        None => Some(generic_guide()),
    }
}

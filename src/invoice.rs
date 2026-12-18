//! 发票接入（V1.1）：解析数电票 XML / OFD / PDF / JSON，归档入库，生成入账提案，记录人工查验。
//!
//! 设计原则：
//! - 金额一律整数分（i64），日期统一 YYYY-MM-DD；
//! - 解析不出关键字段（发票号码 / 开票日期 / 金额）时报错，不编造；
//! - 入账不直接写凭证：只生成 Proposal，由 proposal::confirm 过账；
//! - 查验平台有验证码，本模块只生成人工查验任务与记录结果，不联网。

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::process::{Command, Stdio};

use crate::db::{self, append_event};
use crate::models::LineInput;
use crate::proposal::{self, NewProposalInput};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ParsedInvoice {
    pub invoice_no: String,
    pub invoice_type: String,
    pub invoice_date: String,
    pub seller: String,
    pub seller_tax_no: Option<String>,
    pub buyer: String,
    pub buyer_tax_no: Option<String>,
    pub amount_cents: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub items: Vec<Value>,
    pub source_format: String,
    pub warnings: Vec<String>,
}

// ───────────────────────────── 通用小工具 ─────────────────────────────

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn fmt_yuan(cents: i64) -> String {
    let neg = cents < 0;
    let c = cents.abs();
    format!("{}{}.{:02}", if neg { "-" } else { "" }, c / 100, c % 100)
}

fn new_id(prefix: &str) -> String {
    format!("{}_{}", prefix, &uuid::Uuid::new_v4().simple().to_string()[..10])
}

fn re(pattern: &str) -> regex::Regex {
    regex::Regex::new(pattern).unwrap_or_else(|e| panic!("invalid regex {}: {}", pattern, e))
}

/// 全角转半角（数字 / 字母 / 标点），统一换行，方便正则匹配。
fn normalize_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        let c = match ch {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
            '\u{3000}' | '\u{00A0}' => ' ',
            '\r' => '\n',
            _ => ch,
        };
        out.push(c);
    }
    out
}

/// 把 20261205 / 2026-12-05 / 2026年12月05日 / 2026/12/5 / 带时间 等统一成 YYYY-MM-DD。
fn normalize_date(raw: &str) -> Option<String> {
    let s = normalize_text(raw);
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let patterns = [
        r"(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})",
        r"(\d{4})(\d{2})(\d{2})",
    ];
    for p in patterns {
        if let Some(c) = re(p).captures(s) {
            let y: i32 = c[1].parse().ok()?;
            let m: u32 = c[2].parse().ok()?;
            let d: u32 = c[3].parse().ok()?;
            if let Some(nd) = chrono::NaiveDate::from_ymd_opt(y, m, d) {
                return Some(nd.format("%Y-%m-%d").to_string());
            }
        }
    }
    None
}

/// 解析单个金额字符串（元）为整数分。支持 ¥/￥/元/千分位/负数。
fn parse_money_number(raw: &str) -> Option<i64> {
    let mut t = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_digit() || ch == '.' || ch == '-' || ch == ',' {
            t.push(ch);
        }
    }
    let t = t.replace(',', "");
    let t = t.trim();
    if t.is_empty() || t == "-" || t == "." {
        return None;
    }
    let (neg, body) = match t.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, t),
    };
    let mut parts = body.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_raw = parts.next().unwrap_or("");
    if int_part.is_empty() && frac_raw.is_empty() {
        return None;
    }
    let int_val: i64 = if int_part.is_empty() { 0 } else { int_part.parse().ok()? };
    let mut frac = String::new();
    for c in frac_raw.chars().take(2) {
        if c.is_ascii_digit() {
            frac.push(c);
        }
    }
    while frac.len() < 2 {
        frac.push('0');
    }
    let frac_val: i64 = frac.parse().ok()?;
    let mut cents = int_val.checked_mul(100)?.checked_add(frac_val)?;
    if frac_raw.as_bytes().get(2).map(|b| *b >= b'5').unwrap_or(false) {
        cents = cents.checked_add(1)?;
    }
    Some(if neg { -cents } else { cents })
}

fn first_money_in(text: &str) -> Option<i64> {
    let r = re(r"-?\d[\d,]*(?:\.\d+)?");
    r.find(text).and_then(|m| parse_money_number(m.as_str()))
}

fn all_money_tokens(text: &str) -> Vec<i64> {
    let r = re(r"-?\d[\d,]*(?:\.\d+)?");
    r.find_iter(text).filter_map(|m| parse_money_number(m.as_str())).collect()
}

/// 归一化键名：只保留字母数字与汉字，统一小写（用于 XML / JSON 别名匹配）。
fn norm_key(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

fn pick_str(map: &HashMap<String, String>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = map.get(&norm_key(k)) {
            let t = v.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn pick_money(map: &HashMap<String, String>, yuan_keys: &[&str], cents_keys: &[&str]) -> Option<i64> {
    for k in cents_keys {
        if let Some(v) = map.get(&norm_key(k)) {
            if let Ok(i) = v.trim().replace(',', "").parse::<i64>() {
                return Some(i);
            }
        }
    }
    for k in yuan_keys {
        if let Some(v) = map.get(&norm_key(k)) {
            if let Some(c) = parse_money_number(v) {
                return Some(c);
            }
        }
    }
    None
}

fn clean_invoice_no(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_uppercase()
}

fn clean_tax_no(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_uppercase()
}

fn format_rate_pct(v: f64) -> String {
    if (v - v.round()).abs() < 0.001 {
        return format!("{}%", v.round() as i64);
    }
    let s = format!("{:.2}", v);
    format!("{}%", s.trim_end_matches('0').trim_end_matches('.'))
}

fn normalize_rate(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Some(pct) = s.strip_suffix('%') {
        if let Ok(v) = pct.trim().parse::<f64>() {
            return format_rate_pct(v);
        }
        return s.to_string();
    }
    if let Ok(v) = s.parse::<f64>() {
        if v <= 1.0 {
            return format_rate_pct(v * 100.0);
        }
        return format_rate_pct(v);
    }
    s.to_string()
}

fn normalize_invoice_type_value(raw: &str) -> String {
    let s = normalize_text(raw);
    let compact: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    match compact.as_str() {
        "01" | "1" | "专票" | "专用发票" => "数电票（增值税专用发票）".into(),
        "02" | "2" | "普票" | "普通发票" => "数电票（普通发票）".into(),
        _ => match detect_invoice_type(&compact) {
            Some(t) => t,
            None => compact,
        },
    }
}

/// 从文本中识别发票类型；识别不到返回 None（由调用方决定默认值与 warning）。
fn detect_invoice_type(t: &str) -> Option<String> {
    let compact: String = t.chars().filter(|c| !c.is_whitespace()).collect();
    let table: &[(&str, &str)] = &[
        ("数电票(增值税专用发票)", "数电票（增值税专用发票）"),
        ("数电票(普通发票)", "数电票（普通发票）"),
        ("电子发票(增值税专用发票)", "电子发票（增值税专用发票）"),
        ("电子发票(普通发票)", "电子发票（普通发票）"),
        ("增值税专用发票", "增值税专用发票"),
        ("增值税普通发票", "增值税普通发票"),
        ("普通发票", "普通发票"),
        ("专用发票", "专用发票"),
    ];
    for (needle, out) in table {
        if compact.contains(needle) {
            return Some(out.to_string());
        }
    }
    if let Some(c) = re(r"(?:发\s*票\s*类\s*型|票\s*种|invoice\s*type)\s*[:：]?\s*([^\s,;；]{2,24})").captures(t) {
        let v = c[1].trim();
        if !v.is_empty() {
            return Some(normalize_invoice_type_value(v));
        }
    }
    None
}

/// 金额三件套：补齐 / 校验 / warning。返回 (不含税, 税额, 价税合计)。
fn settle_amounts(
    amount: Option<i64>,
    tax: Option<i64>,
    total: Option<i64>,
    warnings: &mut Vec<String>,
) -> Result<(i64, i64, i64)> {
    match (amount, tax, total) {
        (Some(a), Some(t), Some(tot)) => {
            if a + t != tot {
                warnings.push(format!(
                    "金额校验不一致：不含税金额 {} + 税额 {} ≠ 价税合计 {}，已按票面保留，请人工核对",
                    fmt_yuan(a), fmt_yuan(t), fmt_yuan(tot)
                ));
            }
            Ok((a, t, tot))
        }
        (Some(a), Some(t), None) => Ok((a, t, a + t)),
        (Some(a), None, Some(tot)) => {
            let t = tot - a;
            warnings.push(format!("未识别到税额，按价税合计减不含税金额推算税额 {}", fmt_yuan(t)));
            Ok((a, t, tot))
        }
        (None, Some(t), Some(tot)) => {
            let a = tot - t;
            warnings.push(format!("未识别到不含税金额，按价税合计减税额推算 {}", fmt_yuan(a)));
            Ok((a, t, tot))
        }
        (None, None, Some(tot)) => {
            warnings.push("未识别到不含税金额与税额，按价税合计作为不含税金额、税额 0 处理".into());
            Ok((tot, 0, tot))
        }
        (Some(a), None, None) => {
            warnings.push("未识别到税额，按 0 处理".into());
            Ok((a, 0, a))
        }
        (None, Some(_), None) => {
            bail!("发票解析失败：缺少不含税金额（HJJE/合计金额/amount_cents），仅有税额无法确定票面金额")
        }
        (None, None, None) => {
            bail!("发票解析失败：缺少金额（HJJE/合计金额/amount_cents 或 价税合计/JSHJ/total）")
        }
    }
}

// ───────────────────────────── XML 解析 ─────────────────────────────

const K_INVOICE_NO: &[&str] = &[
    "FPHM", "FPDM", "发票号码", "发票号", "invoice_no", "invoiceNo", "invoiceNumber",
    "invoice_number", "InvoiceNumber", "EInvoiceNumber", "BillNo", "BillNumber",
];
const K_INVOICE_DATE: &[&str] = &[
    "KPRQ", "开票日期", "开票时间", "invoice_date", "invoiceDate", "issueDate", "issue_date",
    "issueTime", "InvoiceDate", "BillingDate",
];
const K_INVOICE_TYPE: &[&str] = &[
    "invoice_type", "invoiceType", "发票类型", "发票种类", "票种", "fplx", "InvoiceType",
    "InvoiceTypeName",
];
const K_SELLER: &[&str] = &[
    "XSFMC", "XSFNSRMC", "销方名称", "销售方名称", "销售方", "销方", "seller", "seller_name",
    "sellerName", "SellerName", "SellerNameCn",
];
const K_SELLER_TAX: &[&str] = &[
    "XSFNSRSBH", "XSFSBH", "销方税号", "销售方税号", "销售方纳税人识别号", "seller_tax_no",
    "sellerTaxNo", "sellerTaxId", "seller_id_num", "SellerIdNum", "SellerTaxID", "SellerTaxNo",
];
const K_BUYER: &[&str] = &[
    "GMFMC", "GMFNSRMC", "购方名称", "购买方名称", "购买方", "购方", "buyer", "buyer_name",
    "buyerName", "BuyerName", "BuyerNameCn",
];
const K_BUYER_TAX: &[&str] = &[
    "GMFNSRSBH", "GMFSBH", "购方税号", "购买方税号", "购买方纳税人识别号", "buyer_tax_no",
    "buyerTaxNo", "buyerTaxId", "buyer_id_num", "BuyerIdNum", "BuyerTaxID", "BuyerTaxNo",
];
const K_AMOUNT: &[&str] = &[
    "HJJE", "合计金额", "金额合计", "不含税金额", "amount", "amount_without_tax", "AmountWithoutTax",
    "TotalAmWithoutTax", "TotalAmountWithoutTax", "amountWithoutTax", "TotalAmountExcludingTax",
    "JEHJ", "je", "金额（元）", "金额(元)", "合计金额（元）", "合计金额(元)", "不含税金额（元）", "不含税金额(元)",
];
const K_TAX: &[&str] = &[
    "HJSE", "合计税额", "税额合计", "tax", "tax_amount", "TaxAmount", "TotalTaxAm", "TotalTaxAmount",
    "TotalTax", "taxAmount", "se", "税额（元）", "税额(元)", "合计税额（元）", "合计税额(元)",
];
const K_TOTAL: &[&str] = &[
    "JSHJ", "价税合计", "价税合计小写", "价税合计（小写）", "total", "total_amount",
    "TotalTax-includedAmount", "TotalTaxIncludedAmount", "TotalAmountWithTax", "tax_included_amount",
    "AmountWithTax", "TaxIncludedAmount", "totalAmount", "价税合计（元）", "价税合计(元)",
];
const K_AMOUNT_CENTS: &[&str] = &["amount_cents", "amountCents"];
const K_TAX_CENTS: &[&str] = &["tax_cents", "taxCents"];
const K_TOTAL_CENTS: &[&str] = &["total_cents", "totalCents"];

const K_ITEM_NAME: &[&str] = &[
    "ItemName", "GoodsName", "Name", "XMMC", "项目名称", "货物或应税劳务名称",
    "货物或应税劳务、服务名称", "商品名称", "货物名称", "服务名称", "商品和服务名称", "item_name",
    "itemName", "name",
];
const K_ITEM_AMOUNT: &[&str] = &[
    "Amount", "JE", "XMJE", "金额", "AmountWithoutTax", "WithoutTaxAmount", "TotalAmount",
    "item_amount", "amount_without_tax", "amount",
];
const K_ITEM_TAX: &[&str] = &[
    "TaxAmount", "SE", "税额", "Tax", "tax_amount", "tax_cents", "tax",
];
const K_ITEM_RATE: &[&str] = &[
    "TaxRate", "SL", "税率", "征收率", "TaxRateValue", "tax_rate", "rate",
];

#[derive(Debug, Clone, Default)]
struct XmlNode {
    name: String,
    attrs: Vec<(String, String)>,
    text: String,
    children: Vec<XmlNode>,
}

fn xml_local_name(qname: &[u8]) -> String {
    let s = String::from_utf8_lossy(qname);
    let s = s.rsplit(':').next().unwrap_or(&s);
    s.to_string()
}

fn parse_xml_tree(text: &str) -> Result<XmlNode> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(text);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<XmlNode> = vec![XmlNode { name: "#root".into(), ..Default::default() }];
    let mut saw_element = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = xml_local_name(e.name().as_ref());
                let mut attrs = Vec::new();
                for a in e.attributes().with_checks(false) {
                    let a = match a {
                        Ok(a) => a,
                        Err(err) => bail!("XML 解析失败：属性解析错误（{}）", err),
                    };
                    let key = xml_local_name(a.key.as_ref());
                    let val = a
                        .unescape_value()
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| String::from_utf8_lossy(a.value.as_ref()).into_owned());
                    attrs.push((key, val));
                }
                stack.push(XmlNode { name, attrs, text: String::new(), children: Vec::new() });
                saw_element = true;
            }
            Ok(Event::Empty(e)) => {
                let name = xml_local_name(e.name().as_ref());
                let mut attrs = Vec::new();
                for a in e.attributes().with_checks(false) {
                    let a = match a {
                        Ok(a) => a,
                        Err(err) => bail!("XML 解析失败：属性解析错误（{}）", err),
                    };
                    let key = xml_local_name(a.key.as_ref());
                    let val = a
                        .unescape_value()
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| String::from_utf8_lossy(a.value.as_ref()).into_owned());
                    attrs.push((key, val));
                }
                stack.last_mut().unwrap().children.push(XmlNode {
                    name, attrs, text: String::new(), children: Vec::new(),
                });
                saw_element = true;
            }
            Ok(Event::Text(e)) => {
                let t = e
                    .unescape()
                    .map(|c| c.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(&e).into_owned());
                if let Some(cur) = stack.last_mut() {
                    cur.text.push_str(&t);
                }
            }
            Ok(Event::CData(e)) => {
                if let Some(cur) = stack.last_mut() {
                    cur.text.push_str(&String::from_utf8_lossy(&e));
                }
            }
            Ok(Event::End(_)) => {
                if stack.len() > 1 {
                    let node = stack.pop().unwrap();
                    stack.last_mut().unwrap().children.push(node);
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => bail!("XML 解析失败：{}", e),
        }
    }
    if !saw_element {
        bail!("XML 解析失败：文档中没有元素");
    }
    // 收尾：把未闭合的节点依次挂到父节点（quick-xml 对缺失闭合标签不报错）
    while stack.len() > 1 {
        let node = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(node);
    }
    let mut doc = stack.pop().unwrap();
    if doc.children.is_empty() {
        bail!("XML 解析失败：文档中没有根元素");
    }
    if doc.children.len() == 1 {
        return Ok(doc.children.pop().unwrap());
    }
    // 多个顶层元素：包一层虚拟根节点
    Ok(XmlNode { name: "#document".into(), children: doc.children, ..Default::default() })
}

fn xml_attr<'a>(node: &'a XmlNode, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        let kn = norm_key(k);
        for (ak, av) in &node.attrs {
            if norm_key(ak) == kn && !av.trim().is_empty() {
                return Some(av.trim());
            }
        }
    }
    None
}

fn xml_node_text(node: &XmlNode) -> String {
    if !node.text.trim().is_empty() {
        return node.text.trim().to_string();
    }
    let mut s = String::new();
    for c in &node.children {
        s.push_str(&xml_node_text(c));
    }
    s
}

fn is_item_node(node: &XmlNode) -> bool {
    if node.children.is_empty() {
        let nn = norm_key(&node.name);
        let itemish = nn.contains("item") || nn.contains("detail") || nn.contains("line")
            || nn.contains("goods") || nn.contains("明细") || nn.contains("货物") || nn.contains("商品");
        if !itemish {
            return false;
        }
        let has_name = node.attrs.iter().any(|(k, _)| K_ITEM_NAME.iter().any(|x| norm_key(x) == norm_key(k)));
        let has_amount = node.attrs.iter().any(|(k, _)| K_ITEM_AMOUNT.iter().any(|x| norm_key(x) == norm_key(k)));
        return has_name && has_amount;
    }
    let mut has_name = false;
    let mut has_amount = false;
    for c in &node.children {
        if !c.children.is_empty() {
            continue;
        }
        let k = norm_key(&c.name);
        if K_ITEM_NAME.iter().any(|x| norm_key(x) == k) {
            has_name = true;
        }
        if K_ITEM_AMOUNT.iter().any(|x| norm_key(x) == k) {
            has_amount = true;
        }
    }
    has_name && has_amount
}

fn add_attrs(node: &XmlNode, map: &mut HashMap<String, String>) {
    for (k, v) in &node.attrs {
        let kn = norm_key(k);
        let val = v.trim();
        if !kn.is_empty() && !val.is_empty() {
            map.entry(kn).or_insert_with(|| val.to_string());
        }
    }
    if let (Some(key), Some(value)) = (
        xml_attr(node, &["key", "name", "field", "fieldname", "code"]),
        xml_attr(node, &["value", "val"]),
    ) {
        let kn = norm_key(key);
        if !kn.is_empty() {
            map.entry(kn).or_insert_with(|| value.to_string());
        }
    }
}

fn flatten_special_container(node: &XmlNode, map: &mut HashMap<String, String>) {
    let nn = norm_key(&node.name);
    let is_buyer = matches!(nn.as_str(), "buyer" | "buyerinformation" | "buyerinfo" | "购买方" | "购买方信息");
    let is_seller = matches!(
        nn.as_str(),
        "seller" | "sellerinformation" | "sellerinfo" | "销售方" | "销售方信息" | "销方" | "销方信息"
    );
    if !is_buyer && !is_seller {
        return;
    }
    let prefix = if is_buyer { "buyer" } else { "seller" };
    for c in &node.children {
        let cn = norm_key(&c.name);
        let val = xml_node_text(c);
        let val = val.trim();
        if val.is_empty() {
            continue;
        }
        if matches!(cn.as_str(), "name" | "名称" | "buyername" | "sellername" | "buyer_name" | "seller_name") {
            map.entry(format!("{}_name", prefix)).or_insert_with(|| val.to_string());
        } else if matches!(
            cn.as_str(),
            "idnum" | "taxno" | "taxid" | "buyeridnum" | "selleridnum" | "纳税人识别号"
                | "统一社会信用代码" | "buyertaxno" | "sellertaxno" | "buyer_tax_no"
                | "seller_tax_no" | "buyertaxid" | "sellertaxid"
        ) {
            map.entry(format!("{}_tax_no", prefix)).or_insert_with(|| val.to_string());
        }
    }
}

fn flatten(node: &XmlNode, map: &mut HashMap<String, String>) {
    if is_item_node(node) {
        return;
    }
    add_attrs(node, map);
    let mut val = node.text.trim().to_string();
    if val.is_empty() && !node.children.is_empty() {
        // 容器节点：价税合计等常见 <XJ>小写金额</XJ> 子节点
        for c in &node.children {
            let cn = norm_key(&c.name);
            if cn == "xj" || cn == "小写" || cn == "小写金额" || cn == "jshjxj" {
                let t = xml_node_text(c);
                if !t.trim().is_empty() {
                    val = t.trim().to_string();
                    break;
                }
            }
        }
        flatten_special_container(node, map);
    }
    if !val.is_empty() && !node.name.starts_with('#') {
        map.entry(norm_key(&node.name)).or_insert(val);
    }
    if let Some(k) = xml_attr(node, &["key"]) {
        let kn = norm_key(k);
        let txt = node.text.trim();
        if !kn.is_empty() && !txt.is_empty() {
            map.entry(kn).or_insert_with(|| txt.to_string());
        }
    }
    for c in &node.children {
        flatten(c, map);
    }
}

fn item_from_map(m: &HashMap<String, String>) -> Option<Value> {
    let name = pick_str(m, K_ITEM_NAME)?;
    let amount = pick_str(m, K_ITEM_AMOUNT).and_then(|s| parse_money_number(&s))?;
    let mut obj = json!({"name": name, "amount_cents": amount});
    if let Some(r) = pick_str(m, K_ITEM_RATE) {
        let r = normalize_rate(&r);
        if !r.is_empty() {
            obj["tax_rate"] = json!(r);
        }
    }
    if let Some(t) = pick_str(m, K_ITEM_TAX).and_then(|s| parse_money_number(&s)) {
        obj["tax_cents"] = json!(t);
    }
    Some(obj)
}

fn collect_items(node: &XmlNode, out: &mut Vec<Value>) {
    if is_item_node(node) {
        let mut m: HashMap<String, String> = HashMap::new();
        add_attrs(node, &mut m);
        for c in &node.children {
            flatten(c, &mut m);
        }
        if let Some(item) = item_from_map(&m) {
            out.push(item);
        }
        return;
    }
    for c in &node.children {
        collect_items(c, out);
    }
}

fn parse_xml_invoice(text: &str) -> Result<ParsedInvoice> {
    let root = parse_xml_tree(text)?;
    let mut map: HashMap<String, String> = HashMap::new();
    flatten(&root, &mut map);
    let mut items: Vec<Value> = Vec::new();
    collect_items(&root, &mut items);

    let mut warnings: Vec<String> = Vec::new();

    let invoice_no = pick_str(&map, K_INVOICE_NO)
        .map(|s| clean_invoice_no(&s))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("发票解析失败：缺少发票号码（FPHM/发票号码/invoice_no）"))?;
    let invoice_date = pick_str(&map, K_INVOICE_DATE)
        .and_then(|s| normalize_date(&s))
        .ok_or_else(|| anyhow!("发票解析失败：缺少或无法识别开票日期（KPRQ/开票日期/invoice_date）"))?;
    let invoice_type = match pick_str(&map, K_INVOICE_TYPE) {
        Some(v) => normalize_invoice_type_value(&v),
        None => {
            warnings.push("未识别到发票类型，默认按数电票（普通发票）处理".into());
            "数电票（普通发票）".to_string()
        }
    };
    let seller = pick_str(&map, K_SELLER)
        .ok_or_else(|| anyhow!("发票解析失败：缺少销售方名称（XSFMC/XSFNSRMC/销售方名称/seller）"))?;
    let buyer = pick_str(&map, K_BUYER)
        .ok_or_else(|| anyhow!("发票解析失败：缺少购买方名称（GMFMC/GMFNSRMC/购买方名称/buyer）"))?;
    let seller_tax_no = pick_str(&map, K_SELLER_TAX).map(|s| clean_tax_no(&s)).filter(|s| !s.is_empty());
    let buyer_tax_no = pick_str(&map, K_BUYER_TAX).map(|s| clean_tax_no(&s)).filter(|s| !s.is_empty());

    let mut amount = pick_money(&map, K_AMOUNT, K_AMOUNT_CENTS);
    let mut tax = pick_money(&map, K_TAX, K_TAX_CENTS);
    let total = pick_money(&map, K_TOTAL, K_TOTAL_CENTS);

    if amount.is_none() && !items.is_empty() {
        let s: i64 = items.iter().filter_map(|i| i.get("amount_cents").and_then(|v| v.as_i64())).sum();
        if s != 0 {
            amount = Some(s);
            warnings.push("未找到合计金额，已按明细金额合计".into());
        }
    }
    if tax.is_none() && items.iter().any(|i| i.get("tax_cents").is_some()) {
        let s: i64 = items.iter().filter_map(|i| i.get("tax_cents").and_then(|v| v.as_i64())).sum();
        tax = Some(s);
    }
    let (amount_cents, tax_cents, total_cents) = settle_amounts(amount, tax, total, &mut warnings)?;

    Ok(ParsedInvoice {
        invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no,
        amount_cents, tax_cents, total_cents, items, source_format: "xml".into(), warnings,
    })
}

// ───────────────────────────── 文本 / OCR 解析 ─────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PartyRole {
    Buyer,
    Seller,
    Generic,
}

#[derive(Clone, Debug)]
struct PartyHit {
    start: usize,
    end: usize,
    role: PartyRole,
    value: String,
}

fn collect_party_hits(t: &str, patterns: &[(&str, PartyRole)]) -> Vec<PartyHit> {
    let mut hits: Vec<PartyHit> = Vec::new();
    for (pat, role) in patterns {
        for c in re(pat).captures_iter(t) {
            let Some(m) = c.get(0) else { continue };
            let Some(v) = c.get(1) else { continue };
            let value = v.as_str().trim().to_string();
            if value.is_empty() {
                continue;
            }
            hits.push(PartyHit { start: m.start(), end: m.end(), role: *role, value });
        }
    }
    hits.sort_by(|a, b| a.start.cmp(&b.start).then(a.end.cmp(&b.end)));
    hits
}

fn assign_party_names(t: &str) -> (Option<String>, Option<String>) {
    let name_pats: &[(&str, PartyRole)] = &[
        (r"(?:购\s*买\s*方|购\s*方)\s*(?:信\s*息)?\s*名\s*称\s*[:：]?\s*([^\s:：]+)", PartyRole::Buyer),
        (r"(?:销\s*售\s*方|销\s*方)\s*(?:信\s*息)?\s*名\s*称\s*[:：]?\s*([^\s:：]+)", PartyRole::Seller),
        (r"名\s*称\s*[:：]\s*([^\s:：]+)", PartyRole::Generic),
    ];
    let mut hits = collect_party_hits(t, name_pats);
    let explicit: Vec<(usize, usize)> = hits
        .iter()
        .filter(|h| h.role != PartyRole::Generic)
        .map(|h| (h.start, h.end))
        .collect();
    hits.retain(|h| {
        if h.role != PartyRole::Generic {
            return true;
        }
        if explicit.iter().any(|(s, e)| h.start >= *s && h.start < *e) {
            return false;
        }
        let mut from = h.start.saturating_sub(8);
        while from < h.start && !t.is_char_boundary(from) {
            from += 1;
        }
        let prefix = &t[from..h.start];
        !["项目", "货物", "劳务", "服务", "商品", "应税"].iter().any(|w| prefix.contains(w))
    });

    let mut buyer = hits.iter().find(|h| h.role == PartyRole::Buyer).map(|h| h.value.clone());
    let mut seller = hits.iter().find(|h| h.role == PartyRole::Seller).map(|h| h.value.clone());
    let generic: Vec<&PartyHit> = hits.iter().filter(|h| h.role == PartyRole::Generic).collect();
    let mut idx = 0usize;
    if buyer.is_none() {
        while idx < generic.len() {
            let v = &generic[idx].value;
            idx += 1;
            if Some(v) != seller.as_ref() {
                buyer = Some(v.clone());
                break;
            }
        }
    }
    if seller.is_none() {
        while idx < generic.len() {
            let v = &generic[idx].value;
            idx += 1;
            if Some(v) != buyer.as_ref() {
                seller = Some(v.clone());
                break;
            }
        }
    }
    (buyer, seller)
}

fn extract_invoice_no_text(t: &str) -> Option<String> {
    let label = re(
        r"(?i)(?:发\s*票\s*号\s*码|发\s*票\s*号|invoice\s*(?:no\.?|number|#))\s*[:：#]?\s*([0-9A-Za-z]{8,24})",
    );
    if let Some(c) = label.captures(t) {
        let s = clean_invoice_no(&c[1]);
        if !s.is_empty() {
            return Some(s);
        }
    }
    let r20 = re(r"(?:^|[^0-9])([0-9]{20})(?:[^0-9]|$)");
    r20.captures(t).map(|c| c[1].to_string())
}

fn extract_invoice_date_text(t: &str) -> Option<String> {
    let label = re(r"(?i)(?:开\s*票\s*日\s*期|开\s*票\s*时\s*间|invoice\s*date|issue\s*date|\bdate\b)\s*[:：]?\s*");
    for m in label.find_iter(t) {
        let tail: String = t[m.end()..].chars().take(40).collect();
        if let Some(d) = normalize_date(&tail) {
            return Some(d);
        }
    }
    let d_re = re(r"(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}");
    for m in d_re.find_iter(t) {
        if let Some(d) = normalize_date(m.as_str()) {
            return Some(d);
        }
    }
    let d8 = re(r"(?:19|20)\d{6}");
    for m in d8.find_iter(t) {
        if let Some(d) = normalize_date(m.as_str()) {
            return Some(d);
        }
    }
    None
}

fn extract_tax_ids_text(t: &str) -> Vec<String> {
    let label = re(
        r"(?:统\s*一\s*社\s*会\s*信\s*用\s*代\s*码\s*/?\s*纳\s*税\s*人\s*识\s*别\s*号|纳\s*税\s*人\s*识\s*别\s*号|统\s*一\s*社\s*会\s*信\s*用\s*代\s*码|税\s*号)\s*[:：]?\s*",
    );
    let id_re = re(r"[0-9A-Za-z]{15,20}");
    let mut out: Vec<String> = Vec::new();
    for m in label.find_iter(t) {
        let tail = &t[m.end()..];
        let mut lines = tail.split('\n');
        let line = lines.next().unwrap_or("");
        let mut ids: Vec<String> = id_re
            .find_iter(line)
            .map(|x| x.as_str().to_uppercase())
            .filter(|v| !(v.len() == 20 && v.chars().all(|c| c.is_ascii_digit())))
            .collect();
        if ids.is_empty() {
            if let Some(next) = lines.next() {
                ids = id_re
                    .find_iter(next)
                    .map(|x| x.as_str().to_uppercase())
                    .filter(|v| !(v.len() == 20 && v.chars().all(|c| c.is_ascii_digit())))
                    .collect();
            }
        } else if ids.len() == 1 {
            // 两列排版可能把第二个税号折到下一行（下一行只有税号本身）
            if let Some(next) = lines.next() {
                let nt = next.trim();
                if let Some(x) = id_re.find(nt) {
                    if x.start() == 0 && x.end() == nt.len() {
                        let v = nt.to_uppercase();
                        if !(v.len() == 20 && v.chars().all(|c| c.is_ascii_digit())) && !ids.contains(&v) {
                            ids.push(v);
                        }
                    }
                }
            }
        }
        for v in ids {
            if !out.contains(&v) {
                out.push(v);
            }
        }
    }
    out
}

fn money_after_label(t: &str, pat: &str) -> Option<i64> {
    let r = re(pat);
    for m in r.find_iter(t) {
        let tail = &t[m.end()..];
        let mut lines = tail.split('\n');
        let line = lines.next().unwrap_or("");
        if let Some(v) = first_money_in(line) {
            return Some(v);
        }
        if let Some(next) = lines.next() {
            if let Some(v) = first_money_in(next) {
                return Some(v);
            }
        }
    }
    None
}

fn extract_amounts_text(t: &str) -> (Option<i64>, Option<i64>, Option<i64>) {
    let mut amount = money_after_label(t, r"(?:合\s*计\s*金\s*额|金\s*额\s*合\s*计|不\s*含\s*税\s*金\s*额)");
    let mut tax = money_after_label(t, r"(?:合\s*计\s*税\s*额|税\s*额\s*合\s*计)");
    let total = money_after_label(t, r"价\s*税\s*合\s*计");

    if amount.is_none() || tax.is_none() {
        for m in re(r"合\s*计").find_iter(t) {
            let after = &t[m.end()..];
            let trimmed = after.trim_start();
            if trimmed.starts_with('金') || trimmed.starts_with('税') {
                continue;
            }
            let line = trimmed.split('\n').next().unwrap_or("");
            let nums = all_money_tokens(line);
            if nums.len() >= 2 {
                if amount.is_none() {
                    amount = Some(nums[0]);
                }
                if tax.is_none() {
                    tax = Some(nums[1]);
                }
                break;
            }
        }
    }
    (amount, tax, total)
}

fn extract_text_items(t: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let star_re = re(r"\*[^*\n]+\*[^\s]*");
    let rate_re = re(r"(\d+(?:\.\d+)?)\s*%");
    let num_re = re(r"-?\d[\d,]*(?:\.\d+)?");
    for line in t.lines() {
        let Some(m) = star_re.find(line) else { continue };
        let name = m.as_str().trim().to_string();
        let rest = &line[m.end()..];
        let rate_cap = rate_re.captures(rest);
        let rate = rate_cap.as_ref().map(|c| normalize_rate(&format!("{}%", &c[1])));
        let amount;
        let tax;
        if let Some(c) = rate_cap.as_ref() {
            let whole = c.get(0).unwrap();
            let before = &rest[..whole.start()];
            let after = &rest[whole.end()..];
            let nums_before: Vec<i64> = num_re.find_iter(before).filter_map(|m| parse_money_number(m.as_str())).collect();
            amount = nums_before.last().copied();
            let nums_after: Vec<i64> = num_re.find_iter(after).filter_map(|m| parse_money_number(m.as_str())).collect();
            tax = nums_after.first().copied();
        } else {
            let nums: Vec<i64> = num_re.find_iter(rest).filter_map(|m| parse_money_number(m.as_str())).collect();
            amount = nums.last().copied();
            tax = None;
        }
        if let Some(a) = amount {
            let mut obj = json!({"name": name, "amount_cents": a});
            if let Some(r) = rate {
                obj["tax_rate"] = json!(r);
            }
            if let Some(tc) = tax {
                obj["tax_cents"] = json!(tc);
            }
            out.push(obj);
        }
    }
    out
}

/// PDF 提取文本 / OCR 文本解析（尽力解析，关键字段缺失时报错而不编造）。
pub fn parse_invoice_text(text: &str) -> Result<ParsedInvoice> {
    let t = normalize_text(text);
    if t.trim().is_empty() {
        bail!("发票文本为空，无法解析");
    }
    let mut warnings: Vec<String> = Vec::new();

    let invoice_no = extract_invoice_no_text(&t)
        .ok_or_else(|| anyhow!("发票解析失败：缺少发票号码（未找到「发票号码：」或 20 位发票号码）"))?;
    let invoice_date = extract_invoice_date_text(&t)
        .ok_or_else(|| anyhow!("发票解析失败：缺少或无法识别开票日期（未找到「开票日期」或 YYYY-MM-DD 日期）"))?;
    let invoice_type = detect_invoice_type(&t).unwrap_or_else(|| {
        warnings.push("未识别到发票类型，默认按数电票（普通发票）处理".into());
        "数电票（普通发票）".to_string()
    });
    let (buyer, seller) = assign_party_names(&t);
    let buyer = buyer.ok_or_else(|| anyhow!("发票解析失败：未识别到购买方名称"))?;
    let seller = seller.ok_or_else(|| anyhow!("发票解析失败：未识别到销售方名称"))?;
    let tax_ids = extract_tax_ids_text(&t);
    let buyer_tax_no = tax_ids.first().cloned();
    let seller_tax_no = tax_ids.get(1).cloned();
    let (amount, tax, total) = extract_amounts_text(&t);
    let (amount_cents, tax_cents, total_cents) = settle_amounts(amount, tax, total, &mut warnings)?;
    let items = extract_text_items(&t);

    Ok(ParsedInvoice {
        invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no,
        amount_cents, tax_cents, total_cents, items, source_format: "pdf".into(), warnings,
    })
}

// ───────────────────────────── JSON 解析 ─────────────────────────────

fn json_obj_get<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        let nk = norm_key(k);
        for (ok, ov) in obj {
            if norm_key(ok) == nk {
                return Some(ov);
            }
        }
    }
    None
}

fn json_scalar_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn collect_json_scalars(v: &Value, map: &mut HashMap<String, Value>) {
    if let Value::Object(obj) = v {
        for (k, val) in obj {
            match val {
                Value::Object(_) => collect_json_scalars(val, map),
                Value::Array(_) => {}
                _ => {
                    map.entry(norm_key(k)).or_insert_with(|| val.clone());
                }
            }
        }
    }
}

fn json_get_str(map: &HashMap<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = map.get(&norm_key(k)) {
            if let Some(s) = json_scalar_to_string(v) {
                let t = s.trim().to_string();
                if !t.is_empty() {
                    return Some(t);
                }
            }
        }
    }
    None
}

fn json_no_string(map: &HashMap<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = map.get(&norm_key(k)) {
            let s = match v {
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        i.to_string()
                    } else if let Some(u) = n.as_u64() {
                        u.to_string()
                    } else if let Some(f) = n.as_f64() {
                        format!("{:.0}", f)
                    } else {
                        n.to_string()
                    }
                }
                Value::String(s) => s.clone(),
                _ => continue,
            };
            let t = s.trim().to_string();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    None
}

fn json_value_to_cents(v: &Value, cents: bool) -> Option<i64> {
    match v {
        Value::Number(n) => {
            if cents {
                if let Some(i) = n.as_i64() {
                    return Some(i);
                }
                Some((n.as_f64()? * 100.0).round() as i64)
            } else {
                Some((n.as_f64()? * 100.0).round() as i64)
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if cents {
                if let Ok(i) = t.parse::<i64>() {
                    return Some(i);
                }
                if let Ok(f) = t.parse::<f64>() {
                    return Some((f * 100.0).round() as i64);
                }
                parse_money_number(t)
            } else {
                parse_money_number(t)
            }
        }
        _ => None,
    }
}

fn json_money(map: &HashMap<String, Value>, cents_keys: &[&str], yuan_keys: &[&str]) -> Option<i64> {
    for k in cents_keys {
        if let Some(v) = map.get(&norm_key(k)) {
            if let Some(c) = json_value_to_cents(v, true) {
                return Some(c);
            }
        }
    }
    for k in yuan_keys {
        if let Some(v) = map.get(&norm_key(k)) {
            if let Some(c) = json_value_to_cents(v, false) {
                return Some(c);
            }
        }
    }
    None
}

fn json_party_object(obj: &Value, keys: &[&str]) -> Option<(Option<String>, Option<String>)> {
    let o = obj.as_object()?;
    let v = json_obj_get(o, keys)?;
    let p = v.as_object()?;
    let name = json_obj_get(p, &["name", "名称", "company", "company_name"])
        .and_then(|x| json_scalar_to_string(x))
        .filter(|s| !s.trim().is_empty());
    let tax = json_obj_get(p, &["tax_no", "taxNo", "tax_id", "taxId", "纳税人识别号", "统一社会信用代码", "id_num"])
        .and_then(|x| json_scalar_to_string(x))
        .map(|s| clean_tax_no(&s))
        .filter(|s| !s.is_empty());
    if name.is_none() && tax.is_none() {
        None
    } else {
        Some((name, tax))
    }
}

fn json_find_array<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Vec<Value>> {
    if let Value::Object(o) = v {
        if let Some(Value::Array(a)) = json_obj_get(o, keys) {
            return Some(a);
        }
        for (_, child) in o {
            if let Some(a) = json_find_array(child, keys) {
                return Some(a);
            }
        }
    }
    None
}

fn parse_json_invoice(text: &str) -> Result<ParsedInvoice> {
    let root: Value = serde_json::from_str(text).map_err(|e| anyhow!("JSON 解析失败：{}", e))?;
    let obj = match &root {
        Value::Object(_) => root.clone(),
        Value::Array(a) if !a.is_empty() => a[0].clone(),
        _ => bail!("JSON 解析失败：顶层应为发票对象"),
    };
    let mut scalars: HashMap<String, Value> = HashMap::new();
    collect_json_scalars(&obj, &mut scalars);
    let mut warnings: Vec<String> = Vec::new();

    let invoice_no = json_no_string(&scalars, K_INVOICE_NO)
        .map(|s| clean_invoice_no(&s))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("发票解析失败：缺少发票号码（invoice_no/发票号码）"))?;
    let invoice_date = json_get_str(&scalars, K_INVOICE_DATE)
        .and_then(|s| normalize_date(&s))
        .ok_or_else(|| anyhow!("发票解析失败：缺少或无法识别开票日期（invoice_date/开票日期）"))?;
    let invoice_type = match json_get_str(&scalars, K_INVOICE_TYPE) {
        Some(v) => normalize_invoice_type_value(&v),
        None => {
            warnings.push("未识别到发票类型，默认按数电票（普通发票）处理".into());
            "数电票（普通发票）".to_string()
        }
    };
    let mut seller = json_get_str(&scalars, K_SELLER);
    let mut seller_tax_no = json_get_str(&scalars, K_SELLER_TAX).map(|s| clean_tax_no(&s)).filter(|s| !s.is_empty());
    let mut buyer = json_get_str(&scalars, K_BUYER);
    let mut buyer_tax_no = json_get_str(&scalars, K_BUYER_TAX).map(|s| clean_tax_no(&s)).filter(|s| !s.is_empty());
    if seller.is_none() || seller_tax_no.is_none() {
        if let Some((n, t)) = json_party_object(&obj, &["seller", "销售方", "销方", "seller_info", "sellerInfo"]) {
            if seller.is_none() {
                seller = n;
            }
            if seller_tax_no.is_none() {
                seller_tax_no = t;
            }
        }
    }
    if buyer.is_none() || buyer_tax_no.is_none() {
        if let Some((n, t)) = json_party_object(&obj, &["buyer", "购买方", "购方", "buyer_info", "buyerInfo"]) {
            if buyer.is_none() {
                buyer = n;
            }
            if buyer_tax_no.is_none() {
                buyer_tax_no = t;
            }
        }
    }
    let seller = seller.ok_or_else(|| anyhow!("发票解析失败：缺少销售方名称（seller/销售方名称）"))?;
    let buyer = buyer.ok_or_else(|| anyhow!("发票解析失败：缺少购买方名称（buyer/购买方名称）"))?;

    let mut items: Vec<Value> = Vec::new();
    if let Some(arr) = json_find_array(&obj, &["items", "明细", "item_list", "itemList", "invoice_items", "invoiceItems", "goods"]) {
        {
            for it in arr {
                let Some(io) = it.as_object() else { continue };
                let name = json_obj_get(io, &["name", "名称", "item_name", "itemName", "goods_name", "goodsName", "项目名称", "商品名称", "货物名称", "服务名称"])
                    .and_then(|v| json_scalar_to_string(v))
                    .unwrap_or_default();
                let name = name.trim().to_string();
                if name.is_empty() {
                    continue;
                }
                let amount = json_obj_get(io, &["amount_cents", "amountCents"])
                    .and_then(|v| json_value_to_cents(v, true))
                    .or_else(|| {
                        json_obj_get(io, &["amount", "amount_yuan", "金额", "je", "金额（元）"])
                            .and_then(|v| json_value_to_cents(v, false))
                    });
                let Some(amount) = amount else { continue };
                let mut item = json!({"name": name, "amount_cents": amount});
                let tax = json_obj_get(io, &["tax_cents", "taxCents"])
                    .and_then(|v| json_value_to_cents(v, true))
                    .or_else(|| {
                        json_obj_get(io, &["tax", "tax_amount", "税额", "se"])
                            .and_then(|v| json_value_to_cents(v, false))
                    });
                if let Some(t) = tax {
                    item["tax_cents"] = json!(t);
                }
                if let Some(r) = json_obj_get(io, &["tax_rate", "taxRate", "rate", "税率", "征收率"])
                    .and_then(|v| json_scalar_to_string(v))
                {
                    item["tax_rate"] = json!(normalize_rate(&r));
                }
                items.push(item);
            }
        }
    }

    let mut amount = json_money(&scalars, K_AMOUNT_CENTS, K_AMOUNT);
    let mut tax = json_money(&scalars, K_TAX_CENTS, K_TAX);
    let total = json_money(&scalars, K_TOTAL_CENTS, K_TOTAL);
    if amount.is_none() && !items.is_empty() {
        let s: i64 = items.iter().filter_map(|i| i.get("amount_cents").and_then(|v| v.as_i64())).sum();
        if s != 0 {
            amount = Some(s);
            warnings.push("未找到合计金额，已按明细金额合计".into());
        }
    }
    if tax.is_none() && items.iter().any(|i| i.get("tax_cents").is_some()) {
        let s: i64 = items.iter().filter_map(|i| i.get("tax_cents").and_then(|v| v.as_i64())).sum();
        tax = Some(s);
    }
    let (amount_cents, tax_cents, total_cents) = settle_amounts(amount, tax, total, &mut warnings)?;

    Ok(ParsedInvoice {
        invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no,
        amount_cents, tax_cents, total_cents, items, source_format: "json".into(), warnings,
    })
}

// ───────────────────────────── OFD 解析 ─────────────────────────────

fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (s, _, _) = encoding_rs::UTF_16LE.decode(bytes);
        return s.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (s, _, _) = encoding_rs::UTF_16BE.decode(bytes);
        return s.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let (s, _, _) = encoding_rs::GB18030.decode(bytes);
    s.into_owned()
}

fn strip_tags(text: &str) -> String {
    let r = re(r"(?s)<[^>]*>");
    let s = r.replace_all(text, " ");
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn try_decode_base64_xml(s: &str) -> Option<String> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.len() < 20 {
        return None;
    }
    if !cleaned.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '=' || c == '-' || c == '_') {
        return None;
    }
    let engines: [base64::engine::GeneralPurpose; 4] = [
        base64::engine::general_purpose::STANDARD,
        base64::engine::general_purpose::STANDARD_NO_PAD,
        base64::engine::general_purpose::URL_SAFE,
        base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ];
    for eng in engines.iter() {
        if let Ok(bytes) = eng.decode(cleaned.as_bytes()) {
            let text = decode_text(&bytes);
            if text.trim_start().starts_with('<') {
                return Some(text);
            }
        }
    }
    None
}

fn extract_base64_candidates(text: &str) -> Vec<String> {
    let r = re(r"[A-Za-z0-9+/]{120,}={0,2}");
    r.find_iter(text).take(20).map(|m| m.as_str().to_string()).collect()
}

fn parse_ofd_full(bytes: &[u8]) -> Result<(ParsedInvoice, String)> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| anyhow!("OFD 解析失败：不是有效的 OFD/ZIP 文件（{}）", e))?;
    let mut all_texts: Vec<String> = Vec::new();
    let mut first_xml_err: Option<String> = None;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| anyhow!("OFD 解析失败：读取压缩包条目失败（{}）", e))?;
        if entry.is_dir() {
            continue;
        }
        if entry.size() > 32 * 1024 * 1024 {
            continue;
        }
        let name = entry.name().to_lowercase();
        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_err() {
            continue;
        }
        let text = decode_text(&buf);
        let looks_xml = name.ends_with(".xml") || text.trim_start().starts_with('<');
        if looks_xml {
            match parse_xml_invoice(&text) {
                Ok(mut inv) => {
                    inv.source_format = "ofd".into();
                    return Ok((inv, text));
                }
                Err(e) => {
                    if first_xml_err.is_none() {
                        first_xml_err = Some(e.to_string());
                    }
                }
            }
        }
        // 整个条目是 base64 包着的 XML
        if let Some(decoded) = try_decode_base64_xml(&text) {
            if let Ok(mut inv) = parse_xml_invoice(&decoded) {
                inv.source_format = "ofd".into();
                return Ok((inv, decoded));
            }
        }
        // XML 内部文本里夹带 base64
        for cand in extract_base64_candidates(&text) {
            if let Some(decoded) = try_decode_base64_xml(&cand) {
                if let Ok(mut inv) = parse_xml_invoice(&decoded) {
                    inv.source_format = "ofd".into();
                    return Ok((inv, decoded));
                }
            }
        }
        if looks_xml || name.ends_with(".txt") || name.ends_with(".json") || text.contains('<') {
            all_texts.push(text);
        }
    }

    // 退回：对全部文本走文本解析
    let combined = all_texts.join("\n");
    let stripped = strip_tags(&combined);
    for candidate in [stripped.as_str(), combined.as_str()] {
        if candidate.trim().is_empty() {
            continue;
        }
        if let Ok(mut inv) = parse_invoice_text(candidate) {
            inv.source_format = "ofd".into();
            return Ok((inv, candidate.to_string()));
        }
    }
    let detail = first_xml_err.map(|e| format!("（{}）", e)).unwrap_or_default();
    bail!("OFD 解析失败：未在压缩包中找到可识别的发票 XML 或文本{}", detail)
}

// ───────────────────────────── PDF 解析 ─────────────────────────────

const PDF_PY: &str = r#"
import sys, io
data = sys.stdin.buffer.read()
text = None
errs = []
try:
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data))
    text = "\n".join((page.extract_text() or "") for page in reader.pages)
except Exception as e:
    errs.append("pypdf: %s" % e)
if text is None or not text.strip():
    try:
        import pdfplumber
        with pdfplumber.open(io.BytesIO(data)) as pdf:
            t2 = "\n".join((page.extract_text() or "") for page in pdf.pages)
        if t2.strip():
            text = t2
    except Exception as e:
        errs.append("pdfplumber: %s" % e)
if text is None:
    sys.stderr.write("pdf_extract_failed: " + " | ".join(errs))
    sys.exit(2)
sys.stdout.write(text)
"#;

fn python_bin() -> String {
    std::env::var("AI_LEDGER_PYTHON")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "python3".into())
}

fn extract_pdf_text(bytes: &[u8]) -> Result<String> {
    let py = python_bin();
    let mut child = Command::new(&py)
        .arg("-c")
        .arg(PDF_PY)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            anyhow!(
                "PDF 文本提取不可用：无法启动 {}（{}）。请确认已安装 python3 及 pypdf/pdfplumber。",
                py, e
            )
        })?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("PDF 文本提取失败：无法写入 python3 标准输入"))?;
    let input = bytes.to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
        let _ = stdin.flush();
    });
    let output = child
        .wait_with_output()
        .map_err(|e| anyhow!("PDF 文本提取失败：等待 python3 失败（{}）", e))?;
    let _ = writer.join();
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let err = err.trim();
        let brief: String = err.chars().rev().take(500).collect::<String>().chars().rev().collect();
        bail!(
            "PDF 文本提取失败（python3 退出码 {:?}）：{}。请确认 pypdf/pdfplumber 可用且文件是有效 PDF。",
            output.status.code(), brief
        );
    }
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    if text.trim().is_empty() {
        bail!("PDF 解析失败：未能从 PDF 中提取到文本（可能是扫描件/图片型 PDF，请改用 OCR 文本通过 parse_invoice_text 导入）");
    }
    Ok(text)
}

// ───────────────────────────── 入口分派 ─────────────────────────────

fn skip_ws_bom(bytes: &[u8]) -> &[u8] {
    let mut i = 0usize;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        i = 3;
    }
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    &bytes[i..]
}

fn parse_invoice_bytes_full(filename: &str, mime: &str, bytes: &[u8]) -> Result<(ParsedInvoice, String)> {
    if bytes.is_empty() {
        bail!("发票文件为空：{}", filename);
    }
    let ext = filename.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    let mime_l = mime.to_lowercase();
    let head = skip_ws_bom(bytes);

    if head.starts_with(b"%PDF") {
        let text = extract_pdf_text(bytes)?;
        let mut inv = parse_invoice_text(&text).context("PDF 文本中未识别到完整发票信息")?;
        inv.source_format = "pdf".into();
        return Ok((inv, text));
    }
    if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") || ext == "ofd" || mime_l.contains("ofd") {
        return parse_ofd_full(bytes);
    }
    if head.starts_with(b"<") || ext == "xml" {
        let text = decode_text(bytes);
        let inv = parse_xml_invoice(&text)?;
        return Ok((inv, text));
    }
    if head.starts_with(b"{") || head.starts_with(b"[") || ext == "json" {
        let text = decode_text(bytes);
        let inv = parse_json_invoice(&text)?;
        return Ok((inv, text));
    }
    // 扩展名 / mime 兜底
    if ext == "pdf" || mime_l.contains("pdf") {
        let text = extract_pdf_text(bytes)?;
        let mut inv = parse_invoice_text(&text).context("PDF 文本中未识别到完整发票信息")?;
        inv.source_format = "pdf".into();
        return Ok((inv, text));
    }
    // 其余按纯文本（OCR 文本等）尽力解析
    let text = decode_text(bytes);
    if text.trim().is_empty() {
        bail!("无法识别的发票格式：{}（mime {}）", filename, mime);
    }
    let inv = parse_invoice_text(&text)
        .with_context(|| format!("无法识别的发票格式：{}（既不是 XML/OFD/PDF/JSON，也无法按文本解析）", filename))?;
    Ok((inv, text))
}

/// 按文件内容 / 扩展名分派解析：OFD(zip) / PDF / XML / JSON。
pub fn parse_invoice_bytes(filename: &str, mime: &str, bytes: &[u8]) -> Result<ParsedInvoice> {
    Ok(parse_invoice_bytes_full(filename, mime, bytes)?.0)
}

// ───────────────────────────── 数据库：归档 / 查询 ─────────────────────────────

const INV_COLS: &str = "id, invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no, amount_cents, tax_cents, total_cents, verify_status, status, voucher_id, proposal_id, duplicate_of, doc_id, raw_json, created_at";
const DOC_COLS: &str = "id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json";

fn row_to_invoice(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let raw_json: String = r.get(17)?;
    let raw: Value = serde_json::from_str(&raw_json).unwrap_or_else(|_| json!({}));
    let items = raw.get("items").cloned().unwrap_or_else(|| json!([]));
    let warnings = raw.get("warnings").cloned().unwrap_or_else(|| json!([]));
    let source_format = raw.get("source_format").cloned().unwrap_or_else(|| json!(""));
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "invoice_no": r.get::<_, String>(1)?,
        "invoice_type": r.get::<_, String>(2)?,
        "invoice_date": r.get::<_, String>(3)?,
        "seller": r.get::<_, String>(4)?,
        "seller_tax_no": r.get::<_, Option<String>>(5)?,
        "buyer": r.get::<_, String>(6)?,
        "buyer_tax_no": r.get::<_, Option<String>>(7)?,
        "amount_cents": r.get::<_, i64>(8)?,
        "tax_cents": r.get::<_, i64>(9)?,
        "total_cents": r.get::<_, i64>(10)?,
        "verify_status": r.get::<_, String>(11)?,
        "status": r.get::<_, String>(12)?,
        "voucher_id": r.get::<_, Option<String>>(13)?,
        "proposal_id": r.get::<_, Option<String>>(14)?,
        "duplicate_of": r.get::<_, Option<String>>(15)?,
        "doc_id": r.get::<_, Option<String>>(16)?,
        "items": items,
        "warnings": warnings,
        "source_format": source_format,
        "raw_json": raw,
        "created_at": r.get::<_, String>(18)?,
    }))
}

fn row_to_document(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let meta: String = r.get(8)?;
    let meta_v: Value = serde_json::from_str(&meta).unwrap_or_else(|_| json!({}));
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "sha256": r.get::<_, String>(1)?,
        "filename": r.get::<_, String>(2)?,
        "mime": r.get::<_, String>(3)?,
        "kind": r.get::<_, String>(4)?,
        "size_bytes": r.get::<_, i64>(5)?,
        "uploaded_at": r.get::<_, String>(6)?,
        "source": r.get::<_, String>(7)?,
        "meta": meta_v,
    }))
}

fn find_invoice(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM invoices WHERE id = ?1", INV_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![id], row_to_invoice)?;
    Ok(rows.next().transpose()?)
}

fn find_invoice_by_no(conn: &Connection, invoice_no: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM invoices WHERE invoice_no = ?1", INV_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![invoice_no], row_to_invoice)?;
    Ok(rows.next().transpose()?)
}

fn find_invoice_by_doc(conn: &Connection, doc_id: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM invoices WHERE doc_id = ?1 ORDER BY created_at ASC LIMIT 1", INV_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![doc_id], row_to_invoice)?;
    Ok(rows.next().transpose()?)
}

fn find_document_by_sha(conn: &Connection, sha: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM documents WHERE sha256 = ?1", DOC_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![sha], row_to_document)?;
    Ok(rows.next().transpose()?)
}

fn find_document_by_id(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let sql = format!("SELECT {} FROM documents WHERE id = ?1", DOC_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![id], row_to_document)?;
    Ok(rows.next().transpose()?)
}

const EXCERPT_LIMIT: usize = 20000;

/// 发票入库：sha256 去重（同文件）、发票号去重（同发票号不同文件仅归档文档并返回已有发票）。
pub fn ingest_invoice(
    conn: &mut Connection,
    filename: &str,
    mime: &str,
    bytes: &[u8],
    source: &str,
) -> Result<Value> {
    let sha = sha256_hex(bytes);

    // 1) 同一文件（sha256 相同）：不重复插入
    if let Some(doc) = find_document_by_sha(conn, &sha)? {
        let doc_id = doc["id"].as_str().unwrap_or("").to_string();
        let mut invoice = find_invoice_by_doc(conn, &doc_id)?;
        if invoice.is_none() {
            // 重复发票号归档的文档：通过 meta.duplicate_of 找回原发票
            if let Some(of_id) = doc["meta"]["duplicate_of"].as_str() {
                invoice = find_invoice(conn, of_id)?;
            }
        }
        return Ok(json!({
            "document": doc, "invoice": invoice, "duplicate": true, "duplicate_reason": "same_file",
        }));
    }

    let (parsed, raw_text) = parse_invoice_bytes_full(filename, mime, bytes)?;
    let ts = db::now();
    let excerpt: String = raw_text.chars().take(EXCERPT_LIMIT).collect();

    // 2) 同一发票号：不插入发票，归档文档并标注 duplicate
    if let Some(existing) = find_invoice_by_no(conn, &parsed.invoice_no)? {
        let existing_id = existing["id"].as_str().unwrap_or("").to_string();
        let doc_id = new_id("doc");
        let meta = json!({
            "duplicate": true,
            "duplicate_reason": "same_invoice_no",
            "duplicate_of": existing_id,
            "source_format": parsed.source_format,
            "warnings": parsed.warnings,
            "invoice_no": parsed.invoice_no,
        });
        conn.execute(
            "INSERT INTO documents (id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json) VALUES (?1,?2,?3,?4,'invoice',?5,?6,?7,?8)",
            params![doc_id, sha, filename, mime, bytes.len() as i64, ts, source, meta.to_string()],
        )?;
        append_event(
            conn,
            source,
            "invoice.ingest",
            "invoice",
            &existing_id,
            &json!({
                "duplicate": true, "duplicate_reason": "same_invoice_no",
                "invoice_no": parsed.invoice_no, "document_id": doc_id,
                "filename": filename, "sha256": sha,
            }),
        )?;
        let doc = find_document_by_id(conn, &doc_id)?.ok_or_else(|| anyhow!("document_not_found: {}", doc_id))?;
        return Ok(json!({
            "document": doc, "invoice": existing, "duplicate": true, "duplicate_reason": "same_invoice_no",
        }));
    }

    // 3) 首次入库：documents + invoices + 审计事件（同一事务）
    let doc_id = new_id("doc");
    let inv_id = new_id("inv");
    let doc_meta = json!({
        "source_format": parsed.source_format,
        "warnings": parsed.warnings,
        "invoice_no": parsed.invoice_no,
        "raw_excerpt": excerpt.chars().take(300).collect::<String>(),
    });
    let raw = json!({
        "items": parsed.items,
        "warnings": parsed.warnings,
        "source_format": parsed.source_format,
        "text_excerpt": excerpt,
        "filename": filename,
    });
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO documents (id, sha256, filename, mime, kind, size_bytes, uploaded_at, source, meta_json) VALUES (?1,?2,?3,?4,'invoice',?5,?6,?7,?8)",
        params![doc_id, sha, filename, mime, bytes.len() as i64, ts, source, doc_meta.to_string()],
    )?;
    tx.execute(
        "INSERT INTO invoices (id, invoice_no, invoice_type, invoice_date, seller, seller_tax_no, buyer, buyer_tax_no, amount_cents, tax_cents, total_cents, verify_status, status, doc_id, raw_json, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'unverified','parsed',?12,?13,?14)",
        params![
            inv_id, parsed.invoice_no, parsed.invoice_type, parsed.invoice_date, parsed.seller,
            parsed.seller_tax_no, parsed.buyer, parsed.buyer_tax_no, parsed.amount_cents,
            parsed.tax_cents, parsed.total_cents, doc_id, raw.to_string(), ts
        ],
    )?;
    append_event(
        &tx,
        source,
        "invoice.ingest",
        "invoice",
        &inv_id,
        &json!({
            "invoice_no": parsed.invoice_no, "sha256": sha, "filename": filename,
            "total_cents": parsed.total_cents, "source_format": parsed.source_format,
            "document_id": doc_id,
        }),
    )?;
    tx.commit()?;

    let doc = find_document_by_id(conn, &doc_id)?.ok_or_else(|| anyhow!("document_not_found: {}", doc_id))?;
    let inv = find_invoice(conn, &inv_id)?.ok_or_else(|| anyhow!("invoice_not_found: {}", inv_id))?;
    Ok(json!({"document": doc, "invoice": inv, "duplicate": false}))
}

pub fn list_invoices(conn: &Connection) -> Result<Vec<Value>> {
    let sql = format!("SELECT {} FROM invoices ORDER BY invoice_date DESC, created_at DESC", INV_COLS);
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], row_to_invoice)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_invoice(conn: &Connection, id: &str) -> Result<Option<Value>> {
    find_invoice(conn, id)
}

// ───────────────────────────── 入账提案 ─────────────────────────────

/// 按 seller + 明细名称关键词分类费用科目（小规模纳税人进项不抵扣，按价税合计入费用）。
fn classify_expense(seller: &str, item_names: &[String]) -> &'static str {
    let hay = format!("{} {}", seller, item_names.join(" "));
    let rules: &[(&[&str], &str)] = &[
        (&["云", "华为云", "服务器", "软件服务"], "5602.01"),
        (&["代理记账"], "5602.04"),
        (&["住宿", "机票", "火车", "差旅"], "5602.03"),
        (&["办公", "文具", "耗材", "打印"], "5602.02"),
        (&["租金", "房租"], "5602.07"),
        (&["广告", "推广"], "5601.01"),
        (&["手续费"], "5603.01"),
    ];
    for (kws, code) in rules {
        if kws.iter().any(|k| hay.contains(k)) {
            return code;
        }
    }
    "5602.11"
}

fn account_name(conn: &Connection, code: &str) -> String {
    conn.query_row("SELECT name FROM accounts WHERE code = ?1", params![code], |r| r.get::<_, String>(0))
        .optional()
        .ok()
        .flatten()
        .unwrap_or_else(|| code.to_string())
}

/// 为已解析发票生成入账提案（不直接过账）。同一发票已有待确认提案时直接返回该提案。
pub fn create_invoice_proposal(conn: &mut Connection, invoice_id: &str, actor: &str) -> Result<Value> {
    let inv = get_invoice(conn, invoice_id)?
        .ok_or_else(|| anyhow!("invoice_not_found: 发票不存在：{}", invoice_id))?;
    let invoice_no = inv["invoice_no"].as_str().unwrap_or("").to_string();
    let status = inv["status"].as_str().unwrap_or("").to_string();

    if status == "posted" {
        let voucher_id = inv["voucher_id"].as_str().unwrap_or("");
        let voucher_no: String = conn
            .query_row("SELECT no FROM vouchers WHERE id = ?1", params![voucher_id], |r| r.get::<_, String>(0))
            .optional()?
            .unwrap_or_default();
        let shown = if voucher_no.is_empty() { voucher_id.to_string() } else { voucher_no };
        bail!(
            "duplicate_invoice: 已入账：发票 {} 已生成凭证 {}，不能重复入账；如需更正请冲销原凭证。",
            invoice_no, shown
        );
    }
    if status == "ignored" {
        bail!("invoice_ignored: 发票 {} 已标记忽略，不能生成入账提案。", invoice_no);
    }

    // 已有待确认提案（needs_info / ready / risky / blocked）→ 直接返回，不重复生成
    let pending_id: Option<String> = conn
        .query_row(
            "SELECT id FROM proposals WHERE json_extract(payload_json, '$.invoice_no') = ?1 AND status IN ('needs_info','ready','risky','blocked') ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![invoice_no],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(pid) = pending_id {
        if let Some(p) = proposal::get(conn, &pid)? {
            return Ok(p);
        }
    }

    let company_tax: String = conn
        .query_row("SELECT tax_no FROM companies WHERE id = 1", [], |r| r.get::<_, String>(0))
        .optional()?
        .unwrap_or_default();
    let ct = company_tax.trim().to_uppercase();
    let buyer_tax = inv["buyer_tax_no"].as_str().unwrap_or("").trim().to_uppercase();
    let seller_tax = inv["seller_tax_no"].as_str().unwrap_or("").trim().to_uppercase();
    let is_purchase = !ct.is_empty() && buyer_tax == ct;
    let is_sale = !ct.is_empty() && seller_tax == ct && !is_purchase;
    let tax_mismatch = !is_purchase && !is_sale;

    let seller = inv["seller"].as_str().unwrap_or("").to_string();
    let buyer = inv["buyer"].as_str().unwrap_or("").to_string();
    let invoice_date = inv["invoice_date"].as_str().unwrap_or("").to_string();
    let amount_cents = inv["amount_cents"].as_i64().unwrap_or(0);
    let tax_cents = inv["tax_cents"].as_i64().unwrap_or(0);
    let total_cents = inv["total_cents"].as_i64().unwrap_or(0);
    if total_cents <= 0 || amount_cents < 0 || tax_cents < 0 {
        bail!(
            "invalid_invoice: 发票 {} 金额异常（不含税 {} 分，税额 {} 分，价税合计 {} 分），无法生成入账提案",
            invoice_no, amount_cents, tax_cents, total_cents
        );
    }
    if is_sale && tax_cents > 0 && amount_cents <= 0 {
        bail!("invalid_invoice: 发票 {} 税额大于 0 但不含税金额为 0，无法价税分离", invoice_no);
    }
    if is_sale && tax_cents > 0 && amount_cents + tax_cents != total_cents {
        bail!(
            "invalid_invoice: 发票 {} 票面金额不平（不含税 {} + 税额 {} ≠ 价税合计 {}），请先核对发票",
            invoice_no, fmt_yuan(amount_cents), fmt_yuan(tax_cents), fmt_yuan(total_cents)
        );
    }

    let doc_info: Option<(String, String)> = match inv["doc_id"].as_str() {
        Some(did) if !did.is_empty() => conn
            .query_row("SELECT filename, sha256 FROM documents WHERE id = ?1", params![did], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?,
        _ => None,
    };
    let (filename, sha) = doc_info.unwrap_or_else(|| ("手工录入".to_string(), String::new()));
    let short_sha: String = sha.chars().take(12).collect();
    let evidence = vec![
        json!(format!("数电票 {}（{} 元，{}，{}）", invoice_no, fmt_yuan(total_cents), invoice_date, seller)),
        json!(format!("发票解析归档：{}（sha256 {}）", filename, short_sha)),
    ];

    let item_names: Vec<String> = inv["items"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|it| it.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let raw = &inv["raw_json"];
    let excerpt = raw.get("text_excerpt").and_then(|v| v.as_str()).unwrap_or("");
    let remark = raw.get("remark").and_then(|v| v.as_str()).unwrap_or("");
    let text_hay = format!("{} {}", excerpt, remark);

    let (input, direction): (NewProposalInput, &str) = if is_sale {
        let revenue_cents = if tax_cents > 0 { amount_cents } else { total_cents };
        let mut lines = vec![LineInput {
            account: "1122.01".into(),
            debit_cents: total_cents,
            credit_cents: 0,
            memo: Some(format!("{} 发票 {}", buyer, invoice_no)),
            aux: None,
        }];
        lines.push(LineInput {
            account: "5001".into(),
            debit_cents: 0,
            credit_cents: revenue_cents,
            memo: Some(format!("主营业务收入 发票 {}", invoice_no)),
            aux: None,
        });
        if tax_cents > 0 {
            lines.push(LineInput {
                account: "2221.01".into(),
                debit_cents: 0,
                credit_cents: tax_cents,
                memo: Some("销项税额".into()),
                aux: None,
            });
        }
        let mut assumptions: Vec<String> = vec!["默认款项尚未收回，借记应收账款（请核对回款与银行流水）".into()];
        if tax_mismatch {
            assumptions.push("购销方税号与公司不一致，请确认".into());
        }
        let explanation = if tax_cents > 0 {
            let rate_text = if amount_cents > 0 {
                let pct = tax_cents as f64 * 100.0 / amount_cents as f64;
                if (pct - pct.round()).abs() < 0.05 {
                    format!("{}%", pct.round() as i64)
                } else {
                    format!("{:.2}%", pct)
                }
            } else {
                String::new()
            };
            format!(
                "按票面征收率 {} 价税分离：价税合计 ¥{} = 不含税收入 ¥{}（主营业务收入）+ 销项税额 ¥{}（应交增值税—销项税额）。",
                rate_text, fmt_yuan(total_cents), fmt_yuan(amount_cents), fmt_yuan(tax_cents)
            )
        } else {
            format!(
                "票面税额为 0，属免税/不征税发票：价税合计 ¥{} 全额计入主营业务收入，不计提销项税额（免税依据请留存备查）。",
                fmt_yuan(total_cents)
            )
        };
        let input = NewProposalInput {
            kind: "voucher".into(),
            title: format!("开票收入：{} {} 元", buyer, fmt_yuan(total_cents)),
            date: invoice_date.clone(),
            summary: format!("{} 发票 {}（开票收入）", buyer, invoice_no),
            lines,
            evidence: evidence.clone(),
            assumptions,
            questions: vec![],
            confidence: "high".into(),
            explanation,
            policy_refs: vec!["vat-small-2023-19".into()],
            no_invoice_reason: None,
            invoice_no: Some(invoice_no.clone()),
            ..Default::default()
        };
        (input, "sale")
    } else {
        let expense_code = classify_expense(&seller, &item_names);
        let expense_name = account_name(conn, expense_code);
        let credit_code = if text_hay.contains("垫付") || text_hay.contains("个人") { "2241.01" } else { "1002.01" };
        let credit_memo = if credit_code == "2241.01" { "股东/个人垫付" } else { "微众银行支付（默认）" };
        let mut assumptions = vec!["默认已由微众银行支付（请核对银行流水）".to_string()];
        if tax_mismatch {
            assumptions.push("购销方税号与公司不一致，请确认".into());
        }
        if credit_code == "2241.01" {
            assumptions.push("票面文本含「垫付/个人」字样，默认贷记其他应付款—股东垫付，请核对".into());
        }
        let explanation = format!(
            "小规模纳税人进项税额不得抵扣：按价税合计 ¥{} 全额计入「{} {}」，进项税额 ¥{} 不单独抵扣，增值税影响为 0。",
            fmt_yuan(total_cents), expense_code, expense_name, fmt_yuan(tax_cents)
        );
        let input = NewProposalInput {
            kind: "voucher".into(),
            title: format!("记一笔：{} {} 元", seller, fmt_yuan(total_cents)),
            date: invoice_date.clone(),
            summary: format!("{} 发票 {}", seller, invoice_no),
            lines: vec![
                LineInput {
                    account: expense_code.to_string(),
                    debit_cents: total_cents,
                    credit_cents: 0,
                    memo: Some(format!("{} 发票 {}", seller, invoice_no)),
                    aux: None,
                },
                LineInput {
                    account: credit_code.to_string(),
                    debit_cents: 0,
                    credit_cents: total_cents,
                    memo: Some(credit_memo.to_string()),
                    aux: None,
                },
            ],
            evidence: evidence.clone(),
            assumptions,
            questions: vec![],
            confidence: "high".into(),
            explanation,
            policy_refs: vec!["vat-small-2023-19".into()],
            no_invoice_reason: None,
            invoice_no: Some(invoice_no.clone()),
            ..Default::default()
        };
        (input, "purchase")
    };

    let proposal_json = proposal::create(conn, input, "invoice", None)?;
    let pid = proposal_json["id"].as_str().unwrap_or("").to_string();
    let actor_eff = if actor.trim().is_empty() { "invoice" } else { actor };
    append_event(
        conn,
        actor_eff,
        "invoice.proposal",
        "invoice",
        invoice_id,
        &json!({"proposal_id": pid, "invoice_no": invoice_no, "direction": direction, "title": proposal_json["title"]}),
    )?;
    Ok(proposal_json)
}

// ───────────────────────────── 人工查验 ─────────────────────────────

pub fn record_verification(
    conn: &mut Connection,
    invoice_id: &str,
    result: &str,
    message: &str,
    evidence: Option<&Value>,
    actor: &str,
) -> Result<Value> {
    if !["verified", "failed", "unverified"].contains(&result) {
        bail!("invalid_state: 无效的查验结果「{}」，应为 verified / failed / unverified", result);
    }
    get_invoice(conn, invoice_id)?
        .ok_or_else(|| anyhow!("invoice_not_found: 发票不存在：{}", invoice_id))?;
    let method = evidence
        .and_then(|e| {
            e.get("method")
                .or_else(|| e.as_array().and_then(|a| a.first()).and_then(|first| first.get("method")))
        })
        .and_then(|m| m.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "manual".to_string());
    let evidence_json = match evidence {
        Some(v) => v.to_string(),
        None => "[]".to_string(),
    };
    let ts = db::now();
    let vid = new_id("ver");
    conn.execute("UPDATE invoices SET verify_status = ?1 WHERE id = ?2", params![result, invoice_id])?;
    conn.execute(
        "INSERT INTO invoice_verifications (id, invoice_id, method, result, message, evidence_json, verified_at) VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![vid, invoice_id, method, result, message, evidence_json, ts],
    )?;
    append_event(
        conn,
        actor,
        "invoice.verify",
        "invoice",
        invoice_id,
        &json!({"verification_id": vid, "result": result, "method": method, "message": message}),
    )?;
    get_invoice(conn, invoice_id)?.ok_or_else(|| anyhow!("invoice_not_found: 发票不存在：{}", invoice_id))
}

/// 生成人工查验任务（不联网）。发票查验平台有验证码，需人工 handoff。
pub fn verification_task(conn: &Connection, invoice_id: &str) -> Result<Value> {
    let inv = get_invoice(conn, invoice_id)?
        .ok_or_else(|| anyhow!("invoice_not_found: 发票不存在：{}", invoice_id))?;
    let fields = json!({
        "invoice_no": inv["invoice_no"],
        "invoice_date": inv["invoice_date"],
        "amount_cents": inv["amount_cents"],
        "tax_cents": inv["tax_cents"],
        "total_cents": inv["total_cents"],
        "seller": inv["seller"],
        "seller_tax_no": inv["seller_tax_no"],
        "buyer_tax_no": inv["buyer_tax_no"],
    });
    let steps = json!([
        "打开国家税务总局全国增值税发票查验平台 https://inv-veri.chinatax.gov.cn/（需人工操作，平台有验证码）。",
        "按票面填写发票号码、开票日期、不含税金额、税额、价税合计等信息（发票代码/号码按平台页面要求填写）。",
        "完成验证码后提交查验，核对销售方名称/税号、购买方名称/税号、金额与税额是否与票面一致。",
        "将查验结果（verified / failed / unverified）、说明与截图等证据通过 record_verification 记录，系统更新发票查验状态。",
        "如查验失败或票面信息不一致，暂缓入账并联系开票方核实。"
    ]);
    Ok(json!({
        "invoice": inv,
        "url": "https://inv-veri.chinatax.gov.cn/",
        "fields": fields,
        "steps": steps,
        "note": "发票查验平台有验证码，需人工 handoff；本系统只生成任务与记录结果，不自动提交。",
    }))
}

/// 忽略发票（posted 不能改）。写入 ignored 状态并追加审计事件。
pub fn mark_ignored(conn: &Connection, invoice_id: &str, reason: &str) -> Result<()> {
    let inv = get_invoice(conn, invoice_id)?
        .ok_or_else(|| anyhow!("invoice_not_found: 发票不存在：{}", invoice_id))?;
    let status = inv["status"].as_str().unwrap_or("");
    let invoice_no = inv["invoice_no"].as_str().unwrap_or(invoice_id);
    if status == "posted" {
        bail!("invalid_state: 发票 {} 已入账，不能标记忽略；如需更正请先冲销凭证。", invoice_no);
    }
    if status == "ignored" {
        return Ok(());
    }
    conn.execute("UPDATE invoices SET status = 'ignored' WHERE id = ?1", params![invoice_id])?;
    append_event(
        conn,
        "user",
        "invoice.ignore",
        "invoice",
        invoice_id,
        &json!({"invoice_no": invoice_no, "reason": reason}),
    )?;
    Ok(())
}

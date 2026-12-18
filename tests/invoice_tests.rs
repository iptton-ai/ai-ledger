use ai_ledger::db;
use ai_ledger::invoice;
use ai_ledger::proposal;
use ai_ledger::seed;
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;

fn data_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data")
}

fn seeded() -> Connection {
    let mut conn = db::in_memory().unwrap();
    seed::seed_all(&mut conn, &data_dir()).unwrap();
    conn
}

const COMPANY_TAX: &str = "91440300MAK50AGB78";
const COMPANY_NAME: &str = "深圳市研翎科技有限公司";

#[allow(clippy::too_many_arguments)]
fn xml_invoice(
    invoice_no: &str,
    invoice_date: &str,
    seller: &str,
    seller_tax: &str,
    buyer: &str,
    buyer_tax: &str,
    amount: &str,
    tax: &str,
    total: &str,
    item_name: &str,
    remark: &str,
) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<ns:EInvoice xmlns:ns="http://example.com/einvoice" xmlns:fp="http://example.com/fp">
  <ns:Header>
    <ns:FPHM>{invoice_no}</ns:FPHM>
    <ns:KPRQ>{invoice_date}</ns:KPRQ>
    <ns:FPLX>数电票（普通发票）</ns:FPLX>
  </ns:Header>
  <fp:Buyer>
    <fp:GMFMC>{buyer}</fp:GMFMC>
    <fp:GMFNSRSBH>{buyer_tax}</fp:GMFNSRSBH>
  </fp:Buyer>
  <fp:Seller>
    <fp:XSFMC>{seller}</fp:XSFMC>
    <fp:XSFNSRSBH>{seller_tax}</fp:XSFNSRSBH>
  </fp:Seller>
  <ns:Totals>
    <ns:HJJE>{amount}</ns:HJJE>
    <ns:HJSE>{tax}</ns:HJSE>
    <ns:JSHJ>{total}</ns:JSHJ>
  </ns:Totals>
  <ns:Items>
    <ns:Item>
      <ns:ItemName>{item_name}</ns:ItemName>
      <ns:Amount>{amount}</ns:Amount>
      <ns:TaxRate>1%</ns:TaxRate>
      <ns:TaxAmount>{tax}</ns:TaxAmount>
    </ns:Item>
  </ns:Items>
  <ns:Remark>{remark}</ns:Remark>
</ns:EInvoice>"#
    )
}

fn huawei_xml(invoice_no: &str) -> String {
    xml_invoice(
        invoice_no,
        "20261205",
        "华为云计算技术有限公司",
        "91440300708461136T",
        COMPANY_NAME,
        COMPANY_TAX,
        "100.00",
        "1.00",
        "101.00",
        "*云计算服务*云服务",
        "",
    )
}

fn ingest_xml(conn: &mut Connection, filename: &str, xml: &str) -> Value {
    invoice::ingest_invoice(conn, filename, "application/xml", xml.as_bytes(), "test").unwrap()
}

fn build_ofd(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut cursor);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }
    cursor.into_inner()
}

// ───────────────────────────── 解析 ─────────────────────────────

#[test]
fn parses_namespaced_digital_invoice_xml() {
    let xml = xml_invoice(
        "26327000000000000101",
        "20261205",
        "华为云计算技术有限公司",
        "91440300708461136T",
        COMPANY_NAME,
        COMPANY_TAX,
        "100.00",
        "1.00",
        "101.00",
        "*云计算服务*云服务",
        "",
    );
    let inv = invoice::parse_invoice_bytes("dianzi.xml", "application/xml", xml.as_bytes()).unwrap();
    assert_eq!(inv.invoice_no, "26327000000000000101");
    assert_eq!(inv.invoice_date, "2026-12-05");
    assert_eq!(inv.invoice_type, "数电票（普通发票）");
    assert_eq!(inv.seller, "华为云计算技术有限公司");
    assert_eq!(inv.seller_tax_no.as_deref(), Some("91440300708461136T"));
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.buyer_tax_no.as_deref(), Some(COMPANY_TAX));
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10100);
    assert_eq!(inv.source_format, "xml");
    assert_eq!(inv.items.len(), 1);
    assert_eq!(inv.items[0]["name"], "*云计算服务*云服务");
    assert_eq!(inv.items[0]["amount_cents"], 10000);
    assert_eq!(inv.items[0]["tax_cents"], 100);
    assert_eq!(inv.items[0]["tax_rate"], "1%");
    assert!(inv.warnings.is_empty(), "warnings: {:?}", inv.warnings);
}

#[test]
fn xml_accepts_other_date_formats_and_attribute_style() {
    let xml = r#"<invoice invoice_no="26327000000000000102" invoice_date="2026年12月05日" seller="某某代理记账有限公司" buyer="深圳市研翎科技有限公司" seller_tax_no="91440300AAAAAAA001" buyer_tax_no="91440300MAK50AGB78" amount_cents="20000" tax_cents="0" total_cents="20000" />"#;
    let inv = invoice::parse_invoice_bytes("attr.xml", "text/xml", xml.as_bytes()).unwrap();
    assert_eq!(inv.invoice_no, "26327000000000000102");
    assert_eq!(inv.invoice_date, "2026-12-05");
    assert_eq!(inv.seller, "某某代理记账有限公司");
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.amount_cents, 20000);
    assert_eq!(inv.tax_cents, 0);
    assert_eq!(inv.total_cents, 20000);
    assert_eq!(inv.source_format, "xml");

    // 2026-12-05 / 2026/12/5 也能规范化
    let xml2 = xml.replace("2026年12月05日", "2026-12-05");
    let inv2 = invoice::parse_invoice_bytes("attr2.xml", "text/xml", xml2.as_bytes()).unwrap();
    assert_eq!(inv2.invoice_date, "2026-12-05");
    let xml3 = xml.replace("2026年12月05日", "2026/12/5");
    let inv3 = invoice::parse_invoice_bytes("attr3.xml", "text/xml", xml3.as_bytes()).unwrap();
    assert_eq!(inv3.invoice_date, "2026-12-05");

    // key="value" 属性式
    let kv = r#"<invoice><field key="FPHM" value="26327000000000000102"/><field key="KPRQ" value="20261205"/><field key="XSFMC" value="华为云计算技术有限公司"/><field key="GMFMC" value="深圳市研翎科技有限公司"/><field key="HJJE" value="100.00"/><field key="HJSE" value="1.00"/><field key="JSHJ" value="101.00"/></invoice>"#;
    let inv4 = invoice::parse_invoice_bytes("kv.xml", "text/xml", kv.as_bytes()).unwrap();
    assert_eq!(inv4.invoice_no, "26327000000000000102");
    assert_eq!(inv4.amount_cents, 10000);
    assert_eq!(inv4.total_cents, 10100);
}

#[test]
fn missing_key_fields_return_readable_errors() {
    let no_no = r#"<EInvoice><KPRQ>2026-12-05</KPRQ><XSFMC>华为云计算技术有限公司</XSFMC><GMFMC>深圳市研翎科技有限公司</GMFMC><HJJE>100.00</HJJE></EInvoice>"#;
    let err = invoice::parse_invoice_bytes("a.xml", "text/xml", no_no.as_bytes()).unwrap_err().to_string();
    assert!(err.contains("发票号码"), "err = {}", err);

    let no_date = r#"<EInvoice><FPHM>26327000000000000103</FPHM><XSFMC>华为云计算技术有限公司</XSFMC><GMFMC>深圳市研翎科技有限公司</GMFMC><HJJE>100.00</HJJE></EInvoice>"#;
    let err = invoice::parse_invoice_bytes("b.xml", "text/xml", no_date.as_bytes()).unwrap_err().to_string();
    assert!(err.contains("日期"), "err = {}", err);

    let no_amount = r#"<EInvoice><FPHM>26327000000000000103</FPHM><KPRQ>2026-12-05</KPRQ><XSFMC>华为云计算技术有限公司</XSFMC><GMFMC>深圳市研翎科技有限公司</GMFMC></EInvoice>"#;
    let err = invoice::parse_invoice_bytes("c.xml", "text/xml", no_amount.as_bytes()).unwrap_err().to_string();
    assert!(err.contains("金额"), "err = {}", err);

    // 不是 XML 也不是文本 → 明确报错
    let err = invoice::parse_invoice_bytes("d.xml", "text/xml", b"not xml at all").unwrap_err().to_string();
    assert!(!err.is_empty());
}

#[test]
fn parses_ofd_zip_with_invoice_xml_and_base64_variant() {
    let xml = huawei_xml("26327000000000000104");
    let ofd = build_ofd(&[
        (
            "OFD.xml",
            br#"<?xml version="1.0" encoding="UTF-8"?><ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016"><ofd:DocBody><ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot></ofd:DocBody></ofd:OFD>"#,
        ),
        ("Doc_0/Document.xml", xml.as_bytes()),
    ]);
    let inv = invoice::parse_invoice_bytes("dianzi.ofd", "application/ofd", &ofd).unwrap();
    assert_eq!(inv.source_format, "ofd");
    assert_eq!(inv.invoice_no, "26327000000000000104");
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10100);
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.seller, "华为云计算技术有限公司");

    // base64 包着的 XML（整条目）
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(xml.as_bytes());
    let ofd2 = build_ofd(&[("OFD.xml", br#"<OFD/>"#), ("Doc_0/invoice.b64", b64.as_bytes())]);
    let inv2 = invoice::parse_invoice_bytes("b64.ofd", "application/ofd", &ofd2).unwrap();
    assert_eq!(inv2.source_format, "ofd");
    assert_eq!(inv2.invoice_no, "26327000000000000104");

    // 找不到发票 XML 时退回文本解析（纯文本条目）
    let text = "电子发票（普通发票）\n发票号码：26327000000000000105\n开票日期：2026年12月05日\n购买方信息 名称：深圳市研翎科技有限公司 统一社会信用代码/纳税人识别号：91440300MAK50AGB78\n销售方信息 名称：华为云计算技术有限公司 统一社会信用代码/纳税人识别号：91440300708461136T\n合 计 ¥100.00 ¥1.00\n价税合计（大写） 壹佰零壹元整 （小写）¥101.00";
    let ofd3 = build_ofd(&[("Doc_0/note.txt", text.as_bytes())]);
    let inv3 = invoice::parse_invoice_bytes("fallback.ofd", "application/ofd", &ofd3).unwrap();
    assert_eq!(inv3.source_format, "ofd");
    assert_eq!(inv3.invoice_no, "26327000000000000105");
    assert_eq!(inv3.total_cents, 10100);

    // 空 zip（没有可识别发票）→ 可读错误
    let ofd4 = build_ofd(&[("OFD.xml", br#"<OFD/>"#)]);
    let err = invoice::parse_invoice_bytes("empty.ofd", "application/ofd", &ofd4).unwrap_err().to_string();
    assert!(err.contains("OFD"), "err = {}", err);
}

#[test]
fn parses_digital_invoice_text() {
    let text = "电子发票（普通发票）\n发票号码：26327000000000000107\n开票日期：2026年12月05日\n购买方信息 名称：深圳市研翎科技有限公司 统一社会信用代码/纳税人识别号：91440300MAK50AGB78\n销售方信息 名称：华为云计算技术有限公司 统一社会信用代码/纳税人识别号：91440300708461136T\n项目名称 规格型号 单位 数量 单价 金额 税率/征收率 税额\n*云计算服务*云服务 1 100.00 100.00 1% 1.00\n合 计 ¥100.00 ¥1.00\n价税合计（大写） 壹佰零壹元整 （小写）¥101.00";
    let inv = invoice::parse_invoice_text(text).unwrap();
    assert_eq!(inv.invoice_no, "26327000000000000107");
    assert_eq!(inv.invoice_date, "2026-12-05");
    assert_eq!(inv.invoice_type, "电子发票（普通发票）");
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.buyer_tax_no.as_deref(), Some(COMPANY_TAX));
    assert_eq!(inv.seller, "华为云计算技术有限公司");
    assert_eq!(inv.seller_tax_no.as_deref(), Some("91440300708461136T"));
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10100);
    assert_eq!(inv.items.len(), 1, "items: {:?}", inv.items);
    assert_eq!(inv.items[0]["name"], "*云计算服务*云服务");
    assert_eq!(inv.items[0]["amount_cents"], 10000);
    assert_eq!(inv.items[0]["tax_rate"], "1%");
    assert_eq!(inv.items[0]["tax_cents"], 100);
    assert!(inv.warnings.is_empty(), "warnings: {:?}", inv.warnings);

    // 关键字段缺失 → 报错而不是编造
    let err = invoice::parse_invoice_text("随便一段没有发票信息的文字").unwrap_err().to_string();
    assert!(err.contains("发票号码"), "err = {}", err);
    let err = invoice::parse_invoice_text("发票号码：26327000000000000107\n购买方名称：A公司\n销售方名称：B公司\n合计金额：10.00").unwrap_err().to_string();
    assert!(err.contains("日期"), "err = {}", err);
    let err = invoice::parse_invoice_text("发票号码：26327000000000000107\n开票日期：2026-12-05\n购买方名称：A公司\n销售方名称：B公司").unwrap_err().to_string();
    assert!(err.contains("金额"), "err = {}", err);
}

#[test]
fn parses_json_with_chinese_and_english_keys() {
    let json_cn = r#"{
      "发票号码": "26327000000000000108",
      "发票类型": "数电票（普通发票）",
      "开票日期": "2026-12-05",
      "销售方名称": "华为云计算技术有限公司",
      "销售方纳税人识别号": "91440300708461136T",
      "购买方名称": "深圳市研翎科技有限公司",
      "购买方纳税人识别号": "91440300MAK50AGB78",
      "合计金额": 100.00,
      "合计税额": 1.00,
      "价税合计": 101.00,
      "items": [{"名称": "云服务", "金额": 100.00, "税率": "1%", "税额": 1.00}]
    }"#;
    let inv = invoice::parse_invoice_bytes("a.json", "application/json", json_cn.as_bytes()).unwrap();
    assert_eq!(inv.invoice_no, "26327000000000000108");
    assert_eq!(inv.invoice_date, "2026-12-05");
    assert_eq!(inv.invoice_type, "数电票（普通发票）");
    assert_eq!(inv.seller, "华为云计算技术有限公司");
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10100);
    assert_eq!(inv.source_format, "json");
    assert_eq!(inv.items.len(), 1);
    assert_eq!(inv.items[0]["name"], "云服务");
    assert_eq!(inv.items[0]["amount_cents"], 10000);
    assert_eq!(inv.items[0]["tax_rate"], "1%");

    let json_en = r#"{"invoice_no":"26327000000000000109","invoice_date":"2026-12-05","invoice_type":"数电票（普通发票）","seller":"A公司","seller_tax_no":"91440300AAAAAAA001","buyer":"B公司","buyer_tax_no":"91440300BBBBBBB002","amount_cents":5000,"tax_cents":50,"total_cents":5050}"#;
    let inv = invoice::parse_invoice_bytes("b.json", "application/json", json_en.as_bytes()).unwrap();
    assert_eq!(inv.invoice_no, "26327000000000000109");
    assert_eq!(inv.amount_cents, 5000);
    assert_eq!(inv.tax_cents, 50);
    assert_eq!(inv.total_cents, 5050);
    assert_eq!(inv.seller, "A公司");
    assert_eq!(inv.buyer, "B公司");

    // total 缺省 = amount + tax
    let json_derive = r#"{"invoice_no":"26327000000000000109","invoice_date":"2026-12-05","seller":"A公司","buyer":"B公司","amount":10.00,"tax":0.10}"#;
    let inv = invoice::parse_invoice_bytes("c.json", "application/json", json_derive.as_bytes()).unwrap();
    assert_eq!(inv.amount_cents, 1000);
    assert_eq!(inv.tax_cents, 10);
    assert_eq!(inv.total_cents, 1010);
}

#[test]
fn total_mismatch_warns_but_keeps_values() {
    let json = r#"{"invoice_no":"26327000000000000110","invoice_date":"2026-12-05","seller":"A公司","buyer":"B公司","amount_cents":10000,"tax_cents":100,"total_cents":10200}"#;
    let inv = invoice::parse_invoice_bytes("bad.json", "application/json", json.as_bytes()).unwrap();
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10200);
    assert!(inv.warnings.iter().any(|w| w.contains("不一致")), "{:?}", inv.warnings);
}

// ───────────────────────────── PDF（python3 + pypdf / pdfplumber） ─────────────────────────────

static PY_LOCK: Mutex<()> = Mutex::new(());

fn generate_pdf_bytes() -> Option<Vec<u8>> {
    let script = r#"
import sys
try:
    from reportlab.pdfgen import canvas
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
except Exception as e:
    sys.stderr.write("missing_reportlab: %s" % e)
    sys.exit(3)
pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
import io
buf = io.BytesIO()
c = canvas.Canvas(buf, pagesize=(595, 842))
c.setFont('STSong-Light', 11)
lines = [
    '电子发票（普通发票）',
    '发票号码：26327000000000000111',
    '开票日期：2026年12月05日',
    '购买方信息 名称：深圳市研翎科技有限公司 统一社会信用代码/纳税人识别号：91440300MAK50AGB78',
    '销售方信息 名称：华为云计算技术有限公司 统一社会信用代码/纳税人识别号：91440300708461136T',
    '项目名称 规格型号 单位 数量 单价 金额 税率/征收率 税额',
    '*云计算服务*云服务 1 100.00 100.00 1% 1.00',
    '合 计 ¥100.00 ¥1.00',
    '价税合计（大写） 壹佰零壹元整 （小写）¥101.00',
]
y = 800
for ln in lines:
    c.drawString(30, y, ln)
    y -= 22
c.save()
sys.stdout.buffer.write(buf.getvalue())
"#;
    let out = Command::new("python3").arg("-c").arg(script).stdin(Stdio::null()).output().ok()?;
    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }
    Some(out.stdout)
}

#[test]
fn parses_pdf_bytes_via_python_extractor() {
    let _guard = PY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pdf) = generate_pdf_bytes() else {
        eprintln!("reportlab 不可用，跳过真实 PDF 生成测试（parse_invoice_text 已覆盖文本解析）");
        return;
    };
    let inv = invoice::parse_invoice_bytes("dianzi.pdf", "application/pdf", &pdf).unwrap();
    assert_eq!(inv.source_format, "pdf");
    assert_eq!(inv.invoice_no, "26327000000000000111");
    assert_eq!(inv.invoice_date, "2026-12-05");
    assert_eq!(inv.buyer, COMPANY_NAME);
    assert_eq!(inv.buyer_tax_no.as_deref(), Some(COMPANY_TAX));
    assert_eq!(inv.seller, "华为云计算技术有限公司");
    assert_eq!(inv.amount_cents, 10000);
    assert_eq!(inv.tax_cents, 100);
    assert_eq!(inv.total_cents, 10100);
    assert_eq!(inv.items.len(), 1, "items: {:?}", inv.items);
    assert_eq!(inv.items[0]["name"], "*云计算服务*云服务");
}

#[test]
fn pdf_without_python_returns_clear_error() {
    let _guard = PY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let prev = std::env::var("AI_LEDGER_PYTHON").ok();
    std::env::set_var("AI_LEDGER_PYTHON", "/nonexistent/python3-for-invoice-test");
    let err = invoice::parse_invoice_bytes("x.pdf", "application/pdf", b"%PDF-1.4\n%dummy")
        .unwrap_err()
        .to_string();
    match prev {
        Some(v) => std::env::set_var("AI_LEDGER_PYTHON", v),
        None => std::env::remove_var("AI_LEDGER_PYTHON"),
    }
    assert!(err.contains("PDF"), "err = {}", err);
    assert!(err.contains("python") || err.contains("不可用"), "err = {}", err);
}

// ───────────────────────────── 入库 / 去重 ─────────────────────────────

#[test]
fn ingest_archives_document_and_dedupes_by_file_and_invoice_no() {
    let mut conn = seeded();
    let xml = huawei_xml("26327000000000000112");
    let first = ingest_xml(&mut conn, "huawei.xml", &xml);
    assert_eq!(first["duplicate"], false);
    let doc = &first["document"];
    let inv = &first["invoice"];
    let expected_sha = hex::encode(Sha256::digest(xml.as_bytes()));
    assert_eq!(doc["sha256"], expected_sha);
    assert_eq!(doc["kind"], "invoice");
    assert_eq!(doc["filename"], "huawei.xml");
    assert_eq!(doc["size_bytes"], xml.as_bytes().len() as i64);
    assert_eq!(doc["source"], "test");
    assert_eq!(doc["meta"]["source_format"], "xml");
    assert_eq!(inv["invoice_no"], "26327000000000000112");
    assert_eq!(inv["invoice_type"], "数电票（普通发票）");
    assert_eq!(inv["invoice_date"], "2026-12-05");
    assert_eq!(inv["seller"], "华为云计算技术有限公司");
    assert_eq!(inv["buyer"], COMPANY_NAME);
    assert_eq!(inv["amount_cents"], 10000);
    assert_eq!(inv["tax_cents"], 100);
    assert_eq!(inv["total_cents"], 10100);
    assert_eq!(inv["status"], "parsed");
    assert_eq!(inv["verify_status"], "unverified");
    assert_eq!(inv["doc_id"], doc["id"]);
    assert_eq!(inv["proposal_id"], Value::Null);
    assert_eq!(inv["duplicate_of"], Value::Null);
    assert_eq!(inv["source_format"], "xml");
    assert_eq!(inv["items"][0]["name"], "*云计算服务*云服务");
    let inv_id = inv["id"].as_str().unwrap().to_string();
    let doc_id = doc["id"].as_str().unwrap().to_string();
    assert!(inv_id.starts_with("inv_"));
    assert!(doc_id.starts_with("doc_"));

    // DB 归档校验
    let (kind, source, meta): (String, String, String) = conn
        .query_row("SELECT kind, source, meta_json FROM documents WHERE id = ?1", [&doc_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert_eq!(kind, "invoice");
    assert_eq!(source, "test");
    assert!(meta.contains("source_format"));
    let (raw,): (String,) = conn.query_row("SELECT raw_json FROM invoices WHERE id = ?1", [&inv_id], |r| Ok((r.get(0)?,))).unwrap();
    let raw_v: Value = serde_json::from_str(&raw).unwrap();
    assert!(raw_v["text_excerpt"].as_str().unwrap().contains("FPHM"));
    assert_eq!(raw_v["source_format"], "xml");
    let ev_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM events WHERE action = 'invoice.ingest' AND entity_id = ?1", [&inv_id], |r| r.get(0))
        .unwrap();
    assert_eq!(ev_count, 1);

    // 同文件重复上传：不重复插入
    let dup = invoice::ingest_invoice(&mut conn, "huawei-again.xml", "application/xml", xml.as_bytes(), "test").unwrap();
    assert_eq!(dup["duplicate"], true);
    assert_eq!(dup["duplicate_reason"], "same_file");
    assert_eq!(dup["invoice"]["id"], inv_id);
    assert_eq!(dup["document"]["id"], doc_id);
    let doc_count: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
    assert_eq!(doc_count, 1);
    let inv_count: i64 = conn.query_row("SELECT COUNT(*) FROM invoices", [], |r| r.get(0)).unwrap();
    assert_eq!(inv_count, 2, "种子 1 张 + 本次 1 张");

    // 同发票号不同文件（内容有差异 → sha256 不同）
    let xml2 = xml_invoice(
        "26327000000000000112", "20261205", "华为云计算技术有限公司", "91440300708461136T",
        COMPANY_NAME, COMPANY_TAX, "100.00", "1.00", "101.00", "*云计算服务*云服务", "二次上传",
    );
    assert_ne!(xml, xml2);
    let dup2 = invoice::ingest_invoice(&mut conn, "huawei-2.xml", "application/xml", xml2.as_bytes(), "test").unwrap();
    assert_eq!(dup2["duplicate"], true);
    assert_eq!(dup2["duplicate_reason"], "same_invoice_no");
    assert_eq!(dup2["invoice"]["id"], inv_id);
    assert_eq!(dup2["invoice"]["invoice_no"], "26327000000000000112");
    assert_eq!(dup2["document"]["meta"]["duplicate"], true);
    assert_eq!(dup2["document"]["meta"]["duplicate_of"], inv_id);
    let doc_count2: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap();
    assert_eq!(doc_count2, 2);
    let inv_count2: i64 = conn.query_row("SELECT COUNT(*) FROM invoices WHERE invoice_no = '26327000000000000112'", [], |r| r.get(0)).unwrap();
    assert_eq!(inv_count2, 1);
}

#[test]
fn list_returns_full_fields_ordered_by_date_desc() {
    let mut conn = seeded();
    for (no, date) in [
        ("26327000000000000113", "20261220"),
        ("26327000000000000114", "20261201"),
    ] {
        let xml = xml_invoice(no, date, "华为云计算技术有限公司", "91440300708461136T", COMPANY_NAME, COMPANY_TAX, "100.00", "1.00", "101.00", "*云计算服务*云服务", "");
        ingest_xml(&mut conn, "list.xml", &xml);
    }
    let list = invoice::list_invoices(&conn).unwrap();
    assert_eq!(list.len(), 3);
    let dates: Vec<&str> = list.iter().map(|v| v["invoice_date"].as_str().unwrap()).collect();
    assert_eq!(dates, vec!["2026-12-20", "2026-12-05", "2026-12-01"]);
    let first = &list[0];
    for key in [
        "id", "invoice_no", "invoice_type", "invoice_date", "seller", "seller_tax_no", "buyer",
        "buyer_tax_no", "amount_cents", "tax_cents", "total_cents", "verify_status", "status",
        "voucher_id", "proposal_id", "doc_id", "duplicate_of", "items", "warnings", "source_format",
        "raw_json", "created_at",
    ] {
        assert!(first.get(key).is_some(), "missing field {}", key);
    }
    let got = invoice::get_invoice(&conn, first["id"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(got["id"], first["id"]);
    assert!(invoice::get_invoice(&conn, "inv_does_not_exist").unwrap().is_none());
    let missing = invoice::create_invoice_proposal(&mut conn, "inv_does_not_exist", "tester").unwrap_err().to_string();
    assert!(missing.contains("invoice_not_found"), "{}", missing);
    let missing_task = invoice::verification_task(&conn, "inv_does_not_exist").unwrap_err().to_string();
    assert!(missing_task.contains("invoice_not_found"), "{}", missing_task);
}

// ───────────────────────────── 入账提案 ─────────────────────────────

#[test]
fn purchase_proposal_uses_total_as_expense_and_is_idempotent_until_confirmed() {
    let mut conn = seeded();
    let xml = huawei_xml("26327000000000000115");
    let first = ingest_xml(&mut conn, "huawei.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();

    let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p["status"], "ready");
    assert_eq!(p["source"], "invoice");
    assert_eq!(p["payload"]["invoice_no"], "26327000000000000115");
    assert_eq!(p["payload"]["title"], "记一笔：华为云计算技术有限公司 101.00 元");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["account"], "5602.01");
    assert_eq!(lines[0]["debit_cents"], 10100);
    assert_eq!(lines[0]["credit_cents"], 0);
    assert_eq!(lines[1]["account"], "1002.01");
    assert_eq!(lines[1]["debit_cents"], 0);
    assert_eq!(lines[1]["credit_cents"], 10100);
    assert_eq!(p["confidence"], "high");
    let explanation = p["explanation"].as_str().unwrap();
    assert!(explanation.contains("小规模"), "{}", explanation);
    assert!(explanation.contains("价税合计"), "{}", explanation);
    let policy_refs = p["policy_refs"].as_array().unwrap();
    assert!(policy_refs.iter().any(|v| v == "vat-small-2023-19"), "{:?}", policy_refs);
    let assumptions = p["payload"]["assumptions"].as_array().unwrap();
    assert!(
        assumptions.iter().any(|v| v.as_str().unwrap().contains("默认已由微众银行支付（请核对银行流水）")),
        "{:?}", assumptions
    );
    let evidence = p["payload"]["evidence"].as_array().unwrap();
    assert!(evidence[0].as_str().unwrap().contains("26327000000000000115"));
    assert!(evidence[0].as_str().unwrap().contains("101.00 元"));
    assert!(evidence[0].as_str().unwrap().contains("2026-12-05"));
    assert!(evidence[0].as_str().unwrap().contains("华为云计算技术有限公司"));
    let sha_short = &hex::encode(Sha256::digest(xml.as_bytes()))[..12];
    assert!(evidence[1].as_str().unwrap().contains("huawei.xml"));
    assert!(evidence[1].as_str().unwrap().contains(&format!("sha256 {}", sha_short)));
    assert!(p["payload"]["summary"].as_str().unwrap().contains("华为云计算技术有限公司"));
    assert!(p["payload"]["summary"].as_str().unwrap().contains("发票"));
    assert_eq!(p["payload"]["date"], "2026-12-05");

    // invoice 回写 proposal_id
    let inv_after = invoice::get_invoice(&conn, &inv_id).unwrap().unwrap();
    assert_eq!(inv_after["proposal_id"], p["id"]);

    // 重复调用返回同一提案，不新增
    let p2 = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p2["id"], p["id"]);
    let pending_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM proposals WHERE json_extract(payload_json, '$.invoice_no') = '26327000000000000115'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(pending_count, 1);

    // 确认 → 过账
    let pid = p["id"].as_str().unwrap().to_string();
    let voucher = proposal::confirm(&mut conn, &pid, "tester").unwrap();
    assert_eq!(voucher.lines.len(), 2);
    let inv_posted = invoice::get_invoice(&conn, &inv_id).unwrap().unwrap();
    assert_eq!(inv_posted["status"], "posted");
    assert_eq!(inv_posted["voucher_id"], voucher.id);

    // 已入账后再生成 → duplicate_invoice
    let err = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap_err().to_string();
    assert!(err.contains("duplicate_invoice"), "err = {}", err);
    assert!(err.contains("已入账"), "err = {}", err);
}

#[test]
fn purchase_uses_shareholder_payable_when_text_mentions_advance_and_classifies_proxy_accounting() {
    let mut conn = seeded();
    let xml = xml_invoice(
        "26327000000000000116", "20261205", "某某代理记账有限公司", "91440300BBBBBBB001",
        COMPANY_NAME, COMPANY_TAX, "200.00", "0.00", "200.00", "代理记账服务", "股东个人垫付",
    );
    let first = ingest_xml(&mut conn, "daili.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
    let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p["status"], "ready");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines[0]["account"], "5602.04", "代理记账 → 5602.04");
    assert_eq!(lines[0]["debit_cents"], 20000);
    assert_eq!(lines[1]["account"], "2241.01", "含垫付/个人 → 2241.01");
    assert_eq!(lines[1]["credit_cents"], 20000);
    let assumptions = p["payload"]["assumptions"].as_array().unwrap();
    assert!(assumptions.iter().any(|v| v.as_str().unwrap().contains("默认已由微众银行支付（请核对银行流水）")));
    assert!(assumptions.iter().any(|v| v.as_str().unwrap().contains("垫付")), "{:?}", assumptions);
}

#[test]
fn sale_proposal_recognizes_company_as_seller_and_splits_vat() {
    let mut conn = seeded();
    let xml = xml_invoice(
        "26327000000000000117", "20261205", COMPANY_NAME, COMPANY_TAX,
        "某某客户有限公司", "91440300CCCCCCC002", "1000.00", "10.00", "1010.00", "*软件服务*软件服务费", "",
    );
    let first = ingest_xml(&mut conn, "sale.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
    let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p["status"], "ready");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0]["account"], "1122.01");
    assert_eq!(lines[0]["debit_cents"], 101000);
    assert_eq!(lines[1]["account"], "5001");
    assert_eq!(lines[1]["credit_cents"], 100000);
    assert_eq!(lines[2]["account"], "2221.01");
    assert_eq!(lines[2]["credit_cents"], 1000);
    assert_eq!(p["payload"]["title"], "开票收入：某某客户有限公司 1010.00 元");
    let explanation = p["explanation"].as_str().unwrap();
    assert!(explanation.contains("1%"), "{}", explanation);
    assert!(explanation.contains("价税分离"), "{}", explanation);
    assert!(p["payload"]["summary"].as_str().unwrap().contains("发票"));

    let voucher = proposal::confirm(&mut conn, p["id"].as_str().unwrap(), "tester").unwrap();
    assert_eq!(voucher.lines.len(), 3);
    let inv = invoice::get_invoice(&conn, &inv_id).unwrap().unwrap();
    assert_eq!(inv["status"], "posted");
    assert_eq!(inv["voucher_id"], voucher.id);
}

#[test]
fn sale_proposal_without_tax_books_two_lines_and_mentions_exemption() {
    let mut conn = seeded();
    let xml = xml_invoice(
        "26327000000000000118", "20261205", COMPANY_NAME, COMPANY_TAX,
        "某某客户有限公司", "91440300CCCCCCC002", "500.00", "0.00", "500.00", "*软件服务*软件服务费", "",
    );
    let first = ingest_xml(&mut conn, "sale0.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
    let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p["status"], "ready");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["account"], "1122.01");
    assert_eq!(lines[0]["debit_cents"], 50000);
    assert_eq!(lines[1]["account"], "5001");
    assert_eq!(lines[1]["credit_cents"], 50000);
    assert!(p["explanation"].as_str().unwrap().contains("免税"), "{}", p["explanation"]);
    let guards = p["guards"].as_array().unwrap();
    assert!(
        guards.iter().any(|g| g["code"] == "revenue_without_vat" && g["severity"] == "warn"),
        "{:?}", guards
    );
}

#[test]
fn unknown_tax_numbers_default_to_purchase_with_assumption() {
    let mut conn = seeded();
    let xml = xml_invoice(
        "26327000000000000119", "20261205", "某某办公用品有限公司", "91440300DDDDDDD003",
        "某其他公司", "91440300EEEEEEE004", "50.00", "0.00", "50.00", "*文具*笔记本", "",
    );
    let first = ingest_xml(&mut conn, "mismatch.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
    let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
    assert_eq!(p["status"], "ready");
    let lines = p["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines[0]["account"], "5602.02", "办公/文具 → 5602.02");
    assert_eq!(lines[0]["debit_cents"], 5000);
    assert_eq!(lines[1]["account"], "1002.01");
    assert_eq!(lines[1]["credit_cents"], 5000);
    let assumptions = p["payload"]["assumptions"].as_array().unwrap();
    assert!(
        assumptions.iter().any(|v| v.as_str().unwrap().contains("购销方税号与公司不一致，请确认")),
        "{:?}", assumptions
    );
}

#[test]
fn expense_account_classification_by_seller_and_item_keywords() {
    let mut conn = seeded();
    let cases = [
        ("某某差旅服务有限公司", "住宿费", "5602.03"),
        ("某某物业管理有限公司", "房租", "5602.07"),
        ("某某广告传媒有限公司", "广告推广", "5601.01"),
        ("某某支付服务有限公司", "手续费", "5603.01"),
        ("某某办公用品有限公司", "打印耗材", "5602.02"),
        ("某某商贸有限公司", "杂项", "5602.11"),
        ("某某代理记账有限公司", "代理记账", "5602.04"),
        ("华为云计算技术有限公司", "服务器", "5602.01"),
    ];
    for (i, (seller, item, expect)) in cases.iter().enumerate() {
        let no = format!("263270000000000002{:02}", i);
        assert_eq!(no.len(), 20);
        let xml = xml_invoice(&no, "20261205", seller, "91440300FFFFFFFFFF1", COMPANY_NAME, COMPANY_TAX, "10.00", "0.00", "10.00", item, "");
        let first = ingest_xml(&mut conn, &format!("case{}.xml", i), &xml);
        let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
        let p = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap();
        assert_eq!(p["payload"]["lines"][0]["account"], *expect, "case {} {} {}", seller, item, expect);
    }
}

// ───────────────────────────── 查验 / 忽略 ─────────────────────────────

#[test]
fn verification_task_and_record_verification_update_status() {
    let mut conn = seeded();
    let xml = huawei_xml("26327000000000000120");
    let first = ingest_xml(&mut conn, "verify.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();

    let task = invoice::verification_task(&conn, &inv_id).unwrap();
    assert_eq!(task["url"], "https://inv-veri.chinatax.gov.cn/");
    assert_eq!(task["fields"]["invoice_no"], "26327000000000000120");
    assert_eq!(task["fields"]["invoice_date"], "2026-12-05");
    assert_eq!(task["fields"]["amount_cents"], 10000);
    assert_eq!(task["fields"]["tax_cents"], 100);
    assert_eq!(task["fields"]["total_cents"], 10100);
    assert_eq!(task["fields"]["seller"], "华为云计算技术有限公司");
    assert_eq!(task["fields"]["seller_tax_no"], "91440300708461136T");
    assert_eq!(task["fields"]["buyer_tax_no"], COMPANY_TAX);
    assert!(!task["steps"].as_array().unwrap().is_empty());
    assert!(task["note"].as_str().unwrap().contains("人工"));
    assert!(task["note"].as_str().unwrap().contains("不自动提交"));
    assert_eq!(task["invoice"]["id"], inv_id);

    let bad = invoice::record_verification(&mut conn, &inv_id, "maybe", "x", None, "tester").unwrap_err().to_string();
    assert!(bad.contains("invalid_state"), "{}", bad);

    let evidence = json!({"method": "manual", "screenshot": "verify-001.png", "note": "与票面一致"});
    let updated = invoice::record_verification(&mut conn, &inv_id, "verified", "查验一致", Some(&evidence), "tester").unwrap();
    assert_eq!(updated["verify_status"], "verified");
    assert_eq!(updated["id"], inv_id);
    let (result, method, message, evidence_json): (String, String, String, String) = conn
        .query_row(
            "SELECT result, method, message, evidence_json FROM invoice_verifications WHERE invoice_id = ?1",
            [&inv_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(result, "verified");
    assert_eq!(method, "manual");
    assert_eq!(message, "查验一致");
    let ev: Value = serde_json::from_str(&evidence_json).unwrap();
    assert_eq!(ev["screenshot"], "verify-001.png");
    let (vs,): (String,) = conn.query_row("SELECT verify_status FROM invoices WHERE id = ?1", [&inv_id], |r| Ok((r.get(0)?,))).unwrap();
    assert_eq!(vs, "verified");
    let ev_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM events WHERE action = 'invoice.verify' AND entity_id = ?1", [&inv_id], |r| r.get(0))
        .unwrap();
    assert_eq!(ev_count, 1);

    // 查验失败也允许记录并更新；method 未给时默认 manual
    let failed = invoice::record_verification(&mut conn, &inv_id, "failed", "查验不一致", None, "tester").unwrap();
    assert_eq!(failed["verify_status"], "failed");
    let vcount: i64 = conn.query_row("SELECT COUNT(*) FROM invoice_verifications WHERE invoice_id = ?1", [&inv_id], |r| r.get(0)).unwrap();
    assert_eq!(vcount, 2);
    let (method2,): (String,) = conn
        .query_row("SELECT method FROM invoice_verifications WHERE invoice_id = ?1 ORDER BY rowid DESC LIMIT 1", [&inv_id], |r| Ok((r.get(0)?,)))
        .unwrap();
    assert_eq!(method2, "manual");

    // unverified 也可重置
    let reset = invoice::record_verification(&mut conn, &inv_id, "unverified", "待重新查验", None, "tester").unwrap();
    assert_eq!(reset["verify_status"], "unverified");

    let missing = invoice::record_verification(&mut conn, "inv_nope", "verified", "x", None, "tester").unwrap_err().to_string();
    assert!(missing.contains("invoice_not_found"), "{}", missing);
}

#[test]
fn mark_ignored_blocks_proposal_and_posted_cannot_be_ignored() {
    let mut conn = seeded();
    let xml = huawei_xml("26327000000000000121");
    let first = ingest_xml(&mut conn, "ignore.xml", &xml);
    let inv_id = first["invoice"]["id"].as_str().unwrap().to_string();
    invoice::mark_ignored(&conn, &inv_id, "个人消费，与经营无关").unwrap();
    let inv = invoice::get_invoice(&conn, &inv_id).unwrap().unwrap();
    assert_eq!(inv["status"], "ignored");
    let err = invoice::create_invoice_proposal(&mut conn, &inv_id, "tester").unwrap_err().to_string();
    assert!(err.contains("invoice_ignored"), "{}", err);
    let ev: i64 = conn
        .query_row("SELECT COUNT(*) FROM events WHERE action = 'invoice.ignore' AND entity_id = ?1", [&inv_id], |r| r.get(0))
        .unwrap();
    assert_eq!(ev, 1);
    // 幂等：重复忽略不追加事件
    invoice::mark_ignored(&conn, &inv_id, "再次忽略").unwrap();
    let ev2: i64 = conn
        .query_row("SELECT COUNT(*) FROM events WHERE action = 'invoice.ignore' AND entity_id = ?1", [&inv_id], |r| r.get(0))
        .unwrap();
    assert_eq!(ev2, 1);

    // posted 不能改
    let xml2 = huawei_xml("26327000000000000122");
    let second = ingest_xml(&mut conn, "posted.xml", &xml2);
    let inv2 = second["invoice"]["id"].as_str().unwrap().to_string();
    let p = invoice::create_invoice_proposal(&mut conn, &inv2, "tester").unwrap();
    proposal::confirm(&mut conn, p["id"].as_str().unwrap(), "tester").unwrap();
    let err2 = invoice::mark_ignored(&conn, &inv2, "x").unwrap_err().to_string();
    assert!(err2.contains("invalid_state") || err2.contains("已入账"), "{}", err2);
    assert_eq!(invoice::get_invoice(&conn, &inv2).unwrap().unwrap()["status"], "posted");

    let missing = invoice::mark_ignored(&conn, "inv_nope", "x").unwrap_err().to_string();
    assert!(missing.contains("invoice_not_found"), "{}", missing);
}

#[test]
fn seeded_invoice_returns_existing_pending_proposal() {
    let mut conn = seeded();
    let p = invoice::create_invoice_proposal(&mut conn, "inv_demo_huawei_202612", "tester").unwrap();
    assert_eq!(p["payload"]["invoice_no"], "26327000000000000000");
    assert_eq!(p["status"], "ready");
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM proposals WHERE json_extract(payload_json, '$.invoice_no') = '26327000000000000000'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}


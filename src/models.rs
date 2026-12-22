use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Account {
    pub code: String,
    pub name: String,
    pub official_name: String,
    pub category: String,
    pub kind: String,
    pub normal_balance: String,
    pub is_standard: bool,
    pub is_active: bool,
    pub parent_code: Option<String>,
    pub report_line: Option<String>,
    pub aux_required: Option<String>,
    pub note: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct LineInput {
    pub account: String,
    #[serde(default)]
    pub debit_cents: i64,
    #[serde(default)]
    pub credit_cents: i64,
    #[serde(default)]
    pub memo: Option<String>,
    #[serde(default)]
    pub aux: Option<Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct VoucherLine {
    pub line_no: i64,
    pub account: String,
    pub account_name: String,
    pub debit_cents: i64,
    pub credit_cents: i64,
    pub memo: Option<String>,
    pub aux: Option<Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Voucher {
    pub id: String,
    pub no: String,
    pub seq: i64,
    pub date: String,
    pub period: String,
    pub summary: String,
    pub status: String,
    pub source: String,
    pub proposal_id: Option<String>,
    pub reversal_of: Option<String>,
    pub reversed_by: Option<String>,
    pub evidence: Vec<Value>,
    pub created_at: String,
    pub posted_at: String,
    #[serde(default)]
    pub lines: Vec<VoucherLine>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct NewVoucher {
    pub date: String,
    pub summary: String,
    pub lines: Vec<LineInput>,
    #[serde(default)]
    pub evidence: Vec<Value>,
    #[serde(default)]
    pub no_invoice_reason: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub proposal_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrialBalanceRow {
    pub code: String,
    pub name: String,
    pub category: String,
    pub kind: String,
    pub debit_cents: i64,
    pub credit_cents: i64,
    pub balance_cents: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TrialBalance {
    pub as_of: String,
    pub rows: Vec<TrialBalanceRow>,
    pub total_debit_cents: i64,
    pub total_credit_cents: i64,
    pub balanced: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StatementLine {
    pub code: String,
    pub name: String,
    pub amount_cents: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct IncomeStatement {
    pub period: String,
    pub revenue_lines: Vec<StatementLine>,
    pub expense_lines: Vec<StatementLine>,
    pub revenue_cents: i64,
    pub expense_cents: i64,
    pub operating_revenue_cents: i64,
    pub non_operating_income_cents: i64,
    pub operating_cost_cents: i64,
    pub taxes_and_surcharges_cents: i64,
    pub selling_expense_cents: i64,
    pub admin_expense_cents: i64,
    pub finance_expense_cents: i64,
    pub non_operating_expense_cents: i64,
    pub income_tax_expense_cents: i64,
    pub operating_profit_cents: i64,
    pub total_profit_cents: i64,
    pub net_profit_cents: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct BalanceSheet {
    pub period: String,
    pub as_of: String,
    pub assets: Vec<StatementLine>,
    pub liabilities: Vec<StatementLine>,
    pub equity: Vec<StatementLine>,
    pub asset_total_cents: i64,
    pub liability_total_cents: i64,
    pub equity_total_cents: i64,
    pub current_year_profit_cents: i64,
    pub balanced: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CashFlowRow {
    pub category: String,
    pub amount_cents: i64,
    pub direction: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CashFlow {
    pub period: String,
    pub inflows_cents: i64,
    pub outflows_cents: i64,
    pub net_cents: i64,
    pub rows: Vec<CashFlowRow>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Policy {
    pub id: String,
    pub topic: String,
    pub title: String,
    pub doc_no: String,
    pub url: String,
    pub effective_from: String,
    pub effective_to: Option<String>,
    pub region: String,
    pub taxpayer_type: String,
    pub article: String,
    pub summary: String,
    pub last_checked_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Obligation {
    pub id: String,
    pub code: String,
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub period: String,
    pub due_at: String,
    pub system: String,
    pub evidence: String,
    pub priority: String,
    pub status: String,
    pub note: String,
    #[serde(default)]
    pub period_start_month: String,
    #[serde(default)]
    pub period_end_month: String,
    #[serde(default)]
    pub is_manual_override: bool,
    #[serde(default)]
    pub need_agency_data_merge: bool,
    #[serde(default)]
    pub requires_boundary_confirm: bool,
    #[serde(default)]
    pub evidence_refs: Vec<Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct EventRow {
    pub id: i64,
    pub at: String,
    pub actor: String,
    pub action: String,
    pub entity: String,
    pub entity_id: String,
    pub detail: Value,
    pub hash: String,
}

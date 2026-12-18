import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

// 1) 66 standard accounts from the official CSV
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i+1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.length > 1);
}
const csvPath = '/Users/zxnap/研翎科技有限公司/调研/小企业会计准则-66个会计科目表-2026-12-18.csv';
const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
const header = rows.shift();
const catMap = { '资产类': 'asset', '负债类': 'liability', '所有者权益类': 'equity', '成本类': 'cost', '损益类': 'profit_loss' };
const reportLine = {
  '5001': 'operating_revenue', '5051': 'other_revenue', '5111': 'investment_income', '5301': 'non_operating_income',
  '5401': 'operating_cost', '5402': 'other_cost', '5403': 'taxes_and_surcharges', '5601': 'selling_expense',
  '5602': 'admin_expense', '5603': 'finance_expense', '5711': 'non_operating_expense', '5801': 'income_tax_expense',
};
const accounts = rows.map(r => {
  const [seq, code, name, cat, dir, enabled, note] = r;
  const category = catMap[cat];
  let kind = category;
  if (category === 'profit_loss') kind = dir === '贷' ? 'revenue' : 'expense';
  return {
    code, name: code === '5403' ? '税金及附加' : name, official_name: name, category, kind,
    normal_balance: dir === '借' ? 'debit' : dir === '贷' ? 'credit' : 'both',
    default_enabled: enabled === '是', is_standard: true, parent_code: null,
    report_line: reportLine[code] || null, aux_required: /辅助核算/.test(note || '') ? (note.match(/按([^设]+)设?辅助核算/) || [,''])[1] : null,
    note: note || '', seq: Number(seq)
  };
});
if (accounts.length !== 66) throw new Error('expected 66 accounts, got ' + accounts.length);
fs.writeFileSync(path.join(dataDir, 'accounts_66.json'), JSON.stringify(accounts, null, 1));

// 2) OPC 二级明细（准则允许增设，父码不变）
const subaccounts = [
  ['1002.01', '银行存款—微众银行', '1002', 'debit'],
  ['1002.02', '银行存款—平安银行', '1002', 'debit'],
  ['1122.01', '应收账款—客户', '1122', 'debit'],
  ['1221.01', '其他应收款—股东', '1221', 'debit'],
  ['2211.01', '应付职工薪酬—工资', '2211', 'credit'],
  ['2211.02', '应付职工薪酬—单位社保', '2211', 'credit'],
  ['2221.01', '应交税费—应交增值税', '2221', 'credit'],
  ['2221.02', '应交税费—应交企业所得税', '2221', 'credit'],
  ['2221.03', '应交税费—应交个人所得税', '2221', 'credit'],
  ['2221.04', '应交税费—应交城市维护建设税', '2221', 'credit'],
  ['2221.05', '应交税费—印花税', '2221', 'credit'],
  ['2241.01', '其他应付款—股东垫付', '2241', 'credit'],
  ['2241.02', '其他应付款—代扣个人社保', '2241', 'credit'],
  ['5601.01', '销售费用—推广费', '5601', 'debit'],
  ['5602.01', '管理费用—云服务', '5602', 'debit'],
  ['5602.02', '管理费用—办公费', '5602', 'debit'],
  ['5602.03', '管理费用—差旅费', '5602', 'debit'],
  ['5602.04', '管理费用—代理记账费', '5602', 'debit'],
  ['5602.05', '管理费用—工资', '5602', 'debit'],
  ['5602.06', '管理费用—社保', '5602', 'debit'],
  ['5602.07', '管理费用—租金', '5602', 'debit'],
  ['5603.01', '财务费用—手续费', '5603', 'debit'],
];
fs.writeFileSync(path.join(dataDir, 'subaccounts.json'), JSON.stringify(subaccounts.map(([code, name, parent_code, normal_balance]) => ({ code, name, parent_code, normal_balance })), null, 1));

// 3) 95 vouchers from opc-tax state.json → cents
// opc-tax 的旧 23 科目表沿用了旧编码（4001=收入/5001=成本/5301=管理费用），
// 迁移到《小企业会计准则》66 科目时必须做编码映射，否则收入与成本会错位。
export const LEGACY_CODE_MAP = {
  '4001': '5001', // 主营业务收入
  '4051': '5051', // 其他业务收入
  '4101': '5301', // 营业外收入
  '5001': '5401', // 主营业务成本
  '5101': '5403', // 税金及附加
  '5201': '5601', // 销售费用
  '5301': '5602', // 管理费用
  '5401': '5603', // 财务费用
  '5501': '5711', // 营业外支出
  '5601': '5801', // 所得税费用
  '3102': '3002', // 资本公积
};
const state = JSON.parse(fs.readFileSync('/Users/zxnap/.dsh/storages/opc-tax/state.json', 'utf8'));
const toCents = (v) => Math.round(Number(v || 0) * 100);
let mappedCount = 0;
const vouchers = state.ledger.entries.map((e, i) => ({
  legacy_id: e.id, date: e.date, period: e.period, summary: e.memo || '（无摘要）',
  source: 'migration:opc-tax-state',
  lines: e.lines.map(l => { const m = LEGACY_CODE_MAP[l.account]; if (m) mappedCount++; return { account: m || l.account, debit_cents: toCents(l.debit), credit_cents: toCents(l.credit) }; }),
}));
let debit = 0, credit = 0;
for (const v of vouchers) { for (const l of v.lines) { debit += l.debit_cents; credit += l.credit_cents; } }
if (debit !== credit) throw new Error('migration seed unbalanced');
fs.writeFileSync(path.join(dataDir, 'seed_vouchers.json'), JSON.stringify(vouchers, null, 1));

// 4) company + payroll + legacy statuses
fs.writeFileSync(path.join(dataDir, 'seed_company.json'), JSON.stringify({
  name: state.company.name, tax_no: state.company.taxId, taxpayer_type: 'small_scale', standard: 'small_enterprise',
  region: '深圳', city: '深圳', district: state.company.district, authority: state.company.authority,
  social_unit: state.company.socialUnit, employee_count: state.company.employeeCount, fiscal_year: 2026,
  accountant: state.company.accountant,
}, null, 1));
fs.writeFileSync(path.join(dataDir, 'seed_payroll.json'), JSON.stringify(state.payrolls, null, 1));
fs.writeFileSync(path.join(dataDir, 'seed_legacy_statuses.json'), JSON.stringify(state.statuses, null, 1));

console.log('accounts', accounts.length, 'subaccounts', subaccounts.length, 'vouchers', vouchers.length, 'debit==credit', debit === credit, 'cents', debit, 'mapped_legacy_lines', mappedCount);
fs.writeFileSync(path.join(dataDir, 'migration_report.json'), JSON.stringify({ generated_at: '2026-12-18', source: 'opc-tax state.json', vouchers: vouchers.length, lines_mapped: mappedCount, legacy_code_map: LEGACY_CODE_MAP, debit_total_cents: debit, credit_total_cents: credit }, null, 1));
console.log('voucher periods', JSON.stringify(vouchers.reduce((m,v)=>{m[v.period]=(m[v.period]||0)+1; return m;},{})));

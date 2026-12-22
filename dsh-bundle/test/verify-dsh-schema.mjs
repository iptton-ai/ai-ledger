// Verify the plugin against the *installed* Harness validators, not our mirror:
//
//   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/verify-dsh-schema.mjs
//
// Only the asar-aware Electron runtime can read the installed packages, so
// under a plain `node --test` run this file exits 0 with a notice instead.
//
// It runs every registered tool's `parameters` and `output.schema` through
// @deepseek-ai/dsh-tools' assertSupportedJsonSchema (what ctx.tools.register
// does), then executes each tool against a mocked fetch and runs the returned
// value through validateJsonSchemaValue (what the execution pipeline does) and
// snapshotJsonValue (the lossless-JSON snapshot). Exits non-zero on any drift.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { apply } from '../lib/index.js'

const DSH_INSTALL_DIR = process.env.DSH_INSTALL_DIR
  || '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'
const NM = join(DSH_INSTALL_DIR, '..', '..')
const TOOLS_LIB = join(NM, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')
const VALUES_LIB = join(NM, '@deepseek-ai', 'dsh-util-values', 'lib', 'index.js')

if (!existsSync(TOOLS_LIB) || !existsSync(VALUES_LIB)) {
  console.log(`skip: installed Harness packages are not readable from this runtime; run with ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/verify-dsh-schema.mjs`)
  process.exit(0)
}

const { assertSupportedJsonSchema, validateJsonSchemaValue } = await import(TOOLS_LIB)
const { snapshotJsonValue } = await import(VALUES_LIB)

// ---- fake ctx + mocked fetch ------------------------------------------------

const tools = new Map()
apply({
  effect(fn) { return fn() },
  webServer: { register() { return () => {} } },
  tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
}, { autoStart: false })

const BASE = 'http://127.0.0.1:8790'
const responses = new Map()
const respond = (method, path, body, status = 200) => responses.set(`${method} ${path}`, { body, status })

const voucher = { id: 'vch_1', no: '记-2026-11-014', date: '2026-11-30', summary: '收到股东追加投资', status: 'posted', lines: [{ account: '1002.01', debit_cents: 2000000, credit_cents: 0, memo: null }, { account: '3001', debit_cents: 0, credit_cents: 2000000, memo: null }] }
const obligation = { id: 'iit:2026-12', code: 'iit', kind: 'monthly', title: '个税申报（2026-11 月）', detail: '申报', period: '2026-12', due_at: '2026-12-15', system: '自然人电子税务局（扣缴端）', evidence: '申报回执', priority: 'P0', status: 'pending', note: '' }
const packet = { id: 'pkt_1', obligation_id: 'social:2026-12', kind: 'social', period: '2026-12', title: '社保缴费申报包', fields: { 合计应缴: '2012.05' }, steps: [{ title: '登录' }], checklist: [{ text: '核对金额' }], notes: '', flow_system: null, created_at: '2026-12-01T00:00:00+08:00', updated_at: '2026-12-01T00:00:00+08:00', submitted_at: null, status: 'ready' }

respond('GET', '/api/health', { ok: true, service: 'ai-ledger', version: '0.1.0', vouchers: 95, ai_mode: 'llm', model: 'glm-5.3-flash', prompt_version: 'tax-ledger-v1.0', prompt_hash: '066f' })
respond('GET', '/api/dashboard', { as_of: '2026-12-31', balance_sheet_balanced: true, briefing: '2026-12 本月利润 ¥0.00', cash_cents: 7386444, month_profit_cents: 0, next_obligation: obligation, pending_count: 0, pending_proposals: [], period: '2026-12', posted_count: 95, prev_month_profit_cents: -366990, quarter_remaining_cents: 29164030, quarter_sales_cents: 835970, recent_vouchers: [voucher], reversed_count: 0, tax_due_cents: 0, ytd_profit_cents: -5528565 })
respond('GET', '/api/statements', { period: '2026-11', income_statement: { operating_revenue_cents: 652493, operating_cost_cents: 70000, total_profit_cents: -366990, net_profit_cents: -366990, revenue_lines: [{ code: '5001', name: '主营业务收入', amount_cents: 652493 }], expense_lines: [] }, balance_sheet: { as_of: '2026-11-30', period: '2026-11', asset_total_cents: 7557480, liability_total_cents: 949084, equity_total_cents: 6608396, current_year_profit_cents: -5528565, assets: [], liabilities: [], equity: [], balanced: true }, cash_flow: { period: '2026-11', inflows_cents: 0, outflows_cents: 0, net_cents: 0, rows: [] }, trial_balance: { as_of: '2026-11-30', balanced: true, rows: [], total_debit_cents: 36230679, total_credit_cents: 36230679 }, ytd_net_profit_cents: -5528565, prev_period: '2026-10', prev_income_statement: { net_profit_cents: -634806 } })
respond('GET', '/api/vouchers', { vouchers: [voucher], count: 1 })
respond('GET', '/api/account-ledger', { code: '1002.01', period: '2026-11', opening_cents: 2399843, closing_cents: 7376139, rows: [{ account: '1002.01', balance_cents: 7399843, credit_cents: 0, date: '2026-11-30', debit_cents: 5000000, no: '记-2026-11-003', summary: '收到股东投资款' }] })
respond('GET', '/api/tax/summary', { cit: { adjustments_cents: 0, notes: ['应纳税所得额 ≤ 0'], policy_ids: ['cit-small-2023-12'], profit_cents: -5528565, rate_bps: 0, small_low_profit: true, tax_cents: 0, taxable_cents: -5528565 }, general_cents: 835970, notes: ['本页为估算'], obligations: [obligation], period: '2026-12', policies: [], quarter: '2026Q4', quarter_months: ['2026-10', '2026-11', '2026-12'], sales_cents: 835970, special_cents: 0, stamp: { capital_cents: 12500000, capital_stamp_cents: 1563, contract_cents: 0, contract_stamp_cents: 0, policy_ids: [], total_cents: 1563 }, tax_due_cents: 0, unissued_cents: 0, vat: { city_tax_cents: 0, exempt_cents: 835970, general_cents: 835970, notes: ['季度销售额未超过 30 万元'], over_threshold: false, period: '2026Q4', policy_ids: [], special_cents: 0, surtax_cents: 0, threshold_cents: 3000000, total_cents: 835970, total_tax_cents: 0, unissued_cents: 0, vat_cents: 0 }, ytd_profit_cents: -5528565 })
respond('GET', '/api/obligations', { obligations: [obligation] })
respond('GET', '/api/policies', { policies: [{ article: '条款', doc_no: '公告2024年第11号', effective_from: '2024-12-01', effective_to: null, id: 'e_invoice', last_checked_at: '2026-12-18', region: '全国', summary: '摘要', taxpayer_type: 'all', title: '关于推广应用全面数字化电子发票的公告', topic: 'e_invoice', url: 'https://example' }] })
respond('GET', '/api/invoices', { invoices: [{ id: 'inv_1', invoice_no: '123', invoice_type: '电子发票', invoice_date: '2026-12-03', seller: '甲公司', seller_tax_no: null, buyer: '研翎', buyer_tax_no: '9144', amount_cents: 10000, tax_cents: 600, total_cents: 10600, verify_status: 'unverified', status: 'parsed', voucher_id: null, proposal_id: null, duplicate_of: null, doc_id: 'doc_1', items: [], warnings: [], source_format: 'xml' }] })
respond('GET', '/api/tax/packets', { packets: [packet] })
respond('POST', '/api/tax/packets', { ok: true, packet })
respond('GET', '/api/receipts', { receipts: [{ id: 'rcp_1', packet_id: 'pkt_1', obligation_id: 'social:2026-12', name: '社保缴费凭证', receipt_no: 'T-1', amount_cents: 201205, paid_at: '2026-12-20', note: '', doc_id: 'doc_1', sha256: 'ff', filename: 'receipt.pdf', created_at: '2026-12-20T00:00:00+08:00' }] })
respond('GET', '/api/flows', { flows: [{ id: 'f1', system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '需短信验证', updated_at: '2026-12-01' }] })
respond('DELETE', '/api/flows/iit', { ok: true })
respond('GET', '/api/flows/iit', { id: 'f1', system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: null, updated_at: '2026-12-01' })
respond('POST', '/api/proposals', { id: 'prp_1', kind: 'voucher', status: 'ready', title: '华为云 12 月服务器发票', payload: { title: '华为云 12 月服务器发票', date: '2026-12-05', summary: '', lines: [{ account: '5602.08', debit_cents: 1000000, credit_cents: 0, memo: null }, { account: '1002.01', debit_cents: 0, credit_cents: 1000000, memo: null }], evidence: [{ type: 'invoice', invoice_no: '123' }], assumptions: [], questions: [], confidence: 'high', explanation: '', policy_refs: [], no_invoice_reason: null, invoice_no: '123' }, evidence: [{ type: 'invoice', invoice_no: '123' }], confidence: 'high', source: 'api', explanation: '', policy_refs: [], guards: [{ severity: 'warn', code: 'rounding', message: '金额取整提示' }], version: 1, conversation_id: null, created_at: '2026-12-19T11:00:00+08:00', updated_at: '2026-12-19T11:00:00+08:00', decided_at: null, decided_by: null, voucher_id: null, voucher_ids: [] })
respond('POST', '/api/invoices/upload', { document: { id: 'doc_2', sha256: 'ab', filename: 'inv.pdf', mime: 'application/pdf', kind: 'invoice', size_bytes: 10, uploaded_at: '2026-12-19T11:00:00+08:00', source: 'upload', meta: null }, invoice: { id: 'inv_2', invoice_no: '124', invoice_type: '电子发票', invoice_date: '2026-12-03', seller: '乙公司', seller_tax_no: null, buyer: '研翎', buyer_tax_no: null, amount_cents: 10000, tax_cents: 600, total_cents: 10600, verify_status: 'unverified', status: 'parsed', voucher_id: null, proposal_id: null, duplicate_of: null, doc_id: 'doc_2', items: [], warnings: ['缺少购买方税号'], source_format: 'pdf' }, duplicate: false })
respond('POST', '/api/tax/packets/pkt_1/submit', { ok: true, packet: { ...packet, status: 'submitted', submitted_at: '2026-12-20T10:00:00+08:00' } })
respond('POST', '/api/tax/packets/pkt_1/receipt', { ok: true, receipt: { id: 'rcp_2', packet_id: 'pkt_1', obligation_id: 'social:2026-12', name: '社保缴费凭证', receipt_no: 'T-2', amount_cents: 201205, paid_at: '2026-12-20', note: '', doc_id: null, sha256: null, filename: null, created_at: '2026-12-20T10:00:00+08:00' }, packet: { ...packet, status: 'archived' } })
respond('POST', '/api/obligations/iit:2026-12', { ok: true })
respond('POST', '/api/flows', { ok: true, flow: { id: 'f1', system: 'iit:other', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: null, updated_at: '2026-12-01' } })
respond('POST', '/api/obligations/missing:2026-01', { error: '义务不存在', code: 'not_found' }, 404)
const reconciliation = { id: 'rec_1', period: '2026-12', tax_type: '增值税', plugin_amount_cents: 12000, accountant_amount_cents: 10000, diff_cents: 2000, note: '', created_at: '2026-12-22T10:00:00Z', updated_at: '2026-12-22T10:00:00Z' }
respond('GET', '/api/tax/reconciliations', { reconciliations: [reconciliation] })
respond('POST', '/api/tax/reconciliations', { ok: true, reconciliation })
const settlement = { id: 'stl_1', platform: 'google-play', platform_name: 'Google Play', period: '2026-12', currency: 'USD', fx_rate: 7.1, gross: 100, commission: 10.65, tax: 0, net: 89.35, gross_minor: 10000, commission_minor: 1065, tax_minor: 0, net_minor: 8935, gross_cny_cents: 71000, commission_cny_cents: 756, tax_cny_cents: 0, net_cny_cents: 63439, rounding_cny_cents: -1, warning: '', entry: { lines: [] }, note: '', created_at: '2026-12-22T10:00:00Z' }
respond('GET', '/api/settlements', { settlements: [settlement] })
respond('POST', '/api/settlements', { ok: true, settlement })
respond('POST', '/api/settlements/import', { ok: true, added: 1, skipped: 0, errors: [] })
respond('DELETE', '/api/settlements/stl_1', { ok: true })

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const key = `${init.method || 'GET'} ${url.pathname}`
  const found = responses.get(key)
  if (!found) throw new Error(`unexpected fetch ${key}`)
  return new Response(JSON.stringify(found.body), { status: found.status, headers: { 'content-type': 'application/json' } })
}

// ---- scenarios: tool name → args -------------------------------------------

const scenarios = [
  ['ai_ledger_status', { period: '2026-12' }],
  ['ai_ledger_statements', { period: '2026-11' }],
  ['ai_ledger_vouchers', { period: '2026-11', limit: 10 }],
  ['ai_ledger_account_ledger', { code: '1002.01', period: '2026-11' }],
  ['ai_ledger_tax_summary', { period: '2026-12' }],
  ['ai_ledger_obligations', { period: '2026-12' }],
  ['ai_ledger_policies', {}],
  ['ai_ledger_invoices', {}],
  ['ai_ledger_packets', {}],
  ['ai_ledger_receipts', {}],
  ['ai_ledger_flows', {}],
  ['ai_ledger_flows', { system: 'iit' }],
  ['ai_ledger_proposal_create', { title: '华为云 12 月服务器发票', date: '2026-12-05', lines: [{ account: '5602.08', debit_cents: 1000000 }, { account: '1002.01', credit_cents: 1000000 }], evidence: [{ type: 'invoice', invoice_no: '123' }], invoice_no: '123' }],
  ['ai_ledger_invoice_upload', { filename: 'inv.pdf', content_base64: 'JVBERI0=', mime: 'application/pdf' }],
  ['ai_ledger_packet_generate', { obligation_id: 'social:2026-12' }],
  ['ai_ledger_packet_submit', { packet_id: 'pkt_1' }],
  ['ai_ledger_receipt_archive', { packet_id: 'pkt_1', name: '社保缴费凭证', receipt_no: 'T-2', amount_cents: 201205, paid_at: '2026-12-20' }],
  ['ai_ledger_obligation_mark', { id: 'iit:2026-12', status: 'done', note: '已完成' }],
  ['ai_ledger_flow_save', { system: 'iit:other', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)' }],
  ['ai_ledger_flow_delete', { system: 'iit' }],
  ['ai_ledger_tax_reconciliation', { action: 'list', period: '2026-12' }],
  ['ai_ledger_tax_reconciliation', { action: 'save', period: '2026-12', tax_type: '增值税', plugin_amount_cents: 12000, accountant_amount_cents: 10000 }],
  ['ai_ledger_settlement', { action: 'list', period: '2026-12' }],
  ['ai_ledger_settlement', { action: 'add', period: '2026-12', platform: 'google-play', currency: 'USD', fx_rate: 7.1, gross: 100, commission: 10.65, tax: 0, net: 89.35 }],
  ['ai_ledger_settlement', { action: 'import', format: 'json', text: '[]' }],
  ['ai_ledger_settlement', { action: 'delete', id: 'stl_1' }],
  // Failure shapes must validate too.
  ['ai_ledger_obligation_mark', { id: 'missing:2026-01', status: 'done' }],
  ['ai_ledger_account_ledger', {}],
]

let failures = 0
const bad = (message) => { failures += 1; console.error('  ✗ ' + message) }

console.log(`checking ${tools.size} tools with ${TOOLS_LIB}`)
for (const [name, definition] of tools) {
  try {
    assertSupportedJsonSchema(definition.parameters)
    assertSupportedJsonSchema(definition.output.schema)
    if (typeof definition.output.render !== 'function') throw new TypeError('output.render missing')
  } catch (error) {
    bad(`${name} schema rejected: ${error.message}`)
  }
}

for (const [name, args] of scenarios) {
  const definition = tools.get(name)
  const value = await definition.execute(args, { signal: new AbortController().signal })
  const violations = validateJsonSchemaValue(definition.output.schema, value, 'value')
  const snapshot = snapshotJsonValue(value)
  if (violations.length > 0) bad(`${name} ${JSON.stringify(args)} → ${violations.join('; ')}`)
  if (snapshot === undefined) bad(`${name} ${JSON.stringify(args)} → value is not lossless JSON`)
  if (JSON.stringify(snapshot) !== JSON.stringify(value)) bad(`${name} ${JSON.stringify(args)} → snapshot differs from value`)
  const rendered = definition.output.render(args, value)
  if (!Array.isArray(rendered) || rendered[0]?.type !== 'text' || typeof rendered[0].text !== 'string') bad(`${name} render → ${JSON.stringify(rendered)}`)
  console.log(`  ${violations.length === 0 && snapshot !== undefined ? '✓' : '✗'} ${name} ${JSON.stringify(args)} → ok=${value.ok}${value.error ? ` code=${value.error.code}` : ''}`)
}

console.log(failures === 0 ? 'all tool schemas and outputs accepted by the installed Harness validators' : `${failures} problem(s)`)
process.exit(failures === 0 ? 0 : 1)

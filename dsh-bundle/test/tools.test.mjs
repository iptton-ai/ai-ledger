// Every ai_ledger_* tool: the REST call it makes (method / path / query /
// body), the value it returns, and how it reports failures. All fetches are
// mocked; nothing here touches the network.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BASE, jsonResponse, makeHost, mockFetch, networkError, textResponse } from './helpers/host.mjs'

/** Walk a value and fail on any `undefined` property or -0 (not lossless JSON). */
function assertLossless(value, path = 'value') {
  if (Array.isArray(value)) return value.forEach((item, index) => assertLossless(item, `${path}[${index}]`))
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      assert.notEqual(item, undefined, `${path}.${key} is undefined`)
      assertLossless(item, `${path}.${key}`)
    }
  }
  if (typeof value === 'number') assert.ok(Number.isFinite(value) && !Object.is(value, -0), `${path} is ${value}`)
  return value
}

async function withTools(config, run) {
  const host = await makeHost(config)
  return run({ ...host, fetch: (t) => mockFetch(t) })
}

test('ai_ledger_status reads health then the dashboard and summarises both', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { ok: true, service: 'ai-ledger', version: '0.1.0', vouchers: 95, ai_mode: 'llm', model: 'glm-5.3-flash', prompt_version: 'tax-ledger-v1.0' }))
    http.on(jsonResponse(200, {
      period: '2026-12', as_of: '2026-12-31', cash_cents: 7386444, month_profit_cents: 0, prev_month_profit_cents: -366990,
      ytd_profit_cents: -5528565, tax_due_cents: 0, quarter_sales_cents: 835970, quarter_remaining_cents: 29164030,
      posted_count: 95, reversed_count: 0, balance_sheet_balanced: true, pending_count: 0, pending_proposals: [],
      briefing: '本月利润 ¥0.00', next_obligation: { id: 'shareholder-loan:2026', title: '股东借款年末清理（2026）', due_at: '2026-12-31', priority: 'P0', status: 'pending' },
    }))
    const result = await tools.get('ai_ledger_status').execute({ period: '2026-12' })
    assert.equal(http.calls.length, 2)
    assert.deepEqual([http.calls[0].method, http.calls[0].url], ['GET', `${BASE}/api/health`])
    assert.deepEqual([http.calls[1].method, http.calls[1].url], ['GET', `${BASE}/api/dashboard?period=2026-12`])
    assert.equal(http.calls[0].hasBody, false)
    assert.equal(result.ok, true)
    assert.equal(result.period, '2026-12')
    assert.equal(result.health.version, '0.1.0')
    assert.equal(result.dashboard.cash_cents, 7386444)
    assert.match(result.text, /AI 账房 · 运行中/)
    assert.match(result.text, /glm-5\.3-flash/)
    assert.match(result.text, /¥73,864\.44/)
    assert.match(result.text, /-¥55,285\.65/)
    assert.match(result.text, /试算平衡：是/)
    assert.match(result.text, /股东借款年末清理/)
    assertLossless(result)

    // Without a period the dashboard query is omitted entirely.
    http.on(jsonResponse(200, { service: 'ai-ledger', version: '0.1.0' }))
    http.on(jsonResponse(200, { period: '2026-12', cash_cents: 1, balance_sheet_balanced: false }))
    const bare = await tools.get('ai_ledger_status').execute({})
    assert.equal(http.calls.at(-1).url, `${BASE}/api/dashboard`)
    assert.equal(bare.ok, true)
    assert.match(bare.text, /试算平衡：否/)
    assertLossless(bare)
  })
  const { tools } = await makeHost()
  assert.ok(tools.has('ai_ledger_status'))
})

test('ai_ledger_statements forwards period and renders the three statements', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, {
      period: '2026-11',
      income_statement: { operating_revenue_cents: 652493, operating_cost_cents: 70000, total_profit_cents: -366990, net_profit_cents: -366990 },
      balance_sheet: { as_of: '2026-11-30', asset_total_cents: 7557480, liability_total_cents: 949084, equity_total_cents: 6608396, balanced: true },
      cash_flow: { inflows_cents: 0, outflows_cents: 0, net_cents: 0 },
      trial_balance: { as_of: '2026-11-30', balanced: true, total_debit_cents: 36230679, total_credit_cents: 36230679 },
      ytd_net_profit_cents: -5528565, prev_period: '2026-10', prev_income_statement: { net_profit_cents: -634806 },
    }))
    const result = await tools.get('ai_ledger_statements').execute({ period: '2026-11' })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/statements?period=2026-11`])
    assert.equal(result.ok, true)
    assert.equal(result.period, '2026-11')
    assert.equal(result.statements.trial_balance.balanced, true)
    assert.match(result.text, /三表与试算 · 2026-11/)
    assert.match(result.text, /利润总额 -¥3,669\.90/)
    assert.match(result.text, /平衡：是/)
    assert.match(result.text, /上月（2026-10）净利润：-¥6,348\.06/)
    assertLossless(result)
  })
})

test('ai_ledger_vouchers passes period/limit and renders a short table', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const vouchers = [
      { id: 'v1', no: '记-2026-11-014', date: '2026-11-30', summary: '收到股东追加投资', status: 'posted', lines: [{ account: '1002.01', debit_cents: 2000000, credit_cents: 0 }, { account: '3001', debit_cents: 0, credit_cents: 2000000 }] },
      { id: 'v2', no: '记-2026-11-013', date: '2026-11-30', summary: '支付租金', status: 'reversed', lines: [{ account: '5602', debit_cents: 128000, credit_cents: 0 }] },
    ]
    http.on(jsonResponse(200, { vouchers, count: 2 }))
    const result = await tools.get('ai_ledger_vouchers').execute({ period: '2026-11', limit: 5 })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/vouchers?period=2026-11&limit=5`])
    assert.equal(result.ok, true)
    assert.equal(result.count, 2)
    assert.equal(result.vouchers.length, 2)
    assert.match(result.text, /凭证列表 · 2026-11（2 张）/)
    assert.match(result.text, /\| 日期 \| 凭证号 \| 摘要 \| 借方合计 \| 状态 \|/)
    assert.match(result.text, /\| 2026-11-30 \| 记-2026-11-014 \| 收到股东追加投资 \| ¥20,000\.00 \| posted \|/)

    http.on(jsonResponse(200, { vouchers: [], count: 0 }))
    const bare = await tools.get('ai_ledger_vouchers').execute({})
    assert.equal(http.last.url, `${BASE}/api/vouchers`)
    assert.equal(bare.ok, true)
    assert.match(bare.text, /— 没有记录/)

    // Table text is capped; the structured field keeps everything.
    const many = Array.from({ length: 31 }, (_, index) => ({ id: `v${index}`, no: `记-${index}`, date: '2026-11-30', summary: 'x', status: 'posted', lines: [] }))
    http.on(jsonResponse(200, { vouchers: many, count: 31 }))
    const capped = await tools.get('ai_ledger_vouchers').execute({ limit: 31 })
    assert.match(capped.text, /…还有 1 条未显示/)
    assert.equal(capped.vouchers.length, 31)

    // A fractional limit is rejected before any request.
    const before = http.calls.length
    const bad = await tools.get('ai_ledger_vouchers').execute({ limit: 1.5 })
    assert.equal(http.calls.length, before)
    assert.equal(bad.ok, false)
    assert.match(bad.message, /limit 必须是整数/)
    assertLossless(bad)
  })
})

test('ai_ledger_account_ledger requires code and renders opening/rows/closing', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, {
      code: '1002.01', period: '2026-11', opening_cents: 2399843, closing_cents: 7376139,
      rows: [
        { date: '2026-11-30', no: '记-2026-11-003', summary: '收到股东投资款', debit_cents: 5000000, credit_cents: 0, balance_cents: 7399843 },
        { date: '2026-11-30', no: '记-2026-11-005', summary: '支付租金', debit_cents: 0, credit_cents: 128000, balance_cents: 7271843 },
      ],
    }))
    const result = await tools.get('ai_ledger_account_ledger').execute({ code: '1002.01', period: '2026-11' })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/account-ledger?code=1002.01&period=2026-11`])
    assert.equal(result.ok, true)
    assert.equal(result.code, '1002.01')
    assert.equal(result.ledger.closing_cents, 7376139)
    assert.match(result.text, /科目 1002\.01 明细账 · 2026-11/)
    assert.match(result.text, /期初 ¥23,998\.43 · 本期借方 ¥50,000\.00 · 本期贷方 ¥1,280\.00 · 期末 ¥73,761\.39（2 笔）/)
    assert.match(result.text, /\| 2026-11-30 \| 记-2026-11-003 \| 收到股东投资款 \| ¥50,000\.00 \|  \| ¥73,998\.43 \|/)

    http.on(jsonResponse(200, { code: '1002', period: '2026-12', opening_cents: 0, closing_cents: 0, rows: [] }))
    const noPeriod = await tools.get('ai_ledger_account_ledger').execute({ code: '1002' })
    assert.equal(http.last.url, `${BASE}/api/account-ledger?code=1002`)
    assert.match(noPeriod.text, /— 本期没有发生额/)

    const missing = await tools.get('ai_ledger_account_ledger').execute({})
    assert.equal(missing.ok, false)
    assert.match(missing.message, /缺少必填参数 code/)
  })
})

test('ai_ledger_tax_summary forwards cents as integers (0 included) and lists obligations', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, {
      period: '2026-12', quarter: '2026Q4', sales_cents: 1835970, general_cents: 835970, special_cents: 1000000, unissued_cents: 0,
      tax_due_cents: 10000, ytd_profit_cents: -5528565,
      vat: { vat_cents: 10000, city_tax_cents: 350, surtax_cents: 0, total_tax_cents: 10350, exempt_cents: 835970, over_threshold: false, notes: ['专票按 1% 缴纳'] },
      cit: { tax_cents: 0, taxable_cents: -5528565, notes: [] },
      stamp: { total_cents: 1563, capital_stamp_cents: 1563, contract_stamp_cents: 0 },
      obligations: [{ id: 'iit:2026-12', title: '个税申报（2026-11 月）', period: '2026-12', due_at: '2026-12-15', status: 'pending', priority: 'P0', system: '自然人电子税务局（扣缴端）' }],
      notes: ['本页为估算'],
      policies: [],
    }))
    const result = await tools.get('ai_ledger_tax_summary').execute({ period: '2026-12', special_cents: 1000000, unissued_cents: 0 })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/tax/summary?period=2026-12&special_cents=1000000&unissued_cents=0`])
    assert.equal(result.ok, true)
    assert.equal(result.tax_due_cents, 10000)
    assert.equal(result.summary.vat.total_tax_cents, 10350)
    assert.match(result.text, /税务估算 · 2026-12（季度 2026Q4）/)
    assert.match(result.text, /专票 ¥10,000\.00/)
    assert.match(result.text, /增值税及附加：¥103\.50/)
    assert.match(result.text, /\| 2026-12-15 \| 个税申报（2026-11 月） \| 2026-12 \| pending \| P0 \|/)
    assert.match(result.text, /- 专票按 1% 缴纳/)
    assert.match(result.text, /- 本页为估算/)
    assertLossless(result)

    http.on(jsonResponse(200, { period: '2026-12', vat: {}, cit: {}, stamp: {}, obligations: [], tax_due_cents: 0 }))
    const bare = await tools.get('ai_ledger_tax_summary').execute({})
    assert.equal(http.last.url, `${BASE}/api/tax/summary`)
    assert.equal(bare.ok, true)
  })
})

test('ai_ledger_obligations forwards period and counts open items', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { obligations: [
      { id: 'books:2026-11', title: '记账与归档', period: '2026-11', due_at: '2026-11-10', status: 'done', priority: 'P1', system: '本地', note: '已导入' },
      { id: 'iit:2026-11', title: '个税申报', period: '2026-11', due_at: '2026-11-16', status: 'pending', priority: 'P0', system: '电子税务局', note: '' },
      { id: 'x', title: '已跳过', period: '2026-11', due_at: '2026-11-20', status: 'skipped', priority: 'P2', system: '本地' },
    ] }))
    const result = await tools.get('ai_ledger_obligations').execute({ period: '2026-12' })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/obligations?period=2026-12`])
    assert.equal(result.ok, true)
    assert.equal(result.count, 3)
    assert.match(result.text, /义务日历 · 2026-12（3 项，未完成 1 项）/)
    assert.match(result.text, /\| 2026-11-16 \| 个税申报 \| 2026-11 \| pending \| P0 \| 电子税务局 \| — \|/)
    assertLossless(result)
  })
})

test('ai_ledger_policies encodes the keyword and falls back to the full list', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { policies: [{ id: 'p1', topic: 'e_invoice', doc_no: '公告2024年第11号', title: '全面数字化电子发票', effective_from: '2024-12-01', effective_to: null, region: '全国', taxpayer_type: 'all' }] }))
    const result = await tools.get('ai_ledger_policies').execute({ q: '电子 发票' })
    assert.deepEqual([http.last.method, http.last.path, http.last.search], ['GET', '/api/policies', { q: '电子 发票' }])
    assert.equal(http.last.url, `${BASE}/api/policies?q=%E7%94%B5%E5%AD%90+%E5%8F%91%E7%A5%A8`)
    assert.equal(result.ok, true)
    assert.equal(result.q, '电子 发票')
    assert.match(result.text, /政策库 · 搜索「电子 发票」（1 条）/)
    assert.match(result.text, /\| e_invoice \| 公告2024年第11号 \| 全面数字化电子发票 \| 2024-12-01 \| — \| 全国 \| all \|/)

    http.on(jsonResponse(200, { policies: [] }))
    const all = await tools.get('ai_ledger_policies').execute({})
    assert.equal(http.last.url, `${BASE}/api/policies`)
    assert.equal(all.ok, true)
    assert.equal(all.q, undefined)
    assert.match(all.text, /— 没有记录/)
  })
})

test('ai_ledger_invoices lists archived invoices', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { invoices: [
      { id: 'inv_1', invoice_no: '24317000000012345678', invoice_type: '电子发票（普通发票）', invoice_date: '2026-12-03', seller: '华为云计算技术有限公司', amount_cents: 1000000, tax_cents: 60000, total_cents: 1060000, status: 'parsed', verify_status: 'unverified' },
    ] }))
    const result = await tools.get('ai_ledger_invoices').execute({})
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/invoices`])
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.match(result.text, /发票列表（1 张）/)
    assert.match(result.text, /\| 24317000000012345678 \| 电子发票（普通发票） \| 2026-12-03 \| 华为云计算技术有限公司 \| ¥10,000\.00 \| ¥600\.00 \| ¥10,600\.00 \| parsed \| unverified \|/)
    assertLossless(result)
  })
})

test('ai_ledger_packets filters by obligation server-side and by status locally', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const packets = [
      { id: 'pkt_1', title: '社保缴费申报包', period: '2026-12', status: 'ready', obligation_id: 'social:2026-12', flow_system: 'social' },
      { id: 'pkt_2', title: '个税申报包', period: '2026-12', status: 'submitted', obligation_id: 'iit:2026-12', flow_system: null },
    ]
    http.on(jsonResponse(200, { packets }))
    const byStatus = await tools.get('ai_ledger_packets').execute({ status: 'submitted' })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/tax/packets`])
    assert.equal(byStatus.ok, true)
    assert.equal(byStatus.count, 1)
    assert.equal(byStatus.packets[0].id, 'pkt_2')
    assert.match(byStatus.text, /申报包 · 状态 submitted（1 个，共 2 个）/)

    http.on(jsonResponse(200, { packets }))
    const byObligation = await tools.get('ai_ledger_packets').execute({ obligation_id: 'social:2026-12' })
    assert.equal(http.last.url, `${BASE}/api/tax/packets?obligation_id=social%3A2026-12`)
    assert.equal(byObligation.count, 2)
    assert.equal(byObligation.obligation_id, 'social:2026-12')

    http.on(jsonResponse(200, { packets }))
    const all = await tools.get('ai_ledger_packets').execute({})
    assert.equal(http.last.url, `${BASE}/api/tax/packets`)
    assert.equal(all.count, 2)
    assert.equal(all.status, undefined)
    assertLossless(all)
  })
})

test('ai_ledger_receipts forwards obligation_id', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { receipts: [
      { id: 'rcp_1', name: '社保缴费凭证', receipt_no: 'TEST-001', amount_cents: 201205, paid_at: '2026-12-20', obligation_id: 'social:2026-12', filename: 'receipt.pdf' },
    ] }))
    const result = await tools.get('ai_ledger_receipts').execute({ obligation_id: 'social:2026-12' })
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/receipts?obligation_id=social%3A2026-12`])
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.match(result.text, /回执库 · 义务 social:2026-12（1 份）/)
    assert.match(result.text, /\| 社保缴费凭证 \| TEST-001 \| ¥2,012\.05 \| 2026-12-20 \| social:2026-12 \| receipt\.pdf \|/)

    http.on(jsonResponse(200, { receipts: [] }))
    const all = await tools.get('ai_ledger_receipts').execute({})
    assert.equal(http.last.url, `${BASE}/api/receipts`)
    assert.match(all.text, /ai_ledger_receipt_archive/)
  })
})

test('ai_ledger_flows lists all, or returns one script in full', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { flows: [
      { id: 'f1', system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '需短信验证', updated_at: '2026-12-01' },
    ] }))
    const list = await tools.get('ai_ledger_flows').execute({})
    assert.deepEqual([http.last.method, http.last.url], ['GET', `${BASE}/api/flows`])
    assert.equal(list.ok, true)
    assert.equal(list.count, 1)
    assert.match(list.text, /\| iit \| 个税申报 \| https:\/\/etax\.example \| 14 字符 \| 需短信验证 \|/)

    http.on(jsonResponse(200, { id: 'f1', system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '' }))
    const one = await tools.get('ai_ledger_flows').execute({ system: 'iit' })
    assert.equal(http.last.url, `${BASE}/api/flows/iit`)
    assert.equal(one.flow.script, 'console.log(1)')
    assert.match(one.text, /```javascript\nconsole\.log\(1\)\n```/)

    // Slashes in a system id never escape the path segment; ':' stays literal like the website.
    http.on(jsonResponse(404, { error: '流程不存在', code: 'flow_not_found' }))
    const missing = await tools.get('ai_ledger_flows').execute({ system: 'a/b:c' })
    assert.equal(http.last.url, `${BASE}/api/flows/a%2Fb:c`)
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'flow_not_found')
    assert.equal(missing.error.status, 404)
    assert.match(missing.message, /HTTP 404：流程不存在/)
    assertLossless(missing)
  })
})

test('ai_ledger_proposal_create posts the contract body and says it is not posted', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const input = {
      title: '华为云 12 月服务器发票',
      date: '2026-12-05',
      summary: '华为云服务器',
      lines: [
        { account: '5602.08', debit_cents: 1000000, memo: '服务器' },
        { account: '2221.01', debit_cents: 60000 },
        { account: '1002.01', credit_cents: 1060000 },
      ],
      evidence: [{ type: 'invoice', invoice_no: '24317000000012345678', amount_cents: 1060000 }],
      assumptions: ['价税分离按 6%'],
      questions: [],
      confidence: 'high',
      explanation: '服务器续费',
      policy_refs: ['vat-small-scale-2023'],
      invoice_no: '24317000000012345678',
    }
    http.on(jsonResponse(200, {
      id: 'prp_1', kind: 'voucher', status: 'ready', title: input.title, confidence: 'high',
      payload: { date: '2026-12-05', lines: input.lines, questions: [] }, evidence: input.evidence,
      guards: [{ severity: 'warn', code: 'rounding', message: '金额取整提示' }], version: 1,
    }))
    const result = await tools.get('ai_ledger_proposal_create').execute(input)
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/proposals'])
    assert.deepEqual(http.last.headers, { 'content-type': 'application/json' })
    assert.deepEqual(http.last.body, input)
    assert.equal(result.ok, true)
    assert.equal(result.id, 'prp_1')
    assert.equal(result.status, 'ready')
    assert.equal(result.guards.length, 1)
    assert.equal(result.proposal.payload.lines.length, 3)
    assert.match(result.text, /这是待确认提案，未入账；请在网站确认/)
    assert.match(result.text, /状态 ready（可确认）/)
    assert.match(result.text, /\| 5602\.08 \| ¥10,000\.00 \|  \| 服务器 \|/)
    assert.match(result.text, /\| 1002\.01 \|  \| ¥10,600\.00 \| — \|/)
    assert.match(result.text, /提示（warn）：/)
    assertLossless(result)

    // Only the provided optional keys are sent; none may be undefined.
    http.on(jsonResponse(200, {
      id: 'prp_2', kind: '', status: 'blocked', title: '进项抵扣', payload: { date: '2026-12-06', lines: [{ account: '2221.01', debit_cents: 100 }] },
      guards: [{ severity: 'block', code: 'small_scale_input_vat', message: '小规模纳税人进项税额不得抵扣' }],
    }))
    const blocked = await tools.get('ai_ledger_proposal_create').execute({
      title: '进项抵扣', date: '2026-12-06', lines: [{ account: '2221.01', debit_cents: '100' }], no_invoice_reason: '测试',
    })
    assert.deepEqual(http.last.body, {
      title: '进项抵扣', date: '2026-12-06', lines: [{ account: '2221.01', debit_cents: 100 }], no_invoice_reason: '测试',
    })
    assert.equal(blocked.ok, true)
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.text, /状态 blocked（被 guard 拦截，需修改后重建）/)
    assert.match(blocked.text, /拦截（block）：/)
    assert.match(blocked.text, /- \[small_scale_input_vat\] 小规模纳税人进项税额不得抵扣/)
    assert.match(blocked.text, /这是待确认提案，未入账；请在网站确认/)
    assertLossless(blocked)

    // needs_info lists the questions recorded on the proposal.
    http.on(jsonResponse(200, { id: 'prp_3', status: 'needs_info', title: '待确认', payload: { date: '2026-12-07', lines: [], questions: ['这笔是个人消费吗？'] }, guards: [] }))
    const info = await tools.get('ai_ledger_proposal_create').execute({ title: '待确认', date: '2026-12-07', lines: [{ account: '5602', debit_cents: 100 }], questions: ['这笔是个人消费吗？'] })
    assert.match(info.text, /状态 needs_info（有待回答的问题）/)
    assert.match(info.text, /待确认问题：\n- 这笔是个人消费吗？/)

    // Validation failures never reach the service.
    const before = http.calls.length
    for (const bad of [
      { date: '2026-12-05', lines: [{ account: '5602', debit_cents: 100 }] },
      { title: 'x', date: '2026-12-05', lines: [] },
      { title: 'x', date: '2026-12-05', lines: [{ debit_cents: 100 }] },
      { title: 'x', date: '2026-12-05', lines: [{ account: '5602', debit_cents: 12.5 }] },
    ]) {
      const rejected = await tools.get('ai_ledger_proposal_create').execute(bad)
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error.code, 'invalid_arguments')
      assert.doesNotMatch(rejected.text, /这是待确认提案/)
    }
    assert.equal(http.calls.length, before)
  })
})

test('ai_ledger_invoice_upload posts base64 content and reports duplicates', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const content = Buffer.from('%PDF-1.4 test').toString('base64')
    http.on(jsonResponse(200, {
      document: { id: 'doc_1', sha256: 'ab', filename: 'inv.pdf', mime: 'application/pdf' },
      invoice: { id: 'inv_1', invoice_no: '123', invoice_type: '电子发票', invoice_date: '2026-12-03', seller: '甲公司', amount_cents: 10000, tax_cents: 600, total_cents: 10600, status: 'parsed', verify_status: 'unverified', warnings: ['缺少购买方税号'] },
      duplicate: false,
    }))
    const result = await tools.get('ai_ledger_invoice_upload').execute({ filename: 'inv.pdf', content_base64: content, mime: 'application/pdf' })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/invoices/upload'])
    assert.deepEqual(http.last.body, { filename: 'inv.pdf', mime: 'application/pdf', content_base64: content })
    assert.equal(result.ok, true)
    assert.equal(result.duplicate, false)
    assert.equal(result.invoice.id, 'inv_1')
    assert.equal(result.document.id, 'doc_1')
    assert.match(result.text, /已上传并解析：电子发票 123/)
    assert.match(result.text, /价税合计 ¥106\.00/)
    assert.match(result.text, /解析警告 1 条/)
    assert.match(result.text, /尚未入账/)
    assertLossless(result)

    http.on(jsonResponse(200, { document: null, invoice: { id: 'inv_1', invoice_no: '123', invoice_type: '电子发票', seller: '甲公司', total_cents: 10600, status: 'parsed' }, duplicate: true, duplicate_reason: 'same_invoice_no' }))
    const dup = await tools.get('ai_ledger_invoice_upload').execute({ filename: 'inv.pdf', content_base64: content })
    assert.deepEqual(http.last.body, { filename: 'inv.pdf', content_base64: content })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.duplicate_reason, 'same_invoice_no')
    assert.match(dup.text, /发票已存在，未重复入库（原因：same_invoice_no）/)
    assertLossless(dup)

    const before = http.calls.length
    const notBase64 = await tools.get('ai_ledger_invoice_upload').execute({ filename: 'inv.pdf', content_base64: '/Users/me/invoice.pdf' })
    assert.equal(notBase64.ok, false)
    assert.match(notBase64.message, /base64/)
    const missing = await tools.get('ai_ledger_invoice_upload').execute({ filename: 'inv.pdf' })
    assert.match(missing.message, /缺少必填参数 content_base64/)
    assert.equal(http.calls.length, before)
  })
})

test('ai_ledger_packet_generate posts obligation_id and summarises the packet', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { ok: true, packet: { id: 'pkt_1', obligation_id: 'social:2026-12', kind: 'social', period: '2026-12', title: '社保缴费申报包', fields: { a: 1, b: 2 }, steps: [{ title: '登录' }, { title: '缴费' }], checklist: [{ text: '核对金额' }], notes: '需 U 盾', flow_system: 'social', status: 'ready' } }))
    const result = await tools.get('ai_ledger_packet_generate').execute({ obligation_id: 'social:2026-12' })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/tax/packets'])
    assert.deepEqual(http.last.body, { obligation_id: 'social:2026-12' })
    assert.equal(result.ok, true)
    assert.equal(result.id, 'pkt_1')
    assert.equal(result.packet.status, 'ready')
    assert.match(result.text, /已生成申报包「社保缴费申报包」 · pkt_1 · 状态 ready · 系统 social/)
    assert.match(result.text, /2 个字段 · 2 个步骤 · 1 项确认/)
    assert.match(result.text, /备注：需 U 盾/)
    assert.match(result.text, /ai_ledger_packet_submit/)
    assertLossless(result)

    const missing = await tools.get('ai_ledger_packet_generate').execute({})
    assert.equal(missing.ok, false)
    assert.match(missing.message, /缺少必填参数 obligation_id/)
  })
})

test('ai_ledger_packet_submit posts without a body and points to receipt archive', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { ok: true, packet: { id: 'pkt_1', title: '社保缴费申报包', status: 'submitted', submitted_at: '2026-12-20T10:00:00+08:00' } }))
    const result = await tools.get('ai_ledger_packet_submit').execute({ packet_id: 'pkt_1' })
    assert.deepEqual([http.last.method, http.last.url], ['POST', `${BASE}/api/tax/packets/pkt_1/submit`])
    assert.equal(http.last.hasBody, false)
    assert.equal(http.last.headers, undefined)
    assert.equal(result.ok, true)
    assert.equal(result.packet.status, 'submitted')
    assert.match(result.text, /已标记为已提交（状态 submitted · 2026-12-20T10:00:00\+08:00）；对应义务已转为 doing/)
    assert.match(result.text, /ai_ledger_receipt_archive/)
    assertLossless(result)

    // Upstream business errors keep the service's error/code.
    http.on(jsonResponse(409, { error: '该申报包已归档回执', code: 'invalid_state' }))
    const failed = await tools.get('ai_ledger_packet_submit').execute({ packet_id: 'pkt_1' })
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'invalid_state')
    assert.equal(failed.error.status, 409)
    assert.equal(failed.message, '账房服务返回 HTTP 409：该申报包已归档回执')
    assert.equal(failed.text, failed.message)
    assertLossless(failed)
  })
})

test('ai_ledger_receipt_archive posts only the ReceiptInput keys that were given', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const receipt = { id: 'rcp_1', packet_id: 'pkt_1', obligation_id: 'social:2026-12', name: '社保缴费凭证', receipt_no: 'TEST-001', amount_cents: 201205, paid_at: '2026-12-20', filename: 'receipt.pdf', sha256: 'ff' }
    http.on(jsonResponse(200, { ok: true, receipt, packet: { id: 'pkt_1', title: '社保缴费申报包', status: 'archived' } }))
    const full = await tools.get('ai_ledger_receipt_archive').execute({
      packet_id: 'pkt_1', name: '社保缴费凭证', receipt_no: 'TEST-001', amount_cents: 201205, paid_at: '2026-12-20', note: '银行扣款', filename: 'receipt.pdf', mime: 'application/pdf', file_base64: 'JVBERI0=',
    })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/tax/packets/pkt_1/receipt'])
    assert.deepEqual(http.last.body, {
      name: '社保缴费凭证', receipt_no: 'TEST-001', amount_cents: 201205, paid_at: '2026-12-20', note: '银行扣款', filename: 'receipt.pdf', mime: 'application/pdf', file_base64: 'JVBERI0=',
    })
    assert.equal(full.ok, true)
    assert.equal(full.id, 'rcp_1')
    assert.equal(full.packet.status, 'archived')
    assert.match(full.text, /已归档回执「社保缴费凭证」 · 编号 TEST-001 · ¥2,012\.05 · 2026-12-20 · 附件 receipt\.pdf。/)
    assert.match(full.text, /对应义务已标记为 done/)
    assertLossless(full)

    http.on(jsonResponse(200, { ok: true, receipt: { id: 'rcp_2', name: '回执', amount_cents: 0 }, packet: { id: 'pkt_2', status: 'archived' } }))
    const minimal = await tools.get('ai_ledger_receipt_archive').execute({ packet_id: 'pkt_2' })
    assert.equal(http.last.url, `${BASE}/api/tax/packets/pkt_2/receipt`)
    assert.deepEqual(http.last.body, {})
    assert.equal(minimal.ok, true)

    const before = http.calls.length
    const badAmount = await tools.get('ai_ledger_receipt_archive').execute({ packet_id: 'pkt_2', amount_cents: 2012.05 })
    assert.equal(badAmount.ok, false)
    assert.match(badAmount.message, /amount_cents 必须是整数/)
    const missing = await tools.get('ai_ledger_receipt_archive').execute({})
    assert.match(missing.message, /缺少必填参数 packet_id/)
    assert.equal(http.calls.length, before)
  })
})

test('ai_ledger_obligation_mark posts status/note to the encoded id path', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { ok: true }))
    const result = await tools.get('ai_ledger_obligation_mark').execute({ id: 'books:2026-01', status: 'done', note: '已完成' })
    assert.deepEqual([http.last.method, http.last.url], ['POST', `${BASE}/api/obligations/books:2026-01`])
    assert.deepEqual(http.last.body, { status: 'done', note: '已完成' })
    assert.equal(result.ok, true)
    assert.equal(result.id, 'books:2026-01')
    assert.equal(result.status, 'done')
    assert.equal(result.text, '义务 books:2026-01 已标记为 done（已完成），备注：已完成')

    http.on(jsonResponse(200, { ok: true }))
    const bare = await tools.get('ai_ledger_obligation_mark').execute({ id: 'iit 2026', status: 'skipped' })
    assert.equal(http.last.url, `${BASE}/api/obligations/iit%202026`)
    assert.deepEqual(http.last.body, { status: 'skipped', note: '' })
    assert.match(bare.text, /已标记为 skipped（已跳过）$/)

    const before = http.calls.length
    const bad = await tools.get('ai_ledger_obligation_mark').execute({ id: 'x', status: 'finished' })
    assert.equal(bad.ok, false)
    assert.match(bad.message, /status 必须是 pending \/ doing \/ done \/ done_self \/ done_by_agency \/ agency_unverified \/ skipped 之一/)

    const noNote = await tools.get('ai_ledger_obligation_mark').execute({ id: 'x:2026-01', status: 'done' })
    assert.equal(noNote.ok, false)
    assert.equal(noNote.error.code, 'note_required')
    assert.match(noNote.message, /必须填写回执编号或办理说明/)
    const blankNote = await tools.get('ai_ledger_obligation_mark').execute({ id: 'x:2026-01', status: 'done', note: '   ' })
    assert.equal(blankNote.ok, false)
    assert.equal(blankNote.error.code, 'note_required')
    assert.equal(http.calls.length, before)

    http.on(jsonResponse(404, { error: '义务不存在', code: 'not_found' }))
    const absent = await tools.get('ai_ledger_obligation_mark').execute({ id: 'nope:2026-01', status: 'done', note: '测试回执' })
    assert.equal(absent.ok, false)
    assert.equal(absent.error.code, 'not_found')
    assert.equal(absent.error.status, 404)
    assert.equal(http.calls.length, before + 1)
  })
})

test('ai_ledger_flow_save posts the flow and ai_ledger_flow_delete deletes by system', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { ok: true, flow: { id: 'f1', system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '需短信验证', updated_at: '2026-12-01' } }))
    const saved = await tools.get('ai_ledger_flow_save').execute({ system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '需短信验证' })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/flows'])
    assert.deepEqual(http.last.body, { system: 'iit', name: '个税申报', url: 'https://etax.example', script: 'console.log(1)', note: '需短信验证' })
    assert.equal(saved.ok, true)
    assert.equal(saved.system, 'iit')
    assert.equal(saved.flow.id, 'f1')
    assert.match(saved.text, /已保存自动化脚本「个税申报」（iit，14 字符）/)
    assert.match(saved.text, /ai_ledger_flows（system=iit）/)

    http.on(jsonResponse(200, { ok: true, flow: { id: 'f2', system: 'vat', name: '增值税', url: 'https://etax.example', script: 'x' } }))
    const noNote = await tools.get('ai_ledger_flow_save').execute({ system: 'vat', name: '增值税', url: 'https://etax.example', script: 'x' })
    assert.equal(Object.hasOwn(http.last.body, 'note'), false)
    assert.equal(noNote.ok, true)

    const before = http.calls.length
    const missing = await tools.get('ai_ledger_flow_save').execute({ system: 'vat', name: '增值税', url: 'https://etax.example' })
    assert.match(missing.message, /缺少必填参数 script/)
    assert.equal(http.calls.length, before)

    http.on(jsonResponse(200, { ok: true }))
    const deleted = await tools.get('ai_ledger_flow_delete').execute({ system: 'iit' })
    assert.deepEqual([http.last.method, http.last.url], ['DELETE', `${BASE}/api/flows/iit`])
    assert.equal(http.last.hasBody, false)
    assert.equal(deleted.ok, true)
    assert.equal(deleted.system, 'iit')
    assert.equal(deleted.text, '已删除自动化脚本 iit')
    assertLossless(deleted)
  })
})

test('ai_ledger_tax_reconciliation lists and saves tax-type reconciliation rows', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const rec = {
      id: 'rec_1',
      period: '2026-12',
      tax_type: '增值税',
      plugin_amount_cents: 12000,
      accountant_amount_cents: 10000,
      diff_cents: 2000,
      note: '代账少报',
      created_at: '2026-12-22T10:00:00Z',
      updated_at: '2026-12-22T10:00:00Z',
    }
    http.on(jsonResponse(200, { reconciliations: [rec] }))
    const listed = await tools.get('ai_ledger_tax_reconciliation').execute({ action: 'list', period: '2026-12' })
    assert.deepEqual([http.last.method, http.last.path, http.last.search], ['GET', '/api/tax/reconciliations', { period: '2026-12' }])
    assert.equal(listed.ok, true)
    assert.equal(listed.count, 1)
    assert.equal(listed.reconciliations[0].diff_cents, 2000)
    assert.match(listed.text, /代账对账 · 2026-12（1 条）/)
    assert.match(listed.text, /¥120\.00/)
    assert.match(listed.text, /¥20\.00/)
    assertLossless(listed)

    http.on(jsonResponse(200, { reconciliations: [] }))
    const empty = await tools.get('ai_ledger_tax_reconciliation').execute({ action: 'list' })
    assert.deepEqual([http.last.method, http.last.path, http.last.search], ['GET', '/api/tax/reconciliations', {}])
    assert.match(empty.text, /还没有对账记录/)
    assertLossless(empty)

    http.on(jsonResponse(200, { ok: true, reconciliation: rec }))
    const saved = await tools.get('ai_ledger_tax_reconciliation').execute({
      action: 'save',
      period: '2026-12',
      tax_type: '增值税',
      plugin_amount_cents: 12000,
      accountant_amount_cents: 10000,
      note: '代账少报',
    })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/tax/reconciliations'])
    assert.deepEqual(http.last.body, {
      period: '2026-12',
      tax_type: '增值税',
      plugin_amount_cents: 12000,
      accountant_amount_cents: 10000,
      note: '代账少报',
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.reconciliation.id, 'rec_1')
    assert.equal(saved.id, 'rec_1')
    assert.match(saved.text, /已保存代账对账/)
    assert.match(saved.text, /不过账/)
    assertLossless(saved)

    // Without a note the key is omitted so the backend keeps the old note.
    http.on(jsonResponse(200, { ok: true, reconciliation: { ...rec, note: '代账少报' } }))
    const savedNoNote = await tools.get('ai_ledger_tax_reconciliation').execute({
      action: 'save',
      period: '2026-12',
      tax_type: '增值税',
      plugin_amount_cents: 13000,
      accountant_amount_cents: 10000,
    })
    assert.deepEqual(http.last.body, {
      period: '2026-12',
      tax_type: '增值税',
      plugin_amount_cents: 13000,
      accountant_amount_cents: 10000,
    })
    assert.equal(savedNoNote.ok, true)

    const before = http.calls.length
    const missing = await tools.get('ai_ledger_tax_reconciliation').execute({ action: 'save', tax_type: '增值税' })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /缺少必填参数 period/)
    const badAction = await tools.get('ai_ledger_tax_reconciliation').execute({ action: 'delete', id: 'rec_1' })
    assert.equal(badAction.ok, false)
    assert.equal(badAction.error.code, 'invalid_arguments')
    assert.equal(http.calls.length, before)
  })
})

test('ai_ledger_settlement lists, adds, imports and deletes platform settlements', async (t) => {
  await withTools({}, async ({ tools }) => {
    const http = mockFetch(t)
    const settlement = {
      id: 'stl_abc',
      platform: 'google-play',
      platform_name: 'Google Play',
      period: '2026-12',
      currency: 'USD',
      fx_rate: 7.1,
      gross: 100,
      commission: 10.65,
      tax: 0,
      net: 89.35,
      gross_cny_cents: 71000,
      commission_cny_cents: 756,
      tax_cny_cents: 0,
      net_cny_cents: 63439,
      warning: '',
      entry: { lines: [] },
      note: '12 月结算',
    }
    http.on(jsonResponse(200, { settlements: [settlement] }))
    const listed = await tools.get('ai_ledger_settlement').execute({ action: 'list', period: '2026-12' })
    assert.deepEqual([http.last.method, http.last.path, http.last.search], ['GET', '/api/settlements', { period: '2026-12' }])
    assert.equal(listed.ok, true)
    assert.equal(listed.count, 1)
    assert.equal(listed.settlements[0].net_cny_cents, 63439)
    assert.match(listed.text, /跨境结算 · 2026-12（1 条）/)
    assert.match(listed.text, /Google Play/)
    assert.match(listed.text, /¥634\.39/)
    assert.match(listed.text, /¥710\.00/)
    assertLossless(listed)

    http.on(jsonResponse(200, { settlements: [] }))
    const empty = await tools.get('ai_ledger_settlement').execute({ action: 'list' })
    assert.deepEqual([http.last.method, http.last.path, http.last.search], ['GET', '/api/settlements', {}])
    assert.match(empty.text, /还没有跨境结算记录/)
    assertLossless(empty)

    http.on(jsonResponse(200, { ok: true, settlement }))
    const added = await tools.get('ai_ledger_settlement').execute({
      action: 'add',
      period: '2026-12',
      platform: 'google-play',
      currency: 'USD',
      fx_rate: 7.1,
      gross: 100,
      commission: 10.65,
      tax: 0,
      net: 89.35,
      note: '12 月结算',
    })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/settlements'])
    assert.deepEqual(http.last.body, {
      period: '2026-12',
      platform: 'google-play',
      currency: 'USD',
      fx_rate: 7.1,
      gross: 100,
      commission: 10.65,
      tax: 0,
      net: 89.35,
      note: '12 月结算',
    })
    assert.equal(added.ok, true)
    assert.equal(added.settlement.id, 'stl_abc')
    assert.equal(added.id, 'stl_abc')
    assert.match(added.text, /已新增结算单 stl_abc/)
    assert.match(added.text, /不会入账/)
    assertLossless(added)

    http.on(jsonResponse(200, { ok: true, added: 2, skipped: 1, errors: ['第 3 条：fx_rate 必须大于 0'] }))
    const imported = await tools.get('ai_ledger_settlement').execute({
      action: 'import',
      format: 'json',
      text: '[{"period":"2026-12","fx_rate":7.1,"gross":100}]',
    })
    assert.deepEqual([http.last.method, http.last.path], ['POST', '/api/settlements/import'])
    assert.deepEqual(http.last.body, { format: 'json', text: '[{"period":"2026-12","fx_rate":7.1,"gross":100}]' })
    assert.equal(imported.ok, true)
    assert.equal(imported.added, 2)
    assert.equal(imported.skipped, 1)
    assert.deepEqual(imported.errors, ['第 3 条：fx_rate 必须大于 0'])
    assert.match(imported.text, /已导入跨境结算（json）：新增 2 条，跳过 1 条，错误 1 条/)
    assert.match(imported.text, /- 第 3 条：fx_rate 必须大于 0/)
    assertLossless(imported)

    // format defaults to csv.
    http.on(jsonResponse(200, { ok: true, added: 0, skipped: 0, errors: [] }))
    const csv = await tools.get('ai_ledger_settlement').execute({ action: 'import', text: 'period,fx_rate,gross\n2026-12,7.1,100' })
    assert.deepEqual(http.last.body, { format: 'csv', text: 'period,fx_rate,gross\n2026-12,7.1,100' })
    assert.equal(csv.ok, true)

    http.on(jsonResponse(200, { ok: true }))
    const deleted = await tools.get('ai_ledger_settlement').execute({ action: 'delete', id: 'stl_abc' })
    assert.deepEqual([http.last.method, http.last.path], ['DELETE', '/api/settlements/stl_abc'])
    assert.equal(http.last.hasBody, false)
    assert.equal(deleted.ok, true)
    assert.equal(deleted.id, 'stl_abc')
    assert.match(deleted.text, /已删除结算单 stl_abc/)
    assertLossless(deleted)

    const before = http.calls.length
    const noRate = await tools.get('ai_ledger_settlement').execute({ action: 'add', period: '2026-12' })
    assert.equal(noRate.ok, false)
    assert.match(noRate.message, /add 需要 fx_rate/)
    const badRate = await tools.get('ai_ledger_settlement').execute({ action: 'add', period: '2026-12', fx_rate: 0 })
    assert.equal(badRate.ok, false)
    assert.match(badRate.message, /fx_rate 必须大于 0/)
    const noText = await tools.get('ai_ledger_settlement').execute({ action: 'import', format: 'csv' })
    assert.equal(noText.ok, false)
    assert.match(noText.message, /缺少必填参数 text/)
    const noId = await tools.get('ai_ledger_settlement').execute({ action: 'delete' })
    assert.equal(noId.ok, false)
    assert.match(noId.message, /缺少必填参数 id/)
    const badAction = await tools.get('ai_ledger_settlement').execute({ action: 'confirm' })
    assert.equal(badAction.ok, false)
    assert.equal(badAction.error.code, 'invalid_arguments')
    assert.equal(http.calls.length, before)
  })
})

test('failures: unreachable service, timeouts, non-JSON errors and caller cancellation', async (t) => {
  await withTools({ timeoutMs: 40 }, async ({ tools }) => {
    const http = mockFetch(t)
    const health = tools.get('ai_ledger_status')

    // Service not running: ECONNREFUSED becomes ok=false with a hint.
    http.on(() => { throw networkError('ECONNREFUSED') })
    const down = await health.execute({})
    assert.equal(down.ok, false)
    assert.equal(down.error.code, 'unreachable')
    assert.match(down.message, /无法连接账房服务 http:\/\/127\.0\.0\.1:8790（ECONNREFUSED）/)
    assert.match(down.text, /账房服务可能尚未启动/)
    assert.equal(down.text.startsWith(down.message), true)
    assertLossless(down)

    // A 30s-style deadline aborts the request and reports `timeout`.
    http.on((call) => new Promise((_, reject) => {
      call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true })
    }))
    const slow = await health.execute({})
    assert.equal(slow.ok, false)
    assert.equal(slow.error.code, 'timeout')
    assert.match(slow.message, /请求账房服务超时（40 毫秒）：GET \/api\/health/)

    // Non-JSON error bodies are surfaced as text with an http_<status> code.
    http.on(textResponse(500, 'internal panic'))
    const panic = await health.execute({})
    assert.equal(panic.ok, false)
    assert.equal(panic.error.code, 'http_500')
    assert.equal(panic.error.status, 500)
    assert.match(panic.message, /HTTP 500：internal panic/)

    // Empty error body falls back to the status text.
    http.on(new Response('', { status: 503, statusText: 'Service Unavailable' }))
    const empty = await health.execute({})
    assert.equal(empty.error.code, 'http_503')
    assert.match(empty.message, /HTTP 503：Service Unavailable/)

    // An already-cancelled call rethrows the caller's reason before any request.
    const reason = new Error('user cancelled')
    const beforeCancel = http.calls.length
    await assert.rejects(health.execute({}, { signal: AbortSignal.abort(reason) }), (error) => error === reason)
    assert.equal(http.calls.length, beforeCancel)

    // Cancelling mid-flight aborts the in-memory fetch and still rethrows,
    // so the pipeline records a cancellation instead of a tool result.
    http.on((call) => new Promise((_, reject) => {
      call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true })
    }))
    const controller = new AbortController()
    const pending = health.execute({}, { signal: controller.signal })
    controller.abort(reason)
    await assert.rejects(pending, (error) => error === reason)
  })
})

test('config: baseUrl is normalised and every request goes to it', async (t) => {
  await withTools({ baseUrl: 'http://127.0.0.1:9999/' }, async ({ tools }) => {
    const http = mockFetch(t)
    http.on(jsonResponse(200, { service: 'ai-ledger' }))
    http.on(jsonResponse(200, { period: '2026-12' }))
    await tools.get('ai_ledger_status').execute({})
    assert.equal(http.calls[0].url, 'http://127.0.0.1:9999/api/health')
    assert.equal(http.calls[1].url, 'http://127.0.0.1:9999/api/dashboard')
  })
})

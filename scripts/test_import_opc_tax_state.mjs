// scripts/test_import_opc_tax_state.mjs
// 运行：node --test scripts/test_import_opc_tax_state.mjs
//
// 用本地临时 HTTP 假服务（按 docs/18 §5/§6 + lead 确认的 P3 迁移端点契约）验证：
//  - 映射：packets（fields/steps/checklist/status/去重）、receipts（元→分 + 附件）、flows、reconciliations、缺失义务
//  - 幂等：首次新增 6/8/2/3/1，二次全部跳过新增 0
//  - --dry-run 不发 POST、不写备份；--backup-dir 备份 state.json + files/
//  - --company-id 通过 X-Company-Id 传；不调用会改状态的 /api/tax/packets/{id}/receipt

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  yuanToCents,
  mapPacket,
  mapReceipt,
  mapFlow,
  mapReconciliation,
  mapStatusObligation,
  buildChecklist,
  runImport,
  parseArgs,
} from './import_opc_tax_state.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./import_opc_tax_state.mjs', import.meta.url));
const REAL_STATE = path.join(os.homedir(), '.dsh', 'storages', 'opc-tax', 'state.json');

function tmpDir(prefix = 'opc-migrate-') {
  // macOS 的 os.tmpdir() 可能是 /var（/private/var 的软链）；统一成 realpath 便于路径断言
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ───────────────────────────── 假 HTTP 服务（模拟 ai-ledger P3 迁移端点） ─────────────────────────────

async function startFakeServer(initial = {}, opts = {}) {
  const store = {
    packets: new Map((initial.packets || []).map((p) => [p.id, { ...p }])),
    receipts: new Map((initial.receipts || []).map((r) => [r.id, { ...r }])),
    flows: new Map((initial.flows || []).map((f) => [f.system, { ...f }])),
    recons: new Map((initial.reconciliations || []).map((r) => [`${r.period}|${r.tax_type}`, { ...r }])),
    obligations: new Map((initial.obligations || []).map((o) => [o.id, { ...o }])),
    payrollRuns: initial.payrollRuns || [],
    blobs: new Map(),
    seq: 1,
  };
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const method = req.method;
    const apiPath = u.pathname;
    const query = Object.fromEntries(u.searchParams);
    calls.push({ method, path: apiPath, query, headers: req.headers, body });

    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (opts.missingRoutes && opts.missingRoutes.includes(`${method} ${apiPath}`)) {
      return send(404, { error: 'not found', code: 'not_found' });
    }
    if (opts.failPostRoutes && opts.failPostRoutes.includes(`${method} ${apiPath}`)) {
      return send(500, { error: 'simulated failure', code: 'error' });
    }

    if (method === 'GET' && apiPath === '/api/health') {
      return send(200, { ok: true, service: 'ai-ledger', version: '0.1.0-test', shell: 'standalone' });
    }

    // ── packets ──
    if (method === 'GET' && apiPath === '/api/tax/packets') {
      return send(200, { packets: [...store.packets.values()] });
    }
    if (method === 'POST' && apiPath === '/api/tax/packets/import') {
      const dup =
        store.packets.get(body.id) ||
        [...store.packets.values()].find((p) => p.obligation_id && p.obligation_id === body.obligation_id);
      if (dup) return send(200, { ok: true, created: false, skipped: true, packet: dup });
      const p = { ...body };
      store.packets.set(p.id, p);
      return send(200, { ok: true, created: true, packet: p });
    }

    // ── receipts ──
    if (method === 'GET' && apiPath === '/api/receipts') {
      return send(200, { receipts: [...store.receipts.values()] });
    }
    if (method === 'POST' && apiPath === '/api/receipts') {
      if (store.receipts.has(body.id)) {
        return send(200, { ok: true, created: false, receipt: store.receipts.get(body.id) });
      }
      let doc_id = null;
      let sha = null;
      if (body.file_base64) {
        const bytes = Buffer.from(body.file_base64, 'base64');
        sha = sha256(bytes);
        doc_id = `doc_${sha.slice(0, 10)}`;
        if (!store.blobs.has(doc_id)) store.blobs.set(doc_id, bytes);
      }
      const rec = {
        id: body.id,
        packet_id: body.packet_id,
        obligation_id: body.obligation_id,
        name: body.name,
        receipt_no: body.receipt_no,
        amount_cents: body.amount_cents,
        paid_at: body.paid_at,
        note: body.note,
        doc_id,
        sha256: sha,
        filename: body.filename || null,
        created_at: '2026-12-22T00:00:00.000Z',
      };
      store.receipts.set(rec.id, rec);
      return send(200, { ok: true, created: true, receipt: rec });
    }

    // ── flows ──
    if (method === 'GET' && apiPath === '/api/flows') {
      return send(200, { flows: [...store.flows.values()] });
    }
    if (method === 'POST' && apiPath === '/api/flows') {
      if (store.flows.has(body.system)) {
        return send(200, { ok: true, created: false, flow: store.flows.get(body.system) });
      }
      const f = {
        id: body.id || `flow_${store.seq++}`,
        system: body.system,
        name: body.name,
        url: body.url || '',
        script: body.script || '',
        note: body.note || '',
        updated_at: body.updated_at || '2026-12-22T00:00:00.000Z',
      };
      store.flows.set(f.system, f);
      return send(200, { ok: true, created: true, flow: f });
    }

    // ── reconciliations ──
    if (method === 'GET' && apiPath === '/api/tax/reconciliations') {
      if (opts.requireReconciliationsPeriod && !query.period) {
        return send(400, { error: 'period 必填', code: 'invalid_arguments' });
      }
      const list = [...store.recons.values()]
        .filter((r) => !query.period || r.period === query.period)
        .map((r) => ({ ...r, diff_cents: r.plugin_amount_cents - r.accountant_amount_cents }));
      return send(200, { reconciliations: list });
    }
    if (method === 'POST' && apiPath === '/api/tax/reconciliations') {
      const key = `${body.period}|${body.tax_type}`;
      const existed = store.recons.has(key);
      const rec = {
        id: existed ? store.recons.get(key).id : `rec_${store.seq++}`,
        period: body.period,
        tax_type: body.tax_type,
        plugin_amount_cents: body.plugin_amount_cents,
        accountant_amount_cents: body.accountant_amount_cents,
        note: body.note || '',
        diff_cents: body.plugin_amount_cents - body.accountant_amount_cents,
      };
      store.recons.set(key, rec);
      return send(200, { ok: true, created: !existed, reconciliation: rec });
    }

    // ── obligations ──
    if (method === 'GET' && apiPath === '/api/obligations') {
      const period = query.period || '';
      if (!/^\d{4}-\d{2}$/.test(period)) {
        return send(422, { error: 'period 应为 YYYY-MM', code: 'invalid_arguments' });
      }
      const year = period.slice(0, 4);
      const q = `${year}Q${Math.ceil(Number(period.slice(5, 7)) / 3)}`;
      const obligations = [...store.obligations.values()].filter(
        (o) => o.period === period || o.period === q,
      );
      return send(200, { period, obligations, overdue: [], agency_unverified: [] });
    }
    if (method === 'POST' && apiPath === '/api/obligations/import-missing') {
      if (store.obligations.has(body.id)) {
        return send(200, { ok: true, created: false, id: body.id });
      }
      store.obligations.set(body.id, { ...body, is_manual_override: 1 });
      return send(200, { ok: true, created: true, id: body.id });
    }

    // ── payroll ──
    if (method === 'GET' && apiPath === '/api/payroll/runs') {
      return send(200, { runs: store.payrollRuns });
    }

    return send(404, { error: `unknown route ${method} ${apiPath}`, code: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    store,
    calls,
    postCalls: () => calls.filter((c) => c.method === 'POST'),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ───────────────────────────── 测试数据（按真实 state.json 形状构造） ─────────────────────────────

function makeFixture(rootDir) {
  const dir = path.join(rootDir, 'opc');
  const filesDir = path.join(dir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const packetSeeds = [
    ['pkt-1795653383988-h56q4', 'social:2026-12', '社保缴费（2026-12 月）', '2026-12', 'shenzhen-etax-social', 'ready', ''],
    ['pkt-1795653383996-m21g1', 'iit:2026-12', '个税申报（2026-11 月）', '2026-12', 'iit-client', 'ready', ''],
    ['pkt-1795653476412-ja7hx', 'social:2026-11', '社保缴费（2026-11 月）', '2026-11', 'shenzhen-etax-social', 'archived', '2026-11-02 已缴 1,984.45；11-06 补缴 1,662.00 另计'],
    ['pkt-1796959244737-pthm2', 'icr:2026', '工商年报（2026 年度）', '2027-06', 'gsxt', 'ready', ''],
    ['pkt-1796959244745-9rs0x', 'stamp-book:2026', '营业账簿印花税（2026 年度）', '2027-02', 'shenzhen-etax-stamp', 'ready', ''],
    ['pkt-1796959244752-kjz81', 'cit-annual:2026', '企业所得税汇算清缴（2026 年度）', '2027-05', 'shenzhen-etax-cit', 'ready', ''],
    ['pkt-1796959298984-uxyo9', 'books:2026-12', '记账与归档（2026-11 月）', '2026-12', 'manual', 'archived', '代账账套 2026-01~11（2026-12-11 导出）'],
  ];
  const packets = packetSeeds.map(([id, obligationId, title, period, system, status, note]) => ({
    id,
    obligationId,
    title,
    period,
    dueAt: '2026-12-25',
    system,
    systemName: '测试系统',
    url: 'https://example.test',
    steps: ['打开系统并登录', '核对所属期与金额', '提交后下载回执'],
    fields: [
      { label: '所属期', value: period },
      { label: '金额', value: '5000.00' },
    ],
    documents: [`${title} 相关工资表/发票/申报表`, '回执/申报表'],
    confirmPoints: ['提交前截图：所属期、金额、纳税人识别号', '提交后截图：回执编号/成功页'],
    receiptSpec: { type: 'pdf', name: '办理回执' },
    status,
    note,
    createdAt: '2026-11-26T00:36:23.988Z',
    updatedAt: '2026-11-26T00:39:30.986Z',
  }));

  const fileSpecs = [
    ['rcp-1796959298987-8mft', '代账账套 2026-11 · 利润表.pdf', 'rcpfile-rcp-1796959298987-8mft-利润表.pdf', '利润表.pdf', 'application/pdf', 'PDF 利润表 bytes\n'],
    ['rcp-1796959298991-338v', '代账账套 2026-11 · 资产负债表.pdf', 'rcpfile-rcp-1796959298991-338v-资产负债表.pdf', '资产负债表.pdf', 'application/pdf', 'PDF 资产负债表 bytes\n'],
    ['rcp-1796959298996-0tkr', '代账账套 2026-11 · 总账.pdf', 'rcpfile-rcp-1796959298996-0tkr-总账.pdf', '总账.pdf', 'application/pdf', 'PDF 总账 bytes\n'],
    ['rcp-1796959299001-1mia', '代账账套 2026-11 · 明细账.pdf', 'rcpfile-rcp-1796959299001-1mia-明细账.pdf', '明细账.pdf', 'application/pdf', 'PDF 明细账 bytes\n'],
    ['rcp-1796959299006-e198', '代账账套 2026-11 · 科目余额表.pdf', 'rcpfile-rcp-1796959299006-e198-科目余额表.pdf', '科目余额表.pdf', 'application/pdf', 'PDF 科目余额表 bytes\n'],
    ['rcp-1796959299009-th8k', '代账账套 2026-11 · 序时账.xls', 'rcpfile-rcp-1796959299009-th8k-序时账.xls', '序时账.xls', 'application/vnd.ms-excel', 'XLS 序时账 bytes\n'],
    ['rcp-1797324994000-iitx', '个税申报明细 2026年2-11月（自然人电子税务局导出）', 'rcpfile-rcp-1797324994000-iitx-个税申报明细-2026年2-11月.xlsx', '个税申报明细-2026年2-11月.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'XLSX 个税明细 bytes\n'],
  ];
  const fileBytes = new Map();
  for (const [, , fileId, , , content] of fileSpecs) {
    const buf = Buffer.from(content, 'utf8');
    fs.writeFileSync(path.join(filesDir, fileId), buf);
    fileBytes.set(fileId, buf);
  }

  const receipts = [
    {
      id: 'rcp-1795653570986-962d',
      packetId: 'pkt-1795653476412-ja7hx',
      obligationId: 'social:2026-11',
      name: '社保缴费凭证（2026-11）',
      type: 'pdf',
      number: '2026-11-1984.45',
      amount: 1984.45,
      paidAt: '2026-11-02',
      note: '2026-11-02 已缴 1,984.45；11-06 补缴 1,662.00 另计',
      createdAt: '2026-11-26T00:39:30.986Z',
    },
    ...fileSpecs.map(([id, name, fileId, filename, mime, content], i) => ({
      id,
      packetId: 'pkt-1796959298984-uxyo9',
      obligationId: 'books:2026-12',
      name,
      type: i === 5 ? 'xls' : i === 6 ? 'xlsx' : 'pdf',
      number: '',
      amount: 0,
      paidAt: i === 6 ? '2026-12-15' : '2026-11-30',
      note: i === 6 ? '新税务公司核对用：逐月申报收入/三险/累计数/已缴税额' : '代账账套 2026-01~11（2026-12-11 导出）',
      file: { id: fileId, name: filename, mime, size: Buffer.byteLength(content, 'utf8') },
      createdAt: '2026-12-11T03:21:38.987Z',
    })),
  ];

  const flows = [
    {
      id: 'flow-1797323954521-ekou',
      system: 'shenzhen-etax',
      name: '深圳电子税务局-企税申报更正入口',
      url: 'https://etax.shenzhen.chinatax.gov.cn:8443/loginb/',
      note: '登录→我要办税→申报更正与作废；提交前必须人工确认数字。',
      script: '// opc-tax flow 1\nconsole.log("etax");\n',
      updatedAt: '2026-12-16T09:13:27.081Z',
    },
    {
      id: 'flow-1797323968975-1yz2',
      system: 'iit-web',
      name: '个税扣缴端网页-单位申报记录查询',
      url: 'https://etax.chinatax.gov.cn/',
      note: '需用户登录自然人电子税务局；未登录 handOff。',
      script: '// opc-tax flow 2\nconsole.log("iit");\n',
      updatedAt: '2026-12-15T08:39:28.975Z',
    },
  ];

  const reconciliations = [
    { id: 'rec-book-vat-q4', period: '2026-11', taxType: '增值税', pluginAmount: 83.61, accountantAmount: 0, diff: 83.61, note: '账面应交增值税 83.61（Q4 未申报；申报期 2027-01）' },
    { id: 'rec-book-iit-2026-03', period: '2026-03', taxType: '个人所得税', pluginAmount: 103.05, accountantAmount: 103.05, diff: 0, note: '3 月工资个税，4 月缴纳' },
    { id: 'rec-book-stamp', period: '2026-06', taxType: '印花税', pluginAmount: 6.87, accountantAmount: 6.87, diff: 0, note: '实收资本追加至 125,000，应缴 15.63，已缴 6.87' },
  ];

  const statuses = {
    'iit:2026-11': { status: 'done', note: '2026-11-13 已申报 10 月个税（0 元）' },
    'social:2026-11': { status: 'done', note: '回执：社保缴费凭证（2026-11）' },
    'books:2026-11': { status: 'done', note: '代账账套 2026-11 已收到并导入（2026-12-11）' },
    'vat:2026Q3': { status: 'done', note: '专票 900.78；增值税 9.00 + 城建税 0.31' },
    'cit:2026Q3': { status: 'done', note: '应补退 0.00' },
    'fs:2026Q3': { status: 'done', note: '已随 Q3 申报报送' },
    'stamp:2026-06': { status: 'done', note: '2026-06-16 申报 6.87 元' },
    'social:2026-12': { status: 'done', note: '2026-12-03 标记完成，未见回执；请核对电子税务局 12 月社保缴费记录' },
    'iit:2026-12': { status: 'done', note: '已确认：11 月属期个税于 2026-12-03 经客户端正常申报' },
    'books:2026-12': { status: 'done', note: '回执：代账账套 2026-11 · 序时账.xls' },
  };

  const state = {
    version: 1,
    packets,
    receipts,
    flows,
    reconciliations,
    payrolls: {
      '2026-11': { month: '2026-11', gross: 5000, personalSI: 581.62, unitSI: 1402.83, iit: 0, net: 4418.38 },
      '2026-12': { month: '2026-12', gross: 5000, personalSI: 586.22, unitSI: 1425.83, iit: 0, net: 4413.78 },
    },
    statuses,
    settlements: [],
  };
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  // 迁移前 ai-ledger 基线：2 个申报包（social:2026-12 与 shareholder-loan:2026）、9 条已有义务、2 条工资
  const existingPacket1 = {
    id: 'pkt_b5bb10733f',
    obligation_id: 'social:2026-12',
    kind: 'social',
    period: '2026-12',
    title: '社保缴费（2026-12 月） · 申报包',
    status: 'ready',
    fields_json: { month: '2026-12' },
    steps_json: ['旧步骤'],
    checklist_json: [],
    notes: '',
    flow_system: 'social',
    created_at: '2026-12-18T20:14:44+08:00',
    updated_at: '2026-12-18T20:14:44+08:00',
  };
  const existingPacket2 = {
    id: 'pkt_d444c00703',
    obligation_id: 'shareholder-loan:2026',
    kind: 'shareholder-loan',
    period: '2026-12',
    title: '股东借款年末清理（2026） · 申报包',
    status: 'ready',
    fields_json: {},
    steps_json: [],
    checklist_json: [],
    notes: '',
    flow_system: null,
    created_at: '2026-12-18T20:14:44+08:00',
    updated_at: '2026-12-18T20:14:44+08:00',
  };
  const obligationSeeds = [
    ['iit:2026-11', 'iit', '2026-11'],
    ['social:2026-11', 'social', '2026-11'],
    ['books:2026-11', 'books', '2026-11'],
    ['vat:2026Q3', 'vat', '2026Q3'],
    ['cit:2026Q3', 'cit', '2026Q3'],
    ['fs:2026Q3', 'fs', '2026Q3'],
    ['social:2026-12', 'social', '2026-12'],
    ['iit:2026-12', 'iit', '2026-12'],
    ['books:2026-12', 'books', '2026-12'],
  ].map(([id, code, period]) => ({
    id,
    code,
    period,
    status: id === 'social:2026-12' ? 'done_self' : 'done_self',
    note: id === 'social:2026-12' ? '2026-12-03 标记完成，未见回执；请核对电子税务局 12 月社保缴费记录' : '已办',
  }));
  const remoteInitial = {
    packets: [existingPacket1, existingPacket2],
    receipts: [],
    flows: [],
    reconciliations: [],
    obligations: obligationSeeds,
    payrollRuns: [
      { id: 'prun_a', period: '2026-11', status: 'draft' },
      { id: 'prun_b', period: '2026-12', status: 'draft' },
    ],
  };

  return { dir, statePath, filesDir, state, fileBytes, remoteInitial, existingPacket1, existingPacket2, obligationSeeds };
}

// ───────────────────────────── 纯映射单测 ─────────────────────────────

test('映射：金额 元→分（含 0、负数、两位小数）', () => {
  assert.equal(yuanToCents(1984.45), 198445);
  assert.equal(yuanToCents(0), 0);
  assert.equal(yuanToCents(83.61), 8361);
  assert.equal(yuanToCents(103.05), 10305);
  assert.equal(yuanToCents(6.87), 687);
  assert.equal(yuanToCents(-55285.65), -5528565);
  assert.equal(yuanToCents('12.3'), 1230);
  assert.throws(() => yuanToCents('abc'), /不是有效数字/);
});

test('映射：packets 保留 id/status，fields[]→对象，steps[]，documents+confirmPoints+receiptSpec→checklist', () => {
  const root = tmpDir();
  try {
    const fx = makeFixture(root);
    const src = fx.state.packets[2]; // archived social:2026-11
    const body = mapPacket(src);
    assert.equal(body.id, src.id);
    assert.equal(body.obligation_id, 'social:2026-11');
    assert.equal(body.kind, 'social');
    assert.equal(body.status, 'archived');
    assert.equal(body.title, src.title);
    assert.equal(body.period, src.period);
    assert.equal(body.flow_system, src.system);
    assert.equal(body.notes, src.note);
    assert.deepEqual(body.fields_json, { 所属期: '2026-11', 金额: '5000.00' });
    assert.deepEqual(body.steps_json, src.steps);
    const checklist = body.checklist_json;
    assert.ok(Array.isArray(checklist));
    for (const d of src.documents) assert.ok(checklist.some((c) => c.kind === 'document' && c.item === d), `缺少 document: ${d}`);
    for (const c of src.confirmPoints) assert.ok(checklist.some((x) => x.kind === 'confirm_point' && x.item === c), `缺少 confirmPoint: ${c}`);
    const spec = checklist.find((c) => c.kind === 'receipt_spec');
    assert.ok(spec, '缺少 receiptSpec');
    assert.match(spec.item, /回执规格：办理回执（pdf）/);
    assert.deepEqual(spec.receipt_spec, src.receiptSpec);
    assert.equal(body.created_at, src.createdAt);
    assert.equal(body.updated_at, src.updatedAt);
    // 每个 item 都有可渲染的字符串
    for (const c of checklist) assert.equal(typeof c.item, 'string');

    assert.throws(() => mapPacket({ ...src, status: 'weird' }), /状态无法映射/);
    assert.throws(() => mapPacket({ ...src, id: '' }), /缺少 id/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('映射：receipts 元→分 + number→receipt_no + 读取附件 base64/大小校验', () => {
  const root = tmpDir();
  try {
    const fx = makeFixture(root);
    const noFile = fx.state.receipts[0];
    const m0 = mapReceipt(noFile, fx.filesDir);
    assert.equal(m0.body.id, noFile.id);
    assert.equal(m0.body.packet_id, 'pkt-1795653476412-ja7hx');
    assert.equal(m0.body.obligation_id, 'social:2026-11');
    assert.equal(m0.body.receipt_no, '2026-11-1984.45');
    assert.equal(m0.body.amount_cents, 198445);
    assert.equal(m0.body.paid_at, '2026-11-02');
    assert.equal(m0.body.file_base64, undefined);
    assert.equal(m0.fileInfo, null);

    const withFile = fx.state.receipts.find((r) => r.id === 'rcp-1796959298987-8mft');
    const m1 = mapReceipt(withFile, fx.filesDir);
    assert.equal(m1.body.amount_cents, 0);
    assert.equal(m1.body.filename, '利润表.pdf');
    assert.equal(m1.body.mime, 'application/pdf');
    const expected = fx.fileBytes.get(withFile.file.id);
    assert.equal(Buffer.from(m1.body.file_base64, 'base64').equals(expected), true);
    assert.equal(m1.fileInfo.size, expected.length);
    assert.equal(m1.fileInfo.sha256, sha256(expected));

    // 缺附件 → 报错（必须在写数据前失败）
    const missing = { ...withFile, file: { ...withFile.file, id: 'not-exist.pdf' } };
    assert.throws(() => mapReceipt(missing, fx.filesDir), /附件不存在或不可读/);
    // 大小不符 → 报错
    const wrongSize = { ...withFile, file: { ...withFile.file, size: 999999 } };
    assert.throws(() => mapReceipt(wrongSize, fx.filesDir), /附件大小不符/);
    // 附件 id 不允许路径穿越
    const traversal = { ...withFile, file: { ...withFile.file, id: '../state.json' } };
    assert.throws(() => mapReceipt(traversal, fx.filesDir), /附件 id 非法/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('映射：flows 保留 id/updated_at；reconciliations 元→分；缺失义务 stamp:2026-06', () => {
  const root = tmpDir();
  try {
    const fx = makeFixture(root);
    const f = mapFlow(fx.state.flows[0]);
    assert.equal(f.id, 'flow-1797323954521-ekou');
    assert.equal(f.system, 'shenzhen-etax');
    assert.equal(f.updated_at, '2026-12-16T09:13:27.081Z');
    assert.equal(f.name, fx.state.flows[0].name);
    assert.equal(f.script, fx.state.flows[0].script);

    const recs = fx.state.reconciliations.map(mapReconciliation);
    assert.deepEqual(
      recs.map((r) => [r.period, r.tax_type, r.plugin_amount_cents, r.accountant_amount_cents]),
      [
        ['2026-11', '增值税', 8361, 0],
        ['2026-03', '个人所得税', 10305, 10305],
        ['2026-06', '印花税', 687, 687],
      ],
    );
    assert.equal(recs[0].note, fx.state.reconciliations[0].note);

    const ob = mapStatusObligation('stamp:2026-06', fx.state.statuses['stamp:2026-06']);
    assert.equal(ob.id, 'stamp:2026-06');
    assert.equal(ob.code, 'stamp');
    assert.equal(ob.kind, 'monthly');
    assert.equal(ob.period, '2026-06');
    assert.match(ob.title, /印花税/);
    assert.equal(ob.status, 'done_self');
    assert.equal(ob.note, '2026-06-16 申报 6.87 元');
    assert.equal(ob.is_manual_override, true);
    assert.equal(ob.due_at, '2026-07-15');
    assert.equal(ob.system, '电子税务局 · 印花税');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildChecklist：空 documents/confirmPoints 不产生空项', () => {
  assert.deepEqual(buildChecklist({}), []);
  assert.deepEqual(buildChecklist({ documents: ['a', ''], confirmPoints: [], receiptSpec: null }), [
    { item: 'a', kind: 'document', done: false },
  ]);
});

// ───────────────────────────── 端到端（假服务） ─────────────────────────────

test('干跑：不调用任何 POST、不写备份，计数 6/8/2/3/1，跳过 1 个重复包 + 9 个已有义务 + 2 个工资', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial);
  try {
    const backupDir = path.join(root, 'should-not-exist');
    const summary = await runImport({
      statePath: fx.statePath,
      filesDir: fx.filesDir,
      baseUrl: srv.baseUrl,
      dryRun: true,
      backupDir,
      log: () => {},
    });
    assert.equal(summary.dry_run, true);
    assert.equal(summary.backup_dir, null);
    assert.equal(fs.existsSync(backupDir), false, 'dry-run 不应创建备份目录');
    assert.equal(srv.postCalls().length, 0, 'dry-run 不应发任何 POST');
    assert.deepEqual(summary.counts.packets, { source: 7, added: 0, skipped: 1, would_add: 6 });
    assert.deepEqual(summary.counts.receipts, { source: 8, added: 0, skipped: 0, would_add: 8, attachments: 7, attachments_added: 0 });
    assert.deepEqual(summary.counts.flows, { source: 2, added: 0, skipped: 0, would_add: 2 });
    assert.deepEqual(summary.counts.reconciliations, { source: 3, added: 0, skipped: 0, would_add: 3 });
    assert.deepEqual(summary.counts.obligations, { source: 10, added: 0, skipped: 9, would_add: 1 });
    assert.deepEqual(summary.counts.payrolls, { source: 2, added: 0, skipped: 2, would_add: 0, missing_in_target: [] });
    assert.equal(summary.counts.settlements.source, 0);
    assert.deepEqual(summary.added_ids.obligations, ['stamp:2026-06']);
    assert.deepEqual(summary.skipped.packets, [
      { id: 'pkt-1795653383988-h56q4', obligation_id: 'social:2026-12', reason: 'obligation_exists' },
    ]);
    // 远端未被改动
    assert.equal(srv.store.packets.size, 2);
    assert.equal(srv.store.receipts.size, 0);
    assert.equal(srv.store.flows.size, 0);
    assert.equal(srv.store.recons.size, 0);
    assert.equal(srv.store.obligations.has('stamp:2026-06'), false);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('真实迁移（假服务）：首次新增 6/8/2/3/1 + 7 附件，二次新增 0，状态不被改动，备份完整', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial);
  try {
    const backupDir = path.join(root, 'backup-1');
    const s1 = await runImport({
      statePath: fx.statePath,
      filesDir: fx.filesDir,
      baseUrl: srv.baseUrl,
      backupDir,
      log: () => {},
    });
    assert.equal(s1.dry_run, false);
    assert.equal(s1.backup_dir, backupDir);
    assert.equal(s1.counts.packets.added, 6);
    assert.equal(s1.counts.packets.skipped, 1);
    assert.equal(s1.counts.receipts.added, 8);
    assert.equal(s1.counts.receipts.attachments_added, 7);
    assert.equal(s1.counts.flows.added, 2);
    assert.equal(s1.counts.reconciliations.added, 3);
    assert.equal(s1.counts.obligations.added, 1);
    assert.equal(s1.counts.payrolls.added, 0);
    assert.equal(s1.total_added, 6 + 8 + 2 + 3 + 1);

    // 远端最终计数：packets 8（原 2 + 6）、receipts 8、flows 2、reconciliations 3、stamp:2026-06 存在
    assert.equal(srv.store.packets.size, 8);
    assert.equal(srv.store.receipts.size, 8);
    assert.equal(srv.store.flows.size, 2);
    assert.equal(srv.store.recons.size, 3);
    assert.ok(srv.store.obligations.has('stamp:2026-06'));
    const stamp = srv.store.obligations.get('stamp:2026-06');
    assert.equal(stamp.status, 'done_self');
    assert.equal(stamp.note, '2026-06-16 申报 6.87 元');
    assert.equal(stamp.is_manual_override, 1);

    // 原 2 个包保留、原包与已有义务状态不变
    assert.deepEqual(srv.store.packets.get('pkt_b5bb10733f'), fx.existingPacket1);
    assert.deepEqual(srv.store.packets.get('pkt_d444c00703'), fx.existingPacket2);
    const social12 = srv.store.obligations.get('social:2026-12');
    assert.equal(social12.status, 'done_self');
    assert.equal(social12.note, '2026-12-03 标记完成，未见回执；请核对电子税务局 12 月社保缴费记录');
    // 没有调用会改状态的归档接口/义务更新接口
    const mutating = srv.calls.filter(
      (c) =>
        c.method === 'POST' &&
        (/^\/api\/tax\/packets\/.+\/receipt$/.test(c.path) || (c.path.startsWith('/api/obligations/') && c.path !== '/api/obligations/import-missing')),
    );
    assert.deepEqual(mutating, [], '不应调用会改 packet/义务状态的接口');

    // 导入的包保留原 id 与映射内容
    const imported = srv.store.packets.get('pkt-1796959244745-9rs0x');
    assert.ok(imported, 'stamp-book 包应按原 id 导入');
    assert.equal(imported.obligation_id, 'stamp-book:2026');
    assert.equal(imported.status, 'ready');
    assert.equal(imported.fields_json['所属期'], '2027-02');
    assert.ok(imported.checklist_json.some((c) => c.kind === 'receipt_spec'));
    const importedArchived = srv.store.packets.get('pkt-1795653476412-ja7hx');
    assert.equal(importedArchived.status, 'archived');
    assert.equal(importedArchived.notes, '2026-11-02 已缴 1,984.45；11-06 补缴 1,662.00 另计');

    // 回执字段与附件字节
    const r0 = srv.store.receipts.get('rcp-1795653570986-962d');
    assert.equal(r0.receipt_no, '2026-11-1984.45');
    assert.equal(r0.amount_cents, 198445);
    assert.equal(r0.doc_id, null);
    let attached = 0;
    for (const src of fx.state.receipts.filter((r) => r.file)) {
      const got = srv.store.receipts.get(src.id);
      assert.ok(got, `回执 ${src.id} 未导入`);
      const bytes = fx.fileBytes.get(src.file.id);
      assert.equal(got.sha256, sha256(bytes), `回执 ${src.id} sha256 不一致`);
      assert.equal(got.filename, src.file.name);
      assert.equal(got.doc_id, `doc_${sha256(bytes).slice(0, 10)}`);
      assert.equal(srv.store.blobs.get(got.doc_id).equals(bytes), true, `回执 ${src.id} 附件字节不一致`);
      attached += 1;
    }
    assert.equal(attached, 7);
    assert.equal(srv.store.blobs.size, 7);

    // flows 保留原 id/updated_at；reconciliations 元→分
    const flow = srv.store.flows.get('shenzhen-etax');
    assert.equal(flow.id, 'flow-1797323954521-ekou');
    assert.equal(flow.updated_at, '2026-12-16T09:13:27.081Z');
    assert.equal(flow.script, fx.state.flows[0].script);
    const rec = srv.store.recons.get('2026-11|增值税');
    assert.equal(rec.plugin_amount_cents, 8361);
    assert.equal(rec.accountant_amount_cents, 0);
    assert.equal(rec.diff_cents, 8361);

    // 备份：state.json 字节一致 + files/ 7 个附件一致
    const bakState = fs.readFileSync(path.join(backupDir, 'state.json'));
    assert.equal(bakState.equals(fs.readFileSync(fx.statePath)), true);
    for (const [fileId, bytes] of fx.fileBytes) {
      assert.equal(fs.readFileSync(path.join(backupDir, 'files', fileId)).equals(bytes), true);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.file_count, 7);

    // 第二次运行：全部跳过，新增 0，不发任何 POST
    const postCountBefore = srv.postCalls().length;
    const s2 = await runImport({
      statePath: fx.statePath,
      filesDir: fx.filesDir,
      baseUrl: srv.baseUrl,
      backupDir: path.join(root, 'backup-2'),
      log: () => {},
    });
    assert.equal(s2.total_added, 0);
    assert.equal(s2.total_would_add, 0);
    assert.deepEqual(
      Object.fromEntries(Object.entries(s2.counts).map(([k, v]) => [k, [v.added, v.skipped, v.would_add]])),
      {
        packets: [0, 7, 0],
        obligations: [0, 10, 0],
        receipts: [0, 8, 0],
        flows: [0, 2, 0],
        reconciliations: [0, 3, 0],
        payrolls: [0, 2, 0],
        settlements: [0, 0, 0],
      },
    );
    assert.equal(srv.postCalls().length, postCountBefore, '二次运行不应再发 POST');
    assert.equal(srv.store.packets.size, 8);
    assert.equal(srv.store.receipts.size, 8);
    assert.equal(srv.store.flows.size, 2);
    assert.equal(srv.store.recons.size, 3);
    assert.equal(srv.store.obligations.size, 10);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reconciliations GET 必须带 period 时，回退逐期查询并正常去重', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial, { requireReconciliationsPeriod: true });
  try {
    const s1 = await runImport({
      statePath: fx.statePath,
      filesDir: fx.filesDir,
      baseUrl: srv.baseUrl,
      backupDir: path.join(root, 'b1'),
      log: () => {},
    });
    assert.equal(s1.counts.reconciliations.added, 3);
    const s2 = await runImport({
      statePath: fx.statePath,
      filesDir: fx.filesDir,
      baseUrl: srv.baseUrl,
      backupDir: path.join(root, 'b2'),
      log: () => {},
    });
    assert.equal(s2.counts.reconciliations.added, 0);
    assert.equal(s2.counts.reconciliations.skipped, 3);
    const getRecs = srv.calls.filter((c) => c.method === 'GET' && c.path === '/api/tax/reconciliations');
    assert.ok(getRecs.some((c) => c.query.period === '2026-11'));
    assert.ok(getRecs.some((c) => c.query.period === '2026-03'));
    assert.ok(getRecs.some((c) => c.query.period === '2026-06'));
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('缺少迁移端点时给出明确 API 缺失错误', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial, { missingRoutes: ['GET /api/tax/reconciliations'] });
  try {
    await assert.rejects(
      () =>
        runImport({
          statePath: fx.statePath,
          filesDir: fx.filesDir,
          baseUrl: srv.baseUrl,
          dryRun: true,
          log: () => {},
        }),
      (e) => /缺少 API：GET \/api\/tax\/reconciliations/.test(e.message) && e.apiMissing === true,
    );
    // 不应在报错前发任何 POST
    assert.equal(srv.postCalls().length, 0);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('附件缺失在写任何数据前失败（不会出现半迁移）', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial);
  try {
    fs.rmSync(path.join(fx.filesDir, fx.state.receipts[1].file.id));
    await assert.rejects(
      () =>
        runImport({
          statePath: fx.statePath,
          filesDir: fx.filesDir,
          baseUrl: srv.baseUrl,
          backupDir: path.join(root, 'b'),
          log: () => {},
        }),
      /附件不存在或不可读/,
    );
    assert.equal(srv.calls.length, 0, 'preflight 失败时不应发起任何网络请求/写入');
    assert.equal(srv.store.packets.size, 2);
    assert.equal(srv.store.receipts.size, 0);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ───────────────────────────── CLI ─────────────────────────────

test('CLI：--json/--dry-run/--company-id/默认 files 目录；非 dry-run 默认备份到 var/migration-backup/<ts>/', async () => {
  const root = tmpDir();
  const fx = makeFixture(root);
  const srv = await startFakeServer(fx.remoteInitial);
  try {
    // 1) dry-run + company-id + --json；不传 --files，验证默认 <state 目录>/files
    const dry = await execFileAsync(
      process.execPath,
      [SCRIPT, '--state', fx.statePath, '--base-url', srv.baseUrl, '--company-id', 'cmp_test', '--dry-run', '--json'],
      { cwd: root },
    );
    const drySummary = JSON.parse(dry.stdout);
    assert.equal(drySummary.ok, true);
    assert.equal(drySummary.dry_run, true);
    assert.equal(drySummary.company_id, 'cmp_test');
    assert.equal(drySummary.files_dir, fx.filesDir);
    assert.equal(drySummary.counts.packets.would_add, 6);
    assert.equal(drySummary.counts.receipts.would_add, 8);
    assert.equal(drySummary.counts.receipts.attachments, 7);
    assert.equal(drySummary.counts.obligations.would_add, 1);
    assert.equal(srv.postCalls().length, 0);
    assert.ok(srv.calls.every((c) => c.headers['x-company-id'] === 'cmp_test'), '所有请求都应带 X-Company-Id');
    assert.equal(fs.existsSync(path.join(root, 'var')), false, 'dry-run 不应创建 var/');

    // 2) 真实运行（不传 --backup-dir）→ 默认 var/migration-backup/<ts>/
    const run = await execFileAsync(
      process.execPath,
      [SCRIPT, '--state', fx.statePath, '--base-url', srv.baseUrl, '--company-id', 'cmp_test', '--json'],
      { cwd: root },
    );
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.total_added, 20);
    assert.ok(summary.backup_dir.startsWith(path.join(root, 'var', 'migration-backup') + path.sep), summary.backup_dir);
    assert.ok(fs.existsSync(path.join(summary.backup_dir, 'state.json')));
    assert.equal(fs.readdirSync(path.join(summary.backup_dir, 'files')).length, 7);
    assert.equal(srv.store.receipts.size, 8);
    assert.ok(srv.calls.filter((c) => c.method === 'POST').every((c) => c.headers['x-company-id'] === 'cmp_test'));

    // 3) 再跑一次 → 新增 0
    const again = await execFileAsync(
      process.execPath,
      [SCRIPT, '--state', fx.statePath, '--base-url', srv.baseUrl, '--company-id', 'cmp_test', '--json'],
      { cwd: root },
    );
    const againSummary = JSON.parse(again.stdout);
    assert.equal(againSummary.total_added, 0);
    assert.equal(againSummary.total_would_add, 0);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseArgs：参数解析、--key=value、未知参数报错', () => {
  const o = parseArgs(['--state', '/tmp/s.json', '--files=/tmp/f', '--base-url', 'http://x:1', '--company-id=c1', '--dry-run', '--json', '--backup-dir', '/tmp/b']);
  assert.equal(o.statePath, '/tmp/s.json');
  assert.equal(o.filesDir, '/tmp/f');
  assert.equal(o.baseUrl, 'http://x:1');
  assert.equal(o.companyId, 'c1');
  assert.equal(o.dryRun, true);
  assert.equal(o.json, true);
  assert.equal(o.backupDir, '/tmp/b');
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--state']), /需要一个值/);
});

test('真实 opc-tax state.json 干跑计数（只读；若本机没有该文件则跳过）', { skip: !fs.existsSync(REAL_STATE) }, async () => {
  const realFiles = path.join(path.dirname(REAL_STATE), 'files');
  const srv = await startFakeServer({
    packets: [
      { id: 'pkt_b5bb10733f', obligation_id: 'social:2026-12', status: 'ready', title: '社保缴费（2026-12 月） · 申报包' },
      { id: 'pkt_d444c00703', obligation_id: 'shareholder-loan:2026', status: 'ready', title: '股东借款年末清理（2026） · 申报包' },
    ],
    obligations: [
      ['iit:2026-11', '2026-11'],
      ['social:2026-11', '2026-11'],
      ['books:2026-11', '2026-11'],
      ['vat:2026Q3', '2026Q3'],
      ['cit:2026Q3', '2026Q3'],
      ['fs:2026Q3', '2026Q3'],
      ['social:2026-12', '2026-12'],
      ['iit:2026-12', '2026-12'],
      ['books:2026-12', '2026-12'],
    ].map(([id, period]) => ({ id, period, status: 'done_self', note: '已办' })),
    payrollRuns: [{ period: '2026-11' }, { period: '2026-12' }],
  });
  try {
    const summary = await runImport({
      statePath: REAL_STATE,
      filesDir: realFiles,
      baseUrl: srv.baseUrl,
      dryRun: true,
      log: () => {},
    });
    assert.equal(summary.counts.packets.source, 7);
    assert.equal(summary.counts.packets.would_add, 6);
    assert.equal(summary.counts.packets.skipped, 1);
    assert.equal(summary.counts.receipts.source, 8);
    assert.equal(summary.counts.receipts.would_add, 8);
    assert.equal(summary.counts.receipts.attachments, 7);
    assert.equal(summary.counts.flows.would_add, 2);
    assert.equal(summary.counts.reconciliations.would_add, 3);
    assert.equal(summary.counts.obligations.would_add, 1);
    assert.equal(summary.counts.obligations.skipped, 9);
    assert.deepEqual(summary.added_ids.obligations, ['stamp:2026-06']);
    assert.equal(srv.postCalls().length, 0);
  } finally {
    await srv.close();
  }
});

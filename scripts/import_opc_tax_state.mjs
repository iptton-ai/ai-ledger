#!/usr/bin/env node
// opc-tax → ai-ledger 数据迁移（docs/18 P3-7 / P3-8）
//
// 读取 ~/.dsh/storages/opc-tax/state.json + files/，按 docs/18 §6 映射后通过 HTTP API 幂等导入：
//   packets（按 obligation_id 去重）→ POST /api/tax/packets/import
//   receipts（含附件 base64）      → POST /api/receipts（不改 packet/义务状态）
//   flows                          → POST /api/flows（按 system 去重，不覆盖）
//   reconciliations（元→分）       → POST /api/tax/reconciliations
//   statuses 里 ai-ledger 缺的义务 → POST /api/obligations/import-missing
//   payrolls / settlements          → 跳过（已核对已有 / 源数据为空）
//
// 幂等：先 GET 现有列表按 id / obligation_id / period+tax_type / system 去重；服务端返回
// created:false 也记为 skipped。重复运行不会重复创建，也不会改已有记录。
//
// 用法见 --help；无第三方依赖（Node >= 18，内置 fetch）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const PACKET_STATUSES = new Set(['ready', 'submitted', 'archived']);
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8790';

export const USAGE = `用法：node scripts/import_opc_tax_state.mjs [选项]

选项：
  --state <path>        opc-tax state.json 路径（默认 ~/.dsh/storages/opc-tax/state.json）
  --files <dir>         附件目录（默认 <state 所在目录>/files）
  --base-url <url>      ai-ledger 内核地址（默认 ${DEFAULT_BASE_URL}）
  --company-id <id>     多公司账套 ID（作为 X-Company-Id 请求头；默认用内核默认公司）
  --dry-run             只读：打印将新增/跳过计数，不调用任何 POST、不写备份
  --backup-dir <dir>    备份目录（默认 var/migration-backup/<YYYYMMDD-HHMMSS>/）
  --json                机器可读输出：stdout 只输出最终 JSON，进度日志走 stderr
  -h, --help            显示本帮助

示例：
  node scripts/import_opc_tax_state.mjs --dry-run
  node scripts/import_opc_tax_state.mjs --base-url http://127.0.0.1:8791 --backup-dir var/qa-migrate/backup
`;

export class MigrationError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'MigrationError';
    Object.assign(this, extra);
  }
}

export class ApiError extends Error {
  constructor(method, apiPath, status, code, detail) {
    super(`${method} ${apiPath} → HTTP ${status}${code ? ` [${code}]` : ''}: ${detail}`);
    this.name = 'ApiError';
    this.method = method;
    this.path = apiPath;
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function yuanToCents(value, label = 'amount') {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value ?? 0);
  if (!Number.isFinite(n)) {
    throw new MigrationError(`${label} 不是有效数字：${JSON.stringify(value)}`);
  }
  return Math.sign(n) * Math.round(Math.abs(n) * 100);
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function defaultStatePath() {
  return path.join(os.homedir(), '.dsh', 'storages', 'opc-tax', 'state.json');
}

function localStamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function obligationCode(obligationId) {
  return String(obligationId || '').split(':')[0] || 'manual';
}

// ───────────────────────────── 纯映射（可单测） ─────────────────────────────

/** documents[] + confirmPoints[] + receiptSpec → checklist_json（[{item, kind, done}]） */
export function buildChecklist(packet) {
  const items = [];
  for (const d of packet.documents || []) {
    if (d === null || d === undefined || String(d).trim() === '') continue;
    items.push({ item: String(d), kind: 'document', done: false });
  }
  for (const c of packet.confirmPoints || []) {
    if (c === null || c === undefined || String(c).trim() === '') continue;
    items.push({ item: String(c), kind: 'confirm_point', done: false });
  }
  if (packet.receiptSpec && typeof packet.receiptSpec === 'object') {
    const name = packet.receiptSpec.name || '回执';
    const type = packet.receiptSpec.type ? `（${packet.receiptSpec.type}）` : '';
    items.push({
      item: `回执规格：${name}${type}`,
      kind: 'receipt_spec',
      done: false,
      receipt_spec: packet.receiptSpec,
    });
  }
  return items;
}

/** opc-tax packet → POST /api/tax/packets/import body（保留原 id，fields/steps/checklist 按 §6 映射） */
export function mapPacket(packet, nowIso = new Date().toISOString()) {
  if (!packet || typeof packet !== 'object') throw new MigrationError('packet 不是对象');
  const id = String(packet.id || '').trim();
  const obligationId = String(packet.obligationId || '').trim();
  if (!id) throw new MigrationError('packet 缺少 id');
  if (!obligationId) throw new MigrationError(`packet ${id} 缺少 obligationId`);
  const status = String(packet.status || 'ready');
  if (!PACKET_STATUSES.has(status)) {
    throw new MigrationError(`packet ${id} 状态无法映射：${JSON.stringify(packet.status)}（只支持 ready/submitted/archived）`);
  }
  const fields = {};
  for (const f of packet.fields || []) {
    if (!f || typeof f !== 'object') continue;
    const label = String(f.label ?? '').trim();
    if (!label) continue;
    fields[label] = f.value === undefined || f.value === null ? '' : f.value;
  }
  const steps = Array.isArray(packet.steps) ? packet.steps.map((s) => String(s)) : [];
  const createdAt = packet.createdAt || nowIso;
  const updatedAt = packet.updatedAt || packet.createdAt || nowIso;
  return {
    id,
    obligation_id: obligationId,
    kind: obligationCode(obligationId),
    period: String(packet.period || ''),
    title: String(packet.title || ''),
    status,
    fields_json: fields,
    steps_json: steps,
    checklist_json: buildChecklist(packet),
    notes: String(packet.note || ''),
    flow_system: packet.system ? String(packet.system) : null,
    created_at: createdAt,
    updated_at: updatedAt,
    submitted_at: packet.submittedAt || null,
  };
}

/**
 * opc-tax receipt → POST /api/receipts body。
 * 有 file 时读取 files/<file.id>，校验大小与 8MB 上限，base64 随 body 上传。
 * 返回 { body, fileInfo }；缺附件/大小不符直接抛错（在写任何数据之前 preflight）。
 */
export function mapReceipt(receipt, filesDir) {
  if (!receipt || typeof receipt !== 'object') throw new MigrationError('receipt 不是对象');
  const id = String(receipt.id || '').trim();
  if (!id) throw new MigrationError('receipt 缺少 id');
  const body = {
    id,
    packet_id: receipt.packetId || null,
    obligation_id: receipt.obligationId || null,
    name: String(receipt.name || '').trim() || id,
    receipt_no: String(receipt.number ?? ''),
    amount_cents: yuanToCents(receipt.amount ?? 0, `${id}.amount`),
    paid_at: receipt.paidAt || null,
    note: String(receipt.note ?? ''),
  };
  let fileInfo = null;
  if (receipt.file && typeof receipt.file === 'object') {
    const fileId = String(receipt.file.id || '').trim();
    if (!fileId) throw new MigrationError(`receipt ${id} 的 file 缺少 id`);
    if (fileId !== path.basename(fileId)) throw new MigrationError(`receipt ${id} 的附件 id 非法：${fileId}`);
    if (!filesDir) throw new MigrationError(`receipt ${id} 需要附件但未提供 --files 目录`);
    const filePath = path.join(filesDir, fileId);
    let bytes;
    try {
      bytes = fs.readFileSync(filePath);
    } catch (e) {
      throw new MigrationError(`receipt ${id} 的附件不存在或不可读：${filePath}（${e.code || e.message}）`);
    }
    if (bytes.length > MAX_FILE_BYTES) {
      throw new MigrationError(`receipt ${id} 的附件 ${bytes.length} 字节超过 8MB 上限`);
    }
    if (Number.isFinite(receipt.file.size) && bytes.length !== receipt.file.size) {
      throw new MigrationError(
        `receipt ${id} 的附件大小不符：state 记录 ${receipt.file.size} 字节，实际文件 ${bytes.length} 字节（${filePath}）`,
      );
    }
    const filename = String(receipt.file.name || path.basename(filePath));
    const mime = String(receipt.file.mime || 'application/octet-stream');
    fileInfo = {
      fileId,
      filePath,
      filename,
      mime,
      size: bytes.length,
      sha256: sha256Hex(bytes),
    };
    body.file_base64 = bytes.toString('base64');
    body.filename = filename;
    body.mime = mime;
  }
  return { body, fileInfo };
}

/** opc-tax flow → POST /api/flows body（保留 id/updatedAt；按 system 去重） */
export function mapFlow(flow) {
  if (!flow || typeof flow !== 'object') throw new MigrationError('flow 不是对象');
  const system = String(flow.system || '').trim();
  if (!system) throw new MigrationError('flow 缺少 system');
  return {
    id: flow.id || undefined,
    system,
    name: String(flow.name || system),
    url: String(flow.url || ''),
    script: String(flow.script || ''),
    note: String(flow.note || ''),
    updated_at: flow.updatedAt || undefined,
  };
}

/** opc-tax reconciliation → POST /api/tax/reconciliations body（元→分） */
export function mapReconciliation(rec) {
  if (!rec || typeof rec !== 'object') throw new MigrationError('reconciliation 不是对象');
  const period = String(rec.period || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new MigrationError(`reconciliation ${rec.id || ''} period 非法：${JSON.stringify(rec.period)}`);
  }
  const taxType = String(rec.taxType || '').trim();
  if (!taxType) throw new MigrationError(`reconciliation ${rec.id || ''} 缺少 taxType`);
  return {
    period,
    tax_type: taxType,
    plugin_amount_cents: yuanToCents(rec.pluginAmount ?? 0, `${rec.id || period}.pluginAmount`),
    accountant_amount_cents: yuanToCents(rec.accountantAmount ?? 0, `${rec.id || period}.accountantAmount`),
    note: String(rec.note || ''),
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function nextMonth(year, month) {
  return month === 12 ? [year + 1, 1] : [year, month + 1];
}

const OBLIGATION_TITLES = {
  iit: (p) => `个税申报（${p}）`,
  social: (p) => `社保缴费（${p}${/^\d{4}-\d{2}$/.test(p) ? ' 月' : ''}）`,
  books: (p) => `记账与归档（${p}${/^\d{4}-\d{2}$/.test(p) ? ' 月' : ''}）`,
  vat: (p) => `增值税及附加申报（${p}）`,
  cit: (p) => `企业所得税预缴（${p}）`,
  fs: (p) => `财务报表报送（${p}）`,
  stamp: (p) => `印花税申报（${p}）`,
  'stamp-book': (p) => `营业账簿印花税（${p}）`,
  icr: (p) => `工商年报（${p}）`,
  'social-declare': (p) => `社保年度缴费工资申报（${p}）`,
  'shareholder-loan': (p) => `股东借款年末清理（${p}）`,
  'cit-annual': (p) => `企业所得税汇算清缴（${p}）`,
  'iit-annual': (p) => `个人所得税汇算清缴（${p}）`,
  'special-deduction': (p) => `专项附加扣除信息确认（${p}）`,
};

const OBLIGATION_SYSTEMS = {
  iit: '自然人电子税务局（扣缴端）',
  social: '电子税务局 · 社保费',
  books: '人工办理',
  vat: '电子税务局',
  cit: '电子税务局',
  fs: '电子税务局',
  stamp: '电子税务局 · 印花税',
  'stamp-book': '电子税务局 · 印花税',
  icr: '国家企业信用信息公示系统',
  'social-declare': '电子税务局 · 社保费',
  'shareholder-loan': '人工办理',
  'cit-annual': '电子税务局 · 企业所得税汇算',
  'iit-annual': '个人所得税 APP',
  'special-deduction': '个人所得税 APP',
};

function defaultDueAt(code, period) {
  let m = /^(\d{4})-(\d{2})$/.exec(period);
  if (m) {
    const [y, mo] = nextMonth(Number(m[1]), Number(m[2]));
    if (code === 'social') return `${y}-${pad2(mo)}-25`;
    if (code === 'books') return `${y}-${pad2(mo)}-10`;
    return `${y}-${pad2(mo)}-15`;
  }
  m = /^(\d{4})Q([1-4])$/.exec(period);
  if (m) {
    const y = Number(m[1]);
    const q = Number(m[2]);
    const dueMonth = q === 4 ? 1 : q * 3 + 1;
    const dueYear = q === 4 ? y + 1 : y;
    return `${dueYear}-${pad2(dueMonth)}-15`;
  }
  return '';
}

/** opc-tax statuses[id] → POST /api/obligations/import-missing body（已有 id 服务端跳过） */
export function mapStatusObligation(id, statusObj, nowIso = new Date().toISOString()) {
  const key = String(id || '').trim();
  if (!key) throw new MigrationError('status 缺少 id');
  const [codeRaw, ...rest] = key.split(':');
  const code = codeRaw || 'manual';
  const period = rest.join(':');
  const kind = /^\d{4}-\d{2}$/.test(period) ? 'monthly' : /^\d{4}Q[1-4]$/.test(period) ? 'quarterly' : 'manual';
  const rawStatus = String(statusObj?.status || 'done');
  const status = rawStatus === 'done' ? 'done_self' : rawStatus;
  const note = String(statusObj?.note ?? '');
  const titleFn = OBLIGATION_TITLES[code];
  const title = titleFn ? titleFn(period) : `${code} 义务（${period}）`;
  return {
    id: key,
    code,
    kind,
    title,
    detail: `由 opc-tax 旧账套迁移补录的历史义务（原状态：${rawStatus}）。`,
    period,
    due_at: defaultDueAt(code, period),
    system: OBLIGATION_SYSTEMS[code] || '人工办理',
    evidence: '申报表',
    priority: 'P1',
    status,
    note,
    is_manual_override: true,
    source: 'opc-tax-migration',
    updated_at: statusObj?.updatedAt || nowIso,
  };
}

// ───────────────────────────── 源数据加载与校验 ─────────────────────────────

export function loadState(statePath) {
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (e) {
    throw new MigrationError(`读取 state.json 失败：${statePath}（${e.code || e.message}）`);
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch (e) {
    throw new MigrationError(`state.json 不是合法 JSON：${statePath}（${e.message}）`);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new MigrationError(`state.json 顶层必须是对象：${statePath}`);
  }
  for (const k of ['packets', 'receipts', 'flows', 'reconciliations']) {
    if (!Array.isArray(state[k])) {
      throw new MigrationError(`state.json 缺少数组字段 ${k}（当前：${typeof state[k]}）`);
    }
  }
  if (!state.statuses || typeof state.statuses !== 'object' || Array.isArray(state.statuses)) {
    throw new MigrationError('state.json 缺少对象字段 statuses');
  }
  return state;
}

// ───────────────────────────── HTTP 与备份 ─────────────────────────────

async function apiCall(ctx, method, apiPath, body) {
  const url = ctx.baseUrl + apiPath;
  const headers = { accept: 'application/json' };
  if (ctx.companyId) headers['x-company-id'] = ctx.companyId;
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await ctx.fetchImpl(url, init);
  } catch (e) {
    throw new MigrationError(`无法连接 ai-ledger 内核 ${ctx.baseUrl}（${method} ${apiPath}）：${e.message}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const code = json && typeof json === 'object' ? json.code || null : null;
    const message = json && typeof json === 'object' && json.error ? json.error : text || res.statusText || 'unknown error';
    throw new ApiError(method, apiPath, res.status, code, message);
  }
  return json;
}

/** 调已约定的 P3 端点；404/405 视为内核缺少该 API，给出明确提示。 */
async function apiCallRequired(ctx, method, apiPath, body) {
  try {
    return await apiCall(ctx, method, apiPath, body);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
      throw new MigrationError(
        `缺少 API：${method} ${apiPath}（内核未部署 P3 迁移端点或版本过旧）。${e.message}`,
        { cause: e, apiMissing: true },
      );
    }
    throw e;
  }
}

function assertArray(resp, key, apiPath) {
  if (!resp || !Array.isArray(resp[key])) {
    throw new MigrationError(`GET ${apiPath} 响应缺少 ${key} 数组（实际：${JSON.stringify(resp)?.slice(0, 200)}）`);
  }
  return resp[key];
}

async function fetchReconciliations(ctx) {
  const pathAll = '/api/tax/reconciliations';
  try {
    const resp = await apiCallRequired(ctx, 'GET', pathAll);
    return assertArray(resp, 'reconciliations', pathAll);
  } catch (e) {
    // 有的实现要求必须带 period：按源数据里出现的 period 逐个拉取后合并
    if (!(e instanceof ApiError) || e.status !== 400) throw e;
  }
  return null; // 由调用方按 period 回退
}

function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

export function makeBackup({ statePath, filesDir, backupDir, now = new Date() }) {
  const absBackup = path.resolve(backupDir);
  const absState = path.resolve(statePath);
  const absFiles = path.resolve(filesDir);
  if (absBackup === absFiles || absBackup === path.dirname(absState)) {
    throw new MigrationError(`--backup-dir 不能与源目录相同：${absBackup}`);
  }
  if (absBackup.startsWith(absFiles + path.sep)) {
    throw new MigrationError(`--backup-dir 不能位于 --files 目录内部：${absBackup}`);
  }
  fs.mkdirSync(absBackup, { recursive: true });
  const stateBytes = fs.readFileSync(absState);
  copyFileEnsure(absState, path.join(absBackup, 'state.json'));
  let fileCount = 0;
  if (fs.existsSync(absFiles) && fs.statSync(absFiles).isDirectory()) {
    const dstFiles = path.join(absBackup, 'files');
    fs.cpSync(absFiles, dstFiles, { recursive: true });
    fileCount = fs.readdirSync(absFiles, { withFileTypes: true }).filter((d) => d.isFile()).length;
  }
  const manifest = {
    created_at: now.toISOString(),
    source_state: absState,
    source_files: absFiles,
    state_bytes: stateBytes.length,
    state_sha256: sha256Hex(stateBytes),
    file_count: fileCount,
  };
  fs.writeFileSync(path.join(absBackup, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { backupDir: absBackup, manifest };
}

// ───────────────────────────── 主流程 ─────────────────────────────

function idToQueryPeriod(id) {
  const suffix = String(id).split(':').slice(1).join(':');
  if (/^\d{4}-\d{2}$/.test(suffix)) return suffix;
  const q = /^(\d{4})Q([1-4])$/.exec(suffix);
  if (q) return `${q[1]}-${pad2(Number(q[2]) * 3)}`;
  if (/^\d{4}$/.test(suffix)) return `${suffix}-12`;
  return null;
}

export async function runImport(options = {}) {
  const statePath = path.resolve(options.statePath || defaultStatePath());
  const filesDir = path.resolve(options.filesDir || path.join(path.dirname(statePath), 'files'));
  const baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const companyId = options.companyId ? String(options.companyId) : null;
  const dryRun = Boolean(options.dryRun);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const log = options.log || ((...a) => console.log(...a));
  const now = options.now ? new Date(options.now) : new Date();

  if (typeof fetchImpl !== 'function') throw new MigrationError('当前 Node 没有 fetch，请使用 Node >= 18');

  // 1) 读源数据 + 全量预映射（缺附件/非法字段在写任何数据前失败）
  const state = loadState(statePath);
  const nowIso = now.toISOString();
  const plannedPackets = state.packets.map((p) => mapPacket(p, nowIso));
  const plannedReceipts = state.receipts.map((r) => mapReceipt(r, filesDir));
  const plannedFlows = state.flows.map(mapFlow);
  const plannedRecons = state.reconciliations.map(mapReconciliation);
  const plannedStatuses = Object.entries(state.statuses).map(([id, st]) => ({
    id,
    body: mapStatusObligation(id, st, nowIso),
  }));
  const payrollMonths = Object.keys(state.payrolls || {});
  const settlementsCount = Array.isArray(state.settlements) ? state.settlements.length : 0;

  log(`[migrate] opc-tax → ai-ledger${dryRun ? '（dry-run，只读）' : ''}`);
  log(`[source] state=${statePath} files=${filesDir}`);
  log(
    `[source] packets=${plannedPackets.length} receipts=${plannedReceipts.length}（附件 ${
      plannedReceipts.filter((x) => x.fileInfo).length
    }） flows=${plannedFlows.length} reconciliations=${plannedRecons.length} statuses=${plannedStatuses.length} payrolls=${payrollMonths.length} settlements=${settlementsCount}`,
  );

  const ctx = { baseUrl, companyId, fetchImpl };

  // 2) 健康检查 + 现有远端数据（幂等去重依据）
  const health = await apiCall(ctx, 'GET', '/api/health');
  if (!health || health.ok !== true) {
    throw new MigrationError(`内核健康检查未通过：${JSON.stringify(health)?.slice(0, 200)}`);
  }
  log(`[health] ${health.service || 'ai-ledger'} ${health.version || ''} @ ${baseUrl}`);

  const packetsResp = await apiCallRequired(ctx, 'GET', '/api/tax/packets');
  const remotePackets = assertArray(packetsResp, 'packets', '/api/tax/packets');
  const receiptsResp = await apiCallRequired(ctx, 'GET', '/api/receipts');
  const remoteReceipts = assertArray(receiptsResp, 'receipts', '/api/receipts');
  const flowsResp = await apiCallRequired(ctx, 'GET', '/api/flows');
  const remoteFlows = assertArray(flowsResp, 'flows', '/api/flows');
  const payrollResp = await apiCall(ctx, 'GET', '/api/payroll/runs');
  const remoteRuns = payrollResp && Array.isArray(payrollResp.runs) ? payrollResp.runs : [];

  let remoteRecons = await fetchReconciliations(ctx);
  if (remoteRecons === null) {
    // 端点要求带 period：按源数据 period 逐个查
    remoteRecons = [];
    const seen = new Set();
    for (const rec of plannedRecons) {
      if (seen.has(rec.period)) continue;
      seen.add(rec.period);
      const p = `/api/tax/reconciliations?period=${encodeURIComponent(rec.period)}`;
      const resp = await apiCallRequired(ctx, 'GET', p);
      remoteRecons.push(...assertArray(resp, 'reconciliations', p));
    }
  }

  // 义务：按状态 id 推导查询账期（月度→当月；季度→季末月），合并 obligations/overdue/agency_unverified
  const remoteObligationIds = new Set();
  const obligationQueryPeriods = [...new Set(plannedStatuses.map((s) => idToQueryPeriod(s.id)).filter(Boolean))];
  for (const qp of obligationQueryPeriods) {
    const p = `/api/obligations?period=${encodeURIComponent(qp)}`;
    const resp = await apiCall(ctx, 'GET', p);
    for (const key of ['obligations', 'overdue', 'agency_unverified']) {
      for (const o of resp?.[key] || []) {
        if (o && o.id) remoteObligationIds.add(o.id);
      }
    }
  }

  // 3) 备份（非 dry-run；任何 POST 之前）
  let backup = null;
  if (!dryRun) {
    const backupDir = options.backupDir
      ? path.resolve(options.backupDir)
      : path.join(process.cwd(), 'var', 'migration-backup', localStamp(now));
    backup = makeBackup({ statePath, filesDir, backupDir, now });
    log(`[backup] ${backup.backupDir}（state.json ${backup.manifest.state_bytes} 字节 + files/ ${backup.manifest.file_count} 个文件）`);
  } else {
    log('[backup] dry-run：跳过备份（不写任何文件）');
  }

  const summary = {
    ok: true,
    dry_run: dryRun,
    base_url: baseUrl,
    company_id: companyId,
    state_path: statePath,
    files_dir: filesDir,
    backup_dir: backup ? backup.backupDir : null,
    server: { service: health.service || null, version: health.version || null },
    counts: {},
    added_ids: { packets: [], receipts: [], flows: [], reconciliations: [], obligations: [] },
    skipped: { packets: [], receipts: [], flows: [], reconciliations: [], obligations: [] },
  };

  // 4) packets（按 id / obligation_id 去重）
  {
    const existingIds = new Set(remotePackets.map((p) => p.id));
    const existingObls = new Set(remotePackets.map((p) => p.obligation_id).filter(Boolean));
    const seenObls = new Set();
    let added = 0;
    let skipped = 0;
    let wouldAdd = 0;
    for (const body of plannedPackets) {
      let reason = null;
      if (existingIds.has(body.id)) reason = 'id_exists';
      else if (existingObls.has(body.obligation_id)) reason = 'obligation_exists';
      else if (seenObls.has(body.obligation_id)) reason = 'duplicate_in_source';
      seenObls.add(body.obligation_id);
      if (reason) {
        skipped += 1;
        summary.skipped.packets.push({ id: body.id, obligation_id: body.obligation_id, reason });
        log(`[packets] skip ${body.id}（obligation ${body.obligation_id}：${reason}）`);
        continue;
      }
      wouldAdd += 1;
      if (dryRun) {
        summary.added_ids.packets.push(body.id);
        log(`[packets] would-add ${body.id}（${body.obligation_id}，${body.status}）`);
        continue;
      }
      const resp = await apiCallRequired(ctx, 'POST', '/api/tax/packets/import', body);
      if (resp && resp.created === false) {
        skipped += 1;
        summary.skipped.packets.push({ id: body.id, obligation_id: body.obligation_id, reason: 'server_skipped' });
        log(`[packets] skip ${body.id}（服务端返回 created:false）`);
      } else {
        added += 1;
        existingIds.add(body.id);
        existingObls.add(body.obligation_id);
        summary.added_ids.packets.push(body.id);
        log(`[packets] added ${body.id}（${body.obligation_id}，${body.status}）`);
      }
    }
    summary.counts.packets = { source: plannedPackets.length, added, skipped, would_add: wouldAdd };
  }

  // 5) obligations（只补 statuses 里 ai-ledger 缺的；已有跳过）
  {
    let added = 0;
    let skipped = 0;
    let wouldAdd = 0;
    for (const { id, body } of plannedStatuses) {
      if (remoteObligationIds.has(id)) {
        skipped += 1;
        summary.skipped.obligations.push({ id, reason: 'exists' });
        continue;
      }
      wouldAdd += 1;
      if (dryRun) {
        summary.added_ids.obligations.push(id);
        log(`[obligations] would-add ${id}（${body.title}，${body.status}）`);
        continue;
      }
      const resp = await apiCallRequired(ctx, 'POST', '/api/obligations/import-missing', body);
      if (resp && resp.created === false) {
        skipped += 1;
        summary.skipped.obligations.push({ id, reason: 'server_skipped' });
      } else {
        added += 1;
        remoteObligationIds.add(id);
        summary.added_ids.obligations.push(id);
        log(`[obligations] added ${id}（${body.title}，${body.status}）`);
      }
    }
    summary.counts.obligations = { source: plannedStatuses.length, added, skipped, would_add: wouldAdd };
  }

  // 6) receipts（按 id 去重；附件随 body 上传；不改 packet/义务状态）
  {
    const existingIds = new Set(remoteReceipts.map((r) => r.id));
    let added = 0;
    let skipped = 0;
    let wouldAdd = 0;
    let attachmentsAdded = 0;
    for (const { body, fileInfo } of plannedReceipts) {
      if (existingIds.has(body.id)) {
        skipped += 1;
        summary.skipped.receipts.push({ id: body.id, reason: 'id_exists' });
        continue;
      }
      wouldAdd += 1;
      if (dryRun) {
        summary.added_ids.receipts.push(body.id);
        log(`[receipts] would-add ${body.id}（${body.name}${fileInfo ? `，附件 ${fileInfo.filename} ${fileInfo.size}B` : '，无附件'}）`);
        continue;
      }
      const resp = await apiCallRequired(ctx, 'POST', '/api/receipts', body);
      if (resp && resp.created === false) {
        skipped += 1;
        summary.skipped.receipts.push({ id: body.id, reason: 'server_skipped' });
      } else {
        added += 1;
        if (fileInfo) attachmentsAdded += 1;
        existingIds.add(body.id);
        summary.added_ids.receipts.push(body.id);
        log(`[receipts] added ${body.id}（${body.name}${fileInfo ? `，附件 ${fileInfo.filename} ${fileInfo.size}B sha256=${fileInfo.sha256.slice(0, 12)}…` : ''}）`);
      }
    }
    summary.counts.receipts = {
      source: plannedReceipts.length,
      added,
      skipped,
      would_add: wouldAdd,
      attachments: plannedReceipts.filter((x) => x.fileInfo).length,
      attachments_added: attachmentsAdded,
    };
  }

  // 7) flows（按 system / id 去重，不覆盖已有）
  {
    const existingSystems = new Set(remoteFlows.map((f) => f.system));
    const existingIds = new Set(remoteFlows.map((f) => f.id).filter(Boolean));
    let added = 0;
    let skipped = 0;
    let wouldAdd = 0;
    for (const body of plannedFlows) {
      const reason = existingSystems.has(body.system) ? 'system_exists' : body.id && existingIds.has(body.id) ? 'id_exists' : null;
      if (reason) {
        skipped += 1;
        summary.skipped.flows.push({ id: body.id, system: body.system, reason });
        log(`[flows] skip ${body.system}（${reason}）`);
        continue;
      }
      wouldAdd += 1;
      if (dryRun) {
        summary.added_ids.flows.push(body.system);
        log(`[flows] would-add ${body.system}（${body.name}）`);
        continue;
      }
      const resp = await apiCallRequired(ctx, 'POST', '/api/flows', body);
      if (resp && resp.created === false) {
        skipped += 1;
        summary.skipped.flows.push({ id: body.id, system: body.system, reason: 'server_skipped' });
      } else {
        added += 1;
        existingSystems.add(body.system);
        if (body.id) existingIds.add(body.id);
        summary.added_ids.flows.push(body.system);
        log(`[flows] added ${body.system}（${body.name}）`);
      }
    }
    summary.counts.flows = { source: plannedFlows.length, added, skipped, would_add: wouldAdd };
  }

  // 8) reconciliations（按 period+tax_type 去重；POST 服务端 upsert，但重复运行跳过不覆盖）
  {
    const existingKeys = new Set(remoteRecons.map((r) => `${r.period}|${r.tax_type}`));
    let added = 0;
    let skipped = 0;
    let wouldAdd = 0;
    for (const body of plannedRecons) {
      const key = `${body.period}|${body.tax_type}`;
      if (existingKeys.has(key)) {
        skipped += 1;
        summary.skipped.reconciliations.push({ key, reason: 'exists' });
        continue;
      }
      wouldAdd += 1;
      if (dryRun) {
        summary.added_ids.reconciliations.push(key);
        log(`[reconciliations] would-add ${key}（plugin=${body.plugin_amount_cents} accountant=${body.accountant_amount_cents} 分）`);
        continue;
      }
      const resp = await apiCallRequired(ctx, 'POST', '/api/tax/reconciliations', body);
      if (resp && resp.created === false) {
        skipped += 1;
        summary.skipped.reconciliations.push({ key, reason: 'server_skipped' });
      } else {
        added += 1;
        existingKeys.add(key);
        summary.added_ids.reconciliations.push(key);
        log(`[reconciliations] added ${key}（diff=${body.plugin_amount_cents - body.accountant_amount_cents} 分）`);
      }
    }
    summary.counts.reconciliations = { source: plannedRecons.length, added, skipped, would_add: wouldAdd };
  }

  // 9) payrolls（已核对 ai-ledger 已有 2026-11/2026-12，跳过；缺失仅告警不导入）
  {
    const remoteMonths = new Set(remoteRuns.map((r) => r.period));
    const missing = payrollMonths.filter((m) => !remoteMonths.has(m));
    if (missing.length) {
      log(`[payrolls] 警告：ai-ledger 缺少工资月 ${missing.join(', ')}；本脚本不导入工资（§6 仅缺失才导入，暂无约定端点），请人工补录`);
    } else {
      log(`[payrolls] skip ${payrollMonths.length} 条（ai-ledger 已有 ${payrollMonths.join(', ')}）`);
    }
    summary.counts.payrolls = {
      source: payrollMonths.length,
      added: 0,
      skipped: payrollMonths.length,
      would_add: 0,
      missing_in_target: missing,
    };
  }

  // 10) settlements（源数据为空；能力由 P3-2 提供）
  summary.counts.settlements = { source: settlementsCount, added: 0, skipped: settlementsCount, would_add: 0 };
  if (settlementsCount > 0) {
    log(`[settlements] 警告：state.settlements 有 ${settlementsCount} 条，本脚本不导入跨境结算（源数据应已为空）`);
  }

  summary.total_added = Object.values(summary.counts).reduce((n, c) => n + (c.added || 0), 0);
  summary.total_would_add = Object.values(summary.counts).reduce((n, c) => n + (c.would_add || 0), 0);
  summary.total_skipped = Object.values(summary.counts).reduce((n, c) => n + (c.skipped || 0), 0);

  log(
    dryRun
      ? `[dry-run] 未写入任何数据；将新增 packets=${summary.counts.packets.would_add} receipts=${summary.counts.receipts.would_add} flows=${summary.counts.flows.would_add} reconciliations=${summary.counts.reconciliations.would_add} obligations=${summary.counts.obligations.would_add}；跳过 ${summary.total_skipped}`
      : `[done] 新增 ${summary.total_added} 条（packets ${summary.counts.packets.added} / receipts ${summary.counts.receipts.added} / flows ${summary.counts.flows.added} / reconciliations ${summary.counts.reconciliations.added} / obligations ${summary.counts.obligations.added}），跳过 ${summary.total_skipped} 条`,
  );
  return summary;
}

// ───────────────────────────── CLI ─────────────────────────────

export function parseArgs(argv) {
  const opts = { dryRun: false, json: false, help: false };
  const need = (flag, i) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw new MigrationError(`参数 ${flag} 需要一个值`);
    }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    let a = argv[i];
    let inline = null;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const val = (flag) => (inline !== null ? inline : need(flag, i++));
    switch (a) {
      case '--state':
        opts.statePath = val('--state');
        break;
      case '--files':
        opts.filesDir = val('--files');
        break;
      case '--base-url':
        opts.baseUrl = val('--base-url');
        break;
      case '--company-id':
        opts.companyId = val('--company-id');
        break;
      case '--backup-dir':
        opts.backupDir = val('--backup-dir');
        break;
      case '--dry-run':
        if (inline !== null) throw new MigrationError('--dry-run 不接受值');
        opts.dryRun = true;
        break;
      case '--json':
        if (inline !== null) throw new MigrationError('--json 不接受值');
        opts.json = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new MigrationError(`未知参数：${argv[i]}（用 --help 查看用法）`);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`[error] ${e.message}`);
    process.exitCode = 1;
    return null;
  }
  if (opts.help) {
    console.log(USAGE);
    return null;
  }
  const json = opts.json;
  const log = json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  try {
    const summary = await runImport({ ...opts, log });
    if (json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return summary;
  } catch (e) {
    console.error(`[error] ${e.message}`);
    if (json) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: e.message, code: e.code || null, api_missing: Boolean(e.apiMissing) }) + '\n',
      );
    }
    process.exitCode = 1;
    return null;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath && invokedPath === import.meta.url) {
  await main();
}

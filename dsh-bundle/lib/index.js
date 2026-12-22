// Host half of the dsh-ai-ledger bundle.
//
// Registers the `ai_ledger_*` agent tools that drive the AI 账房 HTTP service
// (Rust, default http://127.0.0.1:8790; plain JSON REST, snake_case fields,
// amounts in cents) and serves two Host routes for the Client shell:
//
//   POST /ai-ledger/start   spawn the service (detached) unless it is already up
//   GET  /ai-ledger/health  forwards /api/health so the shell can show status
//
// After apply() the Host probes the kernel, starts it when needed and waits
// for /api/health. Only the child it spawned itself is stopped on unload; an
// externally started kernel is always reused and left alone.
//
// Red line (docs/11 §4): nothing here posts to the ledger. Proposal confirm /
// reject / revise, voucher reversal and period close only happen on the website.
//
// Plugin row config (all optional):
//   { baseUrl, serverCommand, serverDir, serverCwd, staticDir, dataDir,
//     timeoutMs, minCoreVersion, startTimeoutMs, pollIntervalMs, autoStart }

import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['webServer', 'tools']

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const BUNDLE_DIR = path.resolve(MODULE_DIR, '..')
const REPO_ROOT = path.resolve(BUNDLE_DIR, '..')

const DEFAULT_BASE_URL = 'http://127.0.0.1:8790'
const DEFAULT_MIN_CORE_VERSION = '0.1.0'
const REQUEST_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 3_000
const START_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 250
const ROUTE_ROOT = '/ai-ledger'
const MAX_TABLE_ROWS = 30
const OBLIGATION_STATUSES = ['pending', 'doing', 'done', 'done_self', 'done_by_agency', 'agency_unverified', 'skipped']
const PACKET_STATUSES = ['ready', 'submitted', 'archived']
const CONFIDENCE_LEVELS = ['high', 'medium', 'low']

/** Packaged binary name for a platform/arch pair (matches scripts/package-dsh-plugin.mjs). */
export function binaryName(platform = process.platform, arch = process.arch) {
  return `ai-ledger-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
}

function isExecutable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the kernel command line.
 * Priority: config.serverCommand > env AI_LEDGER_SERVER_BIN > packaged
 * bin/ai-ledger-<platform>-<arch> > <repo>/target/release > <repo>/target/debug.
 */
export function resolveServerCommand(config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const env = options.env || process.env
  const bundleDir = options.bundleDir || BUNDLE_DIR
  const repoRoot = options.repoRoot || path.resolve(bundleDir, '..')
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  if (Array.isArray(cfg.serverCommand)) {
    const parts = cfg.serverCommand.map((part) => String(part)).filter((part) => part !== '')
    if (parts.length > 0) return parts
  }
  const envBin = optString(env.AI_LEDGER_SERVER_BIN)
  if (envBin) return [envBin]
  const exe = platform === 'win32' ? 'ai-ledger.exe' : 'ai-ledger'
  const candidates = [
    path.join(bundleDir, 'bin', binaryName(platform, arch)),
    path.join(repoRoot, 'target', 'release', exe),
    path.join(repoRoot, 'target', 'debug', exe),
  ]
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return [candidate]
  }
  // Nothing exists yet: point at the packaged path so the error is diagnostic.
  return [candidates[0]]
}

function defaultStaticDir(repoRoot = REPO_ROOT, bundleDir = BUNDLE_DIR) {
  const repoStatic = path.join(repoRoot, 'static')
  if (fs.existsSync(repoStatic)) return repoStatic
  return path.join(bundleDir, 'static')
}

function defaultDataDir(repoRoot = REPO_ROOT, env = process.env) {
  // Source checkout keeps the repo's own data/ (never moves the real ledger).
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml')) || fs.existsSync(path.join(repoRoot, 'data'))) {
    return path.join(repoRoot, 'data')
  }
  const dshHome = optString(env.DSH_HOME) || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'storages', 'ai-ledger', 'data')
}

/** Defaults derived from the plugin package location (never a hard-coded user path). */
export const DEFAULTS = Object.freeze({
  baseUrl: DEFAULT_BASE_URL,
  serverDir: REPO_ROOT,
  serverCommand: Object.freeze(resolveServerCommand({}, { env: {} })),
  staticDir: defaultStaticDir(),
  dataDir: defaultDataDir(REPO_ROOT, {}),
  timeoutMs: REQUEST_TIMEOUT_MS,
  minCoreVersion: DEFAULT_MIN_CORE_VERSION,
})

/** Resolve plugin row config + environment into concrete runtime options. */
export function resolveOptions(config = {}, deps = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const env = deps.env || process.env
  const bundleDir = deps.bundleDir || BUNDLE_DIR
  const repoRoot = deps.repoRoot || path.resolve(bundleDir, '..')
  let baseUrl = (optString(cfg.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '')
  let parsed = null
  try {
    parsed = new URL(baseUrl)
  } catch {
    baseUrl = DEFAULT_BASE_URL
    parsed = new URL(baseUrl)
  }
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  const serverCommand = resolveServerCommand(cfg, { env, bundleDir, repoRoot })
  const serverDir = optString(cfg.serverDir) || optString(cfg.serverCwd) || repoRoot
  const staticDir = optString(cfg.staticDir) || optString(env.AI_LEDGER_STATIC_DIR) || defaultStaticDir(repoRoot, bundleDir)
  const dataDir = optString(cfg.dataDir) || optString(env.AI_LEDGER_DATA_DIR) || optString(env.LEDGER_DATA_DIR) || defaultDataDir(repoRoot, env)
  const configuredTimeout = optInt(cfg.timeoutMs, 'timeoutMs')
  const timeoutMs = configuredTimeout !== undefined && configuredTimeout > 0 ? configuredTimeout : REQUEST_TIMEOUT_MS
  const configuredStartTimeout = optInt(cfg.startTimeoutMs, 'startTimeoutMs')
  const startTimeoutMs = configuredStartTimeout !== undefined && configuredStartTimeout > 0 ? configuredStartTimeout : START_TIMEOUT_MS
  const configuredPoll = optInt(cfg.pollIntervalMs, 'pollIntervalMs')
  const pollIntervalMs = configuredPoll !== undefined && configuredPoll > 0 ? configuredPoll : POLL_INTERVAL_MS
  const minCoreVersion = optString(cfg.minCoreVersion) || DEFAULT_MIN_CORE_VERSION
  const autoStartRaw = cfg.autoStart !== undefined ? cfg.autoStart : env.AI_LEDGER_AUTOSTART
  const autoStart = !(autoStartRaw === false || autoStartRaw === 'false' || autoStartRaw === '0' || autoStartRaw === 0)
  const childEnv = {
    ...env,
    AI_LEDGER_DATA_DIR: dataDir,
    AI_LEDGER_STATIC_DIR: staticDir,
    AI_LEDGER_SHELL: 'dsh',
    AI_LEDGER_PORT: String(port),
  }
  return { baseUrl, port, serverCommand, serverDir, timeoutMs, staticDir, dataDir, minCoreVersion, startTimeoutMs, pollIntervalMs, autoStart, childEnv }
}

function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = value.trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  return { core: [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)], pre: match[4] || '' }
}

/** Compare two semver-like versions; returns -1 / 0 / 1, or null when unparsable. */
export function compareVersions(a, b) {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1
  }
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre < pb.pre ? -1 : 1
}

/** Version handshake: is the kernel version at least minVersion? */
export function isVersionCompatible(version, minVersion) {
  if (!minVersion) return true
  const cmp = compareVersions(version, minVersion)
  return cmp !== null && cmp >= 0
}

// ---------------------------------------------------------------------------
// Errors and small pure helpers (no I/O)
// ---------------------------------------------------------------------------

/** A failure that should reach the model as `{ ok: false, message, error }`. */
class LedgerError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'LedgerError'
    this.code = code
    Object.assign(this, extra)
  }
}

/**
 * Deep copy that drops `undefined` properties and normalizes -0, so the value
 * is lossless JSON (the tool pipeline rejects anything else).
 */
function prune(value) {
  if (Array.isArray(value)) return value.map((item) => prune(item))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = prune(item)
    }
    return out
  }
  if (typeof value === 'number' && Object.is(value, -0)) return 0
  return value
}

function success(text, fields = {}) {
  return prune({ ok: true, text, ...fields })
}

function failure(error) {
  const code = typeof (error && error.code) === 'string' ? error.code : 'error'
  const message = String((error && error.message) || error)
  const out = { ok: false, message, text: message, error: { message, code } }
  if (Number.isInteger(error && error.status)) out.error.status = error.status
  if (code === 'unreachable') {
    out.text = `${message}\n账房服务可能尚未启动：请在账房 App 里点「启动」拉起服务，或稍后重试。`
  }
  return prune(out)
}

/** Trimmed non-empty string, else undefined. */
function optString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Integer (cents, limits) from a number or numeric string, else undefined. */
function optInt(value, name) {
  if (value === undefined || value === null || value === '') return undefined
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\s*-?\d+\s*$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(n)) {
    throw new LedgerError('invalid_arguments', `${name} 必须是整数（金额单位是分），收到：${JSON.stringify(value) ?? String(value)}`)
  }
  return n
}

/** Finite number (amounts in major units, exchange rates) from a number or numeric string. */
function optNumber(value, name) {
  if (value === undefined || value === null || value === '') return undefined
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) {
    throw new LedgerError('invalid_arguments', `${name} 必须是数字，收到：${JSON.stringify(value) ?? String(value)}`)
  }
  return n
}

function needString(value, name) {
  const text = optString(value)
  if (text === undefined) throw new LedgerError('invalid_arguments', `缺少必填参数 ${name}`)
  return text
}

/** Query string with only the provided params: `{ a: 1, b: undefined }` → `?a=1`. */
function queryString(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

/** Path segment encoding that keeps `:` literal (ids look like `iit:2026-12`). */
function encodePath(value) {
  return encodeURIComponent(String(value)).replace(/%3A/gi, ':')
}

function causeCode(error) {
  const cause = error && error.cause
  return String((cause && (cause.code || cause.errno)) || (error && error.code) || (error && error.name) || 'ECONNREFUSED')
}

// ---------------------------------------------------------------------------
// Text rendering (Markdown; keep it short, the structured fields carry the data)
// ---------------------------------------------------------------------------

function yuan(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—'
  const text = (Math.abs(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${cents < 0 ? '-' : ''}¥${text}`
}

function cell(value) {
  if (value === undefined || value === null || value === '') return '—'
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** `cell()` after `clip()`: empty values still render as `—`. */
function clipCell(value, max) {
  return cell(clip(value, max))
}

function table(headers, rows) {
  const esc = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s*\r?\n\s*/g, ' ')
  return [
    `| ${headers.map(esc).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(esc).join(' | ')} |`),
  ].join('\n')
}

function renderTable(headers, items, rowOf, emptyText = '— 没有记录') {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return emptyText
  const shown = list.slice(0, MAX_TABLE_ROWS)
  const out = [table(headers, shown.map(rowOf))]
  if (list.length > shown.length) out.push(`…还有 ${list.length - shown.length} 条未显示（完整数据见结构化字段）`)
  return out.join('\n')
}

function yesNo(value) {
  return value ? '是' : '否'
}

// ---------------------------------------------------------------------------
// Schema fragments (the Harness enforces a small JSON Schema subset:
// type / properties / required / additionalProperties / items / enum / const)
// ---------------------------------------------------------------------------

/** `{ schema, render }` for `ctx.tools.register()`; extra fields stay allowed. */
function toolOutput(properties = {}) {
  return {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', description: '请求是否成功' },
        text: { type: 'string', description: '给人读的 Markdown 摘要；列表类工具只列关键列' },
        message: { type: 'string', description: '失败原因（成功时省略）' },
        error: {
          type: 'object',
          properties: {
            message: { type: 'string', description: '失败原因' },
            code: {
              type: 'string',
              description: 'unreachable（服务未启动）/ timeout / invalid_arguments，或账房返回的 code（如 guard_blocked、period_closed、invalid_state）',
            },
            status: { type: 'integer', description: '账房返回的 HTTP 状态码' },
          },
        },
        ...properties,
      },
      required: ['ok', 'text'],
    },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  }
}

/** Annotation-only node: any JSON value. */
function any(description) {
  return { description }
}

const str = (description) => ({ type: 'string', description })
const bool = (description) => ({ type: 'boolean', description })
const int = (description) => ({ type: 'integer', description })
const periodParam = () => ({ type: 'string', description: '期间 YYYY-MM（可选；省略为当前期间）' })
const listing = (field) => ({
  count: { type: 'integer', description: '条数' },
  [field]: { type: 'array', description: '完整记录（字段见 ai-ledger docs/03）', items: any('一条记录') },
})
const objectParams = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx, config, deps = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const options = resolveOptions(cfg, deps)
  const { baseUrl, serverCommand: command, serverDir: cwd, staticDir, dataDir, timeoutMs, minCoreVersion, startTimeoutMs, pollIntervalMs, autoStart, childEnv } = options
  const spawnFn = deps.spawn || spawn
  const fetchFn = typeof deps.fetch === 'function' ? deps.fetch : (...args) => globalThis.fetch(...args)

  // ---- REST client -------------------------------------------------------

  /**
   * Call the ledger service. HTTP errors carry the body's `error`/`code`;
   * network failures and the 30s deadline become `unreachable`/`timeout`.
   * The caller's `exec.signal` is forwarded so a cancelled tool call stops waiting.
   */
  const companyScope = new AsyncLocalStorage()
  async function request(method, path, { query, body, signal, companyId } = {}) {
    if (signal && signal.aborted) throw signal.reason
    const cid = optString(companyId) || optString(companyScope.getStore())
    let targetPath = path
    if (cid && path.startsWith('/api/') && !path.startsWith('/api/agency/') && !path.startsWith('/api/c/') && path !== '/api/health') {
      targetPath = `/api/c/${encodePath(cid)}/${path.slice('/api/'.length)}`
    }
    const url = `${baseUrl}${targetPath}${queryString(query)}`
    const headers = {}
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (cid && !path.startsWith('/api/agency/') && path !== '/api/health') headers['x-company-id'] = cid
    const hasHeaders = Object.keys(headers).length > 0
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('timeout'))
    }, timeoutMs)
    const onAbort = () => controller.abort(signal.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      let res
      try {
        res = await fetchFn(url, {
          method,
          signal: controller.signal,
          headers: hasHeaders ? headers : undefined,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      } catch (error) {
        if (timedOut) {
          const budget = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} 秒` : `${timeoutMs} 毫秒`
          throw new LedgerError('timeout', `请求账房服务超时（${budget}）：${method} ${targetPath}`)
        }
        if (signal && signal.aborted) throw error
        throw new LedgerError('unreachable', `无法连接账房服务 ${baseUrl}（${causeCode(error)}）`)
      }
      const echoCid = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-company-id') : null
      if (cid && echoCid && echoCid !== cid) {
        throw new LedgerError('company_mismatch', `防串账拦截：请求公司 ${cid}，但服务响应公司 ${echoCid}`)
      }
      const raw = await res.text()
      let json = null
      try {
        json = raw === '' ? null : JSON.parse(raw)
      } catch {
        json = null
      }
      if (!res.ok) {
        const message = (json && typeof json.error === 'string' && json.error) || clip(raw, 300) || res.statusText
        const code = (json && typeof json.code === 'string' && json.code) || `http_${res.status}`
        throw new LedgerError(code, `账房服务返回 HTTP ${res.status}：${message}`, { status: res.status, body: json })
      }
      return json
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  /** Wrap `run` so LedgerError becomes `{ ok: false, ... }`; anything else is a bug and rethrows. */
  function tool(name, description, parameters, run, output = {}) {
  const GLOBAL_ONLY_TOOLS = new Set([
    'ai_ledger_list_companies',
    'ai_ledger_agency_overview',
    'ai_ledger_agency_review_queue',
  ])
  const finalParams = (!GLOBAL_ONLY_TOOLS.has(name) && parameters && parameters.type === 'object' && parameters.properties && !Object.hasOwn(parameters.properties, 'company_id'))
      ? {
          ...parameters,
          properties: {
            ...parameters.properties,
            company_id: str('公司 ID（留空则操作默认公司；多公司场景请先调 ai_ledger_list_companies 确认，严禁传错公司）'),
          },
        }
      : parameters
    return {
      name,
      description,
      parameters: finalParams,
      output: toolOutput(output),
      async execute(args, exec) {
        try {
          const safeArgs = args && typeof args === 'object' ? args : {}
          const scopedCid = GLOBAL_ONLY_TOOLS.has(name) ? undefined : optString(safeArgs.company_id)
          const res = await companyScope.run(scopedCid, () => run(safeArgs, { signal: exec && exec.signal }))
          if (scopedCid && res && res.ok && typeof res.text === 'string' && !res.text.includes(scopedCid)) {
            res.text = `[公司 ${scopedCid}] ${res.text}`
          }
          return res
        } catch (error) {
          if (error instanceof LedgerError) return failure(error)
          throw error
        }
      },
    }
  }

  // ---- Read-only tools ---------------------------------------------------

  const statusTool = tool(
    'ai_ledger_status',
    '查看 AI 账房运行状态与某期间的看板：服务版本、AI 模式、现金、本月/上月利润、本年累计、应缴税费、待确认提案数、试算是否平衡、下一项义务与简报。只读，不改账。',
    objectParams({ period: periodParam() }),
    async (a, { signal }) => {
      const period = optString(a.period)
      const health = await request('GET', '/api/health', { signal })
      const dashboard = await request('GET', '/api/dashboard', { query: { period }, signal })
      const pending = dashboard.pending_count
        ?? (Array.isArray(dashboard.pending_proposals) ? dashboard.pending_proposals.length : undefined)
      const lines = [
        'AI 账房 · 运行中',
        `服务：${cell(health.service ?? 'ai-ledger')} ${cell(health.version)} · AI 模式 ${cell(health.ai_mode)}${health.model ? `（${health.model}）` : ''} · 凭证 ${cell(health.vouchers)} 张 · 提示词 ${cell(health.prompt_version)}`,
        '',
        `期间 ${cell(dashboard.period)}${dashboard.as_of ? `（截至 ${dashboard.as_of}）` : ''}`,
        `- 现金：${yuan(dashboard.cash_cents)}`,
        `- 本月利润：${yuan(dashboard.month_profit_cents)}（上月 ${yuan(dashboard.prev_month_profit_cents)}；本年累计 ${yuan(dashboard.ytd_profit_cents)}）`,
        `- 应缴税费：${yuan(dashboard.tax_due_cents)} · 本季销售额 ${yuan(dashboard.quarter_sales_cents)}${typeof dashboard.quarter_remaining_cents === 'number' ? `（距小规模季度免税额度还有 ${yuan(dashboard.quarter_remaining_cents)}）` : ''}`,
        `- 凭证：已过账 ${cell(dashboard.posted_count)} · 已冲销 ${cell(dashboard.reversed_count)} · 试算平衡：${yesNo(dashboard.balance_sheet_balanced)}`,
        `- 待确认提案：${cell(pending)}`,
      ]
      if (dashboard.briefing) lines.push('', `简报：${dashboard.briefing}`)
      const next = dashboard.next_obligation
      if (next) {
        lines.push(`下一项义务：${cell(next.title ?? next.code)} · 截止 ${cell(next.due_at)}${next.priority ? ` · ${next.priority}` : ''}${next.status ? ` · ${next.status}` : ''}`)
      }
      return success(lines.join('\n'), {
        period: dashboard.period,
        health,
        dashboard,
      })
    },
    {
      period: str('看板期间 YYYY-MM'),
      health: any('GET /api/health 的响应：service / version / vouchers / ai_mode / model / prompt_version'),
      dashboard: any('GET /api/dashboard 的响应：cash_cents / month_profit_cents / tax_due_cents / pending_proposals / recent_vouchers / next_obligation / briefing'),
    },
  )

  const statementsTool = tool(
    'ai_ledger_statements',
    '查看某期间的利润表、资产负债表、现金流量表与试算平衡（含本年累计与上月利润）。金额单位为分。只读。',
    objectParams({ period: periodParam() }),
    async (a, { signal }) => {
      const period = optString(a.period)
      const data = await request('GET', '/api/statements', { query: { period }, signal })
      const income = data.income_statement || {}
      const balance = data.balance_sheet || {}
      const cash = data.cash_flow || {}
      const trial = data.trial_balance || {}
      const lines = [
        `三表与试算 · ${cell(data.period ?? period)}`,
        `利润表：营业收入 ${yuan(income.operating_revenue_cents)} · 营业成本 ${yuan(income.operating_cost_cents)} · 利润总额 ${yuan(income.total_profit_cents)} · 净利润 ${yuan(income.net_profit_cents)}`,
        `资产负债表（截至 ${cell(balance.as_of)}）：资产 ${yuan(balance.asset_total_cents)} · 负债 ${yuan(balance.liability_total_cents)} · 权益 ${yuan(balance.equity_total_cents)} · 平衡：${yesNo(balance.balanced)}`,
        `现金流量表：流入 ${yuan(cash.inflows_cents)} · 流出 ${yuan(cash.outflows_cents)} · 净额 ${yuan(cash.net_cents)}`,
        `试算平衡（截至 ${cell(trial.as_of)}）：借方 ${yuan(trial.total_debit_cents)} · 贷方 ${yuan(trial.total_credit_cents)} · 平衡：${yesNo(trial.balanced)}`,
        `本年累计净利润：${yuan(data.ytd_net_profit_cents)}`,
      ]
      if (data.prev_income_statement) {
        lines.push(`上月（${cell(data.prev_period)}）净利润：${yuan(data.prev_income_statement.net_profit_cents)}`)
      }
      return success(lines.join('\n'), {
        period: data.period,
        statements: data,
      })
    },
    {
      period: str('期间 YYYY-MM'),
      statements: any('GET /api/statements 的响应：income_statement / balance_sheet / cash_flow / trial_balance / ytd_net_profit_cents / prev_income_statement'),
    },
  )

  const vouchersTool = tool(
    'ai_ledger_vouchers',
    '列出凭证（含分录）。可按期间过滤、限制条数（服务端默认 100、最多 500）。金额单位为分。只读。',
    objectParams({
      period: periodParam(),
      limit: { type: 'integer', description: '最多返回条数（可选，默认 100，最大 500）' },
    }),
    async (a, { signal }) => {
      const period = optString(a.period)
      const limit = optInt(a.limit, 'limit')
      const data = await request('GET', '/api/vouchers', { query: { period, limit }, signal })
      const vouchers = Array.isArray(data.vouchers) ? data.vouchers : []
      const text = [
        `凭证列表 · ${period ?? '全部期间'}（${data.count ?? vouchers.length} 张）`,
        '',
        renderTable(
          ['日期', '凭证号', '摘要', '借方合计', '状态'],
          vouchers,
          (v) => [
            cell(v.date),
            cell(v.no),
            clipCell(v.summary, 40),
            yuan((Array.isArray(v.lines) ? v.lines : []).reduce((sum, line) => sum + (Number(line.debit_cents) || 0), 0)),
            cell(v.status),
          ],
        ),
      ].join('\n')
      return success(text, { period, count: data.count ?? vouchers.length, vouchers })
    },
    { period: str('期间 YYYY-MM；省略时为 undefined'), ...listing('vouchers') },
  )

  const accountLedgerTool = tool(
    'ai_ledger_account_ledger',
    '查看某科目的明细账：期初余额、逐笔发生额与余额、期末余额。科目代码如 1002.01（银行存款—微众银行）、5602（管理费用）。金额单位为分。只读。',
    objectParams({ code: str('科目代码，如 1002.01、2221、5602'), period: periodParam() }, ['code']),
    async (a, { signal }) => {
      const code = needString(a.code, 'code')
      const period = optString(a.period)
      const data = await request('GET', '/api/account-ledger', { query: { code, period }, signal })
      const rows = Array.isArray(data.rows) ? data.rows : []
      const debit = rows.reduce((sum, row) => sum + (Number(row.debit_cents) || 0), 0)
      const credit = rows.reduce((sum, row) => sum + (Number(row.credit_cents) || 0), 0)
      const text = [
        `科目 ${cell(data.code ?? code)} 明细账 · ${cell(data.period ?? period)}`,
        `期初 ${yuan(data.opening_cents)} · 本期借方 ${yuan(debit)} · 本期贷方 ${yuan(credit)} · 期末 ${yuan(data.closing_cents)}（${rows.length} 笔）`,
        '',
        renderTable(
          ['日期', '凭证号', '摘要', '借方', '贷方', '余额'],
          rows,
          (row) => [cell(row.date), cell(row.no), clipCell(row.summary, 30), row.debit_cents > 0 ? yuan(row.debit_cents) : '', row.credit_cents > 0 ? yuan(row.credit_cents) : '', yuan(row.balance_cents)],
          '— 本期没有发生额',
        ),
      ].join('\n')
      return success(text, { code: data.code ?? code, period: data.period, ledger: data })
    },
    {
      code: str('科目代码'),
      period: str('期间 YYYY-MM'),
      ledger: any('GET /api/account-ledger 的响应：opening_cents / rows / closing_cents'),
    },
  )

  const taxSummaryTool = tool(
    'ai_ledger_tax_summary',
    '查看某期间的税务估算：季度销售额与增值税及附加、企业所得税、印花税、应缴合计、义务日历与政策依据；可传入专票/未开票销售额（分）重算。这是估算，不等于申报表。只读。',
    objectParams({
      period: periodParam(),
      special_cents: { type: 'integer', description: '本季专票销售额（不含税，分；可选）' },
      unissued_cents: { type: 'integer', description: '本季未开票销售额（不含税，分；可选）' },
    }),
    async (a, { signal }) => {
      const period = optString(a.period)
      const specialCents = optInt(a.special_cents, 'special_cents')
      const unissuedCents = optInt(a.unissued_cents, 'unissued_cents')
      const data = await request('GET', '/api/tax/summary', {
        query: { period, special_cents: specialCents, unissued_cents: unissuedCents },
        signal,
      })
      const vat = data.vat || {}
      const cit = data.cit || {}
      const stamp = data.stamp || {}
      const obligations = Array.isArray(data.obligations) ? data.obligations : []
      const lines = [
        `税务估算 · ${cell(data.period ?? period)}（季度 ${cell(data.quarter)}）`,
        `- 季度销售额：${yuan(data.sales_cents)}（普票 ${yuan(data.general_cents)} · 专票 ${yuan(data.special_cents)} · 未开票 ${yuan(data.unissued_cents)}）`,
        `- 增值税及附加：${yuan(vat.total_tax_cents)}（增值税 ${yuan(vat.vat_cents)} · 城建税 ${yuan(vat.city_tax_cents)} · 教育费附加 ${yuan(vat.surtax_cents)}）· 免征 ${yuan(vat.exempt_cents)} · 是否超过免税额度：${yesNo(vat.over_threshold)}`,
        `- 企业所得税：${yuan(cit.tax_cents)}（应纳税所得额 ${yuan(cit.taxable_cents)}）`,
        `- 印花税：${yuan(stamp.total_cents)}（实收资本 ${yuan(stamp.capital_stamp_cents)} · 合同 ${yuan(stamp.contract_stamp_cents)}）`,
        `- 本期应缴合计：${yuan(data.tax_due_cents)} · 本年累计利润：${yuan(data.ytd_profit_cents)}`,
      ]
      if (Array.isArray(vat.notes) && vat.notes.length > 0) lines.push('', '增值税说明：', ...vat.notes.map((note) => `- ${note}`))
      if (Array.isArray(cit.notes) && cit.notes.length > 0) lines.push('', '企税说明：', ...cit.notes.map((note) => `- ${note}`))
      lines.push('', `义务（${obligations.length} 项）：`)
      lines.push(renderTable(
        ['截止', '义务', '期间', '状态', '优先级', '系统'],
        obligations,
        (o) => [cell(o.due_at), cell(o.title), cell(o.period), cell(o.status), cell(o.priority), clipCell(o.system, 24)],
      ))
      if (Array.isArray(data.notes) && data.notes.length > 0) lines.push('', '说明：', ...data.notes.map((note) => `- ${note}`))
      return success(lines.join('\n'), { period: data.period, tax_due_cents: data.tax_due_cents, summary: data })
    },
    {
      period: str('期间 YYYY-MM'),
      tax_due_cents: { type: 'integer', description: '本期应缴合计（分）' },
      summary: any('GET /api/tax/summary 的响应：vat / cit / stamp / obligations / policies / notes'),
    },
  )

  const obligationsTool = tool(
    'ai_ledger_obligations',
    '查看某期间的申报与合规义务日历（当期、本季、上月、年度），含截止日、状态、优先级、所需证据与备注。只读。',
    objectParams({ period: periodParam() }),
    async (a, { signal }) => {
      const period = optString(a.period)
      const data = await request('GET', '/api/obligations', { query: { period }, signal })
      const obligations = Array.isArray(data.obligations) ? data.obligations : []
      const open = obligations.filter((o) => o.status !== 'done' && o.status !== 'skipped').length
      const text = [
        `义务日历 · ${cell(period ?? '当前期间')}（${obligations.length} 项，未完成 ${open} 项）`,
        '',
        renderTable(
          ['截止', '义务', '期间', '状态', '优先级', '系统', '备注'],
          obligations,
          (o) => [cell(o.due_at), cell(o.title), cell(o.period), cell(o.status), cell(o.priority), clipCell(o.system, 20), clipCell(o.note, 24)],
        ),
      ].join('\n')
      return success(text, { period, count: obligations.length, obligations })
    },
    { period: str('期间 YYYY-MM；省略时为 undefined'), ...listing('obligations') },
  )

  const policiesTool = tool(
    'ai_ledger_policies',
    '查看税收/会计政策库：文号、条款、有效期、适用地区与纳税人类型、摘要。可按关键词搜索。只读。',
    objectParams({ q: str('搜索关键词（可选；匹配主题/标题/文号/条款）') }),
    async (a, { signal }) => {
      const q = optString(a.q)
      const data = await request('GET', '/api/policies', { query: { q }, signal })
      const policies = Array.isArray(data.policies) ? data.policies : []
      const text = [
        `政策库${q ? ` · 搜索「${q}」` : ''}（${policies.length} 条）`,
        '',
        renderTable(
          ['主题', '文号', '标题', '生效', '有效期至', '地区', '适用'],
          policies,
          (p) => [cell(p.topic), cell(p.doc_no), clipCell(p.title, 36), cell(p.effective_from), cell(p.effective_to), cell(p.region), cell(p.taxpayer_type)],
        ),
      ].join('\n')
      return success(text, { q, count: policies.length, policies })
    },
    { q: str('搜索关键词；省略时为 undefined'), ...listing('policies') },
  )

  const invoicesTool = tool(
    'ai_ledger_invoices',
    '查看已归档的电子发票列表：发票号、类型、日期、销方、金额/税额/价税合计（分）、解析与查验状态、是否已入账。只读。',
    objectParams({}),
    async (_a, { signal }) => {
      const data = await request('GET', '/api/invoices', { signal })
      const invoices = Array.isArray(data.invoices) ? data.invoices : []
      const text = [
        `发票列表（${invoices.length} 张）`,
        '',
        renderTable(
          ['发票号', '类型', '日期', '销方', '金额', '税额', '价税合计', '状态', '查验'],
          invoices,
          (inv) => [
            cell(inv.invoice_no),
            cell(inv.invoice_type),
            cell(inv.invoice_date),
            clipCell(inv.seller, 20),
            yuan(inv.amount_cents),
            yuan(inv.tax_cents),
            yuan(inv.total_cents),
            cell(inv.status),
            cell(inv.verify_status),
          ],
        ),
      ].join('\n')
      return success(text, { count: invoices.length, invoices })
    },
    listing('invoices'),
  )

  const packetsTool = tool(
    'ai_ledger_packets',
    '列出申报包（填报任务：要填字段、步骤、确认点、回执规格）。可按状态（ready/submitted/archived，本地过滤）或义务 id（服务端过滤）筛选。只读。',
    objectParams({
      status: { type: 'string', enum: [...PACKET_STATUSES], description: '按状态过滤（可选）' },
      obligation_id: str('按义务 id 过滤（可选，如 social:2026-12）'),
    }),
    async (a, { signal }) => {
      const status = optString(a.status)
      const obligationId = optString(a.obligation_id)
      const data = await request('GET', '/api/tax/packets', { query: { obligation_id: obligationId }, signal })
      const all = Array.isArray(data.packets) ? data.packets : []
      const packets = status ? all.filter((p) => p.status === status) : all
      const scope = `${status ? ` · 状态 ${status}` : ''}${obligationId ? ` · 义务 ${obligationId}` : ''}`
      const text = [
        `申报包${scope}（${packets.length} 个${status && all.length !== packets.length ? `，共 ${all.length} 个` : ''}）`,
        '',
        renderTable(
          ['id', '标题', '期间', '状态', '义务', '系统'],
          packets,
          (p) => [cell(p.id), clipCell(p.title, 30), cell(p.period), cell(p.status), cell(p.obligation_id), cell(p.flow_system)],
        ),
      ].join('\n')
      return success(text, { status, obligation_id: obligationId, count: packets.length, packets })
    },
    {
      status: str('状态过滤条件；省略时为 undefined'),
      obligation_id: str('义务 id 过滤条件；省略时为 undefined'),
      ...listing('packets'),
    },
  )

  const receiptsTool = tool(
    'ai_ledger_receipts',
    '查看已归档的申报回执（缴款凭证等）：名称、编号、金额、日期、所属义务、附件。可按义务 id 过滤。只读。',
    objectParams({ obligation_id: str('义务 id（可选，如 social:2026-12）') }),
    async (a, { signal }) => {
      const obligationId = optString(a.obligation_id)
      const data = await request('GET', '/api/receipts', { query: { obligation_id: obligationId }, signal })
      const receipts = Array.isArray(data.receipts) ? data.receipts : []
      const text = [
        `回执库${obligationId ? ` · 义务 ${obligationId}` : ''}（${receipts.length} 份）`,
        '',
        renderTable(
          ['回执', '编号', '金额', '日期', '义务', '附件'],
          receipts,
          (r) => [cell(r.name), cell(r.receipt_no), yuan(r.amount_cents), cell(r.paid_at), cell(r.obligation_id), cell(r.filename)],
          '— 还没有归档回执（申报后用 ai_ledger_receipt_archive 归档）',
        ),
      ].join('\n')
      return success(text, { obligation_id: obligationId, count: receipts.length, receipts })
    },
    { obligation_id: str('义务 id 过滤条件；省略时为 undefined'), ...listing('receipts') },
  )

  const flowsTool = tool(
    'ai_ledger_flows',
    '查看申报系统的自动化脚本注册表（ego-browser 录制）。省略 system 列出全部；给出 system 时返回该脚本全文，可用于复跑。只读。',
    objectParams({ system: str('系统标识（可选，如 iit / social / vat）；给出则返回脚本全文') }),
    async (a, { signal }) => {
      const system = optString(a.system)
      if (system) {
        const flow = await request('GET', `/api/flows/${encodePath(system)}`, { signal })
        const script = typeof flow.script === 'string' ? flow.script : ''
        const text = [
          `自动化脚本「${cell(flow.name)}」（${cell(flow.system)}）· 入口 ${cell(flow.url)} · ${script.length} 字符`,
          flow.note ? `备注：${flow.note}` : '',
          script ? `\`\`\`javascript\n${script}\n\`\`\`` : '（没有脚本内容）',
        ].filter(Boolean).join('\n')
        return success(text, { system: flow.system ?? system, flow })
      }
      const data = await request('GET', '/api/flows', { signal })
      const flows = Array.isArray(data.flows) ? data.flows : []
      const text = [
        `自动化脚本（${flows.length} 条）`,
        '',
        renderTable(
          ['系统', '名称', '入口', '脚本', '备注'],
          flows,
          (f) => [cell(f.system), cell(f.name), clipCell(f.url, 50), `${String(f.script ?? '').length} 字符`, clipCell(f.note, 30)],
          '— 还没有录制脚本：用 ego-browser 操作一遍后，通过 ai_ledger_flow_save 保存',
        ),
      ].join('\n')
      return success(text, { system, count: flows.length, flows })
    },
    {
      system: str('系统标识；省略时为 undefined'),
      flow: any('给出 system 时：GET /api/flows/{system} 的响应（含 script 全文）'),
      ...listing('flows'),
    },
  )

  // ---- Write tools (none of them posts to the ledger) --------------------

  const proposalCreateTool = tool(
    'ai_ledger_proposal_create',
    '创建一张待确认的入账提案（借贷分录 + 依据 + 假设/问题），由账房做 guard 检查（小规模进项抵扣、重复发票、期间结账、依据缺失等）。提案不会入账：block 级 guard 时状态为 blocked，有待问问题时为 needs_info，否则 ready；用户必须在网站上确认后才过账。金额单位为分。',
    objectParams(
      {
        kind: str('提案类型，如 voucher / payroll / depreciation / amortization（可选）'),
        title: str('一句话标题，如「华为云 12 月服务器发票」'),
        date: str('业务日期 YYYY-MM-DD'),
        summary: str('凭证摘要（可选）'),
        lines: {
          type: 'array',
          description: '分录行：借贷必须相等，每行有且只有一边大于 0；科目必须存在且启用',
          items: objectParams(
            {
              account: str('科目代码，如 1002.01、5602.08、2221'),
              debit_cents: { type: 'integer', description: '借方金额（分）' },
              credit_cents: { type: 'integer', description: '贷方金额（分）' },
              memo: str('行摘要（可选）'),
            },
            ['account'],
          ),
        },
        evidence: {
          type: 'array',
          description: '依据（必填，或提供 no_invoice_reason），如 [{type:"invoice", invoice_no:"…", amount_cents: 12300}]',
          items: any('一条依据，JSON 对象'),
        },
        assumptions: { type: 'array', items: { type: 'string' }, description: '做出的假设（可选）' },
        questions: { type: 'array', items: { type: 'string' }, description: '需要向用户确认的问题；非空时提案状态为 needs_info（可选）' },
        confidence: { type: 'string', enum: [...CONFIDENCE_LEVELS], description: '把握程度（可选）' },
        explanation: str('入账理由与解释（可选）'),
        policy_refs: { type: 'array', items: { type: 'string' }, description: '引用的政策 id（可选，见 ai_ledger_policies）' },
        no_invoice_reason: str('无票原因（没有 evidence 时必填）'),
        invoice_no: str('对应发票号（可选；用于重复入账检查）'),
      },
      ['title', 'date', 'lines'],
    ),
    async (a, { signal }) => {
      const title = needString(a.title, 'title')
      const date = needString(a.date, 'date')
      if (!Array.isArray(a.lines) || a.lines.length === 0) {
        throw new LedgerError('invalid_arguments', 'lines 必须是至少一行分录的数组：[{account, debit_cents | credit_cents, memo?}]')
      }
      const lines = a.lines.map((line, index) => {
        if (!line || typeof line !== 'object') {
          throw new LedgerError('invalid_arguments', `lines[${index}] 必须是对象 {account, debit_cents | credit_cents}`)
        }
        const out = { account: needString(line.account, `lines[${index}].account`) }
        const debit = optInt(line.debit_cents, `lines[${index}].debit_cents`)
        const credit = optInt(line.credit_cents, `lines[${index}].credit_cents`)
        if (debit !== undefined) out.debit_cents = debit
        if (credit !== undefined) out.credit_cents = credit
        if (optString(line.memo) !== undefined) out.memo = line.memo
        return out
      })
      const body = prune({
        kind: optString(a.kind),
        title,
        date,
        summary: optString(a.summary),
        lines,
        evidence: Array.isArray(a.evidence) ? a.evidence : undefined,
        assumptions: Array.isArray(a.assumptions) ? a.assumptions : undefined,
        questions: Array.isArray(a.questions) ? a.questions : undefined,
        confidence: optString(a.confidence),
        explanation: optString(a.explanation),
        policy_refs: Array.isArray(a.policy_refs) ? a.policy_refs : undefined,
        no_invoice_reason: optString(a.no_invoice_reason),
        invoice_no: optString(a.invoice_no),
      })
      const proposal = await request('POST', '/api/proposals', { body, signal })
      const guards = Array.isArray(proposal.guards) ? proposal.guards : []
      const blocks = guards.filter((g) => g.severity === 'block')
      const warns = guards.filter((g) => g.severity !== 'block')
      const payloadLines = Array.isArray(proposal.payload && proposal.payload.lines) ? proposal.payload.lines : lines
      const questions = Array.isArray(proposal.payload && proposal.payload.questions) ? proposal.payload.questions : []
      const status = String(proposal.status ?? '')
      const statusLabel = {
        ready: 'ready（可确认）',
        needs_info: 'needs_info（有待回答的问题）',
        risky: 'risky（有风险提示）',
        blocked: 'blocked（被 guard 拦截，需修改后重建）',
      }[status] ?? status
      const debitTotal = payloadLines.reduce((sum, line) => sum + (Number(line.debit_cents) || 0), 0)
      const out = [
        `已创建提案「${proposal.title ?? title}」 · ${cell(proposal.id)} · 状态 ${statusLabel}`,
        '',
        '⚠️ 这是待确认提案，未入账；请在网站确认后才会生成凭证。',
        '',
        `日期 ${cell(proposal.payload?.date ?? date)} · 合计借方 ${yuan(debitTotal)} · ${payloadLines.length} 行分录`,
        '',
        table(['科目', '借方', '贷方', '摘要'], payloadLines.map((line) => [
          cell(line.account),
          line.debit_cents > 0 ? yuan(line.debit_cents) : '',
          line.credit_cents > 0 ? yuan(line.credit_cents) : '',
          cell(line.memo),
        ])),
      ]
      if (blocks.length > 0) out.push('', '拦截（block）：', ...blocks.map((g) => `- [${g.code}] ${g.message}`))
      if (warns.length > 0) out.push('', '提示（warn）：', ...warns.map((g) => `- [${g.code}] ${g.message}`))
      if (questions.length > 0) out.push('', '待确认问题：', ...questions.map((q) => `- ${typeof q === 'string' ? q : JSON.stringify(q)}`))
      if (blocks.length > 0) out.push('', '请根据拦截原因修改分录后重新创建提案；本工具不提供确认/拒绝/修改，过账只能在网站上进行。')
      return success(out.join('\n'), { id: proposal.id, status: proposal.status, guards, proposal })
    },
    {
      id: str('提案 id'),
      status: { type: 'string', enum: ['ready', 'needs_info', 'risky', 'blocked'], description: '提案状态' },
      guards: { type: 'array', items: any('{severity: block | warn, code, message}') },
      proposal: any('POST /api/proposals 的响应（完整提案，含 payload / evidence / guards / confidence）'),
    },
  )

  const invoiceUploadTool = tool(
    'ai_ledger_invoice_upload',
    '上传一张电子发票文件（XML / OFD / PDF / JSON，内容用 base64）给账房解析、归档并查重。不会入账：解析后如需记账，用 ai_ledger_proposal_create 并带上 invoice_no 生成待确认提案。',
    objectParams(
      {
        filename: str('文件名（含扩展名），如 发票_12345.pdf'),
        content_base64: str('文件内容的 base64（不是路径）'),
        mime: str('MIME 类型（可选；省略时按 application/octet-stream）'),
      },
      ['filename', 'content_base64'],
    ),
    async (a, { signal }) => {
      const filename = needString(a.filename, 'filename')
      const content = needString(a.content_base64, 'content_base64')
      if (!/^[A-Za-z0-9+/=\s]+$/.test(content)) {
        throw new LedgerError('invalid_arguments', 'content_base64 必须是文件内容的 base64（不是文件路径或普通文本）')
      }
      const body = prune({ filename, mime: optString(a.mime), content_base64: content })
      const data = await request('POST', '/api/invoices/upload', { body, signal })
      const invoice = data.invoice || {}
      const document = data.document || {}
      const text = data.duplicate
        ? [
            `发票已存在，未重复入库（原因：${cell(data.duplicate_reason)}）。`,
            `${cell(invoice.invoice_type)} ${cell(invoice.invoice_no)} · ${cell(invoice.invoice_date)} · 销方 ${cell(invoice.seller)} · 价税合计 ${yuan(invoice.total_cents)} · 状态 ${cell(invoice.status)}`,
          ].join('\n')
        : [
            `已上传并解析：${cell(invoice.invoice_type)} ${cell(invoice.invoice_no)} · ${cell(invoice.invoice_date)} · 销方 ${cell(invoice.seller)} · 金额 ${yuan(invoice.amount_cents)} · 税额 ${yuan(invoice.tax_cents)} · 价税合计 ${yuan(invoice.total_cents)}。`,
            `发票 id ${cell(invoice.id)} · 文档 id ${cell(document.id)} · 状态 ${cell(invoice.status)} · 查验 ${cell(invoice.verify_status)}${Array.isArray(invoice.warnings) && invoice.warnings.length > 0 ? ` · 解析警告 ${invoice.warnings.length} 条（见 invoices 结构化字段）` : ''}`,
            '尚未入账：如需记账，用 ai_ledger_proposal_create（带上 invoice_no）生成待确认提案。',
          ].join('\n')
      return success(text, {
        duplicate: Boolean(data.duplicate),
        duplicate_reason: data.duplicate_reason,
        invoice: data.invoice,
        document: data.document,
      })
    },
    {
      duplicate: { type: 'boolean', description: '是否与已归档发票/文件重复' },
      duplicate_reason: str('same_file / same_invoice_no'),
      invoice: any('解析出的发票记录（id / invoice_no / amount_cents / status / warnings …）'),
      document: any('归档的电子凭证文档（id / sha256 / filename / mime …）'),
    },
  )

  const packetGenerateTool = tool(
    'ai_ledger_packet_generate',
    '为一条义务生成申报包（要填字段、步骤、确认点、回执规格；幂等，已存在则返回现有包）。之后可用 ai_ledger_packet_submit 标记已提交、ai_ledger_receipt_archive 归档回执。不过账。',
    objectParams({ obligation_id: str('义务 id，如 social:2026-12（见 ai_ledger_obligations）') }, ['obligation_id']),
    async (a, { signal }) => {
      const obligationId = needString(a.obligation_id, 'obligation_id')
      const data = await request('POST', '/api/tax/packets', { body: { obligation_id: obligationId }, signal })
      const packet = data.packet || {}
      const fields = packet.fields && typeof packet.fields === 'object' ? Object.keys(packet.fields).length : 0
      const text = [
        `已生成申报包「${cell(packet.title)}」 · ${cell(packet.id)} · 状态 ${cell(packet.status)}${packet.flow_system ? ` · 系统 ${packet.flow_system}` : ''}`,
        `- 期间 ${cell(packet.period)} · 义务 ${cell(packet.obligation_id)} · ${fields} 个字段 · ${(packet.steps || []).length} 个步骤 · ${(packet.checklist || []).length} 项确认`,
        packet.notes ? `- 备注：${packet.notes}` : '',
        '完成申报后用 ai_ledger_packet_submit 标记已提交，再用 ai_ledger_receipt_archive 归档回执。',
      ].filter(Boolean).join('\n')
      return success(text, { id: packet.id, packet })
    },
    {
      id: str('申报包 id'),
      packet: any('申报包：fields / steps / checklist / notes / flow_system / status'),
    },
  )

  const packetSubmitTool = tool(
    'ai_ledger_packet_submit',
    '把一个申报包标记为已提交（义务状态变为 doing）。请只在真正完成申报后调用。不过账。',
    objectParams({ packet_id: str('申报包 id（见 ai_ledger_packets）') }, ['packet_id']),
    async (a, { signal }) => {
      const packetId = needString(a.packet_id, 'packet_id')
      const data = await request('POST', `/api/tax/packets/${encodePath(packetId)}/submit`, { signal })
      const packet = data.packet || {}
      const text = [
        `申报包「${cell(packet.title ?? packetId)}」已标记为已提交（状态 ${cell(packet.status)}${packet.submitted_at ? ` · ${packet.submitted_at}` : ''}）；对应义务已转为 doing。`,
        '缴款/申报完成后，用 ai_ledger_receipt_archive 归档回执，义务会自动标记为 done。',
      ].join('\n')
      return success(text, { id: packet.id ?? packetId, packet })
    },
    { id: str('申报包 id'), packet: any('申报包') },
  )

  const receiptArchiveTool = tool(
    'ai_ledger_receipt_archive',
    '为一个申报包归档回执（缴款凭证/申报回执）：记录名称、编号、金额（分）、日期，可附文件（base64）。归档后申报包变为 archived，对应义务标记为 done。不过账。',
    objectParams(
      {
        packet_id: str('申报包 id（见 ai_ledger_packets）'),
        name: str('回执名称（可选；省略时用「申报包标题 回执」）'),
        receipt_no: str('回执编号（可选）'),
        amount_cents: { type: 'integer', description: '金额（分，可选）' },
        paid_at: str('缴款/申报日期 YYYY-MM-DD（可选；省略为今天）'),
        note: str('备注（可选）'),
        filename: str('附件文件名（可选，如 receipt.pdf）'),
        mime: str('附件 MIME（可选；省略为 application/octet-stream）'),
        file_base64: str('附件内容 base64（可选）'),
      },
      ['packet_id'],
    ),
    async (a, { signal }) => {
      const packetId = needString(a.packet_id, 'packet_id')
      const body = prune({
        name: optString(a.name),
        receipt_no: optString(a.receipt_no),
        amount_cents: optInt(a.amount_cents, 'amount_cents'),
        paid_at: optString(a.paid_at),
        note: optString(a.note),
        filename: optString(a.filename),
        mime: optString(a.mime),
        file_base64: optString(a.file_base64),
      })
      const data = await request('POST', `/api/tax/packets/${encodePath(packetId)}/receipt`, { body, signal })
      const receipt = data.receipt || {}
      const packet = data.packet || {}
      const text = [
        `已归档回执「${cell(receipt.name)}」${receipt.receipt_no ? ` · 编号 ${receipt.receipt_no}` : ''} · ${yuan(receipt.amount_cents)} · ${cell(receipt.paid_at)}${receipt.filename ? ` · 附件 ${receipt.filename}` : ''}。`,
        `申报包「${cell(packet.title ?? packetId)}」状态 ${cell(packet.status)}；对应义务已标记为 done。`,
      ].join('\n')
      return success(text, { id: receipt.id, receipt: data.receipt, packet: data.packet })
    },
    {
      id: str('回执 id'),
      receipt: any('回执记录：id / name / receipt_no / amount_cents / paid_at / filename / sha256 …'),
      packet: any('归档后的申报包'),
    },
  )

  const obligationMarkTool = tool(
    'ai_ledger_obligation_mark',
    '更新一条义务的状态（pending / doing / done / skipped），可附备注。只改义务日历，不过账。',
    objectParams(
      {
        id: str('义务 id，如 social:2026-12（见 ai_ledger_obligations）'),
        status: { type: 'string', enum: [...OBLIGATION_STATUSES], description: '新状态' },
        note: str('备注（status 为 done 时必填，需填写回执编号或办理说明，如「未见回执，待核验」；会覆盖原备注）'),
      },
      ['id', 'status'],
    ),
    async (a, { signal }) => {
      const id = needString(a.id, 'id')
      const status = needString(a.status, 'status')
      if (!OBLIGATION_STATUSES.includes(status)) {
        throw new LedgerError('invalid_arguments', `status 必须是 ${OBLIGATION_STATUSES.join(' / ')} 之一`)
      }
      const note = optString(a.note)
      if (status === 'done' && !(note && note.trim())) {
        throw new LedgerError('note_required', '标记完成必须填写回执编号或办理说明（如：未见回执，待核验）')
      }
      await request('POST', `/api/obligations/${encodePath(id)}`, { body: { status, note: note ?? '' }, signal })
      const label = {
        pending: '待办',
        doing: '进行中',
        done: '已完成',
        done_self: '已完成（自记账）',
        done_by_agency: '已办结（原代账）',
        agency_unverified: '待核验（原代账）',
        skipped: '已跳过',
      }[status]
      return success(`义务 ${id} 已标记为 ${status}（${label}）${note ? `，备注：${note}` : ''}`, { id, status })
    },
    { id: str('义务 id'), status: { type: 'string', enum: [...OBLIGATION_STATUSES], description: '更新后的状态' } },
  )

  const flowSaveTool = tool(
    'ai_ledger_flow_save',
    '保存某申报系统的自动化脚本（ego-browser 录制的 nodejs 脚本）。同一 system 覆盖更新。保存后义务卡片会提示可让 AI 复跑。不过账。',
    objectParams(
      {
        system: str('系统标识，如 iit / social / vat'),
        name: str('名称，如「个税申报」'),
        url: str('入口 URL'),
        script: str('ego-browser nodejs 脚本全文'),
        note: str('备注（人工环节、验证码等，可选）'),
      },
      ['system', 'name', 'url', 'script'],
    ),
    async (a, { signal }) => {
      const body = prune({
        system: needString(a.system, 'system'),
        name: needString(a.name, 'name'),
        url: needString(a.url, 'url'),
        script: needString(a.script, 'script'),
        note: optString(a.note),
      })
      const data = await request('POST', '/api/flows', { body, signal })
      const flow = data.flow || {}
      const system = flow.system ?? body.system
      return success(
        `已保存自动化脚本「${cell(flow.name)}」（${cell(system)}，${String(flow.script ?? '').length} 字符）。之后可让 AI 用 ai_ledger_flows（system=${system}）取出脚本复跑。`,
        { id: flow.id, system, flow },
      )
    },
    { id: str('脚本 id'), system: str('系统标识'), flow: any('保存后的脚本记录：system / name / url / script / note / updated_at') },
  )

  const flowDeleteTool = tool(
    'ai_ledger_flow_delete',
    '删除某申报系统的自动化脚本。不过账。',
    objectParams({ system: str('系统标识，如 iit / social / vat') }, ['system']),
    async (a, { signal }) => {
      const system = needString(a.system, 'system')
      await request('DELETE', `/api/flows/${encodePath(system)}`, { signal })
      return success(`已删除自动化脚本 ${system}`, { system })
    },
    { system: str('系统标识') },
  )

  const reconciliationTool = tool(
    'ai_ledger_tax_reconciliation',
    '代账对账（税种级）：action=list 查看账房测算金额与代账申报金额的差异；action=save 按期间+税种保存对账（upsert）。金额单位为分。只读或非过账写，不过账、不改账。',
    objectParams(
      {
        action: { type: 'string', enum: ['list', 'save'], description: 'list 查看对账记录；save 保存一条对账（按 period + tax_type upsert）' },
        period: str('期间 YYYY-MM（list 可选过滤；save 必填）'),
        tax_type: str('税种，如 增值税 / 企税 / 个税 / 社保（save 必填）'),
        plugin_amount_cents: { type: 'integer', description: '账房测算金额（分；save 可选，默认 0）' },
        accountant_amount_cents: { type: 'integer', description: '代账申报金额（分；save 可选，默认 0）' },
        note: str('差异说明（可选；save 省略时保留原备注）'),
      },
      ['action'],
    ),
    async (a, { signal }) => {
      const action = needString(a.action, 'action')
      if (!['list', 'save'].includes(action)) {
        throw new LedgerError('invalid_arguments', 'action 必须是 list 或 save 之一')
      }
      if (action === 'list') {
        const period = optString(a.period)
        const data = await request('GET', '/api/tax/reconciliations', { query: { period }, signal })
        const list = Array.isArray(data.reconciliations) ? data.reconciliations : []
        const text = [
          `代账对账${period ? ` · ${period}` : ''}（${list.length} 条）`,
          '',
          renderTable(
            ['期间', '税种', '账房测算', '代账申报', '差异', '说明'],
            list,
            (r) => [cell(r.period), cell(r.tax_type), yuan(r.plugin_amount_cents), yuan(r.accountant_amount_cents), yuan(r.diff_cents), clipCell(r.note, 30)],
            '— 还没有对账记录（可用 action=save 记录差异）',
          ),
        ].join('\n')
        return success(text, { period, count: list.length, reconciliations: list })
      }
      const period = needString(a.period, 'period')
      const taxType = needString(a.tax_type, 'tax_type')
      const pluginCents = optInt(a.plugin_amount_cents, 'plugin_amount_cents') ?? 0
      const accountantCents = optInt(a.accountant_amount_cents, 'accountant_amount_cents') ?? 0
      const body = prune({
        period,
        tax_type: taxType,
        plugin_amount_cents: pluginCents,
        accountant_amount_cents: accountantCents,
        note: optString(a.note),
      })
      const data = await request('POST', '/api/tax/reconciliations', { body, signal })
      const rec = data.reconciliation || {}
      const text = `已保存代账对账：${cell(rec.period ?? period)} · ${cell(rec.tax_type ?? taxType)} · 账房测算 ${yuan(rec.plugin_amount_cents)} · 代账申报 ${yuan(rec.accountant_amount_cents)} · 差异 ${yuan(rec.diff_cents)}。仅记录对账差异，不过账、不改账。`
      return success(text, { id: rec.id, reconciliation: data.reconciliation })
    },
    {
      id: str('对账记录 id（save）'),
      period: str('期间 YYYY-MM'),
      count: int('条数（list）'),
      reconciliations: any('对账记录数组：id / period / tax_type / plugin_amount_cents / accountant_amount_cents / diff_cents / note / created_at / updated_at'),
      reconciliation: any('保存后的对账记录'),
    },
  )

  const settlementTool = tool(
    'ai_ledger_settlement',
    '跨境平台结算：查看/新增/导入/删除平台结算单，按汇率折算 CNY 并给出入账建议与风险提示。金额为原币主单位数字。只读或非过账写，不过账、不改账。',
    objectParams(
      {
        action: { type: 'string', enum: ['list', 'add', 'import', 'delete'], description: 'list 列表；add 新增；import 批量导入 CSV/JSON；delete 删除' },
        id: str('结算单 id（delete 必填）'),
        period: str('结算周期 YYYY-MM（list 可选过滤；add 必填）'),
        platform: str('平台 google-play / rustore / other（add 可选）'),
        currency: str('币种，如 USD / RUB（add 可选）'),
        fx_rate: { type: 'number', description: '折算汇率（1 外币 = 多少 CNY；add 必填且 > 0）' },
        gross: { type: 'number', description: '结算总额（原币主单位；add）' },
        commission: { type: 'number', description: '平台佣金/手续费（原币主单位；add 可选）' },
        tax: { type: 'number', description: '代扣税（原币主单位；add 可选）' },
        net: { type: 'number', description: '净到账（原币主单位；add 可选，省略按总额-佣金-税）' },
        note: str('备注（add 可选）'),
        format: { type: 'string', enum: ['csv', 'json'], description: '导入格式（import 可选，默认 csv）' },
        text: str('CSV/JSON 文本（import 必填）'),
      },
      ['action'],
    ),
    async (a, { signal }) => {
      const action = needString(a.action, 'action')
      if (!['list', 'add', 'import', 'delete'].includes(action)) {
        throw new LedgerError('invalid_arguments', 'action 必须是 list / add / import / delete 之一')
      }
      if (action === 'list') {
        const period = optString(a.period)
        const data = await request('GET', '/api/settlements', { query: { period }, signal })
        const list = Array.isArray(data.settlements) ? data.settlements : []
        const text = [
          `跨境结算${period ? ` · ${period}` : ''}（${list.length} 条）`,
          '',
          renderTable(
            ['id', '期间', '平台', '币种', '原币总额', '原币净额', 'CNY 折算总额', 'CNY 到账', '风险提示'],
            list,
            (s) => [cell(s.id), cell(s.period), cell(s.platform_name ?? s.platform), cell(s.currency), cell(s.gross), cell(s.net), yuan(s.gross_cny_cents), yuan(s.net_cny_cents), clipCell(s.warning, 24)],
            '— 还没有跨境结算记录（可用 action=add 或 action=import 新增）',
          ),
        ].join('\n')
        return success(text, { period, count: list.length, settlements: list })
      }
      if (action === 'add') {
        const period = needString(a.period, 'period')
        const fxRate = optNumber(a.fx_rate, 'fx_rate')
        if (fxRate === undefined) throw new LedgerError('invalid_arguments', 'add 需要 fx_rate（1 外币 = 多少 CNY）')
        if (fxRate <= 0) throw new LedgerError('invalid_arguments', 'fx_rate 必须大于 0')
        const body = prune({
          period,
          platform: optString(a.platform),
          currency: optString(a.currency),
          fx_rate: fxRate,
          gross: optNumber(a.gross, 'gross'),
          commission: optNumber(a.commission, 'commission'),
          tax: optNumber(a.tax, 'tax'),
          net: optNumber(a.net, 'net'),
          note: optString(a.note),
        })
        const data = await request('POST', '/api/settlements', { body, signal })
        const s = data.settlement || {}
        const warning = s.warning ? `风险提示：${s.warning}` : '无风险提示'
        const text = `已新增结算单 ${cell(s.id)}：${cell(s.platform_name ?? s.platform)} · ${cell(s.period)} · ${cell(s.currency)} 总额 ${cell(s.gross)} / 净到账 ${cell(s.net)} → CNY 到账 ${yuan(s.net_cny_cents)}（折算总额 ${yuan(s.gross_cny_cents)}）。${warning}。仅生成入账建议，不会入账。`
        return success(text, { id: s.id, settlement: data.settlement })
      }
      if (action === 'import') {
        const format = optString(a.format) || 'csv'
        if (!['csv', 'json'].includes(format)) throw new LedgerError('invalid_arguments', 'format 仅支持 csv 或 json')
        const textInput = needString(a.text, 'text')
        const data = await request('POST', '/api/settlements/import', { body: { format, text: textInput }, signal })
        const errors = Array.isArray(data.errors) ? data.errors : []
        const lines = [`已导入跨境结算（${format}）：新增 ${data.added ?? 0} 条，跳过 ${data.skipped ?? 0} 条${errors.length ? `，错误 ${errors.length} 条` : ''}。不会入账、不改账。`]
        if (errors.length) lines.push(...errors.slice(0, 10).map((e) => `- ${e}`))
        return success(lines.join('\n'), { format, added: data.added, skipped: data.skipped, errors, result: data })
      }
      const id = needString(a.id, 'id')
      await request('DELETE', `/api/settlements/${encodePath(id)}`, { signal })
      return success(`已删除结算单 ${id}。不会入账、不改账。`, { id })
    },
    {
      id: str('结算单 id（add / delete）'),
      period: str('结算周期 YYYY-MM'),
      count: int('条数（list）'),
      added: int('新增条数（import）'),
      skipped: int('跳过条数（import）'),
      errors: any('导入错误说明数组（import）'),
      settlements: any('结算单数组：id / platform / period / currency / fx_rate / gross / commission / tax / net / gross_cny_cents / commission_cny_cents / tax_cny_cents / net_cny_cents / warning / entry / note'),
      settlement: any('新增后的结算单'),
      result: any('POST /api/settlements/import 的原始响应'),
    },
  )

  const verifyAgencyTasksTool = tool(
    'ai_ledger_verify_agency_tasks',
    '将核验通过的原代账历史期任务标记为 done_by_agency，并关联完税证明/回执引用。须经用户二次确认后调用。不过账。',
    objectParams(
      {
        task_ids: { type: 'array', items: str('义务 id'), description: '待核验的义务 id 列表' },
        evidence_refs: { type: 'array', items: any('回执/完税证明引用对象'), description: '可选证据引用列表' },
        note: str('核验备注'),
      },
      ['task_ids'],
    ),
    async (a, { signal }) => {
      const body = prune({
        task_ids: Array.isArray(a.task_ids) ? a.task_ids : [],
        evidence_refs: Array.isArray(a.evidence_refs) ? a.evidence_refs : [],
        note: optString(a.note) ?? '',
      })
      const data = await request('POST', '/api/takeover/verify-tasks', { body, signal })
      return success(`已确认核验 ${data.updated_count ?? 0} 项代账历史期任务为 done_by_agency。`, data)
    },
    { ok: bool('是否成功'), updated_count: int('更新条数'), updated_ids: any('更新的任务 id 列表') },
  )

  const reopenTasksTool = tool(
    'ai_ledger_restore_agency_tasks',
    '将疑似漏报或数据异常的历史任务转回 pending 并锁定 is_manual_override=true。须经用户二次确认后调用。不过账。',
    objectParams(
      {
        task_ids: { type: 'array', items: str('义务 id'), description: '需要转回待办的任务 id 列表' },
        reason: str('转回待办原因（必填）'),
      },
      ['task_ids', 'reason'],
    ),
    async (a, { signal }) => {
      const reason = needString(a.reason, 'reason')
      const body = { task_ids: Array.isArray(a.task_ids) ? a.task_ids : [], reason }
      const data = await request('POST', '/api/takeover/reopen-tasks', { body, signal })
      return success(`已将 ${data.updated_count ?? 0} 项任务转回 pending 并锁定人工覆盖。`, data)
    },
    { ok: bool('是否成功'), updated_count: int('更新条数'), updated_ids: any('更新的任务 id 列表') },
  )

  const updateChecklistTool = tool(
    'ai_ledger_update_handover_checklist',
    '更新代账交接检查清单状态（电子税务局/扣缴端/线下交接）。不过账。',
    objectParams(
      {
        item_key: str('检查项 key，如 etax_unbind_agent / iit_client_records'),
        checked: bool('是否已完成'),
        note: str('备注'),
      },
      ['item_key', 'checked'],
    ),
    async (a, { signal }) => {
      const body = {
        item_key: needString(a.item_key, 'item_key'),
        checked: Boolean(a.checked),
        note: optString(a.note) ?? '',
      }
      const data = await request('POST', '/api/takeover/checklist', { body, signal })
      return success(`交接检查项 ${body.item_key} 已更新为 ${body.checked ? '已完成' : '未完成'}。`, data)
    },
    { ok: bool('是否成功'), item_key: str('检查项 key'), checked: bool('是否已完成'), checklist: any('最新检查清单') },
  )

  const completeHandoverTool = tool(
    'ai_ledger_complete_handover',
    '全部 agency_unverified 清零且必填安全项完成后，置 handover_verified=true 并收起顶部核验横幅。不过账。',
    objectParams({}, []),
    async (_a, { signal }) => {
      const data = await request('POST', '/api/takeover/complete', { body: {}, signal })
      const text = data.handover_verified
        ? '代账接管税局核验已全部完成，顶部提示横幅已收起。'
        : `暂不能完成核验：还有 ${(data.blockers || []).length} 项阻塞。`
      return success(text, data)
    },
    { ok: bool('是否成功'), handover_verified: bool('是否已全部核验'), blockers: any('阻塞项列表') },
  )

  const tools = [
    tool(
      'ai_ledger_list_companies',
      '列出账房中登记的全部公司（ID、全称、简称、统一社会信用代码、状态、是否默认）。多公司场景操作前必须先调用此工具确认目标 company_id，严禁猜测或传错公司。',
      objectParams({}),
      async (_args, { signal }) => {
        const data = await request('GET', '/api/agency/companies', { signal })
        const list = Array.isArray(data && data.companies) ? data.companies : []
        const lines = list.map((c) => {
          const tag = c.status === 'archived' ? '已归档(只读)' : (c.is_default ? '默认·活跃' : '活跃')
          return `- ${c.id}｜${c.name}（税号 ${c.tax_no} · ${tag} · 凭证 ${c.voucher_count ?? 0} 张）`
        })
        const text = list.length
          ? `共 ${list.length} 家公司：\n${lines.join('\n')}`
          : '当前尚未登记任何公司。'
        return success(text, { companies: list, default_company_id: data && data.default_company_id })
      },
      {
        companies: any('公司目录数组（含 id / name / short_name / tax_no / status / is_default / voucher_count）'),
        default_company_id: str('当前默认公司 ID'),
      },
    ),
    tool(
      'ai_ledger_agency_overview',
      '代账全局视角：汇总所有活跃公司在指定账期的征期总览（活跃户数、5 阶段漏斗分布、高危红灯告警公司与汇总指标）。只读，不改账。',
      objectParams({ period: periodParam() }),
      async (a, { signal }) => {
        const period = optString(a.period)
        const data = await request('GET', '/api/agency/overview', { query: { period }, signal })
        const kpi = data.kpi || {}
        const funnel = (data.funnel || []).map((f) => `${f.label} ${f.count}`).join(' · ')
        const alerts = (data.alerts || []).slice(0, 8).map((c) => `- ${c.short_name}（${c.company_id}）：${(c.risk_flags || []).map((r) => r.label).join('、')}`)
        const text = [
          `代账全局总览（${data.period || '当前账期'}）`,
          `活跃公司 ${kpi.active_companies ?? 0} 家（已归档 ${kpi.archived_companies ?? 0} 家） · 待复核提案 ${kpi.pending_proposals ?? 0}（被拦 ${kpi.blocked_proposals ?? 0}） · 逾期税事 ${kpi.overdue_obligations ?? 0}`,
          `进度漏斗：${funnel}`,
          alerts.length ? `红灯告警公司：\n${alerts.join('\n')}` : '当前无红灯告警公司。',
        ].join('\n')
        return success(text, { overview: data })
      },
      { overview: any('GET /api/agency/overview 响应') },
    ),
    tool(
      'ai_ledger_agency_review_queue',
      '代账全局视角：跨公司查询所有活跃公司待复核/被拦截/需补充的入账提案队列（每条附带 company_id、公司全称、税号）。只读，不改账。',
      objectParams({ period: periodParam() }),
      async (a, { signal }) => {
        const period = optString(a.period)
        const data = await request('GET', '/api/agency/review-queue', { query: { period }, signal })
        const items = Array.isArray(data.items) ? data.items : []
        const lines = items.slice(0, 20).map((p) => `- [${p.status}] ${p.short_name}（${p.company_id}）｜${p.title}`)
        const text = items.length
          ? `跨公司待复核提案共 ${items.length} 笔（被拦 ${data.summary?.blocked ?? 0} · 有风险 ${data.summary?.risky ?? 0} · 待补充 ${data.summary?.needs_info ?? 0} · 待确认 ${data.summary?.ready ?? 0}）：\n${lines.join('\n')}`
          : '当前所有公司均无待复核提案。'
        return success(text, { queue: data })
      },
      { queue: any('GET /api/agency/review-queue 响应') },
    ),
    statusTool,
    statementsTool,
    vouchersTool,
    accountLedgerTool,
    taxSummaryTool,
    obligationsTool,
    policiesTool,
    invoicesTool,
    packetsTool,
    receiptsTool,
    flowsTool,
    proposalCreateTool,
    invoiceUploadTool,
    packetGenerateTool,
    packetSubmitTool,
    receiptArchiveTool,
    obligationMarkTool,
    flowSaveTool,
    flowDeleteTool,
    verifyAgencyTasksTool,
    reopenTasksTool,
    updateChecklistTool,
    completeHandoverTool,
    reconciliationTool,
    settlementTool,
  ]

  // ---- Service lifecycle for the Client shell -----------------------------

  const startState = { at: null, pid: null, alive: false, error: null, owned: false }
  let childProcess = null
  let disposed = false
  let lifecycle = null
  let waitTimer = null
  let waitResolve = null
  let waitLoop = null

  /** Whether the ledger service answers /api/health (any HTTP status counts as running). */
  async function probeHealth() {
    try {
      const res = await fetchFn(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      const raw = await res.text()
      let json = null
      try {
        json = raw === '' ? null : JSON.parse(raw)
      } catch {
        json = null
      }
      return { running: true, status: res.status, json }
    } catch (error) {
      return { running: false, message: `无法连接账房服务 ${baseUrl}（${causeCode(error)}）` }
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      waitResolve = resolve
      waitTimer = setTimeout(() => {
        waitTimer = null
        waitResolve = null
        resolve()
      }, Math.max(0, ms))
    })
  }

  function startService() {
    if (disposed) return null
    const child = spawnFn(command[0], command.slice(1), { cwd, detached: true, stdio: 'ignore', env: childEnv })
    startState.at = new Date().toISOString()
    startState.pid = child.pid ?? null
    startState.alive = true
    startState.error = null
    startState.owned = true
    child.on('error', (error) => {
      if (childProcess === child) startState.alive = false
      startState.error = `spawn ${command[0]} 失败：${(error && error.message) || error}`
      console.error('[ai-ledger]', startState.error)
    })
    child.on('exit', (code, signal) => {
      if (childProcess === child) startState.alive = false
      if (code !== 0 && !disposed) startState.error = `账房服务已退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`
    })
    if (typeof child.unref === 'function') child.unref()
    childProcess = child
    return child
  }

  /** Poll /api/health until the kernel is up, the child dies, or the budget runs out. */
  async function waitForHealthy(budgetMs) {
    const deadline = Date.now() + budgetMs
    let last = null
    while (!disposed) {
      const probe = await probeHealth()
      if (probe.running) {
        startState.error = null
        return { running: true, health: probe.json }
      }
      last = probe
      if (!startState.alive) {
        return { running: false, error: startState.error || probe.message }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        startState.error = `账房服务启动超时（${budgetMs}ms）：${last.message}`
        console.error('[ai-ledger]', startState.error)
        return { running: false, timeout: true, error: startState.error }
      }
      await sleep(Math.min(pollIntervalMs, remaining))
    }
    return { running: false, error: startState.error || '插件已卸载' }
  }

  function trackWaitLoop() {
    if (!waitLoop) {
      waitLoop = waitForHealthy(startTimeoutMs).finally(() => {
        waitLoop = null
      })
    }
    return waitLoop
  }

  /** Probe, reuse an external kernel, or spawn our own and wait for health. */
  function ensureStarted() {
    if (lifecycle) return lifecycle
    lifecycle = (async () => {
      const probe = await probeHealth()
      if (probe.running) {
        return { running: true, health: probe.json, external: true }
      }
      if (!(startState.alive && childProcess)) startService()
      return trackWaitLoop()
    })()
    return lifecycle
  }

  /** Unload cleanup: stop only the child this plugin spawned itself. */
  function dispose() {
    if (disposed) return
    disposed = true
    if (waitTimer) {
      clearTimeout(waitTimer)
      waitTimer = null
      if (waitResolve) {
        const resolve = waitResolve
        waitResolve = null
        resolve()
      }
    }
    if (startState.owned && startState.alive && childProcess) {
      try {
        if (typeof childProcess.kill === 'function') childProcess.kill('SIGTERM')
      } catch (error) {
        console.error('[ai-ledger] 无法结束账房服务：', error)
      }
      startState.alive = false
      startState.owned = false
      childProcess = null
    }
  }

  function send(res, status, value) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(value))
  }

  const route = {
    kind: 'prefix',
    path: ROUTE_ROOT,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url, 'http://x')
        const subPath = url.pathname.slice(ROUTE_ROOT.length) || '/'
        if (req.method === 'POST' && subPath === '/start') {
          const probe = await probeHealth()
          if (probe.running) {
            return send(res, 200, {
              ok: true,
              running: true,
              health: probe.json,
              baseUrl,
              compatible: isVersionCompatible(probe.json && probe.json.version, minCoreVersion),
              minCoreVersion,
              managed: Boolean(startState.alive && childProcess),
            })
          }
          if (startState.alive && childProcess) {
            return send(res, 200, { ok: true, running: false, starting: true, pid: startState.pid, startedAt: startState.at, baseUrl })
          }
          startService()
          if (autoStart) trackWaitLoop()
          return send(res, 200, { ok: true, running: false, started: true, pid: startState.pid, startedAt: startState.at, baseUrl })
        }
        if (req.method === 'GET' && subPath === '/health') {
          const probe = await probeHealth()
          if (probe.running) {
            return send(res, probe.status, {
              ok: probe.status === 200,
              running: true,
              status: probe.status,
              health: probe.json,
              baseUrl,
              compatible: isVersionCompatible(probe.json && probe.json.version, minCoreVersion),
              minCoreVersion,
              managed: Boolean(startState.alive && childProcess),
              startedAt: startState.at,
              lastStartError: startState.error,
            })
          }
          return send(res, 502, {
            ok: false,
            running: false,
            error: probe.message,
            baseUrl,
            compatible: false,
            minCoreVersion,
            managed: false,
            startedAt: startState.at,
            lastStartError: startState.error,
          })
        }
        return send(res, 404, { ok: false, error: 'not found' })
      } catch (error) {
        console.error('[ai-ledger] route error:', error)
        return send(res, 500, { ok: false, error: String((error && error.message) || error) })
      }
    },
  }

  ctx.effect(() => {
    if (autoStart) {
      const pending = ensureStarted()
      if (typeof deps.onLifecycle === 'function') deps.onLifecycle(pending)
    }
    return dispose
  }, 'ai-ledger: lifecycle')
  ctx.effect(() => ctx.webServer.register(route), 'ai-ledger: http routes')
  for (const definition of tools) {
    ctx.effect(() => ctx.tools.register(definition), `ai-ledger: tool ${definition.name}`)
  }
}

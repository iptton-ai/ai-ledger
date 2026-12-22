#!/usr/bin/env node
// End-to-end check for the dsh-ai-ledger Host lifecycle with the REAL kernel:
//
//   isolated data copy in var/qa-dsh-plugin/ + random port
//   → apply() auto-probes, spawns the real binary, waits for /api/health
//   → health reports shell=dsh / compatible=true / managed=true
//   → a non-posting write (proposal) lands in the isolated DB
//   → a second Host reuses the running kernel (managed=false) and its unload
//     does NOT kill the owner's process
//   → unloading the owner kills only its own child; restarting the plugin
//     spawns a new kernel on the same data and the proposal is still there
//
// Usage: node scripts/e2e_dsh_plugin.mjs
// Logs:  var/qa-dsh-plugin/e2e.log

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { spawn as realSpawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { DEFAULTS, apply } from '../dsh-bundle/lib/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VAR_ROOT = path.join(ROOT, 'var')
const WORK_ROOT = path.join(VAR_ROOT, 'qa-dsh-plugin')
const DATA_DIR = path.join(WORK_ROOT, 'data')
const STATIC_DIR = path.join(ROOT, 'static')
const LOG_FILE = path.join(WORK_ROOT, 'e2e.log')
const BIN = DEFAULTS.serverCommand[0]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')}`
  console.log(line)
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`)
  } catch {
    // Logging must never hide the actual failure.
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(options.timeoutMs || 5000) })
  const raw = await res.text()
  let json = null
  try {
    json = raw === '' ? null : JSON.parse(raw)
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, raw }
}

async function kernelUp(baseUrl) {
  try {
    const res = await fetchJson(`${baseUrl}/api/health`, { timeoutMs: 1500 })
    return res.status === 200 && Boolean(res.json && res.json.ok)
  } catch {
    return false
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(120)
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`)
}

/** Minimal Host ctx + route bridge, same shape as dsh-bundle/test/helpers/host.mjs. */
function createHost({ baseUrl, dataDir, staticDir, spawn, autoStart = true }) {
  const routes = []
  const tools = new Map()
  const effects = []
  let lifecycle = null
  const ctx = {
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  const config = {
    baseUrl,
    dataDir,
    staticDir,
    autoStart,
    startTimeoutMs: 25_000,
    pollIntervalMs: 150,
    serverCommand: [BIN],
  }
  apply(ctx, config, {
    spawn: spawn || realSpawn,
    onLifecycle(pending) {
      lifecycle = pending
    },
  })
  const route = routes[0]
  async function request(method, pathname, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = `http://x${pathname}`
    let status = 0
    let raw = ''
    const res = {
      writeHead(code) {
        status = code
      },
      end(chunk) {
        raw += String(chunk || '')
      },
    }
    await route.handler(req, res)
    let json = null
    try {
      json = raw === '' ? null : JSON.parse(raw)
    } catch {
      json = null
    }
    return { status, json, raw }
  }
  function dispose() {
    for (const effect of effects) {
      try {
        if (typeof effect.dispose === 'function') effect.dispose()
      } catch (error) {
        log('dispose error:', error && error.message)
      }
    }
  }
  return { ctx, route, tools, effects, request, dispose, lifecycle: () => lifecycle }
}

async function findProposal(baseUrl, title) {
  const res = await fetchJson(`${baseUrl}/api/proposals`)
  assert(res.status === 200 && res.json, `GET /api/proposals 应返回 200（得到 ${res.status}）`)
  const list = Array.isArray(res.json.proposals) ? res.json.proposals : []
  return list.find((p) => p && p.title === title) || null
}

async function main() {
  // Safety: only ever reset the dedicated var/qa-dsh-plugin directory.
  if (!WORK_ROOT.startsWith(VAR_ROOT + path.sep) || path.basename(WORK_ROOT) !== 'qa-dsh-plugin') {
    throw new Error(`拒绝清理非预期目录：${WORK_ROOT}`)
  }
  fs.rmSync(WORK_ROOT, { recursive: true, force: true })
  fs.mkdirSync(WORK_ROOT, { recursive: true })
  log('== e2e_dsh_plugin 开始 ==')
  log('workdir:', WORK_ROOT)
  assert(fs.existsSync(BIN), `内核二进制不存在：${BIN}`)
  try {
    fs.accessSync(BIN, fs.constants.X_OK)
  } catch {
    throw new Error(`内核二进制不可执行：${BIN}`)
  }
  const binStat = fs.statSync(BIN)
  log('binary:', BIN, `${binStat.size} bytes`, `mtime=${binStat.mtime.toISOString()}`)
  assert(fs.existsSync(path.join(ROOT, 'data', 'ai-ledger.db')), '源账套 data/ai-ledger.db 不存在')
  fs.cpSync(path.join(ROOT, 'data'), DATA_DIR, { recursive: true })
  log('data copy:', DATA_DIR)

  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  log('port:', port, 'baseUrl:', baseUrl)

  const hosts = []
  const children = []
  const track = (host) => {
    hosts.push(host)
    return host
  }
  const spawnSpy = (list) => (cmd, args, options) => {
    const child = realSpawn(cmd, args, options)
    list.push(child)
    children.push(child)
    return child
  }

  try {
    // ---- 1. Host A auto-starts the real kernel ----------------------------
    const spawnedA = []
    const hostA = track(createHost({ baseUrl, dataDir: DATA_DIR, staticDir: STATIC_DIR, spawn: spawnSpy(spawnedA) }))
    assert(hostA.tools.size === 28, `工具数应为 28（得到 ${hostA.tools.size}）`)
    const aLifecycle = await hostA.lifecycle()
    assert(aLifecycle.running === true, `Host A 自动启动后应健康：${JSON.stringify(aLifecycle)}`)
    assert(spawnedA.length === 1, `Host A 应只 spawn 一次（得到 ${spawnedA.length}）`)
    const childA = spawnedA[0]
    log('Host A spawned pid:', childA.pid)

    const healthA = await hostA.request('GET', '/ai-ledger/health')
    assert(healthA.status === 200 && healthA.json.running === true, `GET /ai-ledger/health 应 200 running（得到 ${healthA.status}）`)
    assert(healthA.json.managed === true, 'Host A 应标记 managed=true')
    assert(healthA.json.compatible === true, 'Host A health.compatible 应为 true')
    assert(healthA.json.minCoreVersion === '0.1.0', `minCoreVersion 应为 0.1.0（得到 ${healthA.json.minCoreVersion}）`)
    assert(healthA.json.lastStartError === null, '启动成功后 lastStartError 应为 null')
    log('Host A /ai-ledger/health:', {
      status: healthA.status,
      running: healthA.json.running,
      managed: healthA.json.managed,
      compatible: healthA.json.compatible,
      version: healthA.json.health && healthA.json.health.version,
      shell: healthA.json.health && healthA.json.health.shell,
    })

    const directHealth = await fetchJson(`${baseUrl}/api/health`)
    assert(directHealth.status === 200 && directHealth.json, 'kernel /api/health 应返回 200')
    assert(directHealth.json.shell === 'dsh', `内核 /api/health.shell 应为 'dsh'（得到 ${JSON.stringify(directHealth.json.shell)}）。若为 undefined，请先重编译 target/release/ai-ledger。`)
    assert(directHealth.json.version, '内核 /api/health 应带 version')
    log('kernel /api/health:', {
      service: directHealth.json.service,
      version: directHealth.json.version,
      shell: directHealth.json.shell,
      vouchers: directHealth.json.vouchers,
    })

    // ---- 2. Non-posting write lands in the isolated DB --------------------
    const marker = `e2e-dsh-plugin-${Date.now()}`
    const created = await hostA.tools.get('ai_ledger_proposal_create').execute({
      title: marker,
      date: '2026-12-15',
      summary: 'dsh 插件 e2e 隔离数据',
      lines: [
        { account: '5602.08', debit_cents: 10000, memo: 'e2e' },
        { account: '1002.01', credit_cents: 10000 },
      ],
      confidence: 'high',
      explanation: '隔离副本 e2e：仅创建待确认提案，不过账',
      no_invoice_reason: 'e2e 隔离测试，无发票',
    })
    assert(created.ok === true, `创建提案应成功：${JSON.stringify(created)}`)
    const found = await findProposal(baseUrl, marker)
    assert(found && found.id, `新建提案 ${marker} 应出现在 /api/proposals`)
    log('proposal created:', { id: found.id, status: found.status, title: marker })

    // ---- 3. Host B reuses the external instance and never kills it --------
    const spawnedB = []
    const hostB = track(createHost({ baseUrl, dataDir: DATA_DIR, staticDir: STATIC_DIR, spawn: spawnSpy(spawnedB) }))
    const bLifecycle = await hostB.lifecycle()
    assert(bLifecycle.running === true && bLifecycle.external === true, `Host B 应复用外部实例：${JSON.stringify(bLifecycle)}`)
    assert(spawnedB.length === 0, `Host B 不应 spawn（得到 ${spawnedB.length}）`)
    const healthB = await hostB.request('GET', '/ai-ledger/health')
    assert(healthB.json.running === true && healthB.json.managed === false, 'Host B 应报告 running=true, managed=false')
    const startB = await hostB.request('POST', '/ai-ledger/start')
    assert(startB.json.running === true && startB.json.managed === false, 'Host B POST /start 应复用且 managed=false')
    assert(spawnedB.length === 0, 'Host B POST /start 不应 spawn')
    log('Host B reuse:', { external: bLifecycle.external, managed: healthB.json.managed, spawned: spawnedB.length })
    hostB.dispose()
    await sleep(300)
    assert(await kernelUp(baseUrl), 'Host B 卸载后外部内核必须仍在运行')
    assert(childA.exitCode === null, 'Host B 卸载不应杀掉 Host A 的子进程')
    log('Host B disposed: kernel still up, owner child alive')

    // ---- 4. Owner unload stops only its own child -------------------------
    const exitA = new Promise((resolve) => {
      if (childA.exitCode !== null) resolve({ code: childA.exitCode, signal: childA.signalCode })
      else childA.once('exit', (code, signal) => resolve({ code, signal }))
    })
    hostA.dispose()
    const exitedA = await Promise.race([exitA, sleep(6000).then(() => null)])
    assert(exitedA !== null, 'Host A 卸载应结束自己拉起的子进程')
    await waitFor(async () => !(await kernelUp(baseUrl)), 5000, 'Host A 卸载后内核应下线')
    log('Host A disposed: child exited', exitedA)

    // ---- 5. Restart on the same data: proposal is still there -------------
    const spawnedC = []
    const hostC = track(createHost({ baseUrl, dataDir: DATA_DIR, staticDir: STATIC_DIR, spawn: spawnSpy(spawnedC) }))
    const cLifecycle = await hostC.lifecycle()
    assert(cLifecycle.running === true, `Host C 重启后应健康：${JSON.stringify(cLifecycle)}`)
    assert(spawnedC.length === 1, `Host C 应重新 spawn 一次（得到 ${spawnedC.length}）`)
    const childC = spawnedC[0]
    assert(childC.pid !== childA.pid, '重启后的内核应是新进程')
    const healthC = await hostC.request('GET', '/ai-ledger/health')
    assert(healthC.json.running === true && healthC.json.managed === true && healthC.json.compatible === true, 'Host C health 应为 running/managed/compatible')
    const directC = await fetchJson(`${baseUrl}/api/health`)
    assert(directC.json.shell === 'dsh', '重启后的内核 shell 仍应为 dsh')
    const persisted = await findProposal(baseUrl, marker)
    assert(persisted && persisted.id === found.id, `重启后提案 ${marker} 应仍在隔离库中`)
    log('Host C restarted: pid', childC.pid, 'persisted proposal', persisted.id, persisted.status)

    const exitC = new Promise((resolve) => {
      if (childC.exitCode !== null) resolve({ code: childC.exitCode, signal: childC.signalCode })
      else childC.once('exit', (code, signal) => resolve({ code, signal }))
    })
    hostC.dispose()
    const exitedC = await Promise.race([exitC, sleep(6000).then(() => null)])
    assert(exitedC !== null, 'Host C 卸载应结束自己拉起的子进程')
    await waitFor(async () => !(await kernelUp(baseUrl)), 5000, 'Host C 卸载后内核应下线')
    log('Host C disposed: child exited', exitedC)

    log('== e2e_dsh_plugin PASS ==')
    console.log(`日志：${LOG_FILE}`)
  } finally {
    // Best-effort cleanup: never leave a kernel spawned by this script running.
    for (const host of hosts) {
      try {
        host.dispose()
      } catch {
        // ignore
      }
    }
    for (const child of children) {
      if (child.exitCode === null) {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
    }
  }
}

main().catch((error) => {
  try {
    log('FAIL:', (error && error.stack) || String(error))
  } catch {
    console.error(error)
  }
  console.error(`e2e_dsh_plugin 失败：${(error && error.message) || error}`)
  process.exitCode = 1
})

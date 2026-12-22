// Host routes for the Client shell: POST /ai-ledger/start and GET /ai-ledger/health.
// fetch is mocked (the health probe) and spawn is injected, so no process is
// started and no socket is opened.

import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULTS, fakeChild, jsonResponse, makeHost, mockFetch, networkError } from './helpers/host.mjs'

const DEFAULT_DIR = DEFAULTS.serverDir
const DEFAULT_BIN = DEFAULTS.serverCommand[0]
const HEALTH = {
  ok: true,
  service: 'ai-ledger',
  version: '0.1.0',
  vouchers: 95,
  ai_mode: 'offline',
  model: '',
  prompt_version: 'tax-ledger-v1.0',
  shell: 'dsh',
}

/** Host with a spawn spy that returns a fresh fake child each time. */
async function startableHost(config) {
  const spawned = []
  const host = await makeHost(config, {
    spawn(cmd, args, options) {
      const child = fakeChild(4000 + spawned.length)
      spawned.push({ cmd, args, options, child })
      return child
    },
  })
  return { ...host, spawned }
}

test('POST /ai-ledger/start is a no-op when the service already answers /api/health', async (t) => {
  const { request, spawned } = await startableHost()
  const http = mockFetch(t)
  http.on(jsonResponse(200, HEALTH))
  const res = await request('POST', '/ai-ledger/start')
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, {
    ok: true,
    running: true,
    health: HEALTH,
    baseUrl: 'http://127.0.0.1:8790',
    compatible: true,
    minCoreVersion: '0.1.0',
    managed: false,
  })
  assert.equal(spawned.length, 0)
  assert.equal(http.last.method, 'GET')
  assert.equal(http.last.url, 'http://127.0.0.1:8790/api/health')
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
})

test('POST /ai-ledger/start spawns the default binary detached with kernel env and does not spawn twice', async (t) => {
  const { request, spawned } = await startableHost()
  const http = mockFetch(t)
  http.on(() => { throw networkError('ECONNREFUSED') })

  const first = await request('POST', '/ai-ledger/start')
  assert.equal(first.status, 200)
  assert.equal(first.json.ok, true)
  assert.equal(first.json.running, false)
  assert.equal(first.json.started, true)
  assert.equal(first.json.pid, 4000)
  assert.equal(first.json.baseUrl, 'http://127.0.0.1:8790')
  assert.match(first.json.startedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, DEFAULT_BIN)
  assert.deepEqual(spawned[0].args, [])
  assert.equal(spawned[0].options.cwd, DEFAULT_DIR)
  assert.equal(spawned[0].options.detached, true)
  assert.equal(spawned[0].options.stdio, 'ignore')
  assert.equal(spawned[0].options.env.AI_LEDGER_DATA_DIR, DEFAULTS.dataDir)
  assert.equal(spawned[0].options.env.AI_LEDGER_STATIC_DIR, DEFAULTS.staticDir)
  assert.equal(spawned[0].options.env.AI_LEDGER_SHELL, 'dsh')
  assert.equal(spawned[0].options.env.AI_LEDGER_PORT, '8790')
  assert.equal(spawned[0].child.unrefCalls, 1)

  // While that child is alive a second click does not start another process.
  const second = await request('POST', '/ai-ledger/start')
  assert.equal(second.status, 200)
  assert.deepEqual(
    { ok: second.json.ok, running: second.json.running, starting: second.json.starting, pid: second.json.pid },
    { ok: true, running: false, starting: true, pid: 4000 },
  )
  assert.equal(spawned.length, 1)

  // Once it comes up the same route reports running instead.
  http.on(jsonResponse(200, HEALTH))
  const up = await request('POST', '/ai-ledger/start')
  assert.equal(up.json.running, true)
  assert.equal(up.json.health.service, 'ai-ledger')
  assert.equal(up.json.managed, true)
  assert.equal(spawned.length, 1)
})

test('POST /ai-ledger/start honours serverCommand / serverCwd / baseUrl / dataDir / staticDir config', async (t) => {
  const { request, spawned } = await startableHost({
    baseUrl: 'http://127.0.0.1:9001/',
    serverCommand: ['cargo', 'run', '--release'],
    serverCwd: '/tmp/ledger-checkout',
    dataDir: '/tmp/ledger-data',
    staticDir: '/tmp/ledger-static',
  })
  const http = mockFetch(t)
  http.on(() => { throw networkError() })
  const res = await request('POST', '/ai-ledger/start')
  assert.equal(res.json.started, true)
  assert.equal(res.json.baseUrl, 'http://127.0.0.1:9001')
  assert.equal(http.last.url, 'http://127.0.0.1:9001/api/health')
  assert.equal(spawned[0].cmd, 'cargo')
  assert.deepEqual(spawned[0].args, ['run', '--release'])
  assert.equal(spawned[0].options.cwd, '/tmp/ledger-checkout')
  assert.equal(spawned[0].options.detached, true)
  assert.equal(spawned[0].options.stdio, 'ignore')
  assert.equal(spawned[0].options.env.AI_LEDGER_DATA_DIR, '/tmp/ledger-data')
  assert.equal(spawned[0].options.env.AI_LEDGER_STATIC_DIR, '/tmp/ledger-static')
  assert.equal(spawned[0].options.env.AI_LEDGER_SHELL, 'dsh')
  assert.equal(spawned[0].options.env.AI_LEDGER_PORT, '9001')
})

test('a spawn failure is reported by the next health check and allows a retry', async (t) => {
  const { request, spawned } = await startableHost()
  const http = mockFetch(t)
  http.on(() => { throw networkError() })
  await request('POST', '/ai-ledger/start')
  assert.equal(spawned.length, 1)

  // Node reports ENOENT asynchronously through the 'error' event.
  spawned[0].child.emit('error', Object.assign(new Error('spawn /no/such/bin ENOENT'), { code: 'ENOENT' }))
  http.on(() => { throw networkError() })
  const health = await request('GET', '/ai-ledger/health')
  assert.equal(health.status, 502)
  assert.equal(health.json.ok, false)
  assert.equal(health.json.running, false)
  assert.equal(health.json.baseUrl, 'http://127.0.0.1:8790')
  assert.equal(health.json.compatible, false)
  assert.equal(health.json.managed, false)
  assert.match(health.json.error, /无法连接账房服务 http:\/\/127\.0\.0\.1:8790/)
  assert.match(health.json.lastStartError, /spawn .*ai-ledger 失败：spawn \/no\/such\/bin ENOENT/)

  // The failed child no longer counts as alive, so start tries again.
  http.on(() => { throw networkError() })
  const retry = await request('POST', '/ai-ledger/start')
  assert.equal(retry.json.started, true)
  assert.equal(spawned.length, 2)
  assert.equal(retry.json.pid, 4001)
})

test('GET /ai-ledger/health forwards /api/health: 200 when up, 502 when down', async (t) => {
  const { request, spawned } = await startableHost()
  const http = mockFetch(t)
  http.on(jsonResponse(200, HEALTH))
  const up = await request('GET', '/ai-ledger/health')
  assert.equal(up.status, 200)
  assert.deepEqual(up.json, {
    ok: true,
    running: true,
    status: 200,
    health: HEALTH,
    baseUrl: 'http://127.0.0.1:8790',
    compatible: true,
    minCoreVersion: '0.1.0',
    managed: false,
    startedAt: null,
    lastStartError: null,
  })

  http.on(() => { throw networkError('ECONNREFUSED') })
  const down = await request('GET', '/ai-ledger/health')
  assert.equal(down.status, 502)
  assert.equal(down.json.ok, false)
  assert.equal(down.json.running, false)
  assert.equal(down.json.startedAt, null)
  assert.equal(down.json.lastStartError, null)
  assert.equal(down.json.baseUrl, 'http://127.0.0.1:8790')
  assert.equal(down.json.compatible, false)
  assert.equal(down.json.managed, false)
  assert.equal(down.json.minCoreVersion, '0.1.0')
  assert.match(down.json.error, /ECONNREFUSED/)

  // A service that answers with an error is still running: forward its status.
  http.on(jsonResponse(500, { error: 'db locked', code: 'db_error' }))
  const broken = await request('GET', '/ai-ledger/health')
  assert.equal(broken.status, 500)
  assert.equal(broken.json.running, true)
  assert.equal(broken.json.ok, false)
  assert.equal(broken.json.health.code, 'db_error')
  assert.equal(broken.json.compatible, false)
  assert.equal(spawned.length, 0)
})

test('health reports compatible=false when the kernel version is below minCoreVersion', async (t) => {
  const { request } = await startableHost({ minCoreVersion: '0.2.0' })
  const http = mockFetch(t)
  http.on(jsonResponse(200, HEALTH))
  const res = await request('GET', '/ai-ledger/health')
  assert.equal(res.status, 200)
  assert.equal(res.json.compatible, false)
  assert.equal(res.json.minCoreVersion, '0.2.0')
  assert.equal(res.json.health.version, '0.1.0')

  // A newer kernel satisfies the handshake.
  http.on(jsonResponse(200, { ...HEALTH, version: '0.2.0' }))
  const ok = await request('GET', '/ai-ledger/health')
  assert.equal(ok.json.compatible, true)
})

test('unknown paths and methods under /ai-ledger return 404 without probing', async (t) => {
  const { request, route } = await startableHost()
  const http = mockFetch(t)
  for (const [method, path] of [['GET', '/ai-ledger/start'], ['POST', '/ai-ledger/health'], ['GET', '/ai-ledger/nope'], ['GET', '/ai-ledger'], ['POST', '/ai-ledger']]) {
    const res = await request(method, path)
    assert.equal(res.status, 404, `${method} ${path}`)
    assert.deepEqual(res.json, { ok: false, error: 'not found' })
  }
  assert.equal(http.calls.length, 0)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/ai-ledger')
})

test('a throwing probe is contained as a 500 instead of crashing the handler', async () => {
  const { route } = await makeHost()
  const req = { method: 'GET', url: 'http://x/ai-ledger/health' }
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(body) { this.body += body } }
  // A URL object that cannot be parsed makes the handler throw before probing.
  Object.defineProperty(req, 'url', { get() { throw new Error('boom') } })
  await route.handler(req, res)
  assert.equal(res.status, 500)
  assert.equal(JSON.parse(res.body).ok, false)
  assert.equal(JSON.parse(res.body).error, 'boom')
})

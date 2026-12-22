// Host config resolution, version handshake and service lifecycle.
// fetch is mocked and spawn is a fake child, so no real process is started.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEFAULTS, compareVersions, isVersionCompatible, resolveOptions, resolveServerCommand } from '../lib/index.js'
import { fakeChild, jsonResponse, makeHost, mockFetch, networkError } from './helpers/host.mjs'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..')
const VAR_DIR = path.join(REPO_ROOT, 'var')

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

function tempDir(t) {
  fs.mkdirSync(VAR_DIR, { recursive: true })
  const dir = fs.mkdtempSync(path.join(VAR_DIR, 'test-lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeExecutable(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '#!/bin/sh\n')
  fs.chmodSync(file, 0o755)
}

test('server command priority: config > env > packaged bin > release > debug', (t) => {
  const tmp = tempDir(t)
  const bundleDir = path.join(tmp, 'dsh-ai-ledger')
  const repoRoot = path.join(tmp, 'repo')
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const packaged = path.join(bundleDir, 'bin', `ai-ledger-${process.platform}-${process.arch}${suffix}`)
  const release = path.join(repoRoot, 'target', 'release', `ai-ledger${suffix}`)
  const debug = path.join(repoRoot, 'target', 'debug', `ai-ledger${suffix}`)
  writeExecutable(packaged)
  writeExecutable(release)

  const options = (config, env) => ({ env: env || {}, bundleDir, repoRoot })
  assert.deepEqual(resolveServerCommand({ serverCommand: ['/custom/bin', '--flag'] }, options({}, { AI_LEDGER_SERVER_BIN: '/env/bin' })), ['/custom/bin', '--flag'])
  assert.deepEqual(resolveServerCommand({ serverCommand: 'not-an-array' }, options({}, { AI_LEDGER_SERVER_BIN: '/env/bin' })), ['/env/bin'])
  assert.deepEqual(resolveServerCommand({}, options({}, { AI_LEDGER_SERVER_BIN: '/env/bin' })), ['/env/bin'])
  assert.deepEqual(resolveServerCommand({}, options()), [packaged])

  fs.rmSync(packaged)
  assert.deepEqual(resolveServerCommand({}, options()), [release])

  fs.rmSync(release)
  writeExecutable(debug)
  assert.deepEqual(resolveServerCommand({}, options()), [debug])

  // Non-executable candidates are skipped and the packaged path is reported.
  fs.chmodSync(debug, 0o644)
  assert.deepEqual(resolveServerCommand({}, options()), [packaged])
})

test('resolveOptions applies config/env overrides and builds the kernel env', () => {
  const opts = resolveOptions(
    { baseUrl: 'http://127.0.0.1:9012/', dataDir: '/tmp/a', staticDir: '/tmp/s', minCoreVersion: '0.2.0', timeoutMs: 1234, autoStart: false },
    { env: {} },
  )
  assert.equal(opts.baseUrl, 'http://127.0.0.1:9012')
  assert.equal(opts.port, '9012')
  assert.equal(opts.dataDir, '/tmp/a')
  assert.equal(opts.staticDir, '/tmp/s')
  assert.equal(opts.minCoreVersion, '0.2.0')
  assert.equal(opts.timeoutMs, 1234)
  assert.equal(opts.autoStart, false)
  assert.deepEqual(
    {
      data: opts.childEnv.AI_LEDGER_DATA_DIR,
      static: opts.childEnv.AI_LEDGER_STATIC_DIR,
      shell: opts.childEnv.AI_LEDGER_SHELL,
      port: opts.childEnv.AI_LEDGER_PORT,
    },
    { data: '/tmp/a', static: '/tmp/s', shell: 'dsh', port: '9012' },
  )

  const fromEnv = resolveOptions({}, { env: { AI_LEDGER_DATA_DIR: '/tmp/env-data', AI_LEDGER_STATIC_DIR: '/tmp/env-static', AI_LEDGER_AUTOSTART: '0' } })
  assert.equal(fromEnv.dataDir, '/tmp/env-data')
  assert.equal(fromEnv.staticDir, '/tmp/env-static')
  assert.equal(fromEnv.autoStart, false)
  assert.equal(fromEnv.baseUrl, 'http://127.0.0.1:8790')
  assert.equal(fromEnv.childEnv.AI_LEDGER_PORT, '8790')

  const desktopEnv = resolveOptions({}, { env: { LEDGER_DATA_DIR: '/tmp/desktop-data' } })
  assert.equal(desktopEnv.dataDir, '/tmp/desktop-data')
  assert.equal(desktopEnv.autoStart, true)

  const defaults = resolveOptions({}, { env: {} })
  assert.equal(defaults.dataDir, DEFAULTS.dataDir)
  assert.equal(defaults.staticDir, DEFAULTS.staticDir)
  assert.equal(defaults.minCoreVersion, '0.1.0')
})

test('version handshake compares semver-like versions', () => {
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0)
  assert.equal(compareVersions('0.2.0', '0.1.0'), 1)
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1)
  assert.equal(compareVersions('v0.10.0', '0.9.9'), 1)
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('bad', '0.1.0'), null)
  assert.equal(isVersionCompatible('0.1.0', '0.1.0'), true)
  assert.equal(isVersionCompatible('0.2.0', '0.1.0'), true)
  assert.equal(isVersionCompatible('0.0.9', '0.1.0'), false)
  assert.equal(isVersionCompatible(undefined, '0.1.0'), false)
  assert.equal(isVersionCompatible('1.0.0', ''), true)
})

test('apply auto-probes, spawns once, waits for health, and unload kills its own child', async (t) => {
  const http = mockFetch(t)
  http.on(() => { throw networkError() }) // apply probe: down
  http.on(() => { throw networkError() }) // wait poll 1: still down
  http.on(jsonResponse(200, HEALTH)) // wait poll 2: up
  const spawned = []
  const host = await makeHost(
    { autoStart: true, pollIntervalMs: 1, startTimeoutMs: 200 },
    {
      spawn(cmd, args, options) {
        const child = fakeChild(5000)
        spawned.push({ cmd, args, options, child })
        return child
      },
    },
  )
  assert.ok(host.lifecycle, 'onLifecycle exposes the auto-start promise')
  const result = await host.lifecycle
  assert.equal(result.running, true)
  assert.equal(result.health.version, '0.1.0')
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, DEFAULTS.serverCommand[0])
  assert.equal(spawned[0].options.env.AI_LEDGER_SHELL, 'dsh')

  http.on(jsonResponse(200, HEALTH))
  const health = await host.request('GET', '/ai-ledger/health')
  assert.equal(health.status, 200)
  assert.equal(health.json.managed, true)
  assert.equal(health.json.compatible, true)
  assert.equal(health.json.lastStartError, null)

  const lifecycleEffect = host.effects.find((effect) => effect.label === 'ai-ledger: lifecycle')
  assert.ok(lifecycleEffect)
  lifecycleEffect.dispose()
  assert.equal(spawned[0].child.killCalls, 1)
  assert.deepEqual(spawned[0].child.killSignals, ['SIGTERM'])
})

test('an external running kernel is reused and never spawned or killed', async (t) => {
  const http = mockFetch(t)
  http.always(jsonResponse(200, HEALTH))
  const spawned = []
  const host = await makeHost(
    { autoStart: true, pollIntervalMs: 1, startTimeoutMs: 100 },
    {
      spawn() {
        spawned.push(1)
        return fakeChild()
      },
    },
  )
  const result = await host.lifecycle
  assert.equal(result.running, true)
  assert.equal(result.external, true)
  assert.equal(spawned.length, 0)

  const health = await host.request('GET', '/ai-ledger/health')
  assert.equal(health.json.running, true)
  assert.equal(health.json.managed, false)
  assert.equal(health.json.compatible, true)

  const lifecycleEffect = host.effects.find((effect) => effect.label === 'ai-ledger: lifecycle')
  lifecycleEffect.dispose()
  assert.equal(spawned.length, 0)
  const after = await host.request('GET', '/ai-ledger/health')
  assert.equal(after.json.running, true)
  assert.equal(after.json.managed, false)
})

test('startup timeout is diagnosed in lastStartError and does not spawn twice', async (t) => {
  const http = mockFetch(t)
  http.on(() => { throw networkError() }) // apply probe: down
  http.always(() => { throw networkError() }) // every poll stays down
  const spawned = []
  const host = await makeHost(
    { autoStart: true, pollIntervalMs: 1, startTimeoutMs: 25 },
    {
      spawn() {
        const child = fakeChild(5100)
        spawned.push({ child })
        return child
      },
    },
  )
  const result = await host.lifecycle
  assert.equal(result.running, false)
  assert.equal(result.timeout, true)
  assert.equal(spawned.length, 1)

  const health = await host.request('GET', '/ai-ledger/health')
  assert.equal(health.status, 502)
  assert.equal(health.json.managed, false)
  assert.match(health.json.lastStartError, /账房服务启动超时（25ms）/)

  // The child is still alive: another start reports starting and spawns nothing.
  const again = await host.request('POST', '/ai-ledger/start')
  assert.equal(again.json.starting, true)
  assert.equal(spawned.length, 1)

  const lifecycleEffect = host.effects.find((effect) => effect.label === 'ai-ledger: lifecycle')
  lifecycleEffect.dispose()
  assert.equal(spawned[0].child.killCalls, 1)
})

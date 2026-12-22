// Client half: window.__ModuleLoader__ registration, slots, and the
// start-from-down flow (health → button → POST /ai-ledger/start → poll → iframe).
// React is a tiny hook runtime; fetch is mocked; nothing opens a window.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_FILE = path.resolve(TEST_DIR, '..', 'lib', 'client.js')
const SOURCE = fs.readFileSync(CLIENT_FILE, 'utf8')

/** Load lib/client.js with a fake window and return its ModuleLoader entry. */
function loadClient() {
  let entry = null
  const fakeWindow = { __ModuleLoader__: { load(definition) { entry = definition } } }
  // eslint-disable-next-line no-new-func
  new Function('window', SOURCE)(fakeWindow)
  assert.ok(entry, 'client.js must call window.__ModuleLoader__.load')
  return entry
}

/** Minimal React runtime: createElement + useState/useRef/useEffect for one component. */
function createReact() {
  const hooks = []
  let index = 0
  let pendingEffects = []
  let renderQueued = false
  let Component = null
  let tree = null
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const i = index
      index += 1
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial
      const setState = (value) => {
        hooks[i] = typeof value === 'function' ? value(hooks[i]) : value
        scheduleRender()
      }
      return [hooks[i], setState]
    },
    useRef(initial) {
      const i = index
      index += 1
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useEffect(fn, deps) {
      const i = index
      index += 1
      const prev = hooks[i]
      const changed = !prev || !deps || !prev.deps || deps.some((dep, j) => dep !== prev.deps[j])
      if (changed) pendingEffects.push({ i, fn, deps })
    },
  }
  function render() {
    index = 0
    tree = Component()
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      const cleanup = effect.fn()
      hooks[effect.i] = { deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
    return tree
  }
  function scheduleRender() {
    if (renderQueued) return
    renderQueued = true
    queueMicrotask(() => {
      renderQueued = false
      render()
    })
  }
  return {
    React,
    mount(component) {
      Component = component
      return render()
    },
    tree: () => tree,
    unmount() {
      for (const hook of hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
      }
    },
  }
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('client registers the main slot iframe page and the 账房 sidebar entry', () => {
  const entry = loadClient()
  assert.equal(entry.id, 'dsh-ai-ledger')
  assert.equal(typeof entry.factory, 'function')
  const React = { createElement: () => null }
  const plugin = entry.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual(plugin.inject, ['slots'])
  const registrations = []
  const effects = []
  const ctx = {
    slots: {
      inject(slot, factory) {
        return factory()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
  }
  plugin.apply(ctx)
  assert.equal(effects.length, 2)
  const main = registrations.find((r) => r.options.name === 'main')
  assert.ok(main, 'main slot registered')
  assert.equal(main.options.key, 'ai-ledger')
  assert.equal(typeof main.component, 'function')
  const side = registrations.find((r) => r.options.name === 'sidebar.panellist')
  assert.ok(side, 'sidebar.panellist registered')
  assert.equal(side.options.id, 'ai-ledger')
  assert.equal(side.options.label, '账房')
  assert.equal(typeof side.component, 'function')
  assert.ok(SOURCE.includes('/?shell=dsh'))
  assert.ok(SOURCE.includes('启动账房'))
})

test('client shows 启动账房 when health is down, POSTs start, polls, then renders the iframe', async (t) => {
  const entry = loadClient()
  const runtime = createReact()
  const plugin = entry.factory(() => runtime.React)
  let LedgerPage = null
  plugin.apply({
    slots: {
      inject(slot, factory) {
        return factory()
      },
      register(options, component) {
        if (options.name === 'main') LedgerPage = component
        return () => {}
      },
    },
    effect(fn) {
      return fn()
    },
  })
  assert.ok(LedgerPage)

  const calls = []
  let healthCalls = 0
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input)
    const method = init.method || 'GET'
    calls.push({ method, url })
    if (url === '/ai-ledger/start' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, running: false, started: true, baseUrl: 'http://127.0.0.1:8790' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === '/ai-ledger/health') {
      healthCalls += 1
      if (healthCalls === 1) {
        return new Response(JSON.stringify({ ok: false, running: false, error: '无法连接账房服务', baseUrl: 'http://127.0.0.1:8790', minCoreVersion: '0.1.0' }), { status: 502 })
      }
      if (healthCalls === 2) {
        return new Response(JSON.stringify({ ok: false, running: false, error: '仍在启动', baseUrl: 'http://127.0.0.1:8790' }), { status: 502 })
      }
      return new Response(JSON.stringify({
        ok: true,
        running: true,
        health: { ok: true, service: 'ai-ledger', version: '0.1.0', shell: 'dsh' },
        baseUrl: 'http://127.0.0.1:8790',
        compatible: true,
        minCoreVersion: '0.1.0',
      }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${method} ${url}`)
  })

  runtime.mount(LedgerPage)
  await flush()
  const tree = runtime.tree()
  assert.match(textOf(tree), /账房还没启动/)
  const button = findNode(tree, (node) => node.type === 'button')
  assert.ok(button, 'start button shown when health is down')
  assert.match(textOf(button), /启动账房/)

  // Speed up the 500ms poll timer for this test.
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn) => {
    queueMicrotask(fn)
    return 1
  }
  t.after(() => {
    globalThis.setTimeout = realSetTimeout
  })

  await button.props.onClick()
  await flush()

  assert.ok(calls.some((call) => call.method === 'POST' && call.url === '/ai-ledger/start'), 'POST /ai-ledger/start called')
  assert.ok(calls.filter((call) => call.url === '/ai-ledger/health').length >= 3, 'health polled until ready')
  const iframe = findNode(runtime.tree(), (node) => node.type === 'iframe')
  assert.ok(iframe, 'iframe rendered once healthy')
  assert.equal(iframe.props.src, 'http://127.0.0.1:8790/?shell=dsh')
  assert.equal(iframe.props.title, 'AI 账房')
  runtime.unmount()
})

test('client shows a version warning when the kernel is incompatible', async (t) => {
  const entry = loadClient()
  const runtime = createReact()
  const plugin = entry.factory(() => runtime.React)
  let LedgerPage = null
  plugin.apply({
    slots: {
      inject(slot, factory) {
        return factory()
      },
      register(options, component) {
        if (options.name === 'main') LedgerPage = component
        return () => {}
      },
    },
    effect(fn) {
      return fn()
    },
  })
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    ok: true,
    running: true,
    health: { ok: true, service: 'ai-ledger', version: '0.0.9', shell: 'dsh' },
    baseUrl: 'http://127.0.0.1:8790',
    compatible: false,
    minCoreVersion: '0.1.0',
  }), { status: 200 }))
  runtime.mount(LedgerPage)
  await flush()
  const tree = runtime.tree()
  assert.match(textOf(tree), /账房内核版本过低/)
  assert.equal(findNode(tree, (node) => node.type === 'iframe'), null)
  runtime.unmount()
})

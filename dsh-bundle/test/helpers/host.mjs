// Test harness for the Host half of dsh-ai-ledger.
//
// makeHost() builds the smallest `ctx` the plugin needs (webServer + tools,
// the two services it declares in `inject`), runs `apply()` without any
// network, and exposes the registered tools and the `/ai-ledger` route.
// mockFetch() replaces the global fetch for one test and records every call,
// so tests can assert method / path / query / body without a server.

import { Readable } from 'node:stream'

import { DEFAULTS, apply } from '../../lib/index.js'

const BASE = DEFAULTS.baseUrl

export { DEFAULTS }

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain' } })
}

/** A network-level failure shaped like Node's fetch: TypeError + cause.code. */
export function networkError(code = 'ECONNREFUSED') {
  const error = new TypeError('fetch failed')
  error.cause = Object.assign(new Error(`connect ${code} ${BASE}`), { code })
  return error
}

/**
 * Replace globalThis.fetch for the duration of `t`. Responders are consumed in
 * call order; each receives the recorded call and returns a Response (or throws).
 */
export function mockFetch(t) {
  const calls = []
  const responders = []
  const persistent = []
  const impl = async (input, init = {}) => {
    const url = new URL(String(input))
    const call = {
      method: init.method || 'GET',
      url: url.href,
      path: url.pathname,
      search: Object.fromEntries(url.searchParams),
      headers: init.headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      hasBody: init.body !== undefined,
      signal: init.signal,
    }
    calls.push(call)
    const respond = responders.shift() ?? persistent[0]
    if (respond === undefined) throw new Error(`unexpected fetch ${call.method} ${call.url}`)
    // Like the real fetch, an already-aborted signal rejects before any I/O.
    if (init.signal && init.signal.aborted) throw init.signal.reason
    return respond(call)
  }
  t.mock.method(globalThis, 'fetch', impl)
  return {
    calls,
    /** Queue one responder: a Response, a status/body pair, or a function. */
    on(respond) {
      if (typeof respond === 'function') responders.push(respond)
      else responders.push(() => respond)
    },
    /** Reuse one responder whenever the one-shot queue is empty. */
    always(respond) {
      persistent.length = 0
      if (typeof respond === 'function') persistent.push(respond)
      else if (respond && typeof respond.clone === 'function') persistent.push(() => respond.clone())
      else persistent.push(() => respond)
      return this
    },
    get last() {
      return calls.at(-1)
    },
  }
}

/** A ChildProcess stand-in for the /ai-ledger/start tests. */
export function fakeChild(pid = 4242) {
  const listeners = new Map()
  return {
    pid,
    exitCode: null,
    unrefCalls: 0,
    killCalls: 0,
    killSignals: [],
    unref() {
      this.unrefCalls += 1
    },
    kill(signal) {
      this.killCalls += 1
      this.killSignals.push(signal)
      this.exitCode = 0
      return true
    },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) || []), listener])
      return this
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) || []) listener(...args)
    },
  }
}

function mockResponse() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers || {}
    },
    end(body) {
      out.body += String(body || '')
    },
  }
}

/**
 * Build a fake ctx and apply the plugin.
 * @param config  plugin row config (baseUrl / serverCommand / serverDir / timeoutMs ...)
 * @param deps    { spawn, env, fetch, onLifecycle }
 *
 * Auto-start is off by default here so ordinary tool/route tests never probe
 * or spawn anything; pass `{ autoStart: true }` in config to exercise it.
 */
export async function makeHost(config = {}, deps = {}) {
  const routes = []
  const tools = new Map()
  const effects = []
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
  const baseConfig = config && typeof config === 'object' ? config : {}
  const mergedConfig = { autoStart: false, ...baseConfig }
  let lifecycle = null
  const mergedDeps = {
    ...deps,
    onLifecycle(pending) {
      lifecycle = pending
      if (typeof deps.onLifecycle === 'function') deps.onLifecycle(pending)
    },
  }
  apply(ctx, mergedConfig, mergedDeps)
  const route = routes[0]
  async function request(method, path, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = `http://x${path}`
    const res = mockResponse()
    await route.handler(req, res)
    let json = null
    try {
      json = JSON.parse(res.out.body)
    } catch {
      json = null
    }
    return { status: res.out.status, json, raw: res.out.body, headers: res.out.headers }
  }
  return { ctx, routes, tools, effects, route, request, lifecycle }
}

export { BASE }

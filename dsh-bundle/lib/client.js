// Client half of the dsh-ai-ledger bundle.
//
// Registers a full-height `main` slot page that embeds the ledger SPA in an
// iframe (`?shell=dsh`) plus a `sidebar.panellist` entry labelled「账房」.
// The Host serves /ai-ledger/health and /ai-ledger/start; when the kernel is
// down the page offers a「启动账房」button and polls health until it is up.
//
// No side effects at factory time: slots and timers are owned by apply/React.

window.__ModuleLoader__.load({
  id: 'dsh-ai-ledger',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const ROUTE = '/ai-ledger'
    const DEFAULT_BASE_URL = 'http://127.0.0.1:8790'
    const POLL_MS = 500
    const START_TIMEOUT_MS = 30_000

    async function readJson(res) {
      try {
        return await res.json()
      } catch {
        return null
      }
    }

    async function getHealth() {
      try {
        const res = await fetch(`${ROUTE}/health`, { cache: 'no-store' })
        const body = await readJson(res)
        return body && typeof body === 'object' ? body : { ok: false, running: false, error: `HTTP ${res.status}` }
      } catch (error) {
        return { ok: false, running: false, error: (error && error.message) || String(error) }
      }
    }

    async function postStart() {
      try {
        const res = await fetch(`${ROUTE}/start`, { method: 'POST' })
        const body = await readJson(res)
        return body && typeof body === 'object' ? body : { ok: res.ok }
      } catch (error) {
        return { ok: false, error: (error && error.message) || String(error) }
      }
    }

    const pageStyle = {
      height: '100%',
      width: '100%',
      minHeight: 0,
      display: 'flex',
      flexDirection: 'column',
      background: 'var(--dsw-alias-bg-base, #f7f7f5)',
      color: 'var(--dsw-alias-label-primary, #1c1c21)',
    }

    const panelStyle = {
      height: '100%',
      width: '100%',
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px',
      background: 'var(--dsw-alias-bg-base, #f7f7f5)',
      color: 'var(--dsw-alias-label-primary, #1c1c21)',
      fontFamily: 'inherit',
    }

    const cardStyle = {
      width: 'min(420px, 100%)',
      boxSizing: 'border-box',
      padding: '22px 24px',
      border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.14))',
      borderRadius: '12px',
      background: 'var(--dsw-alias-bg-base, #fff)',
      textAlign: 'center',
      lineHeight: 1.6,
    }

    function buttonStyle(disabled) {
      return {
        marginTop: '14px',
        height: '34px',
        padding: '0 16px',
        borderRadius: '8px',
        border: '1px solid transparent',
        background: disabled ? 'var(--dsw-alias-border-l2, #bbb)' : 'var(--dsw-alias-label-primary, #1b1b20)',
        color: 'var(--dsw-alias-bg-base, #fff)',
        font: 'inherit',
        fontSize: '13px',
        fontWeight: 600,
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.6 : 1,
      }
    }

    function LedgerPage() {
      const [view, setView] = useState({
        phase: 'checking',
        baseUrl: DEFAULT_BASE_URL,
        health: null,
        compatible: true,
        minCoreVersion: null,
        error: null,
      })
      const [starting, setStarting] = useState(false)
      const aliveRef = useRef(true)
      const timerRef = useRef(null)
      const generationRef = useRef(0)

      const applyHealth = (body) => {
        const baseUrl = (body && typeof body.baseUrl === 'string' && body.baseUrl) || DEFAULT_BASE_URL
        if (body && body.running) {
          setView({
            phase: 'ready',
            baseUrl,
            health: body.health || null,
            compatible: body.compatible !== false,
            minCoreVersion: body.minCoreVersion || null,
            error: null,
          })
          return
        }
        setView({
          phase: 'down',
          baseUrl,
          health: null,
          compatible: true,
          minCoreVersion: (body && body.minCoreVersion) || null,
          error: (body && (body.lastStartError || body.error)) || '账房服务尚未启动',
        })
      }

      useEffect(() => {
        aliveRef.current = true
        let cancelled = false
        getHealth().then((body) => {
          if (!cancelled) applyHealth(body)
        })
        return () => {
          cancelled = true
          aliveRef.current = false
          if (timerRef.current) clearTimeout(timerRef.current)
        }
      }, [])

      const start = async () => {
        if (starting) return
        setStarting(true)
        const generation = generationRef.current + 1
        generationRef.current = generation
        setView((prev) => ({ ...prev, phase: 'starting', error: null }))
        const started = await postStart()
        if (!aliveRef.current || generation !== generationRef.current) return
        const deadline = Date.now() + START_TIMEOUT_MS
        const poll = async () => {
          if (!aliveRef.current || generation !== generationRef.current) return
          const body = await getHealth()
          if (!aliveRef.current || generation !== generationRef.current) return
          if (body && body.running) {
            setStarting(false)
            applyHealth(body)
            return
          }
          if (Date.now() >= deadline) {
            setStarting(false)
            setView({
              phase: 'down',
              baseUrl: (started && started.baseUrl) || (body && body.baseUrl) || DEFAULT_BASE_URL,
              health: null,
              compatible: true,
              minCoreVersion: (body && body.minCoreVersion) || null,
              error: (body && (body.lastStartError || body.error)) || (started && started.error) || '启动超时，请稍后重试',
            })
            return
          }
          timerRef.current = setTimeout(poll, POLL_MS)
        }
        await poll()
      }

      if (view.phase === 'ready' && view.compatible) {
        return h(
          'div',
          { style: pageStyle },
          h('iframe', {
            title: 'AI 账房',
            src: `${view.baseUrl}/?shell=dsh`,
            style: {
              flex: '1 1 auto',
              width: '100%',
              height: '100%',
              minHeight: 0,
              border: '0',
              display: 'block',
              background: '#fff',
            },
          }),
        )
      }

      if (view.phase === 'checking') {
        return h(
          'div',
          { style: panelStyle },
          h('div', { style: cardStyle }, h('div', { style: { fontSize: '14px', fontWeight: 600 } }, '正在连接账房…')),
        )
      }

      if (view.phase === 'ready' && !view.compatible) {
        return h(
          'div',
          { style: panelStyle },
          h(
            'div',
            { style: cardStyle },
            h('div', { style: { fontSize: '15px', fontWeight: 650 } }, '账房内核版本过低'),
            h(
              'div',
              { style: { marginTop: '8px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary, #63636b)' } },
              `需要内核版本 ≥ ${view.minCoreVersion || '0.1.0'}，当前为 ${(view.health && view.health.version) || '未知'}。请更新账房内核后重试。`,
            ),
          ),
        )
      }

      return h(
        'div',
        { style: panelStyle },
        h(
          'div',
          { style: cardStyle },
          h('div', { style: { fontSize: '15px', fontWeight: 650 } }, starting || view.phase === 'starting' ? '正在启动账房…' : '账房还没启动'),
          h(
            'div',
            { style: { marginTop: '8px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary, #63636b)', overflowWrap: 'anywhere' } },
            starting || view.phase === 'starting' ? '已发出启动请求，正在等待内核就绪。' : (view.error || '点击下方按钮在本机拉起账房服务。'),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: starting || view.phase === 'starting',
              onClick: start,
              style: buttonStyle(starting || view.phase === 'starting'),
            },
            starting || view.phase === 'starting' ? '正在启动…' : '启动账房',
          ),
        ),
      )
    }

    function LedgerIcon(props) {
      const size = (props && props.size) || 18
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }, 'aria-hidden': true },
        h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
          h('path', { d: 'M5 4.5h11a2 2 0 0 1 2 2V19H7a2 2 0 0 1-2-2z' }),
          h('path', { d: 'M8 9h7M8 12.5h7M8 16h4' }),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : null)
        if (!slots) return
        const reg = (slot, options, component) => ctx.effect(() => slots.inject(slot, () => slots.register({ name: slot, ...options }, component)))
        reg('main', { key: 'ai-ledger', order: 0 }, LedgerPage)
        reg('sidebar.panellist', { id: 'ai-ledger', order: 74, label: '账房' }, LedgerIcon)
      },
    }
  },
})

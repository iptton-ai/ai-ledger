// Read-only shared skill previews in the stock DSH right sidebar. The Agent's
// own skill registry remains unchanged; the files are read through a constrained
// plugin route. This module is mounted by the root shell using DSH's client
// slot APIs (and only when the sidebar service is available).
window.__ModuleLoader__.load({
  id: 'dsh-ai-ledger-skill-preview',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React
    return {
      inject: [...new Set([...inject, 'conversation', 'sidebarRight', 'sidebarRightTabs'])],
      apply(ctx) {
        const KIND = 'ai-ledger-skill'
        const ID = 'ai-ledger-skill-reader'
        let entries = []
        const refresh = () => fetch('/ai-ledger/skills', { cache: 'no-store' }).then((r) => r.ok ? r.json() : { skills: [] })
          .then((body) => { entries = Array.isArray(body.skills) ? body.skills : [] })
        refresh().catch(() => {})
        const source = {
          trigger: '/', name: 'ai-ledger-shared', order: 1,
          candidates(session, { query, signal }) {
            if (ctx.sessions.subagentAddress?.(session.sessionId) !== undefined) return []
            const needle = String(query || '').trim().toLowerCase()
            return refresh().then(() => signal.aborted ? [] : entries.filter(({ name }) => name.toLowerCase().includes(needle))
              .map(({ name, description }) => ({ name, description })))
          },
          warm(session) { if (ctx.sessions.subagentAddress?.(session.sessionId) === undefined) refresh().catch(() => {}) },
          lexicon() { return entries.map(({ name }) => name) }, subscribeLexicon() { return () => {} },
          openReference(session, { ref }) {
            if (ctx.sessions.subagentAddress?.(session.sessionId) !== undefined) return false
            const name = String(ref || '').replace(/^\//, '')
            const entry = entries.find((s) => s.name === name)
            if (!entry) return false
            ctx.sidebarRight.openTab(KIND, { key: entry.key, params: { name, key: entry.key } })
            return true
          },
          onPick({ candidate }) { return { text: '/' + candidate.name + ' ' } },
        }
        // This DSH release keeps the input controller session-scoped. Use the
        // existing session-scoped action slot to register the catalog only;
        // it renders no UI, sends nothing, and never replaces the input bar.
        // The composer is already session-scoped. The session-scoped slot's
        // inject callback gets the existing controller through uiSession;
        // adding only the shared / source leaves the menu/input components
        // and the Agent's normal skill tool and permissions untouched.
        ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          {
            name: 'conversation.input.right', id: 'ai-ledger-shared-skills', order: 10000,
            inject: (sessionId) => {
              const c = ctx.get('conversation')?.inputTriggers?.(sessionId)
                ?? ctx.get('inputTriggers')?.sessionOf?.(ctx.sessions.scope(sessionId))
              if (c) {
                const off = c.registerSource(source)
                ctx.effect(() => off, 'ai-ledger: shared skill source lifetime')
              }
              return {}
            },
          },
          function SharedSkillMenu() { return null },
        )), 'ai-ledger: shared skill binding')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID, kind: KIND, priority: 'builtin', keepMounted: true,
          patterns: [KIND + '/*'], title: (address) => entries.find((s) => s.key === address.split('/').pop())?.name || '共享技能',
        }), 'ai-ledger: shared skill tab')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: ID, locale: 'sidebarDocumentPreview', children: { 'sidebar.right.tab.guide.actions': { kind: 'list', scope: 'root' } } },
          function SkillText({ useTabInfo, t }) {
            const { tab, signal } = useTabInfo()
            const params = tab.navigation.params || {}
            const [state, setState] = useState({ loading: true })
            const [retry, setRetry] = useState(0)
            useEffect(() => {
              let mounted = true
              setState({ loading: true })
              const q = new URLSearchParams({ name: params.name || '', key: params.key || '' })
              fetch('/ai-ledger/skill?' + q, { cache: 'no-store', signal }).then(async (r) => {
                if (!r.ok) throw new Error(t('error.unavailable', { message: 'HTTP ' + r.status }))
                const text = await r.text()
                if (mounted) setState({ text })
              }).catch((e) => { if (mounted && e.name !== 'AbortError') setState({ error: String(e.message || e) }) })
              return () => { mounted = false }
            }, [params.name, params.key, signal, retry, t])
            if (state.loading) return h('div', { role: 'status', style: { padding: 16 } }, t('loading'))
            if (state.error) return h('div', { role: 'alert', style: { padding: 16 } }, state.error, ' ', h('button', { type: 'button', onClick: () => setRetry((n) => n + 1) }, t('retry')))
            return h('div', { 'data-ai-ledger-skill-text': params.name, style: { padding: 12, height: '100%', overflow: 'auto' } },
              h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontSize: 12, lineHeight: 1.65, fontFamily: 'var(--dsw-font-family-code)' } }, state.text))
          },
        )), 'ai-ledger: read-only shared skill')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: ID },
          function SkillTitle({ useTabInfo }) { return h(React.Fragment, null, useTabInfo().tab.title) },
        )), 'ai-ledger: shared skill title')
      },
    }
  },
})

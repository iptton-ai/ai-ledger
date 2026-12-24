'use strict';

/* ───────────────────────── DSH 操作员客户端（直接实现 DSH 服务契约） ─────────────────────────
   对话页的数据与动作全部经账房服务的同源网关（/api/dsh/*）直达 DSH Host，不加载 DSH 的前端：
     · 一元 RPC：POST /api/dsh/rpc {method,args} → DSH POST /api/<method>（session/create、session/prompt、session/cancel…）
     · 流：WebSocket /api/dsh/mux ⇄ DSH /api/remote.mux（$events 事件流、session/control 投影流、session/follow 转录流）
   线协议（信封、帧、事件名、字段）全部按 docs/research/dsh-contract-*.md 逐字实现；契约变更先改 docs/11。
   本文件不依赖 app.js 的加载顺序，只在其后运行时复用 app.js 的 md 渲染与格式化工具（renderMarkdown/esc/…）。 */
const Dsh = (function(){
  const S = {
    status: { configured: false, connected: false, origin: null },
    mux: null,                 // Mux 实例（连接后创建）
    clientId: null,            // $events ready 帧给的 clientId；回答 waterfall 时必须带
    sessions: new Map(),       // sessionId → 行（session/list 摘要 + control 投影合并）
    archivedIds: new Set(),    // workspace/follow 的归档会话集合：session/list 仍会返回它们，列表必须在这里过滤
    pinnedIds: new Set(),      // workspace/follow 的置顶会话集合（预留，与 DSH 侧栏一致）
    listListeners: new Set(), stateListeners: new Set(),
    pending: new Map(),        // eventId → 待应答的 waterfall（审批 / 提问）
    pendingListeners: new Set(),
  };

  function uuid(){ return (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c){ var r = Math.random()*16|0; return (c === 'x' ? r : (r&3|8)).toString(16); })); }
  function err(msg, code, details){ var e = new Error(msg); if (code) e.code = code; if (details) e.details = details; return e; }

  /* ── 账房会话标签（P1-9）：只让本应用创建的会话出现在对话侧栏 ──
     新会话在 createSession 时记入 localStorage 集合；旧会话用 session/search 搜首条 prompt 的固定标记
     「[账房上下文]」回填。无法可靠判定的旧会话只在「高级 → 查看全部 DSH 会话」里出现。
     HAS_LS 只用于 Node 单测（vm 沙箱没有 localStorage）：没有存储能力时沿用旧的 cwd 过滤，
     不破坏 scripts/test_dsh_client.test.mjs 的既有用例；浏览器里一律严格按账房标签过滤。 ── */
  const LEDGER_KEY = 'ai-ledger-dsh-session-ids';
  const LEDGER_MARK = '[账房上下文]';
  const HAS_LS = (function(){ try { return typeof localStorage !== 'undefined' && !!localStorage; } catch (e) { return false; } })();
  const ledgerIds = new Set();
  (function(){ if (!HAS_LS) return; try { var a = JSON.parse(localStorage.getItem(LEDGER_KEY) || '[]'); (Array.isArray(a) ? a : []).forEach(function(x){ if (typeof x === 'string' && x) ledgerIds.add(x); }); } catch (e) {} })();
  function saveLedgerIds(){ if (!HAS_LS) return; try { localStorage.setItem(LEDGER_KEY, JSON.stringify(Array.from(ledgerIds))); } catch (e) {} }
  function markLedger(id){ if (!id) return; if (!ledgerIds.has(id)) { ledgerIds.add(id); saveLedgerIds(); } }
  function isLedger(id){ return ledgerIds.has(id); }
  var ledgerSearch = null;
  function backfillLedgerIds(){
    if (ledgerSearch) return ledgerSearch;
    ledgerSearch = rpc('session/search', { query: LEDGER_MARK }).then(function(v){
      var items = (v && v.items) || [];
      var changed = false;
      items.forEach(function(it){ if (it && it.sessionId && !ledgerIds.has(it.sessionId)) { ledgerIds.add(it.sessionId); changed = true; } });
      if (changed) { saveLedgerIds(); notifyList(); }
      return items;
    }, function(){ return []; });
    return ledgerSearch;
  }

  /* ── 一元 RPC ── */
  async function rpc(method, args){
    var res;
    try {
      res = await fetch('/api/dsh/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: method, args: args || {} }) });
    } catch (e) { throw err('连不上账房服务：' + e.message, 'network'); }
    var data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) throw err((data && (data.gatewayError || data.error)) || ('DSH 网关 HTTP ' + res.status), 'gateway');
    if (data && data.gatewayError) throw err(data.gatewayError, 'gateway');
    var r = data && data.result;
    if (!r || typeof r !== 'object') throw err('DSH 返回了意外的响应', 'protocol');
    if (r.ok === false) throw err((r.error && r.error.message) || ('DSH 调用失败：' + method), r.error && r.error.code, r.error && r.error.details);
    if (r.ok !== true) throw err('DSH 返回了意外的响应', 'protocol');
    return r.value;
  }

  /* ── mux：一条 WebSocket 上的多条逻辑流 ── */
  function Mux(){
    this.ws = null; this.state = 'idle'; this.retry = 0; this.streams = new Map(); this.timer = null; this.stopped = false; this.handlers = new Set();
  }
  Mux.prototype.on = function(fn){ this.handlers.add(fn); return this; };
  Mux.prototype.emit = function(){ this.handlers.forEach(function(fn){ try { fn(); } catch (e) {} }); };
  Mux.prototype.connect = function(){
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.stopped = false; this._open();
  };
  // 被其他窗口取代（4001）/ 断开后主动接管：窗口重新获得焦点或用户点「接管」时调用，重连后 onopen 会重发所有流的 open。
  Mux.prototype.takeover = function(){ if (this.state === 'open' || this.state === 'connecting') return; clearTimeout(this.timer); this.retry = 0; this.stopped = false; this._open(); };
  // 强制重建 mux（拿到新 Peer/Cookie 与新 $events 流，用于手动重连或 Peer 漂移自愈）。
  Mux.prototype.reconnect = function(){
    clearTimeout(this.timer); this.retry = 0; this.stopped = false;
    if (this.ws) { var old = this.ws; this.ws = null; try { old.close(1000, 'reconnect'); } catch (e) {} }
    this._open();
  };
  Mux.prototype.disconnect = function(){ this.stopped = true; clearTimeout(this.timer); if (this.ws) { try { this.ws.close(1000, 'disposed'); } catch (e) {} } };
  Mux.prototype._open = function(){
    var self = this;
    this.state = 'connecting'; this.emit();
    var url = (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/api/dsh/mux';
    var ws;
    try { ws = this.ws = new WebSocket(url); } catch (e) { this._schedule(); return; }
    ws.onopen = function(){ if (self.ws !== ws) return; self.state = 'open'; self.retry = 0; self.streams.forEach(function(st){ self._sendOpen(st); }); self.emit(); };
    ws.onmessage = function(ev){ if (self.ws !== ws) return; var f; try { f = JSON.parse(ev.data); } catch (e) { return; } self._onFrame(f); };
    ws.onerror = function(){};
    ws.onclose = function(ev){
      if (self.ws !== ws) return;
      self.state = 'closed'; self.emit();
      var reason = ev.code === 4001 ? 'superseded' : (ev.code === 4002 ? 'failed' : 'closed');
      self.streams.forEach(function(st){ if (st.onClose) st.onClose(reason); });
      if (ev.code === 4001 || self.stopped) { self.state = reason; self.emit(); return; }
      self._schedule();
    };
  };
  Mux.prototype._schedule = function(){
    var delays = [500, 1000, 2000, 4000, 8000, 10000];
    var d = delays[Math.min(this.retry++, delays.length - 1)];
    this.state = 'reconnecting'; this.emit();
    var self = this; clearTimeout(this.timer);
    this.timer = setTimeout(function(){ self._open(); }, d);
  };
  Mux.prototype.open = function(endpoint, args, handlers){
    var st = Object.assign({ id: uuid(), endpoint: endpoint, args: args || {} }, handlers || {});
    this.streams.set(st.id, st);
    if (this.state === 'open') this._sendOpen(st);
    return st;
  };
  Mux.prototype._sendOpen = function(st){
    st.opened = true;
    this.ws.send(JSON.stringify({ type: 'open', streamId: st.id, endpoint: st.endpoint, payload: { args: st.args || {} } }));
  };
  Mux.prototype.close = function(st){
    if (!st || !this.streams.has(st.id)) return;
    this.streams.delete(st.id);
    if (st.opened && this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'cancel', streamId: st.id }));
    st.opened = false;
  };
  Mux.prototype._onFrame = function(f){
    var st = f.streamId ? this.streams.get(f.streamId) : null;
    if (f.type === 'item') { if (st && st.onItem) st.onItem(f.value); }
    else if (f.type === 'end') { this.streams.delete(f.streamId); if (st && st.onEnd) st.onEnd(); }
    else if (f.type === 'error') { this.streams.delete(f.streamId); if (st && st.onError) st.onError(f.error || {}); }
  };

  /* ── 会话列表：session/list 摘要 + $events 增量 + control 投影 ── */
  function row(summary, prev){
    var r = Object.assign({}, prev || {}, summary || {});
    var p = r.projections && r.projections.values;
    if (p && typeof p.title === 'string') r.title = p.title;
    if (p && 'agentPreset' in p) r.agentPreset = typeof p.agentPreset === 'string' ? p.agentPreset : null;
    if (p && typeof p.agentPresetSelectable === 'boolean') r.agentPresetSelectable = p.agentPresetSelectable;
    if (p && p.sessionListMetadata) { if (typeof p.sessionListMetadata.blank === 'boolean') r.blank = p.sessionListMetadata.blank; if (p.sessionListMetadata.lastPromptAt) r.updatedAt = Math.max(r.updatedAt || 0, p.sessionListMetadata.lastPromptAt); }
    return r;
  }
  function notifyList(){ S.listListeners.forEach(function(fn){ try { fn(); } catch (e) {} }); }
  function pruneArchived(){
    var changed = false;
    S.archivedIds.forEach(function(id){ if (S.sessions.delete(id)) changed = true; });
    if (changed) notifyList();
  }
  // workspace/follow：baseline 给出完整归档集合，之后只有归档/置顶等增量帧。归档会话仍会出现在
  // session/list 里（DSH 自己的侧栏也是靠这份集合把它们过滤掉的），所以这里是「删除生效」的关键。
  function onWorkspaceFrame(v){
    if (!v || typeof v !== 'object') return;
    var base = (v.type === 'baseline' || v.type === 'replace') ? v.value : null;
    if (base) {
      S.archivedIds = new Set(base.archivedSessionIds || []);
      S.pinnedIds = new Set(base.pinnedSessionIds || []);
      pruneArchived(); notifyList();
    } else if (v.type === 'archived') {
      S.archivedIds = new Set(v.archivedSessionIds || []);
      pruneArchived(); notifyList();
    } else if (v.type === 'pinned') {
      S.pinnedIds = new Set(v.pinnedSessionIds || []);
    }
  }
  async function refreshList(){
    var v = await rpc('session/list', { _request: {} });
    var items = (v && v.items) || [];
    var seen = new Set();
    items.forEach(function(s){
      if (S.archivedIds.has(s.sessionId)) return;
      seen.add(s.sessionId); S.sessions.set(s.sessionId, row(s, S.sessions.get(s.sessionId)));
    });
    S.archivedIds.forEach(function(id){ S.sessions.delete(id); });
    // 列表里没有的：可能是子代理会话或已归档，只在已有记录上标记 agentAvailable=false，不删（归档事件会删）
    S.sessions.forEach(function(r, id){ if (!seen.has(id) && r.origin) S.sessions.delete(id); });
    notifyList();
    return items;
  }
  function visibleSessions(){
    var out = [];
    var cwd = S.status && S.status.cwd;
    // 只列网关记录的工作目录下的会话：cwd 已知时要求逐字相等；连 cwd 都没有的会话（其他目录 / 拿不到摘要）一律不列；不显示子代理会话
    S.sessions.forEach(function(r){
      if (S.archivedIds.has(r.sessionId)) return;
      if (r.origin || r.parentSessionId || !r.cwd || (cwd && r.cwd !== cwd)) return;
      if (HAS_LS && !ledgerIds.has(r.sessionId)) return;   // P1-9：账房侧栏只显示账房会话
      out.push(r);
    });
    out.sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); });
    return out;
  }
  function patchSession(id, fn){ if (S.archivedIds.has(id)) return; var prev = S.sessions.get(id) || { sessionId: id }; S.sessions.set(id, fn(prev) || prev); notifyList(); }

  function onEventFrame(v){
    if (!v || typeof v !== 'object') return;
    if (v.type === 'ready') { S.clientId = v.clientId; return; }
    if (v.type === 'waterfall') { onWaterfall(v); return; }
    if (v.type === 'cancel') { if (S.pending.delete(v.eventId)) notifyPending(); return; }
    if (v.type !== 'emit') return;
    var a = v.args || [];
    switch (v.event) {
      case 'api-session/added': if (a[0] && !S.archivedIds.has(a[0].sessionId)) { S.sessions.set(a[0].sessionId, row(a[0], S.sessions.get(a[0].sessionId))); notifyList(); } break;
      case 'api-session/removed': if (S.sessions.delete(a[0])) notifyList(); break;
      case 'api-session/status': patchSession(a[0], function(r){ r.running = !!a[1]; r.agentAvailable = !!a[1]; }); break;
      case 'api-session/activity': patchSession(a[0], function(r){ r.updatedAt = Math.max(r.updatedAt || 0, a[1] || 0); }); break;
      case 'api-session/error': S.stateListeners.forEach(function(fn){ try { fn({ sessionId: a[0], message: a[1] }); } catch (e) {} }); break;
      case 'agent-preset/selected': break;
      default: break;
    }
  }
  function onControlFrame(f){
    if (!f) return;
    if (f.type === 'baseline' && f.value && f.value.projections) {
      Object.keys(f.value.projections).forEach(function(id){ if (S.archivedIds.has(id)) return; var b = f.value.projections[id]; S.sessions.set(id, row({ sessionId: id, projections: b }, S.sessions.get(id))); });
      notifyList();
    } else if (f.type === 'projection') {
      if (S.archivedIds.has(f.sessionId)) return;
      patchSession(f.sessionId, function(r){ var p = Object.assign({}, r.projections || {}); var values = Object.assign({}, p.values || {}); (f.changes || []).forEach(function(c){ values[c.key] = c.val; }); p.values = values; r.projections = p;
        if (f.changes) f.changes.forEach(function(c){
          if (c.key === 'title' && typeof c.val === 'string') r.title = c.val;
          if (c.key === 'agentPreset') r.agentPreset = typeof c.val === 'string' ? c.val : null;
          if (c.key === 'agentPresetSelectable' && typeof c.val === 'boolean') r.agentPresetSelectable = c.val;
          if (c.key === 'sessionListMetadata' && c.val) { if (typeof c.val.blank === 'boolean') r.blank = c.val.blank; if (c.val.lastPromptAt) r.updatedAt = Math.max(r.updatedAt || 0, c.val.lastPromptAt); }
        });
      });
    }
  }
  function notifyPending(){ S.pendingListeners.forEach(function(fn){ try { fn(); } catch (e) {} }); }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  // clientId 只在 $events 流活着时有效：断线/被取代后必须作废，等新 ready 帧
  function invalidateClientId(){ S.clientId = null; }
  async function waitReady(ms){
    var deadline = Date.now() + (ms || 8000);
    while (!S.clientId && Date.now() < deadline) { await sleep(200); }
    return !!S.clientId;
  }
  function onWaterfall(v){
    // 审批与提问都归发起它的 Agent（agentId = 会话 id）；其它 waterfall（计划审阅、CUA 授权）按审批处理
    S.pending.set(v.eventId, { eventId: v.eventId, sessionId: v.agentId, event: v.event, request: v.request || {}, at: Date.now() });
    notifyPending();
  }
  async function answer(eventId, outcome){
    if (!S.clientId && !(await waitReady())) throw err('对话连接未就绪，无法应答；请稍候再试', 'not-ready');
    try {
      await rpc('$events/result', { clientId: S.clientId, eventId: eventId, outcome: outcome });
    } catch (e2) {
      // clientId 随旧连接失效（断线重连 / 刷新页面 / 双开窗口被取代）或与网关 Peer 漂移：
      // 漂移时强制重建 mux 让事件流与网关共享同一新 Peer，等新 ready 后按新 clientId 重试一次。
      var msg = String((e2 && e2.message) || '');
      var peerDrift = msg.indexOf('belongs to another Peer') >= 0;
      var staleStream = msg.indexOf('no active event stream') >= 0;
      if (!staleStream && !peerDrift) throw e2;
      invalidateClientId();
      if (peerDrift && S.mux) S.mux.reconnect();
      if (!(await waitReady())) throw err('连接正在重连，暂时无法应答；重连后未回答的问题会自动重新出现', 'not-ready');
      if (!S.pending.has(eventId)) throw err('这条提问已随旧连接失效，请等它重新出现后再回答', 'stale-event');
      await rpc('$events/result', { clientId: S.clientId, eventId: eventId, outcome: outcome });
    }
    if (S.pending.delete(eventId)) notifyPending();
  }

  /* ── 连接 / 状态 ── */
  async function fetchStatus(){
    try { S.status = await (await fetch('/api/dsh/status')).json(); } catch (e) { S.status = { configured: false, connected: false }; }
    return S.status;
  }
  async function connect(url, cwd){
    var res = await fetch('/api/dsh/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url || '', cwd: cwd || '' }) });
    var data = await res.json().catch(function(){ return {}; });
    if (!res.ok || data.ok === false) throw err(data.error || ('连接 DSH 失败（HTTP ' + res.status + '）'), 'connect');
    S.status = await fetchStatus();
    await start();
    return S.status;
  }
  async function start(){
    if (!S.status.connected) return false;
    if (!S.mux) {
      var mux = S.mux = new Mux();
      mux.on(function(){
        // 连接不在 open 态（断开 / 重连中 / 被取代）→ 旧 clientId 一律作废
        if (mux.state !== 'open') invalidateClientId();
        S.stateListeners.forEach(function(fn){ try { fn({ mux: mux.state }); } catch (e) {} });
      });
      mux.open('$events', {}, { onItem: onEventFrame });
      mux.open('session/control', {}, { onItem: onControlFrame });
      mux.open('workspace/follow', {}, { onItem: onWorkspaceFrame });
    }
    S.mux.connect();
    try { await refreshList(); } catch (e) {}
    try { await backfillLedgerIds(); } catch (e) {}   // 旧账房会话回填（只做一次）
    return true;
  }
  async function init(){
    await fetchStatus();
    if (S.status.connected) await start();
    return S.status;
  }

  /* ── 会话动作 ── */
  async function createSession(agentPreset){
    var req = {};
    if (S.status && S.status.cwd) req.cwd = S.status.cwd;   // 新会话固定落在指定目录，避免落到 DSH 进程 cwd
    if (agentPreset) req.agentPreset = agentPreset;         // 模式（agent preset）只能在对话开始前定
    var v = await rpc('session/create', { request: req });
    var id = v && v.sessionId; if (!id) throw err('新建会话没有返回 sessionId', 'protocol');
    patchSession(id, function(r){ r.cwd = (S.status && S.status.cwd) || r.cwd; r.blank = true; r.agentPresetSelectable = true; if (v.agentPreset || agentPreset) r.agentPreset = v.agentPreset || agentPreset; });
    markLedger(id);   // P1-9：本应用创建的会话打账房标签
    await refreshList(); return id;
  }
  async function renameSession(id, title){ await rpc('session/rename', { request: { sessionId: id, title: title } }); patchSession(id, function(r){ r.title = title; }); }
  async function archiveSession(id){
    var v = await rpc('workspace/archiveSession', { request: { sessionId: id, stopActivity: true } });
    if (v && Array.isArray(v.archivedSessionIds)) S.archivedIds = new Set(v.archivedSessionIds);
    else S.archivedIds.add(id);
    S.sessions.delete(id); notifyList();
  }
  async function cancelSession(id){ await rpc('session/cancel', { request: { sessionId: id } }); }
  async function prompt(id, content, mode){ return rpc('session/prompt', { request: { requestId: uuid(), sessionId: id, mode: mode || 'queue', content: content, clientTimeZone: (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai') } }); }
  /* ── 模式（agent preset）目录与选择：标准 / 聊天 / PTC / 极简 / 创造…；DSH 只允许在首轮开始前选择 ── */
  const presetCache = { at: 0, list: null };
  async function agentPresets(force){
    if (!force && presetCache.list && Date.now() - presetCache.at < 60000) return presetCache.list;
    var v = await rpc('agentPresets/list', {});
    presetCache.list = (v && v.presets) || []; presetCache.at = Date.now(); return presetCache.list;
  }
  async function selectAgentPreset(sessionId, agentPreset){
    var got = await rpc('agentPresets/select', { agentId: sessionId, agentPreset: agentPreset });
    var id = (typeof got === 'string' && got) ? got : agentPreset;
    patchSession(sessionId, function(r){ r.agentPreset = id; var p = r.projections = r.projections || { values: {} }; p.values = p.values || {}; p.values.agentPreset = id; });
    return id;
  }
  /* ── 模型目录与切换：models/catalog → 分组/模型/推理强度；session/selectModel 按会话记录选择 ── */
  const modelCache = { at: 0, v: null };
  async function modelCatalog(force){
    if (!force && modelCache.v && Date.now() - modelCache.at < 60000) return modelCache.v;
    var v = await rpc('models/catalog', {}); modelCache.v = v; modelCache.at = Date.now(); return v;
  }
  async function selectModel(sessionId, provider, model, reasoningEffort){
    var req = { sessionId: sessionId, provider: provider, model: model };
    if (reasoningEffort) req.reasoningEffort = reasoningEffort;          // 省略 = 用适配器默认强度
    return rpc('session/selectModel', { request: req });
  }
  function modelSelectionOf(id){ var r = S.sessions.get(id); var p = r && r.projections && r.projections.values; var m = p && p.modelSelection; return (m && (m.next || m.lastUsed)) || null; }
  const skillCache = { at: 0, list: null };
  async function skills(id){ var now = Date.now(); if (skillCache.list && now - skillCache.at < 60000) return skillCache.list; var v = await rpc('skills/list', { request: { sessionId: id } }); skillCache.list = (v && v.skills) || []; skillCache.at = now; return skillCache.list; }
  async function continueSession(id){ return rpc('session/prompt', { request: { requestId: uuid(), sessionId: id, mode: 'queue', content: [] } }); }

  return {
    S: S, rpc: rpc, uuid: uuid,
    ledger: { ids: ledgerIds, has: isLedger, mark: markLedger, key: LEDGER_KEY, markText: LEDGER_MARK, backfill: backfillLedgerIds },
    get connected(){ return !!S.status.connected; },
    get muxState(){ return S.mux ? S.mux.state : 'idle'; },
    // 转录里的 session/title 事件：别的 DSH 进程（如 Desktop）改的标题不会推到本进程的投影，靠转录重放补上。
    setTitle: function(id, title){ var r = S.sessions.get(id); if (!id || !title || (r && r.title === title)) return; patchSession(id, function(r){ r.title = title; }); },
    init: init, connect: connect, start: start, fetchStatus: fetchStatus, refreshList: refreshList, visibleSessions: visibleSessions,
    onList: function(fn){ S.listListeners.add(fn); return function(){ S.listListeners.delete(fn); }; },
    onState: function(fn){ S.stateListeners.add(fn); return function(){ S.stateListeners.delete(fn); }; },
    onPending: function(fn){ S.pendingListeners.add(fn); return function(){ S.pendingListeners.delete(fn); }; },
    pendingFor: function(id){ var out = []; S.pending.forEach(function(p){ if (!p.sessionId || p.sessionId === id) out.push(p); }); return out; },
    answer: answer,
    createSession: createSession, renameSession: renameSession, archiveSession: archiveSession, cancelSession: cancelSession, prompt: prompt, skills: skills, continueSession: continueSession,
    modelCatalog: modelCatalog, selectModel: selectModel, modelSelectionOf: modelSelectionOf,
    agentPresets: agentPresets, selectAgentPreset: selectAgentPreset,
    openStream: function(endpoint, args, handlers){ if (!S.mux) throw err('DSH 事件流未连接', 'not-ready'); return S.mux.open(endpoint, args, handlers); },
    closeStream: function(st){ if (S.mux) S.mux.close(st); },
  };
})();

/* ───────────────────────── 转录模型：follow 帧 → 可渲染块 ───────────────────────── */
function DshTranscript(sessionId){
  this.sessionId = sessionId;
  this.events = new Map();       // seq → 持久事件
  this.tools = new Map();        // callId → 工具节点（引用 events 里的 tool/call）
  this.live = new Map();         // attemptId → 进行中的 assistant 流 {text, reasoning, toolCalls, turn, step, time0}
  this.hasMore = false; this.cursor = 0; this.loaded = false; this.header = null;
  this.usage = {};               // turn → tokens
  this.version = 0;
}
DshTranscript.prototype.touch = function(){ this.version++; };
DshTranscript.prototype.applySnapshot = function(snap){
  var self = this;
  this.header = snap.header || null; this.cursor = snap.cursor || 0; this.hasMore = !!snap.hasMore; this.loaded = true;
  (snap.records || []).forEach(function(r){ if (r && r.type === 'event') self.applyEvent(r.event); });
  if (snap.assistantStream && snap.assistantStream.activeAttempt) this.applyStream({ type: 'start', attemptId: snap.assistantStream.activeAttempt.attemptId, revision: snap.assistantStream.revision, startedAfterSeq: snap.assistantStream.activeAttempt.startedAfterSeq, turn: snap.assistantStream.activeAttempt.turn, step: snap.assistantStream.activeAttempt.step });
  if (snap.assistantStream && snap.assistantStream.activeAttempt) { var a = snap.assistantStream.activeAttempt; (a.stream || []).forEach(function(chunk, i){ self.applyChunk(a.attemptId, i, chunk); }); }
  // 快照重放会重放历史 turn：已在快照里 turn/end 的（或超时的）实时流是残影，直接收起，
  // 否则快照重放后 old live 气泡永远挂在「正在思考」（判例：Greeting 会话）。
  var endedTurns = new Set();
  this.events.forEach(function(ev){ if (ev.type === 'turn/end') endedTurns.add((ev.data || {}).turn); });
  Array.from(this.live.keys()).forEach(function(id){ var l = self.live.get(id); if (!l || endedTurns.has(l.turn) || Date.now() - l.time0 > 15 * 60 * 1000) self.live.delete(id); });
  this.touch();
};
DshTranscript.prototype.applyEvent = function(ev){
  if (!ev || typeof ev.seq !== 'number') return;
  if (this.events.has(ev.seq)) return;
  this.events.set(ev.seq, ev);
  if (ev.seq > this.cursor) this.cursor = ev.seq;
  var d = ev.data || {};
  if (ev.type === 'session/title' && typeof d.title === 'string' && this.sessionId) { try { Dsh.setTitle(this.sessionId, d.title); } catch (e) {} }
  if (ev.type === 'tool/call' && d.callId) this.tools.set(d.callId, { callId: d.callId, name: d.name, args: d.arguments, turn: d.turn, step: d.step, time: ev.time, result: null, isError: false, error: null, meta: null, resultTime: null });
  if (ev.type === 'tool/result' && d.message) { var t = this.tools.get(d.message.toolCallId); if (t) { t.result = this.contentText(d.message.content); t.isError = !!d.message.isError; t.error = d.error || null; t.meta = d.meta || null; t.resultTime = ev.time; } }
  if (ev.type === 'assistant/message' && d.usage) { var u = this.usage[d.turn] = this.usage[d.turn] || {}; u.inputTokens = (u.inputTokens || 0) + (d.usage.inputTokens || 0); u.outputTokens = (u.outputTokens || 0) + (d.usage.outputTokens || 0); u.totalTokens = (u.totalTokens || 0) + (d.usage.totalTokens || 0); var cr = 0, cw = 0; Object.keys(d.usage).forEach(function(k){ var v = Number(d.usage[k]); if (!isFinite(v) || !/cache|cached/i.test(k)) return; if (/creat|writ/i.test(k)) cw += v; else if (/read|hit|cached/i.test(k)) cr += v; }); u.cacheRead = (u.cacheRead || 0) + cr; u.cacheWrite = (u.cacheWrite || 0) + cw; }
  // 持久消息到达：同一 turn/step 的实时流到此落盘，收起实时气泡
  var self = this;
  this.live.forEach(function(l, id){ if (l.turn === d.turn && l.step === d.step && (ev.type === 'assistant/message' || ev.type === 'assistant/attempt' || ev.type === 'step/end')) self.live.delete(id); });
  // turn/end 是权威收尾：这一轮的实时流无论持久消息帧是否已到（帧可能丢），都收起。
  if (ev.type === 'turn/end') this.live.forEach(function(l, id){ if (l.turn === d.turn) self.live.delete(id); });
  this.touch();
};
DshTranscript.prototype.contentText = function(blocks){
  var out = [];
  (blocks || []).forEach(function(b){ if (b && b.type === 'text' && typeof b.text === 'string') out.push(b.text); });
  return out.join('\n');
};
DshTranscript.prototype.applyStream = function(f){
  if (!f) return;
  var self = this;
  if (f.type === 'start') { this.live.set(f.attemptId, { attemptId: f.attemptId, revision: f.revision, startedAfterSeq: f.startedAfterSeq, turn: f.turn, step: f.step, text: '', reasoning: '', toolCalls: [], time0: Date.now(), indexes: {} }); this.touch(); return; }
  if (f.type === 'chunk') { this.applyChunk(f.attemptId, f.index, f.chunk); return; }
  if (f.type === 'end') {
    var l = this.live.get(f.attemptId);
    if (f.outcome && f.outcome.kind === 'abandoned') { this.live.delete(f.attemptId); this.touch(); return; }
    // committed：持久事件随后（或已经）到达时由 applyEvent 收起；若已到达则立即收起
    if (l && (this.events.has(f.outcome.seq) || f.outcome.seq <= this.cursor)) this.live.delete(f.attemptId);
    else if (l) setTimeout(function(){ if (self.live.has(f.attemptId)) { self.live.delete(f.attemptId); self.touch(); } }, 5000);   // 持久帧迟到/丢失的兜底（重绘由 tick 的版本检查驱动）
    this.touch();
  }
};
DshTranscript.prototype.applyChunk = function(attemptId, index, chunk){
  var l = this.live.get(attemptId); if (!l) return;
  if (typeof index === 'number' && l.indexes[index]) return;   // 重连后的重复 chunk
  if (typeof index === 'number') l.indexes[index] = true;
  if (!chunk || typeof chunk !== 'object') return;
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') l.text += chunk.text;
  else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') l.reasoning += chunk.text;
  else if (chunk.type === 'tool-call-delta') { var tc = l.toolCalls.find(function(x){ return x.index === chunk.index; }); if (!tc) { tc = { index: chunk.index, id: chunk.id, name: chunk.name || '', args: '' }; l.toolCalls.push(tc); } if (chunk.name) tc.name = chunk.name; if (chunk.argumentsDelta) tc.args += chunk.argumentsDelta; }
  else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'tool-call') { var t = l.toolCalls.find(function(x){ return x.id === chunk.block.id; }); if (t) t.args = chunk.block.arguments; }
  this.touch();
};
/* 渲染用的有序块：按 seq 把持久事件与实时流排成 user / assistant / live / turn 块 */
DshTranscript.prototype.blocks = function(){
  var self = this, seqs = Array.from(this.events.keys()).sort(function(a, b){ return a - b; });
  var out = [], pendingTools = [], turn = null, curTurnTools = 0;
  var livePlaced = false;
  function flushTools(){ if (pendingTools.length) { out.push({ kind: 'tools', tools: pendingTools.slice(), key: 'tools-after-' + (out.length ? out[out.length - 1].seq : 0) }); pendingTools = []; } }
  function placeLive(){
    if (livePlaced) return;
    self.live.forEach(function(l){ out.push({ kind: 'live', live: l, tools: pendingTools.splice(0), key: 'live-' + l.attemptId, seq: self.cursor + 0.5 }); });
    livePlaced = true;
  }
  seqs.forEach(function(seq){
    var ev = self.events.get(seq), d = ev.data || {}, t;
    switch (ev.type) {
      case 'turn/start': turn = d.turn; curTurnTools = 0; out.push({ kind: 'turn-start', turn: turn, seq: seq, time: ev.time, key: 'ts' + seq }); break;
      case 'user/message':
        if (d.source && (d.source.kind === 'user' || d.source.kind === 'user-rpc' || d.source.kind === 'retry')) flushTools();
        else { var prev = out[out.length - 1]; if (prev && prev.kind === 'context') { prev.count = (prev.count || 1) + 1; prev.key = prev.key + '+' + seq; } else out.push({ kind: 'context', text: self.contentText(d.content), seq: seq, key: 'ctx' + seq }); break; }
        out.push({ kind: 'user', text: self.contentText(d.content), atts: (Array.isArray(d.content) ? d.content : []).filter(function(c){ return c && (c.type === 'image' || c.type === 'file') && c.attachment; }), seq: seq, time: ev.time, key: 'u' + seq, retry: !!(d.source && d.source.kind === 'retry') });
        break;
      case 'assistant/message':
        if (d.message && d.message.interrupted) { /* 标记 */ }
        out.push({ kind: 'assistant', text: self.contentText(d.message && d.message.content), reasoning: self.reasoningText(d.message && d.message.content), toolCalls: self.toolCallBlocks(d.message && d.message.content), interrupted: !!(d.message && d.message.interrupted), turn: d.turn, step: d.step, seq: seq, time: ev.time, tools: pendingTools.splice(0), key: 'a' + seq });
        break;
      case 'assistant/attempt':
        if ((d.stream || []).length) out.push({ kind: 'attempt', seq: seq, key: 'att' + seq });
        break;
      case 'tool/call': { t = self.tools.get(d.callId); if (t) { pendingTools.push(t); curTurnTools++; } break; }
      case 'tool/result': break;
      case 'llm/retry': out.push({ kind: 'retry', text: (d.failure && d.failure.message) || '', retry: d.retry, maxRetries: d.maxRetries, seq: seq, key: 'r' + seq }); break;
      case 'command/run': out.push({ kind: 'command', name: d.name, args: d.args, seq: seq, key: 'cmd' + seq }); break;
      case 'compaction/summary': flushTools(); out.push({ kind: 'compaction', seq: seq, key: 'c' + seq }); break;
      case 'turn/end':
        placeLive(); flushTools();
        out.push({ kind: 'turn-end', turn: d.turn, reason: d.reason || { kind: 'completed' }, usage: self.usage[d.turn] || null, tools: curTurnTools, seq: seq, time: ev.time, key: 'te' + seq, open: !!(self.live.size && Array.from(self.live.values()).some(function(l){ return l.turn === d.turn; })) });
        break;
      case 'session/title': break;
      default: break;
    }
  });
  // 仍在进行中的轮次：实时气泡放最后
  var last = out.length ? out[out.length - 1] : null;
  if (this.live.size && (!last || last.kind !== 'turn-end' || last.open)) { placeLive(); flushTools(); }
  else if (pendingTools.length) { flushTools(); }
  out.forEach(function(b){ if (b.kind === 'assistant' && !b.text && !b.reasoning && b.tools && !b.tools.length && !b.toolCalls.length) b.hidden = true; });
  return out;
};
DshTranscript.prototype.reasoningText = function(blocks){ var s = ''; (blocks || []).forEach(function(b){ if (b && b.type === 'reasoning' && typeof b.text === 'string') s += b.text; }); return s; };
DshTranscript.prototype.toolCallBlocks = function(blocks){ var out = []; (blocks || []).forEach(function(b){ if (b && b.type === 'tool-call') out.push({ id: b.id, name: b.name, arguments: b.arguments }); }); return out; };

/* ───────────────────────── 对话页（DSH 会话） ───────────────────────── */
const DshChat = (function(){
  const V = { root: null, sessionId: null, tr: null, stream: null, stick: true, timer: null, rendering: false, offs: [], mounted: false, attachments: [], lastHtml: new Map(), pendingPreset: null, ctxSent: false, pendingCtx: null };
  const PRESET_NAMES = { standard: '标准模式', chat: '聊天模式', ptc: 'PTC 模式', minimal: '极简模式', cordis: '创造模式' };
  const PR = { list: null };

  /* ── 上下文前缀（P0-8 / P2b）：把页面、账套期间、数据截至日、聚焦对象与回答规则写进 prompt ── */
  const CTX_MARK = '[账房上下文]';
  const Q_MARK = '【用户的问题】';
  const VIEW_NAMES = { today: '今天', inbox: '资料收集', ledger: '账本', bank: '资料收集', reports: '报表', tax: '税务', assets: '资产', payroll: '资料收集', close: '月结', chat: '对话', settings: '设置' };
  function cnPeriod(p){ var m = /^(\d{4})-(\d{1,2})$/.exec(String(p || '')); return m ? (m[1] + ' 年 ' + Number(m[2]) + ' 月') : String(p || ''); }
  function viewName(v){ return VIEW_NAMES[v] || (v ? String(v) : '未知页面'); }
  function focusText(f){
    if (f == null || f === '') return '';
    if (typeof f === 'string' || typeof f === 'number') return String(f);
    if (Array.isArray(f)) return f.map(focusText).filter(Boolean).join('；');
    if (typeof f === 'object') {
      var bits = [];
      var label = f.label || f.title || f.name || f.text || f.question || '';
      if (label) bits.push(String(label));
      else if (f.kind) bits.push(String(f.kind));
      if (f.value !== undefined && f.value !== null && f.value !== '' && String(f.value) !== String(label)) bits.push(String(f.value));
      if (bits.length) return bits.join(' · ');
      try { return JSON.stringify(f); } catch (e) { return String(f); }
    }
    return String(f);
  }
  function normalizeCtx(ctx){
    var c = (ctx && typeof ctx === 'object') ? ctx : {};
    var s = (typeof S !== 'undefined' && S) ? S : {};
    var dt = (c.data_through !== undefined) ? c.data_through : (s.dashboard ? s.dashboard.data_through : null);
    if (dt === undefined) dt = null;
    return { view: c.view || s.view || 'chat', period: c.period || s.period || '', focus: (c.focus === undefined ? null : c.focus), data_through: dt };
  }
  function currentCtx(){
    var s = (typeof S !== 'undefined' && S) ? S : {};
    var co = (s.boot && s.boot.company) ? s.boot.company : null;
    return normalizeCtx({
      view: s.view,
      period: s.period,
      data_through: (s.dashboard ? s.dashboard.data_through : undefined),
      company_id: s.companyId || (co && co.id) || '',
      company_name: (co && co.name) || '',
      company_tax_no: (co && co.tax_no) || ''
    });
  }
  function buildContextPrefix(ctx){
    var c = normalizeCtx(ctx);
    var pl = cnPeriod(c.period);
    var dt = c.data_through ? String(c.data_through) : '未提供（以账房工具返回的 data_through 为准）';
    var focus = focusText(c.focus);
    var s = (typeof S !== 'undefined' && S) ? S : {};
    var co = (s.boot && s.boot.company) ? s.boot.company : {};
    var cid = c.company_id || s.companyId || co.id || '';
    var cname = c.company_name || co.name || '';
    var ctax = c.company_tax_no || co.tax_no || '';
    var lines = [
      CTX_MARK,
      '以下是账房对话的上下文与回答规则，请严格遵守：',
      (cid || cname ? ('当前公司：' + (cname || cid) + (cid ? '（company_id: ' + cid + '）' : '') + (ctax ? ' · 税号 ' + ctax : '')) : ''),
      '当前页面：' + viewName(c.view),
      '当前账套：' + (pl ? pl + '（' + c.period + '）' : '未指定'),
      '数据截至：' + dt + (c.data_through ? '（最新已过账凭证日）' : '')
    ].filter(Boolean);
    if (focus) lines.push('聚焦对象 / 数字：' + focus);
    lines.push('');
    lines.push('回答规则（必须遵守）：');
    lines.push('1. 数字只能来自账房工具 API 的返回，不得自行估算、加总或编造。税额合计以 tax_due_cents 为准，并与 components 各分项之和核对；两者对不上就回答「数据不一致」并停止下结论。');
    lines.push('2. 有销售额（普票 / 未开票）时，即使增值税免征，也必须如实申报销售额，不得说「零申报」；零申报只适用于没有应税销售额。');
    lines.push('3. 回答结构固定：一句话结论 → 依据（API 数字 + 凭证号 / 政策文号）→ 下一步（可点）→ 免责声明（估算 ≠ 申报表）。');
    lines.push('4. 回答开头先回显「按 ' + (pl ? pl + '账套' : '当前账套') + '」。');
    lines.push('5. 只读问答不写账；要办理就生成任务 / 申报包，由用户在页面上确认。');
    lines.push('6. 查逾期义务时必须调用账房义务 API 的逾期数据（不随账期过滤），不要只看当前账期视图。');
    if (cid) lines.push('7. 多公司防串账：调用任何账房工具时必须显式传入 company_id="' + cid + '"，严禁读取或写入其他公司数据。');
    lines.push('');
    lines.push(Q_MARK);
    return lines.join('\n') + '\n';
  }
  function buildPeriodReminder(ctx){
    var c = normalizeCtx(ctx);
    var pl = cnPeriod(c.period);
    var bits = ['当前账套：' + (pl || '未指定') + (c.period ? '（' + c.period + '）' : ''), '当前页面：' + viewName(c.view)];
    if (c.data_through) bits.push('数据截至：' + c.data_through);
    return '[' + bits.join(' · ') + ']\n' +
      '回答仍须遵守账房规则：数字只来自账房工具 API，不得自行加总；合计以 tax_due_cents 与 components 为准，对不上就说「数据不一致」并停止下结论；有销售额（普票 / 未开票）时即使免征增值税也不得说「零申报」。\n' +
      Q_MARK + '\n';
  }
  function stripPromptContext(text){
    var s = String(text == null ? '' : text);
    var i = s.lastIndexOf(Q_MARK);
    if (i < 0) return s;
    var head = s.slice(0, i);
    if (head.indexOf(CTX_MARK) === 0 || head.indexOf('[当前账套：') === 0) return s.slice(i + Q_MARK.length).replace(/^\n+/, '');
    return s;
  }
  function sessionHasUser(){
    if (V.ctxSent) return true;
    if (!V.tr) return false;
    var found = false;
    V.tr.events.forEach(function(ev){
      if (found || !ev || ev.type !== 'user/message') return;
      var src = (ev.data && ev.data.source && ev.data.source.kind) || '';
      if (src === 'user' || src === 'user-rpc' || src === 'retry') found = true;
    });
    return found;
  }

  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function md(s){ try { return renderMarkdown(s); } catch (e) { return esc(s); } }
  function pad(n){ return String(n).padStart(2, '0'); }
  function localIso(ms){ if (!ms) return ''; var t = new Date(ms); return t.getFullYear() + '-' + pad(t.getMonth()+1) + '-' + pad(t.getDate()) + 'T' + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds()); }
  function fmtMs(ms){ if (ms == null) return ''; if (ms < 1000) return ms + ' ms'; if (ms < 60000) return (ms/1000).toFixed(1) + ' 秒'; return Math.floor(ms/60000) + ' 分 ' + Math.round(ms%60000/1000) + ' 秒'; }
  function fmtTokens(u){ if (!u) return ''; var i = u.inputTokens || 0, o = u.outputTokens || 0, n = u.totalTokens || (i + o); if (!n) return ''; var f = function(x){ return x.toLocaleString('en-US'); }; var t = '输入 ' + f(i) + ' · 输出 ' + f(o) + ' · 总 ' + f(n); var cr = u.cacheRead || 0; if (cr > 0) { var den = cr > i ? i + cr + (u.cacheWrite || 0) : i; if (den > 0) t += ' · 缓存命中 ' + Math.min(100, cr / den * 100).toFixed(1) + '%'; } return t; }
  function sessionRow(id){ return Dsh.S.sessions.get(id) || null; }
  function title(id){ var r = sessionRow(id); return (r && r.title) || '新对话'; }
  function running(id){ var r = sessionRow(id); return !!(r && r.running); }

  /* ── HTML 片段 ── */
  function toolStepHtml(t){
    var args = ''; try { var o = JSON.parse(t.args || '{}'); args = JSON.stringify(o, null, 2); } catch (e) { args = t.args || ''; }
    var res = t.result == null ? '' : String(t.result).slice(0, 2600);
    var label = toolLabel(t.name, args);
    var purpose = label || t.name || '工具调用';
    var showName = !!(label && label !== t.name);
    var ms = t.resultTime && t.time ? fmtMs(t.resultTime - t.time) : (t.result != null ? '' : '进行中');
    return '<details class="step' + (t.isError ? ' fail' : '') + (t.result == null ? ' running' : '') + '" data-call="' + esc(t.callId) + '">' +
      '<summary class="step-head" title="点击展开参数与结果">' +
        '<span class="step-ico">' + (t.result == null ? '…' : (t.isError ? '!' : '✓')) + '</span>' +
        '<span class="step-purpose">' + esc(purpose) + '</span>' +
        (showName ? '<span class="step-name">' + esc(t.name) + '</span>' : '') +
        (ms ? '<span class="step-ms">' + esc(ms) + '</span>' : '') +
        '<span class="step-chev" aria-hidden="true">▸</span>' +
      '</summary>' +
      '<div class="step-body"><pre>' + esc(args) + (res ? '\n\n' + esc(res) : '') + (t.error ? '\n\n' + esc(JSON.stringify(t.error)) : '') + '</pre></div></details>';
  }
  function toolLabel(name, args){
    try { var o = JSON.parse(args || '{}');
      if (name === 'bash' && o.command) return String(o.command).replace(/\s+/g, ' ').slice(0, 90);
      if (name === 'read' || name === 'write' || name === 'edit') return String(o.file_path || '').split('/').slice(-2).join('/');
      if (o.description) return String(o.description).slice(0, 90);
      if (o.query) return '搜索：' + String(o.query).slice(0, 70);
      if (o.pattern) return '查找：' + String(o.pattern).slice(0, 70);
      if (o.file_path) return String(o.file_path).split('/').slice(-2).join('/');
    } catch (e) {}
    return '';
  }
  function worklogHtml(tools, open, flat){
    if (!tools || !tools.length) return '';
    var totalMs = tools.reduce(function(s, t){ return s + (t.time && t.resultTime ? t.resultTime - t.time : 0); }, 0);
    var fails = tools.filter(function(t){ return t.isError; }).length;
    return '<div class="worklog' + (flat ? ' live-flat' : '') + '"><details' + (open ? ' open' : '') + '><summary><span class="wl-chev">' + ICONS.chevron + '</span><span class="wl-label">工作记录</span><span class="wl-meta">' + tools.length + ' 步 · ' + esc(fmtMs(totalMs) || '进行中') + (fails ? ' · ' + fails + ' 步失败' : '') + '</span></summary><div class="worklog-steps">' + tools.map(toolStepHtml).join('') + '</div></details></div>';
  }
  /* ── 用户消息里的附件：图片经 session/attachment 取 base64 惰性显示，其他文件显示文件名与大小 ── */
  const ATT = { cache: new Map(), loading: new Set() };
  function fmtBytes(n){ n = Number(n) || 0; return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B'; }
  function attsHtml(atts){
    if (!atts || !atts.length) return '';
    return '<div class="msg-atts">' + atts.map(function(c){
      var a = c.attachment || {};
      if (c.type === 'file') return '<button type="button" class="msg-file" data-aid="' + esc(a.attachmentId || '') + '" data-name="' + esc(a.name || '') + '" title="打开 ' + esc(a.name || '') + '"><span class="msg-file-ic">📎</span><span class="msg-file-name">' + esc(a.name || '文件') + '</span><span class="msg-file-size">' + esc(fmtBytes(a.bytes)) + '</span></button>';
      var url = ATT.cache.get(a.attachmentId);
      if (!url) loadAtt(a);
      return '<img class="msg-img" alt="' + esc(a.name || '图片') + '" data-aid="' + esc(a.attachmentId) + '"' + (url ? ' src="' + url + '"' : '') + '>';
    }).join('') + '</div>';
  }
  document.addEventListener('click', function(e){
    var im = e.target && e.target.closest && e.target.closest('img.msg-img'); if (!im || !im.src) return;
    var ov = document.createElement('div'); ov.className = 'img-lightbox';
    ov.innerHTML = '<img alt="" src="' + im.src.replace(/"/g, '&quot;') + '">';
    function close(){ ov.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(k){ if (k.key === 'Escape') close(); }
    ov.addEventListener('click', close); document.addEventListener('keydown', onKey);
    document.body.appendChild(ov);
  });
  /* 文件点击：绝不做页面跳转（Electron 里跳到文件地址会顶掉整个 App 页面且回不来）。
     图片/PDF/文本在页内弹层预览（有 × 按钮、Esc、点背板关闭）；其他格式走 blob 下载。 */
  function fileKind(name){
    var ext = (/\.([^.]+)$/.exec(name || '') || [,''])[1].toLowerCase();
    if (/^(png|jpe?g|gif|webp)$/.test(ext)) return 'image';
    if (ext === 'pdf') return 'pdf';
    if (/^(txt|md|log|csv|json|xml|ya?ml|tsv)$/.test(ext)) return 'text';
    return 'download';
  }
  function openModal(title, bodyEl, onClose){
    var ov = document.createElement('div'); ov.className = 'file-modal';
    var box = document.createElement('div'); box.className = 'file-modal-box';
    var head = document.createElement('div'); head.className = 'file-modal-head';
    var t = document.createElement('span'); t.className = 'file-modal-title'; t.textContent = title;
    var x = document.createElement('button'); x.type = 'button'; x.className = 'file-modal-close'; x.textContent = '×'; x.setAttribute('aria-label', '关闭');
    head.appendChild(t); head.appendChild(x); box.appendChild(head); box.appendChild(bodyEl); ov.appendChild(box);
    function close(){ ov.remove(); document.removeEventListener('keydown', onKey, true); if (onClose) onClose(); }
    function onKey(k){ if (k.key === 'Escape') { k.stopPropagation(); close(); } }
    x.addEventListener('click', close);
    ov.addEventListener('click', function(ev){ if (ev.target === ov) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(ov);
    return close;
  }
  function saveBlob(blob, name){
    var u = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = u; a.download = name || 'file'; a.style.display = 'none'; document.body.appendChild(a); a.click();
    setTimeout(function(){ a.remove(); URL.revokeObjectURL(u); }, 4000);
  }
  async function openFileAtt(id, name, path){
    var url = path ? '/api/dsh/file?path=' + encodeURIComponent(path) : '/api/dsh/file?id=' + encodeURIComponent(id) + '&name=' + encodeURIComponent(name);
    var res;
    try { res = await fetch(url); } catch (e) { toast('打开失败：' + e.message, 'err'); return; }
    if (!res.ok) { toast(res.status === 404 ? '找不到该文件（可能已被清理）' : '打开失败：HTTP ' + res.status, 'err'); return; }
    var kind = fileKind(name);
    if (kind === 'download') { var ct = (res.headers.get('content-type') || '').toLowerCase(); if (/^image\//.test(ct)) kind = 'image'; else if (ct.indexOf('application/pdf') === 0) kind = 'pdf'; }
    try {
      if (kind === 'text') {
        var txt = await res.text(); var pre = document.createElement('pre'); pre.className = 'file-modal-text';
        pre.textContent = txt.length > 400000 ? txt.slice(0, 400000) + '\n…（内容过长，已截断；完整文件请用下载）' : txt;
        openModal(name, pre);
      } else if (kind === 'pdf') {
        var blob = await res.blob(); var bu = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
        var fr = document.createElement('iframe'); fr.className = 'file-modal-frame'; fr.src = bu;
        openModal(name, fr, function(){ URL.revokeObjectURL(bu); });
      } else if (kind === 'image') {
        var ib = await res.blob(); var iu = URL.createObjectURL(ib);
        var im = document.createElement('img'); im.className = 'file-modal-img'; im.src = iu;
        openModal(name, im, function(){ URL.revokeObjectURL(iu); });
      } else { saveBlob(await res.blob(), name); toast('已开始下载：' + name); }
    } catch (e) { toast('打开失败：' + e.message, 'err'); }
  }
  document.addEventListener('click', function(e){
    var lb = e.target && e.target.closest && e.target.closest('button.md-local[data-path]');
    if (lb) { e.preventDefault(); var pp = lb.getAttribute('data-path'); openFileAtt(null, pp.split('/').pop() || 'file', pp); return; }
    var b = e.target && e.target.closest && e.target.closest('button.msg-file[data-aid]'); if (!b) return;
    e.preventDefault(); openFileAtt(b.getAttribute('data-aid'), b.getAttribute('data-name') || 'file');
  });
  async function loadAtt(ref){
    var id = ref && ref.attachmentId; if (!id || ATT.loading.has(id) || !V.sessionId) return;
    ATT.loading.add(id);
    try {
      var v = await Dsh.rpc('session/attachment', { request: { sessionId: V.sessionId, attachment: ref } });
      var url = 'data:' + ((v.attachment && v.attachment.mediaType) || ref.mediaType || 'image/png') + ';base64,' + v.data;
      ATT.cache.set(id, url);
      document.querySelectorAll('img.msg-img').forEach(function(im){ if (im.getAttribute('data-aid') === id) im.src = url; });
    } catch (e) { ATT.loading.delete(id); }
  }
  function blockHtml(b){
    switch (b.kind) {
      case 'user': return '<div class="msg user"><div class="msg-col">' + attsHtml(b.atts) + ((b.text || !(b.atts && b.atts.length)) ? '<div class="bubble">' + esc(stripPromptContext(b.text) || '（继续）') + '</div>' : '') + (b.retry ? '<div class="msg-foot"><span class="msg-tag">继续上一轮</span></div>' : '') + '</div></div>';
      case 'context': return b.text ? '<details class="adv-details ctx-adv"><summary>高级 · 上下文详情</summary><div class="ctx-note" title="' + esc(b.text.slice(0, 400)) + '">上下文条数：' + (b.count || 1) + '（规则 / 技能目录 / 环境信息）</div></details>' : '';
      case 'assistant':
        if (b.hidden) return '';
        var h = '<div class="msg assistant' + (b.interrupted ? ' interrupted' : '') + '"><div class="avatar-s">账</div><div class="msg-col">';
        h += worklogHtml(b.tools);
        if (b.reasoning) h += '<details class="reasoning"><summary>思考过程</summary><div class="reasoning-body">' + esc(b.reasoning) + '</div></details>';
        if (b.text) h += '<div class="bubble md">' + md(b.text) + '</div>';
        else if (b.toolCalls && b.toolCalls.length) h += '<div class="toolnote">调用 ' + esc(b.toolCalls.map(function(t){ return t.name; }).join('、')) + '</div>';
        h += '<div class="msg-foot"><button type="button" class="msg-act" data-act="dsh-copy" title="复制">复制</button></div></div></div>';
        return h;
      case 'live': {
        var l = b.live;
        h = '<div class="msg assistant live" data-attempt="' + esc(l.attemptId) + '"><div class="avatar-s">账</div><div class="msg-col">';
        h += worklogHtml(b.tools, true, true);
        h += '<div class="live-body">';
        if (l.reasoning) h += '<details class="reasoning"' + (l.text ? '' : ' open') + '><summary>思考中…</summary><div class="reasoning-body">' + esc(l.reasoning.slice(-2000)) + '</div></details>';
        if (l.text) h += '<div class="bubble md">' + md(l.text) + '</div>';
        else if (!l.reasoning) h += '<div class="thinking-row"><span class="thinking-dots"><i></i><i></i><i></i></span><span class="thinking">正在思考</span><span class="tiny" data-wait>已等待 0 秒</span></div><div class="skeleton"><i style="width:100%"></i><i style="width:88%"></i><i style="width:64%"></i></div>';
        if (l.toolCalls.length) h += '<div class="toolnote">正在调用 ' + esc(l.toolCalls.map(function(t){ return t.name; }).join('、')) + '</div>';
        h += '</div><div class="msg-actions"><button type="button" class="msg-act stop-act" data-act="dsh-stop">' + ICONS.stop + '停止</button></div></div></div>';
        return h;
      }
      case 'tools': return '<div class="msg assistant tools-only"><div class="avatar-s"></div><div class="msg-col">' + worklogHtml(b.tools) + '</div></div>';
      case 'retry': return '<div class="turn-note warn">' + ICONS.warn + '<span>模型调用失败，正在重试（第 ' + b.retry + '/' + b.maxRetries + ' 次）' + (b.text ? '：' + esc(b.text) : '') + '</span></div>';
      case 'compaction': return '<div class="turn-note">上下文已压缩（更早的消息仍在，模型只看摘要）</div>';
      case 'command': return '<div class="turn-note mono">/' + esc(b.name) + (b.args ? ' ' + esc(typeof b.args === 'string' ? b.args : JSON.stringify(b.args)) : '') + '</div>';
      case 'turn-end': {
        var r = b.reason || {}, k = r.kind;
        var meta = [];
        if (k === 'completed') { meta.push('<span class="msg-tag ok">已完成</span>'); }
        else if (k === 'aborted') meta.push('<span class="msg-tag stop">已停止</span>');
        else if (k === 'error') meta.push('<span class="msg-tag err">出错</span>');
        else if (k === 'max-tokens') meta.push('<span class="msg-tag">达到最大长度</span>');
        else if (k === 'interrupted') meta.push('<span class="msg-tag stop">已中断</span>');
        else if (k === 'blocked') meta.push('<span class="msg-tag">已阻断</span>');
        var tk = fmtTokens(b.usage);
        h = '<div class="turn-tail">' + meta.join('') + (tk ? '<details class="adv-details turn-adv"><summary>高级 · 用量</summary><span class="adv-usage">' + esc(tk) + '</span></details>' : '') + '</div>';
        if (k === 'error' && r.error && r.error.message) h += '<div class="msg assistant error"><div class="avatar-s">账</div><div class="msg-col"><div class="bubble"><div class="msg-warn">' + ICONS.warn + '<span>这一轮出错了：' + esc(r.error.message) + (r.error.code ? '（' + esc(r.error.code) + '）' : '') + '</span></div><div class="msg-actions"><button type="button" class="msg-act" data-act="dsh-continue">重试</button></div></div></div></div>';
        return h;
      }
      default: return '';
    }
  }
  /* ── 模型 / 推理强度选择（对齐 DSH：按会话生效，目录来自 models/catalog） ── */
  var MC = { catalog: null, loading: null };
  async function catalog(){
    if (MC.catalog) return MC.catalog;
    if (!MC.loading) MC.loading = Dsh.modelCatalog().then(function(v){ MC.catalog = v; MC.loading = null; return v; }, function(e){ MC.loading = null; throw e; });
    return MC.loading;
  }
  function currentModel(){
    var id = V.sessionId, sel = id ? Dsh.modelSelectionOf(id) : null;
    if (sel) return sel;
    if (V.pendingSel) return V.pendingSel;   // 还没有会话：先记着用户的选择，建会话时再落
    return (MC.catalog && MC.catalog.default) || null;
  }
  function catalogModel(sel){
    if (!sel || !MC.catalog) return null;
    for (var i = 0; i < (MC.catalog.groups || []).length; i++) { var g = MC.catalog.groups[i]; if (g.id !== sel.provider) continue; for (var j = 0; j < g.models.length; j++) if (g.models[j].id === sel.model) return g.models[j]; }
    return null;
  }
  function modelLabel(sel){
    if (!sel) return '模型';
    var m = catalogModel(sel);
    var name = m ? m.name : String(sel.model).split('/').pop();
    var effort = sel.reasoningEffort ? effortName(sel) : '';
    return name + (effort ? ' · ' + effort : '');
  }
  function effortName(sel){
    var m = catalogModel(sel); var es = (m && m.reasoning && m.reasoning.efforts) || [];
    var e = es.find(function(x){ return x.id === sel.reasoningEffort; }); return e ? e.name : sel.reasoningEffort;
  }
  function modelBtnHtml(){
    return '<button type="button" class="model-btn" id="dsh-model-btn" data-act="dsh-model" title="切换模型与推理强度（对本会话生效）">' + esc(modelLabel(currentModel())) + ICONS.chevron + '</button>';
  }
  function refreshModelBtn(){
    var b = document.getElementById('dsh-model-btn'); if (b) { b.innerHTML = esc(modelLabel(currentModel())) + ICONS.chevron; b.classList.toggle('loading', !!MC.loading); }
  }
  function modelPopHtml(){
    var cur = currentModel();
    var h = '';
    var m = catalogModel(cur);
    var efforts = (m && m.reasoning && m.reasoning.efforts) || [];
    if (cur && efforts.length) {
      h += '<div class="pop-title">推理强度 · ' + esc(m.name) + '</div><div class="effort-row">' +
        '<button type="button" class="effort' + (!cur.reasoningEffort ? ' active' : '') + '" data-act="dsh-effort" data-effort="" title="由模型适配器决定">' + (m.reasoning.defaultEffort ? '默认（' + esc(effortName({ provider: cur.provider, model: cur.model, reasoningEffort: m.reasoning.defaultEffort })) + '）' : '默认') + '</button>' +
        efforts.map(function(e){ return '<button type="button" class="effort' + (cur.reasoningEffort === e.id ? ' active' : '') + '" data-act="dsh-effort" data-effort="' + esc(e.id) + '" title="' + esc(e.description || '') + '">' + esc(e.name) + '</button>'; }).join('') + '</div>';
    }
    if (!MC.catalog) return h + '<div class="pop-empty">正在读取模型目录…</div>';
    (MC.catalog.groups || []).forEach(function(g){
      h += '<div class="pop-title">' + esc(g.name) + '</div>';
      g.models.forEach(function(mm){
        var sel = cur && cur.provider === g.id && cur.model === mm.id;
        h += '<button type="button" class="pop-item model-item' + (sel ? ' selected' : '') + '" data-act="dsh-model-pick" data-provider="' + esc(g.id) + '" data-model="' + esc(mm.id) + '" role="menuitem"><span class="grow"><span class="mm-name">' + esc(mm.name) + '</span>' + (mm.description ? '<small class="mm-desc">' + esc(mm.description.slice(0, 90)) + '</small>' : '') + '</span>' + (mm.reasoning && mm.reasoning.efforts.length ? '<span class="mm-efforts">' + esc(mm.reasoning.efforts.map(function(e){ return e.name; }).join(' / ')) + '</span>' : '') + (sel ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>';
      });
    });
    (MC.catalog.failures || []).forEach(function(f){ h += '<div class="pop-title fail">' + esc(f.name) + '：目录不可用</div>'; });
    return h;
  }
  async function openModelMenu(anchor){
    if (!Dsh.connected) return;
    // 每次打开都重新拉取，保证与 DSH Desktop 的 Provider 列表一致（先用旧数据秒开，再静默刷新）
    try { if (!MC.catalog) await catalog(); } catch (e) { toast(e.message, 'err'); return; }
    Dsh.modelCatalog(true).then(function(v){ MC.catalog = v; if (document.querySelector('.model-pop')) popOpen(anchor, modelPopHtml(), 'model-pop', true); refreshModelBtn(); }, function(){});
    refreshModelBtn(); updateHead();
    popOpen(anchor, modelPopHtml(), 'model-pop');
  }
  function applySelection(sel){ patchLocal(V.sessionId, function(r){ var p = r.projections = r.projections || { values: {} }; p.values = p.values || {}; p.values.modelSelection = { lastUsed: sel, next: sel }; }); refreshModelBtn(); updateHead(); }
  async function pickModel(provider, model){
    if (!V.sessionId) { V.pendingSel = { provider: provider, model: model }; refreshModelBtn(); updateHead(); toast('已选择，发送首条消息时生效'); popOpen(document.getElementById('dsh-model-btn'), modelPopHtml(), 'model-pop', true); return; }
    try { await Dsh.selectModel(V.sessionId, provider, model); applySelection({ provider: provider, model: model }); toast('已切换到 ' + modelLabel({ provider: provider, model: model })); }
    catch (e) { toast(e.message, 'err'); }
    popOpen(document.getElementById('dsh-model-btn'), modelPopHtml(), 'model-pop', true);   // 继续开着：接着选推理强度
  }
  async function pickEffort(effort){
    var cur = currentModel(); if (!cur) return;
    if (!V.sessionId) { V.pendingSel = { provider: cur.provider, model: cur.model, reasoningEffort: effort || undefined }; refreshModelBtn(); updateHead(); toast('已选择，发送首条消息时生效'); popOpen(document.getElementById('dsh-model-btn'), modelPopHtml(), 'model-pop', true); return; }
    try { await Dsh.selectModel(V.sessionId, cur.provider, cur.model, effort); applySelection({ provider: cur.provider, model: cur.model, reasoningEffort: effort || undefined }); }
    catch (e) { toast(e.message, 'err'); }
    popOpen(document.getElementById('dsh-model-btn'), modelPopHtml(), 'model-pop', true);
  }
  function patchLocal(id, fn){ var r = Dsh.S.sessions.get(id); if (!r) return; fn(r); }

  /* ── 模式（DSH agent preset）：标准 / 聊天 / PTC / 极简 / 创造…；不是 /plan 计划模式，绝不发 /plan 命令 ──
     模式只在对话开始前可选：新建空白会话可以用 agentPresets/select 切换，一旦发过消息
     （DSH 的 agentPresetSelectable=false / sessionListMetadata.blank=false）就锁定，只读展示。── */
  function presetLabel(id, name){ return name || PRESET_NAMES[id] || id || '默认模式'; }
  function defaultPresetId(){
    var l = PR.list || [];
    for (var i = 0; i < l.length; i++) if (l[i] && l[i].isDefault) return l[i].id;
    return 'standard';
  }
  async function presetCatalog(force){
    try { PR.list = await Dsh.agentPresets(force); } catch (e) { if (!PR.list) PR.list = []; }
    return PR.list || [];
  }
  function currentPreset(){
    var id = V.sessionId;
    if (!id) return V.pendingPreset || defaultPresetId();
    var r = sessionRow(id);
    return (r && r.agentPreset) || V.pendingPreset || defaultPresetId();
  }
  function presetLocked(){
    var id = V.sessionId; if (!id) return false;
    var r = sessionRow(id); if (!r) return false;
    if (r.agentPresetSelectable === false) return true;
    if (r.blank === false) return true;        // 已发过消息：模式固定
    return false;
  }
  function presetPopHtml(){
    var cur = currentPreset();
    var list = PR.list || [];
    if (!list.length) return '<div class="pop-empty">正在读取模式目录…</div>';
    var h = '<div class="pop-title">模式 · 仅可在对话开始前选择</div>';
    list.forEach(function(p){
      var label = presetLabel(p.id, p.name);
      var sel = cur === p.id;
      h += '<button type="button" class="pop-item mode-item' + (sel ? ' selected' : '') + '" data-act="dsh-preset-pick" data-preset="' + esc(p.id) + '"' + (p.broken ? ' disabled' : '') + ' role="menuitem"><span class="grow"><span class="mm-name">' + esc(label) + '</span>' +
        (p.description ? '<small class="mm-desc">' + esc(p.description.slice(0, 120)) + '</small>' : '') +
        (p.broken ? '<small class="mm-desc">' + esc(String(p.broken).slice(0, 120)) + '</small>' : '') +
        '</span>' + (sel ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>';
    });
    return h;
  }
  async function openPresetMenu(anchor){
    if (!Dsh.connected) return;
    if (presetLocked()) { toast('模式只能在对话开始前选择，开始后不可修改'); return; }
    await presetCatalog(false);
    popOpen(anchor, presetPopHtml(), 'mode-pop');
    presetCatalog(true).then(function(){
      if (!document.querySelector('.mode-pop')) return;
      popOpen(anchor, presetPopHtml(), 'mode-pop', true);
      refreshModeBtn();
    }, function(){});
  }
  async function pickPreset(presetId){
    if (!presetId || !Dsh.connected) return;
    if (presetLocked()) { toast('模式只能在对话开始前选择，开始后不可修改'); return; }
    if (!V.sessionId) { V.pendingPreset = presetId; refreshModeBtn(); toast('已选择「' + presetLabel(presetId) + '」，发送首条消息时生效'); popClose(); return; }
    var id = V.sessionId;
    var r = sessionRow(id);
    if (r && r.agentPreset === presetId) { popClose(); return; }
    try {
      var got = await Dsh.selectAgentPreset(id, presetId);
      refreshModeBtn(); updateHead();
      toast('已切换到「' + presetLabel(got) + '」');
    } catch (e) { toast(e.message, 'err'); }
    popClose();
  }

  /* ── 权限预设：permissionPresets.catalog / permissionPresets.set（对本会话生效） ── */
  var PC = { catalog: null, loading: null };
  async function permCatalog(){
    if (PC.catalog) return PC.catalog;
    if (!PC.loading) PC.loading = Dsh.rpc('permissionPresets/catalog', {}).then(function(v){ PC.catalog = v; PC.loading = null; return v; }, function(e){ PC.loading = null; throw e; });
    return PC.loading;
  }
  function currentPerm(){
    if (!V.sessionId && V.pendingPerm) return V.pendingPerm;
    var id = V.sessionId, r = id ? sessionRow(id) : null;
    var p = r && r.projections && r.projections.values && r.projections.values.permissions;
    return (p && p.currentValue) || null;
  }
  function permLabel(){
    var cur = currentPerm();
    if (!cur) return '权限';
    var cat = PC.catalog;
    var o = cat && (cat.options || []).find(function(x){ return x.value === cur; });
    return o ? o.name : cur;
  }
  function permBtnHtml(){
    return '<button type="button" class="perm-btn" id="dsh-perm-btn" data-act="dsh-perm" title="权限预设：沙箱模式 + 审批策略（对本会话生效）">' + ICONS.shield + esc(permLabel()) + ICONS.chevron + '</button>';
  }
  function refreshPermBtn(){
    var b = document.getElementById('dsh-perm-btn'); if (b) b.innerHTML = ICONS.shield + esc(permLabel()) + ICONS.chevron;
  }
  function permPopHtml(){
    var cur = currentPerm();
    if (!PC.catalog) return '<div class="pop-empty">正在读取权限目录…</div>';
    var h = '<div class="pop-title">权限预设 · 沙箱 + 审批（本会话）</div>';
    (PC.catalog.options || []).forEach(function(o){
      var sel = cur === o.value;
      h += '<button type="button" class="pop-item perm-item' + (sel ? ' selected' : '') + '" data-act="dsh-perm-pick" data-preset="' + esc(o.value) + '" role="menuitem"><span class="grow"><span class="mm-name">' + esc(o.name) + '</span>' + (o.description ? '<small class="mm-desc">' + esc(o.description.slice(0, 110)) + '</small>' : '') + '</span>' + (sel ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>';
    });
    return h;
  }
  async function openPermMenu(anchor){
    if (!Dsh.connected) return;
    try { await permCatalog(); } catch (e) { toast(e.message, 'err'); return; }   // 看权限目录不需要会话
    refreshPermBtn(); popOpen(anchor, permPopHtml(), 'perm-pop');
  }
  async function pickPerm(preset){
    if (!V.sessionId) { V.pendingPerm = preset; refreshPermBtn(); toast('已选择，发送首条消息时生效'); popOpen(document.getElementById('dsh-perm-btn'), permPopHtml(), 'perm-pop'); return; }
    try {
      await Dsh.rpc('permissionPresets/set', { request: { sessionId: V.sessionId, preset: preset } });
      patchLocal(V.sessionId, function(r){ var p = r.projections = r.projections || { values: {} }; p.values = p.values || {}; p.values.permissions = { currentValue: preset }; });
      var cat = PC.catalog; var o = cat && (cat.options || []).find(function(x){ return x.value === preset; });
      toast('权限已切换为「' + (o ? o.name : preset) + '」');
    }
    catch (e) { toast(e.message, 'err'); }
    popOpen(document.getElementById('dsh-perm-btn'), permPopHtml(), 'perm-pop');
  }
  function modeBtnHtml(){
    var lk = presetLocked();
    return '<button type="button" class="mode-btn' + (lk ? ' locked' : '') + '" id="dsh-mode-btn" data-act="dsh-mode" title="' + (lk ? '模式在对话开始后不可修改' : '模式：仅可在对话开始前选择') + '" aria-haspopup="menu" aria-expanded="false" aria-disabled="' + (lk ? 'true' : 'false') + '">' + ICONS.plan + esc(presetLabel(currentPreset())) + '<span class="mode-chev">' + ICONS.chevron + '</span></button>';
  }
  function refreshModeBtn(){
    var b = document.getElementById('dsh-mode-btn'); if (!b) return;
    var lk = presetLocked();
    b.classList.toggle('locked', lk);
    b.setAttribute('aria-disabled', lk ? 'true' : 'false');
    b.title = lk ? '模式在对话开始后不可修改' : '模式：仅可在对话开始前选择';
    b.innerHTML = ICONS.plan + esc(presetLabel(currentPreset())) + '<span class="mode-chev">' + ICONS.chevron + '</span>';
    refreshTierChip();
  }
  /* P1-8：输入区默认只留人话档位（标准），模式 / 权限 / 模型 / 推理强度都在「高级设置」里 */
  function tierName(){ return presetLabel(currentPreset()).replace(/模式$/, ''); }
  function refreshTierChip(){ var el = document.getElementById('dsh-tier-chip'); if (el) el.textContent = tierName(); }
  function refreshComposerControls(){ refreshModeBtn(); refreshPermBtn(); refreshTierChip(); }

  /* ── 语音输入：页面录音 → DSH speech Remote 转写。识别服务与选择完全复用 DSH 配置
     （auto=[deepseek-asr 云端, sensevoice-local 本地]，speech/configure 持久化，DSH 插件页可改）。
     音频：16kHz 单声道 PCM16 WAV，44 字节 canonical 头（data 在 36）——与 DSH validateWave 严格一致。 ── */
  var VOICE = { on: false, busy: false, recorder: null, stream: null, acx: null, chunks: [], timer: null, catalog: null, catalogAt: 0 };
  function voiceSupported(){
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== 'undefined' &&
      (window.AudioContext || window.webkitAudioContext) && (window.OfflineAudioContext || window.webkitOfflineAudioContext));
  }
  function voiceBtnHtml(){
    if (!voiceSupported()) return '';
    return '<button type="button" class="voice-btn" id="dsh-voice-btn" data-act="dsh-voice" title="语音输入" aria-label="语音输入" aria-pressed="false">' + ICONS.mic + '</button>';
  }
  function voiceCatalog(){
    var now = Date.now();
    if (VOICE.catalog && now - VOICE.catalogAt < 60000) return Promise.resolve(VOICE.catalog);
    return Dsh.rpc('speech/catalog', {}).then(function(cat){
      VOICE.catalog = cat; VOICE.catalogAt = now;
      var btn = document.getElementById('dsh-voice-btn');
      if (btn && cat && cat.selection) {
        var sel = cat.selection, name = '';
        (cat.providers || []).forEach(function(p){ if (p.id === sel.providerId) name = p.name; });
        btn.title = '语音输入 · ' + (sel.mode === 'auto' ? '自动：' : '') + (name || sel.providerId) +
          (sel.mode === 'auto' ? '（跟随 DSH 配置，可在 DSH 插件页更改）' : '');
      }
      return cat;
    });
  }
  function voiceFail(msg){ toast(msg, 'err'); voiceCleanup(); }
  function voiceCleanup(){
    VOICE.on = false; VOICE.busy = false;
    clearTimeout(VOICE.timer);
    try { if (VOICE.stream) VOICE.stream.getTracks().forEach(function(t){ t.stop(); }); } catch (e) {}
    try { if (VOICE.acx) VOICE.acx.close(); } catch (e) {}
    VOICE.recorder = null; VOICE.stream = null; VOICE.acx = null; VOICE.chunks = [];
    var b = document.getElementById('dsh-voice-btn');
    if (b) { b.classList.remove('rec'); b.setAttribute('aria-pressed', 'false'); }
  }
  function toggleVoice(){
    if (VOICE.busy) return;
    if (VOICE.on) { finishVoice(); return; }
    voiceCatalog().then(function(cat){
      if (VOICE.on || VOICE.busy) return;
      var maxSec = (cat && cat.maxDurationSeconds) || 120;
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false }).then(function(stream){
        if (VOICE.on) return;
        var AC = window.AudioContext || window.webkitAudioContext;
        var acx, recorder;
        try { acx = new AC(); recorder = new MediaRecorder(stream); } catch (e) { voiceFail('无法启动录音：' + (e.message || e)); return; }
        VOICE.on = true; VOICE.recorder = recorder; VOICE.stream = stream; VOICE.acx = acx; VOICE.chunks = [];
        recorder.ondataavailable = function(ev){ if (ev.data && ev.data.size > 0) VOICE.chunks.push(ev.data); };   // 注意：stop 前最后一次 dataavailable 才是全部数据，不能按「录音中」状态丢弃
        recorder.onerror = function(){ voiceFail('录音中断，请重试'); };
        recorder.start();
        var btn = document.getElementById('dsh-voice-btn');
        if (btn) { btn.classList.add('rec'); btn.setAttribute('aria-pressed', 'true'); }
        toast('正在听…再点一次麦克风结束（最长 ' + maxSec + ' 秒）');
        VOICE.timer = setTimeout(function(){ if (VOICE.on) { toast('已到最长录音 ' + maxSec + ' 秒，自动结束'); finishVoice(); } }, maxSec * 1000);
      }).catch(function(e){
        var n = e && e.name;
        if (n === 'NotAllowedError') voiceFail('麦克风权限被拒绝：请在 macOS 系统设置 → 隐私与安全性 → 麦克风 中允许本应用后重试');
        else if (n === 'NotFoundError' || n === 'OverconstrainedError') voiceFail('没有找到可用的麦克风设备');
        else voiceFail('无法访问麦克风：' + ((e && e.message) || n || e));
      });
    }, function(e){
      voiceFail('语音识别服务不可用：' + ((e && e.message) || e) + '（重启 AI 账房 App 可加载语音组件）');
    });
  }
  function finishVoice(){
    if (!VOICE.on) return;
    var cat = VOICE.catalog || {};
    var maxBytes = cat.maxAudioBytes || 4194304, maxSec = cat.maxDurationSeconds || 120;
    clearTimeout(VOICE.timer);
    var recorder = VOICE.recorder, stream = VOICE.stream, acx = VOICE.acx, chunks = VOICE.chunks;
    VOICE.on = false; VOICE.busy = true;
    var btn = document.getElementById('dsh-voice-btn');
    if (btn) { btn.classList.remove('rec'); btn.setAttribute('aria-pressed', 'false'); }
    var collected = new Promise(function(res){
      recorder.onstop = function(){ res(); };
      try { recorder.stop(); } catch (e) { res(); }
      setTimeout(res, 2000);
    });
    collected.then(function(){
      try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch (e) {}
      var blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || 'audio/webm' });
      if (!blob.size) { voiceFail('没有录到声音'); return; }
      var AC = window.AudioContext || window.webkitAudioContext;
      var OC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      Promise.resolve(blob.arrayBuffer()).then(function(buf){ return acx.decodeAudioData(buf); }).then(function(decoded){
        var off = new OC(1, Math.max(1, Math.floor(Math.min(decoded.duration, maxSec) * 16000)), 16000);
        var src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
        return off.startRendering();
      }).then(function(rendered){
        var bytes = encodeVoiceWave(rendered.getChannelData(0));
        if (bytes.length > maxBytes) { voiceFail('录音超过 ' + Math.floor(maxBytes / 32000) + ' 秒上限'); return null; }
        toast('识别中…');
        return Dsh.rpc('speech/transcribe', { request: { audioBase64: voiceBase64(bytes) } });
      }).then(function(v){
        voiceCleanup();
        if (!v) return;
        var text = (v && v.text) || '';
        if (!text) { toast('没有识别到语音内容'); return; }
        var input = document.getElementById('chat-input');
        if (input) {
          input.value += text;
          chatAutoGrow();
          input.focus();
          try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
        }
        toast('已识别 ' + Math.round(v.audioSeconds || 0) + ' 秒语音');
      }).catch(function(e){
        var msg = (e && e.message) || String(e);
        var fail = e && e.details && e.details.code;
        var map = {
          'sign-in-required': '未登录 DeepSeek 且没有 API Key：可在 DSH 插件页改用本地识别，或先配置 DeepSeek 凭据',
          'api-key-invalid': 'DeepSeek API Key 无效：请更新凭据或改用本地识别',
          'rate-limited': '识别服务限流，请稍后再试',
          'quota-exceeded': 'DeepSeek 额度/余额不足：可改用本地识别',
          'service-unavailable': '识别服务暂不可用，请稍后再试',
          'timeout': '识别超时，请稍后再试',
          'invalid-audio': '录音无效，请重试',
          'service-error': '识别服务出错：' + msg
        };
        voiceFail(e && e.code === 'speech/invalid-audio' ? ('录音格式无效：' + msg) : (map[fail] || ('识别失败：' + msg)));
      });
    });
  }
  function encodeVoiceWave(samples){   // canonical 16kHz 单声道 PCM16：44 字节头，data 魔数在 36，无附加块
    var bytes = new Uint8Array(44 + samples.length * 2);
    var view = new DataView(bytes.buffer);
    var tag = function(at, s){ for (var i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i); };
    tag(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); tag(8, 'WAVE');
    tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    tag(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (var i = 0; i < samples.length; i++) {
      var s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, Math.round(s * (s < 0 ? 32768 : 32767)), true);
    }
    return bytes;
  }
  function voiceBase64(bytes){
    var bin = '';
    for (var i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(bin);
  }

  function pendingHtml(p){
    if (p.event === 'approval/request') {
      var q = p.request || {};
      var why = (q.displayReason && (q.displayReason.zh || q.displayReason.en)) || q.reason || '';
      return '<div class="interact approval" data-event="' + esc(p.eventId) + '"><div class="interact-head">' + ICONS.warn + '<b>需要你批准</b><span class="mono">' + esc(q.toolName) + '</span></div>' +
        (why ? '<div class="interact-body">' + esc(why) + '</div>' : '') +
        '<div class="interact-actions"><button type="button" class="btn primary sm" data-act="dsh-approve" data-event="' + esc(p.eventId) + '">允许一次</button><button type="button" class="btn sm danger" data-act="dsh-reject" data-event="' + esc(p.eventId) + '">拒绝</button><span class="tiny">不回答会一直等待，直到你停止这一轮</span></div></div>';
    }
    if (p.event === 'user-questions/request') {
      var qs = (p.request && p.request.questions) || [];
      var body = qs.map(function(q, i){
        var h = '<div class="question" data-qid="' + esc(q.id) + '"><div class="question-head">' + (q.header ? '<span class="q-head">' + esc(q.header) + '</span>' : '') + '<span class="q-text">' + esc(q.question) + '</span></div>';
        if (q.options && q.options.length) h += '<div class="q-options">' + q.options.map(function(o, j){ return '<label class="q-opt"><input type="' + (q.multiSelect ? 'checkbox' : 'radio') + '" name="q-' + i + '" value="' + j + '"><span><b>' + esc(o.label) + '</b>' + (o.description ? '<small>' + esc(o.description) + '</small>' : '') + '</span></label>'; }).join('') + '</div>';
        h += '<input class="form-input q-custom" placeholder="自定义回答（可选）" data-custom="' + esc(q.id) + '"></div>';
        return h;
      }).join('');
      return '<div class="interact question-card" data-event="' + esc(p.eventId) + '"><div class="interact-head">' + ICONS.chat + '<b>操作员有个问题</b></div><div class="interact-body">' + body + '</div>' +
        '<div class="interact-actions"><button type="button" class="btn primary sm" data-act="dsh-answer" data-event="' + esc(p.eventId) + '">提交回答</button><button type="button" class="btn sm" data-act="dsh-skip" data-event="' + esc(p.eventId) + '">跳过</button></div></div>';
    }
    return '<div class="interact" data-event="' + esc(p.eventId) + '"><div class="interact-head"><b>需要你处理</b><span class="mono">' + esc(p.event) + '</span></div><div class="interact-actions"><button type="button" class="btn primary sm" data-act="dsh-approve" data-event="' + esc(p.eventId) + '">允许</button><button type="button" class="btn sm danger" data-act="dsh-reject" data-event="' + esc(p.eventId) + '">拒绝</button></div></div>';
  }

  /* ── 渲染（按块 key 增量） ── */
  function render(force){
    if (!V.mounted) return;
    if (V.rendering) { V.rendering = false; return renderSoon(); }
    V.rendering = true;
    var thread = document.getElementById('dsh-thread-inner'); if (!thread) { V.rendering = false; return; }
    var blocks = V.tr ? V.tr.blocks() : [];
    var want = new Set(); var cursor = thread.firstChild; var changed = false;
    blocks.forEach(function(b){
      var key = b.key; want.add(key);
      var html = blockHtml(b);
      if (html === '') return;
      var el = thread.querySelector('[data-key="' + key.replace(/"/g, '') + '"]');
      var wrapper = '<div class="blk" data-key="' + key + '">' + html + '</div>';
      if (V.lastHtml.get(key) === wrapper && el) { return; }
      V.lastHtml.set(key, wrapper);
      if (el && b.kind === 'live' && el.querySelector('.msg-col')) {
        // 流式气泡原地更新：每个 chunk 都重建节点会打断光标下的滚轮手势（表现为「流式时滚不动」）
        var tmpLive = document.createElement('div'); tmpLive.innerHTML = wrapper;
        var newCol = tmpLive.querySelector('.msg-col');
        if (newCol) el.querySelector('.msg-col').replaceWith(newCol);
      }
      else if (el) { el.outerHTML = wrapper; }
      else {
        var tmp = document.createElement('div'); tmp.innerHTML = wrapper; var node = tmp.firstElementChild;
        // 按顺序插入：找到第一个 seq 比它大的已有块
        var seq = b.seq == null ? Infinity : b.seq; var placed = false;
        for (var c = thread.firstElementChild; c; c = c.nextElementSibling) { var cs = Number(c.getAttribute('data-seq')); if (cs > seq) { thread.insertBefore(node, c); placed = true; break; } }
        if (!placed) thread.appendChild(node);
        node.setAttribute('data-seq', String(seq));
        changed = true;
      }
    });
    // 删除不再存在的块（实时气泡被持久消息取代、重连快照替换）
    for (var c = thread.firstElementChild; c; ) { var n = c.nextElementSibling; var k = c.getAttribute('data-key'); if (k && !want.has(k)) { thread.removeChild(c); V.lastHtml.delete(k); changed = true; } c = n; }
    // 待应答卡片
    var pend = Dsh.pendingFor(V.sessionId);
    var ph = pend.map(pendingHtml).join('');
    var phEl = document.getElementById('dsh-pending');
    if (phEl && phEl._html !== ph) { phEl.innerHTML = ph; phEl._html = ph; changed = true; }
    // 空白会话：建议卡（有任何块就撤掉）
    var emptyEl = thread.querySelector('.chat-empty');
    if (!blocks.length && !pend.length && V.tr && V.tr.loaded) { if (!emptyEl) { var e = document.createElement('div'); e.className = 'chat-empty'; e.innerHTML = emptyHtml(); thread.appendChild(e); changed = true; } }
    else if (emptyEl) { emptyEl.remove(); changed = true; }
    applyCompact(thread);
    if (changed || force) scrollBottom(false);
    updateHead();
    V.rendering = false;
  }
  /* ── 极简模式：已完成的一轮只显示最后一条总结，其余过程默认收起 ── */
  var COMPACT_KEY = 'dsh.compact';
  V.expanded = new Set();
  function compactOn(){ try { return localStorage.getItem(COMPACT_KEY) !== '0'; } catch (e) { return true; } }
  function applyCompact(thread){
    var on = compactOn();
    var old = thread.querySelectorAll('.turn-fold'); for (var i = 0; i < old.length; i++) old[i].remove();
    var kids = Array.prototype.slice.call(thread.querySelectorAll(':scope > .blk'));
    kids.forEach(function(k){
      k.classList.remove('compact-hide', 'proc-item', 'proc-last', 'proc-dup', 'has-steps');
      k.querySelectorAll('.compact-hide, .flat').forEach(function(x){ x.classList.remove('compact-hide', 'flat'); });
    });
    var turns = [], cur = null;
    kids.forEach(function(k){
      if (k.querySelector('.msg.user')) { cur = { user: k, items: [] }; turns.push(cur); }
      else if (cur) cur.items.push(k);
    });
    turns.forEach(function(t){
      var done = t.items.some(function(k){ return k.querySelector('.turn-tail'); }) && !t.items.some(function(k){ return k.querySelector('.msg.live'); });
      if (!done) { t.items.forEach(function(k){ k.querySelectorAll('.worklog').forEach(function(w){ w.classList.add('flat'); var dt = w.querySelector(':scope > details'); if (dt) dt.open = true; }); }); return; }
      var last = null;
      t.items.forEach(function(k){ if (k.querySelector('.msg.assistant:not(.error) .bubble.md')) last = k; });
      if (!last) return;
      var hide = t.items.filter(function(k){ return k !== last && !k.querySelector('.turn-tail') && !k.querySelector('.msg.error'); });
      var ukey = t.user.getAttribute('data-key');
      var expanded = on ? V.expanded.has(ukey) : !V.expanded.has(ukey);
      var lw = last.querySelector('.worklog'), lr = last.querySelector('.reasoning');
      var lwSteps = lw ? lw.querySelectorAll('.step').length : 0;
      var n = hide.reduce(function(s, k){ return s + k.querySelectorAll('.step').length; }, 0) + lwSteps;
      if (!hide.length && !lwSteps && !lr) return;
      hide.forEach(function(k){
        k.classList.add('proc-item');
        if (n > 0) {
          k.classList.add('has-steps');
          if (k.querySelector('.toolnote') && !k.querySelector('.bubble.md, .reasoning, .worklog')) k.classList.add('proc-dup');
        }
      });
      last.classList.add('proc-last');
      var procEls = [lw, lr].filter(Boolean);
      var bar = document.createElement('div'); bar.className = 'turn-fold'; bar.setAttribute('data-ukey', ukey);
      bar.innerHTML = '<div class="avatar-s">账</div><button type="button" class="fold-btn" aria-expanded="' + (expanded ? 'true' : 'false') + '"><span class="fold-caret">' + (expanded ? '⌃' : '⌄') + '</span><span>' + (expanded ? '收起过程' : '展开过程') + (n ? '（' + n + ' 步）' : '') + '</span></button>';
      var first = hide.length ? hide[0] : last;
      first.parentNode.insertBefore(bar, first);
      kids.forEach(function(k){ k.querySelectorAll('.worklog').forEach(function(w){ if (k === last ? w === lw : hide.indexOf(k) >= 0) { w.classList.add('flat'); var dt = w.querySelector(':scope > details'); if (dt) dt.open = true; } }); });
      if (!expanded) { hide.forEach(function(k){ k.classList.add('compact-hide'); }); procEls.forEach(function(x){ x.classList.add('compact-hide'); }); }
    });
    thread.classList.toggle('compact', on);
    var tg = document.getElementById('dsh-compact-btn'); if (tg) { tg.textContent = on ? '收起过程：开' : '收起过程：关'; tg.title = '完成后只显示结论，过程可展开'; tg.classList.toggle('on', on); }
  }
  function toggleCompact(){ try { localStorage.setItem(COMPACT_KEY, compactOn() ? '0' : '1'); } catch (e) {} V.expanded.clear(); render(true); }
  var raf = 0;
  function renderSoon(){ if (raf) return; raf = requestAnimationFrame(function(){ raf = 0; render(); }); }
  function scrollBottom(smooth){
    var th = document.getElementById('dsh-thread'); if (!th) return;
    if (V.stick || smooth) th.scrollTo({ top: th.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    var b = document.getElementById('dsh-bottom'); if (b) b.classList.toggle('hidden', th.scrollHeight - th.scrollTop - th.clientHeight <= 260);
  }
  function updateHead(){
    var id = V.sessionId;
    var t = document.querySelector('#chat-col .chat-title'); if (t && t.textContent !== title(id)) t.textContent = title(id);
    var sub = document.querySelector('#chat-col .chat-sub'); if (sub) {
      // P1-8：模式 / 模型 / provider / 推理强度只在「高级设置」里展示，标题栏只留账套期间
      var html = periodLabel(S.period) + ' 账套';
      if (Dsh.muxState === 'superseded') html += ' · <a href="javascript:void 0" class="gen-flag error" id="dsh-takeover" title="实时同步已被另一个窗口接管，点击在本窗口恢复">已被其他窗口接管，点击恢复同步</a>';
      else if (Dsh.muxState !== 'open') html += ' · <span class="gen-flag error" title="与操作员的同步暂时中断">同步中断</span>';
      if (sub._html !== html) { sub.innerHTML = html; sub._html = html; }
    }
  }

  /* ── 侧栏 / 标题栏 ── */
  function sidebarHtml(){
    return '<aside class="conv-col"><div class="conv-head"><span class="conv-head-title">对话记录</span><button type="button" class="new-chat-btn" data-act="new-chat">' + ICONS.plus + '新对话</button></div><div class="conv-list" id="conv-list">' + listHtml() + '</div></aside>';
  }
  function listHtml(){
    var groups = ['今天', '昨天', '近 7 天', '更早'], by = {}; groups.forEach(function(g){ by[g] = []; });
    Dsh.visibleSessions().forEach(function(s){ var g = convGroupLabel(localIso(s.updatedAt)); (by[g] || by['更早']).push(s); });
    var out = '';
    groups.forEach(function(g){
      if (!by[g].length) return;
      out += '<div class="conv-group">' + g + '</div>';
      by[g].forEach(function(s){
        var sub = s.running ? '<span class="conv-flag"><span class="dot"></span>运行中</span>' : (s.blank ? '还没有消息' : '');
        out += '<a class="conv-item' + (s.sessionId === V.sessionId ? ' active' : '') + '" href="#/chat/' + esc(s.sessionId) + '"><div class="conv-row"><span class="ct">' + esc(s.title || '新对话') + '</span><span class="conv-time">' + esc(convTimeLabel(localIso(s.updatedAt))) + '</span></div>' +
          (sub ? '<div class="cs">' + sub + '</div>' : '') + '<button type="button" class="conv-more" data-act="conv-menu" data-id="' + esc(s.sessionId) + '" aria-label="对话操作" title="对话操作">⋯</button></a>';
      });
    });
    return out || '<div class="conv-empty">还没有账房对话。<br>点右上角「新对话」开始。</div>';
  }
  function refreshListDom(){
    var l = document.getElementById('conv-list'); if (l) l.innerHTML = listHtml();
    refreshModelBtn();
    refreshComposerControls();
    updateHead();
  }
  function headHtml(){
    var id = V.sessionId, r = id ? sessionRow(id) : null;
    var actions = id ? '<button type="button" class="ghost-btn" data-act="conv-rename" title="重命名对话">' + ICONS.pencil + '<span class="ghost-label">重命名</span></button><button type="button" class="ghost-btn danger" data-act="conv-archive" title="删除对话">' + ICONS.trash + '<span class="ghost-label">删除</span></button>' : '';
    return '<div class="chat-head"><div class="chat-head-main"><div class="chat-title">' + esc(id ? title(id) : '新对话') + '</div><div class="chat-sub"></div></div><div class="chat-head-actions">' +
      '<button type="button" class="ghost-btn conv-toggle" data-act="conv-list-pop" aria-haspopup="menu" aria-expanded="false" title="历史对话">' + ICONS.chat + '<span>对话</span></button>' +
      '<button type="button" class="ghost-btn new-chat-mobile" data-act="new-chat" title="新对话" aria-label="新对话">' + ICONS.plus + '</button>' + actions + '</div></div>';
  }
  function composerHtml(){
    return '<div class="chat-composer"><div class="composer-inner"><div id="dsh-queue" class="dsh-queue"></div><div id="dsh-attach" class="attach-row"></div><div class="composer-box">' +
      '<button type="button" class="attach-btn" id="dsh-attach-btn" title="添加文件或图片" aria-label="添加文件或图片">' + ICONS.plus + '</button><input type="file" id="dsh-attach-file" multiple style="display:none">' +
      voiceBtnHtml() +
      '<textarea id="chat-input" rows="1" placeholder="对操作员说：把 ' + Number((S.period || '').split('-')[1] || 12) + ' 月个税申报办了 / 这个税怎么算？　（输入 / 选技能）" autocomplete="off" aria-label="输入消息"></textarea>' +
      (V.sessionId && running(V.sessionId) ? '<button type="button" class="send-btn stop" id="dsh-stop-btn" title="停止当前轮次" aria-label="停止">' + ICONS.stop + '</button>' : '') +
      '<button type="button" class="send-btn" id="chat-send" title="发送（Enter）" aria-label="发送">' + ICONS.arrowUp + '</button>' +
      '</div><div class="composer-hint"><span class="composer-hint-left">' +
      '<span class="ctx-chip">当前账套 · ' + periodLabel(S.period) + '</span>' +
      '<span class="tier-chip" id="dsh-tier-chip" title="当前回答档位">' + esc(tierName()) + '</span>' +
      '<details class="chat-adv" id="dsh-adv"><summary class="chat-adv-summary">高级设置</summary><div class="chat-adv-panel">' +
        '<div class="adv-title">回答模式</div>' + modeBtnHtml() +
        '<div class="adv-title">权限与模型</div>' + permBtnHtml() + modelBtnHtml() +
        '<div class="adv-links"><button type="button" class="adv-link" data-act="dsh-all-sessions">查看全部 DSH 会话</button></div>' +
      '</div></details></span>' +
      '<span class="composer-hint-right">Enter 发送 · Shift+Enter 换行 · 输入 / 选技能 · 可粘贴图片</span></div></div></div>';
  }
  function emptyHtml(){
    var cards = operatorSuggestions().map(function(x){ return '<button type="button" class="suggest-card" data-act="dsh-suggest" data-text="' + esc(x.q) + '"><span class="suggest-ico">' + (ICONS[x.ico] || ICONS.chat) + '</span><span class="suggest-body"><span class="suggest-t">' + esc(x.q) + '</span><span class="suggest-s">' + esc(x.s) + '</span></span></button>'; }).join('');
    return '<div class="chat-empty"><div class="chat-empty-inner"><div class="chat-empty-mark">账</div><h2>让操作员去办事，或问它为什么</h2><p>这里是 DSH 操作员：能读账、出提案、开浏览器去税局 / 开票平台办事，证据自动回到回执库。入账仍然只能在这里点确认。</p><div class="suggest-grid">' + cards + '</div><div class="chat-empty-foot"><span>记账会计在「今天」页一句话提问</span></div></div></div>';
  }
  function operatorSuggestions(){
    var m = Number((S.period || '').split('-')[1] || 12);
    return [
      { q: '把 ' + m + ' 月的个税申报办了', s: '生成申报包 → 去自然人电子税务局 → 回执归档', ico: 'tax' },
      { q: '这个月要交什么税？', s: '增值税、企税估算与申报期限', ico: 'tax' },
      { q: '帮我看看今年的利润', s: '三表与本年累计', ico: 'reports' },
      { q: '下载华为最近的结算单并上传发票', s: '华为开发者联盟 → 开票 → 发票回写', ico: 'inbox' },
      { q: '查一下最近 5 张凭证', s: '按期间、科目或关键词翻账', ico: 'ledger' },
      { q: '账上还有多少没平的？', s: '往来挂账与余额核对', ico: 'search' }
    ];
  }

  /* ── 进入页面 / 切换会话 ── */
  function teardown(){
    V.offs.forEach(function(off){ try { off(); } catch (e) {} }); V.offs = [];
    if (V.stream) { Dsh.closeStream(V.stream); V.stream = null; }
    if (V.timer) { clearInterval(V.timer); V.timer = null; }
    if (V.qtimer) { clearInterval(V.qtimer); V.qtimer = null; }
    V.lastHtml.clear(); V.attachments = []; V.sessionId = null; V.tr = null; V.mounted = false; V.ctxSent = false;
  }
  async function view(root, sessionId){
    if (V.root === root && V.mounted && V.sessionId === sessionId) return;
    if (V.mounted && V.sessionId !== sessionId && document.getElementById('dsh-thread-inner')) { // 同页切换：保留外框，只换转录
      if (V.stream) { Dsh.closeStream(V.stream); V.stream = null; }
      V.sessionId = sessionId || null; V.tr = null; V.lastHtml.clear(); V.ctxSent = false;
      if (sessionId) V.pendingPreset = null;
      // 旧转录先留在屏上，等新会话的 follow 快照到达再整体替换（快照处理器自带 innerHTML=''+
      // lastHtml.clear()）：立刻清空会让切换瞬间整块空白，长会话快照慢时白得更久。
      var pend = document.getElementById('dsh-pending'); if (pend) { pend.innerHTML = ''; pend._html = ''; }
      refreshListDom(); await follow(); return;
    }
    teardown();
    V.root = root; V.sessionId = sessionId || null;
    if (sessionId) V.pendingPreset = null;
    if (!Dsh.connected) {
      root.innerHTML = '<div class="card"><b>DSH 操作员未连接。</b>请在「AI 账房」App 里打开（它会自动连），或到<a href="#/settings">设置</a>填写 DSH 入口地址。这里仍可用网站自带的记账会计：<a href="#/today">去今天页提问</a>。</div>';
      return;
    }
    if (Dsh.muxState !== 'open') Dsh.start();
    try { await Dsh.refreshList(); } catch (e) {}
    root.innerHTML = '<div class="chat-wrap">' + sidebarHtml() + '<section class="chat-col" id="chat-col">' + headHtml() +
      '<div class="chat-body" id="chat-body"><div class="chat-thread" id="dsh-thread"><div class="thread-inner" id="dsh-thread-inner"></div></div><div id="dsh-pending" class="dsh-pending"></div>' +
      '<button type="button" class="chat-bottom hidden" id="dsh-bottom" data-act="chat-bottom">' + ICONS.arrowDown + '<span>回到底部</span></button></div>' + composerHtml() + '</section></div>';
    V.mounted = true;
    var th = document.getElementById('dsh-thread');
    // 只有「用户主动向上滚」才解除吸底；真正贴底（≤1px）才恢复。不能在这里 scrollBottom 回弹：
    // 旧写法在距底 80px 内的每次滚动都被强制弹回底部，触控板/小步长滚动在消息尾部完全滚不动。
    var lastTop = null;
    th.addEventListener('scroll', function(){
      if (lastTop !== null && th.scrollTop < lastTop - 0.5 && V.userScrolling) V.stick = false;
      else if (th.scrollHeight - th.scrollTop - th.clientHeight <= 1) V.stick = true;
      lastTop = th.scrollTop;
      var b = document.getElementById('dsh-bottom'); if (b) b.classList.toggle('hidden', th.scrollHeight - th.scrollTop - th.clientHeight <= 260);
    });
    var us = function(){ V.userScrolling = true; clearTimeout(V.usT); V.usT = setTimeout(function(){ V.userScrolling = false; }, 400); };
    th.addEventListener('wheel', function(e){ us(); if (e.deltaY < 0) V.stick = false; }, { passive: true });
    th.addEventListener('touchmove', us, { passive: true });
    th.addEventListener('pointerdown', us);
    th.addEventListener('keydown', us);
    th.addEventListener('click', function(e){
      var b = e.target.closest && e.target.closest('.fold-btn'); if (!b) return;
      var k = b.parentNode.getAttribute('data-ukey');
      if (V.expanded.has(k)) V.expanded.delete(k); else V.expanded.add(k);
      applyCompact(document.getElementById('dsh-thread-inner'));
    });
    if (window.ResizeObserver) { var ro = new ResizeObserver(function(){ if (V.stick) th.scrollTop = th.scrollHeight; }); ro.observe(document.getElementById('dsh-thread-inner')); V.offs.push(function(){ ro.disconnect(); }); }
    var sub0 = document.querySelector('#chat-col .chat-sub');
    if (sub0 && !document.getElementById('dsh-compact-btn')) { var cb = document.createElement('button'); cb.type = 'button'; cb.id = 'dsh-compact-btn'; cb.className = 'compact-btn'; cb.addEventListener('click', toggleCompact); sub0.parentNode.appendChild(cb); }
    th.scrollTop = th.scrollHeight;
    bindComposer();
    V.offs.push(Dsh.onList(refreshListDom));
    V.offs.push(Dsh.onState(function(){ updateHead(); if (Dsh.muxState === 'open' && V.tr && !V.stream) follow(); }));
    V.offs.push(Dsh.onPending(function(){ render(true); }));
    // 多窗口同步：窗口回到前台时自动接管事件流；已连接但「思考中」且一阵没帧时，重订阅取服务端快照对齐。
    function onWake(){
      if (document.visibilityState === 'hidden') return;
      if (Dsh.S.mux && Dsh.muxState !== 'open') { Dsh.S.mux.takeover(); return; }
      if (V.tr && V.tr.live && V.tr.live.size > 0 && Date.now() - (V.lastFrame || 0) > 5000) follow();
    }
    document.addEventListener('visibilitychange', onWake); window.addEventListener('focus', onWake);
    V.offs.push(function(){ document.removeEventListener('visibilitychange', onWake); window.removeEventListener('focus', onWake); });
    document.addEventListener('click', takeoverClick);
    V.offs.push(function(){ document.removeEventListener('click', takeoverClick); });
    function takeoverClick(e){ if (e.target && e.target.closest && e.target.closest('#dsh-takeover') && Dsh.S.mux) Dsh.S.mux.takeover(); }
    function advOutsideDown(e){
      var adv = document.getElementById('dsh-adv');
      if (!adv || !adv.open) return;
      var t = e.target;
      if (t && t.closest && (t.closest('#dsh-adv') || t.closest('.popover'))) return;
      adv.open = false;
    }
    function advEscapeKey(e){
      if (e.key !== 'Escape') return;
      if (document.querySelector('.popover')) return;
      var adv = document.getElementById('dsh-adv');
      if (adv && adv.open) adv.open = false;
    }
    document.addEventListener('pointerdown', advOutsideDown, true);
    document.addEventListener('keydown', advEscapeKey, true);
    V.offs.push(function(){
      document.removeEventListener('pointerdown', advOutsideDown, true);
      document.removeEventListener('keydown', advEscapeKey, true);
    });
    V.timer = setInterval(tick, 1000);
    if (!V.qtimer) { V.qtimer = setInterval(flushQueue, 500); }
    refreshListDom();
    catalog().then(function(){ refreshModelBtn(); updateHead(); }).catch(function(){});   // 预取模型目录，让按钮直接显示当前模型而不是「模型」
    presetCatalog(false).then(function(){ refreshModeBtn(); updateHead(); var l = document.getElementById('conv-list'); if (l) l.innerHTML = listHtml(); }).catch(function(){});
    await follow();
  }
  async function follow(){
    if (!V.sessionId) { V.tr = new DshTranscript(''); V.tr.loaded = true; render(); return; }   // 没选会话：显示建议卡
    var id = V.sessionId;
    var tr = V.tr = new DshTranscript(id);
    V.lastFrame = Date.now();
    if (V.stream) Dsh.closeStream(V.stream);
    var st = V.stream = Dsh.openStream('session/follow', { request: { address: { kind: 'session', sessionId: id }, assistantStream: true, activate: true, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } } }, {
      onItem: function(f){
        if (V.tr !== tr) return;
        V.lastFrame = Date.now();
        if (f.type === 'snapshot') { tr.applySnapshot(f); var inner = document.getElementById('dsh-thread-inner'); if (inner) { inner.innerHTML = ''; V.lastHtml.clear(); } render(); }
        else if (f.type === 'event') { tr.applyEvent(f.event); render(); }
        else if (f.type === 'assistant-stream') { tr.applyStream(f.frame); render(); }
      },
      onError: function(e){ if (e && e.code === 'session/not-found') { toast('会话不存在', 'err'); location.hash = '#/chat'; } else if (V.tr === tr) toast('对话流中断：' + (e.message || e.code || ''), 'err'); },
      onClose: function(){ if (V.tr === tr) V.stream = null; },   // 必须复位：否则 onState 的 !V.stream 条件永不成立，断流后不再重新订阅 → 永远「正在思考」
    });
  }
  function tick(){
    var el = document.querySelector('[data-wait]'); if (!el || !V.tr) return;
    var l = V.tr.live.values().next().value; if (!l) return;
    el.textContent = '已等待 ' + Math.floor((Date.now() - l.time0) / 1000) + ' 秒';
    // 看门狗①：转录模型在帧之外也会变（applyStream 的 5s 兜底收起），version 变了就重绘。
    if (V.seenVersion !== V.tr.version) { V.seenVersion = V.tr.version; renderSoon(); }
    // 看门狗②：实时流长时间没有任何帧（连接半开/流静默断开）→ 重建 follow 流，用服务端快照对齐真实状态。
    // 没有它，一帧丢失就只能靠手动刷新（判例：Greeting 会话卡 21 分钟，刷新后回复其实早已完成）。
    if (Date.now() - (V.lastFrame || 0) > 20000 && Date.now() - (V.lastRefollow || 0) > 60000) { V.lastRefollow = Date.now(); follow(); }
  }

  /* ── 输入 ── */
  function bindComposer(){
    var input = document.getElementById('chat-input'), btn = document.getElementById('chat-send');
    function send(){ var v = (input.value || '').trim(); if (!v) return; input.value = ''; chatAutoGrow(); chatSaveDraftRestore(); if (V.sessionId && running(V.sessionId)) { V.queue.push({ text: v, atts: V.attachments }); V.attachments = []; renderAttachments(); renderQueue(); return; } sendPrompt(v); }
    if (input) {
      input.addEventListener('keydown', function(e){
        if (skillMenuKey(e)) { e.preventDefault(); return; }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
      });
      input.addEventListener('input', function(){ chatAutoGrow(); skillMenuUpdate(); });
      input.addEventListener('paste', onPaste);
      input.addEventListener('blur', function(){ setTimeout(skillMenuClose, 150); });
      chatAutoGrow();
    }
    if (btn) btn.addEventListener('click', send);
    var fb = document.getElementById('dsh-attach-btn'), ff = document.getElementById('dsh-attach-file');
    if (fb && ff) { fb.addEventListener('click', function(){ ff.click(); }); ff.addEventListener('change', function(){ addFiles(Array.from(ff.files || [])); ff.value = ''; }); }
  }
  /* ── / 技能菜单：输入以 / 开头（还没空格）时列出 skills/list 的条目，↑↓ 选择、Enter 或点击补全成 "/<name> " ── */
  const SK = { open: false, items: [], filtered: [], idx: 0 };
  function skillMenuEl(){ return document.getElementById('dsh-skill-menu'); }
  async function skillMenuUpdate(){
    var input = document.getElementById('chat-input'); if (!input) return;
    var v = input.value || '';
    var m = /^\/([^\s/]*)$/.exec(v);
    if (!m) { skillMenuClose(); return; }
    var q = m[1].toLowerCase();
    SK.open = true;
    if (!SK.items.length) {
      try {
        // 技能列表尽量复用已有会话：只是看看有哪些技能，犯不着为此新建一个空白 DSH 会话。
        var id = V.sessionId;
        if (!id) { var ks = Array.from(Dsh.S.sessions.keys()); id = ks.length ? ks[ks.length - 1] : null; }
        // 没有任何会话（如全新的会话目录）：先用上次缓存的技能目录；仍没有才建一个会话供 skills/list 用，并留给首条消息复用（ensureSession）。
        var cached = null; try { cached = JSON.parse(localStorage.getItem('dsh-skill-cache') || 'null'); } catch (e) {}
        if (!id && cached && cached.length) SK.items = cached;
        else {
          if (!id) { if (!V.probeId) { V.probeId = await Dsh.createSession(V.pendingPreset); V.pendingPreset = null; } id = V.probeId; }
          SK.items = (await Dsh.skills(id)).filter(function(s){ return s.modelInvocable !== false; });
          try { localStorage.setItem('dsh-skill-cache', JSON.stringify(SK.items)); } catch (e) {}
        }
      }
      catch (e) { SK.items = []; }
      if (!SK.open) return;
    }
    SK.filtered = SK.items.filter(function(s){ return !q || s.name.toLowerCase().indexOf(q) === 0 || s.name.toLowerCase().indexOf(q) >= 0; }).slice(0, 300);
    SK.idx = 0;
    skillMenuRender();
  }
  function skillMenuRender(){
    var input = document.getElementById('chat-input'); if (!input) return;
    var el = skillMenuEl();
    if (!SK.open) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'dsh-skill-menu'; el.className = 'skill-menu'; input.closest('.composer-box').appendChild(el); }
    el.innerHTML = (SK.filtered.length ? SK.filtered.map(function(s, i){ return '<button type="button" class="skill-item' + (i === SK.idx ? ' active' : '') + '" data-act="dsh-skill" data-skill="' + esc(s.name) + '"><span class="skill-name">/' + esc(s.name) + '</span><span class="skill-desc">' + esc((s.whenToUse || s.description || '').slice(0, 120)) + '</span></button>'; }).join('') : '<div class="skill-empty">' + (SK.items.length ? '没有匹配的技能' : '正在加载技能…') + '</div>') + '<div class="skill-foot">↑↓ 选择 · Enter 补全 · Esc 关闭</div>';
    var act = el.querySelector('.skill-item.active'); if (act) act.scrollIntoView({ block: 'nearest' });   // 键盘选择（含首条按↑回绕到末条）时让高亮项滚进可视区
  }
  function skillMenuClose(){ if (!SK.open) return; SK.open = false; var el = skillMenuEl(); if (el) el.remove(); }
  function skillMenuPick(name){
    var input = document.getElementById('chat-input'); if (!input) return;
    input.value = '/' + name + ' '; input.focus(); skillMenuClose(); chatAutoGrow();
  }
  function skillMenuKey(e){
    if (!SK.open) return false;
    if (e.key === 'Escape') { skillMenuClose(); return true; }
    if (e.key === 'ArrowDown') { SK.idx = (SK.idx + 1) % Math.max(1, SK.filtered.length); skillMenuRender(); return true; }
    if (e.key === 'ArrowUp') { SK.idx = (SK.idx - 1 + SK.filtered.length) % Math.max(1, SK.filtered.length); skillMenuRender(); return true; }
    if (e.key === 'Enter' || e.key === 'Tab') { var s = SK.filtered[SK.idx]; if (s) skillMenuPick(s.name); return true; }
    return false;
  }
  function chatSaveDraftRestore(){}   // DSH 会话的输入草稿不入 localStorage（会话切换频繁，刷新即从持久事件重建）
  function onPaste(e){
    var items = Array.from((e.clipboardData || {}).items || []).filter(function(i){ return i.kind === 'file' && /^image\//.test(i.type); });
    if (!items.length) return;
    e.preventDefault();
    addFiles(items.map(function(i){ return i.getAsFile(); }).filter(Boolean));
  }
  function addFiles(files){
    files.forEach(function(f){
      var isImg = /^image\/(png|jpeg|webp|gif)$/.test(f.type);
      if (isImg && f.size > 8 * 1024 * 1024) { toast('图片超过 8 MB：' + f.name, 'err'); return; }
      if (!isImg && f.size > 18 * 1024 * 1024) { toast('文件超过 18 MB：' + f.name, 'err'); return; }
      var reader = new FileReader();
      reader.onload = function(){
        var data = String(reader.result).split(',')[1] || '';
        V.attachments.push({ type: isImg ? 'image' : 'file', mediaType: f.type, data: data, name: f.name });
        renderAttachments();
      };
      reader.readAsDataURL(f);
    });
  }
  function renderAttachments(){
    var el = document.getElementById('dsh-attach'); if (!el) return;
    el.innerHTML = V.attachments.map(function(a, i){ return '<span class="attach-chip' + (a.type === 'file' ? ' file' : '') + '" title="' + esc(a.name || '') + '">' + (a.type === 'file' ? '<span class="attach-file">' + esc(a.name || '文件') + '</span>' : '<img alt="" src="data:' + esc(a.mediaType) + ';base64,' + a.data + '">') + '<button type="button" data-act="dsh-attach-remove" data-i="' + i + '" aria-label="移除">×</button></span>'; }).join('');
  }
  async function ensureSession(){
    if (V.sessionId) return V.sessionId;
    var id = V.probeId || await Dsh.createSession(V.pendingPreset); V.probeId = null; V.pendingPreset = null;
    history.replaceState(null, '', '#/chat/' + id);
    V.sessionId = id; V.tr = new DshTranscript(id); V.ctxSent = false;
    try {
      if (V.pendingSel) { await Dsh.selectModel(id, V.pendingSel.provider, V.pendingSel.model, V.pendingSel.reasoningEffort); applySelection(V.pendingSel); V.pendingSel = null; }
      if (V.pendingPerm) { var pp = V.pendingPerm; await Dsh.rpc('permissionPresets/set', { request: { sessionId: id, preset: pp } }); patchLocal(id, function(r){ var p = r.projections = r.projections || { values: {} }; p.values = p.values || {}; p.values.permissions = { currentValue: pp }; }); V.pendingPerm = null; refreshPermBtn(); }
    } catch (e) { toast(e.message, 'err'); }
    refreshListDom(); await follow();
    return id;
  }
  V.queue = [];
  function renderQueue(){
    var el = document.getElementById('dsh-queue'); if (!el) return;
    var h = V.queue.map(function(q, i){ return '<div class="q-item"><span class="q-tag">排队中</span><span class="q-text">' + esc(q.text) + '</span><button type="button" data-act="dsh-q-now" data-i="' + i + '">立即插话</button><button type="button" data-act="dsh-q-del" data-i="' + i + '">撤回</button></div>'; }).join('');
    if (el._h !== h) { el.innerHTML = h; el._h = h; }
  }
  async function queueNow(i){
    var q = V.queue[i]; if (!q) return; V.queue.splice(i, 1); renderQueue();
    try { await Dsh.prompt(V.sessionId, [{ type: 'text', text: buildPeriodReminder(currentCtx()) + q.text }], 'steer'); echoUser(q.text, []); } catch (e) { toast(e.message, 'err'); V.queue.splice(i, 0, q); renderQueue(); }
  }
  function queueDel(i){ var q = V.queue[i]; if (!q) return; V.queue.splice(i, 1); renderQueue(); var inp = document.getElementById('chat-input'); if (inp && !inp.value) { inp.value = q.text; chatAutoGrow(); } }
  function flushQueue(){
    renderQueue();
    if (V.queue.length && V.sessionId && !running(V.sessionId) && !V.flushing) { V.flushing = true; var q = V.queue.shift(); V.attachments = q.atts || []; renderQueue(); Promise.resolve(sendPrompt(q.text)).then(function(){ setTimeout(function(){ V.flushing = false; }, 800); }); }
  }
  async function sendPrompt(text){
    var input = document.getElementById('chat-input');
    if (input) input.disabled = true;
    try {
      var id = await ensureSession();
      var content = [];
      var withCtx = false;
      if (text) {
        // P0-8 / P2b：首条消息带完整上下文 + 回答规则；后续追问也带当前账套，避免切账期后 AI 仍按旧月答
        var ctx = V.pendingCtx || currentCtx();
        var outText = sessionHasUser() ? (buildPeriodReminder(ctx) + text) : (buildContextPrefix(ctx) + text);
        content.push({ type: 'text', text: outText });
        withCtx = true;
      }
      var atts = V.attachments; V.attachments = []; renderAttachments();
      for (var ai = 0; ai < atts.length; ai++) {
        var a = atts[ai];
        if (a.type === 'file') {
          var up = await Dsh.rpc('fileUploads/upload', { agentId: id, request: { data: a.data, name: a.name } });
          content.push({ type: 'file', receiptId: up.receiptId });
        } else content.push({ type: 'image', mediaType: a.mediaType, data: a.data, name: a.name });
      }
      // 本地回显：接收后由持久的 user/message 取代（source.rpcId 相同的那条）
      echoUser(text, atts);
      await Dsh.prompt(id, content);
      if (withCtx) { V.ctxSent = true; V.pendingCtx = null; if (Dsh.ledger && Dsh.ledger.mark) Dsh.ledger.mark(id); }
      patchRunning(id, true);
    } catch (e) {
      toast(e.message, 'err');
      if (input) { input.value = text; chatAutoGrow(); }
    } finally { if (input) input.disabled = false; var i = document.getElementById('chat-input'); if (i) i.focus(); }
  }
  function patchRunning(id, v){ var r = Dsh.S.sessions.get(id); if (r) { r.running = v; r.blank = false; r.updatedAt = Date.now(); } refreshModeBtn(); }
  function echoUser(text, atts){
    var inner = document.getElementById('dsh-thread-inner'); if (!inner) return;
    var empty = document.querySelector('#dsh-body .chat-empty, #chat-body .chat-empty'); if (empty) empty.remove();
    var pending = document.getElementById('dsh-pending'); if (pending) pending.innerHTML = '';
    var key = 'echo-' + Date.now();
    inner.insertAdjacentHTML('beforeend', '<div class="blk echo" data-key="' + key + '" data-seq="' + Infinity + '"><div class="msg user pending"><div class="msg-col">' + (atts && atts.length ? '<div class="msg-atts">' + atts.map(function(a){ return a.type === 'file' ? '<span class="msg-file"><span class="msg-file-ic">📎</span><span class="msg-file-name">' + esc(a.name || '文件') + '</span><span class="msg-file-size">' + esc(fmtBytes(a.data ? a.data.length * 3 / 4 : 0)) + '</span></span>' : '<img class="msg-img" alt="" src="data:' + esc(a.mediaType) + ';base64,' + a.data + '">'; }).join('') + '</div>' : '') + (text ? '<div class="bubble">' + esc(text) + '</div>' : '') + '</div></div></div>');
    V.stick = true; scrollBottom(true);
    // 持久 user/message 一到就撤掉回显
    var off = setInterval(function(){ var tr = V.tr; if (!tr) return clearInterval(off); var found = Array.from(tr.events.values()).some(function(ev){ return ev.type === 'user/message'; }); var el = inner.querySelector('[data-key="' + key + '"]'); if (!el) return clearInterval(off); if (found && tr.live.size) { el.remove(); clearInterval(off); } if (!el) clearInterval(off); }, 400);
    setTimeout(function(){ clearInterval(off); var el = inner.querySelector('[data-key="' + key + '"]'); if (el) el.remove(); }, 15000);
  }
  async function newSession(){
    try {
      // 从「今天」等页面一句话提问时先记下来源页面上下文（renderRoute 之后 S.view 会变成 chat）
      var c = currentCtx();
      if (c.view !== 'chat') V.pendingCtx = c;
      var id = await Dsh.createSession(V.pendingPreset); V.pendingPreset = null;
      history.pushState(null, '', '#/chat/' + id);
      await renderRoute();
      var i = document.getElementById('chat-input'); if (i) i.focus();
      return id;
    } catch (e) { V.pendingCtx = null; toast(e.message, 'err'); return null; }
  }
  /* P2b：悬浮助手「继续问 AI」→ 新建账房会话（不复用已有对话），带上下文前缀发送，并切到该会话 */
  async function askWithContext(question, ctx){
    if (!Dsh.connected) { try { toast('AI 暂不可用：操作员还没连接，请稍后再试', 'err'); } catch (e) {} return null; }
    var q = String(question == null ? '' : question).trim();
    if (!q) return null;
    var c = normalizeCtx(ctx);
    try {
      var id = await Dsh.createSession(V.pendingPreset); V.pendingPreset = null;
      V.pendingCtx = c;
      history.pushState(null, '', '#/chat/' + id);
      if (typeof renderRoute === 'function') await renderRoute();
      else { V.sessionId = id; V.tr = new DshTranscript(id); }
      await sendPrompt(q);
      return id;
    } catch (e) {
      V.pendingCtx = null;
      try { toast(e.message || String(e), 'err'); } catch (e2) {}
      return null;
    }
  }
  /* 显式路由到指定内置 Skill 并注入结构化上下文（如 handover_tax_verify） */
  async function askWithSkill(skillName, question, extraCtx){
    if (!Dsh.connected) { try { toast('AI 暂不可用：操作员还没连接，请稍后再试', 'err'); } catch (e) {} return null; }
    var q = String(question == null ? '' : question).trim();
    if (!q) return null;
    var c = normalizeCtx(extraCtx || currentCtx());
    c.skill = skillName;
    c.takeoverContext = extraCtx || null;
    var skillPrefix = '/' + skillName + ' ' + q + (extraCtx ? ('\n\nTakeoverVerificationContext:\n' + JSON.stringify(extraCtx, null, 2)) : '');
    try {
      var id = await Dsh.createSession(V.pendingPreset); V.pendingPreset = null;
      V.pendingCtx = c;
      history.pushState(null, '', '#/chat/' + id);
      if (typeof renderRoute === 'function') await renderRoute();
      else { V.sessionId = id; V.tr = new DshTranscript(id); }
      await sendPrompt(skillPrefix);
      return id;
    } catch (e) {
      V.pendingCtx = null;
      try { toast(e.message || String(e), 'err'); } catch (e2) {}
      return null;
    }
  }
  async function stop(){
    if (!V.sessionId) return;
    var b = document.querySelector('[data-act="dsh-stop"]'); if (b) { b.disabled = true; b.textContent = '正在停止…'; }
    try { await Dsh.cancelSession(V.sessionId); }
    catch (e) { toast(e.message, 'err'); if (b) { b.disabled = false; b.innerHTML = ICONS.stop + '停止'; } }
  }
  function collectAnswers(card){
    var qs = (card.querySelectorAll('.question') && Array.from(card.querySelectorAll('.question'))) || [];
    var answers = qs.map(function(q){ var qid = q.getAttribute('data-qid'); var sel = Array.from(q.querySelectorAll('input:checked')).map(function(i){ return i.value; }).map(function(v){ var o = Number(v); var qEl = q; var opts = qEl.querySelectorAll('.q-opt'); return opts[o] ? opts[o].querySelector('b').textContent : v; }); var cu = q.querySelector('.q-custom'); var custom = cu && cu.value.trim() ? cu.value.trim() : undefined; var a = { id: qid, selected: sel }; if (custom) a.custom = custom; return a; });
    return { answers: answers };
  }

  /* ── 设置页卡片 ── */
  function settingsCard(){
    var st = Dsh.S.status;
    var muxLabel = ({ open: '已连接', connecting: '连接中', reconnecting: '重连中', closed: '已断开', superseded: '被其他窗口接管', idle: '未开始', failed: '失败' })[Dsh.muxState] || Dsh.muxState;
    // P1-8：默认只显示「已连接 / 未连接」；地址、事件流、重连、全部会话都收进「高级」
    var adv = '';
    if (st.connected) {
      adv += '<div class="kv"><span>事件流</span><span class="v">' + esc(muxLabel) + '</span></div>';
      adv += '<div class="kv"><span>DSH 地址</span><span class="v mono">' + esc(st.origin || '') + '</span></div>';
      adv += '<div class="row mt12"><button class="btn sm" data-act="dsh-reconnect" id="dsh-reconnect-btn">重新连接事件流</button></div>';
    } else {
      adv += '<div class="tiny">粘贴 DSH 启动时打印的入口地址（形如 http://127.0.0.1:41790/?token=…）。在「AI 账房」App 里会自动完成，无需手填。</div><div class="form-row" style="display:flex;gap:8px"><input id="dsh-url" class="form-input" placeholder="http://127.0.0.1:41790/?token=…"><button class="btn primary" data-act="dsh-connect" id="dsh-connect-btn">连接</button></div>';
    }
    adv += '<div class="adv-links"><button type="button" class="adv-link" data-act="dsh-all-sessions">查看全部 DSH 会话</button></div>';
    return '<div class="card" id="dsh-card"><h3 class="h3">AI 操作员 <span class="badge ' + (st.connected ? 'jade' : '') + '">' + (st.connected ? '已连接' : '未连接') + '</span></h3>' +
      '<div class="tiny">对话、办税、开票等由操作员完成；入账仍需要你在页面上确认。</div>' +
      '<details class="adv-details"><summary>高级</summary>' + adv + '</details></div>';
  }
  async function connectFromSettings(){
    var i = document.getElementById('dsh-url'), b = document.getElementById('dsh-connect-btn');
    var url = i && i.value.trim(); if (!url) { toast('请粘贴 DSH 入口地址', 'err'); return; }
    if (b) { b.disabled = true; b.textContent = '连接中…'; }
    try { await Dsh.connect(url); toast('已接入 DSH 操作员'); await renderRoute(); }
    catch (e) { toast(e.message, 'err'); if (b) { b.disabled = false; b.textContent = '连接'; } }
  }


  /* 「高级 → 查看全部 DSH 会话」：非账房会话只在这里出现，不混进主列表 */
  function allSessionsHtml(){
    var rows = [];
    Dsh.S.sessions.forEach(function(r){
      if (Dsh.S.archivedIds.has(r.sessionId)) return;
      if (r.origin || r.parentSessionId) return;
      rows.push(r);
    });
    rows.sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); });
    if (!rows.length) return '<div class="pop-title">全部 DSH 会话</div><div class="pop-empty">还没有 DSH 会话</div>';
    return '<div class="pop-title">全部 DSH 会话（含非账房）</div>' + rows.map(function(r){
      var led = Dsh.ledger && Dsh.ledger.has(r.sessionId);
      return '<a class="pop-item conv-pop-item' + (r.sessionId === V.sessionId ? ' selected' : '') + '" href="#/chat/' + esc(r.sessionId) + '"><span class="grow">' + esc(r.title || '新对话') + '</span><span class="adv-tag' + (led ? ' ledger' : '') + '">' + (led ? '账房' : '其他') + '</span></a>';
    }).join('');
  }
  document.addEventListener('click', function(e){
    var b = e.target && e.target.closest && e.target.closest('[data-act="dsh-all-sessions"]');
    if (!b) return;
    e.preventDefault();
    try { if (typeof popOpen === 'function') popOpen(b, allSessionsHtml(), 'all-sessions-pop'); } catch (err) {}
  });

  return {
    view: view, unmount: teardown, newSession: newSession, sendPrompt: sendPrompt, stop: stop, settingsCard: settingsCard, connectFromSettings: connectFromSettings,
    askWithContext: askWithContext, askWithSkill: askWithSkill, buildContextPrefix: buildContextPrefix, buildPeriodReminder: buildPeriodReminder, stripPromptContext: stripPromptContext,
    answer: function(eventId, outcome){ return Dsh.answer(eventId, outcome); },
    listPopHtml: function(){
      var s = Dsh.visibleSessions(); if (!s.length) return '<div class="pop-empty">还没有对话</div>';
      return '<div class="pop-title">历史对话</div>' + s.map(function(x){ return '<a class="pop-item conv-pop-item' + (x.sessionId === V.sessionId ? ' selected' : '') + '" href="#/chat/' + esc(x.sessionId) + '"><span class="grow">' + esc(x.title || '新对话') + '</span>' + (x.running ? '<span class="conv-flag"><span class="dot"></span>运行中</span>' : '') + '<span class="toc-time">' + esc(convTimeLabel(localIso(x.updatedAt))) + '</span></a>'; }).join('');
    },
    currentId: function(){ return V.sessionId; },
    rename: async function(id, title){ await Dsh.renameSession(id, title); },
    archive: async function(id){ await Dsh.archiveSession(id); },
    removeAttachment: function(i){ V.attachments.splice(Number(i), 1); renderAttachments(); },
    collectAnswers: collectAnswers,
    pickSkill: function(name){ skillMenuPick(name); },
    openModelMenu: openModelMenu, pickModel: pickModel, pickEffort: pickEffort, refreshModel: refreshModelBtn,
    openPresetMenu: openPresetMenu, pickPreset: pickPreset,
    openPermMenu: openPermMenu, pickPerm: pickPerm, queueNow: queueNow, queueDel: queueDel, toggleVoice: toggleVoice, refreshComposer: refreshComposerControls,
  };
})();

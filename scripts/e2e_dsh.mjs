// 端到端：网站 ⇄ 账房网关 ⇄ DSH 的服务契约（不经浏览器）。
// 用法：node scripts/e2e_dsh.mjs [http://127.0.0.1:8791] ["提示词"]
// 前置：账房服务已 POST /api/dsh/connect 接入一个运行中的 DSH。
// 验证：mux 握手 → $events ready → session/control baseline → session/create → session/follow 快照
//       → session/prompt → assistant-stream 帧 / 持久事件（user/message、tool/call、tool/result、assistant/message、turn/end）。
const base = process.argv[2] || 'http://127.0.0.1:8791';
const prompt = process.argv[3] || '调用 ai_ledger_status 工具查看账房服务状态，然后用一句话汇报结果。';
const uuid = () => crypto.randomUUID();
const out = (o) => console.log(JSON.stringify(o));

async function rpc(method, args) {
  const res = await fetch(base + '/api/dsh/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args }) });
  const data = await res.json();
  if (data.gatewayError) throw new Error(data.gatewayError);
  if (!data.result || data.result.ok !== true) throw new Error(method + ' 失败：' + JSON.stringify(data.result && data.result.error));
  return data.result.value;
}

const ws = new WebSocket(base.replace(/^http/, 'ws') + '/api/dsh/mux');
const streams = new Map();
const stats = { ready: null, controlBaseline: 0, projections: 0, emits: [], waterfalls: [], snapshot: null, events: [], chunks: { text: 0, reasoning: 0, tool: 0 }, streamFrames: 0, errors: [] };
function open(endpoint, args, onItem) { const id = uuid(); streams.set(id, onItem); ws.send(JSON.stringify({ type: 'open', streamId: id, endpoint, payload: { args } })); return id; }
let followId = null, sessionId = null;
const finished = (resolve) => {
  const ev = stats.events.map((e) => e.type);
  const ok = stats.ready && stats.controlBaseline >= 1 && stats.snapshot && ev.includes('user/message') && ev.includes('turn/end');
  out({ ok, sessionId, followOpened: !!followId, clientId: stats.ready && stats.ready.clientId, controlBaseline: stats.controlBaseline, projections: stats.projections, snapshotRecords: stats.snapshot && stats.snapshot.records.length, eventTypes: ev, chunks: stats.chunks, streamFrames: stats.streamFrames, toolCalls: stats.events.filter((e) => e.type === 'tool/call').map((e) => e.data.name), turnEnd: (stats.events.filter((e) => e.type === 'turn/end').pop() || {}).data, lastAssistantText: (() => { const a = stats.events.filter((e) => e.type === 'assistant/message').pop(); return a ? (a.data.message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').slice(0, 200) : null; })(), waterfalls: stats.waterfalls, errors: stats.errors });
  ws.close(1000, 'done');
  setTimeout(() => process.exit(ok ? 0 : 1), 200);
  resolve();
};
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => { out({ timeout: true }); ws.close(); process.exit(2); }, 240000);
  ws.onopen = async () => {
    try {
      open('$events', {}, (v) => {
        if (v.type === 'ready') { stats.ready = v; }
        else if (v.type === 'waterfall') { stats.waterfalls.push(v.event); out({ waterfall: v }); }
        else if (v.type === 'emit') { stats.emits.push(v.event); if (v.event === 'api-session/status') out({ status: v.args }); }
      });
      open('session/control', {}, (f) => { if (f.type === 'baseline') stats.controlBaseline++; else if (f.type === 'projection') stats.projections++; });
      const created = await rpc('session/create', { request: {} });
      sessionId = created.sessionId;
      out({ created });
      followId = open('session/follow', { request: { address: { kind: 'session', sessionId }, assistantStream: true, activate: true, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } } }, (f) => {
        if (f.type === 'snapshot') { stats.snapshot = f; out({ snapshot: { records: f.records.length, cursor: f.cursor, hasMore: f.hasMore } }); }
        else if (f.type === 'event') { stats.events.push(f.event); out({ event: f.event.type, seq: f.event.seq }); if (f.event.type === 'turn/end') { clearTimeout(timer); finished(resolve); } }
        else if (f.type === 'assistant-stream') { stats.streamFrames++; const fr = f.frame; if (fr.type === 'chunk') { if (fr.chunk.type === 'text-delta') stats.chunks.text++; else if (fr.chunk.type === 'reasoning-delta') stats.chunks.reasoning++; else stats.chunks.tool++; } else out({ stream: fr.type, outcome: fr.outcome }); }
      });
      const accepted = await rpc('session/prompt', { request: { requestId: uuid(), sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }], clientTimeZone: 'Asia/Shanghai' } });
      out({ accepted });
    } catch (e) { stats.errors.push(String(e)); clearTimeout(timer); finished(resolve); }
  };
  ws.onmessage = (ev) => { const f = JSON.parse(ev.data); const h = streams.get(f.streamId); if (f.type === 'item' && h) h(f.value); else if (f.type === 'error') { stats.errors.push(f.error); out({ streamError: f.error }); } else if (f.type === 'end') streams.delete(f.streamId); };
  ws.onclose = (ev) => { out({ closed: ev.code, reason: ev.reason }); clearTimeout(timer); reject(new Error('mux closed ' + ev.code)); };
});

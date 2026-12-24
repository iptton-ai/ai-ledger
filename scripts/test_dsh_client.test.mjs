// static/dsh.js 的单元测试（Node，无浏览器）：转录模型（follow 帧 → 块）与 mux 帧路由。
// 运行：node --test scripts/test_dsh_client.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const sent = [];
class FakeWebSocket {
  static OPEN = 1; static CONNECTING = 0;
  constructor(url) { this.url = url; this.readyState = 0; this.frames = []; FakeWebSocket.last = this; }
  send(s) { sent.push(JSON.parse(s)); }
  close(code, reason) { this.closed = { code, reason }; }
  open() { this.readyState = 1; this.onopen && this.onopen(); }
  frame(f) { this.onmessage({ data: JSON.stringify(f) }); }
}
const sandbox = {
  console, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval, Intl, Date, Math, JSON, Object, Array, Map, Set, String, Number, Error, Promise, RegExp, Infinity,
  location: { protocol: 'http:', host: '127.0.0.1:8790' },
  WebSocket: FakeWebSocket, requestAnimationFrame: (fn) => setTimeout(fn, 0),
  fetch: async () => { throw new Error('no network in tests'); },
  renderMarkdown: (s) => '<p>' + s + '</p>', ICONS: new Proxy({}, { get: (_, k) => '<svg/' + String(k) + '>' }),
  document: { addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }, getElementById() { return null; }, createElement() { return { style: {}, setAttribute() {}, addEventListener() {} }; } },
  navigator: { clipboard: { writeText: async () => {} } },
};
sandbox.window = sandbox; sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(new URL('../static/dsh.js', import.meta.url), 'utf8'), sandbox);
vm.runInContext('globalThis.Dsh = Dsh;', sandbox);   // const 声明的词法全局不挂在 sandbox 对象上
const { Dsh, DshTranscript } = sandbox;

const ev = (type, seq, data) => ({ type, seq, time: 1_700_000_000_000 + seq, data });

test('DshTranscript：持久事件 + 工具配对 + 实时流落盘', () => {
  const tr = new DshTranscript('s1');
  tr.applySnapshot({ type: 'snapshot', header: { id: 's1' }, cursor: 3, hasMore: false, records: [
    { type: 'event', event: ev('user/message', 1, { role: 'user', id: 'm1', content: [{ type: 'text', text: '查状态' }], source: { kind: 'user-rpc', rpcId: 'r1' } }) },
    { type: 'event', event: ev('turn/start', 2, { turn: 1 }) },
    { type: 'event', event: ev('step/start', 3, { turn: 1, step: 1 }) },
  ] });
  assert.equal(tr.blocks().filter((b) => b.kind === 'user').length, 1);
  tr.applyStream({ type: 'start', attemptId: 'a1', revision: 1, startedAfterSeq: 3, turn: 1, step: 1 });
  tr.applyStream({ type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: '想想' } });
  tr.applyStream({ type: 'chunk', attemptId: 'a1', revision: 1, index: 1, chunk: { type: 'text-delta', index: 1, text: '马上查' } });
  tr.applyStream({ type: 'chunk', attemptId: 'a1', revision: 1, index: 1, chunk: { type: 'text-delta', index: 1, text: '。' } }); // 重复 index 忽略
  assert.equal(tr.live.get('a1').text, '马上查');
  assert.ok(tr.blocks().some((b) => b.kind === 'live'), '实时气泡应出现在块里');
  tr.applyEvent(ev('tool/call', 4, { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' }));
  tr.applyEvent(ev('tool/result', 5, { turn: 1, step: 1, message: { role: 'tool', id: 'm2', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'a.txt' }] }, meta: { exitCode: 0 } }));
  assert.equal(tr.tools.get('c1').result, 'a.txt');
  assert.equal(tr.live.size, 1, '工具事件不收起实时气泡');
  tr.applyStream({ type: 'end', attemptId: 'a1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 6 } });
  assert.equal(tr.live.size, 1, 'committed 之后等持久事件到达再收起（避免文字闪断）');
  tr.applyEvent(ev('assistant/message', 6, { turn: 1, step: 1, message: { role: 'assistant', id: 'm3', content: [{ type: 'reasoning', text: '想想' }, { type: 'text', text: '马上查' }], source: { kind: 'model' } }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }));
  assert.equal(tr.live.size, 0, '持久消息到达后收起实时气泡');
  tr.applyEvent(ev('step/end', 7, { turn: 1, step: 1 }));
  tr.applyEvent(ev('turn/end', 8, { turn: 1, reason: { kind: 'completed' } }));
  const blocks = tr.blocks();
  const a = blocks.find((b) => b.kind === 'assistant');
  assert.equal(a.text, '马上查');
  assert.equal(a.tools.length, 1, '工具步骤挂到同一步的回复上');
  const tail = blocks[blocks.length - 1];
  assert.equal(tail.kind, 'turn-end');
  assert.equal(tail.usage.totalTokens, 15);
});

test('DshTranscript：abandoned 的实时流立即收起；注入的上下文不显示原文、连续合并', () => {
  const tr = new DshTranscript('s1');
  tr.applyEvent(ev('user/message', 1, { role: 'user', content: [{ type: 'text', text: '<system-reminder>x' }], source: { kind: 'context' } }));
  tr.applyEvent(ev('user/message', 2, { role: 'user', content: [{ type: 'text', text: '<system-reminder>y' }], source: { kind: 'agent' } }));
  tr.applyEvent(ev('turn/start', 3, { turn: 1 }));
  tr.applyStream({ type: 'start', attemptId: 'a1', revision: 1, startedAfterSeq: 3, turn: 1, step: 1 });
  tr.applyStream({ type: 'end', attemptId: 'a1', revision: 1, index: 0, outcome: { kind: 'abandoned' } });
  assert.equal(tr.live.size, 0);
  const ctx = tr.blocks().filter((b) => b.kind === 'context');
  assert.equal(ctx.length, 1, '连续上下文合并成一条');
  assert.equal(ctx[0].count, 2);
});

test('Mux：open 帧、按 streamId 路由、end/error/cancel、4001 不重连', async () => {
  // 通过 Dsh.S 构造：先伪造已连接状态
  Dsh.S.status = { connected: true, cwd: '/x' };
  {
    // 不走 start()（会打网络），直接拿 Mux：借 openStream 之前需要 S.mux —— 用 start 的失败路径构造
    Dsh.S.mux = null;
    try { Dsh.openStream('a/b', {}, {}); assert.fail('未连接应抛错'); } catch (e) { assert.equal(e.code, 'not-ready'); }
    // 用 connect 失败也不会建 mux；这里手工通过 fetchStatus→start 建 mux：fetch 返回 status
    sandbox.fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith('/status') ? { connected: true, cwd: '/x' } : { result: { ok: true, value: { items: [] } } }) });
    await Dsh.start();
    const ws = FakeWebSocket.last;
    assert.equal(ws.url, 'ws://127.0.0.1:8790/api/dsh/mux');
    ws.open();
    const opens = sent.filter((f) => f.type === 'open');
    assert.deepEqual(opens.map((f) => f.endpoint).sort(), ['$events', 'session/control', 'workspace/follow']);
    assert.deepEqual(opens[0].payload, { args: {} });
    const items = [];
    const st = Dsh.openStream('session/follow', { request: { address: { kind: 'session', sessionId: 's1' } } }, { onItem: (v) => items.push(v), onEnd: () => items.push('end'), onError: (e) => items.push('err:' + e.code) });
    const open = sent[sent.length - 1];
    assert.equal(open.streamId, st.id);
    assert.deepEqual(open.payload, { args: { request: { address: { kind: 'session', sessionId: 's1' } } } });
    ws.frame({ type: 'item', streamId: st.id, value: { type: 'snapshot' } });
    ws.frame({ type: 'item', streamId: 'unknown', value: { ignored: true } });
    ws.frame({ type: 'error', streamId: st.id, error: { code: 'gateway/cancelled', message: 'x', details: {} } });
    assert.deepEqual(items, [{ type: 'snapshot' }, 'err:gateway/cancelled']);
    // $events ready → clientId
    const evOpen = opens.find((f) => f.endpoint === '$events');
    ws.frame({ type: 'item', streamId: evOpen.streamId, value: { type: 'ready', clientId: 'c-1', host: { home: '/h' } } });
    assert.equal(Dsh.S.clientId, 'c-1');
    // waterfall → pending，按 agentId 归属
    ws.frame({ type: 'item', streamId: evOpen.streamId, value: { type: 'waterfall', event: 'approval/request', eventId: 'e1', agentId: 's1', request: { toolName: 'bash', reason: 'escalate' } } });
    assert.equal(Dsh.pendingFor('s1').length, 1);
    assert.equal(Dsh.pendingFor('other').length, 0, 'waterfall 带 agentId，只归发起它的会话');
    ws.frame({ type: 'item', streamId: evOpen.streamId, value: { type: 'cancel', eventId: 'e1' } });
    assert.equal(Dsh.pendingFor('s1').length, 0);
    // control projection → 会话标题
    const ctl = opens.find((f) => f.endpoint === 'session/control');
    ws.frame({ type: 'item', streamId: ctl.streamId, value: { type: 'baseline', value: { projections: { s1: { asOfSeq: 1, values: { title: '旧标题', agentPreset: 'standard' } } } } } });
    assert.equal(Dsh.S.sessions.get('s1').title, '旧标题');
    ws.frame({ type: 'item', streamId: ctl.streamId, value: { type: 'projection', sessionId: 's1', seq: 2, changes: [{ key: 'title', val: '新标题' }] } });
    assert.equal(Dsh.S.sessions.get('s1').title, '新标题');
    // close 4001 → superseded，不重连
    ws.readyState = 3;
    ws.onclose({ code: 4001, reason: 'superseded' });
    assert.equal(Dsh.muxState, 'superseded');
  }
});

const jsonRes = (body) => ({ ok: true, status: 200, json: async () => body });

test('归档会话：workspace/follow 的 archivedSessionIds 过滤 session/list / 增量事件 / 重新拉列表', async () => {
  Dsh.S.status = { connected: true, cwd: '/x' };
  Dsh.S.sessions.clear();
  Dsh.S.archivedIds = new Set();
  Dsh.S.mux = null;
  sent.length = 0;
  const calls = [];
  sandbox.fetch = async (url, init) => {
    if (String(url).endsWith('/api/dsh/rpc')) {
      const b = JSON.parse(init.body); calls.push(b);
      if (b.method === 'session/list') return jsonRes({ result: { ok: true, value: { items: [
        { sessionId: 's1', cwd: '/x', updatedAt: 3 },
        { sessionId: 's2', cwd: '/x', updatedAt: 2 },
        { sessionId: 's3', cwd: '/x', updatedAt: 1 },
      ] } } });
      if (b.method === 'workspace/archiveSession') return jsonRes({ result: { ok: true, value: { archivedSessionIds: ['s2', 's3'] } } });
      if (b.method === 'session/create') return jsonRes({ result: { ok: true, value: { sessionId: 's4', agentPreset: 'ptc' } } });
      if (b.method === 'agentPresets/list') return jsonRes({ result: { ok: true, value: { presets: [{ id: 'standard', isDefault: true }, { id: 'ptc', isDefault: false }] } } });
      if (b.method === 'agentPresets/select') return jsonRes({ result: { ok: true, value: 'ptc' } });
      return jsonRes({ result: { ok: true, value: { items: [] } } });
    }
    return jsonRes({});
  };

  await Dsh.start();
  const ws = FakeWebSocket.last;
  ws.open();
  const opens = sent.filter((f) => f.type === 'open');
  const wsOpen = opens.find((f) => f.endpoint === 'workspace/follow');
  const evOpen = opens.find((f) => f.endpoint === '$events');
  const ctlOpen = opens.find((f) => f.endpoint === 'session/control');

  // 首次拉列表：三个会话都在，尚未收到归档集合
  const visibleIds = () => Array.from(Dsh.visibleSessions(), (s) => s.sessionId).sort();
  assert.deepEqual(visibleIds(), ['s1', 's2', 's3']);

  // workspace/follow 基线把 s2 标为归档 → 立即从会话表与可见列表消失
  ws.frame({ type: 'item', streamId: wsOpen.streamId, value: { type: 'baseline', value: { items: [], archivedSessionIds: ['s2'], pinnedSessionIds: [] } } });
  assert.equal(Dsh.S.sessions.has('s2'), false);
  assert.deepEqual(visibleIds(), ['s1', 's3']);

  // 归档动作的返回值也带完整归档集合；即使事件流还没推帧也应立即隐藏
  await Dsh.archiveSession('s3');
  assert.deepEqual(calls.find((c) => c.method === 'workspace/archiveSession').args, { request: { sessionId: 's3', stopActivity: true } });
  assert.deepEqual([...Dsh.S.archivedIds].sort(), ['s2', 's3']);
  assert.equal(Dsh.S.sessions.has('s3'), false);

  // 重新拉列表（模拟「重进页面」）：session/list 仍返回已归档的两条，必须继续过滤掉
  await Dsh.refreshList();
  assert.deepEqual(visibleIds(), ['s1']);

  // 重连后 control 基线 / 增量 added / workspace 增量 archived 都不能把归档会话带回来
  ws.frame({ type: 'item', streamId: ctlOpen.streamId, value: { type: 'baseline', value: { projections: { s2: { values: { title: '已归档' } }, s1: { values: { title: '保留' } } } } } });
  assert.equal(Dsh.S.sessions.has('s2'), false);
  assert.equal(Dsh.S.sessions.get('s1').title, '保留');
  ws.frame({ type: 'item', streamId: evOpen.streamId, value: { type: 'emit', args: [{ sessionId: 's3', cwd: '/x', updatedAt: 1 }], event: 'api-session/added' } });
  assert.equal(Dsh.S.sessions.has('s3'), false);
  ws.frame({ type: 'item', streamId: wsOpen.streamId, value: { type: 'archived', archivedSessionIds: ['s2'] } });
  assert.deepEqual([...Dsh.S.archivedIds], ['s2']);
  await Dsh.refreshList();
  assert.deepEqual(visibleIds(), ['s1', 's3']);

  // 模式（agent preset）：目录、选择、创建会话时带 agentPreset
  const presets = await Dsh.agentPresets(true);
  assert.deepEqual(presets.map((p) => p.id), ['standard', 'ptc']);
  const got = await Dsh.selectAgentPreset('s1', 'ptc');
  assert.equal(got, 'ptc');
  assert.deepEqual(calls.find((c) => c.method === 'agentPresets/select').args, { agentId: 's1', agentPreset: 'ptc' });
  assert.equal(Dsh.S.sessions.get('s1').agentPreset, 'ptc');
  const newId = await Dsh.createSession('ptc');
  assert.equal(newId, 's4');
  assert.deepEqual(calls.find((c) => c.method === 'session/create').args, { request: { cwd: '/x', agentPreset: 'ptc' } });
  assert.equal(Dsh.S.sessions.get('s4').blank, true);
  assert.equal(Dsh.S.sessions.get('s4').agentPreset, 'ptc');
  Dsh.S.mux.disconnect();
});

test('Dsh.answer：遇到 Remote event result belongs to another Peer 时重建 mux 并用新 clientId 重试成功', async () => {
  Dsh.S.status = { connected: true, cwd: '/x' };
  Dsh.S.pending.clear();
  Dsh.S.clientId = null;
  let attempts = 0;
  const seenClientIds = [];
  sandbox.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (body.method === '$events/result') {
      attempts += 1;
      seenClientIds.push(body.args.clientId);
      if (attempts === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            type: 'server-response',
            result: { ok: false, error: { code: 'gateway/interactions-forbidden', message: 'typert gateway: $events/result: Remote event result belongs to another Peer' } },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ type: 'server-response', result: { ok: true } }) };
    }
    return { ok: true, status: 200, json: async () => ({ type: 'server-response', result: { ok: true, value: { items: [] } } }) };
  };
  Dsh.S.mux = null;
  await Dsh.start();
  const ws1 = FakeWebSocket.last;
  ws1.open();
  const evOpen1 = sent.findLast((f) => f.type === 'open' && f.endpoint === '$events');
  ws1.frame({ type: 'item', streamId: evOpen1.streamId, value: { type: 'ready', clientId: 'client-old', host: { home: '/h' } } });
  ws1.frame({ type: 'item', streamId: evOpen1.streamId, value: { type: 'waterfall', eventId: 'ev-q1', agentId: 's1', event: 'user-questions/request', request: { questions: [] } } });
  assert.equal(Dsh.S.clientId, 'client-old');
  assert.equal(Dsh.S.pending.has('ev-q1'), true);

  const ansPromise = Dsh.answer('ev-q1', { kind: 'result', value: { answers: [] } });
  // 等待首次 RPC 失败并触发 mux.reconnect() 建新 WS
  await new Promise((r) => setTimeout(r, 20));
  const ws2 = FakeWebSocket.last;
  assert.notEqual(ws2, ws1, 'Peer 漂移后应强制新建 mux WebSocket');
  ws2.open();
  const evOpen2 = sent.findLast((f) => f.type === 'open' && f.endpoint === '$events');
  ws2.frame({ type: 'item', streamId: evOpen2.streamId, value: { type: 'ready', clientId: 'client-new', host: { home: '/h' } } });
  await ansPromise;
  assert.deepEqual(seenClientIds, ['client-old', 'client-new']);
  assert.equal(Dsh.S.pending.has('ev-q1'), false);
  Dsh.S.mux.disconnect();
});

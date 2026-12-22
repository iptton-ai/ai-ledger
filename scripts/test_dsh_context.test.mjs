// static/dsh.js 上下文前缀 / 会话隔离 / 隐藏开发控件 单测（Node，无浏览器）
// 运行：node --test scripts/test_dsh_context.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../static/dsh.js', import.meta.url), 'utf8');

function makeLocalStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
  };
}

// 与 scripts/test_dsh_client.test.mjs 同样的 vm 加载方式；额外给一个假 localStorage（浏览器路径）。
function makeSandbox(opts = {}) {
  const calls = [];
  const toasts = [];
  const pushes = [];
  const sandbox = {
    console, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval, Intl, Date, Math, JSON, Object, Array, Map, Set, String, Number, Error, Promise, RegExp, Infinity,
    location: { protocol: 'http:', host: '127.0.0.1:8790', hash: '' },
    history: { pushState(_s, _t, url) { pushes.push(url); }, replaceState(_s, _t, url) { pushes.push(url); } },
    WebSocket: class {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    fetch: async () => { throw new Error('no network in tests'); },
    renderMarkdown: (s) => '<p>' + s + '</p>',
    ICONS: new Proxy({}, { get: (_, k) => '<svg/' + String(k) + '>' }),
    document: { addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }, getElementById() { return null; }, createElement() { return { style: {}, setAttribute() {}, addEventListener() {} }; } },
    navigator: { clipboard: { writeText: async () => {} } },
    toast: (...a) => { toasts.push(a); },
  };
  if (opts.localStorage) sandbox.localStorage = opts.localStorage;
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  vm.runInContext('globalThis.Dsh = Dsh; globalThis.DshChat = DshChat; globalThis.DshTranscript = DshTranscript;', sandbox);
  return { sandbox, calls, toasts, pushes };
}

// 极简 /api/dsh/rpc 假网关：handler 返回 value；未命中返回 {}
function fakeRpc(sandbox, calls, handler) {
  sandbox.fetch = async (url, init) => {
    if (String(url).endsWith('/api/dsh/rpc')) {
      const body = JSON.parse(init.body);
      calls.push(body);
      const value = handler(body.method, body.args || {}, body);
      return { ok: true, status: 200, json: async () => ({ result: { ok: true, value: value === undefined ? {} : value } }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('buildContextPrefix：页面 / 期间 / 数据截至日 / 聚焦对象 / 护栏规则', () => {
  const { sandbox } = makeSandbox();
  const { DshChat } = sandbox;
  const prefix = DshChat.buildContextPrefix({ view: 'tax', period: '2026-11', focus: { label: '本季估算应缴', value: '¥0.00' }, data_through: '2026-11-30' });
  assert.ok(prefix.startsWith('[账房上下文]'), '固定标记在开头（session/search 回填用）');
  assert.ok(prefix.includes('当前页面：税务'));
  assert.ok(prefix.includes('当前账套：2026 年 11 月（2026-11）'));
  assert.ok(prefix.includes('数据截至：2026-11-30（最新已过账凭证日）'));
  assert.ok(prefix.includes('聚焦对象 / 数字：本季估算应缴 · ¥0.00'));
  assert.ok(prefix.includes('零申报'));
  assert.ok(prefix.includes('普票') && prefix.includes('未开票'));
  assert.ok(prefix.includes('tax_due_cents') && prefix.includes('components') && prefix.includes('数据不一致'));
  assert.ok(prefix.includes('按 2026 年 11 月账套'));
  assert.ok(prefix.includes('凭证号') && prefix.includes('政策文号'));
  assert.ok(prefix.includes('估算 ≠ 申报表'));
  assert.ok(prefix.includes('只读问答不写账'));
  assert.ok(prefix.includes('逾期'), '逾期义务不随账期过滤');
  // 前缀 + 问题：问题可被剥回原文（对话气泡不显示整段 prompt）
  const sent = prefix + '这个月要交什么税？';
  assert.equal(DshChat.stripPromptContext(sent), '这个月要交什么税？');
  assert.equal(DshChat.stripPromptContext('普通消息'), '普通消息');
});

test('buildPeriodReminder：后续追问至少带「当前账套：YYYY 年 M 月」', () => {
  const { sandbox } = makeSandbox();
  const { DshChat } = sandbox;
  const r = DshChat.buildPeriodReminder({ view: 'close', period: '2026-11', data_through: '2026-11-30' });
  assert.ok(r.includes('当前账套：2026 年 11 月'));
  assert.ok(r.includes('当前页面：月结'));
  assert.ok(r.includes('零申报'));
  assert.ok(!r.startsWith('[账房上下文]'), '追问不再重复整段首条上下文');
});

test('会话隔离：visibleSessions 只列账房标签会话；createSession 打标；session/search 回填', async () => {
  const ls = makeLocalStorage({ 'ai-ledger-dsh-session-ids': JSON.stringify(['led-1', 'led-other-cwd']) });
  const { sandbox, calls } = makeSandbox({ localStorage: ls });
  const { Dsh } = sandbox;
  Dsh.S.status = { connected: true, cwd: '/x' };
  Dsh.S.sessions.clear();
  Dsh.S.archivedIds = new Set();
  Dsh.S.sessions.set('led-1', { sessionId: 'led-1', cwd: '/x', updatedAt: 3, title: '本月应交哪些税' });
  Dsh.S.sessions.set('other-1', { sessionId: 'other-1', cwd: '/x', updatedAt: 2, title: '查询当前技能列表' });
  Dsh.S.sessions.set('led-other-cwd', { sessionId: 'led-other-cwd', cwd: '/y', updatedAt: 1, title: '别的目录' });
  Dsh.S.sessions.set('sub-1', { sessionId: 'sub-1', cwd: '/x', updatedAt: 4, parentSessionId: 'led-1', title: '子代理' });
  assert.deepEqual(Array.from(Dsh.visibleSessions(), (s) => s.sessionId), ['led-1'], '非账房 / 别的 cwd / 子代理都不进主列表');

  fakeRpc(sandbox, calls, (method) => {
    if (method === 'session/create') return { sessionId: 'led-2', agentPreset: 'standard' };
    if (method === 'session/list') return { items: [] };
    if (method === 'session/search') return { items: [{ sessionId: 'old-led', snippet: '…[账房上下文]…' }] };
    return {};
  });
  await Dsh.createSession('standard');
  assert.deepEqual(JSON.parse(ls.getItem('ai-ledger-dsh-session-ids')).sort(), ['led-1', 'led-2', 'led-other-cwd']);
  assert.ok(Dsh.visibleSessions().some((s) => s.sessionId === 'led-2'));
  assert.ok(!Dsh.visibleSessions().some((s) => s.sessionId === 'other-1'));

  const items = await Dsh.ledger.backfill();
  assert.equal(items.length, 1);
  assert.deepEqual(calls.find((c) => c.method === 'session/search').args, { query: '[账房上下文]' });
  assert.equal(Dsh.ledger.has('old-led'), true);
  assert.ok(JSON.parse(ls.getItem('ai-ledger-dsh-session-ids')).includes('old-led'));
});

test('askWithContext：未连接 toast；新建会话 + 上下文前缀 + 切到 #/chat/<id>；追问带当前账期', async () => {
  const ls = makeLocalStorage();
  const { sandbox, calls, toasts, pushes } = makeSandbox({ localStorage: ls });
  const { Dsh, DshChat } = sandbox;
  Dsh.S.status = { connected: false };
  const none = await DshChat.askWithContext('问题', { period: '2026-11' });
  assert.equal(none, null);
  assert.ok(toasts.some((a) => String(a[0]).includes('AI 暂不可用')));
  assert.equal(calls.length, 0);

  Dsh.S.status = { connected: true, cwd: '/x' };
  const prompts = [];
  let created = 0;
  fakeRpc(sandbox, calls, (method, args) => {
    if (method === 'session/create') { created++; return { sessionId: 's-' + created, agentPreset: 'standard' }; }
    if (method === 'session/list') return { items: [] };
    if (method === 'session/prompt') { prompts.push(args.request); return { accepted: true }; }
    if (method === 'session/search') return { items: [] };
    return {};
  });
  sandbox.S = { view: 'tax', period: '2026-11', dashboard: { data_through: '2026-11-30' } };

  const id = await DshChat.askWithContext('为什么是 ¥0？', { view: 'tax', period: '2026-11', focus: { label: '本季估算应缴', value: '¥0.00' }, data_through: '2026-11-30' });
  assert.equal(id, 's-1');
  assert.equal(prompts.length, 1);
  const text = prompts[0].content.map((c) => c.text || '').join('');
  assert.ok(text.startsWith('[账房上下文]'));
  assert.ok(text.includes('当前页面：税务'));
  assert.ok(text.includes('2026 年 11 月'));
  assert.ok(text.includes('数据截至：2026-11-30'));
  assert.ok(text.includes('本季估算应缴'));
  assert.ok(text.includes('零申报'));
  assert.ok(text.endsWith('为什么是 ¥0？'));
  assert.equal(prompts[0].sessionId, 's-1');
  assert.ok(pushes.includes('#/chat/s-1'));
  assert.deepEqual(JSON.parse(ls.getItem('ai-ledger-dsh-session-ids')), ['s-1']);
  assert.equal(Dsh.visibleSessions().length, 1, '新会话已打账房标签，立刻可见');

  // 追问：账期切到 12 月后带的是新账期；不再重复首条整段上下文
  sandbox.S.period = '2026-12';
  sandbox.S.view = 'chat';
  await DshChat.sendPrompt('那 12 月呢？');
  assert.equal(prompts.length, 2);
  const text2 = prompts[1].content.map((c) => c.text || '').join('');
  assert.ok(text2.includes('当前账套：2026 年 12 月'));
  assert.ok(!text2.startsWith('[账房上下文]'));
  assert.ok(text2.endsWith('那 12 月呢？'));
  assert.equal(prompts[1].sessionId, 's-1', '追问仍在同一会话');
});

test('settingsCard：默认只露「已连接/未连接」，地址 / 事件流 / 重连进「高级」details', () => {
  const { sandbox } = makeSandbox();
  const { Dsh, DshChat } = sandbox;
  Dsh.S.status = { connected: true, cwd: '/x', origin: 'http://127.0.0.1:55406/?token=secret' };
  Dsh.S.mux = { state: 'open' };
  const html = DshChat.settingsCard();
  assert.ok(html.includes('已连接'));
  assert.ok(html.includes('<details class="adv-details"><summary>高级</summary>'));
  const head = html.slice(0, html.indexOf('<details'));
  assert.ok(!head.includes('55406'), 'DSH 地址默认不露');
  assert.ok(!head.includes('事件流'));
  assert.ok(html.includes('重新连接事件流'));
  assert.ok(html.indexOf('55406') > html.indexOf('<details'));
  Dsh.S.status = { connected: false };
  const dis = DshChat.settingsCard();
  assert.ok(dis.includes('未连接'));
  assert.ok(dis.indexOf('dsh-url') > dis.indexOf('<details'), '连接输入框也收在高级里');
});

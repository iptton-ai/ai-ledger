'use strict';

/* ───────────────────────── helpers ───────────────────────── */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmt(cents){ const n = Number(cents || 0); const neg = n < 0; const a = Math.abs(n); const yuan = Math.floor(a / 100); const fen = String(a % 100).padStart(2, '0'); return (neg ? '-' : '') + '¥' + yuan.toLocaleString('en-US') + '.' + fen; }
function fmtSigned(cents){ const n = Number(cents || 0); return (n > 0 ? '+' : '') + fmt(n); }
function periodLabel(p){ if(!p) return ''; const parts = p.split('-'); return parts[0] + ' 年 ' + Number(parts[1]) + ' 月'; }
function confLabel(c){ return {high:'高', medium:'中', low:'低'}[c] || c || '—'; }
function statusLabel(s){ return {needs_info:'需要补充', ready:'待确认', risky:'有风险待确认', blocked:'已拦截', posted:'已入账', rejected:'已拒绝', superseded:'已取代'}[s] || s; }
function voucherBadge(s){ if (s === 'posted') return '<span class="badge jade">已过账</span>'; if (s === 'reversed') return '<span class="badge">已冲销</span>'; return '<span class="badge">' + esc(s) + '</span>'; }
function proposalBadge(s){ const cls = s === 'posted' ? 'jade' : (s === 'blocked' ? 'red' : (s === 'needs_info' || s === 'risky' ? 'amber' : '')); return '<span class="badge ' + cls + '">' + esc(statusLabel(s)) + '</span>'; }
function greeting(){ const h = new Date().getHours(); if (h < 11) return '早上好'; if (h < 13) return '中午好'; if (h < 18) return '下午好'; return '晚上好'; }
function policyById(id){ return (S.policies || []).find(p => p.id === id); }

const ICONS = {
  today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13l2-8h12l2 8v6H4z"/><path d="M4 13h5l1 2h4l1-2h5"/></svg>',
  ledger: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3z"/><path d="M5 17a3 3 0 013-3h11"/></svg>',
  reports: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 20V10M12 20V4M19 20v-7"/></svg>',
  tax: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M4 10h16M12 3l8 5H4zM6 10v11M10 10v11M14 10v11M18 10v11"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 01-8 8H4l2.3-3A8 8 0 1121 12z"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3h.1a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9v.1a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>'
};

const NAV = [
  {key:'today', label:'今天', href:'#/today', icon:'today'},
  {key:'inbox', label:'收件箱', href:'#/inbox', icon:'inbox'},
  {key:'ledger', label:'账本', href:'#/ledger', icon:'ledger'},
  {key:'reports', label:'报表', href:'#/reports', icon:'reports'},
  {key:'tax', label:'税务', href:'#/tax', icon:'tax'},
  {key:'close', label:'月结', href:'#/close', icon:'close'},
  {key:'chat', label:'对话', href:'#/chat', icon:'chat'},
  {key:'settings', label:'设置', href:'#/settings', icon:'settings'}
];

const S = {
  boot: null, period: null, view: 'today', param: '',
  accounts: new Map(), policies: [], dashboard: null,
  reportTab: 'pl', ledgerFilter: 'all', taxOverride: {special:0, unissued:0},
  chatDetail: null, conversations: [], vouchers: [], statements: null, tax: null
};

/* ───────────────────────── api / ui primitives ───────────────────────── */
async function api(path, opts){
  opts = opts || {};
  const init = { method: opts.method || 'GET', headers: {'Content-Type':'application/json'} };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch(e) {}
  if (!res.ok) { const err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status)); err.code = data && data.code; throw err; }
  return data;
}
function toast(msg, kind){
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : '');
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 3600);
}
function openModal(html, wide){
  $('#modal-root').innerHTML = '<div class="modal-mask" data-modal-mask><div class="modal ' + (wide ? 'wide' : '') + '"><button class="modal-close" data-act="close-modal">×</button>' + html + '</div></div>';
}
function closeModal(){ $('#modal-root').innerHTML = ''; }

/* ───────────────────────── boot / nav ───────────────────────── */
function buildNav(){
  $('#nav').innerHTML = NAV.map(n => '<a class="nav-item" data-view="' + n.key + '" href="' + n.href + '">' + ICONS[n.icon] + '<span>' + n.label + '</span><span class="nav-badge hidden" data-badge="' + n.key + '"></span></a>').join('');
}
function updateNavBadge(){
  const b = $('[data-badge="chat"]');
  if (!b) return;
  const n = S.dashboard ? S.dashboard.pending_count : 0;
  if (n > 0) { b.textContent = n; b.classList.remove('hidden'); } else { b.classList.add('hidden'); }
}
function buildPeriodSelect(){
  const sel = $('#period-select');
  sel.innerHTML = (S.boot.periods || []).map(p => '<option value="' + p.period + '">' + periodLabel(p.period) + (p.status === 'closed' ? ' · 已结账' : '') + '</option>').join('');
  sel.value = S.period;
  sel.onchange = () => { S.period = sel.value; localStorage.setItem('ai-ledger-period', S.period); S.taxOverride = {special:0, unissued:0}; renderRoute(); };
}
function buildSideFoot(){
  const c = S.boot.company;
  $('#side-foot').innerHTML = '<b>' + esc(c.name) + '</b>' + (c.taxpayer_type === 'small_scale' ? '小规模纳税人' : esc(c.taxpayer_type)) + ' · ' + periodLabel(S.period) + '<br><span style="opacity:.7">' + esc(S.boot.ai.prompt_version) + '</span>';
}
async function loadPolicies(){
  try { const p = await api('/api/policies'); S.policies = p.policies || []; } catch(e) { S.policies = []; }
}
async function boot(){
  try {
    S.boot = await api('/api/bootstrap');
    S.period = localStorage.getItem('ai-ledger-period') || S.boot.period;
    if (!(S.boot.periods || []).some(p => p.period === S.period)) S.period = S.boot.period;
    (S.boot.accounts || []).forEach(a => S.accounts.set(a.code, a));
    buildNav(); buildPeriodSelect(); buildSideFoot();
    (function(){ const p = S.boot.today.split('-'); const d = new Date(S.boot.today + 'T00:00:00'); const wd = ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()]; $('#page-date').textContent = p[0] + ' 年 ' + Number(p[1]) + ' 月 ' + Number(p[2]) + ' 日 · ' + wd; })();
    $('#ai-mode-chip').textContent = S.boot.ai.mode === 'llm' ? ('模型 · ' + S.boot.ai.model) : '离线规则引擎';
    $('#ai-mode-chip').title = S.boot.ai.mode === 'llm' ? ('Prompt ' + S.boot.ai.prompt_version + ' · ' + S.boot.ai.prompt_hash.slice(0,12)) : '未配置 AI_LEDGER_LLM_*：由本地规则引擎按同一套工具与护栏生成提案';
    window.addEventListener('hashchange', renderRoute);
    await loadPolicies();
    await renderRoute();
  } catch(e) {
    $('#view').innerHTML = '<div class="card">加载失败：' + esc(e.message) + '</div>';
  }
}

/* ───────────────────────── router ───────────────────────── */
async function renderRoute(){
  const h = (location.hash || '#/today').replace(/^#\/?/, '');
  const segs = h.split('/');
  const view = segs[0] || 'today';
  const param = segs.slice(1).join('/');
  S.view = view; S.param = param;
  $$('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.view === view));
  const titles = {today:'今天', inbox:'收件箱', ledger:'账本', reports:'报表', tax:'税务', close:'月结', chat:'对话', settings:'设置'};
  $('#page-title').textContent = titles[view] || '今天';
  buildSideFoot();
  const root = $('#view');
  root.innerHTML = '<div class="loading">正在加载…</div>';
  try {
    if (view === 'today') await viewToday(root);
    else if (view === 'inbox') await viewInbox(root);
    else if (view === 'ledger') await viewLedger(root);
    else if (view === 'reports') await viewReports(root);
    else if (view === 'tax') await viewTax(root);
    else if (view === 'close') await viewClose(root);
    else if (view === 'chat') await viewChat(root, param);
    else if (view === 'settings') await viewSettings(root);
    else { location.hash = '#/today'; return; }
  } catch(e) {
    root.innerHTML = '<div class="card"><b>出错了：</b>' + esc(e.message) + '<div class="mt12"><button class="btn" onclick="location.reload()">刷新重试</button></div></div>';
  }
}

/* ───────────────────────── 今天 ───────────────────────── */
async function viewToday(root){
  const d = await api('/api/dashboard?period=' + S.period);
  S.dashboard = d; updateNavBadge();
  const delta = d.month_profit_cents - d.prev_month_profit_cents;
  let deltaTxt = '本月暂无新凭证';
  if (d.month_profit_cents !== 0 || d.prev_month_profit_cents !== 0) deltaTxt = '比上月' + (delta >= 0 ? '多赚 ' : '少赚 ') + fmt(Math.abs(delta));
  const next = d.next_obligation;
  const nextTxt = next ? ('下一笔 ' + esc(next.due_at) + ' · ' + esc(next.title)) : '暂无待办';
  const pending = d.pending_proposals || [];
  const pendingHtml = pending.length ? pending.map(p => '<div class="card decide-row"><div class="decide-main"><div class="decide-title">' + esc(p.title) + '</div><div class="decide-sub">' + esc(p.summary || '') + ' · 置信度 ' + confLabel(p.confidence) + ' · ' + statusLabel(p.status) + '</div></div><button class="btn primary" data-act="open-proposal" data-id="' + esc(p.id) + '">看提案</button></div>').join('') : '<div class="card empty">今天没有待你确认的事。说一句话，或把发票拖进来。</div>';
  root.innerHTML = '<h1 class="h1">' + greeting() + '，今天有 ' + d.pending_count + ' 件事要你决定</h1>' +
    '<div class="quick-wrap"><input id="quick-input" placeholder="说一句话，或把发票拖进来…" autocomplete="off"><button class="send-btn" id="quick-send" title="发送">↑</button></div>' +
    '<div class="chips">' + ['华为云 12 月发票，帮我记一下','这个月要交什么税？','帮我月结','12 月工资还是 5000'].map(t => '<button class="chip" data-act="quick" data-text="' + esc(t) + '">' + esc(t) + '</button>').join('') + '</div>' +
    '<div class="stat-grid">' +
      '<div class="card stat"><div class="stat-top"><span>账上还有</span><a class="link" href="#/reports">为什么</a></div><div class="num">' + fmt(d.cash_cents) + '</div><div class="stat-sub">银行存款 + 现金 · 截至 ' + esc(d.as_of) + '</div></div>' +
      '<div class="card stat"><div class="stat-top"><span>这个月赚了多少</span><a class="link" href="#/reports">为什么</a></div><div class="num">' + fmt(d.month_profit_cents) + '</div><div class="stat-sub">' + deltaTxt + '</div></div>' +
      '<div class="card stat"><div class="stat-top"><span>这个月要交多少税</span><a class="link" href="#/tax">为什么</a></div><div class="num">' + fmt(d.tax_due_cents) + '</div><div class="stat-sub">' + nextTxt + '</div></div>' +
    '</div>' +
    '<h2 class="h2">今天要你决定</h2>' + pendingHtml +
    '<div class="card briefing mt24"><div class="brief-label">每日简报</div><p>' + esc(d.briefing) + '</p></div>' +
    '<div class="section-row"><h2>最近入账</h2><a class="small" href="#/ledger/all">查看全部 ' + d.posted_count + ' 张凭证 →</a></div>' + voucherTable(d.recent_vouchers);
  const input = $('#quick-input');
  const send = async () => { const v = input.value.trim(); if (!v) return; input.value = ''; await quickSend(v); };
  $('#quick-send').addEventListener('click', send);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
}

async function quickSend(text){
  try {
    toast('账房正在核对…');
    const r = await api('/api/chat', { method:'POST', body:{ message:text, period:S.period } });
    if (S.view === 'chat' && S.param === r.conversation_id) { await renderRoute(); } else { location.hash = '#/chat/' + r.conversation_id; }
  } catch(e) { toast(e.message, 'err'); }
}

function voucherTable(vs){
  if (!vs || !vs.length) return '<div class="card empty">这个期间还没有凭证。<a href="#/ledger/all">查看全部期间 →</a></div>';
  return '<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>凭证号</th><th>摘要</th><th>科目与账户</th><th class="right">金额</th><th>状态</th></tr></thead><tbody>' +
    vs.map(v => {
      const amt = (v.lines || []).reduce((s,l) => s + (l.debit_cents || 0), 0);
      const accts = (v.lines || []).map(l => l.account_name).filter((x,i,a) => a.indexOf(x) === i).slice(0,2).join(' · ');
      return '<tr class="clickable" data-act="open-voucher" data-id="' + esc(v.id) + '"><td class="num">' + esc((v.date || '').slice(5)) + '</td><td class="mono">' + esc(v.no) + '</td><td>' + esc(v.summary) + '</td><td class="muted">' + esc(accts) + '</td><td class="right num">' + fmt(amt) + '</td><td>' + voucherBadge(v.status) + '</td></tr>';
    }).join('') + '</tbody></table></div>';
}

/* ───────────────────────── 收件箱 ───────────────────────── */
async function viewInbox(root){
  const inv = await api('/api/invoices');
  const props = await api('/api/proposals');
  const invoices = inv.invoices || [];
  const proposals = props.proposals || [];
  const open = proposals.filter(p => ['ready','needs_info','risky','blocked'].includes(p.status));
  const done = proposals.filter(p => ['posted','rejected'].includes(p.status)).slice(0,10);
  const invHtml = invoices.length ? invoices.map(invoiceCard).join('') : '<div class="card empty">还没有发票。把数电票拖进来，或直接说一句话。</div>';
  root.innerHTML = '<h1 class="h1">收件箱</h1>' +
    '<div class="card" style="border-style:dashed;text-align:center;padding:26px 20px"><div class="strong">把数电票 / 银行流水 / 工资表拖到这里</div><div class="tiny mt8">V1 已支持：数电票（演示票据）· 一句话入账 · 工资表参数。文件上传解析在 V1.1 接入。</div><div class="chips" style="justify-content:center;margin-bottom:0"><button class="chip" data-act="quick" data-text="华为云 12 月发票，帮我记一下">华为云 12 月发票，帮我记一下</button><button class="chip" data-act="quick" data-text="12 月工资还是 5000">12 月工资还是 5000</button></div></div>' +
    '<div class="section-row"><h2>发票</h2><span class="tiny">' + invoices.length + ' 张 · 未联网查验的标注为「未查验」</span></div><div class="stack">' + invHtml + '</div>' +
    '<div class="section-row"><h2>待确认提案</h2><span class="tiny">' + open.length + ' 个</span></div>' + (open.length ? open.map(p => proposalCard(p)).join('') : '<div class="card empty">没有待确认的提案。</div>') +
    (done.length ? '<div class="section-row"><h2>已处理</h2></div>' + done.map(p => proposalCard(p)).join('') : '');
}
function invoiceCard(x){
  const noFmt = (x.invoice_no || '').replace(/(.{4})/g, '$1 ').trim();
  const st = x.status === 'posted' ? '<span class="badge jade">已入账</span>' : (x.proposal_id ? '<span class="badge amber">待确认提案</span>' : '<span class="badge">待处理</span>');
  const verify = x.verify_status === 'verified' ? '<span class="badge jade">已查验</span>' : '<span class="badge">未联网查验</span>';
  const action = x.status === 'posted' ? '<a class="btn" href="#/ledger/' + esc(x.voucher_id) + '">看凭证</a>' : (x.proposal_id ? '<button class="btn primary" data-act="open-proposal" data-id="' + esc(x.proposal_id) + '">看提案</button>' : '<button class="btn" data-act="quick" data-text="发票 ' + esc(x.invoice_no) + ' 帮我记一下">生成提案</button>');
  return '<div class="card" style="display:flex;justify-content:space-between;gap:16px;align-items:center"><div><div class="strong">' + esc(x.seller) + ' · ' + fmt(x.total_cents) + '</div><div class="tiny mt8">' + esc(x.invoice_type) + ' · ' + esc(x.invoice_date) + ' · 号码 ' + esc(noFmt) + '</div><div class="tiny">购买方 ' + esc(x.buyer) + (x.buyer_tax_no ? ' · ' + esc(x.buyer_tax_no) : '') + ' · 金额 ' + fmt(x.amount_cents) + ' + 税额 ' + fmt(x.tax_cents) + ' = ' + fmt(x.total_cents) + '</div></div><div class="row">' + verify + st + action + '</div></div>';
}

/* ───────────────────────── 账本 ───────────────────────── */
async function viewLedger(root){
  const allPeriods = S.param === 'all';
  const data = await api(allPeriods ? '/api/vouchers?limit=500' : '/api/vouchers?period=' + S.period + '&limit=500');
  const all = data.vouchers || [];
  S.vouchers = all;
  const filter = S.ledgerFilter || 'all';
  const list = filter === 'all' ? all : all.filter(v => v.status === filter);
  const posted = all.filter(v => v.status === 'posted').length, reversed = all.filter(v => v.status === 'reversed').length;
  root.innerHTML = '<h1 class="h1">账本</h1>' +
    '<div class="row between" style="margin-bottom:12px"><div class="row">' +
      (allPeriods ? '<a class="chip" href="#/ledger">只看本期</a>' : '<a class="chip" href="#/ledger/all">全部期间</a>') +
      '<button class="chip ' + (filter === 'all' ? 'active' : '') + '" data-act="ledger-filter" data-filter="all">全部 ' + all.length + '</button>' +
      '<button class="chip ' + (filter === 'posted' ? 'active' : '') + '" data-act="ledger-filter" data-filter="posted">已过账 ' + posted + '</button>' +
      '<button class="chip ' + (filter === 'reversed' ? 'active' : '') + '" data-act="ledger-filter" data-filter="reversed">已冲销 ' + reversed + '</button>' +
    '</div><div class="tiny">已过账不可改；只能冲销 + 更正 · 审计链可验证</div></div>' + voucherTable(list);
}

async function openVoucherModal(id){
  try {
    const d = await api('/api/vouchers/' + id);
    const v = d.voucher;
    const evHtml = (v.evidence || []).map(e => '<span class="ev-chip">' + esc(typeof e === 'string' ? e : (e.note || e.type || JSON.stringify(e))) + '</span>').join('');
    const lines = v.lines.map(l => '<tr><td>' + esc(l.account) + ' ' + esc(l.account_name) + '</td><td class="right num">' + (l.debit_cents ? fmt(l.debit_cents) : '') + '</td><td class="right num">' + (l.credit_cents ? fmt(l.credit_cents) : '') + '</td></tr>').join('');
    const evts = (d.events || []).map(e => '<div class="tiny">' + esc(e.at) + ' · ' + esc(e.actor) + ' · ' + esc(e.action) + '</div>').join('');
    openModal('<div class="row between" style="margin-bottom:6px"><h3>' + esc(v.no) + '</h3>' + voucherBadge(v.status) + '</div>' +
      '<div class="muted small">' + esc(v.date) + ' · 来源 ' + esc(v.source) + '</div>' +
      '<div class="mt12 strong" style="font-size:16px">' + esc(v.summary) + '</div>' +
      '<div class="table-wrap mt12"><table class="table"><thead><tr><th>科目</th><th class="right">借方</th><th class="right">贷方</th></tr></thead><tbody>' + lines + '</tbody></table></div>' +
      '<div class="mt12 small"><span class="muted">依据：</span>' + (evHtml || '<span class="muted">无</span>') + '</div>' +
      '<div class="mt12">' + evts + '</div>' +
      '<div class="row mt16">' + (v.status === 'posted' ? '<button class="btn danger" data-act="reverse-voucher" data-id="' + esc(v.id) + '">冲销这张凭证</button>' : '') + (v.reversed_by ? '<button class="btn" data-act="open-voucher" data-id="' + esc(v.reversed_by) + '">查看冲销凭证</button>' : '') + '<button class="btn ghost" data-act="close-modal">关闭</button></div>', true);
  } catch(e) { toast(e.message, 'err'); }
}

/* ───────────────────────── 报表 ───────────────────────── */
function plRow(name, cents, strong){ return '<tr' + (strong ? ' style="font-weight:600"' : '') + '><td>' + name + '</td><td class="right num">' + fmt(cents) + '</td></tr>'; }
async function viewReports(root){
  const st = await api('/api/statements?period=' + S.period);
  S.statements = st;
  const is = st.income_statement, bs = st.balance_sheet, tb = st.trial_balance, cf = st.cash_flow, prev = st.prev_income_statement;
  let explain = '上月无数据，无法比较。';
  if (prev) {
    const fields = [['营业收入','revenue_cents'],['营业成本','operating_cost_cents'],['管理费用','admin_expense_cents'],['财务费用','finance_expense_cents'],['销售费用','selling_expense_cents'],['税金及附加','taxes_and_surcharges_cents']];
    const diffs = fields.map(f => ({n:f[0], d: is[f[1]] - prev[f[1]]})).filter(x => x.d !== 0).sort((a,b) => Math.abs(b.d) - Math.abs(a.d)).slice(0,3);
    explain = diffs.length ? '较上月：' + diffs.map(x => x.n + ' ' + fmtSigned(x.d)).join('、') + '。' : '本月与上月各科目无变化。';
  }
  const tab = S.reportTab || 'pl';
  let panel = '';
  if (tab === 'pl') {
    panel = '<div class="table-wrap"><table class="table"><thead><tr><th>项目（会小企 02 表口径）</th><th class="right">本月金额</th></tr></thead><tbody>' +
      plRow('一、营业收入', is.operating_revenue_cents, true) + plRow('减：营业成本', is.operating_cost_cents) + plRow('税金及附加', is.taxes_and_surcharges_cents) + plRow('销售费用', is.selling_expense_cents) + plRow('管理费用', is.admin_expense_cents) + plRow('财务费用', is.finance_expense_cents) +
      plRow('二、营业利润', is.operating_profit_cents, true) + plRow('加：营业外收入', is.non_operating_income_cents) + plRow('减：营业外支出', is.non_operating_expense_cents) + plRow('三、利润总额', is.total_profit_cents, true) + plRow('减：所得税费用', is.income_tax_expense_cents) + plRow('四、净利润', is.net_profit_cents, true) +
      '</tbody></table></div>' +
      '<details class="fold mt12"><summary>按科目明细（收入 ' + is.revenue_lines.length + ' 项 / 费用 ' + is.expense_lines.length + ' 项）</summary><div class="card mt8"><div class="row" style="gap:24px;align-items:flex-start"><div class="grow"><div class="tiny">收入</div>' + (is.revenue_lines.length ? is.revenue_lines.map(l => '<div class="kv"><span>' + esc(l.code) + ' ' + esc(l.name) + '</span><span class="v">' + fmt(l.amount_cents) + '</span></div>').join('') : '<div class="tiny">无</div>') + '</div><div class="grow"><div class="tiny">费用</div>' + (is.expense_lines.length ? is.expense_lines.map(l => '<div class="kv"><span>' + esc(l.code) + ' ' + esc(l.name) + '</span><span class="v">' + fmt(l.amount_cents) + '</span></div>').join('') : '<div class="tiny">无</div>') + '</div></div></div></details>';
  } else if (tab === 'bs') {
    const list = arr => arr.map(l => '<div class="kv"><span>' + esc(l.code) + ' ' + esc(l.name) + '</span><span class="v">' + fmt(l.amount_cents) + '</span></div>').join('');
    panel = '<div class="grid-2" style="grid-template-columns:1fr 1fr"><div class="card"><h3 class="h3">资产</h3>' + list(bs.assets) + '<div class="kv" style="font-weight:700"><span>资产总计</span><span class="v">' + fmt(bs.asset_total_cents) + '</span></div></div>' +
      '<div class="card"><h3 class="h3">负债和所有者权益</h3>' + list(bs.liabilities) + '<div class="kv" style="font-weight:700"><span>负债合计</span><span class="v">' + fmt(bs.liability_total_cents) + '</span></div>' + list(bs.equity) + '<div class="kv"><span>本年利润（计算）</span><span class="v">' + fmt(bs.current_year_profit_cents) + '</span></div><div class="kv" style="font-weight:700"><span>所有者权益合计</span><span class="v">' + fmt(bs.equity_total_cents) + '</span></div><div class="kv" style="font-weight:700"><span>负债和所有者权益总计</span><span class="v">' + fmt(bs.liability_total_cents + bs.equity_total_cents) + '</span></div></div></div>' +
      '<div class="row mt12"><span class="badge ' + (bs.balanced ? 'jade' : 'red') + '">' + (bs.balanced ? '资产负债表平衡' : '资产负债表不平衡') + '</span><span class="tiny">资产 = 负债 + 所有者权益（含本年利润）</span></div>';
  } else if (tab === 'tb') {
    panel = '<div class="card"><div class="row between"><div>借方合计 <b class="num">' + fmt(tb.total_debit_cents) + '</b> · 贷方合计 <b class="num">' + fmt(tb.total_credit_cents) + '</b></div><span class="badge ' + (tb.balanced ? 'jade' : 'red') + '">' + (tb.balanced ? '试算平衡' : '不平衡') + '</span></div></div>' +
      '<div class="table-wrap mt12"><table class="table"><thead><tr><th>科目</th><th class="right">借方发生额</th><th class="right">贷方发生额</th><th class="right">余额（借−贷）</th></tr></thead><tbody>' + tb.rows.map(r => '<tr><td>' + esc(r.code) + ' ' + esc(r.name) + '</td><td class="right num">' + fmt(r.debit_cents) + '</td><td class="right num">' + fmt(r.credit_cents) + '</td><td class="right num">' + fmt(r.balance_cents) + '</td></tr>').join('') + '</tbody></table></div>';
  } else {
    panel = '<div class="card"><div class="row" style="gap:28px"><div><div class="tiny">现金流入</div><div class="strong num">' + fmt(cf.inflows_cents) + '</div></div><div><div class="tiny">现金流出</div><div class="strong num">' + fmt(cf.outflows_cents) + '</div></div><div><div class="tiny">净流量</div><div class="strong num">' + fmt(cf.net_cents) + '</div></div></div></div>' +
      (cf.rows.length ? '<div class="table-wrap mt12"><table class="table"><thead><tr><th>类别（对方科目）</th><th>方向</th><th class="right">金额</th></tr></thead><tbody>' + cf.rows.map(r => '<tr><td>' + esc(r.category) + '</td><td>' + (r.direction === 'in' ? '<span class="badge jade">流入</span>' : '<span class="badge">流出</span>') + '</td><td class="right num">' + fmt(r.amount_cents) + '</td></tr>').join('') + '</tbody></table></div>' : '<div class="card empty mt12">本期没有现金类科目变动。</div>');
  }
  const tabs = [['pl','利润表'],['bs','资产负债表'],['tb','试算平衡'],['cf','现金流量表']].map(t => '<button class="tab ' + (tab === t[0] ? 'active' : '') + '" data-act="report-tab" data-tab="' + t[0] + '">' + t[1] + '</button>').join('');
  root.innerHTML = '<h1 class="h1">报表</h1>' +
    '<div class="card"><div class="row between"><div><div class="tiny">' + periodLabel(S.period) + ' · 小企业会计准则</div><div style="font-size:21px;font-weight:700;margin-top:4px">本月净利润 ' + fmt(is.net_profit_cents) + '</div></div><div class="right"><div class="tiny">本年累计净利润</div><div class="strong num" style="font-size:18px">' + fmt(st.ytd_net_profit_cents) + '</div></div></div><div class="divider"></div><div class="small"><span class="badge jade">AI 解释</span> <span class="muted">' + esc(explain) + '</span></div></div>' +
    '<div class="tabbar">' + tabs + '</div><div class="panel">' + panel + '</div>';
}

/* ───────────────────────── 税务 ───────────────────────── */
function obligationRow(o){
  const stLabel = {pending:'待办', doing:'进行中', done:'已完成', skipped:'已跳过'}[o.status] || o.status;
  const cls = o.status === 'done' ? 'jade' : (o.status === 'skipped' ? '' : 'amber');
  const btn = o.status === 'done' ? '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="pending">重新打开</button>' : '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="done">标记完成</button>';
  return '<div class="ob-row"><div class="decide-main"><div class="ob-title">' + esc(o.title) + ' <span class="badge ' + cls + '">' + stLabel + '</span></div><div class="ob-detail">截止 ' + esc(o.due_at) + ' · ' + esc(o.system || '') + ' · ' + esc(o.detail || '') + (o.note ? ' · ' + esc(o.note.slice(0,80)) : '') + '</div></div><div>' + btn + '</div></div>';
}
async function viewTax(root){
  let q = '/api/tax/summary?period=' + S.period;
  if (S.taxOverride.special) q += '&special_cents=' + S.taxOverride.special;
  if (S.taxOverride.unissued) q += '&unissued_cents=' + S.taxOverride.unissued;
  const t = await api(q);
  S.tax = t;
  const vat = t.vat;
  const ob = t.obligations || [];
  const current = ob.filter(o => !['done','skipped'].includes(o.status));
  const past = ob.filter(o => ['done','skipped'].includes(o.status));
  const next = current[0];
  const nextTxt = next ? ('下一笔：' + esc(next.title) + ' · 截止 ' + esc(next.due_at)) : '暂无待办';
  const pols = t.policies || [];
  root.innerHTML = '<h1 class="h1">税务</h1><div class="sub" style="margin:-8px 0 14px">' + esc(S.boot.company.region) + ' · 小规模纳税人 · ' + periodLabel(S.period) + ' · 按季申报</div>' +
    '<div class="grid-2"><div>' +
      '<div class="card tax-big"><div class="tiny">这个月要交多少税（' + esc(t.quarter) + ' 估算）</div><div class="num">' + fmt(t.tax_due_cents) + '</div><div class="small muted">按已录入数据估算 · ' + nextTxt + '</div></div>' +
      '<h2 class="h2">本月要做的事</h2><div class="ob-list">' + (current.length ? current.map(obligationRow).join('') : '<div class="empty">本月没有待办义务。</div>') + '</div>' +
      '<h2 class="h2">上期回执</h2><div class="ob-list">' + (past.length ? past.map(obligationRow).join('') : '<div class="empty">暂无已完成记录。</div>') + '</div>' +
    '</div><div>' +
      '<div class="card"><h3 class="h3">已核定税种</h3>' +
        '<div class="kv"><span>增值税 · 小规模 · 按季</span><span class="v tiny">1%</span></div>' +
        '<div class="kv"><span>城市维护建设税 · 减半</span><span class="v tiny">7% × 50%</span></div>' +
        '<div class="kv"><span>教育费附加 · 季度≤30万免征</span><span class="v tiny">3% + 2%</span></div>' +
        '<div class="kv"><span>企业所得税 · 小型微利</span><span class="v tiny">实际 5%</span></div>' +
        '<div class="kv"><span>个人所得税 · 工资薪金</span><span class="v tiny">累计预扣</span></div>' +
        '<div class="kv"><span>印花税</span><span class="v tiny">0.03% / 0.025%</span></div>' +
      '</div>' +
      '<div class="card"><h3 class="h3">AI 解释 · 为什么是 ' + fmt(vat.total_tax_cents) + '？</h3><div class="small">' + vat.notes.map(esc).join('<br>') + '</div>' +
        '<div class="divider"></div><div class="tiny">本季销售额 ' + fmt(t.sales_cents) + '（普票 ' + fmt(t.general_cents) + ' · 专票 ' + fmt(t.special_cents) + ' · 未开票 ' + fmt(t.unissued_cents) + '）</div>' +
        '<div class="tiny mt8">企业所得税（累计利润口径）' + fmt(t.cit.tax_cents) + ' · ' + esc((t.cit.notes || [])[0] || '') + '</div>' +
        '<div class="mt8">' + (vat.policy_ids || []).map(id => { const p = policyById(id); return p ? '<span class="ev-chip" title="' + esc(p.article) + '">' + esc(p.doc_no) + '</span>' : ''; }).join(' ') + '</div>' +
      '</div>' +
      '<div class="card"><h3 class="h3">重算：专票 / 未开票销售额（元）</h3><div class="form-row"><input id="tax-special" class="form-input" type="number" step="0.01" min="0" value="' + (t.special_cents / 100).toFixed(2) + '" placeholder="专票销售额"><input id="tax-unissued" class="form-input" type="number" step="0.01" min="0" value="' + (t.unissued_cents / 100).toFixed(2) + '" placeholder="未开票销售额"></div><div class="form-row"><button class="btn" data-act="tax-recalc">重新估算</button><span class="tiny" style="align-self:center">不修改账本，仅重算估算</span></div></div>' +
      '<div class="card"><h3 class="h3">政策提醒</h3><div class="small">小规模减免执行至 2027-12-31<br>2027 年社保基数待公布<br><span class="tiny">政策库最后核对 2026-12-18</span></div></div>' +
      '<div class="card"><h3 class="h3">政策引用</h3>' + pols.map(p => '<div class="policy-item"><div class="p-title">' + esc(p.doc_no) + '</div><div class="p-body">' + esc(p.summary) + ' <a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a></div></div>').join('') + '</div>' +
    '</div></div>';
}

/* ───────────────────────── 月结 ───────────────────────── */
function checkRow(it){
  const ico = it.ok === true ? '<span class="check-ico ok">✓</span>' : (it.ok === false ? '<span class="check-ico bad">!</span>' : '<span class="check-ico">—</span>');
  return '<div class="check-row">' + ico + '<div><div class="check-title">' + esc(it.title) + '</div><div class="check-detail">' + esc(it.detail) + '</div></div></div>';
}
async function viewClose(root){
  const c = await api('/api/close/checklist?period=' + S.period);
  const st = await api('/api/statements?period=' + S.period);
  const is = st.income_statement, bs = st.balance_sheet;
  const closed = c.status === 'closed';
  root.innerHTML = '<h1 class="h1">月结</h1><div class="sub" style="margin:-8px 0 14px">' + periodLabel(S.period) + ' · ' + (closed ? '已结账' : '待结账') + '</div>' +
    '<div class="grid-2"><div class="card"><h3 class="h3">结账检查清单</h3>' + c.items.map(checkRow).join('') + '<div class="divider"></div>' +
      '<div class="row between"><div class="tiny">结账后期间锁定，不能过账；重开需填写原因并留痕。</div>' + (closed ? '<button class="btn" data-act="reopen-period">重开期间</button>' : '<button class="btn primary" data-act="close-period" ' + (c.can_close ? '' : 'disabled') + '>一键结账</button>') + '</div></div>' +
    '<div class="card"><h3 class="h3">月结后数字</h3>' +
      '<div class="kv"><span>本月净利润</span><span class="v">' + fmt(is.net_profit_cents) + '</span></div>' +
      '<div class="kv"><span>本年累计净利润</span><span class="v">' + fmt(st.ytd_net_profit_cents) + '</span></div>' +
      '<div class="kv"><span>资产总额</span><span class="v">' + fmt(bs.asset_total_cents) + '</span></div>' +
      '<div class="kv"><span>负债总额</span><span class="v">' + fmt(bs.liability_total_cents) + '</span></div>' +
      '<div class="kv"><span>所有者权益</span><span class="v">' + fmt(bs.equity_total_cents) + '</span></div>' +
      '<div class="kv"><span>试算平衡</span><span class="v">' + (st.trial_balance.balanced ? '✓ 平衡' : '✗ 不平衡') + '</span></div>' +
    '</div></div>';
}

/* ───────────────────────── 对话 ───────────────────────── */
function composerHtml(){
  return '<div class="chat-composer"><div class="quick-wrap"><input id="chat-input" placeholder="继续说一句，例如：这笔算差旅费" autocomplete="off"><button class="send-btn" id="chat-send" title="发送">↑</button></div><div class="tiny mt8" style="padding-left:4px">AI 只提案，确认后才入账 · 当前上下文：' + periodLabel(S.period) + ' 账套</div></div>';
}
function renderChatEmpty(){
  return '<div class="chat-empty"><div style="font-size:17px;font-weight:600;color:var(--ink)">说一句话，或把发票拖进来</div><div class="tiny mt8">账房会先查账、查政策、算税，再给你一份可确认的提案。</div><div class="chips"><button class="chip" data-act="quick" data-text="华为云 12 月发票，帮我记一下">华为云 12 月发票，帮我记一下</button><button class="chip" data-act="quick" data-text="这个月要交什么税？">这个月要交什么税？</button><button class="chip" data-act="quick" data-text="12 月工资还是 5000">12 月工资还是 5000</button></div></div>' + composerHtml();
}
function stepHtml(t){
  const res = JSON.stringify(t.result);
  return '<div class="step"><div class="step-head"><span class="badge ' + (t.status === 'ok' ? 'jade' : 'red') + '">' + (t.status === 'ok' ? '✓' : '!') + '</span><span class="strong">' + esc(t.name) + '</span><span>' + esc(t.purpose || '') + '</span><span style="margin-left:auto">' + (t.duration_ms || 0) + ' ms</span></div><details><summary class="tiny">args / result</summary><pre>' + esc(JSON.stringify(t.args)) + '\n\n' + esc(res.slice(0, 2600)) + '</pre></details></div>';
}
function renderThread(detail){
  const msgs = detail.messages || [];
  const tools = detail.tool_calls || [];
  const toolMap = new Map(tools.map(t => [t.id, t]));
  const propMap = new Map((detail.proposals || []).map(p => [p.id, p]));
  let html = '<div class="chat-head"><div><b style="font-size:16px">' + esc(detail.conversation.title) + '</b> <span class="tiny">· ' + periodLabel(detail.conversation.period || S.period) + ' 账套</span></div><a class="tiny" href="#/inbox">查看收件箱 →</a></div><div class="chat-thread" id="chat-thread">';
  msgs.forEach(m => {
    if (m.role === 'user') { html += '<div class="msg user"><div class="bubble">' + esc(m.content) + '</div></div>'; return; }
    const meta = m.meta || {};
    html += '<div class="msg assistant"><div class="avatar-s">账</div><div class="bubble">' + esc(m.content);
    const ids = meta.tool_call_ids || [];
    const tc = ids.map(id => toolMap.get(id)).filter(Boolean);
    if (tc.length) html += '<div class="worklog"><details><summary>工作记录 · ' + tc.length + ' 步 · ' + tc.reduce((s,x) => s + (x.duration_ms || 0), 0) + ' ms</summary>' + tc.map(stepHtml).join('') + '</details></div>';
    if ((meta.warnings || []).length) html += meta.warnings.map(w => '<div class="warn">' + esc(w) + '</div>').join('');
    html += '</div></div>';
    const pids = meta.proposal_ids || (meta.proposal_id ? [meta.proposal_id] : []);
    pids.forEach(pid => { const p = propMap.get(pid); if (p) html += '<div style="margin-left:36px">' + proposalCard(p) + '</div>'; });
  });
  html += '</div>' + composerHtml();
  return html;
}
async function viewChat(root, convId){
  const convs = await api('/api/conversations');
  S.conversations = convs.conversations || [];
  let detail = null;
  if (convId) { try { detail = await api('/api/conversations/' + convId); } catch(e) { detail = null; } }
  S.chatDetail = detail;
  const convList = S.conversations.length ? S.conversations.map(c => '<a class="conv-item ' + (c.id === convId ? 'active' : '') + '" href="#/chat/' + esc(c.id) + '"><div class="ct">' + esc(c.title) + '</div><div class="cs">' + esc((c.last_message || '').slice(0, 44)) + (c.pending ? ' · 待确认 ' + c.pending : '') + '</div></a>').join('') : '<div class="empty tiny">还没有对话</div>';
  root.innerHTML = '<div class="chat-wrap"><aside class="conv-col"><div class="conv-col-head"><b>对话</b><button class="btn sm" data-act="new-chat">＋ 新对话</button></div><div class="conv-list">' + convList + '</div></aside><section class="chat-col">' + (detail ? renderThread(detail) : renderChatEmpty()) + '</section></div>';
  const input = $('#chat-input'), btn = $('#chat-send');
  const send = async () => { const v = input.value.trim(); if (!v) return; await sendChat(v, convId); };
  if (input) input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  if (btn) btn.addEventListener('click', send);
  const th = $('#chat-thread'); if (th) th.scrollTop = th.scrollHeight;
  if (input) input.focus();
}
async function sendChat(text, convId){
  const input = $('#chat-input'), btn = $('#chat-send');
  if (input) input.disabled = true; if (btn) btn.disabled = true;
  try {
    const r = await api('/api/chat', { method:'POST', body:{ message:text, period:S.period, conversation_id: convId || null } });
    if (!convId) location.hash = '#/chat/' + r.conversation_id; else await renderRoute();
  } catch(e) { toast(e.message, 'err'); if (input) input.disabled = false; if (btn) btn.disabled = false; }
}

/* ───────────────────────── 设置 ───────────────────────── */
async function viewSettings(root){
  const pol = await api('/api/policies');
  const ev = await api('/api/events?limit=40');
  const c = S.boot.company;
  const cats = [['asset','资产类'],['liability','负债类'],['equity','所有者权益类'],['cost','成本类'],['profit_loss','损益类']];
  const acctGroups = cats.map(([k,label]) => { const list = (S.boot.accounts || []).filter(a => a.category === k); return '<details class="fold mt8"><summary>' + label + ' · ' + list.length + ' 个</summary><div class="table-wrap mt8"><table class="table"><thead><tr><th>代码</th><th>名称</th><th>方向</th><th>启用</th></tr></thead><tbody>' + list.map(a => '<tr><td class="mono">' + esc(a.code) + '</td><td>' + esc(a.name) + '</td><td>' + (a.normal_balance === 'debit' ? '借' : '贷') + '</td><td>' + (a.is_active ? '✓' : '—') + '</td></tr>').join('') + '</tbody></table></div></details>'; }).join('');
  const evHtml = (ev.events || []).map(e => '<div class="kv"><span class="tiny">' + esc(e.at) + ' · ' + esc(e.actor) + ' · ' + esc(e.action) + ' · ' + esc(e.entity) + ' ' + esc(e.entity_id) + '</span><span class="mono tiny">' + esc((e.hash || '').slice(0,10)) + '</span></div>').join('');
  root.innerHTML = '<h1 class="h1">设置</h1><div class="grid-2"><div>' +
    '<div class="card"><h3 class="h3">公司档案</h3>' +
      '<div class="kv"><span>名称</span><span class="v">' + esc(c.name) + '</span></div>' +
      '<div class="kv"><span>统一社会信用代码</span><span class="v mono">' + esc(c.tax_no) + '</span></div>' +
      '<div class="kv"><span>纳税人身份</span><span class="v">增值税小规模纳税人</span></div>' +
      '<div class="kv"><span>会计准则</span><span class="v">小企业会计准则</span></div>' +
      '<div class="kv"><span>地区 / 主管税务机关</span><span class="v">' + esc(c.region) + ' · ' + esc(c.district || '') + ' · ' + esc(c.authority || '') + '</span></div>' +
      '<div class="kv"><span>社保单位编号</span><span class="v">' + esc(c.social_unit || '—') + '</span></div>' +
      '<div class="kv"><span>从业人数 / 会计年度</span><span class="v">' + (c.employee_count || 1) + ' 人 · ' + c.fiscal_year + '</span></div>' +
    '</div>' +
    '<div class="card"><h3 class="h3">AI 引擎</h3>' +
      '<div class="kv"><span>运行模式</span><span class="v">' + (S.boot.ai.mode === 'llm' ? '模型（OpenAI 兼容）' : '离线规则引擎') + '</span></div>' +
      '<div class="kv"><span>模型</span><span class="v mono">' + esc(S.boot.ai.model) + '</span></div>' +
      '<div class="kv"><span>Prompt 版本</span><span class="v">' + esc(S.boot.ai.prompt_version) + '</span></div>' +
      '<div class="kv"><span>Prompt SHA-256</span><span class="v mono tiny">' + esc(S.boot.ai.prompt_hash) + '</span></div>' +
      '<div class="tiny mt8">配置 AI_LEDGER_LLM_BASE_URL / AI_LEDGER_LLM_API_KEY / AI_LEDGER_LLM_MODEL 后启用 function calling；未配置时由离线规则引擎按同一套工具与护栏生成提案。</div>' +
    '</div>' +
    '<div class="card"><h3 class="h3">科目表（66 个标准科目 + 二级明细）</h3>' + acctGroups + '</div>' +
  '</div><div>' +
    '<div class="card"><h3 class="h3">政策库（' + (pol.policies || []).length + ' 条）</h3>' + (pol.policies || []).map(p => '<div class="policy-item"><div class="p-title">' + esc(p.doc_no) + '</div><div class="p-body">' + esc(p.title) + '<br>' + esc(p.summary) + '<br><span class="tiny">生效 ' + esc(p.effective_from) + ' → ' + esc(p.effective_to || '长期') + ' · 最后核对 ' + esc(p.last_checked_at) + ' · <a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a></span></div></div>').join('') + '</div>' +
    '<div class="card"><h3 class="h3">审计日志 <span class="badge ' + (ev.chain_ok ? 'jade' : 'red') + '">' + (ev.chain_ok ? '哈希链完整' : '哈希链断裂') + '</span></h3>' + evHtml + '</div>' +
  '</div></div>';
}

/* ───────────────────────── 提案卡 ───────────────────────── */
function proposalCard(p, opts){
  opts = opts || {};
  const pl = p.payload || {};
  const lines = pl.lines || [];
  const st = p.status;
  const open = ['needs_info','ready','risky','blocked'].includes(st);
  const impact = pl.impact || {};
  const guards = p.guards || [];
  const pols = (p.policy_refs || []).map(policyById).filter(Boolean);
  const evidence = (p.evidence || pl.evidence || []).map(e => '<span class="ev-chip">' + esc(typeof e === 'string' ? e : (e.note || e.type || JSON.stringify(e))) + '</span>').join('');
  const linesHtml = lines.map(l => '<div class="pc-line"><span class="dc">' + (l.debit_cents > 0 ? '借' : '贷') + '</span><span class="acct">' + esc(accountName(l.account)) + '</span><span class="amt">' + fmt(l.debit_cents > 0 ? l.debit_cents : l.credit_cents) + '</span></div>').join('');
  const guardsHtml = guards.length ? '<div class="pc-guards">' + guards.map(g => '<div class="guard ' + (g.severity === 'block' ? 'block' : 'warn') + '">' + (g.severity === 'block' ? '⛔ ' : '⚠ ') + esc(g.message) + '</div>').join('') + '</div>' : '';
  const actions = '<div class="pc-actions">' +
    ((st === 'ready' || st === 'risky') ? '<button class="btn primary" data-act="confirm" data-id="' + esc(p.id) + '">确认入账</button>' : '') +
    (open ? '<button class="btn" data-act="revise" data-id="' + esc(p.id) + '">改一句</button>' : '') +
    '<button class="btn" data-act="why" data-id="' + esc(p.id) + '">为什么</button>' +
    (open ? '<button class="btn ghost" data-act="reject" data-id="' + esc(p.id) + '">不用了</button>' : '') +
    '<span class="pc-hint">' + (open ? '确认后才会生成凭证 · 可随时冲销' : '') + '</span></div>';
  const receipt = st === 'posted' ? '<div class="pc-receipt"><span>✓ 已入账' + (p.voucher_no ? ' · ' + esc(p.voucher_no) : '') + '</span><a href="#/ledger">查看凭证</a>' + (opts.modal ? '' : '') + '</div>' : '';
  const why = '<div class="pc-why hidden" data-why-box="' + esc(p.id) + '">' +
    (pl.explanation ? '<div class="small">' + esc(pl.explanation) + '</div>' : '') +
    ((pl.assumptions || []).length ? '<div class="tiny mt8">假设：' + pl.assumptions.map(esc).join('；') + '</div>' : '') +
    ((pl.questions || []).length ? '<div class="tiny mt8">待你回答：' + pl.questions.map(esc).join('；') + '</div>' : '') +
    (pols.length ? pols.map(x => '<div class="policy"><div class="tiny strong">' + esc(x.doc_no) + ' · ' + esc(x.title) + '</div><div class="tiny">' + esc(x.article) + ' <a href="' + esc(x.url) + '" target="_blank" rel="noreferrer">原文 ↗</a></div></div>').join('') : '') +
    ((pl.policy_refs || []).length && !pols.length ? '<div class="tiny mt8">政策：' + (pl.policy_refs || []).map(esc).join('、') + '</div>' : '') +
    '</div>';
  return '<div class="proposal ' + st + '" data-proposal="' + esc(p.id) + '">' +
    '<div class="pc-head"><div><div class="pc-kicker">' + (st === 'posted' ? '已入账提案' : '我准备这样记') + ' · ' + esc(pl.date || '') + '</div><div class="pc-title">' + esc(p.title) + '</div></div><div class="row"><span class="badge">置信度 ' + confLabel(p.confidence) + '</span>' + proposalBadge(st) + '</div></div>' +
    linesHtml +
    '<div class="pc-meta"><div class="k">依据</div><div class="ev">' + (evidence || '<span class="muted tiny">无</span>') + '</div>' +
      '<div class="k">影响</div><div>本月利润 ' + fmt(impact.profit_cents) + ' · 银行 ' + fmt(impact.cash_cents) + ' · 增值税 ' + fmt(impact.vat_cents) + '</div>' +
      '<div class="k">为什么</div><div>' + esc(pl.explanation || p.explanation || '') + '</div>' +
    '</div>' + guardsHtml + actions + receipt + why + '</div>';
}
function accountName(code){ const a = S.accounts.get(code); return a ? (code + ' ' + a.name) : code; }

/* ───────────────────────── 提案动作 ───────────────────────── */
async function openProposalModal(id){
  try { const p = await api('/api/proposals/' + id); openModal(proposalCard(p, {modal:true}), true); } catch(e) { toast(e.message, 'err'); }
}
async function refreshAfterDecision(){
  const mr = $('#modal-root');
  await renderRoute();
  if (mr && mr.innerHTML.trim()) { /* modal stays as-is; re-open handled by callers */ }
}
async function confirmProposal(id){
  try {
    const r = await api('/api/proposals/' + id + '/confirm', { method:'POST', body:{} });
    toast('已入账 · ' + r.voucher.no);
    if ($('#modal-root').innerHTML.trim()) openModal(proposalCard(r.proposal, {modal:true}), true);
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function rejectProposal(id){
  try { await api('/api/proposals/' + id + '/reject', { method:'POST', body:{reason:'用户选择不用'} }); toast('已放到一边，凭证不会生成'); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function openReviseModal(id){
  openModal('<h3>改一句</h3><p class="muted small">用一句话说明要改什么，账房会重新校验并生成新版本（旧版本保留）。例如「这笔算差旅费，不是办公费」。</p><input id="revise-text" class="form-input" placeholder="这笔算差旅费，不是办公费"><div class="form-row"><button class="btn primary" data-act="revise-confirm" data-id="' + esc(id) + '">提交修改</button><button class="btn" data-act="close-modal">取消</button></div>');
  const el = $('#revise-text'); if (el) el.focus();
}
async function submitRevise(id){
  const text = ($('#revise-text') || {}).value || '';
  if (!text.trim()) { toast('先写一句要怎么改', 'err'); return; }
  try { const r = await api('/api/proposals/' + id + '/revise', { method:'POST', body:{ text: text } }); toast('已生成新版本，待你确认'); openModal(proposalCard(r.proposal, {modal:true}), true); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function toggleWhy(id){ const box = document.querySelector('[data-why-box="' + id + '"]'); if (box) box.classList.toggle('hidden'); }
function openReverseModal(id){
  openModal('<h3>冲销凭证</h3><p class="muted small">冲销会生成一张借贷互换的新凭证，原凭证保留并标记「已冲销」。必须填写原因。</p><input id="reverse-reason" class="form-input" placeholder="例如：录错了 / 发票作废重开"><div class="form-row"><button class="btn primary" data-act="reverse-confirm" data-id="' + esc(id) + '">确认冲销</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitReverse(id){
  const reason = ($('#reverse-reason') || {}).value || '';
  if (!reason.trim()) { toast('冲销必须填写原因', 'err'); return; }
  try { const r = await api('/api/vouchers/' + id + '/reverse', { method:'POST', body:{ reason: reason } }); toast('已冲销 · 冲销凭证 ' + r.voucher.no); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function setObligation(id, status){
  try { await api('/api/obligations/' + id, { method:'POST', body:{ status: status, note: '' } }); toast(status === 'done' ? '已标记完成' : '已重新打开'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function openCloseModal(){
  openModal('<h3>确认结账 ' + periodLabel(S.period) + '？</h3><p class="muted small">结账后该期间锁定，不能再过账、冲销或修改；如确需调整，必须填写原因重开期间并留痕。</p><div class="form-row"><button class="btn primary" data-act="close-confirm">确认结账</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function doClose(){
  try { await api('/api/close', { method:'POST', body:{ period: S.period } }); toast(periodLabel(S.period) + ' 已结账'); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function openReopenModal(){
  openModal('<h3>重开期间 ' + periodLabel(S.period) + '</h3><p class="muted small">重开会留痕（谁、何时、为什么）。请填写原因。</p><input id="reopen-reason" class="form-input" placeholder="例如：补记 12 月费用 / 代账更正"><div class="form-row"><button class="btn primary" data-act="reopen-confirm">确认重开</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function doReopen(){
  const reason = ($('#reopen-reason') || {}).value || '';
  if (!reason.trim()) { toast('重开必须填写原因', 'err'); return; }
  try { await api('/api/reopen', { method:'POST', body:{ period: S.period, reason: reason } }); toast('已重开 ' + periodLabel(S.period)); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function doTaxRecalc(){
  const s = parseFloat(($('#tax-special') || {}).value || '0') || 0;
  const u = parseFloat(($('#tax-unissued') || {}).value || '0') || 0;
  S.taxOverride = { special: Math.round(s * 100), unissued: Math.round(u * 100) };
  renderRoute();
}

/* ───────────────────────── global events ───────────────────────── */
document.addEventListener('click', async (e) => {
  if (e.target && e.target.matches && e.target.matches('[data-modal-mask]')) { closeModal(); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  try {
    if (act === 'quick') { quickSend(el.dataset.text); }
    else if (act === 'new-chat') { location.hash = '#/chat'; }
    else if (act === 'ledger-filter') { S.ledgerFilter = el.dataset.filter; await renderRoute(); }
    else if (act === 'report-tab') { S.reportTab = el.dataset.tab; await renderRoute(); }
    else if (act === 'open-proposal') { await openProposalModal(el.dataset.id); }
    else if (act === 'confirm') { await confirmProposal(el.dataset.id); }
    else if (act === 'revise') { openReviseModal(el.dataset.id); }
    else if (act === 'revise-confirm') { await submitRevise(el.dataset.id); }
    else if (act === 'reject') { await rejectProposal(el.dataset.id); }
    else if (act === 'why') { toggleWhy(el.dataset.id); }
    else if (act === 'open-voucher') { await openVoucherModal(el.dataset.id); }
    else if (act === 'reverse-voucher') { openReverseModal(el.dataset.id); }
    else if (act === 'reverse-confirm') { await submitReverse(el.dataset.id); }
    else if (act === 'close-modal') { closeModal(); }
    else if (act === 'obligation') { await setObligation(el.dataset.id, el.dataset.status); }
    else if (act === 'tax-recalc') { doTaxRecalc(); }
    else if (act === 'close-period') { openCloseModal(); }
    else if (act === 'close-confirm') { await doClose(); }
    else if (act === 'reopen-period') { openReopenModal(); }
    else if (act === 'reopen-confirm') { await doReopen(); }
  } catch(err) { toast(err.message || String(err), 'err'); }
});

boot();

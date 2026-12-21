'use strict';

/* ───────────────────────── helpers ───────────────────────── */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
/* ───────────────────────── 安全 Markdown 渲染（无依赖：先转义 HTML 再转换） ───────────────────────── */
function mdInline(s){
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // 本地附件：![alt](</abs/path>) → 图片（经 /api/dsh/file 读盘）；[text](</abs/path>) → 可点击的本地文件
  const unesc = u => u.replace(/&amp;/g, '&');
  s = s.replace(/!\[([^\]\n]*)\]\((?:&lt;)?(\/[^\n]*?)(?:&gt;)?\)/g, (m, alt, p) => '<img class="msg-img md-img" alt="' + alt + '" loading="lazy" src="/api/dsh/file?path=' + encodeURIComponent(unesc(p)) + '">');
  s = s.replace(/\[([^\]\n]+)\]\((?:&lt;)?(\/[^\n]*?)(?:&gt;)?\)/g, (m, t, p) => '<button type="button" class="md-local" data-path="' + p.replace(/"/g, '&quot;') + '" title="' + p.replace(/"/g, '&quot;') + '">' + t + '</button>');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  return s;
}
function renderMarkdown(md){
  const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
  let out = '', para = [], listType = null, i = 0;
  const flushPara = () => { if (para.length) { out += '<p>' + para.join('<br>') + '</p>'; para = []; } };
  const closeList = () => { if (listType) { out += '</' + listType + '>'; listType = null; } };
  const inline = t => mdInline(esc(t));
  while (i < lines.length) {
    const line = lines[i], t = line.trim();
    if (/^```/.test(t)) {
      flushPara(); closeList();
      const lang = t.slice(3).trim(); const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { buf.push(lines[i]); i++; }
      i++;
      out += '<pre class="md-code"><code' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '>' + esc(buf.join('\n')) + '</code></pre>';
      continue;
    }
    if (!t) { flushPara(); closeList(); i++; continue; }
    let m = t.match(/^(#{1,4})\s+(.+)$/);
    if (m) { flushPara(); closeList(); const lv = Math.min(m[1].length + 2, 6); out += '<h' + lv + ' class="md-h">' + inline(m[2]) + '</h' + lv + '>'; i++; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { flushPara(); closeList(); out += '<hr>'; i++; continue; }
    if (t.includes('|') && i + 1 < lines.length && lines[i+1].includes('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i+1])) {
      flushPara(); closeList();
      const split = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(x => x.trim());
      const head = split(line); let j = i + 2; const rows = [];
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) { rows.push(split(lines[j])); j++; }
      out += '<div class="md-table-wrap"><table class="md-table"><thead><tr>' + head.map(c => '<th>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map(r => '<tr>' + r.map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
      i = j; continue;
    }
    if (/^>\s?/.test(t)) {
      flushPara(); closeList(); const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out += '<blockquote>' + buf.map(inline).join('<br>') + '</blockquote>'; continue;
    }
    m = t.match(/^[-*•]\s+(.+)$/);
    if (m) { flushPara(); if (listType !== 'ul') { closeList(); out += '<ul class="md-list">'; listType = 'ul'; } out += '<li>' + inline(m[1]) + '</li>'; i++; continue; }
    m = t.match(/^\d+[.)]\s+(.+)$/);
    if (m) { flushPara(); if (listType !== 'ol') { closeList(); out += '<ol class="md-list">'; listType = 'ol'; } out += '<li>' + inline(m[1]) + '</li>'; i++; continue; }
    closeList(); para.push(inline(t)); i++;
  }
  flushPara(); closeList();
  return out || '<span class="muted">（空）</span>';
}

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
  ,bank: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10h18M5 10v8M9 10v8M15 10v8M19 10v8M3 21h18M12 3l9 5H3z"/></svg>'
  ,assets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 012-2h4a2 2 0 012 2v2M3 13h18"/></svg>'
  ,payroll: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><path d="M3 20c0-3 2.5-5 6-5s6 2 6 5"/><path d="M16 5a3 3 0 010 6M21 20c0-2-1-3.5-3-4.5"/></svg>'
  ,plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>'
  ,check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'
  ,chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
  ,arrowUp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>'
  ,arrowDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>'
  ,pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L20 8l-4-4L4 16z"/><path d="M14 6l4 4"/></svg>'
  ,trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/></svg>'
  ,copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h8"/></svg>'
  ,edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L20 8l-4-4L4 16z"/><path d="M14 6l4 4"/></svg>'
  ,branch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M6 12c6 0 8-1 10-3"/></svg>'
  ,refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 10-2 6"/><path d="M20 5v6h-6"/></svg>'
  ,stop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>'
  ,list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>'
  ,search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>'
  ,warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l9 16H3z"/><path d="M12 10v5M12 17.5v.5"/></svg>'
  ,shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.5-3.2 7.6-8 9-4.8-1.4-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/></svg>'
  ,mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v3"/></svg>'
  ,plan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h9l5 5v11H5z"/><path d="M14 4v5h5M8 13h8M8 16.5h5"/></svg>'
};

const NAV = [
  {key:'today', label:'今天', href:'#/today', icon:'today'},
  {key:'inbox', label:'收件箱', href:'#/inbox', icon:'inbox'},
  {key:'ledger', label:'账本', href:'#/ledger', icon:'ledger'},
  {key:'bank', label:'银行', href:'#/bank', icon:'bank'},
  {key:'reports', label:'报表', href:'#/reports', icon:'reports'},
  {key:'tax', label:'税务', href:'#/tax', icon:'tax'},
  {key:'assets', label:'资产', href:'#/assets', icon:'assets'},
  {key:'payroll', label:'工资', href:'#/payroll', icon:'payroll'},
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
  if (opts.signal) init.signal = opts.signal;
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

/* ───────────────────────── DSH 操作员（对话页由 DSH 接管；实现见 static/dsh.js） ───────────────────────── */
/* 账房服务已接入 DSH（GET /api/dsh/status → connected）时，对话页的会话列表、转录、输入框全部走 DSH 服务契约（经同源网关 /api/dsh/*）；
   未接入时一切照旧（网站自带的记账会计）。不再有 iframe / postMessage 桥。 */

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
function buildSideFoot(){
  const c = S.boot.company;
  $('#side-foot').innerHTML = '<b>' + esc(c.name) + '</b>' + (c.taxpayer_type === 'small_scale' ? '小规模纳税人' : esc(c.taxpayer_type)) + ' · ' + periodLabel(S.period) + '<br><span style="opacity:.7">' + esc(S.boot.ai.prompt_version) + '</span>';
}
async function loadPolicies(){
  try { const p = await api('/api/policies'); S.policies = p.policies || []; } catch(e) { S.policies = []; }
}
function applyBootAiChip(){
  const el = $('#ai-mode-chip');
  if (Dsh.connected) { el.textContent = '操作员 · DSH'; el.title = '对话页由 DSH 操作员接管（模型 / 推理强度在对话页底部切换）。'; }
  else { el.textContent = 'DSH 未连接'; el.title = '账房已与 DSH 深度绑定，连接后才能使用。'; }
}
async function boot(){
  try {
    if (window.aiLedgerApp) {
      document.documentElement.classList.add('electron', 'platform-' + window.aiLedgerApp.platform); // Electron 薄壳：无标题栏，顶栏/侧栏 CSS drag，内容区空白处走 JS 拖动（drag 区会拦截滚轮），mac 红绿灯让位
      // 内容区空白处拖动窗口：只在 mousedown 命中容器自身（padding / 卡片间隙）时启动，
      // 点到卡片、文本、控件完全不介入，滚轮滚动不受影响。见 desktop/main.js window-drag-start。
      document.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const t = e.target;
        const content = document.querySelector('.content');
        const main = document.querySelector('.main');
        if ((content && t === content) || (main && t === main)) {
          window.aiLedgerApp.beginWindowDrag();
          window.addEventListener('mouseup', () => window.aiLedgerApp.endWindowDrag(), { once: true });
        }
      });
    }
    S.boot = await api('/api/bootstrap');
    S.period = localStorage.getItem('ai-ledger-period') || S.boot.period;
    if (!(S.boot.periods || []).some(p => p.period === S.period)) S.period = S.boot.period;
    (S.boot.accounts || []).forEach(a => S.accounts.set(a.code, a));
    buildNav(); buildPeriodSelect(); buildSideFoot();
    applyBootAiChip();
    try { await Dsh.init(); } catch(e) { console.warn('DSH 初始化失败', e); }
    applyBootAiChip();
    applyDshGate();
    Dsh.onState(function(){ applyBootAiChip(); applyDshGate(); });
    applyBootAiChip();
    Dsh.onState(function(){ applyBootAiChip(); });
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
  const prevView = S.view;
  S.view = view; S.param = param;
  document.body.classList.toggle('chat-mode', view === 'chat');
  if (view !== 'chat') {
    if (S.chatTimer) { clearInterval(S.chatTimer); S.chatTimer = null; }
    if (S.activePoll) { clearInterval(S.activePoll); S.activePoll = null; }
  }
  $$('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.view === view));
  const titles = {today:'今天', inbox:'收件箱', ledger:'账本', bank:'银行', reports:'报表', tax:'税务', assets:'资产', payroll:'工资', close:'月结', chat:'对话', settings:'设置'};
  buildSideFoot();
  buildPeriodSelect();
  const root = $('#view');
  // 对话页内部切换会话时不清空 #view：dsh.js 的同页切换分支依赖旧 DOM 还在，
  // 先清成「正在加载…」会让它退化成全量重建 → 整个对话区+侧栏闪一下（判例：切换会话闪烁）。
  if (!(view === 'chat' && prevView === 'chat')) root.innerHTML = '<div class="loading">正在加载…</div>';
  try {
    if (view === 'today') await viewToday(root);
    else if (view === 'inbox') await viewInbox(root);
    else if (view === 'ledger') await viewLedger(root);
    else if (view === 'bank') await viewBank(root);
    else if (view === 'reports') await viewReports(root);
    else if (view === 'tax') await viewTax(root);
    else if (view === 'assets') await viewAssets(root);
    else if (view === 'payroll') await viewPayroll(root);
    else if (view === 'close') await viewClose(root);
    else if (view === 'chat') await viewChat(root, param);
    else if (view === 'settings') await viewSettings(root);
    else { location.hash = '#/today'; return; }
  } catch(e) {
    root.innerHTML = '<div class="card"><b>出错了：</b>' + esc(e.message) + '<div class="mt12"><button class="btn" onclick="location.reload()">刷新重试</button></div></div>';
  }
}

/* ───────────────────────── 今天 ───────────────────────── */
// 没有待决定事项时的标题文案：三个调性各四条，每次页面加载随机抽一条
const zeroPendingLines = [
  { tone: '文雅', lines: [
    '今日诸事俱备，无需定夺',
    '账目清明，一片静好',
    '今日风平浪静，账上无事',
    '诸事已妥，唯待时光',
  ]},
  { tone: '俏皮', lines: [
    '今天没有要拍板的事，躺平吧',
    '账本很乖，无事相扰',
    '今天零待办，自由了！',
    '无事一身轻，去喝杯咖啡',
  ]},
  { tone: '专业', lines: [
    '今日无待决事项，账务状态正常',
    '当前无待确认提案',
    '今日无审批事项，一切在轨',
    '待办清零，账务整洁',
  ]},
];
function pickLine(pool){
  const all = pool.flatMap(g => g.lines);
  return all[Math.floor(Math.random() * all.length)];
}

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
  const headline = d.pending_count > 0
    ? greeting() + '，今天有 ' + d.pending_count + ' 件事要你决定'
    : greeting() + '，' + pickLine(zeroPendingLines);
  root.innerHTML = '<h1 class="h1">' + headline + '</h1>' +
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

let quickBusy = false;
async function quickSend(text){
  // 先建会话再发（有 conv id 才能停止 / 刷新后恢复 active）
  if (quickBusy) return;
  // 嵌入模式：对话由 DSH 提供（桥接协议没有「代发消息」）→ 新建一个 DSH 会话并打开，这句话作为会话标题
  if (Dsh.connected) {                                   // DSH 操作员：新建会话并直接把这句话发过去
    quickBusy = true;
    try {
      const id = await DshChat.newSession();
      if (id) await DshChat.sendPrompt(text);
    } finally { quickBusy = false; }
    return;
  }
  // 空会话里点预设问题：直接接着这个会话聊，不另开新对话
  if (S.view === 'chat' && S.chatConvId && S.chatDetail && !(S.chatDetail.messages || []).length) {
    await sendChat(text, S.chatConvId);
    return;
  }
  quickBusy = true;
  let cid = null;
  try {
    const c = await api('/api/conversations', { method:'POST', body:{ title: text.slice(0,22), period: S.period } });
    cid = c.conversation.id;
    history.pushState(null, '', '#/chat/' + cid);
    await renderRoute();
  } catch(e) { quickBusy = false; toast(e.message, 'err'); return; }
  quickBusy = false;
  await sendChat(text, cid);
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
    '<div class="card" style="border-style:dashed;text-align:center;padding:26px 20px"><div class="strong">把数电票 / 银行流水 / 工资表拖到这里</div><div class="tiny mt8">支持 数电票 XML / OFD / PDF / JSON · 自动解析、查重、归档（SHA-256）· 生成提案需你确认后才入账</div>' +
    '<div class="row" style="justify-content:center;margin-top:12px"><label class="btn primary" style="display:inline-block;cursor:pointer">上传发票（XML / OFD / PDF / JSON）<input id="invoice-file" type="file" accept=".xml,.ofd,.pdf,.json" style="display:none"></label><a class="btn" href="#/bank">去银行页导入流水</a><a class="btn" href="#/payroll">去工资页导入工资表</a><button class="btn" data-act="reimburse-open">填报销单</button></div>' +
    '<div id="upload-status" class="tiny mt8"></div>' +
    '<div class="chips" style="justify-content:center;margin-bottom:0"><button class="chip" data-act="quick" data-text="华为云 12 月发票，帮我记一下">华为云 12 月发票，帮我记一下</button><button class="chip" data-act="quick" data-text="12 月工资还是 5000">12 月工资还是 5000</button></div></div>' +
    '<div class="section-row"><h2>发票</h2><span class="tiny">' + invoices.length + ' 张 · 未联网查验的标注为「未查验」</span></div><div class="stack">' + invHtml + '</div>' +
    '<div class="section-row"><h2>待确认提案</h2><span class="tiny">' + open.length + ' 个</span></div>' + (open.length ? open.map(p => proposalCard(p)).join('') : '<div class="card empty">没有待确认的提案。</div>') +
    (done.length ? '<div class="section-row"><h2>已处理</h2></div>' + done.map(p => proposalCard(p)).join('') : '');
  const fileEl = $('#invoice-file');
  if (fileEl) fileEl.addEventListener('change', async () => {
    const f = fileEl.files && fileEl.files[0];
    if (!f) return;
    const st = $('#upload-status'); if (st) st.textContent = '正在解析 ' + f.name + ' …';
    try {
      const b64 = await readFileBase64(f);
      const r = await api('/api/invoices/upload', { method:'POST', body:{ filename:f.name, mime:f.type || '', content_base64:b64 } });
      if (r.duplicate) { toast('已存在（' + (r.duplicate_reason === 'same_file' ? '同一文件' : '同一发票号') + '），未重复入账', 'err'); }
      else { toast('已解析并入档：' + (r.invoice ? r.invoice.invoice_no : '')); }
      await renderRoute();
    } catch(e) { toast(e.message, 'err'); if (st) st.textContent = '解析失败：' + e.message; }
  });
}
function readFileBase64(file){
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => { const s = String(fr.result || ''); const i = s.indexOf(','); resolve(i >= 0 ? s.slice(i+1) : s); };
    fr.onerror = () => reject(new Error('读取文件失败'));
    fr.readAsDataURL(file);
  });
}
function invoiceCard(x){
  const noFmt = (x.invoice_no || '').replace(/(.{4})/g, '$1 ').trim();
  const st = x.status === 'posted' ? '<span class="badge jade">已入账</span>' : (x.status === 'ignored' ? '<span class="badge">已忽略</span>' : (x.proposal_id ? '<span class="badge amber">待确认提案</span>' : '<span class="badge">待处理</span>'));
  const verify = x.verify_status === 'verified' ? '<span class="badge jade">已查验</span>' : (x.verify_status === 'failed' ? '<span class="badge red">查验未通过</span>' : '<span class="badge">未联网查验</span>');
  let action = '';
  if (x.status === 'posted') action = '<a class="btn" href="#/ledger/' + esc(x.voucher_id) + '">看凭证</a>';
  else if (x.status === 'ignored') action = '';
  else if (x.proposal_id) action = '<button class="btn primary" data-act="open-proposal" data-id="' + esc(x.proposal_id) + '">看提案</button>';
  else action = '<button class="btn primary" data-act="invoice-proposal" data-id="' + esc(x.id) + '">生成提案</button>';
  const verifyBtn = x.status === 'posted' ? '' : '<button class="btn sm" data-act="invoice-verify" data-id="' + esc(x.id) + '">查验</button>';
  const ignoreBtn = (x.status === 'posted' || x.status === 'ignored') ? '' : '<button class="btn sm ghost" data-act="invoice-ignore" data-id="' + esc(x.id) + '">忽略</button>';
  const warn = (x.warnings || []).length ? '<div class="tiny" style="color:var(--amber)">⚠ ' + esc((x.warnings || []).join('；')) + '</div>' : '';
  return '<div class="card"><div style="display:flex;justify-content:space-between;gap:16px;align-items:center"><div><div class="strong">' + esc(x.seller) + ' · ' + fmt(x.total_cents) + '</div><div class="tiny mt8">' + esc(x.invoice_type || '发票') + ' · ' + esc(x.invoice_date) + ' · 号码 ' + esc(noFmt) + (x.source_format ? ' · ' + esc(x.source_format).toUpperCase() : '') + '</div><div class="tiny">购买方 ' + esc(x.buyer) + (x.buyer_tax_no ? ' · ' + esc(x.buyer_tax_no) : '') + ' · 金额 ' + fmt(x.amount_cents) + ' + 税额 ' + fmt(x.tax_cents) + ' = ' + fmt(x.total_cents) + '</div>' + warn + '</div><div class="row">' + verify + st + action + verifyBtn + ignoreBtn + '</div></div></div>';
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
  const budget = await api('/api/budget?period=' + S.period);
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
    '<div class="tabbar">' + tabs + '</div><div class="panel">' + panel + '</div>' + budgetHtml(budget);
}
function budgetHtml(b){
  const items = b.items || [];
  const rows = items.length ? items.map(i => '<div class="kv"><span>' + esc(i.account_code) + ' ' + esc(i.account_name) + '</span><span class="v">预算 ' + fmt(i.budget_cents) + ' · 实际 ' + fmt(i.actual_cents) + ' · 差异 ' + fmt(i.variance_cents) + '</span></div>').join('') : '<div class="tiny">还没有设置预算。可给管理费用等科目设月度预算，系统按已入账凭证计算实际与差异。</div>';
  return '<div class="card mt16"><div class="row between"><h3 class="h3">本月预算 vs 实际</h3><div class="row"><button class="btn sm" data-act="budget-set">设置预算</button><button class="btn sm" data-act="scenario-open">情景模拟</button></div></div>' + rows + (items.length ? '<div class="tiny mt8">预算合计 ' + fmt(b.expense_budget_total_cents) + ' · 实际 ' + fmt(b.expense_actual_total_cents) + ' · 差异 ' + fmt(b.expense_variance_cents) + '</div>' : '') + '</div>';
}

/* ───────────────────────── 税务 ───────────────────────── */
function obligationRow(o){
  const stLabel = {pending:'待办', doing:'进行中', done:'已完成', skipped:'已跳过'}[o.status] || o.status;
  const cls = o.status === 'done' ? 'jade' : (o.status === 'skipped' ? '' : 'amber');
  const btn = o.status === 'done' ? '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="pending">重新打开</button>' : '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="done">标记完成</button>';
  return '<div class="ob-row"><div class="decide-main"><div class="ob-title">' + esc(o.title) + ' <span class="badge ' + cls + '">' + stLabel + '</span></div><div class="ob-detail">截止 ' + esc(o.due_at) + ' · ' + esc(o.system || '') + ' · ' + esc(o.detail || '') + (o.note ? ' · ' + esc(o.note.slice(0,80)) : '') + '</div></div><div class="row"><button class="btn sm" data-act="packet" data-obligation="' + esc(o.id) + '">申报包</button>' + btn + '</div></div>';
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
    '</div></div>' + (closed && S.period.slice(5) === '12' ? '<div class="card mt16"><h3 class="h3">年末结转</h3><div class="tiny">把本年全部收入/费用结转到本年利润（3103），再转入利润分配（3104）。仅 12 月结账后可做，只做一次。</div><div class="row mt12"><button class="btn primary" data-act="year-end-close">年末结转 ' + S.period.slice(0,4) + ' 年</button></div></div>' : '');
}

/* ───────────────────────── 对话 ───────────────────────── */

/* 浮层菜单：顶部期间下拉 / 对话操作 / 提问导航 / 窄屏对话列表 */
let POP = null;
function popClose(){
  if (!POP) return;
  try { POP.anchor.setAttribute('aria-expanded', 'false'); } catch(e) {}
  POP.el.remove(); POP = null;
}
function popOpen(anchor, html, cls, keep){
  if (!anchor) return null;
  if (POP && POP.anchor === anchor && !keep) { popClose(); return null; }
  popClose();
  const el = document.createElement('div');
  el.className = 'popover ' + (cls || '');
  el.setAttribute('role', 'menu');
  el.innerHTML = html;
  document.body.appendChild(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  let left = r.left;
  if (left + w > innerWidth - 10) left = innerWidth - w - 10;
  if (left < 10) left = 10;
  let top = r.bottom + 6;
  if (top + h > innerHeight - 10) {
    const above = r.top - h - 6;
    top = above >= 10 ? above : Math.max(10, innerHeight - h - 10);
  }
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
  POP = { el: el, anchor: anchor };
  anchor.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(function(){ if (POP && POP.el === el) { const f = el.querySelector('.pop-item.selected') || el.querySelector('.pop-item'); if (f) f.focus(); } });
  return el;
}
function popItem(act, label, opts){
  opts = opts || {};
  return '<button type="button" class="pop-item' + (opts.cls ? ' ' + opts.cls : '') + '" data-act="' + act + '"' + (opts.attrs || '') + ' role="menuitem">' + (opts.ico || '') + '<span class="grow">' + label + '</span>' + (opts.right || '') + '</button>';
}
document.addEventListener('pointerdown', function(e){
  if (!POP) return;
  if (POP.el.contains(e.target) || POP.anchor.contains(e.target)) return;
  popClose();
}, true);
document.addEventListener('keydown', function(e){
  if (e.key === 'Escape') {
    if (POP) { const a = POP.anchor; popClose(); try { a.focus(); } catch(err) {} return; }
    const mr = document.querySelector('#modal-root');
    if (mr && mr.innerHTML.trim()) { closeModal(); return; }
  }
  if (POP && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const items = Array.prototype.slice.call(POP.el.querySelectorAll('.pop-item'));
    if (!items.length) return;
    let i = items.indexOf(document.activeElement);
    i = e.key === 'ArrowDown' ? i + 1 : i - 1;
    if (i < 0) i = items.length - 1;
    if (i >= items.length) i = 0;
    items[i].focus(); e.preventDefault();
  }
});
document.addEventListener('click', function(e){
  if (POP && e.target && e.target.closest && e.target.closest('.popover a')) popClose();
});

function periodMenuHtml(){
  const list = (S.boot.periods || []).slice().sort(function(a, b){ return a.period < b.period ? 1 : -1; });
  return '<div class="pop-title">账套期间</div>' + list.map(function(p){
    const sel = p.period === S.period;
    return '<button type="button" class="pop-item' + (sel ? ' selected' : '') + '" data-act="period-pick" data-period="' + esc(p.period) + '" role="menuitemradio" aria-checked="' + (sel ? 'true' : 'false') + '">' +
      '<span class="grow">' + periodLabel(p.period) + (p.status === 'closed' ? '<span class="pop-sub">已结账</span>' : '') + '</span>' +
      (sel ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>';
  }).join('');
}
function buildPeriodSelect(){
  const label = $('#period-label'), btn = $('#period-btn');
  if (!label || !btn) return;
  const cur = (S.boot.periods || []).find(function(p){ return p.period === S.period; });
  label.textContent = '账期 · ' + periodLabel(S.period) + (cur && cur.status === 'closed' ? ' · 已结账' : '');
  btn.title = '账套期间：账房当前记账的月份。凭证、报表、税务、月结都按这个期间统计；点这里切换。';
  btn.onclick = function(){ popOpen(btn, periodMenuHtml(), 'period-pop'); };
}

function stripMd(s){
  return String(s == null ? '' : s)
    .replace(/\u0060\u0060\u0060[\s\S]*?\u0060\u0060\u0060/g, ' ')
    .replace(/\u0060([^\u0060]*)\u0060/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function convTimeLabel(iso){
  if (!iso) return '';
  const d = String(iso).slice(0, 10);
  const now = new Date();
  const pad = function(n){ return String(n).padStart(2, '0'); };
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yday = y.getFullYear() + '-' + pad(y.getMonth() + 1) + '-' + pad(y.getDate());
  if (d === today) return String(iso).slice(11, 16);
  if (d === yday) return '昨天';
  if (d.slice(0, 4) === String(now.getFullYear())) return Number(d.slice(5, 7)) + '/' + Number(d.slice(8, 10));
  return d;
}
function convGroupLabel(iso){
  const d = String(iso || '').slice(0, 10); if (!d) return '更早';
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dd = new Date(d + 'T00:00:00').getTime();
  const diff = Math.round((t - dd) / 86400000);
  if (diff <= 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff <= 7) return '近 7 天';
  return '更早';
}
function chatDayLabel(day){
  const now = new Date();
  const pad = function(n){ return String(n).padStart(2, '0'); };
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const parts = day.split('-');
  let txt = Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日';
  if (day === today) txt = '今天 · ' + txt;
  else if (String(now.getFullYear()) !== parts[0]) txt = parts[0] + ' 年 ' + txt;
  return '<div class="chat-day"><span>' + txt + '</span></div>';
}
function fmtMs(ms){ ms = Number(ms || 0); return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' 秒'; }
function chatDraftKey(){ return 'ai-ledger-chat-draft:' + (S.chatConvId || 'new'); }

function convSidebarHtml(activeId){
  const groups = ['今天', '昨天', '近 7 天', '更早'];
  const by = {};
  groups.forEach(function(g){ by[g] = []; });
  (S.conversations || []).forEach(function(c){
    const g = convGroupLabel(c.last_message_at || c.created_at);
    (by[g] || by['更早']).push(c);
  });
  let list = '';
  groups.forEach(function(g){
    if (!by[g].length) return;
    list += '<div class="conv-group">' + g + '</div>';
    by[g].forEach(function(c){
      const active = c.id === activeId;
      const preview = stripMd(c.last_message || '') || '还没有消息';
      const flags = (c.active ? '<span class="conv-flag"><span class="dot"></span>生成中</span>' : '') + (c.pending ? '<span class="conv-flag pending">待确认 ' + c.pending + '</span>' : '');
      list += '<a class="conv-item' + (active ? ' active' : '') + '" href="#/chat/' + esc(c.id) + '">' +
        '<div class="conv-row"><span class="ct">' + esc(c.title || '新对话') + '</span><span class="conv-time">' + esc(convTimeLabel(c.last_message_at || c.created_at)) + '</span></div>' +
        '<div class="cs">' + esc(preview) + '</div>' +
        (flags ? '<div class="conv-flags">' + flags + '</div>' : '') +
        '<button type="button" class="conv-more" data-act="conv-menu" data-id="' + esc(c.id) + '" aria-label="对话操作" title="对话操作">⋯</button>' +
        '</a>';
    });
  });
  return '<aside class="conv-col"><div class="conv-head"><span class="conv-head-title">对话记录</span><button type="button" class="new-chat-btn" data-act="new-chat">' + ICONS.plus + '新对话</button></div><div class="conv-list" id="conv-list">' + (list || '<div class="conv-empty">还没有对话。<br>在右侧输入一句话开始吧。</div>') + '</div></aside>';
}
function chatHeadHtml(detail){
  const conv = detail ? detail.conversation : null;
  const msgs = detail ? (detail.messages || []) : [];
  const userCount = msgs.filter(function(m){ return m.role === 'user'; }).length;
  const sub = [];
  sub.push(periodLabel((conv && conv.period) || S.period) + ' 账套');
  if (msgs.length) sub.push(msgs.length + ' 条消息');
  if (detail && detail.active) sub.push('<span class="gen-flag"><span class="dot"></span>正在生成</span>');
  else if (conv && msgs.length && conv.last_message_at) sub.push('更新于 ' + esc(String(conv.last_message_at).slice(11, 16)));
  let actions = '';
  if (detail) {
    if (userCount >= 3) actions += '<button type="button" class="ghost-btn" data-act="chat-toc" aria-haspopup="menu" aria-expanded="false" title="按提问跳转">' + ICONS.list + '<span class="ghost-label">提问 ' + userCount + '</span></button>';
    actions += '<button type="button" class="ghost-btn" data-act="conv-rename" title="重命名对话">' + ICONS.pencil + '<span class="ghost-label">重命名</span></button>';
    actions += '<button type="button" class="ghost-btn danger" data-act="conv-archive" title="删除对话">' + ICONS.trash + '<span class="ghost-label">删除</span></button>';
  }
  return '<div class="chat-head"><div class="chat-head-main"><div class="chat-title">' + esc(conv ? conv.title : '新对话') + '</div><div class="chat-sub">' + sub.join(' · ') + '</div></div>' +
    '<div class="chat-head-actions">' +
      '<button type="button" class="ghost-btn conv-toggle" data-act="conv-list-pop" aria-haspopup="menu" aria-expanded="false" title="历史对话">' + ICONS.chat + '<span>对话</span></button>' +
      (detail ? '<button type="button" class="ghost-btn new-chat-mobile" data-act="new-chat" title="新对话" aria-label="新对话">' + ICONS.plus + '</button>' : '') +
      actions +
    '</div></div>';
}
function chatSuggestions(){
  const m = S.period ? Number(S.period.slice(5)) : 12;
  return [
    { q: '这个月要交什么税？', s: '增值税、企业所得税与申报期限', ico: 'tax' },
    { q: '帮我看看今年的利润', s: '利润表、资产负债表与本年累计', ico: 'reports' },
    { q: m + ' 月工资还是 5000', s: '社保、个税与实发工资测算', ico: 'payroll' },
    { q: '帮我月结', s: '月结检查清单与未结事项', ico: 'close' },
    { q: '查一下最近 5 张凭证', s: '按期间、科目或关键词翻账', ico: 'ledger' },
    { q: '账上还有多少没平的？', s: '往来挂账与余额核对', ico: 'search' }
  ];
}
function renderChatEmpty(){
  const cards = chatSuggestions().map(function(x){
    return '<button type="button" class="suggest-card" data-act="quick" data-text="' + esc(x.q) + '"><span class="suggest-ico">' + (ICONS[x.ico] || ICONS.chat) + '</span><span class="suggest-body"><span class="suggest-t">' + esc(x.q) + '</span><span class="suggest-s">' + esc(x.s) + '</span></span></button>';
  }).join('');
  return '<div class="chat-empty"><div class="chat-empty-inner">' +
    '<div class="chat-empty-mark">账</div>' +
    '<h2>今天想查点什么？</h2>' +
    '<p>我会先查账本、政策与算税工具，再回答你。入账只出提案，确认后才记账。</p>' +
    '<div class="suggest-grid">' + cards + '</div>' +
    '<div class="chat-empty-foot"><span>也可以把数电票传到收件箱</span><span>·</span><a href="#/inbox">去收件箱 →</a></div>' +
    '</div></div>';
}
function composerHtml(){
  return '<div class="chat-composer"><div class="composer-inner"><div class="composer-box">' +
    '<textarea id="chat-input" rows="1" placeholder="问账房任何问题，例如：这笔算差旅费吗？" autocomplete="off" aria-label="输入消息"></textarea>' +
    '<button type="button" class="send-btn" id="chat-send" title="发送（Enter）" aria-label="发送">' + ICONS.arrowUp + '</button>' +
    '</div><div class="composer-hint"><span class="composer-hint-left">AI 只提案，确认后才入账<span class="ctx-chip">当前账套 · ' + periodLabel(S.period) + '</span></span><span class="composer-hint-right">Enter 发送 · Shift+Enter 换行</span></div>' +
    '</div></div>';
}
function stepHtml(t){
  const res = JSON.stringify(t.result);
  return '<div class="step"><div class="step-head"><span class="step-ico' + (t.status === 'ok' ? '' : ' fail') + '">' + (t.status === 'ok' ? '✓' : '!') + '</span>' +
    '<span class="step-purpose">' + esc(t.purpose || t.name || '') + '</span>' +
    '<span class="step-name">' + esc(t.name || '') + '</span>' +
    '<span class="step-ms">' + fmtMs(t.duration_ms) + '</span></div>' +
    '<details><summary>查看参数与结果</summary><pre>' + esc(JSON.stringify(t.args, null, 2)) + '\n\n' + esc(String(res).slice(0, 2600)) + '</pre></details></div>';
}
function msgActions(m, isLast){
  const id = esc(m.id);
  const a = ['<button type="button" class="msg-act" data-act="msg-copy" data-id="' + id + '" aria-label="复制这条消息" title="复制">' + ICONS.copy + '复制</button>'];
  if (m.role === 'user') a.push('<button type="button" class="msg-act" data-act="msg-edit" data-id="' + id + '" title="编辑并重发（开新分支）">' + ICONS.edit + '编辑重发</button>');
  a.push('<button type="button" class="msg-act" data-act="msg-branch" data-id="' + id + '" title="从这条消息分叉出新对话">' + ICONS.branch + '分叉</button>');
  if (m.role === 'assistant' && isLast) a.push('<button type="button" class="msg-act" data-act="msg-regen" title="用同一个问题重新生成（开新分支）">' + ICONS.refresh + '重新生成</button>');
  return '<div class="msg-actions">' + a.join('') + '</div>';
}
function msgMetaLine(m){
  const meta = m.meta || {};
  if (m.role === 'user') return '<span class="msg-meta">' + esc(String(m.created_at || '').slice(11, 16)) + '</span>';
  const bits = [];
  if (meta.model) bits.push(esc(meta.model));
  if (meta.tokens) bits.push(Number(meta.tokens).toLocaleString('en-US') + ' tokens');
  if (meta.latency_ms) bits.push((meta.latency_ms / 1000).toFixed(1) + ' 秒');
  if (m.created_at) bits.push(esc(String(m.created_at).slice(11, 16)));
  let out = '<span class="msg-meta">' + bits.join(' · ') + '</span>';
  if (meta.stopped) out += '<span class="msg-tag stop">已停止</span>';
  if (meta.mode === 'offline') out += '<span class="msg-tag">离线规则引擎</span>';
  return out;
}
function renderThread(detail){
  const msgs = detail.messages || [];
  if (!msgs.length) return renderChatEmpty();
  const tools = detail.tool_calls || [];
  const toolMap = new Map(tools.map(function(t){ return [t.id, t]; }));
  const propMap = new Map((detail.proposals || []).map(function(p){ return [p.id, p]; }));
  let html = '<div class="chat-thread" id="chat-thread"><div class="thread-inner" id="thread-inner">';
  let lastDay = '';
  msgs.forEach(function(m, idx){
    const day = String(m.created_at || '').slice(0, 10);
    if (day && day !== lastDay) { lastDay = day; html += chatDayLabel(day); }
    const isLast = idx === msgs.length - 1;
    if (m.role === 'user') {
      html += '<div class="msg user" data-mid="' + esc(m.id) + '"><div class="msg-col"><div class="bubble">' + esc(m.content) + '</div><div class="msg-foot">' + msgMetaLine(m) + msgActions(m, false) + '</div></div></div>';
      return;
    }
    const meta = m.meta || {};
    const isErr = /^模型调用失败|^模型客户端初始化失败/.test(m.content || '');
    html += '<div class="msg assistant' + (isErr ? ' error' : '') + '" data-mid="' + esc(m.id) + '"><div class="avatar-s">账</div><div class="msg-col"><div class="bubble md">' + renderMarkdown(m.content);
    const ids = meta.tool_call_ids || [];
    const tc = ids.map(function(id){ return toolMap.get(id); }).filter(Boolean);
    if (tc.length) {
      const totalMs = tc.reduce(function(s, x){ return s + (x.duration_ms || 0); }, 0);
      html += '<div class="worklog"><details><summary><span class="wl-chev">' + ICONS.chevron + '</span><span class="wl-label">工作记录</span><span class="wl-meta">' + tc.length + ' 步 · ' + fmtMs(totalMs) + '</span></summary><div class="worklog-steps">' + tc.map(stepHtml).join('') + '</div></details></div>';
    }
    if ((meta.warnings || []).length) html += meta.warnings.map(function(w){ return '<div class="msg-warn">' + ICONS.warn + '<span>' + esc(w) + '</span></div>'; }).join('');
    html += '</div><div class="msg-foot">' + msgMetaLine(m) + msgActions(m, isLast) + '</div>';
    const pids = meta.proposal_ids || (meta.proposal_id ? [meta.proposal_id] : []);
    const cards = pids.map(function(pid){ return propMap.get(pid); }).filter(Boolean);
    if (cards.length) html += '<div class="msg-proposals">' + cards.map(function(p){ return proposalCard(p); }).join('') + '</div>';
    html += '</div></div>';
  });
  html += '</div></div>';
  return html;
}
function bindChatComposer(){
  const input = $('#chat-input'), btn = $('#chat-send');
  const send = function(){
    if (!input || input.disabled) return;
    const v = (input.value || '').trim();
    if (!v) return;
    sendChat(v, S.chatConvId);
  };
  if (input) {
    input.addEventListener('keydown', function(e){
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });
    input.addEventListener('input', function(){ chatAutoGrow(); chatSaveDraft(); });
  }
  if (btn) btn.addEventListener('click', send);
  chatAutoGrow();
}
function chatAutoGrow(){
  const input = $('#chat-input'); if (!input) return;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 200) + 'px';
}
function chatSaveDraft(){
  const input = $('#chat-input'); if (!input) return;
  try { if (input.value) localStorage.setItem(chatDraftKey(), input.value); else localStorage.removeItem(chatDraftKey()); } catch(e) {}
}
async function viewChat(root, convId){
  if (!Dsh.connected) { root.innerHTML = '<div class="loading">请先连接 DSH 操作员</div>'; return; }   // 账房与 DSH 深度绑定：无备用对话通道
  S.chatConvId = convId || null;
  await DshChat.view(root, convId);
}

/* 全站连接门：DSH 未连接时挡住整个应用（账房无离线形态） */
function applyDshGate(){
  const g = $('#dsh-gate');
  if (!g) return;
  g.classList.toggle('hidden', Dsh.connected);
  if (!Dsh.connected) { const i = $('#dsh-gate-url'); if (i && document.activeElement !== i) setTimeout(function(){ try { i.focus(); } catch(e) {} }, 50); }
}

async function dshGateConnect(){
  const i = $('#dsh-gate-url'), b = $('#dsh-gate-btn'), e = $('#dsh-gate-err');
  const url = i && i.value.trim();
  if (!url) { if (e) e.textContent = '请粘贴 DSH 入口地址'; return; }
  if (b) { b.disabled = true; b.textContent = '连接中…'; }
  try {
    await Dsh.connect(url);
    if (e) e.textContent = '';
    applyBootAiChip(); applyDshGate();
    toast('已接入 DSH 操作员');
    await renderRoute();
  } catch (err) {
    if (e) e.textContent = err.message;
    if (b) { b.disabled = false; b.textContent = '连接'; }
  }
}

async function dshGateRetry(){
  const b = $('#dsh-gate-retry-btn');
  if (b) { b.disabled = true; b.textContent = '重试中…'; }
  try {
    await Dsh.init();
    applyBootAiChip(); applyDshGate();
    if (Dsh.connected) { toast('已自动连接 DSH'); await renderRoute(); }
    else { const el = $('#dsh-gate-err'); if (el) el.textContent = '服务端未配置 AI_LEDGER_DSH_URL 或 DSH 未在运行；请粘贴入口地址。'; }
  } catch (err) {
    const el = $('#dsh-gate-err'); if (el) el.textContent = err.message;
  } finally {
    if (b) { b.disabled = false; b.textContent = '重试自动连接'; }
  }
}
function onChatScroll(){
  const th = $('#chat-thread'), b = $('#chat-bottom');
  if (!th || !b) return;
  b.classList.toggle('hidden', th.scrollHeight - th.scrollTop - th.clientHeight <= 260);
}
function scrollChatBottom(smooth){
  const th = $('#chat-thread'); if (!th) return;
  th.scrollTo({ top: th.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}
function startActivePoll(convId){
  // 刷新后仍显示「正在思考」：每 2.5 秒问一次是否已跑完，跑完就重绘。
  if (S.activePoll) clearInterval(S.activePoll);
  S.activePoll = setInterval(async function(){
    try {
      const d = await api('/api/conversations/' + convId);
      if (!d.active) { clearInterval(S.activePoll); S.activePoll = null; await renderRoute(); }
    } catch(e) { /* 忽略瞬时错误 */ }
  }, 2500);
}
function chatThreadEnsure(){
  let thread = $('#chat-thread');
  if (!thread) {
    const body = $('#chat-body');
    if (!body) return null;
    const empty = body.querySelector('.chat-empty'); if (empty) empty.remove();
    thread = document.createElement('div'); thread.className = 'chat-thread'; thread.id = 'chat-thread';
    thread.innerHTML = '<div class="thread-inner" id="thread-inner"></div>';
    body.insertBefore(thread, body.firstChild);
    thread.addEventListener('scroll', onChatScroll);
  }
  return thread;
}
function chatThreadInner(){
  const t = chatThreadEnsure(); if (!t) return null;
  return t.querySelector('.thread-inner') || t;
}
function chatAppendUser(text){
  const inner = chatThreadInner(); if (!inner) return;
  const u = document.createElement('div'); u.className = 'msg user';
  u.innerHTML = '<div class="msg-col"><div class="bubble">' + esc(text) + '</div></div>';
  inner.appendChild(u);
  scrollChatBottom();
}
function chatAppendPending(){
  const inner = chatThreadInner(); if (!inner) return null;
  const p = document.createElement('div'); p.className = 'msg assistant msg-pending'; p.id = 'chat-pending';
  p.innerHTML = '<div class="avatar-s">账</div><div class="msg-col"><div class="bubble">' +
    '<div class="thinking-row"><span class="thinking-dots"><i></i><i></i><i></i></span><span class="thinking">正在思考</span><span class="tiny" id="chat-wait">已等待 0 秒</span></div>' +
    '<div class="skeleton"><i style="width:100%"></i><i style="width:88%"></i><i style="width:64%"></i></div>' +
    '<div class="msg-actions"><button type="button" class="msg-act stop-act" data-act="chat-stop" aria-label="停止生成">' + ICONS.stop + '停止生成</button></div>' +
    '</div></div>';
  inner.appendChild(p);
  scrollChatBottom();
  return p;
}
function startChatWaitTimer(){
  if (S.chatTimer) clearInterval(S.chatTimer);
  const t0 = Date.now();
  S.chatTimer = setInterval(function(){
    const el = $('#chat-wait'); if (!el) return;
    const sec = Math.floor((Date.now() - t0) / 1000);
    el.textContent = sec > 180
      ? '已等待 ' + sec + ' 秒 · 超过 3 分钟未出结果，可点「停止生成」或刷新页面'
      : '已等待 ' + sec + ' 秒 · 模型推理可能需要 30–120 秒';
  }, 1000);
  return S.chatTimer;
}
async function sendChat(text, convId){
  const input = $('#chat-input'), btn = $('#chat-send');
  if (input) { input.disabled = true; input.value = ''; input.style.height = 'auto'; }
  if (btn) btn.disabled = true;
  try { localStorage.removeItem(chatDraftKey()); } catch(e) {}
 chatAppendUser(text);
 chatAppendPending();
 startChatWaitTimer();
 let cid = convId;
  // 轮询兜底：fetch 可能因代理/连接半开永远不返回，靠 2.5s 轮询 active 状态对齐服务端，
  // 不然服务端已完成、气泡却永远「正在思考」（判例：Greeting 会话）。
  const startPoll = function(){ if (cid) startActivePoll(cid); };
 const ctrl = new AbortController();
 const timeout = setTimeout(function(){ ctrl.abort(); }, 6 * 60 * 1000);
 try {
    if (!cid) {
      const c = await api('/api/conversations', { method:'POST', body:{ title: text.slice(0,22), period: S.period } });
      cid = c.conversation.id;
      S.chatConvId = cid;
      history.replaceState(null, '', '#/chat/' + cid);
     const tt = $('.chat-title'); if (tt) tt.textContent = text.slice(0, 22);
   }
    startPoll();
   await api('/api/chat', { method:'POST', body:{ message:text, period:S.period, conversation_id: cid }, signal: ctrl.signal });
   clearTimeout(timeout);
    if (S.chatTimer) { clearInterval(S.chatTimer); S.chatTimer = null; }
    await renderRoute();
 } catch(e) {
   clearTimeout(timeout);
   if (S.chatTimer) { clearInterval(S.chatTimer); S.chatTimer = null; }
    if (e && e.name === 'AbortError') {
      // 超时取消等待 ≠ 后端停止：通知后端停止，然后用轮询等服务端落库后重绘，而不是本地拼错误气泡
      // （后端还在跑时强行重绘会看到 active=true 又挂回 pending，这里交给 startActivePoll 处理）。
      api('/api/conversations/' + cid + '/stop', { method:'POST', body:{} }).catch(function(){});
      startPoll();
      toast('等待超时（6 分钟），已通知后端停止。回复若已生成会自动显示。', 'err');
      return;
    }
   const pend = $('#chat-pending'); if (pend) pend.remove();
    const msg = (e && e.name === 'AbortError') ? '等待超时（6 分钟），已取消等待。可以重新生成。' : (e.message || String(e));
    toast(msg, 'err');
    if (input) { input.disabled = false; input.value = text; chatAutoGrow(); input.focus(); }
    if (btn) btn.disabled = false;
    const inner = chatThreadInner();
    if (inner) {
      inner.insertAdjacentHTML('beforeend', '<div class="msg assistant"><div class="avatar-s">账</div><div class="msg-col"><div class="bubble"><div class="msg-warn">' + ICONS.warn + '<span>发送失败：' + esc(msg) + '</span></div></div></div></div>');
      scrollChatBottom();
    }
  }
}

/* ───────────────────────── 消息操作 / 对话管理 ───────────────────────── */
function convById(id){
  if (Dsh.connected) return Dsh.S.sessions.get(id) || null;
  const c = (S.conversations || []).find(function(x){ return x.id === id; });
  if (c) return c;
  const d = (S.chatDetail || {}).conversation;
  return d && d.id === id ? d : null;
}
async function msgCopy(id){
  const m = ((S.chatDetail || {}).messages || []).find(function(x){ return x.id === id; });
  if (!m) return;
  try {
    await navigator.clipboard.writeText(m.content);
    toast('已复制');
    $$('[data-act="msg-copy"]').forEach(function(b){
      if (b.dataset.id === id) { const old = b.innerHTML; b.textContent = '已复制'; setTimeout(function(){ b.innerHTML = old; }, 1200); }
    });
  } catch(e) { toast('复制失败：' + e.message, 'err'); }
}
function msgEdit(id){
  const msgs = (S.chatDetail || {}).messages || [];
  const m = msgs.find(function(x){ return x.id === id; }); if (!m) return;
  openModal('<h3>编辑并重发</h3><p class="muted small">会从这条消息之前开一个新分支对话，原对话保留。</p><textarea id="msg-edit-text" class="form-input" rows="5" style="resize:vertical">' + esc(m.content) + '</textarea><div class="form-row"><button class="btn primary" data-act="msg-edit-confirm" data-id="' + esc(id) + '">发送</button><button class="btn" data-act="close-modal">取消</button></div>');
  const t = $('#msg-edit-text'); if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
}
async function msgEditConfirm(id){
  const msgs = (S.chatDetail || {}).messages || [];
  const i = msgs.findIndex(function(x){ return x.id === id; }); if (i < 0) return;
  const text = (($('#msg-edit-text') || {}).value || '').trim();
  if (!text) { toast('内容不能为空', 'err'); return; }
  const prev = i > 0 ? msgs[i - 1].id : null;
  closeModal();
  await branchConversation(prev, text);
}
async function branchConversation(throughId, thenSendText){
  try {
    const r = await api('/api/conversations/' + S.chatConvId + '/branch', { method:'POST', body:{ through: throughId || null } });
    history.pushState(null, '', '#/chat/' + r.conversation_id);
    await renderRoute();
    if (thenSendText) await sendChat(thenSendText, r.conversation_id);
    else toast('已分叉为新对话');
  } catch(e) { toast(e.message, 'err'); }
}
async function msgRegen(){
  const msgs = (S.chatDetail || {}).messages || [];
  let i = msgs.length - 1;
  while (i >= 0 && msgs[i].role !== 'user') i--;
  if (i < 0) { toast('找不到可重新生成的提问', 'err'); return; }
  const prev = i > 0 ? msgs[i - 1].id : null;
  await branchConversation(prev, msgs[i].content);
}
async function stopChat(){
  if (!S.chatConvId) return;
  const b = document.querySelector('[data-act="chat-stop"]');
  if (b) { b.disabled = true; b.textContent = '正在停止…'; }
  try {
    const r = await api('/api/conversations/' + S.chatConvId + '/stop', { method:'POST', body:{} });
    // 收尾：有在途任务 → 轮询等它退出后由 renderRoute 收起气泡；后端根本没有此任务（重启/僵尸）→
    // 直接重绘对齐，不然按钮永远停在「正在停止…」、气泡永远「正在思考」。
    if (r && r.stopped === false) { await renderRoute(); }
    else if (!S.activePoll) startActivePoll(S.chatConvId);
  }
  catch(e) { toast(e.message, 'err'); if (b) { b.disabled = false; b.innerHTML = ICONS.stop + '停止生成'; } }
}
async function dshAnswer(btn, value){
  const card = btn.closest('.interact'); const eventId = card && card.dataset.event; if (!eventId) return;
  btn.disabled = true;
  try { await DshChat.answer(eventId, { kind: 'result', value }); card.remove(); toast(value === 'allowed-once' ? '已允许' : '已拒绝'); }
  catch(e) { toast(e.message, 'err'); btn.disabled = false; }
}
async function dshAnswerQuestions(btn, skip){
  const card = btn.closest('.interact'); const eventId = card && card.dataset.event; if (!eventId) return;
  btn.disabled = true;
  try { await DshChat.answer(eventId, { kind: 'result', value: skip ? { answers: [] } : DshChat.collectAnswers(card) }); card.remove(); toast(skip ? '已跳过' : '已回答'); }
  catch(e) { toast(e.message, 'err'); btn.disabled = false; }
}
function convRename(id){
  id = id || S.chatConvId; if (!id) return;
  const c = convById(id); const cur = (c && c.title) || '';
  openModal('<h3>重命名对话</h3><p class="muted small">给这段对话起一个好认的名字。</p><input id="conv-rename-input" class="form-input" maxlength="60" value="' + esc(cur) + '"><div class="form-row"><button class="btn primary" data-act="conv-rename-confirm" data-id="' + esc(id) + '">保存</button><button class="btn" data-act="close-modal">取消</button></div>');
  const t = $('#conv-rename-input');
  if (t) {
    t.focus(); t.select();
    t.addEventListener('keydown', function(ev){ if (ev.key === 'Enter') { ev.preventDefault(); convRenameConfirm(id); } });
  }
}
async function convRenameConfirm(id){
  id = id || S.chatConvId;
  const v = ((($('#conv-rename-input') || {}).value) || '').trim();
  if (!v) { toast('名称不能为空', 'err'); return; }
  if (Dsh.connected) {
    try { await DshChat.rename(id, v); closeModal(); toast('已重命名'); }
    catch(e) { toast(e.message, 'err'); }
    return;
  }
  try { await api('/api/conversations/' + id + '/rename', { method:'POST', body:{ title: v } }); closeModal(); toast('已重命名'); await renderRoute(); }
  catch(e) { toast(e.message, 'err'); }
}
function convArchive(id){
  id = id || (Dsh.connected && DshChat.currentId()) || S.chatConvId; if (!id) return;
  const c = Dsh.connected ? { title: ((Dsh.S.sessions.get(id) || {}).title) || '新对话' } : convById(id);
  openModal('<h3>删除对话？</h3><p class="muted small">「' + esc((c && c.title) || '') + '」的聊天记录会被归档，不再出现在列表里。已入账的凭证和提案不受影响。</p><div class="form-row"><button class="btn danger solid" data-act="conv-archive-confirm" data-id="' + esc(id) + '">删除对话</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function convArchiveConfirm(id){
  id = id || (Dsh.connected && DshChat.currentId()) || S.chatConvId;
  if (Dsh.connected) {
    try {
      await DshChat.archive(id);
      closeModal(); toast('已删除对话');
      if (id === DshChat.currentId() || id === S.chatConvId) { history.pushState(null, '', '#/chat'); await renderRoute(); }
    } catch(e) { toast(e.message, 'err'); }
    return;
  }
  try {
    await api('/api/conversations/' + id + '/archive', { method:'POST', body:{} });
    closeModal(); toast('已删除对话');
    if (id === S.chatConvId) location.hash = '#/chat'; else await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
function chatTocHtml(){
  const msgs = ((S.chatDetail || {}).messages || []).filter(function(m){ return m.role === 'user'; });
  if (!msgs.length) return '<div class="pop-empty">还没有提问</div>';
  return '<div class="pop-title">提问导航 · ' + msgs.length + ' 条</div>' + msgs.map(function(m, i){
    return '<button type="button" class="pop-item toc-item" data-act="chat-jump" data-mid="' + esc(m.id) + '" role="menuitem"><span class="qi">' + (i + 1) + '</span><span class="toc-text">' + esc(stripMd(m.content).slice(0, 48)) + '</span><span class="toc-time">' + esc(String(m.created_at || '').slice(11, 16)) + '</span></button>';
  }).join('');
}
function convListPopHtml(){
  if (Dsh.connected) return DshChat.listPopHtml();
  if (!S.conversations.length) return '<div class="pop-empty">还没有对话</div>';
  return '<div class="pop-title">历史对话</div>' + S.conversations.map(function(c){
    return '<a class="pop-item conv-pop-item' + (c.id === S.chatConvId ? ' selected' : '') + '" href="#/chat/' + esc(c.id) + '"><span class="grow">' + esc(c.title || '新对话') + '</span>' + (c.active ? '<span class="conv-flag"><span class="dot"></span>生成中</span>' : '') + '<span class="toc-time">' + esc(convTimeLabel(c.last_message_at || c.created_at)) + '</span></a>';
  }).join('');
}

/* ───────────────────────── 设置 ───────────────────────── */
async function viewSettings(root){
  const pol = await api('/api/policies');
  const ev = await api('/api/events?limit=40');
  const bks = await api('/api/backups');
  // 模型配置卡已随「与 DSH 深度绑定」下线：对话一律由 DSH 操作员完成，不再有自设 LLM provider。
  const aiCard = '';
  const c = S.boot.company;
  const bkList = (bks.backups || []).slice(0,10).map(b => '<div class="kv"><span class="tiny">' + esc(b.file) + ' · ' + (b.size_bytes/1024).toFixed(1) + ' KB' + (b.manifest && b.manifest.counts ? ' · 凭证 ' + b.manifest.counts.vouchers : '') + '</span><button class="btn sm" data-act="backup-restore" data-file="' + esc(b.file) + '">恢复</button></div>').join('') || '<div class="tiny">还没有备份。</div>';
  const backupCard = '<div class="card"><h3 class="h3">备份 / 恢复 / 导出</h3><div class="row"><button class="btn primary" data-act="backup-create">立即备份</button><a class="btn" href="/api/export?format=json" target="_blank">导出 JSON</a><a class="btn" href="/api/export?format=beancount" target="_blank">导出 Beancount</a><a class="btn" href="/api/export?format=csv" target="_blank">导出 CSV(zip)</a></div><div class="mt12">' + bkList + '</div><div class="row mt12"><button class="btn" data-act="eval-run">运行 100 条 AI 评测（离线规则）</button><button class="btn" data-act="eval-llm-run">用模型跑 21 条分类评测</button><span id="eval-result" class="tiny"></span><span id="eval-llm-result" class="tiny"></span></div><div class="tiny mt8">备份 = 一致性 DB 快照 + manifest（sha256/计数/审计链）+ data/*.json；恢复前自动再做一份 pre-restore 备份。</div></div>';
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
    aiCard +
    DshChat.settingsCard() +
    '<div class="card"><h3 class="h3">科目表（66 个标准科目 + 二级明细）</h3>' + acctGroups + '</div>' +
  '</div><div>' +
    '<div class="card"><h3 class="h3">政策库（' + (pol.policies || []).length + ' 条）</h3>' + (pol.policies || []).map(p => '<div class="policy-item"><div class="p-title">' + esc(p.doc_no) + '</div><div class="p-body">' + esc(p.title) + '<br>' + esc(p.summary) + '<br><span class="tiny">生效 ' + esc(p.effective_from) + ' → ' + esc(p.effective_to || '长期') + ' · 最后核对 ' + esc(p.last_checked_at) + ' · <a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a></span></div></div>').join('') + '</div>' +
    backupCard +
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

/* 模型配置（自设 LLM provider）已随「与 DSH 深度绑定」整体下线：对话一律由 DSH 操作员完成。 */
function aiFormValues(){
  return { preset: (($('#ai-preset') || {}).value || ''), base_url: ((($('#ai-base-url') || {}).value || '')).trim(), model: ((($('#ai-model') || {}).value || '')).trim(), api_key: ((($('#ai-api-key') || {}).value || '')).trim() };
}
async function aiSaveConfig(){
  const f = aiFormValues();
  if (!f.base_url) { toast('请填写接口地址', 'err'); return; }
  if (!f.model) { toast('请填写模型名', 'err'); return; }
  try {
    const r = await api('/api/settings/ai', { method: 'POST', body: f });
    toast('已保存并启用 · ' + r.model);
    S.boot = await api('/api/bootstrap'); applyBootAiChip();
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function aiTestConnection(){
  const f = aiFormValues();
  const out = $('#ai-test-result');
  if (out) out.textContent = '正在请求模型…（最长 30 秒）';
  try {
    const r = await api('/api/settings/ai/test', { method: 'POST', body: f });
    if (out) out.innerHTML = r.ok
      ? '✓ 连接成功 · ' + r.latency_ms + ' ms · 模型 ' + esc(r.model || '') + (r.reply ? ' · 回复：' + esc(r.reply) : '') + (r.usage && r.usage.total_tokens != null ? ' · tokens ' + r.usage.total_tokens : '')
      : '✗ 连接失败：' + esc(r.error || '未知错误');
  } catch(e) { if (out) out.textContent = '✗ ' + e.message; }
}
async function aiClearConfig(){
  if (!confirm('切回离线规则引擎？已保存的模型配置（含 API Key）会被删除。')) return;
  try {
    const r = await api('/api/settings/ai', { method: 'POST', body: { clear: true } });
    toast(r.mode === 'llm' ? '已清除保存的配置（环境变量配置仍生效）' : '已切回离线规则引擎');
    S.boot = await api('/api/bootstrap'); applyBootAiChip();
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}

/* ───────────────────────── global events ───────────────────────── */
document.addEventListener('click', async (e) => {
  if (e.target && e.target.matches && e.target.matches('[data-modal-mask]')) { closeModal(); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (POP && POP.el.contains(el)) popClose();
  try {
    if (act === 'quick') { quickSend(el.dataset.text); }
    else if (act === 'new-chat') {
      // DSH 也改成「先到空白对话页、发首条消息时才真正建会话」：
      // 以前这里直接 session/create，点一下「新对话」就在侧栏留下一个还没消息的空白会话。
      if (location.hash === '#/chat') await renderRoute(); else location.hash = '#/chat';
    }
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
    else if (act === 'invoice-proposal') { await invoiceMakeProposal(el.dataset.id); }
    else if (act === 'invoice-verify') { await openInvoiceVerify(el.dataset.id); }
    else if (act === 'invoice-verify-confirm') { await submitInvoiceVerify(el.dataset.id); }
    else if (act === 'invoice-ignore') { await invoiceIgnore(el.dataset.id); }
    else if (act === 'bank-account') { S.bankAccount = el.dataset.id; await renderRoute(); }
    else if (act === 'bank-auto') { await bankAutoMatch(); }
    else if (act === 'bank-candidates') { await openBankCandidates(el.dataset.id); }
    else if (act === 'bank-match') { await bankManualMatch(el.dataset.id, el.dataset.voucher); }
    else if (act === 'bank-unmatch') { await bankUnmatch(el.dataset.id); }
    else if (act === 'bank-ignore') { await bankIgnore(el.dataset.id); }
    else if (act === 'bank-reconcile') { await bankReconcile(); }
    else if (act === 'bank-add-account') { openBankAccountModal(); }
    else if (act === 'bank-add-account-confirm') { await submitBankAccount(); }
    else if (act === 'asset-add') { openAssetModal(); }
    else if (act === 'asset-add-confirm') { await submitAsset(); }
    else if (act === 'asset-schedule') { await openAssetSchedule(el.dataset.id); }
    else if (act === 'asset-depreciation') { await assetRunDepreciation(); }
    else if (act === 'prepaid-add') { openPrepaidModal(); }
    else if (act === 'prepaid-add-confirm') { await submitPrepaid(); }
    else if (act === 'prepaid-amortize') { await prepaidRunAmortization(); }
    else if (act === 'payroll-propose') { await payrollPropose(el.dataset.id); }
    else if (act === 'payroll-confirm') { await payrollConfirm(el.dataset.id); }
    else if (act === 'packet') { await openPacketForObligation(el.dataset.obligation); }
    else if (act === 'packet-submit') { await packetSubmit(el.dataset.id); }
    else if (act === 'packet-receipt-form') { openPacketReceiptForm(el.dataset.id); }
    else if (act === 'packet-receipt-confirm') { await submitPacketReceipt(el.dataset.id); }
    else if (act === 'backup-create') { await backupCreate(); }
    else if (act === 'backup-restore') { await backupRestore(el.dataset.file); }
    else if (act === 'eval-run') { await runEvalFromSettings(); }
    else if (act === 'eval-llm-run') { await runLlmEvalFromSettings(); }
    else if (act === 'budget-set') { openBudgetModal(); }
    else if (act === 'budget-set-confirm') { await submitBudget(); }
    else if (act === 'scenario-open') { openScenarioModal(); }
    else if (act === 'scenario-confirm') { await submitScenario(); }
    else if (act === 'year-end-close') { await doYearEndClose(); }
    else if (act === 'reimburse-open') { openReimburseModal(); }
    else if (act === 'reimburse-confirm') { await submitReimburse(); }
    else if (act === 'chat-stop') { await stopChat(); }
    else if (act === 'chat-bottom') { if (Dsh.connected && document.getElementById('dsh-thread')) { const th = document.getElementById('dsh-thread'); th.scrollTo({ top: th.scrollHeight, behavior: 'smooth' }); } else scrollChatBottom(true); }
    else if (act === 'dsh-suggest') { if (S.view === 'chat' && Dsh.connected) await DshChat.sendPrompt(el.dataset.text); else quickSend(el.dataset.text); }
    else if (act === 'dsh-stop') { await DshChat.stop(); }
    else if (act === 'dsh-continue') { try { await Dsh.continueSession(DshChat.currentId()); } catch(e) { toast(e.message, 'err'); } }
    else if (act === 'dsh-copy') { const bubble = el.closest('.msg').querySelector('.bubble.md'); if (!bubble) return; try { await navigator.clipboard.writeText(bubble.innerText); toast('已复制'); } catch(e) { toast('复制失败：' + e.message, 'err'); } }
    else if (act === 'dsh-approve' || act === 'dsh-reject') { await dshAnswer(el, act === 'dsh-approve' ? 'allowed-once' : 'rejected'); }
    else if (act === 'dsh-answer' || act === 'dsh-skip') { await dshAnswerQuestions(el, act === 'dsh-skip'); }
    else if (act === 'dsh-attach-remove') { DshChat.removeAttachment(el.dataset.i); }
    else if (act === 'dsh-model') { await DshChat.openModelMenu(el); }
    else if (act === 'dsh-model-pick') { await DshChat.pickModel(el.dataset.provider, el.dataset.model); }
    else if (act === 'dsh-effort') { await DshChat.pickEffort(el.dataset.effort); }
    else if (act === 'dsh-mode') { await DshChat.openPresetMenu(el); }
    else if (act === 'dsh-preset-pick') { await DshChat.pickPreset(el.dataset.preset); }
    else if (act === 'dsh-q-now') { await DshChat.queueNow(Number(el.dataset.i)); }
    else if (act === 'dsh-q-del') { DshChat.queueDel(Number(el.dataset.i)); }
    else if (act === 'dsh-perm') { await DshChat.openPermMenu(el); }
    else if (act === 'dsh-perm-pick') { await DshChat.pickPerm(el.dataset.preset); }
    else if (act === 'dsh-voice') { DshChat.toggleVoice(); }
    else if (act === 'dsh-skill') { DshChat.pickSkill(el.dataset.skill); }
    else if (act === 'dsh-connect') { await DshChat.connectFromSettings(); }
   else if (act === 'dsh-gate-connect') { await dshGateConnect(); }
    else if (act === 'dsh-gate-retry') { await dshGateRetry(); }
    else if (act === 'dsh-reconnect') { try { await Dsh.connect(''); toast('已重新连接'); } catch(e) { toast(e.message, 'err'); } }
    else if (act === 'msg-copy') { await msgCopy(el.dataset.id); }
    else if (act === 'msg-edit') { msgEdit(el.dataset.id); }
    else if (act === 'msg-edit-confirm') { await msgEditConfirm(el.dataset.id); }
    else if (act === 'msg-branch') { await branchConversation(el.dataset.id, null); }
    else if (act === 'msg-regen') { await msgRegen(); }
    else if (act === 'conv-rename') { convRename(el.dataset.id); }
    else if (act === 'conv-rename-confirm') { await convRenameConfirm(el.dataset.id); }
    else if (act === 'conv-archive') { convArchive(el.dataset.id); }
    else if (act === 'conv-archive-confirm') { await convArchiveConfirm(el.dataset.id); }
    else if (act === 'period-pick') { const p = el.dataset.period; if (p && p !== S.period) { S.period = p; localStorage.setItem('ai-ledger-period', p); S.taxOverride = {special:0, unissued:0}; await renderRoute(); } }
    else if (act === 'chat-toc') { popOpen(el, chatTocHtml(), 'toc-pop'); }
    else if (act === 'chat-jump') {
      const target = document.querySelector('.msg[data-mid="' + el.dataset.mid + '"]');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        target.classList.add('flash');
        setTimeout(function(){ target.classList.remove('flash'); }, 1600);
      }
    }
    else if (act === 'conv-menu') {
      e.preventDefault(); e.stopPropagation();
      const id = el.dataset.id;
      popOpen(el, '<div class="pop-title">对话操作</div>' + popItem('conv-rename', '重命名', { ico: ICONS.pencil, attrs: ' data-id="' + esc(id) + '"' }) + popItem('conv-archive', '删除', { ico: ICONS.trash, cls: 'danger', attrs: ' data-id="' + esc(id) + '"' }), 'chat-pop');
    }
    else if (act === 'conv-list-pop') { popOpen(el, convListPopHtml(), 'conv-pop'); }
  } catch(err) { toast(err.message || String(err), 'err'); }
});

document.addEventListener('change', (e) => {
});

boot();


/* ───────────────────────── V1.1：银行 ───────────────────────── */
async function viewBank(root){
  const accts = await api('/api/bank/accounts');
  const accounts = accts.accounts || [];
  if (!S.bankAccount || !accounts.some(a => a.id === S.bankAccount)) S.bankAccount = accounts.length ? accounts[0].id : null;
  const acc = accounts.find(a => a.id === S.bankAccount);
  if (!acc) { root.innerHTML = '<h1 class="h1">银行</h1><div class="card empty">还没有银行账户。</div>'; return; }
  const txns = (await api('/api/bank/transactions?account_id=' + encodeURIComponent(acc.id) + '&period=' + S.period)).transactions || [];
  let rec = null;
  try { rec = await api('/api/bank/reconciliation?account_id=' + encodeURIComponent(acc.id) + '&period=' + S.period + '&saved=1'); } catch(e) { rec = null; }
  const chips = accounts.map(a => '<button class="chip ' + (a.id === acc.id ? 'active' : '') + '" data-act="bank-account" data-id="' + esc(a.id) + '">' + esc(a.name) + ' · ' + esc(a.ledger_code) + '</button>').join('');
  const rows = txns.length ? txns.map(t => {
    const dir = t.direction === 'in' ? '<span class="badge jade">收入</span>' : '<span class="badge">支出</span>';
    let st, ops;
    if (t.match_status === 'matched') {
      st = '<span class="badge jade">已匹配</span>';
      ops = (t.voucher_id ? '<a class="btn sm" href="#/ledger/' + esc(t.voucher_id) + '">' + esc(t.voucher_no || '看凭证') + '</a>' : '') + '<button class="btn sm ghost" data-act="bank-unmatch" data-id="' + esc(t.id) + '">取消匹配</button>';
    } else if (t.match_status === 'ignored') {
      st = '<span class="badge">已忽略</span>'; ops = '<button class="btn sm" data-act="bank-unmatch" data-id="' + esc(t.id) + '">恢复</button>';
    } else {
      st = '<span class="badge amber">待匹配</span>';
      ops = '<button class="btn sm" data-act="bank-candidates" data-id="' + esc(t.id) + '">找候选</button><button class="btn sm ghost" data-act="bank-ignore" data-id="' + esc(t.id) + '">忽略</button>';
    }
    return '<tr><td class="num">' + esc(t.txn_date) + '</td><td>' + dir + ' <b class="num">' + fmt(t.amount_cents) + '</b></td><td>' + esc(t.counterparty || '') + '<div class="tiny">' + esc(t.memo || '') + '</div></td><td class="num">' + (t.balance_cents == null ? '—' : fmt(t.balance_cents)) + '</td><td>' + st + '</td><td>' + ops + '</td></tr>';
  }).join('') : '<tr><td colspan="6" class="empty">本期还没有导入银行流水。</td></tr>';
  const recHtml = rec ? (
    '<div class="card"><h3 class="h3">余额调节表 · ' + esc(S.period) + ' <span class="badge ' + (rec.reconciled ? 'jade' : 'red') + '">' + (rec.reconciled ? '调节后相等' : '仍有差异') + '</span></h3>' +
    '<div class="grid-2" style="grid-template-columns:1fr 1fr"><div>' +
      '<div class="kv"><span>银行对账单余额</span><span class="v">' + fmt(rec.statement_balance_cents) + '</span></div>' +
      '<div class="kv"><span>加：企业已收、银行未收</span><span class="v">' + fmt((rec.book_side || []).filter(x => x.direction === 'in').reduce((s,x) => s + x.amount_cents, 0)) + '</span></div>' +
      '<div class="kv"><span>减：企业已付、银行未付</span><span class="v">' + fmt((rec.book_side || []).filter(x => x.direction === 'out').reduce((s,x) => s + x.amount_cents, 0)) + '</span></div>' +
      '<div class="kv"><span>调节后银行余额</span><span class="v">' + fmt(rec.adjusted_bank_cents) + '</span></div>' +
    '</div><div>' +
      '<div class="kv"><span>企业账面余额</span><span class="v">' + fmt(rec.ledger_balance_cents) + '</span></div>' +
      '<div class="kv"><span>加：银行已收、企业未收</span><span class="v">' + fmt((rec.bank_side || []).filter(x => x.direction === 'in').reduce((s,x) => s + x.amount_cents, 0)) + '</span></div>' +
      '<div class="kv"><span>减：银行已付、企业未付</span><span class="v">' + fmt((rec.bank_side || []).filter(x => x.direction === 'out').reduce((s,x) => s + x.amount_cents, 0)) + '</span></div>' +
      '<div class="kv"><span>调节后账面余额</span><span class="v">' + fmt(rec.adjusted_book_cents) + '</span></div>' +
    '</div></div>' +
    '<div class="tiny mt8">差异 ' + fmt(rec.difference_cents) + ' · 银行已记企业未记 ' + (rec.bank_side || []).length + ' 笔 · 企业已记银行未记 ' + (rec.book_side || []).length + ' 笔</div></div>'
  ) : '<div class="card empty">还没有生成余额调节表。导入流水后点「生成余额调节表」。</div>';
  root.innerHTML = '<h1 class="h1">银行</h1>' +
    '<div class="row" style="margin-bottom:10px">' + chips + '<button class="chip" data-act="bank-add-account">＋ 新增账户</button></div>' +
    '<div class="card"><div class="row between"><div><div class="strong">' + esc(acc.name) + ' <span class="tiny">→ 科目 ' + esc(acc.ledger_code) + '</span></div><div class="tiny">账面余额 ' + fmt(acc.ledger_balance_cents || 0) + ' · 未匹配 ' + (acc.unmatched_count || 0) + ' 笔</div></div>' +
      '<div class="row"><label class="btn primary" style="display:inline-block;cursor:pointer">导入流水（CSV / JSON / XLSX）<input id="bank-file" type="file" accept=".csv,.json,.xlsx,.xls" style="display:none"></label><button class="btn" data-act="bank-auto">自动匹配</button></div></div>' +
      '<div class="tiny mt8">CSV 列名支持：交易日期 / 摘要 / 对方户名 / 交易金额 / 收支方向 / 余额 / 流水号（同义词自动识别）；导入文件按 SHA-256 归档去重。</div></div>' +
    '<div class="section-row"><h2>流水</h2><span class="tiny">' + txns.length + ' 笔</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>方向 / 金额</th><th>对方 / 摘要</th><th class="right">余额</th><th>匹配</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="section-row"><h2>余额调节</h2><div class="row"><input id="bank-stmt-balance" class="form-input" style="width:170px" type="number" step="0.01" placeholder="对账单余额（元）" value="' + (rec ? (rec.statement_balance_cents / 100).toFixed(2) : '') + '"><button class="btn" data-act="bank-reconcile">生成余额调节表</button></div></div>' + recHtml;
  const f = $('#bank-file');
  if (f) f.addEventListener('change', async () => {
    const file = f.files && f.files[0]; if (!file) return;
    try {
      toast('正在导入 ' + file.name + ' …');
      const b64 = await readFileBase64(file);
      const r = await api('/api/bank/import', { method:'POST', body:{ account_id: acc.id, filename:file.name, mime:file.type || '', content_base64:b64 } });
      toast('导入完成：新增 ' + r.imported + ' 笔，重复 ' + (r.duplicates || 0) + ' 笔');
      await renderRoute();
    } catch(e) { toast(e.message, 'err'); }
  });
}
function openBankAccountModal(){
  openModal('<h3>新增银行账户</h3><div class="form-row"><input id="ba-name" class="form-input" placeholder="账户名（如 微众银行）"></div><div class="form-row"><input id="ba-bank" class="form-input" placeholder="银行名称"></div><div class="form-row"><input id="ba-no" class="form-input" placeholder="账号（可选）"></div><div class="form-row"><input id="ba-open" class="form-input" type="number" step="0.01" placeholder="期初余额（元，可选）"><select id="ba-ledger" class="form-input"><option value="1002.01">1002.01 银行存款—微众银行</option><option value="1002.02">1002.02 银行存款—平安银行</option></select></div><div class="form-row"><button class="btn primary" data-act="bank-add-account-confirm">保存</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitBankAccount(){
  const name = ($('#ba-name') || {}).value || ''; if (!name.trim()) { toast('账户名必填', 'err'); return; }
  const opening = Math.round(parseFloat(($('#ba-open') || {}).value || '0') * 100) || 0;
  try {
    await api('/api/bank/accounts', { method:'POST', body:{ name: name, bank: ($('#ba-bank') || {}).value || '', account_no: ($('#ba-no') || {}).value || '', opening_cents: opening, ledger_code: ($('#ba-ledger') || {}).value || '1002.01' } });
    toast('已新增账户'); closeModal(); await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function openBankCandidates(txnId){
  try {
    const r = await api('/api/bank/transactions/' + txnId + '/candidates');
    const cands = r.candidates || [];
    const html = cands.length ? cands.map(c => '<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:12px"><div><div class="strong">' + esc(c.no || '') + ' · ' + esc(c.date || '') + '</div><div class="tiny">' + esc(c.summary || '') + ' · 相似度 ' + (c.score || 0) + '</div></div><div class="row"><button class="btn sm" data-act="open-voucher" data-id="' + esc(c.voucher_id) + '">看凭证</button><button class="btn sm primary" data-act="bank-match" data-id="' + esc(txnId) + '" data-voucher="' + esc(c.voucher_id) + '">匹配这笔</button></div></div>').join('') : '<div class="empty">没有金额、日期、方向都匹配的凭证候选。可以手工核对后到账本页查看。</div>';
    openModal('<h3>匹配候选凭证</h3><p class="muted small">只列出已过账、日期 ±7 天、金额与方向一致的凭证。</p>' + html, true);
  } catch(e) { toast(e.message, 'err'); }
}
async function bankReconcile(){
  const acc = S.bankAccount; if (!acc) return;
  let q = '/api/bank/reconciliation?account_id=' + encodeURIComponent(acc) + '&period=' + S.period;
  const el = $('#bank-stmt-balance');
  if (el && el.value !== '') q += '&statement_balance_cents=' + Math.round(parseFloat(el.value) * 100);
  try { await api(q); toast('余额调节表已生成'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}

/* ───────────────────────── V1.1：资产 ───────────────────────── */
async function viewAssets(root){
  const [ar, pr, rd] = await Promise.all([api('/api/assets'), api('/api/prepaid'), api('/api/rd?period=' + S.period)]);
  const assets = ar.assets || []; const prepaid = pr.items || [];
  const aRows = assets.length ? assets.map(a => '<tr><td><b>' + esc(a.name) + '</b><div class="tiny">' + esc(a.category || '') + ' · ' + esc(a.purchase_date) + '</div></td><td class="num">' + fmt(a.original_cost_cents) + '</td><td class="num">' + fmt(a.monthly_depreciation_cents) + '</td><td class="num">' + fmt(a.accumulated_cents) + '</td><td class="num">' + fmt(a.remaining_cents) + '</td><td>' + (a.status === 'depreciated' ? '<span class="badge">已提完</span>' : '<span class="badge jade">使用中</span>') + '</td><td><button class="btn sm" data-act="asset-schedule" data-id="' + esc(a.id) + '">折旧计划</button></td></tr>').join('') : '<tr><td colspan="7" class="empty">还没有固定资产卡片。点击「新增资产」。</td></tr>';
  const pRows = prepaid.length ? prepaid.map(p => '<tr><td><b>' + esc(p.name) + '</b><div class="tiny">' + esc(p.start_period) + ' 起 · ' + p.months + ' 个月 · 借 ' + esc(p.expense_account) + ' / 贷 ' + esc(p.asset_account) + '</div></td><td class="num">' + fmt(p.total_cents) + '</td><td class="num">' + fmt(p.monthly_cents) + '</td><td class="num">' + fmt(p.amortized_cents) + '</td><td class="num">' + fmt(p.remaining_cents) + '</td><td>' + p.posted_months + '/' + p.months + ' 期</td></tr>').join('') : '<tr><td colspan="6" class="empty">没有待摊费用项目。</td></tr>';
  const rdEntries = (rd.entries || []).length ? rd.entries.map(e => '<div class="kv"><span class="tiny">' + esc(e.date) + ' · ' + esc(e.no) + ' · ' + esc(e.summary) + ' · ' + esc(e.account_name) + '</span><span class="v">' + fmt(e.amount_cents) + '</span></div>').join('') : '<div class="tiny">本期没有研发支出。</div>';
  root.innerHTML = '<h1 class="h1">资产</h1>' +
    '<div class="card"><div class="row between"><div><h3 class="h3">固定资产卡片</h3><div class="tiny">直线法 · 当月增加次月起计提 · 最后一个月补差</div></div><div class="row"><button class="btn" data-act="asset-add">＋ 新增资产</button><button class="btn primary" data-act="asset-depreciation">生成本期折旧提案</button></div></div>' +
    '<div class="table-wrap mt12"><table class="table"><thead><tr><th>资产</th><th class="right">原值</th><th class="right">月折旧</th><th class="right">累计折旧</th><th class="right">净值</th><th>状态</th><th></th></tr></thead><tbody>' + aRows + '</tbody></table></div></div>' +
    '<div class="card"><div class="row between"><div><h3 class="h3">待摊费用</h3><div class="tiny">按受益期平均摊销，确认提案后过账</div></div><div class="row"><button class="btn" data-act="prepaid-add">＋ 新增待摊</button><button class="btn primary" data-act="prepaid-amortize">生成本期摊销提案</button></div></div>' +
    '<div class="table-wrap mt12"><table class="table"><thead><tr><th>项目</th><th class="right">总额</th><th class="right">月摊销</th><th class="right">已摊</th><th class="right">剩余</th><th>进度</th></tr></thead><tbody>' + pRows + '</tbody></table></div></div>' +
    '<div class="card"><h3 class="h3">研发支出辅助账 · ' + esc(S.period) + '</h3><div class="row" style="gap:24px"><div><div class="tiny">归集总额</div><div class="strong num">' + fmt(rd.total_cents) + '</div></div><div><div class="tiny">研发支出（4301）</div><div class="strong num">' + fmt(rd.rd_cost_cents) + '</div></div><div><div class="tiny">费用化（5602.10）</div><div class="strong num">' + fmt(rd.expensed_cents) + '</div></div></div>' + rdEntries + '<div class="tiny mt8">' + esc(rd.note || '') + '</div></div>';
}
function openAssetModal(){
  openModal('<h3>新增固定资产</h3><div class="form-row"><input id="as-name" class="form-input" placeholder="资产名称（如 MacBook Pro）"><input id="as-cat" class="form-input" placeholder="类别（电子设备）"></div><div class="form-row"><input id="as-date" class="form-input" type="date" value="2026-12-01"><input id="as-cost" class="form-input" type="number" step="0.01" placeholder="原值（元）"></div><div class="form-row"><input id="as-salvage" class="form-input" type="number" step="0.01" placeholder="净残值（元，默认 0）"><input id="as-life" class="form-input" type="number" placeholder="使用月数（如 36）"></div><div class="form-row"><button class="btn primary" data-act="asset-add-confirm">保存</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitAsset(){
  const name = ($('#as-name') || {}).value || ''; if (!name.trim()) { toast('资产名称必填', 'err'); return; }
  const cost = Math.round(parseFloat(($('#as-cost') || {}).value || '0') * 100) || 0;
  const salvage = Math.round(parseFloat(($('#as-salvage') || {}).value || '0') * 100) || 0;
  const life = parseInt(($('#as-life') || {}).value || '0', 10) || 0;
  try {
    await api('/api/assets', { method:'POST', body:{ name: name, category: ($('#as-cat') || {}).value || '电子设备', purchase_date: ($('#as-date') || {}).value || S.period + '-01', original_cost_cents: cost, salvage_cents: salvage, useful_life_months: life } });
    toast('已新增资产'); closeModal(); await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function openAssetSchedule(id){
  try {
    const d = await api('/api/assets/' + id);
    const rows = (d.schedule || []).map(s => '<tr><td>' + esc(s.period) + '</td><td class="right num">' + fmt(s.amount_cents) + '</td><td>' + (s.posted ? '<span class="badge jade">已入账</span>' : '<span class="badge">未计提</span>') + '</td><td>' + (s.voucher_id ? '<a class="tiny" href="#/ledger/' + esc(s.voucher_id) + '">看凭证</a>' : '') + '</td></tr>').join('');
    openModal('<h3>' + esc(d.asset.name) + ' · 折旧计划</h3><div class="tiny">原值 ' + fmt(d.asset.original_cost_cents) + ' · 净残值 ' + fmt(d.asset.salvage_cents) + ' · ' + d.asset.useful_life_months + ' 个月 · 首期 ' + esc(d.asset.first_period) + '</div><div class="table-wrap mt12"><table class="table"><thead><tr><th>期间</th><th class="right">月折旧</th><th>状态</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>', true);
  } catch(e) { toast(e.message, 'err'); }
}
function openPrepaidModal(){
  openModal('<h3>新增待摊费用</h3><div class="form-row"><input id="pp-name" class="form-input" placeholder="项目名称（如 一年域名费）"><input id="pp-total" class="form-input" type="number" step="0.01" placeholder="总额（元）"></div><div class="form-row"><input id="pp-start" class="form-input" placeholder="开始期间 YYYY-MM" value="' + S.period + '"><input id="pp-months" class="form-input" type="number" placeholder="摊销月数"></div><div class="form-row"><select id="pp-exp" class="form-input"><option value="5602.09">5602.09 管理费用—摊销费</option><option value="5602.02">5602.02 管理费用—办公费</option><option value="5602.07">5602.07 管理费用—租金</option></select><select id="pp-asset" class="form-input"><option value="1123">1123 预付账款</option><option value="1801">1801 长期待摊费用</option></select></div><div class="form-row"><button class="btn primary" data-act="prepaid-add-confirm">保存</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitPrepaid(){
  const name = ($('#pp-name') || {}).value || ''; if (!name.trim()) { toast('项目名称必填', 'err'); return; }
  const total = Math.round(parseFloat(($('#pp-total') || {}).value || '0') * 100) || 0;
  const months = parseInt(($('#pp-months') || {}).value || '0', 10) || 0;
  try {
    await api('/api/prepaid', { method:'POST', body:{ name: name, total_cents: total, start_period: ($('#pp-start') || {}).value || S.period, months: months, expense_account: ($('#pp-exp') || {}).value, asset_account: ($('#pp-asset') || {}).value } });
    toast('已新增待摊项目'); closeModal(); await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}

/* ───────────────────────── V1.1：工资 ───────────────────────── */
async function viewPayroll(root){
  const [rr, ee] = await Promise.all([api('/api/payroll/runs?period=' + S.period), api('/api/employees')]);
  const runs = rr.runs || []; const emps = ee.employees || [];
  const rows = runs.length ? runs.map(r => {
    let ops = '';
    if (r.status === 'draft') ops = '<button class="btn sm primary" data-act="payroll-propose" data-id="' + esc(r.id) + '">生成 3 张提案</button>';
    else if (r.status === 'proposed') ops = '<button class="btn sm primary" data-act="payroll-confirm" data-id="' + esc(r.id) + '">一键确认整组</button>';
    else ops = '<span class="badge jade">已入账</span>';
    return '<tr><td><b>' + esc(r.employee_name) + '</b><div class="tiny">' + esc(r.period) + '</div></td><td class="num">' + fmt(r.gross_cents) + '</td><td class="num">' + fmt(r.personal_social_cents) + '</td><td class="num">' + fmt(r.unit_social_cents) + '</td><td class="num">' + fmt(r.iit_cents) + '</td><td class="num"><b>' + fmt(r.net_cents) + '</b></td><td>' + ops + '</td></tr>';
  }).join('') : '<tr><td colspan="7" class="empty">本期还没有工资表。导入 CSV 后自动计算社保与累计预扣个税。</td></tr>';
  const empRows = emps.map(e => '<tr><td>' + esc(e.name) + '</td><td>' + esc(e.position || '') + '</td><td class="num">' + fmt(e.gross_cents) + '</td><td class="num">' + fmt(e.declared_wage_cents) + '</td><td class="num">' + fmt(e.special_deduction_cents) + '</td><td>' + (e.deep_hukou ? '深户' : '非深户') + '</td></tr>').join('');
  root.innerHTML = '<h1 class="h1">工资</h1>' +
    '<div class="card"><div class="row between"><div><h3 class="h3">导入工资表</h3><div class="tiny">CSV / JSON：姓名, 应发工资, 社保缴费工资, 专项附加扣除, 深户（金额单位元）</div></div><label class="btn primary" style="display:inline-block;cursor:pointer">选择工资表文件<input id="payroll-file" type="file" accept=".csv,.json" style="display:none"></label></div></div>' +
    '<div class="section-row"><h2>' + esc(S.period) + ' 工资运行</h2><span class="tiny">每个员工 3 张凭证：计提工资 / 发放工资 / 单位社保 · 可整组确认</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>员工</th><th class="right">应发</th><th class="right">个人社保</th><th class="right">单位社保</th><th class="right">个税</th><th class="right">实发</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="section-row"><h2>员工</h2><span class="tiny">' + emps.length + ' 人</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>姓名</th><th>岗位</th><th class="right">应发工资</th><th class="right">社保缴费工资</th><th class="right">专项附加扣除</th><th>户籍</th></tr></thead><tbody>' + empRows + '</tbody></table></div>';
  const f = $('#payroll-file');
  if (f) f.addEventListener('change', async () => {
    const file = f.files && f.files[0]; if (!file) return;
    try {
      toast('正在导入 ' + file.name + ' …');
      const b64 = await readFileBase64(file);
      const r = await api('/api/payroll/import', { method:'POST', body:{ period:S.period, filename:file.name, content_base64:b64 } });
      toast('已导入 ' + r.count + ' 条工资运行');
      await renderRoute();
    } catch(e) { toast(e.message, 'err'); }
  });
}

/* ───────────────────────── V1.1：发票查验 / 申报包 ───────────────────────── */
async function openInvoiceVerify(id){
  try {
    const t = await api('/api/invoices/' + id + '/verification-task');
    const f = t.fields || {};
    const steps = (t.steps || []).map((s,i) => '<li>' + esc(s) + '</li>').join('');
    openModal('<h3>发票查验 · 人工 handoff</h3><div class="tiny">发票 ' + esc(f.invoice_no || '') + ' · 日期 ' + esc(f.invoice_date || '') + ' · 价税合计 ' + fmt(f.total_cents || 0) + ' · 销售方 ' + esc(f.seller || '') + '</div>' +
      '<div class="small mt8">全国增值税发票查验平台：<a href="' + esc(t.url) + '" target="_blank" rel="noreferrer">' + esc(t.url) + '</a></div>' +
      '<ol class="small">' + steps + '</ol><div class="tiny">' + esc(t.note || '') + '</div>' +
      '<div class="form-row"><select id="iv-result" class="form-input"><option value="verified">查验通过（一致）</option><option value="failed">查验不通过 / 信息不一致</option><option value="unverified">未查验（清除状态）</option></select></div>' +
      '<div class="form-row"><input id="iv-msg" class="form-input" placeholder="查验说明（如：票面信息一致 / 查无此票）"></div>' +
      '<div class="form-row"><button class="btn primary" data-act="invoice-verify-confirm" data-id="' + esc(id) + '">记录查验结果</button><button class="btn" data-act="close-modal">取消</button></div>');
  } catch(e) { toast(e.message, 'err'); }
}
function packetFieldsHtml(fields){
  const f = fields || {};
  const keys = Object.keys(f).filter(k => !['notes','policy_ids'].includes(k));
  return keys.map(k => {
    let v = f[k];
    if (v && typeof v === 'object') v = JSON.stringify(v);
    if (typeof v === 'number' && k.endsWith('_cents')) v = fmt(v);
    return '<div class="kv"><span>' + esc(k) + '</span><span class="v" style="font-weight:500;text-align:right;max-width:70%">' + esc(String(v)) + '</span></div>';
  }).join('');
}
function packetModalHtml(p){
  const st = { ready:'待提交', submitted:'已提交待回执', archived:'已归档' }[p.status] || p.status;
  const steps = (p.steps || []).map(s => '<li>' + esc(s) + '</li>').join('');
  const checks = (p.checklist || []).map(c => '<div class="tiny">☐ ' + esc(typeof c === 'string' ? c : (c.item || JSON.stringify(c))) + '</div>').join('');
  const btns = (p.status === 'ready' ? '<button class="btn primary" data-act="packet-submit" data-id="' + esc(p.id) + '">我已申报 · 标记已提交</button>' : '') +
    (p.status !== 'archived' ? '<button class="btn" data-act="packet-receipt-form" data-id="' + esc(p.id) + '">归档回执</button>' : '<span class="badge jade">回执已归档 · 义务已完成</span>') +
    '<button class="btn ghost" data-act="close-modal">关闭</button>';
  return '<h3>' + esc(p.title) + ' <span class="badge ' + (p.status === 'archived' ? 'jade' : 'amber') + '">' + st + '</span></h3>' +
    '<div class="tiny">' + esc(p.kind) + ' · ' + esc(p.period) + ' · 截止 ' + esc(p.due_at || '') + (p.flow_system ? ' · 流程 ' + esc(p.flow_system) : '') + '</div>' +
    '<div class="card mt12"><div class="tiny">申报数据（分 / 估算）</div>' + packetFieldsHtml(p.fields) + '</div>' +
    '<div class="small mt12"><b>办理步骤</b><ol>' + steps + '</ol></div>' +
    '<div class="small mt12"><b>核对清单</b>' + checks + '</div>' +
    '<div class="tiny mt8">' + esc(p.notes || '') + '</div>' +
    '<div class="pc-actions">' + btns + '</div>';
}
async function openPacketForObligation(oid){
  try {
    const r = await api('/api/tax/packets', { method:'POST', body:{ obligation_id: oid } });
    S.currentPacket = r.packet;
    openModal(packetModalHtml(r.packet), true);
  } catch(e) { toast(e.message, 'err'); }
}
function openPacketReceiptForm(id){
  const p = S.currentPacket || {};
  openModal('<h3>归档回执</h3><p class="muted small">填写回执信息并（可选）上传回执文件（PDF/JPG/PNG）。归档后对应义务自动标记为「已完成」。</p>' +
    '<div class="form-row"><input id="rc-name" class="form-input" placeholder="回执名称" value="' + esc((p.title || '') + ' 回执') + '"><input id="rc-no" class="form-input" placeholder="回执编号"></div>' +
    '<div class="form-row"><input id="rc-amt" class="form-input" type="number" step="0.01" placeholder="金额（元）"><input id="rc-date" class="form-input" type="date" value="' + esc(S.boot.today) + '"></div>' +
    '<div class="form-row"><input id="rc-note" class="form-input" placeholder="备注（可选）"></div>' +
    '<div class="form-row"><label class="btn" style="display:inline-block;cursor:pointer">选择回执文件<input id="rc-file" type="file" accept=".pdf,.jpg,.jpeg,.png" style="display:none"></label><span id="rc-file-name" class="tiny" style="align-self:center">未选择文件</span></div>' +
    '<div class="form-row"><button class="btn primary" data-act="packet-receipt-confirm" data-id="' + esc(id) + '">确认归档</button><button class="btn" data-act="close-modal">取消</button></div>');
  const f = $('#rc-file');
  if (f) f.addEventListener('change', () => { const el = $('#rc-file-name'); if (el) el.textContent = (f.files && f.files[0]) ? f.files[0].name : '未选择文件'; });
}
async function submitPacketReceipt(id){
  const body = { name: ($('#rc-name') || {}).value || '', receipt_no: ($('#rc-no') || {}).value || '', amount_cents: Math.round(parseFloat(($('#rc-amt') || {}).value || '0') * 100) || 0, paid_at: ($('#rc-date') || {}).value || '', note: ($('#rc-note') || {}).value || '' };
  const f = $('#rc-file');
  if (f && f.files && f.files[0]) { body.file_base64 = await readFileBase64(f.files[0]); body.filename = f.files[0].name; body.mime = f.files[0].type || 'application/octet-stream'; }
  try {
    const r = await api('/api/tax/packets/' + id + '/receipt', { method:'POST', body:body });
    toast('回执已归档，义务已完成'); S.currentPacket = r.packet; closeModal(); await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}


/* ───────────────────────── V1.1 actions ───────────────────────── */
async function invoiceMakeProposal(id){
  try { const r = await api('/api/invoices/' + id + '/proposal', { method:'POST', body:{} }); toast('已生成提案，待你确认'); openModal(proposalCard(r.proposal, {modal:true}), true); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function submitInvoiceVerify(id){
  const result = ($('#iv-result') || {}).value || 'verified';
  const message = ($('#iv-msg') || {}).value || '';
  try { await api('/api/invoices/' + id + '/verify', { method:'POST', body:{ result: result, message: message } }); toast('查验结果已记录'); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function invoiceIgnore(id){
  try { await api('/api/invoices/' + id + '/ignore', { method:'POST', body:{ reason:'用户忽略' } }); toast('已忽略该发票'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function bankAutoMatch(){
  if (!S.bankAccount) return;
  try { const r = await api('/api/bank/match/auto', { method:'POST', body:{ account_id:S.bankAccount, period:S.period } }); toast('自动匹配：成功 ' + r.matched + ' 笔，歧义 ' + r.ambiguous + ' 笔，未匹配 ' + r.unmatched + ' 笔'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function bankManualMatch(txnId, voucherId){
  try { await api('/api/bank/transactions/' + txnId + '/match', { method:'POST', body:{ voucher_id:voucherId } }); toast('已匹配'); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function bankUnmatch(txnId){
  try { await api('/api/bank/transactions/' + txnId + '/unmatch', { method:'POST', body:{} }); toast('已取消匹配'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function bankIgnore(txnId){
  try { await api('/api/bank/transactions/' + txnId + '/ignore', { method:'POST', body:{ note:'用户忽略' } }); toast('已忽略该笔流水'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function assetRunDepreciation(){
  try { const r = await api('/api/assets/depreciation', { method:'POST', body:{ period:S.period } }); toast('已生成 ' + (r.created || []).length + ' 个折旧提案，共 ' + fmt(r.total_cents || 0) + '，请到收件箱确认'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function prepaidRunAmortization(){
  try { const r = await api('/api/prepaid/amortize', { method:'POST', body:{ period:S.period } }); toast('已生成 ' + (r.created || []).length + ' 个摊销提案，共 ' + fmt(r.total_cents || 0) + '，请到收件箱确认'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function payrollPropose(id){
  try { const r = await api('/api/payroll/runs/' + id + '/proposals', { method:'POST', body:{} }); toast('已生成 ' + (r.proposals || []).length + ' 张工资提案'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function payrollConfirm(id){
  try { const r = await api('/api/payroll/runs/' + id + '/confirm', { method:'POST', body:{} }); toast('已整组确认 ' + r.confirmed + ' 张凭证' + ((r.errors || []).length ? '，' + r.errors.length + ' 个失败' : '')); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function packetSubmit(id){
  try { const r = await api('/api/tax/packets/' + id + '/submit', { method:'POST', body:{} }); S.currentPacket = r.packet; openModal(packetModalHtml(r.packet), true); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function backupCreate(){
  try { const r = await api('/api/backup', { method:'POST', body:{} }); toast('已备份：' + r.file); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function backupRestore(file){
  if (!confirm('确认从备份 ' + file + ' 恢复？当前账套会被覆盖（恢复前会自动再做一份备份）。')) return;
  try { const r = await api('/api/restore', { method:'POST', body:{ file:file } }); toast('已恢复：凭证 ' + (r.counts ? r.counts.vouchers : '') + ' 张'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function runEvalFromSettings(){
  const el = $('#eval-result'); if (el) el.textContent = '正在运行…';
  try { const r = await api('/api/eval'); if (el) el.innerHTML = '通过 <b>' + r.passed + '/' + r.total + '</b> · 准确率 ' + (r.accuracy * 100).toFixed(1) + '% · 数字错误 ' + r.numeric_errors; toast('评测完成：' + r.passed + '/' + r.total); } catch(e) { toast(e.message, 'err'); if (el) el.textContent = '失败：' + e.message; }
}

async function runLlmEvalFromSettings(){
  const el = $('#eval-llm-result'); if (el) el.textContent = '正在用模型跑 21 条分类评测…（最长约 1 分钟）';
  try {
    const r = await api('/api/eval/llm', { method: 'POST' });
    if (el) el.innerHTML = '模型 ' + esc(r.model || '') + '：通过 <b>' + r.passed + '/' + r.total + '</b> · ' + (r.accuracy * 100).toFixed(1) + '%' + ((r.failures || []).length ? ' · 失败 ' + r.failures.slice(0, 5).map(f => esc(f.id)).join(', ') : '');
    toast('模型评测完成：' + r.passed + '/' + r.total);
  } catch(e) { toast(e.message, 'err'); if (el) el.textContent = '失败：' + e.message; }
}

/* ───────────────────────── V1.1：预算 / 情景模拟 / 年结 ───────────────────────── */
function openBudgetModal(){
  const opts = (S.boot.accounts || []).filter(a => a.kind === 'expense' || a.kind === 'revenue').map(a => '<option value="' + esc(a.code) + '">' + esc(a.code) + ' ' + esc(a.name) + '</option>').join('');
  openModal('<h3>设置本月预算</h3><p class="muted small">按科目设置月度预算（元）；实际数来自已入账凭证。</p><div class="form-row"><select id="bg-account" class="form-input">' + opts + '</select><input id="bg-amount" class="form-input" type="number" step="0.01" placeholder="月度预算（元）"></div><div class="form-row"><button class="btn primary" data-act="budget-set-confirm">保存</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitBudget(){
  const code = ($('#bg-account') || {}).value || '';
  const amount = Math.round(parseFloat(($('#bg-amount') || {}).value || '0') * 100) || 0;
  if (!code) { toast('请选择科目', 'err'); return; }
  try { await api('/api/budget', { method:'POST', body:{ period:S.period, account_code:code, amount_cents:amount } }); toast('预算已保存'); closeModal(); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
function openScenarioModal(){
  const opts = (S.boot.accounts || []).filter(a => (a.kind === 'expense' || a.kind === 'revenue') && !a.code.includes('.')).map(a => '<option value="' + esc(a.code) + '">' + esc(a.code) + ' ' + esc(a.name) + '</option>').join('');
  openModal('<h3>情景模拟</h3><p class="muted small">假设一笔业务发生，看看利润和增值税会怎么变。<b>只测算，不修改账本、不生成凭证。</b></p><div class="form-row"><select id="sc-account" class="form-input">' + opts + '</select><input id="sc-amount" class="form-input" type="number" step="0.01" placeholder="金额（元）"></div><div class="form-row"><button class="btn primary" data-act="scenario-confirm">测算</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitScenario(){
  const code = ($('#sc-account') || {}).value || '';
  const amount = Math.round(parseFloat(($('#sc-amount') || {}).value || '0') * 100) || 0;
  if (!code || amount <= 0) { toast('请选择科目并填写金额', 'err'); return; }
  try {
    const r = await api('/api/scenario', { method:'POST', body:{ period:S.period, changes:[{ account_code:code, amount_cents:amount }] } });
    openModal('<h3>情景模拟结果 <span class="badge amber">模拟 · 未入账</span></h3>' +
      '<div class="kv"><span>基准本月净利润</span><span class="v">' + fmt(r.base.net_profit_cents) + '</span></div>' +
      '<div class="kv"><span>模拟后本月净利润</span><span class="v">' + fmt(r.after.net_profit_cents) + '</span></div>' +
      '<div class="kv"><span>利润影响</span><span class="v">' + fmtSigned(r.delta.profit_cents) + '</span></div>' +
      '<div class="kv"><span>增值税影响（本季估算）</span><span class="v">' + fmtSigned(r.delta.vat_cents) + '</span></div>' +
      '<div class="tiny mt8">' + esc(r.note || '') + '</div><div class="form-row"><button class="btn" data-act="close-modal">关闭</button></div>');
  } catch(e) { toast(e.message, 'err'); }
}
async function doYearEndClose(){
  const year = S.period.slice(0, 4);
  if (!confirm('确认做 ' + year + ' 年年度结转？将生成结转凭证：收入/费用 → 本年利润 → 利润分配。只做一次，且之后不能再重开期间。')) return;
  try { const r = await api('/api/close/year-end', { method:'POST', body:{ year:year } }); toast('年末结转完成：净利润 ' + fmt(r.net_profit_cents) + '，生成 ' + (r.vouchers || []).length + ' 张凭证'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}

/* ───────────────────────── V1.1：报销单 ───────────────────────── */
function openReimburseModal(){
  openModal('<h3>报销单</h3><p class="muted small">员工/股东先垫付：借 费用，贷 其他应付款—报销款；实际付款时再冲减。</p><div class="form-row"><input id="rb-reason" class="form-input" placeholder="报销事由（如：12 月打车去税务局）"><input id="rb-amount" class="form-input" type="number" step="0.01" placeholder="金额（元）"></div><div class="form-row"><select id="rb-account" class="form-input"><option value="5602.02">5602.02 管理费用—办公费</option><option value="5602.03">5602.03 管理费用—差旅费</option><option value="5602.01">5602.01 管理费用—云服务</option><option value="5602.11">5602.11 管理费用—其他</option></select><select id="rb-invoice" class="form-input"><option value="1">有票（附发票/收据）</option><option value="0">无票（填写无票原因）</option></select></div><div class="form-row"><input id="rb-date" class="form-input" type="date" value="' + S.boot.today + '"></div><div class="form-row"><button class="btn primary" data-act="reimburse-confirm">生成报销提案</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function submitReimburse(){
  const reason = ($('#rb-reason') || {}).value || '';
  const amount = Math.round(parseFloat(($('#rb-amount') || {}).value || '0') * 100) || 0;
  if (!reason.trim() || amount <= 0) { toast('请填写事由和金额', 'err'); return; }
  try {
    const r = await api('/api/reimburse', { method:'POST', body:{ reason: reason, amount_cents: amount, account: ($('#rb-account') || {}).value, has_invoice: (($('#rb-invoice') || {}).value === '1'), date: ($('#rb-date') || {}).value || undefined } });
    toast('已生成报销提案，待你确认'); openModal(proposalCard(r.proposal, {modal:true}), true); await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}

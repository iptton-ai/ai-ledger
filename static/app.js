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
  ,agency: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>'
  ,companies: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M9 17h6"/></svg>'
  ,guide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 014.8.8c0 1.7-2.3 2-2.3 3.7M12 17h.01"/></svg>'
};

const NAV = [
  {key:'agency', label:'全局工作台', href:'#/agency', icon:'agency'},
  {key:'today', label:'今天', href:'#/today', icon:'today'},
  {key:'inbox', label:'资料收集', href:'#/inbox', icon:'inbox'},
  {key:'ledger', label:'账本', href:'#/ledger', icon:'ledger'},
  {key:'reports', label:'报表', href:'#/reports', icon:'reports'},
  {key:'tax', label:'税务', href:'#/tax', icon:'tax'},
  {key:'assets', label:'资产', href:'#/assets', icon:'assets'},
  {key:'close', label:'月结', href:'#/close', icon:'close'},
  {key:'chat', label:'对话', href:'#/chat', icon:'chat'},
  {key:'companies', label:'公司管理', href:'#/companies', icon:'companies'},
  {key:'guide', label:'系统说明', href:'#/guide', icon:'guide'},
  {key:'settings', label:'设置', href:'#/settings', icon:'settings'}
];

const S = {
  boot: null, period: null, view: 'today', param: '',
  companyId: null, companies: [], abortCtrl: null,
  accounts: new Map(), policies: [], dashboard: null,
  reportTab: 'pl', ledgerFilter: 'all', inboxTab: 'invoices', taxOverride: {special:0, unissued:0},
  chatDetail: null, conversations: [], vouchers: [], statements: null, tax: null
};
window.S = S;

function isGlobalApiPath(path){
  return path === '/api/health' || path.startsWith('/api/agency') || path.startsWith('/api/dsh/') || path.startsWith('/api/settings/ai') || path.startsWith('/api/eval');
}
function parseAppHash(hashStr){
  const raw = (hashStr || '#/today').replace(/^#\/?/, '');
  const segs = raw.split('/').filter(Boolean);
  if (segs[0] === 'c' && segs[1]) {
    return { companyId: decodeURIComponent(segs[1]), view: segs[2] || 'today', param: segs.slice(3).join('/') };
  }
  return { companyId: null, view: segs[0] || 'today', param: segs.slice(1).join('/') };
}
function resetCompanyState(){
  S.accounts = new Map();
  S.policies = [];
  S.dashboard = null;
  S.chatDetail = null;
  S.conversations = [];
  S.vouchers = [];
  S.statements = null;
  S.tax = null;
  S.boot = null;
}

/* ───────────────────────── api / ui primitives ───────────────────────── */
async function api(path, opts){
  opts = opts || {};
  let reqPath = path;
  const isTenant = reqPath.startsWith('/api/') && !isGlobalApiPath(reqPath) && !reqPath.startsWith('/api/c/');
  const targetCid = S.companyId;
  const headers = { 'Content-Type': 'application/json' };
  if (isTenant && targetCid) {
    reqPath = '/api/c/' + encodeURIComponent(targetCid) + '/' + reqPath.slice('/api/'.length);
    headers['X-Company-Id'] = targetCid;
  }
  const init = { method: opts.method || 'GET', headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  if (opts.signal) init.signal = opts.signal;
  else if (isTenant && S.abortCtrl) init.signal = S.abortCtrl.signal;
  const res = await fetch(reqPath, init);
  if (isTenant && targetCid) {
    const echoCid = res.headers.get('X-Company-Id');
    if (echoCid && echoCid !== targetCid) {
      const err = new Error('检测到公司上下文切换，已丢弃旧响应以防串账');
      err.code = 'company_mismatch';
      throw err;
    }
    if (S.companyId !== targetCid) {
      const err = new Error('COMPANY_SWITCHED');
      err.code = 'company_switched';
      throw err;
    }
  }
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
  $('#nav').innerHTML = NAV.map(n => {
    const href = (n.key === 'agency' || n.key === 'companies' || n.key === 'guide' || !S.companyId)
      ? n.href
      : '#/c/' + encodeURIComponent(S.companyId) + '/' + n.key;
    return '<a class="nav-item" data-view="' + n.key + '" href="' + href + '">' + ICONS[n.icon] + '<span>' + n.label + '</span><span class="nav-badge hidden" data-badge="' + n.key + '"></span></a>';
  }).join('');
}
function mobileNavHtml(){
  return '<div class="pop-title">页面</div>' + NAV.map(n => '<a class="pop-item mobile-nav-item' + (n.key === S.view ? ' selected' : '') + '" href="' + n.href + '" role="menuitem" data-nav="' + n.key + '">' + ICONS[n.icon] + '<span class="grow">' + n.label + '</span>' + (n.key === S.view ? '<span class="check">' + ICONS.check + '</span>' : '') + '</a>').join('');
}
function ensureMobileNavBtn(){
  if ($('#mobile-nav-btn')) return;
  const tb = $('.topbar'); if (!tb) return;
  const b = document.createElement('button');
  b.type = 'button'; b.id = 'mobile-nav-btn'; b.className = 'mobile-nav-btn';
  b.dataset.act = 'mobile-nav';
  b.setAttribute('aria-haspopup', 'menu');
  b.setAttribute('aria-expanded', 'false');
  b.setAttribute('aria-label', '打开页面导航');
  b.innerHTML = ICONS.list + '<span>页面</span>';
  tb.insertBefore(b, tb.firstChild);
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
  if (!el) return;
  if (Dsh.connected) {
    el.textContent = '操作员 · DSH';
    el.title = '对话页由 DSH 操作员接管（模型 / 推理强度在对话页底部切换）。';
    el.style.cursor = 'default';
    el.removeAttribute('data-act');
  } else {
    el.textContent = '本地离线 · 连 DSH';
    el.title = '核心记账、收票、报表、报税与月结已离线可用；点击连接 DSH 开启 AI 对话。';
    el.style.cursor = 'pointer';
    el.setAttribute('data-act', 'dsh-open-connect');
  }
}
async function bootCompany(companyId){
  if (S.abortCtrl) { try { S.abortCtrl.abort(); } catch(e) {} }
  S.abortCtrl = new AbortController();
  resetCompanyState();
  S.companyId = companyId || null;
  const bootUrl = '/api/bootstrap';
  S.boot = await api(bootUrl);
  S.companyId = S.boot.company_id || (S.boot.company && S.boot.company.id) || S.companyId;
  if (S.companyId) localStorage.setItem('ai-ledger-company', S.companyId);
  S.companies = S.boot.companies || [];
  const savedPeriod = localStorage.getItem('ai-ledger-period-' + S.companyId) || localStorage.getItem('ai-ledger-period');
  S.period = savedPeriod || S.boot.period;
  if (!(S.boot.periods || []).some(p => p.period === S.period)) S.period = S.boot.period;
  (S.boot.accounts || []).forEach(a => S.accounts.set(a.code, a));
  buildNav(); buildPeriodSelect(); buildSideFoot(); ensureMobileNavBtn();
  if (window.CompaniesPage && typeof window.CompaniesPage.renderSwitcherBtn === 'function') {
    window.CompaniesPage.renderSwitcherBtn();
  }
  await loadPolicies();
}
async function switchCompany(newId, targetView){
  if (!newId) return;
  targetView = targetView || 'today';
  if (S.abortCtrl) { try { S.abortCtrl.abort(); } catch(e) {} }
  if (window.Assistant && typeof window.Assistant.resetForCompany === 'function') {
    try { window.Assistant.resetForCompany(); } catch(e) {}
  }
  try {
    await bootCompany(newId);
    const nextHash = (targetView === 'companies' || targetView === 'guide')
      ? '#/' + targetView
      : '#/c/' + encodeURIComponent(S.companyId) + '/' + targetView;
    if (location.hash === nextHash) await renderRoute();
    else location.hash = nextHash;
  } catch(e) {
    toast('切换公司失败：' + e.message, 'err');
  }
}
window.switchCompany = switchCompany;

async function boot(){
  try {
    if (window.aiLedgerApp) {
      document.documentElement.classList.add('electron', 'platform-' + window.aiLedgerApp.platform);
      const NO_DRAG_SEL = 'button, a, input, textarea, select, label, [contenteditable], .card, .popover, .modal, .modal-box, pre, code, table, summary, .bubble, .step, .conv-item, .chip, .suggest-card, .btn, .form-input, [data-no-drag]';
      document.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const t = e.target;
        if (!t || !t.closest) return;
        const sel = window.getSelection ? String(window.getSelection()) : '';
        if (sel.length > 0) return;
        if (!t.closest('.content, .main')) return;
        if (t.closest(NO_DRAG_SEL)) return;
        e.preventDefault();
        window.aiLedgerApp.beginWindowDrag();
        const endDrag = () => {
          window.removeEventListener('mouseup', endDrag);
          window.removeEventListener('blur', endDrag);
          window.aiLedgerApp.endWindowDrag();
        };
        window.addEventListener('mouseup', endDrag);
        window.addEventListener('blur', endDrag);
      });
    }
    const sw = document.getElementById('company-switcher');
    if (sw) sw.addEventListener('click', () => {
      if (window.CompaniesPage && typeof window.CompaniesPage.openSwitcherModal === 'function') {
        window.CompaniesPage.openSwitcherModal();
      }
    });
    const obBtn = document.getElementById('onboarding-btn');
    if (obBtn) obBtn.addEventListener('click', () => {
      if (window.Onboarding && typeof window.Onboarding.start === 'function') {
        window.Onboarding.start(0);
      }
    });
    const parsed = parseAppHash(location.hash);
    const initialCid = parsed.companyId || localStorage.getItem('ai-ledger-company') || null;
    try {
      await bootCompany(initialCid);
    } catch(e) {
      // 如果本地记录的旧 companyId 已被移除，回退到默认公司
      await bootCompany(null);
    }
    applyBootAiChip();
    try { await Dsh.init(); } catch(e) { console.warn('DSH 初始化失败', e); }
    applyBootAiChip();
    applyDshGate();
    Dsh.onState(function(){ applyBootAiChip(); applyDshGate(); });
    window.addEventListener('hashchange', renderRoute);
    await renderRoute();
  } catch(e) {
    $('#view').innerHTML = '<div class="card">加载失败：' + esc(e.message) + '</div>';
  }
}

/* ───────────────────────── router ───────────────────────── */
let _renderSeq = 0;
async function renderRoute(){
  const seq = ++_renderSeq;
  const parsed = parseAppHash(location.hash);
  if (parsed.companyId && parsed.companyId !== S.companyId) {
    try { await bootCompany(parsed.companyId); } catch(e) { toast('切换公司失败：' + e.message, 'err'); }
  }
  const view = parsed.view || 'today';
  const param = parsed.param || '';
  const prevView = S.view;
  S.view = view; S.param = param;
  try { if (typeof popClose === 'function') popClose(); } catch(e) {}
  document.body.classList.toggle('chat-mode', view === 'chat');
  if (prevView === 'chat' && view !== 'chat') {
    if (window.DshChat && typeof DshChat.unmount === 'function') {
      try { DshChat.unmount(); } catch(e) {}
    }
  }
  if (view !== 'chat') {
    if (S.chatTimer) { clearInterval(S.chatTimer); S.chatTimer = null; }
    if (S.activePoll) { clearInterval(S.activePoll); S.activePoll = null; }
  }
  const INBOX_TABS = ['proposals', 'invoices', 'bank', 'payroll'];
  let activeNav = view;
  if (view === 'inbox') {
    if (INBOX_TABS.includes(param)) S.inboxTab = param;
    else if (!INBOX_TABS.includes(S.inboxTab)) S.inboxTab = 'invoices';
  } else if (view === 'bank') {
    S.inboxTab = 'bank';
    activeNav = 'inbox';
  } else if (view === 'payroll') {
    S.inboxTab = 'payroll';
    activeNav = 'inbox';
  }
  $$('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.view === activeNav));
  buildSideFoot();
  buildPeriodSelect();
  if (window.CompaniesPage && typeof window.CompaniesPage.renderSwitcherBtn === 'function') {
    window.CompaniesPage.renderSwitcherBtn();
  }
  const root = $('#view');
  if (!(view === 'chat' && prevView === 'chat')) root.innerHTML = '<div class="loading">正在加载…</div>';
  try {
    if (view === 'agency') { await window.AgencyPage.render(root, param); }
    else if (view === 'companies') { await window.CompaniesPage.render(root); }
    else if (view === 'guide') { window.GuidePage.render(root); }
    else if (view === 'today') await viewToday(root);
    else if (view === 'inbox' || view === 'bank' || view === 'payroll') await viewInbox(root);
    else if (view === 'ledger') await viewLedger(root);
    else if (view === 'reports') await viewReports(root);
    else if (view === 'tax') await viewTax(root);
    else if (view === 'assets') await viewAssets(root);
    else if (view === 'close') await viewClose(root);
    else if (view === 'chat') await viewChat(root, param);
    else if (view === 'settings') await viewSettings(root);
    else { location.hash = '#/today'; return; }
  } catch(e) {
    if (e && (e.name === 'AbortError' || e.code === 'company_switched')) return;
    if (seq !== _renderSeq) return;
    root.innerHTML = '<div class="card"><b>出错了：</b>' + esc(e.message) + '<div class="mt12"><button class="btn" onclick="location.reload()">刷新重试</button></div></div>';
    return;
  }
  if (seq !== _renderSeq) return;
  // 若当前公司已归档，在账套业务页顶部插入醒目的只读提示条
  if (view !== 'agency' && view !== 'companies' && view !== 'guide' && S.boot && S.boot.company_status === 'archived') {
    const b = document.createElement('div');
    b.className = 'archived-banner';
    b.innerHTML = '<span>该公司已归档为<b>只读模式</b>，可随时查账与导出，不可新增或修改。</span><a class="btn sm" href="#/companies">去公司管理恢复</a>';
    root.insertBefore(b, root.firstChild);
  }
  if (window.Assistant && typeof window.Assistant.onRoute === 'function') {
    try { window.Assistant.onRoute(view); } catch(e) {}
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
/* ── 新手体验整改（ui-core）：日期 / 逾期 / 税额分项 / 为什么 / 首次引导 helpers ── */
function periodMonthLabel(p){
  const m = Number(String(p || S.period || '').slice(5, 7));
  return (m || '') + ' 月';
}
function quarterOf(p){
  const s = String(p || S.period || '');
  const m = Number(s.slice(5, 7)) || 1;
  return s.slice(0, 4) + 'Q' + Math.ceil(m / 3);
}
function mmdd(dateStr){ return String(dateStr || '').slice(5, 10); }
function obOverdue(o){
  if (!o) return false;
  if (o.status === 'done' || o.status === 'skipped') return false;
  if (o.is_overdue === true) return true;
  if (o.is_overdue === false) return false;
  const today = (S.boot && S.boot.today) || '';
  return !!(today && o.due_at && o.due_at < today);
}
function obOverdueDays(o){
  if (!obOverdue(o)) return 0;
  if (typeof o.overdue_days === 'number' && o.overdue_days > 0) return o.overdue_days;
  const today = (S.boot && S.boot.today) || '';
  if (!today || !o.due_at) return 0;
  const a = Date.parse(today + 'T00:00:00Z'), b = Date.parse(o.due_at + 'T00:00:00Z');
  if (isNaN(a) || isNaN(b)) return 0;
  return Math.max(0, Math.round((a - b) / 86400000));
}
function taxComponentsOf(obj){
  if (obj && Array.isArray(obj.tax_components) && obj.tax_components.length) return obj.tax_components;
  if (!obj || !obj.vat) return [];
  const vat = obj.vat || {}, cit = obj.cit || {}, stamp = obj.stamp || {};
  const city = Number(vat.city_tax_cents || 0);
  return [
    { key: 'vat', label: '增值税', cents: Number(vat.vat_cents || 0) },
    { key: 'city_tax', label: '城市维护建设税', cents: city },
    { key: 'surtax', label: '教育费附加及地方教育附加', cents: Number(vat.surtax_cents || 0) - city },
    { key: 'cit', label: '企业所得税', cents: Number(cit.tax_cents || 0) },
    { key: 'stamp', label: '印花税', cents: Number(stamp.total_cents || 0) }
  ];
}
function taxComponentsSum(comps){ return (comps || []).reduce((s, c) => s + Number(c.cents || 0), 0); }
function taxGroupRows(comps){
  const sum = keys => (comps || []).filter(c => keys.includes(c.key)).reduce((s, c) => s + Number(c.cents || 0), 0);
  const rows = [
    { label: '增值税及附加', cents: sum(['vat', 'city_tax', 'surtax']) },
    { label: '企业所得税', cents: sum(['cit']) },
    { label: '印花税', cents: sum(['stamp']) }
  ];
  const known = ['vat', 'city_tax', 'surtax', 'cit', 'stamp'];
  const other = (comps || []).filter(c => !known.includes(c.key)).reduce((s, c) => s + Number(c.cents || 0), 0);
  if (other) rows.push({ label: '其他', cents: other });
  return rows;
}
function whyLink(topic, fallbackHref){
  if (window.Assistant && typeof window.Assistant.why === 'function') {
    return '<button type="button" class="link link-btn" data-act="why-topic" data-topic="' + esc(topic) + '">为什么</button>';
  }
  return '<a class="link" href="' + fallbackHref + '">为什么</a>';
}
function onboardingHtml(){
  try { if (localStorage.getItem('ai-ledger-onboarding-v1') === '1') return ''; } catch(e) {}
  return '<div class="card onboard-card mt12" id="onboarding-card">' +
    '<div class="row between"><b>第一次用账房？3 步上手</b><button type="button" class="btn sm ghost" data-act="onboarding-close">知道了</button></div>' +
    '<div class="onboard-steps">' +
      '<div class="onboard-step"><span class="onboard-num">1</span><div><b>看今天的数字</b><div class="tiny">三张卡：账上还有多少、本月赚了多少、本季估算应缴。</div></div></div>' +
      '<div class="onboard-step"><span class="onboard-num">2</span><div><b>把本月资料拖进「资料收集」</b><div class="tiny">发票、银行流水、工资表都在同一页收齐，确认提案后才入账。</div></div></div>' +
      '<div class="onboard-step"><span class="onboard-num">3</span><div><b>月底来月结</b><div class="tiny">按清单逐项核对，确认后锁定当月账期。</div></div></div>' +
    '</div></div>';
}



async function viewToday(root){
  const d = await api('/api/dashboard?period=' + S.period);
  S.dashboard = d; updateNavBadge();
  const hasAct = d.has_activity === true;
  const dataThrough = d.data_through || '';
  // P0-1 空账期：0 不是「本月利润 0」，不显示「比上月多赚/少赚」
  let profitNum, profitSub;
  if (!hasAct) {
    profitNum = '暂无数据';
    profitSub = '本月还没有记账';
  } else {
    profitNum = fmt(d.month_profit_cents);
    if (d.prev_has_activity === true) {
      const delta = d.month_profit_cents - d.prev_month_profit_cents;
      profitSub = '比上月' + (delta >= 0 ? '多赚 ' : '少赚 ') + fmt(Math.abs(delta));
    } else {
      profitSub = '上月没有记账，暂不比较';
    }
  }
  const headline = !hasAct
    ? greeting() + '，' + periodMonthLabel(S.period) + '还没有记账' + (dataThrough ? '（最新凭证 ' + mmdd(dataThrough) + '）' : '')
    : (d.pending_count > 0
      ? greeting() + '，今天有 ' + d.pending_count + ' 件事要你决定'
      : greeting() + '，' + pickLine(zeroPendingLines));
  const pending = d.pending_proposals || [];
  const readyPending = pending.filter(p => p.status === 'ready');
  const pendingHtml = pending.length
    ? readyBatchBarHtml(readyPending) + pending.map(p => '<div class="card decide-row"><div class="decide-main"><div class="decide-title">' + esc(p.title) + '</div><div class="decide-sub">' + esc(p.summary || '') + ' · 置信度 ' + confLabel(p.confidence) + ' · ' + statusLabel(p.status) + '</div></div><button class="btn primary" data-act="open-proposal" data-id="' + esc(p.id) + '">看提案</button></div>').join('')
    : '<div class="card empty">今天没有待你确认的事。说一句话，或去资料收集上传本月资料。</div>';
  // P0-4 逾期不随账期消失：Today 首屏列前 3 条
  const overdueList = Array.isArray(d.overdue) ? d.overdue : (d.next_obligation && obOverdue(d.next_obligation) ? [d.next_obligation] : []);
  const overdueCount = typeof d.overdue_count === 'number' ? d.overdue_count : overdueList.length;
  const overdueHtml = overdueCount > 0 ? '<div class="card overdue-card mt12" id="today-overdue">' +
    '<div class="row between"><div class="od-title">' + overdueCount + ' 项已逾期</div><a class="small" href="#/tax">去税务页处理 →</a></div>' +
    overdueList.slice(0, 3).map(o => '<div class="od-item"><span class="od-days">已逾期 ' + obOverdueDays(o) + ' 天</span><span>' + esc(o.title) + ' · 截止 ' + esc(o.due_at) + '</span></div>').join('') +
    (overdueCount > overdueList.slice(0, 3).length ? '<div class="tiny">还有 ' + (overdueCount - overdueList.slice(0, 3).length) + ' 项，去税务页查看全部</div>' : '') +
    '</div>' : '';
  // P0-3 税额分项：本季估算应缴 = 各分项之和（含印花税）；字段未到位时回退 tax/summary 的分项
  let taxComps = Array.isArray(d.tax_components) ? d.tax_components : [];
  let taxQuarter = d.tax_quarter || '';
  let taxDue = typeof d.tax_due_cents === 'number' ? d.tax_due_cents : 0;
  if (!taxComps.length) {
    try {
      const ts = await api('/api/tax/summary?period=' + S.period);
      const fb = taxComponentsOf(ts);
      if (fb.length) { taxComps = fb; taxDue = taxComponentsSum(fb); }
      if (!taxQuarter) taxQuarter = ts.quarter || '';
    } catch(e) {}
  }
  if (!taxQuarter) taxQuarter = quarterOf(S.period);
  const taxMiniHtml = taxGroupRows(taxComps).map(g => '<div class="tax-mini-row"><span>' + esc(g.label) + '</span><span class="tax-mini-amt">' + fmt(g.cents) + '</span></div>').join('');
  // P1-10 合规事项单独一块（不塞进税卡）；逾期项叫「最早逾期」
  const next = d.next_obligation;
  const nextTxt = next ? ((obOverdue(next) ? '最早逾期 ' : '下一笔 ') + esc(next.due_at) + ' · ' + esc(next.title)) : '暂无待办';
  root.innerHTML = '<h1 class="h1">' + headline + '</h1>' + overdueHtml + onboardingHtml() +
    '<div class="quick-wrap mt12"><input id="quick-input" placeholder="说一句话，问账房…" autocomplete="off"><button class="send-btn" id="quick-send" title="发送">↑</button></div>' +
    '<div class="chips">' + (function(){ const _cm = Number(String(S.period || '').slice(5, 7)) || 12; return ['华为云 ' + _cm + ' 月发票，帮我记一下','这个月要交什么税？','帮我月结', _cm + ' 月工资还是 5000'].map(t => '<button class="chip" data-act="quick" data-text="' + esc(t) + '">' + esc(t) + '</button>').join(''); })() + '</div>' +
    '<div class="stat-grid">' +
      '<div class="card stat"><div class="stat-top"><span>账上还有</span>' + whyLink('cash', '#/reports') + '</div><div class="num">' + fmt(d.cash_cents) + '</div><div class="stat-sub">库存现金 + 银行存款 + 其他货币资金 · ' + (dataThrough ? '截至 ' + esc(dataThrough) + '（最新凭证日）' : '暂无已过账凭证') + '</div></div>' +
      '<div class="card stat"><div class="stat-top"><span>这个月赚了多少</span>' + whyLink('profit', '#/reports') + '</div><div class="num' + (hasAct ? '' : ' no-data') + '">' + profitNum + '</div><div class="stat-sub">' + profitSub + '</div></div>' +
      '<div class="card stat"><div class="stat-top"><span>本季估算应缴（' + esc(taxQuarter) + '）</span>' + whyLink('tax', '#/tax') + '</div><div class="num">' + fmt(taxDue) + '</div>' +
        (taxMiniHtml ? '<div class="tax-mini">' + taxMiniHtml + '</div>' : '') +
        '<div class="stat-sub">估算，不等于申报表</div></div>' +
    '</div>' +
    '<div class="card compliance-card mt12"><div class="row between"><div><div class="tiny">合规事项 · 不是税</div><div class="small">' + nextTxt + '</div></div><a class="small" href="#/tax">去税务页看全部 →</a></div></div>' +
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

/* ───────────────────────── 资料收集（合并发票 / 银行流水 / 工资 / 提案） ───────────────────────── */
const INVOICE_EXTS = ['xml', 'ofd', 'pdf', 'json'];
const SHEET_EXTS = ['csv', 'xlsx', 'xls'];
const BANK_HEADER_KEYS = ['交易日期', '对方户名', '对方名称', '交易金额', '余额', '摘要', '借方', '贷方', 'txn_date', 'counterparty', 'amount', 'balance'];
const PAYROLL_HEADER_KEYS = ['应发工资', '应发', '社保缴费工资', '专项附加扣除', '缴费工资', '深户', 'gross', 'declared_wage', 'special_deduction'];

function fileExt(name){
  const s = String(name || '').toLowerCase();
  const i = s.lastIndexOf('.');
  return i >= 0 ? s.slice(i + 1) : '';
}
function proposalTotalCents(p){
  const lines = Array.isArray(p && p.lines) ? p.lines : (p && p.payload && Array.isArray(p.payload.lines) ? p.payload.lines : []);
  if (lines.length) {
    const sum = lines.reduce((s, l) => s + Number(l.debit_cents || 0), 0);
    if (sum > 0) return sum;
  }
  return Number((p && p.total_cents) || 0);
}
function readyBatchBarHtml(readyList){
  if (!readyList || !readyList.length) return '';
  const total = readyList.reduce((s, p) => s + proposalTotalCents(p), 0);
  const ids = readyList.map(p => p.id).join(',');
  return '<div class="card" id="ready-batch-bar" style="margin-bottom:12px;border-color:rgba(37,107,81,.35);background:rgba(37,107,81,.04);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
    '<div><div class="strong" style="color:var(--jade,#256b51);">' + readyList.length + ' 笔绿灯提案已通过全部规则校验' + (total > 0 ? ' · 合计 ' + fmt(total) : '') + '</div>' +
    '<div class="tiny">借贷平衡、日期在开放期间、小规模进项不可抵扣等规则已核对，可一次性确认入账。</div></div>' +
    '<button type="button" class="btn primary" data-act="proposals-confirm-all" data-ids="' + esc(ids) + '" data-total="' + total + '">一键确认全部 ' + readyList.length + ' 笔</button>' +
  '</div>';
}
async function uploadInvoiceFile(file, opts){
  if (!file) return { ok: false };
  opts = opts || {};
  const st = $('#upload-status'); if (st) st.textContent = '正在解析并生成草稿 ' + file.name + ' …';
  try {
    const b64 = await readFileBase64(file);
    const r = await api('/api/invoices/upload', { method:'POST', body:{ filename:file.name, mime:file.type || '', content_base64:b64, auto_propose: true } });
    if (!opts.skipRender) {
      if (r.duplicate) { toast('已存在（' + (r.duplicate_reason === 'same_file' ? '同一文件' : '同一发票号') + '），未重复入账', 'err'); }
      else if (r.proposal) { toast('已入档并生成待确认提案：' + (r.invoice ? r.invoice.invoice_no : '')); S.inboxTab = 'proposals'; }
      else { toast('已解析并入档：' + (r.invoice ? r.invoice.invoice_no : '')); S.inboxTab = 'invoices'; }
      await renderRoute();
    }
    return { ok: true, duplicate: !!r.duplicate, proposed: !!r.proposal, result: r };
  } catch(e) {
    if (!opts.skipRender) {
      toast(e.message, 'err');
      const st2 = $('#upload-status'); if (st2) st2.textContent = '解析失败：' + e.message;
    }
    return { ok: false, error: e.message };
  }
}
function classifyCsvHeader(text){
  const lines = String(text || '').split(/\r?\n/).filter(l => l.trim() !== '');
  if (!lines.length) return 'unknown';
  const header = lines[0].toLowerCase();
  const payScore = PAYROLL_HEADER_KEYS.filter(k => header.includes(k.toLowerCase())).length;
  const bankScore = BANK_HEADER_KEYS.filter(k => header.includes(k.toLowerCase())).length;
  if (payScore > 0 && payScore >= bankScore) return 'payroll';
  if (bankScore > 0) return 'bank';
  return 'unknown';
}
function classifyJsonPayload(text){
  try {
    const v = JSON.parse(text);
    const list = Array.isArray(v) ? v : (v && (v.rows || v.employees || v.transactions));
    if (v && Array.isArray(v.employees)) return 'payroll';
    if (v && Array.isArray(v.transactions)) return 'bank';
    if (Array.isArray(list) && list.length && list[0] && typeof list[0] === 'object') {
      const sample = list[0];
      if ('gross' in sample || 'gross_cents' in sample || '应发工资' in sample || '姓名' in sample) return 'payroll';
      if ('txn_date' in sample || 'counterparty' in sample || '交易日期' in sample || '对方户名' in sample) return 'bank';
    }
  } catch(e) {}
  return 'invoice';
}
async function openBankImportModal(file, b64){
  let accounts = S.bankAccounts || [];
  if (!accounts.length) {
    try { accounts = (await api('/api/bank/accounts')).accounts || []; S.bankAccounts = accounts; } catch(e) {}
  }
  if (!accounts.length) { toast('请先在「银行流水」标签页新增银行账户', 'err'); return; }
  // 只有 1 个账户时跳过弹窗，直接导入 + 自动匹配
  if (accounts.length === 1) {
    await doBankImport(accounts[0].id, file.name, file.type || '', b64);
    return;
  }
  const curId = (S.bankAccount && accounts.some(a => a.id === S.bankAccount)) ? S.bankAccount : accounts[0].id;
  S.bankDropPending = { name: file.name, mime: file.type || '', b64: b64 };
  const opts = accounts.map(a => '<option value="' + esc(a.id) + '"' + (a.id === curId ? ' selected' : '') + '>' + esc(a.name) + ' · ' + esc(a.ledger_code) + '</option>').join('');
  openModal('<h3>导入银行流水</h3>' +
    '<div class="tiny">文件：' + esc(file.name) + ' · 期间 ' + esc(S.period) + '</div>' +
    '<div class="form-row mt12"><label class="small" style="min-width:80px;align-self:center">选择账户</label><select id="bank-drop-account" class="form-input">' + opts + '</select></div>' +
    '<div class="tiny mt8">导入后自动按 SHA-256 去重并执行自动匹配。</div>' +
    '<div class="form-row mt12"><button class="btn primary" data-act="bank-drop-import-confirm">确认导入并自动匹配</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function doBankImport(accountId, name, mime, b64){
  try {
    toast('正在导入并自动匹配 ' + name + ' …');
    const r = await api('/api/bank/import', { method:'POST', body:{ account_id: accountId, filename: name, mime: mime || '', content_base64: b64, auto_match: true, period: S.period } });
    S.bankAccount = accountId;
    S.bankDropPending = null;
    if (typeof r.latest_balance_cents === 'number') S.lastBankBalanceCents = r.latest_balance_cents;
    S.inboxTab = 'bank';
    const matchedTxt = r.match_result ? (' · 自动匹配 ' + (r.match_result.matched || 0) + ' 笔') : '';
    toast('导入完成：新增 ' + r.imported + ' 笔，重复 ' + (r.duplicates || 0) + ' 笔' + matchedTxt);
    closeModal();
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function submitBankDropImport(){
  const p = S.bankDropPending;
  if (!p) { toast('请重新选择流水文件', 'err'); return; }
  const sel = $('#bank-drop-account');
  const accountId = (sel && sel.value) || S.bankAccount;
  if (!accountId) { toast('请选择银行账户', 'err'); return; }
  await doBankImport(accountId, p.name, p.mime, p.b64);
}
function openPayrollPreviewForFile(name, b64){
  const parsed = payrollParsePreview(name, b64);
  S.payrollPending = { name: name, b64: b64, period: S.period, parsed: parsed };
  openModal(payrollPreviewModalHtml(parsed, name, S.period), true);
}
function openSheetPickModal(file, b64){
  S.sheetPickPending = { file: file, name: file.name, mime: file.type || '', b64: b64 };
  openModal('<h3>这份表格是什么资料？</h3>' +
    '<p class="muted small">暂未从「' + esc(file.name) + '」表头里明确识别类型，请选择：</p>' +
    '<div class="row mt12"><button class="btn primary" data-act="sheet-pick-bank">这是银行流水</button><button class="btn" data-act="sheet-pick-payroll">这是工资表</button><button class="btn ghost" data-act="close-modal">取消</button></div>');
}
async function handleInboxDropFiles(files){
  const invs = [], sheets = [], other = [];
  files.forEach(f => {
    const ext = fileExt(f.name);
    if (ext === 'xml' || ext === 'ofd' || ext === 'pdf') invs.push(f);
    else if (ext === 'json') invs.push(f);
    else if (SHEET_EXTS.includes(ext)) sheets.push(f);
    else other.push(f);
  });
  if (other.length) toast('不支持的文件格式：' + other.map(f => f.name).join('、') + '（支持发票 XML/OFD/PDF/JSON、流水 CSV/XLSX、工资 CSV/JSON）', 'err');
  let okCount = 0, dupCount = 0, propCount = 0, failCount = 0;
  for (const f of invs) {
    if (fileExt(f.name) === 'json') {
      try {
        const b64 = await readFileBase64(f);
        const text = payrollDecodeText(b64);
        const kind = classifyJsonPayload(text);
        if (kind === 'payroll') { openPayrollPreviewForFile(f.name, b64); return; }
        if (kind === 'bank') { await openBankImportModal(f, b64); return; }
      } catch(e) {}
    }
    const res = await uploadInvoiceFile(f, { skipRender: true });
    if (res.ok) {
      if (res.duplicate) dupCount++; else okCount++;
      if (res.proposed) propCount++;
    } else failCount++;
  }
  if (invs.length) {
    const parts = [];
    if (okCount) parts.push('入档 ' + okCount + ' 张');
    if (propCount) parts.push('自动生成 ' + propCount + ' 笔提案');
    if (dupCount) parts.push('重复 ' + dupCount + ' 张');
    if (failCount) parts.push('失败 ' + failCount + ' 张');
    toast(parts.join(' · ') || '发票处理完成', failCount && !okCount ? 'err' : undefined);
    S.inboxTab = propCount > 0 ? 'proposals' : 'invoices';
    if (!sheets.length) await renderRoute();
  }
  if (sheets.length) {
    const f = sheets[0];
    const ext = fileExt(f.name);
    try {
      const b64 = await readFileBase64(f);
      if (ext === 'xlsx' || ext === 'xls') {
        await openBankImportModal(f, b64);
        return;
      }
      const text = payrollDecodeText(b64);
      const kind = classifyCsvHeader(text);
      if (kind === 'payroll') openPayrollPreviewForFile(f.name, b64);
      else if (kind === 'bank') await openBankImportModal(f, b64);
      else openSheetPickModal(f, b64);
    } catch(e) { toast(e.message, 'err'); }
  }
  if (!invs.length && !sheets.length && !other.length) toast('没有可上传的文件', 'err');
}
async function payrollCarryForward(){
  try {
    const r = await api('/api/payroll/carry-forward', { method:'POST', body:{ period: S.period, auto_propose: true } });
    const srcTxt = r.source === 'previous_period' && r.source_period ? ('沿用 ' + r.source_period + ' 工资') : '按在职员工花名册';
    if (r.count > 0) {
      const propTxt = r.proposals_created ? ('，并自动生成 ' + r.proposals_created + ' 张待确认提案') : '';
      toast('已' + srcTxt + '生成 ' + r.count + ' 条工资运行' + propTxt + (r.skipped_count ? '（跳过 ' + r.skipped_count + ' 条已生成/入账）' : ''));
      S.inboxTab = r.proposals_created ? 'proposals' : 'payroll';
    } else if (r.skipped_count > 0) {
      toast('本期工资已全部生成或入账（跳过 ' + r.skipped_count + ' 条），无需重复沿用');
      S.inboxTab = 'payroll';
    } else {
      toast('没有生成新的工资运行');
      S.inboxTab = 'payroll';
    }
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}

function bankSectionHtml(accounts, acc, txns, rec){
  if (!acc) return '<div class="card empty">还没有银行账户。<div class="mt12"><button class="btn primary" data-act="bank-add-account">＋ 新增账户</button></div></div>';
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
  return '<div class="row" style="margin-bottom:10px">' + chips + '<button class="chip" data-act="bank-add-account">＋ 新增账户</button></div>' +
    '<div class="card"><div class="row between"><div><div class="strong">' + esc(acc.name) + ' <span class="tiny">→ 科目 ' + esc(acc.ledger_code) + '</span></div><div class="tiny">账面余额 ' + fmt(acc.ledger_balance_cents || 0) + ' · 未匹配 ' + (acc.unmatched_count || 0) + ' 笔</div></div>' +
      '<div class="row"><label class="btn primary" style="display:inline-block;cursor:pointer">导入流水（CSV / JSON / XLSX）<input id="bank-file" type="file" accept=".csv,.json,.xlsx,.xls" style="display:none"></label><button class="btn" data-act="bank-auto">自动匹配</button></div></div>' +
      '<div class="tiny mt8">CSV 列名支持：交易日期 / 摘要 / 对方户名 / 交易金额 / 收支方向 / 余额 / 流水号（同义词自动识别）；导入文件按 SHA-256 归档去重。</div></div>' +
    '<div class="section-row"><h2>流水</h2><span class="tiny">' + txns.length + ' 笔</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>方向 / 金额</th><th>对方 / 摘要</th><th class="right">余额</th><th>匹配</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="section-row"><h2>余额调节</h2><div class="row"><input id="bank-stmt-balance" class="form-input" style="width:170px" type="number" step="0.01" placeholder="对账单余额（元）" value="' + (rec ? (rec.statement_balance_cents / 100).toFixed(2) : (typeof S.lastBankBalanceCents === 'number' ? (S.lastBankBalanceCents / 100).toFixed(2) : (txns.length && txns[txns.length - 1].balance_cents != null ? (txns[txns.length - 1].balance_cents / 100).toFixed(2) : ''))) + '"><button class="btn" data-act="bank-reconcile">生成余额调节表</button></div></div>' + recHtml;
}

function payrollSectionHtml(runs, emps){
  const rows = runs.length ? runs.map(r => {
    let ops = '';
    if (r.status === 'draft') ops = '<button class="btn sm primary" data-act="payroll-propose" data-id="' + esc(r.id) + '">生成 3 张提案</button>';
    else if (r.status === 'proposed') ops = '<button class="btn sm primary" data-act="payroll-confirm" data-id="' + esc(r.id) + '">一键确认整组</button>';
    else ops = '<span class="badge jade">已入账</span>';
    return '<tr><td><b>' + esc(r.employee_name) + '</b><div class="tiny">' + esc(r.period) + '</div></td><td class="num">' + fmt(r.gross_cents) + '</td><td class="num">' + fmt(r.personal_social_cents) + '</td><td class="num">' + fmt(r.unit_social_cents) + '</td><td class="num">' + fmt(r.iit_cents) + '</td><td class="num"><b>' + fmt(r.net_cents) + '</b></td><td>' + ops + '</td></tr>';
  }).join('') : '<tr><td colspan="7" class="empty">本期还没有工资表。薪资没变可直接点上方「一键沿用上月 / 花名册」生成，有变动再导入新表。</td></tr>';
  const empRows = emps.map(e => '<tr><td>' + esc(e.name) + '</td><td>' + esc(e.position || '') + '</td><td class="num">' + fmt(e.gross_cents) + '</td><td class="num">' + fmt(e.declared_wage_cents) + '</td><td class="num">' + fmt(e.special_deduction_cents) + '</td><td>' + (e.deep_hukou ? '深户' : '非深户') + '</td></tr>').join('');
  return '<div class="card"><div class="row between"><div><h3 class="h3">本月工资</h3><div class="tiny">平时薪资没变化直接「一键沿用上月 / 花名册」；有调薪或增减员再导入 CSV / JSON 新表（导入前会先预览）。</div></div>' +
      '<div class="row payroll-upload-actions"><button type="button" class="btn primary" data-act="payroll-carry-forward">一键沿用上月 / 花名册</button><label class="btn" style="display:inline-block;cursor:pointer">选择工资表文件<input id="payroll-file" type="file" accept=".csv,.json" style="display:none"></label><button type="button" class="btn ghost" onclick="window.payrollDownloadTemplate(false)">模板</button><button type="button" class="btn ghost" onclick="window.payrollDownloadTemplate(true)">示例</button></div></div></div>' +
    '<div class="section-row"><h2>' + esc(S.period) + ' 工资运行</h2><span class="tiny">每个员工 3 张凭证：计提工资 / 发放工资 / 单位社保 · 可整组确认</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>员工</th><th class="right">应发</th><th class="right">个人社保</th><th class="right">单位社保</th><th class="right">个税</th><th class="right">实发</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="section-row"><h2>员工花名册</h2><span class="tiny">' + emps.length + ' 人</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>姓名</th><th>岗位</th><th class="right">应发工资</th><th class="right">社保缴费工资</th><th class="right">专项附加扣除</th><th>户籍</th></tr></thead><tbody>' + empRows + '</tbody></table></div>';
}

async function viewInbox(root){
  const [inv, props, accts, rr, ee] = await Promise.all([
    api('/api/invoices'),
    api('/api/proposals'),
    api('/api/bank/accounts'),
    api('/api/payroll/runs?period=' + S.period),
    api('/api/employees')
  ]);
  const invoices = inv.invoices || [];
  const proposals = props.proposals || [];
  const open = proposals.filter(p => ['ready','needs_info','risky','blocked'].includes(p.status));
  const done = proposals.filter(p => ['posted','rejected'].includes(p.status)).slice(0, 10);
  const accounts = accts.accounts || [];
  S.bankAccounts = accounts;
  if (!S.bankAccount || !accounts.some(a => a.id === S.bankAccount)) S.bankAccount = accounts.length ? accounts[0].id : null;
  const acc = accounts.find(a => a.id === S.bankAccount) || null;
  let txns = [], rec = null;
  if (acc) {
    const [txRes, recRes] = await Promise.all([
      api('/api/bank/transactions?account_id=' + encodeURIComponent(acc.id) + '&period=' + S.period),
      api('/api/bank/reconciliation?account_id=' + encodeURIComponent(acc.id) + '&period=' + S.period + '&saved=1').catch(() => null)
    ]);
    txns = txRes.transactions || [];
    rec = recRes;
  }
  const runs = rr.runs || [];
  const emps = ee.employees || [];
  const tab = ['proposals', 'invoices', 'bank', 'payroll'].includes(S.inboxTab) ? S.inboxTab : 'invoices';
  S.inboxTab = tab;

  // 三件套状态汇总
  const invPending = invoices.filter(x => x.status !== 'posted' && x.status !== 'ignored').length;
  const invStatusTxt = !invoices.length ? '尚未上传' : (invPending ? (invPending + ' 张待处理') : '全部已处理');
  const invBadge = !invoices.length ? '' : (invPending ? 'amber' : 'jade');
  const bankUnmatched = txns.filter(t => t.match_status === 'unmatched').length;
  const bankStatusTxt = !txns.length ? '本期未导入' : (bankUnmatched ? (bankUnmatched + ' 笔待匹配') : '全部已匹配');
  const bankBadge = !txns.length ? '' : (bankUnmatched ? 'amber' : 'jade');
  const payPosted = runs.filter(r => r.status === 'posted').length;
  const payProposed = runs.filter(r => r.status === 'proposed').length;
  const payDraft = runs.filter(r => r.status === 'draft').length;
  const payStatusTxt = !runs.length ? '待生成' : (payPosted === runs.length ? '已全部入账' : (payProposed ? (payProposed + ' 条待确认') : (payDraft + ' 条待出提案')));
  const payBadge = !runs.length ? '' : (payPosted === runs.length ? 'jade' : 'amber');

  const summaryHtml = '<div class="collect-summary">' +
    '<button type="button" class="card collect-card' + (tab === 'invoices' ? ' active' : '') + '" data-act="inbox-tab" data-tab="invoices">' +
      '<div class="collect-card-head"><span>发票</span><span class="badge ' + invBadge + '">' + esc(invStatusTxt) + '</span></div>' +
      '<div class="collect-card-num">' + invoices.length + ' <span class="tiny">张</span></div>' +
      '<div class="collect-card-sub">XML / OFD / PDF / JSON</div>' +
    '</button>' +
    '<button type="button" class="card collect-card' + (tab === 'bank' ? ' active' : '') + '" data-act="inbox-tab" data-tab="bank">' +
      '<div class="collect-card-head"><span>银行流水</span><span class="badge ' + bankBadge + '">' + esc(bankStatusTxt) + '</span></div>' +
      '<div class="collect-card-num">' + txns.length + ' <span class="tiny">笔</span></div>' +
      '<div class="collect-card-sub">' + esc(acc ? acc.name : '未设置账户') + ' · 本期</div>' +
    '</button>' +
    '<div class="card collect-card collect-card-payroll' + (tab === 'payroll' ? ' active' : '') + '" data-act="inbox-tab" data-tab="payroll" role="button" tabindex="0">' +
      '<div class="collect-card-head"><span>工资</span><span class="badge ' + payBadge + '">' + esc(payStatusTxt) + '</span></div>' +
      '<div class="collect-card-num">' + runs.length + ' <span class="tiny">条</span></div>' +
      '<div class="collect-card-sub row between"><span>花名册 ' + emps.length + ' 人</span>' + (!runs.length ? '<button type="button" class="btn sm primary collect-card-act" data-act="payroll-carry-forward">一键沿用</button>' : '') + '</div>' +
    '</div>' +
  '</div>';

  const cm = Number(String(S.period || '').slice(5, 7)) || 12;
  const dropHtml = '<div class="card drop-zone mt12" id="invoice-drop">' +
    '<div class="strong">把发票、银行流水或工资表拖到这里</div>' +
    '<div class="tiny mt8">自动识别文件类型并分流：发票（XML / OFD / PDF / JSON）、银行流水（CSV / XLSX / JSON）、工资表（CSV / JSON）</div>' +
    '<div class="row" style="justify-content:center;margin-top:12px">' +
      '<label class="btn primary" style="display:inline-block;cursor:pointer">上传发票（可多选）<input id="invoice-file" type="file" multiple accept=".xml,.ofd,.pdf,.json" style="display:none"></label>' +
      '<label class="btn" style="display:inline-block;cursor:pointer">导入银行流水<input id="bank-quick-file" type="file" accept=".csv,.json,.xlsx,.xls" style="display:none"></label>' +
      '<button type="button" class="btn" data-act="payroll-carry-forward">工资一键沿用</button>' +
      '<button type="button" class="btn" data-act="reimburse-open">填报销单</button>' +
    '</div>' +
    '<div id="upload-status" class="tiny mt8"></div>' +
    '<div class="chips" style="justify-content:center;margin-bottom:0">' +
      '<button class="chip" data-act="quick" data-text="华为云 ' + cm + ' 月发票，帮我记一下">华为云 ' + cm + ' 月发票，帮我记一下</button>' +
      '<button class="chip" data-act="quick" data-text="' + cm + ' 月工资还是 5000">' + cm + ' 月工资还是 5000</button>' +
    '</div>' +
  '</div>';

  const tabbarHtml = '<div class="tabbar collect-tabs" role="tablist">' +
    '<button type="button" class="tab' + (tab === 'proposals' ? ' active' : '') + '" data-act="inbox-tab" data-tab="proposals" role="tab">待确认提案 (' + open.length + ')</button>' +
    '<button type="button" class="tab' + (tab === 'invoices' ? ' active' : '') + '" data-act="inbox-tab" data-tab="invoices" role="tab">发票 (' + invoices.length + ')</button>' +
    '<button type="button" class="tab' + (tab === 'bank' ? ' active' : '') + '" data-act="inbox-tab" data-tab="bank" role="tab">银行流水 (' + txns.length + ')</button>' +
    '<button type="button" class="tab' + (tab === 'payroll' ? ' active' : '') + '" data-act="inbox-tab" data-tab="payroll" role="tab">工资 (' + runs.length + ')</button>' +
  '</div>';

  let panelHtml = '';
  if (tab === 'proposals') {
    const readyList = open.filter(p => p.status === 'ready');
    const reviewList = open.filter(p => p.status !== 'ready');
    panelHtml = (open.length
      ? readyBatchBarHtml(readyList) +
        (readyList.length ? '<div class="section-row" style="margin-top:0"><h2>绿灯待确认（' + readyList.length + '）</h2><span class="tiny">已通过全部规则校验</span></div>' + readyList.map(p => proposalCard(p)).join('') : '') +
        (reviewList.length ? '<div class="section-row"><h2>需人工看一眼（' + reviewList.length + '）</h2><span class="tiny">有风险 / 缺信息 / 被拦截</span></div>' + reviewList.map(p => proposalCard(p)).join('') : '')
      : '<div class="card empty">没有待确认的提案。</div>') +
      (done.length ? '<div class="section-row"><h2>已处理</h2></div>' + done.map(p => proposalCard(p)).join('') : '');
  } else if (tab === 'invoices') {
    const invHtml = invoices.length ? invoices.map(invoiceCard).join('') : '<div class="card empty">还没有发票。把数电票拖到上面的虚线框，或直接说一句话。</div>';
    panelHtml = '<div class="section-row" style="margin-top:0"><h2>发票</h2><span class="tiny">' + invoices.length + ' 张 · 未联网查验的标注为「未查验」</span></div><div class="stack">' + invHtml + '</div>';
  } else if (tab === 'bank') {
    panelHtml = bankSectionHtml(accounts, acc, txns, rec);
  } else if (tab === 'payroll') {
    panelHtml = payrollSectionHtml(runs, emps);
  }

  root.innerHTML = '<h1 class="h1">资料收集</h1><div class="sub" style="margin:-8px 0 14px">' + periodLabel(S.period) + ' · 收齐发票、银行流水、工资三样资料，确认提案后入账</div>' +
    summaryHtml + dropHtml + tabbarHtml + '<div class="panel">' + panelHtml + '</div>';

  const fileEl = $('#invoice-file');
  if (fileEl) fileEl.addEventListener('change', async () => {
    const list = Array.from(fileEl.files || []);
    if (!list.length) return;
    fileEl.value = '';
    if (list.length === 1) await uploadInvoiceFile(list[0]);
    else await handleInboxDropFiles(list);
  });
  const bqf = $('#bank-quick-file');
  if (bqf) bqf.addEventListener('change', async () => {
    const f = bqf.files && bqf.files[0]; if (!f) return;
    bqf.value = '';
    try {
      const b64 = await readFileBase64(f);
      await openBankImportModal(f, b64);
    } catch(e) { toast(e.message, 'err'); }
  });
  const bf = $('#bank-file');
  if (bf && acc) bf.addEventListener('change', async () => {
    const file = bf.files && bf.files[0]; if (!file) return;
    bf.value = '';
    try {
      const b64 = await readFileBase64(file);
      await doBankImport(acc.id, file.name, file.type || '', b64);
    } catch(e) { toast(e.message, 'err'); }
  });
  const pf = $('#payroll-file');
  if (pf) pf.addEventListener('change', async () => {
    const file = pf.files && pf.files[0]; if (!file) return;
    pf.value = '';
    try {
      const b64 = await readFileBase64(file);
      openPayrollPreviewForFile(file.name, b64);
    } catch(e) { toast(e.message, 'err'); }
  });
  const dz = $('#invoice-drop');
  if (dz) {
    dz.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; dz.classList.add('drag-over'); });
    dz.addEventListener('dragenter', e => { e.preventDefault(); e.stopPropagation(); dz.classList.add('drag-over'); });
    dz.addEventListener('dragleave', e => { e.stopPropagation(); if (!dz.contains(e.relatedTarget)) dz.classList.remove('drag-over'); });
    dz.addEventListener('drop', async e => {
      e.preventDefault(); e.stopPropagation();
      dz.classList.remove('drag-over');
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (!files.length) return;
      await handleInboxDropFiles(files);
    });
  }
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
  const posted = all.filter(v => v.status === 'posted').length, reversed = all.filter(v => v.status === 'reversed').length;
  const q0 = S.ledgerQuery || '';
  const statusRows = () => filter === 'all' ? all : all.filter(v => v.status === filter);
  const haystack = v => {
    const lines = v.lines || [];
    const amounts = [];
    const addAmt = c => { const n = Math.abs(Number(c || 0)); if (!n) return; amounts.push(fmt(n), (n / 100).toFixed(2), String(n / 100).replace(/\B(?=(\d{3})+(?!\d))/g, ',')); };
    addAmt(lines.reduce((s, l) => s + (l.debit_cents || 0), 0));
    lines.forEach(l => { addAmt(l.debit_cents); addAmt(l.credit_cents); });
    return [v.no, v.summary, v.date, v.status, v.source, lines.map(l => [l.account, l.account_name, l.memo, l.aux].filter(Boolean).join(' ')).join(' '), amounts.join(' ')].join(' ').toLowerCase();
  };
  const matches = (v, q) => {
    const tokens = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    const raw = haystack(v);
    const compact = raw.replace(/[,\s¥￥]/g, '');
    return tokens.every(t => raw.indexOf(t) >= 0 || compact.indexOf(t.replace(/[,\s¥￥]/g, '')) >= 0);
  };
  root.innerHTML = '<h1 class="h1">账本</h1>' +
    '<div class="row between" style="margin-bottom:12px"><div class="row">' +
      (allPeriods ? '<a class="chip" href="#/ledger">只看本期</a>' : '<a class="chip" href="#/ledger/all">全部期间</a>') +
      '<button class="chip ' + (filter === 'all' ? 'active' : '') + '" data-act="ledger-filter" data-filter="all">全部 ' + all.length + '</button>' +
      '<button class="chip ' + (filter === 'posted' ? 'active' : '') + '" data-act="ledger-filter" data-filter="posted">已过账 ' + posted + '</button>' +
      '<button class="chip ' + (filter === 'reversed' ? 'active' : '') + '" data-act="ledger-filter" data-filter="reversed">已冲销 ' + reversed + '</button>' +
    '</div><div class="tiny">已过账不可改；只能冲销 + 更正 · 审计链可验证</div></div>' +
    '<div class="ledger-tools"><div class="ledger-search">' + ICONS.search + '<input id="ledger-search" class="form-input" type="search" autocomplete="off" aria-label="搜索凭证" placeholder="搜索摘要 / 金额 / 科目 / 凭证号" value="' + esc(q0) + '"></div><button type="button" class="btn sm" id="ledger-clear">清空</button><span id="ledger-count" class="tiny"></span></div>' +
    '<div id="ledger-table"></div>';
  const input = $('#ledger-search');
  const renderList = q => {
    const base = statusRows();
    const list = base.filter(v => matches(v, q));
    const box = $('#ledger-table');
    if (box) box.innerHTML = list.length ? voucherTable(list) : (String(q || '').trim() ? '<div class="card empty">没有找到匹配「' + esc(String(q).trim()) + '」的凭证。<div class="tiny mt8">可以换一个关键词，或点搜索框旁的「清空」。</div></div>' : voucherTable(list));
    const cnt = $('#ledger-count');
    if (cnt) cnt.textContent = String(q || '').trim() ? ('找到 ' + list.length + ' / ' + base.length + ' 张') : ('共 ' + base.length + ' 张');
    const clear = $('#ledger-clear');
    if (clear) clear.disabled = !String(q || '').trim();
  };
  if (input) input.addEventListener('input', function(){ S.ledgerQuery = input.value; renderList(input.value); });
  const clear = $('#ledger-clear');
  if (clear) clear.addEventListener('click', function(){ if (!input) return; input.value = ''; S.ledgerQuery = ''; renderList(''); input.focus(); });
  renderList(q0);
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
  let dash = (S.dashboard && S.dashboard.period === S.period) ? S.dashboard : null;
  if (!dash || typeof dash.has_activity !== 'boolean') {
    try { dash = await api('/api/dashboard?period=' + S.period); } catch(e) {}
  }
  let hasActivity;
  if (dash && typeof dash.has_activity === 'boolean') hasActivity = dash.has_activity;
  else if (dash && typeof dash.voucher_count === 'number') hasActivity = dash.voucher_count > 0;
  else {
    try { const vd = await api('/api/vouchers?period=' + S.period + '&limit=500'); hasActivity = (vd.vouchers || []).some(v => v.status === 'posted'); }
    catch(e) { hasActivity = !!((is.revenue_lines || []).length || (is.expense_lines || []).length || (cf.rows || []).length); }
  }
  let explain = '', explainExtra = '';
  if (hasActivity) {
    explain = '上月无数据，无法比较。';
    if (prev) {
      const fields = [['营业收入','revenue_cents'],['营业成本','operating_cost_cents'],['管理费用','admin_expense_cents'],['财务费用','finance_expense_cents'],['销售费用','selling_expense_cents'],['税金及附加','taxes_and_surcharges_cents']];
      const diffs = fields.map(f => ({n:f[0], d: is[f[1]] - prev[f[1]]})).filter(x => x.d !== 0).sort((a,b) => Math.abs(b.d) - Math.abs(a.d)).slice(0,3);
      explain = diffs.length ? '较上月：' + diffs.map(x => x.n + ' ' + fmtSigned(x.d)).join('、') + '。' : '本月与上月各科目无变化。';
      const zeroed = fields.map(f => ({n:f[0], v:prev[f[1]]})).filter(x => x.v > 0 && is[fields.find(f => f[0] === x.n)[1]] === 0);
      if (zeroed.length) explainExtra = zeroed.map(x => '上月' + x.n + ' ' + fmt(x.v) + '，本月为 0，并非本月发生额').join('；') + '。';
    }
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
  const monthTxt = Number(S.period.slice(5, 7)) + ' 月';
  const explainHtml = hasActivity
    ? '<div class="small"><span class="badge jade">AI 解释</span> <span class="muted">' + esc(explain) + '</span>' + (explainExtra ? ' <span class="muted">' + esc(explainExtra) + '</span>' : '') + '</div>'
    : '<div class="small report-empty"><span class="badge amber">本月提示</span> <span>' + esc(monthTxt) + '还没有凭证，本月报表暂无数据。</span><div class="tiny mt8">本月净利润和各项费用暂为 ¥0.00；记一笔凭证或导入流水后，这里会自动更新。' + (prev ? '上月报表仅作历史对比，不代表本月发生额。' : '') + '</div></div>';
  root.innerHTML = '<h1 class="h1">报表</h1>' +
    '<div class="card"><div class="row between"><div><div class="tiny">' + periodLabel(S.period) + ' · 小企业会计准则</div><div style="font-size:21px;font-weight:700;margin-top:4px">本月净利润 ' + fmt(is.net_profit_cents) + '</div></div><div class="right"><div class="tiny">本年累计净利润</div><div class="strong num" style="font-size:18px">' + fmt(st.ytd_net_profit_cents) + '</div></div></div><div class="divider"></div>' + explainHtml + '</div>' +
    '<div class="tabbar">' + tabs + '</div><div class="panel">' + panel + '</div>' + budgetHtml(budget);
}
function budgetHtml(b){
  const items = b.items || [];
  const rows = items.length ? items.map(i => '<div class="kv"><span>' + esc(i.account_code) + ' ' + esc(i.account_name) + '</span><span class="v">预算 ' + fmt(i.budget_cents) + ' · 实际 ' + fmt(i.actual_cents) + ' · 差异 ' + fmt(i.variance_cents) + '</span></div>').join('') : '<div class="tiny">还没有设置预算。可给管理费用等科目设月度预算，系统按已入账凭证计算实际与差异。</div>';
  return '<div class="card mt16"><div class="row between"><h3 class="h3">本月预算 vs 实际</h3><div class="row"><button class="btn sm" data-act="budget-set">设置预算</button><button class="btn sm" data-act="scenario-open">情景模拟</button></div></div>' + rows + (items.length ? '<div class="tiny mt8">预算合计 ' + fmt(b.expense_budget_total_cents) + ' · 实际 ' + fmt(b.expense_actual_total_cents) + ' · 差异 ' + fmt(b.expense_variance_cents) + '</div>' : '') + '</div>';
}

/* ───────────────────────── 税务 ───────────────────────── */
function obligationPendingVerify(o){ return !!(o && o.status === 'done' && /未见回执|待核验/.test(o.note || '')); }
function obligationIsFiling(o){
  const code = String((o && (o.code || o.id)) || '').split(':')[0];
  return ['vat', 'cit', 'iit', 'social', 'fs', 'stamp'].includes(code);
}
function obligationBadge(o){
  if (o.status === 'done' || o.status === 'done_self') return obligationPendingVerify(o)
    ? '<span class="badge amber">已标记完成 · 待核验</span>'
    : '<span class="badge jade">已完成</span>';
  if (o.status === 'done_by_agency') return '<span class="badge jade">原代账已办结</span>';
  if (o.status === 'agency_unverified') return '<span class="badge amber">代账未核验</span>';
  if (o.status === 'skipped') return '<span class="badge">已跳过</span>';
  if (obOverdue(o)) return '<span class="badge red">已逾期 ' + obOverdueDays(o) + ' 天</span>';
  if (o.status === 'doing') return '<span class="badge blue">进行中</span>';
  return '<span class="badge amber">待办</span>';
}
function sortObligations(list){
  return (list || []).slice().sort((a, b) => {
    const ao = obOverdue(a) ? 0 : 1, bo = obOverdue(b) ? 0 : 1;
    if (ao !== bo) return ao - bo;
    return String(a.due_at || '').localeCompare(String(b.due_at || ''));
  });
}

function obligationRow(o){
  const od = obOverdue(o);
  const doneLike = o.status === 'done' || o.status === 'done_self';
  const btn = doneLike
    ? '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="pending">重新打开</button>'
    : '<button class="btn sm" data-act="obligation" data-id="' + esc(o.id) + '" data-status="done">标记完成</button>';
  const packetLabel = obligationIsFiling(o) ? '申报包' : '办理清单';
  const mergeTip = (window.Takeover && window.Takeover.mergeTipHtml) ? window.Takeover.mergeTipHtml(o) : '';
  return '<div class="ob-row' + (od ? ' overdue' : '') + '"' + (od ? ' data-overdue="1"' : '') + '><div class="decide-main"><div class="ob-title">' + esc(o.title) + ' ' + obligationBadge(o) + '</div><div class="ob-detail">截止 ' + esc(o.due_at) + ' · ' + esc(o.system || '') + ' · ' + esc(o.detail || '') + (o.note ? ' · ' + esc(o.note.slice(0, 80)) : '') + '</div>' + mergeTip + '</div><div class="row"><button class="btn sm" data-act="packet" data-obligation="' + esc(o.id) + '">' + packetLabel + '</button>' + btn + '</div></div>';
}
async function viewTax(root){
  let q = '/api/tax/summary?period=' + S.period;
  if (S.taxOverride.special) q += '&special_cents=' + S.taxOverride.special;
  if (S.taxOverride.unissued) q += '&unissued_cents=' + S.taxOverride.unissued;
  const t = await api(q);
  S.tax = t;
  const vat = t.vat || {};
  const hasContractComps = Array.isArray(t.tax_components) && t.tax_components.length > 0;
  const comps = taxComponentsOf(t);
  const taxDue = (hasContractComps && typeof t.tax_due_cents === 'number') ? t.tax_due_cents : (comps.length ? taxComponentsSum(comps) : Number(t.tax_due_cents || 0));
  const compByKey = {};
  comps.forEach(c => { compByKey[c.key] = c; });
  const amt = key => compByKey[key] ? fmt(compByKey[key].cents) : '—';
  const compHtml = comps.map(c => {
    const cnotes = Array.isArray(c.notes) ? c.notes : [];
    const pids = Array.isArray(c.policy_ids) ? c.policy_ids : [];
    const chips = pids.map(id => { const p = policyById(id); return p ? '<span class="ev-chip" title="' + esc(p.article || '') + '">' + esc(p.doc_no) + '</span>' : ''; }).join(' ');
    const basisTag = c.basis_label ? ' <span class="badge tax-basis-tag">' + esc(c.basis_label) + '</span>' : '';
    return '<div class="tax-comp"><div class="tax-comp-head"><span><b>' + esc(c.label || c.key) + '</b>' + basisTag + '</span><span class="tax-comp-amt">' + fmt(c.cents) + '</span></div>' +
      (cnotes.length ? '<div class="tax-comp-notes">' + cnotes.map(esc).join('<br>') + '</div>' : '') +
      (chips ? '<div class="tax-comp-notes">' + chips + '</div>' : '') + '</div>';
  }).join('');
  const ob = t.obligations || [];
  // 严格限定 status = 'pending' 进入逾期统计与主待办列表；默认隐藏 done_by_agency 与 skipped
  const current = sortObligations(ob.filter(o => o.status === 'pending'));
  const overdueItems = current.filter(obOverdue);
  const periodItems = current.filter(o => !obOverdue(o));
  const past = ob.filter(o => o.status === 'done' || o.status === 'done_self');
  const agencyUnverified = Array.isArray(t.agency_unverified) ? t.agency_unverified : ob.filter(o => o.status === 'agency_unverified');
  const overdueList = Array.isArray(t.overdue) ? t.overdue.filter(o => o.status === 'pending') : overdueItems;
  const overdueCount = typeof t.overdue_count === 'number' ? t.overdue_count : overdueList.length;
  const next = current[0];
  const nextTxt = next ? ((obOverdue(next) ? '最早逾期：' : '下一笔：') + esc(next.title) + ' · 截止 ' + esc(next.due_at)) : '暂无待办';
  const overdueSectionHtml = overdueItems.length
    ? '<div class="ob-list overdue-list">' + overdueItems.slice(0, 5).map(obligationRow).join('') +
      (overdueItems.length > 5
        ? '<details class="fold mt8 overdue-more"><summary>展开其余 ' + (overdueItems.length - 5) + ' 项历史逾期（共 ' + overdueItems.length + ' 项）</summary><div class="ob-list mt8">' + overdueItems.slice(5).map(obligationRow).join('') + '</div></details>'
        : '') + '</div>'
    : '';
  const verifyBannerHtml = (window.Takeover && window.Takeover.verifyBannerHtml) ? window.Takeover.verifyBannerHtml(t) : '';
  const agencyFoldHtml = (window.Takeover && window.Takeover.agencyFoldHtml) ? window.Takeover.agencyFoldHtml(agencyUnverified) : '';
  const pols = t.policies || [];
  const allNotes = Array.isArray(t.notes) ? t.notes : [];
  const vatNotes = (vat.notes || []).filter(n => !allNotes.includes(n));
  root.innerHTML = '<div class="tk-tax-head"><div><h1 class="h1">税务</h1><div class="sub" style="margin:-8px 0 14px">' + esc(S.boot.company.region) + ' · 小规模纳税人 · ' + periodLabel(S.period) + ' · 按季申报</div></div>' +
    '<div class="tk-head-actions"><button type="button" class="btn sm" data-act="tk-open-wizard">接管设置</button><button type="button" class="btn sm" data-act="tk-bulk-agency">批量处理历史逾期</button></div></div>' +
    verifyBannerHtml +
    (overdueCount > 0 ? '<div class="alert-red" id="tax-overdue-banner"><b>' + overdueCount + ' 项已逾期</b><span>已置顶展示前 5 条，其余历史逾期可展开查看。</span></div>' : '') +
    '<div class="grid-2"><div>' +
      '<div class="card tax-big"><div class="tiny">本季估算应缴（' + esc(t.quarter || quarterOf(S.period)) + '）</div><div class="num">' + fmt(taxDue) + '</div><div class="small muted">按已录入数据估算 · 估算，不等于申报表</div>' +
        '<div class="tax-comps mt12">' + compHtml + '</div>' +
        '<div class="tiny mt8">合计 ' + fmt(taxDue) + ' = 以上 ' + comps.length + ' 项之和' + (t.tax_due_consistent === false ? ' · <span style="color:var(--red)">分项合计与应缴不一致，请核对</span>' : '') + '</div>' +
      '</div>' +
      (overdueSectionHtml ? '<div class="section-row"><h2>已逾期事项</h2><span class="tiny">' + overdueItems.length + ' 项待处理</span></div>' + overdueSectionHtml : '') +
      '<div class="section-row"><h2>本月要做的事</h2><span class="tiny">' + nextTxt + '</span></div><div class="ob-list">' + (periodItems.length ? periodItems.map(obligationRow).join('') : '<div class="empty">本月没有未逾期的待办义务。</div>') + '</div>' +
      agencyFoldHtml +
      '<h2 class="h2">上期回执</h2><div class="ob-list">' + (past.length ? past.map(obligationRow).join('') : '<div class="empty">暂无已完成记录。</div>') + '</div>' +
    '</div><div>' +
      '<div class="card"><h3 class="h3">已核定税种</h3>' +
        '<div class="kv"><span>增值税 · 小规模 · 按季</span><span class="v"><span class="num">' + amt('vat') + '</span> <span class="tiny">1%</span></span></div>' +
        '<div class="kv"><span>城市维护建设税 · 减半</span><span class="v"><span class="num">' + amt('city_tax') + '</span> <span class="tiny">7% × 50%</span></span></div>' +
        '<div class="kv"><span>教育费附加 · 季度≤30万免征</span><span class="v"><span class="num">' + amt('surtax') + '</span> <span class="tiny">3% + 2%</span></span></div>' +
        '<div class="kv"><span>企业所得税 · 小型微利</span><span class="v"><span class="num">' + amt('cit') + '</span> <span class="tiny">实际 5%</span></span></div>' +
        '<div class="kv"><span>个人所得税 · 工资薪金</span><span class="v"><span class="tiny">随工资预扣</span></span></div>' +
        '<div class="kv"><span>印花税</span><span class="v"><span class="num">' + amt('stamp') + '</span> <span class="tiny">0.03% / 0.025%</span></span></div>' +
      '</div>' +
      '<div class="card"><h3 class="h3">税额分项 · 为什么是 ' + fmt(taxDue) + '？</h3>' +
        (vatNotes.length ? '<div class="small">' + vatNotes.map(esc).join('<br>') + '</div><div class="divider"></div>' : '') +
        '<div class="tiny">本季销售额 ' + fmt(t.sales_cents) + '（普票 ' + fmt(t.general_cents) + ' · 专票 ' + fmt(t.special_cents) + ' · 未开票 ' + fmt(t.unissued_cents) + '）</div>' +
        '<div class="tiny mt8">企业所得税（累计利润口径）' + fmt((t.cit || {}).tax_cents) + ' · ' + esc(((t.cit || {}).notes || [])[0] || '') + '</div>' +
        (allNotes.length ? '<div class="tiny mt8">' + allNotes.map(esc).join('<br>') + '</div>' : '') +
        '<div class="mt8">' + (vat.policy_ids || []).map(id => { const p = policyById(id); return p ? '<span class="ev-chip" title="' + esc(p.article) + '">' + esc(p.doc_no) + '</span>' : ''; }).join(' ') + '</div>' +
      '</div>' +
      '<div class="card"><h3 class="h3">重算：专票 / 未开票销售额（元）</h3><div class="form-row"><input id="tax-special" class="form-input" type="number" step="0.01" min="0" value="' + (t.special_cents / 100).toFixed(2) + '" placeholder="专票销售额"><input id="tax-unissued" class="form-input" type="number" step="0.01" min="0" value="' + (t.unissued_cents / 100).toFixed(2) + '" placeholder="未开票销售额"></div><div class="form-row"><button class="btn" data-act="tax-recalc">重新估算</button><span class="tiny" style="align-self:center">不修改账本，仅重算估算</span></div></div>' +
      '<div class="card"><h3 class="h3">政策提醒</h3><div class="small">小规模减免执行至 2027-12-31<br>2027 年社保基数待公布<br><span class="tiny">政策库最后核对 2026-12-18</span></div></div>' +
      '<div class="card"><h3 class="h3">政策引用</h3>' + pols.map(p => '<div class="policy-item"><div class="p-title">' + esc(p.doc_no) + '</div><div class="p-body">' + esc(p.summary) + ' <a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a></div></div>').join('') + '</div>' +
    '</div></div>';
}

/* ───────────────────────── 月结 ───────────────────────── */
function checkState(it){
  if (it.state === 'ok' || it.state === 'fail' || it.state === 'na') return it.state;
  if (it.ok === true) return 'ok';
  if (it.ok === false) return 'fail';
  return 'na';
}
const CHECK_ACTION_HREF = { ledger: '#/ledger', proposals: '#/inbox', inbox: '#/inbox', tax: '#/tax', bank: '#/bank' };
function checkActionHref(it){ return (it && it.action && CHECK_ACTION_HREF[it.action]) || ''; }
function checkRow(it){
  const st = checkState(it);
  const ico = st === 'ok' ? '<span class="check-ico ok">✓</span>' : (st === 'fail' ? '<span class="check-ico bad">!</span>' : '<span class="check-ico na">—</span>');
  const href = checkActionHref(it);
  const act = href ? '<a class="check-action" href="' + href + '">去处理 →</a>' : '';
  return '<div class="check-row ' + st + '">' + ico + '<div class="check-main"><div class="check-title">' + esc(it.title) + '</div><div class="check-detail">' + esc(it.detail) + '</div></div>' + act + '</div>';
}
async function viewClose(root){
  const c = await api('/api/close/checklist?period=' + S.period);
  S.closeChecklist = c;
  const st = await api('/api/statements?period=' + S.period);
  const is = st.income_statement, bs = st.balance_sheet;
  const closed = c.status === 'closed';
  const items = c.items || [];
  const blockers = Array.isArray(c.blockers) ? c.blockers : items.filter(it => checkState(it) === 'fail');
  const canClose = c.can_close === true;
  const blockersHtml = (!closed && blockers.length) ? '<div class="close-blockers" id="close-blockers"><div class="blocker-title">还有 ' + blockers.length + ' 项未完成，不能结账</div>' +
    blockers.map(it => {
      const href = checkActionHref(it);
      return '<div class="blocker-row"><span>· ' + esc(it.title) + (it.detail ? '：' + esc(it.detail) : '') + '</span>' + (href ? '<a href="' + href + '">去处理 →</a>' : '') + '</div>';
    }).join('') + '</div>' : '';
  const onlyVouchersMissing = !closed && blockers.length === 1 && blockers[0].code === 'vouchers';
  root.innerHTML = '<h1 class="h1">月结</h1><div class="sub" style="margin:-8px 0 14px">' + periodLabel(S.period) + ' · ' + (closed ? '已结账' : '待结账') + '</div>' +
    '<div class="grid-2"><div class="card"><h3 class="h3">结账检查清单</h3>' + blockersHtml + items.map(checkRow).join('') + '<div class="divider"></div>' +
      '<div class="row between"><div class="tiny">结账后期间锁定，不能过账；重开需填写原因并留痕。' + (!closed && !canClose ? '<br>先处理上面未完成项，按钮才能点。' : '') + '</div><div class="row">' + (closed ? '<button class="btn" data-act="reopen-period">重开期间</button>' : ((onlyVouchersMissing ? '<button class="btn" data-act="close-zero-period">本月无业务 · 零业务结账</button>' : '') + '<button class="btn primary" data-act="close-period" ' + (canClose ? '' : 'disabled') + '>一键结账</button>')) + '</div></div></div>' +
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
  const today = String((S.boot && S.boot.today) || '');
  const periodSet = new Set(list.map(function(p){ return p.period; }));
  const thisMonth = /^\d{4}-\d{2}/.test(today) ? today.slice(0, 7) : (S.period || '');
  let lastMonth = '';
  if (/^\d{4}-\d{2}$/.test(thisMonth)) {
    const d = new Date(Number(thisMonth.slice(0, 4)), Number(thisMonth.slice(5, 7)) - 1, 1);
    d.setMonth(d.getMonth() - 1);
    lastMonth = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  const showThis = thisMonth && periodSet.has(thisMonth);
  const showLast = lastMonth && periodSet.has(lastMonth);
  const quick = (showThis || showLast) ? '<div class="period-quick">' +
    (showThis ? '<button type="button" class="pop-item period-quick-btn' + (thisMonth === S.period ? ' selected' : '') + '" data-act="period-pick" data-period="' + esc(thisMonth) + '" role="menuitemradio" aria-checked="' + (thisMonth === S.period ? 'true' : 'false') + '"><span class="grow">本月<span class="pop-sub">' + esc(periodLabel(thisMonth)) + '</span></span>' + (thisMonth === S.period ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>' : '') +
    (showLast ? '<button type="button" class="pop-item period-quick-btn' + (lastMonth === S.period ? ' selected' : '') + '" data-act="period-pick" data-period="' + esc(lastMonth) + '" role="menuitemradio" aria-checked="' + (lastMonth === S.period ? 'true' : 'false') + '"><span class="grow">上月<span class="pop-sub">' + esc(periodLabel(lastMonth)) + '</span></span>' + (lastMonth === S.period ? '<span class="check">' + ICONS.check + '</span>' : '') + '</button>' : '') +
  '</div><div class="period-quick-divider"></div>' : '';
  return '<div class="pop-title">账套期间</div>' + quick + list.map(function(p){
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
    '<div class="chat-empty-foot"><span>也可以把本月资料传到资料收集</span><span>·</span><a href="#/inbox">去资料收集 →</a></div>' +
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
  if (!Dsh.connected) {
    root.innerHTML = '<div class="card" style="max-width:560px;margin:28px auto;padding:24px;">' +
      '<h2 style="margin:0 0 8px;">AI 对话需要连接 DSH 操作员</h2>' +
      '<p class="muted small">收票、自动生成草稿、批量入账、流水对账、报表、报税与月结均已<b>离线可用</b>，不受影响。如需开启 AI 对话问答，请连接本机 DSH 服务：</p>' +
      '<div class="form-row mt12" style="display:flex;gap:8px;"><input id="chat-dsh-url" class="form-input" style="flex:1" placeholder="http://127.0.0.1:41790/?token=…"><button class="btn primary" data-act="dsh-inline-connect">连接</button></div>' +
      '<div class="row mt8" style="gap:8px;"><button class="btn sm" data-act="dsh-gate-retry">重试自动连接</button><a class="btn sm" href="#/today">返回今天</a></div>' +
      '<div id="chat-dsh-err" class="tiny mt8" style="color:var(--red,#b42318);"></div>' +
    '</div>';
    return;
  }
  S.chatConvId = convId || null;
  await DshChat.view(root, convId);
}

/* 解除全站连接门：离线时核心账务功能全部可用，仅对话页和主动点击顶栏徽章时引导连接 DSH */
function applyDshGate(){
  const g = $('#dsh-gate');
  if (g) g.classList.add('hidden');
}
function openDshConnectModal(){
  const g = $('#dsh-gate');
  if (!g) return;
  g.classList.remove('hidden');
  const card = g.querySelector('.gate-card');
  if (card && !card.querySelector('[data-act="dsh-gate-dismiss"]')) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'btn sm ghost';
    dismiss.setAttribute('data-act', 'dsh-gate-dismiss');
    dismiss.textContent = '暂不连接，继续离线记账';
    dismiss.style.marginTop = '8px';
    card.appendChild(dismiss);
  }
  const i = $('#dsh-gate-url');
  if (i && document.activeElement !== i) setTimeout(function(){ try { i.focus(); } catch(e) {} }, 50);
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
  const backupCard = '<div class="card"><h3 class="h3">备份 / 恢复 / 导出</h3><div class="row"><button class="btn primary" data-act="backup-create">立即备份</button><a class="btn" href="/api/export?format=json" target="_blank">导出 JSON</a><a class="btn" href="/api/export?format=beancount" target="_blank">导出 Beancount</a><a class="btn" href="/api/export?format=csv" target="_blank">导出 CSV(zip)</a></div><div class="mt12">' + bkList + '</div><div class="tiny mt8">备份 = 一致性 DB 快照 + manifest（sha256/计数/审计链）+ data/*.json；恢复前自动再做一份 pre-restore 备份。</div></div>';
  const cats = [['asset','资产类'],['liability','负债类'],['equity','所有者权益类'],['cost','成本类'],['profit_loss','损益类']];
  const acctGroups = cats.map(([k,label]) => { const list = (S.boot.accounts || []).filter(a => a.category === k); return '<details class="fold mt8"><summary>' + label + ' · ' + list.length + ' 个</summary><div class="table-wrap mt8"><table class="table"><thead><tr><th>代码</th><th>名称</th><th>方向</th><th>启用</th></tr></thead><tbody>' + list.map(a => '<tr><td class="mono">' + esc(a.code) + '</td><td>' + esc(a.name) + '</td><td>' + (a.normal_balance === 'debit' ? '借' : '贷') + '</td><td>' + (a.is_active ? '✓' : '—') + '</td></tr>').join('') + '</tbody></table></div></details>'; }).join('');
  const evHtml = (ev.events || []).map(e => '<div class="kv"><span class="tiny">' + esc(e.at) + ' · ' + esc(e.actor) + ' · ' + esc(e.action) + ' · ' + esc(e.entity) + ' ' + esc(e.entity_id) + '</span><span class="mono tiny">' + esc((e.hash || '').slice(0,10)) + '</span></div>').join('');
  const evalCard = '<div class="card"><h3 class="h3">评测</h3><div class="tiny">检查账房回答与分类是否准确；模型评测最长约 1 分钟。</div><div class="row mt12"><button class="btn" data-act="eval-run">运行 100 条 AI 评测（离线规则）</button><button class="btn" data-act="eval-llm-run">用模型跑 21 条分类评测</button><span id="eval-result" class="tiny"></span><span id="eval-llm-result" class="tiny"></span></div></div>';
  const policies = pol.policies || [];
  const policyCard = '<details class="fold card settings-policy mt12"><summary>政策库（' + policies.length + ' 条 · 财税法规原文与适用口径）</summary><div class="settings-policy-body mt12">' +
    policies.map(p => '<div class="policy-item"><div class="p-title">' + esc(p.doc_no) + '</div><div class="p-body">' + esc(p.title) + '<br>' + esc(p.summary) + '<br><span class="tiny">生效 ' + esc(p.effective_from) + ' → ' + esc(p.effective_to || '长期') + ' · 最后核对 ' + esc(p.last_checked_at) + ' · <a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a></span></div></div>').join('') +
  '</div></details>';
  const advanced = '<details class="fold card settings-advanced mt16"><summary>高级设置（连接 / 评测 / 科目表 / 审计日志）</summary><div class="settings-advanced-body mt12">' +
      DshChat.settingsCard() +
      '<div class="card"><h3 class="h3">科目表（66 个标准科目 + 二级明细）</h3>' + acctGroups + '</div>' +
      evalCard +
      '<div class="card"><h3 class="h3">审计日志 <span class="badge ' + (ev.chain_ok ? 'jade' : 'red') + '">' + (ev.chain_ok ? '哈希链完整' : '哈希链断裂') + '</span></h3>' + evHtml + '</div>' +
    '</div></details>';
  root.innerHTML = '<h1 class="h1">设置</h1>' +
    '<div class="tiny settings-basic-hint">基础设置 · 记账模式、备份 / 恢复 / 导出、公司档案</div>' +
    '<div class="grid-2"><div>' +
    ((window.Takeover && window.Takeover.settingsCardHtml) ? window.Takeover.settingsCardHtml(c) : '') +
    backupCard +
    aiCard +
  '</div><div>' +
    '<div class="card"><h3 class="h3">公司档案</h3>' +
      '<div class="kv"><span>名称</span><span class="v">' + esc(c.name) + '</span></div>' +
      '<div class="kv"><span>统一社会信用代码</span><span class="v mono">' + esc(c.tax_no) + '</span></div>' +
      '<div class="kv"><span>纳税人身份</span><span class="v">增值税小规模纳税人</span></div>' +
      '<div class="kv"><span>会计准则</span><span class="v">小企业会计准则</span></div>' +
      '<div class="kv"><span>地区 / 主管税务机关</span><span class="v">' + esc(c.region) + ' · ' + esc(c.district || '') + ' · ' + esc(c.authority || '') + '</span></div>' +
      '<div class="kv"><span>社保单位编号</span><span class="v">' + esc(c.social_unit || '—') + '</span></div>' +
      '<div class="kv"><span>从业人数 / 会计年度</span><span class="v">' + (c.employee_count || 1) + ' 人 · ' + c.fiscal_year + '</span></div>' +
    '</div>' +
  '</div></div>' + advanced + policyCard;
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
function openConfirmAllReadyModal(idsStr, totalCents){
  const ids = String(idsStr || '').split(',').filter(Boolean);
  if (!ids.length) { toast('没有可批量确认的绿灯提案', 'err'); return; }
  const co = (S.boot && S.boot.company) || { name: '当前公司', tax_no: '', color_tag: '#256b51' };
  const total = Number(totalCents || 0);
  S.batchConfirmIds = ids;
  openModal('<h3>批量确认绿灯提案</h3>' +
    '<p class="muted small">以下 <b>' + ids.length + '</b> 笔提案已通过全部规则校验' + (total > 0 ? '（合计 <b>' + fmt(total) + '</b>）' : '') + '。请最后核对入账公司：</p>' +
    '<div class="card mt12" style="display:flex;align-items:center;gap:10px;"><span class="cmp-dot" style="background:' + esc(co.color_tag || '#256b51') + ';width:12px;height:12px;"></span><div><b>' + esc(co.name || '') + '</b>' + (co.tax_no ? '<div class="muted tiny">' + esc(co.tax_no) + '</div>' : '') + '</div></div>' +
    '<div class="form-row mt12"><button type="button" class="btn primary" data-act="proposals-confirm-all-go">确认入账 ' + ids.length + ' 笔</button><button type="button" class="btn" data-act="close-modal">取消</button></div>');
}
async function submitConfirmAllReady(){
  const ids = S.batchConfirmIds || [];
  if (!ids.length) { closeModal(); return; }
  try {
    const r = await api('/api/proposals/confirm-batch', { method:'POST', body:{ ids: ids } });
    S.batchConfirmIds = null;
    closeModal();
    const okCount = (r.posted && r.posted.length) || (r.count) || ids.length;
    toast('已批量入账 ' + okCount + ' 笔凭证');
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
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
function findObligationById(id){
  const pools = [];
  if (S.tax && Array.isArray(S.tax.obligations)) pools.push(S.tax.obligations);
  if (S.tax && Array.isArray(S.tax.overdue)) pools.push(S.tax.overdue);
  if (S.dashboard) {
    if (Array.isArray(S.dashboard.overdue)) pools.push(S.dashboard.overdue);
    if (S.dashboard.next_obligation) pools.push([S.dashboard.next_obligation]);
  }
  for (const list of pools) { const hit = (list || []).find(o => o && o.id === id); if (hit) return hit; }
  return null;
}
function openObligationDoneModal(id){
  const o = findObligationById(id);
  const title = o ? o.title : '这件事';
  openModal('<h3>标记完成</h3><p class="muted small">「' + esc(title) + '」标记为完成前，请填写回执编号或办理说明（必填）。还没拿到回执，可以写「未见回执，待核验」。</p>' +
    '<div class="form-row"><input id="ob-note" class="form-input" maxlength="200" placeholder="回执编号 / 办理说明（必填）"></div>' +
    '<div class="tiny mt8">留空不能提交。备注会记入这条义务，之后可点「重新打开」撤销。</div>' +
    '<div class="form-row"><button class="btn primary" data-act="obligation-confirm" data-id="' + esc(id) + '">确认完成</button><button class="btn" data-act="close-modal">取消</button></div>');
  const el = $('#ob-note');
  if (el) { el.focus(); el.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); confirmObligationDone(id); } }); }
}
async function confirmObligationDone(id){
  const el = $('#ob-note');
  const note = ((el && el.value) || '').trim();
  if (!note) { toast('请填写回执编号或办理说明（必填）', 'err'); if (el) el.focus(); return; }
  await setObligation(id, 'done', note);
}
async function setObligation(id, status, note){
  try {
    await api('/api/obligations/' + id, { method:'POST', body:{ status: status, note: note == null ? '' : note } });
    const pendingVerify = status === 'done' && /未见回执|待核验/.test(note || '');
    toast(status === 'done' ? (pendingVerify ? '已标记完成 · 待核验' : '已标记完成') : '已重新打开');
    closeModal();
    await renderRoute();
  } catch(e) { toast(e.message, 'err'); }
}
async function openCloseModal(){
  let c = S.closeChecklist;
  if (!c || c.period !== S.period) {
    try { c = await api('/api/close/checklist?period=' + S.period); S.closeChecklist = c; } catch(e) { c = null; }
  }
  const s = (c && c.summary) || {};
  const monthTxt = periodLabel(S.period);
  let vc = null;
  if (typeof s.voucher_count === 'number') vc = s.voucher_count;
  else if (S.dashboard && typeof S.dashboard.voucher_count === 'number') vc = S.dashboard.voucher_count;
  const bankTxt = s.bank_imported === true
    ? ('已导入 ' + (s.bank_transaction_count || 0) + ' 笔流水' + ((s.bank_unmatched_count || 0) > 0 ? '，未匹配 ' + s.bank_unmatched_count + ' 笔' : '，全部匹配'))
    : (s.bank_imported === false ? '未导入（不影响结账）' : '—');
  const rows = [
    ['将锁定', monthTxt],
    ['已过账凭证', vc == null ? '—' : vc + ' 张'],
    ['银行流水', bankTxt]
  ];
  if (s.pending_count) rows.push(['待确认提案', s.pending_count + ' 个']);
  if (s.invoices_pending_count) rows.push(['未入账发票', s.invoices_pending_count + ' 张']);
  openModal('<h3>确认结账 ' + monthTxt + '？</h3><p class="muted small">结账后该期间锁定，不能再过账、冲销或修改；如确需调整，必须填写原因重开期间并留痕。</p>' +
    '<div class="card mt12"><div class="tiny">结账前请确认</div>' + rows.map(r => '<div class="kv"><span>' + esc(r[0]) + '</span><span class="v">' + esc(r[1]) + '</span></div>').join('') + '</div>' +
    '<div class="form-row"><button class="btn primary" data-act="close-confirm">确认结账</button><button class="btn" data-act="close-modal">取消</button></div>');
}
function openZeroCloseModal(){
  const monthTxt = periodLabel(S.period);
  openModal('<h3>零业务结账 ' + monthTxt + '？</h3><p class="muted small">' + monthTxt + ' 当前没有已过账凭证。如果你确认本月确实没有任何经营收支业务，可以零业务结账并锁定期间（会记录审计日志；如后续补记需先重开期间）。</p><div class="form-row"><button class="btn primary" data-act="close-zero-confirm">确认零业务结账</button><button class="btn" data-act="close-modal">取消</button></div>');
}
async function doClose(zeroActivity){
  try {
    const body = zeroActivity ? { period: S.period, confirm_zero_activity: true } : { period: S.period };
    await api('/api/close', { method:'POST', body: body });
    toast(periodLabel(S.period) + (zeroActivity ? ' 已零业务结账' : ' 已结账'));
    closeModal(); await renderRoute();
  } catch(e) {
    if (e && e.code === 'close_blocked') {
      const msg = e.message || '还有未完成项，不能结账';
      toast(msg, 'err');
      openModal('<h3>还不能结账</h3><div class="close-blockers mt12"><div class="blocker-title">' + esc(msg) + '</div><div class="tiny">请先处理月结清单里的未完成项（点「去处理 →」），再回来结账。</div></div><div class="form-row"><button class="btn primary" data-act="close-modal">知道了</button></div>');
    } else { toast(e.message, 'err'); }
  }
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
    else if (act === 'obligation') { if (el.dataset.status === 'done') openObligationDoneModal(el.dataset.id); else await setObligation(el.dataset.id, el.dataset.status); }
    else if (act === 'obligation-confirm') { await confirmObligationDone(el.dataset.id); }
    else if (act === 'why-topic') { if (window.Assistant && typeof window.Assistant.why === 'function') window.Assistant.why(el.dataset.topic, { period: S.period }); }
    else if (act === 'onboarding-close') { try { localStorage.setItem('ai-ledger-onboarding-v1', '1'); } catch(err) {} const card = document.getElementById('onboarding-card'); if (card) card.remove(); }
    else if (act === 'mobile-nav') { popOpen(el, mobileNavHtml(), 'mobile-nav-pop'); }
    else if (act === 'tax-recalc') { doTaxRecalc(); }
    else if (act === 'close-period') { await openCloseModal(); }
    else if (act === 'close-confirm') { await doClose(false); }
    else if (act === 'close-zero-period') { openZeroCloseModal(); }
    else if (act === 'close-zero-confirm') { await doClose(true); }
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
    else if (act === 'inbox-tab') {
      S.inboxTab = el.dataset.tab;
      if (S.inboxTab) history.replaceState(null, '', '#/inbox/' + S.inboxTab);
      await renderRoute();
    }
    else if (act === 'bank-drop-import-confirm') { await submitBankDropImport(); }
    else if (act === 'sheet-pick-bank') {
      const p = S.sheetPickPending; S.sheetPickPending = null;
      if (p) await openBankImportModal(p.file, p.b64);
    }
    else if (act === 'sheet-pick-payroll') {
      const p = S.sheetPickPending; S.sheetPickPending = null;
      if (p) openPayrollPreviewForFile(p.name, p.b64);
    }
    else if (act === 'proposals-confirm-all') { openConfirmAllReadyModal(el.dataset.ids, el.dataset.total); }
    else if (act === 'proposals-confirm-all-go') { await submitConfirmAllReady(); }
    else if (act === 'dsh-open-connect') { openDshConnectModal(); }
    else if (act === 'dsh-gate-dismiss') { const g = $('#dsh-gate'); if (g) g.classList.add('hidden'); }
    else if (act === 'dsh-inline-connect') {
      const inp = $('#chat-dsh-url'), errEl = $('#chat-dsh-err');
      const url = inp && inp.value.trim();
      if (!url) { if (errEl) errEl.textContent = '请粘贴 DSH 入口地址'; return; }
      try {
        await Dsh.connect(url);
        applyBootAiChip(); applyDshGate();
        toast('已接入 DSH 操作员');
        await renderRoute();
      } catch(e) { if (errEl) errEl.textContent = e.message; }
    }
    else if (act === 'payroll-carry-forward') { await payrollCarryForward(); }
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
    else if (act.startsWith('tk-') && window.Takeover && await window.Takeover.handleAction(act, el)) { /* handled */ }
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
    '<div class="section-row"><h2>余额调节</h2><div class="row"><input id="bank-stmt-balance" class="form-input" style="width:170px" type="number" step="0.01" placeholder="对账单余额（元）" value="' + (rec ? (rec.statement_balance_cents / 100).toFixed(2) : (typeof S.lastBankBalanceCents === 'number' ? (S.lastBankBalanceCents / 100).toFixed(2) : (txns.length && txns[txns.length - 1].balance_cents != null ? (txns[txns.length - 1].balance_cents / 100).toFixed(2) : ''))) + '"><button class="btn" data-act="bank-reconcile">生成余额调节表</button></div></div>' + recHtml;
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
    '<div class="card"><div class="row between"><div><h3 class="h3">导入工资表</h3><div class="tiny">CSV / JSON：姓名, 应发工资, 社保缴费工资, 专项附加扣除, 深户（金额单位元）。选好文件先预览，确认后才导入。</div></div><div class="row payroll-upload-actions"><button type="button" class="btn" onclick="window.payrollDownloadTemplate(false)">下载模板</button><button type="button" class="btn" onclick="window.payrollDownloadTemplate(true)">下载示例</button><label class="btn primary" style="display:inline-block;cursor:pointer">选择工资表文件<input id="payroll-file" type="file" accept=".csv,.json" style="display:none"></label></div></div></div>' +
    '<div class="section-row"><h2>' + esc(S.period) + ' 工资运行</h2><span class="tiny">每个员工 3 张凭证：计提工资 / 发放工资 / 单位社保 · 可整组确认</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>员工</th><th class="right">应发</th><th class="right">个人社保</th><th class="right">单位社保</th><th class="right">个税</th><th class="right">实发</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="section-row"><h2>员工</h2><span class="tiny">' + emps.length + ' 人</span></div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>姓名</th><th>岗位</th><th class="right">应发工资</th><th class="right">社保缴费工资</th><th class="right">专项附加扣除</th><th>户籍</th></tr></thead><tbody>' + empRows + '</tbody></table></div>';
  const f = $('#payroll-file');
  if (f) f.addEventListener('change', async () => {
    const file = f.files && f.files[0]; if (!file) return;
    try {
      const b64 = await readFileBase64(file);
      const parsed = payrollParsePreview(file.name, b64);
      S.payrollPending = { name: file.name, b64: b64, period: S.period, parsed: parsed };
      openModal(payrollPreviewModalHtml(parsed, file.name, S.period), true);
    } catch(e) { toast(e.message, 'err'); }
    f.value = '';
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
function packetFieldsHtml(fields, packet){
  const f = fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {};
  const out = [];
  const add = (label, val) => {
    if (val === undefined || val === null || val === '') return;
    out.push('<div class="kv"><span>' + esc(label) + '</span><span class="v" style="font-weight:500;text-align:right;max-width:70%">' + esc(String(val)) + '</span></div>');
  };
  Object.keys(f).forEach(function(k){
    if (k === 'notes' || k === 'policy_ids') return;
    const v = f[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const base = packetFieldLabel(k);
      Object.keys(v).forEach(function(sk){
        add(base.replace(/明细$/, '') + ' · ' + packetFieldLabel(sk), packetFieldValueText(sk, v[sk]));
      });
      return;
    }
    if (Array.isArray(v)) {
      add(packetFieldLabel(k), v.map(function(x){ return (x && typeof x === 'object') ? JSON.stringify(x) : String(x); }).join('、'));
      return;
    }
    let val = packetFieldValueText(k, v);
    if (k === 'obligation_id') val = packetObligationTitle(v, packet);
    add(packetFieldLabel(k), val);
  });
  return out.join('') || '<div class="tiny">暂无办理要点。</div>';
}
function packetModalHtml(p){
  p = p || {};
  const filing = packetIsFiling(p);
  const baseTitle = packetBaseTitle(p) || '办理事项';
  const suffix = filing ? '申报包' : '办理清单';
  const st = ({ ready: filing ? '待提交' : '待办理', submitted:'已提交待回执', archived:'已归档' })[p.status] || p.status || '';
  const checks = (p.checklist || []).map(c => '<div class="tiny">☐ ' + esc(typeof c === 'string' ? c : (c.item || JSON.stringify(c))) + '</div>').join('');
  const steps = packetStepsHuman(p).map((s, i) => '<li><span class="packet-step-n">' + '①②③④⑤'[i] + '</span><span>' + esc(s) + '</span></li>').join('');
  const btns = (p.status === 'ready' ? '<button class="btn primary" data-act="packet-submit" data-id="' + esc(p.id) + '">' + (filing ? '我已申报 · 标记已提交' : '我已办理 · 标记已提交') + '</button>' : '') +
    (p.status !== 'archived' ? '<button class="btn" data-act="packet-receipt-form" data-id="' + esc(p.id) + '">归档回执</button>' : '<span class="badge jade">回执已归档 · 义务已完成</span>') +
    '<button class="btn ghost" data-act="close-modal">关闭</button>';
  const periodTxt = packetPeriodText(p.period || (p.fields && (p.fields.quarter || p.fields.month)) || '');
  const due = packetDueAt(p);
  return '<div class="packet-modal">' +
    '<div class="row between packet-head"><div><h3>' + esc(baseTitle + ' · ' + suffix) + ' <span class="badge ' + (p.status === 'archived' ? 'jade' : 'amber') + '">' + esc(st) + '</span></h3>' +
      '<div class="tiny">' + (periodTxt ? '所属期间 ' + esc(periodTxt) + ' · ' : '') + (due ? '截止 ' + esc(due) + ' · ' : '') + '办理渠道 ' + esc(packetChannel(p)) + '</div></div>' +
      '<button class="btn packet-go" type="button" onclick="window.packetGo()">去办理 ↗</button></div>' +
    '<div class="card mt12"><div class="packet-section-title">办理要点</div><div class="tiny" style="margin-bottom:4px">按账上已录入数据整理，金额单位为元；正式办理时请与账目、发票和银行流水核对。</div>' + packetFieldsHtml(p.fields, p) + '</div>' +
    '<div class="small mt12" id="packet-steps"><b>办理步骤</b><ol class="packet-steps">' + steps + '</ol></div>' +
    '<div class="small mt12"><b>核对清单</b>' + (checks || '<div class="tiny">无</div>') + '</div>' +
    (p.notes ? '<div class="tiny mt8">备注：' + esc(p.notes) + '</div>' : '') +
    '<div class="pc-actions">' + btns + '</div></div>';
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
    '<div class="form-row"><input id="rc-name" class="form-input" placeholder="回执名称" value="' + esc((packetBaseTitle(p) || '办理事项') + ' 回执') + '"><input id="rc-no" class="form-input" placeholder="回执编号"></div>' +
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
  try { const r = await api('/api/assets/depreciation', { method:'POST', body:{ period:S.period } }); toast('已生成 ' + (r.created || []).length + ' 个折旧提案，共 ' + fmt(r.total_cents || 0) + '，请到资料收集确认'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
}
async function prepaidRunAmortization(){
  try { const r = await api('/api/prepaid/amortize', { method:'POST', body:{ period:S.period } }); toast('已生成 ' + (r.created || []).length + ' 个摊销提案，共 ' + fmt(r.total_cents || 0) + '，请到资料收集确认'); await renderRoute(); } catch(e) { toast(e.message, 'err'); }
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
/* ───────────────────────── P1 新手体验 helpers（ui-p1 追加） ───────────────────────── */
const PACKET_FIELD_LABELS = {
  code: '事项编码', detail: '事项说明', evidence: '需要准备的材料', obligation_id: '关联义务',
  period: '所属期间', system: '办理渠道', quarter: '所属季度', month: '所属月份', year: '所属年度',
  sales_cents: '销售额合计', general_cents: '普通发票销售额', special_cents: '专用发票销售额',
  unissued_cents: '未开票销售额', threshold_cents: '季度免税额度', over_threshold: '是否超过免税额度',
  exempt_cents: '免征增值税销售额', vat_cents: '增值税额', city_tax_cents: '城市维护建设税',
  surtax_cents: '教育费附加及地方教育附加', total_tax_cents: '税额合计',
  ytd_profit_cents: '本年累计利润总额', taxable_cents: '应纳税所得额', rate_bps: '实际税负率',
  tax_cents: '企业所得税额', small_low_profit: '是否符合小型微利条件',
  employee: '员工', gross_cents: '应发工资', personal_social_cents: '个人社保', iit_cents: '本期个人所得税',
  net_cents: '实发工资', note: '计算口径', declared_wage_cents: '社保缴费工资',
  unit_total_cents: '单位社保合计', personal_total_cents: '个人社保合计',
  unit: '单位社保明细', personal: '个人社保明细', bases: '缴费基数',
  pension: '养老保险', local_subsidy: '地方补充养老保险', medical: '医疗保险', maternity: '生育保险',
  unemployment: '失业保险', injury: '工伤保险', total: '合计', deep_hukou: '是否深户'
};
function packetFieldLabel(k){ return PACKET_FIELD_LABELS[k] || '其他信息'; }
function packetFieldValueText(k, v){
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'number') {
    if (k === 'rate_bps') { const pct = v / 100; return (Number.isInteger(pct) ? String(pct) : pct.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')) + '%'; }
    if (/_cents$/.test(k)) return fmt(v);
  }
  if (k === 'period' || k === 'quarter' || k === 'month') return packetPeriodText(v);
  return String(v);
}
function packetPeriodText(v){
  const s = String(v || '');
  let m = s.match(/^(\d{4})-(\d{2})$/); if (m) return m[1] + ' 年 ' + Number(m[2]) + ' 月';
  m = s.match(/^(\d{4})Q([1-4])$/i); if (m) return m[1] + ' 年第 ' + m[2] + ' 季度';
  m = s.match(/^(\d{4})$/); if (m) return m[1] + ' 年';
  return s || '—';
}
function packetKindOf(p){
  const raw = (p && (p.kind || (p.fields && p.fields.code) || p.code)) || '';
  return String(raw).split(':')[0].toLowerCase();
}
function packetBaseTitle(p){
  return String((p && p.title) || '').replace(/\s*·\s*(申报包|申报清单|办理清单)\s*$/, '').trim();
}
function packetIsFiling(p){
  const k = packetKindOf(p);
  const filing = ['vat','cit','iit','social','fs','stamp','cit-annual','iit-annual','social-declare','stamp-book'];
  if (filing.indexOf(k) >= 0) return true;
  if (['shareholder-loan','special-deduction','books','bookkeeping'].indexOf(k) >= 0) return false;
  return /(申报|预缴|汇算|报送|缴纳|缴费)/.test(packetBaseTitle(p));
}
function packetObligation(p){
  const id = (p && (p.obligation_id || (p.fields && p.fields.obligation_id))) || '';
  if (!id) return null;
  const lists = [];
  if (S.tax && Array.isArray(S.tax.obligations)) lists.push.apply(lists, S.tax.obligations);
  if (S.dashboard && S.dashboard.next_obligation) lists.push(S.dashboard.next_obligation);
  if (Array.isArray(S.obligations)) lists.push.apply(lists, S.obligations);
  for (let i = 0; i < lists.length; i++) if (lists[i] && lists[i].id === id) return lists[i];
  return null;
}
function packetObligationTitle(id, packet){
  const o = packetObligation(packet || { obligation_id: id });
  return (o && o.title) || String(id || '—');
}
function packetDueAt(p){
  const o = packetObligation(p);
  return (o && o.due_at) || p.due_at || '';
}
function packetChannel(p){
  const k = packetKindOf(p);
  const map = { vat: '电子税务局（深圳）', cit: '电子税务局（深圳）', fs: '电子税务局（深圳）', social: '电子税务局（社保费）', iit: '自然人电子税务局（扣缴端）', stamp: '电子税务局（深圳）' };
  if (map[k]) return map[k];
  if (k === 'special-deduction') return '个人所得税 APP';
  if (p.fields && p.fields.system) return String(p.fields.system);
  return p.flow_system ? String(p.flow_system) : '本地';
}
function packetGoTarget(p){
  const k = packetKindOf(p);
  const sz = 'https://etax.shenzhen.chinatax.gov.cn/';
  const nat = 'https://etax.chinatax.gov.cn/';
  const map = { vat: sz, cit: sz, fs: sz, social: sz, stamp: sz, 'stamp-book': sz, 'social-declare': sz, iit: nat, 'iit-annual': nat, 'special-deduction': nat, 'cit-annual': sz };
  return map[k] || '';
}
window.packetGo = async function(){
  const p = S.currentPacket || {};
  if (p.flow_system) {
    try {
      const f = await api('/api/flows/' + encodeURIComponent(p.flow_system));
      const url = f && (f.url || (f.flow && f.flow.url));
      if (url) { window.open(url, '_blank', 'noopener'); return; }
    } catch(e) {}
  }
  const target = packetGoTarget(p);
  if (target) { window.open(target, '_blank', 'noopener'); return; }
  const box = document.getElementById('packet-steps');
  if (box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  toast('这项在' + packetChannel(p) + '办理，请按下面步骤准备和办理。');
};
function packetStepsHuman(p){
  const f = p.fields || {};
  const k = packetKindOf(p);
  const ch = packetChannel(p);
  const per = packetPeriodText(p.period || f.quarter || f.month || '');
  const archive = '下载申报表或缴款凭证，点「归档回执」上传，填写回执编号、金额和日期。';
  if (k === 'vat') {
    return [
      '准备：核对本季度销售额' + (typeof f.sales_cents === 'number' ? ' ' + fmt(f.sales_cents) : '') + '（普票' + (typeof f.general_cents === 'number' ? ' ' + fmt(f.general_cents) : '') + '、专票' + (typeof f.special_cents === 'number' ? ' ' + fmt(f.special_cents) : '') + '、未开票' + (typeof f.unissued_cents === 'number' ? ' ' + fmt(f.unissued_cents) : '') + '），和账上收入、发票对一遍。',
      '去办：打开' + ch + ' → 我要办税 → 税费申报及缴纳 → 增值税及附加税费申报（小规模纳税人），属期选 ' + (per || '本季度') + '，核对后提交申报并缴款。',
      '回来归档：' + archive
    ];
  }
  if (k === 'cit') {
    return [
      '准备：核对本年累计利润总额' + (typeof f.ytd_profit_cents === 'number' ? ' ' + fmt(f.ytd_profit_cents) : '') + '、应纳税所得额' + (typeof f.taxable_cents === 'number' ? ' ' + fmt(f.taxable_cents) : '') + '，确认与利润表一致。',
      '去办：打开' + ch + ' → 企业所得税月（季）度预缴纳税申报（A 类），属期选 ' + (per || '本季度') + (typeof f.tax_cents === 'number' ? '，核对应缴 ' + fmt(f.tax_cents) + ' 后提交申报。' : '，核对后提交申报。'),
      '回来归档：' + archive
    ];
  }
  if (k === 'iit') {
    const month = packetPeriodText(f.month || p.period || '');
    return [
      '准备：核对' + (month || '本月') + '工资' + (f.employee ? '（' + f.employee + '）' : '') + '：应发' + (typeof f.gross_cents === 'number' ? ' ' + fmt(f.gross_cents) : '') + '、个人社保' + (typeof f.personal_social_cents === 'number' ? ' ' + fmt(f.personal_social_cents) : '') + '、本期个税' + (typeof f.iit_cents === 'number' ? ' ' + fmt(f.iit_cents) : '') + '。',
      '去办：打开' + ch + ' → 综合所得申报 → 正常工资薪金所得，核对人员信息后提交申报。',
      '回来归档：' + archive
    ];
  }
  if (k === 'social') {
    const month = packetPeriodText(f.month || p.period || '');
    return [
      '准备：核对' + (month || '本月') + '社保缴费工资' + (typeof f.declared_wage_cents === 'number' ? ' ' + fmt(f.declared_wage_cents) : '') + '，单位合计' + (typeof f.unit_total_cents === 'number' ? ' ' + fmt(f.unit_total_cents) : '') + '、个人合计' + (typeof f.personal_total_cents === 'number' ? ' ' + fmt(f.personal_total_cents) : '') + '。',
      '去办：打开' + ch + ' → 社保费管理 → 社保费申报，核对后提交并缴款。',
      '回来归档：下载缴费凭证，点「归档回执」上传，填写回执编号、金额和日期。'
    ];
  }
  if (k === 'fs') {
    return [
      '准备：核对资产负债表和利润表（' + (per || '本季度') + '），确认报表已生成、数据一致。',
      '去办：打开' + ch + ' → 财务报表报送，选择 ' + (per || '本季度') + '，按小企业会计准则报送资产负债表、利润表。',
      '回来归档：下载报表回执，点「归档回执」上传并填写回执编号、日期。'
    ];
  }
  if (k === 'special-deduction') {
    return [
      '准备：核对员工信息和下一年度专项附加扣除信息（子女教育、住房租金等）。',
      '去办：打开个人所得税 APP → 专项附加扣除填报 → 确认下一年度专项附加扣除，可选择「带入上年度信息」后确认。',
      '回来归档：确认完成后截图或记下确认编号，点「归档回执」上传（或填写备注）。'
    ];
  }
  if (k === 'shareholder-loan') {
    return [
      '准备：查看「其他应收款—股东」年末余额，整理借款用途和已归还记录' + (f.evidence ? '（需要准备：' + f.evidence + '）' : '') + '。',
      '去办：和股东确认能否在年末前归还；未用于经营的部分，按「事项说明」评估视同分红风险（办理渠道：' + ch + '）。',
      '回来归档：清理完成后点「归档回执」，上传还款凭证或清理记录。'
    ];
  }
  if (k === 'books') {
    return [
      '准备：把本月收入、费用、银行流水和票据整理好，缺的凭证先补齐。',
      '去办：在账房「资料收集」确认待入账提案，记完本月账并做月结。',
      '回来归档：完成记账后点「归档回执」，上传或备注归档记录。'
    ];
  }
  if (packetIsFiling(p)) {
    return [
      '准备：核对「办理要点」里的金额和期间' + (f.detail ? '，并确认' + f.detail : '') + '。',
      '去办：打开' + ch + '，按事项说明办理。',
      '回来归档：下载回执或申报表，点「归档回执」上传并填写回执编号、日期。'
    ];
  }
  return [
    '准备：' + (f.evidence ? '备齐「' + f.evidence + '」' : '按事项说明准备材料') + (f.detail ? '；' + f.detail : '') + '。',
    '去办：通过' + ch + '办理。',
    '回来归档：办理完成后点「归档回执」，上传回执或填写回执编号。'
  ];
}

/* P1-12 工资模板 / 导入前预览 */
window.payrollDownloadTemplate = function(example){
  const header = '姓名,应发工资,社保缴费工资,专项附加扣除,深户';
  const rows = example ? ['张三,5000,5000,0,是', '李四,8000,8000,1000,否'] : ['张三,5000,5000,0,是'];
  const csv = String.fromCharCode(0xFEFF) + header + '\r\n' + rows.join('\r\n') + '\r\n';
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (example ? '工资表示例-' : '工资表模板-') + (S.period || '') + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
  toast(example ? '示例已下载，可选择它试试导入预览' : '模板已下载，填好后选择文件会先预览');
};
function payrollDecodeText(b64){
  let bytes;
  try {
    const bin = atob(String(b64 || ''));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch(e) { throw new Error('文件读取失败：不是有效的 base64 内容'); }
  let text = new TextDecoder('utf-8').decode(bytes);
  if (text.indexOf(String.fromCharCode(0xFFFD)) >= 0) {
    try { text = new TextDecoder('gbk').decode(bytes); } catch(e) {}
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return text;
}
function p1CsvLine(line){
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (q) {
      if (ch === '"') { if (line.charAt(i + 1) === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
function payrollParseYuan(s){
  const clean = String(s == null ? '' : s).replace(/[,\s¥￥元]/g, '');
  if (clean === '') return null;
  if (!/^[-+]?\d+(\.\d+)?$/.test(clean)) return null;
  const n = Number(clean);
  if (!isFinite(n)) return null;
  return Math.round(n * 100);
}
function payrollParseBool(s){
  const v = String(s == null ? '' : s).trim().toLowerCase();
  if (['是','1','true','yes','y','深户','√'].indexOf(v) >= 0) return true;
  if (['否','0','false','no','n','非深户','×'].indexOf(v) >= 0) return false;
  return null;
}
function payrollParsePreview(name, b64){
  const text = payrollDecodeText(b64);
  const lower = String(name || '').toLowerCase();
  const trimmed = text.trim();
  if (lower.slice(-5) === '.json' || trimmed.charAt(0) === '[' || trimmed.charAt(0) === '{') return payrollPreviewJson(text);
  return payrollPreviewCsv(text);
}
function payrollPreviewCsv(text){
  const lines = String(text || '').split(/\r?\n/);
  const data = [];
  for (let i = 0; i < lines.length; i++) if (lines[i].trim() !== '') data.push({ line: lines[i], no: i + 1 });
  const errors = [];
  if (data.length < 2) return { rows: [], errors: [{ row: 1, reason: '工资表至少需要表头和一行数据' }], total: 0, unit: '行', format: 'CSV' };
  const headers = p1CsvLine(data[0].line).map(function(h){ return h.trim().toLowerCase(); });
  if (headers.length && headers[0].charCodeAt(0) === 0xFEFF) headers[0] = headers[0].slice(1);
  const idx = function(names){ for (let i = 0; i < headers.length; i++) { for (let j = 0; j < names.length; j++) { if (headers[i] === names[j] || headers[i].indexOf(names[j]) >= 0) return i; } } return -1; };
  const iName = idx(['姓名','员工','name']);
  const iGross = idx(['应发工资','应发','工资','gross']);
  const iDeclared = idx(['社保缴费工资','缴费工资','declared']);
  const iSpecial = idx(['专项附加扣除','专项扣除','special']);
  const iDeep = idx(['深户','deep']);
  const iPos = idx(['岗位','职位','position']);
  if (iName < 0) errors.push({ row: data[0].no, reason: '缺少「姓名」列' });
  if (iGross < 0) errors.push({ row: data[0].no, reason: '缺少「应发工资」列' });
  if (errors.length) return { rows: [], errors: errors, total: 0, unit: '行', format: 'CSV' };
  const rows = [];
  for (let r = 1; r < data.length; r++) {
    const cols = p1CsvLine(data[r].line).map(function(x){ return x.trim(); });
    const no = data[r].no;
    const nm = (cols[iName] || '').trim();
    if (!nm) { errors.push({ row: no, reason: '姓名为空' }); continue; }
    const rawGross = (cols[iGross] || '').trim();
    if (!rawGross) { errors.push({ row: no, reason: '应发工资为空' }); continue; }
    const gross = payrollParseYuan(rawGross);
    if (gross === null) { errors.push({ row: no, reason: '应发工资「' + rawGross + '」不是有效金额' }); continue; }
    if (gross < 0) { errors.push({ row: no, reason: '应发工资不能为负' }); continue; }
    let declared = gross;
    if (iDeclared >= 0 && (cols[iDeclared] || '').trim() !== '') {
      const dv = payrollParseYuan(cols[iDeclared]);
      if (dv === null) { errors.push({ row: no, reason: '社保缴费工资「' + cols[iDeclared] + '」不是有效金额' }); continue; }
      if (dv < 0) { errors.push({ row: no, reason: '社保缴费工资不能为负' }); continue; }
      if (dv > 0) declared = dv;
    }
    let special = 0;
    if (iSpecial >= 0 && (cols[iSpecial] || '').trim() !== '') {
      const sv = payrollParseYuan(cols[iSpecial]);
      if (sv === null) { errors.push({ row: no, reason: '专项附加扣除「' + cols[iSpecial] + '」不是有效金额' }); continue; }
      if (sv < 0) { errors.push({ row: no, reason: '专项附加扣除不能为负' }); continue; }
      special = sv;
    }
    let deep = true;
    if (iDeep >= 0 && (cols[iDeep] || '').trim() !== '') {
      const bv = payrollParseBool(cols[iDeep]);
      if (bv === null) { errors.push({ row: no, reason: '深户只能填「是」或「否」（收到「' + cols[iDeep] + '」）' }); continue; }
      deep = bv;
    }
    rows.push({ name: nm, position: iPos >= 0 ? (cols[iPos] || '') : '', gross_cents: gross, declared_wage_cents: declared, special_deduction_cents: special, deep_hukou: deep });
  }
  return { rows: rows, errors: errors, total: rows.length + errors.length, unit: '行', format: 'CSV' };
}
function payrollPreviewJson(text){
  const errors = [];
  let v;
  try { v = JSON.parse(text); } catch(e) { return { rows: [], errors: [{ row: 0, reason: 'JSON 解析失败：' + e.message }], total: 0, unit: '条', format: 'JSON' }; }
  let arr = null;
  if (Array.isArray(v)) arr = v;
  else if (v && Array.isArray(v.rows)) arr = v.rows;
  else if (v && Array.isArray(v.employees)) arr = v.employees;
  if (!arr) return { rows: [], errors: [{ row: 0, reason: 'JSON 需要是数组，或包含 rows / employees 数组' }], total: 0, unit: '条', format: 'JSON' };
  if (!arr.length) return { rows: [], errors: [{ row: 0, reason: '工资表没有有效行' }], total: 0, unit: '条', format: 'JSON' };
  const rows = [];
  arr.forEach(function(item, i){
    const no = i + 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push({ row: no, reason: '不是一条有效记录' }); return; }
    const rawName = item.name !== undefined && item.name !== null ? item.name : item['姓名'];
    if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') { errors.push({ row: no, reason: '姓名应为文本' }); return; }
    const nm = String(rawName === undefined || rawName === null ? '' : rawName).trim();
    if (!nm) { errors.push({ row: no, reason: '缺少姓名' }); return; }
    let gross = null;
    if (item.gross_cents !== undefined && item.gross_cents !== null) {
      if (typeof item.gross_cents !== 'number' || !isFinite(item.gross_cents) || Math.round(item.gross_cents) !== item.gross_cents) { errors.push({ row: no, reason: 'gross_cents 应为整数（分）' }); return; }
      gross = item.gross_cents;
    } else if (item.gross !== undefined && item.gross !== null) {
      if (typeof item.gross !== 'number' || !isFinite(item.gross)) { errors.push({ row: no, reason: 'gross 应为数字（元）' }); return; }
      gross = Math.round(item.gross * 100);
    } else if (item['应发工资'] !== undefined && item['应发工资'] !== null) {
      if (typeof item['应发工资'] !== 'string') { errors.push({ row: no, reason: '应发工资 应为文本金额（元）' }); return; }
      const g = payrollParseYuan(item['应发工资']);
      if (g === null) { errors.push({ row: no, reason: '应发工资 应为金额（元）' }); return; }
      gross = g;
    } else { errors.push({ row: no, reason: '缺少应发工资（gross / gross_cents / 应发工资）' }); return; }
    if (gross < 0) { errors.push({ row: no, reason: '应发工资不能为负' }); return; }
    let declared = gross;
    if (item.declared_wage_cents !== undefined && item.declared_wage_cents !== null) {
      if (typeof item.declared_wage_cents !== 'number' || !isFinite(item.declared_wage_cents) || Math.round(item.declared_wage_cents) !== item.declared_wage_cents) { errors.push({ row: no, reason: 'declared_wage_cents 应为整数（分）' }); return; }
      declared = item.declared_wage_cents;
    } else if (item.declared_wage !== undefined && item.declared_wage !== null) {
      if (typeof item.declared_wage !== 'number' || !isFinite(item.declared_wage)) { errors.push({ row: no, reason: 'declared_wage 应为数字（元）' }); return; }
      declared = Math.round(item.declared_wage * 100);
    }
    if (declared < 0) { errors.push({ row: no, reason: '社保缴费工资不能为负' }); return; }
    let special = 0;
    if (item.special_deduction_cents !== undefined && item.special_deduction_cents !== null) {
      if (typeof item.special_deduction_cents !== 'number' || !isFinite(item.special_deduction_cents) || Math.round(item.special_deduction_cents) !== item.special_deduction_cents) { errors.push({ row: no, reason: 'special_deduction_cents 应为整数（分）' }); return; }
      special = item.special_deduction_cents;
    } else if (item.special_deduction !== undefined && item.special_deduction !== null) {
      if (typeof item.special_deduction !== 'number' || !isFinite(item.special_deduction)) { errors.push({ row: no, reason: 'special_deduction 应为数字（元）' }); return; }
      special = Math.round(item.special_deduction * 100);
    }
    if (special < 0) { errors.push({ row: no, reason: '专项附加扣除不能为负' }); return; }
    let deep = true;
    const deepRaw = item.deep_hukou !== undefined ? item.deep_hukou : item['深户'];
    if (deepRaw !== undefined && deepRaw !== null) {
      if (typeof deepRaw !== 'boolean') { errors.push({ row: no, reason: 'deep_hukou / 深户 应为 true 或 false' }); return; }
      deep = deepRaw;
    }
    rows.push({ name: nm, position: item.position ? String(item.position) : '', gross_cents: gross, declared_wage_cents: declared, special_deduction_cents: special, deep_hukou: deep });
  });
  return { rows: rows, errors: errors, total: rows.length + errors.length, unit: '条', format: 'JSON' };
}
function payrollPreviewModalHtml(parsed, filename, period){
  const rows = parsed.rows || [], errors = parsed.errors || [];
  const canImport = rows.length > 0 && errors.length === 0;
  const shown = rows.slice(0, 5);
  const body = shown.map(function(r){
    return '<tr><td>' + esc(r.name) + '</td><td class="right num">' + fmt(r.gross_cents) + '</td><td class="right num">' + fmt(r.declared_wage_cents) + '</td><td class="right num">' + fmt(r.special_deduction_cents) + '</td><td>' + (r.deep_hukou ? '深户' : '非深户') + '</td></tr>';
  }).join('');
  const errHtml = errors.length ? '<div class="card p1-preview-errors mt12"><b>发现 ' + errors.length + ' 处问题，请修正文件后再导入：</b><ul class="p1-error-list">' + errors.slice(0, 20).map(function(e){ return '<li>' + (e.row > 0 ? '第 ' + e.row + ' ' + parsed.unit + '：' : '') + esc(e.reason) + '</li>'; }).join('') + (errors.length > 20 ? '<li>……还有 ' + (errors.length - 20) + ' 处</li>' : '') + '</ul></div>' : '';
  return '<h3>导入前预览 <span class="badge ' + (canImport ? 'jade' : 'red') + '">' + (canImport ? '检查通过' : '需要修正') + '</span></h3>' +
    '<div class="tiny">' + esc(filename) + ' · 期间 ' + esc(period) + ' · ' + esc(parsed.format) + ' · 有效 ' + rows.length + ' 条' + (errors.length ? ' · 有问题 ' + errors.length + ' 条' : '') + '</div>' +
    '<div class="table-wrap mt12"><table class="table"><thead><tr><th>姓名</th><th class="right">应发工资</th><th class="right">社保缴费工资</th><th class="right">专项附加扣除</th><th>深户</th></tr></thead><tbody>' + (body || '<tr><td colspan="5" class="empty">没有可导入的有效行</td></tr>') + '</tbody></table></div>' +
    (rows.length > shown.length ? '<div class="tiny mt8">仅预览前 ' + shown.length + ' 条，共 ' + rows.length + ' 条有效记录。</div>' : '') +
    errHtml +
    '<div class="tiny mt8">' + (canImport ? '确认后会导入并覆盖本期间同名员工的工资运行；已入账的工资需先冲销才能重新导入。' : '有错误的文件不会提交；请按上面的行号修正后重新选择文件。') + '</div>' +
    '<div class="pc-actions"><button class="btn primary" id="payroll-import-confirm" ' + (canImport ? '' : 'disabled ') + 'onclick="window.payrollImportConfirm()">' + (canImport ? '确认导入 ' + rows.length + ' 条' : '修正后再导入') + '</button><button class="btn" data-act="close-modal">取消</button></div>';
}
window.payrollImportConfirm = async function(){
  const p = S.payrollPending;
  if (!p || !p.parsed) { toast('请先重新选择工资表文件', 'err'); return; }
  if ((p.parsed.errors || []).length || !(p.parsed.rows || []).length) { toast('文件里还有错误，请修正后再导入', 'err'); return; }
  if (S.payrollImporting) return;
  S.payrollImporting = true;
  const btn = document.getElementById('payroll-import-confirm');
  if (btn) { btn.disabled = true; btn.textContent = '正在导入…'; }
  try {
    const r = await api('/api/payroll/import', { method:'POST', body:{ period: p.period, filename: p.name, content_base64: p.b64 } });
    S.payrollPending = null; S.payrollImporting = false;
    S.inboxTab = 'payroll';
    toast('已导入 ' + r.count + ' 条工资运行');
    closeModal();
    await renderRoute();
  } catch(e) {
    S.payrollImporting = false;
    toast(e.message, 'err');
    if (btn) { btn.disabled = false; btn.textContent = '确认导入 ' + p.parsed.rows.length + ' 条'; }
  }
};


/* AI 账房 · 悬浮助手「问账房」— P2a/P2b 前端（原生 JS，无依赖）
 * 定位：随页解释层。所有数字来自确定性 API（/api/dashboard、/api/tax/summary、/api/close/checklist、
 *       /api/statements、/api/obligations、/api/policies 等），不写账、不调用模型。
 * 对外：window.Assistant = { open, close, why, onRoute, scan, currentContext }
 * 依赖：现有全局 helper esc / fmt / api / toast（运行时取，加载顺序无关）；术语词典 window.AILedgerGlossary。
 */
(function () {
  'use strict';

  // 不覆盖 window 上已有的同名对象；重复加载本脚本直接返回。
  if (window.Assistant) return;

  var VIEW_LABELS = { agency: '全局工作台', today: '今天', inbox: '资料收集', ledger: '账本', bank: '资料收集', reports: '报表', tax: '税务', assets: '资产', payroll: '资料收集', close: '月结', chat: '对话', companies: '公司管理', guide: '系统说明', settings: '设置' };
  var ACTION_HREF = { ledger: '#/ledger', proposals: '#/inbox', inbox: '#/inbox', tax: '#/tax', bank: '#/bank' };
  var WHY_TOPICS = { cash: 'cash', profit: 'profit', tax: 'tax', close: 'close', bank: 'bank', receipt: 'receipt' };
  var WHY_LABELS = {
    cash: '账上还有的钱怎么算的？',
    profit: '这个月利润怎么算的？',
    tax: '本季估算应缴怎么算的？',
    close: '现在能结账吗？',
    bank: '银行对账怎么看？',
    receipt: '发票 / 回执怎么入账？'
  };
  var AI_UNAVAILABLE = 'AI 暂不可用，可先看这里的确定性解释与政策原文';
  var TERM_SKIP_SELECTOR = 'a,button,input,textarea,select,script,style,code,pre,.term,.glossary-pop,[data-no-term]';

  /* ───────────────────────── 小工具 ───────────────────────── */
  function E(s) {
    if (typeof window.esc === 'function') { try { return window.esc(s); } catch (e) {} }
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function F(cents) {
    if (typeof window.fmt === 'function') { try { return window.fmt(cents); } catch (e) {} }
    var n = Number(cents || 0), neg = n < 0, a = Math.abs(n);
    var yuan = Math.floor(a / 100), fen = String(a % 100).padStart(2, '0');
    return (neg ? '-' : '') + '¥' + yuan.toLocaleString('en-US') + '.' + fen;
  }
  function FS(cents) {
    if (typeof window.fmtSigned === 'function') { try { return window.fmtSigned(cents); } catch (e) {} }
    var n = Number(cents || 0); return (n > 0 ? '+' : '') + F(n);
  }
  function periodLabel(p) {
    if (!p) return '';
    var parts = String(p).split('-');
    return parts[0] + ' 年 ' + Number(parts[1]) + ' 月';
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function nowText() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function todayStr() {
    var S = getS();
    if (S && S.boot && S.boot.today) return S.boot.today;
    if (state.boot && state.boot.today) return state.boot.today;
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function getS() { try { return (typeof S !== 'undefined') ? S : (window.S || null); } catch (e) { return window.S || null; } }
  function getDsh() { try { return (typeof Dsh !== 'undefined') ? Dsh : (window.Dsh || null); } catch (e) { return window.Dsh || null; } }
  function getDshChat() { try { return (typeof DshChat !== 'undefined') ? DshChat : (window.DshChat || null); } catch (e) { return window.DshChat || null; } }
  function toastMsg(msg, kind) {
    if (typeof window.toast === 'function') { try { window.toast(msg, kind); return; } catch (e) {} }
    if (window.console && console.warn) console.warn('[assistant] ' + msg);
  }
  function safeUrl(u) { u = String(u || ''); return /^https?:\/\//i.test(u) ? u : ''; }
  function enc(p) { return encodeURIComponent(p); }
  function getGlossary() {
    if (window.AILedgerGlossary && typeof window.AILedgerGlossary === 'object') return window.AILedgerGlossary;
    if (window.GLOSSARY && typeof window.GLOSSARY === 'object') return window.GLOSSARY;
    return {};
  }
  function normKey(k) { return String(k == null ? '' : k).replace(/\s+/g, ''); }
  function escapeRe(s) { return String(s).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'); }
  function lookupGlossary(term) {
    var g = getGlossary(); if (!term) return null;
    if (g[term]) return typeof g[term] === 'string' ? { def: g[term] } : g[term];
    var n = normKey(term), keys = Object.keys(g);
    for (var i = 0; i < keys.length; i++) { if (normKey(keys[i]) === n) { var e = g[keys[i]]; return typeof e === 'string' ? { def: e } : e; } }
    return null;
  }
  function jget(path) {
    if (typeof window.api === 'function') { return Promise.resolve(window.api(path)); }
    return fetch(path, { headers: { 'Accept': 'application/json' } }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok) { var err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status)); err.code = data && data.code; throw err; }
        return data;
      });
    });
  }
  function safeJ(path) {
    return Promise.resolve().then(function () { return jget(path); }).then(function (data) { return { ok: true, data: data }; }, function (e) { return { ok: false, error: (e && e.message) ? e.message : String(e) }; });
  }

  /* ───────────────────────── 路由 / 期间 / 上下文 ───────────────────────── */
  function hashView() {
    var h = (location.hash || '#/today').replace(/^#\/?/, '');
    var seg = h.split('/').filter(Boolean);
    if (seg[0] === 'c' && seg[1]) return seg[2] || 'today';
    return seg[0] || 'today';
  }
  function pageView() {
    var hv = hashView(), S = getS();
    if (VIEW_LABELS[hv]) return hv;
    if (S && VIEW_LABELS[S.view]) return S.view;
    return 'today';
  }
  function pagePeriod() {
    var S = getS();
    if (S && /^\d{4}-\d{2}$/.test(String(S.period || ''))) return S.period;
    var m = (location.hash || '').match(/period=(\d{4}-\d{2})/);
    if (m) return m[1];
    try { var ls = localStorage.getItem('ai-ledger-period'); if (/^\d{4}-\d{2}$/.test(ls || '')) return ls; } catch (e) {}
    if (S && S.boot && /^\d{4}-\d{2}$/.test(String(S.boot.period || ''))) return S.boot.period;
    if (state.boot && /^\d{4}-\d{2}$/.test(String(state.boot.period || ''))) return state.boot.period;
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
  }
  function defaultFocus(view) { return { kind: 'page', value: view, label: VIEW_LABELS[view] || view }; }
  function currentContext() {
    var v = state.view || pageView();
    var p = state.period || pagePeriod();
    var focus = state.focus || defaultFocus(v);
    return { view: v, period: p, focus: focus, data_through: state.data_through != null ? state.data_through : null };
  }
  function isDshConnected() {
    try { var D = getDsh(); if (D && typeof D.connected === 'boolean') return D.connected; } catch (e) {}
    return false;
  }
  function checkDshConnected() {
    if (isDshConnected()) return Promise.resolve(true);
    return safeJ('/api/dsh/status').then(function (r) { return !!(r.ok && r.data && r.data.connected); });
  }

  /* ───────────────────────── 状态 ───────────────────────── */
  var state = {
    initialized: false, isOpen: false, loading: true, loadError: '',
    view: 'today', period: null, baseView: 'today', basePeriod: null, overridePeriod: null,
    focus: { kind: 'page', value: 'today', label: '今天' },
    data: {}, data_through: null, questions: [], answer: null,
    boot: null, bootPromise: null, policies: null, policiesPromise: null,
    fullSeq: 0, lightSeq: 0,
    termIndex: null, termCount: -1, termRe: null, termTest: null,
    bubbleOpen: false, termSpan: null, bubbleTerm: null,
    lastFocusEl: null, el: null
  };
  var observer = null, scanTimer = null, syncTimer = null;

  /* ───────────────────────── 数据快照（兼容旧接口：字段缺失时回退并标注） ───────────────────────── */
  function dHasActivity(d) {
    if (!d) return false;
    if (typeof d.has_activity === 'boolean') return d.has_activity;
    if (typeof d.voucher_count === 'number') return d.voucher_count > 0;
    if (Array.isArray(d.recent_vouchers) && d.recent_vouchers.length) return true;
    return Number(d.month_profit_cents || 0) !== 0;
  }
  function dVoucherCount(d) {
    if (!d) return 0;
    if (typeof d.voucher_count === 'number') return d.voucher_count;
    if (Array.isArray(d.recent_vouchers) && !d.has_activity) return d.recent_vouchers.length;
    return null;
  }
  function dDataThrough(d) { return d && d.data_through != null ? d.data_through : null; }
  function latestPostedVoucher(data) {
    var vs = (data.vouchersLatest && data.vouchersLatest.vouchers) || [];
    for (var i = 0; i < vs.length; i++) { if (vs[i] && vs[i].status === 'posted') return vs[i]; }
    return vs[0] || null;
  }
  function invoiceList(data) { return (data.invoices && Array.isArray(data.invoices.invoices)) ? data.invoices.invoices : []; }
  function proposalList(data) { return (data.proposals && Array.isArray(data.proposals.proposals)) ? data.proposals.proposals : []; }
  function cashSnapshot(data) {
    var d = data.dashboard || {}, st = data.statements || {};
    var cb = d.cash_breakdown;
    if (cb && Array.isArray(cb.accounts) && cb.accounts.length) {
      var accounts = cb.accounts.map(function (a) { return { code: String(a.code || ''), name: a.name || '', cents: Number(a.cents || 0) }; });
      var total = typeof cb.total_cents === 'number' ? cb.total_cents : Number(d.cash_cents || 0);
      var sum = accounts.reduce(function (s, a) { return s + a.cents; }, 0);
      return { accounts: accounts, total: total, sum: sum, from: '/api/dashboard → cash_breakdown.accounts', fallback: false, consistent: sum === total };
    }
    var assets = (st.balance_sheet && st.balance_sheet.assets) || [];
    if (assets.length) {
      var pick = function (code) { var s = 0; assets.forEach(function (a) { var c = String(a.code || ''); if (c === code || c.indexOf(code + '.') === 0) s += Number(a.amount_cents || 0); }); return s; };
      var accs = [
        { code: '1001', name: '库存现金', cents: pick('1001') },
        { code: '1002', name: '银行存款', cents: pick('1002') },
        { code: '1012', name: '其他货币资金', cents: pick('1012') }
      ];
      var sum2 = accs.reduce(function (s, a) { return s + a.cents; }, 0);
      var total2 = typeof d.cash_cents === 'number' ? d.cash_cents : sum2;
      return { accounts: accs, total: total2, sum: sum2, from: '由 /api/statements → balance_sheet.assets 的 1001 / 1002 / 1012 科目推导（接口未返回 cash_breakdown）', fallback: true, consistent: sum2 === total2 };
    }
    return { accounts: [], total: Number(d.cash_cents || 0), sum: null, from: '/api/dashboard → cash_cents（无分项）', fallback: true, consistent: null };
  }
  function taxSnapshot(data) {
    var t = data.tax || {}, d = data.dashboard || {};
    var list = null, from = '';
    if (Array.isArray(t.tax_components) && t.tax_components.length) { list = t.tax_components; from = '/api/tax/summary → tax_components'; }
    else if (Array.isArray(d.tax_components) && d.tax_components.length) { list = d.tax_components; from = '/api/dashboard → tax_components'; }
    else if (t.vat) {
      var vat = t.vat || {}, cit = t.cit || {}, st = t.stamp || {};
      var city = Number(vat.city_tax_cents || 0);
      list = [
        { key: 'vat', label: '增值税', cents: Number(vat.vat_cents != null ? vat.vat_cents : (vat.total_tax_cents || 0)), notes: vat.notes || [], policy_ids: vat.policy_ids || [] },
        { key: 'city_tax', label: '城市维护建设税', cents: city, notes: [], policy_ids: vat.policy_ids || [] },
        { key: 'surtax', label: '教育费附加及地方教育附加', cents: Math.max(0, Number(vat.surtax_cents || 0) - city), notes: [], policy_ids: vat.policy_ids || [] },
        { key: 'cit', label: '企业所得税', cents: Number(cit.tax_cents || 0), notes: cit.notes || [], policy_ids: cit.policy_ids || [] },
        { key: 'stamp', label: '印花税', cents: Number(st.total_cents || 0), notes: [], policy_ids: st.policy_ids || [] }
      ];
      from = '由 /api/tax/summary 的 vat / cit / stamp 旧字段推导（接口未返回 tax_components）';
    } else { list = []; from = '接口未返回税额数据'; }
    list = list.map(function (c) {
      return { key: c.key || '', label: c.label || c.key || '', cents: Number(c.cents || 0), notes: Array.isArray(c.notes) ? c.notes : [], policy_ids: Array.isArray(c.policy_ids) ? c.policy_ids : [] };
    });
    var sum = list.reduce(function (s, c) { return s + c.cents; }, 0);
    var due = null;
    if (typeof t.tax_due_cents === 'number') due = t.tax_due_cents;
    else if (typeof d.tax_due_cents === 'number') due = d.tax_due_cents;
    var consistent = null;
    if (due != null) consistent = (sum === due) && (t.tax_due_consistent !== false);
    return { list: list, sum: sum, due: due, consistent: consistent, from: from, quarter: t.quarter || d.tax_quarter || '' };
  }
  function overdueDays(o) {
    if (!o) return 0;
    if (typeof o.overdue_days === 'number' && o.overdue_days > 0) return o.overdue_days;
    var t = todayStr(); if (!t || !o.due_at) return 0;
    var a = Date.parse(t + 'T00:00:00Z'), b = Date.parse(o.due_at + 'T00:00:00Z');
    if (isNaN(a) || isNaN(b)) return 0;
    return Math.max(0, Math.round((a - b) / 86400000));
  }
  function overdueList(data) {
    var d = data.dashboard || {}, t = data.tax || {}, ob = data.obligations || {};
    var list = [];
    if (Array.isArray(d.overdue) && d.overdue.length) list = d.overdue.slice();
    else if (Array.isArray(ob.overdue) && ob.overdue.length) list = ob.overdue.slice();
    else {
      var all = [].concat(Array.isArray(ob.obligations) ? ob.obligations : [], Array.isArray(t.obligations) ? t.obligations : []);
      var seen = {}, today = todayStr();
      all.forEach(function (o) {
        if (!o || seen[o.id]) return; seen[o.id] = 1;
        if (o.status === 'done' || o.status === 'skipped') return;
        var od = typeof o.is_overdue === 'boolean' ? o.is_overdue : !!(today && o.due_at && o.due_at < today);
        if (od) list.push(o);
      });
    }
    return list;
  }
  function closeSnapshot(data) {
    var c = data.close || null;
    if (!c) return null;
    var items = (c.items || []).map(function (it) {
      var st = it.state;
      if (st !== 'ok' && st !== 'fail' && st !== 'na') {
        if (it.ok === true) st = /尚未导入|无法对账|未导入/.test(it.detail || '') ? 'na' : 'ok';
        else if (it.ok === false) st = 'fail';
        else st = 'na';
      }
      return Object.assign({}, it, { state: st });
    });
    var derivedBlockers = items.filter(function (it) { return it.state === 'fail'; });
    var blockers = derivedBlockers;
    if (Array.isArray(c.blockers)) {
      c.blockers.forEach(function (b) {
        if (!b) return;
        var exists = blockers.some(function (x) { return (x.code && b.code && x.code === b.code) || (x.title && b.title && x.title === b.title); });
        if (!exists) blockers = blockers.concat([b]);
      });
    }
    var derivedCanClose = (c.status || 'open') === 'open' && derivedBlockers.length === 0;
    var apiCanClose = typeof c.can_close === 'boolean' ? c.can_close : null;
    var canClose = derivedCanClose;
    var mismatch = apiCanClose != null && apiCanClose !== derivedCanClose;
    return { raw: c, items: items, blockers: blockers, canClose: canClose, canCloseMismatch: mismatch, status: c.status || 'open', summary: c.summary || {} };
  }
  function findObligation(data, code) {
    var cands = [];
    if (data.dashboard && data.dashboard.next_obligation) cands.push(data.dashboard.next_obligation);
    if (data.dashboard && Array.isArray(data.dashboard.overdue)) cands = cands.concat(data.dashboard.overdue);
    if (data.obligations && Array.isArray(data.obligations.obligations)) cands = cands.concat(data.obligations.obligations);
    if (data.tax && Array.isArray(data.tax.obligations)) cands = cands.concat(data.tax.obligations);
    for (var i = 0; i < cands.length; i++) {
      var o = cands[i]; if (!o) continue;
      if (o.code === code || String(o.id || '').indexOf(code) === 0) return o;
    }
    return null;
  }
  function hasShareholderLoan(data) { return !!findObligation(data, 'shareholder-loan'); }
  function allPolicies(data) {
    var list = [];
    var add = function (p) { if (p && (p.doc_no || p.id)) list.push(p); };
    if (data.policies && Array.isArray(data.policies.policies)) data.policies.policies.forEach(add);
    if (!list.length && Array.isArray(state.policies)) state.policies.forEach(add);
    if (data.tax && Array.isArray(data.tax.policies)) data.tax.policies.forEach(add);
    var seen = {}, out = [];
    list.forEach(function (p) { var k = p.id || p.doc_no; if (seen[k]) return; seen[k] = 1; out.push(p); });
    return out;
  }
  function policiesFor(data, ids) {
    var all = allPolicies(data), out = [];
    (ids || []).forEach(function (id) {
      for (var i = 0; i < all.length; i++) { if (all[i].id === id) { out.push(all[i]); break; } }
    });
    return out;
  }
  function policyHtml(p) {
    if (!p) return '';
    var url = safeUrl(p.url);
    return '<div class="ans-policy"><div class="ans-policy-doc">' + E(p.doc_no || '') +
      (url ? ' <a href="' + E(url) + '" target="_blank" rel="noreferrer">官方原文 ↗</a>' : '') + '</div>' +
      '<div class="ans-note">' + E(p.title || '') + (p.effective_to ? '（执行至 ' + E(p.effective_to) + '）' : '') + '</div></div>';
  }
  function linkBtn(href, label, primary) { return '<a class="assistant-link' + (primary ? ' primary' : '') + '" href="' + E(href) + '">' + E(label) + '</a>'; }
  function whyBtn(topic, label) { return '<button type="button" class="assistant-link" data-why="' + E(topic) + '">' + E(label || '为什么') + '</button>'; }
  function kv(label, val) { return '<div class="ans-kv"><span>' + E(label) + '</span><span class="num">' + val + '</span></div>'; }
  function li(html) { return '<li>' + html + '</li>'; }
  function actionHref(action) { return ACTION_HREF[action] || null; }
  function missingAnswer(what, source, aiQuestion) {
    return {
      conclusion: '没拿到「' + what + '」的数据，先不下结论。',
      basis: '<ul class="ans-list">' + li('取数：' + E(source) + ' 返回为空或失败。') + li('可以刷新页面重试；若仍失败，请检查账房服务是否正常。') + '</ul>',
      next: linkBtn('#/today', '回今天页 →'),
      sources: E(source),
      aiQuestion: aiQuestion || ('为什么没有拿到「' + what + '」的数据？')
    };
  }

  /* ───────────────────────── 确定性回答构造器 ───────────────────────── */
  var B = {};

  B.cash = function (data, meta) {
    var d = data.dashboard || {};
    var cs = cashSnapshot(data);
    var lv = latestPostedVoucher(data);
    var dt = dDataThrough(d);
    var rows = cs.accounts.map(function (a) { return kv(a.code + ' ' + a.name, F(a.cents)); }).join('');
    var formula = cs.accounts.length ? cs.accounts.map(function (a) { return E(a.name) + ' ' + F(a.cents); }).join(' + ') : F(cs.total);
    var conclusion = '账上还有 ' + F(cs.total) + ' = ' + formula + '。';
    if (cs.consistent === false) conclusion += '（分项相加 ' + F(cs.sum) + ' 与合计 ' + F(cs.total) + ' 对不上，先按接口合计展示。）';
    var basis = rows +
      '<div class="ans-note">公式：库存现金（1001）+ 银行存款（1002）+ 其他货币资金（1012）。</div>' +
      '<ul class="ans-list">' +
      li('取数：<b>' + E(cs.from) + '</b>；dashboard.cash_cents = ' + Number(d.cash_cents || 0) + '。') +
      li('数据截至：<b>' + E(dt || '—') + '</b>（dashboard.data_through，最新已过账凭证日）。') +
      (lv ? li('最新已过账凭证：<b>' + E(lv.no || '') + '</b> · ' + E(lv.date || '') + '（/api/vouchers?limit=5）。') : '') +
      li('更新时间：' + E(nowText()) + '（本抽屉读取 /api/dashboard 的时间）；余额来自已过账凭证，未确认的提案不计入。') +
      (cs.fallback ? li('接口尚未返回 cash_breakdown，分项由资产负债表资产科目推导。') : '') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/ledger', '去账本看凭证 →') + whyBtn('profit', '本月利润为什么这样') + linkBtn('#/bank', '去银行页 →'),
      sources: '/api/dashboard?period=' + meta.period + '（cash_cents / cash_breakdown.accounts / data_through）；/api/statements?period=' + meta.period + '（balance_sheet.assets）',
      aiQuestion: '「账上还有 ' + F(cs.total) + '」是怎么算出来的？请按 1001 库存现金 / 1002 银行存款 / 1012 其他货币资金列明，并说明数据截至日。'
    };
  };

  B.profit = function (data, meta) {
    var d = data.dashboard || {}, st = data.statements || {}, is = st.income_statement || {}, prev = st.prev_income_statement || null;
    var hasAct = dHasActivity(d), vc = dVoucherCount(d), dt = dDataThrough(d);
    var net = Number(is.net_profit_cents != null ? is.net_profit_cents : (d.month_profit_cents || 0));
    var rev = Number(is.operating_revenue_cents || 0), cost = Number(is.operating_cost_cents || 0);
    var taxes = Number(is.taxes_and_surcharges_cents || 0), sell = Number(is.selling_expense_cents || 0);
    var admin = Number(is.admin_expense_cents || 0), fin = Number(is.finance_expense_cents || 0);
    var nonInc = Number(is.non_operating_income_cents || 0), nonExp = Number(is.non_operating_expense_cents || 0);
    var itax = Number(is.income_tax_expense_cents || 0);
    var pl = periodLabel(meta.period);
    var conclusion, basis;
    if (!hasAct) {
      conclusion = pl + '还没有已过账凭证，所以页面上的 ' + F(d.month_profit_cents || 0) + ' 不是「赚了 0」，而是「这个月还没有记账」。' + (dt ? '最新一张已过账凭证是 ' + dt + '。' : '');
      var haTxt = (typeof d.has_activity === 'boolean') ? String(d.has_activity) : '未返回（按凭证列表推断为 false）';
      basis = '<ul class="ans-list">' +
        li('有没有记账：<b>dashboard.has_activity = ' + E(haTxt) + '</b>，已过账凭证 <b>voucher_count = ' + (vc == null ? '—' : vc) + '</b> 张。') +
        li('最新凭证日：<b>dashboard.data_through = ' + E(dt || 'null') + '</b>（全账套最新已过账凭证日期）。') +
        li('报表侧：<b>statements.income_statement</b> 的营业收入 ' + F(rev) + '、营业成本 ' + F(cost) + '、管理费用 ' + F(admin) + '、净利润 ' + F(net) + '，且 revenue_lines / expense_lines 都是空数组。') +
        (prev ? li('「较上月」是拿上月（' + E(st.prev_period || '上月') + '）来比：上月净利润 ' + F(prev.net_profit_cents) + '（营业收入 ' + F(prev.operating_revenue_cents) + '，管理费用 ' + F(prev.admin_expense_cents) + '）。本月没凭证，不应该说「比上月多赚」。') : '') +
        '</ul>';
    } else {
      conclusion = pl + '净利润 ' + F(net) + ' = 营业收入 ' + F(rev) + ' − 营业成本 ' + F(cost) + ' − 税金及附加 ' + F(taxes) + ' − 销售费用 ' + F(sell) + ' − 管理费用 ' + F(admin) + ' − 财务费用 ' + F(fin) +
        (nonInc ? ' + 营业外收入 ' + F(nonInc) : '') + (nonExp ? ' − 营业外支出 ' + F(nonExp) : '') + (itax ? ' − 所得税费用 ' + F(itax) : '') + '。';
      basis = '<ul class="ans-list">' +
        li('公式：净利润 = 营业收入 − 营业成本 − 税金及附加 − 销售费用 − 管理费用 − 财务费用 + 营业外收入 − 营业外支出 − 所得税费用。') +
        li('字段：<b>statements.income_statement.net_profit_cents = ' + net + '</b>；dashboard.month_profit_cents = ' + Number(d.month_profit_cents || 0) + '；has_activity = true，voucher_count = ' + (vc == null ? '—' : vc) + '。') +
        li('收入构成：' + ((is.revenue_lines || []).length ? (is.revenue_lines || []).map(function (l) { return E(l.code + ' ' + l.name) + ' ' + F(l.amount_cents); }).join('；') : '无明细') + '。') +
        li('费用构成：' + ((is.expense_lines || []).length ? (is.expense_lines || []).slice(0, 6).map(function (l) { return E(l.code + ' ' + l.name) + ' ' + F(l.amount_cents); }).join('；') : '无明细') + '。') +
        '</ul>';
    }
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/reports', '去报表看利润表 →', true) + linkBtn('#/ledger', '去账本看凭证 →') + linkBtn('#/inbox', '把票据记进来 →'),
      sources: '/api/dashboard?period=' + meta.period + '（has_activity / voucher_count / data_through / month_profit_cents）；/api/statements?period=' + meta.period + '（income_statement.*、prev_income_statement）',
      aiQuestion: '为什么 ' + pl + ' 的利润是这个数？请按账房工具 API 的数字解释，并说明本月有没有凭证。'
    };
  };
  B['reports-zero'] = function (data, meta) { return B.profit(data, meta); };

  B['three-numbers'] = function (data, meta) {
    var d = data.dashboard || {}, st = data.statements || {}, is = st.income_statement || {};
    var cs = cashSnapshot(data), ts = taxSnapshot(data);
    var hasAct = dHasActivity(d), vc = dVoucherCount(d);
    var dueShow = ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum);
    var profitTxt = hasAct ? F(is.net_profit_cents != null ? is.net_profit_cents : d.month_profit_cents) : '暂无数据（本月还没有凭证）';
    var conclusion = '今天页 3 个数字来自 3 个不同口径：账上还有 ' + F(cs.total) + '（时点数）、这个月赚了多少 ' + profitTxt + '、本季估算应缴 ' + F(dueShow) + '（季度估算）。';
    var basis = '<ul class="ans-list">' +
      li('<b>账上还有 ' + F(cs.total) + '</b> = 1001 库存现金 + 1002 银行存款 + 1012 其他货币资金：' + (cs.accounts.length ? cs.accounts.map(function (a) { return E(a.name) + ' ' + F(a.cents); }).join(' + ') : '分项未返回') + '（dashboard.cash_breakdown / cash_cents；数据截至 ' + E(dDataThrough(d) || '—') + '）。') +
      li('<b>这个月赚了多少</b>：' + (hasAct ? 'statements.income_statement.net_profit_cents = ' + F(is.net_profit_cents || 0) + '；dashboard.has_activity = true，voucher_count = ' + (vc == null ? '—' : vc) + '。' : 'dashboard.has_activity = false / voucher_count = ' + (vc == null ? '—' : vc) + ' 张，所以不是「赚了 0」，是本月还没有记账（最新凭证日 ' + E(dDataThrough(d) || '—') + '）。')) +
      li('<b>本季估算应缴 ' + F(dueShow) + '</b> = tax_components 五项相加：' + (ts.list.length ? ts.list.map(function (c) { return E(c.label || c.key) + ' ' + F(c.cents); }).join(' + ') : '接口未返回分项') + (ts.consistent === false ? '（与 tax_due_cents ' + F(ts.due) + ' 不一致，待核对）' : '，与 tax_due_cents 一致。')) +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: whyBtn('cash', '账上还有的构成') + whyBtn('profit', '利润怎么算的') + whyBtn('tax', '税怎么算的') + linkBtn('#/tax', '去税务页 →'),
      sources: '/api/dashboard?period=' + meta.period + '（cash_breakdown / tax_components / has_activity / voucher_count / data_through）；/api/statements?period=' + meta.period + '（income_statement）；/api/tax/summary?period=' + meta.period + '（tax_components）',
      aiQuestion: '今天页这 3 个数字（账上还有、本月利润、本季估算应缴）分别怎么算的？请按 API 字段说明口径。'
    };
  };

  B.next = function (data, meta) {
    var d = data.dashboard || {}, t = data.tax || {};
    var od = overdueList(data), cs = closeSnapshot(data);
    var pendingCount = typeof d.pending_count === 'number' ? d.pending_count : (Array.isArray(d.pending_proposals) ? d.pending_proposals.length : 0);
    var all = [], seen = {};
    [].concat(data.obligations && Array.isArray(data.obligations.obligations) ? data.obligations.obligations : [], Array.isArray(t.obligations) ? t.obligations : []).forEach(function (o) {
      if (!o || seen[o.id]) return; seen[o.id] = 1; all.push(o);
    });
    var today = todayStr();
    var upcoming = all.filter(function (o) {
      if (o.status === 'done' || o.status === 'skipped') return false;
      var over = typeof o.is_overdue === 'boolean' ? o.is_overdue : !!(today && o.due_at && o.due_at < today);
      return !over;
    }).sort(function (a, b) { return String(a.due_at || '').localeCompare(String(b.due_at || '')); }).slice(0, 3);
    var blockers = cs ? cs.blockers : [];
    var conclusion;
    if (od.length) {
      conclusion = '先处理 ' + od.length + ' 项已逾期的义务（最早：' + od[0].title + '，截止 ' + od[0].due_at + '，已逾期 ' + overdueDays(od[0]) + ' 天）。';
      if (blockers.length) conclusion += '月结前还要补齐 ' + blockers.length + ' 项：' + blockers.map(function (b) { return b.title; }).join('、') + '。';
    } else if (blockers.length) {
      conclusion = '没有逾期义务；月结前还有 ' + blockers.length + ' 项没完成：' + blockers.map(function (b) { return b.title; }).join('、') + '。';
    } else if (pendingCount > 0) {
      conclusion = '没有逾期义务、月结清单也通过；还有 ' + pendingCount + ' 个待确认提案需要你决定。';
    } else {
      conclusion = '目前没有逾期义务，月结清单也没有未完成项。接下来可以核对发票、准备下一期申报。';
    }
    var parts = [];
    if (od.length) parts.push(li('<b>已逾期 ' + od.length + ' 项</b>（dashboard.overdue_count / overdue）：<br>' + od.slice(0, 5).map(function (o) { return E(o.title) + ' · 截止 ' + E(o.due_at) + ' · 已逾期 ' + overdueDays(o) + ' 天'; }).join('<br>') + (od.length > 5 ? '<br>…还有 ' + (od.length - 5) + ' 项' : '')));
    if (upcoming.length) parts.push(li('接下来到期：' + upcoming.map(function (o) { return E(o.title) + '（' + E(o.due_at) + '）'; }).join('；')));
    if (pendingCount > 0) parts.push(li('待确认提案：dashboard.pending_count = ' + pendingCount + '（确认前不会入账）。'));
    if (cs) {
      if (blockers.length) parts.push(li('月结 blockers：' + blockers.map(function (b) { return E(b.title) + '（state=fail）'; }).join('；') + '。'));
      else parts.push(li('月结清单：' + (cs.canClose ? 'can_close = true，没有 blockers。' : 'can_close = false，但清单里没有 fail 项，请刷新重试。')));
    }
    if (!parts.length) parts.push(li('接口没有返回待办 / 逾期数据（dashboard.overdue_count、/api/close/checklist）。'));
    return {
      conclusion: conclusion,
      basis: '<ul class="ans-list">' + parts.join('') + '</ul>',
      next: linkBtn('#/tax', '去税务页处理义务 →', true) + linkBtn('#/close', '去月结看清单 →') + (pendingCount ? linkBtn('#/inbox/proposals', '去资料收集看提案 →') : linkBtn('#/ledger', '去账本 →')),
      sources: '/api/dashboard?period=' + meta.period + '（overdue / overdue_count / pending_count）；/api/obligations?period=' + meta.period + '；/api/close/checklist?period=' + meta.period + '（blockers / can_close）',
      aiQuestion: '我接下来要做什么？请按逾期义务、月结未完成项和待确认提案给出优先级。'
    };
  };

  B.overdue = function (data, meta) {
    var od = overdueList(data), d = data.dashboard || {};
    if (!od.length) {
      return {
        conclusion: '目前没有已逾期的义务（dashboard.overdue_count = ' + (typeof d.overdue_count === 'number' ? d.overdue_count : 0) + '）。',
        basis: '<ul class="ans-list">' + li('逾期 = 截止日早于今天、且状态不是 done / skipped 的义务；它不随账期切换消失。') + li('当前接口没有返回逾期项：dashboard.overdue 为空或未返回，/api/obligations 的 overdue 也为空。') + '</ul>',
        next: linkBtn('#/tax', '去税务页看全部义务 →'),
        sources: '/api/dashboard?period=' + meta.period + '（overdue / overdue_count）；/api/obligations?period=' + meta.period + '（overdue / is_overdue / overdue_days）',
        aiQuestion: '现在有逾期未完成的税务 / 合规义务吗？'
      };
    }
    var items = od.map(function (o) {
      return li('<b>' + E(o.title) + '</b> · 截止 ' + E(o.due_at) + ' · <span class="badge red">已逾期 ' + overdueDays(o) + ' 天</span> · 状态 ' + E(o.status || 'pending') + (o.system ? ' · ' + E(o.system) : ''));
    }).join('');
    return {
      conclusion: '有 ' + od.length + ' 项义务已逾期，最早一项是「' + od[0].title + '」（截止 ' + od[0].due_at + '，已逾期 ' + overdueDays(od[0]) + ' 天）。',
      basis: '<ul class="ans-list">' + items + '</ul><div class="ans-note">逾期项不随账期切换消失，已置顶显示；处理完请在税务页标记并补回执 / 备注。</div>',
      next: linkBtn('#/tax', '去税务页处理 →', true) + linkBtn('#/close', '看月结 blockers →'),
      sources: '/api/dashboard?period=' + meta.period + '（overdue / overdue_count）；/api/obligations?period=' + meta.period + '（is_overdue / overdue_days）',
      aiQuestion: '哪几项义务逾期了？分别逾期多少天、截止日是什么时候？'
    };
  };

  B.tax = function (data, meta) {
    var ts = taxSnapshot(data), t = data.tax || {}, vat = t.vat || {}, cit = t.cit || {}, stamp = t.stamp || {};
    var labelByKey = { vat: '增值税', city_tax: '城市维护建设税', surtax: '教育费附加及地方教育附加', cit: '企业所得税', stamp: '印花税' };
    var rows = ts.list.map(function (c) { return kv((c.label || labelByKey[c.key] || c.key), F(c.cents)); }).join('');
    var sum = ts.sum, due = ts.due, inconsistent = ts.consistent === false;
    var group = function (keys) { return ts.list.filter(function (c) { return keys.indexOf(c.key) >= 0; }).reduce(function (s, c) { return s + Number(c.cents || 0); }, 0); };
    var vatAdd = group(['vat', 'city_tax', 'surtax']), citCents = group(['cit']), stampCents = group(['stamp']);
    var conclusion, warn = '';
    if (!ts.list.length) {
      conclusion = '没拿到税额分项：/api/tax/summary 和 /api/dashboard 都没有返回 tax_components。';
    } else if (inconsistent) {
      conclusion = '税额合计对不上，先不下结论：分项相加是 ' + F(sum) + '，接口 tax_due_cents 是 ' + F(due) + '。';
      warn = '<div class="ans-warn">按契约 tax_due_cents 必须等于 tax_components 五项之和。可能是接口还在升级或数据不一致；请刷新重试，对不上时不要据此申报。</div>';
    } else {
      var top = ts.list.slice().sort(function (a, b) { return b.cents - a.cents; })[0];
      conclusion = '本季（' + (ts.quarter || '') + '）估算应缴 ' + F(sum) + '：增值税及附加 ' + F(vatAdd) + '、企业所得税 ' + F(citCents) + '、印花税 ' + F(stampCents) + (top && top.cents > 0 && top.key !== 'stamp' ? '；最大一项是' + top.label + ' ' + F(top.cents) : '') + '。';
      if (Number(t.sales_cents || 0) > 0) conclusion += '本季有销售额 ' + F(t.sales_cents) + '，免税也要如实申报销售额，不是「零申报」。';
    }
    var pids = [];
    ts.list.forEach(function (c) { (c.policy_ids || []).forEach(function (id) { if (pids.indexOf(id) < 0) pids.push(id); }); });
    var pols = policiesFor(data, pids);
    if (!pols.length && Array.isArray(t.policies)) pols = t.policies.slice(0, 5);
    if (!pols.length) pols = allPolicies(data).slice(0, 4);
    var basis = rows +
      '<div class="ans-note">分项合计 ' + F(sum) + (ts.due == null ? '' : (ts.consistent === false ? ' ≠ ' : ' = ') + 'tax_due_cents ' + F(due)) + (ts.consistent === true ? ' ✓' : '') + '（来源：' + E(ts.from) + '）。</div>' +
      '<ul class="ans-list">' +
      li('销售额：' + F(t.sales_cents || 0) + '（普票 ' + F(t.general_cents || 0) + ' · 专票 ' + F(t.special_cents || 0) + ' · 未开票 ' + F(t.unissued_cents || 0) + '）。') +
      li('增值税：' + F(vat.vat_cents != null ? vat.vat_cents : (vat.total_tax_cents || 0)) + '；城建税 ' + F(vat.city_tax_cents || 0) + '；教育费附加及地方教育附加 ' + F(Math.max(0, Number(vat.surtax_cents || 0) - Number(vat.city_tax_cents || 0))) + '。' + (Array.isArray(vat.notes) && vat.notes.length ? E(vat.notes[0]) : '')) +
      li('企业所得税（按账面累计利润口径估算，未做纳税调整）：应纳税所得额 ' + F(cit.taxable_cents != null ? cit.taxable_cents : (cit.profit_cents || 0)) + '，应纳 ' + F(cit.tax_cents || 0) + '。' + (Array.isArray(cit.notes) && cit.notes.length ? E(cit.notes[0]) : '')) +
      li('印花税：实收资本 ' + F(stamp.capital_cents || 0) + ' → ' + F(stamp.capital_stamp_cents || 0) + '；合同 ' + F(stamp.contract_cents || 0) + ' → ' + F(stamp.contract_stamp_cents || 0) + '；合计 ' + F(stamp.total_cents || 0) + '。') +
      '</ul>' +
      (pols.length ? '<div class="ans-policy-list"><div class="ans-h" style="margin-top:8px">政策依据</div>' + pols.slice(0, 5).map(policyHtml).join('') + (pols.length > 5 ? '<div class="ans-note">另有 ' + (pols.length - 5) + ' 条，见税务页「政策引用」。</div>' : '') + '</div>' : '');
    return {
      conclusion: conclusion, warn: warn, basis: basis,
      next: linkBtn('#/tax', '去税务页看义务与政策 →', true) + whyBtn('stamp', '印花税呢？') + linkBtn('#/close', '去月结 →'),
      sources: '/api/tax/summary?period=' + meta.period + '（tax_components / tax_due_cents / tax_due_consistent / vat / cit / stamp / policies）；/api/dashboard?period=' + meta.period + '（tax_components / tax_due_cents）；/api/policies',
      aiQuestion: '本季估算应缴为什么是 ' + F(sum) + '？请逐项列 tax_components 五项、说明合计口径，并引用政策文号和官方链接。'
    };
  };

  B.stamp = function (data, meta) {
    var ts = taxSnapshot(data), stamp = (data.tax || {}).stamp || {}, comp = null;
    ts.list.forEach(function (c) { if (c.key === 'stamp') comp = c; });
    var cents = comp ? comp.cents : Number(stamp.total_cents || 0);
    var due = ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum);
    var conclusion = cents > 0
      ? '印花税估算 ' + F(cents) + '，已经计入本季估算应缴 ' + F(due) + '（tax_components 的 stamp 分项），不是漏项。'
      : '印花税估算 ' + F(cents) + '：本季没有应税合同 / 营业账簿印花税，或接口未返回 stamp 分项。';
    var basis = kv('印花税（tax_components → stamp）', F(cents)) +
      '<ul class="ans-list">' +
      li('营业账簿（实收资本）：' + F(stamp.capital_cents || 0) + ' → 印花税 ' + F(stamp.capital_stamp_cents || 0) + '。') +
      li('合同：' + F(stamp.contract_cents || 0) + ' → 印花税 ' + F(stamp.contract_stamp_cents || 0) + '。') +
      li('印花税合计 stamp.total_cents = ' + Number(stamp.total_cents || 0) + ' 分；' + (ts.list.length ? '五项分项合计 ' + F(ts.sum) + '，tax_due_cents = ' + F(ts.due) + (ts.consistent === true ? ' ✓ 一致。' : '（不一致，待核对）。') : '')) +
      '</ul>';
    var pids = (comp && comp.policy_ids) || stamp.policy_ids || [];
    var pols = policiesFor(data, pids);
    if (!pols.length) pols = allPolicies(data).filter(function (p) { return p.topic === 'stamp_duty' || p.topic === 'six_taxes_two_fees'; });
    if (pols.length) basis += pols.slice(0, 3).map(policyHtml).join('');
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/tax', '去税务页看估算 →', true) + whyBtn('tax', '本季税怎么算的'),
      sources: '/api/tax/summary?period=' + meta.period + '（stamp / tax_components / tax_due_cents / policies）；/api/policies',
      aiQuestion: '印花税呢？本季印花税是多少、怎么算的，包含在合计里吗？'
    };
  };

  B.shareholder = function (data, meta) {
    var o = findObligation(data, 'shareholder-loan');
    var bs = (data.statements || {}).balance_sheet || {};
    var otherRecv = null;
    (bs.assets || []).forEach(function (a) { if (String(a.code) === '1221' || String(a.code).indexOf('1221.') === 0) otherRecv = (otherRecv || 0) + Number(a.amount_cents || 0); });
    var conclusion = '「股东借款年末清理」不是一种税，而是一项年末合规检查：股东从公司借走的钱（其他应收款—股东），如果到年底既不归还、也不用于公司经营，税务上可能被视同分红，按 20% 缴个人所得税。';
    var basis = '<ul class="ans-list">' +
      li('义务接口：' + (o ? '<b>' + E(o.title) + '</b> · 截止 ' + E(o.due_at) + ' · 状态 ' + E(o.status || 'pending') + ' · 系统 ' + E(o.system || '—') + (o.is_overdue ? ' · <span class="badge red">已逾期 ' + overdueDays(o) + ' 天</span>' : '') : '本期没有找到 shareholder-loan 这项义务（可能已处理或接口未返回）') + '。') +
      (o && o.detail ? li('接口说明：' + E(o.detail)) : '') +
      (o && o.evidence ? li('要留的证据：' + E(o.evidence) + '。') : '') +
      (otherRecv != null ? li('资产负债表「其他应收款（1221）」余额：' + F(otherRecv) + '（statements.balance_sheet.assets）。') : '') +
      li('处理方向：年底前还回借款、或证明用于公司经营并保留凭证；具体以主管税务机关口径为准。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/tax', '去税务页看这项义务 →', true) + whyBtn('overdue', '哪几项逾期了？'),
      sources: '/api/obligations?period=' + meta.period + '；/api/dashboard?period=' + meta.period + '（next_obligation / overdue）；/api/statements?period=' + meta.period + '（balance_sheet.assets）',
      aiQuestion: '「股东借款年末清理」是什么？我们账上现在有这项义务吗，截止日是什么时候？'
    };
  };

  B.close = function (data, meta) {
    var cs = closeSnapshot(data);
    if (!cs) return missingAnswer('结账清单', '/api/close/checklist?period=' + meta.period);
    var rows = cs.items.map(function (it) {
      var ico = it.state === 'ok' ? '✓' : (it.state === 'fail' ? '!' : '—');
      return li('<b>' + ico + ' ' + E(it.title) + '</b>（state=' + E(it.state) + '）：' + E(it.detail || ''));
    }).join('');
    var conclusion;
    if (cs.status === 'closed') conclusion = '本期已经结账（status=closed），期间已锁定。';
    else if (cs.canClose) conclusion = '现在可以结账：清单 ' + cs.items.length + ' 项全部通过，没有 blockers（can_close=true）。';
    else if (cs.blockers.length) conclusion = '现在还不能结账：还有 ' + cs.blockers.length + ' 项未完成（' + cs.blockers.map(function (b) { return b.title; }).join('、') + '），can_close=false。';
    else conclusion = 'can_close=false，但清单里没有 fail 项，请刷新重试或检查接口。';
    var basis = '<ul class="ans-list">' + rows + '</ul>' +
      '<div class="ans-note">清单字段：status=' + E(cs.status) + '，can_close=' + cs.canClose + (cs.canCloseMismatch ? '（接口 can_close 与清单不一致，按清单 fail 项判断）' : '') + '，blockers=' + cs.blockers.length + '。</div>';
    var next = linkBtn('#/close', '去月结页 →', true);
    cs.blockers.forEach(function (b) {
      var href = actionHref(b.action);
      if (href) next += linkBtn(href, '去处理：' + b.title + ' →');
    });
    if (!cs.blockers.length) next += whyBtn('bank', '银行对账怎么看');
    return {
      conclusion: conclusion, basis: basis, next: next,
      sources: '/api/close/checklist?period=' + meta.period + '（items[].state / blockers / can_close / status / summary）；/api/dashboard?period=' + meta.period + '（voucher_count）',
      aiQuestion: '现在能结账吗？请列出 checklist 各项 state、blockers 和 can_close。'
    };
  };

  B['close-after'] = function (data, meta) {
    var cs = closeSnapshot(data), st = data.statements || {}, is = st.income_statement || {}, bs = st.balance_sheet || {};
    var conclusion = '结账后该期间会被锁定：不能再过账、冲销或修改；要调整必须填写原因重开期间并留痕。月结后报表按结账时的数字锁定（本月净利润 ' + F(is.net_profit_cents || 0) + '，资产总计 ' + F(bs.asset_total_cents || 0) + '）。' + (String(meta.period).slice(5) === '12' ? '12 月结账后才能做年末结转。' : '');
    var basis = '<ul class="ans-list">' +
      li('当前状态：status=' + E(cs ? cs.status : '—') + '，can_close=' + (cs ? cs.canClose : '—') + '，blockers=' + (cs ? cs.blockers.length : '—') + '。') +
      li('月结后数字：本月净利润 ' + F(is.net_profit_cents || 0) + '、本年累计净利润 ' + F(st.ytd_net_profit_cents || 0) + '、资产总额 ' + F(bs.asset_total_cents || 0) + '、负债总额 ' + F(bs.liability_total_cents || 0) + '、所有者权益 ' + F(bs.equity_total_cents || 0) + '。') +
      li('试算平衡：' + ((st.trial_balance || {}).balanced ? '✓ 平衡' : '✗ 不平衡') + '（statements.trial_balance.balanced）。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/close', '去月结页 →', true) + linkBtn('#/reports', '看结账后的报表 →'),
      sources: '/api/close/checklist?period=' + meta.period + '（status / can_close）；/api/statements?period=' + meta.period + '（income_statement / balance_sheet / trial_balance）',
      aiQuestion: '结账后会怎样？这个期间还能改凭证吗？'
    };
  };

  B.bank = function (data, meta) {
    var cs = closeSnapshot(data), item = null;
    if (cs) cs.items.forEach(function (it) { if (it.code === 'bank') item = it; });
    var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
    var st = item ? item.state : 'na';
    var summary = cs ? cs.summary : {};
    var conclusion;
    if (st === 'na') conclusion = '银行对账显示「—」，是因为本期还没有导入银行流水，无法对账；「—」不是通过，也不是失败（state=na，不阻塞月结）。';
    else if (st === 'ok') conclusion = '银行对账 ✓：本期银行流水已全部匹配（' + (item && item.detail ? item.detail : '') + '）。';
    else if (st === 'fail') conclusion = '银行对账未通过：' + (item ? item.detail : '');
    else conclusion = '没有拿到银行对账的清单项。';
    var acctHtml = accounts.length ? '<ul class="ans-list">' + accounts.map(function (a) {
      return li('<b>' + E(a.name) + '</b>（科目 ' + E(a.ledger_code) + '）账面余额 ' + F(a.ledger_balance_cents || 0) + ' · 未匹配 ' + Number(a.unmatched_count || 0) + ' 笔');
    }).join('') + '</ul>' : '<div class="ans-note">/api/bank/accounts 没有返回银行账户。</div>';
    var basis = '<ul class="ans-list">' +
      li('清单字段：items[code=bank].state = ' + E(st) + '，detail = 「' + E(item ? item.detail || '' : '') + '」。') +
      li('summary：bank_imported = ' + String(summary.bank_imported) + '，bank_transaction_count = ' + String(summary.bank_transaction_count == null ? '—' : summary.bank_transaction_count) + '，bank_unmatched_count = ' + String(summary.bank_unmatched_count == null ? '—' : summary.bank_unmatched_count) + '。') +
      li('银行对账 = 把银行对账单和账上的银行存款核对；对不上的差额叫未达账项，用余额调节表调节。') +
      '</ul>' + acctHtml;
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/bank', '去银行页导入流水 / 对账 →', true) + whyBtn('close', '现在能结账吗？'),
      sources: '/api/close/checklist?period=' + meta.period + '（items[code=bank] / summary）；/api/bank/accounts',
      aiQuestion: '为什么银行对账是「' + (st === 'na' ? '—' : st === 'ok' ? '✓' : '!') + '」？请说明 state、detail 和银行流水情况。'
    };
  };

  B['bank-reconcile'] = function (data, meta) {
    var cs = closeSnapshot(data), item = null;
    if (cs) cs.items.forEach(function (it) { if (it.code === 'bank') item = it; });
    var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
    var conclusion = '未达账项 = 企业和银行之间一方已记账、另一方还没记账的款项；月底用「余额调节表」把银行对账单余额和账上余额各自加减未达账项，调成同一个数，才算银行对账对上。';
    var basis = '<ul class="ans-list">' +
      li('两类未达账项：企业已记银行未记（企业已收银行未收 / 企业已付银行未付）；银行已记企业未记（银行已收企业未收 / 银行已付企业未付）。') +
      li('当前清单：银行对账 state = ' + E(item ? item.state : '—') + '，detail = 「' + E(item ? item.detail || '' : '') + '」。') +
      (accounts.length ? li('当前银行账户：' + accounts.map(function (a) { return E(a.name) + '（' + E(a.ledger_code) + '，账面 ' + F(a.ledger_balance_cents || 0) + '）'; }).join('；') + '。') : '') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/bank', '去银行页生成余额调节表 →', true) + whyBtn('bank', '为什么银行对账是这个状态？'),
      sources: '/api/close/checklist?period=' + meta.period + '（items[code=bank]）；/api/bank/accounts；/api/bank/reconciliation（银行页生成后）',
      aiQuestion: '未达账项是什么？我们账上现在有未达账项吗？'
    };
  };

  B['bank-import'] = function (data, meta) {
    var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
    var cs = closeSnapshot(data), sum = cs ? cs.summary : {};
    var conclusion = '银行流水在「银行」页导入：选账户 →「导入流水（CSV / JSON / XLSX）」→「自动匹配」；导入后系统按金额、日期、方向匹配已过账凭证，没匹配上的显示「待匹配」。';
    var basis = '<ul class="ans-list">' +
      li('当前有 ' + accounts.length + ' 个银行账户' + (accounts.length ? '：' + accounts.map(function (a) { return E(a.name) + '（科目 ' + E(a.ledger_code) + '）'; }).join('、') : '') + '。') +
      li('summary：bank_imported = ' + String(sum.bank_imported) + '，bank_transaction_count = ' + String(sum.bank_transaction_count == null ? '—' : sum.bank_transaction_count) + '，bank_unmatched_count = ' + String(sum.bank_unmatched_count == null ? '—' : sum.bank_unmatched_count) + '。') +
      li('CSV 列名支持：交易日期 / 摘要 / 对方户名 / 交易金额 / 收支方向 / 余额 / 流水号（同义词自动识别）；文件按 SHA-256 去重。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/bank', '去银行页导入流水 →', true),
      sources: '/api/bank/accounts；/api/close/checklist?period=' + meta.period + '（summary）',
      aiQuestion: '银行流水怎么导入、怎么自动匹配？'
    };
  };

  B['bank-balance'] = function (data, meta) {
    var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
    var total = accounts.reduce(function (s, a) { return s + Number(a.ledger_balance_cents || 0); }, 0);
    var cs = cashSnapshot(data), bankPart = 0;
    cs.accounts.forEach(function (a) { if (String(a.code).indexOf('1002') === 0) bankPart += a.cents; });
    var conclusion = '银行账面余额合计 ' + F(total) + '，来自 ' + accounts.length + ' 个银行账户的 ledger_balance_cents 相加；它应该和「账上还有」里的银行存款（1002）' + F(bankPart) + ' 对上。';
    var basis = '<ul class="ans-list">' + (accounts.length ? accounts.map(function (a) { return li(E(a.name) + '（' + E(a.ledger_code) + '）：账面余额 ' + F(a.ledger_balance_cents || 0) + ' · 未匹配 ' + Number(a.unmatched_count || 0) + ' 笔'); }).join('') : li('没有银行账户数据。')) + li('cash_breakdown 中 1002 银行存款 = ' + F(bankPart) + '；data_through = ' + E(dDataThrough(data.dashboard) || '—') + '。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/bank', '去银行页 →', true) + whyBtn('cash', '账上还有的构成'),
      sources: '/api/bank/accounts（ledger_balance_cents / unmatched_count）；/api/dashboard?period=' + meta.period + '（cash_breakdown）',
      aiQuestion: '银行账面余额 ' + F(total) + ' 怎么来的？和账上还有里的银行存款对得上吗？'
    };
  };

  B.receipt = function (data, meta) {
    var invs = invoiceList(data), props = proposalList(data);
    var focus = state.focus || {}, inv = null;
    if (focus && focus.kind === 'receipt' && focus.value) invs.forEach(function (x) { if (x.id === focus.value) inv = x; });
    if (!inv && invs.length) inv = invs[0];
    var d = data.dashboard || {};
    var conclusion, basis;
    if (inv) {
      var statusTxt = inv.status === 'posted' ? '已入账' : (inv.status === 'ignored' ? '已忽略' : (inv.proposal_id ? '待确认提案' : '待处理（还没有提案）'));
      var nextStep = inv.status === 'posted' ? '已过账，可去账本看对应凭证。' : (inv.proposal_id ? '已经生成提案，需要你在资料收集点「看提案」→ 确认入账后才会过账。' : '先在资料收集点「生成提案」，核对后再确认入账。');
      conclusion = '这张发票（' + (inv.seller || '销售方') + ' · ' + F(inv.total_cents || 0) + '）现在是「' + statusTxt + '」。' + nextStep;
      basis = '<ul class="ans-list">' +
        li('发票号 ' + E(inv.invoice_no || '—') + ' · 开票日期 ' + E(inv.invoice_date || '—') + ' · 类型 ' + E(inv.invoice_type || '—') + (inv.source_format ? ' · 格式 ' + E(String(inv.source_format).toUpperCase()) : '') + '。') +
        li('销售方 ' + E(inv.seller || '—') + ' · 购买方 ' + E(inv.buyer || '—') + '；金额 ' + F(inv.amount_cents || 0) + ' + 税额 ' + F(inv.tax_cents || 0) + ' = 价税合计 ' + F(inv.total_cents || 0) + '。') +
        li('状态：status=' + E(inv.status || '—') + '，proposal_id=' + E(inv.proposal_id || 'null') + '，verify_status=' + E(inv.verify_status || '—') + (inv.voucher_id ? '，voucher_id=' + E(inv.voucher_id) : '') + '。') +
        ((inv.warnings || []).length ? li('提醒：' + (inv.warnings || []).map(E).join('；')) : '') +
        '</ul>';
    } else {
      conclusion = '资料收集里现在没有发票（invoices.length = 0）。发票入账的路径是：上传 / 拖入归档 → 生成提案 → 你确认 → 过账；系统不会自动入账。';
      basis = '<ul class="ans-list">' +
        li('/api/invoices → invoices.length = ' + invs.length + '；dashboard.pending_count = ' + Number(d.pending_count || 0) + '，pending_proposals = ' + (Array.isArray(d.pending_proposals) ? d.pending_proposals.length : 0) + '。') +
        li('支持 数电票 XML / OFD / PDF / JSON；上传后自动解析、查重、按 SHA-256 归档。') +
        li('提案需要你确认后才过账；已过账不可改，只能冲销 + 更正。') +
        '</ul>';
    }
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/inbox/invoices', '去资料收集上传 / 确认 →', true) + whyBtn('profit', '这会影响本月利润吗？'),
      sources: '/api/invoices；/api/proposals；/api/dashboard?period=' + meta.period + '（pending_count / pending_proposals）',
      aiQuestion: '这张发票怎么记？请说明从发票到凭证的步骤，以及现在卡在哪一步。'
    };
  };

  B['invoice-why-not'] = function (data, meta) {
    var invs = invoiceList(data), props = proposalList(data);
    var openProps = props.filter(function (p) { return ['ready', 'needs_info', 'risky', 'blocked'].indexOf(p.status) >= 0; });
    var pendingInv = null;
    invs.forEach(function (x) { if (!pendingInv && x.status !== 'posted' && x.status !== 'ignored') pendingInv = x; });
    var conclusion, basis;
    if (pendingInv) {
      var why = pendingInv.proposal_id ? '它已经有提案了，但提案还没被你确认（或还在需要补充信息 / 有风险提示）。' : '它还没有生成提案；需要先在资料收集点「生成提案」。';
      conclusion = '这张发票还不能入账：' + why + '只有你在提案上点「确认入账」后，系统才会生成已过账凭证。';
      var prop = null; props.forEach(function (p) { if (p.id === pendingInv.proposal_id) prop = p; });
      basis = '<ul class="ans-list">' +
        li('发票状态：status=' + E(pendingInv.status || '—') + '，proposal_id=' + E(pendingInv.proposal_id || 'null') + '，verify_status=' + E(pendingInv.verify_status || '—') + '。') +
        (prop ? li('提案：' + E(prop.title || '') + ' · status=' + E(prop.status || '') + (prop.guards && prop.guards.length ? ' · 护栏：' + prop.guards.map(function (g) { return E(g.message || g); }).join('；') : '') + '。') : '') +
        li('入账流程：上传归档 → 生成提案 → 你确认 → 过账；已过账不可改，只能冲销 + 更正。') +
        '</ul>';
    } else if (openProps.length) {
      conclusion = '现在没有待入账的发票，但资料收集里有 ' + openProps.length + ' 个待确认提案（' + openProps.map(function (p) { return p.title; }).join('、') + '）；确认前不会入账。';
      basis = '<ul class="ans-list">' + openProps.slice(0, 4).map(function (p) { return li(E(p.title || '') + ' · status=' + E(p.status || '') + (p.summary ? ' · ' + E(p.summary) : '')); }).join('') + '</ul>';
    } else {
      conclusion = '现在没有待入账的发票，也没有待确认提案（invoices=' + invs.length + '，open proposals=' + openProps.length + '）。发票要经过：上传 / 拖入归档 → 生成提案 → 你确认 → 过账，系统不会自动入账。';
      basis = '<ul class="ans-list">' + li('/api/invoices → invoices.length = ' + invs.length + '；/api/proposals → 待确认提案 0 个。') + li('已过账凭证不可改；错了只能冲销 + 更正。') + '</ul>';
    }
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/inbox', '去资料收集处理 →', true) + whyBtn('receipt', '发票怎么记？'),
      sources: '/api/invoices（status / proposal_id / verify_status）；/api/proposals（status / guards）',
      aiQuestion: '为什么发票还不能入账？请说明现在卡在哪一步、下一步点哪里。'
    };
  };

  B['invoice-verify'] = function (data, meta) {
    var invs = invoiceList(data), inv = invs.length ? invs[0] : null;
    var conclusion = '发票查验 = 拿发票号码、开票日期、金额、销售方等信息，去全国增值税发票查验平台核对是不是真的。账房不会自动提交查验；它给你「查验任务」的字段和步骤，你查完回来记录结果。';
    var basis = '<ul class="ans-list">' +
      li('当前资料收集有 ' + invs.length + ' 张发票' + (inv ? '；第一张 verify_status = ' + E(inv.verify_status || '—') + '（未查验 / 已查验 / 查验未通过）。' : '。')) +
      li('资料收集每张发票上有「查验」按钮：打开后给出查验平台链接、要填的字段和步骤；记录结果后状态会更新。') +
      li('未联网查验的发票会标注「未查验」，不代表发票是假的，只是还没核对。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/inbox/invoices', '去资料收集 →', true),
      sources: '/api/invoices（verify_status）；发票查验任务由资料收集「查验」按钮生成',
      aiQuestion: '发票查验是什么？怎么查验、查验结果怎么记录？'
    };
  };

  B.proposal = function (data, meta) {
    var props = proposalList(data), d = data.dashboard || {};
    var open = props.filter(function (p) { return ['ready', 'needs_info', 'risky', 'blocked'].indexOf(p.status) >= 0; });
    var conclusion = open.length ? '现在有 ' + open.length + ' 个待确认提案；提案是账房建议的记账分录，只有你点「确认入账」后才会生成凭证。' : '现在没有待确认提案（dashboard.pending_count = ' + Number(d.pending_count || 0) + '）；提案可能来自发票、工资、报销、折旧等，确认前都不会入账。';
    var basis = '<ul class="ans-list">' + (open.length ? open.slice(0, 4).map(function (p) { return li('<b>' + E(p.title || '') + '</b> · status=' + E(p.status || '') + (p.summary ? ' · ' + E(p.summary) : '')); }).join('') : li('/api/proposals → 没有 status 为 ready / needs_info / risky / blocked 的提案。')) + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/inbox/proposals', '去资料收集看提案 →', true),
      sources: '/api/proposals；/api/dashboard?period=' + meta.period + '（pending_count / pending_proposals）',
      aiQuestion: '现在有哪些待确认提案？它们确认后会影响什么？'
    };
  };

  B['admin-expense'] = function (data, meta) {
    var st = data.statements || {}, is = st.income_statement || {}, prev = st.prev_income_statement || null, d = data.dashboard || {};
    var cur = Number(is.admin_expense_cents || 0), prevAmt = prev ? Number(prev.admin_expense_cents || 0) : null;
    var lines = (is.expense_lines || []).filter(function (l) { return String(l.code || '').indexOf('5602') === 0; });
    var conclusion = '管理费用是公司为组织和管理经营发生的费用（办公费、差旅费、工资、租金、云服务等），在利润表里单独列示，属于期间费用，不是营业成本。';
    conclusion += dHasActivity(d) ? '本月管理费用 ' + F(cur) + '。' : '本月还没有记账，管理费用显示 ' + F(cur) + '；上月是 ' + (prevAmt == null ? '—' : F(prevAmt)) + '（来自上月凭证）。';
    var basis = '<ul class="ans-list">' +
      li('本月：statements.income_statement.admin_expense_cents = ' + cur + '（' + F(cur) + '）。') +
      (prev ? li('上月（' + E(st.prev_period || '') + '）：admin_expense_cents = ' + prevAmt + '（' + F(prevAmt) + '）；上月费用明细：' + ((prev.expense_lines || []).length ? (prev.expense_lines || []).map(function (l) { return E(l.code + ' ' + l.name) + ' ' + F(l.amount_cents); }).join('；') : '无') + '。') : '') +
      li('本月管理费用明细：' + (lines.length ? lines.map(function (l) { return E(l.code + ' ' + l.name) + ' ' + F(l.amount_cents); }).join('；') : '无（expense_lines 里没有 5602 开头的科目）。')) +
      li('数据截至 ' + E(dDataThrough(d) || '—') + '（最新已过账凭证日）。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/reports', '去报表看利润表 →', true) + linkBtn('#/ledger', '去账本看 5602 凭证 →'),
      sources: '/api/statements?period=' + meta.period + '（income_statement.admin_expense_cents / expense_lines / prev_income_statement）',
      aiQuestion: '管理费用是什么？为什么上个月有 ' + (prevAmt == null ? '' : F(prevAmt)) + '、这个月是 ' + F(cur) + '？'
    };
  };

  B['trial-balance'] = function (data, meta) {
    var st = data.statements || {}, tb = st.trial_balance || {}, balanced = !!tb.balanced;
    var conclusion = '试算平衡是记账的自我检查：所有科目的借方合计要等于贷方合计。本期借方 ' + F(tb.total_debit_cents || 0) + '、贷方 ' + F(tb.total_credit_cents || 0) + '，' + (balanced ? '✓ 平衡。' : '✗ 不平衡。') + '它只能查金额是否平，不能保证科目用对了。';
    var basis = '<ul class="ans-list">' + li('statements.trial_balance.balanced = ' + balanced + '；total_debit_cents = ' + Number(tb.total_debit_cents || 0) + '，total_credit_cents = ' + Number(tb.total_credit_cents || 0) + '。') + li('试算平衡表有 ' + ((tb.rows || []).length) + ' 行科目余额；点报表页「试算平衡」标签可看每一行。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/reports', '去报表看试算平衡 →', true),
      sources: '/api/statements?period=' + meta.period + '（trial_balance.total_debit_cents / total_credit_cents / balanced / rows）',
      aiQuestion: '试算平衡是什么？我们这期平衡吗？'
    };
  };

  B['payroll-deduction'] = function (data, meta) {
    var emps = (data.employees && data.employees.employees) || [], emp = emps[0] || null;
    var conclusion = '专项附加扣除在「个人所得税」APP 里填报：子女教育、继续教育、大病医疗、住房贷款利息、住房租金、赡养老人、3 岁以下婴幼儿照护等。填好后单位发工资时按月累计扣除，能少预扣个税；每年 12 月要确认下一年度的扣除信息。';
    var basis = '<ul class="ans-list">' +
      li('当前员工：' + (emp ? E(emp.name) + ' · 应发工资 ' + F(emp.gross_cents || 0) + ' · 社保缴费工资 ' + F(emp.declared_wage_cents || 0) + ' · 专项附加扣除 ' + F(emp.special_deduction_cents || 0) + '/月。' : '接口没有返回员工数据。')) +
      li('取数字段：/api/employees → employees[].special_deduction_cents（每月专项附加扣除，单位：分）。') +
      li('填完后在工资页导入新的工资表（CSV 列：姓名, 应发工资, 社保缴费工资, 专项附加扣除, 深户），系统会按累计预扣法重算个税。') +
      '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/payroll', '去工资页 →', true) + whyBtn('payroll-vouchers', '这 3 张凭证是什么？'),
      sources: '/api/employees（special_deduction_cents / gross_cents / declared_wage_cents）；/api/payroll/runs?period=' + meta.period,
      aiQuestion: '专项附加扣除怎么填？我们员工的专项附加扣除现在是多少，会影响多少个税？'
    };
  };

  B['payroll-vouchers'] = function (data, meta) {
    var runs = (data.payrollRuns && data.payrollRuns.runs) || [];
    var conclusion = '每个员工每月 3 张凭证：① 计提工资（借 管理费用 / 成本，贷 应付职工薪酬）② 发放工资（借 应付职工薪酬，贷 银行存款、其他应付款—社保 / 个税等）③ 单位承担社保（借 管理费用—社保，贷 应付职工薪酬 / 银行存款）。';
    if (!runs.length) conclusion = '本期还没有工资运行（runs=[]）；导入工资表后，系统会给每个员工生成 3 张提案：计提工资 / 发放工资 / 单位社保。整组确认后才入账。' + conclusion;
    else conclusion = '本期有 ' + runs.length + ' 条工资运行，每条对应 3 张凭证（计提工资 / 发放工资 / 单位社保）；当前状态：' + runs.map(function (r) { return E(r.employee_name || '') + ' ' + E(r.status || ''); }).join('、') + '。';
    var basis = runs.length ? '<ul class="ans-list">' + runs.slice(0, 4).map(function (r) { return li(E(r.employee_name || '') + '：应发 ' + F(r.gross_cents || 0) + ' · 个人社保 ' + F(r.personal_social_cents || 0) + ' · 单位社保 ' + F(r.unit_social_cents || 0) + ' · 个税 ' + F(r.iit_cents || 0) + ' · 实发 ' + F(r.net_cents || 0) + ' · status=' + E(r.status || '') + '。'); }).join('') + '</ul>' : '<ul class="ans-list">' + li('/api/payroll/runs?period=' + meta.period + ' → runs.length = 0。') + li('工资页提示：每个员工 3 张凭证：计提工资 / 发放工资 / 单位社保 · 可整组确认。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/inbox/payroll', '去资料收集处理工资 →', true) + linkBtn('#/inbox/proposals', '去确认提案 →'),
      sources: '/api/payroll/runs?period=' + meta.period + '（runs[]：gross_cents / personal_social_cents / unit_social_cents / iit_cents / net_cents / status）',
      aiQuestion: '工资这 3 张凭证是什么？为什么每个员工是 3 张？'
    };
  };

  B['payroll-iit'] = function (data, meta) {
    var runs = (data.payrollRuns && data.payrollRuns.runs) || [], emps = (data.employees && data.employees.employees) || [];
    var r = runs[0] || null, emp = emps[0] || null;
    var conclusion = r ? ('本期 ' + (r.employee_name || '') + ' 的个税 ' + F(r.iit_cents || 0) + '（工资运行 iit_cents）；个税按累计预扣法算：年初到本月累计收入减累计扣除后查预扣率表，再减去之前月份已预扣的税。') : '本期还没有工资运行，所以还没有个税数字；导入工资表后系统会按累计预扣法计算（工资 5,000、扣除后应纳税所得额为 0 时，本期个税通常是 0，但仍要按期申报）。';
    var basis = '<ul class="ans-list">' + (r ? li('字段：gross_cents=' + Number(r.gross_cents || 0) + '，personal_social_cents=' + Number(r.personal_social_cents || 0) + '，iit_cents=' + Number(r.iit_cents || 0) + '，net_cents=' + Number(r.net_cents || 0) + '。') : li('runs.length = 0；员工数 = ' + emps.length + (emp ? '（' + E(emp.name) + '，应发 ' + F(emp.gross_cents || 0) + '，专项附加扣除 ' + F(emp.special_deduction_cents || 0) + '/月）' : '') + '。')) + li('个税起征点：5,000 元/月减除费用，再减个人社保和专项附加扣除；按月累计预扣。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/payroll', '去工资页 →', true) + whyBtn('payroll-deduction', '专项附加扣除怎么填？'),
      sources: '/api/payroll/runs?period=' + meta.period + '（iit_cents）；/api/employees',
      aiQuestion: '工资要交多少个税？为什么是 ' + (r ? F(r.iit_cents || 0) : '0') + '？'
    };
  };

  B['social-base'] = function (data, meta) {
    var emps = (data.employees && data.employees.employees) || [], emp = emps[0] || null;
    var conclusion = '社保缴费基数是计算社保缴费的工资基数，一般按上年度月平均工资核定，并受当地缴费基数上下限限制；本账套按「社保缴费工资」算单位和个人社保，不一定等于应发工资。';
    var basis = '<ul class="ans-list">' + (emp ? li(E(emp.name) + '：应发工资 ' + F(emp.gross_cents || 0) + '，社保缴费工资 ' + F(emp.declared_wage_cents || 0) + '，专项附加扣除 ' + F(emp.special_deduction_cents || 0) + '/月，' + (emp.deep_hukou ? '深户' : '非深户') + '。') : li('接口没有返回员工数据。')) + li('字段：/api/employees → employees[].declared_wage_cents（社保缴费工资）。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/payroll', '去工资页 →', true),
      sources: '/api/employees（declared_wage_cents / gross_cents）',
      aiQuestion: '社保缴费基数是什么？我们按哪个数交社保？'
    };
  };

  B['ledger-read'] = function (data, meta) {
    var vs = (data.vouchers && data.vouchers.vouchers) || [];
    var allPeriods = /^#\/ledger\/all/.test(location.hash || '');
    var posted = vs.filter(function (v) { return v.status === 'posted'; }).length;
    var reversed = vs.filter(function (v) { return v.status === 'reversed'; }).length;
    var conclusion = vs.length ? ((allPeriods ? '全部期间' : '本期') + '共 ' + vs.length + ' 张凭证（已过账 ' + posted + '，已冲销 ' + reversed + '）。每行是：日期、凭证号、摘要、科目与账户、金额、状态；点一行看借贷分录和依据。') : ('本期还没有凭证（vouchers.length = 0）。最新已过账凭证日是 ' + (dDataThrough(data.dashboard) || '—') + '；可以切到「全部期间」看历史凭证。');
    var basis = '<ul class="ans-list">' + li('取数：' + (allPeriods ? '/api/vouchers?limit=500' : '/api/vouchers?period=' + meta.period + '&limit=500') + ' → vouchers.length = ' + vs.length + '。') + (vs.length ? li('最新一张：' + E(vs[0].no || '') + ' · ' + E(vs[0].date || '') + ' · ' + E(vs[0].summary || '') + ' · ' + E(vs[0].status || '') + '。') : li('dashboard.voucher_count = ' + (dVoucherCount(data.dashboard) == null ? '—' : dVoucherCount(data.dashboard)) + '；data_through = ' + E(dDataThrough(data.dashboard) || '—') + '。')) + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn(allPeriods ? '#/ledger' : '#/ledger/all', allPeriods ? '只看本期 →' : '看全部期间 →') + whyBtn('ledger-immutable', '为什么凭证不能改？'),
      sources: '/api/vouchers（vouchers[]：no / date / summary / status）；/api/dashboard?period=' + meta.period + '（voucher_count / data_through）',
      aiQuestion: '这些凭证怎么看？每列是什么意思？'
    };
  };

  B['ledger-immutable'] = function (data, meta) {
    var d = data.dashboard || {};
    var conclusion = '已过账的凭证是会计档案，不能改：改数会破坏审计链。录错了只能「冲销 + 更正」：生成一张借贷互换的冲销凭证，原凭证保留并标为已冲销，再补一张正确凭证。';
    var basis = '<ul class="ans-list">' + li('dashboard.posted_count = ' + Number(d.posted_count || 0) + '（全账套已过账），reversed_count = ' + Number(d.reversed_count || 0) + '（已冲销）；本期 voucher_count = ' + (dVoucherCount(d) == null ? '—' : dVoucherCount(d)) + '。') + li('审计日志哈希链可在设置页查看（/api/events）。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/ledger', '去账本 →', true),
      sources: '/api/dashboard?period=' + meta.period + '（posted_count / reversed_count / voucher_count）；/api/events',
      aiQuestion: '为什么凭证不能改？录错了怎么办？'
    };
  };

  B['assets-depreciation'] = function (data, meta) {
    var assets = (data.assets && data.assets.assets) || [];
    var totalMonthly = assets.reduce(function (s, a) { return s + Number(a.monthly_depreciation_cents || 0); }, 0);
    var conclusion = '固定资产折旧按直线法：当月新增的资产从次月起计提，月折旧 =（原值 − 净残值）÷ 使用月数，最后一个月补差。当前有 ' + assets.length + ' 项固定资产卡片，月折旧合计 ' + F(totalMonthly) + '。';
    var basis = assets.length ? '<ul class="ans-list">' + assets.slice(0, 6).map(function (a) { return li('<b>' + E(a.name || '') + '</b> · 原值 ' + F(a.original_cost_cents || 0) + ' · 月折旧 ' + F(a.monthly_depreciation_cents || 0) + ' · 累计折旧 ' + F(a.accumulated_cents || 0) + ' · 净值 ' + F(a.remaining_cents || 0) + ' · ' + (a.status === 'depreciated' ? '已提完' : '使用中')); }).join('') + '</ul>' : '<ul class="ans-list">' + li('/api/assets → assets.length = 0（还没有固定资产卡片）。') + li('点「生成本期折旧提案」只会生成提案，要到资料收集确认后才入账。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/assets', '去资产页 →', true),
      sources: '/api/assets（assets[]：original_cost_cents / monthly_depreciation_cents / accumulated_cents / remaining_cents）',
      aiQuestion: '固定资产折旧怎么算？这个月要提多少？'
    };
  };

  B['assets-prepaid'] = function (data, meta) {
    var items = (data.prepaid && data.prepaid.items) || [];
    var conclusion = '待摊费用 = 一次付了多个月的钱（如一年域名费、半年房租），按受益月份平均摊到各月，而不是一次全记成当月费用。当前有 ' + items.length + ' 项待摊费用。';
    var basis = items.length ? '<ul class="ans-list">' + items.slice(0, 6).map(function (p) { return li('<b>' + E(p.name || '') + '</b> · ' + E(p.start_period || '') + ' 起 ' + Number(p.months || 0) + ' 个月 · 总额 ' + F(p.total_cents || 0) + ' · 月摊销 ' + F(p.monthly_cents || 0) + ' · 已摊 ' + F(p.amortized_cents || 0) + ' · 剩余 ' + F(p.remaining_cents || 0) + ' · ' + Number(p.posted_months || 0) + '/' + Number(p.months || 0) + ' 期'); }).join('') + '</ul>' : '<ul class="ans-list">' + li('/api/prepaid → items.length = 0（没有待摊费用项目）。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/assets', '去资产页 →', true),
      sources: '/api/prepaid（items[]：total_cents / monthly_cents / amortized_cents / remaining_cents / posted_months）',
      aiQuestion: '待摊费用是什么？我们的待摊费用还剩多少没摊？'
    };
  };

  B['assets-rd'] = function (data, meta) {
    var rd = data.rd || {};
    var conclusion = '研发支出辅助账是把本期研发相关的人工、费用等归集起来，用来备查和享受研发费用加计扣除；本页只归集辅助账，不自动计算加计扣除额。';
    var basis = '<ul class="ans-list">' + li('本期归集总额 ' + F(rd.total_cents || 0) + '；研发支出（4301）' + F(rd.rd_cost_cents || 0) + '；费用化（5602.10）' + F(rd.expensed_cents || 0) + '；entries = ' + ((rd.entries || []).length) + ' 条。') + (rd.note ? li(E(rd.note)) : '') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/assets', '去资产页看研发支出 →', true),
      sources: '/api/rd?period=' + meta.period + '（total_cents / rd_cost_cents / expensed_cents / entries / note）',
      aiQuestion: '研发支出是什么？本期的研发支出辅助账归集了多少？'
    };
  };

  B['settings-taxpayer'] = function (data, meta) {
    var boot = state.boot || {}, c = boot.company || {};
    var conclusion = '小规模纳税人是增值税纳税人的一种：年应征增值税销售额不超过 500 万元，按简易计税方法纳税。本账套按小规模纳税人记账' + (c.region ? '（' + c.region + '）' : '') + '。';
    var basis = '<ul class="ans-list">' + li('bootstrap.company.taxpayer_type = ' + E(c.taxpayer_type || '—') + '；company.name = ' + E(c.name || '—') + '。') + li('小规模增值税按季申报；季度销售额不超过 30 万元时，普票和未开票收入免征增值税，专票部分按 1% 缴。') + li('有销售额时免税也要如实申报销售额，不是「零申报」。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/tax', '去税务页看估算 →', true) + linkBtn('#/settings', '去设置页 →'),
      sources: '/api/bootstrap（company.taxpayer_type / company.name / company.region）；/api/policies',
      aiQuestion: '小规模纳税人是什么意思？我们公司属于小规模纳税人吗？'
    };
  };

  B['settings-backup'] = function (data, meta) {
    var boot = state.boot || {}, c = boot.company || {};
    var conclusion = '账套数据保存在这台电脑上（服务端本地 SQLite 数据库，默认 data/ai-ledger.db），不是云端；设置页可以「立即备份」「导出 JSON / Beancount / CSV」，备份列表里可恢复。';
    var basis = '<ul class="ans-list">' + li('公司：' + E(c.name || '—') + '；账套期间：' + E(meta.period) + '。') + li('恢复前系统会自动再做一份 pre-restore 备份；备份 = 一致性 DB 快照 + manifest（sha256 / 计数 / 审计链）。') + li('设置页的「审计日志」有哈希链完整性标记。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/settings', '去设置页 →', true),
      sources: '/api/bootstrap（company）；设置页 /api/backups、/api/events（备份 / 审计日志）',
      aiQuestion: '数据存在哪里？怎么备份和恢复？'
    };
  };

  B['settings-dsh'] = function (data, meta) {
    var connected = isDshConnected();
    var conclusion = 'DSH 操作员是账房的 AI 对话代理（可以多轮追问、查政策、调用账房工具）；本抽屉的确定性解释不依赖它。' + (connected ? '当前已连接。' : '当前未连接；未连接时「继续问 AI」会提示暂不可用，但这里仍可看确定性解释与政策原文。');
    var basis = '<ul class="ans-list">' + li('连接状态：Dsh.connected = ' + connected + '（也可看 /api/dsh/status）。') + li('对话页的 AI 只读问答，不直接写账；入账、结账仍需你在页面上确认。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/chat', '去对话页 →') + linkBtn('#/settings', '去设置页 →'),
      sources: '/api/dsh/status（connected）；static/dsh.js（Dsh.connected）',
      aiQuestion: 'DSH 操作员是什么？它和「问账房」有什么区别？'
    };
  };

  B['chat-diff'] = function (data, meta) {
    var conclusion = '「问账房」是随页解释层：先用确定性 API 的数字把这一页讲清楚，不跳页、不调模型；「对话」页是 DSH 操作员，可以多轮追问、查政策、调用账房工具。复杂问题点「继续问 AI」，会带着当前页 / 期间 / 数据截至日跳到对话页。';
    var basis = '<ul class="ans-list">' + li('当前上下文：view=' + E(meta.view) + '，period=' + E(meta.period) + '，data_through=' + E(state.data_through || '—') + '。') + li('「继续问 AI」把 {view, period, focus, data_through} 传给 DSH；回答规则要求数字只来自 API、合计以 tax_due_cents 为准、不得把有销售额的免税说成零申报。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/chat', '去对话页 →', true),
      sources: '当前上下文：Assistant.currentContext()；/api/dsh/status；static/dsh.js（DshChat）',
      aiQuestion: '「问账房」和对话页有什么区别？我什么时候该点「继续问 AI」？'
    };
  };

  B['chat-context'] = function (data, meta) {
    var ctx = currentContext();
    var conclusion = '会。点「继续问 AI」时会把当前上下文传给 DSH：页面 ' + (VIEW_LABELS[ctx.view] || ctx.view) + '、账套期间 ' + ctx.period + '（' + periodLabel(ctx.period) + '）、数据截至 ' + (ctx.data_through || '—') + '。';
    var basis = '<ul class="ans-list">' + li('ctx = { view: "' + E(ctx.view) + '", period: "' + E(ctx.period) + '", focus: ' + E(ctx.focus && ctx.focus.label ? ctx.focus.label : '') + ', data_through: ' + (ctx.data_through ? '"' + E(ctx.data_through) + '"' : 'null') + ' }。') + li('回答规则（写进 prompt）：数字只来自账房工具 API；合计以 tax_due_cents 为准；有销售额不得称「零申报」；先结论后依据（政策文号）再下一步；只读不写账。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/chat', '去对话页 →'),
      sources: 'Assistant.currentContext()（view / period / focus / data_through）；DshChat.askWithContext 的上下文前缀',
      aiQuestion: '现在问 AI 会带 ' + periodLabel(meta.period) + ' 的账期吗？'
    };
  };

  B['chat-estimate'] = function (data, meta) {
    var conclusion = 'AI 回答是解释，不是申报表：税额来自账房按已录入数据做的估算（tax_components 五项），数字只来自确定性 API，不自行加总；报税前要以电子税务局申报表和政策原文为准。';
    var basis = '<ul class="ans-list">' + li('当前期间 ' + E(meta.period) + '，数据截至 ' + E(state.data_through || '—') + '（最新已过账凭证日）。') + li('固定结构：一句话结论 → 依据（API 数字 / 科目 / 凭证 / 政策文号）→ 下一步 →「估算，不等于申报表」。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/tax', '去税务页核对估算 →', true),
      sources: '/api/tax/summary（tax_components / tax_due_cents）；/api/policies',
      aiQuestion: 'AI 的回答为什么只能当估算？报税前还要核对什么？'
    };
  };

  B['__guide'] = function (data, meta) {
    var view = meta.view, d = data.dashboard || {}, st = data.statements || {}, is = st.income_statement || {};
    var ts = taxSnapshot(data), cs = closeSnapshot(data), od = overdueList(data);
    var conclusion, basis;
    var next = linkBtn('#/today', '回今天页 →');
    if (view === 'today') {
      conclusion = '今天页先看 3 张卡：账上还有（时点数）、这个月赚了多少（本月净利润）、本季估算应缴（季度估算）。下面依次是逾期 / 合规事项、待你决定的提案、每日简报和最近入账。';
      basis = '<ul class="ans-list">' +
        li('账上还有 ' + F(d.cash_cents || 0) + ' = 库存现金 1001 + 银行存款 1002 + 其他货币资金 1012（cash_breakdown）；数据截至 ' + E(dDataThrough(d) || '—') + '。') +
        li('这个月赚了多少：' + (dHasActivity(d) ? '净利润 ' + F(is.net_profit_cents != null ? is.net_profit_cents : d.month_profit_cents) + '（有 ' + (dVoucherCount(d) == null ? '—' : dVoucherCount(d)) + ' 张已过账凭证）。' : '本月还没有记账（voucher_count = ' + (dVoucherCount(d) == null ? '—' : dVoucherCount(d)) + '），数字位显示「暂无数据」，不是赚了 0。')) +
        li('本季估算应缴 ' + F(ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum)) + ' = tax_components 五项之和；估算，不等于申报表。') +
        li(od.length ? '「' + od.length + ' 项已逾期」在页面顶部，逾期义务不随账期切换消失。' : '当前没有逾期义务。') +
        '</ul>';
      next = linkBtn('#/tax', '去税务页 →') + linkBtn('#/close', '去月结 →') + linkBtn('#/inbox', '去资料收集 →');
    } else if (view === 'tax') {
      conclusion = '税务页先看大数字：本季（' + (ts.quarter || '') + '）估算应缴 = 5 个分项之和（增值税、城建税、教育费附加及地方教育附加、企业所得税、印花税）。下面「本月要做的事」按截止日排，逾期项置顶标红；「上期回执」是已完成的历史义务。';
      basis = '<ul class="ans-list">' +
        li('本季估算应缴 ' + F(ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum)) + '；分项：' + (ts.list.length ? ts.list.map(function (c) { return E(c.label || c.key) + ' ' + F(c.cents); }).join('；') : '接口未返回') + '。') +
        li('本季销售额 ' + F((data.tax || {}).sales_cents || 0) + '；有销售额时免税也要如实申报销售额，不是「零申报」。') +
        li(od.length ? '当前有 ' + od.length + ' 项逾期义务（最早 ' + E(od[0].due_at) + '）。' : '当前没有逾期义务。') +
        '</ul>';
      next = linkBtn('#/today', '回今天页 →') + whyBtn('tax', '税怎么算的？');
    } else if (view === 'close') {
      conclusion = '月结页从上到下看清单：✓ 通过 / ! 未完成（blockers）/ — 不适用（na，不阻塞，比如没导入银行流水）。只有 can_close=true（没有 ! 项）时「一键结账」才能点；结账后期间锁定。';
      basis = '<ul class="ans-list">' + (cs ? cs.items.map(function (it) { return li((it.state === 'ok' ? '✓' : it.state === 'fail' ? '!' : '—') + ' ' + E(it.title) + '（' + E(it.state) + '）：' + E(it.detail || '')); }).join('') : li('接口未返回结账清单。')) + li('当前：status=' + E(cs ? cs.status : '—') + '，can_close=' + (cs ? cs.canClose : '—') + '，blockers=' + (cs ? cs.blockers.length : '—') + '。') + '</ul>';
      next = linkBtn('#/today', '回今天页 →') + linkBtn('#/tax', '去税务页 →');
    } else if (view === 'reports') {
      conclusion = '报表页顶部是本月净利润和本年累计；下面 4 个标签：利润表（会小企 02 表口径）、资产负债表、试算平衡、现金流量表。本月没有凭证时各科目都是 0，这是「空账期」不是「没有盈利」。';
      basis = '<ul class="ans-list">' +
        li('本月净利润 ' + F(is.net_profit_cents || 0) + '；营业收入 ' + F(is.operating_revenue_cents || 0) + '；营业成本 ' + F(is.operating_cost_cents || 0) + '；管理费用 ' + F(is.admin_expense_cents || 0) + '。') +
        li('dashboard.has_activity = ' + (typeof d.has_activity === 'boolean' ? d.has_activity : '未返回') + '，voucher_count = ' + (dVoucherCount(d) == null ? '—' : dVoucherCount(d)) + '，data_through = ' + E(dDataThrough(d) || '—') + '。') +
        li('试算平衡：' + ((st.trial_balance || {}).balanced ? '✓ 平衡' : '✗ 不平衡') + '；资产负债表：' + ((st.balance_sheet || {}).balanced ? '✓ 平衡' : '✗ 不平衡') + '。') +
        '</ul>';
      next = linkBtn('#/ledger', '去账本看凭证 →') + whyBtn('reports-zero', '为什么全是 0？');
    } else if (view === 'payroll') {
      var runs = (data.payrollRuns && data.payrollRuns.runs) || [], emps = (data.employees && data.employees.employees) || [];
      conclusion = '工资页：先看「本期工资运行」（每个员工 3 张凭证：计提工资 / 发放工资 / 单位社保）；「员工」表里的应发工资、社保缴费工资、专项附加扣除是计算个税和社保的依据。导入工资表（CSV）后先生成提案，确认后才入账。';
      basis = '<ul class="ans-list">' + li('本期工资运行 ' + runs.length + ' 条；员工 ' + emps.length + ' 人。') + (emps[0] ? li(E(emps[0].name) + '：应发 ' + F(emps[0].gross_cents || 0) + ' · 社保缴费工资 ' + F(emps[0].declared_wage_cents || 0) + ' · 专项附加扣除 ' + F(emps[0].special_deduction_cents || 0) + '/月。') : '') + li('每个员工每月 3 张凭证：计提工资 / 发放工资 / 单位社保；整组确认后才入账。') + '</ul>';
      next = linkBtn('#/inbox/proposals', '去资料收集确认提案 →') + whyBtn('payroll-vouchers', '这 3 张凭证是什么？');
    } else if (view === 'inbox') {
      var invs = invoiceList(data), props = proposalList(data);
      var open = props.filter(function (p) { return ['ready', 'needs_info', 'risky', 'blocked'].indexOf(p.status) >= 0; });
      conclusion = '资料收集是发票、银行流水、工资三样月度资料进入账本的第一站：拖入或上传后自动识别分流；生成提案后需你点「确认入账」才生成凭证。';
      basis = '<ul class="ans-list">' + li('当前发票 ' + invs.length + ' 张；待确认提案 ' + open.length + ' 个；dashboard.pending_count = ' + Number(d.pending_count || 0) + '。') + li('已过账不可改；错了只能冲销 + 更正。') + '</ul>';
      next = linkBtn('#/inbox', '去资料收集 →') + whyBtn('invoice-why-not', '为什么还不能入账？');
    } else if (view === 'ledger') {
      var vs = (data.vouchers && data.vouchers.vouchers) || [];
      conclusion = '账本页每一行是一张凭证：日期、凭证号、摘要、科目与账户、金额、状态；点一行看借贷分录和依据。已过账不可改；错了只能冲销 + 更正。';
      basis = '<ul class="ans-list">' + li('当前列表 ' + vs.length + ' 张（已过账 ' + vs.filter(function (v) { return v.status === 'posted'; }).length + '，已冲销 ' + vs.filter(function (v) { return v.status === 'reversed'; }).length + '）。') + li('最新已过账凭证日（dashboard.data_through）= ' + E(dDataThrough(d) || '—') + '。') + '</ul>';
      next = linkBtn('#/ledger/all', '看全部期间 →') + whyBtn('ledger-immutable', '为什么凭证不能改？');
    } else if (view === 'bank') {
      var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
      var bankItem = null; if (cs) cs.items.forEach(function (it) { if (it.code === 'bank') bankItem = it; });
      conclusion = '银行页：先导入银行流水（CSV / JSON / XLSX），系统按金额 / 日期 / 方向自动匹配凭证；没匹配上的显示「待匹配」；「余额调节表」用来核对未达账项。没导入流水时月结的银行对账显示「—」，不是 ✓。';
      basis = '<ul class="ans-list">' + li('银行账户 ' + accounts.length + ' 个；银行对账 state = ' + E(bankItem ? bankItem.state : '—') + '（' + E(bankItem ? bankItem.detail || '' : '') + '）。') + li('流水笔数 ' + String((cs ? cs.summary : {}).bank_transaction_count == null ? '—' : cs.summary.bank_transaction_count) + '；未匹配 ' + String((cs ? cs.summary : {}).bank_unmatched_count == null ? '—' : cs.summary.bank_unmatched_count) + '。') + '</ul>';
      next = linkBtn('#/today', '回今天页 →') + whyBtn('bank', '银行对账怎么看？');
    } else if (view === 'assets') {
      var assets = (data.assets && data.assets.assets) || [], prepaid = (data.prepaid && data.prepaid.items) || [];
      conclusion = '资产页有三块：固定资产卡片（直线法，当月增加次月起计提）、待摊费用（按受益期平均摊销）、研发支出辅助账。点「生成本期折旧 / 摊销提案」只是生成提案，要到资料收集确认后才入账。';
      basis = '<ul class="ans-list">' + li('固定资产卡片 ' + assets.length + ' 项；待摊费用 ' + prepaid.length + ' 项；本期研发支出归集 ' + F((data.rd || {}).total_cents || 0) + '。') + li('折旧 / 摊销都要先生成提案，确认后才入账。') + '</ul>';
      next = linkBtn('#/inbox/proposals', '去资料收集确认提案 →') + whyBtn('assets-depreciation', '折旧怎么算？');
    } else if (view === 'settings') {
      var c = (state.boot || {}).company || {};
      conclusion = '设置页：公司档案、DSH 操作员连接状态、科目表、政策库、备份 / 恢复 / 导出、审计日志。日常不用改；备份可在「立即备份」生成快照。';
      basis = '<ul class="ans-list">' + li('公司：' + E(c.name || '—') + '；纳税人身份：' + E(c.taxpayer_type || '—') + '；会计准则：' + E(c.accounting_standard || c.standard || '小企业会计准则') + '。') + li('DSH 连接：' + isDshConnected() + '；备份 / 审计日志由 /api/backups、/api/events 提供。') + '</ul>';
      next = linkBtn('#/today', '回今天页 →');
    } else if (view === 'chat') {
      conclusion = '对话页是 DSH 操作员，可以多轮追问、查政策、调用账房工具；「问账房」抽屉是随页的确定性解释层，先用 /api/* 的数字把这一页讲清楚，需要追问再点「继续问 AI」。';
      basis = '<ul class="ans-list">' + li('当前上下文：period=' + E(meta.period) + '，data_through=' + E(state.data_through || '—') + '，DSH 连接=' + isDshConnected() + '。') + li('「继续问 AI」会把 {view, period, focus, data_through} 带进新会话的 prompt。') + '</ul>';
      next = linkBtn('#/today', '回今天页 →');
    } else {
      conclusion = '这页是「' + (VIEW_LABELS[view] || view) + '」。点下面的问题，我用当前账套的确定性接口数字解释。';
      basis = '<ul class="ans-list">' + li('账套期间：' + E(periodLabel(meta.period)) + '；数据截至 ' + E(dDataThrough(d) || '—') + '。') + '</ul>';
      next = linkBtn('#/today', '回今天页 →');
    }
    return {
      conclusion: conclusion, basis: basis, next: next,
      sources: '本页确定性接口：/api/dashboard、/api/tax/summary、/api/close/checklist、/api/statements、/api/obligations、/api/policies（按页面另有 /api/invoices、/api/vouchers、/api/bank/accounts、/api/payroll/runs、/api/assets 等）',
      aiQuestion: '这页怎么看？请用这页的数字说明每个区块是什么意思。'
    };
  };

  B['ytd-profit'] = function (data, meta) {
    var st = data.statements || {}, is = st.income_statement || {};
    var net = Number(is.net_profit_cents || 0), ytd = Number(st.ytd_net_profit_cents || 0);
    var conclusion = '「本月净利润」只算 ' + periodLabel(meta.period) + ' 这一个月（' + F(net) + '）；「本年累计净利润」是年初到本月底的累计（' + F(ytd) + '）。';
    var basis = '<ul class="ans-list">' + li('本月：statements.income_statement.net_profit_cents = ' + net + '。') + li('本年累计：statements.ytd_net_profit_cents = ' + ytd + '。') + li('本月没有凭证时本月净利润是 0，但本年累计仍反映 1–11 月已入账的累计数。') + '</ul>';
    return {
      conclusion: conclusion, basis: basis,
      next: linkBtn('#/reports', '去报表看利润表 →', true),
      sources: '/api/statements?period=' + meta.period + '（income_statement.net_profit_cents / ytd_net_profit_cents）',
      aiQuestion: '「本年累计净利润」和本月净利润有什么区别？'
    };
  };

  /* ───────────────────────── 每页 3–4 个由本页数据生成的问题 ───────────────────────── */
  function buildQuestions(view, data, period) {
    var d = data.dashboard || {};
    var ts = taxSnapshot(data), cs = closeSnapshot(data), od = overdueList(data);
    var st = data.statements || {}, is = st.income_statement || {};
    var pl = periodLabel(period);
    var out = [];
    var add = function (key, label) { out.push({ key: key, label: label }); };

    if (view === 'today') {
      var hasAct = dHasActivity(d);
      add('profit', hasAct ? ('这个月利润 ' + F(is.net_profit_cents != null ? is.net_profit_cents : d.month_profit_cents) + ' 是怎么算的？') : '为什么这个月利润是 0？');
      add('three-numbers', '这 3 个数字怎么算的？');
      add('next', '我接下来要做什么？' + (od.length ? '（' + od.length + ' 项已逾期）' : ''));
      if (od.length) add('overdue', '哪几项逾期了？');
      else if (Number(d.pending_count || 0) > 0) add('proposal', '这 ' + d.pending_count + ' 个待确认提案是什么？');
      else add('cash', '账上还有 ' + F(d.cash_cents || 0) + ' 是怎么来的？');
    } else if (view === 'tax') {
      var dueShow = ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum);
      add('tax', ts.consistent === false ? ('为什么分项合计 ' + F(ts.sum) + ' 和接口合计对不上？') : ('为什么是 ' + F(dueShow) + '？'));
      var stampC = null; ts.list.forEach(function (c) { if (c.key === 'stamp') stampC = c; });
      add('stamp', '印花税呢？' + (stampC ? '（' + F(stampC.cents) + '）' : ''));
      add('overdue', od.length ? ('哪几项逾期了？（' + od.length + ' 项）') : '有逾期义务吗？');
      add(hasShareholderLoan(data) ? 'shareholder' : 'close', hasShareholderLoan(data) ? '股东借款清理是什么？' : '现在能结账吗？');
    } else if (view === 'close') {
      var bankItem = null;
      if (cs) cs.items.forEach(function (it) { if (it.code === 'bank') bankItem = it; });
      var bst = bankItem ? bankItem.state : 'na';
      add('bank', bst === 'na' ? '为什么银行对账是 —？' : (bst === 'ok' ? '为什么银行对账是 ✓？' : '银行对账为什么没通过？'));
      add('close', '现在能结账吗？' + (cs && cs.canClose ? '（可以结账）' : (cs && cs.blockers.length ? '（还差 ' + cs.blockers.length + ' 项）' : '')));
      add('close-after', '结账后会怎样？');
      add(cs && cs.blockers.length ? 'next' : 'profit', cs && cs.blockers.length ? ('还有哪 ' + cs.blockers.length + ' 项没完成？') : '月结后利润是多少？');
    } else if (view === 'reports') {
      var hasAct2 = dHasActivity(d);
      add('reports-zero', hasAct2 ? ('这个月净利润 ' + F(is.net_profit_cents || 0) + ' 是怎么算的？') : '这个月为什么全是 0？');
      add('admin-expense', '管理费用是什么？' + (Number(is.admin_expense_cents || 0) ? '（本月 ' + F(is.admin_expense_cents) + '）' : ''));
      add('trial-balance', '试算平衡是什么？');
      add('ytd-profit', '「本年累计净利润」和本月净利润有什么区别？');
    } else if (view === 'payroll') {
      var runs = (data.payrollRuns && data.payrollRuns.runs) || [];
      var emps = (data.employees && data.employees.employees) || [];
      var emp = emps[0] || null;
      add('payroll-deduction', '专项附加扣除怎么填？' + (emp ? '（当前 ' + F(emp.special_deduction_cents || 0) + '/月）' : ''));
      add('payroll-vouchers', runs.length ? ('这 ' + (runs.length * 3) + ' 张凭证是什么？') : '这 3 张凭证是什么？');
      add('social-base', '社保缴费基数是什么？' + (emp ? '（' + F(emp.declared_wage_cents || 0) + '）' : ''));
      add('payroll-iit', runs.length ? ('工资 ' + F(runs[0].gross_cents || 0) + ' 要交多少个税？') : '工资要交多少个税？');
    } else if (view === 'inbox') {
      var invs = invoiceList(data);
      var props = proposalList(data);
      var open = props.filter(function (p) { return ['ready', 'needs_info', 'risky', 'blocked'].indexOf(p.status) >= 0; });
      add('receipt', invs.length ? ('这张发票怎么记？（' + (invs[0].seller || '') + ' · ' + F(invs[0].total_cents || 0) + '）') : '资料收集里还没有发票，怎么开始？');
      add('invoice-why-not', '为什么还不能入账？');
      add('proposal', '待确认提案是什么？' + (open.length ? '（' + open.length + ' 个）' : ''));
      add('invoice-verify', '发票查验是什么？');
    } else if (view === 'ledger') {
      var vs = (data.vouchers && data.vouchers.vouchers) || [];
      add('ledger-read', vs.length ? ('这 ' + vs.length + ' 张凭证怎么看？') : '这个期间还没有凭证，怎么看账本？');
      add('ledger-immutable', '为什么凭证不能改？');
      add('trial-balance', '试算平衡是什么？');
      add('cash', '账上还有 ' + F(d.cash_cents || 0) + ' 和这些凭证是什么关系？');
    } else if (view === 'bank') {
      var accounts = (data.bankAccounts && data.bankAccounts.accounts) || [];
      var bi = null; if (cs) cs.items.forEach(function (it) { if (it.code === 'bank') bi = it; });
      add('bank', bi && bi.state === 'na' ? '为什么银行对账是 —？' : '银行对账怎么才算对上了？');
      add('bank-reconcile', '未达账项是什么？');
      add('bank-import', accounts.length ? ('这 ' + accounts.length + ' 个账户怎么导入流水？') : '银行流水怎么导入？');
      var acctTotal = accounts.reduce(function (s, a) { return s + Number(a.ledger_balance_cents || 0); }, 0);
      add('bank-balance', '银行账面余额 ' + F(acctTotal) + ' 怎么来的？');
    } else if (view === 'assets') {
      var assets = (data.assets && data.assets.assets) || [];
      var pre = (data.prepaid && data.prepaid.items) || [];
      add('assets-depreciation', assets.length ? ('这 ' + assets.length + ' 项固定资产怎么计提折旧？') : '固定资产折旧怎么算？');
      add('assets-prepaid', pre.length ? ('这 ' + pre.length + ' 项待摊费用怎么摊？') : '待摊费用是什么？');
      add('assets-rd', '研发支出是什么？');
      add('ledger-immutable', '为什么折旧 / 摊销要先生成提案？');
    } else if (view === 'settings') {
      add('settings-taxpayer', '小规模纳税人是什么意思？');
      add('settings-backup', '数据存在哪里、怎么备份？');
      add('settings-dsh', 'DSH 操作员是什么？');
      add('ledger-immutable', '凭证为什么不能改？');
    } else if (view === 'chat') {
      add('chat-diff', '「问账房」和对话页有什么区别？');
      add('chat-context', '现在问 AI 会带 ' + pl + ' 的账期吗？');
      add('chat-estimate', 'AI 的回答为什么只能当估算？');
      add('profit', '这个月利润是多少？');
    } else {
      add('cash', '账上还有 ' + F(d.cash_cents || 0) + ' 是怎么来的？');
      add('profit', '这个月利润怎么算的？');
      add('tax', '本季估算应缴 ' + F(ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum)) + ' 是什么？');
      add('close', '现在能结账吗？');
    }
    return out.slice(0, 4);
  }

  function buildAnswer(key, data, meta) {
    var fn = B[key];
    if (typeof fn !== 'function') return null;
    var a = fn(data, meta);
    if (!a) return null;
    return {
      key: key, label: '',
      conclusion: a.conclusion || '', warn: a.warn || '', basis: a.basis || '',
      next: a.next || '', sources: a.sources || '', aiQuestion: a.aiQuestion || ''
    };
  }

  function fallbackAnswer(label, question) {
    var qs = state.questions && state.questions.length ? state.questions : [];
    return {
      key: '__fallback', label: label || question || '你的问题',
      conclusion: '这个问题我暂时不能只用确定性接口回答。我可以先给你这页的几个确定性问题，或者把问题带着当前上下文交给 AI。',
      warn: '',
      basis: qs.length ? '<ul class="ans-list">' + qs.map(function (q) { return li(E(q.label)); }).join('') + '</ul>' : '',
      next: linkBtn('#/today', '回今天页 →'),
      sources: '未匹配到确定性解释；当前上下文 view=' + E(state.view) + '，period=' + E(state.period) + '。',
      aiQuestion: question || label || ''
    };
  }

  function matchTopic(s) {
    var t = String(s || '');
    if (/为什么.*[¥￥]?\s*0/.test(t)) {
      if (state.view === 'tax') return 'tax';
      if (state.view === 'reports') return 'reports-zero';
      if (state.view === 'close') return 'close';
      return 'profit';
    }
    if (/印花税/.test(t)) return 'stamp';
    if (/股东借款|股东.*借/.test(t)) return 'shareholder';
    if (/逾期|过期/.test(t)) return 'overdue';
    if (/结账后|月结后/.test(t)) return 'close-after';
    if (/能结账|可以结账|月结|结账/.test(t)) return 'close';
    if (/银行对账|银行/.test(t)) return 'bank';
    if (/发票|收件|回执|入账/.test(t)) return 'receipt';
    if (/管理费用/.test(t)) return 'admin-expense';
    if (/试算平衡/.test(t)) return 'trial-balance';
    if (/利润|赚/.test(t)) return 'profit';
    if (/现金|账上还有|余额/.test(t)) return 'cash';
    if (/工资|专项附加|社保|个税/.test(t)) return 'payroll-deduction';
    if (/凭证|账本/.test(t)) return 'ledger-read';
    if (/折旧|计提|固定资产/.test(t)) return 'assets-depreciation';
    if (/待摊/.test(t)) return 'assets-prepaid';
    if (/税/.test(t)) return 'tax';
    return null;
  }

  function showAnswer(key, label, opts) {
    opts = opts || {};
    var meta = { view: state.view, period: state.period };
    var a = buildAnswer(key, state.data, meta);
    if (!a) a = fallbackAnswer(label, label);
    a.label = label || opts.label || a.label || key;
    state.answer = a;
    state.focus = opts.focus || { kind: 'question', value: key, label: a.label };
    if (!state.isOpen) { state.isOpen = true; openDrawerDom(); }
    renderDrawer();
    scanSoon();
    scrollBodyTop();
    var c = state.el && state.el.body ? state.el.body.querySelector('.ans-conclusion') : null;
    if (c) { try { c.focus({ preventScroll: true }); } catch (e) {} }
    ensureTopicData(key, state.period).then(function (changed) {
      if (!changed || !state.isOpen || !state.answer || state.answer.key !== key) return;
      var rebuilt = buildAnswer(key, state.data, { view: state.view, period: state.period });
      if (rebuilt) { rebuilt.label = state.answer.label; state.answer = rebuilt; renderDrawer(); scanSoon(); }
    });
  }

  function askSuggested(key) {
    var q = null;
    (state.questions || []).forEach(function (x) { if (x.key === key) q = x; });
    if (!q) return;
    showAnswer(key, q.label, { focus: { kind: 'question', value: key, label: q.label } });
  }

  function askQuestionString(str) {
    var found = null;
    (state.questions || []).forEach(function (q) { if (q.key === str || q.label === str) found = q; });
    if (!found) {
      var s = String(str).replace(/\s+/g, '');
      (state.questions || []).forEach(function (q) {
        if (found) return;
        var l = q.label.replace(/\s+/g, '');
        if (l.indexOf(s) >= 0 || s.indexOf(l) >= 0) found = q;
      });
    }
    if (found) { askSuggested(found.key); return; }
    var key = matchTopic(str);
    if (key && B[key]) { showAnswer(key, str, { focus: { kind: 'question', value: key, label: str } }); return; }
    var a = fallbackAnswer(str, str);
    state.answer = a;
    state.focus = { kind: 'question', value: 'custom', label: str };
    renderDrawer(); scanSoon(); scrollBodyTop();
  }

  /* ───────────────────────── 继续问 AI（P2b 前端） ───────────────────────── */
  function buildContextPrompt(question, ctx) {
    var f = ctx.focus || {};
    var label = VIEW_LABELS[ctx.view] || ctx.view;
    return [
      '[账房上下文]',
      '- 当前页面：' + label + '（view=' + ctx.view + '）',
      '- 账套期间：' + ctx.period + '（' + periodLabel(ctx.period) + '）',
      '- 数据截至：' + (ctx.data_through || '未知（接口未返回 data_through）') + '（最新已过账凭证日）',
      '- 聚焦：' + (f.label || '') + '（kind=' + (f.kind || 'page') + ', value=' + (f.value || '') + '）',
      '[回答规则]',
      '1. 数字只来自账房工具 API（dashboard / tax summary / obligations / close checklist / statements / policies），不自行估算或加总；合计以 tax_due_cents 为准，分项以 tax_components 为准，对不上就明确说「数据不一致」并拒绝下结论。',
      '2. 有销售额（普票/未开票）时即使免征增值税，也必须如实申报销售额，不得称为「零申报」。',
      '3. 固定结构：先一句话结论，再列依据（API 字段、科目、凭证号/日期、政策文号与官方链接），再给下一步；结尾注明「估算，不等于申报表」。',
      '4. 只读问答，不修改账本；需要办理时指引用户在页面上确认。',
      '5. 用简体中文，面向不懂会计的老板，先人话、再数字。',
      '【用户的问题】',
      question
    ].join('\n');
  }

  function continueAskAI(question, focusOverride) {
    var q = String(question || '').trim();
    if (!q) return Promise.resolve();
    return checkDshConnected().then(function (connected) {
      var DC = getDshChat();
      if (!connected || !DC) { toastMsg(AI_UNAVAILABLE); return null; }
      var ctx = currentContext();
      if (focusOverride) ctx.focus = focusOverride;
      hideBubble(false);
      try {
        if (typeof DC.askWithContext === 'function') {
          close(false);
          return Promise.resolve(DC.askWithContext(q, ctx)).then(function (res) {
            if (res && !/^#\/chat/.test(location.hash || '')) { try { location.hash = '#/chat'; } catch (e) {} }
            return res || null;
          }, function (e) { toastMsg((e && e.message) ? e.message : AI_UNAVAILABLE); return null; });
        }
        var prompt = buildContextPrompt(q, ctx);
        close(false);
        return Promise.resolve(DC.newSession()).then(function (id) {
          if (!id) return null;
          return Promise.resolve(DC.sendPrompt(prompt)).then(function () { return true; });
        }, function (e) { toastMsg((e && e.message) ? e.message : AI_UNAVAILABLE); return null; });
      } catch (e) { toastMsg((e && e.message) ? e.message : AI_UNAVAILABLE); return null; }
    });
  }

  var DISCLAIMER = '估算，不等于申报表。';

  function contextChipText() {
    var v = state.view, p = state.period;
    var base = (VIEW_LABELS[v] || v) + ' · ' + periodLabel(p);
    var data = state.data || {};
    var d = data.dashboard || {};
    var key = '';
    if (v === 'today') {
      key = '账上还有 ' + F(d.cash_cents || 0);
    } else if (v === 'tax') {
      var ts = taxSnapshot(data);
      if (ts.list.length) key = '本季估算应缴 ' + F(ts.consistent === false ? ts.sum : (ts.due != null ? ts.due : ts.sum)) + (ts.consistent === false ? '（合计待核对）' : '');
    } else if (v === 'close') {
      var cs = closeSnapshot(data);
      if (cs) key = cs.status === 'closed' ? '已结账' : (cs.canClose ? '可以结账' : ('还不能结账 · 还差 ' + cs.blockers.length + ' 项'));
    } else if (v === 'reports') {
      var st = data.statements || {}, is = st.income_statement || {};
      key = dHasActivity(d) ? ('本月净利润 ' + F(is.net_profit_cents || 0)) : '本月还没有凭证';
    } else if (v === 'payroll') {
      var runs = (data.payrollRuns && data.payrollRuns.runs) || [];
      var emps = (data.employees && data.employees.employees) || [];
      key = runs.length ? ('本期 ' + runs.length + ' 条工资运行') : ('员工 ' + emps.length + ' 人');
    } else if (v === 'inbox') {
      var invs = invoiceList(data), props = proposalList(data);
      var open = props.filter(function (x) { return ['ready', 'needs_info', 'risky', 'blocked'].indexOf(x.status) >= 0; });
      key = invs.length + ' 张发票 · ' + open.length + ' 个待确认';
    } else if (v === 'ledger') {
      var vs = (data.vouchers && data.vouchers.vouchers) || [];
      key = '本期 ' + vs.length + ' 张凭证';
    } else if (v === 'bank') {
      var accs = (data.bankAccounts && data.bankAccounts.accounts) || [];
      var tot = accs.reduce(function (s, a) { return s + Number(a.ledger_balance_cents || 0); }, 0);
      var um = accs.reduce(function (s, a) { return s + Number(a.unmatched_count || 0); }, 0);
      key = '账面余额 ' + F(tot) + ' · 未匹配 ' + um + ' 笔';
    } else if (v === 'assets') {
      var as = (data.assets && data.assets.assets) || [], pre = (data.prepaid && data.prepaid.items) || [];
      key = as.length + ' 项资产 · ' + pre.length + ' 项待摊';
    } else if (v === 'settings') {
      key = (state.boot && state.boot.company && state.boot.company.taxpayer_type === 'small_scale') ? '小规模纳税人' : '';
    } else if (v === 'chat') {
      key = isDshConnected() ? 'DSH 已连接' : 'DSH 未连接';
    }
    return key ? (base + ' · ' + key) : base;
  }

  function renderHeader() {
    if (!state.el) return;
    var chip = state.el.chip, meta = state.el.meta;
    if (chip) { chip.textContent = contextChipText(); chip.title = '当前页 · 账套期间 · 关键数字（数据来自当前页的确定性接口）'; }
    if (meta) {
      if (state.loading && !(state.data && state.data.dashboard)) meta.textContent = '正在读取数据…';
      else meta.textContent = '数据截至 ' + (state.data_through || '—（接口未返回 data_through）') + '（最新已过账凭证日） · 读取于 ' + nowText();
    }
  }

  function renderAnswerHtml(a) {
    var through = state.data_through ? (state.data_through + '（最新已过账凭证日）') : '—（接口未返回 data_through）';
    return '<div class="assistant-asked">' + E(a.label || '') + '</div>' +
      '<div class="assistant-answer" data-answer-key="' + E(a.key || '') + '">' +
      '<div class="ans-conclusion" tabindex="-1">' + (a.conclusion || '') + '</div>' +
      (a.warn || '') +
      '<section class="ans-sec"><div class="ans-h">依据</div>' + (a.basis || '') + '</section>' +
      '<section class="ans-sec"><div class="ans-h">下一步</div><div class="ans-next">' + (a.next || '') + '</div></section>' +
      '<div class="ans-disclaimer"><span>' + DISCLAIMER + '</span><button type="button" class="assistant-ai-btn" data-assistant-ai="1">继续问 AI →</button></div>' +
      '<div class="ans-source">来源：' + (a.sources || '') + ' · 数据截至 ' + E(through) + '</div>' +
      '</div>';
  }

  function renderDrawer() {
    if (!state.el) return;
    renderHeader();
    var body = state.el.body;
    if (!body) return;
    var html = '';
    if (state.loading) {
      html = '<div class="assistant-loading">正在读取这页的数据…</div>';
    } else if (state.loadError && !(state.data && state.data.dashboard)) {
      html = '<div class="assistant-error">读取失败：' + E(state.loadError) + '<div class="mt12"><button type="button" class="assistant-link" data-assistant-retry="1">重试</button></div></div>';
    } else {
      if (state.answer) {
        html += renderAnswerHtml(state.answer);
      } else {
        html += '<div class="assistant-intro">我是账房里的解释层。点下面的问题，我直接用这页的确定性接口数字回答，不跳页、不调模型；想多聊再点回答里的「继续问 AI」。</div>';
      }
      html += '<div class="assistant-q-title">' + (state.answer ? '这页还能问' : '这页可以问') + '</div>';
      html += '<div class="assistant-q-list">' + (state.questions || []).map(function (q) {
        var active = state.answer && state.answer.key === q.key ? ' active' : '';
        return '<button type="button" class="assistant-q' + active + '" data-assistant-q="' + E(q.key) + '">' + E(q.label) + '</button>';
      }).join('') + '</div>';
      html += '<div class="assistant-foot">回答只用当前账套的确定性接口（/api/dashboard、/api/tax/summary、/api/close/checklist、/api/statements 等）拼装，不写账、不调用模型；需要多轮追问再点「继续问 AI」。</div>';
    }
    body.innerHTML = html;
  }

  function scrollBodyTop() { if (state.el && state.el.body) state.el.body.scrollTop = 0; }

  /* ───────────────────────── 取数 / 刷新 ───────────────────────── */
  function ensureBoot() {
    if (state.boot && state.boot.period) return Promise.resolve(state.boot);
    if (state.bootPromise) return state.bootPromise;
    state.bootPromise = safeJ('/api/bootstrap').then(function (r) {
      state.bootPromise = null;
      if (r.ok && r.data) { state.boot = r.data; return state.boot; }
      return state.boot || null;
    });
    return state.bootPromise;
  }

  function getPolicies() {
    if (Array.isArray(state.policies)) return Promise.resolve(state.policies);
    if (state.policiesPromise) return state.policiesPromise;
    state.policiesPromise = safeJ('/api/policies').then(function (r) {
      state.policiesPromise = null;
      if (r.ok && r.data && Array.isArray(r.data.policies)) { state.policies = r.data.policies; return state.policies; }
      return [];
    });
    return state.policiesPromise;
  }

  function cachedFor(key, period) {
    var S = getS();
    if (!S) return null;
    if (key === 'dashboard' && S.dashboard && S.dashboard.period === period) return S.dashboard;
    if (key === 'tax' && S.tax && S.tax.period === period) return S.tax;
    if (key === 'close' && S.closeChecklist && S.closeChecklist.period === period) return S.closeChecklist;
    if (key === 'statements' && S.statements && S.statements.period === period) return S.statements;
    return null;
  }

  function urlsFor(view, period) {
    var q = enc(period);
    var allLedger = /^#\/ledger\/all/.test(location.hash || '');
    var urls = { dashboard: '/api/dashboard?period=' + q };
    if (view === 'today') {
      urls.tax = '/api/tax/summary?period=' + q;
      urls.obligations = '/api/obligations?period=' + q;
      urls.vouchersLatest = '/api/vouchers?limit=5';
    } else if (view === 'tax') {
      urls.tax = '/api/tax/summary?period=' + q;
      urls.obligations = '/api/obligations?period=' + q;
    } else if (view === 'close') {
      urls.close = '/api/close/checklist?period=' + q;
      urls.statements = '/api/statements?period=' + q;
    } else if (view === 'reports') {
      urls.statements = '/api/statements?period=' + q;
    } else if (view === 'inbox') {
      urls.invoices = '/api/invoices';
      urls.proposals = '/api/proposals';
    } else if (view === 'bank') {
      urls.bankAccounts = '/api/bank/accounts';
    } else if (view === 'ledger') {
      urls.vouchers = allLedger ? '/api/vouchers?limit=500' : '/api/vouchers?period=' + q + '&limit=500';
      urls.vouchersLatest = '/api/vouchers?limit=5';
    } else if (view === 'payroll') {
      urls.payrollRuns = '/api/payroll/runs?period=' + q;
      urls.employees = '/api/employees';
    } else if (view === 'assets') {
      urls.assets = '/api/assets';
      urls.prepaid = '/api/prepaid';
      urls.rd = '/api/rd?period=' + q;
    }
    return urls;
  }

  function loadBundle(view, period) {
    var urls = urlsFor(view, period);
    var data = {};
    var fetchKeys = [];
    Object.keys(urls).forEach(function (k) {
      var cached = cachedFor(k, period);
      if (cached) { data[k] = cached; data[k + '_error'] = null; }
      else fetchKeys.push(k);
    });
    var polP = (view === 'tax' || view === 'today' || view === 'settings') ? getPolicies() : Promise.resolve(state.policies || []);
    return Promise.all(fetchKeys.map(function (k) { return safeJ(urls[k]); })).then(function (results) {
      fetchKeys.forEach(function (k, i) {
        data[k] = results[i].ok ? results[i].data : null;
        data[k + '_error'] = results[i].ok ? null : results[i].error;
      });
      return polP.then(function (pols) { data.policies = { policies: pols || [] }; return data; });
    });
  }

  function ensureTopicData(key, period) {
    var q = enc(period);
    var need = {};
    if (key === 'cash' || key === 'profit' || key === 'reports-zero' || key === 'three-numbers') {
      need.statements = '/api/statements?period=' + q;
      need.vouchersLatest = '/api/vouchers?limit=5';
    } else if (key === 'tax' || key === 'overdue' || key === 'zero-filing') {
      need.tax = '/api/tax/summary?period=' + q;
      need.obligations = '/api/obligations?period=' + q;
    } else if (key === 'close') {
      need.close = '/api/close/checklist?period=' + q;
      need.statements = '/api/statements?period=' + q;
    } else if (key === 'bank') {
      need.bankAccounts = '/api/bank/accounts';
    } else if (key === 'receipt') {
      need.invoices = '/api/invoices';
      need.proposals = '/api/proposals';
    }
    var cur = state.data || {};
    var missing = Object.keys(need).filter(function (k) { return !cur[k]; });
    var needPol = (key === 'tax' || key === 'overdue' || key === 'zero-filing') && !Array.isArray(state.policies);
    if (!missing.length && !needPol) return Promise.resolve(false);
    var polP = needPol ? getPolicies() : Promise.resolve(null);
    return Promise.all(missing.map(function (k) { return safeJ(need[k]); })).then(function (results) {
      var changed = false;
      missing.forEach(function (k, i) {
        if (results[i].ok && results[i].data) { cur[k] = results[i].data; cur[k + '_error'] = null; changed = true; }
      });
      return polP.then(function (pols) {
        if (pols) { cur.policies = { policies: pols }; changed = true; }
        state.data = cur;
        return changed;
      });
    });
  }

  function refreshFull() {
    var seq = ++state.fullSeq;
    var view = state.view, period = state.period;
    state.loading = true; state.loadError = '';
    if (state.isOpen) renderDrawer();
    return loadBundle(view, period).then(function (data) {
      if (seq !== state.fullSeq) return false;
      state.data = data;
      var d = data.dashboard || null;
      state.data_through = d && d.data_through != null ? d.data_through : null;
      state.loading = false;
      if (!d && data.dashboard_error) state.loadError = data.dashboard_error;
      state.questions = buildQuestions(view, data, period);
      if (state.answer && state.answer.key && state.answer.key !== '__fallback') {
        var rebuilt = buildAnswer(state.answer.key, data, { view: view, period: period });
        if (rebuilt) { rebuilt.label = state.answer.label; state.answer = rebuilt; }
      }
      if (state.isOpen) { renderDrawer(); scanSoon(); }
      return true;
    }, function (e) {
      if (seq !== state.fullSeq) return false;
      state.loading = false;
      state.loadError = (e && e.message) ? e.message : String(e);
      if (state.isOpen) renderDrawer();
      return false;
    });
  }

  function refreshLight() {
    if (state.isOpen) return Promise.resolve();
    var seq = ++state.lightSeq;
    var period = state.period;
    return safeJ('/api/dashboard?period=' + enc(period)).then(function (r) {
      if (seq !== state.lightSeq || state.isOpen) return;
      if (r.ok && r.data) {
        state.data = Object.assign({}, state.data || {}, { dashboard: r.data, dashboard_error: null });
        state.data_through = r.data.data_through != null ? r.data.data_through : null;
      }
    });
  }

  function syncWithRoute() {
    var v = pageView(), p = pagePeriod();
    var changed = (v !== state.baseView || p !== state.basePeriod);
    state.baseView = v; state.basePeriod = p;
    if (changed) {
      state.overridePeriod = null;
      state.answer = null;
      state.view = v; state.period = p;
      state.focus = defaultFocus(v);
      if (state.isOpen) renderDrawer();
    } else if (!state.isOpen && !state.overridePeriod) {
      state.view = v; state.period = p;
    }
    if (state.isOpen) return refreshFull();
    return refreshLight();
  }

  function scheduleSync(delay) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncTimer = null; syncWithRoute(); }, delay == null ? 60 : delay);
  }

  /* ───────────────────────── 打开 / 关闭 / 对外 API ───────────────────────── */
  function openDrawerDom() {
    var el = state.el; if (!el) return;
    state.lastFocusEl = document.activeElement;
    el.mask.classList.add('open'); el.mask.setAttribute('aria-hidden', 'false');
    el.drawer.classList.add('open'); el.drawer.setAttribute('aria-hidden', 'false');
    document.body.classList.add('assistant-open');
    el.fab.setAttribute('aria-expanded', 'true');
    setTimeout(function () {
      try { el.close.focus({ preventScroll: true }); } catch (e) { try { el.close.focus(); } catch (e2) {} }
    }, 30);
  }

  function close(restoreFocus) {
    if (!state.isOpen) return;
    state.isOpen = false;
    hideBubble(false);
    state.overridePeriod = null;
    state.answer = null;
    state.focus = defaultFocus(pageView());
    var el = state.el; if (!el) return;
    el.mask.classList.remove('open'); el.mask.setAttribute('aria-hidden', 'true');
    el.drawer.classList.remove('open'); el.drawer.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('assistant-open');
    el.fab.setAttribute('aria-expanded', 'false');
    if (restoreFocus !== false) {
      var f = state.lastFocusEl; state.lastFocusEl = null;
      if (f && f.isConnected && typeof f.focus === 'function') { try { f.focus({ preventScroll: true }); } catch (e) {} }
      else { try { el.fab.focus({ preventScroll: true }); } catch (e) {} }
    }
  }

  function open(question) {
    ensureInit();
    clearTimeout(syncTimer);
    state.baseView = pageView(); state.basePeriod = pagePeriod();
    state.view = state.baseView;
    state.period = state.overridePeriod || state.basePeriod;
    state.focus = defaultFocus(state.view);
    state.answer = null;
    if (!state.isOpen) { state.isOpen = true; openDrawerDom(); }
    return refreshFull().then(function () {
      if (!state.isOpen) return;
      if (question != null && String(question).trim()) askQuestionString(String(question).trim());
      else renderDrawer();
    });
  }

  function why(topic, opts) {
    ensureInit();
    opts = opts || {};
    clearTimeout(syncTimer);
    var pageV = pageView(), pageP = pagePeriod();
    state.baseView = pageV; state.basePeriod = pageP;
    state.view = pageV;
    var wantP = opts.period && /^\d{4}-\d{2}$/.test(String(opts.period)) ? String(opts.period) : null;
    state.overridePeriod = (wantP && wantP !== pageP) ? wantP : null;
    state.period = state.overridePeriod || pageP;
    state.answer = null;
    var key = WHY_TOPICS[topic] || topic;
    var focus = opts.focus || { kind: 'why', value: topic, label: WHY_LABELS[topic] || String(topic) };
    state.focus = focus;
    if (!state.isOpen) { state.isOpen = true; openDrawerDom(); }
    return refreshFull().then(function () {
      if (!state.isOpen) return;
      var label = WHY_LABELS[topic] || (B[key] ? '为什么' : String(topic));
      showAnswer(key, label, { focus: focus });
    });
  }

  function onRoute(view) {
    ensureInit();
    if (view === 'chat' && state.isOpen) close(false);
    scheduleSync(30);
  }

  function showGuide() {
    if (state.loading) return;
    showAnswer('__guide', '这页怎么看', { focus: { kind: 'guide', value: state.view, label: '这页怎么看' } });
  }

  /* ───────────────────────── DOM 骨架 ───────────────────────── */
  function buildDom() {
    var fab = document.createElement('button');
    fab.type = 'button'; fab.id = 'assistant-fab'; fab.className = 'assistant-fab';
    fab.setAttribute('aria-label', '问账房');
    fab.setAttribute('title', '问账房 · 解释这页的数字（只用确定性接口）');
    fab.setAttribute('aria-controls', 'assistant-drawer');
    fab.setAttribute('aria-expanded', 'false');
    fab.innerHTML = '<span class="assistant-fab-ico" aria-hidden="true">问</span><span class="assistant-fab-txt">问账房</span>';
    document.body.appendChild(fab);

    var mask = document.createElement('div');
    mask.id = 'assistant-mask'; mask.className = 'assistant-mask';
    mask.setAttribute('aria-hidden', 'true');
    document.body.appendChild(mask);

    var drawer = document.createElement('aside');
    drawer.id = 'assistant-drawer'; drawer.className = 'assistant-drawer';
    drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-labelledby', 'assistant-title');
    drawer.setAttribute('aria-hidden', 'true'); drawer.setAttribute('tabindex', '-1');
    drawer.innerHTML =
      '<header class="assistant-head">' +
        '<div class="assistant-head-row">' +
          '<div class="assistant-title" id="assistant-title"><span class="assistant-mark" aria-hidden="true">账</span>问账房</div>' +
          '<button type="button" class="assistant-close" id="assistant-close" aria-label="关闭问账房" title="关闭（Esc）">×</button>' +
        '</div>' +
        '<div class="assistant-chip" id="assistant-chip" role="status" aria-live="polite">正在读取…</div>' +
        '<div class="assistant-meta" id="assistant-meta">数据截至 —</div>' +
        '<div class="assistant-head-tools">' +
          '<button type="button" class="assistant-guide-btn" id="assistant-guide-btn">这页怎么看</button>' +
          '<span class="assistant-hint">只读 · 数字来自接口</span>' +
        '</div>' +
      '</header>' +
      '<div class="assistant-body" id="assistant-body"></div>';
    document.body.appendChild(drawer);

    var pop = document.createElement('div');
    pop.id = 'glossary-pop'; pop.className = 'glossary-pop'; pop.hidden = true;
    pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', '术语释义');
    document.body.appendChild(pop);

    state.el = {
      fab: fab, mask: mask, drawer: drawer,
      close: drawer.querySelector('#assistant-close'),
      chip: drawer.querySelector('#assistant-chip'),
      meta: drawer.querySelector('#assistant-meta'),
      body: drawer.querySelector('#assistant-body'),
      guide: drawer.querySelector('#assistant-guide-btn'),
      pop: pop
    };
  }

  function isModalOpen() { var mr = document.getElementById('modal-root'); return !!(mr && mr.innerHTML.trim()); }
  function isPopoverOpen() { return !!document.querySelector('.popover'); }

  function trapFocus(e) {
    var drawer = state.el && state.el.drawer; if (!drawer) return;
    var nodes = Array.prototype.slice.call(drawer.querySelectorAll('a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])'));
    nodes = nodes.filter(function (el) { return el.offsetParent !== null || el === document.activeElement; });
    if (!nodes.length) return;
    var first = nodes[0], last = nodes[nodes.length - 1], active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !drawer.contains(active)) { e.preventDefault(); last.focus(); }
    } else if (active === last || !drawer.contains(active)) {
      e.preventDefault(); first.focus();
    }
  }

  function attachListeners() {
    var el = state.el;
    el.fab.addEventListener('click', function () { if (state.isOpen) close(); else open(); });
    el.close.addEventListener('click', function () { close(); });
    el.mask.addEventListener('click', function () { close(); });
    el.guide.addEventListener('click', function () { showGuide(); });

    el.drawer.addEventListener('click', function (e) {
      var t = e.target; if (!t || !t.closest) return;
      var q = t.closest('[data-assistant-q]');
      if (q) { askSuggested(q.getAttribute('data-assistant-q')); return; }
      var ai = t.closest('[data-assistant-ai]');
      if (ai) { if (state.answer) continueAskAI(state.answer.aiQuestion || state.answer.label, null); return; }
      var w = t.closest('[data-why]');
      if (w) { why(w.getAttribute('data-why'), { period: state.period }); return; }
      var retry = t.closest('[data-assistant-retry]');
      if (retry) { refreshFull(); return; }
      var a = t.closest('a[href]');
      if (a) {
        var href = a.getAttribute('href') || '';
        if (href.indexOf('#/') === 0) close(false);
      }
    });

    el.pop.addEventListener('click', function (e) {
      var t = e.target; if (!t || !t.closest) return;
      if (t.closest('[data-glossary-close]')) { hideBubble(true); return; }
      var ai = t.closest('[data-glossary-ai]');
      if (ai) {
        var term = state.bubbleTerm || '';
        hideBubble(false);
        continueAskAI('「' + term + '」是什么意思？请结合我的账套解释。', { kind: 'glossary', value: term, label: term });
      }
    });

    // 术语点击：捕获阶段拦住，避免触发行 / 表格上的 data-act（不破坏原有事件委托）
    document.addEventListener('click', function (e) {
      var t = e.target; if (!t || !t.closest) return;
      var term = t.closest('.term');
      if (!term) return;
      e.preventDefault(); e.stopPropagation();
      showBubble(term);
    }, true);

    document.addEventListener('keydown', function (e) {
      var t = e.target;
      if (t && t.classList && t.classList.contains('term') && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault(); e.stopPropagation(); showBubble(t); return;
      }
      if (e.key === 'Escape') {
        if (state.bubbleOpen) { e.preventDefault(); e.stopPropagation(); hideBubble(true); return; }
        if (!state.isOpen) return;
        if (isModalOpen() || isPopoverOpen()) return; // 让 app.js 先关 modal / popover
        e.preventDefault(); e.stopPropagation(); close(); return;
      }
      if (e.key === 'Tab' && state.isOpen && !state.bubbleOpen && !isModalOpen()) trapFocus(e);
    }, true);

    document.addEventListener('pointerdown', function (e) {
      if (!state.bubbleOpen) return;
      var t = e.target;
      if (t && t.closest && (t.closest('.glossary-pop') || t.closest('.term'))) return;
      hideBubble(false);
    }, true);

    // 滚动 / 缩放时让气泡跟随术语（点击时浏览器 scrollIntoView 也会触发 scroll，不能直接关掉气泡）
    window.addEventListener('scroll', function () { if (state.bubbleOpen) repositionBubble(); }, true);
    window.addEventListener('resize', function () { if (state.bubbleOpen) repositionBubble(); });
    window.addEventListener('hashchange', function () { scheduleSync(20); });
  }

  /* ───────────────────────── 术语扫描（MutationObserver + 防抖） ───────────────────────── */
  function ensureTermIndex() {
    var g = getGlossary();
    var keys = Object.keys(g).filter(function (k) { var e = g[k]; return e && (typeof e === 'string' || e.def || e.short); });
    if (state.termIndex && state.termCount === keys.length) return;
    var index = {};
    keys.forEach(function (k) { index[normKey(k)] = k; });
    keys.sort(function (a, b) { return b.length - a.length; });
    var src = keys.map(function (k) { return escapeRe(k).replace(/\s+/g, '\\s*'); }).join('|');
    state.termIndex = index; state.termCount = keys.length;
    if (!src) { state.termRe = null; state.termTest = null; return; }
    state.termRe = new RegExp('(' + src + ')', 'g');
    state.termTest = new RegExp('(' + src + ')');
  }

  function wrapTextNode(node) {
    ensureTermIndex();
    if (!state.termRe) return;
    var text = node.nodeValue || '';
    var re = state.termRe; re.lastIndex = 0;
    var m, last = 0, frag = null;
    while ((m = re.exec(text)) !== null) {
      if (!m[0].length) { re.lastIndex++; continue; }
      if (!frag) frag = document.createDocumentFragment();
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      var key = state.termIndex[normKey(m[0])] || m[0];
      var span = document.createElement('span');
      span.className = 'term';
      span.setAttribute('data-term', key);
      span.setAttribute('tabindex', '0');
      span.setAttribute('role', 'button');
      span.setAttribute('aria-expanded', 'false');
      span.setAttribute('title', '点击查看释义');
      span.textContent = m[0];
      frag.appendChild(span);
      last = m.index + m[0].length;
    }
    if (!frag) return;
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }

  function inChatMode() {
    return pageView() === 'chat' || (document.body && document.body.classList && document.body.classList.contains('chat-mode'));
  }

  function scanRoot(root) {
    if (!root) return;
    if (root.nodeType === 9) root = root.body;
    if (!root || root.nodeType !== 1) return;
    if (root.id === 'view' && inChatMode()) return;
    ensureTermIndex();
    if (!state.termTest) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var t = node.nodeValue;
        if (!t || !t.trim()) return NodeFilter.FILTER_REJECT;
        var p = node.parentElement;
        if (!p || (p.closest && p.closest(TERM_SKIP_SELECTOR))) return NodeFilter.FILTER_REJECT;
        state.termTest.lastIndex = 0;
        return state.termTest.test(t) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [], n;
    while ((n = walker.nextNode())) nodes.push(n);
    for (var i = 0; i < nodes.length; i++) wrapTextNode(nodes[i]);
  }

  function observeNow() {
    if (!observer) return;
    observer.disconnect();
    if (!inChatMode()) {
      var v = document.getElementById('view');
      if (v) observer.observe(v, { childList: true, subtree: true, characterData: true });
    }
    if (state.el && state.el.body) observer.observe(state.el.body, { childList: true, subtree: true, characterData: true });
  }

  function observeDom() {
    if (!window.MutationObserver) return;
    if (!observer) {
      observer = new MutationObserver(function () {
        scanSoon();
        if (pageView() !== state.baseView || pagePeriod() !== state.basePeriod) scheduleSync(80);
      });
    }
    observeNow();
  }

  function doScanSafe() {
    if (observer) observer.disconnect();
    if (!inChatMode()) scanRoot(document.getElementById('view'));
    if (state.el && state.el.body) scanRoot(state.el.body);
    observeNow();
    if (pageView() !== state.baseView || pagePeriod() !== state.basePeriod) scheduleSync(80);
  }

  function scanSoon() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(function () { scanTimer = null; doScanSafe(); }, 120);
  }

  function scan(root) {
    ensureInit();
    if (observer) observer.disconnect();
    if (root) scanRoot(root);
    else {
      scanRoot(document.getElementById('view'));
      if (state.el && state.el.body) scanRoot(state.el.body);
    }
    observeNow();
  }

  /* ───────────────────────── 术语气泡 ───────────────────────── */
  function positionBubble(span) {
    var pop = state.el.pop;
    var r = span.getBoundingClientRect();
    var vw = window.innerWidth, vh = window.innerHeight;
    var pw = pop.offsetWidth, ph = pop.offsetHeight;
    var left = Math.min(Math.max(8, r.left), Math.max(8, vw - pw - 8));
    var top = r.bottom + 8;
    if (top + ph > vh - 8) {
      top = r.top - ph - 8;
      if (top < 8) top = Math.max(8, vh - ph - 8);
    }
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function repositionBubble() {
    if (!state.bubbleOpen) return;
    var sp = state.termSpan;
    if (!sp || !sp.isConnected) { hideBubble(false); return; }
    var r = sp.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) { hideBubble(false); return; }
    positionBubble(sp);
  }

  function showBubble(span) {
    if (!state.el || !span) return;
    var term = span.getAttribute('data-term') || span.textContent || '';
    var entry = lookupGlossary(term);
    if (!entry) return;
    if (state.bubbleOpen) hideBubble(false);
    state.termSpan = span; state.bubbleTerm = term;
    var pop = state.el.pop;
    pop.innerHTML = '<div class="glossary-pop-head"><b class="glossary-pop-term">' + E(term) + '</b>' +
      '<button type="button" class="glossary-pop-close" data-glossary-close="1" aria-label="关闭术语释义">×</button></div>' +
      '<div class="glossary-pop-def">' + E(entry.def || entry.short || '') + '</div>' +
      (entry.more ? '<div class="glossary-pop-more">' + E(entry.more) + '</div>' : '') +
      (entry.doc ? '<div class="glossary-pop-doc">依据：' + E(entry.doc) + '</div>' : '') +
      '<div class="glossary-pop-actions"><button type="button" class="assistant-ai-btn" data-glossary-ai="1">继续问 AI →</button><span class="glossary-pop-tag">词典释义</span></div>';
    pop.hidden = false;
    state.bubbleOpen = true;
    span.classList.add('term-active');
    span.setAttribute('aria-expanded', 'true');
    positionBubble(span);
  }

  function hideBubble(restoreFocus) {
    if (!state.bubbleOpen) return;
    var pop = state.el && state.el.pop;
    if (pop) pop.hidden = true;
    var sp = state.termSpan;
    if (sp) { sp.classList.remove('term-active'); sp.setAttribute('aria-expanded', 'false'); }
    state.bubbleOpen = false; state.termSpan = null; state.bubbleTerm = null;
    if (restoreFocus && sp && sp.isConnected) { try { sp.focus({ preventScroll: true }); } catch (e) {} }
  }

  /* ───────────────────────── 初始化 + 对外导出 ───────────────────────── */
  function ensureInit() {
    if (state.initialized) return;
    if (!document.body) return;
    state.initialized = true;
    buildDom();
    attachListeners();
    observeDom();
    state.baseView = pageView(); state.basePeriod = pagePeriod();
    state.view = state.baseView; state.period = state.basePeriod;
    state.focus = defaultFocus(state.view);
    ensureBoot().then(function () { scheduleSync(0); });
    scanSoon();
  }

  function resetForCompany() {
    try { close(false); } catch (e) {}
    state.boot = null;
    if (state.cache && typeof state.cache === 'object') state.cache = {};
    if (state.data && typeof state.data === 'object') state.data = {};
    if (state.fetchErrors && typeof state.fetchErrors === 'object') state.fetchErrors = {};
    state.lastAnswer = null;
  }

  window.Assistant = {
    __aiLedgerAssistant: true,
    open: open,
    close: close,
    why: why,
    onRoute: onRoute,
    scan: scan,
    currentContext: currentContext,
    showGuide: showGuide,
    resetForCompany: resetForCompany
  };

  if (document.body) ensureInit();
  else document.addEventListener('DOMContentLoaded', ensureInit);
})();

'use strict';

/* P3 税务工具前端（对账 / 跨境结算 / 回执库 / 义务指引 / 自动化脚本）
   由 static/index.html 在 app.js 之后引入；app.js 只提供挂载钩子（viewTax）、
   义务行「怎么做」按钮与 data-act="tt-*" 路由。金额一律「分」整数（*_cents），
   表单里用户输入的是「元」，用 toCents 换算。API 契约见 docs/18 §5。 */
(function(root){
  var TT = {
    period: '',
    reconciliations: [],
    settlements: [],
    receipts: [],
    flows: [],
    reconSeq: 0,
    settleSeq: 0,
    receiptSeq: 0,
    flowSeq: 0,
    busy: {}
  };

  /* ───────────────────────── 基础工具 ───────────────────────── */
  function esc(s){
    if (typeof root.esc === 'function') return root.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
    });
  }
  function fmt(cents){
    if (typeof root.fmt === 'function') return root.fmt(cents);
    var n = Number(cents || 0), neg = n < 0, a = Math.abs(n);
    var yuan = Math.floor(a / 100), fen = String(a % 100).padStart(2, '0');
    return (neg ? '-' : '') + '¥' + yuan.toLocaleString('en-US') + '.' + fen;
  }
  function api(path, opts){
    if (typeof root.api !== 'function') throw new Error('api 尚未就绪');
    return root.api(path, opts);
  }
  function toast(msg, kind){
    if (typeof root.toast === 'function') { root.toast(msg, kind); return; }
    if (kind === 'err') console.warn(msg);
  }
  function currentPeriod(){
    var S = root.S || {};
    return S.period || TT.period || '';
  }
  function $(sel){ return typeof document !== 'undefined' ? document.querySelector(sel) : null; }
  function val(sel){ var el = $(sel); return el ? String(el.value == null ? '' : el.value).trim() : ''; }
  function setVal(sel, v){ var el = $(sel); if (el) el.value = v == null ? '' : String(v); }
  function elById(id){ return typeof document !== 'undefined' ? document.getElementById(id) : null; }
  function tenantUrl(path){
    var S = root.S || {};
    if (S.companyId && String(path).indexOf('/api/') === 0) {
      return '/api/c/' + encodeURIComponent(S.companyId) + '/' + String(path).slice('/api/'.length);
    }
    return path;
  }
  function parseNumber(v){
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = String(v).replace(/[,\s¥￥$€₽]/g, '');
    if (s === '') return null;
    var n = Number(s);
    return isFinite(n) ? n : null;
  }
  function roundTo(n, digits){
    var p = Math.pow(10, digits);
    return Math.round((n + (n >= 0 ? 1 : -1) * Number.EPSILON) * p) / p;
  }
  function toCents(v){
    var n = parseNumber(v);
    if (n === null) return null;
    return Math.round((n + (n >= 0 ? 1 : -1) * Number.EPSILON) * 100);
  }
  function centsToYuanInput(cents){
    if (cents === null || cents === undefined || cents === '') return '';
    var n = Number(cents);
    if (!isFinite(n)) return '';
    return (n / 100).toFixed(2);
  }
  function warningText(w){
    if (w == null) return '';
    if (Array.isArray(w)) return w.map(function(x){ return String(x); }).filter(Boolean).join('；');
    if (typeof w === 'object') { try { return JSON.stringify(w); } catch(e) { return String(w); } }
    return String(w);
  }
  function safeHttpUrl(u){
    var s = String(u == null ? '' : u).trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }
  function guideStepText(h){
    if (h == null) return '';
    if (typeof h === 'string') return h;
    if (typeof h === 'object') {
      return String(h.text || h.label || h.desc || h.detail || h.step || h.title || JSON.stringify(h));
    }
    return String(h);
  }
  function platformName(x){
    var key = String(x && x.platform || '');
    if (x && x.platform_name) return x.platform_name;
    return { 'google-play': 'Google Play', 'rustore': 'RuStore', 'other': '其他平台' }[key] || key || '未知平台';
  }

  /* ───────────────────────── 纯函数（可单测） ───────────────────────── */
  function buildReconciliationPayload(input, period){
    input = input || {};
    var p = String(period == null ? '' : period).trim() || String(input.period == null ? '' : input.period).trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) return { ok: false, error: '期间格式应为 YYYY-MM' };
    var taxType = String(input.tax_type == null ? '' : input.tax_type).trim();
    if (!taxType) return { ok: false, error: '请填写税种（如 增值税 / 企业所得税）' };
    var plugin = toCents(input.plugin);
    if (plugin === null) return { ok: false, error: '请填写插件测算金额（元）' };
    var accountant = toCents(input.accountant);
    if (accountant === null) return { ok: false, error: '请填写代账申报金额（元）' };
    var payload = {
      period: p,
      tax_type: taxType,
      plugin_amount_cents: plugin,
      accountant_amount_cents: accountant,
      note: String(input.note == null ? '' : input.note).trim()
    };
    return { ok: true, payload: payload };
  }

  function buildSettlementPayload(input, defaultPeriod){
    input = input || {};
    var platform = String(input.platform == null ? '' : input.platform).trim();
    if (!platform) return { ok: false, error: '请选择平台' };
    var period = String(input.period == null ? '' : input.period).trim() || String(defaultPeriod == null ? '' : defaultPeriod).trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return { ok: false, error: '结算周期应为 YYYY-MM' };
    var currency = String(input.currency == null ? '' : input.currency).trim().toUpperCase();
    if (!currency) return { ok: false, error: '请填写币种（如 USD）' };
    if (currency.length > 8) return { ok: false, error: '币种代码过长' };
    var fx = parseNumber(input.fx_rate);
    if (fx === null || fx <= 0) return { ok: false, error: '请填写大于 0 的汇率（1 原币 = ? CNY）' };
    var gross = parseNumber(input.gross);
    if (gross === null || gross < 0) return { ok: false, error: '请填写正确的结算总额 gross' };
    var commission = (input.commission === '' || input.commission === null || input.commission === undefined) ? 0 : parseNumber(input.commission);
    if (commission === null || commission < 0) return { ok: false, error: '平台佣金格式不正确' };
    var tax = (input.tax === '' || input.tax === null || input.tax === undefined) ? 0 : parseNumber(input.tax);
    if (tax === null || tax < 0) return { ok: false, error: '代扣税格式不正确' };
    var payload = {
      platform: platform,
      period: period,
      currency: currency,
      fx_rate: roundTo(fx, 6),
      gross: roundTo(gross, 2),
      commission: roundTo(commission, 2),
      tax: roundTo(tax, 2)
    };
    if (input.net !== '' && input.net !== null && input.net !== undefined) {
      var net = parseNumber(input.net);
      if (net === null) return { ok: false, error: '净到账 net 格式不正确' };
      payload.net = roundTo(net, 2);
    }
    var note = String(input.note == null ? '' : input.note).trim();
    if (note) payload.note = note;
    return { ok: true, payload: payload };
  }

  function normalizeEntryLines(entry){
    if (!entry) return [];
    var raw = [];
    if (Array.isArray(entry)) raw = entry;
    else if (Array.isArray(entry.lines)) raw = entry.lines;
    else if (Array.isArray(entry.entries)) raw = entry.entries;
    else if (Array.isArray(entry.legs)) raw = entry.legs;
    return raw.map(function(l){
      if (!l || typeof l !== 'object') return null;
      var account = l.account != null ? String(l.account)
        : (l.account_code != null ? String(l.account_code) : (l.code != null ? String(l.code) : ''));
      var name = l.account_name || l.accountName || l.name || '';
      var d = l.debit_cents != null ? Number(l.debit_cents)
        : (l.debit != null ? toCents(l.debit) : 0);
      var c = l.credit_cents != null ? Number(l.credit_cents)
        : (l.credit != null ? toCents(l.credit) : 0);
      if (!isFinite(d)) d = 0;
      if (!isFinite(c)) c = 0;
      return { account: account, account_name: String(name), debit_cents: d, credit_cents: c, memo: String(l.memo || l.note || '') };
    }).filter(function(x){ return x && (x.account || x.debit_cents || x.credit_cents); });
  }

  function renderReconciliationList(list){
    list = Array.isArray(list) ? list : [];
    if (!list.length) return '<div class="tt-empty">本期还没有对账记录。填写下方表单保存第一条。</div>';
    return '<div class="tt-table-wrap"><table class="tt-table"><thead><tr>' +
      '<th>税种</th><th class="right">插件测算</th><th class="right">代账申报</th><th class="right">差额</th><th>说明</th><th></th>' +
      '</tr></thead><tbody>' + list.map(function(r){
        var diff = Number(r.diff_cents != null ? r.diff_cents : (Number(r.plugin_amount_cents || 0) - Number(r.accountant_amount_cents || 0)));
        var badge = diff === 0
          ? '<span class="badge jade">一致</span>'
          : '<span class="badge amber">有差异</span>';
        return '<tr>' +
          '<td><b>' + esc(r.tax_type || '') + '</b></td>' +
          '<td class="right num">' + fmt(r.plugin_amount_cents) + '</td>' +
          '<td class="right num">' + fmt(r.accountant_amount_cents) + '</td>' +
          '<td class="right num ' + (diff === 0 ? 'tt-diff-ok' : 'tt-diff-warn') + '">' + (diff > 0 ? '+' : '') + fmt(diff) + ' ' + badge + '</td>' +
          '<td class="tiny">' + esc(r.note || '') + '</td>' +
          '<td class="right"><div class="tt-row-actions">' +
            '<button type="button" class="btn sm" data-act="tt-recon-edit" data-id="' + esc(r.id) + '">编辑</button>' +
            '<button type="button" class="btn sm danger" data-act="tt-recon-del" data-id="' + esc(r.id) + '">删除</button>' +
          '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function renderEntryHtml(entry){
    var lines = normalizeEntryLines(entry);
    if (!lines.length) {
      if (!entry) return '';
      var raw = '';
      try { raw = JSON.stringify(entry, null, 2); } catch(e) { raw = String(entry); }
      return '<details class="tt-entry-raw"><summary>查看入账建议</summary><pre class="tt-pre">' + esc(raw) + '</pre></details>';
    }
    var summary = (entry && !Array.isArray(entry) && entry.summary) ? '<div class="tiny">' + esc(entry.summary) + '</div>' : '';
    var balanced = (entry && !Array.isArray(entry) && entry.balanced === false);
    return '<div class="tt-entry"><div class="tt-entry-title">入账建议 <span class="tiny">（仅建议，不会自动记账；金额为 CNY 分）</span></div>' + summary +
      '<table class="tt-table tt-entry-table"><thead><tr><th>方向</th><th>科目</th><th class="right">金额</th><th>摘要</th></tr></thead><tbody>' +
      lines.map(function(l){
        var dc = Number(l.debit_cents || 0), cc = Number(l.credit_cents || 0);
        var dir = dc > 0 ? '借' : (cc > 0 ? '贷' : '—');
        var amt = dc > 0 ? dc : cc;
        return '<tr><td>' + dir + '</td><td><span class="mono">' + esc(l.account) + '</span> ' + esc(l.account_name || '') + '</td>' +
          '<td class="right num">' + fmt(amt) + '</td><td class="tiny">' + esc(l.memo || '') + '</td></tr>';
      }).join('') + '</tbody></table>' +
      (balanced ? '<div class="tt-warn">分录借贷不平，请核对结算单。</div>' : '') + '</div>';
  }

  function renderSettlementList(list){
    list = Array.isArray(list) ? list : [];
    if (!list.length) return '<div class="tt-empty">还没有跨境结算记录。</div>';
    return list.map(function(x){
      var cur = esc(x.currency || '');
      var orig = function(v){
        if (v === null || v === undefined || v === '') return '—';
        var n = Number(v);
        return isFinite(n) ? n.toFixed(2) : esc(String(v));
      };
      var warn = warningText(x.warning);
      return '<div class="tt-item">' +
        '<div class="tt-item-head"><div><b>' + esc(platformName(x)) + '</b> ' +
          '<span class="badge">' + esc(x.period || '') + '</span> ' +
          '<span class="tiny">' + cur + ' × ' + esc(String(x.fx_rate == null ? '' : x.fx_rate)) + '</span></div>' +
          '<button type="button" class="btn sm danger" data-act="tt-settle-del" data-id="' + esc(x.id) + '">删除</button></div>' +
        '<div class="tt-metrics">' +
          '<div><span>结算总额</span><b class="num">' + orig(x.gross) + ' ' + cur + '</b></div>' +
          '<div><span>平台佣金</span><b class="num">' + orig(x.commission) + ' ' + cur + '</b></div>' +
          '<div><span>代扣税</span><b class="num">' + orig(x.tax) + ' ' + cur + '</b></div>' +
          '<div><span>净到账</span><b class="num">' + orig(x.net) + ' ' + cur + '</b></div>' +
        '</div>' +
        '<div class="tt-cny-row">折合 CNY：收入 <b class="num">' + fmt(x.gross_cny_cents) + '</b>' +
          ' · 手续费 <b class="num">' + fmt(x.commission_cny_cents) + '</b>' +
          ' · 税金 <b class="num">' + fmt(x.tax_cny_cents) + '</b>' +
          ' · 净到账 <b class="num">' + fmt(x.net_cny_cents) + '</b></div>' +
        (warn ? '<div class="tt-warn">⚠ ' + esc(warn) + '</div>' : '') +
        (x.note ? '<div class="tiny mt8">备注：' + esc(x.note) + '</div>' : '') +
        renderEntryHtml(x.entry) +
      '</div>';
    }).join('');
  }

  function renderGuideHtml(g, title){
    g = g || {};
    var how = Array.isArray(g.how) ? g.how : [];
    var url = safeHttpUrl(g.url);
    var urlRow = url
      ? '<a href="' + esc(url) + '" target="_blank" rel="noreferrer">' + esc(g.url) + ' ↗</a>'
      : (g.url ? '<span>' + esc(g.url) + '</span>' : '');
    return '<div class="tt-guide">' +
      '<h3>怎么做' + (title ? ' · ' + esc(title) : '') + '</h3>' +
      (g.system_name ? '<div class="tt-guide-system"><b>' + esc(g.system_name) + '</b>' + (g.system_id ? ' <span class="badge">' + esc(g.system_id) + '</span>' : '') + '</div>' : '') +
      (g.entry ? '<div class="tt-guide-row"><span class="tt-guide-label">办理入口</span><span>' + esc(g.entry) + '</span></div>' : '') +
      (urlRow ? '<div class="tt-guide-row"><span class="tt-guide-label">官方链接</span>' + urlRow + '</div>' : '') +
      (how.length ? '<div class="tt-guide-row"><span class="tt-guide-label">办理步骤</span><ol class="tt-guide-steps">' +
        how.map(function(h){ return '<li>' + esc(guideStepText(h)) + '</li>'; }).join('') + '</ol></div>' : '') +
      (g.receipt_name ? '<div class="tt-guide-row"><span class="tt-guide-label">回执名称</span><span>' + esc(g.receipt_name) + '</span></div>' : '') +
      '<div class="tt-guide-foot">' +
        '<span class="tiny tt-guide-flow" id="tt-guide-flow">' + (needsBrowser(g) ? '正在检查是否录过这个流程…' : '') + '</span>' +
        '<button type="button" class="btn primary" data-act="tt-guide-ai">让 AI 带我办</button>' +
        '<button type="button" class="btn" data-act="close-modal">知道了</button></div>' +
    '</div>';
  }

  /* ───────────────────────── 税务页挂载 ───────────────────────── */
  function mountTaxPage(rootEl){
    if (!rootEl) return;
    TT.period = currentPeriod();
    var old = rootEl.querySelector('#tt-tax-tools');
    if (old) old.remove();
    var headActions = rootEl.querySelector('.tk-head-actions');
    if (headActions && !headActions.querySelector('[data-act="tt-open-receipts"]')) {
      headActions.insertAdjacentHTML('beforeend',
        '<button type="button" class="btn sm" data-act="tt-open-receipts">回执库</button>' +
        '<button type="button" class="btn sm" data-act="tt-open-flows">自动化脚本</button>');
    }
    var wrap = document.createElement('section');
    wrap.id = 'tt-tax-tools';
    wrap.className = 'tt-tax-tools';
    wrap.innerHTML =
      '<div class="card tt-card" id="tt-recon-card">' +
        '<div class="tt-card-head"><div><h3 class="h3">与代账对账</h3>' +
          '<div class="tiny">按税种核对「插件测算」与「代账申报」；同一期间同一税种只保留一条（保存即覆盖）。</div></div>' +
          '<button type="button" class="btn sm ghost" data-act="tt-recon-reload">刷新</button></div>' +
        '<div id="tt-recon-body"><div class="tt-loading">正在加载对账记录…</div></div>' +
        '<div class="tt-form-block"><div class="tt-form-title">新增 / 覆盖一条对账 <span class="tiny">（期间 ' + esc(TT.period) + '）</span></div>' +
          '<div class="tt-form-grid">' +
            '<label class="tt-field"><span>税种</span><input id="tt-recon-tax-type" class="form-input" list="tt-recon-tax-types" placeholder="如 增值税 / 企业所得税">' +
              '<datalist id="tt-recon-tax-types"><option value="增值税"></option><option value="企业所得税"></option><option value="个人所得税"></option><option value="印花税"></option><option value="城市维护建设税"></option><option value="教育费附加"></option><option value="地方教育附加"></option><option value="社保"></option></datalist></label>' +
            '<label class="tt-field"><span>插件测算（元）</span><input id="tt-recon-plugin" class="form-input" type="number" step="0.01" placeholder="0.00"></label>' +
            '<label class="tt-field"><span>代账申报（元）</span><input id="tt-recon-accountant" class="form-input" type="number" step="0.01" placeholder="0.00"></label>' +
            '<label class="tt-field tt-field-wide"><span>说明（可选）</span><input id="tt-recon-note" class="form-input" placeholder="差异原因 / 核对备注"></label>' +
          '</div>' +
          '<div class="tt-form-actions"><button type="button" class="btn primary" data-act="tt-recon-save">保存对账</button>' +
            '<span class="tiny">金额会换算为分后提交；差额 = 插件测算 − 代账申报。</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="card tt-card" id="tt-settle-card">' +
        '<div class="tt-card-head"><div><h3 class="h3">跨境结算</h3>' +
          '<div class="tiny">按原币录入平台结算单，自动折算 CNY 并给出 66 科目入账建议（仅建议，不自动记账）。</div></div>' +
          '<button type="button" class="btn sm ghost" data-act="tt-settle-reload">刷新</button></div>' +
        '<div id="tt-settle-body"><div class="tt-loading">正在加载跨境结算…</div></div>' +
        '<div class="tt-form-block"><div class="tt-form-title">新增结算单</div>' +
          '<div class="tt-form-grid tt-grid-4">' +
            '<label class="tt-field"><span>平台</span><select id="tt-settle-platform" class="form-input">' +
              '<option value="google-play">Google Play</option><option value="rustore">RuStore</option><option value="other">其他平台</option></select></label>' +
            '<label class="tt-field"><span>结算周期</span><input id="tt-settle-period" class="form-input" placeholder="YYYY-MM" value="' + esc(TT.period) + '"></label>' +
            '<label class="tt-field"><span>币种</span><input id="tt-settle-currency" class="form-input" value="USD" maxlength="8"></label>' +
            '<label class="tt-field"><span>汇率（1 原币 = ? CNY）</span><input id="tt-settle-fx" class="form-input" type="number" step="0.0001" min="0" placeholder="如 7.1"></label>' +
            '<label class="tt-field"><span>结算总额 gross</span><input id="tt-settle-gross" class="form-input" type="number" step="0.01" min="0" placeholder="100.00"></label>' +
            '<label class="tt-field"><span>平台佣金 commission</span><input id="tt-settle-commission" class="form-input" type="number" step="0.01" min="0" placeholder="10.65"></label>' +
            '<label class="tt-field"><span>代扣税 tax</span><input id="tt-settle-tax" class="form-input" type="number" step="0.01" min="0" placeholder="0"></label>' +
            '<label class="tt-field"><span>净到账 net（可选）</span><input id="tt-settle-net" class="form-input" type="number" step="0.01" placeholder="默认 gross − 佣金 − 税"></label>' +
            '<label class="tt-field tt-field-wide"><span>备注（可选）</span><input id="tt-settle-note" class="form-input" placeholder="如 12 月 Google Play 结算"></label>' +
          '</div>' +
          '<div class="tt-form-actions"><button type="button" class="btn primary" data-act="tt-settle-add">保存结算单</button>' +
            '<span class="tiny">金额按原币主单位填写，后端换算为 CNY 分。</span></div>' +
          '<details class="tt-import-fold"><summary>批量导入 CSV / JSON</summary>' +
            '<div class="tt-import-box">' +
              '<div class="tt-import-row"><label class="tt-field"><span>格式</span><select id="tt-settle-import-format" class="form-input">' +
                '<option value="csv">CSV</option><option value="json">JSON</option></select></label></div>' +
              '<textarea id="tt-settle-import-text" class="form-input tt-script" rows="5" placeholder="CSV 示例：platform,period,currency,fx_rate,gross,commission,tax,net,note&#10;google-play,2026-12,USD,7.1,100,10.65,0,89.35,12 月结算"></textarea>' +
              '<div class="tt-form-actions"><button type="button" class="btn" data-act="tt-settle-import">导入</button>' +
                '<span class="tiny" id="tt-settle-import-result"></span></div>' +
            '</div>' +
          '</details>' +
        '</div>' +
      '</div>';
    rootEl.appendChild(wrap);
    loadReconciliations();
    loadSettlements();
  }

  /* ───────────────────────── 与代账对账 ───────────────────────── */
  async function loadReconciliations(){
    var seq = ++TT.reconSeq;
    var body = elById('tt-recon-body');
    if (!body) return;
    body.innerHTML = '<div class="tt-loading">正在加载对账记录…</div>';
    try {
      var period = currentPeriod();
      var r = await api('/api/tax/reconciliations?period=' + encodeURIComponent(period));
      if (seq !== TT.reconSeq) return;
      TT.reconciliations = (r && r.reconciliations) || [];
      var el = elById('tt-recon-body');
      if (el) el.innerHTML = renderReconciliationList(TT.reconciliations);
    } catch(e) {
      if (seq !== TT.reconSeq) return;
      var el2 = elById('tt-recon-body');
      if (el2) el2.innerHTML = '<div class="tt-error">对账记录加载失败：' + esc(e && e.message || e) +
        ' <button type="button" class="btn sm" data-act="tt-recon-reload">重试</button></div>';
    }
  }

  async function saveReconciliation(){
    if (TT.busy.recon) return;
    var built = buildReconciliationPayload({
      tax_type: val('#tt-recon-tax-type'),
      plugin: val('#tt-recon-plugin'),
      accountant: val('#tt-recon-accountant'),
      note: val('#tt-recon-note')
    }, currentPeriod());
    if (!built.ok) { toast(built.error, 'err'); return; }
    TT.busy.recon = true;
    var btn = $('[data-act="tt-recon-save"]'); if (btn) btn.disabled = true;
    try {
      await api('/api/tax/reconciliations', { method: 'POST', body: built.payload });
      toast('对账记录已保存');
      ['#tt-recon-tax-type', '#tt-recon-plugin', '#tt-recon-accountant', '#tt-recon-note'].forEach(function(s){ setVal(s, ''); });
      await loadReconciliations();
    } catch(e) { toast('保存失败：' + (e && e.message || e), 'err'); }
    finally { TT.busy.recon = false; if (btn) btn.disabled = false; }
  }

  function editReconciliation(id){
    var r = (TT.reconciliations || []).find(function(x){ return x.id === id; });
    if (!r) { toast('找不到这条对账记录', 'err'); return; }
    setVal('#tt-recon-tax-type', r.tax_type || '');
    setVal('#tt-recon-plugin', centsToYuanInput(r.plugin_amount_cents));
    setVal('#tt-recon-accountant', centsToYuanInput(r.accountant_amount_cents));
    setVal('#tt-recon-note', r.note || '');
    var card = elById('tt-recon-card');
    if (card && card.scrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    var t = elById('tt-recon-tax-type'); if (t) { try { t.focus(); } catch(e) {} }
  }

  async function deleteReconciliation(id){
    if (!id) return;
    if (typeof root.confirm === 'function' && !root.confirm('删除这条对账记录？')) return;
    try {
      await api('/api/tax/reconciliations/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('已删除对账记录');
      await loadReconciliations();
    } catch(e) { toast('删除失败：' + (e && e.message || e), 'err'); }
  }

  /* ───────────────────────── 跨境结算 ───────────────────────── */
  async function loadSettlements(){
    var seq = ++TT.settleSeq;
    var body = elById('tt-settle-body');
    if (!body) return;
    body.innerHTML = '<div class="tt-loading">正在加载跨境结算…</div>';
    try {
      var r = await api('/api/settlements');
      if (seq !== TT.settleSeq) return;
      TT.settlements = (r && r.settlements) || [];
      var el = elById('tt-settle-body');
      if (el) el.innerHTML = renderSettlementList(TT.settlements);
    } catch(e) {
      if (seq !== TT.settleSeq) return;
      var el2 = elById('tt-settle-body');
      if (el2) el2.innerHTML = '<div class="tt-error">跨境结算加载失败：' + esc(e && e.message || e) +
        ' <button type="button" class="btn sm" data-act="tt-settle-reload">重试</button></div>';
    }
  }

  async function addSettlement(){
    if (TT.busy.settle) return;
    var built = buildSettlementPayload({
      platform: val('#tt-settle-platform'),
      period: val('#tt-settle-period'),
      currency: val('#tt-settle-currency'),
      fx_rate: val('#tt-settle-fx'),
      gross: val('#tt-settle-gross'),
      commission: val('#tt-settle-commission'),
      tax: val('#tt-settle-tax'),
      net: val('#tt-settle-net'),
      note: val('#tt-settle-note')
    }, currentPeriod());
    if (!built.ok) { toast(built.error, 'err'); return; }
    TT.busy.settle = true;
    var btn = $('[data-act="tt-settle-add"]'); if (btn) btn.disabled = true;
    try {
      await api('/api/settlements', { method: 'POST', body: built.payload });
      toast('结算单已保存');
      ['#tt-settle-gross', '#tt-settle-commission', '#tt-settle-tax', '#tt-settle-net', '#tt-settle-note'].forEach(function(s){ setVal(s, ''); });
      await loadSettlements();
    } catch(e) { toast('保存失败：' + (e && e.message || e), 'err'); }
    finally { TT.busy.settle = false; if (btn) btn.disabled = false; }
  }

  async function deleteSettlement(id){
    if (!id) return;
    if (typeof root.confirm === 'function' && !root.confirm('删除这条跨境结算记录？')) return;
    try {
      await api('/api/settlements/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('已删除结算单');
      await loadSettlements();
    } catch(e) { toast('删除失败：' + (e && e.message || e), 'err'); }
  }

  async function importSettlements(){
    var format = val('#tt-settle-import-format') || 'csv';
    var text = val('#tt-settle-import-text');
    if (!text) { toast('请粘贴要导入的 CSV 或 JSON 文本', 'err'); return; }
    var out = elById('tt-settle-import-result');
    if (out) out.textContent = '正在导入…';
    try {
      var r = await api('/api/settlements/import', { method: 'POST', body: { format: format, text: text } });
      var msg = '已导入 ' + (r && r.added != null ? r.added : 0) + ' 条' + (r && r.skipped ? '，跳过 ' + r.skipped + ' 条' : '');
      var errs = (r && Array.isArray(r.errors)) ? r.errors : [];
      if (errs.length) msg += '，' + errs.length + ' 条校验失败';
      if (out) {
        out.innerHTML = esc(msg) + (errs.length ? '<ul class="tt-import-errors">' + errs.map(function(x){ return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '');
      }
      toast(msg);
      await loadSettlements();
    } catch(e) {
      if (out) out.textContent = '';
      toast('导入失败：' + (e && e.message || e), 'err');
    }
  }

  /* ───────────────────────── 回执库弹窗 ───────────────────────── */
  function openReceiptsModal(){
    if (typeof root.openModal !== 'function') return;
    root.openModal(
      '<div class="tt-modal-head"><h3>回执库</h3>' +
        '<div class="tiny">已归档的申报 / 缴款回执；可编辑信息、上传或替换附件（≤8MB）、预览下载。</div></div>' +
      '<div id="tt-receipts-body"><div class="tt-loading">正在加载回执…</div></div>', true);
    loadReceiptsModal();
  }

  async function loadReceiptsModal(){
    var seq = ++TT.receiptSeq;
    var body = elById('tt-receipts-body');
    if (!body) return;
    body.innerHTML = '<div class="tt-loading">正在加载回执…</div>';
    try {
      var r = await api('/api/receipts');
      if (seq !== TT.receiptSeq) return;
      TT.receipts = (r && r.receipts) || [];
      renderReceiptsBody();
    } catch(e) {
      if (seq !== TT.receiptSeq) return;
      var b = elById('tt-receipts-body');
      if (b) b.innerHTML = '<div class="tt-error">回执加载失败：' + esc(e && e.message || e) +
        ' <button type="button" class="btn sm" data-act="tt-receipts-back">重试</button></div>';
    }
  }

  function renderReceiptsBody(){
    var body = elById('tt-receipts-body');
    if (!body) return;
    var list = TT.receipts || [];
    if (!list.length) {
      body.innerHTML = '<div class="tt-empty">还没有回执。完成申报或缴款后，在义务里归档回执。</div>';
      return;
    }
    body.innerHTML = '<div class="tt-receipt-list">' + list.map(function(r){
      var hasFile = r.has_file === true || (r.has_file == null && !!(r.doc_id || r.sha256 || r.filename));
      var fileUrl = hasFile ? tenantUrl('/api/receipts/' + encodeURIComponent(r.id) + '/file') : '';
      return '<div class="tt-receipt-item" data-receipt-id="' + esc(r.id) + '">' +
        '<div class="tt-receipt-main">' +
          '<div class="tt-receipt-title"><b>' + esc(r.name || '未命名回执') + '</b>' +
            (r.receipt_no ? ' <span class="badge">' + esc(r.receipt_no) + '</span>' : '') + '</div>' +
          '<div class="tt-receipt-meta">金额 <span class="num">' + fmt(r.amount_cents) + '</span>' +
            (r.paid_at ? ' · 缴款/申报日期 ' + esc(r.paid_at) : '') +
            (r.filename ? ' · 附件 ' + esc(r.filename) : '') + '</div>' +
          (r.note ? '<div class="tiny">' + esc(r.note) + '</div>' : '') +
          (hasFile
            ? '<div class="tt-receipt-file"><a href="' + esc(fileUrl) + '" target="_blank" rel="noreferrer">预览附件</a>' +
              '<a href="' + esc(fileUrl) + '" download="' + esc(r.filename || 'receipt') + '">下载附件</a></div>'
            : '<div class="tiny tt-muted">暂无附件</div>') +
        '</div>' +
        '<div class="tt-receipt-actions">' +
          '<button type="button" class="btn sm" data-act="tt-receipts-edit" data-id="' + esc(r.id) + '">编辑</button>' +
          '<label class="btn sm tt-upload-btn">' + (hasFile ? '替换附件' : '上传附件') +
            '<input type="file" data-tt-receipt-file="' + esc(r.id) + '" hidden></label>' +
          '<button type="button" class="btn sm danger" data-act="tt-receipts-del" data-id="' + esc(r.id) + '">删除</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';
  }

  function openReceiptEdit(id){
    var r = (TT.receipts || []).find(function(x){ return x.id === id; });
    if (!r) { toast('找不到这条回执', 'err'); return; }
    if (typeof root.openModal !== 'function') return;
    root.openModal(
      '<div class="tt-modal-head"><h3>编辑回执</h3><div class="tiny">修改回执信息；附件请回回执库上传 / 替换。</div></div>' +
      '<div class="tt-form-grid">' +
        '<label class="tt-field"><span>回执名称</span><input id="tt-re-name" class="form-input" value="' + esc(r.name || '') + '"></label>' +
        '<label class="tt-field"><span>回执编号</span><input id="tt-re-no" class="form-input" value="' + esc(r.receipt_no || '') + '"></label>' +
        '<label class="tt-field"><span>金额（元）</span><input id="tt-re-amount" class="form-input" type="number" step="0.01" min="0" value="' + esc(centsToYuanInput(r.amount_cents)) + '"></label>' +
        '<label class="tt-field"><span>缴款 / 申报日期</span><input id="tt-re-paid" class="form-input" type="date" value="' + esc(r.paid_at || '') + '"></label>' +
        '<label class="tt-field tt-field-wide"><span>备注</span><input id="tt-re-note" class="form-input" value="' + esc(r.note || '') + '"></label>' +
      '</div>' +
      '<div class="tt-form-actions"><button type="button" class="btn primary" data-act="tt-receipts-save" data-id="' + esc(id) + '">保存</button>' +
        '<button type="button" class="btn" data-act="tt-receipts-back">返回回执库</button></div>', true);
  }

  async function saveReceiptEdit(id){
    if (!id) return;
    var name = val('#tt-re-name');
    if (!name) { toast('回执名称不能为空', 'err'); return; }
    var amountRaw = val('#tt-re-amount');
    var amount = amountRaw === '' ? 0 : toCents(amountRaw);
    if (amount === null || amount < 0) { toast('金额格式不正确（不能为负）', 'err'); return; }
    var paid = val('#tt-re-paid');
    var payload = {
      name: name,
      receipt_no: val('#tt-re-no'),
      amount_cents: amount,
      paid_at: paid || null,
      note: val('#tt-re-note')
    };
    try {
      await api('/api/receipts/' + encodeURIComponent(id), { method: 'PUT', body: payload });
      toast('回执已保存');
      openReceiptsModal();
    } catch(e) { toast('保存失败：' + (e && e.message || e), 'err'); }
  }

  async function deleteReceipt(id){
    if (!id) return;
    if (typeof root.confirm === 'function' && !root.confirm('删除这条回执？附件若被其他回执引用仍会保留。')) return;
    try {
      await api('/api/receipts/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('已删除回执');
      await loadReceiptsModal();
    } catch(e) { toast('删除失败：' + (e && e.message || e), 'err'); }
  }

  function readFileBase64(file){
    return new Promise(function(resolve, reject){
      var reader = new FileReader();
      reader.onload = function(){
        var s = String(reader.result || '');
        var i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = function(){ reject(new Error('读取文件失败')); };
      reader.readAsDataURL(file);
    });
  }

  async function onReceiptFileChange(e){
    var inp = e && e.target;
    if (!inp || !inp.getAttribute) return;
    var id = inp.getAttribute('data-tt-receipt-file');
    if (!id) return;
    var file = inp.files && inp.files[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      toast('附件不能超过 8MB', 'err');
      try { inp.value = ''; } catch(e2) {}
      return;
    }
    try {
      var b64 = await readFileBase64(file);
      await api('/api/receipts/' + encodeURIComponent(id) + '/file', {
        method: 'POST',
        body: { file_base64: b64, filename: file.name, mime: file.type || 'application/octet-stream' }
      });
      toast('附件已上传');
      await loadReceiptsModal();
    } catch(err) {
      toast('上传失败：' + (err && err.message || err), 'err');
      try { inp.value = ''; } catch(e3) {}
    }
  }

  /* ───────────────────────── 自动化脚本弹窗 ───────────────────────── */
  function openFlowsModal(){
    if (typeof root.openModal !== 'function') return;
    root.openModal(
      '<div class="tt-modal-head"><h3>自动化脚本</h3>' +
        '<div class="tiny">保存 ego-browser 录制的一键执行脚本（按系统标识如 iit / vat 覆盖）。脚本仅由你主动复跑，不会自动提交申报。</div></div>' +
      '<div id="tt-flows-list"><div class="tt-loading">正在加载脚本…</div></div>' +
      '<div class="tt-form-block" id="tt-flow-form"><div class="tt-form-title" id="tt-flow-form-title">新建 / 覆盖保存脚本</div>' +
        '<div class="tt-form-grid">' +
          '<label class="tt-field"><span>系统标识 *</span><input id="tt-flow-system" class="form-input" placeholder="如 iit / vat / social"></label>' +
          '<label class="tt-field"><span>名称</span><input id="tt-flow-name" class="form-input" placeholder="如 个税申报"></label>' +
          '<label class="tt-field tt-field-wide"><span>入口 URL</span><input id="tt-flow-url" class="form-input" placeholder="https://etax.chinatax.gov.cn/..."></label>' +
          '<label class="tt-field tt-field-wide"><span>备注（人工环节 / 验证码等）</span><input id="tt-flow-note" class="form-input"></label>' +
        '</div>' +
        '<label class="tt-field tt-field-block"><span>脚本全文</span><textarea id="tt-flow-script" class="form-input tt-script" rows="10" placeholder="粘贴 ego-browser nodejs 脚本全文"></textarea></label>' +
        '<div class="tt-form-actions"><button type="button" class="btn primary" data-act="tt-flow-save">保存脚本</button>' +
          '<button type="button" class="btn ghost" data-act="tt-flow-reset">清空表单</button>' +
          '<span class="tiny">按系统标识覆盖保存</span></div>' +
      '</div>', true);
    loadFlowsList();
  }

  async function loadFlowsList(){
    var seq = ++TT.flowSeq;
    var box = elById('tt-flows-list');
    if (!box) return;
    box.innerHTML = '<div class="tt-loading">正在加载脚本…</div>';
    try {
      var r = await api('/api/flows');
      if (seq !== TT.flowSeq) return;
      TT.flows = (r && r.flows) || [];
      var el = elById('tt-flows-list');
      if (!el) return;
      if (!TT.flows.length) { el.innerHTML = '<div class="tt-empty">还没有保存自动化脚本。填写下方表单保存第一条。</div>'; return; }
      el.innerHTML = '<div class="tt-flow-list">' + TT.flows.map(function(f){
        var url = safeHttpUrl(f.url);
        return '<div class="tt-flow-item">' +
          '<div class="tt-flow-main"><div><b>' + esc(f.name || f.system || '未命名脚本') + '</b> ' +
            '<span class="badge">' + esc(f.system || '') + '</span>' +
            (f.updated_at ? ' <span class="tiny">更新于 ' + esc(f.updated_at) + '</span>' : '') + '</div>' +
            (f.url ? '<div class="tiny">' + (url ? '<a href="' + esc(url) + '" target="_blank" rel="noreferrer">' + esc(f.url) + '</a>' : esc(f.url)) + '</div>' : '') +
            (f.note ? '<div class="tiny">备注：' + esc(f.note) + '</div>' : '') +
          '</div>' +
          '<div class="tt-row-actions">' +
            '<button type="button" class="btn sm" data-act="tt-flow-view" data-system="' + esc(f.system) + '">查看脚本</button>' +
            '<button type="button" class="btn sm" data-act="tt-flow-edit" data-system="' + esc(f.system) + '">编辑</button>' +
            '<button type="button" class="btn sm danger" data-act="tt-flow-del" data-system="' + esc(f.system) + '">删除</button>' +
          '</div></div>';
      }).join('') + '</div>';
    } catch(e) {
      if (seq !== TT.flowSeq) return;
      var el2 = elById('tt-flows-list');
      if (el2) el2.innerHTML = '<div class="tt-error">脚本列表加载失败：' + esc(e && e.message || e) +
        ' <button type="button" class="btn sm" data-act="tt-flow-reload">重试</button></div>';
    }
  }

  async function getFlow(system){
    var f = await api('/api/flows/' + encodeURIComponent(system));
    if (f && f.flow && !f.system) f = f.flow;
    return f || {};
  }

  async function viewFlow(system){
    try {
      var f = await getFlow(system);
      root.openModal(
        '<div class="tt-modal-head"><h3>' + esc(f.name || f.system || system) + '</h3>' +
          '<div class="tiny">系统标识 <span class="mono">' + esc(f.system || system) + '</span>' +
          (f.updated_at ? ' · 更新于 ' + esc(f.updated_at) : '') + '</div></div>' +
        (f.url ? '<div class="tiny">入口：' + (safeHttpUrl(f.url) ? '<a href="' + esc(safeHttpUrl(f.url)) + '" target="_blank" rel="noreferrer">' + esc(f.url) + '</a>' : esc(f.url)) + '</div>' : '') +
        (f.note ? '<div class="tiny">备注：' + esc(f.note) + '</div>' : '') +
        '<pre class="tt-pre tt-script-view">' + esc(f.script || '（空脚本）') + '</pre>' +
        '<div class="tt-form-actions">' +
          '<button type="button" class="btn primary" data-act="tt-flow-edit" data-system="' + esc(f.system || system) + '">编辑这个脚本</button>' +
          '<button type="button" class="btn" data-act="tt-flows-open">返回脚本列表</button>' +
        '</div>', true);
    } catch(e) { toast('加载脚本失败：' + (e && e.message || e), 'err'); }
  }

  async function editFlow(system){
    try {
      var f = await getFlow(system);
      openFlowsModal();
      setVal('#tt-flow-system', f.system || system);
      setVal('#tt-flow-name', f.name || '');
      setVal('#tt-flow-url', f.url || '');
      setVal('#tt-flow-note', f.note || '');
      setVal('#tt-flow-script', f.script || '');
      var t = elById('tt-flow-form-title'); if (t) t.textContent = '编辑脚本 · ' + (f.system || system);
      var box = elById('tt-flow-form'); if (box && box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
    } catch(e) { toast('加载脚本失败：' + (e && e.message || e), 'err'); }
  }

  function resetFlowForm(){
    ['#tt-flow-system', '#tt-flow-name', '#tt-flow-url', '#tt-flow-note', '#tt-flow-script'].forEach(function(s){ setVal(s, ''); });
    var t = elById('tt-flow-form-title'); if (t) t.textContent = '新建 / 覆盖保存脚本';
  }

  async function saveFlow(){
    if (TT.busy.flow) return;
    var system = val('#tt-flow-system');
    if (!system) { toast('请填写系统标识（如 iit / vat）', 'err'); return; }
    var payload = {
      system: system,
      name: val('#tt-flow-name') || system,
      url: val('#tt-flow-url'),
      note: val('#tt-flow-note'),
      script: val('#tt-flow-script')
    };
    TT.busy.flow = true;
    var btn = $('[data-act="tt-flow-save"]'); if (btn) btn.disabled = true;
    try {
      await api('/api/flows', { method: 'POST', body: payload });
      toast('脚本已保存');
      var t = elById('tt-flow-form-title'); if (t) t.textContent = '已保存 · ' + system;
      await loadFlowsList();
    } catch(e) { toast('保存失败：' + (e && e.message || e), 'err'); }
    finally { TT.busy.flow = false; if (btn) btn.disabled = false; }
  }

  async function deleteFlow(system){
    if (!system) return;
    if (typeof root.confirm === 'function' && !root.confirm('删除系统「' + system + '」的自动化脚本？')) return;
    try {
      await api('/api/flows/' + encodeURIComponent(system), { method: 'DELETE' });
      toast('已删除脚本');
      await loadFlowsList();
    } catch(e) { toast('删除失败：' + (e && e.message || e), 'err'); }
  }

  /* ───────────────────────── 义务「怎么做」指引 ───────────────────────── */
  function findObligation(id){
    var S = root.S || {};
    var lists = [];
    if (S.tax) lists.push(S.tax.obligations, S.tax.overdue, S.tax.agency_unverified);
    for (var i = 0; i < lists.length; i++) {
      var l = lists[i];
      if (Array.isArray(l)) {
        var hit = l.find(function(x){ return x && x.id === id; });
        if (hit) return hit;
      }
    }
    return null;
  }

  async function openGuideModal(id){
    var o = findObligation(id);
    var guide = o && o.guide;
    if (!guide) {
      try {
        var r = await api('/api/obligations?period=' + encodeURIComponent(currentPeriod()));
        var list = (r && r.obligations) || [];
        var hit = list.find(function(x){ return x && x.id === id; });
        if (hit) { o = hit; guide = hit.guide; }
      } catch(e) {}
    }
    if (!guide) { toast('这条义务暂时没有操作指引', 'err'); return; }
    TT.guideCtx = { o: o, guide: guide, flow: null, checked: false };
    root.openModal(renderGuideHtml(guide, o && o.title), false);
    if (needsBrowser(guide)) {
      var ctx = TT.guideCtx;
      ctx.flow = await fetchFlow(guide.system_id);
      ctx.checked = true;
      var tip = elById('tt-guide-flow');
      if (tip && TT.guideCtx === ctx) {
        tip.textContent = ctx.flow
          ? '已录过流程「' + (ctx.flow.name || guide.system_id) + '」，AI 会按流程办理'
          : '还没录过这个流程，AI 会先办一次并同时录下';
      }
    }
  }

  /* 需要操作浏览器：有官方系统标识且有网址（「本地」类义务不需要） */
  function needsBrowser(g){
    return !!(g && g.system_id && safeHttpUrl(g.url));
  }

  async function fetchFlow(system){
    if (!system) return null;
    try {
      var r = await api('/api/flows/' + encodeURIComponent(system));
      var f = r && (r.flow || r);
      return (f && (f.script || f.system)) ? f : null;
    } catch(e) { return null; }   // 404 = 未录制
  }

  function buildGuidePrompt(ctx){
    var o = ctx.o || {}, g = ctx.guide || {};
    var how = (Array.isArray(g.how) ? g.how : []).map(function(h, i){ return (i + 1) + '. ' + guideStepText(h); }).join('\n');
    var base = (root.location && root.location.origin) || 'http://127.0.0.1:8790';
    var lines = [
      '请带我办理这件事：「' + (o.title || g.system_name || '') + '」' + (o.due_date ? '（截止 ' + o.due_date + '）' : '') + '。',
      g.system_name ? '办理系统：' + g.system_name + (g.entry ? '；入口：' + g.entry : '') : '',
      g.url ? '官方链接：' + g.url : '',
      how ? '参考步骤：\n' + how : '',
      g.receipt_name ? '完成后需要保存的回执：' + g.receipt_name : ''
    ];
    if (needsBrowser(g)) {
      var sys = g.system_id;
      var body = JSON.stringify({ system: sys, name: o.title || g.system_name || sys, url: g.url, script: '<ego-browser 脚本>', note: '<前置条件与注意事项>' });
      lines.push('',
        '这件事需要操作浏览器，请按以下规则执行（用 ego-browser，使用我已登录的浏览器）：',
        '1. 先检查是否录过流程：GET ' + base + '/api/flows/' + encodeURIComponent(sys) + '（404 表示没录过）。' +
          (ctx.checked ? '（页面刚查过：' + (ctx.flow ? '已录过，名称「' + (ctx.flow.name || sys) + '」' : '没有录过') + '）' : ''),
        '2. 如果没录过：先实际办一次，同时把每一步（打开的网址、点击/填写的元素与取值来源、等待条件）录成可复跑的 ego-browser 脚本；办完后 POST ' + base + '/api/flows 保存，body 形如 ' + body + '。',
        '3. 如果录过：读取返回的 script 与 note，严格按流程执行。',
        '4. 如果按流程受阻（页面改版、元素找不到、多了弹窗或步骤等）：设法完成这次办理，然后把修正后的完整脚本用同一个 system 重新 POST 保存覆盖旧流程，并在 note 里写明改了什么、为什么。',
        '5. 安全边界：遇到验证码、人脸/短信验证、扫码登录时停下来请我亲自完成；正式「提交申报 / 缴款 / 确认」前，先把要提交的关键数字列给我，得到我明确同意后再点。数字以本系统 API 为准，不要自己估算。',
        '6. 办完后告诉我结果，并提醒我保存回执、在待办里标记完成。');
    } else {
      lines.push('', '这件事不需要操作外部网站，请结合本系统账本数据（' + base + '/api/…）告诉我具体该怎么办；任何入账只出提案，等我确认。');
    }
    return lines.filter(function(s){ return s !== ''; }).join('\n');
  }

  async function guideToAI(){
    var ctx = TT.guideCtx;
    if (!ctx) return;
    if (needsBrowser(ctx.guide) && !ctx.checked) { ctx.flow = await fetchFlow(ctx.guide.system_id); ctx.checked = true; }
    var prompt = buildGuidePrompt(ctx);
    if (typeof root.closeModal === 'function') root.closeModal();
    if (typeof root.quickSend === 'function') { await root.quickSend(prompt); return; }
    toast('AI 对话暂不可用', 'err');
  }

  /* ───────────────────────── data-act 路由 ───────────────────────── */
  async function handleAction(act, el){
    el = el || {};
    var ds = el.dataset || {};
    if (act === 'tt-open-receipts') { openReceiptsModal(); return true; }
    if (act === 'tt-open-flows' || act === 'tt-flows-open') { openFlowsModal(); return true; }
    if (act === 'tt-guide') { await openGuideModal(ds.id); return true; }
    if (act === 'tt-guide-ai') { await guideToAI(); return true; }
    if (act === 'tt-recon-reload') { await loadReconciliations(); return true; }
    if (act === 'tt-recon-save') { await saveReconciliation(); return true; }
    if (act === 'tt-recon-edit') { editReconciliation(ds.id); return true; }
    if (act === 'tt-recon-del') { await deleteReconciliation(ds.id); return true; }
    if (act === 'tt-settle-reload') { await loadSettlements(); return true; }
    if (act === 'tt-settle-add') { await addSettlement(); return true; }
    if (act === 'tt-settle-del') { await deleteSettlement(ds.id); return true; }
    if (act === 'tt-settle-import') { await importSettlements(); return true; }
    if (act === 'tt-receipts-edit') { openReceiptEdit(ds.id); return true; }
    if (act === 'tt-receipts-save') { await saveReceiptEdit(ds.id); return true; }
    if (act === 'tt-receipts-del') { await deleteReceipt(ds.id); return true; }
    if (act === 'tt-receipts-back') { openReceiptsModal(); return true; }
    if (act === 'tt-flow-view') { await viewFlow(ds.system); return true; }
    if (act === 'tt-flow-edit') { await editFlow(ds.system); return true; }
    if (act === 'tt-flow-save') { await saveFlow(); return true; }
    if (act === 'tt-flow-del') { await deleteFlow(ds.system); return true; }
    if (act === 'tt-flow-reset') { resetFlowForm(); return true; }
    if (act === 'tt-flow-reload') { await loadFlowsList(); return true; }
    return false;
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('change', function(e){
      try {
        var p = onReceiptFileChange(e);
        if (p && p.catch) p.catch(function(err){ toast('上传失败：' + (err && err.message || err), 'err'); });
      } catch(err) { toast('上传失败：' + (err && err.message || err), 'err'); }
    });
  }

  var publicApi = {
    mountTaxPage: mountTaxPage,
    handleAction: handleAction,
    _state: TT,
    // 纯函数（scripts/test_tax_tools_ui.mjs 直接验证）
    parseNumber: parseNumber,
    toCents: toCents,
    centsToYuanInput: centsToYuanInput,
    roundTo: roundTo,
    buildReconciliationPayload: buildReconciliationPayload,
    buildSettlementPayload: buildSettlementPayload,
    normalizeEntryLines: normalizeEntryLines,
    warningText: warningText,
    guideStepText: guideStepText,
    safeHttpUrl: safeHttpUrl,
    renderReconciliationList: renderReconciliationList,
    renderSettlementList: renderSettlementList,
    renderGuideHtml: renderGuideHtml,
    renderEntryHtml: renderEntryHtml
  };
  root.TaxTools = publicApi;
  if (typeof module !== 'undefined' && module.exports) module.exports = publicApi;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));

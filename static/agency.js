/* 代账全局视角工作台（#/agency/overview|matrix|review|calendar|intake） */
(function () {
  'use strict';

  var TABS = [
    { key: 'overview', label: '征期总览' },
    { key: 'matrix', label: '客户矩阵' },
    { key: 'review', label: '例外复核' },
    { key: 'calendar', label: '征期日历' },
    { key: 'intake', label: '批量收票' }
  ];

  var _matrixFilter = { stage: 'all', risk: false, q: '' };
  var _calOnlyOverdue = false;
  var _lastDispatch = null;

  function E(s) { return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s); }
  function F(c) { return typeof window.fmt === 'function' ? window.fmt(c) : '¥0.00'; }
  function curPeriod() { return (window.S && window.S.period) || ''; }

  function headerHtml(tab) {
    var p = curPeriod();
    var html = '<div class="ag-head">';
    html += '<div><h1>代账全局工作台</h1><div class="muted small">跨公司统一监控 · 账期 ' + E(p || '当前') + ' · 仅含活跃公司（已归档公司自动隔离只读）</div></div>';
    html += '<div class="ag-head-actions">';
    html += '<button type="button" class="btn sm" id="ag-onboarding-trigger">新手引导</button>';
    html += '<button type="button" class="btn sm" id="ag-refresh-btn">刷新</button>';
    html += '<button type="button" class="btn sm primary" id="ag-new-company-btn">+ 新建公司</button>';
    html += '</div></div>';
    html += '<nav class="ag-tabs" role="tablist">';
    TABS.forEach(function (t) {
      html += '<a class="ag-tab' + (t.key === tab ? ' active' : '') + '" href="#/agency/' + t.key + '">' + E(t.label) + '</a>';
    });
    html += '</nav>';
    return html;
  }

  function bindHeader(root, tab) {
    var ref = root.querySelector('#ag-refresh-btn');
    if (ref) ref.addEventListener('click', function () { render(root, tab); });
    var nc = root.querySelector('#ag-new-company-btn');
    if (nc) nc.addEventListener('click', function () {
      if (window.CompaniesPage && window.CompaniesPage.openCreateModal) {
        window.CompaniesPage.openCreateModal(function () { render(root, tab); });
      }
    });
    var ob = root.querySelector('#ag-onboarding-trigger');
    if (ob) ob.addEventListener('click', function () {
      if (window.Onboarding && window.Onboarding.start) window.Onboarding.start(0);
    });
  }

  async function renderOverview(root, bodyEl) {
    var p = curPeriod();
    var data = await window.api('/api/agency/overview' + (p ? '?period=' + encodeURIComponent(p) : ''));
    var kpi = data.kpi || {};
    var html = '<div class="ag-kpis">';
    html += '<div class="ag-kpi"><div class="ag-kpi-label">活跃公司</div><div class="ag-kpi-val">' + (kpi.active_companies || 0) + ' 家</div><div class="ag-kpi-sub">已归档 ' + (kpi.archived_companies || 0) + ' 家</div></div>';
    html += '<div class="ag-kpi"><div class="ag-kpi-label">待复核提案</div><div class="ag-kpi-val' + ((kpi.blocked_proposals || 0) > 0 ? ' warn' : '') + '">' + (kpi.pending_proposals || 0) + ' 笔</div><div class="ag-kpi-sub">其中被拦截 ' + (kpi.blocked_proposals || 0) + ' 笔</div></div>';
    html += '<div class="ag-kpi"><div class="ag-kpi-label">逾期税务义务</div><div class="ag-kpi-val' + ((kpi.overdue_obligations || 0) > 0 ? ' warn' : '') + '">' + (kpi.overdue_obligations || 0) + ' 项</div><div class="ag-kpi-sub">告警公司 ' + (kpi.alert_companies || 0) + ' 家</div></div>';
    html += '<div class="ag-kpi"><div class="ag-kpi-label">待处理票据 / 流水</div><div class="ag-kpi-val">' + ((kpi.unposted_invoices || 0) + (kpi.unmatched_bank_txns || 0)) + '</div><div class="ag-kpi-sub">发票 ' + (kpi.unposted_invoices || 0) + ' · 流水 ' + (kpi.unmatched_bank_txns || 0) + '</div></div>';
    html += '</div>';

    html += '<div class="ag-section-title">本期进度漏斗（点击筛选客户矩阵）</div><div class="ag-funnel">';
    (data.funnel || []).forEach(function (f) {
      html += '<button type="button" class="ag-stage" data-stage-jump="' + E(f.stage) + '"><div class="ag-stage-label">' + E(f.label) + '</div><div class="ag-stage-num">' + (f.count || 0) + '</div></button>';
    });
    html += '</div>';

    html += '<div class="ag-section-title">需要优先介入的告警公司</div>';
    var alerts = data.alerts || [];
    if (!alerts.length) {
      html += '<div class="ag-empty">当前账期所有活跃公司状态正常，无高危红灯告警。</div>';
    } else {
      html += '<div class="ag-list">';
      alerts.forEach(function (a) {
        html += '<div class="ag-alert-row">';
        html += '<div class="ag-alert-main">';
        html += '<div class="ag-co-line"><span class="cmp-dot" style="background:' + E(a.color_tag || '#256b51') + '"></span>' + E(a.name) + ' <span class="muted tiny">' + E(String(a.tax_no || '').slice(-4)) + '</span></div>';
        html += '<div class="ag-tags">' + (a.risk_flags || []).map(function (r) {
          return '<span class="ag-tag ' + E(r.level || '') + '">' + E(r.label) + '</span>';
        }).join('') + '</div></div>';
        html += '<div style="display:flex;gap:8px;">';
        html += '<button type="button" class="btn sm primary" data-enter-co="' + E(a.company_id) + '" data-enter-view="today">进入账套</button>';
        html += '</div></div>';
      });
      html += '</div>';
    }

    bodyEl.innerHTML = html;
    bodyEl.querySelectorAll('[data-stage-jump]').forEach(function (b) {
      b.addEventListener('click', function () {
        _matrixFilter.stage = b.getAttribute('data-stage-jump') || 'all';
        location.hash = '#/agency/matrix';
      });
    });
    bodyEl.querySelectorAll('[data-enter-co]').forEach(function (b) {
      b.addEventListener('click', function () {
        window.switchCompany(b.getAttribute('data-enter-co'), b.getAttribute('data-enter-view') || 'today');
      });
    });
  }

  async function renderMatrix(root, bodyEl) {
    var p = curPeriod();
    var qs = new URLSearchParams();
    if (p) qs.set('period', p);
    if (_matrixFilter.stage && _matrixFilter.stage !== 'all') qs.set('stage', _matrixFilter.stage);
    if (_matrixFilter.risk) qs.set('risk', '1');
    if (_matrixFilter.q) qs.set('q', _matrixFilter.q);
    var data = await window.api('/api/agency/matrix?' + qs.toString());
    var rows = data.companies || [];

    var html = '<div class="ag-filter-bar">';
    html += '<input id="ag-mq" class="form-input" placeholder="搜索公司名/简称/税号" value="' + E(_matrixFilter.q) + '" style="width:220px;">';
    html += '<select id="ag-mstage" class="form-input" style="width:150px;">';
    [['all','全部阶段'],['collecting','待收齐资料'],['bookkeeping','做账中'],['reviewing','待复核'],['filing','待报税'],['closed','已月结']].forEach(function (opt) {
      html += '<option value="' + opt[0] + '"' + (_matrixFilter.stage === opt[0] ? ' selected' : '') + '>' + opt[1] + '</option>';
    });
    html += '</select>';
    html += '<label class="small" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="ag-mrisk"' + (_matrixFilter.risk ? ' checked' : '') + '> 仅看有风险</label>';
    html += '<span class="muted small" style="margin-left:auto;">共 ' + rows.length + ' 家</span></div>';

    if (!rows.length) {
      html += '<div class="ag-empty">没有符合条件的公司。</div>';
    } else {
      html += '<div class="ag-table-wrap"><table class="ag-table"><thead><tr><th>公司</th><th>阶段</th><th>票据 / 流水 / 提案</th><th>本季销售额 / 30万线</th><th>税务义务</th><th>风险</th><th>操作</th></tr></thead><tbody>';
      rows.forEach(function (r) {
        var pct = Number(r.quarter_pct || 0);
        var barCls = pct > 100 ? 'high' : (pct >= 83 ? 'warn' : '');
        html += '<tr>';
        html += '<td><div class="ag-co-line"><span class="cmp-dot" style="background:' + E(r.color_tag || '#256b51') + '"></span>' + E(r.short_name) + '</div><div class="muted tiny">' + E(String(r.tax_no || '').slice(-6)) + '</div></td>';
        html += '<td><span class="badge' + (r.stage === 'closed' ? ' jade' : (r.stage === 'reviewing' ? ' amber' : '')) + '">' + E(r.stage_label) + '</span></td>';
        html += '<td>票 ' + r.unposted_invoices + ' · 流 ' + r.unmatched_bank_txns + ' · 提 ' + r.pending_proposals + '</td>';
        html += '<td>' + F(r.quarter_sales_cents) + ' <span class="muted tiny">(' + pct.toFixed(0) + '%)</span><div class="ag-bar"><i class="' + barCls + '" style="width:' + Math.min(100, pct) + '%"></i></div></td>';
        html += '<td>待办 ' + r.obligations_pending + (r.obligations_overdue > 0 ? ' · <b style="color:#b42318;">逾期 ' + r.obligations_overdue + '</b>' : '') + '</td>';
        html += '<td>' + ((r.risk_flags || []).length ? r.risk_flags.map(function (rf) { return '<span class="ag-tag ' + E(rf.level) + '">' + E(rf.label) + '</span>'; }).join(' ') : '<span class="muted tiny">正常</span>') + '</td>';
        html += '<td><button type="button" class="btn sm primary" data-enter-co="' + E(r.company_id) + '">进入账套</button></td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';
    }

    bodyEl.innerHTML = html;
    bodyEl.querySelector('#ag-mstage').addEventListener('change', function () {
      _matrixFilter.stage = this.value; renderMatrix(root, bodyEl);
    });
    bodyEl.querySelector('#ag-mrisk').addEventListener('change', function () {
      _matrixFilter.risk = this.checked; renderMatrix(root, bodyEl);
    });
    var qEl = bodyEl.querySelector('#ag-mq');
    qEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { _matrixFilter.q = qEl.value.trim(); renderMatrix(root, bodyEl); }
    });
    bodyEl.querySelectorAll('[data-enter-co]').forEach(function (b) {
      b.addEventListener('click', function () { window.switchCompany(b.getAttribute('data-enter-co'), 'today'); });
    });
  }

  async function renderReview(root, bodyEl) {
    var data = await window.api('/api/agency/review-queue');
    var items = data.items || [];
    var sm = data.summary || {};
    var readyGroups = {};
    items.forEach(function (p) {
      if (p.status === 'ready') {
        if (!readyGroups[p.company_id]) {
          readyGroups[p.company_id] = { company_id: p.company_id, company_name: p.company_name, tax_no: p.tax_no, color_tag: p.color_tag, ids: [] };
        }
        readyGroups[p.company_id].ids.push(p.id);
      }
    });
    var readyGroupList = Object.keys(readyGroups).map(function (k) { return readyGroups[k]; });
    var html = '<div class="muted small" style="margin-bottom:12px;">汇总全部活跃公司的待拍板提案：共 <b>' + items.length + '</b> 笔（被拦截 ' + (sm.blocked || 0) + ' · 有风险 ' + (sm.risky || 0) + ' · 待补充 ' + (sm.needs_info || 0) + ' · 待确认 ' + (sm.ready || 0) + '）。</div>';
    if (readyGroupList.length) {
      html += '<div class="card" style="margin-bottom:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;"><span class="small strong">按公司一键确认绿灯提案：</span>';
      readyGroupList.forEach(function (g) {
        html += '<button type="button" class="btn sm primary" data-batch-co="' + E(g.company_id) + '" data-batch-name="' + E(g.company_name) + '" data-batch-tax="' + E(g.tax_no) + '" data-batch-color="' + E(g.color_tag || '#256b51') + '" data-batch-ids="' + E(g.ids.join(',')) + '"><span class="cmp-dot" style="background:' + E(g.color_tag || '#256b51') + ';margin-right:6px;"></span>' + E(g.company_name) + '（' + g.ids.length + ' 笔）</button>';
      });
      html += '</div>';
    }
    if (!items.length) {
      html += '<div class="ag-empty">所有活跃公司当前均无待复核提案。</div>';
      bodyEl.innerHTML = html;
      return;
    }
    html += '<div class="ag-list">';
    items.forEach(function (p) {
      var stCls = p.status === 'blocked' ? 'red' : (p.status === 'ready' ? 'jade' : 'amber');
      var stTxt = { blocked: '已拦截', risky: '有风险待确认', needs_info: '需要补充', ready: '待确认' }[p.status] || p.status;
      html += '<article class="ag-review-card" style="border-left-color:' + E(p.color_tag || '#256b51') + ';">';
      html += '<div class="ag-review-head">';
      html += '<div class="ag-co-line"><span class="cmp-dot" style="background:' + E(p.color_tag || '#256b51') + '"></span>' + E(p.company_name) + ' <span class="muted tiny">' + E(p.tax_no) + '</span></div>';
      html += '<span class="badge ' + stCls + '">' + E(stTxt) + '</span></div>';
      html += '<div class="ag-review-title">' + E(p.title) + '</div>';
      if (p.explanation) html += '<div class="ag-review-desc">' + E(p.explanation) + '</div>';
      html += '<div class="ag-review-actions">';
      html += '<button type="button" class="btn sm" data-enter-co="' + E(p.company_id) + '" data-enter-view="inbox/proposals">进入该公司查看</button>';
      if (p.status === 'ready' || p.status === 'risky') {
        html += '<button type="button" class="btn sm primary" data-confirm-co="' + E(p.company_id) + '" data-confirm-name="' + E(p.company_name) + '" data-confirm-pid="' + E(p.id) + '" data-confirm-title="' + E(p.title) + '">确认入账</button>';
      }
      html += '<button type="button" class="btn sm" data-reject-co="' + E(p.company_id) + '" data-reject-pid="' + E(p.id) + '">拒绝</button>';
      html += '</div></article>';
    });
    html += '</div>';
    bodyEl.innerHTML = html;

    bodyEl.querySelectorAll('[data-enter-co]').forEach(function (b) {
      b.addEventListener('click', function () { window.switchCompany(b.getAttribute('data-enter-co'), b.getAttribute('data-enter-view') || 'inbox'); });
    });
    bodyEl.querySelectorAll('[data-batch-co]').forEach(function (b) {
      b.addEventListener('click', function () {
        var cid = b.getAttribute('data-batch-co');
        var cname = b.getAttribute('data-batch-name');
        var ctax = b.getAttribute('data-batch-tax') || '';
        var ccolor = b.getAttribute('data-batch-color') || '#256b51';
        var ids = (b.getAttribute('data-batch-ids') || '').split(',').filter(Boolean);
        if (!ids.length) return;
        var modalHtml = '<h3>批量确认绿灯提案</h3>' +
          '<p class="muted small">以下 <b>' + ids.length + '</b> 笔提案已通过全部规则校验，请最后核对入账公司：</p>' +
          '<div class="card mt12" style="display:flex;align-items:center;gap:10px;"><span class="cmp-dot" style="background:' + E(ccolor) + ';width:12px;height:12px;"></span><div><b>' + E(cname) + '</b><div class="muted tiny">' + E(ctax) + '</div></div></div>' +
          '<div class="form-row mt12"><button type="button" class="btn primary" id="ag-batch-confirm-go">确认入账 ' + ids.length + ' 笔</button><button type="button" class="btn" data-act="close-modal">取消</button></div>';
        window.openModal(modalHtml);
        var goBtn = document.getElementById('ag-batch-confirm-go');
        if (goBtn) {
          goBtn.addEventListener('click', async function () {
            goBtn.disabled = true; goBtn.textContent = '入账中…';
            try {
              var res = await fetch('/api/c/' + encodeURIComponent(cid) + '/proposals/confirm-batch', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Company-Id': cid }, body: JSON.stringify({ ids: ids })
              });
              var d = await res.json();
              if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
              window.closeModal();
              window.toast('已批量入账：' + cname + ' · ' + ((d.posted && d.posted.length) || ids.length) + ' 笔');
              renderReview(root, bodyEl);
            } catch (e) {
              goBtn.disabled = false; goBtn.textContent = '确认入账 ' + ids.length + ' 笔';
              window.toast(e.message, 'err');
            }
          });
        }
      });
    });
    bodyEl.querySelectorAll('[data-confirm-pid]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var cid = b.getAttribute('data-confirm-co');
        var cname = b.getAttribute('data-confirm-name');
        var pid = b.getAttribute('data-confirm-pid');
        var title = b.getAttribute('data-confirm-title');
        if (!window.confirm('请二次核对入账公司！\n\n目标公司：' + cname + '\n提案：' + title + '\n\n确认无误后将正式过账。')) return;
        try {
          var res = await fetch('/api/c/' + encodeURIComponent(cid) + '/proposals/' + encodeURIComponent(pid) + '/confirm', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Company-Id': cid }, body: '{}'
          });
          var d = await res.json();
          if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
          window.toast('已入账：' + cname + ' · ' + ((d.voucher && d.voucher.no) || ''));
          renderReview(root, bodyEl);
        } catch (e) { window.toast(e.message, 'err'); }
      });
    });
    bodyEl.querySelectorAll('[data-reject-pid]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var cid = b.getAttribute('data-reject-co');
        var pid = b.getAttribute('data-reject-pid');
        var reason = window.prompt('请输入拒绝原因：', '暂不入账');
        if (reason == null) return;
        try {
          var res = await fetch('/api/c/' + encodeURIComponent(cid) + '/proposals/' + encodeURIComponent(pid) + '/reject', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Company-Id': cid }, body: JSON.stringify({ reason: reason })
          });
          var d = await res.json();
          if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
          window.toast('已拒绝该提案');
          renderReview(root, bodyEl);
        } catch (e) { window.toast(e.message, 'err'); }
      });
    });
  }

  async function renderCalendar(root, bodyEl) {
    var p = curPeriod();
    var data = await window.api('/api/agency/calendar' + (p ? '?period=' + encodeURIComponent(p) : ''));
    var groups = data.groups || [];
    var html = '<div class="ag-filter-bar"><span class="muted small">共 ' + (data.count || 0) + ' 项 · 待办 ' + (data.pending_count || 0) + ' · <b style="color:#b42318;">逾期 ' + (data.overdue_count || 0) + '</b></span>';
    html += '<label class="small" style="margin-left:auto;display:inline-flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="ag-cal-od"' + (_calOnlyOverdue ? ' checked' : '') + '> 仅看逾期</label></div>';

    var rendered = 0;
    groups.forEach(function (g) {
      var list = (g.items || []).filter(function (x) { return !_calOnlyOverdue || x.is_overdue; });
      if (!list.length) return;
      rendered += list.length;
      html += '<div class="ag-cal-group"><div class="ag-cal-date">截止日：' + E(g.due_at) + '（' + list.length + ' 项）</div>';
      list.forEach(function (it) {
        html += '<div class="ag-cal-item' + (it.is_overdue ? ' overdue' : '') + '">';
        html += '<div><div class="ag-co-line"><span class="cmp-dot" style="background:' + E(it.color_tag || '#256b51') + '"></span>' + E(it.short_name) + ' · ' + E(it.title) + '</div>';
        html += '<div class="muted tiny">' + E(it.period) + (it.is_overdue ? ' · <b style="color:#b42318;">已逾期 ' + (it.overdue_days || 0) + ' 天</b>' : '') + '</div></div>';
        html += '<button type="button" class="btn sm" data-enter-co="' + E(it.company_id) + '">去该公司处理</button></div>';
      });
      html += '</div>';
    });
    if (!rendered) html += '<div class="ag-empty">当前筛选条件下没有税务义务。</div>';
    bodyEl.innerHTML = html;
    bodyEl.querySelector('#ag-cal-od').addEventListener('change', function () {
      _calOnlyOverdue = this.checked; renderCalendar(root, bodyEl);
    });
    bodyEl.querySelectorAll('[data-enter-co]').forEach(function (b) {
      b.addEventListener('click', function () { window.switchCompany(b.getAttribute('data-enter-co'), 'tax'); });
    });
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(new Error('读取文件失败：' + file.name)); };
      r.readAsDataURL(file);
    });
  }

  async function renderIntake(root, bodyEl) {
    var html = '<div class="ag-dropzone" id="ag-dropzone">';
    html += '<h3>拖入多张数电票，自动按税号分拣到对应公司</h3>';
    html += '<p>支持 XML / OFD / PDF / JSON 多选上传。未匹配到系统内活跃公司或存在歧义的发票会被安全拦下，绝不乱塞。</p>';
    html += '<input type="file" id="ag-file-input" multiple accept=".xml,.ofd,.pdf,.json" style="display:none;">';
    html += '</div>';
    html += '<div id="ag-dispatch-out">';
    if (!_lastDispatch && window.__qfLastDispatch) { _lastDispatch = window.__qfLastDispatch; window.__qfLastDispatch = null; }
    if (_lastDispatch) html += dispatchResultHtml(_lastDispatch);
    html += '</div>';
    bodyEl.innerHTML = html;
    if (_lastDispatch) bindDispatchActions(bodyEl.querySelector('#ag-dispatch-out'), _lastDispatch);

    var dz = bodyEl.querySelector('#ag-dropzone');
    var inp = bodyEl.querySelector('#ag-file-input');
    dz.addEventListener('click', function () { inp.click(); });
    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('drag'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('drag'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault(); dz.classList.remove('drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });
    inp.addEventListener('change', function () {
      if (inp.files && inp.files.length) handleFiles(inp.files);
    });

    async function handleFiles(fileList) {
      var out = bodyEl.querySelector('#ag-dispatch-out');
      out.innerHTML = '<div class="loading">正在解析并按税号匹配分拣…</div>';
      try {
        var files = [];
        for (var i = 0; i < fileList.length; i++) {
          var f = fileList[i];
          var b64 = await fileToBase64(f);
          files.push({ filename: f.name, mime: f.type || '', content_base64: b64 });
        }
        var data = await window.api('/api/agency/intake/dispatch', { method: 'POST', body: { files: files, auto_propose: true } });
        _lastDispatch = data;
        out.innerHTML = dispatchResultHtml(data);
        bindDispatchActions(out, data);
      } catch (e) {
        out.innerHTML = '<div class="ag-empty" style="color:#b42318;">分拣失败：' + E(e.message) + '</div>';
      }
    }
  }

  function inferPrefillFromUnmatched(r) {
    var bTax = String(r.buyer_tax_no || '').trim();
    var sTax = String(r.seller_tax_no || '').trim();
    var pickTax = bTax, pickName = String(r.buyer || '').trim();
    if (/^914403/.test(bTax)) { pickTax = bTax; pickName = String(r.buyer || '').trim(); }
    else if (/^914403/.test(sTax)) { pickTax = sTax; pickName = String(r.seller || '').trim(); }
    else if (!bTax && sTax) { pickTax = sTax; pickName = String(r.seller || '').trim(); }
    var shortName = pickName.replace(/^深圳市?/, '').replace(/(科技|信息|贸易|咨询|实业|网络)?(有限|股份)责任?公司$/, '').trim() || pickName.slice(0, 6);
    var distMatch = pickName.match(/(福田|南山|宝安|龙岗|龙华|罗湖|盐田|光明|坪山|大鹏)/);
    var district = distMatch ? distMatch[1] + '区' : '';
    return { name: pickName, short_name: shortName, tax_no: pickTax, district: district };
  }

  function dispatchResultHtml(data) {
    var sm = data.summary || {};
    var html = '<div class="muted small" style="margin-bottom:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;"><span>本次处理 ' + (sm.total || 0) + ' 份：已分拣 <b>' + (sm.dispatched || 0) + '</b> · 自动生成提案 <b>' + (sm.proposals_created || 0) + '</b> · 重复 ' + (sm.duplicate || 0) + ' · 未匹配 ' + (sm.unmatched || 0) + ' · 歧义 ' + (sm.ambiguous || 0) + ' · 解析失败 ' + (sm.parse_error || 0) + '</span>' + ((sm.proposals_created || 0) > 0 ? '<a class="btn sm primary" href="#/agency/review">去例外复核一键确认 →</a>' : '') + '</div>';
    html += '<div class="ag-list">';
    (data.results || []).forEach(function (r, idx) {
      html += '<div class="ag-dispatch-row">';
      if (r.status === 'dispatched') {
        html += '<div><div class="ag-co-line"><span class="cmp-dot" style="background:' + E(r.color_tag || '#256b51') + '"></span>' + E(r.filename) + ' → ' + E(r.short_name) + ' <span class="badge jade">' + (r.direction === 'sale' ? '销项' : '进项') + (r.duplicate ? '·重复' : '') + '</span>' + (r.proposal_id ? ' <span class="badge ' + (r.proposal_status === 'ready' ? 'jade' : 'amber') + '">已生提案</span>' : '') + '</div>';
        html += '<div class="muted tiny">票号 ' + E(r.invoice_no || '—') + ' · 合计 ' + F(r.total_cents || 0) + (r.proposal_title ? ' · ' + E(r.proposal_title) : '') + '</div></div>';
        html += '<button type="button" class="btn sm" data-enter-co="' + E(r.company_id) + '">查看该公司提案</button>';
      } else if (r.status === 'unmatched' && (r.buyer_tax_no || r.seller_tax_no)) {
        var pf = inferPrefillFromUnmatched(r);
        html += '<div><b>' + E(r.filename) + '</b> <span class="badge amber">未匹配</span><div class="muted tiny">' + E(r.reason || '') + (pf.tax_no ? ' · 可建：' + E(pf.name) + ' (' + E(pf.tax_no) + ')' : '') + '</div></div>';
        html += '<button type="button" class="btn sm primary" data-create-from-inv="' + idx + '">一键用此税号建公司</button>';
      } else {
        html += '<div><b>' + E(r.filename) + '</b> <span class="badge amber">' + E(r.status === 'unmatched' ? '未匹配' : (r.status === 'ambiguous' ? '需人工选择' : '解析失败')) + '</span><div class="muted tiny">' + E(r.reason || r.error || '') + '</div></div>';
      }
      html += '</div>';
    });
    html += '</div>';
    return html;
  }

  function bindDispatchActions(out, data) {
    out.querySelectorAll('[data-enter-co]').forEach(function (b) {
      b.addEventListener('click', function () { window.switchCompany(b.getAttribute('data-enter-co'), 'inbox/proposals'); });
    });
    out.querySelectorAll('[data-create-from-inv]').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = Number(b.getAttribute('data-create-from-inv'));
        var r = data && data.results && data.results[idx];
        if (!r || !window.CompaniesPage || !window.CompaniesPage.openCreateModal) return;
        var pf = inferPrefillFromUnmatched(r);
        window.CompaniesPage.openCreateModal(function (co) {
          window.toast('已建账「' + co.name + '」，请重新拖入该发票即可自动分拣成稿');
        }, pf);
      });
    });
  }

  async function render(root, param) {
    var tab = TABS.some(function (t) { return t.key === param; }) ? param : 'overview';
    root.innerHTML = '<div class="ag-page">' + headerHtml(tab) + '<div id="ag-body"><div class="loading">正在汇总全部活跃公司…</div></div></div>';
    bindHeader(root, tab);
    var bodyEl = root.querySelector('#ag-body');
    if (tab === 'overview') await renderOverview(root, bodyEl);
    else if (tab === 'matrix') await renderMatrix(root, bodyEl);
    else if (tab === 'review') await renderReview(root, bodyEl);
    else if (tab === 'calendar') await renderCalendar(root, bodyEl);
    else if (tab === 'intake') await renderIntake(root, bodyEl);
  }

  window.AgencyPage = { render: render };
})();

/* 代账接管向导、批量历史处理与 AI 税局核验闭环（无构建原生 JS） */
(function () {
  'use strict';

  var W = {
    step: 1,
    bookkeeping_mode: 'takeover_from_agency',
    established_date: '',
    takeover_period: '',
    takeover_date: '',
    boundary_policy: 'by_period',
    default_agency_status: 'agency_unverified',
    preview: null,
    boundary_overrides: {},
  };

  function E(s) {
    return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s);
  }
  function defaultTakeoverPeriod() {
    if (window.S && window.S.period) return window.S.period;
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }

  function verifyBannerHtml(t) {
    var tk = (t && t.takeover) || (window.S && window.S.boot && window.S.boot.company) || {};
    var unverified = Array.isArray(t && t.agency_unverified) ? t.agency_unverified : [];
    var isTakeover = tk.bookkeeping_mode === 'takeover_from_agency';
    if (!isTakeover) return '';
    if (tk.handover_verified && unverified.length === 0) return '';
    var desc = unverified.length > 0
      ? '还有 <b>' + unverified.length + ' 项</b>原代账历史期任务待核验，且建议完成电子税务局办税员解绑与扣缴端密码重置。'
      : '代账接管后请完成电子税务局办税员解绑与自然人扣缴端密码重置核验。';
    return '<div class="tk-verify-banner" id="tk-verify-banner">' +
      '<div><b>代账接管核验未完成</b><br><span>' + desc + '</span></div>' +
      '<div class="tk-verify-banner-actions">' +
        '<button type="button" class="btn primary sm" data-act="tk-start-verify">发起 AI 核验</button>' +
      '</div>' +
    '</div>';
  }

  function mergeTipHtml(o) {
    if (!o || !o.need_agency_data_merge) return '';
    return '<div class="tk-merge-tip">⚠ 季度中途接管：申报本季前请合并原代账已发生的期初月度数据（开票/收入/利润），避免漏报或重复申报。</div>';
  }

  function evidenceChips(o) {
    var refs = Array.isArray(o && o.evidence_refs) ? o.evidence_refs : [];
    if (!refs.length) return '';
    return '<div>' + refs.map(function (r) {
      return '<span class="tk-ev-chip">📎 ' + E(r.filename || r.name || r.doc_id || '回执') + '</span>';
    }).join('') + '</div>';
  }

  function agencyFoldHtml(list) {
    var items = Array.isArray(list) ? list : [];
    if (!items.length) return '';
    var rows = items.map(function (o) {
      var bc = o.requires_boundary_confirm ? ' <span class="badge amber">跨边界待确认</span>' : '';
      return '<div class="tk-agency-row" data-id="' + E(o.id) + '">' +
        '<div class="tk-agency-main">' +
          '<div class="tk-agency-title">' + E(o.title) + ' <span class="badge amber">代账未核验</span>' + bc + '</div>' +
          '<div class="tk-agency-detail">属期 ' + E((o.period_start_month || o.period) + (o.period_end_month && o.period_end_month !== o.period_start_month ? ' ~ ' + o.period_end_month : '')) + ' · 截止 ' + E(o.due_at) + ' · ' + E(o.system || '') + (o.note ? ' · ' + E(o.note.slice(0, 80)) : '') + '</div>' +
          evidenceChips(o) +
        '</div>' +
        '<div class="tk-agency-actions">' +
          '<button type="button" class="btn sm primary" data-act="tk-verify-one" data-id="' + E(o.id) + '">确认已办结</button>' +
          '<button type="button" class="btn sm" data-act="tk-upload-evidence" data-id="' + E(o.id) + '">上传回执</button>' +
          '<button type="button" class="btn sm" data-act="tk-reopen-one" data-id="' + E(o.id) + '">转回待办（补报）</button>' +
          '<button type="button" class="btn sm" data-act="tk-go-verify-one" data-id="' + E(o.id) + '">去核验</button>' +
        '</div>' +
      '</div>';
    }).join('');
    return '<details class="tk-agency-fold" id="tk-agency-fold">' +
      '<summary>代账历史期核对（共 ' + items.length + ' 项）</summary>' +
      '<div class="tk-agency-list">' + rows + '</div>' +
    '</details>';
  }

  function settingsCardHtml(c) {
    var modeText = c.bookkeeping_mode === 'takeover_from_agency' ? '从代账公司接管' : '成立即自记账';
    var verifiedBadge = c.bookkeeping_mode === 'takeover_from_agency'
      ? (c.handover_verified ? ' <span class="badge jade">已完成核验</span>' : ' <span class="badge amber">待核验</span>')
      : '';
    return '<div class="card mt12">' +
      '<div class="row between"><h3 class="h3">记账模式与代账接管</h3><button type="button" class="btn sm primary" data-act="tk-open-wizard">打开接管向导</button></div>' +
      '<div class="kv"><span>当前模式</span><span class="v">' + modeText + verifiedBadge + '</span></div>' +
      '<div class="kv"><span>自记账起始账期</span><span class="v mono">' + E(c.takeover_period || '—') + '</span></div>' +
      '<div class="kv"><span>边界判定策略</span><span class="v">' + (c.boundary_policy === 'by_due_date' ? '按申报截止日' : '按所属期（推荐）') + '</span></div>' +
      '<div class="kv"><span>公司成立日期</span><span class="v mono">' + E(c.established_date || '—') + '</span></div>' +
    '</div>';
  }

  function wizardStepBar() {
    var names = ['1. 记账起点', '2. 接管账期', '3. 边界确认', '4. 预览应用'];
    return '<div class="tk-wizard-steps">' + names.map(function (n, idx) {
      var i = idx + 1;
      var cls = 'tk-wizard-step' + (i === W.step ? ' active' : (i < W.step ? ' done' : ''));
      return '<div class="' + cls + '">' + n + '</div>';
    }).join('') + '</div>';
  }

  function renderWizard() {
    var body = '';
    if (W.step === 1) {
      body = '<p class="muted small">选择公司当前的记账起点，避免历史代账账期误报为逾期。</p>' +
        '<label class="tk-radio-card' + (W.bookkeeping_mode === 'self_managed' ? ' selected' : '') + '">' +
          '<input type="radio" name="tk-mode" value="self_managed"' + (W.bookkeeping_mode === 'self_managed' ? ' checked' : '') + '> <b>成立即自记账</b><div class="tiny">公司成立起全部任务由自己记账申报，保持待办状态。</div>' +
        '</label>' +
        '<label class="tk-radio-card' + (W.bookkeeping_mode === 'takeover_from_agency' ? ' selected' : '') + '">' +
          '<input type="radio" name="tk-mode" value="takeover_from_agency"' + (W.bookkeeping_mode === 'takeover_from_agency' ? ' checked' : '') + '> <b>从代账公司接管</b><div class="tiny">历史账期默认归属原代账，避免在「已逾期」里刷屏。</div>' +
        '</label>' +
        '<div class="form-row mt12"><label class="tiny">公司成立日期（可选）<input id="tk-est-date" class="form-input" type="date" value="' + E(W.established_date) + '"></label></div>' +
        '<div class="form-row mt12"><button type="button" class="btn primary" data-act="tk-wiz-next">下一步</button><button type="button" class="btn" data-act="close-modal">取消</button></div>';
    } else if (W.step === 2) {
      body = '<p class="muted small">设定开始自行记账的账期（YYYY-MM）及历史任务默认归属状态。</p>' +
        '<div class="form-row"><label class="tiny" style="flex:1">自记账起始账期<input id="tk-period" class="form-input" type="month" value="' + E(W.takeover_period || defaultTakeoverPeriod()) + '"></label>' +
        '<label class="tiny" style="flex:1">交接日期（默认当月1日）<input id="tk-date" class="form-input" type="date" value="' + E(W.takeover_date) + '"></label></div>' +
        '<div class="form-row mt8"><label class="tiny" style="flex:1">边界判定规则<select id="tk-policy" class="form-input">' +
          '<option value="by_period"' + (W.boundary_policy === 'by_period' ? ' selected' : '') + '>按所属期（推荐，跨边界单独确认）</option>' +
          '<option value="by_due_date"' + (W.boundary_policy === 'by_due_date' ? ' selected' : '') + '>按申报截止日</option>' +
        '</select></label>' +
        '<label class="tiny" style="flex:1">历史期默认状态<select id="tk-def-status" class="form-input">' +
          '<option value="agency_unverified"' + (W.default_agency_status === 'agency_unverified' ? ' selected' : '') + '>代账未核验（推荐，底部折叠核对）</option>' +
          '<option value="done_by_agency"' + (W.default_agency_status === 'done_by_agency' ? ' selected' : '') + '>已由原代账办结（默认隐藏）</option>' +
        '</select></label></div>' +
        '<div class="form-row mt12"><button type="button" class="btn" data-act="tk-wiz-prev">上一步</button><button type="button" class="btn primary" data-act="tk-wiz-next">下一步：确认边界</button></div>';
    } else if (W.step === 3) {
      var bc = (W.preview && W.preview.boundary_confirm) || [];
      var qm = (W.preview && W.preview.quarter_merge) || [];
      var bcHtml = bc.length
        ? '<div class="tk-boundary-list">' + bc.map(function (b) {
            var cur = W.boundary_overrides[b.id] || b.proposed_status || 'agency_unverified';
            return '<div class="tk-boundary-item">' +
              '<div><b>' + E(b.title) + '</b><div class="tiny">属期 ' + E(b.period_start_month) + (b.period_end_month !== b.period_start_month ? '~' + E(b.period_end_month) : '') + ' · 截止 ' + E(b.due_at) + '</div></div>' +
              '<select class="form-input tk-bc-sel" data-id="' + E(b.id) + '" style="width:170px">' +
                '<option value="agency_unverified"' + (cur === 'agency_unverified' ? ' selected' : '') + '>归原代账（待核验）</option>' +
                '<option value="done_by_agency"' + (cur === 'done_by_agency' ? ' selected' : '') + '>归原代账（已办结）</option>' +
                '<option value="pending"' + (cur === 'pending' ? ' selected' : '') + '>留给我自己（待办）</option>' +
              '</select>' +
            '</div>';
          }).join('') + '</div>'
        : '<div class="empty">没有需要显式确认的跨边界任务。</div>';
      var qmHtml = qm.length
        ? '<div class="tk-merge-tip mt8">检测到季度中途接管：<b>' + qm.map(function (q) { return E(q.title); }).join('、') + '</b> 将保持待办并打上期初数据合并提醒。</div>'
        : '';
      body = '<p class="muted small">以下任务属期在接管前，但申报截止日在接管后（跨边界），请明确归属：</p>' + bcHtml + qmHtml +
        '<div class="form-row mt12"><button type="button" class="btn" data-act="tk-wiz-prev">上一步</button><button type="button" class="btn primary" data-act="tk-wiz-next">下一步：预览变更</button></div>';
    } else {
      var pv = W.preview || {};
      var toAgency = pv.to_agency || [];
      var toPending = pv.to_pending || [];
      var ovCount = Object.keys(W.boundary_overrides || {}).length;
      body = '<div class="card">' +
        '<div class="kv"><span>记账模式</span><span class="v">' + (W.bookkeeping_mode === 'takeover_from_agency' ? '从代账公司接管' : '成立即自记账') + '</span></div>' +
        '<div class="kv"><span>接管起始账期</span><span class="v mono">' + E(W.takeover_period || '—') + '</span></div>' +
        '<div class="kv"><span>将转为代账状态</span><span class="v">' + toAgency.length + ' 项</span></div>' +
        '<div class="kv"><span>将恢复为待办</span><span class="v">' + toPending.length + ' 项</span></div>' +
        '<div class="kv"><span>跨边界显式确认</span><span class="v">' + ovCount + ' 项（将锁定不被自动重算覆盖）</span></div>' +
        '<div class="kv"><span>受保护跳过</span><span class="v">自记账完成 ' + (pv.skipped_done_self_count || 0) + ' 项 · 人工锁定 ' + (pv.skipped_manual_count || 0) + ' 项</span></div>' +
      '</div>' +
      '<div class="form-row mt12"><button type="button" class="btn" data-act="tk-wiz-prev">上一步</button><button type="button" class="btn primary" data-act="tk-wiz-apply">确认并应用</button><button type="button" class="btn" data-act="close-modal">取消</button></div>';
    }
    window.openModal('<h3>代账接管配置向导</h3>' + wizardStepBar() + body);
  }

  async function openWizard() {
    try {
      var r = await window.api('/api/company/takeover');
      var c = r.config || {};
      W.step = 1;
      W.bookkeeping_mode = c.bookkeeping_mode || 'takeover_from_agency';
      W.established_date = c.established_date || '';
      W.takeover_period = c.takeover_period || defaultTakeoverPeriod();
      W.takeover_date = c.takeover_date || '';
      W.boundary_policy = c.boundary_policy || 'by_period';
      W.default_agency_status = 'agency_unverified';
      W.boundary_overrides = {};
      W.preview = null;
      renderWizard();
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  async function wizardNext() {
    if (W.step === 1) {
      var sel = document.querySelector('input[name="tk-mode"]:checked');
      if (sel) W.bookkeeping_mode = sel.value;
      var est = document.getElementById('tk-est-date');
      W.established_date = est ? est.value.trim() : '';
      if (W.bookkeeping_mode === 'self_managed') {
        await fetchPreview();
        W.step = 4;
      } else {
        W.step = 2;
      }
      renderWizard();
    } else if (W.step === 2) {
      var pe = document.getElementById('tk-period');
      var dt = document.getElementById('tk-date');
      var po = document.getElementById('tk-policy');
      var ds = document.getElementById('tk-def-status');
      W.takeover_period = pe ? pe.value.trim() : '';
      W.takeover_date = dt ? dt.value.trim() : '';
      W.boundary_policy = po ? po.value : 'by_period';
      W.default_agency_status = ds ? ds.value : 'agency_unverified';
      if (!/^\d{4}-\d{2}$/.test(W.takeover_period)) { window.toast('请选择有效的自记账起始账期', 'err'); return; }
      await fetchPreview();
      W.step = 3;
      renderWizard();
    } else if (W.step === 3) {
      document.querySelectorAll('.tk-bc-sel').forEach(function (el) {
        W.boundary_overrides[el.dataset.id] = el.value;
      });
      W.step = 4;
      renderWizard();
    }
  }

  function wizardPrev() {
    if (W.step === 4 && W.bookkeeping_mode === 'self_managed') W.step = 1;
    else if (W.step > 1) W.step -= 1;
    renderWizard();
  }

  async function fetchPreview() {
    W.preview = await window.api('/api/company/takeover/preview', {
      method: 'POST',
      body: {
        established_date: W.established_date || null,
        bookkeeping_mode: W.bookkeeping_mode,
        takeover_period: W.takeover_period || null,
        takeover_date: W.takeover_date || null,
        boundary_policy: W.boundary_policy,
        default_agency_status: W.default_agency_status,
      },
    });
  }

  async function wizardApply() {
    try {
      var r = await window.api('/api/company/takeover', {
        method: 'POST',
        body: {
          established_date: W.established_date || null,
          bookkeeping_mode: W.bookkeeping_mode,
          takeover_period: W.takeover_period || null,
          takeover_date: W.takeover_date || null,
          boundary_policy: W.boundary_policy,
          default_agency_status: W.default_agency_status,
          boundary_overrides: W.boundary_overrides,
        },
      });
      if (window.S && window.S.boot && window.S.boot.company && r.config) {
        Object.assign(window.S.boot.company, r.config);
      }
      window.closeModal();
      window.toast('接管配置已保存并完成重算');
      await window.renderRoute();
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  function openBulkAgencyModal() {
    var defPeriod = defaultTakeoverPeriod();
    window.openModal(
      '<h3>批量处理历史逾期</h3>' +
      '<p class="muted small">一键将指定账期之前仍为「待办」的历史任务转为代账状态，并写入接管起始账期。已完成（自记账）和人工锁定的记录不会被覆盖。</p>' +
      '<div class="form-row"><label class="tiny" style="flex:1">自记账起始账期（此期之前归代账）<input id="tk-bulk-period" class="form-input" type="month" value="' + E(defPeriod) + '"></label>' +
      '<label class="tiny" style="flex:1">目标状态<select id="tk-bulk-status" class="form-input"><option value="agency_unverified">代账未核验（底部折叠核对）</option><option value="done_by_agency">已由原代账办结（默认隐藏）</option></select></label></div>' +
      '<div class="form-row mt12"><button type="button" class="btn primary" data-act="tk-bulk-confirm">确认批量转换</button><button type="button" class="btn" data-act="close-modal">取消</button></div>'
    );
  }

  async function submitBulkAgency() {
    var pe = document.getElementById('tk-bulk-period');
    var st = document.getElementById('tk-bulk-status');
    var cutoff = pe ? pe.value.trim() : '';
    var agencyStatus = st ? st.value : 'agency_unverified';
    if (!/^\d{4}-\d{2}$/.test(cutoff)) { window.toast('请选择有效账期', 'err'); return; }
    try {
      var r = await window.api('/api/obligations/batch-agency', {
        method: 'POST',
        body: { cutoff_period: cutoff, agency_status: agencyStatus },
      });
      if (window.S && window.S.boot && window.S.boot.company && r.config) {
        Object.assign(window.S.boot.company, r.config);
      }
      window.closeModal();
      window.toast('已将 ' + ((r.summary && r.summary.changed_to_agency) || 0) + ' 项历史任务转为代账状态');
      await window.renderRoute();
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  async function verifyOne(id) {
    try {
      await window.api('/api/takeover/verify-tasks', {
        method: 'POST',
        body: { task_ids: [id], evidence_refs: [], note: '人工确认原代账已办结' },
      });
      window.toast('已确认为原代账已办结');
      await window.renderRoute();
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  function reopenOne(id) {
    window.openModal(
      '<h3>转回待办（补报）</h3>' +
      '<p class="muted small">确认该任务存在漏报或需自行补报？转回后将锁定为人工覆盖，不会再被接管重算自动改回。</p>' +
      '<input id="tk-reopen-reason" class="form-input" placeholder="原因（必填，如：税局未查到申报记录，需补报）">' +
      '<div class="form-row mt12"><button type="button" class="btn primary" data-act="tk-reopen-confirm" data-id="' + E(id) + '">确认转回待办</button><button type="button" class="btn" data-act="close-modal">取消</button></div>'
    );
  }

  async function submitReopen(id) {
    var el = document.getElementById('tk-reopen-reason');
    var reason = el ? el.value.trim() : '';
    if (!reason) { window.toast('请填写转回待办的原因', 'err'); return; }
    try {
      await window.api('/api/takeover/reopen-tasks', {
        method: 'POST',
        body: { task_ids: [id], reason: reason },
      });
      window.closeModal();
      window.toast('已转回待办并锁定人工覆盖');
      await window.renderRoute();
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  function uploadEvidence(id) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,application/pdf';
    input.onchange = function () {
      var f = input.files && input.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = async function () {
        try {
          var b64 = String(reader.result || '').split(',')[1] || '';
          await window.api('/api/obligations/' + encodeURIComponent(id) + '/evidence', {
            method: 'POST',
            body: { filename: f.name, mime: f.type || 'application/octet-stream', content_base64: b64 },
          });
          window.toast('回执已上传并关联');
          await window.renderRoute();
        } catch (e) { window.toast(e.message || String(e), 'err'); }
      };
      reader.readAsDataURL(f);
    };
    input.click();
  }

  async function startAiVerification(targetTaskIds) {
    var ids = Array.isArray(targetTaskIds) ? targetTaskIds.filter(Boolean) : [];
    try {
      var qs = ids.length ? ('?target_task_ids=' + encodeURIComponent(ids.join(','))) : '';
      var info = await window.api('/api/company/takeover' + qs);
      var ctx = info.verification_context || { intent: 'handover_tax_verify', target_task_ids: ids };
      var promptText = ids.length
        ? ('请帮我核验原代账历史期任务（' + ids.join('、') + '），先确认核验范围并引导我核对税局记录。')
        : '请发起代账接管后的税局核验与权限交接闭环，先输出本次核验范围摘要并分步引导我核对。';
      if (window.Dsh && window.Dsh.connected && window.DshChat && typeof window.DshChat.askWithSkill === 'function') {
        await window.DshChat.askWithSkill('handover_tax_verify', promptText, ctx);
        return;
      }
      var conv = await window.api('/api/conversations', { method: 'POST', body: { title: '代账接管 · 税局核验', period: window.S.period } });
      var cid = conv.conversation.id;
      await window.api('/api/chat', { method: 'POST', body: { conversation_id: cid, period: window.S.period, message: promptText, skill: 'handover_tax_verify', context: ctx } });
      window.location.hash = '#/chat/' + cid;
    } catch (e) { window.toast(e.message || String(e), 'err'); }
  }

  async function handleAction(act, el) {
    if (act === 'tk-open-wizard') { await openWizard(); return true; }
    if (act === 'tk-wiz-next') { await wizardNext(); return true; }
    if (act === 'tk-wiz-prev') { wizardPrev(); return true; }
    if (act === 'tk-wiz-apply') { await wizardApply(); return true; }
    if (act === 'tk-bulk-agency') { openBulkAgencyModal(); return true; }
    if (act === 'tk-bulk-confirm') { await submitBulkAgency(); return true; }
    if (act === 'tk-verify-one') { await verifyOne(el.dataset.id); return true; }
    if (act === 'tk-reopen-one') { reopenOne(el.dataset.id); return true; }
    if (act === 'tk-reopen-confirm') { await submitReopen(el.dataset.id); return true; }
    if (act === 'tk-upload-evidence') { uploadEvidence(el.dataset.id); return true; }
    if (act === 'tk-start-verify') { await startAiVerification([]); return true; }
    if (act === 'tk-go-verify-one') { await startAiVerification([el.dataset.id]); return true; }
    return false;
  }

  window.Takeover = {
    verifyBannerHtml: verifyBannerHtml,
    mergeTipHtml: mergeTipHtml,
    agencyFoldHtml: agencyFoldHtml,
    settingsCardHtml: settingsCardHtml,
    openWizard: openWizard,
    openBulkAgencyModal: openBulkAgencyModal,
    startAiVerification: startAiVerification,
    handleAction: handleAction,
  };
})();

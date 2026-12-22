/* P2 快捷操作层：全窗口随手拖放 + ⌘K 全站命令面板 */
(function () {
  'use strict';

  function E(s) { return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s); }

  function hasFilePayload(e) {
    var dt = e && e.dataTransfer;
    if (!dt || !dt.types) return false;
    for (var i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === 'Files') return true;
    }
    return false;
  }

  function isInsideLocalDropzone(target) {
    return !!(target && target.closest && target.closest('#invoice-drop, #ag-dropzone'));
  }

  function ensureOverlay() {
    var el = document.getElementById('qf-drop-overlay');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'qf-drop-overlay';
    el.className = 'qf-drop-overlay hidden';
    el.innerHTML =
      '<div class="qf-drop-box">' +
        '<div class="qf-drop-title">松手即刻处理资料</div>' +
        '<div class="qf-drop-sub" id="qf-drop-sub">自动识别发票（XML/OFD/PDF/JSON）、银行流水（CSV/XLSX）与工资表（CSV/JSON），并自动生成待确认草稿。</div>' +
      '</div>';
    document.body.appendChild(el);
    return el;
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(new Error('读取文件失败：' + file.name)); };
      r.readAsDataURL(file);
    });
  }

  function isInvoiceFile(file) {
    var name = String((file && file.name) || '').toLowerCase();
    return /\.(xml|ofd|pdf)$/.test(name);
  }

  async function handleGlobalDrop(files) {
    if (!files || !files.length) return;
    var S = window.S || {};
    var multiCo = Array.isArray(S.companies) && S.companies.length > 1;
    var allInv = files.every(isInvoiceFile);
    if ((multiCo || S.view === 'agency') && allInv) {
      if (typeof window.toast === 'function') window.toast('正在按税号分拣并生成提案（' + files.length + ' 份）…');
      try {
        var payload = [];
        for (var i = 0; i < files.length; i++) {
          var f = files[i];
          var b64 = await fileToDataUrl(f);
          payload.push({ filename: f.name, mime: f.type || '', content_base64: b64 });
        }
        var res = await window.api('/api/agency/intake/dispatch', { method: 'POST', body: { files: payload, auto_propose: true } });
        window.__qfLastDispatch = res;
        var sm = res.summary || {};
        if (typeof window.toast === 'function') {
          window.toast('已分拣 ' + (sm.dispatched || 0) + ' 份 · 生成提案 ' + (sm.proposals_created || 0) + ' 笔' + (sm.unmatched ? ' · 未匹配 ' + sm.unmatched + ' 份' : ''));
        }
        location.hash = '#/agency/intake';
      } catch (e) {
        if (typeof window.toast === 'function') window.toast('分拣失败：' + e.message, 'err');
      }
      return;
    }
    if (typeof window.handleInboxDropFiles === 'function') {
      await window.handleInboxDropFiles(files);
      if (S.view !== 'inbox') location.hash = S.companyId ? '#/c/' + encodeURIComponent(S.companyId) + '/inbox/proposals' : '#/inbox/proposals';
    }
  }

  var _dragDepth = 0;
  function initGlobalDrop() {
    window.addEventListener('dragenter', function (e) {
      if (!hasFilePayload(e)) return;
      if (isInsideLocalDropzone(e.target)) return;
      e.preventDefault();
      _dragDepth++;
      var ov = ensureOverlay();
      var S = window.S || {};
      var sub = document.getElementById('qf-drop-sub');
      if (sub) {
        sub.textContent = (Array.isArray(S.companies) && S.companies.length > 1)
          ? '多公司模式：发票将自动按税号分拣到对应公司并生成待确认草稿；流水/工资将导入当前公司。'
          : '自动识别发票（XML/OFD/PDF/JSON）、银行流水（CSV/XLSX）与工资表（CSV/JSON），并自动生成待确认草稿。';
      }
      ov.classList.remove('hidden');
    });
    window.addEventListener('dragover', function (e) {
      if (!hasFilePayload(e)) return;
      if (isInsideLocalDropzone(e.target)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', function (e) {
      if (_dragDepth > 0) _dragDepth--;
      if (_dragDepth === 0 || !e.relatedTarget) {
        _dragDepth = 0;
        var ov = document.getElementById('qf-drop-overlay');
        if (ov) ov.classList.add('hidden');
      }
    });
    window.addEventListener('drop', function (e) {
      if (isInsideLocalDropzone(e.target)) {
        _dragDepth = 0;
        var ov0 = document.getElementById('qf-drop-overlay');
        if (ov0) ov0.classList.add('hidden');
        return;
      }
      if (!hasFilePayload(e)) return;
      e.preventDefault();
      _dragDepth = 0;
      var ov = document.getElementById('qf-drop-overlay');
      if (ov) ov.classList.add('hidden');
      var files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) handleGlobalDrop(files);
    });
  }

  /* ───────────────────────── ⌘K 全站命令面板 ───────────────────────── */
  function setPeriod(p) {
    if (!/^\d{4}-\d{2}$/.test(p)) return;
    var S = window.S || {};
    S.period = p;
    try {
      if (S.companyId) localStorage.setItem('ai-ledger-period-' + S.companyId, p);
      localStorage.setItem('ai-ledger-period', p);
    } catch (e) {}
    if (typeof window.toast === 'function') window.toast('已切换到账期 ' + p);
    if (typeof window.renderRoute === 'function') window.renderRoute();
  }

  function prevMonth(p) {
    var m = String(p || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return '';
    var y = Number(m[1]), mo = Number(m[2]) - 1;
    if (mo < 1) { y--; mo = 12; }
    return y + '-' + String(mo).padStart(2, '0');
  }

  async function openPalette() {
    var S = window.S || {};
    var companies = Array.isArray(S.companies) ? S.companies : [];
    try {
      var data = await window.api('/api/agency/companies');
      if (data && Array.isArray(data.companies)) {
        companies = data.companies;
        S.companies = companies;
      }
    } catch (e) {}

    var html = '<h2>命令面板 <span class="muted small">（⌘K · 切公司 / 切账期 / 跳页面 / 执行动作）</span></h2>' +
      '<input id="qf-cmd-q" class="form-input" placeholder="输入公司名、税号、账期（如 2026-11）、页面或动作…" style="width:100%;margin:10px 0 8px;">' +
      '<div id="qf-cmd-list" class="qf-list"></div>';
    window.openModal(html);

    var inp = document.getElementById('qf-cmd-q');
    var box = document.getElementById('qf-cmd-list');
    var activeIdx = 0;
    var visible = [];

    function buildItems(kw) {
      var k = String(kw || '').trim().toLowerCase();
      var cid = S.companyId ? '#/c/' + encodeURIComponent(S.companyId) : '#';
      var out = [];

      // 若输入了 YYYY-MM，置顶切换账期命令
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(k)) {
        out.push({
          group: '账期',
          title: '切换到账期 ' + k,
          sub: '立即重载当前页面数据',
          run: function () { setPeriod(k); }
        });
      }

      // 切换公司
      companies.forEach(function (c) {
        var cur = c.id === S.companyId;
        var hay = (c.name + ' ' + (c.short_name || '') + ' ' + (c.tax_no || '')).toLowerCase();
        if (k && !hay.includes(k)) return;
        out.push({
          group: '切换公司',
          dot: c.color_tag || '#256b51',
          title: c.name + (cur ? '（当前）' : '') + (c.status === 'archived' ? '（已归档）' : ''),
          sub: (c.tax_no || '') + ' · 凭证 ' + (c.voucher_count || 0) + ' 张',
          run: function () { if (typeof window.switchCompany === 'function') window.switchCompany(c.id, 'today'); }
        });
      });

      // 快速跳转
      var navs = [
        ['今天', cid + '/today', '驾驶舱与 4 步月度通关条'],
        ['收资料与拍板', cid + '/inbox', '发票 / 银行流水 / 工资 / 提案批确认'],
        ['账本', cid + '/ledger', '凭证查询与冲销'],
        ['报表', cid + '/reports', '利润表 / 资产负债表 / 现金流量表'],
        ['资产与折旧', cid + '/assets', '固定资产、待摊费用与研发支出'],
        ['税务与申报', cid + '/tax', '按季估算、政策依据与逾期义务'],
        ['月结锁定', cid + '/close', '结账检查清单与原地消卡点'],
        ['问 AI', cid + '/chat', 'DSH 操作员对话'],
        ['全局工作台', '#/agency/overview', '代账跨公司总览、客户矩阵与批量收票'],
        ['公司管理', '#/companies', '新建空白公司、导出交接包与归档'],
        ['系统说明', '#/guide', '多公司防串账与 6 步工作流'],
        ['设置', cid + '/settings', '公司档案、政策库与备份']
      ];
      navs.forEach(function (n) {
        if (k && !(n[0] + ' ' + n[2]).toLowerCase().includes(k)) return;
        out.push({
          group: '快速跳转',
          title: n[0],
          sub: n[2],
          run: function () { location.hash = n[1]; }
        });
      });

      // 常用动作
      var curP = S.period || '';
      var pm = prevMonth(curP);
      var actions = [
        ['新建公司', '创建干净的深圳市小规模独立账套', function () {
          if (window.CompaniesPage && window.CompaniesPage.openCreateModal) window.CompaniesPage.openCreateModal();
        }],
        ['一键沿用本月工资并生提案', '基于上月工资或花名册生成 ' + curP + ' 提案', function () {
          if (typeof window.payrollCarryForward === 'function') window.payrollCarryForward();
        }],
        ['立即备份当前账套', '生成 SQLite 快照备份', async function () {
          try {
            await window.api('/api/backup', { method: 'POST', body: {} });
            if (typeof window.toast === 'function') window.toast('已完成账套备份');
          } catch (e) { if (typeof window.toast === 'function') window.toast(e.message, 'err'); }
        }],
        ['启动新手引导', '交互式 6 步导览（随时问 AI）', function () {
          if (window.Onboarding && window.Onboarding.start) window.Onboarding.start(0);
        }]
      ];
      if (pm) {
        actions.unshift(['切到上月账期（' + pm + '）', '快速查看上一月份凭证与报表', function () { setPeriod(pm); }]);
      }
      actions.forEach(function (a) {
        if (k && !(a[0] + ' ' + a[1]).toLowerCase().includes(k)) return;
        out.push({ group: '常用动作', title: a[0], sub: a[1], run: a[2] });
      });

      return out;
    }

    function draw() {
      visible = buildItems(inp ? inp.value : '');
      if (activeIdx >= visible.length) activeIdx = 0;
      if (activeIdx < 0) activeIdx = 0;
      if (!visible.length) {
        box.innerHTML = '<div class="muted small" style="padding:14px 8px;">没有匹配的命令。可输入 <b>YYYY-MM</b> 直接切账期。</div>';
        return;
      }
      var lastG = '';
      var html = '';
      visible.forEach(function (it, i) {
        if (it.group !== lastG) {
          html += '<div class="qf-group">' + E(it.group) + '</div>';
          lastG = it.group;
        }
        html += '<button type="button" class="qf-item' + (i === activeIdx ? ' active' : '') + '" data-qf-idx="' + i + '">' +
          (it.dot ? '<span class="cmp-dot" style="background:' + E(it.dot) + '"></span>' : '') +
          '<span class="qf-item-main"><b>' + E(it.title) + '</b><span class="qf-item-sub">' + E(it.sub || '') + '</span></span>' +
          (i === activeIdx ? '<span class="qf-kbd">↵</span>' : '') +
        '</button>';
      });
      box.innerHTML = html;
      box.querySelectorAll('[data-qf-idx]').forEach(function (b) {
        b.addEventListener('click', function () {
          var idx = Number(b.getAttribute('data-qf-idx'));
          runAt(idx);
        });
      });
    }

    function runAt(idx) {
      var it = visible[idx];
      if (!it) return;
      window.closeModal();
      it.run();
    }

    draw();
    if (inp) {
      inp.focus();
      inp.addEventListener('input', function () { activeIdx = 0; draw(); });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          activeIdx = Math.min(visible.length - 1, activeIdx + 1);
          draw();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          activeIdx = Math.max(0, activeIdx - 1);
          draw();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          runAt(activeIdx);
        }
      });
    }
  }

  initGlobalDrop();
  window.QuickFlow = { openPalette: openPalette, handleGlobalDrop: handleGlobalDrop };
})();

/* 公司管理页（#/companies）与顶栏公司切换器 / ⌘K 快捷切换 */
(function () {
  'use strict';

  var COLORS = ['#256b51', '#2c5d8f', '#8c5a2b', '#7a3e65', '#4b5563', '#0f766e', '#9a3412', '#4338ca'];

  function E(s) { return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s); }

  function renderSwitcherBtn() {
    var btn = document.getElementById('company-switcher');
    if (!btn || !window.S) return;
    var co = (window.S.boot && window.S.boot.company) || (window.S.companies || []).find(function (c) { return c.id === window.S.companyId; });
    if (!co) {
      btn.innerHTML = '<span class="cmp-switcher-name">选择公司</span>';
      return;
    }
    var taxTail = co.tax_no ? String(co.tax_no).slice(-4) : '';
    var label = co.short_name || co.name || co.id;
    var color = co.color_tag || '#256b51';
    var arch = co.status === 'archived' ? '（只读）' : '';
    btn.title = (co.name || label) + (co.tax_no ? ' · ' + co.tax_no : '') + '（点击或按 ⌘K 切换）';
    btn.innerHTML =
      '<span class="cmp-dot" style="background:' + E(color) + '"></span>' +
      '<span class="cmp-switcher-name">' + E(label + arch) + '</span>' +
      (taxTail ? '<span class="cmp-switcher-tax">' + E(taxTail) + '</span>' : '') +
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 9l6 6 6-6"/></svg>';
  }

  async function openSwitcherModal() {
    var data;
    try {
      data = await window.api('/api/agency/companies');
    } catch (e) {
      window.toast('加载公司列表失败：' + e.message, 'err');
      return;
    }
    var list = (data && data.companies) || [];
    window.S.companies = list;
    var html = '<h2>切换公司 <span class="muted small">（快捷键 ⌘K）</span></h2>';
    html += '<input id="cmp-switch-q" class="form-input" placeholder="输入公司简称、全称或税号搜索…" style="width:100%;margin:10px 0 12px;">';
    html += '<div id="cmp-switch-list" style="display:flex;flex-direction:column;gap:8px;max-height:340px;overflow:auto;"></div>';
    html += '<div class="row mt12" style="justify-content:space-between;display:flex;gap:8px;">';
    html += '<button type="button" class="btn sm" id="cmp-switch-manage">管理全部公司</button>';
    html += '<button type="button" class="btn sm primary" id="cmp-switch-new">+ 新建公司</button>';
    html += '</div>';
    window.openModal(html);

    function draw(kw) {
      var k = String(kw || '').trim().toLowerCase();
      var box = document.getElementById('cmp-switch-list');
      if (!box) return;
      var filtered = list.filter(function (c) {
        if (!k) return true;
        return (c.name || '').toLowerCase().includes(k) ||
          (c.short_name || '').toLowerCase().includes(k) ||
          (c.tax_no || '').toLowerCase().includes(k);
      });
      if (!filtered.length) {
        box.innerHTML = '<div class="muted small" style="padding:12px 0;">没有找到匹配的公司</div>';
        return;
      }
      box.innerHTML = filtered.map(function (c) {
        var cur = c.id === window.S.companyId;
        return '<button type="button" class="btn" data-pick-cmp="' + E(c.id) + '" style="justify-content:flex-start;text-align:left;padding:10px 12px;width:100%;border-color:' + (cur ? 'var(--jade,#256b51)' : 'var(--line,#e2ddd1)') + ';">' +
          '<span class="cmp-dot" style="background:' + E(c.color_tag || '#256b51') + ';margin-right:8px;"></span>' +
          '<span style="flex:1;min-width:0;">' +
            '<b style="display:block;font-size:13.5px;">' + E(c.name) + (cur ? ' <span class="badge jade">当前</span>' : '') + (c.status === 'archived' ? ' <span class="badge">已归档</span>' : '') + '</b>' +
            '<span class="muted tiny">' + E(c.tax_no) + ' · 凭证 ' + (c.voucher_count || 0) + ' 张</span>' +
          '</span></button>';
      }).join('');
      box.querySelectorAll('[data-pick-cmp]').forEach(function (b) {
        b.addEventListener('click', function () {
          var id = b.getAttribute('data-pick-cmp');
          window.closeModal();
          if (id && typeof window.switchCompany === 'function') {
            window.switchCompany(id, 'today');
          }
        });
      });
    }

    draw('');
    var q = document.getElementById('cmp-switch-q');
    if (q) {
      q.focus();
      q.addEventListener('input', function () { draw(q.value); });
    }
    var mBtn = document.getElementById('cmp-switch-manage');
    if (mBtn) mBtn.addEventListener('click', function () { window.closeModal(); location.hash = '#/companies'; });
    var nBtn = document.getElementById('cmp-switch-new');
    if (nBtn) nBtn.addEventListener('click', function () { window.closeModal(); openCreateModal(); });
  }

  function openCreateModal(onDone, prefill) {
    prefill = prefill || {};
    var selectedColor = COLORS[1];
    var html = '<h2>新建公司</h2>';
    html += '<p class="muted small" style="margin:6px 0 12px;">当前版本面向 <b>深圳市 · 增值税小规模纳税人 · 《小企业会计准则》</b>。新建后将获得干净的独立空白账套，不会混入任何演示数据。</p>';
    html += '<div class="form-grid" style="display:flex;flex-direction:column;gap:10px;">';
    html += '<label class="small">公司全称 *<input id="nc-name" class="form-input" value="' + E(prefill.name || '') + '" placeholder="例如：深圳示例科技有限公司" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">简称（用于顶栏显示，可留空）<input id="nc-short" class="form-input" value="' + E(prefill.short_name || '') + '" placeholder="例如：示例科技" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">统一社会信用代码（税号）*<input id="nc-tax" class="form-input" value="' + E(prefill.tax_no || '') + '" placeholder="18 位信用代码" style="width:100%;margin-top:4px;"></label>';
    html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">';
    html += '<label class="small">所在区（深圳市）<input id="nc-district" class="form-input" value="' + E(prefill.district || '') + '" placeholder="如：南山区 / 福田区" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">账套年度<input id="nc-fy" type="number" class="form-input" value="2026" style="width:100%;margin-top:4px;"></label>';
    html += '</div>';
    html += '<label class="small">主管税务机关（选填）<input id="nc-auth" class="form-input" value="' + E(prefill.authority || '') + '" placeholder="如：国家税务总局深圳市南山区税务局" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">区分颜色<div class="color-swatches" id="nc-colors">' +
      COLORS.map(function (c, i) {
        return '<button type="button" class="color-swatch' + (i === 1 ? ' selected' : '') + '" data-color="' + c + '" style="background:' + c + '" aria-label="' + c + '"></button>';
      }).join('') + '</div></label>';
    html += '<div id="nc-err" class="tiny" style="color:#b42318;"></div>';
    html += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px;">';
    html += '<button type="button" class="btn" data-act="close-modal">取消</button>';
    html += '<button type="button" class="btn primary" id="nc-submit">创建并进入</button>';
    html += '</div></div>';
    window.openModal(html);

    document.querySelectorAll('#nc-colors .color-swatch').forEach(function (sw) {
      sw.addEventListener('click', function () {
        document.querySelectorAll('#nc-colors .color-swatch').forEach(function (x) { x.classList.remove('selected'); });
        sw.classList.add('selected');
        selectedColor = sw.getAttribute('data-color');
      });
    });

    document.getElementById('nc-submit').addEventListener('click', async function () {
      var errEl = document.getElementById('nc-err');
      var name = (document.getElementById('nc-name').value || '').trim();
      var tax = (document.getElementById('nc-tax').value || '').trim();
      if (!name || !tax) { errEl.textContent = '请填写公司全称和统一社会信用代码'; return; }
      errEl.textContent = '';
      var btn = this;
      btn.disabled = true;
      try {
        var r = await window.api('/api/agency/companies', {
          method: 'POST',
          body: {
            name: name,
            short_name: (document.getElementById('nc-short').value || '').trim() || undefined,
            tax_no: tax,
            region: '深圳',
            taxpayer_type: 'small_scale',
            standard: 'small_enterprise',
            district: (document.getElementById('nc-district').value || '').trim() || undefined,
            authority: (document.getElementById('nc-auth').value || '').trim() || undefined,
            fiscal_year: Number(document.getElementById('nc-fy').value) || 2026,
            color_tag: selectedColor
          }
        });
        window.closeModal();
        window.toast('已创建公司：' + r.company.name);
        if (typeof onDone === 'function') onDone(r.company);
        else if (typeof window.switchCompany === 'function') window.switchCompany(r.company.id, 'today');
      } catch (e) {
        errEl.textContent = e.message;
        btn.disabled = false;
      }
    });
  }

  function openEditModal(c, onDone) {
    var selectedColor = c.color_tag || COLORS[0];
    var html = '<h2>编辑公司信息</h2>';
    html += '<div style="display:flex;flex-direction:column;gap:10px;margin-top:10px;">';
    html += '<label class="small">公司全称<input id="ec-name" class="form-input" value="' + E(c.name) + '" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">简称<input id="ec-short" class="form-input" value="' + E(c.short_name) + '" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">所在区（深圳市）<input id="ec-district" class="form-input" value="' + E(c.district || '') + '" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">主管税务机关<input id="ec-auth" class="form-input" value="' + E(c.authority || '') + '" style="width:100%;margin-top:4px;"></label>';
    html += '<label class="small">区分颜色<div class="color-swatches" id="ec-colors">' +
      COLORS.map(function (col) {
        return '<button type="button" class="color-swatch' + (col === selectedColor ? ' selected' : '') + '" data-color="' + col + '" style="background:' + col + '"></button>';
      }).join('') + '</div></label>';
    html += '<div id="ec-err" class="tiny" style="color:#b42318;"></div>';
    html += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px;">';
    html += '<button type="button" class="btn" data-act="close-modal">取消</button>';
    html += '<button type="button" class="btn primary" id="ec-submit">保存</button>';
    html += '</div></div>';
    window.openModal(html);

    document.querySelectorAll('#ec-colors .color-swatch').forEach(function (sw) {
      sw.addEventListener('click', function () {
        document.querySelectorAll('#ec-colors .color-swatch').forEach(function (x) { x.classList.remove('selected'); });
        sw.classList.add('selected');
        selectedColor = sw.getAttribute('data-color');
      });
    });

    document.getElementById('ec-submit').addEventListener('click', async function () {
      try {
        await window.api('/api/agency/companies/' + encodeURIComponent(c.id), {
          method: 'POST',
          body: {
            name: (document.getElementById('ec-name').value || '').trim(),
            short_name: (document.getElementById('ec-short').value || '').trim(),
            district: (document.getElementById('ec-district').value || '').trim(),
            authority: (document.getElementById('ec-auth').value || '').trim(),
            color_tag: selectedColor
          }
        });
        window.closeModal();
        window.toast('已更新公司信息');
        if (typeof onDone === 'function') onDone();
      } catch (e) {
        document.getElementById('ec-err').textContent = e.message;
      }
    });
  }

  async function renderCompaniesPage(root) {
    var data = await window.api('/api/agency/companies');
    var list = data.companies || [];
    window.S.companies = list;

    var html = '<div class="page-head" style="display:flex;justify-content:space-between;align-items:flex-end;gap:12px;margin-bottom:18px;flex-wrap:wrap;">';
    html += '<div><h1 style="margin:0 0 6px;">公司管理</h1><div class="muted small">每家公司独立账套、物理隔离防串账 · 当前适用：深圳市 · 增值税小规模纳税人</div></div>';
    html += '<div style="display:flex;gap:8px;"><a class="btn" href="#/guide">看系统说明</a><button type="button" class="btn primary" id="cmp-add-btn">+ 新建公司</button></div>';
    html += '</div>';

    html += '<div class="cmp-grid">';
    list.forEach(function (c) {
      var isCur = c.id === window.S.companyId;
      var isArch = c.status === 'archived';
      html += '<article class="cmp-card' + (isCur ? ' current' : '') + (isArch ? ' archived' : '') + '" style="border-top-color:' + E(c.color_tag || '#256b51') + ';">';
      html += '<div class="cmp-card-head"><div class="cmp-card-title">' + E(c.name) + '</div><div style="display:flex;gap:4px;flex-shrink:0;">';
      if (isCur) html += '<span class="badge jade">当前</span>';
      if (c.is_default) html += '<span class="badge">默认</span>';
      if (isArch) html += '<span class="badge amber">已归档·只读</span>';
      html += '</div></div>';
      html += '<div class="cmp-card-meta">税号：' + E(c.tax_no) + '<br>地区：' + E(c.region || '深圳') + (c.district ? ' · ' + E(c.district) : '') + ' · 小规模纳税人<br>凭证 ' + (c.voucher_count || 0) + ' 张 · 待确认提案 ' + (c.pending_proposals || 0) + ' 个 · 发票 ' + (c.invoice_count || 0) + ' 张</div>';
      if (!c.integrity_ok) html += '<div class="tiny" style="color:#b42318;">完整性校验异常：请检查账套文件税号</div>';
      html += '<div class="cmp-card-actions">';
      html += '<button type="button" class="btn sm primary" data-cmp-act="enter" data-cid="' + E(c.id) + '">进入账套</button>';
      html += '<button type="button" class="btn sm" data-cmp-act="edit" data-cid="' + E(c.id) + '">编辑</button>';
      html += '<a class="btn sm" href="/api/agency/companies/' + encodeURIComponent(c.id) + '/handover" target="_blank">导出交接包</a>';
      if (!isArch && !c.is_default) {
        html += '<button type="button" class="btn sm" data-cmp-act="default" data-cid="' + E(c.id) + '">设为默认</button>';
      }
      if (!isArch) {
        html += '<button type="button" class="btn sm" data-cmp-act="archive" data-cid="' + E(c.id) + '">归档</button>';
      } else {
        html += '<button type="button" class="btn sm" data-cmp-act="unarchive" data-cid="' + E(c.id) + '">恢复</button>';
      }
      html += '</div></article>';
    });
    html += '</div>';

    root.innerHTML = html;

    document.getElementById('cmp-add-btn').addEventListener('click', function () {
      openCreateModal(function (co) { window.switchCompany(co.id, 'today'); });
    });

    root.querySelectorAll('[data-cmp-act]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var act = btn.getAttribute('data-cmp-act');
        var cid = btn.getAttribute('data-cid');
        var co = list.find(function (x) { return x.id === cid; });
        if (!co) return;
        try {
          if (act === 'enter') {
            window.switchCompany(cid, 'today');
          } else if (act === 'edit') {
            openEditModal(co, function () { renderCompaniesPage(root); });
          } else if (act === 'default') {
            await window.api('/api/agency/companies/' + encodeURIComponent(cid) + '/set-default', { method: 'POST' });
            window.toast('已将「' + co.short_name + '」设为默认公司');
            renderCompaniesPage(root);
          } else if (act === 'archive') {
            if (!window.confirm('确认归档「' + co.name + '」？\n归档后变为只读锁定状态，可查账与导出，但不能继续记账（可随时恢复）。')) return;
            await window.api('/api/agency/companies/' + encodeURIComponent(cid) + '/archive', { method: 'POST' });
            window.toast('已归档并锁定为只读');
            if (cid === window.S.companyId) {
              var next = list.find(function (x) { return x.id !== cid && x.status === 'active'; });
              if (next) { await window.switchCompany(next.id, 'companies'); return; }
            }
            renderCompaniesPage(root);
          } else if (act === 'unarchive') {
            await window.api('/api/agency/companies/' + encodeURIComponent(cid) + '/unarchive', { method: 'POST' });
            window.toast('已恢复「' + co.short_name + '」');
            renderCompaniesPage(root);
          }
        } catch (e) {
          window.toast(e.message, 'err');
        }
      });
    });
  }

  // 全局 ⌘K / Ctrl+K 快捷键打开全站命令面板（回退到公司切换器）
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (window.QuickFlow && typeof window.QuickFlow.openPalette === 'function') {
        window.QuickFlow.openPalette();
      } else {
        openSwitcherModal();
      }
    }
  });

  window.CompaniesPage = {
    render: renderCompaniesPage,
    renderSwitcherBtn: renderSwitcherBtn,
    openSwitcherModal: openSwitcherModal,
    openCreateModal: openCreateModal
  };
})();

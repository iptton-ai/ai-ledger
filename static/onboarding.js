/* 6 步交互式新手引导：真实联动跳转 + 高亮锚点 + 每步内置「问 AI」 */
(function () {
  'use strict';

  var STORAGE_KEY = 'ai-ledger-onboarding-v2';
  var STEPS = [
    {
      title: '认识顶栏「公司门牌」',
      desc: '无论你在哪个页面，顶部始终显示当前公司的专属色点、简称和税号后 4 位。点击它或按 ⌘K 就能搜索切换公司，切换时会自动清空上一家公司缓存，杜绝串账。',
      route: function () { return null; },
      selector: '#company-switcher',
      asks: ['多公司切换时如何保证不会串账？', '怎么同时打开两家公司记账？']
    },
    {
      title: '全局工作台：一眼看清所有客户',
      desc: '从代账公司视角汇总所有活跃公司：哪几家还在收资料、哪几家有被拦提案、哪几家逼近 30 万免税线或有逾期税事，都在这里集中展示。',
      route: function () { return '#/agency/overview'; },
      selector: '.ag-funnel, .ag-tabs',
      asks: ['全局总览里的 5 个阶段是怎么划分的？', '30 万起征点告警线是什么意思？']
    },
    {
      title: '公司管理：独立空白建账与归档锁定',
      desc: '点击「新建公司」会创建一个完全空白的深圳市小规模账套，不会混入任何演示数据。停服或转出的客户可一键导出交接包并归档为只读。',
      route: function () { return '#/companies'; },
      selector: '#cmp-add-btn',
      asks: ['新建空白公司里有哪些初始科目？', '归档后的公司还能查账和恢复吗？']
    },
    {
      title: '批量收票：按税号自动分拣',
      desc: '把一叠数电票拖进「批量收票」，系统会核对票面购销方税号自动送进对应公司。匹配不到或双方都在库内时会安全拦下，绝不乱塞。',
      route: function () { return '#/agency/intake'; },
      selector: '.ag-dropzone',
      asks: ['如果发票税号谁也匹配不上会怎么处理？', '重复上传同一张发票会怎样？']
    },
    {
      title: 'AI 出草稿，你来拍板过账',
      desc: '进入任意公司的「资料收集」，AI 会帮你把发票/流水/工资整理成待确认提案，并检查小规模进项不得抵扣、借贷平衡等规则。只有你亲手确认才会正式记账。',
      route: function () {
        var cid = window.S && window.S.companyId;
        return cid ? '#/c/' + encodeURIComponent(cid) + '/inbox' : '#/inbox';
      },
      selector: '.content',
      asks: ['为什么 AI 不能直接记账，而要先出提案？', '记错了已经过账的凭证怎么办？']
    },
    {
      title: '随时问账房 / 问 AI',
      desc: '任何页面遇到不懂的数字或流程，点右下角「问账房」都能立刻看到确定性解释和政策依据；想进一步追问，再点「继续问 AI」。',
      route: function () { return null; },
      selector: '#assistant-fab',
      asks: ['这页的数字是怎么算出来的？', '我是新手，每月 1 到 15 号先做什么？']
    }
  ];

  var _idx = -1;
  var _cardEl = null;
  var _highlighted = null;

  function E(s) { return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s); }

  function clearHighlight() {
    if (_highlighted) {
      _highlighted.classList.remove('ob-highlight');
      _highlighted = null;
    }
  }

  function applyHighlight(selector) {
    clearHighlight();
    if (!selector) return;
    var el = document.querySelector(selector);
    if (!el) return;
    el.classList.add('ob-highlight');
    _highlighted = el;
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
  }

  function askAi(q) {
    var text = String(q || '').trim();
    if (!text) return;
    if (window.Assistant && typeof window.Assistant.open === 'function') {
      window.Assistant.open(text);
    } else if (typeof window.toast === 'function') {
      window.toast('请点击右下角「问账房」提问：' + text);
    }
  }

  function saveState(obj) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(obj)); } catch (e) {}
  }

  function readState() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { return null; }
  }

  function isCompleted() {
    var s = readState();
    return !!(s && s.completed);
  }

  function renderCard() {
    if (_idx < 0 || _idx >= STEPS.length) { stop(false); return; }
    var st = STEPS[_idx];
    if (!_cardEl) {
      _cardEl = document.createElement('div');
      _cardEl.className = 'ob-card';
      _cardEl.id = 'onboarding-card';
      document.body.appendChild(_cardEl);
    }

    var dots = STEPS.map(function (_, i) {
      return '<span class="ob-dot' + (i === _idx ? ' active' : (i < _idx ? ' done' : '')) + '"></span>';
    }).join('');
    var chips = st.asks.map(function (q) {
      return '<button type="button" class="ob-chip" data-ob-ask="' + E(q) + '">问 AI：' + E(q) + '</button>';
    }).join('');

    _cardEl.innerHTML =
      '<div class="ob-head"><span class="ob-step-meta">新手引导 · 第 ' + (_idx + 1) + ' / ' + STEPS.length + ' 步</span><button type="button" class="ob-close" id="ob-close-btn" title="暂不引导">×</button></div>' +
      '<div class="ob-dots">' + dots + '</div>' +
      '<h3>' + E(st.title) + '</h3>' +
      '<p class="ob-desc">' + E(st.desc) + '</p>' +
      '<div class="ob-ask-box">' +
        '<div class="ob-ask-chips">' + chips + '</div>' +
        '<div class="ob-ask-row"><input id="ob-ask-input" class="ob-ask-input" placeholder="对这一步有疑问？直接问 AI…"><button type="button" class="btn sm" id="ob-ask-send">提问</button></div>' +
      '</div>' +
      '<div class="ob-foot">' +
        '<button type="button" class="btn sm" id="ob-skip-btn">暂不引导</button>' +
        '<div class="ob-foot-right">' +
          (_idx > 0 ? '<button type="button" class="btn sm" id="ob-prev-btn">上一步</button>' : '') +
          '<button type="button" class="btn sm primary" id="ob-next-btn">' + (_idx === STEPS.length - 1 ? '完成' : '下一步') + '</button>' +
        '</div>' +
      '</div>';

    _cardEl.querySelector('#ob-close-btn').addEventListener('click', function () { stop(false); });
    _cardEl.querySelector('#ob-skip-btn').addEventListener('click', function () { stop(true); });
    var prev = _cardEl.querySelector('#ob-prev-btn');
    if (prev) prev.addEventListener('click', function () { go(_idx - 1); });
    _cardEl.querySelector('#ob-next-btn').addEventListener('click', function () {
      if (_idx >= STEPS.length - 1) {
        stop(true);
        if (typeof window.toast === 'function') window.toast('已完成新手引导，随时可从「系统说明」或顶栏重新打开');
      } else {
        go(_idx + 1);
      }
    });
    _cardEl.querySelectorAll('[data-ob-ask]').forEach(function (b) {
      b.addEventListener('click', function () { askAi(b.getAttribute('data-ob-ask')); });
    });
    var inp = _cardEl.querySelector('#ob-ask-input');
    var send = _cardEl.querySelector('#ob-ask-send');
    send.addEventListener('click', function () { askAi(inp.value); });
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') askAi(inp.value); });
  }

  function go(index) {
    _idx = Math.max(0, Math.min(STEPS.length - 1, index));
    saveState({ completed: false, step: _idx });
    var st = STEPS[_idx];
    var targetHash = typeof st.route === 'function' ? st.route() : null;
    if (targetHash && location.hash !== targetHash) {
      location.hash = targetHash;
    }
    renderCard();
    setTimeout(function () { applyHighlight(st.selector); }, 280);
  }

  function start(stepIndex) {
    go(typeof stepIndex === 'number' ? stepIndex : 0);
  }

  function stop(markDone) {
    clearHighlight();
    if (_cardEl) { _cardEl.remove(); _cardEl = null; }
    _idx = -1;
    if (markDone) saveState({ completed: true, step: STEPS.length });
  }

  window.Onboarding = {
    start: start,
    stop: stop,
    isCompleted: isCompleted,
    steps: STEPS
  };
})();

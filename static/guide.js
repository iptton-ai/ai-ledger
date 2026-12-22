/* 系统说明页（#/guide）：面向老板、会计与代账人员的工作流程与防串账讲解 */
(function () {
  'use strict';

  var STEPS = [
    {
      n: '1',
      title: '建账或接管老账（公司管理）',
      what: '点击「新建公司」，填写全称、统一社会信用代码、深圳市所属区和专属颜色标记。',
      behind: '系统背后会为这家公司单独建一个干净的空白账套（含标准 66 科目、常用明细、当年 12 个开放月份与深圳小规模税务日历），绝不混入别家公司的余额或演示票据。',
      ask: '新建一家深圳市小规模公司后，账套里有哪些初始科目和税务事项？'
    },
    {
      n: '2',
      title: '选对公司再开工（顶栏切换 / ⌘K）',
      what: '顶部始终显示当前公司的颜色点、简称与税号后 4 位。你也可以开两个浏览器标签页，分别处理不同公司。',
      behind: '每次切换公司，系统会立刻取消上一家公司未完成的请求并清空所有缓存；每次接口调用都会同时核对窗口地址与公司身份，防止慢响应把 A 公司数字画到 B 公司页面上。',
      ask: '多公司切换时，系统如何防止我把两家公司的账看混？'
    },
    {
      n: '3',
      title: '把票据、流水、工资放进「资料收集」',
      what: '上传数电票（XML/OFD/PDF）、导入银行流水（CSV/XLSX/JSON）、录入或沿用上月工资表。',
      behind: '系统自动读取票面内容并生成防重指纹，重复传票会被拦截；自动计算深圳 2026 社保基数上下限、个人/单位社保与累计预扣个税。',
      ask: '小规模纳税人收到增值税专用发票应该怎么入账？'
    },
    {
      n: '4',
      title: 'AI 出草稿，你来拍板过账',
      what: '让 AI 帮你生成记账提案（草稿），核对公司名称、金额和依据后，亲手点「确认入账」。',
      behind: 'AI 没有直接写账的权限。提交前系统会检查借贷是否平衡、是否违规抵扣进项税、日期是否落在已结账月份；已过账凭证不可修改删除，错了只能冲销重记。',
      ask: '为什么 AI 不能直接帮我记账，而要先生成待确认提案？'
    },
    {
      n: '5',
      title: '看报表、算税务、办月结',
      what: '在「报表」「税务」「月结」查看经营利润、本季估算税额，并逐项完成结账前检查。',
      behind: '所有金额用整数「分」精确计算；小规模季度 30 万以内普票免税、专票按 1% 缴，超 30 万全额按 1% 计税。注意：有销售额即使免税也要如实申报，不是零申报。',
      ask: '本季估算应缴怎么算的？什么情况下才是零申报？'
    },
    {
      n: '6',
      title: '备份、归档与客户交接',
      what: '每家公司独立备份；客户停服或转出时，一键导出「交接包 zip」并将公司「归档」。',
      behind: '归档会给这家公司加上只读锁：随时可查账、导出，但拒绝一切新增和修改，防止误操作；日后如需继续记账可随时恢复。',
      ask: '客户不合作了，怎么导出交接包并把公司归档锁定？'
    }
  ];

  var FAQS = [
    {
      q: 'AI 会不会把 A 公司的发票记到 B 公司？',
      a: '不会。AI 只能生成草稿提案，最终必须由你亲手确认；每次操作都绑定明确的公司编号，系统还会核对窗口路径、请求头和账套文件里的税号，任何一项对不上都会立刻拦截。'
    },
    {
      q: '为什么新建的公司里一条凭证都没有，现金是 ¥0.00？',
      a: '这是严格防串账的正常表现。新建公司一定是干净的空白账套，不会带入任何演示数据或默认公司的历史余额。'
    },
    {
      q: '可以同时开两个标签页分别给两家公司记账吗？',
      a: '可以。每个标签页的网址里都带着各自的公司编号，两边各自独立加载、互不覆盖。'
    },
    {
      q: '公司归档以后，还能查账和导出吗？',
      a: '可以。归档只是加上「只读锁」，查凭证、看报表、导出交接包都不受影响，只有新增、修改、过账等写入操作会被拒绝；点「恢复」即可重新记账。'
    }
  ];

  function askAi(question) {
    if (window.Assistant && typeof window.Assistant.open === 'function') {
      window.Assistant.open(question);
    } else if (typeof window.toast === 'function') {
      window.toast('右下角点「问账房」即可提问：' + question);
    }
  }

  function renderGuide(root) {
    var html = '<div class="guide-page">';
    html += '<section class="guide-hero">';
    html += '<h1>多公司记账 · 工作流程与系统说明</h1>';
    html += '<p>这份说明不讲代码，只帮你看懂「平时怎么操作」以及「系统在背后替你把了哪些关」。<br>当前适用范围：<b>深圳市 · 增值税小规模纳税人 · 《小企业会计准则》</b>。</p>';
    html += '<div class="guide-hero-actions">';
    html += '<button type="button" class="btn primary" id="guide-start-onboarding">启动 6 步交互式新手引导</button>';
    html += '<a class="btn" href="#/agency">打开全局工作台</a>';
    html += '<a class="btn" href="#/companies">去公司管理</a>';
    html += '<button type="button" class="btn" data-guide-ask="我是第一次用多公司版，先带我了解从建账到月结的完整顺序">问账房：带我快速看懂</button>';
    html += '</div></section>';

    html += '<section class="guide-section"><h2>四重防串账保护</h2><div class="guide-shields">';
    html += '<div class="guide-shield"><h3>1. 一公司一独立账套</h3><p>每家公司的数据放在各自独立的账套和备份目录里，物理分开，不会混在一张表里。</p></div>';
    html += '<div class="guide-shield"><h3>2. 门牌与税号双重核对</h3><p>每次操作都核对窗口地址、请求身份与账套文件税号，只要有一处不一致就立刻拦截。</p></div>';
    html += '<div class="guide-shield"><h3>3. 切换即清场</h3><p>切换公司时立即取消上一家公司还没返回的请求，清空缓存与助手上下文，绝不串数字。</p></div>';
    html += '<div class="guide-shield"><h3>4. 归档即上只读锁</h3><p>停服或转出的公司归档后只能查、不能改，需要时可随时恢复，防止误把新票记进老客户账。</p></div>';
    html += '</div></section>';

    html += '<section class="guide-section"><h2>日常记账 6 步工作流</h2><div class="guide-flow">';
    STEPS.forEach(function (s) {
      html += '<article class="guide-step">';
      html += '<div class="guide-step-num">' + s.n + '</div>';
      html += '<div class="guide-step-body">';
      html += '<h3>' + window.esc(s.title) + '</h3>';
      html += '<p>' + window.esc(s.what) + '</p>';
      html += '<div class="guide-step-behind"><b>系统背后为你做了什么：</b>' + window.esc(s.behind) + '</div>';
      html += '</div>';
      html += '<div class="guide-step-act"><button type="button" class="btn sm" data-guide-ask="' + window.esc(s.ask) + '">问 AI</button></div>';
      html += '</article>';
    });
    html += '</div></section>';

    html += '<section class="guide-section"><h2>常见问题</h2><div class="guide-faq">';
    FAQS.forEach(function (f) {
      html += '<details><summary>' + window.esc(f.q) + '</summary><div class="guide-faq-ans">' + window.esc(f.a) + '</div></details>';
    });
    html += '</div></section></div>';

    root.innerHTML = html;
    var obStart = root.querySelector('#guide-start-onboarding');
    if (obStart) {
      obStart.addEventListener('click', function () {
        if (window.Onboarding && typeof window.Onboarding.start === 'function') {
          window.Onboarding.start(0);
        }
      });
    }
    root.querySelectorAll('[data-guide-ask]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        askAi(btn.getAttribute('data-guide-ask') || '');
      });
    });
  }

  window.GuidePage = { render: renderGuide };
})();

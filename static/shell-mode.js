'use strict';

/* 壳模式（P1-3 / P4-1）
   决定 SPA 运行在哪种壳里：
     · URL 查询参数 ?shell=dsh|standalone 优先（同一内核被两个壳同时连接时各用各的模式）；
     · 否则读 /api/bootstrap.shell（或 /api/health.shell）；
     · 都没有时默认 standalone（独立桌面版 / 浏览器直开）。
   dsh 模式：隐藏「问 AI」导航，chat 页提示去 DSH 会话提问，不加载 DSH 网关；
   standalone 模式：chat 页走内核自带 AI（/api/chat + /api/conversations），不要求 DSH。 */
(function(root){
  function normalizeShell(v){
    var s = String(v == null ? '' : v).trim().toLowerCase();
    return (s === 'dsh' || s === 'standalone') ? s : '';
  }
  function fromQuery(search){
    try {
      if (typeof URLSearchParams !== 'undefined') {
        return normalizeShell(new URLSearchParams(search || '').get('shell'));
      }
    } catch (e) {}
    // 极简兜底（老浏览器 / 测试桩）
    var m = String(search || '').match(/[?&]shell=([^&#]+)/);
    if (!m) return '';
    try { return normalizeShell(decodeURIComponent(m[1])); } catch (e2) { return ''; }
  }
  function resolve(opts){
    opts = opts || {};
    var search = opts.search;
    if (search == null && typeof location !== 'undefined') search = location.search;
    var q = fromQuery(search);
    if (q) return { shell: q, source: 'query' };
    var b = normalizeShell(opts.bootShell) || normalizeShell(opts.healthShell);
    if (b) return { shell: b, source: 'server' };
    return { shell: 'standalone', source: 'default' };
  }
  function setBootShell(shell){
    var v = normalizeShell(shell);
    if (!v) return false;
    root.__AI_LEDGER_BOOT_SHELL = v;
    return true;
  }

  var api = {
    normalizeShell: normalizeShell,
    fromQuery: fromQuery,
    resolve: resolve,
    setBootShell: setBootShell
  };
  root.ShellMode = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));

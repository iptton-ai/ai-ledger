#!/usr/bin/env node
/**
 * 桌面版 standalone 冒烟（隔离数据副本 + 独立端口，不碰真实 data/、不重启 8790）。
 *
 * 用法（仓库根）：
 *   node scripts/e2e_desktop_standalone.mjs            # 内核冒烟：health / 页面 / bootstrap / /api/chat / 退出清理
 *   node scripts/e2e_desktop_standalone.mjs --electron # 再加真实 Electron：自动拉起内核 → 页面加载 → 页面内对话 → 退出清理；
 *                                                      # 以及「复用外部已运行内核且不误杀」
 *   node scripts/e2e_desktop_standalone.mjs --packaged # 再加打包后的 .app（electron-builder --dir 产物）：验证
 *                                                      # Resources/bin、Resources/static、userData/data 路径与退出清理
 *
 * 产物：var/qa-desktop/{data, shots/, *.log, summary.json}
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QA_DIR = path.join(ROOT, 'var', 'qa-desktop');
const DATA_DIR = path.join(QA_DIR, 'data');
const SHOTS_DIR = path.join(QA_DIR, 'shots');
const STATIC_DIR = path.join(ROOT, 'static');
const WITH_ELECTRON = process.argv.includes('--electron');
const WITH_PACKAGED = process.argv.includes('--packaged');
const results = [];

function resolveKernelBin() {
  if (process.env.LEDGER_SERVER_BIN) return process.env.LEDGER_SERVER_BIN;
  for (const rel of ['target/release/ai-ledger', 'target/debug/ai-ledger']) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) return p;
  }
  throw new Error('找不到内核二进制：请先在仓库根 cargo build --release（或设置 LEDGER_SERVER_BIN）');
}
const BIN = resolveKernelBin();

function pass(name, detail = '') {
  results.push({ name, detail, ok: true });
  console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
}
function check(cond, name, detail = '') {
  if (!cond) throw new Error(`${name}${detail ? ` — ${detail}` : ''}`);
  pass(name, detail);
}

// ─── 小工具 ──────────────────────────────────────────────────────────────────

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

// 不用系统临时端口（macOS 49152–65535，可能被别的进程立刻抢走）：固定用 18100–18899 里查到的空闲端口
let portCursor = 18100 + (process.pid % 700);
async function pickPort() {
  for (let i = 0; i < 800; i++) {
    const p = 18100 + ((portCursor++ - 18100) % 800);
    if (p === 8790 || p === 41790) continue;
    if (await portFree(p)) return p;
  }
  throw new Error('18100–18899 找不到空闲端口');
}

/** 用 node:http 直连本机（不走环境代理）。 */
function httpRequest(method, urlString, { body = null, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const payload = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      method,
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
        : {},
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function healthOk(port) {
  try {
    const r = await httpRequest('GET', `http://127.0.0.1:${port}/api/health`, { timeoutMs: 1200 });
    return r.status === 200 && r.json && r.json.ok === true ? r.json : null;
  } catch {
    return null;
  }
}

async function waitFor(fn, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

function baseEnv() {
  const env = { ...process.env };
  // 强制离线规则回复，避免冒烟触发真实模型调用；数据目录与端口全部显式覆盖
  delete env.AI_LEDGER_LLM_API_KEY;
  delete env.AI_LEDGER_DB;
  delete env.AI_LEDGER_HOME;
  delete env.AI_LEDGER_SHELL;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.LEDGER_WITH_DSH;
  return env;
}

function spawnKernel(port, logPath) {
  const env = {
    ...baseEnv(),
    AI_LEDGER_PORT: String(port),
    AI_LEDGER_DATA_DIR: DATA_DIR,
    AI_LEDGER_STATIC_DIR: STATIC_DIR,
    AI_LEDGER_SHELL: 'standalone',
  };
  const out = fs.openSync(logPath, 'a');
  const child = spawn(BIN, [], { cwd: ROOT, env, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  return child;
}

function waitExit(child, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, forced });
    });
  });
}

function listeningPid(port) {
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const pid = Number(String(r.stdout).trim().split(/\s+/)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readLog(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function prepare() {
  if (!fs.existsSync(path.join(ROOT, 'data', 'ai-ledger.db'))) {
    throw new Error('找不到 data/ai-ledger.db，无法准备隔离数据副本');
  }
  fs.rmSync(QA_DIR, { recursive: true, force: true });
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.cpSync(path.join(ROOT, 'data'), DATA_DIR, { recursive: true });
  // 副本里可能带着真实模型 Key：清掉模型配置，强制走离线规则回复（只改 var/qa-desktop 副本）
  const strip = [
    ['agency.db', "DELETE FROM global_settings WHERE key = 'ai_config';"],
    ['ai-ledger.db', "DELETE FROM app_settings WHERE key LIKE '%ai%';"],
  ];
  for (const [dbRel, sql] of strip) {
    const r = spawnSync('sqlite3', [path.join(DATA_DIR, dbRel), sql], { encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`清理隔离副本 ${dbRel} 的模型配置失败：${r.stderr || r.error?.message || r.status}`);
    }
  }
  console.log(`隔离数据副本：${DATA_DIR}`);
  console.log(`内核二进制：${BIN}`);
}

function packagedAppBinary() {
  const candidates = [
    'dist/mac-arm64/AI 账房.app/Contents/MacOS/AI 账房',
    'dist/mac/AI 账房.app/Contents/MacOS/AI 账房',
    'dist/mac-universal/AI 账房.app/Contents/MacOS/AI 账房',
  ];
  for (const rel of candidates) {
    const p = path.join(ROOT, 'desktop', rel);
    if (fs.existsSync(p)) return p;
  }
  throw new Error('找不到打包产物：先在 desktop 执行 `CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --dir`');
}

/** 从 App 日志的 `配置：{...}` 行解析配置 JSON。 */
function logConfig(logPath) {
  const line = readLog(logPath).split(/\r?\n/).find((l) => l.includes('[app] 配置：'));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf('配置：') + '配置：'.length));
  } catch {
    return null;
  }
}

// ─── 内核冒烟 ────────────────────────────────────────────────────────────────

async function kernelSmoke() {
  const port = await pickPort();
  const logPath = path.join(QA_DIR, 'kernel.log');
  console.log(`\n== 内核 standalone 冒烟：port=${port}`);
  const child = spawnKernel(port, logPath);
  try {
    const health = await waitFor(async () => {
      const h = await healthOk(port);
      return h && h.shell === 'standalone' ? h : null;
    }, 15000);
    check(Boolean(health), '内核 /api/health 就绪', `service=${health?.service} shell=${health?.shell} version=${health?.version}`);
    check(health.service === 'ai-ledger', 'health.service === ai-ledger');

    const page = await httpRequest('GET', `http://127.0.0.1:${port}/?shell=standalone`);
    check(page.status === 200 && /<div class="app">/.test(page.text), 'GET /?shell=standalone 返回 SPA 页面', `HTTP ${page.status}, ${page.text.length} bytes`);

    const boot = await httpRequest('GET', `http://127.0.0.1:${port}/api/bootstrap`);
    check(boot.status === 200 && boot.json && boot.json.shell === 'standalone', '/api/bootstrap.shell === standalone', `HTTP ${boot.status}`);

    const chat = await httpRequest('POST', `http://127.0.0.1:${port}/api/chat`, {
      body: { message: '你好', period: '2026-12' },
      timeoutMs: 15000,
    });
    check(chat.status === 200 && chat.json && chat.json.reply && chat.json.reply.content, 'POST /api/chat 离线回复可用', `HTTP ${chat.status} mode=${chat.json?.mode}`);
    check(Boolean(chat.json?.conversation_id), '对话已落库（返回 conversation_id）', chat.json?.conversation_id);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await waitExit(child, 5000);
  }
  const stopped = await waitFor(async () => (await healthOk(port)) ? null : true, 3000);
  check(Boolean(stopped), '内核退出后端口不再响应');
}

// ─── Electron 冒烟 ───────────────────────────────────────────────────────────

function electronBinary() {
  const requireFromDesktop = createRequire(path.join(ROOT, 'desktop', 'package.json'));
  const bin = requireFromDesktop('electron');
  if (typeof bin !== 'string' || !fs.existsSync(bin)) {
    throw new Error('desktop/node_modules/electron 不可用（先在 desktop 目录 npm install）');
  }
  return bin;
}

function launchElectron({ port, cdpPort, logPath, userDataDir }) {
  const env = {
    ...baseEnv(),
    LEDGER_SERVER_URL: `http://127.0.0.1:${port}`,
    LEDGER_SERVER_BIN: BIN,
    LEDGER_STATIC_DIR: STATIC_DIR,
    LEDGER_DATA_DIR: DATA_DIR,
    LEDGER_LOG_FILE: logPath,
  };
  fs.mkdirSync(userDataDir, { recursive: true });
  const out = fs.openSync(path.join(QA_DIR, `electron-${port}.out.log`), 'a');
  const child = spawn(electronBinary(), [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    path.join(ROOT, 'desktop'),
  ], { cwd: path.join(ROOT, 'desktop'), env, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  return child;
}

async function waitPage(cdpPort, port) {
  const pages = await waitFor(async () => {
    try {
      const r = await httpRequest('GET', `http://127.0.0.1:${cdpPort}/json`, { timeoutMs: 1000 });
      return r.status === 200 && Array.isArray(r.json) ? r.json : null;
    } catch {
      return null;
    }
  }, 20000, 200);
  if (!pages) throw new Error(`CDP /json 超时（port=${cdpPort}）`);
  const page = pages.find((p) => p.type === 'page' && String(p.url).includes(`127.0.0.1:${port}`));
  if (!page) throw new Error(`CDP 页面列表里没找到账房页面：${JSON.stringify(pages.map((p) => p.url))}`);
  return page;
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  ws.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(new Error('CDP 连接已关闭'));
    pending.clear();
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`CDP evaluate 异常：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
  return { ws, send, evaluate };
}

async function closeElectron(child, cdp) {
  const isExited = () => child.exitCode !== null || child.signalCode !== null;
  // 关窗口 → main.js 的 'closed' → app.quit() → before-quit 清理自己拉起的内核
  try { await cdp.evaluate('window.close(); true'); } catch { /* 窗口关闭会断开 CDP */ }
  if (await waitFor(isExited, 8000, 100)) return true;
  try { await cdp.send('Browser.close'); } catch { /* 可能已断开 */ }
  if (await waitFor(isExited, 3000, 100)) return true;
  child.kill('SIGTERM');
  if (await waitFor(isExited, 3000, 100)) return true;
  child.kill('SIGKILL');
  return Boolean(await waitFor(isExited, 2000, 100));
}

async function electronSmokeSelfSpawn() {
  console.log('\n== Electron standalone 冒烟（App 自己拉起内核）');
  const port = await pickPort();
  const cdpPort = await pickPort();
  const logPath = path.join(QA_DIR, 'electron-selfspawn.log');
  fs.rmSync(logPath, { force: true });
  const userDataDir = path.join(QA_DIR, 'electron-user-data-selfspawn');
  const child = launchElectron({ port, cdpPort, logPath, userDataDir });
  let kernelPid = null;
  let cdp = null;
  try {
    const health = await waitFor(async () => {
      const h = await healthOk(port);
      return h && h.shell === 'standalone' ? h : null;
    }, 25000);
    check(Boolean(health), 'Electron 拉起的内核 /api/health 就绪', `port=${port} shell=${health?.shell}`);

    const url = `http://127.0.0.1:${port}/?shell=standalone`;
    const logLoaded = await waitFor(() => {
      const text = readLog(logPath);
      return text.includes(`已加载账房网站（${url}）`) ? text : null;
    }, 20000, 200);
    check(Boolean(logLoaded), 'App 日志显示已加载 /?shell=standalone');
    check(logLoaded.includes('壳模式：standalone'), 'App 日志壳模式为 standalone');
    check(logLoaded.includes('[server] 账房服务未运行，拉起：'), '内核由 App spawn 拉起');
    check(!logLoaded.includes('/api/dsh/connect'), 'standalone 模式未调用 DSH 网关交接');

    kernelPid = listeningPid(port);
    check(Boolean(kernelPid), '找到 App 拉起的内核 PID', String(kernelPid));

    const page = await waitPage(cdpPort, port);
    check(Boolean(page), 'CDP 页面列表出现账房页面', page.url);
    cdp = await connectCdp(page.webSocketDebuggerUrl);

    const state = await waitFor(async () => {
      try {
        const s = await cdp.evaluate(`(() => ({
          ready: document.readyState,
          href: location.href,
          title: document.title,
          hasApp: !!window.aiLedgerApp,
          nav: document.querySelector('#nav') ? document.querySelector('#nav').innerText : '',
          view: document.querySelector('#view') ? document.querySelector('#view').innerText.slice(0, 120) : ''
        }))()`);
        return s.ready === 'complete' && s.href.includes('?shell=standalone') && s.nav.includes('问 AI') ? s : null;
      } catch {
        return null;
      }
    }, 20000, 250);
    check(Boolean(state), '页面加载完成（?shell=standalone + 问 AI 导航）', state && `title=${state.title}`);
    check(state.hasApp === true, 'preload 注入 window.aiLedgerApp');

    await cdp.send('Page.enable');
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(SHOTS_DIR, 'electron-standalone.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    pass('页面截图已保存', shotPath);

    // 页面内直接调内核自带 AI（离线规则回复；与「问 AI」同一条 /api/chat）
    const chat = await cdp.evaluate(`(async () => {
      const r = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '你好', period: '2026-12' }) });
      let j = null;
      try { j = await r.json(); } catch (e) {}
      return { status: r.status, hasReply: !!(j && j.reply && j.reply.content), mode: j && j.mode, conversation_id: j && j.conversation_id };
    })()`);
    check(chat.status === 200 && chat.hasReply, '页面内 /api/chat 内置对话可用', `mode=${chat.mode} conversation=${chat.conversation_id}`);

    const exited = await closeElectron(child, cdp);
    cdp = null;
    check(exited, 'Electron 正常退出');
    const cleaned = await waitFor(async () => {
      if (pidAlive(kernelPid)) return null;
      return (await healthOk(port)) ? null : true;
    }, 6000, 150);
    check(Boolean(cleaned), '退出后 App 拉起的内核子进程已被清理', `pid=${kernelPid}`);
  } finally {
    if (cdp) { try { cdp.ws.close(); } catch { /* ignore */ } }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (kernelPid && pidAlive(kernelPid)) {
      try { process.kill(kernelPid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
}

async function electronSmokeReuseExternal() {
  console.log('\n== Electron standalone 冒烟（复用外部已运行内核，不误杀）');
  const port = await pickPort();
  const cdpPort = await pickPort();
  const extLog = path.join(QA_DIR, 'external-kernel.log');
  const ext = spawnKernel(port, extLog);
  let child = null;
  let cdp = null;
  try {
    const h0 = await waitFor(async () => {
      const h = await healthOk(port);
      return h && h.shell === 'standalone' ? h : null;
    }, 15000);
    check(Boolean(h0), '脚本先拉起的外部内核已就绪', `port=${port}`);
    const extPid = listeningPid(port);
    check(Boolean(extPid), '外部内核 PID', String(extPid));

    const logPath = path.join(QA_DIR, 'electron-reuse.log');
    fs.rmSync(logPath, { force: true });
    const userDataDir = path.join(QA_DIR, 'electron-user-data-reuse');
    child = launchElectron({ port, cdpPort, logPath, userDataDir });

    const url = `http://127.0.0.1:${port}/?shell=standalone`;
    const logLoaded = await waitFor(() => {
      const text = readLog(logPath);
      return text.includes(`已加载账房网站（${url}）`) ? text : null;
    }, 20000, 200);
    check(Boolean(logLoaded), 'App 加载了复用内核的页面');
    check(logLoaded.includes('[server] 账房服务已在运行'), '日志显示复用已在运行的内核');
    check(!logLoaded.includes('[server] 账房服务未运行'), '复用时不 spawn 新内核');

    const page = await waitPage(cdpPort, port);
    cdp = await connectCdp(page.webSocketDebuggerUrl);
    const state = await waitFor(async () => {
      try {
        const s = await cdp.evaluate(`(() => ({ ready: document.readyState, href: location.href, hasApp: !!window.aiLedgerApp }))()`);
        return s.ready === 'complete' && s.href.includes('?shell=standalone') ? s : null;
      } catch {
        return null;
      }
    }, 20000, 250);
    check(Boolean(state), '复用实例的页面加载完成');

    const exited = await closeElectron(child, cdp);
    cdp = null;
    check(exited, 'Electron 正常退出');
    await sleep(600);
    check(pidAlive(extPid), '外部内核未被误杀（进程仍存活）', `pid=${extPid}`);
    check(Boolean(await healthOk(port)), '外部内核 /api/health 仍可达');
  } finally {
    if (cdp) { try { cdp.ws.close(); } catch { /* ignore */ } }
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (ext.exitCode === null && ext.signalCode === null) ext.kill('SIGTERM');
    await waitExit(ext, 5000);
  }
  const stopped = await waitFor(async () => (await healthOk(port)) ? null : true, 3000);
  check(Boolean(stopped), '脚本结束时已清理自己拉起的临时外部内核');
}

function launchPackaged({ port, cdpPort, logPath, userDataDir }) {
  const env = {
    ...baseEnv(),
    LEDGER_SERVER_URL: `http://127.0.0.1:${port}`,
    LEDGER_LOG_FILE: logPath,
  };
  // 不注入任何覆盖：让打包版按 resourcesPath/bin、resourcesPath/static、userData/data 自己解析
  delete env.LEDGER_SERVER_BIN;
  delete env.LEDGER_STATIC_DIR;
  delete env.LEDGER_DATA_DIR;
  delete env.AI_LEDGER_DATA_DIR;
  fs.mkdirSync(userDataDir, { recursive: true });
  const out = fs.openSync(path.join(QA_DIR, `packaged-${port}.out.log`), 'a');
  const child = spawn(packagedAppBinary(), [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
  ], { cwd: path.dirname(packagedAppBinary()), env, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  return child;
}

async function packagedSmoke() {
  console.log('\n== 打包版 .app 冒烟（Resources/bin + Resources/static + userData/data）');
  const appBin = packagedAppBinary();
  const resourcesDir = path.resolve(path.dirname(appBin), '..', 'Resources');
  const port = await pickPort();
  const cdpPort = await pickPort();
  const logPath = path.join(QA_DIR, 'packaged.log');
  fs.rmSync(logPath, { force: true });
  const userDataDir = path.join(QA_DIR, 'packaged-user-data');
  fs.rmSync(userDataDir, { recursive: true, force: true });
  const child = launchPackaged({ port, cdpPort, logPath, userDataDir });
  let kernelPid = null;
  let cdp = null;
  try {
    const health = await waitFor(async () => {
      const h = await healthOk(port);
      return h && h.shell === 'standalone' ? h : null;
    }, 25000);
    check(Boolean(health), '打包版拉起的内核 /api/health 就绪', `port=${port} shell=${health?.shell}`);

    const url = `http://127.0.0.1:${port}/?shell=standalone`;
    const logLoaded = await waitFor(() => {
      const text = readLog(logPath);
      return text.includes(`已加载账房网站（${url}）`) ? text : null;
    }, 20000, 200);
    check(Boolean(logLoaded), '打包版日志显示已加载 /?shell=standalone');

    const cfg = logConfig(logPath);
    check(Boolean(cfg), '解析打包版配置日志');
    check(cfg.serverBin === path.join(resourcesDir, 'bin', 'ai-ledger'), '打包版使用 Resources/bin/ai-ledger', cfg.serverBin);
    check(cfg.staticDir === path.join(resourcesDir, 'static'), '打包版使用 Resources/static', cfg.staticDir);
    check(cfg.dataDir === path.join(userDataDir, 'data'), '打包版数据目录在 userData/data', cfg.dataDir);
    check(cfg.withDsh === false && cfg.mode === 'standalone', '打包版默认 standalone');
    check(!logLoaded.includes('/api/dsh/connect'), '打包版未调用 DSH 网关交接');

    kernelPid = listeningPid(port);
    check(Boolean(kernelPid), '找到打包版拉起的内核 PID', String(kernelPid));

    const page = await waitPage(cdpPort, port);
    cdp = await connectCdp(page.webSocketDebuggerUrl);
    const state = await waitFor(async () => {
      try {
        const s = await cdp.evaluate(`(() => ({
          ready: document.readyState,
          href: location.href,
          hasApp: !!window.aiLedgerApp,
          nav: document.querySelector('#nav') ? document.querySelector('#nav').innerText : ''
        }))()`);
        return s.ready === 'complete' && s.href.includes('?shell=standalone') && s.nav.includes('问 AI') ? s : null;
      } catch {
        return null;
      }
    }, 20000, 250);
    check(Boolean(state), '打包版页面加载完成（问 AI 导航可见）');
    check(state.hasApp === true, '打包版 preload 注入 window.aiLedgerApp');

    await cdp.send('Page.enable');
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(SHOTS_DIR, 'packaged-standalone.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    pass('打包版页面截图已保存', shotPath);

    const chat = await cdp.evaluate(`(async () => {
      const r = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '你好', period: '2026-12' }) });
      let j = null;
      try { j = await r.json(); } catch (e) {}
      return { status: r.status, hasReply: !!(j && j.reply && j.reply.content), mode: j && j.mode };
    })()`);
    check(chat.status === 200 && chat.hasReply, '打包版页面内 /api/chat 内置对话可用', `mode=${chat.mode}`);

    const exited = await closeElectron(child, cdp);
    cdp = null;
    check(exited, '打包版 App 正常退出');
    const cleaned = await waitFor(async () => {
      if (pidAlive(kernelPid)) return null;
      return (await healthOk(port)) ? null : true;
    }, 6000, 150);
    check(Boolean(cleaned), '打包版退出后内核子进程已被清理', `pid=${kernelPid}`);
  } finally {
    if (cdp) { try { cdp.ws.close(); } catch { /* ignore */ } }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (kernelPid && pidAlive(kernelPid)) {
      try { process.kill(kernelPid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
}

// ─── 主流程 ──────────────────────────────────────────────────────────────────

async function main() {
  prepare();
  await kernelSmoke();
  if (WITH_ELECTRON) {
    electronBinary(); // 提前给出缺失提示
    await electronSmokeSelfSpawn();
    await electronSmokeReuseExternal();
  }
  if (WITH_PACKAGED) {
    packagedAppBinary(); // 提前给出缺失提示
    await packagedSmoke();
  }
}

let failed = false;
try {
  await main();
  console.log(`\nALL DESKTOP SMOKE CHECKS PASSED (${results.length})`);
} catch (err) {
  failed = true;
  console.error(`\nDESKTOP SMOKE FAILED: ${err.message}`);
  results.push({ name: 'smoke', detail: err.message, ok: false });
} finally {
  try {
    fs.writeFileSync(path.join(QA_DIR, 'summary.json'), JSON.stringify({
      at: new Date().toISOString(),
      withElectron: WITH_ELECTRON,
      withPackaged: WITH_PACKAGED,
      results,
    }, null, 2));
  } catch { /* QA_DIR 可能未创建 */ }
}
if (failed) process.exitCode = 1;

'use strict';

/**
 * AI 账房 · 独立桌面薄壳（Electron 主进程）
 *
 * 职责只有两件事：
 *   ① 探测账房内核（Rust，http://127.0.0.1:8790/api/health）；没在跑就拉起内核（复用已在跑的实例，只结束自己拉起的）；
 *   ② 用 BrowserWindow 加载 http://127.0.0.1:<port>/?shell=standalone —— 对话走内核自带的 /api/chat。
 *
 * 内核已内嵌通用静态字典（66 科目 / 二级明细 / 政策表）；空目录冷启动自动初始化空白公司，
 * 不依赖 DSH，也不在安装包里携带任何个人或演示账套种子文件。
 *
 * 本文件顶层只依赖 Node 内置模块；electron 只在 boot() 内加载，而 boot() 仅在
 * require.main === module（或 Electron 主进程）时执行，因此可以在普通 Node 里直接单测。
 */

const child_process = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const APP_NAME = 'AI 账房';
const FALLBACK_WORKSPACE_ROOT = '/Users/zxnap/研翎科技有限公司';
const FALLBACK_PROJECT_ROOT = path.join(FALLBACK_WORKSPACE_ROOT, 'ai-ledger');

/**
 * 源码/worktree 运行时自动使用当前仓库根目录（desktop 的上一级，需存在 Cargo.toml 且不在 .asar 内）；
 * 打包成 .app 后 __dirname 位于 app.asar 内，回退到默认主仓库目录。
 */
function detectProjectRoot(baseDir = __dirname) {
  if (typeof baseDir === 'string' && !baseDir.includes('.asar')) {
    const candidate = path.resolve(baseDir, '..');
    if (fs.existsSync(path.join(candidate, 'Cargo.toml'))) return candidate;
  }
  return FALLBACK_PROJECT_ROOT;
}

const PROJECT_ROOT = detectProjectRoot(__dirname);
const HOME = os.homedir();

/** 所有默认值都可被同名环境变量覆盖。 */
const DEFAULTS = Object.freeze({
  serverBin: path.join(PROJECT_ROOT, 'target/release/ai-ledger'),
  serverDir: PROJECT_ROOT,
  staticDir: path.join(PROJECT_ROOT, 'static'),
  dataDir: path.join(PROJECT_ROOT, 'data'),
  serverUrl: 'http://127.0.0.1:8790',
  serverPort: 8790,
  logFile: path.join(HOME, 'Library/Logs/ai-ledger-app/log.txt'),
});

/** 启动时序（毫秒）。测试里可通过 deps.timing 覆盖。 */
const TIMING = Object.freeze({
  serverProbeMs: 2000,
  serverRetryMs: 500,
  serverWaitMs: 15000,
  termGraceMs: 3000,
});

class LaunchError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'LaunchError';
    Object.assign(this, info);
  }
}

// ─── 配置 ────────────────────────────────────────────────────────────────────

function defaultUserDataPath() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'ai-ledger-app');
}

/**
 * 解析账房内核可执行文件。优先级：
 *   LEDGER_SERVER_BIN env > 打包 resourcesPath/bin/ai-ledger > <repo>/target/release > <repo>/target/debug
 */
function pickServerBin({ isPackaged, resourcesPath, projectRoot, exists }) {
  const binName = process.platform === 'win32' ? 'ai-ledger.exe' : 'ai-ledger';
  const candidates = [];
  if (isPackaged && resourcesPath) candidates.push(path.join(resourcesPath, 'bin', binName));
  candidates.push(path.join(projectRoot, 'target/release', binName));
  candidates.push(path.join(projectRoot, 'target/debug', binName));
  return candidates.find((candidate) => exists(candidate)) || candidates[0];
}

/** 静态前端目录：LEDGER_STATIC_DIR env > 打包 resourcesPath/static > <repo>/static。 */
function pickStaticDir({ isPackaged, resourcesPath, projectRoot, exists }) {
  if (isPackaged && resourcesPath) {
    const packaged = path.join(resourcesPath, 'static');
    if (exists(packaged)) return packaged;
  }
  return path.join(projectRoot, 'static');
}

/** 数据目录：LEDGER_DATA_DIR / AI_LEDGER_DATA_DIR env > 打包 <userData>/data > 开发 <repo>/data。 */
function pickDataDir({ isPackaged, projectRoot, userDataPath }) {
  if (isPackaged) return path.join(userDataPath || defaultUserDataPath(), 'data');
  return path.join(projectRoot, 'data');
}

/**
 * 解析配置（纯 standalone 模式）。
 * @param env  环境变量（默认 process.env）
 * @param deps 可注入：isPackaged/packaged、resourcesPath、userDataPath、projectRoot、exists
 */
function resolveConfig(env = process.env, deps = {}) {
  const isPackaged = deps.isPackaged !== undefined ? Boolean(deps.isPackaged) : Boolean(deps.packaged);
  const exists = typeof deps.exists === 'function' ? deps.exists : (p) => fs.existsSync(p);
  const projectRoot = deps.projectRoot || PROJECT_ROOT;
  const resourcesPath = deps.resourcesPath || (isPackaged ? process.resourcesPath : '');
  const userDataPath = deps.userDataPath || deps.userData || '';

  let serverUrl = (env.LEDGER_SERVER_URL || DEFAULTS.serverUrl).replace(/\/+$/, '');
  let serverPort = DEFAULTS.serverPort;
  try {
    const parsed = new URL(serverUrl);
    serverPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  } catch {
    serverUrl = DEFAULTS.serverUrl;
    serverPort = DEFAULTS.serverPort;
  }

  const serverBin = env.LEDGER_SERVER_BIN
    || pickServerBin({ isPackaged, resourcesPath, projectRoot, exists });
  const staticDir = env.LEDGER_STATIC_DIR
    || pickStaticDir({ isPackaged, resourcesPath, projectRoot, exists });
  const dataDir = env.LEDGER_DATA_DIR
    || env.AI_LEDGER_DATA_DIR
    || pickDataDir({ isPackaged, projectRoot, userDataPath });
  const serverDir = env.LEDGER_SERVER_DIR
    || (isPackaged ? (resourcesPath || path.dirname(serverBin)) : projectRoot);

  return {
    mode: 'standalone',
    serverBin,
    serverDir,
    staticDir,
    dataDir,
    serverUrl,
    serverPort,
    logFile: env.LEDGER_LOG_FILE || DEFAULTS.logFile,
  };
}

function siteUrl(config) {
  return `${config.serverUrl}/?shell=standalone`;
}

function serverEnv(config, base = process.env) {
  const env = Object.assign({}, base);
  env.AI_LEDGER_DATA_DIR = config.dataDir;
  env.AI_LEDGER_STATIC_DIR = config.staticDir;
  env.AI_LEDGER_SHELL = 'standalone';
  env.AI_LEDGER_PORT = String(config.serverPort);
  return env;
}

function serverSpawnSpec(config, base = process.env) {
  return {
    cmd: config.serverBin,
    args: [],
    options: {
      cwd: config.serverDir,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      env: serverEnv(config, base),
    },
  };
}

/** 仅确保数据目录存在；内核空目录冷启动会自动加载内嵌字典并创建空白公司。 */
function ensureDataDir(config) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `准备数据目录失败：${err.message}` };
  }
}

// ─── 日志 ────────────────────────────────────────────────────────────────────

function timestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function createLogger(filePath, opts = {}) {
  const ring = [];
  const ringSize = opts.ringSize || 200;
  const maxBytes = opts.maxBytes || 5 * 1024 * 1024;
  let failed = false;

  const init = (async () => {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    try {
      const st = await fsp.stat(filePath);
      if (st.size > maxBytes) await fsp.rename(filePath, `${filePath.replace(/\.txt$/, '')}.1.txt`);
    } catch {
      /* 文件还不存在 */
    }
  })();

  let chain = init.catch((err) => {
    failed = true;
    console.error(`[ai-ledger-app] 日志目录不可用 ${filePath}: ${err.message}`);
  });

  function write(text) {
    chain = chain.then(() => fsp.appendFile(filePath, text)).catch((err) => {
      if (!failed) {
        failed = true;
        console.error(`[ai-ledger-app] 无法写日志 ${filePath}: ${err.message}`);
      }
    });
    return chain;
  }

  function log(tag, message) {
    const lines = String(message).split(/\r?\n/);
    const stamp = timestamp();
    for (const line of lines) ring.push(`[${stamp}] [${tag}] ${line}`);
    while (ring.length > ringSize) ring.shift();
    return write(lines.map((line) => `[${stamp}] [${tag}] ${line}\n`).join(''));
  }

  return {
    file: filePath,
    log,
    tail(n = 30) {
      return ring.slice(-n).join('\n');
    },
    flush() {
      return chain;
    },
  };
}

// ─── 账房服务 ────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

function httpReachable(url, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    let req;
    try {
      req = http.get(url, (res) => {
        res.resume();
        finish(res.statusCode >= 200 && res.statusCode < 500);
      });
    } catch {
      finish(false);
      return;
    }
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', () => finish(false));
  });
}

function killTree(child, signal, group = true) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  if (group && typeof child.pid === 'number' && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      /* 不是组长（或组已不存在）：退回只杀子进程本身 */
    }
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function terminate(child, graceMs = TIMING.termGraceMs, group = true) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const onExit = () => {
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };
    let forceTimer = null;
    child.once('exit', onExit);
    if (!killTree(child, 'SIGTERM', group)) {
      child.removeListener('exit', onExit);
      resolve();
      return;
    }
    forceTimer = setTimeout(() => killTree(child, 'SIGKILL', group), graceMs);
  });
}

async function ensureServer(config, log, deps = {}) {
  const spawnFn = deps.spawn || child_process.spawn;
  const sleepFn = deps.sleep || sleep;
  const probe = deps.httpReachable || httpReachable;
  const timing = Object.assign({}, TIMING, deps.timing || {});
  const healthUrl = `${config.serverUrl}/api/health`;
  const group = process.platform !== 'win32';

  if (await probe(healthUrl, timing.serverProbeMs)) {
    log.log('server', `账房服务已在运行：${healthUrl}`);
    return { ok: true, started: false };
  }
  if (!fs.existsSync(config.serverBin)) {
    const error = `找不到账房服务可执行文件：${config.serverBin}`;
    log.log('server', error);
    return { ok: false, started: false, error };
  }
  const prepared = ensureDataDir(config);
  if (!prepared.ok) {
    log.log('server', prepared.error);
    return { ok: false, started: false, error: prepared.error };
  }

  log.log('server', `账房服务未运行，拉起：${config.serverBin}（cwd=${config.serverDir}）`);
  const spec = serverSpawnSpec(config, deps.env || process.env);
  let child;
  try {
    child = spawnFn(spec.cmd, spec.args, spec.options);
  } catch (err) {
    const error = `拉起账房服务失败：${err.message}`;
    log.log('server', error);
    return { ok: false, started: false, error };
  }
  child.once('error', (err) => log.log('server', `账房服务进程错误：${err.message}`));
  const stop = () => terminate(child, timing.termGraceMs, group);
  if (typeof deps.onSpawn === 'function') deps.onSpawn(child, stop);

  const deadline = Date.now() + timing.serverWaitMs;
  do {
    if (await probe(healthUrl, Math.min(1000, timing.serverProbeMs))) {
      log.log('server', '账房服务已就绪');
      return { ok: true, started: true, child, stop };
    }
    await sleepFn(timing.serverRetryMs);
  } while (Date.now() < deadline);

  const error = `账房服务在 ${Math.round(timing.serverWaitMs / 1000)} 秒内未就绪（${healthUrl}）`;
  log.log('server', error);
  return { ok: false, started: true, child, stop, error };
}

/** 后端启动编排（纯 standalone）：只 ensureServer。 */
async function launchBackend(config, log, deps = {}) {
  const ensureServerFn = deps.ensureServer || ensureServer;
  const server = await ensureServerFn(config, log, deps);
  if (typeof deps.onServer === 'function') deps.onServer(server);
  return { server, cancelled: false };
}

// ─── Electron 启动 ───────────────────────────────────────────────────────────

function boot() {
  let electron;
  try {
    electron = require('electron');
  } catch {
    electron = null;
  }
  if (!electron || typeof electron !== 'object' || !electron.app) {
    console.error('[ai-ledger-app] main.js 需要在 Electron 里运行：npm start');
    process.exit(1);
    return;
  }
  const { app, BrowserWindow, shell, ipcMain, dialog, session, screen } = electron;

  const config = resolveConfig(process.env, {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
  });
  process.env.APP_VERSION = process.env.APP_VERSION || app.getVersion();
  const log = createLogger(config.logFile);
  log.log('app', `${APP_NAME} 启动 · 版本 ${app.getVersion()} · electron ${process.versions.electron} · node ${process.versions.node}`);
  log.log('app', `配置：${JSON.stringify({
    mode: config.mode,
    serverUrl: config.serverUrl,
    serverPort: config.serverPort,
    serverBin: config.serverBin,
    serverDir: config.serverDir,
    staticDir: config.staticDir,
    dataDir: config.dataDir,
    logFile: config.logFile,
  })}`);

  if (!app.requestSingleInstanceLock()) {
    log.log('app', '已有实例在运行，本实例退出').then(() => app.quit());
    return;
  }

  const preloadPath = path.join(__dirname, 'preload.js');
  const errorPagePath = path.join(__dirname, 'error.html');
  const iconPath = path.join(__dirname, 'icon.png');

  let mainWindow = null;
  let serverHandle = null;
  let quitting = false;
  let starting = false;

  function createMainWindow() {
    const win = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 640,
      title: APP_NAME,
      icon: iconPath,
      backgroundColor: '#faf8f3',
      show: false,
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 12 } }
        : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.once('ready-to-show', () => win.show());
    win.on('page-title-updated', (event) => event.preventDefault());
    win.on('closed', () => {
      log.log('app', '主窗口已关闭，退出应用');
      mainWindow = null;
      app.quit();
    });

    function isAllowedInWindow(url) {
      let u;
      try { u = new URL(url); } catch { return false; }
      if (u.protocol === 'file:') return true;
      let base = null;
      try { base = new URL(siteUrl(config)); } catch { base = null; }
      return Boolean(base && u.origin === base.origin);
    }

    function openExternal(url) {
      shell.openExternal(url).catch((err) => log.log('app', `外部链接打开失败 ${url}：${err.message}`));
    }

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedInWindow(url) && /^https?:/i.test(url) && /^\/api\//.test(new URL(url).pathname)) {
        openExternal(url);
      } else if (isAllowedInWindow(url)) {
        if (url !== 'about:blank') win.loadURL(url).catch((err) => log.log('app', `窗口内导航失败 ${url}：${err.message}`));
      } else if (/^https?:\/\//i.test(url)) {
        openExternal(url);
      }
      return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, url) => {
      try { if (isAllowedInWindow(url) && /^https?:/i.test(url) && /^\/api\//.test(new URL(url).pathname)) { event.preventDefault(); return; } } catch { /* 落到下面的判断 */ }
      if (isAllowedInWindow(url)) return;
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) openExternal(url);
    });

    win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      if (/^file:/i.test(validatedURL || '')) {
        log.log('app', `错误页自身加载失败：${errorDescription} (${errorCode})`);
        return;
      }
      showError(new LaunchError(`页面加载失败：${errorDescription}（${errorCode}）\n${validatedURL}`, {
        title: '页面加载失败',
        tail: log.tail(24),
      }));
    });

    return win;
  }

  function ensureWindow() {
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    mainWindow = createMainWindow();
    return mainWindow;
  }

  function focusWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  async function showError(err) {
    if (quitting) return;
    const title = (err && err.title) || '启动失败';
    const message = err && err.message ? err.message : String(err);
    const detail = [message, '', '最近日志：', (err && err.tail) || log.tail(24)].join('\n');
    log.log('app', `显示错误页：${title} — ${message.split('\n')[0]}`);
    try {
      const win = ensureWindow();
      await win.loadFile(errorPagePath, { query: { title, detail: detail.slice(0, 6000) } });
    } catch (loadErr) {
      log.log('app', `错误页加载失败：${loadErr.message}`);
      dialog.showErrorBox(title, detail);
    }
  }

  function stopServer() {
    const handle = serverHandle;
    serverHandle = null;
    if (!handle) return Promise.resolve();
    log.log('server', '结束账房服务子进程');
    return handle.stop();
  }

  function wireServer(server) {
    if (!server || !server.started || !server.child) return;
    if (serverHandle && serverHandle.child === server.child) return;
    const handle = { child: server.child, stop: server.stop };
    serverHandle = handle;
    if (typeof server.child.once === 'function') {
      server.child.once('exit', () => {
        if (serverHandle !== handle) return;
        serverHandle = null;
        if (!quitting && !starting) {
          showError(new LaunchError('账房服务意外退出，界面已断开连接。点击「重新启动」再试。', {
            title: '账房服务已退出',
            tail: log.tail(30),
          }));
        }
      });
    }
  }

  async function start() {
    if (starting || quitting) return;
    starting = true;
    try {
      const backend = await launchBackend(config, log, {
        onSpawn: (child, stop) => wireServer({ started: true, child, stop }),
        onServer: (server) => wireServer(server),
      });
      const server = backend.server;
      if (quitting) {
        await stopServer();
        return;
      }
      if (!server.ok) {
        log.log('server', `账房服务未就绪：${server.error}`);
        await showError(new LaunchError(`账房服务未就绪：${server.error}`, {
          title: '账房服务未就绪',
          tail: log.tail(30),
        }));
        return;
      }
      const win = ensureWindow();
      const url = siteUrl(config);
      await win.loadURL(url);
      log.log('app', `已加载账房网站（${url}）`);
    } catch (err) {
      await showError(err);
    } finally {
      starting = false;
    }
  }

  async function restart() {
    if (starting) throw new Error('正在启动中，请稍候再试');
    log.log('app', '用户点击「重新启动」');
    await stopServer();
    await start();
  }

  app.on('second-instance', () => {
    log.log('app', '收到二次启动请求，聚焦现有窗口');
    focusWindow();
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    log.log('app', '退出：先结束账房服务子进程');
    stopServer().finally(() => {
      log.flush().finally(() => app.quit());
    });
  });

  app.on('will-quit', () => {
    if (serverHandle) killTree(serverHandle.child, 'SIGKILL', true);
  });

  process.on('exit', () => {
    if (serverHandle) killTree(serverHandle.child, 'SIGTERM', true);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('activate', () => {
    if (!mainWindow && !starting && !quitting) start();
  });

  let winDrag = null;
  ipcMain.on('window-drag-start', () => {
    if (!mainWindow || mainWindow.isDestroyed() || winDrag) return;
    const startPos = screen.getCursorScreenPoint();
    const [wx, wy] = mainWindow.getPosition();
    const stop = () => {
      if (!winDrag) return;
      clearInterval(winDrag.timer);
      if (winDrag.timeout) clearTimeout(winDrag.timeout);
      ipcMain.removeListener('window-drag-end', stop);
      winDrag = null;
    };
    winDrag = { timer: null, timeout: null, lastX: startPos.x, lastY: startPos.y, stop };
    winDrag.timer = setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed()) { stop(); return; }
      const p = screen.getCursorScreenPoint();
      if (p.x !== winDrag.lastX || p.y !== winDrag.lastY) {
        mainWindow.setPosition(wx + p.x - startPos.x, wy + p.y - startPos.y);
        winDrag.lastX = p.x; winDrag.lastY = p.y;
      }
    }, 16);
    ipcMain.once('window-drag-end', stop);
    winDrag.timeout = setTimeout(stop, 15000);
  });

  ipcMain.handle('restart', async () => {
    try {
      await restart();
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) };
    }
  });

  app.whenReady().then(async () => {
    try { await session.defaultSession.clearCache(); } catch (err) { log.log('app', `清缓存失败：${err.message}`); }
    try {
      session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(true));
    } catch (err) {
      log.log('app', `设置权限处理器失败：${err.message}`);
    }
    if (process.platform === 'darwin' && app.dock && fs.existsSync(iconPath)) {
      try { app.dock.setIcon(iconPath); } catch (err) { log.log('app', `设置 Dock 图标失败：${err.message}`); }
    }
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: app.getVersion(),
      copyright: `© ${new Date().getFullYear()} 研翎科技有限公司`,
      credits: `AI 账房桌面版：内置账房内核（${config.serverUrl}），不依赖 DeepSeek Harness。`,
      iconPath,
    });
    return start();
  });
}

module.exports = {
  APP_NAME,
  DEFAULTS,
  TIMING,
  LaunchError,
  detectProjectRoot,
  resolveConfig,
  pickServerBin,
  pickStaticDir,
  pickDataDir,
  ensureDataDir,
  serverEnv,
  serverSpawnSpec,
  createLogger,
  httpReachable,
  ensureServer,
  launchBackend,
  isPortFree,
  killTree,
  terminate,
  siteUrl,
};

const isElectronMainProcess = Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE !== '1';
if (require.main === module || (isElectronMainProcess && require.main == null)) boot();

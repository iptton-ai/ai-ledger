'use strict';

/**
 * AI 账房 · 桌面薄壳（Electron 主进程）
 *
 * 默认 standalone 模式（不依赖 DSH）：
 *   ① 探测账房内核（Rust，http://127.0.0.1:8790/api/health）；没在跑就 spawn 内核（复用已在跑的实例，只结束自己拉起的）；
 *   ② 用 BrowserWindow 加载 http://127.0.0.1:<port>/?shell=standalone —— 对话走内核自带的 /api/chat。
 *
 * 旧 DSH 模式（LEDGER_WITH_DSH=1，可选）：
 *   ① 拉起 DSH 的 Web 服务（profile = ledger）；
 *   ② 把 DSH 打印的入口地址交给账房服务（POST /api/dsh/connect），由账房服务做同源网关；
 *   ③ 加载账房网站。契约见 docs/11-账房App-桥接协议.md。
 *
 * 窗口里只有网站这一份文档；壳本身没有任何业务 UI。
 *
 * 本文件顶层只依赖 Node 内置模块；electron 只在 boot() 内加载，而 boot() 仅在
 * require.main === module 时执行。因此可以在普通 Node 里 require 进来做测试（test/main.test.js）。
 */

const child_process = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const APP_NAME = 'AI 账房';
const PROJECT_ROOT_PATH = path.resolve(__dirname, '..');
const PROJECT_PARENT = path.dirname(PROJECT_ROOT_PATH);
const PROJECT_NAME = path.basename(PROJECT_ROOT_PATH);

/**
 * 源码/worktree 运行时自动使用当前仓库根目录（desktop 的上一级，需存在 Cargo.toml 且不在 .asar 内）；
 * 打包成 .app 后 __dirname 位于 app.asar 内，回退到当前应用所在工作区的项目名；
 * 打包态服务、静态资源和数据由 resolveConfig 从 resourcesPath / userDataPath 解析。
 */
function detectProjectRoot(baseDir = __dirname) {
  if (typeof baseDir === 'string' && !baseDir.includes('.asar')) {
    const candidate = path.resolve(baseDir, '..');
    if (fs.existsSync(path.join(candidate, 'Cargo.toml'))) return candidate;
  }
  return path.join(PROJECT_PARENT, PROJECT_NAME);
}

function detectWorkspaceRoot(projectRoot) {
  const parent = path.dirname(projectRoot);
  if (fs.existsSync(path.join(parent, '.dsh-tools'))) return parent;
  return PROJECT_PARENT;
}

const PROJECT_ROOT = detectProjectRoot(__dirname);
const WORKSPACE_ROOT = detectWorkspaceRoot(PROJECT_ROOT);
const HOME = os.homedir();

function detectNodeBin() {
  const preferred = path.join(HOME, '.nvm/versions/node/v24.22.1/bin/node');
  if (fs.existsSync(preferred)) return preferred;
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'node');
    if (fs.existsSync(candidate)) return candidate;
  }
  return preferred;
}

/** 所有默认值都可被同名环境变量覆盖（见 README 的环境变量表）。 */
const DEFAULTS = Object.freeze({
  // 用官方 Node 24（nvm），不用 DSH 自带的 Node：后者开启了 macOS 库校验，拒绝加载 npm 下的原生插件
  node: detectNodeBin(),
  bin: path.join(WORKSPACE_ROOT, '.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js'),
  profile: 'ledger',
  port: 41790,
  cwd: PROJECT_ROOT,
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
  serverProbeMs: 2000, // 探测 /api/health 的超时
  serverRetryMs: 500, // 拉起账房服务后的重试间隔
  serverWaitMs: 15000, // 等账房服务就绪的上限
  dshReadyMs: 60000, // 等 DSH 打印入口地址的上限
  termGraceMs: 3000, // SIGTERM 之后多久 SIGKILL
});

/** 启动链路上的错误；title 用于错误页标题，tail 是错误页底部展示的最近日志。 */
class LaunchError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'LaunchError';
    Object.assign(this, info);
  }
}

// ─── 配置 ────────────────────────────────────────────────────────────────────

function intEnv(env, key) {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : undefined;
}

function defaultUserDataPath() {
  // 只有直接调用 resolveConfig 且没有注入 userDataPath 时才会走到；boot() 里始终传 app.getPath('userData')
  return path.join(os.homedir(), 'Library', 'Application Support', 'ai-ledger-app');
}

/**
 * 解析账房内核可执行文件。优先级：
 *   LEDGER_SERVER_BIN env（调用方已处理）> 打包 resourcesPath/bin/ai-ledger > <repo>/target/release > <repo>/target/debug
 * 都不存在时返回第一候选（打包版报资源缺失；开发版报 target/release 缺失）。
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

/** 数据目录：LEDGER_DATA_DIR / AI_LEDGER_DATA_DIR env > 开发 <repo>/data > 打包 <userData>/data。 */
function pickDataDir({ isPackaged, projectRoot, userDataPath }) {
  if (isPackaged) return path.join(userDataPath || defaultUserDataPath(), 'data');
  return path.join(projectRoot, 'data');
}

/**
 * 解析便携 Node 可执行文件。优先级：
 *   LEDGER_DSH_NODE env（调用方已处理）> 打包 resourcesPath/dsh-runtime/node 或 bin/node > 本机开发 DEFAULTS.node
 */
function pickDshNode({ isPackaged, resourcesPath, exists }) {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  if (isPackaged && resourcesPath) {
    const candidates = [
      path.join(resourcesPath, 'dsh-runtime', exe),
      path.join(resourcesPath, 'dsh-runtime', 'bin', exe),
    ];
    const hit = candidates.find((candidate) => exists(candidate));
    if (hit) return hit;
  }
  return DEFAULTS.node;
}

/**
 * 解析无头 DSH 入口脚本。优先级：
 *   LEDGER_DSH_BIN env（调用方已处理）> 打包 resourcesPath/dsh-runtime/dsh/lib/bin.js > 本机开发 DEFAULTS.bin
 */
function pickDshBin({ isPackaged, resourcesPath, exists }) {
  if (isPackaged && resourcesPath) {
    const packaged = path.join(resourcesPath, 'dsh-runtime', 'dsh', 'lib', 'bin.js');
    if (exists(packaged)) return packaged;
  }
  return DEFAULTS.bin;
}

/** 随包携带的 Skill 目录（可选）：resourcesPath/skills，不存在则返回空串。 */
function pickSkillsDir({ isPackaged, resourcesPath, exists }) {
  if (isPackaged && resourcesPath) {
    const packaged = path.join(resourcesPath, 'skills');
    if (exists(packaged)) return packaged;
  }
  return '';
}

/**
 * 解析配置。
 * LEDGER_WITH_DSH:
 *   - '1' / 'true'：强制启用无头 DSH Runtime（附件 / Skill / ego-browser）
 *   - '0' / 'false'：强制 standalone（仅用内核自带 /api/chat）
 *   - 缺省 / 'auto'：自动探测——本机或包内存在 Node + DSH 入口则启用 DSH Runtime，否则优雅降级 standalone
 *
 * @param env  环境变量（默认 process.env）
 * @param deps 可注入：isPackaged/packaged、resourcesPath、userDataPath、projectRoot、exists
 */
function resolveConfig(env = process.env, deps = {}) {
  const isPackaged = deps.isPackaged !== undefined ? Boolean(deps.isPackaged) : Boolean(deps.packaged);
  const exists = typeof deps.exists === 'function' ? deps.exists : (p) => fs.existsSync(p);
  const projectRoot = deps.projectRoot || PROJECT_ROOT;
  const resourcesPath = deps.resourcesPath || (isPackaged ? process.resourcesPath : '');
  const userDataPath = deps.userDataPath || deps.userData || '';

  const node = env.LEDGER_DSH_NODE || pickDshNode({ isPackaged, resourcesPath, exists });
  const bin = env.LEDGER_DSH_BIN || pickDshBin({ isPackaged, resourcesPath, exists });
  const skillsDir = env.AI_LEDGER_SKILLS_DIR || pickSkillsDir({ isPackaged, resourcesPath, exists });
  const hasPackagedRuntime = Boolean(
    isPackaged && resourcesPath && exists(path.join(resourcesPath, 'dsh-runtime')),
  );
  const dshHome = env.DSH_HOME
    || (hasPackagedRuntime ? path.join(userDataPath || defaultUserDataPath(), 'dsh') : '');

  const rawWithDsh = String(env.LEDGER_WITH_DSH === undefined ? '' : env.LEDGER_WITH_DSH).trim().toLowerCase();
  let withDsh;
  let dshModeSource;
  if (rawWithDsh === '1' || rawWithDsh === 'true') {
    withDsh = true;
    dshModeSource = 'env';
  } else if (rawWithDsh === '0' || rawWithDsh === 'false') {
    withDsh = false;
    dshModeSource = 'env';
  } else {
    withDsh = Boolean(exists(node) && exists(bin));
    dshModeSource = 'auto';
  }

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
    mode: withDsh ? 'dsh' : 'standalone',
    withDsh,
    dshModeSource,
    node,
    bin,
    dshHome,
    skillsDir,
    profile: env.LEDGER_PROFILE || DEFAULTS.profile,
    port: intEnv(env, 'LEDGER_PORT') !== undefined ? intEnv(env, 'LEDGER_PORT') : DEFAULTS.port,
    cwd: env.LEDGER_DSH_CWD || DEFAULTS.cwd,
    serverBin,
    serverDir,
    staticDir,
    dataDir,
    serverUrl,
    serverPort,
    logFile: env.LEDGER_LOG_FILE || DEFAULTS.logFile,
  };
}

/** 窗口加载的网站地址：standalone 带 ?shell=standalone；旧 DSH 模式沿用原地址（由 DSH 网关决定对话）。 */
function siteUrl(config) {
  return config.withDsh ? `${config.serverUrl}/` : `${config.serverUrl}/?shell=standalone`;
}

/**
 * 拉起账房内核时传给它的环境变量：数据目录、静态目录、壳模式与端口都用绝对/明确值，
 * 不依赖 cwd 或从 Finder 启动时继承到的 shell 环境。
 */
function serverEnv(config, base = process.env) {
  const env = Object.assign({}, base);
  env.AI_LEDGER_DATA_DIR = config.dataDir;
  // AI_LEDGER_DB 的优先级高于 AI_LEDGER_DATA_DIR；避免沿用父进程指向的旧账套。
  delete env.AI_LEDGER_DB;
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

/** 仅确保数据目录存在；内核已内嵌通用字典，空目录冷启动会自动创建空白公司，绝不复制个人种子文件。 */
function ensureDataDir(config) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `准备数据目录失败：${err.message}` };
  }
}

/**
 * 把 DSH 入口地址（含启动令牌）交给账房服务（POST /api/dsh/connect），由它换取 API Cookie 并做同源网关。
 * 只依赖 Node 内置 http；失败不阻塞开窗（网站里仍可在设置页手填地址重连）。
 */
function handEntryToken(serverUrl, entryUrl, deps = {}, cwd) {
  const body = JSON.stringify(cwd ? { url: entryUrl, cwd } : { url: entryUrl });
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(`${serverUrl}/api/dsh/connect`);
    } catch {
      resolve({ ok: false, message: '账房服务地址无效' });
      return;
    }
    const requestFn = deps.request || http.request;
    const req = requestFn(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 10000,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          if (res.statusCode && res.statusCode < 300 && data && data.ok) resolve({ ok: true, origin: data.origin });
          else resolve({ ok: false, message: (data && data.error) || `HTTP ${res.statusCode}` });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, message: e.message }));
    req.end(body);
  });
}

/**
 * dsh 的参数。
 * 注意不能写成 ['web', '--profile', 'ledger', ...]：dsh 会把首个非旗标位置参数（web）展开成
 * `--profile web`，而 --profile 出现第二次会直接报错 "select a profile only once"。
 * ledger profile 本身就是从 web 模板派生的，只需 `--profile ledger`。
 */
function buildDshArgs(config, port = config.port) {
  return ['--profile', config.profile, '--no-open', '--port', String(port)];
}

/**
 * 子进程环境：PATH 最前面依次是 Node 24 所在目录（DSH 会再派生子进程，它们也要求 Node ≥ 24）、
 * 用户级 bin 目录 `~/.local/bin`（`ego-browser` 等 skill 依赖的命令行工具装在这里）。
 * 从 Finder / Dock 启动时继承的是 launchd 的精简 PATH，不含 `~/.local/bin`；不加上的话
 * skill 里 `ego-browser ...` 会报 command not found。已在 PATH 里时不重复加。
 */
function childEnv(config, base = process.env) {
  const nodeDir = path.dirname(config.node);
  const env = Object.assign({}, base);
  const userBin = path.join(os.homedir(), '.local', 'bin');
  const prepend = [nodeDir];
  if (!(env.PATH || '').split(path.delimiter).includes(userBin)) prepend.push(userBin);
  env.PATH = prepend.concat(env.PATH ? env.PATH.split(path.delimiter) : []).join(path.delimiter);
  // bundle 的 cordis.patch.yml 用 !!js process.env.DSH_PROFILE === 'ledger' 开关自己；CLI 启动不会自动导出它
  env.DSH_PROFILE = config.profile;
  // 打包态自带 dsh-runtime 时隔离 DSH_HOME，避免污染宿主 ~/.dsh
  if (config.dshHome && !env.DSH_HOME) env.DSH_HOME = config.dshHome;
  // 随包携带的 skills 目录（供 skill 加载或提示）
  if (config.skillsDir && !env.AI_LEDGER_SKILLS_DIR) env.AI_LEDGER_SKILLS_DIR = config.skillsDir;
  return env;
}

function dshSpawnSpec(config) {
  return {
    cmd: config.node,
    // 第一个参数必须是 dsh 的入口脚本 bin.js；只传 --profile 等选项的话，是 node 自己在解析
    // 这些选项，会直接报 "bad option: --profile" 退出（code 9）。
    args: [config.bin, ...buildDshArgs(config, config.port)],
    port: config.port,
    options: {
      cwd: config.cwd,
      env: childEnv(config),
      // detached 让 DSH 成为一个进程组组长，退出时可以整组 SIGTERM（连同它派生的子进程）
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  };
}

// ─── 入口地址解析（纯函数） ──────────────────────────────────────────────────

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** `label: http(s)://…` 形式的一行；label 里允许出现冒号（如带时间戳的前缀），地址必须在行尾。 */
const ENTRY_LINE_RE = /^[ \t]*(\S.{0,120}?)[ \t]*[:：][ \t]*(https?:\/\/\S+)[ \t]*$/;

function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(ANSI_RE, '') : '';
}

function isLoopbackHost(hostname) {
  const h = String(hostname).toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** 校验候选地址：http(s)、回环主机、路径只能是根（排除日志里偶然出现的 /api/… 之类的地址）。 */
function normalizeEntryUrl(candidate) {
  let u;
  try {
    u = new URL(candidate);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!isLoopbackHost(u.hostname)) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  return u.href;
}

/**
 * 从 DSH 的输出里取第一条入口地址；没有则返回 null。
 * 实际输出形如：`dsh web: http://127.0.0.1:41790/?token=<launchToken>`（dsh-web-app/lib/index.js:181）。
 * 调用方做流式解析时应只把「已以换行结束的部分」传进来，避免取到被截断的令牌。
 */
function parseEntryUrl(text) {
  if (typeof text !== 'string' || text === '') return null;
  const lines = stripAnsi(text).split(/\r?\n/);
  for (const line of lines) {
    const m = ENTRY_LINE_RE.exec(line);
    if (!m) continue;
    const url = normalizeEntryUrl(m[2]);
    if (url) return url;
  }
  return null;
}

// ─── 日志 ────────────────────────────────────────────────────────────────────

function timestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * 追加写日志文件（每行带本地时间戳），并在内存里留最近 N 行供错误页展示。
 * 写入是异步串行的（不阻塞主线程），flush() 返回最后一个写入完成的 promise。
 */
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

  /** 把一个子进程输出流按行转发进日志；返回取消转发的函数。 */
  function forward(stream, tag) {
    if (!stream || typeof stream.on !== 'function') return () => {};
    let buf = '';
    const flushLine = (line) => {
      if (line.trim() !== '') log(tag, stripAnsi(line));
    };
    const onData = (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        flushLine(buf.slice(0, idx).replace(/\r$/, ''));
        buf = buf.slice(idx + 1);
      }
    };
    const onEnd = () => {
      if (buf) flushLine(buf);
      buf = '';
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    return () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
    };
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
    forward,
  };
}

// ─── 账房服务 ────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET 一个地址，2xx–4xx 都算「服务在监听」，网络错误 / 超时 / 5xx 算没通。 */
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

/** 探测 /api/health；没通就拉起账房服务（由桌面壳托管，退出时同步关闭），然后每 500ms 重试，最多 15s。 */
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
  const prepared = ensureDataDir(config, log, deps);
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
  // spawn 的异步错误（ENOENT 等）必须有人接，否则会以未处理的 error 事件崩掉主进程
  child.once('error', (err) => log.log('server', `账房服务进程错误：${err.message}`));
  const stop = () => terminate(child, timing.termGraceMs, group);
  // 立刻把子进程句柄交给调用方托管：即使还在等健康检查时用户退出，也能被 stopServer 结束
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

/**
 * 后端启动编排（可测试）：
 *   - standalone（默认）：只 ensureServer；绝不调用 launchDsh / handEntryToken。
 *   - withDsh（LEDGER_WITH_DSH=1）：沿用旧路径 ensureServer → launchDsh → handEntryToken。
 * 返回 { server, dsh, entryUrl, hand, cancelled }。
 */
async function launchBackend(config, log, deps = {}) {
  const ensureServerFn = deps.ensureServer || ensureServer;
  const server = await ensureServerFn(config, log, deps);
  if (typeof deps.onServer === 'function') deps.onServer(server);
  const result = { server, dsh: null, entryUrl: null, hand: null, cancelled: false };
  if (!config.withDsh) return result;
  if (typeof deps.isQuitting === 'function' && deps.isQuitting()) {
    result.cancelled = true;
    return result;
  }

  const launchDshFn = deps.launchDsh || launchDsh;
  const launched = await launchDshFn(config, log, deps);
  result.dsh = launched;
  if (typeof deps.onDsh === 'function') deps.onDsh(launched);
  result.entryUrl = await launched.ready;
  if (typeof deps.isQuitting === 'function' && deps.isQuitting()) {
    result.cancelled = true;
    return result;
  }

  const handFn = deps.handEntryToken || handEntryToken;
  result.hand = await handFn(config.serverUrl, result.entryUrl, deps, config.cwd);
  return result;
}

// ─── DSH 子进程 ──────────────────────────────────────────────────────────────

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** 给子进程（整个进程组）发信号；子进程已经退出则返回 false。 */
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

/** 先 SIGTERM，graceMs 之后仍没退出就 SIGKILL；子进程 'exit' 后 resolve。 */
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

function exitTitle(code, signal) {
  if (signal) return `DSH 服务已终止（信号 ${signal}）`;
  return `DSH 服务已退出（代码 ${code === null ? '未知' : code}）`;
}

/**
 * 拉起 DSH 并等它打印入口地址。
 * 返回 { child, pid, ready, exited, stop }：
 *   ready   — resolve 为入口地址；在拿到地址之前进程退出 / 超时 / spawn 失败则 reject（LaunchError）
 *   exited  — 进程 close 之后 resolve 为 { code, signal }（不会 reject）
 *   stop    — SIGTERM → 3s → SIGKILL，等进程退出后 resolve
 */
async function launchDsh(config, log, deps = {}) {
  const spawnFn = deps.spawn || child_process.spawn;
  const portFree = deps.isPortFree || isPortFree;
  const timing = Object.assign({}, TIMING, deps.timing || {});
  const groupKill = deps.groupKill !== false;

  const spec = dshSpawnSpec(config);
  for (const [label, p] of [['Node 运行时', spec.cmd], ['dsh 入口', config.bin]]) {
    if (!fs.existsSync(p)) {
      throw new LaunchError(`找不到${label}：${p}`, { title: '找不到 DSH 运行环境' });
    }
  }

  let args = spec.args;
  if (spec.port !== 0 && !(await portFree(spec.port))) {
    log.log('dsh', `端口 ${spec.port} 已被占用（可能已有一个 DSH 实例在跑），改由系统分配端口`);
    // spec.args[0] 是 dsh 入口脚本（bin.js），换端口时不能丢——否则变成 `node --profile …`，Node 直接报 bad option 退出（码 9）
    args = [spec.args[0]].concat(buildDshArgs(config, 0));
  }
  log.log('dsh', `启动：${spec.cmd} ${args.join(' ')}（cwd=${spec.options.cwd}）`);

  const child = spawnFn(spec.cmd, args, spec.options);
  const detachOut = log.forward(child.stdout, 'dsh:out');
  const detachErr = log.forward(child.stderr, 'dsh:err');

  let settled = false;
  let timer = null;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  ready.catch(() => {}); // 调用方未必会 await（例如退出时），避免未处理的 rejection

  const exited = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      detachOut();
      detachErr();
      log.log('dsh', `进程已退出：code=${code === null ? 'null' : code} signal=${signal || 'none'}`);
      resolve({ code: code === null ? null : code, signal: signal || null });
    });
  });

  function fail(err) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    readyReject(err);
  }

  function succeed(url) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    log.log('dsh', `入口地址：${url}`);
    readyResolve(url);
  }

  // 流式解析：只看「已以换行结束」的部分，避免拿到被截断的令牌
  const onChunk = (bufKey) => {
    const buffers = { [bufKey]: '' };
    return (chunk) => {
      if (settled) return;
      buffers[bufKey] += chunk.toString();
      if (buffers[bufKey].length > 65536) buffers[bufKey] = buffers[bufKey].slice(-32768);
      const complete = buffers[bufKey].slice(0, buffers[bufKey].lastIndexOf('\n') + 1);
      const url = parseEntryUrl(complete);
      if (url) succeed(url);
    };
  };
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', onChunk('out'));
  if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', onChunk('err'));

  child.once('error', (err) => {
    fail(new LaunchError(`无法启动 DSH：${err.message}`, { title: '无法启动 DSH', code: err.code }));
  });
  exited.then(({ code, signal }) => {
    if (settled) return;
    fail(new LaunchError(`${exitTitle(code, signal)}，DSH 在打印入口地址之前就退出了`, {
      title: exitTitle(code, signal),
      code,
      signal,
      tail: log.tail(30),
    }));
  });

  timer = setTimeout(() => {
    fail(new LaunchError(`等待 DSH 就绪超时（${Math.round(timing.dshReadyMs / 1000)} 秒）`, {
      title: 'DSH 启动超时',
      tail: log.tail(30),
    }));
    terminate(child, timing.termGraceMs, groupKill);
  }, timing.dshReadyMs);

  async function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    fail(new LaunchError('DSH 已被应用停止', { title: 'DSH 已停止' }));
    await terminate(child, timing.termGraceMs, groupKill);
    return exited;
  }

  return { child, pid: child.pid, ready, exited, stop };
}

// ─── Electron 启动 ───────────────────────────────────────────────────────────

function boot() {
  let electron;
  try {
    electron = require('electron');
  } catch {
    electron = null;
  }
  // 在普通 Node 里 require('electron') 得到的是可执行文件路径字符串，不是 API 对象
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
    withDsh: config.withDsh,
    profile: config.profile,
    port: config.port,
    node: config.node,
    bin: config.bin,
    cwd: config.cwd,
    serverUrl: config.serverUrl,
    serverPort: config.serverPort,
    serverBin: config.serverBin,
    serverDir: config.serverDir,
    staticDir: config.staticDir,
    dataDir: config.dataDir,
    logFile: config.logFile,
  })}`);
  log.log('app', `壳模式：${config.withDsh ? 'DSH Runtime' : 'standalone 降级'}（来源：${config.dshModeSource}）`);

  if (!app.requestSingleInstanceLock()) {
    log.log('app', '已有实例在运行，本实例退出').then(() => app.quit());
    return;
  }

  const preloadPath = path.join(__dirname, 'preload.js');
  const errorPagePath = path.join(__dirname, 'error.html');
  const iconPath = path.join(__dirname, 'icon.png');

  let mainWindow = null;
  let dsh = null; // launchDsh 的返回值
  let serverHandle = null; // ensureServer 拉起时保存 { child, stop }
  let entryUrl = null;
  let quitting = false;
  let starting = false;

  // ── 窗口 ──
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

    /** 只允许账房网站同源的地址（以及本地错误页）留在本窗口内；DSH 自身的界面不在这里打开。 */
    function isAllowedInWindow(url) {
      let u;
      try {
        u = new URL(url);
      } catch {
        return false;
      }
      if (u.protocol === 'file:') return true;
      let base = null;
      try {
        base = new URL(siteUrl(config));
      } catch {
        base = null;
      }
      return Boolean(base && u.origin === base.origin);
    }

    function openExternal(url) {
      shell.openExternal(url).catch((err) => log.log('app', `外部链接打开失败 ${url}：${err.message}`));
    }

    // window.open：同源的在本窗口导航，其余 http(s) 交给系统浏览器；一律不在 App 内新开窗口
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedInWindow(url) && /^https?:/i.test(url) && /^\/api\//.test(new URL(url).pathname)) {
        openExternal(url); // 接口/文件地址不得顶掉 App 主页面（回不来）；交给系统浏览器
      } else if (isAllowedInWindow(url)) {
        if (url !== 'about:blank') win.loadURL(url).catch((err) => log.log('app', `窗口内导航失败 ${url}：${err.message}`));
      } else if (/^https?:\/\//i.test(url)) {
        openExternal(url);
      }
      return { action: 'deny' };
    });

    // 页面自己发起的主框架跳转：离开 DSH 源就拦下来交给系统浏览器
    win.webContents.on('will-navigate', (event, url) => {
      try { if (isAllowedInWindow(url) && /^https?:/i.test(url) && /^\/api\//.test(new URL(url).pathname)) { event.preventDefault(); return; } } catch { /* 落到下面的判断 */ }
      if (isAllowedInWindow(url)) return;
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) openExternal(url);
    });

    win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED（重定向、被新导航取代）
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

  // ── 错误页 ──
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

  // ── DSH / 账房服务生命周期 ──
  function stopDsh() {
    const handle = dsh;
    dsh = null;
    return handle ? handle.stop() : Promise.resolve();
  }

  function stopServer() {
    const handle = serverHandle;
    serverHandle = null;
    if (!handle) return Promise.resolve();
    log.log('server', '结束账房服务子进程');
    return handle.stop();
  }

  function onDshExit({ code, signal }) {
    showError(new LaunchError('DSH 服务意外退出，界面已断开连接。点击「重新启动」再试。', {
      title: exitTitle(code, signal),
      code,
      signal,
      tail: log.tail(30),
    }));
  }

  /** 只托管我们自己拉起的账房内核（server.started === true）；复用已在跑的实例时不持有句柄、退出也不动它。 */
  function wireServer(server) {
    if (!server || !server.started || !server.child) return;
    if (serverHandle && serverHandle.child === server.child) return;
    const handle = { child: server.child, stop: server.stop };
    serverHandle = handle;
    if (typeof server.child.once === 'function') {
      server.child.once('exit', () => {
        if (serverHandle !== handle) return; // 已被 stopServer / restart 接管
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

  /**
   * 默认 standalone：探测/拉起账房服务 → 建窗口并加载 /?shell=standalone（不启动 DSH、不调用 /api/dsh/connect）。
   * LEDGER_WITH_DSH=1：旧路径，额外拉起 DSH、交接入口地址、监听 DSH 退出。
   */
  async function start() {
    if (starting || quitting) return;
    starting = true;
    try {
      const backend = await launchBackend(config, log, {
        onSpawn: (child, stop) => wireServer({ started: true, child, stop }),
        onServer: (server) => wireServer(server),
        onDsh: (launched) => { dsh = launched; },
        isQuitting: () => quitting,
      });
      const server = backend.server;
      if (quitting) {
        await stopServer();
        return; // 等账房服务期间用户退出了应用
      }
      if (!server.ok) {
        log.log('server', `账房服务未就绪：${server.error}`);
        if (!config.withDsh) {
          await showError(new LaunchError(`账房服务未就绪：${server.error}`, {
            title: '账房服务未就绪',
            tail: log.tail(30),
          }));
          return;
        }
        dialog.showMessageBox({
          type: 'warning',
          message: '账房服务未就绪',
          detail: `${server.error}\n\n界面仍会打开；稍后可以在界面里再试「启动服务」。日志：${config.logFile}`,
          buttons: ['继续'],
        });
      }

      if (config.withDsh && backend.dsh) {
        const launched = backend.dsh;
        entryUrl = backend.entryUrl;
        const handed = backend.hand || { ok: false, message: '未执行交接' };
        if (!handed.ok) {
          log.log('app', `把 DSH 入口交给账房服务失败：${handed.message || '未知错误'}（对话页将显示未接入 DSH）`);
        } else {
          log.log('app', `账房服务已接入 DSH（${handed.origin || ''}）`);
        }
        // 拿到地址之后进程再退出，才算「运行中退出」→ 错误页
        launched.exited.then((info) => {
          if (dsh !== launched) return; // 已被 stop()/restart 替换
          dsh = null;
          onDshExit(info);
        });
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
    await Promise.all([stopDsh(), stopServer()]);
    await start();
  }

  // ── 应用级事件 ──
  app.on('second-instance', () => {
    log.log('app', '收到二次启动请求，聚焦现有窗口');
    focusWindow();
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    log.log('app', `退出：先结束${config.withDsh ? ' DSH 与' : ''}账房服务子进程`);
    Promise.all([stopDsh(), stopServer()]).finally(() => {
      log.flush().finally(() => app.quit());
    });
  });

  app.on('will-quit', () => {
    if (dsh) killTree(dsh.child, 'SIGKILL', true);
    if (serverHandle) killTree(serverHandle.child, 'SIGKILL', true);
  });

  process.on('exit', () => {
    if (dsh) killTree(dsh.child, 'SIGTERM', true);
    if (serverHandle) killTree(serverHandle.child, 'SIGTERM', true);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('activate', () => {
    if (!mainWindow && !starting && !quitting) start();
  });

  // ── 内容区空白处拖动窗口（JS 实现，不用 -webkit-app-region）──
  // CSS drag 区会在命中测试层拦截滚轮：滚轮落在 drag 区域上整块滚不动（收件箱卡片间隙
  // 曾因此滚不了）。所以 .content 不设 CSS drag，改由渲染进程在 mousedown 命中容器自身
  // 空白（event.target === .content/.main）时发 IPC，这里按光标位移移动窗口；滚轮与
  // 所有滚动容器完全不受影响。
  let winDrag = null;
  ipcMain.on('window-drag-start', () => {
    if (!mainWindow || mainWindow.isDestroyed() || winDrag) return;
    const start = screen.getCursorScreenPoint();
    const [wx, wy] = mainWindow.getPosition();
    const stop = () => {
      if (!winDrag) return;
      clearInterval(winDrag.timer);
      if (winDrag.timeout) clearTimeout(winDrag.timeout);
      ipcMain.removeListener('window-drag-end', stop);
      winDrag = null;
    };
    winDrag = { timer: null, timeout: null, lastX: start.x, lastY: start.y, stop };
    winDrag.timer = setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed()) { stop(); return; }
      const p = screen.getCursorScreenPoint();
      if (p.x !== winDrag.lastX || p.y !== winDrag.lastY) {
        mainWindow.setPosition(wx + p.x - start.x, wy + p.y - start.y);
        winDrag.lastX = p.x; winDrag.lastY = p.y;
      }
    }, 16);
    ipcMain.once('window-drag-end', stop);
    winDrag.timeout = setTimeout(stop, 15000); // 兜底：mouseup 丢失（切窗口等）时不至于永久拖住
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
    // 网站是无构建链直接读盘的静态文件：每次启动清掉 HTTP 缓存，保证窗口里一定是当前版本
    // （旧版响应没有 Cache-Control，Chromium 会按启发式新鲜度继续用缓存，连服务器都不问）
    try { await session.defaultSession.clearCache(); } catch (err) { log.log('app', `清缓存失败：${err.message}`); }
    // 权限请求（语音输入的麦克风等）：与 Electron 默认一致一律放行，真正把关的是 macOS TCC ——
    // 首次录音时系统会弹「想使用麦克风」授权框，拒绝与否记录在 系统设置 → 隐私与安全性 → 麦克风。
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
      credits: config.withDsh
        ? `旧 DSH 模式：拉起 DeepSeek Harness（profile：${config.profile}）并把它接入账房服务；窗口里只有账房网站。\n账房服务：${config.serverUrl}`
        : `AI 账房桌面版：内置账房内核（${config.serverUrl}），不依赖 DeepSeek Harness。`,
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
  pickDshNode,
  pickDshBin,
  pickSkillsDir,
  ensureDataDir,
  serverEnv,
  serverSpawnSpec,
  buildDshArgs,
  childEnv,
  dshSpawnSpec,
  stripAnsi,
  isLoopbackHost,
  normalizeEntryUrl,
  parseEntryUrl,
  createLogger,
  httpReachable,
  ensureServer,
  launchBackend,
  isPortFree,
  killTree,
  terminate,
  launchDsh,
  exitTitle,
  siteUrl,
  handEntryToken,
};

// 入口判断。`electron .` 通过 package.json 的 main 加载本文件时，Electron（实测 33.x）
// 不会把本模块设为 require.main（require.main 为 undefined），只靠 `require.main === module`
// 会让启动函数永远不执行——进程空转、不开窗、不拉 DSH。所以 Electron 主进程里（有
// process.versions.electron 且不是 ELECTRON_RUN_AS_NODE 的普通 Node 模式）也直接启动；
// 普通 Node 下被测试 require 时两者都不满足，行为不变。
const isElectronMainProcess = Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE !== '1';
if (require.main === module || (isElectronMainProcess && require.main == null)) boot();

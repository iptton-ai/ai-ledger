'use strict';

/**
 * 不依赖 Electron 的冒烟测试：node --test test/
 * 覆盖纯粹 standalone 模式：配置解析、打包资源剥离校验、内核探测/拉起/复用/清理。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const { EventEmitter } = require('events');

const main = require('../main.js');
const desktopPkg = require('../package.json');

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal) => {
    child.kills.push(signal);
    setTimeout(() => {
      child.signalCode = signal;
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    }, 0);
    return true;
  };
  return child;
}

function tempConfig(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ledger-app-test-'));
  return main.resolveConfig(Object.assign({
    LEDGER_LOG_FILE: path.join(tmpDir, 'log.txt'),
    LEDGER_SERVER_BIN: __filename,
    LEDGER_SERVER_DIR: os.tmpdir(),
    LEDGER_DATA_DIR: path.join(tmpDir, 'data'),
    LEDGER_STATIC_DIR: path.join(tmpDir, 'static'),
  }, overrides));
}

async function cleanup(config, log) {
  if (log) await log.flush();
  fs.rmSync(path.dirname(config.logFile), { recursive: true, force: true });
}

test('desktop/package.json：打包产物不得包含 data-seed 或任何个人 seed_*.json', () => {
  const extra = (desktopPkg.build && desktopPkg.build.extraResources) || [];
  const raw = JSON.stringify(extra);
  assert.equal(raw.includes('data-seed'), false, 'extraResources 不得包含 data-seed');
  assert.equal(raw.includes('seed_'), false, 'extraResources 不得包含 seed_*.json');
  assert.equal(raw.includes('../data'), false, 'extraResources 不得拷贝 ../data');
  assert.ok(extra.some((e) => e.to === 'bin/ai-ledger'), '应包含内核二进制');
  assert.ok(extra.some((e) => e.to === 'static'), '应包含静态前端资源');
});

test('resolveConfig：默认值与环境变量覆盖（纯 standalone）', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const cfg = main.resolveConfig({});
  assert.equal(cfg.mode, 'standalone');
  assert.equal(cfg.serverUrl, 'http://127.0.0.1:8790');
  assert.equal(cfg.serverPort, 8790);
  assert.equal(cfg.serverBin, path.join(repoRoot, 'target/release/ai-ledger'));
  assert.equal(cfg.staticDir, path.join(repoRoot, 'static'));
  assert.equal(cfg.dataDir, path.join(repoRoot, 'data'));
  assert.equal('seedDir' in cfg, false, '不再有 seedDir');
  assert.equal('withDsh' in cfg, false, '不再有 withDsh');

  const ovr = main.resolveConfig({
    LEDGER_SERVER_URL: 'http://127.0.0.1:9000/',
    LEDGER_SERVER_BIN: '/tmp/ai-ledger',
    LEDGER_DATA_DIR: '/tmp/data-x',
    LEDGER_STATIC_DIR: '/tmp/static-x',
  });
  assert.equal(ovr.serverUrl, 'http://127.0.0.1:9000');
  assert.equal(ovr.serverPort, 9000);
  assert.equal(ovr.serverBin, '/tmp/ai-ledger');
  assert.equal(ovr.dataDir, '/tmp/data-x');
  assert.equal(ovr.staticDir, '/tmp/static-x');
  assert.equal(main.resolveConfig({ AI_LEDGER_DATA_DIR: '/tmp/inherited-data' }).dataDir, '/tmp/inherited-data');
  assert.equal(main.resolveConfig({ LEDGER_SERVER_URL: 'not a url' }).serverUrl, 'http://127.0.0.1:8790');
});

test('detectProjectRoot：源码/worktree 使用当前仓库根，.asar 回退主仓库', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  assert.equal(main.DEFAULTS.serverDir, repoRoot);
  assert.equal(main.DEFAULTS.serverBin, path.join(repoRoot, 'target/release/ai-ledger'));
  assert.equal(main.DEFAULTS.staticDir, path.join(repoRoot, 'static'));
  assert.equal(main.DEFAULTS.dataDir, path.join(repoRoot, 'data'));
  assert.equal(
    main.detectProjectRoot('/Applications/AI 账房.app/Contents/Resources/app.asar'),
    '/Users/zxnap/研翎科技有限公司/ai-ledger',
  );
});

test('resolveConfig：打包后用 resourcesPath/bin、resourcesPath/static、userData/data', () => {
  const resourcesPath = '/Applications/AI 账房.app/Contents/Resources';
  const userDataPath = '/Users/someone/Library/Application Support/AI 账房';
  const cfg = main.resolveConfig({}, {
    isPackaged: true,
    resourcesPath,
    userDataPath,
    projectRoot: '/nonexistent/repo',
    exists: (p) => p === path.join(resourcesPath, 'bin/ai-ledger') || p === path.join(resourcesPath, 'static'),
  });
  assert.equal(cfg.serverBin, path.join(resourcesPath, 'bin/ai-ledger'));
  assert.equal(cfg.staticDir, path.join(resourcesPath, 'static'));
  assert.equal(cfg.dataDir, path.join(userDataPath, 'data'));
  assert.equal(cfg.serverDir, resourcesPath);
  assert.equal(cfg.mode, 'standalone');
});

test('ensureDataDir：仅创建空目录，不复制任何种子文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ledger-dir-test-'));
  const dataDir = path.join(tmp, 'nested', 'data');
  const r = main.ensureDataDir({ dataDir });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(dataDir), true);
  assert.deepEqual(fs.readdirSync(dataDir), [], '空目录不应预填任何文件');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('serverSpawnSpec / serverEnv：传 AI_LEDGER_DATA_DIR / STATIC_DIR / SHELL=standalone / PORT', () => {
  const config = main.resolveConfig({
    LEDGER_SERVER_URL: 'http://127.0.0.1:9123',
    LEDGER_DATA_DIR: '/tmp/data-x',
    LEDGER_STATIC_DIR: '/tmp/static-x',
  });
  const spec = main.serverSpawnSpec(config, { PATH: '/usr/bin', AI_LEDGER_SHELL: 'dsh' });
  assert.equal(spec.cmd, config.serverBin);
  assert.deepEqual(spec.args, []);
  assert.equal(spec.options.env.AI_LEDGER_DATA_DIR, '/tmp/data-x');
  assert.equal(spec.options.env.AI_LEDGER_STATIC_DIR, '/tmp/static-x');
  assert.equal(spec.options.env.AI_LEDGER_SHELL, 'standalone');
  assert.equal(spec.options.env.AI_LEDGER_PORT, '9123');
  assert.equal(spec.options.env.PATH, '/usr/bin');
  assert.equal(main.siteUrl(config), 'http://127.0.0.1:9123/?shell=standalone');
});

test('isPortFree：正在监听的端口为 false', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await main.isPortFree(port), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await main.isPortFree(port), true);
});

test('httpReachable / ensureServer：服务在跑就不拉起；拉起后轮询就绪；退出可清理', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const config = tempConfig({ LEDGER_SERVER_URL: `http://127.0.0.1:${port}` });
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  assert.equal(await main.httpReachable(`http://127.0.0.1:${port}/api/health`, 500), true);
  assert.equal(await main.httpReachable(`http://127.0.0.1:1/api/health`, 500), false);

  const spawnCalls = [];
  const r1 = await main.ensureServer(config, log, {
    spawn: (...a) => { spawnCalls.push(a); return fakeChild(7); },
  });
  assert.deepEqual(r1, { ok: true, started: false });
  assert.equal(spawnCalls.length, 0);

  await new Promise((resolve) => server.close(resolve));
  let spawned = 0;
  let spawnedChild = null;
  const r2 = await main.ensureServer(config, log, {
    spawn: () => {
      spawned += 1;
      setImmediate(() => server.listen(port, '127.0.0.1', () => {}));
      spawnedChild = fakeChild(8);
      return spawnedChild;
    },
    sleep: async () => new Promise((r) => setTimeout(r, 5)),
    timing: { serverWaitMs: 3000, serverRetryMs: 5, serverProbeMs: 500 },
  });
  assert.equal(spawned, 1);
  assert.equal(r2.ok, true);
  assert.equal(r2.started, true);
  await r2.stop();
  assert.deepEqual(spawnedChild.kills, ['SIGTERM']);
  await new Promise((resolve) => server.close(resolve));

  const noBin = Object.assign({}, config, { serverBin: path.join(os.tmpdir(), 'no-such-ai-ledger') });
  const r3 = await main.ensureServer(noBin, log, { httpReachable: async () => false });
  assert.equal(r3.ok, false);
  assert.equal(r3.started, false);
  assert.match(r3.error, /找不到账房服务/);

  await cleanup(config, log);
});

test('launchBackend：纯 standalone 只调用 ensureServer', async () => {
  const config = tempConfig({ LEDGER_SERVER_URL: 'http://127.0.0.1:9123' });
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  const serverResult = { ok: true, started: false };
  const result = await main.launchBackend(config, log, { ensureServer: async () => serverResult });
  assert.equal(result.server, serverResult);
  assert.equal(result.cancelled, false);
  await cleanup(config, log);
});

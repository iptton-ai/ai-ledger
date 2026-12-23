'use strict';

/**
 * 不依赖 Electron 的冒烟测试：node --test test/
 *   - parseEntryUrl：从混杂日志里取第一条入口地址
 *   - 用假的 child_process.spawn 模拟 DSH 启动：分块输出 → 解析出地址 → 日志落盘 → stop() 发信号
 *   - resolveConfig（standalone 默认 / WITH_DSH / 打包路径 deps 注入）/ buildDshArgs / ensureServer / isPortFree
 *   - launchBackend：默认 standalone 绝不调用 DSH；LEDGER_WITH_DSH=1 保留旧 DSH 路径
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

// ─── 假的子进程 ─────────────────────────────────────────────────────────────

function fakeStream() {
  const s = new EventEmitter();
  s.setEncoding = () => {};
  return s;
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = fakeStream();
  child.stderr = fakeStream();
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
    LEDGER_DSH_NODE: process.execPath, // Node 真实存在即可，测试里不会真的执行
    LEDGER_DSH_BIN: __filename,
    LEDGER_SERVER_BIN: __filename, // 同上：ensureServer 只检查文件存在
    LEDGER_SERVER_DIR: os.tmpdir(),
    LEDGER_DATA_DIR: path.join(tmpDir, 'data'),
    LEDGER_STATIC_DIR: path.join(tmpDir, 'static'),
  }, overrides));
}

/** 先等日志异步落盘，再删临时目录。 */
async function cleanup(config, log) {
  if (log) await log.flush();
  fs.rmSync(path.dirname(config.logFile), { recursive: true, force: true });
}

// ─── parseEntryUrl ──────────────────────────────────────────────────────────

test('parseEntryUrl：从混杂日志里取第一条入口地址', () => {
  const text = [
    '[boot] composing profile ledger',
    'dsh web: http://127.0.0.1:41790/?token=abc',
    'remote: http://127.0.0.1:41790/?token=def',
    'done',
  ].join('\n');
  assert.equal(main.parseEntryUrl(text), 'http://127.0.0.1:41790/?token=abc');
});

test('parseEntryUrl：忽略非回环地址、带路径的地址、不在行尾的地址、无 label 的裸地址', () => {
  const text = [
    'update: https://api.deepseek.com/v1/check',
    'probe: http://127.0.0.1:41790/api/health',
    'warn: fetch http://127.0.0.1:41790/?token=abc failed',
    'x: http://127.0.0.1:41790/?token=abc trailing',
    'http://127.0.0.1:41790/?token=bare',
    'dsh web: http://127.0.0.1:41790/?token=ok',
  ].join('\r\n'); // CRLF 也要能处理
  assert.equal(main.parseEntryUrl(text), 'http://127.0.0.1:41790/?token=ok');
});

test('parseEntryUrl：ANSI 颜色码、带时间戳的 label、中文冒号', () => {
  assert.equal(
    main.parseEntryUrl('\u001b[32mdsh web\u001b[0m: \u001b[1mhttp://127.0.0.1:41790/?token=abc\u001b[0m'),
    'http://127.0.0.1:41790/?token=abc',
  );
  assert.equal(
    main.parseEntryUrl('[12:17:13] dsh web: http://127.0.0.1:41790/?token=abc'),
    'http://127.0.0.1:41790/?token=abc',
  );
  assert.equal(main.parseEntryUrl('dsh web：http://127.0.0.1:41790/?token=abc'), 'http://127.0.0.1:41790/?token=abc');
  assert.equal(main.parseEntryUrl('dsh web: http://localhost:3080/?token=abc'), 'http://localhost:3080/?token=abc');
});

test('parseEntryUrl：没有地址时返回 null', () => {
  assert.equal(main.parseEntryUrl(''), null);
  assert.equal(main.parseEntryUrl(undefined), null);
  assert.equal(main.parseEntryUrl('dsh web: opening the default browser; pass --no-open to disable'), null);
});

// ─── 配置与参数 ─────────────────────────────────────────────────────────────

test('desktop/package.json：打包产物不得包含 data-seed 或任何个人 seed_*.json', () => {
  const extra = (desktopPkg.build && desktopPkg.build.extraResources) || [];
  const raw = JSON.stringify(extra);
  assert.equal(raw.includes('data-seed'), false, 'extraResources 不得包含 data-seed');
  assert.equal(raw.includes('seed_'), false, 'extraResources 不得包含 seed_*.json');
  assert.equal(raw.includes('../data'), false, 'extraResources 不得拷贝 ../data');
  assert.ok(extra.some((e) => e.to === 'bin/ai-ledger'), '应包含内核二进制');
  assert.ok(extra.some((e) => e.to === 'static'), '应包含静态前端资源');
});

test('resolveConfig：默认值、LEDGER_WITH_DSH 显式开关与 auto 自动探测', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const cfgForceOff = main.resolveConfig({ LEDGER_WITH_DSH: '0' });
  assert.equal(cfgForceOff.mode, 'standalone');
  assert.equal(cfgForceOff.withDsh, false);
  assert.equal(cfgForceOff.dshModeSource, 'env');
  assert.equal(cfgForceOff.port, 41790);
  assert.equal(cfgForceOff.profile, 'ledger');
  assert.equal(cfgForceOff.serverUrl, 'http://127.0.0.1:8790');
  assert.equal(cfgForceOff.serverPort, 8790);
  assert.equal(cfgForceOff.serverBin, path.join(repoRoot, 'target/release/ai-ledger'));
  assert.equal(cfgForceOff.staticDir, path.join(repoRoot, 'static'));
  assert.equal(cfgForceOff.dataDir, path.join(repoRoot, 'data'));
  assert.equal('seedDir' in cfgForceOff, false, '不再有 seedDir');
  assert.ok(cfgForceOff.node.endsWith('/bin/node'));

  // auto 自动探测：Node + DSH 入口都存在 → 启用 DSH Runtime；缺失任意一个 → 降级 standalone
  const cfgAutoOn = main.resolveConfig(
    { LEDGER_DSH_NODE: '/opt/node', LEDGER_DSH_BIN: '/opt/dsh/bin.js' },
    { exists: (p) => p === '/opt/node' || p === '/opt/dsh/bin.js' },
  );
  assert.equal(cfgAutoOn.withDsh, true);
  assert.equal(cfgAutoOn.mode, 'dsh');
  assert.equal(cfgAutoOn.dshModeSource, 'auto');

  const cfgAutoOff = main.resolveConfig(
    { LEDGER_DSH_NODE: '/opt/node', LEDGER_DSH_BIN: '/opt/dsh/bin.js' },
    { exists: (p) => p === '/opt/node' },
  );
  assert.equal(cfgAutoOff.withDsh, false);
  assert.equal(cfgAutoOff.mode, 'standalone');
  assert.equal(cfgAutoOff.dshModeSource, 'auto');

  const ovr = main.resolveConfig({
    LEDGER_PORT: '0',
    LEDGER_PROFILE: 'p2',
    LEDGER_SERVER_URL: 'http://127.0.0.1:9000/',
    LEDGER_DSH_NODE: '/tmp/n/node',
    LEDGER_DSH_BIN: '/tmp/bin.js',
    LEDGER_SERVER_BIN: '/tmp/ai-ledger',
    LEDGER_DATA_DIR: '/tmp/data-x',
    LEDGER_STATIC_DIR: '/tmp/static-x',
    LEDGER_WITH_DSH: '1',
  });
  assert.equal(ovr.port, 0);
  assert.equal(ovr.profile, 'p2');
  assert.equal(ovr.serverUrl, 'http://127.0.0.1:9000');
  assert.equal(ovr.serverPort, 9000);
  assert.equal(ovr.node, '/tmp/n/node');
  assert.equal(ovr.bin, '/tmp/bin.js');
  assert.equal(ovr.serverBin, '/tmp/ai-ledger');
  assert.equal(ovr.dataDir, '/tmp/data-x');
  assert.equal(ovr.staticDir, '/tmp/static-x');
  assert.equal(ovr.withDsh, true);
  assert.equal(ovr.mode, 'dsh');
  assert.equal(ovr.dshModeSource, 'env');

  assert.equal(main.resolveConfig({ LEDGER_PORT: 'abc' }).port, 41790, '非法端口回落到默认值');
  assert.equal(main.resolveConfig({ AI_LEDGER_DATA_DIR: '/tmp/inherited-data' }).dataDir, '/tmp/inherited-data');
  assert.equal(main.resolveConfig({ LEDGER_SERVER_URL: 'not a url' }).serverUrl, 'http://127.0.0.1:8790');
});

test('detectProjectRoot：源码/worktree 使用当前仓库根，.asar 回退应用的同级项目路径', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  assert.equal(main.DEFAULTS.serverDir, repoRoot);
  assert.equal(main.DEFAULTS.serverBin, path.join(repoRoot, 'target/release/ai-ledger'));
  assert.equal(main.DEFAULTS.staticDir, path.join(repoRoot, 'static'));
  assert.equal(main.DEFAULTS.dataDir, path.join(repoRoot, 'data'));
  assert.equal(
    main.detectProjectRoot('/Applications/AI 账房.app/Contents/Resources/app.asar'),
    path.join(path.dirname(repoRoot), path.basename(repoRoot)),
  );
});

test('serverEnv：隔离显式继承的 AI_LEDGER_DB，使用当前配置的数据目录', () => {
  const cfg = main.resolveConfig({ LEDGER_DATA_DIR: '/tmp/new-device/data', LEDGER_WITH_DSH: '0' });
  const env = main.serverEnv(cfg, { AI_LEDGER_DB: '/tmp/old-device/ai-ledger.db' });
  assert.equal(env.AI_LEDGER_DB, undefined);
  assert.equal(env.AI_LEDGER_DATA_DIR, '/tmp/new-device/data');
});

test('resolveConfig：打包后优先识别 resourcesPath/dsh-runtime 与 skills，并隔离 DSH_HOME', () => {
  const resourcesPath = '/Applications/AI 账房.app/Contents/Resources';
  const userDataPath = '/Users/someone/Library/Application Support/AI 账房';
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const packagedNode = path.join(resourcesPath, 'dsh-runtime', exe);
  const packagedDshBin = path.join(resourcesPath, 'dsh-runtime', 'dsh', 'lib', 'bin.js');
  const packagedSkills = path.join(resourcesPath, 'skills');
  const existsCalls = [];
  const cfg = main.resolveConfig({}, {
    isPackaged: true,
    resourcesPath,
    userDataPath,
    projectRoot: '/nonexistent/repo',
    exists: (p) => {
      existsCalls.push(p);
      return p === path.join(resourcesPath, 'bin/ai-ledger')
        || p === path.join(resourcesPath, 'static')
        || p === path.join(resourcesPath, 'dsh-runtime')
        || p === packagedNode
        || p === packagedDshBin
        || p === packagedSkills;
    },
  });
  assert.equal(cfg.serverBin, path.join(resourcesPath, 'bin/ai-ledger'));
  assert.equal(cfg.staticDir, path.join(resourcesPath, 'static'));
  assert.equal(cfg.dataDir, path.join(userDataPath, 'data'));
  assert.equal(cfg.serverDir, resourcesPath);
  assert.equal(cfg.serverUrl, 'http://127.0.0.1:8790');
  assert.equal(cfg.node, packagedNode);
  assert.equal(cfg.bin, packagedDshBin);
  assert.equal(cfg.dshHome, path.join(userDataPath, 'dsh'));
  assert.equal(cfg.skillsDir, packagedSkills);
  assert.equal(cfg.withDsh, true, '包内 dsh-runtime 存在时自动启用 DSH 模式');
  assert.equal(cfg.mode, 'dsh');
  assert.ok(existsCalls.includes(path.join(resourcesPath, 'bin/ai-ledger')));

  const env = main.childEnv(cfg, { PATH: '/usr/bin' });
  assert.equal(env.DSH_HOME, path.join(userDataPath, 'dsh'));
  assert.equal(env.AI_LEDGER_SKILLS_DIR, packagedSkills);

  // 未随包携带 dsh-runtime 时自动降级 standalone
  const noRuntime = main.resolveConfig({}, {
    isPackaged: true,
    resourcesPath,
    userDataPath,
    projectRoot: '/nonexistent/repo',
    exists: (p) => p === path.join(resourcesPath, 'bin/ai-ledger') || p === path.join(resourcesPath, 'static'),
  });
  assert.equal(noRuntime.withDsh, false);
  assert.equal(noRuntime.mode, 'standalone');
  assert.equal(noRuntime.dshHome, '');
  assert.equal(noRuntime.skillsDir, '');
});

test('resolveConfig：二进制/静态/数据目录优先级（env > packaged > repo release > repo debug）', () => {
  const projectRoot = '/repo';
  const resourcesPath = '/App/Contents/Resources';
  const packagedBin = path.join(resourcesPath, 'bin/ai-ledger');
  const packagedStatic = path.join(resourcesPath, 'static');
  const release = path.join(projectRoot, 'target/release/ai-ledger');
  const debug = path.join(projectRoot, 'target/debug/ai-ledger');
  const packagedDeps = { isPackaged: true, resourcesPath, userDataPath: '/ud', projectRoot };

  // 打包资源缺失 → 回退 repo target/release；repo static
  const fallbackRelease = main.resolveConfig({}, { ...packagedDeps, exists: (p) => p === release });
  assert.equal(fallbackRelease.serverBin, release);
  assert.equal(fallbackRelease.staticDir, path.join(projectRoot, 'static'));

  // release 也没有、debug 在 → debug
  const fallbackDebug = main.resolveConfig({}, { ...packagedDeps, exists: (p) => p === debug });
  assert.equal(fallbackDebug.serverBin, debug);

  // 全不存在：打包版报 resourcesPath/bin；开发版报 target/release
  assert.equal(main.resolveConfig({}, { ...packagedDeps, exists: () => false }).serverBin, packagedBin);
  assert.equal(
    main.resolveConfig({}, { isPackaged: false, projectRoot, exists: () => false }).serverBin,
    release,
  );

  // env 覆盖一切
  const env = main.resolveConfig({
    LEDGER_SERVER_BIN: '/custom/bin/ai-ledger',
    LEDGER_STATIC_DIR: '/custom/static',
    LEDGER_DATA_DIR: '/custom/data',
  }, { ...packagedDeps, exists: (p) => p === packagedBin || p === packagedStatic });
  assert.equal(env.serverBin, '/custom/bin/ai-ledger');
  assert.equal(env.staticDir, '/custom/static');
  assert.equal(env.dataDir, '/custom/data');

  // 非打包（开发）不使用 resourcesPath，数据目录是 repo/data
  const dev = main.resolveConfig({}, {
    isPackaged: false,
    resourcesPath,
    userDataPath: '/ud',
    projectRoot,
    exists: (p) => p === packagedBin || p === release,
  });
  assert.equal(dev.serverBin, release);
  assert.equal(dev.staticDir, path.join(projectRoot, 'static'));
  assert.equal(dev.dataDir, path.join(projectRoot, 'data'));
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

test('serverSpawnSpec / serverEnv：拉起内核时传 AI_LEDGER_DATA_DIR / STATIC_DIR / SHELL=standalone / PORT', () => {
  const config = main.resolveConfig({
    LEDGER_SERVER_URL: 'http://127.0.0.1:9123',
    LEDGER_DATA_DIR: '/tmp/data-x',
    LEDGER_STATIC_DIR: '/tmp/static-x',
  });
  assert.equal(config.serverPort, 9123);
  const spec = main.serverSpawnSpec(config, { PATH: '/usr/bin', AI_LEDGER_SHELL: 'dsh' });
  assert.equal(spec.cmd, config.serverBin);
  assert.deepEqual(spec.args, []);
  assert.equal(spec.options.cwd, config.serverDir);
  assert.equal(spec.options.detached, process.platform !== 'win32');
  assert.equal(spec.options.stdio, 'ignore');
  assert.equal(spec.options.env.AI_LEDGER_DATA_DIR, '/tmp/data-x');
  assert.equal(spec.options.env.AI_LEDGER_STATIC_DIR, '/tmp/static-x');
  assert.equal(spec.options.env.AI_LEDGER_SHELL, 'standalone', '桌面拉起的壳始终是 standalone');
  assert.equal(spec.options.env.AI_LEDGER_PORT, '9123');
  assert.equal(spec.options.env.PATH, '/usr/bin', '其余环境变量原样继承');
});

test('buildDshArgs：不能出现 web 位置参数（会被展开成第二个 --profile 而报错）', () => {
  const args = main.buildDshArgs(tempConfig());
  assert.deepEqual(args, ['--profile', 'ledger', '--no-open', '--port', '41790']);
  assert.ok(!args.includes('web'));
  assert.deepEqual(main.buildDshArgs(tempConfig(), 0), ['--profile', 'ledger', '--no-open', '--port', '0']);
});

test('dshSpawnSpec：PATH 最前面是 Node 24 所在目录；第一个参数是 dsh 入口脚本', () => {
  const spec = main.dshSpawnSpec(tempConfig({ LEDGER_DSH_CWD: '/tmp/cwd', LEDGER_DSH_BIN: '/tmp/dsh/bin.js' }));
  assert.equal(spec.cmd, process.execPath);
  // 漏掉 bin.js 时 node 会把 --profile 当成自己的选项：bad option（code 9）
  assert.equal(spec.args[0], '/tmp/dsh/bin.js');
  assert.deepEqual(spec.args.slice(1), ['--profile', 'ledger', '--no-open', '--port', '41790']);
  assert.equal(spec.options.cwd, '/tmp/cwd');
  assert.equal(spec.options.detached, process.platform !== 'win32');
  assert.deepEqual(spec.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.ok(spec.options.env.PATH.startsWith(path.dirname(process.execPath) + path.delimiter));
});

// ─── launchDsh（mock spawn） ────────────────────────────────────────────────

test('launchDsh：mock spawn 分块输出 → 取到第一条地址 → 日志落盘 → stop 发 SIGTERM', async () => {
  const config = tempConfig();
  const calls = [];
  const child = fakeChild(424242);
  const spawn = (cmd, args, options) => {
    calls.push([cmd, args, options]);
    setImmediate(() => {
      child.stdout.emit('data', '[boot] composing profile ledger\n');
      child.stdout.emit('data', 'dsh web: http://127.0.0.1:4179'); // 地址被切成两块
      child.stderr.emit('data', 'warn: something verbose\n');
      child.stdout.emit('data', '0/?token=abc\r\ndsh web: http://127.0.0.1:41790/?token=second\n');
    });
    return child;
  };
  const log = main.createLogger(config.logFile, { ringSize: 50 });

  const handle = await main.launchDsh(config, log, { spawn, isPortFree: async () => true, groupKill: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], config.node);
  assert.deepEqual(calls[0][1], [config.bin, '--profile', 'ledger', '--no-open', '--port', '41790']);
  assert.equal(await handle.ready, 'http://127.0.0.1:41790/?token=abc');

  const { code, signal } = await handle.stop();
  assert.equal(signal, 'SIGTERM');
  assert.equal(code, null);
  assert.deepEqual(child.kills, ['SIGTERM']);

  await log.flush();
  const text = fs.readFileSync(config.logFile, 'utf8');
  assert.match(text, /\[dsh:out\] dsh web: http:\/\/127\.0\.0\.1:41790\/\?token=abc/);
  assert.match(text, /\[dsh:err\] warn: something verbose/);
  assert.match(text, /\[dsh\] 进程已退出：code=null signal=SIGTERM/);
  assert.match(text, /\[dsh:out\] dsh web: http:\/\/127\.0\.0\.1:41790\/\?token=second/, '拿到地址后仍继续转发日志');
  assert.ok(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] \[dsh\]/m.test(text), '每行带时间戳');
  await cleanup(config, log);
});

test('launchDsh：端口被占用时改用 --port 0', async () => {
  const config = tempConfig();
  const calls = [];
  const child = fakeChild(1);
  const spawn = (cmd, args, options) => {
    calls.push([cmd, args, options]);
    setImmediate(() => child.stdout.emit('data', 'dsh web: http://127.0.0.1:50001/?token=x\n'));
    return child;
  };
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  const handle = await main.launchDsh(config, log, {
    spawn,
    isPortFree: async (port) => port !== 41790,
    groupKill: false,
  });
  // 第一个参数必须仍是 dsh 入口脚本：曾经丢掉它变成 `node --profile …`，Node 报 bad option 退出（码 9）
  assert.deepEqual(calls[0][1], [config.bin, '--profile', 'ledger', '--no-open', '--port', '0']);
  assert.equal(await handle.ready, 'http://127.0.0.1:50001/?token=x');
  await handle.stop();
  await cleanup(config, log);
});

test('launchDsh：打印地址之前退出 → ready 以退出码 reject，错误里带日志尾巴', async () => {
  const config = tempConfig();
  const child = fakeChild(1);
  const spawn = () => {
    setImmediate(() => {
      child.stderr.emit('data', 'Error: dsh: profile "ledger" does not exist\n');
      setImmediate(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
    });
    return child;
  };
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  const handle = await main.launchDsh(config, log, {
    spawn,
    isPortFree: async () => true,
    groupKill: false,
  });
  await assert.rejects(handle.ready, (err) => {
    assert.ok(err instanceof main.LaunchError);
    assert.equal(err.title, 'DSH 服务已退出（代码 1）');
    assert.equal(err.code, 1);
    assert.match(err.message, /打印入口地址之前就退出了/);
    assert.match(err.tail, /profile "ledger" does not exist/);
    return true;
  });
  assert.deepEqual(await handle.exited, { code: 1, signal: null });
  await cleanup(config, log);
});

test('launchDsh：超时 → reject 并结束子进程；找不到运行时 → 直接抛错', async () => {
  const config = tempConfig();
  const child = fakeChild(1);
  const quietSpawn = () => child;
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  const handle = await main.launchDsh(config, log, {
    spawn: quietSpawn,
    isPortFree: async () => true,
    groupKill: false,
    timing: { dshReadyMs: 30, termGraceMs: 10 },
  });
  await assert.rejects(handle.ready, (err) => {
    assert.ok(err instanceof main.LaunchError);
    assert.equal(err.title, 'DSH 启动超时');
    assert.match(err.message, /等待 DSH 就绪超时/);
    return true;
  });
  assert.deepEqual(await handle.exited, { code: null, signal: 'SIGTERM' });
  await cleanup(config, log);

  const missing = tempConfig({ LEDGER_DSH_NODE: path.join(os.tmpdir(), 'no-such-node-binary') });
  const missingLog = main.createLogger(missing.logFile);
  await missingLog.flush();
  await assert.rejects(
    main.launchDsh(missing, missingLog, { spawn: quietSpawn, isPortFree: async () => true }),
    /找不到Node 运行时/,
  );
  const missingBin = tempConfig({ LEDGER_DSH_BIN: path.join(os.tmpdir(), 'no-such-bin.js') });
  await assert.rejects(
    main.launchDsh(missingBin, missingLog, { spawn: quietSpawn, isPortFree: async () => true }),
    /找不到dsh 入口/,
  );
  await cleanup(missing, missingLog);
  await cleanup(missingBin);
});

// ─── 账房服务探测 ───────────────────────────────────────────────────────────

test('isPortFree：正在监听的端口为 false', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await main.isPortFree(port), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await main.isPortFree(port), true);
});

test('httpReachable / ensureServer：服务在跑就不拉起；拉起后轮询就绪', async () => {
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
  assert.equal(await main.httpReachable(`http://127.0.0.1:${port}/nope`, 500), true, '404 也说明服务在监听');
  assert.equal(await main.httpReachable(`http://127.0.0.1:1/api/health`, 500), false, '连接被拒 → false');

  const spawnCalls = [];
  const r1 = await main.ensureServer(config, log, {
    spawn: (...a) => {
      spawnCalls.push(a);
      return fakeChild(7);
    },
  });
  assert.deepEqual(r1, { ok: true, started: false });
  assert.equal(spawnCalls.length, 0, '服务已在跑，不应再拉起');

  // 服务不在了：先探一次失败 → 拉起 → 轮询期间服务变成就绪
  await new Promise((resolve) => server.close(resolve));
  let spawned = 0;
  let spawnedChild = null;
  let spawnHook = null;
  const r2 = await main.ensureServer(config, log, {
    spawn: (cmd, args, options) => {
      spawned += 1;
      assert.equal(cmd, config.serverBin);
      assert.deepEqual(args, []);
      assert.equal(options.cwd, config.serverDir);
      assert.equal(options.detached, process.platform !== 'win32');
      assert.equal(options.stdio, 'ignore');
      assert.equal(options.env.AI_LEDGER_DATA_DIR, config.dataDir);
      assert.equal(options.env.AI_LEDGER_STATIC_DIR, config.staticDir);
      assert.equal(options.env.AI_LEDGER_SHELL, 'standalone');
      assert.equal(options.env.AI_LEDGER_PORT, String(config.serverPort));
      setImmediate(() => server.listen(port, '127.0.0.1', () => {}));
      spawnedChild = fakeChild(8);
      return spawnedChild;
    },
    onSpawn: (child, stop) => { spawnHook = { child, stop }; },
    sleep: async () => new Promise((r) => setTimeout(r, 5)),
    timing: { serverWaitMs: 3000, serverRetryMs: 5, serverProbeMs: 500 },
  });
  assert.equal(spawned, 1);
  assert.equal(spawnHook.child, spawnedChild, 'spawn 后立即回调句柄，便于退出时清理');
  assert.equal(typeof spawnHook.stop, 'function');
  assert.equal(r2.ok, true);
  assert.equal(r2.started, true);
  assert.equal(r2.child, spawnedChild);
  assert.equal(typeof r2.stop, 'function');
  assert.equal(r1.child, undefined, '服务已在跑时不应返回托管句柄');
  await r2.stop();
  assert.deepEqual(spawnedChild.kills, ['SIGTERM']);

  // 一直起不来：等满上限（测试里缩短）后放弃
  await new Promise((resolve) => server.close(resolve));
  const r3 = await main.ensureServer(config, log, {
    spawn: () => fakeChild(9),
    httpReachable: async () => false,
    sleep: async () => new Promise((r) => setTimeout(r, 1)),
    timing: { serverWaitMs: 20, serverRetryMs: 5 },
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.started, true);
  assert.match(r3.error, /未就绪/);

  // 二进制不存在：ok=false、started=false
  const noBin = Object.assign({}, config, { serverBin: path.join(os.tmpdir(), 'no-such-ai-ledger') });
  const r4 = await main.ensureServer(noBin, log, { httpReachable: async () => false });
  assert.equal(r4.ok, false);
  assert.equal(r4.started, false);
  assert.match(r4.error, /找不到账房服务/);

  await log.flush();
  assert.match(fs.readFileSync(config.logFile, 'utf8'), /\[server\] 账房服务已就绪/);
  await cleanup(config, log);
});

// ─── 启动编排：默认 standalone vs LEDGER_WITH_DSH=1 ─────────────────────────

test('launchBackend：LEDGER_WITH_DSH=0（standalone）只 ensureServer，不调 launchDsh / handEntryToken，加载 ?shell=standalone', async () => {
  const config = tempConfig({ LEDGER_WITH_DSH: '0', LEDGER_SERVER_URL: 'http://127.0.0.1:9123' });
  assert.equal(config.withDsh, false);
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  let dshCalls = 0;
  let handCalls = 0;
  let serverHook = null;
  const serverResult = { ok: true, started: false };
  const result = await main.launchBackend(config, log, {
    ensureServer: async () => serverResult,
    onServer: (server) => { serverHook = server; },
    launchDsh: async () => { dshCalls += 1; throw new Error('standalone 不应拉起 DSH'); },
    handEntryToken: async () => { handCalls += 1; return { ok: true }; },
  });
  assert.equal(result.server, serverResult);
  assert.equal(serverHook, serverResult);
  assert.equal(result.dsh, null);
  assert.equal(result.entryUrl, null);
  assert.equal(result.hand, null);
  assert.equal(result.cancelled, false);
  assert.equal(dshCalls, 0, '默认模式绝不 spawn DSH');
  assert.equal(handCalls, 0, '默认模式不调 /api/dsh/connect');
  assert.equal(main.siteUrl(config), 'http://127.0.0.1:9123/?shell=standalone');
  await cleanup(config, log);
});

test('launchBackend：standalone 下内核未就绪也不启动 DSH（由 boot 显示错误页）', async () => {
  const config = tempConfig({ LEDGER_WITH_DSH: '0' });
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  let dshCalls = 0;
  const failed = { ok: false, started: false, error: '找不到账房服务可执行文件：/nope' };
  const result = await main.launchBackend(config, log, {
    ensureServer: async () => failed,
    launchDsh: async () => { dshCalls += 1; return { ready: Promise.resolve('x') }; },
    handEntryToken: async () => ({ ok: true }),
  });
  assert.equal(result.server, failed);
  assert.equal(result.dsh, null);
  assert.equal(dshCalls, 0);
  await cleanup(config, log);
});

test('launchBackend：LEDGER_WITH_DSH=1 保留旧 DSH 路径（launchDsh → ready → handEntryToken）', async () => {
  const config = tempConfig({ LEDGER_WITH_DSH: '1', LEDGER_SERVER_URL: 'http://127.0.0.1:9123' });
  assert.equal(config.withDsh, true);
  assert.equal(config.mode, 'dsh');
  const log = main.createLogger(config.logFile, { ringSize: 10 });
  const calls = [];
  const launched = {
    ready: Promise.resolve('http://127.0.0.1:41790/?token=t'),
    exited: Promise.resolve({ code: 0, signal: null }),
  };
  let dshHandle = null;
  const result = await main.launchBackend(config, log, {
    ensureServer: async () => ({ ok: true, started: false }),
    launchDsh: async () => { calls.push('dsh'); return launched; },
    onDsh: (handle) => { dshHandle = handle; },
    handEntryToken: async (serverUrl, entryUrl, _deps, cwd) => {
      calls.push('hand');
      return { ok: true, origin: 'http://127.0.0.1:41790', serverUrl, entryUrl, cwd };
    },
  });
  assert.deepEqual(calls, ['dsh', 'hand']);
  assert.equal(result.dsh, launched);
  assert.equal(dshHandle, launched);
  assert.equal(result.entryUrl, 'http://127.0.0.1:41790/?token=t');
  assert.equal(result.hand.ok, true);
  assert.equal(result.hand.serverUrl, 'http://127.0.0.1:9123');
  assert.equal(result.hand.cwd, config.cwd);
  assert.equal(main.siteUrl(config), 'http://127.0.0.1:9123/', '旧 DSH 模式沿用原地址');
  await cleanup(config, log);
});

test('exitTitle / childEnv / stripAnsi', () => {
  assert.equal(main.exitTitle(1, null), 'DSH 服务已退出（代码 1）');
  assert.equal(main.exitTitle(null, 'SIGKILL'), 'DSH 服务已终止（信号 SIGKILL）');
  assert.equal(main.exitTitle(null, null), 'DSH 服务已退出（代码 未知）');
  assert.equal(main.stripAnsi('\u001b[31mred\u001b[0m'), 'red');
  const userBin = path.join(os.homedir(), '.local', 'bin');
  assert.equal(main.childEnv({ node: '/a/b/node' }, { PATH: '/x' }).PATH, `/a/b${path.delimiter}${userBin}${path.delimiter}/x`);
  assert.equal(main.childEnv({ node: '/a/b/node' }, {}).PATH, `/a/b${path.delimiter}${userBin}`);
  // 已在 PATH 里时不重复加
  assert.equal(main.childEnv({ node: '/a/b/node' }, { PATH: `/x${path.delimiter}${userBin}` }).PATH, `/a/b${path.delimiter}/x${path.delimiter}${userBin}`);
});

test('handEntryToken / siteUrl：把 DSH 入口地址 POST 给账房服务 /api/dsh/connect；失败体 → ok=false 并带 message', async () => {
  const http = require('node:http');
  let seen = null;
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen = { method: req.method, url: req.url, body: JSON.parse(b) };
      res.setHeader('content-type', 'application/json');
      if (seen.body.url === 'x') { res.statusCode = 502; res.end(JSON.stringify({ ok: false, error: 'DSH 地址无效' })); return; }
      res.end(JSON.stringify({ ok: true, origin: 'http://127.0.0.1:41790', connected: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const r = await main.handEntryToken(base, 'http://127.0.0.1:41790/?token=t1');
    assert.deepEqual(r, { ok: true, origin: 'http://127.0.0.1:41790' });
    assert.deepEqual(seen, { method: 'POST', url: '/api/dsh/connect', body: { url: 'http://127.0.0.1:41790/?token=t1' } });
    const bad = await main.handEntryToken(base, 'x');
    assert.equal(bad.ok, false);
    assert.equal(bad.message, 'DSH 地址无效');
    const down = await main.handEntryToken('http://127.0.0.1:1', 'http://127.0.0.1:41790/?token=t');
    assert.equal(down.ok, false, '账房服务不在也必须 resolve 而不是 reject');
    assert.equal(main.siteUrl(main.resolveConfig({ LEDGER_WITH_DSH: '0' })), 'http://127.0.0.1:8790/?shell=standalone');
    assert.equal(main.siteUrl(main.resolveConfig({ LEDGER_WITH_DSH: '1' })), 'http://127.0.0.1:8790/');
  } finally {
    srv.close();
  }
});

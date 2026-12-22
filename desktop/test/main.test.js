'use strict';

/**
 * 不依赖 Electron 的冒烟测试：node --test test/
 *   - parseEntryUrl：从混杂日志里取第一条入口地址
 *   - 用假的 child_process.spawn 模拟 DSH 启动：分块输出 → 解析出地址 → 日志落盘 → stop() 发信号
 *   - resolveConfig / buildDshArgs / ensureServer / isPortFree
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const { EventEmitter } = require('events');

const main = require('../main.js');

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
  return main.resolveConfig(Object.assign({
    LEDGER_LOG_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ledger-app-test-')), 'log.txt'),
    LEDGER_DSH_NODE: process.execPath, // Node 真实存在即可，测试里不会真的执行
    LEDGER_DSH_BIN: __filename,
    LEDGER_SERVER_BIN: __filename, // 同上：ensureServer 只检查文件存在
    LEDGER_SERVER_DIR: os.tmpdir(),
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

test('resolveConfig：默认值与环境变量覆盖', () => {
  const cfg = main.resolveConfig({});
  assert.equal(cfg.port, 41790);
  assert.equal(cfg.profile, 'ledger');
  assert.equal(cfg.serverUrl, 'http://127.0.0.1:8790');
  assert.ok(cfg.node.endsWith('/bin/node'));

  const ovr = main.resolveConfig({
    LEDGER_PORT: '0',
    LEDGER_PROFILE: 'p2',
    LEDGER_SERVER_URL: 'http://127.0.0.1:9000/',
    LEDGER_DSH_NODE: '/tmp/n/node',
    LEDGER_DSH_BIN: '/tmp/bin.js',
  });
  assert.equal(ovr.port, 0);
  assert.equal(ovr.profile, 'p2');
  assert.equal(ovr.serverUrl, 'http://127.0.0.1:9000');
  assert.equal(ovr.node, '/tmp/n/node');
  assert.equal(ovr.bin, '/tmp/bin.js');

  assert.equal(main.resolveConfig({ LEDGER_PORT: 'abc' }).port, 41790, '非法端口回落到默认值');
});

test('detectProjectRoot：源码/worktree 使用当前仓库根，.asar 回退主仓库', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  assert.equal(main.DEFAULTS.serverDir, repoRoot);
  assert.equal(main.DEFAULTS.serverBin, path.join(repoRoot, 'target/release/ai-ledger'));
  assert.equal(
    main.detectProjectRoot('/Applications/AI 账房.app/Contents/Resources/app.asar'),
    '/Users/zxnap/研翎科技有限公司/ai-ledger',
  );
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
  const r2 = await main.ensureServer(config, log, {
    spawn: (cmd, args, options) => {
      spawned += 1;
      assert.equal(cmd, config.serverBin);
      assert.deepEqual(args, []);
      assert.deepEqual(options, { cwd: config.serverDir, detached: process.platform !== 'win32', stdio: 'ignore' });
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
    assert.equal(main.siteUrl(main.resolveConfig({})), 'http://127.0.0.1:8790/');
  } finally {
    srv.close();
  }
});

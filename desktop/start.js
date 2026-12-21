#!/usr/bin/env node
'use strict';

/**
 * npm start 的真正入口。
 *
 * 从 DSH 等宿主里开出来的终端带着 ELECTRON_RUN_AS_NODE=1，会让 Electron 以 Node 模式启动，
 * main.js 里 require('electron') 拿到的是字符串而不是 API，于是打印「需要在 Electron 里运行」直接退出。
 * 这里把它从环境里去掉再启动 Electron；普通终端 / Finder 下行为不变。
 */

const { spawnSync } = require('child_process');
const path = require('path');

const electron = require('electron'); // 普通 Node 下返回可执行文件路径
if (typeof electron !== 'string') {
  // 已经在 Electron 里（例如被 electron . 直接加载）：不重复拉起
  console.error('[ai-ledger-app] start.js 应由 node 运行：npm start');
  process.exit(1);
}

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(electron, [path.join(__dirname)], { stdio: 'inherit', env, cwd: __dirname });
if (result.error) {
  console.error('[ai-ledger-app] 启动 Electron 失败：' + result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);

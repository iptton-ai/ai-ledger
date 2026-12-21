'use strict';

/**
 * AI 账房 · preload（contextIsolation 开启，渲染进程拿不到 Node）
 * 暴露：重新启动 DSH（IPC 'restart'）、App 版本号，以及内容区空白处拖动窗口
 * （'window-drag-start' / 'window-drag-end'，JS 拖动替代 -webkit-app-region，
 *  避免 CSS drag 区拦截滚轮导致滚动容器滚不动）。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aiLedgerApp', {
  restart: () => ipcRenderer.invoke('restart'),
  version: process.env.APP_VERSION || 'dev',
  platform: process.platform,
  beginWindowDrag: () => ipcRenderer.send('window-drag-start'),
  endWindowDrag: () => ipcRenderer.send('window-drag-end'),
});

# AI 账房 · 桌面 App（薄壳）

一个 Electron 薄壳，只做三件事：

1. 拉起 **DSH**（DeepSeek Harness 命令行）的 Web 服务，profile 名 `ledger`；账房服务（Rust，`http://127.0.0.1:8790`）没在跑时先把它拉起来；
2. 把 DSH 打印的入口地址（含启动令牌）交给账房服务：`POST /api/dsh/connect`——账房服务据此换 API Cookie，作为网站 ⇄ DSH 的**同源网关**；
3. 用一个 `BrowserWindow` **直接加载账房网站**。

窗口里只有网站这一份文档：对话页由网站自己实现 DSH 的服务契约（`static/dsh.js`），不 iframe 嵌网站、不加载 DSH 的前端。壳本身没有任何业务 UI。契约见 [`docs/11-账房App-桥接协议.md`](../docs/11-账房App-桥接协议.md)。

## 文件

| 文件 | 作用 |
|---|---|
| `start.js` / `AI账房.command` | `npm start` 入口：去掉 `ELECTRON_RUN_AS_NODE` 再拉起 Electron；Finder 双击启动器 |
| `main.js` | Electron 主进程：探测/拉起账房服务 → 拉起 DSH → 解析入口地址 → `handEntryToken` 交给账房服务 → 建窗口加载网站；日志转发；DSH 退出显示错误页；退出时结束子进程 |
| `preload.js` | 通过 `contextBridge` 暴露 `window.aiLedgerApp = { restart(), version }` |
| `error.html` | 错误页：「DSH 服务已退出（代码 N）」+「重新启动」按钮 + 最近日志 |
| `icon.png` | 占位图标（1024×1024，`tools/make-icon.js` 生成的铜钱图），**发布前请替换** |
| `ledger-app.command` | 没装 Electron 时的替代：双击运行，用 Chrome 的 `--app` 窗口打开同一个地址 |
| `tools/make-icon.js` | 占位图标生成器（纯 Node，无图像库） |
| `test/main.test.js` | 不依赖 Electron 的冒烟测试（`npm test`） |
| `package.json` | `npm start` / `npm run dist`，electron-builder 配置 |

## 启动时序

```
app.whenReady()
  └─ ① 账房服务   GET http://127.0.0.1:8790/api/health（2s 超时）
                   ├─ 通 → 跳过
                   └─ 不通 → spawn target/release/ai-ledger（cwd = ai-ledger，detached，stdio ignore）
                             每 500ms 重试，最多 15s；仍不通只弹警告，不阻塞（界面里有「启动服务」按钮兜底）
  └─ ② DSH        spawn node24 dsh/bin.js --profile ledger --no-open --port 41790
                  （PATH 最前面加 node24 所在目录；cwd = ai-ledger；detached 使其成为进程组组长）
                  端口被占 → 自动改 --port 0 由系统分配
  └─ ③ 解析       持续读 stdout + stderr，逐行转发到日志；只看「已换行结束」的行，匹配
                  `label: http(s)://127.0.0.1|localhost/…`，取第一条；60s 没拿到 → 超时错误页
                  DSH 在拿到地址之前退出 → 错误页「DSH 服务已退出（代码 N）」+ 日志尾巴
  └─ ④ 交接       POST http://127.0.0.1:8790/api/dsh/connect { url: 入口地址, cwd: DSH 工作目录 }
                  失败不阻塞开窗（网站设置页可手填入口地址重连）
  └─ ⑤ 加载       建 BrowserWindow 1440×900（macOS hiddenInset + trafficLightPosition 12,12），
                  preload + contextIsolation，loadURL(http://127.0.0.1:8790/)
                  网站检测到 window.aiLedgerApp 时顶栏给红绿灯让位
```

运行中 DSH 退出 → 同一个窗口加载 `error.html`，点「重新启动」走 IPC `restart`：SIGTERM 旧进程（3s 后 SIGKILL）→ 从 ① 重新开始。
关闭窗口 / 退出 App → `before-quit` 先结束 DSH（SIGTERM → 3s → SIGKILL，整进程组），再退出。账房服务是 detached 的，**不会被关掉**。

> ⚠️ `dsh` 的参数不能写成 `web --profile ledger`：`dsh` 会把第一个非旗标位置参数 `web` 展开成 `--profile web`，`--profile` 出现第二次直接报错 `select a profile only once`。`ledger` profile 本身是从 web 模板派生的，只需要 `--profile ledger`。

## 快速开始

前置条件：

- `ledger` profile 已存在（由仓库里的流程创建：`dsh --profile ledger --from-default-profile web`，再加 `dsh-ai-ledger` bundle）。App 不会代建 profile。
- 账房服务已编译：`ai-ledger/target/release/ai-ledger`（`cargo build --release`）。服务没在跑的话 App 会自己拉起它。
- DSH 命令行已安装在 `<工作区>/.dsh-tools`（`@deepseek-ai/dsh`），并且有官方 Node ≥ 24.22.3（默认 `~/.nvm/versions/node/v24.22.1/bin/node`）。**不要用 DSH Desktop 自带的 Node**（`~/.dsh/dsh-runtimes/...`）：它开启了 macOS 库校验，会拒绝加载 npm 下的原生插件（实测 `No usable native binding found`）。
- 启动 DSH 时会导出 `DSH_PROFILE=ledger`：`dsh-ai-ledger` bundle 用这个环境变量开关自己（`--profile` 不会自动导出它）。

```bash
cd ai-ledger/desktop

# 国内网络先设镜像，electron 的 postinstall 要下载二进制
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm install

npm start          # = node start.js → electron .（会自动去掉 ELECTRON_RUN_AS_NODE，从 DSH 等宿主里开的终端也能起）
npm test           # 不启动 Electron 的冒烟测试
```

### 不开终端：双击 `AI账房.command`

Finder 里双击 `desktop/AI账房.command`（等价于 `npm start`，会保留一个显示日志的 Terminal 窗口）。

## 打 dmg

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/   # electron-builder 打包时也要下载 Electron
npm run dist       # = electron-builder --mac → dist/ai-ledger-<version>.dmg
```

产物：`AI 账房.app`（appId `store.yltech.ai-ledger`，分类 Finance）。**未签名**：首次打开需要右键 → 打开，或 `xattr -dr com.apple.quarantine "/Applications/AI 账房.app"`。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LEDGER_DSH_NODE` | `~/.nvm/versions/node/v24.22.1/bin/node` | 运行 dsh 的官方 Node（≥ 24.22.3；不要用 DSH 自带的 Node） |
| `LEDGER_DSH_BIN` | `<工作区>/.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js` | dsh 入口脚本 |
| `LEDGER_PROFILE` | `ledger` | DSH profile |
| `LEDGER_PORT` | `41790` | DSH 端口；被占用时自动改 `--port 0`（系统分配） |
| `LEDGER_DSH_CWD` | `<工作区>/ai-ledger` | DSH 的工作目录（也是其会话的默认 cwd） |
| `LEDGER_SERVER_URL` | `http://127.0.0.1:8790` | 账房服务地址（探测 `GET /api/health`） |
| `LEDGER_SERVER_BIN` | `<工作区>/ai-ledger/target/release/ai-ledger` | 服务未运行时拉起的可执行文件 |
| `LEDGER_SERVER_DIR` | `<工作区>/ai-ledger` | 拉起服务时的 cwd（`data/`、`static/` 相对它） |
| `LEDGER_LOG_FILE` | `~/Library/Logs/ai-ledger-app/log.txt` | App 日志；超过 5MB 轮转为 `log.1.txt` |
| `LEDGER_DSH_LOG` | `/tmp/ai-ledger-dsh.log` | 仅 `.command`：DSH 的 stdout/stderr |
| `LEDGER_DSH_PIDFILE` | `/tmp/ai-ledger-dsh.pid` | 仅 `.command` |
| `LEDGER_STARTUP_TIMEOUT` | `60` | 仅 `.command`：等 DSH 就绪的秒数 |

`<工作区>` 指 `/Users/zxnap/研翎科技有限公司`。从 Finder / Dock 启动时继承的是 launchd 环境，shell profile（`.zshrc` 等）里 export 的变量不会生效，需要覆盖时请用 `launchctl setenv` 或改 `main.js` 里的 `DEFAULTS`。

## 日志

- App 日志：`~/Library/Logs/ai-ledger-app/log.txt`。每行带本地时间戳和标签：`[app]` 壳自身的动作，`[server]` 账房服务探测/拉起，`[dsh]` DSH 的启动/退出，`[dsh:out]` / `[dsh:err]` 是 DSH 子进程 stdout / stderr 的原样转发（入口地址那行就在这里，含令牌，注意不要外传日志）。
- `tail -f ~/Library/Logs/ai-ledger-app/log.txt` 看启动过程；`Console.app` 里搜 "ai-ledger-app" 也能看到 Electron 自身的输出。

## 不装 Electron：`ledger-app.command`

```bash
cd ai-ledger/desktop
chmod +x ledger-app.command     # 仓库里已带执行位；重新拷贝后可能要再执行一次
open ledger-app.command         # 或在 Finder 里双击
```

脚本做的事和 Electron 壳一致：探测/拉起账房服务 → 结束上一次留下的 DSH（按 `/tmp/ai-ledger-dsh.pid`）→ 后台拉起 DSH（日志 `/tmp/ai-ledger-dsh.log`）→ 等入口地址出现（最多 60s）→ `POST 8790/api/dsh/connect` 交接入令牌 → `open -na "Google Chrome" --args --app=http://127.0.0.1:8790/ --window-size=1440,900`（打开的是网站，不是 DSH）；没有 Chrome 就 `open`。

DSH 进程留在后台，关掉 Chrome 窗口不会结束它：`kill "$(cat /tmp/ai-ledger-dsh.pid)"`。再次双击脚本会先结束旧的再拉新的。

## 已知限制

- **未签名、无公证、无自动更新**。`electron-builder` 的签名 / 升级配置都没做。
- **DSH 升级后要先升级 `.dsh-tools` 里的 npm 包**（`cd <工作区>/.dsh-tools && npm install @deepseek-ai/dsh@<版本>`），否则壳拉起的还是旧版 DSH；Node 运行时路径（`LEDGER_DSH_NODE`）也可能随 DSH Desktop 的 runtime 目录变化。
- **依赖绝对路径**：`DEFAULTS` 写死了 `<工作区>` 与 `~/.dsh/...`，换机器要用环境变量覆盖。
- **端口冲突**：41790 被占用时自动改随机端口，App 能起来，但同一 profile 的两个 DSH 实例并存的行为没有验证过（`.command` 会先杀旧的，Electron 壳不会）。
- **令牌**：入口地址里的 `token` 是 DSH 每次启动新生成的启动令牌，加载后换成 30 天有效的 cookie；它只在启动时打印一次，App 退出再进会拿到新的。`.command` 模式下 `/tmp/ai-ledger-dsh.log` 里会留下这个地址。
- **窗口遮挡**：`hiddenInset` 让内容延伸到红绿灯下方，网站给顶栏左侧留了 86px（`html.electron` 类，由 preload 暴露的 `window.aiLedgerApp` 触发）。
- **一个窗口一条对话流**：DSH 规定一个 API Peer 只能挂一条 mux；后开的窗口会接管，先开的窗口对话页提示未连接，点「重新连接事件流」即可换回。
- **`--app` 模式差异**：Chrome 的 app 窗口没有标签栏 / 地址栏，但 iframe、跨域、cookie 行为与 Electron 一致；Chrome 已在运行时 `open -na` 只是把参数交给已有实例，窗口仍按 app 模式打开。
- **窗口内不新开窗口**：`window.open` 一律被拒；非 DSH 同源的 http(s) 链接交给系统浏览器（包括账房网站 8790 自己的链接）。
- **账房服务的环境**：从 Finder 启动时服务继承不到 shell 里的 `AI_LEDGER_LLM_API_KEY` 等变量，会以 offline 模式运行；嵌入模式下对话走 DSH，不依赖服务端的 LLM 配置。
- **只适配了 macOS**（日志路径、`.command`、红绿灯）；Windows / Linux 未处理。

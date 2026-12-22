# AI 账房 · 桌面 App

Electron 桌面壳，**默认 standalone（独立）模式**：不依赖 DeepSeek Harness（DSH），自带 Rust 账房内核与 SPA。

- **standalone（默认）**：探测账房内核（Rust，`http://127.0.0.1:8790`）——已在运行就复用，没运行就拉起（只结束自己拉起的子进程）——然后用一个 `BrowserWindow` 加载 `http://127.0.0.1:<port>/?shell=standalone`。「问 AI」走内核自带的 `/api/chat` + `/api/settings/ai`。
- **旧 DSH 模式（可选，`LEDGER_WITH_DSH=1`）**：保留原有桥接路径——拉起 DSH（profile `ledger`）→ 把入口地址交给内核 `POST /api/dsh/connect` → 加载账房网站。契约见 [`docs/11-账房App-桥接协议.md`](../docs/11-账房App-桥接协议.md)。

窗口里只有账房网站这一份文档；壳本身没有任何业务 UI。

## 文件

| 文件 | 作用 |
|---|---|
| `start.js` / `AI账房.command` | `npm start` 入口：去掉 `ELECTRON_RUN_AS_NODE` 再拉起 Electron；Finder 双击启动器 |
| `main.js` | Electron 主进程：standalone 下探测/拉起内核并加载 `/?shell=standalone`；`LEDGER_WITH_DSH=1` 时额外拉起 DSH、交接入口地址、监听退出；日志转发；退出时只清理自己拉起的子进程 |
| `preload.js` | 通过 `contextBridge` 暴露 `window.aiLedgerApp = { restart(), version }` |
| `error.html` | 错误页：「账房服务已退出 / DSH 服务已退出」+「重新启动」按钮 + 最近日志 |
| `icon.png` | 占位图标（1024×1024，`tools/make-icon.js` 生成的铜钱图），**发布前请替换** |
| `tools/make-icon.js` | 占位图标生成器（纯 Node，无图像库） |
| `test/main.test.js` | 不依赖 Electron 的单测（`npm test`） |
| `package.json` | `npm start` / `npm run dist`，electron-builder 配置（`extraResources` 带内核二进制、`static/`、种子 JSON） |

## 启动时序（standalone，默认）

```
app.whenReady()
  ├─ ① 账房内核   GET http://127.0.0.1:8790/api/health（2s 超时）
  │                ├─ 通 → 复用已在运行的实例（不 spawn、不持有句柄、退出也不杀）
  │                └─ 不通 → spawn 内核（detached 进程组，stdio ignore）
  │                           env：AI_LEDGER_DATA_DIR / AI_LEDGER_STATIC_DIR
  │                                AI_LEDGER_SHELL=standalone / AI_LEDGER_PORT=<端口>
  │                           每 500ms 重试，最多 15s；仍不通 → 错误页（可点「重新启动」）
  └─ ② 加载       BrowserWindow 1440×900（macOS hiddenInset + trafficLightPosition 12,12），
                  preload + contextIsolation，loadURL(http://127.0.0.1:<port>/?shell=standalone)
                  网站检测到 window.aiLedgerApp 时顶栏给红绿灯让位
```

关闭窗口 / 退出 App → `before-quit` 先结束**自己拉起的**内核子进程（SIGTERM → 3s → SIGKILL，整进程组），再退出。
运行中自己拉起的内核意外退出 → 同一窗口加载 `error.html`；点「重新启动」走 IPC `restart`：先停旧子进程再重新探测/拉起。
复用的外部实例（探测时已经在跑）不归 App 管，退出时不会结束它。

### 旧 DSH 模式（`LEDGER_WITH_DSH=1`）

```
app.whenReady()
  └─ ① 账房内核  同上（探测/拉起/复用）
  └─ ② DSH       spawn node24 dsh/bin.js --profile ledger --no-open --port 41790
                 （PATH 最前面加 node24 所在目录；cwd = ai-ledger；detached 使其成为进程组组长）
                 端口被占 → 自动改 --port 0 由系统分配
  └─ ③ 解析      持续读 stdout + stderr，逐行转发到日志；只看「已换行结束」的行，匹配
                 `label: http(s)://127.0.0.1|localhost/…`，取第一条；60s 没拿到 → 超时错误页
  └─ ④ 交接      POST http://127.0.0.1:8790/api/dsh/connect { url: 入口地址, cwd: DSH 工作目录 }
  └─ ⑤ 加载      建窗口并 loadURL(http://127.0.0.1:<port>/)
```

> ⚠️ `dsh` 的参数不能写成 `web --profile ledger`：`dsh` 会把第一个非旗标位置参数 `web` 展开成 `--profile web`，`--profile` 出现第二次直接报错 `select a profile only once`。`ledger` profile 本身是从 web 模板派生的，只需要 `--profile ledger`。

## 解析优先级（二进制 / 静态 / 数据）

| 项 | 优先级（从高到低） | 传给内核的环境变量 |
|---|---|---|
| 内核二进制 | `LEDGER_SERVER_BIN` → 打包 `Contents/Resources/bin/ai-ledger` → `<repo>/target/release/ai-ledger` → `<repo>/target/debug/ai-ledger` | —（直接 spawn） |
| 静态前端 | `LEDGER_STATIC_DIR` → 打包 `Contents/Resources/static`（存在时）→ `<repo>/static` | `AI_LEDGER_STATIC_DIR` |
| 数据目录 | `LEDGER_DATA_DIR`（或 `AI_LEDGER_DATA_DIR`）→ 开发 `<repo>/data` → 打包 `app.getPath('userData')/data` | `AI_LEDGER_DATA_DIR` |
| 种子目录 | 打包 `Resources/data-seed`（存在时）→ `<repo>/data`；数据目录缺种子文件时复制，已有文件不覆盖 | — |
| 端口 | `LEDGER_SERVER_URL` 里的端口（默认 `8790`） | `AI_LEDGER_PORT` |
| 壳模式 | 桌面拉起的进程固定 `AI_LEDGER_SHELL=standalone`（不继承外层 shell 的 `AI_LEDGER_SHELL`） | `AI_LEDGER_SHELL=standalone` |

内核的 `AI_LEDGER_HOME` 不参与（数据/静态目录都传了绝对路径）。打包版的实际数据目录可在 App 日志的 `配置：{...}` 行看到（`dataDir` 字段）。

## 快速开始

前置条件：账房内核已编译——`cargo build --release`（仓库根，产物 `target/release/ai-ledger`；没编 release 时会回退 `target/debug/ai-ledger`）。**standalone 模式不需要 DSH、不需要 ledger profile。**

```bash
cd ai-ledger/desktop

# 国内网络先设镜像（首次安装要下载 Electron 二进制）
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm install

npm start          # = node start.js → electron .（自动去掉 ELECTRON_RUN_AS_NODE，从 DSH 等宿主里开的终端也能起）
npm test           # 不启动 Electron 的单测（node --test test/*.test.js）

# 旧 DSH 模式（可选）：还需要 ledger profile、.dsh-tools 里的 @deepseek-ai/dsh、官方 Node ≥ 24.22.3
LEDGER_WITH_DSH=1 npm start
```

### 不开终端：双击 `AI账房.command`

Finder 里双击 `desktop/AI账房.command`（等价于 `npm start`，会保留一个显示日志的 Terminal 窗口）。

### 隔离冒烟（不碰真实账套）

```bash
# 仓库根执行：复制 data/ 到 var/qa-desktop/data，随机空闲端口，启动内核 + 页面/health 检查
node scripts/e2e_desktop_standalone.mjs

# 再拉起真实 Electron（隔离 user-data-dir、独立端口与数据副本，检查页面加载、截图与退出后子进程清理）
node scripts/e2e_desktop_standalone.mjs --electron

# 再验证打包后的 .app（需先 electron-builder --dir）：Resources/bin、Resources/static、userData/data 与退出清理
node scripts/e2e_desktop_standalone.mjs --packaged
```

脚本只操作 `var/qa-desktop/`，不会碰 `data/ai-ledger.db`，也不会重启 8790 上正在跑的服务。

## 打包

```bash
# 1) 先编译内核（仓库根）
CARGO_HOME="$PWD/.cargo-home" cargo build --release

# 2) 打包（desktop 目录；国内网络同样可设 ELECTRON_MIRROR）
cd desktop
npx electron-builder --dir     # 只出未压缩 .app：dist/mac-arm64/AI 账房.app（或 dist/mac/…）
# 未签名内部验证（推荐）：本机钥匙串有 Apple Development 证书时 builder 会自动签名并卡在 --timestamp，
# 加 CSC_IDENTITY_AUTO_DISCOVERY=false 跳过签名
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --dir
npm run dist                   # = electron-builder --mac → dist/ai-ledger-<version>.dmg
```

`package.json` 的 `build.extraResources` 会把：

- `../target/release/ai-ledger` → `AI 账房.app/Contents/Resources/bin/ai-ledger`
- `../static` → `AI 账房.app/Contents/Resources/static`
- `../data` 里的种子 JSON（`seed_*.json`、`accounts_66.json`、`policies.json`、`subaccounts.json`）→ `Contents/Resources/data-seed/`

打进安装包。打包后的 App 用 `Contents/Resources/bin/ai-ledger` 与 `Contents/Resources/static`，数据写在 `app.getPath('userData')/data`（macOS 通常是 `~/Library/Application Support/<应用名>/data`），不读写开发仓库的 `data/`。**首次启动**时若数据目录还没有种子文件，壳会把 `Resources/data-seed/` 里的 7 个种子 JSON 复制过去（只补缺失、不覆盖已有文件、不复制任何 DB），内核据此初始化空账套。

产物：`AI 账房.app`（appId `store.yltech.ai-ledger`，分类 Finance）。**未签名、未公证**：首次打开需要右键 → 打开，或 `xattr -dr com.apple.quarantine "/Applications/AI 账房.app"`。

**签名 / 公证 / 自动更新留待发版**：需要 Apple Developer ID Application 证书、`codesign --deep --options runtime`（hardened runtime + entitlements）、`xcrun notarytool submit` + `xcrun stapler staple`、`package.json` 的 `mac.hardenedRuntime/entitlements/notarize` 配置以及发布账号；这些不在本期范围，当前构建仅供本机/内部分发验证。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LEDGER_WITH_DSH` | 未设置（standalone） | `1` 时回旧 DSH 模式（拉起 DSH + `/api/dsh/connect`） |
| `LEDGER_SERVER_URL` | `http://127.0.0.1:8790` | 内核地址（探测 `GET /api/health`）；端口会作为 `AI_LEDGER_PORT` 传给拉起的内核 |
| `LEDGER_SERVER_BIN` | 见上方优先级（开发为 `<repo>/target/release/ai-ledger`） | 服务未运行时拉起的可执行文件 |
| `LEDGER_SERVER_DIR` | 开发 `<repo>`；打包 `Resources` | 拉起内核时的 cwd |
| `LEDGER_DATA_DIR` | 开发 `<repo>/data`；打包 `<userData>/data` | 内核数据目录（也识别 `AI_LEDGER_DATA_DIR`） |
| `LEDGER_STATIC_DIR` | 打包 `Resources/static`（存在时）→ `<repo>/static` | 内核静态前端目录 |
| `LEDGER_LOG_FILE` | `~/Library/Logs/ai-ledger-app/log.txt` | App 日志；超过 5MB 轮转为 `log.1.txt` |
| `LEDGER_DSH_NODE` | `~/.nvm/versions/node/v24.22.1/bin/node` | 仅旧 DSH 模式：运行 dsh 的官方 Node（≥ 24.22.3；不要用 DSH 自带的 Node） |
| `LEDGER_DSH_BIN` | `<工作区>/.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js` | 仅旧 DSH 模式：dsh 入口脚本 |
| `LEDGER_PROFILE` | `ledger` | 仅旧 DSH 模式：DSH profile |
| `LEDGER_PORT` | `41790` | 仅旧 DSH 模式：DSH 端口；被占用时自动改 `--port 0`（系统分配） |
| `LEDGER_DSH_CWD` | `<工作区>/ai-ledger` | 仅旧 DSH 模式：DSH 工作目录 |

`<工作区>` 指 `/Users/zxnap/研翎科技有限公司`。从 Finder / Dock 启动时继承的是 launchd 环境，shell profile（`.zshrc` 等）里 export 的变量不会生效，需要覆盖时请用 `launchctl setenv` 或改 `main.js` 里的 `DEFAULTS`。

## 日志

- App 日志：`~/Library/Logs/ai-ledger-app/log.txt`。每行带本地时间戳和标签：`[app]` 壳自身的动作（含 `壳模式：standalone…` 与完整配置），`[server]` 账房服务探测/拉起/就绪/退出，旧 DSH 模式下还有 `[dsh]` / `[dsh:out]` / `[dsh:err]`（入口地址含令牌，注意不要外传日志）。
- `tail -f ~/Library/Logs/ai-ledger-app/log.txt` 看启动过程；`Console.app` 里搜 "ai-ledger-app" 也能看到 Electron 自身的输出。

## 已知限制

- **未签名、无公证、无自动更新**。electron-builder 的签名 / 公证 / 升级配置都没做，见上方「打包」。
- **只适配了 macOS**（日志路径、`AI账房.command`、红绿灯）；Windows / Linux 未处理（二进制解析已按平台拼 `.exe`，未实测）。
- **打包版数据目录**：在 `app.getPath('userData')/data`，首次启动是空库（种子/账套按内核初始化逻辑处理）；从旧版迁移请设 `LEDGER_DATA_DIR` 或手动拷贝数据目录。开发版继续用仓库 `data/`（不搬真实账套）。
- **只复用不接管**：探测到端口上已有内核（不论是谁拉起的）就直接复用，退出时不会结束它；只有自己 spawn 的进程才在退出/重启时清理（SIGTERM → 3s → SIGKILL 整进程组）。
- **端口冲突**：`LEDGER_SERVER_URL` 指向的端口被别的程序占用时，health 探测可能命中非账房服务；需要换端口时改 `LEDGER_SERVER_URL`（例如 `http://127.0.0.1:8792`）。
- **旧 DSH 模式**：`dsh-ai-ledger` bundle 曾用 `DSH_PROFILE=ledger` 开关自己（`childEnv` 会导出）；DSH 升级后要先升级 `.dsh-tools` 里的 npm 包；Node 运行时路径（`LEDGER_DSH_NODE`）也可能变化。默认 standalone 模式完全不涉及这些。
- **单实例锁**：`app.requestSingleInstanceLock()` 按 `userData` 区分；并行冒烟用 `--user-data-dir=<隔离目录>`，不会与日常打开的 App 冲突。
- **窗口遮挡**：`hiddenInset` 让内容延伸到红绿灯下方，网站给顶栏左侧留了 86px（`html.electron` 类，由 preload 暴露的 `window.aiLedgerApp` 触发）。
- **窗口内不新开窗口**：`window.open` 一律被拒；非同源 http(s) 链接交给系统浏览器，同源 `/api/*` 也交给系统浏览器。
- **从 Finder 启动时的模型配置**：内核继承不到 shell 里的 `AI_LEDGER_LLM_API_KEY` 等变量，会以 offline 模式运行；可在界面设置页填模型 Key（走内核 `/api/settings/ai`）。

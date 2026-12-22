# 账房 App · DSH 服务契约接入

> 日期：2026-12-20（取代 2026-12-19 的 iframe 桥接方案）· 对应 [10 §10](10-一套系统两层架构-修订方案-2026-12-19.md)
> 实施中的唯一契约，改动先改这里。DSH 线协议的逐字段出处见 [docs/research/](research/)。

## 0. 一句话

**窗口里只有账房网站这一份文档。** Electron 直接加载 `127.0.0.1:8790`；网站的对话页由 `static/dsh.js` 自己实现 DSH 的服务契约（会话、转录、流式、审批、提问），经账房服务的**同源网关** `/api/dsh/*`（`src/dsh.rs`）直达 DSH Host。DSH 的前端一行都不加载，不再 iframe、不再 postMessage、不再贴原生面板——卡顿的根源（两份文档 + 跨源矩形同步 + 一整套隐藏的 DSH UI 常驻）整个消失。

| 组件 | 位置 | 说明 |
|---|---|---|
| `dsh` 命令行 | `<工作区>/.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js`（`@deepseek-ai/dsh@0.3.0-rc.4`） | 必须用官方 Node 24：`~/.nvm/versions/node/v24.22.1/bin/node`（DSH 自带的 Node 有库校验，拒绝 npm 原生插件） |
| `ledger` profile | `~/.dsh/profiles/ledger/` | `dsh-base` + `dsh-web-app` + `dsh-ai-ledger`；只当服务跑，没有人打开它的页面 |
| DSH bundle `dsh-ai-ledger` | `ai-ledger/dsh-bundle/` | **只有 Host 半边**：`ai_ledger_*` 工具 + `/ai-ledger/*` 路由。没有 Client 插件 |
| 同源网关 | `ai-ledger/src/dsh.rs` | `/api/dsh/connect|status|rpc|mux`：换 API Cookie、转发一元 RPC、透传 mux WebSocket |
| 网站客户端 | `ai-ledger/static/dsh.js` | `Dsh`（RPC / mux / 会话存储 / 事件与投影 / 应答）+ `DshTranscript`（转录模型）+ `DshChat`（对话页） |
| 独立 App | `ai-ledger/desktop/` | 薄壳 Electron：拉起账房服务与 DSH → 把入口令牌交给账房服务 → 加载网站 |

**启动约定**：启动 ledger profile 时导出 `DSH_PROFILE=ledger`（bundle 用它开关自己）。Electron 壳已内置。

## 1. 启动时序

```
Electron app.whenReady()
  ① 账房服务  GET 8790/api/health 不通 → spawn target/release/ai-ledger（cwd = ai-ledger）
  ② DSH       spawn node24 dsh/bin.js --profile ledger --no-open --port 41790 → 读出 dsh web: http://127.0.0.1:41790/?token=…
  ③ 交接      POST 8790/api/dsh/connect { url: 入口地址, cwd: DSH 工作目录 }
                 → 网关 GET 41790/connect?token=…&interactions=answer → 记下 Set-Cookie（dsh-auth-*）
  ④ 加载      BrowserWindow.loadURL('http://127.0.0.1:8790/')   ← 只有这一份文档
  ⑤ 网站      boot → Dsh.init()：GET /api/dsh/status connected → 开 WebSocket /api/dsh/mux → $events / session/control 流
```

- 启动令牌是进程级、可重复使用的；DSH 退出后重启会换新令牌，App 点「重新启动」会重新交接。
- 没有 Electron 时：可在设置 → 「DSH 操作员」手动粘贴入口地址（等价于 `POST /api/dsh/connect`），也可以给账房服务设 `AI_LEDGER_DSH_URL`。

## 2. 同源网关（`src/dsh.rs`）

为什么要网关：DSH 的请求信任栅栏要求 `Origin` 与 `Host` 同 authority、拒绝 `sec-fetch-site: cross-site`，网站（8790）不能直接调 DSH（41790）。网关在账房服务进程里转发：

| 路由 | 做什么 |
|---|---|
| `POST /api/dsh/connect {url?, cwd?}` | 记录入口地址（只接受回环主机）；`GET {origin}/connect?token=…&interactions=answer`（不带 Origin，Host = DSH authority）→ 记 Cookie。返回 `{ok, origin, connected}` |
| `GET /api/dsh/status` | `{configured, connected, origin, cwd, mux_open}`。网站据此决定对话页走 DSH 还是自带会计 |
| `POST /api/dsh/rpc {method, args}` | 封装信封 `{type:'client-request', rpcId, method, payload:{args}}` → `POST {origin}/api/<method>`，原样回 `{type:'server-response', rpcId, result}`；Cookie 失效（401/403）且没有 mux 在线时换 Cookie 重试一次 |
| `GET /api/dsh/mux` | WebSocket 透传到 `ws://{authority}/api/remote.mux`，帧不改写。每次建连都重新 `/connect`（DSH 规定一个 API Peer 只挂一条 mux，mux 断开即撤销该 Cookie）；同一时刻只保留最新的浏览器连接，旧的以 **4001** 关闭（网站不再自动重连），连不上以 **4002** 关闭 |

转发头：`Host` = DSH authority、`Origin` = DSH origin、`Cookie` 透传，不带任何 `sec-fetch-*`；不协商 permessage-deflate。

## 3. 网站客户端用到的 DSH 契约（`static/dsh.js`）

一元 RPC 参数名必须与端点的参数名逐字一致（`request` / `_request`）；流端点只能走 mux。

| 用途 | 端点 / 流 | 要点 |
|---|---|---|
| 会话列表 | `session/list {_request:{}}` → `items[]`；增量：`$events` 的 `api-session/added|removed|status|activity`；标题/预设：`session/control` 的 `baseline`/`projection`（`title`、`agentPreset`、`agentPresetSelectable`、`sessionListMetadata`、`modelSelection`）；归档集合：流 `workspace/follow {}` 的 `baseline{archivedSessionIds}` 与 `archived` 增量 | **只列 `cwd` 逐字等于网关记录工作目录的会话**；`cwd` 缺失或其他目录的会话一律不列；不列子代理会话；**归档会话仍会出现在 `session/list` 里，必须用 `archivedSessionIds` 过滤**（DSH 侧栏同此），否则删除后重进会复活 |
| 新建 / 改名 / 删除 | `session/create {request:{cwd, agentPreset?}}` → `{sessionId, agentPreset?}`（显式带网关 cwd，新会话固定落在指定目录；模式在创建时一并指定）；`session/rename {request:{sessionId,title}}`；`workspace/archiveSession {request:{sessionId, stopActivity:true}}` → `{archivedSessionIds}`（Session 命名空间没有归档端点；返回值是完整归档集合，立即并入本地过滤） | |
| 发送 | `session/prompt {request:{requestId, sessionId, mode:'queue', content:[text|image], clientTimeZone}}` → `{accepted:true}`；空 content = 继续上一轮 | `requestId` 客户端铸造，幂等 |
| 停止 | `session/cancel {request:{sessionId}}` → 落盘为 `turn/end` `aborted/user` | |
| 转录 | 流 `session/follow {request:{address:{kind:'session',sessionId}, assistantStream:true, activate:true, maxMessages:500, turnWindow:{minMessages:50,minTurns:2}}}`：`snapshot{records,cursor,hasMore}` → `{type:'event',event}` → `{type:'assistant-stream',frame}` | 实时帧 start/chunk/end：committed 等持久 `assistant/message` 到达再收起气泡，abandoned 立即收起 |
| 事件流 | `$events`（payload 必须 `{args:{}}`）：`ready{clientId}` → `emit{event,args[]}` / `waterfall{event,eventId,agentId,request}` / `cancel{eventId}` | 需要 `interactions=answer` 的 Peer |
| 应答 | `POST $events/result {clientId, eventId, outcome}`，须与持有 `$events` 的 Peer 同源（网关保证：mux 在线时不换 Cookie） | 审批：`outcome={kind:'result', value:'allowed-once'|'rejected'}`；提问：`value={answers:[{id, selected:[label…], custom?}]}`（跳过 = 空数组） |
| 技能 | `skills/list {request:{sessionId}}`（未用，`/` 命令按原文发送即可） | |
| 权限预设 | `permissionPresets/catalog {}` → `{options, defaultOptions, defaultPreset}`；`permissionPresets/set {request:{sessionId, preset}}` | 权限控件读 `permissions` 投影（`currentValue`），切换写 `permission/preset` 等三个日志事件，对本会话生效 |
| 模式（agent preset） | `agentPresets/list {}` → `{presets:[{id,name?,description?,isDefault,broken?}]}`；`agentPresets/select {agentId, agentPreset}`（仅空白会话可切，已开始返回 `agent-preset/locked`） | 内置 id 与中文名：`standard` 标准模式 / `chat` 聊天模式 / `ptc` PTC 模式 / `minimal` 极简模式 / `cordis` 创造模式。状态读投影 `agentPreset`、`agentPresetSelectable`；发送首条消息后 `agentPresetSelectable=false`（或 `sessionListMetadata.blank=false`），控件只读锁定、点击提示「模式只能在对话开始前选择，开始后不可修改」。**模式控件与 `/plan` 无关，任何情况下都不自动发送 `/plan`、`/plan off`**；plan 模式仍可用 DSH 自身命令入口，但不在账房 composer 里伪装成模式切换 |
| 语音输入 | DSH speech Remote（须 ledger profile 启用 `@deepseek-ai/dsh-experimental-voice-input-bundle`，已在 profile package.json bundles 中）：`speech/catalog {}` → `{maxAudioBytes, maxDurationSeconds, providers, selection}`；`speech/transcribe {request:{audioBase64, providerId?, language?}}` → `{text, audioSeconds, inferenceSeconds}`；失败码 `speech/invalid-audio` / `speech/transcription-failed`（details.code=SpeechFailureCode） | 页面录音：`getUserMedia`（回声消除+降噪）→ `MediaRecorder` → `decodeAudioData` → `OfflineAudioContext` 16kHz 单声道重采样 → PCM16 WAV（44 字节 canonical 头，data 在 36，与 DSH `validateWave` 严格一致）→ canonical base64；音频上限 4MiB / 120s（catalog 下发）。**不传 providerId：识别服务完全跟随 DSH 配置**（`defaultProvider: auto` = [deepseek-asr 云端, sensevoice-local 本地]，`speech/configure` 持久化，DSH 插件页可改）；识别文本追加进输入框由人确认后发送 |

转录渲染消费的事件：`user/message`（source 为 user / user-rpc / retry 画气泡，其余合并为一条「已注入上下文」）、`assistant/message`（`text` → Markdown；`reasoning` → 折叠的「思考过程」）、`tool/call` + `tool/result`（按 `callId` 配对成「工作记录」步骤，挂在同一步的回复上）、`llm/retry`、`command/run`、`compaction/summary`、`turn/end`（completed / aborted / error / max-tokens / interrupted / blocked 的尾标 + tokens）。

## 4. 网站 REST 新增 / 变化

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/dsh/connect`、`/api/dsh/rpc` | 见 §2 |
| GET | `/api/dsh/status`、`/api/dsh/mux` | 见 §2 |
| POST | `/api/proposals` | 不变（给 DSH 工具用） |
| * | `/api/*` | 仍允许 `http://127.0.0.1:<任意端口>` / `localhost` 跨域（本机脚本用）；**不再有嵌入模式**：`dsh-conversation-mount`、`ai-ledger:*` / `dsh-shell:*` 消息、`sessionStorage.aiLedgerEmbedded` 全部移除 |

Electron 专属：网站检测到 `window.aiLedgerApp` 时给 `<html>` 加 `electron` 类，顶栏左侧留 86px 给红绿灯并可拖动。

## 5. Host 工具（`dsh-bundle/lib/index.js`，不变）

只读：`ai_ledger_status`、`ai_ledger_statements`、`ai_ledger_vouchers`、`ai_ledger_account_ledger`、`ai_ledger_tax_summary`、`ai_ledger_obligations`、`ai_ledger_policies`、`ai_ledger_invoices`、`ai_ledger_packets`、`ai_ledger_receipts`、`ai_ledger_flows`。
写（都不是过账）：`ai_ledger_proposal_create`、`ai_ledger_invoice_upload`、`ai_ledger_packet_generate`、`ai_ledger_packet_submit`、`ai_ledger_receipt_archive`、`ai_ledger_obligation_mark`、`ai_ledger_flow_save`、`ai_ledger_flow_delete`。
**不提供**：proposal confirm / reject / revise、凭证冲销、期间结账——过账只能在网站上点。

## 6. 实测（2026-12-20）

- 2026-12-21 修复并实测：①「模式」从伪计划模式（`/plan`、`/plan off`）改为 DSH agent preset（`agentPresets/list|select`，标准/聊天/PTC/极简/创造），新会话在 `session/create.agentPreset` 或空白会话 `agentPresets/select` 选择，发送首条消息后 `agentPresetSelectable=false` 控件锁定；任何发送路径不再注入 `/plan`。② 会话删除后重进复活：根因是 `session/list` 会返回已归档会话，客户端原先未过滤；现订阅 `workspace/follow` 的 `archivedSessionIds`（baseline/archived 增量）并用 `archiveSession` 返回值即时更新，`session/list`、`$events` 新增与 `session/control` 基线都按该集合过滤。单元测试 `scripts/test_dsh_client.test.mjs` 4 项通过；Playwright 实测菜单、PTC 创建、发送后锁定、空白会话切换、列表删除后刷新不复活。
- 2026-12-21 语音输入重做：原 Web Speech（`webkitSpeechRecognition`）在 Electron 里开口即败——Chromium 语音识别服务需要 Chrome 专有内嵌 API key，Electron 构建没有（实测事件流 `start→audiostart→audioend→error:network→end`），且 Electron 对 Chromium 层权限默认放行所以永不弹窗、代码只提示 `not-allowed` 以外的错误全被吞。现改为 DSH speech Remote（见 §3 契约行）：ledger profile 启用 voice-input-bundle 后，独立 DSH 实例 curl 实测 `speech/catalog`（deepseek-asr ready + sensevoice-local standby，auto→deepseek-asr）与 `speech/transcribe`（`say` 生成的中文语音 → 「12月5日购买服务器一台，100元整。」1.28s 推理）；浏览器端 Playwright 假麦克风 E2E `scripts/e2e_voice.py` 全绿（录音状态、canonical WAV 14 项校验、载荷形状、文本回填、0 页面错误）。Electron 壳 `desktop/main.js` 显式放行媒体权限请求（macOS TCC 首次弹「想使用麦克风」为预期行为），`desktop/package.json` mac extendInfo 增加 `NSMicrophoneUsageDescription`。
- `cargo test`：网关 3 项通过；`node --test scripts/test_dsh_client.test.mjs` 3 项（转录模型、mux 帧路由）；`python3 scripts/e2e_dsh_ui.py`：真实页面 + 假帧，流式气泡 / 工具卡 / 审批卡 / 提问卡 / 应答载荷全过，0 console error；`node scripts/e2e_dsh.mjs`：对真实 DSH 跑通 `$events` ready → control 基线 → `session/create` → follow 快照 → `session/prompt` → 实时事件 → `turn/end`。
- 真实模型轮次当晚未验成：ledger profile 配的模型返回 429 配额限制（重置 2026-12-20 16:43）；错误轮次的渲染（尾标「出错」+ 重试按钮）已验。
 - 对话页 composer 控件：模式（DSH agent preset：标准/聊天/PTC/极简/创造，仅对话开始前可选，开始后锁定）、权限预设、模型与推理强度、语音输入——对照 DSH Web GUI 的 composer，除目录选择外全部提供（目录不可选：账房 App 固定一个工作目录）；均按会话生效。
 - 滚动回归：Playwright 真实滚轮实测 `#dsh-thread` 与 `#conv-list` 可滚（含流式输出中向上滚）；修复 `#dsh-pending` 外壳挡滚轮的死区，流式气泡改原地更新（不再在光标下重建节点）。
 - 已知限制：分页加载更早历史（`beforeSeq`）尚未做；归档会话没有「恢复/取消归档」入口（DSH 侧栏可恢复）；语音依赖 DSH 语音组件（ledger profile bundles）与麦克风系统权限（macOS TCC 拒绝时 toast 提示到系统设置开启），不支持 Web Speech 的浏览器不再有影响（已不使用）；同一时刻只支持一个窗口的对话流（后开的接管，先开的提示后需手动重连）。

## 7. 看完整 DSH Web 界面

`dsh --profile ledger --patch <bundle>/overlays/full-dsh.yml --port 41791 --no-open`，只对这一次启动生效。


## 8. 2026-12-22 修订：DSH 插件即壳 + 壳模式 + 桌面 standalone

> 详见 `docs/18`（P0–P4 计划与验收清单）与 `docs/19`（验收报告）。

- **`dsh-ai-ledger` bundle 现在是 Host + Client 完整插件**：不再按 `DSH_PROFILE=ledger` 开关，可装进 `desktop` profile（P0-5 已禁用 `dsh-opc-tax`）。Host 注册 **28 个 `ai_ledger_*` 工具**（新增 `ai_ledger_tax_reconciliation`、`ai_ledger_settlement`，仍无 confirm/过账）+ `/ai-ledger/start`、`/ai-ledger/health`；Client 注册 `main` 槽（全高 iframe → `baseUrl/?shell=dsh`）与 `sidebar.panellist`「账房」。
- **内核生命周期**：插件 `apply` 后自动 probe `/api/health`；未运行则拉起内核（二进制解析：config `serverCommand` > `AI_LEDGER_SERVER_BIN` > 包内 `bin/ai-ledger-<os>-<arch>` > repo `target/release` > `target/debug`）；已在运行则复用、不杀；卸载只终止自己拉起的子进程；`/ai-ledger/health` 返回 `baseUrl/compatible/minCoreVersion/managed/lastStartError`。
- **路径配置化**：`serverDir/serverCommand/staticDir/dataDir` 均可 config/env 覆盖，不再写死 `/Users/...`。spawn 注入 `AI_LEDGER_DATA_DIR`、`AI_LEDGER_STATIC_DIR`、`AI_LEDGER_SHELL=dsh`、`AI_LEDGER_PORT`。
- **壳模式（`AI_LEDGER_SHELL`）**：内核 `/api/health`、`/api/bootstrap` 返回 `shell`（默认 `standalone`）；前端 `?shell=dsh|standalone` 覆盖（同一内核被两个壳共用时各用各的）。`dsh` 模式：隐藏「问 AI」导航、chat 页提示去 DSH 会话提问、不加载 DSH 网关；`standalone` 模式：「问 AI」走内置 `/api/chat` + `/api/conversations`（离线规则或设置页模型 Key），不再要求连接 DSH。`Dsh.connected` 时仍保留旧 DSH 对话优先（旧壳兼容）。
- **桌面版**：`desktop/` 默认 **standalone**（不拉 DSH、不连网关），拉起/复用内核并加载 `/?shell=standalone`；`LEDGER_WITH_DSH=1` 回旧路径。打包 `extraResources` 带内核二进制、`static/` 与种子 JSON（`desktop/dist/mac-arm64/AI 账房.app`，未签名/未公证）。
- **数据**：DSH 插件与桌面版同机共用数据目录（源码运行默认 `<repo>/data`；打包后插件默认 `$DSH_HOME/storages/ai-ledger/data`，桌面用 userData/data）；同一端口只跑一个内核，先启动者占用、后启动者 health 复用。
- **旧网关**（`src/dsh.rs` + `static/dsh.js`）只保留给旧壳/`Dsh.connected` 兼容路径，DSH 插件模式不再依赖它。

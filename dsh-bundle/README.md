# dsh-ai-ledger · DSH bundle

AI 账房 × DeepSeek Harness 的完整插件（Host + Client），**任意 profile 都启用**，不再依赖 `DSH_PROFILE`。

- **Host（`lib/index.js`）**：28 个 `ai_ledger_*` 工具（只读 + 非过账写；没有 confirm），`/ai-ledger/start`、`/ai-ledger/health`，以及内核生命周期（自动探测/拉起/等待健康/卸载清理）。
- **Client（`lib/client.js`）**：`main` 槽全高 iframe 加载账房 SPA（`<baseUrl>/?shell=dsh`），`sidebar.panellist` 注册「账房」入口；内核未起时显示「启动账房」按钮，POST `/ai-ledger/start` 并轮询 `/ai-ledger/health`。
  - 从仓库安装后，若源码的 `static/` 可读，插件使用它；独立打包版才使用插件内的 `static/` 快照。`--tar` 不包含插件外修改，发布前须重新打包。
- **`cordis.patch.yml`**：无条件插入 `ai-ledger` 行（`dsh-ai-ledger`），不再有 `disabled` 表达式。
- **`overlays/full-dsh.yml`**：临时停掉本插件、只看原版 DSH 界面：`dsh --profile <profile> --patch overlays/full-dsh.yml --port 41791 --no-open`。

## 路径与配置

所有默认路径从插件包位置推导（`lib/index.js` → 包目录 → 仓库根），**不写死任何用户绝对路径**：

| 项 | 解析顺序 |
|---|---|
| 内核命令 | `config.serverCommand`（数组）→ `env.AI_LEDGER_SERVER_BIN` → 包内 `bin/ai-ledger-<platform>-<arch>` → `<repo>/target/release/ai-ledger` → `<repo>/target/debug/ai-ledger` |
| 数据目录 | `config.dataDir` → `env.AI_LEDGER_DATA_DIR` → `env.LEDGER_DATA_DIR` → 源码运行 `<repo>/data` → `$DSH_HOME/storages/ai-ledger/data`（无 `DSH_HOME` 时 `~/.dsh/storages/ai-ledger/data`） |
| 静态目录 | `config.staticDir` → `env.AI_LEDGER_STATIC_DIR` → 仓库 `static/`（打包后为包内 `static/`） |
| 工作目录 | `config.serverDir` / `config.serverCwd` → 仓库根（打包后为包目录的上级） |

插件行 `config`（均可省略）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8790` | 内核地址；端口会写入 `AI_LEDGER_PORT` |
| `serverCommand` | 自动解析 | 完整命令数组，优先级最高 |
| `serverDir` / `serverCwd` | 仓库根 | spawn 的 `cwd` |
| `dataDir` | 见上 | 传给内核 `AI_LEDGER_DATA_DIR` |
| `staticDir` | 见上 | 传给内核 `AI_LEDGER_STATIC_DIR` |
| `timeoutMs` | `30000` | 工具 REST 请求超时 |
| `minCoreVersion` | `0.1.0` | 版本握手最低内核版本 |
| `startTimeoutMs` | `15000` | 拉起后等待 `/api/health` 的上限 |
| `pollIntervalMs` | `250` | 等待健康时的轮询间隔 |
| `autoStart` | `true` | `apply` 后自动 probe/spawn/等待健康；`AI_LEDGER_AUTOSTART=0` 可关 |

spawn 时向内核注入：`AI_LEDGER_DATA_DIR`、`AI_LEDGER_STATIC_DIR`、`AI_LEDGER_SHELL=dsh`、`AI_LEDGER_PORT`（从 `baseUrl` 解析）。

## 生命周期与路由

- `apply` 后自动 probe `/api/health`：已在运行 → 只复用（`managed=false`，不 spawn）；未运行 → spawn 一次并轮询等待健康（超时写入 `lastStartError`，不会重复 spawn）。
- 卸载时**只杀自己拉起的子进程**；外部实例只复用、绝不杀。
- `GET /ai-ledger/health` 转发内核 `/api/health`，并带 `baseUrl`、`compatible`、`minCoreVersion`、`managed`、`startedAt`、`lastStartError`；内核不可达时返回 502 且同样带 `lastStartError`。
- `POST /ai-ledger/start`：已运行则返回 `{ok:true,running:true,health,...}`；自己拉起的子进程仍存活则返回 `starting:true`；否则 spawn 并返回 `started:true`。
- 版本握手：`compareVersions` / `isVersionCompatible` 比较 `health.version` 与 `minCoreVersion`；`health.compatible=false` 时 Client 显示版本过低提示。

## 打包与测试

```bash
# 单测（45 项）
(cd dsh-bundle && node --test test/*.test.mjs)

# 打包到 var/dist/dsh-ai-ledger（lib/、package.json、cordis.patch.yml、bin/、static/），--tar 额外产出 tar.gz
node scripts/package-dsh-plugin.mjs --tar
node --test scripts/test_package_dsh_plugin.mjs

# 真实二进制端到端（隔离数据副本 var/qa-dsh-plugin/ + 随机端口；不碰 8790 / 真实 data）
node scripts/e2e_dsh_plugin.mjs
```

## 安装

在 DSH 里用 **Plugins → Add plugin** 选择本目录（或打包后的 `var/dist/dsh-ai-ledger`），或在命令行：

```bash
dsh plugin --profile <profile> add link:"$PWD/dsh-bundle"
```

> 新设备从源码开发或只装插件时，先编译本平台的账房内核。插件本身不包含内核或 DSH 宿主。源码模式默认数据目录为仓库 `data/`；独立安装默认 `~/.dsh/storages/ai-ledger/data`。要避免碰到其他账套，显式设置 `dataDir`、`baseUrl`、`serverCommand` 等（见上表），并先清除从宿主继承的 `AI_LEDGER_DB`。

## 红线

- 操作员工具**不能**确认过账、冲销、结账、期间重开；这些只能在网站上人点。
- 数字只来自确定性内核；写操作只创建待确认提案或非过账配置，不产生凭证。

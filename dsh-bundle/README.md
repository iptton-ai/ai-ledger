# dsh-ai-ledger · DSH bundle

AI 账房 × DeepSeek Harness 的集成层，给独立的 `ledger` profile 用。**只做 Host 半边**：

- **Host（`lib/index.js`、`lib/skills.js`）**：`ai_ledger_*` 工具（只读 + 非过账写；没有 confirm）、`/ai-ledger/start`、`/ai-ledger/health`。
- **`cordis.patch.yml`**：按 `DSH_PROFILE` 开关——只在 `ledger` profile 启用本插件；装进别的 profile 自动禁用。
- **`overlays/full-dsh.yml`**：临时看完整 DSH Web 界面：`dsh --profile ledger --patch overlays/full-dsh.yml --port 41791 --no-open`。

## 界面在哪

**本 bundle 不带任何界面。** 账房 App（`../desktop/`）的窗口直接加载账房网站（`127.0.0.1:8790`）；网站的对话页由
`../static/dsh.js` 实现 DSH 服务契约（`session/*` 端点、`$events` 事件流、`session/follow` 转录流、审批 / 提问应答），
经账房服务的同源网关 `/api/dsh/*`（`../src/dsh.rs`）转发到 DSH。不再 iframe 嵌网站、不再把 DSH 的前端贴进窗口。

契约与线协议：[`../docs/11-账房App-桥接协议.md`](../docs/11-账房App-桥接协议.md)；
DSH 契约调研（逐字段带源码行号）：`../docs/research/dsh-contract-{transport,session,interactions}.md`。

## 安装到 ledger profile

```bash
NODE=~/.nvm/versions/node/v24.22.1/bin/node
BIN="/Users/zxnap/研翎科技有限公司/.dsh-tools/node_modules/@deepseek-ai/dsh/lib/bin.js"
export PATH="$(dirname $NODE):$PATH"

# 一次性：建 profile（web 模板）并链接本 bundle
$NODE $BIN --profile ledger --from-default-profile web
$NODE $BIN plugin --profile ledger add link:/Users/zxnap/研翎科技有限公司/ai-ledger/dsh-bundle

# 手动启动（App 会自动做；不能写 dsh web --profile ledger）
DSH_PROFILE=ledger $NODE $BIN --profile ledger --no-open --port 41790
```

`dsh` 命令行：npm 包 `@deepseek-ai/dsh`，要求 Node ≥ 24.22.3；**用官方 Node 24 运行**（`~/.nvm/versions/node/v24.22.1/bin/node`），
不要用 DSH 自带的 Node（有库校验，拒绝 npm 原生插件）。启动时导出 `DSH_PROFILE=ledger`（见 `docs/11 §0`）。

## 红线

- 操作员工具**不能**确认过账、冲销、结账；这些只能在网站上点。
- 网站只实现 DSH 的**服务契约**，不复用它的前端；DSH 升级时按 `docs/research` 的字段表对照，差异先改 `docs/11`。

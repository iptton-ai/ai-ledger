# AI 账房 · 桌面壳（Electron 主进程）

支持 **DSH Runtime 自动探测 + 无 DSH 优雅降级**：
- **检测到本机或包内 DSH Runtime（默认 `auto`）**：拉起无头 DSH（`profile = ledger`）与账房内核，经同源网关 `/api/dsh/*` 获得完整的**会话附件、Skill（含 `ego-browser` 报税流程）、工具轨迹、权限审批与模型切换**能力；
- **未检测到 DSH Runtime（或显式 `LEDGER_WITH_DSH=0`）**：自动降级为 `standalone` 模式，窗口加载 `/?shell=standalone`，对话走内核自带 `/api/chat`；
- **隐私与冷启动**：内核已编译期内嵌通用字典（66 科目 / 二级明细 / 政策表），空目录首次启动自动初始化空白公司，**不再打包或复制任何 `seed_*.json` / `data-seed/`**。

跨设备完整部署方案（含 `dsh-runtime/`、`skills/` 随附与 `ego-lite` 独立安装引导）见 [docs/20-独立桌面App跨设备部署方案.md](../docs/20-独立桌面App跨设备部署方案.md)。

## 打包内容（`extraResources`）

- `../target/release/ai-ledger` → `Contents/Resources/bin/ai-ledger`
- `../static` → `Contents/Resources/static`
- （跨设备分发流水线可选注入）`dsh-runtime/`、`skills/`

不再打包 `../data` 下的 `seed_*.json` 或 `data-seed/`。

## 常用命令

```bash
npm start          # 开发模式启动（auto 探测本机 DSH Runtime）
npm test           # 运行单测（不依赖 Electron）
npm run dist       # 打包 macOS DMG（未签名/未公证）
```

## 常用环境变量

- `LEDGER_WITH_DSH`：`auto`（默认，有 DSH Runtime 就启用，无则降级 `standalone`）/ `1` / `0`
- `LEDGER_SERVER_URL`：账房内核地址（默认 `http://127.0.0.1:8790`）
- `LEDGER_SERVER_BIN`：覆盖内核可执行文件路径
- `LEDGER_STATIC_DIR`：覆盖静态前端目录
- `LEDGER_DATA_DIR` / `AI_LEDGER_DATA_DIR`：覆盖数据目录
- `LEDGER_DSH_NODE` / `LEDGER_DSH_BIN`：覆盖无头 DSH 所需的 Node 24 与入口脚本
- `AI_LEDGER_SKILLS_DIR`：覆盖 Skill 目录
- `LEDGER_LOG_FILE`：覆盖日志文件路径

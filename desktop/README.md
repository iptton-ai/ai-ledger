# AI 账房 · 独立桌面版（Electron 薄壳）

纯 `standalone` 模式：
- 自动探测并复用已在运行的账房内核（`http://127.0.0.1:8790/api/health`），否则自行拉起并仅在退出时清理自己拉起的进程；
- 窗口加载 `http://127.0.0.1:<port>/?shell=standalone`，对话使用内核自带 AI（`/api/chat`），**不依赖 DSH**；
- 内核已编译期内嵌通用字典（66 科目 / 二级明细 / 政策表）；空数据目录首次启动会自动初始化空白公司。

## 打包内容（`extraResources`）

- `../target/release/ai-ledger` → `Contents/Resources/bin/ai-ledger`
- `../static` → `Contents/Resources/static`

不再打包任何 `../data` 下的 `seed_*.json` 或 `data-seed/` 目录，杜绝个人账套信息随安装包分发。

## 常用命令

```bash
npm start          # 开发模式启动（使用仓库 target/release/ai-ledger 与 data/）
npm test           # 运行单测（不依赖 Electron）
npm run dist       # 打包 macOS DMG（未签名/未公证）
```

## 常用环境变量

- `LEDGER_SERVER_URL`：账房内核地址（默认 `http://127.0.0.1:8790`）
- `LEDGER_SERVER_BIN`：覆盖内核可执行文件路径
- `LEDGER_STATIC_DIR`：覆盖静态前端目录
- `LEDGER_DATA_DIR` / `AI_LEDGER_DATA_DIR`：覆盖数据目录
- `LEDGER_LOG_FILE`：覆盖日志文件路径

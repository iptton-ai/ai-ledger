# 独立桌面 App 跨设备部署方案（含 DSH Runtime + Skill + ego-lite 引导）

> 日期：2026-12-22 · 分支：`first-principles-cleanup`
> 定位：把 Electron 桌面版（`AI 账房.app`）作为一个**完整独立、可分发到别的设备**的桌面应用，同时保留 DSH Runtime 带来的**会话附件、Skill 体系（含 `ego-browser` 报税流程）、工具轨迹、权限审批与模型切换**能力。

---

## 1. 架构分层：包内随附 vs 外部引导 vs 数据隔离

| 层 | 内容 | 随包打进 `.app`？ | 说明 |
|---|---|---|---|
| **账房内核** | `Resources/bin/ai-ledger`（Rust） | ✅ 随附 | 已编译期内嵌 `accounts_66.json`、`subaccounts.json`、`policies.json`；空目录自动建空白公司 |
| **前端静态资源** | `Resources/static/`（含 `dsh.js`） | ✅ 随附 | 对话页经 `/api/dsh/*` 同源网关驱动无头 DSH Runtime |
| **无头 DSH Runtime** | `Resources/dsh-runtime/`（便携 Node 24 + `@deepseek-ai/dsh` + `dsh-ai-ledger` 插件） | ✅ 随附（可选） | 有它即自动启用完整 Agent 能力；缺失时优雅降级 `/api/chat` |
| **Skill 定义** | `Resources/skills/`（账房 / 报税 / 查验等 skill 目录） | ✅ 随附 | 透传环境变量 `AI_LEDGER_SKILLS_DIR`，由无头 DSH 加载 |
| **ego-lite 浏览器** | `ego lite.app`（`ego-browser` 依赖） | ❌ 独立安装 | 体积大、含登录态与独立更新周期；应用内做「检测 → 安装指引 → 就绪」闭环 |
| **个人账套数据** | `data/seed_*.json`、`ai-ledger.db` | ❌ **严禁打进包** | 每台设备首次启动在 `userData/data/` 建立独立空白账套 |

---

## 2. 包内目录约定与运行时解析优先级

`desktop/main.js` 已实现以下跨设备路径解析规则（环境变量始终优先，便于开发调试与覆盖）：

```text
AI 账房.app/Contents/Resources/
├── bin/
│   └── ai-ledger                 # Rust 内核（Windows: ai-ledger.exe）
├── static/                       # 原生 SPA（含 dsh.js）
├── dsh-runtime/                  # 【跨设备发布时放入】便携 Node 24 + 无头 DSH
│   ├── node                      # （或 bin/node；Windows: node.exe）
│   └── dsh/lib/bin.js            # @deepseek-ai/dsh 入口
└── skills/                       # 【可选】随包携带的 Skill 定义
```

- **`serverBin`**：`LEDGER_SERVER_BIN` → `Resources/bin/ai-ledger` → `<repo>/target/release/ai-ledger` → `<repo>/target/debug/ai-ledger`
- **`staticDir`**：`LEDGER_STATIC_DIR` → `Resources/static` → `<repo>/static`
- **`node`（DSH 用）**：`LEDGER_DSH_NODE` → `Resources/dsh-runtime/node`（或 `bin/node`） → 本机开发 Node 24
- **`bin`（DSH 入口）**：`LEDGER_DSH_BIN` → `Resources/dsh-runtime/dsh/lib/bin.js` → `<workspace>/.dsh-tools/.../bin.js`
- **`skillsDir`**：`AI_LEDGER_SKILLS_DIR` → `Resources/skills`（若存在）

### 启动模式自动探测（`LEDGER_WITH_DSH`）

| 取值 | 行为 |
|---|---|
| 未设置 / `auto`（默认） | **自动探测**：`node` 与 `dsh/lib/bin.js` 同时存在 → 自动启用 `withDsh: true`（拉起无头 DSH，完整附件/Skill/报税能力）；否则自动降级 `standalone`（走内核 `/api/chat`，不崩溃） |
| `1` / `true` | 强制启用 DSH Runtime 模式 |
| `0` / `false` | 强制 `standalone` 模式（不拉起 DSH） |

---

## 3. 外部独立安装项：`ego-lite` 浏览器引导闭环

`ego-lite` 承载电子税务局等真实网站的登录态和浏览器自动化（被报税类 Skill 调用），不建议打进 Electron 安装包：

1. **状态检测**：应用/Skill 调用前检测本机是否存在 `ego-lite`（如 macOS `/Applications/ego lite.app` 与 `PATH`/`~/.local/bin` 中的 `ego-browser` CLI）。
2. **未安装时的降级体验**：
   - 记账、发票识别（会话附件）、流水对账、财务报表、普通 AI 问答**全部照常可用**；
   - 仅当用户触发「去电子税务局填报 / 自动查验」等依赖浏览器的 Skill 步骤时，界面弹出明确指引卡片：**下载安装 `ego-lite` → 首次登录对应税务系统 → 点击「重新检测」**。
3. **PATH 保障**：`desktop/main.js` 的 `childEnv` 已自动把 `~/.local/bin` 注入子进程 `PATH` 前列，确保从 Finder / Dock 双击启动时仍能找到 `ego-browser`。

---

## 4. 多设备数据隔离与冷启动

- **账套数据目录**：打包态固定落在 `<userData>/data`（macOS：`~/Library/Application Support/AI 账房/data`），首次启动为空目录，内核基于内嵌字典自动初始化空白公司，绝不出现开发机税号、凭证或工资。
- **DSH Runtime 目录**：打包态检测到 `Resources/dsh-runtime` 时，`childEnv` 自动设置 `DSH_HOME=<userData>/dsh`（除非外部显式指定 `DSH_HOME`），避免污染或依赖用户宿主机的 `~/.dsh`。
- **进程归属与单实例**：先探测 `http://127.0.0.1:<port>/api/health`，已在跑则复用；只清理本 App 自己拉起的内核与无头 DSH 进程组。

---

## 5. 发版前必做清单

1. **签名与公证（macOS）**：配置 Developer ID 证书并对主 `.app`、`Resources/bin/ai-ledger`、`Resources/dsh-runtime/node` 全部启用 hardened runtime 签名与公证（否则 Gatekeeper 会拦截无头子进程）。
2. **控制 `dsh-runtime` 体积**：只打运行 `@deepseek-ai/dsh` 所需的最小 Node 24 二进制与生产依赖（剔除测试、docs、源码 map 与非本平台原生模块）；同时在 `desktop/package.json` 的 `extraResources` 中按发布流水线注入 `dsh-runtime/` 与 `skills/`。
3. **预置模型 Key 引导**：新设备首次启动无模型 Key 时，通过设置页或 DSH 模型配置引导用户填入自己的 API Key。
4. **Skill 权限与沙箱边界**：保持「模型只读 + 提案创建、禁止自动过账/冲销/结账」红线；报税 Skill 只做填表准备与回执核对，最终提交与缴款始终由用户确认。
5. **安全头验收**：回执预览接口 `GET /api/receipts/{id}/file` 已强制 `nosniff` + `sandbox CSP` + MIME 白名单，发版回归时保持检查。

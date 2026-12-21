# DSH 服务契约调研：需要人回答的交互事件（`$events` waterfall）

> 调研对象：`@deepseek-ai/dsh@0.3.0-rc.4` 各包编译产物（只读）。
> 路径缩写 `NM` = `/Users/zxnap/研翎科技有限公司/.dsh-tools/node_modules/@deepseek-ai`。
> 前端 UI 包的 `lib/client.js` 是单行 bundle，本文引用的是其 `client.js.map` 内嵌的 `sourcesContent`（原始 TS 源），标注为「`NM/<pkg>/lib/client.js.map` 内嵌源 `packages/.../x.ts:N`」。
> 凡标「推断」者均未在源码中证实。

## 0. 结论速览

- `$events` 流上 **只有 2 个事件需要前端应答**（`mode: "waterfall"`）：`approval/request` 与 `user-questions/request`。其余 29 个转发事件都是 `mode: "emit"` 单向通知。来源：`NM/dsh-api-remotes/lib/types/remote-events.d.ts:17-125`。
- 应答方式：HTTP `POST api/$events/result`，body 为 Connection RPC 信封 `{type:"client-request", rpcId, method:"$events/result", payload:{args:{clientId, eventId, outcome}}}`；`outcome` 三选一：`{kind:"next"}` / `{kind:"result", value?}` / `{kind:"rejected", error:{name,message,code?,details?}}`。
- 工具权限审批的回答 value 是一个 **字符串**：`"allowed-once" | "rejected" | "cancelled" | "unavailable"`；**没有 "allow always"**；"记住选择"不在 `approval/request` 协议里，而是会话级权限预设（`permission/preset`）。
- `ask_user_question` 的回答 value 是 `{answers:[{id, selected:string[], custom?}]}`；跳过 = `selected:[]` 且无 `custom`。
- **默认 ledger/web profile 下，工作区内的 bash/写文件不会触发审批事件**；只有模型显式带 `sandbox_permissions`+`justification` 的沙箱提权才会触发 `approval/request`。
- Host 侧 **没有** `$events` 层面的超时：不回答就一直挂起，直到调用方 signal 取消 / Agent 上下文释放 / 事件源结束；唯一自带超时的是 timed `ask_user_question`（默认 120s，到点变 pending 而非拒绝）。

---

## 1. `$events` 流：打开方式、帧格式、全部事件名

### 1.1 打开流（WebSocket 多路复用）

- 路由常量 `REMOTE_STREAM_MUX_PATH = "/api/remote.mux"`，`REMOTE_EVENT_STREAM_ENDPOINT = "$events"`，`REMOTE_EVENT_RESULT_ENDPOINT = "$events/result"`，`REMOTE_EVENT_STREAM_PAYLOAD = { args: {} }`。来源：`NM/dsh-api-gateway/lib/types/stream-protocol.d.ts:4-12`。
- 浏览器发 `{type:"open", streamId, endpoint:"$events", payload:{args:{}}}`（streamId 为 UUID）。来源：`NM/dsh-api-gateway/lib/types/client/stream-client.js:133`；消息形状 `stream-protocol.d.ts:126-141`。
- Host→Client 帧 `{type:"item", streamId, value}` / `{type:"error", streamId, error:{code,message,details}}` / `{type:"end", streamId}`。来源：`stream-protocol.d.ts:149-160`。
- Host 要求：peer 必须 owner（`peer.principal.kind === "owner"`）且 `peer.interactions === "answer"`，否则 `gateway/interactions-forbidden`。来源：`NM/dsh-api-gateway/lib/index.js:1005, 1021-1025, 1493-1495`。
- 第一帧 `{type:"ready", clientId, host:{home}}`；之后 `clientId` 用于所有 `$events/result` 回调。来源：`stream-protocol.d.ts:27-32`；`lib/index.js:1056-1060`。
- 新 owner 客户端接入时，**所有未结算的 waterfall 会重新投递**（重连后可恢复待审批卡片）。来源：`lib/index.js:1054`。

### 1.2 下行帧三种形状（`$events` 流的 `value`）

来源：`NM/dsh-api-gateway/lib/types/stream-protocol.d.ts:27-53`

| type | 字段 | 说明 |
|---|---|---|
| `ready` | `clientId, host{home}` | 仅首帧 |
| `emit` | `event, args: unknown[]` | 单向通知，无需回答 |
| `waterfall` | `event, eventId, agentId, request: object` | **需回答**；`request` 已剥离 `agent`/`signal`（`NM/dsh-api-gateway/lib/index.js:188-203`） |
| `cancel` | `eventId` | Host 取消了某个待答 waterfall（`lib/index.js:1190-1194`） |

### 1.3 全部转发事件名（逐字，31 个）

来源：`NM/dsh-api-remotes/lib/types/remote-events.d.ts:17-125`（运行时常量同 `NM/dsh-api-remotes/lib/index.js:21-151`）。payload 签名列引用各包 `.d.ts`；「未查」= 本次未读源包声明。

| # | event | mode | payload（逐字） | 来源 |
|---|---|---|---|---|
| 1 | `agent-preset/selected` | emit | `(sessionId: SessionId, agentPreset: string)` | `NM/dsh-agent-preset-registry/lib/types/types.d.ts:92` |
| 2 | **`approval/request`** | **waterfall** | 见 §2 | — |
| 3 | `api-session/activity` | emit | `(sessionId: SessionId, updatedAt: number)` | `NM/dsh-api-session-controller/lib/types/types.d.ts:612` |
| 4 | `api-session/added` | emit | `(summary: SessionSummary)` | 同上 :592 |
| 5 | `api-session/error` | emit | `(sessionId: SessionId, message: string)` | 同上 :619 |
| 6 | `api-session/removed` | emit | `(sessionId: SessionId)` | 同上 :598 |
| 7 | `api-session/status` | emit | `(sessionId: SessionId, running: boolean)` | 同上 :605 |
| 8 | `commands/change` | emit | 无参 | `NM/dsh-commands/lib/types/types.d.ts:86` |
| 9 | `deepseek-account/session-expired` | emit | 无参 | `NM/dsh-deepseek-account/lib/types/types.d.ts:114` |
| 10 | `deepseek-account/model-sign-in-required` | emit | 无参 | 同上 :118 |
| 11 | `credentials/record-updated` | emit | `(key)`（从 `NM/dsh-authorization/lib/index.js:206` 的监听用法推断；未查声明） | — |
| 12 | `credentials/reference-updated` | emit | 未查 | — |
| 13 | `goal/activation-changed` | emit | `(payload: GoalActivationChanged)` | `NM/dsh-goal/lib/types/types.d.ts:127` |
| 14 | `cordis/request-run` | emit | 未查 | — |
| 15 | `cordis/request-run-resolved` | emit | 未查 | — |
| 16 | `cordis/dynamic-package` | emit | 未查 | — |
| 17 | `cordis/dynamic-retract` | emit | 未查 | — |
| 18 | `cordis/inspect-query` | emit | 未查 | — |
| 19 | `cordis/inspect-query-resolved` | emit | 未查 | — |
| 20 | `llm/adapters-updated` | emit | 未查 | — |
| 21 | `llm/models-updated` | emit | 未查 | — |
| 22 | `permission-presets/catalog-changed` | emit | 无参 | `NM/dsh-permission-presets/lib/types/types.d.ts:56` |
| 23 | `plugin-manager/changed` | emit | 未查 | — |
| 24 | `plugin-manager/install-log` | emit | 未查 | — |
| 25 | `plugin-manager/install-state` | emit | 未查 | — |
| 26 | `plugin-manager/update-state` | emit | 未查 | — |
| 27 | `plugin-market/changed` | emit | 未查 | — |
| 28 | `settings/document-updated` | emit | `(ns: SettingsNamespace, revision: number)` | `NM/dsh-settings/lib/types/types.d.ts:73` |
| 29 | `schedule/changed` | emit | 无参 | `NM/dsh-schedule/lib/types/types.d.ts:564` |
| 30 | **`user-questions/request`** | **waterfall** | 见 §3 | — |
| 31 | `web/providers-changed` | emit | 未查 | — |

- 非 owner peer 收 emit 前要过 `ctx.remoteAccess.decide({principal, action: "event:<event>", resources})`，deny 则不投递。来源：`NM/dsh-api-gateway/lib/index.js:1086-1100`。
- 5 个 `api-session/*` 事件带 `resources.session` 读函数（按 session 资源过滤）。来源：`remote-events.d.ts:24-53`。

---

## 2. 工具权限审批：`approval/request`

### 2.1 请求 payload（waterfall 帧 `request` 字段）

类型 `ApprovalRequestEvent`，来源 `NM/dsh-user-approval/lib/types/types.d.ts:55-71`：

```ts
{
  toolName: string;                       // 工具名，如 "bash"
  callId?: ToolCallId;                    // 关联的工具调用
  reason?: string;                        // 审计用原因（持久化到会话日志 approval/asked）
  displayReason?: { en: string; [locale: string]: string };  // 本地化展示文案（不持久化）
  signal?: AbortSignal;                   // 传输时被剥离（NM/dsh-api-gateway/lib/index.js:188-203）
}
// agent 字段同样被剥离，改为帧级 agentId
```

- 调用方组装示例（bash 提权）：`toolName: "bash"`，`reason: "escalate sandbox to <mode>: <justification>"`，`displayReason: {en:"Allow this operation with <mode> permissions: <justification>", zh:"允许本次操作使用 <mode> 权限：<justification>", ...}`。来源：`NM/dsh-sandbox/lib/index.js:10-18, 200-207`；`NM/dsh-tool-bash/lib/index.js:774-789`。
- 工具注册表的通用 ask 路径（`tools/pre-execute` 返回 `{kind:"ask"}` 时）：`approval.request({agent, toolName: exec.name, callId: exec.callId, reason?, displayReason?, signal})`。来源：`NM/dsh-tools/lib/shared-DQyaYz78.js:1703-1720`。
- **payload 里没有 options 字段**：可选项由 Host 固定，UI 文案由客户端词典提供（zh：`等待审批`/`允许一次`/`拒绝`/`记住我的选择`；en：`Waiting for approval`/`Allow once`/`Reject`/`Remember my choice`）。来源：`NM/dsh-client-ui-approval/lib/client.js.map` 内嵌源 `packages/client/ui-approval/src/client/locales.ts:4-30`。
- 工具审批面板 **不传 `remember`**，即 UI 上没有"记住"勾选；`ApprovalCard` 的 `remember` 能力存在但当前调用方未使用。来源：内嵌源 `ApprovalPanel.tsx:9-20`；`contract/slots.ts:76`（`ApprovalDecision = 'allowed-once' | 'rejected'`）。

### 2.2 回答形状

- waterfall 监听器返回一个 **字符串**：`ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`。来源：`NM/dsh-user-approval/lib/types/types.d.ts:26`。
- 经 `$events/result` 发送：

```json
{"args":{"clientId":"<ready.clientId>","eventId":"<waterfall.eventId>","outcome":{"kind":"result","value":"allowed-once"}}}
```

- Host 归一化：返回值不在词表内 → `"unavailable"`；监听器抛错 → `"unavailable"`；无人接（`next()` 到底）→ `"unavailable"`；`signal` 已中止 → `"cancelled"`；会话策略 `never` → 直接 `"rejected"`（不发起 waterfall）。来源：`NM/dsh-user-approval/lib/index.js:198-215`。
- 工具侧对结果的映射：`allowed-once`→放行；`rejected`→`ApprovalError` `APPROVAL_REJECTED`（"the user rejected tool \"<name>\""）；`cancelled`→`APPROVAL_CANCELLED`；`unavailable`→`APPROVAL_UNAVAILABLE`（"…requires approval, but no approval channel is available"）。来源：`NM/dsh-tools/lib/shared-DQyaYz78.js:1721-1738, 559-565`。
- 沙箱提权映射：`rejected`→`SandboxEscalationError` `SANDBOX_ESCALATION_REJECTED`；`cancelled`→`SANDBOX_ESCALATION_CANCELLED`；`unavailable`→`SANDBOX_ESCALATION_UNAVAILABLE`。来源：`NM/dsh-sandbox/lib/index.js:208-216, 97-102`。

### 2.3 审计事件（会话日志，不是 `$events`）

`approval/asked {id, toolName, callId?, reason?}` 与 `approval/decided {id, outcome}` 成对写入 session log。来源：`NM/dsh-user-approval/lib/types/types.d.ts:27-53`；`lib/index.js:154-170`。

### 2.4 "记住选择" / 权限预设怎么表达

- `approval/request` 本身 **无** "always" 选项。`APPROVAL_POLICIES = ["ask","never"]` 是会话级策略（`approval/policy` 日志事件），不是按工具/目录的记忆。来源：`NM/dsh-user-approval/lib/index.js:38, 83-86`。
- 权限预设（`@deepseek-ai/dsh-permission-presets`）= knob 捆绑：每个 preset 含 `sandbox` 与 `approval`；切换时写 `permission/preset`、`sandbox/mode`、`approval/policy` 三个日志事件。来源：`NM/dsh-base/cordis.patch.yml:283-295`；`NM/dsh-permission-presets/lib/index.js:445-455`。
- base 默认三套 preset（逐字）：`read-only: {sandbox: read-only, approval: ask}`、`workspace-write: {sandbox: workspace-write, approval: ask}`、`danger-full-access: {sandbox: danger-full-access, approval: never}`。来源：`NM/dsh-base/cordis.patch.yml:286-295`。
- Remote 调用：`permissionPresets.set` 请求 `{sessionId, preset}`。来源：`NM/dsh-permission-presets/lib/types/types.d.ts:43-48`。
- 另有一条 `user-questions/request` 的 `intent: {kind:"approval", approve, reject, remember?:{approve,reject}}` 形态（带"记住"的审批卡），当前只被 CUA/MCP 等使用，且注释要求它不带 `wait`/`timeout`。来源：`NM/dsh-user-questions/lib/types/types.d.ts:31-63`；`NM/dsh-user-questions/lib/typert.host.js:337`。

### 2.5 沙箱提权是否同一事件

**是。** `sandbox_permissions`+`justification` 的提权走同一个 `approval/request` waterfall，`toolName` 为调用工具名（bash 为 `"bash"`），`reason` 以 `escalate sandbox to <mode>` 开头。提权目标词表 `ESCALATION_TARGETS = ["workspace-write","danger-full-access"]`；放宽阶梯 `"read-only": ["workspace-write","danger-full-access"]`、`"workspace-write": ["danger-full-access"]`；目标 ≤ 当前模式时 **不审批**（直接返回当前模式）。来源：`NM/dsh-sandbox/lib/index.js:122-134, 194-207`。

---

## 3. `ask_user_question`：`user-questions/request`

### 3.1 请求 payload

`AskUserQuestionRequestEvent`，来源 `NM/dsh-user-questions/lib/types/types.d.ts:159-179`：

```ts
{
  questions: AskUserQuestionItem[];
  agent?: Agent;      // 剥离 → agentId
  signal?: AbortSignal; // 剥离
} & (
  { wait?: { callId: ToolCallId; timed?: boolean }; timeout?: never }   // timed 前台等待
  | { wait?: never; timeout: { id: QuestionTimeoutId } }                 // 阻塞超时（可 watchTimeout/holdTimeout）
)
```

`AskUserQuestionItem`（同文件 :65-80）：

```ts
{ id: string; question: string; detail?: string; header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;              // 注意：线上是 multiSelect（驼峰），工具 schema 用 multi_select
  intent?: { kind:'plan-review'; approve; callId? }
        | { kind:'approval'; approve; reject; remember?:{approve;reject}; subject?:{name;icon?}; display?:{question,detail?,approve?} } }
```

- 工具 schema（模型侧）字段名：`questions[{id, question, header?, options?[{label, description?}], multi_select?}]`，`timeout`（秒，默认 120，-1 = 一直等）。来源：`NM/dsh-tool-ask-user/lib/index.js:64-122, 212-214`；`TIMED_WAIT_PARAMETER = 'timeout'`（`NM/dsh-user-questions/lib/types/projection.js:13`）。
- 工具 → 服务转换：`header`→`header`，`multi_select`→`multiSelect`。来源：`NM/dsh-tool-ask-user/lib/index.js:34-41`。

### 3.2 回答形状

- waterfall 返回 `AskUserQuestionAnswer = { answers: [{ id: string; selected: string[]; custom?: string }] }`。来源：`types.d.ts:82-94`。
- `$events/result`：

```json
{"args":{"clientId":"...","eventId":"...","outcome":{"kind":"result","value":{"answers":[{"id":"q1","selected":["选项A"],"custom":"可选"}]}}}}
```

- 跳过：某题 `selected: []` 且无 `custom`（"Empty with no custom means the user explicitly skipped this question"）。来源：`NM/dsh-tool-ask-user/lib/index.js:152, 166`。
- 整批未在超时内回答：**不是跳过**，工具返回 `{pending:true, callId, message}`，问题进入 `continued` 状态，用户可稍后回答。来源：`NM/dsh-tool-ask-user/lib/index.js:129-144, 191-194`；`NM/dsh-user-questions/lib/types/index.js:333-334`。
- `approval` intent 的回答编码：选 `intent.approve` 的 label = 允许，选 `intent.reject` = 拒绝。来源：`NM/dsh-cua-mcp/lib/index.js:23-29, 60-62`。

### 3.3 超时 / 取消语义

- timed 模式（`wait.timed: true`）：客户端应先调用 Remote 流 `userQuestions/attachWait(sessionId, callId)`（流首帧 `{remainingMs}`），倒计时到 0 由 **客户端** 以 `ASK_TIMED_OUT` 拒绝 waterfall；Host 把它转成 pending 结果。来源：`NM/dsh-user-questions/lib/types/index.js:309-345`；`typert.host.js:341-345`；内嵌源 `packages/client/ui-user-questions/src/client/index.ts:276-316`。
- 阻塞超时（`timeout: {id}`）：客户端可通过 `userQuestions/watchTimeout(sessionId, id)`（流，帧 `{remainingMs}` | `{held:true}`）观察倒计时，用 `userQuestions/holdTimeout(sessionId, id)` 永久暂停；到点 Host 抛 `ASK_TIMED_OUT`。来源：`typert.host.js:346-359`；`types/index.js:420-447`。
- `ask_user_question` 默认 `mode: "legacy"`，`timeout: 120`（秒）。来源：`NM/dsh-tool-ask-user/lib/index.js:212-214`。
- continued 问题的后续回答：Remote `userQuestions/answer(sessionId, callId, answer)` → boolean。来源：`typert.host.js:332-337`。
- 无人接（`next()` 到底）：`UserQuestionError` `NO_PROVIDER`。来源：`types/index.js:451`。

---

## 4. 其他需要应答的事件？

**在 `$events` 转发清单内没有第三个。** 核对结果（来源 `remote-events.d.ts:17-125`）：

| 候选 | 是否 `$events` waterfall | 说明 |
|---|---|---|
| schedule 确认 / `schedule_create` 授权 | 否 | 只有 emit `schedule/changed`（:117-118）；定时任务是普通 Remote 方法 |
| 子代理消息 | 否 | 不在转发清单 |
| goal | 否 | 仅 emit `goal/activation-changed`（:69-70） |
| computer use 权限 | **是，但复用 `user-questions/request`** | `approval` intent；CUA MCP `consent: "allow" | "elicit"`（默认 elicit）。来源：`NM/dsh-cua-mcp/lib/index.js:276, 429` |
| plan 模式 `exit_plan_mode` 审批 | **是，复用 `user-questions/request`** | `plan-review` intent。来源：`NM/dsh-user-questions/lib/types/types.d.ts:20-30` |
| 凭据授权（OAuth 粘贴码等） | 否 | `dsh-authorization` 的 prompt 走调用方传入的 `interaction`，`authorization/settled` 不在转发清单。来源：`NM/dsh-authorization/lib/index.js:175-180, 220-231` |
| `plugin_manager` 版本豁免 `acceptRisk` | 否 | 是方法参数，不是事件 |

---

## 5. 客户端回答的精确调用方式与不应答的后果

### 5.1 调用链（官方浏览器客户端）

1. 收到 `waterfall` 帧后，监听器返回值 → 包装成 `{clientId, eventId, outcome}`；`value === undefined` 时 outcome 简化为 `{kind:"result"}`。来源：`NM/dsh-api-gateway/lib/types/client/remote-events.js:144-150`。
2. `connection.rpc.call('/api', '$events/result', { args: result }, signal)`。来源：同文件 :151。
3. HTTP：`POST api/$events/result`，头 `content-type: application/json`，body：

```json
{"type":"client-request","rpcId":"<uuid>","method":"$events/result","payload":{"args":{"clientId":"...","eventId":"...","outcome":{"kind":"result","value":"allowed-once"}}}}
```

来源：`NM/dsh-client-connection/lib/client.node.js:300-313`（`route = (channel + "/" + endpoint).slice(1)` 即 `api/$events/result`）。
4. 响应信封 `{type:"server-response", rpcId, result:{ok:true, value}}` 或 `result:{ok:false, error:{code,message,details}}`；`rpcId` 不匹配则客户端抛错。来源：同文件 :316-320；`NM/dsh-api-gateway/lib/index.js:1011-1016`（成功返回 `{ok:true, value: undefined}`）。

### 5.2 服务端校验（严格）

- `payload` 必须恰好只有 `args` 一个键；`args` 必须恰好 `clientId, eventId, outcome` 三键。来源：`NM/dsh-api-gateway/lib/index.js:1496-1498, 152-157`。
- `outcome` 只接受：`{kind:"next"}`（仅 kind）、`{kind:"result"}` 或 `{kind:"result", value}`（value 须无损 JSON）、`{kind:"rejected", error:{name,message,code?,details?}}`。来源：`lib/index.js:159-180`。
- 非法 → 错误 `api gateway: invalid Remote event result`；clientId 不对应活跃流 → `typert gateway: Remote event result identifies no active event stream`；不同 peer → `gateway/interactions-forbidden`。来源：`lib/index.js:1008-1009, 180`。
- 语义：`result` → 立即结算；`rejected` → Host 以还原的 Error 取消该事件；`next` → 仅当 **所有** 已投递客户端都回 next 时才把 `next()` 交给 Host 侧下一个监听器。来源：`lib/index.js:1155-1164`。

### 5.3 不回答（超时）时 Host 的默认行为

- `approval/request`：`ApprovalService.decide` 只与 `req.signal` 竞速，**无内建超时**；不回答则一直挂起，直到：工具调用被取消（→`cancelled`）、Agent 上下文释放（→取消，"Remote event Agent Context was released"）、`$events` 事件源结束（→取消）。来源：`NM/dsh-user-approval/lib/index.js:198-215`；`NM/dsh-api-gateway/lib/index.js:1111-1125, 1196-1198`。
- **重连不影响**：pending 事件保留在 `pendingRemoteEvents`，新 owner 客户端接入即重投（`lib/index.js:1054`）；可经 `typertGateway.getPendingRemoteEvents()` 查到 `{event, agentId}`（:879-884），session-controller 据此报 `pendingInput: ["approval"|"question"|"other"]`（`NM/dsh-api-session-controller/lib/types/state/controller.js:232-239`）。
- 没有任何客户端连接时发起的 ask：同样挂起等待（不是立即 unavailable）——「推断，未在源码中证实」：依据是 `startRemoteEvent` 无客户端时不投递也不结算（`lib/index.js:1145`）。
- `user-questions/request`：legacy 无超时挂起；timed 默认 120s 到点转 pending（不拒绝）。

---

## 6. ledger profile 下 bash/写文件是否会触发审批

### 6.1 标准预设包含什么

`standard` preset 插件清单：`tool-bash`（非 win32）、`tool-pwsh`（win32）、`tool-fs`、`tool-fs-search`、`tool-jobs`、`tool-schedule`、`tool-skill`、`tool-goal`、plan-mode、compaction、delegation（subagent/workflow）、`tool-ask-user`、`tool-todo`、`tool-web` …。来源：`NM/dsh-web-app/presets/standard.patch.yml:4-120`。

### 6.2 base 层的沙箱/审批默认（web profile 继承）

```yaml
- id: sandbox-policy  name: '@deepseek-ai/dsh-sandbox-policy'
  config: { mode: "DSH_PERMISSION_MODE ?? 'workspace-write'", workspaceRoot: process.cwd() }
- id: approval  name: '@deepseek-ai/dsh-user-approval'
  config: { policy: "(DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'" }
- id: permission  name: '@deepseek-ai/dsh-permission-presets'  presets: read-only / workspace-write / danger-full-access
```

来源：`NM/dsh-base/cordis.patch.yml:259-295`。

### 6.3 何时触发 `approval/request`

工具执行前：`tools/pre-execute` waterfall 默认 `{kind:"allow"}`；只有返回 `{kind:"ask"}` 才进 `approval.request`。来源：`NM/dsh-tools/lib/shared-DQyaYz78.js:1461-1465`。

在已安装包里，产生 `kind:"ask"` 的只有 `dsh-experimental-auto-review`（`NM/dsh-experimental-auto-review/lib/index.js:545, 570`）；bash/fs 工具本身 **不** 在 pre-execute 里 ask。bash 的审批只来自提权：

```js
const approvedMode = args.sandbox_permissions !== undefined && args.justification !== undefined
  ? await approveBashEscalation(...) : undefined;
```

来源：`NM/dsh-tool-bash/lib/index.js:813`。

**结论**：
- 默认 `workspace-write` + `approval: ask` 下，**工作区内**跑 bash / 读写文件 **不会** 触发 `approval/request`；沙箱越界时返回带标记的错误 `[sandbox: file access denied under <mode> mode]` + 提权提示，而不弹审批。来源：`NM/dsh-sandbox/lib/index.js:157-171`。
- 只有模型 **显式重试并带上** `sandbox_permissions`+`justification` 时才触发一次 `approval/request`（`toolName:"bash"`）。允许仅对本次调用生效。
- 若 preset 切到 `danger-full-access`，`approval` 自动变 `never`，提权请求直接 `rejected`（`NM/dsh-user-approval/lib/index.js:201`）。

### 6.4 免审批的配置项

- **没有"按目录/按工具免审批"的配置**（在 dsh-tools / dsh-user-approval / dsh-sandbox-policy / dsh-permission-presets 中均未发现）。
- 可用手段：
  1. `sandbox-policy.additionalWritableRoots`：追加可写目录（绝对路径），让工作区外的目录在 workspace-write 下也可写，从而无需提权。来源：`NM/dsh-sandbox-policy/lib/index.js:74-91`。
  2. 会话级 `sandboxPolicy` 的可写根注册（`lib/index.js:228-237`，`writableRootRegistrations`）——「具体方法名推断，未在源码中证实」。
  3. 整会话切 preset（`permissionPresets.set`）或设 `DSH_PERMISSION_MODE=danger-full-access`（启动环境变量）。
  4. 会话策略 `approval/policy = "never"`：不弹审批、一律拒绝。

---

## 7. 给 Rust 实现的最小清单

1. 连 `/api/remote.mux`，发 `open` `$events`，记 `ready.clientId`。
2. 对 `emit` 只做分发；对 `waterfall` 按 `event` 分派：
   - `approval/request` → 渲染卡片（`toolName`/`reason`/`displayReason`/`callId`），允许→`value:"allowed-once"`，拒绝→`"rejected"`；放弃→`{kind:"next"}`（让别的客户端或 Host 默认 `unavailable`）。
   - `user-questions/request` → 渲染问题卡；提交→`value:{answers:[...]}`；若 `wait.timed` 先 `attachWait` 并自行倒计时，到点以 `{kind:"rejected", error:{name:"UserQuestionError", message:"ask_user_question timed out before the user answered", code:"ASK_TIMED_OUT"}}` 拒绝（错误码来源：`NM/dsh-user-questions/lib/types/index.js:315`；错误类名「推断」）。
3. 收 `cancel` 帧时撤卡。
4. 用 `POST api/$events/result`（信封见 §5.1）回传，校验 `rpcId` 与 `result.ok`。
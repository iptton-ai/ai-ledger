# DSH 服务契约调研 · Session 领域端点与事件词汇

> 调研对象：`@deepseek-ai/dsh@0.3.0-rc.4` 已安装包（`/Users/zxnap/研翎科技有限公司/.dsh-tools/node_modules/@deepseek-ai/<包>/`）。
> 只读调研；所有字段名/事件名/端点名均逐字摘自编译产物（`lib/*.d.ts`、`lib/typert.remote-client.js`），并标注 `文件:行号`。
> 路径前缀约定：`SC/` = `dsh-api-session-controller/lib/`，`SESS/` = `dsh-session/lib/types/`，`LLM/` = `dsh-llm/lib/types/`，其他包写全名。
> 标注「推断，未在源码中证实」的内容为根据类型/注释推理，未直接在源码中看到。

## 0. 总览：Remote 命名空间与调用形态

Session 领域由 `dsh-api-session-controller` 的 Host 服务 `sessionController` 拥有，生成两个 Remote 命名空间 `session` 与 `skills`。
端点全集（逐字）见 `SC/typert.remote-client.d.ts:36-58`（`TypertRemoteMap`）与 `SC/typert.remote-client.js:2278-2952`（含 JSON Schema）。

| 端点 | 形态 | 参数名 | 返回 / 流帧 | 源（remote-client.js 行） |
|---|---|---|---|---|
| `session/attachment` | unary | `request: SessionAttachmentRequest` | `SessionAttachmentValue` | 2278 |
| `session/cancel` | unary | `request: SessionCancelRequest` | `SessionCancelValue` | 2310 |
| `session/control` | **stream** | 无参（仅 `signal`） | `SessionControlFrame` | 2342（`mode: 'stream'`） |
| `session/create` | unary | `request: SessionCreateRequest` | `SessionCreateValue` | 2359 |
| `session/events` | unary | `request: SessionPageRequest` | `SessionEventsPage` | 2391 |
| `session/follow` | **stream** | `request: SessionFollowRequest` | `SessionFollowFrame` | 2424（`mode: 'stream'`） |
| `session/fork` | unary | `request: SessionForkRequest` | `SessionForkValue` | 2458 |
| `session/list` | unary | `_request: SessionListRequest` | `SessionListValue` | 2490 |
| `session/observeEvent` | **stream** | `request: SessionObserveEventRequest` | `SessionEventFrame` | 2523 |
| `session/observeProjections` | **stream** | `request: SessionProjectionsRequest` | `SessionProjectionFrame` | 2557 |
| `session/observeState` | **stream** | `request: SessionStateRequest` | `SessionState` | 2591 |
| `session/page` | unary（**已弃用**） | `request: SessionPageRequest` | `SessionEventsPage` | 2625；弃用见 `SC/types/index.d.ts:127` |
| `session/projections` | unary | `request: SessionProjectionsRequest` | `SessionProjectionsValue` | 2658 |
| `session/prompt` | unary | `request: SessionPromptRequest` | `SessionPromptValue` | 2691 |
| `session/rename` | unary | `request: SessionRenameRequest` | `SessionRenameValue` | 2724 |
| `session/search` | unary | `request: SessionSearchRequest` | `SessionSearchValue` | 2756 |
| `session/selectModel` | unary | `request: SessionSelectModelRequest` | `SessionSelectModelValue` | 2789 |
| `session/state` | unary | `request: SessionStateRequest` | `SessionState` | 2821 |
| `session/updateQueue` | unary | `request: SessionUpdateQueueRequest` | `SessionUpdateQueueValue` | 2854 |
| `session/wait` | unary | `request: SessionWaitRequest` | `SessionWaitValue` | 2886 |
| `skills/list` | unary | `request: SkillListRequest` | `SkillListValue` | 2919 |

unary 调用每个方法都返回 `Promise<RemoteResult<Value>>`（`SC/typert.remote-client.d.ts:12-35`），即成功值或 `RemoteFailure`（错误码见 §7）。
**没有 `session/archive`、`session/delete`、`session/remove` 端点**（端点全集 `SC/typert.remote-client.d.ts:36-58` 中不存在）。README 提到「归档」只是一道门禁（`ArchivedSessionGate`），由 Workspace 注册表管理，不在 Session Remote 命名空间内。

每个 codec 都有两份 schema：`codec`（`additionalProperties: true`，宽松）与 `strictCodec`（`additionalProperties: false`）。请求参数对象全部 `source: 'json'`。

## 1. 会话生命周期

### 1.1 `session/list`（unary）
- 请求 `SessionListRequest`：`{ cursor?: string }`（`SC/types/types.d.ts:196-198`；schema `remote-client.js:2503` `required: []`）。
- 返回 `SessionListValue`：`{ items: readonly SessionSummary[] }`（`types.d.ts:200-202`）。result 的 jsonSchema 因含字典类型未生成（`:2519` `jsonSchemaError`），字段以 `.d.ts` 为准。
- `SessionSummary`（`types.d.ts:89-102`）：
  - `agentAvailable: boolean` — 是否持有 live Agent
  - `formatStatus?: 'current' | 'migration-required'`
  - `sessionId: SessionId`
  - `updatedAt: number`
  - `running: boolean`
  - `blank: boolean`
  - `parentSessionId?: SessionId`
  - `origin?: SessionOrigin`（`'subagent' | 'side' | 'rewind'`，`SESS/types.d.ts:116`）
  - `cwd?: string`
  - `projections?: SessionProjectionHints` → `{ kind: 'cached' | 'sequenced'; asOfSeq: number; values: Partial<SessionProjectionSummaryValues> }`（`types.d.ts:32-45`）
- README：「按活动排序」、「对冷 Session 只读 header 与 projection cache row，不激活 Agent」。

### 1.2 `session/create`（unary）
- 请求 `SessionCreateRequest`（`types.d.ts:213-222`；schema `:2372`）：
  - `workspaceId?: WorkspaceId` — 与 `cwd` 互斥
  - `cwd?: string`
  - `sessionId?: SessionId` — 可复用的空白 Session 或新 Session 的 id
  - `agentPreset?: string` — 运行的 preset；省略用配置默认
- 返回 `SessionCreateValue`（`:224-229`）：`{ sessionId: SessionId; agentPreset?: string }`，`sessionId` 可能与请求不同（schema `required: ["sessionId"]`，`:2387`）。
- 错误：`session/conflict`（指明其他目录）、`session/agent-busy`（subagent 路由拥有）、`agent-preset/conflict`（`types.d.ts:122-144`；README「session.create 返回…」段）。

### 1.3 `session/rename`（unary）
- 请求 `{ sessionId: SessionId; title: string }`（`types.d.ts:239-242`；schema `:2737`）。
- 返回 `{ title: string; seq: number }`（`:244-247`）——归一化后的标题及提交它的持久事件 seq。
- 错误：`session/title-invalid { sessionId }`（`:154-156`）。

### 1.4 archive / delete
- **不存在**（见 §0）。Session Remote 命名空间无归档/删除端点。

### 1.5 `session/fork`（unary）
- 请求 `SessionForkRequest`（`types.d.ts:249-257`；schema `:2471`）：
  - `sessionId: SessionId`（必填）
  - `atSeq?: number` — 精确含边界源事件 seq；省略选最近已完成轮次前缀
  - `allowMigration?: boolean` — `false` 时先检查迁移（默认 `true`）
  - `origin?: 'side'` — 子会话记为侧边对话；省略为普通 Session
- 返回 `SessionForkValue { sessionId: SessionId }`（`:259-261`）。
- 错误：`session/migration-required { sessionId }`、`session/fork-unavailable { sessionId }`（`:157-162`）。
- 注意：Client 接口 `ISessions.fork` 另有 `increaseTitle`、`onCreated`（`SC/types/client/contract/sessions.d.ts:147-156`），这两个是 **Client 本地**参数，**不在 wire 请求里**。

### 1.6 `session/prompt`（unary）
- 请求 `SessionPromptRequest`（`types.d.ts:263-271`；schema `:2704`，`required: ["requestId","sessionId","mode","content"]`）：
  - `requestId: SessionRequestId`（`Branded<'session-request-id'>`，`:307`）— **客户端铸造**，持久到 inbox 输入；重试幂等键
  - `sessionId: SessionId`
  - `mode: 'queue' | 'steer'` — `queue` 追加一轮；`steer` 打断当前轮（`client/contract/session.d.ts:88`）
  - `content: readonly PromptContentPart[]` — 空数组在普通 Session 空闲、最近失败可续、queue 模式下表示「继续」
  - `clientTimeZone?: string`
- `PromptContentPart`（`types.d.ts:60-71`）三种块：
  - `{ type: 'text'; text: string }`
  - `{ type: 'image'; mediaType: ImageMediaType; data: string; name?: string }` — `mediaType` 枚举 `image/png | image/jpeg | image/webp | image/gif`，`data` 为 base64（schema `:2704`）
  - `{ type: 'file'; receiptId: Branded<'file-upload-receipt-id'> }` — 来自同 Session 先前上传的不透明凭证
- 返回 `SessionPromptValue { accepted: true }`（`:273-275`）。
- 持久化：Host 写入 `user/message`，其 `source` 为 `'user-rpc'`（`{ kind: 'user'; rpcId: SessionRequestId; clientTimeZone?; principal? }`）或空内容继续时的 `'retry-rpc'`（`{ kind: 'retry'; rpcId; clientTimeZone?; principal? }`）（`types.d.ts:308-329`）。

### 1.7 队列操作 `session/updateQueue`（unary）
- 请求 `{ sessionId: SessionId; itemId: MessageId; action: QueueAction }`（`types.d.ts:289-293`；schema `:2867`）。
- `QueueAction`（`:79-87`）：
  - `{ kind: 'edit'; content: readonly TextBlock[] }` — 非空纯文本替换
  - `{ kind: 'remove' }`
  - `{ kind: 'steer' }`
- 返回 `{ accepted: true }`（`:295-297`）。
- 错误：`session/queue-item-not-found { itemId }`、`session/steer-unavailable { itemId }`（`:148-153`）。

### 1.8 停止当前轮次 `session/cancel`（unary）
- 请求 `{ sessionId: SessionId }`（`types.d.ts:299-301`；schema `:2323`）。返回 `{ accepted: true }`（`:303-305`）。
- 语义：取消运行中的轮次，待处理 inbox 保留（`SC/types/index.d.ts:120-124`）。对应落盘为 `turn/end` 且 `reason.kind === 'aborted'`，`reason.reason.kind === 'user'`（`SESS/types.d.ts:158-172`）。

### 1.9 `session/selectModel`（unary）
- 请求 `SessionSelectModelRequest extends ModelSelection`（`types.d.ts:231-233`；schema `:2802`，`required: ["sessionId","provider","model"]`）：`{ sessionId; provider: string; model: string; reasoningEffort?: string }`。
- 返回 `{ selected: ModelSelection }`（`:235-237`）。
- 错误：`session/model-unavailable { provider; model }`（`:118-121`）。README：省略 `reasoningEffort` 清除显式强度。

### 1.10 preset 选择
- **没有独立的 `session/selectPreset` 端点**。Preset 只能通过 `session/create` 的 `agentPreset` 指定（§1.2）。
- 持久事件 `agent-preset/selected { agentPreset: string }`（`dsh-agent-preset-registry/lib/types/session.d.ts:33-35`），也是 `ctx.remote.$on` 可订阅的转发事件（`dsh-api-remotes/lib/types/remote-events.js:17`）。
- 投影键：`agentPreset: string | null`、`agentPresetSelectable: boolean`（`dsh-agent-preset-registry/lib/types/types.d.ts:76-81`）。
- Header 也带 `agentPreset?`（`SESS/types.d.ts:109`）。

### 1.11 `session/attachment`（unary，读图）
- 请求 `{ sessionId: SessionId; attachment: ImageAttachmentRef }`（`types.d.ts:277-281`）。`ImageAttachmentRef`：`attachmentId, mediaType, bytes, width, height, name?, originalDimensions?`（schema `:2291`；`dsh-attachment/lib/types/types.d.ts:7-19`）。
- 返回 `{ attachment: ImageAttachmentRef; data: string }` — `data` 为 **base64**（`types.d.ts:283-287`，`SC/types/index.d.ts:112`）。
- 错误：`session/attachment-invalid { reason }`。

## 2. 历史：`session/events`

- 请求 `SessionPageRequest`（`types.d.ts:394-410`；schema `:2404`，`required: ["address"]`）：
  - `address: SessionAddress`（`:331-339`）：`{ kind: 'session'; sessionId }` 或 `{ kind: 'subagent'; parentSessionId; childSessionId; mode: 'one-shot' | 'continuable' | 'unknown' }`
  - `throughSeq?: number` — 含边界切点；省略取观察时日志末尾
  - `beforeSeq?: number` — 向后分页游标
  - `maxMessages?: number`
  - `turnWindow?: { minMessages: number; minTurns: number }` — 两个下限都满足后在轮次开头停止
- 返回 `SessionEventsPage extends SessionPage`（`:565-567`）：`{ records: readonly SessionHistoryRecord[]; hasMore: boolean; cursor: number }`。`cursor` 为「提供的 `throughSeq`，否则读取时的日志末尾」。
- `SessionHistoryRecord = SessionEventEntry = { type: 'event'; event: SessionWireEvent }`（`:352-355, :376`）。
- `SessionWireEvent`（`:382-392`）：`{ type: string; seq: number; time: number; data: JsonValue; ignorable?: true; sourceEventSeqs?: JsonValue; surfaceOp?: JsonValue }`，schema `required: ["type","seq","time","data"]`（`:2420`）。
- 注意：参数名是 `beforeSeq` 而非 `afterSeq`/`limit`；没有 `cursor` 请求字段（`cursor` 只在响应里）。
- **首屏推荐参数**（README「Client 的首次 `follow`、重连首屏与 `loadOlder()`」段，逐字）：「至少请求 50 条以 append 方式追加的 `user/message` 和 `assistant/message` 事件，并向前跨过至少两个 `turn/start`…若先达到 500 条计数消息或历史已耗尽，则立即返回」。即 `turnWindow: { minMessages: 50, minTurns: 2 }, maxMessages: 500`。`loadThrough()` 每页 `minMessages` 为 200。
- `session/page` 为同形的已弃用别名（`SC/types/index.d.ts:126-132`）。

## 3. 实时

### 3.1 `session/follow`（stream）
- 请求 `SessionFollowRequest`（`types.d.ts:412-418`；schema `:2438`，`required: ["address"]`）：
  - `address: SessionAddress`
  - `activate?: boolean` — 请求后台激活；省略为被动读
  - `assistantStream?: true` — 仅 Web client 使用，包含进程本地的 assistant 展示帧
  - `maxMessages?: number`、`turnWindow?: { minMessages; minTurns }`（同 `SessionPageRequest`）
- 帧 `SessionFollowFrame`（`:471-482`）三种：
  1. **opening 快照** `{ type: 'snapshot'; header: SessionWireHeader; cursor: number; records: readonly SessionHistoryRecord[]; hasMore: boolean; projections: SessionProjectionBaseline; assistantStream?: SessionAssistantStreamBaseline }`
     - `SessionWireHeader`（`:357-368`）：`version, id, createdAt, cwd?, parentSession?, isSeeded, origin?, delegationDepth?, agentPreset?`
     - `SessionProjectionBaseline`（`:47-51`）：`{ asOfSeq: number; values: SessionProjectionValues }`
     - `SessionAssistantStreamBaseline`（`:432-435`）：`{ revision: number; activeAttempt?: SessionAssistantStreamAttempt }`；`SessionAssistantStreamAttempt`（`:420-430`）：`attemptId, startedAfterSeq: SessionSeqCursor, turn, step, nextIndex, stream: readonly JsonValue[]`
  2. **持久事件帧** `SessionEventEntry = { type: 'event'; event: SessionWireEvent }`
  3. **assistant 流帧** `{ type: 'assistant-stream'; frame: SessionAssistantStreamFrame }`
- `SessionAssistantStreamFrame`（`:437-464`）：
  - `{ type: 'start'; attemptId; revision; startedAfterSeq; turn; step }`
  - `{ type: 'chunk'; attemptId; revision; index; time; chunk: JsonValue }`
  - `{ type: 'end'; attemptId; revision; index; outcome: { kind: 'committed'; eventType: 'assistant/message' | 'assistant/attempt'; seq } | { kind: 'abandoned' } }`
- 这些帧**不带 `seq`**（cursorless），`index` 是 attempt 内的密集位置；`startedAfterSeq` 把 attempt 锚定到持久 seq 轴（`SC/types/client/contract/events.d.ts:5` 「`seq` orders the transient row between durable Session seqs」）。

Client 侧把 follow 帧折叠为 `SessionEventChange`（`client/contract/events.d.ts:41-54`）：`{ kind: 'replace'; entries } | { kind: 'prepend'; entries } | { kind: 'append'; entries } | { kind: 'settle-assistant'; attemptId; entry? }`。`replace` 对应 opening 快照，`append` 对应持久事件帧，`settle-assistant` 对应 `end.committed`。

Client-only 的 `AssistantLiveChunkEvent`（`events.d.ts:6-16`）：`{ type: 'assistant/live-chunk'; seq: number; time: number; data: { attemptId; turn; step; chunk: StreamChunk } }` —— 由 Web 适配器从 `assistant-stream` chunk 帧合成，**不是 Host wire 事件**。

### 3.2 `session/control`（stream，无参）
- 帧 `SessionControlFrame`（`types.d.ts:510-515`）：
  - `{ type: 'baseline'; value: SessionControlBaseline }`，`SessionControlBaseline = { projections: Readonly<Record<SessionId, SessionProjectionBaseline>> }`（`:484-486`）— 每个 generation 恰好一条
  - `{ type: 'projection'; sessionId; seq; changes: readonly { key: string; val: SessionProjectionValue }[] }`（`SessionProjectionUpdate`，`:492-508`）
- 投影键全集（`SessionProjectionMap` 合并结果，逐字）：
  | key | 类型 | 来源 |
  |---|---|---|
  | `title` | `string \| null` | dsh-session-title/lib/types/types.d.ts:68-75 |
  | `inbox` | `InboxWireState { 'next-turn': JsonValue[]; 'next-step': JsonValue[] }` | dsh-agent/lib/types/types.d.ts:49-52, :37-40 |
  | `modelSelection` | `{ lastUsed: ModelSelection \| null; next: ModelSelection \| null }` | dsh-agent/lib/types/types.d.ts:76-88 |
  | `agentPreset` | `string \| null` | dsh-agent-preset-registry/lib/types/types.d.ts:76-81 |
  | `agentPresetSelectable` | `boolean` | 同上 |
  | `goal` | `GoalProjection \| null` | dsh-goal/lib/types/types.d.ts:110-118 |
  | `plan` | `PlanProjection` | dsh-plan-mode/lib/types/types.d.ts:38-41 |
  | `permissions` | `PermissionSelection` | dsh-permission-presets/lib/types/types.d.ts:60-69 |
  | `subagentCatalog` | `SubagentCatalogEntry[]` | dsh-subagent/lib/types/projection-types.d.ts:85-89 |
  | `subagentTiming` | `SubagentTimingProjection` | 同上 |
  | `sessionListMetadata` | `{ blank: boolean; lastPromptAt: number \| null }` | dsh-session-query/lib/types/types.d.ts:12-23 |
  | `sessionStats` | `SessionStatsProjection`（排除出 summary） | dsh-session-stats/lib/types/types.d.ts:37-44 |
  | `actionCards` | `ActionCardView`（排除出 summary） | dsh-action-cards/lib/types/types.d.ts:75-78 |
  | `agentTeam` | `TeamProjection` | dsh-agent-team/lib/types/types.d.ts:85-88 |
  | `conversationContinuation` | `SessionSeq \| null` | SC/types/types.d.ts:13-15 |
  | `imageLimits` | `ImageAttachmentLimits`（排除出 summary） | SC/types/types.d.ts:21 |
  | `todo` | `TodoItem[] \| null`（排除出 summary） | dsh-tool-todo/lib/types/types.d.ts:29-40 |
  | `worktree` | `readonly WorktreeCreation[]`（experimental） | dsh-experimental-worktree/lib/types/projection.d.ts:21-24 |
  | `forgeWorktree / forgeChangeRequests / forkLineage` | experimental | dsh-experimental-client-ui-forge/…:890, dsh-experimental-forge-session/…:160, dsh-experimental-liveshare/…:33 |
- **运行状态（run state）不在 projection 里**：running 来自 `session/list` 行的 `running`/`agentAvailable`、`session/state`、以及转发事件 `api-session/status`。README：「控制流只承载投影」。

### 3.3 `session/projections` / `session/state` / `session/observeProjections` / `session/observeState`
- `session/projections`（unary）请求 `{ sessionId }`；返回 `SessionProjectionsValue`（`types.d.ts:345-350`）：`({ asOfSeq; values } & { kind: 'sequenced' }) | { kind: 'migration-required'; values } | null`。
- `session/observeProjections`（stream）请求 `{ sessionId }`；帧 `SessionProjectionFrame`（`:581-583`）：`{ type: 'ready' } | ({ type: 'projection' } & { seq; changes })`（不含 `sessionId`，`:577-579`）。schema `:2587`。
- `session/state`（unary）请求 `{ sessionId }`；返回 `SessionState`（`:526-536`）：`{ cursor: number; active: boolean; running: boolean; queue: readonly SessionQueuedItem[] | null; pendingInput: readonly ('approval' | 'question' | 'other')[] }`。schema `:2850`。
- `SessionQueuedItem`（`:517-522`）：`{ id: MessageId; placement: 'queued' | 'steering' | 'context'; rpcId?: SessionRequestId; content: readonly JsonValue[] }`。
- `session/observeState`（stream）帧就是 `SessionState` 全量替换（`:2621`）。
- `session/observeEvent`（stream）请求 `{ address }`；帧 `SessionEventFrame`（`:573-575`）：`{ type: 'ready' } | SessionEventEntry`，无快照。
- `session/wait`（unary）请求 `{ sessionId; timeoutMs?; afterSeq?; maxMessages? }`（`:542-548`）；返回 `{ reason: 'idle' | 'input-required' | 'timeout'; state: SessionState; output: { records; truncated: boolean } }`（`:556-560`）。默认超时 30 秒。错误 `session/wait-timeout`、`session/observation-ended`。

## 4. SessionWireEvent 词汇表（转录渲染所需）

### 4.1 Envelope
`{ type; seq; time; data; ignorable?; sourceEventSeqs?; surfaceOp? }`（`SC/types/types.d.ts:382-392`）。**所有事件都带 `seq` 与 `time`**。`surfaceOp`/`sourceEventSeqs` 只出现在 Surface 事件（`system/message | developer/message | user/message | assistant/message | tool/result`，`SESS/types.d.ts:441`）；`surfaceOp` 为 `'append'` 或 `{ op: 'replace'; startSeq; endSeq }`（`:457-461`）。
已知事件类型全集见 `SESS/known-event-types.js:21-82`（`KNOWN_SESSION_EVENT_TYPES`）。`ignorable: true` 表示读者可不识别而跳过。
turn/step id 字段名统一为 **`turn: number`、`step: number`**（无字符串 id）。

### 4.2 核心事件（`SESS/types.d.ts:255-432`）

| 事件 | data 字段 | 行 |
|---|---|---|
| `turn/start` | `{ turn }` | :262-264 |
| `turn/end` | `{ turn; reason: TurnEndReason }` | :273-276 |
| `step/start` | `{ turn; step }` | :278-281 |
| `step/end` | `{ turn; step }` | :283-286 |
| `user/message` | `UserMessage`（含 `source`） | :294 |
| `assistant/message` | `{ turn; step; message: AssistantMessage; stream: AssistantStreamRecord[]; usage?: TokenUsage; interrupted?: true }` | :329-337 |
| `assistant/attempt` | `{ turn; step; stream: AssistantStreamRecord[] }` — 未产生表面消息的失败/重试/取消尝试 | :343-347 |
| `tool/call` | `{ turn; step; callId: ToolCallId; name: string; arguments: string }` — `arguments` 为模型原始 JSON 字符串 | :353-359 |
| `tool/result` | `{ turn; step; message: ToolResultMessage; error?: { name; code; reason? }; meta?: JsonValue }` | :373-387 |
| `system/message` | `{ turn; step; message: SystemMessage }` | :314-318 |
| `developer/message` | `{ turn; step; message: DeveloperMessage; headerSeq? }` | :296-302 |
| `request/header` | `{ header: EpochHeader; reason: 'initial' \| 'resume' \| 'change' \| 'series'; startsSeries?: true }` | :392-397 |
| `request/context` | `RequestContext { provider; model; contextWindow?; systemPromptUpdate? }` | :230-239, :404 |
| `session/end-seed` | `{ inherited?: true }` | :429-431 |

`TurnEndReason`（`:164-210`）：`{ kind: 'completed' } | { kind: 'aborted'; reason: TurnEndCancelCause } | { kind: 'blocked' } | { kind: 'error'; error: LlmFailure } | { kind: 'max-tokens' } | { kind: 'interrupted' } | { kind: 'forked' }`。
`TurnEndCancelCause`（`:147-160`）：`{ kind: 'user' } | { kind: 'parent' } | { kind: 'hook'; reason } | { kind: 'disposed' } | { kind: 'legacy' }`。
`LlmFailure`（`LLM/types.d.ts:33-51`）：`{ message; code; status?; providerRetryAfterMs?; requestId?; offloadImages? }`。

### 4.3 消息与内容块（`dsh-llm`）
- `MessageBase`（`LLM/message.d.ts:148-157`）：`{ id: MessageId; content: readonly ContentBlock[]; source: MessageSource }`。
- `UserMessage`：`role: 'user'`（:168-170）；`AssistantMessage`：`role: 'assistant'`，`source: ModelMessageSource`（:172-175）；`ToolResultMessage`：`role: 'tool'`，`source: { kind: 'tool'; callId }`，`toolCallId: ToolCallId`，`isError?: boolean`（:177-184, :21-24）。
- `ModelMessageSource extends AssistantProviderMetadata { kind: 'model' }`（:17-19）。
- `ContentBlock`（`LLM/types.d.ts:121-133`）按 `type` 判别：
  - `text` → `{ type: 'text'; text }`（:53-56）
  - **`reasoning`**（思维链，注意不是 `thinking`）→ `{ type: 'reasoning'; text }`（:58-61）
  - `image` → `{ type: 'image'; attachment: ImageAttachmentRef; offloaded?: true }`（:68-78）
  - `file` → `{ type: 'file'; attachment: FileAttachmentRef }`（:86-90）；`FileAttachmentRef { attachmentId; name; bytes }`（dsh-attachment/lib/types/types.d.ts:34-41）
  - **`tool-call`**（不是 `tool_use`）→ `{ type: 'tool-call'; id: ToolCallId; name; arguments: string }`（:92-99）
  - `tool-addition` → `{ type: 'tool-addition'; toolName }`、`tool-removal` → `{ type: 'tool-removal'; toolName }`（developer 消息用，:101-115）
- `StreamChunk`（:458-488）：`block-start { index; blockType } | text-delta { index; text } | reasoning-delta { index; text } | tool-call-delta { index; id; name?; argumentsDelta } | block-end { index; block } | usage { usage } | finish { reason: FinishReason; replayState? }`。
- `AssistantStreamRecord`（`LLM/assistant-stream.d.ts:15-39`）：`{ type: 'text-chunks'; time0; index; dt: number[]; texts: string[] } | { type: 'reasoning-chunks'; … } | { type: 'tool-call-chunks'; time0; index; dt; id; name?; args: string[] } | { type: 'chunk'; time; chunk: StreamChunk }`。
- `TokenUsage`（`LLM/types.d.ts:167-177+`）：`inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens…`。

### 4.4 工具 PTC 嵌套调度（`dsh-tool-registry-ptc/lib/types/types.d.ts`）
- `tool/ptc-dispatch-start`：`PtcDispatchStartEventData { rootCallId; parentCallId; subCallId; name; arguments: unknown }`（:10-16）
- `tool/ptc-dispatch`：`extends PtcDispatchStartEventData { isError: boolean; content: ContentBlock[]; meta?: JsonValue; error?: { name; code; reason? } }`（:18-29）

### 4.5 错误 / 重试 / 中断
- `llm/retry`（`dsh-llm-retry/lib/types/types.d.ts:16-38`）：`{ retryId; turn; step; provider; mode: 'normal'; policyKey; retry; maxRetries; delayMs; failure: LlmFailure } | { …; mode: 'always'; retry; delayMs; failure }`。
- `llm/retry-started`：`{ retryId; turn; step; retry }`（:41-46）。
- 中断：`turn/end` 的 `reason.kind ∈ aborted | interrupted | error | blocked | max-tokens`；流式中断的 `assistant/message` 带 `interrupted: true`。

### 4.6 compaction（`dsh-compaction/lib/types/types.d.ts:21-93`）
- `compaction/start`：`{ compactionId; sourceCommandId?; turn: number | null }`
- `compaction/summary`：`{ compactionId; sourceCommandId?; summary: ContentBlock[]; shadowedRange: { start; end }; shadowedSeqs: SessionSeq[]; shadowedTokenCount; provider; model; maxTokens?; usage? } & ({ rawOutput; llmStreamCall: true } | { rawOutput?; llmStreamCall?: never })`
- `compaction/end`：`{ compactionId; sourceCommandId?; turn: number | null; error?: string }`
- `compaction/prune`：`{ shadowedRange; shadowedSeqs; shadowedTokenCount }`
- `image/offload`（`dsh-compaction-image-offload/lib/types/projection.d.ts:20`）：唯一需要显式投影解释器的事件（`SESS/known-event-types.js:85-87`）。

### 4.7 subagent（`dsh-subagent`）
- `subagent/catalog`（`lib/types/catalog.d.ts:27-50`）：`{ childId; childCreatedAt } & (version 0…3 各分支)`；v3：`{ version: 3; name; mode: 'continuable'; label } | { version: 3; name; mode: 'external'; label? }`。
- `subagent/descriptor`（`lib/types/descriptor.d.ts:42-86`）：`{ version; mode: 'one-shot'; provider; label? } | { version; mode: 'continuable'; provider; label; agentProvider?; agentModel?; agentReasoningEffort?; persona?; toolFilter? }`。
- `subagent/model-selection-policy`、`tool-workflow/agent-start|agent-end`、`team/*` 也在已知集中（`known-event-types.js`）。

### 4.8 goal / schedule / 其他
- `goal/change`（`dsh-goal/lib/types/domain.d.ts:15-33`）：`{ kind: 'goal/change'; version: 1; operation: 'create'|'edit'|'pause'|'resume'|'complete'|'block'; goal: GoalSnapshot; roundsStarted; createdAt; updatedAt } | { kind: 'goal/change'; version: 1; operation: 'clear'; cleared: GoalRef; clearedAt }`。`GoalSnapshot extends GoalRef { objective; phase: 'active'|'paused'|'blocked'|'complete'; blockedReason?; maxGoalRounds }`，`GoalRef { id; revision }`（`dsh-goal/lib/types/types.d.ts:17-56`）。
- `schedule/change`（`dsh-schedule/lib/types/types.d.ts:168-196, :556`）：`ScheduleCreateChange { version: 1; operation: 'create'; schedule } | ScheduleDeleteChange { version: 1; operation: 'delete'; id } | dispatch 变体`。
- `session/title`（`dsh-session-title/lib/types/types.d.ts:34-41`）：`{ title; messageSeqs: SessionSeq[]; source: { kind: 'fallback' } | { kind: 'provider'; provider; model? } | { kind: 'user' } }`。
- `model/selection`（`dsh-agent/lib/types/types.d.ts:108`）：`ModelSelection { provider; model; reasoningEffort? }`。
- `agent/inbox/spliced`（`dsh-agent/lib/types/types.d.ts:97-105`）：`{ target: 'next-turn' | 'next-step'; start; removedCount?; inserted: UserMessage[]; outcome?: 'canceled' }`。
- `approval/asked`：`{ id; toolName; callId?; reason? }`；`approval/decided`：`{ id; outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' }`（`dsh-user-approval/lib/types/types.d.ts:37-55, :26`）；`approval/policy`：`{ policy; source?: 'delegation' }`（`index.d.ts:34-39`）。
- `command/run`：`{ commandId; name; args?; source }`；`command/done`：`{ commandId; kind: 'success' | 'error'; text?; sourceEventSeq? }`（`dsh-commands/lib/types/types.d.ts:101-120`）。
- `todo/write`：`{ todos: TodoItem[] }`（`dsh-tool-todo/lib/types/types.d.ts:29-33`）。
- `working-directory/change`、`permission/preset`、`sandbox/mode`、`plan/mode`、`job/registered|settled`、`deliverables/presented`、`feedback/*`、`hook/*`：均在已知集中，形状见各包。

### 4.9 最小示例 JSON（由类型推断，标注）

```json
{"type":"turn/start","seq":40,"time":1766000000000,"data":{"turn":3}}
{"type":"user/message","seq":41,"time":1766000000100,"surfaceOp":"append","data":{"role":"user","id":"m_01","content":[{"type":"text","text":"你好"}],"source":{"kind":"user-rpc","rpcId":"req_7f"}}}
{"type":"step/start","seq":42,"time":1766000000200,"data":{"turn":3,"step":1}}
{"type":"tool/call","seq":43,"time":1766000000300,"data":{"turn":3,"step":1,"callId":"call_1","name":"bash","arguments":"{\"command\":\"ls\"}"}}
{"type":"tool/result","seq":44,"time":1766000000400,"surfaceOp":"append","sourceEventSeqs":[43],"data":{"turn":3,"step":1,"message":{"role":"tool","id":"m_02","content":[{"type":"text","text":"a.txt"}],"source":{"kind":"tool","callId":"call_1"},"toolCallId":"call_1"},"meta":{"exitCode":0}}}
{"type":"assistant/message","seq":45,"time":1766000000500,"surfaceOp":"append","data":{"turn":3,"step":1,"message":{"role":"assistant","id":"m_03","content":[{"type":"reasoning","text":"想想"},{"type":"text","text":"完成"}],"source":{"kind":"model","provider":"deepseek","model":"x"}},"stream":[{"type":"text-chunks","time0":1766000000450,"index":1,"dt":[10,12],"texts":["完","成"]}],"usage":{"inputTokens":10,"outputTokens":2}}}
{"type":"step/end","seq":46,"time":1766000000600,"data":{"turn":3,"step":1}}
{"type":"turn/end","seq":47,"time":1766000000601,"data":{"turn":3,"reason":{"kind":"completed"}}}
{"type":"turn/end","seq":48,"time":1766000000700,"data":{"turn":4,"reason":{"kind":"aborted","reason":{"kind":"user"}}}}
{"type":"llm/retry","seq":49,"time":1766000000800,"data":{"retryId":"r1","turn":4,"step":1,"provider":"deepseek","mode":"normal","policyKey":"k","retry":1,"maxRetries":3,"delayMs":500,"failure":{"message":"529","code":"OVERLOADED"}}}
{"type":"compaction/start","seq":50,"time":1766000000900,"data":{"compactionId":"c1","turn":null}}
{"type":"session/title","seq":51,"time":1766000001000,"data":{"title":"新对话","messageSeqs":[41],"source":{"kind":"provider","provider":"llm"}}}
{"type":"model/selection","seq":52,"time":1766000001100,"data":{"provider":"deepseek","model":"x","reasoningEffort":"high"}}
{"type":"agent/inbox/spliced","seq":53,"time":1766000001200,"data":{"target":"next-turn","start":0,"inserted":[{"role":"user","id":"m_09","content":[{"type":"text","text":"下一个"}],"source":{"kind":"user-rpc","rpcId":"req_80"}}]}}
```
以上每行均为**推断示例**（字段名来自类型，值为虚构）；`sourceEventSeqs`/`surfaceOp` 的出现规则来自 `SESS/types.d.ts:441-474`。

## 5. `skills/list` 与 `session/search`

### 5.1 `skills/list`（unary）
- 请求 `SkillListRequest { sessionId: SessionId }`（`SC/types/types.d.ts:175-177`；schema `remote-client.js:2932`）。
- 返回 `SkillListValue { skills: readonly SkillEntry[] }`（`:192-194`）；`SkillEntry`（`:179-190`）：`path?: string`（SKILL.md 绝对路径）、`name: string`（kebab-case，`/name` 引用）、`description: string`、`whenToUse?: string`、`modelInvocable: boolean`。schema `required: ["name","description","modelInvocable"]`（`:2948`）。
- README：不激活冷 Agent；「优先使用已有 live Agent 的有效工作目录与限定范围内的注册表」。

### 5.2 `session/search`（unary）
- 请求 `{ query: string }`（`:204-206`；schema `:2769`）。
- 返回 `{ items: readonly SessionSearchItem[]; hasMore: boolean }`（`:208-211`）；`SessionSearchItem { sessionId; snippet: string }`（`:104-107`）。
- 常量 `SESSION_SEARCH_RESULT_LIMIT = 20`、`SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240`（`:109-111`）。

## 6. 转发 Host 事件（`ctx.remote.$on` 键集）

`dsh-api-remotes/lib/types/remote-events.js:16-48` `API_REMOTE_FORWARDED_EVENTS`。Session 相关：`api-session/added(summary: SessionSummary)`、`api-session/removed(sessionId)`、`api-session/status(sessionId, running: boolean)`、`api-session/activity(sessionId, updatedAt)`、`api-session/error(sessionId, message)`（声明 `SC/types/types.d.ts:584-621`）；`agent-preset/selected`、`goal/activation-changed`、`schedule/changed`（无 payload，使客户端重查）、`approval/request`（waterfall）、`user-questions/request`（waterfall）。

## 7. Remote 错误码（`SC/types/types.d.ts:112-172`）

`session/not-found`（`SESS/types.d.ts:554-556`）、`session/observation-ended`、`session/wait-timeout`、`session/model-unavailable`、`session/conflict`、`session/projections-unavailable`、`session/writer-held`、`session/agent-busy`、`session/invalid-time-zone`、`session/workspace-attach-failed`、`agent-preset/conflict`、`session/attachment-invalid`、`session/queue-item-not-found`、`session/steer-unavailable`、`session/title-invalid`、`session/fork-unavailable`、`session/migration-required`、`subagent/not-found`、`subagent/catalog-diagnostic`。

## 8. DSH 自带 UI（ui-conversation / ui-chat）消费的事件与投影

`dsh-client-ui-conversation/lib/client.js` 与 `dsh-client-ui-chat/lib/client.js` 都是 20-30 行 bundler stub，真实逻辑在 `lib/types/**/*.d.ts` 契约中。

**Conversation 层**（`dsh-client-ui-conversation/lib/types/client/contract/records.d.ts`）把 Session 事件折叠为 `ConversationNode`（`:255`）：
- `UserMessageNode`（`kind: 'user'`）← `user/message`（direct 来源，`:46-55`）
- `SteeringMessageNode`（`kind: 'steering'`）← `user/message`（来自 next-step inbox 的 steer，`:91-100`）
- `ContextMessageNode`（`kind: 'context'`）← `user/message`（`agent.inject()` 合成上下文：文件变更、skill 内容、cron…，由 `source` 判别，`:102-113`）
- `AssistantMessageNode`（`kind: 'assistant'`）← `assistant/message`（含 `interrupted`，`:66-89`）
- `ModelRetryNode`（`kind: 'model-retry'`）← `llm/retry` + `llm/retry-started`（`:115-125`）
- `TurnErrorNode`（`kind: 'turn-error'`）← `turn/end` 且 reason 为 error/aborted/interrupted（`:131-147`）
- `TurnMaxTokensNode`（`kind: 'turn-max-tokens'`）← `turn/end` 且 `reason.kind === 'max-tokens'`（`:149-157`）
- `ToolResultNode`（`kind: 'tool-result'`）← `tool/result` 配对 `tool/call`，`parentCallId` 来自 `tool/ptc-dispatch-start`（`:159-188`）
- `CompactionSummaryNode`（`kind: 'compaction'`）← `compaction/summary`（`:196-208`）
- `CommandNode`（`kind: 'command'`）← `command/run` + `command/done`（按 `commandId` 配对，`:231-253`）
- `UnknownSurfaceNode`（`kind: 'unknown'`）← 未认领的 append-surface 事件（`:214-221`）
- 边界：`turn/start|end`、`step/start|end` 组成 `TurnLocation`/`StepLocation`（`contract/conversation.d.ts:78-96`）

**Chat 层**（`dsh-client-ui-chat/lib/types/client/contract/chat-nodes.d.ts`）额外渲染：`AssistantChatData`（status `running | settled | interrupted`，`:30-38`）、`ToolChatData`（root `ToolCallBlock`，`:44-46`）、`ManualCompactionChatData`（`command` + `compaction`，`:48-51`）、`RetryChatData`（`:53-60`）、`TurnTailChatData`（`turn/end` 时发布，含 `tokenUsage`，`:83-93`）、`TurnProcessChatData`（含 `toolCallCount`、`subagentCount`，`:95-105`）。

`event-projection.d.ts`（`dsh-client-ui-chat/.../conversation-nodes/event-projection.d.ts`）把 `ContentBlock` 映射为 `AssistantBlock`：`text`/`reasoning`/`image`/`tool-call`（`callId, name, argsRaw`）/`other`（`records.d.ts:27-44`）——**未知块类型落到 `other` 原样保留**。

关键取舍：
- 以 `seq` 作为 React key 与排序轴；流式 chunk 在 settle 前为 Client-only `assistant/live-chunk`，settle 后被持久 `assistant/message|attempt` 原子替换（`SC/types/client/contract/events.d.ts:31-54`）。
- `turn/end` 无论 reason 都发布 `turn-tail`（`chat-snapshot-builder.d.ts:19`）。
- compaction 标记「不替换」被压缩的转录，只标记位置（`records.d.ts:190-195`）。
- `tool/call` 与 `tool/result` 像 command 一样按 id 配对；窗口截断时软降级（`:226-229`）。

## 9. 未在源码中证实 / 待核

- `beforeSeq` 的精确语义（排除/包含边界）仅从命名与 `turnWindow.minTurns` 注释「including the partial Turn at beforeSeq」推断（`SC/types/types.d.ts:401, :407`）。
- `subagent/model-selection-policy`、`tool-workflow/*`、`team/*`、`hook/*`、`feedback/*`、`job/*` 的 data 形状未逐一读取（在 `KNOWN_SESSION_EVENT_TYPES` 中存在）。
- `SubagentCatalogEntry`（投影值）的形状未读到定义体。
- Gateway 的物理传输（HTTP/WebSocket 路径、帧编码）不在本包内，属 `dsh-api-gateway`（README：「本包不拥有物理传输或 Host 服务发现」）。
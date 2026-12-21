# DSH 服务契约调研：传输层与认证

> 调研对象：`@deepseek-ai/dsh@0.3.0-rc.4` 安装在 `/Users/zxnap/研翎科技有限公司/.dsh-tools/node_modules/@deepseek-ai/<包>/`。所有包都附带 `src/*.ts` 源码（非仅编译产物），下文行号均指向 **`src/` 下的 TS 源文件**（`lib/*.js` 是其编译结果，常量与字段名一致）。
>
> 约定：未标注来源的句子均为「推断，未在源码中证实」。路径前缀 `NM/` = `/Users/zxnap/研翎科技有限公司/.dsh-tools/node_modules/@deepseek-ai/`。

## 0. 一句话总览

- 一元 RPC：`POST /api/<namespace>/<method>`，体是信封 `{type:'client-request', rpcId, method, payload}`，`payload` 恒为 `{args:{...}}`；响应 `{type:'server-response', rpcId, result:{ok:true,value}|{ok:false,error:{code,message,details}}}`。
- 流：单条 WebSocket `ws://host/api/remote.mux`（无查询参数、无子协议），JSON 文本帧，四条上行帧 `open/item/end/cancel`、三条下行帧 `item/end/error`；`$events` 流首帧是 `item` 携带 `{type:'ready',clientId,host:{home}}`。
- 认证：启动令牌只在 `GET /?token=` 与 `GET /connect?token=&interactions=` 两处消费；API 客户端应走 `/connect`，拿 `v2` Cookie（`dsh-auth-<base64url(sha256(host))>`），302 到 `./api/remote.mux`。
- 信任栅栏：Host 必须是 loopback / 绑定 IP / `trustedHosts` 之一；`sec-fetch-site: cross-site` 直接拒；带 Origin 时 Origin.host 必须等于 Host。反向代理应把 Host 改写为 DSH 自身 authority、剥掉 `origin`/`sec-fetch-*`、透传 `cookie`。

---

## 1. 一元 RPC（`POST /api/...`）

### 1.1 URL 与路由

- 前缀路由 `/api` 由 client-connection 注册：`kind:'prefix', path: API_PATH, auth:'required'`（`NM/dsh-client-connection/src/index.ts:125-134`；`API_PATH='/api'` 见 `src/api-path.ts:7`）。
- 端点路径 = `${channel}/${endpoint}`，浏览器端用去掉前导斜杠的文档相对形式 `` `${channel}/${endpoint}`.slice(1) ``，即 `api/<namespace>/<method>`（`src/client/rpc.ts:45`）。
- endpoint 段合法性：`CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/`，`ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/`，每段不得为空/`.`/`..`（`src/client/rpc.ts:8-9, 173-180`；服务端同款 `src/rpc-host.ts:294-303`）。
- Gateway 只认领两段式端点：`segments.length !== 2` → 不认领（`NM/dsh-api-gateway/src/index.ts:357-364`），`namespace/method` 形如 `session/create`（`endpointOf` 见 `index.ts:771-773`）。
- 方法必须 POST，否则 404 `not found`；`content-type` 不是 `application/json` → 415；体非 JSON → 400（`src/rpc-host.ts:245-259`）。

### 1.2 请求体（精确）

```json
{
  "type": "client-request",
  "rpcId": "<uuid v4，调用方生成>",
  "method": "session/create",
  "payload": { "args": { "<参数名>": <值> } }
}
```

- 信封类型 `ClientRequest`：`{type:'client-request', rpcId, method, payload}`（`NM/dsh-client-connection/src/rpc.ts:80-85`）；zod 校验 `clientRequestSchema` 四个字段都必须存在（`src/rpc-schema.ts:35-40`）。
- 字段名就是 `rpcId`（不是 `rpc_id`/`id`），`RpcId = Branded<'rpc-id'>`（`src/rpc.ts:7`）；浏览器用 `randomUuid()` 生成（`src/client/rpc.ts:36`，`src/client/random-uuid.ts:7-14`）。
- `method` 必须与 URL 中的 endpoint 字符串完全相等，否则返回失败 `gateway/bad-request`，message `method "x" does not match endpoint "y"`，`details:{issues:[]}`（`src/rpc-host.ts:266-272`）。
- `payload` 形状由 Gateway 规定：**必须恰好只有一个普通对象字段 `args`**，否则抛 `Remote payload must contain exactly one plain-object args field`（`NM/dsh-api-gateway/src/index.ts:1251-1258`）。`$events/result` 同样要求 `{args:{clientId,eventId,outcome}}`（`index.ts:1228-1236`）。
- 信封不合法（缺字段/type 不对）→ 回 `rpcId` 原值（非字符串则 `'invalid-request'`）的 `gateway/bad-request`，message `invalid client-request message`，`details:{issues:[zod issues]}`（`src/rpc-host.ts:284-292`）。
- 请求体上限 `DEFAULT_MAX_REQUEST_BODY_BYTES = 300 MiB`，超出 413 并关连接（`src/http-bridge.ts:15, 63-70`）。

### 1.3 响应体（精确）

成功：

```json
{ "type": "server-response", "rpcId": "<回显>", "result": { "ok": true, "value": <业务值> } }
```

失败：

```json
{ "type": "server-response", "rpcId": "<回显>", "result": { "ok": false, "error": { "code": "gateway/...", "message": "...", "details": { "endpoint": "ns/method", "field": "..." } } }
```

- `ServerResponse` 类型见 `src/rpc.ts:88-92`；`ConnectionRpcFailure {code:string, message:string, details:object}` 见 `src/rpc.ts:19-23`；zod `rpcErrorSchema` 三字段都必需（`src/rpc-schema.ts:10-14`）。HTTP 状态码在成功/业务失败时都是 200（`Response.json(body)`，`src/rpc-host.ts:309-313`）。
- **失败信封仍在 HTTP 200 内**；只有传输层问题才是非 200：404（非 POST/未知路径/未被认领的端点）、415、400（体非 JSON）、401/403/503（准入拒绝，见 §3.5）、500 `handler failure: ...`（handler 抛异常，`src/rpc-host.ts:277-279`）、413。
- Gateway 的失败码一律带 `details.endpoint`，字段级错误再带 `details.field`（`TypertGatewayError` 构造，`NM/dsh-api-gateway/src/index.ts:197-212`）。通用码表（`NM/dsh-typert-protocol/src/types.ts:103-110`）：`gateway/bad-request`、`gateway/cancelled`、`gateway/internal`。Gateway 基础设施码（`NM/dsh-api-gateway/src/remote-error-codes.ts:17-37`）：`gateway/ambiguous-endpoint`、`gateway/arguments-invalid`、`gateway/binding-invalid`、`gateway/context-failed`、`gateway/context-not-found`、`gateway/context-unavailable`、`gateway/definition-unavailable`、`gateway/input-invalid`、`gateway/interactions-forbidden`、`gateway/invocation-unavailable`、`gateway/lookup-failed`、`gateway/lookup-not-found`、`gateway/lookup-unavailable`、`gateway/method-unavailable`、`gateway/peer-disposed`、`gateway/protocol`、`gateway/provider-mismatch`、`gateway/result-invalid`、`gateway/service-unavailable`、`gateway/signature-invalid`、`gateway/uplink-overflow`。
- 未知异常折叠为 `gateway/internal`，`details:{}`（`index.ts:1493-1506`）。
- 流式方法不能走一元（`gateway/signature-invalid`: `stream Remote methods must be opened through the stream carrier`），一元方法不能走流（`unary Remote methods cannot be opened through the stream carrier`）（`index.ts:406-412, 440-447`）。
- 客户端校验：响应 `rpcId` 必须等于请求 `rpcId`，否则抛 `rpcId mismatch`（`src/client/rpc.ts:63-65`）。

### 1.4 multipart 字节附件

- 触发条件：handler 返回 `{ok:true, value, attachments:[{path, bytes}]}` 且 `attachments.length>0`（`src/rpc-host.ts:314-326`）。
- 响应 `content-type: multipart/form-data`，各 part：`metadata` = JSON 字符串 `{...server-response 信封, attachments:[{path:[...], codec:'bytes', part:'bytes-0'}]}`，以及 `bytes-0`、`bytes-1`… 二进制 part（`src/rpc-host.ts:317-325`）。`value` 中对应 `path` 位置是 `null` 占位（`src/rpc.ts:31-36`）。
- 客户端解析逻辑 `parseBinaryResponse`（`src/client/rpc.ts:80-136`）。
- **只调 session 相关端点会不会遇到**：在已安装的全部包 `src/` 中 grep `codec: 'bytes'` / `attachments: [{`（排除 `client/` 目录）**未命中任何 handler 产出点**，即当前安装版本里没有一元端点返回 multipart（已证实：grep 无结果）。session 相关的图片/文件字节走的是 exact Fetch 路由（例如 `NM/dsh-api-session-controller/src/media-references.ts:77` 的 `ctx.connection.fetch.register(...)`），不是 multipart。实现时可先只处理 `application/json`，但建议保留「`multipart/form-data` → 报不支持」的分支以防升级后变化。

---

## 2. 流：`/api/remote.mux` WebSocket

### 2.1 连接

- 路径常量 `REMOTE_STREAM_MUX_PATH = '/api/remote.mux'`（`NM/dsh-api-gateway/src/stream-protocol.ts:8`）。
- URL：`new URL('api/remote.mux', base)`，`https:`→`wss:`，否则 `ws:`（`src/client/stream-client.ts:540-548`；`NM/dsh-client-connection/src/client/socket.ts:56-66`）。**没有查询参数、没有子协议**（`new WebSocket(url)` 单参，`stream-client.ts:108`）。
- 服务端：`WebSocketServer({noServer:true, perMessageDeflate: compression ? {zlibDeflateOptions:{level:1}} : false})`（`src/stream-server.ts:81-86`）；默认 `websocketCompression:'deflate'`，≥1024 字符的帧才压缩（`index.ts:227`、`stream-server.ts:381`）。Rust 侧需支持 `permessage-deflate` 或在握手时不请求该扩展（推断：客户端不发送 `Sec-WebSocket-Extensions` 则服务端不会启用压缩）。
- 升级路由注册：`{path: REMOTE_STREAM_MUX_PATH, auth:'required'}`，`webServer.registerUpgrade(route)`（`index.ts:279-286`）。只做**精确路径**匹配，未命中直接 destroy socket（`NM/dsh-host-webserver/src/index.ts:700-714`）。准入拒绝（401/403/503）以纯文本 HTTP 响应写回 socket（`webserver/src/index.ts:724-729`）。
- 所有帧必须是**文本帧**；二进制帧 → 关闭码 1003 `text messages required`；解析失败 → 1008 `invalid Remote stream request`（`stream-server.ts:200-211`）。

### 2.2 上行帧（浏览器 → Host）

类型定义 `RemoteStreamClientMessage`（`stream-protocol.ts:236-245`），校验 `parseRemoteStreamClientMessage`（`265-287`）——**键集必须精确匹配**（`exactKeys`，`339-342`）：

| 帧 | 精确键集 | 示例 |
|---|---|---|
| open | `type, streamId, endpoint, payload` | `{"type":"open","streamId":"7c1e…","endpoint":"$events","payload":{"args":{}}}` |
| item | `type, streamId` 或 `type, streamId, value` | `{"type":"item","streamId":"7c1e…","value":{"text":"hi"}}` |
| end（上行半关闭） | `type, streamId` | `{"type":"end","streamId":"7c1e…"}` |
| cancel | `type, streamId` | `{"type":"cancel","streamId":"7c1e…"}` |

- `streamId`：客户端用 `randomUUID()`（`stream-client.ts:160`），服务端只要求非空字符串（`validId`，`stream-protocol.ts:344-346`）。同一连接上**重复 open 同一 streamId 是唯一会关 socket 的协议违规**（`stream-server.ts:256-258`）。对已结束流的 `item/end/cancel` 被静默丢弃（`235-246`）。
- `payload`：与一元一致，`{args:{...}}`（`index.ts:1251-1258` 对非 `$events` 端点同样适用）。
- `cancel` 的语义：Host 中止该逻辑流（`stop(new Error('Remote stream cancelled'))`，`stream-server.ts:244`），**不会再给该流发任何终止帧**（`abort.signal.aborted` 分支直接 return，`308-316`）。客户端在未收到 `end/error` 就退出时也应主动发 `cancel`（`stream-client.ts:193-195`）。
- 上行缓冲上限 `streamInboxBytes` 默认 262144，超出 → 该流失败 `gateway/uplink-overflow`（`index.ts:149`、`stream-server.ts:440-447`）；`end` 之后再 `item` → `gateway/protocol`（`432-438`）。

### 2.3 下行帧（Host → 浏览器）

类型 `RemoteStreamServerMessage`（`stream-protocol.ts:255-258`），校验 `parseRemoteStreamServerMessage`（`294-316`）：

| 帧 | 精确键集 | 示例 |
|---|---|---|
| item | `type, streamId` 或 `type, streamId, value` | `{"type":"item","streamId":"7c1e…","value":{"type":"ready","clientId":"…","host":{"home":"/Users/x"}}}` |
| end | `type, streamId` | `{"type":"end","streamId":"7c1e…"}` |
| error | `type, streamId, error`，`error` 精确三键 `code, message, details` | `{"type":"error","streamId":"7c1e…","error":{"code":"gateway/service-unavailable","message":"typert gateway: $events: forwarded Remote event source is unavailable","details":{"endpoint":"$events"}}}` |

- **没有服务端 `cancel` 帧、没有 `ready` 顶层帧**：ready 是 `$events` 流的一个 `item`（见 §2.5）。服务端取消用 `error`（带 `gateway/cancelled`）或直接不发（见上）。
- 下行顺序：整个连接一个写队列，按各流产出顺序出队（`stream-server.ts:166-169, 358-399`）；积压超过 `streamOutboxBytes`（默认 1048576）时暂停读源（`343-352`）。
- 未知 `streamId` 的下行帧客户端直接忽略（`stream-client.ts:369-370`）。

### 2.4 心跳与关闭码

- 心跳是 **WebSocket Ping 控制帧**（非 JSON）：间隔 `websocketHeartbeatIntervalMs` 默认 2000（`index.ts:148, 223-224`）；每周期 `missed+1` 并 `ping()`，连续 `MAX_MISSED_HEARTBEATS = 2` 次未响应则 `terminate()`（`stream-server.ts:42, 135-154`）。Pong、任何入站帧、以及未立即完成的下行写都算活性（`187-199`）。**客户端必须回 Pong**（标准 WS 库默认自动回）。
- 服务端使用的关闭码：1003（需文本帧）、1008（非法帧）、1011（终止帧无法送达）、1001 `peer left`（Peer 作用域销毁）（`stream-server.ts:203, 209, 335, 516-525`）。
- 客户端使用：4000 `reconnect requested`、4002 `invalid Remote stream frame`、1000 `disposed`（`stream-client.ts:135, 275, 378`）。

### 2.5 `$events` 流（Gateway 内部事件流）

**打开**：`{"type":"open","streamId":"<uuid>","endpoint":"$events","payload":{"args":{}}}`

- `REMOTE_EVENT_STREAM_ENDPOINT='$events'`，`REMOTE_EVENT_STREAM_PAYLOAD={args:{}}`（`stream-protocol.ts:11, 17`）。
- 服务端严格要求 payload 恰为 `{args:{}}`（`args` 内 0 键），否则 `gateway/arguments-invalid`（`index.ts:529-541`）。
- 前置条件：Peer 必须 `interactions === 'answer'`，否则 `gateway/interactions-forbidden`（`index.ts:1219-1226`）——即 `/connect` 必须带 `interactions=answer`。事件源未注册 → `gateway/service-unavailable`（`542-549`）。
- 该流不读上行，`open` 后不要再发 `item`（服务端立即释放 uplink，`index.ts:512-513`）。

**首帧（item）**：

```json
{"type":"item","streamId":"<同 open>","value":{"type":"ready","clientId":"<uuid>","host":{"home":"/Users/zxnap"}}}
```

- `REMOTE_EVENT_STREAM_READY={type:'ready'}` 展开 + `clientId` + `host:registration.host`（`index.ts:568`）；`RemoteEventReadyFrame` 类型见 `stream-protocol.ts:35-40`；客户端校验精确三键 `type,clientId,host`，`host` 精确一键 `home`（`src/client/remote-events.ts:266-280`）。`clientId` 由服务端 `randomUUID()` 生成（`index.ts:551-552`）。

**后续帧（都是 `item`，`value` 为下列之一）**（`RemoteEventDownlinkFrame`，`stream-protocol.ts:67-72`；客户端校验 `remote-events.ts:283-315`）：

| value.type | 精确键集 | 含义 |
|---|---|---|
| `emit` | `type, event, args` | 广播通知，`args` 为数组 |
| `waterfall` | `type, event, eventId, agentId, request` | 需要客户端回答的作用域事件；`request` 内不得含 `agent`/`signal` |
| `cancel` | `type, eventId` | Host 取消了先前投递的 waterfall |

示例：

```json
{"type":"item","streamId":"…","value":{"type":"emit","event":"session/updated","args":[{"id":"…"}]}}
{"type":"item","streamId":"…","value":{"type":"waterfall","event":"agent/question","eventId":"<uuid>","agentId":"<uuid>","request":{"question":"…"}}}
{"type":"item","streamId":"…","value":{"type":"cancel","eventId":"<uuid>"}}
```

- `emit` 的 `event`/`args` 来自 Host 侧事件源，服务端只校验非空名与 JSON 数组（`index.ts:592-614, 1206-1211`）。具体事件名不在传输层定义。
- `waterfall` 的 `request` 是原请求对象剔除 `agent`、`signal` 后的 JSON（`projectRemoteEventRequest`，`stream-protocol.ts:147-174`）。`eventId` 由服务端生成（`index.ts:625-626`）。
- 仅 **owner** Peer 的流会收到 `waterfall`（`answers: peer.principal.kind==='owner'`，`index.ts:561`）；新流建立时会把所有未决 waterfall 重投递一遍（`564-566`）。

### 2.6 `$events/result` 一元端点（回答 waterfall）

`POST /api/$events/result`（URL 中 `$` 原样，端点段正则允许 `$`）

```json
{
  "type": "client-request",
  "rpcId": "<uuid>",
  "method": "$events/result",
  "payload": { "args": {
    "clientId": "<ready 帧的 clientId>",
    "eventId": "<waterfall 帧的 eventId>",
    "outcome": { "kind": "result", "value": <任意 JSON 值> }
  } }
}
```

- 客户端发送形状 `connection.rpc.call('/api', '$events/result', {args: result})`（`remote-events.ts:219-224`）。
- `RemoteEventResult` 精确三键 `clientId, eventId, outcome`（`parseRemoteEventResult`，`stream-protocol.ts:103-139`）：`outcome` 三选一——`{kind:'next'}`（精确一键）、`{kind:'result'}` 或 `{kind:'result', value}`（`value` 需是 JSON 值；客户端在 value 为 undefined 时省略）、`{kind:'rejected', error:{name, message[, code, details]}}`（`name` 非空、`message` 字符串）。
- 服务端校验顺序（`index.ts:474-497`）：Peer 存活 → `interactions==='answer'`（否则 `gateway/interactions-forbidden`）→ principal 为 owner（否则 `gateway/invocation-unavailable`）→ payload 精确 `{args}` → `clientId` 必须是活动流（否则普通 Error → `gateway/internal`）→ 该流必须属于**同一 Peer**（否则 `gateway/interactions-forbidden`）。
- 成功返回 `{ok:true, value: undefined}` → JSON 里是 `"value":undefined` 被 `JSON.stringify` 省略，即 `{"type":"server-response","rpcId":"…","result":{"ok":true}}`（推断自 `Response.json` 语义，`index.ts:494`）。
- 对已完成/已被取代的投递回结果是幂等 no-op（`index.ts:689-692`）。
- 回答前收到 `cancel` 帧或流断开则不应再回（客户端用 AbortSignal 控制，`remote-events.ts:149-151, 211`）。

---

## 3. 认证（`dsh-host-authentication-token`）

### 3.1 启动令牌（launch token）

- 每进程一个，`encodeBase64Url(randomBytes(32))`，缓存在 `WeakMap` 以根 Context 为键，**插件重载不变、进程重启即换**（`NM/dsh-host-authentication-token/src/browser-auth.ts:20, 114-120`）。
- 打印的 URL 就是 `authenticatedUrl(baseUrl)`：在基地址上 `searchParams.set('token', launchToken)`（`browser-auth.ts:383-387`；注册见 `src/index.ts:200-202`，label `'dsh web'`）。
- 令牌**不一次性、无独立有效期**：进程存活期内可无限次用于 `GET /?token=` 与 `GET /connect?token=`（比对逻辑 `tokenMatches`，`browser-auth.ts:183-187`；无任何吊销/计数代码，已证实）。
- **能否直接用于 `/connect`**：能。`/connect` 校验的就是同一个 `this.launchToken`（`browser-auth.ts:498-504`）。

### 3.2 `GET /connect?token=...&interactions=answer|none` 精确行为

路由：`{kind:'exact', path:'/connect', auth:'anonymous'}`（`src/index.ts:107-108`；`CONNECT_PATH='/connect'` 见 `NM/dsh-client-connection/src/connect-protocol.ts:7`）。匿名只表示免 Cookie，**来源栅栏仍适用**（`webserver/authorize` 监听器对 anonymous 也先做 `isTrustedRequest`，`NM/dsh-client-connection/src/rpc-host.ts:87-95`）。

处理逻辑 `authorizeConnect`（`browser-auth.ts:484-518`）：

1. `interactions` 可省略，默认 `'none'`；出现多于一次或不是 `answer`/`none` → **400** `interactions must be declared once as answer or none\n`。
2. 必须 `GET`、路径 `=== '/connect'`、恰好 1 个 `token` 且与 launchToken 相等、`Host` 可解析为 authority；否则 **401** `dsh web authentication required; reopen the URL printed by dsh web.\n`（`writeUnauthorized`，`583-591`，带 `cache-control: no-store`）。
3. 成功：创建 API Peer（`principal:{kind:'owner'}`, `interactions`，`src/index.ts:117-122`），签 `version:2` Cookie `{version:2, authority, id:<peerId>, issuedAt, expiresAt}`（`browser-auth.ts:505-508`），响应：

```
HTTP/1.1 302
cache-control: no-store
location: ./api/remote.mux
referrer-policy: no-referrer
set-cookie: dsh-auth-<base64url(sha256(authority))>=v2.<base64url(json)>.<base64url(hmac-sha256)>; Max-Age=<cookieMaxAgeDays*86400>; Path=/; Expires=<RFC1123>; HttpOnly; SameSite=Strict[; Secure]
```

- **Location 固定是相对路径 `./api/remote.mux`**（`browser-auth.ts:511`）。响应体为空（`res.end()`，`517`），**不含 mux 地址之外的任何 JSON**。
- Cookie 名：`COOKIE_PREFIX='dsh-auth-'` + base64url(SHA-256(authority))（`browser-auth.ts:22, 189-191`）。authority 在明文 HTTP 下是 `url.host`（含端口，如 `127.0.0.1:62389`），HTTPS 下是 `url.origin`（`requestAudience`，`152-161`）。
- 属性（`sessionCookie`，`247-256`）：`Max-Age`、`Path=/`、`Expires`、`HttpOnly`、`SameSite=Strict`，监听器为 TLS 时追加 `Secure`。有效期 `cookieMaxAgeDays` 默认 30 天（`src/index.ts:36`）。
- Cookie 值格式 `v<version>.<base64url(JSON)>.<base64url(HMAC-SHA256(secret, body))>`（`encodeCookie`，`262-265`）；secret 持久化在 Credentials 的 `credentialKey('client-connection','browser-session')` 记录（`browser-auth.ts:18`）。
- 与浏览器 `GET /?token=` 的区别：根路径交换返回 **303** → `./`，签 `version:1` Cookie，并会让其他 authority 的旧 Cookie 过期；`/connect` 不过期任何 Cookie（README.zh.md:40-42；代码 `433-475`）。

### 3.3 用这个 Cookie 访问 `/api/*` 与 `/api/remote.mux`

- 认证顺序（`src/index.ts:77-87`）：先 `authenticateBrowser`（v1/v2 都可被当作浏览器凭据），再 `authenticateApi`（只认 `version===2`）。`/connect` 拿到的 v2 Cookie 同时能通过两道——但 **API Peer 的 `interactions` 要生效、能开 `$events` 并回答 waterfall，必须被识别为 API Peer**，即 `apiPeers.get(id)` 命中（`index.ts:84-85`）。
- `authenticate()` 要求：`authority` 与 Cookie 内 `authority` 相等（即 `Host` 头必须与 `/connect` 时一致）、`issuedAt<=now<expiresAt`、且 `expiresAt-issuedAt<=maxAge`（`browser-auth.ts:569-581`）。
- 失败时准入返回 401；WebServer 写回 `HTTP 401` + `Cache-Control: no-store` + 正文 `unauthorized`（`NM/dsh-host-webserver/src/index.ts:637-640`）；WebSocket 升级同样 401 纯文本（`724-729`）。

### 3.4 单 socket 策略与失效语义（`src/index.ts:125-198`）

- 对 `/api/remote.mux` 的升级：若该 API Peer 已有一条 socket → 写回 `HTTP/1.1 409 Conflict`，正文 `conflict`，`Connection: close`（`142-152`）；**不撤销首条连接**。
- socket `close`/`error`/升级失败 → `release()`：**先同步 `apiPeers.delete(peer.id)`（撤销凭据）**，再 dispose Peer（`155-170`）。此后带该 Cookie 的请求：`authenticateApi` 返回 id 但 `apiPeers.get(id)` 为 undefined → Provider 返回 undefined → 401（`index.ts:84-85`；`NM/dsh-client-connection/src/authentication.ts:55`）。
- 对 Rust 客户端的含义：**v2 Cookie 与 mux socket 同生命周期**。不要在开 mux 之前用它发一元请求没问题，但 mux 一旦断开，Cookie 作废，必须重新 `/connect`。相反，仅发一元请求、从不开 mux，则 Cookie 不会因 socket 而撤销（推断：`release` 只挂在 mux socket 上）。
- 其他升级路由（非 `/api/remote.mux`）不认领该 Peer，也不在关闭时撤销（README.zh.md:48；`index.ts:129-140`）。
- 重连：再次 `GET /connect?token=…&interactions=…` 即得新 Peer + 新 Cookie（launch token 可重复用）。可并行多次 `/connect` 得多个独立 Peer。
- 顺序建议（推断）：先 `/connect` → 立即开 mux（302 的目标）→ 再发一元 RPC。注意 `$events/result` 要求 `client.peer === peer`（同一 Peer），所以一元与流必须用同一 Cookie/Peer。

### 3.5 其他获取 API 凭据的方式

- 该包只有两条路由：`webserver/request` 中间件处理 `GET /?token=`（`src/index.ts:96-106`）与 exact `/connect`（`107-124`）。没有配对、没有 OAuth、没有别的 API key 路由（已证实：包内仅此两处注册）。
- 认证是可插拔的 `connection.authentication.register(provider)`（`NM/dsh-client-connection/src/authentication.ts:27-34`），Desktop 可并存私有凭据 Provider（README.zh.md:50），但那不在本包内。
- 若不想走令牌，只能在 DSH 侧换掉/追加 Provider（推断）。

---

## 4. 请求信任栅栏（`api-request-trust`）

入口 `isTrustedApiRequest(request, trustedHosts, bindHost, protocol)`（`NM/dsh-client-connection/src/api-request-trust.ts:121-151`），对 **HTTP 与 upgrade、anonymous 与 required 路由一律适用**（`rpc-host.ts:87-95` 的 `webserver/authorize` 监听器；`admit()` `117-121`）。不通过 → 403 `forbidden`。

判定顺序：

1. **Host 头必填**，解析为 authority（`parseAuthority`，默认 scheme `http:`）。
2. Host 满足任一即通过：
   - loopback：`hostname === 'localhost'`、`'[::1]'`、或 4 段且首段 `127` 的 IPv4（每段 ≤255）（`src/loopback-hostname.ts:12-18`）。**注意**：不含 `0.0.0.0`、`::`、`*.localhost`。
   - `trustedHosts` 精确匹配：带端口的条目比 `host:port`，不带端口的只比 hostname（`api-request-trust.ts:77-85`）。配置项须是规范 `host[:port]`，否则插件加载失败（`53-57`）。
   - 等于监听器 bind IP 字面量（忽略端口与 `%zone`）（`isBindAddressAuthority`，`105-111`）。
3. `sec-fetch-site` 若存在且 `=== 'cross-site'` → 拒（`143`）。`same-origin`/`same-site`/`none` 都放行。
4. `origin` 若存在：必须是 `http:`/`https:` URL 且 `originUrl.host === parseAuthority(host, scheme).host`（`isSameAuthorityOrigin`，`160-176`）。`null` → `new URL('null')` 抛错 → 拒。**不带 Origin 直接通过**（`149`）。

### 4.1 Rust 反向代理转发时需设置的头

设 DSH 监听 `127.0.0.1:PORT`：

| 头 | 做法 | 依据 |
|---|---|---|
| `Host` | 设为 `127.0.0.1:PORT`（或 `localhost:PORT`） | 这是 loopback 且与 `/connect` 时 Cookie 内 `authority` 一致（`browser-auth.ts:152-161, 576`） |
| `Cookie` | 原样透传（v2 Cookie） | `authenticate` 从 `cookie` 头读（`571-573`） |
| `Origin` | **删掉**（或设为 `http://127.0.0.1:PORT`） | 浏览器发给代理的 Origin 是代理的 authority，会被判不等（`160-176`） |
| `sec-fetch-site` | **删掉**（浏览器跨站打开代理页面时会是 `cross-site`） | `143` |
| `sec-fetch-mode`/`sec-fetch-dest`/`Referer` | 无要求 | 源码未读取 |
| `content-type` | `application/json` | `rpc-host.ts:249-252` |

WebSocket 升级请求：**同样经过 `authorize`**（`webserver/src/index.ts:719-722`，`transport:'upgrade'`），头要求与上表完全相同；另需标准 `Upgrade: websocket`、`Connection: Upgrade`、`Sec-WebSocket-Key/Version`（Node `ws` 库要求，推断）。可选 `Sec-WebSocket-Extensions: permessage-deflate`。

其他注意：

- `Host` 若写成公网域名且未配置 `trustedHosts` → 403（需在 DSH 配置 `client-connection.trustedHosts: ["host[:port]"]`，`NM/dsh-client-connection/src/index.ts:97, 117`）。
- Cookie 的 `authority` 与 `Host` 绑定：若 `/connect` 用 `Host: 127.0.0.1:P`，后续请求也必须是同一 Host 字符串（归一化后 `url.host` 相等即可，大小写不敏感，推断自 `new URL` 语义）。
- 若代理在 TLS 之后而 DSH 是明文：DSH 认为 `secure=false`，Cookie 无 `Secure`，`authority` 不含 scheme；栅栏不看 `X-Forwarded-Proto`（源码未读取）。

---

## 5. `dsh-host-webserver` 路由注册与冲突面

- API：`register(route: WebRoute|WebResourceRoute)`（exact/prefix，`handler(req,res,peer?)` 或 `resource(Request,peer?)`）、`registerUpgrade(route: WebUpgradeRoute)`（精确路径）、`registerFallback(...)`（唯一席位）（`NM/dsh-host-webserver/src/index.ts:117-156, 520-552`）。
- `auth`：`'required'`（默认）| `'anonymous'` | `'deny'` | 同步函数；由 `webserver/authorize` waterfall 采纳首个决策，无人决策时 anonymous 放行、required 返回 503（`784-794`）。
- 匹配顺序：先精确表，再最长前缀，最后回退（`797-806`）。
- 相关路由注册位置：
  - `/api` prefix，auth required → `NM/dsh-client-connection/src/index.ts:125-134`；内部由 exact Fetch 路由表 + `/api` RPC 拦截器（Gateway `connection.rpc.intercept('/api', …)`，`NM/dsh-api-gateway/src/index.ts:255-261`）分发；未认领 404（`rpc-host.ts:160-164`）。
  - `/connect` exact，auth anonymous → `NM/dsh-host-authentication-token/src/index.ts:107-124`。
  - `/api/remote.mux` upgrade，auth required → `NM/dsh-api-gateway/src/index.ts:279-286`；若有 `appReady` 服务则等就绪后才注册（`291-300`）。
  - `GET /?token=` 由 `webserver/request` 中间件处理（`host-authentication-token/src/index.ts:96-106`），不是路由。
- 事件钩子：`webserver/request(req,res,next)` waterfall（`652-654`）、`webserver/upgrade(req,socket,head,peer,next)` waterfall（`730-734`）、`webserver/authorize` bail（`787`）。
- 冲突面：`/api` 下的 exact 路径只能注册一次（重复抛错，`rpc-host.ts:181-183`）；`/api` 拦截器唯一（`226-228`）。对我们无影响（我们是客户端，不注册）。

---

## 6. 对 Rust/原生 JS 实现的落地清单（全部为推断性建议）

1. 配置：`baseUrl`（如 `http://127.0.0.1:62389`）+ `launchToken`。
2. `GET {baseUrl}/connect?token=…&interactions=answer`，不要自动跟随 302，从 `set-cookie` 取 `dsh-auth-*`；校验 `location` 为 `./api/remote.mux`。
3. 立刻 `WS {baseUrl(wss)}/api/remote.mux`，带 `Cookie`，**不带** `Origin`/`sec-fetch-*`，支持 Ping/Pong 自动回应；若不实现 permessage-deflate 则不发 `Sec-WebSocket-Extensions`。
4. 发 `{type:'open', streamId:uuid, endpoint:'$events', payload:{args:{}}}`，等首 `item` 的 `ready`，记 `clientId` 与 `host.home`。
5. 一元：`POST {baseUrl}/api/<ns>/<method>`，体 `{type:'client-request', rpcId:uuid, method:'<ns>/<method>', payload:{args:{…}}}`，`content-type: application/json`；HTTP 200 后看 `result.ok`。
6. 收到 `waterfall` → 处理 → `POST /api/$events/result` 体 `payload:{args:{clientId, eventId, outcome}}`；先收到 `cancel` 则放弃。
7. mux 断开 → Cookie 作废 → 回到第 2 步；409 表示同 Peer 已有连接。

## 7. 未证实/待确认项

- 各 `session/*` 端点的 `args` 字段名属另一份调研（typert 描述符），本文不涉及。
- `$events` 实际会出现哪些 `event` 名、各自 `args` 形状：由 Host 侧事件源决定，传输层未定义。
- `ws` 库对 `permessage-deflate` 的协商细节与 Rust 端兼容性未实测。
- multipart 附件当前无产出点（grep 已证实），但升级后可能变化。
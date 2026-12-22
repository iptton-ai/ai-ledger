//! DSH 服务契约网关（同源代理）。
//!
//! 账房网站（浏览器）与 DSH Host 不同源，而 DSH 的请求信任栅栏要求 Origin 与 Host 同 authority、
//! 拒绝 `sec-fetch-site: cross-site`，所以浏览器不能直接调 DSH。本模块让账房服务充当同源网关：
//!
//! * `POST /api/dsh/connect {url}`：用 DSH 启动时打印的入口地址（含 token）调 `GET /connect?token=…&interactions=answer`，
//!   换取 API Cookie（`dsh-auth-*`）。启动令牌是进程级、可重复使用的；Cookie 绑定 authority。
//! * `POST /api/dsh/rpc {method,args}`：封装 DSH 一元 RPC 信封 `{type:'client-request',rpcId,method,payload:{args}}`，
//!   转发到 `POST {origin}/api/<method>`，原样返回 `{type:'server-response',…}`。
//! * `GET /api/dsh/mux`：WebSocket 透传到 `ws://{authority}/api/remote.mux`（Remote 流多路复用：`$events`、
//!   `session/follow`、`session/control`…）。DSH 规定一个 API Peer 只能挂一条 mux，且 mux 断开会同步撤销该 Cookie，
//!   所以每次浏览器建连都重新 `/connect` 换新 Cookie；同一时刻只保留最新的一条浏览器连接（旧的以 4001 关闭）。
//!
//! 转发时把 Host 改写为 DSH 自身 authority、带 `Origin: <origin>`、透传 Cookie，不带任何 `sec-fetch-*`。
//! 契约出处：docs/research/dsh-contract-transport.md（@deepseek-ai/dsh@0.3.0-rc.4 源码逐行核对）。

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::RwLock;
use tokio::sync::{mpsc, watch, Mutex};

use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

use futures_util::{SinkExt, StreamExt};

use crate::AppState;

/// 浏览器侧单条消息上限（提示词里可带 base64 图片）。
const MAX_WS_MESSAGE: usize = 64 * 1024 * 1024;
/// 浏览器被更新的连接取代时的关闭码（网站据此不再自动重连）。
pub const CLOSE_SUPERSEDED: u16 = 4001;

type Upstream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Inner {
    origin: Option<String>,
    token: Option<String>,
    cookie: Option<String>,
    /// DSH 进程的工作目录（会话归属的目录）；网站只列这个目录下的会话，与 DSH 自己的侧栏一致。
    cwd: Option<String>,
    /// 当前是否有活着的浏览器 mux 连接（此时 Cookie 归该 Peer 所有，不能用 401 重连去换 Peer）。
    mux_open: bool,
}

pub struct DshGateway {
    http: reqwest::Client,
    inner: RwLock<Inner>,
    active: Mutex<Option<(mpsc::Sender<Message>, watch::Sender<bool>)>>,
}

impl DshGateway {
    pub fn new(initial_url: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(3))
            .build()
            .expect("reqwest client");
        let (origin, token) = match initial_url.and_then(|u| parse_launch_url(&u)) {
            Some((o, t)) => (Some(o), Some(t)),
            None => (None, None),
        };
        Self {
            http,
            inner: RwLock::new(Inner {
                origin,
                token,
                cookie: None,
                cwd: std::env::var("AI_LEDGER_DSH_CWD").ok().or_else(|| std::env::current_dir().ok().map(|p| p.display().to_string())),
                mux_open: false,
            }),
            active: Mutex::new(None),
        }
    }

    pub fn from_env() -> Self {
        Self::new(std::env::var("AI_LEDGER_DSH_URL").ok())
    }

    pub fn status(&self) -> Value {
        let g = self.inner.read().unwrap();
        json!({
            "configured": g.origin.is_some(),
            "connected": g.cookie.is_some(),
            "origin": g.origin,
            "cwd": g.cwd,
            "mux_open": g.mux_open,
        })
    }

    /// 记录入口地址并用启动令牌换取 API Cookie。`url` 为空时沿用已记录的地址。
    pub async fn connect(&self, url: Option<&str>, cwd: Option<&str>) -> Result<Value, String> {
        {
            let mut g = self.inner.write().unwrap();
            if let Some(cwd) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
                g.cwd = Some(cwd.to_string());
            }
            if let Some(url) = url.map(str::trim).filter(|s| !s.is_empty()) {
                let (origin, token) = parse_launch_url(url)
                    .ok_or_else(|| "DSH 地址无效：需要 http(s)://127.0.0.1:<端口>/…?token=…".to_string())?;
                if g.origin.as_deref() != Some(origin.as_str()) {
                    g.cookie = None;
                }
                g.origin = Some(origin);
                g.token = Some(token);
            }
        }
        self.reconnect().await?;
        let g = self.inner.read().unwrap();
        Ok(json!({ "ok": true, "origin": g.origin, "connected": g.cookie.is_some() }))
    }

    /// 调 `GET /connect` 换取新的 API Cookie（每次都新建 Peer；旧 Cookie 在其 mux 断开时才失效）。
    async fn reconnect(&self) -> Result<(), String> {
        let (origin, token) = {
            let g = self.inner.read().unwrap();
            (g.origin.clone(), g.token.clone())
        };
        let origin = origin.ok_or_else(|| "尚未配置 DSH 地址".to_string())?;
        let token = token.ok_or_else(|| "DSH 地址里没有 token".to_string())?;
        let res = self
            .http
            .get(format!("{}/connect", origin))
            .query(&[("token", token.as_str()), ("interactions", "answer")])
            .header("host", authority_of(&origin))
            .send()
            .await
            .map_err(|e| format!("连不上 DSH（{}）：{}", origin, e))?;
        let status = res.status();
        let cookie = res
            .headers()
            .get("set-cookie")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .map(|s| s.trim().to_string())
            .filter(|s| s.contains('='));
        if status.as_u16() != 302 && !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            return Err(format!(
                "DSH 拒绝了令牌（HTTP {}）{}。请重新启动 App 以获取新的入口地址。",
                status.as_u16(),
                if body.is_empty() { String::new() } else { format!("：{}", body.chars().take(200).collect::<String>()) }
            ));
        }
        let cookie = cookie.ok_or_else(|| "DSH 没有返回 API Cookie".to_string())?;
        self.inner.write().unwrap().cookie = Some(cookie);
        Ok(())
    }

    /// 一元 RPC：`method` 形如 `session/list`，`args` 是参数对象（端点若无参数则传 `{}`）。
    /// 返回 DSH 的 HTTP 状态码与响应信封；Cookie 失效（401/403）且没有 mux 在线时换新 Cookie 重试一次。
    pub async fn rpc(&self, method: &str, args: Value) -> Result<(u16, Value), String> {
        if !valid_endpoint(method) {
            return Err(format!("非法端点：{}", method));
        }
        let args = match args {
            Value::Object(_) => args,
            _ => json!({}),
        };
        let rpc_id = uuid::Uuid::new_v4().to_string();
        let body = json!({ "type": "client-request", "rpcId": rpc_id, "method": method, "payload": { "args": args } });
        let (origin, cookie) = {
            let g = self.inner.read().unwrap();
            (g.origin.clone(), g.cookie.clone())
        };
        let origin = origin.ok_or_else(|| "尚未配置 DSH 地址".to_string())?;
        let mut cookie = match cookie {
            Some(c) => c,
            None => {
                self.reconnect().await?;
                self.inner.read().unwrap().cookie.clone().unwrap_or_default()
            }
        };
        let mut attempts = 0;
        loop {
            attempts += 1;
            let res = self
                .http
                .post(format!("{}/api/{}", origin, method))
                .header("host", authority_of(&origin))
                .header("origin", &origin)
                .header("cookie", &cookie)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("连不上 DSH：{}", e))?;
            let status = res.status().as_u16();
            let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
            let bytes = res.bytes().await.map_err(|e| format!("读取 DSH 响应失败：{}", e))?;
            if (status == 401 || status == 403) && attempts == 1 {
                let mux_open = self.inner.read().unwrap().mux_open;
                if mux_open {
                    return Err("DSH 拒绝了请求（401/403），而对话流仍连着，不能换用新凭据".into());
                }
                self.reconnect().await?;
                cookie = self.inner.read().unwrap().cookie.clone().unwrap_or_default();
                continue;
            }
            if ctype.starts_with("multipart/") {
                return Err("DSH 返回了不支持的 multipart 响应".into());
            }
            let text = String::from_utf8_lossy(&bytes).to_string();
            let value: Value = serde_json::from_str(&text)
                .map_err(|_| format!("DSH 返回了非 JSON 响应（HTTP {}）：{}", status, text.chars().take(200).collect::<String>()))?;
            return Ok((status, value));
        }
    }

    /// 浏览器 mux 连接：换取新 Cookie → 连 DSH 的 `/api/remote.mux` → 双向透传帧。
    pub async fn mux(self: Arc<Self>, ws: WebSocket) {
        let (tx, mut rx) = mpsc::channel::<Message>(32);
        let (superseded_tx, mut superseded_rx) = watch::channel(false);
        let superseded = Arc::new(AtomicBool::new(false));
        let flag = superseded.clone();
        tokio::spawn(async move {
            while superseded_rx.changed().await.is_ok() {
                if *superseded_rx.borrow() {
                    flag.store(true, Ordering::SeqCst);
                    break;
                }
            }
        });
        let old = self.active.lock().await.replace((tx.clone(), superseded_tx.clone()));
        if let Some((old_tx, old_flag)) = old {
            let _ = old_flag.send(true);
            let _ = old_tx
                .send(Message::Close(Some(axum::extract::ws::CloseFrame { code: CLOSE_SUPERSEDED, reason: "已被新的连接取代".into() })))
                .await;
        }

        let mut ws = ws;
        match self.open_upstream().await {
            Ok(up) => {
                let _ = superseded_tx.send(false);
                self.pipe(&mut ws, up, &mut rx, &superseded).await;
            }
            Err(e) => {
                let _ = ws.send(Message::Close(Some(axum::extract::ws::CloseFrame { code: 4002, reason: e.into() }))).await;
            }
        }
        {
            let g = &mut *self.active.lock().await;
            if g.as_ref().map(|(t, _)| t.same_channel(&tx)).unwrap_or(false) {
                *g = None;
                // 只有当前连接自己收尾才清 mux_open；被新连接取代的旧连接不能清，
                // 否则后续 401 重试会轮换 Cookie（换新 Peer），与上游 WS 的 Peer 漂移，
                // $events/result 就会报 "identifies no active event stream"。
                self.inner.write().unwrap().mux_open = false;
            }
        }
    }

    async fn open_upstream(&self) -> Result<Upstream, String> {
        self.reconnect().await?;
        let (origin, cookie) = {
            let g = self.inner.read().unwrap();
            (g.origin.clone().unwrap_or_default(), g.cookie.clone().unwrap_or_default())
        };
        let authority = authority_of(&origin);
        // 不请求 permessage-deflate：帧一律明文文本，透传最简单。
        let request = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(format!("ws://{}/api/remote.mux", authority))
            .header("host", &authority)
            .header("origin", &origin)
            .header("cookie", &cookie)
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", generate_key())
            .body(())
            .map_err(|e| format!("构造 mux 请求失败：{}", e))?;
        let (stream, _resp) = tokio_tungstenite::connect_async(request).await.map_err(|e| format!("连不上 DSH 的 remote.mux：{}", e))?;
        self.inner.write().unwrap().mux_open = true;
        Ok(stream)
    }

    async fn pipe(&self, ws: &mut WebSocket, mut up: Upstream, rx: &mut mpsc::Receiver<Message>, superseded: &Arc<AtomicBool>) {
        loop {
            tokio::select! {
                biased;
                msg = rx.recv() => match msg {
                    Some(m) => { if ws.send(m).await.is_err() { break; } }
                    None => break,
                },
                msg = up.next() => match msg {
                    Some(Ok(WsMessage::Text(t))) => { if ws.send(Message::Text(t.to_string().into())).await.is_err() { break; } }
                    Some(Ok(WsMessage::Binary(b))) => { if ws.send(Message::Binary(b)).await.is_err() { break; } }
                    Some(Ok(WsMessage::Close(c))) => {
                        let frame = c.map(|f| axum::extract::ws::CloseFrame { code: u16::from(f.code), reason: f.reason.to_string().into() });
                        let _ = ws.send(Message::Close(Some(frame.unwrap_or_else(|| axum::extract::ws::CloseFrame { code: 1000, reason: "".into() })))).await;
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                },
                msg = ws.recv() => match msg {
                    Some(Ok(Message::Text(t))) => { if up.send(WsMessage::Text(t.to_string().into())).await.is_err() { break; } }
                    Some(Ok(Message::Binary(b))) => { if up.send(WsMessage::Binary(b)).await.is_err() { break; } }
                    Some(Ok(Message::Close(c))) => { let _ = up.send(WsMessage::Close(c.map(|f| close_frame(f.code, &f.reason)))).await; break; }   // c 已是 Option
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                },
                _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {
                    if superseded.load(Ordering::SeqCst) { let _ = up.send(WsMessage::Close(None)).await; break; }
                }
            }
        }
        let _ = up.close(None).await;
    }
}

fn close_frame(code: u16, reason: &str) -> CloseFrame {
    CloseFrame { code: CloseCode::from(code), reason: reason.to_string().into() }
}

/// `http://127.0.0.1:41790/?token=abc` → (`http://127.0.0.1:41790`, `abc`)。只接受回环地址。
pub fn parse_launch_url(url: &str) -> Option<(String, String)> {
    let u = reqwest::Url::parse(url).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u.host_str()?;
    let loopback = host == "localhost" || host == "[::1]" || host == "::1" || host.starts_with("127.");
    if !loopback {
        return None;
    }
    let token = u.query_pairs().find(|(k, _)| k == "token").map(|(_, v)| v.into_owned())?;
    if token.is_empty() {
        return None;
    }
    Some((format!("{}://{}", u.scheme(), u.authority()), token))
}

fn authority_of(origin: &str) -> String {
    origin.split("://").nth(1).unwrap_or(origin).to_string()
}

/// DSH 端点段规则：每段 `/^[A-Za-z0-9_$.-]+$/`，恰好两段。
fn valid_endpoint(method: &str) -> bool {
    let segs: Vec<&str> = method.split('/').collect();
    segs.len() == 2
        && segs.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_$.-".contains(&b)))
}

// ───────────────────────── HTTP handlers ─────────────────────────

pub async fn connect(State(state): State<AppState>, body: Option<axum::Json<Value>>) -> impl IntoResponse {
    let url = body.as_ref().and_then(|b| b.get("url")).and_then(|v| v.as_str());
    let cwd = body.as_ref().and_then(|b| b.get("cwd")).and_then(|v| v.as_str());
    match state.dsh.connect(url, cwd).await {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => (axum::http::StatusCode::BAD_GATEWAY, axum::Json(json!({ "ok": false, "error": e }))).into_response(),
    }
}

pub async fn status(State(state): State<AppState>) -> impl IntoResponse {
    axum::Json(state.dsh.status())
}

pub async fn rpc(State(state): State<AppState>, axum::Json(body): axum::Json<Value>) -> impl IntoResponse {
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or(json!({}));
    match state.dsh.rpc(method, args).await {
        Ok((status, value)) => (axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::OK), axum::Json(value)).into_response(),
        Err(e) => (axum::http::StatusCode::BAD_GATEWAY, axum::Json(json!({ "type": "server-response", "gatewayError": e }))).into_response(),
    }
}

/// 读 DSH 已存的附件（账房与 DSH 同机，直接读盘）。两种引用：
/// · `id=sha256:<64hex>&name=<文件名>` → `DSH_HOME/attachments/v1/files/<sha[:2]>/<sha>/<name>`；
/// · `path=<绝对路径>`（模型回复里的 markdown 图片/链接）→ 规范化后必须落在 `DSH_HOME/attachments/v1/` 之内。
pub async fn file(axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>) -> axum::response::Response {
    use axum::http::{header, StatusCode};
    let mut homes: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(h) = std::env::var("DSH_HOME") { homes.push(h.into()); }
    if let Ok(h) = std::env::var("HOME") { homes.push(std::path::Path::new(&h).join(".dsh")); }
    let mut cands: Vec<std::path::PathBuf> = Vec::new();
    let name: String;
    if let Some(path) = q.get("path") {
        let pb = std::path::PathBuf::from(path);
        if !pb.is_absolute() || path.contains('\0') { return (StatusCode::BAD_REQUEST, "absolute path required").into_response(); }
        let real = match tokio::fs::canonicalize(&pb).await { Ok(r) => r, Err(_) => return (StatusCode::NOT_FOUND, "attachment not found").into_response() };
        let mut ok = false;
        for h in &homes {
            if let Ok(root) = tokio::fs::canonicalize(h.join("attachments").join("v1")).await { if real.starts_with(&root) { ok = true; } }
        }
        if !ok { return (StatusCode::FORBIDDEN, "path outside attachment store").into_response(); }
        name = real.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
        cands.push(real);
    } else {
        let id = q.get("id").map(|s| s.as_str()).unwrap_or("");
        let nm = q.get("name").map(|s| s.as_str()).unwrap_or("");
        let sha = id.strip_prefix("sha256:").unwrap_or("");
        let name_ok = !nm.is_empty() && nm != "." && nm != ".." && !nm.contains(['/', '\\', '\0']);
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) || !name_ok {
            return (StatusCode::BAD_REQUEST, "bad attachment reference").into_response();
        }
        let sha = sha.to_ascii_lowercase();
        for h in &homes { cands.push(h.join("attachments").join("v1").join("files").join(&sha[..2]).join(&sha).join(nm)); }
        name = nm.to_string();
    }
    for p in cands {
        if let Ok(bytes) = tokio::fs::read(&p).await {
            let ext = std::path::Path::new(&name).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            let (mut ctype, mut inline) = match ext.as_str() {
                "pdf" => ("application/pdf", true),
                "png" => ("image/png", true),
                "jpg" | "jpeg" => ("image/jpeg", true),
                "gif" => ("image/gif", true),
                "webp" => ("image/webp", true),
                "txt" | "md" | "log" | "csv" | "xml" | "json" | "yml" | "yaml" => ("text/plain; charset=utf-8", true),
                _ => ("application/octet-stream", false),
            };
            if ext.is_empty() || ctype == "application/octet-stream" {
                // 无扩展名的内容寻址图片对象：按魔数识别
                if bytes.starts_with(&[0x89, b'P', b'N', b'G']) { ctype = "image/png"; inline = true; }
                else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) { ctype = "image/jpeg"; inline = true; }
                else if bytes.starts_with(b"GIF8") { ctype = "image/gif"; inline = true; }
                else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { ctype = "image/webp"; inline = true; }
                else if bytes.starts_with(b"%PDF") { ctype = "application/pdf"; inline = true; }
            }
            let enc: String = name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{:02X}", b) }).collect();
            let disp = format!("{}; filename*=UTF-8''{}", if inline { "inline" } else { "attachment" }, enc);
            return (
                [(header::CONTENT_TYPE, ctype.to_string()), (header::CONTENT_DISPOSITION, disp), (header::HeaderName::from_static("x-content-type-options"), "nosniff".to_string()), (header::HeaderName::from_static("content-security-policy"), "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:".to_string())],
                bytes,
            ).into_response();
        }
    }
    (StatusCode::NOT_FOUND, "attachment not found").into_response()
}

pub async fn mux(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> impl IntoResponse {
    upgrade
        .max_frame_size(MAX_WS_MESSAGE)
        .max_message_size(MAX_WS_MESSAGE)
        .on_upgrade(move |ws| {
            let g = state.dsh.clone();
            async move { g.mux(ws).await }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_launch_url_accepts_loopback_with_token() {
        let (origin, token) = parse_launch_url("http://127.0.0.1:41790/?token=abc.123").unwrap();
        assert_eq!(origin, "http://127.0.0.1:41790");
        assert_eq!(token, "abc.123");
        assert_eq!(parse_launch_url("http://localhost:3080/?token=t#/x").unwrap().1, "t");
        assert!(parse_launch_url("http://localhost:3080/").is_none(), "没有 token 不接受");
        assert!(parse_launch_url("http://example.com:3080/?token=t").is_none(), "非回环地址不接受");
        assert!(parse_launch_url("file:///tmp/x?token=t").is_none());
    }

    #[test]
    fn valid_endpoint_follows_dsh_rules() {
        assert!(valid_endpoint("session/list"));
        assert!(valid_endpoint("$events/result"));
        assert!(valid_endpoint("skills/list"));
        assert!(!valid_endpoint("session"));
        assert!(!valid_endpoint("a/b/c"));
        assert!(!valid_endpoint("session/../x"));
        assert!(!valid_endpoint("session/"));
        assert!(!valid_endpoint(""));
    }

    #[test]
    fn authority_of_strips_scheme() {
        assert_eq!(authority_of("http://127.0.0.1:41790"), "127.0.0.1:41790");
    }
}

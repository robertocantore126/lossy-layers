//! Image generation: ComfyUI, reached through this process.
//!
//! The window cannot talk to ComfyUI itself. Unless ComfyUI is started with its
//! CORS option it refuses any request whose Origin is not its own address, and
//! that covers the WebSocket too. A request from Rust carries no Origin, so the
//! page goes through the token-guarded loopback endpoint instead and ComfyUI
//! needs no special setup.
//!
//! Only the handful of ComfyUI routes generation needs are forwarded. The
//! WebSocket is held here, and the page long-polls `/comfy/events` for it.

use std::collections::VecDeque;
use std::net::TcpStream;
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

use tungstenite::{stream::MaybeTlsStream, Message, WebSocket};

/// Where ComfyUI listens. Comfy Desktop moves to the next free port when its
/// usual one is taken; the older desktop build uses 8000.
const PORTS: [u16; 11] = [8188, 8189, 8190, 8191, 8192, 8193, 8194, 8195, 8196, 8197, 8000];
/// A long poll waits this long. The page checks ComfyUI's history in between,
/// so a lost socket message cannot strand a finished image.
const POLL: Duration = Duration::from_secs(3);
const MAX_QUEUED: usize = 512;
/// A generated image over this is not one this feature asked for.
const MAX_BODY: u64 = 256 * 1024 * 1024;

/// What goes back to the page.
pub struct Reply {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl Reply {
    fn json(status: u16, body: String) -> Self {
        Reply { status, content_type: "application/json".into(), body: body.into_bytes() }
    }
    fn fail(status: u16, message: &str) -> Self {
        Self::json(status, serde_json::json!({ "error": message }).to_string())
    }
}

enum Event {
    Text(String),
    Preview { content_type: &'static str, bytes: Vec<u8> },
}

#[derive(Default)]
struct Inner {
    live: bool,
    port: u16,
    events: VecDeque<Event>,
}

/// The socket's messages, waiting for the page's next poll.
#[derive(Default)]
struct Hub {
    inner: Mutex<Inner>,
    ready: Condvar,
}

fn hub() -> &'static Hub {
    static HUB: OnceLock<Hub> = OnceLock::new();
    HUB.get_or_init(Hub::default)
}

/// One id for the life of the process: ComfyUI sends a prompt's progress only
/// to the client that queued it, and a reloaded page must keep receiving it.
fn client_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| format!("lossy-layers-{}", std::process::id()))
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(timeout))
        .build()
        .into()
}

/// A port is ComfyUI only if it answers like ComfyUI: 8000 is a popular port.
fn is_comfy(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/system_stats");
    let Ok(mut response) = agent(Duration::from_millis(1500)).get(&url).call() else { return false };
    response.status().as_u16() == 200
        && response.body_mut().read_to_string().map(|s| s.contains("comfyui_version")).unwrap_or(false)
}

fn find_port() -> Option<u16> {
    let known = hub().inner.lock().unwrap().port;
    if known != 0 && is_comfy(known) {
        return Some(known);
    }
    // All at once: on Windows a refused loopback connection takes over a second.
    let answers: Vec<bool> = std::thread::scope(|scope| {
        let probes: Vec<_> = PORTS.iter().map(|&p| scope.spawn(move || is_comfy(p))).collect();
        probes.into_iter().map(|probe| probe.join().unwrap_or(false)).collect()
    });
    PORTS.into_iter().zip(answers).find(|&(_, found)| found).map(|(port, _)| port)
}

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

/// Connected before this returns, so a prompt queued right after cannot run
/// ahead of the socket that reports it.
fn ensure_socket(port: u16) -> Result<(), String> {
    if hub().inner.lock().unwrap().live {
        return Ok(());
    }
    let url = format!("ws://127.0.0.1:{port}/ws?clientId={}", client_id());
    let (socket, _) = tungstenite::connect(url.as_str()).map_err(|e| format!("{url}: {e}"))?;
    {
        let mut inner = hub().inner.lock().unwrap();
        inner.live = true;
        inner.port = port;
        inner.events.clear();
    }
    std::thread::Builder::new()
        .name("comfy-socket".into())
        .spawn(move || read_socket(socket))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn read_socket(mut socket: Socket) {
    while let Ok(message) = socket.read() {
        match message {
            Message::Text(text) => push(Event::Text(text)),
            Message::Binary(bytes) => {
                if let Some(preview) = parse_preview(bytes) {
                    push(preview);
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    let mut inner = hub().inner.lock().unwrap();
    inner.live = false;
    inner.events.push_back(Event::Text(r#"{"type":"lossy_socket_closed","data":{}}"#.into()));
    hub().ready.notify_all();
}

/// ComfyUI's binary frame: u32 event (1 = preview), u32 format (1 = JPEG, 2 = PNG), image.
fn parse_preview(bytes: Vec<u8>) -> Option<Event> {
    if bytes.len() <= 8 || bytes[..4] != 1u32.to_be_bytes() {
        return None;
    }
    let content_type = match u32::from_be_bytes(bytes[4..8].try_into().ok()?) {
        1 => "image/jpeg",
        2 => "image/png",
        _ => return None,
    };
    Some(Event::Preview { content_type, bytes: bytes[8..].to_vec() })
}

fn push(event: Event) {
    let mut inner = hub().inner.lock().unwrap();
    // Only the newest preview matters to a page that fell behind.
    if matches!(event, Event::Preview { .. }) {
        inner.events.retain(|e| !matches!(e, Event::Preview { .. }));
    }
    if inner.events.len() >= MAX_QUEUED {
        inner.events.pop_front();
    }
    inner.events.push_back(event);
    hub().ready.notify_all();
}

fn next_event() -> Reply {
    let (mut inner, _) = hub()
        .ready
        .wait_timeout_while(hub().inner.lock().unwrap(), POLL, |i| i.events.is_empty())
        .unwrap();
    match inner.events.pop_front() {
        Some(Event::Text(text)) => Reply::json(200, text),
        Some(Event::Preview { content_type, bytes }) => Reply { status: 200, content_type: content_type.into(), body: bytes },
        // A normal answer rather than 204, which tiny_http's reply breaks in the webview.
        None => Reply::json(200, r#"{"type":"lossy_idle","data":{}}"#.into()),
    }
}

fn status() -> Reply {
    let Some(port) = find_port() else {
        return Reply::json(200, serde_json::json!({ "connected": false }).to_string());
    };
    match ensure_socket(port) {
        Ok(()) => Reply::json(200, serde_json::json!({ "connected": true, "port": port, "clientId": client_id() }).to_string()),
        Err(e) => Reply::json(200, serde_json::json!({ "connected": false, "error": e }).to_string()),
    }
}

fn forwarded(op: &str, post: bool) -> bool {
    if post {
        matches!(op, "prompt" | "interrupt" | "queue" | "upload/image")
    } else {
        op == "view" || op.starts_with("object_info/") || op.starts_with("history/")
    }
}

fn forward(port: u16, op: &str, query: &str, post: bool, content_type: Option<String>, body: Vec<u8>) -> Result<Reply, String> {
    let url = if query.is_empty() {
        format!("http://127.0.0.1:{port}/{op}")
    } else {
        format!("http://127.0.0.1:{port}/{op}?{query}")
    };
    let client = agent(Duration::from_secs(120));
    let sent = if post {
        let request = client.post(&url);
        match content_type {
            Some(c) => request.content_type(c).send(&body[..]),
            None => request.send(&body[..]),
        }
    } else {
        client.get(&url).call()
    };
    let mut response = sent.map_err(|e| format!("{url}: {e}"))?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let body = response.body_mut().with_config().limit(MAX_BODY).read_to_vec().map_err(|e| e.to_string())?;
    Ok(Reply { status, content_type, body })
}

/// One `/comfy/<op>` request from the page, already past the token check.
pub fn handle(op: &str, query: &str, post: bool, content_type: Option<String>, body: Vec<u8>) -> Reply {
    match op {
        "status" => return status(),
        "events" => {
            // ComfyUI may have restarted since the last poll.
            if !hub().inner.lock().unwrap().live {
                if let Some(port) = find_port() {
                    let _ = ensure_socket(port);
                }
            }
            return next_event();
        }
        _ => {}
    }
    if !forwarded(op, post) {
        return Reply::fail(403, "that ComfyUI route is not available here");
    }
    let Some(port) = find_port() else {
        return Reply::fail(502, "ComfyUI is not running");
    };
    forward(port, op, query, post, content_type, body).unwrap_or_else(|e| Reply::fail(502, &e))
}

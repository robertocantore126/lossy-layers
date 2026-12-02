//! ONNX Runtime for the app's models: files on disk, sessions, runs.
//!
//! Tensors cross as raw bytes in one layout, both ways (see `decode` and
//! `encode`), over a loopback HTTP endpoint (see `endpoint` for why not IPC).
//!
//! A run can keep its outputs here instead of sending them back (`stash`),
//! and a later run can take them as inputs (`from`). SAM's image embeddings
//! are 16 MB and every prompt reads them; kept here, a prompt sends a few
//! points and gets three small masks back. CascadePSP's passes hand each
//! other feature maps of tens of MB the same way.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use ort::session::{Session, SessionInputValue};
use ort::value::Tensor;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// A tensor as it crosses the bridge or waits in the stash.
#[derive(Clone)]
enum Data {
    F32(Vec<f32>),
    I64(Vec<i64>),
}

#[derive(Clone)]
struct Named {
    name: String,
    shape: Vec<i64>,
    data: Data,
}

/// How many runs' kept outputs are held at once: SAM's embeddings (a warm-up
/// and a real encode can overlap) and CascadePSP's trunk and mid, with room.
const STASH_SIZE: usize = 6;

#[derive(Default)]
pub struct State {
    sessions: Mutex<HashMap<String, Arc<Mutex<Session>>>>,
    stash: Mutex<VecDeque<(String, Vec<Named>)>>,
    /// One run at a time across every model. They share one GPU, and two
    /// models on it at once were each slower than both in turn (measured in
    /// the browser: 1.8 s each against 0.45 s + 0.2 s).
    gpu: Mutex<()>,
}

#[derive(Serialize)]
pub struct SessionInfo {
    inputs: Vec<String>,
    outputs: Vec<String>,
}

#[derive(Clone, Serialize)]
struct Progress {
    dir: String,
    name: String,
    loaded: u64,
    total: u64,
}

// ------------------------------------------------------------------ runtime

static RUNTIME: OnceLock<Result<PathBuf, String>> = OnceLock::new();

fn lib_name() -> &'static str {
    if cfg!(windows) {
        "onnxruntime.dll"
    } else if cfg!(target_os = "macos") {
        "libonnxruntime.dylib"
    } else {
        "libonnxruntime.so"
    }
}

/// Where ONNX Runtime is: `LOSSY_ORT_DYLIB`, beside the executable, the app's
/// own runtime folder, then Fotox's models folder, whose DirectML build runs
/// the same models. Not the system search path: on this PC it finds CPU-only
/// copies first (ComfyUI's, Windows ML's), and a CPU runtime is the slowness
/// this process exists to avoid.
fn find_runtime(app: &AppHandle) -> Option<PathBuf> {
    let env = std::env::var_os("LOSSY_ORT_DYLIB").map(PathBuf::from);
    let beside = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join(lib_name())));
    let own = app.path().app_local_data_dir().ok().map(|d| d.join("runtime").join(lib_name()));
    let fotox = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Fotox").join("models").join(lib_name()));
    [env, beside, own, fotox].into_iter().flatten().find(|p| p.is_file())
}

fn runtime(app: &AppHandle) -> Result<PathBuf, String> {
    RUNTIME
        .get_or_init(|| {
            let path = find_runtime(app).ok_or_else(|| {
                format!("{} was not found (set LOSSY_ORT_DYLIB, or put the DirectML build in the app's runtime folder)", lib_name())
            })?;
            ort::init_from(&path).map_err(|e| e.to_string())?.with_name("lossy-layers").commit();
            Ok(path)
        })
        .clone()
}

fn models_dir(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '.' { c } else { '_' }).collect();
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("models").join(safe);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// A file name the app gave, kept to one plain component of the model folder.
fn file_in(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let plain = Path::new(name).file_name().and_then(|n| n.to_str()).filter(|n| *n == name);
    plain.map(|n| dir.join(n)).ok_or_else(|| format!("{name} is not a plain file name"))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ----------------------------------------------------------------- commands

/// The runtime's path and the tensor endpoint, or why there is none: the
/// app's test for "go native".
#[tauri::command]
pub async fn ort_status(app: AppHandle) -> Result<Endpoint, String> {
    blocking(move || {
        runtime(&app)?;
        endpoint(&app)
    })
    .await
}

/// Download `url` into model folder `dir` as `name`, unless it is there.
#[tauri::command]
pub async fn ort_fetch(app: AppHandle, dir: String, name: String, url: String) -> Result<(), String> {
    blocking(move || {
        let path = file_in(&models_dir(&app, &dir)?, &name)?;
        if path.is_file() {
            return Ok(());
        }
        let response = ureq::get(&url).call().map_err(|e| format!("{url}: {e}"))?;
        let total = response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        // Written beside the target and renamed at the end, so an interrupted
        // download is never mistaken for a model on the next start.
        let part = path.with_extension("part");
        let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut reader = response.into_body().into_reader();
        let mut buf = vec![0u8; 1 << 20];
        let (mut loaded, mut told) = (0u64, 0u64);
        loop {
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            loaded += n as u64;
            if loaded - told >= 4 << 20 || loaded == total {
                told = loaded;
                let _ = app.emit("ort-progress", Progress { dir: dir.clone(), name: name.clone(), loaded, total });
            }
        }
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&part, &path).map_err(|e| e.to_string())
    })
    .await
}

/// Store `bytes` as `name` in model folder `dir`: for models the app
/// assembles itself (CascadePSP's graphs and their external data).
fn put(app: &AppHandle, dir: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let path = file_in(&models_dir(app, dir)?, name)?;
    if path.is_file() && std::fs::metadata(&path).map(|m| m.len() as usize == bytes.len()).unwrap_or(false) {
        return Ok(());
    }
    let part = path.with_extension("part");
    std::fs::write(&part, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&part, &path).map_err(|e| e.to_string())
}

/// Load `main` from model folder `dir` as session `key` (once). `fuse` asks
/// for DirectML's graph fusion, which is faster where a model fits with it;
/// a model that will not load fused is loaded without it.
#[tauri::command]
pub async fn ort_load(app: AppHandle, dir: String, key: String, main: String, fuse: Option<bool>) -> Result<SessionInfo, String> {
    blocking(move || {
        runtime(&app)?;
        let state = app.state::<State>();
        let existing = state.sessions.lock().unwrap().get(&key).cloned();
        let session = match existing {
            Some(s) => s,
            None => {
                let path = file_in(&models_dir(&app, &dir)?, &main)?;
                let opened = if fuse == Some(true) { open(&path, true).or_else(|_| open(&path, false)) } else { open(&path, false) };
                let session = Arc::new(Mutex::new(opened?));
                state.sessions.lock().unwrap().insert(key, session.clone());
                session
            }
        };
        let s = session.lock().unwrap();
        Ok(SessionInfo {
            inputs: s.inputs().iter().map(|o| o.name().to_owned()).collect(),
            outputs: s.outputs().iter().map(|o| o.name().to_owned()).collect(),
        })
    })
    .await
}

/// DirectML where the runtime has it, the CPU otherwise, with the settings
/// Fotox found DirectML needs: no memory pattern, sequential execution, and,
/// unless `fuse`, no graph fusion (it ran out of memory on BiRefNet at 1024²
/// on a 3060).
fn open(path: &Path, fuse: bool) -> Result<Session, String> {
    let err = |e: ort::Error<ort::session::builder::SessionBuilder>| e.to_string();
    let mut builder = Session::builder().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let providers = {
        use ort::ep::ExecutionProvider;
        let dml = ort::ep::DirectML::default();
        if std::env::var_os("LOSSY_AI_CPU").is_none() && dml.is_available().unwrap_or(false) {
            builder = builder
                .with_memory_pattern(false)
                .map_err(err)?
                .with_parallel_execution(false)
                .map_err(err)?
                .with_config_entry("ep.dml.disable_graph_fusion", if fuse { "0" } else { "1" })
                .map_err(err)?;
            vec![dml.build(), ort::ep::CPU::default().build()]
        } else {
            vec![ort::ep::CPU::default().build()]
        }
    };
    #[cfg(not(windows))]
    let providers = vec![ort::ep::CPU::default().build()];
    builder = builder.with_execution_providers(providers).map_err(err)?;
    builder.commit_from_file(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Run session `key` on the tensors in `bytes`, plus the tensors of every
/// stash named in `from` (comma-separated) that the session takes. With
/// `stash`, the outputs are kept under that name and only those named in
/// `send` (comma-separated) come back; without, all of them come back.
fn run_request(app: &AppHandle, key: &str, stash_as: Option<&str>, from: Option<&str>, send: Option<&str>, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let state = app.state::<State>();
    let session = state.sessions.lock().unwrap().get(key).cloned().ok_or_else(|| format!("{key} is not loaded"))?;
    let mut inputs = decode(bytes)?;
    for name in from.into_iter().flat_map(|f| f.split(',')).filter(|n| !n.is_empty()) {
        let mut stash = state.stash.lock().unwrap();
        let at = stash.iter().position(|(k, _)| k == name).ok_or_else(|| format!("{name} is no longer kept"))?;
        // Used now, so it is the last to go: the worker keeps the pictures it
        // reads most recently, and this has to keep the same ones.
        let kept = stash.remove(at).unwrap();
        inputs.extend(kept.1.iter().cloned());
        stash.push_back(kept);
    }
    let t0 = std::time::Instant::now();
    let outputs = {
        let _gpu = state.gpu.lock().unwrap();
        let mut s = session.lock().unwrap();
        run(&mut s, inputs)?
    };
    if std::env::var_os("LOSSY_ORT_TRACE").is_some() {
        eprintln!("[ort] {key}: {} KB in, run {} ms", bytes.len() / 1024, t0.elapsed().as_millis());
    }
    match stash_as {
        Some(name) => {
            let wanted: Vec<&str> = send.map(|s| s.split(',').collect()).unwrap_or_default();
            let sent: Vec<Named> = outputs.iter().filter(|t| wanted.contains(&t.name.as_str())).cloned().collect();
            let mut stash = state.stash.lock().unwrap();
            stash.retain(|(k, _)| k != name);
            stash.push_back((name.to_owned(), outputs));
            while stash.len() > STASH_SIZE {
                stash.pop_front();
            }
            Ok(encode(&sent))
        }
        None => Ok(encode(&outputs)),
    }
}

// --------------------------------------------------------------- transport

/// Where the tensor endpoint listens, and the token every request carries.
#[derive(Clone, Serialize)]
pub struct Endpoint {
    runtime: String,
    pub url: String,
    pub token: String,
}

static ENDPOINT: OnceLock<Result<Endpoint, String>> = OnceLock::new();

/// Tensors and model files go over loopback HTTP rather than Tauri's IPC,
/// which carried 75 MB/s here (12 MB in 160 ms, 40 MB in 600 ms): more than
/// the models themselves took. A worker can also `fetch` it directly, where
/// IPC had to go through the main thread.
///
/// It listens on 127.0.0.1 only, and answers only requests carrying the token
/// the app was handed through IPC, so no other page or program can run it.
pub(crate) fn endpoint(app: &AppHandle) -> Result<Endpoint, String> {
    ENDPOINT
        .get_or_init(|| {
            // The endpoint also carries file bytes, which need no ONNX Runtime:
            // `ort_status` checks the runtime itself before handing it out.
            let runtime = runtime(app).map(|p| p.display().to_string()).unwrap_or_default();
            let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
            let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("the tensor endpoint has no port")?;
            let token = token();
            let (app, expected) = (app.clone(), token.clone());
            std::thread::Builder::new()
                .name("ort-endpoint".into())
                .spawn(move || {
                    for request in server.incoming_requests() {
                        let (app, expected) = (app.clone(), expected.clone());
                        // A thread per request: the lanes' models run one at a
                        // time on the GPU anyway (`State::gpu`), but reading a
                        // request must not wait for another's run.
                        std::thread::spawn(move || serve(&app, &expected, request));
                    }
                })
                .map_err(|e| e.to_string())?;
            Ok(Endpoint { runtime, url: format!("http://127.0.0.1:{port}"), token })
        })
        .clone()
}

/// 128 bits from the OS's hash seeds: no crypto crate for one secret.
fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let part = || {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.finish()
    };
    format!("{:016x}{:016x}", part(), part())
}

fn serve(app: &AppHandle, expected: &str, mut request: tiny_http::Request) {
    let cors = |r: tiny_http::Response<std::io::Cursor<Vec<u8>>>| {
        r.with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Origin", "*").unwrap())
            .with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Headers", "*").unwrap())
            .with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Methods", "POST, OPTIONS").unwrap())
            .with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Private-Network", "true").unwrap())
            .with_header(tiny_http::Header::from_bytes("Access-Control-Max-Age", "86400").unwrap())
    };
    if *request.method() == tiny_http::Method::Options {
        let _ = request.respond(cors(tiny_http::Response::from_data(Vec::new())));
        return;
    }
    let url = request.url().to_owned();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let param = |name: &str| -> Option<String> {
        query.split('&').find_map(|kv| kv.split_once('=').filter(|(k, _)| *k == name).map(|(_, v)| unescape(v)))
    };
    let supplied_token = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Lossy-Token"))
        .map(|h| h.value.as_str().to_owned())
        .or_else(|| param("token"));
    if let Some(op) = path.strip_prefix("/comfy/") {
        if supplied_token.as_deref() != Some(expected) {
            let _ = request.respond(cors(tiny_http::Response::from_data(b"forbidden".to_vec()).with_status_code(403)));
            return;
        }
        let mut body = Vec::with_capacity(request.body_length().unwrap_or(0));
        if request.as_reader().read_to_end(&mut body).is_err() {
            return;
        }
        let post = *request.method() == tiny_http::Method::Post;
        let content_type = request.headers().iter().find(|h| h.field.equiv("Content-Type")).map(|h| h.value.as_str().to_owned());
        let forwarded = query.split('&').filter(|kv| !kv.starts_with("token=")).collect::<Vec<_>>().join("&");
        let reply = crate::comfy::handle(op, &forwarded, post, content_type, body);
        let response = tiny_http::Response::from_data(reply.body).with_status_code(reply.status);
        let response = match tiny_http::Header::from_bytes("Content-Type", reply.content_type.as_bytes()) {
            Ok(header) => response.with_header(header),
            Err(()) => response,
        };
        let _ = request.respond(cors(response));
        return;
    }
    let answer = (|| -> Result<Vec<u8>, String> {
        if supplied_token.as_deref() != Some(expected) {
            return Err("forbidden".into());
        }
        let t0 = std::time::Instant::now();
        let mut bytes = Vec::with_capacity(request.body_length().unwrap_or(0));
        request.as_reader().read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if std::env::var_os("LOSSY_ORT_TRACE").is_some() {
            eprintln!("[ort] {path}: read {} KB in {} ms", bytes.len() / 1024, t0.elapsed().as_millis());
        }
        let need = |name: &str| param(name).ok_or_else(|| format!("{name} is missing"));
        match path {
            "/run" => run_request(app, &need("key")?, param("stash").as_deref(), param("from").as_deref(), param("send").as_deref(), &bytes),
            "/put" => put(app, &need("dir")?, &need("name")?, &bytes).map(|()| Vec::new()),
            // Files the person chose in the native pickers, by opaque id.
            "/file/read" => crate::files::read(
                &app.state::<crate::files::Files>(),
                &need("id")?,
                param("at").and_then(|v| v.parse().ok()).unwrap_or(0),
                param("len").and_then(|v| v.parse().ok()),
            ),
            "/file/stat" => crate::files::stat(&app.state::<crate::files::Files>(), &need("id")?),
            "/file/begin" => crate::files::begin(
                &app.state::<crate::files::Files>(),
                &need("id")?,
                param("keep").as_deref() == Some("1"),
            ),
            "/file/write" => crate::files::write_at(
                &app.state::<crate::files::Files>(),
                &need("id")?,
                param("at").and_then(|v| v.parse().ok()).unwrap_or(0),
                &bytes,
            ),
            "/file/truncate" => crate::files::truncate(
                &app.state::<crate::files::Files>(),
                &need("id")?,
                need("size")?.parse().map_err(|_| "size is not a number".to_string())?,
            ),
            "/file/commit" => crate::files::commit(&app.state::<crate::files::Files>(), &need("id")?),
            "/file/abort" => crate::files::abort(&app.state::<crate::files::Files>(), &need("id")?),
            _ => Err(format!("{path} is not a thing here")),
        }
    })();
    let response = match answer {
        Ok(out) => tiny_http::Response::from_data(out),
        Err(e) => tiny_http::Response::from_data(e.into_bytes()).with_status_code(500),
    };
    let _ = request.respond(cors(response));
}

/// Percent-decoding for the query values the app sends (names and keys).
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn run(session: &mut Session, inputs: Vec<Named>) -> Result<Vec<Named>, String> {
    let wanted: Vec<String> = session.inputs().iter().map(|o| o.name().to_owned()).collect();
    let mut values: Vec<(Cow<'_, str>, SessionInputValue<'_>)> = Vec::with_capacity(wanted.len());
    for name in &wanted {
        let t = inputs.iter().find(|t| &t.name == name).ok_or_else(|| format!("input {name} is missing"))?;
        let shape: Vec<usize> = t.shape.iter().map(|d| (*d).max(0) as usize).collect();
        let value: SessionInputValue<'_> = match &t.data {
            Data::F32(v) => Tensor::from_array((shape, v.clone().into_boxed_slice())).map_err(|e| e.to_string())?.into(),
            Data::I64(v) => Tensor::from_array((shape, v.clone().into_boxed_slice())).map_err(|e| e.to_string())?.into(),
        };
        values.push((Cow::Owned(name.clone()), value));
    }
    let names: Vec<String> = session.outputs().iter().map(|o| o.name().to_owned()).collect();
    let outputs = session.run(values).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        let (shape, data) = outputs[name.as_str()].try_extract_tensor::<f32>().map_err(|e| format!("output {name}: {e}"))?;
        out.push(Named { name, shape: shape.iter().copied().collect(), data: Data::F32(data.to_vec()) });
    }
    Ok(out)
}

// ------------------------------------------------------------------- wire

// Little-endian, each tensor:
//   u32 name length, name (UTF-8), u8 type (0 f32, 1 i64, 2 u8-for-f32), u8 rank,
//   zero padding to a multiple of 8 from the start of the message,
//   rank × i64 dims, then the elements, padded to a multiple of 8.
// Type 2 (app to here only) puts f32 scale[C] and f32 bias[C] before its
// bytes, C being dims[1]: each element is byte × scale + bias of its channel.
// after a u32 tensor count. The padding keeps every element array aligned, so
// the app reads it as a typed array view without copying.

fn pad(buf: &mut Vec<u8>) {
    while buf.len() % 8 != 0 {
        buf.push(0);
    }
}

fn encode(tensors: &[Named]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(tensors.len() as u32).to_le_bytes());
    for t in tensors {
        buf.extend_from_slice(&(t.name.len() as u32).to_le_bytes());
        buf.extend_from_slice(t.name.as_bytes());
        buf.push(match t.data {
            Data::F32(_) => 0,
            Data::I64(_) => 1,
        });
        buf.push(t.shape.len() as u8);
        pad(&mut buf);
        for d in &t.shape {
            buf.extend_from_slice(&d.to_le_bytes());
        }
        match &t.data {
            Data::F32(v) => v.iter().for_each(|x| buf.extend_from_slice(&x.to_le_bytes())),
            Data::I64(v) => v.iter().for_each(|x| buf.extend_from_slice(&x.to_le_bytes())),
        }
        pad(&mut buf);
    }
    buf
}

fn decode(bytes: &[u8]) -> Result<Vec<Named>, String> {
    let mut at = 0usize;
    let get = |at: &mut usize, n: usize| -> Result<&[u8], String> {
        let s = bytes.get(*at..*at + n).ok_or("the tensor message is cut short")?;
        *at += n;
        Ok(s)
    };
    let align = |at: &mut usize| *at = (*at + 7) / 8 * 8;
    let count = u32::from_le_bytes(get(&mut at, 4)?.try_into().unwrap()) as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let len = u32::from_le_bytes(get(&mut at, 4)?.try_into().unwrap()) as usize;
        let name = String::from_utf8(get(&mut at, len)?.to_vec()).map_err(|e| e.to_string())?;
        let kind = get(&mut at, 1)?[0];
        let rank = get(&mut at, 1)?[0] as usize;
        align(&mut at);
        let mut shape = Vec::with_capacity(rank);
        for _ in 0..rank {
            shape.push(i64::from_le_bytes(get(&mut at, 8)?.try_into().unwrap()));
        }
        let n: usize = shape.iter().map(|d| (*d).max(0) as usize).product();
        let data = match kind {
            0 => Data::F32(get(&mut at, n * 4)?.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()),
            1 => Data::I64(get(&mut at, n * 8)?.chunks_exact(8).map(|c| i64::from_le_bytes(c.try_into().unwrap())).collect()),
            2 => {
                // Bytes standing for float32 by a per-channel affine map on
                // axis 1: a normalised picture whose values all came from
                // 8-bit pixels, at a quarter of the size (the app checks that
                // the map is exact before sending it this way).
                let channels = *shape.get(1).ok_or("a type-2 tensor needs a channel axis")? as usize;
                let floats = |b: &[u8]| b.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect::<Vec<_>>();
                let scale = floats(get(&mut at, channels * 4)?);
                let bias = floats(get(&mut at, channels * 4)?);
                let plane = n / channels.max(1) / (shape[0].max(1) as usize);
                let raw = get(&mut at, n)?;
                Data::F32(raw.iter().enumerate().map(|(i, &q)| { let c = (i / plane) % channels; q as f32 * scale[c] + bias[c] }).collect())
            }
            k => return Err(format!("tensor type {k} is not supported")),
        };
        align(&mut at);
        out.push(Named { name, shape, data });
    }
    Ok(out)
}

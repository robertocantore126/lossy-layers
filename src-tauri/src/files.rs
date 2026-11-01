//! Files on the desktop: the native pickers, and the bytes on disk.
//!
//! The page never sends a path. A picker returns an opaque id, Rust keeps the
//! path, and only ids that came out of a picker can be read or written — so a
//! script in the window cannot reach a file the person did not choose.
//!
//! Bytes travel over the loopback endpoint the tensors already use, rather
//! than Tauri's IPC, which carried 75 MB/s here. A write goes to a temporary
//! file beside the destination, is synced, and only then replaces it: a save
//! that fails halfway leaves the previous file intact, the same guarantee the
//! browser's file handle gives.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

/// A write in progress: the temporary file, where it will land, and its handle.
struct Pending {
    temp: PathBuf,
    dest: PathBuf,
    file: File,
}

/// The paths chosen so far, and the writes in flight.
#[derive(Default)]
pub struct Files {
    next: AtomicU64,
    chosen: Mutex<HashMap<String, PathBuf>>,
    open: Mutex<HashMap<String, Pending>>,
    /// Read handles kept open per id: a project read range by range would
    /// otherwise open the file once per request. Dropped before a commit
    /// replaces the file, or it would keep reading the old one.
    readers: Mutex<HashMap<String, File>>,
}

impl Files {
    fn remember(&self, path: PathBuf) -> String {
        let id = format!("f{}", self.next.fetch_add(1, Ordering::Relaxed));
        self.chosen.lock().unwrap().insert(id.clone(), path);
        id
    }

    fn path(&self, id: &str) -> Result<PathBuf, String> {
        self.chosen
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "that file was not chosen here".to_string())
    }
}

/// What the page gets to know about a chosen file.
#[derive(Serialize)]
pub struct Chosen {
    id: String,
    name: String,
    size: u64,
}

/// Where the bytes go, for the page that only has an id.
#[derive(Serialize)]
pub struct Access {
    pub url: String,
    pub token: String,
}

fn describe(files: &Files, path: PathBuf) -> Chosen {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Chosen { id: files.remember(path), name, size }
}

/// The temporary file sits beside its destination, so the rename stays on one
/// volume and is therefore atomic.
fn temp_beside(dest: &Path) -> Result<PathBuf, String> {
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("{dest:?} has no file name"))?;
    Ok(dest.with_file_name(format!(".{name}.saving")))
}

/// Run a dialog's callback without blocking the thread that owns the window.
async fn picked<T: Send + 'static>(
    f: impl FnOnce(std::sync::mpsc::Sender<T>) + Send + 'static,
) -> Result<Option<T>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    f(tx);
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok())
        .await
        .map_err(|e| e.to_string())
}

// ----------------------------------------------------------------- commands

/// The loopback endpoint's address and token, for the page's file requests.
#[tauri::command]
pub async fn file_status(app: AppHandle) -> Result<Access, String> {
    let e = crate::ort_service::endpoint(&app)?;
    Ok(Access { url: e.url, token: e.token })
}

/// Open: the native picker, one entry per chosen file.
#[tauri::command]
pub async fn file_open_pick(app: AppHandle) -> Result<Vec<Chosen>, String> {
    let dialog = app.dialog().file();
    let chosen = picked(move |tx| {
        dialog
            .add_filter(
                "Projects and images",
                &["lossy", "json", "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "js", "mjs"],
            )
            .pick_files(move |paths| {
                let _ = tx.send(paths.map(|p| p.into_iter().map(|f| f.to_string()).collect::<Vec<_>>()));
            });
    })
    .await?
    .flatten()
    .unwrap_or_default();
    let files = app.state::<Files>();
    Ok(chosen.into_iter().map(|p| describe(&files, PathBuf::from(p))).collect())
}

/// Save As: the native picker, and the one path it may write from now on.
#[tauri::command]
pub async fn file_save_pick(app: AppHandle, suggested: String) -> Result<Option<Chosen>, String> {
    let dialog = app.dialog().file();
    let chosen = picked(move |tx| {
        dialog
            .set_file_name(suggested)
            .add_filter("Lossy Layers project", &["lossy"])
            .save_file(move |path| {
                let _ = tx.send(path.map(|p| p.to_string()));
            });
    })
    .await?
    .flatten();
    Ok(chosen.map(|p| describe(&app.state::<Files>(), PathBuf::from(p))))
}

// ---------------------------------------------------------------- transport

/// `/file/read`: a slice of a chosen file, or all of it.
pub fn read(files: &Files, id: &str, at: u64, len: Option<u64>) -> Result<Vec<u8>, String> {
    let path = files.path(id)?;
    let mut readers = files.readers.lock().unwrap();
    if !readers.contains_key(id) {
        let file = File::open(&path).map_err(|e| format!("{path:?}: {e}"))?;
        readers.insert(id.to_string(), file);
    }
    let file = readers.get_mut(id).ok_or_else(|| "no reader".to_string())?;
    let total = file.metadata().map_err(|e| e.to_string())?.len();
    let start = at.min(total);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let want = len.map(|l| l.min(total - start)).unwrap_or(total - start) as usize;
    let mut buf = vec![0u8; want];
    let mut read = 0;
    while read < want {
        let n = file.read(&mut buf[read..]).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        read += n;
    }
    buf.truncate(read);
    Ok(buf)
}

/// `/file/stat`: size and modification time, so the page can check a file
/// without reading it. JSON: `{"size":…,"modified":…}` in milliseconds.
pub fn stat(files: &Files, id: &str) -> Result<Vec<u8>, String> {
    let path = files.path(id)?;
    let meta = std::fs::metadata(&path).map_err(|e| format!("{path:?}: {e}"))?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(serde_json::json!({ "size": meta.len(), "modified": modified }).to_string().into_bytes())
}

/// `/file/begin`: open the temporary file, optionally carrying the old bytes
/// over so an incremental save can keep the pages it is not rewriting.
pub fn begin(files: &Files, id: &str, keep: bool) -> Result<Vec<u8>, String> {
    let dest = files.path(id)?;
    let temp = temp_beside(&dest)?;
    if keep {
        std::fs::copy(&dest, &temp).map_err(|e| format!("{dest:?}: {e}"))?;
    } else {
        File::create(&temp).map_err(|e| format!("{temp:?}: {e}"))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&temp)
        .map_err(|e| format!("{temp:?}: {e}"))?;
    files.open.lock().unwrap().insert(id.to_string(), Pending { temp, dest, file });
    Ok(Vec::new())
}

/// `/file/write`: one chunk at its offset, in the temporary file.
pub fn write_at(files: &Files, id: &str, at: u64, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut open = files.open.lock().unwrap();
    let pending = open.get_mut(id).ok_or_else(|| "no write in progress".to_string())?;
    pending.file.seek(SeekFrom::Start(at)).map_err(|e| e.to_string())?;
    pending.file.write_all(bytes).map_err(|e| e.to_string())?;
    Ok(Vec::new())
}

/// `/file/truncate`: the file ends here, whatever was there before.
pub fn truncate(files: &Files, id: &str, size: u64) -> Result<Vec<u8>, String> {
    let mut open = files.open.lock().unwrap();
    let pending = open.get_mut(id).ok_or_else(|| "no write in progress".to_string())?;
    pending.file.set_len(size).map_err(|e| e.to_string())?;
    Ok(Vec::new())
}

/// `/file/commit`: sync, close, then swap the temporary file in.
pub fn commit(files: &Files, id: &str) -> Result<Vec<u8>, String> {
    let pending = files
        .open
        .lock()
        .unwrap()
        .remove(id)
        .ok_or_else(|| "no write in progress".to_string())?;
    pending.file.sync_all().map_err(|e| e.to_string())?;
    drop(pending.file);
    files.readers.lock().unwrap().remove(id);
    std::fs::rename(&pending.temp, &pending.dest).map_err(|e| format!("{:?}: {e}", pending.dest))?;
    Ok(Vec::new())
}

/// `/file/abort`: throw the temporary file away and leave the old one alone.
pub fn abort(files: &Files, id: &str) -> Result<Vec<u8>, String> {
    let pending = files.open.lock().unwrap().remove(id);
    if let Some(pending) = pending {
        drop(pending.file);
        let _ = std::fs::remove_file(&pending.temp);
    }
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder per test, so nothing is shared between them.
    fn folder() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lossy-files-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_destination_changes_only_on_commit() {
        let dir = folder();
        let dest = dir.join("a.lossy");
        std::fs::write(&dest, b"old").unwrap();
        let files = Files::default();
        let id = files.remember(dest.clone());
        begin(&files, &id, false).unwrap();
        write_at(&files, &id, 0, b"new-and-longer").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"old", "the old file is untouched while writing");
        commit(&files, &id).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new-and-longer");
        assert!(!temp_beside(&dest).unwrap().exists(), "the temporary file is gone");
    }

    #[test]
    fn a_kept_reader_sees_the_committed_file() {
        let dir = folder();
        let dest = dir.join("r.lossy");
        std::fs::write(&dest, b"old bytes").unwrap();
        let files = Files::default();
        let id = files.remember(dest.clone());
        assert_eq!(read(&files, &id, 4, Some(5)).unwrap(), b"bytes");
        begin(&files, &id, false).unwrap();
        write_at(&files, &id, 0, b"new").unwrap();
        commit(&files, &id).unwrap();
        assert_eq!(read(&files, &id, 0, None).unwrap(), b"new", "the reader opened before the commit is not reused");
        let s: serde_json::Value = serde_json::from_slice(&stat(&files, &id).unwrap()).unwrap();
        assert_eq!(s["size"], 3);
    }

    #[test]
    fn abort_leaves_the_old_file_alone() {
        let dir = folder();
        let dest = dir.join("b.lossy");
        std::fs::write(&dest, b"keep me").unwrap();
        let files = Files::default();
        let id = files.remember(dest.clone());
        begin(&files, &id, false).unwrap();
        write_at(&files, &id, 0, b"half a wri").unwrap();
        abort(&files, &id).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"keep me");
        assert!(!temp_beside(&dest).unwrap().exists());
    }

    #[test]
    fn an_incremental_save_keeps_the_bytes_before_its_offset() {
        let dir = folder();
        let dest = dir.join("c.lossy");
        std::fs::write(&dest, b"01234567").unwrap();
        let files = Files::default();
        let id = files.remember(dest.clone());
        begin(&files, &id, true).unwrap();
        write_at(&files, &id, 4, b"ab").unwrap();
        truncate(&files, &id, 8).unwrap();
        commit(&files, &id).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"0123ab67");
    }

    #[test]
    fn an_id_that_was_never_chosen_reaches_nothing() {
        let files = Files::default();
        assert!(read(&files, "f99", 0, None).is_err());
        assert!(begin(&files, "f99", false).is_err());
        assert!(write_at(&files, "f99", 0, b"x").is_err());
        assert!(commit(&files, "f99").is_err());
    }
}

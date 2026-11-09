/**
 * Real files, where the browser allows them: the File System Access API.
 *
 * With it, Open hands back a handle along with the file, and Save writes to
 * that same file again instead of downloading a copy. Chromium browsers have
 * it on a normal page. Elsewhere — Firefox, Safari, a sandboxed frame like
 * the Artifact host — the pickers are missing or refuse, and every function
 * here says so ('unsupported'), so the caller falls back to the file input
 * and to downloads.
 *
 * A handle's write is atomic: the browser writes a temporary file and swaps
 * it in on close, so a save that fails halfway leaves the old file intact.
 *
 * In the desktop window the work goes through Rust instead: the native dialog
 * picks the path and the bytes travel over the app's loopback endpoint. The
 * page never sends a path of its own, only the id Rust gave it, so it cannot
 * read or write a file the person did not choose. The shape handed back is
 * the same as the browser's, so the rest of the app does not know the
 * difference — `writeTo` and its checks run unchanged on both.
 */

import { validateProject } from './lossyFile';
import { tracer } from '../core/trace';
import { LazyBytes, type Bytes } from './bytes';
import type { InputFile } from './files';

interface PermissionDescriptor { mode: 'read' | 'readwrite' }

/** The parts of the API this app uses, which the DOM typings lack. */
interface HandleWithPermissions extends FileSystemFileHandle {
  queryPermission?(d: PermissionDescriptor): Promise<PermissionState>;
  requestPermission?(d: PermissionDescriptor): Promise<PermissionState>;
}

interface PickerType { description: string; accept: Record<string, string[]> }

interface PickerWindow {
  showOpenFilePicker?(o: { multiple?: boolean; types?: PickerType[]; id?: string }): Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?(o: { suggestedName?: string; types?: PickerType[]; id?: string }): Promise<FileSystemFileHandle>;
}

const picker = (): PickerWindow => window as unknown as PickerWindow;

const PROJECT_TYPE: PickerType = { description: 'Lossy Layers project', accept: { 'application/x-lossy-layers': ['.lossy'] } };
const OPEN_TYPES: PickerType[] = [
  {
    description: 'Projects and images',
    accept: {
      'application/x-lossy-layers': ['.lossy'],
      'application/json': ['.json'],
      'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif'],
    },
  },
  { description: 'Plugins', accept: { 'text/javascript': ['.js', '.mjs'] } },
];

// ------------------------------------------------------------------ desktop

/**
 * Reached through `__TAURI_INTERNALS__` rather than `@tauri-apps/api`, as the
 * segmenter's native path does: the app also ships as one HTML file for the
 * browser, where that package would be dead weight.
 */
interface Internals { invoke<T>(cmd: string, args?: unknown): Promise<T> }

const internals = (): Internals | null =>
  (globalThis as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__ ?? null;

/** What Rust knows about a chosen file: an opaque id, never a path. */
interface DesktopFile { id: string; name: string; size: number }

/** The desktop handle, marked so the browser paths can tell it apart. */
interface DesktopMarker { __lossyDesktop: string }

let endpoint: { url: string; token: string } | null | undefined;

/** The loopback endpoint the desktop app opens for file bytes and tensors. */
export async function desktopEndpoint(): Promise<{ url: string; token: string } | null> {
  if (endpoint !== undefined) return endpoint;
  const t = internals();
  endpoint = null;
  if (t) {
    try {
      endpoint = await t.invoke<{ url: string; token: string }>('file_status');
    } catch (e) {
      console.warn(`[files] the desktop file endpoint is unavailable: ${String(e)}`);
    }
  }
  return endpoint;
}

/** One request to the endpoint; the token identifies the app, not the file. */
async function fileCall(path: string, params: Record<string, string | number>, body?: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const e = await desktopEndpoint();
  if (!e) throw new Error('The desktop file endpoint is unavailable.');
  const query = new URLSearchParams({ token: e.token });
  for (const [k, v] of Object.entries(params)) query.set(k, String(v));
  const response = await fetch(`${e.url}${path}?${query}`, {
    method: 'POST',
    body: body ? body.slice().buffer : undefined,
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) throw new Error(new TextDecoder().decode(bytes) || `The file request failed (${response.status}).`);
  return bytes;
}

/** A chosen file, wearing the browser handle's shape. */
function desktopHandle(f: DesktopFile): FileSystemFileHandle {
  const handle = {
    kind: 'file' as const,
    name: f.name,
    __lossyDesktop: f.id,
    /**
     * Every byte, read from disk. Opening does not call this — it reads ranges
     * through `desktopBytes` — but the handle's shape wants it, and a caller
     * that truly needs the whole file can still ask.
     */
    async getFile(): Promise<File> {
      const bytes = await fileCall('/file/read', { id: f.id });
      return new File([bytes.buffer as ArrayBuffer], f.name, { lastModified: 0 });
    },
    /**
     * Rust writes a temporary file beside the destination and renames it on
     * close, which is the same atomic swap the browser's handle gives us.
     */
    async createWritable(options?: { keepExistingData?: boolean }) {
      const id = f.id;
      await fileCall('/file/begin', { id, keep: options?.keepExistingData ? 1 : 0 });
      let at = 0;
      let done = false;
      return {
        async seek(position: number): Promise<void> { at = position; },
        async write(chunk: Blob | Uint8Array): Promise<void> {
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(await chunk.arrayBuffer());
          await fileCall('/file/write', { id, at }, bytes);
          at += bytes.byteLength;
        },
        async truncate(size: number): Promise<void> { await fileCall('/file/truncate', { id, size }); },
        async close(): Promise<void> {
          if (done) return;
          done = true;
          await fileCall('/file/commit', { id });
        },
        async abort(): Promise<void> {
          if (done) return;
          done = true;
          await fileCall('/file/abort', { id }).catch(() => undefined);
        },
      };
    },
  };
  return handle as unknown as FileSystemFileHandle;
}

/**
 * A chosen desktop file as a reader rather than a copy: opening asks for the
 * header, the footer, the manifest and the thumbnail, and each tile when it is
 * shown. The whole file crosses the loopback only for a save that composes a
 * new pack around it (see `wholeAsBlob`).
 */
function desktopBytes(f: DesktopFile): Bytes {
  return new LazyBytes(f.name, f.size, (at, len) => fileCall('/file/read', { id: f.id, at, len }));
}

/** Files Rust's picker returned, or null when this is not the desktop app. */
async function desktopFiles(cmd: string, args?: unknown): Promise<DesktopFile[] | null> {
  const t = internals();
  if (!t || !await desktopEndpoint()) return null;
  // The native picker blocks until the person chooses, so this span is the
  // real cost of Open on the desktop: dialog time included, because that is
  // what the person waits for. Nobody had measured this path.
  const end = tracer.begin(`native ${cmd}`, 'io');
  try {
    return await t.invoke<DesktopFile[]>(cmd, args) ?? [];
  } catch (e) {
    console.warn(`[files] ${cmd} failed, falling back to the browser picker: ${String(e)}`);
    return null;
  } finally { end(); }
}

const isDesktop = (handle: FileSystemFileHandle): handle is FileSystemFileHandle & DesktopMarker =>
  (handle as unknown as Partial<DesktopMarker>).__lossyDesktop !== undefined;

/**
 * Size and modification time without the bytes. A browser `getFile()` is a
 * lazy reference, but the desktop one reads the whole file over the loopback,
 * so a check that only wants the size asks Rust instead.
 */
export async function fileInfo(handle: FileSystemFileHandle): Promise<{ size: number; lastModified: number }> {
  if (isDesktop(handle)) {
    const s = JSON.parse(new TextDecoder().decode(await fileCall('/file/stat', { id: handle.__lossyDesktop }))) as { size: number; modified: number };
    return { size: s.size, lastModified: s.modified };
  }
  const f = await handle.getFile();
  return { size: f.size, lastModified: f.lastModified };
}

/** `len` bytes from `at`; on the desktop only those bytes cross the loopback. */
async function readAt(handle: FileSystemFileHandle, at: number, len: number): Promise<Uint8Array> {
  if (isDesktop(handle)) return fileCall('/file/read', { id: handle.__lossyDesktop, at, len });
  return new Uint8Array(await (await handle.getFile()).slice(at, at + len).arrayBuffer());
}

export interface PickedFile {
  /** The name and the bytes; the bytes may be read by range. */
  file: InputFile;
  handle: FileSystemFileHandle | null;
}

function cancelled(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

/** Files chosen in the open picker, [] when cancelled. */
export async function pickOpen(): Promise<PickedFile[] | 'unsupported'> {
  const chosen = await desktopFiles('file_open_pick');
  if (chosen) {
    const out: PickedFile[] = [];
    for (const f of chosen) {
      out.push({ file: { name: f.name, type: '', size: f.size, bytes: desktopBytes(f) }, handle: desktopHandle(f) });
    }
    return out;
  }
  const show = picker().showOpenFilePicker;
  if (!show) return 'unsupported';
  try {
    const handles = await show.call(window, { multiple: true, types: OPEN_TYPES, id: 'lossy-open' });
    return Promise.all(handles.map(async (handle) => {
      const file = await handle.getFile();
      return { file: { name: file.name, type: file.type, size: file.size, bytes: file }, handle };
    }));
  } catch (e) {
    return cancelled(e) ? [] : 'unsupported';
  }
}

/** Where to save, chosen in the save picker; null when cancelled. */
export async function pickSave(suggestedName: string): Promise<FileSystemFileHandle | null | 'unsupported'> {
  // Rust answers with one file or null (`Option<Chosen>`), not a list: read
  // as a list, the chosen file had no `length` and every Save As on the
  // desktop was taken for a cancel, silently.
  const chosen = await desktopFiles('file_save_pick', { suggested: suggestedName }) as DesktopFile[] | DesktopFile | null;
  if (chosen) {
    const one = Array.isArray(chosen) ? chosen[0] : chosen;
    return one ? desktopHandle(one) : null;
  }
  const show = picker().showSaveFilePicker;
  if (!show) return 'unsupported';
  try {
    return await show.call(window, { suggestedName, types: [PROJECT_TYPE], id: 'lossy-save' });
  } catch (e) {
    if (cancelled(e)) return null;
    if (e instanceof DOMException && e.name === 'SecurityError') return 'unsupported';
    throw e;
  }
}

/**
 * Asks for write access to a handle that came from Open. Must run while the
 * keypress or click that asked for the save still counts as a user gesture,
 * so before any slow work.
 */
export async function canWrite(handle: FileSystemFileHandle): Promise<boolean> {
  // A desktop handle is a path the person already picked in a native dialog.
  if (isDesktop(handle)) return true;
  const h = handle as HandleWithPermissions;
  try {
    if (!h.queryPermission || !h.requestPermission) return true;
    if (await h.queryPermission({ mode: 'readwrite' }) === 'granted') return true;
    return await h.requestPermission({ mode: 'readwrite' }) === 'granted';
  } catch {
    return false;
  }
}

export async function writeTo(handle: FileSystemFileHandle, blob: Blob, appendAt?: number,
  onProgress?: (fraction: number, phase: string) => void): Promise<File> {
  onProgress?.(0, 'Checking project');
  await validateProject(blob, f => onProgress?.(f * .2, 'Checking project'));
  // Hash bounded blocks before replacing the source file: File-backed Blob slices
  // can become unreadable once the old file is atomically replaced.
  const blockSize = 1024 * 1024, hashes: string[] = [];
  const hash = async (bytes: ArrayBuffer): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  };
  for (let at = 0; at < blob.size; at += blockSize) {
    hashes.push(await hash(await blob.slice(at, at + blockSize).arrayBuffer()));
    onProgress?.(.2 + .1 * Math.min(1, (at + blockSize) / blob.size), 'Preparing verification');
  }
  if (appendAt !== undefined) {
    const current = await fileInfo(handle);
    if (current.size !== appendAt) throw new Error('The project changed on disk; use Save As.');
    const oldFooter = await readAt(handle, appendAt - 24, 24);
    const expected = new Uint8Array(await blob.slice(appendAt - 24, appendAt).arrayBuffer());
    if (!oldFooter.every((v, i) => v === expected[i])) throw new Error('The project changed on disk; use Save As.');
  }
  const w = await handle.createWritable({ keepExistingData: appendAt !== undefined });
  try {
    const start = appendAt ?? 0;
    if (appendAt !== undefined) await w.seek(start);
    for (let at = start; at < blob.size; at += blockSize) {
      await w.write(blob.slice(at, Math.min(blob.size, at + blockSize)));
      onProgress?.(.3 + .45 * Math.min(1, (at + blockSize - start) / (blob.size - start)), 'Writing file');
    }
    await w.truncate(blob.size);
    onProgress?.(.75, 'Committing file');
    await w.close();
  } catch (e) {
    await w.abort().catch(() => undefined);
    throw e;
  }
  // On the desktop the read-back goes block by block, and what comes back is
  // the blob itself: it holds the bytes just verified on disk, where a
  // `getFile()` would be a second in-memory copy of the whole project.
  const desktop = isDesktop(handle);
  const file = desktop ? null : await handle.getFile();
  const size = file ? file.size : (await fileInfo(handle)).size;
  if (size !== blob.size) throw new Error('Saved file verification failed: wrong file size. The document remains unsaved.');
  for (let i = 0; i < hashes.length; i++) {
    const at = i * blockSize, len = Math.min(blockSize, blob.size - at);
    const bytes = file ? await file.slice(at, at + len).arrayBuffer() : (await readAt(handle, at, len)).slice().buffer;
    if (await hash(bytes) !== hashes[i]) {
      throw new Error('Saved file verification failed: data mismatch. The document remains unsaved.');
    }
    onProgress?.(.75 + .25 * (i + 1) / hashes.length, 'Verifying saved file');
  }
  return file ?? new File([blob], handle.name, { lastModified: Date.now() });
}

/**
 * The handles behind a drop, one per dropped file, null where the browser
 * gives none. Must be called inside the drop event: the items die with it.
 */
export function dropHandles(dt: DataTransfer | null): Promise<(FileSystemFileHandle | null)[]> {
  if (!dt) return Promise.resolve([]);
  const items = Array.from(dt.items).filter((i) => i.kind === 'file');
  return Promise.all(items.map(async (item) => {
    const get = (item as DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle;
    if (!get) return null;
    try {
      const h = await get.call(item);
      return h && h.kind === 'file' ? h as FileSystemFileHandle : null;
    } catch {
      return null;
    }
  }));
}

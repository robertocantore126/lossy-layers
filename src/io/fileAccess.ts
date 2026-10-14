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
 */

import { validateProject } from './lossyFile';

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

export interface PickedFile {
  file: File;
  handle: FileSystemFileHandle | null;
}

function cancelled(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

/** Files chosen in the open picker, [] when cancelled. */
export async function pickOpen(): Promise<PickedFile[] | 'unsupported'> {
  const show = picker().showOpenFilePicker;
  if (!show) return 'unsupported';
  try {
    const handles = await show.call(window, { multiple: true, types: OPEN_TYPES, id: 'lossy-open' });
    return Promise.all(handles.map(async (handle) => ({ file: await handle.getFile(), handle })));
  } catch (e) {
    return cancelled(e) ? [] : 'unsupported';
  }
}

/** Where to save, chosen in the save picker; null when cancelled. */
export async function pickSave(suggestedName: string): Promise<FileSystemFileHandle | null | 'unsupported'> {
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
    const current = await handle.getFile();
    if (current.size !== appendAt) throw new Error('The project changed on disk; use Save As.');
    const oldFooter = new Uint8Array(await current.slice(-24).arrayBuffer());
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
  const file = await handle.getFile();
  if (file.size !== blob.size) throw new Error('Saved file verification failed: wrong file size. The document remains unsaved.');
  for (let i = 0; i < hashes.length; i++) {
    if (await hash(await file.slice(i * blockSize, (i + 1) * blockSize).arrayBuffer()) !== hashes[i]) {
      throw new Error('Saved file verification failed: data mismatch. The document remains unsaved.');
    }
    onProgress?.(.75 + .25 * (i + 1) / hashes.length, 'Verifying saved file');
  }
  return file;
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

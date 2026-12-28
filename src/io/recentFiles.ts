/**
 * Recent files persisted in IndexedDB using File System Access handles.
 *
 * Browser `FileSystemFileHandle` objects are structured-cloneable in IndexedDB,
 * so clicking a recent entry on the startup panel can request read permission
 * and reopen the file immediately without navigating the OS file picker again.
 */

const DB_NAME = 'lossy-recent-files';
const STORE_NAME = 'recent';
const DB_VERSION = 1;
const MAX_RECENT = 12;

export interface RecentFileEntry {
  key: string;
  name: string;
  size?: number;
  openedAt: number;
  handle?: FileSystemFileHandle;
}

interface HandleWithPermissions extends FileSystemFileHandle {
  queryPermission?(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

function isDesktopHandle(handle: FileSystemFileHandle | null | undefined): boolean {
  return !!handle && (handle as unknown as { __lossyDesktop?: unknown }).__lossyDesktop !== undefined;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function listRecentFiles(): Promise<RecentFileEntry[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as RecentFileEntry[] | undefined) ?? [];
        rows.sort((a, b) => b.openedAt - a.openedAt);
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function recordRecentFile(
  name: string,
  handle: FileSystemFileHandle | null,
  size?: number,
): Promise<void> {
  if (!name || !handle || isDesktopHandle(handle)) return;
  const db = await openDb();
  if (!db) return;
  let fileSize = size;
  if (fileSize === undefined) {
    try { fileSize = (await handle.getFile()).size; } catch { /* ignore */ }
  }
  const existing = await listRecentFiles();
  let key: string | null = null;
  for (const row of existing) {
    if (row.handle) {
      try {
        if (await row.handle.isSameEntry(handle)) { key = row.key; break; }
      } catch { /* ignore */ }
    }
  }
  if (!key) {
    key = existing.some((r) => r.key === name) ? `${name}#${crypto.randomUUID()}` : name;
  }
  const entry: RecentFileEntry = { key, name, size: fileSize, openedAt: Date.now(), handle };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(entry);
      const keep = existing.filter((r) => r.key !== key);
      while (keep.length >= MAX_RECENT) {
        const drop = keep.pop();
        if (drop) store.delete(drop.key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removeRecentFile(key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearRecentFiles(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Request read permission (must be called from a click handler) and read the file. */
export async function openRecentHandle(
  entry: RecentFileEntry,
): Promise<{ file: File; handle: FileSystemFileHandle } | null> {
  const h = entry.handle as HandleWithPermissions | undefined;
  if (!h) return null;
  try {
    const q = await h.queryPermission?.({ mode: 'read' });
    if (q !== 'granted') {
      const r = await h.requestPermission?.({ mode: 'read' });
      if (r && r !== 'granted') return null;
    }
    const file = await h.getFile();
    return { file, handle: h };
  } catch {
    return null;
  }
}

import { flag } from '../core/flags';
import type { Notebook } from '../core/types';
import { wholeAsBlob } from './bytes';
import { readNotebook, validateProject, writeNotebookBytes } from './lossyFile';

const PACK_FILE = 'lossy-autosave.lossy';
const PACK_TMP_FILE = 'lossy-autosave.tmp.lossy';
const META_FILE = 'lossy-autosave-meta.json';

export interface RecoveryMeta {
  docName: string;
  savedAt: number;
  pages: number;
  size: number;
}

export function recoveryAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

/**
 * Write an isolated full `.lossy` recovery snapshot to OPFS.
 * Never mutates live `packContexts`, never throws, and returns null if OPFS is unavailable.
 */
export async function writeRecoverySnapshot(notebook: Notebook, docName: string): Promise<RecoveryMeta | null> {
  if (!recoveryAvailable()) return null;
  try {
    // Part 11.3 backgroundIo: skip forcing deferred tiles during autosave if any are still uncomputed.
    if (flag('backgroundIo')) {
      for (const page of notebook.pages) {
        for (const l of page.layers) {
          if (l.surface) {
            for (const t of l.surface.tiles.values()) {
              if (t.recipe && !t.hot && t.wasmId === undefined && t.solid === undefined) return null;
            }
          }
        }
      }
    }
    const pack = await writeNotebookBytes(notebook, { isolated: true, deferCommit: true });
    if (!flag('backgroundIo')) await validateProject(pack);
    const root = await navigator.storage.getDirectory();
    // Write to a temporary file first so the last complete copy stays intact until finished.
    const targetName = flag('backgroundIo') ? PACK_TMP_FILE : PACK_FILE;
    const packHandle = await root.getFileHandle(targetName, { create: true });
    const w = await packHandle.createWritable();
    try {
      await w.write(await wholeAsBlob(pack));
      await w.close();
    } catch (e) {
      await w.abort().catch(() => undefined);
      throw e;
    }
    if (flag('backgroundIo')) {
      const finalHandle = await root.getFileHandle(PACK_FILE, { create: true });
      const fw = await finalHandle.createWritable();
      try {
        await fw.write(await (await packHandle.getFile()).arrayBuffer());
        await fw.close();
      } catch (e) {
        await fw.abort().catch(() => undefined);
        throw e;
      }
      await root.removeEntry(PACK_TMP_FILE).catch(() => {});
    }
    const meta: RecoveryMeta = {
      docName: docName || 'Untitled',
      savedAt: Date.now(),
      pages: Math.max(1, notebook.pages.length),
      size: pack.size,
    };
    const metaHandle = await root.getFileHandle(META_FILE, { create: true });
    const mw = await metaHandle.createWritable();
    try {
      await mw.write(JSON.stringify(meta));
      await mw.close();
    } catch (e) {
      await mw.abort().catch(() => undefined);
      throw e;
    }
    return meta;
  } catch {
    return null;
  }
}

export async function readRecoveryMeta(): Promise<RecoveryMeta | null> {
  if (!recoveryAvailable()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const metaHandle = await root.getFileHandle(META_FILE);
    const raw = JSON.parse(await (await metaHandle.getFile()).text()) as Partial<RecoveryMeta>;
    if (!raw || typeof raw.docName !== 'string' || typeof raw.savedAt !== 'number'
      || typeof raw.pages !== 'number' || typeof raw.size !== 'number' || raw.size <= 0) {
      return null;
    }
    const packHandle = await root.getFileHandle(PACK_FILE);
    const packFile = await packHandle.getFile();
    if (packFile.size !== raw.size) return null;
    return { docName: raw.docName, savedAt: raw.savedAt, pages: raw.pages, size: raw.size };
  } catch {
    return null;
  }
}

export async function loadRecoveryNotebook(): Promise<{ meta: RecoveryMeta; notebook: Notebook } | null> {
  const meta = await readRecoveryMeta();
  if (!meta) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const packHandle = await root.getFileHandle(PACK_FILE);
    const packFile = await packHandle.getFile();
    await validateProject(packFile);
    const notebook = await readNotebook(packFile);
    return { meta, notebook };
  } catch {
    return null;
  }
}

export async function clearRecoverySnapshot(): Promise<void> {
  if (!recoveryAvailable()) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(META_FILE).catch(() => {});
    await root.removeEntry(PACK_FILE).catch(() => {});
  } catch {
    // Ignore cleanup errors.
  }
}

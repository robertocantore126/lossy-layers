import { MAX_IMPORT } from '../core/store';
import type { Store } from '../core/store';
import type { DocState, Notebook } from '../core/types';
import { tracer } from '../core/trace';
import { isLossyFile, readNotebook } from './lossyFile';
import { deserialize, ProjectError } from './project';
import { LazyBytes, wholeAsBlob, type Bytes } from './bytes';

export const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif';

/**
 * A file the app was asked to open: what it is called, and where its bytes are.
 *
 * Not a `File`. In the desktop window a project is read from disk a range at a
 * time, so a picked file is a name and a size with a reader behind it (see
 * `LazyBytes`); opening one costs its manifest, not its pixels. A dropped,
 * pasted or `<input>`-chosen file carries its `File` as those bytes, and a
 * `File` is already a lazy reference in the browser, so nothing is copied
 * there either.
 */
export interface InputFile {
  name: string;
  type: string;
  size: number;
  bytes: Bytes;
}

/** Dropped, pasted or chosen in the file input: these are whole Files. */
export function toInputFiles(files: readonly File[]): InputFile[] {
  return files.map((f) => ({ name: f.name, type: f.type, size: f.size, bytes: f }));
}

/**
 * The file as a real `File`, for the few callers that need one: a plugin read
 * as text, an image handed to the decoder. A range-read file is fetched whole
 * here, once, at the point where it is actually needed.
 */
export async function asFile(f: InputFile): Promise<File> {
  const bytes = f.bytes;
  if (bytes instanceof File) return bytes;
  return new File([await wholeAsBlob(bytes)], f.name, { type: f.type });
}

function isImage(f: InputFile): boolean {
  return /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|avif|ico|svg)$/i.test(f.name);
}

export function isProject(f: { name: string; type: string }): boolean {
  // Any .json: a second download of a legacy project is "untitled.lossy (2).json",
  // and a dropped file need not carry a MIME type. The reader sniffs the content.
  return /\.(lossy|json)$/i.test(f.name) || f.type === 'application/json';
}

/** The document name a project file stands for: "untitled.lossy (2).json" is "untitled". */
export function projectName(f: { name: string }): string {
  return f.name.replace(/\.(lossy|json)$/i, '').replace(/\.lossy( \(\d+\))?$/i, '') || 'Untitled';
}

/** Whether a project file is the legacy JSON kind, which Save must not overwrite with the binary format. */
export function isLegacyProject(f: { name: string }): boolean {
  return !/\.lossy$/i.test(f.name);
}

/**
 * A project file of either format: the `.lossy` container, or legacy JSON.
 *
 * Takes the picked file, or bytes on their own — a Blob built in memory is
 * already a whole, lazy reference, and a test or a plugin can hand one over.
 */
export async function openNotebookFile(input: InputFile | Blob): Promise<Notebook> {
  const bytes = input instanceof Blob ? input : input.bytes;
  if (input.size === 0) throw new ProjectError('That project is empty (0 bytes). Open another saved copy; this file contains no document data.');
  // The desktop reads its ranges over a loopback, so how many it asked for and
  // how many bytes came back is the difference between opening a project and
  // downloading it. Nothing measured this path before.
  const end = tracer.begin('project read', 'io', { name: input instanceof Blob ? 'blob' : input.name, size: bytes.size });
  try {
    if (await isLossyFile(bytes)) return await readNotebook(bytes);
    // A legacy JSON project is one string, so it is read whole whatever the source.
    return { pages: [await deserialize(await (await wholeAsBlob(bytes)).text())], active: 0 };
  } finally {
    end(bytes instanceof LazyBytes ? { ranges: bytes.reads, rangeBytes: bytes.readBytes } : { whole: true });
  }
}

export async function openProjectFile(input: InputFile | Blob): Promise<DocState> {
  const nb = await openNotebookFile(input);
  return nb.pages[nb.active] ?? nb.pages[0]!;
}

/**
 * Adds one image file as a new layer.
 *
 * Returns a sentence when the import had to be sampled down, so the caller can
 * say so: a 12000 px photo comes back at 8192 with no other trace (B1).
 */
export async function importImage(store: Store, file: Blob, name: string): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error(`${name} could not be decoded`));
      i.src = url;
    });
    const layer = name.replace(/\.[^.]+$/, '') || 'Image';
    store.addImageLayer(img, img.naturalWidth, img.naturalHeight, layer);
    const longest = Math.max(img.naturalWidth, img.naturalHeight);
    if (longest <= MAX_IMPORT) return null;
    const r = MAX_IMPORT / longest;
    return `${name} is ${img.naturalWidth} × ${img.naturalHeight}, past the ${MAX_IMPORT} px import limit, so it was resampled to ${Math.round(img.naturalWidth * r)} × ${Math.round(img.naturalHeight * r)}.`;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface DropResult {
  imagesAdded: number;
  projectLoaded: boolean;
  /** The project file that was opened, when one was. */
  projectFile: InputFile | null;
  errors: string[];
  /** Notes that are not failures: an import that had to be resampled, say. */
  warnings: string[];
}

/**
 * Handles a set of dropped or picked files. A project file replaces the
 * document; images are appended as layers. Mixing both in one drop is
 * accepted, project first, so the images land on top of it.
 */
export async function acceptFiles(
  store: Store,
  files: readonly InputFile[],
  onBeforeMutate: () => void,
): Promise<DropResult> {
  const result: DropResult = { imagesAdded: 0, projectLoaded: false, projectFile: null, errors: [], warnings: [] };
  const projects = files.filter(isProject);
  const images = files.filter(isImage);

  for (const p of projects.slice(0, 1)) {
    try {
      const nb = await openNotebookFile(p);
      onBeforeMutate();
      store.loadNotebook(nb);
      result.projectLoaded = true;
      result.projectFile = p;
    } catch (e) {
      result.errors.push(e instanceof ProjectError ? e.message : `${p.name} could not be opened.`);
    }
  }

  for (const f of images) {
    try {
      if (result.imagesAdded === 0 && !result.projectLoaded) onBeforeMutate();
      const warning = await importImage(store, await wholeAsBlob(f.bytes), f.name);
      if (warning) result.warnings.push(warning);
      result.imagesAdded++;
    } catch {
      result.errors.push(`${f.name} could not be decoded.`);
    }
  }

  if (!projects.length && !images.length && files.length) {
    result.errors.push('No images or projects in that drop.');
  }
  return result;
}

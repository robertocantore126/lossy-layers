import type { Store } from '../core/store';
import type { DocState } from '../core/types';
import { isLossyFile, readProject } from './lossyFile';
import { deserialize, ProjectError } from './project';

export const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif';

function isImage(f: File): boolean {
  return /^image\//.test(f.type);
}

export function isProject(f: File): boolean {
  // Any .json: a second download of a legacy project is "untitled.lossy (2).json",
  // and a dropped file need not carry a MIME type. The reader sniffs the content.
  return /\.(lossy|json)$/i.test(f.name) || f.type === 'application/json';
}

/** The document name a project file stands for: "untitled.lossy (2).json" is "untitled". */
export function projectName(f: File): string {
  return f.name.replace(/\.(lossy|json)$/i, '').replace(/\.lossy( \(\d+\))?$/i, '') || 'Untitled';
}

/** Whether a project file is the legacy JSON kind, which Save must not overwrite with the binary format. */
export function isLegacyProject(f: File): boolean {
  return !/\.lossy$/i.test(f.name);
}

/** A project file of either format: the `.lossy` container, or legacy JSON. */
export async function openProjectFile(file: Blob): Promise<DocState> {
  if (file.size === 0) throw new ProjectError('That project is empty (0 bytes). Open another saved copy; this file contains no document data.');
  return await isLossyFile(file) ? readProject(file) : deserialize(await file.text());
}

/** Adds one image file as a new layer. */
export async function importImage(store: Store, file: File): Promise<void> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error(`${file.name} could not be decoded`));
      i.src = url;
    });
    const name = file.name.replace(/\.[^.]+$/, '') || 'Image';
    store.addImageLayer(img, img.naturalWidth, img.naturalHeight, name);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface DropResult {
  imagesAdded: number;
  projectLoaded: boolean;
  /** The project file that was opened, when one was. */
  projectFile: File | null;
  errors: string[];
}

/**
 * Handles a set of dropped or picked files. A project file replaces the
 * document; images are appended as layers. Mixing both in one drop is
 * accepted, project first, so the images land on top of it.
 */
export async function acceptFiles(
  store: Store,
  files: readonly File[],
  onBeforeMutate: () => void,
): Promise<DropResult> {
  const result: DropResult = { imagesAdded: 0, projectLoaded: false, projectFile: null, errors: [] };
  const projects = files.filter(isProject);
  const images = files.filter(isImage);

  for (const p of projects.slice(0, 1)) {
    try {
      const doc = await openProjectFile(p);
      onBeforeMutate();
      store.load(doc);
      result.projectLoaded = true;
      result.projectFile = p;
    } catch (e) {
      result.errors.push(e instanceof ProjectError ? e.message : `${p.name} could not be opened.`);
    }
  }

  for (const f of images) {
    try {
      if (result.imagesAdded === 0 && !result.projectLoaded) onBeforeMutate();
      await importImage(store, f);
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

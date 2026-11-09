import { desktopEndpoint } from '../io/fileAccess';
import type { Graph } from './graph';
import { OUTPUT_NODE } from './graph';

/**
 * ComfyUI, through the desktop app's loopback endpoint (src-tauri/src/comfy.rs).
 * The page cannot reach ComfyUI directly: see the note at the top of that file.
 */

export type ComfyStatus =
  | { state: 'no-desktop' }
  | { state: 'offline' }
  | { state: 'connected'; port: number; clientId: string };

export interface RunEvents {
  progress(value: number, max: number): void;
  preview(image: Blob): void;
}

async function call(op: string, init: RequestInit = {}, params: Record<string, string> = {}): Promise<Response> {
  const e = await desktopEndpoint();
  if (!e) throw new Error('Generation needs the desktop app.');
  const query = new URLSearchParams({ token: e.token, ...params });
  return fetch(`${e.url}/comfy/${op}?${query}`, init);
}

/** The most useful line of a ComfyUI refusal, which nests its reasons per node. */
function refusal(status: number, text: string): string {
  try {
    const body = JSON.parse(text) as {
      error?: string | { message?: string; details?: string };
      node_errors?: Record<string, { errors?: { message?: string; details?: string }[] }>;
    };
    for (const node of Object.values(body.node_errors ?? {})) {
      const first = node.errors?.[0];
      if (first) return [first.message, first.details].filter(Boolean).join(': ');
    }
    if (typeof body.error === 'string') return body.error;
    if (body.error) return [body.error.message, body.error.details].filter(Boolean).join(': ');
  } catch { /* not JSON: the text itself is the message */ }
  return text || `ComfyUI answered ${status}.`;
}

async function ok(response: Response): Promise<Response> {
  if (!response.ok) throw new Error(refusal(response.status, await response.text()));
  return response;
}

export async function comfyStatus(): Promise<ComfyStatus> {
  if (!(await desktopEndpoint())) return { state: 'no-desktop' };
  const s = await (await ok(await call('status'))).json() as { connected: boolean; port?: number; clientId?: string };
  return s.connected ? { state: 'connected', port: s.port!, clientId: s.clientId! } : { state: 'offline' };
}

/** The checkpoints ComfyUI can load. Newer servers wrap a combo's values in an options object. */
export async function listCheckpoints(): Promise<string[]> {
  const info = await (await ok(await call('object_info/CheckpointLoaderSimple'))).json() as Record<string, { input: { required: { ckpt_name: unknown[] } } }>;
  const spec = info['CheckpointLoaderSimple']!.input.required.ckpt_name;
  if (Array.isArray(spec[0])) return spec[0] as string[];
  return (spec[1] as { options?: string[] } | undefined)?.options ?? [];
}

/** Into ComfyUI's temp folder, which it empties itself, not the person's input folder. */
export async function uploadImage(canvas: HTMLCanvasElement, name: string): Promise<string> {
  const blob = await (await fetch(canvas.toDataURL('image/png'))).blob();
  const form = new FormData();
  form.append('image', blob, name);
  form.append('type', 'temp');
  form.append('overwrite', 'true');
  await ok(await call('upload/image', { method: 'POST', body: form }));
  return `${name} [temp]`;
}

interface HistoryImage { filename: string; subfolder: string; type: string }
interface HistoryEntry {
  outputs?: Record<string, { images?: HistoryImage[] }>;
  status?: { status_str?: string; messages?: [string, { exception_message?: string }][] };
}

/** The finished image, or null while ComfyUI is still working on this prompt. */
async function finished(id: string): Promise<HistoryImage | null> {
  const entry = (await (await ok(await call(`history/${id}`))).json() as Record<string, HistoryEntry>)[id];
  if (!entry) return null;
  if (entry.status?.status_str === 'error') {
    const failure = entry.status.messages?.find(([kind]) => kind === 'execution_error')?.[1].exception_message;
    throw new Error(failure?.trim() || 'ComfyUI could not finish this image.');
  }
  const image = entry.outputs?.[OUTPUT_NODE]?.images?.[0];
  if (!image) throw new Error('ComfyUI finished without an image.');
  return image;
}

/** ComfyUI stores the history entry just after it reports success. */
async function collect(id: string, signal: AbortSignal): Promise<HistoryImage> {
  for (let tries = 0; tries < 50; tries++) {
    const image = await finished(id);
    if (image) return image;
    await new Promise((resolve) => setTimeout(resolve, 100));
    signal.throwIfAborted();
  }
  throw new Error('ComfyUI reported success, but the image never appeared.');
}

async function stop(id: string): Promise<void> {
  const json = { 'Content-Type': 'application/json' };
  await call('queue', { method: 'POST', headers: json, body: JSON.stringify({ delete: [id] }) }).catch(() => undefined);
  await call('interrupt', { method: 'POST', headers: json, body: JSON.stringify({ prompt_id: id }) }).catch(() => undefined);
}

async function waitFor(id: string, events: RunEvents, signal: AbortSignal): Promise<HistoryImage> {
  for (;;) {
    const response = await ok(await call('events', { signal }));
    if (!response.headers.get('Content-Type')?.startsWith('application/json')) {
      events.preview(await response.blob());
      continue;
    }
    const message = await response.json() as { type: string; data: { prompt_id?: string; node?: string | null; value?: number; max?: number; exception_message?: string } };
    if (message.data.prompt_id && message.data.prompt_id !== id) continue;
    switch (message.type) {
      // Quiet for a while: a lost socket message must not strand a finished image.
      case 'lossy_idle': {
        const image = await finished(id);
        if (image) return image;
        break;
      }
      case 'progress': events.progress(message.data.value ?? 0, message.data.max ?? 1); break;
      case 'execution_error': throw new Error(message.data.exception_message?.trim() || 'ComfyUI could not finish this image.');
      case 'execution_interrupted': throw new DOMException('Cancelled in ComfyUI.', 'AbortError');
      case 'execution_success': return collect(id, signal);
      case 'executing': if (message.data.prompt_id === id && message.data.node === null) return collect(id, signal); break;
    }
  }
}

export async function runGraph(graph: Graph, clientId: string, events: RunEvents, signal: AbortSignal): Promise<ImageBitmap> {
  const submitted = await ok(await call('prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId, extra_data: { preview_method: 'auto' } }),
  }));
  const id = (await submitted.json() as { prompt_id: string }).prompt_id;
  try {
    const image = await waitFor(id, events, signal);
    const view = await ok(await call('view', {}, { filename: image.filename, subfolder: image.subfolder, type: image.type }));
    return await createImageBitmap(await view.blob());
  } catch (e) {
    // Whatever went wrong, nobody is waiting for this image any more.
    await stop(id);
    throw e;
  }
}

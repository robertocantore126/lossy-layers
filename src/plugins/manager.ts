import { copyCanvas, ctx2d, hexToRgb, newCanvas } from '../core/canvas';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import type { ParamValues } from '../core/types';
import { registerCommand, unregisterCommand } from '../commands/registry';
import type { CommandContext } from '../commands/types';
import { registerFilter, unregisterFilter } from '../filters/registry';
import { encodeAs, registerCodec, unregisterCodec, type CodecPass, type PassContext } from '../pipeline/codecs';
import { registerTool, unregisterTool } from '../tools/registry';
import type { Tool } from '../tools/types';
import { button, checkbox, colorField, el, hint, row, selectField, sign, slider } from '../ui/controls';
import { ScriptedBrushTool, type BrushSpec } from './brushTool';
import { checkParams } from './params';

/** Bumped only for a change that breaks plugins written against the old API. */
export const PLUGIN_API_VERSION = 1;

const STORAGE_KEY = 'lossy-layers.plugins.v1';
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** What the shell gives the plugin system. */
export interface PluginHost {
  store: Store;
  history: History;
  status(text: string): void;
  refresh(fast?: boolean): void;
}

/** A plugin as installed: its source is kept, so it comes back on reload. */
interface StoredPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  source: string;
  enabled: boolean;
}

export type PluginState = 'active' | 'disabled' | 'error';

export interface PluginEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly state: PluginState;
  /** The last thing that went wrong, at install or while running. */
  readonly error: string | null;
  /** What it added: "filter Halftone", "brush Star eraser", … */
  readonly contributes: readonly string[];
}

interface Entry extends PluginEntry {
  stored: StoredPlugin;
  state: PluginState;
  error: string | null;
  contributes: string[];
  undo: (() => void)[];
  deactivate: (() => void) | null;
  lastReport: number;
}

/** The shape a plugin file's default export must have. */
interface PluginModule {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  activate(api: unknown): void | Promise<void>;
  deactivate?(): void;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Turn a plugin's source into its default export.
 *
 * As a real ES module first, through a blob URL. A host that forbids blob
 * modules gets a second try with the one documented form, `export default
 * { … }`, rewritten to a `return`. A syntax error is reported as it is.
 */
async function evaluate(source: string): Promise<unknown> {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try {
    const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
    return mod['default'] ?? mod['plugin'];
  } catch (e) {
    if (e instanceof SyntaxError) throw e;
    try {
      const body = source.replace(/^\s*export\s+default\s+/m, 'return ');
      return new Function(`"use strict";\n${body}`)();
    } catch {
      throw e;
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

function check(raw: unknown): PluginModule {
  if (!raw || typeof raw !== 'object') throw new Error('The file must `export default { id, name, activate(lossy) { … } }`.');
  const p = raw as Record<string, unknown>;
  if (typeof p['id'] !== 'string' || !ID.test(p['id'])) throw new Error('The plugin needs an "id" of letters, digits, dots, dashes or underscores, e.g. "deepseek.halftone".');
  if (typeof p['activate'] !== 'function') throw new Error('The plugin needs an activate(lossy) function.');
  return raw as PluginModule;
}

/**
 * Installs, runs, switches off and removes plugins.
 *
 * A plugin is one JavaScript file whose default export has an `activate(lossy)`
 * function; everything it adds, it adds through the `lossy` API, which records
 * how to take it out again. That is what makes switching a plugin off, or
 * installing a new version of it over the old, clean: nothing it registered
 * survives. Plugin code is called through a guard, so a plugin that throws
 * reports an error instead of taking the editor down with it.
 *
 * Plugins run with the page's full rights. That is the deal with any editor
 * extension, and the manager says so before installing one.
 */
export class PluginManager {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();

  constructor(private host: PluginHost) {}

  list(): readonly PluginEntry[] {
    return [...this.entries.values()];
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.persist();
    for (const fn of this.listeners) fn();
  }

  // ------------------------------------------------------------ storage

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...this.entries.values()].map((e) => e.stored)));
    } catch {
      /* private window or blocked storage: plugins last for this session */
    }
  }

  /** Bring back the plugins installed in earlier sessions. */
  async restore(): Promise<void> {
    let saved: StoredPlugin[] = [];
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      saved = raw ? (JSON.parse(raw) as StoredPlugin[]) : [];
    } catch {
      saved = [];
    }
    for (const s of saved) {
      if (!s || typeof s.source !== 'string' || typeof s.id !== 'string') continue;
      const entry = this.blank(s);
      this.entries.set(s.id, entry);
      if (s.enabled) await this.activate(entry);
    }
    this.changed();
  }

  // ------------------------------------------------------------ lifecycle

  private blank(stored: StoredPlugin): Entry {
    return {
      get id() { return stored.id; },
      get name() { return stored.name; },
      get version() { return stored.version; },
      get description() { return stored.description; },
      stored, state: 'disabled', error: null, contributes: [], undo: [], deactivate: null, lastReport: 0,
    };
  }

  /**
   * Install a plugin from its source. A plugin with the same id is replaced,
   * which is how a revised version from the AI goes in over the old one.
   * Resolves to the entry, with `state: 'error'` and the reason if it failed.
   */
  async install(source: string): Promise<PluginEntry> {
    let plugin: PluginModule;
    try {
      plugin = check(await evaluate(source));
    } catch (e) {
      throw new Error(message(e));
    }
    const old = this.entries.get(plugin.id);
    if (old) this.deactivate(old);
    const stored: StoredPlugin = {
      id: plugin.id,
      name: typeof plugin.name === 'string' && plugin.name ? plugin.name : plugin.id,
      version: typeof plugin.version === 'string' ? plugin.version : '',
      description: typeof plugin.description === 'string' ? plugin.description : '',
      source,
      enabled: true,
    };
    const entry = this.blank(stored);
    this.entries.set(stored.id, entry);
    await this.activate(entry, plugin);
    this.changed();
    if (entry.state === 'active') this.host.status(`Plugin “${stored.name}” installed: ${entry.contributes.join(', ') || 'nothing registered'}.`);
    return entry;
  }

  async setEnabled(id: string, on: boolean): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.stored.enabled = on;
    if (on) await this.activate(entry);
    else this.deactivate(entry);
    this.changed();
  }

  /** Run the stored source again, from scratch. */
  async reload(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.deactivate(entry);
    entry.stored.enabled = true;
    await this.activate(entry);
    this.changed();
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.deactivate(entry);
    this.entries.delete(id);
    this.changed();
  }

  private async activate(entry: Entry, preloaded?: PluginModule): Promise<void> {
    this.deactivate(entry);
    entry.error = null;
    try {
      const plugin = preloaded ?? check(await evaluate(entry.stored.source));
      const api = this.api(entry);
      await plugin.activate(api);
      entry.deactivate = typeof plugin.deactivate === 'function' ? () => plugin.deactivate!() : null;
      entry.state = 'active';
    } catch (e) {
      // Whatever it managed to register before failing comes out again.
      this.deactivate(entry);
      entry.state = 'error';
      entry.error = message(e);
      this.host.status(`Plugin “${entry.stored.name}” failed to start: ${entry.error}`);
      console.error(`[plugin ${entry.stored.id}]`, e);
    }
  }

  private deactivate(entry: Entry): void {
    if (entry.deactivate) {
      try { entry.deactivate(); } catch (e) { console.error(`[plugin ${entry.stored.id}] deactivate`, e); }
    }
    entry.deactivate = null;
    for (const undo of entry.undo.reverse()) {
      try { undo(); } catch { /* already gone */ }
    }
    entry.undo = [];
    entry.contributes = [];
    if (entry.state === 'active') entry.state = 'disabled';
  }

  /**
   * Run plugin code: anything it throws is reported, once a second at most,
   * and `fallback` is returned in its place.
   */
  private guard(entry: Entry): <T>(what: string, fn: () => T, fallback: T) => T {
    return <T>(what: string, fn: () => T, fallback: T): T => {
      try {
        return fn();
      } catch (e) {
        entry.error = `${what}: ${message(e)}`;
        const now = performance.now();
        if (now - entry.lastReport > 1000) {
          entry.lastReport = now;
          this.host.status(`Plugin “${entry.stored.name}” — ${entry.error}`);
          console.error(`[plugin ${entry.stored.id}] ${what}`, e);
          for (const fn2 of this.listeners) fn2();
        }
        return fallback;
      }
    };
  }

  // ------------------------------------------------------------------ API

  /** The `lossy` object a plugin's `activate` receives. See src/plugins/guide.md. */
  private api(entry: Entry): unknown {
    const guard = this.guard(entry);
    const host = this.host;
    const pid = entry.stored.id;
    const ns = (id: unknown, what: string): string => {
      if (typeof id !== 'string' || !ID.test(id)) throw new Error(`${what} needs an "id" of letters, digits, dots, dashes or underscores`);
      return `${pid}/${id}`;
    };
    const label = (v: unknown, what: string): string => {
      if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} needs a "label"`);
      return v;
    };
    const fn = (v: unknown, what: string): void => {
      if (typeof v !== 'function') throw new Error(`${what} must be a function`);
    };
    const add = (undo: () => void, what: string): void => {
      entry.undo.push(undo);
      entry.contributes.push(what);
    };
    /** The result of a plugin's pixel function, as a canvas of its own. */
    const asCanvas = (out: unknown, input: HTMLCanvasElement): HTMLCanvasElement => {
      if (out instanceof HTMLCanvasElement) return out;
      if (out instanceof ImageData) {
        const c = newCanvas(out.width, out.height);
        ctx2d(c).putImageData(out, 0, 0);
        return c;
      }
      // Nothing returned: it worked on the copy it was given.
      return input;
    };

    return Object.freeze({
      apiVersion: PLUGIN_API_VERSION,
      plugin: Object.freeze({ id: pid, name: entry.stored.name }),

      /** A raster filter: Filter menu and the Filters panel, with a live preview. */
      registerFilter(spec: Record<string, unknown>): void {
        const id = ns(spec['id'], 'registerFilter');
        const name = label(spec['label'], 'registerFilter');
        fn(spec['apply'], 'registerFilter: apply');
        const params = checkParams(spec['params'], `registerFilter("${spec['id']}")`);
        let group = typeof spec['group'] === 'string' && spec['group'].trim() ? spec['group'] : 'Plugins';
        // "Adjust" is the adjustment-layer catalogue, saved into projects by id.
        if (group === 'Adjust') group = 'Plugins';
        const apply = spec['apply'] as (src: HTMLCanvasElement, values: ParamValues) => unknown;
        registerFilter({
          id, label: name, group, params,
          apply(src, values) {
            // Plugins get a copy: the source is the layer itself.
            const work = copyCanvas(src);
            return guard(`${name}: apply`, () => asCanvas(apply(work, { ...values }), work), copyCanvas(src));
          },
        });
        const cmd = `filter.${id}`;
        registerCommand({
          id: cmd, label: `${name}…`, menu: ['Filter', group],
          enabled: (c) => c.store.activeLayer() !== null,
          run: (c) => c.shell.openFilter(id),
        });
        add(() => { unregisterCommand(cmd); unregisterFilter(id); }, `filter ${name}`);
      },

      /** A brush or eraser whose dab the plugin draws. See BrushSpec. */
      registerBrush(spec: Record<string, unknown>): void {
        const id = ns(spec['id'], 'registerBrush');
        const name = label(spec['label'], 'registerBrush');
        fn(spec['dab'], 'registerBrush: dab');
        const params = checkParams(spec['params'], `registerBrush("${spec['id']}")`);
        const tool = new ScriptedBrushTool(id, { ...(spec as unknown as BrushSpec), label: name, params }, guard);
        registerTool(tool);
        add(() => unregisterTool(id), `${spec['erase'] ? 'eraser' : 'brush'} ${name}`);
      },

      /**
       * A tool with full control of the pointer: the same interface the
       * built-in tools implement (src/tools/types.ts).
       */
      registerTool(tool: Record<string, unknown>): void {
        const id = ns(tool['id'], 'registerTool');
        const name = label(tool['label'], 'registerTool');
        for (const m of ['buildOptions', 'onPointerDown', 'onPointerMove', 'onPointerUp']) fn(tool[m], `registerTool: ${m}`);
        const wrapped = new Proxy(tool, {
          get(target, prop, receiver) {
            if (prop === 'id') return id;
            if (prop === 'icon') return typeof target['icon'] === 'string' ? target['icon'] : '<rect x="5" y="5" width="14" height="14" rx="3"/>';
            if (prop === 'hint') return typeof target['hint'] === 'string' ? target['hint'] : name;
            const v = Reflect.get(target, prop, receiver);
            if (typeof v !== 'function') return v;
            return (...args: unknown[]) => guard(`${name}: ${String(prop)}`, () => (v as (...a: unknown[]) => unknown).apply(target, args), undefined);
          },
        }) as unknown as Tool;
        registerTool(wrapped);
        add(() => unregisterTool(id), `tool ${name}`);
      },

      /** A compression method in the Method picker. */
      registerCodec(spec: Record<string, unknown>): void {
        const id = ns(spec['id'], 'registerCodec');
        const name = label(spec['label'], 'registerCodec');
        fn(spec['run'], 'registerCodec: run');
        const params = checkParams(spec['params'], `registerCodec("${spec['id']}")`);
        const run = spec['run'] as (src: HTMLCanvasElement, values: ParamValues, pass: PassContext) => unknown;
        const block = typeof spec['block'] === 'number' && spec['block'] > 0 ? spec['block'] : undefined;
        registerCodec({
          id, label: name, params, ...(block ? { block } : {}),
          character: typeof spec['character'] === 'string' ? spec['character'] : 'A plugin method.',
          async run(src, values, pass): Promise<CodecPass> {
            // A copy, taken before any await: the source is the live composite.
            const work = copyCanvas(src);
            try {
              const out = (await run(work, { ...values }, pass)) as unknown;
              const r = (out && typeof out === 'object' && !(out instanceof HTMLCanvasElement) && !(out instanceof ImageData)
                ? out : { canvas: out }) as { canvas?: unknown; blob?: unknown; bytes?: unknown };
              const canvas = asCanvas(r.canvas, work);
              const blob = r.blob instanceof Blob ? r.blob : encodeAs(canvas, 'image/png', 1) ?? new Blob([]);
              return { canvas, blob, ...(typeof r.bytes === 'number' ? { reportedBytes: r.bytes } : {}) };
            } catch (e) {
              guard(`${name}: run`, () => { throw e; }, undefined);
              return { canvas: work, blob: new Blob([]) };
            }
          },
        });
        add(() => unregisterCodec(id), `method ${name}`);
      },

      /** A menu item (in a Plugins menu unless `menu` says otherwise). */
      registerCommand(spec: Record<string, unknown>): void {
        const id = `plugin.${ns(spec['id'], 'registerCommand')}`;
        const name = label(spec['label'], 'registerCommand');
        fn(spec['run'], 'registerCommand: run');
        const menu = Array.isArray(spec['menu']) && spec['menu'].every((m) => typeof m === 'string') ? (spec['menu'] as string[]) : ['Plugins'];
        const run = spec['run'] as (app: unknown) => unknown;
        registerCommand({
          id, label: name, menu,
          ...(typeof spec['shortcut'] === 'string' ? { shortcut: spec['shortcut'] } : {}),
          run: (c) => { guard(name, () => run(commandApi(c, host, guard, name)), undefined); },
        });
        add(() => unregisterCommand(id), `command ${name}`);
      },

      /** Canvas helpers, so a plugin never needs to know the editor's internals. */
      canvas: Object.freeze({
        create: (w: number, h: number) => newCanvas(w, h),
        copy: (c: HTMLCanvasElement) => copyCanvas(c),
        context: (c: HTMLCanvasElement) => ctx2d(c),
        read: (c: HTMLCanvasElement) => ctx2d(c).getImageData(0, 0, c.width, c.height),
        write: (c: HTMLCanvasElement, img: ImageData) => ctx2d(c).putImageData(img, 0, 0),
        fromImageData: (img: ImageData) => asCanvas(img, newCanvas(1, 1)),
      }),
      color: Object.freeze({ hexToRgb }),
      /** The editor's own controls, for a tool's options panel. */
      ui: Object.freeze({ el, sign, hint, slider, checkbox, colorField, selectField, button, row }),
      status: (text: string) => host.status(String(text)),
      log: (...args: unknown[]) => console.log(`[plugin ${pid}]`, ...args),
    });
  }
}

/** What a plugin command's `run(app)` receives. */
function commandApi(
  c: CommandContext,
  host: PluginHost,
  guard: <T>(what: string, fn: () => T, fallback: T) => T,
  name: string,
): unknown {
  return Object.freeze({
    status: (text: string) => c.status(String(text)),
    document: () => ({ width: c.store.doc.width, height: c.store.doc.height, layers: c.store.layers.length }),
    activeLayer: () => {
      const l = c.store.activeLayer();
      if (l) c.store.uncrop(l);
      return l ? { id: l.id, name: l.name, kind: l.kind, width: l.canvas.width, height: l.canvas.height } : null;
    },
    /**
     * Change the active layer's pixels, as one undoable step. `edit` gets a
     * copy to work on; if it throws, nothing changes.
     */
    editPixels: (edit: (canvas: HTMLCanvasElement) => unknown): boolean => {
      const l = c.store.activeLayer();
      if (!l) { c.status('Select a layer first.'); return false; }
      const why = c.store.lockReason(l, 'pixels');
      if (why) { c.status(why); return false; }
      c.store.materialize(l);
      const work = copyCanvas(l.canvas);
      let out: unknown;
      try {
        out = edit(work);
      } catch (e) {
        // Reported through the guard; the layer is left exactly as it was.
        guard(`${name}: editPixels`, () => { throw e; }, undefined);
        return false;
      }
      let result: HTMLCanvasElement = work;
      if (out instanceof HTMLCanvasElement) result = out;
      else if (out instanceof ImageData) { result = newCanvas(out.width, out.height); ctx2d(result).putImageData(out, 0, 0); }
      c.history.push();
      l.canvas = result;
      c.store.settle(l);
      c.store.emit();
      host.refresh(false);
      return true;
    },
    refresh: () => host.refresh(false),
  });
}

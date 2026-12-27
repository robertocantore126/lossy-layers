import type { History } from '../core/history';
import type { Store } from '../core/store';
import { comfyStatus, listCheckpoints, type ComfyStatus } from '../generate/comfy';
import type { GenerateMode } from '../generate/graph';
import { generate, type GenerateResult } from '../generate/run';
import { button, checkbox, chipRow, el, hint, selectField, sign, slider } from './controls';

export interface GeneratePanelHost {
  store: Store;
  history: History;
  status(text: string): void;
  /** Layers changed: rebuild the chrome and recomposite. */
  changed(): void;
}

const MODES: readonly { value: GenerateMode; label: string }[] = [
  { value: 'text', label: 'Text to image' },
  { value: 'image', label: 'Image to image' },
  { value: 'inpaint', label: 'Inpaint selection' },
];

const ENABLED_KEY = 'lossy-layers.generate.enabled';

function storedEnabled(): boolean {
  try { return localStorage.getItem(ENABLED_KEY) === 'yes'; } catch { return false; }
}

function storeEnabled(on: boolean): void {
  try { localStorage.setItem(ENABLED_KEY, on ? 'yes' : 'no'); } catch { /* only a convenience */ }
}

const newSeed = (): number => Math.floor(Math.random() * 0xffffffff);
const isSd15 = (name: string): boolean => /v1-5|sd-?1[._-]?5/i.test(name);

/** The dock's Generate tab: settings, a live preview, one result layer per run. */
export class GeneratePanel {
  readonly root = el('div', 'block gen-panel');

  /** Off until the person says Yes: while off, nothing looks for ComfyUI. */
  private enabled = storedEnabled();
  private mode: GenerateMode = 'text';
  private prompt = '';
  private negative = 'lowres, blurry, bad anatomy, watermark, text';
  private checkpoint = '';
  private checkpoints: string[] = [];
  private resolution = 512;
  private steps = 24;
  private cfg = 7;
  private strength = 0.7;
  private seed = newSeed();
  private randomSeed = true;

  private connection: ComfyStatus | null = null;
  private running: AbortController | null = null;
  private previewUrl: string | null = null;

  private readonly preview = el('img', 'gen-preview');
  private readonly bar = el('progress', 'gen-progress');
  private readonly note = hint('');
  private readonly action = button('Generate', () => this.pressed(), 'chip accent gen-action');

  constructor(private host: GeneratePanelHost) {
    this.preview.alt = 'Preview of the image being generated';
    this.preview.hidden = true;
    this.bar.hidden = true;
    this.render();
  }

  /** The tab came to the front: the moment it is worth looking for ComfyUI. */
  opened(): void {
    if (this.enabled && this.connection?.state !== 'connected' && !this.running) void this.connect();
  }

  private setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    storeEnabled(on);
    if (!on) {
      this.running?.abort();
      this.connection = null;
      this.showPreview(null);
      this.say('');
    }
    this.render();
    this.opened();
  }

  private render(): void {
    this.root.replaceChildren(
      sign('Generate'),
      chipRow('Use image generation', [{ label: 'Yes', value: true }, { label: 'No', value: false }], (v) => v === this.enabled, (v) => this.setEnabled(v)),
    );
    if (!this.enabled) {
      this.root.append(hint('Off. Nothing connects to ComfyUI unless you choose Yes.'));
      return;
    }
    if (this.checkpoints.length) {
      this.root.append(selectField('Checkpoint', this.checkpoints.map((c) => ({ value: c, label: c })), this.checkpoint, (c) => { this.checkpoint = c; }));
    }
    this.root.append(selectField('Mode', MODES, this.mode, (m) => { this.mode = m; this.render(); }));
    this.root.append(this.textField('Prompt', this.prompt, 4, (t) => { this.prompt = t; }));
    this.root.append(this.textField('Negative prompt', this.negative, 2, (t) => { this.negative = t; }));
    // Above the settings: this dock is short, and pressing it is the common act.
    this.root.append(this.action, this.bar, this.note, this.preview);
    if (this.mode !== 'text') {
      this.root.append(slider({ label: 'Strength', min: 0.05, max: 1, step: 0.05, value: this.strength, format: (n) => n.toFixed(2), onInput: (n) => { this.strength = n; } }));
    }
    this.root.append(
      slider({ label: 'Working size', min: 384, max: 1024, step: 64, value: this.resolution, unit: ' px', onInput: (n) => { this.resolution = n; } }),
      slider({ label: 'Steps', min: 4, max: 60, value: this.steps, onInput: (n) => { this.steps = n; } }),
      slider({ label: 'Guidance', min: 1, max: 15, step: 0.5, value: this.cfg, format: (n) => n.toFixed(1), onInput: (n) => { this.cfg = n; } }),
      this.seedField(),
    );
    this.syncAction();
  }

  private textField(label: string, value: string, rows: number, onInput: (text: string) => void): HTMLElement {
    const field = el('div', 'field');
    const area = el('textarea', 'gen-text');
    area.rows = rows;
    area.value = value;
    area.spellcheck = false;
    area.setAttribute('aria-label', label);
    area.addEventListener('input', () => onInput(area.value));
    // These are text fields: letters here are not tool shortcuts.
    area.addEventListener('keydown', (ev) => ev.stopPropagation());
    area.addEventListener('keyup', (ev) => ev.stopPropagation());
    field.append(el('span', 'sign', label), area);
    return field;
  }

  private seedField(): HTMLElement {
    const field = el('div', 'field');
    const input = el('input', 'gen-seed mono');
    input.type = 'number';
    input.min = '0';
    input.max = String(0xffffffff);
    input.value = String(this.seed);
    input.disabled = this.randomSeed;
    input.setAttribute('aria-label', 'Seed');
    input.addEventListener('input', () => {
      const n = Math.floor(Number(input.value));
      if (Number.isFinite(n) && n >= 0 && n <= 0xffffffff) this.seed = n;
    });
    input.addEventListener('keydown', (ev) => ev.stopPropagation());
    input.addEventListener('keyup', (ev) => ev.stopPropagation());
    field.append(el('span', 'sign', 'Seed'), input, checkbox('New seed each time', this.randomSeed, (v) => { this.randomSeed = v; this.render(); }));
    return field;
  }

  private syncAction(): void {
    this.action.textContent = this.running ? 'Cancel' : this.connection?.state === 'connected' ? 'Generate' : 'Connect to ComfyUI';
    this.action.disabled = this.connection?.state === 'no-desktop';
  }

  private say(text: string): void { this.note.textContent = text; }

  private async connect(): Promise<boolean> {
    this.say('Looking for ComfyUI…');
    try {
      this.connection = await comfyStatus();
      if (this.connection.state === 'no-desktop') this.say('Generation needs the desktop app.');
      else if (this.connection.state === 'offline') this.say('ComfyUI is not running. Start it, then press Connect.');
      else {
        this.checkpoints = await listCheckpoints();
        if (!this.checkpoints.includes(this.checkpoint)) this.checkpoint = this.checkpoints.find(isSd15) ?? this.checkpoints[0] ?? '';
        this.say(this.checkpoints.length ? `Connected to ComfyUI on port ${this.connection.port}.` : 'ComfyUI has no checkpoints installed.');
        this.render();
      }
    } catch (e) {
      this.connection = { state: 'offline' };
      this.say(`Could not reach ComfyUI: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.syncAction();
    return this.connection?.state === 'connected' && this.checkpoints.length > 0;
  }

  private pressed(): void {
    if (this.running) { this.running.abort(); return; }
    void this.start();
  }

  private showPreview(image: Blob | null): void {
    if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
    this.previewUrl = image ? URL.createObjectURL(image) : null;
    if (this.previewUrl) this.preview.src = this.previewUrl;
    else this.preview.removeAttribute('src');
    this.preview.hidden = !image;
  }

  private async start(): Promise<void> {
    if (this.connection?.state !== 'connected' && !(await this.connect())) return;
    if (this.connection?.state !== 'connected') return;
    if (!this.prompt.trim()) { this.say('Write a prompt first.'); return; }
    if (this.randomSeed) this.seed = newSeed();
    this.render();

    const store = this.host.store, doc = store.doc, width = doc.width, height = doc.height;
    const seed = this.seed;
    const running = new AbortController();
    this.running = running;
    this.syncAction();
    this.bar.hidden = false;
    this.bar.removeAttribute('value');
    this.showPreview(null);
    this.say('Working…');
    try {
      const result = await generate(store, {
        mode: this.mode, checkpoint: this.checkpoint, prompt: this.prompt, negative: this.negative,
        seed, steps: this.steps, cfg: this.cfg, denoise: this.strength, resolution: this.resolution,
      }, this.connection.clientId, {
        progress: (value, max) => {
          this.bar.max = max;
          this.bar.value = value;
          this.say(`Step ${value} of ${max}`);
        },
        preview: (image) => this.showPreview(image),
      }, running.signal);
      if (store.doc !== doc || doc.width !== width || doc.height !== height) {
        this.say('The document changed while this was generating, so the image was not placed.');
      } else {
        this.place(result, seed);
        this.say(`Done at ${result.width} × ${result.height}, seed ${seed}.`);
      }
    } catch (e) {
      if (running.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) this.say('Cancelled.');
      else this.say(`Generation failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = null;
      this.bar.hidden = true;
      this.syncAction();
    }
  }

  /** One undo step: a new layer above the active one, cut to the selection by an editable mask. */
  private place(r: GenerateResult, seed: number): void {
    const { store, history } = this.host;
    history.push('Generate');
    const words = this.prompt.trim().replace(/\s+/g, ' ').slice(0, 32);
    const layer = store.makeLayer(r.canvas, `${words} (${seed})`, 'image');
    if (r.mask) { layer.mask = r.mask; layer.maskEnabled = true; }
    layer.x = r.box.x;
    layer.y = r.box.y;
    store.placeNew(layer);
    store.doc.activeId = layer.id;
    this.host.changed();
    this.host.status(`Generated a new layer: ${r.canvas.width} × ${r.canvas.height}.`);
  }
}

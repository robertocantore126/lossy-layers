import { button, el, hint } from '../ui/controls';
import guide from './guide.md?raw';
import halftone from '../../plugins/examples/halftone.js?raw';
import starEraser from '../../plugins/examples/star-eraser.js?raw';
import mirror from '../../plugins/examples/mirror.js?raw';
import type { PluginEntry, PluginManager } from './manager';

/** Bundled examples, installable from the manager with one click. */
export const EXAMPLES: readonly { label: string; source: string }[] = [
  { label: 'Halftone (filter)', source: halftone },
  { label: 'Star Eraser (eraser)', source: starEraser },
  { label: 'Mirror (command)', source: mirror },
];

/**
 * The specification, with the two sentences that turn it into a prompt.
 * Paste it into any chat model, replace the last line with what you want,
 * and the reply is a file the manager can install.
 */
export function aiPrompt(): string {
  return [
    'You are writing a plugin for Lossy Layers, a browser image editor.',
    'Follow the specification below exactly. Reply with the complete plugin file only: one JavaScript code block, nothing else.',
    '',
    guide.trim(),
    '',
    '---',
    '',
    'The plugin I want: (describe it here, e.g. "an eraser with a rough, chalky edge" or "a filter that makes the image look like an old CRT screen")',
  ].join('\n');
}

/** Put text on the clipboard, with the old route for hosts that block the new one. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const t = el('textarea');
    t.value = text;
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    t.remove();
    return ok;
  }
}

/** Ask for a .js file and install it. */
export function pickPluginFile(manager: PluginManager, status: (t: string) => void): void {
  const input = el('input');
  input.type = 'file';
  input.accept = '.js,.mjs,text/javascript';
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    if (f) void installFile(manager, f, status);
  });
  input.click();
}

export async function installFile(manager: PluginManager, file: File, status: (t: string) => void): Promise<void> {
  try {
    await manager.install(await file.text());
  } catch (e) {
    status(`Could not install ${file.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Plugins → Manage Plugins: what is installed, switch each on or off, reload
 * it, remove it; install from a file, from pasted code, or from the examples;
 * and copy the instructions an AI needs to write one.
 */
export function openPluginManager(manager: PluginManager, status: (t: string) => void): void {
  const overlay = el('div', 'modal-overlay');
  const card = el('div', 'modal-card plugin-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Plugins');

  const title = el('h2', 'modal-title', 'Plugins');
  const note = el('p', 'plugin-note');
  const listEl = el('div', 'plugin-list');

  const close = (): void => {
    stop();
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    } else {
      // Typing in the paste box must not reach the editor's shortcuts.
      ev.stopPropagation();
    }
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) close(); });

  const say = (text: string): void => { note.textContent = text; status(text); };

  const renderList = (): void => {
    listEl.textContent = '';
    const entries = manager.list();
    if (!entries.length) {
      listEl.appendChild(el('p', 'plugin-empty', 'No plugins installed yet. Copy the instructions for an AI below, or try an example.'));
      return;
    }
    for (const p of entries) listEl.appendChild(entryRow(p));
  };

  const entryRow = (p: PluginEntry): HTMLElement => {
    const item = el('div', `plugin-item ${p.state}`);
    const head = el('div', 'plugin-head');
    head.append(
      el('strong', undefined, p.name),
      el('span', 'plugin-version', p.version ? `v${p.version}` : ''),
      el('span', `plugin-state ${p.state}`, p.state === 'active' ? 'On' : p.state === 'disabled' ? 'Off' : 'Error'),
    );
    item.appendChild(head);
    item.appendChild(el('div', 'plugin-id mono', p.id));
    if (p.description) item.appendChild(el('div', 'plugin-desc', p.description));
    if (p.contributes.length) item.appendChild(el('div', 'plugin-adds', `Adds: ${p.contributes.join(', ')}`));
    if (p.error) item.appendChild(el('div', 'plugin-error', p.error));
    const actions = el('div', 'chips');
    actions.append(
      button(p.state === 'active' ? 'Turn off' : 'Turn on', () => { void manager.setEnabled(p.id, p.state !== 'active'); }),
      button('Reload', () => { void manager.reload(p.id); }, 'chip', 'Run the installed code again'),
      button('Remove', () => { manager.remove(p.id); say(`Removed “${p.name}”.`); }),
    );
    item.appendChild(actions);
    return item;
  };

  const paste = el('textarea', 'plugin-paste');
  paste.placeholder = 'Paste the plugin code an AI wrote for you here…';
  paste.spellcheck = false;
  paste.hidden = true;
  const installPasted = button('Install pasted code', async () => {
    const code = paste.value.trim();
    if (!code) return;
    try {
      const entry = await manager.install(code);
      if (entry.state === 'active') { paste.value = ''; paste.hidden = true; installPasted.hidden = true; }
    } catch (e) {
      say(`Could not install: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, 'chip accent');
  installPasted.hidden = true;

  const examples = el('select');
  examples.setAttribute('aria-label', 'Install an example');
  examples.append(new Option('Install an example…', ''));
  EXAMPLES.forEach((x, i) => examples.append(new Option(x.label, String(i))));
  examples.addEventListener('change', () => {
    const x = EXAMPLES[Number(examples.value)];
    examples.value = '';
    if (x) void manager.install(x.source).catch((e) => say(String(e)));
  });

  const actions = el('div', 'chips');
  actions.append(
    button('Copy instructions for AI', async () => {
      const ok = await copyText(aiPrompt());
      say(ok
        ? 'Copied. Paste it into DeepSeek, ChatGPT or Claude, describe the plugin on the last line, then paste or load the reply here.'
        : 'Could not reach the clipboard here.');
    }, 'chip accent', 'The plugin specification, written as a prompt'),
    button('Load file…', () => pickPluginFile(manager, say)),
    button('Paste code…', () => { paste.hidden = !paste.hidden; installPasted.hidden = paste.hidden; if (!paste.hidden) paste.focus(); }),
    examples,
  );

  const closeBtn = button('Close', close);
  card.append(
    title,
    hint('A plugin is one JavaScript file that adds filters, brushes, erasers, tools, compression methods or menu commands. You can also drop a .js file anywhere on the window.'),
    hint('Plugins run with the same access as the editor itself. Install code you trust, or have read.'),
    listEl, actions, paste, installPasted, note,
    el('div', 'modal-actions'),
  );
  card.lastElementChild!.appendChild(closeBtn);
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const stop = manager.onChange(renderList);
  renderList();
}

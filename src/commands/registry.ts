import type { Command, CommandContext } from './types';
import { registryChanged } from '../core/registryEvents';

const commands: Command[] = [];

export function registerCommand(c: Command): void {
  if (commands.some((x) => x.id === c.id)) throw new Error(`duplicate command id: ${c.id}`);
  commands.push(c);
  registryChanged();
}

/** Take a command out again (a plugin switched off or removed). */
export function unregisterCommand(id: string): void {
  const i = commands.findIndex((c) => c.id === id);
  if (i < 0) return;
  commands.splice(i, 1);
  registryChanged();
}

/** A command's label at this moment (some name what they would undo). */
export function labelOf(c: Command, ctx: CommandContext): string {
  return typeof c.label === 'function' ? c.label(ctx) : c.label;
}

export function allCommands(): readonly Command[] {
  return commands;
}

export function getCommand(id: string): Command | null {
  return commands.find((c) => c.id === id) ?? null;
}

/** `Ctrl+Shift+V`-style text for a key event, in the same spelling shortcuts use. */
export function shortcutOf(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  let key = e.key;
  // With Shift held `]` arrives as `}` on most layouts; the shortcut names the key.
  if (e.code === 'BracketLeft') key = '[';
  else if (e.code === 'BracketRight') key = ']';
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (key === ' ') key = 'Space';
  else if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join('+');
}

export function commandForKey(e: KeyboardEvent): Command | null {
  const s = shortcutOf(e);
  return commands.find((c) => c.shortcut === s || c.shortcut?.split(' / ').includes(s)) ?? null;
}

/** Commands grouped by their top-level menu, in registration order. */
export function menus(): { name: string; items: Command[] }[] {
  const out: { name: string; items: Command[] }[] = [];
  for (const c of commands) {
    if (!c.menu?.length) continue;
    const name = c.menu[0]!;
    let m = out.find((x) => x.name === name);
    if (!m) {
      m = { name, items: [] };
      out.push(m);
    }
    m.items.push(c);
  }
  return out;
}

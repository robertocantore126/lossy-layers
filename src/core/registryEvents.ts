/**
 * One signal for "the set of tools, filters, codecs or commands changed".
 *
 * Built-ins register before the shell is built and never change. Plugins come
 * and go at runtime, and everything that lists those registries — the tool
 * strip, the menus, the filter picker, the method picker — listens here to
 * rebuild itself. Changes are batched to a microtask, so a plugin registering
 * five things causes one rebuild.
 */
type Listener = () => void;

const listeners = new Set<Listener>();
let queued = false;

export function onRegistryChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function registryChanged(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    for (const fn of listeners) fn();
  });
}

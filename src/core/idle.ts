/** Cancellable background work; never waits indefinitely for a free frame. */
export function inIdle(work: () => void): () => void {
  let cancelled = false;
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(() => { if (!cancelled) work(); }, { timeout: 1000 });
    return () => { cancelled = true; cancelIdleCallback(id); };
  }
  const id = setTimeout(() => { if (!cancelled) work(); }, 32);
  return () => { cancelled = true; clearTimeout(id); };
}

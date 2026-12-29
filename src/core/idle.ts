/** Cancellable background work; passes IdleDeadline when available so callers can time-slice cleanly. */
export function inIdle(work: (deadline?: IdleDeadline) => void): () => void {
  let cancelled = false;
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback((deadline) => { if (!cancelled) work(deadline); }, { timeout: 1000 });
    return () => { cancelled = true; cancelIdleCallback(id); };
  }
  const id = setTimeout(() => { if (!cancelled) work(undefined); }, 32);
  return () => { cancelled = true; clearTimeout(id); };
}

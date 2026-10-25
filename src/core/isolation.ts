import { flag } from './flags';

/** Register only on explicit opt-in. A tab gets one reload attempt, even if
 * service-worker policy or an ancestor prevents isolation. Opaque Artifact
 * origins never access service workers or session storage here. */
export async function prepareIsolation(enabled = flag('coiShim'), workerUrl = new URL('coi-serviceworker.js', document.baseURI)): Promise<'disabled'|'isolated'|'unavailable'|'reloading'> {
  if (!enabled) return 'disabled';
  if (location.origin === 'null' || !isSecureContext || !('serviceWorker' in navigator)) return 'unavailable';
  if (crossOriginIsolated) return 'isolated';
  const key = `lossy-coi-reload:${workerUrl.href}`;
  try {
    if (sessionStorage.getItem(key)) return 'unavailable';
    const registration = await navigator.serviceWorker.register(workerUrl, { scope: new URL('.', workerUrl).pathname });
    if (!registration.active) await new Promise<void>((resolve, reject) => {
      const worker = registration.installing ?? registration.waiting;
      if (!worker) { reject(new Error('COI worker did not install')); return; }
      const timer = setTimeout(() => reject(new Error('COI worker activation timed out')), 10000);
      const changed = () => {
        if (worker.state === 'activated') { clearTimeout(timer); resolve(); }
        else if (worker.state === 'redundant') { clearTimeout(timer); reject(new Error('COI worker rejected')); }
      };
      worker.addEventListener('statechange', changed); changed();
    });
    sessionStorage.setItem(key, '1');
    location.reload();
    return 'reloading';
  } catch (error) { console.warn('Optional isolation unavailable', error); return 'unavailable'; }
}

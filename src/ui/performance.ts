import { flag, flagNumber, flagRegistry, saveFlags, storedFlags } from '../core/flags';
import { memoryBudgetMb } from '../core/budget';
import { probeScratch } from '../core/tiles/scratch';
import { button, checkbox, el } from './controls';

export function performanceDialog(onSave: () => void): void {
  const overlay = el('div', 'modal-overlay'), card = el('div', 'modal-card');
  card.style.maxHeight = '85vh'; card.style.overflow = 'auto';
  card.setAttribute('role', 'dialog'); card.setAttribute('aria-modal', 'true'); card.setAttribute('aria-label', 'Performance');
  const values = { ...storedFlags() }, numbers = new Map<string, HTMLInputElement>();
  const number = (key: string, label: string, initial: number, min: number, max: number) => {
    const row = el('label', 'size-row'), input = el('input'); input.type = 'number'; input.min = String(min); input.max = String(max); input.step = '1'; input.value = String(initial); input.setAttribute('aria-label', label);
    row.append(el('span', 'sign', label), input); card.append(row); numbers.set(key, input);
  };
  card.append(el('h2', 'modal-title', 'Performance'));
  number('memMb', 'Memory Usage (MB)', memoryBudgetMb(), 16, 16384);
  number('historyStates', 'History States', flagNumber('historyStates', 30), 1, 1000);
  number('fxMb', 'Effect Cache (MB)', flagNumber('fxMb', memoryBudgetMb() * .15), 1, 4096);
  const quotas = el('p', 'hint');
  const updateQuotas = () => { const mb = Number(numbers.get('memMb')!.value); quotas.textContent = `History ${Math.round(mb * .25)} MB (25%) · Hot tiles ${Math.round(mb * .5)} MB (50%) · Effects ${Math.round(mb * .15)} MB (15%) · Crunch cells ${Math.round(mb * .1)} MB (10%)`; };
  numbers.get('memMb')!.addEventListener('input', updateQuotas); updateQuotas(); card.append(quotas);
  card.append(checkbox('Use GPU', flag('gpuCompose'), v => { values['gpuCompose'] = v; }));
  const scratch = checkbox('Scratch Disk', flag('scratchDisk'), v => { values['scratchDisk'] = v; });
  const scratchInput = scratch.querySelector('input')!; scratchInput.disabled = true;
  const scratchNote = el('p', 'hint', 'Checking private scratch storage…'); card.append(scratch, scratchNote);
  void probeScratch().then(available => { if (!overlay.isConnected) return; scratchInput.disabled = !available; scratchNote.textContent = available ? 'Compressed tiles can spill to private browser storage.' : 'Scratch is unavailable in this browser or sandbox; tiles stay in memory.'; });
  const advanced = el('details'), summary = el('summary', 'sign', 'Advanced'); advanced.append(summary);
  for (const [name, spec] of Object.entries(flagRegistry)) if (typeof spec.default === 'boolean' && !['gpuCompose', 'scratchDisk'].includes(name)) {
    advanced.append(checkbox(`${name} — ${spec.description}`, flag(name), value => { values[name] = value; }));
  }
  advanced.append(el('p', 'hint', 'URL perf overrides take priority over saved preferences. Experimental flags default to off; the WASM tile store (wasmStore, wasmPaint) is on.'));
  card.append(advanced);
  const close = () => { overlay.remove(); document.removeEventListener('keydown', key, true); };
  const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } else if (event.target instanceof Node && card.contains(event.target)) event.stopPropagation(); };
  document.addEventListener('keydown', key, true);
  const actions = el('div', 'modal-actions'); actions.append(button('Cancel', close, 'chip'), button('OK', () => {
    for (const [name, input] of numbers) { const n = Number(input.value); if (!Number.isFinite(n) || n < Number(input.min) || n > Number(input.max)) { input.reportValidity(); input.focus(); return; } values[name] = n; }
    saveFlags(values); close(); onSave();
  }, 'chip accent')); card.append(actions); overlay.append(card); document.body.append(overlay);
}

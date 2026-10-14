/** Modal progress keeps editing/shortcuts out of a document's save transaction. */
export class SaveProgress {
  private dialog = document.createElement('dialog');
  private bar = document.createElement('progress');
  private message = document.createElement('p');
  private actions = document.createElement('div');
  private percent = 0;
  private phase = '';
  private stopKeys = (event: KeyboardEvent): void => { event.stopPropagation(); };

  constructor() {
    this.dialog.className = 'save-progress modal-card';
    this.dialog.setAttribute('aria-label', 'Save project');
    const title = document.createElement('h2');
    title.textContent = 'Save project';
    title.className = 'modal-title';
    this.bar.max = 100;
    this.bar.setAttribute('aria-label', 'Save progress');
    this.message.setAttribute('aria-live', 'polite');
    this.actions.className = 'modal-actions';
    this.dialog.append(title, this.message, this.bar, this.actions);
    this.dialog.addEventListener('cancel', event => event.preventDefault());
    this.dialog.addEventListener('keydown', this.stopKeys);
    document.body.append(this.dialog);
    this.dialog.showModal();
    this.update(0, 'Preparing project');
  }

  update(fraction: number, phase: string): void {
    const percent = Math.max(this.percent, Math.min(100, Math.floor(fraction * 100)));
    if (percent === this.percent && phase === this.phase) return;
    this.percent = percent;
    this.phase = phase;
    this.bar.value = this.percent;
    this.message.textContent = `${phase} — ${this.percent}% (${100 - this.percent}% remaining)`;
  }

  /** A fresh click preserves the browser activation required by native pickers. */
  choose<T>(action: () => Promise<T>): Promise<T | null> {
    return new Promise((resolve, reject) => {
      const choose = document.createElement('button'), cancel = document.createElement('button');
      choose.className = 'chip accent'; cancel.className = 'chip';
      choose.textContent = 'Choose destination and save…'; cancel.textContent = 'Cancel';
      choose.onclick = () => {
        choose.disabled = cancel.disabled = true;
        action().then(resolve, reject);
      };
      cancel.onclick = () => resolve(null);
      this.actions.replaceChildren(cancel, choose);
      choose.focus();
    });
  }

  close(): void { this.dialog.close(); this.dialog.remove(); }
}

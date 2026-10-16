/**
 * Modal shown while a project opens and its first exact view renders.
 *
 * A large project otherwise appears at once as its low-resolution thumbnail
 * and stays blurry for seconds while thousands of layers compose, which reads
 * as a broken render rather than a file still opening. The dialog also keeps
 * tools off a document whose view is not there yet.
 */
export class OpenProgress {
  private dialog = document.createElement('dialog');
  private bar = document.createElement('progress');
  private message = document.createElement('p');
  private stopKeys = (event: KeyboardEvent): void => { event.stopPropagation(); };

  constructor(name: string) {
    this.dialog.className = 'save-progress modal-card';
    this.dialog.setAttribute('aria-label', 'Open project');
    const title = document.createElement('h2');
    title.textContent = `Opening ${name}`;
    title.className = 'modal-title';
    // No value: indeterminate, since the composition reports no fraction.
    this.bar.setAttribute('aria-label', 'Open progress');
    this.message.setAttribute('aria-live', 'polite');
    this.dialog.append(title, this.message, this.bar);
    this.dialog.addEventListener('cancel', event => event.preventDefault());
    this.dialog.addEventListener('keydown', this.stopKeys);
    document.body.append(this.dialog);
    this.dialog.showModal();
    this.update('Reading project');
  }

  update(phase: string): void { this.message.textContent = phase; }

  close(): void { this.dialog.close(); this.dialog.remove(); }
}

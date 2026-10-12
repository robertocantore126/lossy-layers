import type { Brush, BrushSettings } from '../core/brush';
import type { History } from '../core/history';
import type { Store } from '../core/store';
import type { EditTarget } from '../core/types';
import type { ClipStore } from './clipboard';

/**
 * Everything a command may reach.
 *
 * A command is one user-level action (Copy, Inverse, Merge Down…), the same
 * idea as PhotoCraft's engine commands: the menu bar, the keyboard and the
 * console all run the same object, so a shortcut can never do something the
 * menu item does not. Commands never build DOM themselves; what they need from
 * the shell (a number from the user, a tool to switch to) comes through here.
 */
export interface CommandContext {
  store: Store;
  history: History;
  clipboard: ClipStore;
  brush: Brush;
  brushSettings: BrushSettings;
  /** Which surface of the active layer edits land on. */
  target(): EditTarget;
  /** Recomposite; `fast` while something is still moving. */
  refresh(fast?: boolean): void;
  /** Rebuild the tool options and redraw the selection chrome. */
  refreshChrome(): void;
  /** One line in the status bar. */
  status(text: string): void;
  selectTool(id: string): void;
  /** Ask for a number; null when cancelled. */
  askNumber(title: string, label: string, value: number, min: number, max: number, unit?: string): Promise<number | null>;
  /** Shell actions the File and View menus forward to. */
  shell: {
    newDocument(): void;
    open(): void;
    saveProject(): void;
    exportImage(): void;
    openFilter(id: string): void;
    showProperties(): void;
    setZoom(z: 'fit' | number): void;
    setView(mode: 'clean' | 'compressed'): void;
    zoomBy(factor: number): void;
    /** Select › Subject: the saliency model over the whole picture. */
    selectSubject(): Promise<void>;
    /** Select › Select and Mask…: the edge-refinement dialog. */
    selectAndMask(): void;
  };
}

export interface Command {
  /** PhotoCraft's id where one exists, e.g. `edit.copy`. */
  readonly id: string;
  readonly label: string;
  /** Top-level menu, then any submenu. Absent: keyboard or console only. */
  readonly menu?: readonly string[];
  /** Shown in the menu and matched by the keyboard, e.g. `Ctrl+Shift+V`. */
  readonly shortcut?: string;
  /** A separator goes above this item in its menu. */
  readonly separatorBefore?: boolean;
  enabled?(c: CommandContext): boolean;
  run(c: CommandContext): void | Promise<void>;
}

import type { ParamValues } from '../core/types';
import type { StyleFocus } from '../ui/layerStyleDialog';
import type { BrushSettings } from '../core/brush';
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
    performance(): void;
    purge(category: 'undo' | 'clipboard' | 'histories' | 'effects' | 'mips' | 'cells' | 'all'): void;
    newDocument(): void;
    open(): void;
    saveProject(): void;
    saveProjectAs(): void;
    /** Layer Style dialog for the active layer, on an effect, Blending Options or the Styles list. */
    openLayerStyle(focus: StyleFocus): void;
    exportImage(): void;
    /** File › Export Clean Image: an ordinary PNG/JPEG/WebP of the clean composite. */
    exportClean(): void;
    /** A filter's dialog, optionally starting from given settings. */
    openFilter(id: string, values?: ParamValues): void;
    /** Filter › Last Filter: run it again as it was, or open its dialog with those settings. */
    repeatFilter(withDialog: boolean): void;
    showProperties(): void;
    setZoom(z: 'fit' | number): void;
    setView(mode: 'clean' | 'compressed'): void;
    zoomBy(factor: number): void;
    /** Select › Subject: the saliency model over the whole picture. */
    selectSubject(): Promise<void>;
    /** Select › Select and Mask…: the edge-refinement dialog. */
    selectAndMask(): void;
    /** Select › Color Range…: select by colour, within a fuzziness. */
    colorRange(): void;
    /** Edit › Puppet Warp, Edit › Transform › Distort / Perspective: the warp tool in that mode. */
    warp(mode: 'perspective' | 'distort' | 'puppet' | 'warp'): void;
    /** Toggle or inspect stacked notebook view mode. */
    isNotebookMode?(): boolean;
    toggleNotebookMode?(): void;
    /** Switch to page `index`, optionally centering it in the viewport. */
    switchPage?(index: number, reveal?: boolean): void;
    /** Reveal the active page in the viewport after adding/duplicating/moving. */
    revealActivePage?(): void;
    /** Prompt the user to move the active page to a topic (or remove it from its topic). */
    movePageToTopic?(): void;
    /** Copy typed text from the current page, current chapter, or whole notebook as Markdown + JSON. */
    copyNotebookText?(scope: 'page' | 'topic' | 'notebook', topicId?: string): void;
    /** Copy current chapter as a quiz or flashcards LLM prompt. */
    copyChapterStudyPrompt?(kind: 'quiz' | 'flashcards', topicId?: string): void;
    /** Open the Find & Replace bar across notebook text layers. */
    openFind?(): void;
    /** Export the notebook (or a topic / page range) as a PDF file. */
    exportPdf?(initialTopicId?: string): void;
  };
}

export interface Command {
  /** PhotoCraft's id where one exists, e.g. `edit.copy`. */
  readonly id: string;
  /** A string, or a function of the moment ("Undo Opacity"). */
  readonly label: string | ((c: CommandContext) => string);
  /** Top-level menu, then any submenu. Absent: keyboard or console only. */
  readonly menu?: readonly string[];
  /** Shown in the menu and matched by the keyboard, e.g. `Ctrl+Shift+V`. */
  readonly shortcut?: string;
  /** A separator goes above this item in its menu. */
  readonly separatorBefore?: boolean;
  /**
   * False when it cannot run, or a sentence saying why: the menu shows it as
   * the item's tooltip and a shortcut reports it in the status bar, so a
   * refusal says why instead of doing nothing.
   */
  enabled?(c: CommandContext): boolean | string;
  /**
   * The command reads and writes tiles, never `layer.canvas`: on a document or
   * layer above 16384 px it does not need every layer warm first, and warming
   * them is what runs a huge document out of memory. Only set it on a command
   * verified not to touch a whole-layer canvas at that size (Fill, Clear, the
   * flips, Merge Down, the selection commands).
   */
  readonly tileNative?: boolean;
  /**
   * 'selection': the command reads pixels of the selected layers only (and of
   * what a selected group holds), so only those are decoded before it runs.
   * Without it the whole document is: at 4,096 layers Copy waited three
   * seconds for 2,800 tile decodes, and a paste pressed meanwhile brought back
   * the clipboard's previous content.
   */
  readonly reads?: 'selection';
  run(c: CommandContext): void | Promise<void>;
}

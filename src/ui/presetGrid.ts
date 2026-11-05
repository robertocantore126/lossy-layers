/**
 * The preset grid, as Photopea draws it: a folder row, then a grid of tip
 * thumbnails with the tip's size written under each.
 *
 * A cell is the tip itself rather than a stroke and a name. The picture is what
 * the brush does, and the name is on the cell as its tooltip and its accessible
 * label, so nothing is hidden — it is just not printed twice. The folder rows
 * are the groups the presets sort into, and the only text the grid writes.
 *
 * A cell's own menu is Photoshop's "Name Change / Delete": rows a caller cannot
 * carry out are listed greyed with the reason, which is how every other menu in
 * the app says what it does not have.
 */
import { ctx2d } from '../core/canvas';
import { el } from './controls';
import { popMenu, type PopItem } from './popMenu';

export interface GridCell {
  /** What the cell is called. Never printed: the tip is the picture. */
  name: string;
  /** The folder the cell sits under. */
  group: string;
  /** Written under the tip, as Photopea writes a preset's size. */
  size: string;
  /** The tip, drawn by the engine at whatever size it was drawn. */
  picture: HTMLCanvasElement;
  /** The brush in hand: the cell is marked the way a selected row is. */
  current?: boolean;
  pick(): void;
  /** The cell's own menu, with its reason for every row the app cannot do. */
  menu?: readonly PopItem[];
}

/** The tip's thumbnail in a cell, in device pixels (the box is 24 CSS px). */
const DAB = 48;

export function presetGrid(cells: readonly GridCell[]): HTMLElement {
  const box = el('div', 'imageset');
  let group: string | null = null;
  for (const c of cells) {
    if (c.group !== group) {
      group = c.group;
      const head = el('div', 'listitem head');
      head.append(el('i', 'folder'), el('span', 'head-name', group));
      box.appendChild(head);
    }
    const cell = el('button', 'cell');
    cell.type = 'button';
    cell.title = `${c.name} — ${c.size} px`;
    cell.setAttribute('aria-label', c.name);
    const cv = el('canvas');
    cv.width = DAB;
    cv.height = DAB;
    ctx2d(cv).drawImage(c.picture, 0, 0, DAB, DAB);
    cell.append(cv, el('span', 'cell-size', c.size));
    if (c.current) {
      cell.classList.add('on');
      cell.setAttribute('aria-current', 'true');
    }
    cell.addEventListener('click', c.pick);
    if (c.menu) {
      cell.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        popMenu(cell, c.menu!, 'right');
      });
    }
    box.appendChild(cell);
  }
  return box;
}

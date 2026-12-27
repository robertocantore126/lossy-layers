/**
 * The tool strip as Photoshop has it: the slots, their order, and what each
 * one's flyout holds.
 *
 * This file says where a tool sits; the tool itself still says what it is —
 * its label, its letter, its icon — and the registry is still what decides
 * whether picking it works. A slot entry naming a tool the registry does not
 * have is not dropped: it is listed greyed, so the strip reads as Photoshop's
 * with the app's gaps showing, instead of looking like there is nothing left
 * to want.
 *
 * Two rules keep it honest:
 *
 * - A tool the registry has and this file does not mention is still shown: it
 *   joins its own group, which is how a plugin's tool gets a button.
 * - A slot whose every entry is missing gets a greyed button of its own — the
 *   Pen is in the strip, greyed, not absent.
 */
import type { Tool } from '../tools/types';
import { allTools } from '../tools/registry';

/** What a greyed entry says when there is nothing more to say. */
export const NOT_YET = 'Not in Lossy yet.';

export interface SlotEntry {
  /** The registry id, when the app has the tool. */
  tool?: string;
  label: string;
  shortcut?: string;
  icon: string;
  /** Why it is greyed, for an entry the app does not have. */
  reason?: string;
}

export interface ToolSlot {
  /** The button's key, shared by every entry the slot holds. */
  group: string;
  /** What the button shows when nothing in the slot exists. */
  label: string;
  icon: string;
  /** Why the whole slot is greyed, when none of it exists. */
  reason?: string;
  entries: SlotEntry[];
}

/** A tool the app has: its label, letter and icon come from the tool itself. */
const tool = (id: string): SlotEntry => ({ tool: id, label: id, icon: '' });
/** A tool Photoshop has and the app does not: listed greyed, never picked. */
const gone = (label: string, icon: string, shortcut?: string, reason?: string): SlotEntry =>
  ({ label, icon, shortcut, reason });

// The icons for tools the app does not have. Drawn in the tools' own style: a
// 24x24 stroked viewBox, no fills, so a greyed entry sits level with the rest.
const I = {
  artboard: '<path d="M7 3H3v4M17 3h4v4M21 17v4h-4M7 21H3v-4"/><path d="M10 3v18M14 3v18M3 10h18M3 14h18"/>',
  rowMarquee: '<rect x="2" y="10" width="20" height="4" rx="1"/><path d="M8 12h8"/>',
  colMarquee: '<rect x="10" y="2" width="4" height="20" rx="1"/><path d="M12 8v8"/>',
  perspectiveCrop: '<path d="M7 4h10l4 16H3z"/><path d="M10 8h4"/>',
  slice: '<rect x="4" y="4" width="16" height="16"/><path d="M12 4v16M4 12h16"/>',
  sampler: '<circle cx="12" cy="12" r="3"/><path d="M12 3v6M12 15v6M3 12h6M15 12h6"/>',
  patch: '<path d="M9 4h11v11"/><path d="M15 20H4V9"/><path d="m9 4-5 5M15 20l5-5"/>',
  contentMove: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="m9 9-3 3 3 3M15 9l3 3-3 3"/>',
  redEye: '<path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/><path d="M5 19 19 5"/>',
  pencil: '<path d="m4 20 1-4L16 5l3 3L8 19z"/><path d="m14 7 3 3"/>',
  colorReplace: '<path d="m5 19 2-6 8-7 3 3-8 8z"/><path d="m13 6 3 3"/><path d="M20 13c1.2 1.6 1.8 2.7 1.8 3.5a1.8 1.8 0 0 1-3.6 0c0-.8.6-1.9 1.8-3.5z"/>',
  mixerBrush: '<path d="m4 20 1-4 9-9 4 4-9 9z"/><path d="m13 7 4 4"/><path d="M5 5c2-2 4 2 6 0"/><path d="M5 5v2"/>',
  patternStamp: '<path d="M8 8 9 4h6l1 4 3 3H5z"/><rect x="4" y="15" width="16" height="5"/><path d="M4 17h16"/>',
  artHistory: '<path d="M4 20 6 14l7-7 4 4-7 7z"/><path d="M4 8a8 8 0 0 1 13-4"/><path d="M18 2v4h-4"/>',
  pen: '<path d="m12 3 4 8-4 10-4-10z"/><path d="M8 11h8"/><circle cx="12" cy="13" r="1"/>',
  penFreeform: '<path d="m13 3 4 8-4 10-4-10z"/><path d="M3 20c3-2 5 1 8-1"/>',
  penCurvature: '<path d="M4 19c0-9 16-9 16-13"/><circle cx="4" cy="19" r="1.5"/><circle cx="20" cy="6" r="1.5"/>',
  anchorAdd: '<path d="m10 4 4 7-4 7-4-7z"/><path d="M19 15v6M16 18h6"/>',
  anchorDel: '<path d="m10 4 4 7-4 7-4-7z"/><path d="M16 18h6"/>',
  anchorConvert: '<path d="m4 20 8-14 8 6"/><path d="M4 20h5"/><circle cx="12" cy="6" r="1.5"/>',
  typeVertical: '<path d="M7 5h10M12 5v10"/><path d="m12 20-2-3h4z"/>',
  typeMask: '<path d="M8 5h8M12 5v8"/><path d="M7 19h10" stroke-dasharray="2 2"/>',
  pathSelect: '<path d="M4 20c6 0 6-14 14-14"/><path d="m6 3 6 15 2-5 5-2z" fill="currentColor" stroke="none"/>',
  directSelect: '<path d="M4 20c6 0 6-14 14-14"/><path d="m6 3 6 15 2-5 5-2z"/>',
  shapeRounded: '<rect x="3" y="6" width="18" height="12" rx="5"/>',
  object3d: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m12 12 8-4.5M12 12v9M12 12 4 7.5"/>',
  rotateView: '<path d="M20 12a8 8 0 1 1-2.5-5.8"/><path d="M20 4v5h-5"/><circle cx="12" cy="12" r="2.5"/>',
  quickMask: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none"/>',
  screenMode: '<rect x="3" y="5" width="18" height="12" rx="1"/><path d="M9 20h6"/>',
};

/**
 * Photoshop's strip, top to bottom. Every tool the registry registers is named
 * somewhere in here; the ones the app lacks are `gone`.
 */
export const TOOL_LAYOUT: readonly ToolSlot[] = [
  {
    group: 'move', label: 'Move', icon: '<path d="M12 3v18M3 12h18"/><path d="m12 3-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
    entries: [
      tool('move'),
      // Where the app's transform tool lives: Photoshop has it in Edit, and in
      // the move tool's options bar; its own slot would be a button no other
      // version of Photoshop has.
      tool('transform'),
      tool('warp'),
      gone('Artboard', I.artboard, 'V'),
    ],
  },
  {
    group: 'marquee', label: 'Marquee', icon: '<path d="M3 8V5h3M18 5h3v3M21 16v3h-3M6 19H3v-3"/><path d="M10 5h4M10 19h4M5 10v4M19 10v4"/>',
    entries: [
      tool('rect-marquee'),
      tool('ellipse-marquee'),
      gone('Single Row Marquee', I.rowMarquee, 'M'),
      gone('Single Column Marquee', I.colMarquee, 'M'),
    ],
  },
  {
    group: 'lasso', label: 'Lasso', icon: '<path d="M12 5c5 0 8 3 8 6.5S16 18 12 18c-2 0-3-.6-3-2"/>',
    entries: [tool('lasso'), tool('polygon-lasso'), tool('magnetic-lasso')],
  },
  {
    group: 'wand', label: 'Selection', icon: '<path d="M4 20 15 9"/><path d="m14 5 5 5"/>',
    entries: [
      // Photoshop's W group, in its order.
      tool('object-selection'),
      tool('quick-selection'),
      tool('magic-wand'),
    ],
  },
  {
    group: 'crop', label: 'Crop', icon: '<path d="M6 2v16h16"/><path d="M2 6h16v16"/>',
    entries: [
      tool('crop'),
      gone('Perspective Crop', I.perspectiveCrop, 'C'),
      gone('Slice', I.slice, 'C'),
      gone('Slice Select', I.slice, 'C'),
    ],
  },
  {
    group: 'eyedropper', label: 'Eyedropper', icon: '<path d="m3 21 1-4 9-9"/><path d="m11 6 7 7 3-3-7-7z"/>',
    entries: [
      tool('eyedropper'),
      // Photoshop keeps the measuring, noting and counting tools in this
      // slot's flyout; the app's are here for the same reason.
      tool('ruler'),
      tool('note'),
      tool('count'),
      gone('Color Sampler', I.sampler, 'I'),
    ],
  },
  {
    group: 'healing', label: 'Healing', icon: '<path d="M9 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12"/><circle cx="14" cy="14" r="5"/>',
    entries: [
      tool('spot-healing'),
      tool('healing-brush'),
      gone('Patch', I.patch, 'J'),
      gone('Content-Aware Move', I.contentMove, 'J'),
      gone('Red Eye', I.redEye, 'J'),
    ],
  },
  {
    group: 'brush', label: 'Brush', icon: '<path d="M4 20c2 0 3-1 3-3l1-4 9-9 4 4-9 9-4 1c-1 1-2 2-4 2z"/><path d="m13 7 4 4"/>',
    entries: [
      tool('brush'),
      tool('pixel-brush'),
      tool('ink-pen'),
      tool('spline-brush'),
      tool('sai-curve'),
      tool('sai-line'),
      tool('sai-pen'),
      tool('feather-brush'),
      tool('cel-shadow'),
      tool('cel-highlight'),
      gone('Pencil', I.pencil, 'B'),
      gone('Color Replacement', I.colorReplace, 'B'),
      gone('Mixer Brush', I.mixerBrush, 'B'),
    ],
  },
  {
    group: 'clone', label: 'Clone Stamp', icon: '<path d="M8 8 9 4h6l1 4 3 3H5z"/><rect x="4" y="15" width="16" height="5"/>',
    entries: [tool('clone-stamp'), gone('Pattern Stamp', I.patternStamp, 'S')],
  },
  {
    group: 'history', label: 'History Brush', icon: '<path d="m4 20 2-6 7-7 4 4-7 7z"/><path d="M4 8a8 8 0 0 1 13-4"/><path d="M18 2v4h-4"/>',
    entries: [tool('history-brush'), gone('Art History Brush', I.artHistory, 'Y')],
  },
  {
    group: 'eraser', label: 'Eraser', icon: '<path d="m13 5 6 6-7.5 7.5H8L4.5 15z"/><path d="M8.5 19H20"/>',
    entries: [tool('eraser'), tool('feather-eraser'), tool('magic-eraser'), tool('background-eraser')],
  },
  {
    group: 'gradient', label: 'Gradient', icon: '<rect x="3" y="4" width="18" height="16"/><path d="M6 17h12M6 14h9M6 8h5"/>',
    entries: [tool('gradient'), tool('paint-bucket')],
  },
  {
    group: 'retouch', label: 'Blur', icon: '<path d="M12 3c4 5 6 8 6 10.5A6 6 0 0 1 6 14c0-2.5 2-5.5 6-11z"/>',
    entries: [tool('blur'), tool('sharpen'), tool('smudge')],
  },
  {
    group: 'tone', label: 'Dodge', icon: '<circle cx="12" cy="12" r="7"/><path d="M12 5v14M5 12h14"/>',
    entries: [tool('dodge'), tool('burn'), tool('sponge')],
  },
  {
    group: 'pen', label: 'Pen', icon: I.pen, reason: 'Paths are not in Lossy: there is no path to draw or fill.',
    entries: [
      gone('Pen', I.pen, 'P'),
      gone('Freeform Pen', I.penFreeform, 'P'),
      gone('Curvature Pen', I.penCurvature, 'P'),
      gone('Add Anchor Point', I.anchorAdd, 'P'),
      gone('Delete Anchor Point', I.anchorDel, 'P'),
      gone('Convert Point', I.anchorConvert, 'P'),
    ],
  },
  {
    group: 'text', label: 'Type', icon: '<path d="M5 6h14M12 6v13"/>',
    entries: [
      tool('text'),
      gone('Vertical Type', I.typeVertical, 'T'),
      gone('Horizontal Type Mask', I.typeMask, 'T'),
      gone('Vertical Type Mask', I.typeMask, 'T'),
    ],
  },
  {
    group: 'path', label: 'Path Selection', icon: I.pathSelect, reason: 'Paths are not in Lossy: there is no path to select.',
    entries: [gone('Path Selection', I.pathSelect, 'A'), gone('Direct Selection', I.directSelect, 'A')],
  },
  {
    group: 'shapes', label: 'Shape', icon: '<rect x="3" y="4" width="18" height="16"/>',
    entries: [
      tool('rectangle-shape'),
      gone('Rounded Rectangle', I.shapeRounded, 'U'),
      tool('ellipse-shape'),
      tool('polygon-shape'),
      tool('triangle-shape'),
      tool('line-shape'),
      tool('custom-shape'),
      gone('3D Object', I.object3d, 'U'),
    ],
  },
  {
    group: 'navigation', label: 'Hand', icon: '<path d="M8 12V6a1.5 1.5 0 0 1 3 0v5"/><path d="M11 11V5a1.5 1.5 0 0 1 3 0v6"/><path d="M14 11V7a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-6 6h-1a5 5 0 0 1-5-5v-2"/>',
    entries: [tool('hand'), gone('Rotate View', I.rotateView, 'H')],
  },
  {
    group: 'zoom', label: 'Zoom', icon: '<circle cx="11" cy="11" r="7"/><path d="m16 16 5 5M8 11h6M11 8v6"/>',
    entries: [tool('zoom')],
  },
  {
    group: 'quick-mask', label: 'Quick Mask Mode', icon: I.quickMask, reason: 'Subtract and intersect are painted straight into the selection; there is no quick mask to edit.',
    entries: [gone('Edit in Quick Mask Mode', I.quickMask, 'Q')],
  },
  {
    group: 'screen', label: 'Screen Mode', icon: I.screenMode, reason: 'The view is windowed only: the panel docks are not built to be taken away.',
    entries: [gone('Cycle Screen Mode', I.screenMode, 'F')],
  },
];

/** The slot a tool sits in, or null when the layout does not mention it. */
function slotOf(id: string): ToolSlot | null {
  return TOOL_LAYOUT.find((s) => s.entries.some((e) => e.tool === id)) ?? null;
}

/** A tool's strip group: the layout's slot, or the tool's own group. */
export function groupOfTool(t: Tool): string {
  return slotOf(t.id)?.group ?? t.group ?? t.id;
}

/**
 * The slots as the strip builds them: the layout in order, with every tool the
 * registry has that the layout does not mention added to its group — a new
 * button when the group is new, an entry in the existing button when it is not.
 */
export function toolSlots(): ToolSlot[] {
  const slots = TOOL_LAYOUT.map((s): ToolSlot => ({ ...s, entries: [...s.entries] }));
  const placed = new Set(slots.flatMap((s) => s.entries.map((e) => e.tool)));
  for (const t of allTools()) {
    if (placed.has(t.id)) continue;
    const key = t.group ?? t.id;
    let slot = slots.find((s) => s.group === key);
    if (!slot) {
      slot = { group: key, label: t.label, icon: t.icon, entries: [] };
      slots.push(slot);
    }
    slot.entries.push({ tool: t.id, label: t.label, shortcut: t.shortcut, icon: t.icon });
  }
  return slots;
}

/**
 * The menus as Photoshop has them: the entries, their order, their groups and
 * the shortcuts Photoshop prints beside them.
 *
 * A command is a command: the registry is still what runs, and what decides
 * whether an entry can run right now. This file adds only what the registry
 * cannot say — Photoshop's order and wording, and the entries the app does not
 * have. An entry with a `command` the registry does not know is not dropped:
 * it is drawn greyed (`NOT_YET`), which is the whole point of keeping the list
 * whole. So a missing feature looks missing, not absent, and when it lands the
 * entry starts working with no edit here.
 *
 * Commands the registry has that this file does not mention are still shown:
 * the menu bar appends them, grouped as the command asks, which is how the
 * filters, the adjustment layers and a plugin's own commands get in.
 */
export interface MenuEntry {
  /** A separator line before this entry. */
  separator?: true;
  /** The command to run. One the registry lacks leaves the entry greyed. */
  command?: string;
  /** Photoshop's wording, when it differs from the command's own. */
  label?: string;
  /** What Photoshop prints at the right. Used for entries with no command: a
   *  shortcut shown on something that cannot run would be a lie. */
  shortcut?: string;
  /** Why the entry is greyed, when "not here yet" is not the whole story. */
  reason?: string;
  /** A submenu, which the registry's two-level paths cannot always express. */
  sub?: MenuEntry[];
}

export interface MenuLayout {
  readonly name: string;
  readonly items: readonly MenuEntry[];
}

/** What a greyed entry says when there is nothing more to say. */
export const NOT_YET = 'Not in Lossy yet.';

const cmd = (command: string, label?: string): MenuEntry => (label ? { command, label } : { command });
const gone = (label: string, shortcut?: string, reason?: string): MenuEntry => ({ label, shortcut, reason });
const sub = (label: string, items: MenuEntry[]): MenuEntry => ({ label, sub: items });
const sep: MenuEntry = { separator: true };

/** Layer › Layer Style, in Photoshop's order: the ten effects sit in between. */
const layerStyle: MenuEntry[] = [
  cmd('layer.layerStyle.blendingOptions'),
  sep,
  cmd('layer.layerStyle.dropShadow'),
  cmd('layer.layerStyle.innerShadow'),
  cmd('layer.layerStyle.outerGlow'),
  cmd('layer.layerStyle.innerGlow'),
  cmd('layer.layerStyle.bevelEmboss'),
  cmd('layer.layerStyle.satin'),
  cmd('layer.layerStyle.colorOverlay'),
  cmd('layer.layerStyle.gradientOverlay'),
  cmd('layer.layerStyle.patternOverlay'),
  cmd('layer.layerStyle.stroke'),
  sep,
  cmd('layer.layerStyle.copy'),
  cmd('layer.layerStyle.paste'),
  cmd('layer.layerStyle.clear'),
  sep,
  cmd('layer.layerStyle.globalLight'),
  gone('Create Layers', '', 'A layer style is drawn where the layer is; there are no effect layers to make.'),
  cmd('layer.layerStyle.hideAllEffects'),
  sep,
  gone('Scale Effects…', '', 'Effects are drawn at the scale of the picture they sit on; there is nothing to scale.'),
];

/** Image › Adjustments, in Photoshop's order; what the app lacks is greyed. */
const adjustments: MenuEntry[] = [
  cmd('filter.levels', 'Brightness/Contrast…'),
  cmd('filter.levels-io', 'Levels…'),
  cmd('filter.curves', 'Curves…'),
  cmd('filter.exposure', 'Exposure…'),
  cmd('filter.white-balance', 'White Balance…'),
  sep,
  cmd('filter.vibrance', 'Vibrance…'),
  cmd('filter.hue-saturation', 'Hue/Saturation…'),
  cmd('filter.color-balance', 'Color Balance…'),
  cmd('filter.black-white', 'Black & White…'),
  cmd('filter.photo-filter', 'Photo Filter…'),
  cmd('filter.channel-mixer', 'Channel Mixer…'),
  cmd('filter.color-grading', 'Color Grading…'),
  gone('Color Lookup…'),
  sep,
  cmd('filter.invert', 'Invert'),
  cmd('filter.posterize', 'Posterize…'),
  cmd('filter.threshold', 'Threshold…'),
  cmd('filter.gradient-map', 'Gradient Map…'),
  sep,
  cmd('filter.selective-color', 'Selective Color…'),
  cmd('filter.shadows-highlights', 'Shadows/Highlights…'),
  gone('HDR Toning…'),
  sep,
  cmd('image.adjustments.desaturate', 'Desaturate'),
  gone('Match Color…'),
  cmd('filter.replace-color', 'Replace Color…'),
  cmd('image.adjustments.equalize', 'Equalize'),
];

export const MENU_LAYOUT: readonly MenuLayout[] = [
  {
    name: 'File',
    items: [
      cmd('file.new', 'New…'),
      cmd('file.open', 'Open…'),
      gone('Open As…', 'Alt+Ctrl+O'),
      sub('Open Recent', [
        gone('Clear Recent Items'),
      ]),
      sep,
      gone('Close', 'Ctrl+W'),
      gone('Close All', 'Alt+Ctrl+W'),
      sep,
      cmd('file.saveProject', 'Save'),
      cmd('file.saveProjectAs', 'Save As…'),
      gone('Save a Copy…', 'Alt+Ctrl+S'),
      sep,
      cmd('file.export', 'Export Image…'),
      cmd('file.exportClean', 'Export Clean Image…'),
      cmd('file.exportPdf', 'Export Notebook as PDF…'),
      sep,
      gone('Print…', 'Ctrl+P', 'Lossy writes image files; printing is not part of it.'),
      gone('Print One Copy', 'Alt+Shift+Ctrl+P'),
      sep,
      gone('File Info…', 'Alt+Shift+Ctrl+I'),
      sep,
      sub('Automate', [gone('Batch…'), gone('PDF Presentation…'), gone('Contact Sheet II…'), gone('Photomerge…')]),
      sub('Scripts', [gone('Browse…'), gone('Image Processor…'), gone('Delete All Empty Layers'), gone('Flatten All Layer Effects')]),
      sep,
      gone('Revert', 'F12'),
    ],
  },
  {
    name: 'Edit',
    items: [
      // The label is the command's own: it names what it would undo.
      cmd('edit.undo'),
      cmd('edit.redo'),
      gone('Toggle Last State', 'Ctrl+Alt+Z'),
      sep,
      cmd('edit.cut'),
      cmd('edit.copy'),
      cmd('edit.copyMerged'),
      cmd('edit.paste'),
      sub('Paste Special', [
        cmd('edit.pasteSpecial.pasteInPlace', 'Paste in Place'),
        gone('Paste Into'),
      ]),
      cmd('edit.clear'),
      sep,
      cmd('edit.fill'),
      gone('Stroke…'),
      sep,
      cmd('edit.find', 'Find…'),
      sep,
      gone('Content-Aware Fill…'),
      gone('Content-Aware Scale…', 'Alt+Shift+Ctrl+C'),
      cmd('edit.puppetWarp', 'Puppet Warp'),
      gone('Perspective Warp'),
      cmd('edit.freeTransform'),
      sub('Transform', [
        cmd('edit.freeTransform', 'Scale'),
        cmd('edit.freeTransform', 'Rotate'),
        gone('Skew'),
        cmd('edit.transform.distort', 'Distort'),
        cmd('edit.transform.perspective', 'Perspective'),
        cmd('edit.transform.warp', 'Warp'),
        sep,
        cmd('edit.transform.rotate180', 'Rotate 180°'),
        cmd('edit.transform.rotate90cw', 'Rotate 90° Clockwise'),
        cmd('edit.transform.rotate90ccw', 'Rotate 90° Counter Clockwise'),
        sep,
        cmd('edit.transform.flipHorizontal', 'Flip Horizontal'),
        cmd('edit.transform.flipVertical', 'Flip Vertical'),
      ]),
      sep,
      gone('Define Brush Preset…'),
      gone('Define Pattern…'),
      gone('Define Custom Shape…'),
      sep,
      sub('Purge', [
        cmd('edit.purge.undo', 'Undo'),
        cmd('edit.purge.histories', 'Histories'),
        cmd('edit.purge.clipboard', 'Clipboard'),
        cmd('edit.purge.effects', 'Effects'),
        cmd('edit.purge.mips', 'Mips'),
        cmd('edit.purge.cells', 'Crunch Cells'),
        cmd('edit.purge.all', 'All'),
      ]),
      sep,
      sub('Preferences', [
        cmd('preferences.performance', 'Performance…'),
        gone('General…', 'Ctrl+K'),
        gone('Interface…'),
        gone('Tools…'),
        sep,
        gone('Plugins…'),
      ]),
    ],
  },
  {
    name: 'Image',
    items: [
      sub('Mode', [
        gone('Bitmap'),
        gone('Grayscale'),
        gone('Duotone'),
        gone('Indexed Color'),
        gone('RGB Color'),
        gone('CMYK Color'),
        gone('Lab Color'),
        gone('Multichannel'),
        sep,
        gone('8 Bits/Channel'),
        gone('16 Bits/Channel'),
        gone('32 Bits/Channel'),
        sep,
        gone('Color Table…'),
      ]),
      sub('Adjustments', adjustments),
      cmd('image.autoTone'),
      cmd('image.autoContrast'),
      cmd('image.autoColor'),
      sep,
      sub('Image Rotation', [
        cmd('image.imageRotation.rotate180', '180°'),
        cmd('image.imageRotation.rotate90cw', '90° Clockwise'),
        cmd('image.imageRotation.rotate90ccw', '90° Counter Clockwise'),
        gone('Arbitrary…'),
        sep,
        cmd('image.imageRotation.flipCanvasHorizontal', 'Flip Canvas Horizontal'),
        cmd('image.imageRotation.flipCanvasVertical', 'Flip Canvas Vertical'),
      ]),
      cmd('image.cropToSelection', 'Crop'),
      cmd('image.trim', 'Trim'),
      cmd('image.revealAll'),
      sep,
      gone('Duplicate…'),
      gone('Apply Image…'),
      gone('Calculations…'),
      sep,
      cmd('image.imageSize'),
      cmd('image.canvasSize'),
    ],
  },
  {
    name: 'Layer',
    items: [
      sub('New', [
        cmd('layer.new.layer', 'Layer…'),
        gone('Layer from Background…'),
        cmd('layer.newGroup', 'Group…'),
        cmd('layer.group', 'Group from Layers…'),
        sep,
        cmd('layer.new.viaCopy', 'Layer via Copy'),
        cmd('layer.new.viaCut', 'Layer via Cut'),
      ]),
      cmd('layer.duplicate', 'Duplicate Layer…'),
      cmd('layer.delete', 'Delete Layer'),
      sep,
      sub('Layer Style', layerStyle),
      sub('New Fill Layer', [cmd('layer.newFillLayer.solidColor'), gone('Gradient…'), gone('Pattern…')]),
      gone('Layer Content Options…'),
      sep,
      sub('Type', [gone('Create Work Path'), gone('Convert to Shape'), cmd('layer.rasterizeType', 'Rasterize Type'), gone('Convert to Paragraph Text')]),
      sub('Rasterize', [
        cmd('layer.rasterizeType', 'Type'),
        gone('Shape'),
        cmd('layer.layerStyle.rasterize', 'Layer Style'),
        gone('Smart Object'),
      ]),
      sep,
      cmd('layer.group', 'Group Layers'),
      cmd('layer.ungroup', 'Ungroup Layers'),
      cmd('layer.hideLayers'),
      cmd('layer.lockAll', 'Lock / Unlock Layer'),
      sep,
      sub('Arrange', [
        cmd('layer.arrange.bringToFront'),
        cmd('layer.arrange.bringForward'),
        cmd('layer.arrange.sendBackward'),
        cmd('layer.arrange.sendToBack'),
        sep,
        cmd('layer.arrange.reverse', 'Reverse Layer Order'),
      ]),
      sep,
      cmd('layer.clippingMask'),
      cmd('layer.releaseAllClipping', 'Release All Clipping Masks'),
      sep,
      cmd('layer.mergeDown'),
      cmd('layer.mergeLayers'),
      cmd('layer.mergeVisible'),
      cmd('layer.flatten'),
      sep,
      sub('Matting', [gone('Color Decontaminate'), gone('Remove White Matte'), gone('Remove Black Matte')]),
    ],
  },
  {
    name: 'Select',
    items: [
      cmd('select.all', 'All'),
      cmd('select.deselect', 'Deselect'),
      cmd('select.reselect', 'Reselect'),
      cmd('select.inverse', 'Inverse'),
      sep,
      cmd('select.allLayers', 'All Layers'),
      cmd('select.deselectLayers'),
      gone('Similar Layers'),
      sep,
      cmd('select.colorRange', 'Color Range…'),
      gone('Focus Area…'),
      cmd('select.subject', 'Subject'),
      gone('Sky'),
      cmd('select.selectAndMask', 'Select and Mask…'),
      sep,
      sub('Modify', [
        cmd('select.modify.border'),
        cmd('select.modify.smooth'),
        cmd('select.modify.expand'),
        cmd('select.modify.contract'),
        cmd('select.modify.feather'),
      ]),
      sep,
      gone('Grow'),
      gone('Similar'),
      sep,
      gone('Transform Selection'),
      sep,
      gone('Save Selection…'),
      gone('Load Selection…'),
    ],
  },
  {
    name: 'Filter',
    items: [
      cmd('filter.lastFilter'),
      cmd('filter.lastFilterSettings'),
      sep,
      gone('Filter Gallery…'),
      gone('Liquify…', 'Shift+Ctrl+X'),
      gone('Vanishing Point…', 'Alt+Ctrl+V'),
      gone('Camera Raw Filter…', 'Shift+Ctrl+A'),
      cmd('filter.lens-correction', 'Lens Correction…'),
      gone('Adaptive Wide Angle…'),
      sep,
      // The app's own filters follow, grouped as they ask to be: the menu bar
      // appends every filter command this file does not mention.
    ],
  },
  {
    name: 'View',
    items: [
      cmd('view.zoom200', '200%'),
      cmd('view.actualPixels', '100%'),
      cmd('view.zoom50', '50%'),
      cmd('view.fit', 'Fit on Screen'),
      gone('Fill Screen'),
      sep,
      cmd('view.zoomIn'),
      cmd('view.zoomOut'),
      sep,
      gone('Rulers', 'Ctrl+R'),
      sub('Guides', [gone('New Guide…'), gone('New Guide Layout…'), sep, gone('Show Guides'), gone('Lock Guides'), gone('Clear Guides')]),
      gone('Smart Guides', 'Ctrl+U'),
      gone('Grid', "Ctrl+'"),
      gone('Slices'),
      sep,
      sub('Show', [
        gone('Selection Edges', 'Ctrl+H'),
        gone('Target Path'),
        gone('Grid'),
        gone('Guides'),
        gone('Smart Guides'),
        gone('Pixel Grid'),
        gone('Layer Edges'),
        gone('Annotations'),
        gone('Count'),
      ]),
      sep,
      cmd('view.clean', 'Clean Only'),
      cmd('view.compressed', 'Compressed Only'),
      sep,
      cmd('view.notebookMode'),
      sep,
      cmd('view.showRedrawRegions'),
      sep,
      sub('Screen Mode', [gone('Standard Screen Mode'), gone('Full Screen Mode With Menu Bar'), gone('Full Screen Mode')]),
    ],
  },
  {
    name: 'Page',
    items: [
      cmd('page.add'),
      cmd('page.addSubpage'),
      cmd('page.duplicate'),
      cmd('page.delete'),
      sep,
      cmd('page.indent'),
      cmd('page.outdent'),
      cmd('page.moveUp'),
      cmd('page.moveDown'),
      sep,
      cmd('page.prev'),
      cmd('page.next'),
      sep,
      cmd('page.newTopic'),
      cmd('page.moveToTopic'),
      cmd('page.deleteTopic'),
      sep,
      sub('Copy Text', [
        cmd('page.copyPageText'),
        cmd('page.copyTopicText'),
        cmd('page.copyNotebookText'),
        sep,
        cmd('page.copyChapterQuizPrompt'),
        cmd('page.copyChapterFlashcardsPrompt'),
      ]),
    ],
  },
];

/** The layout for one menu, or undefined for a menu only the registry knows. */
export function layoutFor(name: string): MenuLayout | undefined {
  return MENU_LAYOUT.find((m) => m.name === name);
}
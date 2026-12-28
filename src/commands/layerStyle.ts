import { anyEffectsShown, copyLayerStyle, hasCopiedStyle, pasteLayerStyle, setAllEffectsVisible } from '../effects/ops';
import { EFFECT_KINDS, EFFECT_LABELS, styleIsActive, styleItems } from '../effects/style';
import type { Command, CommandContext } from './types';

/*
 * Layer › Layer Style, with PhotoCraft's command ids: one command per effect
 * (opening the dialog on it, switching it on), Blending Options, the style
 * clipboard, Clear, Global Light and Hide All Effects.
 */

const styleable = (c: CommandContext): boolean => {
  const l = c.store.activeLayer();
  return !!l && l.kind !== 'adjustment';
};
const hasStyle = (c: CommandContext): boolean => !!c.store.activeLayer()?.styles;

function done(c: CommandContext, text: string): void {
  c.store.emit();
  c.refreshChrome();
  c.refresh(false);
  c.status(text);
}

const MENU = ['Layer', 'Layer Style'];

export const LAYER_STYLE_COMMANDS: Command[] = [
  {
    id: 'layer.layerStyle.blendingOptions', label: 'Blending Options…', menu: MENU, separatorBefore: true, reads: 'none', enabled: styleable,
    run: (c) => c.shell.openLayerStyle('blending'),
  },
  ...EFFECT_KINDS.map((kind, i): Command => ({
    id: `layer.layerStyle.${kind}`, label: `${EFFECT_LABELS[kind]}…`, menu: MENU, separatorBefore: i === 0, reads: 'none', enabled: styleable,
    run: (c) => c.shell.openLayerStyle({ kind }),
  })),
  {
    id: 'layer.layerStyle.copy', label: 'Copy Layer Style', menu: MENU, separatorBefore: true, reads: 'none', enabled: hasStyle,
    run: (c) => { if (copyLayerStyle(c.store.activeLayer()!)) c.status('Layer style copied.'); },
  },
  {
    id: 'layer.layerStyle.paste', label: 'Paste Layer Style', menu: MENU, reads: 'none', enabled: (c) => styleable(c) && hasCopiedStyle(),
    run: (c) => {
      const l = c.store.activeLayer();
      if (!l) return;
      c.history.push();
      if (pasteLayerStyle(l)) done(c, 'Layer style pasted.');
    },
  },
  {
    id: 'layer.layerStyle.clear', label: 'Clear Layer Style', menu: MENU, reads: 'none', enabled: hasStyle,
    run: (c) => {
      const l = c.store.activeLayer();
      if (!l?.styles) return;
      c.history.push();
      l.styles = null;
      done(c, 'Layer style cleared.');
    },
  },
  {
    id: 'layer.layerStyle.globalLight', label: 'Global Light…', menu: MENU, separatorBefore: true, reads: 'none', enabled: styleable,
    run: (c) => c.shell.openLayerStyle('blending'),
  },
  {
    id: 'layer.layerStyle.rasterize', label: 'Rasterize Layer Style', menu: MENU, reads: 'active',
    enabled: (c) => {
      const l = c.store.activeLayer();
      return !!l && l.kind !== 'group' && styleIsActive(l.styles);
    },
    run: (c) => {
      const l = c.store.activeLayer();
      if (!l) return;
      const why = c.store.lockReason(l, 'pixels') ?? c.store.lockReason(l, 'position');
      if (why) { c.status(why); return; }
      c.history.push();
      c.store.rasterizeStyle(l);
      done(c, 'Layer style rasterized into the pixels.');
    },
  },
  {
    id: 'layer.layerStyle.hideAllEffects', label: 'Hide / Show All Effects', menu: MENU, reads: 'none',
    enabled: (c) => c.store.doc.layers.some((l) => !!l.styles && styleItems(l.styles).length > 0),
    run: (c) => {
      const show = !anyEffectsShown(c.store.doc);
      c.history.push();
      setAllEffectsVisible(c.store.doc, show);
      done(c, show ? 'All effects shown.' : 'All effects hidden.');
    },
  },
];

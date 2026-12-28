# Layer groups and clipping — progress

Plan: `docs/layer-groups-clipping-plan.md`. Branch `perf/web-engine`. Not merged or pushed.

## Done

| Plan item | What changed | Where |
| --- | --- | --- |
| A1 Multi-selection | Ctrl+click adds or removes a row; Shift+click selects a range of panel rows; the active layer stays the tool target. The selection lives in the Store, outside undo, and is dropped as soon as the active layer changes any other way (new layer, paste). | `store.ts` `selectedLayers`, `isSelected`, `toggleSelected`, `selectRange`; `layerPanel.ts` |
| A2 Group Layers | Ctrl+G groups the whole selection, in order. The group goes inside the deepest group holding all of the selected layers, at the place of the topmost one. A selected layer inside a selected group moves with that group. | `store.ts` `groupActive` |
| A5 Delete / Move on the selection | Delete removes every selected layer (and a group's contents). The Move tool drags every selected layer; other selected layers that are position-locked stay put. A dragged group carries its own origin, so its mask moves with it. | `store.ts` `deleteSelected`; `move.ts` `carriedBy` |
| A6 Group mask | Groups take masks: Add mask, From selection, paint, invert, enable/disable and undo. The mask is document-sized at the group's origin. A masked group is drawn isolated: its contents blend together, then onto the backdrop. Supported on CPU, screen view and bands; the GPU declines such documents (CPU fallback). Saved and opened in `.lossy` and legacy JSON. | `compositor.ts` `applyGroupMask`; `layerTree.ts` `groupMasked`; `store.ts` `addMask`, `selectionToMask`; `lossyFile.ts`; `project.ts` |
| B1 Clipping groups | A group can be clipped (Ctrl+Alt+G, Alt+click on the row) and can be a clipping base. The CPU already rendered both cases; only the commands refused groups. GPU parity is tested. | `builtin.ts` `clipLayer`; `layerPanel.ts` |
| B2 Chains | Releasing a clipped layer also releases the clipped layers above it in the chain (Photoshop). | `store.ts` `toggleClip` |
| B3 Orphan clip | A clipped layer with nothing unclipped below it in its group draws normally. The GPU used it as a base for the clipped layers above it (255/255 off); now it matches the CPU. | `gpu/compositor.ts` `children` |

## Tests

- **`scripts/groups-clipping-regression.html`** (new, in `npm test`). Each case asserts structure and undo/redo, and checks pixels with the CPU composite, `compositeView` at 1× and `compositeView` at 0.5× with an offset rect. Cases:
  - multi-selection;
  - Group Layers on the selection, nested and across groups;
  - delete of a selection;
  - group clipped to a layer, and layer clipped to a group;
  - release in the middle of a chain;
  - orphan clipped layers;
  - group mask, pass-through and isolated, with undo and moved with the group;
  - multi-layer move;
  - `.lossy` save/open, pixel-exact.
- **`scripts/gpu-view-regression.html`** (in `npm run test:gpu`). GPU equals CPU (max 0) for:
  - a group clipped to a layer;
  - a layer clipped to a group;
  - orphan clipped layers;
  - and `supports()` declines a masked group.

  The orphan case fails without the GPU fix.
- **`scripts/layers-regression.html`**: the assertion "group Properties offers no mask" encoded the old behaviour. It now asserts that a group mask is offered.
- **Results:** `npm run build`, `npm test` (13 suites), `npm run test:perf` (13 suites) and `npm run test:gpu` all pass.

## Not done yet

- **A3 Ungroup:** behaves as before. Children are lifted in order, and the group's opacity, mask and effects are dropped silently, with no status message.
- **A5 operations:**
  - Merge Group (Ctrl+E on a group) is still refused;
  - Free Transform on a group is not supported;
  - Move Auto-Select has no "Group" mode.
- **A6 pass-through details:**
  - opacity and mask on a pass-through group mix what its children made of the backdrop back with the backdrop, on both renderers, so an adjustment inside reaches what is below the group.
- **GPU:** documents with group masks use the CPU path.
- **B5 panel gestures:** Alt+click on the line between two rows is not implemented (Alt+click on the row works). The clipping base's name is not underlined.
- **Performance of group masks:** painting a group mask redraws the whole view each frame, because group-mask changes count as a structure change.

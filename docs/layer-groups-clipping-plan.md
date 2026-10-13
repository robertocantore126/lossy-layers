# Layer groups and clipping masks — implementation brief

Branch: work on `perf/web-engine` (or a branch cut from it). Do not merge or push.
Reference behaviour: **Photoshop**. When unsure how something should behave, do what Photoshop does and say so in the progress file.
Write a progress file `docs/layer-groups-clipping-progress.md` as you go (same style as `docs/web-optimization-progress.md`).

## What already exists (read before writing code)

- Data model, `src/core/types.ts`: `Layer.kind === 'group'`, `Layer.parent` (group id or null), `Layer.passThrough` (group default `true`), `Layer.collapsed`, `Layer.clip` (boolean: clipped to the nearest non-clipped sibling below).
- Tree helpers, `src/core/layerTree.ts`: `childrenOf`, `parentOf`, `clipBaseOf`, `panelRows`.
- Store, `src/core/store.ts`: `addGroup`, `groupActive` (wraps **only the active layer**), `ungroup`, `toggleClip`, plus the merge/flatten and delete paths that already look at `clip`.
- Commands, `src/commands/builtin.ts`: `layer.group` (Ctrl+G), `layer.ungroup` (Ctrl+Shift+G), `layer.clippingMask` (Ctrl+Alt+G, refuses groups).
- Layers panel, `src/ui/layerPanel.ts`: indentation by depth, a collapse caret, a `↳` clip mark, Alt+click on a row toggles the clip (refuses groups), drag to reorder, and the pass-through/blend select for groups.
- Rendering. Every one of these paths must give the same picture:
  1. CPU `Compositor.composite` / `plan` / regional buffers (`src/core/compositor.ts`, flags `regionBuffers`, `resolveRegion`).
  2. Screen-resolution view `Compositor.compositeView` (flags `viewComposite`, `tiles`).
  3. Bands for export and thumbnails, `compositeBand` / `readBand` (`bandCompose`, `streamEncode`).
  4. GPU, `src/gpu/compositor.ts` `children()` / `node()` (`gpuCompose`). It already clips to the base unit and isolates non-pass-through groups.
  5. JPEG preview cells (`src/pipeline/cellCache.ts`), which read through 2 and 3.
- File format, `src/io/lossyFile.ts`: groups and clip must round-trip (`tiles`, `lazyOpen`, incremental save).

## Part A — fix and complete groups

Do each item, then test it before the next.

1. **Multi-selection in the Layers panel.** Ctrl+click toggles a row, Shift+click selects a range, and plain click selects one. The active layer is still a single layer (tools paint on it). Store the selection in the Store, not the panel, so commands can use it, and keep it out of undo.
2. **Group Layers (Ctrl+G) on the selection.** Wrap every selected layer in one new pass-through group, placed at the topmost selected layer's position. Keep their relative order and clip flags. If the selected layers have different parents, use the common ancestor, as Photoshop does. With nothing selected but an active layer, keep today's behaviour.
3. **Ungroup (Ctrl+Shift+G).** Lift the children to the group's place, in order. If the group was isolated (not pass-through) or had opacity, a mask or effects, Photoshop drops those properties: do the same, and note that in the status bar.
4. **Drag into and out of groups.** Dropping a row onto a group row's middle puts it inside, at the top of the group. Dropping between rows puts it at that depth. Never allow a group to be dropped into itself or into one of its descendants. Dragging a group moves its whole subtree.
5. **Group operations that must treat the subtree as one unit:**
   - Duplicate: a deep copy with new ids, keeping parent links inside the copy.
   - Delete: removes the group and its contents.
   - Hide: hiding the group hides its contents; children keep their own eye state.
   - Merge Group (Ctrl+E on a group): one raster layer with the group's look, including blend, opacity, mask and effects.
   - Move tool with Auto-Select: picks the group when "Group" mode is chosen, as in Photoshop's Auto-Select Group/Layer.
   - Free Transform on a group: transforms every child.
   - Lock all on a group: locks the children.
6. **Group properties.**
   - Opacity on a pass-through group: Photoshop applies it to each child as if multiplied.
   - Blend mode: any mode other than pass-through isolates the group (this already exists; verify it).
   - Group mask: affects every child.
   - Effects on a group (`styles`): already rendered through the exact effect renderer; verify it.
7. **Nested groups.** At least 8 levels deep must render, save, load and undo correctly. Collapse state is saved in the file.

## Part B — complete clipping masks

1. **Clipping a group.** A group can be clipped to the layer below, and the commands and Alt+click must stop refusing groups. A group can also be a clipping base: layers above it clip to the group's combined alpha. Implement both in every render path listed above, CPU and GPU.
2. **Clipping chains.** Several layers clipped to one base form a chain. Releasing a middle layer releases it and every clipped layer above it, as in Photoshop. Moving a base moves its chain with it. Deleting a base releases the chain.
3. **Base rules, as in Photoshop:**
   - The base's opacity and mask apply to the whole chain.
   - The base's blend mode applies to the whole clipped stack against the backdrop.
   - Each clipped layer uses its own blend mode against the base.
   - A hidden base hides the chain.
   - A clipped layer at the bottom of a group, with nothing below it inside the group, is not clipped. Show it unclipped and keep the flag, as Photoshop does.
4. **Clipping and adjustment layers.** An adjustment clipped to a layer affects only that layer. This already exists in the GPU path (`node(child, group)`); make CPU and GPU agree.
5. **Panel.** Alt+click on the line between two rows toggles clipping, as in Photoshop. Keep the current row Alt+click as well. Clipped rows stay indented with `↳`, and the base's name is underlined.
6. **Paste, duplicate, merge.** Copy/paste of a clipped layer pastes it unclipped. Duplicate keeps the clip. Merge Down onto a base keeps the chain above. Merge Visible bakes everything.

## Rules

- **Undo:** every structural change is one history step and restores exactly: parents, order, clip flags, collapsed state and selection.
- **Shared render rules:** do not add a fourth way to decide "is this clipped / what is the base". Put the rule in `src/core/layerTree.ts` and use it from CPU, GPU, panel and store.
- **Tiles:** keep the optimizations intact. Regional damage must include the whole clipping chain and every ancestor group of a changed layer. A change inside an isolated or masked group invalidates the group's buffer region, not the whole document.
- **GPU:** if a feature cannot be done on the GPU yet, make `GPUCompositor.supports(doc)` return false for that document (CPU fallback). Never draw it wrong.
- **File format:** must stay backward compatible. Old files without the new fields still open. A file saved with groups or clip and opened again must be byte-identical in pixels.

## Tests (required)

Add a browser regression page `scripts/groups-clipping-regression.html` and register it in `npm test` in `package.json`. Runner: `node scripts/run-browser-cdp-checks.mjs <name>`; the page writes `ALL PASS` or `FAIL ...` into `#result`. Look at `scripts/layers-regression.html` for the pattern.

For each item in parts A and B, assert:

- **Structure:** parents, order, clip flags and active layer after the command; then undo, then redo.
- **Pixels:** the result equals a hand-built reference. Composite the expected stack with plain Canvas2D and compare channel by channel (tolerance ≤ 2/255). Do it for:
  - CPU full composite;
  - `compositeView` at scale 0.5 and 1.25 with an offset rect;
  - `readBand`.
- **GPU:** in `scripts/gpu-regression.html` (run with `npm run test:gpu`), the same stacks must match CPU within 3/255. For any stack the GPU declares unsupported, assert that `supports()` returns false.
- **Files:** save, open and compare pixels and structure, with `tiles,lazyOpen` on and off.
- **Regional damage:** paint inside a clipped layer inside an isolated group, then check that the regional composite equals a full composite.

Before you finish, `npm run build`, `npm test`, `npm run test:perf` and `npm run test:gpu` must all pass. Report any failure with its output in the progress file; never delete or weaken an existing test to make it pass.

## Order of work

1. Multi-selection (A1)
2. Group Layers and Ungroup (A2, A3)
3. Panel drag (A4)
4. Subtree operations (A5)
5. Group properties (A6, A7)
6. Clipping a group and a group as clipping base (B1)
7. Chains and base rules (B2, B3)
8. Adjustments (B4)
9. Panel gestures (B5)
10. Paste, duplicate and merge (B6)

Commit after each step, with a message prefix `groups:` or `clip:`. Use the configured git identity, and do not change it.

# How Photoshop's AI object selection is built

Reconstructed on 25 October 2026 from the model manifests shipped inside Photoshop 26.5
(`Required/sensei_models/`), and from measurements taken against the running program.

## What this document is, and is not

Three tiers, kept apart on purpose, because a document that mixes them is worse than none:

- **Seen** — a fact read out of a file: an input shape, an output shape, a model name, a file size.
- **Inferred** — a reading of those facts that follows from them but is not stated anywhere.
- **Unknown** — no evidence. Listed at the end rather than guessed at in place.

No weights were read. Every `.data` file is a block cipher over the whole payload (all 25 are exact
multiples of 16 bytes, uniform 8.00 bits per byte from offset 0 to EOF, no header, no strings), so the
models themselves are opaque and this document does not describe them. It describes the **interface**:
what goes in, what comes out, at what resolution, in what order the pieces can possibly run.

That is the part that transfers to any clone, and it is the part Adobe never tried to hide — the
manifest names the backbones outright.

## The parts

Seen. Shapes are as written in the manifest, batch dimension included where the file has one.

| Model | Input | Output | Name says |
|---|---|---|---|
| `ps_select_subject` | `1,3,320,320` | `2,320,320` | the subject model, at 320, two channels |
| `select_subject_classifier_C42` | `1,3,224,224` | `1,2,1,1` | a **gate**: two-way decision, whole image |
| `ps_select_subject_refinement` (coarse) | `1,4,320,320` | `1,2,320,320` | refinement with a **4th channel** |
| `ps_select_subject_refinement` (fine) | `1,4,640,640` | `1,2,640,640` | same, at twice the resolution |
| `object_selection` (`deeplasso_320`) | `4,320,320` | `2,320,320` | Object Selection, also 4-channel |
| `efficientformer_l3_…_fp32` | `3,320,320` | `2,160,160` | instance masks, **EfficientFormer-L3** backbone, half-resolution output |
| `stuff_mask_generator` | `3,640,640` | `7,320,320` | seven "stuff" classes: what the background is made of |
| `universal_refine_480_v3` | `1,3,480,480` + `1,1,480,480` | `1,1,480,480` | image + mask → refined mask, general purpose |
| `urm_576_v3_op13_top_s16_stuff_0808` | `1,3,576,576` + `1,1,576,576` | `1,1,576,576` | same shape, 576, "stuff" variant |
| `ultimate_urm` | `1,3,576,576` + `1,1,576,576` | `1,1,576,576` | the heavier one of that family |
| `skbs` / `skbm` / `skbl` | `3,224` / `3,256` / `3,320` | `2,224` / `2,256` / `2,320` | one family at three scales |
| `skrt` / `skrc` / `skrf` | `4,224` / `4,320` / `4,640` | `2,224` / `2,320` / `2,640` | a refinement family at three scales, 4-channel |
| `dccf` (document classifier) | `1,224,224,3` | `1,14` | fourteen document classes |
| `ppyoloe_0105_m` | `1,3,640,640` | `1,1,8400`, `1,8400,4` | portrait **detector**, PP-YOLOE-m |
| `portrait_sigmoid_oct14` | `1,3,320,320` | `1,2,320,320` | portrait segmentation |
| `trimap_0217` | `1,3,320,320` | `1,2,320,320` | trimap from the portrait |
| `trimap_seg_trans_0106` | `1,4,320,320` | `1,2,320,320` | instance-aware trimap |
| `DIM_640` | `1,4,640,640` | `1,2,640,640` | **Deep Image Matting**, RGB + trimap, at 640 |

Three details are worth noticing because they constrain everything else:

**The 4-channel inputs.** `ps_select_subject_refinement`, `deeplasso_320`, `DIM_640`, `skrt/skrc/skrf`
all take four channels where everything else takes three. The fourth has to be a mask — the current
answer, or the shape somebody drew. This is the single most important fact in the table: **refinement in
Photoshop is conditional on a mask, not a fresh pass.** The network is asked "given this rough answer,
where is the edge", which is a far easier question than "find the object".

**Resolution doubles for the edge, not for the object.** Subject segmentation is 320 in every stage of
the chain. Refinement appears at 320 *and* 640; matting is 640; the universal refiners are 480 and 576.
Nobody runs a 1024-wide recognition pass. Recognition is cheap and coarse; the expensive pixels are
spent on the boundary.

**Two-channel outputs everywhere.** `2,320,320` is fg/bg logits, not a single-channel mask — which is
why the result has a soft, sub-pixel edge rather than a thresholded one, and why a hard-edged rectangle
selection survives export with no intermediate greys while a feathered one keeps its gradient. That
matches what `scripts/test-ps-export.ps1` measured: 5000 pure-white pixels for a hard rectangle, 50
distinct values for a feathered ellipse.

## The flow

Inferred from the shapes, with the dependencies that force the order stated. Anything that could be
reordered legitimately is marked as such.

1. **Decide what kind of document this is** — `dccf`, 224×224, 14 classes. Its input is NHWC
   (`1,224,224,3`) where every other model is NCHW, so it is the oldest thing in the folder, likely a
   TFLite-era import. Runs once per document, not per selection.
2. **Find the subject, coarsely** — `ps_select_subject`, 320×320, two channels out.
3. **Gate it** — `select_subject_classifier_C42`, 224×224, output `1,2,1,1`: one scalar pair for the
   whole image. A model that answers "is there a subject here at all" with a single number is a veto,
   not a segmenter. This exists so the pipeline can decline — which is what Photoshop does on a texture
   or a landscape: it does not return the biggest blob, it returns nothing.
4. **Find out what the background is made of** — `stuff_mask_generator`, 640 in, **seven** 320×320
   channels out. Seven stuff classes are the complement of "subject". A subject mask refined against a
   seven-way background map can respect a horizon or a foliage boundary that a two-class foreground
   model has no idea exists.
5. **Refine, coarse** — `ps_select_subject_refinement`, 4 channels, 320. Input is the image plus the
   mask from step 2 (or the drawn shape), output is a better two-channel answer at the same size.
6. **Refine, fine** — the same family at 640, four channels. The coarse output is the fourth channel
   here. Two passes rather than one because a 640 pass on a bad 320 answer refines the wrong edge
   crisply, which is worse than a blurry right one.
7. **When a shape was drawn instead of the whole subject** — two possible routes, and the evidence does
   not say which fires when: `deeplasso_320` (4 channels: image + drawn shape → mask) or
   `efficientformer_l3` (3 channels, no shape input, → instance masks at 160). The 4-channel one is
   named "object selection" and takes the gesture directly; the EfficientFormer one produces several
   instances and is presumably what powers Object Finder's hover highlight, since a hover has no shape.
8. **When the subject is a person** — `ppyoloe_0105_m` detects a portrait at 640 (8400 candidate boxes,
   the standard YOLO anchor count), then the portrait chain: `portrait_sigmoid_oct14` at 320 →
   `trimap_0217` at 320 → `DIM_640` matting at 640. Hair and fingers need the matting stage; nothing
   else in the table produces a trimap.
9. **Back to document resolution**, and optionally one more pass through `universal_refine_480/576` for
   masks that came from somewhere else entirely — a magic wand, a lasso, a colour range — since those
   never touch the subject models but still want clean edges.

Every model in steps 2–8 works on a fixed square, so the document has to be letterboxed or tiled before
each pass and the mask mapped back afterwards. Nothing in the folder says which; see the unknowns.

## What this explains about measurements already taken

- The soft edge on a feathered selection is not an anti-aliasing afterthought; it is two-channel logits
  resampled from 320 or 640 up to the document.
- Select Subject's answer on a 2548-wide statue is, in the best case, a 320-wide decision upsampled
  eight times. Photoshop is not beating a high-resolution method at recognition — it is beating it at
  refinement, which it runs at 640 with the mask as a conditioned input.
- "Return nothing" is a real behaviour with its own model behind it. A clone that always returns its
  best guess cannot reproduce it.

## Design that transfers

Strip the model names and what remains is a pattern worth copying into `src/tools/objectSelect.ts`,
whose current cascade is three gates over one segmenter:

- **Gate before you segment.** One small classifier that can veto the expensive path. Cheap, and it is
  what stops a texture returning a confident blob.
- **Refine with the mask as an input channel**, not by post-processing the output. A blurred or
  feathered mask fed to a refiner that knows the mask is the difference between "sharpen an edge" and
  "find the edge again".
- **Two refinement scales**, coarse then fine, and the fine one at 2× the recognition resolution.
- **A background model is not optional** if you want edges to respect the scene. Seven stuff channels
  cost one model; without them a subject mask grows over the horizon.
- **Matte separately from segment** for anything with hair. Trimap → alpha at 640 is a published
  algorithm (Deep Image Matting, Xu et al.) and reimplementable from the paper.

## How to check each inference against Photoshop

Each of these is one afternoon with the COM harness in `scripts/test-ps-export.ps1`:

| Claim | Experiment |
|---|---|
| Recognition is 320 | Feed a synthetic image with 1px and 2px features at 4000px. If detail at 320 scale is invented rather than found, recognition is happening at 320. |
| The gate can refuse | Select Subject on a pure-noise image and on an empty gradient. Photoshop should return nothing or a tiny region, not the frame. |
| Refinement is conditioned on the mask | Draw a deliberately wrong, jagged box around an object, then Object Selection. A conditioned refiner corrects it; a fresh segmenter answers the box. |
| Refinement is 2× recognition | Compare edge straightness on the same object reached via Select Subject (320 → 640) and via the marquee (no recognition at all). |
| Portrait path is triggered by detection | Run Select Subject on a portrait and on a non-portrait subject; if the hair edge is materially better on the portrait, the DIM stage fired. |
| Stuff classes constrain edges | A subject straddling a clear horizon. If the mask boundary snaps to the horizon, the stuff model is in the loop. |

## Unknown, and staying unknown

- The order of steps 2–6 as actually executed, and whether the chain short-circuits (e.g. fine
  refinement only when the coarse answer changes a lot).
- Every gate threshold: what share of the image must the subject be, what score vetoes.
- Tiling and letterboxing for documents larger than 640, and how masks are stitched.
- Whether the multi-scale families (`skbs/skbm/skbl`, `skrt/skrc/skrf`) are tried in sequence or chosen
  by an estimate of subject size. The three scales look like an image pyramid; nothing confirms it.
- What the seven stuff classes are.
- What "sk" stands for in those family names.
- How the outputs of parallel routes are combined when several could fire.
- Whether `universal_refine` ever runs after the subject chain, or only for other mask sources.

None of these are worth guessing: each shows up as a measurable difference in a specific experiment, and
the experiments are cheaper than the guesses are dangerous.

## Provenance

Read from `C:\Program Files\Adobe\Adobe Photoshop 2025\Required\sensei_models\` (753 MB in total: 25
`.data` payloads and 31 `manifest*.json` files, plus the `Deep_Font` set which is `.bin`/`.dnm` and was
not tested) on 25 October 2026. Only the JSON manifests were read; the `.data` payloads are encrypted
and were not decrypted, and nothing from that directory is redistributed here.

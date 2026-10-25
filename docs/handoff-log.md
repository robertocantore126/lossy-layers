# Registro del lavoro M4–M6

Registro dei passi di `docs/handoff-m4-m6.md`. Una voce per passo, scritta
prima del commit del passo. Le sezioni finali ("Decisioni da rivedere",
"Eccezioni proposte", "Fallimenti preesistenti") raccolgono ciò che l'utente
deve rivedere.

## Passi

### A0 — Rieseguire lo stato di partenza
Stato: CHIUSO
Commit: 3aff94a (punto di partenza verificato)

Cosa ho cambiato:
- `docs/handoff-log.md`: creato questo registro.

Gate:
- typecheck (`node node_modules/typescript/bin/tsc --noEmit`): pulita a parte i
  4 `@jsquash` noti.
- suite completa: 46 su 46 (`LOSSY_TEST_BASE_URL=http://localhost:5175`,
  `LOSSY_TEST_TICKS=6000`). Nota: il primo giro è stato interrotto dopo 38
  pagine perché avevo scritto `wasm-store-preview` invece di
  `wasm-stroke-preview` (pagina inesistente, il runner aspetta il timeout); le
  ultime 8 pagine sono state rieseguite con il nome corretto e passano tutte.
- gruppo `wasmStore,wasmPaint`: 7 su 7.
- sweep `huge-layer-sweep-regression`: ALL PASS, 11 edit portati nel passaggio
  senza selezione, 7 in quello con selezione.

Lista `REFUSED` dello sweep alla partenza (42 voci, 43 rifiuti contando i due
passaggi dei tool di pittura):

```
cmd edit.copy: Select the part to copy: this layer is too large to copy whole.
cmd edit.copyMerged: Copy Merged is not available yet above 16384 px.
cmd select.subject: Object Selection is not available yet above 16384 px.
cmd filter.scanlines: Scanlines depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.glitch: Slice glitch depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.dither: Ordered dither depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.pixelate: Pixelate depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.vhs: Tape bandwidth depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.zoom-blur: Zoom blur depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.halftone: Halftone depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.vignette: Vignette depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.ripple: Wave depends on where pixels are, so it is not available yet on layers above 16384 px.
cmd filter.pixel-sort: Pixel sort depends on where pixels are, so it is not available yet on layers above 16384 px.
tool object-selection: Object Selection is not available yet above 16384 px.
tool magic-wand: CanvasWall: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool paint-bucket: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool magic-eraser: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool spot-healing: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool blur: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool sharpen: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool smudge: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool dodge: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool burn: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool sponge: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool background-eraser: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool history-brush: This needs the whole layer as one picture, which is not possible above 16384 px yet.
cmd select.selectAndMask: Select and Mask is not available yet on documents above 16384 px.
cmd select.modify.expand: This is not available yet for selections on documents above 16384 px.
cmd select.modify.contract: This is not available yet for selections on documents above 16384 px.
cmd select.modify.border: This is not available yet for selections on documents above 16384 px.
cmd select.modify.smooth: This is not available yet for selections on documents above 16384 px.
tool brush: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool pixel-brush: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool feather-brush: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool eraser: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool feather-eraser: This needs the whole layer as one picture, which is not possible above 16384 px yet.
tool rectangle-shape: Painting inside a selection is not available yet on documents above 16384 px.
tool ellipse-shape: Painting inside a selection is not available yet on documents above 16384 px.
tool triangle-shape: Painting inside a selection is not available yet on documents above 16384 px.
tool polygon-shape: Painting inside a selection is not available yet on documents above 16384 px.
tool line-shape: Painting inside a selection is not available yet on documents above 16384 px.
tool custom-shape: Painting inside a selection is not available yet on documents above 16384 px.
```

Cosa NON ho fatto / limiti noti:
- nessuna modifica al codice in questo passo.

Da rivedere per l'utente:
- nulla.

## Decisioni da rivedere

## Eccezioni proposte

## Fallimenti preesistenti

Nessuna pagina rossa alla partenza: suite 46/46 e gruppo con flag 7/7.

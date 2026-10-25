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

### A1 — `prepareLayers` solo per i comandi che leggono canvas
Stato: CHIUSO
Commit: 42395d0

Cosa ho cambiato:
- `src/commands/types.ts`: `Command.tileNative`, con la regola per marcarlo.
- `src/ui/app.ts` (`runCommand`): salta `prepareLayers` e `pinLayers` per un
  comando `tileNative` quando il documento o il layer attivo supera 16384 px.
- `src/commands/builtin.ts`: marcati Fill, Clear, Cut, Copy, via Copy/Cut, i
  flip di layer e canvas, Merge Down e i comandi di selezione (All, Deselect,
  Reselect, Inverse, Modify, Feather).
- `scripts/huge-layer-sweep-regression.html`: vista a 100% invece di Fit (a Fit
  il compositor disegna tutto il documento e la misura non direbbe niente),
  conteggio delle tile riscaldate per comando partendo da tile fredde, conteggio
  delle `ready()` senza rettangolo, asserzione sulla selezione di 100 tile.

Gate:
- `huge-layer-sweep-regression`: ALL PASS. Misure: `edit.cut [selection]: 100
  tile riscaldate, 0 ready() intere`; ogni comando tile-native 0 `ready()`
  senza rettangolo; il controllo `controlWarm > 0` conferma che i comandi non
  tile-native continuano a scaldare il documento.
- suite completa: 46 su 46.
- gruppo `wasmStore,wasmPaint`: 7 su 7.
- typecheck: pulita (a parte i 4 `@jsquash` noti).

Cosa NON ho fatto / limiti noti:
- La misura delle tile "riscaldate" esclude le tile che un `draw()` del
  compositor tocca: dopo un edit a tile l'identità è sporca su tutto il layer e
  il frame successivo rilegge il layer intero. È un costo della vista (M5/B3),
  non di `prepareLayers`, e contarlo avrebbe reso l'asserzione incapace di
  distinguere i due casi. Il controllo stretto resta `ready()` senza rettangolo.
- `edit.copy` e `edit.fill`/`edit.clear` misurano 0 tile proprie (leggono via
  `materialize(area)` o trovano le tile già calde da un pin): l'asserzione
  passa, ma il numero non è informativo per quei tre comandi.

Da rivedere per l'utente:
- nessuna decisione presa al posto suo in questo passo.

## Decisioni da rivedere

## Eccezioni proposte

## Fallimenti preesistenti

Nessuna pagina rossa alla partenza: suite 46/46 e gruppo con flag 7/7.

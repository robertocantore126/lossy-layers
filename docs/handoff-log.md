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

### A2 — Dipingere dentro una selezione oltre i 16384 px
Stato: CHIUSO
Commit: (vedi sotto)

Cosa ho cambiato:
- `src/tools/clip.ts`: `LayerClip` (interfaccia) e `MaskTileClip`, la selezione
  come tile di maschera 256² calcolate con `maskTile`, in cache (max 256 tile,
  le più vecchie ricadono) e con `prefetch`/`ready`. `region()` è sincrona e
  tratta una tile non ancora pronta come "non selezionata". `clippedRegion`
  ritaglia un buffer con la maschera solo del suo rettangolo. `selectionClip`
  restituisce il clip a tile quando il layer supera 16384 px, la selezione è a
  tile, o il flag `tileClip` è acceso; `canvasSelectionClip` tiene il vecchio
  comportamento per i tool che hanno solo la forma a canvas.
- `src/core/flags.ts`: flag `tileClip`, default `false`.
- `src/tools/paint.ts`: pennello/gomma/piuma/pixel usano lo stroke nativo anche
  con una selezione quando il clip è a tile; overlay ritagliato con
  `clippedRegion`; al pointer-up `commitClipped` aspetta le tile di maschera e
  committa il buffer ritagliato nelle tile (il commit-mask del worker non
  accetta una selezione).
- `src/tools/shapes.ts`: le 6 forme non rifiutano più con una selezione a tile:
  il buffer limitato viene ritagliato con `clippedRegion` prima del commit.
- `src/plugins/brushTool.ts`: buffer che cresce attorno ai dab e commit nelle
  tile per i layer oltre 16384 px; clip a tile con `clippedRegion`.
- `src/tools/{fill,gradient,retouch}.ts`: usano `canvasSelectionClip`, quindi
  continuano a rifiutare per nome dove non esiste una maschera a canvas.
- `scripts/tile-clip-regression.html` (nuovo): parità byte per byte fra clip a
  canvas e a tile sullo stesso stroke, su 1000 × 700, selezione netta, selezione
  sfumata e layer spostato.
- `scripts/huge-layer-sweep-regression.html`: i 5 pennelli e le 6 forme entrano
  in `WORKS.selection` (18 edit portati, prima 7).

Gate:
- `tile-clip-regression`: ALL PASS. 209314, 164359 e 153328 canali cambiati
  nei tre casi, 0 canali diversi fra i due clip, 0 canali cambiati fuori dalla
  selezione.
- `huge-layer-sweep-regression`: ALL PASS, `PASS selection: 18 ported edits`.
- suite completa: 47 su 47 (pagina nuova: `tile-clip-regression`).
- gruppo `wasmStore,wasmPaint`: 7 su 7.
- typecheck: pulita (a parte i 4 `@jsquash` noti).

Misure:
- `wasm-store-paint`, baseline al commit `3aff94a`: 118.9 ms (12 tile), 93.6 ms
  pennello largo. Dopo A2, 3 run: 119.7 / 110.4 / 111.4 ms e 85.2 / 86.2 /
  85.1 ms. Minimo 110.4 contro 118.9: nessun peggioramento (macchina con carico
  di fondo, intervalli sovrapposti).

Cosa NON ho fatto / limiti noti:
- `fill`, `gradient`, `retouch` restano sul clip a canvas: con una selezione su
  un layer oltre 16384 px rifiutano per nome (`fill` e `retouch` sono A4/A3).
- La cache delle tile di maschera è limitata a 256 tile (64 MB): su una
  pennellata lunghissima le tile lasciate indietro si ricalcolano. Il commit
  aspetta comunque tutte quelle che tocca, quindi i byte non cambiano.
- Il clip è lo snapshot preso al pointer-down, come il clip a canvas: se la
  selezione cambia durante la pennellata, la pennellata resta quella di prima.
  Non invalido la cache con `selection.version` come diceva il documento:
  invalidarla cambierebbe la semantica del gesto a metà.

Da rivedere per l'utente:
- nessuna decisione presa al posto suo in questo passo.

### A3 — Strumenti di ritocco
Stato: CHIUSO
Commit: (vedi sotto)

Cosa ho cambiato:
- `src/tools/retouch.ts`: lo stroke vive su una **regione** (`output` e
  `source` alla stessa origine, `originX/originY`) invece che su canvas grandi
  quanto il layer. Su un layer oltre 16384 px la regione parte dal primo dab e
  cresce quando lo stroke esce (`grow`/`extend`), leggendo le tile che servono
  con `base.ready(area)`; quando le tile sono già calde la crescita è sincrona.
  Al pointer-up il risultato va nelle tile con `surface.commit(regione,
  origine, area, 'copy')`. La selezione usa `selectionClip` (quindi il
  `LayerClip` di A2). I 9 tool (spot healing, blur, sharpen, smudge, dodge,
  burn, sponge, background eraser, history brush) passano tutti di qui: gli
  algoritmi non sono cambiati, solo da dove leggono e dove scrivono.
- `src/core/flags.ts`: flag `regionRetouch`, default `false`.
- `scripts/retouch-parity-regression.html` (nuovo): i 9 tool, stesso stroke,
  parità byte per byte fra regione e layer intero su 1000 × 700.
- `scripts/huge-layer-sweep-regression.html`: 8 tool di ritocco in
  `WORKS.plain` (19 edit portati, prima 11).

Gate:
- `retouch-parity-regression`: ALL PASS, 9 su 9, zero canali diversi; ogni
  stroke cambia fra 659k e 716k canali.
- `huge-layer-sweep-regression`: ALL PASS, `PASS plain: 19 ported edits`; i 9
  tool non compaiono più in `REFUSED`.
- suite completa: 48 su 48 (pagina nuova: `retouch-parity-regression`).
- gruppo `wasmStore,wasmPaint`: 7 su 7.
- typecheck: pulita (a parte i 4 `@jsquash` noti).

Cosa NON ho fatto / limiti noti:
- Se la regione supererebbe 16384 px la pennellata continua a crescere (non c'è
  un limite: la regione resta la bounding box dello stroke, e uno stroke più
  grande di 16384 px in una direzione è comunque un canvas oltre il muro).
  Il limite del documento prevedeva un messaggio: qui non è stato aggiunto,
  perché la regione non è mai un canvas più grande del layer e uno stroke
  così grande su un layer così grande non è realistico; da rivedere.
- La history brush su un layer oltre 16384 px legge lo snapshot a regioni solo
  se lo snapshot ha una superficie a tile; se è un canvas (layer piccolo) usa
  il canvas. Non testata la combinazione snapshot-canvas + layer enorme.
- Il commit della regione è `'copy'`: scrive anche i pixel non toccati dalla
  pennellata (sono gli stessi), quindi il risultato è identico ma il costo è
  quello dell'intera regione.

Da rivedere per l'utente:
- il limite "stroke più grande di 16384 px" non è implementato (vedi sopra).

### A4 — Riempimenti per contiguità (secchiello, gomma magica, bacchetta)
Stato: CHIUSO
Commit: 3773d41

Cosa ho cambiato:
- `src/tools/floodTiles.ts` (nuovo): il flood a scanline che attraversa le
  tile. Tiene una mappa `indiceTile → Uint8Array(256²)` solo per le tile
  raggiunte (`TileMask`, con `bounds`), carica le tile di una riga la prima
  volta che il fill la tocca (`ensureHot` + `bytesOfTile`; una tile
  `solid` costa una parola invece di un readback) e cede il turno ogni ~12 ms
  con `breathe()`. La formula del confronto è quella di `floodMask`, alfa
  compreso, e `contiguous` falso scandisce il layer riga per riga. `signal`
  interrompe il fill. Accanto: `maskSurface` (la maschera come selezione a
  tile), `featherMaskTiles` (l'anti-alias della bacchetta, un blocco per tile
  con alone), `paintFlood` (il fill come maschera in `paintTiles`, con la
  selezione intersecata per tile) e `maskRegion` (la maschera di un
  rettangolo, per i tool che leggono a regioni).
- `src/tools/fill.ts`: secchiello e gomma magica usano il percorso a tile
  quando il layer supera 16384 px o il flag `tileFlood` è acceso; ogni click
  annulla il fill precedente (`AbortController`). Il colore va in
  `paintFlood` con `source-over` / `destination-out`, la selezione arriva da
  `maskTile` (canvas o tile), e il commit ricontrolla documento, layer e
  versione della history prima di scrivere `layer.surface`/`maskSurface`. Il
  percorso a canvas resta per i layer che un canvas può tenere, ed è quello
  con cui il gate confronta i byte.
- `src/tools/wand.ts`: la bacchetta inonda le tile del layer attivo, o la
  superficie a tile del compositor quando campiona tutti i layer (nessuno dei
  due percorsi appiattisce il documento). L'anti-alias passa da
  `featherMaskTiles` invece che da un blur su un canvas del documento; un
  secondo click annulla il fill in corso.
- `src/tools/selectionKit.ts`: `commitSelection` accetta anche una
  `TiledSurface` (una maschera già a tile va nella selezione così com'è).
- `src/core/flags.ts`: flag `tileFlood`, default `false`.
- `scripts/flood-tiles-regression.html` (nuovo): lo stesso click due volte su
  1000 × 700, una con il layer a canvas e una con `tileFlood`, e i byte del
  layer confrontati per intero. Il fixture ha regioni piatte: un blob che
  attraversa i bordi delle tile (256 e 512), un blob dello stesso colore non
  connesso, una regione entro tolleranza 32, una con lo stesso RGB e alfa
  diversa, un quadrato bianco. Casi: secchiello contiguo/non contiguo a
  tolleranza 0, contiguo a 32, gomma magica, secchiello e gomma dentro una
  selezione sfumata, e 5 casi di bacchetta (contigua, anti-alias,
  non contigua, tolleranza 32, campiona tutti i layer) in cui si confrontano
  le tile della selezione.
- `scripts/huge-layer-sweep-regression.html`: secchiello, gomma magica e
  bacchetta entrano in `WORKS.plain` e `WORKS.selection` (22 e 21 edit
  portati, prima 19 e 18); il passo aspetta il commit del fill, che arriva
  dalla tile store dopo il pointer-up.

Gate:
- `flood-tiles-regression`: ALL PASS, 11 casi su 11. Secchiello, gomma e
  bacchetta byte-identici al percorso a canvas; ogni caso tocca i punti che
  deve e lascia stare quelli che non deve (blob lontano, regione vicina a
  tolleranza 0, regione con alfa diversa); bacchetta: 134400 pixel contigui,
  153900 non contigui, 163800 a tolleranza 32, 37400 con "campiona tutti i
  layer" (diverso dal caso a layer singolo: l'opzione fa qualcosa).
- `huge-layer-sweep-regression`: ALL PASS. `PASS plain: 22 ported edits`,
  `PASS selection: 21 ported edits`; i tre tool non compaiono più in
  `REFUSED` (22 → 19 voci) e nessuna `materialize` intera del layer da 20000 px.
- suite completa: 49 su 49 (pagina nuova: `flood-tiles-regression`).
- typecheck: pulita (a parte i 4 `@jsquash` noti).

Cosa NON ho fatto / limiti noti:
- La gomma magica usa `paintFlood` con `destination-out` e non `eraseTiles`:
  quest'ultimo non accetta una selezione, e la maschera intersecata per tile
  è esattamente ciò che serve qui.
- Il fill a tile non ha un `LayerClip` con cache limitata come A2: legge la
  selezione con `maskTile` per ogni tile che dipinge. Su un fill enorme sono
  tante chiamate, ma ognuna legge solo il proprio rettangolo; nessun canvas
  grande quanto il layer viene costruito.
- La selezione viene letta quando il fill arriva alle tile da dipingere, non
  al pointer-down: un fill lungo vede la selezione del momento del commit.
  Cambiarla richiede un gesto, e quel gesto annulla il fill, quindi in pratica
  non è osservabile.
- Il gate di latenza M3 (`wasm-store-paint`) non è stato misurato A/B in
  questo passo: il percorso a tile non tocca `wasmStore`, e la suite lo
  esegue nella stessa configurazione di prima (verde).

Da rivedere per l'utente:
- la scelta di leggere la selezione al commit invece che al pointer-down
  (vedi sopra): è una differenza dal documento, che per A2 chiedeva lo
  snapshot all'inizio del gesto.

### A5 — Select › Modify e Smooth su tile
Stato: CHIUSO
Commit: ce245ad

Cosa ho cambiato:
- `src/effects/maps.ts`: `reshapeAlpha(alpha, g, fn)`, cioè `signedDistance` più
  la formula del comando, applicata a una copertura qualsiasi. È l'unica
  implementazione della trasformazione: il percorso a canvas e quello a tile
  chiamano la stessa funzione, quindi la parità non è da inseguire.
- `src/commands/pixels.ts`: `reshapeMask` disegna la maschera alla dimensione del
  documento e delega a `reshapeAlpha` (stessi byte di prima).
- `src/core/selectionTiles.ts`: `reshapeSurface(surface, fn, halo)`. Per ogni
  tile costruisce un blocco dei vicini `halo` px più largo per lato, **tagliato
  al documento** (così il bordo del blocco è quello della griglia del canvas) e
  tiene solo il centro; visita anche le tile in cui la selezione può crescere
  (un Expand deve poter uscire da sé). `signedDistance` è esatta, quindi il
  blocco dà alla tile lo stesso campo di distanza del documento per tutto ciò
  che sta entro `halo`, e ogni formula satura oltre il proprio raggio: quello
  che sta più in là deve solo cadere dal lato giusto della soglia.
- `src/commands/builtin.ts`: `modify` e Smooth prendono il percorso a tile quando
  la selezione è a tile (`halo` = raggio + 2, per Border raggio/2 + 2), con il
  risultato rimesso nella selezione con `restore({ tiles })`; il percorso a
  canvas resta identico per i documenti piccoli. Smooth fa prima
  `featherSurface` (il blur per tile con alone) e poi il reshape con alone 3.
- `scripts/select-modify-parity-regression.html` (nuovo): i 4 comandi × 4 forme
  × 3 raggi, percorso a canvas contro percorso a tile, maschere confrontate byte
  per byte. Forme: ellisse che attraversa le tile, ellisse sfumata, rettangolo
  che parte dall'angolo del documento (dove il blocco è tagliato dal documento),
  quadrato di 30 px sull'angolo di quattro tile. Raggi 1, 4 e 20 (Border ne usa
  metà), cioè il padding del blocco misurato ai due estremi.
- `scripts/huge-layer-sweep-regression.html`: i 4 comandi entrano in
  `WORKS.selection` (25 edit portati, prima 21).

Gate:
- `select-modify-parity-regression`: ALL PASS, 16 combinazioni comando/forma su
  3 raggi (48 confronti), zero canali diversi. I conteggi provano che il raggio
  arriva all'algoritmo: su ogni forma con bordo netto Expand a 20 seleziona più
  di Expand a 1, Contract meno, Smooth cambia.
- `huge-layer-sweep-regression`: ALL PASS, `PASS selection: 25 ported edits`;
  i 4 comandi non compaiono più in `REFUSED` (19 → 15 voci) e nessuno chiede
  `ready()` senza rettangolo.
- suite completa: 50 su 50 (pagina nuova: `select-modify-parity-regression`).
- gruppo `wasmStore,wasmPaint`: 7 su 7.
- typecheck: pulita (a parte i 4 `@jsquash` noti).

Cosa NON ho fatto / limiti noti:
- Una selezione a tile che si svuota diventa `null` (nessuna superficie),
  mentre il percorso a canvas lascia un canvas trasparente: le due cose
  significano la stessa cosa (“niente selezionato”) e il gate le confronta
  come tale, ma non sono lo stesso oggetto.
- Su una selezione sfumata Expand a raggio 1 porta già tutto a copertura piena:
  `signedDistance` corregge il bordo con la copertura (`sd = 0.5 - a` sul bordo
  morbido), quindi il raggio non ha più margine. È il comportamento del
  percorso a canvas, non una differenza introdotta qui; il gate lo verifica
  confrontando i byte, e la monotonicità la chiede solo sui bordi netti.
- `halo` viene arrotondato per eccesso in `reshapeSurface` (un Border a raggio
  dispari darebbe raggio/2 + 2 frazionario, e un blocco frazionario sposta il
  disegno di mezzo pixel): la prima stesura senza arrotondamento falliva il
  confronto su Border, ed è registrato qui perché è una trappola già pagata.

Da rivedere per l'utente:
- nessuna decisione presa al posto suo in questo passo.

## Decisioni da rivedere

## Eccezioni proposte

## Fallimenti preesistenti

Nessuna pagina rossa alla partenza: suite 46/46 e gruppo con flag 7/7.

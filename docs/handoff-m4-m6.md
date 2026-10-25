# Handoff: da qui alla fine di M6

Documento per l'agente che prosegue il lavoro sul tile store WASM di Lossy
Layers. Scritto il 25 ottobre 2026, a partire dal commit `3aff94a` sul branch
`perf/wasm-tile-store`.

**Leggi tutto il documento prima di toccare codice.** È lungo apposta: ogni
regola qui sotto esiste perché, se ignorata, ha già fatto perdere ore o ha
prodotto un risultato falso che sembrava vero.

---

## 0. Come usare questo documento

1. **Fai tutto, dall'inizio alla fine, senza fermarti e senza chiedere.**
   L'utente controlla tutto alla fine. Non esistono pause di approvazione.
2. Il lavoro è diviso in **passi numerati** (A0, A1, …, B1, …, C1, …). Falli
   **nell'ordine indicato**, uno alla volta. Ogni passo ha: *obiettivo*,
   *file*, *come*, *gate* (la prova automatica), *criterio di completamento*,
   *cosa NON fare*. Un passo è chiuso quando il suo criterio è soddisfatto.
3. Tieni un **registro** in `docs/handoff-log.md` (crealo al passo A0). Alla
   fine di ogni passo aggiungi la voce del passo nel formato della sezione 8,
   **fai il commit** (2.6) e passa subito al passo successivo.
4. Quando un passo **non si chiude** dopo un tentativo serio (almeno due
   ipotesi verificate con una misura), non restare bloccato: annotalo nel
   registro come **NON CHIUSO** con i numeri misurati e cosa hai provato,
   riporta il codice a uno stato in cui tutti i gate passano (un commit che
   annulla il tentativo, oppure il lavoro parziale dietro un flag spento) e
   passa al passo successivo.
5. Quando un passo prevede una **scelta che spetterebbe all'utente** (hosting,
   default dei flag, eccezioni "non portabili"), segui la regola indicata nel
   passo stesso, annota la scelta nella sezione "Decisioni da rivedere" del
   registro e prosegui. La sezione 9 elenca queste situazioni e cosa fare.
6. Non scrivere mai "fatto" su qualcosa che un gate non ha dimostrato. Non
   scrivere mai "funziona" su qualcosa che non hai eseguito. Un passo saltato
   o non chiuso deve risultare tale nel registro: l'utente lo leggerà.

---

## 1. Stato di partenza (verificato al commit `3aff94a`)

| Milestone | Stato | Dove è documentato |
|---|---|---|
| M1 store WASM + OPFS | fatto | `docs/wasm-store-m1-results.md` |
| M2 tier warm/cold nel worker | fatto, flag `wasmStore` (default off) | `docs/wasm-store-m2-m6-notes.md` |
| M3 pittura nello store | **gate di latenza rispettato**, flag `wasmPaint` (default off) | `docs/wasm-store-m3-followup-2026-10-25.md`, sezione "M3 latency gate: met" |
| M4 operazioni per regioni | **parziale**: filtri a tile, selezione a tile, comandi principali a tile | `docs/wasm-store-m4.md` |
| M5 GPU nel worker dello store | parziale: percorso opt-in, upload diretti | `docs/wasm-store-m2-m6-notes.md`, sezione M5 |
| M6 thread sotto isolamento | solo fondamenta: header COOP/COEP opt-in | `docs/wasm-store-isolation.md` |

Il documento di architettura originale (che definisce M1–M6) **non è in questo
worktree**: è in `C:\Users\39389\Desktop\lossy-layers\docs\wasm-tile-store-architecture.md`.
Leggilo, ma **non modificarlo e non fare `cd` in quella cartella** (vedi 2.3).

Cosa esiste già per M4 (non rifarlo):

- `src/filters/tiled.ts` — `filterSurface()`: qualsiasi filtro con `halo`, una
  tile 256² alla volta, byte-identico a `runFilter`. `proxyOf()`: anteprima
  ridotta costruita tile per tile.
- `src/core/selectionTiles.ts` — la selezione come `TiledSurface`: forme,
  `combineSurfaces`, `invertSurface`, `featherSurface`, `thresholdSurface`,
  `flipSurface`, `shiftSurface`, `surfaceBounds`, `layerMaskTile`,
  `maskTile`/`selectionArea` (maschera di selezione per una tile di layer,
  valida per selezione canvas **e** a tile).
- `src/core/selection.ts` — `Selection` con modalità a tile: operazioni in coda
  asincrona (`enqueue`), `ready()`, `snapshot()`/`restore()`, `onSettled()`.
- `src/core/tiles/ops.ts` — `flipTiles`, `fillTiles`, `eraseTiles`,
  `paintTiles`, `drawTile`, `tileOfCanvas`, `finishSurface`, `breathe`.
- `src/core/tiles/surface.ts` — `CanvasWall`: l'errore che `materialize()`
  lancia oltre 16384 px; `App.dispatch` lo intercetta e lo mostra.
- Gate: `scripts/tile-filters-regression.html`,
  `scripts/selection-tiles-regression.html`,
  `scripts/layer-tiles-regression.html`,
  `scripts/huge-layer-sweep-regression.html` (lo sweep: vedi A0).

---

## 2. Ambiente: regole e comandi esatti

### 2.1 Macchina

- Windows 11, **PowerShell 5.1**. Niente `&&` (usa `;` oppure
  `if ($?) { ... }`). Niente operatore ternario. `2>&1` su un eseguibile
  nativo trasforma lo stderr in `NativeCommandError` anche quando va tutto
  bene: ignoralo, guarda l'exit code.
- **C: è pieno.** Tutto ciò che è grande (target di cargo, dati di test) va su
  **E:**. `CARGO_TARGET_DIR` deve sempre essere `E:\cargo-targets\lossy-wasm`.
- La macchina ha un carico di fondo (~27 % di CPU da altre sessioni). Ogni
  tempo misurato oscilla: vedi 3.4.

### 2.2 Cartelle e server

- Lavora **solo** in `C:\Users\39389\Desktop\lossy-layers-wasm` (worktree del
  branch `perf/wasm-tile-store`).
- Il dev server di questo worktree è **http://localhost:5175** ed è già
  attivo. Verifica che risponda prima di lanciare i gate:
  ```powershell
  (Invoke-WebRequest http://localhost:5175/scripts/wasm-store-paint.html -UseBasicParsing -TimeoutSec 5).StatusCode
  ```
  Se non risponde, avvialo tu **su quella stessa porta**, dalla cartella del
  worktree e in un processo separato che resti attivo:
  ```powershell
  Start-Process -WindowStyle Hidden -WorkingDirectory C:\Users\39389\Desktop\lossy-layers-wasm npx -ArgumentList 'vite','--port','5175','--strictPort'
  ```
  Aspetta che risponda (ripeti la richiesta sopra) e annota nel registro che
  l'hai riavviato. Non usare altre porte: i gate e i documenti presumono 5175.
- La porta 5177 è il server con isolamento (`LOSSY_COI=1`), vedi C2.

### 2.3 Divieti sul repository

- **Mai `cd`** nel checkout principale `C:\Users\39389\Desktop\lossy-layers`.
- **Mai `git stash` o `git stash pop` senza argomenti**: lo stack degli stash è
  condiviso tra tutti i worktree e altre sessioni. Per mettere da parte del
  lavoro fai un commit WIP. Se proprio serve uno stash:
  `git stash push -u -m "<etichetta-unica>"`, poi `git stash apply <sha>`.
- **Mai `git push`**: i commit restano locali, l'utente li controlla e li
  pubblica alla fine.
- **Mai modificare** `C:\Users\39389\Desktop\lossy-layers\docs\wasm-tile-store-architecture.md`.

### 2.4 Comandi

Typecheck (`npm run typecheck` **non funziona** in questo worktree perché
`node_modules` è incompleto, senza `.bin`):

```powershell
node node_modules/typescript/bin/tsc --noEmit 2>&1 | Where-Object { $_ -notmatch '@jsquash' }
```

Mancano solo i 4 moduli `@jsquash/*`: **quelle 4 righe di errore sono note e
vanno ignorate**. Qualsiasi altra riga è un errore tuo. Per lo stesso motivo
fallisce sempre `wasm-codec-regression` ("Worker failed"): è noto e non è
colpa tua. **Non** lanciare `npm install` o `npm ci`: cancellerebbero
`node_modules` sotto i dev server in esecuzione.

Gate nel browser (Chrome headless via CDP):

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5175'
node scripts/run-browser-cdp-checks.mjs <pagina-senza-.html> [altre pagine]
```

- Una pagina passa se il suo testo finale contiene `ALL PASS`.
- Il runner aspetta `LOSSY_TEST_TICKS` × 100 ms (default 200 = 20 s). Per
  le pagine lunghe imposta `$env:LOSSY_TEST_TICKS='3000'` o `'6000'`.
- `$env:LOSSY_TEST_PERF='flagA,flagB'` attiva dei flag via query string.
  **Rimuovilo** dopo (`Remove-Item Env:LOSSY_TEST_PERF`): resta impostato per
  tutti i comandi successivi della stessa shell.
- Il runner lancia Chrome con `--disable-gpu` (rasterizzazione CPU) salvo
  `LOSSY_TEST_GPU=1` o pagine `gpu-*`. CPU e GPU antialiasano in modo
  diverso: un gate che passa sulla GPU può fallire sulla CPU e viceversa.

Suite di regressione (da lanciare **prima** del commit di ogni passo):

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5175'; $env:LOSSY_TEST_TICKS='6000'
$pages = 'adjustments-regression layers-regression raster-tools-regression viewport-regression transform-regression transform-app-regression tool-options-regression magnetic-lasso-regression annotations-regression annotations-app-regression selection-ui-regression paste-styles-regression groups-clipping-regression project-file-regression save-safety-regression view-work-regression style-workers-regression view-worker-regression unit-cache-regression group-fx-cache-regression async-tools-regression tile-pyramid-regression worker-assets-regression performance-regression sparse-stroke-regression cells-regression stream-regression filter-workers-regression tiles-regression tiled-project-regression residency-regression scratch-regression wasm-store-regression performance-ui-regression large-tiled-app-regression wasm-store-paint wasm-store-pending wasm-store-eager wasm-stroke-preview wasm-store-blend wasm-store-regions wasm-filter-app tile-filters-regression selection-tiles-regression layer-tiles-regression huge-layer-sweep-regression' -split ' '
$o = node scripts/run-browser-cdp-checks.mjs @pages 2>&1 | Out-String
"ALL PASS: " + ([regex]::Matches($o, 'ALL PASS')).Count + " di $($pages.Count)"
($o -split "`n") | Where-Object { $_ -cmatch '^FAIL|did not complete|CDP timeout' }
```

Al commit `3aff94a` il risultato è **46 su 46** (verificato con questo comando esatto). Il filtro è sensibile alle maiuscole apposta: alcune righe `PASS` contengono le parole *failure* o *failed* e non sono fallimenti. Poi lo stesso gruppo con i
flag dello store:

```powershell
$env:LOSSY_TEST_PERF='wasmStore,wasmPaint'
node scripts/run-browser-cdp-checks.mjs large-tiled-app-regression raster-tools-regression tiled-project-regression save-safety-regression project-file-regression tile-pyramid-regression sparse-stroke-regression
Remove-Item Env:LOSSY_TEST_PERF
```

Al commit `3aff94a` il risultato è **7 su 7**.

Rust (solo se tocchi `native/fx-tiles`):

```powershell
$env:CARGO_TARGET_DIR='E:\cargo-targets\lossy-wasm'
cargo test --manifest-path native/fx-tiles/Cargo.toml --release --features wasm-store --lib
node scripts/wasm-store/build.mjs        # ricompila src/core/tiles/fx/fx_tiles.wasm
```

Atteso: 74 test, 73 passati, 1 ignorato. Dopo ogni modifica al Rust devi
**ricompilare il .wasm e committarlo**: l'app carica il file compilato, non i
sorgenti.

### 2.5 Modificare i file

- Molti file del repo hanno fine riga **CRLF** (`src/commands/builtin.ts`,
  `src/ui/filterDialog.ts`, `src/core/history.ts`, …). Una sostituzione testuale
  che cerca `\n` su un file CRLF **non trova niente e non dà errore**.
  Controlla sempre che la modifica sia avvenuta (rileggi il file o fai `git diff`).
- **Non** usare `Get-Content`/`Set-Content` di PowerShell per riscrivere un
  file sorgente: rovinano l'UTF-8 (`—` diventa `â€”`) e aggiungono un BOM. Usa
  il tuo strumento di modifica dei file, oppure in PowerShell
  `[IO.File]::ReadAllText` / `[IO.File]::WriteAllText`.
- Dopo ogni gruppo di modifiche: typecheck (2.4) e `git diff --check`.

### 2.6 Commit

- Autore già configurato: `rob126 <73017206+robertocantore126@users.noreply.github.com>`.
  **Non** cambiare l'identità git e non inserire altre email.
- Messaggio **in italiano**, con oggetto `tipo(area): …` e corpo a righe che
  dice cosa cambia, perché e come è stato verificato (numeri dei gate).
- Ultima riga: `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Un commit per passo, subito dopo aver aggiornato il registro, anche per un
  passo NON CHIUSO (il commit lascia tutti i gate verdi: vedi 0.4). Così
  l'utente può rivedere, e se serve annullare, un passo alla volta.
- Prima di ogni commit: typecheck e suite completa (2.4). Non committare mai
  con un gate rosso che prima era verde.

---

## 3. Regole di lavoro non negoziabili

### 3.1 I gate non si allentano

Se un gate fallisce, **il bug è nel codice finché non dimostri il contrario
con una misura**. Non alzare tolleranze, non saltare casi, non trasformare un
`assert` in un log. Le uniche tolleranze ammesse sono quelle **dichiarate e
motivate** nel gate stesso (esempio: i bordi antialiasati dei path in
`selection-tiles-regression`, il gradiente in `layer-tiles-regression`), e
ognuna nasce da una misura che mostra la causa (Skia, float), non dal
desiderio di far passare il test.

### 3.2 Prima la parità byte-identica, poi le eccezioni

Ogni operazione portata a tile deve avere un gate che la esegue **due volte**
su un documento piccolo (≤ 16384 px), una con il percorso vecchio a canvas e
una con quello a tile, e confronta **ogni byte**. Usa come modello
`scripts/layer-tiles-regression.html`. Il documento di test deve avere:
lati **non multipli di 256** (tile di bordo parziali), alfa variabile (zone
trasparenti, semitrasparenti e opache) e contenuto fotografico (asset:
`/scripts/wasm-store/assets/photo.jpg`). Dati uniformi non misurano niente.

### 3.3 Feature flag

Ogni percorso nuovo che cambia il comportamento sotto i 16384 px va dietro un
flag in `src/core/flags.ts`, **default `false`**. Sopra i 16384 px il percorso
a tile può essere sempre attivo, perché il vecchio fallisce comunque. **Non
cambiare il default di nessun flag esistente**: se pensi che un default vada
cambiato, scrivilo con le misure in "Decisioni da rivedere" nel registro.

### 3.4 Misurare i tempi

- Mai un numero singolo: almeno 3 ripetizioni, riporta minimo e intervallo.
- Confronti A/B **nello stesso processo e alternati** (A, B, A, B, …): lo stesso
  build ha oscillato fino al 27 % tra un'invocazione e l'altra.
- Un tempo "bloccato" del main thread va spiegato con una trace prima di
  ottimizzare (lezione 4.1).

### 3.5 Livelli del codice

`core`, `tools`, `filters`, `pipeline`, `io` **non importano mai da `ui`**.
`core` non importa da `filters` (per questo `maskTile` sta in
`core/selectionTiles.ts`). Rispetta lo stile del file che modifichi
(densità dei commenti, nomi, idiomi).

---

## 4. Trappole già pagate (leggile tutte)

1. **Debito di GC sulla prima chiamata nativa.** Un blocco del main thread che
   "si sposta" da una funzione all'altra (`localStorage.getItem`, poi
   `requestIdleCallback`) non è colpa di quelle funzioni: è una major GC del
   lavoro precedente. Prova: un `gc()` forzato (`--js-flags=--expose-gc`) prima
   della finestra misurata lo fa sparire. Non "ottimizzare" la funzione
   accusata dal profilo.
2. **`TiledSurface.clone()` condivide la cache raster** della sorgente. Se poi
   sostituisci delle tile nel clone, `materialize()` restituisce i pixel
   **vecchi**. Quando costruisci un risultato: `new TiledSurface(w, h, fill)`,
   `out.tiles = new Map(source.tiles)`, poi sostituisci le tile, poi
   `finishSurface(out)` (che fa `tilesVersion++` e `markDirty`).
3. **Senza `markDirty(identity)` una superficie nuova sembra vuota** al
   compositor, che legge i bounds dal canvas `identity`. Usa sempre
   `finishSurface()` da `src/core/tiles/ops.ts`.
4. **`{...layer}` materializza.** Su un layer a tile `canvas` è un getter
   *own enumerable*: lo spread lo esegue e crea un canvas grande quanto il
   layer (o lancia `CanvasWall`). Per copiare un layer usa
   `snapshotLayer(layer)` da `src/core/tiles/layer.ts` (copia i descrittori).
5. **`layer.canvas` è il vero muro**, non le chiamate esplicite a
   `materialize`. Anche `l.canvas.width` per sapere una dimensione materializza
   tutto: usa `l.surface.width`.
6. **Un ciclo di `await` su tile già calde non cede mai il thread**:
   `ensureHot` si risolve in un microtask. Su migliaia di tile l'interfaccia si
   blocca per secondi. Chiama `await breathe()` (da `ops.ts`) in testa a ogni
   ciclo sulle tile.
7. **Una maschera di selezione con alfa sotto 8 è comunque selezione** per le
   modifiche ai pixel. `surfaceBounds(base, 1)` per i pixel; la soglia 8 è solo
   per l'interfaccia.
8. **L'antialiasing dei path di Skia dipende dalla clip del dispositivo.** Lo
   stesso poligono disegnato in una tile e in un canvas intero differisce sui
   pixel di bordo: fino a 1 livello sulla GPU, fino a 32–48 sulla CPU. I
   rettangoli sono esatti. Le operazioni (composizioni, inversioni, sfumature)
   vanno confrontate **dallo stesso input rasterizzato**; la rasterizzazione
   delle forme si misura a parte (area entro lo 0,05 %, differenze solo sui
   bordi). Vedi `selection-tiles-regression.html`.
9. **`clipped()`, `selectionClip()`, `maskToLayerSpace()` producono canvas
   grandi quanto il layer.** Sopra i 16384 px non esistono. `selectionClip`
   con una selezione a tile lancia `SelectionClipUnavailable`, che l'app
   mostra all'utente.
10. **Le operazioni sulla selezione a tile sono asincrone.** Chi legge la
    maschera deve fare `await store.selection.ready()`. `selection.mask` è
    `null` in modalità tile: per sapere se c'è una selezione usa
    `selection.empty`. **Mai** `if (!selection.mask)` per dire "niente di
    selezionato": in modalità tile è falso e porta a modificare l'intero layer
    (è già successo con Pixelate).
11. **`history.undo()` ricostruisce gli oggetti layer.** Dopo un undo il tuo
    riferimento `layer` è vecchio: rileggilo con `store.activeLayer()`. I
    risultati asincroni vanno installati solo se
    `store.layers.includes(layer) && layer.surface === source`.
12. **`prepareLayers()` prima di ogni comando** (`src/ui/app.ts`, riga ~1258)
    rende calde **tutte** le tile di **tutti** i layer. Su un documento molto
    grande esaurisce la memoria (vedi A1).
13. **Un comando che apre un dialogo e non lo chiude lascia una
    `pixelPreview` attiva** sul compositor: nei test chiudi sempre con
    `cancelFilterDialog()`.
14. **Il runner dei gate e i messaggi.** Il testo di una pagina deve terminare
    con `ALL PASS`. Un timeout del runner con l'ultimo messaggio di progresso
    visibile **non è uno stallo**: alza `LOSSY_TEST_TICKS`.

---

## 5. Fase A — chiudere M4

**Criterio di chiusura di M4:** nello sweep
`scripts/huge-layer-sweep-regression.html` la lista `REFUSED` contiene solo
eccezioni **elencate e motivate nel registro** (sezione "Eccezioni proposte",
che l'utente rivedrà alla fine), ed esiste un gate di parità per ogni
operazione portata. La lista di partenza (43 rifiuti) è in
`docs/wasm-store-m4.md`, sezione 4.

### A0 — Rieseguire lo stato di partenza (obbligatorio, nessuna modifica)

- **Obiettivo:** dimostrare di avere lo stesso punto di partenza.
- **Come:** `git log -1` (deve essere `3aff94a` o successivo, con un working tree
  pulito o con solo questo documento); typecheck; suite completa (2.4); sweep
  con `LOSSY_TEST_TICKS=6000`.
- **Criterio:** 46/46 e 7/7. Crea `docs/handoff-log.md` con le sezioni
  "Passi", "Decisioni da rivedere", "Eccezioni proposte", "Fallimenti
  preesistenti" e salva la lista `REFUSED` dello sweep nella voce di A0.
- **Se non ottieni 46/46:** copia l'output esatto nella sezione "Fallimenti
  preesistenti" del registro. Quelle pagine diventano la tua nuova base: da qui
  in poi un passo non deve far fallire **nessun'altra** pagina, e non deve
  peggiorare quelle già rosse. Prosegui con A1.

### A1 — `prepareLayers` solo per i comandi che leggono canvas

- **Obiettivo:** un comando portato a tile non deve rendere calde tutte le tile
  del documento.
- **File:** `src/ui/app.ts` (`runCommand`, riga ~1258), `src/commands/types.ts`
  (interfaccia `Command`), `src/commands/builtin.ts`.
- **Come:** aggiungi a `Command` un campo opzionale `tileNative?: boolean`. In
  `runCommand`, salta `prepareLayers` e `pinLayers` quando `c.tileNative` è vero
  **e** il documento o il layer attivo supera i 16384 px. Marca `tileNative`
  solo i comandi che hai verificato non leggere `layer.canvas` sopra i
  16384 px: Fill, Clear, Cut, Copy, Layer via Copy/Cut, Flip layer/canvas,
  Merge Down, i comandi di selezione. I percorsi a tile caricano già da soli
  le tile che servono (`ensureHot` o `surface.ready(area)`).
- **Gate:** estendi `huge-layer-sweep-regression.html`: intorno a ogni comando
  `tileNative` conta quante tile hanno `hot` impostato prima e dopo (passa per
  `store.layers` → `surface.tiles`). Asserisci che un comando su una selezione
  piccola non scaldi più delle tile della selezione (più un margine).
- **Criterio:** il gate passa e la suite resta 46/46.
- **Non fare:** non togliere `prepareLayers` per tutti i comandi; quelli a
  canvas ne hanno bisogno, altrimenti leggono tile fredde come trasparenti.

### A2 — Dipingere dentro una selezione oltre i 16384 px

È il rifiuto più importante (pennelli, gomme, forme, pennello plugin).

- **Obiettivo:** pennello, gomma, pennello piuma e forme funzionano dentro una
  selezione (canvas o a tile) su un layer oltre i 16384 px, con anteprima dal
  vivo ritagliata.
- **File:** `src/tools/clip.ts` (`selectionClip`, `clipped`),
  `src/tools/paint.ts` (righe ~552 `nativeStroke`, ~574 `strokeClip`, ~620
  disegno ritagliato), `src/tools/shapes.ts` (modalità `bounded` già
  presente), `src/plugins/brushTool.ts` (righe ~146 e ~154).
- **Come:**
  1. In `clip.ts` aggiungi un tipo `LayerClip` che non è un canvas: un oggetto
     con `region(x, y, w, h): HTMLCanvasElement` sincrono, che restituisce la
     maschera di selezione per quel rettangolo dello spazio del layer.
     Costruiscilo in `selectionClip` quando il layer supera i 16384 px o la
     selezione è a tile. Deve tenere in cache le tile di maschera già
     calcolate (chiave: indice della tile, invalidata con
     `selection.version`). Le tile si calcolano con `maskTile` (asincrono),
     quindi **precaricale al pointer-down** per l'area visibile e, durante la
     pennellata, per la bounding box dello stroke con un margine. Finché una
     tile non è pronta, `region()` la tratta come non selezionata (niente
     pittura fuori dalla selezione) e richiede il ridisegno quando arriva.
  2. Aggiungi `clippedRegion(buffer, clip, scratch, originX, originY)`: come
     `clipped`, ma prende la maschera solo per il rettangolo del buffer.
  3. In `paint.ts` permetti `nativeStroke` anche con una selezione, quando il
     clip è un `LayerClip`. Nel commit nativo (`commitMask`) la selezione **non
     è supportata** dal worker WASM (accetta solo un rettangolo di clip):
     quindi con una selezione usa il commit a canvas limitato,
     `surface.commit(bufferRitagliato, origine, bounds)`, come fanno già le
     forme in modalità `bounded`.
  4. In `shapes.ts` togli il rifiuto con selezione e usa `clippedRegion`.
- **Gate (due):**
  - Parità su documento piccolo, forzando il percorso nuovo con un flag (es.
    `tileClip`): lo stesso stroke (`app.dispatch` down/move/up con punti fissi,
    pressione 1) con selezione a canvas sul percorso vecchio e con il percorso
    nuovo. Confronto byte per byte del layer risultante. Selezione sfumata e
    layer spostato (scala 1).
  - Sweep: pennello, gomma, pennello piuma, gomma piuma, pixel brush e le 6
    forme escono dalla lista `REFUSED` nel passaggio con selezione e vanno in
    `WORKS.selection`.
- **Criterio:** entrambi i gate passano; la latenza del gate M3
  (`wasm-store-paint`) non peggiora (3 run prima e 3 dopo, A/B).
- **Non fare:** non costruire mai un canvas di clip grande quanto il layer. Non
  disattivare la selezione in silenzio.

### A3 — Strumenti di ritocco

Spot healing, blur, sharpen, smudge, dodge, burn, sponge, background eraser,
history brush: `src/tools/retouch.ts`.

- **Problema:** `onPointerDown` (riga ~64) fa `output: copyCanvas(surface)`
  (riga ~89), cioè copia l'intero layer.
- **Come:** con layer oltre i 16384 px, lavora su una **regione** che cresce: al
  pointer-down materializza solo `rect(punto ± raggio·2)` con
  `surface.ready(area)` + `surface.materialize(area)`; quando lo stroke esce
  dalla regione, ingrandiscila (nuovo canvas più grande, ci copi il vecchio, ci
  aggiungi le tile nuove). Il campionamento `source` di spot healing e history
  brush va limitato alla stessa regione più un margine. Al pointer-up
  `surface.commit(regione, origine, areaToccata)`. La selezione usa il
  `LayerClip` di A2.
- **Limite:** se la regione supererebbe 16384 px, ferma lo stroke con un
  messaggio (è un'unica pennellata più grande del limite del canvas).
- **Gate:** parità su documento piccolo (flag che forza il percorso a regione)
  per ciascuno dei 9 tool con uno stroke fisso; sweep: tutti e 9 escono da
  `REFUSED`.
- **Criterio:** 9 parità byte-identiche.
- **Non fare:** non riscrivere gli algoritmi dei tool; cambia solo da dove
  leggono e dove scrivono.

### A4 — Riempimenti per contiguità (secchiello, gomma magica, bacchetta)

`src/tools/fill.ts` (righe ~30 e ~114), `src/tools/wand.ts` (`sampleSource`
riga ~19).

- **Come:** un flood fill a scanline che attraversa le tile. Struttura dati: una
  mappa `indiceTile → Uint8Array(256*256)` dei pixel visitati, creata solo per
  le tile raggiunte; una coda di segmenti `(y, x0, x1)` in coordinate del
  layer. Il pixel di partenza dà il colore di riferimento; la tolleranza
  confronta come fa la versione attuale (**leggi il codice esistente e copia
  la formula, compresi alfa e "contigui"**). Le tile si leggono come byte con
  `ensureHot` + `bytesOfTile` (`src/core/tiles/residency.ts`) oppure
  `wasmTierGet` se hanno `wasmId`. Il risultato è una maschera a tile:
  per il secchiello va in `paintTiles`/`fillTiles` come maschera, per la gomma
  magica in `eraseTiles`, per la bacchetta in `store.setSelection(superficie, op)`.
  Ricordati `await breathe()` nel ciclo e un `AbortController` per un nuovo click.
- **Gate:** parità su documento piccolo con un'immagine che ha regioni
  connesse **che attraversano i bordi delle tile** e regioni dello stesso
  colore **non** connesse (che non devono essere riempite). Testa le opzioni
  contiguo sì/no, tolleranza 0 e 32, campiona tutti i layer sì/no.
- **Criterio:** byte-identico per secchiello e gomma; per la bacchetta la
  selezione è identica.

### A5 — Select › Modify e Smooth su tile

`src/commands/builtin.ts` (`modify`, Smooth) e `src/commands/pixels.ts`
(`reshapeMask`, riga ~107, che usa `signedDistance`).

- **Come:** Expand/Contract/Border/Smooth dipendono solo dai pixel entro il
  raggio: per tile con halo = raggio + 2, come `featherSurface` in
  `selectionTiles.ts`. Disegna le tile vicine in un blocco (trasparente fuori
  dal documento), applica `reshapeMask` al blocco e tieni il centro.
- **Attenzione:** verifica che la distanza con segno di `signedDistance` sia
  davvero locale entro il raggio (una EDT esatta lo è solo fino alla
  distanza che usi). Misuralo nel gate prima di fidarti.
- **Gate:** parità con la versione a canvas su documento piccolo, raggi 1, 4,
  20, selezione con bordi sfumati e forme vicine ai bordi delle tile.

### A6 — Filtri che dipendono dalla posizione

Scanlines, Slice glitch, Ordered dither, Pixelate, Tape bandwidth, Zoom blur,
Halftone, Vignette, Wave, Pixel sort (`src/filters/builtin.ts`,
`src/filters/extra.ts`).

- **Come:** classificali uno per uno **leggendo il codice**, e per ognuno scrivi
  nel registro in quale classe sta:
  1. *griglia ancorata all'origine* (Pixelate, Halftone, Scanlines, Ordered
     dither): aggiungi all'interfaccia `Filter` (`src/filters/types.ts`) un
     metodo opzionale `applyAt(src, values, originX, originY, layerW, layerH)`
     che sposta la griglia dell'offset della tile, poi usalo in
     `filterSurface`;
  2. *dipende dal centro o dalle dimensioni* (Vignette, Zoom blur): stesso
     `applyAt`, con le dimensioni del layer intero;
  3. *casuale o globale* (Slice glitch, Tape bandwidth, Pixel sort, Wave):
     decidi se esiste un equivalente deterministico per tile (seme dalla
     posizione); se no, resta un rifiuto: scrivilo in "Eccezioni proposte"
     con il motivo e prosegui.
- **Gate:** per le classi 1 e 2, parità byte-identica con `runFilter` in
  `tile-filters-regression.html`.

### A7 — Object Selection e Select › Subject

`src/tools/objectSelect.ts` (`source()`, riga ~570; il rifiuto attuale è
all'inizio di `source()`).

- **Come:** i modelli leggono comunque a bassa risoluzione (1024 px). Usa
  `proxyOf(surface, maxPixels)` di `src/filters/tiled.ts` per la sorgente
  dell'intero layer e **scala** il `rect` restituito. I ritagli ravvicinati
  (`closeUp`) devono leggere 1:1 solo il riquadro con
  `surface.materialize(area)` (che è ≤ 16384 px). Il risultato (una maschera a
  bassa risoluzione) passa a `commitSelection`, che in modalità tile lo
  ridisegna con `canvasSurface`.
- **Gate:** non esiste parità (i modelli non sono deterministici tra
  backend). Verifica invece che, su un documento piccolo, la selezione
  ottenuta con la sorgente proxy coincida con quella attuale entro un IoU ≥
  0.98, su 3 riquadri fissi di `photo.jpg`. Se i modelli non si scaricano
  nel browser headless, implementa comunque la sorgente proxy, verifica con
  un gate che la sorgente e il `rect` scalato siano corretti **senza**
  eseguire il modello (dimensioni, coordinate, nessun `materialize` del layer
  intero), annota nel registro che l'IoU non è stato misurato e perché, e
  prosegui. Non sostituire il modello con un finto.

### A8 — Copy Merged e Copy senza selezione

- **Copy Merged:** componi solo il riquadro selezionato con il compositor a
  bande (`compositeBand`, già usato da `layer.flatten` in
  `src/commands/builtin.ts` riga ~40) invece di `merger.composite(doc)`.
- **Copy senza selezione** di un layer oltre i 16384 px: resta un rifiuto (gli
  appunti sono un canvas). Scrivilo in "Eccezioni proposte".

### A9 — Chiusura di M4

- Aggiorna `docs/wasm-store-m4.md`: cosa è portato, i gate, la lista finale di
  eccezioni proposte (rimandando al registro).
- Lancia suite completa, gruppo con flag, sweep.
- Scrivi nel registro il riepilogo di M4, fai il commit e passa a B1.

---

## 6. Fase B — M5: il motore GPU nel worker dello store

**Definizione (documento di architettura):** il motore GPU si sposta nel
worker dello store e carica le tile direttamente dalla memoria WASM; sostituisce
E1 e la metà "upload" di E6.

**Stato attuale:**

- `src/gpu/engineClient.ts`: con `wasmGpuEngine` + `wasmStore` il trasporto è
  `'store'` (riga ~74) e il motore gira nel worker
  (`src/core/tiles/fx/worker.ts`, funzione `engine`, righe ~115–165).
- Gli upload diretti esistono (`source.upload`, `getPremultiplied` in WASM,
  `writeTexture` dalla memoria lineare), ma **solo per le tile con `wasmId`**.
  Le altre restano sul percorso a bitmap.
- `src/core/viewWorker.ts` (riga ~261) fa ancora `tiled.materialize(area)` e
  `createImageBitmap` per mandare superfici ai view worker: è la "copia per
  layer intero" che M5 deve togliere.
- `gpuEngine` è default off e si attiva solo da 1024 layer in su
  (`gpuEngineMinLayers`).

### B1 — Misura di partenza (nessuna modifica)

- **Comandi:**
  ```powershell
  $env:LOSSY_TEST_BASE_URL='http://localhost:5175'; $env:LOSSY_TEST_GPU='1'
  node scripts/run-browser-cdp-checks.mjs wasm-store-gpu gpu-engine-regression gpu-store-upload-regression gpu-tile-regression gpu-residency-regression
  Remove-Item Env:LOSSY_TEST_GPU
  ```
- **Riporta:** quali passano; dalle statistiche del motore (`stats()` in
  `engineClient.ts`: `wasmDirectUploads`, `wasmUploadBytes`, `tilesSent`)
  quante tile passano dall'upload diretto e quante dalle bitmap, su una scena
  di prova con 1024 layer.
- **Se il WebGPU headless non è disponibile** (le pagine `gpu-*` falliscono
  tutte su `navigator.gpu`): prova la stessa esecuzione con il browser della
  tua sessione (non headless), se ne hai uno. Se nemmeno lì c'è WebGPU,
  esegui comunque B2 e B3 (il codice e i gate CPU che puoi far girare),
  annota nel registro che la parte GPU non è stata verificata e perché, e
  prosegui. Non simulare la GPU.

### B2 — Ogni tile della scena con un `wasmId`

- **Obiettivo:** zero upload da bitmap quando `wasmGpuEngine` è attivo.
- **Come:** in `GPUEngineClient`, prima di inviare una scena, le tile senza
  `wasmId` vanno messe nello store con `wasmTierPut(await bytesOfTile(tile))` +
  `adoptWasmTile` (come fa già `surface.commit` per i commit piccoli). Fallo in
  batch e con `breathe()`. Non bloccare il frame: le tile non ancora pronte
  usano il percorso a bitmap per **quel** frame.
- **Gate:** in `wasm-store-gpu.html`, dopo il secondo frame `tilesSent` da
  bitmap deve essere 0 e `wasmDirectUploads` uguale al numero di tile visibili.
  Il confronto dei pixel con il compositor CPU deve restare quello attuale.

### B3 — Togliere le copie per layer intero ai view worker

- **File:** `src/core/viewWorker.ts` (righe ~240–270), flag esistente
  `viewWorkerTiles` (descrizione: "Send immutable tiles to CPU view workers
  without materializing whole layers").
- **Come:** il ramo con `tiles` (sopra la riga ~261) manda già le tile; rendilo
  l'unico percorso per le superfici a tile, togliendo
  `tiled.materialize(area)`. Con `wasmStore` il worker di vista legge le tile
  dallo store (via `wasmTierGet`) invece di riceverle come bitmap.
- **Gate:** `view-worker-regression` e `view-work-regression` passano con
  `viewWorkerTiles` attivo; aggiungi un contatore di `materialize` (come nello
  sweep) che deve restare a 0 durante il pan.

### B4 — Operazioni GPU non portate

- **Come:** lancia tutti i gate `gpu-*` con `wasmGpuEngine` attivo e annota per
  quali operazioni il motore ricade sulla CPU (le statistiche del motore e i
  log del runtime in `src/gpu/engineRuntime.ts`). Per ognuna: portala, oppure
  scrivila in "Eccezioni proposte" con il motivo.

### B5 — Tabella per la decisione sui default

- Prepara una tabella: per 3 documenti (1 000, 5 000 e 10 000 layer; uno con
  effetti) tempi di frame, memoria GPU, memoria JS, con `wasmGpuEngine` on e off
  (3 ripetizioni ciascuno, A/B alternato).
- **Non cambiare i default.** Metti la tabella nel registro, in "Decisioni da
  rivedere", con la tua raccomandazione motivata, e passa a C0.

**Criterio di chiusura di M5:** B2 e B3 dimostrati dai gate, B4 senza ricadute
non elencate nel registro, tabella B5 nel registro.

---

## 7. Fase C — M6: thread sotto isolamento

**Definizione:** filtri, flatten e LZ4 in parallelo quando la pagina è
cross-origin isolated; il percorso a thread singolo (`pump`) resta come
fallback.

**Leggi prima `docs/wasm-store-isolation.md`.**

### C0 — Verifica degli strumenti (nessuna modifica)

- Un modulo WASM con thread richiede `-C target-feature=+atomics,+bulk-memory`
  e la standard library ricompilata (`-Z build-std=std,panic_abort`), quindi il
  toolchain **nightly**. Su questa macchina `rustup toolchain list` mostra
  `stable` (default) e `nightly`, ma al 25 ottobre 2026 il nightly **non ha**
  il target `wasm32-unknown-unknown` né il componente `rust-src` (verificato:
  ha solo `x86_64-pc-windows-msvc`). Controlla di nuovo con:
  ```powershell
  rustup target list --installed --toolchain nightly
  rustup component list --installed --toolchain nightly
  ```
- **Se mancano (com'è oggi), installali** e annotalo nel registro:
  ```powershell
  rustup target add wasm32-unknown-unknown --toolchain nightly
  rustup component add rust-src --toolchain nightly
  ```
  Non cambiare il toolchain di default (resta `stable`): usa il nightly solo
  per la build con thread, con `cargo +nightly`. Se l'installazione fallisce
  (rete, spazio), annota l'errore esatto, salta C4 e prosegui con C1–C3.
- Verifica che il server con isolamento funzioni (`docs/wasm-store-isolation.md`,
  porta 5177) e che `isolation-regression` passi lì.

### C1 — Filtri a tile in parallelo, senza isolamento (il passo più utile)

Non serve SharedArrayBuffer: `filterSurface` lavora già tile per tile, e ogni
tile è indipendente.

- **File:** `src/filters/tiled.ts`, `src/core/workerPool.ts` (`WorkerPool`),
  `src/filters/filter.worker.ts` (esegue già i filtri `pure` su
  `OffscreenCanvas`).
- **Come:** per i filtri con `pure: true`, invece di `f.apply` sul main thread,
  manda il blocco (tile + halo) come `ImageData` al pool; ricevi i pixel e fai il
  resto (ritaglio, selezione, preserveAlpha) come ora. Al massimo N blocchi in
  volo (N = numero di worker del pool). I filtri non `pure` restano sul main
  thread.
- **Attenzione:** la parità è da dimostrare, non da presumere: un blocco
  passato per `getImageData`/`putImageData` subisce una
  de-premoltiplicazione e una ri-premoltiplicazione. Se i byte cambiano, il
  gate te lo dirà: in quel caso misura dove cambiano e riporta.
- **Gate:** `tile-filters-regression` con un flag nuovo (es.
  `tileFilterWorkers`) attivo: stessi confronti byte-identici. Più una misura:
  tempo della striscia 20000×600 e di un 8000×8000, con il flag spento e
  acceso, 3 ripetizioni, A/B.
- **Criterio:** parità invariata e accelerazione misurata.

### C2 — Isolamento in produzione

Quale hosting usare lo sceglie l'utente alla fine: tu prepari **tutte** le
strade, pronte ma spente, senza cambiare nessuna configurazione di
pubblicazione esistente.

- **Le tre strade:**
  1. Amplify con header personalizzati: l'esempio c'è già
     (`docs/deployment/amplify-customHttp.example.yml`). Verificalo sul server
     di build isolato (`LOSSY_COI=1 node scripts/serve-build.mjs 5178`, vedi
     `docs/wasm-store-isolation.md`) con `isolation-regression`.
  2. GitHub Pages con un service worker COI: **scrivilo** (es.
     `public/coi-serviceworker.js`: la cartella `public/` oggi non esiste, è
     quella che Vite copia alla radice del sito; più la registrazione in un
     modulo a parte),
     con il ciclo di reload controllato (un solo reload, niente loop se il
     browser rifiuta). La registrazione deve essere **spenta di default**
     (flag `coiShim`, default `false`) e non deve mai attivarsi in un'origine
     `null` (build Artifact). Gate: una pagina che con il flag acceso arriva a
     `crossOriginIsolated === true` dopo un solo reload, e con il flag spento
     non registra nulla.
  3. Isolamento solo in sviluppo: è lo stato attuale, non serve lavoro.
- La build Artifact (single-file, origine `null`) **non può** essere isolata e
  deve continuare a funzionare come oggi: verificalo con
  `built-wasm-regression` dopo `npm run build`. Se la build fallisce per
  `@jsquash` mancante, annotalo e prosegui.
- Metti in "Decisioni da rivedere" un confronto delle tre strade (cosa
  serve, rischi, cosa hai verificato) e prosegui con C3.

### C3 — Matrice dei modelli sotto isolamento

L'isolamento (`COEP: credentialless`) può bloccare i download dei modelli.

- **Come:** sul server isolato (5177) esegui per ogni modello elencato in
  `src/segment/types.ts`, `src/segment/worker.ts`, `src/segment/cascadePsp.ts`:
  download, caricamento e un'inferenza su `photo.jpg`. Usa
  `isolated-model-regression.html` come base, estendila a tutti i modelli.
- **Riporta una tabella:** modello, download sì/no (con l'errore esatto),
  inferenza sì/no, tempo. **Non sostituire mai** un modello che fallisce con un
  finto: un fallimento è un risultato.

### C4 — Build WASM con thread e pool per LZ4/pump

Solo se in C0 il nightly ha il target `wasm32-unknown-unknown` e `rust-src`
(installati da te o già presenti); altrimenti annota il motivo nel registro e
passa a C5.

- **File:** `scripts/wasm-store/build.mjs` (aggiungi un'uscita separata, es.
  `fx_tiles.threads.wasm`, senza toccare la build attuale),
  `native/fx-tiles` (il thread nativo di trim è escluso per wasm32: leggi il
  codice prima di cambiare), `src/core/tiles/fx/worker.ts`, `glue.ts`.
- **Come:** una `WebAssembly.Memory` condivisa e un piccolo pool di worker che
  importano lo stesso modulo; la compressione LZ4 delle tile calde
  (`pump`) divisa tra i worker, con le stesse invarianti dello store (una tile
  non si libera mentre un altro thread la legge: riferimenti e pin come in
  `retain`/`evict`). Al primo errore di inizializzazione dei thread si torna al
  modulo a thread singolo.
- **Gate:** `wasm-store-regression`, `residency-regression`,
  `scratch-regression` e `wasm-store-paint` devono passare **sia** sul server
  normale (modulo a thread singolo) **sia** su quello isolato (modulo con
  thread). In più una misura del tempo di `pump` su 1 000 tile, prima e dopo.
- **Criterio:** stessi byte, nessuna perdita di tile, accelerazione misurata.

### C5 — Chiusura di M6

Aggiorna `docs/wasm-store-isolation.md` e `docs/wasm-store-m2-m6-notes.md`.
Scrivi in cima al registro il **riepilogo finale** (sezione 8.2). **Non
attivare l'isolamento in produzione** e non toccare le configurazioni di
pubblicazione: lo fa l'utente dopo aver letto il registro.

---

## 8. Il registro `docs/handoff-log.md`

### 8.1 Una voce per passo

Aggiungila alla sezione "Passi" alla fine di ogni passo, prima del commit.

```
### <A1 / B2 / …> — <titolo del passo>
Stato: CHIUSO | NON CHIUSO | SALTATO (<motivo>)
Commit: <hash>

Cosa ho cambiato:
- <file>: <cosa e perché, una riga>

Gate:
- <pagina>: ALL PASS | FAIL (<riga di errore esatta>)
- suite completa: <N> su <totale> (pagine nuove: <elenco>)
- gruppo wasmStore,wasmPaint: <N> su 7
- typecheck: pulita (a parte i 4 @jsquash noti) | <errori>

Misure (se il passo ne ha):
- <cosa>: <min> (<intervallo>) su <N> ripetizioni, A/B alternato

Cosa NON ho fatto / limiti noti:
- <…>

Da rivedere per l'utente:
- <decisioni prese al posto suo, eccezioni proposte, dubbi>
```

### 8.2 Il riepilogo finale

Quando hai finito C5 (o l'ultimo passo che hai potuto fare), scrivi **in
cima** al registro:

1. una tabella con ogni passo, il suo stato e il commit;
2. l'esito finale di suite completa, gruppo con flag e sweep, con la lista
   `REFUSED` finale;
3. "Decisioni da rivedere" e "Eccezioni proposte" riassunte, in ordine di
   importanza;
4. cosa resterebbe da fare per chiudere davvero M4, M5 e M6, se qualcosa non
   è chiuso.

Poi fai l'ultimo commit. Il lavoro è finito.

---

## 9. Situazioni difficili: cosa fare (senza fermarti)

| Situazione | Cosa fare |
|---|---|
| A0 non dà 46/46 o 7/7 | Registra le pagine rosse in "Fallimenti preesistenti": sono la nuova base. Prosegui. |
| Il dev server su 5175 non risponde | Riavvialo su 5175 (comando in 2.2), annotalo, prosegui. |
| Un gate esistente fallisce dopo una tua modifica | Il bug è tuo finché una misura non dice il contrario (3.1). Dopo due ipotesi verificate senza esito: riporta il codice a gate verdi (annulla o metti dietro un flag spento), registra il passo come NON CHIUSO con l'output esatto, prosegui col passo dopo. |
| Per far passare un gate dovresti allentare un'asserzione | **Non farlo.** Stesso trattamento della riga sopra. |
| Serve una dipendenza npm | **Non** lanciare `npm install`/`npm ci` (cancellano `node_modules` sotto i server attivi). Scrivi in "Decisioni da rivedere" quale pacchetto serve e perché, e salta la parte che lo richiede. |
| Serve un componente Rust | Installalo (C0), annotalo. |
| Un passo chiederebbe di cambiare un default, l'hosting o di attivare l'isolamento | Non farlo: prepara tutto spento (C2), metti misure e raccomandazione in "Decisioni da rivedere", prosegui. |
| Un'operazione non è portabile | Lascia il rifiuto con un messaggio chiaro, scrivila in "Eccezioni proposte" con il motivo tecnico, prosegui. |
| WebGPU headless o download dei modelli non funzionano | Vedi B1 e A7: fai la parte verificabile, annota cosa non è stato verificato, prosegui. Mai risultati simulati. |
| Trovi lavoro non committato che non è tuo | Non toccarlo e non farne stash. Annotalo nel registro e lavora sui file tuoi; nei commit aggiungi solo i file che hai modificato tu (`git add <file>`, mai `git add -A`). |
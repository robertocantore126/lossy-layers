# Motore: correzioni del primo controllo - 2026-10-26

Chiusura delle quattro regressioni emerse dal controllo del motore GPU/tile
store e degli otto finding della bug hunt generale. Verifiche con Chrome
headless su GPU vera. Nessun commit, nessun push.

Log: `stress-output/status-2026-10-26-*-fixed.log` e
`stress-output/status-2026-10-26-*-findings.log` (worktree principale) e
`lossy-layers-wasm/stress-output/status-2026-10-26-*-findings.log`.

## Correzioni

### 1. Undo rotto da `TiledSurface.clone()` (`src/core/tiles/surface.ts`)

Il diff non committato faceva condividere la canvas `identity` tra lo snapshot
di history e la superficie in modifica. Una scrittura su un lato incrementava
l'id di entrambi, quindi l'undo non ritrovava più la propria cache (e la canvas
restituita da `materialize()` non era più quella originale).

Il clone torna ad avere un handle proprio con `inheritContent`: stesso id di
partenza, id nuovo alla prima scrittura. La divergenza `from -> id` e' proprio
cio' che dice a compositor e history quali pixel sono cambiati. Nel file restano
solo commenti esplicativi: il comportamento e' quello di `19d18b8`.

Conseguenza: l'ottimizzazione "zero allocazioni per clone" non c'e' piu'. La
canvas di identita' non riceve mai un contesto ne' pixel, quindi e' un handle
leggero; se si vuole togliere anche quello, serve un handle logico di 1x1 con
la dimensione della superficie passata a `markDirty` (cambiamento separato, non
fatto qui).

### 2. `gpu-engine-regression` e ammissione a costo

Il test usa un documento 300x200 (0,06 MP) e la nuova ammissione richiede
`engineMinDocMP` 16. Il test ora salva anche `engineMinDocMP:0, engineMinCost:0`:
l'ammissione a costo resta attiva, il documento piccolo viene ammesso. Nessun
default cambiato.

### 3. GPU nel runner per `wasm-store-gpu`

`scripts/run-browser-cdp-checks.mjs` (entrambi i worktree) abilitava la GPU solo
per i nomi `gpu-*`; `wasm-store-gpu` partiva con `--disable-gpu`. Ora il test
`/(^|-)gpu(-|$)/` copre anche `wasm-store-gpu`, e `LOSSY_TEST_GPU` resta
l'override esplicito.

### 4. Crash di `scaleStyle` su stile legacy

Riprodotto: `paste-styles-regression` assegna a una superficie viva uno stile
nel vecchio formato a slot (`{dropShadow:{...}}`, senza `items`). Il test
restava verde ma il frame loop lanciava quattro `TypeError` da
`scaleStyle` (`s.items.map`).

Aggiunto `styleItems()` in `src/effects/style.ts` e usato in `scaleStyle`,
`styleIsActive`, `liveEffects`, in `ops.ts` (global light, hide/show effects,
`anyEffectsShown`) e in `stylePatterned` del compositor. Uno stile senza lista
viene trattato come "nessun effetto": `normalizeStyle` continua a convertire i
vecchi slot quando arrivano da un file. Il fixture di `paste-styles` ora
verifica anche che il frame loop non muoia.

La stessa protezione e' stata portata nel worktree WASM, che ha lo stesso codice
e lo stesso fixture.

## Bug hunt: gli otto finding

Report: `stress-output/bug-hunt-2026-10-26.md`. Ognuno ha un test che fallisce
se la correzione viene tolta; la prova e' stata fatta rimettendo il codice
originale (o disattivando il fix) e guardando il test diventare rosso.

1. **Alta - la maschera materializzata a ogni frame** (`src/core/admission.ts`).
   `viewCost` legge `l.maskSurface` e solo se manca `l.mask`, e conta la
   maschera solo con `maskEnabled !== false`. Il getter `mask` alloca l'intera
   canvas e sopra 16384 px di lato lancia: non va mai toccato da un costo.
   Test in `admission-regression` con un getter che lancia, su un documento
   16385x4000.
2. **Media - eviction sotto budget** (`src/core/tiles/residency.ts`).
   `evictNow()` non fa scan ne' drop se i byte sono gia' sotto budget, e
   controlla il budget prima di ogni `drop`. Sotto budget non consuma i
   `secondChance` dei tile caldi. Test esteso in `residency-regression`.
3. **Media - lift deciso dal numero di layer** (`src/core/compositor.ts`).
   `liftLayers` usa la rotta dell'ultimo frame (`route === 'worker'` e
   `routeDoc === doc`) invece della soglia 1024. Il caso "100 MP con sei layer"
   ora arriva al worker e il lift e' disponibile. `view-worker-regression` e
   `style-workers-regression` verdi.
4. **Media - contagocce fermo dopo pan/zoom** (`src/ui/app.ts`).
   La copia leggibile e' chiaveata su canvas + `shownVersion` + `sampleViewKey`,
   incrementato in `onViewChange`. Test in `viewport-regression`: campione prima
   e dopo un pan.
5. **Media - handle WASM non rilasciati** (`lossy-layers-wasm` `fx/worker.ts`).
   `dropRetained()` libera nel `catch` del job rifiutato e in `resetEngine` gli
   handle che il runtime non ha adottato. Test in `wasm-store-gpu`: job
   accodato, reset concorrente, conteggio handle tornato al baseline (3/3
   esecuzioni stabili; senza `dropRetained` in `resetEngine` il test fallisce).
6. **Bassa - gesture span chiuso prima del replay** (`src/ui/app.ts`).
   Un evento accodato non chiude il gesture; la chiusura avviene al replay del
   suo `up`, o nel `catch` se il replay non parte.
7. **Bassa - limite per lato del canvas** (`src/core/canvas.ts`).
   `canHoldCanvas` impone `MAX_CANVAS_SIDE = 16384` oltre al limite di area;
   `DocumentTooLarge` cita entrambi. Test in `admission-regression` per
   16384², 20000x5000, 16385x4000 e per il rifiuto di `docCanvas`.
8. **Bassa - contagocce sul canvas sbagliato con `gpuEngine`** (`src/ui/app.ts`,
   `src/ui/viewport.ts`). `viewport.engineFrame()` espone canvas, rettangolo,
   scala e serial del frame GPU; `sampleView` lo legge quando copre il punto.
   Test in `viewport-regression` con un frame sintetico.

I finding 1-4 e 6-8 riguardano codice che nel worktree WASM non esiste ancora
(`admission.ts`, la cache `sampleReadable`, i gesture span, `MAX_CANVAS_*`, il
nuovo `evictNow`); solo il 5 e' suo ed e' stato corretto la'.

## Gate di prestazione della fase 3 (26 ottobre, app reale)

Misurati con l'app vera sul fixture da 4096 layer e 4096 px, GPU hardware
(NVIDIA Ampere, WebGPU senza fallback):

| Gate | Soglia | Misura | Esito |
|---|---|---|---|
| Drag: lift visibile | ≤50 ms | 249 / 281 / 153 / 214 ms | **FAIL** |
| Drag: rilascio→esatto | ≤150 ms | 458 / 71 / 478 / 110 ms | **FAIL** (2 gesti su 4) |
| Drag: frame main p50 | ≤8 ms | 11.3 / 8.5 / 12.8 / 10.8 ms (globale 11.2, n=230, p90 16.6, max 24.3) | **FAIL** |
| Task lunghi durante i gesti | nessuno >50 ms | 1 task da 106 ms | **FAIL** |
| Nuovo livello .35: primo contenuto | ≤150 ms | 380 ms | **FAIL** |
| Nuovo livello .35: vista intera | ≤500 ms | 1706 ms | **FAIL** |
| Pan da vicino: nessuna zona vuota | nessuna | pan presentato in 75 ms; lo harness non campiona le zone vuote | **NON MISURATO** |
| Device GPU perso | torna alla CPU, esatta | `gpu-engine-regression` 6/6, media 0.000 | PASS |

Dove va il tempo (log `phase3-drag-engine-2026-10-26.log`): il worker compone
101 frame in 17.8 s, 50–114 ms ciascuno durante il gesto, con 2 nodi in cache e
1 sola tile cambiata; il main thread aspetta la presentazione (p50 11.2 ms) e
paga il lift CPU. L'apertura del fixture costa 11.5 s. Nella vista il primo
crop a scala 1 richiede 7066 ms (6459 ms di render del worker, 4313 upload,
157 flush); il nuovo livello .35 mostra il primo contenuto a 380 ms e completa
a 1706 ms (1327 ms per il frame pieno). Non è un problema di cache mancante:
la rivisita della stessa vista è 0 ms e la rivisita del crop a scala 1 costa
201 ms (123 ms al primo contenuto).

**Conclusione: i gate della fase 3 non passano, quindi `gpuEngine` resta
spento di default** (`gpuEngineMinLayers` invariato). Il motore in worker è
corretto (parità e device loss verdi) ma non è più veloce del percorso attuale
su questo fixture: il collo di bottiglia è la composizione nel worker
(50–114 ms per frame con cache calda), non il trasporto dei pixel.

## Esiti

### Worktree principale (`perf/big-files-2026-10-25` @ `19d18b8` + diff)

| Verifica | Esito |
|---|---|
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `npm test` | **26/26 ALL PASS** |
| `npm run test:gpu` | **13/13 ALL PASS** |
| `LOSSY_TEST_PERF=gpuGraph npm run test:gpu` | **13/13 ALL PASS** |

Fase 2, grafo forzato, i due casi che il 16 ottobre erano rossi:

| Caso | 16 ottobre | Oggi | Tolleranza |
|---|---|---|---|
| group pattern, vista .5 | media 1.879, lontani 2.55% | max 53, media 0.539, lontani 0.37% | media 2.5, lontani 2.5% |
| group stack, vista .5 | media 2.638, lontani 2.80% | max 134, media 2.242, lontani 2.00% | media 2.5, lontani 2.5% |

`gpu-engine-regression` passa 6/6, device loss compreso, senza disattivare
l'ammissione a costo.

Subset a tile dopo i finding: `tiles-regression`, `tiled-project-regression`,
`large-tiled-app-regression`, `residency-regression` **4/4 ALL PASS**.

### Worktree WASM (`perf/wasm-tile-store` @ `839b183` + correzioni)

| Verifica | Esito |
|---|---|
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `npm test` (23 pagine funzionali) | **23/23 ALL PASS** |
| `npm run test:gpu` | **13/13 ALL PASS** |
| store/gate (second-frame, staging, upload, store-gpu, store-regression, paint, tile-filters, selection-tiles, layer-tiles) | **9/9 ALL PASS** |
| `wasm-store-gpu` senza `LOSSY_TEST_GPU` | **6/6 ALL PASS** (incluso il job rifiutato) |

Gate B1/B2/B4 e C2/C3 rieseguiti il 26 ottobre (registro completo in
`lossy-layers-wasm/docs/wasm-store-gates-2026-10-26.md`):

| Gate | Esito |
|---|---|
| B1 baseline 1024 layer | 1 frame, 1024 tile da bitmap, 0 upload diretti, 2001 ms, delta max 1 — **ALL PASS** |
| B2 upload diretti dallo store | second-frame (frame 2: 1024 upload diretti, 1 MiB), staging, upload, `wasm-store-gpu` 6/6 — **ALL PASS** |
| B4 tutti i gate GPU con `wasmStore,gpuEngine,wasmGpuEngine` | **13/13 ALL PASS**, device loss compreso; 13/13 anche con i default |
| C2 build/Artifact/isola/shim | `built-wasm`, `built-isolation`, `isolation-regression?perf=coiExpected`, shim spento e `?mode=on` — **ALL PASS** |
| C3 matrice 7 modelli su 5177 | `pass: true`, 7/7 scaricati e inferiti |

Durante B4 è emerso e stato corretto un bug pre-esistente a `839b183`:
`TiledSurface.commit` adottava un canvas pieno come cache dell'intera superficie
anche quando il commit toccava solo una banda (`gpu-pages-regression` dava
72.2/78.8% di pixel diversi). La stessa pagina pinnava male il riferimento CPU
(tile evase durante `ready()` → zone nere nel riferimento, non nella GPU); ora
le pinna per lo snapshot, senza toccare l'asserzione.


## File toccati da queste correzioni

- `src/core/tiles/surface.ts` (solo commenti: clone ripristinato)
- `src/effects/style.ts`, `src/effects/ops.ts`, `src/core/compositor.ts`
- `src/core/admission.ts`, `src/core/tiles/residency.ts`, `src/core/canvas.ts`
- `src/ui/app.ts`, `src/ui/viewport.ts` (contagocce, gesture, frame engine)
- `scripts/gpu-engine-regression.html`
- `scripts/admission-regression.html`, `scripts/residency-regression.html`,
  `scripts/viewport-regression.html`
- `scripts/run-browser-cdp-checks.mjs` (entrambi i worktree)
- `scripts/bench/diagnose.mjs` (nuovo: un comando per gate + tracer + profilo)
- `package.json` (script `diagnose`)
- `scripts/paste-styles-regression.html` (entrambi i worktree)
- worktree WASM: `src/effects/style.ts`, `src/effects/ops.ts`,
  `src/core/compositor.ts`, `src/core/tiles/fx/worker.ts`,
  `scripts/run-browser-cdp-checks.mjs`, `scripts/paste-styles-regression.html`,
  `scripts/wasm-store-gpu.html`

## Resta aperto

- Gate fase 3 **falliti**: lift (153–281 ms contro 50), rilascio (110–478 ms
  contro 150 su due gesti), p50 (11.2 contro 8), 1 task lungo da 106 ms, nuovo
  livello .35 (380 ms al primo contenuto, 1706 ms la vista intera). `gpuEngine`
  resta spento di default. Il collo di bottiglia misurato è il frame del worker
  (50–114 ms con cache calda e una sola tile cambiata).
- Il gate "pan senza zone vuote" non è misurato da `view.mjs`: va aggiunto un
  campionamento delle zone vuote, altrimenti resta non verificato.
- Attribuzione del frame del worker con il profilo CPU (`npm run diagnose`,
  `scripts/bench/diagnose.mjs`) e, se il tempo è sulla GPU, timestamp query
  (`timestamp-query`) oggi assenti in `src/gpu`.
- L'ottimizzazione dell'handle di identita' (vedi punto 1) se la si vuole
  recuperare senza rompere l'undo.

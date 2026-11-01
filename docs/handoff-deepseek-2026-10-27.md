# Handoff per DeepSeek — 27 ottobre 2026

Branch di partenza: `dev` a `a76b11e` (non pushato). Lavora su `dev` o su un
branch nuovo da lì. Scritto da Claude dopo l'analisi del trace dell'utente
`lossy-trace-2026-10-27T16-15-39.json` (4096 layer, documento 4096², vista al
18 %, RTX 3060, flag tutti di default).

**Leggi tutto prima di toccare codice.**

## 0. Regole

1. Fai i task **nell'ordine**, uno alla volta. Ogni task: obiettivo, dove,
   cosa fare, gate, criterio di chiusura, cosa NON fare.
2. **Misura prima, poi correggi, poi rimisura** con lo stesso scenario. Un
   task senza numeri prima/dopo non è chiuso. Prima/dopo a coppie alternate,
   con un warmup (vedi `docs/PERFORMANCE-OPPORTUNITIES-2026-10-27.md` §3).
3. Fixture: `stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy`
   (gitignorato, esiste già; si rigenera con `node scripts/generate-stress-project.mjs`).
   Caricamento automatico: vedi `.freebuff/open-stress-smoke.mjs`.
4. Trace: `lossy.trace.start()` / `lossy.trace.stop()` / `lossy.trace.download()`
   (`docs/tracing.md`). `window.lossy` è un oggetto, non una funzione.
   Per leggere un trace: `.freebuff/analyze-user-trace.mjs`, oppure aggrega gli
   span `X` per nome e guarda gli `args` di `engine render` (sono dettagliati).
5. Gate da tenere verdi: `npm test`, `npm run test:perf`, `npm run test:gpu`.
   Se un gate fallisce anche su `a76b11e` senza le tue modifiche, scrivilo nel
   registro e non correggerlo qui.
6. Bench headless e GPU vera non coincidono (SwiftShader nasconde bug e costi
   reali). Il trace dell'utente è la prova di riferimento; quando un numero
   headless contraddice il trace, vince il trace.
7. Commit: identità già configurata nel repo
   (`rob126 <73017206+robertocantore126@users.noreply.github.com>`). Non usare
   altre email. **Niente push.** Un commit per task chiuso.
8. Registro: aggiungi in cima a `docs/handoff-log.md` una sezione
   "DeepSeek 27/10" con, per ogni task, stato (CHIUSO / NON CHIUSO), numeri
   prima/dopo, file toccati, commit.
9. Task che non si chiude dopo due ipotesi misurate: NON CHIUSO con i numeri,
   codice riportato a gate verdi (revert o dietro un flag spento), task dopo.
10. Non cambiare i default dei flag in `src/core/flags.ts` senza un task che lo
    chieda.

---

## T1 · L'anteprima della trasformazione non deve passare dallo store

**Sintomo (trace 16:15).** Ingrandire un oggetto con le maniglie del Move
(angoli liberi, quindi scala non uniforme) è lento. Un solo gesto da 2 s:
559 round-trip al worker dello store, 362 `getImageData` 256² (fino a 94 ms
l'uno, ~0,8 s di main thread), ogni `put` che aspetta 120–480 ms in coda
mentre il worker lo esegue in 0,1 ms. I pixel allocati crescono a ogni evento
(56k → 138k → 354k → 600k px).

**Causa (verificata nel codice).**
- `src/tools/transform.ts:299` `preview()`: per scala non uniforme, rotazione
  o flip, a **ogni pointermove** disegna un canvas nuovo a piena risoluzione e
  fa `l.canvas = render(o.canvas)` (`:333`).
- `src/core/tiles/layer.ts:38`: il setter di `canvas` crea
  `TiledSurface.fromCanvas(canvas)` → commit di tutte le tile.
- `src/core/tiles/surface.ts:258`: con `wasmStore` il commit chiama
  `ensureWasmTile` per ogni tile (fino a 32) → `bytesOfTile`
  (`src/core/tiles/residency.ts:196`) = `getImageData` + `put` al worker.
- Il worker dello store è lo stesso che esegue `engine render` (pid 2 nel
  trace), quindi i put aspettano i render.

Il percorso uniforme (`transform.ts:317`) invece riusa la superficie originale
e cambia solo `x/y/scale`: è il modello da seguire.

**Cosa fare.**
1. Durante il gesto la trasformazione resta un'anteprima: tieni
   `l.surface = o.surface` e passa al compositor la matrice (o almeno il
   quadrilatero) da applicare in disegno, come già fa con `scale`. Se il
   motore GPU non sa disegnare una matrice generica, alternativa accettabile:
   un canvas d'anteprima alla risoluzione della vista (non del documento),
   tenuto fuori dallo store (`fromCanvas` senza put anticipati), ricreato
   solo quando cambia la trasformazione.
2. Solo all'Apply (`commit()`, `transform.ts:342`) si rasterizza a piena
   risoluzione e si passa dallo store, una volta.
3. Undo/redo del gesto pendente (`undoStep`/`redoStep`) e il comportamento di
   Apply/Cancel/Enter/cambio tool non devono cambiare.

**Gate.** `transform-regression`, `transform-app-regression`, più un gate
nuovo `transform-preview-store-regression` che, sul fixture o su un documento
con un layer 2000², fa 30 pointermove di scala non uniforme e asserisce:
zero `put` al worker e zero `getImageData` durante il drag; pixel dopo Apply
identici a quelli di oggi (confronto byte a byte con il percorso attuale).

**Chiuso quando** nel trace di uno scaling sul fixture: nessun `put`/
`getImageData` fra pointerdown e pointerup, `frame gap` p95 durante il drag
≤ 50 ms (oggi fino a 394 ms), e il commit finale non supera il costo di un
commit normale.

**Non fare.** Non alzare/abbassare `EAGER_STORE_TILES` come soluzione: sposta
il problema su ogni altro commit. Non rendere la scala uniforme di default
(gli angoli liberi sono una scelta dell'utente).

---

## T2 · Il re-measure di un gruppo con overlay costa 845 ms

**Sintomo.** Il render più lento del trace: 1015 ms (a 30,98 s), frame finale
dopo uno spostamento. `args`: `measureWhy: "g2181:edge:2208:…"`,
`measureDerivedWhy: "nodata"`, `measureMs: 845`, `measureRenders:
"2181:31:841ms:1n:5302kpx"`, `submitWaitMs: 860`. Il layer 2208 è uscito dal
box del gruppo 2181 (che ha un gradient/pattern overlay); il box non si è
potuto ricavare dai membri, quindi il gruppo (31 layer, 3271×1621) è stato
renderizzato intero a scala 1 per misurarlo.

**Dove.** `src/gpu/compositor.ts:776` `exactGroupBoxes`: `derivedBox` (`:799`)
fallisce con `nodata`, il ramo `grow` (`:813`) non si applica perché un membro
ha toccato il bordo, si finisce nel render annidato (`:845-853`).

**Cosa fare.** Capire perché `derivedBox` dà `nodata` per questi membri (in
`a76b11e` le tile portano il proprio alpha box: `168d8de`, `7cda528`). Il caso
"un membro uscito dal bordo" deve calcolare il box nuovo come unione del box
vecchio con l'extent del solo membro cambiato, come il ramo `grow`, anche
quando il membro tocca il bordo: il box può solo crescere se il membro si
allontana; se si restringe serve davvero ricalcolare, ma allora basta l'unione
dei box dei membri, non un render.

**Gate.** `gpu-groups-regression`, `gpu-overlay-large-regression`,
`group-fx-cache-regression`; aggiungi un caso: membro di un gruppo con
gradient overlay spostato fuori dal box, box risultante identico a quello del
render a scala 1 di oggi.

**Chiuso quando** lo stesso spostamento sul fixture dà `measureMs` < 20 ms e
`measureRenders` vuoto.

---

## T3 · AI Object Selection su documenti di questa scala

L'utente dice che con 4096 layer / 4096² lo strumento non funziona bene.

**Cosa mostra il trace dell'utente** (`lossy-trace-2026-10-27T16-38-19.json`,
fixture caricato, 4103 layer, layer attivo "Pasted image" 1411×1754 a (365,251),
Sample All Layers OFF, due rettangoli):

|Momento|Cosa|Costo|
|---|---|---|
|10,24 s|rilascio del 1° rettangolo; `getImageData` 922×1024 (l'input del modello)|607 ms sul main thread|
|10,24 → 12,88 s|nessun risultato visibile; l'utente ridisegna il rettangolo (il 1° lavoro viene scartato)|2,6 s persi|
|14,64 s|rilascio del 2° rettangolo; stesso `getImageData` 922×1024|**1709 ms**, long task da 1738 ms|
|14,66 → ~20,8 s|niente nel trace: il worker del segmentatore non è strumentato|~4–6 s non attribuiti|
|20,8 s|applicazione della maschera: 1024², **due 4096²** (167 + 130 ms), 1580×1754 (107 ms), 1414×1754 (41 ms)|long task da 1090 ms|

Dal rilascio alla selezione: **~7 s**, di cui ~2,8 s di main thread bloccato.
Poi `edit.copy` / incolla / Move del layer nuovo: 408 `put` + 408
`getImageData` 256² durante il Move, cioè T6.

Interpretazione (**P**, da verificare): il `getImageData` 922×1024 è il
ridimensionamento in `src/segment/client.ts` (`salient` `:208` o `prepare`
`:358`); costa 0,6–1,7 s non per la dimensione ma perché aspetta la GPU
(materialize della sorgente dalle tile, render del motore, ONNX su WebGPU).
Le due letture 4096² dopo il risultato sono la maschera portata a dimensione
documento (`placed`) e poi riletta per selezione/contorno.

**Correzioni che il trace giustifica già:**
- input del modello senza lettura sul main thread: `createImageBitmap` del
  ritaglio trasferito al worker del segmentatore, che lo legge con un
  `OffscreenCanvas`;
- la maschera non va mai portata a 4096² per essere riletta: va tenuta alla
  dimensione del box (+ margine) e applicata alla selezione come regione;
- span del worker del segmentatore nel trace (modello, encoder/decoder ms,
  cache hit dell'embedding, coda), come già esistono per lo store;
- un secondo rettangolo mentre il primo è in corso non deve buttare il lavoro
  dell'encoder: stessa sorgente → stesso embedding, cambia solo il prompt;
- feedback visibile (stato "encoding…" sul cursore o nella barra) entro
  100 ms dal rilascio, perché l'utente ha ridisegnato credendo che non
  succedesse niente.

**Passo 1 — riprodurre e misurare** sul fixture, con trace attivo, per ognuno:
Object Finder (hover), click, rettangolo, Select › Subject, Quick Selection,
Magic Wand; sia Sample All Layers OFF sia ON. Per ciascuno: tempo dal gesto
alla selezione visibile, `long task`, `getImageData` (numero e pixel), quante
volte riparte l'encoder SAM, errori in console. Scrivi la tabella nel
registro **prima** di cambiare codice.

**Sospetti da verificare (non confermati):**
- `src/tools/objectSelect.ts:603`: con Sample All Layers la chiave della
  sorgente è `ctx.store.revision()`. A 4096 layer, ogni modifica cambia la
  revisione → `compositeAsync()` di tutto il documento **e** un nuovo encoding
  SAM (secondi). Controlla se un cambio che non tocca i pixel (selezione
  attiva, visibilità di un layer fuori dal box…) invalida lo stesso.
- `objectSelect.ts:615-620`: con un solo layer legge `l.canvas`, che su una
  superficie a tile **materializza** il layer intero (`layer.ts:36`), poi
  `maskedPixels(l)`. Sul fixture va misurato il costo.
- `refineMask` (`objectSelect.ts:633`, `src/segment/refine.ts`) e i
  `getImageData` sull'intera sorgente (`:262`, `:302`, `:715`, `:1104`):
  4096² = 64 MB per lettura, ognuna con attesa sulla GPU.
- Il compositing per la sorgente e i render del motore competono per lo stesso
  worker (vedi T4): un hover può restare in coda dietro un render.
- Il percorso a tile (`tiledObjectSource` in `src/tools/objectSource.ts`,
  chiamato da `objectSelect.ts:589`) oggi scatta
  solo sopra 16384 px o con il flag `tileObjectSource`: valuta se usarlo anche
  per molti layer, invece che solo per lati enormi.

**Cosa fare** dopo la misura: correggere le cause che i numeri mostrano.
Indirizzi probabili: chiave della sorgente basata sul contenuto della regione
(identità dei pixel dei layer visibili nel box, non la revisione globale);
sorgente ritagliata al box + margine invece che al documento intero; letture
limitate alla regione della maschera; nessun materialize del layer intero.

**Gate.** `object-selection-regression`, `huge-object-selection-regression`,
`object-source-copy-regression`; nuovo `object-selection-many-layers-regression`
sul fixture (o un documento generato con ≥1024 layer) che misura: un secondo
click senza modifiche non rifà l'encoding; una modifica fuori dal box non
invalida la sorgente; nessun `getImageData` più grande della regione usata.

**Qualità.** La qualità delle maschere non deve peggiorare: confronta con le
maschere di riferimento in `E:\ps-objsel` (donut.png, out/donut_*.png) via
`scripts/object-source-quality.html`. Attenzione: il criterio IoU ≥ 0,98 è
sotto il rumore del modello stesso (un input di controllo ha dato 0,966–0,996);
confronta la distribuzione prima/dopo, non una soglia fissa.

**Chiuso quando** sul fixture: click/box con sorgente in cache < 1 s, hover
dell'Object Finder senza long task > 100 ms, e la tabella prima/dopo nel
registro.

---

## T4 · Lo store e il motore condividono un thread (O5)

**Sintomo.** Nel trace i `put`/`get` dello store aspettano in coda dietro
`engine render` (mediana 16,7 ms, massimo 465 ms; prima del 27/10 la mediana
era 0,15 ms). `wasmPumpWorkers` è già 2, quindi il pool di compressione non
basta: è la coda dei messaggi del worker dello store.

**Cosa fare.** Opzioni, da misurare entrambe: (a) i messaggi brevi
(`put`/`get`/`evict`) non aspettano un render in corso: render a pezzi con
yield fra un pezzo e l'altro, o cancellazione cooperativa di un render
superato (modello `Interrupt` di PhotoCraft, vedi O5 nel documento delle
opportunità); (b) il motore su un worker suo che legge lo store attraverso
la porta di lettura già esistente.

**Chiuso quando** l'attesa dei `put` durante un render è p95 < 5 ms sul
fixture, senza peggiorare `engine render`.

---

## T5 · L'inizio del tratto con la gomma su 4096 layer

**Sintomo.** Primo gesto di gomma del trace (10,5 s, 3,2 s di gesto): `tool
input` fino a 90 ms, `engine snapshot` 64 ms (`layers: 4096`), 21 long task
per 1,9 s. I gesti di gomma successivi stanno a ~1 ms per input: è il costo
del primo tratto dopo uno spostamento o un cambio di layer.

**Cosa fare.** Trace del primo tratto dopo un Move; capire cosa fa lo snapshot
completo (`engineClient.ts`, O1 del documento delle opportunità: `layerMeta`
e `sameLayer` con `JSON.stringify` per ogni layer) e renderlo incrementale
(solo i layer cambiati dalla scena precedente). File: `src/gpu/engineClient.ts`,
`src/gpu/engineRuntime.ts`.

**Chiuso quando** il primo tratto dopo un Move ha `tool input` p95 < 16 ms e
`engine snapshot` < 10 ms.

---

## T6 · La lettura anticipata delle tile in ogni commit (generale)

Anche dopo T1, ogni commit fino a 32 tile fa un `getImageData` per tile sul
main thread per mandarla allo store (`surface.ts:258` →
`residency.ts:196`). Nel trace: 700 letture, 1,66 s totali, fino a 94 ms
l'una sotto carico GPU. Il commento in `surface.ts:247` documenta lo stesso
costo per la lettura dell'alpha box, già tolta.

**Cosa fare.** Mandare al worker l'`ImageBitmap` della tile (già creato come
`tile.hot`, trasferibile) e leggerlo lì con un `OffscreenCanvas`, oppure una
sola lettura del rettangolo sporco invece di una per tile. Misura quale delle
due blocca meno il main thread.

**Chiuso quando** un commit di 32 tile non fa `getImageData` sul main thread e
il `put` ha lo stesso contenuto byte per byte (`wasm-store-regression`).

---

## Fine

Alla fine: suite completa (`npm test`, `test:perf`, `test:gpu`), un trace
dello stesso scenario dell'utente (sul fixture: due scaling con le maniglie,
uno spostamento fuori da un gruppo con overlay, tre tratti di gomma, cinque
usi di Object Selection), e la tabella finale prima/dopo in
`docs/handoff-log.md`.

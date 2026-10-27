# Lossy Layers: piano di performance (2026-10-16)

Istruzioni per l'AI che esegue il lavoro. Obiettivo: sul file di stress da 4096 layer, trascinare un layer, dipingere, fare zoom e pan devono essere fluidi come in Photoshop, e la vista deve restare esatta quando la camera è ferma.

Il piano ha sei fasi, da eseguire in ordine. Ogni fase si chiude con un commit, e la fase dopo inizia solo quando i gate della precedente sono verdi. Per ogni fase sono indicati obiettivo, punti del codice, passi, gate e commit.

---

## Regole (valgono per tutte le fasi)

**Git**
- Una fase = un commit, sul ramo locale `main`. Niente push e niente merge.
- Autore e committer:
  - `rob126 <73017206+robertocantore126@users.noreply.github.com>`.
  - L'indirizzo noreply è voluto: non usare mai un altro indirizzo email.
  - Esempio: `git -c user.name=rob126 -c user.email=73017206+robertocantore126@users.noreply.github.com commit ...`.
- Non toccare i file non tracciati che non sono tuoi: `.freebuff/`, `plugins/photocraft-erasers.js`, `zz-donut.png`, `docs/*.md`, `HANDOFF-2026-10-16.md`.

**Codice**
- Non basare l'analisi su `docs/`. Quei documenti vengono da handoff precedenti e non sono affidabili. Si parte dal codice e dalle misure.
- L'overlay diagnostico in `index.html` resta.
- Lo stile del codice segue quello dei file vicini: denso, commenti che spiegano il *perché*, nomi brevi.
- Line endings: i file del repo sono CRLF. Se modifichi un file con uno script Python, aprilo con `encoding="utf-8", newline=""`. Niente heredoc bash per scrivere codice, perché rovinano i backslash.

**Browser e test**
- Non chiudere mai il `chrome.exe` personale dell'utente. Termina solo istanze headless o con profilo temporaneo avviate da te.
- Ogni script di test che usa Chrome via CDP deve chiamare `Page.setDownloadBehavior {behavior:'deny'}`, altrimenti riempie `Downloads` di trace di test.

**Verifica**
- Ogni modifica che cambia l'aspetto deve avere un test che **fallisce senza la modifica**. Verificalo davvero: disattiva la modifica e guarda il test fallire.
- I tempi vanno misurati contando anche il numero di job del worker, non solo la durata media.

### Comandi

```
npm run dev          # Vite su 127.0.0.1:5173 (in .claude/launch.json c'è "lossy-5173")
npm test             # typecheck + 19 pagine di regressione via CDP, deve dire ALL PASS ovunque
npm run build        # deve passare
npm run test:perf    # suite di performance esistente
npm run test:gpu     # solo per la fase 5
node scripts/read-trace.mjs <trace.json>   # riassunto di una trace registrata dall'utente
```

File di stress: `stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy` (4096×4096 px, 4096 layer con stili, clip, maschere, gruppi e regolazioni).

---

## Architettura attuale (quello che serve sapere)

Il main thread, in `src/ui/app.ts`, chiama `Compositor.compositeView` (`src/core/compositor.ts`). Con 1024 layer o più, la vista passa a `ViewWorkerClient` (`src/core/viewWorker.ts`), che lavora con `src/core/view.worker.ts`.

**Il worker e i job**
- C'è **un solo** worker per la vista, più un worker separato per le regioni di compressione (`band`).
- Il worker compone su `OffscreenCanvas` leggibili da CPU, quindi tutto il lavoro gira in Canvas2D sulla CPU.
- Il protocollo è incrementale: ogni job porta `order` (tutti gli id) e solo le `layers` cambiate, confrontate con `sameLayer` contro `sentLayers`. Il worker tiene una `scene` persistente (id → Layer).
- Un job inviato **non si può interrompere**. Per questo c'è `CAMERA_SETTLE_MS = 250`: i job causati solo dal movimento della camera partono quando la camera è ferma da 250 ms.

**Zoom**
- Da lontano si rende il documento intero su una scala `ladder()` a passi di √2, con un limite di 4,5 MP.
- Si tengono fino a 3 livelli in `levels` (`reuseLevel`, `keep`). Da vicino si rende un ritaglio a `view.scale`.

**Anteprima di trascinamento (lift)**
- Durante drag e pennellate il layer attivo è "sollevato": il worker rende lo sfondo con quel layer nascosto, e il main thread lo disegna sopra (`liftLayers`, `drawLifted`).
- Al rilascio arriva il frame esatto.

**Effetti**
- Stili e effetti dei layer sono in `src/effects/render.ts` (`renderStyle`, `assembleBody`) e in `src/effects/style.ts` (`scaleStyle`, `styleScaleOf`).
- Da lontano gli effetti sono finali con oversampling (`FX_OVERSAMPLE = 4`, `FX_OVERSAMPLE_PATTERN = 16` in `compositor.ts`).
- I gruppi con stile passano da `drawGroupItem` → `drawStyled` → `styled()`.
- I fill che dipendono dal riquadro del contenuto usano `groupContentBox`.

**Strumenti già pronti**
- `src/ui/diagnostics.ts` più il pulsante 📍 Mark: una trace porta stato, screenshot e un confronto vista/esatto (`check`).
- `scripts/read-trace.mjs` legge le trace.
- `scripts/composite-diff.html` con `scripts/run-composite-diff.mjs` confronta pixel per pixel due build.

**Già esistenti ma non usati sul file di stress**
- Compositor **WebGPU** in `src/gpu/compositor.ts` (flag `gpuCompose`), con atlas a pagine 256×256 e blend mode in `src/gpu/blend.wgsl`. Il suo `supports()` rifiuta i documenti con stili attivi, gruppi mascherati e la maggior parte delle regolazioni, quindi sul file di stress non parte mai.
- Cache mip per-canvas in `src/core/mips.ts`.
- Pool di worker generico in `src/core/workerPool.ts`.

### Misure di partenza (headless Chrome, file di stress)

| Cosa | Oggi |
|---|---|
| Drag di un layer: job del worker durante il gesto | 1 |
| Drag: dal rilascio al frame esatto | 100–200 ms |
| Zoom con rotella (9 tick): dall'ultimo tick alla vista nitida | 0,8 s, 1 job |
| Primo render di un nuovo livello di zoom, ritaglio | ~0,7 s |
| Primo render di un nuovo livello di zoom, documento intero | 3,2–4,4 s |
| CPU del worker in un job a freddo: `drawStyled` dei gruppi | ~2,6 s |
| CPU del worker in un job a freddo: `drawAdjustment` | ~0,5 s |
| CPU del worker in un job a freddo: `groupContentBox` | ~0,4 s (una volta) |
| Errore medio vista "Fit" contro esatto (`check`) | 1,26 per canale |
| Pan da vicino | le zone nuove compaiono dopo che la camera si ferma |

Gli script di misura usati per questi numeri sono in `C:\Users\39389\AppData\Local\Temp\claude\an\`:
- `drag-bench.mjs`
- `zoom-bench.mjs`
- `wprof.mjs`: profilo CPU del worker via CDP, con `Target.setAutoAttach` flatten più `Profiler` sulla sessione del worker
- `fit-probe.mjs`
- `fx-probe.mjs`
- `diag-test.mjs`

Lì sono temporanei. La fase 0 li porta nel repo.

---

## Fase 0: mettere al sicuro il lavoro e misurare

**Obiettivo.** Avere un punto di partenza committato e benchmark ripetibili nel repo.

1. **Già fatto**: il lavoro precedente è committato su `main` in 6 commit, da `3688a79` a `596b5f7`. Ogni commit passa il typecheck e la build passa. `npm test` non è stato rieseguito dopo i commit: eseguilo come prima cosa, con il dev server acceso su 127.0.0.1:5173. Se fallisce, sistemalo prima della fase 1.
2. Copia in `scripts/bench/` gli script `drag-bench.mjs`, `zoom-bench.mjs`, `wprof.mjs` e `fit-probe.mjs` dalla cartella temporanea.
   - Rendili parametrici: URL base da `LOSSY_TEST_BASE_URL`, file di stress da argomento.
   - Devono negare i download e chiudere solo il Chrome che hanno avviato.
   - Ognuno stampa una riga JSON con i numeri della tabella sopra.
3. Aggiungi `"bench": "node scripts/bench/run-all.mjs"` a `package.json`. `run-all` lancia tutti i bench e scrive `stress-output/bench-<data>.json`.
4. Esegui `npm run bench` due volte e annota la varianza. Un miglioramento conta solo se supera la varianza.

**Gate.** `npm test` ALL PASS, `npm run build` OK, `npm run bench` riproduce la tabella entro ±20%.

**Commit.** `bench: reproducible stress benchmarks for drag, zoom, fit and worker profile`

---

## Fase 1: cache degli effetti dei gruppi a risoluzione del documento

**Obiettivo.** Un job a freddo non deve più ricalcolare gli effetti dei gruppi, il costo più grosso misurato. Il risultato di un gruppo con stile si calcola una volta per contenuto e si riusa a ogni zoom, pan e ritaglio.

**Dove.** `src/core/compositor.ts`: `drawGroupItem` (~riga 1603), `drawStyled` (~1792), `styled()` (~1842), `groupContentBox` (~398), le mappe `fx`, `fxCost`, `fxUsed`, `groupBounds`, `groupFxInputs` e `purgeFx()` (~307).

**Passi**
1. Misura prima con `wprof.mjs` un job a freddo a zoom 1 e a zoom 0,35. Registra i millisecondi self e total di `drawStyled`, `styled`, `renderStyle` e `drawAdjustment`.
2. Definisci la chiave di contenuto di un gruppo. È l'hash di:
   - le chiavi di contenuto dei figli (id pixel, `contentRef(...).id` della maschera, posizione, opacità, blend, visibilità, stile per identità, regolazione per valore);
   - lo stile del gruppo.

   La chiave **non** deve contenere né il ritaglio né la scala della vista. Oggi la chiave degli effetti include l'area: è per questo che ogni ritaglio nuovo li ricalcola.
3. Per i gruppi con stile, rendi il *risultato con effetti* (corpo più effetti) nelle bounds piene del gruppo estese dalla portata dello stile.
   - Risoluzione: quella del documento, limitata da un budget di memoria. Usa `tileBudget()` da `src/core/budget.ts`, al massimo 1/4 del budget per questa cache.
   - Se il gruppo supera il budget, rendilo a scala 1/2 o 1/4 e annota la scala.
4. In `drawGroupItem` disegna dalla cache con `drawImage` dalla zona sorgente giusta, scalata alla vista e con `imageSmoothingQuality='high'`.
   - Con la vista a scala ≥ 1 si disegna ingrandito, che è quello che fa già il percorso esatto.
   - Con la vista a scala < 1 serve un mip: riusa la logica di `mipFor` in `src/core/mips.ts` o fai downscale a dimezzamenti. Non disegnare in un colpo solo da 1:1 a 1:8, perché perde qualità.
5. Invalidazione: la cache di un gruppo si invalida solo quando cambia la sua chiave. Il drag di un layer dentro un gruppo invalida quel gruppo e i suoi antenati, non gli altri.
6. Lo stesso per i layer singoli con stile, se il profilo del passo 1 mostra un costo rilevante.
7. Regolazioni: se `drawAdjustment` resta sopra i 200 ms per job a freddo, metti in cache il backdrop regolato per area e contenuto sottostante. Solo se il profilo lo giustifica.
8. L'oversampling (`FX_OVERSAMPLE`): con questa cache gli effetti si calcolano una volta a piena risoluzione e poi si riducono. L'oversampling diventa quindi superfluo per gli stili in cache. **Non toglierlo senza chiedere all'utente**: è una sua decisione ancora aperta. Mostragli i numeri della vista Fit (`check`, errore medio) con e senza.

**Gate**
- Nuovo test in `scripts/view-worker-regression.html`: lo stesso gruppo con stile reso in due ritagli diversi e a due zoom fa calcolare l'effetto **una sola volta**. Conta le chiamate a `renderStyle` con un contatore di diagnostica, per esempio in `compositor.diagnostics()`. Deve fallire senza la cache.
- Un secondo test: dopo aver mosso un figlio, il risultato è uguale al percorso senza cache. Errore massimo per canale ≤ 2 contro un `Compositor` nuovo, come nel test "cropped styled group keeps gradient and shadows".
- Bench: il primo render di un nuovo livello deve scendere in modo misurabile (obiettivo ≤ 0,3 s per il ritaglio), e la CPU di `drawStyled` in un job a freddo deve calare di almeno il 70%.
- Memoria: `heapMb` e la memoria del worker non devono superare il budget. Controllalo aprendo il file di stress e facendo zoom su 5 livelli.
- `npm test` e `npm run build` verdi.

**Commit.** `perf: cache styled group results by content, independent of crop and zoom`

---

## Fase 2: niente lavoro pesante sincrono sul main thread

**Obiettivo.** Nessuno strumento deve bloccare l'interfaccia sul file di stress.

**Dove**
- Il contagocce in `src/tools/fill.ts` (`EyedropperTool.sample`, ~riga 74). Chiama `ctx.sampleRegion`, cioè `app.ts` → `sampleRegion` → `compositor.compositeBand`, **sincrono sul main thread** a ogni pointermove.
- Gli altri chiamanti di `ctx.composite()` (composito intero sincrono):
  - `src/tools/fill.ts:80` (fallback);
  - `src/tools/magneticLasso.ts:41`;
  - `src/tools/objectSelect.ts:233`;
  - `src/tools/wand.ts:18` e `src/tools/wand.ts:257`.

**Passi**
1. Misura: registra una trace con il contagocce trascinato sul file di stress e conta i task lunghi sopra i 50 ms.
2. Contagocce, con due livelli:
   - *Durante il trascinamento*: leggi il colore dall'ultimo frame mostrato (il canvas della vista, `#clean-canvas`, o il bitmap `last` del `ViewWorkerClient`) mappando il punto del documento sul pixel della vista. È immediato, anche se approssimato quando si è zoomati fuori.
   - *Al pointerup*, o quando il puntatore resta fermo per 150 ms: colore esatto con `compositor.compositeBandAsync` su un'area di (2r+1)² pixel, fuori dal main thread. Se nel frattempo è partito un altro campione, scarta il risultato vecchio.
   - Aggiungi a `ToolContext` (`src/tools/types.ts`) un `sampleRegionAsync?(area): Promise<HTMLCanvasElement>` e un `sampleView?(x, y): [r, g, b] | null`.
3. `ctx.composite()` per bacchetta, lazo magnetico e selezione oggetto: devono ottenere il composito in modo asincrono, con il worker di regione o con `readBand`, mostrando lo stato "in calcolo" nella barra di stato.
   - Cache del risultato per `store.revision()`, come fa già `objectSelect`.
   - Se un'API è sincrona per contratto, convertila ad async con un percorso chiaro di annullamento.
4. Controlla con una trace che nessun task del main thread superi i 50 ms mentre usi questi strumenti sul file di stress, a parte il primo calcolo del composito, che deve essere fuori thread.

**Gate**
- Test: in una pagina di regressione con un documento grande (≥1024 layer generati), trascinare il contagocce per 30 eventi non produce task lunghi. Misura con `PerformanceObserver('longtask')`. Il colore finale è uguale a quello esatto (errore 0 su un colore pieno).
- Il test deve fallire con il vecchio percorso sincrono.
- `npm test` e `npm run build` verdi.

**Commit.** `perf: sample colours and composites off the main thread`

---

## Fase 3: piramide di livelli a tile in coordinate documento

È il cambio strutturale principale, il modello della "cache levels" di Photoshop.

**Obiettivo**
- Zoom e pan mostrano subito contenuto nitido già calcolato.
- Una modifica ricalcola solo i tile che tocca.
- Nessun job ricompone tutto il documento per un cambio di camera.

**Modello**
- Livelli `L0` = scala 1, `L1` = 1/2, `L2` = 1/4… fino a quando il documento sta in un tile o due. Per zoom sopra 1 si usa `L0` ingrandito.
  - Prova i passi di 2 prima di tutto. Se la vista "Fit" peggiora nel `check` di diagnostica, usa un passo √2 come fa oggi `ladder()`.
- Tile di 256×256 pixel *del livello*, con chiave `(livello, tx, ty)`. In coordinate documento un tile di `Lk` copre 256·2^k pixel.
- Ogni tile ha una *versione*, cioè la revisione del documento con cui è stato reso, e uno stato: pronto, sporco o in coda.
- Memoria:
  - Budget LRU sui tile, con `tileBudget()`.
  - Non si scaricano mai i tile dei livelli visibili, per la regola "tieni quello che il consumatore legge dopo".
  - I tile del livello più basso (documento intero piccolo) restano sempre.

**Invalidazione (la parte delicata)**

A ogni cambio del documento calcola il rettangolo sporco in coordinate documento:
1. Le bounds vecchie e nuove del layer cambiato, comprese scala, maschera e `frame`.
2. Estese della portata del suo stile.
3. Unite alle bounds degli antenati che hanno stile, estese della loro portata.
   - Se un antenato ha un fill che dipende dal riquadro (`styleUsesBox`), vanno aggiunte le bounds intere del gruppo.
4. I follower in clip seguono la base: se cambia la base, si sporcano le bounds dei follower.
5. Un layer regolazione o con un blend diverso da source-over sporca solo le sue bounds.
6. Il cambio di `matte` o di dimensione del documento sporca tutto.

Segna come sporchi, in **tutti** i livelli, i tile che toccano il rettangolo. Usa i messaggi incrementali che esistono già (`sameLayer`) per sapere quali layer sono cambiati.

Prima di andare avanti scrivi un test differenziale: dopo N modifiche casuali (move, opacità, visibilità, stile, pennellata, maschera), la piramide è uguale a un render da zero.

**Render dei tile, nel worker**
- Il worker riceve job piccoli: `{livello, lista di tile}`, al massimo 4–8 tile per job, così ogni job dura ≤ 100 ms.
- Compone ogni tile con l'area estesa dalla portata degli stili dei gruppi che lo toccano. Con la cache della fase 1 è economico. Il meccanismo `viewSource` / buffer regionale c'è già in `compositeView`.
- Il worker risponde con un `ImageBitmap` per tile.

**Coda e priorità, sul main thread**
- La coda è sul main thread, quindi "annullare" un job significa non inviarlo. Il lavoro sprecato è al massimo quello di un job breve.
- Priorità:
  1. tile visibili del livello giusto, dal centro della vista verso i bordi;
  2. tile visibili del livello sotto, che servono da riserva subito;
  3. un anello di tile intorno alla vista, per il pan;
  4. i livelli vicini, per lo zoom.
- Durante una pennellata o un drag (lift attivo) la piramide si aggiorna solo dopo il commit. Il lift resta com'è.

**Disegno della vista**
- Per ogni zona della vista si disegna il tile pronto del livello giusto. Se manca, si usa il livello più vicino pronto, prima più nitido e poi meno nitido, scalato.
- Non deve mai comparire il thumbnail del progetto se esiste un livello qualsiasi.
- La vista è "esatta" quando tutti i tile visibili del livello giusto sono pronti e alla versione corrente. Questo sostituisce `current` e `viewSettled`, che la schermata di caricamento in `src/ui/openProgress.ts` usa ancora tramite `app.ts`.

**Cosa sostituisce e cosa togli**
- I `levels` interi e il ritaglio della vista in `ViewWorkerClient.draw` vengono sostituiti dalla piramide.
- `CAMERA_SETTLE_MS` va tolto: con job brevi e coda annullabile non serve più. Il test "a zoom gesture renders once, where it stops" va riscritto come "uno zoom non mette in coda tile di livelli già superati dopo la fine del gesto".
- Il worker di regione per la compressione (`band`) resta separato.
- Tieni l'implementazione attuale dietro un flag (`tilePyramid`, default true a fine fase) per confrontare i due percorsi.

**Gate**
- Test differenziale della piramide contro un render da zero: errore massimo ≤ 2 per canale dopo 50 modifiche casuali, su un documento con gruppi stilizzati, clip, maschere e regolazioni.
- Test: un move di un layer piccolo ricalcola solo i tile nelle sue bounds estese. Conta i tile resi. Deve fallire se l'invalidazione sporca tutto.
- Bench:
  - zoom con rotella su un livello già visitato: nitido in ≤ 100 ms;
  - livello nuovo: primo tile nitido al centro in ≤ 150 ms, tutta la vista in ≤ 0,5 s;
  - pan da vicino: zone nuove nitide **durante** il pan, ≤ 150 ms dietro il bordo;
  - drag: dal rilascio al frame esatto ≤ 150 ms, senza peggiorare.
- Il `check` della diagnostica in vista Fit non deve peggiorare (oggi 1,26).
- Memoria entro budget dopo zoom e pan su tutto il documento.
- `npm test`, `npm run build` e `npm run test:perf` verdi.

**Commit.** `perf: tiled level pyramid for the worker view with dirty-rect invalidation`

---

## Fase 4: più worker in parallelo

**Obiettivo.** Usare più core per rendere i tile. Oggi lavora un worker solo.

**Il problema.** Ogni worker tiene una copia della scena, con i pixel di tutti i layer. Moltiplicarla per N costa memoria.

**Passi**
1. Misura la memoria di un worker con il file di stress caricato, tramite `performance.measureUserAgentSpecificMemory` o il task manager di Chrome via CDP.
2. Scegli N = min(hardwareConcurrency − 2, budget / memoria per worker, 4). Se un worker costa troppo, N = 2.
3. Ogni worker riceve gli stessi messaggi incrementali della scena. Le superfici dei pixel vanno inviate a tutti: `ImageBitmap` non si condivide tra worker, quindi bisogna duplicarlo con `createImageBitmap(bitmap)` per ognuno.
   - Valuta `SharedArrayBuffer` per i pixel solo se la memoria lo impone. Richiede COOP/COEP, quindi controlla che Vite e la build singlefile lo supportino prima di sceglierlo.
4. La coda della fase 3 assegna i job al primo worker libero. I tile vicini vanno allo stesso worker, così le cache degli effetti si riusano.
5. Un worker che fallisce viene escluso, e i suoi tile tornano in coda. Non deve far cadere tutta la vista.

**Gate**
- Bench: il tempo per avere la vista intera nitida su un livello nuovo scende di almeno 1,6× con 2 worker, rispetto alla fase 3.
- Memoria totale entro budget.
- Test: con un worker forzato a fallire, la vista si completa comunque con gli altri.
- `npm test` e `npm run build` verdi.

**Commit.** `perf: render view tiles on a pool of workers`

---

## Fase 5: composizione sulla GPU

**Prima di iniziare.**
- Rifai il bench dopo la fase 4. Se zoom, pan e drag sono già nei target e solo le pennellate o gli stili pesanti restano lenti, la GPU va fatta per quei casi. Se tutto è già fluido, **chiedi all'utente** se proseguire, perché è la fase più rischiosa.
- Se possibile, l'utente misura prima Photoshop sullo stesso file, per avere un obiettivo in numeri. Esiste un kit di misura in `E:\ps-stress\psb-probe` (chiedi all'utente).

**Obiettivo.** Comporre i tile della piramide sulla GPU con WebGPU, compresi stili, gruppi isolati e tutte le regolazioni. Il percorso CPU resta come fallback, e i due percorsi devono dare lo stesso risultato.

**Parti dal codice esistente.** Non riscrivere da zero:
- `src/gpu/compositor.ts`: atlas a pagine 256×256 (`src/gpu/pages.ts`), tabella hash pagina→slot, blend mode in `src/gpu/blend.wgsl`, alcune regolazioni nello shader.
- I test `gpu-regression`, `gpu-view-regression` e `gpu-pages-regression`.
- `supports()` (riga ~91) rifiuta stili attivi, gruppi mascherati e le regolazioni non in lista. Va esteso un pezzo alla volta.

**Passi, ognuno con il suo test differenziale GPU contro CPU**
1. **Gruppi isolati e gruppi mascherati**: render in una texture intermedia, poi blend con opacità e maschera. Pass Through resta inline.
2. **Regolazioni mancanti**: porta nello shader le restanti di `src/filters/builtin.ts` usate dalle regolazioni. Per quelle non portabili, fai fallback per tile alla CPU.
3. **Stili dei layer**:
   - ombra esterna, alone esterno e alone interno: blur gaussiano separabile in compute shader, sul canale alpha, con `size`, `spread` e `choke` come in `src/effects/render.ts`;
   - traccia (stroke): distance transform con jump flooding (JFA) sulla GPU. Attenzione all'antialiasing: la distanza dal pixel più vicino sbaglia di ~0,7 px sulle curve, quindi raffina con una ricerca 5×5;
   - fill di colore, gradiente e pattern: shader diretti. Per i gradienti che dipendono dal riquadro usa il riquadro di `groupContentBox`.

   Ogni effetto deve corrispondere al percorso CPU entro una tolleranza fissata prima di scriverlo, per esempio errore massimo ≤ 3 per canale e media ≤ 0,5. I casi limite su soglie di alpha amplificano piccoli errori: conta i pixel che cambiano di stato, non solo l'errore medio.
4. **Integrazione**:
   - la piramide della fase 3 chiede i tile alla GPU quando `supports()` è vero per i layer che toccano il tile, altrimenti alla CPU;
   - `readPixels` solo dove serve (compressione, contagocce esatto). La vista disegna le texture direttamente su un canvas WebGPU, senza tornare in CPU;
   - attenzione alla memoria di staging di WebGPU: gli upload non attesi lasciano GB nel pool del driver. Attendi `queue.onSubmittedWorkDone()` a lotti e libera le pagine alla chiusura del documento.
5. **Fallback**:
   - se WebGPU manca o fallisce (`lastError`), tutto torna su CPU senza perdere la vista;
   - il flag `gpuCompose` resta, e il default diventa true solo a fine fase con i gate verdi.

**Gate**
- `scripts/run-composite-diff.mjs`, con baseline CPU e test GPU, sul file di stress e sulle pagine di regressione esistenti: nessuna differenza oltre la tolleranza.
- `npm run test:gpu` verde, più i test nuovi per ogni effetto portato.
- Bench: pennellata e drag su un'area con molti stili ≥ 3× più veloci rispetto alla fase 4, e primo render di un livello nuovo ≥ 3× più veloce.
- Memoria GPU stabile dopo apertura e chiusura del documento ripetuta 5 volte.
- `npm test` e `npm run build` verdi.

**Commit.** Uno per passo, perché è troppo per un commit solo:
- `perf(gpu): isolated and masked groups`
- `perf(gpu): remaining adjustments`
- `perf(gpu): layer styles`
- `perf(gpu): compose pyramid tiles on the GPU`

---

## Come riferire all'utente

L'utente scrive in italiano. Rispondigli in italiano, in modo diretto.

Alla fine di ogni fase digli:
- cosa è cambiato, con i numeri prima e dopo del bench;
- cosa non hai verificato (per esempio "misurato in headless, non sul tuo Chrome");
- l'hash del commit.

Le sue trace (Record trace, poi 📍 Mark, poi Stop & save) sono in `Downloads`: leggile con `node scripts/read-trace.mjs`. Le trace prodotte dai tuoi test non devono mai finire lì.

Se una trace allegata dall'utente sembra prodotta da un test headless (user agent `HeadlessChrome`, documento `Untitled-2`), non analizzarla come se fosse sua: chiediglielo.

**Decisioni che spettano all'utente**
- Se togliere l'oversampling degli effetti (fase 1).
- Se fare la fase 5.

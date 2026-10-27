# Lossy Layers: piano del motore GPU (2026-10-16)

Istruzioni per l'AI che esegue il lavoro. Obiettivo finale: sul file di stress da 4096 layer, trascinare un layer, dipingere, fare zoom e pan devono essere fluidi, con la vista esatta quando la camera è ferma. La strada scelta è un **motore GPU come motore principale della vista, in un worker, con i risultati intermedi in memoria GPU**. La CPU resta per l'esportazione, come fallback senza WebGPU e come riferimento nei test.

Le fasi sono sei (l'ultima facoltativa), da eseguire in ordine. Ogni fase si chiude con un commit, e la fase dopo inizia solo quando i gate della precedente sono verdi. **La fase 2 decide se la strada GPU vale la pena:** se i suoi gate non passano, ti fermi e lo riferisci all'utente con i numeri, senza andare avanti.

---

## Regole (valgono per tutte le fasi)

**Git**
- Ramo di lavoro: `perf/performance-plan-2026-10-16` (oggi in testa c'è `cc63512`). Niente push e niente merge su `main`.
- Una fase = almeno un commit. Autore e committer: `rob126 <73017206+robertocantore126@users.noreply.github.com>`. L'indirizzo noreply è voluto: non usare mai un altro indirizzo email.
  - Esempio: `git -c user.name=rob126 -c user.email=73017206+robertocantore126@users.noreply.github.com commit ...`
- Non toccare i file non tracciati che non sono tuoi: `.freebuff/`, `plugins/photocraft-erasers.js`, `zz-donut.png`, `docs/*.md`, `HANDOFF-2026-10-16.md`, `PIANO-PERFORMANCE-2026-10-16.md`, questo file.

**Codice**
- Non basare l'analisi su `docs/`: vengono da handoff precedenti e non sono affidabili. Si parte dal codice e dalle misure.
- L'overlay diagnostico in `index.html` resta.
- Lo stile del codice segue quello dei file vicini: denso, commenti che spiegano il *perché*, nomi brevi.
- Line endings: i file del repo sono CRLF in checkout. Se modifichi con uno script Python, apri con `encoding="utf-8", newline=""` e conserva i fine riga esistenti. Niente heredoc bash per scrivere codice: rovinano i backslash.
- Ogni flag nuovo va in `src/core/flags.ts` con una descrizione.

**Browser e test**
- Non chiudere mai il `chrome.exe` personale dell'utente. Termina solo istanze headless o con profilo temporaneo avviate da te.
- Ogni script che usa Chrome via CDP chiama `Page.setDownloadBehavior {behavior:'deny'}`.
- La GPU vera funziona anche in headless: avvia Chrome con `--headless=new --enable-unsafe-webgpu` e **senza** `--disable-gpu` (il runner lo fa già per le pagine `gpu-*`). L'adattatore è una NVIDIA Ampere (RTX 3060). SwiftShader nasconde bug reali della GPU: usa sempre la GPU vera.
- Il pannello del browser nascosto rallenta `requestAnimationFrame`: non misurare tempi da lì.

**Verifica**
- Ogni modifica che cambia l'aspetto ha un test che **fallisce senza la modifica**. Verificalo davvero: togli la modifica e guarda il test fallire.
- I tempi si misurano **contando** il lavoro (job, passate GPU, calcoli di effetti, byte caricati), non solo la durata media.
- Misura **sull'app reale**, non solo su un componente. Oggi la piramide passava il bench del componente ma nell'app rendeva i drag 10–100 volte più lenti, perché l'app chiama la vista con frame `fast`, col lift e dal navigatore, cose che il bench del componente non faceva.

### Comandi

```
npm run dev          # Vite su 127.0.0.1:5173 (in .claude/launch.json c'è "lossy-5173")
npm test             # typecheck + 23 pagine CDP, deve dire ALL PASS ovunque
npm run test:gpu     # 10 pagine GPU su GPU vera, ALL PASS
npm run test:perf    # performance-regression e built-wasm-regression falliscono già su 6365ba8: non sono regressioni tue, non contarle
npm run build        # deve passare
node scripts/bench/drag.mjs [--label=x] [--perf=flag,-flag] [--profile]   # app reale: drag e pennellate
node scripts/bench/view.mjs [--gpu] [--legacy] [--profile]                  # client della vista: zoom e pan
node scripts/read-trace.mjs <trace.json>                                     # trace registrate dall'utente
```

File di stress: `stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy`: 4096×4096 px, 4096 layer, 288 gruppi (56 con stile e overlay pattern o gradiente), 1728 layer foglia con 6–8 effetti, tutti scalati (`layer.scale≠1`), e 256 regolazioni.

`drag.mjs` riporta, per ogni gesto:
- `pressToLiftMs`: quando il layer sollevato compare;
- `releaseToExactMs`: lo stato "View ready";
- `releaseToIdleMs`: anche il prefetch finito;
- i frame, i tile resi e `styleRenders`, cioè i calcoli di effetti fatti dai worker.

---

## Stato attuale (quello che serve sapere)

**Modello e pixel.** Layer in lista piatta con `parent`, tipi `paint`/`image`/`group`/`adjustment`. Pixel in `TiledSurface` (`src/core/tiles/surface.ts`, tile 256², residenza calda e tiepida, OPFS). Undo copy-on-write: `Store.detach` va chiamato prima di scrivere pixel.

**Compositor CPU** (`src/core/compositor.ts`): Canvas2D, regioni sporche, cache di unità, cache degli effetti per layer (ora fino a 4 scale per layer), cache dei risultati dei gruppi per passo di risoluzione (potenza di 2), renderer dei gruppi persistente con `keepAbsentFx`. Gli effetti CPU sono in `src/effects/render.ts` (`renderStyle`) e `src/effects/maps.ts`.

**Percorsi della vista** (`src/core/viewWorker.ts`, `src/core/tilePyramid.ts`, `src/core/viewTilePool.ts`, `src/core/view.worker.ts`):
- sotto i 1024 layer, compositor sincrono sul main thread;
- dai 1024 layer in su, worker: piramide di tile (flag `tilePyramid`, oggi default true) oppure frame intero col lift (il vecchio percorso);
- "foreground split": i layer in cima si compongono a parte sul main thread;
- worker di regione per la compressione JPEG.

**Motore GPU** (`src/gpu/`):
- `compositor.ts`: una passata per layer per cella, atlante di pagine 256² in streaming (`pages.ts`), arena per uniform e tabelle (`arena.ts`), `tileUnsupported()` e `lastStats`;
- `styleEffects.ts`: tutti gli effetti come `renderStyle` (piani below/inner/above). Le foglie con stile vengono calcolate nel frame del layer e poi piazzate; i gruppi sulla griglia della cella;
- `groupBoxes()`: riquadro del contenuto dei gruppi per gli overlay;
- `alphaEffects.ts` (blur gaussiano separabile) e `distance.ts` (JFA con rifinitura 5×5).

**Due approssimazioni CPU che la GPU replica di proposito.** Non correggerle senza chiedere all'utente:
1. `blurredCopy` lascia `ctx.filter` impostato sul canvas, quindi il knockout dell'ombra e il taglio dell'ombra interna e dell'alone interno "edge" usano la forma **sfocata**;
2. con risoluzione ridotta il frame della CPU stira il contenuto di `lw/gw` (circa l'1%).

**Misure di partenza** (Chrome headless, file di stress):

| Cosa | Oggi |
|---|---|
| Drag rilascio→esatto, vecchio percorso (`--perf=-tilePyramid`; `tilePyramid` resta default true) | 502 / 150 / 532 / 105 ms (drag, drag, gomma, pennello) |
| Drag rilascio→esatto, piramide | ~3200 / 613 / 2396 / 143 ms |
| Lift visibile dopo la pressione, vecchio percorso / piramide | 170–530 ms / 420–3300 ms |
| Nuovo livello 0,35: piramide CPU / vecchio percorso | 2,9 s / 7,1 s |
| Tile GPU a caldo, livello 0 (2843 layer nel tile) | ~1,0 s, 9859 disegni, tutto lavoro API sul main thread |
| Bench della vista con `gpuCompose` | nuovo livello 10,4 s, pan 8,3 s (più lento della CPU) |

**Perché la GPU oggi è lenta:**
- gira sul main thread, un tile alla volta;
- ricompone tutti i layer per ogni tile;
- fa una passata per layer e per effetto, e il costo per passata è overhead delle API (~20–50 µs);
- ricalcola gli effetti di un layer per ogni tile che lo tocca.

Il lavoro della GPU in sé è trascurabile.

---

## Fase 1: layer residenti sulla GPU

**Obiettivo.** I pixel di un layer stanno sulla GPU e si aggiornano solo quando cambiano. Nessun tile della vista deve ricaricare pagine già presenti.

**Dove.** `src/gpu/pages.ts`, `src/gpu/compositor.ts` (`ensure`, `tilesOf`, `surfaceOf`), `src/core/tiles/surface.ts`.

**Passi**
1. Prima di tutto gli strumenti di misura, che servono ai gate di tutte le fasi:
   - porta nel repo `scripts/bench/gpu-tile.mjs`: carica il file di stress con la GPU vera, rende un tile dato `(livello, x, y)` con `GPUCompositor.renderTile` a freddo e a caldo, stampa `lastStats` e un profilo CPU (`Profiler` via CDP), e confronta i pixel con `new Compositor(()=>0).compositeView` (media e % di pixel con differenza oltre 40). Prendi come modello `scripts/bench/view.mjs` e `scripts/bench/profile.mjs`;
   - aggiungi a `package.json` `"bench": "node scripts/bench/run-all.mjs"`: `run-all` esegue `drag`, `view` e `gpu-tile` (livelli 0, 3 e 6) e scrive `stress-output/bench-<data>.json`;
   - esegui `npm run bench` due volte e annota la varianza. Un miglioramento conta solo se la supera.
2. Chiave delle pagine: `tile.id` più la versione del contenuto. Verifica in `surface.ts` come cambia l'identità di un tile quando lo si scrive: copy-on-write o scrittura in place.
3. Quando un tile cambia, ricarica solo quello. Una pennellata deve caricare solo i tile toccati.
4. Budget di memoria GPU: un flag `gpuMemMb`, con default una frazione di `memoryBudgetMb()`. LRU sulle pagine, ma non si scaricano mai le pagine che il prossimo render legge (regola "tieni quello che il consumatore legge dopo").
5. Alla chiusura del documento si liberano tutte le pagine (`pages.destroy`, `device.queue.onSubmittedWorkDone` prima dei `destroy` dei buffer di staging).

**Gate**
- Test nuovo: dopo una pennellata su un layer, il render successivo carica solo i tile toccati (conta `lastStats.uploads`). Deve fallire se le pagine vengono ricaricate tutte.
- `npm run bench` ripetibile entro ±20%.
- `gpu-tile.mjs`: un secondo tile vicino al primo carica 0 pagine dei layer già visti.
- Memoria GPU stabile dopo aver aperto e chiuso il file di stress 5 volte. Misurala con `pages.bytes` più le texture vive, e conta le texture create e distrutte.

**Commit.** `bench: GPU tile bench and npm run bench`, poi `perf(gpu): resident layer pages, uploaded only when their tiles change`

---

## Fase 2: grafo di render con cache per nodo (la fase che decide)

**Obiettivo.** Smettere di ricomporre tutti i layer per ogni tile. Ogni gruppo isolato e ogni layer con stile ha una texture di risultato in cache, invalidata solo dove cambia qualcosa sotto di lui. La vista compone la radice da texture già pronte.

**Modello**
- **Nodo foglia con stile:** i piani di `stylePlanes` (below, above) e il corpo assemblato (raw × fill + piani interni), calcolati nel frame del layer come oggi. Chiave: identità dei pixel e della maschera (`sceneIdentity`), stile per identità, `layer.scale`, luce globale, **passo di risoluzione** (potenza di 2 ≥ scala della vista, massimo 1). Formato in cache: `rgba8unorm` premoltiplicato (anche la CPU tiene i piani a 8 bit), così si risparmia memoria rispetto a `rgba32float`.
- **Nodo gruppo isolato** (o con maschera, o con stile): texture del contenuto del gruppo al passo di risoluzione, sulle bounds del gruppo estese dalla portata dei suoi stili. Per i gruppi con stile, effetti calcolati sulla texture del gruppo.
- **Gruppo pass-through senza stile:** non è un nodo con cache. I figli si compongono direttamente nel genitore, come sulla CPU.
- **Radice:** per ogni regione della vista si compongono i nodi di primo livello leggendo le loro texture.

**Invalidazione**
- Riusa la logica del danno di `TilePyramid.scene()` (`src/core/tilePyramid.ts`): chiavi per layer, bounds con portata degli stili, antenati con stile, follower in clip, regolazioni senza maschera, cambio di struttura. Un cambio sporca il rettangolo nel nodo del layer e in tutti i suoi antenati, non altrove.
- Un nodo sporco si ricompone **solo nel rettangolo sporco**. Fanno eccezione gli effetti di un gruppo con stile, che dipendono dalla sagoma intera: per quelli si ricalcola tutto il gruppo, come fa la CPU.

**Ridurre le passate**
- I figli consecutivi "semplici" (senza stile, senza maschera, senza clip, blend qualsiasi) si compongono in **una sola passata**: uno shader che cicla su fino a N layer, con placement, scala, opacità, blend e offset della tabella delle pagine di ognuno in un buffer di storage, e compone in registro. Tutti gli altri layer restano passate separate.
- Obiettivo: le passate per tile scendono di almeno 10 volte rispetto a oggi (9859 disegni sul tile di livello 0).

**Memoria.** Budget per le texture dei nodi, separato da quello delle pagine. LRU, ma non si scaricano i nodi della vista corrente né i loro antenati.

**Gate (decidono se andare avanti)**
- `gpu-tile.mjs`, tile a caldo di livello 0 con i nodi già in cache: **≤100 ms**, con le passate contate in `lastStats`.
- Tile a freddo di un livello nuovo: più veloce del percorso CPU dei worker sullo stesso tile (`view.mjs`, "new .35 level" oggi 2,9 s per tutta la vista).
- Drag del layer 22 (dentro il gruppo 1, con stile, maschera e 127 membri): ricomporre dopo lo spostamento costa ≤150 ms di GPU più API. Misuralo sul main thread con un test dedicato, anche se la fase 3 non c'è ancora.
- Test differenziale: dopo 50 modifiche casuali (move, opacità, visibilità, stile, pennellata, maschera, ordine), il risultato del grafo è uguale a un render da zero del compositor GPU (errore massimo ≤2) e resta entro la tolleranza di `gpu-effects-regression` contro la CPU. Deve fallire se l'invalidazione dimentica gli antenati.
- Test: muovere un layer piccolo ricompone solo il suo nodo e i suoi antenati, nel rettangolo sporco (conta i nodi e i pixel ricomposti). Deve fallire se si sporca tutto.
- `npm test`, `npm run test:gpu` e `npm run build` verdi.

**Se i gate non passano:** fermati. Riferisci all'utente i numeri e dove va il tempo (profilo e conteggi), e proponi di semplificare il motore CPU invece di proseguire con la GPU. Non passare alla fase 3.

**Commit.** Più di uno, per esempio:
- `perf(gpu): cached render graph nodes for styled leaves and isolated groups`
- `perf(gpu): dirty-rect invalidation of graph nodes`
- `perf(gpu): batch plain layers into one pass`

---

## Fase 3: il motore GPU in un worker, con presentazione diretta

**Obiettivo.** Il main thread gestisce solo input e UI. Il worker possiede il `GPUDevice`, la scena, il grafo e un `OffscreenCanvas` WebGPU che presenta la vista senza rileggere i pixel.

**Passi**
1. Nuovo worker `src/gpu/engine.worker.ts`. Riusa il protocollo incrementale esistente: `ViewWorkerClient.snapshot`, `LayerMessage`, `SurfaceMessage` e `sameLayer` in `src/core/viewWorker.ts`. I pixel arrivano come `ImageBitmap` e vanno nelle pagine con `copyExternalImageToTexture`. Le modifiche mandano solo i tile cambiati, non il layer intero.
2. Il canvas della vista pulita (`#clean-canvas`, vedi `src/ui/viewport.ts`) passa al worker con `transferControlToOffscreen()`. Selezione, maniglie e overlay restano nel DOM sopra di lui.
3. Camera: il main thread manda rettangolo e scala a ogni frame. Il worker compone la radice dai nodi in cache. Zoom e pan sono solo ricomposizioni della radice: devono restare dentro i 16 ms quando i nodi sono pronti.
4. Gesti: col grafo, muovere un layer vuol dire cambiare la sua trasformazione e ricomporre i suoi antenati. Il "lift" CPU non serve più per il percorso GPU, e la pennellata live si compone come overlay del nodo del layer.
5. Fallback: se WebGPU manca o il device va perso, si torna al vecchio percorso a frame intero senza perdere la vista. Non si duplica lo stato: si riattiva il percorso CPU.
6. Flag `gpuEngine`, default false finché i gate di questa fase non passano.

**Gate** (`drag.mjs` e `view.mjs` con `--perf=gpuEngine`, GPU vera)
- Drag: lift visibile ≤50 ms dopo la pressione, rilascio→esatto ≤150 ms, frame del main thread p50 ≤8 ms durante il gesto.
- Nuovo livello di zoom: primo contenuto nitido al centro ≤150 ms, vista intera ≤500 ms.
- Pan da vicino: nessuna zona vuota durante il pan.
- Nessun task lungo (>50 ms) sul main thread durante drag, zoom e pan.
- Test: con il device GPU perso a metà sessione, la vista torna alla CPU e resta esatta.
- `npm test`, `npm run test:gpu` e `npm run build` verdi.

**Commit.** `perf(gpu): render engine in a worker presenting to an OffscreenCanvas`

---

## Fase 4: letture dei pixel dove servono

**Obiettivo.** Le funzioni che hanno bisogno dei pixel esatti li leggono dal motore GPU solo quando servono, fuori dal main thread.

**Passi**
1. **Compressione JPEG** (celle in `src/pipeline/` e worker di regione): `readRegion(area)` dal motore GPU (copia texture→buffer, `mapAsync`) per le celle visibili. La lettura deve essere identica, entro la tolleranza fissata, a quella del compositor CPU, perché l'utente giudica proprio il danno JPEG.
2. **Contagocce** (`src/tools/fill.ts`): campione immediato dall'ultimo frame, campione esatto con `readRegion` di (2r+1)².
3. **Bacchetta, lazo magnetico, selezione oggetto**: composito intero asincrono dal motore (oggi `compositeAsync` in `src/ui/app.ts` usa il worker di regione CPU).
4. **Esportazione e salvataggio**: restano sulla CPU, che fa da riferimento. Il test differenziale garantisce che GPU e CPU coincidano.

**Gate**
- Test: le celle di compressione lette dalla GPU producono lo stesso JPEG di quelle CPU su una pagina di regressione (byte uguali, oppure differenza massima dei pixel ≤2 prima della codifica).
- Contagocce: colore finale esatto su un colore pieno, nessun task lungo durante 30 eventi di trascinamento.
- `npm test`, `npm run test:gpu` e `npm run build` verdi.

**Commit.** `perf(gpu): pixel readback for compression cells, sampling and selection tools`

---

## Fase 5: un solo percorso della vista

**Obiettivo.** Togliere i percorsi che il motore GPU sostituisce, così ogni funzione nuova si implementa una volta sola più il fallback CPU.

**Passi**
1. `gpuEngine` diventa default true, ma solo con i gate delle fasi 3 e 4 verdi sulla GPU vera e una sessione di prova dell'utente sul suo Chrome. Chiediglielo prima di cambiare il default.
2. Togli, un percorso per commit, ciascuno coi suoi test aggiornati:
   - piramide CPU e pool di tile (`tilePyramid.ts`, `viewTilePool.ts`, il ramo piramide di `viewWorker.ts`);
   - il percorso GPU per tile del vecchio `GPUCompositor.renderTile`, sostituito dal motore;
   - i rami del lift e del foreground split che servono solo al percorso CPU in worker, se il fallback non li usa.
3. Il fallback CPU resta, e resta semplice: frame intero in worker col lift per i documenti grandi, compositor sincrono per i piccoli.
4. Aggiorna `scripts/run-browser-cdp-checks.mjs` e `package.json`: togli le pagine di test dei percorsi rimossi solo se il loro contenuto è coperto altrove.

**Gate.** `npm test`, `npm run test:gpu`, `npm run test:perf` (salvo le due pagine già rotte) e `npm run build` verdi; `npm run bench` non peggiora rispetto alla fase 4.

**Commit.** Uno per percorso tolto, per esempio `refactor: remove the CPU tile pyramid, superseded by the GPU engine`.

---

## Fase 6 (facoltativa, chiedi all'utente): riferimenti reali

- Misura Photoshop sullo stesso file di stress con il kit in `E:\ps-stress\psb-probe` (chiedi all'utente come usarlo), per avere un obiettivo in numeri.
- Rifai i bench su uno o due file veri dell'utente. Il file di stress è sintetico: 4096 layer quasi tutti con 6–8 effetti è un caso estremo.

---

## Lezioni già pagate (non rifarle)

- **WebGPU:**
  - distruggere texture e buffer dopo `queue.submit` va bene;
  - le scritture sulle pagine dell'atlante sono operazioni di coda: prima di riusare una pagina letta da comandi non ancora inviati devi fare `submit` (vedi `ensure` e `flush` in `src/gpu/compositor.ts`);
  - il costo vero è il numero di chiamate API (`createBuffer`, `writeBuffer`, `createView`, `createBindGroup`, `beginRenderPass`), non il lavoro della GPU: conta le passate.
- Gli upload non attesi lasciano GB nel pool di staging del driver: attendi `onSubmittedWorkDone` a lotti (oggi ogni 32 upload).
- Una cache a uno slot per chiave si autodistrugge quando due consumatori alternano le chiavi: livelli vicini della piramide sullo stesso worker si scacciavano gli effetti a ogni tile.
- La potatura per assenza ("non è in questo documento, quindi è sparito") distrugge una cache condivisa tra documenti parziali: è il motivo di `keepAbsentFx`.
- Un job inviato a un worker non si può interrompere: niente prefetch durante i gesti, e niente job che compongono tutti i layer insieme (il tile di fondo che copre tutto il documento costava 5 s).
- Un tile sporco che resta in memoria come segnaposto non deve mai tornare "corrente" per una modifica che non lo tocca: ogni tile conta i propri danni.

## Come riferire all'utente

L'utente scrive in italiano: rispondigli in italiano, in modo diretto. Alla fine di ogni fase digli:
- cosa è cambiato, con i numeri del bench prima e dopo;
- cosa non hai verificato (per esempio "misurato in headless, non sul tuo Chrome");
- l'hash dei commit.

Le sue trace (Record trace, poi 📍 Mark, poi Stop & save) sono in `Downloads`: leggile con `node scripts/read-trace.mjs`. Le trace prodotte dai tuoi test non devono mai finire lì. Se una trace sembra prodotta da un test headless (user agent `HeadlessChrome`, documento `Untitled-2`), chiedi all'utente prima di analizzarla come sua.

**Decisioni che spettano all'utente**
- Se proseguire dopo la fase 2, quando i gate non passano.
- Se correggere le due approssimazioni CPU (filtro blur lasciato attivo, stiramento del frame). Cambierebbero l'aspetto dei file esistenti.
- Quando rendere `gpuEngine` il default (fase 5).
- Se fare la fase 6.

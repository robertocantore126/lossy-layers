# Opportunità di prestazione: cosa fare da qui in avanti

27 ottobre 2026, terza stesura. È un indice di lavoro: dice cosa conviene fare, in che ordine,
con quale evidenza, e cosa ci insegna **PhotoCraft** su ogni punto. Non è un piano approvato e
non certifica nulla.

Le due stesure precedenti avevano lo stesso nome di file. La seconda ha corretto lo stato del
repository; questa rilegge PhotoCraft da zero, compresa la storia dei commit, e corregge due
conclusioni sbagliate della prima stesura (§9).

---

## 0. Su cosa poggia

### Repository

| Progetto | Riferimento | Note |
|---|---|---|
| `lossy-layers` | `dev` = `main` = `origin/main` = **`f95d32f`**, più il worktree **non committato** (9 file tracciati, 4 gate nuovi) | Non esistono altri branch, né in locale né su `origin`. I `file:riga` si riferiscono al worktree (= checkpoint `1b851d1`) |
| PhotoCraft upstream | `storytold/photocraft` main **`7ac7b8b`** (27/10), 6594 commit | Clone blob-less in `E:\pc-review`, codice al tip più storia dei commit |
| PhotoCraft fork (vecchio) | `C:\Users\39389\Documents\XuanZhi9\photocraft` @ `b805a80` | Contiene **nostre** aggiunte (spill, mip, pagine per zoom), non codice upstream: §9 |

### Convenzione di certezza

| Sigla | Significato |
|---|---|
| **C** | confermato leggendo il codice, con `file:riga` |
| **M** | misurato, da un documento del repo o da un commit di PhotoCraft (con la fonte) |
| **P** | probabile: il meccanismo c'è, ma manca la misura che lo isoli |
| **V** | da verificare con un esperimento |

**Cosa non ho fatto:** non ho eseguito bench o gate, né compilato PhotoCraft. I numeri di
PhotoCraft sono quelli che i loro commit e documenti dichiarano, su hardware loro.

---

## 1. La premessa: il percorso di default non è quello misurato

`src/core/flags.ts` (**C**): `gpuEngine`, `gpuGraph`, `gpuCompose`, `wasmStore`,
`wasmGpuEngine`, `wasmPaint` e `wasmRegions` valgono `false`; `wasmPumpWorkers` vale `0`.
`gpuDamage`, `admitByCost`, `tilePyramid`, `tiles` e `lazyOpen` valgono `true`.

Ogni numero del motore GPU (job a 31 ms, rilascio a 799 ms, atlante a 2 GiB) viene da corse con
`?perf=wasmStore,gpuEngine,wasmGpuEngine`, cioè da un profilo **opt-in**. Chi apre l'app senza
flag compone la vista sul main thread o nel view worker CPU (`admission.ts`), e il motore GPU non
entra mai.

Ne seguono due conseguenze:

1. Se il profilo GPU+wasm è la direzione, la leva più grande è la **promozione a default**, con
   gate espliciti (R3). Finché resta opt-in, un guadagno su quel percorso vale zero per chi non ha
   i flag.
2. Nel frattempo il percorso CPU di default ha debiti aperti (O7) che nessun documento recente
   misura.

> **Lezione PhotoCraft.** Upstream non ha "profili": il compositor GPU è il percorso, e la CPU
> subentra **per singolo refresh** quando la GPU non può (`Unsupported`, `OVER_BUDGET`), con il
> motivo esposto all'utente (`perf.rs`: *"Why the last refresh fell back to the CPU
> compositor"*). Il fallback è una decisione presa a ogni frame, non uno stato della sessione: è il
> modello a cui portare R3.

---

## 2. Cosa si sa davvero (misure esistenti)

Chrome headless, una sola corsa, fixture `lossy-stress-4096-layers-4096px-seed20261014.lossy`.
Sono indicatori, non la macchina dell'utente.

| Voce | Valore | Fonte |
|---|---|---|
| Frame dell'app (n=238) | p50 11, p90 17, max 27,6 ms | audit §5.1 (**M**) |
| Job del motore, ultimi 24 | p50 31, p90 54, max 114 ms (766 pass) | audit §5.1 (**M**) |
| Rilascio→esatto | eraser **799 ms**, drag layer 22 **707 ms**, brush 174 ms, drag layer 2002 30 ms | audit §5.1 (**M**) |
| Apertura fixture | 17,9 s | audit §5.1 (**M**) |
| Memoria GPU a fine corsa | atlante 2 GiB (8192 pagine), nodi 273 MB, picco texture 2,9 GB | audit §5.1 (**M**) |
| Pavimento, 4097 layer fuori vista | p50 5,1, p95 7,8 ms, 0 draw | status doc attuale (**M**) |
| Gate segmenti 4096² (50 segmenti) | 2 pass per segmento; p95 12,9 (brush) / 13,8 ms (eraser) | status doc attuale (**M**) |
| Grafo a 4097 layer | p50 0,7, p95 1,2 ms; una tile → danno 256×256 | status doc (**M**) |
| Prima scansione dei box, layer 2048² con overlay | 769 ms | audit §5.1 (**M**) |

**Avvertenze.** Le misure del motore sono state prese su `839b183` più modifiche poi committate
in `b3d4c20`, cioè **prima** del worktree attuale, e vanno rimisurate. Una versione precedente
dello status doc dava per il segmento p95 5,8 ms: oggi è 12,9 ms, e nessuno sa se sia rumore o
regressione. "Ultimi 24 job" mescola job di scena, di overlay e di bozza.

---

## 3. Igiene, prima di qualsiasi ottimizzazione

Difetti dei presidi e degli strumenti di misura: senza questi interventi le ottimizzazioni dei
paragrafi successivi non sono verificabili.

| # | Problema | Evidenza | Intervento |
|---|---|---|---|
| **H1** | Il `package.json` non committato **toglie `gpu-styled-blend-regression`** da `test:gpu` (è il gate dei 1742 px neri). "Suite completa superata" vale sulla suite ridotta | `git diff package.json` (**C**) | Rimetterlo, insieme ai tre gate nuovi |
| **H2** | Il lavoro è solo nel worktree: le citazioni scadono, un reset lo cancella | §0 (**C**) | Committare prima di misurare |
| **H3** | Il log misura `ms = now − sentAt`, ma `sentAt` è preso **dopo** lo snapshot e dopo il `createImageBitmap` dell'overlay. I percentili non includono `ms`. Si esportano 24 voci su 64 | `engineClient.ts:91,93,207,229,249` (**C**) | `snapshotMs`, `overlayBitmapMs`, percentili di `ms` per tipo di job, 64 voci |
| **H4** | Fallback silenzioso e definitivo: `fail()` riporta alla CPU per tutta la sessione; `unsupported` ferma il pump | `engineClient.ts:108-110,245` (**C**) | Il bench registra `available`, `unsupported` e i frame del motore, e fallisce se il motore non ha renderizzato. La correzione del comportamento è O8 |
| **H5** | Una corsa per numero, nessun rumore di fondo | §2 | Campioni accoppiati (sotto) |
| **H6** | Stringhe dentro `stats: Record<string, number>` (audit A10) | `compositor.ts:739` (**C**) | Campo separato |

**Già risolto, da non rifare:** cache dei box per `tile.id` (`compositor.ts:137`); `readable` su
richiesta (`:612`, il motore passa `false` a `:845`: una sola copia a pieno frame); coda di
promozione A1/A2 (`engineClient.ts:132-133`, resta solo il ramo d'errore); timer di encode P06
(`app.ts:1074-1079`).

### Come misurare: la disciplina di PhotoCraft (**M**, dai loro documenti)

È la lezione più trasferibile di tutte, perché non dipende dal linguaggio:

- **Campioni accoppiati e alternati.** Prima/dopo eseguiti a coppie alternate, con un warmup;
  la differenza è la mediana dei rapporti accoppiati con un intervallo al 95 %, e *"small
  differences are not automatically established improvements"*
  (`docs/sparse-raster-reads-performance.md`). Da noi: H5 diventa "bench A/B alternato, almeno 5
  coppie".
- **Soglia di regressione doppia.** Una regressione è tale solo se il p50 cresce di **più del
  15 % e di più di 1 ms** (`perf/budgets.toml`, `[settings]`): la seconda condizione tiene fuori
  il rumore del timer sulle righe veloci.
- **`enforce = false`.** Un budget che il codice non rispetta ancora resta in lista, segnalato
  come "over budget", e fa fallire solo una regressione. Si passa a `true` nella PR che lo
  rispetta. È il modo di mettere a gate i bersagli di §7 senza bloccare tutto il giorno dopo.
- **`not_measurable` con il motivo** invece di un numero inventato. *"Never invent a number"*.
  Due loro scenari interattivi sono `not_measurable` perché non hanno un harness headless del
  frame, ed è lo stesso limite che abbiamo noi.
- **Corpus reale.** Le misure usano foto e PSD veri, *"no generated noise, repeating ramps,
  enlarged charts or duplicated photo layers"*. La nostra fixture di stress ha 4097 layer
  generati da un seed: va bene per i limiti, non per dire "più veloce".
- **Cosa sta fuori dal cronometro**, dichiarato documento per documento (caricamento,
  conversione, hash fuori; filesystem e browser non misurati).

---

## 4. Le opportunità, in ordine di valore per l'utente

### O1 · Il rilascio di un gesto (0,7–0,8 s) — **M** sul sintomo, **P** sulle cause

È il difetto che l'utente chiama "si è bloccato", e nessun gate lo copre.

**Cosa succede dopo il commit di un tratto** (**C**):

1. La scena cambia chiave e il pump fa uno **snapshot completo**: per ogni layer `layerMeta` e
   `sameLayer` (con `JSON.stringify` per le regolazioni), poi carica le tile nuove
   (`engineClient.ts:158-194`).
2. Le tile del commit non ancora promosse partono come **bitmap** (`ensureHot` sul main thread,
   `:183`); poi la promozione le copia nello store e `refreshPage` le ricarica (`:141`,
   `engineRuntime.ts:118`): **due trasferimenti per tile committata**, salvo con `wasmPaint`
   (spento anche nel profilo misurato).
3. Il primo render deve conoscere i box: `prepareBoxes` scansiona i layer stilizzati
   (`compositor.ts:144-170`), ed `exactGroupBoxes` può fare render annidati a scala 1 (`:669`).
4. Se un box cambia o il frame tenuto non serve, il frame è intero (~766 pass).

**Leve.**

- (a) **Misurare prima** (H3 + `measureMs`, già nel log).
- (b) **Snapshot incrementale.** Il commit sa quale layer e quali tile ha cambiato.
- (c) **Box alpha al momento della scrittura**: chi scrive il tile ha i pixel in mano.
- (d) **Un solo trasferimento** per tile committata (`wasmPaint`, o promozione prima dell'invio).
- (e) **Checkpoint del prefisso dello stack**, se (a) mostra che il frame intero pesa.

> **Lezioni PhotoCraft.**
> - **Checkpoint del prefisso** (`crates/gpu/src/prefix.rs`, commit `a8ad82dd`, #1169): il
>   composito dei layer sotto l'edit viene salvato a blocchi; un edit più in alto riparte da lì e
>   un edit ripetuto (duplica e il suo undo) risale lo stack. La loro lezione pagata: le voci erano
>   inizialmente chiavate sul **rettangolo di danno esatto**, così ogni frame di un tratto creava
>   una voce nuova che non veniva mai più colpita. Le hanno rese **blocchi interi allineati alla
>   griglia**, serviti come sotto-rettangoli. E *"replacing entries on every miss would make a
>   full refresh larger than the cache evict its own next hits"*: si ammette finché c'è spazio,
>   senza rimpiazzare a ogni miss.
> - **Esattezza prima del riuso.** Il batching dei layer dipende solo dal piano, mai dalla cache
>   del prefisso, perché un compilatore di shader può produrre bit diversi per un layer composto
>   in batch o da solo (FXC su D3D12), e il riuso deve restare esatto. Da noi il batching arriva
>   fino a 64 layer (status doc): un checkpoint andrebbe preso solo sui confini di un batch.
> - **Composti tenuti per l'andata e ritorno** (`background_redraw.rs`, `Kept`, #6528): gli
>   ultimi due stati disegnati restano, chiavati sull'intero documento, così un undo e il suo
>   redo (o un Alt-clic su un occhio, ripetuto) non ricompongono nulla. Commit `05246233`:
>   la chiave deve includere **ogni impostazione che cambia i pixel** (lì il gamma del testo,
>   dimenticato), e le voci vanno potate a ogni frame, non solo al refresh successivo.

**Accettazione:** rilascio→esatto ≤ 200 ms su eraser e drag del layer 22.

---

### O2 · L'atlante si dimensiona sull'intero documento — **C** sul meccanismo, **P** sul legame con i 2 GiB

- `tilesOf()` prende la superficie **intera** di ogni layer quando il grafo è acceso,
  `const whole = !!graph || …` (`compositor.ts:322`), e il motore forza `gpuGraph: true`
  (`engineRuntime.ts:100`).
- `workingPages = ceil(visibleIds.size * 1.5)` conta quindi tutte le tile di tutti i layer della
  scena, e `pages.reserve()` (`:333`) le porta fino a `capacity`.
- `Pages.next()` spegne il suggerimento di eviction proprio quando gli id superano l'allocato
  (`pages.ts:64`).
- `reserve()` cresce e non si restringe mai, copiando tutta la texture (`pages.ts:47-55`).

Un nodo in cache non legge pagine: il working set reale sono le tile dei nodi da ricostruire.

**Leve.** (a) `workingPages` sulle tile dei layer da ricostruire; (b) lo stesso insieme a
`next()`; (c) `shrink()` quando il working set resta sotto metà dell'allocato; (d) budget
coordinati (lezione sotto); (e) solo dopo, livelli di dettaglio.

> **Lezioni PhotoCraft.**
> - **Budget in byte, LRU, mai ciò che la cella corrente usa** (`encode.rs`, `paging.rs`). Una
>   pagina viene creata dopo aver fatto spazio; se il device è comunque out of memory, si
>   scartano **tutte** le pagine che la cella non usa e si riprova una volta (#6563); se fallisce
>   ancora, solo quel refresh va alla CPU.
> - **Prestito fra budget** (commit `336c419f`, P60/P61): su una GPU integrata 150 layer da 6 MP
>   chiedevano 3800 MB di pagine contro una quota di 3607 MB, e ogni modifica di opacità
>   finiva sulla CPU. Le pagine ora prendono in prestito la quota degli effetti quando basta a
>   coprire la differenza (un effetto sfrattato si ricostruisce al refresh successivo), mai la
>   quota dei checkpoint. Risultato dichiarato: p50 da 707–768 a 66–70 ms, RSS di picco da 7,0 a
>   4,5 GB (Arc B390). Da noi atlante (75 % del budget, `pages.ts:27`) e nodi (25 %,
>   `graph.ts:176`) sono due quote che non si parlano.
> - **Quanto della scheda prendere** (`gpu_canvas/budget.rs`, #4536): tre ottavi della VRAM
>   per il compositor e tre ottavi per le texture del display, così un quarto resta a swapchain,
>   UI e altre applicazioni invece di far paginare il driver. Da noi il budget GPU è
>   `memoryBudgetMb() * .75`, derivato dalla RAM, non dalla VRAM (che il browser non espone: va
>   tarato a mano, ma la regola "lascia un quarto" resta).
> - **Livelli di dettaglio, dopo.** Upstream ha i mip **solo nelle texture del display**
>   (`gpu_canvas.rs`, *"after an upload only the affected region of each mip level is
>   regenerated"*), non nelle pagine del compositor. Con due trappole di driver documentate:
>   i livelli fino a 128 px si ridisegnano interi, perché un pass parziale su un livello ≤ 64 px
>   corrompe texel fuori dallo scissor su AMD Vulkan (#6418, `doc_textures.rs`); e
>   `separate_mip_targets` solo per Intel su DX12 (`gpu_canvas/tests.rs:94`).

**Accettazione:** pagine allocate a fine bench ≤ 1/4 di oggi, senza aumento di `reuploads`.
Prima, contare `visibleIds.size` contro `pages.count` in un frame (R0.5).

---

### O3 · Il tratto live attraversa tre rasterizzazioni — **C**

Per ogni job con overlay (`engineClient.ts:221-227`, `engineRuntime.ts:66-95`):

1. il main thread rasterizza il pennello nel buffer del tratto;
2. `createImageBitmap(o.buffer, crop…)` ritaglia il rettangolo sporco;
3. nel worker, **per ogni tile toccata**: `newCanvas`, due o tre `drawImage` con clip e
   composizione, `createImageBitmap(canvas)`, e `readable()` che riporta in bitmap le tile dello
   store con una copia riga per riga in un `ImageData` nuovo (`:58-64`);
4. ogni tile nuova va caricata nell'atlante.

Il gate attuale misura 2 pass per segmento e p95 ~13 ms con un pennello piccolo. Il costo cresce
con il **numero di tile toccate**, e il gate non varia questo parametro.

**Due strade.**

- (A) **Overlay nel shader:** caricare il ritaglio una volta come texture e comporlo sopra le
  pagine del layer attivo; le tile vere si producono solo al commit.
- (B) **Composizione per tile, ma economica**: il modello PhotoCraft qui sotto. Si tengono le
  tile, ma senza allocare canvas e bitmap per ognuna, a granularità fine e sempre dai pixel di
  prima del tratto.

(B) è più vicina al codice di oggi e mantiene esatto il risultato del commit; (A) toglie più
lavoro ma richiede che il shader sappia comporre l'overlay con ogni modo e con le maschere. Prima
di sceglierne una, il bench sotto.

> **Lezioni PhotoCraft.**
> - **Il bench che ci manca** (`crates/paint/examples/stroke_bench.rs`): uno zigzag che spazza
>   un documento 4928×3280, `push` poi `composite` dopo ogni punto come fa il frame, e
>   l'invariante *"the time per dab must not grow with"* il numero di tile del tratto. Più
>   `big_dab_bench` (un dab da 2000 px, tempo per fase). Da noi: estendere
>   `gpu-overlay-segments-regression` a pennelli che toccano 1, 16 e 64 tile e asserire che il
>   tempo per segmento resta piatto.
> - **Stroke buffer sparso** (`crates/paint/src/render.rs`, `StrokeRenderer`): copertura (e
>   colore premoltiplicato) in tile da 64 px, un insieme `dirty`, e la composizione **riparte
>   sempre dai pixel di prima del tratto** (`composite(pre, target, …, all=false)` processa solo le
>   tile toccate dall'ultima chiamata). Da noi il runtime riparte già dai pixel committati
>   (`stroked()`), ma a granularità 256 e con canvas e bitmap per tile.
> - **Non allocare il pixel di default** (`docs/sparse-raster-reads-performance.md`): saltare le
>   tile assenti e le allocazioni temporanee ha portato le letture a −23…−90 %. Da noi
>   `readable()` e il `load` delle tile dello store (`engineRuntime.ts:106-111`) allocano un
>   `ImageData` e copiano riga per riga a ogni lettura.

**Accettazione:** chiamate per segmento costanti rispetto alle tile toccate; p95 del segmento
≤ 8 ms a 64 tile.

---

### O4 · Un job alla volta, con un'attesa sulla GPU dentro — **C** sul meccanismo, **V** sul guadagno

- Un solo job in volo: `busy` nel client (`engineClient.ts:196-198`) e la coda a promessa nel
  runtime (`engineRuntime.ts:48-51`).
- `await device.queue.onSubmittedWorkDone()` a fine frame (`compositor.ts:616`) e nel `finally`
  (`:626`).
- **Dentro** un frame, invece, `flush()` sottomette senza aspettare (`compositor.ts:345,365`):
  un frame grande può accumulare un numero qualsiasi di submit, ciascuno con i suoi upload in
  staging.

**Leve.** (a) Guardare il p95 di `submitWaitMs` (già nel log): se è piccolo la leva vale poco.
(b) **Limitare i submit in volo dentro un frame** (lezione sotto). (c) Snapshot del job N+1
durante la GPU del job N. (d) Misura del tempo GPU senza bloccare, nei limiti del browser.

> **Lezioni PhotoCraft.**
> - **Né un'attesa per frame, né nessuna attesa: al massimo due batch in volo.** `batch.rs`:
>   *"submit what encoder recorded and continue in a fresh one, then wait for the previous
>   intermediate submit, so at most two batches of uploads and evicted pages are in flight"*.
>   Sul web non c'è attesa bloccante; da noi l'equivalente è un `await` sul completamento del
>   submit N−2. È anche la lezione che abbiamo pagato noi sul fork (memoria *wgpu staging
>   high-water*): upload non attesi tengono GB nel pool del driver, anche dopo aver chiuso il
>   documento. Togliere l'attesa di fine frame senza questo limite peggiorerebbe il picco di 2,9 GB.
> - **Il tempo GPU senza attesa nel browser è un numero parziale.** Il loro `timing.rs` scrive
>   timestamp **dentro** gli encoder; il commit `5c7c8479` spiega che i timestamp ai confini dei
>   pass (l'unica forma che WebGPU offre, `timestampWrites`) catturano solo il **70–78 %** dello
>   span e lo scarto cresce con il documento, quindi li hanno misurati e scartati. Su wasm il loro
>   `gpu_ms` è `None`. Lezione per noi: con `timestamp-query` di WebGPU si ottiene un numero che
>   sottostima di un quarto. Va dichiarato così, oppure va tenuta un'attesa misurata in modalità
>   bench. *"Unavailable rather than wrong"*.
> - **Cosa conta il numero.** Il loro `composite_ms` misurava encode+submit (7,7 ms) mentre la
>   GPU impiegava ~171 ms (24 MP): ogni consumatore sottostimava di un ordine di grandezza. Da noi
>   `renderMs` include l'attesa, quindi non ha questo difetto, ma `drawLoopMs` sì: non va usato
>   come tempo GPU.

---

### O5 · Lo store e il motore condividono un thread — **C** sul meccanismo, **V** sul peso

Nel profilo `wasmGpuEngine` il worker dello store serve il motore e fa il pump di compressione fra
un messaggio e l'altro (`fx/worker.ts:171,332`). Il pool di compressione esiste ed è spento
(`wasmPumpWorkers: 0`).

**Leva:** l'esperimento più economico del documento, perché è un flag. Bench A/B alternato con
`wasmPumpWorkers=2`.

> **Lezioni PhotoCraft.** Upstream sceglie *"parallel tiles on native; wasm builds stay
> single-threaded"*: `rayon` solo dietro `cfg(not(target_arch = "wasm32"))` in `raster`,
> `compose` e `gpu` (`Cargo.toml`). Qui non hanno nulla da insegnarci, il filone thread/COI è
> nostro. Quello che si porta è **`Interrupt`** (`crates/raster/src/interrupt.rs`):
> cancellazione cooperativa controllata una volta per tile o banda, con `Interrupt::NONE` per i
> chiamanti sincroni. Un job di motore o di compressione superato da uno nuovo potrebbe fermarsi a
> metà invece di finire (commit `f1ce0770`: *"a cancelled Gaussian Blur job stops within
> budget"*, cioè anche la latenza di cancellazione ha un budget).

---

### O6 · Il wasm è compilato senza SIMD — **C**, fuori dal percorso interattivo

`scripts/wasm-store/build.mjs:28` passa `RUSTFLAGS` solo per `--threads`, senza `+simd128`. I loop
di `blend_mask`, `downsample_2x2` e LZ4 sono scalari. Nel percorso live (O3) il tratto passa da
canvas 2D e non da `blend_mask`: SIMD accelera commit e background.

> **Lezioni PhotoCraft.** Nessun SIMD neanche da loro: `#![forbid(unsafe_code)]` in tutti i
> crate, nessun `std::simd`, `simd128` o intrinsic (verificato con grep su `crates/`). Il
> guadagno viene da **algoritmi** (la distanza di selezione in due passate lineari) e da loop in
> forma che autovettorizza. *"WebAssembly uses the same scalar kernels"* è detto per la sola
> distanza di selezione (`docs/selection-distance-performance.md:11`), non per tutto il progetto.
> Quindi `+simd128` è una leva nostra, a basso rischio, da misurare con un bench di `blend_mask`
> su una tile 256².

---

### O7 · Il percorso di default (CPU)

| Voce | Stato | Evidenza |
|---|---|---|
| **P03** Composito per Select Subject a risoluzione documento, mentre il modello legge 1024 px | **aperto, C** | `app.ts:539-556`, `segment/client.ts:30` |
| **P10** `histogram()` compone tutto il documento, senza chiamanti | **aperto, C** | `core/compositor.ts:833` |
| **P09** Canvas `identity` a dimensione layer per ogni `TiledSurface` | **aperto, V** sul costo | `tiles/surface.ts:120` |
| **P01, P05, P06, P08** | **chiusi** (`6c6cd3c`, `app.ts:1074`) | commit |
| Soglie di `admission.ts` | **V**: mai tarate su misure | `admission.ts:78-90` |

> **Lezioni PhotoCraft.**
> - **Un solo proxy, con un guardiano** (`crates/compose/src/proxy.rs`): ogni superficie
>   ridotta di un fattore intero `k`, ~1/k² del lavoro, usato per *"navigator, channel
>   thumbnails, histograms, file previews"*, e `proxy_faithful` dice quando la riduzione **non**
>   è fedele (effetti in pixel di documento, maschere vettoriali). Chiude P03 e P10 con la stessa
>   astrazione.
> - **Aree di un solo colore** (`uniform.rs`, `ebd3c122`, #4017): se ogni layer compone pixel
>   per pixel dai propri pixel, un'area dove ogni superficie ha un valore solo si compone una volta.
>   Il canvas ridotto di un documento da un gigapixel costa allora quanto le tile dipinte. Da noi
>   la primitiva c'è (tile `solid`, `fill`) ma non è usata dal composito.
> - **Ridisegno pieno in blocchi, prima i visibili** (`background_redraw.rs`, #4024): quando
>   serve un composito CPU intero, un worker lo fa a blocchi e ogni frame carica quelli pronti;
>   un edit riavvia il worker solo sui blocchi mancanti. È la forma giusta per il primo frame
>   dopo l'apertura (17,9 s).
> - **Il costo della UI, prima del canvas** (lezione nostra sul fork, memoria *time the UI frame
>   first*): su un PSB da 479 layer era la barra dei menu ricostruita a ogni frame (~50 ms), non
>   il composito. Da noi: misurare `layerPanel` e le miniature con 4097 layer prima di attribuire
>   un frame lento al motore.

---

### O8 · Fallire meno, e mai per tutta la sessione — **C** (nuovo)

Due percorsi portano oggi la vista alla CPU **per tutta la sessione**:

- `fail()` dopo qualsiasi errore del motore (`engineClient.ts:108-110,256`);
- la cache dei nodi lancia un'eccezione quando i nodi visibili superano `gpuNodeMb`
  (`graph.ts:177`, *"Visible GPU graph nodes exceed gpuNodeMb budget"*). Quell'errore risale al
  job, e il job fallito chiama `fail()`. Un documento appena più grande del budget dei nodi
  spegne quindi il motore finché non si ricarica la pagina.

> **Lezioni PhotoCraft** (`health.rs`, `encode.rs`, `doc_textures.rs`; #243, #4017, #6563,
> #6564):
> - **Distinguere i guasti.** Device perso, errore di validazione e *out of memory su un device
>   che funziona ancora* sono tre casi; solo i primi due rendono la GPU inaffidabile. Dopo un OOM
>   si libera memoria e si riprova.
> - **Abbassare il budget invece di spegnere la GPU.** Un set di texture che il device rifiuta
>   abbassa il budget sotto di sé, così *quel* canvas e quelli più grandi vanno alla CPU, invece
>   che *"the out-of-memory error disabling the GPU for the session"*.
> - **Fuori budget = questo refresh sulla CPU, con il motivo** (`OVER_BUDGET`), non un'eccezione.
> - **Poll non bloccante dopo un errore**, mai un'attesa senza timeout sul thread della UI.
>
> Da noi: `graph.put()` restituisce "non sta" invece di lanciare, e il compositor rende quel
> frame con il percorso CPU (o con i nodi a risoluzione più bassa, che `near` sa già usare come
> bozza); `fail()` distingue `lost` da un errore e da un OOM, e solo `lost` resta definitivo.

---

### O9 · Lavoro per frame sul main thread nel profilo GPU — **C**, piccolo

`paintBackdrop()` (`engineClient.ts:271-279`, un `drawImage` accelerato, già misurato dallo span
`engine backdrop`) e la rimappatura di `doc.layers` a ogni job di overlay
(`engineRuntime.ts:154`). Da toccare solo se lo span supera ~1 ms al p95.

---

## 5. Lezioni che non servono a un'opportunità precisa, ma vanno sapute

- **Test della legge, non solo dei pixel.** Upstream asserisce *come* una regione cresce
  (`banded_fields_match_whole_region_within_reach`, `windows_grow_by_reach_and_temps_are_reused`,
  e in `a8ad82dd` *"two series of disjoint strokes inside the same chunks leave
  composite_cache_bytes unchanged"*). I nostri gate confrontano pixel parziali con pixel interi;
  manca l'asserzione che una cache non cresca con il numero di gesti.
- **Un test che fallisce senza la sua parte di correzione.** Ogni test di `05246233` è dichiarato
  così. È la stessa domanda che l'audit si è posto sui nostri gate (§4: alcuni falliscono sul
  vecchio per un interno nuovo, non per i pixel).
- **Le cache che non ci stanno si ricostruiscono a ogni render** (commit `0edfe05f`, #8330):
  mappe d'effetto più grandi del loro budget si sfrattavano a vicenda dentro lo stesso render,
  1,8–4,4 s per render su 9000×6000. La correzione: quando non ci stanno, costruirle sul solo
  rettangolo del render. Da noi la cache dei nodi fissa i nodi della scena per il frame
  (`graph.ts:162`), quindi non ha questo livelock, ma lancia (O8). Le cache degli effetti
  (`styleEffects.ts`) e quella dei box vanno controllate con la stessa domanda.
- **Riprodurre con l'hardware che sbaglia.** I bug di driver (#6418 AMD Vulkan, #892/#4515
  Intel DX12, FXC su D3D12) sono stati trovati da utenti e fissati con un test per adattatore.
  Nel browser non vediamo il driver: R3 deve includere almeno una corsa su una GPU integrata.

---

## 6. Piano

### R0 · Igiene e misura (1–2 giorni)

| # | Intervento |
|---|---|
| 0.1 | H1 (gate rimesso) e H2 (commit) |
| 0.2 | H3: `snapshotMs`, `overlayBitmapMs`, percentili di `ms` per tipo di job, 64 voci |
| 0.3 | H4: il bench fallisce se il motore non ha renderizzato |
| 0.4 | Bench A/B alternato (≥ 5 coppie) sul worktree attuale: nuova baseline al posto dei numeri dell'audit |
| 0.5 | Conteggio per O2: `visibleIds.size`, `pages.count`, `pages.allocated` in un frame |
| 0.6 | Il job di rilascio scomposto (snapshot / box / measure / pass) |
| 0.7 | Gate del tratto a 1/16/64 tile, con l'invariante "tempo per segmento piatto" |

### R1 · Vittorie isolate (giorni)

| # | Intervento | Opp. | Rischio |
|---|---|---|---|
| 1.1 | Atlante dimensionato sui nodi da ricostruire, `next()` coerente, `shrink()` | O2 | basso |
| 1.2 | `graph.put()` senza eccezione; `fail()` che distingue perdita / errore / OOM | O8 | basso |
| 1.3 | Al massimo due submit in volo dentro un frame | O4 | basso |
| 1.4 | Box alpha al momento della scrittura | O1 | medio |
| 1.5 | Snapshot incrementale dopo un commit | O1 | medio |
| 1.6 | `wasmPumpWorkers=2`, A/B | O5 | basso |
| 1.7 | P03 e P10 tramite un proxy unico | O7 | basso |

### R2 · Struttura (settimane)

| # | Intervento | Opp. |
|---|---|---|
| 2.1 | Tratto live: strada A o B, scelta su R0.7 | O3 |
| 2.2 | Un solo trasferimento per tile committata | O1 |
| 2.3 | Budget coordinati atlante/nodi con prestito | O2 |
| 2.4 | Checkpoint del prefisso a blocchi di griglia, se R0.6 mostra il frame intero | O1 |
| 2.5 | Composti tenuti per undo/redo e solo, chiavati su tutto ciò che cambia i pixel | O1 |
| 2.6 | `+simd128` con bench | O6 |
| 2.7 | Soglie di `admission.ts` tarate su documenti di forma diversa | O7 |
| 2.8 | Budget prestazionali in file, con `enforce` e `not_measurable` | §3 |

### R3 · Promozione del profilo GPU+wasm a default

Condizioni proposte:

- `test:gpu` completa e gate store verdi, con il profilo **e** senza; un test a `gpuDamage`
  spento (audit A9);
- rilascio→esatto ≤ 200 ms; job di scena p95 ≤ 33 ms; segmento p95 ≤ 16,7 ms a 64 tile;
- memoria GPU a fine corsa ≤ budget dichiarato; nessuna perdita del device in un'ora di uso;
- fallback **per refresh**, con il motivo visibile (O8), mai definitivo salvo device perso;
- almeno una corsa sul PC dell'utente e una su una GPU integrata.

---

## 7. Criteri di accettazione

| Metrica | Oggi | Bersaglio |
|---|---|---|
| Rilascio→esatto, eraser / drag layer 22 | 799 / 707 ms (da rimisurare) | ≤ 200 ms |
| Job di scena (`ms` + `snapshotMs`) | p50 31 / p90 54 ms, mescolati | p95 ≤ 33 ms |
| Segmento a 64 tile | non misurato | p95 ≤ 16,7 ms, tempo piatto con le tile |
| Pagine allocate a fine bench | 8192 (2 GiB) | ≤ 2048 |
| Select Subject 24 MP, composito | 96 MB | ≤ 4 MB |
| Sessioni rimaste sulla CPU dopo un fuori budget | tutte | nessuna |
| Ogni confronto | una corsa | A/B alternato; regressione = +15 % **e** +1 ms sul p50 |

---

## 8. Registro delle affermazioni

| # | Affermazione | Cert. | Evidenza |
|---|---|---|---|
| 1 | Profilo GPU+wasm spento per default | **C** | `core/flags.ts` |
| 2 | Le misure del motore precedono il worktree | **C** | audit, intestazione |
| 3 | `test:gpu` non esegue più `gpu-styled-blend-regression` | **C** | `git diff package.json` |
| 4 | `ms` esclude lo snapshot; percentili senza `ms`; 24 voci esportate su 64 | **C** | `engineClient.ts:91,93,207,229,249` |
| 5 | Con il grafo, l'atlante conta le superfici intere di tutti i layer | **C** | `compositor.ts:322,332-333`; `engineRuntime.ts:100` |
| 6 | Questa è la causa principale dei 2 GiB | **P** | R0.5 |
| 7 | Dentro un frame i `flush()` non limitano i submit in volo | **C** | `compositor.ts:345,365` |
| 8 | Questo pesa sul picco di 2,9 GB | **P** | memoria del fork (staging high-water); da misurare |
| 9 | Nodi oltre `gpuNodeMb` → eccezione → `fail()` → CPU per la sessione | **C** | `graph.ts:177`; `engineClient.ts:256,108-110` |
| 10 | Le tile di un commit viaggiano due volte senza `wasmPaint` | **C** sul codice, **V** sul costo | `engineClient.ts:141,183`; `engineRuntime.ts:118` |
| 11 | Il tratto live costruisce canvas e bitmap per ogni tile toccata | **C** | `engineRuntime.ts:66-95` |
| 12 | Il costo del segmento cresce con le tile toccate | **P** | R0.7 |
| 13 | Un job in volo, attesa sulla GPU a fine frame | **C** | `engineClient.ts:196-198`; `engineRuntime.ts:48-51`; `compositor.ts:616,626` |
| 14 | Pool di compressione spento pesa sul job | **V** | R1.6 |
| 15 | Build wasm senza `+simd128` | **C** | `build.mjs:28` |
| 16 | P03, P10 aperti; P01, P05, P06, P08 chiusi | **C** | §O7 |
| 17 | PhotoCraft: al massimo due batch in volo, nessuna attesa per frame | **C** | `crates/gpu/src/batch.rs` @ `7ac7b8b` |
| 18 | PhotoCraft: timestamp ai confini dei pass catturano il 70–78 %, scartati; su wasm nessun `gpu_ms` | **M** (loro) | commit `5c7c8479` |
| 19 | PhotoCraft: cache del prefisso a blocchi di griglia, non a rettangoli di danno | **C** | `prefix.rs`; commit `a8ad82dd` |
| 20 | PhotoCraft: prestito dalla quota effetti, P60 707→70 ms | **M** (loro) | commit `336c419f` |
| 21 | PhotoCraft: OOM abbassa il budget invece di spegnere la GPU per la sessione | **C** | `health.rs`, `doc_textures.rs`, commit `ebd3c122` |
| 22 | PhotoCraft: niente SIMD, niente thread nel wasm | **C** | grep su `crates/`; `Cargo.toml` di `raster`, `compose`, `gpu` |
| 23 | Spill, scratch, `mips.rs`, `mip_view.rs` e "pagine per zoom" non sono mai stati upstream | **C** | nessuna storia in upstream; nel fork aggiunti da `rob126` in `8c0d36bc`, `8c354502`, `9b99566a`, `77263933` |
| 24 | L'ordine R0→R3 è giusto | **P** | R0 esiste per smentirlo |

---

## 9. Cosa è cambiato rispetto alle stesure precedenti

### Correzioni su PhotoCraft (prima stesura)

| Prima stesura | Realtà | Evidenza |
|---|---|---|
| §4.8: "hanno **rimosso** il tier RAM→LZ4→disco (`spill.rs`, `scratch_file.rs`)" e "il file è la sorgente" sarebbe una loro scelta nuova | Upstream **non ha mai avuto** spill né scratch: erano **nostri**, portati da Fotox nel fork (`8c0d36bc`, 5/10). Il confronto fork→upstream ha letto le nostre aggiunte come loro rimozioni. Che upstream legga le tile dal bundle resta vero, ma non è una correzione di rotta | `git log` in upstream: nessun commit su quei file |
| §6: "`mips.rs` è stato rimosso" e la frase sulle "pagine per livello di display" era il loro disegno vecchio | Anche questo era **nostro**: `mips.rs` in `8c354502`, la frase in `77263933` (*"per-zoom layer pages"*, 10/10). Upstream ha sempre tenuto i mip nel display | idem |
| "WebAssembly uses the same scalar kernels" come scelta generale | Detto per la sola distanza di selezione | `docs/selection-distance-performance.md:11` |
| Timestamp query come sostituto diretto dell'attesa | Nel browser solo timestamp ai confini dei pass, che loro hanno misurato al 70–78 % e scartato | commit `5c7c8479` |

La lezione di metodo: **un fork non è l'upstream**. Prima di confrontare due versioni di un
progetto, verificare chi ha scritto cosa (`git log --diff-filter=A`).

### Lezioni aggiunte in questa stesura

Al massimo due batch in volo (O4); prestito fra budget e regola dei tre ottavi (O2); OOM che
abbassa il budget invece di spegnere la GPU (O8, nuovo); cache del prefisso a blocchi e il motivo
per cui le voci a rettangolo falliscono (O1); composti tenuti per undo/redo (O1); bench del tratto
e stroke buffer (O3); letture senza allocare il pixel di default (O3); `Interrupt` e budget di
cancellazione (O5); proxy, aree uniformi e ridisegno a blocchi (O7); disciplina di misura (§3);
test della legge e cache che non ci stanno (§5).

### Rimasto dalla seconda stesura

La premessa sui default, H1–H6, O1–O3, O5–O7 con le loro evidenze, il piano in round.

---

## 10. Domande aperte

1. **Il profilo GPU+wasm è il prodotto?** Se sì, R3 è l'obiettivo; se no, si riparte da O7.
2. **Dove vanno gli 800 ms del rilascio?** R0.6.
3. **I 12,9 ms del segmento sono una regressione rispetto ai 5,8?** R0.4.
4. **Tratto live: strada A o B?** R0.7.
5. **Quale profilo attivano i flag salvati sul PC dell'utente?**

---

## Appendice · Come rigenerare le affermazioni

```powershell
# default dei flag e gate tolto
Select-String -Path src\core\flags.ts -Pattern "gpuEngine|wasmStore|wasmGpuEngine|wasmPaint|wasmPumpWorkers"
git diff package.json

# SIMD assente nel wasm spedito
$b=[System.IO.File]::ReadAllBytes('src\core\tiles\fx\fx_tiles.wasm')
[System.Text.Encoding]::ASCII.GetString($b).Contains('simd128')   # atteso: False

# atlante e nodi
Select-String -Path src\gpu\compositor.ts -Pattern "const whole = !!graph|workingPages"
Select-String -Path src\gpu\graph.ts -Pattern "exceed gpuNodeMb"
```

PhotoCraft (clone blob-less, fuori dai repo):

```powershell
git clone --filter=blob:none https://github.com/storytold/photocraft.git E:\pc-review
git -C E:\pc-review log -1 --format=%h                          # 7ac7b8b1
git -C E:\pc-review log --format="%h %s" -- crates/raster/src/spill.rs   # vuoto: mai esistito
git -C E:\pc-review show -s a8ad82dd 5c7c8479 336c419f 0edfe05f 05246233 ebd3c122
```

Chi ha aggiunto spill, mip e pagine per zoom (fork locale):

```powershell
git -C C:\Users\39389\Documents\XuanZhi9\photocraft log --diff-filter=A --format="%h %an %s" -- crates/raster/src/spill.rs crates/raster/src/mips.rs crates/compose/src/mip_view.rs
```

Bench sul profilo, a coppie alternate con il codice di confronto:

```powershell
node scripts/bench/drag.mjs <repo>\stress-output\lossy-stress-4096-layers-4096px-seed20261014.lossy --perf=wasmStore,gpuEngine,wasmGpuEngine --profile
```

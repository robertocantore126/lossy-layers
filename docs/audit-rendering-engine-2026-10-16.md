# Lossy Layers — audit del rendering engine

Data: 16 ottobre 2026. Checkout: `C:\Users\39389\Desktop\lossy-layers`.
HEAD di riferimento: `f4c2ffd`, con numerose modifiche locali preesistenti. L'oggetto della lettura è il worktree, non il solo commit. Le righe riportate si riferiscono a questa lettura e possono cambiare.

## Esito e limiti dell'evidenza

Il sorgente conferma che il renderer CPU abilita la bozza degli effetti quando la scala effettiva è inferiore a 1, anche in una composizione richiesta come completa. Conferma inoltre percorsi di composizione e campionamento diversi fra CPU locale, worker, GPU e vista Compressed. Questi sono candidati concreti per la perdita di fedeltà, ma non è stata riprodotta in questa analisi la degradazione sul documento dell'utente.

L'audit individua anche rischi di memoria, invalidazione e latenza indipendenti dallo zoom: mappe storiche non ripulite, snapshot preparati prima della disponibilità dei worker, cache con budget morbidi e lavoro di scansione della scena sul main thread.

**Non sono stati modificati file di produzione, applicati fix, eseguiti nuovi test o raccolti benchmark/screenshot. È stato creato soltanto questo report.** Non vengono dichiarati bug runtime confermati sulla base di una semplice lettura. L'audit copre i sottosistemi elencati sotto; non certifica l'assenza di altri difetti nei singoli strumenti, filtri, codec, formati di progetto o driver GPU.

Terminologia:

- **Confermato dal codice**: il comportamento o la struttura indicati sono leggibili direttamente. Non significa automaticamente che provochino il sintomo riferito.
- **Molto probabile**: il percorso presenta un nesso causale concreto, ma manca una riproduzione.
- **Ipotesi da verificare**: la causa richiede un esperimento; non viene presentata come difetto dimostrato.

Non attribuisco al motore di Photoshop o Photopea un'implementazione interna specifica. Questo report riguarda Lossy Layers e usa un rendering di riferimento locale per valutare la fedeltà.

## 1. Inventario del motore e flusso reale

| Sottosistema | File e funzioni principali | Responsabilità |
| --- | --- | --- |
| Camera, zoom, pan, presentazione | `src/ui/viewport.ts`: `setZoom`, `zoomBy`, `handleZoomWheel`, `applyZoom`, `viewRect`, `paintScreen`, `paintCells`, `showClean`, `showGPU` | Converte camera e dimensioni CSS in rettangolo documento e scala fisica; ridisegna i canvas visibili. |
| Scheduling applicativo | `src/ui/app.ts`: inizializzazione listener, `refresh`, `flushFrame`, `renderNow`, `renderGPU`, `encode` | Coalescing frame rapidi, frame completi immediati, tentativo GPU e preview compressa. |
| Composizione CPU | `src/core/compositor.ts`: `signature`, `composite`, `compositeView`, `dirtyRegion`, `plan`, `indexChildren`, `drawChildren` | Piano di composizione, danno regionale, gerarchia, clipping, maschere, regolazioni e blending. |
| Cache di composizione | `src/core/compositor.ts`: `TileCache`, `drawUnitCached`, `cacheableUnit`, `confinedGroup` | Validità a tile da 64 pixel su canvas di cache; cache below/group e unità top-level. |
| Worker della vista | `src/core/viewWorker.ts`: `ViewWorkerClient.draw`, `snapshot`, `pump`, `reuseLevel`, `keep`, `purge`; `src/core/view.worker.ts` | Scene incrementali, trasferimento superfici, composizione serializzata fuori dal main thread e riuso dei frame. |
| Stili | `src/effects/style.ts`: `scaleStyle`; `src/core/compositor.ts`: `styled`, `drawStyled`; `src/effects/render.ts`: `renderStyle` | Ridimensionamento parametri, mappe degli effetti, modalità bozza e cache. |
| Worker degli stili | `src/effects/asyncStyle.ts`: `AsyncStyleCache.get`, `notify`, `trim`; `src/effects/style.worker.ts`; `src/core/workerPool.ts` | Snapshot e calcolo asincrono degli effetti con pool condiviso. |
| Mipmap CPU | `src/core/mips.ts`: `mipFor`, `trim`, `purgeMips` | Proxy asincroni a potenze di due, prodotti con `resizeQuality: 'high'`. |
| Raster tiled | `src/core/tiles/surface.ts`: `TiledSurface.ready`, `draw`, `materialize`, `commit`; `src/core/tiles/residency.ts`: `ensureHot`, `evictNow`, `spillWarm` | Pixel sparsi, COW, ricaricamento, raster materializzati e migrazione hot/warm/cold. |
| GPU | `src/gpu/compositor.ts`: shader, `supports`, `render`; `src/gpu/pages.ts`: `Pages.begin`, `page`, `destroy` | Campionamento layer tiled, blending, gruppi supportati, atlas e canvas WebGPU. |
| Vista Compressed | `src/pipeline/cellCache.ts`: `update`, `pump`, `draw`, `trim`; `src/pipeline/crunch.ts`: `encodeCell`; `app.ts`: `cellSource` | Codifica celle da 512 pixel, priorità al visibile e fallback Clean. |
| Memoria e undo | `src/core/history.ts`: `capture`, `retain`, `trim`, `apply`, `clear`; `src/core/budget.ts`; `src/core/memory.ts` | Snapshot COW, budget per categoria e contatori stimati. |
| Diagnostica | `src/core/trace.ts`; `src/ui/diagnostics.ts`; `Compositor.diagnostics`, `ViewWorkerClient.stats` | Trace dei frame e dei worker, metadati della vista e contatori. |

### Flusso di una variazione di zoom

1. `Viewport.setZoom/zoomBy` aggiorna la camera e chiama `applyZoom()` (`viewport.ts:261–285,378–405`).
2. `paintScreen()` invoca il renderer registrato dall'applicazione (`viewport.ts:361–373`; `app.ts:335–339`).
3. `viewRect()` fornisce `scale = docScale() * devicePixelRatio` (`viewport.ts:355–359`).
4. `compositeView()` sceglie worker, fallback temporaneo da `doc.preview` o renderer locale (`compositor.ts:735–810`). Il worker della vista è previsto per almeno 1024 layer, se disponibile e abilitato; gli stili asincroni locali possono intervenire già da 256 layer.
5. Nel renderer locale, livelli e stili vengono trasformati nello spazio della vista prima della composizione. In quel renderer viene applicata la condizione `view.scale < 1` per gli effetti in bozza.
6. Il canvas CPU è presentato con dimensioni CSS corrispondenti alla camera. Dopo una variazione della vista, l'applicazione tenta anche un frame GPU con timer di 150 ms (`app.ts:345–348,808–817`). Se compatibile e attuale, quel canvas diventa visibile.
7. In modalità Compressed, `paintCells()` e `CellCache.draw()` presentano la base e le celle codificate: è un percorso distinto da Clean.

### Invarianti da distinguere

- **Zoom nominale e scala effettiva sono diversi.** A DPR 2, il 50% nominale produce `view.scale = 1`; il 25% produce `.5`. Non è corretto dire che la riga di `fxDraft` si attiva sempre sotto il 100% indicato dall'interfaccia.
- `fast`, `fxDraft`, worker `current`, worker `idle` e qualità rispetto al documento sono concetti distinti.
- `viewSettled()` (`compositor.ts:381–384`) controlla principalmente il completamento del worker della vista. Per i percorsi che non richiedono quel worker può restituire subito `true`; non verifica tutti gli stili asincroni né la qualità del filtro.
- Un rendering è già incrementale: esistono danno regionale, cache below/group, unità, delta di scena e riuso del pan. Non è corretto descrivere l'intero motore come un full redraw incondizionato.

## 2. Problemi e rischi ordinati per impatto

La gravità è riferita all'impatto possibile se il problema viene riprodotto. Non è una certificazione di frequenza. Non emerge dalla sola lettura un difetto da classificare come critico con perdita dati dimostrata.

### R01 — Effetti in bozza anche a vista ferma e scala ridotta

- **Stato:** confermato dal codice; contributo al sintomo molto probabile per gli effetti, non misurato.
- **Gravità / categoria:** alto / correttezza.
- **Riferimenti:** `compositor.ts:785–810`, in particolare riga 790; `styled()` circa 1842–1880; `drawStyled()` circa 1791–1801; `effects/render.ts:394–407`.
- **Sintomo:** ombre, bordi e texture possono restare meno fedeli anche dopo la fine del movimento.
- **Causa:** `renderer.fxDraft = view.scale < 1 || this.fxDraft`. Per gli effetti sincroni, il budget draft può scendere sotto quello della vista finale; `renderStyle()` lo converte in una risoluzione ridotta (`res`). Il percorso asincrono imposta anch'esso un limite quando draft è attivo.
- **Prova necessaria:** confronto A/B con cache nuove e `fxDraft=false` nel solo harness; log di `limit`, `res`, dimensioni delle mappe e flag final/draft.
- **Rischio:** la vista dichiarata pronta rimane una bozza; giudizi errati sull'effetto e differenza con export.
- **Patch candidata, non implementata:** solo se l'A/B conferma il nesso, separare il flag di interazione dalla scala e richiedere il passaggio finale a riposo. Verificare prima R02 e l'invalidazione del frame.

### R02 — Budget di qualità escluso dalla chiave della cache asincrona degli stili

- **Stato:** omissione confermata dal codice; risultato stale al cambio di qualità da riprodurre.
- **Gravità / categoria:** alto / correttezza, cache.
- **Riferimenti:** `compositor.ts:1794–1799`, `stylePixelKey()` circa 1179–1183; `effects/asyncStyle.ts:37–48` (`get`).
- **Sintomo:** una successiva richiesta a qualità maggiore può riusare il risultato calcolato con il budget precedente.
- **Causa:** `limit` è passato separatamente, mentre `AsyncStyleCache.get()` considera hit l'uguaglianza della chiave ricevuta. Tale chiave non contiene esplicitamente `limit` o il livello di qualità. `l.scale` e altre revisioni sono presenti: non ogni zoom o modifica produce quindi un hit errato.
- **Prova necessaria:** chiedere due volte lo stesso layer/stile/scala/contenuto, prima con limite piccolo e poi grande; controllare se il secondo accesso ricostruisce l'effetto e confrontare con cache nuova. Riprodurre poi fast→full nel percorso applicativo.
- **Rischio:** una modifica a `fxDraft` da sola potrebbe non ripristinare la qualità.
- **Patch candidata:** includere la qualità richiesta nella chiave o registrare la qualità del risultato e consentire il riuso solo quando sufficiente; accompagnare con invalidazione/nuovo frame appropriati.

### R03 — Campionamento GPU non adeguato alla forte riduzione

- **Stato:** struttura del campionamento confermata; artefatto visivo da riprodurre.
- **Gravità / categoria:** alto / correttezza.
- **Riferimenti:** shader in `gpu/compositor.ts:22–32,49–50`; `supports/render` circa 91–106; `app.ts:808–817`.
- **Sintomo:** texture, scacchiere o linee fini sfarfallano, diventano troppo contrastate o spariscono quando compare la vista GPU dopo lo zoom.
- **Causa:** `pixels(q)` interpola quattro texel vicini; il footprint non cresce al diminuire dello zoom. Questo non equivale a filtrare, per esempio, un'area 4×4 a scala .25. Il dettaglio può aliasare.
- **Prova necessaria:** CPU/GPU a scala .25/.5 su scacchiera 1 px, righe e fotografie; registrare quale canvas è mostrato. Usare documenti compatibili: gli stili attivi e le maschere di gruppo escludono questo percorso.
- **Rischio:** due viste ferme dello stesso documento cambiano aspetto in base al backend.
- **Patch candidata:** se confermato, limitare temporaneamente l'uso della vista GPU alle scale con qualità validata; valutare poi un filtro di minificazione/mipmap adeguato. Non modificare il blending per mascherare il difetto.

### R04 — Composizione ridotta non necessariamente equivalente al riferimento

- **Stato:** ordine delle operazioni confermato; rilevanza degli scarti da misurare.
- **Gravità / categoria:** alto / correttezza; scelta architetturale con rischio, non bug automatico.
- **Riferimenti:** `compositor.ts:802–810`; `effects/style.ts:358–378`; `compositor.ts:1540–1598,1791–1880`.
- **Sintomo:** dettagli, maschere, gruppi e regolazioni cambiano rispetto alla riduzione della composizione a scala 1.
- **Causa:** il motore compone elementi trasformati nello spazio della vista. Riduzione, operazioni non lineari, clipping ed effetti non sono in generale commutativi. Alcuni effetti pixel conservano lavoro sullo spazio sorgente: non è corretto dire che ogni operazione venga sempre calcolata solo sui pixel ridotti.
- **Prova necessaria:** riferimento a scala 1 ridotto dopo; confrontarlo con composizione ridotta senza draft. Separare normal blend, maschere, clipping, gruppi isolati/pass-through, regolazioni ed effetti.
- **Rischio:** preview/export diversi anche dopo il completamento di tutte le richieste.
- **Patch candidata:** solo dopo aver isolato una classe di operazioni, usare un percorso accurato o sovracampionamento per quella classe/regione. Nessuna riscrittura globale giustificata per ora.

### R05 — Stato “ready” non rappresenta una convergenza di qualità completa

- **Stato:** confermato dal codice; assenza di convergenza visiva specifica da misurare.
- **Gravità / categoria:** alto / correttezza, reattività.
- **Riferimenti:** `compositor.ts:381–384,790`; `app.ts:317–339,345–348`; `viewWorker.ts:193–230`.
- **Sintomo:** l'interfaccia dice “View ready” ma la vista è draft, oppure ci sono ancora stili da completare.
- **Causa:** completamento del job, qualità e completamento di altri sottosistemi non hanno una singola condizione comune. I listener di mip/tile/view/style richiedono `refresh(true)`; il timer di camera visibile in app tenta la GPU, non costituisce un generico passaggio CPU finale di qualità. Il worker attende 250 ms per stabilizzare la camera, ma renderizza comunque tramite la condizione di R01.
- **Prova necessaria:** timeline camera-stop → worker idle → stili pending=0 → ultimo frame; registrare qualità richiesta e prodotta.
- **Rischio:** i test che attendono soltanto `viewSettled()` possono passare senza aver verificato la qualità finale.
- **Patch candidata:** definire il completamento diagnostico con le condizioni realmente necessarie e aggiungere un solo passaggio finale se la prova mostra che manca. Evitare un render loop periodico.

### R06 — Snapshot degli effetti creati prima di ottenere un worker

- **Stato:** confermato dal codice; pressione di memoria/latency da misurare.
- **Gravità / categoria:** alto / memoria, reattività.
- **Riferimenti:** `effects/asyncStyle.ts:49–64`; `core/workerPool.ts:7–8,24–42`.
- **Sintomo:** picchi di memoria e ritardo di convergenza quando molti layer richiedono contemporaneamente stili.
- **Causa:** `createImageBitmap(...)` viene avviato prima di `pool.run()`. Il pool limita i worker concorrenti ma non la lista `waiting`; job accodati possono quindi trattenere snapshot già creati. L'acquisizione differita del pool non limita queste catture anticipate.
- **Prova necessaria:** 256/1024 layer styled; contare snapshot vivi, job waiting/pending, byte delle bitmap e tempo fino al completamento. Ripetere invalidazioni rapide prima che la coda finisca.
- **Rischio:** memoria duplicata e lavoro già obsoleto che rallenta quello attuale.
- **Patch candidata:** introdurre un limite agli snapshot pendenti mantenendo il requisito di catturare buffer riutilizzabili prima che vengano sovrascritti. Spostare semplicemente la cattura nel builder può rompere tale requisito: prima verificarne l'ownership.

### R07 — Worker della vista materializza superfici potenzialmente molto grandi

- **Stato:** confermato dal codice; impatto dipendente dal documento.
- **Gravità / categoria:** alto / memoria, performance.
- **Riferimenti:** `viewWorker.ts:156–185`; `view.worker.ts:19–29`; `tiles/surface.ts:160–170`.
- **Sintomo:** apertura/primo frame costosi, duplicazione di raster e possibili fallback sui layer enormi.
- **Causa:** il client materializza il bounding box di contenuto tiled da trasferire; il worker crea un canvas con `surface.width/height`, anche se riceve un crop. Il limite di `materialize()` a 16384 pixel per lato può inoltre far fallire il percorso per contenuto esteso.
- **Prova necessaria:** un singolo layer sparse grande con bounding box ampio, poi molti layer; registrare dimensioni sorgente/crop, byte materializzati, snapshot ms ed errori. Non confondere il costo col numero di pixel visibili.
- **Rischio:** memoria proporzionale alle superfici sorgenti anziché alla sola vista; worker disabilitato dopo errore e ricaduta sul main thread.
- **Patch candidata:** correggere il caso riprodotto mantenendo origine e dimensioni logiche del crop; valutare trasferimenti regionali solo se dimostrato necessario. Non introdurre in anticipo un nuovo engine tiled nel worker.

### R08 — Mappe storiche di superfici e stili non ripulite

- **Stato:** confermato dal codice; crescita nel tempo da misurare.
- **Gravità / categoria:** medio / memoria.
- **Riferimenti:** `viewWorker.ts:42,142,160–163`; `view.worker.ts:11,23–25,28–31`.
- **Sintomo:** heap crescente dopo molte versioni dei pixel, cambi stile o cambi documento.
- **Causa:** `surfaceIds` conserva stringhe di identità storiche e non viene svuotata in `purge()`. Nel worker `styles` aggiunge gli stili per `styleId`, mentre la pulizia della scena e dei pixel non ripulisce quella mappa. Non significa che siano trattenuti tutti i vecchi raster: la mappa `pixels` viene invece potata.
- **Prova necessaria:** migliaia di versioni e sostituzioni di stile; misurare cardinalità delle due mappe e retained objects dopo GC controllato.
- **Rischio:** crescita cumulativa dei metadati/stili nelle sessioni lunghe.
- **Patch candidata:** eliminare le identità non più necessarie o resettarle quando il protocollo viene reinizializzato; potare gli stili rispetto alla scena viva.

### R09 — Cache di unità con canvas intero e budget fisso per renderer

- **Stato:** confermato dal codice; thrashing da misurare.
- **Gravità / categoria:** medio, potenzialmente alto su viste grandi / memoria, performance.
- **Riferimenti:** `compositor.ts:120–143,1484–1528`.
- **Sintomo:** memoria o ricostruzioni elevate con molte unità, zoom/canvas grandi.
- **Causa:** la validità è a tile, ma ogni cache alloca un canvas delle dimensioni del documento trasformato. Il budget è fisso a 96 MiB per istanza; l'evizione conserva almeno una entry, anche se supera il limite. Renderer diversi possono avere cache separate.
- **Prova necessaria:** registrare dimensioni e byte delle cache, evizioni e ricostruzioni per frame con poche unità enormi e molte unità piccole.
- **Rischio:** budget complessivo superato o oscillazione fra ricostruzioni di cache.
- **Patch candidata:** se il costo è confermato, non ammettere entry sproporzionate e collegare il budget a quello dell'applicazione. Cache regionali solo se la modifica minima non basta.

### R10 — Budget degli effetti morbidi e invalidazioni ampie

- **Stato:** confermato dal codice; frequenza/costo da misurare.
- **Gravità / categoria:** medio / memoria, performance.
- **Riferimenti:** `compositor.ts:437–450,1179–1183`; `effects/asyncStyle.ts:79–86`; `core/budget.ts:3–12`.
- **Sintomo:** molti effetti attivi superano il budget; modifiche locali causano ricalcoli di effetti non toccati.
- **Causa:** `trimFx()` protegge gli effetti usati nel frame corrente; il budget non è quindi un tetto assoluto. `stylePixelKey()` include `this.epoch()`, con possibile invalidazione ampia al cambio epoch. Il percorso worker ha strategie proprie: non si può attribuire questo costo a tutti i backend senza misurarlo.
- **Prova necessaria:** scrittura mirata su un layer, conteggio hit/miss e byte per gli altri effetti; distinguere epoch globale, versioni del contenuto e token asincroni.
- **Rischio:** frame costosi e memoria maggiore della quota dichiarata.
- **Patch candidata:** eliminare dipendenze globali soltanto quando le revisioni locali coprono tutti gli input; non indebolire la correttezza delle chiavi per aumentare gli hit.

### R11 — Metadati della scena e zoom possono consumare il main thread

- **Stato:** scansioni e scheduling confermati; collo di bottiglia da misurare.
- **Gravità / categoria:** medio / performance, reattività.
- **Riferimenti:** `compositor.ts:549–560,735–810,1163–1189`; `viewWorker.ts:156–174`; `viewport.ts:306–324`; `app.ts:762–790`.
- **Sintomo:** zoom o frame con migliaia di layer restano lenti anche se i pixel sono composti nel worker.
- **Causa:** costruzione di firme, array trasformati, indici e confronto di metadati percorrono la scena. Il pan wheel viene accumulato in rAF, mentre la wheel di zoom chiama direttamente `zoomBy()` per evento. `refresh(false)` è inoltre immediato per scelta del contratto applicativo.
- **Prova necessaria:** trace input-to-display e durata separata di callback wheel, firma, snapshot, composizione e layout. Misurare p50/p95/worst su drag, pennello, gomma, pan e zoom.
- **Rischio:** worker veloce ma interfaccia bloccata dal lavoro preparatorio.
- **Patch candidata:** coalescing del solo percorso dimostrato ridondante, preservando posizione di ancoraggio e ultimo evento; indici incrementali soltanto dove il trace li giustifica.

### R12 — Una richiesta worker obsoleta già partita non è interrotta

- **Stato:** confermato dal codice; latenza aggiuntiva da misurare.
- **Gravità / categoria:** medio / reattività.
- **Riferimenti:** `viewWorker.ts:193–230`; `view.worker.ts:14–43`.
- **Sintomo:** dopo interazioni rapide il frame richiesto aspetta un job precedente ormai inutile.
- **Causa:** il client serializza le richieste e converge a `wanted`, con controlli di revisione durante lo snapshot. Un job di composizione già inviato però termina prima di servire quello successivo. Non è una coda illimitata di frame: il client mantiene la richiesta desiderata più recente.
- **Prova necessaria:** timestamp enqueue/send/start/end/adopt con ID camera e contenuto; misurare tempo speso in risultati superati.
- **Rischio:** latenza di convergenza dominata dal job vecchio.
- **Patch candidata:** migliorare prima il coalescing se il trace mostra richieste evitabili; cancellazione o riavvio del worker solo se il costo di ricostruzione della scena è inferiore al ritardo evitato.

### R13 — Ridisegno tiled con arrotondamento indipendente dei bordi

- **Stato:** confermato dal codice; distorsione/giunzioni residue da verificare.
- **Gravità / categoria:** medio / correttezza.
- **Riferimenti:** `tiles/surface.ts:134–158`.
- **Sintomo:** texture o linee cambiano ai bordi dei tile, soprattutto a zoom frazionario o durante il pan.
- **Causa:** `draw()` arrotonda i bordi interni per evitare giunzioni scure, con possibile variazione del footprint di campionamento dei singoli tile. È una compensazione esplicita, non prova automatica di errore.
- **Prova necessaria:** stessa immagine come canvas unico e tiled, a 33%, 25%, origini frazionarie e DPR diversi; confronto delle strisce attorno ai confini.
- **Rischio:** qualità dipendente dalla suddivisione in tile.
- **Patch candidata:** cambiare solo il campionamento dei bordi che fallisce il confronto; conservare il test delle giunzioni scure che l'arrotondamento intende evitare.

### R14 — Atlas GPU limitato ai tile sorgente richiesti, non ai pixel di output

- **Stato:** confermato dal codice; limite protettivo, non errore di pixel dimostrato.
- **Gravità / categoria:** medio / performance, architettura.
- **Riferimenti:** `gpu/pages.ts:13–21`; `gpu/compositor.ts:103–110,187–188`.
- **Sintomo:** su viste d'insieme o molti layer la GPU rinuncia al rendering nonostante un canvas di output piccolo.
- **Causa:** la capacità è al massimo 256 pagine; `Pages.begin()` rifiuta un insieme di tile unici superiore alla capacità. Il render raccoglie i tile sorgente dei layer visibili e intercettati dal rettangolo della vista.
- **Prova necessaria:** contare tile richiesti, capacità, `lastError`, fallback e tempo CPU; provare molti layer e documento grande a fit.
- **Rischio:** accelerazione assente sui carichi per cui sarebbe più utile, con cambio di backend e latenza.
- **Patch candidata:** rendere il fallback osservabile nella diagnosi; valutare batching solo dopo aver verificato memoria e parità del blending. Non rimuovere il controllo di capacità.

### R15 — Errori e risultati delle celle Compressed possono attraversare generazioni diverse

- **Stato:** ipotesi concreta da riprodurre; le protezioni principali sono presenti.
- **Gravità / categoria:** medio / correttezza, affidabilità.
- **Riferimenti:** `pipeline/cellCache.ts:41–60,77–104,111–120`.
- **Sintomo:** celle vecchie visibili per un intervallo, oppure una cella resta sul fallback Clean dopo cambio documento/settings durante un encode fallito.
- **Causa:** la soft invalidation ammette esplicitamente risultati una versione indietro; `draw()` presenta anche entry non valide mentre attende il rifacimento. Il catch aggiunge `job.index` a `failed` senza verificare la generazione che ha originato l'errore. Un errore tardivo potrebbe quindi segnare fallita una cella della nuova generazione. Il percorso normale scarta invece bitmap di generazioni obsolete.
- **Prova necessaria:** codec controllato che ritarda e poi fallisce; cambiare documento o parametri durante il job; verificare `failed`, nuovo encode e contenuto mostrato. Confrontare sempre Clean separatamente.
- **Rischio:** fallback persistente e preview mista; non implica modifica dei pixel del documento.
- **Patch candidata:** se riprodotto, applicare il controllo di generazione anche agli errori e definire esplicitamente quali vecchie entry siano ammesse come fallback.

## 3. Elementi positivi e ipotesi non confermate

### Protezioni effettivamente presenti

- Frame rapidi applicativi coalesciati in un rAF; richieste complete hanno priorità.
- Delta della scena nel worker: non vengono ritrasferiti tutti i pixel a ogni pan o drag.
- Controlli di revisione durante snapshot e di generazione dopo risposta; `purge()` termina il worker.
- Chiusura esplicita di molte bitmap trasferite, sostituite o obsolete; livelli overview limitati a tre.
- Cache mip con WeakRef del proprietario e chiusura delle bitmap espulse.
- COW nella history, limite stati e budget; non emerge una history incondizionatamente illimitata. Viene conservato almeno uno stato undo, quindi il budget resta morbido.
- Deduplicazione `ensureHot` e pin dei tile; gli errori di compressione mantengono i pixel hot autorevoli.
- GPU con controlli di revisione/camera prima della presentazione e rifiuto di documenti non supportati.
- L'export e le celle compresse hanno percorsi regionali/band: non dipendono soltanto dalla miniatura mostrata a schermo.

### Da non presentare come conclusioni

1. **DPR errato:** non dimostrato; il codice lo include esplicitamente. Da verificare su cambio monitor/browser zoom e rapporti canvas/CSS.
2. **Miniatura permanentemente bloccata:** il fallback è reale, ma non è stata osservata una mancata sostituzione a worker completato.
3. **Render loop infinito:** non individuato. I listener richiedono nuovi frame, ma esistono coalescing e chiavi di riuso; serve una trace a documento immobile.
4. **Race che corrompe il documento:** nessuna dimostrata. Preview stale non equivale a pixel salvati sbagliati.
5. **Leak generale di canvas/texture/listener:** le mappe di R08 sono specifiche; un leak dell'intera applicazione richiede heap snapshot e ciclo di apertura/chiusura. L'assenza di un dispose generale non dimostra un leak se l'app vive una sola volta.
6. **Budget globale rispettato:** non dimostrato. Quote indipendenti, cache per renderer, superfici worker e oggetti GPU possono coesistere. I contatori sono stime, non RSS o misura completa della memoria GPU.
7. **Il vecchio difetto di padding clipped è ancora presente:** non affermabile. `drawChildren()` corrente seleziona i follower nella closure eseguita dopo l'espansione regionale; contiene inoltre guardie per Pass Through con clipping. L'handoff descrive una revisione precedente. La regressione esistente va rieseguita sul worktree attuale, non riportata automaticamente come ancora rossa.
8. **La vista full-resolution è una verità assoluta:** è un utile riferimento interno, ma potrebbe condividere errori di blending/effetti. Per i casi elementari serve anche un risultato analitico o fixture nota.

## 4. Piano diagnostico minimo

### Matrice di fixture

| Fixture | Contenuto | Isola |
| --- | --- | --- |
| F1 | Linee 1 px, scacchiera 1 px, texture periodica, alpha | Filtro CPU/GPU e DPR. |
| F2 | Ombra, stroke, glow, pattern e maschera su pochi layer | Draft, risoluzione mappe, ordine di composizione. |
| F3 | Gruppi isolati/Pass Through, clipping e regolazione | Parità di composizione e invalidazione regionale. |
| F4 | Stessi elementi con 255/256 e 1023/1024 layer totali | Cambio di percorso stili/view worker; registrare anche il numero reale di layer nella scena inviata. |
| F5 | Layer sparse grandi con contenuto vicino/lontano | Materializzazione, memoria e trasferimenti worker. |
| F6 | Codec ritardato/fallente controllato | Celle obsolete, generazioni e recovery. |

Usare Clean come primo riferimento. Ripetere Compressed separatamente con codec, parametri e numero di passaggi espliciti.

### Esperimento centrale sulla fedeltà

Per F1–F3 produrre, alle stesse dimensioni fisiche:

1. A: vista corrente a scala ridotta.
2. B: vista ridotta con draft disattivato nel solo harness e cache ricostruite.
3. C: composizione a scala 1, ridotta successivamente con filtro esplicito.
4. D: stesso caso con GPU abilitata e confermata visibile, quando supportato.

Confrontare A→B per la bozza; B→C per gli altri effetti della composizione ridotta; CPU→D per il backend GPU. Acquisire immagini affiancate e mappa delle differenze con errore medio, massimo e percentuale di pixel oltre soglia. Scegliere e dichiarare la tolleranza per caso, senza trattare una differenza numerica minima come un difetto visibile.

### Cache e interazioni

- Zoom fissi 100/50/25/33%, DPR 1 e 2, origine intera e frazionaria.
- Cache fredde e calde; `25% → 100% → 25%`; stessa camera raggiunta con percorsi diversi.
- Piccola modifica ai pixel, alla maschera, allo stile e al backdrop; poi undo/redo.
- Pan rapido e fermata, resize, sostituzione documento durante il job.
- R02: stesso input con budget piccolo→grande, poi confronto con renderer nuovo.
- R08: molte revisioni/stili, quindi purge e cambio documento; cardinalità e heap prima/dopo.
- R15: errore tardivo di generazione vecchia; verificare retry della nuova generazione.

### Telemetria proposta

```text
timestamp, docId/revision, cameraId, requestId
mode Clean/Compressed, backend richiesto e backend realmente mostrato
zoom nominale, DPR, view.scale, rect, bitmap W/H, CSS W/H
fast, fxDraft, overlay, qualità richiesta/prodotta
worker current/busy, wanted/shown scale e rect, livelli mantenuti
effetti pending, limit, res, dimensioni e byte delle mappe
cache hit/miss, motivo invalidazione, eviction, byte residenti
snapshot vivi/pending, queue waiting, tile richiesti/atlas capacity
input, snapshot, compose, adoption, present, fallback/error
```

Usare gli strumenti già disponibili (`Compositor.diagnostics()`, `ViewWorkerClient.stats()`, trace e diagnostica UI) prima di aggiungere log. In un esperimento isolato, arricchire il payload del worker per vedere il suo renderer interno: lo stato del renderer locale non descrive automaticamente quello del worker.

### Benchmark e suite

- Misurare input-to-display di pennello, gomma, Move, pan e zoom: p50/p95/worst, frame mancati e long task. Separare preparazione main, rendering worker e tempo di attesa/convergenza.
- Nessuna somma dei soli tempi worker va presentata come latenza dell'interazione.
- Misurare sia fase di movimento sia tempo di convergenza dopo la fermata.
- Memoria: contatori applicativi, heap snapshot e risorse GPU quando disponibili; descrivere ciò che ciascuna misura esclude.
- Suite esistenti pertinenti da eseguire dopo la baseline diagnostica: `unit-cache-regression`, `view-worker-regression`, `style-workers-regression`, `groups-clipping-regression`, `viewport-regression`, `tiles-regression`, `residency-regression`, `gpu-view-regression`, `gpu-pages-regression` e regressioni dei progetti tiled.
- Questi test non sono stati eseguiti per questo report. Prima di lanciarli, controllare script/package e ambiente; non dichiarare la suite verde sulla base dell'esistenza dei file.

## 5. Priorità e patch candidate

1. **Baseline e correttezza:** riprodurre il difetto e identificare il backend visibile; A/B/C/D per R01–R04; test diretto della qualità nella cache R02. Risultato richiesto: una causa associata a una differenza ripetibile.
2. **Convergenza a riposo:** verificare R05 e R12. Accettazione: la vista finale arriva automaticamente senza zoom ravvicinato e non continua a ricalcolare a documento immobile.
3. **Affidabilità delle cache e dei cambi stato:** cache warm/cold, clipping, generazioni di R15, undo/redo e cambio documento. Rieseguire la regressione del vecchio padding senza presumere il suo esito.
4. **Memoria:** R06–R10 e R14, con limiti e cardinalità misurati. Prima correggere retention evitabile; poi ridurre le duplicazioni realmente dominanti.
5. **Reattività:** ottimizzare soltanto i tratti main/worker dominanti nelle nuove trace R11–R12. Conservare comparazioni pixel per impedire regressioni di qualità.
6. **Refactor:** solo se i fix locali non consentono di mantenere invarianti chiari. Nessuna evidenza attuale giustifica una riscrittura completa.

Le patch candidate sono già descritte per ciascun rischio. Nessuna è autorizzata da questo documento come soluzione dimostrata: va scelta dopo l'esperimento corrispondente. L'obiettivo è anteprima rapida durante l'interazione e ricostruzione accurata delle regioni necessarie quando la vista è ferma, anche a scala ridotta.

## 6. Self-check finale

**Supportato direttamente dal codice:** scala comprensiva del DPR; condizione persistente di draft; trasformazione degli elementi prima della composizione; budget degli effetti; omissione esplicita del budget nella chiave asincrona; fallback e cache dei frame; soglie dei percorsi worker; filtro bilineare GPU; catture anticipate degli snapshot; mappe storiche non potate; canvas interi delle unit cache; budget morbidi; limite atlas; controlli di generazione e coalescing già presenti.

**Richiede prova runtime:** quale backend causa il sintomo dell'utente; quanto migliora togliendo draft; gravità degli scarti dal riferimento; cache effettivamente stale nel flusso UI; memoria trattenuta e picchi; thrashing; latenza input-to-display; starvation delle richieste; errore tardivo delle celle; fedeltà ai bordi dei tile; assenza di loop; stato corrente delle regressioni.

**Non concluso:** parità con Photoshop/Photopea, assenza di bug nel motore, correttezza di tutti gli export, miglioramenti di performance o patch definitiva. Nessuna di queste conclusioni deriva da questa lettura.

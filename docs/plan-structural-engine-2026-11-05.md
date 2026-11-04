# Lavoro strutturale sull'engine — piano, non eseguito (5 novembre 2026)

Questo è il piano del punto 5 dell'ultima tornata («lavoro strutturale, piano a
parte»). **Niente di qui è stato scritto**: sono i quattro lavori che cambiano la
forma del motore, con quello che serve a ciascuno, il punto del codice da cui
partire e come si dimostra che è finito. Ognuno è indipendente dagli altri e può
essere preso singolarmente; il primo e il quarto sono quelli che rendono gli
altri più semplici.

## 1. Rifiuto GPU per sottoalbero, e nodo LUT per gli adjustment

Oggi `gpuUnsupported(doc)` (`src/gpu/compositor.ts:234`) cammina il documento
intero e restituisce il primo motivo: un solo adjustment non coperto (`curves`,
`color-balance`, `vibrance`, `black-white`, `photo-filter`, `channel-mixer`,
`selective-color`, `exposure`…) o un gruppo pass-through con opacità < 1 manda
**tutto** il documento sulla CPU, per sempre, finché l'adjustment è lì.

Serve:

- restituire, invece di una stringa, l'**insieme dei sottoalberi** che la GPU non
  sa disegnare: `{ id, reason }[]`, con l'antenato più alto che contiene il nodo
  rifiutato. Il render graph costruisce il resto della scena e quei sottoalberi
  li chiede alla CPU come un'immagine sola (`GPUCompositor.present()` con un
  `DocState` ridotto, come fanno già `extent()` e `groupBoxes()` per misurare una
  bbox), poi li disegna come un nodo normale con opacità, blend e clip della
  radice del sottoalbero.
- Il rifiuto è **per documento e per revisione di struttura**: la cache c'è già
  (`engineSupport` in `core/compositor.ts`, chiavata su `doc.structRev`), va solo
  estesa al sottoalbero.
- Un **nodo LUT** per gli adjustment: `curves` è una LUT 256×4 canali,
  `levels` una LUT per canale, `gradient-map` una tabella già in forma di LUT,
  `color-balance`/`vibrance` si esprimono come matrice + LUT. Un `adjustKind`
  per nodo (`lut`, `matrix`, `blend-mode`) copre quasi tutti; quello che resta
  fuori è ciò che il punto sopra manda alla CPU.

Verifica: un documento che contenga `curves` sopra 3.000 layer resta sul motore
e il frame GPU coincide con la CPU entro la tolleranza del gate (vedi 3). Il
fixture di stress non lo prova — non contiene adjustment: serve un fixture
nuovo, con un `curves`, un gruppo pass-through con opacità 0.5 e un gruppo
mascherato.

## 2. Trasformazione come matrice sulla GPU al posto del lift

Durante un drag di trasformazione il motore ricampiona le tile che ha già: la
matrice della trasformazione va in `Params` (`p.inv` esiste già per le
trasformazioni di layer, `gpu/compositor.ts`, shader `layerpos`) e il nodo
disegna la stessa immagine con la matrice nuova. Oggi invece la vista passa per
il **lift**: `core/compositor.ts`, `liftLayers()` e `liftOnEngineFrame()`,
composizione approssimata del layer sopra il backdrop del worker. Il lift è la
parte più fragile del compositor: disegna il layer sopra il backdrop senza i
gruppi che lo contengono, e ogni errore lì si vede come un salto di immagine al
rilascio.

Serve:

- una matrice per nodo nel graph (`scaleX`/`scaleY`/`rotation` esistono già come
  campi; serve il caso non assiale, cioè `x`, `y`, `scaleX`, `scaleY`,
  `rotation`, `flip`, `skew`), e `renderView` che la passa al posto della sola
  traslazione;
- il **danno della trasformazione** in spazio documento: il rettangolo vecchio
  ∪ nuovo del nodo trasformato, non l'intero layer;
- la verifica che `transformTool` chieda al motore il frame durante il drag
  (`engineAlways` lo fa già) e che il rilascio non debba più aspettare il lift:
  si può spegnere `liftLayers` per la trasformazione e confrontare i due percorsi
  frame per frame.

Verifica: gate esistente `gpu-transform-regression` (non esiste ancora: va
scritto, con un turn che confronta il frame GPU durante il drag con la
composizione CPU a drag fermo) + `transform-app-regression` verde con il lift
spento.

## 3. Vista uguale all'export: prima il gate, poi l'export dal motore

`test:gpu` ha già un gate **rosso di proposito**: `gpu-effects-regression`
fallisce a vista 0.5 perché gli effetti GPU sono 3–10× più lontani dal render
esatto downsampled di quanto lo sia la CPU (mean 0.15–0.88 contro 0.03–0.32).
Finché quel numero non scende, la vista e l'export non possono essere la stessa
cosa, e l'export dal motore mostrerebbe differenze che oggi nessuno vede.

Ordine:

1. **gate differenziale** vista GPU contro CPU a scala 1, 0.5 e 0.25 sullo stesso
   documento e sullo stesso ritaglio, con la stessa tolleranza per entrambe le
   scale; oggi esiste solo a 1 e con tolleranze diverse;
2. chiudere il divario a 0.5 e 0.25 (il sospetto è il *reach* degli effetti
   calcolato in pixel documento ma applicato su una texture a step ½, e il
   `pad` che non scala con lo step: `renderView()`, `pad` e `resolutionStep`);
3. solo allora l'export fatto dal motore: `writeProject`/`streamDocumentJpeg`
   che chiedono i band al `GPUCompositor` invece che a `Compositor.readBand`.
   Il band GPU c'è già (`readBand`, `bandGPU`) ma è usato solo come scorciatoia
   con fallback silenzioso: per l'export deve essere **esatto o rifiutare**, non
   «prova e vediamo».

## 4. Pulizia

Nell'ordine, ognuno con `npm test` + `test:gpu` verdi prima del successivo:

- **flag ormai standard**: `tiles`, `gpuGraph`, `gpuEngine`, `engineAlways`,
  `gpuDamage`, `wasmStore`, `wasmPaint`, `wasmRegions`, `lazyOpen`, `histBudget`,
  `bandCompose`, `parallelFlatten`, `tilePyramid`, `viewWorkers` — ognuno ha un
  percorso alternativo che nessuno usa più da mesi. Vanno tolti **con** il
  percorso spento, non solo il ramo `if`: il valore del flag è che i due
  percorsi si possono confrontare, e finché il confronto non serve più il
  secondo percorso è solo codice non provato. Uno per commit, con il gate
  corrispondente a testimone.
- **worker + lift sulla CPU**, se il motore resta sempre attivo: `view.worker.ts`,
  `viewWorker.ts`, `workerPool.ts`, `liftLayers`/`liftRenderer` e le tre viste
  (`route` in `core/compositor.ts`) diventano un solo percorso. Prima però va
  misurato il caso in cui il motore non è disponibile (WebView senza WebGPU,
  dispositivo perso): oggi la CPU è la rete di sicurezza, e la rete di sicurezza
  è l'unica cosa che ha tenuto in piedi la vista nella tornata del 4 novembre.
- **spezzare `core/compositor.ts`**: 153 KB, 12 responsabilità in un file
  (piano, danno, cache di unità, effetti, gruppi, view, worker, engine, band,
  lift, export, tracer). Il taglio naturale segue i metodi: `plan.ts` +
  `damage.ts` (i due che `revFrames` ha appena cambiato), `units.ts` (le cache
  `below`/`group`/`unitCaches`), `groups.ts` (`drawGroupItem`, `groupResults`),
  `view.ts` (route, celle, worker), `bands.ts`. Ogni estrazione è un commit che
  non cambia comportamento: il gate è `npm test` più `view-work-regression` e
  `group-fx-cache-regression`, che coprono proprio quelle cache.

## Cosa non è in questo piano, e perché

- Export PDF/SVG, smart object, altro: niente a che vedere con la latenza.
- Il profiling GPU (timestamp query) non è qui: è stato aggiunto in questa
  tornata, dietro `gpuTimestamps`, e serve a decidere *se* il punto 1 vale il
  lavoro.
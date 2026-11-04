# Lavoro strutturale sull'engine — piano (5 novembre 2026)

Questo è il piano del punto 5 dell'ultima tornata («lavoro strutturale, piano a
parte»). **Il rendering non è stato toccato**: i quattro lavori cambiano la forma
 del motore e ognuno si dimostra solo con i gate, che qui non partono (vedi in
fondo). Quello che è stato fatto, perché non richiede di correre l'app:

- **il dato che il punto 1 chiede**, cioè il rifiuto con il layer a cui
  appartiene (`gpuRefusals`, commit `4f97be3`): nome del layer nella barra di
  stato e nei diagnostici, e la lista radicata per id che serve a disegnare il
  resto sulla GPU;
- **il gate differenziale del punto 3** (`gpu-view-diff-regression`, commit
  `e040a1e`), che era il primo passo richiesto e non tocca il prodotto;
- **la correzione di questo piano** sui due punti in cui dava per scontato
  qualcosa che nel codice non c'è (vedi il punto 1).

## Stato ad oggi

| Lavoro | Stato |
|---|---|
| 1. rifiuto per sottoalbero + nodo LUT | il nodo LUT **c'è già** e copre tutti gli adjustment; il rifiuto per sottoalbero **non serve più per il caso reale**: il gruppo pass-through con opacità si disegna sulla GPU (`2383cd5`), e il dato per nominare il layer rifiutato c'è (`4f97be3`) |
| 2. trasformazione come matrice sulla GPU | **fatto** (`14630ef`): la trasformazione non fa più il lift sul motore, che ricampiona le tile con la matrice del nodo |
| 3. vista uguale all'export | gate differenziale **fatto** (`e040a1e`, con il gruppo pass-through dentro dal `3f930f4`); export dal motore **fatto** dietro `engineExport`, esatto o rifiuta (`026b3a7`); la chiusura del divario a 0.5/0.25 resta, e va fatta **leggendo i numeri del gate** |
| 4. pulizia | prima estrazione **fatta** (`e593ae1`: il piano delle unità in `core/compositorPlan.ts`). Il resto dei flag **non va tolto** come diceva questo piano: vedi sotto |

## 4 (correzione). Quali flag non si possono togliere

Il piano precedente elencava `tiles`, `gpuGraph`, `engineAlways`, `histBudget`,
`wasmStore`, `wasmPaint`, `wasmRegions`, `lazyOpen`, `bandCompose`,
`parallelFlatten`, `tilePyramid`, `viewWorkers` come «ormai standard». Due
scoperte nel codice dicono che per la maggior parte non lo sono:

- **Un'origine opaca li spegne di proposito.** `src/core/flags.ts` forza a
  `false`, quando `globalThis.origin === 'null'` (il build sandboxed/Artifact),
  tutti i `workerFeatures`: `tileFilterWorkers`, `wasmCodec`, `streamEncode`,
  `filterWorkers`, `styleWorkers`, `tiles`, `lazyOpen`, `scratchDisk`,
  `wasmStore`, `wasmPaint`, `wasmRegions`, `wasmGpuEngine`. Toglierli
  cancellerebbe il percorso che tiene in piedi quella build, non un ramo morto.
- **Senza adapter WebGPU non c'è motore.** Il commit `e82f34a` di `main` è tutto
  su questo: "No WebGPU adapter … the runtime now says webgpu-unavailable once
  and the CPU composes". Quindi `gpuCompose`, `gpuGraph`, `gpuEngine`,
  `engineAlways` hanno uno spento che è la **rete di sicurezza della vista**, e
  la regola del piano ("togliere con il gate corrispondente a testimone") non si
  può rispettare finché non si decide che la vista è la GPU e basta.

Quindi la pulizia dei flag, se si fa, va fatta per **decisione** ("la vista è
solo il motore GPU") e non per conteggio. Il candidato onesto è uno solo: se si
sceglie il motore come unica strada, cadono `viewWorkers`/`viewWorkerTiles`,
`workerMinCost`/`workerMinDocMP`, `engineMinCost`/`engineMinDocMP`,
`admitByCost` e il lift (`liftLayers`), cioè circa un terzo di
`core/compositor.ts`. Ed è il lavoro 4b di questo piano, non un commit di
pulizia.


## 1. Rifiuto GPU per sottoalbero (il nodo LUT c'è già)

**Correzione al piano precedente**: questo documento diceva che «un solo
adjustment non coperto manda sulla CPU l'intero documento» e portava `curves`
come esempio. Nel codice non esiste nessun filtro `curves`, e i sette adjustment
che esistono — `levels`, `levels-io`, `hue-saturation`, `posterize`,
`threshold`, `invert`, `gradient-map` — sono **tutti** nella lista bianca di
`gpuUnsupported`, serviti da due strade che ci sono già: la LUT a 256 voci per
canale (`adjustmentLut()` costruita passando una rampa dal filtro CPU, quindi
esatta per un filtro puntuale a 8 bit; il caso 0 dello shader) e il calcolo
nello shader per `levels`/`hue-saturation`/`threshold`/`gradient-map`. Un
adjustment nuovo che non sia puntuale per canale (una matrice fra canali, come
un `color-balance`) sarebbe l'unico caso da coprire, e non c'è.

Quindi il rifiuto per sottoalbero oggi ha **un solo grilletto reale**:
`pass-through-opacity`, cioè un gruppo pass-through con opacità < 1 o
mascherato con figli semplici (`gpuUnsupported`, ultimo ciclo). Tutto il resto
di un documento normale il motore lo disegna.

Serve:

- `gpuRefusals(doc)` restituisce `{ id, name, reason }[]`, con l'antenato più
alto che contiene il nodo rifiutato (**fatto**: `4f97be3`). Oggi il consumatore è
la barra di stato; il passo dopo è il render graph che, invece di rifiutare il
frame, chiede alla CPU l'immagine di quel sottoalbero (`GPUCompositor.present()`
su un `DocState` ridotto, come fanno già `extent()` e `groupBoxes()` per misurare
una bbox) e la disegna come un nodo normale con opacità, blend e clip della
radice.
- **La strada corta, che è quella che è stata presa** (`2383cd5`): il gruppo
  pass-through non si isola, e la sua opacità si moltiplica nei figli esattamente
  come fa la CPU (`drawGroupItem`/`alphaScale`). Il render graph ora porta la
  stessa scala d'alfa per cella (`withAlpha`), la azzera dove una unità si
  compone su un buffer suo (`isolated`, come la CPU azzera `alphaScale`), e
  `gpuUnsupported` non rifiuta più il caso dell'opacità: resta il gruppo
  pass-through **mascherato** con figli semplici (`pass-through-mask`), che la
  CPU taglia figlio per figlio (`drawMaskedChildren`) e il graph non sa fare.

Il rifiuto per sottoalbero disegnato (immagine CPU dentro il frame GPU) resta
quindi per i casi difensivi: matte non valido, effetto o adjustment che il motore
non conosce, `overlay-raster`. Non c'è un documento normale che li incontri.

Verifica: `gpu-view-diff-regression` (il suo documento porta un gruppo
pass-through al 60% dal `3f930f4`) più `gpu-engine-regression`.

## 2. Trasformazione come matrice sulla GPU al posto del lift

**Fatto** (`14630ef`). La premessa era già vera: `transformTool.preview()` non
rasterizza niente, scrive `x`, `y`, `scaleX`, `scaleY`, `rotation` nel layer e
chiede un frame veloce, quindi il motore ricampiona le tile che ha già — la
matrice del nodo *è* la trasformazione. Restava il lift, chiesto con
`{ overEngine: true }` per un motivo che non vale più («un free transform è
pixel nuovi a ogni move»): sopra il motore il lift componeva il layer senza i
gruppi attorno, sopra un backdrop che nasconde l'originale, con la possibilità
di un salto al rilascio. Ora la trasformazione non passa più `overEngine`, e il
lift resta dov'è ancora utile: sulla strada del worker (dove muovere un layer
vuol dire ricomporre lo stack) e per il tool Move.

Verifica: `transform-app-regression` e `gpu-engine-regression`, e il profilo a
`?perf=gpuTimestamps` durante un drag di trasformazione: il frame GPU deve
costare quanto un move, non quanto un ricampionamento completo.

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
   scale (**fatto**: `scripts/gpu-view-diff-regression.html`, `npm run test:gpu`).
   Non eseguito qui: va fatto girare e i suoi numeri letti;
2. chiudere il divario a 0.5 e 0.25 (il sospetto è il *reach* degli effetti
   calcolato in pixel documento ma applicato su una texture a step ½, e il
   `pad` che non scala con lo step: `renderView()`, `pad` e `resolutionStep`);
3. solo allora l'export fatto dal motore (**fatto dietro il flag
   `engineExport`**, spento: `026b3a7`). `readBand` prende `strict`: la banda o
   è del motore o è un errore che dice cosa ha rifiutato, senza ripiegare sulla
   CPU a metà file. `streamDocumentJpeg(true)` (l'export) lo chiede, l'anteprima
   no. Il flag si accende quando il punto 2 è verde; accenderlo prima vuol dire
   esportare un'immagine che concorda con la vista e non con i pixel che la CPU
   produce oggi, che è esattamente il motivo per cui il gate viene prima.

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
- **spezzare `core/compositor.ts`** (iniziato: `e593ae1` estrae il piano delle
  unità in `core/compositorPlan.ts`, ~90 righe di sola aritmetica sullo stack).
  153 KB, 12 responsabilità in un file (piano, danno, cache di unità, effetti,
  gruppi, view, worker, engine, band, lift, export, tracer). Il taglio naturale
  segue i metodi: `damage.ts` (le cache `snapCache`/`structureKept` e
  `dirtyRegion` ~200 righe, la parte più delicata: da estrarre con
  `view-work-regression` e `group-fx-cache-regression` **verdi**, non prima),
  `units.ts` (le cache `below`/`group`/`unitCaches`), `groups.ts`
  (`drawGroupItem`, `groupResults`), `view.ts` (route, celle, worker),
  `bands.ts`.

## Cosa non è in questo piano, e perché

- Export PDF/SVG, smart object, altro: niente a che vedere con la latenza.
- Il profiling GPU (timestamp query) non è qui: è stato aggiunto nella tornata
del 5 novembre, dietro `gpuTimestamps`, e serve a decidere *se* il punto 1 vale
il lavoro.

## Perché il resto (punto 4b, chiusura del divario) non è scritto qui

Perché sono decisioni da prendere sui numeri, non da indovinare: `npm test` e
`test:gpu` non partono in questo ambiente (`No result` anche su un gate CPU),
e il punto 4b (togliere la strada worker + lift) presuppone che il motore sia
sempre la vista, che è una scelta da fare dopo aver letto quanto costa quando
non c'è adapter. Anche la chiusura del divario a 0.5/0.25 è guidata dai numeri
di `gpu-view-diff-regression`: il sospetto (reach e `pad` calcolati in pixel
documento e applicati a uno step ½) si conferma o si smentisce solo leggendo
max/mean/far a quelle scale.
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
| 1. rifiuto per sottoalbero + nodo LUT | il nodo LUT **c'è già** e copre tutti gli adjustment esistenti; il rifiuto per sottoalbero non è iniziato, ma il dato e il suo consumatore ci sono (`4f97be3`) |
| 2. trasformazione come matrice sulla GPU | non iniziato: richiede i gate `transform-app-regression` + un gate nuovo, non eseguibili qui |
| 3. vista uguale all'export | gate differenziale **fatto** (`e040a1e`), da far girare a 1/0.5/0.25; la chiusura del divario e l'export dal motore restano |
| 4. pulizia | non iniziato: il piano stesso la vuole «uno per commit con il gate corrispondente a testimone», e qui i gate non partono |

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
- In alternativa, e molto più stretto: **il gruppo pass-through con opacità**
  nel render graph. La semantica da imitare è quella della CPU, non quella di
  Photoshop: il commento in `gpuUnsupported` dice che lì l'opacità «si moltiplica
  nei figli» (`drawGroupItem`), quindi il nodo deve disegnare i figli con
  `child.opacity × group.opacity` sul backdrop e non comporre il gruppo isolato.
  Va deciso prima quale delle due è la verità: se la CPU moltiplica nei figli,
  la vista e l'export già concordano e la GPU deve fare lo stesso; se invece la
  CPU isola (come fa Photoshop), allora è la CPU da correggere.

Verifica: `gpu-effects-regression` più `gpu-view-diff-regression` su un
fixture con un gruppo pass-through a opacità 0.5 e un adjustment non puntuale.
Il fixture di stress non lo prova — non contiene né gruppi pass-through con
opacità né adjustment.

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
   scale (**fatto**: `scripts/gpu-view-diff-regression.html`, `npm run test:gpu`).
   Non eseguito qui: va fatto girare e i suoi numeri letti;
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
- Il profiling GPU (timestamp query) non è qui: è stato aggiunto nella tornata
del 5 novembre, dietro `gpuTimestamps`, e serve a decidere *se* il punto 1 vale
il lavoro.

## Perché i punti 2, 4 e la chiusura del 3 non sono stati scritti qui

Perché cambiano ciò che si vede, e in questo ambiente non parte nemmeno un gate:
`scripts/run-browser-cdp-checks.mjs` risponde «No result» anche su un gate
puramente CPU. La regola del punto 4 è di togliere ogni flag «con il gate
corrispondente a testimone»; senza il testimone, togliere `tiles` o `gpuGraph`
significa cancellare il percorso di confronto senza sapere quale dei due disegna
bene. Il punto 2 (matrice al posto del lift) e il rifiuto per sottoalbero
toccano il compositing: un errore lì non si vede nel typecheck, si vede come un
pixel sbagliato. Il primo passo di ognuno è far girare
`gpu-view-diff-regression` e `gpu-engine-regression` e leggere i numeri.
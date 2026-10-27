# Motore di Lossy Layers: stato verificato e piano attuato per i documenti pesanti

25 ottobre 2026. Branch `perf/big-files-2026-10-25`, base `19d18b8`.
Documento di riferimento per l'agente che riprende: dice **cosa è vero adesso nel
codice**, cosa i documenti precedenti dicevano e non vale più, cosa è stato
cambiato qui, e cosa resta.

## 0. Metodo e limiti dell'evidenza

**Cosa ho fatto.** Letto il percorso di un frame nel worktree (input → `refresh`
→ `compositeView` → presentazione → `encode`), confrontato ogni affermazione di
`docs/performance-scan-2026-10-25.md` (P01–P10) con il codice, poi ho eseguito i
suite headless invece di fidarmi delle dichiarazioni dei documenti.

**Cosa non ho fatto.** Nessuna misura wall-clock in questa sessione: i numeri
citati sono costi calcolabili (pixel × 4 byte, quote di budget, soglie) e
conteggi di allocazioni. Non c'è un benchmark p50/p95 su un file da GB, e quanto
scritto qui **non** dimostra un guadagno di velocità: dimostra che il lavoro per
frame smette di crescere con il documento. Per la misura serve §5.

**Convenzione**, ripresa dall'audit e dallo scan: **C** = confermato dal codice,
**P** = probabile, **V** = da verificare con un esperimento.

---

## 1. I documenti esistenti, verificati contro il codice

| Documento | Cosa afferma | Stato oggi |
|---|---|---|
| `performance-scan-2026-10-25.md` | P01–P10, il muro dei documenti pesanti, piano in tre livelli | Verificato voce per voce (§3). Chiusi P01, P04–P08; P02 chiuso a metà; P09 chiuso a metà; P03 rimandato; P10 ancora da decidere. |
| `audit-rendering-engine-2026-10-16.md` | Inventario dei sottosistemi, flusso di zoom/pan, R14 (fallback GPU silenzioso) | L'inventario è ancora accurato: ogni file/funzione elencata esiste (`viewport.ts`, `compositor.ts`, `viewWorker.ts`, `effects/asyncStyle.ts`, `mips.ts`, `tiles/*`, `gpu/*`, `cellCache.ts`, `history.ts`, `trace.ts`). **R14 resta vero**: `engineFor` torna `null` senza dire perché, e il chiamante non lo mostra. |
| `web-optimization-plan.md` (13 ott) | F0–F6, flag per ogni comportamento, `docCanvas` non esisteva | Superato in due punti: le quote F0.3 sommavano al 150 % (§3, P05) e l'handle `identity` di F4.1 era per superficie, ora è condiviso fra clone e originale (P09). |
| `web-optimization-progress.md` | F0–F6 completati, elenco dei limiti dichiarati | Confermato a grandi linee; aggiunge un dato che i piani precedenti non hanno: i limiti noti (materializzazione a 16384 px per lato, trasformazioni cotte a 32 MP, export in streaming solo JPEG). Quei limiti sono la coda del lavoro su P02/P03. |
| `PIANO-PERFORMANCE-2026-10-16.md`, `PIANO-GPU-ENGINE-2026-10-16.md` | «sotto i 1024 layer compositor sincrono, dai 1024 in su worker» | **Non più vero**: la soglia è a costo, non a numero di layer (§2). Questi due file sono untracked e non allineati; non usarli come specifica. |

Il punto in cui i documenti più vecchi divergono dal codice è uno solo, e
strutturale: **la decisione su quale percorso disegna la vista era un conteggio
di layer**, ripetuto in tre punti (`compositor.ts` motore, worker, `viewSettled`).
Un documento da 100 MP con sei layer non passava mai al worker; un collage di
1100 adesivi da 64 px su 2000² ci passava sempre, e il round trip costava più del
lavoro risparmiato. Questo branch sostituisce il conteggio con un costo.

---

## 2. Il percorso di un frame, dopo questo branch

```
pointer → App.refresh(fast) → Viewport
        → Compositor.compositeView(doc, overlay, view, target, interactive)
            ├─ admitsEngine(doc, view)   → GPUEngineClient (flag gpuEngine, opt-in)
            ├─ admitsWorker(doc, view)   → ViewWorkerClient (tile pyramid + lift)
            └─ altrimenti                → compositing sincrono su questo thread
```

`src/core/admission.ts` è l'unico posto che decide. Misura una cosa:
**layer-megapixel per frame**, cioè per ogni layer visibile la parte che cade
dentro la vista, in MP, più 0,02 MP per layer per il costo del draw call. Un
layer mascherato conta doppio (secondo passaggio sugli stessi pixel).

| Soglia | Default | Flag |
|---|---|---|
| worker | costo ≥ 24 layer-MP **e** documento ≥ 8 MP | `workerMinCost`, `workerMinDocMP` |
| motore GPU | costo ≥ 64 layer-MP **e** documento ≥ 16 MP | `engineMinCost`, `engineMinDocMP` |
| criterio | costo (sopra) invece del conteggio | `admitByCost` (default on; `false` ripristina `≥1024 layer`) |

Casi che ne derivano, tutti coperti da `scripts/admission-regression.html`:

| Caso | Costo | Percorso |
|---|---|---|
| 6 layer su 100 MP | 600 | worker |
| lo stesso, zoom su un angolo 1000² | 6 | sincrono |
| 5 layer su 12 MP | 60 | worker (prima: sincrono) |
| 1 layer su 12 MP | 12 | sincrono |
| 1100 adesivi 64 px su 2000² (4 MP) | 26,5 ma doc < 8 MP | sincrono |
| gli stessi su 6000² | 26,5 | worker |
| 4096 layer su 4096² (stress) | 68 801 | worker |

`viewSettled` non ricalcola più la regola: legge il percorso che **l'ultimo
frame ha davvero preso** (`Compositor.route`, `routeDoc`). Era il terzo posto in
cui la stessa decisione era scritta due volte, e poteva rispondere "settled" per
un frame che il worker stava ancora componendo.

---

## 3. Cosa è cambiato, e cosa no (P01–P10)

| # | Stato | Dove | Effetto |
|---|---|---|---|
| P01 ammissione a costo | **chiuso** | `src/core/admission.ts` (nuovo); `compositor.ts:339` (motore), `:803` (worker), `:416` (`viewSettled`), `:790-806` (route) | la vista passa al worker quando il frame ha abbastanza pixel di layer da giustificarlo, non quando la lista dei layer è lunga |
| P02 limite d'area del canvas | **a metà** | `canvas.ts` (`MAX_CANVAS_PIXELS`, `canHoldCanvas`, `docCanvas`, `DocumentTooLarge`); `compositor.ts:743` (`compositeBanded`) | il flatten di un documento oltre 268 Mpx fallisce con un errore che nomina l'operazione, non con «2D context unavailable», e al primo punto in cui si chiede il canvas. Restano i percorsi che allocano a dimensione documento *dentro* gli strumenti (selezioni, `compositeAsync`) |
| P03 composito del segmenter a 1024 | **rimandato** | — | richiede di cambiare il contratto di `ToolContext.compositeAsync()` (restituisce un canvas a dimensione documento, e i chiamanti `wand.ts`, `fill.ts`, `magneticLasso.ts`, `objectSelect.ts` leggono coordinate documento). Va fatto aggiungendo `scale` a `Source` in `objectSelect.ts` e mappando le coordinate in quei quattro punti: è un lavoro coerente ma non locale (§4.1) |
| P04 `wholeSubject` sul main thread | **chiuso** | `tools/objectSelect.ts` (`subjectShare`, `SUBJECT_SAMPLE_SIDE = 1024`) | il conteggio dei pixel del soggetto è fatto su una copia ridotta a ≤1024 px con `imageSmoothingEnabled = false` (nearest: una media eroderebbe proprio i bordi sottili che il conteggio misura), in un solo `getImageData` e un ciclo piatto su typed array. Un documento da 500 MP passa da ~500 M iterazioni + 2 GB di readback a ~1 M + 4 MB. **Residuo**: `pictureMask` alloca ancora una maschera a dimensione documento prima di questo conteggio |
| P05 quote che sommano al 150 % | **chiuso** | `core/budget.ts` (`SHARES`, `budgetShares()`) | le cinque quote sono frazioni di **un** budget che sommano a 1 mantenendo le proporzioni (25:15:50:10:50). Con 2048 MB dichiarati: history 341, fx 205, tile hot 683, celle 137, warm 683 — prima erano 512/307/1024/204/1024, cioè 3071 MB promessi. Conseguenza da tenere d'occhio: l'eviction dei tile hot ora parte prima in assoluto (683 MB invece di 1024) |
| P06 timer di encode che si riarma | **chiuso, rifatto** | `ui/app.ts` (`encode`, `idleDeferredFor`, `fullIdleTimer`) | un solo salto di idle per cambio di pixel/impostazioni, mai un timer che si riarma. Il primo tentativo (rimandare solo i frame `fast`) cambiava il comportamento dei frame stabili e rompeva `view-work-regression`: a codec WASM non ancora caricato la cella non veniva usata e partiva un encode a documento intero. Ora il salto è per chiave, e se dopo il salto il codec non è ancora block-local si prende il percorso ordinario invece di aspettare per sempre |
| P07 `sampleView` con readback 1×1 | **chiuso** | `ui/app.ts` (`readableView`, `sampleCanvas`, `sampleReadable`) | il contagocce campiona da una copia CPU (`newReadableCanvas`, `willReadFrequently`) ricostruita una volta per frame; nessun `getImageData` sulla canvas di presentazione accelerata durante un trascinamento |
| P08 eviction con un `await` per candidato | **chiuso** | `core/tiles/residency.ts` (`evictNow`, `SLICE_MS = 8`, `spillWarm`) | una scansione sincrona che separa i tile liberabili senza codec (packed/warm) da quelli che richiedono un encode; i primi chiudono nello stesso slice, i secondi si fermano al deadline di 8 ms e riprendono al tick di idle successivo. LRU, pin e protezione del frame corrente invariati |
| P09 canvas `identity` per superficie | **a metà** | `core/tiles/surface.ts` (`clone`, costruttore con `identity` opzionale) | il clone condivide l'handle invece di allocarne uno a dimensione layer: un detach su un layer da 100 MP allocava altri 400 MB per tratto. **Non** si può ancora ridurre `identity` a 1×1: `markDirty`/`contentBounds` ritagliano sulla dimensione della canvas, e `io/lossyFile.ts:330` fa `markDirty(surface.identity, bounds)` — un handle 1×1 perderebbe il danno di quel layer. Serve un handle con dimensione dichiarata separata dalla canvas, in `canvas.ts`, più quel call site |
| P10 `histogram()` senza chiamanti | **aperto** | `compositor.ts` | verificato con `grep`: nessun chiamante nel repo oltre ai documenti. O si cancella, o si porta in worker. Finché resta è una trappola: sembra pronto e blocca il thread su un documento pesante |

---

## 4. Cosa resta, in ordine di rapporto guadagno/rischio

### 4.1 P03 — composito del segmenter alla risoluzione del modello

Oggi `App.compositeAsync()` alloca `newCanvas(doc.width, doc.height)` e compone
a bande: su 24 MP sono 96 MB e un lavoro inutile, perché SAM e il modello del
soggetto leggono 1024 px. Su 500 MP non è lento, è impossibile.

Il cambiamento minimo coerente:

1. `Source` in `tools/objectSelect.ts` prende un `scale: number` (pixel
   modello → pixel documento) accanto a `rect`.
2. `App.compositeAsync` compone a `k = min(1, 1024 / max(width, height))` e
   restituisce quel canvas con il fattore.
3. `crop`, `refined`, `closeUp`, `subjectShare` e i tre chiamanti che usano il
   composito (`wand.ts`, `fill.ts`, `magneticLasso.ts`) moltiplicano per `k`.

Tocca cinque file e un contratto: va fatto in un colpo solo, con
`object-selection-regression` e `magnetic-lasso-regression` come rete.

### 4.2 P09 completo — handle di contenuto senza canvas

Dare a `canvas.ts` un handle (`width`, `height`, `id`, bounds) che non sia una
canvas, così `identity` può essere 1×1 e `markDirty` continua a ritagliare sulla
dimensione dichiarata. Poi `io/lossyFile.ts:330`, `contentRef`,
`contentBounds`, `markDirty` vanno portati su quell'handle. Guadagno: sparisce
una canvas a dimensione layer per superficie e il buco nei contatori.

### 4.3 P02 alla radice — maschere di selezione tiled

Chiude il limite che `web-optimization-progress.md` dichiara (16384 px per lato)
invece di rattopparlo. Rende normali le selezioni su 100 MP.

### 4.4 Export in streaming per tutti i formati

Oggi solo JPEG (`streamEncode`). WebP e gli altri compongono il documento intero
in una canvas: è il muro più duro che resta, perché è l'unico percorso in cui
l'utente *deve* avere il documento intero.

### 4.5 Fallback GPU visibile (audit R14)

`engineFor` restituisce `null` per cinque motivi diversi e nessuno arriva
all'utente. Un pannello che dica «motore GPU non usato: *motivo*» è il
prerequisito per accendere `gpuEngine` senza indovinare.

### 4.6 Misurare, prima di toccare altro

Le soglie di §2 sono una politica, non una misura. Vanno tarate con i tre
carichi che lo scan chiede (6 MP/8 layer, 24 MP/6 layer, 2000²/1100 layer) e con
`scripts/stress-responsiveness.mjs` + `generate-stress-project.mjs`, guardando
latenza nel gesto e **tempo di convergenza** dopo la fermata: la seconda è quella
che l'utente chiama «si è bloccato».

---

## 5. Come verificare

```bash
npm run dev -- --host 127.0.0.1 --port 5173    # i suite headless aprono questa
npx tsc --noEmit                                # PASS
node scripts/run-browser-cdp-checks.mjs admission-regression   # nuovo
npm test                                        # suite funzionali
npm run test:perf                               # suite di performance/memoria
```

Eseguiti su questo branch, tutti **PASS**:

`admission-regression` (nuovo), `view-worker-regression`,
`style-workers-regression`, `view-work-regression`, `tiles-regression`,
`residency-regression`, `large-tiled-app-regression`, `tile-pyramid-regression`,
`group-fx-cache-regression`, `groups-clipping-regression`,
`unit-cache-regression`, `object-selection-regression`, `async-tools-regression`.

**Rosso, ma preesistente:** `performance-regression` si ferma a
`screen pan 300: 66000 channels differ, max 1`. Riprodotto identico su `19d18b8`
in un worktree separato, quindi non viene da questo branch: è un confronto a
tolleranza zero su un pan, con un canale che differisce di 1.

**Nota sui test toccati.** `view-worker-regression` costruisce un documento di
96×80 con 1020 layer: sotto l'ammissione a costo non arriverebbe mai al worker,
quindi la pagina dichiara `workerMinDocMP: 0, workerMinCost: 0`. Il test verifica
i pixel del worker, non la politica di ammissione; la politica ha la sua pagina.

---

## 6. Da non dichiarare

1. **«Il budget ora è rispettato»** — le quote sommano al 100 %, ma restano tetti
   morbidi con eviction indipendenti. È una condizione necessaria, non una prova.
2. **«I documenti pesanti sono più veloci»** — in questa sessione non c'è una
   misura. C'è che il lavoro per frame non cresce più con il numero di layer e
   che alcuni percorsi non allocano più a dimensione documento.
3. **«Il tile ha risolto i documenti grandi»** — vero per il painting, falso per
   selezioni (P02/P03) e flatten.
4. **«La build passa»** — non è una misura di performance.

# Implementazione performance - 16 ottobre 2026

Branch: `perf/performance-plan-2026-10-16`. Nessun push o merge.

## Stato reale

Implementate cache dei gruppi, strumenti asincroni, piramide dei tile e pool. La fase GPU e implementata per un sottoinsieme validato di effetti, con fallback CPU per gli altri casi. Il piano NON e chiuso: i target di latenza a freddo non sono raggiunti e i gate di memoria/performance della GPU non sono verificati.

La richiesta di partire dalla fase 1, usare un nuovo branch, proseguire senza domande e limitare i test prevale sulle istruzioni del piano relative a main, fase 0, richieste di conferma e suite complete a ogni fase. I file preesistenti non tracciati sono preservati. Oversampling originale conservato nei percorsi esistenti; la nuova cache calcola gli effetti una volta in coordinate documento.

## Codice e commit

- `5e5aa87`: fase 1, cache di corpo ed effetti dei gruppi indipendente dalla camera. Chiave dei figli, maschere, frame, stili e regolazioni; luce globale; budget tileBudget/4; riduzione 1/2 o 1/4; mip a dimezzamenti. Blend esterni mantenuti separati. Nessuna nuova cache delle regolazioni o dei singoli layer: manca il profilo che ne giustifichi il costo.
- `2e0208c`: fase 2, contagocce immediato sulla vista e campione esatto asincrono; composito condiviso per revisione; bacchetta e bordi magnetici nel worker; risultati superati scartati.
- `8cfc782`: fase 3, tile da 256 pixel in coordinate documento, livelli sqrt(2), invalidazione regionale e priorita visibili/riserva/anello/livelli vicini. Il vecchio percorso resta dietro flag e durante le anteprime fast/lift. Il debounce camera resta solo nel percorso precedente, non nelle lane della piramide. Include la protezione della coda regioni contro purge.
- `5a1f066`: fase 4, pool adattivo fino a 4 worker, scene incrementali indipendenti e recupero di un worker fallito. Memoria delle repliche stimata conservativamente; sullo stress attuale la stima seleziona UN worker.
- `47d3e50`: benchmark ripetibile `npm run bench:view -- [file.lossy] [--legacy] [--workers=N]`.
- `5dee489`: correzione delle cuciture con camera frazionaria: assemblaggio alla griglia del livello prima del ricampionamento, prefetch limitato dal budget.
- `d7966f6`: fase 5, gruppi GPU mascherati, effetti selezionati in shader, blur separabile e distanza JFA con affinamento 5x5, scelta GPU/CPU per tile, rilascio risorse e upload a lotti. Tutte le regolazioni attualmente selezionabili erano gia supportate; non sono state inventate regolazioni mancanti.

## Verifiche eseguite

- Typecheck e build finali PASS.
- `npm run test:gpu`: tutte le 9 pagine ALL PASS, incluse le 3 preesistenti.
- Regressioni finali mirate: group-fx-cache, async-tools, tile-pyramid, unit-cache ALL PASS.
- Durante la fase 2: magnetic-lasso, raster-tools, selection-ui PASS. La pagina aggiuntiva object-selection (fuori npm test) fallisce un caso soft-edge anche sulla baseline: non risolto qui.
- Cache effetti: un calcolo attraverso due ritagli e due zoom; dopo move errore massimo 1. Cache disattivata: il nuovo test fallisce davvero.
- Piramide: 50 modifiche deterministiche, errore massimo 0; move piccolo 3 tile; worker forzato a fallire recuperato. Invalidazione disattivata: errore 238. Cucitura frazionaria prima 7, dopo 0.
- GPU: gruppi/colore/pattern massimo 1; gradienti/stroke massimo 2; ombre/aloni massimo 3, media <=0.5 nei casi provati. Disabilitare gli shader fa fallire i test (colore 40, alpha 89, stroke 86).
- Distanza JFA: nessun cambio di segno, errore circa 0.000001 entro la fascia di 8px; sul centro profondo di una curva errore di distanza 0.0508px. Non e un EDT globalmente esatto.

NON eseguiti: npm test completo, test:perf completo, confronto pixel sul file stress GPU/CPU, trace reale dei nuovi strumenti, misure memoria effettiva worker/GPU e cinque cicli apertura/chiusura, confronto Photoshop, benchmark GPU >=3x o pool >=1.6x. Nessun test manuale sul Chrome personale.

## Benchmark finale ripetibile

`stress-output/bench-view-2026-10-16T12-33-41-402Z.json`, codice `d7966f6`, Chrome headless Canvas2D CPU, GPU disabilitata, 4096 layer e documento 4096x4096. Misura diretta del client della vista, non input-to-display della UI. Non e un confronto prima/dopo con una baseline omogenea. I job includono lavoro di prefetch in corso.

| Operazione | Vista completa ms | Primo callback ms | Job avviati |
| --- | ---: | ---: | ---: |
| cold .35 crop | 6383.7 | 3735.6 | 13 |
| new 1 crop | 843.2 | 162.9 | 17 |
| revisit .35 crop | 5.2 | 5.2 | 0 |
| revisit 1 crop | 9.1 | 9.1 | 0 |
| pan 1 | 542.7 | 51.8 | 9 |

Il pool richiesto di 2 e limitato a 1 dalla stima di 2,624,221,184 byte per worker. Questa non e una misura della memoria reale. Alla fine tile circa 9.97 MB, presentazione circa 1.79 MB, heap JS main circa 21.2 MB; non includono le repliche dei worker e non dimostrano rispetto del budget totale. Primo callback non significa necessariamente primo tile centrale nitido. Un run precedente, prima della correzione di presentazione, dava 5267 ms a freddo, 911 ms sul nuovo livello e 335 ms sul pan: revisioni diverse, non una misura di varianza.

## Limiti GPU e flag

`tilePyramid` e `groupFxCache` sono attivi per default. `viewWorkers=0` sceglie il pool dal budget, `viewWorkers=1` forza la serializzazione. `gpuCompose` e opt-in finche non passano i gate stress/memoria; preferenze salvate esplicite restano rispettate. Per provare: `http://127.0.0.1:5173/?perf=gpuCompose`. Per confronto legacy: `?perf=-tilePyramid`.

Stili GPU solo a scala vista 1:
- fillOpacity e colorOverlay multipli su layer/gruppi anche mascherati;
- gradienti opachi a due stop lineari/radiali/riflessi e tutti gli 8 pattern a scala 100 su layer non mascherati; raster tiled limitati a 1 MP gia residenti;
- ombra esterna/alone esterno morbido di colore, contour lineare, spread 0, size <=64 e layer.scale=1; knockout escluso;
- alone interno morbido di colore, choke 0, singolo effetto e layer.scale=1;
- stroke di colore inside/outside/center <=8px, singolo effetto e layer.scale=1.

Gli altri casi tornano alla CPU, inclusi stili con zoom diverso da 1, gradienti/pattern di gruppo o mascherati, gradienti trasparenti/multistop/angle/diamond, pattern scalati, spread/choke/contour non coperti, stroke grandi o con paint gradiente/pattern o combinati, bevel/satin/innerShadow. La vista riceve un ImageBitmap dal canvas GPU tramite createImageBitmap, senza readPixels per i tile; non e ancora una presentazione finale interamente su canvas WebGPU.

## Lavoro ancora necessario per chiudere il piano

Ridurre snapshot/cold cache e durata dei job sullo stress, misurare la memoria reale e ridurre la replica delle superfici per attivare piu worker entro budget; completare i selettori GPU sopra esclusi e la presentazione diretta su canvas WebGPU; verificare Fit, latenza reale, memoria e gate di speedup. I risultati attuali non dimostrano fluidita equivalente a Photoshop.

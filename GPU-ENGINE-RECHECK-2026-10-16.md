# Verifica del "Da fare" dopo 82984a4

Eseguita sul ramo `perf/performance-plan-2026-10-16`, partendo da `82984a4`, senza modifiche tracciate iniziali. Nessun push o merge; file non tracciati preesistenti conservati. Le tre modifiche al motore erano gia nel commit ricevuto. In questo giro ho aggiunto misure della vista intera e corretto un test di crescita dell'atlante; non ho modificato il motore di produzione.

## Decisione

**I due nuovi gate di prestazione passano nel benchmark diretto del grafo:** drag 102.5 / 105.2 ms, nuovo livello sulla vista intera 1447.3 / 1494.6 ms GPU contro 2299.9 / 2705.0 ms CPU. Il precedente confronto a tile singolo non giustifica piu la raccomandazione di abbandonare la GPU.

**La fase 2 non e comunque tutta verde:** forzando il grafo, `gpu-effects-regression` fallisce ancora due casi. Per la regola del piano originale "la fase dopo inizia solo quando i gate della precedente sono verdi", non ho avviato la fase 3. Il passo necessario prima del worker e risolvere la parita dei pattern dei gruppi a vista .5, senza allargare le tolleranze. Questo giro non ha isolato ulteriormente la causa dei due casi.

La vista GPU diretta e un benchmark del componente sul main thread, non un motore gia integrato nell'app. Ho misurato anche il client della vista attuale: il vantaggio del grafo non si traduce ancora in un miglioramento netto di quel percorso a tile. Nessuna dichiarazione di fluidita nell'app, di gate della fase 3 superati o di test nel Chrome interattivo dell'utente.

## Metodo

Chrome headless con `--enable-unsafe-webgpu`, adattatore NVIDIA / Ampere. Download CDP negati, profili temporanei, nessuna istanza personale chiusa. Tutte le misure sono sequenziali; niente suite in parallelo ai benchmark. Confronto della vista ripetuto in ordine CPU -> GPU -> GPU -> CPU, con caricamento del documento fuori dalla finestra misurata.

`view.mjs` ora accetta:
- `--hardware`: piramide CPU dei worker, con GPU hardware abilitata nel browser, `gpuCompose` disattivato.
- `--direct-gpu --graph`: un render GPU puro dell'intero rettangolo della vista, con grafo persistente; fallisce se il render GPU non riesce, senza fallback CPU.
- `--gpu --graph`: percorso attuale della vista, con piramide e possibile fallback CPU. I report distinguono i tile completati dalla GPU e dalla CPU durante ciascuna misura, compreso eventuale prefetch.
- `--visible-only`: opzionale, esclude il prefetch durante le misure tramite il percorso interattivo esistente. Non usato nei numeri principali.

Tutti i casi principali usano lo stesso file da 4096 layer, la stessa vista centrale da 768x576 pixel e la stessa sequenza: crop a scala 1, nuovo livello .35, rivisite e pan. Il render GPU diretto presenta la vista intera in un bitmap; `firstReadyMs` coincide quindi con il completamento della vista, non misura un centro progressivo.

## Benchmark di decisione

Comando: `node scripts/bench/gpu-tile.mjs --level=0 --decision`.

| Misura | Run 1 | Run 2 | Gate |
|---|---:|---:|---|
| Tile caldo livello 0 | 70.6 ms | 70.6 ms | <=100 ms: passa |
| Drag layer 22 | 105.2 ms | 102.5 ms | <=150 ms: passa |
| Ricalcolo separato groupBoxes durante drag | 0 ms / 0 passate | 0 ms / 0 passate | rimosso dal percorso del grafo |
| Render grafo durante drag | 102.9 ms | 100.8 ms | include la scansione GPU dei bounds |
| Nuovo livello, singolo tile GPU / CPU | 1338.4 / 429.5 ms | 1449.1 / 322.5 ms | confronto sostituito dalla vista intera richiesta |

Il drag aggiorna 3 nodi / 823750 pixel, con 624 passate render + 42 compute, 0 upload. Prima della correzione erano 2294 render + 1583 compute, e circa 299-321 ms erano nella ricomposizione separata dei riquadri dei gruppi.

Report:
- `stress-output/bench-gpu-tile-2026-10-16T19-14-38-388Z.json`
- `stress-output/bench-gpu-tile-2026-10-16T19-19-56-641Z.json`

## Vista intera

Comandi principali:
```
node scripts/bench/view.mjs --hardware
node scripts/bench/view.mjs --direct-gpu --graph
```

| Misura | CPU run 1 / 2 | GPU diretta run 1 / 2 |
|---|---:|---:|
| Primo crop, scala 1 | 3703.0 / 3661.1 ms | 5651.8 / 6274.9 ms |
| Nuovo livello .35, tutta la vista | 2299.9 / 2705.0 ms | 1447.3 / 1494.6 ms |
| Pan a scala 1 | 837.5 / 818.4 ms | 44.7 / 48.5 ms |

Sul nuovo livello, il vantaggio GPU diretto e circa 41% rispetto alle medie delle due coppie e supera la varianza osservata: CPU +/-8.1% dalla media, GPU +/-1.6%. Non migliora invece il primo crop a freddo. I risultati non soddisfano gia gli obiettivi di primo contenuto a 150 ms / vista intera a 500 ms della futura fase 3.

La vista .35 diretta costruisce 1868 nodi / 17257360 pixel, con 26134 passate render, 20441 compute e 74 upload: questi nodi servono l'intera vista. Il conteggio differisce dal benchmark di un solo tile, che non incontra tutti gli stessi layer.

Report CPU:
- `stress-output/bench-view-2026-10-16T19-16-41-439Z.json`
- `stress-output/bench-view-2026-10-16T19-17-17-000Z.json`

Report GPU diretta:
- `stress-output/bench-view-2026-10-16T19-16-53-129Z.json`
- `stress-output/bench-view-2026-10-16T19-17-05-170Z.json`

### Percorso attuale a tile, distinto dal componente diretto

`node scripts/bench/view.mjs --gpu --graph` misura 2397.0 ms sul nuovo livello. In quella misura i 13 tile completati sono GPU, ma la prima apertura aveva completato 1 tile GPU e 24 CPU. Il pan completa 8 GPU e 2 CPU in 1906.4 ms. Report: `stress-output/bench-view-2026-10-16T19-17-33-377Z.json`.

Con `--gpu --graph --workers=1`, per evitare il fallback concorrente, due run misurano il nuovo livello in 2133.6 / 2415.2 ms: 13 tile GPU e 0 CPU in entrambi. Le finestre si sovrappongono a quelle CPU (2299.9-2705.0 ms), quindi il vantaggio del client attuale non e abbastanza netto per essere un risultato robusto. Il pan impiega 2101.4 / 2184.2 ms, peggio della CPU. Report:
- `stress-output/bench-view-2026-10-16T19-19-39-552Z.json`
- `stress-output/bench-view-2026-10-16T19-23-58-694Z.json`

## Test e memoria

- `npm test`: **23/23 ALL PASS**, `stress-output/recheck-test.log`.
- `npm run test:gpu`, default: **12/12 ALL PASS**, anche dopo la correzione del test di crescita, `stress-output/recheck-gpu-test-final.log`.
- `LOSSY_TEST_PERF=gpuGraph npm run test:gpu`: **11/12 pagine ALL PASS**, `stress-output/recheck-forced-graph.log`.
- `npm run build`: **passa**, `stress-output/recheck-build.log`.

I due casi rimasti nella pagina `gpu-effects-regression`:

| Caso | Massimo | Media | Pixel lontani | Tolleranza |
|---|---:|---:|---:|---|
| group pattern, vista .5 | 78 | 1.879 | 2.55% | media <=2.5, lontani <=2.5% |
| group stack, vista .5 | 134 | 2.638 | 2.80% | media <=2.5, lontani <=2.5% |

Le suite degli stili e degli alpha effects passano con il grafo forzato. Non ho modificato le tolleranze e non considero la suite GPU predefinita verde una prova che tutto il grafo sia corretto.

Ho rilevato che il nuovo test dell'atlante ricevuto era inattivo nella parte di crescita: impostava `gpuMemMb:16`, che coincide con i 16 MiB iniziali; le condizioni `capacity>64` e `allocated<capacity` saltavano entrambe i controlli. Ora quella parte usa un budget di 64 MiB, verifica una crescita reale 16 -> 64 MiB, legge il pixel residente copiato e ripristina il budget di 16 MiB prima dei cinque cicli finali.

Controlli negativi realmente eseguiti e ripristinati:
- allocare tutto il budget alla costruzione -> `atlas allocated its whole budget up front`, `stress-output/recheck-mutant-eager-atlas.log`;
- omettere la copia alla crescita -> `growth lost resident pixels 0,0,0,0`, `stress-output/recheck-mutant-atlas-copy.log`.

Sul documento piccolo l'atlante parte da 16 MiB, invece di 2 GiB. Sul file di stress cresce ancora a **2 GiB**, con **715 MiB** di nodi dopo il primo crop e **907.6 MiB** dopo il nuovo livello. Il picco delle texture possedute resta **3922.8 MiB, circa 3.83 GiB**. La crescita su richiesta risolve l'allocazione anticipata sui piccoli documenti, non il picco di questo stress. I contatori non misurano tutta la memoria del driver.

## Stato finale

Il "Da fare" di misure, verifiche e decisione e concluso. La GPU resta una strada promettente in base ai nuovi gate di prestazione; non la dichiaro chiusa sulla base del vecchio confronto a tile singolo. La fase 3 resta non avviata per il gate di correttezza ancora rosso. `gpuGraph` e `gpuCompose` restano default false. Nessun worker GPU, integrazione UI o readback per gli strumenti e stato aggiunto; fasi 3-5 non eseguite e fase 6 esclusa.

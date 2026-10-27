# Analisi del trace del blocco — 14 ottobre 2026

File analizzato: `C:\Users\39389\Downloads\lossy-trace-2026-10-14T16-34-19.json` (35.894 byte). Analisi in sola lettura; nessuna modifica al codice dell'app in questa analisi.

## Risultato

Il trace registra blocchi nel compositing sincrono della vista. Due chiamate `compositeView` durano 5.550,2 e 6.893,0 ms; le rispettive chiamate interne `composite` durano 5.529,6 e 6.868,0 ms. Questi intervalli sono annidati: non vanno sommati tra loro.

La registrazione contiene 196 eventi applicativi, zero eventi scartati e circa 19,44 secondi tra avvio e stop. Il documento ha già 4096 livelli all'inizio. Mancano span di caricamento del file e salvataggio: il trace non misura tutto il caricamento iniziale o la durata di un salvataggio. Le coordinate/scale dei ridisegni cambiano durante la registrazione.

| Span | Campioni | p50 | p95 | Peggiore |
| --- | ---: | ---: | ---: | ---: |
| compositeView | 88 | 1,5 ms | 717,6 ms | 6.893,0 ms |
| composite | 9 | 697,7 ms | 6.868,0 ms | 6.868,0 ms |
| frame | 16 | 45,7 ms | 874,1 ms | 874,1 ms |
| layerPanel.render | 2 | 5,0 ms | 8,9 ms | 8,9 ms |

Percentili calcolati con nearest rank. I campioni mescolano preview, ridisegni piccoli e ridisegni più ampi: il p50 di `compositeView` non descrive una latenza interattiva stabile. I tempi sono render-only, non input-to-display.

I due peggiori ridisegni riguardano regioni di output 1490 × 396 e 1490 × 596 pixel a scala circa 0,4227. Non vengono ridisegnati tutti i 4096 × 4096 pixel del documento, ma il compositing resta costoso.

## Ridisegni 1 × 1

Sette delle nove chiamate `composite` hanno regione 1 × 1 pixel. Costano rispettivamente circa 790,4; 697,7; 668,2; 680,4; 690,3; 662,0; 759,7 ms. Ogni chiamata dichiara `layers:4096`, `split:0`, `top:32`.

Nel sorgente corrente:

- `Viewport.applyZoom()` invoca sia `paintScreen()` sia `paintCells()`.
- `paintCells()` non controlla se la figura Compressed è nascosta. Un holder senza estensione visibile produce il fallback `rect(0,0,1,1)`.
- `CellCache.draw()` chiama comunque `source.drawView()` prima di sovrapporre le celle compresse.
- `App.cellSource().drawView()` chiama il medesimo `Compositor.compositeView()` usato per la vista Clean.

Questa è una spiegazione concreta nel codice per ricomposizioni costose di una vista nascosta e per l'alternanza tra una vista reale e una vista di 1 × 1 pixel. Il trace non registra un identificativo della vista chiamante: l'attribuzione di ogni singolo span alla vista nascosta resta un'inferenza, da verificare con strumentazione o test mirati.

La durata elevata anche per un pixel mostra inoltre che una regione piccola non evita sufficientemente il lavoro sul documento, sui gruppi e sui loro effetti. Eliminare le chiamate nascoste da solo non garantisce la risoluzione dei due ridisegni da oltre cinque secondi.

## Memoria

Picchi dei contatori registrati:

| Contatore | Picco |
| --- | ---: |
| memory.tilesRaster | 865.871.584 byte, circa 825,8 MiB |
| memory.compositor | 873.724.320 byte, circa 833,2 MiB |
| memory.crunch | 140.067.076 byte, circa 133,6 MiB |
| memory.tilesHot | 21.126.144 byte, circa 20,1 MiB |
| document.heapMb | 538 MiB |

I contatori canvas stimano `width × height × 4`; sono categorie dell'app, non misure della RAM residente del processo. I picchi non sono tutti simultanei e heap/canvas non vanno sommati come categorie indipendenti. La presenza di molti canvas raster/compositor mentre pochi tile sono hot giustifica verifiche sulla materializzazione anticipata di canvas e maschere e sulla durata dei buffer.

## Limiti e interventi prioritari

Il tracer usa span applicativi e non contiene stack di campionamento CPU. Conferma dove viene speso il tempo a livello di funzione, ma non distingue all'interno di `composite()` traversal, singolo effetto, filtro, allocazione o attese del canvas. I long-task browser registrati arrivano a 945 ms, ma non includono i due grandi span di rendering: non costituiscono un inventario completo di tutti i blocchi.

Interventi da verificare:

1. Evitare il rendering della vista nascosta e il fallback 1 × 1 quando il viewport è vuoto.
2. Separare gli stati/cache della vista Clean e della preview Compressed, evitando che rettangoli diversi si invalidino a vicenda.
3. Misurare traversal/culling dei gruppi, stili di gruppo, adjustment e materializzazioni raster con span più specifici.
4. Ripetere le stesse azioni sul file originale, confrontando p50/p95/peggiore e heartbeat della UI dopo l'anteprima. Un semplice controllo di apertura con screenshot non verifica questa condizione.

Il precedente smoke test terminava dopo la comparsa dell'anteprima. Quella verifica non giustificava la conclusione che il progetto fosse utilizzabile a regime. Non occorre un altro trace dell'utente per confermare la presenza di questi blocchi; il file attuale è già sufficiente.

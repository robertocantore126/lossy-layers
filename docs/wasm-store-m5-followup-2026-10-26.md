# M5 ? misure sintetiche e limiti (26 ottobre 2026)

Scena di 128?128 px; 1.000, 5.000 e 10.000 layer da 8?8 px che condividono
una superficie immutabile e una tile. Nel terzo documento un layer ha drop shadow.
Tre coppie OFF/ON alternate nello stesso processo browser; nuovi client e scene
per ogni campione, store gi? inizializzato. Misura richiesta del frame ? frame
stabile; include avvio worker/snapshot/render, non input-to-display nativo.
La memoria JS ? `performance.memory.usedJSHeapSize` del main frame, approssimata:
non comprende gli heap dei worker n? la memoria WASM o l'intero browser.
Queste scene verificano il costo della metadata/renderizzazione a molti layer,
non la pressione memoria di migliaia di immagini indipendenti. Nessun default
viene modificato; questi dati non giustificano l'attivazione generale.

|Layer|Store GPU|Frame ms min (intervallo)|Texture GPU MiB|Heap main MiB intervallo|Upload bitmap / diretti|
|---:|:---:|---:|---:|---:|---:|
|1000|OFF|137.9 (137.9?183.1)|16.000|18.94?20.98|1 / 0|
|1000|ON|47.7 (47.7?127.3)|16.000|16.61?20.44|0 / 1|
|5000|OFF|179.7 (179.7?200.6)|16.000|18.50?24.41|1 / 0|
|5000|ON|75.8 (75.8?97.2)|16.000|20.90?26.80|0 / 1|
|10000|OFF|230.0 (230.0?254.4)|16.007|7.11?16.61|1 / 0|
|10000|ON|145.1 (145.1?173.2)|16.007|11.97?21.11|0 / 1|

Dati grezzi: `gpu-store-benchmark-2026-10-26.txt`. Il gate controlla che il
trasporto sia effettivamente `worker` OFF e `store` ON: entrambi usano WebGPU,
solo ON carica dal WASM. Tutti i 9 frame ON inviano zero bitmap e un upload diretto.

B4: dal codice `gpuUnsupported` le ricadute dichiarate sono matte non esadecimale,
adjustment diversi da levels/levels-io/invert/posterize/threshold/hue-saturation/
gradient-map, effetti senza kernel GPU, overlay gradient/pattern su raster oltre
1.048.576 pixel o non hot (runtime). Non sono state portate nuove famiglie di
shader. La suite GPU completa richiesta da B4 non ? stata eseguita in questa
passata, seguendo la richiesta di limitare i test: non si dichiara B4 chiuso.

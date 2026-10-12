# Avanzamento del porting

Branch: `feat/layer-locks-photocraft-porting`. Aggiornamento: 12 ottobre 2026.
Specifiche: [piano completo](photocraft-porting-plan.md).

## Livelli di regolazione — implementati

Le regolazioni colore esistenti ora creano veri layer parametrici: Brightness /
Contrast / Saturation, Levels, Hue/Saturation, Posterize, Threshold, Invert e
Gradient Map. Il pulsante Adjustments, Layer → New Adjustment Layer, i vecchi
comandi Filter → Adjust e il selettore Properties convergono sul nuovo comportamento.
Blur resta un filtro raster. Non si sostituiscono i pixel dei layer sottostanti.

I parametri si modificano dal pannello Properties; la miniatura e la selezione
della riga riportano a quel pannello. Ogni gesto slider è un passo Undo. Opacità,
blend, maschera dipingibile, visibilità, duplicazione, riordino e clipping sono
supportati. La maschera iniziale viene dalla selezione, altrimenti è bianca.
Il compositing conserva l'alpha del backdrop e applica la regolazione solo a ciò
che sta sotto nel suo contesto: Pass Through vede il backdrop esterno, un gruppo
isolato lo limita ai suoi contenuti. Merge Visible/Flatten incorporano il risultato.

Riferimento letto: PhotoCraft `crates/doc/src/adjust.rs`,
`crates/compose/src/lib.rs` (ramo `LayerContent::Adjustment` intorno alla riga 950).
Il modello e la semantica sono portati; gli algoritmi colore rimangono quelli
web esistenti. Il catalogo completo PhotoCraft (Curves, Exposure, Vibrance,
Selective Color, ecc.) resta nel piano. Non si dichiara parità numerica.

Il formato progetto sale a **6**, con tipo e parametri validati. Restano leggibili
i formati precedenti. Tipi sconosciuti o valori malformati vengono rifiutati.
I layer di regolazione si selezionano dal pannello, non con Auto-Select; il corpo
virtuale non è dipingibile/trasformabile. La maschera è dipingibile. Gli effetti
di stile su questi layer e Merge Down individuale non sono implementati: per
incorporare la regolazione si usano Merge Visible/Flatten.

Verifica: `npm run build` PASS e nove gruppi della nuova
`adjustments-regression.html` PASS in Chromium headless, tramite
`node scripts/run-browser-cdp-checks.mjs adjustments-regression`.
Verificati creazione dai vari ingressi, scope/riordino/gruppi, mask/eraser,
alpha parziale, clipping in entrambe le direzioni, blend/opacity, parametri e
Undo/Redo, copia indipendente, round trip, rifiuto tipi ignoti e merge/Undo.
Passate anche layers, raster-tools, transform-app, camera, tool-options e viewport.
Eventi sintetici e pixel reali Canvas2D; nessuna verifica manuale o misura di
prestazioni su grandi documenti. Il difetto Object Selection già documentato
resta fuori da questa modifica.

## W1 — camera e input: implementati

La vista usa ora `ViewCamera` in `src/core/view.ts`: centro in pixel documento
e zoom, indipendenti da scrollbar e dimensione del bitmap compresso.
`screenToDocument`/`documentToScreen` di Viewport sono la mappatura comune.
Il wrapper canvas e i suoi overlay si spostano insieme; i righelli si aggiornano
senza ricomporre né ricomprimere il documento.

- Rotella normale: pan verticale anche a Fit e fuori dai bounds documento.
- Trackpad deltaX: pan orizzontale; Shift+rotella converte il delta verticale.
- Delta wheel pixel/line/page normalizzati e pan raggruppato per animation frame.
- Ctrl/Meta+rotella: zoom al puntatore. Il comportamento esistente sopra la GUI
  continua a impedire che lo zoom del browser ridimensioni l'interfaccia.
- Opzione Mouse wheel nei tool Hand e Zoom: pan/zoom, salvata in localStorage
  quando disponibile e funzionante per la sessione se lo storage è bloccato.
- Space+drag, middle drag e Hand funzionano anche sullo spazio vuoto della vista.
- Space+frecce: pan di 40 CSS pixel, Shift 160; le frecce normali restano nudge
  di Move. I controlli editabili e i pulsanti mantengono la gestione di Space.
- Fit ricentra; cambio Clean/Compressed conserva centro/zoom. New/Open project
  ricentra a Fit. Il normale refresh dei pixel conserva la camera.
- Touch: un dito per pan, due per pinch attorno al punto medio. I contatti touch
  non disegnano; durante un tratto penna vengono ignorati per evitare input spurio.
- Blur, pointercancel e perdita di pointer capture rilasciano i gesti. I draft
  di brush, gradiente, marquee/lazo e transform non vengono applicati dal cancel;
  Move ripristina le posizioni e rimuove la duplicazione Alt non confermata.

## Verifica eseguita

`npm run build`: PASS (TypeScript, Vite e artefatto single-file).
`git diff --check`: PASS.

In Chromium headless sono passate queste dieci pagine:

```powershell
node scripts/run-browser-cdp-checks.mjs camera-regression viewport-regression transform-regression transform-app-regression magnetic-lasso-regression raster-tools-regression layers-regression selection-ui-regression annotations-app-regression tool-options-regression
```

Il nuovo `camera-regression` contiene otto gruppi: matematica camera e inversa,
pan a Fit con unità/isolamento pannelli, zoom/preferenza/Fit, tre percorsi Hand,
focus e tastiera, annullamento Move/Alt-copy, annullamento draft e touch/pinch.
La fixture strumenta `App.refresh`: pan e rotella di navigazione producono
**zero chiamate di compositing/encoding e nessuna voce Undo** nel caso provato.
Questo è un controllo del flusso, non una misura di latenza o FPS.

`viewport-regression` verifica anche coordinate della selezione nella vista
Compressed con bitmap ridotto, zoom ancorato, GUI invariata e camera condivisa.
Le altre pagine verificano che lo spostamento dal layout scrollabile non abbia
rotto transform, layer, strumenti raster e annullamento delle selezioni asincrone.

Non sono stati provati dispositivi fisici, browser mobili o un'interfaccia
interattiva tramite CUA. Non sono stati eseguiti benchmark di memoria o input→present.
Il difetto Object Selection documentato nella
[validazione precedente](layer-task-validation.md) non è stato modificato e
non viene incluso tra le suite passate di questo aggiornamento.

## Lavoro successivo e limiti ancora aperti

W1 non è dichiarata chiusa nella sua interezza: restano l'unificazione completa
del CommandBus e della policy lock per tutte le mutazioni strutturali/attributi.
L'autoscroll al bordo durante selezioni è in W2. La camera non implementa ancora
rotazione/flip della vista e la preferenza pan da tastiera non è rimappabile.

Alcuni tool ereditati preparano un canvas o registrano History già a pointerdown:
il cancel ora impedisce la scrittura del draft, ma può lasciare una voce Undo
ridondante o una superficie lazy materializzata. La transazione per gesto va
completata nel lavoro su History/brush; non è un effetto dei gesti di navigazione.
Gli overlay conservano il limite bitmap preesistente di 2048 px per lato:
la resa di maniglie molto ingrandite richiede il rendering chrome nella viewport.

Prossimo blocco: policy comandi/lock, quindi W2 con multiselezione dei layer,
Arrange basato sull'albero e completamento dei contratti lazo/crop.

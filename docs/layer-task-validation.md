# Validazione del task layer e del confronto PhotoCraft

12 ottobre 2026 — branch `feat/layer-locks-photocraft-porting`.

## Risultato

Lock e albero layer completati sulla base del lavoro ereditato dalla sessione precedente; build di produzione riuscita. Nuova regressione layer: **7 gruppi di controlli passati** in Chromium headless. La suite estesa comprende **11 pagine: 10 passate, una fallita**; complessivamente 68 gruppi riportano PASS prima del fallimento noto di Object Selection. Il codice PhotoCraft è stato soltanto letto.

Artefatti generati: `dist/index.html` e `dist/artifact.html` (directory ignorata da Git). Preview locale avviata con `npm run dev -- --host 127.0.0.1 --port 5173 --strictPort`, URL `http://127.0.0.1:5173/`.

## Matrice delle verifiche layer

| Area | Evidenza eseguita | Esito / limite |
|---|---|---|
| Picking e lock | `layers-regression`: layerAt, contextLayers, selezione dalla riga del pannello | PASS; lock completi e posizione esclusi dalla tavola; gli altri flag condividono lo stesso controllo |
| Pennello bloccato | Dispatch reale dell'App, canvas identity e History | PASS, nessuna scrittura o Undo |
| Posizione | Controlli Scale assenti, nudge rifiutato, comando flip rifiutato | PASS |
| Maschere | Add mask e stroke mask sotto Lock All | PASS; policy centralizzata anche nei metodi mask |
| Alpha lock | Tratto su alpha 128 e aree vuote, eraser rifiutato, Undo | PASS; non solo pixel completamente opachi |
| Clipping | Pixel interno/esterno, base nascosta e hit-test | PASS; base-gruppo ed FX avanzati restano nel piano |
| Revisione/cache | Modifica clip e passThrough | PASS, identità composito cambia |
| Gruppi | Normal Pass Through al 100%, isolato al 50% | PASS; non certifica Pass Through al 50% con figli Multiply |
| Stili gruppo | Color Overlay sul composito | PASS; non certifica tutte le famiglie/parametri |
| Properties gruppo | Nessun Add mask | PASS; la maschera di gruppo è ancora assente per progetto |
| Duplicazione nested | Remapping padre/figlio su due livelli | PASS |
| Ungroup | Gruppo spostato tra fratelli, confronto pixel prima/dopo senza FX di gruppo | PASS |
| Delete/Undo | Eliminazione sottostruttura e ripristino | PASS |
| Progetto | PNG, tree, flag, clipping e style v5; lettura flat legacy; rifiuto ciclo | PASS |

Il pannello contiene quattro lock; pixel e trasparenza sono disabilitati sul gruppo, che non ha pixel propri. I gruppi possono usare Lock All e Position. Qualunque lock effettivo esclude il layer dal picking, come richiesto dall'utente. La selezione dal pannello rimane possibile.

## Suite estesa

Comando eseguito:

```powershell
node scripts/run-browser-cdp-checks.mjs layers-regression transform-regression transform-app-regression viewport-regression magnetic-lasso-regression raster-tools-regression annotations-regression annotations-app-regression selection-ui-regression object-selection-regression tool-options-regression
```

| Pagina | Esito |
|---|---|
| layers-regression | PASS, 7 gruppi |
| transform-regression | PASS, 6 gruppi |
| transform-app-regression | PASS, 4 gruppi |
| viewport-regression | PASS, 6 gruppi |
| magnetic-lasso-regression | PASS, 6 gruppi |
| raster-tools-regression | PASS, 14 gruppi |
| annotations-regression | PASS, 5 gruppi |
| annotations-app-regression | PASS, 4 gruppi |
| selection-ui-regression | PASS, 8 gruppi |
| object-selection-regression | FAIL dopo 5 gruppi passati: oggetto esterno disconnesso incluso |
| tool-options-regression | PASS, 3 gruppi e costruzione opzioni dei 41 tool |

Log integrale: [browser-validation.txt](porting-evidence/browser-validation.txt). Il comando completo restituisce exit code 1: non è una suite interamente verde.

Per Object Selection la fixture usa Sample All Layers e disabilita Refine Edge per isolare l'interpretazione della maschera sintetica. Nel caso fallito, un oggetto fuori dalla box ma entro il margine SPILL viene mantenuto. Non corretto in questo task: riportato come difetto e criterio di porting nella sezione selezioni del [documento completo](photocraft-porting-plan.md). Non sono stati scaricati/eseguiti modelli reali per certificare qualità di selezione fotografica.

Correzioni delle fixture obsolete: la navigazione dichiarava `canvas/holder` dopo l'uso; alcuni test mancavano del marcatore terminale ALL PASS richiesto dal runner CDP; Transform assumeva annullamento al cambio tool, mentre l'implementazione ereditata applica il draft; le annotazioni scambiavano i nuovi transform controls di Move per marker rimasti visibili. Le nuove asserzioni controllano i dati/guide appropriati e l'Undo, senza eliminare il caso Object Selection fallito.

Dopo gli ultimi cambiamenti UI minori sono stati rieseguiti `npm run build` e `layers-regression tool-options-regression`: entrambi PASS. `git diff --check` non segnala errori di whitespace.

## Confini dell'evidenza

Canvas2D ed eventi App sono stati eseguiti nel browser headless con tempo reale. I browser interattivi disponibili tramite CUA risultavano assenti (`apps: [], browsers: []`): nessuna ispezione visuale manuale o screenshot del pannello è dichiarata. Non sono stati misurati latenza, memoria a grandi dimensioni o comportamento di penna/trackpad/levetta fisica. Non è stato eseguito PhotoCraft nativo; il confronto è sorgente-versus-sorgente e il manifest registra l'esatta provenienza.

Le modifiche ereditate a Object Selection/colourObjects e Move/Transform sono conservate nel branch insieme alle dipendenze necessarie, senza attribuirle tutte al lavoro di questa sessione. File personali o ausiliari già non tracciati, `.freebuff/` e `zz-donut.png`, sono lasciati intatti e fuori dal commit.

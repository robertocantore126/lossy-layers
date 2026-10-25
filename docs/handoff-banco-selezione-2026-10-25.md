# Banco della selezione oggetto — passaggio di consegne, 25 ottobre 2026

Documento per chi riprende il lavoro. Descrive cosa esiste, cosa è stato verificato e cosa no, e le trappole già pagate — così non vanno pagate due volte.

## Stato

- Checkout: `C:\Users\39389\Desktop\lossy-layers`, branch `perf/performance-plan-2026-10-16`.
- Tutto il lavoro qui descritto è **non committato**. Nessun push, nessun merge.
- Photoshop **26.5** installato (`C:\Program Files\Adobe\Adobe Photoshop 2025`), Node **25.2.1**, Chrome headless.
- `public/bench/` è **vuota**: i casi veri non esistono ancora. Il banco è finito e provato, ma non ha misurato nulla di reale.

## L'obiettivo

Misurare l'Object Selection dell'app contro le risposte di Photoshop, e — questa è la parte che è stata aggiunta — dire **come** un caso sbaglia, non solo quanto.

Il "quanto" (IoU e boundary F) esisteva già. Un punteggio dice che un caso è a 0.81, non se il bordo è troppo largo, troppo stretto, spostato, o se il modello ha risposto un altro oggetto. Le quattro cose si aggiustano in quattro punti diversi del codice, quindi un numero che le confonde non serve a nulla.

## File nuovi

| File | Cosa fa |
|---|---|
| [scripts/selection-bench.html](../scripts/selection-bench.html) | La pagina che misura. Legge `public/bench/manifest.txt`, per ogni caso esegue il tool vero e stampa punteggi + referto. |
| [scripts/bench-metrics.mjs](../scripts/bench-metrics.mjs) | IoU, boundary F, trasformata di distanza, e la regola che decide se una maschera va letta sull'alpha o sulla luminanza. |
| [scripts/bench-metrics.test.mjs](../scripts/bench-metrics.test.mjs) | Test in Node del modulo sopra, senza browser. |
| [scripts/bench-diagnosis.mjs](../scripts/bench-diagnosis.mjs) | Il referto: direzione dell'errore, pezzi mancanti/inventati con posizione, rim, curva del bordo, confronto con i gate. |
| [scripts/bench-diagnosis.test.mjs](../scripts/bench-diagnosis.test.mjs) | 39 controlli su forme con l'errore noto per costruzione. |
| [scripts/run-selection-bench.mjs](../scripts/run-selection-bench.mjs) | Pilota il browser headless via CDP, con un profilo persistente (i modelli si scaricano una volta sola). |
| [scripts/ps-export-selections.jsx](../scripts/ps-export-selections.jsx) | Script Photoshop che salva la selezione attiva come PNG e aggiorna `manifest.txt`. |
| [scripts/test-ps-export.ps1](../scripts/test-ps-export.ps1) | Pilota Photoshop via COM e verifica che lo script esporti davvero quello che deve. |

## File modificati

| File | Modifica |
|---|---|
| [src/tools/objectSelect.ts](../src/tools/objectSelect.ts) | `0.25` è diventato `SUBJECT_FILL` con un nome; `GATES` esportato (le soglie spedite, perché il banco le legga invece di copiarle). |
| [.gitignore](../.gitignore) | `public/bench/`, `scripts/.bench-profile/`, `.ps-probe/`. |

## La catena

1. In Photoshop: apri l'immagine, disegna la selezione (`Select > Subject`, oppure il tool Object Selection con un box), lancia lo script da `File > Scripts > Browse...`.
2. Lo script scrive `<nome>__<kind>.png` (bianco = selezionato) e una riga in `manifest.txt`: `image|kind|mask|x0,y0,x1,y1`.
3. Copia immagini, maschere e manifest in `public/bench/`.
4. Avvia il dev server e il banco (comandi sotto). Per ogni caso il banco esegue il tool dell'app e confronta.

Il manifest è gestito dallo script: rilanciare un caso sostituisce la sua riga invece di aggiungerne una seconda. La chiave è `nome immagine + kind`, quindi lo stesso file può comparire due volte, una per `subject` e una per `box`.

## Comandi

```bash
# test dell'esportatore contro Photoshop (11 controlli, istanza propria, la tua non viene toccata)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-ps-export.ps1

# test in Node dei due moduli
node scripts/bench-metrics.test.mjs
node scripts/bench-diagnosis.test.mjs

# il banco vero (scarica i modelli al primo giro, poi li tiene in cache)
npm run dev -- --host 127.0.0.1 --port 5173
node scripts/run-selection-bench.mjs

# regressione UI della selezione
node scripts/run-browser-cdp-checks.mjs object-selection-regression
```

`CHROME_PATH` se il browser non è nei percorsi di default, `LOSSY_TEST_BASE_URL` per un'altra porta, `BENCH_TIMEOUT_MS` per allungare il limite (default 20 minuti).

## Cosa è stato verificato, e come

- **L'esportatore, contro Photoshop 26.5 vero** (`test-ps-export.ps1`, 11 controlli): rettangolo → 5000 px bianchi, bounds `50,25..149,74`, zero grigi intermedi; ellisse con feather 2 → 50 sfumature conservate, bordo `60,30,140,70`. La verifica legge il PNG scritto con System.Drawing e conta i pixel: non si fida dei sampler di Photoshop.
- **Il banco, end-to-end**, su un caso sintetico creato in Photoshop, con i modelli veri su WebGPU: punteggi, referto completo, gate. Questo giro ha trovato due difetti nel referto (sotto).
- **I moduli in Node**: 39 controlli sulla diagnosi, i test sulle metriche (incluso il caso "maschera opaca letta sulla luminanza").
- **`tsc --noEmit` pulito**, `object-selection-regression` verde dopo la modifica al tool.

## Le trappole pagate

**Photoshop, scripting.** Tre cose non funzionano come sembrano, e la prima produce un guasto silenzioso:

1. `channel.duplicate()` **senza destinazione non crea un documento**: restituisce un `Channel`. L'idioma "duplica il canale e il documento è la maschera" non esiste.
2. `selection.load` di un canale **in un documento diverso** dà una selezione vuota, senza errori. `fill` non dipinge nulla e la maschera esce tutta nera (in un documento Grayscale, tutta bianca). La ricetta che funziona mette store e load **dentro la stessa copia del documento**, che porta con sé il canale: l'immagine originale non viene toccata, e la copia viene sempre chiusa.
3. `colorSampler.gray` **mente** sui documenti RGB: riportava la maschera corretta come invertita. Qualunque verifica va fatta sul file scritto, non sui sampler.

**Il banco.** `coverage()` leggeva il canale alpha. Photoshop salva maschere **opache** in bianco e nero: ogni pixel risultava selezionato, quindi un riferimento perfetto avrebbe dato IoU 1 contro qualunque risposta. Ora la regola è per immagine — se c'è trasparenza è alpha, se l'immagine è opaca è luminanza. Era il difetto più grave dei tre, perché avrebbe reso plausibile ogni misura.

**Il tool.** In un documento Grayscale i canali non sono "selezioni salvate": è il motivo per cui l'esportazione va registrata in RGB.

## Come funziona il referto

Tre domande, nell'ordine che le restringe.

1. **In che direzione?** Riferimento meno risposta = mancato, risposta meno riferimento = inventato. Entrambe le quote sono sull'area del riferimento, così si confrontano: una maschera che ha perso un quinto e guadagnato un decimo è "stretta", non "larga". Un caso può essere entrambe le cose, e allora è `mixed`.
2. **Quale pezzo?** I pixel mancanti e inventati vengono divisi in componenti connesse a 4 vie (un contatto diagonale è due pezzi, perché è così che si separano gli arti di una figura), le più grandi per prime, ognuna con lato del fotogramma e distanza dal box.
3. **Perché?** Due indizi. Un *rim* di pixel inventati che avvolge il contorno dell'oggetto è un bordo cresciuto, non un oggetto aggiunto; un boundary F che risale allargando la tolleranza è un bordo spostato di pochi pixel, non una forma sbagliata.

Poi i gate: per i casi con box, il banco ricalcola le tre quantità che il tool confronta (`share`, `fill`, `fits`) e le stampa accanto al limite vero, letto da `GATES`. Se un gate non passa, il referto dice di quanto andrebbe spostato (`flipTo`, arrotondato verso l'esterno di un millesimo perché il limite non cada esattamente sul valore misurato).

### Due correzioni che ha trovato l'esecuzione vera

Nessun test a tavolino le aveva viste:

- **Il rim era misurato sulla profondità** (distanza media dal bordo), con soglia 4 px. Un bordo ingrassato di 10 px ha profondità 5.6 e non veniva chiamato rim. Ora conta **quanto perimetro avvolge** (≥ 50%), che è ciò che distingue un bordo cresciuto da un pezzo di un altro oggetto; la profondità serve solo a escludere un rim così spesso da essere una regione a sé.
- **Un bordo ingrassato veniva descritto come "spostato"**, che manda a cercare un offset inesistente. Il discriminante è la proporzione fra le aree (`sizeRatio`): una risposta della stessa dimensione in posto sbagliato perde circa quello che inventa, una più grossa non perde quasi nulla. Ora dice "stessa forma, bordo più grosso (+35 % di area)".

## Limiti, dichiarati

- **`MODE = 'batch-subject'` dell'esportatore non è provato.** Il test esercita `saveMask`, cioè la parte che serve alla modalità `current`. Il comando di menu Select Subject via `executeAction('selectSubject')` è una congettura: la modalità che si usa davvero è `current`.
- **Il referto non dice quale delle due maschere ha ragione.** Dice quanto si discostano. Nel caso sintetico era *Photoshop* a sbagliare (maschera disegnata 10 px più piccola) e il banco ha correttamente chiamato "bordo grosso" la risposta del tool. Con riferimenti veri il dubbio non si pone, ma va ricordato prima di leggere i numeri come colpe.
- **La frase di routing è cauta di proposito.** Dice quale soglia cambierebbe il percorso, non che l'altro percorso sia migliore: il banco non esegue i passaggi separatamente, quindi non può saperlo.
- **Discrepanza aperta sulla statua**: headless 0.169 di copertura contro 0.273. Riguarda la selezione dell'app, non l'esportazione, e non è spiegata.

## Da fare, in ordine

1. **I casi veri.** 10–20 immagini in `public/bench/`: persone, oggetti in mano, illustrazioni, sfondo pulito e disordinato. Per ognuna una `Select > Subject` oppure un box con Object Selection. Senza questi, tutto quanto sopra misura solo forme sintetiche.
2. **La tabella d'insieme.** Oggi il referto è per caso. Manca l'aggregato che dica "su 15 casi, 9 sbagliano il bordo, 3 perdono un pezzo, 3 rispondono un altro oggetto" e quale soglia conviene muovere. `bench-diagnosis.mjs` ha già i campi per farlo; manca chi li somma.
3. **I passaggi separati.** Esporre la cascata come metodi indipendenti e far misurare al banco `pictureMask` e `shapeAnswer` sullo stesso caso, così la frase di routing può anche dire quale avrebbe vinto. È il passo che rende il banco capace di consigliare, non solo di descrivere.

## Nota su chi legge

I commenti nel codice sono in inglese, come il resto del repository; la documentazione è in italiano. Lo stile dei commenti in questo progetto dice *perché*, non *cosa* — e diverse scelte qui sopra esistono solo per una trappola già pagata, quindi vanno lette prima di "semplificarle".

# Cosa manca a Lossy Layers per la qualità dei tool di PhotoCraft

Guida operativa per agenti che devono chiudere il divario. Aggiornata al 25
ottobre 2026. Riferimenti: [inventario dei 47 tool](photocraft-tool-mapping.md),
[piano di porting](photocraft-porting-plan.md), [avanzamento](porting-progress.md).

Questo documento non ripete il piano: lo rende **eseguibile**. Ogni scheda dice
cosa manca, perché la qualità cala, quali dati servono, come si accetta il
lavoro e dove si sbaglia.

Copre **due dimensioni distinte**: il comportamento dei tool (§5, §6) e
l'interfaccia che li rende usabili (§11). Un tool al 90 % dietro una GUI al 40 %
viene percepito peggiore di un tool al 70 % dietro una GUI chiara: l'utente non
sa cosa sta perdendo, e sa benissimo cosa non trova.

---

## 0. Regole per chi usa questo documento

1. **Le schede sono indipendenti, l'ordine no.** §4 è il grafo delle dipendenze e
   §7 l'ordine in blocchi: fare Q03 prima di Q01 brucia una settimana e produce
   codice da rifare.
2. **Un tool che c'è non è un tool che è uguale.** La toolbar ha già 41 voci; il
   divario di qualità sta quasi tutto in §5 e §11, non nell'elenco dei tool.
3. **Ogni affermazione su PhotoCraft viene dai documenti di porting**, che hanno
   letto il sorgente Rust (`C:/Users/39389/Documents/XuanZhi9/photocraft`, HEAD
   `b805a80`) il 12 ottobre 2026. Questo documento non ha riaperto quel
   checkout e non ha eseguito l'app nativa. Non presentare quindi quelle righe
   come misure: sono Specifiche di porting.
4. **I documenti di porting sono una baseline, non lo stato attuale.** Alcuni gap
   che vi figurano (multiselezione dei layer, livelli di regolazione, progetto
   binario) sono stati chiusi dopo. Lo stato verificato è §2.
5. **Non dichiarare parità fotografica senza una prova fotografica.** Una
   fixture Canvas2D su forme sintetiche certifica il comportamento del codice,
   non la resa su una foto.

### Livelli di evidenza (convenzione del piano, qui riusata)

| Sigla | Significato |
|---|---|
| **S** | confermato nel sorgente, con percorso e simbolo |
| **B** | coperto da una regressione sintetica in Chromium headless |
| **P** | proposta di porting: non esiste ancora |
| **V** | richiede verifica interattiva, misura o prova fotografica |

---

## 1. Cosa significa "qualità" qui

Cinque cose distinte, che si sbagliano a confondere:

| Dimensione | Domanda | Come si misura |
|---|---|---|
| **Fedeltà dell'algoritmo** | fa la stessa cosa del nativo? | confronto per parametri e output, non per nome |
| **Copertura dei controlli** | ci sono le manopole che servono? | elenco dei parametri, uno per uno |
| **Editabilità** | posso tornarci domani? | round trip del progetto senza appiattire |
| **Dose e determinismo** | il risultato dipende dal tool o dalla velocità del mouse? | due gesti lenti e veloci sullo stesso tratto |
| **Prestazioni** | regge il documento vero? | p50/p95 input→present sul carico dichiarato |

---

## 2. Stato verificato (25 ottobre 2026)

| Fatto | Valore | Fonte |
|---|---|---|
| tool registrati | **41** = 25 individuali + 10 `retouchTools` + 6 `shapeTools`, Transform incluso | `src/ui/app.ts:269-295` |
| varianti PhotoCraft | 47 → **7 assenti**, 1 aggiunto | `photocraft-tool-mapping.md` |
| tipi di layer | `paint`, `image`, `group`, `adjustment` | `src/io/project.ts` (`checkProject`) |
| modi di fusione | 17, inclusi i quattro componenti | `src/core/types.ts` (`BLEND_MODES`) |
| progetto | container `.lossy` v1, manifest **v8**, tile 256² RGBA planari+delta, deflate, CRC-32 per chunk | `src/io/container.ts` |
| salvataggio | write verificato: SHA-256 a blocchi prima e dopo la scrittura | `src/io/fileAccess.ts` |
| undo | snapshot con pixel condivisi (COW), default 30 stati, budget in byte dietro flag `histBudget` | `src/core/history.ts` |
| profondità | **8 bit canale**, nessun ICC/CMYK/16 bit | assenza di `colorSpace`/`icc` in `src/` |
| import | ricampionato sopra **8192 px** di lato | `src/core/store.ts` (`MAX_IMPORT`) |
| documento | lato massimo 16384 (**32767** con flag `tiles`) | `src/core/store.ts` |
| export | JPEG dal pannello crunch, **q24 di default**, con le sue passate | `src/ui/app.ts`, `src/pipeline/builtinCodecs.ts` |
| pagine HTML in `scripts/` | 57, la maggior parte di regressione | glob |

Conseguenza da tenere presente: i limiti di §2 sono il **pavimento**. Alcune
schede (Q07, Q14) chiedono più precisione di quanta ne offra un composito a 8
bit: vanno progettate tenendo conto del pavimento, non come se non esistesse.

---

## 3. Le classi del divario

| Classe | Definizione | Schede |
|---|---|---|
| **A — assente** | il tool non esiste | Q01, Q02, Q03, Q16, Q17 |
| **B — approssimato** | il tool esiste, l'algoritmo è un surrogato locale | Q06, Q07, Q09, Q10, Q13, Q15, Q18 |
| **B/E — approssimato + libreria** | algoritmo incompleto e nessun modello condiviso | Q14 |
| **C — non editabile** | il contenuto è rasterizzato e non si riprende | Q04, Q05 (e Q03 come prerequisito) |
| **D — dose/input** | il risultato dipende dalla frequenza degli eventi, non dal gesto | Q08, Q12 |
| **E — infrastruttura** | manca la cosa che rende utili tutti gli altri | §6 T01–T08 |
| **F — UX/GUI** | il comportamento c'è, l'interfaccia non lo comunica | §11 U01–U14 |

---

## 4. Il grafo delle dipendenze

```
T01 modello contenuto (LayerContent)
 ├── Q03 path (Pen, PathSelection)
 │     ├── Q02 Linework SAI
 │     └── Q04 shape parametriche (+ SVG)
 ├── Q05 testo editabile
 └── (dopo) smart object

T02 input del pennello (coalesced, pressure/tilt, stabilizzatore, seed)
 ├── Q01 SaiBrush
 ├── Q15 pixel-perfect
 └── Q12 dose per distanza

T03 canali/Quick Mask/selezione salvata
 ├── Q06 magnetico (ancore e revisione)
 └── Q13 eraser con Limits

Q03 + T03 ──► conversione path↔selezione (sblocca Q04 come maschera)

Q07 healing ──► Q08 clone (stato sorgente condiviso)
```

Regola operativa: **una scheda che dipende da una non chiusa si scrive come
"non avviabile"**, non si approssima con un ramo speciale. I rami speciali sono
il modo in cui questo port ha già accumulato i gap di classe B.

---

## 5. Schede

Legenda priorità: **P0** affidabilità quotidiana, **P1** profondità di editing,
**P2** motore/documenti, **P3** specialistico. Fra parentesi la fase del piano.

### Q01 · SaiBrush — motore acquerello (A) · P1 · W6
- **Cosa manca:** tre punte (Brush/Watercolor/Marker) con mixing, dilution,
  persistence, texture e stabilizzatore dedicato.
- **Perché la qualità cala:** non è una punta mancante, è un **modello di pittura**
  mancante. Oggi si disegna uno sprite semitrasparente; l'acquerello deposita
  pigmento che *resta* e viene *ripreso* dal tratto successivo.
- **Dati/API:** buffer di pigmento per layer (`Float32Array` o `u8` a 2 canali:
  quantità e colore), `StrokePoint{pressure,tilt,twist,time}`, parametri
  `mixing/dilution/persistence/texture`, seed per il jitter.
- **Accettazione:** un tratto chiaro che si scurisce ripassando; bordo rosso su
  blu che vira al viola dove i due si toccano; due esecuzioni con lo stesso seme
  danno pixel identici; il pigmento sopravvive a un `undo` + `redo`.
- **Trappole:** non riusare il compositing standard per il pigmento — va tenuto
  fuori dal canvas di destinazione finché il tratto non è chiuso, altrimenti
  l'Undo deve riscrivere pixel che l'utente sta ancora guardando.

### Q02 · Linework (A) · P2 · W6
- **Cosa manca:** layer con curve editabili, nodi, pressione; modalità
  Curve/Line/Edit/Pressure; commit con doppio clic.
- **Dipende da:** Q03. Senza un modello di path, "linework editabile" diventa
  un altro raster.
- **Accettazione:** una curva disegnata resta a 3 nodi dopo riapertura del
  progetto; spostare un nodo cambia il tratto senza ricampionare il resto.

### Q03 · Pen + PathSelection — sistema di path (A) · P1 · W6
- **Cosa manca:** subpath aperti/chiusi, fill rule, ancore con maniglie
  collegate o indipendenti, selezione nodo/path, add/delete/convert anchor,
  transform, conversione path↔selezione.
- **Dati:** `PathDefinition{subpaths:[{anchors:[{x,y,in,out,type}],closed}],fillRule}`;
  rasterizzatore scanline con AA in worker.
- **Accettazione:** un path importato e uno disegnato si comportano uguale;
  convertire path→selezione e tornare indietro non perde l'ordine dei nodi;
  il transform di un path non lo rasterizza.
- **Trappole:** la conversione selezione→path richiede thinning + semplificazione
  (marching squares + RDP). È la parte che tutti sottovalutano: senza, il Pen
  non può partire da una selezione e il tool resta a metà.

### Q04 · Shape parametriche (C) · P1 · W6
- **Cosa manca:** Rectangle/Ellipse/Triangle/Polygon/Line/CustomShape come
  **layer parametrici** con fill/stroke/raggio e parametri rieditabili; import
  SVG sanificato.
- **Perché la qualità cala:** oggi sono raster: dopo il commit il raggio dell'angolo
  è cotto nei pixel. Un designer lo scopre al primo ritocco e rifà la forma.
- **Accettazione:** crea un rettangolo raggio 24, riapri il progetto, porta il
  raggio a 8: la forma si aggiorna senza perdita di bordo; SVG importato che
  contiene `<script>` viene rifiutato con un messaggio, non eseguito.
- **Trappole:** sanitizzare l'SVG (niente script, niente riferimenti esterni,
  niente entità espanse) prima di parsare, non dopo.

### Q05 · Testo editabile (C) · P1 · W6
- **Cosa manca:** caret, selezione, IME, newline, point text vs paragraph box,
  font/size/weight/style, tracking/leading/align, run misti, fallback font
  visibile.
- **Perché la qualità cala:** il testo attuale è raster con limite 8 MP / 512
  righe. Una virgola sbagliata = rifare il layer.
- **Accettazione:** scrivi "Città", riapri, correggi in "Citta", il layer resta
  editabile e il font mancante è dichiarato in UI invece di degradare in
  silenzio.
- **Trappole:** `fillText` è rendering, non un editor: metriche, caret e
  selezione vanno costruite sopra `TextMetrics`, e l'IME va testato davvero
  (V). Non incorporare font senza licenza.

### Q06 · Magnetic Lasso — live-wire (B) · P1 · W2
- **Cosa manca:** solver a percorso minimo su una mappa di costo (gradiente di
  luminanza), finestra locale, ancore automatiche, parametri
  width/contrast/frequency, Backspace per segmento.
- **Stato attuale:** attrazione RGB locale con mappa bordi limitata a 1600 px.
  Su un'immagine grande il limite si vede: il laccio smette di agganciare.
- **Accettazione:** stesso contorno tracciato con lazo libero, poligonale e
  magnetico; il magnetico resta agganciato su un'immagine 4000 px e Backspace
  toglie un segmento, non tutto il tracciato.
- **Trappole:** la mappa va calcolata in worker, per ROI, con cache per revisione;
  ricalcolarla a ogni pointermove è il modo classico di bloccare il thread.

### Q07 · Spot Healing / Healing (B) · P1 · W5
- **Cosa manca:** ricostruzione content-aware. Oggi: blend di colore ad anello
  (spot) e clone con correzione locale (healing). Nessuno dei due è un solver.
- **Perché la qualità cala:** su texture ripetute e bordi forti il surrogato
  lascia una macchia piatta o un alone; è esattamente il caso in cui si usa il
  tool.
- **Minimo onesto:** ricerca di patch per SSD in un anello attorno al ROI
  (PatchMatch semplificato) + fusione ai bordi in dominio gradiente
  (Poisson-lite). Non serve l'ultima generazione: serve che il bordo non si
  veda.
- **Accettazione (fotografica, V):** graffio su cielo liscio, macchia su erba,
  filo su giacca a righe; tre casi, tre immagini, nessun alone misurabile a
  schermo. Progress e Cancel durante il calcolo.
- **Trappole:** 8 bit. La fusione Poisson in 8 bit introduce banding su gradienti
  lisci: lavora in float sul ROI e quantizza una volta al commit.

### Q08 · Clone Stamp (D) · P1 · W5
- **Cosa manca:** aligned/non-aligned, sample current/current+below/all,
  offset/scala/rotazione della sorgente, overlay di allineamento.
- **Stato attuale:** solo la superficie attiva, nessun allineamento.
- **Accettazione:** sorgente con offset che resta coerente su più tratti;
  cambiare layer invalida la sorgente invece di campionare il layer sbagliato;
  il preview del clone non entra mai nei campioni.
- **Trappole:** lo stato della sorgente deve vivere fuori dal tool attivo, o
  cambiare tool lo perde.

### Q09 · Smudge (B) · P2 · W5
- **Cosa manca:** un buffer di colore **trasportato** lungo il tratto (finger
  painting) con rate/flow; oggi è fusione di pixel spostati, che su passaggi
  ripetuti impasta invece di strisciare.
- **Accettazione:** passando tre volte su un bordo netto, il colore si allunga
  con opacità decrescente e l'ultimo passaggio non "mangia" il precedente.

### Q10 · Dodge / Burn / Sponge (B) · P1 · W5
- **Cosa manca:** range tonali Shadows/Midtones/Highlights con falloff,
  Exposure in stop, Protect Tones; per lo Sponge Saturate/Desaturate e Vibrance.
- **Perché la qualità cala:** senza range, schiarire i mezzitoni brucia le alte
  luci. È il motivo per cui il tool nativo ha quel selettore.
- **Accettazione:** su una rampa tonale, "Shadows" cambia solo la metà scura e
  lascia 240–255 intatti; Protect Tones riduce l'effetto sui due estremi.

### Q11 · History Brush (B) · P1 · W5
- **Cosa manca:** pannello History con stati nominati e sorgente scelta
  esplicitamente; invalidazione delle sorgenti dopo crop o cambio dimensioni.
- **Stato attuale:** appunta lo stato pre-Undo più recente, con un bottone per
  riappuntare.
- **Accettazione:** scegli lo stato 4 nello storico, dipingi, l'area torna a
  quello stato e non all'ultimo; dopo un crop la sorgente è dichiarata non più
  valida invece di dipingere coordinate sbagliate.

### Q12 · Dose per distanza (D) · P0 · W3
- **Cosa manca:** Blur, Sharpen, Smudge, Dodge e Burn applicano la forza **per
  evento di puntatore**. Muovendo piano si ottiene un effetto molto più forte
  che muovendosi veloce.
- **Perché conta:** è il difetto più facile da notare e il più facile da
  correggere: si accumula una dose in pixel documento e si applica a passi
  fissi.
- **Accettazione:** lo stesso tratto a 200 e a 2000 px/s produce una differenza
  di effetto entro il 5%; un tratto fermo non continua a scurire.

### Q13 · Background / Magic Eraser (B) · P1 · W3
- **Cosa manca:** campionamento Continuous/Once/Background Swatch, Limits
  Discontiguous/Contiguous/Find Edges, Protect Foreground, antialiasing,
  opacità, Sample All Layers (in sola lettura sugli altri layer).
- **Stato attuale:** il Background campiona solo al primo punto e usa la forza
  come tolleranza; il Magic è flood/global con tolleranza.
- **Accettazione:** separare tolleranza da forza; il campione è mostrato;
  su un bordo morbido il risultato ha alpha graduata, non scalini; scrive solo
  sul target anche con Sample All Layers.
- **Trappole:** PhotoCraft ha policy particolari per il layer "Background" (nome
  e lock). Non copiarle implicitamente: qui serve un tipo o un flag esplicito,
  mai il riconoscimento dal nome.

### Q14 · Gradienti (B/E) · P1 · W4
- **Cosa manca:** cinque forme (linear/radial/angle/reflected/diamond), stop
  multipli con midpoint, stop di trasparenza, reverse, dither deterministico, e
  **una libreria comune** condivisa da tool, Gradient Fill, Gradient Overlay e
  Gradient Map.
- **Perché la qualità cala:** due colori e due forme coprono il caso da tutorial,
  non il lavoro. E senza libreria ogni gradiente si ricostruisce a mano.
- **Accettazione:** rosso→blu con alpha 0→1 e stop intermedi; cinque forme; un
  preset salvato sopravvive al riavvio del browser; il dither è identico fra due
  render dello stesso documento.
- **Trappole:** `CanvasGradient` non copre angle/reflected/diamond: kernel in
  worker, altrimenti restano fuori. Interpola l'alpha separatamente dai colori e
  fissa il trattamento premoltiplicato, o gli aloni scuri arrivano.

### Q15 · Pixel-perfect corner pruning (B) · P2 · W3
- **Cosa manca:** il pruning dei vertici SAI: un tratto diagonale di un pixel per
  volta deve restare largo un pixel, non due a scaletta.
- **Accettazione:** una diagonale a 45° a zoom 800% non ha pixel d'angolo in
  eccesso; l'Undo ripristina esattamente i pixel tolti.

### Q16 · Slice / SliceSelect (A) · P2 · W8
- **Cosa manca:** metadati di regione, naming, export multiplo, gestione delle
  sovrapposizioni.
- **Accettazione:** tre slice esportate in un colpo con nomi coerenti; una slice
  spostata non cambia le altre; il progetto ricorda le regioni.

### Q17 · Host plugin pennelli (A) · P3 · W9
- **Cosa manca:** il contratto host dei pennelli di PhotoCraft (risorse,
  lifecycle, sandbox). **Non è** l'host di codec `.js` che già esiste: quello
  registra metodi di compressione, non punte.
- **Accettazione:** un plugin che non rispetta il contratto viene rifiutato con
  un motivo; nessun codice di plugin gira sul thread UI.

### Q18 · Qualità delle selezioni AI (B/V) · P1 · W2
- **Difetto noto e riproducibile (S/B):** con raffinamento disattivato, la fixture
  "soft edge preserved, unrelated object excluded" **conserva un oggetto
  disconnesso esterno alla box** quando rientra nel margine di spill.
- **Cosa serve:** filtro per componenti con intersezione **effettiva** con la
  regione, conservando l'alpha morbida; poi prove fotografiche.
- **Accettazione:** la fixture passa; capelli e contorni colorati su tre foto
  reali non mostrano aloni; una risposta di una revisione vecchia non
  sovrascrive il documento.
- **Trappole:** non "aggiustare" la fixture. Se il test cambia per farlo passare,
  il difetto è ancora lì.

---

## 6. Trasversali (E)

Queste non sono tool, ma sono la ragione per cui i tool sembrano peggiori di
quello che sono.

### T01 · Modello di contenuto
Oggi `paint | image | group | adjustment` con un canvas raster per contenuto.
Serve la variante tipizzata:

```ts
type Content =
  | { type: 'raster'; assetId: string }
  | { type: 'group' }
  | { type: 'text'; text: TextDefinition }
  | { type: 'shape'; paths: PathDefinition[]; fill: Paint; stroke: Stroke }
  | { type: 'fill'; paint: Paint; placement: FillPlacement }
  | { type: 'adjustment'; adjustment: AdjustmentDefinition }
  | { type: 'smart'; sourceId: string; transform: Matrix3; filters: FilterInstance[] };
```

Non allocare un canvas full-document per i contenuti non raster; cache render
derivata per revisione e viewport. **Nessun tool di classe C è realizzabile
senza questo passaggio.** La migrazione deve mantenere il manifest leggibile
(v8 oggi) e rifiutare i tipi ignoti invece di appiattirli.

### T02 · Pipeline di input del pennello
`PointerEvent` con `getCoalescedEvents()`, pressione normalizzata, tilt/twist
dove disponibili, timestamp; seed fisso per il jitter; stabilizzatore con
latenza **dichiarata** (non nascosta). Senza questo, Q01 e Q15 sono impossibili
e Q12 non è misurabile.

### T03 · Canali, Quick Mask, selezione salvata
La selezione non è serializzata e non esiste un pannello canali: non puoi
salvare una selezione, nominarla, combinarla o riprenderla domani. Serve un
modello di canale alpha e un target unico condiviso da pennello, filtri e
gradienti.

### T04 · Profondità degli FX
Otto famiglie ci sono. Mancano: Satin, Pattern Overlay, **più istanze dello
stesso effetto** (oggi un campo per famiglia), Blending Options (Fill distinto da
Opacity, Blend If con split handles), e una **libreria di stili personali** —
`STYLE_PRESETS` è una factory nel codice: salvare un progetto non registra uno
stile.

### T05 · Catalogo regolazioni
Curves non esiste come editor completo; Levels non ha istogramma; mancano Color
Balance, Selective Color, Channel Mixer, LUT. Sono i cinque strumenti con cui si
corregge una foto.

### T06 · CommandBus e policy dei lock
`canRun(context, params)` con motivo, `preview/commit/cancel`, metadati Undo,
target e token di job. Menu, scorciatoie e UI devono passare dagli stessi
controlli. Oggi alcune azioni dirette bypassano il registry.

### T07 · Transazioni per gesto
Alcuni tool registrano History o materializzano una superficie **al
pointerdown**: il cancel impedisce la scrittura del draft ma lascia una voce
Undo ridondante. Documentato in [porting-progress.md](porting-progress.md).
Va chiuso prima di aggiungere altri tool, o il difetto si moltiplica.

### T08 · Contratto di prestazione
Kernel su ROI, mai letture full-canvas per dab; job in worker con trasferimento
buffer; token di revisione così un risultato vecchio non sovrascrive un
documento nuovo; Cancel reattivo. Target: pan/zoom p95 entro un frame a 60 Hz sul
carico di riferimento, draft del pennello entro 2 frame. Sono **obiettivi da
misurare**, non risultati.

---

## 7. Ordine consigliato

Sei blocchi. Ognuno ha un'uscita verificabile; nessuno si dichiara chiuso perché
il codice compila.

| Blocco | Contenuto | Dipendenze | Uscita verificabile |
|---|---|---|---|
| **D0 · Interfaccia di base** | U01, U02, U09, U10 | nessuna | anello del pennello; cursori per tool; ogni operazione oltre 300 ms ha progress e Cancel |
| **D1 · Igiene** | T02, T06, T07, Q12 | nessuna | dose indipendente dalla velocità; nessuna voce Undo da un gesto annullato |
| **D2 · Contenuto** | T01, Q03, Q04, Q05 | D1 | un progetto riapre con testo, shape e path **ancora editabili** |
| **D3 · Selezione** | T03, Q06, Q18, Q13 | D1 | stesso contorno con tre lazo; oggetto disconnesso escluso; eraser con Limits |
| **D4 · Ritocco** | Q07, Q08, Q09, Q10, Q11 | D3 | tre prove fotografiche per healing; sorgente clone stabile |
| **D5 · Pittura** | Q01, Q02, Q15 | D2 | acquerello deterministico; diagonale pixel-perfect; linework a nodi |
| **D6 · Coda** | Q14, Q16, Q17, T04, T05 | D2 | preset gradiente e stile che sopravvivono al riavvio; slice esportate |

Il piano colloca queste cose in W2–W9. La differenza non è il contenuto, è che
qui l'ordine è imposto dalle dipendenze invece che dalle fasi.

D0 e D1 si possono fare in parallelo e **vanno fatti prima**: sono le uniche
modifiche che migliorano tool già esistenti senza toccarne l'algoritmo.

---

## 8. Checklist comune di accettazione

Ogni scheda, prima di dirsi fatta:

- [ ] **Dati serializzabili** e migrazione del manifest; un progetto vecchio si apre.
- [ ] **Preview separata** dal documento; `Escape` non lascia pixel.
- [ ] **Un Undo per gesto**, e nessun Undo vuoto per un gesto annullato.
- [ ] **Invalidazione delle cache** (composito, celle, anteprima compressa) sulla revisione.
- [ ] **Selezione e lock rispettati**: il tool scrive dentro la selezione, non sotto alpha lock.
- [ ] **Layer offset/scala e maschera** provati, non solo il layer a coordinate zero.
- [ ] **Token di revisione**: una risposta vecchia viene scartata.
- [ ] **Tastiera**: il comando ha un'alternativa visibile nel menu, perché il browser può riservarsi la scorciatoia.
- [ ] **Nessuna dipendenza da hover o tasto destro** per una funzione essenziale.
- [ ] **Regressione** in `scripts/<area>-regression.html`, `PASS`/`FAIL` su `#result`.
- [ ] **Limite dichiarato** scritto nella UI, non solo nel commento del codice.
- [ ] **Feedback prima del click**: cursore o anteprima dice cosa succederà.
- [ ] **Annullabile**: `Escape` per il gesto, `Cancel` per l'operazione lunga, nessuno stato residuo.
- [ ] **Trovabile**: il comando è nel menu con la sua scorciatoia, e la scorciatoia ha un'alternativa visibile se il browser la riserva.
- [ ] **Accessibile**: etichetta, stato (`aria-pressed`/`aria-selected`) e focus visibile sul controllo nuovo.

---

## 9. Anti-pattern (ognuno ha già un precedente in questo repo)

| Anti-pattern | Perché è stato un problema |
|---|---|
| dichiarare parità perché la voce di menu c'è | l'inventario lo dice esplicitamente: "un omonimo nella toolbar non equivale allo stesso strumento" |
| `toDataURL` per una nuova via di encoding | in questo host `toBlob` è strozzato a ~1 s per chiamata, `toDataURL` a 2 ms — ma mente sul formato: va verificato il prefisso MIME, sempre |
| `toBlob` per un export nuovo | stessa gabbia: callback strozzata; vedi [web-optimization-plan.md](web-optimization-plan.md) |
| usare JPEG come formato intermedio dei layer | degrada il documento a ogni riapertura: il progetto usa deflate su RGBA proprio per questo |
| alzare `MAX_DOC` per imitare il nativo | un numero più grande non è capacità di elaborare il documento |
| leggere il canvas intero per ogni dab | il difetto che i worker e le celle esistono per evitare |
| aggiustare la fixture per farla passare | il difetto Object Selection è ancora lì per questo |
| introdurre un ramo speciale al posto della dipendenza | è così che una classe A è diventata una classe B |

---

## 10. Come si verifica

```powershell
npm run dev -- --host 127.0.0.1 --port 5173   # in un terminale
npm test                                       # typecheck + 23 pagine di regressione
node scripts/run-browser-cdp-checks.mjs <pagina>-regression
```

Le pagine scrivono su `<pre id="result">` e devono finire con `ALL PASS`; il
runner usa tempo reale, quindi `requestAnimationFrame` gira normalmente (il
runner `--dump-dom` con clock virtuale non è affidabile sulle animazioni degli
overlay).

Per le prestazioni ci sono già [performance-regression.html](../scripts/performance-regression.html)
e le pagine `gpu-*-regression`; per un confronto con un riferimento esterno c'è
[run-photopea-bench.mjs](../scripts/run-photopea-bench.mjs) (`npm run bench:photopea`).

Regola: **una build riuscita certifica la build; un test Canvas2D certifica la
fixture; un benchmark certifica il carico e la macchina dichiarati.** Nessuno
dei tre sostituisce gli altri.

---

## 11. UX e GUI

Le schede di §5 misurano cosa fa un tool. Queste misurano cosa l'utente riesce a
capire mentre lo usa. È un secondo elenco di difetti, non un reparto estetico: la
maggior parte di questi punti costa poche righe e cambia la percezione più del
lavoro su un algoritmo.

**Cosa c'è già** (verificato, non va rifatto): `aria-label` sui controlli,
`aria-pressed` sugli stati, `role="dialog"`/`aria-modal` sui dialoghi,
`aria-live` sulle barre di apertura e salvataggio, flyout con pressione
prolungata sulla strip, barra opzioni per tool con popover per i parametri lunghi,
pannello livelli con `tabIndex` e `aria-selected`, `:focus-visible` globale,
righelli, readout dello zoom, documento iniziale (`seedDocument`).

**Come si misura senza utenti:** cinque compiti scriptati, e per ognuno si
contano click, tasti e vicoli ciechi ("ho cercato il controllo e non c'era").
Una modifica di UX si accetta con il transcript dei cinque compiti, non con
un'opinione. I compiti: aprire un'immagine e ritagliarla; selezionare un
soggetto e mascherarlo; correggere l'esposizione di una zona; scrivere e
correggere una parola su un livello; esportare a una qualità scelta.

### U01 · Cursore del pennello (F) · P0 · D0
- **Cosa manca:** la tela ha solo `cursor: crosshair` (e `grab` quando il pan è
  armato). Nessun anello che mostri il diametro. `halfRadius()` in
  `src/core/brush-tip.ts` calcola esattamente il raggio da disegnare ed è
  **esportato e mai chiamato**: l'API c'è, il cursore no.
- **Perché conta:** senza anello la dimensione è un numero in una casella. A zoom
  400 % il crosshair non dice nulla sulla dimensione reale in pixel documento, e
  si dipinge a tentativi.
- **Accettazione:** anello di diametro `2 × halfRadius` in pixel schermo, secondo
  anello interno per la durezza, aggiornato mentre si cambia con `[`/`]`,
  nascosto su pan e sugli altri tool, minimo 2 px perché resti visibile con punte
  piccole.
- **Trappole:** disegnarlo su una canvas cursore dedicata, non con un cursore CSS;
  e non ricalcolarlo a ogni `pointermove` — costa più del dab.

### U02 · Cursori specifici per tool (F) · P0 · D0
- **Cosa manca:** clone (mirino spostato + ancora della sorgente), gradiente
  (maniglie start/end), secchio (punto di riempimento), testo (I-beam),
  zoom (lente con +/−), magic wand (punto di campionamento + tolleranza
  corrente), contagocce (anteprima del colore sotto il puntatore).
- **Perché conta:** sono l'unica cosa che dice all'utente *dove* agirà il tool
  prima che agisca. È anche il modo più economico di rendere evidente che due
  tool si comportano diversamente.
- **Accettazione:** ogni tool che campiona o ancora un punto lo mostra prima del
  click; il cursore non cambia durante un gesto in corso.

### U03 · Barra opzioni: preset, reset, niente controlli nascosti (F) · P1
- **Cosa manca:** la barra esiste, con un popover per la parte lunga dei
  parametri. Mancano: **reset del tool**, **preset per tool** (dimensioni,
  durezza, modalità ricorrenti), e un modo di sapere che un parametro è nascosto
  nel popover.
- **Accettazione:** riportare un tool ai valori iniziali è un click; salvare una
  configurazione e richiamarla sopravvive al riavvio; l'indicatore del popover
  segnala quando un valore non predefinito è nascosto lì dentro.
- **Trappole:** un preset che cattura riferimenti al documento (layer, canvas)
  rompe la riapertura. Salva solo i parametri.

### U04 · Pannello History (F) · P1
- **Cosa manca:** Undo/Redo esistono, la lista no. `History` tiene snapshot con
  `version`, quindi i dati per una lista ci sono già.
- **Perché conta:** senza lista non sai a cosa torni, non puoi saltare a uno stato
  e non puoi scegliere la sorgente dell'History Brush (Q11).
- **Accettazione:** stati visibili con un'etichetta derivata dall'operazione,
  click per saltare, limite e memoria dichiarati, e nessuna voce creata da un
  gesto annullato.

### U05 · Scorciatoie: rimappabili, e sempre con un'alternativa (F) · P1
- **Cosa manca:** `toolForShortcut` mappa i tasti, ma non c'è rimappatura né
  un elenco consultabile in app; `[`/`]` per la dimensione è cablato in
  `src/ui/app.ts`.
- **Perché conta:** il browser si riserva combinazioni (Ctrl+W, Ctrl+T, Ctrl+Shift+S)
  e la regola di prodotto del piano è che ogni scorciatoia riservata abbia
  un'alternativa visibile nel menu. Oggi vale caso per caso.
- **Accettazione:** una finestra "Scorciatoie" con la lista reale e i conflitti
  segnalati; rimappatura persistente; nessun comando raggiungibile **solo** da
  una scorciatoia che il browser può catturare.

### U06 · Guide, griglia e snap (F) · P1
- **Cosa manca:** i righelli ci sono, le guide no: niente snap al centro, ai
  bordi del documento, alle guide o agli altri layer.
- **Perché conta:** senza snap, Move, Crop e le forme si allineano a occhio, e il
  risultato sembra impreciso anche quando l'algoritmo è esatto.
- **Accettazione:** trascinare una guida fuori dal righello; un layer trascinato
  vicino a un bordo o a una guida si aggancia, con la soglia in pixel **schermo**
  (non documento) e un indicatore visivo dell'aggancio; `Alt` sospende lo snap.

### U07 · Navigator / mini-mappa (F) · P1
- **Cosa manca:** nessuna panoramica. Su un documento 4096² al 800 % i righelli
  dicono dove sei ma non dove sta il lavoro.
- **Accettazione:** miniatura del composito con rettangolo della viewport
  trascinabile, aggiornata senza ricomporre il documento; click per centrare.
- **Trappole:** non riusare l'anteprima compressa: quella passa dai codec e non è
  il documento.

### U08 · Persistenza del workspace (F) · P1
- **Cosa manca:** alcune preferenze vanno in `localStorage` (es. rotella pan/zoom),
  ma non il layout: larghezza dei pannelli, tab attivo, tool attivo, zoom.
- **Accettazione:** chiudi e riapri: pannelli, tab e tool sono dove li hai
  lasciati; se lo storage è bloccato la sessione funziona lo stesso, senza errori.

### U09 · Messaggi ed errori (F) · P0 · D0
- **Cosa manca:** `status()` è **una riga** che si sovrascrive. Un errore di
  salvataggio, un font mancante o un plugin rifiutato spariscono al messaggio
  successivo. `diagnostics.ts` raccoglie marker, ma è uno strumento da
  sviluppatore, non un posto dove l'utente guarda.
- **Perché conta:** l'errore che non si può rileggere è un errore che l'utente
  attribuisce al tool sbagliato.
- **Accettazione:** gli errori restano finché non vengono chiusi, con `Riprova`
  e `Dettagli`; i messaggi informativi possono continuare a vivere nella riga;
  mai un successo dichiarato quando la verifica è fallita.

### U10 · Progress e Cancel uniformi (F) · P0 · D0
- **Cosa manca:** apertura e salvataggio hanno barra, percentuale e `aria-live`.
  Non tutte le operazioni lunghe (filtri, inferenza, rasterizzazione, export)
  hanno lo stesso contratto: progress visibile, `Cancel` reattivo, nessuno stato
  residuo dopo l'annullamento.
- **Accettazione:** ogni operazione oltre ~300 ms mostra progress; `Cancel`
  risponde entro un frame e non applica un risultato parziale; un risultato di
  una revisione vecchia viene scartato in silenzio.
- **Trappole:** `Cancel` non è `Escape`. `Escape` annulla un *gesto*; `Cancel`
  interrompe un *job*. Confonderli è il modo in cui nascono i mezzi stati.

### U11 · Touch e penna (F) · P1
- **Cosa manca:** il flyout si apre con pressione prolungata, che è una meta
  gestuale da mouse; su touch va in conflitto con il pan. E diverse azioni
  esistono solo come hover o tasto destro.
- **Accettazione:** ogni flyout ha un triangolino toccabile; soglia di long-press
  dichiarata; aree ≥ 44 px; nessuna funzione essenziale raggiungibile solo con
  hover o tasto destro; pan a un dito e pinch a due dita senza disegni spuri
  (già verificato in W1, da non regredire).

### U12 · Accessibilità della tela (F) · P1
- **Cosa manca:** i controlli sono etichettati, la **tela** no: un canvas non
  annuncia la selezione, il layer attivo o l'esito di un comando; il focus entra
  nella tela ma non ha un indicatore; non esiste una finestra delle scorciatoie
  per chi non usa il mouse.
- **Accettazione:** la tela ha un nome e uno stato annunciabile (layer attivo,
  dimensione documento, zoom); un comando eseguito da tastiera dà un riscontro
  testuale; i righelli restano `aria-hidden`.
- **Trappole:** non risolvere con un `<canvas>` per controllo; la tela resta una,
  e l'informazione va esposta accanto, non dentro.

### U13 · Dialoghi (F) · P1
- **Cosa manca:** i dialoghi hanno `role` e `aria-modal`. Manca una policy unica
  su: `Apply` vs `OK`, `Escape` che annulla senza applicare, cosa succede se
  l'utente salva o esporta mentre un dialogo è aperto, e dove va il focus quando
  si chiude.
- **Accettazione:** `Escape` chiude senza mutazioni; il focus torna al controllo
  che ha aperto il dialogo; `Ctrl+S` durante un dialogo segue una regola scritta
  e coerente; aprire due dialoghi modali non è possibile.

### U14 · Scoperta (F) · P2
- **Cosa manca:** non c'è un modo di sapere cosa l'app **non** fa. Un utente che
  cerca il Pen trova il posto vuoto e conclude che l'app è rotta.
- **Accettazione:** un elenco leggibile delle funzioni assenti (o un "in arrivo"
  sulle voci disabilitate, con il motivo) e i limiti dichiarati accanto al
  controllo che li subisce — 8192 px sull'import, 8 bit, limite del testo.
- **Trappole:** una voce disabilitata senza motivo è peggio di una voce assente.

---

## 12. Indice dei file

| Serve per | File |
|---|---|
| mappatura 1:1 dei 47 tool | [photocraft-tool-mapping.md](photocraft-tool-mapping.md) |
| specifica completa per area, W1–W9 | [photocraft-porting-plan.md](photocraft-porting-plan.md) |
| cosa è stato chiuso e cosa no | [porting-progress.md](porting-progress.md) |
| modello documento/layer | `src/core/types.ts`, `src/core/store.ts`, `src/core/layerTree.ts` |
| compositing, blending, clipping | `src/core/compositor.ts` |
| pennello e preset | `src/core/brush.ts`, `src/core/brush-tip.ts`, `src/core/brush-presets.ts` |
| selezioni e raffinamento | `src/core/selection.ts`, `src/core/matting.ts`, `src/tools/*` |
| shell, barra opzioni, scorciatoie | `src/ui/app.ts` (`buildToolOptions`, gestione tasti) |
| strip, flyout, controlli | `src/ui/toolStrip.ts`, `src/ui/controls.ts`, `src/ui/tabs.ts`, `src/ui/styles.css` |
| dialoghi e progress | `src/ui/filterDialog.ts`, `src/ui/layerStyleDialog.ts`, `src/ui/openProgress.ts`, `src/ui/saveProgress.ts` |
| stili ed effetti | `src/effects/style.ts`, `src/effects/render.ts`, `src/ui/layerStyleDialog.ts` |
| formato progetto | `src/io/lossyFile.ts`, `src/io/container.ts`, `src/io/codec.worker.ts` |
| salvataggio verificato | `src/io/fileAccess.ts` |
| segnalazione oggetto/AI | `src/segment/*`, `src/tools/objectSelect.ts` |
| flag e budget | `src/core/flags.ts`, `src/core/budget.ts` |

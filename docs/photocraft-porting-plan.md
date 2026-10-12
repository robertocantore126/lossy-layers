# PhotoCraft → Lossy Layers: inventario dei gap e specifica di porting web

Data: 12 ottobre 2026. Branch: `feat/layer-locks-photocraft-porting`.

Stato di implementazione aggiornato: [avanzamento del porting](porting-progress.md).
La navigazione W1 descritta come proposta nel confronto iniziale è ora
implementata con camera libera, pan/zoom e cancellazione dei gesti. Le sezioni
di confronto e gli inventari mantengono la baseline della prima analisi.

Questo documento specifica il porting delle funzionalità e dei comportamenti mancanti. Il lavoro eseguito ora completa lock, gruppi e clipping; le fasi successive qui descritte sono **da implementare**. Un omonimo nella toolbar non equivale allo stesso strumento, e una voce di menu di PhotoCraft non prova che il comportamento sia completo.

## 1. Baseline, fonti ed evidenza

PhotoCraft esaminato: `C:/Users/39389/Documents/XuanZhi9/photocraft`, HEAD `b805a80cda892e398b8a38f0d0b7f86214103a6e`. Sono presenti modifiche locali in `crates/ui-egui/src/panels.rs` e `retouch_ui.rs`: il confronto include i file realmente presenti. Il precedente `E:/photocraft-main` è assente. PhotoCraft non è stato modificato, compilato o provato nell'interfaccia durante questo confronto. Il README esterno `../craftrules/README.md` richiamato da AGENTS.md non è disponibile.

Lossy Layers esaminato: sorgenti del branch corrente, inclusi i cambiamenti non committati lasciati dalla sessione precedente. Non è stato ricostruito artificialmente un checkout pulito che li escludesse. La semantica di Move/Transform e Object Selection della baseline è già più recente del vecchio documento `photocraft-tool-mapping.md`.

Livelli di evidenza usati:

- **S**: confermato nel sorgente, con percorso e simbolo individuabili.
- **B**: coperto da regressione sintetica su Canvas2D e/o eventi reali dell'app in Chromium headless. Non certifica qualità fotografica, input hardware o performance.
- **P**: proposta di porting; non esiste ancora come funzionalità consegnata.
- **V**: richiede verifica interattiva o misurazione. Le dichiarazioni di vecchie roadmap restano dichiarazioni storiche.

Allegati riproducibili:

- [Manifest di provenienza e hash](porting-evidence/source-manifest.json): 47 varianti Tool, hash SHA-256 dei sorgenti censiti e stato del checkout PhotoCraft.
- [Candidati dei comandi](porting-evidence/photocraft-command-candidates.csv): occorrenze di ID letterali nei CommandSpec e nelle macro `cmd!`/`spec!`. Non comprende tutti gli ID generati dinamicamente; non certifica registrazione o disponibilità.
- [Catalogo menu completo estratto](porting-evidence/photocraft-menu-catalog.csv): 637 righe non separatore del catalogo locale, **incluse voci eventualmente disabilitate**. La colonna `lossyExactId` confronta stringhe, non equivalenza semantica.
- [Inventario dei 47 strumenti](photocraft-tool-mapping.md): corrispondenza uno a uno, da leggere insieme alle specifiche comportamentali sotto.

Rigenerazione: `python scripts/photocraft-inventory.py --photocraft C:/Users/39389/Documents/XuanZhi9/photocraft`.

Mappa delle fonti principali, relativa alle rispettive radici:

| Rif. | PhotoCraft | Lossy Layers |
|---|---|---|
| F01 Documento | `crates/doc/src/lib.rs`: Layer, LayerContent, Document | `src/core/types.ts`, `store.ts`, `layerTree.ts` |
| F02 Layers | `crates/engine/src/layer_multi_cmds.rs`, `layer_menu_cmds.rs`; `crates/ui-egui/src/layer_tree_ui.rs`, `layer_row_ui.rs` | `src/ui/layerPanel.ts`, `src/commands/builtin.ts` |
| F03 View/input | `crates/ui-egui/src/canvas.rs`: navigazione, tool_event; `shortcut_dispatch.rs`, `move_mods.rs` | `src/ui/viewport.ts`, `app.ts`, `src/tools/navigation.ts`, `move.ts` |
| F04 Transform | `crates/ui-egui/src/transform_tool.rs`; `crates/engine/src/transform_cmds.rs`, `warp_cmds.rs` | `src/tools/transform.ts`, `move.ts` |
| F05 Selezioni | `crates/ui-egui/src/canvas.rs`, `magnetic_ui.rs`; `crates/engine/src/selection_cmds.rs`, `select_extra_cmds.rs`, `smartselect_cmds.rs` | `src/tools/marquee.ts`, `magneticLasso.ts`, `wand.ts`, `objectSelect.ts`; `src/core/selection.ts`; `src/ui/selectAndMask.ts` |
| F06 Gradienti | `crates/engine/src/paint_cmds.rs`, `presets/gradients.rs`; `crates/doc/src/effects.rs`: Gradient | `src/tools/gradient.ts`; `src/effects/style.ts`, `render.ts`; `src/filters/extra.ts` |
| F07 Stili | `crates/engine/src/layer_style.rs`, `presets/styles.rs`, `pattern_cmds.rs`; `crates/ui-egui/src/layer_style.rs` | `src/effects/style.ts`, `maps.ts`, `render.ts`; `src/ui/stylePanel.ts`; `src/core/compositor.ts` |
| F08 Pittura | `crates/paint/src/brush.rs`, `lib.rs`, `sai`; `crates/ui-egui/src/paint_mouse.rs`, `sai_ui.rs`, `linework_ui.rs` | `src/core/brush.ts`, `brush-presets.ts`; `src/tools/paint.ts`, `pixel.ts` |
| F09 Eraser/ritocco | `crates/engine/src/eraser_cmds.rs`, `brush_cmds.rs`; `crates/ui-egui/src/eraser_ui.rs`, `retouch_ui.rs` | `src/tools/fill.ts`, `retouch.ts`, `historyBrush.ts`, `paint.ts` |
| F10 Testo/vettori | `crates/doc/src/text.rs`, `vector.rs`, `linework.rs`; `crates/engine/src/vector_cmds.rs`, `type_styles_cmds.rs`; `crates/ui-egui/src/type_tool.rs`, `vector_ui.rs` | `src/tools/text.ts`, `shapes.ts` |
| F11 Preset/formati | `crates/engine/src/presets`, `preset_store.rs`, `preset_import_cmds.rs`, `file_cmds.rs`; `crates/format`, `io` | `src/io/project.ts`, `files.ts`, `save.ts` |
| F12 Colore/avanzato | `crates/doc/src/adjust.rs`, `blend_if.rs`, `comps.rs`, `slices.rs`, `variables.rs`, `video.rs`; `crates/engine/src/channel_cmds.rs`, `smart_cmds.rs`, `filters*.rs` | `src/filters`, `src/core/types.ts`, `src/pipeline` |

## 2. Regole di prodotto per il web

La base resta TypeScript con interfaccia DOM e canvas: non è richiesto riscrivere l'app in Rust o incorporare l'intera GUI egui. Si portano contratti e algoritmi selezionati; WASM è una possibilità per i kernel costosi, dopo aver stabilizzato i dati. Canvas2D resta il percorso di compatibilità; WebGPU è un acceleratore eventuale, con risultati confrontabili e fallback dichiarati.

Il flusso distintivo Clean/Compressed, i codec e il repost chain devono rimanere utilizzabili con tutte le nuove funzioni. Selezioni, maniglie, note e guide restano fuori dal composito esportato. Il JPEG non diventa il formato intermedio dei layer.

Ogni funzione nuova deve avere: ID stabile, abilitazione motivata, dati serializzabili, preview separata dal documento, commit atomico, un Undo coerente, cancellazione, invalidazione delle cache, migrazione del formato e accessibilità da tastiera. Le operazioni costose ricevono un token di revisione e cancellazione: una risposta vecchia non può sovrascrivere documenti o layer diversi.

Le scorciatoie riservate dal browser richiedono un'alternativa visibile nel menu; non promettere che `preventDefault` possa intercettarle tutte. Nessuna funzione dipende esclusivamente da hover, tasto destro o penna.

Per indicare le priorità: **P0** affidabilità e interazione quotidiana; **P1** profondità di editing; **P2** motore/documenti avanzati; **P3** funzioni specialistiche. Sono priorità, non stime temporali.

## 3. Chiusura del task layer e limiti residui

### Consegnato in questo branch

Lock All, pixel, posizione e trasparenza sono dati del layer e vengono salvati nel formato 5. **Per la richiesta dell'utente, qualunque blocco effettivo esclude il layer dal picking sulla tavola**, anche dal menu contestuale dei layer sotto il puntatore. Il layer rimane selezionabile nel pannello. I blocchi parziali limitano poi solo la rispettiva operazione: per esempio un layer con posizione bloccata, scelto dal pannello, può ancora essere dipinto. Il blocco completo di un gruppo protegge i discendenti; il blocco posizione del gruppo si propaga al movimento.

Strumenti raster, scrittura sulla maschera sotto Lock All, taglio, clear, flip del layer e applicazione dei filtri rispettano i controlli aggiunti. Gli strumenti eraser non cancellano sotto alpha lock. La pittura sotto alpha lock ripristina l'alpha originale esatto, anche nei pixel semitrasparenti. Il controllo Scale di Move non aggira più il blocco posizione e registra Undo. Un gruppo contenente un figlio con posizione bloccata rifiuta lo spostamento complessivo.

Gruppi annidati, espandi/chiudi, trascinamento dentro/fuori dal gruppo, duplica, elimina, separa e Undo sono presenti. La duplicazione usa l'ordine genitore-prima per rimappare gli ID; separare un gruppo riposizionato preserva la posizione tra i fratelli. Properties non propone Add mask per un gruppo. Gli stili si applicano anche al composito del gruppo.

Clipping: il livello agganciato usa il primo fratello non agganciato sotto di esso come base. Una base nascosta nasconde la catena; l'aggancio non attraversa gruppi. Pannello, compositore, picking e salvataggio condividono il modello. Cambiamenti a parent, clip e passThrough invalidano ora la revisione del composito. Il lettore rifiuta identità duplicate e parentela non valida/ciclica o troppo profonda.

### Gap da non scambiare per parità completa

| ID | Gap rilevato nel sorgente | Porting / criterio di accettazione | Priorità |
|---|---|---|---|
| L01 | Solo `activeId`; nessuna multiselezione layer | `selectedLayerIds` e ancora di selezione separati dalla selezione pixel; Ctrl/Cmd toggle, Shift intervallo; un Undo per azione collettiva | P0 |
| L02 | Link layers disabilitato | Link group persistente, spostamento comune senza duplicare i figli già inclusi | P1 |
| L03 | Nessuna maschera di gruppo | Maschera raster in coordinate definite del gruppo, applicata dopo il composito interno; edit, transform e round trip | P1 |
| L04 | Pass Through al 100% attraversa il backdrop; a opacità ridotta viene isolato | Implementare la copertura rispetto al backdrop per Pass Through parziale; fixture con figlio Multiply sopra un layer esterno. Non validarlo solo con layer Normal | P1 |
| L05 | Clipping base derivato dal rendering può includere l'estensione degli effetti | Separare alpha di contenuto, maschera e alpha FX; specificare se/come gli effetti espandono il clipping; fixture ombra fuori sagoma | P1 |
| L06 | Picking raster semplificato, non campiona il composito di una base-gruppo | Hit-test di alpha effettiva del gruppo/clipping e ordine albero; mai selezionare nello spazio vuoto del gruppo | P0 |
| L07 | Solo 13 blend Canvas2D | Tabella di modalità supportate e kernel per mancanti; test RGB/alpha contro formule di riferimento; non rinominare `lighter` come identico a ogni Add nativo | P2 |
| L08 | Merge Down rifiuta gruppi e top clipped; abilitazione UI troppo generica | `canMerge` con ragione e UI coerente; merge di sottostruttura che conserva look e contesto; rifiuto senza Undo vuoto | P0/P1 |
| L09 | Ungroup di un gruppo con opacity/FX cambia inevitabilmente l'aspetto | Avvisare o offrire Rasterize/Merge group; Undo ricostruisce il gruppo con tutti gli attributi | P1 |
| L10 | Adjustment button apre filtri distruttivi | Chiamarlo chiaramente filtro finché non esistono veri adjustment layer; aggiungere livelli parametrici al compositore | P0/P2 |
| L11 | Nessun colore etichetta, ricerca, filtro per tipo/nome | Metadati persistenti, filtro della lista che non modifica la visibilità del documento | P1 |
| L12 | Lock non è ancora un sistema uniforme per ogni mutazione strutturale e attributo | Completare policy esplicita per elimina, riordina, cambia blend/FX, rasterizza, operazioni globali; distinguere trasformazione documento da modifica layer | P0 |
| L13 | Reorder e comandi Arrange hanno punti basati sull'array globale | Operare sui fratelli/albero anche per Front/Back e disabilitare ai confini giusti | P0 |
| L14 | Nessun pannello layer comps / artboard | Modello dedicato, serializzazione e export per variante/area, dopo multiselezione e contenuti parametrici | P2 |

Fonti: F01–F04 e F07. I test layer verificano casi sintetici definiti, non tutte le combinazioni di L01–L14.

## 4. Inventario degli strumenti: comportamento, non solo presenza

Le 47 varianti PhotoCraft sono elencate in `state.rs::Tool::ALL`; Lossy Layers registra 41 strumenti includendo Transform. La differenza aritmetica non misura la parità: sette varianti PhotoCraft sono assenti e Transform è aggiuntivo.

| Tool PhotoCraft | Stato web e lavoro richiesto | Fase |
|---|---|---|
| Move | Presente con auto-select, Ctrl inversione, Shift asse, Alt duplica, frecce, controlli transform. Mancano multiselezione, allineamento/distribuzione, snap e link | W1/W2 |
| RectMarquee | Presente; aggiungere rapporto/stile dimensioni fisse e trascinamento della selezione | W2 |
| EllipseMarquee | Presente; stessi vincoli dimensionali e AA realmente controllabile | W2 |
| Lasso | Presente a mano libera; completare annulla, autoscroll, campioni coalesced e transizione temporanea poligonale | W2 |
| PolygonLasso | Presente con Enter/Backspace/Escape/chiusura; correggere double-click solo temporale e testare punti rapidi distanti | W2 |
| MagneticLasso | Presente ma attrazione RGB locale, non live-wire di PhotoCraft; aggiungere percorso minimo a finestra e ancore coerenti | W2 |
| MagicWand | Presente; allineare tolleranza, campionamento composito/attivo, contiguità, AA e bordi soft | W2 |
| Crop | Presente; portare ratio, dimensioni finali, risoluzione, overlay e non-destructive crop dichiarato | W2 |
| Eyedropper | Presente, media alpha-weighted del clean; aggiungere FG/BG e sample-size/ring coerenti | W1/W3 |
| Ruler | Presente distanza/delta/angolo; unità/DPI e straighten da misura | W2 |
| Note | Presente, metadati persistenti e UI; nessun rendering nell'export | mantenere |
| Count | Presente, conteggi e Undo; gruppi di conteggio e colori se portati | W8 |
| Brush | Presente con pressione, flow/opacity, spacing, smoothing, scatter e jitter; mancano texture/dual tip e sistema preset completo | W3 |
| PixelBrush | Presente punta quadrata; pixel-perfect corner pruning SAI da portare | W3 |
| SaiBrush | Assente: Brush/Watercolor/Marker con mixing, dilution, persistence, texture e stabilizzatore dedicati | W6 |
| Linework | Assente: layer con curve editabili, nodi e pressione, commit curva con doppio clic | W6 |
| Eraser | Presente soft/hard via pennello; definire modalità e policy alpha lock senza perdere pixel | W3 |
| BackgroundEraser | Presente campione inizio tratto; mancano Continuous/Once/Background Swatch, Limits, Protect FG | W3 |
| MagicEraser | Presente flood/global; portare opacity, AA e Sample All Layers senza scrivere negli altri layer | W3 |
| Gradient | Presente solo linear/radial, colore→trasparente; vedere specifica completa §7 | W4 |
| PaintBucket | Presente flood/global; portare FG/pattern, sampling, blend/opacity e AA | W3/W4 |
| Type | Presente raster; richiede testo editabile, caret, selezione, stile e layout persistenti | W6 |
| Hand | Presente, ma scroll limitato al contenitore; camera libera, overscroll e autoscroll | W1 |
| Zoom | Presente al puntatore, fit e pixel reali; sincronizzare camera tra viste e limite dichiarato | W1 |
| SpotHealing | Presente ring-colour blend; non ricostruzione content-aware: mantenere nome/limite chiari e portare algoritmo separato | W5 |
| Healing | Presente clone con correzione colore locale; migliorare source state e fusione bordi, misurare qualità | W5 |
| CloneStamp | Presente stessa superficie attiva; portare aligned/nonaligned, sample layer, offset/scala/rotazione | W5 |
| HistoryBrush | Presente snapshot Undo appuntato; aggiungere scelta sorgente dal pannello History e gestione sorgenti invalidate | W5 |
| Blur | Presente filtro locale 3×3; strength, modalità e preview indipendenti dalla frequenza input | W5 |
| Sharpen | Presente contrasto locale; protezione aloni/alpha, pressione e strength | W5 |
| Smudge | Presente blend spostato; finger painting e wet simulation richiedono motore dedicato | W5/W6 |
| Dodge | Presente schiarita locale; Shadows/Midtones/Highlights, exposure e protezione colori | W5 |
| Burn | Presente scurita locale; stessi controlli tonali | W5 |
| Sponge | Presente desaturazione; Saturate/Desaturate e vibrance, disabilitato sulle maschere | W5 |
| QuickSelection | Presente; verificare sampling, add/subtract e annullamento di risposte vecchie | W2 |
| ObjectSelection | Presente con modelli e raffinamento/colour objects; sorgente attiva o composita, box/lasso/finder. Non sovrascrivere con il backend classico solo per uniformità | W2 |
| Pen | Assente: path, nodi Bézier, maniglie, subpath e conversioni selezione/shape | W6 |
| PathSelection | Assente: selezione e trasformazione path, distinzione nodi/path intero | W6 |
| Rectangle | Presente raster; portare shape layer editabile, fill/stroke/raggio | W6 |
| EllipseShape | Presente raster; shape parametrica | W6 |
| Triangle | Presente raster; shape parametrica | W6 |
| Polygon | Presente raster 3–12 lati; dati e parametri editabili dopo creazione | W6 |
| Line | Presente raster; path/stroke editabile e punte freccia | W6 |
| CustomShape | Presente star/arrow/heart raster; libreria shape e import SVG sanificato | W6 |
| Slice | Assente: metadati regioni ed export multiplo | W8 |
| SliceSelect | Assente: selezione/resize delle slice e sovrapposizioni | W8 |
| Plugin | Assente: host plugin, contratto brush, risorse e sandbox; non caricare codice arbitrario nel thread UI | W9 |

Fonti: F03–F10; enum verificato nel sorgente attuale. Miglioramenti proposti non devono essere presentati come tutti già presenti in PhotoCraft.

## 5. Navigazione, rotella/levetta e tastiera

### Differenza osservata nel codice

PhotoCraft, `canvas.rs` intorno al blocco “Navigation: scroll pans”: il delta di scroll aggiorna `View.center` diviso per lo zoom. Pinch/Cmd-scroll aggiorna lo zoom attorno al puntatore. Una preferenza `zoom_with_scroll_wheel` cambia la rotella in zoom. La camera può spostarsi anche se l'immagine entra interamente nella viewport.

Lossy Layers: `viewport.ts::handleZoomWheel` intercetta Ctrl/Meta+wheel; lo scroll normale è lasciato al contenitore DOM e `panBy` modifica `scrollLeft/scrollTop`. Se non c'è overflow, il browser non ha spazio da scorrere. Questo spiega **dal sorgente** perché una rotella/levetta su-giù può sembrare non fare nulla a zoom Fit. Il dispositivo fisico dell'utente non è stato identificato o misurato: se emette frecce anziché wheel servirà la mappatura relativa, senza togliere le frecce a Move.

### Contratto web P

`ViewState = {centerX, centerY, zoom, rotation, flipX}` in coordinate documento. `screenToDoc`/`docToScreen` unici per strumenti, overlay, righelli, hit-test e compressione. La viewport non usa più la dimensione dello scroll DOM come limite della camera.

| Input | Azione | Accettazione |
|---|---|---|
| Wheel normale sulla tavola | Pan verticale; deltaX per trackpad orizzontale | Anche a Fit e con documento piccolo cambia il centro |
| Shift+wheel | Pan orizzontale se il device non fornisce deltaX | Nessun cambio layer/brush |
| Ctrl/Cmd+wheel o pinch | Zoom attorno al puntatore | Lo stesso punto documento resta sotto il puntatore |
| Space+drag / middle drag | Hand temporaneo, poi ritorno al tool | Nessun pixel, selezione o Undo modificati |
| H/Z | Strumenti persistenti, con Alt zoom out | Stessa matematica del percorso temporaneo |
| Frecce con Move | Nudge 1 px, Shift 10 px | Non diventano pan accidentalmente |
| Pan da tastiera | Scorciatoia distinta e configurabile | Non catturata da input, editor testo o slider |
| Scroll sul pannello layer | Scorre la lista | Non sposta la tavola e non zooma il documento |
| Trascinamento selezione vicino ai bordi | Autoscroll con velocità crescente limitata | Continua a registrare punti documento corretti |
| Clean ↔ Compressed | Conserva camera e punto centrale | Funziona anche con codec che cambia dimensioni |
| Blur/focus perso, pointercancel | Rilascia Hand/Space e gesture | Nessun tool resta incollato in trascinamento |

Normalizzare `WheelEvent.deltaMode` (pixel/line/page), sommare i delta per frame e ignorare la rotella sul canvas quando il target è un controllo. Preferenza web “Rotella: pan / zoom” con default pan; il menu espone Fit, 100%, zoom e reset view. Touch: pan a due dita, pinch e penna distinguibili; nessun disegno spurio al cambio del numero di contatti.

## 6. Move, Transform, crop e selezioni

### Move e Transform

PhotoCraft `transform_tool.rs` documenta corner proporzionale con Shift per scala libera, edge su un asse, Alt intorno al riferimento, Cmd-corner distort, Cmd-Alt-Shift perspective, Cmd-edge skew, rotazione esterna e riferimento trascinabile. Questi sono contratti da verificare nell'app nativa prima di dichiarare equivalenza visiva. Lossy Layers ha resize/rotazione/traslazione, commit su Enter, cambio strumento/pannello, doppio clic o azioni previste da Move; Escape cancella. Il vecchio testo “switch tool cancels” era obsoleto.

Porting: definire e mostrare una policy unica della proporzione (preferenza legacy se necessaria), pivot, valori numerici X/Y/W/H/angolo, flip, skew/distort/perspective, interpolazione e warning dei limiti. Il preview deve stare **nella posizione originale nello stack**, sotto gli overlay/layer superiori, con clipping, maschera ed FX. Usare la sorgente immutabile del gesto, senza ricampionare cumulativamente a ogni pointermove. Gruppi e multiselezione richiedono un transform comune che conservi le coordinate dei figli.

Accettazione: ruota 30°, ridimensiona e annulla senza danni; un Undo ripristina tutti i target e maschere; cambio layer applica una sola volta; preview e commit coincidono; Ctrl+T ha alternativa browser visibile; oggetto fuori tela non viene tagliato silenziosamente. Le soglie web esistenti di 32 MP / 16384 lato in Transform non sono una garanzia di velocità.

### Contratto delle selezioni

Un'unica selezione alpha documento con operazioni replace/add/subtract/intersect. L'operazione viene catturata all'inizio della gesture; i modificatori usati per vincolare geometria durante il drag non devono cambiare accidentalmente add in replace. Feather, AA e Hard Edge sono parametri differenti. Undo conserva maschera e contesto; Save Selection esplicito è distinto dalla selezione temporanea.

| Caso | Attuale web S | Porting e prova |
|---|---|---|
| Lazo libero | Accumula punti da down/move/up e chiude il poligono al rilascio | Escape e pointercancel eliminano il draft; nessuna selezione fantasma al prossimo up; campioni coalesced e decimazione con tolleranza in pixel schermo |
| Lazo poligonale | Enter, Escape, Backspace/Delete; Shift snap 45°; first point closure | Doppio clic richiede tempo **e distanza**; evitare che due vertici rapidi lontani chiudano il tracciato |
| Lazo magnetico | RGB edge map con limite 1600 px e ricerca locale | PhotoCraft usa live-wire su luminanza a finestra e cache tile: portare solver, width/contrast/frequency, ancore automatiche, Backspace per segmento e cancellazione |
| AA | Alcuni controlli dichiarati non sono un contratto end-to-end del rasterizzatore | On/off deve cambiare la copertura del bordo in fixture diagonale, non solo la checkbox |
| Feather | Maschera sfumata | Stesso valore in pixel documento a zoom differenti e layer scalati |
| Marquee | Rettangolo/ellisse, Shift forma regolare e Alt dal centro durante drag | Ratio/fixed size, spostamento cornice prima del commit, gestione click nullo |
| Selezione oltre viewport | Coordinate documento ma pan limitato | Autoscroll indipendente dal tool, no distorsione del tracciato |
| Quick Mask / canali | Assenti | Target distinto da maschera layer; colore overlay e conversione selezione↔canale |
| Trasforma selezione | Assente come operazione dedicata completa | Trasforma solo la maschera, senza muovere i pixel; Undo indipendente |
| Carica/salva selezione | Selezione non serializzata | Canali nominati alpha, salva/carica/combina e round trip |
| Select and Mask | Raffinamento locale presente | Misurare edge refinement e decontaminazione; output selection/mask/new layer esplicito, cancel senza mutazioni |
| Object Selection | Backend web con inferenza e heuristics diverse dal nativo | Conservare progress/cancel/fallback, cache per revisione, target active/all layers e rifiuto risposte vecchie |

**Difetto emerso nei test estesi:** la fixture Object Selection “soft edge preserved, unrelated object excluded”, con raffinamento disabilitato per isolare l'interpretazione della maschera, conserva l'oggetto disconnesso esterno alla box quando rientra nel margine SPILL. È un fallimento sintetico riproducibile, distinto dal task lock. Aggiungere filtro per componenti con intersezione effettiva con la regione e conservare l'alpha soft, quindi testare foto reali. Non affermare che la qualità delle inferenze sia validata da questa fixture.

Crop: tenere bozza rettangolo separata; Enter applica, Escape annulla; pan durante definizione non trascina involontariamente la crop box. Specificare se si ritagliano solo bounds documento o si eliminano i pixel esterni; aggiornare note, canali, path, gradient/fill e coordinate delle maschere quando introdotti. Perspective crop è una funzione successiva, non equivalente al crop rettangolare.

## 7. Gradienti: strumento, fill layer, overlay e libreria

Quattro funzioni differenti devono condividere lo stesso modello di gradiente:

1. **Raster Gradient** scrive sulla superficie attiva attraverso selezione e lock.
2. **Gradient Fill Layer** conserva parametri editabili, senza distruggere raster.
3. **Gradient Overlay / Stroke** è un effetto applicato al contenuto del layer.
4. **Gradient Map** rimappa la luminanza, non dipende dal segmento disegnato.

Attuale web: Gradient tool lineare/radiale, singolo colore→trasparente o inverso; sulla maschera lavora con destination-out. Overlay ha due colori, linear/radial, angolo/scala/reverse; Gradient Map è filtro a due colori. Non esiste una libreria modificabile persistente comune. PhotoCraft `paint_cmds.rs::gradient` supporta linear/radial/angle/reflected/diamond, reverse, dither, opacity, mode, target e stop; `presets/gradients.rs` definisce stop colore FG/BG/fissi e stop di trasparenza. I midpoint dei preset PhotoCraft esaminati sono al 50%: midpoint personalizzabili sono un'estensione proposta, non una parità già provata.

Modello proposto:

```ts
interface GradientDefinition {
  id: string; name: string; version: number;
  colors: { at: number; color: string | 'foreground' | 'background' }[];
  alpha: { at: number; opacity: number }[];
  interpolation: 'srgb' | 'linear-rgb';
}
interface GradientPlacement {
  shape: 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';
  from: { x: number; y: number }; to: { x: number; y: number };
  reverse: boolean; dither: boolean; opacity: number;
  align: 'layer' | 'document'; offsetX: number; offsetY: number;
}
```

La definizione è immutabile e il placement è separato. Risolvere FG/BG al commit per il raster; nei fill parametrici decidere esplicitamente se restano dinamici o si catturano, evitando cambiamenti retroattivi dei progetti quando si cambia il colore del pennello.

Editor: stop colore sotto, alpha sopra, selezione/spostamento numerico, aggiungi/elimina/duplica, preview, reverse, import/export preset, nome/gruppo, controlli accessibili. Separare “salva preset” da “applica gradient”. Ordinare gli stop e definire stop coincidenti come discontinuità deterministica. Normalizzare dati senza perdere la versione precedente; rifiutare NaN e colori non supportati.

Per angolare/riflesso/diamante usare kernel in worker con intervallo/ROI; CanvasGradient non copre tutti i casi. Dither deterministico con seed documentato, non rumore diverso a ogni frame. L'alpha si interpola separatamente dai colori; fissare trattamento premoltiplicato per evitare aloni scuri.

La preview usa draft separato, con maniglie start/end e linee guida non esportabili. Trascinando nuovamente una maniglia si modifica il draft corrente; Apply/Enter committa una volta. Escape/cambio documento annulla. Zero-length drag non crea un fill accidentale. Raster su maschera deve offrire replace alpha / combina in modo esplicito: il solo destination-out attuale non realizza tutte le operazioni di rivelazione.

Accettazione: gradiente rosso→blu con alpha 0→1 e stop intermedi; cinque forme; reverse; selezione feather; layer traslato/scalato; preview=commit; alpha lock sui bordi; Undo/Redo; round trip del fill layer e dei preset; export Clean/Compressed corretto. Nessuna scansione full-canvas sul thread UI per ogni hover.

## 8. Layer Style: registrazione, salvataggio e applicazione

### Come funziona adesso

Lossy Layers ha otto famiglie FX: bevel, stroke, inner shadow/glow, color/gradient overlay, outer glow, drop shadow. `Layer.styles` è un oggetto immutabile; `withEffect` produce una copia; History condivide la vecchia identità; il compositore conserva cache per canvas/maschera/stile/scala/revisione. `stylePanel.ts::edit/commit` aggiorna il look durante l'editing e crea lo snapshot Undo con il valore precedente. `serialize` salva lo stile attivo nel progetto. `STYLE_PRESETS` è una lista di fabbriche incorporata nel codice: **salvare il progetto non registra un nuovo stile personale nella libreria**.

PhotoCraft: `Layer.effects` contiene una lista di effetti, con abilitazione; `presets/styles.rs::new_preset` prende dal layer effetti e/o blend/fillOpacity, genera un nome univoco e aggiunge a un gruppo. `style.presets.apply` applica ai target selezionati, sostituendo gli effetti per default o aggiungendoli con `add: true` (Shift-click). Pattern nominati vengono risolti e inseriti tra le risorse del documento. La finestra Layer Style usa dati draft separati; `canvas.rs` genera il documento di preview. Fonte S, non prova visuale nativa.

### Gap e porting

| ID | Funzione | Implementazione web richiesta | Accettazione |
|---|---|---|---|
| FX01 | Satin | Tipo dati, parametri, kernel e controlli | Speculare su sagoma sintetica, alpha e Undo |
| FX02 | Pattern Overlay | Asset pattern, tile/offset/scala/rotazione e link layer | Nessuna risorsa mancante dopo riapertura |
| FX03 | Più istanze dello stesso FX | Passare da un campo per famiglia a `effects: EffectInstance[]` con ID | Due stroke/drop shadow indipendenti, copia e salva senza collasso |
| FX04 | Blending Options | Fill distinto da Opacity, Blend If con split handles, canali, knockout dove supportato | Fixture Fill=0 con bordo visibile; Blend If non distruttivo |
| FX05 | Luce globale | Angolo/altitudine documento e opt-in per FX | Cambia una luce, solo gli FX collegati reagiscono |
| FX06 | Contour/range/noise | Curve di copertura e parametri nelle famiglie appropriate | Curve riapribili e renderer deterministico |
| FX07 | Gradienti negli FX | Riutilizzare definizione §7, inclusi stop alpha e cinque forme | Non mantenere un editor gradiente incompatibile con il tool |
| FX08 | Stroke paint | Solido/gradiente/pattern | Posizioni inside/center/outside e alpha coerente |
| FX09 | Preview/Cancel | Draft FX separato dal documento confermato | Save/Duplicate/Export durante dialogo seguono policy esplicita e coerente |
| FX10 | Libreria stili personali | New Style, gruppi, rename/delete, miniature, import/export | Salva stile e riavvia browser: rimane disponibile |
| FX11 | Copy/Paste/Clear/Scale FX | Comandi e multiselezione, policy replace/add visibile | Una singola operazione Undo per tutti i target |
| FX12 | Rasterizza stile di gruppo | Render sottostruttura con bounds effetti e sostituzione atomica | Look preservato, figli ripristinabili con Undo; oggi rifiutato |

### Registrare un nuovo tipo di FX nel codice

Definire discriminante/versione e dati serializzabili; aggiungere default e validatore; registrare schema di parametri e label; implementare bounds, renderer e invalidazione; collegare pannello/menu; implementare import/export/migrazione; creare fixture con stile disabilitato/attivo, mask, clipping, scala, Undo e salvataggio. Una voce in `EFFECT_KEYS` da sola non completa il porting. Distinguere `EffectRegistry` (tipi) da `PresetLibrary` (configurazioni dell'utente).

### Registrare uno stile personale nella UI

Flusso P: scegli layer → apri Style → configura → Apply → New Style → nome/gruppo → checkbox “Includi effetti” e “Includi blending” → salva. Catturare una copia immutabile dei dati confermati. Persistenza IndexedDB versionata; miniature derivate e rigenerabili. Le risorse pattern vengono referenziate per hash e incluse nel progetto o nell'export della libreria, senza dipendere dal filesystem nativo.

Applicazione: click sostituisce; Shift-click aggiunge solo dove il modello consente istanze multiple; mostrare il comportamento nel tooltip e offrire un comando esplicito per touch. Il preset non conserva l'ID del layer sorgente o canvas personali. Cambiare il preset salvato non modifica tutti i layer già stilizzati, salvo futura funzione linked style dichiarata.

Accettazione end-to-end: registra “Bordo e ombra”, applicalo a due layer e un gruppo, cambia colore al layer originale, verifica che la libreria resti invariata; chiudi/riapri; esporta/importa il preset; undo dell'applicazione; pattern presente offline. Gestire quota storage e export manuale senza segnalare un salvataggio riuscito quando la transazione fallisce.

## 9. Pennelli ed eraser

### Brush e preset

La web app ha già molti parametri utili; non va sostituita con un semplice brush size/opacity. PhotoCraft aggiunge gruppi strutturati ShapeDynamics, Scattering, Texture, DualBrush, ColorDynamics, Transfer, Pose e controlli di sezioni. Dati StrokePoint nativi includono pressure, tilt, rotation, wheel e time; la superficie web attuale usa soprattutto coordinate/pressure.

Porting P1: pipeline input PointerEvent con pressure normalizzata, coalesced events, timestamp, tilt/twist dove disponibili e fallback mouse; seed fisso per randomness; smoothing/stabilizer con latenza esplicita; tip bitmap/texture importata; dynamics controllate da pressione/direzione/fade; scattering per asse e count; transfer separato opacity/flow. P2: dual brush, wet/mixer e pose. Import ABR è un decoder specifico con subset dichiarato, non “apri qualunque file immagine e chiamalo preset”.

Preset: salvare punta, dynamics, riferimenti texture e opzioni eventualmente tool-specific; lista locale con miniature, tag/gruppi e export. Il progetto incorpora asset necessari al suo aspetto, mentre le preferenze globali restano nella libreria. Mancanza di texture deve mostrare nome/percorso logico e opzione di ricollegamento, non successo apparente con pattern vuoto.

### Tre eraser diversi

| Eraser | Web S | PhotoCraft S | Porting P |
|---|---|---|---|
| Standard | Brush alpha con destination-out | Motore stroke e target/lock del documento | Tip, hardness, opacity e flow distinti; pressione; su mask nasconde; under alpha lock rifiuto chiaro nella nostra app |
| Background | Campione colore al primo punto; Strength usata come tolleranza | Sampling Continuous/Once/BackgroundSwatch; Limits Discontiguous/Contiguous/FindEdges; tolerance e protectForegroundColor | Separare tolerance da forza; mostrare centro campione; modalità esplicite e protezione FG; ROI e mask selezione |
| Magic | Click flood/global con tolerance | AntiAlias, contiguous, sampleAllLayers, opacity; gestione background layer | Campiona eventualmente composito ma scrive solo sul target; opacity parziale, bordo AA e Undo atomico |

PhotoCraft contiene policy particolari per il “Background” (nome e lock) e per alpha lock: non copiarle implicitamente. Lossy Layers usa matte documento e layer normali; creare in futuro un background speciale richiede un tipo/flag esplicito, non il riconoscimento tramite nome.

Criteri: stroke dentro selezione feather, pixel semitrasparenti, layer offset/scale, maschera attiva, lock ereditato, source sample trasparente, campione composito con altri layer, Undo/Redo. Non leggere tutto il canvas per ogni dab; kernel su ROI e preview privata. Prove fotografiche con capelli/contorni colorati distinte dalle fixture alfa.

## 10. Ritocco, riempimenti e filtri

Clone/heal: stato sorgente nominato indipendente dal tool attivo; Alt-click e tasto per touch; aligned, sample current/current+below/all, source offset/scale/rotation e overlay di allineamento. Bloccare sorgenti incompatibili dopo cambio documento. Il clone non deve includere il proprio preview tra i campioni.

Spot Healing e Healing web attuali sono approssimazioni locali. Per portare un algoritmo migliore definire una modalità, ROI, bordo e metriche qualitative; non promettere ricostruzione content-aware in base al nome. Misurare pattern ripetuti, bordi forti e texture, e offrire Cancel durante i calcoli. Patch/Content-aware Move/Red-eye non fanno parte delle 47 varianti censite: registrarli come possibili estensioni, senza dichiararli feature PhotoCraft già confermate.

Dodge/Burn: range Shadows/Midtones/Highlights, Exposure, Protect Tones; Sponge saturate/desaturate e vibrance. Blur/Sharpen/Smudge: strength e pressione con dose indipendente dal numero degli eventi. History Brush: pannello History con sorgente esplicita e invalidazione dopo crop/cambio dimensioni; preview compatibile con layer offset e mask. Art History Brush è estensione da valutare.

| Gap | Attuale web | Specifica di porting | Priorità |
|---|---|---|---|
| Adjustment layers | Filtri applicati ai pixel, inclusi Adjust | Layer parametrici con maschera, clip, ordine e preview transazionale | P2 |
| Curves | Non esiste editor curve completo nel modello corrente | Curve per canale, punti/drag, input/output, preset, istogramma | P1/P2 |
| Levels | Filtro con input/output/gamma | Istogramma e canali, clipping preview; trasformazione parametricamente salvabile | P1 |
| Color Balance/Selective Color/Channel Mixer/LUT | Nessun contratto completo comune | Kernel e UI specifici, policy colore, export delle risorse LUT | P2 |
| Smart filters | Assenti | Stack parametri legato alla sorgente smart, reorder/toggle/mask | P2 |
| Last Filter/Fade | Mancano pipeline coerente e journal parametri completo | Ripeti parametri confermati; Fade come operazione sull'ultimo edit pixel eleggibile | P1 |
| Filtri geometrici/avanzati | Alcuni effetti raster diversi dal nativo | Confronto per parametri/output, non per nome; porting graduale con worker/cancel | P2 |
| Pattern fill | Assente come risorsa/fill comune | Pattern asset, scala/offset/rotazione, raster bucket e fill parametrici | P1/P2 |
| Content-aware fill/scale, liquify, warp | Nessun flusso completo | Kernel e sessioni dedicate con limiti dichiarati, draft e annullamento | P2/P3 |

Conservare i filtri creativi web (glitch, scanlines, chroma/tape/compression), anche se non hanno equivalente PhotoCraft. Non usare i dati della roadmap nativa come benchmark della versione browser.

## 11. Modello documento, testo, vettori, smart object

PhotoCraft `LayerContent` distingue Raster, Group, Adjustment, Fill, Text, Shape e Smart. Lossy Layers ha image/paint/group e canvas raster per ogni contenuto. Questo è il maggiore prerequisito trasversale: aggiungere un toolbar button non può rendere editabile un testo rasterizzato.

Evoluzione proposta, mantenendo i progetti v1–v5 leggibili:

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

Metadati comuni: id/name/parent/order/visibility/locks/opacity/fill/blend/mask/effects/label. Non allocare un canvas full-document per i layer non raster; cache render derivata per revisione/viewport. La migrazione mantiene il kind originale e gli ID finché non è necessario cambiarli.

Testo: creazione e riapertura del testo, caret/selection e IME, newline, paragraph box vs point text, font/size/weight/style, tracking/leading/align, runs misti e fallback font visibile; poi OpenType, warp e text-on-path. Browser Canvas `fillText` è rendering, non un editor di testo né garanzia delle metriche native. Font importati dall'utente e font non disponibili devono essere distinguibili; non incorporare font senza permessi.

Path/Pen: subpath aperti/chiusi, fill rule, anchor con maniglie collegate o indipendenti, selezione path/nodo, add/delete/convert anchor, snap, transform e conversione path↔selection. Shape layer: parametri geometrici editabili e renderer comune fill/stroke; rasterizzazione esplicita. Linework SAI: pressure curve/width/weight/color e modalità Curve/Line/Edit/Pressure, doppio clic per chiudere il draft; non confonderlo con il Pen standard.

Smart object: sorgente embedded immutabile, matrice trasformazione editabile e cache; apri contenuto in documento separato, salva per aggiornare istanze, duplica indipendente vs condivisa. Linked object nel browser usa File System Access ove disponibile o ricollegamento manuale, mai una promessa di percorso disco permanente. Se il sorgente manca, mostra errore e conserva preview disponibile senza distruggere il riferimento.

Accettazione comune: progetto riaperto conserva editabilità; transform ripetuti non degradano la sorgente; effetto/clipping/maschera continuano a funzionare; export rasterizza una copia; Undo ripristina contenuto e metadati; import non dichiara “supportato” un tipo che appiattisce senza avvertire.

## 12. Colore, canali, file e sessione

| Area | PhotoCraft S | Web S / gap | Adattamento P |
|---|---|---|---|
| Colore | Documento mode/depth/ICC, CMS separato | Canvas2D RGBA, nessun modello documento CMYK/Lab/16/32f equivalente | Dichiarare inizialmente RGB8; profili import con conversione esplicita; float/linear backend solo dopo pipeline completa |
| Canali | AlphaChannel, spot, Quick Mask | Selezione e mask layer, niente pannello canali | Modello canale e target unico con brush/filter/gradient; persistenza e preview |
| DPI/unità | resolution_dpi e measurement | Principalmente pixel | DPI metadato, conversione unità e preset stampa; non ridimensionare pixel cambiando solo DPI |
| PSD/PSB | Crate parser e mapping strutture | Nessun import/export layered PSD/PSB | Decoder worker con limiti, subset dichiarato e report contenuti non preservati; corpus round trip e oracle |
| `.pcraft` | Formato nativo separato | `.lossy.json` con PNG data URL | Mantenere nativo web; import `.pcraft` è progetto separato, non compatibilità automatica |
| Flat formats | Numerosi codec nativi | Import browser; export dipende dai codec disponibili | Feature detection reale, MIME verificato, alpha/matte e metadata policy espliciti |
| RAW/HDR | Percorsi e limiti propri del nativo | Non supportati come workflow professionale | WASM decoder o servizio opzionale, gestione memoria e privacy esplicita; P3 |
| Salvataggio | Servizi filesystem nativi | Download / File System Access con fallback | Dirty indicator, save-as, handle/sessione, errori quota; file scritto solo dopo commit riuscito |
| Progetto grande | Tile/superfici COW nel nativo | JSON/base64 e canvas interi | Manifest+asset binari in archivio, dedup hash, decode lazy, limiti cumulativi di pixel/byte |
| Recovery | Sessione/journal nel motore | Undo limitato a 30 snapshot, nessun recovery automatico equivalente | Autosave IndexedDB/OPFS con quota e recupero; export manuale sempre disponibile |
| Multi-document | Stato documenti nel motore | Nessun flusso completo di più documenti editabili | Tabs documenti con tool state/history/revision/dirty separati |
| Clipboard | Comandi nativi | Clipboard browser e fallback interno | Paste in place, formato layered interno, source target chiaro e gestione permessi |
| Metadata | EXIF/XMP e risorse nel documento | Modello minimo | Policy mantieni/rimuovi e mostra ciò che l'export preserva |

Non promettere che browser importi ogni formato solo perché `image/*` viene accettato. Non aumentare MAX_DOC a 300000 per imitare il limite del comando nativo: un limite numerico è diverso dalla capacità di elaborare il documento.

## 13. Funzioni oltre i tool da censire nel porting

| ID | Area | Stato web e intervento | Priorità / dipendenza |
|---|---|---|---|
| A01 | Align/Distribute | Mancano azioni multilayer con reference selection/canvas | P1, L01 |
| A02 | Snap, guide, grid | Righelli presenti; serve sistema guide/snap completo | P1, camera |
| A03 | Navigator | Overview con rettangolo viewport e drag | P1, camera |
| A04 | History panel | Undo/Redo esistono; lista sorgenti e raggruppamento edit mancanti | P1, journal |
| A05 | Swatches/librerie | Colore brush senza libreria globale completa | P1, preset storage |
| A06 | Workspace/pannelli | Dock e tab esistono; persistenza layout e reset workspace | P1 |
| A07 | Preferences | Policy input/tool/sessione non centralizzate | P0/P1 |
| A08 | Comandi/automation | Registry web già presente, azioni dirette UI fuori registry | P0/P1, command contract |
| A09 | Batch/export layers | Nessuna pipeline completa di export multiplo | P2, worker e file batch |
| A10 | Layer comps | Nessuno snapshot di look/posizione/visibilità nominato | P2, modello layer |
| A11 | Artboards | Nessuna area multipla con export dedicato | P2, viewport/bounds |
| A12 | Slices | Assenti strumenti e metadati | P2, region export |
| A13 | Pattern/gradient/style/brush libraries | Factory incorporate, non ecosistema preset persistente | P1, W4 |
| A14 | Variables/data sets | Assenti | P3, testo e batch |
| A15 | Timeline/video | Assenti nel workflow web attuale; presenza di tipi nativi non prova un editor completo | P3, capacità da verificare |
| A16 | Print/proof | Nessun workflow colore/stampa equivalente | P3, CMS |
| A17 | Plugin brush/filter | Assente sandbox/host lifecycle | P3, W9 |
| A18 | Accessibilità/touch | Icone e flyout richiedono alternative | P0 trasversale, focus/aria/tasti |
| A19 | Performance/recovery | Canvas completi e serializzazione sincrona restano limiti | P0/P2, benchmark e worker |
| A20 | Import preset nativi | ABR/GRD/ASL non intercambiabili con JSON web | P2/P3, decoder subset e asset |

Per la coda lunga dei menu usare il CSV allegato: ogni riga deve passare da candidato a **equivalente / parziale / mancante / fuori ambito web / sconosciuto** con fonte e prova. `lossyExactId=False` non autorizza a classificare automaticamente “mancante”: ad esempio il salvataggio può avere un ID differente. Le righe sconosciute richiedono esame del relativo handler prima di assegnare una fase. Il presente documento copre tutte le famiglie e tutti i Tool censiti, ma non finge di aver eseguito 637 flussi nativi.

## 14. Architettura e ordine del porting

### Componenti da introdurre

1. **CommandBus**: `canRun(context, params)` con ragione, `preview/commit/cancel`, metadati Undo, target e job token. UI/menu/shortcut usano gli stessi controlli. Il central lock helper attuale va completato e collegato alle mutazioni strutturali.
2. **ViewState/CoordinateMapper**: camera indipendente dal DOM; usato da ogni overlay/strumento. Ridisegno chrome separato dalla compressione.
3. **ResourceStore**: pattern, font, brush tip e sorgenti smart per hash; separa dati durevoli da cache. Quota e riferimenti mancanti visibili.
4. **PresetLibrary**: gruppi e versioni per gradienti/stili/brush; IndexedDB con import/export, miniature rigenerabili.
5. **RenderGraph**: nodi per contenuti, maschere, FX, adjustment, clipping e gruppi; invalidazione per sottoalbero e bounds, progress/cancel.
6. **Worker jobs**: filtri, rasterizzazione, import/decode/encode con trasferimento buffer e risultati per revisione. Evitare copie full-document a ogni richiesta.
7. **Project migrations**: migrazioni pure da v1–v5 al nuovo manifest, fixture per tutte le versioni; tipi sconosciuti rifiutati o preservati esplicitamente.
8. **History/journal**: transazioni per gesto, delta o COW risorse, limite in byte e non solo numero, sorgenti History Brush stabili e dirty state.

### Fasi implementabili

| Fase | Consegna | Dipendenze | Uscita verificabile |
|---|---|---|---|
| W0 | Stabilizzare layer attuali, lock e formato 5 | Nessuna | Regressioni layer e migrazione; gap residui espliciti |
| W1 | Camera libera, rotella/pan, focus, command/lock policy | W0 | Wheel a Fit funziona, overlay corretti a zoom diversi, nessun Undo da navigazione |
| W2 | Multiselezione layer, Move/Arrange, selezioni/lazi/crop | W1 | Workflow gruppo con locked child e autoscroll; commit/cancel/input hardware |
| W3 | Eraser completi, source sampling, brush preset di base | W1/W2 | Tre eraser distinguibili e fixture pixel/alpha; penna verificata |
| W4 | Modello gradiente comune, librerie gradient/style/pattern | W0/W1 | Registra stile e gradiente, riavvia, applica, salva/riapri |
| W5 | Ritocco e History UI, filtri/jobs cancellabili | W2/W3 | Source clone stabile, Undo atomico, qualità fotografica documentata |
| W6 | Contenuti testo/shape/path/linework e SAI | W2/W4, risorse | Editabilità dopo round trip, rasterize esplicito, font/texture mancanti visibili |
| W7 | Adjustment/fill/smart, render graph e progetto binario | W4/W6 | Non-destructive editing, cache coerenti, budget memoria misurato |
| W8 | PSD subset, canali, artboard/comps/slices, batch | W7 | Matrice subset e corpus; report elementi non preservati |
| W9 | Plugin, specialità colore/RAW/timeline e coda lunga | W7/W8, decisioni prodotto | Capability contract, sandbox, subset/limiti e prove dedicate |

W9 è **differita e opzionale per il primo rilascio**, non un requisito nascosto per chiudere W0–W8. Una prima versione utile può terminare a W4; non va chiamata porting completo di PhotoCraft. Non assegnare tempi senza spike sul render graph e sul modello binario.

## 15. Verifica e misure richieste

Ogni fase deve consegnare una matrice per funzione con: fonte nativa, percorso web, tipo di prova, risultato, limiti residui. Una build riuscita certifica la build; un test Canvas2D certifica la fixture; un benchmark certifica il carico e la macchina dichiarati. Nessuno dei tre sostituisce gli altri.

Fixture minime incrociate: layer offset/scale, mask feather, clipping, gruppo nested, opacità 0/50/100, blend non-Normal, lock proprio/ereditato, lazy paint layer, Undo/Redo, cambio documento/tool, cancel e project round trip. Aggiungere input mouse/trackpad/penna/touch solo dopo prova reale, senza assumere parità dai PointerEvent sintetici.

Workflow di accettazione:

1. Collage con sfondo lockato, selezione dalla tavola che passa oltre, gruppo clipping, maschera e FX; save/reopen e Undo.
2. Pan a Fit con wheel/levetta, zoom al cursore, Space temporaneo, selezione oltre bordo, cambio Clean/Compressed senza salto.
3. Lazo libero/poligonale/magnetico sullo stesso contorno: annulla, torna indietro, chiudi, aggiungi/sottrai e feather.
4. Gradient multi-stop su layer e mask, salva preset, applica a fill e overlay, riapri e modifica.
5. Registra stile personale, applica a multiselezione e gruppo, replace/add, importa/esporta con pattern.
6. Tre eraser su immagine con bordo morbido, selection e alpha lock; confronta alpha e Undo.
7. Testo e shape editabili, transform ripetuti, round trip e export Clean/Compressed.
8. Interrompi un filtro/import/inferenza, cambia documento, verifica che un risultato vecchio non venga applicato.

Performance P: carichi 1080², 3000² e 24–36 MP; numero layer/sparsità, gruppo profondo e FX con ombra ampia dichiarati. Riportare p50/p95/peggiore di input→present, tempo render-only, commit, Undo, save/load, memoria e copie/allocazioni. Target iniziale proposto: pan/zoom p95 entro un frame a 60 Hz sul carico di riferimento, draft brush entro 2 frame; operazioni lunghe hanno progress e Cancel reattivo. Questi sono **obiettivi da misurare**, non risultati di questa sessione. Benchmark Clean e Compressed separati, con metodo e pass count registrati.

I test attuali vengono eseguiti con `node scripts/run-browser-cdp-checks.mjs ...`; usano tempo reale e Canvas2D Chromium headless. I mock Object Selection qui sono risposte sintetiche e non scaricano/certificano i modelli. Il documento di [validazione del branch](layer-task-validation.md) contiene esiti effettivi e fallimenti residui.

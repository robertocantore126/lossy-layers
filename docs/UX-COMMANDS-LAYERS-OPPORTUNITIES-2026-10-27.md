# UX, flusso dei comandi e interazione coi layer — elenco ragionato

27 ottobre 2026. Secondo foglio di lavoro della stessa sessione di analisi, dopo
[PERFORMANCE-OPPORTUNITIES-2026-10-27.md](PERFORMANCE-OPPORTUNITIES-2026-10-27.md).
Quello riguardava il *tempo*; questo riguarda **cosa l'utente riesce a fare e a capire**, cioè
comandi, menu, scorciatoie, pannello livelli e—la parte che conta di più—**il modo in cui la
politica dell'applicazione arriva all'interfaccia**.

Non ripete quello che è già scritto in questo repo: [photocraft-quality-gaps.md](photocraft-quality-gaps.md)
(§5 schede dei tool, §6 trasversali T01–T08, **§11 UX e GUI U01–U0x**), [photocraft-porting-plan.md](photocraft-porting-plan.md)
(fasi W0–W9), [porting-progress.md](porting-progress.md), [layer-groups-clipping-plan.md](layer-groups-clipping-plan.md).
Quei documenti sono la **base**; qui si aggiunge la parte che non potevano avere, perché sono
datati 24–25 ottobre e scritti guardando la PhotoCraft **vecchia** (`b805a80`, 11 ottobre). Il
materiale nuovo viene dalla PhotoCraft **aggiornata** (`storytold/photocraft` main `7ac7b8b`, 27
ottobre, 400 commit avanti).

---

## 0. Metodo, certezza, e cosa questo documento non è

### Convenzione di certezza

Ripresa dall'audit del repo e usata con lo stesso significato:

| Sigla | Significato |
|---|---|
| **C** | confermato dal codice: la struttura è quella, con file:riga |
| **P** | probabile: il nesso causale è concreto ma manca la riproduzione |
| **V** | da verificare: richiede un esperimento, o dipende da una misura che non ho |

### Cosa ho fatto

- Letto lo stato attuale di `lossy-layers` sul lato comandi e layer: `src/commands/*`,
  `src/core/history.ts`, `src/core/layerTree.ts`, `src/ui/layerPanel.ts`, `src/ui/app.ts`
  (per campioni), `src/plugins/guide.md`.
- Letto i registri di difetti già presenti nel repo (§ sopra) per **non duplicarli**.
- Confrontato con PhotoCraft aggiornata: `crates/engine/src/cmd.rs` e `cmd/enabled.rs`,
  `crates/engine/src/cmd/*` (60+ moduli), `docs/context-menu-parity.md`, `docs/ui-design.md`,
  `docs/ui-parity.md`, `docs/parity-checklist.md`, `docs/gaps.md`, `docs/mcp.md`,
  `docs/control-protocol.md`, e i test di interazione in `crates/ui-egui/src/*_tests.rs`.

### Cosa **non** ho fatto

- **Nessuna prova con utenti e nessun test manuale.** Non ho aperto l'applicazione, non ho
  eseguito `npm test`, non ho cliccato nulla. Le affermazioni su cosa un utente capisce sono
  **P** o **V** per costruzione, e sono marcate come tali.
- Non ho compilato né eseguito PhotoCraft: le sue note sono *dichiarazioni loro*, lette al tip.
- Non ho misurato i cinque compiti scriptati che il repo stesso propone come metro (§1.2): quelli
  restano da fare.
- Non ho toccato né il worktree di `lossy-layers` né il checkout locale di PhotoCraft.

---

## 1. Il punto di partenza

### 1.1 Cosa c'è già e va dato per buono

Da [photocraft-quality-gaps.md](photocraft-quality-gaps.md) §11, "verificato, non va rifatto":
`aria-label` sui controlli, `aria-pressed` sugli stati, `role="dialog"`/`aria-modal` sui dialoghi,
`aria-live` sulle barre di apertura e salvataggio, flyout con pressione prolungata sulla strip,
barra opzioni per tool con popover per i parametri lunghi, pannello livelli con `tabIndex` e
`aria-selected`, `:focus-visible` globale, righelli, readout dello zoom, documento iniziale.

Sul modello dei layer, letto dal codice: `src/core/layerTree.ts` ha già gruppi e contenuti come
albero (`parentOf`, `childrenOf`, `ancestorsOf`, `descendantsOf`, `depthOf`, `isShown`,
`isLocked` con eredità dai gruppi, `clipBaseOf`, `panelRows` con indentazione e gruppi collassati,
`groupMasked`). Il pannello (`src/ui/layerPanel.ts`) ha la riga dei lock nell'ordine di Photoshop
(`LOCKS`), il drag di riordino con soglia di 4 px e auto-scroll ai bordi, una selezione multipla
(`renderedSelected`, `store.selectedLayers()`), lock ereditato con memoizzazione, e una firma di
riga per non ridisegnare ciò che non cambia.

Il modello dei comandi (`src/commands/types.ts`) è già **un comando per ogni azione**: menu,
tastiera e console eseguono lo stesso oggetto. Il commento del file lo dichiara come prestito
esplicito da PhotoCraft: *"the same idea as PhotoCraft's engine commands: the menu bar, the
keyboard and the console all run the same object, so a shortcut can never do something the menu
item does not."* Questo è il fondamento giusto e non va discusso.

### 1.2 Come si misura, secondo il repo stesso

Il metodo è già scritto in §11 e non va inventato un altro: **cinque compiti scriptati**, e per
ognuno si contano click, tasti e vicoli ciechi ("ho cercato il controllo e non c'era"). Una modifica
di UX si accetta con il transcript dei cinque compiti, non con un'opinione. I compiti: aprire
un'immagine e ritagliarla; selezionare un soggetto e mascherarlo; correggere l'esposizione di una
zona; scrivere e correggere una parola su un livello; esportare a una qualità scelta.

Tutto quello che segue va letto come **candidati a ridurre i click di quei cinque compiti**, e la
verifica è il transcript, non questo documento.

---

## 2. Gli otto vettori

### C1 · `enabled` è un booleano: l'interfaccia non può dire *perché* — **C**

**Meccanismo.** Il tipo del comando è `enabled?(c: CommandContext): boolean`, e l'esecuzione è
`if (c.enabled && !c.enabled(ctx)) return Promise.resolve();` (`src/ui/app.ts:1376`). Un comando
disabilitato **non fa nulla e non spiega nulla**: né la voce di menu, né la console, né una
scorciatoia hanno un motivo da mostrare.

**La conseguenza più costosa non è il silenzio, è la duplicazione.** La politica viene ricalcolata a
mano in ogni punto che disegna un controllo: `layerPanel.ts:216` (`const disabled = !activeLayer() ||
activeLayer()?.kind === 'adjustment'`), `:221`, `:585`, `:602`, `:835-839`, `:1085-1087`,
`app.ts:849` (`'No layer here'`). Sono ~15 derivazioni indipendenti della stessa regola: quando una
cambia, le altre restano indietro, e nessun test può accorgersene perché non c'è un posto da
testare. È esattamente il difetto che **T06** (CommandBus e policy dei lock) descrive, ma T06 lo
descrive come "alcune azioni dirette bypassano il registry"; qui la forma è più precisa: **la
politica è scritta nell'interfaccia, non nel comando**.

**PhotoCraft ha risolto esattamente questo, con una firma.** `crates/engine/src/cmd.rs`:

```rust
pub struct CommandSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub menu: &'static [&'static str],
    pub shortcut: Option<&'static str>,
    /// Human/agent-readable parameter description (JSON-ish).
    pub params: &'static str,
    pub enabled: Enabled,          // fn(&Session) -> Result<(), String>
    pub run: Run,
    /// Record in the session journal (false for queries).
    pub journal: bool,
}
```

e `crates/engine/src/cmd/enabled.rs` restituisce **il motivo**, non un bit:

```rust
pub(super) fn has_pixel_layer(s: &Session) -> Result<(), String> {
    let l = crate::active_layer_of(s)?;
    if matches!(l.content, LayerContent::Raster(_)) { Ok(()) }
    else { Err(format!("active layer is {} {} layer, not a pixel layer",
                       l.content.article(), l.content.kind_name())) }
}
```

con predicati condivisi (`always`, `has_doc`, `has_layer`, `has_pixel_layer`, `has_pixel_or_channel`,
`has_paintable`) e `journal: bool` che distingue una mutazione da una query.

**Leva.** `enabled?(c): string | null` (motivo) e un `canRun` unico; le voci disabilitate portano il
motivo in tooltip, la barra di stato lo mostra quando la scorciatoia viene premuta, e i chiamanti
diretti passano dallo stesso controllo. Il commento di `types.ts` dice già che menù e tastiera
eseguono lo stesso oggetto: manca l'ultimo passo, cioè che **anche l'abilitazione** sia una sola.

**Verifica.** Contare i siti che derivano `disabled` a mano: il numero deve scendere, non salire.
E il criterio di prodotto, che PhotoCraft scrive come regola 3 del suo contratto: *"An unavailable
feature is disabled with a reason or omitted, never a clickable no-op."*

---

### C2 · Un gesto = una voce di undo, e la voce ha un nome — **C** / **P**

**Meccanismo.** L'undo è a snapshot (`src/core/history.ts`: `push()` **prima** di mutare, 30 stati,
budget in byte opzionale, `retain` che conta i byte condivisi, `version` che nomina lo stato per il
salvataggio). Lo snapshot non ha **etichetta**: `Snapshot` contiene annotazioni, dimensioni, matte,
`activeId`, layer, selezione, luce globale, `version`. Undo e Redo sono quindi due bottoni e due
voci senza soggetto ("Annulla", non "Annulla Livelli").

E la granularità è **manuale**: `history.push()` è chiamato a mano dai comandi
(`src/commands/builtin.ts` lo invoca più di venti volte). Non c'è `coalesce`, non c'è una
transazione per gesto, non c'è un wrapper che garantisca l'ordine. Il difetto che **T07** descrive
(alcuni tool registrano History o materializzano una superficie al `pointerdown`, lasciando una
voce ridondante se si annulla) è il sintomo di questa forma, non un caso isolato.

**PhotoCraft ha `coalesce` come parametro di prima classe dell'engine**
(`crates/engine/src/cmd/brush_cmds.rs:1135`):

```rust
/// One slider drag in the options bar or the Brush Settings panel are one journal
/// entry: calls carrying the same `coalesce` key are merged into the last one.
pub fn coalesce_journal(s: &mut Session, id: &str, params: &Value) -> bool { … }
```

con i test che fissano la legge (`coalesced_set_brush_calls_journal_once_per_gesture`): una serie di
patch con la **stessa chiave** è una voce; una chiave nuova è una voce nuova; una chiamata senza
chiave è una voce nuova. Il resto dei gesti usa la stessa idea dichiarata nel modello di
interazione: *"One history step per session (`coalesce`)"* per il testo, *"one numeric drag per undo
step"* e *"Every change is a coalesced `layer.setAdjustment`, so one drag = one undo step"* per
livelli e regolazioni.

**Leva.** (a) `push(label)` con un'etichetta breve derivata dall'operazione, mostrata in Undo/Redo e
richiesta dal pannello History (U04) e dall'History Brush (Q11): la struttura c'è già, il nome no;
(b) una chiave `coalesce` nelle firme dei comandi di parametro, così un trascinamento di slider è
una voce sola *per costruzione* e non per disciplina; (c) un wrapper che apre e chiude il gesto, per
non lasciare a ogni tool il compito di chiamare `push()` nel punto giusto.

**Verifica.** Trascinare uno slider di opacità da capo a fondo e contare le voci: deve essere una.
Poi annullare a metà di un gesto e verificare che non resti una voce orfana.

---

### C3 · Il catalogo dei menu e delle scorciatoie è un dato, e la sua copertura si genera — **C**

**Meccanismi oggi.** In `lossy-layers` il menu è **implicito**: `registry.ts` costruisce i gruppi
da `command.menu[0]`, le scorciatoie sono una stringa confrontata linearmente (`commandForKey`
scorre l'array), `separatorBefore` è un booleano sulla voce, e i conflitti non sono verificati da
nessuno. `U05` documenta che non c'è rimappatura né un elenco consultabile in app, e che `[`/`]` è
cablato in `src/ui/app.ts`.

**PhotoCraft tratta la stessa cosa come dato + verifica generata.**

- `crates/ui-egui/src/menu_catalog.rs` contiene **l'albero dei menu di Photoshop**, e
  `cargo xtask parity` lo confronta con il registry vivo, generando
  `docs/parity-checklist.md`: *"631 of 631 menu items live (100.0%)"*, con la tabella per menu
  (File 52, Edit 75, Image 61, **Layer 163**, Type 45, Select 25, Filter 75, View 74, Window 61).
  Il file è dichiarato generato: *"Do not edit by hand."*
- `docs/ui-parity.md` misura le scorciatoie **contro il file di Photoshop**: *"Photoshop default
  shortcuts (`.kys`): 58 tool keys, 107 menu commands with 115 shortcuts, 25 tool-area commands"*
  contro le ~199 di PhotoCraft, con un *"Shortcut audit: 214 → 0 failures"*, import/export `.kys`,
  **set di scorciatoie** (Set menu, New Set…, Save, Delete, Export…, **Summarize…**), glifi per
  piattaforma, modifica dei tasti dei tool con persistenza, e i tasti di dimensione/durezza su
  **layout non US** con una tabella dati per layout più un fallback.

**Perché conta più di quanto sembri.** Un catalogo come dato è ciò che rende possibile, con lo
stesso lavoro: l'elenco consultabile in app (U05), la rimappatura persistente, la segnalazione dei
conflitti, la palette dei comandi (C7), i mnemonici della barra dei menu, e un gate che dice quante
voci di Photoshop mancano e **quali**. Oggi in `lossy-layers` la stessa informazione esiste solo
sparsa nei `menu: readonly string[]` dei singoli comandi, quindi nessuno può contarla.

**Leva.** (a) estrarre l'albero in un dato versionato; (b) uno script che confronta il catalogo con
`allCommands()` e produce un file generato come il loro; (c) un audit dei conflitti di scorciatoia
che fallisca la suite. Il primo passo si fa in un giorno e non tocca la UI.

**Verifica.** Il file generato esiste, è aggiornato da un comando, e la suite fallisce se una voce
del catalogo non ha un comando o due comandi rivendicano la stessa scorciatoia.

### C4 · I menu contestuali hanno un contratto di dispatch, non una lista di voci — **C**

**Meccanismi oggi.** `src/ui/popMenu.ts` (104 righe) disegna un menu; `src/ui/app.ts:849` costruisce
le voci della tela con un caso speciale a mano (`[{ label: 'No layer here', disabled: true, … }]`);
`layerPanel.ts:835-839` e `:216-221` costruiscono quelle del pannello. Ogni menu è quindi una
funzione che conosce il proprio contesto, e le regole su *quando* un menu deve esistere e su *cosa*
debe fare con una multiselezione esistono solo nella testa di chi ha scritto quella funzione.

**PhotoCraft ha un contratto scritto** (`docs/context-menu-parity.md`, "Dispatch contract", 7 regole).
Le tre che valgono più delle altre qui:

- **Regola 1 — prima si colpisce il bersaglio, poi si apre.** L'hit-test sceglie fra operazione
  modale/maniglia, selezione di testo, contenuto della tela, riga o icona di pannello, tabella,
  spazio vuoto — in quest'ordine. *"A generic canvas menu must not swallow a more specific target."*
- **Regola 2 — il bersaglio e la selezione si fotografano all'apertura.** *"A row in an existing
  multiselection acts on that set; a row outside it becomes the target before its command runs."
  E la stessa regola vale per layer, canali, tracciati e preset.
- **Regola 6 — lo stesso id e la stessa abilitazione del menu bar.** *"Provide UI inspection data
  and control-channel operations to select a menu item without pixel coordinates."*

Più una matrice (**Canvas tool matrix**) riga per tool, con lo stato *prima*, l'azione desiderata,
la **priorità P0/P1/P2** e la provenienza dell'evidenza, e una disciplina esplicita: **documented**
(un sorgente Adobe nomina la gesture), **inferred** (obiettivo di progetto), **proposed** (fino a una
cattura dal prodotto corrente). E la regola di scrittura: *"Do not present inferred rows as exact
Photoshop menus."*

Da noi la stessa matrice sarebbe corta e si scriverebbe in poche ore, perché il codice ha già
distinzioni precise che nessuno ha ancora messo in tabella: gli strumenti che campionano o ancorano
un punto (clone, gradiente, secchio, contagocce, bacchetta), quelli con un'operazione pendente
(crop, trasformazione, testo in editing), e la tela con o senza selezione.

**Leva.** Scrivere il contratto prima delle voci: (a) chi colpisce il bersaglio è un'unica funzione
di hit-test che restituisce il tipo di bersaglio; (b) ogni menu si risolve da un **modello puro**
(tipo di bersaglio × tool attivo × stato documento × piattaforma × operazione attiva) che fornisce
etichetta, id, parametri, stato abilitato e **motivo** (si innesta su C1); (c) una matrice nel repo
con le tre colonne di provenienza, così una voce non documentata non finisce per sembrare una
parità accertata.

**Verifica.** Un test per ogni modello di menu sulle righe condizionali (bersaglio giusto, stato
sbagliato), più un test di routing del click secondario che provi che non parte nessuna azione
primaria. È la regola 7 del loro contratto, e si scrive senza doppino.

---

### C5 · L'interazione coi layer: la regola manca, non la funzione — **C** / **P**

**Cosa c'è già.** Albero e indentazione, gruppi collassabili, lock ereditati, clipping
(`clipBaseOf`), drag di riordino con auto-scroll, selezione multipla con evidenziazione, doppio
click cablato in vari punti del pannello, menu contestuale per riga.

**Cosa manca, per lettura e per quello che il repo già dichiara.**

1. **La regola della multiselezione sui comandi.** PhotoCraft la scrive nella regola 2 del
   contratto (§C4) e la applica a *"layers, channels, paths, and presets"*. Da noi
   `selectedLayers()` esiste ma non c'è un punto che decida *cosa* fa un comando quando la riga
   cliccata è dentro o fuori la selezione. È il tipo di regola che, non scritta, produce
   comportamenti diversi in tre pannelli. Il porting plan la mette in **W2**; la si chiude con un
   helper chiamato dai comandi, non con N correzioni.
2. **Il filtro del pannello livelli.** PhotoCraft dichiara: *"Kind, Name and Mode; the other six
   missing"* (Effect, Attribute, Color, Smart Object, Selected, Artboard). Da noi il pannello
   disegna `panelRows` senza alcun filtro. A 4097 layer — il documento di riferimento di questo
   repo — il filtro per nome/attributo **non è un abbellimento**: è la differenza fra trovare un
   layer e non trovarlo.
3. **Le micro-interazioni che costano una riga.** Dalla loro tabella di parità: la **rotella sul
   pannello livelli** che passa i blend mode; il **drop sulla cartella New** e sul **cestino**;
   **Clip Thumbnails to Layer Bounds**; le righe dei filtri smart che si trascinano per riordinare
   con una linea che segna il punto di rilascio, ⌥-drag per copiare, drop su Delete per rimuovere.
   Nessuna è un algoritmo, tutte sono memoria muscolare.
4. **Le semantiche del doppio click, scritte una volta.** PhotoCraft le elenca in una tabella
   (`ui-design.md` §Interaction models): *"Double-click: on the name renames in place; on the
   Background makes it a normal layer; on an adjustment or fill thumbnail opens its Properties; on
   a Smart Object thumbnail opens its contents; anywhere else on the row opens Layer Style."* Da noi
   il doppio click esiste ma sparso nel pannello, quindi la regola non è né documentata né verificabile
   in un test solo.
5. **Rinominare in riga, e Tab/Shift+Tab.** Il loro elenco di scorciatoie include *"Tab / ⇧Tab
   rename the next layer"*, che è il modo più rapido di nominare una pila di layer appena creata.

**Leva.** Un helper di policy per i comandi sui layer (C5.1) e poi le micro-interazioni come voci
a sé, ognuna con un test di interazione. Il rischio da evitare è fare della multiselezione un
cantiere: la regola è mezza giornata, le micro-interazioni sono ciascuna poche righe.

**Verifica.** I cinque compiti scriptati (§1.2) misurano *click e vicoli ciechi*: il filtro del
pannello e la regola della multiselezione si vedono nel transcript del compito "selezionare un
soggetto e mascherarlo", non in un benchmark.

---

### C6 · History: lista, nome delle voci e sorgente dell'History Brush sono un blocco solo — **C**

**Meccanismi oggi.** `History` tiene snapshot con `version` (e il `version` esiste proprio per
rispondere a "il documento è salvato?"), ma non espone una lista all'interfaccia: nessun
`states()`, nessuna etichetta, nessun salto a uno stato. `U04` lo dice già: *"Undo/Redo esistono,
la lista no. `History` tiene snapshot con `version`, quindi i dati per una lista ci sono già."*

**Perché è un blocco e non tre voci.** Il pannello History, l'etichetta delle voci e la sorgente
dell'History Brush (Q11) sono tre facce di **una** struttura: un elenco di stati nominati e
saltabili. PhotoCraft la espone come un pannello vero, con il contorno completo — *"camera button,
New Snapshot dialog (⌥-click: Name, From), the first snapshot (the document as opened), snapshot
rows (click returns and selects, rename, delete; the trash deletes the selected snapshot, and a
snapshot or state dragged onto it), `history.*Snapshot` commands"* — e dichiara onestamente cosa
manca (*"the snapshot History Options and History Brush sources to come"*).

**Leva.** Esporre dall'`History` una vista (stati, etichetta, indice corrente, limite, byte) e
tenere `Snapshot` con l'etichetta da C2. Il resto — pannello, salto, snapshot, brush — diventa
lavoro di interfaccia su un modello già pronto, invece di tre lavori che si toccano a vicenda.

**Verifica.** Il limite e la memoria sono dichiarati nel pannello; annullare un gesto annullato non
crea voci; il salto a uno stato non lascia il documento in uno stato che il salvataggio non
riconosce (`version` deve restare coerente).

### C7 · Non c'è una palette dei comandi, e il menu non è raggiungibile da tastiera — **C**

**Meccanismo.** Ho cercato: in `src/**` non esiste alcuna palette o ricerca di comandi. Il commento
di `types.ts` promette che *"the menu bar, the keyboard and the console all run the same object"*,
ma la console non è un oggetto dell'interfaccia — è un'idea. Le voci di menu si raggiungono col
punto, e le scorciatoie sono una stringa su ogni comando.

**PhotoCraft ha tre cose che insieme risolvono il problema.**

- **Command palette con i recenti** (`ui-parity.md`: *"Command palette with recents — done"*,
  UI-217-7).
- **Barra dei menu dalla tastiera**: *"Alt / F10 focus the bar, ← → ↓ ↵ drive it, Alt+letter opens a
  menu, underlined mnemonics run items"*, con nota di piattaforma (su macOS usa la barra nativa).
- **Set di scorciatoie per piattaforma** con Summarize e glifi (§C3).

**Perché conta per noi più che per un'app nativa.** In una pagina web il browser si riserva
combinazioni (Ctrl+W, Ctrl+T, Ctrl+Shift+S — lo dice già `U05`), quindi una scorciatoia *non è un
canale affidabile*. Una palette che si apre con un tasto non contendibile e che cerca negli stessi
`label` dei comandi è il canale che resta. È anche l'unico modo in cui i cinque compiti scriptati di
§1.2 diventano brevi: cercare "flatten" costa due tasti e zero click.

**Leva.** La palette è poca cosa **se** `Command` espone già id, etichetta e menu — ed è così.
Richiede: apertura con tasto dedicato, ricerca su etichetta e percorso di menu, recenti,
e l'esecuzione dallo stesso percorso della voce di menu (compreso C1, cioè abilitazione con motivo).

**Verifica.** Ogni voce della palette mostra lo stesso stato abilitato del menu; un comando non
eseguibile dalla palette dice perché; i recenti sopravvivono al riavvio della sessione.

---

### C8 · La verifica dell'interfaccia senza utenti è già stata progettata: si porta qui — **C**

**Meccanismo.** Questo repo verifica l'interfaccia con pagine di regressione headless
(`scripts/*-regression.html`, `run-browser-cdp-checks.mjs`) che confrontano pixel e contatori: è un
sistema serio per la *correttezza* e inutile per l'*interazione*. Non esiste un modo per dire "questa
voce di menu esiste, è disabilitata, e dice questo motivo".

**PhotoCraft separa tre cose che da noi sono una sola.**

1. **Un canale di controllo** (`docs/control-protocol.md`, ~100 KB; `docs/mcp.md`): un server MCP
   (`photocraft-cli mcp --automation-read-root … --automation-write-root …`) per pilotare l'app, con
   l'obiettivo dichiarato nella regola 6 del contratto: *"select a menu item without pixel
   coordinates, while retaining real pointer tests and screenshots"*.
2. **Dati di ispezione** dell'interfaccia, e **screenshot offscreen**:
   `ui-design.md` chiude la sezione dei modelli di interazione con *"Check every new panel with the
   offscreen snapshot tool"*, e il crate ha `screenshot.rs` + `screenshot_tests.rs`.
3. **Test come contratti di interazione**, non come differenze di pixel. I loro nomi sono l'elenco di
   ciò che considerano una promessa: `layer_props_ui_tests`, `layer_shortcut_tests`,
   `layer_thumb_bounds_tests`, `mask_thumb_refresh_tests`, `hidden_layer_tests`,
   `new_layer_button_tests`, `new_group_button_tests`, `blend_dropdown_keys_tests`,
   `blend_dropdown_wheel_tests`, `dropdown_press_tests`, `alt_click_tests`, `move_auto_select_tests`,
   `nudge_bundle_tests`, `caps_lock_tests`, `tool_memory`, `tool_shortcut_tests`,
   `transform_undo_tests`, `status_bar_tests`, `empty_workspace_tests`, `notice_text_tests`,
   `options_bar_mode_wheel_tests`.

**Perché è il vettore più sottovalutato di questo documento.** Senza di esso tutti gli altri si
verificano a occhio, e la regola del repo (*"una modifica di UX si accetta con il transcript dei
cinque compiti"*) resta una buona intenzione. Con esso, C1–C7 diventano testabili: un modello di menu
si verifica da solo, una palette si prova per id, un'etichetta di undo si legge.

**Leva, in ordine di costo.** (a) Un **modello di menu puro** (§C4) è già verificabile senza
browser: è il primo pezzo di infrastruttura da scrivere. (b) Un comando di sviluppo che stampa, per
ogni voce: id, percorso, scorciatoia, abilitato e motivo — è il "dato di ispezione" nella sua forma
minima, e si legge anche in un test. (c) Solo dopo, se serve, un canale esterno per pilotare la
pagina.

---

## 3. Da PhotoCraft: cosa è **direttamente** utilizzabile

| Cosa | Dove | Perché è utilizzabile direttamente |
|---|---|---|
| **Contratto di dispatch dei menu contestuali** | `docs/context-menu-parity.md` | Sette regole in prosa, si portano come criterio di accettazione, non come codice |
| **Matrice tool × stato** con P0/P1/P2 e colonna *documented / inferred / proposed* | idem, "Canvas tool matrix" | Modello di tabella da riempire con i nostri tool; insegna a non spacciare un'inferenza per parità |
| **Modello del comando con motivo** | `crates/engine/src/cmd.rs`, `cmd/enabled.rs` | `enabled: fn(&Session) -> Result<(), String>` + predicati condivisi + `journal: bool` |
| **`coalesce` come chiave di parametro** | `crates/engine/src/cmd/brush_cmds.rs:1135` + i suoi test | Un gesto = una voce, per costruzione invece che per disciplina |
| **Catalogo dei menu come dato + parità generata** | `menu_catalog.rs` + `cargo xtask parity` → `parity-checklist.md` | Rende contabili copertura, conflitti e rimappatura |
| **Tabella dei modelli di interazione** | `docs/ui-design.md` §"Interaction models" | Formato `caratteristica → modulo → comportamento` con i contratti dentro (doppio click, commit, coalesce) |
| **Tabella dei pannelli con Stato + evidenza** | `docs/ui-parity.md` §"Panels and workspace" | Stato dichiarato per voce (*done / partial / missing*) con il numero di issue e il file di test; le voci *partial* dicono cosa manca |
| **Registro dei divari in negativo** | `docs/gaps.md` (G3 backlog utenti, G4 feeling del pennello, G5 transform, G7 workspace come dialoghi, G9 pannelli/preferenze, G11 Actions) | Il formato: un documento che dice dove **loro** sono indietro rispetto a Photoshop |
| **Test di interazione per nome** | `crates/ui-egui/src/*_tests.rs` | L'elenco di cui sopra è un catalogo di promesse da copiare una per una |
| **Screenshot offscreen come parte del ciclo di sviluppo** | `screenshot.rs`, `ui-design.md` | *"Check every new panel with the offscreen snapshot tool"* |

## 4. Da PhotoCraft: cosa è **indirettamente** utilizzabile (logica e invarianti)

### 4.1 Un solo oggetto, e anche una sola abilitazione

Il commento di `src/commands/types.ts` cita già PhotoCraft per il principio giusto: menu, tastiera e
console eseguono lo stesso oggetto. La loro regola 6 aggiunge la metà che manca: *"Use the same
command id and enablement as the menu bar/options bar."* L'id c'è; l'abilitazione è ricalcolata in
ogni punto della UI (§C1). Il principio vale quanto la sua seconda metà.

### 4.2 Mai un no-op cliccabile

*"An unavailable feature is disabled with a reason or omitted, never a clickable no-op."* È una
regola di prodotto verificabile, e da noi **non è rispettata**: `app.ts:1376` scarta silenziosamente
e `app.ts:849` mostra `'No layer here'` come caso speciale invece che come motivo di una politica
condivisa.

### 4.3 Il vocabolario dell'evidenza applicato alla UX

Nella performance questo repo ha già `C/P/V`. PhotoCraft usa un vocabolario analogo per
l'interfaccia: **documented** (una fonte Adobe nomina la gesture), **inferred** (obiettivo di
progetto), **proposed** (fino a una cattura dal prodotto corrente), con l'istruzione *"Do not present
inferred rows as exact Photoshop menus"*. In `ui-parity.md` lo stesso vale per lo stato di una
funzione: *done / partial / missing*, con il numero di issue e il file di test, e le voci *partial*
che dicono cosa manca (*"12 of 178 do nothing"*, *"Kind, Name and Mode; the other six missing"*).
È la stessa disciplina del resto della sessione applicata a un dominio dove l'evidenza è più debole:
un'opinione sull'interfaccia diventa una riga con lo stato e la fonte, oppure non entra.

### 4.4 La tastiera è un canale, non *il* canale

Loro hanno tre canali sovrapposti: scorciatoie rimappabili e con set, mnemonici della barra dei menu
(Alt/F10, frecce, Alt+lettera), palette con recenti. In una pagina web questo non è ridondanza: è
necessario, perché il browser cattura combinazioni (lo dice `U05`). La conseguenza operativa è una
regola da adottare: **nessun comando raggiungibile solo da una scorciatoia che il browser può
catturare** — che è già scritto in U05, e che la palette di C7 soddisfa per costruzione.

### 4.5 I tasti si leggono dalla posizione fisica, non dal carattere

`registry.ts` ha già un inizio corretto (`shortcutOf` usa `e.code` per `Key*`, `Digit*`,
`BracketLeft/Right`). PhotoCraft ne fa una conseguenza dichiarata: su molti layout `[` e `]`
richiedono AltGr, quindi usa *"a data table of such layouts (`LAYOUTS`, add rows to support one more)
and a fallback for all others: the keys at the US `[` / `]` positions act as `[` / `]` when they
don't type brackets"*. La lezione è la forma: **una tabella dati più un fallback**, non una serie di
condizioni nel codice.

### 4.6 L'undo diventa leggibile quando le voci hanno un nome

Con `coalesce` e le etichette, annullare smette di essere "torna indietro" e diventa "annulla
Opacità layer", e il pannello History può esistere. È la differenza fra un pulsante e una storia.

### 4.7 Una preferenza che non fa nulla è un difetto, non una nota

*"Every preference takes effect — partial: 12 of 178 do nothing"*. Da noi `U03` chiede il reset del
tool e i preset; la parte che si porta dietro è il **requisito di dichiarare quali controlli non
hanno effetto**, invece di lasciarli lì.

### 4.8 Un workspace è uno stato, non un dialogo (lezione in negativo)

`docs/gaps.md` G7 si intitola *"Workspaces shown as parameter dialogs"*: PhotoCraft ha reso una
funzione di layout come un modulo da compilare, e lo registra come divario. Da noi il punto è
rilevante perché `photocraft-quality-gaps.md` §3 propone i workspace come lavoro futuro: la lezione
arriva prima del lavoro.

### 4.9 I comandi con `params` descritti sono anche l'API

`CommandSpec` porta un campo `params` *"human/agent-readable parameter description (JSON-ish)"*, e su
quello si appoggiano il canale di controllo e l'MCP. Da noi l'API verso l'esterno è
`src/plugins/guide.md` (292 righe) e `plugins/manager.ts`. Vale un confronto diretto: se i comandi
esponessero una descrizione dei parametri, il plugin system e un'eventuale automazione leggerebbero
la stessa fonte invece di due.

---

## 5. Cosa **non** prendere

1. **Il docking completo.** Le loro stesse tabelle danno *"Panel groups float and tear off into OS
   windows — missing"* e *"Drag panels to reorder and regroup — partial"*. Nel browser non esiste un
   equivalente e non è una leva: il layout a pannelli fissi con poche dimensioni ricordate è la
   scelta giusta, e `"Window size and dock width remembered — done"` è già l'obiettivo raggiungibile.
2. **I 35 pannelli della Window menu.** `"30 of 35 Window-menu panels exist"` è una misura di
   fedeltà a Photoshop, non un obiettivo di prodotto per una pagina web.
3. **La barra del titolo nativa e il window frame** (`titlebar.rs`, `window_frame_tests.rs`).
4. **La parità numerica con Photoshop.** La prendono come metro di copertura dei menu e la negano
   dove non è dimostrabile; lo stesso vale per noi: i 163 item del menu Layer dicono quanto manca,
   non quanto bisogna averne.
5. **L'importazione del formato `.kys`.** È un progetto a sé; la parte trasferibile è lo *schema*
   (set, `Summarize`, conflitti, glifi per piattaforma), non il parser.
6. **La replica dei test per nome.** I loro `*_tests.rs` sono un catalogo di promesse: si copiano le
   promesse, non i nomi dei file. Un `layer-thumbs-clip-regression.html` che verifica *quella* regola
   vale più di dieci file chiamati come i loro.

---

## 6. Piano in round

### Round 0 — guardare prima di toccare (ore)

| # | Intervento | Perché prima |
|---|---|---|
| 0.1 | Uno script di sviluppo che stampa per ogni comando: id, percorso di menu, scorciatoia, abilitato e **motivo** | È il "dato di ispezione" minimo (C8) e la base di C1 e C3 |
| 0.2 | Eseguire i cinque compiti scriptati di §1.2 e salvare il transcript come baseline | Senza baseline, ogni round successivo si giudica a occhio |
| 0.3 | Contare i siti che derivano `disabled` a mano | È il numero che C1 deve abbattere |

### Round 1 — vittorie isolate (giorni)

| # | Intervento | Vettore | Rischio |
|---|---|---|---|
| 1.1 | `enabled` restituisce un motivo; predicati condivisi; la voce lo mostra | C1 | basso |
| 1.2 | Etichetta nelle voci di undo + chiave `coalesce` nei comandi di parametro | C2 | medio |
| 1.3 | Catalogo dei menu come dato + audit dei conflitti di scorciatoia nella suite | C3 | basso |
| 1.4 | Micro-interazioni dei layer: rotella sui blend, drop su New/cestino, rinomina in riga, Tab/⇧Tab | C5.3–5.5 | basso |
| 1.5 | Esporre la lista degli stati dall'`History` (dati, non pannello) | C6 | basso |

### Round 2 — struttura (settimane)

| # | Intervento | Vettore |
|---|---|---|
| 2.1 | Hit-test unico del bersaglio + modelli di menu puri + matrice nel repo | C4 |
| 2.2 | Palette dei comandi con recenti + barra dei menu da tastiera | C7 |
| 2.3 | Policy unica della multiselezione per i comandi sui layer | C5.1 |
| 2.4 | Pannello History con salto, limiti dichiarati e snapshot | C6 |
| 2.5 | Filtro del pannello livelli (nome, tipo, modo) | C5.2 |
| 2.6 | Test di interazione come contratti, per nome | C8 |

### Round 3 — orizzonte

Actions/scripting sopra il registro comandi (il modello con `params` descritti, §4.9), preferenze che
hanno effetto dichiarato, e la parte di C4 che riguarda i tool con operazione pendente.

### Criteri di accettazione proposti

| Criterio | Misura |
|---|---|
| Nessun no-op cliccabile | Ogni voce disabilitata ha un motivo mostrabile |
| Un gesto = una voce | Un trascinamento di slider produce una voce; annullare a metà non ne lascia orfane |
| Copertura contabile | Il file generato esiste, e la suite fallisce su conflitto di scorciatoia o voce senza comando |
| Raggiungibilità | Ogni comando è raggiungibile dalla palette; nessuno **solo** da una scorciatoia contendibile |
| I cinque compiti | Click e tasti scendono; zero nuovi vicoli ciechi |

---

## 7. Registro delle affermazioni

| # | Affermazione | Certezza | Evidenza |
|---|---|---|---|
| 1 | `enabled` è un booleano e un comando disabilitato non spiega nulla | **C** | `src/commands/types.ts`; `src/ui/app.ts:1376` |
| 2 | La politica di abilitazione è ricalcolata a mano in ~15 punti della UI | **C** | `layerPanel.ts:216,221,585,602,835-839,1085-1087`; `app.ts:849` |
| 3 | PhotoCraft restituisce il motivo come stringa, con predicati condivisi | **C** | `crates/engine/src/cmd.rs`; `cmd/enabled.rs` @ `7ac7b8b` |
| 4 | PhotoCraft ha `coalesce` come parametro con test sulla legge | **C** | `cmd/brush_cmds.rs:1135` e `cmd/brush_cmds/tests.rs` |
| 5 | Le voci di undo da noi non hanno etichetta | **C** | `src/core/history.ts` (`Snapshot` non ha label) |
| 6 | Non esiste una palette dei comandi | **C** | ricerca in `src/**`: nessun riferimento |
| 7 | PhotoCraft ha palette con recenti, barra menu da tastiera, set di scorciatoie | **C** | `docs/ui-parity.md` §"Panels and workspace" e §"Keyboard shortcuts" |
| 8 | PhotoCraft genera la copertura dei menu dal catalogo | **C** | `docs/parity-checklist.md`, `cargo xtask parity` |
| 9 | Esiste un contratto di dispatch in 7 regole per i menu contestuali | **C** | `docs/context-menu-parity.md` |
| 10 | PhotoCraft distingue *documented / inferred / proposed* e vieta di spacciare le inferenze per parità | **C** | idem, intestazione e note |
| 11 | Da noi la selezione multipla esiste ma la sua regola nei comandi non è scritta | **C** | `layerPanel.ts` (`renderedSelected`, `selectedLayers()`); nessun helper equivalente |
| 12 | Il pannello livelli non ha filtro; PhotoCraft ne ha 3 di 9 | **C** | `panelRows` senza filtro; `ui-parity.md` ("Kind, Name and Mode; the other six missing") |
| 13 | PhotoCraft ha un canale di controllo e dati di ispezione per provare l'interfaccia senza coordinate | **C** | `docs/control-protocol.md`, `docs/mcp.md`, `screenshot.rs` |
| 14 | I cinque compiti scriptati sono il metro accettato dal repo | **C** | `photocraft-quality-gaps.md` §11 |
| 15 | Le micro-interazioni dei layer elencate in §C5.3 sono a basso costo e alto effetto percepito | **P** | giudizio; da verificare col transcript dei cinque compiti |
| 16 | Il filtro del pannello conta davvero a 4097 layer | **V** | plausibile, non misurato: dipende da come si cerca un layer oggi |
| 17 | La palette riduce i click dei compiti scriptati | **V** | non misurato |
| 18 | Portare il canale di controllo (MCP) convenga in una pagina web | **V** | costo non stimato; C8 lo rimanda come opzionale |
| 19 | Il workspace come dialogo sia un difetto anche per noi | **P** | per ora è una proposta di questo repo, non un difetto verificato |
| 20 | La ridondanza dei canali (tastiera, mnemonici, palette) sia necessaria nel browser | **P** | conseguenza di U05; non verificata su browser reali |

---

## 8. Provenienza e riproducibilità

| Progetto | Percorso / URL | Commit | Data |
|---|---|---|---|
| `lossy-layers` | `C:/Users/39389/Desktop/lossy-layers` | branch `dev`, worktree con modifiche non committate | 2026-10-27 |
| PhotoCraft (locale, vecchio) | `C:/Users/39389/Documents/XuanZhi9/photocraft` | `b805a80` (= `origin/main`) | 2026-10-11 |
| PhotoCraft (aggiornato) | `https://github.com/storytold/photocraft` (`upstream`) | `7ac7b8b` (main) | 2026-10-27 |
| Clone temporaneo usato per l'analisi | `%TEMP%\pc-upstream` (`--depth 1`) | `7ac7b8b` | — |

Il checkout locale di PhotoCraft **non è stato modificato**: è stato usato solo come sorgente di
fetch verso il clone temporaneo.

```powershell
# aggiornare il confronto (origin/main e' la copia locale: l'aggiornamento e' upstream)
git -C C:\Users\39389\Documents\XuanZhi9\photocraft fetch upstream main

# rileggere le fonti UX aggiornate
$t="$env:TEMP\pc-upstream"
Copy-Item "$t\docs\context-menu-parity.md"  .   # contratto di dispatch
Copy-Item "$t\docs\ui-design.md"            .   # modelli di interazione
Copy-Item "$t\docs\ui-parity.md"            .   # pannelli e scorciatoie, misurati
Copy-Item "$t\docs\parity-checklist.md"     .   # copertura dei menu, generata
Copy-Item "$t\docs\gaps.md"                 .   # divari dichiarati, incluso l'UX
```

---

## 9. Cosa resta aperto

1. **I cinque compiti scriptati non sono mai stati registrati.** Finché non c'è il transcript di
   baseline (round 0.2), questo documento è un elenco di ipotesi sull'interfaccia — la categoria di
   affermazione più debole di tutta la sessione.
2. **Quanta parte della multiselezione è già usata dai comandi** e quanta la ignora: da misurare
   prima di scrivere la policy di C5.1, altrimenti si progetta una regola per codice che non la usa.
3. **Quali controlli da noi non hanno effetto** (l'equivalente del loro "12 of 178"): non censito.
4. **Se il pannello livelli regga il filtro** a 4097 layer senza costare un render per tasto premuto
   (il pannello è già memoizzato per firma di riga: il filtro deve entrare in quella firma).
5. **Se convenga un canale di controllo** per l'interfaccia, o bastino il modello di menu puro e uno
   script di ispezione: C8 (a) e (b) costano poco e si fanno prima della domanda.


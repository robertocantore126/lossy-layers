# Handoff per DeepSeek — app desktop più veloce con Tauri (31 ottobre 2026)

Branch di partenza: `dev` a `5fe98c9` (non pushato). Lavora su un branch nuovo
da lì, `perf/tauri-desktop`. Scritto da Claude dopo aver costruito l'app
desktop (`src-tauri/`) e spostato i modelli AI su ONNX Runtime + DirectML.

**Leggi tutto prima di toccare codice.**

## Dove siamo

- `npm run desktop` apre la stessa app web in una finestra Tauri 2 (WebView2).
  `README.md` → "The desktop app".
- I modelli dell'Object Selection girano in Rust (`src-tauri/src/ort_service.rs`).
  Il codice TypeScript li raggiunge da `src/segment/native.ts` e
  `src/segment/tauri.ts`. Banco selezione: 1,9 s a riquadro contro 3,7–4,0 s
  nel browser, IoU 0,816 (browser 0,815).
- Tutto il resto dell'app (compositing, anteprima JPEG, filtri, salvataggio)
  gira ancora esattamente come nel browser. Questo piano riguarda quello.

## Il vincolo che decide tutto

**Spostare dati tra la pagina e Rust costa.** Misurato oggi sulla 3060:

| Canale | Velocità |
|---|---|
| IPC di Tauri (`invoke`) | ~75 MB/s (12 MB = 160 ms) |
| Endpoint HTTP loopback (`ort_service.rs`, `endpoint`) | ~120 MB/s, limitato dall'upload di WebView2; il server legge 12 MB in 10 ms |

Quindi un pezzo conviene spostarlo in Rust solo se fa **molto calcolo per pochi
byte**. Un documento 4096² RGBA sono 64 MB, cioè circa mezzo secondo di solo
trasporto. Ogni task sotto lo tiene in conto.

## 0. Regole

1. Fai i task **nell'ordine**, uno alla volta. Ogni task ha: obiettivo, dove,
   cosa fare, gate, criterio di chiusura, cosa NON fare.
2. **Misura prima, poi cambia, poi rimisura** con lo stesso scenario. Un task
   senza numeri prima/dopo non è chiuso. Prima/dopo a coppie alternate (A B A B),
   con un warmup. Le GPU qui variano di 2–3× da una misura all'altra: una sola
   coppia non prova niente.
3. **La versione browser non deve cambiare.** Tutto il codice nuovo lato pagina
   passa da un controllo su `__TAURI_INTERNALS__` (vedi `src/segment/tauri.ts`)
   e nel browser non fa nulla. `npm run build` deve continuare a produrre
   `dist/artifact.html` funzionante.
4. Gate da tenere verdi: `npm test`, `npm run test:perf`, `npm run test:gpu`.
   Se un gate fallisce anche su `5fe98c9` senza le tue modifiche, scrivilo nel
   registro e non correggerlo qui. Noto: `object-selection-regression` fallisce
   già (il contesto finto non ha `store.activeLayer`).
5. Commit con l'identità già configurata nel repo
   (`rob126 <73017206+robertocantore126@users.noreply.github.com>`). Non usare
   altre email. **Niente push.** Un commit per task chiuso.
6. Registro: aggiungi in cima a `docs/handoff-log.md` una sezione
   "DeepSeek Tauri 31/10" con, per ogni task, stato (CHIUSO / NON CHIUSO),
   numeri prima/dopo, file toccati, commit.
7. Un task che non si chiude dopo due ipotesi misurate va segnato NON CHIUSO
   con i numeri. Riporta il codice a gate verdi (revert, o dietro un flag
   spento) e passa al task dopo.
8. **File non tuoi.** In `dev` ci sono modifiche non committate di un'altra
   sessione: `src/pipeline/crunch.ts`, `codecs.ts`, `builtinCodecs.ts`,
   `src/ui/app.ts`, `crunchPanel.ts`, `src/tools/transform.ts`,
   `src/core/tiles/*`, `src/gpu/engineClient.ts`. Non committarle e non
   sovrascriverle. Se un task deve toccare uno di questi file e le modifiche
   sono ancora lì, fermati e chiedi all'utente.
9. Il disco C: è quasi pieno. Build Rust con `CARGO_TARGET_DIR=E:/lossy-tauri-target`.

## Trappole già incontrate

- **Dialog "Leave site?".** Se il documento è modificato, ogni reload della
  pagina (anche quello automatico di Vite dopo una modifica a un file) apre un
  dialog nativo. Il dialog blocca la pagina, e CDP non lo vede né lo chiude
  (`Page.handleJavaScriptDialog` risponde "No dialog is showing"). Prima di
  modificare file mentre misuri, riavvia l'app con un documento pulito.
- **Vista spostata.** Dopo un riavvio la camera può restare spostata e i drag
  finiscono fuori dal documento senza nessun errore. Premi Fit (il pulsante
  con testo `Fit`) prima di misurare con coordinate fisse.
- **VRAM piena.** Se un'altra pagina tiene modelli WebGPU in memoria (per
  esempio il Browser pane di Claude con il banco aperto), la GPU arriva a
  11,6/12 GB e tutto rallenta di 3×. Controlla `nvidia-smi` prima di misurare.
- **`window.__TAURI__.core` è congelato** (`Object.freeze`): non si può
  avvolgere `invoke` lì. Si usa `__TAURI_INTERNALS__.invoke`.
- **`dragDropEnabled: false`** in `tauri.conf.json` è voluto: lascia arrivare
  alla pagina il drop di file HTML5 su cui l'app si basa.
- **Readback dalla GPU.** `getImageData` su un canvas normale legge dalla GPU
  ed è lento (fino a 1,66 s in un solo gesto). Per il lavoro sui pixel usa
  `newReadableCanvas` o `readableCopy` (`src/core/canvas.ts`).

---

## T0 · Strumento di misura nella finestra Tauri

**Obiettivo.** Misurare la finestra desktop con gli stessi scenari del browser.
`scripts/bench/drag.mjs` lancia il suo Chrome headless e non può misurare
WebView2.

**Come si collega.** Avvia l'app con il debugging remoto attivo:

```
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 cargo tauri dev --release
```

`http://127.0.0.1:9223/json/list` elenca la pagina e i worker, ciascuno con il
suo `webSocketDebuggerUrl`. Da lì `Runtime.evaluate`, `Input.dispatchMouseEvent`
e `Profiler.*` funzionano come in Chrome.

**Cosa fare.**
1. `scripts/tauri/cdp.mjs`: una funzione `connect()` che si aggancia alla pagina
   di 1420, più gli helper `evaluate`, `drag`, `profile` (self time per
   funzione, anche dei worker).
2. Un'opzione `--tauri` per `scripts/bench/drag.mjs` (o uno script gemello)
   che fa lo stesso scenario sulla finestra già aperta invece di lanciare
   Chrome.
3. Tre scenari di riferimento, ciascuno con numeri **browser e Tauri**:
   - (a) il drag bench sul file stress
     (`stress-output/lossy-stress-4096-layers-4096px-seed20261014.lossy`);
   - (b) apertura e salvataggio dello stesso file;
   - (c) Export JPEG di un documento 4000×3000.

**Gate.** Nessuno nuovo; non tocca codice dell'app.

**Chiuso quando** il registro ha la tabella baseline dei tre scenari (mediana
di 5 ripetizioni, browser e Tauri), sulla stessa macchina e nella stessa sessione.

**Non fare:** misurare con la finestra minimizzata o coperta. WebView2 rallenta
le pagine nascoste, e i numeri non valgono.

## T1 · Opzioni del motore WebView2

**Obiettivo.** Togliere i freni del browser che in un'app desktop non servono.

**Dove.** `src-tauri/tauri.conf.json` → `app.windows[0].additionalBrowserArgs`.
Attenzione: impostarlo **sostituisce** i default di Tauri. Copia prima quelli
attuali di Tauri 2: `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`.

**Cosa provare**, uno alla volta, misurando ciascuno con gli scenari di T0:
- `--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`
  (la finestra coperta da un'altra app non deve rallentare l'anteprima);
- `--js-flags=--max-old-space-size=8192` (heap JS più grande: oggi i file
  grandi finiscono contro il limite).

**Gate.** `npm test` (nel browser non cambia nulla, ma tienilo verde).

**Chiuso quando** ogni opzione tenuta ha un numero che la giustifica. Le altre
non vanno nel file.

**Non fare:** `--disable-gpu-sandbox`, `--no-sandbox` o qualsiasi opzione che
abbassi la sicurezza. Non toccare le opzioni WebGPU senza un numero.

## T2 · Isolamento cross-origin nativo (thread veri sempre)

**Obiettivo.** `crossOriginIsolated === true` nella finestra, senza il service
worker di ripiego. Così `SharedArrayBuffer` e i percorsi multi-thread già
scritti (`parallelFlatten`, `tileFilterWorkers`, codec WASM con thread) girano
sempre.

**Contesto.** Oggi lo ottiene `src/core/isolation.ts` con
`coi-serviceworker.js` (flag `coiShim`): un reload, e in certi casi non funziona
affatto. Vite manda già gli header giusti quando `LOSSY_COI=1`
(`vite.config.ts`).

**Cosa fare.**
1. Produzione: in `tauri.conf.json`, `app.security.headers` con
   `Cross-Origin-Opener-Policy: same-origin` e
   `Cross-Origin-Embedder-Policy: credentialless`. Deve essere
   **credentialless, non require-corp**: l'app importa transformers.js da
   jsDelivr e scarica i modelli da Hugging Face, e require-corp li bloccherebbe.
2. Sviluppo: `vite.config.ts` attiva gli stessi header anche quando è
   impostata `TAURI_ENV_PLATFORM`. Tauri la passa a `beforeDevCommand`;
   verificalo con un `console.log` prima di contarci.
3. Controlla che `prepareIsolation` risponda `'isolated'` senza registrare il
   service worker.
4. Verifica che l'endpoint loopback dei modelli (`fetch` verso
   `127.0.0.1:<porta>`) funzioni ancora sotto COEP. Se non funziona, aggiungi
   `Cross-Origin-Resource-Policy: cross-origin` alle risposte in
   `ort_service.rs` → `serve`.

**Gate.** `npm test`, `test:perf`. Nel browser l'isolamento resta com'è oggi.
Object Selection funziona nella finestra (download, caricamento, drag).

**Chiuso quando** gli scenari di T0 mostrano la differenza tra prima e dopo,
soprattutto Merge Visible / Flatten e i filtri a tile.

**Non fare:** togliere `coi-serviceworker.js`; serve ancora al browser.

## T3 · Apri, salva e autosalvataggio da Rust

**Obiettivo.** Nella finestra desktop i file passano da Rust: niente file
picker del browser né quota di 3 GB, scrittura atomica sul disco scelto
(anche `E:`) e un autosalvataggio che regge i file grandi.

**Dove.**
- `src/io/fileAccess.ts`: `pickOpen`, `pickSave`, `canWrite`, `writeTo`,
  `dropHandles`.
- `src/io/save.ts`, `src/io/lossyFile.ts`.
- Lato Rust: un nuovo modulo `src-tauri/src/files.rs`.

**Cosa fare.**
1. Dialoghi nativi con `tauri-plugin-dialog` (apri / salva con nome). Rust
   ricorda i percorsi che l'utente ha scelto e scrive **solo** su quelli.
   Nessun percorso arbitrario arriva dalla pagina.
2. I byte viaggiano sull'endpoint loopback già esistente, con lo stesso token.
   Aggiungi le rotte `/file/read` e `/file/write` in `ort_service.rs` → `serve`,
   o spostale in `files.rs`. La scrittura va su un file temporaneo accanto alla
   destinazione, poi `fsync` e rename. La lettura procede a pezzi, così il file
   stress non passa intero in memoria.
3. In `fileAccess.ts` aggiungi un backend Tauri con la stessa interfaccia. Il
   resto dell'app non deve sapere da dove arrivano i byte.
4. Le verifiche di `docs/safe-project-saving.md` (manifest, checksum, rilettura
   e confronto SHA-256) restano tutte. Cambia solo il trasporto.

**Gate.** `npm test` (soprattutto `project-file-regression`,
`save-safety-regression`). Nella finestra: salva il file stress, riaprilo, e i
pixel devono essere identici byte per byte.

**Chiuso quando** gli scenari (b) di T0 hanno i numeri prima/dopo, e un file
più grande della quota del browser si salva e si riapre.

**Non fare:** lasciare che la pagina mandi un percorso qualsiasi da scrivere o
leggere. Non toccare il formato `.lossy`.

## T4 · Export JPEG nativo

**Obiettivo.** Export JPEG più veloce sui documenti grandi: l'immagine finale
passa il ponte una sola volta, poi Rust codifica su più thread e scrive
direttamente sul file scelto.

**Prima di cominciare.** `src/pipeline/crunch.ts`, `codecs.ts` e
`builtinCodecs.ts` hanno modifiche non committate di un'altra sessione (regola
8). Se ci sono ancora, chiedi all'utente prima di toccarli.

**Contesto.** L'export (`src/ui/app.ts` → `exportJpeg`) usa `crunch(...)`, cioè
`toDataURL` (libjpeg-turbo di Skia) oppure l'encoder WASM (`@jsquash/jpeg`,
mozjpeg), con `passes` codifiche ripetute. **Il danno JPEG è il senso
dell'app**: l'export nativo deve dare lo stesso risultato dell'encoder scelto,
non un JPEG "migliore".

**Cosa fare.**
1. Misura prima (scenario c di T0) quanto costa davvero l'export e quanto ne
   costerebbe il trasporto (~64 MB per un 4096²). Se il guadagno atteso è sotto
   il 30 %, chiudi il task come NON CHIUSO con i numeri e fermati qui.
2. Rotta `/encode/jpeg` sull'endpoint: RGBA, qualità, passate, encoder.
   Per l'encoder `wasm` usa mozjpeg in Rust (crate `mozjpeg`) con le stesse
   impostazioni di `@jsquash/jpeg`; per l'encoder `canvas` usa libjpeg-turbo
   (crate `turbojpeg`).
3. Gate di parità: decodifica il risultato nativo e quello del browser e
   confronta i pixel. Deve uscire identico per l'encoder `wasm`; per `canvas`,
   scrivi nel registro la differenza massima e la PSNR. Senza parità resta
   dietro un flag spento.

**Gate.** `npm test`, `test:perf` e il gate di parità sopra.

**Chiuso quando** lo scenario (c) è più veloce di almeno il 30 % e la parità
regge.

**Non fare:** usare il JPEG nativo per l'**anteprima** compressa: è T5.

## T5 · Solo misura: anteprima compressa nativa

**Obiettivo.** Decidere con i numeri se l'anteprima compressa (codifica per
cella, `crunch.ts` → `encodeCell`) conviene in Rust. **Non implementarla.**

**Cosa misurare** nella finestra, con il file stress e durante un drag:
- tempo di codifica per cella oggi;
- byte per cella che dovrebbero passare il ponte, andata e ritorno;
- tempo che lo stesso lavoro richiederebbe in Rust. Fai una prova isolata con
  `turbojpeg`/`mozjpeg` su una cella di 512².

**Chiuso quando** il registro ha i tre numeri e una raccomandazione motivata,
sì o no.

## Fuori da questo piano

Tenere i pixel in Rust: il tile store (`native/fx-tiles`, oggi compilato in
WASM) e il compositing nativi. È l'architettura di Fotox: settimane di lavoro,
e separa la versione browser da quella desktop. Non iniziarlo senza una
decisione esplicita dell'utente.

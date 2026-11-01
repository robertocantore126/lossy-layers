# Stato ottimizzazioni GPU — 27 ottobre 2026

Branch di lavoro: `dev`. Le modifiche descritte sono committate su `dev`
(`fa92aa9`, `e199cc6`, `e19e598`).

Questo documento distingue le modifiche effettivamente implementate e
verificate dagli interventi ancora da fare. I tempi riportati sono misure
osservate nel browser di test disponibile, non garanzie su altri dispositivi.

## Completato

### Pavimento del render e misurazione

- `RenderGraph.scene()` riutilizza i nodi e confronta i campi direttamente,
  senza creare a ogni frame una stringa strutturale e un array di chiavi per
  ogni layer.
- Il risultato di `tileScene()` viene riutilizzato per la stessa scena, area e
  modalità; la revisione del grafo invalida la cache quando cambia la scena.
- Il percorso `present()` verifica il supporto una sola volta prima di passare
  la scena al render.
- Le cache dei bounding box dei tile sono indicizzate per `tile.id`, così la
  sostituzione di un oggetto tile con lo stesso ID non impone una nuova scansione.
- Il render raccoglie i tempi di preparazione dei box, `tileScene`, supporto,
  grafo, draw loop, submit e bitmap. `engine.stats()` espone p50/p95 sui frame
  recenti.

### Tratti live

- Il client invia al worker solo il rettangolo sporco dall’ultimo aggiornamento,
  ritagliato dalla bitmap del tratto; il primo aggiornamento inizializza invece
  la superficie completa del tratto.
- Il runtime mantiene una superficie temporanea per il tratto e applica i delta
  alle sole tile interessate, partendo dai pixel committati in quell’area.
  Sostituisce e rilascia le tile temporanee superate e scarta la superficie al
  termine del tratto.
- Il grafo confronta gli ID delle tile prima e dopo l’aggiornamento e limita il
  danno ai rettangoli delle tile cambiate, salvo cambi incompatibili di
  dimensione o riempimento, per i quali conserva il fallback più ampio.

### Pass, pipeline e batching

- Le pipeline display e cell-display sono memorizzate per device e formato;
  l’offset delle celle è passato via uniform, non più incorporato in shader e
  pipeline ricreati per ogni cella.
- I clear trasparenti sono lazy: quando alimentano un draw, il suo pass
  inizializza direttamente l’output invece di aprire prima un pass separato
  solo per il clear. Il clear viene materializzato se il texture deve essere
  consumato da un percorso che non può fondere le due operazioni.
- È stata rimossa l’attesa periodica della coda ogni 32 upload. Rimane l’attesa
  di completamento del submit del frame e il percorso di drenaggio in caso di
  errore.
- Il batching dei layer semplici include ora le maschere, con confronto della
  loro alpha nel batch, e può raggruppare fino a 64 layer consecutivi.

### Memoria delle pagine

- Il compositor non riserva più subito spazio nell’atlas per tutti i tile
  mancanti dell’intero documento; l’atlas cresce quando il render ne ha bisogno
  e continua a rispettare il budget massimo configurato e l’eviction esistente.
- All’inizio del render, il target di crescita è circa **1,5× i tile unici
  necessari alla vista**, arrotondato a una slice e limitato dal budget globale
  dell’adapter. Le slice sono dimensionate sul target, invece che raddoppiare
  automaticamente fino alla capacità massima.

### Errori GPU recuperabili

Il modello viene da PhotoCraft, ma il meccanismo no: in WebGPU un errore arriva
in modo asincrono, quindi non si riprova dentro il frame che è appena fallito.
Si classifica l'errore, si chiude il frame e si riprova al successivo.

- Quattro esiti distinti: `lost`, `out-of-memory`, `validation`, `budget`. Solo
  il primo chiude il percorso GPU; gli altri riguardano il singolo frame.
- Il submit impila `out-of-memory` sopra `validation`: una texture che il device
  non può allocare è un oggetto valido fino a quando la coda non la incontra, e
  l'errore si legge solo dai due scope in ordine inverso.
- `RenderGraph.put()` restituisce `null` invece di lanciare: i nodi che non
  stanno non vengono conservati, le texture si disegnano una volta e si
  rilasciano, il frame resta esatto. Un gruppo troppo grande per una texture si
  disegna nella cella senza nodo.
- Dopo un errore non perso si scarta il frame conservato, si dimezza il budget
  dei nodi (`RenderGraph.pressure`, mai sotto 0,25) e si sfratta; il frame lo
  mostra la CPU. Il runtime risponde `deferred` e il client riprova dopo 250 ms,
  una volta sola per volta, senza lasciare il percorso GPU.
- `revive()` chiede un nuovo device se l'adattatore è ancora disponibile; il
  runtime riprova al massimo ogni 1,5 s e il client, passato lo stesso ritardo,
  rimanda la scena da zero. Il device perso resta l'unico esito definitivo, e
  solo finché non arriva un device nuovo.
- Non si porta la lettura della VRAM della scheda: il browser non la espone, e i
  budget restano stimati da RAM e limiti dell'adattatore.

## Ancora da fare

- **Ridurre l’atlas dopo un calo del working set.** La nuova politica dimensiona
  le crescite rispetto alla vista, ma conserva l’allocazione raggiunta finché
  l’engine resta in vita; non ridimensiona verso il basso dopo zoom/pan.
- **Misurare e ottimizzare il rilascio/commit.** La ricomposizione esatta al
  termine di un gesto e il costo del primo drag su un documento grande non sono
  coperti dal nuovo gate e possono ancora superare il budget di un frame.
- **Verificare il gesto su hardware di riferimento e con la traccia originale.**
  La regressione di cinque secondi è sintetica, non riproduce l’input del
  pennino dell’utente né la sua macchina. I risultati headless non certificano
  60 fps su ogni GPU.

## Verifiche eseguite

- Type-check TypeScript: superato.
- `npm run test:gpu`: suite completa superata in Chromium con Vite avviato.
- La suite include regressioni di effetti, pixel, pagine/eviction, grafo,
  engine, grandi overlay, batching e i nuovi test di pavimento e segmenti.
- Il test del pavimento con 4097 layer fuori vista ha misurato p50 **5,1 ms** e
  p95 **7,8 ms**, con **0 draw e 0 pass**. `graph.scene()` ha p95 **1,6 ms**.
- Il gate di cinque secondi simula 50 segmenti su 4096×4096 con
  `wasmStore`, `gpuEngine` e `wasmGpuEngine`. Ha mantenuto **2 pass per
  segmento** per brush ed eraser; p95 **12,9 ms** e **13,8 ms**
  rispettivamente. L’output è confrontato col compositor CPU. È una prova
  sintetica del trasporto e del runtime, non un gesto hardware.
- La regressione isolata del grafo a 4097 layer ha misurato p50 **0,7 ms** e
  p95 **1,2 ms**; una modifica a una tile ha prodotto danno di **256×256 px**.
- La regression delle pagine ha superato 12 round di edit con eviction su un
  atlas di **48 pagine**, confermando che l’allocazione si adatta al working set
  invece di partire dalla capacità massima.
- `gpu-recovery-regression` copre i quattro casi del nuovo modello contro il
  compositor CPU: un nodo oltre il budget disegnato senza cache (scarto 0), un
  frame di validazione e uno di memoria esaurita recuperati al frame successivo
  (scarto 0), e un device perso che torna e ridisegna la scena (scarto 0).
  `gpu-engine-regression` verifica anche il ritorno del worker dopo il ritardo.

## Nota sul tipo-check e sulle dipendenze

Il checkout non aveva `tsc` disponibile; `npm ci` ha ripristinato le dipendenze
dal lockfile e poi type-check e suite GPU sono passati. `package-lock.json` non
è stato modificato.

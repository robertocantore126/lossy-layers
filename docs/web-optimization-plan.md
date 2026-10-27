# Lossy Layers — piano di ottimizzazione web (sul modello di PhotoCraft)

Documento di istruzioni per l'agente che implementa (ChatGPT/Codex). Scritto il 2026-10-13 sul codice di `main` = `db0b7a6`.

Lossy Layers **resta un'app web**: TypeScript + Vite, build in un unico HTML (`vite-plugin-singlefile`) pubblicato anche come Artifact. Niente Electron, Tauri o server. Lo scopo è portare qui, adattate al browser, le soluzioni che in PhotoCraft (Rust) permettono di lavorare su documenti più grandi della RAM.

---

## 0. Regole di lavoro (leggere prima di tutto)

1. **Solo codice.** Non scrivere test, benchmark o criteri di accettazione e non fare misure: la verifica la facciamo noi dopo. Il codice deve però compilare: `npm run build` (che lancia `tsc`) deve passare.
2. **Ogni comportamento nuovo va dietro un flag**, così possiamo fare A/B. Si usa il modulo `src/core/flags.ts` del task F0.1. Il default è OFF finché non lo abbiamo verificato, salvo dove il task dice altrimenti.
3. **Non rompere gli harness esistenti**, che usiamo noi in seguito:
   - `scripts/*-regression.html`;
   - `scripts/run-composite-diff.mjs`, che confronta pixel per pixel due dev server;
   - `scripts/sticker-bench.html`;
   - `scripts/project-file-regression.html`.

   Se cambi un'API che usano, aggiornali in modo meccanico.
4. **Un task = un commit**, nell'ordine del documento. Lavora su un branch `perf/web-engine`, non fare push e non fare merge.
5. **A fine task scrivi un report breve**: file toccati, flag introdotti, cosa resta da fare (con marker `// PERF-TODO:` nel codice per i punti lasciati aperti).
6. Rispetta gli **invarianti** della §6: sono quelli che si rompono in silenzio.

---

## 1. Come funziona oggi (cosa c'è già)

Lossy Layers ha già, a livello di *canvas intero*, buona parte delle idee di PhotoCraft. Il limite è la granularità: l'unità è il layer (un `HTMLCanvasElement` intero), non la tile.

| Meccanismo | Dove | Stato |
|---|---|---|
| Copy-on-write per layer | `Store.detach` (`src/core/store.ts:218`), `copyCanvas` (`src/core/canvas.ts`) | Una scrittura copia **tutto** il canvas del layer |
| History a riferimenti | `src/core/history.ts` | Gli snapshot condividono i canvas. `LIMIT = 30` stati (`history.ts:19`), **nessun budget in byte** |
| Identità del contenuto + damage | `contentRef` / `markDirty` / `changeBetween` (`canvas.ts`); `Compositor.dirtyRegion` (`compositor.ts:504`) | Ridisegna solo l'area cambiata. I cambi strutturali (gruppi, adjustment, add/remove) ridisegnano tutto |
| Prefix cache | `TileCache` `below` / `group` (`compositor.ts:83`, `:299`) | Tile da 64 px, valide/invalide. Le tile sono flag su un canvas **grande quanto il documento** |
| Culling e crop al contenuto | `Store.settle` / `uncrop` / `reframe` | Solo layer paint non scalati e senza maschera |
| Cache effetti | `Compositor.styled` (`compositor.ts:997`) | Per layer, per identità. Draft a risoluzione ridotta e costo adattivo. **Nessun budget in byte** |
| Live JPEG a blocchi | `patchRegion` / `patchInto` / `testLocality` (`src/pipeline/crunch.ts`) | Durante il drag ricodifica solo i blocchi 16×16 toccati, più un blocco per passata. La località è verificata a runtime |
| Formato `.lossy` tiled | `src/io/lossyFile.ts`, `container.ts`, `codec.worker.ts`, `codecPool.ts` | Tile 256², tile vuote saltate, tile solide 4 B, dedup, worker. **L'apertura decodifica tutto subito** (`readProject`, `lossyFile.ts:272`) |
| Proxy per l'anteprima filtri | `src/ui/filterDialog.ts:101` | Solo sopra i 4 MP, solo nel dialog |
| Tracer | `src/core/trace.ts`, `?trace` | Usalo per gli span dei nuovi percorsi |

Il frame loop è in `App.renderNow` (`src/ui/app.ts:653`):

1. `compositor.composite(doc, overlay, exact)` produce `compositor.output`, un canvas grande quanto il documento.
2. `viewport.showClean(output)` copia **l'intero documento** in `viewport.clean` (`viewport.ts:419`), un altro canvas grande quanto il documento, scalato via CSS.
3. `encode(fast)` → `crunch(...)` → `codec.run`, cioè `toDataURL` + `createImageBitmap` (`builtinCodecs.ts:15`), tutto sul main thread. L'immagine finisce in `viewport.compressed`, anch'esso grande quanto il documento.

## 2. Dove si spende oggi

È una stima letta dal codice, **non misurata**. Esempio: documento 6000×4000 (24 MP, 96 MB per canvas RGBA).

- **Canvas grandi quanto il documento, fissi:**
  - `output`, `below.canvas`, `group.canvas`;
  - `viewport.clean`, `viewport.compressed`;
  - `lastResult` (l'output del crunch), uno o due canvas per passata (`throughFormat` ne alloca uno nuovo a ogni passata);
  - `compositeCanvas` (una copia, quando la chiede il segmenter);
  - fino a 4 `buffers` per livello di annidamento di gruppi e clipping.

  In totale 8–12 canvas, cioè **0,8–1,2 GB prima di contare i layer**.
- **Uno stroke su un layer immagine:**
  - `detachTarget` (`paint.ts:350`) copia tutto il layer: 96 MB;
  - `StrokeBuffer` (`brush.ts:599`) è un canvas grande quanto il layer: altri 96 MB;
  - con 30 stati di history sono fino a **2,9 GB** di soli layer trattenuti dall'undo.
- **Layer con maschera:** `resolve` (`compositor.ts:1043`) compone **tutto il layer** nei tre scratch a ogni frame, anche quando la regione sporca è un dab.
- **Adjustment layer:** `getImageData`/`putImageData` (readback dalla GPU) sulla regione, per ogni adjustment, a ogni frame (`compositor.ts:906`).
- **Encode completo all'assestamento:** `toDataURL` sincrono di tutto il documento, per ogni passata, sul main thread.
- **Display:** a qualunque zoom si mostra il documento a piena risoluzione, scalato dal CSS. Il costo di un frame è proporzionale ai pixel del documento, non a quelli dello schermo.

## 3. Limiti della piattaforma (misurati sul PC di Rob, Chromium)

- Un canvas 2D arriva al massimo a **16384×16384**, e WebGPU a `maxTextureDimension2D` 16384. Un layer o un composito in un solo canvas non può superarlo: con le tile il documento non ha più questo limite, che resta solo per l'export via canvas.
- L'heap JS è di circa 4,4 GB e un `ArrayBuffer` singolo da 3 GB fallisce. La `memory64` di WASM funziona (provato fino a 6 GiB).
- **`crossOriginIsolated` è false**, sia nell'Artifact sia nel `vite dev` di default. Quindi **niente SharedArrayBuffer**: i worker si passano gli `ArrayBuffer` per *transfer* (zero-copy).
- OPFS in Chrome vero: quota fissa di 10 GiB e `createSyncAccessHandle` solo dentro un worker. **Nell'Artifact (iframe sandbox) OPFS e i file picker vanno considerati assenti**: tutto deve funzionare anche senza disco, come la "web build" di PhotoCraft, dove tutti i pixel restano in memoria.
- In questo host `canvas.toBlob` e `OffscreenCanvas.convertToBlob` sono strozzati a circa 1 s per chiamata. `toDataURL` impiega 2 ms. Vedi §6.
- 12 core logici, 16 GB di RAM, RTX 3060 (`shader-f16` disponibile).

---

## 4. Mappa PhotoCraft → Lossy Layers web

| # | PhotoCraft | Equivalente web | Fase |
|---|---|---|---|
| 1 | Superfici tiled sparse COW (tile 256², `Arc`) | `TiledSurface`: `Map` di tile immutabili 256² con id. Clone O(tile), scrittura = nuove tile solo dove si tocca | F4 |
| 2 | Scratch / spill su disco (LZ4 + CRC, clock eviction) | Tier caldo (`ImageBitmap`/GPU) → tiepido (byte compressi in RAM) → freddo (OPFS da worker, se disponibile) | F4 |
| 3 | History a costo di puntatori + budget in byte | Subito: budget in byte sui canvas trattenuti solo dall'undo (F1). Poi: snapshot che condividono tile (F4) | F1, F4 |
| 4 | Caricamento pigro dal pack | `.lossy` è già tiled con offset: tile "packed" che puntano a `File` + offset e si decodificano al primo accesso | F4 |
| 5 | Rendering a bande | Export e flatten a bande, poi encoder WASM in streaming (anche oltre 16384) | F3 |
| 6 | GPU a pagine e page cell | Compositor WebGPU: atlas di tile residenti con budget LRU, composizione per cella del viewport, output diretto sul canvas WebGPU | F5 |
| 7 | Damage tracking per puntatore | C'è già per canvas. Con le tile diventa un confronto di id per tile, strutture comprese | F4 |
| 8a | Prefix cache | C'è già (`below`). Da rendere sparsa e a risoluzione di vista | F2 |
| 8b | Effect cache con budget | C'è già, senza budget: aggiungere byte budget + LRU | F1 |
| 8c | Mip pyramid / proxy | **Manca**: display composto alla risoluzione dello schermo con mip per layer | F2 |
| 9 | Filtri tile/halo-aware in parallelo | `filters/run.ts` ha già la halo: esecuzione a tile nei worker con transfer | F3 |
| 10 | Preferenze Performance + Purge | Pannello Preferences › Performance + Edit › Purge | F0, F6 |
| — | Anteprima aggiustamenti via uniform/LUT | Adjustment layer in shader (WebGL2 subito, WebGPU poi): niente readback | F1, F5 |
| — | **Specifico di Lossy** | Encode JPEG solo della parte visibile, per celle con margine, con cache per cella. La località a blocchi è già dimostrata da `testLocality` | F2 |

---

## 5. Roadmap per fasi

Le fasi sono in ordine di rapporto resa/rischio. Dalla F0 alla F3 si lavora sul modello attuale, a canvas per layer. La F4 cambia il modello dei pixel. La F5 cambia il backend di composizione. Ogni fase si può fermare lì e resta utile da sola.

### F0 — Infrastruttura

**F0.1 Flag.** Crea `src/core/flags.ts` con:
- `flag(name: string): boolean`
- `flagNumber(name: string, def: number): number`

Le fonti, in ordine di priorità:
1. il parametro URL `?perf=a,b,-c`, dove `-c` forza OFF;
2. `localStorage['lossy-layers.flags']` (JSON), letto dentro try/catch, come in `viewport.ts:80`;
3. il default nel registro.

Il registro dei flag è un oggetto con nome, default e una descrizione di una riga, così il pannello della F6 li può elencare.

**F0.2 Contabilità della memoria.** Crea `src/core/memory.ts`:
- `trackCanvas(c, category)` registra il canvas in un `WeakRef`/`FinalizationRegistry`;
- `bytesByCategory()` restituisce `{ layers, historyOnly, compositor, fx, crunch, viewport, tiles* }`.

Il calcolo delle categorie:
- **layers**: si cammina `store.doc`;
- **historyOnly**: i canvas presenti negli snapshot di undo/redo e non nel documento corrente (usa un `Set`);
- **le altre**: le registrano i proprietari (Compositor, crunch, viewport).

Con `?trace` le categorie vanno come `tracer.counter('memory', …)` a ogni frame.

**F0.3 Budget globale.** Crea `src/core/budget.ts`:
- `memoryBudgetMb` vale di default `min(4096, (navigator.deviceMemory ?? 8) * 1024 / 4)` ed è sovrascrivibile con `flagNumber('memMb')`;
- da questo derivano `historyBudget`, `fxBudget` e `tileBudget` (le frazioni sono nella F6).

Per ora sono solo numeri letti dagli altri task.

### F1 — Vittorie rapide nel modello attuale

**F1.1 History con budget in byte** (flag `histBudget`, default ON a fine fase).
- In `History.push`, dopo l'inserimento, chiama `trim()`, che calcola i byte dei canvas (pixel e maschere di layer, più la maschera di selezione) referenziati da `undoStack`/`redoStack` ma **non** da `store.doc`. Usa un `Set<HTMLCanvasElement>` e somma `w*h*4`.
- Finché si supera `historyBudget`, `undoStack.shift()`, ma tieni sempre almeno 1 stato.
- Il conteggio deve essere incrementale: tieni una `Map<canvas, refcount>` aggiornata in `push`/`undo`/`redo`/`shift`, senza rifare il giro a ogni push.
- Esponi `History.bytes` per la F0.2.

**F1.2 `StrokeBuffer` sparso** (flag `sparseStroke`). Oggi `new StrokeBuffer(w, h)` alloca un canvas grande quanto il layer (`brush.ts:609`). Diventa un buffer che cresce a blocchi di 256 attorno ai dab:
- un'origine `ox, oy` e un canvas che si rialloca raddoppiando, ricopiando il contenuto, quando un dab esce;
- `StrokeOverlay` (in `core/types.ts`) riceve `originX`/`originY`, e il compositor (`resolve`, `dirtyRegion`) disegna il buffer a quell'offset;
- `bounds()`/`takeDirty()` restano in coordinate del layer;
- il commit in `paint.ts` disegna il buffer all'offset;
- controlla tutti gli implementatori di `overlay()` in `src/tools/*` e `src/plugins/brushTool.ts`.

**F1.3 `resolve` limitato alla regione** (flag `resolveRegion`). Oggi un layer con maschera o con stroke vivo viene composto **intero** negli scratch a ogni frame (`compositor.ts:1043`).
- Calcola la regione (`this.region`) in coordinate del layer: inversa di `x`, `y`, `scale`, più 2 px di margine per il ricampionamento.
- Componi solo quel rettangolo negli scratch, dimensionati alla regione e non al layer, e restituisci `{ canvas, sx, sy }`. `drawItem` lo disegna con `drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh)`.
- Lo stesso vale per `drawStyled`: gli effetti hanno bisogno del layer intero, quindi qui lascia il percorso attuale.

**F1.4 Buffer di gruppo e clipping grandi quanto la regione** (flag `regionBuffers`). `Compositor.buffer` (`compositor.ts:755`) ridimensiona a `doc.width × doc.height`.
- Dimensionali a `this.region`, arrotondata a multipli di 256 per non riallocare a ogni frame, e applica `setTransform(1,0,0,1,-region.x,-region.y)` al contesto.
- Tutte le `drawImage(buf, 0, 0)` diventano `drawImage(buf, region.x, region.y)`.
- I gruppi con stile (`drawStyled` con `buf` come canvas) restano a dimensione documento: lì il flag non si applica.

**F1.5 `showClean` / `showCompressed` incrementali** (flag `viewCopyRegion`).
- Aggiungi al Compositor un secondo accumulatore di damage, `takeChangedForView()`, indipendente da `takeChanged()` che consuma l'encoder.
- `viewport.showClean(source, changed)` copia solo `changed` con `drawImage(src, x, y, w, h, x, y, w, h)` quando le dimensioni non cambiano.
- `showCompressed` riceve il rettangolo patchato da `patchRegion` (oggi `partial: true` non dice dove: aggiungi `area` a `CrunchResult`).

**F1.6 Ping-pong nel crunch** (flag `crunchPingPong`).
- `throughFormat` (`builtinCodecs.ts:15`) alloca un canvas nuovo per ogni passata: passa un canvas di destinazione riutilizzabile. Il crunch ne tiene due e li alterna.
- Attenzione al contratto di `Codec.run`: deve leggere la sorgente prima del primo `await`. Con il ping-pong la destinazione non deve mai essere la sorgente della stessa passata.
- Lo stage di `buildStage` va riusato allo stesso modo.
- `lastResult` deve essere una copia stabile, oppure il terzo canvas del giro.

**F1.7 Budget della cache effetti** (flag `fxBudget`).
- In `Compositor.fx`, stima i byte di ogni `StyledLayer` (somma delle mappe e dei canvas in `below` e `above`).
- Usa un LRU con `lastUsed` aggiornato in `styled()`. Oltre `fxBudget`, elimina i meno usati, ma mai quelli usati nel frame corrente.
- Aggiungi `purgeFx()`.

**F1.8 Adjustment layer senza readback** (flag `glAdjust`). `drawAdjustment` (`compositor.ts:906`) legge il backdrop dalla GPU con `getImageData`.
- Crea `src/core/glAdjust.ts`, un contesto WebGL2 condiviso su un `OffscreenCanvas` (o un canvas staccato):
  1. carica la regione del backdrop con `texImage2D(…, canvas)` dal canvas 2D (copia GPU→GPU in Chrome);
  2. esegui uno shader per filtro, mescolando RGB per opacità × maschera e conservando l'alpha del backdrop, come fa il codice CPU;
  3. riscrivi il risultato con `drawImage(glCanvas, …)` usando `globalCompositeOperation='copy'` dentro il clip della regione.
- Implementa gli shader per gli adjustment per-pixel di `src/core/adjustments.ts` (livelli, curve/LUT come texture 256×1, hue/sat, bilanciamento, soglia, inverti, posterizza…).
- I filtri senza shader ricadono nel percorso CPU attuale.
- Attenzione all'alpha premoltiplicata:
  - carica con `UNPACK_PREMULTIPLY_ALPHA_WEBGL=false` e fai la matematica sui valori non premoltiplicati, come fa `getImageData`;
  - il canvas WebGL va creato con `premultipliedAlpha: false`.
- Le blend non `source-over` degli adjustment vanno fatte nello shader: la formula è quella del ramo `l.blend !== 'source-over'` attuale. Se una blend non è implementata, si torna al percorso CPU.

**F1.9 Lavoro in idle.** `Store.settle` → `measureBounds` (readback) e le miniature del pannello layer vanno spostate in `requestIdleCallback`, oppure in `scheduler.postTask({priority:'background'})` dove esiste, quando non bloccano un'operazione successiva (flag `idleSettle`). `settle` deve restare sincrono quando chi lo chiama legge subito `frame` o le dimensioni: in quei casi è già preceduto da `uncrop`.

### F2 — Display alla risoluzione dello schermo, e JPEG solo del visibile

Qui i costi smettono di dipendere dai pixel del documento e iniziano a dipendere da quelli dello schermo. È la trasposizione di "page cell + mip + proxy".

**F2.1 Vista composta a scala di schermo** (flag `viewComposite`).
- `viewport.clean` diventa un canvas grande quanto l'elemento × `devicePixelRatio`.
- Il Compositor riceve un metodo nuovo, `compositeView(doc, overlay, view: { rect: Rect /* doc px */, scale: number }, target)`. Disegna solo `view.rect` con `setTransform(scale, 0, 0, scale, -rect.x*scale, -rect.y*scale)`.
- `composite()` a piena risoluzione resta per encoder, export e strumenti che leggono pixel.
- Il damage in coordinate documento si trasforma in coordinate vista.
- Il pan sposta il contenuto già disegnato (`drawImage(self, dx, dy)`) e ridisegna solo le strisce scoperte.

**F2.2 Mip per layer** (flag `layerMips`).
- Crea `src/core/mips.ts`: per un canvas sorgente, `mipFor(canvas, scale)` restituisce il livello `2^-k` più vicino sopra la scala richiesta.
- È costruito con `createImageBitmap(src, { resizeWidth, resizeHeight, resizeQuality: 'high' })`.
- La cache è una `WeakMap<HTMLCanvasElement, …>` indicizzata da `contentRef(c).id`: un id cambiato invalida. Se il damage è piccolo si può aggiornare solo il rettangolo, ma è opzionale.
- La costruzione è asincrona: finché manca il livello si usa il canvas pieno (corretto, solo più lento).
- Con budget e purge (`purgeMips()`).
- In `compositeView`, `drawItem` usa il mip quando `scale ≤ 0,5`.
- Effetti e maschere: a scala ridotta si usano i draft già esistenti (`renderStyle` accetta già `scale` e `limit`). È un'anteprima, come i proxy di PhotoCraft.

**F2.3 Prefix cache a scala di vista.**
- `below` e `group` diventano `TileCache` legate alla vista: dimensione = viewport, chiave = `plan.belowKey` + `view.scale` + `view.rect`.
- Il pan riusa le tile valide traslandole.
- A 100% di zoom il comportamento coincide con quello attuale.

**F2.4 Crunch per celle con cache** (flag `crunchCells`). Vale solo quando `blockLocal(codec)` è vero e lo stage coincide con il documento pixel per pixel (niente `maxDimension`, niente squish). Sono le stesse condizioni di `patchRegion`. Negli altri casi resta il percorso attuale.
- Il documento si divide in celle di `CELL = 512` px, allineate ai blocchi (512 = 32 × 16).
- Il risultato di una cella si calcola come in `patchInto`:
  - si ritaglia la cella con un margine di `B * (passes + 1)` allineato a `B`;
  - si eseguono `passes` passate;
  - si tiene la parte interna.

  `testLocality` dimostra già che questo coincide pixel per pixel con l'encode completo.
- `src/pipeline/cellCache.ts`: chiave = `settingsKey`, mappa `cellIndex → ImageBitmap`, LRU con budget.
- Il damage del composito (`takeChanged`) invalida le celle che toccano `changed` dilatato di `B * passes`.
- Priorità:
  1. le celle visibili (`view.rect`) prima, a ogni frame;
  2. poi quelle fuori vista in idle, a gruppi, controllando la cancellazione tra una cella e l'altra.
- `viewport.compressed` si compone dalle celle valide (in F2.1 è anch'esso a scala di schermo, e le celle si scalano nel `drawImage`).
- Dove una cella non è ancora pronta si mostra la cella vecchia, se c'è, oppure il clean.
- **La dimensione del file** (`result.bytes`) non è la somma delle celle: serve un encode completo all'assestamento. Spostalo nella F3.2 (worker). Finché la F3 non c'è, fallo in idle dopo 500 ms di inattività, con il flag `fullEncodeIdle`.

### F3 — Fuori dal main thread

**F3.1 Pool di worker generico.**
- Generalizza `src/io/codecPool.ts` in `src/core/workerPool.ts`:
  - N = `min(hardwareConcurrency - 2, 8)`;
  - worker inline (`?worker&inline`, il pattern di `vite.config.ts`);
  - job con `transfer: ArrayBuffer[]`;
  - cancellazione per token.
- **Niente SharedArrayBuffer** (§3).
- Dopo un viaggio di andata e ritorno, usa il buffer che hai ricevuto e non una vista vecchia (§6).

**F3.2 Encoder WASM** (flag `wasmCodec`, opzione per codec "Encoder: Browser / WASM", default Browser).
- `OffscreenCanvas.convertToBlob` è strozzato (§3) e nei worker non esiste `toDataURL`. Per codificare fuori dal main thread serve quindi un encoder WASM:
  - JPEG: libjpeg-turbo compilato, oppure `@jsquash/jpeg` (mozjpeg). Conta che mozjpeg ha tabelle e trellis diversi, quindi un "look" diverso: va esposto con le opzioni baseline/no-trellis e chroma 4:2:0 per avvicinarsi a libjpeg/Pillow;
  - WebP: `@jsquash/webp`;
  - decode con le stesse librerie.
- Il WASM va inlined nel bundle singlefile: `assetsInlineLimit` è già enorme.
- Il codec gira sui `Uint8ClampedArray` della cella (F2.4) dentro il pool, in parallelo.
- I codec del registro che non hanno una versione WASM restano sul main thread.
- Il "repost chain" alterna formati: va bene, ogni passata sceglie il proprio codec.
- `canWasm(codecId)` nel registro: `Codec` riceve un campo opzionale `runPixels?(px, w, h, values, pass): Promise<{ px, bytes }>`.

**F3.3 Encode completo in worker.** Serve per la dimensione del file e per l'export.
- Si compone a bande (F3.4) e si passano le bande all'encoder WASM in streaming. libjpeg accetta scanline: `jpeg_write_scanlines` banda per banda.
- Così export e misura dei byte non richiedono mai un RGBA intero in memoria, e **funzionano anche oltre 16384 px**.

**F3.4 Composizione a bande** (`compositeBand(doc, rect, target)` nel Compositor).
- Riusa `draw` con `region = rect` su un canvas grande quanto la banda (`setTransform` con offset).
- Banda di circa 8 MP, come `BAND_PIXELS` di PhotoCraft.
- Usala per export, flatten e merge visibili, istogramma, e per la miniatura del `.lossy` (`writeProject({ thumbnail })`).

**F3.5 Filtri a tile nei worker** (flag `filterWorkers`).
- `src/filters/run.ts` conosce già la halo: dividi la regione in tile da 512 + halo, spedisci gli `ImageData.data.buffer` (transfer) al pool e ricomponi.
- Solo i filtri che dichiarano `pure: true`, cioè che dipendono dai soli pixel e parametri. Va aggiunto al tipo del filtro.
- Gli altri restano sul main thread.
- Attenzione all'alpha: `getImageData` restituisce valori non premoltiplicati, ed è quello che i filtri si aspettano già oggi.

### F4 — Superfici tiled COW (il cuore di PhotoCraft)

È la fase più grossa. Va fatta **dietro il flag `tiles`**, con il modello attuale sempre disponibile.

**F4.1 Il tipo.** Crea `src/core/tiles/surface.ts`:

```ts
export const TILE = 256;
/** Immutabile. Una scrittura crea una Tile nuova; il vecchio id resta valido per chi lo condivide. */
export interface Tile {
  readonly id: number;            // unico per contenuto, come ContentRef.id
  readonly solid?: number;        // RGBA premoltiplicato impacchettato, se uniforme
  hot?: ImageBitmap;              // residente sulla GPU, disegnabile
  warm?: Uint8Array;              // byte compressi (stesso codec del .lossy)
  cold?: { file: 'scratch' | 'pack'; offset: number; length: number };
}
export class TiledSurface {
  readonly width: number; readonly height: number;
  readonly fill: number;          // 0 = trasparente (pixel), 0xffffffff = maschera "reveal all"
  tiles: Map<number, Tile>;       // chiave = row * cols + col; assente = fill
  clone(): TiledSurface;          // O(tile): copia la Map, non i pixel
  bounds(): Rect | null;          // dall'unione delle tile presenti, cachato
  /** Disegna il rettangolo `r` (coord. superficie) su ctx; attende le tile non calde. */
  draw(ctx: CanvasRenderingContext2D, r: Rect, dx: number, dy: number, scale: number): void;
  /** Canvas per gli strumenti non ancora portati (percorso lento ma corretto). */
  materialize(r?: Rect): HTMLCanvasElement;
  /** Riporta in tile le aree `dirty` di un canvas lavorato: nuove Tile solo lì. */
  commit(src: HTMLCanvasElement, srcOrigin: Point, dirty: Rect): Promise<void>;
}
```

- Il formato caldo è `ImageBitmap`: immutabile come un `Arc`, disegnabile senza copie e trasferibile ai worker. `close()` libera la GPU.
- `commit` usa `createImageBitmap(src, sx, sy, 256, 256)` per ogni tile toccata. Una tile tutta trasparente viene tolta dalla mappa; una tile uniforme diventa `solid`, misurata nel worker durante la compressione tiepida.
- **Niente `getImageData` nel percorso caldo**: la conversione da premoltiplicato a non premoltiplicato altera i pixel a bassa alpha.
- Il passaggio da caldo a tiepido usa lo stesso percorso del codec di `.lossy` (`codec.worker.ts`), che `project-file-regression` ha dimostrato fare il round-trip esatto.

**F4.2 Ponte con il modello attuale.**
- `Layer` riceve `surface?: TiledSurface` (e `maskSurface?`).
- Con il flag `tiles`, `layer.canvas` diventa un getter che materializza su richiesta e in cache (`materialize()`). Ogni scrittura attraverso `Store.detach` + `touchPixels` chiama `commit` sull'area dichiarata.
- `detach` diventa `layer.surface = layer.surface.clone()`: O(tile), **niente copia di pixel**.
- `Store.settle`/`uncrop`/`frame` diventano inutili per i layer tiled (le tile sono già sparse). Lasciali per il percorso senza tile.

**F4.3 Portare per primi i percorsi caldi:**
1. **Compositor**: `drawItem` disegna `surface.draw(ctx, region∩bounds, …)`. In `dirtyRegion` il confronto tra frame si fa sulla **mappa delle tile per id** (il `damage::between` di PhotoCraft): l'unione dei rettangoli delle tile con id diverso dà il damage, anche per i cambi strutturali di un layer (`frame`, crop, trasformazioni che riscrivono tile).
2. **Pennello e gomma**: lo `StrokeBuffer` sparso della F1.2 committa con `surface.commit(buffer, origin, bounds)`.
3. **Move e transform**: posizione e scala restano proprietà del layer. Solo "Apply" riscrive le tile.
4. **History**: gli snapshot contengono `surface` (il riferimento), quindi `clone` è gratis. Il budget della F1.1 conta le **tile** referenziate solo dalla history, con un refcount per id di tile.
5. Tutti gli altri strumenti e filtri passano per `materialize`/`commit`. Annota ognuno con `// PERF-TODO: tile-native`.

**F4.4 Tier di memoria e spill** (`src/core/tiles/residency.ts`).
- Un registro di `WeakRef<Tile>` con un bit di "second chance" (clock).
- Un budget per tier:
  - caldo = `tileBudget` (byte GPU stimati = 256²×4 per tile);
  - tiepido = `warmBudget`.
- Un evictor in idle porta il caldo al 90% del budget. Chi alloca oltre il 125% chiama `evictNow()` in modo sincrono.
- Le eviction:
  - **caldo → tiepido**: compressione nel worker (deflate-raw come il `.lossy`, oppure LZ4 WASM se vuoi la velocità di PhotoCraft), poi `hot.close()`;
  - **tiepido → freddo**: solo se OPFS è disponibile (`navigator.storage.getDirectory` in un worker, con `createSyncAccessHandle`). Usa un file di scratch append-only, con extent allineati a 4 KiB, una free-list con coalescing e un CRC32 per extent (c'è già `crc32` in `container.ts`);
  - **una tile pulita** (ancora uguale a quella nel `.lossy` aperto) passa direttamente a `cold: { file: 'pack' }`, senza essere riscritta.
- Le letture sono asincrone: `surface.draw` sulle tile non calde prima le carica, e intanto il compositor disegna il livello mip o la tile vecchia, poi segna la regione da ridisegnare.
- **Mai espellere** una tile usata nel frame in corso, o pinnata da un'operazione: mantieni un `pin` / `unpin` contato.
- OPFS non ha `DELETE_ON_CLOSE`:
  - un file per sessione (`scratch-<uuid>`) e un lock `navigator.locks.request('lossy-scratch-<uuid>')` tenuto per tutta la sessione;
  - all'avvio cancella gli `scratch-*` il cui lock non è tenuto, cioè le sessioni morte.
- **I fallimenti non lanciano mai eccezioni**: un errore di quota o di I/O lascia la tile tiepida e disattiva il tier freddo, con un avviso una sola volta.
- Le scritture OPFS oltre la quota possono riportare successo senza salvare niente: dopo ogni batch confronta `getSize()` con l'atteso.
- Nell'Artifact, senza OPFS, si hanno solo i tier caldo e tiepido, e il budget tiepido diventa il vero limite del documento.

**F4.5 Apertura pigra del `.lossy`** (flag `lazyOpen`).
- `readProject` (`lossyFile.ts:272`) oggi decodifica tutte le bande. Con le tile, ogni voce `[col, row, offset]` del manifest diventa `Tile { id, cold: { file: 'pack', offset, length } }`, letta con `file.slice()` al primo accesso e decodificata nel pool.
- Prima si mostra la miniatura (il chunk esiste già), poi si caricano le tile visibili.
- **Trappola**: dopo un salvataggio incrementale (append) sullo stesso file, l'oggetto `File` letto prima lancia `NotReadableError`. Dopo ogni salvataggio riprendi `handle.getFile()` e ricollega la sorgente delle tile `pack`; gli offset restano validi perché il formato è append-only.
- Se il salvataggio compatta (riscrive), prima porta in tiepido le tile ancora `pack`.
- Senza handle (input file, drag senza handle), il `File` resta valido finché non cambia su disco: si può usare così.

**F4.6 Salvataggio incrementale** (la base c'è: il footer punta al manifest e "later saves can append").
- Si scrivono solo le tile con un id che non esiste ancora nel pack, poi il nuovo manifest e il footer.
- Il dedup avviene per id di tile, e non serve un hash, perché gli id sono identità di contenuto.
- Si compatta quando il garbage supera i dati vivi ed è ≥ 64 MB (`COMPACT_GARBAGE` di PhotoCraft).

### F5 — Compositor WebGPU (il soffitto)

Dietro il flag `gpuCompose`. Il compositor Canvas2D resta come **oracolo** e come fallback: nessun WebGPU, adapter perso, documento con una feature non coperta, export.

- **Residency** (`src/gpu/pages.ts`): le tile calde si caricano in una `texture_2d_array` di 256² (layer fino a `maxTextureArrayLayers`, da chiedere al device), con `copyExternalImageToTexture` da `ImageBitmap`. Una tile si ricarica solo se cambia il suo id. Oltre il budget le pagine si eliminano in LRU.
- **Planner**: l'albero dei layer diventa una lista di pass su buffer astratti:
  - blend (tutti i 17 modi in WGSL, comprese le modalità HSL);
  - maschere, clipping;
  - gruppi pass-through o isolati;
  - adjustment come shader (riusa la matematica della F1.8);
  - fill, e più avanti effetti: blur separabile, EDT con jump flooding per stroke/bevel.
- **Esecuzione per cella**: il viewport e le bande di export sono divisi in celle. Ogni cella usa un accumulatore `rgba16float` (con `shader-f16`) o `rgba32float` da 1024², riutilizzato, e lega solo le pagine che la riguardano.
  - Il display scrive direttamente su un canvas `webgpu` (nessun readback).
  - Per il crunch (F2.4) le celle visibili si rileggono con `copyTextureToBuffer` + `mapAsync`, che restituisce un `Uint8Array` pronto per l'encoder WASM.
- **Accel**: come `accel.rs` di PhotoCraft, `composite()` a piena risoluzione (export, istogramma, flatten) usa la GPU sopra i 512² e ricade su Canvas2D altrimenti, per le chiamate annidate o se il flag è OFF.
- Gestisci `device.lost`: si ricrea il device, si azzerano le pagine e il rendering riparte da capo. I pixel veri stanno nelle tile, non nella GPU.

### F6 — Preferenze, purge e diagnostica

- **Preferences › Performance** (un nuovo dialog, sullo stile dei dialog esistenti in `src/ui/`), salvate in `localStorage`:
  - Memory Usage (MB, il default della F0.3);
  - History States (30);
  - le quote derivate: history 25%, tile calde 50%, effetti 15%, celle crunch 10%;
  - Effect Cache (MB);
  - Use GPU (F5);
  - Scratch Disk (on/off, disabilitato e spiegato quando OPFS manca);
  - i flag della F0.1 come checkbox avanzate.
- **Edit › Purge** (registra i comandi in `src/commands/builtin.ts`): Undo, Clipboard, Histories, Effects (`purgeFx`), Mips, Crunch Cells, All.
- **Statistiche**: nella barra di stato, con `?trace`, i byte per categoria (F0.2), tile calde/tiepide/fredde, byte di scratch e pagine GPU.

---

## 6. Invarianti e trappole note (non negoziabili)

- **Copy-on-write**: `Store.detach` (o, con le tile, `surface.clone()`) va chiamato **prima** di qualunque scrittura di pixel, e `History.push` prima di mutare. Gli snapshot condividono i riferimenti.
- **Encode con `toDataURL`, mai con `toBlob`/`convertToBlob`** sul main thread: in questo host i secondi due sono strozzati a circa 1 s.
- **`toDataURL` mente sui formati**: chiedendo AVIF, JXL o HEIC restituisce un PNG senza errori. Controlla sempre il prefisso MIME (`encodeAs` in `src/pipeline/codecs.ts:111` lo fa già: non toglierlo).
- **`Codec.run` legge la sorgente prima del primo `await`** e non ci scrive mai: la prima passata riceve il composito vivo.
- **Alpha premoltiplicata**: `getImageData` restituisce valori non premoltiplicati, e il round-trip altera i pixel a bassa alpha. Per spostare pixel senza modificarli usa `ImageBitmap`/`drawImage`, oppure il percorso del codec `.lossy`.
- **Identità di SharedArrayBuffer/ArrayBuffer attraverso `postMessage`**: la vista che torna da un worker è un oggetto buffer nuovo. Non indicizzare mai la proprietà sull'identità di `.buffer`.
- **Una cache espellibile tra produttore e consumatore va in livelock sotto pressione**: pinna ciò che il consumatore legge subito dopo, prima di produrre il resto.
- **Una cache invalidata in toto nasconde i bug di staleness**: quando restringi un'invalidazione (damage per tile, celle crunch), ogni chiave dimenticata emerge come pixel vecchi. Le chiavi devono contenere tutto ciò da cui dipende il risultato, come fanno oggi `signature()` e `belowKey`.
- **Contesto 2D perso**: Chrome può far cadere i canvas accelerati sotto pressione di memoria GPU (evento `contextlost`). Oggi i pixel vivono *solo* lì. Con la F4 la verità è nelle tile tiepide e fredde; fino ad allora registra almeno un handler che avvisa l'utente.
- **Artifact**: un solo file HTML, worker inline via blob URL, niente COOP/COEP, quindi niente SharedArrayBuffer; OPFS e file picker vanno considerati assenti. Ogni percorso deve degradare senza errori.
- **Layering**: `core`, `tools`, `filters`, `pipeline` e `io` non importano mai da `ui`.

## 7. Fin dove si arriva

È una previsione sui limiti, non una promessa misurata.

- **Fino alla F1**: stesse dimensioni di documento di oggi, ma history e cache smettono di crescere senza limiti. Uno stroke non costa più due copie del layer; maschere, gruppi e adjustment costano quanto la regione toccata.
- **Con la F2**: pan, zoom e pennello costano in proporzione ai pixel dello schermo. Il live JPEG costa quanto la parte visibile più un margine di `16 × (passes + 1)` px, qualunque sia la dimensione del documento.
- **Con la F3**: il main thread non codifica più. Export e dimensione del file vanno a bande e superano il limite di 16384 dei canvas.
- **Con la F4**:
  - i layer sparsi non costano nulla dove sono vuoti, e undo/duplica/snapshot costano puntatori;
  - in Chrome il documento è limitato da RAM + OPFS (10 GiB), non dalla RAM;
  - nell'Artifact il limite è la RAM, con le tile compresse;
  - l'apertura è immediata (miniatura + tile visibili).
- **Con la F5**: composizione e adjustment sulla GPU senza readback. Il CPU resta come oracolo.

Resta fuori, perché il browser non lo permette:
- memoria condivisa tra worker nell'Artifact;
- scratch su un disco scelto dall'utente (OPFS vive nel profilo; con `showDirectoryPicker` si ottiene solo `createWritable`, inutile come scratch ad accesso casuale);
- controllo della priorità dei thread.

## 8. Formato del report di fine task

```
Task: F1.3 resolve limitato alla regione
Flag: resolveRegion (default OFF)
File: src/core/compositor.ts (+80 −25), src/core/types.ts (+3)
Cosa: …due righe…
Aperto: PERF-TODO in compositor.ts:1120 (drawStyled usa ancora il layer intero)
Build: npm run build OK
```

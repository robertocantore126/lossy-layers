# Performance: scan del motore e piano per i documenti pesanti

25 ottobre 2026. Scansione del codice di `lossy-layers` con lente sulla performance.
Documenti collegati: [audit del rendering engine](audit-rendering-engine-2026-10-16.md)
(16 ottobre), [piano di ottimizzazione web](web-optimization-plan.md) (13 ottobre),
[avanzamento web](web-optimization-progress.md).

> **Stato al 25 ottobre 2026, branch `perf/big-files-2026-10-25`.** Questo
> documento è la diagnosi; quello che è stato fatto dopo è in
> [engine-state-2026-10-25.md](engine-state-2026-10-25.md). In breve: **P01,
> P04, P05, P06, P07, P08 chiusi**; **P02 e P09 chiusi a metà** (P02: rifiuto
> tipizzato invece dell'errore del canvas; P09: handle `identity` condiviso fra
> clone e originale, non ancora 1×1); **P03 rimandato** (richiede `scale` in
> `Source`); **P10 aperto** (nessun chiamante, ma è ancora lì). Le righe citate
> qui sotto possono essere slittate.

## 0. Metodo, e cosa questo documento non è

**Cosa ho fatto:** letto il percorso di un frame (input → refresh → compositing →
presentazione → encode), i budget di memoria, il ciclo di vita dei tile, la
cancellazione dei job, e i punti che allocano o copiano buffer a dimensione
documento. Ho contato i call site invece di fidarmi delle descrizioni.

**Cosa non ho fatto:** nessun benchmark, nessuna trace, nessuna misura. Non ho
eseguito l'app. Quindi qui non ci sono numeri misurati: ci sono **costi
calcolabili** (pixel × 4 byte, quote dei budget) e **difetti leggibili dal
codice**. Dove serve una misura è scritto.

**Convenzione di certezza** (ripresa dall'audit):

| Sigla | Significato |
|---|---|
| **C** | confermato dal codice: la struttura è quella, con file:riga |
| **P** | probabile: il nesso causale è concreto ma manca la riproduzione |
| **V** | da verificare: richiede un esperimento |

Un difetto **C** non è un bug dimostrato: è una condizione che il codice
garantisce. La differenza conta, e va tenuta quando si scrive un commit message.

---

## 1. Due build, due profili di prestazioni

Questa è la cosa più importante del documento, e non è nell'audit.

`flag()` non legge solo i flag: **spegne sette funzioni quando l'origine è
opaca** (`src/core/flags.ts:54-58`):

```ts
const workerFeatures = new Set(['wasmCodec','streamEncode','filterWorkers','styleWorkers','tiles','lazyOpen','scratchDisk']);
export function flag(name: string): boolean {
  if (globalThis.origin === 'null' && workerFeatures.has(name)) return false;
  ...
```

`origin === 'null'` significa **iframe sandbox** — cioè l'Artifact. In quella
build, senza che nessuno lo dica all'utente:

| funzione | dev / server | Artifact |
|---|---|---|
| `tiles` (superfici COW, progetto tiled) | **on (default)** | **off** |
| `lazyOpen` (apertura pigra) | on | **off** |
| `wasmCodec`, `streamEncode` | on | **off** |
| `filterWorkers`, `styleWorkers` | on | **off** |

Conseguenza diretta: **il modello a canvas intero non è legacy, è la modalità
Artifact**. Le cifre del piano web (§2: 8–12 canvas da documento, detach che
copia tutto il layer, encode completo sul main thread) valgono ancora lì, e non
valgono nel dev server. Chi misura solo in `npm run dev` sta misurando l'altra
app.

Questo va scritto nella UI, non solo nel codice: due profili di memoria con lo
stesso nome sono un bug di prodotto prima che di performance.

---

## 2. Il percorso di un frame, oggi

```
pointermove
  └─ tool.onPointerMove            (dab, ROI sul layer o sul tile)
       └─ refresh(fast)  ──►  rAF coalescing (app.ts:797)
            └─ compositeView(doc, overlay, view, target)
                 ├─ GPU engine        se flag gpuEngine && layers ≥ 1024
                 ├─ view worker       se layers ≥ 1024 && styleWorkers
                 └─ CPU sincrono      altrimenti            ◄── il caso normale
            └─ viewport.showClean / showGPU               (target = dimensione vista)
            └─ Compressed: CellCache.update → celle 512²  (solo area visibile)
```

Il punto positivo, che è la ragione per cui i documenti grandi non sono già
inutilizzabili: **il target della composizione è la vista, non il documento**
(`app.ts:886`). Un 100 MP al 25 % costa i pixel dello schermo. Il costo che resta
proporzionale al documento è quello dei **layer**: firma della scena, indici,
trasformazioni, e per i layer mascherati la risoluzione della maschera.

---

## 3. Cosa è cambiato rispetto ai due documenti precedenti

La maggior parte delle cifre del piano web del 13 ottobre **non è più
descrivibile come stato attuale** — ma resta vera nella build Artifact (§1).

| Affermazione del piano web | Stato oggi (default, dev) | Evidenza |
|---|---|---|
| "una scrittura copia tutto il canvas del layer: 96 MB su 24 MP" | in gran parte falso con `tiles` on: `detach` clona la superficie, che condivide i tile e ne crea solo quelli toccati. **Ma** ogni clone crea anche un canvas `identity` a dimensione layer: vedi P09 | `store.ts:233-235`; `surface.ts:104,106-111` |
| "history: 30 stati, nessun budget in byte" | budget in byte attivo (`histBudget`), 25 % del budget memoria | `history.ts:156`; `budget.ts:8` |
| "display a piena risoluzione scalato dal CSS" | falso: la composizione avviene a scala di vista | `app.ts:886`, `compositor.ts:776` |
| "encode completo all'assestamento" | evitato quando le celle sono attive; l'encode intero resta per l'export | `app.ts:922` |
| "filtri sul main thread" | pool di worker (`filterWorkers`) | `filters/run.ts:124-132` |
| "apertura decodifica tutto subito" | decodifica pigra quando `lazyOpen` | `lossyFile.ts:319` |

Dell'[audit del 16 ottobre](audit-rendering-engine-2026-10-16.md) restano validi,
per lettura di codice, i punti sulla **correttezza** (R01 draft a vista ferma,
R02 chiave della cache senza qualità). Questo documento non li ripete: si occupa
di costo. R06 (snapshot creati prima che il pool abbia un worker) è ancora lì, e
conta per la memoria (§4 P05).

---

## 4. Difetti e rischi trovati

Ordinati per rapporto fra impatto e costo della correzione.

### P01 · L'ammissione al percorso veloce è per numero di layer, non per costo — **C** · alto

`compositor.ts:791`, `:414`, `:683` e `flags.ts:8`:

```
doc.layers.length >= 1024   ──►  view worker
doc.layers.length <  1024   ──►  composizione sincrona sul main thread
```

Il numero di layer è **la variabile sbagliata**. Un documento da 100 MP con 6
layer non entra mai né nel worker né nell'engine GPU — proprio il documento in
cui il costo per layer è massimo. Un collage da 1024 sticker su 2000² ci entra,
ed è il caso in cui il worker serve meno.

- **Perché conta:** è l'unico gate del percorso caldo, e sbaglia in entrambe le
  direzioni. Non è degradazione: è assenza di accelerazione sul carico giusto.
- **Fix:** ammissione a costo stimato, non a conteggio. Una forma minima:
  `layerCount × visiblePixels` sopra soglia, oppure la presenza di superfici
  tiled grandi (`surface.width * surface.height` oltre N), oppure
  `doc.width*doc.height > 8 MP` — qualunque cosa misuri pixel da muovere.
- **Accettazione:** un documento 12000×8000 con 8 layer deve prendere lo stesso
  percorso di uno 2000×2000 con 1100 layer, e la trace deve mostrarlo.

### P02 · Il limite d'area del canvas non è applicato dove servirebbe — **C** · alto

`MAX_DOC` è 16384, ma con il flag `tiles` il lato massimo legale diventa **32767**
(`store.ts:26`). `newCanvas` non valida nulla: imposta `width`/`height` e basta
(`canvas.ts:5-11`). Oltre il limite di area del browser (~268 Mpx, cioè 16384²)
il contesto 2D non è più ottenibile e `ctx2d` lancia
`"2D canvas context unavailable"`.

Restano **call site che allocano un canvas a dimensione documento**:

| Area | Riga | Quando |
|---|---|---|
| `Selection.apply` | `selection.ts:130,161,170,179,204` | ogni commit di selezione (al rilascio, non per frame) |
| `selectionKit` (contorni, sfumature) | `selectionKit.ts:87,99` | feather/bordo |
| bacchetta magica | `wand.ts:24` | click |
| oggetto/selezione AI | `objectSelect.ts:215,224,767` | risposta del modello |
| comandi sui pixel | `commands/pixels.ts:37` | flip/crop/riempimenti |
| composito per il segmenter | `app.ts:526` | "Select Subject" |
| flatten a bande | `compositor.ts:732` | export/flatten |

- **Perché conta:** un documento legale (20000×20000, ~1,6 Gpx) si apre ma poi
  la prima selezione rettangolare lancia. Il sintomo arriva lontano dalla causa,
  e la causa è che metà del modello è tiled e metà no.
- **Fix immediato:** una sola factory `docCanvas(w, h)` che conosce il limite
  d'area, restituisce `null` oltre, e un errore tipizzato con il motivo. Le
  chiamate che possono superare il limite devono degradare a bande, non lanciare.
- **Fix vero:** le maschere di selezione come superfici tiled, come i layer. È
  l'unica modifica che chiude in un colpo sette righe della tabella.
- **Accettazione:** un documento 20000² apre, si seleziona, si esporta. Con il
  limite oltre, il messaggio è "il documento supera il limite di N px per
  quest'operazione", non un errore del canvas.

### P03 · Il composito per il segmenter si costruisce a risoluzione documento — **C** · alto

`app.ts:521-537`: `compositeAsync` fa `newCanvas(doc.width, doc.height)`, compone
a bande 4096×256 e **tiene il risultato in cache** (`toolComposite`) finché la
revisione non cambia.

Ma il segmenter legge **1024 px sul lato lungo** (`segment/client.ts:30`,
`LONG_SIDE`). Su un 24 MP il lavoro speso è ~24× quello che il modello può usare,
e la memoria è 96 MB tenuti vivi.

- **Fix:** comporre direttamente al lato del modello (`k = min(1, 1024/max(w,h))`)
  e passare il fattore a valle. La banda resta, il target si riduce di 24 volte.
- **Accettazione:** Select Subject su 24 MP alloca ≤ 4 MB di composito e non
  cambia il risultato della maschera oltre la tolleranza già in uso.

### P04 · `wholeSubject` scandisce il documento pixel per pixel sul main thread — **C** · medio

`objectSelect.ts:1017-1034`: `getImageData(0, 0, doc.width, doc.height)` della
maschera soggetto, poi un doppio ciclo su **tutti** i pixel per due conteggi
(`total`, `inside`).

Su 24 MP sono 24 milioni di iterazioni più un readback da 96 MB, sincroni, dopo
l'inferenza. Non è un frame perso: è una pausa che l'utente attribuisce al
modello, con la UI ferma e nessun progress.

- **Fix:** i due conteggi sono statistiche: si calcolano su una copia ridotta
  (1024 di lato basta e avanza per una soglia di maggioranza) o in worker.
- **Accettazione:** la stessa risposta di selezione su un 24 MP entro 1 % di
  area, senza `getImageData` a dimensione documento.

### P05 · Le quote di memoria sommano al 150 % del budget dichiarato — **C** · medio

`budget.ts:8-12`:

| quota | frazione | con `deviceMemory = 8` (budget 2048 MB) |
|---|---|---|
| history | 25 % | 512 MB |
| fx | 15 % | 307 MB |
| tile (hot) | 50 % | 1024 MB |
| cell | 10 % | 204 MB |
| warm | 50 % | 1024 MB |
| **totale** | **150 %** | **3071 MB** |

Ogni quota è un tetto morbido con la propria eviction, e nessuna conosce le
altre. Il "budget" non è quindi un tetto: è cinque tetti indipendenti che
insieme stanno sopra al numero scritto nell'interfaccia. Su una macchina da
16 GB l'heap JS (~4,4 GB) diventa il vero limite, e lo si scopre con un crash.

- **Fix:** un registro unico con quote che sommano ≤ 100 %, e una richiesta che
  può essere **rifiutata** quando la categoria è piena (meglio un tile che resta
  freddo di un `RangeError`).
- **Accettazione:** la somma dei contatori `tilesHot + tilesWarm + historyOnly +
  fx` resta sotto il budget dichiarato in una sessione con 30 undo e 40 stili.

### P06 · Timer di encode che si riarma ogni 80 ms senza fare lavoro — **C** · basso

`app.ts:910-912`:

```ts
if (flag('tiles') && !forceFull && codec?.block && !blockLocal(codec)) {
  clearTimeout(this.fullIdleTimer); this.fullIdleTimer = setTimeout(() => this.encode(fast), 80); return;
}
```

Se la condizione resta vera, la funzione si rischedula ogni 80 ms
indefinitamente. Ogni tick non fa nulla: riarma e basta. Sono 12,5 wake-up al
secondo che impediscono al thread di andare in idle — e il caso non si risolve
da solo, perché nessuno cambia `blockLocal(codec)`.

- **Fix:** rivalutare sull'evento (cambio di revisione o di codec), non a tempo.
- **Accettazione:** a documento fermo, nessun timer periodico attivo.

### P07 · Campionamento colore con readback 1×1 sulla canvas di presentazione — **C** · basso

`app.ts:552` (`sampleView`): `getImageData(px, py, 1, 1)` sulla canvas "clean",
che è quella mostrata. Il codice stesso documenta il rischio in
`canvas.ts:21-23`: su una canvas accelerata dalla GPU ogni `getImageData` è un
readback sincrono, e Chrome avvisa esattamente di questo pattern.

Il costo per campione è piccolo, ma è un **punto di sincronizzazione** dentro un
gesto; con il contagocce trascinato sono decine al secondo.

- **Fix:** campionare da una copia `willReadFrequently` dell'area visibile,
  ricreata al cambio di revisione, o accumulare i campioni a fine frame.

### P08 · Eviction che attraversa tutti i tile con un `await` per candidato — **P** · medio

`residency.ts` (`evictNow`): due passate su `tiles.values()` e, per ogni
candidato, `await encodeTile(tile)` (una compressione in worker) prima di
liberare. Con migliaia di tile caldi, una sola eviction è una sequenza lunga di
round trip, che usa lo stesso pool delle decodifiche del pennello.

- **Perché conta:** l'eviction parte quando il painting è al massimo
  (`tileTouched`), cioè quando servirebbe il contrario.
- **Fix:** time-box per slice di idle (es. 8 ms), priorità ai tile già `packed`
  o `warm` (nessun encode), e backoff quando il pool è occupato.
- **Misura necessaria (V):** tempo di un `evictNow` con 2000 tile caldi e latenza
  del dab durante l'eviction.

### P09 · Ogni superficie tiled porta un canvas `identity` a dimensione layer, invisibile ai contatori — **C** (costo in pixel: **V**) · alto

`surface.ts:104`, nel costruttore:

```ts
this.identity = newCanvas(width, height); markEmpty(this.identity);
```

`clone()` (`surface.ts:106-111`) costruisce un `new TiledSurface(...)`, quindi
**un altro** canvas a dimensione piena; `inheritContent` copia i metadati, non
le superfici. E `documentCanvases` esclude i layer con superficie
(`memory.ts:20`: `if (!l.surface) result.add(l.canvas)`), mentre `identity` non
passa mai da `trackCanvas`: **nessun contatore di memoria lo vede**.

- **Numeri:** un layer da 100 MP dichiara un canvas `identity` da 400 MB e la sua
  maschera un altro; `clone()` ne crea uno nuovo a ogni detach, cioè a ogni
  tratto.
- **Certezza:** il costo in **pixel** è V. Chrome alloca il backing store di una
  canvas in modo pigro, e `identity` non viene mai disegnata — nella maggior
  parte dei casi resta un oggetto vuoto. Non è però dimostrato che nessun
  percorso la disegni (`rasterRef` la espone come raster del layer), e il peso
  in allocazioni/GC esiste comunque.
- **Perché conta anche se pigra:** i contatori dichiarano una memoria che non
  include questi canvas, quindi "sotto budget" può essere falso; e il primo
  `drawImage` verso `identity` materializza 400 MB senza preavviso.
- **Fix candidato:** `identity` serve solo come maniglia di identità e di bounds,
  non come pixel. Se nessun percorso la disegna, può essere 1×1 con i metadati
  di contenuto, o un oggetto `{id, bounds}` al posto di una canvas. Da fare solo
  dopo aver elencato i lettori: `contentBounds`, `rasterRef`, `markDirty`.
- **Esperimento:** apri un progetto 100 MP con 6 layer, misura heap e risposta di
  `bytesByCategory()`; poi forza `identity` a 1×1 e ripeti. Stessa resa, memoria
  diversa = il costo è reale.

### P10 · `histogram()` compone e legge tutto il documento, e non ha chiamanti — **C** · basso

`compositor.ts:743-752`: compone a bande e legge i pixel di **tutto** il
documento sul main thread. Non risulta alcun chiamante nel sorgente.

- **Perché conta:** è una trappola per il prossimo agente. Chi collega
  l'istogramma al pannello ottiene un blocco da centinaia di ms su un documento
  pesante, e il codice sembra già pronto.
- **Fix:** o si cancella, o si mette in worker con progress e un ridimensionamento
  dichiarato (un istogramma su un proxy è una scelta legittima, purché scritta).

---

## 5. Il muro dei documenti pesanti

Tre limiti indipendenti, che si incontrano in quest'ordine:

| Limite | Valore | Cosa rompe |
|---|---|---|
| area di un canvas | ~268 Mpx (16384²) | ogni percorso che alloca un canvas documento (P02) |
| budget memoria dichiarato | 2048 MB con `deviceMemory = 8` | eviction continua, non un errore |
| heap JS | ~4,4 GB, un singolo `ArrayBuffer` da 3 GB fallisce | crash non recuperabile |

Costi calcolabili per un RGB **A** a 8 bit (4 byte/pixel):

| documento | un canvas | 30 stati di history con tile condivisi | un dab su layer tiled |
|---|---|---|---|
| 6 MP (3000²) | 24 MB | ~0 (solo i tile cambiati) | 262 KB per tile + `identity` 24 MB (P09) |
| 24 MP (6000×4000) | 96 MB | ~0–1 MB | 262 KB per tile + 96 MB |
| 100 MP (10000×10000) | 400 MB | idem | 262 KB per tile + 400 MB |
| 1,07 Gpx (32767²) | 4,3 GB → **impossibile** | idem | idem |

La riga che conta: **con `tiles` attivo il costo di un gesto non dipende più dal
documento**, dipende da quanto è grande il pennello. Il muro non è più il
painting: sono i percorsi che non sono stati portati al modello tiled — P02, P03,
P04 — più i canvas di composizione a dimensione vista (che sono la scelta
giusta) e la memoria delle cache.

Senza `tiles` (Artifact), la tabella cambia di colonna: ogni dab su un layer
immagine copia il layer intero, e su 100 MP è 400 MB per tratto. Vale la pena
dirlo esplicitamente in UI prima che lo scopra l'utente.

---

## 6. Piano, in tre livelli

### Livello 1 — correzioni isolate, nessuna architettura (giorni)

| # | Intervento | Rischio | Guadagno |
|---|---|---|---|
| 1 | `docCanvas()` con limite d'area e errore tipizzato (P02) | basso | i documenti oltre 16384 smettono di lanciare dove non si capisce |
| 2 | composito del segmenter a 1024 (P03) | basso | −24× memoria e lavoro su un 24 MP |
| 3 | `wholeSubject` su copia ridotta (P04) | basso | −(0,1–0,4) s di freeze |
| 4 | quote che sommano ≤ 100 % (P05) | medio | tetto di memoria reale invece che nominale |
| 5 | timer di encode a eventi (P06) | basso | niente wake-up a documento fermo |
| 6 | `sampleView` da copia CPU (P07) | basso | niente sync per campione |
| 7 | decidere `histogram()` (P10) | basso | una trappola in meno |
| 8 | censire i lettori di `identity`, poi ridurla (P09) | medio | toglie alle superfici tiled un canvas a dimensione layer, e ai contatori un buco |

### Livello 2 — il gate e l'eviction (una settimana)

1. **Ammissione a costo (P01).** Un solo punto che decide worker/GPU/sincrono,
   alimentato da pixel visibili × layer e dalla presenza di superfici grandi.
   Con un flag per fare A/B sul vecchio criterio.
2. **Eviction a fette con priorità (P08).** Budget di tempo per idle, prima i
   tile già compressi, backoff sul pool occupato.
3. **Maschere di selezione tiled.** Chiude P02 alla radice invece di rattopparlo,
   e rende le selezioni su 100 MP normali invece che al limite.
4. **Comporre solo la regione visibile a zoom < 1.** Da verificare prima (V):
   quanta parte del frame è firma/indici e quanta è pixel.

### Livello 3 — architettura

1. **Engine GPU senza soglia di layer**, ammesso a costo e con fallback
   osservabile (l'audit R14 nota che oggi l'atlas rifiuta e si torna al CPU in
   silenzio: il fallback va reso visibile, non silenzioso).
2. **Export in streaming per tutti i formati** — oggi solo JPEG ha bande e
   worker (`streamEncode`), il resto compone il documento intero in un canvas.
3. **Un solo registro di memoria** con contabilità per categoria e rifiuto
   esplicito, che alimenta anche la UI (barra della memoria, non un numero in
   una preferenza).

---

## 7. Come si misura, e cosa accettare

Senza misure questo documento è un'ipotesi ben informata. La sequenza minima:

1. **Trace, non impressioni.** `src/core/trace.ts` + pannello Performance:
   span `compositeView`, `encode`, `snapshot`, `adopt`.
   Esistono già `scripts/stress-responsiveness.mjs` (event-loop e long task su
   un progetto generato da `generate-stress-project.mjs`),
   `scripts/performance-regression.html` e `scripts/performance-ui-regression.html`:
   usarli come baseline invece di scrivere un quarto harness.
2. **Tre carichi**, non uno: 6 MP / 8 layer; 24 MP / 6 layer; 2000² / 1100 layer.
   Il terzo serve a dimostrare che il gate di P01 non peggiora il caso collage.
3. **Due metriche separate:** latenza durante il gesto (p50/p95) e **tempo di
   convergenza** dopo la fermata. La seconda è quella che l'utente chiama
   "si è bloccato".
4. **Memoria:** contatori applicativi *e* heap. I contatori sono stime: dichiarare
   cosa escludono.

Criteri di accettazione proposti (da misurare, non risultati):

| Metrica | Bersaglio |
|---|---|
| dab, pan, zoom — p95 | ≤ 16,7 ms sul carico 6 MP; ≤ 33 ms sul 24 MP |
| convergenza dopo la fermata | ≤ 500 ms, senza un secondo frame identico |
| memoria di picco | ≤ budget dichiarato, con i contatori che lo dimostrano |
| `evictNow` | ≤ 8 ms per slice, nessun dab oltre 33 ms durante l'eviction |
| Select Subject su 24 MP | nessuna allocazione > 8 MB, nessun readback documento |

---

## 8. Da non dichiarare (disciplina dell'evidenza)

Ereditata dall'audit, e ancora valida:

1. **"Il budget è rispettato"** non è dimostrato: le quote sono cinque tetti
   morbidi (P05).
2. **"Il collo di bottiglia è il worker"** non è dimostrato: il worker può essere
   veloce e l'interfaccia ferma sul lavoro preparatorio.
3. **"Il tile ha risolto i documenti grandi"** è vero per il painting e falso per
   le selezioni, l'AI e il flatten (P02–P04).
4. **"Funziona, l'ho provato in dev"** non copre l'Artifact, dove sette funzioni
   sono spente (§1).
5. **"La build passa"** non è una misura di performance. Mai stato.

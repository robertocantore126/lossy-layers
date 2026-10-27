# Gate M5/M6 rieseguiti — 26 ottobre 2026

Albero `perf/wasm-tile-store` @ `839b183` più le correzioni non committate.
Nessun commit, nessun default cambiato, nessuna configurazione di pubblicazione
toccata. Ogni riga è un gate rieseguito su questo albero; i log sono in
`stress-output/phase3-*`.

## 1. B4 — tutti i gate GPU con store e motore accesi

`LOSSY_TEST_PERF=wasmStore,gpuEngine,wasmGpuEngine LOSSY_TEST_GPU=1 npm run test:gpu`
su 5174: **13/13 ALL PASS** (`phase3-b4-gpu-store-rerun-2026-10-26.log`),
compreso `gpu-pages-regression` e il device perso in `gpu-engine-regression`
(«a lost GPU device returns the view to the CPU, exact», media 0.000).

La stessa tornata con i default (nessun flag) resta **13/13 ALL PASS**
(`phase3-b4-gpu-default-2026-10-26.log`), quindi le correzioni non hanno
spostato la configurazione normale.

### Perché `gpu-pages-regression` era rosso

Il primo giro dava `round 4: 72.2% pixels differ at 0,0, pages 48/48`. Il
difetto esisteva già a `839b183`: sul worktree pulito, con `wasmStore`, il gate
falliva **4 volte su 6** (tre volte 72.2% al round 4, una 78.8% al round 5);
senza flag passava 5/5. Non era quindi una regressione delle correzioni a
`fx/worker.ts`. Due cause distinte:

1. **Bug vero, corretto** (`src/core/tiles/surface.ts`, `commit`): quando il
   sorgente è un canvas pieno e l'operazione è `copy` con origine 0,0, il
   commit adottava quel canvas come cache dell'intera superficie **anche se il
   rettangolo sporco era una banda**. Il compositor CPU ridisegnava allora la
   toppa su tutta la superficie: 72.2% di pixel sbagliati, colore della toppa
   fuori dalla banda. Ora la cache si adotta solo se il commit tocca tutta la
   superficie, o se il sorgente è già la cache (modifica in place).
2. **Riferimento del gate incompleto**: con `memMb:16` e lo store WASM,
   `ready()` carica le tile una per una e l'eviction può scaricarne alcune
   mentre le altre arrivano; il composito sincrono del riferimento dipinge
   nero quelle tile (misurato: 8 tile senza `hot`, 3.7–27.4% di differenza,
   sempre nero nel riferimento, mai nella GPU). La pagina
   `scripts/gpu-pages-regression.html` ora pinna le tile per la durata dello
   snapshot del riferimento; l'asserzione (parità ≤1% e pagine distinte) non
   cambia e la GPU continua a dover sopravvivere all'eviction.

Dopo le due correzioni: **8/8 ALL PASS** da solo con `wasmStore`, poi 13/13
nella tornata completa.

## 2. B1 — base di misura 1024 layer

`LOSSY_TEST_PERF=baseline` su `gpu-store-second-frame-regression`: 1 frame,
1024 tile da bitmap, 0 upload diretti, 2001 ms, delta massimo 1, **ALL PASS**
(`phase3-b1-baseline-2026-10-26.log`).

## 3. B2 — upload diretti dallo store

`LOSSY_TEST_PERF=wasmStore,wasmGpuEngine`:
`gpu-store-second-frame-regression` (frame 2: nessuna nuova tile a bitmap, 1024
upload diretti, 1 MiB), `gpu-store-staging-regression`, `gpu-store-upload-regression`
e `wasm-store-gpu` 6/6: **ALL PASS**
(`phase3-b2-store-gpu-2026-10-26.log`).

**Contratto aggiornato (27 ottobre).** Nessun frame aspetta più la promozione:
dopo un commit il frame successivo aspettava la coda di promozione (~200 ms a
ogni tratto di eraser). Ora le tile non ancora promosse partono come bitmap
**una volta sola**; a promozione finita le copie dello store le sostituiscono
in place (stesso id, pagina GPU ricaricata dallo store), senza ricostruire la
scena. `gpu-store-staging-regression` lo verifica con 128 tile nuove: il frame
dopo il commit esce prima della promozione (0/128 upload diretti), 128 bitmap
inviate una volta, poi 128 upload diretti, e il frame stabile successivo non
manda bitmap. Con l'attesa vecchia il gate fallisce.

## 4. C2 — isolamento in produzione

Build rifatta dopo la correzione a `surface.ts`: `npm run build` PASS,
`dist/artifact.html` 14053 KB (`phase3-build-wasm-2026-10-26.log`).

| Controllo | Esito |
|---|---|
| `built-wasm-regression` (build su 5176, pagina da 5174) | **ALL PASS**: standalone con rete bloccata, worker di composizione su 1024 layer, sandbox Artifact opaco senza storage/OPFS (`phase3-c2-built-wasm-2026-10-26.log`) |
| `built-isolation-regression` (build isolata su 5178) | **ALL PASS**: host e app isolati, memoria WASM condivisa, worker dello store bundlato con 256 pixel identici (`phase3-c2-built-isolation-2026-10-26.log`) |
| `isolation-regression?perf=coiExpected` (5177) | **ALL PASS**: memoria condivisa 41→42, 262144 byte identici (`phase3-c2-isolation-5177-2026-10-26.log`) |
| `coi-shim-regression` spento | **ALL PASS**: lo shim disabilitato non registra nulla (`phase3-c2-coi-shim-off-2026-10-26.log`) |
| `coi-shim-regression?mode=on` | **ALL PASS**: `crossOriginIsolated` dopo un solo reload (`phase3-c2-coi-shim-on-2026-10-26.log`) |

Nessun flag o configurazione di pubblicazione è stato cambiato.

## 5. C3 — matrice dei modelli sotto isolamento (5177)

`isolated-model-regression?report=done`: `pass: true`, `isolated: true`, 7 righe
su 7. Ogni modello ha scaricato i pesi e inferito davvero; nessun fallback
sostituito a un modello mancante (`phase3-c3-models-2026-10-26.log`).

| Modello | Load | Inferenza |
|---|---:|---:|
| Xenova/slimsam-77-uniform | 5754 ms | 3575 ms |
| Xenova/sam-vit-base | 11518 ms | 1699 ms |
| onnx-community/sam2.1-hiera-base-plus-ONNX | 59647 ms | 1239 ms |
| imquentinn/birefnet-lite-1024-webgpu | 49392 ms | 2523 ms |
| briaai/RMBG-1.4 | 40351 ms | 716 ms |
| onnx-community/depth-anything-v2-small | 23687 ms | 641 ms |
| hkchengrex/CascadePSP-onnx | 4358 ms | 3556 ms |

I tempi di load includono il download (rete condivisa con gli altri job), quindi
non sono un benchmark: contano solo come prova che il percorso COOP/COEP non
blocca pesi né inferenza.

## 6. Cosa tocca queste correzioni

- `src/core/tiles/surface.ts`: adozione della cache solo su commit dell'intera
  superficie.
- `scripts/gpu-pages-regression.html`: pin delle tile durante lo snapshot del
  riferimento CPU (l'asserzione non cambia).
- `docs/wasm-store-gates-2026-10-26.md`: questo registro.


# Ritardo delle modifiche sul documento stress — 14 ottobre 2026

Branch `fix/stress-view-freeze`, seguito della correzione `84a6aa1`.
Il nuovo trace dell'utente, `lossy-trace-2026-10-14T18-31-38.json`
(20:31 ora italiana), conferma che evitare i blocchi del thread UI non
bastava: la vista restava indietro rispetto alle modifiche.

## Evidenza del difetto

Nel trace: 161 `compositeView`, p95 3,7 ms e massimo 17,3 ms sul thread UI;
11 preparazioni della scena, 25.331 ms complessivi e massimo 4949 ms;
solo tre rendering worker completati, fino a 4789 ms ciascuno.
Le modifiche durante la preparazione ne facevano ripartire il lavoro.
Le categorie di memoria raggiungevano circa 1,7 GB di raster e 1,16 GB di
tile caldi: sono stime del tracer, non misure della memoria del processo.

## Correzioni

- La preparazione conserva le superfici immutabili già catturate quando una
  richiesta viene superata. Le modifiche ai metadati riutilizzano i pixel
  già presenti nel worker; si decodificano in parallelo solo le nuove superfici.
- I controlli di cancellazione usano una revisione numerica, evitando di
  confrontare l'intera firma del documento per ogni superficie. I piccoli
  lotti cedono il controllo con `scheduler.yield`, senza la penalità dei
  timer annidati sui browser che lo supportano.
- Fino a 16 livelli normali consecutivi in cima alla pila, senza maschere,
  stili o clipping, si disegnano immediatamente sopra lo sfondo del worker.
  Pennellate e modifiche mirate a questi livelli non ricompongono lo sfondo.
  Gli altri casi passano dal compositore completo.
- Per un figlio di un gruppo con effetti, il danno comprende la sagoma
  completa del gruppo interessato, conservando anche i vecchi limiti. Gli
  effetti leggono la sagoma completa; la destinazione resta limitata al danno.
  Non serve invalidare l'intero documento.
- Gli effetti di un gruppo invariato sono riutilizzati. Le dipendenze
  includono posizione, opacità, blend, clipping, maschera e overlay.
- Nel worker, le mipmap del raster appena caricato non vengono costruite:
  la vista è già composta alla risoluzione di visualizzazione. La loro
  conclusione asincrona invalidava tutta la vista dopo ogni pennellata.
  Il worker usa buffer CPU e adjustment CPU per evitare readback ripetuti.
- Le brevi pennellate complesse vengono accorpate al commit durante una
  finestra di 80 ms: non si attende prima un rendering del tratto provvisorio
  e poi un secondo rendering completo del tratto confermato.
- Il trace riporta ora anche area e tempi delle composizioni interne al worker.
  I pixel originali del progetto e il percorso di salvataggio restano separati
  dalla visualizzazione provvisoria.

## Confronto prima/dopo

Stesso file sintetico da 4096 livelli e 4096×4096 pixel, stesso Chromium
headless 1440×1000. Baseline: worktree separato al commit `84a6aa1`, Vite
porta 5188. Correzione: porta 5173. Una prova alla volta, senza suite concorrenti.
Ogni prova apre il file, attende il completamento della vista, aggiunge un
livello e compie cinque pennellate tramite i veri handler del tool Brush.

La misura parte dall'inizio dell'operazione e termina dopo il rilascio,
l'aggiornamento finale e il controllo del pixel visibile. Include due attese
da 32 ms, due requestAnimationFrame e il polling CDP: **non è una misura
pura della prima comparsa del tratto**. La comparsa durante il gesto è
controllata separatamente confrontando il pixel con il puntatore ancora premuto.

| Caso, cinque campioni ciascuno | Mediana prima | Massimo prima | Mediana dopo | Massimo dopo |
| --- | ---: | ---: | ---: | ---: |
| Livello normale in cima | 5434,6 ms | 5631,0 ms | 158,1 ms | 311,5 ms |
| Livello dentro un gruppo con effetti e maschera | 5446,2 ms | 5615,0 ms | 467,7 ms | 534,7 ms |

Sul livello normale il tratto è visibile durante tutte le cinque pennellate,
senza altri job worker dopo quello iniziale. Prima non lo era in nessuna.
Nel gruppo complesso il risultato finale è corretto e aggiornato in tutti
i campioni, ma non arriva durante le brevi pennellate del protocollo: resta
un ritardo percepibile di circa mezzo secondo. Cinque campioni non sono una
stima robusta delle code di latenza o di tutti i documenti possibili.

Preparazione iniziale: circa 3,2–3,3 s; preparazioni successive del gruppo:
circa 32 ms in media. La composizione aggiorna circa il 5,2% della vista nel
caso misurato, anziché il 100%.

Prova separata apertura/zoom/pan (`navigation-verified`): fine prova con
4096 livelli, `View ready.`, anteprima provvisoria rimossa, nessun warning
e nessuna composizione 1×1. `compositeView` UI p95 9,1 ms, massimo 51 ms;
heartbeat richiesto ogni 50 ms: p95 62,6 ms, massimo 429 ms, incluso caricamento.
Il job worker più lento dura ancora 6849 ms quando cambia la vista:
il ricalcolo completo dopo apertura/zoom resta lento, pur lasciando
l'interfaccia disponibile. Non è una garanzia di usabilità generale.

## Riproduzione e verifiche

Con il fixture originale in `stress-output/` e Vite attivo:

```powershell
$env:LOSSY_STRESS_EDIT='1'
node scripts/stress-responsiveness.mjs top-verified
$env:LOSSY_STRESS_EDIT='group'
node scripts/stress-responsiveness.mjs group-verified
Remove-Item Env:LOSSY_STRESS_EDIT
node scripts/stress-responsiveness.mjs navigation-verified
```

Per la baseline impostare anche
`$env:LOSSY_TEST_BASE_URL='http://127.0.0.1:5188/'` sul server del worktree
`84a6aa1`. I file grezzi e i riepiloghi locali si trovano in
`.freebuff/stress-{top-baseline-final,top-verified,group-baseline-final,group-verified,navigation-verified}-{trace,summary}.json`.

PASS: `npm run build`, `npm test`, `npm run test:perf`, `npm run test:gpu`.
La regressione worker estesa confronta i pixel con un nuovo compositore
sincrono, verifica aggiornamento delle dipendenze del gruppo, Undo della
maschera, cancellazione e riuso delle catture dopo richieste superate,
foreground e overlay senza nuovi job di sfondo, ritorno al compositore
completo aggiungendo effetti e danno regionale equivalente al rendering intero.
PASS anche HTML compilato con worker inline e rete bloccata, più fallback opaque.

Le prove sono automatizzate, non eseguite manualmente nella sessione browser
dell'utente. Compressed, export e salvataggio del documento stress non sono
benchmarkati qui; le relative regressioni di correttezza passano.

# Correzione freeze dopo l'anteprima — 14 ottobre 2026

Branch: `fix/stress-view-freeze`, derivato da `fix/safe-project-saving`
(`48589c2`, con il salvataggio sicuro di `e64cb35`).

## Difetto e correzione

Il trace fornito dall'utente (`lossy-trace-2026-10-14T16-34-19.json`)
mostrava composizioni sincrone sul thread UI fino a 6893 ms e composizioni
invisibili da 1×1 pixel da circa 662–790 ms. L'anteprima già comparsa non
dimostrava che l'editor fosse utilizzabile. Il tentativo di baseline con
il codice originale e il documento completo ha superato il timeout CDP di
60 secondi: non esiste una misura completa prima/dopo con lo stesso protocollo.

- Le viste nascoste, senza dimensioni o fuori dal documento non compongono.
- Clean sospende i job di compressione; le celle della vista Compressed non
  avviano più automaticamente l'encoding dell'intero documento in idle.
- Indicizzazione dei figli, culling conservativo, buffer limitati alla regione
  e coverage degli adjustment evitano lavoro su superfici intere inutilizzate.
- Le superfici usate per leggere pixel scelgono il contesto CPU al primo uso.
- Gli stili interattivi dei documenti complessi usano worker e adozione a lotti.
- Da 1024 livelli la composizione della vista Clean gira in un worker dedicato.
  Il trasferimento iniziale delle superfici è suddiviso in piccoli lotti;
  pan/zoom riutilizzano la scena. L'immagine precedente resta visibile e lo
  stato indica il calcolo in corso. Risposte superate vengono scartate.
- Un gruppo con effetti deve ricomporre la propria sagoma completa dopo
  modifiche ai figli: corretto il risultato errato osservato dopo modifica/Undo.
- Le miniature di progetto e gli export mantengono la composizione sincrona
  completa: non salvano la vista provvisoria del worker.

## Misura riproducibile

Documento originale invariato: `lossy-stress-4096-layers-4096px-seed20261014.lossy`,
20.670.979 byte, SHA256
`7f8e760d30e6404cd05fe29a89e167f9212edfd9028b3153bf332f1207b26302`.
4096×4096 pixel, 4096 elementi, inclusi 288 gruppi, 256 adjustment,
1784 elementi con stili, 5490 effetti e 758 maschere.

Con Vite su `http://127.0.0.1:5173/` e il file in `stress-output/`:

```powershell
node scripts/stress-responsiveness.mjs final-solo
```

Chromium headless, finestra 1440×1000. Apertura reale del file, attesa di
15 secondi dopo open, zoom 50% / Fit / 50%, tre eventi wheel di pan e ulteriori
10 secondi di osservazione. Nessuna suite concorrente durante questa misura.

| Misura | p50 | p95 | Massimo |
| --- | ---: | ---: | ---: |
| `compositeView` sul thread UI, 24 chiamate | 1,5 ms | 3,7 ms | 48,6 ms |
| Intervallo heartbeat richiesto ogni 50 ms, 594 campioni | 47,9 ms | 63,0 ms | 336,5 ms |

Fine prova: 4096 livelli, anteprima provvisoria rimossa, stato `View ready.`,
nessun warning e nessuna composizione 1×1. Frame UI massimo 79 ms; pannello
livelli iniziale 194,3 ms; long task massimo 302 ms.
La preparazione asincrona della scena impiega 7667 ms complessivi, suddivisi
da yield; tre richieste worker impiegano 14625 ms complessivi, massimo
8966,3 ms. Questi tempi asincroni non sono durata di blocco del thread UI.
La vista finale può quindi arrivare con ritardo: questa correzione riguarda
la reattività durante il calcolo, non rende istantaneo il rendering.

I dati grezzi locali sono `.freebuff/stress-final-solo-{trace,summary}.json`.
La prima prova storica `stress-before-summary.json` caricava per errore il
documento iniziale da due livelli: è invalida e non viene usata nel confronto.

## Verifiche

- `npm run build` e typecheck: PASS.
- `npm test`: PASS, comprese le nuove regressioni `view-work`, `style-workers`
  e `view-worker`, più salvataggi, file corrotti, Undo e persistenza.
- `npm run test:perf`: PASS (suite di correttezza, separata dalla misura sopra).
- `npm run test:gpu`: PASS.
- Worker vista: confronto pixel esatto sui casi testati per gruppo con stile
  e maschera, clipping, adjustment, pan/zoom, overlay e sua opacità, modifica,
  Undo, cancellazione, riavvio e richiesta di scena superata.
- HTML compilato: worker di composizione reale su 1024 elementi con rete
  bloccata; codec inline e fallback Artifact opaque: PASS.

Le verifiche browser sono automatizzate in Chromium headless, non una prova
manuale nella sessione browser dell'utente. Il benchmark riguarda apertura
e navigazione della vista Clean; non misura il costo di Export, Save,
anteprime dei filtri o encoding della vista Compressed sul documento stress.

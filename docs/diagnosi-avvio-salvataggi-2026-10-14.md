# Diagnosi avvio e salvataggi — 14 ottobre 2026

Checkout esaminato: `d616ba2`. Nessuna modifica al codice di produzione durante questa diagnosi. File utente letti, mai sovrascritti.

## File segnalato

`C:\Users\39389\Downloads\esempio.lossy` esiste ma misura **0 byte**. Creazione: 13 ottobre 2026, 22:59:50; ultima modifica: 23:49:35 (ora locale). Non contiene header, manifest o pixel da estrarre. La causa storica dello svuotamento non è dimostrata dai dati disponibili.

Il percorso di apertura ordinario tenta di interpretare questo file vuoto come JSON e mostra “That file is not valid JSON.” Questo messaggio non spiega chiaramente che il file è vuoto.

## Altri progetti presenti in Downloads

Verificati tramite il lettore reale `openProjectFile()` nel browser Chromium, senza scriverli:

| Nome | Byte | Documento | Livelli | Ultima modifica locale |
| --- | ---: | --- | ---: | --- |
| prova.lossy | 6.741.647 | 1080 × 1080 | 11 | 13 ottobre, 19:15:21 |
| untitled.lossy | 5.657.611 | 1080 × 1080 | 5 | 13 ottobre, 18:00:08 |
| untitled.lossy (2).json | 14.599.626 | 1080 × 1080 | 10 | 13 ottobre, 17:22:51 |
| untitled.lossy (1).json | 12.571.885 | 1080 × 1080 | 14 | 12 ottobre, 21:39:46 |
| untitled.lossy.json | 9.763.120 | 760 × 500 | 5 | 7 settembre, 17:38:57 |

Questi sono progetti leggibili, non copie dimostrate dello stato finale di `esempio.lossy`. La verifica di apertura non equivale a un confronto visivo completo di ogni livello.

## Avvio e revisioni

Avvio riuscito con `window.lossy` inizializzato e 10 canvas creati in Chromium headless:

- sorgenti correnti: `http://127.0.0.1:5173/`;
- build esistente via HTTP: `http://127.0.0.1:5176/`;
- build esistente direttamente da `file:///C:/Users/39389/Desktop/lossy-layers/dist/index.html`.

`dist/index.html` è datato 13 ottobre 23:26:17, mentre il commit più recente è delle 23:28:28: la build esistente precede l'ultimo commit. I sorgenti correnti sono stati verificati separatamente. Non è stato riprodotto un blocco generale dell'avvio; non è stata verificata la specifica configurazione del browser abituale dell'utente. Il controllo delle superfici browser con Computer Use non ha esposto schede collegate da cui recuperare una sessione.

## Difetto riprodotto: Save incrementale dopo una scrittura fallita

Il writer `writeTiledProject()` in `src/io/lossyFile.ts` aggiorna `packContexts`, `source.file` e i riferimenti `tile.packed` quando produce il Blob, prima della scrittura del file in `App.saveProject()`. Se la scrittura non viene completata, la memoria considera già salvata una versione che non esiste sul disco.

Riproduzione nel browser, con un file sintetico OPFS e le funzioni reali `writeProject()`, `readProject()` e `writeTo()`:

1. Salvare e riaprire un progetto sintetico: file effettivo di 320 byte.
2. Preparare il salvataggio incrementale: Blob di 605 byte.
3. Simulare il mancato commit omettendo la scrittura del Blob.
4. Preparare e tentare il salvataggio successivo sullo stesso file.
5. Il nuovo Blob chiede di appendere a offset 605, mentre il file misura ancora 320 byte. `writeTo()` rifiuta: “The project changed on disk; use Save As.”

**CONFERMATO**: un errore di scrittura può impedire i successivi Save ordinari. Il test simula il mancato commit; non dimostra quale errore si sia verificato sul computer il 13 ottobre. Il file già salvato nel test resta intatto. Il messaggio dell'app nasconde il dettaglio e mostra soltanto “The project could not be written.”

Correzione suggerita: separare preparazione e commit del contesto di salvataggio, aggiornando i riferimenti al pack solo dopo una scrittura riuscita; preservare i riferimenti originali in caso di errore e mostrare il motivo del fallimento.

## Protezioni da perdita dati

- Non è presente un sistema di autosalvataggio/ripristino del documento: localStorage conserva preferenze e plugin, non il progetto. La scratch OPFS serve ai tile, non costituisce un backup recuperabile del documento.
- Il picker viene aperto prima della serializzazione. La scelta di un nome nuovo può quindi lasciare un file vuoto se il successivo salvataggio non si completa. È una spiegazione possibile per un file di 0 byte, non una ricostruzione accertata dell'incidente.
- In `src/io/save.ts` il risultato `downloads.save()` del percorso host viene ignorato: in una prova con host sintetico che restituisce `{status:'declined'}`, `saveFile()` restituisce `'saved'`. Questo dimostra il comportamento della funzione con quel risultato simulato; non verifica il contratto o il comportamento del vero host né riguarda necessariamente l'apertura locale dell'utente.
- Il fallback `<a download>` restituisce `'saved'` appena avviato il download, senza una conferma di scrittura del browser.

## Verifiche eseguite

- `npm run typecheck`: PASS.
- `groups-clipping-regression`: ALL PASS, incluso round trip del gruppo con clipping e maschera.
- `tiled-project-regression`: ALL PASS, incluso append incrementale, rebind, compattazione e vecchi lettori.
- `transform-app-regression`: ALL PASS.
- Tre scritture/riaperture successive su file OPFS con le funzioni reali: PASS.
- Lettura dei cinque progetti non vuoti elencati: PASS.
- Riproduzione del mancato commit e del retry rifiutato: confermata.

Non sono stati eseguiti l'intera suite, benchmark, test manuali del picker Windows o verifiche hardware. Il test OPFS non equivale a un test di interruzione fisica del disco. Non è stata ricostruita la causa dello svuotamento di `esempio.lossy` e non sono stati recuperati i suoi ultimi pixel.

Script della diagnosi: `.freebuff/diagnose.mjs` (avvia un solo Chromium temporaneo per esecuzione, non modifica i progetti in Downloads). Richiede i server locali sulle porte 5173 e 5176.

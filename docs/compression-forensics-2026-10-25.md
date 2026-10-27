# Che compressione hanno subito le tre immagini (forensics, 2026-10-25)

Tre livelli di "compressione" prodotti da un bot Discord, tutti 1024×1024, confrontati con
il file di partenza `jpeg_quality100.jpg` (1080×1080, JPEG q100 + ICC). Obiettivo: capire
*quale* trasformazione è stata applicata, per poterla riprodurre.

## TL;DR

Non è una scala di qualità JPEG. È una **scala di risoluzione**: il bot riduce l'immagine a
una frazione delle sue dimensioni, la ricodifica lì (JPEG 4:2:0, qualità media), e il risultato
viene riportato a 1024. L'equivalente misurato:

| livello | lato effettivo del contenuto | JPEG q a quel lato | riduzione |
|---|---|---|---|
| 1 | **~232 px** | ~70 | 4,4× |
| 2 | **~168 px** | ~45 | 6,1× |
| 3 | **~80 px** | ~30 | 12,8× |

Per riprodurle: `python scripts/reproduce-compression-levels.py <sorgente.png|jpg> <outdir>`.

## Perché la risoluzione e non la qualità

Le metriche usate (calcolate sul canale Y e su Cb, normalizzate sul riferimento 1024):

- `rY`, `rC` — RMSE di luma e croma contro il riferimento.
- `sat` — deviazione standard della croma / quella del riferimento (1,0 = saturazione intatta).
- `gY`, `gC` — energia del gradiente (media di orizzontale e verticale) rispetto al
  riferimento (1,0 = dettaglio intatto). Sono le sole metriche che separano "blur" da
  "meno pixel".

| | rY | rC | sat | gY | gC | gC/gY | flat 8×8 |
|---|---|---|---|---|---|---|---|
| livello 1 | 8,90 | 13,16 | 0,93 | 0,73 | 0,49 | **0,67** | 3,9 % |
| livello 2 | 12,98 | 17,23 | 0,89 | 0,58 | 0,38 | **0,66** | 4,6 % |
| livello 3 | 20,60 | 24,47 | 0,82 | 0,35 | 0,23 | **0,66** | 4,6 % |
| sorgente 1024 | 0 | 0 | 1,00 | 1,00 | 1,00 | 1,00 | 3,9 % |

Quattro fatti che insieme identificano la pipeline:

1. **Nessun blocco DCT.** La quota di blocchi 8×8 quasi costanti è identica alla sorgente
   (3,9 % → 4,6 %). Un JPEG anche solo a q20 ne ha il 20 %, a q8 il 38 %. Il rapporto di
   energia sui bordi di griglia (offset 0, periodi 4…64) resta 1,05–1,13: nessuna griglia.
   Quindi la compressione finale **non** è un JPEG a bassa qualità sulle dimensioni piene.
2. **Isotropia.** Perdita di gradiente orizzontale e verticale quasi identica: non è un
   effetto VHS (banda limitata solo in orizzontale) né un chroma delay.
3. **La croma perde il 35 % di risoluzione in più della luma**, a tutti e tre i livelli
   (`gC/gY` = 0,66–0,67). Questo rapporto è la firma: un blur colpisce luma e croma allo
   stesso modo (rapporto ≈ 1), una codifica 4:2:0 a dimensione ridotta colpisce la croma due
   volte — una per il subsampling, una per la scala. Nessun altro modello testato riproduce 0,65.
4. **Nessuna variazione di tono.** La regressione della luma del livello su quella del
   riferimento dà pendenza 0,96/0,94/0,86 e intercetta +3/+5/+12: esattamente quello che dà
   una perdita di dettaglio su un segnale con media ~90–120, non un cambio di contrasto.

## Ipotesi escluse, con i numeri

| ipotesi | cosa dovrebbe dare | cosa dà davvero |
|---|---|---|
| JPEG a dimensione piena q3–q8 + blur σ1,5–3 (per nascondere i blocchi) | sat 0,93–0,96, gC/gY ≈ 0,9–1,0 | sat 0,82 al livello 3, gC/gY 0,66 |
| H.264 / HEVC / VP9 / AV1 a CRF alto, frame estratto | blocco croma 2,0–4,2, flat 8×8 6–14 % | blocco croma 1,3–1,6, flat 3,9–4,6 % |
| WebP lossy q8–q60 | croma piatta (≈1,25) ✔ ma sat ≥0,96 | sat scende a 0,82 |
| quantizzazione a palette (GIF) | poche centinaia di colori | 191 000–284 000 colori unici |
| solo ridimensionamento (senza ricodifica) | sat invariata | sat 0,93/0,89/0,82 |
| JPEG a 1080 poi ridimensionato a 1024 | griglia residua a periodo 7,6 | nessuna griglia (1,02) |

## Riproduzione

Il modello `scala n → JPEG 4:2:0 q → riscala a 1024` è stato cercato su n ∈ [48, 320],
q ∈ [25, 75] e valutato sulle cinque metriche della tabella. Errore relativo somma:
**0,09 / 0,13 / 0,12**, cioè dentro il rumore di misura del riferimento.

Lo script `scripts/reproduce-compression-levels.py` fa le tre, e con `--compare` stampa la
tabella qui sopra mettendo le immagini originali accanto alle riproduzioni:

```bash
python scripts/reproduce-compression-levels.py source.jpg out/ \
    --compare lv1.png lv2.png lv3.png
```

Equivalente con ffmpeg per il livello 1 (gli altri due cambiano `scale` e `-q:v`, che però
non mappa esattamente la stessa scala di qualità di libjpeg: per i numeri sopra vale lo script):

```bash
ffmpeg -i source.png -vf "scale=232:232:flags=lanczos,format=yuvj420p" -q:v 4 l1.jpg
ffmpeg -i l1.jpg -vf "scale=1024:1024:flags=lanczos" l1_1024.png
```

### Come si vede

La scala applicata all'immagine di partenza (originale, poi livelli 1, 2, 3; sotto, lo stesso
dettaglio a 600–760 × 120–280):

![Scala di compressione sull'immagine di partenza](assets/compression-ladder-artwork.png)

E il confronto diretto: sopra i tre file del bot, sotto le tre riproduzioni.

![File del bot contro riproduzione](assets/compression-bot-vs-repro.png)

Livelli 1 e 2 sono indistinguibili a occhio. Al livello 3 la riproduzione è un po' più piatta
in saturazione (0,79 contro 0,81) e perde un po' più di struttura nelle zone scure blu: è il
residuo che resta fuori dal modello, insieme alla griglia croma a 8 px citata in fondo.

### Ambiguità n ↔ q

Ridurre `n` e alzare `q` si compensano in parte: 232/q70 e 224/q75 danno lo stesso errore, e
lo stesso vale per 160/q50 e 200/q25. `n` è però vincolato dalle metriche di gradiente, che
`q` non muove: la risoluzione effettiva è stimata entro ±8 px per livello 1 e 2, ±4 px per il 3.

## Cosa non è stato riprodotto

- Al livello 3 la croma delle immagini originali ha una griglia residua a 8 px, ampiezza
  ~0,25 livelli (invisibile). La riproduzione non ce l'ha. È troppo piccola per dire se sia un
  secondo passaggio di ricodifica a 1024 o un artefatto del salvataggio PNG da parte del bot.
- L'interpolazione esatta dell'ultimo ingrandimento (bilineare/bicubica/Lanczos) non è
  distinguibile a questi livelli di perdita: cambia l'errore di ~0,2 sulle cinque metriche.
- Se le tre immagini sono state prese dall'anteprima embed di Discord invece che dal file
  restituito dal bot, allora il codificatore misurato è quello del CDN di Discord, non del bot.
  Il profilo sarebbe lo stesso tipo (scala + ricodifica), ma i numeri cambierebbero.

## Verifica su un'altra immagine

La stessa scala applicata a un'illustrazione a tratto (`girl2.png`, 637×358, quindi 144×81 /
105×59 / 50×28 px) dà:

![Scala di compressione su un'illustrazione](assets/compression-ladder-girl2.png)

*In alto: originale, livello 1, 2, 3. In basso: lo stesso dettaglio ingrandito.*

| | rY | rC | sat | gY | gC | gC/gY |
|---|---|---|---|---|---|---|
| livello 1 | 14,99 | 9,02 | 0,92 | **0,71** | 0,52 | 0,74 |
| livello 2 | 20,68 | 11,44 | 0,87 | **0,57** | 0,42 | 0,75 |
| livello 3 | 31,05 | 15,69 | 0,82 | **0,35** | 0,31 | 0,87 |

Due cose da leggere in questa tabella:

- **La perdita di luma è quella dell'altra immagine**: 0,71 / 0,57 / 0,35 qui contro
  0,73 / 0,58 / 0,35 sull'artwork neon. Una scala di risoluzione fissa degrada la luma allo
  stesso modo su contenuti diversissimi; è la conferma più netta che il modello è giusto.
- **`gC/gY` sale a 0,74–0,87** invece di restare a 0,66. Non è un errore del modello: la
  firma `gC/gY` è un rapporto di rapporti, e questa illustrazione ha già poco dettaglio
  cromatico fine (linee nere, campiture piatte), quindi la croma ha meno da perdere. Il
  numero stabile è la perdita assoluta di luma, non il rapporto.

Sul tratto l'errore percepito è molto più alto a parità di scala: `rY` 31,05 al livello 3
contro 21,11 sull'artwork. Le linee sottili sono il caso peggiore per una scala di
risoluzione, ed è il motivo per cui una compressione "a risoluzione" rovina le illustrazioni
a tratto prima di quanto rovini una foto.

## Perché conta per lossy-layers

Il profilo è quello che un utente vede quando un'immagine passa da un bot o da una chat:
**prima si perde risoluzione, poi si perde qualità**, e la croma si perde sempre prima della
luma. Una valutazione di qualità che confronti solo JPEG a varie `q` sulla stessa dimensione
non copre il caso reale. Se serve un corpus di riferimento, questa scala di tre livelli è un
banco di prova più onesto di un singolo q30.

Nota per l'export: la croma che perde il 35 % in più della luma è esattamente il divario che
`jpeg_quality` non mostra e che un encoder 4:4:4 non pagherebbe. Sui documenti con testo
colorato o neon (come questi) è la differenza più visibile a parità di byte.

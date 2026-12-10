# Ground Orange — MVP statico (HTML + JS)

Sito statico (GitHub Pages friendly) con due pagine:
- `index.html` (pubblica, dati del fondo): Dashboard, Live, Portafoglio (quota fondo), Investitori, Performance (tabella A..I).
  Aprendo `index.html?mb` si viene rimandati a `mb.html`.
- `mb.html` (dati reali): Portafoglio (totali veri e posizioni), Dividendi, Analisi (tu vs FTSE All-World).
  ⚠️ È solo "non linkata": i file JSON che usa sono comunque pubblici come tutto il repository.

## Dati
Modifica `data.json` manualmente.

## Portafoglio (scheda "Portafoglio" e "Live")
- `holdings.json`: posizioni (ticker, conto, quantità, valuta, valore di carico in €, prezzo di riserva).
  Le righe con ticker `CASH` sono la liquidità nei conti (qty = euro): aggiornale quando cambia.
- Google Sheet, scheda `Prezzi`: colonne `Ticker | Prezzo | Chiusura ieri` con `GOOGLEFINANCE`, nella valuta originale.
  Includere la riga `CURRENCY:USDEUR` per il cambio. Il foglio deve essere condiviso "chiunque abbia il link".
- Il sito converte in €, calcola valore, utile, P/L del giorno e quota fondo (`fund_share`).
  Se un ticker non è nel foglio usa `last_price`.

## Storico giornaliero (grafico "Andamento" nella scheda Portafoglio)
- `scripts/snapshot_history.py` calcola il valore del portafoglio (quantità e liquidità di `holdings.json`) alla
  chiusura dell'ultima seduta conclusa, solo con chiusure ufficiali di Yahoo Finance (cambio USD/EUR incluso, mai
  prezzi intraday), e scrive la riga di quella seduta in `history.json`. Seduta conclusa = oggi dopo le 22:30
  italiane, altrimenti il giorno feriale precedente: la data è giusta anche se la GitHub Action parte con ore di ritardo.
- La GitHub Action `.github/workflows/history.yml` è programmata dal lunedì al venerdì alle 21:30 UTC, con un
  secondo tentativo dal martedì al sabato alle 07:17 UTC (08:17 in Italia con l'ora solare, 09:17 con l'ora legale).
  Il tentativo del mattino recupera le sedute mancanti, anche se l'esecuzione serale non è partita o Yahoo non
  aveva ancora pubblicato tutte le chiusure. Il recupero copre gli ultimi 7 giorni; i festivi (nessuna chiusura)
  vengono saltati.
- Il sabato alle 10:43 UTC c'è un controllo extra dei 7 giorni di calendario precedenti (oggi escluso).
  Prova a recuperare le righe mancanti del portafoglio con le quantità attuali, senza riscrivere le righe già
  presenti, e aggiorna VWCE. Dopo aver pubblicato i recuperi, verifica le date nei calendari dei mercati:
  basta un mercato aperto tra quelli del portafoglio per aspettarsi una riga, mentre per VWCE vale Xetra.
  Weekend e festivi di mercato non sono buchi; eventuali chiusure ancora mancanti fanno fallire il controllo
  con le date nei log di GitHub Actions.
- Se meno dell'80% dei titoli ha un prezzo Yahoo, il giorno non viene salvato. Il foglio Google serve solo al valore
  live del sito (differenze minime, soprattutto per il cambio).

## Analisi: tu vs FTSE All-World (mb.html, scheda Analisi)
- `analisi.json`: data di partenza e movimenti, cioè solo soldi che entrano (+) o escono (−) dai conti:
  `{"start": "2026-12-07", "movimenti": [["2026-12-15", 1000], ["2027-03-02", -500]]}`.
  Compravendite, dividendi, tasse e commissioni NON sono movimenti.
- Valore: solo chiusure. `history.json` (chiusura di ogni seduta) e chiusura dell'indice della stessa seduta, fino
  all'ultima data presente in entrambi; niente valori live. Partenza = valore del portafoglio alla data di start.
- TWR giornaliero (movimenti esclusi) e IRR (XIRR, dopo 30 giorni); sotto un anno si mostra il rendimento del periodo.
- Investor gap = IRR − TWR annuo: misura quanto il tempismo dei movimenti ti aiuta (+) o ti costa (−); è zero senza
  movimenti. Effetto timing in € = valore reale − valore se partenza e movimenti fossero cresciuti al tasso costante
  del TWR del periodo.
- Confronto: stessi soldi nelle stesse date nell'ETF VWCE. `scripts/fetch_benchmark.py` scarica lo storico delle
  chiusure ufficiali in `benchmark.json` (sia nella GitHub Action dello storico sia in quella dei dividendi).
  Se un download non contiene alcune chiusure già pubblicate nel sito, lo script le conserva e lo segnala nei log.

## Annate congelate GOaa (mb.html, scheda Analisi)
- All'ultimo giorno feriale dell'anno `snapshot_history.py` congela il portafoglio (titoli + liquidità) alla chiusura
  di quella seduta in `vintages.json` come `GOaa` (es. GO26): stesse quantità per sempre. Se la Action del 31/12
  slitta a gennaio, il recupero delle sedute mancanti congela comunque alla data giusta.
  A mano: `python scripts/snapshot_history.py --freeze` (congela l'ultima seduta conclusa).
- Ogni sera (GitHub Action) ogni titolo dell'annata si rivaluta con i prezzi di Yahoo Finance, indipendenti dal foglio
  Google: valore al congelamento × variazione del prezzo (corretto per split) e, per i titoli in USD, del cambio.
  Funziona anche per titoli poi venduti e tolti dal foglio. Liquidità fissa, dividendi non contati.
  Il valore finisce in `history.json` come `"go": {"GO26": 85123.45}`.
- Titoli senza prezzo Yahoo recente (delisting, fusione, ticker non riconosciuto) restano all'ultimo prezzo noto e
  vengono segnalati sul sito. Per un ticker che Yahoo scrive diversamente, aggiungi `"yahoo": "SIMBOLO"` alla
  posizione in `holdings.json` prima del congelamento.
- Il sito confronta dal giorno del congelamento: portafoglio reale (TWR, movimenti di `analisi.json` esclusi),
  annata ferma e All-World. Differenza reale − fermo = valore aggiunto (o tolto) dalle tue operazioni.

## Dividendi incassati per anno (mb.html, scheda Dividendi)
- `dividendi_storici.json`: totale dei dividendi netti incassati per anno. Aggiornalo a mano.

## Dividendi (mb.html, scheda Dividendi)
- `scripts/fetch_dividends.py` scarica da Yahoo Finance date e importi dei dividendi dei titoli in `holdings.json`
  e scrive `dividends.json`. Lo esegue ogni notte la GitHub Action `.github/workflows/dividends.yml`
  (scheda Actions → "Aggiorna dividendi" → "Run workflow" per lanciarlo a mano).
- Il sito calcola i pagamenti dei prossimi 12 mesi = quantità attuale × dividendo per azione, al netto delle
  aliquote per conto in `holdings.json` (`dividend_tax`).

## Local demo
```bash
python -m http.server 8080
```

## GitHub Pages
Settings → Pages → Deploy from branch → root.

Dopo ogni modifica a `app.js` o `styles.css`, aumenta il parametro `?v=` nei link di `index.html`,
altrimenti i browser (soprattutto da telefono) continuano a usare la versione vecchia in cache.

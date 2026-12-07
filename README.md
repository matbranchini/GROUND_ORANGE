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
- `scripts/snapshot_history.py` calcola il valore del portafoglio (stessi dati e calcoli del sito) e aggiunge una
  riga a `history.json`. Lo esegue dal lunedì al venerdì alle 21:30 UTC la GitHub Action `.github/workflows/history.yml`.
- Se meno dell'80% dei prezzi è live, il giorno non viene salvato.

## Analisi: tu vs FTSE All-World (mb.html, scheda Analisi)
- `analisi.json`: data di partenza e movimenti, cioè solo soldi che entrano (+) o escono (−) dai conti:
  `{"start": "2026-12-07", "movimenti": [["2026-12-15", 1000], ["2027-03-02", -500]]}`.
  Compravendite, dividendi, tasse e commissioni NON sono movimenti.
- Valore: `history.json` (chiusura di ogni sera) + valore live di oggi. Partenza = valore del portafoglio alla data di start.
- TWR giornaliero (movimenti esclusi) e IRR (XIRR, dopo 30 giorni); sotto un anno si mostra il rendimento del periodo.
- Confronto: stessi soldi nelle stesse date nell'ETF VWCE. `scripts/fetch_benchmark.py` scarica lo storico in
  `benchmark.json` (stessa GitHub Action notturna dei dividendi).

## Annate congelate GOaa (mb.html, scheda Analisi)
- All'ultimo giorno feriale dell'anno `snapshot_history.py` congela il portafoglio (titoli + liquidità) in
  `vintages.json` come `GOaa` (es. GO26): stesse quantità per sempre. A mano: `python scripts/snapshot_history.py --freeze`.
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

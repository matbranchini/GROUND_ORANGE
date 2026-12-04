# Ground Orange — MVP statico (HTML + JS)

Sito statico (GitHub Pages friendly) con:
- Dashboard KPI + grafici
- Investitori + contribuzioni
- Performance (tabella A..I)

## Dati
Modifica `data.json` manualmente.

## Portafoglio (scheda "Portafoglio" e "Live")
- `holdings.json`: posizioni (ticker, conto, quantità, valuta, valore di carico in €, prezzo di riserva).
- Google Sheet, scheda `Prezzi`: colonne `Ticker | Prezzo | Chiusura ieri` con `GOOGLEFINANCE`, nella valuta originale.
  Includere la riga `CURRENCY:USDEUR` per il cambio. Il foglio deve essere condiviso "chiunque abbia il link".
- Il sito converte in €, calcola valore, utile, P/L del giorno e quota fondo (`fund_share`).
  Se un ticker non è nel foglio usa `last_price`.

## Local demo
```bash
python -m http.server 8080
```

## GitHub Pages
Settings → Pages → Deploy from branch → root.

Dopo ogni modifica a `app.js` o `styles.css`, aumenta il parametro `?v=` nei link di `index.html`,
altrimenti i browser (soprattutto da telefono) continuano a usare la versione vecchia in cache.

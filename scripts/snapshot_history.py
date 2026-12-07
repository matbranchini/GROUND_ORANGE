"""Salva in history.json il valore del portafoglio di oggi (una riga per giorno di borsa)
e gestisce le annate congelate (vintages.json).

Usa gli stessi dati del sito: posizioni da holdings.json e prezzi dalla scheda "Prezzi" del Google Sheet.
Eseguito ogni sera dalla GitHub Action .github/workflows/history.yml (o a mano: python scripts/snapshot_history.py).

Annate: all'ultima seduta dell'anno il portafoglio (titoli + liquidità) viene congelato come GOaa (es. GO26).
Da lì ogni sera ogni titolo si rivaluta con i prezzi di Yahoo Finance (indipendenti dal foglio Google, quindi
funziona anche per titoli venduti e tolti dal foglio); la liquidità resta fissa; i dividendi non si contano.
Per crearne una a mano: python scripts/snapshot_history.py --freeze
"""
import argparse
import csv
import io
import json
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from fetch_dividends import to_yahoo

ROOT = Path(__file__).resolve().parent.parent
HOLDINGS = ROOT / "holdings.json"
OUTPUT = ROOT / "history.json"
VINTAGES = ROOT / "vintages.json"
YAHOO_FX = "USDEUR=X"
# Prezzo Yahoo più vecchio di così rispetto a oggi = titolo senza quotazione (delisting, fusione...): segnalato sul sito
STALE_DAYS = 7

# Stessi valori di app.js (GOOGLE_SHEET_ID, PRICES_SHEET, FX_TICKER)
SHEET_ID = "1-3VnoZFcq42JWV0uzHbrP-aFe5mr8UfWfXsd6WwgYKE"
PRICES_SHEET = "Prezzi"
FX_TICKER = "CURRENCY:USDEUR"
# Sotto questa quota di prezzi live il dato non è affidabile e non viene salvato
MIN_LIVE_SHARE = 0.8


def parse_number(text: str):
    """Numeri in formato italiano come li restituisce il foglio: '1.234,56' -> 1234.56."""
    clean = (text or "").replace("€", "").replace("$", "").replace("%", "").strip()
    if not clean:
        return None
    try:
        return float(clean.replace(".", "").replace(",", "."))
    except ValueError:
        return None


def fetch_prices() -> dict:
    url = f"https://docs.google.com/spreadsheets/d/{SHEET_ID}/gviz/tq?tqx=out:csv&sheet={PRICES_SHEET}"
    with urllib.request.urlopen(url, timeout=30) as res:
        rows = list(csv.reader(io.StringIO(res.read().decode("utf-8"))))
    prices = {}
    for row in rows[1:]:
        if row and row[0].strip():
            prices[row[0].strip().upper()] = {
                "price": parse_number(row[1]) if len(row) > 1 else None,
                "prev": parse_number(row[2]) if len(row) > 2 else None,
            }
    return prices


def compute(cfg: dict, prices: dict) -> dict:
    """Stessa logica di computePortfolio in app.js: titoli e liquidità separati."""
    fx = (prices.get(FX_TICKER) or {}).get("price") or cfg["usd_eur_fallback"]
    invested = cash = cost = daily = 0.0
    live = 0
    for h in cfg["holdings"]:
        # Liquidità nel conto (ticker CASH): vale sempre 1 € per unità, non ha carico né utile
        if h["ticker"] == "CASH":
            cash += h["qty"]
            live += 1
            continue
        cost += h["cost_eur"]
        p = prices.get(h["ticker"].upper())
        is_live = bool(p and p["price"] is not None)
        rate = 1 if h["currency"] == "EUR" else fx
        price = p["price"] if is_live else h["last_price"]
        invested += h["qty"] * price * rate
        if is_live and p["prev"] is not None:
            daily += (p["price"] - p["prev"]) * h["qty"] * rate
        live += is_live
    # v = totale (titoli + liquidità, usato dall'Analisi), i = solo titoli (grafico Andamento), c = carico titoli
    return {"v": round(invested + cash, 2), "i": round(invested, 2), "c": round(cost, 2), "p": round(daily, 2),
            "live": live, "n": len(cfg["holdings"])}


def last_weekday_of_year(year: int) -> date:
    d = date(year, 12, 31)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def freeze(cfg: dict, prices: dict, day: str) -> dict:
    """Fotografia del portafoglio: valore in € di ogni posizione oggi (prezzi del foglio, come il sito)."""
    fx = (prices.get(FX_TICKER) or {}).get("price") or cfg["usd_eur_fallback"]
    out = []
    for h in cfg["holdings"]:
        row = {k: h[k] for k in ("name", "ticker", "account", "qty", "currency")}
        if h["ticker"] == "CASH":
            row["value_eur"] = round(h["qty"], 2)
        else:
            p = prices.get(h["ticker"].upper())
            price = p["price"] if p and p["price"] is not None else h["last_price"]
            row["value_eur"] = round(h["qty"] * price * (1 if h["currency"] == "EUR" else fx), 2)
            row["yahoo"] = h.get("yahoo") or to_yahoo(h["ticker"])
        out.append(row)
    return {"date": day, "value": round(sum(r["value_eur"] for r in out), 2), "holdings": out}


def yahoo_closes(symbols: set, start: str) -> dict:
    """Chiusure giornaliere Yahoo (corrette per split, non per dividendi) da start a oggi: {simbolo: [(data, close)]}."""
    import yfinance as yf
    out = {}
    for s in sorted(symbols):
        try:
            hist = yf.Ticker(s).history(start=start, interval="1d", auto_adjust=False)
            out[s] = [(d.date().isoformat(), float(c)) for d, c in hist["Close"].items() if c == c and c > 0]
        except Exception as e:  # un titolo senza dati non deve bloccare gli altri
            print(f"Yahoo {s}: {e}")
            out[s] = []
    return out


def close_at(series: list, day: str):
    """Ultima chiusura fino a quel giorno compreso: (data, close) o None."""
    last = None
    for d, c in series:
        if d > day:
            break
        last = (d, c)
    return last


def value_vintages(vintages: dict, today: str) -> dict:
    """Valore di oggi di ogni annata: valore al congelamento × variazione Yahoo del prezzo (e del cambio per i titoli in USD).
    La liquidità resta fissa. Se un titolo non ha più prezzi, vale l'ultima variazione nota e finisce in "stale"."""
    if not vintages:
        return {}
    symbols = {h["yahoo"] for v in vintages.values() for h in v["holdings"] if h.get("yahoo")}
    if any(h["currency"] == "USD" for v in vintages.values() for h in v["holdings"]):
        symbols.add(YAHOO_FX)
    first = min(v["date"] for v in vintages.values())
    closes = yahoo_closes(symbols, (date.fromisoformat(first) - timedelta(days=10)).isoformat())
    stale_limit = (date.fromisoformat(today) - timedelta(days=STALE_DAYS)).isoformat()

    def change(symbol, base_day):
        series = closes.get(symbol) or []
        a, b = close_at(series, base_day), close_at(series, today)
        if not a or not b or b[0] < stale_limit:
            return None, (b[0] if b else None)
        return b[1] / a[1], b[0]

    go = {}
    for name, v in sorted(vintages.items()):
        fx_change = change(YAHOO_FX, v["date"])[0]
        total, stale = 0.0, {}
        for h in v["holdings"]:
            if h["ticker"] == "CASH":
                total += h["value_eur"]
                continue
            ratio, last_day = change(h["yahoo"], v["date"]) if h.get("yahoo") else (None, None)
            if ratio is not None and h["currency"] == "USD":
                ratio = ratio * fx_change if fx_change is not None else None
            if ratio is None:
                ratio = h.get("ratio", 1.0)  # ultima variazione nota (o valore del congelamento)
                stale[h["ticker"]] = h.get("as_of") or last_day or v["date"]
            else:
                h["ratio"], h["as_of"] = round(ratio, 6), last_day
            total += h["value_eur"] * ratio
        v["stale"] = stale
        go[name] = round(total, 2)
    return go


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--freeze", action="store_true", help="congela ora il portafoglio come annata GOaa dell'anno in corso")
    args = ap.parse_args()

    cfg = json.loads(HOLDINGS.read_text(encoding="utf-8"))
    prices = fetch_prices()
    snap = compute(cfg, prices)
    if snap["live"] < MIN_LIVE_SHARE * snap["n"]:
        raise SystemExit(f"Solo {snap['live']}/{snap['n']} prezzi live: storico non aggiornato")

    now = datetime.now(ZoneInfo("Europe/Rome")).date()
    today = now.isoformat()

    # Annate congelate: creazione all'ultima seduta dell'anno (o con --freeze) e valutazione serale
    vintages = json.loads(VINTAGES.read_text(encoding="utf-8")) if VINTAGES.exists() else {}
    name = f"GO{now.year % 100:02d}"
    if name not in vintages and (args.freeze or now == last_weekday_of_year(now.year)):
        vintages[name] = freeze(cfg, prices, today)
        print(f"Creata annata {name} ({today}): {vintages[name]['value']} €")
    go = value_vintages(vintages, today)
    if vintages:
        VINTAGES.write_text(json.dumps(vintages, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")

    history = json.loads(OUTPUT.read_text(encoding="utf-8")) if OUTPUT.exists() else {"items": []}
    # Una sola riga per giorno: se lo script gira più volte nello stesso giorno, vale l'ultima
    items = [i for i in history["items"] if i["d"] != today]
    row = {"d": today, "v": snap["v"], "i": snap["i"], "c": snap["c"], "p": snap["p"]}
    if go:
        row["go"] = go  # valore delle annate congelate (es. {"GO26": 91234.5})
    items.append(row)
    items.sort(key=lambda i: i["d"])
    OUTPUT.write_text(json.dumps({"items": items}, separators=(",", ":")).replace("},{\"d\"", "},\n{\"d\"") + "\n", encoding="utf-8")
    print(f"{today}: totale {snap['v']} €, titoli {snap['i']} €, carico {snap['c']} €, oggi {snap['p']} € ({snap['live']}/{snap['n']} prezzi live)"
          + (f", annate {go}" if go else ""))


if __name__ == "__main__":
    main()

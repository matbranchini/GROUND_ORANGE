"""Salva in history.json il valore del portafoglio di oggi (una riga per giorno di borsa)
e gestisce le annate congelate (vintages.json).

Usa gli stessi dati del sito: posizioni da holdings.json e prezzi dalla scheda "Prezzi" del Google Sheet.
Eseguito ogni sera dalla GitHub Action .github/workflows/history.yml (o a mano: python scripts/snapshot_history.py).

Annate: all'ultima seduta dell'anno il portafoglio (titoli + liquidità) viene congelato come GOaa (es. GO26).
Da lì ogni sera si valuta con le stesse quantità e si sommano i dividendi netti che avrebbe incassato.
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

ROOT = Path(__file__).resolve().parent.parent
HOLDINGS = ROOT / "holdings.json"
OUTPUT = ROOT / "history.json"
VINTAGES = ROOT / "vintages.json"
DIVIDENDS = ROOT / "dividends.json"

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


def freeze(cfg: dict, day: str) -> dict:
    """Fotografia del portafoglio: stesse quantità per sempre, liquidità inclusa."""
    keep = ("name", "ticker", "account", "qty", "currency", "cost_eur", "last_price")
    return {"date": day, "holdings": [{k: h[k] for k in keep} for h in cfg["holdings"]], "dividends": {}}


def accrue_dividends(vintage: dict, cfg: dict, prices: dict, today: str) -> None:
    """Aggiunge all'annata i dividendi netti con stacco dopo la data di congelamento (una volta sola ciascuno)."""
    if not DIVIDENDS.exists():
        return
    items = json.loads(DIVIDENDS.read_text(encoding="utf-8")).get("items", {})
    fx = (prices.get(FX_TICKER) or {}).get("price") or cfg["usd_eur_fallback"]
    taxes = cfg.get("dividend_tax", {})
    for h in vintage["holdings"]:
        item = items.get(h["ticker"])
        if not item or h["ticker"] == "CASH":
            continue
        cur = item.get("currency") or h["currency"]
        rate = 1 if cur == "EUR" else fx if cur == "USD" else None
        if rate is None:
            continue
        for ex_date, amount in item.get("history", []):
            key = f"{h['ticker']}|{h['account']}|{ex_date}"
            if vintage["date"] < ex_date <= today and key not in vintage["dividends"]:
                net = h["qty"] * amount * rate * (1 - taxes.get(h["account"], 0.26))
                vintage["dividends"][key] = round(net, 2)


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
        vintages[name] = freeze(cfg, today)
        print(f"Creata annata {name} ({today})")
    go = {}
    for vname, v in sorted(vintages.items()):
        accrue_dividends(v, cfg, prices, today)
        s = compute({"holdings": v["holdings"], "usd_eur_fallback": cfg["usd_eur_fallback"]}, prices)
        go[vname] = round(s["v"] + sum(v["dividends"].values()), 2)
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

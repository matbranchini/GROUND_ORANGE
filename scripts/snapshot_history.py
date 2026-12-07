"""Salva in history.json il valore del portafoglio di oggi (una riga per giorno di borsa).

Usa gli stessi dati del sito: posizioni da holdings.json e prezzi dalla scheda "Prezzi" del Google Sheet.
Eseguito ogni sera dalla GitHub Action .github/workflows/history.yml (o a mano: python scripts/snapshot_history.py).
"""
import csv
import io
import json
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
HOLDINGS = ROOT / "holdings.json"
OUTPUT = ROOT / "history.json"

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


def main():
    cfg = json.loads(HOLDINGS.read_text(encoding="utf-8"))
    snap = compute(cfg, fetch_prices())
    if snap["live"] < MIN_LIVE_SHARE * snap["n"]:
        raise SystemExit(f"Solo {snap['live']}/{snap['n']} prezzi live: storico non aggiornato")

    today = datetime.now(ZoneInfo("Europe/Rome")).date().isoformat()
    history = json.loads(OUTPUT.read_text(encoding="utf-8")) if OUTPUT.exists() else {"items": []}
    # Una sola riga per giorno: se lo script gira più volte nello stesso giorno, vale l'ultima
    items = [i for i in history["items"] if i["d"] != today]
    items.append({"d": today, "v": snap["v"], "i": snap["i"], "c": snap["c"], "p": snap["p"]})
    items.sort(key=lambda i: i["d"])
    OUTPUT.write_text(json.dumps({"items": items}, separators=(",", ":")).replace("},{", "},\n{") + "\n", encoding="utf-8")
    print(f"{today}: totale {snap['v']} €, titoli {snap['i']} €, carico {snap['c']} €, oggi {snap['p']} € ({snap['live']}/{snap['n']} prezzi live)")


if __name__ == "__main__":
    main()

"""Scarica da Yahoo Finance lo storico dei prezzi dell'ETF di confronto (FTSE All-World) e scrive benchmark.json.

Eseguito dalle GitHub Actions dello storico e dei dividendi (o a mano: python scripts/fetch_benchmark.py).
"""
import json
from datetime import date, datetime
from math import isfinite
from pathlib import Path
from zoneinfo import ZoneInfo

import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "benchmark.json"

# Vanguard FTSE All-World UCITS ETF (Acc), quotato in EUR su Xetra: i dividendi sono già reinvestiti nel prezzo
SYMBOL = "VWCE.DE"
NAME = "FTSE All-World (VWCE)"
START = "2022-12-01"


def main():
    t = yf.Ticker(SYMBOL)
    hist = t.history(start=START, interval="1d", auto_adjust=False)
    closes = {d.date().isoformat(): round(float(c), 4) for d, c in hist["Close"].items() if isfinite(c) and c > 0}
    now = datetime.now(ZoneInfo("Europe/Rome"))
    today = now.date().isoformat()
    if now.hour < 18:  # Xetra chiude alle 17:30: prima la barra di oggi è un prezzo live, non una chiusura
        closes.pop(today, None)
    if len(closes) < 100:
        raise SystemExit(f"Storico {SYMBOL} troppo corto ({len(closes)} giorni): benchmark.json non aggiornato")

    saved = dict(json.loads(OUTPUT.read_text(encoding="utf-8"))["prices"]) if OUTPUT.exists() else {}
    missing = saved.keys() - closes.keys()
    if missing:
        print(f"{SYMBOL}: mantenute {len(missing)} chiusure gia salvate assenti nel download (ultima: {max(missing)})")
    prices = [[d, c] for d, c in sorted((saved | closes).items())]
    data = {"symbol": SYMBOL, "name": NAME, "updated": date.today().isoformat(), "prices": prices}
    OUTPUT.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{SYMBOL}: {len(prices)} prezzi, {prices[0]} -> {prices[-1]}")


if __name__ == "__main__":
    main()

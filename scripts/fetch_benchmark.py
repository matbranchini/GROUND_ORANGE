"""Scarica da Yahoo Finance lo storico dei prezzi dell'ETF di confronto (MSCI World) e scrive benchmark.json.

Eseguito ogni notte dalla GitHub Action .github/workflows/dividends.yml (o a mano: python scripts/fetch_benchmark.py).
"""
import json
from datetime import date
from pathlib import Path

import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "benchmark.json"

# iShares Core MSCI World UCITS ETF (Acc), quotato in EUR su Borsa Italiana: i dividendi sono già reinvestiti nel prezzo
SYMBOL = "SWDA.MI"
NAME = "MSCI World (ETF SWDA)"
START = "2022-12-01"  # un mese prima del primo snapshot in data.json


def main():
    hist = yf.Ticker(SYMBOL).history(start=START, interval="1d", auto_adjust=False)
    prices = [[d.date().isoformat(), round(float(c), 4)] for d, c in hist["Close"].items() if c == c]
    if len(prices) < 100:
        raise SystemExit(f"Storico {SYMBOL} troppo corto ({len(prices)} giorni): benchmark.json non aggiornato")
    data = {"symbol": SYMBOL, "name": NAME, "updated": date.today().isoformat(), "prices": prices}
    OUTPUT.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{SYMBOL}: {len(prices)} prezzi, {prices[0]} -> {prices[-1]}")


if __name__ == "__main__":
    main()

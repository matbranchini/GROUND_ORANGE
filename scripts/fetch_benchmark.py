"""Scarica da Yahoo Finance lo storico dei prezzi dell'ETF di confronto (FTSE All-World) e scrive benchmark.json.

Eseguito ogni notte dalla GitHub Action .github/workflows/dividends.yml (o a mano: python scripts/fetch_benchmark.py).
"""
import json
from datetime import date, datetime, timedelta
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
    closes = {d.date().isoformat(): round(float(c), 4) for d, c in hist["Close"].items() if c == c}
    now = datetime.now(ZoneInfo("Europe/Rome"))
    today = now.date().isoformat()
    if now.hour < 18:  # Xetra chiude alle 17:30: prima la barra di oggi è un prezzo live, non una chiusura
        closes.pop(today, None)
    # La mattina dopo Yahoo lascia a volte vuota la chiusura di ieri: la ricava dall'ultima barra oraria del giorno
    recent = t.history(start=(now.date() - timedelta(days=10)).isoformat(), interval="60m", auto_adjust=False)
    last_hour = {}
    for d, c in recent["Close"].items():
        if c == c:
            last_hour[d.date().isoformat()] = round(float(c), 4)
    for d, c in last_hour.items():
        if d < today:
            closes.setdefault(d, c)
    prices = [[d, c] for d, c in sorted(closes.items())]
    if len(prices) < 100:
        raise SystemExit(f"Storico {SYMBOL} troppo corto ({len(prices)} giorni): benchmark.json non aggiornato")
    data = {"symbol": SYMBOL, "name": NAME, "updated": date.today().isoformat(), "prices": prices}
    OUTPUT.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{SYMBOL}: {len(prices)} prezzi, {prices[0]} -> {prices[-1]}")


if __name__ == "__main__":
    main()

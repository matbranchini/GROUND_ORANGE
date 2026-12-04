"""Scarica da Yahoo Finance le date dei dividendi dei titoli in holdings.json e scrive dividends.json.

Eseguito ogni notte dalla GitHub Action .github/workflows/dividends.yml (o a mano: python scripts/fetch_dividends.py).
"""
import json
import math
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
HOLDINGS = ROOT / "holdings.json"
OUTPUT = ROOT / "dividends.json"

# Prefisso borsa Google Finance -> suffisso Yahoo Finance
EXCHANGE_SUFFIX = {
    "NASDAQ": "", "NYSE": "", "NYSEARCA": "", "NYSEAMERICAN": "",
    "BIT": ".MI", "EPA": ".PA", "ETR": ".DE", "FRA": ".F", "AMS": ".AS", "LON": ".L", "SWX": ".SW",
}


def to_yahoo(ticker: str):
    if ":" not in ticker:
        return None
    exchange, symbol = ticker.split(":", 1)
    suffix = EXCHANGE_SUFFIX.get(exchange.upper())
    return None if suffix is None else symbol.upper() + suffix


def as_date(value):
    """Converte i vari formati restituiti da yfinance (date, datetime, timestamp, epoch) in 'YYYY-MM-DD'."""
    if isinstance(value, (list, tuple)):
        value = value[0] if value else None
    if value is None:
        return None
    if isinstance(value, (int, float)):
        if isinstance(value, float) and math.isnan(value):
            return None
        return datetime.fromtimestamp(value, tz=timezone.utc).date().isoformat()
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if hasattr(value, "date") and callable(value.date):  # pandas.Timestamp
        return value.date().isoformat()
    return None


def num(value):
    try:
        v = float(value)
        return None if math.isnan(v) else v
    except (TypeError, ValueError):
        return None


def fetch(symbol: str) -> dict:
    t = yf.Ticker(symbol)
    out = {"yahoo": symbol}

    try:
        info = t.info or {}
    except Exception:
        info = {}
    out["currency"] = info.get("currency")
    out["ex_date"] = as_date(info.get("exDividendDate"))
    out["pay_date"] = as_date(info.get("dividendDate"))

    try:
        cal = t.calendar or {}
        out["ex_date"] = as_date(cal.get("Ex-Dividend Date")) or out["ex_date"]
        out["pay_date"] = as_date(cal.get("Dividend Date")) or out["pay_date"]
    except Exception:
        pass

    try:
        hist = t.dividends
        if hist is not None and len(hist):
            out["last_amount"] = num(hist.iloc[-1])
            out["last_date"] = as_date(hist.index[-1])
            cutoff = date.today() - timedelta(days=365)
            recent = [(d.date(), float(v)) for d, v in hist.items() if d.date() >= cutoff]
            out["ttm_amount"] = round(sum(v for _, v in recent), 6)
            out["payments_per_year"] = len(recent)
            # Stacchi degli ultimi 12 mesi: il sito li proietta di un anno per stimare i prossimi 12 mesi
            out["history"] = [[d.isoformat(), round(v, 6)] for d, v in recent]
    except Exception:
        pass

    # Senza una data futura ma con uno storico regolare, stima il prossimo stacco dall'ultimo
    today = date.today().isoformat()
    if (not out.get("ex_date") or out["ex_date"] < today) and out.get("payments_per_year") and out.get("last_date"):
        step = timedelta(days=round(365 / out["payments_per_year"]))
        nxt = date.fromisoformat(out["last_date"]) + step
        while nxt.isoformat() < today:
            nxt += step
        out["ex_date_estimated"] = nxt.isoformat()

    return {k: v for k, v in out.items() if v is not None}


def main():
    holdings = json.loads(HOLDINGS.read_text(encoding="utf-8"))["holdings"]
    items = {}
    for h in holdings:
        ticker = h["ticker"]
        symbol = to_yahoo(ticker)
        if not symbol or ticker in items:
            continue
        try:
            items[ticker] = fetch(symbol)
            print(f"{ticker:16} {symbol:12} {items[ticker]}")
        except Exception as e:  # un titolo che fallisce non deve bloccare gli altri
            print(f"{ticker:16} {symbol:12} ERRORE {e}")
    # Se Yahoo non ha risposto per nessun titolo, non sovrascrivere i dati buoni del giorno prima
    if not any(len(v) > 1 for v in items.values()):
        raise SystemExit("Nessun dato ricevuto da Yahoo Finance: dividends.json non aggiornato")
    OUTPUT.write_text(
        json.dumps({"updated": date.today().isoformat(), "items": items}, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()

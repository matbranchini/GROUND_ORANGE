"""Salva in history.json il valore del portafoglio alla chiusura dell'ultima seduta conclusa e gestisce le
annate congelate (vintages.json).

Prezzi: solo chiusure ufficiali giornaliere di Yahoo Finance (corrette per split), mai prezzi intraday. Così la
riga ha sempre la data della seduta e il prezzo di chiusura giusto, a qualunque ora parta la GitHub Action (spesso
parte con ore di ritardo). Il foglio Google resta solo per il valore live del sito.
Seduta conclusa = oggi se sono passate le 22:30 italiane (dopo la chiusura di Wall Street), altrimenti il giorno
feriale precedente. Se un titolo ha scambiato nella seduta ma Yahoo non ne ha ancora pubblicato la chiusura (succede
ai titoli europei la mattina dopo), la seduta non viene salvata e la riprova la run successiva. Sedute mancanti
negli ultimi 7 giorni vengono recuperate; i giorni in cui nessun titolo ha una chiusura (festivi) vengono saltati.
Eseguito ogni sera da .github/workflows/history.yml (o a mano: python scripts/snapshot_history.py).

Annate: alla seduta dell'ultimo giorno feriale dell'anno il portafoglio (titoli + liquidità) viene congelato come
GOaa (es. GO26). Da lì ogni titolo si rivaluta con le chiusure Yahoo (anche se poi lo vendi), la liquidità resta
fissa, i dividendi non si contano. Per crearne una a mano: python scripts/snapshot_history.py --freeze
Per ricostruire sedute passate (con le quantità attuali): python scripts/snapshot_history.py --backfill 2026-11-26
"""
import argparse
import json
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from fetch_dividends import to_yahoo

ROOT = Path(__file__).resolve().parent.parent
HOLDINGS = ROOT / "holdings.json"
OUTPUT = ROOT / "history.json"
VINTAGES = ROOT / "vintages.json"
YAHOO_FX = "USDEUR=X"
SESSION_DONE = (22, 30)  # ora italiana dopo cui la seduta di oggi è chiusa ovunque
BACKFILL_DAYS = 7
# Prezzo Yahoo più vecchio di così rispetto alla seduta = titolo senza quotazione (delisting, fusione...)
STALE_DAYS = 7
# Sotto questa quota di titoli con prezzo il dato non è affidabile e non viene salvato
MIN_PRICED_SHARE = 0.8


def yahoo_symbol(h: dict):
    return h.get("yahoo") or to_yahoo(h["ticker"])


def yahoo_closes(symbols: set, start: str, check_from: str):
    """Chiusure ufficiali giornaliere Yahoo (corrette per split, non per dividendi) da start a oggi.
    Ritorna ({simbolo: [(data, close)]}, {simbolo: {date in attesa}}): una data è in attesa se da check_from il titolo
    ha barre orarie quel giorno ma Yahoo non ne ha ancora pubblicato la chiusura (titoli europei la mattina dopo)."""
    import yfinance as yf
    out, pending = {}, {}
    for s in sorted(symbols):
        try:
            t = yf.Ticker(s)
            hist = t.history(start=start, interval="1d", auto_adjust=False)
            daily = {d.date().isoformat(): float(c) for d, c in hist["Close"].items() if c == c and c > 0}
            hourly = t.history(start=check_from, interval="60m", auto_adjust=False)
            last_close = max(daily, default="")
            # Solo dopo l'ultima chiusura pubblicata: un buco in mezzo è un dato mancante di Yahoo, non un'attesa
            pending[s] = {d.date().isoformat() for d, c in hourly["Close"].items()
                          if c == c and c > 0 and d.date().isoformat() > last_close}
            out[s] = sorted(daily.items())
        except Exception as e:  # un titolo senza dati non deve bloccare gli altri
            print(f"Yahoo {s}: {e}")
            out[s], pending[s] = [], set()
    return out, pending


def close_at(series: list, day: str):
    """Ultima chiusura fino a quel giorno compreso: (data, close) o None."""
    last = None
    for d, c in series:
        if d > day:
            break
        last = (d, c)
    return last


def weekdays_between(start: date, end: date) -> list:
    """Giorni feriali in (start, end]."""
    out, d = [], start + timedelta(days=1)
    while d <= end:
        if d.weekday() < 5:
            out.append(d)
        d += timedelta(days=1)
    return out


def last_session(now: datetime) -> date:
    d = now.date()
    if d.weekday() < 5 and (now.hour, now.minute) >= SESSION_DONE:
        return d
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def last_weekday_of_year(year: int) -> date:
    d = date(year, 12, 31)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def value_on(holdings: list, closes: dict, day: str):
    """Valore in € alla chiusura del giorno: (titoli, liquidità, titoli con prezzo, titoli totali, prezzi del giorno)."""
    fx = close_at(closes.get(YAHOO_FX, []), day)
    invested = cash = 0.0
    priced = n = fresh = 0
    stale_limit = (date.fromisoformat(day) - timedelta(days=STALE_DAYS)).isoformat()
    for h in holdings:
        if h["ticker"] == "CASH":
            cash += h["qty"]
            continue
        n += 1
        c = close_at(closes.get(yahoo_symbol(h) or "", []), day)
        rate = 1 if h["currency"] == "EUR" else (fx[1] if fx else None)
        if c and c[0] >= stale_limit and rate:
            invested += h["qty"] * c[1] * rate
            priced += 1
            fresh += c[0] == day
        else:  # nessun prezzo recente: prezzo di riserva di holdings.json
            invested += h["qty"] * h["last_price"] * (rate or 1)
    return invested, cash, priced, n, fresh


def freeze(holdings: list, closes: dict, day: str) -> dict:
    """Fotografia del portafoglio alla chiusura del giorno: valore in € di ogni posizione."""
    out = []
    for h in holdings:
        row = {k: h[k] for k in ("name", "ticker", "account", "qty", "currency")}
        if h["ticker"] != "CASH":
            row["yahoo"] = yahoo_symbol(h)
        inv, cash, *_ = value_on([h], closes, day)
        row["value_eur"] = round(inv + cash, 2)
        out.append(row)
    return {"date": day, "value": round(sum(r["value_eur"] for r in out), 2), "holdings": out}


def value_vintage(v: dict, closes: dict, day: str) -> float:
    """Valore dell'annata: valore al congelamento × variazione Yahoo del prezzo (e del cambio per i titoli in USD).
    La liquidità resta fissa. Se un titolo non ha più prezzi, vale l'ultima variazione nota e finisce in "stale"."""
    stale_limit = (date.fromisoformat(day) - timedelta(days=STALE_DAYS)).isoformat()

    def change(symbol):
        series = closes.get(symbol) or []
        a, b = close_at(series, v["date"]), close_at(series, day)
        if not a or not b or b[0] < stale_limit:
            return None, (b[0] if b else None)
        return b[1] / a[1], b[0]

    fx_change = change(YAHOO_FX)[0]
    total, stale = 0.0, {}
    for h in v["holdings"]:
        if h["ticker"] == "CASH":
            total += h["value_eur"]
            continue
        ratio, last_day = change(h["yahoo"]) if h.get("yahoo") else (None, None)
        if ratio is not None and h["currency"] == "USD":
            ratio = ratio * fx_change if fx_change is not None else None
        if ratio is None:
            ratio = h.get("ratio", 1.0)  # ultima variazione nota (o valore del congelamento)
            stale[h["ticker"]] = h.get("as_of") or last_day or v["date"]
        else:
            h["ratio"], h["as_of"] = round(ratio, 6), last_day
        total += h["value_eur"] * ratio
    v["stale"] = stale
    return round(total, 2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--freeze", action="store_true", help="congela l'ultima seduta come annata GOaa del suo anno")
    ap.add_argument("--backfill", metavar="AAAA-MM-GG", help="ricostruisce le sedute mancanti da questa data (quantità attuali)")
    args = ap.parse_args()

    cfg = json.loads(HOLDINGS.read_text(encoding="utf-8"))
    holdings = cfg["holdings"]
    history = json.loads(OUTPUT.read_text(encoding="utf-8")) if OUTPUT.exists() else {"items": []}
    vintages = json.loads(VINTAGES.read_text(encoding="utf-8")) if VINTAGES.exists() else {}

    session = last_session(datetime.now(ZoneInfo("Europe/Rome")))
    done = {i["d"] for i in history["items"]}
    # Tutte le sedute mancanti della finestra (anche quelle rimandate perché la chiusura non era ancora pubblicata)
    window = weekdays_between(session - timedelta(days=BACKFILL_DAYS), session) if done else []
    missing = {d.isoformat() for d in window} - done
    days = sorted({d for d in missing if d > min(done)} | {session.isoformat()})
    if args.backfill:  # solo le sedute passate mancanti, con le quantità attuali; le righe già salvate restano come sono
        start = date.fromisoformat(args.backfill) - timedelta(days=1)
        days = sorted(d.isoformat() for d in weekdays_between(start, session) if d.isoformat() not in done)
        if not days:
            print("Nessuna seduta mancante da ricostruire")
            return

    symbols = {s for h in holdings if h["ticker"] != "CASH" and (s := yahoo_symbol(h))}
    symbols |= {h["yahoo"] for v in vintages.values() for h in v["holdings"] if h.get("yahoo")}
    symbols.add(YAHOO_FX)
    first = min([days[0]] + [v["date"] for v in vintages.values()])
    closes, pending = yahoo_closes(symbols, (date.fromisoformat(first) - timedelta(days=14)).isoformat(), days[0])

    items = {i["d"]: i for i in history["items"]}
    for day in days:
        waiting = sorted(s for s, p in pending.items() if day in p)
        if waiting:
            print(f"{day}: chiusura ufficiale non ancora pubblicata per {', '.join(waiting)}, rimandato alla prossima run")
            continue
        invested, cash, priced, n, fresh = value_on(holdings, closes, day)
        d = date.fromisoformat(day)
        name = f"GO{d.year % 100:02d}"
        # Il congelamento avviene anche se l'ultimo giorno dell'anno è festivo ovunque (vale l'ultima chiusura)
        if name not in vintages and (d == last_weekday_of_year(d.year) or (args.freeze and day == days[-1])):
            vintages[name] = freeze(holdings, closes, day)
            print(f"Creata annata {name} ({day}): {vintages[name]['value']} €")
        if not fresh:
            print(f"{day}: nessuna chiusura (festivo), saltato")
            continue
        if priced < MIN_PRICED_SHARE * n:
            raise SystemExit(f"{day}: solo {priced}/{n} titoli con prezzo Yahoo, storico non aggiornato")
        prev_day = (d - timedelta(days=1)).isoformat()
        prev_inv = value_on(holdings, closes, prev_day)[0]
        cost = sum(h["cost_eur"] for h in holdings if h["ticker"] != "CASH")
        go = {vn: value_vintage(v, closes, day) for vn, v in sorted(vintages.items()) if v["date"] <= day}

        # v = totale (titoli + liquidità, usato dall'Analisi), i = solo titoli (grafico Andamento),
        # c = carico titoli, p = variazione dei titoli rispetto alla seduta precedente
        row = {"d": day, "v": round(invested + cash, 2), "i": round(invested, 2), "c": round(cost, 2),
               "p": round(invested - prev_inv, 2)}
        if go:
            row["go"] = go
        items[day] = row
        print(f"{day}: totale {row['v']} €, titoli {row['i']} €, carico {row['c']} €, giorno {row['p']} € "
              f"({priced}/{n} prezzi, {fresh} chiusi oggi)" + (f", annate {go}" if go else ""))

    if vintages:
        VINTAGES.write_text(json.dumps(vintages, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    rows = [items[k] for k in sorted(items)]
    OUTPUT.write_text(json.dumps({"items": rows}, separators=(",", ":")).replace("},{\"d\"", "},\n{\"d\"") + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

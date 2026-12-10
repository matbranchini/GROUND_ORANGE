import json
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from exchange_calendars import get_calendar

ROOT = Path(__file__).resolve().parent.parent
PORTFOLIO_EXCHANGES = {
    "AMS": "XAMS",
    "BIT": "XMIL",
    "EPA": "XPAR",
    "ETR": "XETR",
    "NASDAQ": "XNYS",
    "NYSE": "XNYS",
}


def closing_dates(exchange: str, start: date, end: date) -> set[str]:
    sessions = get_calendar(exchange).sessions_in_range(start.isoformat(), end.isoformat())
    return {session.date().isoformat() for session in sessions}


def missing_closes(today: date, tickers: list[str], history: set[str], benchmark: set[str]) -> dict[str, list[str]]:
    start, end = today - timedelta(days=7), today - timedelta(days=1)
    exchanges = {ticker.split(":")[0] for ticker in tickers if ticker != "CASH"}
    if unknown := exchanges - PORTFOLIO_EXCHANGES.keys():
        raise SystemExit(f"Calendario di mercato non configurato per: {', '.join(sorted(unknown))}")
    xetra = closing_dates("XETR", start, end)
    portfolio = set().union(
        *(xetra if calendar == "XETR" else closing_dates(calendar, start, end)
          for calendar in {PORTFOLIO_EXCHANGES[exchange] for exchange in exchanges})
    )
    return {"Portafoglio": sorted(portfolio - history), "VWCE": sorted(xetra - benchmark)}


def main():
    def load(filename):
        return json.loads((ROOT / filename).read_text(encoding="utf-8"))

    missing = missing_closes(
        datetime.now(ZoneInfo("Europe/Rome")).date(),
        [row["ticker"] for row in load("holdings.json")["holdings"]],
        {row["d"] for row in load("history.json")["items"]},
        {day for day, _ in load("benchmark.json")["prices"]},
    )
    for series, days in missing.items():
        print(f"{series}: " + (f"chiusure mancanti: {', '.join(days)}" if days else "nessuna chiusura mancante"))
    if any(missing.values()):
        raise SystemExit("Verifica settimanale: restano chiusure mancanti dopo il tentativo di recupero.")


if __name__ == "__main__":
    main()

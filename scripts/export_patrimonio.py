"""Esporta in patrimonio.json la tabella mensile del patrimonio dai fogli anno (2020, 2021, ...) di My_future_is_now.xlsx.

Esporta SOLO: mese, realtà, visione, risparmio, plusvalenze, dividendi. Gli altri fogli (stipendio, mutuo, ...)
e le tabelle sotto quella mensile non vengono letti.

Uso (dal PC, dopo aver aggiornato l'Excel):
    python scripts/export_patrimonio.py              # aggiorna patrimonio.json
    python scripts/export_patrimonio.py --publish    # aggiorna, fa commit e push
Percorso del file: argomento --file oppure variabile d'ambiente PATRIMONIO_XLSX.
"""
import argparse
import json
import os
import re
import subprocess
from datetime import date
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "patrimonio.json"
DEFAULT_FILE = Path.home() / "OneDrive - Amadeus Workplace" / "Desktop" / "Change" / "My_future_is_now.xlsx"

MONTHS = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
          "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"]
# Colonna -> intestazione nel foglio (confronto senza maiuscole/spazi; per i dividendi la prima che inizia così)
COLUMNS = {"real": "realta", "vision": "visione", "saving": "risparmio", "gains": "plusvalenze", "div": "dividendi"}


def number(v):
    return round(float(v), 2) if isinstance(v, (int, float)) else None


def find_columns(header):
    names = [str(h or "").strip().lower() for h in header]
    cols = {}
    for key, wanted in COLUMNS.items():
        for i, n in enumerate(names):
            if n == wanted or (key == "div" and n.startswith(wanted) and n.split()[0] in ("dividendi", "dividendi/cedole")):
                cols[key] = i
                break
    # Dividendi francesi in una colonna separata (es. foglio 2026): vanno sommati ai dividendi
    for i, n in enumerate(names):
        if n.startswith("dividendi fran"):
            cols["div_fr"] = i
            break
    return cols


def read_year(ws, year):
    rows = ws.iter_rows(values_only=True)
    cols = find_columns(next(rows))
    out = []
    # Solo la prima tabella del foglio: si ferma alla prima riga che non è un mese
    for row in rows:
        month = str(row[0] or "").strip().lower()
        if month not in MONTHS:
            break
        real = number(row[cols["real"]]) if "real" in cols else None
        if real is None:
            continue
        item = {"m": f"{year}-{MONTHS.index(month) + 1:02d}", "real": real}
        for key in ("vision", "saving", "gains", "div"):
            v = number(row[cols[key]]) if key in cols and cols[key] < len(row) else None
            if v is not None:
                item[key] = v
        fr = number(row[cols["div_fr"]]) if "div_fr" in cols and cols["div_fr"] < len(row) else None
        if fr:
            item["div"] = round(item.get("div", 0) + fr, 2)
        out.append(item)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", default=os.environ.get("PATRIMONIO_XLSX", str(DEFAULT_FILE)))
    ap.add_argument("--publish", action="store_true", help="fa commit e push di patrimonio.json")
    args = ap.parse_args()

    wb = openpyxl.load_workbook(args.file, data_only=True, read_only=True)
    months = []
    for name in wb.sheetnames:
        if re.fullmatch(r"20\d\d", name.strip()):
            months += read_year(wb[name], int(name))
    if not months:
        raise SystemExit("Nessun dato trovato nei fogli anno")
    months.sort(key=lambda m: m["m"])

    OUTPUT.write_text(
        json.dumps({"updated": date.today().isoformat(), "months": months}, separators=(",", ":")).replace("},{", "},\n{") + "\n",
        encoding="utf-8",
    )
    print(f"patrimonio.json: {len(months)} mesi, {months[0]['m']} -> {months[-1]['m']} (ultimo valore {months[-1]['real']} €)")

    if args.publish:
        subprocess.run(["git", "add", "patrimonio.json"], cwd=ROOT, check=True)
        if subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=ROOT).returncode == 0:
            print("Nessuna modifica da pubblicare")
            return
        subprocess.run(["git", "commit", "-m", "Aggiorna patrimonio"], cwd=ROOT, check=True)
        subprocess.run(["git", "pull", "--rebase"], cwd=ROOT, check=True)
        subprocess.run(["git", "push"], cwd=ROOT, check=True)
        print("Pubblicato")


if __name__ == "__main__":
    main()

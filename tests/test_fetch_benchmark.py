import json
import sys
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {"yfinance": Mock()}):
    from scripts import fetch_benchmark


class FetchBenchmarkTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.output = Path(directory) / "benchmark.json"
        self.enterContext(patch.object(fetch_benchmark, "OUTPUT", self.output))
        self.enterContext(patch.object(fetch_benchmark, "ZoneInfo"))
        clock = self.enterContext(patch.object(fetch_benchmark, "datetime"))
        clock.now.return_value = datetime(2026, 12, 10, 9)
        self.download = self.enterContext(patch.object(fetch_benchmark.yf, "Ticker"))
        self.closes = {
            datetime(2025, 1, 1) + timedelta(days=i): 150.0 for i in range(100)
        }

    def run_download(self, closes):
        self.download.return_value.history.return_value = {"Close": closes}
        fetch_benchmark.main()
        return dict(json.loads(self.output.read_text(encoding="utf-8"))["prices"])

    def test_preserves_published_close_when_download_ends_earlier(self):
        self.output.write_text('{"prices":[["2026-12-09",167.18]]}', encoding="utf-8")
        result = self.run_download(self.closes)
        self.assertEqual(result["2026-12-09"], 167.18)
        self.assertEqual(max(result), "2026-12-09")

    def test_accepts_valid_updates_but_not_invalid_or_intraday_prices(self):
        self.output.write_text(
            '{"prices":[["2026-12-07",165.0],["2026-12-08",166.04]]}', encoding="utf-8"
        )
        result = self.run_download(self.closes | {
            datetime(2026, 12, 7): 165.5,
            datetime(2026, 12, 8): float("inf"),
            datetime(2026, 12, 9): 167.18,
            datetime(2026, 12, 10): 168.0,
        })
        self.assertEqual(result["2026-12-07"], 165.5)
        self.assertEqual(result["2026-12-08"], 166.04)
        self.assertEqual(result["2026-12-09"], 167.18)
        self.assertNotIn("2026-12-10", result)

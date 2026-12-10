import unittest
from datetime import date

from scripts.check_weekly_closes import missing_closes


class CheckWeeklyClosesTest(unittest.TestCase):
    def test_reports_sessions_missing_from_both_series_with_market_holidays(self):
        # Xetra is closed on Christmas Eve, but the US market has a short session.
        missing = missing_closes(
            date(2026, 12, 26),
            ["NASDAQ:AMD", "ETR:IFX", "CASH"],
            {"2026-12-21", "2026-12-22"},
            {"2026-12-21", "2026-12-22"},
        )
        self.assertEqual(missing, {
            "Portafoglio": ["2026-12-23", "2026-12-24"],
            "VWCE": ["2026-12-23"],
        })

    def test_includes_day_minus_seven_and_excludes_today(self):
        present = {"2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09"}
        result = missing_closes(date(2026, 12, 10), ["ETR:IFX"], present, present)
        self.assertEqual(result, {"Portafoglio": ["2026-12-03"], "VWCE": ["2026-12-03"]})

    def test_unknown_exchange_does_not_pass_silently(self):
        with self.assertRaisesRegex(SystemExit, "UNKNOWN"):
            missing_closes(date(2026, 12, 12), ["UNKNOWN:ABC"], set(), set())

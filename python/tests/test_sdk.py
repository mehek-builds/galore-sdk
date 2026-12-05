"""Run with GALORE_BASE_URL pointing at a local copy of the practice API, or unset for production."""
import subprocess
import sys
import unittest

from galore_sdk import Galore, GaloreError, make_rules


class SdkTest(unittest.TestCase):
    def setUp(self):
        self.galore = Galore()

    def test_example_is_allowed(self):
        start = self.galore.example_rules()
        result = self.galore.check(start["rules"], start["order"])
        self.assertTrue(result["practice"])
        self.assertEqual(result["decision"], "allowed")

    def test_wrong_symbol_is_stopped(self):
        rules = make_rules(agents=["bot"], instruments=["msft"], max_order_usd=2000, max_daily_usd=5000, max_quantity=10)
        order = {"eventId": "e1", "agent": "bot", "instrument": "AAPL", "side": "buy", "quantity": 1, "limitPrice": 190, "timeInForce": "day"}
        result = self.galore.check(rules, order)
        self.assertEqual(result["decision"], "stopped")
        self.assertEqual([c["rule"] for c in result["checks"] if not c["passed"]], ["instrument_allowed"])

    def test_bad_input_names_field(self):
        start = self.galore.example_rules()
        order = dict(start["order"], side="short")
        with self.assertRaises(GaloreError) as caught:
            self.galore.check(start["rules"], order)
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.field, "order.side")

    def test_cli(self):
        done = subprocess.run([sys.executable, "-m", "galore_sdk.cli", "check", "--symbol", "AAPL", "--qty", "2", "--price", "190"], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(done.stdout.startswith("ALLOWED"))


if __name__ == "__main__":
    unittest.main()

"""Property tests for the Python client. Needs hypothesis (pip install hypothesis)."""

import json
import math
import subprocess
import sys
import unittest

from galore_sdk import Galore, GaloreError, make_order, make_rules

try:
    from hypothesis import given, settings, strategies as st
except ImportError:  # the publish workflow runs unittest without the extra
    given = settings = st = None


def hyp(*strategies, examples=30):
    """Apply hypothesis when it is installed, and skip the test when it is not."""
    def decorate(fn):
        if given is None:
            return unittest.skip("hypothesis is not installed")(lambda self: None)
        return settings(max_examples=examples, deadline=None)(given(*strategies)(fn))
    return decorate


class Properties(unittest.TestCase):
    def test_non_finite_numbers_are_refused_before_any_network(self):
        for bad in (math.nan, math.inf, -math.inf):
            with self.assertRaises(GaloreError):
                make_rules(agents=["a"], instruments=["A"], max_order_usd=bad, max_daily_usd=1, max_quantity=1)
            with self.assertRaises(GaloreError):
                make_order(instrument="A", side="buy", quantity=1, limit_price=bad)
            with self.assertRaises(GaloreError) as caught:
                Galore(base_url="http://127.0.0.1:9", timeout=0.2).check("a", {"maxOrderUsd": bad}, {"limitPrice": 1})
            self.assertIn("finite", str(caught.exception))
            self.assertNotIn("Could not reach", str(caught.exception))


if st is not None:
    class ShapeProperties(unittest.TestCase):
        @hyp(
            st.floats(min_value=1e-6, max_value=1e6, allow_nan=False, allow_infinity=False),
            st.floats(min_value=1e-6, max_value=1e6, allow_nan=False, allow_infinity=False),
            st.from_regex(r"[a-z0-9]{1,12}", fullmatch=True),
            st.from_regex(r"[A-Za-z]{1,8}", fullmatch=True),
            examples=30,
        )
        def test_finite_orders_keep_their_shape(self, quantity, price, event_id, symbol):
            order = make_order(instrument=symbol, side="buy", quantity=quantity, limit_price=price, event_id=event_id)
            encoded = json.loads(json.dumps(order))
            self.assertEqual(encoded["instrument"], symbol.upper())
            self.assertEqual(encoded["eventId"], event_id)
            self.assertEqual(encoded["orderType"], "limit")
            self.assertEqual(encoded["quantity"], quantity)
            self.assertEqual(encoded["limitPrice"], price)
            self.assertNotIn(None, encoded.values())
            rules = make_rules(agents=["bot"], instruments=[symbol], max_order_usd=price, max_daily_usd=price * 2, max_quantity=quantity)
            dumped = json.loads(json.dumps(rules))
            self.assertEqual(dumped["instruments"], [symbol.upper()])
            self.assertTrue(math.isfinite(dumped["expiresAt"]))
            self.assertEqual(dumped["disclosure"], rules["disclosure"])
            self.assertGreater(dumped["maxOrderUsd"], 0)

        @hyp(st.sampled_from(["nan", "NaN", "inf", "Infinity", "-1", "0", "nope", ""]), examples=8)
        def test_cli_bad_numbers_exit_2(self, bad):
            done = subprocess.run(
                [sys.executable, "-m", "galore_sdk.cli", "check", "--symbol", "AAPL", "--qty", bad, "--price", "1"],
                capture_output=True, text=True,
            )
            self.assertEqual(done.returncode, 2, done.stderr)
            self.assertNotIn("Traceback", done.stderr)


if __name__ == "__main__":
    unittest.main()

import unittest

from galore_sdk import GaloreError, make_order
from galore_sdk.client import DISCLOSURE


class MarketOrderTests(unittest.TestCase):
    def test_limit_order_shape_unchanged(self):
        order = make_order(instrument="aapl", side="buy", quantity=2, limit_price=190, event_id="e1")
        self.assertEqual(list(order), ["eventId", "connectionId", "instrument", "side", "quantity", "limitPrice", "orderType", "timeInForce", "validUntil"])
        self.assertEqual(order["orderType"], "limit")
        self.assertEqual(order["limitPrice"], 190)

    def test_no_limit_price_is_a_market_order(self):
        order = make_order(instrument="aapl", side="buy", quantity=2)
        self.assertEqual(order["orderType"], "market")
        self.assertNotIn("limitPrice", order)

    def test_dollar_orders(self):
        order = make_order(instrument="aapl", side="buy", notional_usd=500)
        self.assertEqual(order["notionalUsd"], 500)
        self.assertNotIn("quantity", order)
        self.assertEqual(make_order(instrument="aapl", side="sell", notional_usd=500, limit_price=190)["orderType"], "limit")

    def test_refuses_bad_orders(self):
        bad = [
            {},
            {"quantity": 1, "notional_usd": 100},
            {"quantity": 1, "order_type": "limit"},
            {"quantity": 1, "limit_price": 190, "order_type": "market"},
            {"quantity": 1, "order_type": "stop"},
            {"notional_usd": float("nan")},
            {"quantity": 1, "limit_price": None},
        ]
        for extra in bad:
            with self.subTest(extra=extra), self.assertRaises(GaloreError):
                make_order(instrument="aapl", side="buy", **extra)

    def test_disclosure_is_live_text(self):
        self.assertIn("Every order goes to the broker with a price cap", DISCLOSURE)


if __name__ == "__main__":
    unittest.main()

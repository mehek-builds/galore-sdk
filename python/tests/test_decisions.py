import unittest

from galore_sdk import GaloreError, decision_of, is_allowed, order_if_allowed


class DecisionTest(unittest.TestCase):
    def test_only_allowed_may_send(self):
        self.assertTrue(is_allowed(decision_of("allowed")))
        self.assertFalse(is_allowed(decision_of("stopped")))
        self.assertFalse(is_allowed(decision_of("signed_in")))
        self.assertIsNone(decision_of("unknown"))
        self.assertEqual(order_if_allowed(decision_of("allowed"), lambda: "sent"), "sent")
        with self.assertRaises(GaloreError):
            order_if_allowed(decision_of("stopped"), lambda: "sent")
        with self.assertRaises(GaloreError):
            order_if_allowed(None, lambda: "sent")


if __name__ == "__main__":
    unittest.main()

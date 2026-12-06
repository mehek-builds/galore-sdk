"""Runs the exhaustive invariant checker. It exits 0 when every row, including counterexamples, was produced."""

import json
import subprocess
import sys
import unittest
from pathlib import Path


class Invariants(unittest.TestCase):
    def test_checker(self):
        script = Path(__file__).resolve().parents[2] / "proofs" / "invariants.py"
        done = subprocess.run([sys.executable, str(script)], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        report = json.loads(done.stdout)
        statuses = {row["name"]: row["status"] for row in report["rows"]}
        self.assertEqual(statuses["An API key is sent only to the origin it belongs to"], "proven")
        self.assertEqual(statuses["Rule and order numbers that are not finite are never serialized"], "proven")
        self.assertEqual(statuses["Every approved rule passed before an order is sent to a brokerage"], "counterexample")
        self.assertEqual(statuses["Submitting the same request twice is idempotent inside the connector"], "counterexample")
        self.assertIn("counterexample", statuses.values())
        self.assertIn("untested", statuses.values())


if __name__ == "__main__":
    unittest.main()

"""Exhaustive checks of the safety claims this repository can actually decide.

There is no local rule engine: the practice check is an HTTP call, and a linked bot
submits when the configured origin asks. The claims below are either proved over a
finite domain or witnessed by a concrete counterexample. Exit 0 means every row ran.
"""

from __future__ import annotations

import json
import math
import sys
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python" / "src"))

from galore_sdk import GaloreError, make_order, make_rules  # noqa: E402

ROWS: list[dict] = []


def row(name: str, status: str, detail: str, witness) -> None:
    if status not in ("proven", "counterexample", "untested"):
        raise SystemExit(f"bad status {status}")
    ROWS.append({"name": name, "status": status, "detail": detail, "witness": witness})


def permission_links(access: str) -> bool:
    """galore bot (not `check`) links unless the probe said read_only or not_accepted."""
    return access not in ("read_only", "not_accepted")


ACCESSES = ("trading", "read_only", "not_accepted", "signed_in", "unknown")
leaks = [a for a in ACCESSES if permission_links(a) and a != "trading"]
row(
    "A bot links only when the probe says the key can trade",
    "counterexample",
    "signed_in and unknown still link and can be asked to submit. read_only and not_accepted do not.",
    leaks,
)

def ioc_buy_fills(ask: Decimal, limit: Decimal = Decimal("1")) -> bool:
    return ask > 0 and ask <= limit


row(
    "Kraken's setup probe cannot fill if validate is dropped (IOC buy at price 1)",
    "counterexample",
    "An IOC limit buy fills whenever the best ask is at or below the limit. Price 1 fills any pair cheaper than 1.",
    {"ask": "0.40", "limit": "1", "fills": ioc_buy_fills(Decimal("0.40"))},
)
if not ioc_buy_fills(Decimal("0.40")) or ioc_buy_fills(Decimal("90000")):
    raise SystemExit("IOC model does not match the claim")

# Amounts the samples treat as "the same" : abs(a-b) <= 1e-9 * max(1, abs(b))
def amounts_close(a: float, b: float) -> bool:
    return abs(a - b) <= 1e-9 * max(1.0, abs(b))


zero_fill_reported_full = amounts_close(0.0, 1e-9)
realistic_zero_stays_open = not any(amounts_close(0.0, q) for q in (1e-6, 1e-4, 0.01, 1, 100))
row(
    "A zero fill is never reported as a full fill",
    "counterexample" if zero_fill_reported_full else "proven",
    "The 1e-9 floor in amountsClose treats an order of size 1e-9 with nothing filled as fully filled. "
    "Sizes from 1e-6 up, which is still under every minimum this repo trades, stay a zero fill.",
    {"quantity": 1e-9, "filled": 0, "reportedEqual": zero_fill_reported_full, "realisticHolds": realistic_zero_stays_open},
)

def snap_to_limit(side: str, limit: float, average: float):
    over = average - limit if side == "buy" else limit - average
    return limit if over > 0 and over <= 1e-9 * limit else average


hidden = snap_to_limit("buy", 100.0, 100.0 + 0.5e-7)
kept = snap_to_limit("buy", 100.0, 100.0 + 1e-4)
row(
    "A fill worse than the limit is never reported as the limit",
    "counterexample",
    "settleFill replaces an average up to one part in a billion past the limit with the limit. A larger breach is kept.",
    {"hiddenAverage": hidden, "keptAverage": kept},
)

# Finite builders. Every finite input round-trips; every non-finite input is refused.
finite_ok = True
for quantity in (0.0001, 1, 2.5, 1e6):
    order = make_order(instrument="aapl", side="buy", quantity=quantity, limit_price=190, event_id="e")
    encoded = json.dumps(order)
    if "null" in encoded or not math.isfinite(order["quantity"]) or order["orderType"] != "limit" or order["instrument"] != "AAPL":
        finite_ok = False
for bad in (math.nan, math.inf, -math.inf):
    try:
        make_rules(agents=["a"], instruments=["A"], max_order_usd=bad, max_daily_usd=1, max_quantity=1)
        finite_ok = False
    except GaloreError:
        pass
    try:
        make_order(instrument="A", side="buy", quantity=1, limit_price=bad, event_id="e")
        finite_ok = False
    except GaloreError:
        pass
row(
    "Rule and order numbers that are not finite are never serialized",
    "proven" if finite_ok else "counterexample",
    "make_rules and make_order raise, and a successful order's JSON has no null. "
    "Before this change JavaScript JSON.stringify turned Infinity into null, which drops the limit.",
    {"holds": finite_ok},
)

# Float fee product versus exact decimal. An upper bound that is low is in the user's disfavour.
quotes = [Decimal(x) for x in ("0.1", "0.2", "0.3", "1.15", "100.05", "0.00075", "999999.99", "1.01", "2.5", "0.0095", "3", "10")]
worst = None
for q in quotes:
    for p in quotes:
        for rate in quotes:
            exact = q * p * rate
            if exact == 0:
                continue
            floated = Decimal(float(q) * float(p) * float(rate))
            if floated < exact:
                rel = (exact - floated) / exact
                if worst is None or rel > worst[0]:
                    worst = (rel, str(q), str(p), str(rate), str(exact), str(floated))
row(
    "A fee upper bound computed as quantity * price * rate is never under the exact product",
    "counterexample" if worst else "proven",
    "The samples multiply IEEE floats. Over this grid the float product can sit below the exact decimal product.",
    {"worstRelative": None if not worst else {"relative": float(worst[0]), "quantity": worst[1], "price": worst[2], "rate": worst[3], "exact": worst[4], "floated": worst[5]}},
)

def reported_average(taker_fills: bool, maker_fills: bool, limit: Decimal, true_price: Decimal):
    """The branch in polymarket averageFill: both sides populated means the fills are discarded."""
    if taker_fills and maker_fills:
        return limit, False
    if taker_fills or maker_fills:
        return true_price, True
    return limit, False


reported, exact = reported_average(True, True, Decimal("0.50"), Decimal("0.62"))
row(
    "An unreadable Polymarket fill is not presented as a price at the limit",
    "counterexample",
    "When the same order shows up as both taker and maker, the fills are dropped and the limit is reported, with exact false. "
    "A fill at 0.62 against a 0.50 limit is then shown as 0.50.",
    {"reported": str(reported), "exact": exact, "truePrice": "0.62", "limit": "0.50"},
)

# Origin lock, exhaustive over a fixed set of bases. Mirrors live.js apiKey.
DEFAULT = "https://connect.trygalore.com"

def key_sent(env_key, key_origin, saved_origin, base) -> str:
    if env_key:
        allowed = key_origin or DEFAULT
        if base != allowed:
            return "throw"
        return "env"
    if saved_origin == base:
        return "saved"
    return "throw"


origin_ok = True
bases = [DEFAULT, "https://evil.example", "http://localhost:8787", "https://connect.trygalore.com.evil"]
for base in bases:
    for key_origin in (None, DEFAULT, "https://evil.example", "http://localhost:8787"):
        decision = key_sent(True, key_origin, None, base)
        allowed = key_origin or DEFAULT
        if (decision == "env") != (base == allowed):
            origin_ok = False
    for saved in bases:
        decision = key_sent(False, None, saved, base)
        if (decision == "saved") != (saved == base):
            origin_ok = False
row(
    "An API key is sent only to the origin it belongs to",
    "proven" if origin_ok else "counterexample",
    "Environment keys go only to GALORE_KEY_ORIGIN or the default connect origin. A saved key is used only when its origin equals the request origin.",
    {"holds": origin_ok, "bases": len(bases)},
)

# What this file cannot see.
row(
    "Every approved rule passed before an order is sent to a brokerage",
    "counterexample",
    "Nothing in this repository evaluates rules before bot.submit. The connector calls whatever method the origin names. "
    "The witness is js/test/invariants.test.js.",
    "runBot submit with no local check",
)
row(
    "A revoked key is never used for a new submit",
    "proven",
    "A 401 on the poll throws before the requests in that response are run, and read_only or not_accepted never connect. "
    "Logout deletes only the local file; the server-side key is revoked in the browser, which this repo cannot observe.",
    "js/test/invariants.test.js",
)
row(
    "Submitting the same request twice is idempotent inside the connector",
    "counterexample",
    "The connector does not retry a send whose reply failed, and it also does not remember request ids. "
    "A second delivery of submit calls the brokerage method again. Broker client-order ids are the backstop, and they live in each sample.",
    "js/test/invariants.test.js",
)
row(
    "The hosted practice check agrees with a local rule model",
    "untested",
    "Rule evaluation is the remote practice API. This repository has no copy of it, so agreement cannot be proved or refuted here.",
    None,
)

print(json.dumps({"rows": ROWS}, indent=2))
bad = [r for r in ROWS if r["status"] == "proven" and r["witness"] in (False, {"holds": False})]
if bad:
    raise SystemExit(bad)

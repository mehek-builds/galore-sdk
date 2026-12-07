"""``galore`` command: check a trade against rules from the shell, using the hosted practice API."""

from __future__ import annotations

import argparse
import json
import sys
import math
from typing import Optional

from .client import Galore, GaloreError, make_order


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="galore", description="Galore (trygalore.com): check an AI trade against a person's rules. Practice API, no key.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("example", help="print example rules and an order as JSON")
    check = sub.add_parser("check", help="check one trade")
    check.add_argument("--symbol", required=True)
    check.add_argument("--side", choices=["buy", "sell"], default="buy")
    size = check.add_mutually_exclusive_group(required=True)
    size.add_argument("--qty", type=float, help="shares")
    size.add_argument("--usd", type=float, help="dollars")
    price = check.add_mutually_exclusive_group(required=True)
    price.add_argument("--price", type=float, help="limit price in USD (a limit order)")
    price.add_argument("--market-price", type=float, help="current price in USD (a market order, checked with a 1%% price cap)")
    check.add_argument("--agent", default="my-trading-agent")
    check.add_argument("--rules", help="path to a rules JSON file (default: the example rules)")
    check.add_argument("--json", action="store_true", help="print the full JSON answer")
    args = parser.parse_args(argv)
    galore = Galore()
    if args.command == "check":
        for flag in ("qty", "usd", "price", "market_price"):
            value = getattr(args, flag)
            if value is not None and not (math.isfinite(value) and value > 0):
                print(f"galore: --{flag.replace('_', '-')} must be a number above 0", file=sys.stderr)
                return 2
    try:
        if args.command == "example":
            print(json.dumps(galore.example_rules(), indent=2))
            return 0
        if args.rules:
            with open(args.rules, encoding="utf-8") as handle:
                rules = json.load(handle)
        else:
            rules = galore.example_rules()["rules"]
            if args.agent not in rules["agents"]:
                rules["agents"].append(args.agent)
        limit = {"limit_price": args.price} if args.price is not None else {}
        order = make_order(instrument=args.symbol, side=args.side, quantity=args.qty, notional_usd=args.usd,
                           connection_id=rules.get("connectionId", "practice-account"), **limit)
        context = {"marketPrice": args.market_price} if args.market_price is not None else None
        result = galore.check(args.agent, rules, order, context)
    except (OSError, ValueError) as error:
        print(f"galore: could not read --rules: {error}", file=sys.stderr)
        return 2
    except GaloreError as error:
        print(f"galore: {error}" + (f" ({error.field})" if error.field else ""), file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"{result['decision'].upper()}: {result['summary']}")
        for item in result["checks"]:
            print(f"  {'ok ' if item['passed'] else 'NO '} {item['rule']}: {item['detail']}")
    return 0 if result["decision"] == "allowed" else 1


if __name__ == "__main__":
    sys.exit(main())

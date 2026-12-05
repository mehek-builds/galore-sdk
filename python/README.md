# galore-sdk

Galore checks every trade an AI sends against rules a person approved once, before the trade reaches their brokerage (Alpaca, Robinhood, Interactive Brokers, Kalshi, Polymarket). It never picks trades, holds money or gives advice.

> This is **Galore from [trygalore.com](https://trygalore.com)**, the AI trade-check service. It is not the GaLore PyTorch optimizer (`galore-torch`) or the `galore` spectroscopy package.

The SDK talks to Galore's **hosted practice API**: no key, no account, nothing saved. It uses the same rule and order fields as the live connector, so code you write here moves to real trades unchanged.

```bash
pip install galore-sdk
```

```python
from galore_sdk import Galore, make_rules

galore = Galore()                     # hosted practice API, no key

rules = make_rules(
    agents=["my-trading-agent"],
    instruments=["AAPL", "MSFT"],
    max_order_usd=2000,
    max_daily_usd=5000,
    max_quantity=10,
)
order = {
    "eventId": "trade-0001",          # one stable id per trade; reuse it only to retry it
    "agent": "my-trading-agent",
    "instrument": "AAPL",
    "side": "buy",
    "quantity": 2,
    "limitPrice": 190,
    "timeInForce": "day",
}

result = galore.check(rules, order)
print(result["decision"])             # allowed | stopped | held | needs_person
for check in result["checks"]:
    print(check["rule"], check["passed"], check["detail"])
```

Command line: `galore check --symbol AAPL --qty 2 --price 190`.

Errors raise `galore_sdk.GaloreError` with `.status`, `.code` and `.field` (the bad input). Python 3.9+, no dependencies.

## What comes back

- `decision`: `allowed` (every rule passed), `stopped` (a rule failed; the trade never reaches the brokerage), `held` (this `eventId` was already sent; read its status, never resend), `needs_person` (above `confirmAboveUsd`; the person confirms in their own browser).
- `summary`: one plain line. `checks`: every rule with `passed` and `detail`. `practice`: always `true` here.

Rule fields: `agents`, `instruments`, `sides`, `timeInForce`, `maxQuantity`, `maxOrderUsd`, `maxDailySubmittedUsd`, `maxOrdersPerDay`, `expiresAt` (ms); optional `confirmAboveUsd`, `maxPositionUsd`. Optional `context`: `ordersToday`, `submittedTodayUsd`, `positionUsd`, `availableQuantity`, `recentEventIds`.

## Real trades

Add `https://connect.trygalore.com/mcp` to your AI as an MCP connector and sign in with a Galore account ($19 a month, Night Stop included). The person approves the rules in their own browser; the same fields work there (`set_rules`, then `send_trade`).

Docs: https://trygalore.com/developers/sandbox · Source: https://github.com/mehek-builds/galore-sdk · License: MIT

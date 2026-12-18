# Galore SDK for Python (galore-sdk): AI trading guardrails API

Galore checks every trade an AI sends against rules a person approved once, before the trade reaches their brokerage (Alpaca, Robinhood, Interactive Brokers, Kalshi, Polymarket). It never picks trades, holds money or gives advice.

> This is **Galore from [trygalore.com](https://trygalore.com)**, the AI trade-check service. It is not the GaLore PyTorch optimizer (`galore-torch`) or the `galore` spectroscopy package.

The SDK talks to Galore's **hosted practice API**: no key, no account, nothing saved. `rules` and `order` match the live `draft_existing_permissions` (`permissions`) and `submit_existing_order` (`order`) schemas, so the same objects work there; the extra `agent` argument names the AI (live, its sign-in does).

```bash
pip install galore-sdk
```

```python
from galore_sdk import Galore, make_order, make_rules

galore = Galore()                     # hosted practice API, no key

rules = make_rules(
    agents=["my-trading-agent"],
    instruments=["AAPL", "MSFT"],
    max_order_usd=2000,
    max_daily_usd=5000,
    max_quantity=10,
)
order = make_order(instrument="AAPL", side="buy", quantity=2, limit_price=190)
# make_order gives a fresh eventId; reuse an order's eventId only to retry that same trade.
# A market order in dollars: leave out limit_price, size it with notional_usd, and on the practice API pass the
# current price as context (live, Galore reads the brokerage's quote):
#   galore.check("my-trading-agent", rules, make_order(instrument="AAPL", side="buy", notional_usd=500), {"marketPrice": 190})

result = galore.check("my-trading-agent", rules, order)
print(result["decision"])             # allowed | stopped | held | needs_person
for check in result["checks"]:
    print(check["rule"], check["passed"], check["detail"])
```

Command line: `galore check --symbol AAPL --qty 2 --price 190` (a limit order) or `galore check --symbol AAPL --usd 500 --market-price 190` (a market order in dollars).

Errors raise `galore_sdk.GaloreError` with `.status`, `.code` and `.field` (the bad input). Python 3.9+, no dependencies.

## What comes back

- `decision`: `allowed` (every rule passed), `stopped` (a rule failed; the trade never reaches the brokerage), `held` (this `eventId` was already sent; read its status, never resend), `needs_person` (above `confirmAboveUsd`; the person confirms in their own browser).
- `summary`: one plain line. `checks`: every rule with `passed` and `detail`. `practice`: always `true` here.

Rule fields (live `permissions` shape): `connectionId`, `agents`, `instruments`, `sides`, `timeInForce`, `maxQuantity`, `maxOrderUsd`, `maxDailySubmittedUsd`, `maxOrdersPerDay`, `maxSnapshotAgeMs`, `expiresAt` (ms), `disclosure`; optional `confirmAboveUsd`, `maxPositionUsd`. Live-only fields that need brokerage data are accepted and listed in `notChecked`. Optional `context`: `ordersToday`, `submittedTodayUsd`, `positionUsd`, `availableQuantity`, `recentEventIds`.

## Real trades

Add `https://connect.trygalore.com/mcp` to your AI as an MCP connector and sign in with a Galore account (1,000 free credits every month, no card required). The person approves the rules in their own browser; the same rules and order objects work there (`galore_connection` for the real `connectionId`, `draft_existing_permissions` with the rules as `permissions`, then `submit_existing_order`).

## Pricing

The no-key practice API, SDKs and agent skill are free. Live work uses Galore credits, with no percentage of trades.

| Plan | Credits | Price |
|---|---|---|
| Free | 1,000 every month | $0, no card required |
| Pay as you go | 1,000 free every month, plus prepaid | $2 per 1,000 prepaid credits |
| Starter | 20,000 every month | $30/month |
| Pro | 100,000 every month | $90/month |
| Growth | 500,000 every month | $350/month |
| Scale | 1,000,000 every month | $650/month |
| Enterprise | Custom | Contact sales |

All free, subscription, referral, card bonus, promotional and starter credits expire at calendar month-end, UTC. Only prepaid credits carry over and do not expire. Expiring credits are spent first. Free refills on the 1st have no lifetime cap.

A billable trade check, Night Stop protection-night or hosted practice run starts at 1 credit. Recorded running costs add 50 credits per $0.01 of AI cost and 25 per $0.01 of attributed Cloudflare cost, rounded up per charge. Retries of the same action are free. Sells, closes and stopping protections remain available on an empty balance. The no-key practice API is separate from hosted market-replay runs.

Current pricing: https://trygalore.com/pricing. Business and app pricing: https://trygalore.com/contact.

Docs: https://trygalore.com/developers/sandbox · Source: https://github.com/mehek-builds/galore-sdk · License: MIT

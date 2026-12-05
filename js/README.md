# galore-sdk

Galore checks every trade an AI sends against rules a person approved once, before the trade reaches their brokerage (Alpaca, Robinhood, Interactive Brokers, Kalshi, Polymarket). It never picks trades, holds money or gives advice.

> This is **Galore from [trygalore.com](https://trygalore.com)**, the AI trade-check service. It is not the GaLore PyTorch optimizer (`galore-torch`) or the `galore` spectroscopy package.

The SDK talks to Galore's **hosted practice API**: no key, no account, nothing saved. `rules` and `order` match the live `draft_existing_permissions` (`permissions`) and `submit_existing_order` (`order`) schemas, so the same objects work there; the extra `agent` argument names the AI (live, its sign-in does).

```bash
npm install galore-sdk
```

```js
import { Galore, makeOrder, makeRules } from 'galore-sdk';

const galore = new Galore();          // hosted practice API, no key

const rules = makeRules({
  agents: ['my-trading-agent'],
  instruments: ['AAPL', 'MSFT'],
  maxOrderUsd: 2000,
  maxDailyUsd: 5000,
  maxQuantity: 10,
});

// makeOrder gives a fresh eventId; reuse an order's eventId only to retry that same trade.
const order = makeOrder({ instrument: 'AAPL', side: 'buy', quantity: 2, limitPrice: 190 });
const result = await galore.check('my-trading-agent', rules, order);

console.log(result.decision);         // allowed | stopped | held | needs_person
for (const check of result.checks) console.log(check.rule, check.passed, check.detail);
```

Command line: `npx galore-sdk check --symbol AAPL --qty 2 --price 190`.

Errors throw `GaloreError` with `.status`, `.code` and `.field` (the bad input). Node.js 18+, browsers and edge runtimes. No dependencies; TypeScript types included.

## What comes back

- `decision`: `allowed` (every rule passed), `stopped` (a rule failed; the trade never reaches the brokerage), `held` (this `eventId` was already sent; read its status, never resend), `needs_person` (above `confirmAboveUsd`; the person confirms in their own browser).
- `summary`: one plain line. `checks`: every rule with `passed` and `detail`. `practice`: always `true` here.

Rule fields (live `permissions` shape): `connectionId`, `agents`, `instruments`, `sides`, `timeInForce`, `maxQuantity`, `maxOrderUsd`, `maxDailySubmittedUsd`, `maxOrdersPerDay`, `maxSnapshotAgeMs`, `expiresAt` (ms), `disclosure`; optional `confirmAboveUsd`, `maxPositionUsd`. Live-only fields that need brokerage data are accepted and listed in `notChecked`. Optional `context`: `ordersToday`, `submittedTodayUsd`, `positionUsd`, `availableQuantity`, `recentEventIds`.

## Real trades

Add `https://connect.trygalore.com/mcp` to your AI as an MCP connector and sign in with a Galore account ($19 a month, Night Stop included). The person approves the rules in their own browser; the same rules and order objects work there (`galore_connection` for the real `connectionId`, `draft_existing_permissions` with the rules as `permissions`, then `submit_existing_order`).

Docs: https://trygalore.com/developers/sandbox · Source: https://github.com/mehek-builds/galore-sdk · License: MIT

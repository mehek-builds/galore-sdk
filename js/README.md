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

// A market order in dollars: leave out limitPrice, size it with notionalUsd. Live, Galore prices it from the
// brokerage's quote; on the practice API, pass the current price so it can be checked (with a 1% price cap).
const market = makeOrder({ instrument: 'AAPL', side: 'buy', notionalUsd: 500 });
await galore.check('my-trading-agent', rules, market, { marketPrice: 190 });

console.log(result.decision);         // allowed | stopped | held | needs_person
for (const check of result.checks) console.log(check.rule, check.passed, check.detail);
```

## Command line

The package installs a `galore` command (also `galore-sdk`).

```bash
npx galore-sdk check --symbol AAPL --qty 2 --price 190           # practice API, no key: a limit order
npx galore-sdk check --symbol AAPL --usd 500 --market-price 190   # a market order in dollars

npx galore-sdk login       # your live account: approve a new API key in your browser (self-serve, no sales call)
npx galore-sdk whoami      # which Galore account the key belongs to
npx galore-sdk tools       # tools the key can call
npx galore-sdk call galore_connection '{"connection_source":"galore_attached"}'
npx galore-sdk openapi     # the live API's OpenAPI description
npx galore-sdk logout      # forget the saved key; revoke keys at connect.trygalore.com/connect
```

`login` saves the key to `$XDG_CONFIG_HOME/galore/credentials.json` (default `~/.config/galore`) with file mode 600 and never prints it; `GALORE_API_KEY` overrides it and is only sent to connect.trygalore.com (or `GALORE_KEY_ORIGIN`). Live exit codes: `0` done, `1` error, `2` the tool refused (HTTP 422, reason on stderr), `3` rate limited (the message says how long to wait). Practice `check` exits `0` allowed, `1` not allowed, `2` bad input.

Errors throw `GaloreError` with `.status`, `.code` and `.field` (the bad input). Node.js 18+, browsers and edge runtimes. No dependencies; TypeScript types included.

## What comes back

- `decision`: `allowed` (every rule passed), `stopped` (a rule failed; the trade never reaches the brokerage), `held` (this `eventId` was already sent; read its status, never resend), `needs_person` (above `confirmAboveUsd`; the person confirms in their own browser).
- `summary`: one plain line. `checks`: every rule with `passed` and `detail`. `practice`: always `true` here.

Rule fields (live `permissions` shape): `connectionId`, `agents`, `instruments`, `sides`, `timeInForce`, `maxQuantity`, `maxOrderUsd`, `maxDailySubmittedUsd`, `maxOrdersPerDay`, `maxSnapshotAgeMs`, `expiresAt` (ms), `disclosure`; optional `confirmAboveUsd`, `maxPositionUsd`. Live-only fields that need brokerage data are accepted and listed in `notChecked`. Optional `context`: `ordersToday`, `submittedTodayUsd`, `positionUsd`, `availableQuantity`, `recentEventIds`.

## Your own trading bot

Your bot keeps its broker keys; Galore checks each trade first. Copy your broker's sample from [bots/](https://github.com/mehek-builds/galore-sdk/tree/main/bots), then:

```bash
npx -y github:mehek-builds/galore-sdk bot check ./schwab.mjs   # can the key trade? nothing is sent
npx -y github:mehek-builds/galore-sdk bot ./schwab.mjs         # link it; keep the window open
```

## Real trades

Add `https://connect.trygalore.com/mcp` to your AI as an MCP connector and sign in with a Galore account ($19 a month, Night Stop included). The person approves the rules in their own browser; the same rules and order objects work there (`galore_connection` for the real `connectionId`, `draft_existing_permissions` with the rules as `permissions`, then `submit_existing_order`).

Docs: https://trygalore.com/developers/sandbox · Source: https://github.com/mehek-builds/galore-sdk · License: MIT

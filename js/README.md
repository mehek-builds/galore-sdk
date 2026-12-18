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
npx -y galore-sdk bot check ./schwab.mjs   # can the key trade? nothing is sent
npx -y galore-sdk bot ./schwab.mjs         # link it; keep the window open
```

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

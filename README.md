# Galore SDKs and agent skill: AI trading guardrails API

Galore checks every trade an AI sends against rules a person approved once, before the trade reaches their brokerage (Alpaca, Robinhood, Interactive Brokers, Kalshi, Polymarket). It never picks trades, holds money or gives advice.

> This is **Galore from [trygalore.com](https://trygalore.com)**, the AI trade-check service. Docs: [trygalore.com/sdk](https://trygalore.com/sdk). It is not the GaLore PyTorch optimizer (`galore-torch`) or the `galore` spectroscopy package.

The SDK talks to Galore's **hosted practice API**: no key, no account, nothing saved. `rules` and `order` match the live `draft_existing_permissions` (`permissions`) and `submit_existing_order` (`order`) schemas, so the same objects work there; the extra `agent` argument names the AI (live, its sign-in does).

| | Install | Source |
| --- | --- | --- |
| Python | `pip install galore-sdk` | [python/](python/) |
| JavaScript / TypeScript | `npm install galore-sdk` | [js/](js/) |
| CLI | `npx galore-sdk check ...` (practice), `npx galore-sdk login`, `tools`, `call`, `bot` (live account) | [js/src/cli.js](js/src/cli.js), [js/src/live.js](js/src/live.js) |
| Agent skill | `npx skills add mehek-builds/galore-sdk` | [skills/galore/SKILL.md](skills/galore/SKILL.md) |

## Quick start (no key)

```bash
curl -s https://trygalore.com/api/sandbox/example-rules
```

```python
from galore_sdk import Galore

galore = Galore()
start = galore.example_rules()
result = galore.check(start["agent"], start["rules"], start["order"])
print(result["decision"], result["summary"])   # allowed | stopped | held | needs_person
```

```js
import { Galore } from 'galore-sdk';

const galore = new Galore();
const { agent, rules, order } = await galore.exampleRules();
console.log((await galore.check(agent, rules, order)).decision);
```

## Real trades

Add `https://connect.trygalore.com/mcp` to your AI as an MCP connector and sign in with a Galore account. The person approves the rules once, in their own browser. Every trade is then checked before it reaches the brokerage.

## Your own trading bot

Your bot keeps its broker keys; Galore checks each trade first. Samples for Schwab, Webull, Kraken, Coinbase and more: [bots/](bots/).

```bash
npx -y galore-sdk bot ./schwab.mjs
```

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

## Docs

- [Practice API and SDKs](https://trygalore.com/developers/sandbox) · [OpenAPI](https://trygalore.com/api/sandbox/openapi.json) · [Developer docs](https://trygalore.com/developers) · [llms.txt](https://trygalore.com/llms.txt)

## Tests

```bash
cd js && npm test                              # against production
cd python && PYTHONPATH=src python3 -m unittest discover -s tests
```

Set `GALORE_BASE_URL` to test against another copy of the practice API.

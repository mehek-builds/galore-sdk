# Link your trading bot to Galore

Your bot keeps its broker keys. Galore checks every trade against the limits you approved before your bot sends it.

## One prompt

Paste this into an AI app that works on your computer (Claude Code, Codex, Cursor), with your broker's file name:

> Connect my Charles Schwab account to Galore. Run `npx -y galore-sdk bot ./schwab.mjs` and keep it running in the background. It opens a private page where I type my Charles Schwab keys, never in this chat. When it says Linked, set trading rules for Charles Schwab in Galore so I can approve them.

The private page shows where to find each key at your broker. Keys are saved on your computer only. Run in a terminal instead, the same command asks in the terminal.

Live trades need a Galore membership. Make a separate broker key for Galore with trading rights and no withdrawal rights.
Polymarket and Hyperliquid samples also need `npm install viem`. MetaTrader 5 needs `mt5_bridge.py` running beside your terminal (`pip install -r requirements.txt`).

## Brokers

Fractional quantities are always allowed, for every broker and asset type. Galore never refuses an order because its
quantity isn't a whole number: if a broker can't split a share or contract, the broker refuses the order itself and
its own message is passed back.

| File | Broker | Settings in your bot's environment | Setup check | Orders |
| --- | --- | --- | --- | --- |
| `binance.mjs` | Binance (binance.com spot) | `BINANCE_API_KEY`, `BINANCE_API_SECRET`, optional `BINANCE_DOLLAR_STABLECOINS` | Reads the key's trading permission. Binance.US has no such endpoint, so there the answer is unclear. | GTC or IOC; Binance's test-order endpoint checks each order. Id `gl-` + 32 hex as `newClientOrderId`. |
| `bybit.mjs` | Bybit (spot, Unified account) | `BYBIT_API_KEY`, `BYBIT_API_SECRET`, optional `BYBIT_BASE`, `BYBIT_DOLLAR_STABLECOINS` | Reads read-only and the key's trade rights. | GTC or IOC, no borrowing. No check-only endpoint for spot: Galore applies Bybit's minimum value and size rules. Id as `orderLinkId`. |
| `okx.mjs` | OKX (cash spot) | `OKX_API_KEY`, `OKX_API_SECRET`, `OKX_PASSPHRASE`, optional `OKX_BASE`, `OKX_DOLLAR_STABLECOINS` | Reads the key's `trade` permission. | GTC or IOC; Spot or Futures account mode only. No check-only endpoint for cash spot. Id as `clOrdId`. |
| `coinbase.mjs` | Coinbase Advanced Trade (USD products) | `COINBASE_KEY_NAME`, `COINBASE_PRIVATE_KEY` (ECDSA key, PEM) | Reads `can_trade`. | GTC or IOC; Coinbase's preview checks each order. Id as `client_order_id` (UUID form). |
| `bitget.mjs` | Bitget (spot) | `BITGET_API_KEY`, `BITGET_API_SECRET`, `BITGET_PASSPHRASE`, `BITGET_SYMBOL`, optional `BITGET_DOLLAR_STABLECOINS` | Cancels a random client id that can't exist. | GTC or IOC. No check-only endpoint: Galore applies Bitget's minimum value. Id as `clientOid`. |
| `kraken.mjs` | Kraken (spot, USD pairs) | `KRAKEN_API_KEY`, `KRAKEN_API_SECRET`, optional `KRAKEN_PAIR` | A validate-only order: checked, never placed. | GTC or IOC; Kraken validates each order. Id as `cl_ord_id`. |
| `robinhood-crypto.mjs` | Robinhood crypto | `ROBINHOOD_API_KEY`, `ROBINHOOD_PRIVATE_KEY` | Sign-in and account status. Robinhood doesn't say whether a key may trade. | GTC through the fee-tier (v2) endpoints. No check-only endpoint. The fee bound never goes below 0.95%. Id as `client_order_id` (UUID form). |
| `tastytrade.mjs` | tastytrade (US stocks, fractional quantities allowed) | `TASTYTRADE_CLIENT_SECRET`, `TASTYTRADE_REFRESH_TOKEN`, `TASTYTRADE_ACCOUNT` | Account flags, then cancels the largest order id. | tastytrade's dry run checks each order and gives the fees. Id as `external-identifier`. |
| `tradovate.mjs` | Tradovate, NinjaTrader (futures) | `TRADOVATE_ACCESS_TOKEN`, `TRADOVATE_ACCOUNT_ID`, optional `TRADOVATE_VENUE=NinjaTrader` | Account flags, then cancels an id far above any real one. | Limit price is dollars per contract; the full contract value must be in cash (no leverage); sells only close longs. `/order/dryrun` checks each order. Id as `clOrdId`. No bid or ask (quotes are WebSocket only): a sell more than 10% below the position's previous price is refused. Buying power is cash less the full value of everything held, open losses and working buys. |
| `schwab.mjs` | Charles Schwab | `SCHWAB_CLIENT_ID`, `SCHWAB_CLIENT_SECRET`, `SCHWAB_REFRESH_TOKEN`, `SCHWAB_ACCOUNT_NUMBER` | Sign-in and the closing-only flag. Never cancels. | Reads the account and quote and runs Schwab's preview, then stops: **never sends**. Schwab's API has no field for Galore's id, so a lost answer couldn't be found without risking a second order. |
| `ibkr.mjs` | Interactive Brokers (US stocks, fractional quantities allowed) | `IBKR_ACCOUNT_ID`, `GALORE_BOT_ENV`, optional `IBKR_GATEWAY` | The gateway's sign-in. Never sends a cancel (id -1 cancels everything there). | DAY, GTC or IOC, regular hours; IBKR's what-if checks each order. A confirmation question is never answered, so that order is refused. Id as `cOID`. |
| `oanda.mjs` | OANDA (USD accounts, `*_USD` instruments) | `OANDA_TOKEN`, `OANDA_ACCOUNT_ID`, `OANDA_ALLOW_NON_USD_EXPOSURE=1` (to trade) | Currency and margin. | GTC, IOC or FOK, no leverage; sells only reduce a long. EUR_USD, gold or index CFDs are not dollar holdings, so trading needs the opt-in. No check-only endpoint. Id as `clientExtensions.id`. Don't use an account linked to MT4. |
| `webull.mjs` | Webull (US; HK refused) | `WEBULL_APP_KEY`, `WEBULL_APP_SECRET`, `WEBULL_ACCOUNT_ID` (to trade), optional `WEBULL_REGION=hk` | Sign-in only. | US stocks, fractional quantities allowed, DAY or GTC, regular hours; Webull's preview checks each order and its fees. Id as `client_order_id`. HK accounts are in HKD and are refused. |
| `polymarket.mjs` | Polymarket (CLOB outcomes) | `POLYMARKET_ADDRESS`, `POLYMARKET_API_KEY`, `POLYMARKET_SECRET`, `POLYMARKET_PASSPHRASE`; to trade `POLYMARKET_PRIVATE_KEY`, `POLYMARKET_SIGNATURE_TYPE`, `POLYMARKET_FUNDER` (types 1-2), `POLYMARKET_PUSD_AS_USD=1`, optional `POLYMARKET_JOURNAL` | That the credential is accepted (every credential can trade). | GTC. Orders have no client id field: the signed order's hash is journaled to disk before the one send and looked up by it. No check-only endpoint. |
| `hyperliquid.mjs` | Hyperliquid (perpetuals) | `HYPERLIQUID_USER`, `HYPERLIQUID_SIGNER`; to trade `HYPERLIQUID_AGENT_KEY`, `HYPERLIQUID_USDC_AS_USD=1` | That the agent wallet is approved and not expired. | GTC or IOC; sells only close longs; each order carries `expiresAfter`. No check-only endpoint. Id as `cloid`. |
| `mt5.mjs` | MetaTrader 5 (USD netting accounts) | `GATE_MT5_ACCOUNT`, `GATE_MT5_BRIDGE_TOKEN`, `GATE_MT5_COMMISSION_PER_LOT_USD`, `GATE_MT5_SERVER_UTC_OFFSET_MINUTES`, optional `GATE_MT5_BRIDGE_URL` | The terminal's trading switches, through `mt5_bridge.py`. | Buy limit orders only (GTC or DAY) through the bridge: a resting sell could open a short if the position shrinks first, and MT5 has no reduce-only pending order. MT5's own `order_check` reviews each order. Only USD symbols where one lot is $1 per 1.0 of price. The server's UTC offset must be set right (watch daylight-saving changes) or quote freshness is misjudged. Id in the order comment plus a fixed magic number. |

**Dollar opt-ins.** Galore checks every trade in US dollars. Binance, Bybit, OKX and Bitget price most pairs in USDT or
USDC: set `<BROKER>_DOLLAR_STABLECOINS` to `USDT` and/or `USDC` to count them as dollars. Each trade then first checks
that USDC and USDT trade within 0.5% of each other on that broker, and stops if not (this can't catch both losing
their peg together). Polymarket settles in pUSD and Hyperliquid in USDC: they trade only with
`POLYMARKET_PUSD_AS_USD=1` or `HYPERLIQUID_USDC_AS_USD=1`. Each setting is part of the connection's binding, so
changing it means signing limits again.

Paper or live: where the broker has separate paper and live hosts (Binance, Bybit, OKX, Bitget, tastytrade,
Tradovate, OANDA, Hyperliquid, MT5, Webull), set `GALORE_BOT_ENV=live` for a live account; otherwise the sample uses
the paper, demo, practice or test host. Coinbase, Kraken, Schwab, Polymarket and Robinhood are reached only at their
real-money host, so those samples are always live and refuse `GALORE_BOT_ENV=paper`. Interactive Brokers' gateway
serves both, so `GALORE_BOT_ENV` is required there. `BYBIT_BASE` and `OKX_BASE` accept only the broker's own hosts.
Galore's live-trading switch applies to every connection marked live.

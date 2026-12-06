// Sample Bybit (v5, spot) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Paper by default: orders go to Bybit's testnet (api-testnet.bybit.com), or to demo trading with
// BYBIT_BASE=https://api-demo.bybit.com. GALORE_BOT_ENV=live (or a live BYBIT_BASE) sends them to api.bybit.com with real
// money, and Galore then also needs live trading turned on (GALORE_EXISTING_LIVE_ENABLED=1).
//
// How an order goes out:
// - snapshot reads Bybit's own state for the symbol: its status, tick and size rules, best bid and ask, the Unified
//   account's balances net of what open orders lock and what is borrowed, and the account's fee for the symbol. Any
//   unclear answer stops the trade.
// - compile writes the exact create-order fields (spot, limit, no borrowing); inspect decodes them back independently,
//   and Galore compares the two.
// - review: Bybit has no check-only endpoint for spot orders (its pre-check endpoint covers derivatives and options
//   only), so review applies Bybit's published minimum order value and largest limit size, and says so.
// - submit places it once, tagged with Galore's client id (orderLinkId). If the answer is lost or unclear, lookup
//   finds the same order by that id in open and recent orders, then in order history. Nothing here ever sends an order
//   twice or cancels one.
//
// Dollars: Galore checks every trade in US dollars. Bybit spot quotes its pairs in coins, not dollars, so by default
// this sample refuses every pair. To count USDT or USDC as dollars, set BYBIT_DOLLAR_STABLECOINS=USDT (or USDC, or
// USDT,USDC). Then each trade (and each holdings read) first checks that USDC and USDT still trade within 0.5% of each other on Bybit, and stops
// if they don't. That check catches one coin losing its peg, not both at once.
//
// Environment: BYBIT_API_KEY, BYBIT_API_SECRET, GALORE_BOT_ENV=live for live (testnet otherwise), optionally
// BYBIT_BASE (for example https://api-demo.bybit.com for demo trading) and BYBIT_DOLLAR_STABLECOINS. The key needs
// Unified Trading "Spot" trade rights and must belong to a Unified Trading Account.
// Demo trading does not list the fee-rate endpoint among its supported calls, so on demo the fee read may fail and
// then every trade stops (unconfirmed; the testnet is the default).
//
// Galore's client id is "galore-" plus 32 hex characters (39 characters). Bybit takes at most 36 (letters, digits,
// "-" and "_"), so the order carries "gl-" plus the same 32 hex characters (35 characters).
//
// Official docs used (read 2026-12-05, github.com/bybit-exchange/docs, docs/v5):
// - https://bybit-exchange.github.io/docs/v5/order/create-order (orderLinkId rules; the answer is an acknowledgement,
//   the order itself is confirmed by reading it)
// - https://bybit-exchange.github.io/docs/v5/order/pre-check-order (inverse, linear and option only)
// - https://bybit-exchange.github.io/docs/v5/order/open-order (GET /v5/order/realtime by orderLinkId, recent closed too)
// - https://bybit-exchange.github.io/docs/v5/order/order-list (GET /v5/order/history)
// - https://bybit-exchange.github.io/docs/v5/market/instrument (spot lotSizeFilter.basePrecision, minOrderAmt,
//   maxLimitOrderQty, priceFilter.tickSize, status Trading)
// - https://bybit-exchange.github.io/docs/v5/market/tickers (bid1Price, ask1Price)
// - https://bybit-exchange.github.io/docs/v5/account/wallet-balance (walletBalance, locked, borrowAmount, usdValue;
//   totalPositionIM and totalOrderIM per coin, "" for portfolio margin)
// - https://bybit-exchange.github.io/docs/v5/account/fee-rate (takerFeeRate, makerFeeRate)
// - https://bybit-exchange.github.io/docs/v5/enum (orderStatus) and https://bybit-exchange.github.io/docs/v5/error
// - https://bybit-exchange.github.io/docs/v5/demo (demo trading host and its supported endpoints)
import { createHmac } from 'node:crypto';
import { makeRequest, env, requireToolkit, environment, knownHost } from './_shared.mjs';

export const BYBIT_BASE = { live: 'https://api.bybit.com', paper: 'https://api-testnet.bybit.com' };
const RECV = '5000';

/** HMAC-SHA256 hex of timestamp + apiKey + recvWindow + (query string for GET, JSON body for POST). */
export const bybitSignature = (secret, timestamp, apiKey, payload) => createHmac('sha256', secret).update(`${timestamp}${apiKey}${RECV}${payload}`).digest('hex');

export function bybitRequest({ apiKey, secret, base = BYBIT_BASE.paper, fetchImpl, now = Date.now }) {
  return makeRequest({ base, fetchImpl, sign: ({ method, query, body }) => {
    const ts = String(now()), text = body === undefined ? undefined : JSON.stringify(body);
    return { body: text, headers: { 'X-BAPI-API-KEY': apiKey, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': RECV,
      'X-BAPI-SIGN': bybitSignature(secret, ts, apiKey, method === 'GET' ? query : text ?? ''), ...(text !== undefined ? { 'Content-Type': 'application/json' } : {}) } };
  } });
}

/** Public market data from the same host: no key. */
export function bybitPublic({ base = BYBIT_BASE.paper, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return async (path, query = {}) => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${base}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body };
  };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const SYMBOL = /^[A-Z0-9]{2,30}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const BYBIT_ID = /^gl-([0-9a-f]{32})$/;
const TIME_IN_FORCE = ['GTC', 'IOC'];
const PAYLOAD_KEYS = ['category', 'isLeverage', 'orderFilter', 'orderLinkId', 'orderType', 'price', 'qty', 'side', 'symbol', 'timeInForce'];
export const STABLECOINS = ['USDT', 'USDC'];
const PEG_BAND = 0.005;
/** Refusals Bybit documents that mean the order was not placed: bad request, key, balance, price or size rules. */
const SURE_CODES = new Set([10001, 10002, 10003, 10004, 10005, 10007, 10009, 10010, 10024, 10027, 10029, 110007, 110012, 170105, 170115, 170116, 170117, 170121, 170124, 170130, 170131, 170132, 170133, 170134, 170136, 170137, 170140, 170151, 170157, 170192, 170193, 170194, 170217, 170241, 170371, 170372, 170381, 170382]);

const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as the exact decimal string Bybit takes, only if it is a whole number of steps. */
export function onStep(value, step, what) {
  const places = placesOf(step);
  if (!Number.isFinite(places) || !(Number(step) > 0)) throw new Error(`Bybit didn't give a usable step for the ${what}. No order was sent.`);
  const text = value.toFixed(places);
  const scaled = t => { const [w, f = ''] = String(t).split('.'); return BigInt(w + f.padEnd(places, '0').slice(0, places)); };
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value)) || scaled(text) % scaled(step) !== 0n) throw new Error(`The ${what} ${value} isn't on Bybit's step of ${step} for this pair. No order was sent.`);
  return text;
}
/** Bybit's result, or a thrown error naming what was refused. Bybit reports errors in retCode, mostly with HTTP 200. */
function result(r, what) {
  const b = obj(r.body);
  if (r.status !== 200 || b.retCode !== 0) throw new Error(`Bybit didn't answer ${what} (${b.retCode ?? r.status}${b.retMsg ? `: ${String(b.retMsg).slice(0, 200)}` : ''}). No order was sent.`);
  return obj(b.result);
}
const first = res => (Array.isArray(res.list) && res.list.length === 1 ? obj(res.list[0]) : null);
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
/** a / b for two decimal strings, computed exactly and rounded half up to `places` decimals. NaN if either isn't a plain decimal. */
export function exactRatio(a, b, places) {
  const dec = t => { const s = String(t); if (!DECIMAL.test(s)) return null; const [w, f = ''] = s.split('.'); return [BigInt(w + f), f.length]; };
  const x = dec(a), y = dec(b);
  if (!x || !y || y[0] === 0n || !Number.isInteger(places) || places < 0) return NaN;
  const n = x[0] * 10n ** BigInt(y[1] + places), d = y[0] * 10n ** BigInt(x[1]);
  const q = ((n * 2n + d) / (2n * d)).toString().padStart(places + 1, '0');
  return Number(places ? `${q.slice(0, q.length - places)}.${q.slice(q.length - places)}` : q);
}
/**
 * Galore compares fills exactly. A fill equal to the order's size (to one part in a billion) is reported as that size,
 * and an average a rounding hair past the limit (one part in a billion) is reported as the limit. A real breach is left
 * as it is, so Galore flags it.
 */
export function settleFill(intent, done, average) {
  const filledQuantity = close(done, intent.quantity) ? intent.quantity : done;
  if (average === null || !Number.isFinite(average)) return { filledQuantity, averageFillPrice: null };
  const over = intent.side === 'buy' ? average - intent.limitPrice : intent.limitPrice - average;
  return { filledQuantity, averageFillPrice: over > 0 && over <= 1e-9 * intent.limitPrice ? intent.limitPrice : average };
}

/**
 * The trading half of the connection: Bybit's state, the exact order, Galore's own pre-send checks, one send and lookup.
 * `dollarQuotes` are the quote coins counted as US dollars: USD, plus any stablecoin the member chose.
 */
export function bybitTrading({ request, pub, accountId, environment: mode = 'paper', dollarQuotes = ['USD'], now = Date.now }) {
  const dollars = new Set(dollarQuotes);
  const symbols = new Map();
  async function symbolInfo(instrument) {
    if (!SYMBOL.test(instrument)) throw new Error(`Use Bybit's spot symbol, such as BTCUSDT. "${instrument}" isn't one. No order was sent.`);
    const s = first(result(await pub('/v5/market/instruments-info', { category: 'spot', symbol: instrument }), 'the symbol details'));
    if (!s || s.symbol !== instrument) throw new Error(`Bybit has no spot symbol ${instrument}. No order was sent.`);
    if (!dollars.has(s.quoteCoin)) throw new Error(`${instrument} is priced in ${s.quoteCoin}, not US dollars, and Galore checks every trade in dollars. ${STABLECOINS.includes(s.quoteCoin) ? `To count ${s.quoteCoin} as dollars, set BYBIT_DOLLAR_STABLECOINS=${s.quoteCoin} in your bot.` : 'Use a pair priced in dollars.'} No order was sent.`);
    const lot = obj(s.lotSizeFilter), price = obj(s.priceFilter);
    const info = { symbol: s.symbol, base: String(s.baseCoin), quote: String(s.quoteCoin), status: String(s.status), tick: String(price.tickSize), step: String(lot.basePrecision), minAmount: num(lot.minOrderAmt), maxQty: num(lot.maxLimitOrderQty) };
    if (!(num(info.tick) > 0) || !(num(info.step) > 0) || !Number.isFinite(placesOf(info.tick)) || !Number.isFinite(placesOf(info.step)) || !Number.isFinite(info.minAmount)) throw new Error(`Bybit's rules for ${instrument} are incomplete. No order was sent.`);
    symbols.set(instrument, info);
    return info;
  }
  async function checkPeg() {
    const t = first(result(await pub('/v5/market/tickers', { category: 'spot', symbol: 'USDCUSDT' }), 'the USDC price')) ?? {};
    const bid = num(t.bid1Price), ask = num(t.ask1Price), mid = (bid + ask) / 2;
    if (!(bid > 0) || !(ask > 0) || !(Math.abs(mid - 1) <= PEG_BAND)) throw new Error(`USDC and USDT are more than ${PEG_BAND * 100}% apart on Bybit right now, so Galore can't count them as dollars. No order was sent.`);
  }
  /**
   * What the account can use of a coin: its balance, less what spot orders lock, what is borrowed, and the margin
   * derivatives positions and orders hold in it (totalPositionIM, totalOrderIM). Portfolio margin accounts report
   * those two as "", so there the answer is unclear and the trade stops.
   */
  const usable = (coins, coin) => {
    const c = obj(coins.find(x => obj(x).coin === coin));
    if (c.coin === undefined) return 0; // Bybit lists only coins the account holds
    const margin = num(c.totalPositionIM) + num(c.totalOrderIM);
    return num(c.walletBalance) - (num(c.locked) || 0) - (num(c.borrowAmount) || 0) - margin;
  };

  /** Bybit's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    if (o.symbol !== intent.instrument || o.side !== (intent.side === 'buy' ? 'Buy' : 'Sell') || o.orderType !== 'Limit' || !close(num(o.qty), intent.quantity) || !close(num(o.price), intent.limitPrice)) throw new Error(`Bybit's order ${o.orderId} doesn't match this trade. Galore left it alone.`);
    const qty = num(o.qty), done = num(o.cumExecQty), value = num(o.cumExecValue), avg = num(o.avgPrice);
    if (!Number.isFinite(qty) || !Number.isFinite(done)) throw new Error(`Bybit's order ${o.orderId} is missing its size. Galore will read it again.`);
    const places = (Number.isFinite(placesOf(o.price)) ? placesOf(o.price) : 8) + 6;
    const base = { orderId: String(o.orderId), ...settleFill(intent, done, done > 0 ? (avg > 0 ? avg : value > 0 ? exactRatio(o.cumExecValue, o.cumExecQty, places) : null) : null) };
    switch (o.orderStatus) {
      case 'New': case 'PartiallyFilled': return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Bybit filled ${done} of ${qty} so far.` : 'Bybit has the order on the book.' };
      case 'Filled': return { ...base, state: 'filled', message: `Bybit filled all ${qty}.` };
      case 'Cancelled': case 'PartiallyFilledCanceled': case 'Deactivated': return { ...base, state: 'canceled', message: `Bybit cancelled the order${done > 0 ? ` after filling ${done} of ${qty}` : ''}.` };
      case 'Rejected': return { ...base, state: done > 0 ? 'canceled' : 'rejected', message: `Bybit rejected the order${o.rejectReason ? ` (${String(o.rejectReason).slice(0, 200)})` : ''}.` };
      default: throw new Error(`Bybit reported an unknown order status for ${o.orderId}. Galore will read it again.`);
    }
  }

  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Bybit order fields.');
    if (o.category !== 'spot' || !SYMBOL.test(o.symbol) || !['Buy', 'Sell'].includes(o.side) || o.orderType !== 'Limit' || !TIME_IN_FORCE.includes(o.timeInForce) || o.isLeverage !== 0 || o.orderFilter !== 'Order') throw new Error('Unexpected Bybit order.');
    if (!DECIMAL.test(o.price) || !DECIMAL.test(o.qty) || !(Number(o.price) > 0) || !(Number(o.qty) > 0) || !BYBIT_ID.test(o.orderLinkId)) throw new Error('Unexpected Bybit order values.');
    return { instrument: o.symbol, side: o.side === 'Buy' ? 'buy' : 'sell', quantity: Number(o.qty), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.timeInForce, clientOrderId: `galore-${BYBIT_ID.exec(o.orderLinkId)[1]}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const p = await symbolInfo(intent.instrument);
      const [ticker, wallet, fee] = await Promise.all([
        pub('/v5/market/tickers', { category: 'spot', symbol: p.symbol }),
        request('GET', '/v5/account/wallet-balance', { query: { accountType: 'UNIFIED', coin: `${p.base},${p.quote}` } }),
        request('GET', '/v5/account/fee-rate', { query: { category: 'spot', symbol: p.symbol } }),
        p.quote === 'USD' ? undefined : checkPeg(),
      ]);
      const t = first(result(ticker, 'the price')) ?? {}, bid = num(t.bid1Price), ask = num(t.ask1Price);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Bybit didn't send a bid and ask for ${p.symbol}. No order was sent.`);
      const account = first(result(wallet, 'your balances'));
      if (!account || account.accountType !== 'UNIFIED' || !Array.isArray(account.coin)) throw new Error("Bybit's balance answer was unclear. This sample needs a Unified Trading Account. No order was sent.");
      const cash = usable(account.coin, p.quote), held = usable(account.coin, p.base);
      if (!Number.isFinite(cash) || !Number.isFinite(held)) throw new Error("Bybit's balances were unclear, or the margin its derivatives hold isn't reported (portfolio margin). No order was sent.");
      const f = first(result(fee, 'your fee')) ?? {};
      // The most this account could pay on the symbol: the larger of its taker and maker rates.
      const rate = Math.max(...[f.takerFeeRate, f.makerFeeRate].map(num).filter(Number.isFinite).map(Math.abs));
      if (f.symbol !== p.symbol || !Number.isFinite(rate)) throw new Error(`Bybit didn't report your fee for ${p.symbol}. No order was sent.`);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        sessionOpen: p.status === 'Trading', instrumentTradable: p.status === 'Trading',
        currency: 'USD', buyingPowerUsd: Math.max(0, cash), availableQuantity: Math.max(0, held),
        // Bybit no longer checks a spot minimum quantity, only a minimum order value (checked in review).
        tickSize: num(p.tick), quantityStep: num(p.step), minQuantity: num(p.step), minPrice: num(p.tick), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * rate, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Bybit orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const p = symbols.get(intent.instrument) ?? await symbolInfo(intent.instrument);
      return { category: 'spot', symbol: p.symbol, side: intent.side === 'buy' ? 'Buy' : 'Sell', orderType: 'Limit', qty: onStep(intent.quantity, p.step, 'quantity'), price: onStep(intent.limitPrice, p.tick, 'price'), timeInForce: intent.timeInForce, orderLinkId: `gl-${id}`, isLeverage: 0, orderFilter: 'Order' };
    },
    /** Bybit has no check-only endpoint for spot orders, so Galore applies Bybit's published size rules itself. */
    async review(payload) {
      const order = inspect(payload), p = symbols.get(order.instrument) ?? await symbolInfo(order.instrument), value = order.quantity * order.limitPrice;
      if (value < p.minAmount) return { ok: false, message: `Bybit's smallest order on ${p.symbol} is worth ${p.minAmount} ${p.quote}; this one is worth ${value}. Nothing was sent.` };
      if (Number.isFinite(p.maxQty) && p.maxQty > 0 && order.quantity > p.maxQty) return { ok: false, message: `Bybit's largest limit order on ${p.symbol} is ${p.maxQty}. Nothing was sent.` };
      return { ok: true, message: "Bybit has no check-only endpoint for spot orders, so Galore's own checks applied: Bybit's tick, size step, smallest order value and largest limit size." };
    },
    /**
     * Places the order once. A refusal Bybit documents as nothing placed is final; any other answer is unknown, and
     * Galore finds the order by its client id instead of sending again.
     */
    async submit(payload) {
      inspect(payload);
      const r = await request('POST', '/v5/order/create', { body: payload }), b = obj(r.body), res = obj(b.result);
      if (r.status === 200 && b.retCode === 0 && typeof res.orderId === 'string' && res.orderId !== '' && res.orderLinkId === payload.orderLinkId)
        return { state: 'accepted', orderId: res.orderId, filledQuantity: 0, averageFillPrice: null, message: 'Bybit accepted the order.' };
      if ((r.status === 200 || r.status === 401) && SURE_CODES.has(b.retCode)) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Bybit refused the order: ${b.retCode} ${String(b.retMsg ?? '').slice(0, 300)}.` };
      throw new Error(`Bybit's answer was unclear (${b.retCode ?? r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id: open and recent orders first, then order history. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      for (const path of ['/v5/order/realtime', '/v5/order/history']) {
        const res = result(await request('GET', path, { query: { category: 'spot', orderLinkId: `gl-${id}` } }), 'the order lookup');
        // Only an order carrying this exact id counts: if the filter were ever ignored, another order is never taken for this one.
        const found = (Array.isArray(res.list) ? res.list : []).map(obj).filter(o => o.orderLinkId === `gl-${id}`);
        if (found.length > 1) throw new Error('Bybit returned more than one order for this id. Galore left them alone.');
        if (found.length === 1) {
          if (!intent) throw new Error('Galore needs the trade to check Bybit\'s order against. Galore will read it again.');
          return progressOf(found[0], intent);
        }
      }
      return previous.state === 'unknown'
        ? { ...previous, message: 'Bybit has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Bybit in dollars, by Bybit's own dollar value of each coin, for a limit across all brokers. */
    async holdings() {
      if ([...dollars].some(q => q !== 'USD')) await checkPeg(); // stablecoins count as dollars only while they hold together
      const account = first(result(await request('GET', '/v5/account/wallet-balance', { query: { accountType: 'UNIFIED' } }), 'your balances'));
      if (!account || !Array.isArray(account.coin)) throw new Error("Bybit's balance answer was unclear.");
      let investedUsd = 0;
      for (const c of account.coin.map(obj)) {
        if (dollars.has(c.coin) || !(num(c.walletBalance) > 0)) continue;
        const usd = num(c.usdValue);
        if (!Number.isFinite(usd)) throw new Error(`Bybit has no dollar value for ${c.coin}, so what you hold can't be counted in dollars.`);
        investedUsd += Math.max(0, usd);
      }
      return { investedUsd };
    },
  };
}

/** The stablecoins the member chose to count as dollars. */
export function dollarQuotesFrom(value, name) {
  const list = (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const coin of list) if (!STABLECOINS.includes(coin)) throw new Error(`${name} takes ${STABLECOINS.join(' or ')}, not ${coin}.`);
  return ['USD', ...new Set(list)];
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), apiKey = env('BYBIT_API_KEY');
  let mode = environment(), base = BYBIT_BASE[mode];
  if (process.env.BYBIT_BASE) {
    base = knownHost(process.env.BYBIT_BASE, ['api.bybit.com', 'api.bytick.com', 'api-testnet.bybit.com', 'api-demo.bybit.com'], 'BYBIT_BASE');
    const real = /\/\/api\.(bybit|bytick)\.com$/.test(base);
    if (process.env.GALORE_BOT_ENV && (process.env.GALORE_BOT_ENV === 'live') !== real) throw new Error('BYBIT_BASE and GALORE_BOT_ENV disagree about live or paper.');
    mode = real ? 'live' : 'paper';
  }
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = bybitRequest({ apiKey, secret: env('BYBIT_API_SECRET'), base, ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(0, 8)}`;
  const dollarQuotes = dollarQuotesFrom(process.env.BYBIT_DOLLAR_STABLECOINS, 'BYBIT_DOLLAR_STABLECOINS');
  return { id: 'bybit-bot', venue: 'Bybit', environment: mode, accountId, binding: `sample:bybit:${apiKey.slice(0, 8)}:orders-v1:${new URL(base).hostname}:${dollarQuotes.join('+')}`, approvalOrigins: ['https://www.bybit.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...bybitTrading({ request, pub: bybitPublic({ base, ...(fetchImpl ? { fetchImpl } : {}) }), accountId, environment: mode, dollarQuotes }),
    setupCheck: () => probeBrokerSetup({ broker: 'bybit', request }) };
}

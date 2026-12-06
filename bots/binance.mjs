// Sample Binance (binance.com spot) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
// Binance.US has no key-permission endpoint, so this sample is for binance.com; on Binance.US the check reads unclear.
//
// Paper by default: orders go to Binance's spot testnet (testnet.binance.vision). GALORE_BOT_ENV=live sends them to
// api.binance.com with real money, and Galore then also needs live trading turned on (GALORE_EXISTING_LIVE_ENABLED=1).
//
// How an order goes out:
// - snapshot reads Binance's own state for the symbol: its status and filters, best bid and ask, the account's free
//   balances and trading flag, and the account's commission rates. Any unclear answer stops the trade.
// - compile writes the exact new-order fields; inspect decodes them back independently, and Galore compares the two.
// - review sends those exact fields to POST /api/v3/order/test: Binance validates the order and never sends it to the
//   matching engine.
// - submit places it once, tagged with Galore's client id (newClientOrderId). If the answer is lost or unclear, lookup
//   finds the same order by that id. Nothing here ever sends an order twice or cancels one.
//
// Dollars: Galore checks every trade in US dollars. binance.com quotes its pairs in coins, not dollars, so by default
// this sample refuses every pair. To count USDT or USDC as dollars, set BINANCE_DOLLAR_STABLECOINS=USDT (or USDC, or
// USDT,USDC). Then each trade (and each holdings read) first checks that USDC and USDT still trade within 0.5% of each other on Binance, and
// stops if they don't. That check catches one coin losing its peg, not both at once.
//
// Environment: BINANCE_API_KEY, BINANCE_API_SECRET, GALORE_BOT_ENV=live for live (spot testnet otherwise), optionally
// BINANCE_DOLLAR_STABLECOINS. The key needs "Enable Reading" and "Enable Spot & Margin Trading".
//
// Galore's client id is "galore-" plus 32 hex characters (39 characters). Binance takes at most 36 characters
// (letters, digits, "-" and "_"), so the order carries "gl-" plus the same 32 hex characters (35 characters).
//
// Official docs used (read 2026-12-05):
// - https://developers.binance.com/docs/binance-spot-api-docs/rest-api (github.com/binance/binance-spot-api-docs rest-api.md):
//   POST /api/v3/order, POST /api/v3/order/test (computeCommissionRates), GET /api/v3/order, GET /api/v3/exchangeInfo,
//   GET /api/v3/ticker/bookTicker, GET /api/v3/account, GET /api/v3/account/commission, HTTP return codes (5XX and
//   -1007 mean the execution status is unknown).
// - errors.md (-1013 never reached the matching engine; -2010 messages; -2013 order does not exist),
//   enums.md (symbol and order status), filters.md (PRICE_FILTER, LOT_SIZE, NOTIONAL, MIN_NOTIONAL),
//   faqs/commission_faq.md (standard, tax and special commission, each maker or taker plus buyer or seller).
// - fix-api.md: client order ids must match ^[a-zA-Z0-9-_]{1,36}$. The REST page gives no length; this limit is from
//   the FIX page of the same matching engine (unconfirmed for REST, and "gl-" plus 32 hex meets it either way).
import { createHmac } from 'node:crypto';
import { makeRequest, env, requireToolkit, environment } from './_shared.mjs';

// The key-permission endpoint (/sapi) exists on live only; on the testnet the check reads unclear, never a pass.
export const BINANCE_BASE = { live: 'https://api.binance.com', paper: 'https://testnet.binance.vision' };

/** HMAC-SHA256 of the exact query string with the raw secret, as lowercase hex (Binance "SIGNED" endpoints). */
export const binanceSignature = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

export function binanceRequest({ apiKey, secret, mode = 'paper', fetchImpl, now = Date.now }) {
  return makeRequest({ base: BINANCE_BASE[mode], fetchImpl, sign: ({ query }) => {
    const q = [query, `recvWindow=5000&timestamp=${now()}`].filter(Boolean).join('&');
    return { headers: { 'X-MBX-APIKEY': apiKey }, query: `${q}&signature=${binanceSignature(secret, q)}` };
  } });
}

/** Public market data: no key. */
export function binancePublic({ mode = 'paper', fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return async (path, query = {}) => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${BINANCE_BASE[mode]}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body };
  };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const SYMBOL = /^[A-Z0-9]{2,20}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const BINANCE_ID = /^gl-([0-9a-f]{32})$/;
const TIME_IN_FORCE = ['GTC', 'IOC'];
const PAYLOAD_KEYS = ['newClientOrderId', 'newOrderRespType', 'price', 'quantity', 'side', 'symbol', 'timeInForce', 'type'];
/** Stablecoins a member may choose to count as dollars. */
export const STABLECOINS = ['USDT', 'USDC'];
/** How far USDC and USDT may drift apart before trades priced in them stop. */
const PEG_BAND = 0.005;
/** Refusals Binance documents as made before the order reached the matching engine, or on placement, with nothing placed. */
const SURE_CODES = new Set([-1013, -1021, -1022, -1100, -1102, -1111, -1115, -1116, -1117, -2015]);
const SURE_2010 = ['Account has insufficient balance for requested action.', 'Market is closed.', 'This symbol is not permitted for this account.', 'This symbol is restricted for this account.', 'This account may not place or cancel orders.', 'This action is disabled on this account.', 'Rest API trading is not enabled.', 'Price * QTY is zero or less.'];

/** Decimal places of a step as Binance writes it (0.00100000 has three), never a rounded log. */
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as the exact decimal string Binance takes, only if it is a whole number of steps. */
export function onStep(value, step, what) {
  const places = placesOf(step);
  if (!Number.isFinite(places) || !(Number(step) > 0)) throw new Error(`Binance didn't give a usable step for the ${what}. No order was sent.`);
  const text = value.toFixed(places);
  const scaled = t => { const [w, f = ''] = String(t).split('.'); return BigInt(w + f.padEnd(places, '0').slice(0, places)); };
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value)) || scaled(text) % scaled(step) !== 0n) throw new Error(`The ${what} ${value} isn't on Binance's step of ${step} for this pair. No order was sent.`);
  return text;
}
/** Binance's answer body, or a thrown error naming what was refused. */
function result(r, what) {
  if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw new Error(`Binance didn't answer ${what} (${obj(r.body).code ?? r.status}${obj(r.body).msg ? `: ${String(obj(r.body).msg).slice(0, 200)}` : ''}). No order was sent.`);
  return r.body;
}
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
 * The trading half of the connection: Binance's state, the exact order, Binance's own test order, one send and lookup.
 * `dollarQuotes` are the quote assets counted as US dollars: USD, plus any stablecoin the member chose.
 */
export function binanceTrading({ request, pub, accountId, environment: mode = 'paper', dollarQuotes = ['USD'], now = Date.now }) {
  const dollars = new Set(dollarQuotes);
  const symbols = new Map(); // symbol rules, read fresh by each snapshot
  async function symbolInfo(instrument) {
    if (!SYMBOL.test(instrument)) throw new Error(`Use Binance's symbol, such as BTCUSDT. "${instrument}" isn't one. No order was sent.`);
    const s = obj((result(await pub('/api/v3/exchangeInfo', { symbol: instrument }), 'the symbol details').symbols ?? [])[0]);
    if (s.symbol !== instrument) throw new Error(`Binance has no symbol ${instrument}. No order was sent.`);
    if (!dollars.has(s.quoteAsset)) throw new Error(`${instrument} is priced in ${s.quoteAsset}, not US dollars, and Galore checks every trade in dollars. ${STABLECOINS.includes(s.quoteAsset) ? `To count ${s.quoteAsset} as dollars, set BINANCE_DOLLAR_STABLECOINS=${s.quoteAsset} in your bot.` : 'Use a pair priced in dollars.'} No order was sent.`);
    const filter = type => obj((Array.isArray(s.filters) ? s.filters : []).find(f => obj(f).filterType === type));
    const price = filter('PRICE_FILTER'), lot = filter('LOT_SIZE'), notional = filter('NOTIONAL'), minNotional = filter('MIN_NOTIONAL');
    const info = {
      symbol: s.symbol, base: String(s.baseAsset), quote: String(s.quoteAsset), status: String(s.status),
      tradable: s.isSpotTradingAllowed === true && Array.isArray(s.orderTypes) && s.orderTypes.includes('LIMIT'),
      tick: String(price.tickSize), step: String(lot.stepSize), minQty: num(lot.minQty), maxQty: num(lot.maxQty), minPrice: num(price.minPrice), maxPrice: num(price.maxPrice),
      minNotional: Math.max(num(notional.minNotional) || 0, num(minNotional.minNotional) || 0), maxNotional: num(notional.maxNotional),
    };
    // A zero step turns Binance's rule off; Galore needs a real step, so a missing or zero one stops the trade.
    if (!(num(info.tick) > 0) || !(num(info.step) > 0) || !Number.isFinite(placesOf(info.tick)) || !Number.isFinite(placesOf(info.step)) || !Number.isFinite(info.minQty)) throw new Error(`Binance's rules for ${instrument} are incomplete. No order was sent.`);
    symbols.set(instrument, info);
    return info;
  }
  /** USDC and USDT must still trade near one to one before a stablecoin counts as a dollar. */
  async function checkPeg() {
    const b = result(await pub('/api/v3/ticker/bookTicker', { symbol: 'USDCUSDT' }), 'the USDC price');
    const mid = (num(b.bidPrice) + num(b.askPrice)) / 2;
    if (!(num(b.bidPrice) > 0) || !(num(b.askPrice) > 0) || !(Math.abs(mid - 1) <= PEG_BAND)) throw new Error(`USDC and USDT are more than ${PEG_BAND * 100}% apart on Binance right now, so Galore can't count them as dollars. No order was sent.`);
  }
  const free = (balances, asset) => { const b = obj((Array.isArray(balances) ? balances : []).find(x => obj(x).asset === asset)); return b.asset === undefined ? 0 : num(b.free); };

  /** Binance's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    if (o.symbol !== intent.instrument || o.side !== intent.side.toUpperCase() || o.type !== 'LIMIT' || !close(num(o.origQty), intent.quantity) || !close(num(o.price), intent.limitPrice)) throw new Error(`Binance's order ${o.orderId} doesn't match this trade. Galore left it alone.`);
    const qty = num(o.origQty), done = num(o.executedQty), quote = num(o.cummulativeQuoteQty);
    if (!Number.isFinite(qty) || !Number.isFinite(done)) throw new Error(`Binance's order ${o.orderId} is missing its size. Galore will read it again.`);
    // Binance reports a negative cummulativeQuoteQty when it doesn't have the figure yet.
    const places = (Number.isFinite(placesOf(o.price)) ? placesOf(o.price) : 8) + 6;
    const base = { orderId: String(o.orderId), ...settleFill(intent, done, done > 0 && quote > 0 ? exactRatio(o.cummulativeQuoteQty, o.executedQty, places) : null) };
    switch (o.status) {
      case 'NEW': case 'PENDING_NEW': case 'PARTIALLY_FILLED': return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Binance filled ${done} of ${qty} so far.` : 'Binance has the order on the book.' };
      case 'FILLED': return { ...base, state: 'filled', message: `Binance filled all ${qty}.` };
      case 'CANCELED': case 'EXPIRED': case 'EXPIRED_IN_MATCH': return { ...base, state: 'canceled', message: `Binance ${o.status === 'CANCELED' ? 'cancelled' : 'expired'} the order${done > 0 ? ` after filling ${done} of ${qty}` : ''}.` };
      case 'REJECTED': return { ...base, state: done > 0 ? 'canceled' : 'rejected', message: 'Binance rejected the order.' };
      default: throw new Error(`Binance reported an unknown order status for ${o.orderId}. Galore will read it again.`);
    }
  }

  /** Decodes the exact fields Binance will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Binance order fields.');
    if (!SYMBOL.test(o.symbol) || !['BUY', 'SELL'].includes(o.side) || o.type !== 'LIMIT' || !TIME_IN_FORCE.includes(o.timeInForce) || o.newOrderRespType !== 'ACK') throw new Error('Unexpected Binance order.');
    if (!DECIMAL.test(o.price) || !DECIMAL.test(o.quantity) || !(Number(o.price) > 0) || !(Number(o.quantity) > 0) || !BINANCE_ID.test(o.newClientOrderId)) throw new Error('Unexpected Binance order values.');
    return { instrument: o.symbol, side: o.side.toLowerCase(), quantity: Number(o.quantity), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.timeInForce, clientOrderId: `galore-${BINANCE_ID.exec(o.newClientOrderId)[1]}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const p = await symbolInfo(intent.instrument);
      const [book, account, commission] = await Promise.all([
        pub('/api/v3/ticker/bookTicker', { symbol: p.symbol }), request('GET', '/api/v3/account', { query: { omitZeroBalances: 'true' } }),
        request('GET', '/api/v3/account/commission', { query: { symbol: p.symbol } }),
        p.quote === 'USD' ? undefined : checkPeg(),
      ]);
      const quote = result(book, 'the price'), bid = num(quote.bidPrice), ask = num(quote.askPrice);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Binance didn't send a bid and ask for ${p.symbol}. No order was sent.`);
      const acct = result(account, 'your account');
      if (typeof acct.canTrade !== 'boolean' || !Array.isArray(acct.balances)) throw new Error("Binance's account answer was unclear. No order was sent.");
      // The most this account could pay: each commission's maker or taker rate plus its buyer or seller rate.
      const c = result(commission, 'your commission');
      const part = (k, required) => {
        const r = obj(c[k]); if (!required && c[k] === undefined) return 0;
        const v = Math.max(num(r.maker), num(r.taker)) + Math.max(num(r.buyer), num(r.seller));
        return Number.isFinite(v) && v >= 0 ? v : NaN;
      };
      const rate = part('standardCommission', true) + part('taxCommission', true) + part('specialCommission', false);
      if (!Number.isFinite(rate)) throw new Error(`Binance didn't report your commission for ${p.symbol}. No order was sent.`);
      const cash = free(acct.balances, p.quote), held = free(acct.balances, p.base);
      if (!Number.isFinite(cash) || !Number.isFinite(held)) throw new Error("Binance's balances were unclear. No order was sent.");
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: acct.canTrade === true, jurisdictionAllowed: true,
        sessionOpen: p.status === 'TRADING', instrumentTradable: p.tradable,
        currency: 'USD', buyingPowerUsd: Math.max(0, cash), availableQuantity: Math.max(0, held),
        tickSize: num(p.tick), quantityStep: num(p.step), minQuantity: p.minQty, minPrice: p.minPrice > 0 ? p.minPrice : num(p.tick), maxPrice: p.maxPrice > 0 ? p.maxPrice : 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * rate, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Binance orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const p = symbols.get(intent.instrument) ?? await symbolInfo(intent.instrument);
      return { symbol: p.symbol, side: intent.side.toUpperCase(), type: 'LIMIT', timeInForce: intent.timeInForce, quantity: onStep(intent.quantity, p.step, 'quantity'), price: onStep(intent.limitPrice, p.tick, 'price'), newClientOrderId: `gl-${id}`, newOrderRespType: 'ACK' };
    },
    /** Binance's own test order with these exact fields: validated, never sent to the matching engine. */
    async review(payload) {
      const order = inspect(payload), p = symbols.get(order.instrument) ?? await symbolInfo(order.instrument), value = order.quantity * order.limitPrice;
      if (value < p.minNotional) return { ok: false, message: `Binance's smallest order on ${p.symbol} is worth ${p.minNotional} ${p.quote}; this one is worth ${value}. Nothing was sent.` };
      if (Number.isFinite(p.maxNotional) && p.maxNotional > 0 && value > p.maxNotional) return { ok: false, message: `Binance's largest order on ${p.symbol} is worth ${p.maxNotional} ${p.quote}; this one is worth ${value}. Nothing was sent.` };
      if (Number.isFinite(p.maxQty) && p.maxQty > 0 && order.quantity > p.maxQty) return { ok: false, message: `Binance's largest order on ${p.symbol} is ${p.maxQty}. Nothing was sent.` };
      const r = await request('POST', '/api/v3/order/test', { query: { ...payload, computeCommissionRates: 'true' } }), b = obj(r.body);
      // A test order never returns an order id. If it ever does, Binance placed it: never send a second one.
      if (b.orderId !== undefined) return { ok: false, message: `Binance placed this order during its check (${String(b.orderId).slice(0, 50)}). Galore won't send another; check it on Binance.` };
      if (r.status === 200 && typeof b.standardCommissionForOrder === 'object') return { ok: true, message: 'Binance checked this exact order with its test endpoint without placing it.' };
      return { ok: false, message: `Binance would refuse this order: ${b.code ?? r.status}${b.msg ? ` ${String(b.msg).slice(0, 300)}` : ''}.` };
    },
    /**
     * Places the order once. A refusal Binance documents as nothing placed is final; any other answer is unknown, and
     * Galore finds the order by its client id instead of sending again.
     */
    async submit(payload) {
      inspect(payload);
      const r = await request('POST', '/api/v3/order', { query: payload }), b = obj(r.body);
      if (r.status === 200 && (typeof b.orderId === 'number' || typeof b.orderId === 'string') && String(b.orderId) !== '' && b.clientOrderId === payload.newClientOrderId)
        return { state: 'accepted', orderId: String(b.orderId), filledQuantity: 0, averageFillPrice: null, message: 'Binance accepted the order.' };
      const code = Number(b.code), msg = typeof b.msg === 'string' ? b.msg : '';
      const refused = (r.status === 400 || r.status === 401) && (SURE_CODES.has(code) || (code === -2010 && SURE_2010.includes(msg)));
      if (refused) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Binance refused the order: ${code} ${msg.slice(0, 300)}.` };
      throw new Error(`Binance's answer was unclear (${Number.isFinite(code) ? code : r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      if (!intent) throw new Error('Binance looks orders up by symbol, and this lookup had none. Galore will read it again.');
      const r = await request('GET', '/api/v3/order', { query: { symbol: intent.instrument, origClientOrderId: `gl-${id}` } }), b = r.body;
      if (r.status === 400 && Number(obj(b).code) === -2013)
        return previous.state === 'unknown' ? { ...previous, message: 'Binance has no order with this id yet. Galore keeps checking and never sends it again.' } : previous;
      // Only an order carrying this exact id counts: if Binance ever answered with another order, it is never taken for this one.
      const found = (Array.isArray(b) ? b : [result(r, 'the order lookup')]).filter(o => obj(o).clientOrderId === `gl-${id}`);
      if (found.length > 1) throw new Error('Binance returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(obj(found[0]), intent);
      return previous.state === 'unknown' ? { ...previous, message: 'Binance has no order with this id yet. Galore keeps checking and never sends it again.' } : previous;
    },
    /**
     * What is held on Binance in dollars, for a limit across all brokers. Simple Earn balances (LDBTC) count as their
     * coin. A coin with no dollar pair is priced through USDT, USDC or BTC; if that is worth under $1 it is dust and
     * left out (dust only: it cannot change a limit by a dollar). Anything else without a price stops those buys.
     */
    async holdings() {
      const counted = [...dollars].filter(q => q !== 'USD');
      if (counted.length) await checkPeg(); // stablecoins count as dollars only while they hold together
      const acct = result(await request('GET', '/api/v3/account', { query: { omitZeroBalances: 'true' } }), 'your balances');
      if (!Array.isArray(acct.balances)) throw new Error("Binance's balances were unclear.");
      const books = result(await pub('/api/v3/ticker/bookTicker'), 'the prices');
      if (!Array.isArray(books)) throw new Error("Binance's prices were unclear.");
      const book = sym => obj(books.find(t => obj(t).symbol === sym));
      /** A coin's dollar price and whether a dollar pair gave it directly. */
      const price = (asset, depth = 0) => {
        if (dollars.has(asset)) return { usd: 1, direct: true };
        for (const q of dollars) { const bid = num(book(`${asset}${q}`).bidPrice); if (bid > 0) return { usd: bid, direct: true }; }
        // USDT when only USDC counts: through USDCUSDT, one over its ask.
        if (asset === 'USDT' && dollars.has('USDC')) { const ask = num(book('USDCUSDT').askPrice); if (ask > 0) return { usd: 1 / ask, direct: true }; }
        if (depth > 0) return null;
        for (const via of ['USDT', 'USDC', 'BTC']) {
          const bid = num(book(`${asset}${via}`).bidPrice), p = via === asset || !(bid > 0) ? null : price(via, depth + 1);
          if (p) return { usd: bid * p.usd, direct: false };
        }
        return null;
      };
      let investedUsd = 0;
      for (const b of acct.balances.map(obj)) {
        const amount = num(b.free) + num(b.locked);
        if (!(amount > 0)) continue;
        // Simple Earn flexible balances are listed as LD plus the coin (LDBTC); a real coin named LD... keeps its own price.
        const asset = price(b.asset) || !/^LD[A-Z0-9]+$/.test(String(b.asset)) ? b.asset : String(b.asset).slice(2);
        if (dollars.has(asset)) continue; // cash
        const p = price(asset);
        if (!p) throw new Error(`Binance has no dollar price for ${b.asset}, so what you hold can't be counted in dollars.`);
        if (!p.direct && amount * p.usd < 1) continue; // dust
        investedUsd += amount * p.usd;
      }
      return { investedUsd };
    },
  };
}

/** The stablecoins the member chose to count as dollars, from BINANCE_DOLLAR_STABLECOINS. */
export function dollarQuotesFrom(value, name) {
  const list = (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const coin of list) if (!STABLECOINS.includes(coin)) throw new Error(`${name} takes ${STABLECOINS.join(' or ')}, not ${coin}.`);
  return ['USD', ...new Set(list)];
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), apiKey = env('BINANCE_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = binanceRequest({ apiKey, secret: env('BINANCE_API_SECRET'), mode, ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(0, 8)}`;
  const dollarQuotes = dollarQuotesFrom(process.env.BINANCE_DOLLAR_STABLECOINS, 'BINANCE_DOLLAR_STABLECOINS');
  return { id: 'binance-bot', venue: 'Binance', environment: mode, accountId, binding: `sample:binance:${apiKey.slice(0, 8)}:orders-v1:${dollarQuotes.join('+')}`, approvalOrigins: ['https://www.binance.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...binanceTrading({ request, pub: binancePublic({ mode, ...(fetchImpl ? { fetchImpl } : {}) }), accountId, environment: mode, dollarQuotes }),
    setupCheck: () => probeBrokerSetup({ broker: 'binance', request }) };
}

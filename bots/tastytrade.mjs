// Sample tastytrade bot module: Galore's setup check plus real limit-order code for US stocks. Keys stay in this process.
//
// Sandbox by default (api.cert.tastyworks.com, a market simulator); GALORE_BOT_ENV=live uses your real account.
// Galore sends nothing from a live connection unless the operator turned live trading on, and every order still has to
// pass the member's signed limits first.
//
// How an order goes out:
// - snapshot reads tastytrade's own state: the account's trading flags, buying power (the smaller of equity buying power
//   and the cash balance, so margin is never spent), shares held net of
//   shares already in working sell orders, the stock's tick sizes and status, the current equities session, the bid and
//   ask, and the fees tastytrade's dry run reports for this order (a fee dry run rounded up to the next whole share and
//   tick, so the fee is an upper bound; the order itself keeps its exact quantity).
// - compile writes the exact order body; inspect decodes it back independently, and Galore compares the two.
// - review sends that exact body to /orders/dry-run: tastytrade checks it and never places it.
// - submit places it once, tagged with Galore's client id in `external-identifier`. If the answer is lost, lookup
//   finds the same order by that id in today's orders, then the last seven days. Nothing here ever resends or cancels.
//
// Client id: Galore's id (galore- plus 32 hex, 39 characters) is sent unchanged as `external-identifier`. tastytrade
// echoes it on the order but does not filter or deduplicate by it, so lookup reads the order lists and matches it
// exactly. Its length and character limits are not published (unconfirmed): a refused id fails the dry run first, and
// an id stored differently is never matched, so the order stays unknown instead of being adopted or resent.
//
// Fractional quantities are always allowed here: the order carries the exact quantity, and if tastytrade can't split a
// share its own dry run or order answer refuses it and that message is passed back.
//
// Unconfirmed, and failing safe: the full list of 4xx answers that mean
// nothing was placed (only 422 preflight_check_failure counts as a refusal; anything else is looked up by id).
// The sandbox serves no REST quotes (HTTP 502), so on the sandbox a missing quote leaves bid and ask out; live
// trading needs them.
//
// Docs:
// - https://developer.tastytrade.com/docs/concepts/orders-and-order-types/ (order body, time in force, price effect)
// - https://developer.tastytrade.com/docs/concepts/order-lifecycle/ (statuses, external-identifier)
// - https://developer.tastytrade.com/docs/guides/place-an-equity-order/
// - https://developer.tastytrade.com/docs/guides/idempotency-and-retries/ (no server idempotency; search by your id)
// - https://developer.tastytrade.com/reference/errors (422 preflight_check_failure is a rejection)
// - https://developer.tastytrade.com/openapi/orders.json (place, dry-run, /orders/live, /orders, Order fields)
// - https://developer.tastytrade.com/openapi/instruments.json (equity: active, is-closing-only, tick-sizes)
// - https://developer.tastytrade.com/openapi/balances-and-positions.json, /openapi/account-status.json
// - https://developer.tastytrade.com/openapi/market-data.json (GET /market-data/by-type), /openapi/market-sessions.json
// - https://developer.tastytrade.com/docs/sandbox (sandbox fills, no REST quotes)
// - https://tastytrade.com/pricing/ ($0 stock commission; regulatory fees apply, read from the dry run)
//
// OAuth: the bot's refresh token (it doesn't expire) gets a 15-minute access token. A grant without the "trade"
// scope is reported as read only.
// Environment: TASTYTRADE_CLIENT_SECRET, TASTYTRADE_REFRESH_TOKEN, TASTYTRADE_ACCOUNT, GALORE_BOT_ENV=live for
// production (sandbox otherwise).
import { makeRequest, env, requireToolkit, environment, orderQuantity, isQuantityText, QUANTITY_STEP } from './_shared.mjs';
import { refreshingToken } from './_token.mjs';

export const TASTYTRADE_BASE = { live: 'https://api.tastyworks.com', paper: 'https://api.cert.tastyworks.com' };
const USER_AGENT = 'galore-sample-bot/1.0'; // tastytrade refuses requests without a product/version User-Agent

export function tastytradeRequest({ clientSecret, refreshToken, mode = 'paper', fetchImpl = globalThis.fetch, now }) {
  const base = TASTYTRADE_BASE[mode];
  const token = refreshingToken({ now, refresh: async () => {
    const res = await fetchImpl(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_secret: clientSecret }), signal: AbortSignal.timeout(8000), redirect: 'error' });
    const data = await res.json().catch(() => null);
    if (res.status !== 200 || typeof data?.access_token !== 'string') throw Object.assign(new Error(`tastytrade refused the refresh token (${res.status}).`), { status: res.status });
    return { accessToken: data.access_token, expiresInSeconds: Number(data.expires_in) || 900 };
  } });
  const send = makeRequest({ base, fetchImpl, sign: async ({ body }) => ({
    headers: { Authorization: `Bearer ${await token()}`, 'User-Agent': USER_AGENT, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
  // A refused refresh token is a refused sign-in: answer 401 so the check says so, instead of "no answer".
  return async (...args) => { try { return await send(...args); } catch (e) { if (e?.status === 400 || e?.status === 401) return { status: 401, body: null }; throw e; } };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = v => (Array.isArray(v) ? v : []);
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const SYMBOL = /^[A-Z][A-Z0-9]{0,5}(\/[A-Z])?$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-[0-9a-f]{32}$/;
const TIME_IN_FORCE = ['Day', 'GTC', 'IOC'];
const ACTION = { buy: 'Buy to Open', sell: 'Sell to Close' };
const EFFECT = { buy: 'Debit', sell: 'Credit' };
const PAYLOAD_KEYS = ['external-identifier', 'legs', 'order-type', 'price', 'price-effect', 'time-in-force'];
const LEG_KEYS = ['action', 'instrument-type', 'quantity', 'symbol'];
const TERMINAL = ['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'];
const WORKING = ['Received', 'Routed', 'In Flight', 'Live', 'Cancel Requested', 'Replace Requested', 'Contingent'];
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** How far back lookup reads past orders when the order isn't in today's list. */
const LOOKBACK_DAYS = 7;

/** tastytrade's `data`, or a thrown error naming what was refused. */
function dataOf(r, what) {
  if (r.status !== 200) throw new Error(`tastytrade didn't answer ${what} (${r.status}${obj(obj(r.body).error).code ? `, ${obj(obj(r.body).error).code}` : ''}). No order was sent.`);
  return obj(obj(r.body).data);
}
const errorText = r => { const e = obj(obj(r.body).error); return [e.code, e.message, ...list(e.errors).map(x => obj(x).message ?? obj(x).code)].filter(Boolean).map(String).join(', ').slice(0, 500); };

/**
 * The tick for a price: tastytrade lists ticks as { value, threshold }, where a tick with a threshold applies below it
 * and the one without applies above all thresholds. Anything unclear stops the trade.
 */
export function tickFor(tickSizes, price) {
  const ticks = list(tickSizes).map(obj);
  if (!ticks.length || ticks.some(t => !DECIMAL.test(String(t.value)) || !(num(t.value) > 0) || (t.threshold !== undefined && t.threshold !== null && !DECIMAL.test(String(t.threshold))))) throw new Error("tastytrade didn't send this stock's tick sizes. No order was sent.");
  const below = ticks.filter(t => t.threshold !== undefined && t.threshold !== null).sort((a, b) => num(a.threshold) - num(b.threshold)).find(t => price < num(t.threshold));
  const top = ticks.filter(t => t.threshold === undefined || t.threshold === null);
  const tick = below ?? (top.length === 1 ? top[0] : undefined);
  if (!tick) throw new Error("tastytrade's tick sizes for this stock are unclear. No order was sent.");
  return String(tick.value);
}
/** A price as tastytrade's decimal string, only if it is exactly on the tick. */
function onTick(value, tick, what = 'price') {
  const places = placesOf(tick), text = value.toFixed(places), units = Number(text) / Number(tick);
  if (Math.abs(Number(text) - value) > 1e-9 * Math.max(1, value) || Math.abs(units - Math.round(units)) > 1e-7) throw new Error(`The ${what} ${value} isn't on tastytrade's $${tick} step for this stock. No order was sent.`);
  return text;
}

/** The trading half of the connection: tastytrade's state, the exact order, its dry run, one send and lookup. */
export function tastytradeTrading({ request, accountNumber, mode = 'paper', now = Date.now }) {
  const acct = `/accounts/${encodeURIComponent(accountNumber)}`;
  const equities = new Map(); // equity details by symbol, read fresh by each snapshot
  async function equity(symbol) {
    if (!SYMBOL.test(symbol)) throw new Error(`Use tastytrade's stock symbol, such as AAPL or BRK/B. "${symbol}" isn't one. No order was sent.`);
    const e = dataOf(await request('GET', `/instruments/equities/${encodeURIComponent(symbol)}`), 'the stock details');
    if (e.symbol !== symbol) throw new Error(`tastytrade has no stock ${symbol}. No order was sent.`);
    equities.set(symbol, e);
    return e;
  }
  /** The order body for a stock limit order. Prices and sizes are written exactly; nothing is rounded here. */
  const body = (intent, e, extra = {}) => {
    const quantity = orderQuantity(intent.quantity, 'tastytrade');
    return { 'order-type': 'Limit', 'time-in-force': intent.timeInForce, price: onTick(intent.limitPrice, tickFor(e['tick-sizes'], intent.limitPrice)), 'price-effect': EFFECT[intent.side],
      legs: [{ 'instrument-type': 'Equity', symbol: intent.instrument, quantity, action: ACTION[intent.side] }], ...extra };
  };

  /** tastytrade's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const legs = list(o.legs).map(obj), leg = legs[0] ?? {}, id = String(o.id ?? '');
    if (!id) throw new Error("tastytrade's order has no id. Galore will read it again.");
    if (intent && (legs.length !== 1 || leg.symbol !== intent.instrument || leg.action !== ACTION[intent.side] || o['order-type'] !== 'Limit' || num(leg.quantity) !== intent.quantity || Math.abs(num(o.price) - intent.limitPrice) > 1e-9))
      throw new Error(`tastytrade's order ${id} doesn't match this trade. Galore left it alone.`);
    const size = num(leg.quantity), fills = list(leg.fills).map(obj);
    // Fills are what actually traded: a cancelled order's remaining quantity says nothing about them.
    const done = fills.reduce((a, f) => a + num(f.quantity), 0), value = fills.reduce((a, f) => a + num(f.quantity) * num(f['fill-price']), 0);
    if (!Number.isFinite(size) || !Number.isFinite(done) || !Number.isFinite(value)) throw new Error(`tastytrade's order ${id} is missing its size or fills. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 ? value / done : null };
    const why = o['reject-reason'] ? ` (${String(o['reject-reason']).slice(0, 200)})` : '';
    if (WORKING.includes(o.status)) return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `tastytrade filled ${done} of ${size} so far.` : `tastytrade has the order (${o.status}).` };
    switch (o.status) {
      // tastytrade can show Filled before every fill is processed: until the fills add up, read again.
      case 'Filled': if (done !== size) throw new Error(`tastytrade shows order ${id} filled but has reported ${done} of ${size}. Galore will read it again.`); return { ...base, state: 'filled', message: `tastytrade filled all ${size}.` };
      case 'Cancelled': case 'Expired': case 'Removed': case 'Partially Removed':
        return { ...base, state: 'canceled', message: `tastytrade ended the order (${o.status})${done > 0 ? ` after filling ${done} of ${size}` : ''}${why}.` };
      case 'Rejected': if (done > 0) throw new Error(`tastytrade rejected order ${id} after fills. Galore will read it again.`); return { ...base, state: 'rejected', message: `tastytrade rejected the order${why}.` };
      default: throw new Error(`tastytrade reported an unknown order status for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact body tastytrade will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS) || !Array.isArray(o.legs) || o.legs.length !== 1) throw new Error('Unexpected tastytrade order fields.');
    const leg = obj(o.legs[0]);
    if (JSON.stringify(Object.keys(leg).sort()) !== JSON.stringify(LEG_KEYS)) throw new Error('Unexpected tastytrade order fields.');
    const side = leg.action === ACTION.buy ? 'buy' : leg.action === ACTION.sell ? 'sell' : undefined;
    if (!side || o['price-effect'] !== EFFECT[side] || o['order-type'] !== 'Limit' || leg['instrument-type'] !== 'Equity' || typeof leg.symbol !== 'string' || !SYMBOL.test(leg.symbol) || !TIME_IN_FORCE.includes(o['time-in-force'])) throw new Error('Unexpected tastytrade order.');
    if (typeof o.price !== 'string' || !DECIMAL.test(o.price) || !(Number(o.price) > 0) || typeof leg.quantity !== 'string' || !isQuantityText(leg.quantity) || typeof o['external-identifier'] !== 'string' || !CLIENT_ID.test(o['external-identifier'])) throw new Error('Unexpected tastytrade order values.');
    return { instrument: leg.symbol, side, quantity: Number(leg.quantity), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o['time-in-force'], clientOrderId: o['external-identifier'] };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const e = await equity(intent.instrument);
      // The fee for this order, dry-run at the quantity rounded up to a whole share and the price rounded up to the next
      // tick, so it is an upper bound. Only this fee dry run is rounded: the order itself keeps its exact quantity.
      const tick = tickFor(e['tick-sizes'], intent.limitPrice), units = Math.ceil(intent.limitPrice / Number(tick) - 1e-9);
      const feeOrder = body({ ...intent, quantity: Math.max(1, Math.ceil(intent.quantity - 1e-9)), limitPrice: Number((units * Number(tick)).toFixed(placesOf(tick))) }, e);
      const [status, balances, positions, live, session, quotes, dry] = await Promise.all([
        request('GET', `${acct}/trading-status`), request('GET', `${acct}/balances`), request('GET', `${acct}/positions`, { query: { symbol: intent.instrument } }),
        request('GET', `${acct}/orders/live`, { query: { 'underlying-symbol': intent.instrument } }), request('GET', '/market-time/equities/sessions/current'),
        request('GET', '/market-data/by-type', { query: { equity: intent.instrument } }), request('POST', `${acct}/orders/dry-run`, { body: feeOrder }),
      ]);
      const t = dataOf(status, 'your account status'), b = dataOf(balances, 'your balances'), s = dataOf(session, 'the market hours');
      if (b.currency !== 'USD') throw new Error(`tastytrade reported your balances in ${String(b.currency ?? 'no currency')}, not US dollars. No order was sent.`);
      // Equity buying power includes margin: never spend more than the cash balance.
      const buyingPower = Math.min(num(b['equity-buying-power']), num(b['cash-balance']));
      if (!Number.isFinite(buyingPower)) throw new Error("tastytrade didn't report your buying power and cash. No order was sent.");
      // Shares owned, less shares tastytrade restricts and shares already in this account's working sell orders.
      const longs = list(dataOf(positions, 'your positions').items).map(obj).filter(p => p.symbol === intent.instrument && p['instrument-type'] === 'Equity' && p['quantity-direction'] === 'Long');
      const owned = longs.reduce((a, p) => a + num(p.quantity) - (num(p['restricted-quantity']) || 0), 0);
      const selling = list(dataOf(live, 'your working orders').items).map(obj).filter(o => !TERMINAL.includes(o.status))
        .flatMap(o => list(o.legs).map(obj)).filter(l => l.symbol === intent.instrument && /^Sell/.test(String(l.action))).reduce((a, l) => a + num(l['remaining-quantity']), 0);
      if (!Number.isFinite(owned) || !Number.isFinite(selling)) throw new Error("tastytrade's positions or working orders are incomplete. No order was sent.");
      if (dry.status !== 201 && dry.status !== 200) throw new Error(`tastytrade couldn't price the fees for this order (${errorText(dry) || dry.status}). No order was sent.`);
      const fee = num(obj(obj(obj(dry.body).data)['fee-calculation'])['total-fees']);
      if (!Number.isFinite(fee) || fee < 0) throw new Error(`tastytrade didn't report the fees for ${intent.instrument}. No order was sent.`);
      // The sandbox serves no REST quotes (HTTP 502); live trading needs a bid and ask.
      let bid, ask, halted = false;
      if (quotes.status === 200 || mode === 'live') {
        const q = obj(list(dataOf(quotes, 'the price').items).map(obj).find(x => x.symbol === intent.instrument));
        bid = num(q.bid); ask = num(q.ask);
        if (!(bid > 0) || !(ask > 0)) throw new Error(`tastytrade didn't send a bid and ask for ${intent.instrument}. No order was sent.`);
        // The spec names the halt flag in camel case, its prose in dashes: either one set stops the trade.
        halted = [q.tradingHalted, q['trading-halted'], q['is-trading-halted']].some(v => v === true);
      }
      const open = Date.parse(String(s['open-at'])), close = Date.parse(String(s['close-at']));
      return {
        accountId: accountNumber, environment: mode, checkedAt, connected: true, jurisdictionAllowed: true,
        accountEligible: t['is-closed'] === false && t['is-frozen'] === false && t['is-closing-only'] !== true && t['is-risk-reducing-only'] !== true,
        sessionOpen: open <= checkedAt && checkedAt < close, instrumentTradable: e.active === true && e['is-closing-only'] !== true && !halted,
        currency: 'USD', buyingPowerUsd: Math.max(0, buyingPower), availableQuantity: Math.max(0, owned - selling),
        tickSize: Number(tick), quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, minPrice: Number(tick), maxPrice: 1e9,
        feeUpperBoundUsd: fee, supportedTimeInForce: TIME_IN_FORCE, ...(bid !== undefined ? { bid, ask } : {}),
      };
    },
    async compile(intent, clientOrderId) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`tastytrade orders here are Day, GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const e = equities.get(intent.instrument) ?? await equity(intent.instrument);
      return body(intent, e, { 'external-identifier': clientOrderId });
    },
    /** tastytrade's own check of this exact order at /orders/dry-run: checked, never placed. */
    async review(payload) {
      inspect(payload);
      const r = await request('POST', `${acct}/orders/dry-run`, { body: payload }), d = obj(obj(r.body).data);
      const errors = list(d.errors).map(x => String(obj(x).message ?? obj(x).code));
      if ((r.status === 201 || r.status === 200) && errors.length === 0 && Object.keys(obj(d.order)).length) {
        const warnings = list(d.warnings).map(x => String(obj(x).message ?? obj(x).code));
        return { ok: true, message: `tastytrade checked this exact order without placing it.${warnings.length ? ` Warnings: ${warnings.join(', ').slice(0, 500)}.` : ''}` };
      }
      return { ok: false, message: `tastytrade would refuse this order: ${errors.join(', ').slice(0, 500) || errorText(r) || `answer ${r.status}`}.` };
    },
    /**
     * Places the order once. Only tastytrade's documented pre-trade refusal (422 preflight_check_failure) means nothing
     * was placed; any other answer is unknown, and Galore finds the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      const intent = inspect(payload);
      const r = await request('POST', `${acct}/orders`, { signal: gate?.signal, body: payload });
      const order = obj(obj(obj(r.body).data).order);
      if (r.status === 201 && order.id !== undefined && order['external-identifier'] === intent.clientOrderId) return progressOf(order, intent);
      if (r.status === 422 && obj(obj(r.body).error).code === 'preflight_check_failure')
        return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `tastytrade refused the order: ${errorText(r)}.` };
      throw new Error(`tastytrade's answer was unclear (${errorText(r) || r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id: today's orders, then the last week's. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id.');
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now() - LOOKBACK_DAYS * 86400000);
      const pages = [() => request('GET', `${acct}/orders/live`, { query: { 'per-page': '200' } })];
      for (let page = 0; page < 10; page++) pages.push(() => request('GET', `${acct}/orders`, { query: { 'start-date': day, sort: 'Desc', 'per-page': '200', 'page-offset': String(page) } }));
      const found = new Map();
      for (const [i, read] of pages.entries()) {
        const r = await read(), items = list(dataOf(r, 'the order lookup').items).map(obj);
        // Only an order carrying this exact id counts: another order is never taken for this one.
        for (const o of items) if (o['external-identifier'] === clientOrderId) found.set(String(o.id), o);
        if (found.size > 1) throw new Error('tastytrade returned more than one order for this id. Galore left them alone.');
        if (found.size === 1) return progressOf([...found.values()][0], intent);
        const p = obj(obj(r.body).pagination);
        if (i > 0 && !(num(p['page-offset']) + 1 < num(p['total-pages']))) break;
      }
      return previous.state === 'unknown'
        ? { ...previous, message: 'tastytrade has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held at tastytrade in dollars, at tastytrade's own mark. A position without a mark stops those buys. */
    async holdings() {
      const items = list(dataOf(await request('GET', `${acct}/positions`, { query: { 'include-marks': 'true' } }), 'your positions').items).map(obj);
      let investedUsd = 0;
      for (const p of items) {
        const qty = Math.abs(num(p.quantity)), mark = num(p['mark-price'] ?? p.mark), mult = p.multiplier === undefined ? 1 : num(p.multiplier);
        if (!(qty > 0)) continue;
        if (!(mark >= 0) || !(mult > 0)) throw new Error(`tastytrade didn't send a price for ${String(p.symbol)}, so what you hold can't be counted in dollars.`);
        investedUsd += qty * mark * mult;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), accountNumber = env('TASTYTRADE_ACCOUNT');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = tastytradeRequest({ clientSecret: env('TASTYTRADE_CLIENT_SECRET'), refreshToken: env('TASTYTRADE_REFRESH_TOKEN'), mode, ...(fetchImpl ? { fetchImpl } : {}) });
  return { id: 'tastytrade-bot', venue: 'tastytrade', environment: mode, accountId: accountNumber, binding: `sample:tastytrade:${accountNumber}:orders-v1`, approvalOrigins: ['https://my.tastytrade.com'],
    capabilities: { assetClass: 'equity', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP },
    ...tastytradeTrading({ request, accountNumber, mode }),
    setupCheck: () => probeBrokerSetup({ broker: 'tastytrade', request, accountNumber }) };
}

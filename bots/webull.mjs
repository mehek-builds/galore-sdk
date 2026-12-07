// Sample Webull OpenAPI bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
// Webull's answers differ by region, so the setup check confirms the sign-in only.
//
// Trading is Webull US only (US-listed stocks, limit orders, regular hours). Fractional quantities are always allowed:
// the order carries the exact quantity, and if Webull can't split a share its own preview or order answer refuses it
// and that message is passed back. A Webull HK account keeps
// its books in Hong Kong dollars and Webull's docs don't say which currency its fee estimate is in, so Galore can't
// check an HK trade in dollars: on HK every trade is refused and nothing is sent.
//
// How an order goes out:
// - snapshot reads Webull's own state: the account, the stock's status and lot size, the bid and ask and the time of
//   the last trade, your dollar cash and buying power, the shares you hold and what open sell orders already use.
//   Any unclear answer stops the trade.
// - compile writes the exact place-order body; inspect decodes it back independently, and Galore compares the two.
// - review sends that exact body to Webull's order preview: Webull estimates its cost and fees, never places it.
// - submit places it once, tagged with Galore's id as client_order_id. If the answer is lost, lookup reads the same
//   order by that id. Nothing here ever sends an order twice or cancels one.
//
// Environment: WEBULL_APP_KEY, WEBULL_APP_SECRET, WEBULL_ACCOUNT_ID (needed to trade), WEBULL_REGION=us or hk
// (default us), GALORE_BOT_ENV=live for production (sandbox otherwise). An app with token verification (2FA) turned
// on also needs an access token, which this sample doesn't handle: use an app without it, in the sandbox first.
//
// Webull docs used (US https://developer.webull.com/apis/docs/, HK https://developer.webull.hk/apis/docs/; the same
// paths on both), with the official SDK https://github.com/webull-inc/webull-openapi-python-sdk for field names:
// - reference/account-list (GET /trading/accounts/list: account_id, account_type CASH or MARGIN)
// - reference/account-balance (GET /trading/assets/balances/get: total_asset_currency, account_currency_assets[] with
//   currency, cash_balance, buying_power) and reference/account-position (GET /trading/assets/positions/list)
// - reference/instrument-list (GET /trading/instruments/stocks/profiles/list: currency, status OC tradable, lot_size)
// - reference/snapshot (GET /market-data/stocks/snapshots/list: bid, ask, last_trade_time) and
//   market-data-api/overview (US quotes need a market data subscription for OpenAPI use)
// - reference/common-order-preview (POST /trading/orders/preview: estimated_cost, estimated_transaction_fee)
// - reference/common-order-place and trade-api/stock (POST /trading/orders/place: new_orders[] body; client_order_id
//   "Maximum length is 32 characters and must be unique per account"; time_in_force DAY or GTC;
//   support_trading_session CORE)
// - reference/order-detail (GET /trading/orders/get by client_order_id: orders[] with status PENDING, SUBMITTED,
//   PARTIAL_FILLED, FILLED, CANCELLED, FAILED, total_quantity, filled_quantity, filled_price) and the open-orders list
// - rate-limits (a 429 "is rejected with no partial processing")
// - https://www.webull.com/pricing (no commission on US-listed stocks; SEC fee $0.0000206 x notional on sells; CAT fee
//   $0.000003 x trade value) and the US FAQ ("Trading fees are the same as those in the Webull App")
// - FINRA By-Laws Schedule A section 1, https://www.finra.org/rules-guidance/rulebooks/corporate-organization/section-1-member-regulatory-fees
//   (TAF $0.000166 per share sold, at most $8.30 per trade), counted even though Webull's page shows $0
// - CAT fees per executed equivalent share, https://www.catnmsplan.com/sites/default/files/2025-01/01.28.25-CAT_Fee_Alert_2025-1.pdf
//   and later alerts: rates change over time, so the bound uses the highest published, $0.000035 per share, or
//   Webull's trade-value formula if that is higher
// - US price steps are SEC Rule 612 (https://www.ecfr.gov/current/title-17/section-242.612): $0.01 at $1.00 and above,
//   $0.0001 below. Webull's docs don't state them.
// Unconfirmed in Webull's docs, so handled safely: whether a business error (HTTP 417) ever follows a placed order
// (treated as unclear: looked up by id, never resent); the open-orders list shape (anything unreadable stops the
// trade); a market-hours endpoint (none is documented, so the session counts as open only on a weekday in regular
// New York hours when the stock last traded within the past 5 minutes, which also catches holidays and early closes,
// and stops thinly traded stocks); the not-found answer of order detail (only a 404 or an empty list counts as not
// found); whether an option position's last_price is per share (counted x100, the standard US contract size); the
// balance query's total_asset_currency parameter on HK (used to read Webull's own dollar total; any other answer is
// refused).
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { makeRequest, env, requireToolkit, environment, orderQuantity, isQuantityText, QUANTITY_STEP } from './_shared.mjs';

export const WEBULL_HOST = { us: { live: 'api.webull.com', paper: 'api.sandbox.webull.com' }, hk: { live: 'api.webull.hk', paper: 'api.sandbox.webull.hk' } };
// Like Python's quote(safe=''): encodeURIComponent leaves !'()* alone, Webull's signer doesn't.
const quote = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Webull signature: query params plus the signing headers (and host), sorted and joined k=v&...; then path & that
 * & the uppercase body hash; percent-encoded; HMAC keyed by secret + "&", base64. US: SHA-256, HK: SHA-1 with MD5.
 */
export function webullSignature({ region = 'us', secret, path, params, body }) {
  const [hmac, bodyHash] = region === 'hk' ? ['sha1', 'md5'] : ['sha256', 'sha256'];
  const str1 = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&');
  const str3 = body === undefined ? `${path}&${str1}` : `${path}&${str1}&${createHash(bodyHash).update(body).digest('hex').toUpperCase()}`;
  return createHmac(hmac, `${secret}&`).update(quote(str3)).digest('base64');
}

export function webullRequest({ appKey, secret, region = 'us', mode = 'paper', fetchImpl, now = Date.now, nonce = () => randomUUID().replace(/-/g, '') }) {
  const host = WEBULL_HOST[region][mode];
  return makeRequest({ base: `https://${host}`, fetchImpl, sign: ({ path, query, body }) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = { 'x-app-key': appKey, 'x-signature-algorithm': region === 'hk' ? 'HMAC-SHA1' : 'HMAC-SHA256', 'x-signature-version': '1.0',
      'x-signature-nonce': nonce(), 'x-timestamp': new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    const params = { ...Object.fromEntries(new URLSearchParams(query)), ...headers, host };
    return { body: text, headers: { ...headers, 'x-signature': webullSignature({ region, secret, path, params, body: text }), 'x-version': 'v3',
      ...(text !== undefined ? { 'Content-Type': 'application/json' } : {}) } };
  } });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const DECIMAL = /^\d+(\.\d+)?$/;
const SYMBOL = /^[A-Z][A-Z0-9]{0,9}(?:\.[A-Z])?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const TIME_IN_FORCE = ['DAY', 'GTC'];
const ORDER_KEYS = ['client_order_id', 'combo_type', 'entrust_type', 'instrument_type', 'limit_price', 'market', 'order_type', 'quantity', 'side', 'support_trading_session', 'symbol', 'time_in_force'];
const SIDES = { buy: 'BUY', sell: 'SELL' };
const cents = v => Math.max(0, Math.ceil(v * 100 - 1e-9) / 100);
/**
 * The most an order can cost in fees on Webull US, each part rounded up to the cent: no commission, the CAT fee, and
 * on sales the SEC fee and FINRA's TAF.
 */
export function webullFeeBound(side, quantity, price) {
  const value = quantity * price;
  return cents(Math.max(quantity * 0.000035, value * 0.000003)) + (side === 'sell' ? cents(value * 0.0000206) + cents(Math.min(quantity * 0.000166, 8.3)) : 0);
}
/** How far back the last trade may be for the market to count as open: catches holidays and early closes. */
const RECENT_TRADE_MS = 5 * 60_000;
/** US price step (SEC Rule 612) for this price, with the band it holds in. */
const stepFor = price => (price >= 1 ? { tick: 0.01, places: 2, min: 1, max: 1e9 } : { tick: 0.0001, places: 4, min: 0.0001, max: 1 });
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than Webull takes for this stock (${places}). No order was sent.`);
  return text;
}
function answer(r, what) {
  if (r.status !== 200 || r.body === null || typeof r.body !== 'object') throw new Error(`Webull didn't answer ${what} (${r.status}${obj(r.body).error_code ? `: ${String(obj(r.body).error_code).slice(0, 80)}` : ''}). No order was sent.`);
  return r.body;
}
/** A list Webull sends either bare or under `data`. Anything else is unclear. */
function listOf(body, what, key = 'data') {
  const list = Array.isArray(body) ? body : obj(body)[key];
  if (!Array.isArray(list)) throw new Error(`Webull's answer for ${what} wasn't a list. No order was sent.`);
  return list.map(obj);
}
/** Regular US hours: a weekday from 9:30 to 16:00 New York time. */
function regularHours(at) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(p => [p.type, p.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return !['Sat', 'Sun'].includes(parts.weekday) && minute >= 570 && minute < 960;
}

/** The trading half of the connection: Webull's state, the exact order, Webull's preview, one send and lookup. */
export function webullTrading({ request, accountId, region = 'us', environment: mode, now = Date.now }) {
  function guard() {
    if (region !== 'us') throw new Error('This sample trades on Webull US only: a Webull HK account keeps its books in Hong Kong dollars and Webull doesn\'t say which currency its fee estimate is in, so Galore can\'t check the trade in dollars. No order was sent.');
    if (!accountId) throw new Error('Set WEBULL_ACCOUNT_ID in your bot\'s environment to trade. No order was sent.');
  }
  const ordersOf = body => listOf(body, 'your open orders', Array.isArray(obj(body).orders) ? 'orders' : 'data').flatMap(o => (Array.isArray(o.orders) ? o.orders.map(obj) : [o]));
  async function openOrders() {
    const all = [];
    let key;
    for (let page = 0; page < 10; page++) {
      const body = answer(await request('GET', '/trading/orders/open-orders/list', { query: { account_id: accountId, ...(key ? { pagination_key: key } : {}) } }), 'your open orders');
      const items = ordersOf(body);
      all.push(...items);
      const next = obj(body).pagination_key;
      if (!items.length || typeof next !== 'string' || !next || next === key) return all;
      key = next;
    }
    throw new Error('You have more open orders than this sample reads. No order was sent.');
  }

  /** Webull's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const size = num(o.total_quantity), done = num(o.filled_quantity) || 0, avg = num(o.filled_price), id = String(o.order_id ?? '');
    if (intent && (o.symbol !== intent.instrument || o.side !== SIDES[intent.side] || o.order_type !== 'LIMIT' || Math.abs(size - intent.quantity) > 1e-9 || Math.abs(num(o.limit_price) - intent.limitPrice) > 1e-9)) throw new Error(`Webull's order ${id} doesn't match this trade. Galore left it alone.`);
    if (!id || !Number.isFinite(size) || size <= 0) throw new Error(`Webull's order ${id} is missing its id or size. Galore will read it again.`);
    if (done > 0 && !(avg > 0)) throw new Error(`Webull's order ${id} has fills without a price. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 ? avg : null };
    const all = done >= size - 1e-9;
    switch (o.status) {
      case 'PENDING': case 'SUBMITTED': case 'PARTIAL_FILLED':
        return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Webull filled ${done} of ${size} so far.` : 'Webull has the order.' };
      case 'FILLED': return { ...base, state: all ? 'filled' : 'partially_filled', message: all ? `Webull filled all ${size}.` : `Webull filled ${done} of ${size} so far.` };
      case 'CANCELLED': return { ...base, state: 'canceled', message: `Webull cancelled the order${done > 0 ? ` after filling ${done} of ${size}` : ''}.` };
      case 'FAILED': return { ...base, state: done > 0 ? 'canceled' : 'rejected', message: `Webull did not complete the order${done > 0 ? ` after filling ${done} of ${size}` : ''}.` };
      default: throw new Error(`Webull reported an unknown order status for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact body Webull will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const p = obj(payload), list = Array.isArray(p.new_orders) ? p.new_orders : [], o = obj(list[0]);
    if (JSON.stringify(Object.keys(p).sort()) !== '["account_id","new_orders"]' || list.length !== 1 || JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(ORDER_KEYS)) throw new Error('Unexpected Webull order fields.');
    if (p.account_id !== accountId || o.combo_type !== 'NORMAL' || o.entrust_type !== 'QTY' || o.instrument_type !== 'EQUITY' || o.market !== 'US' || o.order_type !== 'LIMIT' || o.support_trading_session !== 'CORE' || !['BUY', 'SELL'].includes(o.side) || !TIME_IN_FORCE.includes(o.time_in_force) || !SYMBOL.test(o.symbol)) throw new Error('Unexpected Webull order.');
    if (![o.limit_price, o.quantity, o.client_order_id].every(v => typeof v === 'string') || !DECIMAL.test(o.limit_price) || !(Number(o.limit_price) > 0) || !isQuantityText(o.quantity) || !/^[0-9a-f]{32}$/.test(o.client_order_id)) throw new Error('Unexpected Webull order values.');
    return { instrument: o.symbol, side: o.side === 'BUY' ? 'buy' : 'sell', quantity: Number(o.quantity), limitPrice: Number(o.limit_price), orderType: 'limit', timeInForce: o.time_in_force, clientOrderId: `galore-${o.client_order_id}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      guard();
      if (!SYMBOL.test(intent.instrument)) throw new Error(`Use the stock's US symbol, such as AAPL. "${intent.instrument}" isn't one. No order was sent.`);
      const account = listOf(answer(await request('GET', '/trading/accounts/list'), 'the account list'), 'the account list').find(a => a.account_id === accountId);
      if (!account) throw new Error(`Webull doesn't list account ${accountId} for this app. No order was sent.`);
      const stock = listOf(answer(await request('GET', '/trading/instruments/stocks/profiles/list', { query: { category: 'US_STOCK', symbols: intent.instrument } }), 'the stock details'), 'the stock details').filter(i => i.symbol === intent.instrument);
      if (stock.length !== 1) throw new Error(`Webull doesn't list one US stock ${intent.instrument}. No order was sent.`);
      if (stock[0].currency !== 'USD') throw new Error(`${intent.instrument} isn't priced in US dollars at Webull. No order was sent.`);
      if (num(stock[0].lot_size) !== 1) throw new Error(`Webull trades ${intent.instrument} in lots this sample doesn't handle. No order was sent.`);
      const quotes = listOf(answer(await request('GET', '/market-data/stocks/snapshots/list', { query: { category: 'US_STOCK', symbols: intent.instrument } }), 'the price'), 'the price').filter(q => q.symbol === intent.instrument);
      const bid = num(quotes[0]?.bid), ask = num(quotes[0]?.ask), traded = num(quotes[0]?.last_trade_time);
      if (quotes.length !== 1 || !(bid > 0) || !(ask > 0)) throw new Error(`Webull didn't send a bid and ask for ${intent.instrument}. Check your OpenAPI market data subscription. No order was sent.`);
      const balance = obj(answer(await request('GET', '/trading/assets/balances/get', { query: { account_id: accountId } }), 'your balance'));
      const dollars = (Array.isArray(balance.account_currency_assets) ? balance.account_currency_assets : []).map(obj).filter(a => a.currency === 'USD');
      if (balance.total_asset_currency !== 'USD' || dollars.length !== 1) throw new Error('Webull didn\'t report this account in US dollars. No order was sent.');
      const power = num(dollars[0].buying_power), cash = num(dollars[0].cash_balance);
      if (!Number.isFinite(power) || !Number.isFinite(cash)) throw new Error('Webull didn\'t report your buying power. No order was sent.');
      const positions = listOf(answer(await request('GET', '/trading/assets/positions/list', { query: { account_id: accountId } }), 'your positions'), 'your positions');
      const held = positions.filter(p => p.symbol === intent.instrument && p.instrument_type === 'EQUITY').reduce((n, p) => n + num(p.quantity), 0);
      if (!Number.isFinite(held)) throw new Error('Webull didn\'t report how many shares you hold. No order was sent.');
      // Shares already promised to open sell orders can't be sold again.
      const promised = (await openOrders()).filter(o => o.symbol === intent.instrument && o.side === 'SELL').reduce((n, o) => n + (num(o.total_quantity) || 0) - (num(o.filled_quantity) || 0), 0);
      const s = stepFor(intent.limitPrice);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: ['CASH', 'MARGIN'].includes(account.account_type), jurisdictionAllowed: true,
        // Webull documents no market-hours endpoint: open only in regular hours when the stock has just traded.
        sessionOpen: regularHours(checkedAt) && Number.isFinite(traded) && checkedAt - traded <= RECENT_TRADE_MS && traded <= checkedAt + 60_000,
        instrumentTradable: stock[0].status === 'OC',
        // Money Galore can spend without borrowing: the smaller of Webull's buying power and the dollar cash.
        currency: 'USD', buyingPowerUsd: Math.max(0, Math.min(power, cash)), availableQuantity: Math.max(0, held - promised),
        tickSize: s.tick, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, minPrice: s.min, maxPrice: s.max,
        feeUpperBoundUsd: webullFeeBound(intent.side, intent.quantity, intent.limitPrice), supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      guard();
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Webull orders here are DAY or GTC, not ${intent.timeInForce}. No order was sent.`);
      return { account_id: accountId, new_orders: [{ client_order_id: id, combo_type: 'NORMAL', symbol: intent.instrument, instrument_type: 'EQUITY', market: 'US', order_type: 'LIMIT',
        limit_price: exact(intent.limitPrice, stepFor(intent.limitPrice).places, 'price'), quantity: orderQuantity(intent.quantity, 'Webull'), side: SIDES[intent.side], time_in_force: intent.timeInForce, entrust_type: 'QTY', support_trading_session: 'CORE' }] };
    },
    /** Webull's preview of this exact order: its estimated cost and fees, never placed. */
    async review(payload) {
      const order = inspect(payload);
      guard();
      const r = await request('POST', '/trading/orders/preview', { body: payload }), b = obj(r.body);
      if (b.order_id !== undefined) return { ok: false, message: 'Webull answered its preview with an order id. Galore won\'t send another; check it in Webull.' };
      if (r.status !== 200) return { ok: false, message: `Webull would refuse this order: ${String(b.message ?? b.error_code ?? `answer ${r.status}`).slice(0, 300)}.` };
      const fee = num(b.estimated_transaction_fee), bound = webullFeeBound(order.side, order.quantity, order.limitPrice);
      if (!(fee >= 0) || !Number.isFinite(num(b.estimated_cost))) return { ok: false, message: 'Webull\'s preview didn\'t show the cost and fees, so Galore can\'t bound them. Nothing was sent.' };
      if (fee > bound + 1e-9) return { ok: false, message: `Webull estimates $${fee} in fees, more than the $${bound} Galore allowed for. Nothing was sent.` };
      return { ok: true, message: `Webull previewed this exact order without placing it (estimated fees $${fee}).` };
    },
    /**
     * Places the order once. Only a rate-limit refusal is documented as processing nothing; any other answer that
     * isn't a clear acceptance is unknown, and Galore reads the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      const order = inspect(payload);
      guard();
      const r = await request('POST', '/trading/orders/place', { signal: gate?.signal, body: payload }), b = obj(r.body), id = order.clientOrderId.slice('galore-'.length);
      if (r.status === 200 && b.client_order_id === id && typeof b.order_id === 'string' && b.order_id)
        return { state: 'accepted', orderId: b.order_id, filledQuantity: 0, averageFillPrice: null, message: 'Webull accepted the order.' };
      if (r.status === 429) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: 'Webull refused the order because of its request limit. Nothing was placed.' };
      throw new Error(`Webull's answer was unclear (${r.status}${b.error_code ? ` ${String(b.error_code).slice(0, 80)}` : ''}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Reads the original order by Galore's client id. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      guard();
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      const r = await request('GET', '/trading/orders/get', { query: { account_id: accountId, client_order_id: id } });
      const body = r.status === 404 ? { client_order_id: id, orders: [] } : obj(answer(r, 'the order lookup'));
      // Webull puts the client id on the outer object; only an answer for this exact id counts, and an inner order
      // naming another id is never taken for this one.
      if (body.client_order_id !== id) throw new Error('Webull answered for a different order id. Galore left it alone.');
      const found = listOf(body, 'the order lookup', 'orders').filter(o => o.client_order_id === undefined || o.client_order_id === id);
      if (found.length > 1) throw new Error('Webull returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      return previous.state === 'unknown'
        ? { ...previous, message: 'Webull has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /**
     * What is held on Webull in dollars, for a limit across all brokers. On HK, where this sample doesn't trade, it is
     * Webull's own dollar total of the account's market value, so the HK connection never blocks buys elsewhere when
     * Webull can say it; if Webull answers in another currency, it can't be counted and those buys stop.
     */
    async holdings() {
      if (!accountId) throw new Error('Set WEBULL_ACCOUNT_ID in your bot\'s environment so Galore can read what you hold.');
      if (region !== 'us') {
        const b = obj(answer(await request('GET', '/trading/assets/balances/get', { query: { account_id: accountId, total_asset_currency: 'USD' } }), 'your balance'));
        const v = num(b.total_market_value);
        if (b.total_asset_currency !== 'USD' || !Number.isFinite(v)) throw new Error('Webull didn\'t give what you hold in US dollars, so it can\'t be counted.');
        return { investedUsd: Math.abs(v) };
      }
      let investedUsd = 0;
      for (const p of listOf(answer(await request('GET', '/trading/assets/positions/list', { query: { account_id: accountId } }), 'your positions'), 'your positions')) {
        if (p.currency !== 'USD') throw new Error(`You hold ${String(p.symbol)} in another currency, so what you hold can't be counted in dollars.`);
        // An option contract covers 100 shares; any other kind of holding isn't one this sample can value.
        const size = { EQUITY: 1, OPTION: 100 }[p.instrument_type];
        if (!size) throw new Error(`You hold ${String(p.symbol)} as ${String(p.instrument_type)}, which this sample can't value in dollars.`);
        const v = num(p.quantity) * num(p.last_price) * size;
        if (!Number.isFinite(v)) throw new Error(`Webull didn't send a value for ${String(p.symbol)}.`);
        investedUsd += Math.abs(v);
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), appKey = env('WEBULL_APP_KEY');
  const region = process.env.WEBULL_REGION === 'hk' ? 'hk' : 'us', tradingAccount = process.env.WEBULL_ACCOUNT_ID || undefined;
  const request = webullRequest({ appKey, secret: env('WEBULL_APP_SECRET'), region, mode, ...(galore.fetchImpl ? { fetchImpl: galore.fetchImpl } : {}) });
  const accountId = tradingAccount ?? `app-${appKey.slice(0, 8)}`;
  return { id: 'webull-bot', venue: 'Webull', environment: mode, accountId, binding: `sample:webull:${region}:${appKey.slice(0, 8)}:${accountId}:orders-v1`, approvalOrigins: ['https://www.webull.com'],
    capabilities: { assetClass: 'equity', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP },
    ...webullTrading({ request, accountId: tradingAccount, region, environment: mode }),
    setupCheck: () => probeBrokerSetup({ broker: 'webull', request }) };
}

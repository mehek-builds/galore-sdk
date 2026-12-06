// Sample Coinbase Advanced Trade bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Coinbase Advanced Trade has no paper account, so every order this module sends is a real order with real money.
// Galore sends nothing from a live connection unless the operator turned live trading on (GALORE_EXISTING_LIVE_ENABLED=1
// for the process running `galore attach`), and every order still has to pass the member's signed limits first.
//
// How an order goes out:
// - snapshot reads Coinbase's own state for that product: its status flags and increments, the best bid and ask,
//   available balances (Coinbase reports them net of holds) and the account's fee tier. Any unclear answer stops the trade.
// - compile writes the exact Create Order body; inspect decodes it back independently, and Galore compares the two.
// - review sends that exact order (without the client id) to Coinbase's preview endpoint, which checks it and returns
//   possible failure reasons. It places nothing.
// - submit places it once, tagged with Galore's client id (client_order_id). If the answer is lost, lookup finds the same
//   order by that id. Nothing here ever sends an order twice or cancels one.
//
// Client id mapping: Galore's id is "galore-" plus 32 hex characters. Coinbase gets those 32 characters written as a
// UUID (8-4-4-4-12, lower case), the form its own examples use. Lookup compares the dashes-removed id exactly.
//
// Environment: COINBASE_KEY_NAME (organizations/.../apiKeys/...), COINBASE_PRIVATE_KEY (PEM; \n escapes are fine).
// Use a CDP API key of type ECDSA with "View" and "Trade" permissions, never "Transfer". Orders use Coinbase product
// ids such as BTC-USD, spot products quoted in US dollars only.
//
// Sources (Coinbase Advanced Trade API reference, read 2026-12-05):
// - Create Order: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/create-order
//   (a client_order_id that is not unique creates no order and returns the existing one).
// - Preview Order: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/preview-orders
// - List Orders (no client_order_id filter, so lookup filters itself):
//   https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/list-orders
//   order_placement_source filters to one source and defaults to RETAIL_ADVANCED; no value is documented as "all", so
//   lookup reads each documented source (UNKNOWN_PLACEMENT_SOURCE, RETAIL_SIMPLE, RETAIL_ADVANCED) in turn. The answer
//   carries proof_token_required; when it is true the list may be incomplete, so lookup stops instead of reading it.
// - Get Order: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/get-order
// - Get Product: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/products/get-product
// - Best Bid/Ask: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/products/get-best-bid-ask
// - List Accounts: https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/accounts/list-accounts
// - Transaction Summary (fee tier): https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/fees/get-transaction-summary
// Unconfirmed: the fee rate units. The reference shows taker_fee_rate as '0.0010' without units; it is read as a fraction
// (0.0010 = 0.1%). If it were a percent, this reading would overstate the fee, which only blocks trades, never hides cost.
// Unconfirmed: that preview never places an order (the reference says only "Preview an order"). If a preview answer ever
// carries an order id, review stops the trade and never sends a second order.
import { createPrivateKey, randomBytes, createSign } from 'node:crypto';
import { makeRequest, env, requireToolkit, liveOnly } from './_shared.mjs';

const b64url = buf => Buffer.from(buf).toString('base64url');

/** A fresh ES256 JWT for one request: uri is "METHOD api.coinbase.com/path", valid for two minutes. */
export function coinbaseJwt({ keyName, privateKeyPem, method, path, now = Date.now, nonce = randomBytes(16).toString('hex') }) {
  const t = Math.floor(now() / 1000);
  const header = { alg: 'ES256', kid: keyName, nonce, typ: 'JWT' };
  const payload = { sub: keyName, iss: 'cdp', nbf: t, exp: t + 120, uri: `${method} api.coinbase.com${path}` };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = createPrivateKey(privateKeyPem.replace(/\\n/g, '\n'));
  const signer = createSign('SHA256'); signer.update(input);
  return `${input}.${b64url(signer.sign({ key, dsaEncoding: 'ieee-p1363' }))}`;
}

export function coinbaseRequest({ keyName, privateKeyPem, fetchImpl, now }) {
  return makeRequest({ base: 'https://api.coinbase.com', fetchImpl, sign: ({ method, path, body }) => ({
    headers: { Authorization: `Bearer ${coinbaseJwt({ keyName, privateKeyPem, method, path, now })}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const PRODUCT = /^[A-Z0-9]{1,20}-[A-Z0-9]{1,20}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/;
/** Galore's time in force and the Coinbase limit configuration that carries it. */
const CONFIG = { GTC: 'limit_limit_gtc', IOC: 'sor_limit_ioc' };
const TIME_IN_FORCE = Object.keys(CONFIG);
/** Every order_placement_source the List Orders reference documents; the filter takes one at a time. */
const PLACEMENT_SOURCES = ['UNKNOWN_PLACEMENT_SOURCE', 'RETAIL_SIMPLE', 'RETAIL_ADVANCED'];
const PAYLOAD_KEYS = ['client_order_id', 'order_configuration', 'product_id', 'side'];
const MAX_PAGES = 20;
/**
 * Failure reasons that mean Coinbase refused the order before placing anything. DUPLICATE_CLIENT_ORDER_ID is not here:
 * it means an order with this id exists, so it is looked up instead. Anything not listed is unclear.
 */
const REFUSALS = new Set(['UNSUPPORTED_ORDER_CONFIGURATION', 'INVALID_SIDE', 'INVALID_PRODUCT_ID', 'INVALID_SIZE_PRECISION', 'INVALID_PRICE_PRECISION',
  'INSUFFICIENT_FUND', 'INSUFFICIENT_FUNDS', 'ORDER_ENTRY_DISABLED', 'INELIGIBLE_PAIR', 'INVALID_LIMIT_PRICE_POST_ONLY', 'INVALID_LIMIT_PRICE',
  'UNTRADABLE_PRODUCT', 'GEOFENCING_RESTRICTION', 'LIMIT_PRICE_TOO_FAR_FROM_MARKET', 'LIMIT_ORDER_PRICE_EXCEEDS_PRICE_BAND_ON_BUY',
  'LIMIT_ORDER_PRICE_EXCEEDS_PRICE_BAND_ON_SELL', 'PRODUCT_TRADING_HALTED', 'TRADING_DISABLED']);
/** Decimal places of a step as written (0.5 has one, 0.00005 has five), not a rounded log. */
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as an exact decimal string on the step, or a refusal naming the step. */
export function onStep(value, stepText, what) {
  const places = placesOf(stepText), step = Number(stepText);
  if (!Number.isFinite(places) || !(step > 0)) throw new Error(`Coinbase didn't give a usable step for the ${what}. No order was sent.`);
  const units = Math.round(value / step);
  if (!Number.isSafeInteger(units) || units <= 0 || Math.abs(value / step - units) > 1e-7) throw new Error(`The ${what} ${value} isn't in Coinbase's steps of ${stepText}. No order was sent.`);
  const digits = (BigInt(units) * BigInt(Math.round(step * 10 ** places))).toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
}
const uuidOf = hex => hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/** Coinbase's answer as an object, or a thrown error. */
function ok(r, what) {
  if (r.status !== 200 || !r.body || typeof r.body !== 'object' || Array.isArray(r.body)) throw new Error(`Coinbase didn't answer ${what} (${r.status}). No order was sent.`);
  return r.body;
}

/** The trading half of the connection: Coinbase's state, the exact order, its preview, one send and lookup. */
export function coinbaseTrading({ request, accountId, now = Date.now }) {
  const products = new Map();
  async function productInfo(instrument) {
    if (!PRODUCT.test(instrument)) throw new Error(`Use Coinbase's product id, such as BTC-USD. "${instrument}" isn't one. No order was sent.`);
    const p = ok(await request('GET', `/api/v3/brokerage/products/${instrument}`), 'the product details');
    if (p.product_id !== instrument) throw new Error(`Coinbase answered for ${String(p.product_id)} instead of ${instrument}. No order was sent.`);
    if (p.quote_currency_id !== 'USD') throw new Error(`${instrument} isn't priced in US dollars, and Galore checks every trade in dollars. Use a USD product. No order was sent.`);
    if (p.product_type !== 'SPOT') throw new Error(`${instrument} isn't a spot product. No order was sent.`);
    for (const k of ['base_increment', 'price_increment', 'base_min_size']) if (!DECIMAL.test(String(p[k])) || !(num(p[k]) >= 0)) throw new Error(`Coinbase's details for ${instrument} are incomplete. No order was sent.`);
    if (!(num(p.base_increment) > 0) || !(num(p.price_increment) > 0)) throw new Error(`Coinbase's details for ${instrument} are incomplete. No order was sent.`);
    const info = { id: p.product_id, base: String(p.base_currency_id), raw: p };
    products.set(instrument, info);
    return info;
  }
  async function pages(path, key, query = {}) {
    const out = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const b = ok(await request('GET', path, { query: { ...query, ...(cursor ? { cursor } : {}) } }), 'the list');
      if (b.proof_token_required === true) throw new Error('Coinbase asked for a proof token before listing these, so the list could not be read in full.');
      if (!Array.isArray(b[key])) throw new Error(`Coinbase's list had no ${key}. No order was sent.`);
      out.push(...b[key]);
      if (b.has_next !== true) return out;
      if (typeof b.cursor !== 'string' || !b.cursor) throw new Error('Coinbase said there was more but gave no cursor. No order was sent.');
      cursor = b.cursor;
    }
    throw new Error(`Coinbase's list ran past ${MAX_PAGES} pages, so it couldn't be read in full.`);
  }
  const accounts = () => pages('/api/v3/brokerage/accounts', 'accounts', { limit: '250' });
  /** What is available in one currency, net of holds as Coinbase reports it. */
  function available(list, currency) {
    let total = 0;
    for (const a of list.map(obj).filter(a => a.currency === currency)) {
      const b = obj(a.available_balance), v = num(b.value);
      if (b.currency !== currency || !Number.isFinite(v)) throw new Error(`Coinbase's ${currency} balance is unclear. No order was sent.`);
      total += Math.max(0, v);
    }
    return total;
  }

  /** Coinbase's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const id = String(o.order_id ?? ''), cfg = obj(o.order_configuration), keys = Object.keys(cfg), c = obj(cfg[keys[0]]);
    const size = num(c.base_size), price = num(c.limit_price), done = num(o.filled_size), avg = num(o.average_filled_price);
    if (!id) throw new Error("Coinbase's order has no id. Galore will read it again.");
    if (intent && (o.product_id !== intent.instrument || o.side !== intent.side.toUpperCase() || keys.length !== 1 || keys[0] !== CONFIG[intent.timeInForce] || Math.abs(size - intent.quantity) > 1e-12 || Math.abs(price - intent.limitPrice) > 1e-12)) throw new Error(`Coinbase's order ${id} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(size) || !Number.isFinite(done)) throw new Error(`Coinbase's order ${id} is missing its size. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 && avg > 0 ? avg : null };
    if (done > 0 && base.averageFillPrice === null) throw new Error(`Coinbase's order ${id} filled without a price. Galore will read it again.`);
    const why = o.reject_message || o.cancel_message || o.reject_reason;
    switch (o.status) {
      case 'PENDING': case 'QUEUED': case 'OPEN': case 'CANCEL_QUEUED': case 'EDIT_QUEUED':
        return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Coinbase filled ${done} of ${size} so far.` : 'Coinbase has the order on the book.' };
      case 'FILLED':
        if (Math.abs(done - size) > 1e-12) throw new Error(`Coinbase says order ${id} filled but reports ${done} of ${size}. Galore will read it again.`);
        return { ...base, state: 'filled', message: `Coinbase filled all ${size}.` };
      case 'CANCELLED': case 'EXPIRED':
        return { ...base, state: 'canceled', message: `Coinbase ${o.status === 'EXPIRED' ? 'expired' : 'cancelled'} the order${done > 0 ? ` after filling ${done} of ${size}` : ''}${why ? ` (${String(why).slice(0, 200)})` : ''}.` };
      case 'FAILED':
        if (done > 0) throw new Error(`Coinbase says order ${id} failed after filling ${done}. Galore will read it again.`);
        return { ...base, state: 'rejected', message: `Coinbase didn't place the order${why ? ` (${String(why).slice(0, 200)})` : ''}.` };
      default: throw new Error(`Coinbase reported an unknown order status for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact body Coinbase will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Coinbase order fields.');
    const cfg = obj(o.order_configuration), keys = Object.keys(cfg);
    if (keys.length !== 1 || !TIME_IN_FORCE.some(t => CONFIG[t] === keys[0])) throw new Error('Unexpected Coinbase order type.');
    const tif = TIME_IN_FORCE.find(t => CONFIG[t] === keys[0]), c = obj(cfg[keys[0]]);
    const want = tif === 'GTC' ? ['base_size', 'limit_price', 'post_only'] : ['base_size', 'limit_price'];
    if (JSON.stringify(Object.keys(c).sort()) !== JSON.stringify(want) || (tif === 'GTC' && c.post_only !== false)) throw new Error('Unexpected Coinbase order configuration.');
    if (!PRODUCT.test(o.product_id) || !['BUY', 'SELL'].includes(o.side)) throw new Error('Unexpected Coinbase order.');
    if (typeof c.base_size !== 'string' || typeof c.limit_price !== 'string' || !DECIMAL.test(c.base_size) || !DECIMAL.test(c.limit_price) || !(Number(c.base_size) > 0) || !(Number(c.limit_price) > 0)) throw new Error('Unexpected Coinbase order values.');
    const m = UUID.exec(o.client_order_id);
    if (!m) throw new Error('Unexpected Coinbase client order id.');
    return { instrument: o.product_id, side: o.side.toLowerCase(), quantity: Number(c.base_size), limitPrice: Number(c.limit_price), orderType: 'limit', timeInForce: tif, clientOrderId: `galore-${m.slice(1).join('')}` };
  }

  async function findById(id, hex, intent) {
    const b = ok(await request('GET', `/api/v3/brokerage/orders/historical/${encodeURIComponent(id)}`), 'the order lookup'), o = obj(b.order);
    if (o.order_id !== id || String(o.client_order_id ?? '').replace(/-/g, '').toLowerCase() !== hex) throw new Error(`Coinbase's order ${id} doesn't carry Galore's id. Galore left it alone.`);
    return progressOf(o, intent);
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const p = await productInfo(intent.instrument);
      const [book, list, summary] = await Promise.all([
        request('GET', '/api/v3/brokerage/best_bid_ask', { query: { product_ids: p.id } }), accounts(),
        request('GET', '/api/v3/brokerage/transaction_summary', { query: { product_type: 'SPOT' } }),
      ]);
      const pb = (Array.isArray(ok(book, 'the price').pricebooks) ? book.body.pricebooks : []).map(obj).find(x => x.product_id === p.id);
      const bid = num(obj(pb?.bids?.[0]).price), ask = num(obj(pb?.asks?.[0]).price);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Coinbase didn't send a bid and ask for ${p.id}. No order was sent.`);
      const tier = obj(ok(summary, 'your fee').fee_tier);
      // The highest fee this account could pay: the larger of its taker and maker rates, read as fractions.
      const rates = [tier.taker_fee_rate, tier.maker_fee_rate].map(num);
      if (!rates.every(r => Number.isFinite(r) && r >= 0)) throw new Error(`Coinbase didn't report your fee for ${p.id}. No order was sent.`);
      const fee = Math.max(...rates);
      const r = p.raw;
      return {
        accountId, environment: 'live', checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        // Cancel-only and auction modes refuse new limit orders; post-only mode refuses orders that could take.
        sessionOpen: r.status === 'online' && r.cancel_only === false && r.auction_mode !== true,
        instrumentTradable: r.trading_disabled === false && r.post_only === false && r.is_disabled !== true && r.view_only !== true,
        currency: 'USD', buyingPowerUsd: available(list, 'USD'), availableQuantity: available(list, p.base),
        tickSize: num(r.price_increment), quantityStep: num(r.base_increment), minQuantity: num(r.base_min_size), minPrice: num(r.price_increment), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * fee, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const hex = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!hex) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Coinbase orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const p = products.get(intent.instrument) ?? await productInfo(intent.instrument);
      const c = { base_size: onStep(intent.quantity, p.raw.base_increment, 'quantity'), limit_price: onStep(intent.limitPrice, p.raw.price_increment, 'price') };
      return { client_order_id: uuidOf(hex), product_id: p.id, side: intent.side.toUpperCase(), order_configuration: { [CONFIG[intent.timeInForce]]: intent.timeInForce === 'GTC' ? { ...c, post_only: false } : c } };
    },
    /** Coinbase's own preview of this exact order: checked, never placed. */
    async review(payload) {
      const order = inspect(payload), p = products.get(order.instrument) ?? await productInfo(order.instrument);
      const value = order.quantity * order.limitPrice, minValue = num(p.raw.quote_min_size), maxSize = num(p.raw.base_max_size);
      if (Number.isFinite(minValue) && value < minValue) return { ok: false, message: `Coinbase's smallest order on ${p.id} is worth $${minValue}; this one is worth $${value}. Nothing was sent.` };
      if (Number.isFinite(maxSize) && maxSize > 0 && order.quantity > maxSize) return { ok: false, message: `Coinbase's largest order on ${p.id} is ${maxSize}. Nothing was sent.` };
      const { client_order_id: _id, ...body } = obj(payload);
      const r = await request('POST', '/api/v3/brokerage/orders/preview', { body }), b = obj(r.body);
      // A preview never returns an order id. If it ever does, Coinbase placed it: never send a second one.
      if (b.order_id !== undefined || b.success_response !== undefined) return { ok: false, message: `Coinbase seems to have placed this order during its preview (${JSON.stringify(b.order_id ?? b.success_response).slice(0, 200)}). Galore won't send another; check it on Coinbase.` };
      if (r.status === 200 && Array.isArray(b.errs) && b.errs.length === 0 && b.order_total !== undefined) return { ok: true, message: 'Coinbase previewed this exact order without placing it.' };
      return { ok: false, message: `Coinbase would refuse this order: ${Array.isArray(b.errs) && b.errs.length ? b.errs.map(String).join(', ').slice(0, 500) : `answer ${r.status}`}.` };
    },
    /**
     * Places the order once. A clear refusal means nothing was placed; any other answer is unknown, and Galore finds
     * the order by its client id instead of sending again.
     */
    async submit(payload) {
      const order = inspect(payload);
      const r = await request('POST', '/api/v3/brokerage/orders', { body: payload }), b = obj(r.body), s = obj(b.success_response), e = obj(b.error_response);
      if (r.status === 200 && b.success === true && typeof s.order_id === 'string' && s.order_id) {
        if (s.client_order_id !== undefined && String(s.client_order_id).replace(/-/g, '').toLowerCase() !== order.clientOrderId.slice(7)) throw new Error(`Coinbase answered with an order for a different id. Galore will look the order up by its id; it is never sent twice.`);
        return { state: 'accepted', orderId: s.order_id, filledQuantity: 0, averageFillPrice: null, message: 'Coinbase accepted the order.' };
      }
      const reason = String(e.new_order_failure_reason ?? e.error ?? '');
      if (r.status === 200 && b.success === false && REFUSALS.has(reason)) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Coinbase refused the order: ${reason}${e.message ? ` (${String(e.message).slice(0, 300)})` : ''}.` };
      if (r.status === 401) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: "Coinbase didn't accept the bot's sign-in, so nothing was placed." };
      throw new Error(`Coinbase's answer was unclear (${reason || r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /**
     * Finds the original order by Galore's client id. With an order id already known it reads that order; otherwise it
     * reads this product's orders since shortly before the trade and keeps only the one carrying this id. Never sends or cancels.
     */
    async lookup(clientOrderId, previous, intent) {
      const hex = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!hex) throw new Error('Unexpected client order id.');
      if (previous.orderId) return findById(previous.orderId, hex, intent);
      if (!intent) throw new Error('Galore needs the trade to search Coinbase for it.');
      // Galore's deadline is at most five minutes after the order was made, so ten minutes before it covers the send.
      const start = new Date(intent.validUntil - 10 * 60_000).toISOString();
      // Orders placed through the API may not be RETAIL_ADVANCED (the filter's default), so every documented source is read.
      const list = [];
      for (const source of PLACEMENT_SOURCES) list.push(...await pages('/api/v3/brokerage/orders/historical/batch', 'orders', { product_ids: intent.instrument, order_side: intent.side.toUpperCase(), order_placement_source: source, start_date: start, limit: '100' }));
      // Only an order carrying this exact id counts, so another order is never taken for this one.
      // The same order read under two sources counts once (by its order id).
      const found = [...new Map(list.map(obj).filter(o => typeof o.client_order_id === 'string' && o.client_order_id.replace(/-/g, '').toLowerCase() === hex).map(o => [String(o.order_id), o])).values()];
      if (found.length > 1) throw new Error('Coinbase returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      return previous.state === 'unknown'
        ? { ...previous, message: 'Coinbase has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Coinbase in dollars, for a limit across all brokers. An asset without a USD price stops those buys. */
    async holdings() {
      const held = new Map();
      for (const a of (await accounts()).map(obj)) {
        if (a.currency === 'USD') continue;
        const amount = num(obj(a.available_balance).value) + (num(obj(a.hold).value) || 0);
        if (!Number.isFinite(amount)) throw new Error(`Coinbase's ${String(a.currency)} balance is unclear.`);
        if (amount > 0) held.set(String(a.currency), (held.get(String(a.currency)) ?? 0) + amount);
      }
      if (!held.size) return { investedUsd: 0 };
      const ids = [...held.keys()].map(c => `${c}-USD`);
      const books = ok(await request('GET', '/api/v3/brokerage/best_bid_ask', { query: ids.map(i => ['product_ids', i]) }), 'the prices').pricebooks;
      let investedUsd = 0;
      for (const [currency, amount] of held) {
        const bid = num(obj(obj((Array.isArray(books) ? books : []).map(obj).find(x => x.product_id === `${currency}-USD`)).bids?.[0]).price);
        if (!(bid > 0)) throw new Error(`Coinbase has no US dollar price for ${currency}, so what you hold can't be counted in dollars.`);
        investedUsd += amount * bid;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), keyName = env('COINBASE_KEY_NAME');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = coinbaseRequest({ keyName, privateKeyPem: env('COINBASE_PRIVATE_KEY'), ...(fetchImpl ? { fetchImpl } : {}) });
  const id = keyName.split('/').pop(), accountId = `key-${id}`;
  return { id: 'coinbase-bot', venue: 'Coinbase', environment: liveOnly('Coinbase'), accountId, binding: `sample:coinbase:${id}:orders-v1`, approvalOrigins: ['https://www.coinbase.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...coinbaseTrading({ request, accountId }),
    setupCheck: () => probeBrokerSetup({ broker: 'coinbase', request }) };
}

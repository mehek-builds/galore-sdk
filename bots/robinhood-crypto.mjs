// Sample Robinhood Crypto Trading API bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
// Robinhood doesn't say whether a key may trade, so the check confirms the sign-in and reads the account status.
//
// Robinhood has no paper account, so every order this module sends is a real order with real money. Galore sends
// nothing from a live connection unless the operator turned live trading on (GALORE_EXISTING_LIVE_ENABLED=1 for the
// process running `galore attach`), and every order still has to pass the member's signed limits first.
//
// Orders use Robinhood's v2 endpoints ("place crypto orders with fee tiers"): they report the account's fee ratio, so
// Galore knows the most a trade can cost, and they take a time in force for limit orders. The v1 order endpoint reports
// neither, so it isn't used.
//
// How an order goes out:
// - snapshot reads Robinhood's own state: the API trading account (status, buying power in USD, fee ratio), the trading
//   pair (status, increments, size limits), the best bid and ask, and what is available to sell. Any unclear answer
//   stops the trade.
// - compile writes the exact order (account number and body); inspect decodes it back independently, and Galore compares.
// - review: Robinhood has no check-only order endpoint (its estimated price is a quote, not a check of the order), so
//   Galore's own checks apply.
// - submit places it once, tagged with Galore's client id (client_order_id). If the answer is lost, lookup finds the same
//   order by that id. Nothing here ever sends an order twice or cancels one.
//
// Client id mapping: Robinhood's client_order_id is a UUID. Galore's id is "galore-" plus 32 hex characters; those 32
// characters are sent written as a UUID (8-4-4-4-12, lower case). Lookup compares the dashes-removed id exactly.
//
// Environment: ROBINHOOD_API_KEY, ROBINHOOD_PRIVATE_KEY (the base64 32-byte Ed25519 seed Robinhood had you create).
// Orders use Robinhood symbols such as BTC-USD, priced in US dollars, on pairs open to API trading.
//
// Sources (Robinhood Crypto Trading API reference, https://docs.robinhood.com/crypto/trading/, read 2026-12-05):
// - V2 Get Accounts: GET /api/v2/crypto/trading/accounts/ (status active/deactivated/sell_only, buying_power,
//   buying_power_currency, is_api_tradable, fee_tier_status.fee_ratio, where 0.0085 is a 0.85% fee).
// - V2 Get Trading Pairs: GET /api/v2/crypto/trading/trading_pairs/?symbol= (quote_code, asset_increment, quote_increment,
//   max_order_size, min_order_amount in USD, status, is_api_tradable).
// - V2 Get Best Price: GET /api/v2/crypto/marketdata/best_bid_ask/?symbol= (results: symbol, bid, ask).
// - V2 Get Holdings: GET /api/v2/crypto/trading/holdings/?account_number= (total_quantity, quantity_available_for_trading,
//   "not locked in pending orders").
// - V2 Place New Crypto Order: POST /api/v2/crypto/trading/orders/?account_number= with symbol, client_order_id (uuid,
//   "for idempotency validation"), side, type limit, limit_order_config {asset_quantity, limit_price, time_in_force gtc}.
// - V2 Get Orders: GET /api/v2/crypto/trading/orders/?account_number= filtered by symbol, side, type, created_at_start; no
//   client_order_id filter, so lookup filters itself. Order states: open, pending, partially_filled, filled, canceled, failed.
// - Get Crypto Order (v1, the only read of one order by id; v2 lists orders but has no read by id):
//   GET /api/v1/crypto/trading/orders/{order_id}/ (same order fields as the v2 list).
// - Fees: fee_ratio is "the current fee ratio applied to the value executed for each order", which doesn't say taker or
//   maker. Robinhood's fee tier help page (https://robinhood.com/us/en/support/articles/crypto-fee-tiers) calls the
//   standard fee the taker fee; its top published standard rate is 0.95% (a 2026 review of the schedule and Robinhood's
//   crypto order routing page, https://robinhood.com/us/en/support/articles/crypto-order-routing/, both give 0.00% to
//   0.95%; those pages were not read here directly). The fee bound uses the higher of fee_ratio and that 0.95% floor.
// - Errors: validation_error is 400, client_error other 4xx, server_error 5xx; each error has attr (the field) and detail.
//   Sell orders on accounts under backup withholding are refused with 422.
// Unconfirmed: the v2 trading pair status values (the v1 values are tradable, untradable, sellonly; only "tradable", and
// "sellonly" for sells, are taken); whether amounts may be sent as decimal strings (the reference types them as numbers,
// its own example request sends a string; strings are sent so the amounts stay exact); whether a client_order_id must
// be a version-4 UUID. Each fails safe: an unknown status stops the trade, and a refused id is a validation error on
// client_order_id, which is treated as unclear and looked up, never resent.
import { createPrivateKey, sign } from 'node:crypto';
import { makeRequest, env, requireToolkit, liveOnly } from './_shared.mjs';

/** Ed25519 over apiKey + timestamp + path + method + body, base64. Sign the exact body bytes that are sent. */
export function robinhoodSignature(seedBase64, apiKey, timestamp, path, method, body = '') {
  const seed = Buffer.from(seedBase64, 'base64');
  if (seed.length !== 32) throw new Error('ROBINHOOD_PRIVATE_KEY must be the base64 32-byte private key.');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  return sign(null, Buffer.from(`${apiKey}${timestamp}${path}${method}${body}`), key).toString('base64');
}

export function robinhoodRequest({ apiKey, privateKey, fetchImpl, now = Date.now }) {
  return makeRequest({ base: 'https://trading.robinhood.com', fetchImpl, sign: ({ method, path, query, body }) => {
    const ts = String(Math.floor(now() / 1000)), text = body === undefined ? undefined : JSON.stringify(body);
    const signedPath = path + (query ? `?${query}` : '');
    return { body: text, headers: { 'x-api-key': apiKey, 'x-timestamp': ts, 'x-signature': robinhoodSignature(privateKey, apiKey, ts, signedPath, method, text ?? ''),
      ...(text !== undefined ? { 'Content-Type': 'application/json' } : {}) } };
  } });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const SYMBOL = /^[A-Z0-9]{1,20}-USD$/;
const ACCOUNT = /^[A-Za-z0-9-]{1,64}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const UUID = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/;
const TIME_IN_FORCE = ['GTC'];
const PAYLOAD_KEYS = ['account_number', 'client_order_id', 'limit_order_config', 'side', 'symbol', 'type'];
const CONFIG_KEYS = ['asset_quantity', 'limit_price', 'time_in_force'];
const MAX_PAGES = 20;
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as an exact decimal string on the step, or a refusal naming the step. */
function onStep(value, stepText, what) {
  const places = placesOf(stepText), step = Number(stepText);
  if (!Number.isFinite(places) || !(step > 0)) throw new Error(`Robinhood didn't give a usable step for the ${what}. No order was sent.`);
  const units = Math.round(value / step);
  if (!Number.isSafeInteger(units) || units <= 0 || Math.abs(value / step - units) > 1e-7) throw new Error(`The ${what} ${value} isn't in Robinhood's steps of ${stepText}. No order was sent.`);
  const digits = (BigInt(units) * BigInt(Math.round(step * 10 ** places))).toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
}
const uuidOf = hex => hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const hexOf = id => (typeof id === 'string' && UUID.test(id.toLowerCase()) ? id.replace(/-/g, '').toLowerCase() : null);
function ok(r, what) {
  if (r.status !== 200 || !r.body || typeof r.body !== 'object' || Array.isArray(r.body)) throw new Error(`Robinhood didn't answer ${what} (${r.status}). No order was sent.`);
  return r.body;
}
const errorsOf = body => (Array.isArray(obj(body).errors) ? obj(body).errors.map(obj) : []);

/** Robinhood's top published standard (taker) crypto fee, 0.95%: the fee bound never goes below it. */
const FEE_FLOOR = 0.0095;
/** An error detail that speaks of the client id or an existing order may mean this order was already placed. */
const ABOUT_ID = /client[\s_-]*order[\s_-]*id|already exists|duplicate/i;

/** The trading half of the connection: Robinhood's state, the exact order, one send and lookup. */
export function robinhoodTrading({ request, accountId, now = Date.now }) {
  const pairs = new Map();
  /** Every page of a v2 list. Robinhood's `next` is a full URL; only its cursor is taken. */
  async function pages(path, query, what) {
    const out = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const b = ok(await request('GET', path, { query: { ...query, ...(cursor ? { cursor } : {}) } }), what);
      if (!Array.isArray(b.results)) throw new Error(`Robinhood's answer for ${what} had no results. No order was sent.`);
      out.push(...b.results.map(obj));
      if (b.next === null || b.next === undefined) return out;
      const next = new URL(String(b.next), 'https://trading.robinhood.com');
      cursor = next.searchParams.get('cursor');
      if (next.origin !== 'https://trading.robinhood.com' || !cursor) throw new Error(`Robinhood's next page for ${what} is unclear. No order was sent.`);
    }
    throw new Error(`Robinhood's list for ${what} ran past ${MAX_PAGES} pages, so it couldn't be read in full.`);
  }
  /** The one account Robinhood marks as the API trading account. */
  async function tradingAccount() {
    const found = (await pages('/api/v2/crypto/trading/accounts/', {}, 'your account')).filter(a => a.is_api_tradable === true);
    if (found.length !== 1 || !ACCOUNT.test(String(found[0].account_number ?? ''))) throw new Error(`Robinhood didn't name one API trading account (found ${found.length}). No order was sent.`);
    return found[0];
  }
  async function pairInfo(instrument) {
    if (!SYMBOL.test(instrument)) throw new Error(`Use Robinhood's symbol priced in dollars, such as BTC-USD. "${instrument}" isn't one. No order was sent.`);
    const p = (await pages('/api/v2/crypto/trading/trading_pairs/', { symbol: instrument }, 'the trading pair')).find(x => x.symbol === instrument);
    if (!p) throw new Error(`Robinhood has no trading pair ${instrument}. No order was sent.`);
    if (p.quote_code !== 'USD') throw new Error(`${instrument} isn't priced in US dollars. No order was sent.`);
    for (const k of ['asset_increment', 'quote_increment']) if (!DECIMAL.test(String(p[k])) || !(num(p[k]) > 0)) throw new Error(`Robinhood's details for ${instrument} are incomplete. No order was sent.`);
    const info = { symbol: p.symbol, asset: String(p.asset_code), raw: p };
    pairs.set(instrument, info);
    return info;
  }
  async function available(accountNumber, asset) {
    const rows = (await pages('/api/v2/crypto/trading/holdings/', { account_number: accountNumber, asset_code: asset }, 'your holdings')).filter(h => h.asset_code === asset);
    if (rows.length > 1) throw new Error(`Robinhood returned more than one ${asset} holding. No order was sent.`);
    if (!rows.length) return 0;
    const v = num(rows[0].quantity_available_for_trading); // net of what pending orders lock
    if (!Number.isFinite(v)) throw new Error(`Robinhood's ${asset} holding is unclear. No order was sent.`);
    return Math.max(0, v);
  }

  /** Robinhood's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const id = String(o.id ?? ''), c = obj(o.limit_order_config), size = num(c.asset_quantity), done = num(o.filled_asset_quantity), avg = num(o.average_price);
    if (!id) throw new Error("Robinhood's order has no id. Galore will read it again.");
    if (intent && (o.symbol !== intent.instrument || o.side !== intent.side || o.type !== 'limit' || (c.time_in_force !== undefined && c.time_in_force !== 'gtc') || Math.abs(size - intent.quantity) > 1e-12 || Math.abs(num(c.limit_price) - intent.limitPrice) > 1e-12)) throw new Error(`Robinhood's order ${id} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(size) || !Number.isFinite(done)) throw new Error(`Robinhood's order ${id} is missing its size. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 && avg > 0 ? avg : null };
    if (done > 0 && base.averageFillPrice === null) throw new Error(`Robinhood's order ${id} filled without a price. Galore will read it again.`);
    switch (o.state) {
      case 'pending': case 'open': case 'partially_filled':
        return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Robinhood filled ${done} of ${size} so far.` : 'Robinhood has the order.' };
      case 'filled':
        if (Math.abs(done - size) > 1e-12) throw new Error(`Robinhood says order ${id} filled but reports ${done} of ${size}. Galore will read it again.`);
        return { ...base, state: 'filled', message: `Robinhood filled all ${size}.` };
      case 'canceled':
        return { ...base, state: 'canceled', message: `Robinhood cancelled the order${done > 0 ? ` after filling ${done} of ${size}` : ''}.` };
      case 'failed':
        if (done > 0) throw new Error(`Robinhood says order ${id} failed after filling ${done}. Galore will read it again.`);
        return { ...base, state: 'rejected', message: "Robinhood didn't place the order." };
      default: throw new Error(`Robinhood reported an unknown order state for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact order Robinhood will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload), c = obj(o.limit_order_config);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS) || JSON.stringify(Object.keys(c).sort()) !== JSON.stringify(CONFIG_KEYS)) throw new Error('Unexpected Robinhood order fields.');
    if (!ACCOUNT.test(o.account_number) || !SYMBOL.test(o.symbol) || !['buy', 'sell'].includes(o.side) || o.type !== 'limit' || c.time_in_force !== 'gtc') throw new Error('Unexpected Robinhood order.');
    if (typeof c.asset_quantity !== 'string' || typeof c.limit_price !== 'string' || !DECIMAL.test(c.asset_quantity) || !DECIMAL.test(c.limit_price) || !(Number(c.asset_quantity) > 0) || !(Number(c.limit_price) > 0)) throw new Error('Unexpected Robinhood order values.');
    const m = UUID.exec(o.client_order_id);
    if (!m) throw new Error('Unexpected Robinhood client order id.');
    return { instrument: o.symbol, side: o.side, quantity: Number(c.asset_quantity), limitPrice: Number(c.limit_price), orderType: 'limit', timeInForce: 'GTC', clientOrderId: `galore-${m.slice(1).join('')}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const [account, p] = await Promise.all([tradingAccount(), pairInfo(intent.instrument)]);
      if (account.buying_power_currency !== 'USD') throw new Error("Robinhood didn't report buying power in US dollars. No order was sent.");
      const buyingPower = num(account.buying_power), fee = num(obj(account.fee_tier_status).fee_ratio);
      if (!Number.isFinite(buyingPower)) throw new Error("Robinhood didn't report your buying power. No order was sent.");
      if (!Number.isFinite(fee) || fee < 0) throw new Error("Robinhood didn't report your fee. No order was sent.");
      // fee_ratio isn't documented as the taker rate, so the bound never drops below Robinhood's top published taker fee.
      const feeBound = Math.max(fee, FEE_FLOOR);
      const [quote, held] = await Promise.all([
        pages('/api/v2/crypto/marketdata/best_bid_ask/', { symbol: p.symbol }, 'the price'), available(String(account.account_number), p.asset),
      ]);
      const q = quote.find(x => x.symbol === p.symbol) ?? {}, bid = num(q.bid), ask = num(q.ask);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Robinhood didn't send a bid and ask for ${p.symbol}. No order was sent.`);
      const r = p.raw, status = String(r.status);
      return {
        accountId, environment: 'live', checkedAt, connected: true, jurisdictionAllowed: true,
        // A sell-only account or pair still takes sells; anything else but active and tradable stops the trade.
        accountEligible: account.status === 'active' || (account.status === 'sell_only' && intent.side === 'sell'),
        sessionOpen: true, // crypto trades around the clock
        instrumentTradable: r.is_api_tradable === true && (status === 'tradable' || (status === 'sellonly' && intent.side === 'sell')),
        currency: 'USD', buyingPowerUsd: Math.max(0, buyingPower), availableQuantity: held,
        tickSize: num(r.quote_increment), quantityStep: num(r.asset_increment), minQuantity: num(r.asset_increment), minPrice: num(r.quote_increment), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * feeBound, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const hex = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!hex) throw new Error('Unexpected client order id. No order was sent.');
      if (intent.timeInForce !== 'GTC') throw new Error(`Robinhood orders here are GTC, not ${intent.timeInForce}. No order was sent.`);
      const [account, p] = await Promise.all([tradingAccount(), pairs.get(intent.instrument) ?? pairInfo(intent.instrument)]);
      return { account_number: String(account.account_number), symbol: p.symbol, client_order_id: uuidOf(hex), side: intent.side, type: 'limit',
        limit_order_config: { asset_quantity: onStep(intent.quantity, p.raw.asset_increment, 'quantity'), limit_price: onStep(intent.limitPrice, p.raw.quote_increment, 'price'), time_in_force: 'gtc' } };
    },
    /** Robinhood has no check-only order endpoint: Galore's own checks apply, and nothing is sent here. */
    async review(payload) {
      const order = inspect(payload), p = pairs.get(order.instrument) ?? await pairInfo(order.instrument);
      const value = order.quantity * order.limitPrice, minValue = num(p.raw.min_order_amount), maxSize = num(p.raw.max_order_size);
      if (!Number.isFinite(minValue) || !(maxSize > 0)) return { ok: false, message: `Robinhood didn't give the order size limits for ${p.symbol}. Nothing was sent.` };
      if (value < minValue) return { ok: false, message: `Robinhood's smallest order on ${p.symbol} is worth $${minValue}; this one is worth $${value}. Nothing was sent.` };
      if (order.quantity > maxSize) return { ok: false, message: `Robinhood's largest order on ${p.symbol} is ${maxSize}. Nothing was sent.` };
      return { ok: true, message: "Robinhood has no check-only order endpoint, so Galore's own checks applied: the exact order, Robinhood's increments and its order size limits." };
    },
    /**
     * Places the order once. A clear refusal means nothing was placed; any other answer is unknown, and Galore finds
     * the order by its client id instead of sending again.
     */
    async submit(payload) {
      const order = inspect(payload), { account_number, ...body } = payload;
      const r = await request('POST', '/api/v2/crypto/trading/orders/', { query: { account_number }, body }), b = obj(r.body), errors = errorsOf(b);
      if ((r.status === 201 || r.status === 200) && typeof b.id === 'string' && b.id) {
        if (hexOf(b.client_order_id) !== order.clientOrderId.slice(7)) throw new Error('Robinhood answered with an order for a different id. Galore will look the order up by its id; it is never sent twice.');
        return { state: 'accepted', orderId: b.id, filledQuantity: 0, averageFillPrice: null, message: 'Robinhood accepted the order.' };
      }
      // A problem with the client id may mean an order with it already exists, so that is never read as a refusal, whether
      // Robinhood names the field or only says so in the detail.
      const aboutId = errors.some(e => e.attr === 'client_order_id' || ABOUT_ID.test(String(e.detail ?? ''))) || ABOUT_ID.test(String(b.detail ?? ''));
      const refused = !aboutId && ((r.status === 400 && b.type === 'validation_error') || r.status === 401 || r.status === 403 || r.status === 422);
      const detail = errors.map(e => String(e.detail ?? '')).filter(Boolean).join(' ').slice(0, 500);
      if (refused) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Robinhood refused the order (${r.status})${detail ? `: ${detail}` : ''}.` };
      throw new Error(`Robinhood's answer was unclear (${r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /**
     * Finds the original order by Galore's client id. With the order id known it reads that order directly; otherwise
     * (or if that read finds nothing) it searches this pair's orders on the same side since shortly before the trade,
     * keeping only the one carrying this id (and the known order id, once there is one). Never sends or cancels.
     */
    async lookup(clientOrderId, previous, intent) {
      const hex = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!hex) throw new Error('Unexpected client order id.');
      // With the order id known, that order is read directly first.
      if (previous.orderId) {
        const r = await request('GET', `/api/v1/crypto/trading/orders/${encodeURIComponent(previous.orderId)}/`);
        if (r.status === 200) {
          const o = obj(r.body);
          if (String(o.id ?? '') !== previous.orderId || hexOf(o.client_order_id) !== hex) throw new Error('Robinhood shows a different order for this id. Galore left it alone.');
          return progressOf(o, intent);
        }
        if (r.status !== 404) throw new Error(`Robinhood didn't answer the order read (${r.status}). Galore will read it again.`);
      }
      if (!intent) throw new Error('Galore needs the trade to search Robinhood for it.');
      const account = await tradingAccount();
      // Galore's deadline is at most five minutes after the order was made, so ten minutes before it covers the send.
      const list = await pages('/api/v2/crypto/trading/orders/', { account_number: String(account.account_number), symbol: intent.instrument, side: intent.side, type: 'limit', created_at_start: new Date(intent.validUntil - 10 * 60_000).toISOString() }, 'the order lookup');
      // Only an order carrying this exact id counts, so another order is never taken for this one.
      const found = list.filter(o => hexOf(o.client_order_id) === hex);
      if (found.length > 1) throw new Error('Robinhood returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) {
        if (previous.orderId && found[0].id !== previous.orderId) throw new Error('Robinhood shows a different order for this id. Galore left it alone.');
        return progressOf(found[0], intent);
      }
      if (previous.orderId) throw new Error(`Robinhood no longer lists order ${previous.orderId}. Galore will read it again.`);
      return previous.state === 'unknown'
        ? { ...previous, message: 'Robinhood has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Robinhood in dollars, for a limit across all brokers. An asset without a USD price stops those buys. */
    async holdings() {
      const account = await tradingAccount();
      let investedUsd = 0;
      for (const h of await pages('/api/v2/crypto/trading/holdings/', { account_number: String(account.account_number) }, 'your holdings')) {
        const amount = num(h.total_quantity), asset = String(h.asset_code ?? '');
        if (!Number.isFinite(amount) || !/^[A-Z0-9]{1,20}$/.test(asset)) throw new Error("Robinhood's holdings are unclear.");
        if (!(amount > 0)) continue;
        const q = (await pages('/api/v2/crypto/marketdata/best_bid_ask/', { symbol: `${asset}-USD` }, 'the price')).find(x => x.symbol === `${asset}-USD`);
        const bid = num(q?.bid);
        if (!(bid > 0)) throw new Error(`Robinhood has no US dollar price for ${asset}, so what you hold can't be counted in dollars.`);
        investedUsd += amount * bid;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), apiKey = env('ROBINHOOD_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = robinhoodRequest({ apiKey, privateKey: env('ROBINHOOD_PRIVATE_KEY'), ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(-8)}`;
  return { id: 'robinhood-crypto-bot', venue: 'Robinhood', environment: liveOnly('Robinhood'), accountId, binding: `sample:robinhood-crypto:${apiKey.slice(-8)}:orders-v1`, approvalOrigins: ['https://robinhood.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, sessionAvailability: 'broker_reported' },
    ...robinhoodTrading({ request, accountId }),
    setupCheck: () => probeBrokerSetup({ broker: 'robinhood', request }) };
}

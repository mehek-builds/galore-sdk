// Sample Kraken (spot) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Kraken spot has no paper account, so every order this module sends is a real order with real money. Galore sends
// nothing from a live connection unless the operator turned live trading on (GALORE_EXISTING_LIVE_ENABLED=1 for the
// process running `galore attach`), and every order still has to pass the member's signed limits first.
//
// How an order goes out:
// - snapshot reads Kraken's own state for that pair: system status, pair status and precision, best bid and ask,
//   available balances, and the account's fee. Any unclear answer stops the trade.
// - compile writes the exact AddOrder fields; inspect decodes them back independently, and Galore compares the two.
// - review sends that exact order to Kraken with validate=true: Kraken checks it and never places it.
// - submit places it once, tagged with Galore's client id (cl_ord_id). If the answer is lost, lookup finds the same
//   order by that id in open, then closed, orders. Nothing here ever sends an order twice or cancels one.
//
// Environment: KRAKEN_API_KEY, KRAKEN_API_SECRET, optionally KRAKEN_PAIR (pair for the setup check, default XBTUSD).
// The key needs "Query Funds", "Query Open Orders & Trades", "Query Closed Orders & Trades" and "Create & Modify Orders". Use a key for Galore alone: Kraken needs every request on
// a key to carry a higher nonce than the last, so two programs sharing one key can refuse each other's requests.
// Orders use Kraken's pair names (altname), such as XBTUSD or ETHUSD, and only pairs priced in US dollars.
import { createHash, createHmac } from 'node:crypto';
import { makeRequest, env, requireToolkit, liveOnly } from './_shared.mjs';

/** API-Sign: base64 HMAC-SHA512, keyed by the base64-decoded secret, of path + SHA256(nonce + postData). */
export function krakenSignature(secret, path, nonce, postData) {
  const inner = createHash('sha256').update(String(nonce) + postData).digest();
  return createHmac('sha512', Buffer.from(secret, 'base64')).update(Buffer.concat([Buffer.from(path), inner])).digest('base64');
}

/** Thrown when a request waited in line past its send deadline: it never left this process. */
export class KrakenNotSent extends Error {}

/**
 * Private requests, signed and sent one at a time: Kraken refuses a nonce lower than one it has already seen, so two
 * requests in flight at once could arrive out of order and fail. A request with `notAfter` (a Date.now() time) that is
 * still waiting in line at that time is dropped unsent, so an order never goes out after Galore stopped waiting for it.
 */
export function krakenRequest({ apiKey, secret, fetchImpl, nonce = () => Date.now() * 1000 }) {
  let last = 0, queue = Promise.resolve();
  const send = makeRequest({ base: 'https://api.kraken.com', fetchImpl, sign: ({ path, body }) => {
    const n = Math.max(nonce(), last + 1); last = n; // always increasing
    const form = new URLSearchParams({ nonce: String(n) });
    for (const [k, v] of Object.entries(body ?? {})) form.append(k, String(v));
    const postData = form.toString();
    return { body: postData, headers: { 'API-Key': apiKey, 'API-Sign': krakenSignature(secret, path, n, postData), 'Content-Type': 'application/x-www-form-urlencoded' } };
  } });
  return (method, path, { notAfter, ...opts } = {}) => {
    const run = queue.then(() => {
      if (notAfter !== undefined && Date.now() > notAfter) throw new KrakenNotSent(`Kraken was busy with this bot's other requests, so the order was never sent.`);
      return send(method, path, opts);
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

/** Public market data: no key. */
export function krakenPublic({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return async (path, query = {}) => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`https://api.kraken.com${path}${qs ? `?${qs}` : ''}`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body };
  };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const errorsOf = r => (Array.isArray(obj(r.body).error) ? obj(r.body).error.map(String) : ['no answer']);
/** Kraken's result, or a thrown error naming what was refused. Kraken reports errors in `error`, not the HTTP status. */
function result(r, what) {
  const errors = errorsOf(r);
  if (r.status !== 200 || errors.length) throw new Error(`Kraken didn't answer ${what} (${errors.join(', ') || r.status}). No order was sent.`);
  return obj(obj(r.body).result);
}
const USD = new Set(['ZUSD', 'USD']);
const ALTNAME = /^[A-Z0-9]{2,20}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const TIME_IN_FORCE = ['GTC', 'IOC'];
const PAYLOAD_KEYS = ['cl_ord_id', 'ordertype', 'pair', 'price', 'timeinforce', 'type', 'volume'];
/** Decimal places of Kraken's step as written (0.5 has one, 0.00005 has five), not a rounded log. */
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** How long a submit may wait in line behind this bot's other Kraken requests before it is dropped unsent. */
const SEND_WAIT_MS = 2000;
/** A number as Kraken's decimal string, only if it is exactly on the pair's step. */
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than Kraken takes for this pair (${places}). No order was sent.`);
  return text;
}

/** The trading half of the connection: Kraken's state, the exact order, Kraken's own check, one send and lookup. */
export function krakenTrading({ request, pub, accountId, now = Date.now }) {
  const pairs = new Map(); // pair details by altname, read fresh by each snapshot
  async function pairInfo(instrument) {
    if (!ALTNAME.test(instrument)) throw new Error(`Use Kraken's pair name, such as XBTUSD. "${instrument}" isn't one. No order was sent.`);
    const [key, p] = Object.entries(result(await pub('/0/public/AssetPairs', { pair: instrument }), 'the pair details'))[0] ?? [];
    if (!p) throw new Error(`Kraken has no pair ${instrument}. No order was sent.`);
    if (p.altname !== instrument) throw new Error(`Use Kraken's pair name ${p.altname} for ${instrument}. No order was sent.`);
    if (!USD.has(p.quote)) throw new Error(`${instrument} isn't priced in US dollars, and Galore checks every trade in dollars. Use a USD pair. No order was sent.`);
    const hasTick = num(p.tick_size) > 0;
    const tick = hasTick ? num(p.tick_size) : 10 ** -num(p.pair_decimals);
    const priceDecimals = hasTick ? placesOf(p.tick_size) : num(p.pair_decimals);
    const info = { key, altname: p.altname, base: String(p.base), quote: String(p.quote), status: String(p.status), tick, priceDecimals, lotDecimals: num(p.lot_decimals), ordermin: num(p.ordermin), costmin: num(p.costmin) };
    if (![info.tick, info.priceDecimals, info.lotDecimals, info.ordermin].every(Number.isFinite)) throw new Error(`Kraken's details for ${instrument} are incomplete. No order was sent.`);
    pairs.set(instrument, info);
    return info;
  }
  const available = (balances, asset) => { const b = obj(balances[asset]); const v = num(b.balance) - (num(b.hold_trade) || 0); return Number.isFinite(v) ? Math.max(0, v) : NaN; };

  /** Kraken's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(txid, o, intent) {
    const d = obj(o.descr), vol = num(o.vol), done = num(o.vol_exec), avg = num(o.price), cost = num(o.cost);
    if (intent && (d.pair !== intent.instrument || d.type !== intent.side || d.ordertype !== 'limit' || Math.abs(vol - intent.quantity) > 1e-12 || Math.abs(num(d.price) - intent.limitPrice) > 1e-12)) throw new Error(`Kraken's order ${txid} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(vol) || !Number.isFinite(done)) throw new Error(`Kraken's order ${txid} is missing its size. Galore will read it again.`);
    let average = done > 0 ? (avg > 0 ? avg : cost > 0 ? cost / done : null) : null;
    // cost / vol_exec in floats can land a hair past the limit (0.00009 / 0.003 = 0.030000000000000002): a fill at the
    // limit is recorded at the limit, never as a breach.
    const limit = num(d.price);
    if (average !== null && limit > 0 && Math.abs(average - limit) <= 1e-9 * limit) average = limit;
    const base = { orderId: txid, filledQuantity: done, averageFillPrice: average };
    switch (o.status) {
      case 'pending': case 'open': return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Kraken filled ${done} of ${vol} so far.` : 'Kraken has the order on the book.' };
      case 'closed': return { ...base, state: done >= vol - 1e-12 ? 'filled' : 'canceled', message: done >= vol - 1e-12 ? `Kraken filled all ${vol}.` : `Kraken closed the order with ${done} of ${vol} filled.` };
      case 'canceled': case 'expired': return { ...base, state: 'canceled', message: `Kraken ${o.status === 'expired' ? 'expired' : 'cancelled'} the order${done > 0 ? ` after filling ${done} of ${vol}` : ''}${o.reason ? ` (${String(o.reason).slice(0, 200)})` : ''}.` };
      default: throw new Error(`Kraken reported an unknown order status for ${txid}. Galore will read it again.`);
    }
  }

  /** Decodes the exact fields Kraken will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Kraken order fields.');
    if (!ALTNAME.test(o.pair) || !['buy', 'sell'].includes(o.type) || o.ordertype !== 'limit' || !TIME_IN_FORCE.includes(o.timeinforce)) throw new Error('Unexpected Kraken order.');
    if (!DECIMAL.test(o.price) || !DECIMAL.test(o.volume) || !(Number(o.price) > 0) || !(Number(o.volume) > 0) || !/^[0-9a-f]{32}$/.test(o.cl_ord_id)) throw new Error('Unexpected Kraken order values.');
    return { instrument: o.pair, side: o.type, quantity: Number(o.volume), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.timeinforce, clientOrderId: `galore-${o.cl_ord_id}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const p = await pairInfo(intent.instrument);
      const [system, ticker, balances, volume] = await Promise.all([
        pub('/0/public/SystemStatus'), pub('/0/public/Ticker', { pair: p.altname }),
        request('POST', '/0/private/BalanceEx'), request('POST', '/0/private/TradeVolume', { body: { pair: p.altname } }),
      ]);
      const status = String(result(system, 'its system status').status);
      const quote = obj(result(ticker, 'the price')[p.key]);
      const bid = num(obj(quote).b?.[0]), ask = num(obj(quote).a?.[0]);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Kraken didn't send a bid and ask for ${p.altname}. No order was sent.`);
      const bal = result(balances, 'your balances'), fees = result(volume, 'your fee');
      // Kraken keys fees by the pair's internal name; fall back to the name the request used.
      const feeOf = table => obj(obj(table)[p.key] ?? obj(table)[p.altname]);
      const taker = feeOf(fees.fees), maker = feeOf(fees.fees_maker);
      // The highest fee this account could pay on the pair: the taker tier's maximum, or the current taker or maker fee.
      const feePct = Math.max(...[taker.maxfee, taker.fee, maker.fee].map(num).filter(Number.isFinite));
      if (!Number.isFinite(feePct) || feePct < 0) throw new Error(`Kraken didn't report your fee for ${p.altname}. No order was sent.`);
      const usd = Math.max(...[...USD].map(a => available(bal, a)).filter(Number.isFinite), 0);
      const held = available(bal, p.base);
      return {
        accountId, environment: 'live', checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        // Kraken refuses orders without post-only in post_only mode, and everything but cancels in cancel_only mode.
        sessionOpen: status === 'online', instrumentTradable: p.status === 'online' || p.status === 'limit_only',
        currency: 'USD', buyingPowerUsd: usd, availableQuantity: Number.isFinite(held) ? held : 0,
        tickSize: p.tick, quantityStep: 10 ** -p.lotDecimals, minQuantity: p.ordermin, minPrice: p.tick, maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * feePct / 100, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Kraken orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const p = pairs.get(intent.instrument) ?? await pairInfo(intent.instrument);
      return { pair: p.altname, type: intent.side, ordertype: 'limit', price: exact(intent.limitPrice, p.priceDecimals, 'price'), volume: exact(intent.quantity, p.lotDecimals, 'quantity'), timeinforce: intent.timeInForce, cl_ord_id: id };
    },
    /** Kraken's own check of this exact order, with validate=true: checked, never placed. */
    async review(payload) {
      const order = inspect(payload), p = pairs.get(order.instrument) ?? await pairInfo(order.instrument);
      if (Number.isFinite(p.costmin) && order.quantity * order.limitPrice < p.costmin) return { ok: false, message: `Kraken's smallest order on ${p.altname} is worth $${p.costmin}; this one is worth $${order.quantity * order.limitPrice}. Nothing was sent.` };
      const r = await request('POST', '/0/private/AddOrder', { body: { ...payload, validate: true } }), errors = errorsOf(r), placed = obj(obj(r.body).result).txid;
      // A validate-only check never returns an order id. If it ever does, Kraken placed it: never send a second one.
      if (placed !== undefined) return { ok: false, message: `Kraken placed this order during its check (${JSON.stringify(placed).slice(0, 200)}). Galore won't send another; check it on Kraken.` };
      if (r.status === 200 && errors.length === 0 && typeof obj(obj(r.body).result).descr === 'object') return { ok: true, message: 'Kraken checked this exact order without placing it.' };
      return { ok: false, message: `Kraken would refuse this order: ${errors.join(', ') || `answer ${r.status}`}.` };
    },
    /**
     * Places the order once. A clear refusal means nothing was placed; any other answer is unknown, and Galore finds
     * the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      inspect(payload);
      let r;
      try { r = await request('POST', '/0/private/AddOrder', { body: payload, notAfter: Date.now() + SEND_WAIT_MS, signal: gate?.signal }); }
      catch (e) { if (e instanceof KrakenNotSent) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `${e.message} Nothing was placed.` }; throw e; }
      const errors = errorsOf(r);
      const txid = obj(obj(r.body).result).txid;
      if (r.status === 200 && errors.length === 0 && Array.isArray(txid) && typeof txid[0] === 'string')
        return { state: 'accepted', orderId: txid[0], filledQuantity: 0, averageFillPrice: null, message: 'Kraken accepted the order.' };
      const refused = r.status === 200 && errors.length > 0 && errors.every(e => (e.startsWith('EOrder:') && e !== 'EOrder:Unknown order') || e.startsWith('EGeneral:Permission denied') || e.startsWith('EGeneral:Invalid arguments') || e.startsWith('EAccount:') || e.startsWith('EService:Market in'));
      if (refused) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Kraken refused the order: ${errors.join(', ').slice(0, 500)}.` };
      throw new Error(`Kraken's answer was unclear (${errors.join(', ') || r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id: open orders first, then closed ones. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      for (const path of ['/0/private/OpenOrders', '/0/private/ClosedOrders']) {
        const res = result(await request('POST', path, { body: { cl_ord_id: id } }), 'the order lookup');
        // Only an order carrying this exact id counts (Kraken may show it with dashes): if the filter were ever ignored,
        // another order must never be taken for this one.
        const found = Object.entries(obj(path.endsWith('OpenOrders') ? res.open : res.closed)).filter(([, o]) => typeof obj(o).cl_ord_id === 'string' && obj(o).cl_ord_id.replace(/-/g, '').toLowerCase() === id);
        if (found.length > 1) throw new Error('Kraken returned more than one order for this id. Galore left them alone.');
        if (found.length === 1) return progressOf(found[0][0], obj(found[0][1]), intent);
      }
      return previous.state === 'unknown'
        ? { ...previous, message: 'Kraken has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Kraken in dollars, for a limit across all brokers. An asset without a USD price stops those buys. */
    async holdings() {
      const bal = result(await request('POST', '/0/private/BalanceEx'), 'your balances');
      const all = result(await pub('/0/public/AssetPairs'), 'the pair list');
      let investedUsd = 0;
      for (const asset of Object.keys(bal)) {
        const amount = num(obj(bal[asset]).balance);
        // Earn and held balances carry a suffix (.F, .S, .B, .HOLD ...) on the same asset, often without Kraken's X/Z
        // prefix: XBT.F is XXBT, USD.HOLD is dollars.
        const base = asset.replace(/\.[A-Z]+$/, '');
        if (USD.has(base) || !(amount > 0)) continue;
        const names = [base, `X${base}`, `Z${base}`];
        const [key] = Object.entries(all).find(([, p]) => names.includes(obj(p).base) && USD.has(obj(p).quote)) ?? [];
        if (!key) throw new Error(`Kraken has no US dollar price for ${asset}, so what you hold can't be counted in dollars.`);
        const bid = num(obj(result(await pub('/0/public/Ticker', { pair: key }), 'the price')[key]).b?.[0]);
        if (!(bid > 0)) throw new Error(`Kraken didn't send a price for ${asset}.`);
        investedUsd += amount * bid;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), apiKey = env('KRAKEN_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = krakenRequest({ apiKey, secret: env('KRAKEN_API_SECRET'), ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(0, 8)}`;
  return { id: 'kraken-bot', venue: 'Kraken', environment: liveOnly('Kraken'), accountId, binding: `sample:kraken:${apiKey.slice(0, 8)}:orders-v1`, approvalOrigins: ['https://pro.kraken.com', 'https://www.kraken.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...krakenTrading({ request, pub: krakenPublic(fetchImpl ? { fetchImpl } : {}), accountId }),
    setupCheck: () => probeBrokerSetup({ broker: 'kraken', request, pair: process.env.KRAKEN_PAIR || 'XBTUSD' }) };
}

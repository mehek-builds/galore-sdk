// Sample OANDA bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// How an order goes out (US dollar accounts, instruments quoted in US dollars such as EUR_USD or XAU_USD):
// - snapshot reads OANDA's own state: the account's currency and margin available, the instrument's precision,
//   minimum size and commission, whether its price is tradeable now with the bid and ask, your long units and what
//   pending sell orders already use. Any unclear answer stops the trade.
// - compile writes the exact LIMIT order request; inspect decodes it back independently, and Galore compares the two.
// - review: OANDA has no check-only order endpoint, so Galore's own checks apply (see review).
// - submit places it once, tagged with Galore's id as clientExtensions.id. If the answer is lost, lookup reads the same
//   order by that id (GET .../orders/@id). Nothing here ever sends an order twice or cancels one.
// - A sell is REDUCE_ONLY: it only closes units you hold long and never opens a short.
//
// Galore checks every trade in dollars, and quantity x limit price is only dollars when the instrument is quoted in
// US dollars and the account keeps its books in US dollars. Other instruments (USD_JPY, EUR_GBP) and other account
// currencies are refused rather than converted. Even a dollar-quoted instrument (EUR_USD, XAU_USD, SPX500_USD) is
// exposure to something other than dollars, so trading stays off until the operator opts in with
// OANDA_ALLOW_NON_USD_EXPOSURE=1 (part of the connection's binding, so turning it on needs rules signed again).
// Buying power is counted without leverage: the account's value (NAV) minus what open positions are worth and minus
// what pending buy orders would cost, never below zero.
//
// Environment: OANDA_TOKEN, OANDA_ACCOUNT_ID, GALORE_BOT_ENV=live for a live account (practice otherwise),
// OANDA_ALLOW_NON_USD_EXPOSURE=1 to trade. Don't use an account linked to MetaTrader 4: OANDA says client extensions
// must not be set there.
//
// OANDA docs used (v20 REST, https://developer.oanda.com/rest-live-v20/):
// - order-ep/ and order-df/ (LimitOrderRequest fields, TimeInForce, OrderPositionFill REDUCE_ONLY "only reduce an
//   existing Position", 201 with orderCreateTransaction / orderFillTransaction / orderCancelTransaction, 400 "The Order
//   specification was invalid" with orderRejectTransaction, the "@" + client id order specifier, order states)
// - transaction-df/ and transaction-ep/ (OrderFillTransaction units, tradeOpened / tradeReduced / tradesClosed prices,
//   fullVWAP; OrderCancelTransaction reason; rejectReason; GET transactions/idrange?from=&to=, both ends inclusive)
// - account-ep/ and account-df/ (summary: currency, NAV, positionValue; instruments: displayPrecision,
//   tradeUnitsPrecision, minimumTradeSize, maximumOrderUnits, commission {commission, unitsTraded, minimumCommission}
//   "in the Account's home currency")
// - pricing-ep/ and pricing-df/ (ClientPrice tradeable, bids, asks)
// - position-ep/ and position-df/ (long.units, short.units), order-ep/ pendingOrders
// Unconfirmed in OANDA's docs, so handled safely: the client id's length and characters (Galore sends its 39-character
// galore-<hex> id; OANDA refuses an invalid one with a 400, which is a clear refusal); whether a price may have more
// decimals than displayPrecision (never sent with more); whether a resting GTC limit can fill in part (the order shows
// no filled units, so a partial fill is read only from the fill transaction); a cancelled order that traded first (its
// fills are read from the transactions between its creation and its cancel); an instrument without a commission entry
// (refused: the fee can't be bounded); whether summary positionValue is gross (its absolute value is used).
import { makeRequest, env, requireToolkit, environment } from './_shared.mjs';

export const OANDA_BASE = { live: 'https://api-fxtrade.oanda.com', paper: 'https://api-fxpractice.oanda.com' };

/** OANDA v20: a bearer token on every request. */
export function oandaRequest({ token, mode = 'paper', fetchImpl }) {
  return makeRequest({ base: OANDA_BASE[mode], fetchImpl, sign: ({ body }) => ({
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Accept-Datetime-Format': 'RFC3339', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const DECIMAL = /^\d+(\.\d+)?$/;
const UNITS = /^-?\d+(\.\d+)?$/;
const INSTRUMENT = /^[A-Z0-9]{2,10}_[A-Z]{3}$/;
const CLIENT_ID = /^galore-[0-9a-f]{32}$/;
const TIME_IN_FORCE = ['GTC', 'IOC', 'FOK'];
const ORDER_KEYS = ['clientExtensions', 'instrument', 'positionFill', 'price', 'timeInForce', 'triggerCondition', 'type', 'units'];
/** 10 to the minus places, exactly as written (1e-5 is 0.00001, not 0.000009999...). */
const step = places => Number(`1e-${places}`);
const cents = v => Math.max(0, Math.ceil(v * 100 - 1e-9) / 100);
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than OANDA takes for this instrument (${places}). No order was sent.`);
  return text;
}
function answer(r, what) {
  if (r.status !== 200 || r.body === null || typeof r.body !== 'object') throw new Error(`OANDA didn't answer ${what} (${r.status}${obj(r.body).errorMessage ? `: ${String(obj(r.body).errorMessage).slice(0, 200)}` : ''}). No order was sent.`);
  return obj(r.body);
}
/** Units and average price of an OrderFillTransaction, from its trade entries (its own `price` is deprecated). */
function fillOf(tx) {
  const parts = [tx.tradeOpened, tx.tradeReduced, ...(Array.isArray(tx.tradesClosed) ? tx.tradesClosed : [])].map(obj).filter(p => p.units !== undefined);
  const units = Math.abs(num(tx.units));
  const size = parts.reduce((n, p) => n + Math.abs(num(p.units)), 0), value = parts.reduce((n, p) => n + Math.abs(num(p.units)) * num(p.price), 0);
  const whole = parts.length && Math.abs(size - units) < 1e-9 && value > 0;
  const average = whole ? (parts.length === 1 ? num(parts[0].price) : value / size) : num(tx.fullVWAP);
  if (!(units > 0) || !(average > 0)) throw new Error('OANDA reported a fill without its size or price. Galore will read it again.');
  return { units, average };
}

/** The trading half of the connection: OANDA's state, the exact order, one send and lookup by client id. */
export function oandaTrading({ request, accountId, environment: mode, allowNonUsdExposure = false, now = Date.now }) {
  const path = `/v3/accounts/${encodeURIComponent(accountId)}`;
  const details = new Map(); // instrument details by name, read fresh by each snapshot

  async function account() {
    const a = obj(answer(await request('GET', `${path}/summary`), 'the account summary').account);
    if (a.currency !== 'USD') throw new Error('This OANDA account keeps its books in another currency, and Galore checks every trade in dollars. Use a US dollar account. No order was sent.');
    return a;
  }
  async function instrument(name) {
    if (!INSTRUMENT.test(name)) throw new Error(`Use OANDA's instrument name, such as EUR_USD. "${name}" isn't one. No order was sent.`);
    if (!name.endsWith('_USD')) throw new Error(`${name} isn't quoted in US dollars, and Galore checks every trade in dollars. Use an instrument ending in _USD. No order was sent.`);
    const list = answer(await request('GET', `${path}/instruments`, { query: { instruments: name } }), 'the instrument details').instruments;
    const i = obj((Array.isArray(list) ? list : []).find(x => obj(x).name === name));
    if (!Object.keys(i).length) throw new Error(`OANDA doesn't offer ${name} on this account. No order was sent.`);
    const c = obj(i.commission);
    const info = { name, priceDecimals: num(i.displayPrecision), unitDecimals: num(i.tradeUnitsPrecision), minUnits: num(i.minimumTradeSize), maxUnits: num(i.maximumOrderUnits),
      commission: num(c.commission), per: num(c.unitsTraded), minCommission: num(c.minimumCommission ?? 0) };
    if (![info.priceDecimals, info.unitDecimals, info.minUnits, info.maxUnits].every(Number.isFinite) || info.priceDecimals < 0 || info.unitDecimals < 0) throw new Error(`OANDA's details for ${name} are incomplete. No order was sent.`);
    if (!(info.commission >= 0) || !(info.per > 0) || !(info.minCommission >= 0)) throw new Error(`OANDA didn't report the commission for ${name}, so Galore can't bound the cost. No order was sent.`);
    details.set(name, info);
    return info;
  }
  const feeFor = (i, units) => cents(Math.max(i.minCommission, i.commission * units / i.per));

  /** OANDA's order as Galore's progress. Refuses an order that isn't this exact one. */
  async function progressOf(o, intent) {
    const id = String(o.id ?? ''), units = num(o.units);
    if (intent && (o.type !== 'LIMIT' || o.instrument !== intent.instrument || Math.sign(units) !== (intent.side === 'buy' ? 1 : -1) || Math.abs(Math.abs(units) - intent.quantity) > 1e-9 || Math.abs(num(o.price) - intent.limitPrice) > 1e-9)) throw new Error(`OANDA's order ${id} doesn't match this trade. Galore left it alone.`);
    if (!/^\d+$/.test(id) || !Number.isFinite(units)) throw new Error(`OANDA's order ${id} is missing its id or size. Galore will read it again.`);
    const size = Math.abs(units), base = { orderId: id, filledQuantity: 0, averageFillPrice: null };
    switch (o.state) {
      case 'PENDING': return { ...base, state: 'accepted', message: 'OANDA has the order waiting for its price.' };
      case 'FILLED': {
        if (!/^\d+$/.test(String(o.fillingTransactionID ?? ''))) throw new Error(`OANDA's filled order ${id} has no fill record. Galore will read it again.`);
        const tx = obj(answer(await request('GET', `${path}/transactions/${o.fillingTransactionID}`), 'the fill').transaction);
        if (tx.type !== 'ORDER_FILL' || String(tx.orderID) !== id) throw new Error(`OANDA's fill record for order ${id} is for something else. Galore will read it again.`);
        const f = fillOf(tx), all = f.units >= size - 1e-9;
        return { ...base, filledQuantity: f.units, averageFillPrice: f.average, state: all ? 'filled' : 'canceled', message: all ? `OANDA filled all ${size}.` : `OANDA filled ${f.units} of ${size} and cancelled the rest.` };
      }
      case 'CANCELLED': {
        if (!(o.tradeOpenedID || o.tradeReducedID || (Array.isArray(o.tradeClosedIDs) && o.tradeClosedIDs.length))) return { ...base, state: 'canceled', message: 'OANDA cancelled the order. Nothing filled.' };
        // It traded before the cancel: read its fills from the transactions between its creation and its cancel.
        if (!/^\d+$/.test(String(o.cancellingTransactionID ?? ''))) throw new Error(`OANDA cancelled order ${id} after it traded but gave no cancel record. Galore will read it again.`);
        const list = answer(await request('GET', `${path}/transactions/idrange`, { query: { from: id, to: String(o.cancellingTransactionID) } }), 'the order\'s fills').transactions;
        if (!Array.isArray(list)) throw new Error(`OANDA didn't list the fills of order ${id}. Galore will read it again.`);
        const fills = list.map(obj).filter(t => t.type === 'ORDER_FILL' && String(t.orderID) === id).map(fillOf);
        const done = fills.reduce((n, f) => n + f.units, 0);
        if (!fills.length || done > size + 1e-9) throw new Error(`OANDA cancelled order ${id} after it traded, and its fills don't add up. Galore will read it again.`);
        return { ...base, filledQuantity: done, averageFillPrice: fills.length === 1 ? fills[0].average : fills.reduce((n, f) => n + f.units * f.average, 0) / done, state: 'canceled', message: `OANDA cancelled the order after filling ${done} of ${size}.` };
      }
      default: throw new Error(`OANDA reported an unknown order state for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact order request OANDA will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const p = obj(payload), o = obj(p.order), ext = obj(o.clientExtensions);
    if (JSON.stringify(Object.keys(p)) !== '["order"]' || JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(ORDER_KEYS) || JSON.stringify(Object.keys(ext)) !== '["id"]') throw new Error('Unexpected OANDA order fields.');
    if (o.type !== 'LIMIT' || !INSTRUMENT.test(o.instrument) || !o.instrument.endsWith('_USD') || !TIME_IN_FORCE.includes(o.timeInForce) || o.triggerCondition !== 'DEFAULT') throw new Error('Unexpected OANDA order.');
    if (![o.units, o.price, ext.id].every(v => typeof v === 'string') || !UNITS.test(o.units) || !DECIMAL.test(o.price) || !(Number(o.price) > 0) || Number(o.units) === 0 || !CLIENT_ID.test(ext.id)) throw new Error('Unexpected OANDA order values.');
    const side = o.units.startsWith('-') ? 'sell' : 'buy';
    // A buy may reduce a short first (OANDA's default); a sell only ever reduces a long.
    if (o.positionFill !== (side === 'sell' ? 'REDUCE_ONLY' : 'DEFAULT')) throw new Error('Unexpected OANDA position rule.');
    return { instrument: o.instrument, side, quantity: Math.abs(Number(o.units)), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.timeInForce, clientOrderId: ext.id };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const a = await account(), i = await instrument(intent.instrument);
      const [pricing, position, pending] = await Promise.all([
        request('GET', `${path}/pricing`, { query: { instruments: i.name } }), request('GET', `${path}/positions/${i.name}`), request('GET', `${path}/pendingOrders`),
      ]);
      const prices = answer(pricing, 'the price').prices, price = obj((Array.isArray(prices) ? prices : []).find(x => obj(x).instrument === i.name));
      const bid = num(obj(price.bids?.[0]).price), ask = num(obj(price.asks?.[0]).price);
      if (!(bid > 0) || !(ask > 0) || typeof price.tradeable !== 'boolean') throw new Error(`OANDA didn't send a tradeable bid and ask for ${i.name}. No order was sent.`);
      // No position record yet means nothing held.
      const long = position.status === 404 ? 0 : num(obj(obj(answer(position, 'your position').position).long).units);
      const orders = answer(pending, 'your pending orders').orders;
      if (!Number.isFinite(long) || !Array.isArray(orders)) throw new Error('OANDA didn\'t report your position. No order was sent.');
      // Units already promised to pending sell orders on this instrument can't be sold again.
      const promised = orders.map(obj).filter(o => o.instrument === i.name && num(o.units) < 0).reduce((n, o) => n + Math.abs(num(o.units)), 0);
      // Money Galore can commit without leverage: the account's value less what positions and pending buys already use.
      const nav = num(a.NAV), inPositions = Math.abs(num(a.positionValue));
      if (!Number.isFinite(nav) || !Number.isFinite(inPositions)) throw new Error('OANDA didn\'t report your account value. No order was sent.');
      const buys = orders.map(obj).filter(o => num(o.units) > 0);
      if (buys.some(o => !String(o.instrument).endsWith('_USD') || !(num(o.price) > 0))) throw new Error('A pending buy order on this account isn\'t priced in dollars, so Galore can\'t count what it would cost. No order was sent.');
      const pendingBuys = buys.reduce((n, o) => n + num(o.units) * num(o.price), 0);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        sessionOpen: price.tradeable, instrumentTradable: price.tradeable && allowNonUsdExposure,
        currency: 'USD', buyingPowerUsd: Math.max(0, nav - inPositions - pendingBuys), availableQuantity: Math.max(0, long - promised),
        tickSize: step(i.priceDecimals), quantityStep: step(i.unitDecimals), minQuantity: i.minUnits, minPrice: step(i.priceDecimals), maxPrice: 1e9,
        feeUpperBoundUsd: feeFor(i, intent.quantity), supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`OANDA orders here are GTC, IOC or FOK, not ${intent.timeInForce}. No order was sent.`);
      const i = details.get(intent.instrument) ?? await instrument(intent.instrument);
      if (intent.quantity > i.maxUnits) throw new Error(`OANDA takes at most ${i.maxUnits} units of ${i.name} in one order. No order was sent.`);
      const units = exact(intent.quantity, i.unitDecimals, 'quantity');
      return { order: { type: 'LIMIT', instrument: i.name, units: intent.side === 'sell' ? `-${units}` : units, price: exact(intent.limitPrice, i.priceDecimals, 'price'), timeInForce: intent.timeInForce,
        positionFill: intent.side === 'sell' ? 'REDUCE_ONLY' : 'DEFAULT', triggerCondition: 'DEFAULT', clientExtensions: { id: clientOrderId } } };
    },
    /** OANDA has no endpoint that checks an order without placing it, so Galore's own checks are the review. */
    async review(payload) {
      const order = inspect(payload), i = details.get(order.instrument) ?? await instrument(order.instrument);
      if (order.quantity < i.minUnits) return { ok: false, message: `OANDA's smallest order on ${i.name} is ${i.minUnits} units. Nothing was sent.` };
      return { ok: true, message: 'OANDA has no check-only order endpoint. Galore checked the exact order against OANDA\'s instrument rules, your margin and its own limits.' };
    },
    /**
     * Places the order once. OANDA's 400 means the order request was invalid and nothing was created; any other
     * answer that isn't a clear creation is unknown, and Galore reads the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      const order = inspect(payload);
      const r = await request('POST', `${path}/orders`, { signal: gate?.signal, body: payload }), b = obj(r.body);
      if (r.status === 201) {
        const created = obj(b.orderCreateTransaction), fill = obj(b.orderFillTransaction), cancel = obj(b.orderCancelTransaction), id = String(created.id ?? '');
        if (/^\d+$/.test(id) && created.type === 'LIMIT_ORDER') {
          const base = { orderId: id, filledQuantity: 0, averageFillPrice: null };
          if (Object.keys(fill).length) {
            const f = fillOf(fill), all = f.units >= order.quantity - 1e-9;
            const state = all ? 'filled' : Object.keys(cancel).length ? 'canceled' : 'partially_filled';
            return { ...base, filledQuantity: f.units, averageFillPrice: f.average, state, message: all ? `OANDA filled all ${order.quantity}.` : `OANDA filled ${f.units} of ${order.quantity}${state === 'canceled' ? ' and cancelled the rest' : ''}.` };
          }
          if (Object.keys(cancel).length) return { ...base, state: 'canceled', message: `OANDA created the order and cancelled it at once (${String(cancel.reason ?? 'no reason given').slice(0, 100)}). Nothing filled.` };
          return { ...base, state: 'accepted', message: 'OANDA accepted the order.' };
        }
      }
      if (r.status === 400 && (typeof b.errorMessage === 'string' || Object.keys(obj(b.orderRejectTransaction)).length))
        return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `OANDA refused the order: ${String(obj(b.orderRejectTransaction).rejectReason ?? b.errorCode ?? '')} ${String(b.errorMessage ?? '')}`.trim().slice(0, 500) + '.' };
      throw new Error(`OANDA's answer was unclear (${r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Reads the original order by Galore's client id. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id.');
      const r = await request('GET', `${path}/orders/@${clientOrderId}`);
      if (r.status === 404) return previous.state === 'unknown'
        ? { ...previous, message: 'OANDA has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
      const o = obj(answer(r, 'the order lookup').order);
      // Only the order carrying this exact id counts: another order must never be taken for this one.
      if (obj(o.clientExtensions).id !== clientOrderId) throw new Error('OANDA returned a different order for this id. Galore left it alone.');
      return progressOf(o, intent);
    },
    /** What the open positions are worth in dollars (OANDA's own position value on a US dollar account). */
    async holdings() {
      const v = num((await account()).positionValue);
      if (!Number.isFinite(v)) throw new Error('OANDA didn\'t report what your positions are worth.');
      return { investedUsd: Math.abs(v) };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), accountId = env('OANDA_ACCOUNT_ID');
  const request = oandaRequest({ token: env('OANDA_TOKEN'), mode, ...(galore.fetchImpl ? { fetchImpl: galore.fetchImpl } : {}) });
  // Trading non-dollar exposure is the operator's explicit choice, and part of the binding the member signs.
  const allowNonUsdExposure = process.env.OANDA_ALLOW_NON_USD_EXPOSURE === '1';
  return { id: 'oanda-bot', venue: 'OANDA', environment: mode, accountId, binding: `sample:oanda:${accountId}:orders-v2:${allowNonUsdExposure ? 'non-usd-exposure' : 'usd-only'}`, approvalOrigins: ['https://www.oanda.com'],
    capabilities: { assetClass: 'fx', contractMultiplier: 1 /* units of a _USD instrument: units x price is dollars */, orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...oandaTrading({ request, accountId, environment: mode, allowNonUsdExposure }),
    setupCheck: () => probeBrokerSetup({ broker: 'oanda', request, accountId }) };
}

// Sample Tradovate / NinjaTrader bot module: Galore's setup check plus real limit-order code for futures. Keys stay in
// this process.
//
// Demo by default (demo.tradovateapi.com); GALORE_BOT_ENV=live uses your real account. Galore sends nothing from a live
// connection unless the operator turned live trading on, and every order still has to pass the member's signed limits.
//
// Futures in Galore's dollars. Galore checks every order as quantity x limit price in US dollars. A futures price is in
// index points, and one contract is worth points x the product's value per point (the multiplier: $5 a point for MES,
// $50 for ES). So in this module:
// - the instrument is Tradovate's contract name (MESZ6, not ES or @ES), and the quantity is in contracts. Fractional
//   quantities are always allowed: the order carries the exact quantity, and if Tradovate can't split a contract its
//   own dry run or order answer refuses it and that message is passed back;
// - limitPrice is the US-dollar value of ONE contract at your limit (points x value per point). MES at 6000.25 points is
//   limitPrice 30001.25. The order sent to Tradovate is in points again (6000.25), exactly on the tick;
// - every dollar limit therefore sees the full contract value, and buying power is your US-dollar cash less the full
//   contract value of everything you hold, less open losses, less the full value of buy orders already working on the
//   account. Margin is never counted as money to spend, so Galore only allows futures buys your cash fully covers (no
//   leverage). Sells only close contracts you hold long, less those already in working sells; it never goes short.
//
// How an order goes out:
// - snapshot reads the contract, its product (multiplier, tick, currency, status) and expiry, today's trading session,
//   the account's flags and risk status, cash and open profit or loss, every position and working order on the account,
//   and the fees: Tradovate's fee schedule for the product, or its dry run's estimate for this order if higher.
// - compile writes the exact /order/placeorder body; inspect decodes it back independently, and Galore compares the two.
// - review sends the same order to /order/dryrun, Tradovate's pre-trade risk check, which returns no order id.
// - submit places it once, tagged with Galore's client id in `clOrdId`. If the answer is lost, lookup finds the order by
//   that id in the account's orders. Nothing here ever resends or cancels.
//
// Client id: Galore's id (galore- plus 32 hex, 39 characters) goes unchanged in clOrdId (at most 64 characters per the
// spec; its allowed characters are not stated, unconfirmed). An id Tradovate refused or stored differently is never
// matched, so the order stays unknown instead of being adopted or resent.
//
// Unconfirmed, and failing safe:
// - which failureReason values mean nothing was placed: the spec lists names only. A short list of plainly pre-trade
//   reasons (session closed, trading locked, invalid price or contract, position limits...) counts as a refusal; any
//   other answer is looked up by id.
// - that /order/dryrun never places (its description is empty; its answer has no order id). An answer with an order id
//   is treated as placed and stops the trade.
// - product status: only ReadyToTrade counts as tradable. accountRiskStatus is read by the account id.
// - currency: only cashUSD is labelled USD in the spec; openPnL is taken to be in US dollars, and every contract held
//   or in a working buy must be a USD futures contract. Fee components each name a currency, and every one must be USD.
// - fees from /fee/evaluatefillfee are taken as per contract, and counted once per contract (an upper bound).
// No bid and ask: Tradovate's REST spec has no quote or price endpoint (quotes come only over its market-data
// WebSocket), so this module leaves them out and Galore's band can't check buys; your dollar limits still bound them.
// Sells are checked here instead: a sell limit more than 10% below Tradovate's reference price for your position
// (Position.prevPrice, else its entry price netPrice) is refused, so a price given in points instead of dollars can't
// sell far below the market. What you hold can't be valued at market either, so holdings() refuses while you hold
// contracts.
//
// Docs (the API reference at https://api.tradovate.com/ is built from an OpenAPI spec inside its page bundle):
// - https://api.tradovate.com/ : /order/placeorder (PlaceOrder, PlaceOrderResult), /order/dryrun (DryRun, DryRunResponse),
//   /order/deps, /orderVersion/deps, /fill/deps, /contract/find, /contractMaturity/item, /product/item, /currency/item,
//   /tradingSession/deps, /account/item, /accountRiskStatus/item, /cashBalance/getcashbalancesnapshot, /position/deps,
//   /fee/evaluatefillfee
// - https://github.com/tradovate/example-api-faq (REST vs the market-data WebSocket)
// - https://www.tradovate.com/pricing/ (commissions and exchange fees per contract)
//
// Uses the access token your bot already has (from /auth/accesstokenrequest; it lasts 80 minutes and your bot renews
// it). The setup check cancels an order id far above any real one.
// Environment: TRADOVATE_ACCESS_TOKEN, TRADOVATE_ACCOUNT_ID (the numeric id), GALORE_BOT_ENV=live for live (demo
// otherwise), optionally TRADOVATE_VENUE=NinjaTrader to name it that way.
import { makeRequest, env, requireToolkit, environment, orderQuantity, isQuantityNumber, QUANTITY_STEP } from './_shared.mjs';

export const TRADOVATE_BASE = { live: 'https://live.tradovateapi.com/v1', paper: 'https://demo.tradovateapi.com/v1' };

/** token: a string, or a function returning your bot's current access token. */
export function tradovateRequest({ token, mode = 'paper', fetchImpl }) {
  const current = typeof token === 'function' ? token : async () => token;
  return makeRequest({ base: TRADOVATE_BASE[mode], fetchImpl, sign: async ({ body }) => ({
    headers: { Authorization: `Bearer ${await current()}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = v => (Array.isArray(v) ? v : []);
const num = v => (typeof v === 'number' ? v : NaN);
const CONTRACT = /^[A-Z0-9]{2,6}[FGHJKMNQUVXZ]\d{1,2}$/;
const CLIENT_ID = /^galore-[0-9a-f]{32}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const TIME_IN_FORCE = ['Day', 'GTC', 'IOC'];
const PAYLOAD_KEYS = ['accountId', 'action', 'clOrdId', 'isAutomated', 'orderQty', 'orderType', 'price', 'symbol', 'timeInForce'];
const ACTION = { buy: 'Buy', sell: 'Sell' };
const WORKING = ['Working', 'PendingNew', 'PendingReplace', 'PendingCancel', 'Suspended'];
/** failureReason values whose names say the order was refused before it reached the market (see the header). */
const REFUSED = ['AccountClosed', 'InvalidContract', 'InvalidPrice', 'LiquidationOnly', 'LiquidationOnlyBeforeExpiration', 'MaxOrderQtyLimitReached', 'MaxPosLimitReached', 'MaxTotalPosLimitReached', 'SessionClosed', 'TradingLocked', 'Unauthorized'];
/** A sell whose limit is this far below Tradovate's reference price for the position is refused (no REST quotes). */
const SELL_BAND = 0.1;
const FEE_PARTS = ['clearing', 'exchange', 'nfa', 'brokerage', 'ip', 'orderRouting'];
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A positive number as plain decimal text, without exponent notation: 5e-7 (the 6J tick) is "0.0000005". */
export function plainDecimal(n) {
  const text = String(n), m = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!m) return text;
  const digits = m[1] + (m[2] ?? ''), point = m[1].length + Number(m[3]);
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`;
  return point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
}
const round = (n, places = 8) => Number(n.toFixed(places));

/** Tradovate's answer, or a thrown error naming what was refused. A non-empty errorText is a failed request. */
function answer(r, what) {
  if (r.status !== 200 || r.body === null || typeof r.body !== 'object' || (typeof obj(r.body).errorText === 'string' && obj(r.body).errorText !== ''))
    throw new Error(`Tradovate didn't answer ${what} (${String(obj(r.body).errorText ?? r.status).slice(0, 300)}). No order was sent.`);
  return r.body;
}

/** The trading half of the connection: Tradovate's state, the exact order, its dry run, one send and lookup. */
export function tradovateTrading({ request, accountId, mode = 'paper', now = Date.now }) {
  const contracts = new Map(); // contract details by name, read fresh by each snapshot
  const currencies = new Map(); // currency names by id
  async function currency(id) {
    if (!currencies.has(id)) currencies.set(id, String(obj(answer(await request('GET', '/currency/item', { query: { id: String(id) } }), 'the currency')).name));
    return currencies.get(id);
  }
  async function contract(name) {
    if (!CONTRACT.test(name)) throw new Error(`Use Tradovate's contract name, such as MESZ6. "${name}" isn't one. No order was sent.`);
    const c = obj(answer(await request('GET', '/contract/find', { query: { name } }), 'the contract'));
    if (c.name !== name || !Number.isSafeInteger(c.id)) throw new Error(`Tradovate has no contract ${name}. No order was sent.`);
    return describe(c);
  }
  /** A contract this account holds or has orders in, by Tradovate's id, for its value per point. */
  async function contractById(id) {
    const known = [...contracts.values()].find(x => x.id === id);
    if (known) return known;
    const c = obj(answer(await request('GET', '/contract/item', { query: { id: String(id) } }), 'a contract you hold'));
    if (c.id !== id || typeof c.name !== 'string') throw new Error(`Tradovate didn't describe contract ${id}. No order was sent.`);
    return describe(c);
  }
  async function describe(c) {
    const name = c.name;
    const m = obj(answer(await request('GET', '/contractMaturity/item', { query: { id: String(c.contractMaturityId) } }), 'the contract expiry'));
    const p = obj(answer(await request('GET', '/product/item', { query: { id: String(m.productId) } }), 'the product'));
    if (p.productType !== 'Futures') throw new Error(`${name} isn't a futures contract. No order was sent.`);
    if (await currency(p.currencyId) !== 'USD') throw new Error(`${name} isn't priced in US dollars, and Galore checks every trade in dollars. No order was sent.`);
    const tick = plainDecimal(num(p.tickSize)), vpp = num(p.valuePerPoint), places = placesOf(tick);
    if (!(num(p.tickSize) > 0) || !(vpp > 0) || !Number.isFinite(places)) throw new Error(`Tradovate's details for ${name} are incomplete. No order was sent.`);
    const info = { id: c.id, name, maturityId: c.contractMaturityId, productId: m.productId, expires: Date.parse(String(m.expirationDate)), status: p.status, tick, places, vpp, tickValue: round(Number(tick) * vpp, 10) };
    contracts.set(name, info);
    return info;
  }
  /** Points for a dollar-per-contract price, only if it is exactly on the contract's tick. */
  function points(c, limitPrice) {
    const units = Math.round(limitPrice / c.tickValue);
    if (!(units > 0) || Math.abs(units * c.tickValue - limitPrice) > 1e-9 * Math.max(1, limitPrice)) throw new Error(`The price $${limitPrice} per contract isn't on ${c.name}'s step of $${c.tickValue} (${c.tick} points x $${c.vpp}). No order was sent.`);
    return Number((units * Number(c.tick)).toFixed(c.places));
  }
  /** Dollars per contract for a price in points, on the tick. */
  const dollars = (c, price) => round(Math.round(price / Number(c.tick)) * c.tickValue, 6);

  /** An order's latest version and its fills (busted fills left out). */
  async function versionAndFills(id) {
    const versions = list(answer(await request('GET', '/orderVersion/deps', { query: { masterid: String(id) } }), 'the order details')).map(obj);
    const v = versions.sort((a, b) => num(b.id) - num(a.id))[0] ?? {};
    const fills = list(answer(await request('GET', '/fill/deps', { query: { masterid: String(id) } }), 'the fills')).map(obj).filter(f => f.active !== false);
    return { v, fills };
  }
  /** Every fee part in a Tradovate fee answer, each in US dollars, per contract. Undefined when none is given. */
  async function feeParts(f, what) {
    const parts = [...FEE_PARTS.map(k => [`${k}Fee`, `${k}CurrencyId`]), ['commission', 'commissionCurrencyId']].filter(([k]) => f[k] !== undefined);
    if (!parts.length) return undefined;
    let total = 0;
    for (const [k, cur] of parts) {
      if (!(num(f[k]) >= 0) || await currency(f[cur]) !== 'USD') throw new Error(`Tradovate's ${k} for ${what} isn't a US-dollar amount. No order was sent.`);
      total += num(f[k]);
    }
    return total;
  }

  /** Tradovate's order, its latest version and its fills as Galore's progress. Refuses a record that isn't this exact order. */
  async function progressOf(o, intent) {
    const id = o.id;
    const { v, fills } = await versionAndFills(id);
    if (intent) {
      const c = contracts.get(intent.instrument) ?? await contract(intent.instrument);
      if (o.contractId !== c.id || o.action !== ACTION[intent.side] || v.orderType !== 'Limit' || v.orderQty !== intent.quantity || !(num(v.price) > 0) || Math.abs(num(v.price) / Number(c.tick) - Math.round(num(v.price) / Number(c.tick))) > 1e-7 || dollars(c, num(v.price)) !== intent.limitPrice)
        throw new Error(`Tradovate's order ${id} doesn't match this trade. Galore left it alone.`);
    }
    const size = num(v.orderQty), done = fills.reduce((a, f) => a + num(f.qty), 0), value = fills.reduce((a, f) => a + num(f.qty) * num(f.price), 0);
    if (!Number.isFinite(size) || !Number.isFinite(done) || !Number.isFinite(value)) throw new Error(`Tradovate's order ${id} is missing its size or fills. Galore will read it again.`);
    const c = intent ? contracts.get(intent.instrument) : undefined;
    // The average fill in Galore's units: dollars per contract.
    const average = done > 0 ? (c ? round(value / done * c.vpp, 6) : value / done) : null;
    const base = { orderId: String(id), filledQuantity: done, averageFillPrice: average };
    if (WORKING.includes(o.ordStatus)) return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Tradovate filled ${done} of ${size} so far.` : `Tradovate has the order (${o.ordStatus}).` };
    switch (o.ordStatus) {
      case 'Filled': if (done !== size) throw new Error(`Tradovate shows order ${id} filled but has reported ${done} of ${size}. Galore will read it again.`); return { ...base, state: 'filled', message: `Tradovate filled all ${size}.` };
      case 'Completed': return { ...base, state: done === size ? 'filled' : 'canceled', message: done === size ? `Tradovate filled all ${size}.` : `Tradovate completed the order with ${done} of ${size} filled.` };
      case 'Canceled': case 'Expired': return { ...base, state: 'canceled', message: `Tradovate ${o.ordStatus === 'Expired' ? 'expired' : 'cancelled'} the order${done > 0 ? ` after filling ${done} of ${size}` : ''}.` };
      case 'Rejected': if (done > 0) throw new Error(`Tradovate rejected order ${id} after fills. Galore will read it again.`); return { ...base, state: 'rejected', message: 'Tradovate rejected the order.' };
      default: throw new Error(`Tradovate reported an unknown order status for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact body Tradovate will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Tradovate order fields.');
    const side = o.action === 'Buy' ? 'buy' : o.action === 'Sell' ? 'sell' : undefined;
    if (!side || o.orderType !== 'Limit' || o.isAutomated !== true || o.accountId !== accountId || typeof o.symbol !== 'string' || !CONTRACT.test(o.symbol) || !TIME_IN_FORCE.includes(o.timeInForce)) throw new Error('Unexpected Tradovate order.');
    if (!isQuantityNumber(o.orderQty) || typeof o.price !== 'number' || !(o.price > 0) || !Number.isFinite(o.price) || typeof o.clOrdId !== 'string' || !CLIENT_ID.test(o.clOrdId)) throw new Error('Unexpected Tradovate order values.');
    const c = contracts.get(o.symbol);
    if (!c) throw new Error(`Galore hasn't read ${o.symbol}'s contract details yet.`);
    const units = o.price / Number(c.tick);
    if (Math.abs(units - Math.round(units)) > 1e-7) throw new Error('Unexpected Tradovate order price.');
    return { instrument: o.symbol, side, quantity: o.orderQty, limitPrice: dollars(c, o.price), orderType: 'limit', timeInForce: o.timeInForce, clientOrderId: o.clOrdId };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const c = await contract(intent.instrument);
      // The dry run for the fee estimate: the quantity rounded up to whole contracts and the price rounded up to the
      // tick, so the fee is an upper bound. Only this fee dry run is rounded: the order itself keeps its exact quantity.
      const feeOrder = { contractId: c.id, action: ACTION[intent.side], orderQty: Math.max(1, Math.ceil(intent.quantity - 1e-9)), orderType: 'Limit', price: Number((Math.max(1, Math.ceil(intent.limitPrice / c.tickValue - 1e-9)) * Number(c.tick)).toFixed(c.places)) };
      const [acct, risk, cash, positions, sessions, fee, orders, dry] = await Promise.all([
        request('GET', '/account/item', { query: { id: String(accountId) } }), request('GET', '/accountRiskStatus/item', { query: { id: String(accountId) } }),
        request('POST', '/cashBalance/getcashbalancesnapshot', { body: { accountId } }), request('GET', '/position/deps', { query: { masterid: String(accountId) } }),
        request('GET', '/tradingSession/deps', { query: { masterid: String(c.maturityId) } }), request('POST', '/fee/evaluatefillfee', { body: { productId: c.productId, accountId } }),
        request('GET', '/order/deps', { query: { masterid: String(accountId) } }), request('POST', '/order/dryrun', { body: { accountId, orders: [feeOrder] } }),
      ]);
      const a = obj(answer(acct, 'your account')), rs = obj(answer(risk, 'your account risk status')), b = obj(answer(cash, 'your cash balance')), f = obj(answer(fee, 'your fees'));
      const cashUsd = num(b.cashUSD), openPnL = num(b.openPnL);
      if (!Number.isFinite(cashUsd) || !Number.isFinite(openPnL)) throw new Error("Tradovate didn't report your US-dollar cash and open profit or loss. No order was sent.");
      // Buying power counts no leverage: cash, less the full contract value of everything held, less open losses,
      // less the full value of buy orders already working (placed by Galore or not).
      const rows = list(answer(positions, 'your positions')).map(obj).filter(p => p.accountId === accountId && num(p.netPos) !== 0);
      let heldUsd = 0;
      for (const p of rows) {
        const pc = p.contractId === c.id ? c : await contractById(p.contractId), price = num(p.netPrice);
        if (!Number.isFinite(p.netPos) || !(price > 0)) throw new Error(`Tradovate's position in ${pc.name} is incomplete. No order was sent.`);
        heldUsd += Math.abs(p.netPos) * price * pc.vpp;
      }
      let workingBuysUsd = 0, workingSells = 0;
      for (const o of list(answer(orders, 'your working orders')).map(obj).filter(o => o.accountId === accountId && WORKING.includes(o.ordStatus))) {
        const { v, fills } = await versionAndFills(o.id), left = num(v.orderQty) - fills.reduce((x, y) => x + num(y.qty), 0);
        if (!Number.isFinite(left)) throw new Error(`Tradovate's working order ${o.id} is incomplete. No order was sent.`);
        if (left <= 0) continue;
        if (o.action === 'Buy') {
          const oc = o.contractId === c.id ? c : await contractById(o.contractId);
          // A working buy with no limit price (a market or stop order) can't be valued: stop.
          if (!(num(v.price) > 0)) throw new Error(`Tradovate's working buy order ${o.id} has no limit price to count. No order was sent.`);
          workingBuysUsd += left * num(v.price) * oc.vpp;
        } else if (o.contractId === c.id) workingSells += left;
      }
      const here = rows.find(p => p.contractId === c.id), held = here ? num(here.netPos) : 0;
      // No quotes over REST: a sell's limit is checked against Tradovate's previous price for the position instead.
      if (intent.side === 'sell' && held > 0) {
        // netPrice is always above zero here: a held position without one already stopped the trade above.
        const ref = num(here.prevPrice) > 0 ? num(here.prevPrice) : num(here.netPrice);
        if (intent.limitPrice < ref * c.vpp * (1 - SELL_BAND) - 1e-9) throw new Error(`Sell limit $${intent.limitPrice} per contract is more than ${SELL_BAND * 100}% below ${c.name}'s reference price of $${round(ref * c.vpp, 6)} per contract. No order was sent.`);
      }
      // Fees: Tradovate's fee schedule per contract, plus fees charged as a share of the contract's value, or the
      // dry run's own estimate if higher.
      const perContract = await feeParts(f, c.name);
      if (perContract === undefined) throw new Error(`Tradovate didn't report your fees for ${c.name}. No order was sent.`);
      const bps = ['commissionNotionalValueBPS', 'exchangeFeeNotionalValueBPS'].map(k => (f[k] === undefined ? 0 : num(f[k])));
      if (!bps.every(x => x >= 0)) throw new Error(`Tradovate's fees for ${c.name} are unclear. No order was sent.`);
      const d = dry.status === 200 ? obj(dry.body) : {};
      if (d.orderId !== undefined) throw new Error(`Tradovate answered its check with an order id (${String(d.orderId).slice(0, 50)}). Galore won't send another; check it on Tradovate.`);
      const dryFee = (await feeParts(obj(d.fees), c.name)) ?? 0, dryComm = num(obj(d.details).futureCommAndFees);
      const feeUpperBoundUsd = Math.max(intent.quantity * (perContract + intent.limitPrice * (bps[0] + bps[1]) / 10000), dryFee, Number.isFinite(dryComm) ? Math.abs(dryComm) : 0);
      const open = list(answer(sessions, 'the trading hours')).map(obj).some(s => Date.parse(String(s.openTime)) <= checkedAt && checkedAt < Date.parse(String(s.closeTime)));
      return {
        accountId: String(accountId), environment: mode, checkedAt, connected: true, jurisdictionAllowed: true,
        accountEligible: a.id === accountId && a.active === true && a.closed !== true && a.restricted !== true && a.readonly !== true && a.futuresDisabled !== true
          && rs.id === accountId && (rs.adminAction == null || rs.adminAction === 'Normal') && rs.liquidateOnly == null && rs.userTriggeredLiqOnly !== true,
        sessionOpen: open, instrumentTradable: c.status === 'ReadyToTrade' && c.expires > checkedAt,
        currency: 'USD', buyingPowerUsd: Math.max(0, cashUsd - heldUsd - Math.max(0, -openPnL) - workingBuysUsd), availableQuantity: Math.max(0, held - workingSells),
        tickSize: c.tickValue, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, minPrice: c.tickValue, maxPrice: 1e12,
        feeUpperBoundUsd, supportedTimeInForce: TIME_IN_FORCE,
      };
    },
    async compile(intent, clientOrderId) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Tradovate orders here are Day, GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const orderQty = Number(orderQuantity(intent.quantity, 'Tradovate'));
      const c = contracts.get(intent.instrument) ?? await contract(intent.instrument);
      return { accountId, action: ACTION[intent.side], symbol: c.name, orderQty, orderType: 'Limit', price: points(c, intent.limitPrice), timeInForce: intent.timeInForce, isAutomated: true, clOrdId: clientOrderId };
    },
    /** Tradovate's pre-trade risk check of this order at /order/dryrun: it answers without an order id. */
    async review(payload) {
      const order = inspect(payload), c = contracts.get(order.instrument);
      const r = await request('POST', '/order/dryrun', { body: { accountId, orders: [{ contractId: c.id, action: payload.action, orderQty: payload.orderQty, orderType: 'Limit', price: payload.price }] } });
      const d = obj(r.body);
      if (d.orderId !== undefined) return { ok: false, message: `Tradovate answered its check with an order id (${String(d.orderId).slice(0, 50)}). Galore won't send another; check it on Tradovate.` };
      if (r.status === 200 && !d.errorText && (d.rejectReason === undefined || d.rejectReason === 'Success')) return { ok: true, message: "Tradovate's pre-trade risk check passed this order without placing it." };
      const why = [d.rejectReason, d.errorText].filter(Boolean).map(String).join(': ').slice(0, 500) || `answer ${r.status}`;
      return { ok: false, message: `Tradovate would refuse this order (${why}). Nothing was sent.` };
    },
    /**
     * Places the order once. Only a plainly pre-trade failureReason means nothing was placed; any other answer is
     * unknown, and Galore finds the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      inspect(payload);
      const r = await request('POST', '/order/placeorder', { signal: gate?.signal, body: payload }), d = obj(r.body);
      const failed = d.failureReason !== undefined && d.failureReason !== 'Success';
      if (r.status === 200 && !failed && !d.failureText && Number.isSafeInteger(d.orderId) && d.orderId > 0)
        return { state: 'accepted', orderId: String(d.orderId), filledQuantity: 0, averageFillPrice: null, message: 'Tradovate accepted the order.' };
      // A refusal that still names an order id may have left an order behind: lookup decides.
      if (r.status === 200 && failed && REFUSED.includes(d.failureReason) && d.orderId === undefined)
        return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Tradovate refused the order: ${d.failureReason}${d.failureText ? ` (${String(d.failureText).slice(0, 300)})` : ''}.` };
      throw new Error(`Tradovate's answer was unclear (${String(d.failureReason ?? r.status)}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id among the account's orders. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id.');
      const orders = list(answer(await request('GET', '/order/deps', { query: { masterid: String(accountId) } }), 'the order lookup')).map(obj);
      // Only an order carrying this exact id, on this account, counts: another order is never taken for this one.
      const found = orders.filter(o => o.clOrdId === clientOrderId && o.accountId === accountId);
      if (found.length > 1) throw new Error('Tradovate returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      return previous.state === 'unknown'
        ? { ...previous, message: 'Tradovate has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held in dollars. Tradovate sends prices only over its WebSocket, so open positions can't be valued here. */
    async holdings() {
      const open = list(answer(await request('GET', '/position/deps', { query: { masterid: String(accountId) } }), 'your positions')).map(obj).filter(p => num(p.netPos) !== 0);
      if (open.length) throw new Error("Tradovate sends live prices only over its streaming connection, so the contracts you hold can't be valued here.");
      return { investedUsd: 0 };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment();
  const accountId = Number(env('TRADOVATE_ACCOUNT_ID'));
  if (!Number.isSafeInteger(accountId)) throw new Error('TRADOVATE_ACCOUNT_ID must be the numeric account id.');
  const venue = process.env.TRADOVATE_VENUE === 'NinjaTrader' ? 'NinjaTrader' : 'Tradovate';
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = tradovateRequest({ token: () => env('TRADOVATE_ACCESS_TOKEN'), mode, ...(fetchImpl ? { fetchImpl } : {}) });
  return { id: `${venue.toLowerCase()}-bot`, venue, environment: mode, accountId: String(accountId), binding: `sample:tradovate:${accountId}:orders-v1`, approvalOrigins: ['https://trader.tradovate.com'],
    capabilities: { assetClass: 'futures', contractMultiplier: 1 /* prices are already US dollars per contract */, orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, priceUnit: 'usd_per_contract' },
    ...tradovateTrading({ request, accountId, mode }),
    setupCheck: () => probeBrokerSetup({ broker: venue === 'NinjaTrader' ? 'ninjatrader' : 'tradovate', request, accountId }) };
}

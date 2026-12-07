// Sample Interactive Brokers bot module: Galore's setup check plus real limit-order code, through the Client Portal
// gateway running on this computer (it keeps the brokerage sign-in; this module holds no password).
//
// Nothing here ever sends a cancel: at Interactive Brokers, cancelling order id -1 cancels every open order. Nothing
// here ever answers an order confirmation question for you either (see submit).
//
// How an order goes out (US-listed stocks priced in US dollars, limit orders only). Fractional quantities are always
// allowed: the ticket carries the exact quantity, and if Interactive Brokers can't split a share for this account or
// stock, its own what-if check or order answer refuses it and that message is passed back.
// - snapshot reads IBKR's own state: the account's base currency, available funds and cash, the contract (its one US
//   listing, currency and order rules), today's regular trading hours, the bid and ask, what you hold and what open
//   sell orders already use. Any unclear answer stops the trade.
// - compile writes the exact order ticket; inspect decodes it back independently, and Galore compares the two.
// - review sends that exact ticket to IBKR's what-if endpoint: IBKR checks it and reports the commission, never places it.
// - submit places it once, tagged with Galore's id in cOID. If the answer is lost, lookup finds the same order by that
//   id (IBKR shows it back as order_ref) in the day's orders. Nothing here ever sends an order twice.
//
// Environment: IBKR_ACCOUNT_ID, GALORE_BOT_ENV=live or paper (required: the gateway serves both kinds of login),
// optionally IBKR_GATEWAY (default https://localhost:5000/v1/api; it must be on this computer).
//
// IBKR docs used (Web API v1; the campus page https://www.interactivebrokers.com/campus/ibkr-api-page/cpapi-v1/ now
// points to these):
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/orders/place-order.md (body, cOID "no longer than 64
//   characters", unique for 24 hours; a reply message "must be responded to before the order will submit"; account
//   refusals come back as 200 with {"error": ...})
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/orders/order-error-details.md (pre-trade refusals)
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/orders/preview-order-what-if-order.md ("preview order
//   without actually submitting the order"; amount.commission is a string such as "1 USD")
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/order-monitoring/live-orders.md (the day's orders;
//   pre-flight request; order_ref carries cOID) and order-monitoring/order-status-value.md (status values)
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/contract/ (trsrv/stocks, contract info, contract
//   rules with increment, incrementRules, orderTypes, tifTypes, canTradeAcctIds; contract/trading-schedule)
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/market-data/live-market-data-snapshot.md (fields 31
//   last with "H" prefix when halted, 84 bid, 86 ask; the first request only starts the data)
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/portfolio/ (accounts with base currency, summary,
//   position by conid, positions pages of 100)
// - https://www.interactivebrokers.com/docs/web-api/v1/endpoints/orders/cancel-order.md ("-1 will cancel all open
//   orders": never called here)
// - https://www.interactivebrokers.com/en/pricing/commissions-stocks.php (US stocks: Fixed and Tiered commissions are
//   at most 1% of trade value; Tiered adds exchange fees, NSCC/DTC clearing USD 0.00020 per share, NYSE pass-through
//   commission x 0.000175 and FINRA pass-through commission x 0.00056; SEC fee 0.0000206 x sale value)
// - SEC Rule 610(c), https://www.ecfr.gov/current/title-17/section-242.610 (an exchange's access fee is at most
//   USD 0.003 per share), the bound used for exchange fees, which IBKR lists per venue without one number
// - FINRA By-Laws Schedule A section 1, https://www.finra.org/rules-guidance/rulebooks/corporate-organization/section-1-member-regulatory-fees
//   (TAF USD 0.000166 per share sold, at most USD 8.30 per trade)
// - CAT fees, https://www.catnmsplan.com/sites/default/files/2025-01/01.28.25-CAT_Fee_Alert_2025-1.pdf and later alerts
//   (rates per executed equivalent share change over time; the highest published, USD 0.000035, is used as the bound)
// - OpenAPI spec https://api.ibkr.com/gw/api/v3/api-docs (GET /iserver/accounts isPaper and selectedAccount; POST
//   /iserver/account switches the selected account, {set, acctId}; GET /iserver/account/orders {orders, snapshot}
//   with acct per order; GET /iserver/account/trades?days= up to 7 days of executions with order_ref, account, side
//   B or S, size, price; GET /portfolio/{id}/ledger keyed by currency with cashbalance)
// Unconfirmed in IBKR's docs, so handled safely: which characters cOID allows (Galore sends 32 lowercase hex), whether
// the rules answer is wrapped in "rules" (both read), whether the 1% cap covers exchange fees (IBKR's own what-if
// commission must fit under Galore's bound or the review fails), and whether what-if ever shows a commission range
// (anything but one plain USD amount fails the review).
import { makeRequest, env, requireToolkit, declaredEnvironment, localGatewayFetch, orderQuantity, isQuantityNumber, QUANTITY_STEP } from './_shared.mjs';

export function ibkrRequest({ gateway = 'https://localhost:5000/v1/api', fetchImpl = localGatewayFetch }) {
  return makeRequest({ base: gateway, fetchImpl, sign: ({ body }) => ({
    headers: { Accept: 'application/json', 'User-Agent': 'galore-sample-bot', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const DECIMAL = /^\d+(\.\d+)?$/;
// IBKR stock symbols: letters and digits, a class after one space or a dot (BRK B, BRK.B).
const SYMBOL = /^[A-Z][A-Z0-9]{0,9}(?:[ .][A-Z])?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const TIME_IN_FORCE = ['DAY', 'GTC', 'IOC'];
const PAYLOAD_KEYS = ['acctId', 'cOID', 'conid', 'orderType', 'outsideRTH', 'price', 'quantity', 'side', 'tif'];
const SIDES = { buy: 'BUY', sell: 'SELL' };
/** Statuses of an order still working at IBKR (order-status-value.md). */
const LIVE = ['PendingSubmit', 'PreSubmitted', 'Submitted', 'PendingCancel', 'PreCancelled', 'WarnState'];
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than Interactive Brokers takes for this stock (${places}). No order was sent.`);
  return text;
}
const cents = v => Math.max(0, Math.ceil(v * 100 - 1e-9) / 100);
/**
 * The most an order can cost in fees on IBKR US stocks, each part rounded up to the cent: commission at most 1% of
 * trade value (Fixed and Tiered) with IBKR's NYSE and FINRA pass-through on it, exchange fees at the SEC Rule 610 cap
 * of USD 0.003 per share, NSCC/DTC clearing USD 0.0002 per share, the CAT fee at its highest published rate, and on
 * sales the SEC fee and FINRA's TAF.
 */
export function ibkrFeeBound(side, quantity, price) {
  const value = quantity * price, commission = value * 0.01;
  return cents(commission) + cents(commission * (0.000175 + 0.00056)) + cents(quantity * 0.003) + cents(quantity * 0.0002) + cents(quantity * 0.000035)
    + (side === 'sell' ? cents(value * 0.0000206) + cents(Math.min(quantity * 0.000166, 8.3)) : 0);
}
function answer(r, what) {
  if (r.status !== 200 || r.body === null || typeof r.body !== 'object') throw new Error(`Interactive Brokers didn't answer ${what} (${r.status}). No order was sent.`);
  return r.body;
}

/** The trading half of the connection: IBKR's state, the exact ticket, IBKR's what-if check, one send and lookup. */
export function ibkrTrading({ request, accountId, environment, now = Date.now, pause = ms => new Promise(r => setTimeout(r, ms)) }) {
  const contracts = new Map(); // by symbol, read fresh by each snapshot
  const symbols = new Map(); // conid -> symbol, from IBKR's own symbol lookup
  const acct = encodeURIComponent(accountId);

  async function contract(instrument, side) {
    if (!SYMBOL.test(instrument)) throw new Error(`Use the stock's US symbol, such as AAPL or BRK B. "${instrument}" isn't one. No order was sent.`);
    const listed = obj(answer(await request('GET', '/trsrv/stocks', { query: { symbols: instrument } }), 'the symbol lookup'))[instrument];
    const ids = [...new Set((Array.isArray(listed) ? listed : []).flatMap(e => (Array.isArray(obj(e).contracts) ? obj(e).contracts : [])).filter(c => obj(c).isUS === true).map(c => num(obj(c).conid)))];
    if (ids.length !== 1 || !Number.isInteger(ids[0]) || ids[0] <= 0) throw new Error(`Interactive Brokers lists ${ids.length} US listings for ${instrument}, so Galore won't guess which one. No order was sent.`);
    const conid = ids[0];
    const exchange = String(obj((listed ?? []).flatMap(e => obj(e).contracts ?? []).find(c => num(obj(c).conid) === conid)).exchange ?? '');
    const info = obj(answer(await request('GET', `/iserver/contract/${conid}/info`), 'the contract details'));
    if (info.currency !== 'USD') throw new Error(`${instrument} isn't priced in US dollars at Interactive Brokers, and Galore checks every trade in dollars. No order was sent.`);
    const raw = obj(answer(await request('POST', '/iserver/contract/rules', { body: { conid, isBuy: side === 'buy' } }), 'the order rules'));
    const rules = obj(raw.rules ?? raw);
    if (!Array.isArray(rules.orderTypes) || !Array.isArray(rules.tifTypes)) throw new Error(`Interactive Brokers' order rules for ${instrument} are incomplete. No order was sent.`);
    const c = { conid, exchange, rules };
    contracts.set(instrument, c); symbols.set(conid, instrument);
    return c;
  }
  /** IBKR's price step for this price: the incrementRules band it falls in, else the single increment. */
  function step(rules, price) {
    const bands = (Array.isArray(rules.incrementRules) ? rules.incrementRules : []).map(b => ({ edge: num(obj(b).lowerEdge), inc: obj(b).increment })).filter(b => Number.isFinite(b.edge)).sort((a, b) => a.edge - b.edge);
    const i = bands.findLastIndex(b => b.edge <= price);
    const inc = i >= 0 ? bands[i].inc : rules.increment;
    const places = placesOf(inc), tick = num(inc);
    if (!Number.isFinite(places) || !(tick > 0)) throw new Error('Interactive Brokers didn\'t say what price steps this stock takes. No order was sent.');
    return { tick, places, min: i >= 0 ? Math.max(bands[i].edge, tick) : tick, max: i >= 0 && i + 1 < bands.length ? bands[i + 1].edge : 1e9 };
  }
  /**
   * This account, selected on the gateway, with its paper or live flag checked against GALORE_BOT_ENV. Orders and
   * account reads follow the selected account, so another account's orders are never read as this one's.
   */
  async function selectAccount() {
    let a = obj(answer(await request('GET', '/iserver/accounts'), 'the account list'));
    if (!Array.isArray(a.accounts) || !a.accounts.includes(accountId)) throw new Error(`Interactive Brokers doesn't list account ${accountId} on this sign-in. No order was sent.`);
    if (a.selectedAccount !== accountId) {
      const set = obj(answer(await request('POST', '/iserver/account', { body: { acctId: accountId } }), 'the account switch'));
      if (set.set !== true || set.acctId !== accountId) throw new Error(`Interactive Brokers didn't switch to account ${accountId}. No order was sent.`);
      a = obj(answer(await request('GET', '/iserver/accounts'), 'the account list'));
      if (a.selectedAccount !== accountId) throw new Error(`Interactive Brokers didn't switch to account ${accountId}. No order was sent.`);
    }
    // IBKR's own flag; paper account ids start with DU (or DF for an advisor's paper master) when the flag is absent.
    const paper = typeof a.isPaper === 'boolean' ? a.isPaper : /^D[UF]/.test(accountId);
    if (paper !== (environment === 'paper')) throw new Error(`Account ${accountId} is a ${paper ? 'paper' : 'real-money'} account, but GALORE_BOT_ENV says ${environment}. No order was sent.`);
  }
  /** The day's orders on this account, after the pre-flight request IBKR asks for, only from a complete answer. */
  async function todaysOrders() {
    await selectAccount();
    await request('GET', '/iserver/account/orders');
    const b = obj(answer(await request('GET', '/iserver/account/orders'), 'the order list'));
    if (!Array.isArray(b.orders) || b.snapshot !== true) throw new Error('Interactive Brokers didn\'t send a complete list of the day\'s orders. No order was sent.');
    return b.orders.map(obj).filter(o => o.acct === accountId);
  }
  /** Executions of up to 7 days carrying this id, for an order that has left the day's list. */
  async function pastFills(id, intent) {
    const rows = answer(await request('GET', '/iserver/account/trades', { query: { days: '7' } }), 'the recent trades');
    if (!Array.isArray(rows)) throw new Error('Interactive Brokers didn\'t list your recent trades.');
    const mine = rows.map(obj).filter(t => t.order_ref === id && (t.account ?? t.accountCode) === accountId);
    if (intent && mine.some(t => t.symbol !== intent.instrument || t.side !== SIDES[intent.side][0])) throw new Error('Interactive Brokers\' trades for this id don\'t match this trade. Galore left them alone.');
    const size = mine.reduce((n, t) => n + num(t.size), 0), value = mine.reduce((n, t) => n + num(t.size) * num(t.price), 0);
    if (mine.length && !(size > 0 && value > 0)) throw new Error('Interactive Brokers\' trades for this id have no size or price. Galore will read them again.');
    return { size, average: mine.length === 1 ? num(mine[0].price) : value / size, orderIds: [...new Set(mine.map(t => String(t.order_id ?? '')))] };
  }
  async function quote(conid) {
    for (let attempt = 0; attempt < 2; attempt++) {
      // The first request for a stock only starts IBKR's data; the next one carries the prices.
      const rows = answer(await request('GET', '/iserver/marketdata/snapshot', { query: { conids: String(conid), fields: '31,84,86' } }), 'the price');
      const row = obj((Array.isArray(rows) ? rows : []).find(x => num(obj(x).conid) === conid));
      const bid = num(row['84']), ask = num(row['86']);
      if (bid > 0 && ask > 0) return { bid, ask, halted: /^H/.test(String(row['31'] ?? '')) };
      if (attempt === 0) await pause(500);
    }
    throw new Error('Interactive Brokers didn\'t send a bid and ask for this stock. Check your market data subscription. No order was sent.');
  }
  async function openNow(c) {
    const s = obj(answer(await request('GET', '/contract/trading-schedule', { query: { conid: String(c.conid), exchange: c.exchange } }), 'the trading hours'));
    if (!s.schedules || typeof s.schedules !== 'object') throw new Error('Interactive Brokers didn\'t send the trading hours. No order was sent.');
    const t = now() / 1000;
    return Object.values(s.schedules).some(day => (Array.isArray(obj(day).liquid_hours) ? obj(day).liquid_hours : []).some(w => num(obj(w).opening) <= t && t < num(obj(w).closing)));
  }

  /** IBKR's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const size = num(o.totalSize), done = num(o.filledQuantity) || 0, avg = num(o.avgPrice), id = String(o.orderId ?? '');
    const side = String(o.side ?? '').toUpperCase();
    if (intent && (String(o.ticker) !== intent.instrument || !(side === SIDES[intent.side] || side === SIDES[intent.side][0]) || !/^(lmt|limit)$/i.test(String(o.orderType)) || Math.abs(size - intent.quantity) > 1e-9 || Math.abs(num(o.price) - intent.limitPrice) > 1e-9)) throw new Error(`Interactive Brokers' order ${id} doesn't match this trade. Galore left it alone.`);
    if (!/^\d+$/.test(id) || !Number.isFinite(size) || size <= 0) throw new Error(`Interactive Brokers' order ${id} is missing its size or id. Galore will read it again.`);
    if (done > 0 && !(avg > 0)) throw new Error(`Interactive Brokers' order ${id} has fills without a price. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 ? avg : null };
    const status = String(o.status ?? '');
    if (LIVE.includes(status)) return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Interactive Brokers filled ${done} of ${size} so far.` : `Interactive Brokers has the order (${status}).` };
    if (status === 'Filled') return done >= size - 1e-9 ? { ...base, state: 'filled', message: `Interactive Brokers filled all ${size}.` } : { ...base, state: 'partially_filled', message: `Interactive Brokers filled ${done} of ${size} so far.` };
    // Cancelled covers orders the destination rejected; Inactive is an order no longer working (rejected or cancelled).
    if (status === 'Cancelled' || status === 'Inactive') return done > 0 ? { ...base, state: 'canceled', message: `Interactive Brokers ended the order after filling ${done} of ${size}.` } : { ...base, state: status === 'Inactive' ? 'rejected' : 'canceled', message: `Interactive Brokers ${status === 'Inactive' ? 'did not accept' : 'cancelled'} the order. Nothing filled.` };
    throw new Error(`Interactive Brokers reported an unknown order status for ${id}. Galore will read it again.`);
  }

  /** Decodes the exact ticket IBKR will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Interactive Brokers order fields.');
    if (o.acctId !== accountId || o.orderType !== 'LMT' || !['BUY', 'SELL'].includes(o.side) || !TIME_IN_FORCE.includes(o.tif) || o.outsideRTH !== false) throw new Error('Unexpected Interactive Brokers order.');
    if (typeof o.price !== 'number' || !DECIMAL.test(String(o.price)) || !(o.price > 0) || !isQuantityNumber(o.quantity) || !Number.isInteger(o.conid) || typeof o.cOID !== 'string' || !/^[0-9a-f]{32}$/.test(o.cOID)) throw new Error('Unexpected Interactive Brokers order values.');
    const instrument = symbols.get(o.conid);
    if (!instrument) throw new Error('Unexpected Interactive Brokers contract.');
    return { instrument, side: o.side === 'BUY' ? 'buy' : 'sell', quantity: o.quantity, limitPrice: o.price, orderType: 'limit', timeInForce: o.tif, clientOrderId: `galore-${o.cOID}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      await selectAccount();
      const accounts = answer(await request('GET', '/portfolio/accounts'), 'the account details');
      const account = obj((Array.isArray(accounts) ? accounts : []).find(a => obj(a).accountId === accountId || obj(a).id === accountId));
      if (!Object.keys(account).length) throw new Error(`Interactive Brokers doesn't list account ${accountId} on this sign-in. No order was sent.`);
      if (account.currency !== 'USD') throw new Error('This Interactive Brokers account keeps its books in another currency, and Galore checks every trade in dollars. No order was sent.');
      const c = await contract(intent.instrument, intent.side), s = step(c.rules, intent.limitPrice);
      const [q, open, summary, ledger, held, orders] = [await quote(c.conid), await openNow(c),
        obj(answer(await request('GET', `/portfolio/${acct}/summary`), 'your funds')), obj(answer(await request('GET', `/portfolio/${acct}/ledger`), 'your cash')),
        answer(await request('GET', `/portfolio/${acct}/position/${c.conid}`), 'your position'), await todaysOrders()];
      const usd = field => { const f = obj(summary[field]); if (f.currency !== 'USD' || !Number.isFinite(num(f.amount))) throw new Error(`Interactive Brokers didn't report your ${field} in dollars. No order was sent.`); return num(f.amount); };
      // Money Galore can spend without borrowing: the smaller of IBKR's available funds and the US dollar cash itself
      // (the USD ledger row, so cash in other currencies never stands behind a dollar loan).
      const dollars = obj(ledger.USD), cash = num(dollars.cashbalance);
      if (dollars.currency !== 'USD' || !Number.isFinite(cash)) throw new Error('Interactive Brokers didn\'t report your US dollar cash. No order was sent.');
      const spendable = Math.max(0, Math.min(usd('availablefunds'), cash));
      if (!Array.isArray(held)) throw new Error('Interactive Brokers didn\'t report your position. No order was sent.');
      const shares = held.map(obj).filter(p => num(p.conid) === c.conid).reduce((n, p) => n + (num(p.position) || 0), 0);
      // Shares already promised to working sell orders can't be sold again.
      const promised = orders.filter(o => num(o.conid) === c.conid && String(o.side).toUpperCase().startsWith('S') && LIVE.includes(String(o.status))).reduce((n, o) => n + (num(o.remainingQuantity) || 0), 0);
      const tif = TIME_IN_FORCE.filter(t => c.rules.tifTypes.some(x => String(x).split('/')[0] === t));
      // IBKR's list of accounts that may trade this stock: missing means not confirmed, which stops the trade.
      const canTrade = Array.isArray(c.rules.canTradeAcctIds) && c.rules.canTradeAcctIds.includes(accountId);
      return {
        accountId, environment, checkedAt, connected: true, accountEligible: canTrade, jurisdictionAllowed: true,
        sessionOpen: open, instrumentTradable: c.rules.orderTypes.map(String).includes('limit') && !q.halted && !c.rules.error,
        currency: 'USD', buyingPowerUsd: spendable, availableQuantity: Math.max(0, shares - promised),
        tickSize: s.tick, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, minPrice: s.min, maxPrice: s.max,
        feeUpperBoundUsd: ibkrFeeBound(intent.side, intent.quantity, intent.limitPrice), supportedTimeInForce: tif, bid: q.bid, ask: q.ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Interactive Brokers orders here are DAY, GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const c = contracts.get(intent.instrument) ?? await contract(intent.instrument, intent.side), s = step(c.rules, intent.limitPrice);
      return { acctId: accountId, conid: c.conid, cOID: id, orderType: 'LMT', price: Number(exact(intent.limitPrice, s.places, 'price')), side: SIDES[intent.side], tif: intent.timeInForce, quantity: Number(orderQuantity(intent.quantity, 'Interactive Brokers')), outsideRTH: false };
    },
    /** IBKR's what-if check of this exact ticket: checked and priced, never placed. */
    async review(payload) {
      const order = inspect(payload);
      const r = await request('POST', `/iserver/account/${acct}/orders/whatif`, { body: { orders: [payload] } }), b = obj(r.body);
      if (Array.isArray(r.body)) return { ok: false, message: 'Interactive Brokers asked a question during its check. Galore never answers those for you. Nothing was sent.' };
      if (b.order_id !== undefined || b.orderId !== undefined) return { ok: false, message: 'Interactive Brokers answered its check with an order id. Galore won\'t send another; check it in Interactive Brokers.' };
      if (r.status !== 200 || typeof b.error === 'string') return { ok: false, message: `Interactive Brokers would refuse this order: ${String(b.error ?? `answer ${r.status}`).slice(0, 300)}.` };
      const fee = /^([\d,]+(?:\.\d+)?) USD$/.exec(String(obj(b.amount).commission ?? ''))?.[1];
      if (fee === undefined) return { ok: false, message: 'Interactive Brokers\' check didn\'t show one commission in dollars, so Galore can\'t bound the cost. Nothing was sent.' };
      const bound = ibkrFeeBound(order.side, order.quantity, order.limitPrice);
      if (Number(fee.replace(/,/g, '')) > bound) return { ok: false, message: `Interactive Brokers would charge $${fee}, more than the $${bound} Galore allowed for. Nothing was sent.` };
      return { ok: true, message: `Interactive Brokers checked this exact order without placing it (commission $${fee}${b.warn ? `; note: ${String(b.warn).slice(0, 200)}` : ''}).` };
    },
    /**
     * Places the order once. A documented refusal, or a confirmation question (IBKR places nothing until it is
     * answered, and Galore never answers it), means nothing was placed; any other answer is unknown, and Galore finds
     * the order by its client id instead of sending again.
     */
    async submit(payload, gate) {
      inspect(payload);
      const r = await request('POST', `/iserver/account/${acct}/orders`, { signal: gate?.signal, body: { orders: [payload] } }), list = Array.isArray(r.body) ? r.body.map(obj) : null;
      if (r.status === 200 && list?.length === 1 && typeof list[0].order_id === 'string' && /^\d+$/.test(list[0].order_id))
        return { state: 'accepted', orderId: list[0].order_id, filledQuantity: 0, averageFillPrice: null, message: `Interactive Brokers accepted the order (${String(list[0].order_status ?? 'sent').slice(0, 40)}).` };
      if (r.status === 200 && list?.length === 1 && typeof list[0].id === 'string' && Array.isArray(list[0].messageIds) && list[0].order_id === undefined) {
        const said = (Array.isArray(list[0].message) ? list[0].message : []).join(' ').slice(0, 300);
        return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Interactive Brokers asked to confirm this order (${list[0].messageIds.join(', ')}: ${said}). Galore never confirms for you, so the order was not placed.` };
      }
      const b = obj(r.body);
      if ((r.status === 200 || r.status === 400) && typeof b.error === 'string' && Object.keys(b).every(k => k === 'error'))
        return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Interactive Brokers refused the order: ${b.error.slice(0, 500)}.` };
      throw new Error(`Interactive Brokers' answer was unclear (${r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id in the day's orders. Never sends, confirms or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      // Only an order carrying this exact id counts: another order must never be taken for this one.
      const found = (await todaysOrders()).filter(o => o.order_ref === id);
      if (found.length > 1) throw new Error('Interactive Brokers returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      // Gone from the day's list (an order from an earlier session): its executions of the last 7 days still say how
      // much filled. All of it is filled; part of it is reported as a partial fill and read again.
      const past = await pastFills(id, intent);
      if (past.size > 0) {
        const orderId = previous.orderId ?? (past.orderIds.length === 1 && /^\d+$/.test(past.orderIds[0]) ? past.orderIds[0] : undefined);
        if (!orderId || (previous.orderId && past.orderIds.some(x => x !== previous.orderId))) throw new Error('Interactive Brokers\' trades for this id belong to another order. Galore left them alone.');
        const total = intent?.quantity;
        if (total === undefined) throw new Error('Galore needs the trade itself to read fills from an earlier session.');
        if (past.size > total + 1e-9) throw new Error('Interactive Brokers\' trades for this id add up to more than the order. Galore left them alone.');
        if (past.size >= total - 1e-9) return { orderId, filledQuantity: past.size, averageFillPrice: past.average, state: 'filled', message: `Interactive Brokers filled all ${total} (read from its recent trades).` };
        if (past.size > previous.filledQuantity) return { orderId, filledQuantity: past.size, averageFillPrice: past.average, state: 'partially_filled', message: `Interactive Brokers filled ${past.size} of ${total} so far (read from its recent trades).` };
      }
      return previous.state === 'unknown'
        ? { ...previous, message: 'Interactive Brokers has no order with this id today. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** The market value of every position on the account, in dollars. A position in another currency stops those buys. */
    async holdings() {
      answer(await request('GET', '/portfolio/accounts'), 'the account details');
      let investedUsd = 0;
      for (let page = 0; page < 50; page++) {
        const rows = answer(await request('GET', `/portfolio/${acct}/positions/${page}`), 'your positions');
        if (!Array.isArray(rows)) throw new Error('Interactive Brokers didn\'t list your positions.');
        for (const p of rows.map(obj)) {
          if (p.currency !== 'USD') throw new Error(`You hold ${String(p.ticker ?? p.conid)} in another currency, so what you hold can't be counted in dollars.`);
          const v = num(p.mktValue);
          if (!Number.isFinite(v)) throw new Error(`Interactive Brokers didn't send a value for ${String(p.ticker ?? p.conid)}.`);
          investedUsd += Math.abs(v);
        }
        if (rows.length < 100) return { investedUsd };
      }
      throw new Error('You hold more positions than this sample reads.');
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), accountId = env('IBKR_ACCOUNT_ID');
  const mode = declaredEnvironment('Interactive Brokers');
  const request = ibkrRequest({ gateway: process.env.IBKR_GATEWAY || undefined, ...(galore.fetchImpl ? { fetchImpl: galore.fetchImpl } : {}) });
  
  return { id: 'ibkr-bot', venue: 'Interactive Brokers', environment: mode, accountId, binding: `sample:ibkr:${accountId}:orders-v1`, approvalOrigins: ['https://www.interactivebrokers.com'],
    capabilities: { assetClass: 'equity', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP },
    ...ibkrTrading({ request, accountId, environment: mode }),
    setupCheck: () => probeBrokerSetup({ broker: 'ibkr', request }) };
}

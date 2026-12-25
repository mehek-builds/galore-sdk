// Sample MetaTrader 5 bot module: Galore's setup check plus real limit-order code, through the bridge in
// mt5_bridge.py (in this folder) running beside the signed-in terminal. The broker sign-in stays in the terminal; this module
// holds only the bridge token.
//
// How an order goes out:
// - snapshot asks the bridge (`sample_snapshot`) for the account, the symbol and its last tick: buying power in US
//   dollars, the symbol's trade mode, profit and margin currencies, limit-order and expiry flags, tick size, volume step,
//   minimum and maximum, MT5's own dollar value of one tick per lot, and best bid and ask. Any unclear answer stops the
//   trade.
// - Buying power is the bridge's figure: equity, minus the dollar value of every open position and every pending order
//   in the account (each valued with MT5's own tick values; a symbol it can't value stops the trade), never below 0.
//   It ignores leverage on purpose: Galore only spends money the account holds outright.
// - compile writes the exact bridge order; inspect decodes it back independently, and Galore compares the two.
// - review has the terminal run MT5's own order_check on that exact order: checked, never sent.
// - submit has the bridge call order_send once, tagged with this sample's magic number and Galore's client id in the
//   comment. The bridge writes the id to its journal before sending and never sends the same id again. If the answer
//   is lost, lookup finds the order by magic number and comment (or the ticket the bridge journaled), in open orders,
//   then in history, with fills from the deal history. Nothing here ever sends an order twice or cancels one.
//
// Units: Galore's quantity is MT5 lots and its price is the symbol's price. Galore checks every trade in dollars as
// quantity times price, so only symbols where MT5 itself values one lot at one US dollar per 1.0 of price are taken
// (trade_tick_value / trade_tick_size = 1 on a USD account, such as many US share CFDs with a contract size of 1).
// Forex pairs, indices and anything priced in another currency are refused: MT5's tick value converts them, but one
// lot is then not worth its price in dollars, so Galore's dollar limits would be wrong.
//
// Accounts: USD netting accounts only (retail netting or exchange); the bridge refuses hedging accounts. The symbol's
// profit and margin currencies must both be US dollars.
//
// Buys only. This sample can't sell safely, so every sell is refused before anything is sent. A resting MT5 sell limit
// (GTC or DAY) has no reduce-only flag, so on a netting account it opens a short if your position shrinks before it
// fills. An immediate deal (TRADE_ACTION_DEAL with ORDER_FILLING_FOK or IOC) can't rest, but MT5's documents don't
// promise it stays within a limit price: under Market and Exchange execution a deal needs no price at all and fills
// at prices the server decides (https://www.mql5.com/en/docs/constants/structures/mqltraderequest, "Execution Types"),
// and nothing documents that IOC or FOK refuse a worse price. So no sell is sent. Close positions in the terminal.
//
// Session: MT5 stamps ticks with the trade server's clock, which is often not UTC (many brokers run UTC+2 or UTC+3
// and move with daylight saving; the MQL5 docs call it trade server time but give no offset, so this is unconfirmed
// for each broker). The operator sets GATE_MT5_SERVER_UTC_OFFSET_MINUTES to the server's current offset from UTC
// (120 for UTC+2), checked against the terminal's Market Watch clock. The bridge's own UTC clock plus that offset is
// the server's time now. A tick more than 5 seconds in that future means the offset is wrong, and the trade stops; a
// tick older than 2 minutes means the market isn't trading, and the session counts as closed. An offset set too high
// only closes the session. One set too low (say an hour, after a daylight-saving change) puts every fresh tick in the
// future, so while the market trades it stops every trade at once; the one case it can't catch is a quote that is
// itself about that error old, which then looks fresh. Keep the offset current.
//
// Fees: MT5 gives no commission figure before a trade, so the operator must set GATE_MT5_COMMISSION_PER_LOT_USD to
// the most the broker charges per lot for one order (0 only if the broker's published terms say no commission).
// Without it every trade stops.
//
// Client id: Galore's id is `galore-` plus 32 hex digits (128 bits). MT5's comment is kept to 31 characters by this
// sample (the documented field gives no length; 31 is the bridge's existing limit, unconfirmed), so the same 128-bit
// number is written in base 36: `g` plus 25 lowercase base-36 digits, zero padded (26 characters). The mapping is
// one to one, so no two Galore ids share a comment. If a broker rewrites comments, the bridge still finds the order
// by the ticket it journaled; if it can't, the order stays unknown and is never sent again.
//
// Environment: GATE_MT5_ACCOUNT (server:login), GATE_MT5_BRIDGE_TOKEN, GATE_MT5_COMMISSION_PER_LOT_USD,
// GATE_MT5_SERVER_UTC_OFFSET_MINUTES, optionally
// GATE_MT5_BRIDGE_URL (default http://127.0.0.1:8766), GALORE_BOT_ENV (must match the bridge's GATE_MT5_MODE; demo
// accounts are paper, real accounts live).
//
// Docs: https://www.mql5.com/en/docs/python_metatrader5/mt5ordersend_py
//       https://www.mql5.com/en/docs/python_metatrader5/mt5ordercheck_py
//       https://www.mql5.com/en/docs/python_metatrader5/mt5historyordersget_py
//       https://www.mql5.com/en/docs/python_metatrader5/mt5historydealsget_py
//       https://www.mql5.com/en/docs/python_metatrader5/mt5ordersget_py
//       https://www.mql5.com/en/docs/constants/structures/mqltraderequest
//       https://www.mql5.com/en/docs/constants/tradingconstants/orderproperties (ORDER_FILLING_RETURN for pending orders)
//       https://www.mql5.com/en/docs/constants/environment_state/marketinfoconstants (tick value, trade modes, expiry flags)
//       https://www.mql5.com/en/docs/constants/errorswarnings/enum_trade_return_codes
import { env, requireToolkit, environment, withTimeout } from './_shared.mjs';

/** Reads the terminal's trading switches through the bridge. Returns nulls when the bridge doesn't answer clearly. */
export async function mt5SetupAnswers({ url = 'http://127.0.0.1:8766', token, account, mode = 'paper', fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('The MT5 bridge must run on this computer.');
  const res = await fetchImpl(new URL('/v1/setup', u), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ account, environment: mode, args: {} }), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  const data = res.status === 200 ? await res.json().catch(() => null) : null;
  if (!data?.ok || data.account !== account || data.environment !== mode) return { account: null, terminal: null };
  return { account: data.result?.account ?? null, terminal: data.result?.terminal ?? null };
}

/**
 * One bridge operation. Throws unless the bridge answers 200 for this exact account and mode, so a bridge signed in
 * to another account, or in the other mode, is never taken for this one.
 */
export function mt5Bridge({ url = 'http://127.0.0.1:8766', token, account, mode = 'paper', fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('The MT5 bridge must run on this computer.');
  return async (op, args = {}, signal) => {
    const res = await fetchImpl(new URL(`/v1/${op}`, u), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ account, environment: mode, args }), signal: withTimeout(timeoutMs, signal), redirect: 'error' });
    const data = res.status === 200 ? await res.json().catch(() => null) : null;
    if (!data?.ok || data.account !== account || data.environment !== mode) throw new Error(`The MT5 bridge didn't answer ${op} for ${account} (${res.status}). The terminal may be disconnected, trading may be off, or it may be another account.`);
    return data.result;
  };
}

/** This sample's magic number in the bridge (SAMPLE_MAGIC in mt5_bridge.py (in this folder)). */
export const SAMPLE_MAGIC = 71402027;
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const DECIMAL = /^\d+(\.\d+)?$/;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const COMMENT = /^g[0-9a-z]{25}$/;
const TIME_IN_FORCE = ['GTC', 'DAY'];
const OFFSET = /^-?\d{1,3}$/;
const NO_SELLS = 'This MT5 sample can\'t sell safely: a resting MT5 sell has no reduce-only flag, so on a netting account it can open a short if your position shrinks before it fills, and MT5\'s documents don\'t promise an immediate deal stays within a limit price. Close positions in the terminal. No order was sent.';
const PAYLOAD_KEYS = ['comment', 'price', 'side', 'symbol', 'timeInForce', 'volume'];
/** A tick older than this (by the server's clock, from the bridge's UTC clock and the operator's offset) means the market isn't trading now: Galore's rule, not MT5's. */
const QUOTE_FRESH_MS = 120_000;
/** Order sent and on the book or done (TRADE_RETCODE_PLACED, DONE, DONE_PARTIAL). */
const ACCEPTED = new Set([10008, 10009, 10010]);
/**
 * Documented refusals of the request itself, where no order exists: rejected, invalid request, volume, price, stops,
 * expiry or filling, trading or autotrading disabled, market closed, no money, live-only, order or volume or position
 * limits, invalid order type, long only, short only, close only, FIFO, hedging prohibited. Anything else (timeout,
 * no connection, error, too many requests, price off, locked, frozen ...) stays unknown and is looked up by id.
 */
const REFUSED = new Set([10006, 10013, 10014, 10015, 10016, 10017, 10018, 10019, 10022, 10026, 10027, 10030, 10032, 10033, 10034, 10035, 10040, 10042, 10043, 10044, 10045, 10046]);

/** Galore's 32 hex digits as the comment: `g` and 25 base-36 digits. One to one, so no two ids share a comment. */
export function mt5Comment(clientOrderId) {
  const hex = CLIENT_ID.exec(clientOrderId)?.[1];
  if (!hex) throw new Error('Unexpected client order id. No order was sent.');
  return `g${BigInt(`0x${hex}`).toString(36).padStart(25, '0')}`;
}
/** The comment back to Galore's id, or null if it isn't one this sample wrote. */
export function galoreIdOf(comment) {
  if (typeof comment !== 'string' || !COMMENT.test(comment)) return null;
  let n = 0n;
  for (const c of comment.slice(1)) n = n * 36n + BigInt(parseInt(c, 36));
  if (n >= 1n << 128n) return null;
  return `galore-${n.toString(16).padStart(32, '0')}`;
}

/** Decimal places of a step as written (0.01 has two, 0.25 has two, 5 has none). */
const placesOf = text => (String(text).split('.')[1] ?? '').length;
/** A number as an exact decimal on MT5's step string, from integers, never a float log. */
function onStep(value, step, what) {
  if (!DECIMAL.test(step) || !(Number(step) > 0)) throw new Error(`MT5 reported no usable ${what} step. No order was sent.`);
  const places = placesOf(step), scale = 10 ** places, units = Math.round(value * scale);
  const stepUnits = Math.round(Number(step) * scale);
  if (Math.abs(units / scale - value) > 1e-9 * Math.max(1, Math.abs(value)) || units % stepUnits !== 0) throw new Error(`The ${what} ${value} isn't on MT5's step of ${step} for this symbol. No order was sent.`);
  const text = String(units).padStart(places + 1, '0');
  return places ? `${text.slice(0, -places)}.${text.slice(-places)}` : text;
}

/** The trading half of the connection: the bridge's view of MT5, the exact order, order_check, one send and lookup. */
export function mt5Trading({ call, accountId, environment: mode, now = Date.now, commissionPerLot = () => process.env.GATE_MT5_COMMISSION_PER_LOT_USD, serverOffsetMinutes = () => process.env.GATE_MT5_SERVER_UTC_OFFSET_MINUTES }) {
  const symbols = new Map(); // symbol rules by name, read fresh by each snapshot

  async function symbolInfo(name) {
    if (typeof name !== 'string' || !SYMBOL.test(name)) throw new Error(`Use the symbol's MT5 name, such as AAPL. "${name}" isn't one. No order was sent.`);
    const d = obj(await call('sample_snapshot', { symbol: name })), s = obj(d.symbol), a = obj(d.account);
    if (s.name !== name) throw new Error(`MT5 has no symbol ${name}. No order was sent.`);
    if (a.currency !== 'USD') throw new Error('This MT5 account isn\'t in US dollars, and Galore checks every trade in dollars. No order was sent.');
    if (s.currencyProfit !== 'USD' || s.currencyMargin !== 'USD') throw new Error(`${name} is priced or margined in ${String(s.currencyProfit !== 'USD' ? s.currencyProfit : s.currencyMargin).slice(0, 10)}, not US dollars, so Galore's dollar limits can't measure it. No order was sent.`);
    for (const k of ['tickSize', 'volumeStep', 'volumeMin', 'volumeMax']) if (!DECIMAL.test(String(s[k])) || !(Number(s[k]) > 0)) throw new Error(`MT5's details for ${name} are incomplete. No order was sent.`);
    // MT5's own dollar value of a 1.0 price move on one lot. Galore counts quantity times price, so it must be exactly 1.
    const perPoint = [s.tickValue, s.tickValueProfit, s.tickValueLoss].map(v => num(v) / Number(s.tickSize));
    if (!perPoint.every(v => Number.isFinite(v) && Math.abs(v - 1) <= 1e-9)) throw new Error(`${name} isn't priced one lot to one US dollar per point (MT5 values a 1.0 move on one lot at $${perPoint[0]}), so Galore's dollar limits can't measure it. No order was sent.`);
    const info = { name, tickSize: String(s.tickSize), volumeStep: String(s.volumeStep), volumeMin: String(s.volumeMin), volumeMax: String(s.volumeMax), data: d };
    symbols.set(name, info);
    return info;
  }

  /** The bridge's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const ticket = String(o.ticket), volume = num(o.volume), average = num(o.average);
    let filled = num(o.filled);
    if (!/^[1-9]\d*$/.test(ticket)) throw new Error('MT5 sent an order without a ticket. Galore will read it again.');
    if (intent && (o.symbol !== intent.instrument || o.type !== `${intent.side}_limit` || Math.abs(volume - intent.quantity) > 1e-9 || Math.abs(num(o.price) - intent.limitPrice) > 1e-9)) throw new Error(`MT5's order ${ticket} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(volume) || !Number.isFinite(filled) || filled < 0 || filled > volume + 1e-9) throw new Error(`MT5's order ${ticket} is missing its size. Galore will read it again.`);
    // Deal volumes summed in floating point can land a hair off the order size; a full fill reports the exact size.
    const size = intent ? intent.quantity : volume;
    if (Math.abs(filled - size) <= 1e-9) filled = size;
    const base = { orderId: ticket, filledQuantity: filled, averageFillPrice: filled > 0 ? (average > 0 ? average : null) : null };
    if (filled > 0 && base.averageFillPrice === null) throw new Error(`MT5's order ${ticket} has fills without a price. Galore will read it again.`);
    if (o.open === true) {
      if (!['started', 'placed', 'partial', 'request_add', 'request_modify', 'request_cancel'].includes(o.state) || filled >= volume - 1e-9) throw new Error(`MT5 reported an unclear state for open order ${ticket}. Galore will read it again.`);
      return { ...base, state: filled > 0 ? 'partially_filled' : 'accepted', message: filled > 0 ? `MT5 filled ${filled} of ${volume} lots so far.` : 'MT5 has the order on the book.' };
    }
    switch (o.state) {
      case 'filled':
        if (filled !== size) throw new Error(`MT5 says order ${ticket} filled, but its deals don't add up yet. Galore will read it again.`);
        return { ...base, state: 'filled', message: `MT5 filled all ${volume} lots.` };
      case 'canceled': case 'expired':
        return { ...base, state: 'canceled', message: `MT5 ${o.state === 'expired' ? 'expired' : 'cancelled'} the order${filled > 0 ? ` after filling ${filled} of ${volume} lots` : ''}.` };
      case 'rejected':
        if (filled > 0) throw new Error(`MT5 says order ${ticket} was rejected but shows fills. Galore will read it again.`);
        return { ...base, state: 'rejected', message: 'MT5 rejected the order. Nothing filled.' };
      default: throw new Error(`MT5 reported an unknown order state for ${ticket}. Galore will read it again.`);
    }
  }

  /** Decodes the exact order the bridge will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected MT5 order fields.');
    if (!SYMBOL.test(o.symbol) || o.side !== 'buy' || !TIME_IN_FORCE.includes(o.timeInForce)) throw new Error('Unexpected MT5 order.');
    if (!DECIMAL.test(o.volume) || !DECIMAL.test(o.price) || !(Number(o.volume) > 0) || !(Number(o.price) > 0)) throw new Error('Unexpected MT5 order values.');
    const clientOrderId = galoreIdOf(o.comment);
    if (!clientOrderId) throw new Error('Unexpected MT5 order comment.');
    return { instrument: o.symbol, side: o.side, quantity: Number(o.volume), limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.timeInForce, clientOrderId };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      if (intent.side !== 'buy') throw new Error(NO_SELLS);
      const offset = String(serverOffsetMinutes() ?? '');
      if (!OFFSET.test(offset) || Math.abs(Number(offset)) > 14 * 60) throw new Error('MT5 stamps prices with its server\'s clock, which is often not UTC. Set GATE_MT5_SERVER_UTC_OFFSET_MINUTES to the server\'s offset from UTC in minutes (120 for UTC+2), as shown by the terminal\'s Market Watch clock. No order was sent.');
      const info = await symbolInfo(intent.instrument), d = info.data, s = obj(d.symbol), t = obj(d.tick);
      const fee = String(commissionPerLot() ?? '');
      if (!DECIMAL.test(fee)) throw new Error('MT5 doesn\'t report commissions before a trade. Set GATE_MT5_COMMISSION_PER_LOT_USD to the most your broker charges per lot for one order. No order was sent.');
      const bid = num(t.bid), ask = num(t.ask), at = num(d.at), tickAt = num(t.timeMsc);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`MT5 didn't send a bid and ask for ${info.name}. Add it to Market Watch in the terminal. No order was sent.`);
      const power = obj(d.account).buyingPower;
      if (typeof power !== 'string' || !DECIMAL.test(power)) throw new Error('The MT5 bridge couldn\'t value your positions and pending orders, so your buying power is unclear. No order was sent.');
      if (!Number.isFinite(at) || !Number.isFinite(tickAt)) throw new Error(`MT5 didn't say when ${info.name} last traded. No order was sent.`);
      const serverNow = at + Number(offset) * 60_000;
      if (tickAt - serverNow > 5000) throw new Error(`MT5's last price for ${info.name} is stamped ${Math.round((tickAt - serverNow) / 60_000)} minutes ahead of the server time Galore expects. Check GATE_MT5_SERVER_UTC_OFFSET_MINUTES against the terminal's Market Watch clock. No order was sent.`);
      const tradeMode = String(s.tradeMode);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        // MT5's symbol trade mode: buys need full or long-only.
        instrumentTradable: s.limitOrders === true && (tradeMode === 'full' || tradeMode === 'longonly'),
        sessionOpen: serverNow - tickAt <= QUOTE_FRESH_MS,
        currency: 'USD', buyingPowerUsd: Number(power),
        availableQuantity: 0, // this sample never sells
        tickSize: Number(info.tickSize), quantityStep: Number(info.volumeStep), minQuantity: Number(info.volumeMin), minPrice: Number(info.tickSize), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * Number(fee), supportedTimeInForce: TIME_IN_FORCE.filter(f => (f === 'GTC' ? s.gtc : s.day) === true), bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const comment = mt5Comment(clientOrderId);
      if (intent.side !== 'buy') throw new Error(NO_SELLS);
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`MT5 orders here are GTC or DAY, not ${intent.timeInForce}. No order was sent.`);
      const info = symbols.get(intent.instrument) ?? await symbolInfo(intent.instrument);
      return { symbol: info.name, side: intent.side, volume: onStep(intent.quantity, info.volumeStep, 'volume'), price: onStep(intent.limitPrice, info.tickSize, 'price'), timeInForce: intent.timeInForce, comment };
    },
    /** MT5's own order_check of this exact order, run by the terminal: checked, never sent. */
    async review(payload) {
      const order = inspect(payload), info = symbols.get(order.instrument) ?? await symbolInfo(order.instrument);
      if (order.quantity > Number(info.volumeMax)) return { ok: false, message: `MT5's largest order on ${info.name} is ${info.volumeMax} lots. Nothing was sent.` };
      const r = obj(await call('order_check', { request: payload }));
      if (typeof r.refused === 'string') return { ok: false, message: `The MT5 bridge refused this order: ${r.refused.slice(0, 300)}. Nothing was sent.` };
      if (r.retcode === 0) return { ok: true, message: 'MT5 checked this exact order with order_check, without sending it.' };
      return { ok: false, message: `MT5 would refuse this order: ${String(r.retcode).slice(0, 20)} ${String(r.comment ?? '').slice(0, 300)}.` };
    },
    /**
     * Sends the order once. A refusal before sending, or a documented MT5 refusal code, means nothing was placed; any
     * other answer is unknown, and Galore finds the order by its id instead of sending again.
     */
    async submit(payload, gate) {
      inspect(payload);
      if (gate?.signal?.aborted) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: 'The key was revoked before the order was sent. No order was sent.' };
      const r = obj(await call('order_send', { request: payload }, gate?.signal));
      if (r.sent === false) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `The MT5 bridge refused the order before sending it: ${String(r.reason).slice(0, 300)}. No order was sent.` };
      if (r.sent === true && ACCEPTED.has(r.retcode) && typeof r.order === 'string' && /^[1-9]\d*$/.test(r.order))
        return { state: 'accepted', orderId: r.order, filledQuantity: 0, averageFillPrice: null, message: 'MT5 accepted the order.' };
      if (r.sent === true && REFUSED.has(r.retcode) && !r.order) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `MT5 refused the order (${r.retcode} ${String(r.comment ?? '').slice(0, 300)}). Nothing was placed.` };
      throw new Error(`MT5's answer was unclear (${String(r.retcode ?? 'no code').slice(0, 20)}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's id: magic number and comment, or the journaled ticket. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const comment = mt5Comment(clientOrderId);
      const r = obj(await call('order_lookup', { clientId: comment }));
      if (!Array.isArray(r.orders)) throw new Error('The MT5 bridge sent an unclear lookup answer.');
      // Only an order carrying this exact id counts: if the bridge's filter were ever wrong, another order is never taken for this one.
      const found = r.orders.map(obj).filter(o => (o.magic === SAMPLE_MAGIC && o.comment === comment) || o.journalClient === comment);
      if (found.length > 1) throw new Error('MT5 returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      return previous.state === 'unknown'
        ? { ...previous, message: 'MT5 has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held in MT5 in dollars (by MT5's own tick value), for a limit across all brokers. Shorts count at full size. */
    async holdings() {
      const rows = await call('sample_positions');
      if (!Array.isArray(rows)) throw new Error('The MT5 bridge sent an unclear positions answer.');
      let investedUsd = 0;
      for (const p of rows.map(obj)) {
        const v = num(p.volume) * num(p.price) * num(p.tickValue) / num(p.tickSize);
        if (!Number.isFinite(v) || v < 0) throw new Error(`MT5 didn't give a dollar value for ${String(p.symbol).slice(0, 40)}.`);
        investedUsd += v;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), account = env('GATE_MT5_ACCOUNT');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const opts = { url: process.env.GATE_MT5_BRIDGE_URL || undefined, token: env('GATE_MT5_BRIDGE_TOKEN'), account, mode, ...(fetchImpl ? { fetchImpl } : {}) };
  return { id: 'mt5-bot', venue: 'MetaTrader 5', environment: mode, accountId: account, binding: `sample:mt5:${account}:orders-v1`, approvalOrigins: ['https://www.metatrader5.com'],
    capabilities: { assetClass: 'cfd', contractMultiplier: 1 /* only symbols MT5 values at $1 per lot per 1.0 of price */, orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...mt5Trading({ call: mt5Bridge(opts), accountId: account, environment: mode }),
    setupCheck: async () => probeBrokerSetup({ broker: 'mt5', ...(await mt5SetupAnswers(opts)) }) };
}

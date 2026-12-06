// Sample OKX (v5, spot) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Paper by default: every request carries OKX's demo-trading header (x-simulated-trading: 1) and needs a demo-trading
// key. GALORE_BOT_ENV=live drops the header and trades real money, and Galore then also needs live trading turned on
// (GALORE_EXISTING_LIVE_ENABLED=1).
//
// How an order goes out:
// - snapshot reads OKX's own state for the instrument: the account mode (only Spot and Futures modes, where spot orders
//   use cash with no borrowing), the instrument's state, tick and lot sizes, best bid and ask, available balances, and
//   the account's fee. Any unclear answer stops the trade.
// - compile writes the exact place-order fields (tdMode cash); inspect decodes them back independently, and Galore
//   compares the two.
// - review: OKX's order-precheck endpoint covers only Multi-currency and Portfolio margin accounts, not cash spot
//   orders, so review applies OKX's published largest limit size and says it had no check-only endpoint.
// - submit places it once, tagged with Galore's client id (clOrdId). If the answer is lost or unclear, lookup finds the
//   same order by that id. Nothing here ever sends an order twice or cancels one.
//
// Dollars: Galore checks every trade in US dollars. Pairs quoted in USD (for example BTC-USD for accounts at
// us.okx.com) work as they are. To also count USDT or USDC as dollars, set OKX_DOLLAR_STABLECOINS=USDT (or USDC, or
// USDT,USDC). Then each trade (and each holdings read) first checks that coin's dollar index on OKX (USDT-USD,
// USDC-USD) and stops if it is more than 0.5% from one dollar.
//
// Environment: OKX_API_KEY, OKX_API_SECRET, OKX_PASSPHRASE, GALORE_BOT_ENV=live for live (demo trading otherwise),
// optionally OKX_BASE (US accounts use https://us.okx.com, EEA accounts https://eea.okx.com) and
// OKX_DOLLAR_STABLECOINS. The key needs the "Trade" permission.
//
// Galore's client id is "galore-" plus 32 hex characters. OKX takes at most 32 letters and digits, so the order
// carries the 32 hex characters alone.
//
// Official docs used (read 2026-12-05, https://www.okx.com/docs-v5/en/):
// - POST /api/v5/trade/order (clOrdId rules, tdMode cash, ordType limit or ioc, sCode per order),
//   POST /api/v5/trade/order-precheck (Multi-currency and Portfolio margin only), GET /api/v5/trade/order (by clOrdId,
//   latest match; states live, partially_filled, filled, canceled, mmp_canceled), GET /api/v5/account/config (acctLv),
//   GET /api/v5/public/instruments (state, tickSz, lotSz, minSz, maxLmtSz), GET /api/v5/market/ticker (bidPx, askPx),
//   GET /api/v5/market/index-tickers (idxPx; indexes quoted in USD),
//   GET /api/v5/account/balance (availBal, liab, eqUsd), GET /api/v5/account/trade-fee (taker, maker; negative is a
//   charge, so the size of the rate is used), demo trading header, error codes (50000 to 51999).
import { createHmac } from 'node:crypto';
import { makeRequest, env, requireToolkit, environment, knownHost } from './_shared.mjs';

/** Base64 HMAC-SHA256 of timestamp + METHOD + path (with ?query) + body. */
export const okxSignature = (secret, timestamp, method, pathWithQuery, body = '') => createHmac('sha256', secret).update(`${timestamp}${method}${pathWithQuery}${body}`).digest('base64');

export function okxRequest({ apiKey, secret, passphrase, mode = 'paper', base = 'https://www.okx.com', fetchImpl, now = Date.now }) {
  return makeRequest({ base, fetchImpl, sign: ({ method, path, query, body }) => {
    const ts = new Date(now()).toISOString(), text = body === undefined ? undefined : JSON.stringify(body);
    return { body: text, headers: { 'OK-ACCESS-KEY': apiKey, 'OK-ACCESS-PASSPHRASE': passphrase, 'OK-ACCESS-TIMESTAMP': ts,
      'OK-ACCESS-SIGN': okxSignature(secret, ts, method, path + (query ? `?${query}` : ''), text ?? ''),
      ...(mode === 'paper' ? { 'x-simulated-trading': '1' } : {}), ...(text !== undefined ? { 'Content-Type': 'application/json' } : {}) } };
  } });
}

/** Public market data from the same host: no key; demo trading's header in paper mode. */
export function okxPublic({ mode = 'paper', base = 'https://www.okx.com', fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return async (path, query = {}) => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${base}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', headers: mode === 'paper' ? { 'x-simulated-trading': '1' } : {}, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body };
  };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const INST = /^[A-Z0-9]{1,20}-[A-Z0-9]{1,20}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const OKX_ID = /^[0-9a-f]{32}$/;
/** Galore's time in force as OKX's order type: a plain limit rests until cancelled; ioc cancels what doesn't fill at once. */
const ORD_TYPE = { GTC: 'limit', IOC: 'ioc' };
const TIME_IN_FORCE = Object.keys(ORD_TYPE);
const PAYLOAD_KEYS = ['clOrdId', 'instId', 'ordType', 'px', 'side', 'sz', 'tdMode'];
export const STABLECOINS = ['USDT', 'USDC'];
const PEG_BAND = 0.005;
/** Account modes where spot orders trade cash with tdMode "cash": 1 Spot mode, 2 Futures mode. */
const CASH_MODES = ['1', '2'];
/** Whole-request refusals OKX documents before any order: keys, signature, timestamp, permissions. */
const SURE_TOP = new Set(['50100', '50101', '50102', '50103', '50104', '50105', '50106', '50107', '50110', '50111', '50112', '50113', '50114', '50119', '50120', '50123']);
/**
 * Per-order refusals OKX documents that mean the order was not placed. 50122 ("Order amount must exceed minimum
 * amount") and 50123 ("This API Key does not have trading permission for the Crypto") are listed with HTTP 200 on
 * OKX's official error-code table, https://www.okx.com/docs-v5/en/#error-code-rest-api-public (read 2026-12-05).
 */
const SURE_ORDER = new Set(['51000', '51001', '51005', '51006', '51008', '51009', '51010', '51020', '51021', '51022', '51024', '51121', '51131', '51137', '51138', '50122', '50123']);

const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as the exact decimal string OKX takes, only if it is a whole number of steps. */
export function onStep(value, step, what) {
  const places = placesOf(step);
  if (!Number.isFinite(places) || !(Number(step) > 0)) throw new Error(`OKX didn't give a usable step for the ${what}. No order was sent.`);
  const text = value.toFixed(places);
  const scaled = t => { const [w, f = ''] = String(t).split('.'); return BigInt(w + f.padEnd(places, '0').slice(0, places)); };
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value)) || scaled(text) % scaled(step) !== 0n) throw new Error(`The ${what} ${value} isn't on OKX's step of ${step} for this pair. No order was sent.`);
  return text;
}
/** OKX's data array, or a thrown error naming what was refused. OKX reports errors in `code`. */
function result(r, what) {
  const b = obj(r.body);
  if (r.status !== 200 || b.code !== '0' || !Array.isArray(b.data)) throw new Error(`OKX didn't answer ${what} (${b.code ?? r.status}${b.msg ? `: ${String(b.msg).slice(0, 200)}` : ''}). No order was sent.`);
  return b.data;
}
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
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
 * The trading half of the connection: OKX's state, the exact order, Galore's own pre-send checks, one send and lookup.
 * `dollarQuotes` are the quote currencies counted as US dollars: USD, plus any stablecoin the member chose.
 */
export function okxTrading({ request, pub, accountId, environment: mode = 'paper', dollarQuotes = ['USD'], now = Date.now }) {
  const dollars = new Set(dollarQuotes);
  const instruments = new Map();
  async function instrumentInfo(instrument) {
    if (!INST.test(instrument)) throw new Error(`Use OKX's instrument id, such as BTC-USD. "${instrument}" isn't one. No order was sent.`);
    const data = result(await pub('/api/v5/public/instruments', { instType: 'SPOT', instId: instrument }), 'the instrument details');
    const s = obj(data[0]);
    if (data.length !== 1 || s.instId !== instrument || s.instType !== 'SPOT') throw new Error(`OKX has no spot instrument ${instrument}. No order was sent.`);
    if (!dollars.has(s.quoteCcy)) throw new Error(`${instrument} is priced in ${s.quoteCcy}, not US dollars, and Galore checks every trade in dollars. ${STABLECOINS.includes(s.quoteCcy) ? `To count ${s.quoteCcy} as dollars, set OKX_DOLLAR_STABLECOINS=${s.quoteCcy} in your bot.` : 'Use a pair priced in dollars.'} No order was sent.`);
    const info = { instId: s.instId, base: String(s.baseCcy), quote: String(s.quoteCcy), state: String(s.state), tick: String(s.tickSz), step: String(s.lotSz), minSz: num(s.minSz), maxLmtSz: num(s.maxLmtSz) };
    if (!(num(info.tick) > 0) || !(num(info.step) > 0) || !Number.isFinite(placesOf(info.tick)) || !Number.isFinite(placesOf(info.step)) || !Number.isFinite(info.minSz)) throw new Error(`OKX's rules for ${instrument} are incomplete. No order was sent.`);
    instruments.set(instrument, info);
    return info;
  }
  /**
   * Each stablecoin counted as dollars must sit within 0.5% of one dollar on OKX's own index (USDT-USD, USDC-USD).
   * A missing index stops the trade (that OKX publishes these two indexes is unconfirmed beyond its docs saying
   * indexes quoted in USD exist).
   */
  async function checkPeg(coins) {
    for (const coin of coins) {
      const data = result(await pub('/api/v5/market/index-tickers', { instId: `${coin}-USD` }), `the ${coin} dollar index`);
      const t = obj(data[0]), px = num(t.idxPx);
      if (t.instId !== `${coin}-USD` || !(Math.abs(px - 1) <= PEG_BAND)) throw new Error(`${coin} is more than ${PEG_BAND * 100}% away from one dollar on OKX's index right now, or OKX didn't send its index, so Galore can't count it as dollars. No order was sent.`);
    }
  }
  /** What the account can use of a currency: its available balance, less anything borrowed. */
  const usable = (details, ccy) => {
    const d = obj(details.find(x => obj(x).ccy === ccy));
    if (d.ccy === undefined) return 0; // OKX lists only currencies the account holds
    return num(d.availBal) - (num(d.liab) || 0);
  };

  /** OKX's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    if (o.instId !== intent.instrument || o.side !== intent.side || o.ordType !== ORD_TYPE[intent.timeInForce] || !close(num(o.sz), intent.quantity) || !close(num(o.px), intent.limitPrice)) throw new Error(`OKX's order ${o.ordId} doesn't match this trade. Galore left it alone.`);
    const qty = num(o.sz), done = num(o.accFillSz), avg = num(o.avgPx);
    if (!Number.isFinite(qty) || !Number.isFinite(done)) throw new Error(`OKX's order ${o.ordId} is missing its size. Galore will read it again.`);
    const base = { orderId: String(o.ordId), ...settleFill(intent, done, done > 0 && avg > 0 ? avg : null) };
    switch (o.state) {
      case 'live': case 'partially_filled': return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `OKX filled ${done} of ${qty} so far.` : 'OKX has the order on the book.' };
      case 'filled': return { ...base, state: 'filled', message: `OKX filled all ${qty}.` };
      case 'canceled': case 'mmp_canceled': return { ...base, state: 'canceled', message: `OKX cancelled the order${done > 0 ? ` after filling ${done} of ${qty}` : ''}.` };
      default: throw new Error(`OKX reported an unknown order state for ${o.ordId}. Galore will read it again.`);
    }
  }

  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected OKX order fields.');
    const tif = TIME_IN_FORCE.find(k => ORD_TYPE[k] === o.ordType);
    if (!INST.test(o.instId) || o.tdMode !== 'cash' || !['buy', 'sell'].includes(o.side) || !tif) throw new Error('Unexpected OKX order.');
    if (!DECIMAL.test(o.px) || !DECIMAL.test(o.sz) || !(Number(o.px) > 0) || !(Number(o.sz) > 0) || !OKX_ID.test(o.clOrdId)) throw new Error('Unexpected OKX order values.');
    return { instrument: o.instId, side: o.side, quantity: Number(o.sz), limitPrice: Number(o.px), orderType: 'limit', timeInForce: tif, clientOrderId: `galore-${o.clOrdId}` };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const p = await instrumentInfo(intent.instrument);
      const [config, ticker, balance, fee] = await Promise.all([
        request('GET', '/api/v5/account/config'), pub('/api/v5/market/ticker', { instId: p.instId }),
        request('GET', '/api/v5/account/balance', { query: { ccy: `${p.base},${p.quote}` } }),
        request('GET', '/api/v5/account/trade-fee', { query: { instType: 'SPOT', instId: p.instId } }),
        p.quote === 'USD' ? undefined : checkPeg([p.quote]),
      ]);
      const mode_ = obj(result(config, 'your account mode')[0]).acctLv;
      if (typeof mode_ !== 'string') throw new Error("OKX's account mode was unclear. No order was sent.");
      const t = obj(result(ticker, 'the price')[0]), bid = num(t.bidPx), ask = num(t.askPx);
      if (t.instId !== p.instId || !(bid > 0) || !(ask > 0)) throw new Error(`OKX didn't send a bid and ask for ${p.instId}. No order was sent.`);
      const details = obj(result(balance, 'your balances')[0]).details;
      if (!Array.isArray(details)) throw new Error("OKX's balance answer was unclear. No order was sent.");
      const cash = usable(details, p.quote), held = usable(details, p.base);
      if (!Number.isFinite(cash) || !Number.isFinite(held)) throw new Error("OKX's balances were unclear. No order was sent.");
      // The most this account could pay: the largest fee rate OKX reports for this instrument, by size (negative is a charge).
      const f = obj(result(fee, 'your fee')[0]);
      const rates = [...(Array.isArray(f.feeGroup) ? f.feeGroup.map(obj).flatMap(g => [g.taker, g.maker]) : []), f.taker, f.maker, f.takerUSDC, f.makerUSDC].map(num).filter(Number.isFinite).map(Math.abs);
      if (f.instType !== 'SPOT' || !rates.length) throw new Error(`OKX didn't report your fee for ${p.instId}. No order was sent.`);
      const rate = Math.max(...rates);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: CASH_MODES.includes(mode_), jurisdictionAllowed: true,
        // post_only, suspend, rebase, preopen and test all refuse a plain limit order.
        sessionOpen: p.state === 'live', instrumentTradable: p.state === 'live',
        currency: 'USD', buyingPowerUsd: Math.max(0, cash), availableQuantity: Math.max(0, held),
        tickSize: num(p.tick), quantityStep: num(p.step), minQuantity: p.minSz, minPrice: num(p.tick), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * rate, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`OKX orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const p = instruments.get(intent.instrument) ?? await instrumentInfo(intent.instrument);
      return { instId: p.instId, tdMode: 'cash', side: intent.side, ordType: ORD_TYPE[intent.timeInForce], sz: onStep(intent.quantity, p.step, 'quantity'), px: onStep(intent.limitPrice, p.tick, 'price'), clOrdId: id };
    },
    /** OKX has no check-only endpoint for cash spot orders, so Galore applies OKX's published size rules itself. */
    async review(payload) {
      const order = inspect(payload), p = instruments.get(order.instrument) ?? await instrumentInfo(order.instrument);
      if (Number.isFinite(p.maxLmtSz) && p.maxLmtSz > 0 && order.quantity > p.maxLmtSz) return { ok: false, message: `OKX's largest limit order on ${p.instId} is ${p.maxLmtSz}. Nothing was sent.` };
      return { ok: true, message: "OKX has no check-only endpoint for cash spot orders, so Galore's own checks applied: OKX's tick, lot size, smallest size and largest limit size." };
    },
    /**
     * Places the order once. A refusal OKX documents as nothing placed is final; any other answer is unknown, and
     * Galore finds the order by its client id instead of sending again.
     */
    async submit(payload) {
      inspect(payload);
      const r = await request('POST', '/api/v5/trade/order', { body: payload }), b = obj(r.body);
      const d = Array.isArray(b.data) && b.data.length === 1 ? obj(b.data[0]) : null;
      if (r.status === 200 && b.code === '0' && d && d.sCode === '0' && typeof d.ordId === 'string' && d.ordId !== '' && d.clOrdId === payload.clOrdId)
        return { state: 'accepted', orderId: d.ordId, filledQuantity: 0, averageFillPrice: null, message: 'OKX accepted the order.' };
      const refused = (r.status === 200 && b.code === '1' && d && d.clOrdId === payload.clOrdId && SURE_ORDER.has(d.sCode))
        || ((r.status === 200 || r.status === 401) && SURE_TOP.has(b.code) && !(Array.isArray(b.data) && b.data.length));
      if (refused) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `OKX refused the order: ${d?.sCode ?? b.code} ${String(d?.sMsg ?? b.msg ?? '').slice(0, 300)}.` };
      throw new Error(`OKX's answer was unclear (${d?.sCode ?? b.code ?? r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      if (!intent) throw new Error('OKX looks orders up by instrument, and this lookup had none. Galore will read it again.');
      const r = await request('GET', '/api/v5/trade/order', { query: { instId: intent.instrument, clOrdId: id } }), b = obj(r.body);
      if (r.status === 200 && b.code === '51603')
        return previous.state === 'unknown' ? { ...previous, message: 'OKX has no order with this id yet. Galore keeps checking and never sends it again.' } : previous;
      // Only an order carrying this exact id counts: if the filter were ever ignored, another order is never taken for this one.
      const found = result(r, 'the order lookup').map(obj).filter(o => o.clOrdId === id);
      if (found.length > 1) throw new Error('OKX returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      return previous.state === 'unknown' ? { ...previous, message: 'OKX has no order with this id yet. Galore keeps checking and never sends it again.' } : previous;
    },
    /** What is held on OKX in dollars, by OKX's own dollar value of each currency, for a limit across all brokers. */
    async holdings() {
      await checkPeg([...dollars].filter(q => q !== 'USD')); // stablecoins count as dollars only while they hold their dollar value
      const details = obj(result(await request('GET', '/api/v5/account/balance'), 'your balances')[0]).details;
      if (!Array.isArray(details)) throw new Error("OKX's balance answer was unclear.");
      let investedUsd = 0;
      for (const d of details.map(obj)) {
        if (dollars.has(d.ccy) || !(num(d.eq) > 0)) continue;
        const usd = num(d.eqUsd);
        if (!Number.isFinite(usd)) throw new Error(`OKX has no dollar value for ${d.ccy}, so what you hold can't be counted in dollars.`);
        investedUsd += Math.max(0, usd);
      }
      return { investedUsd };
    },
  };
}

/** The stablecoins the member chose to count as dollars. */
export function dollarQuotesFrom(value, name) {
  const list = (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const coin of list) if (!STABLECOINS.includes(coin)) throw new Error(`${name} takes ${STABLECOINS.join(' or ')}, not ${coin}.`);
  return ['USD', ...new Set(list)];
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), apiKey = env('OKX_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const base = process.env.OKX_BASE ? knownHost(process.env.OKX_BASE, ['www.okx.com', 'openapi.okx.com', 'my.okx.com', 'us.okx.com', 'eea.okx.com', 'app.okx.com'], 'OKX_BASE') : 'https://www.okx.com';
  const request = okxRequest({ apiKey, secret: env('OKX_API_SECRET'), passphrase: env('OKX_PASSPHRASE'), mode, base, ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(0, 8)}`;
  const dollarQuotes = dollarQuotesFrom(process.env.OKX_DOLLAR_STABLECOINS, 'OKX_DOLLAR_STABLECOINS');
  return { id: 'okx-bot', venue: 'OKX', environment: mode, accountId, binding: `sample:okx:${apiKey.slice(0, 8)}:orders-v1:${new URL(base).hostname}:${dollarQuotes.join('+')}`, approvalOrigins: ['https://www.okx.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...okxTrading({ request, pub: okxPublic({ mode, base, ...(fetchImpl ? { fetchImpl } : {}) }), accountId, environment: mode, dollarQuotes }),
    setupCheck: () => probeBrokerSetup({ broker: 'okx', request }) };
}

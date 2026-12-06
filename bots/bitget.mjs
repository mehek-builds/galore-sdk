// Sample Bitget (v2 spot) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
// The setup check cancels a random client order id that can't belong to a real order.
//
// Demo by default: with a Bitget demo API key every request carries the "paptrading: 1" header and trades demo funds.
// GALORE_BOT_ENV=live uses a live key and real money; Galore then sends nothing unless the operator turned live trading
// on (GALORE_EXISTING_LIVE_ENABLED=1), and every order still has to pass the member's signed limits first.
//
// Dollars: Galore checks every trade in US dollars. Bitget prices spot pairs in coins such as USDT and USDC, not dollars,
// so by default this sample refuses every pair. To count USDT or USDC as dollars, set BITGET_DOLLAR_STABLECOINS=USDT (or
// USDC, or USDT,USDC). Then each trade first checks that USDC and USDT still trade within 0.5% of each other on Bitget
// (its USDCUSDT market), and stops if they don't. That check catches one coin losing its peg, not both at once. The
// setting is part of the connection's binding, so changing it means the member signs limits again.
//
// How an order goes out:
// - snapshot reads Bitget's own state for that symbol: its status and precision, the best bid and ask, available
//   balances (Bitget reports frozen amounts separately) and the symbol's fee rates. Any unclear answer stops the trade.
// - compile writes the exact place-order body; inspect decodes it back independently, and Galore compares the two.
// - review: Bitget has no check-only order endpoint, so Galore's own checks apply (steps, minimum value, the exact body).
// - submit places it once, tagged with Galore's client id (clientOid). If the answer is lost, lookup finds the same
//   order by that id. Nothing here ever sends an order twice or cancels one.
//
// Client id mapping: Bitget takes up to 50 characters, so Galore's id ("galore-" plus 32 hex characters, 39 in all) is
// sent unchanged as clientOid.
//
// Environment: BITGET_API_KEY, BITGET_API_SECRET, BITGET_PASSPHRASE, BITGET_SYMBOL (a spot symbol your bot trades, for
// example BTCUSDT, used by the setup check), optionally BITGET_DOLLAR_STABLECOINS, GALORE_BOT_ENV=live for live.
// Give the key spot trading and read rights only, never withdrawals.
//
// Sources (Bitget API docs, v2 spot; bitget.com docs were unreachable from here on 2026-12-05, so pages were read from
// the Internet Archive's copies of the same URLs, and endpoint paths from Bitget's own SDK, github.com/BitgetLimited/v3-bitget-api-sdk):
// - Place Order: https://www.bitget.com/api-doc/spot/trade/Place-Order (force gtc/post_only/fok/ioc; clientOid; data.orderId)
// - Get Symbol Info: https://www.bitget.com/api-doc/spot/market/Get-Symbols (status online/gray/offline/halt; precisions;
//   minTradeUSDT; takerFeeRate/makerFeeRate as decimals, "can be overridden by individual transaction fee")
// - Get Account Assets: https://www.bitget.com/api-doc/spot/account/Get-Account-Assets (available, frozen, locked)
// - Demo trading: https://www.bitget.com/api-doc/common/demotrading/restapi (demo key plus header paptrading: 1)
// - Error codes: https://www.bitget.com/api-doc/spot/error-code/restapi (43001 order does not exist; 40304 clientOid up to 50)
// - Get Trade Rate: https://www.bitget.com/api-doc/classic/common/public/Get-Trade-Rate (GET /api/v2/common/trade-rate with
//   symbol and businessType; makerFeeRate and takerFeeRate as decimals, 0.0002 = 0.02%; the account's own rates).
// - Get Order Info: https://www.bitget.com/api-doc/spot/trade/Get-Order-Info (GET /api/v2/spot/trade/orderInfo by orderId or
//   clientOid; status live, partially_filled, filled, cancelled; priceAvg average fill price; baseVolume filled quantity).
// Unconfirmed (the pages could not be read in full): the ticker's best bid and ask field names (bidPr, askPr), that
// Bitget lists a USDCUSDT spot market for the peg check (if it doesn't, every trade stops), the order
// record's other field names (symbol, side, orderType, price, size, clientOid), and that the trade-rate endpoint takes
// businessType=spot (its example shows mix). Each one fails safe: a missing field stops the trade or keeps the order
// unknown. The fee used is the highest of the account's own taker and maker rates and the symbol's listed ones.
import { createHmac } from 'node:crypto';
import { makeRequest, env, requireToolkit, environment } from './_shared.mjs';

/** Base64 HMAC-SHA256 of timestamp + METHOD + path (+ ?query) + body. */
export const bitgetSignature = (secret, timestamp, method, path, query, body = '') => createHmac('sha256', secret).update(`${timestamp}${method}${path}${query ? `?${query}` : ''}${body}`).digest('base64');

export function bitgetRequest({ apiKey, secret, passphrase, mode = 'paper', fetchImpl, now = Date.now }) {
  return makeRequest({ base: 'https://api.bitget.com', fetchImpl, sign: ({ method, path, query, body }) => {
    const ts = String(now()), text = body === undefined ? undefined : JSON.stringify(body);
    return { body: text, headers: { 'ACCESS-KEY': apiKey, 'ACCESS-PASSPHRASE': passphrase, 'ACCESS-TIMESTAMP': ts, locale: 'en-US',
      'ACCESS-SIGN': bitgetSignature(secret, ts, method, path, query, text ?? ''), 'Content-Type': 'application/json', ...(mode === 'paper' ? { paptrading: '1' } : {}) } };
  } });
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const SYMBOL = /^[A-Z0-9]{2,30}$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const CLIENT_ID = /^galore-[0-9a-f]{32}$/;
/** Stablecoins a member may choose to count as dollars. */
export const STABLECOINS = ['USDT', 'USDC'];
/** USDC and USDT must trade within this share of one to one before either counts as a dollar. */
const PEG_BAND = 0.005;
const FORCE = { GTC: 'gtc', IOC: 'ioc' };
const TIME_IN_FORCE = Object.keys(FORCE);
const PAYLOAD_KEYS = ['clientOid', 'force', 'orderType', 'price', 'side', 'size', 'symbol'];
/**
 * Codes that mean Bitget refused the order before placing anything: balance, size and price rules, sign-in and
 * permission, symbol not open. Duplicate-id codes are not here: they mean an order with this id exists, so it is looked
 * up instead. Generic parameter codes (40017 parameter verification failed, 40019 parameter empty, and the like) are
 * not here either: they don't say which parameter, so the answer is unclear and the order is looked up.
 */
const REFUSALS = new Set(['43012', '43006', '43007', '43008', '43009', '43010', '45110', '45111', '45112', '45115', '40014', '40006', '40009', '40012', '40037', '43119', '43120']);
/** Bitget gives precision as a count of decimals; the step is one unit in the last of them. */
const stepOf = precision => (Number.isSafeInteger(precision) && precision >= 0 && precision <= 18 ? (precision === 0 ? '1' : `0.${'0'.repeat(precision - 1)}1`) : null);
const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);
/** A number as an exact decimal string on the step, or a refusal naming the step. */
function onStep(value, stepText, what) {
  const places = placesOf(stepText), step = Number(stepText);
  if (!Number.isFinite(places) || !(step > 0)) throw new Error(`Bitget didn't give a usable step for the ${what}. No order was sent.`);
  const units = Math.round(value / step);
  if (!Number.isSafeInteger(units) || units <= 0 || Math.abs(value / step - units) > 1e-7) throw new Error(`The ${what} ${value} isn't in Bitget's steps of ${stepText}. No order was sent.`);
  const digits = (BigInt(units) * BigInt(Math.round(step * 10 ** places))).toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
}
/** Bitget's data, or a thrown error. Bitget answers "00000" for success. */
function data(r, what) {
  if (r.status !== 200 || obj(r.body).code !== '00000') throw new Error(`Bitget didn't answer ${what} (${obj(r.body).code ?? r.status}). No order was sent.`);
  return obj(r.body).data;
}
const list = v => (Array.isArray(v) ? v.map(obj) : v && typeof v === 'object' ? [obj(v)] : []);

/** The trading half of the connection: Bitget's state, the exact order, one send and lookup. */
/**
 * `dollarQuotes` are the quote coins counted as US dollars: USD, plus any stablecoin the member chose.
 */
export function bitgetTrading({ request, accountId, environment: mode, dollarQuotes = ['USD'], now = Date.now }) {
  const dollars = new Set(dollarQuotes);
  const symbols = new Map();
  /** Bitget's best bid and ask for USDC in USDT. */
  async function usdcBook() {
    const t = list(data(await request('GET', '/api/v2/spot/market/tickers', { query: { symbol: 'USDCUSDT' } }), 'the USDC price')).find(x => x.symbol === 'USDCUSDT') ?? {};
    return { bid: num(t.bidPr), ask: num(t.askPr) };
  }
  /** USDC and USDT must still trade near one to one before a stablecoin counts as a dollar. */
  async function checkPeg() {
    const { bid, ask } = await usdcBook(), mid = (bid + ask) / 2;
    if (!(bid > 0) || !(ask > 0) || !(Math.abs(mid - 1) <= PEG_BAND)) throw new Error(`USDC and USDT are more than ${PEG_BAND * 100}% apart on Bitget right now, so Galore can't count them as dollars. No order was sent.`);
  }
  /** The account's own fee rates on this symbol: the larger of taker and maker. A missing rate stops the trade. */
  async function accountFee(symbol) {
    const d = obj(data(await request('GET', '/api/v2/common/trade-rate', { query: { symbol, businessType: 'spot' } }), 'your fee rate'));
    const taker = num(d.takerFeeRate), maker = num(d.makerFeeRate);
    if (![taker, maker].every(r => Number.isFinite(r) && r >= 0)) throw new Error(`Bitget didn't report your fee on ${symbol}. No order was sent.`);
    return Math.max(taker, maker);
  }
  async function symbolInfo(instrument) {
    if (!SYMBOL.test(instrument)) throw new Error(`Use Bitget's symbol, such as BTCUSDT. "${instrument}" isn't one. No order was sent.`);
    const s = list(data(await request('GET', '/api/v2/spot/public/symbols', { query: { symbol: instrument } }), 'the symbol details')).find(x => x.symbol === instrument);
    if (!s) throw new Error(`Bitget has no spot symbol ${instrument}. No order was sent.`);
    if (!dollars.has(s.quoteCoin)) throw new Error(`${instrument} is priced in ${String(s.quoteCoin)}, not US dollars, and Galore checks every trade in dollars. ${STABLECOINS.includes(s.quoteCoin) ? `To count ${s.quoteCoin} as dollars, set BITGET_DOLLAR_STABLECOINS=${s.quoteCoin} in your bot.` : 'Use a pair priced in dollars.'} No order was sent.`);
    const priceStep = stepOf(num(s.pricePrecision)), sizeStep = stepOf(num(s.quantityPrecision));
    if (!priceStep || !sizeStep || typeof s.baseCoin !== 'string' || !s.baseCoin) throw new Error(`Bitget's details for ${instrument} are incomplete. No order was sent.`);
    // minTradeAmount is the smallest quantity in the base coin; where Bitget gives one above the step, it is the minimum.
    const minAmount = s.minTradeAmount === undefined || s.minTradeAmount === '' ? 0 : num(s.minTradeAmount);
    if (!(minAmount >= 0)) throw new Error(`Bitget's smallest quantity for ${instrument} is unclear. No order was sent.`);
    const info = { symbol: s.symbol, base: s.baseCoin.toUpperCase(), quote: s.quoteCoin, status: s.status, priceStep, sizeStep, minQuantity: Math.max(Number(sizeStep), minAmount), minValue: num(s.minTradeUSDT), taker: num(s.takerFeeRate), maker: num(s.makerFeeRate) };
    symbols.set(instrument, info);
    return info;
  }
  async function available(coin) {
    const rows = list(data(await request('GET', '/api/v2/spot/account/assets', { query: { coin } }), 'your balances')).filter(a => String(a.coin ?? '').toUpperCase() === coin);
    if (rows.length > 1) throw new Error(`Bitget returned more than one ${coin} balance. No order was sent.`);
    if (!rows.length) return 0; // Bitget lists only coins the account holds
    const v = num(rows[0].available); // frozen and locked amounts are reported apart from available
    if (!Number.isFinite(v)) throw new Error(`Bitget's ${coin} balance is unclear. No order was sent.`);
    return Math.max(0, v);
  }

  /** Bitget's order record as Galore's progress. Refuses a record that isn't this exact order. */
  function progressOf(o, intent) {
    const id = String(o.orderId ?? ''), size = num(o.size), done = num(o.baseVolume), avg = num(o.priceAvg);
    if (!id) throw new Error("Bitget's order has no id. Galore will read it again.");
    if (intent && (o.symbol !== intent.instrument || o.side !== intent.side || o.orderType !== 'limit' || Math.abs(size - intent.quantity) > 1e-12 || Math.abs(num(o.price) - intent.limitPrice) > 1e-12)) throw new Error(`Bitget's order ${id} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(size) || !Number.isFinite(done)) throw new Error(`Bitget's order ${id} is missing its size. Galore will read it again.`);
    const base = { orderId: id, filledQuantity: done, averageFillPrice: done > 0 && avg > 0 ? avg : null };
    if (done > 0 && base.averageFillPrice === null) throw new Error(`Bitget's order ${id} filled without a price. Galore will read it again.`);
    switch (o.status) {
      case 'live': case 'partially_filled':
        return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Bitget filled ${done} of ${size} so far.` : 'Bitget has the order on the book.' };
      case 'filled':
        if (Math.abs(done - size) > 1e-12) throw new Error(`Bitget says order ${id} filled but reports ${done} of ${size}. Galore will read it again.`);
        return { ...base, state: 'filled', message: `Bitget filled all ${size}.` };
      case 'cancelled':
        return { ...base, state: 'canceled', message: `Bitget cancelled the order${done > 0 ? ` after filling ${done} of ${size}` : ''}.` };
      default: throw new Error(`Bitget reported an unknown order status for ${id}. Galore will read it again.`);
    }
  }

  /** Decodes the exact body Bitget will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const o = obj(payload);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(PAYLOAD_KEYS)) throw new Error('Unexpected Bitget order fields.');
    if (!SYMBOL.test(o.symbol) || !['buy', 'sell'].includes(o.side) || o.orderType !== 'limit' || !TIME_IN_FORCE.some(t => FORCE[t] === o.force)) throw new Error('Unexpected Bitget order.');
    if (typeof o.price !== 'string' || typeof o.size !== 'string' || !DECIMAL.test(o.price) || !DECIMAL.test(o.size) || !(Number(o.price) > 0) || !(Number(o.size) > 0) || !CLIENT_ID.test(o.clientOid)) throw new Error('Unexpected Bitget order values.');
    return { instrument: o.symbol, side: o.side, quantity: Number(o.size), limitPrice: Number(o.price), orderType: 'limit', timeInForce: TIME_IN_FORCE.find(t => FORCE[t] === o.force), clientOrderId: o.clientOid };
  }

  /** Bitget's records for one order id or client id; [] when Bitget says the order does not exist (43001). */
  async function orderInfo(query) {
    const r = await request('GET', '/api/v2/spot/trade/orderInfo', { query });
    if (obj(r.body).code === '43001') return [];
    return list(data(r, 'the order lookup'));
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      const s = await symbolInfo(intent.instrument);
      const [ticker, quoteFree, baseFree, ownFee] = await Promise.all([
        request('GET', '/api/v2/spot/market/tickers', { query: { symbol: s.symbol } }), available(s.quote), available(s.base), accountFee(s.symbol),
        s.quote === 'USD' ? undefined : checkPeg(),
      ]);
      const t = list(data(ticker, 'the price')).find(x => x.symbol === s.symbol) ?? {};
      const bid = num(t.bidPr), ask = num(t.askPr);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Bitget didn't send a bid and ask for ${s.symbol}. No order was sent.`);
      // The highest fee this account could pay on the symbol: the largest of its own and the symbol's listed rates.
      if (![s.taker, s.maker].every(r => Number.isFinite(r) && r >= 0)) throw new Error(`Bitget didn't report the fee for ${s.symbol}. No order was sent.`);
      const fee = Math.max(s.taker, s.maker, ownFee);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        // Spot trades around the clock; only "online" symbols take orders (gray, halt and offline refuse them).
        sessionOpen: true, instrumentTradable: s.status === 'online',
        currency: 'USD', buyingPowerUsd: quoteFree, availableQuantity: baseFree,
        tickSize: Number(s.priceStep), quantityStep: Number(s.sizeStep), minQuantity: s.minQuantity, minPrice: Number(s.priceStep), maxPrice: 1e12,
        feeUpperBoundUsd: intent.quantity * intent.limitPrice * fee, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Bitget orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const s = symbols.get(intent.instrument) ?? await symbolInfo(intent.instrument);
      return { symbol: s.symbol, side: intent.side, orderType: 'limit', force: FORCE[intent.timeInForce], price: onStep(intent.limitPrice, s.priceStep, 'price'), size: onStep(intent.quantity, s.sizeStep, 'quantity'), clientOid: clientOrderId };
    },
    /** Bitget has no check-only order endpoint: Galore's own checks apply, and nothing is sent here. */
    async review(payload) {
      const order = inspect(payload), s = symbols.get(order.instrument) ?? await symbolInfo(order.instrument);
      const value = order.quantity * order.limitPrice;
      if (!Number.isFinite(s.minValue)) return { ok: false, message: `Bitget didn't say the smallest order on ${s.symbol}. Nothing was sent.` };
      if (order.quantity < s.minQuantity) return { ok: false, message: `Bitget's smallest quantity on ${s.symbol} is ${s.minQuantity} ${s.base}; this one is ${order.quantity}. Nothing was sent.` };
      // Bitget states the smallest order value in USDT. A pair priced in USDC converts it at USDC's bid in USDT, the
      // lower side, so the minimum is never understated.
      let minValue = s.minValue;
      if (s.quote === 'USDC') {
        const { bid } = await usdcBook();
        if (!(bid > 0)) return { ok: false, message: `Bitget didn't send a USDC price, so the smallest order on ${s.symbol} is unclear. Nothing was sent.` };
        minValue = s.minValue / bid;
      } else if (s.quote !== 'USDT') return { ok: false, message: `Galore can't tell the smallest order on ${s.symbol} in ${String(s.quote)}. Nothing was sent.` };
      if (value < minValue) return { ok: false, message: `Bitget's smallest order on ${s.symbol} is worth ${minValue} ${s.quote}; this one is worth ${value}. Nothing was sent.` };
      return { ok: true, message: "Bitget has no check-only order endpoint, so Galore's own checks applied: the exact order, Bitget's steps, its smallest quantity and its smallest order value." };
    },
    /**
     * Places the order once. A clear refusal means nothing was placed; any other answer is unknown, and Galore finds
     * the order by its client id instead of sending again.
     */
    async submit(payload) {
      const order = inspect(payload);
      // Only a symbol this connection read and counts in dollars is ever sent.
      if (!dollars.has(symbols.get(order.instrument)?.quote)) throw new Error(`Galore hasn't checked ${order.instrument} in dollars on this connection. No order was sent.`);
      const r = await request('POST', '/api/v2/spot/trade/place-order', { body: payload }), b = obj(r.body), d = obj(b.data), code = String(b.code ?? '');
      if (r.status === 200 && code === '00000' && typeof d.orderId === 'string' && d.orderId) {
        if (d.clientOid !== undefined && d.clientOid !== order.clientOrderId) throw new Error('Bitget answered with an order for a different id. Galore will look the order up by its id; it is never sent twice.');
        return { state: 'accepted', orderId: d.orderId, filledQuantity: 0, averageFillPrice: null, message: 'Bitget accepted the order.' };
      }
      if (r.status >= 400 && r.status < 500 && REFUSALS.has(code)) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Bitget refused the order: ${code}${b.msg ? ` (${String(b.msg).slice(0, 300)})` : ''}.` };
      throw new Error(`Bitget's answer was unclear (${code || r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's client id (or its order id once known). Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id.');
      const rows = await orderInfo(previous.orderId ? { orderId: previous.orderId } : { clientOid: clientOrderId });
      // Only an order carrying this exact id counts, so another order is never taken for this one.
      const found = rows.filter(o => o.clientOid === clientOrderId && (!previous.orderId || o.orderId === previous.orderId));
      if (found.length > 1) throw new Error('Bitget returned more than one order for this id. Galore left them alone.');
      if (found.length === 1) return progressOf(found[0], intent);
      if (previous.orderId && rows.length) throw new Error(`Bitget's order ${previous.orderId} doesn't carry Galore's id. Galore left it alone.`);
      return previous.state === 'unknown'
        ? { ...previous, message: 'Bitget has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Bitget in dollars, for a limit across all brokers. A coin without a USDT price stops those buys. */
    async holdings() {
      let investedUsd = 0;
      for (const a of list(data(await request('GET', '/api/v2/spot/account/assets'), 'your balances'))) {
        const coin = String(a.coin ?? '').toUpperCase(), amount = [a.available, a.frozen, a.locked].map(num).reduce((x, y) => x + (Number.isFinite(y) ? y : 0), 0);
        if (!Number.isFinite(num(a.available))) throw new Error(`Bitget's ${coin} balance is unclear.`);
        if (dollars.has(coin) || !(amount > 0)) continue;
        let bid = NaN;
        for (const q of [...dollars].filter(c => c !== 'USD')) {
          const t = list(data(await request('GET', '/api/v2/spot/market/tickers', { query: { symbol: `${coin}${q}` } }), 'the price')).find(x => x.symbol === `${coin}${q}`);
          if (num(t?.bidPr) > 0) { bid = num(t.bidPr); break; }
        }
        if (!(bid > 0)) throw new Error(`Bitget has no dollar price for ${coin}, so what you hold can't be counted in dollars.`);
        investedUsd += amount * bid;
      }
      return { investedUsd };
    },
  };
}

/** The stablecoins the member chose to count as dollars, from BITGET_DOLLAR_STABLECOINS. */
export function dollarQuotesFrom(value, name) {
  const list = (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const coin of list) if (!STABLECOINS.includes(coin)) throw new Error(`${name} takes ${STABLECOINS.join(' or ')}, not ${coin}.`);
  return ['USD', ...new Set(list)];
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment(), apiKey = env('BITGET_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = bitgetRequest({ apiKey, secret: env('BITGET_API_SECRET'), passphrase: env('BITGET_PASSPHRASE'), mode, ...(fetchImpl ? { fetchImpl } : {}) });
  const accountId = `key-${apiKey.slice(0, 8)}`, dollarQuotes = dollarQuotesFrom(process.env.BITGET_DOLLAR_STABLECOINS, 'BITGET_DOLLAR_STABLECOINS');
  return { id: 'bitget-bot', venue: 'Bitget', environment: mode, accountId, binding: `sample:bitget:${apiKey.slice(0, 8)}:orders-v1:${dollarQuotes.join('+')}`, approvalOrigins: ['https://www.bitget.com'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...bitgetTrading({ request, accountId, environment: mode, dollarQuotes }),
    setupCheck: () => probeBrokerSetup({ broker: 'bitget', request, symbol: env('BITGET_SYMBOL') }) };
}

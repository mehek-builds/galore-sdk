// Sample Charles Schwab (Trader API) bot module: Galore's setup check, Schwab's real account and market reads, and
// Schwab's own order preview. It never places an order. Keys stay in this process.
//
// Why it never sends: Galore needs every order to carry Galore's id in a field the broker keeps, so that if the answer
// to a send is lost, the same order can be found again and is never sent twice. Schwab's Trader API has no such field:
// order ids are Schwab's alone and `tag` is set by Schwab, not by the sender (see the client libraries below). Finding a
// lost order by symbol, size and price could adopt someone else's order or miss this one, so Galore doesn't send.
// Every order therefore stops at review, after Schwab has previewed it, with that reason. No order is ever sent.
//
// What it does do, so a member sees exactly what Schwab would say:
// - snapshot reads Schwab's own state: the account (cash or margin, funds available, the closing-only flag, shares
//   held), the stock's quote and status, today's equity market hours, and the fees Schwab's preview reports.
// - compile writes the exact Schwab order body, kept beside Galore's id because Schwab has nowhere to put it; inspect
//   decodes it back independently.
// - review sends that body to /previewOrder, which checks an order and never places it, then stops with the reason
//   above. submit refuses without calling Schwab; lookup has nothing to find.
//
// Schwab's developer pages need a sign-in, so every endpoint and field name here follows Schwab's published client
// libraries and is unconfirmed against Schwab's own reference; check them in your Schwab developer portal:
// - https://github.com/alexgolec/schwab-py/blob/main/schwab/client/base.py (accountNumbers and its hashValue, orders,
//   previewOrder, quotes, market hours) and schwab/orders/equities.py (equity limit order body)
// - https://github.com/alexgolec/schwab-py/blob/main/livetests/test_preview_order.py (preview answer, price strings,
//   two decimals at $1 and above, four below)
// - https://github.com/alexgolec/schwab-py/pull/331 (IMMEDIATE_OR_CANCEL is refused for limit orders)
// - https://docs.rs/crate/schwab-sdk/0.3.0/source/src/orders/response.rs (`tag` is Schwab's, not the sender's)
// - https://github.com/sudowealth/schwab-api/blob/main/src/trader/accounts/schema.ts (balances and positions)
// - https://www.schwab.com/pricing ($0 online commission for US-listed stocks and ETFs; fees come from the preview)
// Also unconfirmed: which balance is spendable (cashAvailableForTrading for cash accounts, availableFunds for margin
// accounts, so margin is never counted as money to spend), the quote's securityStatus values (only "Normal" trades),
// and how Schwab answers a fractional quantity. Fractional quantities are always allowed here: the order carries the
// exact quantity, and if Schwab can't split a share its own preview refuses it and that message is passed back.
//
// OAuth: the bot's refresh token (Schwab ends it after seven days) gets a 30-minute access token. Schwab has no
// read-only key, so the check confirms the sign-in and reads the closing-only flag for your account. It never cancels.
// Environment: SCHWAB_CLIENT_ID, SCHWAB_CLIENT_SECRET, SCHWAB_REFRESH_TOKEN, SCHWAB_ACCOUNT_NUMBER, GALORE_BOT_ENV.
import { makeRequest, env, requireToolkit, liveOnly, orderQuantity, isQuantityNumber, QUANTITY_STEP } from './_shared.mjs';
import { refreshingToken } from './_token.mjs';

export function schwabRequest({ clientId, clientSecret, refreshToken, fetchImpl = globalThis.fetch, now }) {
  const token = refreshingToken({ now, refresh: async () => {
    const res = await fetchImpl('https://api.schwabapi.com/v1/oauth/token', { method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(), signal: AbortSignal.timeout(8000), redirect: 'error' });
    const data = await res.json().catch(() => null);
    if (res.status !== 200 || typeof data?.access_token !== 'string') throw Object.assign(new Error(`Schwab refused the refresh token (${res.status}).`), { status: res.status });
    return { accessToken: data.access_token, expiresInSeconds: Number(data.expires_in) || 1800 };
  } });
  const send = makeRequest({ base: 'https://api.schwabapi.com', fetchImpl, sign: async ({ body }) => ({
    headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) });
  // A refused refresh token means the sign-in ended: answer 401 so the check says "sign in again".
  return async (...args) => { try { return await send(...args); } catch (e) { if (e?.status === 400 || e?.status === 401) return { status: 401, body: null }; throw e; } };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = v => (Array.isArray(v) ? v : []);
const num = v => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const SYMBOL = /^[A-Z][A-Z0-9]{0,5}([./][A-Z])?$/;
const DECIMAL = /^\d+(\.\d{1,4})?$/;
const CLIENT_ID = /^galore-[0-9a-f]{32}$/;
const TIME_IN_FORCE = ['DAY', 'GOOD_TILL_CANCEL', 'FILL_OR_KILL'];
const PAYLOAD_KEYS = ['galoreClientOrderId', 'order'];
const ORDER_KEYS = ['duration', 'orderLegCollection', 'orderStrategyType', 'orderType', 'price', 'session'];
const LEG_KEYS = ['instruction', 'instrument', 'quantity'];
/** Schwab's price step: two decimals at $1 and above, four below. */
const tickFor = price => (price >= 1 ? '0.01' : '0.0001');
export const SCHWAB_NO_CLIENT_ID = "Schwab's Trader API has no field for Galore's order id, so if Schwab's answer to a send were lost Galore couldn't find that exact order again without risking a second one. Galore doesn't send orders to Schwab. No order was sent.";

function answer(r, what) {
  if (r.status !== 200) throw new Error(`Schwab didn't answer ${what} (${String(obj(r.body).message ?? r.status).slice(0, 300)}). No order was sent.`);
  return r.body;
}
function onTick(value) {
  const tick = tickFor(value), places = tick.length - 2, text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-9 * Math.max(1, value)) throw new Error(`The price ${value} isn't on Schwab's $${tick} step. No order was sent.`);
  return text;
}
/** Every number named `value` under Schwab's commissionAndFee, added up. Nothing found is an unclear answer. */
function feesIn(node) {
  let total = 0, seen = 0;
  const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'value' && typeof x === 'number') { total += Math.abs(x); seen++; } else walk(x); } };
  walk(node);
  return seen ? total : NaN;
}

/** The trading half of the connection: Schwab's state, the exact order and Schwab's preview. It never sends. */
export function schwabTrading({ request, accountNumber, now = Date.now }) {
  let hash;
  async function accountHash() {
    if (hash) return hash;
    const found = list(answer(await request('GET', '/trader/v1/accounts/accountNumbers'), 'your account numbers')).map(obj).filter(a => String(a.accountNumber) === accountNumber);
    if (found.length !== 1 || typeof found[0].hashValue !== 'string' || !/^\w+$/.test(found[0].hashValue)) throw new Error(`Schwab didn't list account ${accountNumber} for this sign-in. No order was sent.`);
    return (hash = found[0].hashValue);
  }
  const body = intent => {
    const quantity = Number(orderQuantity(intent.quantity, 'Schwab'));
    return { orderType: 'LIMIT', session: 'NORMAL', duration: intent.timeInForce, orderStrategyType: 'SINGLE', price: onTick(intent.limitPrice),
      orderLegCollection: [{ instruction: intent.side === 'buy' ? 'BUY' : 'SELL', quantity, instrument: { symbol: intent.instrument, assetType: 'EQUITY' } }] };
  };
  async function preview(order) {
    const r = await request('POST', `/trader/v1/accounts/${await accountHash()}/previewOrder`, { body: order }), d = obj(r.body);
    const rejects = list(obj(d.orderValidationResult).rejects).map(x => String(obj(x).activityMessage ?? 'refused'));
    return { r, d, rejects, ok: (r.status === 200 || r.status === 201) && Object.keys(obj(d.orderValidationResult)).length > 0 && rejects.length === 0 };
  }

  /** Decodes the exact Schwab body, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const p = obj(payload), o = obj(p.order);
    if (JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(PAYLOAD_KEYS) || JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(ORDER_KEYS) || !Array.isArray(o.orderLegCollection) || o.orderLegCollection.length !== 1) throw new Error('Unexpected Schwab order fields.');
    const leg = obj(o.orderLegCollection[0]), ins = obj(leg.instrument);
    if (JSON.stringify(Object.keys(leg).sort()) !== JSON.stringify(LEG_KEYS) || JSON.stringify(Object.keys(ins).sort()) !== '["assetType","symbol"]') throw new Error('Unexpected Schwab order fields.');
    if (o.orderType !== 'LIMIT' || o.session !== 'NORMAL' || o.orderStrategyType !== 'SINGLE' || !TIME_IN_FORCE.includes(o.duration) || !['BUY', 'SELL'].includes(leg.instruction) || ins.assetType !== 'EQUITY' || typeof ins.symbol !== 'string' || !SYMBOL.test(ins.symbol)) throw new Error('Unexpected Schwab order.');
    if (typeof o.price !== 'string' || !DECIMAL.test(o.price) || !(Number(o.price) > 0) || !isQuantityNumber(leg.quantity) || typeof p.galoreClientOrderId !== 'string' || !CLIENT_ID.test(p.galoreClientOrderId)) throw new Error('Unexpected Schwab order values.');
    return { instrument: ins.symbol, side: leg.instruction === 'BUY' ? 'buy' : 'sell', quantity: leg.quantity, limitPrice: Number(o.price), orderType: 'limit', timeInForce: o.duration, clientOrderId: p.galoreClientOrderId };
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      if (!SYMBOL.test(intent.instrument)) throw new Error(`Use the stock's symbol, such as AAPL. "${intent.instrument}" isn't one. No order was sent.`);
      const h = await accountHash(), tick = Number(tickFor(intent.limitPrice));
      // The fee for this order, previewed at the quantity rounded up to a whole share and the price rounded up to the next
      // tick, so it is an upper bound. Only this fee preview is rounded: the order itself keeps its exact quantity.
      const feeOrder = body({ ...intent, quantity: Math.max(1, Math.ceil(intent.quantity - 1e-9)), limitPrice: Number((Math.ceil(intent.limitPrice / tick - 1e-9) * tick).toFixed(tick < 0.01 ? 4 : 2)), timeInForce: TIME_IN_FORCE.includes(intent.timeInForce) ? intent.timeInForce : 'DAY' });
      const [acct, quotes, hours, fees] = await Promise.all([
        request('GET', `/trader/v1/accounts/${h}`, { query: { fields: 'positions' } }), request('GET', '/marketdata/v1/quotes', { query: { symbols: intent.instrument } }),
        request('GET', '/marketdata/v1/markets', { query: { markets: 'equity' } }), preview(feeOrder),
      ]);
      const a = obj(obj(answer(acct, 'your account')).securitiesAccount), bal = obj(a.currentBalances);
      if (String(a.accountNumber) !== accountNumber) throw new Error(`Schwab answered for another account. No order was sent.`);
      const spendable = a.type === 'CASH' ? num(bal.cashAvailableForTrading) : a.type === 'MARGIN' ? num(bal.availableFunds) : NaN;
      if (!Number.isFinite(spendable)) throw new Error("Schwab didn't report the money available in your account. No order was sent.");
      const held = list(a.positions).map(obj).filter(p => obj(p.instrument).symbol === intent.instrument && obj(p.instrument).assetType === 'EQUITY').reduce((s, p) => s + num(p.longQuantity), 0);
      if (!Number.isFinite(held)) throw new Error(`Schwab's position in ${intent.instrument} is incomplete. No order was sent.`);
      const q = obj(obj(obj(answer(quotes, 'the price'))[intent.instrument]).quote), bid = num(q.bidPrice), ask = num(q.askPrice);
      if (!(bid > 0) || !(ask > 0)) throw new Error(`Schwab didn't send a bid and ask for ${intent.instrument}. No order was sent.`);
      const eq = obj(obj(obj(answer(hours, 'the market hours')).equity).EQ);
      const open = eq.isOpen === true && list(obj(eq.sessionHours).regularMarket).map(obj).some(s => Date.parse(String(s.start)) <= checkedAt && checkedAt < Date.parse(String(s.end)));
      const fee = feesIn(fees.d.commissionAndFee);
      if (!fees.ok && !fees.rejects.length) throw new Error(`Schwab's preview didn't answer (${fees.r.status}). No order was sent.`);
      if (!Number.isFinite(fee)) throw new Error(`Schwab didn't report the fees for ${intent.instrument}. No order was sent.`);
      return {
        accountId: accountNumber, environment: 'live', checkedAt, connected: true, jurisdictionAllowed: true,
        accountEligible: a.isClosingOnlyRestricted === false, sessionOpen: open, instrumentTradable: q.securityStatus === 'Normal',
        currency: 'USD', buyingPowerUsd: Math.max(0, spendable), availableQuantity: Math.max(0, held),
        tickSize: tick, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, minPrice: 0.0001, maxPrice: 1e9,
        feeUpperBoundUsd: fee, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Schwab limit orders here are DAY, GOOD_TILL_CANCEL or FILL_OR_KILL, not ${intent.timeInForce}. No order was sent.`);
      if (!SYMBOL.test(intent.instrument)) throw new Error(`Use the stock's symbol, such as AAPL. "${intent.instrument}" isn't one. No order was sent.`);
      // Galore's id is kept beside Schwab's body: Schwab has no field for it (see the header).
      return { galoreClientOrderId: clientOrderId, order: body(intent) };
    },
    /** Schwab's preview of this exact order (checked, never placed), then the stop explained in the header. */
    async review(payload) {
      inspect(payload);
      const p = await preview(obj(payload).order);
      if (!p.ok) return { ok: false, message: `Schwab would refuse this order: ${p.rejects.join(', ').slice(0, 500) || String(obj(p.r.body).message ?? `answer ${p.r.status}`).slice(0, 300)}. No order was sent.` };
      return { ok: false, message: `Schwab's preview passed this order, but ${SCHWAB_NO_CLIENT_ID.charAt(0).toLowerCase()}${SCHWAB_NO_CLIENT_ID.slice(1)}` };
    },
    /** Never sends: refused here, before Schwab is called, so nothing was placed. */
    async submit(payload, gate) {
      if (gate?.signal?.aborted) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: 'The key was revoked before the order was sent.' };
      inspect(payload);
      return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: SCHWAB_NO_CLIENT_ID };
    },
    /** This sample never sends, so there is no Schwab order to find. */
    async lookup(clientOrderId, previous) {
      if (!CLIENT_ID.test(clientOrderId)) throw new Error('Unexpected client order id.');
      return previous;
    },
    /** What is held at Schwab in dollars, at Schwab's own market value. A position without one stops those buys. */
    async holdings() {
      const a = obj(obj(answer(await request('GET', `/trader/v1/accounts/${await accountHash()}`, { query: { fields: 'positions' } }), 'your account')).securitiesAccount);
      let investedUsd = 0;
      for (const p of list(a.positions).map(obj)) {
        const v = num(p.marketValue);
        if (!Number.isFinite(v)) throw new Error(`Schwab didn't send a value for ${String(obj(p.instrument).symbol)}, so what you hold can't be counted in dollars.`);
        investedUsd += Math.abs(v);
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), accountNumber = env('SCHWAB_ACCOUNT_NUMBER');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = schwabRequest({ clientId: env('SCHWAB_CLIENT_ID'), clientSecret: env('SCHWAB_CLIENT_SECRET'), refreshToken: env('SCHWAB_REFRESH_TOKEN'), ...(fetchImpl ? { fetchImpl } : {}) });
  return { id: 'schwab-bot', venue: 'Schwab', environment: liveOnly('Schwab'), accountId: accountNumber, binding: `sample:schwab:${accountNumber}:preview-v1`, approvalOrigins: ['https://www.schwab.com'],
    capabilities: { assetClass: 'equity', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE, quantityStep: QUANTITY_STEP, minQuantity: QUANTITY_STEP, sends: false },
    ...schwabTrading({ request, accountNumber }),
    setupCheck: () => probeBrokerSetup({ broker: 'schwab', request, accountNumber }) };
}

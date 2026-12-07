// Sample Hyperliquid (perpetuals) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Testnet by default (api.hyperliquid-testnet.xyz); GALORE_BOT_ENV=live uses mainnet, where Galore sends nothing until the
// operator turned live trading on (GALORE_EXISTING_LIVE_ENABLED=1) and every order still passes the member's signed limits.
//
// What it trades: perpetuals on Hyperliquid's first perp dex, by their plain name (BTC, ETH, kPEPE). Spot pairs, HIP-3
// dexes ("dex:COIN"), subaccounts and vaults are refused. A buy opens or adds to a long. A sell is always reduce-only, so
// it can only close a long you already hold: it never opens a short, and a coin where you hold a short is refused.
//
// Dollars: Hyperliquid prices and settles perpetuals in USDC, not US dollars. Galore checks every trade in dollars, so
// this sample trades only when you set HYPERLIQUID_USDC_AS_USD=1, which counts 1 USDC as $1 for those checks. Without it,
// every trade stops before anything is read or sent.
//
// How an order goes out:
// - snapshot reads Hyperliquid's own state: the perp list (index, size decimals, delisted), your account (value,
//   positions and their notional), your open orders, your fee rates and the book. Buying power is capped at 1x: the
//   account value less every position's notional and every resting buy's notional. Resting sells are taken off what
//   you can sell.
// - compile writes the exact order action; inspect decodes it back independently, and Galore compares the two.
// - review: Hyperliquid has no check-only order endpoint (its exchange endpoint documents no validate or dry-run
//   option), so the sample checks the price and size rules and the $10 minimum itself, and says so.
// - submit signs the action with the agent wallet key and sends it once, carrying Galore's id as the cloid and an
//   expiresAfter so Hyperliquid refuses it if it arrives late. If the answer is lost, lookup finds the order by that
//   cloid. Nothing here ever sends an order twice or cancels one.
//
// Environment: HYPERLIQUID_USER (main wallet address: the account that trades and the one info reads use),
// HYPERLIQUID_SIGNER (the agent wallet address your bot signs with, or the main wallet itself), HYPERLIQUID_AGENT_KEY
// (that wallet's private key, needed to trade; never logged or sent, only its signatures leave this process),
// HYPERLIQUID_USDC_AS_USD=1 (see above), GALORE_BOT_ENV=live for mainnet (testnet otherwise). Give Galore its own agent
// wallet: nonces are tracked per signer, so two programs signing with one agent can refuse each other's orders.
//
// Hyperliquid's official docs and SDK this follows:
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint (order action, cloid, expiresAfter, responses)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint (orderStatus by cloid, userFees, userFillsByTime, l2Book, openOrders)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals (meta, clearinghouseState)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size (5 significant figures, MAX_DECIMALS 6 for perps, szDecimals)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets (per-signer nonces, agent wallets)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/error-responses (order errors)
// - https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing and
//   https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/utils/signing.py (action hash: msgpack(action)
//   + 8-byte nonce + vault byte + optional expiresAfter; phantom agent {source "a" mainnet / "b" testnet, connectionId};
//   EIP-712 domain "Exchange", version 1, chainId 1337, zero verifying contract). The SDK's own signing test vectors are
//   pinned in test/hyperliquid-sample-orders.test.ts.
// Unconfirmed in the docs, and handled so a wrong guess stops or delays a trade rather than misreports it:
// - l2Book does not label its two sides: levels[0] is read as bids and levels[1] as asks, and a crossed or empty
//   result stops the trade.
// - orderStatus does not define `sz`: it is read as the size still open, and must agree with your fills for the order.
// - userFees does not state units: rates are read as fractions (0.00045 = 0.045%), the larger reading.
// - A whole-request error ({"status": "err"}) is not documented, so it is treated as unclear: the order is looked up
//   by its cloid and never sent again. Only a per-order {"error"} is taken as a refusal.
import { keccak256, parseSignature } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { env, requireToolkit, environment, withTimeout } from './_shared.mjs';

export const HYPERLIQUID_INFO = { live: 'https://api.hyperliquid.xyz/info', paper: 'https://api.hyperliquid-testnet.xyz/info' };
export const HYPERLIQUID_EXCHANGE = { live: 'https://api.hyperliquid.xyz/exchange', paper: 'https://api.hyperliquid-testnet.xyz/exchange' };

export function hyperliquidInfo({ mode = 'paper', fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  return async body => {
    const res = await fetchImpl(HYPERLIQUID_INFO[mode], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
}

/** The subset of MessagePack the Python SDK's msgpack.packb produces for an order action: maps, arrays, strings, bools, nil and unsigned ints. */
export function msgpack(value) {
  const out = [];
  const head = (small, n, codes) => {
    if (n < small.limit) { out.push(small.base | n); return; }
    for (const [max, code, bytes] of codes) if (n <= max) { out.push(code); for (let i = bytes - 1; i >= 0; i--) out.push(Math.floor(n / 2 ** (8 * i)) & 0xff); return; }
    throw new Error('Too large to encode.');
  };
  const walk = v => {
    if (v === null || v === undefined) out.push(0xc0);
    else if (v === true) out.push(0xc3);
    else if (v === false) out.push(0xc2);
    else if (typeof v === 'number' || typeof v === 'bigint') {
      const n = BigInt(v);
      if (typeof v === 'number' && !Number.isSafeInteger(v)) throw new Error('Only whole numbers are encoded.');
      if (n < 0n) throw new Error('Only unsigned numbers are encoded.');
      if (n < 128n) out.push(Number(n));
      else { const [code, bytes] = n <= 0xffn ? [0xcc, 1] : n <= 0xffffn ? [0xcd, 2] : n <= 0xffffffffn ? [0xce, 4] : [0xcf, 8]; out.push(code); for (let i = bytes - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn)); }
    } else if (typeof v === 'string') {
      const b = Buffer.from(v, 'utf8');
      head({ limit: 32, base: 0xa0 }, b.length, [[0xff, 0xd9, 1], [0xffff, 0xda, 2], [0xffffffff, 0xdb, 4]]); out.push(...b);
    } else if (Array.isArray(v)) { head({ limit: 16, base: 0x90 }, v.length, [[0xffff, 0xdc, 2], [0xffffffff, 0xdd, 4]]); v.forEach(walk); }
    else if (typeof v === 'object') { const e = Object.entries(v); head({ limit: 16, base: 0x80 }, e.length, [[0xffff, 0xde, 2], [0xffffffff, 0xdf, 4]]); for (const [k, x] of e) { walk(k); walk(x); } }
    else throw new Error('Unsupported value.');
  };
  walk(value);
  return Uint8Array.from(out);
}

const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
/** keccak256(msgpack(action) + nonce + vault flag [+ vault] [+ 0x00 + expiresAfter]), as the SDK's action_hash. */
export function hyperliquidActionHash(action, vaultAddress, nonce, expiresAfter) {
  const parts = [Buffer.from(msgpack(action)), u64(nonce), vaultAddress ? Buffer.concat([Buffer.from([1]), Buffer.from(vaultAddress.slice(2), 'hex')]) : Buffer.from([0])];
  if (expiresAfter !== undefined && expiresAfter !== null) parts.push(Buffer.from([0]), u64(expiresAfter));
  return keccak256(Buffer.concat(parts));
}
export const AGENT_TYPES = { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] };
export const EXCHANGE_DOMAIN = { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' };
/** An L1 action's signature: the phantom agent over the action hash, signed as EIP-712. Returns { r, s, v } as the SDK sends it. */
export async function signL1Action(account, action, { nonce, vaultAddress = null, expiresAfter = null, isMainnet }) {
  const connectionId = hyperliquidActionHash(action, vaultAddress, nonce, expiresAfter);
  const sig = parseSignature(await account.signTypedData({ domain: EXCHANGE_DOMAIN, types: AGENT_TYPES, primaryType: 'Agent', message: { source: isMainnet ? 'a' : 'b', connectionId } }));
  return { r: `0x${BigInt(sig.r).toString(16)}`, s: `0x${BigInt(sig.s).toString(16)}`, v: Number(sig.v ?? 27n + BigInt(sig.yParity)) };
}

/** Thrown when an order waited in line past its send deadline: it never left this process. */
export class HyperliquidNotSent extends Error {}
/** How long Hyperliquid may take to receive a signed order before it refuses it (expiresAfter), under Galore's 10 s submit limit. */
export const EXPIRES_AFTER_MS = 8000;

/**
 * Signed exchange actions, sent one at a time: nonces are tracked per signer and must be new, so each gets a
 * millisecond timestamp strictly above the last. An action with `notAfter` (a Date.now() time) still waiting in line
 * then is dropped unsent. Signing happens at send time, so the nonce and expiresAfter are fresh.
 */
export function hyperliquidExchange({ mode = 'paper', account, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 }) {
  let last = 0, queue = Promise.resolve();
  const send = async (action, signal) => {
    const nonce = Math.max(now(), last + 1); last = nonce;
    const expiresAfter = nonce + EXPIRES_AFTER_MS;
    const signature = await signL1Action(account, action, { nonce, expiresAfter, isMainnet: mode === 'live' });
    const res = await fetchImpl(HYPERLIQUID_EXCHANGE[mode], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, nonce, signature, vaultAddress: null, expiresAfter }), signal: withTimeout(timeoutMs, signal), redirect: 'error' });
    const text = await res.text(); let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  };
  return (action, { notAfter, signal } = {}) => {
    const run = queue.then(() => {
      if (signal?.aborted) throw new HyperliquidNotSent('The order was cancelled before it was sent.');
      if (notAfter !== undefined && Date.now() > notAfter) throw new HyperliquidNotSent(`Hyperliquid was busy with this bot's other orders, so the order was never sent.`);
      return send(action, signal);
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' || typeof v === 'boolean' ? NaN : Number(v));
/** Hyperliquid's answer, or a thrown error naming what was missing. */
function answer(r, what) {
  if (r.status !== 200 || r.body === null || typeof r.body !== 'object') throw new Error(`Hyperliquid didn't answer ${what} (${r.status}). No order was sent.`);
  return r.body;
}
const COIN = /^[A-Za-z0-9]{1,20}$/;
const WIRE = /^(0|[1-9]\d*)(\.\d*[1-9])?$/; // the SDK's float_to_wire: no exponent, no trailing zeros
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const CLOID = /^0x[0-9a-f]{32}$/;
const MAX_DECIMALS = 6; // perps
const MIN_ORDER_USD = 10; // "Order must have minimum value of $10."
const TIF = { GTC: 'Gtc', IOC: 'Ioc' };
const TIME_IN_FORCE = Object.keys(TIF);
const ORDER_KEYS = ['a', 'b', 'c', 'p', 'r', 's', 't'];
/** How long a submit may wait in line behind this bot's other orders before it is dropped unsent. */
const SEND_WAIT_MS = 2000;
const CANCELED = new Set(['canceled', 'marginCanceled', 'vaultWithdrawalCanceled', 'openInterestCapCanceled', 'selfTradeCanceled', 'reduceOnlyCanceled', 'siblingFilledCanceled', 'delistedCanceled', 'liquidatedCanceled', 'scheduledCancel']);
const REJECTED = new Set(['rejected', 'tickRejected', 'minTradeNtlRejected', 'perpMarginRejected', 'reduceOnlyRejected', 'badAloPxRejected', 'iocCancelRejected', 'badTriggerPxRejected', 'marketOrderNoLiquidityRejected', 'positionIncreaseAtOpenInterestCapRejected', 'positionFlipAtOpenInterestCapRejected', 'tooAggressiveAtOpenInterestCapRejected', 'openInterestIncreaseRejected', 'insufficientSpotBalanceRejected', 'oracleRejected', 'perpMaxPositionRejected']);

/**
 * Decimal places a price may carry: at most 5 significant figures and at most MAX_DECIMALS - szDecimals places, read
 * from the price's own digits. A whole price is always allowed (0 places when it has 5 or more digits).
 */
export function priceDecimals(price, szDecimals) {
  const text = price.toFixed(20), [whole, frac] = text.split('.');
  const sig = whole !== '0' ? Math.max(0, 5 - whole.length) : (frac.search(/[1-9]/) + 1) + 4;
  return Math.max(0, Math.min(sig, MAX_DECIMALS - szDecimals));
}
/** One step of n decimal places, from its decimal text (1e-4 is exactly 0.0001, unlike 10 ** -4). */
const stepOf = n => Number(`1e-${n}`);
const wire = text => (text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text);
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than Hyperliquid takes for this coin (${places}). No order was sent.`);
  return wire(text);
}
/** True when a wire price keeps Hyperliquid's rule for this coin. */
const priceAllowed = (p, szDecimals) => { const places = (p.split('.')[1] ?? '').length; return places <= priceDecimals(Number(p), szDecimals); };

/** The trading half of the connection: Hyperliquid's state, the exact order, Galore's own checks, one send and lookup. */
export function hyperliquidTrading({ info, exchange, user, accountId, environment: mode = 'paper', usdcAsUsd = false, ready = () => {}, now = Date.now }) {
  const byIndex = new Map(), byName = new Map(); // the perp list, read fresh by each snapshot
  function readMeta(body) {
    const m = obj(body);
    if (m.collateralToken !== undefined && m.collateralToken !== 0) throw new Error('This Hyperliquid perp dex settles in a token other than USDC. No order was sent.');
    if (!Array.isArray(m.universe)) throw new Error(`Hyperliquid's perp list is incomplete. No order was sent.`);
    byIndex.clear(); byName.clear();
    m.universe.forEach((u, a) => { const x = obj(u); if (typeof x.name === 'string') { const v = { a, name: x.name, szDecimals: x.szDecimals, delisted: x.isDelisted === true }; byIndex.set(a, v); if (byName.has(x.name)) byName.set(x.name, null); else byName.set(x.name, v); } });
  }
  async function coinInfo(coin) {
    if (!COIN.test(coin)) throw new Error(`Use the perpetual's name on Hyperliquid, such as BTC or ETH. "${coin}" isn't one (spot pairs and other perp dexes aren't traded here). No order was sent.`);
    if (!byName.get(coin)) readMeta(answer(await info({ type: 'meta' }), 'the perp list'));
    const c = byName.get(coin);
    if (!c) throw new Error(`Hyperliquid has no perpetual named ${coin}. No order was sent.`);
    if (!Number.isInteger(c.szDecimals) || c.szDecimals < 0 || c.szDecimals > MAX_DECIMALS) throw new Error(`Hyperliquid's size decimals for ${coin} are unclear. No order was sent.`);
    return c;
  }
  const dollars = () => { if (!usdcAsUsd) throw new Error('Hyperliquid prices and settles in USDC, not US dollars, and Galore checks every trade in dollars. Set HYPERLIQUID_USDC_AS_USD=1 to count 1 USDC as $1. No order was sent.'); };

  /** Decodes the exact action Hyperliquid will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const p = obj(payload);
    if (JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(['grouping', 'orders', 'type'])) throw new Error('Unexpected Hyperliquid order fields.');
    if (p.type !== 'order' || p.grouping !== 'na' || !Array.isArray(p.orders) || p.orders.length !== 1) throw new Error('Unexpected Hyperliquid order.');
    const o = obj(p.orders[0]), t = obj(o.t), limit = obj(t.limit);
    if (JSON.stringify(Object.keys(o).sort()) !== JSON.stringify(ORDER_KEYS) || JSON.stringify(Object.keys(t)) !== '["limit"]' || JSON.stringify(Object.keys(limit)) !== '["tif"]') throw new Error('Unexpected Hyperliquid order fields.');
    const coin = Number.isInteger(o.a) ? byIndex.get(o.a) : undefined;
    if (!coin || typeof o.b !== 'boolean' || o.r !== !o.b || !Object.values(TIF).includes(limit.tif)) throw new Error('Unexpected Hyperliquid order.');
    if (typeof o.p !== 'string' || typeof o.s !== 'string' || !WIRE.test(o.p) || !WIRE.test(o.s) || !(Number(o.p) > 0) || !(Number(o.s) > 0) || typeof o.c !== 'string' || !CLOID.test(o.c)) throw new Error('Unexpected Hyperliquid order values.');
    return { instrument: coin.name, side: o.b ? 'buy' : 'sell', quantity: Number(o.s), limitPrice: Number(o.p), orderType: 'limit', timeInForce: limit.tif === 'Gtc' ? 'GTC' : 'IOC', clientOrderId: `galore-${o.c.slice(2)}` };
  }

  /** Sums this order's fills from userFillsByTime, from when the order was placed, page by page. */
  async function fillsOf(oid, since) {
    const seen = new Map(); let start = since;
    for (let page = 0; page < 20; page++) {
      const rows = answer(await info({ type: 'userFillsByTime', user, startTime: start }), 'your fills');
      if (!Array.isArray(rows)) throw new Error('Hyperliquid sent fills in an unexpected shape. Galore will read them again.');
      for (const f of rows.map(obj)) if (f.oid === oid) seen.set(String(f.tid ?? `${f.time}:${f.px}:${f.sz}`), f);
      if (rows.length < 2000) {
        const fills = [...seen.values()], size = fills.reduce((n, f) => n + num(f.sz), 0);
        const value = fills.reduce((n, f) => n + num(f.sz) * num(f.px), 0);
        if (!Number.isFinite(size) || !Number.isFinite(value)) throw new Error('Hyperliquid sent an unreadable fill. Galore will read it again.');
        return { size, average: size > 0 ? value / size : null };
      }
      start = Math.max(...rows.map(r => num(obj(r).time)).filter(Number.isFinite));
    }
    throw new Error('Too many fills to count for this order. Galore will read them again.');
  }

  /** Hyperliquid's order record as Galore's progress. Refuses a record that isn't this exact order. */
  async function progressOf(record, intent) {
    const o = obj(record.order), status = record.status, oid = o.oid, orig = num(o.origSz), open = num(o.sz);
    if (intent && (o.coin !== intent.instrument || o.side !== (intent.side === 'buy' ? 'B' : 'A') || Math.abs(orig - intent.quantity) > 1e-12 || Math.abs(num(o.limitPx) - intent.limitPrice) > 1e-12 || o.orderType !== 'Limit' || o.tif !== TIF[intent.timeInForce] || o.reduceOnly !== (intent.side === 'sell') || o.isTrigger === true))
      throw new Error(`Hyperliquid's order ${oid} doesn't match this trade. Galore left it alone.`);
    if (!Number.isSafeInteger(oid) || !Number.isFinite(orig) || !Number.isFinite(open) || !Number.isFinite(num(o.timestamp))) throw new Error(`Hyperliquid's order ${oid} is missing its size. Galore will read it again.`);
    const { size: done, average } = await fillsOf(oid, num(o.timestamp));
    const base = { orderId: String(oid), filledQuantity: done, averageFillPrice: average };
    if (status === 'open') {
      if (Math.abs(orig - open - done) > 1e-9) throw new Error(`Hyperliquid's fills for order ${oid} don't add up yet. Galore will read it again.`);
      return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Hyperliquid filled ${done} of ${orig} so far.` : 'Hyperliquid has the order on the book.' };
    }
    if (status === 'filled') {
      // Summed fill sizes carry float error (0.1 + 0.2): within half a size step of the order's size counts as all of it,
      // reported as the exact size so Galore's own check (filled means exactly the ordered quantity) holds.
      const half = stepOf((await coinInfo(o.coin)).szDecimals) / 2;
      if (Math.abs(done - orig) >= half) throw new Error(`Hyperliquid's fills for order ${oid} don't add up yet. Galore will read it again.`);
      return { ...base, filledQuantity: intent ? intent.quantity : orig, state: 'filled', message: `Hyperliquid filled all ${orig}.` };
    }
    if (CANCELED.has(status)) return { ...base, state: 'canceled', message: `Hyperliquid ended the order (${status})${done > 0 ? ` after filling ${done} of ${orig}` : ''}.` };
    if (REJECTED.has(status) && done === 0) return { ...base, state: 'rejected', message: `Hyperliquid refused the order (${status}).` };
    throw new Error(`Hyperliquid reported an unclear order status for ${oid}. Galore will read it again.`);
  }

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      ready(); dollars();
      const coin = await coinInfo(intent.instrument);
      const [meta, state, open, fees, book] = await Promise.all([
        info({ type: 'meta' }), info({ type: 'clearinghouseState', user }), info({ type: 'openOrders', user }),
        info({ type: 'userFees', user }), info({ type: 'l2Book', coin: coin.name }),
      ]);
      readMeta(answer(meta, 'the perp list'));
      const c = await coinInfo(intent.instrument);
      const account = obj(answer(state, 'your account')), orders = answer(open, 'your open orders'), f = obj(answer(fees, 'your fee')), levels = obj(answer(book, 'the book')).levels;
      // Buying power at 1x: the account's value less every open position's notional and every resting buy's notional, so
      // leverage can never stack across orders. (withdrawable would let margin, not cash, back each new buy.)
      const margin = obj(account.marginSummary), accountValue = num(margin.accountValue), positionsNotional = num(margin.totalNtlPos);
      if (!Number.isFinite(accountValue) || !Number.isFinite(positionsNotional) || positionsNotional < 0 || !Array.isArray(account.assetPositions) || !Array.isArray(orders)) throw new Error(`Hyperliquid's account answer is incomplete. No order was sent.`);
      const restingBuys = orders.map(obj).filter(o => o.side === 'B').reduce((n, o) => n + num(o.sz) * num(o.limitPx), 0);
      if (!Number.isFinite(restingBuys) || restingBuys < 0) throw new Error(`Hyperliquid's open buy orders are unclear. No order was sent.`);
      const buyingPower = accountValue - positionsNotional - restingBuys;
      const bid = num(obj(levels?.[0]?.[0]).px), ask = num(obj(levels?.[1]?.[0]).px);
      if (!(bid > 0) || !(ask > 0) || !(bid < ask)) throw new Error(`Hyperliquid didn't send a clear bid and ask for ${c.name}. No order was sent.`);
      // The highest rate this account could pay: its taker and maker rates and the base schedule's, as fractions.
      const userRate = num(f.userCrossRate), schedule = obj(f.feeSchedule);
      const rate = Math.max(userRate, ...[f.userAddRate, schedule.cross, schedule.add].map(num).filter(Number.isFinite));
      if (!Number.isFinite(userRate) || !Number.isFinite(rate) || rate < 0) throw new Error(`Hyperliquid didn't report your fee. No order was sent.`);
      const positions = account.assetPositions.map(p => obj(obj(p).position)).filter(p => p.coin === c.name);
      if (positions.length > 1) throw new Error(`Hyperliquid reported ${c.name} twice in your account. No order was sent.`);
      const held = positions.length ? num(positions[0].szi) : 0;
      if (!Number.isFinite(held)) throw new Error(`Hyperliquid's position in ${c.name} is unclear. No order was sent.`);
      if (held < 0) throw new Error(`You hold a short in ${c.name}. This sample only buys and sells longs, so it leaves this coin alone. No order was sent.`);
      // What a reduce-only sell can still close: the long, less sells already resting on the book.
      const resting = orders.map(obj).filter(o => o.coin === c.name && o.side === 'A').reduce((n, o) => n + num(o.sz), 0);
      if (!Number.isFinite(resting)) throw new Error(`Hyperliquid's open orders for ${c.name} are unclear. No order was sent.`);
      const tick = stepOf(priceDecimals(intent.limitPrice, c.szDecimals)), step = stepOf(c.szDecimals);
      return {
        accountId, environment: mode, checkedAt, connected: true, accountEligible: true, jurisdictionAllowed: true,
        // Hyperliquid trades around the clock; a delisted perp takes no new orders.
        sessionOpen: true, instrumentTradable: !c.delisted,
        currency: 'USD', buyingPowerUsd: Math.max(0, buyingPower), availableQuantity: Math.max(0, held - resting),
        tickSize: tick, quantityStep: step, minQuantity: step, minPrice: tick, maxPrice: 1e12,
        // A buy fills at or below its limit; a sell fills at or above it, as high as the best bid if that is higher.
        feeUpperBoundUsd: intent.quantity * (intent.side === 'sell' ? Math.max(intent.limitPrice, bid) : intent.limitPrice) * rate, supportedTimeInForce: TIME_IN_FORCE, bid, ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      if (!TIF[intent.timeInForce]) throw new Error(`Hyperliquid orders here are GTC or IOC, not ${intent.timeInForce}. No order was sent.`);
      const c = await coinInfo(intent.instrument);
      const p = exact(intent.limitPrice, priceDecimals(intent.limitPrice, c.szDecimals), 'price'), s = exact(intent.quantity, c.szDecimals, 'quantity');
      return { type: 'order', orders: [{ a: c.a, b: intent.side === 'buy', p, s, r: intent.side === 'sell', t: { limit: { tif: TIF[intent.timeInForce] } }, c: `0x${id}` }], grouping: 'na' };
    },
    /** Hyperliquid has no check-only order endpoint, so Galore's own checks apply, and the message says so. */
    async review(payload) {
      const order = inspect(payload), o = payload.orders[0], c = byIndex.get(o.a);
      if (!priceAllowed(o.p, c.szDecimals) || (o.s.split('.')[1] ?? '').length > c.szDecimals) return { ok: false, message: `The price ${o.p} or size ${o.s} doesn't follow Hyperliquid's rules for ${c.name}. Nothing was sent.` };
      if (order.quantity * order.limitPrice < MIN_ORDER_USD) return { ok: false, message: `Hyperliquid's smallest order is worth $${MIN_ORDER_USD}; this one is worth $${order.quantity * order.limitPrice}. Nothing was sent.` };
      return { ok: true, message: `Hyperliquid has no check-only order endpoint, so Galore's own checks applied: the exact signed fields, Hyperliquid's price and size rules and its $${MIN_ORDER_USD} minimum. Nothing was sent.` };
    },
    /**
     * Signs and sends the order once. A per-order error from Hyperliquid means nothing was placed; any other answer is
     * unclear, and Galore finds the order by its cloid instead of sending again.
     */
    async submit(payload, gate) {
      const order = inspect(payload), o = payload.orders[0];
      // Rebuilt in the SDK's field order: the signature covers the exact bytes, whatever order the payload's keys arrived in.
      const action = { type: 'order', orders: [{ a: o.a, b: o.b, p: o.p, s: o.s, r: o.r, t: { limit: { tif: o.t.limit.tif } }, c: o.c }], grouping: 'na' };
      let r;
      try { r = await exchange(action, { notAfter: Date.now() + SEND_WAIT_MS, signal: gate?.signal }); }
      catch (e) { if (e instanceof HyperliquidNotSent) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `${e.message} Nothing was placed.` }; throw e; }
      const body = obj(r.body), response = obj(body.response), statuses = obj(response.data).statuses;
      if (r.status === 200 && body.status === 'ok' && response.type === 'order' && Array.isArray(statuses) && statuses.length === 1) {
        const s = obj(statuses[0]), resting = obj(s.resting), filled = obj(s.filled);
        if (Object.keys(s).length === 1 && Number.isSafeInteger(resting.oid)) return { state: 'accepted', orderId: String(resting.oid), filledQuantity: 0, averageFillPrice: null, message: 'Hyperliquid has the order on the book.' };
        if (Object.keys(s).length === 1 && Number.isSafeInteger(filled.oid) && num(filled.totalSz) > 0 && num(filled.avgPx) > 0) {
          const done = num(filled.totalSz), all = Math.abs(done - order.quantity) <= 1e-9, base = { orderId: String(filled.oid), filledQuantity: done, averageFillPrice: num(filled.avgPx) };
          if (all) return { ...base, filledQuantity: order.quantity, state: 'filled', message: `Hyperliquid filled all ${done}.` };
          // An IOC order's unfilled part is cancelled at once; a GTC order's rest stays on the book.
          return order.timeInForce === 'IOC' ? { ...base, state: 'canceled', message: `Hyperliquid filled ${done} of ${order.quantity} and cancelled the rest (IOC).` } : { ...base, state: 'partially_filled', message: `Hyperliquid filled ${done} of ${order.quantity} so far.` };
        }
        if (Object.keys(s).length === 1 && typeof s.error === 'string') return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Hyperliquid refused the order: ${s.error.slice(0, 500)}` };
      }
      throw new Error(`Hyperliquid's answer was unclear (${typeof body.response === 'string' ? body.response.slice(0, 200) : r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by Galore's cloid. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      const cloid = `0x${id}`;
      const res = obj(answer(await info({ type: 'orderStatus', user, oid: cloid }), 'the order lookup'));
      // Only an order carrying this exact cloid counts: if the filter were ever ignored, another order is never taken for this one.
      if (res.status === 'order' && typeof obj(obj(res.order).order).cloid === 'string' && obj(obj(res.order).order).cloid.toLowerCase() === cloid) return progressOf(obj(res.order), intent);
      if (res.status !== 'order' && res.status !== 'unknownOid') throw new Error('Hyperliquid answered the order lookup unclearly. Galore will read it again.');
      return previous.state === 'unknown'
        ? { ...previous, message: 'Hyperliquid has no order with this id yet. Galore keeps checking and never sends it again.' }
        : previous;
    },
    /** What is held on Hyperliquid in dollars (each position's value in USDC, counted as $1 each), for a limit across all brokers. */
    async holdings() {
      dollars();
      const account = obj(answer(await info({ type: 'clearinghouseState', user }), 'your account'));
      if (!Array.isArray(account.assetPositions)) throw new Error(`Hyperliquid's account answer is incomplete.`);
      let investedUsd = 0;
      for (const p of account.assetPositions) {
        const v = Math.abs(num(obj(obj(p).position).positionValue));
        if (!Number.isFinite(v)) throw new Error(`Hyperliquid didn't send a value for a position.`);
        investedUsd += v;
      }
      return { investedUsd };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), mode = environment();
  const user = env('HYPERLIQUID_USER'), signer = env('HYPERLIQUID_SIGNER', user);
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const info = hyperliquidInfo({ mode, ...(fetchImpl ? { fetchImpl } : {}) });
  // The key is read once, kept in this closure, and only used to sign. The setup check doesn't need it.
  const key = process.env.HYPERLIQUID_AGENT_KEY;
  const account = key ? privateKeyToAccount(/^0x[0-9a-fA-F]{64}$/.test(key) ? key : (() => { throw new Error('HYPERLIQUID_AGENT_KEY must be a 0x-prefixed 32-byte private key.'); })()) : null;
  if (account && account.address.toLowerCase() !== signer.toLowerCase()) throw new Error('HYPERLIQUID_AGENT_KEY is not the key for HYPERLIQUID_SIGNER.');
  const ready = () => { if (!account) throw new Error('Set HYPERLIQUID_AGENT_KEY (the private key of HYPERLIQUID_SIGNER) in your bot\'s environment to trade. No order was sent.'); };
  const exchange = account ? hyperliquidExchange({ mode, account, ...(fetchImpl ? { fetchImpl } : {}) }) : async () => { throw new HyperliquidNotSent('No agent key is set.'); };
  return { id: 'hyperliquid-bot', venue: 'Hyperliquid', environment: mode, accountId: user.toLowerCase(), binding: `sample:hyperliquid:${user.toLowerCase()}:${signer.toLowerCase()}:orders-v1`, approvalOrigins: ['https://app.hyperliquid.xyz'],
    capabilities: { assetClass: 'crypto', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...hyperliquidTrading({ info, exchange, user, accountId: user.toLowerCase(), environment: mode, usdcAsUsd: process.env.HYPERLIQUID_USDC_AS_USD === '1', ready }),
    setupCheck: () => probeBrokerSetup({ broker: 'hyperliquid', info, user, signer }) };
}

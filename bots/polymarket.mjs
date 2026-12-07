// Sample Polymarket (CLOB) bot module: Galore's setup check plus real limit-order code. Keys stay in this process.
//
// Polymarket's CLOB has no paper or test host here, so every order this module sends is real money. Galore sends nothing
// from a live connection unless the operator turned live trading on (GALORE_EXISTING_LIVE_ENABLED=1 for the process
// running `galore attach`), and every order still has to pass the member's signed limits first.
//
// What it trades: one outcome of a Polymarket market, named by its outcome id (the long decimal "token id" or, on
// Polymarket Protocol V2 markets, the "position id"). Quantity is shares (steps of 0.01), price is dollars per share
// below one, on the market's tick. Limit orders only, GTC only. A buy spends pUSD; a sell sells shares you hold.
//
// Dollars: Polymarket settles in pUSD, a token backed one to one by USDC, not US dollars. Galore checks every trade in
// dollars, so this sample trades only when you set POLYMARKET_PUSD_AS_USD=1, which counts 1 pUSD as $1 for those checks.
//
// Galore's id: Polymarket orders have no client order id field. The order id is the order's EIP-712 hash, which this
// module computes before sending. So each order carries the first 52 bits of Galore's id as its salt, and before the
// one send the module writes Galore's full id and that order hash to a journal file (POLYMARKET_JOURNAL, default
// galore-polymarket-orders.jsonl next to this module), synced to disk. lookup reads the journal and asks Polymarket for
// that exact order hash; an id the journal has never seen was never sent. Keep the journal: without it a lost answer
// can't be matched back to its order (it is never resent either way).
//
// How an order goes out:
// - snapshot reads Polymarket's own state: the outcome's book (tick, minimum size, best bid and ask, negative-risk
//   flag), the market's status and fee schedule, your closed-only status, your pUSD balance and exchange allowance, your
//   shares in the outcome, and your open orders (what they hold is taken off what you can spend or sell).
// - compile writes the exact POST /order body, signed with your wallet key; inspect decodes it back independently.
// - review: Polymarket has no check-only order endpoint, so the sample checks the signature, tick, steps and minimum
//   itself, and says so.
// - submit journals the order hash, then sends the order once. A lost or unclear answer is found by that hash, never
//   resent. Nothing here ever cancels an order.
//
// Negative-risk markets also need pUSD approved for the Neg Risk Adapter (checked for buys). The journal sits next to
// this module by default, and each id also gets a lock file created exclusively before its one send.
//
// Environment: POLYMARKET_ADDRESS (the address your API key belongs to, which signs orders), POLYMARKET_API_KEY,
// POLYMARKET_SECRET, POLYMARKET_PASSPHRASE. To trade: POLYMARKET_PRIVATE_KEY (that address's key; only its signatures
// leave this process), POLYMARKET_SIGNATURE_TYPE (0 for a plain wallet, 1 for a Polymarket proxy wallet, 2 for a Safe;
// deposit wallets, type 3, are not supported here), POLYMARKET_FUNDER (the proxy or Safe address that holds the funds,
// for types 1 and 2), POLYMARKET_PUSD_AS_USD=1, optionally POLYMARKET_JOURNAL (default: next to this file).
//
// Polymarket's official docs this follows (fetched 2026-12-05):
// - https://docs.polymarket.com/developers/CLOB/orders/create-order and https://docs.polymarket.com/api-spec/clob-openapi.yaml
//   (POST /order body, Order fields, EIP-712 domains and contracts, response statuses, GET /data/order/{orderID} "order
//   hash", GET /data/orders, GET /data/trades, GET /book, GET /balance-allowance, GET /auth/ban-status/closed-only)
// - https://docs.polymarket.com/resources/error-codes.md (which refusals mean nothing was placed)
// - https://docs.polymarket.com/trading/fees.md and https://docs.polymarket.com/market-data/market-details.md (fee =
//   shares x rate x p x (1 - p), makers never pay; Gamma market status and fee schedule)
// - https://docs.polymarket.com/migrate/polymarket-v2/api-integrations.md (V2 markets: positionIds, domain version 3)
// - https://docs.polymarket.com/concepts/pusd.md, https://docs.polymarket.com/getting-started/api.md (L2 signing)
// - https://data-api.polymarket.com/v2/openapi.json (GET /v2/value, for holdings)
// Unconfirmed, and handled fail-safe:
// - That the order id equals the EIP-712 typed-data hash (the API calls it the "order hash"; the official SDK computes
//   it the same way). If Polymarket answers with any other id, submit treats the answer as unclear and looks it up.
// - The units of a trade's `size` and `matched_amount`: the average fill price weighs only one kind of entry; when an
//   order has both taker and maker fills, or fills Galore can't see yet, the limit price is reported as the average,
//   which is the worst price the order could have filled at.
// - Whether /balance-allowance already takes open orders off the balance: the sample takes them off itself, which can
//   only understate what you can spend or sell.
// - That a 404 from /auth/ban-status/closed-only means the address is not in closed-only mode (the API says "no ban
//   status record found for the address").
// - Order status INVALID is undocumented beyond its name: it is reported as cancelled with whatever filled.
import * as nodeFs from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { hashTypedData, recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeRequest, env, requireToolkit, liveOnly } from './_shared.mjs';

/** URL-safe base64 HMAC-SHA256, keyed by the URL-safe-base64-decoded secret, of timestamp + METHOD + path + body. */
export function polymarketSignature(secret, timestamp, method, path, body = '') {
  const key = Buffer.from(secret.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return createHmac('sha256', key).update(`${timestamp}${method}${path}${body}`).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

export function polymarketRequest({ address, apiKey, secret, passphrase, fetchImpl, now = Date.now }) {
  return makeRequest({ base: 'https://clob.polymarket.com', fetchImpl, sign: ({ method, path, body }) => {
    const ts = String(Math.floor(now() / 1000)), text = body === undefined ? undefined : JSON.stringify(body);
    return { body: text, headers: { POLY_ADDRESS: address, POLY_API_KEY: apiKey, POLY_PASSPHRASE: passphrase, POLY_TIMESTAMP: ts,
      POLY_SIGNATURE: polymarketSignature(secret, ts, method, path, text ?? ''), ...(text !== undefined ? { 'Content-Type': 'application/json' } : {}) } };
  } });
}

/** Public reads (CLOB market data, Gamma markets, Data API): no key. */
export function polymarketPublic(base, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  return async (path, query = {}) => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${base}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text(); let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  };
}

/** The journal's default home: next to this module, not wherever the bot was started from. */
export const DEFAULT_JOURNAL = fileURLToPath(new URL('./galore-polymarket-orders.jsonl', import.meta.url));
/** Syncs a folder, so a file just created in it survives a crash. */
function syncDir(fs, dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
/**
 * Galore's id and the order hash sent for it, one JSON line per order, synced to disk before the order is sent.
 * - claim(id) creates a lock file for that id with 'wx' (fails if it exists), so two processes can never both send it.
 * - A torn last line (a crash mid-write, no newline) is never a sent order: lookups ignore it, and the next record cuts
 *   it off before appending, so it never joins a later line. Any malformed complete line stops lookups.
 */
export function polymarketJournal(path, fs = nodeFs) {
  const dir = dirname(path);
  return {
    claim(galoreId) {
      if (!/^[0-9a-f]{32}$/.test(galoreId)) throw new Error('Unexpected client order id. No order was sent.');
      let fd;
      try { fd = fs.openSync(`${path}.${galoreId}.lock`, 'wx', 0o600); }
      catch (e) { if (e?.code === 'EEXIST') throw new Error('This order was already sent once. Galore will look it up by its id; it is never sent twice.'); throw e; }
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDir(fs, dir);
    },
    record(entry) {
      let existing = null;
      try { existing = fs.readFileSync(path); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
      if (existing && existing.length && existing[existing.length - 1] !== 0x0a) fs.truncateSync(path, existing.lastIndexOf(0x0a) + 1);
      const fd = fs.openSync(path, 'a', 0o600);
      try { fs.writeSync(fd, `${JSON.stringify(entry)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (existing === null) syncDir(fs, dir);
    },
    find(galoreId) {
      let text;
      try { text = fs.readFileSync(path, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
      const lines = text.split('\n'), out = [];
      lines.forEach((line, i) => {
        if (!line) return;
        let entry; try { entry = JSON.parse(line); } catch { if (i === lines.length - 1) return; throw new Error(`Galore's Polymarket journal (${path}) has an unreadable line, so orders can't be matched safely.`); }
        if (entry?.galoreId === galoreId) out.push(entry);
      });
      return out;
    },
  };
}

export const ZERO32 = `0x${'0'.repeat(64)}`;
export const CHAIN_ID = 137;
/** The three order domains Polymarket documents: CTF books (version 2, standard or negative-risk) and V2 books (version 3). */
export const EXCHANGES = {
  standard: { version: '2', verifyingContract: '0xE111180000d2663C0091e4f400237545B87B996B' },
  negRisk: { version: '2', verifyingContract: '0xe2222d279d744050d28e00520010520000310F59' },
  v2: { version: '3', verifyingContract: '0xe3333700cA9d93003F00f0F71f8515005F6c00Aa' },
};
/** Negative-risk CTF markets also need pUSD approved for the Neg Risk Adapter (Polymarket's error-codes page). */
export const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';
/** The CLOB V2 signed order struct, field for field. `expiration` is sent but not signed. */
export const ORDER_TYPES = { Order: [
  { name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' }, { name: 'signer', type: 'address' }, { name: 'tokenId', type: 'uint256' },
  { name: 'makerAmount', type: 'uint256' }, { name: 'takerAmount', type: 'uint256' }, { name: 'side', type: 'uint8' }, { name: 'signatureType', type: 'uint8' },
  { name: 'timestamp', type: 'uint256' }, { name: 'metadata', type: 'bytes32' }, { name: 'builder', type: 'bytes32' },
] };
/** The exact typed data Polymarket checks the signature against, from the order as sent. */
export function orderTypedData(exchange, o) {
  return { domain: { name: 'Polymarket CTF Exchange', version: exchange.version, chainId: CHAIN_ID, verifyingContract: exchange.verifyingContract }, types: ORDER_TYPES, primaryType: 'Order',
    message: { salt: BigInt(o.salt), maker: o.maker, signer: o.signer, tokenId: BigInt(o.tokenId), makerAmount: BigInt(o.makerAmount), takerAmount: BigInt(o.takerAmount),
      side: o.side === 'BUY' ? 0 : 1, signatureType: o.signatureType, timestamp: BigInt(o.timestamp), metadata: o.metadata, builder: o.builder } };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const num = v => (v === null || v === undefined || v === '' || typeof v === 'boolean' ? NaN : Number(v));
const DECIMAL = /^\d+(\.\d+)?$/;
const TOKEN = /^[1-9]\d{0,77}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CONDITION = /^0x[0-9a-fA-F]{64}$/;
const CLIENT_ID = /^galore-([0-9a-f]{32})$/;
const AMOUNT = /^[1-9]\d{0,29}$/;
const MICRO = 1_000_000n;
/** Tick sizes Polymarket documents, and the price decimals each allows. */
const TICKS = { '0.1': 1, '0.01': 2, '0.005': 3, '0.0025': 4, '0.001': 3, '0.0001': 4 };
const SIZE_DECIMALS = 2;
const TIME_IN_FORCE = ['GTC'];
const TOP_KEYS = ['body', 'exchange', 'galoreId'];
const BODY_KEYS = ['deferExec', 'order', 'orderType', 'owner'];
const ORDER_KEYS = ['builder', 'expiration', 'maker', 'makerAmount', 'metadata', 'salt', 'side', 'signature', 'signatureType', 'signer', 'takerAmount', 'timestamp', 'tokenId'];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const keysAre = (o, keys) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify(keys);
/** The salt: the first 52 bits of Galore's id, so it stays a safe JavaScript integer as Polymarket asks. */
export const saltOf = galoreId => Number.parseInt(galoreId.slice(0, 13), 16);
/** A decimal string as whole millionths, only if it has at most six decimals. */
function micro(text) {
  const s = String(text);
  if (!DECIMAL.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  if (frac.replace(/0+$/, '').length > 6) return null;
  return BigInt(whole) * MICRO + BigInt((frac + '000000').slice(0, 6));
}
/** A number as a decimal string, only if it is exactly on the given number of decimals. */
function exact(value, places, what) {
  const text = value.toFixed(places);
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value))) throw new Error(`The ${what} ${value} has more decimals than Polymarket takes here (${places}). No order was sent.`);
  return text;
}
const microNumber = m => Number(m) / 1e6;

/** The trading half of the connection: Polymarket's state, the exact signed order, Galore's own check, one send and lookup. */
export function polymarketTrading({ request, clob, gamma, data, signer, signerAddress, maker, signatureType, apiKey, pusdAsUsd = false, journal, accountId, now = Date.now }) {
  const markets = new Map(); // outcome details by outcome id, read fresh by each snapshot
  const ready = () => {
    if (!signer) throw new Error('Set POLYMARKET_PRIVATE_KEY in your bot\'s environment to trade. No order was sent.');
    if (![0, 1, 2].includes(signatureType) || !ADDRESS.test(maker)) throw new Error('Set POLYMARKET_SIGNATURE_TYPE (0, 1 or 2) and, for 1 or 2, POLYMARKET_FUNDER. No order was sent.');
    if (!pusdAsUsd) throw new Error('Polymarket settles in pUSD, not US dollars. Set POLYMARKET_PUSD_AS_USD=1 to count 1 pUSD as $1 for Galore\'s checks. No order was sent.');
  };
  async function ok(r, what) {
    const res = await r;
    if (res.status !== 200 || res.body === null || typeof res.body !== 'object') throw new Error(`Polymarket didn't answer ${what} (${res.status}). No order was sent.`);
    return res.body;
  }
  /** Every page of a cursor list (open orders, trades), or a thrown error if it doesn't end cleanly. */
  async function pages(read, what) {
    const rows = []; let cursor;
    for (let i = 0; i < 50; i++) {
      const page = await ok(read(cursor), what);
      if (!Array.isArray(page.data)) throw new Error(`Polymarket's answer for ${what} was incomplete. No order was sent.`);
      rows.push(...page.data);
      const next = page.next_cursor;
      if (next === undefined || next === null || next === '' || next === 'LTE=') return rows;
      if (next === cursor) break;
      cursor = String(next);
    }
    throw new Error(`Polymarket's list of ${what} didn't end. No order was sent.`);
  }
  const openOrders = () => pages(cursor => request('GET', '/data/orders', cursor ? { query: { next_cursor: cursor } } : {}), 'your open orders');
  const remaining = o => Math.max(0, num(obj(o).original_size) - num(obj(o).size_matched));

  /** The Gamma market that holds this outcome, and its version (CTF "v1" or Polymarket Protocol V2 "v2"). */
  async function marketOf(tokenId, conditionId) {
    for (const [param, version] of [['clob_token_ids', 'v1'], ['position_ids', 'v2']]) {
      const r = await gamma('/markets', { [param]: tokenId, closed: 'any' });
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`Polymarket didn't answer the market details (${r.status}). No order was sent.`);
      const found = r.body.map(obj).filter(m => same(m.conditionId, conditionId));
      if (found.length > 1) throw new Error('Polymarket returned more than one market for this outcome. No order was sent.');
      if (found.length === 1) {
        const m = found[0];
        let ids; try { ids = version === 'v1' ? JSON.parse(String(m.clobTokenIds)) : m.positionIds; } catch { ids = null; }
        if (m.version !== version || !Array.isArray(ids) || !ids.map(String).includes(tokenId)) throw new Error('Polymarket\'s market details don\'t list this outcome clearly. No order was sent.');
        return m;
      }
    }
    throw new Error(`Polymarket has no market for the outcome ${tokenId}. No order was sent.`);
  }

  async function outcomeInfo(tokenId) {
    if (!TOKEN.test(tokenId)) throw new Error(`Use the outcome's Polymarket id (a long number). "${tokenId}" isn't one. No order was sent.`);
    const book = await ok(clob('/book', { token_id: tokenId }), 'the order book');
    if (String(book.asset_id) !== tokenId || !CONDITION.test(String(book.market)) || typeof book.neg_risk !== 'boolean') throw new Error('Polymarket\'s order book answer doesn\'t match this outcome. No order was sent.');
    const tickText = String(book.tick_size), priceDecimals = TICKS[tickText], minSize = num(book.min_order_size);
    if (priceDecimals === undefined) throw new Error(`Polymarket reported a tick size (${tickText.slice(0, 20)}) this sample doesn't know. No order was sent.`);
    if (!(minSize > 0)) throw new Error('Polymarket didn\'t report the smallest order size. No order was sent.');
    const m = await marketOf(tokenId, String(book.market));
    const exchange = m.version === 'v2' ? EXCHANGES.v2 : book.neg_risk ? EXCHANGES.negRisk : EXCHANGES.standard;
    // Makers never pay; a taker pays shares x rate x p x (1 - p). An exponent below one, or no schedule, is unclear.
    const schedule = obj(m.feeSchedule), rate = num(schedule.rate), exponent = num(schedule.exponent);
    const feeRate = m.feesEnabled === false ? 0 : m.feesEnabled === true && rate >= 0 && exponent >= 1 ? rate : NaN;
    if (!Number.isFinite(feeRate)) throw new Error('Polymarket didn\'t report this market\'s fee schedule. No order was sent.');
    const best = (levels, pick) => { const prices = (Array.isArray(levels) ? levels : []).map(l => num(obj(l).price)); if (prices.some(p => !(p > 0 && p < 1))) throw new Error('Polymarket\'s order book has a price Galore can\'t read. No order was sent.'); return prices.length ? pick(...prices) : 0; };
    const info = { tokenId, conditionId: String(book.market), version: m.version, exchange, tick: Number(tickText), tickMicro: micro(tickText), priceDecimals, minSize, feeRate,
      bid: best(book.bids, Math.max), ask: best(book.asks, Math.min),
      open: m.active === true && m.closed === false && m.archived !== true && m.enableOrderBook !== false, accepting: m.acceptingOrders === true, restricted: m.restricted === true };
    markets.set(tokenId, info);
    return info;
  }
  async function balanceOf(assetType, tokenId) {
    const b = await ok(request('GET', '/balance-allowance', { query: { asset_type: assetType, ...(tokenId ? { token_id: tokenId } : {}), signature_type: String(signatureType) } }), 'your balance');
    // Balances and allowances are whole millionths (fixed-math with 6 decimals).
    const amount = /^\d{1,40}$/.test(String(b.balance)) ? BigInt(b.balance) : null;
    if (amount === null) throw new Error('Polymarket didn\'t report your balance clearly. No order was sent.');
    return { amount: microNumber(amount), allowances: obj(b.allowances) };
  }
  async function closedOnly() {
    const r = await request('GET', '/auth/ban-status/closed-only');
    if (r.status === 404) return false; // no ban record for the address
    if (r.status !== 200 || typeof obj(r.body).closed_only !== 'boolean') throw new Error(`Polymarket didn't say whether your account may open positions (${r.status}). No order was sent.`);
    return obj(r.body).closed_only;
  }

  /** Decodes the exact order Polymarket will get, independently of compile. Anything else is refused. */
  function inspect(payload) {
    const p = obj(payload), x = obj(p.exchange), b = obj(p.body), o = obj(b.order);
    if (!keysAre(p, TOP_KEYS) || !keysAre(x, ['verifyingContract', 'version']) || !keysAre(b, BODY_KEYS) || !keysAre(o, ORDER_KEYS)) throw new Error('Unexpected Polymarket order fields.');
    if (!Object.values(EXCHANGES).some(e => e.version === x.version && e.verifyingContract === x.verifyingContract)) throw new Error('Unexpected Polymarket exchange.');
    if (!/^[0-9a-f]{32}$/.test(p.galoreId) || b.deferExec !== false || b.orderType !== 'GTC' || b.owner !== apiKey) throw new Error('Unexpected Polymarket order.');
    if (o.builder !== ZERO32 || o.metadata !== ZERO32 || o.expiration !== '0' || !['BUY', 'SELL'].includes(o.side) || o.signatureType !== signatureType || !same(o.maker, maker) || !same(o.signer, signerAddress) || !ADDRESS.test(o.maker) || !ADDRESS.test(o.signer)) throw new Error('Unexpected Polymarket order.');
    if (!TOKEN.test(o.tokenId) || !AMOUNT.test(o.makerAmount) || !AMOUNT.test(o.takerAmount) || o.salt !== saltOf(p.galoreId) || !/^\d{13}$/.test(o.timestamp) || !/^0x[0-9a-fA-F]{130}$/.test(o.signature)) throw new Error('Unexpected Polymarket order values.');
    // A buy offers dollars for shares; a sell offers shares for dollars. Both in millionths.
    const shares = BigInt(o.side === 'BUY' ? o.takerAmount : o.makerAmount), dollars = BigInt(o.side === 'BUY' ? o.makerAmount : o.takerAmount);
    if (shares % 10_000n !== 0n || (dollars * MICRO) % shares !== 0n) throw new Error('Unexpected Polymarket order size or price.');
    const priceMicro = (dollars * MICRO) / shares;
    if (!(priceMicro > 0n && priceMicro < MICRO)) throw new Error('Unexpected Polymarket order price.');
    return { instrument: o.tokenId, side: o.side === 'BUY' ? 'buy' : 'sell', quantity: microNumber(shares), limitPrice: Number(dollars) / Number(shares), orderType: 'limit', timeInForce: 'GTC', clientOrderId: `galore-${p.galoreId}` };
  }
  /** The order hash, if the signature is this wallet's over exactly these fields. */
  async function verified(payload) {
    const p = obj(payload), typed = orderTypedData(p.exchange, p.body.order);
    const by = await recoverTypedDataAddress({ ...typed, signature: p.body.order.signature });
    if (!same(by, signerAddress)) throw new Error('The order\'s signature isn\'t from your Polymarket wallet. No order was sent.');
    return hashTypedData(typed).toLowerCase();
  }

  /** Average fill price from Polymarket's trades for this order, or the limit price when it can't be read exactly. */
  async function averageFill(hash, o, limit) {
    const trades = await pages(cursor => request('GET', '/data/trades', { query: { market: String(o.market), asset_id: String(o.asset_id), ...(num(o.created_at) > 0 ? { after: String(num(o.created_at) - 60) } : {}), ...(cursor ? { next_cursor: cursor } : {}) } }), 'your trades');
    const taker = [], makerFills = [];
    for (const t of trades.map(obj)) {
      if (/FAILED$/.test(String(t.status))) continue;
      if (same(t.taker_order_id, hash)) taker.push([num(t.size), num(t.price)]);
      for (const m of (Array.isArray(t.maker_orders) ? t.maker_orders : []).map(obj)) if (same(m.order_id, hash)) makerFills.push([num(m.matched_amount), num(m.price)]);
    }
    const fills = taker.length && makerFills.length ? [] : taker.length ? taker : makerFills;
    const weight = fills.reduce((s, [w]) => s + w, 0), value = fills.reduce((s, [w, p]) => s + w * p, 0);
    const average = weight > 0 && fills.every(([w, p]) => w > 0 && p > 0 && p < 1) ? value / weight : NaN;
    return Number.isFinite(average) ? { average, exact: true } : { average: limit, exact: false };
  }

  /** Polymarket's order record as Galore's progress. Refuses a record that isn't this exact order. */
  async function progressOf(hash, o, intent) {
    const size = num(o.original_size), done = num(o.size_matched), price = num(o.price);
    if (intent && (String(o.asset_id) !== intent.instrument || o.side !== (intent.side === 'buy' ? 'BUY' : 'SELL') || o.order_type !== 'GTC' || !same(o.maker_address, maker) || Math.abs(size - intent.quantity) > 1e-9 || Math.abs(price - intent.limitPrice) > 1e-9))
      throw new Error(`Polymarket's order ${hash} doesn't match this trade. Galore left it alone.`);
    if (!Number.isFinite(size) || !Number.isFinite(done) || done < 0 || done > size + 1e-9) throw new Error(`Polymarket's order ${hash} is missing its size. Galore will read it again.`);
    const fill = done > 0 ? await averageFill(hash, o, Number.isFinite(price) ? price : intent?.limitPrice) : null;
    const note = fill && !fill.exact ? ' The average price shown is your limit price, the worst it could be, until Polymarket shows every fill.' : '';
    const base = { orderId: hash, filledQuantity: done, averageFillPrice: fill ? fill.average : null };
    switch (o.status) {
      case 'LIVE': return { ...base, state: done > 0 ? 'partially_filled' : 'accepted', message: done > 0 ? `Polymarket filled ${done} of ${size} shares so far.${note}` : 'Polymarket has the order on the book.' };
      case 'MATCHED':
        if (Math.abs(done - size) > 1e-9) throw new Error(`Polymarket marked order ${hash} matched with only part of it filled. Galore will read it again.`);
        return { ...base, state: 'filled', filledQuantity: intent ? intent.quantity : size, message: `Polymarket filled all ${size} shares.${note}` };
      case 'CANCELED': case 'CANCELED_MARKET_RESOLVED': case 'INVALID':
        return { ...base, state: 'canceled', message: `Polymarket ${o.status === 'INVALID' ? 'marked the order invalid' : o.status === 'CANCELED' ? 'cancelled the order' : 'cancelled the rest of the order when the market resolved'}${done > 0 ? ` after filling ${done} of ${size} shares` : ''}.${note}` };
      default: throw new Error(`Polymarket reported an unknown order status for ${hash}. Galore will read it again.`);
    }
  }

  // Refusals Polymarket documents as stopping the order before it reaches the book. Anything else is unclear.
  const REFUSALS = [
    /^Invalid order payload$/, /^the order owner has to be the owner of the API KEY$/, /^the order signer address has to be the address of the API KEY$/,
    /address banned$/, /address in closed only mode$/, /^order \S+ is invalid\. Price \(.*\) breaks minimum tick size rule/, /^order \S+ is invalid\. Size \(.*\) lower than the minimum/,
    /^not enough balance \/ allowance/, /^invalid expiration$/, /^the market is not yet ready to process new orders$/, /^order timed out$/,
    /^Trading is currently disabled/, /^Trading is currently cancel-only/, /^post-only mode: only post-only orders and cancels are allowed$/,
    /^Unauthorized\/Invalid api key$/, /^Invalid API key$/,
  ];
  const refused = (status, error) => [400, 401, 500, 503].includes(status) && typeof error === 'string' && REFUSALS.some(r => r.test(error))
    && !(status === 500 && error !== 'order timed out');

  return {
    inspect,
    async snapshot(intent) {
      const checkedAt = now(); // the earliest read time, so the age Galore checks is never understated
      ready();
      const m = await outcomeInfo(intent.instrument);
      const [closed, cash, shares, orders] = await Promise.all([
        closedOnly(), balanceOf('COLLATERAL'), balanceOf(m.version === 'v2' ? 'CONDITIONAL-V2' : 'CONDITIONAL', m.tokenId), openOrders(),
      ]);
      // What open orders hold: dollars for every resting buy, and shares of this outcome for its resting sells.
      const heldUsd = orders.map(obj).filter(o => o.side === 'BUY').reduce((s, o) => s + remaining(o) * num(o.price), 0);
      const heldShares = orders.map(obj).filter(o => o.side === 'SELL' && String(o.asset_id) === m.tokenId).reduce((s, o) => s + remaining(o), 0);
      if (!Number.isFinite(heldUsd) || !Number.isFinite(heldShares)) throw new Error('Polymarket\'s open orders couldn\'t be read clearly. No order was sent.');
      // A buy needs the exchange allowed to spend your pUSD.
      const allowanceFor = spender => { const v = String(Object.entries(cash.allowances).find(([s]) => same(s, spender))?.[1] ?? ''); return /^\d{1,80}$/.test(v) ? BigInt(v) : null; };
      const spenders = m.exchange === EXCHANGES.negRisk ? [m.exchange.verifyingContract, NEG_RISK_ADAPTER] : [m.exchange.verifyingContract];
      const allowances = spenders.map(allowanceFor);
      const missing = allowances.some(a => a === null);
      const spendable = missing ? 0 : Math.min(cash.amount - heldUsd, ...allowances.map(microNumber));
      if (intent.side === 'buy' && missing) throw new Error(`Your Polymarket wallet hasn't allowed ${allowances[0] === null ? 'this market\'s exchange' : 'the Neg Risk Adapter'} to spend pUSD. Set up trading approvals on Polymarket first. No order was sent.`);
      // The most p x (1 - p) can be over the prices this order can fill at: at or below the limit for a buy, at or above it for a sell.
      const p = intent.limitPrice, worst = (intent.side === 'buy' ? p >= 0.5 : p <= 0.5) ? 0.25 : p * (1 - p);
      return {
        accountId, environment: 'live', checkedAt, connected: true,
        // Closed-only accounts may only close positions: sells only.
        accountEligible: !(closed && intent.side === 'buy'), jurisdictionAllowed: !m.restricted,
        sessionOpen: m.accepting, instrumentTradable: m.open,
        currency: 'USD', buyingPowerUsd: Math.max(0, spendable), availableQuantity: Math.max(0, shares.amount - heldShares),
        tickSize: m.tick, quantityStep: 10 ** -SIZE_DECIMALS, minQuantity: m.minSize, minPrice: m.tick, maxPrice: 1 - m.tick,
        feeUpperBoundUsd: intent.quantity * m.feeRate * worst, supportedTimeInForce: TIME_IN_FORCE, bid: m.bid, ask: m.ask,
      };
    },
    async compile(intent, clientOrderId) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id. No order was sent.');
      ready();
      if (!TIME_IN_FORCE.includes(intent.timeInForce)) throw new Error(`Polymarket limit orders here are GTC, not ${intent.timeInForce}. No order was sent.`);
      const m = markets.get(intent.instrument) ?? await outcomeInfo(intent.instrument);
      const priceMicro = micro(exact(intent.limitPrice, m.priceDecimals, 'price')), sizeMicro = micro(exact(intent.quantity, SIZE_DECIMALS, 'quantity'));
      if (priceMicro % m.tickMicro !== 0n || priceMicro < m.tickMicro || priceMicro > MICRO - m.tickMicro) throw new Error(`The price ${intent.limitPrice} isn't on Polymarket's $${m.tick} steps between $${m.tick} and $${1 - m.tick}. No order was sent.`);
      if (!(sizeMicro > 0n)) throw new Error('The quantity must be at least 0.01 shares. No order was sent.');
      const dollars = (sizeMicro * priceMicro) / MICRO, buy = intent.side === 'buy';
      const order = { builder: ZERO32, expiration: '0', maker, makerAmount: String(buy ? dollars : sizeMicro), metadata: ZERO32, salt: saltOf(id), side: buy ? 'BUY' : 'SELL', signatureType, signer: signerAddress,
        takerAmount: String(buy ? sizeMicro : dollars), timestamp: String(now()), tokenId: m.tokenId };
      order.signature = await signer(orderTypedData(m.exchange, order));
      return { galoreId: id, exchange: { ...m.exchange }, body: { deferExec: false, order, orderType: 'GTC', owner: apiKey } };
    },
    /** Polymarket has no check-only order endpoint: Galore's own checks of the exact signed order. Nothing is sent. */
    async review(payload) {
      const order = inspect(payload), m = markets.get(order.instrument) ?? await outcomeInfo(order.instrument);
      if (order.quantity < m.minSize) return { ok: false, message: `Polymarket's smallest order on this market is ${m.minSize} shares; this one is ${order.quantity}. Nothing was sent.` };
      if (obj(payload).exchange.verifyingContract !== m.exchange.verifyingContract) return { ok: false, message: 'The order is signed for a different Polymarket exchange than this market uses. Nothing was sent.' };
      try { await verified(payload); } catch (e) { return { ok: false, message: e.message }; }
      return { ok: true, message: 'Polymarket has no check-only order endpoint, so Galore checked the signature, tick, size steps and minimum itself. Nothing was sent.' };
    },
    /**
     * Journals the order hash, then sends the order once. A refusal Polymarket documents as final means nothing was
     * placed; any other answer is unclear, and Galore finds the order by its hash instead of sending again.
     */
    async submit(payload, gate) {
      inspect(payload);
      const hash = await verified(payload), galoreId = payload.galoreId;
      if (journal.find(galoreId).length) throw new Error('This order was already sent once. Galore will look it up by its id; it is never sent twice.');
      journal.claim(galoreId);
      journal.record({ galoreId, orderId: hash, tokenId: payload.body.order.tokenId, side: payload.body.order.side, at: now() });
      const r = await request('POST', '/order', { signal: gate?.signal, body: payload.body }), b = obj(r.body);
      if (r.status === 200 && b.success === true && (b.errorMsg === undefined || b.errorMsg === '') && typeof b.orderID === 'string' && ['live', 'matched', 'delayed', 'unmatched'].includes(b.status)) {
        if (!same(b.orderID, hash)) throw new Error(`Polymarket answered with an order id Galore didn't expect (${b.orderID.slice(0, 80)}). Galore will look the order up; it is never sent twice.`);
        return { state: 'accepted', orderId: hash, filledQuantity: 0, averageFillPrice: null, message: b.status === 'delayed' ? 'Polymarket accepted the order; matching is briefly delayed on this market.' : 'Polymarket accepted the order.' };
      }
      const error = typeof b.error === 'string' ? b.error : typeof b.errorMsg === 'string' && b.errorMsg ? b.errorMsg : undefined;
      if (refused(r.status, error)) return { state: 'rejected', filledQuantity: 0, averageFillPrice: null, message: `Polymarket refused the order: ${error.slice(0, 500)}.` };
      throw new Error(`Polymarket's answer was unclear (${error ? error.slice(0, 200) : r.status}). Galore will look the order up by its id; it is never sent twice.`);
    },
    /** Finds the original order by the hash journaled for Galore's id. Never sends or cancels. */
    async lookup(clientOrderId, previous, intent) {
      const id = CLIENT_ID.exec(clientOrderId)?.[1];
      if (!id) throw new Error('Unexpected client order id.');
      const sent = [...new Set(journal.find(id).map(e => String(obj(e).orderId).toLowerCase()))];
      if (sent.length > 1) throw new Error('Galore\'s journal has more than one Polymarket order for this id. Galore left them alone.');
      if (previous.orderId && sent.length && !same(previous.orderId, sent[0])) throw new Error('Polymarket\'s order id doesn\'t match Galore\'s journal. Galore left it alone.');
      const hash = (previous.orderId ?? sent[0])?.toLowerCase();
      const keep = message => (previous.state === 'unknown' ? { ...previous, message } : previous);
      if (!hash) return keep('Galore has no record of sending this order. Galore keeps checking and never sends it again.');
      if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error('Unexpected Polymarket order id.');
      const r = await request('GET', `/data/order/${hash}`);
      if (r.status === 404 || (r.status === 200 && (r.body === null || r.body === '' || (typeof r.body === 'object' && !Object.keys(r.body).length))))
        return keep('Polymarket has no order with this id yet. Galore keeps checking and never sends it again.');
      if (r.status !== 200 || typeof r.body !== 'object') throw new Error(`Polymarket didn't answer the order lookup (${r.status}).`);
      // Only the order with this exact hash counts: another order must never be taken for this one.
      if (!same(obj(r.body).id, hash)) return keep('Polymarket has no order with this id yet. Galore keeps checking and never sends it again.');
      return progressOf(hash, obj(r.body), intent);
    },
    /** What the wallet holds on Polymarket, marked to market by Polymarket's Data API, in dollars (1 pUSD as $1). */
    async holdings() {
      if (!pusdAsUsd) throw new Error('Polymarket values holdings in pUSD. Set POLYMARKET_PUSD_AS_USD=1 to count them in dollars.');
      const r = await data('/v2/value', { user: maker }), d = obj(obj(r.body).data), value = num(d.value);
      if (r.status !== 200 || !same(d.proxy_wallet, maker) || !(value >= 0)) throw new Error('Polymarket didn\'t report what your wallet holds.');
      return { investedUsd: value };
    },
  };
}

export async function createConnection(galore) {
  const { probeBrokerSetup } = requireToolkit(galore), address = env('POLYMARKET_ADDRESS'), apiKey = env('POLYMARKET_API_KEY');
  const fetchImpl = galore.fetchImpl; // tests only; undefined in real use, so the global fetch is used
  const request = polymarketRequest({ address, apiKey, secret: env('POLYMARKET_SECRET'), passphrase: env('POLYMARKET_PASSPHRASE'), ...(fetchImpl ? { fetchImpl } : {}) });
  // The key signs orders only: it stays in this closure, and only its signatures leave the process.
  const key = process.env.POLYMARKET_PRIVATE_KEY;
  let signer;
  if (key) {
    const account = privateKeyToAccount(key);
    if (!same(account.address, address)) throw new Error('POLYMARKET_PRIVATE_KEY is not the key for POLYMARKET_ADDRESS.');
    signer = typed => account.signTypedData(typed);
  }
  const typeText = process.env.POLYMARKET_SIGNATURE_TYPE ?? '0', signatureType = /^[0-3]$/.test(typeText) ? Number(typeText) : NaN;
  const maker = signatureType === 0 ? address : String(process.env.POLYMARKET_FUNDER ?? '');
  const pub = base => polymarketPublic(base, fetchImpl ? { fetchImpl } : {});
  return { id: 'polymarket-bot', venue: 'Polymarket', environment: liveOnly('Polymarket'), accountId: address.toLowerCase(), binding: `sample:polymarket:${address.toLowerCase()}:${maker.toLowerCase()}:orders-v1`, approvalOrigins: ['https://polymarket.com'],
    capabilities: { assetClass: 'event_contract', orderTypes: ['limit'], timeInForce: TIME_IN_FORCE },
    ...polymarketTrading({ request, clob: pub('https://clob.polymarket.com'), gamma: pub('https://gamma-api.polymarket.com'), data: pub('https://data-api.polymarket.com'),
      signer, signerAddress: address, maker, signatureType, apiKey, pusdAsUsd: process.env.POLYMARKET_PUSD_AS_USD === '1',
      journal: polymarketJournal(process.env.POLYMARKET_JOURNAL || DEFAULT_JOURNAL), accountId: address.toLowerCase() }),
    setupCheck: () => probeBrokerSetup({ broker: 'polymarket', request }) };
}

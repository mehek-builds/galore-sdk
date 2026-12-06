// Copied from Galore's server (src/existing/broker-probes.ts) so bot modules get the same setup check here.
import { randomUUID } from 'node:crypto';
import { probe as report } from '../brands.js';

/**
 * Fields the setup checks read. A broker body is not trusted, so each field is unknown until a typeof test.
 * @typedef {{
 *   code?: unknown, canTrade?: unknown, enableSpotAndMarginTrading?: unknown, tradingAuthorityExpirationTime?: unknown,
 *   can_trade?: unknown, retCode?: unknown, result?: unknown, readOnly?: unknown, permissions?: unknown,
 *   data?: unknown, perm?: unknown, error?: unknown, txid?: unknown, descr?: unknown,
 *   'is-closed'?: unknown, 'is-frozen'?: unknown, 'is-closing-only'?: unknown, 'is-risk-reducing-only'?: unknown,
 *   id?: unknown, active?: unknown, closed?: unknown, restricted?: unknown, readonly?: unknown,
 *   errorText?: unknown, failureText?: unknown, failureReason?: unknown,
 *   securitiesAccount?: unknown, accountNumber?: unknown, isClosingOnlyRestricted?: unknown,
 *   authenticated?: unknown, competing?: unknown, accounts?: unknown,
 *   account?: unknown, currency?: unknown, marginAvailable?: unknown,
 *   status?: unknown, address?: unknown, validUntil?: unknown,
 *   connected?: unknown, trade_allowed?: unknown, trade_expert?: unknown, margin_free?: unknown,
 *   [key: string]: unknown
 * }} BrokerBody
 * @typedef {{ status: number, body?: unknown }} BrokerResponse
 * @typedef {(method: string, path: string, init?: { body?: unknown }) => Promise<BrokerResponse>} BrokerRequest
 */

/** @param {unknown} v @returns {BrokerBody} */
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? /** @type {BrokerBody} */ (v) : {});
/** @param {number} status @returns {import('../brands.js').Probe | null} */
const signIn = (status) => status === 401 ? report('not_accepted') : null;
/** An id that cannot belong to a real order: a random client id, never a number a broker could hand out. */
export const impossibleClientId = () => `galore-setup-${randomUUID()}`;
const INT64_MAX = '9223372036854775807';
/** Binance spot: GET /sapi/v1/account/apiRestrictions and GET /api/v3/account. -2015 also covers IP lists, so it is not read as read-only. */
/** @param {BrokerRequest} request */
export async function binanceSetup(request) {
    const perm = await request('GET', '/sapi/v1/account/apiRestrictions'), p = obj(perm.body), problems = [];
    // -2015 means "invalid key, IP or permissions": it may be the member's IP list, so it is never read as a dead key.
    if (perm.status === 401 && Number(p.code) !== -2015)
        return report('not_accepted');
    const acct = await request('GET', '/api/v3/account'), a = obj(acct.body);
    if (acct.status === 200 && a.canTrade === false)
        problems.push('trading_blocked');
    if (perm.status !== 200 || typeof p.enableSpotAndMarginTrading !== 'boolean')
        return report('unknown', problems);
    // Keys without an IP list lose trading rights at tradingAuthorityExpirationTime.
    const lapsed = typeof p.tradingAuthorityExpirationTime === 'number' && p.tradingAuthorityExpirationTime > 0 && p.tradingAuthorityExpirationTime <= Date.now();
    return report(p.enableSpotAndMarginTrading && !lapsed ? 'trading' : 'read_only', problems);
}
/** Coinbase Advanced Trade: GET /api/v3/brokerage/key_permissions returns can_trade. */
/** @param {BrokerRequest} request */
export async function coinbaseSetup(request) {
    const r = await request('GET', '/api/v3/brokerage/key_permissions');
    if (signIn(r.status))
        return report('not_accepted');
    const b = obj(r.body);
    return r.status === 200 && typeof b.can_trade === 'boolean' ? report(b.can_trade ? 'trading' : 'read_only') : report('unknown');
}
/** Bybit v5: GET /v5/user/query-api, readOnly 1 means read only. 10003 is an invalid key. */
/** @param {BrokerRequest} request */
export async function bybitSetup(request) {
    const r = await request('GET', '/v5/user/query-api'), b = obj(r.body), res = obj(b.result);
    if (signIn(r.status) || b.retCode === 10003)
        return report('not_accepted');
    if (r.status !== 200 || b.retCode !== 0 || (res.readOnly !== 0 && res.readOnly !== 1))
        return report('unknown');
    // A key can be read-write with every trade right unticked: then it still can't place orders.
    const perms = obj(res.permissions), tradeRights = ['Spot', 'ContractTrade', 'Options', 'Derivatives'];
    const noTradeRights = Object.keys(perms).length > 0 && tradeRights.every(k => { const list = perms[k]; return !Array.isArray(list) || !list.length; });
    return report(res.readOnly === 1 || noTradeRights ? 'read_only' : 'trading');
}
/** OKX v5: GET /api/v5/account/config, perm lists read_only, trade, withdraw. 50119 is a key that does not exist. */
/** @param {BrokerRequest} request */
export async function okxSetup(request) {
    const r = await request('GET', '/api/v5/account/config'), b = obj(r.body), d = obj(Array.isArray(b.data) ? b.data[0] : undefined);
    if (signIn(r.status) || b.code === '50119' || b.code === '50111')
        return report('not_accepted');
    if (r.status !== 200 || b.code !== '0' || typeof d.perm !== 'string')
        return report('unknown');
    return report(d.perm.split(',').map(s => s.trim()).includes('trade') ? 'trading' : 'read_only');
}
/** Bitget v2: cancel a random client order id on a symbol the bot trades. 40014 is missing permission, 43001 not found. */
/** @param {BrokerRequest} request @param {string} symbol */
export async function bitgetSetup(request, symbol) {
    const r = await request('POST', '/api/v2/spot/trade/cancel-order', { body: { symbol, clientOid: impossibleClientId() } }), b = obj(r.body);
    if (signIn(r.status) || b.code === '40006' || b.code === '40037')
        return report('not_accepted');
    if (b.code === '40014')
        return report('read_only');
    if (b.code === '43001' || b.code === '40768')
        return report('trading');
    return report('unknown');
}
/**
 * Kraken spot: AddOrder with validate=true checks the order and never submits it, and needs the "create and modify
 * orders" right. A cancel would not do: cancelling is a separate right, and an integer id is read as a member's userref.
 */
/** @param {BrokerRequest} request @param {string} pair */
export async function krakenSetup(request, pair) {
    // Belt and braces: even if a bot's request function dropped validate, a buy at price 1 that must fill at once or expire
    // (IOC) cannot fill and cannot rest on the book.
    const r = await request('POST', '/0/private/AddOrder', { body: { validate: true, ordertype: 'limit', type: 'buy', pair, volume: '0.0001', price: '1', timeinforce: 'IOC' } });
    const rawErrors = obj(r.body).error;
    const errors = (Array.isArray(rawErrors) ? rawErrors : []).map((/** @type {unknown} */ e) => String(e));
    const txid = obj(obj(r.body).result).txid;
    if (txid !== undefined && !(Array.isArray(txid) && !txid.length))
        throw new Error(`Kraken accepted a real order during the setup check (${String(txid)}), so the bot's request function ignored validate. It was a buy at price 1 that expires at once. Fix the request function before trading.`);
    if (signIn(r.status) || errors.some(e => e.startsWith('EAPI:Invalid key')))
        return report('not_accepted');
    if (errors.includes('EGeneral:Permission denied'))
        return report('read_only');
    if (errors.includes('EAuth:Account temporary disabled'))
        return report('trading', ['account_blocked']);
    if (errors.includes('ETrade:Locked') || errors.includes('EAccount:Invalid permissions'))
        return report('trading', ['trading_blocked']);
    // A validated order, or an order problem (size, price, funds), both mean the key may place orders. An argument
    // error may come before the permission check, so it is not a pass.
    // A pass needs Kraken's own answer: a validated order's description, or an order (not permission) error. An empty
    // 200 from anything else (a proxy, a captive page) is not a pass.
    const validated = errors.length === 0 && typeof obj(obj(r.body).result).descr === 'object';
    if (r.status === 200 && (validated || (errors.length > 0 && errors.every((/** @type {string} */ e) => e.startsWith('EOrder:')))))
        return report('trading', errors.some((/** @type {string} */ e) => e.startsWith('EOrder:Insufficient funds')) ? ['no_buying_power'] : []);
    return report('unknown');
}
/** tastytrade: trading-status flags, and a cancel of the largest order id. A grant without the trade scope gets 403. */
/** @param {BrokerRequest} request @param {string} accountNumber */
export async function tastytradeSetup(request, accountNumber) {
    const acct = encodeURIComponent(accountNumber), s = await request('GET', `/accounts/${acct}/trading-status`);
    if (signIn(s.status))
        return report('not_accepted');
    // A 404 on the cancel only means "no such order" when the account itself answered: otherwise the route may be wrong.
    if (s.status !== 200)
        return report('unknown');
    const t = obj(obj(s.body).data), problems = [];
    if (t['is-closed'] === true)
        problems.push('account_not_active');
    if (t['is-frozen'] === true)
        problems.push('trading_blocked');
    if (t['is-closing-only'] === true || t['is-risk-reducing-only'] === true)
        problems.push('closing_only');
    const c = await request('DELETE', `/accounts/${acct}/orders/${INT64_MAX}`);
    if (c.status === 403)
        return report('read_only', problems);
    // Only "not found" counts: a 400 or 422 may come from parsing the id before the scope check.
    return report(c.status === 404 ? 'trading' : 'unknown', problems);
}
/** Tradovate: account flags from /account/list, and a cancel of the largest order id ("Access is denied" without Orders rights). */
/** @param {BrokerRequest} request @param {string | number} accountId */
export async function tradovateSetup(request, accountId) {
    const l = await request('GET', '/account/list');
    if (signIn(l.status))
        return report('not_accepted');
    const a = obj((Array.isArray(l.body) ? l.body : []).find(x => obj(x).id === accountId)), problems = [];
    if (l.status !== 200 || !Object.keys(a).length)
        return report('unknown');
    if (a.active === false || a.closed === true)
        problems.push('account_not_active');
    if (a.restricted === true)
        problems.push('trading_blocked');
    if (a.readonly === true)
        return report('read_only', problems);
    // The largest exact JSON number: far above any order id Tradovate hands out.
    const c = await request('POST', '/order/cancelorder', { body: { orderId: Number.MAX_SAFE_INTEGER } }), b = obj(c.body);
    const said = `${String(b.errorText ?? '')} ${String(b.failureText ?? '')} ${String(b.failureReason ?? '')}`;
    // The answer is a CommandResult: failureReason TradingLocked means the account can't trade right now.
    if (b.failureReason === 'TradingLocked')
        return report('trading', [...problems, 'trading_blocked']);
    if (c.status === 401 || c.status === 403 || /access is denied|denied|permission|not authori[sz]ed|unauthori[sz]ed/i.test(said))
        return report('read_only', problems);
    return report(c.status === 200 && typeof b.failureReason === 'string' ? 'trading' : 'unknown', problems);
}
/** Schwab Trader API: no read-only credential exists, so a working sign-in can trade. Reads the closing-only flag. Never cancels. */
/** @param {BrokerRequest} request @param {string} accountNumber */
export async function schwabSetup(request, accountNumber) {
    const r = await request('GET', '/trader/v1/accounts');
    // Schwab sign-ins end (refresh tokens last seven days), so a refusal means sign in again.
    if (r.status === 401)
        return report('unknown', ['login_expired']);
    if (r.status !== 200 || !Array.isArray(r.body))
        return report('unknown');
    const accounts = r.body.map(x => obj(obj(x).securitiesAccount)).filter(a => !accountNumber || String(a.accountNumber) === accountNumber);
    if (!accounts.length)
        return report('unknown');
    const closing = accounts.some(a => a.isClosingOnlyRestricted === true);
    return report('trading', closing ? ['closing_only'] : []);
}
/** Interactive Brokers Client Portal: no read-only credential; never sent a cancel (order id -1 cancels everything). */
/** @param {BrokerRequest} request */
export async function ibkrSetup(request) {
    // The brokerage session must be signed in and not taken over by another login (for example the mobile app).
    const auth = await request('POST', '/iserver/auth/status'), a = obj(auth.body);
    if (auth.status === 401 || (auth.status === 200 && (a.authenticated === false || a.competing === true)))
        return report('unknown', ['login_expired']);
    if (auth.status !== 200 || a.authenticated !== true)
        return report('unknown');
    const r = await request('GET', '/iserver/accounts');
    if (r.status === 401)
        return report('unknown', ['login_expired']);
    return r.status === 200 && Array.isArray(obj(r.body).accounts) ? report('trading') : report('unknown');
}
/** OANDA v20: tokens are all-or-nothing, so a readable account can trade. */
/** @param {BrokerRequest} request @param {string} accountId */
export async function oandaSetup(request, accountId) {
    const r = await request('GET', `/v3/accounts/${encodeURIComponent(accountId)}/summary`);
    if (signIn(r.status))
        return report('not_accepted');
    const a = obj(obj(r.body).account);
    if (r.status !== 200 || !Object.keys(a).length)
        return report('unknown');
    return report('trading', [...(a.currency !== 'USD' ? ['account_not_usd'] : []), ...(Number(a.marginAvailable) <= 0 ? ['no_buying_power'] : [])]);
}
/** Polymarket CLOB: every L2 credential can trade; a bad key gets 401. Closed-only mode shows only on orders. */
/** @param {BrokerRequest} request */
export async function polymarketSetup(request) {
    const r = await request('GET', '/auth/api-keys');
    if (signIn(r.status))
        return report('not_accepted');
    return r.status === 200 ? report('trading') : report('unknown');
}
/** Hyperliquid: no read-only key. An agent wallet must be approved by the main wallet and not expired (at most 180 days). */
/** @param {(body: { type: string, user: string }) => Promise<BrokerResponse>} info @param {string} user @param {string} signer @param {number} [now] */
export async function hyperliquidSetup(info, user, signer, now = Date.now()) {
    if (user.toLowerCase() === signer.toLowerCase())
        return report('trading');
    const r = await info({ type: 'extraAgents', user });
    if (r.status !== 200 || !Array.isArray(r.body))
        return report('unknown');
    const agent = r.body.map(obj).find(a => String(a.address).toLowerCase() === signer.toLowerCase());
    if (!agent)
        return report('not_accepted');
    const until = Number(agent.validUntil);
    if (!Number.isFinite(until))
        return report('unknown');
    return until <= now ? report('unknown', ['login_expired']) : report('trading');
}
/** MetaTrader 5: account_info() and terminal_info(). An investor (read-only) login has trade_allowed false. */
/** @param {BrokerBody | null | undefined} account @param {BrokerBody | null | undefined} terminal */
export function mt5Setup(account, terminal) {
    if (!account || !terminal)
        return report('unknown');
    const problems = [];
    if (terminal.connected === false)
        problems.push('login_expired');
    if (terminal.trade_allowed === false || account.trade_expert === false)
        problems.push('trading_turned_off');
    if (account.currency && account.currency !== 'USD')
        problems.push('account_not_usd');
    if (typeof account.margin_free === 'number' && account.margin_free <= 0)
        problems.push('no_buying_power');
    return report(account.trade_allowed === false ? 'read_only' : account.trade_allowed === true ? 'trading' : 'unknown', problems);
}
/** Robinhood crypto API: account status (active, deactivated, sell_only). Whether a key may trade is not published. */
/** @param {BrokerRequest} request */
export async function robinhoodCryptoSetup(request) {
    const r = await request('GET', '/api/v1/crypto/trading/accounts/');
    if (signIn(r.status))
        return report('not_accepted');
    if (r.status !== 200)
        return report('unknown');
    const s = String(obj(r.body).status ?? '');
    return report('signed_in', s === 'deactivated' ? ['account_not_active'] : s === 'sell_only' ? ['closing_only'] : []);
}
/** Webull: not-found and permission answers differ by region and only API-placed orders can be cancelled, so only the sign-in is checked. */
/** @param {BrokerRequest} request @param {string} [accountsPath] */
export async function webullSetup(request, accountsPath = '/trading/accounts/list') {
    const r = await request('GET', accountsPath);
    if (signIn(r.status))
        return report('not_accepted');
    return r.status === 200 ? report('signed_in') : report('unknown');
}
/**
 * @param {{ broker?: string, request: BrokerRequest, accountNumber?: string, symbol?: string, pair?: string, accountId?: string | number, accountsPath?: string, info: (body: { type: string, user: string }) => Promise<BrokerResponse>, user?: string, signer?: string, account?: BrokerBody, terminal?: BrokerBody }} t
 */
export async function probeBrokerSetup(t) {
    switch (t.broker) {
        case 'binance': return binanceSetup(t.request);
        case 'coinbase': return coinbaseSetup(t.request);
        case 'bybit': return bybitSetup(t.request);
        case 'okx': return okxSetup(t.request);
        case 'schwab': return schwabSetup(t.request, /** @type {string} */ (t.accountNumber));
        case 'ibkr': return ibkrSetup(t.request);
        case 'polymarket': return polymarketSetup(t.request);
        case 'robinhood': return robinhoodCryptoSetup(t.request);
        case 'bitget': return bitgetSetup(t.request, /** @type {string} */ (t.symbol));
        case 'kraken': return krakenSetup(t.request, /** @type {string} */ (t.pair));
        case 'tastytrade': return tastytradeSetup(t.request, /** @type {string} */ (t.accountNumber));
        case 'tradovate':
        case 'ninjatrader': return tradovateSetup(t.request, /** @type {string | number} */ (t.accountId));
        case 'oanda': return oandaSetup(t.request, /** @type {string} */ (t.accountId));
        case 'webull': return webullSetup(t.request, t.accountsPath);
        case 'hyperliquid': return hyperliquidSetup(t.info, /** @type {string} */ (t.user), /** @type {string} */ (t.signer));
        case 'mt5': return mt5Setup(t.account, t.terminal);
        case undefined:
        default: return report('unknown');
    }
}

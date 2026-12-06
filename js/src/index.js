import { isRecord } from './brands.js';

export { canTrade, classifyAccess, decisionOf, isAllowed, orderIfAllowed, probe, stopsBeforeLink } from './brands.js';

export const DEFAULT_BASE_URL = 'https://trygalore.com/api/sandbox';
export const LIVE_MCP_URL = 'https://connect.trygalore.com/mcp';
export const SITE_MCP_URL = 'https://trygalore.com/mcp';
const DAY_MS = 86_400_000;
export const DISCLOSURE = 'Existing connection. Limit orders only. Broker approvals remain in force. No guaranteed fill or autonomous stop protection.';

export class GaloreError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, field?: string, body?: unknown }} [details]
   */
  constructor(message, { status, code, field, body } = {}) {
    super(message);
    this.name = 'GaloreError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.body = body;
  }
}

const envBaseUrl = () => (typeof process !== 'undefined' && process.env && process.env['GALORE_BASE_URL']) || undefined;

/** JSON that cannot turn NaN or Infinity into null. A null limit is not a limit. @param {unknown} body */
function finiteJson(body) {
  return JSON.stringify(body, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new GaloreError(`${key || 'value'} must be a finite number`);
    return value;
  });
}

export class Galore {
  /** @param {{ baseUrl?: string, timeoutMs?: number, fetch?: typeof fetch }} [options] */
  constructor({ baseUrl, timeoutMs = 15_000, fetch: fetchImpl } = {}) {
    this.baseUrl = (baseUrl || envBaseUrl() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    if (!this.fetch) throw new GaloreError('No fetch available. Use Node.js 18 or later, or pass { fetch }.');
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<unknown>}
   */
  async #request(method, path, body) {
    const encoded = body === undefined ? undefined : finiteJson(body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    /** @type {Response} */
    let response;
    /** @type {string} */
    let text;
    try {
      /** @type {RequestInit} */
      const init = { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, signal: controller.signal };
      if (encoded !== undefined) init.body = encoded;
      response = await this.fetch(this.baseUrl + path, init);
      text = await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : undefined;
      throw new GaloreError(`Could not reach ${this.baseUrl}: ${message}`);
    } finally {
      clearTimeout(timer);
    }
    /** @type {unknown} */
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch {
      if (response.ok) throw new GaloreError(`Expected JSON from ${this.baseUrl}, got: ${text.slice(0, 200)}`);
      payload = { error: { message: text.slice(0, 200) } };
    }
    if (!response.ok) {
      const detail = isRecord(payload) && isRecord(payload['error']) ? payload['error'] : {};
      const rawMessage = detail['message'];
      const message = typeof rawMessage === 'string' ? rawMessage : rawMessage ? String(rawMessage) : '';
      /** @type {{ status: number, code?: string, field?: string, body: unknown }} */
      const details = { status: response.status, body: payload };
      if (detail['code'] !== undefined) details.code = /** @type {string} */ (detail['code']);
      if (detail['field'] !== undefined) details.field = /** @type {string} */ (detail['field']);
      throw new GaloreError(message || `HTTP ${response.status}`, details);
    }
    return payload;
  }

  /** What the practice API is, with a working example. @returns {Promise<Record<string, unknown>>} */
  overview() { return /** @type {Promise<Record<string, unknown>>} */ (this.#request('GET', '')); }

  /** A valid request body { agent, rules, order }. The order is good for one minute. @returns {Promise<{ practice: true, agent: string, rules: import('./galore.js').Rules, order: import('./galore.js').Order }>} */
  exampleRules() { return /** @type {Promise<{ practice: true, agent: string, rules: import('./galore.js').Rules, order: import('./galore.js').Order }>} */ (this.#request('GET', '/example-rules')); }

  /**
   * Check one trade by `agent` (the AI sending it). Resolves to { decision, summary, orderValueUsd, checks, notChecked, practice }.
   * @param {string} agent
   * @param {import('./galore.js').Rules} rules
   * @param {import('./galore.js').Order} order
   * @param {import('./galore.js').Context} [context]
   * @returns {Promise<import('./galore.js').CheckResult>}
   */
  check(agent, rules, order, context) {
    /** @type {{ agent: string, rules: import('./galore.js').Rules, order: import('./galore.js').Order, context?: import('./galore.js').Context }} */
    const body = { agent, rules, order };
    if (context) body.context = context;
    return /** @type {Promise<import('./galore.js').CheckResult>} */ (this.#request('POST', '/check', body));
  }

  /** The OpenAPI 3.1 document. */
  openapi() { return this.#request('GET', '/openapi.json'); }
}

/** @param {unknown} value @param {string} name @returns {import('./brands.js').Usd} */
function usdAmount(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  return /** @type {import('./brands.js').Usd} */ (value);
}

/** @param {unknown} value @param {string} name @returns {import('./brands.js').Quantity} */
function shareQuantity(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  return /** @type {import('./brands.js').Quantity} */ (value);
}

/** @param {unknown} value @param {string} name @returns {import('./brands.js').Price} */
function limitPriceOf(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  return /** @type {import('./brands.js').Price} */ (value);
}

/** @param {unknown} value @param {string} name @returns {import('./brands.js').Usd | undefined} */
function optionalUsd(value, name) {
  if (value === undefined) return undefined;
  return usdAmount(value, name);
}

/**
 * Build rules in the live permissions shape. Live, connectionId comes from galore_connection.
 * @param {{ agents: string[], instruments: string[], maxOrderUsd: number, maxDailyUsd: number, maxQuantity: number, connectionId?: string, maxOrdersPerDay?: number, sides?: Array<'buy' | 'sell'>, timeInForce?: string[], days?: number, confirmAboveUsd?: number, maxPositionUsd?: number }} options
 * @returns {import('./galore.js').Rules}
 */
export function makeRules({ agents, instruments, maxOrderUsd, maxDailyUsd, maxQuantity, connectionId = 'practice-account', maxOrdersPerDay = 10, sides = ['buy', 'sell'], timeInForce = ['day'], days = 30, confirmAboveUsd, maxPositionUsd }) {
  for (const [name, value] of Object.entries({ maxOrdersPerDay, days })) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  }
  const orderLimit = usdAmount(maxOrderUsd, 'maxOrderUsd');
  const dailyLimit = usdAmount(maxDailyUsd, 'maxDailyUsd');
  const quantityLimit = shareQuantity(maxQuantity, 'maxQuantity');
  const confirm = optionalUsd(confirmAboveUsd, 'confirmAboveUsd');
  const position = optionalUsd(maxPositionUsd, 'maxPositionUsd');
  /** @type {import('./galore.js').Rules} */
  const rules = {
    connectionId, agents: [...agents], instruments: [...instruments].map(symbol => symbol.toUpperCase()), sides: [...sides], timeInForce: [...timeInForce],
    maxQuantity: quantityLimit, maxOrderUsd: orderLimit, maxDailySubmittedUsd: dailyLimit, maxOrdersPerDay, maxSnapshotAgeMs: 5000, expiresAt: Date.now() + days * DAY_MS,
    disclosure: DISCLOSURE,
  };
  if (confirm !== undefined) rules.confirmAboveUsd = confirm;
  if (position !== undefined) rules.maxPositionUsd = position;
  return rules;
}

/**
 * Build an order in the live submit_existing_order shape. Keep eventId stable for retries of the same trade.
 * @param {{ instrument: string, side: 'buy' | 'sell', quantity: number, limitPrice: number, eventId?: string, connectionId?: string, timeInForce?: string, validForMs?: number }} options
 * @returns {import('./galore.js').Order}
 */
export function makeOrder({ instrument, side, quantity, limitPrice, eventId, connectionId = 'practice-account', timeInForce = 'day', validForMs = 60_000 }) {
  if (typeof validForMs === 'number' && !Number.isFinite(validForMs)) throw new GaloreError('validForMs must be a finite number');
  const shares = shareQuantity(quantity, 'quantity');
  const limit = limitPriceOf(limitPrice, 'limitPrice');
  const id = eventId || `trade-${Math.random().toString(36).slice(2, 14)}`;
  return { eventId: id, connectionId, instrument: String(instrument).toUpperCase(), side, quantity: shares, limitPrice: limit, orderType: 'limit', timeInForce, validUntil: Date.now() + validForMs };
}

/** @param {string} agent @param {import('./galore.js').Rules} rules @param {import('./galore.js').Order} order @param {import('./galore.js').Context} [context] */
export const check = (agent, rules, order, context) => new Galore().check(agent, rules, order, context);
export const exampleRules = () => new Galore().exampleRules();
export default Galore;

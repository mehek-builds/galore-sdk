// Galore SDK (trygalore.com): check every AI trade against a person's rules before it reaches the brokerage.
// Talks to the hosted practice API (no key, no account, nothing saved). Real trades use the live MCP connector at
// https://connect.trygalore.com/mcp with the same rule and order fields.

export const DEFAULT_BASE_URL = 'https://trygalore.com/api/sandbox';
export const LIVE_MCP_URL = 'https://connect.trygalore.com/mcp';
export const SITE_MCP_URL = 'https://trygalore.com/mcp';
const DAY_MS = 86_400_000;
export const DISCLOSURE = 'Existing connection. Limit orders only. Broker approvals remain in force. No guaranteed fill or autonomous stop protection.';

export class GaloreError extends Error {
  constructor(message, { status, code, field, body } = {}) {
    super(message);
    this.name = 'GaloreError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.body = body;
  }
}

const envBaseUrl = () => (typeof process !== 'undefined' && process.env && process.env.GALORE_BASE_URL) || undefined;

/** JSON that cannot turn NaN or Infinity into null. A null limit is not a limit. */
function finiteJson(body) {
  return JSON.stringify(body, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new GaloreError(`${key || 'value'} must be a finite number`);
    return value;
  });
}

export class Galore {
  constructor({ baseUrl, timeoutMs = 15_000, fetch: fetchImpl } = {}) {
    this.baseUrl = (baseUrl || envBaseUrl() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    if (!this.fetch) throw new GaloreError('No fetch available. Use Node.js 18 or later, or pass { fetch }.');
  }

  async #request(method, path, body) {
    const encoded = body === undefined ? undefined : finiteJson(body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    let text;
    try {
      response = await this.fetch(this.baseUrl + path, {
        method,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: encoded,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      throw new GaloreError(`Could not reach ${this.baseUrl}: ${error.message}`);
    } finally {
      clearTimeout(timer);
    }
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch {
      if (response.ok) throw new GaloreError(`Expected JSON from ${this.baseUrl}, got: ${text.slice(0, 200)}`);
      payload = { error: { message: text.slice(0, 200) } };
    }
    if (!response.ok) {
      const detail = payload?.error ?? {};
      throw new GaloreError(detail.message || `HTTP ${response.status}`, { status: response.status, code: detail.code, field: detail.field, body: payload });
    }
    return payload;
  }

  /** What the practice API is, with a working example. */
  overview() { return this.#request('GET', ''); }

  /** A valid request body { agent, rules, order }. The order is good for one minute. */
  exampleRules() { return this.#request('GET', '/example-rules'); }

  /** Check one trade by `agent` (the AI sending it). Resolves to { decision, summary, orderValueUsd, checks, notChecked, practice }. */
  check(agent, rules, order, context) {
    const body = { agent, rules, order };
    if (context) body.context = context;
    return this.#request('POST', '/check', body);
  }

  /** The OpenAPI 3.1 document. */
  openapi() { return this.#request('GET', '/openapi.json'); }
}

/** Build rules in the live permissions shape. Live, connectionId comes from galore_connection. */
export function makeRules({ agents, instruments, maxOrderUsd, maxDailyUsd, maxQuantity, connectionId = 'practice-account', maxOrdersPerDay = 10, sides = ['buy', 'sell'], timeInForce = ['day'], days = 30, confirmAboveUsd, maxPositionUsd }) {
  for (const [name, value] of Object.entries({ maxOrderUsd, maxDailyUsd, maxQuantity, maxOrdersPerDay, days, confirmAboveUsd, maxPositionUsd })) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  }
  const rules = {
    connectionId, agents: [...agents], instruments: [...instruments].map(symbol => symbol.toUpperCase()), sides: [...sides], timeInForce: [...timeInForce],
    maxQuantity, maxOrderUsd, maxDailySubmittedUsd: maxDailyUsd, maxOrdersPerDay, maxSnapshotAgeMs: 5000, expiresAt: Date.now() + days * DAY_MS,
    disclosure: DISCLOSURE,
  };
  if (confirmAboveUsd !== undefined) rules.confirmAboveUsd = confirmAboveUsd;
  if (maxPositionUsd !== undefined) rules.maxPositionUsd = maxPositionUsd;
  return rules;
}

/** Build an order in the live submit_existing_order shape. Keep eventId stable for retries of the same trade. */
export function makeOrder({ instrument, side, quantity, limitPrice, eventId, connectionId = 'practice-account', timeInForce = 'day', validForMs = 60_000 }) {
  for (const [name, value] of Object.entries({ quantity, limitPrice, validForMs })) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new GaloreError(`${name} must be a finite number`);
  }
  const id = eventId || `trade-${Math.random().toString(36).slice(2, 14)}`;
  return { eventId: id, connectionId, instrument: String(instrument).toUpperCase(), side, quantity, limitPrice, orderType: 'limit', timeInForce, validUntil: Date.now() + validForMs };
}

export const check = (agent, rules, order, context) => new Galore().check(agent, rules, order, context);
export const exampleRules = () => new Galore().exampleRules();
export default Galore;

// Galore SDK (trygalore.com): check every AI trade against a person's rules before it reaches the brokerage.
// Talks to the hosted practice API (no key, no account, nothing saved). Real trades use the live MCP connector at
// https://connect.trygalore.com/mcp with the same rule and order fields.

export const DEFAULT_BASE_URL = 'https://trygalore.com/api/sandbox';
export const LIVE_MCP_URL = 'https://connect.trygalore.com/mcp';
export const SITE_MCP_URL = 'https://trygalore.com/mcp';
const DAY_MS = 86_400_000;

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

export class Galore {
  constructor({ baseUrl, timeoutMs = 15_000, fetch: fetchImpl } = {}) {
    this.baseUrl = (baseUrl || envBaseUrl() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    if (!this.fetch) throw new GaloreError('No fetch available. Use Node.js 18 or later, or pass { fetch }.');
  }

  async #request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetch(this.baseUrl + path, {
        method,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new GaloreError(`Could not reach ${this.baseUrl}: ${error.message}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = { error: { message: text } }; }
    if (!response.ok) {
      const detail = payload?.error ?? {};
      throw new GaloreError(detail.message || `HTTP ${response.status}`, { status: response.status, code: detail.code, field: detail.field, body: payload });
    }
    return payload;
  }

  /** What the practice API is, with a working example. */
  overview() { return this.#request('GET', ''); }

  /** A valid { rules, order } pair to start from. The rules expire in 30 days. */
  exampleRules() { return this.#request('GET', '/example-rules'); }

  /** Check one trade. Resolves to { decision, summary, orderValueUsd, checks, practice }. */
  check(rules, order, context) {
    const body = { rules, order };
    if (context) body.context = context;
    return this.#request('POST', '/check', body);
  }

  /** The OpenAPI 3.1 document. */
  openapi() { return this.#request('GET', '/openapi.json'); }
}

/** Build rules with the live connector's field names. */
export function makeRules({ agents, instruments, maxOrderUsd, maxDailyUsd, maxQuantity, maxOrdersPerDay = 10, sides = ['buy', 'sell'], timeInForce = ['day'], days = 30, confirmAboveUsd, maxPositionUsd }) {
  const rules = {
    agents: [...agents], instruments: [...instruments].map(symbol => symbol.toUpperCase()), sides: [...sides], timeInForce: [...timeInForce],
    maxQuantity, maxOrderUsd, maxDailySubmittedUsd: maxDailyUsd, maxOrdersPerDay, expiresAt: Date.now() + days * DAY_MS,
  };
  if (confirmAboveUsd !== undefined) rules.confirmAboveUsd = confirmAboveUsd;
  if (maxPositionUsd !== undefined) rules.maxPositionUsd = maxPositionUsd;
  return rules;
}

export const check = (rules, order, context) => new Galore().check(rules, order, context);
export const exampleRules = () => new Galore().exampleRules();
export default Galore;

// Shared plumbing for the sample bots. Keys come from the bot's own environment and never leave this process:
// Galore only ever sees the setup check's answer (can trade, read only, not accepted, or unclear).
import https from 'node:https';

/** A required setting from the bot's environment. */
export function env(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Set ${name} in your bot's environment.`);
  return v;
}

/**
 * The bot's own signed request, in the shape Galore's setup check expects: it returns every answer (2xx or not) as
 * { status, body } and throws only when the broker can't be reached. `sign` gets the request and returns its headers
 * and exact body text, so what is signed is exactly what is sent.
 */
/** The timeout, or the timeout plus a cancel signal (a revoked key). */
export function withTimeout(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export function makeRequest({ base, sign, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  return async (method, path, opts = {}) => {
    const query = opts.query ? new URLSearchParams(opts.query).toString() : '';
    const signed = await sign({ method, path, query, body: opts.body });
    const url = base + path + (signed.query ?? query ? `?${signed.query ?? query}` : '');
    const res = await fetchImpl(url, { method, headers: signed.headers, body: signed.body, signal: withTimeout(timeoutMs, opts.signal), redirect: 'error' });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  };
}

/**
 * fetch for a gateway on this computer that uses a self-signed certificate (Interactive Brokers' Client Portal
 * gateway). Refuses any host other than this computer, so certificate checks are never skipped on the internet.
 */
export function localGatewayFetch(url, init = {}) {
  const u = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return Promise.reject(new Error('localGatewayFetch only talks to this computer.'));
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method: init.method, headers: init.headers, rejectUnauthorized: false, signal: init.signal }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode ?? 0, text: async () => text }); });
    });
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** The toolkit `galore bot` passes in. */
export function requireToolkit(galore) {
  if (typeof galore?.probeBrokerSetup !== 'function') throw new Error('Start this module with: npx -y galore-sdk bot <this file>');
  return galore;
}

/** Paper or live, from GALORE_BOT_ENV (paper unless set to live), for brokers whose paper and live hosts differ. */
export const environment = () => (process.env.GALORE_BOT_ENV === 'live' ? 'live' : 'paper');
/**
 * For brokers these samples reach only at their real-money host: always live, so Galore's live-trading switch
 * applies. Refuses GALORE_BOT_ENV=paper, which would label a real account as paper.
 */
export function liveOnly(venue) {
  if (process.env.GALORE_BOT_ENV === 'paper') throw new Error(`This ${venue} sample talks to your real ${venue} account, so it can't be marked paper. Remove GALORE_BOT_ENV=paper.`);
  return 'live';
}
/** Required, never guessed: for brokers where the same host serves both paper and real accounts. */
export function declaredEnvironment(venue) {
  const v = process.env.GALORE_BOT_ENV;
  if (v !== 'live' && v !== 'paper') throw new Error(`Set GALORE_BOT_ENV to live or paper for your ${venue} account.`);
  return v;
}
/** A base URL from the bot's settings, only if it is one of the broker's own hosts. */
export function knownHost(value, hosts, name) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || !hosts.includes(u.hostname)) throw new Error(`${name} must be one of ${hosts.map(h => `https://${h}`).join(', ')}.`);
  return u.origin;
}

// Fractional quantities are always allowed, for every asset type. Galore never refuses an order because its quantity
// isn't a whole number: a brokerage that can't split a share or contract refuses the order itself, and its own message
// is passed back. A quantity only has to be above zero, finite, and at most nine decimals.
export const QUANTITY_STEP = 0.000000001;
const QUANTITY_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/;

/** A quantity, whole or fractional, as plain decimal text (never exponent notation), or null if it isn't one. */
export function quantityText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0) || value >= 1e15) return null;
  const text = value.toFixed(9);
  if (Math.abs(Number(text) - value) > Math.max(1e-12, 4 * Number.EPSILON * value)) return null;
  const plain = text.replace(/\.?0+$/, '');
  return Number(plain) > 0 ? plain : null;
}
/** The quantity for an order, or a refusal that says why. Never a refusal for being fractional. */
export function orderQuantity(value, venue) {
  const text = quantityText(value);
  if (text === null) throw new Error(`The quantity ${value} isn't a number above zero with at most nine decimals. No order was sent to ${venue}.`);
  return text;
}
/** True for quantity text as orderQuantity writes it. */
export const isQuantityText = t => typeof t === 'string' && QUANTITY_TEXT.test(t) && Number(t) > 0 && Number(t) < 1e15;
/** True for a number that orderQuantity writes back unchanged. */
export const isQuantityNumber = n => typeof n === 'number' && quantityText(n) !== null && Number(quantityText(n)) === n;

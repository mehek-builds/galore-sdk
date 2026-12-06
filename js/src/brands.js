/**
 * Money, origin, and permission types. A branded value is still a number or a
 * string at runtime. The brand is applied only after the check that makes it true.
 */

/** @typedef {number & { readonly __brand: 'Usd' }} Usd */
/** @typedef {number & { readonly __brand: 'Quantity' }} Quantity */
/** @typedef {number & { readonly __brand: 'Price' }} Price */
/** @typedef {string & { readonly __brand: 'Origin' }} Origin */
/** @typedef {string & { readonly __brand: 'ApiKey' }} ApiKey */

/** @typedef {'allowed'} AllowedKind */
/** @typedef {'stopped' | 'held' | 'needs_person'} BlockedKind */
/** @typedef {AllowedKind | BlockedKind} DecisionKind */

/**
 * @typedef {{ readonly kind: 'allowed' }} AllowedDecision
 * @typedef {{ readonly kind: BlockedKind }} BlockedDecision
 * @typedef {AllowedDecision | BlockedDecision} CheckDecision
 */

/** @typedef {'trading' | 'read_only' | 'not_accepted' | 'signed_in' | 'unknown'} WriteAccess */

/**
 * @typedef {{ readonly writeAccess: 'trading', readonly problems: readonly string[] }} TradingProbe
 * @typedef {{ readonly writeAccess: 'read_only', readonly problems: readonly string[] }} ReadOnlyProbe
 * @typedef {{ readonly writeAccess: 'not_accepted', readonly problems: readonly string[] }} NotAcceptedProbe
 * @typedef {{ readonly writeAccess: 'signed_in', readonly problems: readonly string[] }} SignedInProbe
 * @typedef {{ readonly writeAccess: 'unknown', readonly problems: readonly string[] }} UnknownProbe
 * @typedef {TradingProbe | ReadOnlyProbe | NotAcceptedProbe | SignedInProbe | UnknownProbe} Probe
 */

/**
 * A request from /v1/bot/next. `decision` and `rulesHash` are untrusted until
 * decisionOf and a fresh rules read agree. This object is not an AllowedDecision.
 * @typedef {{ method?: unknown, id?: unknown, args?: unknown, decision?: unknown, rulesHash?: unknown }} BotAsk
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {number} value @param {string} name @returns {Usd} */
export function usd(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return /** @type {Usd} */ (value);
}

/** @param {number} value @param {string} name @returns {Quantity} */
export function quantity(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return /** @type {Quantity} */ (value);
}

/** @param {number} value @param {string} name @returns {Price} */
export function price(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return /** @type {Price} */ (value);
}

/** @param {string} value @returns {Origin} */
export function originBrand(value) {
  return /** @type {Origin} */ (value);
}

/** @param {string} value @returns {ApiKey} */
export function apiKeyBrand(value) {
  return /** @type {ApiKey} */ (value);
}

/**
 * The string on a practice check result, as a decision object.
 * Anything else is not a decision: it is not treated as allowed.
 * @param {unknown} value
 * @returns {CheckDecision | null}
 */
export function decisionOf(value) {
  if (value === 'allowed') return { kind: 'allowed' };
  if (value === 'stopped' || value === 'held' || value === 'needs_person') return { kind: value };
  return null;
}

/** @param {CheckDecision | null} decision @returns {decision is AllowedDecision} */
export function isAllowed(decision) {
  return decision !== null && decision.kind === 'allowed';
}

/**
 * The only function that runs `send`. The argument is an allowed decision, not a
 * BotAsk and not a stopped, held, or needs_person decision.
 * @template T
 * @param {AllowedDecision} decision
 * @param {() => T} send
 * @returns {T}
 */
export function orderIfAllowed(decision, send) {
  if (!isAllowed(decision)) throw new Error('This check did not allow the trade.');
  return send();
}

/**
 * A probe string the broker modules actually return. Any other string is unknown,
 * which is not trading.
 * @param {unknown} value
 * @returns {WriteAccess}
 */
export function classifyAccess(value) {
  switch (value) {
    case 'trading':
    case 'read_only':
    case 'not_accepted':
    case 'signed_in':
    case 'unknown':
      return value;
    default:
      return 'unknown';
  }
}

/** @param {WriteAccess} writeAccess @param {readonly string[]} [problems] @returns {Probe} */
export function probe(writeAccess, problems = []) {
  const list = [...new Set(problems)];
  switch (writeAccess) {
    case 'trading':
      return { writeAccess, problems: list };
    case 'read_only':
      return { writeAccess, problems: list };
    case 'not_accepted':
      return { writeAccess, problems: list };
    case 'signed_in':
      return { writeAccess, problems: list };
    case 'unknown':
      return { writeAccess, problems: list };
  }
}

/** Trading is the only access that this predicate accepts. signed_in and unknown are not trading. @param {Probe} result @returns {result is TradingProbe} */
export function canTrade(result) {
  return result.writeAccess === 'trading';
}

/** read_only and not_accepted stop before the bot links. signed_in and unknown do not. @param {Probe} result */
export function stopsBeforeLink(result) {
  return result.writeAccess === 'read_only' || result.writeAccess === 'not_accepted';
}

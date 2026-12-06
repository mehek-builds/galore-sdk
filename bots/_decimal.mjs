const DECIMAL = /^\d+(\.\d+)?$/;

export const STABLECOINS = ['USDT', 'USDC'];

/** Decimal places of a step as the venue writes it (0.00100000 has three), never a rounded log. @param {string | number} text @returns {number} */
export const placesOf = text => (DECIMAL.test(String(text)) ? (String(text).split('.')[1] ?? '').replace(/0+$/, '').length : NaN);

/** @param {number} a @param {number} b */
export const amountsClose = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

/** A number as the exact decimal string a venue takes, only if it is a whole number of steps. @param {number} value @param {string | number} step @param {string} what @param {string} venue */
export function onStep(value, step, what, venue) {
  const places = placesOf(step);
  if (!Number.isFinite(places) || !(Number(step) > 0)) throw new Error(`${venue} didn't give a usable step for the ${what}. No order was sent.`);
  const text = value.toFixed(places);
  /** @param {string | number} t */
  const scaled = t => { const [w, f = ''] = String(t).split('.'); return BigInt((w ?? '') + f.padEnd(places, '0').slice(0, places)); };
  if (Math.abs(Number(text) - value) > 1e-12 * Math.max(1, Math.abs(value)) || scaled(text) % scaled(step) !== 0n) throw new Error(`The ${what} ${value} isn't on ${venue}'s step of ${step} for this pair. No order was sent.`);
  return text;
}

/** @param {number} value @param {string | number} stepText @param {string} what @param {string} venue */
export function unitsOnStep(value, stepText, what, venue) {
  const places = placesOf(stepText), step = Number(stepText);
  if (!Number.isFinite(places) || !(step > 0)) throw new Error(`${venue} didn't give a usable step for the ${what}. No order was sent.`);
  const units = Math.round(value / step);
  if (!Number.isSafeInteger(units) || units <= 0 || Math.abs(value / step - units) > 1e-7) throw new Error(`The ${what} ${value} isn't in ${venue}'s steps of ${stepText}. No order was sent.`);
  const digits = (BigInt(units) * BigInt(Math.round(step * 10 ** places))).toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
}

/** a / b for two decimal strings, computed exactly and rounded half up to `places` decimals. NaN if either isn't a plain decimal. @param {string | number} a @param {string | number} b @param {number} places */
export function exactRatio(a, b, places) {
  /** @param {string | number} t @returns {[bigint, number] | null} */
  const dec = t => { const s = String(t); if (!DECIMAL.test(s)) return null; const [w, f = ''] = s.split('.'); return [BigInt((w ?? '') + f), f.length]; };
  const x = dec(a), y = dec(b);
  if (!x || !y || y[0] === 0n || !Number.isInteger(places) || places < 0) return NaN;
  const n = x[0] * 10n ** BigInt(y[1] + places), d = y[0] * 10n ** BigInt(x[1]);
  const q = ((n * 2n + d) / (2n * d)).toString().padStart(places + 1, '0');
  return Number(places ? `${q.slice(0, q.length - places)}.${q.slice(q.length - places)}` : q);
}

/** @param {{ quantity: number, limitPrice: number, side: string }} intent @param {number} done @param {number | null} average */
export function settleFill(intent, done, average) {
  const filledQuantity = amountsClose(done, intent.quantity) ? intent.quantity : done;
  if (average === null || !Number.isFinite(average)) return { filledQuantity, averageFillPrice: null };
  const over = intent.side === 'buy' ? average - intent.limitPrice : intent.limitPrice - average;
  return { filledQuantity, averageFillPrice: over > 0 && over <= 1e-9 * intent.limitPrice ? intent.limitPrice : average };
}

/** @param {string | null | undefined} value @param {string} name */
export function dollarQuotesFrom(value, name) {
  const list = (value ?? '').split(',').map((/** @type {string} */ s) => s.trim()).filter(Boolean);
  for (const coin of list) if (!STABLECOINS.includes(coin)) throw new Error(`${name} takes ${STABLECOINS.join(' or ')}, not ${coin}.`);
  return ['USD', ...new Set(list)];
}

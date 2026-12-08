// Guided setup for a bot's broker settings: says where to find each one, asks for it, and saves it on this computer
// (mode 600, next to the Galore key). Nothing here is sent to Galore.
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { GUIDES } from './guides.js';
import { LOGOS } from './logos.js';

/** @param {string} broker @param {NodeJS.ProcessEnv} [env] */
export const settingsFile = (broker, env = process.env) => join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'galore', 'bots', `${broker}.json`);
/** @param {string} broker @param {NodeJS.ProcessEnv} [env] @returns {{ values?: Record<string, string> }} */
export function savedSettings(broker, env = process.env) { try { return JSON.parse(readFileSync(settingsFile(broker, env), 'utf8')); } catch { return {}; } }

/** @param {import('./guides.js').Setting | undefined} setting @returns {setting is import('./guides.js').AskedSetting} */
function isAsked(setting) {
  return !!setting && !('auto' in setting && setting.auto);
}

/** Saved settings fill in the environment and replace stale values in it. */
/** @param {string} broker @param {NodeJS.ProcessEnv} [env] @param {NodeJS.ProcessEnv} [target] */
export function applySettings(broker, env = process.env, target = process.env) {
  const saved = savedSettings(broker, env);
  // Saved answers win: an old `export` from earlier instructions must not shadow what setup just saved.
  const shortLived = new Set(Object.entries(GUIDES[broker]?.settings ?? {}).filter(([, d]) => d.shortLived).map(([k]) => k));
  // Except short-lived tokens, which people refresh with a new export.
  for (const [k, v] of Object.entries(saved.values ?? {})) if (typeof v === 'string' && v && !(shortLived.has(k) && target[k])) target[k] = v;
  return saved;
}

/** @param {string} broker @param {NodeJS.ProcessEnv} env @param {Record<string, string>} values */
function save(broker, env, values) {
  const file = settingsFile(broker, env), prior = savedSettings(broker, env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(file), 0o700); } catch { /* the file itself is 600 */ }
  const temp = join(dirname(file), `.${broker}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, JSON.stringify({ values: { ...(prior.values ?? {}), ...values }, saved_at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
  return file;
}

/**
 * Terminal questions. Secrets are read in raw mode and never drawn: each character shows as a padlock instead. `multiline`
 * keeps reading pasted lines until a line with -----END, for keys that come as a PEM block.
 */
/** @param {NodeJS.ReadStream} [input] @param {NodeJS.WriteStream} [output] */
export function terminalAsk(input = process.stdin, output = process.stdout) {
  return (/** @type {string} */ question, secret = false, multiline = false) => new Promise((resolve, reject) => {
    if (!secret || !input.isTTY || typeof input.setRawMode !== 'function') {
      const rl = createInterface({ input, output, terminal: true });
      /** @type {string[]} */
      const lines = [];
      if (!multiline) return rl.question(question, a => { rl.close(); resolve(a.trim()); });
      output.write(question);
      rl.on('line', (/** @type {string} */ l) => { lines.push(l); if (/-----END/.test(l) || (lines.length === 1 && !/-----BEGIN/.test(l))) { rl.close(); resolve(lines.join('\n').trim()); } });
      return;
    }
    // One padlock per character, redrawn on one line. The letters themselves are never drawn: a terminal log keeps
    // everything written to it. Past the line's width, the padlocks stop and a count follows.
    const prompt = question + (multiline ? '(paste it, then press Enter) ' : '');
    const plain = process.platform === 'win32' && !process.env['WT_SESSION'];
    const glyph = plain ? '*' : '\u{1F512}', glyphCols = plain ? 1 : 2;
    let value = '', prev = '', escape = false, drawn = -1;
    const draw = () => {
      const n = [...value.replace(/\n/g, '')].length;
      if (n === drawn) return;
      drawn = n;
      const room = Math.max(4, Math.floor(((output.columns || 80) - prompt.length - 8) / glyphCols));
      output.write('\r\u001b[K' + prompt + (n ? glyph.repeat(Math.min(n, room)) + (n > room ? ` ${n}` : '') : '(hidden) '));
    };
    draw();
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    /** @param {Error} [err] */
    const done = (err) => { input.setRawMode(false); input.pause(); input.off('data', onData); output.write('\n'); err ? reject(err) : resolve(value.trim()); };
    /** @param {string} chunk */
    const onData = chunk => {
      for (const ch of chunk) {
        const last = prev; prev = ch;
        // Arrow keys and other escape sequences are not part of the answer.
        if (escape) { if (/[A-Za-z~]/.test(ch)) escape = false; continue; }
        if (ch === '\u001b') { escape = true; continue; }
        if (ch === '\n' && last === '\r') continue;   // a Windows line break is one break
        if (ch === '\u0003') return done(new Error('Stopped.'));
        if (ch === '\r' || ch === '\n') {
          if (multiline && /-----BEGIN/.test(value) && !/-----END[^\n]*-----/.test(value)) { value += '\n'; continue; }
          draw();
          return done();
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
      draw();
    };
    input.on('data', onData);
  });
}

/** The where-to-find-it text, for when nobody can answer questions (no terminal). */
/** @param {string} broker @param {string[]} missing */
export function guideText(broker, missing) {
  const g = GUIDES[broker];
  if (!g) return '';
  return [`How to get your ${g.name} settings (${g.where}):`, ...g.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...missing.filter(n => isAsked(g.settings[n])).map(n => { const setting = g.settings[n]; return isAsked(setting) ? `  ${setting.label}: ${setting.where}` : ''; }), ...(g.note ? [`Note: ${g.note}`] : [])].join('\n');
}

/**
 * Walks the person through every missing setting: the steps first, then one question per setting with a line on
 * where it is. Settings a guide marks as `auto` are fetched by the guide's sign-in instead of asked for.
 */
/**
 * @param {{ broker: string, missing: string[], ask: import('./guides.js').Ask, out: (line: string) => void, browser?: (url: string) => void, fetchImpl?: typeof fetch, env?: NodeJS.ProcessEnv }} options
 */
export async function guidedSetup({ broker, missing, ask, out, browser, fetchImpl = fetch, env = process.env }) {
  const g = GUIDES[broker];
  if (!g) throw new Error(`No guide for ${broker}.`);
  const asked = missing.filter(n => isAsked(g.settings[n]));
  // The keys page shows the how-to as its own steps; sign-in messages go on the page and to the output.
  ask.guide?.({ name: g.name, where: g.where, steps: g.steps, note: g.note ?? '', logo: LOGOS[broker] ?? '' });
  const show = ask.show;
  /** @type {(line: string) => void} */
  const both = show ? s => { out(s); show(s); } : out;
  if (asked.length) {
    out(`\nLet's set up ${g.name}. Your answers stay on this computer.\n`);
    out(`Open ${g.where}`);
    g.steps.forEach((s, i) => out(`  ${i + 1}. ${s}`));
    if (g.note) out(`Note: ${g.note}`);
    out('');
  } else both(`Signing in to ${g.name} again. Your keys are already saved.`);
  /** @type {Record<string, string>} */
  const values = {};
  for (const [i, name] of asked.entries()) {
    const s = g.settings[name];
    if (!isAsked(s)) continue;
    out(s.where);
    let v = '';
    while (!v) v = await ask(`${s.label}: `, Boolean(s.secret), Boolean(s.multiline), { hint: s.where, n: i + 1, total: asked.length, label: s.label });
    values[name] = v;
    process.env[name] = v;
  }
  if (g.signIn) {
    /** @type {{ values: Record<string, string | undefined>, ask: import('./guides.js').Ask, out: (line: string) => void, fetchImpl: typeof fetch, missing: string[], browser?: (url: string) => void }} */
    const signInArgs = { values: { ...savedSettings(broker, env).values, ...values }, ask, out: both, fetchImpl, missing };
    if (browser) signInArgs.browser = browser;
    Object.assign(values, await g.signIn(signInArgs));
  }
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
  const file = save(broker, env, values);
  out(`\nSaved to ${file} (only you can read it).`);
}

// Guided setup for a bot's broker settings: says where to find each one, asks for it, and saves it on this computer
// (mode 600, next to the Galore key). Nothing here is sent to Galore.
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { GUIDES } from './guides.js';
import { LOGOS } from './logos.js';

export const settingsFile = (broker, env = process.env) => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'galore', 'bots', `${broker}.json`);
export function savedSettings(broker, env = process.env) { try { return JSON.parse(readFileSync(settingsFile(broker, env), 'utf8')); } catch { return {}; } }

/** Saved settings fill in the environment and replace stale values in it. */
export function applySettings(broker, env = process.env, target = process.env) {
  const saved = savedSettings(broker, env);
  // Saved answers win: an old `export` from earlier instructions must not shadow what setup just saved.
  const shortLived = new Set(Object.entries(GUIDES[broker]?.settings ?? {}).filter(([, d]) => d.shortLived).map(([k]) => k));
  // Except short-lived tokens, which people refresh with a new export.
  for (const [k, v] of Object.entries(saved.values ?? {})) if (typeof v === 'string' && v && !(shortLived.has(k) && target[k])) target[k] = v;
  return saved;
}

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
 * Terminal questions. Secrets are read in raw mode and never drawn, so a backspace can't redraw them. `multiline`
 * keeps reading pasted lines until a line with -----END, for keys that come as a PEM block.
 */
export function terminalAsk(input = process.stdin, output = process.stdout) {
  return (question, secret = false, multiline = false) => new Promise((resolve, reject) => {
    if (!secret || !input.isTTY || typeof input.setRawMode !== 'function') {
      const rl = createInterface({ input, output, terminal: true }), lines = [];
      if (!multiline) return rl.question(question, a => { rl.close(); resolve(a.trim()); });
      output.write(question);
      rl.on('line', l => { lines.push(l); if (/-----END/.test(l) || (lines.length === 1 && !/-----BEGIN/.test(l))) { rl.close(); resolve(lines.join('\n').trim()); } });
      return;
    }
    output.write(question + (multiline ? '(paste it, then press Enter) ' : '') + '(hidden) ');
    let value = '', prev = '', escape = false;
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    const done = (err) => { input.setRawMode(false); input.pause(); input.off('data', onData); output.write('\n'); err ? reject(err) : resolve(value.trim()); };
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
          return done();
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    input.on('data', onData);
  });
}

/** The where-to-find-it text, for when nobody can answer questions (no terminal). */
export function guideText(broker, missing) {
  const g = GUIDES[broker];
  if (!g) return '';
  return [`How to get your ${g.name} settings (${g.where}):`, ...g.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...missing.filter(n => g.settings[n] && !g.settings[n].auto).map(n => `  ${g.settings[n].label}: ${g.settings[n].where}`), ...(g.note ? [`Note: ${g.note}`] : [])].join('\n');
}

/**
 * Walks the person through every missing setting: the steps first, then one question per setting with a line on
 * where it is. Settings a guide marks as `auto` are fetched by the guide's sign-in instead of asked for.
 */
export async function guidedSetup({ broker, missing, ask, out, browser, fetchImpl = fetch, env = process.env }) {
  const g = GUIDES[broker];
  if (!g) throw new Error(`No guide for ${broker}.`);
  const asked = missing.filter(n => g.settings[n] && !g.settings[n].auto);
  // The keys page shows the how-to as its own steps; sign-in messages go on the page and to the output.
  ask.guide?.({ name: g.name, where: g.where, steps: g.steps, note: g.note ?? '', logo: LOGOS[broker] ?? '' });
  const both = ask.show ? s => { out(s); ask.show(s); } : out;
  if (asked.length) {
    out(`\nLet's set up ${g.name}. Your answers stay on this computer.\n`);
    out(`Open ${g.where}`);
    g.steps.forEach((s, i) => out(`  ${i + 1}. ${s}`));
    if (g.note) out(`Note: ${g.note}`);
    out('');
  } else both(`Signing in to ${g.name} again. Your keys are already saved.`);
  const values = {};
  for (const [i, name] of asked.entries()) {
    const s = g.settings[name];
    out(s.where);
    let v = '';
    while (!v) v = await ask(`${s.label}: `, Boolean(s.secret), Boolean(s.multiline), { hint: s.where, n: i + 1, total: asked.length, label: s.label });
    values[name] = v;
    process.env[name] = v;
  }
  if (g.signIn) Object.assign(values, await g.signIn({ values: { ...savedSettings(broker, env).values, ...values }, ask, out: both, browser, fetchImpl, missing }));
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
  const file = save(broker, env, values);
  out(`\nSaved to ${file} (only you can read it).`);
}

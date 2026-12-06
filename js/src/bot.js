import { readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probeBrokerSetup } from './bot/broker-probes.js';
import { CliError, apiKey, request, run as runLive, openBrowser } from './live.js';
import { applySettings, guidedSetup, guideText, terminalAsk, savedSettings } from './bot/setup.js';
import { GUIDES } from './bot/guides.js';
import { pageAsk } from './bot/page.js';
import { canTrade, classifyAccess, isRecord, probe, stopsBeforeLink } from './brands.js';

export const BOT_HELP = `Link your trading bot to Galore. Your broker keys stay on this computer.
  galore bot check <file>   Set up and check your broker key. Nothing is sent.
  galore bot <file>         Link the bot and keep it linked (Ctrl+C stops)
  galore bot setup <file>   Enter your broker settings again (for example after a new key)

<module> is your bot's Galore module, for example a copy of one of the samples:
https://github.com/mehek-builds/galore-sdk/tree/main/bots`;

const METHODS = ['snapshot', 'compile', 'inspect', 'review', 'submit', 'lookup', 'holdings', 'prices', 'setupCheck'];
const REQUIRED = METHODS.slice(0, 6);
const WORDS = { trading: 'can trade', signed_in: 'signed in (the broker does not say if this key can trade)', read_only: 'can only read. Make a key that can trade.', not_accepted: 'was not accepted. Check the key.', unknown: 'did not give a clear answer' };
/** @param {number} ms */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** @param {unknown} e */
const short = e => (e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 300) ?? '';

export const SAMPLES_URL = 'https://github.com/mehek-builds/galore-sdk/tree/main/bots';
const RAW = 'https://raw.githubusercontent.com/mehek-builds/galore-sdk/main/bots/';
export const SAMPLE_FILES = ['binance', 'bitget', 'bybit', 'coinbase', 'hyperliquid', 'ibkr', 'kraken', 'mt5', 'oanda', 'okx', 'polymarket', 'robinhood-crypto', 'schwab', 'tastytrade', 'tradovate', 'webull'].map(n => `${n}.mjs`);

/** @param {string} path @param {{ fetchImpl?: typeof fetch, out?: (line: string) => void }} [options] */
async function fetchSample(path, { fetchImpl = fetch, out = () => {} } = {}) {
  const name = basename(path), folder = dirname(resolve(path));
  if (!SAMPLE_FILES.includes(name)) throw new CliError(`There is no ${name} in this folder. Ask your AI to write it from Galore's samples: ${SAMPLES_URL}`);
  for (const f of [name, '_shared.mjs', '_token.mjs']) {
    const target = join(folder, f);
    if (existsSync(target)) continue;
    const res = await fetchImpl(RAW + f, { redirect: 'error' });
    if (!res.ok) throw new CliError(`Couldn't download Galore's ${f} (HTTP ${res.status}). Get it from ${SAMPLES_URL}`);
    writeFileSync(target, await res.text(), { flag: 'wx' });
  }
  out(`Saved Galore's ${name} in ${folder}`);
}

/** @param {string} path */
const brokerOf = path => basename(path).replace(/\.mjs$/, '');
/** @param {string} file @param {string[]} missing */
const notReady = (file, missing) => {
  const guide = GUIDES[brokerOf(file)];
  return [guide ? `${guide.name} needs a few settings first.` : `${basename(file)} needs these settings: ${missing.join(', ')}.`,
  guideText(brokerOf(file), missing) || `What each one is: ${SAMPLES_URL}`, `Run this in a terminal and it will ask for each one.`].join('\n');
};

/** @param {string} text @param {NodeJS.ProcessEnv} [environment] */
export function settingsNeeded(text, environment = process.env) {
  /** @type {string[]} */
  const found = [];
  for (const match of text.matchAll(/\benv\(\s*'([A-Z][A-Z0-9_]*)'\s*\)/g)) {
    const name = match[1];
    if (name !== undefined) found.push(name);
  }
  const names = [...new Set(found)];
  return { names, missing: names.filter(n => !environment[n]) };
}

/** @param {string} path @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, out?: (line: string) => void }} [opts] */
export async function loadBot(path, opts = {}) {
  const file = realpathSync(resolve(path));
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  const source = await import(pathToFileURL(file).href);
  if (typeof source.createConnection !== 'function') throw new CliError('The module must export createConnection().');
  let bot;
  try { bot = await source.createConnection(Object.freeze({ probeBrokerSetup })); }
  catch (e) {
    const { missing } = settingsNeeded(readFileSync(file, 'utf8'), opts.env ?? process.env);
    if (/^Set [A-Z0-9_]+ in your bot's environment/.test(short(e)) && missing.length)
      throw new CliError(notReady(file, missing));
    throw e;
  }
  const missing = REQUIRED.filter(m => typeof bot?.[m] !== 'function');
  if (missing.length) throw new CliError(`The module is missing ${missing.join(', ')}().`);
  return { bot, hash };
}

/**
 * @param {Record<string, unknown>} bot
 * @param {(line: string) => void} out
 * @returns {Promise<string>}
 */
export async function checkKey(bot, out) {
  const venue = String(bot['venue'] ?? 'Your brokerage');
  if (typeof bot['setupCheck'] !== 'function') { out(`${venue}: this module has no setup check, so Galore can't confirm the key.`); return 'unknown'; }
  /** @type {unknown} */
  let report;
  try { report = await bot['setupCheck'](); } catch (e) { out(`${venue} didn't answer: ${short(e)}`); return 'unknown'; }
  const access = isRecord(report) && typeof report['writeAccess'] === 'string' ? report['writeAccess'] : 'unknown';
  out(`${venue}: the key ${WORDS[classifyAccess(access)]}`);
  const problems = isRecord(report) && Array.isArray(report['problems']) ? report['problems'] : [];
  for (const p of problems) out(`Note: ${String(p).replace(/_/g, ' ')}`);
  if (problems.some(p => p === 'login_expired') || access === 'not_accepted') out('To enter your settings again, run the same command with setup instead of check.');
  return access;
}

/** A server request. It is not an allowed check, and this function does not call orderIfAllowed. @param {Record<string, unknown>} bot @param {import('./brands.js').BotAsk} req */
async function answer(bot, req) {
  const method = typeof req.method === 'string' ? req.method : '';
  const fn = bot[method];
  if (!METHODS.includes(method) || typeof fn !== 'function') return { ok: false, error: `This bot has no ${method}().` };
  const args = Array.isArray(req.args) ? req.args : [];
  try {
    const value = await fn(...args);
    if (value === undefined) return { ok: true, result: null };
    const text = JSON.stringify(value, (key, item) => {
      if (typeof item === 'number' && !Number.isFinite(item)) throw new Error(`The answer had a non-finite number${key ? ` (${key})` : ''}.`);
      return item;
    });
    return { ok: true, result: JSON.parse(text) };
  } catch (e) { return { ok: false, error: short(e) }; }
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, out?: (line: string) => void, err?: (line: string) => void, fetchImpl?: typeof fetch, wait?: (ms: number) => Promise<unknown>, signal?: AbortSignal, base?: string, login?: typeof runLive, ask?: import('./bot/guides.js').Ask | 'auto' | null, browser?: (url: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function runBot(argv, { env = process.env, out = s => { process.stdout.write(s + '\n'); }, err = s => { process.stderr.write(s + '\n'); }, fetchImpl = fetch, wait = sleep, signal, base, login = runLive, ask = 'auto', browser = openBrowser } = {}) {
  base = base || 'https://connect.trygalore.com';
  const remote = Boolean(env['SSH_CONNECTION'] || env['SSH_TTY'] || env['CI']);
  if (ask === 'auto') ask = !remote ? pageAsk({ browser, out }) : process.stdin.isTTY ? terminalAsk() : null;
  const [first, second] = argv;
  if (!first || first === 'help' || first === '--help') { out(BOT_HELP); return 0; }
  const checkOnly = first === 'check' || first === 'setup', redo = first === 'setup';
  const path = checkOnly ? second : first;
  if (!path) throw new CliError('Name your broker file, for example: galore bot ./schwab.mjs');
  if (!existsSync(resolve(path))) await fetchSample(path, { fetchImpl, out });
  const broker = brokerOf(path);
  applySettings(broker, env);
  const { names, missing } = settingsNeeded(readFileSync(resolve(path), 'utf8'));
  const guide = GUIDES[broker], saved = savedSettings(broker, env).values ?? {};
  const isAuto = (/** @type {string} */ n) => { const setting = guide?.settings[n]; return !!setting && 'auto' in setting && setting.auto === true; };
  let signInOnly = Boolean(redo && guide?.signIn && names.every(n => isAuto(n) || saved[n]));
  /** @type {unknown} */
  let failed;
  try {
    if (signInOnly && ask && guide && /^n/i.test(await ask(`Keep your saved ${guide.name} keys? (Enter for yes, n to enter new ones) `))) signInOnly = false;
    const todo = signInOnly && guide ? names.filter(n => isAuto(n)) : redo ? names : missing;
    if (todo.length) {
      if (!ask || !guide) throw new CliError(notReady(resolve(path), todo));
      await guidedSetup({ broker, missing: todo, ask, out, browser, fetchImpl, env });
    }
  } catch (e) { failed = e; throw e; }
  finally { await ask?.close?.(failed); }
  const { bot, hash } = await loadBot(path, { fetchImpl, out, env });
  const access = await checkKey(bot, out);
  const permission = probe(classifyAccess(access));
  if (checkOnly) return canTrade(permission) ? 0 : stopsBeforeLink(permission) ? 1 : 2;
  if (stopsBeforeLink(permission)) return 1;

  let key;
  try { key = apiKey(env, base); } catch { err('First, approve this computer in your browser.'); await login(['login', '--label', `${bot.venue} bot`, '--url', base], { env, err, out: () => {} }); key = apiKey(env, base); }
  const info = { venue: String(bot.venue), accountId: String(bot.accountId), environment: bot.environment === 'live' ? 'live' : 'paper', binding: String(bot.binding ?? bot.id ?? bot.venue).slice(0, 200), moduleHash: hash,
    ...(bot.capabilities ? { capabilities: bot.capabilities } : {}), approvalOrigins: [...(bot.approvalOrigins ?? [])], methods: METHODS.filter(m => typeof bot[m] === 'function'), instance: randomUUID() };
  /** @param {string} path @param {unknown} body */
  const post = (path, body) => request(base, path, { method: 'POST', body, key, fetchImpl });

  /** @type {unknown} */
  let session;
  let backoff = 1000, announced = false, waiting = false;
  const working = new Set();
  const stop = async () => { if (session) await post('/v1/bot/disconnect', { session }).catch(() => {}); };
  signal?.addEventListener('abort', () => { void stop(); }, { once: true });
  while (!signal?.aborted) {
    try {
      if (!session) {
        const r = await post('/v1/bot/connect', info);
        if (r.status === 401) throw new CliError('Galore did not accept this computer\'s key. Run: galore login');
        const linked = isRecord(r.value) ? r.value : {};
        if (r.status === 409) { if (!waiting) err(String(linked['message'] ?? 'Another computer has this bot linked.')); waiting = true; await wait(30000); continue; }
        if (r.status !== 200) throw new CliError(String(linked['message'] ?? `Galore refused the link (HTTP ${r.status}).`));
        session = linked['session']; waiting = false;
        if (!announced) { out(`Linked: your ${info.venue} bot (${info.environment === 'live' ? 'real money' : 'practice'}). Keep this window open.\nNext: ask your AI to set rules for ${info.venue} in Galore, then approve them.`); announced = true; }
        else out('Reconnected.');
      }
      const r = await post('/v1/bot/next', { session, wait_ms: 25000 });
      if (r.status === 409) { session = undefined; err('Galore ended this link. Linking again.'); await wait(5000); continue; }
      if (r.status === 401) throw new CliError('This computer\'s key was revoked. Run: galore login');
      if (r.status === 429) { await wait(Number(r.headers.get('retry-after') ?? 5) * 1000); continue; }
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      backoff = 1000;
      const next = /** @type {{ requests?: import('./brands.js').BotAsk[] }} */ (r.value);
      for (const req of next.requests ?? []) {
        const at = session;
        const job = answer(bot, req).then(result => post('/v1/bot/reply', { session: at, id: req.id, ...result })).catch(() => {}).finally(() => working.delete(job));
        working.add(job);
      }
    } catch (e) {
      if (e instanceof CliError) { await stop(); throw e; }
      if (signal?.aborted) break;
      err(`Lost touch with Galore (${short(e)}). Retrying.`);
      await wait(backoff); backoff = Math.min(backoff * 2, 30000);
    }
  }
  await Promise.all(working);
  await stop();
  return 0;
}

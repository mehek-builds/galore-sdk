// galore bot: links a trading bot to the member's Galore account. The broker keys stay in this process.
// Galore's servers ask this connector to read the account, build an order, check it, send it once, or look it up;
// every rule check runs on Galore's side, against the limits the member approved.
import { readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probeBrokerSetup } from './bot/broker-probes.js';
import { CliError, apiKey, request, run as runLive, openBrowser } from './live.js';
import { applySettings, guidedSetup, guideText, terminalAsk, savedSettings } from './bot/setup.js';
import { GUIDES } from './bot/guides.js';
import { pageAsk } from './bot/page.js';

export const BOT_HELP = `Link your trading bot to Galore. Your broker keys stay on this computer.
  galore bot check <file>   Set up and check your broker key. Nothing is sent.
  galore bot <file>         Link the bot and keep it linked (Ctrl+C stops)
  galore bot setup <file>   Enter your broker settings again (for example after a new key)

<module> is your bot's Galore module, for example a copy of one of the samples:
https://github.com/mehek-builds/galore-sdk/tree/main/bots`;

const METHODS = ['snapshot', 'compile', 'inspect', 'review', 'submit', 'lookup', 'holdings', 'prices', 'setupCheck'];
const REQUIRED = METHODS.slice(0, 6);
const WORDS = { trading: 'can trade', signed_in: 'signed in (the broker does not say if this key can trade)', read_only: 'can only read. Make a key that can trade.', not_accepted: 'was not accepted. Check the key.', unknown: 'did not give a clear answer' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = e => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 300);

export const SAMPLES_URL = 'https://github.com/mehek-builds/galore-sdk/tree/main/bots';
const RAW = 'https://raw.githubusercontent.com/mehek-builds/galore-sdk/main/bots/';
export const SAMPLE_FILES = ['binance', 'bitget', 'bybit', 'coinbase', 'hyperliquid', 'ibkr', 'kraken', 'mt5', 'oanda', 'okx', 'polymarket', 'robinhood-crypto', 'schwab', 'tastytrade', 'tradovate', 'webull'].map(n => `${n}.mjs`);

/** First run: the named broker file isn't here yet, so save Galore's sample (and its two helpers) next to it. */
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

const brokerOf = path => basename(path).replace(/\.mjs$/, '');
const notReady = (file, missing) => [GUIDES[brokerOf(file)] ? `${GUIDES[brokerOf(file)].name} needs a few settings first.` : `${basename(file)} needs these settings: ${missing.join(', ')}.`,
  guideText(brokerOf(file), missing) || `What each one is: ${SAMPLES_URL}`, `Run this in a terminal and it will ask for each one.`].join('\n');

/** Every setting a module reads with env('NAME') and no default, so a first-timer sees the whole list at once. */
export function settingsNeeded(text, environment = process.env) {
  const names = [...new Set([...text.matchAll(/\benv\(\s*'([A-Z][A-Z0-9_]*)'\s*\)/g)].map(m => m[1]))];
  return { names, missing: names.filter(n => !environment[n]) };
}

export async function loadBot(path, opts = {}) {
  const file = realpathSync(resolve(path));
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  const source = await import(pathToFileURL(file).href);
  if (typeof source.createConnection !== 'function') throw new CliError('The module must export createConnection().');
  let bot;
  try { bot = await source.createConnection(Object.freeze({ probeBrokerSetup })); }
  catch (e) {
    const { names, missing } = settingsNeeded(readFileSync(file, 'utf8'), opts.env ?? process.env);
    if (/^Set [A-Z0-9_]+ in your bot's environment/.test(short(e)) && missing.length)
      throw new CliError(notReady(file, missing));
    throw e;
  }
  const missing = REQUIRED.filter(m => typeof bot?.[m] !== 'function');
  if (missing.length) throw new CliError(`The module is missing ${missing.join(', ')}().`);
  return { bot, hash };
}

export async function checkKey(bot, out) {
  const venue = String(bot.venue ?? 'Your brokerage');
  if (typeof bot.setupCheck !== 'function') { out(`${venue}: this module has no setup check, so Galore can't confirm the key.`); return 'unknown'; }
  let report;
  try { report = await bot.setupCheck(); } catch (e) { out(`${venue} didn't answer: ${short(e)}`); return 'unknown'; }
  const access = report?.writeAccess ?? 'unknown';
  out(`${venue}: the key ${WORDS[access] ?? WORDS.unknown}`);
  for (const p of report?.problems ?? []) out(`Note: ${String(p).replace(/_/g, ' ')}`);
  if ((report?.problems ?? []).includes('login_expired') || access === 'not_accepted') out('To enter your settings again, run the same command with setup instead of check.');
  return access;
}

/** Runs one request from Galore against the bot. Results go back as JSON; errors go back as one short line. */
async function answer(bot, req) {
  if (!METHODS.includes(req.method) || typeof bot[req.method] !== 'function') return { ok: false, error: `This bot has no ${req.method}().` };
  try {
    const value = await bot[req.method](...(Array.isArray(req.args) ? req.args : []));
    if (value === undefined) return { ok: true, result: null };
    // JSON.stringify turns NaN and Infinity into null. A null buying power is not a buying power.
    const text = JSON.stringify(value, (key, item) => {
      if (typeof item === 'number' && !Number.isFinite(item)) throw new Error(`The answer had a non-finite number${key ? ` (${key})` : ''}.`);
      return item;
    });
    return { ok: true, result: JSON.parse(text) };
  } catch (e) { return { ok: false, error: short(e) }; }
}

export async function runBot(argv, { env = process.env, out = s => process.stdout.write(s + '\n'), err = s => process.stderr.write(s + '\n'), fetchImpl = fetch, wait = sleep, signal, base, login = runLive, ask = 'auto', browser = openBrowser } = {}) {
  base = base || 'https://connect.trygalore.com';
  // Keys are typed on a private page on this computer, so an AI app running this never has to ask for them in its chat.
  // On a remote machine (SSH, CI) that page can't be opened: ask in the terminal there, or explain what is missing.
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.CI);
  if (ask === 'auto') ask = !remote ? pageAsk({ browser, out }) : process.stdin.isTTY ? terminalAsk() : null;
  const [first, second] = argv;
  if (!first || first === 'help' || first === '--help') { out(BOT_HELP); return 0; }
  const checkOnly = first === 'check' || first === 'setup', redo = first === 'setup';
  const path = checkOnly ? second : first;
  if (!path) throw new CliError('Name your broker file, for example: galore bot ./schwab.mjs');
  if (!existsSync(resolve(path))) await fetchSample(path, { fetchImpl, out });
  // Settings saved by an earlier setup fill in what the environment doesn't set; anything still missing is asked for.
  const broker = brokerOf(path);
  applySettings(broker, env);
  const { names, missing } = settingsNeeded(readFileSync(resolve(path), 'utf8'));
  const guide = GUIDES[broker], saved = savedSettings(broker, env).values ?? {};
  // Setup again: a broker with a sign-in (Schwab, weekly) only signs in again when its keys are already saved.
  let signInOnly = redo && guide?.signIn && names.every(n => guide.settings[n]?.auto || saved[n]);
  let failed;
  try {
    if (signInOnly && ask && /^n/i.test(await ask(`Keep your saved ${guide.name} keys? (Enter for yes, n to enter new ones) `))) signInOnly = false;
    const todo = signInOnly ? names.filter(n => guide.settings[n]?.auto) : redo ? names : missing;
    if (todo.length) {
      if (!ask || !guide) throw new CliError(notReady(resolve(path), todo));
      await guidedSetup({ broker, missing: todo, ask, out, browser, fetchImpl, env });
    }
  } catch (e) { failed = e; throw e; }
  // The keys page says whether it worked, then goes away.
  finally { await ask?.close?.(failed); }
  const { bot, hash } = await loadBot(path, { fetchImpl, out, env });
  const access = await checkKey(bot, out);
  if (checkOnly) return access === 'trading' ? 0 : access === 'read_only' || access === 'not_accepted' ? 1 : 2;
  if (access === 'read_only' || access === 'not_accepted') return 1;

  let key;
  try { key = apiKey(env, base); } catch { err('First, approve this computer in your browser.'); await login(['login', '--label', `${bot.venue} bot`, '--url', base], { env, err, out: () => {} }); key = apiKey(env, base); }
  const info = { venue: String(bot.venue), accountId: String(bot.accountId), environment: bot.environment === 'live' ? 'live' : 'paper', binding: String(bot.binding ?? bot.id ?? bot.venue).slice(0, 200), moduleHash: hash,
    ...(bot.capabilities ? { capabilities: bot.capabilities } : {}), approvalOrigins: [...(bot.approvalOrigins ?? [])], methods: METHODS.filter(m => typeof bot[m] === 'function'), instance: randomUUID() };
  const post = (path, body) => request(base, path, { method: 'POST', body, key, fetchImpl });

  let session, backoff = 1000, announced = false, waiting = false;
  const working = new Set();
  const stop = async () => { if (session) await post('/v1/bot/disconnect', { session }).catch(() => {}); };
  signal?.addEventListener('abort', () => { void stop(); }, { once: true });
  while (!signal?.aborted) {
    try {
      if (!session) {
        const r = await post('/v1/bot/connect', info);
        if (r.status === 401) throw new CliError('Galore did not accept this computer\'s key. Run: galore login');
        if (r.status === 409) { if (!waiting) err(r.value?.message ?? 'Another computer has this bot linked.'); waiting = true; await wait(30000); continue; }
        if (r.status !== 200) throw new CliError(r.value?.message ?? `Galore refused the link (HTTP ${r.status}).`);
        session = r.value.session; waiting = false;
        if (!announced) { out(`Linked: your ${info.venue} bot (${info.environment === 'live' ? 'real money' : 'practice'}). Keep this window open.\nNext: ask your AI to set rules for ${info.venue} in Galore, then approve them.`); announced = true; }
        else out('Reconnected.');
      }
      const r = await post('/v1/bot/next', { session, wait_ms: 25000 });
      if (r.status === 409) { session = undefined; err('Galore ended this link. Linking again.'); await wait(5000); continue; }
      if (r.status === 401) throw new CliError('This computer\'s key was revoked. Run: galore login');
      if (r.status === 429) { await wait(Number(r.headers.get('retry-after') ?? 5) * 1000); continue; }
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      backoff = 1000;
      // Each request is answered once. A send is never retried here: Galore looks the order up by its id instead.
      // Answered side by side, so a slow send never holds up a status read.
      for (const req of r.value.requests ?? []) {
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

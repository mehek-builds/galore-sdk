import { readFileSync, realpathSync, existsSync, writeFileSync, mkdirSync, renameSync, lstatSync, linkSync, unlinkSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve, basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probeBrokerSetup } from './bot/broker-probes.js';
import { CliError, apiKey, request, run as runLive, openBrowser } from './live.js';
import { applySettings, guidedSetup, guideText, terminalAsk, savedSettings } from './bot/setup.js';
import { GUIDES } from './bot/guides.js';
import { pageAsk } from './bot/page.js';
import { canTrade, classifyAccess, decisionOf, isAllowed, isRecord, orderIfAllowed, probe, stopsBeforeLink } from './brands.js';

/** The bot connector contract this SDK will act on. A different version is refused. */
export const CONTRACT_VERSION = 1;
const VENUE_ID_FIELDS = ['newClientOrderId', 'clientOid', 'clOrdId', 'client_order_id', 'orderLinkId', 'cl_ord_id', 'cOID', 'external-identifier', 'galoreClientOrderId'];
const NOT_ALLOWED = 'Galore did not allow this trade. No order was sent.';
const RULES_CHANGED = 'The rules changed since this trade was allowed. No order was sent.';
const RULES_UNCONFIRMED = 'Galore did not confirm the rules still in force. No order was sent.';
const REVOKED_BEFORE = 'This computer\'s key was revoked. No order was sent.';
const REVOKED_DURING = 'The key was revoked while the brokerage call was in flight. The order may already have been accepted.';
const NO_ID = 'This trade has no request id. No order was sent.';
const IN_FLIGHT = 'This request is already in flight. No second order was sent.';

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

/** @param {unknown} value */
function sameContract(value) {
  return isRecord(value) && value['contractVersion'] === CONTRACT_VERSION;
}

/** @param {NodeJS.ProcessEnv} env */
function sendsDir(env) {
  return join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'galore', 'sends');
}

/** @param {NodeJS.ProcessEnv} env @param {string} id */
function sendFile(env, id) {
  return join(sendsDir(env), createHash('sha256').update(id).digest('hex') + '.json');
}

/** @param {unknown} saved @param {string} id @returns {{ ok: boolean, result?: unknown, error?: string } | null} */
function replaySend(saved, id) {
  if (!isRecord(saved) || saved['id'] !== id || saved['state'] !== 'done') return null;
  const result = saved['result'];
  if (!isRecord(result) || typeof result['ok'] !== 'boolean') return null;
  return /** @type {{ ok: boolean, result?: unknown, error?: string }} */ (result);
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} id
 * @returns {{ fresh: true, file: string } | { fresh: false, result: { ok: boolean, result?: unknown, error?: string } }}
 */
function claimSend(env, id) {
  const dir = sendsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = sendFile(env, id);
  /** @type {import('node:fs').Stats | null} */
  let st = null;
  try { st = lstatSync(file); } catch (error) {
    const code = isRecord(error) ? error['code'] : undefined;
    if (code !== 'ENOENT') throw error;
  }
  if (st?.isSymbolicLink()) return { fresh: false, result: { ok: false, error: 'The saved trade result is a symlink. No order was sent.' } };
  if (st && !st.isFile()) return { fresh: false, result: { ok: false, error: 'The saved trade result is not a file. No order was sent.' } };
  if (st?.isFile()) {
    /** @type {unknown} */
    let saved;
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { saved = {}; }
    return { fresh: false, result: replaySend(saved, id) ?? { ok: false, error: IN_FLIGHT } };
  }
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({ id, state: 'claimed' }) + '\n', { flag: 'wx', mode: 0o600 });
  try { linkSync(temp, file); }
  catch (error) {
    try { unlinkSync(temp); } catch { /* the temp file is already gone */ }
    const code = isRecord(error) ? error['code'] : undefined;
    if (code !== 'EEXIST') throw error;
    return claimSend(env, id);
  }
  unlinkSync(temp);
  return { fresh: true, file };
}

/** @param {string} file */
function releaseClaim(file) {
  try { unlinkSync(file); } catch { /* the claim is already gone */ }
}

/** @param {string} file @param {string} id @param {{ ok: boolean, result?: unknown, error?: string }} result */
function completeSend(file, id, result) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({ id, state: 'done', result }) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, file);
}

/** Fill a venue id field only when that field is already present and empty. Never adds a key. @param {unknown[]} args @param {string} id */
function stampClientId(args, id) {
  const first = args[0];
  if (!isRecord(first)) return args;
  /** @type {Record<string, unknown>} */
  const copy = {};
  let changed = false;
  for (const key of Object.keys(first)) {
    const value = first[key];
    if (VENUE_ID_FIELDS.includes(key) && (value === '' || value === undefined)) {
      copy[key] = id;
      changed = true;
    } else copy[key] = value;
  }
  return changed ? [copy, ...args.slice(1)] : args;
}

/** @param {Record<string, unknown>} bot @param {import('./brands.js').BotAsk} req */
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
  const info = { contractVersion: CONTRACT_VERSION, venue: String(bot.venue), accountId: String(bot.accountId), environment: bot.environment === 'live' ? 'live' : 'paper', binding: String(bot.binding ?? bot.id ?? bot.venue).slice(0, 200), moduleHash: hash,
    ...(bot.capabilities ? { capabilities: bot.capabilities } : {}), approvalOrigins: [...(bot.approvalOrigins ?? [])], methods: METHODS.filter(m => typeof bot[m] === 'function'), instance: randomUUID() };
  /** @param {string} path @param {unknown} body */
  const post = (path, body) => request(base, path, { method: 'POST', body, key, fetchImpl });
  const calls = new AbortController();
  let revoked = false;
  const noteRevoke = () => { revoked = true; calls.abort(); };

  /** @param {unknown} at */
  async function rulesHash(at) {
    const r = await post('/v1/bot/rules', { session: at });
    if (r.status === 401) { noteRevoke(); throw new CliError('This computer\'s key was revoked. Run: galore login'); }
    if (r.status !== 200 || !sameContract(r.value) || !isRecord(r.value) || typeof r.value['rulesHash'] !== 'string') return null;
    return r.value['rulesHash'];
  }

  /**
   * Submit only for an allowed decision whose rules hash still matches.
   * @param {import('./brands.js').BotAsk} req
   * @param {unknown} at
   */
  async function submitIfAllowed(req, at) {
    const id = typeof req.id === 'string' && req.id.length > 0 && req.id.length <= 200 ? req.id : '';
    if (!id) return { ok: false, error: NO_ID };
    const decision = decisionOf(req.decision);
    if (!isAllowed(decision)) return { ok: false, error: NOT_ALLOWED };
    if (revoked || calls.signal.aborted) return { ok: false, error: REVOKED_BEFORE };
    const fresh = await rulesHash(at);
    if (revoked || calls.signal.aborted) return { ok: false, error: REVOKED_BEFORE };
    if (fresh === null) return { ok: false, error: RULES_UNCONFIRMED };
    if (fresh !== req.rulesHash) return { ok: false, error: RULES_CHANGED };
    const claim = claimSend(env, id);
    if (!claim.fresh) return claim.result;
    if (revoked || calls.signal.aborted) {
      const refused = { ok: false, error: REVOKED_BEFORE };
      completeSend(claim.file, id, refused);
      return refused;
    }
    const fn = bot['submit'];
    if (typeof fn !== 'function') {
      const missing = { ok: false, error: 'This bot has no submit().' };
      completeSend(claim.file, id, missing);
      return missing;
    }
    const again = await rulesHash(at);
    if (revoked || calls.signal.aborted) {
      const refused = { ok: false, error: REVOKED_BEFORE };
      releaseClaim(claim.file);
      return refused;
    }
    if (again !== req.rulesHash) {
      releaseClaim(claim.file);
      return { ok: false, error: again === null ? RULES_UNCONFIRMED : RULES_CHANGED };
    }
    const args = stampClientId(Array.isArray(req.args) ? req.args : [], id);
    const sendCtl = new AbortController();
    const stopSend = () => sendCtl.abort();
    calls.signal.addEventListener('abort', stopSend, { once: true });
    let stopWatch = false;
    void (async () => {
      while (!stopWatch && !sendCtl.signal.aborted) {
        await wait(200);
        if (stopWatch || sendCtl.signal.aborted) return;
        try {
          const live = await rulesHash(at);
          if (live !== req.rulesHash) stopSend();
        } catch (error) {
          if (error instanceof CliError) stopSend();
        }
      }
    })();
    try {
      const value = await orderIfAllowed(decision, () => fn(...args, { signal: sendCtl.signal, clientOrderId: id }));
      const done = revoked || calls.signal.aborted || sendCtl.signal.aborted
        ? { ok: false, error: revoked || calls.signal.aborted ? REVOKED_DURING : RULES_CHANGED }
        : value === undefined ? { ok: true, result: null } : { ok: true, result: JSON.parse(JSON.stringify(value, (key, item) => {
          if (typeof item === 'number' && !Number.isFinite(item)) throw new Error(`The answer had a non-finite number${key ? ` (${key})` : ''}.`);
          return item;
        })) };
      completeSend(claim.file, id, done);
      return done;
    } catch (error) {
      const text = short(error);
      if (/Unexpected .* fields/.test(text)) {
        releaseClaim(claim.file);
        return { ok: false, error: text };
      }
      const aborted = revoked || calls.signal.aborted || sendCtl.signal.aborted || (error instanceof Error && error.name === 'AbortError');
      const done = { ok: false, error: aborted ? (revoked || calls.signal.aborted ? REVOKED_DURING : RULES_CHANGED) : text };
      completeSend(claim.file, id, done);
      return done;
    } finally {
      stopWatch = true;
      calls.signal.removeEventListener('abort', stopSend);
    }
  }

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
        if (r.status === 401) { noteRevoke(); throw new CliError('Galore did not accept this computer\'s key. Run: galore login'); }
        const linked = isRecord(r.value) ? r.value : {};
        if (r.status === 409) { if (!waiting) err(String(linked['message'] ?? 'Another computer has this bot linked.')); waiting = true; await wait(30000); continue; }
        if (r.status !== 200) throw new CliError(String(linked['message'] ?? `Galore refused the link (HTTP ${r.status}).`));
        if (!sameContract(linked)) throw new CliError(`This Galore account speaks a different contract than this SDK (wanted ${CONTRACT_VERSION}). No orders were sent.`);
        session = linked['session']; waiting = false;
        if (!announced) { out(`Linked: your ${info.venue} bot (${info.environment === 'live' ? 'real money' : 'practice'}). Keep this window open.\nNext: ask your AI to set rules for ${info.venue} in Galore, then approve them.`); announced = true; }
        else out('Reconnected.');
      }
      const r = await post('/v1/bot/next', { session, wait_ms: 25000 });
      if (r.status === 409) { session = undefined; err('Galore ended this link. Linking again.'); await wait(5000); continue; }
      if (r.status === 401) { noteRevoke(); throw new CliError('This computer\'s key was revoked. Run: galore login'); }
      if (r.status === 429) { await wait(Number(r.headers.get('retry-after') ?? 5) * 1000); continue; }
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      if (!sameContract(r.value)) throw new CliError(`Galore answered with a different contract than this SDK (wanted ${CONTRACT_VERSION}). No orders were sent.`);
      backoff = 1000;
      const next = /** @type {{ requests?: import('./brands.js').BotAsk[] }} */ (r.value);
      for (const req of next.requests ?? []) {
        if (revoked) break;
        const at = session;
        const job = (req.method === 'submit' ? submitIfAllowed(req, at) : answer(bot, req)).then(result => post('/v1/bot/reply', { session: at, id: req.id, ...result })).catch(() => {}).finally(() => working.delete(job));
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

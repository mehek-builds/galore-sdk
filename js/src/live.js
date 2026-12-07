// Live Galore API commands for the galore CLI: login, whoami, tools, call, openapi, logout.
// Talks to connect.trygalore.com/v1 with a key the person approves in their browser. Node 18+ fetch only.
import { mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { apiKeyBrand, isRecord, originBrand } from './brands.js';

const VERSION = '0.4.0';
export const DEFAULT_ORIGIN = 'https://connect.trygalore.com';
export const LIVE_COMMANDS = ['login', 'logout', 'whoami', 'tools', 'call', 'openapi'];
export const LIVE_HELP = `Live API (your Galore account, connect.trygalore.com):
  galore login [--label <name>] [--no-browser]   Approve a new API key in your browser and save it
  galore whoami                                  Show which Galore account the key belongs to
  galore tools                                   List the tools this key can call
  galore call <tool> [json | @file | -]          Call a tool with JSON arguments (default {})
  galore openapi                                 Print the API's OpenAPI description
  galore logout                                  Forget the saved key on this computer

Options:
  --url <origin>   API origin (default https://connect.trygalore.com, or GALORE_URL)
  --json           Print raw JSON only

The key comes from GALORE_API_KEY (sent only to ${DEFAULT_ORIGIN}, or to GALORE_KEY_ORIGIN
if you set it), or from the file galore login saves
(${'$'}XDG_CONFIG_HOME/galore/credentials.json, mode 600). Manage and revoke keys at
https://connect.trygalore.com/connect. Docs: https://trygalore.com/developers

Live exit codes: 0 done, 1 error, 2 the tool refused (HTTP 422), 3 rate limited.`;

/**
 * @typedef {{ _: string[], help?: true, h?: true, json?: true, version?: true, v?: true, 'no-browser'?: true, url?: string, label?: string }} ParsedArgs
 */

/** @param {string[]} argv @returns {ParsedArgs} */
export function parseArgs(argv) {
  /** @type {ParsedArgs} */
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === '--no-browser') opts['no-browser'] = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help') opts.help = true;
    else if (a === '-h') opts.h = true;
    else if (a === '--version') opts.version = true;
    else if (a === '-v') opts.v = true;
    else if (a === '--url' || a === '--label') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new CliError(`${a} needs a value`);
      i += 1;
      if (a === '--url') opts.url = next;
      else opts.label = next;
    } else if (a.startsWith('--url=') || a.startsWith('--label=')) {
      const eq = a.indexOf('=');
      const v = a.slice(eq + 1);
      if (a.startsWith('--url=')) opts.url = v;
      else opts.label = v;
    } else opts._.push(a);
  }
  return opts;
}
export class CliError extends Error {
  /** @param {string} message @param {number} [code] */
  constructor(message, code = 1) { super(message); this.code = code; }
}

/** @param {string} value @returns {import('./brands.js').Origin} */
export function origin(value) {
  let u; try { u = new URL(value); } catch { throw new CliError(`Not a URL: ${value}`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new CliError('The API origin must use https');
  return originBrand(u.origin);
}
/** @param {NodeJS.ProcessEnv} [env] */
export const credentialsPath = (env = process.env) => join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'galore', 'credentials.json');

/** @param {NodeJS.ProcessEnv} env */
function readSaved(env) { try { return JSON.parse(readFileSync(credentialsPath(env), 'utf8')); } catch { return undefined; } }
/** @param {NodeJS.ProcessEnv} env @param {string} base @returns {import('./brands.js').ApiKey} */
export function apiKey(env, base) {
  const fromEnv = env['GALORE_API_KEY'];
  if (fromEnv) {
    // A stray GALORE_URL must never receive a key that can place trades.
    const keyOrigin = env['GALORE_KEY_ORIGIN'];
    const allowed = keyOrigin ? origin(keyOrigin) : DEFAULT_ORIGIN;
    if (base !== allowed) throw new CliError(`GALORE_API_KEY is only sent to ${allowed}. Set GALORE_KEY_ORIGIN=${base} to use it here.`);
    return apiKeyBrand(fromEnv);
  }
  const saved = readSaved(env);
  if (isRecord(saved) && typeof saved['api_key'] === 'string' && saved['api_key'] !== '' && saved['origin'] === base) return apiKeyBrand(saved['api_key']);
  throw new CliError(`No key for ${base}. Run: galore login`);
}

/**
 * @param {string} base
 * @param {string} path
 * @param {{ method?: string, body?: unknown, key?: string, fetchImpl?: typeof fetch, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ status: number, headers: Headers, value: unknown }>}
 */
export async function request(base, path, { method = 'GET', body, key, fetchImpl = fetch, timeoutMs, signal } = {}) {
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', 'user-agent': `galore-sdk-cli/${VERSION}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key) headers['authorization'] = `Bearer ${key}`;
  /** @type {RequestInit} */
  const init = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new CliError(`${key || 'value'} must be a finite number`);
    return value;
  });
  let res, text;
  if (timeoutMs === undefined && signal === undefined) {
    res = await fetchImpl(base + path, init);
    text = await res.text();
  } else {
    // A deadline that holds even when fetchImpl ignores the signal.
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal?.reason);
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => ctl.abort(Object.assign(new Error(`${base}${path} did not answer within ${timeoutMs} ms.`), { name: 'TimeoutError' })), timeoutMs);
    /** @type {Promise<never>} */
    const gone = new Promise((_resolve, reject) => {
      const fail = () => reject(ctl.signal.reason instanceof Error ? ctl.signal.reason : new Error('The request was aborted.'));
      if (ctl.signal.aborted) fail(); else ctl.signal.addEventListener('abort', fail, { once: true });
    });
    gone.catch(() => {});
    try {
      res = await Promise.race([fetchImpl(base + path, { ...init, signal: ctl.signal }), gone]);
      text = await Promise.race([res.text(), gone]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  /** @type {unknown} */
  let value; try { value = text ? JSON.parse(text) : null; } catch { throw new CliError(`${base}${path} did not answer with JSON (HTTP ${res.status}). Check the URL or your network.`); }
  return { status: res.status, headers: res.headers, value };
}
/** @param {{ status: number, headers: Headers, value: unknown }} r */
function fail(r) {
  const message = isRecord(r.value) ? r.value['message'] : undefined;
  const error = isRecord(r.value) ? r.value['error'] : undefined;
  const shown = message ?? error ?? 'Request failed';
  const label = error ?? 'error';
  if (r.status === 429) throw new CliError(`Rate limited. Try again in ${r.headers.get('retry-after') ?? 'a few'} seconds.`, 3);
  throw new CliError(`${String(shown)} (${String(label)}, HTTP ${r.status})`);
}

/** @param {string} url */
export function openBrowser(url) {
  const [cmd, args] = platform() === 'darwin' ? ['open', [url]] : platform() === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* print only */ }
}
/** @param {number} ms */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, out?: (line: string) => void, err?: (line: string) => void, fetchImpl?: typeof fetch, wait?: (ms: number) => Promise<unknown>, browser?: (url: string) => void, stdin?: () => string }} [options]
 * @returns {Promise<number>}
 */
export async function run(argv, { env = process.env, out = s => { process.stdout.write(s + '\n'); }, err = s => { process.stderr.write(s + '\n'); }, fetchImpl = fetch, wait = sleep, browser = openBrowser, stdin = () => readFileSync(0, 'utf8') } = {}) {
  const opts = parseArgs(argv);
  const [command, ...rest] = opts._;
  if (opts.help) { out(LIVE_HELP); return 0; }
  const base = origin(opts.url || env['GALORE_URL'] || 'https://connect.trygalore.com');
  /** @param {unknown} value */
  const print = value => out(JSON.stringify(value, null, opts.json ? 0 : 2));

  if (command === 'login') {
    const start = await request(base, '/connect/device/start', { method: 'POST', body: { label: opts.label || 'Galore CLI' }, fetchImpl });
    if (start.status !== 200) fail(start);
    const device = start.value;
    if (!isRecord(device) || typeof device['device_code'] !== 'string' || typeof device['verification_uri_complete'] !== 'string' || typeof device['user_code'] !== 'string') throw new CliError('Unexpected answer from the login service. Try again later.');
    const verification = device['verification_uri_complete'];
    const userCode = device['user_code'];
    const deviceCode = device['device_code'];
    let link; try { link = new URL(verification); } catch { throw new CliError('The approval link is not a URL. Stopping.'); }
    if (link.origin !== base) throw new CliError('The approval link points somewhere else. Stopping.');
    err(`Open ${verification}\nCheck that the page shows code ${userCode}, then approve.`);
    if (!opts['no-browser'] && !env['SSH_CONNECTION'] && !env['CI']) browser(verification);
    let interval = Math.max(5, Number(device['interval']) || 5) * 1000;
    const deadline = Date.now() + Math.min(Number(device['expires_in']) || 900, 900) * 1000;
    while (Date.now() < deadline) {
      await wait(interval);
      /** @type {{ status: number, headers: Headers, value: unknown } | undefined} */
      let poll;
      try { poll = await request(base, '/connect/device/poll', { method: 'POST', body: { device_code: deviceCode }, fetchImpl }); }
      catch (error) { if (error instanceof CliError) throw error; continue; }   // a network blip: keep waiting until the deadline
      if (!poll) continue;
      const polled = isRecord(poll.value) ? poll.value : undefined;
      if (poll.status === 200 && polled && typeof polled['api_key'] === 'string') {
        const file = credentialsPath(env);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        try { chmodSync(dirname(file), 0o700); } catch { /* not ours to change; the file itself is 600 */ }
        // New file, created 600, then renamed over the old one: never world-readable, and a symlink is replaced, not followed.
        const temp = join(dirname(file), `.credentials.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        writeFileSync(temp, JSON.stringify({ origin: base, api_key: polled['api_key'], agent_id: polled['agent_id'], saved_at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(temp, file);
        err(`Connected. Key saved to ${file}`);
        print({ agent_id: polled['agent_id'], origin: base });
        return 0;
      }
      const code = polled ? polled['error'] : undefined;
      if (code === 'slow_down') interval += 5000;
      else if (code !== 'authorization_pending') fail(poll);
    }
    throw new CliError('The approval link expired. Run galore login again.');
  }
  if (command === 'logout') { rmSync(credentialsPath(env), { force: true }); err('Forgot the saved key on this computer. To revoke it, visit https://connect.trygalore.com/connect'); return 0; }
  if (command === 'openapi') { const r = await request(base, '/connect/openapi.json', { fetchImpl }); if (r.status !== 200) fail(r); print(r.value); return 0; }
  if (command === 'whoami') { const r = await request(base, '/v1/connection', { key: apiKey(env, base), fetchImpl }); if (r.status !== 200) fail(r); print(r.value); return 0; }
  if (command === 'tools') {
    const r = await request(base, '/v1/tools', { key: apiKey(env, base), fetchImpl }); if (r.status !== 200) fail(r);
    const tools = isRecord(r.value) && Array.isArray(r.value['tools']) ? r.value['tools'] : [];
    if (opts.json) print(r.value);
    else for (const t of tools) {
      const row = /** @type {Record<string, unknown>} */ (t);
      const description = typeof row['description'] === 'string' ? row['description'] : '';
      const first = description.split('\n')[0] ?? '';
      out(`${row['name']}${description ? `  ${first.slice(0, 100)}` : ''}`);
    }
    return 0;
  }
  if (command === 'call') {
    const [tool, input] = rest;
    if (!tool || !/^[a-z_]{1,80}$/.test(tool)) throw new CliError('Usage: galore call <tool> [json | @file | -]');
    /** @type {Record<string, unknown>} */
    let args = {};
    if (input !== undefined) {
      const text = input === '-' ? stdin() : input.startsWith('@') ? readFileSync(input.slice(1), 'utf8') : input;
      /** @type {unknown} */
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new CliError('Arguments must be JSON, for example {"symbol":"AAPL"}'); }
      if (!isRecord(parsed)) throw new CliError('Arguments must be a JSON object');
      args = parsed;
    }
    const r = await request(base, `/v1/tools/${tool}`, { method: 'POST', body: args, key: apiKey(env, base), fetchImpl });
    if (r.status === 200) {
      if (opts.json) print(r.value);
      else {
        const value = /** @type {Record<string, unknown>} */ (r.value);
        print(value['structuredContent'] ?? r.value);
      }
      return 0;
    }
    if (r.status === 422) {
      const content = isRecord(r.value) && Array.isArray(r.value['content']) ? r.value['content'] : [];
      err(content.map(c => /** @type {Record<string, unknown>} */ (c)['text']).join('\n') || 'The tool refused.');
      if (opts.json) print(r.value);
      return 2;
    }
    fail(r);
  }
  throw new CliError(`Unknown command: ${command ?? ''}. Run galore help`);
}

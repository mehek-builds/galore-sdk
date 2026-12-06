// Live Galore API commands for the galore CLI: login, whoami, tools, call, openapi, logout.
// Talks to connect.trygalore.com/v1 with a key the person approves in their browser. Node 18+ fetch only.
import { mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';

const VERSION = '0.3.0';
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

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-browser' || a === '--json' || a === '--help' || a === '-h' || a === '--version' || a === '-v') opts[a.replace(/^-+/, '')] = true;
    else if (a === '--url' || a === '--label') { if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new CliError(`${a} needs a value`); opts[a.slice(2)] = argv[++i]; }
    else if (a.startsWith('--url=') || a.startsWith('--label=')) { const [k, ...v] = a.slice(2).split('='); opts[k] = v.join('='); }
    else opts._.push(a);
  }
  return opts;
}
export class CliError extends Error { constructor(message, code = 1) { super(message); this.code = code; } }

export function origin(value) {
  let u; try { u = new URL(value); } catch { throw new CliError(`Not a URL: ${value}`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new CliError('The API origin must use https');
  return u.origin;
}
export const credentialsPath = (env = process.env) => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'galore', 'credentials.json');

function readSaved(env) { try { return JSON.parse(readFileSync(credentialsPath(env), 'utf8')); } catch { return undefined; } }
export function apiKey(env, base) {
  if (env.GALORE_API_KEY) {
    // A stray GALORE_URL must never receive a key that can place trades.
    const allowed = env.GALORE_KEY_ORIGIN ? origin(env.GALORE_KEY_ORIGIN) : DEFAULT_ORIGIN;
    if (base !== allowed) throw new CliError(`GALORE_API_KEY is only sent to ${allowed}. Set GALORE_KEY_ORIGIN=${base} to use it here.`);
    return env.GALORE_API_KEY;
  }
  const saved = readSaved(env);
  if (saved?.api_key && saved.origin === base) return saved.api_key;
  throw new CliError(`No key for ${base}. Run: galore login`);
}

export async function request(base, path, { method = 'GET', body, key, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(base + path, { method, headers: { accept: 'application/json', 'user-agent': `galore-sdk-cli/${VERSION}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let value; try { value = text ? JSON.parse(text) : null; } catch { throw new CliError(`${base}${path} did not answer with JSON (HTTP ${res.status}). Check the URL or your network.`); }
  return { status: res.status, headers: res.headers, value };
}
function fail(r) {
  const v = r.value ?? {};
  if (r.status === 429) throw new CliError(`Rate limited. Try again in ${r.headers.get('retry-after') ?? 'a few'} seconds.`, 3);
  throw new CliError(`${v.message ?? v.error ?? 'Request failed'} (${v.error ?? 'error'}, HTTP ${r.status})`);
}

export function openBrowser(url) {
  const [cmd, args] = platform() === 'darwin' ? ['open', [url]] : platform() === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* print only */ }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function run(argv, { env = process.env, out = s => process.stdout.write(s + '\n'), err = s => process.stderr.write(s + '\n'), fetchImpl = fetch, wait = sleep, browser = openBrowser, stdin = () => readFileSync(0, 'utf8') } = {}) {
  const opts = parseArgs(argv);
  const [command, ...rest] = opts._;
  if (opts.help) { out(LIVE_HELP); return 0; }
  const base = origin(opts.url || env.GALORE_URL || 'https://connect.trygalore.com');
  const print = value => out(JSON.stringify(value, null, opts.json ? 0 : 2));

  if (command === 'login') {
    const start = await request(base, '/connect/device/start', { method: 'POST', body: { label: opts.label || 'Galore CLI' }, fetchImpl });
    if (start.status !== 200) fail(start);
    const device = start.value;
    if (!device || typeof device.device_code !== 'string' || typeof device.verification_uri_complete !== 'string' || typeof device.user_code !== 'string') throw new CliError('Unexpected answer from the login service. Try again later.');
    let link; try { link = new URL(device.verification_uri_complete); } catch { throw new CliError('The approval link is not a URL. Stopping.'); }
    if (link.origin !== base) throw new CliError('The approval link points somewhere else. Stopping.');
    err(`Open ${device.verification_uri_complete}\nCheck that the page shows code ${device.user_code}, then approve.`);
    if (!opts['no-browser'] && !env.SSH_CONNECTION && !env.CI) browser(device.verification_uri_complete);
    let interval = Math.max(5, Number(device.interval) || 5) * 1000;
    const deadline = Date.now() + Math.min(Number(device.expires_in) || 900, 900) * 1000;
    while (Date.now() < deadline) {
      await wait(interval);
      let poll;
      try { poll = await request(base, '/connect/device/poll', { method: 'POST', body: { device_code: device.device_code }, fetchImpl }); }
      catch (error) { if (error instanceof CliError) throw error; continue; }   // a network blip: keep waiting until the deadline
      if (poll.status === 200 && poll.value?.api_key) {
        const file = credentialsPath(env);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        try { chmodSync(dirname(file), 0o700); } catch { /* not ours to change; the file itself is 600 */ }
        // New file, created 600, then renamed over the old one: never world-readable, and a symlink is replaced, not followed.
        const temp = join(dirname(file), `.credentials.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        writeFileSync(temp, JSON.stringify({ origin: base, api_key: poll.value.api_key, agent_id: poll.value.agent_id, saved_at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(temp, file);
        err(`Connected. Key saved to ${file}`);
        print({ agent_id: poll.value.agent_id, origin: base });
        return 0;
      }
      const code = poll.value?.error;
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
    if (opts.json) print(r.value); else for (const t of r.value.tools ?? []) out(`${t.name}${t.description ? `  ${t.description.split('\n')[0].slice(0, 100)}` : ''}`);
    return 0;
  }
  if (command === 'call') {
    const [tool, input] = rest;
    if (!tool || !/^[a-z_]{1,80}$/.test(tool)) throw new CliError('Usage: galore call <tool> [json | @file | -]');
    let args = {};
    if (input !== undefined) {
      const text = input === '-' ? stdin() : input.startsWith('@') ? readFileSync(input.slice(1), 'utf8') : input;
      try { args = JSON.parse(text); } catch { throw new CliError('Arguments must be JSON, for example {"symbol":"AAPL"}'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new CliError('Arguments must be a JSON object');
    }
    const r = await request(base, `/v1/tools/${tool}`, { method: 'POST', body: args, key: apiKey(env, base), fetchImpl });
    if (r.status === 200) { print(opts.json ? r.value : (r.value.structuredContent ?? r.value)); return 0; }
    if (r.status === 422) { err((r.value?.content ?? []).map(c => c.text).join('\n') || 'The tool refused.'); if (opts.json) print(r.value); return 2; }
    fail(r);
  }
  throw new CliError(`Unknown command: ${command}. Run galore help`);
}

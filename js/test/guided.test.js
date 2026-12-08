import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBot } from '../src/bot.js';
import { GUIDES } from '../src/bot/guides.js';
import { settingsFile } from '../src/bot/setup.js';

const bots = new URL('../../bots/', import.meta.url).pathname;

test('every sample has a guide that covers each setting it needs', () => {
  for (const f of ['binance', 'bitget', 'bybit', 'coinbase', 'hyperliquid', 'ibkr', 'kraken', 'mt5', 'oanda', 'okx', 'polymarket', 'robinhood-crypto', 'schwab', 'tastytrade', 'tradovate', 'webull']) {
    const text = readFileSync(join(bots, `${f}.mjs`), 'utf8');
    for (const [, name] of text.matchAll(/\benv\(\s*'([A-Z][A-Z0-9_]*)'\s*\)/g)) assert.ok(GUIDES[f]?.settings[name], `${f} ${name}`);
    for (const step of GUIDES[f].steps) assert.ok(step.length <= 110 && !step.includes('—'), `${f}: ${step}`);
  }
});

test('Schwab: asks only for App Key and Secret, signs in for the rest, and saves privately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-guided-')), cfg = join(dir, 'cfg');
  for (const f of ['schwab.mjs', '_shared.mjs', '_token.mjs']) copyFileSync(join(bots, f), join(dir, f));
  for (const k of ['SCHWAB_CLIENT_ID', 'SCHWAB_CLIENT_SECRET', 'SCHWAB_REFRESH_TOKEN', 'SCHWAB_ACCOUNT_NUMBER']) delete process.env[k];
  const asked = [], opened = [], outs = [];
  const answers = { 'Keep your saved Charles Schwab keys? (Enter for yes, n to enter new ones) ': '', 'App Key: ': 'app-key', 'Secret: ': 'app-secret', 'Copy the whole address from the address bar and paste it here: ': 'https://127.0.0.1/?code=C0DE%40&session=x', 'Which account should the bot use (1-2)? ': '2' };
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/oauth/token')) { assert.match(String(init.body), /grant_type=authorization_code&code=C0DE%40/); return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r' }), { status: 200 }); }
    if (url.endsWith('/accountNumbers')) return new Response(JSON.stringify([{ accountNumber: '11112222', hashValue: 'h1' }, { accountNumber: '33334444', hashValue: 'h2' }]), { status: 200 });
    return new Response('{}', { status: 401 });   // the key check after setup: no real Schwab here
  };
  await runBot(['setup', join(dir, 'schwab.mjs')], { env: { XDG_CONFIG_HOME: cfg }, fetchImpl, out: s => outs.push(s), ask: async (q, secret) => { asked.push([q, secret]); return answers[q]; }, browser: u => opened.push(u) });
  assert.deepEqual(asked.map(a => a[0]), Object.keys(answers).slice(1));
  assert.equal(asked[1][1], true);   // the Secret is not echoed
  assert.match(opened[0], /^https:\/\/api\.schwabapi\.com\/v1\/oauth\/authorize\?client_id=app-key&redirect_uri=https%3A%2F%2F127\.0\.0\.1$/);
  const file = settingsFile('schwab', { XDG_CONFIG_HOME: cfg });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).values, { SCHWAB_CLIENT_ID: 'app-key', SCHWAB_CLIENT_SECRET: 'app-secret', SCHWAB_REFRESH_TOKEN: 'r', SCHWAB_ACCOUNT_NUMBER: '33334444' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(outs.join('\n'), /Ready For Use/);
  // A week later: setup again only signs in; the App Key and Secret are not asked for.
  asked.length = 0;
  process.env.SCHWAB_REFRESH_TOKEN = 'stale-export';
  await runBot(['setup', join(dir, 'schwab.mjs')], { env: { XDG_CONFIG_HOME: cfg }, fetchImpl, out: () => {}, ask: async (q, secret) => { asked.push([q, secret]); return answers[q]; }, browser: () => {} });
  assert.deepEqual(asked.map(a => a[0]), ['Keep your saved Charles Schwab keys? (Enter for yes, n to enter new ones) ', 'Copy the whole address from the address bar and paste it here: ']);
  assert.equal(process.env.SCHWAB_REFRESH_TOKEN, 'r');
});

test('hidden answers never reach the screen, even after a backspace, and a pasted PEM key keeps every line', async () => {
  const { PassThrough } = await import('node:stream');
  const { terminalAsk } = await import('../src/bot/setup.js');
  const make = () => { const input = new PassThrough(); input.isTTY = true; input.setRawMode = () => input; const shown = []; const output = { write: s => { shown.push(s); return true; } }; return { input, output, shown }; };
  const a = make();
  const secret = terminalAsk(a.input, a.output)('Secret: ', true);
  a.input.write('hunter2X\u007f\u001b[D\r');
  assert.equal(await secret, 'hunter2');
  assert.ok(!a.shown.join('').includes('hunter'));
  assert.ok(a.shown.join('').endsWith('Secret: ' + '\u{1F512}'.repeat(7) + '\n'));
  const b = make();
  const pem = terminalAsk(b.input, b.output)('Private key: ', true, true);
  b.input.write('-----BEGIN EC PRIVATE KEY-----\r\nAAAA\r\nBBBB\r\n-----END EC PRIVATE KEY-----\r\n');
  assert.equal(await pem, '-----BEGIN EC PRIVATE KEY-----\nAAAA\nBBBB\n-----END EC PRIVATE KEY-----');
});

test('saved answers replace stale exports, but a freshly exported short-lived token wins', async () => {
  const { applySettings, settingsFile } = await import('../src/bot/setup.js');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-apply-')) }, file = settingsFile('tradovate', env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ values: { TRADOVATE_ACCESS_TOKEN: 'old', TRADOVATE_ACCOUNT_ID: '7' } }));
  const target = { TRADOVATE_ACCESS_TOKEN: 'fresh', TRADOVATE_ACCOUNT_ID: 'stale' };
  applySettings('tradovate', env, target);
  assert.deepEqual(target, { TRADOVATE_ACCESS_TOKEN: 'fresh', TRADOVATE_ACCOUNT_ID: '7' });
});

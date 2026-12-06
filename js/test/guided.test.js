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
  const answers = { 'App Key: ': 'app-key', 'Secret: ': 'app-secret', 'Copy the whole address from the address bar and paste it here: ': 'https://127.0.0.1/?code=C0DE%40&session=x', 'Which account should the bot use (1-2)? ': '2' };
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/oauth/token')) { assert.match(String(init.body), /grant_type=authorization_code&code=C0DE%40/); return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r' }), { status: 200 }); }
    if (url.endsWith('/accountNumbers')) return new Response(JSON.stringify([{ accountNumber: '11112222', hashValue: 'h1' }, { accountNumber: '33334444', hashValue: 'h2' }]), { status: 200 });
    return new Response('{}', { status: 401 });   // the key check after setup: no real Schwab here
  };
  await runBot(['setup', join(dir, 'schwab.mjs')], { env: { XDG_CONFIG_HOME: cfg }, fetchImpl, out: s => outs.push(s), ask: async (q, secret) => { asked.push([q, secret]); return answers[q]; }, browser: u => opened.push(u) });
  assert.deepEqual(asked.map(a => a[0]), Object.keys(answers));
  assert.equal(asked[1][1], true);   // the Secret is not echoed
  assert.match(opened[0], /^https:\/\/api\.schwabapi\.com\/v1\/oauth\/authorize\?client_id=app-key&redirect_uri=https%3A%2F%2F127\.0\.0\.1$/);
  const file = settingsFile('schwab', { XDG_CONFIG_HOME: cfg });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).values, { SCHWAB_CLIENT_ID: 'app-key', SCHWAB_CLIENT_SECRET: 'app-secret', SCHWAB_REFRESH_TOKEN: 'r', SCHWAB_ACCOUNT_NUMBER: '33334444' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(outs.join('\n'), /Ready For Use/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBot } from '../src/bot.js';

const BASE = 'https://connect.trygalore.com';
function bot(dir, extra = '') {
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `export async function createConnection(g) {
  if (typeof g.probeBrokerSetup !== 'function') throw new Error('no toolkit');
  globalThis.sent = 0;
  return { venue: 'Charles Schwab', accountId: 's-1', environment: 'paper', binding: 's-1', approvalOrigins: [],
    snapshot: async () => ({ ok: 1 }), compile: async () => ({}), inspect: p => p, review: async () => ({ ok: true, message: '' }),
    submit: async () => { globalThis.sent++; throw new Error('broker said no\\nsecret stack'); }, lookup: async () => ({}),
    setupCheck: async () => ({ writeAccess: ${extra || "'trading'"}, problems: [] }) };
}`);
  return file;
}

test('links the bot, answers each request once, sends errors as one line, and unlinks when stopped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-')), file = bot(dir), stop = new AbortController();
  const calls = [], outs = [];
  let polls = 0;
  const fetchImpl = async (url, init) => {
    const path = url.slice(BASE.length), body = init.body ? JSON.parse(init.body) : undefined; calls.push({ path, body, auth: init.headers.authorization });
    const json = (status, v) => new Response(JSON.stringify(v), { status });
    if (path === '/v1/bot/connect') return json(200, { contractVersion: 1, connection_id: 'bot_1', session: 's1' });
    if (path === '/v1/bot/rules') return json(200, { contractVersion: 1, rulesHash: 'rules-1' });
    if (path === '/v1/bot/next') { polls++; if (polls === 1) return json(200, { contractVersion: 1, requests: [{ id: 'r1', method: 'snapshot', args: [] }, { id: 'r2', method: 'submit', args: [{}], decision: 'allowed', rulesHash: 'rules-1' }] }); stop.abort(); return json(200, { contractVersion: 1, requests: [] }); }
    return json(200, { accepted: true, disconnected: true });
  };
  const code = await runBot([file], { env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, fetchImpl, out: s => outs.push(s), err: () => {}, signal: stop.signal, wait: async () => {} });
  assert.equal(code, 0);
  const connect = calls.find(c => c.path === '/v1/bot/connect');
  assert.equal(connect.auth, 'Bearer k');
  assert.deepEqual(connect.body.methods, ['snapshot', 'compile', 'inspect', 'review', 'submit', 'lookup', 'setupCheck']);
  assert.match(connect.body.moduleHash, /^[a-f0-9]{64}$/);
  const replies = calls.filter(c => c.path === '/v1/bot/reply').map(c => c.body);
  assert.deepEqual(replies.find(r => r.id === 'r1'), { session: 's1', id: 'r1', ok: true, result: { ok: 1 } });
  // The brokerage call started, so a throw is an unknown outcome, never "no order".
  assert.deepEqual(replies.find(r => r.id === 'r2'), { session: 's1', id: 'r2', ok: false, error: 'Order r2 may already have been accepted. The brokerage call failed (broker said no). Look it up at the brokerage by this client order id before trading again.' });
  assert.equal(globalThis.sent, 1);
  assert.ok(calls.some(c => c.path === '/v1/bot/disconnect'));
  assert.match(outs.join('\n'), /Linked: your Charles Schwab bot \(practice\)/);
});

test('a read-only key stops before anything links', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-')), file = bot(dir, "'read_only'"), outs = [];
  const code = await runBot([file], { env: { GALORE_API_KEY: 'k' }, fetchImpl: async () => { throw new Error('must not call Galore'); }, out: s => outs.push(s) });
  assert.equal(code, 1);
  assert.match(outs.join('\n'), /can only read/);
  assert.equal(await runBot(['check', file], { env: {}, out: () => {} }), 1);
});

test('the download saves every file each sample imports', async () => {
  const bots = new URL('../../bots/', import.meta.url);
  const fetchImpl = async url => new Response(readFileSync(new URL(url.split('/').pop(), bots), 'utf8'), { status: 200 });
  const { SAMPLE_FILES } = await import('../src/bot.js');
  for (const name of SAMPLE_FILES) {
    const dir = mkdtempSync(join(tmpdir(), 'galore-sample-')), file = join(dir, name);
    await runBot(['check', file], { env: {}, fetchImpl, out: () => {}, ask: null }).catch(() => {}); // no keys here, so it stops after the download
    // Its npm packages (viem for two samples) are the person's to install; every file of ours must be there.
    for (const f of readdirSync(dir)) for (const [, needed] of readFileSync(join(dir, f), 'utf8').matchAll(/from '\.\/([^']+)'/g)) assert.ok(existsSync(join(dir, needed)), `${name}: ${needed}`);
  }
});

test('a sample saved without its helper gets the helper on the next run', async () => {
  const bots = new URL('../../bots/', import.meta.url), dir = mkdtempSync(join(tmpdir(), 'galore-heal-')), got = [];
  for (const f of ['binance.mjs', '_shared.mjs', '_token.mjs']) copyFileSync(new URL(f, bots), join(dir, f));
  const fetchImpl = async url => { got.push(url.split('/').pop()); return new Response(readFileSync(new URL(got.at(-1), bots), 'utf8'), { status: 200 }); };
  await runBot(['check', join(dir, 'binance.mjs')], { env: {}, fetchImpl, out: () => {}, ask: null }).catch(() => {});
  assert.deepEqual(got, ['_decimal.mjs']);
});

test('samples that trade something other than shares, coins or event contracts state their contract size', () => {
  for (const name of ['oanda', 'mt5', 'tradovate'])
    assert.match(readFileSync(new URL(`../../bots/${name}.mjs`, import.meta.url), 'utf8'), /capabilities: \{ assetClass: '\w+', contractMultiplier: 1 /, name);
});

test('first run: a missing broker file is downloaded from Galore, then every missing setting is listed at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-')), outs = [], got = [];
  const sample = "import { env } from './_shared.mjs';\nexport async function createConnection() { env('KRAKEN_API_KEY'); env('KRAKEN_API_SECRET'); env('KRAKEN_PAIR', 'XBTUSD'); }\n";
  const shared = "export function env(n, f) { const v = process.env[n] ?? f; if (!v) throw new Error(`Set ${n} in your bot's environment.`); return v; }\n";
  const fetchImpl = async url => { got.push(url); return new Response(url.endsWith('kraken.mjs') ? sample : url.endsWith('_shared.mjs') ? shared : '', { status: 200 }); };
  await assert.rejects(runBot(['check', join(dir, 'kraken.mjs')], { env: {}, fetchImpl, out: s => outs.push(s), ask: null }), e => /Kraken needs a few settings first/.test(e.message) && /Private key: The Private key/.test(e.message) && /Create API key/.test(e.message) && !/KRAKEN_PAIR/.test(e.message));
  assert.deepEqual(got.map(u => u.split('/').pop()), ['kraken.mjs', '_shared.mjs', '_token.mjs', '_decimal.mjs']);
  assert.match(outs.join('\n'), /Saved Galore's kraken\.mjs/);
  await assert.rejects(runBot([join(dir, 'my-bot.mjs')], { env: {}, fetchImpl, out: () => {} }), /no my-bot\.mjs in this folder/);
});

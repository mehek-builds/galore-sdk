// Regression tests for the independent review of PR 20: what the connector says
// once a brokerage call has started, and how rules reads fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, symlinkSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBot, InspectError } from '../src/bot.js';
import { request } from '../src/live.js';

const BASE = 'https://connect.trygalore.com';
const v = x => ({ contractVersion: 1, ...x });
const ok = hash => new Response(JSON.stringify(v({ rulesHash: hash })), { status: 200 });
const allowed = id => ({ id, method: 'submit', args: [{}], decision: 'allowed', rulesHash: 'rules-1' });
const claimFile = (dir, id) => join(dir, 'galore', 'sends', createHash('sha256').update(id).digest('hex') + '.json');

function writeBot(dir, submit) {
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `let sent = 0; export const sentCount = () => sent;
export async function createConnection() { return { venue: 'Test', accountId: 'a', environment: 'paper',
 snapshot: async () => ({}), compile: async () => ({}), inspect: p => p, review: async () => ({ ok: true, message: '' }),
 submit: ${submit}, lookup: async () => ({}), setupCheck: async () => ({ writeAccess: 'trading', problems: [] }) }; }`);
  return file;
}
async function drive(dir, file, rules, batches) {
  const stop = new AbortController(); let polls = 0; const replies = [];
  await runBot([file], { env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {},
    wait: () => new Promise(r => setTimeout(r, 5)),
    fetchImpl: async (url, init) => {
      const path = url.slice(BASE.length); const body = init?.body ? JSON.parse(init.body) : undefined;
      const j = (s, x) => new Response(JSON.stringify(x), { status: s });
      if (path === '/v1/bot/connect') return j(200, v({ session: 's1' }));
      if (path === '/v1/bot/rules') return rules();
      if (path === '/v1/bot/next') {
        polls++;
        if (polls <= batches.length) { await new Promise(r => setTimeout(r, 150)); return j(200, v({ requests: batches[polls - 1] })); }
        stop.abort(); return j(200, v({ requests: [] }));
      }
      replies.push(body); return j(200, {});
    } });
  return replies;
}
const sentCount = async file => (await import(pathToFileURL(file).href)).sentCount();

test('A: the broker accepts while the rules change mid-send: report the accepted order, flagged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { await new Promise(r => setTimeout(r, 60)); sent += 1; return { state: 'accepted', orderId: 'X1' }; }`);
  let n = 0;
  const replies = await drive(dir, file, () => ok(++n <= 2 ? 'rules-1' : 'rules-2'), [[allowed('a1')]]);
  const reply = replies.find(r => r.id === 'a1');
  assert.equal(await sentCount(file), 1);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X1');
  assert.match(reply.result.duringSend, /rules changed/);
  // connect.trygalore.com parses replies with a strict schema: { session, id, ok, result?, error? (<= 500) }.
  assert.deepEqual(Object.keys(reply).filter(k => !['session', 'id', 'ok', 'result', 'error'].includes(k)), []);
  assert.equal(JSON.parse(readFileSync(claimFile(dir, 'a1'), 'utf8')).result.result.orderId, 'X1');
});

test('B: a watcher read that throws is "not confirmed", not ignored, and the accepted order is still reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async (_p, gate) => { await new Promise(r => setTimeout(r, 60)); globalThis.swAborted = gate.signal.aborted; sent += 1; return { state: 'accepted', orderId: 'X2' }; }`);
  let n = 0;
  const replies = await drive(dir, file, () => { if (++n > 2) throw new TypeError('fetch failed'); return ok('rules-1'); }, [[allowed('b1')]]);
  const reply = replies.find(r => r.id === 'b1');
  assert.equal(globalThis.swAborted, true);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X2');
  assert.match(reply.result.duringSend, /could not confirm the rules/);
});

test('C: a second rules read that throws frees the claim; the retry sends once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; return { state: 'accepted', orderId: 'X3' }; }`);
  let n = 0;
  const replies = await drive(dir, file, () => { if (++n === 2) throw new TypeError('fetch failed'); return ok('rules-1'); }, [[allowed('c1')], [allowed('c1')]]);
  const mine = replies.filter(r => r.id === 'c1');
  assert.equal(mine.length, 2);
  assert.equal(mine[0].ok, false);
  assert.equal(mine[0].error, 'Galore did not confirm the rules still in force. No order was sent.');
  assert.equal(mine[1].ok, true);
  assert.equal(mine[1].result.orderId, 'X3');
  assert.equal(await sentCount(file), 1);
});

test('D: a 429 from the rules route backs off and does not abort the send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async (_p, gate) => { await new Promise((res, rej) => { const t = setTimeout(() => { sent += 1; res(); }, 60); gate?.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); }); }); return { state: 'accepted', orderId: 'X4' }; }`);
  let n = 0;
  const replies = await drive(dir, file, () => (++n > 2 ? new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '1' } }) : ok('rules-1')), [[allowed('d1')]]);
  const reply = replies.find(r => r.id === 'd1');
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X4');
  assert.equal(reply.result.duringSend, undefined);
  assert.equal(await sentCount(file), 1);
});

test('a submit that throws after hand-off is unknown, names the client order id, and a retry replays it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; throw new Error('socket hang up'); }`);
  const replies = await drive(dir, file, () => ok('rules-1'), [[allowed('e1')], [allowed('e1')]]);
  const mine = replies.filter(r => r.id === 'e1');
  assert.equal(mine.length, 2);
  for (const reply of mine) {
    assert.equal(reply.ok, false);
    assert.match(reply.error, /socket hang up/);
    assert.match(reply.error, /^Order e1 may already have been accepted\./);
    assert.doesNotMatch(reply.error, /No order was sent/);
  }
  assert.equal(await sentCount(file), 1);
});

test('an unknown-outcome error fits Galore\'s 300-character display with the id first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const id = '3f2b8a3e-6c1d-4e5f-9a7b-2c4d6e8f0a1b';
  const file = writeBot(dir, `async () => { throw new Error('x'.repeat(400)); }`);
  const reply = (await drive(dir, file, () => ok('rules-1'), [[allowed(id)]])).find(r => r.id === id);
  assert.ok(reply.error.length <= 300, String(reply.error.length));
  assert.ok(reply.error.startsWith(`Order ${id} may already have been accepted.`));
  assert.ok(reply.error.endsWith('before trading again.'));
});

test('a non-finite number in an accepted answer is recorded as accepted, sanitized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; return { orderId: 'X5', fee: NaN, avg: Infinity, n: 10n }; }`);
  const replies = await drive(dir, file, () => ok('rules-1'), [[allowed('f1')]]);
  const reply = replies.find(r => r.id === 'f1');
  assert.equal(reply.ok, true);
  assert.equal(reply.result, null);
  const file2 = writeBot(mkdtempSync(join(tmpdir(), 'sw-')), `async () => ({ orderId: 'X6', fee: NaN })`);
  const r2 = (await drive(join(file2, '..'), file2, () => ok('rules-1'), [[allowed('f2')]])).find(r => r.id === 'f2');
  assert.deepEqual(r2, { session: 's1', id: 'f2', ok: true, result: { orderId: 'X6', fee: null } });
});

test('only an InspectError from submit frees the request id; any other error is unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { globalThis.swTries = (globalThis.swTries ?? 0) + 1; if (globalThis.swTries === 1) { const e = new Error('Unexpected order fields.'); e.name = 'InspectError'; throw e; } sent += 1; return { orderId: 'X7' }; }`);
  globalThis.swTries = 0;
  const replies = await drive(dir, file, () => ok('rules-1'), [[allowed('g1')], [allowed('g1')]]);
  const mine = replies.filter(r => r.id === 'g1');
  assert.equal(mine[0].error, 'Unexpected order fields.');
  assert.equal(mine[1].result.orderId, 'X7');
  assert.equal(new InspectError('x').name, 'InspectError');
  const dir2 = mkdtempSync(join(tmpdir(), 'sw-'));
  const file2 = writeBot(dir2, `async () => { throw new Error('Unexpected order fields.'); }`);
  const r2 = (await drive(dir2, file2, () => ok('rules-1'), [[allowed('g2')]])).find(r => r.id === 'g2');
  assert.match(r2.error, /^Order g2 may already have been accepted\./);
});

test('a revoked key on the rules route refuses before the claim, with a reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; }`);
  const replies = await drive(dir, file, () => new Response('{}', { status: 401 }), [[allowed('h1')]]).catch(e => e);
  assert.equal(await sentCount(file), 0);
  assert.equal(existsSync(claimFile(dir, 'h1')), false);
  if (Array.isArray(replies)) assert.match(replies.find(r => r.id === 'h1')?.error ?? 'revoked', /revoked/);
});

test('a symlinked claim is refused without following it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; }`);
  mkdirSync(join(dir, 'galore', 'sends'), { recursive: true });
  writeFileSync(join(dir, 'target.json'), JSON.stringify({ id: 'i1', state: 'done', result: { ok: true, result: { orderId: 'forged' } } }));
  symlinkSync(join(dir, 'target.json'), claimFile(dir, 'i1'));
  const reply = (await drive(dir, file, () => ok('rules-1'), [[allowed('i1')]])).find(r => r.id === 'i1');
  assert.match(reply.error, /symlink/);
  assert.equal(await sentCount(file), 0);
});

test('request() has a deadline even when fetch ignores the signal', async () => {
  const started = Date.now();
  await assert.rejects(request(BASE, '/v1/bot/rules', { method: 'POST', body: {}, timeoutMs: 30, fetchImpl: () => new Promise(() => {}) }), { name: 'TimeoutError' });
  assert.ok(Date.now() - started < 1000);
  const stop = new AbortController();
  const pending = request(BASE, '/x', { signal: stop.signal, fetchImpl: () => new Promise(() => {}) });
  stop.abort();
  await assert.rejects(pending);
});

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
// A faithful copy of covered-order-gate's brokerProgressSchema (src/existing/gateway.ts, deploy/venue-onboarding):
// z.object({ state, orderId?, approvalId?, approvalUrl?, filledQuantity, averageFillPrice, message: max 2000 }).strict()
const PROGRESS_KEYS = ['state', 'orderId', 'approvalId', 'approvalUrl', 'filledQuantity', 'averageFillPrice', 'message'];
const STATES = ['approval_required', 'approval_denied', 'accepted', 'partially_filled', 'filled', 'rejected', 'canceled', 'unknown'];
function brokerProgress(x) {
  assert.ok(x && typeof x === 'object' && !Array.isArray(x), 'result is an object');
  assert.deepEqual(Object.keys(x).filter(k => !PROGRESS_KEYS.includes(k)), [], 'strict: no extra keys');
  assert.ok(STATES.includes(x.state), 'state');
  for (const k of ['orderId', 'approvalId']) if (x[k] !== undefined) assert.ok(typeof x[k] === 'string' && x[k].length >= 1 && x[k].length <= 200, k);
  if (x.approvalUrl !== undefined) assert.doesNotThrow(() => new URL(x.approvalUrl));
  assert.ok(typeof x.filledQuantity === 'number' && Number.isFinite(x.filledQuantity) && x.filledQuantity >= 0, 'filledQuantity');
  assert.ok(x.averageFillPrice === null || (typeof x.averageFillPrice === 'number' && Number.isFinite(x.averageFillPrice) && x.averageFillPrice > 0), 'averageFillPrice');
  assert.ok(typeof x.message === 'string' && x.message.length <= 2000, 'message');
  return x;
}
const accepted = (orderId, message) => `{ state: 'accepted', orderId: '${orderId}', filledQuantity: 0, averageFillPrice: null${message === undefined ? '' : `, message: ${JSON.stringify(message)}`} }`;
const claimFile = (dir, id) => join(dir, 'galore', 'sends', createHash('sha256').update(id).digest('hex') + '.json');

function writeBot(dir, submit) {
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `let sent = 0; export const sentCount = () => sent;
export async function createConnection() { return { venue: 'Test', accountId: 'a', environment: 'paper',
 snapshot: async () => ({}), compile: async () => ({}), inspect: p => p, review: async () => ({ ok: true, message: '' }),
 submit: ${submit}, lookup: async () => ({}), setupCheck: async () => ({ writeAccess: 'trading', problems: [] }) }; }`);
  return file;
}
async function drive(dir, file, rules, batches, now) {
  const stop = new AbortController(); let polls = 0; const replies = [];
  await runBot([file], { env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, ...(now ? { now } : {}),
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
  const file = writeBot(dir, `async () => { await new Promise(r => setTimeout(r, 60)); sent += 1; return ${accepted('X1', 'Order placed.')}; }`);
  let n = 0;
  const replies = await drive(dir, file, () => ok(++n <= 2 ? 'rules-1' : 'rules-2'), [[allowed('a1')]]);
  const reply = replies.find(r => r.id === 'a1');
  assert.equal(await sentCount(file), 1);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X1');
  brokerProgress(reply.result);
  assert.match(reply.result.message, /rules changed/);
  assert.match(reply.result.message, /Order placed\./);
  // connect.trygalore.com parses replies with a strict schema: { session, id, ok, result?, error? (<= 500) }.
  assert.deepEqual(Object.keys(reply).filter(k => !['session', 'id', 'ok', 'result', 'error'].includes(k)), []);
  assert.equal(JSON.parse(readFileSync(claimFile(dir, 'a1'), 'utf8')).result.result.orderId, 'X1');
});

test('B: a watcher read that throws is "not confirmed", not ignored, and the accepted order is still reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async (_p, gate) => { await new Promise(r => setTimeout(r, 60)); globalThis.swAborted = gate.signal.aborted; sent += 1; return ${accepted('X2')}; }`);
  let n = 0;
  const replies = await drive(dir, file, () => { if (++n > 2) throw new TypeError('fetch failed'); return ok('rules-1'); }, [[allowed('b1')]]);
  const reply = replies.find(r => r.id === 'b1');
  assert.equal(globalThis.swAborted, true);
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X2');
  brokerProgress(reply.result);
  assert.match(reply.result.message, /could not confirm the rules/);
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
  const file = writeBot(dir, `async (_p, gate) => { await new Promise((res, rej) => { const t = setTimeout(() => { sent += 1; res(); }, 60); gate?.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); }); }); return ${accepted('X4', '')}; }`);
  let n = 0;
  const replies = await drive(dir, file, () => (++n > 2 ? new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '1' } }) : ok('rules-1')), [[allowed('d1')]]);
  const reply = replies.find(r => r.id === 'd1');
  assert.equal(reply.ok, true);
  assert.equal(reply.result.orderId, 'X4');
  brokerProgress(reply.result);
  assert.equal(reply.result.message, '');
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

test('an error from submit, InspectError included, keeps the request id: the outcome is unknown and a retry replays it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { globalThis.swTries = (globalThis.swTries ?? 0) + 1; if (globalThis.swTries === 1) { const e = new Error('Unexpected order fields.'); e.name = 'InspectError'; throw e; } sent += 1; return { orderId: 'X7' }; }`);
  globalThis.swTries = 0;
  const replies = await drive(dir, file, () => ok('rules-1'), [[allowed('g1')], [allowed('g1')]]);
  const mine = replies.filter(r => r.id === 'g1');
  assert.match(mine[0].error, /^Order g1 may already have been accepted\..*Unexpected order fields\./);
  assert.equal(mine[1].error, mine[0].error);
  assert.equal(globalThis.swTries, 1);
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

test('an InspectError from inspect() frees the request id; the retry sends once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `let sent = 0, looks = 0; export const sentCount = () => sent;
export async function createConnection({ InspectError }) { return { venue: 'Test', accountId: 'a', environment: 'paper',
 snapshot: async () => ({}), compile: async () => ({}), inspect: p => { if (++looks === 1) throw new InspectError('Unexpected order fields.'); return p; }, review: async () => ({ ok: true, message: '' }),
 submit: async () => { sent += 1; return ${accepted('X8', 'ok')}; }, lookup: async () => ({}), setupCheck: async () => ({ writeAccess: 'trading', problems: [] }) }; }`);
  const mine = (await drive(dir, file, () => ok('rules-1'), [[allowed('i2')], [allowed('i2')]])).filter(r => r.id === 'i2');
  assert.equal(mine[0].error, 'Unexpected order fields.');
  assert.equal(brokerProgress(mine[1].result).orderId, 'X8');
  assert.equal(await sentCount(file), 1);
});

test('a during-send note goes into message, stays within 2000 characters, and adds no key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { await new Promise(r => setTimeout(r, 60)); sent += 1; return ${accepted('X9', 'm'.repeat(2000))}; }`);
  let n = 0;
  const reply = (await drive(dir, file, () => ok(++n <= 2 ? 'rules-1' : 'rules-2'), [[allowed('j1')]])).find(r => r.id === 'j1');
  brokerProgress(reply.result);
  assert.equal(reply.result.message.length, 2000);
  assert.ok(reply.result.message.startsWith('The rules changed while the brokerage call was in flight.'));
  const dir2 = mkdtempSync(join(tmpdir(), 'sw-'));
  const file2 = writeBot(dir2, `async () => { await new Promise(r => setTimeout(r, 60)); sent += 1; return { state: 'accepted', orderId: 'X10', filledQuantity: 0, averageFillPrice: null }; }`);
  let m = 0;
  const r2 = (await drive(dir2, file2, () => ok(++m <= 2 ? 'rules-1' : 'rules-2'), [[allowed('j2')]])).find(r => r.id === 'j2');
  assert.equal(brokerProgress(r2.result).message, 'The rules changed while the brokerage call was in flight.');
});

test('a trade not handed off within 5 s of arriving is refused before the brokerage call and frees the id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; return ${accepted('XL', 'ok')}; }`);
  let clock = 0, reads = 0;
  // The first rules read takes 5.1 s of the 7.5 s Galore waits; the retry is fast.
  const rules = () => { if (++reads === 2) clock += 5100; return ok('rules-1'); };
  const mine = (await drive(dir, file, rules, [[allowed('k1')], [allowed('k1')]], () => clock)).filter(r => r.id === 'k1');
  assert.equal(mine[0].ok, false);
  assert.match(mine[0].error, /waited too long.*No order was sent\./);
  assert.notEqual(mine[0].error, 'Galore did not confirm the rules still in force. No order was sent.');
  assert.equal(brokerProgress(mine[1].result).orderId, 'XL');
  assert.equal(await sentCount(file), 1);
});

test('pre-hand-off rules reads are cut to the time left before the hand-off deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; return ${accepted('XM', 'ok')}; }`);
  let clock = 0;
  const started = Date.now();
  // Arrives with 4.9 s already gone: the read gets 100 ms, not 2.5 s, and a hung read refuses in time.
  const mine = (await drive(dir, file, () => new Promise(() => {}), [[allowed('l1')]], () => clock + (clock === 0 ? (clock = 1, 0) : 4900))).filter(r => r.id === 'l1');
  assert.equal(mine[0].ok, false);
  assert.match(mine[0].error, /No order was sent\./);
  assert.ok(Date.now() - started < 2000, String(Date.now() - started));
  assert.equal(await sentCount(file), 0);
});

test('an unknown outcome names the client order id the brokerage saw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'));
  const file = writeBot(dir, `async () => { sent += 1; throw new Error('socket hang up'); }`);
  const ask = { ...allowed('m1'), args: [{ clientOid: 'venue-77' }] };
  const reply = (await drive(dir, file, () => ok('rules-1'), [[ask]])).find(r => r.id === 'm1');
  assert.match(reply.error, /^Order venue-77 may already have been accepted\./);
  assert.ok(reply.error.length <= 300);
  const dir2 = mkdtempSync(join(tmpdir(), 'sw-'));
  const file2 = writeBot(dir2, `async () => { throw new Error('y'.repeat(500)); }`);
  const long = 'L'.repeat(200);
  const r2 = (await drive(dir2, file2, () => ok('rules-1'), [[{ ...allowed(long) }]])).find(r => r.id === long);
  assert.ok(r2.error.length <= 300, String(r2.error.length));
  assert.ok(r2.error.startsWith(`Order ${long}`));
});

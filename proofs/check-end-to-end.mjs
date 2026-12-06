// Replay the EndToEnd.tla counterexamples against js/src/bot.js and js/src/index.js.
// Exit 0 when those findings still happen and a read_only key still does not submit.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBot } from '../js/src/bot.js';
import { Galore } from '../js/src/index.js';

const base = 'https://connect.trygalore.com';
const json = (status, value) => new Response(JSON.stringify(value), { status });

function writeBot(dir, { access = 'trading', submit } = {}) {
  const file = join(dir, 'bot.mjs');
  const body = submit ?? 'async () => { sent += 1; }';
  writeFileSync(file, `let sent = 0;
export const sentCount = () => sent;
export async function createConnection() {
  return { venue: 'Test', accountId: 'a', environment: 'paper',
    snapshot: async () => ({}), compile: async () => ({}), inspect: p => p,
    review: async () => ({ ok: true }), submit: ${body}, lookup: async () => ({}),
    setupCheck: async () => ({ writeAccess: ${JSON.stringify(access)}, problems: [] }) };
}`);
  return file;
}

async function runOnce(file, replies) {
  const stop = new AbortController();
  let n = 0;
  const seen = [];
  await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url, init) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') {
        seen.push(init.body ? JSON.parse(init.body) : null);
        return json(200, { session: 's1', contractVersion: 2 });
      }
      if (path === '/v1/bot/next') {
        const body = replies[n] ?? null;
        n += 1;
        if (body === null) { stop.abort(); return json(200, { requests: [] }); }
        return json(body.status, body.value);
      }
      return json(200, {});
    },
  });
  return seen;
}

const stopped = await new Galore({
  fetch: async () => json(200, { decision: 'stopped', summary: 'no', checks: [], practice: true }),
}).check('bot', { agents: ['bot'] }, { instrument: 'AAPL' });
assert.equal(stopped.decision, 'stopped');

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir);
  const connectBodies = await runOnce(file, [
    { status: 200, value: { requests: [{ id: 'r', method: 'submit', args: [{ contractVersion: 2 }] }] } },
  ]);
  assert.equal(connectBodies[0].contractVersion, undefined);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  console.log('FINDING RulesInForce / NoSendOnSkew: check() returned stopped, the connect body has no contract version, and bot.submit still ran.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir);
  await runOnce(file, [
    { status: 200, value: { requests: [{ id: 'r1', method: 'submit', args: [{}] }] } },
    { status: 200, value: { requests: [{ id: 'r2', method: 'submit', args: [{}] }] } },
  ]);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 2);
  console.log('FINDING OneOrder: two next responses each carried submit, and bot.submit ran twice.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  let release;
  const file = writeBot(dir, { submit: 'async () => { await new Promise(r => { globalThis.release = r; }); sent += 1; }' });
  const stop = new AbortController();
  let polls = 0;
  const pending = runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') return json(200, { session: 's1' });
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return json(200, { requests: [{ id: 'r', method: 'submit', args: [{}] }] });
        return json(401, { message: 'revoked' });
      }
      return json(200, {});
    },
  });
  await assert.rejects(pending, /revoked/);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
  globalThis.release();
  await new Promise(r => setImmediate(r));
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  console.log('FINDING NoSendAfterAck: the 401 was thrown, then the in-flight bot.submit finished.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir, { access: 'read_only' });
  const stop = new AbortController();
  let called = 0;
  let waits = 0;
  const code = await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {},
    wait: async () => { waits += 1; if (waits > 2) stop.abort(); },
    fetchImpl: async () => { called += 1; throw new Error('sent'); },
  });
  assert.equal(code, 1);
  assert.equal(called, 0);
  console.log('A read_only key still does not submit.');
}

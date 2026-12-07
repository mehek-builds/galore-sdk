// Properties of js/src/bot.js runBot that hold on the current code.
// Exit 1 when a removed guard lets a blocked or revoked run submit.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBot } from '../js/src/bot.js';

const base = 'https://connect.trygalore.com';

function writeBot(dir, access) {
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `let sent = 0;
export const sentCount = () => sent;
export async function createConnection() {
  return { venue: 'Test', accountId: 'a', environment: 'paper',
    snapshot: async () => ({}), compile: async () => ({}), inspect: p => p,
    review: async () => ({ ok: true }), submit: async () => { sent += 1; }, lookup: async () => ({}),
    setupCheck: async () => ({ writeAccess: ${JSON.stringify(access)}, problems: [] }) };
}`);
  return file;
}

const json = (status, value) => new Response(JSON.stringify(value), { status });

for (const access of ['read_only', 'not_accepted']) {
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-'));
  const file = writeBot(dir, access);
  let called = false;
  const code = await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, out() {}, err() {},
    fetchImpl: async () => { called = true; throw new Error('sent'); },
  });
  assert.equal(code, 1, access);
  assert.equal(called, false, access);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
}

{
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-'));
  const file = writeBot(dir, 'trading');
  const stop = new AbortController();
  let waits = 0;
  await assert.rejects(runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {},
    wait: async () => { waits += 1; if (waits > 2) stop.abort(); },
    fetchImpl: async (url) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') return json(200, { session: 's1', contractVersion: 1 });
      if (path === '/v1/bot/next') return json(401, { message: 'revoked' });
      return json(200, {});
    },
  }), /revoked/);
  assert.equal(waits, 0);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
}

{
  const dir = mkdtempSync(join(tmpdir(), 'galore-bot-'));
  const file = writeBot(dir, 'trading');
  const stop = new AbortController();
  let waits = 0;
  const paths = [];
  await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {},
    wait: async () => { waits += 1; if (waits >= 2) stop.abort(); },
    fetchImpl: async (url) => {
      paths.push(url.slice(base.length));
      return json(409, { session: 'stolen', message: 'Another computer has this bot linked.' });
    },
  });
  assert.deepEqual(paths, ['/v1/bot/connect', '/v1/bot/connect']);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
}

console.log('ReadOnlyNeverSubmits, NoSubmitAfterRevoke, WaitingNeverSubmits hold.');

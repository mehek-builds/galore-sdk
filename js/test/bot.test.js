import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
    if (path === '/v1/bot/connect') return json(200, { connection_id: 'bot_1', session: 's1' });
    if (path === '/v1/bot/next') { polls++; if (polls === 1) return json(200, { requests: [{ id: 'r1', method: 'snapshot', args: [] }, { id: 'r2', method: 'submit', args: [{}] }] }); stop.abort(); return json(200, { requests: [] }); }
    return json(200, { accepted: true, disconnected: true });
  };
  const code = await runBot([file], { env: { GALORE_API_KEY: 'k' }, fetchImpl, out: s => outs.push(s), err: () => {}, signal: stop.signal, wait: async () => {} });
  assert.equal(code, 0);
  const connect = calls.find(c => c.path === '/v1/bot/connect');
  assert.equal(connect.auth, 'Bearer k');
  assert.deepEqual(connect.body.methods, ['snapshot', 'compile', 'inspect', 'review', 'submit', 'lookup', 'setupCheck']);
  assert.match(connect.body.moduleHash, /^[a-f0-9]{64}$/);
  const replies = calls.filter(c => c.path === '/v1/bot/reply').map(c => c.body);
  assert.deepEqual(replies.find(r => r.id === 'r1'), { session: 's1', id: 'r1', ok: true, result: { ok: 1 } });
  assert.deepEqual(replies.find(r => r.id === 'r2'), { session: 's1', id: 'r2', ok: false, error: 'broker said no' });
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

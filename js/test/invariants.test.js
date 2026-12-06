import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBot } from '../src/bot.js';
import { settleFill } from '../../bots/_decimal.mjs';
import { pageAsk } from '../src/bot/page.js';
import { request as httpRequest } from 'node:http';

const BASE = 'https://connect.trygalore.com';
const RULES = 'rules-1';
const versioned = value => ({ contractVersion: 1, ...value });
const allowed = (id, args = [{}]) => ({ id, method: 'submit', args, decision: 'allowed', rulesHash: RULES });

function writeBot(dir, { access = 'trading', snapshot = '() => ({ ok: 1 })', count = false } = {}) {
  const file = join(dir, 'bot.mjs');
  writeFileSync(file, `let sent = 0;
export const sentCount = () => sent;
export async function createConnection() {
  return { venue: 'Test', accountId: 'a', environment: 'paper',
    snapshot: async ${snapshot}, compile: async () => ({}), inspect: p => p, review: async () => ({ ok: true, message: '' }),
    submit: async () => { sent += 1; }, lookup: async () => ({}),
    setupCheck: async () => ({ writeAccess: ${JSON.stringify(access)}, problems: [] }) };
}`);
  return file;
}

function responder(handler) {
  return async (url, init) => {
    const path = url.slice(BASE.length);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const [status, value] = await handler(path, body, init);
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  };
}

test('an order is sent only when the fresh rules hash matches an allowed decision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  let polls = 0;
  const replies = [];
  const code = await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: responder((path, body) => {
      if (path === '/v1/bot/connect') return [200, versioned({ session: 's1' })];
      if (path === '/v1/bot/rules') return [200, versioned({ rulesHash: RULES })];
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return [200, versioned({ requests: [
          allowed('ok', [{ instrument: 'AAPL', quantity: 100, limitPrice: 1 }]),
          { id: 'stopped', method: 'submit', args: [{}], decision: 'stopped', rulesHash: RULES },
          { id: 'stale', method: 'submit', args: [{}], decision: 'allowed', rulesHash: 'old' },
          { id: 'missing', method: 'submit', args: [{}] },
        ] })];
        stop.abort();
        return [200, versioned({ requests: [] })];
      }
      replies.push(body);
      return [200, { accepted: true }];
    }),
  });
  assert.equal(code, 0);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  assert.equal(replies.find(item => item.id === 'stopped').error, 'Galore did not allow this trade. No order was sent.');
  assert.equal(replies.find(item => item.id === 'stale').error, 'The rules changed since this trade was allowed. No order was sent.');
  assert.equal(replies.find(item => item.id === 'missing').error, 'Galore did not allow this trade. No order was sent.');
});

test('a second delivery of the same request does not call the brokerage again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  let polls = 0;
  const replies = [];
  await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url, init) => {
      const path = url.slice(BASE.length);
      const body = init?.body ? JSON.parse(init.body) : undefined;
      const json = (status, value) => new Response(JSON.stringify(value), { status });
      if (path === '/v1/bot/connect') return json(200, versioned({ session: 's1' }));
      if (path === '/v1/bot/rules') return json(200, versioned({ rulesHash: RULES }));
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return json(200, versioned({ requests: [allowed('same')] }));
        const bot = await import(pathToFileURL(file).href);
        while (bot.sentCount() < 1) await new Promise(resolve => setImmediate(resolve));
        if (polls === 2) return json(200, versioned({ requests: [allowed('same')] }));
        stop.abort();
        return json(200, versioned({ requests: [] }));
      }
      replies.push(body);
      return json(200, {});
    },
  });
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  const same = replies.filter(item => item.id === 'same');
  assert.equal(same.length, 2);
  assert.ok(same.every(item => item.ok === true));
});

test('a lost reply is not retried by the connector', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  let polls = 0;
  await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url, init) => {
      const path = url.slice(BASE.length);
      if (path === '/v1/bot/connect') return new Response(JSON.stringify(versioned({ session: 's1' })), { status: 200 });
      if (path === '/v1/bot/rules') return new Response(JSON.stringify(versioned({ rulesHash: RULES })), { status: 200 });
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return new Response(JSON.stringify(versioned({ requests: [allowed('r')] })), { status: 200 });
        stop.abort();
        return new Response(JSON.stringify(versioned({ requests: [] })), { status: 200 });
      }
      if (path === '/v1/bot/reply') throw new TypeError('socket hang up');
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
});

test('a 401 on the poll submits nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir);
  await assert.rejects(runBot([file], {
    env: { GALORE_API_KEY: 'k' }, out() {}, err() {}, wait: async () => {},
    fetchImpl: responder(path => path === '/v1/bot/connect' ? [200, versioned({ session: 's1' })] : [401, { message: 'revoked' }]),
  }), /revoked/);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
});

test('read_only and not_accepted never connect; signed_in and unknown do', async () => {
  for (const access of ['read_only', 'not_accepted']) {
    const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
    const file = writeBot(dir, { access });
    let called = false;
    const code = await runBot([file], { env: { GALORE_API_KEY: 'k' }, out() {}, err() {}, fetchImpl: async () => { called = true; throw new Error('sent'); } });
    assert.equal(code, 1);
    assert.equal(called, false);
  }
  for (const access of ['signed_in', 'unknown', 'trading']) {
    const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
    const file = writeBot(dir, { access });
    const stop = new AbortController();
    const calls = [];
    await runBot([file], {
      env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
      fetchImpl: responder(path => {
        calls.push(path);
        if (path === '/v1/bot/connect') return [200, versioned({ session: 's1' })];
        stop.abort();
        return [200, versioned({ requests: [] })];
      }),
    });
    assert.ok(calls.includes('/v1/bot/connect'), access);
  }
});

test('a 409 while connecting does not adopt the other session or submit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  let waits = 0;
  const paths = [];
  const code = await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {},
    wait: async () => { waits += 1; if (waits >= 2) stop.abort(); },
    fetchImpl: responder(path => {
      paths.push(path);
      return [409, { session: 'stolen', message: 'Another computer has this bot linked.' }];
    }),
  });
  assert.equal(code, 0);
  assert.deepEqual(paths, ['/v1/bot/connect', '/v1/bot/connect']);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
});

test('a non-finite bot answer is an error, not JSON null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galore-inv-'));
  const file = writeBot(dir, { snapshot: '() => ({ buyingPowerUsd: Infinity, feeUpperBoundUsd: NaN })' });
  const stop = new AbortController();
  let polls = 0;
  const replies = [];
  await runBot([file], {
    env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: responder((path, body) => {
      if (path === '/v1/bot/connect') return [200, versioned({ session: 's1' })];
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return [200, versioned({ requests: [{ id: 'r', method: 'snapshot', args: [] }] })];
        stop.abort();
        return [200, versioned({ requests: [] })];
      }
      replies.push(body);
      return [200, {}];
    }),
  });
  const reply = replies.find(item => item.id === 'r');
  assert.equal(reply.ok, false);
  assert.match(reply.error, /non-finite/);
  assert.equal(reply.result, undefined);
});

test('fill reporting: the known 1e-9 hole, and no hole above it', () => {
  assert.equal(settleFill({ side: 'buy', quantity: 1e-9, limitPrice: 100 }, 0, null).filledQuantity, 1e-9);
  fc.assert(fc.property(fc.double({ min: 1e-6, max: 1e6, noNaN: true }), quantity => {
    assert.equal(settleFill({ side: 'buy', quantity, limitPrice: 100 }, 0, null).filledQuantity, 0);
  }), { numRuns: 40 });
  const hair = 100 * 1e-9 * 0.5;
  assert.equal(settleFill({ side: 'buy', quantity: 1, limitPrice: 100 }, 1, 100 + hair).averageFillPrice, 100);
  assert.ok(settleFill({ side: 'buy', quantity: 1, limitPrice: 100 }, 1, 100.01).averageFillPrice > 100);
  assert.equal(settleFill({ side: 'sell', quantity: 1, limitPrice: 100 }, 1, 100 - hair).averageFillPrice, 100);
  assert.ok(settleFill({ side: 'sell', quantity: 1, limitPrice: 100 }, 1, 99).averageFillPrice < 100);
});

function raw(url, { method = 'GET', host, body, type } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: '127.0.0.1', port: u.port, path: u.pathname, method, headers: { host: host ?? u.host, ...(type ? { 'content-type': type } : {}) } }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('the keys page records only non-empty answers and refuses every other host', async () => {
  const ask = pageAsk({ browser() {}, timeoutMs: 10000 });
  try {
    const hosts = fc.sample(fc.domain(), 12);
    const blanks = fc.sample(fc.stringMatching(/^[ \t]{0,4}$/), 4);
    const words = fc.sample(fc.stringMatching(/^[a-z]{3,8}$/), 3);
    let n = 0;
    const answers = [...blanks, ...words];
    for (const value of answers) {
      n += 1;
      const pending = ask(`Key ${n}: `, true, false, { label: `Key ${n}`, n, total: answers.length });
      while (!ask.address()) await new Promise(r => setTimeout(r, 2));
      const url = ask.address();
      for (const host of hosts) {
        if (host === new URL(url).host) continue;
        assert.equal((await raw(url, { host })).status, 404);
      }
      assert.equal((await raw(`${url}/answer`, { method: 'POST', type: 'application/json', body: JSON.stringify({ id: String(n), value }) })).status, 200);
      assert.equal(await pending, value.trim());
    }
    const state = JSON.parse((await raw(`${ask.address()}/state`)).body);
    assert.deepEqual(state.saved, words.map((_word, i) => `Key ${blanks.length + i + 1}`));
  } finally {
    await ask.close();
  }
});

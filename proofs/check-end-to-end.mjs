// Replay the fixed EndToEnd gate against js/src/bot.js.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONTRACT_VERSION, runBot } from '../js/src/bot.js';

const base = 'https://connect.trygalore.com';
const RULES = 'rules-1';
const json = (status, value) => new Response(JSON.stringify(value), { status });
const versioned = value => ({ contractVersion: CONTRACT_VERSION, ...value });
const allowed = (id, args = [{}]) => ({ id, method: 'submit', args, decision: 'allowed', rulesHash: RULES });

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

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  const seen = [];
  let polls = 0;
  await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url, init) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') {
        seen.push(init.body ? JSON.parse(init.body) : null);
        return json(200, versioned({ session: 's1' }));
      }
      if (path === '/v1/bot/rules') return json(200, versioned({ rulesHash: RULES }));
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return json(200, versioned({ requests: [
          allowed('ok'),
          { id: 'stopped', method: 'submit', args: [{}], decision: 'stopped', rulesHash: RULES },
          { id: 'stale', method: 'submit', args: [{}], decision: 'allowed', rulesHash: 'old' },
          { id: 'none', method: 'submit', args: [{}] },
        ] }));
        const bot = await import(pathToFileURL(file).href);
        for (let i = 0; i < 20 && bot.sentCount() < 1; i += 1) await new Promise(resolve => setImmediate(resolve));
        stop.abort();
        return json(200, versioned({ requests: [] }));
      }
      return json(200, {});
    },
  });
  assert.equal(seen[0].contractVersion, CONTRACT_VERSION);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  console.log('RulesInForce: only the fresh allowed request called bot.submit.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir);
  await assert.rejects(runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url, init) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') return json(200, { session: 's1', contractVersion: CONTRACT_VERSION + 1 });
      return json(200, {});
    },
  }), /different contract/);
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
  console.log('NoSendOnSkew: a connect response with another contractVersion does not link or submit.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir);
  const stop = new AbortController();
  let polls = 0;
  await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url) => {
      const path = url.slice(base.length);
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
      return json(200, {});
    },
  });
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 1);
  console.log('OneOrder: the same request id called bot.submit once.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir, { submit: `async (_payload, gate) => {
    if (gate?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
      if (gate?.signal?.aborted) return onAbort();
      gate?.signal?.addEventListener('abort', onAbort, { once: true });
      globalThis.release = resolve;
    });
    sent += 1;
  }` });
  let polls = 0;
  const pending = runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, out() {}, err() {}, wait: async () => {},
    fetchImpl: async (url) => {
      const path = url.slice(base.length);
      if (path === '/v1/bot/connect') return json(200, versioned({ session: 's1' }));
      if (path === '/v1/bot/rules') return json(200, versioned({ rulesHash: RULES }));
      if (path === '/v1/bot/next') {
        polls += 1;
        if (polls === 1) return json(200, versioned({ requests: [allowed('r')] }));
        return json(401, { message: 'revoked' });
      }
      return json(200, {});
    },
  });
  await assert.rejects(pending, /revoked/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await import(pathToFileURL(file).href)).sentCount(), 0);
  console.log('NoSendAfterAck: the 401 aborted the in-flight submit before it counted a send.');
}

{
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const file = writeBot(dir, { access: 'read_only' });
  let called = 0;
  const code = await runBot([file], {
    env: { GALORE_API_KEY: 'k', XDG_CONFIG_HOME: dir }, out() {}, err() {},
    fetchImpl: async () => { called += 1; throw new Error('sent'); },
  });
  assert.equal(code, 1);
  assert.equal(called, 0);
  console.log('A read_only key still does not submit. signed_in and unknown linking is unchanged.');
}

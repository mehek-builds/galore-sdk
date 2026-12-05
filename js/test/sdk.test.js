import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Galore, GaloreError, makeRules, makeOrder } from '../src/index.js';

// GALORE_BASE_URL points these tests at a local copy of the practice API, or at production when unset.
const galore = new Galore();

test('example rules and order are allowed', async () => {
  const { agent, rules, order } = await galore.exampleRules();
  const result = await galore.check(agent, rules, order);
  assert.equal(result.practice, true);
  assert.equal(result.decision, 'allowed');
  assert.ok(result.checks.length > 5);
});

test('a trade over the per-trade limit is stopped and names the rule', async () => {
  const rules = makeRules({ agents: ['bot'], instruments: ['aapl'], maxOrderUsd: 500, maxDailyUsd: 1000, maxQuantity: 100 });
  const result = await galore.check('bot', rules, makeOrder({ instrument: 'AAPL', side: 'buy', quantity: 5, limitPrice: 190 }));
  assert.equal(result.decision, 'stopped');
  assert.deepEqual(result.checks.filter(c => !c.passed).map(c => c.rule), ['max_order_usd']);
});

test('bad input raises GaloreError with the field', async () => {
  const { agent, rules, order } = await galore.exampleRules();
  await assert.rejects(galore.check(agent, rules, { ...order, quantity: 0 }), error => error instanceof GaloreError && error.status === 400 && error.field === 'order.quantity');
});

test('CLI prints the decision and exits 0 when allowed, 1 when stopped', async () => {
  const run = promisify(execFile);
  const ok = await run(process.execPath, ['src/cli.js', 'check', '--symbol', 'AAPL', '--qty', '2', '--price', '190'], { env: process.env });
  assert.match(ok.stdout, /^ALLOWED/);
  await assert.rejects(run(process.execPath, ['src/cli.js', 'check', '--symbol', 'TSLA', '--qty', '2', '--price', '190'], { env: process.env }), error => error.code === 1 && /^STOPPED/.test(error.stdout));
});

test('a slow response body times out as GaloreError', async () => {
  const slow = new Galore({ baseUrl: 'http://example.invalid', timeoutMs: 50, fetch: async (url, { signal }) => ({
    ok: true, status: 200,
    text: () => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  }) });
  await assert.rejects(slow.overview(), error => error instanceof GaloreError);
});

test('CLI refuses a bad --qty and a missing --rules file with exit code 2', async () => {
  const run = promisify(execFile);
  await assert.rejects(run(process.execPath, ['src/cli.js', 'check', '--symbol', 'AAPL', '--qty', 'nan', '--price', '190']), error => error.code === 2);
  await assert.rejects(run(process.execPath, ['src/cli.js', 'check', '--symbol', 'AAPL', '--qty', '1', '--price', '190', '--rules', 'missing.json'], { env: process.env }), error => error.code === 2);
});

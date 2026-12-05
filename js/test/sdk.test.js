import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Galore, GaloreError, makeRules } from '../src/index.js';

// GALORE_BASE_URL points these tests at a local copy of the practice API, or at production when unset.
const galore = new Galore();

test('example rules and order are allowed', async () => {
  const { rules, order } = await galore.exampleRules();
  const result = await galore.check(rules, order);
  assert.equal(result.practice, true);
  assert.equal(result.decision, 'allowed');
  assert.ok(result.checks.length > 5);
});

test('a trade over the per-trade limit is stopped and names the rule', async () => {
  const rules = makeRules({ agents: ['bot'], instruments: ['aapl'], maxOrderUsd: 500, maxDailyUsd: 1000, maxQuantity: 100 });
  const result = await galore.check(rules, { eventId: 'e1', agent: 'bot', instrument: 'AAPL', side: 'buy', quantity: 5, limitPrice: 190, timeInForce: 'day' });
  assert.equal(result.decision, 'stopped');
  assert.deepEqual(result.checks.filter(c => !c.passed).map(c => c.rule), ['max_order_usd']);
});

test('bad input raises GaloreError with the field', async () => {
  const { rules, order } = await galore.exampleRules();
  await assert.rejects(galore.check(rules, { ...order, quantity: 0 }), error => error instanceof GaloreError && error.status === 400 && error.field === 'order.quantity');
});

test('CLI prints the decision and exits 0 when allowed, 1 when stopped', async () => {
  const run = promisify(execFile);
  const ok = await run(process.execPath, ['src/cli.js', 'check', '--symbol', 'AAPL', '--qty', '2', '--price', '190'], { env: process.env });
  assert.match(ok.stdout, /^ALLOWED/);
  await assert.rejects(run(process.execPath, ['src/cli.js', 'check', '--symbol', 'TSLA', '--qty', '2', '--price', '190'], { env: process.env }), error => error.code === 1 && /^STOPPED/.test(error.stdout));
});

// Reproducible timings for the local hot paths. No network.
//   node js/bench/hot.mjs
// Cold-start medians move a few milliseconds between runs. Compare with js/bench/before.json.
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const node = process.execPath;
const runs = 9;

function cold(args) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const done = spawnSync(node, args, { cwd: root, encoding: 'utf8' });
    samples.push(performance.now() - start);
    if (done.status !== 0 && !(args.includes('check') && done.status === 2)) {
      throw new Error(`${args.join(' ')} exited ${done.status}: ${done.stderr}`);
    }
  }
  samples.sort((a, b) => a - b);
  const sum = samples.reduce((a, b) => a + b, 0);
  const round = n => Math.round(n * 100) / 100;
  return { min: round(samples[0]), median: round(samples[Math.floor(samples.length / 2)]), mean: round(sum / samples.length), max: round(samples.at(-1)) };
}

function bench(fn, iters) {
  for (let i = 0; i < Math.min(iters, 1000); i++) fn();
  const start = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const us = (performance.now() - start) / iters * 1000;
  return Math.round(us * 1000) / 1000;
}

const coldMs = {
  emptyNode: cold(['-e', '']),
  version: cold(['js/src/cli.js', '--version']),
  help: cold(['js/src/cli.js', 'help']),
  badQty: cold(['js/src/cli.js', 'check', '--symbol', 'AAPL', '--qty', 'nope', '--price', '1']),
};

let t = performance.now();
const idx = await import('../src/index.js');
const indexMs = performance.now() - t;
t = performance.now();
const live = await import('../src/live.js');
const liveMs = performance.now() - t;
t = performance.now();
const bot = await import('../src/bot.js');
const botMs = performance.now() - t;
t = performance.now();
const binance = await import('../../bots/binance.mjs');
const binanceMs = performance.now() - t;

const galore = new idx.Galore({
  fetch: async () => new Response('{"practice":true,"decision":"allowed","summary":"ok","checks":[],"orderValueUsd":1}', { status: 200 }),
});
const hotUs = {
  makeOrder: bench(() => idx.makeOrder({ instrument: 'aapl', side: 'buy', quantity: 2, limitPrice: 190, eventId: 'trade-fixed' }), 30000),
  makeRules: bench(() => idx.makeRules({ agents: ['bot'], instruments: ['aapl'], maxOrderUsd: 500, maxDailyUsd: 1000, maxQuantity: 100 }), 30000),
  sdkOverviewMock: bench(() => galore.overview(), 4000),
  parseArgs: bench(() => live.parseArgs(['--json', 'call', 'check_trade', '{"symbol":"AAPL","qty":2}']), 80000),
  origin: bench(() => live.origin('https://connect.trygalore.com/v1'), 80000),
  settingsNeeded: bench(() => bot.settingsNeeded("x env('AAA_KEY') env('BBB', 'd') env('CCC_SECRET')"), 40000),
  onStep: bench(() => binance.onStep(1.25, '0.01', 'price'), 40000),
  exactRatio: bench(() => binance.exactRatio('100.5', '2', 8), 40000),
  settleFill: bench(() => binance.settleFill({ side: 'buy', quantity: 2, limitPrice: 190 }, 2, 189.5), 80000),
  liveRequest: bench(() => live.request('https://connect.trygalore.com', '/v1/tools/status', {
    method: 'POST', body: { symbol: 'AAPL' }, key: 'k',
    fetchImpl: async () => new Response('{"structuredContent":{"ok":true}}', { status: 200 }),
  }), 3000),
};

const py = spawnSync('python3', ['-c', `
import time, sys
sys.path.insert(0, "python/src")
t = time.perf_counter()
from galore_sdk import make_order, make_rules
imp = (time.perf_counter() - t) * 1000
N = 20000
t = time.perf_counter()
for _ in range(N):
    make_order(instrument="aapl", side="buy", quantity=2, limit_price=190, event_id="trade-fixed")
order = (time.perf_counter() - t) / N * 1e6
t = time.perf_counter()
for _ in range(N):
    make_rules(agents=["bot"], instruments=["aapl"], max_order_usd=500, max_daily_usd=1000, max_quantity=100)
rules = (time.perf_counter() - t) / N * 1e6
print(f"{imp:.3f} {order:.3f} {rules:.3f}")
`], { cwd: root, encoding: 'utf8' });
const [importMs, makeOrder, makeRules] = (py.stdout || '').trim().split(/\s+/).map(Number);

console.log(JSON.stringify({
  coldMs, importMs: { index: indexMs, live: liveMs, bot: botMs, binance: binanceMs }, hotUs,
  pythonUs: { importMs, makeOrder, makeRules },
}, null, 2));

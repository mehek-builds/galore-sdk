import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Galore, GaloreError, makeOrder, makeRules } from '../src/index.js';
import { apiKey, origin, run, CliError, LIVE_HELP, DEFAULT_ORIGIN, credentialsPath } from '../src/live.js';
import { settingsNeeded } from '../src/bot.js';
import { applySettings, settingsFile, terminalAsk } from '../src/bot/setup.js';
import { schwabCode, schwabSignIn } from '../src/bot/schwab-signin.js';
import { onStep as gridStep, unitsOnStep, exactRatio, dollarQuotesFrom } from '../../bots/_decimal.mjs';

const runs = { numRuns: 40 };

test('help text is fully interpolated (0.2.3 origin bug)', () => {
  assert.equal(LIVE_HELP.includes('${'), false);
  assert.match(LIVE_HELP, new RegExp(DEFAULT_ORIGIN.replace(/[.]/g, '\\.')));
});

test('an environment key is refused for every other https origin', () => {
  fc.assert(fc.property(fc.domain(), domain => {
    if (domain === 'connect.trygalore.com') return;
    const base = origin(`https://${domain}`);
    if (base === DEFAULT_ORIGIN) return;
    assert.throws(() => apiKey({ GALORE_API_KEY: `k-${domain}` }, base), /only sent to https:\/\/connect\.trygalore\.com/);
  }), runs);
});

test('a saved key is returned only for the origin that saved it', () => {
  fc.assert(fc.property(fc.domain(), fc.domain(), fc.stringMatching(/^[A-Za-z0-9]{8,24}$/), (a, b, key) => {
    const saved = origin(`https://${a}`);
    const other = origin(`https://${b}`);
    const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-prop-')) };
    const file = credentialsPath(env);
    mkdirSync(join(env.XDG_CONFIG_HOME, 'galore'), { recursive: true });
    writeFileSync(file, JSON.stringify({ origin: saved, api_key: key }));
    assert.equal(apiKey(env, saved), key);
    if (other !== saved) assert.throws(() => apiKey(env, other), /No key for/);
  }), { numRuns: 20 });
});

test('login keeps a random key off the screen, mode 0600, and does not follow a symlink', async () => {
  await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9]{12,40}$/), fc.integer({ min: 0, max: 4 }), async (key, blips) => {
    const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-prop-')) };
    const dir = join(env.XDG_CONFIG_HOME, 'galore');
    mkdirSync(dir, { mode: 0o755 });
    const elsewhere = join(env.XDG_CONFIG_HOME, 'elsewhere.txt');
    writeFileSync(elsewhere, 'keep', { mode: 0o644 });
    symlinkSync(elsewhere, join(dir, 'credentials.json'));
    const base = DEFAULT_ORIGIN;
    let polls = 0;
    const outs = [], errs = [];
    const code = await run(['login'], {
      env, out: s => outs.push(s), err: s => errs.push(s), wait: async () => {}, browser() {},
      fetchImpl: async (url, init) => {
        const path = url.slice(base.length);
        if (path === '/connect/device/start') {
          return new Response(JSON.stringify({ device_code: 'd', user_code: 'CODE', verification_uri_complete: `${base}/connect/device?code=CODE`, interval: 5, expires_in: 900 }), { status: 200 });
        }
        if (++polls <= blips) throw new TypeError('fetch failed');
        assert.equal(JSON.parse(init.body).device_code, 'd');
        return new Response(JSON.stringify({ api_key: key, agent_id: 'agent-1' }), { status: 200 });
      },
    });
    assert.equal(code, 0);
    const file = join(dir, 'credentials.json');
    assert.equal(readFileSync(elsewhere, 'utf8'), 'keep');
    assert.equal(lstatSync(file).isSymbolicLink(), false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).api_key, key);
    assert.equal(outs.join('').includes(key), false);
  }), { numRuns: 8 });
});

test('an approval link on any other origin is refused before polling', async () => {
  await fc.assert(fc.asyncProperty(fc.domain(), async domain => {
    const evil = origin(`https://${domain}`);
    if (evil === DEFAULT_ORIGIN) return;
    let polls = 0;
    await assert.rejects(run(['login'], {
      env: { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-prop-')) }, out() {}, err() {}, wait: async () => {}, browser() {},
      fetchImpl: async () => { polls++; return new Response(JSON.stringify({ device_code: 'd', user_code: 'U', verification_uri_complete: `${evil}/approve`, interval: 5, expires_in: 900 }), { status: 200 }); },
    }), /points somewhere else/);
    assert.equal(polls, 1);
  }), { numRuns: 12 });
});

test('--url and --label reject a missing value', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('--url', '--label'), fc.constantFrom(undefined, '--json', '--no-browser'), async (flag, next) => {
    const argv = next === undefined ? ['login', flag] : ['login', flag, next];
    await assert.rejects(run(argv, { env: {}, out() {}, err() {} }), CliError);
  }), runs);
});

test('tool names outside the allowlist never reach the network', async () => {
  await fc.assert(fc.asyncProperty(
    fc.string({ minLength: 1, maxLength: 40 }).filter(s => !/^[a-z_]{1,80}$/.test(s) && !s.startsWith('-') && !s.includes('\u0000')),
    async tool => {
      let called = false;
      await assert.rejects(run(['call', tool], {
        env: { GALORE_API_KEY: 'k' }, out() {}, err() {},
        fetchImpl: async () => { called = true; throw new Error('sent'); },
      }), /Usage/);
      assert.equal(called, false);
    },
  ), runs);
});

test('tool arguments that are not a JSON object are refused locally', async () => {
  await fc.assert(fc.asyncProperty(fc.oneof(fc.array(fc.integer()), fc.string(), fc.integer(), fc.double(), fc.constant(null), fc.boolean()), async value => {
    let called = false;
    await assert.rejects(run(['call', 'status', JSON.stringify(value)], {
      env: { GALORE_API_KEY: 'k' }, out() {}, err() {},
      fetchImpl: async () => { called = true; throw new Error('sent'); },
    }), /JSON/);
    assert.equal(called, false);
  }), runs);
});

test('https origins drop the path, and http is only localhost', () => {
  fc.assert(fc.property(fc.domain(), fc.integer({ min: 1, max: 65535 }), (domain, port) => {
    if (domain === 'localhost') return;
    const https = `https://${domain}:${port}/v1/tools?x=1`;
    assert.equal(origin(https), new URL(https).origin);
    assert.throws(() => origin(`http://${domain}:${port}/x`), /https/);
  }), runs);
  fc.assert(fc.property(fc.integer({ min: 1, max: 65535 }), fc.constantFrom('localhost', '127.0.0.1', '[::1]'), (port, host) => {
    assert.equal(origin(`http://${host}:${port}/x`), `http://${host}:${port}`);
  }), runs);
});

test('a non-JSON body is a GaloreError, including when the status is success', async () => {
  await fc.assert(fc.asyncProperty(
    fc.string({ minLength: 1, maxLength: 80 }).filter(s => { try { JSON.parse(s); return false; } catch { return true; } }),
    fc.boolean(),
    async (body, ok) => {
      const galore = new Galore({ fetch: async () => new Response(body, { status: ok ? 200 : 502 }) });
      await assert.rejects(galore.overview(), error => error instanceof GaloreError && !(error instanceof SyntaxError));
    },
  ), { numRuns: 20 });
});

test('aborting while the body is still arriving is a GaloreError', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 5, max: 40 }), async timeoutMs => {
    const galore = new Galore({
      timeoutMs,
      fetch: async (_url, { signal }) => ({
        ok: true, status: 200,
        text: () => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      }),
    });
    await assert.rejects(galore.overview(), error => error instanceof GaloreError);
  }), { numRuns: 5 });
});

test('practice CLI rejects every qty and price that is not a finite number above 0', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const runCli = promisify(execFile);
  const bad = fc.oneof(
    fc.constantFrom('nan', 'NaN', 'inf', 'Infinity', '-1', '0', '1e999', ''),
    fc.stringMatching(/^[A-Za-z]{1,6}$/),
  );
  await fc.assert(fc.asyncProperty(bad, bad, async (qty, price) => {
    await assert.rejects(runCli(process.execPath, ['src/cli.js', 'check', '--symbol', 'AAPL', '--qty', qty, '--price', price], { cwd: fileURLToPath(new URL('..', import.meta.url)) }), error => error.code === 2);
  }), { numRuns: 8 });
});

test('settingsNeeded lists every required env() and ignores defaults and decoys', () => {
  const name = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,10}$/);
  fc.assert(fc.property(
    fc.uniqueArray(fc.record({ name, dflt: fc.boolean(), present: fc.boolean() }), { selector: item => item.name, maxLength: 6 }),
    items => {
      const lines = items.map(item => item.dflt ? `env('${item.name}', 'x')` : `env('${item.name}')`);
      lines.push(`env("IGNORED")`, `env('lower')`, `notenv('OTHER')`);
      const env = {};
      for (const item of items) if (item.present) env[item.name] = 'set';
      const found = settingsNeeded(lines.join('\n'), env);
      const required = items.filter(item => !item.dflt).map(item => item.name).sort();
      assert.deepEqual([...found.names].sort(), required);
      assert.deepEqual([...found.missing].sort(), required.filter(item => !env[item]));
    },
  ), runs);
});

test('saved answers replace stale exports, except a fresh short-lived token', () => {
  fc.assert(fc.property(
    fc.stringMatching(/^[a-z0-9]{3,12}$/),
    fc.stringMatching(/^[a-z0-9]{3,12}$/),
    fc.stringMatching(/^[0-9]{2,6}$/),
    fc.stringMatching(/^[0-9]{2,6}$/),
    fc.boolean(),
    (savedToken, freshToken, savedAccount, staleAccount, hasFresh) => {
      const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-prop-')) };
      const file = settingsFile('tradovate', env);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify({ values: { TRADOVATE_ACCESS_TOKEN: savedToken, TRADOVATE_ACCOUNT_ID: savedAccount } }));
      const target = { TRADOVATE_ACCOUNT_ID: staleAccount, ...(hasFresh ? { TRADOVATE_ACCESS_TOKEN: freshToken } : {}) };
      applySettings('tradovate', env, target);
      assert.equal(target.TRADOVATE_ACCOUNT_ID, savedAccount);
      assert.equal(target.TRADOVATE_ACCESS_TOKEN, hasFresh ? freshToken : savedToken);
    },
  ), { numRuns: 20 });
});

function hiddenAsk() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const shown = [];
  const output = { write: s => { shown.push(String(s)); return true; } };
  return { input, output, shown };
}

test('hidden answers drop arrow keys and backspaces, never draw the secret, and show one padlock per character', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(fc.stringMatching(/^[a-j]{1,6}$/), fc.constant('BS'), fc.constant('LEFT'), fc.constant('UP')), { minLength: 1, maxLength: 10 }),
    async tokens => {
      const ask = hiddenAsk();
      let expect = '';
      const bytes = [];
      for (const token of tokens) {
        if (token === 'BS') { expect = expect.slice(0, -1); bytes.push('\u007f'); }
        else if (token === 'LEFT') bytes.push('\u001b[D');
        else if (token === 'UP') bytes.push('\u001b[A');
        else { expect += token; bytes.push(token); }
      }
      const pending = terminalAsk(ask.input, ask.output)('Q: ', true);
      ask.input.write(bytes.join('') + '\r');
      assert.equal(await pending, expect.trim());
      const screen = ask.shown.join('');
      assert.ok(!/[a-j]/.test(screen.replaceAll('(hidden) ', '')), 'no letter of the secret is drawn');
      const frames = screen.split('\r\u001b[K').filter(Boolean);
      assert.equal(frames.at(-1), 'Q: ' + (expect ? '\u{1F512}'.repeat([...expect].length) : '(hidden) ') + '\n');
    },
  ), { numRuns: 25 });
});

test('a pasted PEM key keeps every line and a Windows line break is one break', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.stringMatching(/^[A-Z0-9]{4,12}$/), { minLength: 1, maxLength: 4 }),
    async lines => {
      const ask = hiddenAsk();
      const pending = terminalAsk(ask.input, ask.output)('Private key: ', true, true);
      ask.input.write(`-----BEGIN EC PRIVATE KEY-----\r\n${lines.join('\r\n')}\r\n-----END EC PRIVATE KEY-----\r\n`);
      assert.equal(await pending, `-----BEGIN EC PRIVATE KEY-----\n${lines.join('\n')}\n-----END EC PRIVATE KEY-----`);
      assert.equal((await pending).includes('\r'), false);
    },
  ), { numRuns: 15 });
});

test('Schwab codes come only from a URL, and the app key stays off stdout when a page can show it', async () => {
  fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9]{1,40}$/), code => {
    assert.equal(schwabCode(`https://127.0.0.1/?code=${encodeURIComponent(code)}&session=x`), code);
  }), runs);
  fc.assert(fc.property(fc.string({ maxLength: 24 }).filter(s => { try { new URL(s); return false; } catch { return true; } }), text => {
    assert.equal(schwabCode(text), null);
  }), runs);
  assert.equal(schwabCode(`https://127.0.0.1/?code=${'a'.repeat(2000)}`), null);
  await fc.assert(fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9]{6,16}$/), async id => {
    const out = [], shown = [];
    const ask = async () => 'https://127.0.0.1/?code=abc';
    ask.show = line => shown.push(line);
    await schwabSignIn({
      values: { SCHWAB_CLIENT_ID: id, SCHWAB_CLIENT_SECRET: 'sec' },
      ask, out: line => out.push(line), browser() {},
      fetchImpl: async () => new Response('no', { status: 500 }),
    }).catch(() => {});
    assert.equal(out.some(line => line.includes(id)), false);
    assert.equal(shown.some(line => line.includes(id)), true);
  }), { numRuns: 10 });
});

test('grid steps are sent unchanged or refused, never nudged onto another step', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 4000 }), fc.constantFrom('Binance', 'Bybit', 'OKX'), (units, venue) => {
    const step = '0.01';
    const value = Number((units / 100).toFixed(2));
    const text = gridStep(value, step, 'price', venue);
    assert.equal(text, value.toFixed(2));
    assert.match(text, /^\d+(\.\d+)?$/);
  }), runs);
  fc.assert(fc.property(fc.constantFrom('Binance', 'Bybit', 'OKX', 'Coinbase', 'Bitget', 'Robinhood'), venue => {
    const runStep = venue === 'Coinbase' || venue === 'Bitget' || venue === 'Robinhood' ? unitsOnStep : gridStep;
    assert.throws(() => runStep(1.234, '0.01', 'price', venue), error => error.message.includes(venue) && error.message.includes('No order was sent'));
  }), runs);
});

test('exact ratios of small integers round half up and stay exact', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 10000 }), fc.integer({ min: 1, max: 10000 }), fc.integer({ min: 0, max: 4 }), (a, b, places) => {
    const n = BigInt(a) * 10n ** BigInt(places);
    const d = BigInt(b);
    const q = ((n * 2n + d) / (2n * d)).toString().padStart(places + 1, '0');
    const expect = Number(places ? `${q.slice(0, -places)}.${q.slice(-places)}` : q);
    assert.equal(exactRatio(String(a), String(b), places), expect);
  }), runs);
  assert.equal(Number.isNaN(exactRatio('1.2.3', '2', 2)), true);
});

test('dollar quotes accept only the published stablecoins', () => {
  fc.assert(fc.property(fc.subarray(['USDT', 'USDC']), fc.stringMatching(/^[A-Z]{3,5}$/).filter(s => s !== 'USDT' && s !== 'USDC'), (ok, bad) => {
    assert.deepEqual(dollarQuotesFrom(ok.join(','), 'X'), ['USD', ...new Set(ok)]);
    assert.throws(() => dollarQuotesFrom(bad, 'X'), /X takes/);
  }), runs);
});

test('builders refuse non-finite money and keep finite orders exact', () => {
  fc.assert(fc.property(fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY), bad => {
    assert.throws(() => makeRules({ agents: ['a'], instruments: ['aapl'], maxOrderUsd: bad, maxDailyUsd: 1, maxQuantity: 1 }), error => error instanceof GaloreError);
    assert.throws(() => makeOrder({ instrument: 'AAPL', side: 'buy', quantity: 1, limitPrice: bad, eventId: 'e' }), error => error instanceof GaloreError);
  }));
  fc.assert(fc.property(
    fc.double({ min: 0.0001, max: 1e6, noNaN: true }),
    fc.double({ min: 0.0001, max: 1e6, noNaN: true }),
    fc.stringMatching(/^[a-z0-9]{1,12}$/),
    (quantity, limitPrice, eventId) => {
      const order = makeOrder({ instrument: 'aapl', side: 'buy', quantity, limitPrice, eventId });
      const encoded = JSON.parse(JSON.stringify(order));
      assert.equal(encoded.instrument, 'AAPL');
      assert.equal(encoded.eventId, eventId);
      assert.equal(encoded.orderType, 'limit');
      assert.equal(encoded.quantity, quantity);
      assert.equal(encoded.limitPrice, limitPrice);
      assert.equal(Object.values(encoded).includes(null), false);
    },
  ), runs);
});

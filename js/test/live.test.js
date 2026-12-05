import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, origin, CliError } from '../src/live.js';

const BASE = 'https://connect.trygalore.com';
function harness(routes) {
  const calls = [], outs = [], errs = [];
  const fetchImpl = async (url, init) => {
    const path = url.slice(BASE.length); calls.push({ path, init });
    const r = routes[path]; const [status, body, headers = {}] = typeof r === 'function' ? r(init) : r ?? [404, { error: 'not_found', message: 'That page does not exist.', status: 404 }];
    return new Response(JSON.stringify(body), { status, headers });
  };
  const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-cli-')) };
  const go = argv => run(argv, { env, fetchImpl, out: s => outs.push(s), err: s => errs.push(s), wait: async () => {}, browser: () => {} });
  return { go, calls, outs, errs, env };
}

test('login approves in the browser, polls, and saves the key with mode 600', async () => {
  let polls = 0;
  const h = harness({
    '/connect/device/start': [200, { device_code: 'd', user_code: 'ABCD-1234', verification_uri_complete: `${BASE}/connect/device?code=ABCD-1234`, interval: 5, expires_in: 900 }],
    '/connect/device/poll': () => ++polls < 3 ? [400, { error: 'authorization_pending' }] : [200, { api_key: 'ns_live_secret', agent_id: 'agent-1' }],
    '/v1/connection': init => [init.headers.authorization === 'Bearer ns_live_secret' ? 200 : 401, { account_id: 'a', agent_id: 'agent-1' }],
  });
  assert.equal(await h.go(['login', '--label', 'My bot']), 0);
  assert.equal(JSON.parse(h.calls[0].init.body).label, 'My bot');
  const file = join(h.env.XDG_CONFIG_HOME, 'galore', 'credentials.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).api_key, 'ns_live_secret');
  assert.ok(!h.outs.join('').includes('ns_live_secret'), 'the key is never printed');
  assert.ok(h.errs[0].includes('ABCD-1234'));
  assert.equal(await h.go(['whoami']), 0);
  assert.equal(await h.go(['logout']), 0); assert.equal(existsSync(file), false);
});

test('login refuses an approval link on another origin', async () => {
  const h = harness({ '/connect/device/start': [200, { device_code: 'd', user_code: 'X', verification_uri_complete: 'https://evil.example/approve', interval: 5, expires_in: 900 }] });
  await assert.rejects(h.go(['login']), /points somewhere else/);
});

test('call maps 200, 422 and 429 to exit codes and sends JSON arguments', async () => {
  const h = harness({
    '/v1/tools/status': [200, { content: [{ type: 'text', text: 'ok' }], structuredContent: { rules: 1 } }],
    '/v1/tools/check_trade': [422, { content: [{ type: 'text', text: 'Rules do not allow TSLA' }], isError: true }],
    '/v1/tools/history': [429, { error: 'rate_limit_exceeded', message: 'Too many', status: 429 }, { 'retry-after': '17' }],
  });
  h.env.GALORE_API_KEY = 'k';
  assert.equal(await h.go(['call', 'status']), 0);
  assert.deepEqual(JSON.parse(h.outs.at(-1)), { rules: 1 });
  assert.equal(await h.go(['call', 'check_trade', '{"symbol":"TSLA"}']), 2);
  assert.equal(h.calls.at(-1).init.body, '{"symbol":"TSLA"}');
  assert.match(h.errs.at(-1), /TSLA/);
  await assert.rejects(h.go(['call', 'history']), e => e instanceof CliError && e.code === 3 && /17 seconds/.test(e.message));
  await assert.rejects(h.go(['call', 'status', '[1]']), /JSON object/);
  await assert.rejects(h.go(['call', 'Bad-Name']), /Usage/);
});

test('errors show the API message and code; no key means login first', async () => {
  const h = harness({ '/v1/connection': [401, { error: 'unauthorized', message: 'Send a valid Galore API key as a Bearer token.', status: 401 }] });
  await assert.rejects(h.go(['whoami']), /Run: galore login/);
  h.env.GALORE_API_KEY = 'bad';
  await assert.rejects(h.go(['whoami']), /Send a valid Galore API key.*unauthorized, HTTP 401/);
});

test('only https origins, except localhost', () => {
  assert.throws(() => origin('http://connect.trygalore.com'), /https/);
  assert.equal(origin('http://localhost:8787/x'), 'http://localhost:8787');
});

test('the galore command routes live commands and keeps practice ones', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const help = await run(process.execPath, ['src/cli.js', 'help']);
  assert.match(help.stdout, /galore login/); assert.match(help.stdout, /galore check/);
  const env = { ...process.env, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-cli-')), GALORE_API_KEY: '' };
  await assert.rejects(run(process.execPath, ['src/cli.js', 'whoami'], { env }), error => error.code === 1 && /galore login/.test(error.stderr));
  const version = await run(process.execPath, ['src/cli.js', '--version']);
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync('package.json', 'utf8')).version);
});

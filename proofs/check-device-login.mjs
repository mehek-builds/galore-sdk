// js/src/live.js login. A verification link on another origin never saves a key.
// A transport error during poll does not abort the wait.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, credentialsPath } from '../js/src/live.js';

const base = 'https://connect.trygalore.com';
const startBody = (link) => JSON.stringify({
  device_code: 'd', user_code: 'CODE', verification_uri_complete: link, interval: 5, expires_in: 1,
});

const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-login-')) };
let polls = 0;
await assert.rejects(run(['login'], {
  env, out() {}, err() {}, wait: async () => {}, browser() {},
  fetchImpl: async () => {
    polls += 1;
    return new Response(startBody('https://evil.example/approve'), { status: 200 });
  },
}), /points somewhere else/);
assert.equal(polls, 1);
assert.equal(existsSync(credentialsPath(env)), false);

const env2 = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-login-')) };
let blip = true;
await run(['login'], {
  env: env2, out() {}, err() {}, wait: async () => {}, browser() {},
  fetchImpl: async (url) => {
    if (url.endsWith('/connect/device/start')) return new Response(startBody(`${base}/connect/device?code=CODE`), { status: 200 });
    if (blip) { blip = false; throw new TypeError('fetch failed'); }
    return new Response(JSON.stringify({ api_key: 'saved-key', agent_id: 'a' }), { status: 200 });
  },
});
assert.equal(JSON.parse(readFileSync(credentialsPath(env2), 'utf8')).api_key, 'saved-key');
console.log('ForeignLinkNeverSaves holds. A poll blip still saves.');

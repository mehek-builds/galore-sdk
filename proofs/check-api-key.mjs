// js/src/live.js apiKey. An environment key is sent only to its origin.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiKey, origin, DEFAULT_ORIGIN, credentialsPath } from '../js/src/live.js';

const hosts = ['evil.example', 'connect.trygalore.com.evil', 'localhost', '127.0.0.1'];
for (const host of hosts) {
  const base = origin(`https://${host}`);
  if (base === DEFAULT_ORIGIN) continue;
  assert.throws(() => apiKey({ GALORE_API_KEY: 'k' }, base), /only sent to/);
}
assert.equal(apiKey({ GALORE_API_KEY: 'k' }, DEFAULT_ORIGIN), 'k');

const savedOrigin = origin('https://localhost');
const other = origin('https://evil.example');
const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'galore-key-')) };
mkdirSync(join(env.XDG_CONFIG_HOME, 'galore'), { recursive: true });
writeFileSync(credentialsPath(env), JSON.stringify({ origin: savedOrigin, api_key: 'saved' }));
assert.equal(apiKey(env, savedOrigin), 'saved');
assert.throws(() => apiKey(env, other), /No key for/);
console.log('An API key is returned only for its origin.');

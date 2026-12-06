// A brokerage send with no allow decision is refused by submitIfAllowed.
// Exit 0 when that request does not call bot.submit. Exit 1 if it does.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBot } from '../js/src/bot.js';

const dir = mkdtempSync(join(tmpdir(), 'galore-gate-'));
const file = join(dir, 'bot.mjs');
writeFileSync(file, `let sent = 0;
export const sentCount = () => sent;
export async function createConnection() {
  return { venue: 'Test', accountId: 'a', environment: 'paper',
    snapshot: async () => ({}), compile: async () => ({}), inspect: p => p,
    review: async () => ({ ok: true }), submit: async () => { sent += 1; }, lookup: async () => ({}),
    setupCheck: async () => ({ writeAccess: 'trading', problems: [] }) };
}`);

const stop = new AbortController();
let polls = 0;
const base = 'https://connect.trygalore.com';
await runBot([file], {
  env: { GALORE_API_KEY: 'k' }, signal: stop.signal, out() {}, err() {}, wait: async () => {},
  fetchImpl: async (url) => {
    const path = url.slice(base.length);
    const json = (status, value) => new Response(JSON.stringify(value), { status });
    if (path === '/v1/bot/connect') return json(200, { session: 's1', contractVersion: 1 });
    if (path === '/v1/bot/next') {
      polls += 1;
      if (polls === 1) return json(200, { contractVersion: 1, requests: [{ id: 'r', method: 'submit', args: [{}] }] });
      stop.abort();
      return json(200, { contractVersion: 1, requests: [] });
    }
    return json(200, {});
  },
});
const sent = (await import(pathToFileURL(file).href)).sentCount();
const steps = [
  '1. runBot links with writeAccess trading. Galore.check is not called.',
  '2. /v1/bot/next returns one submit request with no allow decision.',
  '3. submitIfAllowed refuses it. sentCount is ' + sent + '.',
];
console.log(steps.join('\n'));
if (sent !== 0) {
  console.error('a submit with no allow decision called bot.submit');
  process.exit(1);
}
console.log('SentOnlyIfAllowed: the order was not sent.');
process.exit(0);

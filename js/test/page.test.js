import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { pageAsk } from '../src/bot/page.js';

const raw = (url, { method = 'GET', host, body, type } = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const r = request({ host: '127.0.0.1', port: u.port, path: u.pathname, method, headers: { host: host ?? u.host, ...(type ? { 'content-type': type } : {}) } }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
  r.on('error', reject); if (body) r.write(body); r.end();
});

test('keys page: only this address and host get in, and an answer reaches the question', async () => {
  const opened = [], outs = [];
  const ask = pageAsk({ browser: u => opened.push(u), out: s => outs.push(s) });
  ask.show('Open https://example.com');
  const answer = ask('Private key: ', true);
  while (!ask.address()) await new Promise(r => setTimeout(r, 5));
  const url = ask.address();
  assert.deepEqual(opened, [url]);
  assert.match(outs.join('\n'), /not in the chat/);
  assert.equal((await raw(url, { host: 'evil.test' })).status, 404);
  assert.equal((await raw(url.replace(/\/[^/]+$/, '/wrong'))).status, 404);
  const state = JSON.parse((await raw(url + '/state')).body);
  assert.deepEqual(state.question, { id: '1', text: 'Private key: ', secret: true, multiline: false });
  assert.deepEqual(state.log, ['Open https://example.com']);
  // A plain form post (no JSON type) is refused; the right one answers.
  assert.equal((await raw(url + '/answer', { method: 'POST', body: 'id=1&value=x', type: 'application/x-www-form-urlencoded' })).status, 404);
  assert.equal((await raw(url + '/answer', { method: 'POST', body: JSON.stringify({ id: '9', value: 'x' }), type: 'application/json' })).status, 409);
  assert.equal((await raw(url + '/answer', { method: 'POST', body: JSON.stringify({ id: '1', value: '  s3cret ' }), type: 'application/json' })).status, 200);
  assert.equal(await answer, 's3cret');
  await ask.close();
  assert.equal(JSON.parse((await raw(url + '/state')).body).done, true);
  // The page never echoes an answer.
  assert.doesNotMatch((await raw(url + '/state')).body, /s3cret/);
});

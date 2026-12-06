import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canTrade, decisionOf, isAllowed, orderIfAllowed, probe, stopsBeforeLink } from '../src/index.js';

test('signed_in and unknown are not trading, and only allowed may send', () => {
  assert.equal(canTrade(probe('trading')), true);
  assert.equal(canTrade(probe('signed_in')), false);
  assert.equal(canTrade(probe('unknown')), false);
  assert.equal(stopsBeforeLink(probe('read_only')), true);
  assert.equal(stopsBeforeLink(probe('not_accepted')), true);
  assert.equal(stopsBeforeLink(probe('signed_in')), false);
  assert.equal(stopsBeforeLink(probe('unknown')), false);
  assert.equal(isAllowed(decisionOf('allowed')), true);
  assert.equal(isAllowed(decisionOf('stopped')), false);
  assert.equal(decisionOf('signed_in'), null);
  assert.equal(orderIfAllowed(decisionOf('allowed'), () => 'sent'), 'sent');
  assert.throws(() => orderIfAllowed(decisionOf('stopped'), () => 'sent'), /did not allow/);
  assert.throws(() => orderIfAllowed(null, () => 'sent'), /did not allow/);
});

test('the bot connector still has no local allowed gate', () => {
  const bot = readFileSync(new URL('../src/bot.js', import.meta.url), 'utf8');
  assert.equal(bot.includes('orderIfAllowed('), false);
});

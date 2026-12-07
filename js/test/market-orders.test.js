import test from 'node:test';
import assert from 'node:assert/strict';
import { GaloreError, makeOrder, DISCLOSURE } from '../src/index.js';

test('a limit order keeps exactly the shape it had before market orders', () => {
  const order = makeOrder({ instrument: 'aapl', side: 'buy', quantity: 2, limitPrice: 190, eventId: 'e1' });
  assert.deepEqual(Object.keys(order), ['eventId', 'connectionId', 'instrument', 'side', 'quantity', 'limitPrice', 'orderType', 'timeInForce', 'validUntil']);
  assert.equal(order.orderType, 'limit');
  assert.equal(order.limitPrice, 190);
  assert.equal(order.timeInForce, 'day');
});

test('leaving out limitPrice makes a market order with no price', () => {
  const order = makeOrder({ instrument: 'aapl', side: 'buy', quantity: 2 });
  assert.equal(order.orderType, 'market');
  assert.equal('limitPrice' in order, false);
});

test('notionalUsd sizes an order in dollars, market or limit', () => {
  const market = makeOrder({ instrument: 'aapl', side: 'buy', notionalUsd: 500 });
  assert.equal(market.notionalUsd, 500);
  assert.equal('quantity' in market, false);
  assert.equal(market.orderType, 'market');
  const limit = makeOrder({ instrument: 'aapl', side: 'sell', notionalUsd: 500, limitPrice: 190 });
  assert.equal(limit.orderType, 'limit');
});

test('makeOrder refuses orders the service would refuse', () => {
  const bad = [
    { instrument: 'aapl', side: 'buy' },
    { instrument: 'aapl', side: 'buy', quantity: 1, notionalUsd: 100 },
    { instrument: 'aapl', side: 'buy', quantity: 1, orderType: 'limit' },
    { instrument: 'aapl', side: 'buy', quantity: 1, limitPrice: 190, orderType: 'market' },
    { instrument: 'aapl', side: 'buy', quantity: 1, orderType: 'stop' },
    { instrument: 'aapl', side: 'buy', notionalUsd: Number.NaN },
    { instrument: 'aapl', side: 'buy', quantity: 1, limitPrice: undefined },
  ];
  for (const options of bad) assert.throws(() => makeOrder(/** @type {any} */ (options)), GaloreError, JSON.stringify(options));
});

test('DISCLOSURE is the live price-cap text', () => {
  assert.match(DISCLOSURE, /Every order goes to the broker with a price cap/);
});

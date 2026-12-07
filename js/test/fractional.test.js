// Fractional quantities are always allowed, for every asset type (owner's rule, 7 Dec 2026). Galore never refuses an
// order because its quantity isn't a whole number: a broker that can't split a share or contract refuses it itself.
// Each test compiles a fractional order, decodes it back, and checks the exact quantity reaches the broker request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schwabTrading } from '../../bots/schwab.mjs';
import { tastytradeTrading } from '../../bots/tastytrade.mjs';
import { ibkrTrading } from '../../bots/ibkr.mjs';
import { webullTrading } from '../../bots/webull.mjs';
import { tradovateTrading } from '../../bots/tradovate.mjs';
import { quantityText, isQuantityNumber, isQuantityText, QUANTITY_STEP } from '../../bots/_shared.mjs';

const ID = `galore-${'ab'.repeat(16)}`;
/** A fake broker: answers by method and path, and records every request it gets. */
function broker(routes) {
  const sent = [];
  const request = async (method, path, opts = {}) => {
    sent.push({ method, path, body: opts.body });
    for (const [key, answer] of Object.entries(routes)) if (`${method} ${path}`.startsWith(key)) return typeof answer === 'function' ? answer(opts) : answer;
    return { status: 404, body: {} };
  };
  return { request, sent };
}

test('quantities: whole or fractional up to nine decimals, as plain decimals without exponents', () => {
  assert.equal(QUANTITY_STEP, 0.000000001);
  for (const [v, t] of [[1, '1'], [1.5, '1.5'], [0.000000001, '0.000000001'], [1e-7, '0.0000001'], [123456.123456789, '123456.123456789']]) {
    assert.equal(quantityText(v), t);
    assert.ok(isQuantityNumber(v) && isQuantityText(t));
  }
  for (const v of [0, -1, NaN, Infinity, 1e-10, 1.0000000001, '1']) assert.equal(quantityText(v), null);
  for (const t of ['0', '1e-7', '1.0000000001', '-1', '01']) assert.ok(!isQuantityText(t), t);
});

test('Schwab: 1.5 shares compiles, decodes and reaches the preview unchanged', async () => {
  const b = broker({
    'GET /trader/v1/accounts/accountNumbers': { status: 200, body: [{ accountNumber: '1234', hashValue: 'H1' }] },
    'POST /trader/v1/accounts/H1/previewOrder': { status: 200, body: { orderValidationResult: { accepts: [{}] } } },
  });
  const t = schwabTrading({ request: b.request, accountNumber: '1234' });
  const payload = await t.compile({ instrument: 'AAPL', side: 'buy', quantity: 1.5, limitPrice: 200, timeInForce: 'DAY' }, ID);
  assert.equal(payload.order.orderLegCollection[0].quantity, 1.5);
  assert.equal(t.inspect(payload).quantity, 1.5);
  await t.review(payload);
  assert.equal(b.sent.find(r => r.path.endsWith('/previewOrder')).body.orderLegCollection[0].quantity, 1.5);
});

test('tastytrade: 1.5 shares compiles, decodes and reaches the order request unchanged', async () => {
  const b = broker({
    'GET /instruments/equities/AAPL': { status: 200, body: { data: { symbol: 'AAPL', 'tick-sizes': [{ value: '0.0001', threshold: '1' }, { value: '0.01' }] } } },
    'POST /accounts/5WT1/orders': { status: 422, body: { error: { code: 'preflight_check_failure' } } },
  });
  const t = tastytradeTrading({ request: b.request, accountNumber: '5WT1' });
  const payload = await t.compile({ instrument: 'AAPL', side: 'buy', quantity: 1.5, limitPrice: 200, timeInForce: 'Day' }, ID);
  assert.equal(payload.legs[0].quantity, '1.5');
  assert.equal(t.inspect(payload).quantity, 1.5);
  await t.submit(payload);
  assert.equal(b.sent.find(r => r.path === '/accounts/5WT1/orders').body.legs[0].quantity, '1.5');
});

test('Interactive Brokers: 1.5 shares compiles, decodes and reaches the what-if check unchanged', async () => {
  const b = broker({
    'GET /trsrv/stocks': { status: 200, body: { AAPL: [{ contracts: [{ conid: 265598, isUS: true, exchange: 'NASDAQ' }] }] } },
    'GET /iserver/contract/265598/info': { status: 200, body: { currency: 'USD' } },
    'POST /iserver/contract/rules': { status: 200, body: { rules: { orderTypes: ['limit'], tifTypes: ['DAY'], increment: 0.01 } } },
    'POST /iserver/account/U1/orders/whatif': { status: 200, body: { amount: { commission: '1.00 USD' } } },
  });
  const t = ibkrTrading({ request: b.request, accountId: 'U1', environment: 'paper' });
  const payload = await t.compile({ instrument: 'AAPL', side: 'buy', quantity: 1.5, limitPrice: 200, timeInForce: 'DAY' }, ID);
  assert.equal(payload.quantity, 1.5);
  assert.equal(t.inspect(payload).quantity, 1.5);
  await t.review(payload);
  assert.equal(b.sent.find(r => r.path.endsWith('/whatif')).body.orders[0].quantity, 1.5);
});

test('Webull: 1.5 shares compiles, decodes and reaches the preview unchanged', async () => {
  const b = broker({ 'POST /trading/orders/preview': { status: 200, body: { estimated_transaction_fee: '0', estimated_cost: '300' } } });
  const t = webullTrading({ request: b.request, accountId: 'W1', environment: 'paper' });
  const payload = await t.compile({ instrument: 'AAPL', side: 'buy', quantity: 1.5, limitPrice: 200, timeInForce: 'DAY' }, ID);
  assert.equal(payload.new_orders[0].quantity, '1.5');
  assert.equal(t.inspect(payload).quantity, 1.5);
  await t.review(payload);
  assert.equal(b.sent.find(r => r.path === '/trading/orders/preview').body.new_orders[0].quantity, '1.5');
});

test('Tradovate: 0.5 contracts compiles, decodes and reaches the dry run unchanged', async () => {
  const b = broker({
    'GET /contract/find': { status: 200, body: { id: 7, name: 'MESZ6', contractMaturityId: 70 } },
    'GET /contractMaturity/item': { status: 200, body: { id: 70, productId: 700, expirationDate: '2099-12-18T00:00:00Z' } },
    'GET /product/item': { status: 200, body: { id: 700, productType: 'Futures', currencyId: 1, tickSize: 0.25, valuePerPoint: 5, status: 'ReadyToTrade' } },
    'GET /currency/item': { status: 200, body: { id: 1, name: 'USD' } },
    'POST /order/dryrun': { status: 200, body: {} },
  });
  const t = tradovateTrading({ request: b.request, accountId: 42 });
  const payload = await t.compile({ instrument: 'MESZ6', side: 'buy', quantity: 0.5, limitPrice: 30001.25, timeInForce: 'Day' }, ID);
  assert.equal(payload.orderQty, 0.5);
  assert.equal(t.inspect(payload).quantity, 0.5);
  await t.review(payload);
  assert.equal(b.sent.find(r => r.path === '/order/dryrun').body.orders[0].orderQty, 0.5);
});

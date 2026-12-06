"""Trusted Windows-side bridge for the official MetaTrader5 Python package.
Run beside an already authenticated terminal. Never pass broker secrets through an agent.
Only exchange limit orders on a USD netting account are supported by the gateway ops (submit, order, cancel ...).
The sample_* ops serve examples/bots/mt5.mjs: buy limit orders on a USD netting account (retail or exchange), checked with
the terminal's own order_check, sent once with order_send, and found again by magic number and comment.
Docs: https://www.mql5.com/en/docs/python_metatrader5/mt5ordersend_py, mt5ordercheck_py, mt5symbolinfo_py,
mt5ordersget_py, mt5historyordersget_py, mt5historydealsget_py, mt5positionsget_py, mt5accountinfo_py,
https://www.mql5.com/en/docs/constants/tradingconstants/orderproperties (pending orders use ORDER_FILLING_RETURN).
"""
import datetime as dt
import decimal
import hmac
import json
import os
import re
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

D = decimal.Decimal
UTC = dt.timezone.utc
MAGIC = 71402026
# The sample bot's orders carry their own magic number and Galore's client id, re-encoded to fit the comment field.
SAMPLE_MAGIC = 71402027
SAMPLE_CLIENT = re.compile(r'g[0-9a-z]{25}')
SAMPLE_SYMBOL = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,30}')
SAMPLE_DECIMAL = re.compile(r'\d+(\.\d+)?')
SAMPLE_KEYS = {'symbol', 'side', 'volume', 'price', 'timeInForce', 'comment'}


def plain(x):
    """A terminal double as the exact decimal text it prints (0.01, not 1e-02)."""
    return format(D(str(x)).normalize(), 'f')


class TerminalBridge:
    def __init__(self, terminal, account, journal_path, environment='live'):
        self.mt = terminal
        self.account = account
        if environment not in ('live', 'paper'):
            raise ValueError('Bridge environment must be live or paper')
        self.environment = environment
        self.db = sqlite3.connect(journal_path)
        self.db.execute('CREATE TABLE IF NOT EXISTS attempts(account TEXT, client TEXT, request TEXT, native_id TEXT, PRIMARY KEY(account,client))')
        self.db.execute('CREATE TABLE IF NOT EXISTS sample_sends(account TEXT, client TEXT, request TEXT, native_id TEXT, at INTEGER, PRIMARY KEY(account,client))')

    def identity(self):
        a = self.mt.account_info()
        t = self.mt.terminal_info()
        if not a or not t or not t.connected or not a.trade_allowed or not a.trade_expert:
            raise ValueError('Authenticated terminal is unavailable')
        if f'{a.server}:{a.login}' != self.account or a.currency != 'USD':
            raise ValueError('Wrong native account or account currency')
        expected_mode = self.mt.ACCOUNT_TRADE_MODE_REAL if self.environment == 'live' else self.mt.ACCOUNT_TRADE_MODE_DEMO
        if a.trade_mode != expected_mode:
            raise ValueError('Native terminal environment differs from the configured bridge mode')
        if a.margin_mode != self.mt.ACCOUNT_MARGIN_MODE_EXCHANGE:
            raise ValueError('Only exchange netting accounts preserve this execution contract')
        return a

    def asset(self, i):
        self.identity()
        s = self.mt.symbol_info(i['nativeSymbol'])
        if not s or s.trade_exemode != self.mt.SYMBOL_TRADE_EXECUTION_EXCHANGE:
            raise ValueError('Only exchange execution is supported')
        if not s.order_mode & self.mt.SYMBOL_ORDER_LIMIT or s.trade_mode != self.mt.SYMBOL_TRADE_MODE_FULL:
            raise ValueError('Limit trading is unavailable')
        step = D(str(s.volume_step))
        if step != D(i['nativeQuantityPerUnit']) or D(str(s.trade_contract_size)) * step != D(i['multiplier']):
            raise ValueError('Native lot or multiplier changed')
        if s.currency_profit != i['currency'] or D(str(s.trade_tick_size)) != D(i['priceTick']):
            raise ValueError('Native currency or price tick changed')
        return {'tradable': True, 'priceTick': i['priceTick'], 'nativeQuantityPerUnit': i['nativeQuantityPerUnit']}

    def require_rows(self, rows):
        if rows is None or len(rows) >= 100000:
            raise ValueError('Native terminal history incomplete')
        return rows

    def history(self, method, since):
        return self.require_rows(method(dt.datetime.fromtimestamp(since / 1000, UTC), dt.datetime.now(UTC)))

    def native_order(self, o):
        if o.type not in (self.mt.ORDER_TYPE_BUY_LIMIT, self.mt.ORDER_TYPE_SELL_LIMIT):
            raise ValueError('Non-limit order cannot be adopted')
        deals = self.require_rows(self.mt.history_deals_get(dt.datetime.fromtimestamp(o.time_setup, UTC), dt.datetime.now(UTC)))
        fills = [d for d in deals if d.order == o.ticket and d.symbol == o.symbol and d.type in (self.mt.DEAL_TYPE_BUY, self.mt.DEAL_TYPE_SELL)]
        volume = sum((D(str(d.volume)) for d in fills), D(0))
        average = sum((D(str(d.volume)) * D(str(d.price)) for d in fills), D(0)) / volume if volume else None
        status = {self.mt.ORDER_STATE_FILLED: 'filled', self.mt.ORDER_STATE_CANCELED: 'canceled', self.mt.ORDER_STATE_REJECTED: 'rejected', self.mt.ORDER_STATE_EXPIRED: 'expired'}.get(o.state, 'open')
        if status == 'filled' and volume != D(str(o.volume_initial)):
            raise ValueError('Native fill ledger incomplete')
        return {'id': str(o.ticket), 'clientId': o.comment if o.magic == MAGIC else None, 'nativeSymbol': o.symbol,
                'side': 'buy' if o.type == self.mt.ORDER_TYPE_BUY_LIMIT else 'sell', 'quantity': str(o.volume_initial),
                'filled': str(volume), 'average': str(average) if average is not None else None, 'price': str(o.price_open),
                'status': status, 'rawStatus': str(o.state), 'at': o.time_setup_msc, 'updatedAt': o.time_done_msc or o.time_setup_msc}

    def find_order(self, args):
        self.identity()
        rows = list(self.require_rows(self.mt.orders_get()))
        rows += list(self.history(self.mt.history_orders_get, int(time.time() * 1000) - 86400000))
        found = {o.ticket: o for o in rows if str(o.ticket) == str(args.get('id')) or not args.get('id') and o.magic == MAGIC and o.comment == args['clientId']}
        if len(found) > 1:
            raise ValueError('Ambiguous client reference')
        return self.native_order(next(iter(found.values()))) if found else None

    def setup(self):
        # Read-only answers for Galore's setup check, given even when trading is off (identity() refuses then).
        # Only the configured account answers, so a terminal signed in to another account is not reported as this one.
        a = self.mt.account_info()
        t = self.mt.terminal_info()
        if not a or not t:
            return {'account': None, 'terminal': None}
        if f'{a.server}:{a.login}' != self.account:
            return {'account': None, 'terminal': {'connected': bool(t.connected), 'trade_allowed': bool(t.trade_allowed)}, 'accountMismatch': True}
        return {
            'account': {'trade_allowed': bool(a.trade_allowed), 'trade_expert': bool(a.trade_expert), 'currency': a.currency, 'margin_free': float(a.margin_free)},
            'terminal': {'connected': bool(t.connected), 'trade_allowed': bool(t.trade_allowed)},
        }

    # ---- Sample bot ops (examples/bots/mt5.mjs). They never cancel or modify, and order_send runs once per client id.

    def sample_account(self, trading=True):
        """The configured USD account in the configured mode, on a netting account. Reads need no trading switches."""
        a = self.mt.account_info()
        t = self.mt.terminal_info()
        if not a or not t or not t.connected:
            raise ValueError('Authenticated terminal is unavailable')
        if trading and (not t.trade_allowed or not a.trade_allowed or not a.trade_expert):
            raise ValueError('Trading is turned off in the terminal or for this account')
        if f'{a.server}:{a.login}' != self.account or a.currency != 'USD':
            raise ValueError('Wrong native account or account currency')
        expected_mode = self.mt.ACCOUNT_TRADE_MODE_REAL if self.environment == 'live' else self.mt.ACCOUNT_TRADE_MODE_DEMO
        if a.trade_mode != expected_mode:
            raise ValueError('Native terminal environment differs from the configured bridge mode')
        # On a hedging account a sell opens a separate short instead of reducing what is held, so it is refused.
        netting = (getattr(self.mt, 'ACCOUNT_MARGIN_MODE_RETAIL_NETTING', 0), self.mt.ACCOUNT_MARGIN_MODE_EXCHANGE)
        if a.margin_mode not in netting:
            raise ValueError('Only netting accounts are supported')
        return a

    def sample_symbol(self, name):
        if not isinstance(name, str) or not SAMPLE_SYMBOL.fullmatch(name):
            raise ValueError('Invalid symbol')
        s = self.mt.symbol_info(name)
        if not s or s.name != name:
            raise ValueError('Unknown symbol')
        return s

    def sample_dollars_per_point(self, name):
        """MT5's own dollar value of a 1.0 price move on one lot of a symbol: the largest of its three tick values over the tick size."""
        s = self.mt.symbol_info(name)
        if not s or s.name != name:
            raise ValueError('Unknown symbol in the account; its dollar value is unclear')
        size = D(str(s.trade_tick_size))
        values = [D(str(v)) for v in (s.trade_tick_value, s.trade_tick_value_profit, s.trade_tick_value_loss)]
        if not size.is_finite() or size <= 0 or not all(v.is_finite() and v >= 0 for v in values):
            raise ValueError('MT5 gave no usable tick value for a symbol in the account')
        return max(values) / size

    def sample_buying_power(self, a):
        """Equity minus the dollar value of every open position and every pending order (MT5's own tick values), at least 0.
        Equity already counts open profit, so what is left is roughly cash not yet committed. Pending orders of every type
        count at full size, which may understate what is free but never overstates it."""
        equity = D(str(a.equity))
        if not equity.is_finite():
            raise ValueError('MT5 gave no usable equity')
        committed = D(0)
        for p in self.require_rows(self.mt.positions_get()):
            volume, price = D(str(p.volume)), D(str(p.price_current))
            if not volume.is_finite() or not price.is_finite() or volume < 0 or price < 0:
                raise ValueError('MT5 gave an unclear open position')
            committed += volume * price * self.sample_dollars_per_point(p.symbol)
        for o in self.require_rows(self.mt.orders_get()):
            volume, price = D(str(o.volume_current)), D(str(o.price_open))
            if not volume.is_finite() or not price.is_finite() or volume < 0 or price <= 0:
                raise ValueError('MT5 gave an unclear pending order')
            committed += volume * price * self.sample_dollars_per_point(o.symbol)
        return max(D(0), equity - committed)

    def sample_snapshot(self, args):
        a = self.sample_account()
        s = self.sample_symbol(args.get('symbol'))
        tick = self.mt.symbol_info_tick(s.name)
        buying_power = self.sample_buying_power(a)
        modes = {getattr(self.mt, 'SYMBOL_TRADE_MODE_DISABLED', 0): 'disabled', getattr(self.mt, 'SYMBOL_TRADE_MODE_LONGONLY', 1): 'longonly',
                 getattr(self.mt, 'SYMBOL_TRADE_MODE_SHORTONLY', 2): 'shortonly', getattr(self.mt, 'SYMBOL_TRADE_MODE_CLOSEONLY', 3): 'closeonly',
                 self.mt.SYMBOL_TRADE_MODE_FULL: 'full'}
        expiration = int(s.expiration_mode)
        return {
            # The bridge computer's clock, in UTC milliseconds. Tick times are the trade server's clock, not UTC.
            'at': int(time.time() * 1000),
            'account': {'currency': a.currency, 'buyingPower': plain(buying_power)},
            'symbol': {'name': s.name, 'tradeMode': modes.get(s.trade_mode, 'unknown'), 'limitOrders': bool(s.order_mode & self.mt.SYMBOL_ORDER_LIMIT),
                       'gtc': bool(expiration & getattr(self.mt, 'SYMBOL_EXPIRATION_GTC', 1)), 'day': bool(expiration & getattr(self.mt, 'SYMBOL_EXPIRATION_DAY', 2)),
                       'tickSize': plain(s.trade_tick_size), 'volumeStep': plain(s.volume_step), 'volumeMin': plain(s.volume_min), 'volumeMax': plain(s.volume_max),
                       'tickValue': float(s.trade_tick_value), 'tickValueProfit': float(s.trade_tick_value_profit), 'tickValueLoss': float(s.trade_tick_value_loss),
                       'currencyProfit': s.currency_profit, 'currencyMargin': s.currency_margin},
            'tick': {'bid': float(tick.bid), 'ask': float(tick.ask), 'timeMsc': int(tick.time_msc)} if tick else None,
        }

    def sample_native(self, r):
        """The exact MT5 request for the sample's payload. Raises ValueError on anything but a plain limit order."""
        if not isinstance(r, dict) or set(r) != SAMPLE_KEYS:
            raise ValueError('Unexpected order fields')
        # Sells are refused: a resting MT5 sell has no reduce-only flag, so on a netting account it can open a short if the
        # position shrinks before it fills, and MT5's documents don't promise an immediate deal stays within a limit price.
        if r['side'] != 'buy':
            raise ValueError('This sample sends buy limit orders only')
        if r['timeInForce'] not in ('GTC', 'DAY'):
            raise ValueError('Unexpected time in force')
        if not isinstance(r['comment'], str) or not SAMPLE_CLIENT.fullmatch(r['comment']):
            raise ValueError('Invalid client id')
        if not all(isinstance(r[k], str) and SAMPLE_DECIMAL.fullmatch(r[k]) for k in ('volume', 'price')):
            raise ValueError('Invalid volume or price')
        s = self.sample_symbol(r['symbol'])
        if s.currency_profit != 'USD' or s.currency_margin != 'USD':
            raise ValueError('The symbol is not priced and margined in US dollars')
        volume, price = D(r['volume']), D(r['price'])
        if price <= 0 or volume < D(str(s.volume_min)) or volume > D(str(s.volume_max)):
            raise ValueError('Volume or price out of range')
        if volume % D(str(s.volume_step)) or price % D(str(s.trade_tick_size)):
            raise ValueError('Volume or price off the symbol step')
        if not s.order_mode & self.mt.SYMBOL_ORDER_LIMIT:
            raise ValueError('Limit orders are not allowed on this symbol')
        if not int(s.expiration_mode) & (getattr(self.mt, 'SYMBOL_EXPIRATION_GTC', 1) if r['timeInForce'] == 'GTC' else getattr(self.mt, 'SYMBOL_EXPIRATION_DAY', 2)):
            raise ValueError('Time in force not allowed on this symbol')
        return {'action': self.mt.TRADE_ACTION_PENDING, 'symbol': s.name, 'volume': float(volume), 'price': float(price),
                'type': self.mt.ORDER_TYPE_BUY_LIMIT,
                'type_time': self.mt.ORDER_TIME_GTC if r['timeInForce'] == 'GTC' else self.mt.ORDER_TIME_DAY,
                'type_filling': self.mt.ORDER_FILLING_RETURN, 'magic': SAMPLE_MAGIC, 'comment': r['comment']}

    def sample_check(self, args):
        """The terminal's own order_check of the exact request. It never sends anything."""
        r = args.get('request')
        try:
            self.sample_account()
            native = self.sample_native(r)
        except ValueError as e:
            return {'refused': str(e)}
        checked = self.mt.order_check(native)
        if checked is None:
            raise ValueError('order_check gave no answer')
        return {'retcode': int(checked.retcode), 'comment': str(checked.comment or '')[:200]}

    def sample_send(self, args):
        """Sends the exact request once. Before the journal entry, a refusal means nothing was sent; after it, never again."""
        r = args.get('request')
        try:
            self.sample_account()
            native = self.sample_native(r)
        except ValueError as e:
            return {'sent': False, 'reason': str(e)}
        client = r['comment']
        if self.db.execute('SELECT 1 FROM sample_sends WHERE account=? AND client=?', (self.account, client)).fetchone():
            raise ValueError('This client id was already sent once; it is never sent again')
        self.db.execute('INSERT INTO sample_sends VALUES(?,?,?,NULL,?)', (self.account, client, json.dumps(r, sort_keys=True), int(time.time() * 1000)))
        self.db.commit()
        result = self.mt.order_send(native)
        if result is None:
            raise ValueError('order_send gave no answer')
        order = int(getattr(result, 'order', 0) or 0)
        if order:
            self.db.execute('UPDATE sample_sends SET native_id=? WHERE account=? AND client=?', (str(order), self.account, client))
            self.db.commit()
        return {'sent': True, 'retcode': int(result.retcode), 'order': str(order) if order else None, 'comment': str(getattr(result, 'comment', '') or '')[:200]}

    def sample_lookup(self, args):
        """Finds the sample's order by magic number and comment (or the ticket order_send returned), open orders first."""
        self.sample_account(trading=False)
        client = args.get('clientId')
        if not isinstance(client, str) or not SAMPLE_CLIENT.fullmatch(client):
            raise ValueError('Invalid client id')
        row = self.db.execute('SELECT native_id, at FROM sample_sends WHERE account=? AND client=?', (self.account, client)).fetchone()
        native_id = row[0] if row else None
        since = (row[1] - 86400000) if row else int(time.time() * 1000) - 30 * 86400000
        def mine(o):
            return (o.magic == SAMPLE_MAGIC and o.comment == client) or (native_id is not None and str(o.ticket) == native_id)
        found = {}
        for o in self.history(self.mt.history_orders_get, since):
            if mine(o):
                found[o.ticket] = (o, False)
        for o in self.require_rows(self.mt.orders_get()):
            if mine(o):
                found[o.ticket] = (o, True)
        if len(found) > 1:
            raise ValueError('More than one order carries this client id')
        if not found:
            return {'orders': []}
        o, is_open = next(iter(found.values()))
        deals = self.require_rows(self.mt.history_deals_get(ticket=o.ticket))
        fills = [d for d in deals if d.order == o.ticket and d.type in (self.mt.DEAL_TYPE_BUY, self.mt.DEAL_TYPE_SELL)]
        volume = sum((D(str(d.volume)) for d in fills), D(0))
        average = sum((D(str(d.volume)) * D(str(d.price)) for d in fills), D(0)) / volume if volume else None
        states = {self.mt.ORDER_STATE_FILLED: 'filled', self.mt.ORDER_STATE_CANCELED: 'canceled', self.mt.ORDER_STATE_REJECTED: 'rejected', self.mt.ORDER_STATE_EXPIRED: 'expired',
                  getattr(self.mt, 'ORDER_STATE_STARTED', 0): 'started', getattr(self.mt, 'ORDER_STATE_PLACED', 1): 'placed', getattr(self.mt, 'ORDER_STATE_PARTIAL', 3): 'partial',
                  getattr(self.mt, 'ORDER_STATE_REQUEST_ADD', 8): 'request_add', getattr(self.mt, 'ORDER_STATE_REQUEST_MODIFY', 9): 'request_modify', getattr(self.mt, 'ORDER_STATE_REQUEST_CANCEL', 10): 'request_cancel'}
        kind = {self.mt.ORDER_TYPE_BUY_LIMIT: 'buy_limit', self.mt.ORDER_TYPE_SELL_LIMIT: 'sell_limit'}.get(o.type, 'other')
        return {'orders': [{'ticket': str(o.ticket), 'symbol': o.symbol, 'type': kind, 'volume': plain(o.volume_initial), 'price': plain(o.price_open),
                            'filled': plain(volume), 'average': str(average) if average is not None else None, 'open': is_open, 'state': states.get(o.state, 'unknown'),
                            'magic': int(o.magic), 'comment': str(o.comment), 'journalClient': client if native_id is not None and str(o.ticket) == native_id else None}]}

    def sample_positions(self):
        """Every open position with MT5's own dollar value of one tick per lot, for a limit across all brokers."""
        self.sample_account(trading=False)
        out = []
        for p in self.require_rows(self.mt.positions_get()):
            s = self.mt.symbol_info(p.symbol)
            if not s:
                raise ValueError('Unknown position symbol')
            out.append({'symbol': p.symbol, 'side': 'long' if p.type == self.mt.POSITION_TYPE_BUY else 'short', 'volume': plain(p.volume),
                        'price': float(p.price_current), 'tickValue': float(s.trade_tick_value), 'tickSize': plain(s.trade_tick_size)})
        return out

    def handle(self, op, args):
        if op == 'setup':
            return self.setup()
        if op == 'sample_snapshot':
            return self.sample_snapshot(args)
        if op == 'order_check':
            return self.sample_check(args)
        if op == 'order_send':
            return self.sample_send(args)
        if op == 'order_lookup':
            return self.sample_lookup(args)
        if op == 'sample_positions':
            return self.sample_positions()
        a = self.identity()
        if op == 'asset':
            return self.asset(args['instrument'])
        if op == 'account':
            since = args['since']
            deals = self.history(self.mt.history_deals_get, since)
            cash_types = {self.mt.DEAL_TYPE_BALANCE, self.mt.DEAL_TYPE_CREDIT, self.mt.DEAL_TYPE_CORRECTION, self.mt.DEAL_TYPE_BONUS}
            credits = [{'id': str(d.ticket), 'at': d.time_msc, 'usd': max(0, d.profit)} for d in deals if d.type in cash_types]
            return {'identity': self.account, 'connected': True, 'at': int(time.time() * 1000), 'buyingPowerUsd': max(0, a.margin_free), 'equityUsd': a.equity, 'credits': credits, 'cashHistoryComplete': True}
        if op == 'quotes':
            out = {}
            for symbol in args['symbols']:
                q = self.mt.symbol_info_tick(symbol)
                if q and self.mt.market_book_add(symbol):
                    try:
                        book = self.require_rows(self.mt.market_book_get(symbol))
                        bid_size = sum(x.volume_dbl for x in book if x.type == self.mt.BOOK_TYPE_BUY and x.price == q.bid)
                        ask_size = sum(x.volume_dbl for x in book if x.type == self.mt.BOOK_TYPE_SELL and x.price == q.ask)
                        if bid_size and ask_size:
                            out[symbol] = {'symbol': symbol, 'bid': q.bid, 'ask': q.ask, 'bidSize': bid_size, 'askSize': ask_size, 't': q.time_msc}
                    finally:
                        self.mt.market_book_release(symbol)
            return out
        if op == 'positions':
            orders = self.require_rows(self.mt.orders_get())
            out = []
            for p in self.require_rows(self.mt.positions_get()):
                long = p.type == self.mt.POSITION_TYPE_BUY
                reserved = sum(o.volume_current for o in orders if o.symbol == p.symbol and o.type == self.mt.ORDER_TYPE_SELL_LIMIT)
                out.append({'nativeSymbol': p.symbol, 'quantity': str(p.volume), 'available': str(max(0, p.volume - reserved) if long else 0), 'side': 'long' if long else 'short', 'price': str(p.price_current), 'average': str(p.price_open)})
            return out
        if op == 'order':
            return self.find_order(args)
        if op == 'openOrders':
            return [self.native_order(o) for o in self.require_rows(self.mt.orders_get())]
        if op == 'cancel':
            order = self.find_order({'id': args['id']})
            if not order or not order['clientId']:
                raise ValueError('Cannot cancel an unowned order')
            self.identity()
            result = self.mt.order_send({'action': self.mt.TRADE_ACTION_REMOVE, 'order': int(args['id']), 'magic': MAGIC})
            if not result or result.retcode != self.mt.TRADE_RETCODE_DONE:
                raise ValueError('Cancellation awaiting native confirmation')
            return {'requested': True}
        if op != 'submit':
            raise ValueError('Unsupported operation')
        r = args['request']
        if set(r) != {'instrument', 'side', 'quantity', 'price', 'clientId', 'timeInForce', 'reduceOnly'}:
            raise ValueError('Unexpected native target fields')
        self.asset(r['instrument'])
        if r['side'] not in ('buy', 'sell') or r['reduceOnly'] != (r['side'] == 'sell') or r['timeInForce'] not in ('day', 'gtc'):
            raise ValueError('Unsupported native execution semantics')
        client = r['clientId']
        if len(client) > 31 or not client.isalnum():
            raise ValueError('Invalid exact native client reference')
        encoded = json.dumps(r, sort_keys=True)
        old = self.db.execute('SELECT request,native_id FROM attempts WHERE account=? AND client=?', (self.account, client)).fetchone()
        if old:
            if old[0] != encoded:
                raise ValueError('Client reference already bound')
            found = self.find_order({'id': old[1], 'clientId': client})
            if found:
                return found
            raise ValueError('Prior native send unresolved; never resend')
        volume, price = D(r['quantity']), D(r['price'])
        symbol = self.mt.symbol_info(r['instrument']['nativeSymbol'])
        if not volume.is_finite() or not price.is_finite() or volume < D(str(symbol.volume_min)) or volume > D(str(symbol.volume_max)) or price <= 0:
            raise ValueError('Native volume or price invalid')
        if volume % D(str(symbol.volume_step)) or price % D(str(symbol.trade_tick_size)):
            raise ValueError('Native volume or price precision invalid')
        native = {'action': self.mt.TRADE_ACTION_PENDING, 'symbol': symbol.name, 'volume': float(volume), 'price': float(price),
                  'type': self.mt.ORDER_TYPE_BUY_LIMIT if r['side'] == 'buy' else self.mt.ORDER_TYPE_SELL_LIMIT,
                  'type_time': self.mt.ORDER_TIME_DAY if r['timeInForce'] == 'day' else self.mt.ORDER_TIME_GTC,
                  'type_filling': self.mt.ORDER_FILLING_RETURN, 'magic': MAGIC, 'comment': client}
        if r['reduceOnly']:
            positions = [p for p in self.require_rows(self.mt.positions_get(symbol=symbol.name)) if p.type == self.mt.POSITION_TYPE_BUY]
            pending = self.require_rows(self.mt.orders_get(symbol=symbol.name))
            reserved = sum((D(str(o.volume_current)) for o in pending if o.type == self.mt.ORDER_TYPE_SELL_LIMIT), D(0))
            if len(positions) != 1 or volume > D(str(positions[0].volume)) - reserved:
                raise ValueError('Reduction exceeds available long position')
            native['position'] = positions[0].ticket
        checked = self.mt.order_check(native)
        if not checked or checked.retcode != 0:
            raise ValueError('Native order check rejected')
        self.db.execute('INSERT INTO attempts VALUES(?,?,?,NULL)', (self.account, client, encoded))
        self.db.commit()
        self.identity()
        result = self.mt.order_send(native)
        if not result or result.retcode not in (self.mt.TRADE_RETCODE_DONE, self.mt.TRADE_RETCODE_PLACED, self.mt.TRADE_RETCODE_DONE_PARTIAL) or not result.order:
            raise ValueError('Native submission outcome unresolved')
        self.db.execute('UPDATE attempts SET native_id=? WHERE account=? AND client=?', (str(result.order), self.account, client))
        self.db.commit()
        found = self.find_order({'id': str(result.order), 'clientId': client})
        if not found:
            raise ValueError('Awaiting native order and fill readback')
        return found


def main():
    import MetaTrader5 as mt
    token = os.environ['GATE_MT5_BRIDGE_TOKEN']
    if len(token) < 32:
        raise ValueError('Use a bridge token of at least 32 characters')
    if not mt.initialize():
        raise RuntimeError('Terminal initialization failed')
    bridge = TerminalBridge(mt, os.environ['GATE_MT5_ACCOUNT'], os.environ.get('GATE_MT5_JOURNAL', 'gate-mt5.sqlite'), os.environ.get('GATE_MT5_MODE', 'live'))
    bridge.identity()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            try:
                if not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + token):
                    self.send_error(401)
                    return
                length = int(self.headers.get('Content-Length', '0'))
                if length <= 0 or length > 65536 or self.headers.get('Transfer-Encoding'):
                    self.send_error(413)
                    return
                request = json.loads(self.rfile.read(length))
                if set(request) != {'account', 'environment', 'args'} or request['account'] != bridge.account or request['environment'] != bridge.environment or not self.path.startswith('/v1/'):
                    raise ValueError('Invalid bridge request')
                result = bridge.handle(self.path[4:], request['args'])
                data = json.dumps({'ok': True, 'account': bridge.account, 'environment': bridge.environment, 'result': result}, allow_nan=False).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except Exception:
                self.send_error(409, 'Native operation unavailable or unresolved')

    server = HTTPServer(('127.0.0.1', int(os.environ.get('GATE_MT5_BRIDGE_PORT', '8766'))), Handler)
    server.socket.settimeout(10)
    server.serve_forever()


if __name__ == '__main__':
    main()

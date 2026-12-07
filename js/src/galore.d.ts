export declare const DEFAULT_BASE_URL: string;
export declare const LIVE_MCP_URL: string;
export declare const SITE_MCP_URL: string;
export declare const DISCLOSURE: string;

/** The live permissions shape. */
export interface Rules {
  connectionId: string;
  agents: string[];
  instruments: string[];
  sides: Array<'buy' | 'sell'>;
  timeInForce: string[];
  maxQuantity: number;
  maxOrderUsd: number;
  maxDailySubmittedUsd: number;
  maxOrdersPerDay: number;
  maxSnapshotAgeMs: number;
  /** Unix epoch milliseconds */
  expiresAt: number;
  /** The fixed text in DISCLOSURE (the service also takes the older limit-only text) */
  disclosure: string;
  confirmAboveUsd?: number;
  maxPositionUsd?: number;
  duplicateWindowSeconds?: number;
  /** Live-only fields that need brokerage data; accepted and listed in notChecked. */
  [liveOnly: string]: unknown;
}

/** A limit order in shares, as makeOrder builds it from quantity and limitPrice. The same shape as before market orders. */
export interface Order {
  /** One stable id per trade; reuse it only to retry the same trade. */
  eventId: string;
  connectionId: string;
  instrument: string;
  side: 'buy' | 'sell';
  quantity: number;
  limitPrice: number;
  orderType: 'limit';
  timeInForce: string;
  /** Unix epoch milliseconds, at most five minutes ahead */
  validUntil: number;
}

interface OrderBase {
  /** One stable id per trade; reuse it only to retry the same trade. */
  eventId: string;
  connectionId: string;
  instrument: string;
  side: 'buy' | 'sell';
  /** Optional: live, Galore picks one the rules allow. */
  timeInForce?: string;
  /** Unix epoch milliseconds, at most five minutes ahead. Optional. */
  validUntil?: number;
}
/** Shares or dollars, one of the two. */
type OrderSize = { quantity: number; notionalUsd?: never } | { notionalUsd: number; quantity?: never };
/** A limit order at limitPrice. */
export type LimitOrder = OrderBase & OrderSize & { orderType?: 'limit'; limitPrice: number };
/** A market order. Live, Galore sets a price cap from the quote; on the practice API pass context.marketPrice. */
export type MarketOrder = OrderBase & OrderSize & { orderType?: 'market'; limitPrice?: never };
/** Any order the service takes (the live submit_existing_order shape): market or limit, in shares or dollars. */
export type AnyOrder = Order | LimitOrder | MarketOrder;
/** What makeOrder returns: every field it always sets is present. */
type Made<T> = T & { orderType: 'market' | 'limit'; timeInForce: string; validUntil: number };
interface MakeOrderBase { instrument: string; side: 'buy' | 'sell'; eventId?: string; connectionId?: string; timeInForce?: string; validForMs?: number }

export interface Context {
  /** Overrides the clock, for tests */
  now?: number;
  ordersToday?: number;
  submittedTodayUsd?: number;
  positionUsd?: number;
  availableQuantity?: number;
  recentEventIds?: string[];
  /** Practice only: the current price a market order is checked at (with a 1% price cap). Live, Galore reads the quote. */
  marketPrice?: number;
}

export interface Check {
  rule: string;
  passed: boolean;
  detail: string;
  outcome?: 'stopped' | 'held' | 'needs_person';
}

export interface CheckResult {
  practice: true;
  decision: 'allowed' | 'stopped' | 'held' | 'needs_person';
  summary: string;
  orderValueUsd: number;
  /** Shares, worked out from notionalUsd when the order is in dollars */
  quantity?: number;
  /** The price the order was checked at: a market order's price cap */
  limitPrice?: number;
  checks: Check[];
  /** Rule fields that need brokerage data, accepted but not checked here */
  notChecked: string[];
  next?: { live: string; docs: string };
}

export declare class GaloreError extends Error {
  constructor(message: string, details?: { status?: number; code?: string; field?: string; body?: unknown });
  status?: number;
  code?: string;
  field?: string;
  body?: unknown;
}

export interface GaloreOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export declare class Galore {
  constructor(options?: GaloreOptions);
  baseUrl: string;
  overview(): Promise<Record<string, unknown>>;
  exampleRules(): Promise<{ practice: true; agent: string; rules: Rules; order: Order }>;
  check(agent: string, rules: Rules, order: AnyOrder, context?: Context): Promise<CheckResult>;
  openapi(): Promise<Record<string, unknown>>;
}

export declare function makeRules(options: {
  agents: string[]; instruments: string[]; maxOrderUsd: number; maxDailyUsd: number; maxQuantity: number; connectionId?: string;
  maxOrdersPerDay?: number; sides?: Array<'buy' | 'sell'>; timeInForce?: string[]; days?: number; confirmAboveUsd?: number; maxPositionUsd?: number;
}): Rules;
/** A limit order in shares (unchanged). */
export declare function makeOrder(options: MakeOrderBase & { quantity: number; limitPrice: number; orderType?: 'limit'; notionalUsd?: undefined }): Order;
/** A limit order in dollars. */
export declare function makeOrder(options: MakeOrderBase & { notionalUsd: number; limitPrice: number; orderType?: 'limit'; quantity?: undefined }): Made<LimitOrder> & { orderType: 'limit' };
/** A market order (leave out limitPrice), in shares or dollars. On the practice API, pass context.marketPrice to check. */
export declare function makeOrder(options: MakeOrderBase & { orderType?: 'market'; limitPrice?: undefined } & ({ quantity: number; notionalUsd?: undefined } | { notionalUsd: number; quantity?: undefined })): Made<MarketOrder> & { orderType: 'market' };
export declare function check(agent: string, rules: Rules, order: AnyOrder, context?: Context): Promise<CheckResult>;
export declare function exampleRules(): Promise<{ practice: true; agent: string; rules: Rules; order: Order }>;

/** A finite dollar amount. Still a number at runtime. */
export type Usd = number & { readonly __brand: 'Usd' };
/** A finite order quantity. Still a number at runtime. */
export type Quantity = number & { readonly __brand: 'Quantity' };
/** A finite limit price. Still a number at runtime. */
export type Price = number & { readonly __brand: 'Price' };
/** An API origin that passed the https check. Still a string at runtime. */
export type Origin = string & { readonly __brand: 'Origin' };
/** An API key that passed the origin lock. Still a string at runtime. */
export type ApiKey = string & { readonly __brand: 'ApiKey' };

export type DecisionKind = 'allowed' | 'stopped' | 'held' | 'needs_person';
export type AllowedDecision = { readonly kind: 'allowed' };
export type BlockedDecision = { readonly kind: 'stopped' | 'held' | 'needs_person' };
/** allowed is a different object from stopped, held, and needs_person. */
export type CheckDecision = AllowedDecision | BlockedDecision;
export function decisionOf(value: unknown): CheckDecision | null;
export function isAllowed(decision: CheckDecision | null): decision is AllowedDecision;
/**
 * Runs `send` only for an allowed decision. A BotAsk, or a stopped, held, or
 * needs_person decision, is not an AllowedDecision, so it cannot be passed here.
 */
export function orderIfAllowed<T>(decision: AllowedDecision, send: () => T): T;

export type WriteAccess = 'trading' | 'read_only' | 'not_accepted' | 'signed_in' | 'unknown';
export type TradingProbe = { readonly writeAccess: 'trading'; readonly problems: readonly string[] };
export type ReadOnlyProbe = { readonly writeAccess: 'read_only'; readonly problems: readonly string[] };
export type NotAcceptedProbe = { readonly writeAccess: 'not_accepted'; readonly problems: readonly string[] };
export type SignedInProbe = { readonly writeAccess: 'signed_in'; readonly problems: readonly string[] };
export type UnknownProbe = { readonly writeAccess: 'unknown'; readonly problems: readonly string[] };
/** signed_in and unknown are not TradingProbe. */
export type Probe = TradingProbe | ReadOnlyProbe | NotAcceptedProbe | SignedInProbe | UnknownProbe;
export function classifyAccess(value: unknown): WriteAccess;
export function probe(writeAccess: WriteAccess, problems?: readonly string[]): Probe;
export function canTrade(result: Probe): result is TradingProbe;
/** True for read_only and not_accepted. False for trading, signed_in, and unknown. */
export function stopsBeforeLink(result: Probe): result is ReadOnlyProbe | NotAcceptedProbe;

export default Galore;

export declare const DEFAULT_BASE_URL: string;
export declare const LIVE_MCP_URL: string;
export declare const SITE_MCP_URL: string;
export declare const DISCLOSURE: string;

/** The live connector's set_rules shape. */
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
  /** The fixed text in DISCLOSURE */
  disclosure: string;
  confirmAboveUsd?: number;
  maxPositionUsd?: number;
  duplicateWindowSeconds?: number;
  /** Live-only fields that need brokerage data; accepted and listed in notChecked. */
  [liveOnly: string]: unknown;
}

/** The live connector's send_trade order shape. */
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

export interface Context {
  /** Overrides the clock, for tests */
  now?: number;
  ordersToday?: number;
  submittedTodayUsd?: number;
  positionUsd?: number;
  availableQuantity?: number;
  recentEventIds?: string[];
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
  check(agent: string, rules: Rules, order: Order, context?: Context): Promise<CheckResult>;
  openapi(): Promise<Record<string, unknown>>;
}

export declare function makeRules(options: {
  agents: string[]; instruments: string[]; maxOrderUsd: number; maxDailyUsd: number; maxQuantity: number; connectionId?: string;
  maxOrdersPerDay?: number; sides?: Array<'buy' | 'sell'>; timeInForce?: string[]; days?: number; confirmAboveUsd?: number; maxPositionUsd?: number;
}): Rules;
export declare function makeOrder(options: {
  instrument: string; side: 'buy' | 'sell'; quantity: number; limitPrice: number;
  eventId?: string; connectionId?: string; timeInForce?: string; validForMs?: number;
}): Order;
export declare function check(agent: string, rules: Rules, order: Order, context?: Context): Promise<CheckResult>;
export declare function exampleRules(): Promise<{ practice: true; agent: string; rules: Rules; order: Order }>;
export default Galore;

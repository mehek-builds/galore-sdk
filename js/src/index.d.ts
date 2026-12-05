export declare const DEFAULT_BASE_URL: string;
export declare const LIVE_MCP_URL: string;
export declare const SITE_MCP_URL: string;

export interface Rules {
  agents: string[];
  instruments: string[];
  sides: Array<'buy' | 'sell'>;
  timeInForce: string[];
  maxQuantity: number;
  maxOrderUsd: number;
  maxDailySubmittedUsd: number;
  maxOrdersPerDay: number;
  /** Unix epoch milliseconds */
  expiresAt: number;
  connectionId?: string;
  maxSnapshotAgeMs?: number;
  confirmAboveUsd?: number;
  maxPositionUsd?: number;
  duplicateWindowSeconds?: number;
  disclosure?: string;
}

export interface Order {
  /** One stable id per trade; reuse it only to retry the same trade. */
  eventId: string;
  agent: string;
  instrument: string;
  side: 'buy' | 'sell';
  quantity: number;
  limitPrice: number;
  orderType?: 'limit';
  timeInForce: string;
  /** Unix epoch milliseconds, at most five minutes ahead */
  validUntil?: number;
  connectionId?: string;
}

export interface Context {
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
  next?: { live: string; docs: string };
}

export declare class GaloreError extends Error {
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
  exampleRules(): Promise<{ practice: true; rules: Rules; order: Order }>;
  check(rules: Rules, order: Order, context?: Context): Promise<CheckResult>;
  openapi(): Promise<Record<string, unknown>>;
}

export declare function makeRules(options: {
  agents: string[]; instruments: string[]; maxOrderUsd: number; maxDailyUsd: number; maxQuantity: number;
  maxOrdersPerDay?: number; sides?: Array<'buy' | 'sell'>; timeInForce?: string[]; days?: number; confirmAboveUsd?: number; maxPositionUsd?: number;
}): Rules;
export declare function check(rules: Rules, order: Order, context?: Context): Promise<CheckResult>;
export declare function exampleRules(): Promise<{ practice: true; rules: Rules; order: Order }>;
export default Galore;

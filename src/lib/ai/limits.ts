/**
 * Daily AI limits. Days are UTC, matching consume_ai_usage() in the database. Every limit can be
 * changed by env var without a code change; 0 turns that kind of AI call off.
 */
import 'server-only';

/** App-wide buckets. Per-caller buckets come from ./identity.ts. */
export const APP_BUCKET = 'app';
export const NIGHTLY_BUCKET = 'nightly';
export const INDEX_BUCKET = 'index';
export const VERIFY_EMAIL_BUCKET = 'verify-email';

/** Confirmation emails a day: per mailbox, per network, and for the whole app. */
export const VERIFY_EMAIL_LIMITS = { mailbox: 3, network: 10, app: 200 };

function readLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim() ?? '';
  // Strict on purpose: a typo must fall back to the safe default, never to "unlimited".
  return /^\d{1,6}$/.test(raw) ? Number(raw) : fallback;
}

export function aiLimits(): {
  account: number;
  app: number;
  nightly: number;
  indexAccount: number;
  indexApp: number;
} {
  return {
    account: readLimit('AI_DAILY_LIMIT_PER_ACCOUNT', 5),
    app: readLimit('AI_DAILY_LIMIT_APP', 200),
    nightly: readLimit('AI_DAILY_LIMIT_NIGHTLY', 200),
    // Posts and documents added to search. Each is at most 200 embedding calls (rag/chunk.ts).
    indexAccount: readLimit('AI_DAILY_LIMIT_INDEX_PER_ACCOUNT', 50),
    indexApp: readLimit('AI_DAILY_LIMIT_INDEX_APP', 1000),
  };
}

/** When today's counters stop applying. */
export function nextUtcMidnight(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

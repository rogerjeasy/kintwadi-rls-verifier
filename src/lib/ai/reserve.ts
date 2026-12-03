/**
 * The decision behind every AI request: allow it and count it, or refuse it and count nothing.
 * Takes a transaction so it can be tested against a real database; request handlers call
 * `reserveAiCall()` in ./quota.ts instead.
 */
import 'server-only';
import { eq, sql, type SQL } from 'drizzle-orm';
import { aiUsageUnlock, users } from '@/db/schema';
import { isPlatformAdminEmail } from '@/lib/admin/access';
import type { Tx } from '@/db/rls';
import { isDemoAccountEmail, quotaBucket, verificationBuckets } from './identity';
import {
  aiLimits,
  APP_BUCKET,
  INDEX_BUCKET,
  NIGHTLY_BUCKET,
  nextUtcMidnight,
  VERIFY_EMAIL_BUCKET,
  VERIFY_EMAIL_LIMITS,
} from './limits';
import type { AiBlock, AiBlockReason } from './types';

type Executor = { execute: (query: SQL) => PromiseLike<unknown> };
export type UsageBucket = { bucket: string; limit: number };

/**
 * Count one call against every bucket, or none. Returns null when allowed, or the full bucket.
 * Put shared buckets last (lock order; see drizzle/0052). Throws on database errors, so callers
 * fail closed.
 */
export async function consumeUsage(db: Executor, entries: UsageBucket[]): Promise<UsageBucket | null> {
  const buckets = sql.join(entries.map((e) => sql`${e.bucket}::text`), sql`, `);
  const limits = sql.join(entries.map((e) => sql`${e.limit}::int`), sql`, `);
  const rows = (await db.execute(
    sql`select consume_ai_usage(array[${buckets}]::text[], array[${limits}]::int[]) as full_position`,
  )) as { full_position: number }[];
  const position = rows[0]?.full_position;
  if (typeof position !== 'number') throw new Error('consume_ai_usage returned no result');
  return position === 0 ? null : entries[position - 1];
}

/** Returns null when the call is allowed (and now counted), or the reason it was refused. */
export async function reserveInTx(tx: Tx, userId: string, forwardedFor: string | null): Promise<AiBlock | null> {
  const limits = aiLimits();
  const block = (reason: AiBlockReason): AiBlock => ({
    reason,
    limit: limits.account,
    resetsAt: nextUtcMidnight().toISOString(),
  });

  // Read the account fresh: the session token can be weeks old.
  const [user] = await tx
    .select({ email: users.email, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new Error('unknown_user');

  const app: UsageBucket = { bucket: APP_BUCKET, limit: limits.app };
  const own: UsageBucket = { bucket: quotaBucket(user.email, forwardedFor), limit: limits.account };

  // Demo accounts are shared and their passwords are public, so they can never be unlocked.
  if (isDemoAccountEmail(user.email)) {
    const full = await consumeUsage(tx, [own, app]);
    return full ? block(full === own ? 'demo_limit' : 'app_limit') : null;
  }

  const [unlock] = await tx
    .select({ userId: aiUsageUnlock.userId })
    .from(aiUsageUnlock)
    .where(eq(aiUsageUnlock.userId, userId))
    .limit(1);
  if (!unlock && !user.emailVerified) return block('verify_email');

  const unlimited = Boolean(unlock) || isPlatformAdminEmail(user.email);
  const full = await consumeUsage(tx, unlimited ? [app] : [own, app]);
  return full ? block(full === own ? 'account_limit' : 'app_limit') : null;
}

/**
 * Nightly digests run without a user, but any new circle gets one, so they need their own cap.
 * Call before each model call in the job; false means stop for today.
 */
export async function reserveNightlyCall(db: Executor): Promise<boolean> {
  return (await consumeUsage(db, [{ bucket: NIGHTLY_BUCKET, limit: aiLimits().nightly }])) === null;
}

/**
 * Count one post or document being added to search. This doesn't use up AI requests or need a
 * confirmed email (so earlier records are searchable once it is), but it has its own limits.
 * False means keep the record and skip indexing it.
 */
export async function reserveIndexingInTx(tx: Tx, userId: string, forwardedFor: string | null): Promise<boolean> {
  const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new Error('unknown_user');
  const limits = aiLimits();
  const full = await consumeUsage(tx, [
    { bucket: `index-${quotaBucket(user.email, forwardedFor)}`, limit: limits.indexAccount },
    { bucket: INDEX_BUCKET, limit: limits.indexApp },
  ]);
  return full === null;
}

/** Count one confirmation email, so sign-ups can't be used to flood someone's inbox. */
export async function reserveVerificationEmail(
  db: Executor,
  email: string,
  forwardedFor: string | null,
): Promise<boolean> {
  const { mailbox, network } = verificationBuckets(email, forwardedFor);
  const full = await consumeUsage(db, [
    { bucket: mailbox, limit: VERIFY_EMAIL_LIMITS.mailbox },
    { bucket: network, limit: VERIFY_EMAIL_LIMITS.network },
    { bucket: VERIFY_EMAIL_BUCKET, limit: VERIFY_EMAIL_LIMITS.app },
  ]);
  return full === null;
}

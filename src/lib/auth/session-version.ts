/**
 * Makes sign-in tokens (JWTs) revocable. Each account has a `session_version`, copied into its
 * token as `sv` at sign-in and checked whenever the session is read. Raising the number signs out
 * every existing session, including one held by whoever registered the address first.
 *
 * Tokens without `sv` are rejected: they were issued before this check, so we can't tell whether
 * they should have been revoked.
 */
import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { accounts, users } from '@/db/schema';
import type { Tx } from '@/db/rls';

type Token = { sub?: string; sv?: unknown };
/** The account record Auth.js passes along at sign-in. */
type SignedInUser = { id?: string; sessionVersion?: unknown };

/**
 * Auth.js `jwt` callback logic. Returns the token, or null to end the session. Pass `signedIn`
 * only at sign-in. Errors from `read` propagate: Auth.js then treats the request as signed out.
 *
 * At sign-in, the token gets the version read together WITH the password or OAuth link, never a
 * newer one. Otherwise, a sign-in that started before a password reset could outlive it.
 */
export async function applySessionVersion<T extends Token>(
  token: T,
  signedIn: SignedInUser | undefined,
  read: (userId: string) => Promise<number | null>,
): Promise<T | null> {
  const userId = signedIn ? signedIn.id : token.sub;
  if (!userId) return null;
  const current = await read(userId);
  if (current === null) return null;
  if (signedIn) return signedIn.sessionVersion === current ? { ...token, sv: current } : null;
  return token.sv === current ? token : null;
}

export async function readSessionVersion(db: Pick<Tx, 'select'>, userId: string): Promise<number | null> {
  const [row] = await db
    .select({ version: users.sessionVersion })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.version ?? null;
}

/**
 * Sign the account out everywhere. Raising the version also unlinks all of its push devices, using
 * a database trigger that RLS can't limit (drizzle/0054). Always pass a transaction.
 *
 * `removeOAuth` also unlinks Google/Apple, because someone who
 * controlled the account before its owner did could have linked their own. Only use it when the
 * account has a password, or its owner could lose their only way to sign in.
 */
export async function revokeSessions(
  db: Pick<Tx, 'update' | 'delete'>,
  userId: string,
  opts: { removeOAuth: boolean },
): Promise<void> {
  await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(eq(users.id, userId));
  if (opts.removeOAuth) await db.delete(accounts).where(eq(accounts.userId, userId));
}

/**
 * Check that a session is still valid and keep it valid until this transaction ends. If
 * revokeSessions() runs first, this returns false. Otherwise, revokeSessions() waits for this
 * transaction, then cleans up what it saved.
 *
 * Use it before saving anything that must not outlive a sign-out. `sessionVersion` must come from
 * the request's own session (`requireSession()`), never from a new database read.
 */
export async function holdSession(
  tx: Pick<Tx, 'select'>,
  userId: string,
  sessionVersion: number | undefined,
): Promise<boolean> {
  if (typeof sessionVersion !== 'number') return false;
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.sessionVersion, sessionVersion)))
    .for('share');
  return rows.length === 1;
}

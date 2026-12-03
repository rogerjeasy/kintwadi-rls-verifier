/**
 * Proof that an account's owner controls its email address (`user.email_verified`). Sign-up doesn't
 * prove it, so AI requests and platform-admin access both check it.
 *
 * Links reuse Auth.js's `verification_token` table. Only a hash is stored, and the identifier
 * includes the user AND the email, so a link stops working if the address changes.
 * Identity tables have no RLS, so these take any executor.
 */
import 'server-only';
import { and, eq, gt, isNull, like, sql } from 'drizzle-orm';
import { users, verificationTokens } from '@/db/schema';
import { isPlatformAdminEmail } from '@/lib/admin/access';
import type { Tx } from '@/db/rls';
import { revokeSessions } from './session-version';
import { hashToken, randomToken } from './tokens';

type IdentityDb = Pick<Tx, 'select' | 'insert' | 'update' | 'delete'>;

const TTL_MS = 24 * 60 * 60 * 1000;

const identifierPrefix = (userId: string) => `verify-email:${userId}:`;
const identifierFor = (userId: string, email: string) => identifierPrefix(userId) + email.toLowerCase();

/** Create a confirmation token, replacing any earlier ones. Email it to `user.email` only. */
export async function issueEmailToken(db: IdentityDb, user: { id: string; email: string }): Promise<string> {
  const token = randomToken();
  await db.delete(verificationTokens).where(like(verificationTokens.identifier, `${identifierPrefix(user.id)}%`));
  await db.insert(verificationTokens).values({
    identifier: identifierFor(user.id, user.email),
    token: hashToken(token),
    expires: new Date(Date.now() + TTL_MS),
  });
  return token;
}

/**
 * Use a token once and mark the account's CURRENT email as confirmed. Run in a transaction.
 *
 * Someone else may have registered this address first, so this also signs out every session,
 * including the current one. If the account has a password, it unlinks Google/Apple too.
 */
export async function consumeEmailToken(db: IdentityDb, userId: string, token: string): Promise<boolean> {
  const [user] = await db
    .select({ email: users.email, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return false;
  const used = await db
    .delete(verificationTokens)
    .where(
      and(
        eq(verificationTokens.identifier, identifierFor(userId, user.email)),
        eq(verificationTokens.token, hashToken(token)),
        gt(verificationTokens.expires, new Date()),
      ),
    )
    .returning({ identifier: verificationTokens.identifier });
  if (used.length === 0) return false;
  const updated = await db
    .update(users)
    .set({ emailVerified: new Date() })
    .where(and(eq(users.id, userId), eq(users.email, user.email)))
    .returning({ id: users.id });
  if (updated.length !== 1) return false;
  await revokeSessions(db, userId, { removeOAuth: Boolean(user.passwordHash) });
  return true;
}

/**
 * Record an OAuth-verified address, but only if it IS this account's address. Auth.js lets a
 * signed-in user link a provider account with a different email, which proves nothing about theirs.
 */
export async function confirmEmailFromOAuth(db: IdentityDb, userId: string, verifiedEmail: string): Promise<void> {
  await db
    .update(users)
    .set({ emailVerified: new Date() })
    .where(
      and(
        eq(users.id, userId),
        sql`lower(${users.email}) = ${verifiedEmail.toLowerCase()}`,
        isNull(users.emailVerified),
      ),
    );
}

/** Allowlisted AND confirmed, read fresh from the database rather than from the session token. */
export async function readVerifiedAdmin(db: IdentityDb, userId: string): Promise<boolean> {
  const [user] = await db
    .select({ email: users.email, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return Boolean(user?.emailVerified) && isPlatformAdminEmail(user.email);
}

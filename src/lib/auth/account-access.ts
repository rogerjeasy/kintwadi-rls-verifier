/**
 * Changes to who can get into an account. Each one ends every existing session in the same
 * transaction as the change, so always pass a transaction.
 *
 * 🔒 Lock order: always lock the `user` row BEFORE touching its reset tokens. That makes these
 * changes take turns, so a reset link can't slip past an email or password change.
 */
import 'server-only';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { passwordResetTokens, users } from '@/db/schema';
import type { Tx } from '@/db/rls';
import { revokeSessions } from './session-version';
import { hashToken, randomToken } from './tokens';

type IdentityTx = Pick<Tx, 'select' | 'insert' | 'update' | 'delete'>;

const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Replace a password whose current value was just verified. Returns false, changing nothing, if it
 * changed in the meantime (for example, a reset finished first). Google/Apple links are kept: the
 * account's owner made this change.
 */
export async function replacePassword(
  tx: IdentityTx,
  userId: string,
  verifiedHash: string,
  newHash: string,
): Promise<boolean> {
  const updated = await tx
    .update(users)
    .set({ passwordHash: newHash })
    .where(and(eq(users.id, userId), eq(users.passwordHash, verifiedHash)))
    .returning({ id: users.id });
  if (updated.length !== 1) return false;
  await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
  await revokeSessions(tx, userId, { removeOAuth: false });
  return true;
}

/**
 * Call when an admin moves an account to a new email address. The previous holder loses all access:
 * password, sessions, reset links and Google/Apple. The new owner gets in with "Forgot password",
 * which also works for accounts without a password, and then confirms the new address.
 */
export async function resetAccessForNewEmail(tx: IdentityTx, userId: string): Promise<void> {
  await tx.update(users).set({ passwordHash: null, emailVerified: null }).where(eq(users.id, userId));
  await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
  await revokeSessions(tx, userId, { removeOAuth: true });
}

/**
 * Create a password-reset token, but only if the account still uses `email`. Returns null if it has
 * changed. Email the link only after the transaction commits, and only to that address.
 */
export async function issuePasswordReset(tx: IdentityTx, userId: string, email: string): Promise<string | null> {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), sql`lower(${users.email}) = ${email.toLowerCase()}`))
    .limit(1)
    .for('update');
  if (!user) return null;
  const token = randomToken();
  await tx.insert(passwordResetTokens).values({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + RESET_TTL_MS),
  });
  return token;
}

/**
 * Use a reset token once and set the new password. Returns false, changing nothing, if the token is
 * invalid, used, expired or cancelled. Whoever had access before loses it. If this password account
 * was never confirmed, Google/Apple are unlinked too.
 */
export async function completePasswordReset(
  tx: IdentityTx,
  userId: string,
  tokenHash: string,
  newHash: string,
): Promise<boolean> {
  const [user] = await tx
    .select({ passwordHash: users.passwordHash, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .for('update');
  if (!user) return false;
  const claimed = await tx
    .delete(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.userId, userId),
        eq(passwordResetTokens.tokenHash, tokenHash),
        isNull(passwordResetTokens.usedAt),
        gt(passwordResetTokens.expiresAt, new Date()),
      ),
    )
    .returning({ id: passwordResetTokens.id });
  if (claimed.length === 0) return false;
  await tx.update(users).set({ passwordHash: newHash }).where(eq(users.id, userId));
  await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
  await revokeSessions(tx, userId, { removeOAuth: Boolean(user.passwordHash) && !user.emailVerified });
  return true;
}

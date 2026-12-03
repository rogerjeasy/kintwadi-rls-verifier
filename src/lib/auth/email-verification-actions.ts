'use server';

/**
 * Confirm ownership of the signed-in account's email.
 *
 * Both actions need a session. For confirmEmail this matters: if someone registers YOUR address
 * and you click the link they triggered, it must not confirm THEIR account.
 */
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { headers } from 'next/headers';
import { auth, signOut } from '@/auth';
import { db } from '@/db';
import { users } from '@/db/schema';
import { requireSession } from '@/db/dal';
import { reserveVerificationEmail } from '@/lib/ai/reserve';
import { sendEmailVerificationEmail } from '@/lib/email';
import { serverLog } from '@/lib/log';
import { getAppOrigin } from '@/lib/url';
import { consumeEmailToken, issueEmailToken } from './email-ownership';

export type RequestVerificationResult = { ok: true } | { ok: false; reason: 'too_many' | 'failed' };
export type ConfirmEmailResult = { ok: true } | { ok: false; reason: 'sign_in' | 'invalid' | 'failed' };

export async function requestEmailVerification(): Promise<RequestVerificationResult> {
  const session = await requireSession();
  const userId = session.id!;
  serverLog('auth', 'requestEmailVerification', 'start', { actor: userId });
  try {
    const [user] = await db
      .select({ id: users.id, email: users.email, emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return { ok: false, reason: 'failed' };
    if (user.emailVerified) {
      serverLog('auth', 'requestEmailVerification', 'skipped', { actor: userId, reason: 'already_verified' });
      return { ok: true };
    }

    const forwardedFor = (await headers()).get('x-forwarded-for');
    if (!(await reserveVerificationEmail(db, user.email, forwardedFor))) {
      serverLog('auth', 'requestEmailVerification', 'failure', { actor: userId, reason: 'too_many' });
      return { ok: false, reason: 'too_many' };
    }

    const token = await db.transaction((tx) => issueEmailToken(tx, user));
    const origin = await getAppOrigin();
    const result = await sendEmailVerificationEmail(user.email, `${origin}/verify-email?token=${token}`);
    if (!result.delivered) {
      serverLog('auth', 'requestEmailVerification', 'failure', { actor: userId, reason: result.reason });
      return { ok: false, reason: 'failed' };
    }
    serverLog('auth', 'requestEmailVerification', 'success', { actor: userId });
    return { ok: true };
  } catch (err) {
    serverLog('auth', 'requestEmailVerification', 'failure', { actor: userId, reason: (err as Error)?.name ?? 'error' });
    return { ok: false, reason: 'failed' };
  }
}

/** FormData keeps the token out of Next's dev server-action logs. */
export async function confirmEmail(formData: FormData): Promise<ConfirmEmailResult> {
  // Not requireSession(): its redirect would drop the token, so let the page offer sign-in.
  const userId = (await auth())?.user?.id;
  if (!userId) {
    serverLog('auth', 'confirmEmail', 'failure', { reason: 'no_session' });
    return { ok: false, reason: 'sign_in' };
  }
  serverLog('auth', 'confirmEmail', 'start', { actor: userId });
  const token = z.string().min(20).max(200).safeParse(formData.get('token'));
  if (!token.success) {
    serverLog('auth', 'confirmEmail', 'failure', { actor: userId, reason: 'invalid_token' });
    return { ok: false, reason: 'invalid' };
  }
  try {
    const ok = await db.transaction((tx) => consumeEmailToken(tx, userId, token.data));
    if (!ok) {
      serverLog('auth', 'confirmEmail', 'failure', { actor: userId, reason: 'invalid_or_expired_token' });
      return { ok: false, reason: 'invalid' };
    }
    serverLog('auth', 'confirmEmail', 'success', { actor: userId });
    try {
      // Confirming ended this session too, so clear its cookie. The page asks for a new sign-in.
      await signOut({ redirect: false });
    } catch (err) {
      serverLog('auth', 'confirmEmail.signOut', 'failure', { actor: userId, reason: (err as Error)?.name ?? 'error' });
    }
    return { ok: true };
  } catch (err) {
    serverLog('auth', 'confirmEmail', 'failure', { actor: userId, reason: (err as Error)?.name ?? 'error' });
    return { ok: false, reason: 'failed' };
  }
}

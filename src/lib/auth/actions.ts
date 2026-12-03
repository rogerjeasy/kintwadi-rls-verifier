'use server';

/**
 * Authentication server actions — the real logic behind the auth screens.
 * Each returns a serializable result the client can render (inline error + toast), except
 * social sign-in which redirects. Identity tables have no RLS, so these use the base `db`.
 */
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { AuthError } from 'next-auth';
import { redirect } from 'next/navigation';
import { db } from '@/db';
import { users, passwordResetTokens } from '@/db/schema';
import { hashPassword } from '@/lib/password';
import { hashToken } from '@/lib/auth/tokens';
import { completePasswordReset, issuePasswordReset } from '@/lib/auth/account-access';
import { sendPasswordResetEmail } from '@/lib/email';
import { signIn, signOut, authProviders, auth } from '@/auth';
import { isPlatformAdminEmail } from '@/lib/admin/access';
import { serverLog, maskEmail } from '@/lib/log';
import { getAppOrigin } from '@/lib/url';
import { safeInternalPath } from '@/lib/utils';
import { isDeliverableEmail } from '@/lib/email-address';

// On success, sign-in / sign-up include `redirectTo` so the client can navigate in a single hop.
// Computing the destination here (server-side, from the verified credential) avoids a second
// server-action round-trip after sign-in — that extra `resolveLandingPath()` call was what left
// the spinner hung when it stalled on the deployment, never reaching the navigation.
export type ActionResult =
  | { ok: true; redirectTo?: string }
  | { ok: false; error: string };

/**
 * Where a freshly-signed-in user should land. Platform admins (email allowlist) go straight to
 * the cross-tenant `/admin` console; everyone else to their own `/dashboard`. The email is read
 * from the verified server session, so the destination can't be spoofed by the client. Called
 * from the client AFTER sign-in succeeds (the session cookie isn't yet readable within the same
 * request as `signIn`).
 */
export async function resolveLandingPath(): Promise<string> {
  const session = await auth();
  if (isPlatformAdminEmail(session?.user?.email)) {
    return '/admin';
  }
  return '/dashboard';
}

// ---------------------------------------------------------------------------
// Sign out — destroys the session server-side, then redirects to sign-in.
// ---------------------------------------------------------------------------
export async function signOutAction(): Promise<void> {
  // Clear the session but DON'T let Auth.js build the redirect: it resolves `redirectTo` against
  // AUTH_URL, which is pinned to the production domain — so a local sign-out would bounce to the
  // deployed site. Instead redirect via next/navigation, which is relative to the CURRENT request
  // host (localhost in dev, the deployed origin in prod). Land on the public homepage, not /sign-in.
  await signOut({ redirect: false });
  serverLog('auth', 'signOut', 'success');
  redirect('/');
}

const passwordRule = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .regex(/[A-Z]/, 'Include at least one uppercase letter')
  .regex(/[a-z]/, 'Include at least one lowercase letter')
  .regex(/[0-9]/, 'Include at least one number');

// ---------------------------------------------------------------------------
// Sign up (email + password)
// ---------------------------------------------------------------------------
const signUpSchema = z.object({
  fullName: z.string().trim().min(2, 'Please enter your full name').max(100, 'Name is too long'),
  email: z.string().trim().email('Please enter a valid email address'),
  password: passwordRule,
});

export async function signUpWithCredentials(formData: FormData): Promise<ActionResult> {
  // Read from FormData (not a plain object) so Next's dev server never logs the raw password.
  const parsed = signUpSchema.safeParse({
    fullName: (formData.get('fullName') ?? '').toString(),
    email: (formData.get('email') ?? '').toString(),
    password: (formData.get('password') ?? '').toString(),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Please check your details.' };
  }
  const email = parsed.data.email.toLowerCase();

  // Demo and reserved domains can't receive mail, and `.demo` accounts have their own AI rules.
  // Only the seed and "Run demo" may create them.
  if (!isDeliverableEmail(email)) {
    serverLog('auth', 'signUp', 'failure', { email: maskEmail(email), reason: 'undeliverable_email' });
    return { ok: false, error: 'Please use an email address that can receive mail.' };
  }

  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);
  if (existing) {
    serverLog('auth', 'signUp', 'failure', { email: maskEmail(email), reason: 'already_exists' });
    return { ok: false, error: 'An account with this email already exists. Try signing in.' };
  }

  const passwordHash = await hashPassword(parsed.data.password);
  await db.insert(users).values({ name: parsed.data.fullName, email, passwordHash });
  serverLog('auth', 'signUp', 'success', { email: maskEmail(email) });

  // Auto sign-in so the user lands in onboarding already authenticated.
  try {
    await signIn('credentials', { email, password: parsed.data.password, redirect: false });
  } catch {
    // The account exists; if auto sign-in hiccups, the client falls back to the sign-in page.
    serverLog('auth', 'signUp.autoSignIn', 'failure', { email: maskEmail(email) });
    return { ok: false, error: 'Account created. Please sign in to continue.' };
  }
  // Hand the landing page back so the client navigates in a single hop after the success toast.
  // The `from=signup` marker lets the onboarding screen offer a "Skip onboarding" shortcut that is
  // ONLY shown on this first-run, post-signup visit (not when onboarding is reached any other way).
  return { ok: true, redirectTo: '/onboarding?from=signup' };
}

// ---------------------------------------------------------------------------
// Sign in (email + password)
// ---------------------------------------------------------------------------
const signInSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

export async function signInWithCredentials(formData: FormData): Promise<ActionResult> {
  const parsed = signInSchema.safeParse({
    email: (formData.get('email') ?? '').toString(),
    password: (formData.get('password') ?? '').toString(),
  });
  if (!parsed.success) {
    return { ok: false, error: 'Please enter a valid email and password.' };
  }
  const email = parsed.data.email.toLowerCase();
  try {
    await signIn('credentials', {
      email,
      password: parsed.data.password,
      redirect: false,
    });
    // Note: a successful login is also recorded to the per-circle audit_log via the Auth.js
    // `signIn` event (see src/auth.ts → recordLoginEvent). This is the operational log line.
    serverLog('auth', 'signIn', 'success', { email: maskEmail(email) });
    // Resolve the landing page HERE (server-side, from the verified credential) and hand it back
    // so the client navigates in a single hop. A sanitized same-origin ?callbackUrl wins;
    // otherwise platform admins land on the cross-tenant console and everyone else on their
    // dashboard. The destination can't be spoofed by the client.
    const callbackUrl = safeInternalPath((formData.get('callbackUrl') ?? '').toString());
    const redirectTo = callbackUrl ?? (isPlatformAdminEmail(email) ? '/admin' : '/dashboard');
    return { ok: true, redirectTo };
  } catch (err) {
    if (err instanceof AuthError) {
      serverLog('auth', 'signIn', 'failure', { email: maskEmail(email), reason: 'bad_credentials' });
      return { ok: false, error: 'Invalid email or password. Please try again.' };
    }
    serverLog('auth', 'signIn', 'failure', { email: maskEmail(email), reason: 'error' });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Social sign-in (Google / Apple) — redirects on success.
// ---------------------------------------------------------------------------
export async function socialSignIn(
  provider: 'google' | 'apple',
  callbackUrl?: string,
): Promise<ActionResult> {
  if (!authProviders[provider]) {
    return {
      ok: false,
      error: `${provider === 'google' ? 'Google' : 'Apple'} sign-in isn't configured yet.`,
    };
  }
  // Throws NEXT_REDIRECT to navigate to the provider — that's the success path.
  await signIn(provider, { redirectTo: callbackUrl || '/dashboard' });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Forgot password — issue a one-time reset link.
// ---------------------------------------------------------------------------
export async function requestPasswordReset(formData: FormData): Promise<ActionResult> {
  const parsed = z.string().trim().email().safeParse((formData.get('email') ?? '').toString());
  if (!parsed.success) return { ok: false, error: 'Please enter a valid email address.' };
  const email = parsed.data.toLowerCase();
  // Before the lookup: if this fails, it must fail the same way whether or not the account exists.
  const origin = await getAppOrigin();

  const [user] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);

  // Respond identically whether or not the account exists — no account enumeration.
  // The token is null if the account's email changed after the lookup above.
  const token = user ? await db.transaction((tx) => issuePasswordReset(tx, user.id, user.email)) : null;
  if (user && token) {
    const resetUrl = `${origin}/reset-password?token=${token}&uid=${user.id}`;
    try {
      await sendPasswordResetEmail(user.email, resetUrl);
    } catch (err) {
      console.error('[auth] failed to send reset email:', (err as Error)?.name ?? 'error');
    }
  }
  // Log without revealing existence to the client (response is identical either way); the
  // `found` flag stays in server logs only, never in the API response — no account enumeration.
  serverLog('auth', 'requestPasswordReset', 'success', { email: maskEmail(email), found: Boolean(user) });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Reset password — consume the token, set the new password.
// ---------------------------------------------------------------------------
const resetSchema = z.object({
  token: z.string().min(1),
  uid: z.string().min(1),
  password: passwordRule,
});

export async function resetPassword(formData: FormData): Promise<ActionResult> {
  // FormData keeps the new password + reset token out of Next's dev server-action logs.
  const parsed = resetSchema.safeParse({
    token: (formData.get('token') ?? '').toString(),
    uid: (formData.get('uid') ?? '').toString(),
    password: (formData.get('password') ?? '').toString(),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Your new password is invalid.' };
  }
  const { token, uid, password } = parsed.data;

  const [row] = await db
    .select()
    .from(passwordResetTokens)
    .where(sql`${passwordResetTokens.userId} = ${uid} and ${passwordResetTokens.tokenHash} = ${hashToken(token)}`)
    .limit(1);

  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
    serverLog('auth', 'resetPassword', 'failure', { actor: uid, reason: 'invalid_or_expired_token' });
    return { ok: false, error: 'This reset link is invalid or has expired. Please request a new one.' };
  }

  const passwordHash = await hashPassword(password);
  // The check above only avoids needless hashing. This one decides, with the account locked.
  const done = await db.transaction((tx) => completePasswordReset(tx, uid, hashToken(token), passwordHash));
  if (!done) {
    serverLog('auth', 'resetPassword', 'failure', { actor: uid, reason: 'token_no_longer_valid' });
    return { ok: false, error: 'This reset link is invalid or has expired. Please request a new one.' };
  }
  serverLog('auth', 'resetPassword', 'success', { actor: uid });
  return { ok: true };
}

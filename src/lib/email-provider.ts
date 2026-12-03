/**
 * Which email service this environment uses. Framework-free, so the app (src/lib/email.ts) and the
 * deploy check (src/lib/deploy/config.ts) always agree.
 */
export type EmailProvider = 'ses' | 'smtp' | 'resend' | 'console';
export type Env = Record<string, string | undefined>;

export const DEFAULT_EMAIL_FROM = 'Kintwadi <onboarding@resend.dev>';

/** True when the SDK's default credential chain has something to work with (key, role, or profile). */
export function hasAwsCredentials(env: Env): boolean {
  return (
    Boolean(env.AWS_REGION) &&
    Boolean(env.AWS_ACCESS_KEY_ID || env.AWS_ROLE_ARN || env.AWS_WEB_IDENTITY_TOKEN_FILE || env.AWS_PROFILE)
  );
}

/** True when an SMTP server is fully configured (host + credentials). */
export function hasSmtpConfig(env: Env): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

/** Resend's shared test sender. It only delivers to the Resend account owner, and isn't valid for SES. */
export function isResendSandbox(from: string): boolean {
  return /@resend\.dev>?\s*$/i.test(from);
}

/** Decide which email backend to use. Explicit env wins; otherwise auto-detect. */
export function resolveEmailProvider(env: Env, from: string): EmailProvider {
  const explicit = env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (explicit === 'ses' || explicit === 'smtp' || explicit === 'resend' || explicit === 'console') {
    return explicit;
  }
  // Auto: SMTP first (most explicit — the user set SMTP_* on purpose), then SES, then Resend.
  if (hasSmtpConfig(env)) return 'smtp';
  if (hasAwsCredentials(env) && env.EMAIL_FROM && !isResendSandbox(from)) return 'ses';
  if (env.RESEND_API_KEY) return 'resend';
  return 'console';
}

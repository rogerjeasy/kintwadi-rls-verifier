import 'server-only';
import { headers } from 'next/headers';

/**
 * The app's own origin (`scheme://host`), used to build absolute links.
 *
 * 🔒 Many of these links carry private tokens (password reset, email confirmation, invites, the
 * emergency card). Outside local development, the origin therefore comes ONLY from configuration,
 * never from the request: a forged Host header could send someone's token to another site.
 *
 *  - Vercel preview: that deployment's own address (`VERCEL_URL`).
 *  - Production: `AUTH_URL`, or else Vercel's `VERCEL_PROJECT_PRODUCTION_URL`. Throws if neither is set.
 *  - Local development: the request host, so any port works.
 */
export async function getAppOrigin(): Promise<string> {
  if (process.env.NODE_ENV === 'production') return configuredOrigin();
  try {
    const h = await headers();
    const host = h.get('x-forwarded-host') ?? h.get('host');
    if (host) {
      const proto = h.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
      return `${proto}://${host}`;
    }
  } catch {
    // `headers()` threw → no request scope. Use the fallback below.
  }
  return process.env.AUTH_URL?.trim() ? configuredOrigin() : 'http://localhost:3000';
}

function configuredOrigin(): string {
  const configured =
    process.env.VERCEL_ENV === 'preview'
      ? process.env.VERCEL_URL
      : process.env.AUTH_URL?.trim() || process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const value = configured?.trim();
  if (!value) throw new Error('App origin is not configured (set AUTH_URL).');
  // AUTH_URL may have no scheme (see src/auth.ts) or may include a path, so keep only the origin.
  return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).origin;
}

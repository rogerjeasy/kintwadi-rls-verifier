/**
 * The email address an OAuth provider vouches for, or null. Only providers that verify addresses
 * count, and only when they say this one is verified (Apple may send the flag as a string).
 */
export function verifiedOAuthEmail(provider: string | undefined, profile: unknown): string | null {
  if (provider !== 'google' && provider !== 'apple') return null;
  const p = (profile ?? {}) as { email?: unknown; email_verified?: unknown };
  if (typeof p.email !== 'string' || !p.email) return null;
  return p.email_verified === true || p.email_verified === 'true' ? p.email.trim().toLowerCase() : null;
}

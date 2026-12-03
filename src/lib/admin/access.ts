/**
 * Platform super-admin access control.
 *
 * A platform admin is Kintwadi *staff* — they can see across tenants (all circles), which by
 * definition crosses the per-circle RLS boundary. So they are deliberately NOT a circle role;
 * they're an explicit allowlist of emails (PLATFORM_ADMIN_EMAILS), decoupled from tenant data.
 *
 * 🔒 An email match alone is NOT enough to grant access: sign-up doesn't prove you own the address,
 * so anyone could register an allowlisted email that has no account yet. Access gates must use
 * `isVerifiedPlatformAdmin()` (./verified-admin.ts), which also requires a confirmed email. This
 * function alone is only for UI hints and for protecting staff accounts from edits.
 *
 * Demo and reserved addresses (`.demo`, `.test`, …) are never staff, even if allowlisted: the demo
 * passwords are published in the README.
 */
import 'server-only';
import { isDeliverableEmail } from '@/lib/email-address';

export function isPlatformAdminEmail(email: string | null | undefined): boolean {
  if (!email || !isDeliverableEmail(email)) return false;
  const allowlist = (process.env.PLATFORM_ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return allowlist.includes(email.toLowerCase());
}

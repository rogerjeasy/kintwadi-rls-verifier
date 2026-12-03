/**
 * Who a Bedrock call is counted against.
 *
 *  - Real accounts: their mailbox, with aliases folded together. Counting the mailbox rather than
 *    the user id means `me+1@…`, Gmail dots, and delete-and-re-register all share one allowance.
 *  - Demo accounts (published personas and "Run demo" guests): the visitor's network. Strangers on
 *    the same persona don't use up each other's calls, and a fresh guest doesn't earn new ones.
 *
 * Buckets are keyed hashes (HMAC with AUTH_SECRET), so the table holds no emails or IP addresses.
 */
import 'server-only';
import { createHmac } from 'node:crypto';

const DEMO_DOMAINS = new Set(['kintwadi.demo', 'guest.kintwadi.demo']);

/** A seeded persona or "Run demo" guest. Sign-up rejects these domains, so nobody can claim one. */
export function isDemoAccountEmail(email: string): boolean {
  return DEMO_DOMAINS.has(email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase());
}

export function canonicalEmail(email: string): string {
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  let local = clean.slice(0, at).split('+')[0];
  let domain = clean.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

/**
 * The network part of the client address: the whole IPv4 address, or the IPv6 /64 (one household
 * or server normally controls an entire /64). Vercel overwrites `x-forwarded-for`, so clients
 * can't forge it there. No address → one shared bucket (fail-closed).
 */
export function networkPrefix(forwardedFor: string | null): string {
  const ip = (forwardedFor ?? '').split(',')[0].trim().toLowerCase();
  if (!ip) return 'unknown';
  if (!ip.includes(':')) return ip;
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];

  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill('0'), ...right]
    .slice(0, 4)
    .map((part) => part.replace(/^0+(?=.)/, ''))
    .join(':');
}

function hashed(kind: string, value: string): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error('AUTH_SECRET is required for usage limits.');
  return `${kind}:${createHmac('sha256', secret).update(`ai-usage:${kind}:${value}`).digest('hex')}`;
}

export function quotaBucket(email: string, forwardedFor: string | null): string {
  return isDemoAccountEmail(email)
    ? hashed('demo', networkPrefix(forwardedFor))
    : hashed('account', canonicalEmail(email));
}

/** Buckets for confirmation emails. Like AI limits, they survive deleting the account. */
export function verificationBuckets(email: string, forwardedFor: string | null): { mailbox: string; network: string } {
  return {
    mailbox: hashed('verify-mailbox', canonicalEmail(email)),
    network: hashed('verify-network', networkPrefix(forwardedFor)),
  };
}

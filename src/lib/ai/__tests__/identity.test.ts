/**
 * Quota-identity rules: which bucket a request is counted against. These are what stop one person
 * from multiplying their allowance with aliases, re-registration, or fresh demo guests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { canonicalEmail, networkPrefix, quotaBucket, isDemoAccountEmail } from '../identity';

// Webmail domains the Gmail-specific rules key on; the mailboxes themselves are made up.
const GMAIL = 'gmail.com';
const GOOGLEMAIL = 'googlemail.com';

beforeEach(() => vi.stubEnv('AUTH_SECRET', 'test-only'));
afterEach(() => vi.unstubAllEnvs());

describe('canonicalEmail', () => {
  it('folds +tags and case', () => {
    expect(canonicalEmail('Ana+one@Example.org')).toBe('ana@example.org');
  });
  it('folds Gmail dots and the googlemail alias', () => {
    expect(canonicalEmail(`a.n.a+x@${GOOGLEMAIL}`)).toBe(`ana@${GMAIL}`);
  });
  it('keeps dots significant outside Gmail', () => {
    expect(canonicalEmail('a.na@example.org')).toBe('a.na@example.org');
  });
});

describe('networkPrefix', () => {
  it('uses the first forwarded IPv4 address', () => {
    expect(networkPrefix('203.0.113.7, 10.0.0.1')).toBe('203.0.113.7');
  });
  it('groups one IPv6 /64, however the address is written', () => {
    expect(networkPrefix('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2');
    expect(networkPrefix('2001:0db8:0001:0002:ffff:0:0:9')).toBe('2001:db8:1:2');
    expect(networkPrefix('2001:db8::1')).toBe('2001:db8:0:0');
  });
  it('treats IPv4-mapped IPv6 as IPv4, not as one giant shared /64', () => {
    expect(networkPrefix('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });
  it('falls back to one shared bucket when there is no address', () => {
    expect(networkPrefix(null)).toBe('unknown');
    expect(networkPrefix('')).toBe('unknown');
  });
});

describe('quotaBucket', () => {
  it('gives aliases of one mailbox the same bucket', () => {
    expect(quotaBucket(`a.na+1@${GMAIL}`, '203.0.113.7')).toBe(quotaBucket(`ana@${GMAIL}`, '198.51.100.2'));
  });
  it('counts every demo account on one network together', () => {
    expect(quotaBucket('guest-1@guest.kintwadi.demo', '203.0.113.7')).toBe(
      quotaBucket('maria@kintwadi.demo', '203.0.113.7'),
    );
  });
  it('does not make demo visitors on different networks share', () => {
    expect(quotaBucket('maria@kintwadi.demo', '203.0.113.7')).not.toBe(
      quotaBucket('maria@kintwadi.demo', '198.51.100.2'),
    );
  });
  it('never stores the raw email or IP', () => {
    expect(quotaBucket(`ana@${GMAIL}`, '203.0.113.7')).not.toContain('ana');
    expect(quotaBucket('maria@kintwadi.demo', '203.0.113.7')).not.toContain('203.0');
  });
  it('refuses to hash without a secret (an unkeyed hash of an IP is reversible)', () => {
    vi.stubEnv('AUTH_SECRET', '');
    expect(() => quotaBucket(`ana@${GMAIL}`, null)).toThrow();
  });
});

describe('isDemoAccountEmail', () => {
  it('matches seeded personas and guests only', () => {
    expect(isDemoAccountEmail('Maria@Kintwadi.demo')).toBe(true);
    expect(isDemoAccountEmail('guest-1@guest.kintwadi.demo')).toBe(true);
    expect(isDemoAccountEmail('x@evil.demo')).toBe(false);
    expect(isDemoAccountEmail('x@notkintwadi.demo')).toBe(false);
    expect(isDemoAccountEmail(`ana@${GMAIL}`)).toBe(false);
  });
});

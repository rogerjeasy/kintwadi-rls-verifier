/** Which OAuth sign-ins prove ownership of an email address. */
import { describe, it, expect } from 'vitest';
import { verifiedOAuthEmail } from '../oauth-email';

describe('verifiedOAuthEmail', () => {
  it('trusts Google and Apple when they say the address is verified', () => {
    expect(verifiedOAuthEmail('google', { email: 'Ana@Example.org', email_verified: true })).toBe('ana@example.org');
    expect(verifiedOAuthEmail('apple', { email: 'ana@example.org', email_verified: 'true' })).toBe('ana@example.org');
  });
  it.each([
    ['google', { email: 'ana@example.org', email_verified: false }],
    ['google', { email: 'ana@example.org' }],
    ['google', { email_verified: true }],
    ['credentials', { email: 'ana@example.org', email_verified: true }],
    ['google', undefined],
    [undefined, { email: 'ana@example.org', email_verified: true }],
  ])('does not trust %s %o', (provider, profile) => {
    expect(verifiedOAuthEmail(provider, profile)).toBeNull();
  });
});

/** Platform-admin allowlist: published demo logins must never be staff, whatever the env says. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isPlatformAdminEmail } from '../access';

beforeEach(() => vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'admin@kintwadi.demo, Roger@Company.com'));
afterEach(() => vi.unstubAllEnvs());

describe('isPlatformAdminEmail', () => {
  it('refuses the published demo admin even when it is allowlisted', () => {
    expect(isPlatformAdminEmail('admin@kintwadi.demo')).toBe(false);
    expect(isPlatformAdminEmail('ADMIN@Kintwadi.Demo')).toBe(false);
  });
  it('accepts a real allowlisted address, case-insensitively', () => {
    expect(isPlatformAdminEmail('roger@company.com')).toBe(true);
  });
  it('refuses everyone else', () => {
    expect(isPlatformAdminEmail('eve@company.com')).toBe(false);
    expect(isPlatformAdminEmail(null)).toBe(false);
  });
});

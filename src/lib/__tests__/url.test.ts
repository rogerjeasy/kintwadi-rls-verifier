/**
 * Links that carry private tokens (password reset, email confirmation, invites) are built from
 * this origin. In production it must never come from the request, or a forged Host header could
 * send someone's token to another site.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const headers = vi.fn();
vi.mock('next/headers', () => ({ headers: () => headers() }));

import { getAppOrigin } from '../url';

beforeEach(() => {
  headers.mockResolvedValue(new Headers({ 'x-forwarded-host': 'evil.example', host: 'evil.example' }));
  for (const k of ['AUTH_URL', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) vi.stubEnv(k, '');
});
afterEach(() => vi.unstubAllEnvs());

describe('getAppOrigin in production', () => {
  beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));

  it('ignores the request host and uses AUTH_URL', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://kintwadi.example/api/auth');
    expect(await getAppOrigin()).toBe('https://kintwadi.example');
  });
  it('accepts AUTH_URL without a scheme', async () => {
    vi.stubEnv('AUTH_URL', 'kintwadi.example');
    expect(await getAppOrigin()).toBe('https://kintwadi.example');
  });
  it("falls back to Vercel's own production address", async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'kintwadi.vercel.app');
    expect(await getAppOrigin()).toBe('https://kintwadi.vercel.app');
  });
  it('uses the deployment address for previews, not the production one', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('AUTH_URL', 'https://kintwadi.example');
    vi.stubEnv('VERCEL_URL', 'kintwadi-abc.vercel.app');
    expect(await getAppOrigin()).toBe('https://kintwadi-abc.vercel.app');
  });
  it('fails instead of trusting the request when nothing is configured', async () => {
    await expect(getAppOrigin()).rejects.toThrow();
  });
});

it('uses the request host in local development', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  headers.mockResolvedValue(new Headers({ host: 'localhost:3000' }));
  expect(await getAppOrigin()).toBe('http://localhost:3000');
});

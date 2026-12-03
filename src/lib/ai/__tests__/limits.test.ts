import { describe, it, expect, afterEach, vi } from 'vitest';
import { aiLimits, nextUtcMidnight } from '../limits';

afterEach(() => vi.unstubAllEnvs());

describe('aiLimits', () => {
  it('defaults to 5 per account and 200 for the app and nightly jobs', () => {
    vi.stubEnv('AI_DAILY_LIMIT_PER_ACCOUNT', '');
    vi.stubEnv('AI_DAILY_LIMIT_APP', '');
    vi.stubEnv('AI_DAILY_LIMIT_NIGHTLY', '');
    vi.stubEnv('AI_DAILY_LIMIT_INDEX_PER_ACCOUNT', '');
    vi.stubEnv('AI_DAILY_LIMIT_INDEX_APP', '');
    expect(aiLimits()).toEqual({ account: 5, app: 200, nightly: 200, indexAccount: 50, indexApp: 1000 });
  });
  it('reads overrides, and 0 is a kill switch', () => {
    vi.stubEnv('AI_DAILY_LIMIT_PER_ACCOUNT', '10');
    vi.stubEnv('AI_DAILY_LIMIT_APP', '0');
    expect(aiLimits()).toMatchObject({ account: 10, app: 0 });
  });
  it.each(['-1', 'lots', '1.5', '5abc', 'Infinity', '9'.repeat(11)])('ignores the invalid value %s', (v) => {
    vi.stubEnv('AI_DAILY_LIMIT_PER_ACCOUNT', v);
    expect(aiLimits().account).toBe(5);
  });
});

it('resets at the next UTC midnight', () => {
  expect(nextUtcMidnight(new Date('2026-12-31T23:59:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
});
